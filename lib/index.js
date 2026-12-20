/**
 * dsh-desktop-restart — Host half.
 *
 * 桌面版（Electron）的进程模型和 `dsh web` 完全不同：
 *
 *   DeepSeek Harness.exe            ← Electron 主进程：窗口、托盘、更新、spawn host
 *     └── DeepSeek Harness.exe      ← host 子进程：同一个 exe，ELECTRON_RUN_AS_NODE=1，
 *           （ELECTRON_RUN_AS_NODE=1）  跑 dsh-desktop-host，监听 127.0.0.1:19387
 *           └── 本插件就在这里
 *
 * 这带来两个后果，它们决定了本插件为什么长这样：
 *
 * 1. host 自己退出并不能重启应用。主进程会把子进程退出当成故障，弹出
 *    「启动失败」恢复框（默认按钮是「重启应用」）——能用，但每次都要人点一下。
 *
 * 2. 主进程没有暴露任何「重启」通道给插件。完整的 IPC 表只有
 *    shutdown / quit-inspection / update-tasks（主进程 → host），
 *    以及 ready / fatal / shutdown-complete / platform-session（host → 主进程）；
 *    渲染进程侧的 DESKTOP_IPC 里也没有 restart。内置的「重启应用与 Host」
 *    菜单项只在 development 下加入菜单，而 Windows 上应用菜单栏只有 devTools，
 *    托盘菜单只有「打开应用」和「退出」。
 *
 * 所以真正的一键重启只能由宿主之外的进程完成：本半只做校验、写一份交接描述，
 * 然后把工作交给一个分离的 helper（见 lib/helper.cjs），由它结束 Electron
 * 主进程 —— host 会因 IPC 断开而自行优雅关闭（会话日志正常落盘）—— 等端口
 * 释放后，用干净的启动环境拉起新的应用实例。
 *
 * ## 动手之前先看清楚状态（2026-10-08）
 *
 * 「能重启」不等于「该重启」。应用自己的退出流程会先问宿主
 * 「现在停掉会打断什么工作」（`hasDesktopActiveTasks`：正在生成或跑工具的
 * 智能体、排队中的消息、正在跑或正在停的后台任务），有就弹窗问用户；
 * 而本插件走的是直接结束主进程，绕过了那道检查。于是补上等价的两道守卫：
 *
 * - **有任务在跑**：复刻应用的判据（`agents` + `jobs` 两个服务），命中就先
 *   只回一份「会打断什么」，要调用方带 `force` 再来一次才真动手。这一类
 *   **只警告**：任务会自己结束，用户看完警告愿意承担就可以继续；
 * - **插件正在安装/更新**：`<profile>/.plugin-manager/run.json` 是应用自己
 *   记「有个 pnpm 运行正在写这个 profile」的凭据（见 @deepseek-ai/dsh-plugin-manager），
 *   记录里的进程**此刻还活着**就**硬拦**，`force` 也不放行 —— 腰斩 pnpm 会把
 *   profile 的依赖树弄成半新半旧，这不是「用户说知道就能继续」的那类风险。
 *
 * 硬拦为什么不会像 2026-10-06 那样把按钮锁死（2026-10-12 第三轮）：判据不是
 * 「记录文件在不在」，而是**记录里那个进程现在还在不在**，用的就是应用自己的
 * 存活判据（`treeAlive`：`process.kill(pid, 0)` 不抛就算活着）。崩溃残留的记录
 * 里进程已经退出，判定立刻是「没在装」，不拦；pnpm 一结束，下一次点击自然放行。
 * 所以这道硬拦的上界是那个进程的寿命，而不是一条会永久留存的记录。
 *
 * ## 顺手清掉别人漏下的临时快照（2026-10-09）
 *
 * DSH 内置的「改动快照」（`@deepseek-ai/dsh-workspace-changes`）每开一个会话就往
 * 系统 Temp 写一个 `dsh-workspace-changes-*` 目录，会话关闭或应用正常退出时删；
 * 被硬杀（任务管理器结束 host、崩溃、断电）就没人删，于是留下孤儿 —— 2026-10-09
 * 的 C 盘体检在 Temp 里清出 25 个这样的目录、共 10.9 GB。
 *
 * 本插件提供启动后预览和手动扫描入口。缺少可靠的活动实例归属凭据时只报告候选，
 * 不删除快照；判定规则与已知边界写在 `lib/sweep.js` 的文件头。
 * 扫描开关在插件设置页控制；自动扫描只预览候选，不删除快照。
 *
 * 安全模型：路由只接受同源 loopback 的 POST（带转发头一律拒绝），非桌面宿主
 * 直接拒绝并说明原因，同一时刻只允许一次重启交接。
 *
 * @module dsh-desktop-restart
 */

import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import * as noticeFs from 'node:fs'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createNoticeStore,
  processIdentityState,
  queryApplicationProcesses,
  parseOpRecordRaw,
  parseAckRecord,
  mergeOpUpdate as sharedMergeOpUpdate,
  buildHostAckRecord,
  projectOpWithAck,
} from './helper.cjs'

import { MIN_ORPHAN_AGE_MS, sweepOrphanSnapshots } from './sweep.js'

/** 没有 web carrier 就没有路由：这是唯一的硬依赖。 */
export const inject = ['webServer']

/** 本插件拥有的路由。 */
const ROUTE_RESTART = '/dsh-desktop-restart/api/restart'
const ROUTE_STATUS = '/dsh-desktop-restart/api/status'
const ROUTE_SWEEP = '/dsh-desktop-restart/api/sweep'
/**
 * 设置写路由（2026-10-21）：与 `/api/sweep` **共用同一个处理器**。
 * 早先只有扫描一个开关，路径就叫 sweep；现在还有倒计时和诊断操作。
 * 保留旧路径是为了已经装在用户机器上的
 * 客户端不会 404，新客户端直接走 prefs。
 */
const ROUTE_PREFS = '/dsh-desktop-restart/api/prefs'
/** 定时的一次性操作：推迟本次 / 跳过本次（2026-12-02）。 */
const ROUTE_SCHEDULE = '/dsh-desktop-restart/api/schedule'
// 2026-11-27：重启历史单独一条只读路由。
// 它绝不能在 /status 里每次现读（十几个 op 文件 × 每 5 秒），所以 /status 走
// restartHistoryCached（目录 mtime + 60 秒双条件缓存）。这条路由留给排查与外部读取。
const ROUTE_HISTORY = '/dsh-desktop-restart/api/history'
// 2026-12-11：一键复制诊断摘要（只读，脱敏）。
const ROUTE_DIAGNOSTICS = '/dsh-desktop-restart/api/diagnostics'
/** 历史保留条数：面板表格一次显示这么多（2026-11-27）。 */
const HISTORY_LIMIT = 10
/** 分离 helper 的绝对路径。 */
const HELPER_PATH = fileURLToPath(new URL('./helper.cjs', import.meta.url))

/** 交接描述与 helper 日志的落盘位置（与 DSH 自己的 home 保持一致）。 */
const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const STATE_DIR = join(DSH_HOME, 'desktop-restart')

/**
 * Electron 的 `userData` 根目录（Cookie 数据库所在处），按平台不同：
 *   · Windows：`%APPDATA%\@deepseek-ai\dsh-desktop`，Cookie 在 `Network\Cookies`
 *   · macOS：`~/Library/Application Support/@deepseek-ai/dsh-desktop`，Cookie 在根下的 `Cookies`
 * 读不出来返回 null，调用方据此跳过 Cookie 体检（这是可选能力，不影响重启本身）。
 * @returns {string | null} 绝对路径，或 null。
 */
function desktopUserDataDir() {
  if (process.platform === 'win32') {
    return process.env.APPDATA ? join(process.env.APPDATA, '@deepseek-ai', 'dsh-desktop') : null
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', '@deepseek-ai', 'dsh-desktop')
  }
  return null
}

/**
 * 默认的 Cookie 数据库路径（交给 helper 在停机窗口里体检/备份用）。
 * macOS 与 Windows 的目录布局不同，这里一次算清楚。
 *
 * macOS 上 Chromium 的 Cookie 位置随版本/是否正常退出而变：老布局在 `userData/Cookies`
 * （真机实测 DSH 0.3.0-rc.1 / Electron 44 / Chromium 152 就是这里），新布局在
 * `userData/Network/Cookies`。所以 macOS 上**两个都探测**，取第一个存在的；都不存在时
 * 回退根 `Cookies`（保持旧行为，交给上层报「不可用」，不影响重启本身）。
 * @returns {string | null} 绝对路径，或 null。
 */
function defaultCookieDatabasePath() {
  const root = desktopUserDataDir()
  if (root === null) return null
  return pickCookieDatabasePath(root, process.platform, existsSync)
}

/**
 * 从候选路径里挑一个（纯函数，2026-12-14 抽出以便在非 macOS 上也能测）。
 *
 * Windows 只有一种布局；macOS/POSIX 两种都探测，取第一个存在的，都不存在时回退根
 * `Cookies`（保持旧行为：让上层报「不可用」，不影响重启本身）。
 * @param {string} root - Electron userData 目录。
 * @param {string} platform - `process.platform` 的值。
 * @param {(path: string) => boolean} exists - 存在性判断（生产传 `existsSync`，测试传桩）。
 * @returns {string} 选中的路径。
 */
function pickCookieDatabasePath(root, platform, exists) {
  if (platform === 'win32') return join(root, 'Network', 'Cookies')
  const candidates = [join(root, 'Network', 'Cookies'), join(root, 'Cookies')]
  for (const candidate of candidates) {
    try { if (exists(candidate) === true) return candidate } catch { /* 探测失败就当不存在 */ }
  }
  return candidates[candidates.length - 1]
}

/** 交接目录保留的组数：每次重启写一份 handoff + 一份 log，旧的要清掉。 */
const STATE_KEEP = 20

/**
 * 插件设置按 profile 身份隔离；旧 settings.json 仅用于首次迁移，永不改写。
 *
 * 只有**宿主半**需要的开关才写这里：客户端那几个入口的开关存在浏览器本地就够了，
 * 而「启动时扫描快照候选」必须在客户端连上来之前就生效，只能落在宿主这一侧。
 * `cordis.patch.yml` 里的 `config` 给默认值，这个文件放用户改过的值。
 */
const LEGACY_SETTINGS_FILE = join(STATE_DIR, 'settings.json')
const SETTINGS_FILE = join(STATE_DIR, `settings-${profileIdentity(resolveProfileDir())}.json`)

/**
 * 「上次重启」标记（2026-10-21）。
 *
 * 排程重启前写一次：本次交接 nonce、profile/实例标识、发起时间和当时
 * **哪些会话正在干活**。新宿主必须由 helper 带回同一 nonce 才能识别，于是可以
 * ① 给界面一份宿主恢复时间与交接耗时的回执；
 * ② 在插件界面展示 host 恢复回执；不向会话发消息、不恢复模型工作。
 *
 * 旧版仅用时间或 PID 的记录不能证明对应这次重启，故不自动迁移或唤醒。
 */
const RESTART_RECEIPT_WINDOW_MS = 5 * 60 * 1000

/**
 * 启动后多久再扫描快照候选。
 *
 * 让宿主先把启动 I/O（装配插件、读会话）做完；扫描是异步的。
 */
const SWEEP_START_DELAY_MS = 10_000

/**
 * 每个入口的开关名（config 里的同名布尔值，缺省 true）。
 *
 * 用户在插件的 config（`~/.dsh/profiles/<profile>/cordis.patch.yml` 里本插件那一行的
 * `config:`）里可以关掉任意入口；`enabled` 是总开关。客户端那四个入口还会被插件自己的
 * 设置页覆盖（那份存在浏览器本地），所以这里给的是**默认值**。
 */
const ENTRY_KEYS = ['panel', 'footer', 'header', 'command', 'settingsRow', 'accountMenu', 'headerRefresh']

/**
 * 从 config 里读出每个入口的开关。
 * @param {Record<string, unknown>} [config] - 本插件那一行的 config。
 * @returns {{ panel: boolean, footer: boolean, header: boolean, command: boolean, settingsRow: boolean }} 开关。
 */
function readEntries(config = {}, stored = {}) {
  const entries = {}
  // headerRefresh 与 settingsRow 默认关闭（必须显式 config true 才开），其余默认开。
  // 2026-11-14 ADR：入口开关从 localStorage 迁到宿主设置文件（迁移自 dsh-restart-now
  // ADR-001 的同一教训——强杀重启时 Chromium 未落盘的 localStorage 写入会丢失，
  // 开关回弹）。优先级：用户在设置页保存的值（settings.entries）> config 默认值；
  // localStorage 仅作客户端缓存，不再构成事实来源。
  const overrides = stored !== null && typeof stored === 'object' ? stored : {}
  for (const key of ENTRY_KEYS) {
    if (typeof overrides[key] === 'boolean') { entries[key] = overrides[key]; continue }
    entries[key] = (key === 'headerRefresh' || key === 'settingsRow') ? config[key] === true : config[key] !== false
  }
  return entries
}

/** settings.entries 规范化：非空普通对象才有效；缺失/null/{} 一律 null（未迁移）。 */
const persistedEntriesOf = ({ entries }) => {
  if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) return null
  return Object.keys(entries).length > 0 ? entries : null
}

/**
 * 读插件自己的设置文件。
 *
 * 展示允许回退到默认值。更新前只有 ENOENT 表示可以从空文件开始。
 * @param {string} [file] - 设置文件路径（测试传临时路径）。
 * @param {boolean} [strict] - 合并写和定时状态加载时保留读取错误。
 * @returns {Record<string, unknown>} 设置。
 */
function readSettings(file = SETTINGS_FILE, strict = false) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TypeError('invalid settings document')
    return parsed
  } catch (error) {
    if (strict && error.code !== 'ENOENT') throw error
    return {}
  }
}

/**
 * 合并写插件设置（临时文件 + 改名，读者要么见旧完整文件、要么见新完整文件）。
 *
 * 嵌套偏好必须在同一次成功的读取上合并，避免从暂时不可读的空视图覆盖原值。
 * @param {Record<string, unknown> | ((current: object) => object)} patch - 改动字段或合并函数。
 * @param {string} [file] - 设置文件路径（测试传临时路径）。
 */
function writeSettingsChecked(patch, file = SETTINGS_FILE) {
  try {
    const current = readSettings(file, true)
    const next = { ...current, ...(typeof patch === 'function' ? patch(current) : patch) }
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.${String(process.pid)}.${randomUUID()}.tmp`
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    renameSync(tmp, file)
    return { ok: true, value: next }
  } catch (error) {
    return { ok: false, value: readSettings(file), error }
  }
}

function writeSettings(patch, file = SETTINGS_FILE) {
  return writeSettingsChecked(patch, file).value
}

/** helper 在动手前的等待时间，让 HTTP 响应先送达浏览器。 */
const HANDOFF_DELAY_MS = 1500

/**
 * 由「上次重启」标记判断这次启动是不是一次重启，并算出回执。
 * @param {unknown} marker - profile 专属 `last-restart-<profile>.json` 的内容。
 * @param {number} bootPid - 当前宿主 pid。
 * @param {number} nowMs - 当前时刻。
 * @returns {{ at: string, downtimeMs: number, sessions: string[] } | null} 回执；不是重启时为 null。
 */
function profileIdentity(profileDir) {
  const identity = typeof profileDir === 'string' ? profileDir.replaceAll('\\', '/').toLowerCase() : ''
  return createHash('sha256').update(identity).digest('hex')
}

function restartReceipt(marker, restartId, profileId, instanceId, nowMs) {
  if (marker === null || typeof marker !== 'object' || marker.schema !== 1) return null
  if (typeof restartId !== 'string' || restartId === '' || marker.restartId !== restartId) return null
  if (typeof profileId !== 'string' || marker.profileId !== profileId) return null
  if (typeof instanceId !== 'string' || marker.instanceId !== instanceId) return null
  if (marker.status !== 'pending') return null
  const at = typeof marker.requestedAt === 'string' ? marker.requestedAt : ''
  const atMs = Date.parse(at)
  if (!Number.isFinite(atMs) || nowMs < atMs || nowMs - atMs > RESTART_RECEIPT_WINDOW_MS) return null
  return { restartId, profileId, requestedAt: at, hostReadyAt: new Date(nowMs).toISOString(), downtimeMs: nowMs - atMs }
}

function writeJsonAtomic(file, value) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    renameSync(temporary, file)
    return true
  } catch {
    try { unlinkSync(temporary) } catch { /* absent */ }
    return false
  }
}

/**
 * helper 探活的两轮等待（毫秒）：先短后长。
 *
 * 不用一个固定的长延时：负载高时 helper 可能启动得慢，一轮就判死会误伤；
 * 分两轮，它中途起来了也算活着。
 */
const HELPER_PROBE_WAITS_MS = [300, 700]

/**
 * 一次交接的总兜底时限。
 *
 * helper 正常情况下 1.5 秒后就结束主进程，应用随即重启，进程没了标志自然重置。
 * 但如果 helper 卡住、或主进程没被杀掉，应用并不会重启 —— 那时必须允许重试，
 * 否则标志会永久停在「已经有一次重启在交接中」，而解除它恰恰需要重启应用，
 * 形成死锁。
 */
// 一次交接的**结果未知**时限（不再用于强行放行）：helper 各阶段自身有上限
// （停止 15s / 端口 30s / 就绪 20s 等），这里给整体留足余量。
const HANDOFF_DEADLINE_MS = 240_000
// ── 卡死状态的自动回收（2026-11-03 issue #5）─────────────────────────────
//
// 解锁原本只有一个条件：helper 的身份被**验证**且已退出（alive===false &&
// verified===true）。真机 11-03 出现的是另一回事 —— 记录停在 unknown /
// ready-unconfirmed，回执齐全，但下一次进程表查询拿不到（火绒拦 PowerShell），
// 于是 alive 只能是 null，busy 永远为 true，所有入口点不动。
//
// 保守不能变成永久锁死。回收判定（见 reclaimable）只认一件事：
// **有没有证据说 helper 还在跑**。年龄门槛只是防时钟跳变的余量，不是安全边界。
//
// 10 分钟 = 2.5 倍 HANDOFF_DEADLINE_MS（helper 各阶段最坏耗时之和约 82 秒，
// 4 分钟已有 3 倍余量）。独立审查建议不低于 2 倍 deadline，故取 10 分钟。
const RECLAIM_AFTER_MS = 10 * 60_000
// Cover one 2s UI poll without reusing identity evidence past the handoff budget.
const HELPER_IDENTITY_CACHE_MS = 3000

// ── 跨实例重启锁的陈旧判定（2026-12-04 issue #5）────────────────────────────
//
// 原实现只有两态：ESRCH = 已死可接管，其它一律「无法核实」→ 永久拒绝。
// Windows 上 `process.kill(pid, 0)` 对**存在但打不开**的进程抛 EPERM
// （本机实测 pid 4 → EPERM），于是残留锁里的 pid 一旦被系统进程、管理员进程
// 或别的账户的进程复用，重启就永久卡死：拦截发生在 executionRefusal 里，
// 而能接管陈旧锁的 acquireRestartLock 排在它后面，永远跑不到。
//
// 现在把「探不到」再分一层：没有进行中的重启记录、且锁本身已老过交接预算，
// 才认定是残留并接管。4 分钟 = HANDOFF_DEADLINE_MS，helper 各阶段最坏耗时
// 之和约 82 秒，留了约 3 倍余量；锁里的 `at` 只在获取时写入（helper 接管只
// 改 pid 不改 at），所以算出的锁龄只会偏大，方向是安全的。
const STALE_LOCK_AFTER_MS = HANDOFF_DEADLINE_MS

/**
 * 「等空闲再重启」的轮询间隔与最长等待（2026-10-20 B 项）。
 *
 * 守卫说「有任务在跑」时，用户可以选择等它们自然结束再重启：宿主半挂一个
 * 轮询，一旦守卫安静（任务与安装都结束）就按既定路径重启。间隔 5 秒足够
 * 及时（重启不是分秒必争的事）；上限 30 分钟防止无限挂起——超过就放弃并
 * 记日志，用户重新点就是。
 */
const WAIT_POLL_MS = 5_000
const WAIT_MAX_MS = 30 * 60 * 1000

/**
 * 本插件自己的版本号（`package.json` 的 `version`）。
 *
 * 状态路由把它带给界面：排查「装的哪一版」时一眼可见，不必翻 node_modules。
 * 读不到时是 null —— 状态路由照样工作，只是不带这个字段。
 */
const PLUGIN_VERSION = (() => {
  try {
    const parsed = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return typeof parsed?.version === 'string' && parsed.version !== '' ? parsed.version : null
  } catch {
    return null
  }
})()

/**
 * 当前平台是否不受支持（2026-10-20 C 项）。
 *
 * helper 结束/拉起进程依赖 Windows 的 `tasklist` / `taskkill`；在其他平台上
 * 与其让重启走到一半才以晦涩的方式失败，不如在入口就说明白。dsh web 上
 * 原本就有「不是桌面版」的拒绝，这里补的是「是桌面版但平台不对」的那一句。
 * @param {string} [platform] - 平台标识（可注入，便于测试）。
 * @returns {string | null} 不支持时的说明；支持时为 null。
 */
function platformUnsupported(platform = process.platform) {
  if (platform === 'win32' || platform === 'darwin') return null
  return `本插件的重启助手依赖 Windows 的 PowerShell/CIM 与 taskkill，或 macOS 的 ps/lsof/kill；当前平台是 ${platform}，不在已支持范围内（Windows / macOS）`
}

// ── 定时重启 / 定时关闭（2026-11-27）──────────────────────────────────────
// 设计要点（真机讨论定下来的）：
//   · 定时重启：每隔 N 小时 或 每天 HH:MM，满足任一即触发；有任务时沿用
//     「等空闲」机制（最多 30 分钟，超时放弃这一次）。
//   · 定时关闭：每天 HH:MM，默认也等空闲。只有用户明确允许强制时才跳过忙闲等待。
//   · 两者撞在同一分钟时**关闭优先**。
//   · 错过不补：休眠/关机醒来后不补触发，避免「一开机就被关掉」。
//   · 间隔重启有最小运行时长和最小间隔。两种自动重启共用熔断保护。

/** 间隔重启所需的最小运行时长。 */
const SCHED_MIN_UPTIME_MS = 10 * 60 * 1000
/** 间隔重启距上次自动重启至少要等多久。 */
const SCHED_MIN_GAP_MS = 4 * 60 * 60 * 1000
/** 熔断窗口与次数：窗口内自动重启达到次数就自动关闭定时并记诊断。 */
const SCHED_BREAKER_WINDOW_MS = 60 * 60 * 1000
const SCHED_BREAKER_MAX = 2
/** 每天固定时间的触发窗口：超过这个宽度才轮询到，按「错过」处理，不补。 */
const SCHED_DAILY_WINDOW_MS = 120 * 1000
/** 执行前提醒的提前量：到点前这段时间内，界面与入口要显式提示并可取消。 */
const SCHED_WARN_LEAD_MS = 60 * 1000
/** 「推迟」的默认步长（分钟）。业界做法（Breeze / Automox）都是给一个固定档。 */
const SCHED_POSTPONE_MINUTES = 30
/** 轮询间隔。用轮询而不是 setTimeout(长延时)：休眠唤醒后长延时不可靠。 */
const SCHED_TICK_MS = 30 * 1000

/**
 * 本地日期字符串（YYYY-MM-DD）。
 * @param {number} ms - 时刻。
 * @returns {string} 本地日期。
 */
function localDateOf(ms) {
  const d = new Date(ms)
  return String(d.getFullYear()) + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
}

/**
 * 把「某天的 HH:MM」换算成本地时间戳。
 * @param {string} date - YYYY-MM-DD。
 * @param {string} hhmm - HH:MM。
 * @returns {number | null} 时间戳；格式不对时 null。
 */
function localTimeOf(date, hhmm) {
  const m = /^(\d{2}):(\d{2})$/u.exec(String(hhmm ?? ''))
  if (m === null) return null
  const hour = Number(m[1])
  const minute = Number(m[2])
  if (hour > 23 || minute > 59) return null
  const d = new Date(date + 'T00:00:00')
  if (Number.isNaN(d.getTime())) return null
  d.setHours(hour, minute, 0, 0)
  return d.getTime()
}

/**
 * 设置里的定时字段规整成可用值。
 *
 * 值与启用分开：`restartHours` / `restartAt` / `shutdownAt` 永远是用户设过的值，
 * `on.*` 才是「这一条现在生不生效」。停用不会清值，所以重启后仍能看到设过什么。
 * @param {Record<string, unknown>} settings - 插件设置。
 * @returns {{restartHours: number, restartAt: string, shutdownAt: string, on: {hours: boolean, restartAt: boolean, shutdownAt: boolean}, force: boolean, warn: boolean}} 规整结果。
 */
function scheduleConfigOf(settings) {
  const hours = Number(settings?.schedRestartHours)
  const restartHours = Number.isFinite(hours) && hours >= 1 && hours <= 72 ? Math.round(hours) : 0
  const restartAt = /^\d{2}:\d{2}$/u.test(String(settings?.schedRestartAt ?? '')) ? String(settings.schedRestartAt) : ''
  const shutdownAt = /^\d{2}:\d{2}$/u.test(String(settings?.schedShutdownAt ?? '')) ? String(settings.schedShutdownAt) : ''
  // 2026-12-02：启用状态改成**独立标志**。此前「停用」是写空值，于是宿主里什么都不剩，
  // 界面只能靠本机缓存显示旧值 —— 重启后看着像被重置，换机器就彻底丢。
  // 现在值一直保留，停用只翻这个标志；老设置没有这三个键时按「有值即启用」迁移。
  const flag = (key, hasValue) => (typeof settings?.[key] === 'boolean' ? settings[key] === true : hasValue)
  return {
    restartHours,
    restartAt,
    shutdownAt,
    on: {
      hours: restartHours > 0 && flag('schedHoursOn', true),
      restartAt: restartAt !== '' && flag('schedRestartAtOn', true),
      shutdownAt: shutdownAt !== '' && flag('schedShutdownAtOn', true),
    },
    // 2026-11-27：默认**不**允许强制执行 —— 到点先等空闲，等不到才跳过。
    // 打开后到点即执行，不看任务（会打断正在生成的内容）。
    force: settings?.schedForce === true,
    // 2026-12-01：执行前提醒，默认开。设了定时却忘掉，是最常见的「应用突然没了」。
    warn: settings?.schedWarn !== false,
    // 2026-12-02：入口标记（角标与标题栏着色）。有人不想要任何额外视觉提示，单独给一个开关。
    badge: settings?.schedBadge !== false,
    revisions: settings?.schedRevisions ?? {},
  }
}

// 规则和修订标记一并保存，避免停用再启用或重开后执行旧的推迟任务。
function schedulePatch(current, patch) {
  const before = scheduleConfigOf(current)
  const after = scheduleConfigOf({ ...current, ...patch })
  const changed = Object.keys(after.on).filter(key => {
    const field = key === 'hours' ? 'restartHours' : key
    return before.on[key] !== after.on[key] || before[field] !== after[field]
  })
  if (changed.length === 0) return patch
  const schedRevisions = { ...before.revisions }
  for (const key of changed) schedRevisions[key] = randomUUID()
  return { ...patch, schedRevisions }
}

function scheduleRule(config, key) {
  if (!config.on[key]) return null
  const value = key === 'hours' ? config.restartHours : config[key]
  return [key, value, config.revisions[key]].join('/')
}

// 取消一个间隔只移动该次的下一档，不伪造自动重启时间或触发熔断。
function intervalAt(config, ctx) {
  return Math.max(ctx.startedAtMs + config.restartHours * 3_600_000,
    ctx.startedAtMs + SCHED_MIN_UPTIME_MS,
    ctx.lastAutoRestartMs > 0 ? ctx.lastAutoRestartMs + SCHED_MIN_GAP_MS : 0,
    ctx.intervalAfterMs ?? 0)
}

/**
 * 「下一次定时会在什么时候」—— 纯函数，供 /status 与界面显示。
 *
 * 和 scheduleDecision 的区别：那个回答「现在该不该动」，这个回答「下一次是什么时候」，
 * 用来在设置页、面板和入口上常显，避免用户设完就忘（2026-12-01）。
 *
 * 口径与判定保持一致：
 * - 每日定点：今天还没过点且没触发过 → 今天；否则明天；
 * - 每隔 N 小时：本次启动时刻 + N 小时，且不早于「上次自动重启 + 最小间隔」；
 * - 两者取更早的；同一时刻关闭优先；
 * - 正在进行的那一轮不在这里报（调用方用 preparing() 自行排除）。
 * @param {{restartHours:number,restartAt:string,shutdownAt:string,force:boolean}} config - 规整后的配置。
 * @param {object} ctx - 判定上下文。
 * @param {number} ctx.nowMs - 当前时刻。
 * @param {number} ctx.startedAtMs - 本宿主启动时刻。
 * @param {number} ctx.lastAutoRestartMs - 上次自动重启时刻（0 表示没有）。
 * @param {Set<string>} ctx.fired - 已触发的「日期 + HH:MM」。
 * @returns {{kind:'restart'|'shutdown', at:number, source:'daily'|'every'} | null} 下一次定时。
 */
function nextScheduleList(config, ctx) {
  const { nowMs, startedAtMs, fired } = ctx
  if (ctx.shutdownWait) return [ctx.shutdownWait]
  // 2026-12-02：被推迟的那一次优先 —— 它就是「下一次」，其余规则等它跑完再说。
  if (ctx.postpone !== null && ctx.postpone !== undefined && Number.isFinite(ctx.postpone.untilMs)) {
    return [{
      key: ctx.postpone.key ?? 'postponed',
      kind: ctx.postpone.kind,
      at: ctx.postpone.untilMs,
      source: 'postponed',
    }]
  }
  const on = config.on ?? {
    hours: Number(config.restartHours) > 0,
    restartAt: config.restartAt !== '',
    shutdownAt: config.shutdownAt !== '',
  }
  const candidates = []
  const today = localDateOf(nowMs)
  // 计划到点、尚未交接时仍可撤销。跳过明天后应显示下一次有效日期。
  const dailyAt = (hhmm) => {
    if (hhmm === '') return null
    const target = localTimeOf(today, hhmm)
    if (target === null) return null
    if (target >= startedAtMs && !fired.has(today + ' ' + hhmm) && nowMs - target <= SCHED_DAILY_WINDOW_MS) return target
    const date = new Date(nowMs)
    do { date.setDate(date.getDate() + 1) } while (fired.has(localDateOf(date) + ' ' + hhmm))
    return localTimeOf(localDateOf(date), hhmm)
  }
  const shutdownAt = dailyAt(on.shutdownAt ? config.shutdownAt : '')
  if (shutdownAt !== null) candidates.push({ key: 'shutdownAt', kind: 'shutdown', at: shutdownAt, source: 'daily' })
  const restartAt = dailyAt(on.restartAt ? config.restartAt : '')
  if (restartAt !== null) candidates.push({ key: 'restartAt', kind: 'restart', at: restartAt, source: 'daily' })
  if (on.hours && config.restartHours > 0) {
    candidates.push({ key: 'hours', kind: 'restart', at: intervalAt(config, ctx), source: 'every' })
  }
  candidates.sort((a, b) => a.at - b.at || (a.kind === 'shutdown' ? -1 : 1))
  return candidates
}

/**
 * 下一次定时（最早的）。用于入口标记与临期提醒。
 * @param {object} config - 规整后的定时配置。
 * @param {object} ctx - 判定上下文。
 * @returns {{key:string, kind:'restart'|'shutdown', at:number, source:'daily'|'every'} | null} 最早的一条。
 */
function nextScheduleOf(config, ctx) {
  const list = nextScheduleList(config, ctx)
  return list.length === 0 ? null : list[0]
}

/**
 * 定时规则的一轮判定（纯函数，单测直接打）。
 *
 * 不掺任何副作用：只看「配置 + 当前时刻 + 已知锚点」，回答「该不该动、动什么」。
 * 调用方负责真正触发、记录触发时刻、以及熔断。
 * @param {{restartHours:number, restartAt:string, shutdownAt:string}} config - 规整后的配置。
 * @param {object} ctx - 判定上下文。
 * @param {number} ctx.nowMs - 当前时刻。
 * @param {number} ctx.startedAtMs - 本宿主启动时刻（等于上次重启完成的时刻）。
 * @param {number} ctx.lastAutoRestartMs - 上次**自动**重启时刻（0 表示没有）。
 * @param {Set<string>} ctx.fired - 已经触发过的「日期 + HH:MM」键集合。
 * @param {Array<{key:string,kind:'restart'|'shutdown',plannedAt:number,reason:string}>} [ctx.missed] -
 *   可选收集器：本次判定里「错过」的定点会追加进来（2026-12-11）。
 * @returns {{action:'restart'|'shutdown'|null, reason:string, key:string|null}} 判定结果。
 */
function scheduleDecision(config, ctx) {
  const { nowMs, startedAtMs, fired, missed } = ctx
  // 2026-12-02：推迟期间其它规则一律让位 —— 否则每日定点会在原时刻照样触发。
  if (ctx.postpone !== null && ctx.postpone !== undefined && Number.isFinite(ctx.postpone.untilMs)) {
    if (nowMs < ctx.postpone.untilMs) return { action: null, reason: '', key: null }
    return { action: ctx.postpone.kind, reason: 'postponed', key: null }
  }
  // 兼容只给值的调用：没有 on 时按「有值即启用」。
  const on = config.on ?? {
    hours: Number(config.restartHours) > 0,
    restartAt: config.restartAt !== '',
    shutdownAt: config.shutdownAt !== '',
  }
  const idle = { action: null, reason: '', key: null }
  const today = localDateOf(nowMs)

  /**
   * 每天固定时间是否到期。错过不补：只有「启动之后才跨过这个点」且落在
   * 触发窗口内才算数 —— 休眠醒来时早已过点，按错过处理。
   *
   * 2026-12-11：两种「错过」都要留痕（写进 `missed`），否则事后完全分不清
   * 「执行过了」「到点时应用没开」「根本没配」，用户只会觉得「昨晚怎么没重启」。
   */
  const dailyDue = (hhmm, kind) => {
    if (hhmm === '') return null
    const key = today + ' ' + hhmm
    if (fired.has(key)) return null
    const target = localTimeOf(today, hhmm)
    if (target === null) return null
    if (target < startedAtMs) {
      // 到点时应用没在运行（本次宿主启动晚于计划时间）。
      fired.add(key)
      missed?.push({ key, kind, plannedAt: target, reason: 'app-not-running' })
      return null
    }
    if (nowMs < target) return null                 // 还没到
    if (nowMs - target > SCHED_DAILY_WINDOW_MS) {
      // 宿主在跑，但窗口过了还没轮到（休眠 / 卡顿 / 上一轮在忙）。
      fired.add(key)
      missed?.push({ key, kind, plannedAt: target, reason: 'window-passed' })
      return null
    }
    return key
  }

  // 关闭优先：用户说「冲突时关闭优先」，收工意图更强。
  const shutdownKey = dailyDue(on.shutdownAt ? config.shutdownAt : '', 'shutdown')
  if (shutdownKey !== null) return { action: 'shutdown', reason: 'scheduled-daily', key: shutdownKey }

  const dailyKey = dailyDue(on.restartAt ? config.restartAt : '', 'restart')
  if (dailyKey !== null) return { action: 'restart', reason: 'scheduled-daily', key: dailyKey }

  // 启动保护只针对「每隔 N 小时」。每日定点有持久化的 日期+HH:MM 去重，
  // 不可能因宿主刚启动而循环触发；若把每日定点也挡住，短窗口会先被保护期跳过、
  // 再被「错过不补」吃掉（2026-12-01 20:25 真机漏触发）。
  if (on.hours && config.restartHours > 0) {
    if (nowMs >= intervalAt(config, ctx)) return { action: 'restart', reason: 'scheduled-every', key: null }
  }
  return idle
}

/**
 * 「等空闲」的一轮判定（纯函数，单测直接打）。
 * @param {{ active: boolean }} guard - 守卫快照。
 * @param {number} sinceMs - 挂起等待的时刻。
 * @param {number} nowMs - 当前时刻。
 * @param {number} [maxMs] - 最长等待。
 * @returns {'restart' | 'keep' | 'timeout'} 该重启 / 继续等 / 放弃。
 */
function waitingDecision(guard, sinceMs, nowMs, maxMs = WAIT_MAX_MS) {
  // F3（2026-10-23）：总期限优先于“当前是否空闲”，否则等满 30 分钟后
  // 任务恰好结束时会照样重启，违背界面“到期取消、明确没有执行”的承诺。
  if (Number.isFinite(sinceMs) && Number.isFinite(nowMs) && nowMs - sinceMs >= maxMs) return 'timeout'
  if (guard?.active !== true) return 'restart'
  return 'keep'
}

/**
 * 「这一轮答完就重启」还在等吗（纯函数，单测直接打）。
 *
 * 发起等待时记下当时正在生成的每个会话：id + 这一轮的起始序号（turnSeq）。
 * 之后每一轮看：同 id 的会话若不见了（这一轮已结束、agent 已空闲/退出）或它的起始序号变了
 * （已经进入下一轮，哪怕下一轮是排队消息触发的）—— 就不算在等它了。新冒出来的任务不算。
 * 没有序号可比（老宿主没有 turnBoundaryOf）时退回「还在 running 列表里就算在等」。
 * `tasks.known !== true`（读不出忙闲）时保守地当作还在等，直到总期限。
 * @param {{ known?: boolean, runningSessions?: {id: string, turnSeq?: number | null}[] }} tasks - 当前任务快照。
 * @param {{ id: string, turnSeq: number | null }[]} targets - 发起等待时记下的目标。
 * @returns {boolean} true = 还在等（目标里至少一个的这一轮还没结束）。
 */
function turnWaitPending(tasks, targets) {
  if (tasks?.known !== true) return true
  const list = Array.isArray(tasks.runningSessions) ? tasks.runningSessions : []
  const live = new Map()
  for (const item of list) if (item !== null && typeof item === 'object' && typeof item.id === 'string') live.set(item.id, item)
  for (const target of Array.isArray(targets) ? targets : []) {
    if (target === null || typeof target !== 'object' || typeof target.id !== 'string') continue
    const current = live.get(target.id)
    if (current === undefined) continue
    const before = Number.isInteger(target.turnSeq) ? target.turnSeq : null
    const now = Number.isInteger(current.turnSeq) ? current.turnSeq : null
    if (before !== null && now !== null && before !== now) continue
    return true
  }
  return false
}

/**
 * 定时关闭的一轮判定（纯函数，单测直接打）。
 *
 * 2026-11-27：关闭不再「一有活就跳过」。默认先等空闲，等满才跳过；
 * 打开「允许强制执行」则不看忙闲，直接关（会打断正在生成的内容）。
 * @param {object} guard - 守卫快照。
 * @param {number|null} waitSinceMs - 已经开始等待的时刻；null = 还没开始等。
 * @param {number} nowMs - 当前时刻。
 * @param {boolean} force - 是否允许强制执行。
 * @param {number} [maxMs] - 最长等待。
 * @returns {'run' | 'wait' | 'skip'} 立刻关 / 继续等 / 放弃这一轮。
 */
/**
 * 定时重启提交给 scheduleOnce 的参数。
 *
 * 2026-11-28：`force` 原来只传给 `scheduleOnce`，而 `advanceRequest` 根本不看它 ——
 * 打开「允许强制执行」后，定时重启仍然会等空闲、等满 30 分钟再跳过，与设置里那句
 * 「到点直接执行」相反。真正跳过等待的既有路径是 force + wait:false（两次点击
 * 「仍要重启」走的就是它），这里就复用那一条，不再另造开关。
 * @param {boolean} force - 设置里的 schedForce。
 * @returns {{force?: boolean, wait?: boolean}} 交给 scheduleOnce 的选项。
 */
function scheduledRestartOptions(force) {
  return force === true ? { force: true, wait: false } : {}
}

function shutdownGate(guard, waitSinceMs, nowMs, force, maxMs = WAIT_MAX_MS) {
  const busy = guard?.active === true || guard?.tasks?.known !== true
  if (!busy) return 'run'
  if (force === true) return 'run'
  if (!Number.isFinite(waitSinceMs)) return 'wait'
  return nowMs - waitSinceMs >= maxMs ? 'skip' : 'wait'
}

/**
 * 交接 helper 进程探活三态判定。
 *
 * `spawn` 只表示创建请求已发出；按 {@link HELPER_PROBE_WAITS_MS} 分两轮探测：
 *   · `present`：信号 0 送达，helper 确定存活；
 *   · `absent`：两轮最终呈 `ESRCH`，确认该 pid 上没有任何进程；
 *   · `unknown`：`EPERM` / `EACCES` 等无权探测（进程可能仍活着），绝不能误判为 `absent`。
 * @param {number | undefined} pid - helper 的 pid。
 * @returns {Promise<'present' | 'absent' | 'unknown'>} 三态探测结论。
 */
async function probeHelperAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return 'absent'
  let lastState = 'absent'
  for (const wait of HELPER_PROBE_WAITS_MS) {
    await new Promise((resolve) => { setTimeout(resolve, wait) })
    const probed = probeProcess(pid)
    if (probed.state === 'present') return 'present'
    lastState = probed.state
  }
  return lastState
}

/**
 * 判断当前 host 是否跑在 Electron 桌面壳下，并取出重启所需的目标。
 *
 * 判据全部来自进程本身，不依赖任何环境变量约定：
 * - `ELECTRON_RUN_AS_NODE=1`：说明这个「node」其实是一个 Electron 可执行文件；
 * - `process.execPath` 的 basename 不是 node：排除普通的 Node 宿主；
 * - `process.ppid` 是主进程：桌面壳 spawn host 时就是父子关系。
 *
 * 任何一条不成立都返回 null，插件于是只注册状态路由、拒绝重启，绝不误杀进程。
 * @returns {{ mainPid: number, exe: string, hostPid: number } | null} 重启目标，或 null。
 */
function desktopTarget() {
  if (process.env.ELECTRON_RUN_AS_NODE !== '1') return null
  const exe = process.execPath
  if (typeof exe !== 'string' || exe === '') return null
  const name = basename(exe).toLowerCase()
  if (name === 'node' || name === 'node.exe') return null
  const mainPid = process.ppid
  if (!Number.isInteger(mainPid) || mainPid <= 1) return null
  return { mainPid, exe, hostPid: process.pid }
}

/** Host 头是否指向回环地址（含 IPv6 字面量写法）。 */
function isLoopbackHost(host) {
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]
  return name === '127.0.0.1' || name === 'localhost' || name === '[::1]' || name === '::1'
}

/** TCP 对端是否就是本机。 */
function loopbackPeer(req) {
  const address = req.socket.remoteAddress
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/**
 * 桌面壳转发过来的请求是否可以信任。
 *
 * 桌面版的页面是以 `dsh-app://` 协议装载的，页面里的 `fetch('/…')` 由壳层
 * 转发到 host 的 HTTP 端口 —— 这种转发的请求**没有 Origin 头**。所以无
 * Origin 不能直接判为不可信，而是要求其余每一条都成立：没有代理痕迹、
 * Host 是回环名字、TCP 对端是回环地址，且 `Sec-Fetch-Site` 缺省或就是
 * same-origin（跨站请求会被浏览器标成 cross-site，据此挡掉）。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @returns {boolean} 可信任时为 true。
 */
function desktopForwarded(req) {
  const site = req.headers['sec-fetch-site']
  if (site !== undefined && site !== 'same-origin') return false
  if (req.headers.forwarded !== undefined
    || req.headers['x-forwarded-for'] !== undefined
    || req.headers['x-real-ip'] !== undefined) return false
  const host = req.headers.host
  if (host === undefined || !isLoopbackHost(host)) return false
  return loopbackPeer(req)
}

/**
 * 请求是否来自可信的调用方。
 *
 * 两种可信形态：浏览器直接发来的同源请求（Origin 正好是本次请求的
 * authority），或桌面壳转发来的请求（见 {@link desktopForwarded}）。
 * 两者都要求 TCP 对端是回环地址。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @returns {boolean} 可信时为 true。
 */
function trustedRequest(req) {
  if (!loopbackPeer(req)) return false
  const host = req.headers.host
  if (host === undefined) return false
  const origin = req.headers.origin
  if (origin === undefined) return desktopForwarded(req)
  try {
    const parsed = new URL(origin)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host === host
  } catch {
    return false
  }
}

/** 组合里根本没有平台鉴权服务时的判定（调用方据此回 503 并说明原因）。 */
function missingPlatformAuth() {
  return { available: false, verdict: null, error: '本组合缺少平台鉴权服务，重启功能已禁用' }
}

/**
 * 每次 apply 独立跟踪鉴权上下文。冷启动时 connection.authentication 可能先就绪，
 * 必须等 connection 也就绪才切换，并在任一服务卸载时释放引用（#8）。
 * 旧宿主没有独立的鉴权服务，继续从原上下文调用其准入接口。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 当前插件实例的上下文。
 */
function createPlatformFence(ctx) {
  let caller = ctx
  ctx.inject(['connection', 'connection.authentication'], (authed) => {
    authed.effect(() => {
      caller = authed
      return () => { caller = ctx }
    }, 'dsh-desktop-restart: admit 调用口')
  })
  return (req) => platformFence(caller, req)
}

/**
 * 把 node:http 的请求摊成 `ConnectionTrustRequest`（`admit` 收的「请求事实」）。
 *
 * `url` 只求形状完整、不参与判定：宿主自己传进去的是
 * `new URL(req.url ?? '/', 'http://x')` 的 href（`dsh-host-webserver/src/index.ts`），
 * authority 是字面量 `x`，与插件路由拿到的真实 Host 并不一致；`isTrustedApiRequest`
 * 只读 headers，至今没有消费者解析这个字段。这里仍用 `Host` 头补成绝对地址，是为了
 * 让字段满足 `ConnectionTrustRequest` 的声明（别把裸路径交给一个可能做 `new URL` 的
 * 实现），而不是因为宿主依赖它。`headers` 原样透传，平台两种形态（`Headers` 与普通
 * 对象）都认。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @returns {{ headers: object, method?: string, url?: string, socket?: { destroyed: boolean }, signal?: AbortSignal }} 请求事实。
 */
function trustRequest(req) {
  const rawHost = req?.headers?.host
  const authority = Array.isArray(rawHost) ? rawHost[0] : rawHost
  let url = req?.url
  const absolute = typeof url === 'string' && /^[a-z][a-z0-9+.-]*:\/\//iu.test(url)
  if (typeof url === 'string' && !absolute && typeof authority === 'string' && authority !== '') {
    const scheme = req?.socket?.encrypted === true ? 'https' : 'http'
    url = `${scheme}://${authority}${url.startsWith('/') ? '' : '/'}${url}`
  }
  return {
    headers: req?.headers ?? {},
    ...(typeof req?.method === 'string' ? { method: req.method } : {}),
    ...(typeof url === 'string' ? { url } : {}),
    // 只交出 `destroyed`：平台要判断的是「这条连接还在不在」，不必把 socket 交出去。
    ...(req?.socket ? { socket: { destroyed: req.socket.destroyed === true } } : {}),
    ...(req?.signal ? { signal: req.signal } : {}),
  }
}

/**
 * DSH 0.2.3 起的准入接口：`admit(request) -> { peer } | { rejection: 401 | 403 | 503 }`。
 *
 * 503 是「凭据校验器自己失败」，和「组合里根本没有这个服务」是两回事：前者是暂
 * 时的（`available: true` + `error`，调用方回 503 并提示稍后再试），后者要人去
 * 改配置（`available: false`）。
 * @param {{ admit: (request: object) => object }} connection - connection 服务。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @returns {{ available: boolean, verdict: 401 | 403 | null, error: string | null }} 判定。
 */
function admitFence(connection, req) {
  let admission
  try {
    admission = connection.admit(trustRequest(req))
  } catch (error) {
    return { available: true, verdict: null, error: String((error && error.message) || error) }
  }
  // 同步门里判不了异步结果；宁可拒绝也不放行（真改成 async 时这条会立刻暴露）。
  if (typeof admission?.then === 'function') {
    // 判了 thenable 还要把它接住：这条分支将来只会在「admit 变异步」时走到，而那时候
    // 最可能的结局是 reject —— 未处理的 rejection 按 Node 默认策略终止进程，正好把
    // 我们要重启的宿主弄死。
    void Promise.resolve(admission).catch(() => {})
    return { available: true, verdict: null, error: '平台鉴权接口返回了 Promise，本插件尚不支持异步准入' }
  }
  const rejection = admission?.rejection
  if (rejection === 401 || rejection === 403) return { available: true, verdict: rejection, error: null }
  if (rejection === 503) return { available: true, verdict: null, error: '平台鉴权服务暂时不可用（凭据校验失败）' }
  // 只有「明说放行」（带 `peer`）才继续往下走。`PeerAdmission` 是封闭 union，多出来
  // 的形状只可能来自上游扩值、或别的组合塞了个同名方法 —— 两种都不该当成放行：本
  // 插件第二道门在无 Origin 时会退到「回环 Host + 回环对端」的判据（{@link desktopForwarded}），
  // 本机一个 `curl` 就能过，`admit` 是写路由唯一的凭据门。
  if (admission !== null && typeof admission === 'object' && admission.peer !== null && admission.peer !== undefined) {
    return { available: true, verdict: null, error: null }
  }
  return { available: true, verdict: null, error: '平台鉴权接口返回了未识别的结果，已拒绝执行' }
}

/**
 * DSH 0.2.1–0.2.2 的准入接口：`requestRejection(request) -> 401 | 403 | undefined`。
 * 0.2.2-rc.2 起标记弃用、0.2.3 删除，保留是为了让插件在旧宿主上继续能跑。
 * @param {{ requestRejection: (request: object) => unknown }} connection - connection 服务。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @returns {{ available: boolean, verdict: 401 | 403 | null, error: string | null }} 判定。
 */
function rejectionFence(connection, req) {
  let rejection
  try {
    rejection = connection.requestRejection(req)
  } catch (error) {
    return { available: true, verdict: null, error: String((error && error.message) || error) }
  }
  if (rejection === 401 || rejection === 403) return { available: true, verdict: rejection, error: null }
  return { available: true, verdict: null, error: null }
}

/**
 * 平台的浏览器信任栅栏 + 浏览器鉴权（本插件的第二道门，2026-10-15 补）。
 *
 * DSH 自己用 `@deepseek-ai/dsh-client-connection` 的 `api-request-trust` 挡 `/api`：
 * Host 必须是回环（或部署声明的受信主机）、带 Origin 时必须与 Host 相等、
 * `sec-fetch-site: cross-site` 直接拒；过了栅栏但**没带浏览器 cookie** 的请求回 401。
 * 平台把这两步原样开放给插件路由，接口名换过一次：
 * `ctx.connection.requestRejection(request) -> 401 | 403 | undefined`（0.2.1–0.2.2），
 * `ctx.connection.admit(request) -> { peer } | { rejection }`（0.2.3 起，旧名已删）。
 * 两个名字都探、新的优先 —— 只认旧名的实现在 0.2.3 上会把整条写路由关成 503
 * （2026-11-28 实测：面板报「本组合缺少平台鉴权服务」，重启按钮直接变灰）。
 * 0.2.3 的 `admit` 还必须从注入过 `connection.authentication` 的上下文发起，否则抛
 * `cannot get property "connection.authentication" without inject`（同日在 alpha.2 与
 * alpha.3 真机实测，只补名字不改注入时写路由仍是 503）—— 见 {@link createPlatformFence}。
 *
 * 本插件原先只做了栅栏那一半（{@link trustedRequest}），而且为了兼容桌面壳
 * 转发的「无 Origin」请求把口子开大 —— 于是一个普通本机进程不带任何头就能发号
 * 施令（2026-10-15 实测：`curl` 打到只读的 status 路由回 200）。这里补上缺失的
 * 浏览器鉴权那一半：不带头、不带会话 cookie 的本机进程会被挡在 401。
 *
 * 取不到 `connection`（组合里没有它）时回 `available: false`，调用方退回原先
 * 那套自检 —— 这条依赖是**可选**的，绝不让插件在缺它的组合里起不来。
 * @param {{ get?: (name: string) => unknown }} ctx - host 上下文。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @returns {{ available: boolean, verdict: 401 | 403 | null, error: string | null }} 判定。
 */
function platformFence(ctx, req) {
  let connection
  try {
    connection = typeof ctx?.get === 'function' ? ctx.get('connection') : undefined
  } catch (error) {
    return { available: false, verdict: null, error: String((error && error.message) || error) }
  }
  if (connection === undefined || connection === null) return missingPlatformAuth()
  // 新名字优先：0.2.3 起旧名已被删除，先探旧名等于在新宿主上直接判「缺服务」。
  if (typeof connection.admit === 'function') return admitFence(connection, req)
  if (typeof connection.requestRejection === 'function') return rejectionFence(connection, req)
  return missingPlatformAuth()
}

/**
 * 把平台的拒绝判定翻成一句人话（区分 401 与 403，两者的修法不同）。
 * @param {{ verdict: 401 | 403 | null }} fence - {@link platformFence} 的判定。
 * @param {string} what - 被拒的操作名。
 * @returns {string} 给界面显示的说明。
 */
function describeFenceRefusal(fence, what) {
  return fence.verdict === 401
    ? `${what}需要浏览器的会话凭据，而这个请求没有带上 —— 不带 cookie 的本机进程会被挡在这里。请从 DeepSeek Harness 的页面里操作。`
    : `${what}被平台的信任栅栏拒绝：Host / Origin 或跨站标记不符。`
}

/**
 * 请求是否显式要求「我知道有东西在跑，照样重启」。
 *
 * 用查询参数而不是请求体：桌面壳转发页面 fetch 时只保证 URL 与头部到达，
 * 走 body 会平白多一种失败形态，而这里需要的东西只有一个布尔值。
 * @param {string | undefined} url - `req.url`。
 * @returns {boolean} 带 `?force=1` 时为 true。
 */
function forceRequested(url) {
  try {
    return new URL(url ?? '/', 'http://127.0.0.1').searchParams.get('force') === '1'
  } catch {
    return false
  }
}

/**
 * 请求是否要求「等空闲再重启」（挂起等待，守卫安静后自动执行）。
 * @param {string | undefined} url - `req.url`。
 * @returns {boolean} 默认 true：这是兼容既有“默认等空闲”的策略，不是参数是否出现的检测。
 */
function shouldWaitForIdle(url) {
  // 2026-10-22 用户决定：**默认先等空闲**再重启，避免把正在生成的回合拦腰砍断。
  // 显式跳过用 `?now=1`（界面上「仍要立即重启」会带上），`?wait=0` 等价；
  // `?wait=1` 仍然表示「明确要求等待」。
  try {
    const params = new URL(url ?? '/', 'http://127.0.0.1').searchParams
    if (params.get('now') === '1') return false
    if (params.get('wait') === '0') return false
    return true
  } catch {
    return true
  }
}

/**
 * 请求是否要求取消挂起的「等空闲再重启」。
 * @param {string | undefined} url - `req.url`。
 * @returns {boolean} 带 `?cancelWait=1` 时为 true。
 */
function cancelWaitRequested(url) {
  try {
    return new URL(url ?? '/', 'http://127.0.0.1').searchParams.get('cancelWait') === '1'
  } catch {
    return false
  }
}

/**
 * 请求是否要求「只等当前这一轮答完就重启」（2026-12-18 晚）。
 * @param {string | undefined} url - `req.url`。
 * @returns {boolean} 带 `?waitTurn=1` 时为 true。
 */
function turnWaitRequested(url) {
  try {
    return new URL(url ?? '/', 'http://127.0.0.1').searchParams.get('waitTurn') === '1'
  } catch {
    return false
  }
}

/**
 * 一个目录是不是可用的 profile 目录。
 *
 * 只认同时具备 `package.json` 与 `node_modules` 的目录：桌面宿主把它当
 * argv 传进来，`dsh web` 下同样的位置是别的东西，猜错就会去读错文件。
 * @param {unknown} candidate - 待检查的路径。
 * @returns {string | null} 可用时返回该路径，否则 null。
 */
function validProfileDir(candidate) {
  if (typeof candidate !== 'string' || candidate === '') return null
  try {
    if (!statSync(candidate).isDirectory()) return null
    if (!existsSync(join(candidate, 'package.json'))) return null
    if (!existsSync(join(candidate, 'node_modules'))) return null
    return candidate
  } catch {
    return null
  }
}

/**
 * 定位当前 profile 目录（用于查「有没有安装正在进行」）。
 * @returns {string | null} 目录，或 null（定位不到时守卫静默跳过）。
 */
function resolveProfileDir() {
  return validProfileDir(process.env.DSH_PROFILE_DIR)
    ?? validProfileDir(process.argv[3])
    ?? validProfileDir(join(DSH_HOME, 'profiles', 'desktop'))
}

/**
 * 记录里的那次运行，现在还活着吗。
 *
 * 判据照抄应用自己（@deepseek-ai/dsh-plugin-manager 的 `treeAlive`）：
 * `process.kill(pid, 0)` 不抛就算活着。Windows 上记录里的 `grouped` 一直是
 * false（不另起进程组），那个 pid 就是 pnpm 本身；POSIX 上 grouped 为真时
 * 要探测整个进程组，用负号。
 *
 * 抛异常一律按「已经没了」处理 —— 与上游一致（它也把 ESRCH/EPERM 当成不在），
 * 免得两边的判断打架。
 * @param {{ pid?: number | null, grouped?: boolean }} run - 记录内容。
 * @returns {boolean} 还活着返回 true。
 */
function runAlive(run) {
  const pid = run?.pid
  if (!Number.isInteger(pid) || pid <= 0) return false
  const target = run.grouped === true && process.platform !== 'win32' ? -pid : pid
  try {
    process.kill(target, 0)
    return true
  } catch {
    return false
  }
}

/**
 * profile 上是否有一个 pnpm 运行**正在**写它。
 *
 * 凭据是应用自己的 `.plugin-manager/run.json`：每次包操作开始时写下、结束时
 * 删除（见 @deepseek-ai/dsh-plugin-manager 的 recordRun），内容是
 * `{ pid, grouped }`。但「记录还在」不等于「还在装」—— 应用被硬杀或崩溃时
 * 记录会留存（应用自己发现后会等 5 秒，然后删掉它）。所以这里再问一句：
 * **记录里的那个进程现在还在不在**。
 *
 * - 进程活着 → 真在装，`blocked: true`，调用方应当硬拦；
 * - 进程已退出 → 崩溃残留，`active: false`，不该拿它拦人；
 * - 读不出 pid（文件半截、格式变了）→ 判不了，`active: true` 但
 *   `blocked: false`，只警告、可 force，宁可多问一次。
 *
 * 只读不写：本插件不删别人的记录（应用自己会清）。定位不到 profile 时返回
 * `known: false`，调用方静默跳过守卫。
 * @param {string | null} dir - profile 目录。
 * @returns {{ known: boolean, active: boolean, blocked: boolean, running: boolean, pid: number | null, record: string | null }} 状态。
 */
function installInProgress(dir) {
  const absent = { known: true, active: false, blocked: false, running: false, pid: null, record: null }
  if (dir === null) return { ...absent, known: false }
  const record = join(dir, '.plugin-manager', 'run.json')
  if (!existsSync(record)) return absent
  let pid = null
  let grouped = false
  try {
    const parsed = JSON.parse(readFileSync(record, 'utf8'))
    if (Number.isInteger(parsed?.pid) && parsed.pid > 0) pid = parsed.pid
    grouped = parsed?.grouped === true
  } catch {
    /* 读不动或内容坏了：判不了，按「有记录」处理，只警告 */
  }
  if (pid === null) return { known: true, active: true, blocked: false, running: false, pid: null, record }
  if (!runAlive({ pid, grouped })) {
    // 进程已经退出：这是崩溃/硬杀留下的残留记录，不该拿它拦人。
    return { known: true, active: false, blocked: false, running: false, pid, record }
  }
  return { known: true, active: true, blocked: true, running: true, pid, record }
}

/**
 * 现在停掉宿主会打断什么工作。
 *
 * 判据复刻应用自己的 `hasDesktopActiveTasks`：有正在生成/跑工具的智能体、
 * 有排队消息、或有正在跑/正在停的后台任务。`agents` 与 `jobs` 都是可选
 * 服务，取不到或列表不可判读就回 `known: false`；普通请求继续等待，
 * 显式强制仍须经过安装和实例身份硬守卫。
 * @param {{ get?: (name: string) => unknown }} ctx - host 上下文。
 * @returns {{ known: boolean, active: boolean, turns: number, queued: number, jobs: number, sessions: number, runningNames: string[], jobNames: string[], runningSessions: {id: string, title: string, turnSeq: number | null}[] }} 快照。
 *   `runningNames` / `jobNames` 只用来在面板上说明「是谁在跑」（2026-12-18）：会话标题取自
 *   `sessionTitle` 服务（可选，取不到就不列），后台任务用任务自己的 label。绝不把原始日志
 *   或路径带给界面。`runningSessions` 带上会话 id 与当前这一轮的起始序号（2026-12-18 晚）：
 *   id 用来让界面点击名字跳回会话，`turnSeq` 来自 `agents.turnBoundaryOf(session).openTurnStartSeq`
 *   （可选，宿主没这个接口就是 null），给「只等当前这一轮答完」判断这一轮有没有换过。
 */
function taskSnapshot(ctx) {
  const empty = { known: false, active: false, turns: 0, queued: 0, jobs: 0, sessions: 0, runningNames: [], jobNames: [], runningSessions: [] }
  try {
    const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
    const jobs = typeof ctx?.get === 'function' ? ctx.get('jobs') : undefined
    if (agents === undefined || jobs === undefined) return empty
    if (typeof agents?.list !== 'function' || typeof jobs?.list !== 'function') return empty
    const live = agents.list()
    if (!Array.isArray(live)) return empty
    // 会话标题是可选信息：服务缺失、抛错、标题还没生成，都只是不列名字，不影响忙闲判定。
    let titles
    try { titles = typeof ctx?.get === 'function' ? ctx.get('sessionTitle') : undefined } catch { titles = undefined }
    const titleOf = (agent) => {
      try {
        if (titles === undefined || titles === null || typeof titles.get !== 'function') return ''
        const snapshot = titles.get(agent?.session)
        return snapshot !== undefined && snapshot !== null && typeof snapshot.title === 'string' ? snapshot.title.trim() : ''
      } catch { return '' }
    }
    let turns = 0
    let queued = 0
    const runningNames = []
    const runningSessions = []
    for (const agent of live) {
      if (agent?.status === 'running') {
        turns += 1
        const title = titleOf(agent)
        if (title !== '' && !runningNames.includes(title)) runningNames.push(title)
        let id = ''
        try { id = typeof agent?.id === 'string' ? agent.id : (typeof agent?.session?.id === 'string' ? agent.session.id : '') } catch { id = '' }
        let turnSeq = null
        try {
          if (typeof agents.turnBoundaryOf === 'function') {
            const boundary = agents.turnBoundaryOf(agent.session)
            if (Number.isInteger(boundary?.openTurnStartSeq)) turnSeq = boundary.openTurnStartSeq
          }
        } catch { turnSeq = null }
        if (id !== '') runningSessions.push({ id, title, turnSeq })
      }
      const inbox = agent?.inbox
      const nextTurn = Array.isArray(inbox?.nextTurn) ? inbox.nextTurn.length : 0
      const nextStep = Array.isArray(inbox?.nextStep) ? inbox.nextStep.length : 0
      if (nextTurn > 0 || nextStep > 0) queued += 1
    }
    let running = 0
    const jobNames = []
    // `jobs.list(caller)` 会同时给出该会话自己的任务和未归属任务 —— 未归属任务会被全局与每个会话各列一次。
    // 数个数必须按任务 id 去重（2026-12-18 晚），否则一个全局任务会被数成 N+1 个。
    const seenRunningJobs = new Set()
    // 第一个 undefined 是全局花名册，后面每个是各会话自己的任务 —— 与应用的写法一致。
    for (const agent of [undefined, ...live]) {
      const list = jobs.list(agent?.id)
      if (!Array.isArray(list)) return { known: false, active: turns > 0 || queued > 0 || running > 0, turns, queued, jobs: running, sessions: live.length, runningNames, jobNames, runningSessions }
      for (const job of list) {
        if (job?.status === 'running' || job?.status === 'stopping') {
          const jobId = typeof job?.id === 'string' && job.id !== '' ? job.id : null
          if (jobId !== null) {
            if (seenRunningJobs.has(jobId)) continue
            seenRunningJobs.add(jobId)
          }
          running += 1
          // 同一个任务可能同时出现在全局与所属会话两个列表里：按 id 去重，只列一次。
          const label = typeof job?.label === 'string' ? job.label.trim() : ''
          if (label !== '' && !jobNames.includes(label)) jobNames.push(label)
        }
      }
    }
    return { known: true, active: turns > 0 || queued > 0 || running > 0, turns, queued, jobs: running, sessions: live.length, runningNames, jobNames, runningSessions }
  } catch {
    return empty
  }
}

/**
 * 把「会打断什么」写成一句人话。
 * @param {ReturnType<typeof taskSnapshot>} tasks - 任务快照。
 * @param {ReturnType<typeof installInProgress>} installs - 安装状态。
 * @returns {string[]} 逐条原因；没有则空数组。
 */
function guardReasons(tasks, installs) {
  const reasons = []
  if (tasks.known && tasks.active) {
    const runningParts = []
    if (tasks.turns > 0) runningParts.push(`${String(tasks.turns)} 项正在生成或运行工具`)
    if (tasks.jobs > 0) runningParts.push(`${String(tasks.jobs)} 个后台任务在跑`)
    const hasRunning = runningParts.length > 0
    const hasQueued = tasks.queued > 0
    if (hasRunning && hasQueued) {
      reasons.push(`有任务正在运行（${runningParts.join('、')}），另有 ${String(tasks.queued)} 个会话有待处理的排队消息`)
    } else if (hasRunning) {
      reasons.push(`有任务正在运行（${runningParts.join('、')}）`)
    } else if (hasQueued) {
      reasons.push(`有待处理的排队消息（${String(tasks.queued)} 个会话）`)
    } else {
      reasons.push('有任务正在运行')
    }
  }
  if (installs.active) {
    reasons.push(installs.running === true
      ? '插件正在安装或更新（记录里的进程还在跑）'
      : '插件目录上留着一条安装记录，但读不出是哪个进程（无法确认是否还在装）')
  }
  return reasons
}

/**
 * 一次守卫检查。
 * @param {{ get?: (name: string) => unknown }} ctx - host 上下文。
 * @param {string | null} dir - profile 目录。
 * @returns {{ active: boolean, reasons: string[], tasks: object, installs: object }} 守卫结果。
 */
function guardSnapshot(ctx, dir) {
  const tasks = taskSnapshot(ctx)
  const installs = installInProgress(dir)
  const reasons = guardReasons(tasks, installs)
  return { active: reasons.length > 0, reasons, tasks, installs }
}

/**
 * 交接目录只保留最近 {@link STATE_KEEP} 组。
 *
 * 每次重启写一份 handoff 与一份 log，从来不清就是无限增长。按文件名里的
 * 时间戳分组（同一组的两个文件同名不同后缀），旧的整组删掉。
 * @param {string} dir - 交接目录。
 */
function pruneState(dir) {
  try {
    const stamps = new Set()
    for (const name of readdirSync(dir)) {
      const match = /^(?:handoff|restart)-(.+)\.(?:json|log)$/u.exec(name)
      if (match !== null) stamps.add(match[1])
    }
    for (const stamp of [...stamps].sort().reverse().slice(STATE_KEEP)) {
      for (const name of [`handoff-${stamp}.json`, `restart-${stamp}.log`]) {
        try {
          unlinkSync(join(dir, name))
        } catch {
          /* 已经被删掉或本来就没有 */
        }
      }
    }
    // Retire only completed records, per profile. Pending/unknown operations and
    // records referenced by unread diagnostics are evidence, not cleanup targets.
    const names = readdirSync(dir)
    const nameSet = new Set(names)
    const profiles = new Map()
    const unlinkAckFor = (id) => {
      const ackName = `ack-${id}.json`
      if (!nameSet.has(ackName)) return
      try { unlinkSync(join(dir, ackName)) } catch { /* 已被删掉 */ }
    }
    for (const name of names) {
      const opMatch = /^op-([a-zA-Z0-9-]+)\.json$/u.exec(name)
      if (opMatch === null) continue
      const opId = opMatch[1]
      let opRes
      try {
        opRes = parseOpRecordRaw(readFileSync(join(dir, name), 'utf8'), {
          expectedId: opId,
          allowMissingId: false,
          allowMissingProfile: true,
        })
      } catch { continue }
      if (!opRes.ok) continue
      const rawOp = opRes.op
      let ack = null
      const ackName = `ack-${opId}.json`
      if (nameSet.has(ackName)) {
        try {
          const ackRes = parseAckRecord(readFileSync(join(dir, ackName), 'utf8'), {
            expectedId: opId,
            ...(typeof rawOp.profileId === 'string' && rawOp.profileId !== '' ? { expectedProfileId: rawOp.profileId } : {}),
          })
          if (ackRes.ok) ack = ackRes.ack
        } catch { /* ack unreadable */ }
      }
      const op = projectOpWithAck(rawOp, ack)
      if (op.schema !== 1 || !['ok', 'failed'].includes(op.result) || !Number.isFinite(Date.parse(op.updatedAt))) continue
      const unread = names.some(notice => notice.startsWith('notice-')
        && (notice.endsWith(`-${op.id}-failed.json`) || notice.endsWith(`-${op.id}-unknown.json`))
        && !nameSet.has(notice.slice(0, -5) + '.read'))
      if (unread) continue
      const updatedMs = Date.parse(op.updatedAt)
      if (typeof op.profileId !== 'string') {
        if (Date.now() - updatedMs > 7 * 86400000) {
          unlinkSync(join(dir, name))
          unlinkAckFor(op.id)
        }
        continue
      }
      if (!profiles.has(op.profileId)) profiles.set(op.profileId, [])
      profiles.get(op.profileId).push({ name, id: op.id, at: updatedMs })
    }
    for (const records of profiles.values()) {
      records.sort((a, b) => b.at - a.at || b.name.localeCompare(a.name))
      for (const record of records.slice(STATE_KEEP)) {
        unlinkSync(join(dir, record.name))
        unlinkAckFor(record.id)
      }
    }
    // Retire expired orphan ack-*.json files whose paired op-*.json is gone so ack files do not grow unbounded.
    for (const name of names) {
      const ackMatch = /^ack-([a-zA-Z0-9-]+)\.json$/u.exec(name)
      if (ackMatch === null) continue
      const ackId = ackMatch[1]
      if (nameSet.has(`op-${ackId}.json`)) continue
      try {
        const full = join(dir, name)
        let refMs = NaN
        try {
          const parsed = JSON.parse(readFileSync(full, 'utf8'))
          refMs = Date.parse(String(parsed?.updatedAt ?? parsed?.clientReadyAt ?? parsed?.hostReadyAt ?? ''))
        } catch { /* corrupt orphan ack: fall back to file mtime */ }
        if (!Number.isFinite(refMs)) refMs = Number(statSync(full).mtimeMs)
        if (Number.isFinite(refMs) && Date.now() - refMs > 7 * 86400000) unlinkSync(full)
      } catch { /* 已被删掉 */ }
    }
    // 2026-11-24：自动续跑在 0.4.5 已整体移除，代码里不再有任何地方读 resume-*.json。
    // 它们成了纯孤儿（每次重启还写一份），直接清掉。
    for (const name of readdirSync(dir)) {
      if (!/^resume-[a-f0-9]{32,}\.json$/u.test(name)) continue
      try { unlinkSync(join(dir, name)) } catch { /* 已被删掉 */ }
    }
  } catch {
    /* 清理失败不该拖累重启 */
  }
}

/**
 * 写交接描述，并拉起分离的 helper。
 *
 * helper 用 `process.execPath`（就是桌面应用本身）加 `ELECTRON_RUN_AS_NODE=1`
 * 启动，因此不依赖系统 Node、也不依赖 `dsh` 在 PATH 里。
 * @param {{ mainPid: number, exe: string, hostPid: number }} target - 重启目标。
 * @param {number | null} port - host 正在监听的端口，helper 会等它释放。
 * @param {string} restartId - 由新 Host 回传的单次重启 nonce。
 * @returns {{ hostPid: number, mainPid: number, helperPid: number | undefined, logPath: string }} 交接结果。
 */
/**
 * 一次重启的操作记录（2026-10-21 DR-OPT-02 第 1 项）。
 *
 * 一份最小状态机，**helper 推进、宿主与界面读同一份** —— 202 之后 helper 若
 * 拒绝或失败，界面能拿到结论，而不是停在「已排程」。
 * 阶段：scheduled → verify → stop → port-wait → launch → ready → done
 * 结果：pending | ok | failed | unknown（unknown = 结果未知，需人工核对）
 * 只放脱敏信息：不回写命令行、凭据、完整私有路径。
 */
const OP_SCHEMA = 1
/** 各阶段允许出现在摘要里的键名。 */
const OP_STAGES = ['verify', 'stop', 'portWait', 'launch', 'readyWait', 'ready']

function opFileOf(restartId) {
  return join(STATE_DIR, `op-${String(restartId)}.json`)
}

function ackFileOf(restartId) {
  return join(STATE_DIR, `ack-${String(restartId)}.json`)
}

/** 读操作记录；形状或身份不对就当作没有（不猜、不改写）。 */
function readOp(restartId, expectedProfileId = undefined) {
  const res = readOpWithRaw(restartId, expectedProfileId)
  if (!res.ok || res.missing) return null
  return res.op
}

function readAck(restartId, expectedProfileId = undefined, options = {}) {
  const file = ackFileOf(restartId)
  try {
    const raw = readFileSync(file, 'utf8')
    const checked = parseAckRecord(raw, {
      expectedId: String(restartId ?? ''),
      ...(typeof expectedProfileId === 'string' && expectedProfileId !== '' ? { expectedProfileId } : {}),
      ...(Number.isInteger(options.expectedHostPid) && options.expectedHostPid > 0 ? { expectedHostPid: options.expectedHostPid } : {}),
      ...(Number.isFinite(options.minHostReadyAtMs) ? { minHostReadyAtMs: options.minHostReadyAtMs } : {}),
    })
    return checked.ok ? checked.ack : null
  } catch {
    return null
  }
}

function readEffectiveOp(restartId, expectedProfileId = undefined) {
  const op = readOp(restartId, expectedProfileId)
  if (op === null) return null
  const opStartMs = Date.parse(String(op.startedAt ?? ''))
  const relaunchStartMs = Date.parse(String(op.relaunchStartedAt ?? ''))
  const minHostMs = Number.isFinite(opStartMs) && Number.isFinite(relaunchStartMs)
    ? Math.max(opStartMs, relaunchStartMs)
    : (Number.isFinite(opStartMs) ? opStartMs : (Number.isFinite(relaunchStartMs) ? relaunchStartMs : NaN))
  const ack = readAck(restartId, expectedProfileId ?? (typeof op.profileId === 'string' ? op.profileId : undefined), {
    ...(Number.isFinite(minHostMs) ? { minHostReadyAtMs: minHostMs } : {}),
  })
  return projectOpWithAck(op, ack, {
    ...(typeof expectedProfileId === 'string' && expectedProfileId !== '' ? { expectedProfileId } : {}),
  })
}

function nonNegativeIntOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null
}

function readOpWithRaw(restartId, expectedProfileId = undefined) {
  const file = opFileOf(restartId)
  try {
    const raw = readFileSync(file, 'utf8')
    const checked = parseOpRecordRaw(raw, {
      expectedId: String(restartId ?? ''),
      ...(typeof expectedProfileId === 'string' && expectedProfileId !== '' ? { expectedProfileId } : {}),
      allowMissingId: false,
      allowMissingProfile: true,
    })
    if (checked.ok) return { ok: true, missing: false, raw, op: checked.op }
    console.error('op record read failed: invalid operation record (' + checked.reason + '); original record preserved')
    return { ok: false, missing: false, raw: null, op: null }
  } catch (error) {
    if (error.code === 'ENOENT') return { ok: true, missing: true, raw: null, op: {} }
    console.error('op record read failed:', error.code ?? error.name, '; original record preserved')
    return { ok: false, missing: false, raw: null, op: null }
  }
}

function readAckWithRaw(restartId, expectedProfileId = undefined) {
  const file = ackFileOf(restartId)
  try {
    const raw = readFileSync(file, 'utf8')
    const checked = parseAckRecord(raw, {
      expectedId: String(restartId ?? ''),
      ...(typeof expectedProfileId === 'string' && expectedProfileId !== '' ? { expectedProfileId } : {}),
    })
    if (checked.ok) return { ok: true, missing: false, raw, ack: checked.ack }
    console.error('ack record read failed: invalid ack record (' + checked.reason + '); original record preserved')
    return { ok: false, missing: false, raw: null, ack: null }
  } catch (error) {
    if (error.code === 'ENOENT') return { ok: true, missing: true, raw: null, ack: null }
    console.error('ack record read failed:', error.code ?? error.name, '; original record preserved')
    return { ok: false, missing: false, raw: null, ack: null }
  }
}

function isRecoveryEligible(op, profileId, hostPid) {
  if (op === null || typeof op !== 'object') return false
  if (op.profileId !== profileId || op.readyHostPid !== hostPid) return false
  if (typeof op.clientReadyAt === 'string' && op.clientReadyAt !== '') return false
  if (op.result === 'pending') return true
  if (op.result === 'unknown' && op.reason === 'ready-unconfirmed' && op.helperVerified === true && op.relaunchAlive !== false) return true
  if (op.result === 'ok' && op.reason === 'ready-host-only') return true
  return false
}

function mergeOpUpdate(previous, patch, fixed = {}) {
  const allowHostOnlyReasonUpgrade = previous?.result === 'ok'
    && previous?.reason === 'ready-host-only'
    && patch?.reason === 'ready-without-port'
  const merged = sharedMergeOpUpdate(previous, patch, {
    defaultId: fixed?.id ?? previous?.id,
    allowUnknownUpgrade: fixed?.allowUnknownUpgrade !== false,
    nowIso: fixed?.updatedAt,
  })
  if (merged.conflict) return merged
  if (allowHostOnlyReasonUpgrade) {
    merged.next.reason = 'ready-without-port'
    delete merged.next.summaryOverride
  }
  const next = { ...merged.next, ...fixed }
  if (patch?.summaryOverride === null || next.summaryOverride === null) delete next.summaryOverride
  return { conflict: false, reason: null, next }
}

/** 写独立回执记录（ack-<id>.json，宿主与客户端单向拥有，不与 helper 争抢 op 文件）。 */
function writeAckAtomic(restartId, patch, options = {}) {
  const file = ackFileOf(restartId)
  const expectedProfileId = typeof patch?.profileId === 'string' && patch.profileId !== '' ? patch.profileId : undefined
  const first = readAckWithRaw(restartId, expectedProfileId)
  if (!first.ok) return null
  const firstBuilt = buildHostAckRecord(first.ack, { ...patch, id: restartId }, options)
  if (firstBuilt.conflict) {
    console.error('ack record update skipped:', firstBuilt.reason)
    return null
  }
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(temporary, `${JSON.stringify(firstBuilt.next, null, 2)}\n`, 'utf8')
    let finalNext = firstBuilt.next
    const second = readAckWithRaw(restartId, expectedProfileId)
    if (!second.ok) {
      try { unlinkSync(temporary) } catch { /* absent */ }
      return null
    }
    if (second.raw !== first.raw) {
      const rebuilt = buildHostAckRecord(second.ack, { ...patch, id: restartId }, options)
      if (rebuilt.conflict) {
        try { unlinkSync(temporary) } catch { /* absent */ }
        console.error('ack record concurrent conflict:', rebuilt.reason)
        return null
      }
      finalNext = rebuilt.next
      writeFileSync(temporary, `${JSON.stringify(finalNext, null, 2)}\n`, 'utf8')
      const third = readAckWithRaw(restartId, expectedProfileId)
      if (!third.ok || third.raw !== second.raw) {
        try { unlinkSync(temporary) } catch { /* absent */ }
        console.error('ack record concurrent write aborted after retry')
        return null
      }
    }
    renameSync(temporary, file)
    if (first.ack?.hostReadyAt !== finalNext.hostReadyAt
      || first.ack?.clientReadyAt !== finalNext.clientReadyAt
      || first.ack?.readyHostPort !== finalNext.readyHostPort) {
      historyEpoch += 1
    }
    return finalNext
  } catch {
    try { unlinkSync(temporary) } catch { /* absent */ }
    return null
  }
}

/** 合并写操作记录（原子改名），带终态护栏与写前双读防并发覆盖（仅用于 helper 拉起前/失败兜底）。 */
function patchOp(restartId, patch) {
  const file = opFileOf(restartId)
  const fixed = { id: restartId, schema: OP_SCHEMA, updatedAt: new Date().toISOString() }
  const first = readOpWithRaw(restartId)
  if (!first.ok) return null
  const firstMerged = mergeOpUpdate(first.op, patch, fixed)
  if (firstMerged.conflict) {
    console.error('op record update skipped:', firstMerged.reason)
    return null
  }
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(temporary, `${JSON.stringify(firstMerged.next, null, 2)}\n`, 'utf8')
    let finalNext = firstMerged.next
    const second = readOpWithRaw(restartId)
    if (!second.ok) {
      try { unlinkSync(temporary) } catch { /* absent */ }
      return null
    }
    if (second.raw !== first.raw) {
      const remerged = mergeOpUpdate(second.op, patch, { ...fixed, updatedAt: new Date().toISOString() })
      if (remerged.conflict) {
        try { unlinkSync(temporary) } catch { /* absent */ }
        console.error('op record concurrent conflict:', remerged.reason)
        return null
      }
      finalNext = remerged.next
      writeFileSync(temporary, `${JSON.stringify(finalNext, null, 2)}\n`, 'utf8')
      const third = readOpWithRaw(restartId)
      if (!third.ok || third.raw !== second.raw) {
        try { unlinkSync(temporary) } catch { /* absent */ }
        console.error('op record concurrent write aborted after retry')
        return null
      }
    }
    renameSync(temporary, file)
    if (typeof patch.result === 'string' || (typeof finalNext.result === 'string' && first.op.result !== finalNext.result)) {
      historyEpoch += 1
    }
    return finalNext
  } catch {
    try { unlinkSync(temporary) } catch { /* absent */ }
    return null
  }
}

/**
 * 从操作记录里汇总「插件重启历史」（2026-11-27）。
 *
 * 只统计**插件发起**的重启 —— 手动退出重开不会写 op 记录，所以调用方
 * 必须把它标成「插件重启历史」，不能叫「重启历史」，否则用户会以为记录丢了。
 *
 * 统计口径（v5 按当前配置聚合）：
 *   · 归属：传入 `profileId` 时只保留当前配置与无 `profileId` 的合法旧记录；排除其他配置的记录
 *   · 列表：终态记录（ok / failed / unknown，含定时关闭），按时间倒序
 *   · 耗时：仅成功重启（ok 且非 stopped-by-schedule）参与；优先统一使用 windowMs，无 windowMs 时统一使用 stages.readyWait
 * @param {string} dir - 状态目录。
 * @param {number} limit - 最多返回多少条。
 * @param {string | null} [profileId] - 当前配置标识（传 null 时不过滤配置，供历史单元测试兼容）。
 * @returns {{count: number, stats: object | null, items: object[]}} 汇总。
 */
function restartHistory(dir, limit, profileId = null) {
  const items = []
  let names
  try { names = readdirSync(dir) } catch { return { count: 0, stats: null, items: [] } }
  const nameSet = new Set(names)
  const expectedProfile = typeof profileId === 'string' && profileId !== '' ? profileId : null
  for (const name of names) {
    const match = /^op-([a-zA-Z0-9-]+)\.json$/u.exec(name)
    if (match === null) continue
    const opId = match[1]
    let opRes
    try {
      opRes = parseOpRecordRaw(readFileSync(join(dir, name), 'utf8'), {
        expectedId: opId,
        expectedProfileId: expectedProfile ?? undefined,
        allowMissingId: false,
        allowMissingProfile: true,
      })
    } catch { continue }
    if (!opRes.ok) continue
    const rawOp = opRes.op
    const opStartedMs = Date.parse(String(rawOp.startedAt ?? ''))
    const opRelaunchMs = Date.parse(String(rawOp.relaunchStartedAt ?? ''))
    const minHostMs = Number.isFinite(opStartedMs) && Number.isFinite(opRelaunchMs)
      ? Math.max(opStartedMs, opRelaunchMs)
      : (Number.isFinite(opStartedMs) ? opStartedMs : (Number.isFinite(opRelaunchMs) ? opRelaunchMs : NaN))
    let ack = null
    const ackName = `ack-${opId}.json`
    if (nameSet.has(ackName)) {
      try {
        const ackRes = parseAckRecord(readFileSync(join(dir, ackName), 'utf8'), {
          expectedId: opId,
          ...(expectedProfile !== null ? { expectedProfileId: expectedProfile } : {}),
          ...(Number.isFinite(minHostMs) ? { minHostReadyAtMs: minHostMs } : {}),
        })
        if (ackRes.ok) ack = ackRes.ack
      } catch { /* ack missing/corrupt */ }
    }
    const op = projectOpWithAck(rawOp, ack, {
      ...(expectedProfile !== null ? { expectedProfileId: expectedProfile } : {}),
    })
    if (op === null || op.schema !== 1) continue
    if (!['ok', 'failed', 'unknown'].includes(op.result)) continue
    const startedAt = Date.parse(op.startedAt)
    const updatedAt = Date.parse(op.updatedAt)
    if (!Number.isFinite(startedAt)) continue
    const readyWait = nonNegativeIntOrNull(op.stages?.readyWait)
    const windowMs = nonNegativeIntOrNull(op.windowMs)
    const hostReadyMs = Date.parse(String(op.hostReadyAt ?? ''))
    const clientReadyMs = Date.parse(String(op.clientReadyAt ?? ''))
    const receiptConfirmed = op.result === 'ok'
      && op.reason !== 'stopped-by-schedule'
      && op.reason !== 'ready-host-only'
      && Number.isInteger(op.readyHostPid) && op.readyHostPid > 0
      && Number.isFinite(hostReadyMs)
      && Number.isFinite(clientReadyMs)
      && clientReadyMs >= hostReadyMs
      && hostReadyMs >= startedAt
    const receiptStatus = op.reason === 'stopped-by-schedule'
      ? 'not-applicable'
      : (op.reason === 'ready-host-only'
        ? 'host-only'
        : (receiptConfirmed ? 'confirmed' : 'unconfirmed'))
    items.push({
      at: new Date(startedAt).toISOString(),
      result: op.result,
      reason: typeof op.reason === 'string' ? op.reason.slice(0, 64) : null,
      receiptStatus,
      totalMs: Number.isFinite(updatedAt) ? Math.max(0, updatedAt - startedAt) : null,
      readyWaitMs: readyWait,
      windowMs,
      stages: (() => {
        const raw = op.stages !== null && typeof op.stages === 'object' ? op.stages : {}
        const picked = {}
        for (const key of ['verify', 'stop', 'portWait', 'launch', 'readyWait', 'ready']) {
          const value = nonNegativeIntOrNull(raw[key])
          if (value !== null) picked[key] = value
        }
        return picked
      })(),
    })
  }
  items.sort((a, b) => b.at.localeCompare(a.at))
  const picked = items.slice(0, limit)
  // 统计口径 = 窗口关闭到窗口出现（windowMs），仅统计成功重启（ok 且非定时关闭 stopped-by-schedule）。
  // 无 windowMs 样本时统一退回 readyWait，绝不把两种指标混合进同一分布。
  const okRestartRows = picked.filter((row) => row.result === 'ok' && row.reason !== 'stopped-by-schedule')
  const windowSamples = okRestartRows.map((row) => row.windowMs).filter((v) => v !== null).sort((a, b) => a - b)
  const metric = windowSamples.length > 0 ? 'window' : 'readyWait'
  const samples = windowSamples.length > 0
    ? windowSamples
    : okRestartRows.map((row) => row.readyWaitMs).filter((v) => v !== null).sort((a, b) => a - b)
  let stats = null
  if (samples.length > 0) {
    const mid = samples.length >> 1
    stats = {
      metric,
      n: samples.length,
      medianMs: samples.length % 2 === 1 ? samples[mid] : Math.round((samples[mid - 1] + samples[mid]) / 2),
      avgMs: Math.round(samples.reduce((sum, v) => sum + v, 0) / samples.length),
      minMs: samples[0],
      maxMs: samples[samples.length - 1],
    }
  }
  return { count: items.length, stats, items: picked }
}

/** restartHistory 的缓存（2026-11-27）：目录 mtime 不变就不重算。 */
const historyCache = { key: null, at: 0, value: null }
let historyEpoch = 0

function restartHistoryCached(dir, limit, profileId = null) {
  const now = Date.now()
  let key = null
  try {
    const info = statSync(dir)
    key = String(info.mtimeMs) + ':' + String(info.size ?? '')
  } catch { key = null }
  key = String(key) + ':' + String(limit) + ':' + String(profileId ?? '') + ':' + String(historyEpoch)
  if (historyCache.key === key && historyCache.value !== null && now - historyCache.at < 60000) return historyCache.value
  const history = restartHistory(dir, limit, profileId)
  historyCache.key = key
  historyCache.at = now
  historyCache.value = history
  return history
}

/**
 * 脱敏摘要：只给阶段、结果、原因码与阶段耗时。
 * @param {Record<string, unknown> | null} op - 操作记录。
 * @param {number} nowMs - 当前时刻。
 * @returns {Record<string, unknown> | null} 摘要。
 */
/**
 * 把操作记录里的 `interrupted`（重启真正执行的那一刻正在跑的工作，2026-12-18 晚）折成界面用的形状。
 *
 * 记录文件可能被手改坏、也可能是别的版本写的：这里逐项校验并收口数量/长度，读不懂就当没有。
 * 名字是用户自己会话的标题与后台任务 label（与 /status 的守卫明细同源），不含日志或路径。
 * @param {unknown} raw - `op.interrupted`。
 * @returns {{ turns: number, queued: number, jobs: number, sessions: {id: string, title: string}[], jobNames: string[] } | null} 规范化后的清单；没有就 null。
 */
function interruptedSummaryOf(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const count = (value) => Number.isInteger(value) && value >= 0 ? value : 0
  const turns = count(raw.turns)
  const queued = count(raw.queued)
  const jobs = count(raw.jobs)
  const sessions = []
  if (Array.isArray(raw.sessions)) {
    for (const item of raw.sessions) {
      if (sessions.length >= 5) break
      if (item === null || typeof item !== 'object') continue
      const title = typeof item.title === 'string' ? item.title.trim() : ''
      if (title === '') continue
      sessions.push({ id: typeof item.id === 'string' ? item.id.slice(0, 96) : '', title: title.slice(0, 60) })
    }
  }
  const jobNames = []
  if (Array.isArray(raw.jobNames)) {
    for (const item of raw.jobNames) {
      if (jobNames.length >= 5) break
      if (typeof item === 'string' && item.trim() !== '') jobNames.push(item.trim().slice(0, 60))
    }
  }
  if (turns === 0 && queued === 0 && jobs === 0 && sessions.length === 0 && jobNames.length === 0) return null
  return { turns, queued, jobs, sessions, jobNames }
}

function opSummary(op, nowMs) {
  if (op === null) return null
  const startedAtMs = Date.parse(String(op.startedAt ?? ''))
  const rawStages = op.stages !== null && typeof op.stages === 'object' ? op.stages : {}
  const stages = {}
  for (const key of OP_STAGES) {
    const value = nonNegativeIntOrNull(rawStages[key])
    if (value !== null) stages[key] = value
  }
  const result = op.result === 'ok' || op.result === 'failed' || op.result === 'unknown' ? op.result : 'pending'
  return {
    id: String(op.id),
    phase: typeof op.phase === 'string' ? op.phase.slice(0, 32) : 'unknown',
    result,
    reason: typeof op.reason === 'string' ? op.reason.slice(0, 64) : null,
    stages,
    ageMs: Number.isFinite(startedAtMs) ? Math.max(0, nowMs - startedAtMs) : null,
    argsPreserved: op.argsPreserved === true,
    // 是否用进程身份（而不只是 PID 存活）确认过 helper；查询做不到时保持 false，
    // 界面据此不说「已退出」这种没证据的话。
    helperVerified: op.helperVerified === true,
    // 记录缺失/损坏等需要人工核对的情形
    needsManualCheck: op.needsManualCheck === true,
    // 2026-11-30：窗口关闭 → 窗口出现这段（用户嘴里的「重启时间」）。老记录没有，留 null。
    windowMs: nonNegativeIntOrNull(op.windowMs),
    // 2026-12-18 晚：这次重启动手那一刻打断了什么（只有当时真有人/任务在跑、且是重启不是关闭时才有）。
    interrupted: interruptedSummaryOf(op.interrupted),
  }
}

/**
 * 把扫描模块的结果折成宿主摘要（DR-OPT-02-v3 问题 2）。
 *
 * 这里**必须**保留 error / partial / prefiltered：上一版把它们丢了，导致
 * 「读不到 Temp」在 API 上长得像「扫描 0 项、一切正常」。
 * @param {Record<string, unknown>} result - sweepOrphanSnapshots 的返回。
 * @returns {Record<string, unknown>} 给 API 与界面用的摘要。
 */
function sweepSummaryOf(result, previewId = null) {
  const failed = Array.isArray(result.failed) ? result.failed : []
  const candidates = Array.isArray(result.candidates) ? result.candidates : []
  const skipped = Array.isArray(result.skipped) ? result.skipped : []
  const error = result.error !== null && typeof result.error === 'object'
    ? { code: String(result.error.code ?? 'scan-failed') }
    : null
  return {
    at: new Date().toISOString(),
    scanned: Number(result.scanned) || 0,
    removed: Array.isArray(result.removed) ? result.removed.length : 0,
    failed: failed.length,
    bytes: Number(result.bytes) || 0,
    candidateCount: candidates.length,
    candidateBytes: Number(result.preview?.bytes) || 0,
    // 2026-11-13：界面要能列出来（最多 20 条），但状态响应不能被撑大。
    candidates: candidates.slice(0, 20).map((entry) => ({
      name: String(entry.name).slice(0, 120),
      bytes: Number(entry.bytes) || 0,
      files: Number(entry.files) || 0,
    })),
    removedNames: (Array.isArray(result.removed) ? result.removed : []).slice(0, 20).map((name) => String(name).slice(0, 120)),
    freedBytes: Number(result.bytes) || 0,
    skippedCount: skipped.length,
    skipReason: typeof result.skipReason === 'string' ? result.skipReason : null,
    previewId: typeof previewId === 'string' && previewId !== '' ? previewId : null,
    // 下面三个是这一轮补的：错误、部分完成、早筛计数
    error,
    partial: result.partial === true,
    prefiltered: Number(result.prefiltered) || 0,
  }
}

// One lock per DSH_HOME, shared by all profiles. Unknown liveness stays locked
// unless staleLockDecision() proves the record is stale (2026-12-04 issue #5).
const RESTART_LOCK = join(STATE_DIR, 'restart.lock')

/**
 * 信号 0 探测，带原始错误码（`probePid` 的三态版，消息里要写清原因）。
 * @param {unknown} pid - 待探测的进程号。
 * @returns {{ state: 'absent' | 'present' | 'unknown', code: string | null }} 结论与错误码。
 */
function probeProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return { state: 'unknown', code: 'EINVAL' }
  try {
    process.kill(pid, 0)
    return { state: 'present', code: null }
  } catch (error) {
    return error?.code === 'ESRCH'
      ? { state: 'absent', code: 'ESRCH' }
      : { state: 'unknown', code: String(error?.code ?? error?.name ?? 'EUNKNOWN') }
  }
}

/**
 * 进程探测结论 → 用户能看懂的话（2026-12-11）。
 *
 * 之前拒绝文案里直接写 `探测 unknown / EPERM`，非技术用户看不懂，也不知道该不该慌。
 * 人话在前，原始错误码放括号里保留可追溯性；真正排查仍看日志与诊断。
 * @param {string} probe - `present` / `absent` / `unknown`。
 * @param {string | null} [code] - 原始错误码（如 EPERM）。
 * @returns {string} 一句人话。
 */
function describeProcess(probe, code) {
  if (probe === 'present') return '进程存在'
  if (probe === 'absent') return '进程已退出'
  const plain = {
    EPERM: '进程存在但当前账户无权访问',
    EACCES: '权限不足，无法访问该进程',
    EINVAL: '进程号无效',
    ESRCH: '进程已退出',
  }[String(code ?? '')] ?? '探测不到该进程的状态'
  return code === null || code === undefined || code === '' ? plain : `${plain}（${String(code)}）`
}

/**
 * 追加一行到诊断日志，超过上限就丢掉最旧的部分（2026-12-11）。
 *
 * panel-probe.log / client-timing.log 都是「每发生一次就多一行」，没有上限会随长期
 * 使用慢慢长大。这里统一按 64KB 截断，保留最近的内容。
 * @param {string} file - 日志路径。
 * @param {string} line - 要追加的一行（调用方负责结尾换行与压平换行符）。
 * @param {number} [maxBytes] - 上限，默认 64KB。
 */
function appendCappedLog(file, line, maxBytes = 64 * 1024) {
  let text = ''
  try { if (existsSync(file)) text = readFileSync(file, 'utf8') } catch { text = '' }
  text += line
  if (text.length > maxBytes) {
    const tail = text.slice(text.length - maxBytes)
    const cut = tail.indexOf('\n')
    text = cut === -1 ? tail : tail.slice(cut + 1)
  }
  writeFileSync(file, text, 'utf8')
}

/**
 * 文件错误码 → 人话（锁文件读不出来时给用户看）。
 * @param {string} code - 错误码或已有的中文说明。
 * @returns {string} 一句人话（原码在括号里）。
 */
function describeFileError(code) {
  const text = String(code ?? '')
  // 已经是人话（例如 JSON 解析失败）就原样用，别再套一层「读取失败（…）」。
  if (/[\u4e00-\u9fff]/u.test(text)) return text
  const plain = { EACCES: '权限不足', EPERM: '权限不足', ENOENT: '文件不存在' }[text] ?? '读取失败'
  return text === '' ? plain : `${plain}（${text}）`
}

/**
 * 锁里的 `at` 换算成锁龄；读不出返回 null（当作「太新」，不放行）。
 * @param {Record<string, unknown> | null} record - 锁记录。
 * @returns {number | null} 毫秒；无有效时间戳时为 null。
 */
function lockAgeMs(record) {
  const at = Date.parse(String(record?.at ?? ''))
  return Number.isFinite(at) ? Date.now() - at : null
}

/**
 * 陈旧锁判定（纯函数，单测直接喂参数）。
 *
 * 判据只有「有没有证据说持有者还活着」：
 *   · present  → 真的活着，拒绝；
 *   · absent   → 该 pid 上没有任何进程，必然已退出，可接管；
 *   · unknown  → 存在但无权探测（Windows 的 EPERM，典型是 pid 被系统进程或
 *                别的账户进程复用）。这时才看旁证：有进行中的重启记录就不动，
 *                锁龄不到阈值也不动，两者都过了才认定是残留。
 * @param {{ probe: string, busy: boolean, ageMs: number | null, staleAfterMs?: number }} input - 探测结论与旁证。
 * @returns {'refuse-alive' | 'reclaim-dead' | 'refuse-busy' | 'refuse-young' | 'reclaim-unprobeable'} 判定。
 */
function staleLockDecision({ probe, busy, ageMs, staleAfterMs = STALE_LOCK_AFTER_MS }) {
  if (probe === 'present') return 'refuse-alive'
  if (probe === 'absent') return 'reclaim-dead'
  if (busy === true) return 'refuse-busy'
  if (!Number.isFinite(ageMs) || ageMs < staleAfterMs) return 'refuse-young'
  return 'reclaim-unprobeable'
}

/** 判定里表示「可以接管」的那几种。 */
const RECLAIM_DECISIONS = new Set(['reclaim-dead', 'reclaim-unprobeable'])

/**
 * 恢复标记（restart.lock.recovery）是否已老过交接预算。
 *
 * 标记在同一函数调用内写入并在 finally 里删除，正常寿命是毫秒级；
 * 读 mtime 就够，不需要解析内容。
 * @param {string} file - 标记文件路径。
 * @returns {boolean} 已过期返回 true；读不到 mtime 一律当未过期。
 */
function markerExpired(file) {
  try { return Date.now() - statSync(file).mtimeMs >= STALE_LOCK_AFTER_MS }
  catch { return false }
}

function releaseRestartLock(token) {
  try {
    const record = JSON.parse(readFileSync(RESTART_LOCK, 'utf8'))
    if (record.token === token) unlinkSync(RESTART_LOCK)
  } catch (error) { if (error.code !== 'ENOENT') console.error('restart lock release failed:', error) }
}
/**
 * 取跨实例重启锁。
 *
 * @param {string} token - 本次重启的 nonce，写进记录用于释放校验。
 * @param {((record: Record<string, unknown>) => boolean) | null} [staleVerdict] -
 *   探不到持有者（EPERM 等）时的第二判据，由宿主注入（见 staleLockDecision）；
 *   不传则退回旧行为：只有 ESRCH 才接管。
 * @returns {{ ok: boolean, stale?: boolean, status?: number, error?: string }} 结果。
 */
function acquireRestartLock(token, staleVerdict = null) {
  mkdirSync(STATE_DIR, {recursive:true})
  const record = {pid:process.pid, at:new Date().toISOString(), token}
  const create = () => writeFileSync(RESTART_LOCK, JSON.stringify(record), {flag:'wx'})
  const recovery = RESTART_LOCK + '.recovery'
  // F03（发版后审查 5 重写为抢占协议）：recovery 标记归属写入者 —— 函数返回前按
  // 内容清理自己写的标记（失败者的残留会卡死后来者，补充审查复现）；接管成功者
  // 经 rename 原子抢占让位。他人所有（内容非我 pid）绝不代删。
  try {
    try { create(); return {ok:true} }
    catch (error) {
      if (error.code !== 'EEXIST') return {ok:false,status:500,error:'无法保存跨实例重启锁'}
      try { writeFileSync(recovery, String(process.pid), {flag:'wx'}) }
      catch (recoveryError) {
        if (recoveryError.code !== 'EEXIST') return {ok:false,status:500,error:'无法写入重启恢复标记'}
        // 旧标记归属检查：写入者已死 → rename 原子抢占（Windows 上目标已存在则
        // rename 失败，两个竞争者只有一个成功）；活着 → 拒绝。
        // 2026-12-04 issue #5：探不到（EPERM）不再永久拒绝 —— 标记正常寿命是
        // 毫秒级，老过交接预算就必然是崩溃残留，允许抢占。
        let owner = null
        try { owner = Number(readFileSync(recovery, 'utf8')) } catch { return {ok:false,status:409,error:'另一实例正在重启或检查重启锁'} }
        if (!Number.isInteger(owner) || owner <= 1) return {ok:false,status:409,error:'重启恢复标记身份无法核实，请人工检查'}
        const ownerProbe = probeProcess(owner)
        if (ownerProbe.state === 'present') return {ok:false,status:409,error:'另一实例正在重启或检查重启锁'}
        if (ownerProbe.state === 'unknown' && !markerExpired(recovery)) {
          return {ok:false,status:409,error:`另一实例重启恢复的状态无法核实：pid ${owner}，${describeProcess(ownerProbe.state, ownerProbe.code)}；${Math.round(STALE_LOCK_AFTER_MS / 1000)} 秒后自动回收`}
        }
        const mine = recovery + '.' + String(process.pid) + '-' + String(token).slice(0, 8) + '.mine'
        try { renameSync(recovery, mine) }
        catch (race) { return {ok:false,status:409,error:'另一实例正在接管重启锁'} }
        try { unlinkSync(mine) } catch { /* 已随 rename 离开原位 */ }
        try { writeFileSync(recovery, String(process.pid), {flag:'wx'}) }
        catch (retryError) { return {ok:false,status:retryError.code === 'EEXIST' ? 409 : 500,error:'另一实例正在重启或检查重启锁'} }
      }
      const old = JSON.parse(readFileSync(RESTART_LOCK, 'utf8'))
      if (!Number.isInteger(old.pid) || old.pid <= 1) return {ok:false,status:409,error:'重启锁身份无法核实，请人工检查'}
      const oldProbe = probeProcess(old.pid)
      if (oldProbe.state === 'present') return {ok:false,status:409,error:'另一实例正在重启'}
      // 探不到时只有注入的判定能证明它是残留；没有判定就沿用旧的保守拒绝。
      if (oldProbe.state === 'unknown' && !(typeof staleVerdict === 'function' && staleVerdict(old) === true)) {
        return {ok:false,status:409,error:`另一实例重启锁的进程状态无法核实：pid ${old.pid}，${describeProcess(oldProbe.state, oldProbe.code)}`}
      }
      unlinkSync(RESTART_LOCK)
      create()
      console.warn('stale restart lock taken over:', old.pid, old.at, oldProbe.state)
      return {ok:true,stale:true}
    }
  } finally {
    try { if (readFileSync(recovery, 'utf8') === String(process.pid)) unlinkSync(recovery) } catch { /* 已清理或他人所有 */ }
  }
}

async function scheduleRestart(target, port, restartId, authCookie, extras = {}) {
  mkdirSync(STATE_DIR, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-').slice(0, 19)
  const logPath = join(STATE_DIR, `restart-${stamp}.log`)
  const handoffPath = join(STATE_DIR, `handoff-${stamp}.json`)
  writeFileSync(handoffPath, JSON.stringify({
    authCookie,
    captureChildOutput: extras.captureChildOutput === true,
    restartLock: {path:RESTART_LOCK, token:restartId},
    mainPid: target.mainPid,
    exe: basename(target.exe),
    exeFromEnv: true,
    hostPid: target.hostPid,
    port: port ?? null,
    logPath,
    handoffPath,
    restartId,
    profileId: profileIdentity(resolveProfileDir()),
    opPath: opFileOf(restartId),
    ackPath: ackFileOf(restartId),
    ackProtocol: 2,
    delayMs: HANDOFF_DELAY_MS,
    startedAt: new Date().toISOString(),
    // 2026-11-27：定时关闭只结束进程、不拉起。helper 见到它在 port-wait 后收尾。
    stopOnly: extras.stopOnly === true,
  }, null, 2), 'utf8')
  // 裁剪必须在写入之后：新写下的这一组也要占一个保留名额，目录才会稳定在
  // STATE_KEEP 组。旧的顺序是先裁后写，于是每次都多留一组（实测 21 而不是 20）。
  pruneState(STATE_DIR)

  const helper = spawn(process.execPath, [HELPER_PATH, handoffPath], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: dirname(HELPER_PATH),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_DESKTOP_RESTART_EXE: target.exe },
  })
  const started = new Promise((resolve, reject) => {
    helper.once('error', reject)
    helper.once('spawn', resolve)
  })
  // Bind the lock to the child immediately, including a child that dies before
  // it reaches performRestart. Its dead PID can then be recovered by another host.
  if (Number.isInteger(helper.pid)) {
    try {
      const record = JSON.parse(readFileSync(RESTART_LOCK, 'utf8'))
      if (record.token === restartId && !writeJsonAtomic(RESTART_LOCK, {...record,pid:helper.pid})) {
        console.error('restart lock child PID could not be persisted; helper will verify ownership before stopping the app')
      }
    } catch (error) { if (error.code !== 'ENOENT') console.error('restart lock child PID update failed:', error) }
  }
  helper.unref()
  await started
  return {
    hostPid: target.hostPid,
    mainPid: target.mainPid,
    helperPid: helper.pid,
    logPath,
  }
}

/**
 * 挂载插件：状态、重启、预览设置三条路由，外加斜杠命令。
 *
 * 启动时（`config.sweep` 启用、且用户没在设置里关掉）还会异步预览快照候选，
 * 见 lib/sweep.js。
 * @param {import('@deepseek-ai/cordis').Context} ctx - host 上下文。
 * @param {{ enabled?: boolean, sweep?: boolean }} [config] - 本插件那一行的 config。
 */
export function apply(ctx, config = {}) {
  const checkPlatform = createPlatformFence(ctx)
  // 2026-11-27：本宿主启动时刻。「每隔 N 小时」以它为锚点 —— 宿主启动即
  // 上一次重启完成的时刻，比翻 op 记录更准（手动退出重开不写 op）。
  const hostStartedAtMs = Date.now()
  const target = desktopTarget()
  const enabled = config.enabled !== false
  const profileDir = resolveProfileDir()
  const profileId = profileIdentity(profileDir)
  const instanceId = target === null ? null : createHash('sha256')
    .update(`${profileId}\0${target.exe.replaceAll('\\', '/').toLowerCase()}`)
    .digest('hex')
  const settingsFile = join(STATE_DIR, `settings-${profileId}.json`)
  const settingsMigrationMarker = join(STATE_DIR, `settings-migrated-${profileId}`)
  let settingsMigrated = existsSync(settingsMigrationMarker)
  let settingsMigrationError = null
  if (!settingsMigrated && (existsSync(settingsFile) || existsSync(LEGACY_SETTINGS_FILE))) {
    try {
      mkdirSync(STATE_DIR, { recursive: true })
      if (!existsSync(settingsFile)) {
        try { writeFileSync(settingsFile, readFileSync(LEGACY_SETTINGS_FILE, 'utf8'), { encoding: 'utf8', flag: 'wx' }) }
        catch (error) { if (error.code !== 'EEXIST') throw error }
      }
      // Adopt an existing profile file without rewriting it; persist the one-time decision.
      try { writeFileSync(settingsMigrationMarker, '1\n', { encoding: 'utf8', flag: 'wx' }) }
      catch (error) { if (error.code !== 'EEXIST') throw error }
      settingsMigrated = true
    } catch (error) {
      settingsMigrationError = typeof error.code === 'string' ? error.code : 'migration-failed'
    }
  }
  const notices = createNoticeStore({ dir: STATE_DIR, profileId, io: noticeFs })
  const restartMarkerFile = join(STATE_DIR, `last-restart-${profileId}.json`)
  const restartId = process.env.DSH_DESKTOP_RESTART_ID
  // 是否把平台的「浏览器鉴权」也当作门（见 {@link platformFence}）。缺省强制：
  // 只做信任栅栏不做鉴权，等于对本机任意进程敞开。组合里没有 connection 服务时
  // 这条自动退化成「不适用」，仍走下面的自检。
  const platformAuth = config.platformAuth !== false
  // 当前占着互斥的 restartId（null = 没有进行中的重启）。互斥是否释放由
  // helper 生命周期与操作记录决定，不再靠一个固定时间到的布尔值。
  //
  // 恢复（F2 返修）：同一进程内 reapply/HMR 必须记得仍在跑的 helper，所以互斥
  // 记在进程级登记表里（按 profile 分键）；新宿主则用启动环境里的 restartId
  // 找回磁盘记录 —— 两者都只认本 profile 自己的记录。
  const opRegistry = (globalThis.__dshDesktopRestartOps ??= new Map())
  const helperStateCache = new Map()
  // 初值在读到 restartId 之后设置（它声明在下面），避免暂时性死区。
  let currentOp = opRegistry.get(profileId) ?? null
  // F2：新宿主用启动环境里的 restartId 找回磁盘操作；HMR 复用进程级登记表。
  if (currentOp === null && typeof restartId === 'string' && restartId !== '') currentOp = restartId
  if (currentOp !== null) opRegistry.set(profileId, currentOp)
  // 最近一次操作摘要：释放后仍保留，界面据此显示失败/未知结果或可重试。
  let lastOp = null

  // 2026-11-03 r2 审查 A1：记录缺失时只认「锁在且持有者不在」会漏掉最常见形态 ——
  // 成功重启后 helper 必然已删锁；此刻记录若也丢了（清理工具/杀软隔离/坏块），
  // 旧判据永远推不出「没有 helper 在跑」，面板就永久锁死。这里补一个时间闸：
  // 锁文件**不存在**时起算 missingSince，超过一次交接的兜底时限才放行 ——
  // HANDOFF_DEADLINE_MS（4 分钟）> helper 全阶段最坏 ~82 秒，能挡住「锁与记录
  // 同一瞬间被误删而 helper 还在跑」的窄窗口。宿主重启会重新计时，这只影响
  // 解锁时点，不影响安全性（真正的互斥仍是 restart.lock）。
  const opMissingSince = new Map()
  function opMissingForMs(id) {
    for (const key of [...opMissingSince.keys()]) {
      if (key !== id) opMissingSince.delete(key)
    }
    if (!opMissingSince.has(id)) opMissingSince.set(id, Date.now())
    return Date.now() - opMissingSince.get(id)
  }

  /** PID existence alone is insufficient: compare the helper's CIM creation identity. */
  function helperProcessState(op) {
    const identity = op?.helperIdentity
    if (target === null || !Number.isInteger(op?.pid) || op.pid <= 0
      || !Number.isInteger(op.hostPid) || op.hostPid <= 1
      || identity?.pid !== op.pid || identity.parentPid !== op.hostPid
      || !Number.isInteger(identity.parentPid) || identity.parentPid <= 1
      || typeof identity.createdAt !== 'string' || !Number.isFinite(Date.parse(identity.createdAt))
      || typeof identity.path !== 'string'
      || identity.path.replaceAll('/', '\\').toLowerCase() !== target.exe.replaceAll('/', '\\').toLowerCase()) {
      return { alive: null, verified: false }
    }
    const cacheKey = `${identity.pid}:${identity.createdAt}`
    const cached = helperStateCache.get(cacheKey)
    const now = Date.now()
    const operationDeadline = Date.parse(op.startedAt) + HANDOFF_DEADLINE_MS
    if (cached !== undefined && now >= cached.at && now - cached.at < HELPER_IDENTITY_CACHE_MS
      && now < operationDeadline) return cached.state
    const processes = queryApplicationProcesses(basename(target.exe))
    if (processes === null || processes.length === 0) {
      // r2 审查建议 1（2026-11-04 采纳）：空表不是「helper 不在」的证据 ——
      // PowerShell 静默失败的特征形态就是 stdout 空、exit 0；而本宿主主进程与
      // helper 同映像名，真实查询不可能为空。空表按「查不了」处理，身份保持
      // 不可验证，不产生「verified 退出」的假证据。
      const state = { alive: null, verified: false }
      helperStateCache.set(cacheKey, { at: Date.now(), state })
      return state
    }
    const identityState = processIdentityState(processes, identity)
    const state = identityState === 'unknown'
      ? { alive: null, verified: false }
      : { alive: identityState === 'same', verified: true }
    helperStateCache.set(cacheKey, { at: Date.now(), state })
    return state
  }

  // ── 「等空闲再重启」（2026-10-20 B 项）────────────────────────────────────
  // 守卫说「有任务在跑」时，用户可以选等它们自然结束：这里挂一个轮询，
  // 守卫安静（任务与安装都结束）后按既定路径重启。`waiting` 为 null 表示
  // 没有挂起的等待。应用一旦退出（含本插件触发的重启），这份状态随之消失 ——
  // 等待只属于当前进程，重启后自然无需延续。
  let restartRequest = null
  let requestTimer = null

  /**
   * 信号 0 探测某个 pid 上还有没有进程（2026-11-03 独立审查建议）。
   *
   * 不派生子进程、没有命令行，杀软无从拦截 —— 这是火绒拦掉 PowerShell 之后
   * 唯一还能用的存活判据。三态语义：
   *   · `ESRCH` → 该 pid 上没有任何进程，**必然已退出**（pid 不会变，也无法
   *     被"复用"伪造出一个不存在的进程）；
   *   · 探测成功 → 有进程（可能还活着，也可能是同映像复用）→ 保守；
   *   · `EPERM` 或其它 → 存在但无权访问 → 单看这一层只能保守。
   *
   * 注意：**不能**照抄同文件里 `runAlive()` 的写法 —— 那个把 EPERM 当"已死"，
   * 对"有没有在跑"是安全的（宁可不动），对"能不能解锁"却是反向的（会误放行）。
   *
   * 2026-12-04 issue #5：`unknown` 不再等于永久拒绝。它只是「信号 0 这一层
   * 没有结论」，最终由 `staleLockDecision()` 结合操作记录与锁龄再判一次。
   * @param {unknown} pid - 待探测的进程号。
   * @returns {'absent' | 'present' | 'unknown'} 三态结论。
   */
  function probePid(pid) {
    return probeProcess(pid).state
  }

  /**
   * restart.lock 里记录的持有者 pid（没有锁文件或读不出时为 null）。
   *
   * 记录缺失时这是唯一的旁证：helper 拿到锁才动手，锁里存的就是它的 pid。
   * @returns {number | null} 锁持有者 pid。
   */
  function restartLockPid() {
    try {
      const record = JSON.parse(readFileSync(RESTART_LOCK, 'utf8'))
      return Number.isInteger(record?.pid) && record.pid > 1 ? record.pid : null
    } catch { return null }
  }

  /**
   * 读出 restart.lock 并给出「拦 / 放行」判定（2026-12-04 issue #5）。
   *
   * 拦截与接管必须用同一份判据，否则会出现「检查挡住自愈」的死锁：原来
   * executionRefusal 对非 ESRCH 一律返回 409，而能接管陈旧锁的
   * acquireRestartLock 排在它后面，永远跑不到。
   * @returns {{
   *   state: 'missing' | 'corrupt' | 'ok',
   *   record: Record<string, unknown> | null,
   *   decision?: string,
   *   pid?: number | null,
   *   probe?: string,
   *   code?: string | null,
   *   busy?: boolean,
   *   ageMs?: number | null,
   *   error?: string,
   * }} 锁状态与判定。
   */
  function restartLockState() {
    let raw = null
    try { raw = readFileSync(RESTART_LOCK, 'utf8') }
    catch (error) {
      return error?.code === 'ENOENT'
        ? { state: 'missing', record: null }
        : { state: 'corrupt', record: null, error: String(error?.code ?? error?.name ?? 'unknown') }
    }
    let record = null
    try { record = JSON.parse(raw) } catch { return { state: 'corrupt', record: null, error: 'JSON 解析失败' } }
    const pid = Number(record?.pid)
    if (!Number.isInteger(pid) || pid <= 1) {
      return { state: 'ok', record, decision: 'refuse-identity', pid: null, probe: 'unknown', code: 'EINVAL', busy: false, ageMs: lockAgeMs(record) }
    }
    const probed = probeProcess(pid)
    // 只有「探不到」才值得再问一次操作记录：真活着 / 明确已死都不必多花一次查询。
    const busy = probed.state === 'unknown' ? restartBusy() !== null : false
    const ageMs = lockAgeMs(record)
    return {
      state: 'ok',
      record,
      decision: staleLockDecision({ probe: probed.state, busy, ageMs }),
      pid,
      probe: probed.state,
      code: probed.code,
      busy,
      ageMs,
    }
  }

  /**
   * 注入给 acquireRestartLock 的第二判据：探不到时该不该接管。
   * @param {Record<string, unknown>} record - 锁记录。
   * @returns {boolean} 可接管返回 true。
   */
  function lockReclaimable(record) {
    const pid = Number(record?.pid)
    const probed = probeProcess(pid)
    if (probed.state === 'present') return false
    if (probed.state === 'absent') return true
    if (restartBusy() !== null) return false
    return RECLAIM_DECISIONS.has(staleLockDecision({ probe: probed.state, busy: false, ageMs: lockAgeMs(record) }))
  }

  /**
   * 记录回收用的「该 pid 上已经没有我们要找的进程」判定（2026-12-08）。
   *
   * 与重启锁同一套三态语义：`ESRCH` 直接算已不在；`EPERM` 等「探不到」也算 ——
   * {@link reclaimable} 已经先过了 10 分钟年龄门槛（helper 全阶段最坏约 82 秒，
   * 约 7 倍余量），而真活着的 helper 是同用户进程、一定探得到；探不到只可能是
   * pid 被系统进程/别的账户进程复用。不改这一处，那种记录会永久卡在「结果无法
   * 核实」，所有重启入口都点不动，只能重开应用 —— 和 0.5.0 的重启锁是同一类死结。
   * @param {unknown} pid - 待判定进程号。
   * @returns {boolean} 可以按「已不在」处理返回 true。
   */
  function probeGoneForReclaim(pid) {
    return probePid(pid) !== 'present'
  }

  /**
   * 卡死状态能否安全回收（2026-11-03 issue #5 + 独立审查修订）。
   *
   * 判据只有一件事：**有没有证据说 helper 还在跑**。年龄门槛防时钟跳变，
   * 不是安全边界；`readyHostPid` 证明的是"重启成功过"，属报告信息，与解锁
   * 安全性无关（且它是裸 PID 匹配，复用方向还会误判），故不再作为门槛。
   *
   * 三条互斥的情形，任一成立即可回收：
   *   A. helper pid 有效，且进程表明确不含它 → 已退出；
   *   B. helper pid 有效，但进程表读不到（杀软拦截）→ 用信号 0 探测，`ESRCH` 才算退出；
   *   C. helper pid 从未写入（它在第一次写记录前就死了，见 helper.cjs 的
   *      "第一笔写不进去就退出且不碰任何进程"契约）→ 要求无身份残留，
   *      且 restart.lock 里的 pid 也不存活作旁证。
   * @param {Record<string, unknown> | null} op - 操作记录（原始，非摘要）。
   * @param {{ ageMs: number | null }} summary - 摘要，提供年龄。
   * @returns {boolean} 可回收返回 true。
   */
  function reclaimable(op, summary) {
    if (!Number.isFinite(summary?.ageMs) || summary.ageMs <= RECLAIM_AFTER_MS) return false
    const helperPid = op?.pid
    // C：helper 连 pid 都没来得及登记。
    if (!Number.isInteger(helperPid) || helperPid <= 1) {
      // 有身份残留说明不是"早期死亡"，而是数据异常 —— 不回收。
      if (op?.helperIdentity != null) return false
      const lockPid = restartLockPid()
      // 锁里还有活着的持有者 → 可能有迟醒的 helper，保持锁定。
      return lockPid === null || probeGoneForReclaim(lockPid)
    }
    const processes = queryApplicationProcesses(basename(target.exe))
    // A：进程表可读，直接看 helper 在不在。但**空表**不算证据 —— PowerShell
    // 静默失败的特征形态就是 stdout 空、exit 0 → 空数组（r2 实验 D3 的通道：
    // 表说谎 + helper 活着 → 旧代码误放行）。空表交信号 0 后备；非空表沿用
    // 原判据。截断/部分缺失的形态无法检测，由身份判定的 verified 语义兜底
    //（r2 审查建议 1，2026-11-04 采纳空表版）。
    if (processes !== null) {
      if (processes.length === 0) return probeGoneForReclaim(helperPid)
      return !processes.some((entry) => entry.pid === helperPid)
    }
    // B：进程表读不到（典型：杀软拦 PowerShell）→ 信号 0 后备。
    return probeGoneForReclaim(helperPid)
  }

  /**
   * 读当前操作状态，并顺带处理「超预算」与「可以释放」。
   *
   * 释放规则（DR-OPT-02 第 2 项 + issue #5）：结果终态、结果未知且 helper 已
   * 确认退出、或满足 {@link reclaimable} 的长期卡死状态，三者之一才释放。
   * helper 还活着就继续占着 —— 不能因为固定时间到了就允许另一个 helper
   * 同时操作同一个实例。
   * @returns {Record<string, unknown> | null} 脱敏摘要（含 helperAlive）；没有进行中的操作时为 null。
   */
  function syncEffectiveOpState(id, effective) {
    if (effective === null || typeof effective !== 'object') return
    const now = Date.now()
    const summary = opSummary(effective, now)
    if (summary === null) return
    if (lastOp !== null && lastOp.id === id) {
      lastOp = {
        ...lastOp,
        ...summary,
        startedAt: Number.isFinite(summary.ageMs) ? new Date(now - summary.ageMs).toISOString() : (lastOp.startedAt ?? null),
        helperVerified: effective.helperVerified === true,
        needsManualCheck: summary.result === 'unknown',
      }
    }
    if (summary.result === 'ok') {
      try { notices.markRead(`notice-${profileId}-${id}-unknown`) } catch { /* absent */ }
      if (typeof effective.startedAt === 'string') {
        try { notices.supersede(effective.startedAt, id) } catch { /* absent */ }
      }
    }
  }

  function restartState() {
    if (currentOp === null) {
      // 2026-11-10 + v5 R4：既纠正 unknown -> ok/failed，也同步 ready-host-only -> ready-without-port。
      if (lastOp !== null && typeof lastOp.id === 'string'
        && (lastOp.result === 'unknown' || (lastOp.result === 'ok' && lastOp.reason === 'ready-host-only'))) {
        const fresh = readEffectiveOp(lastOp.id, profileId)
        if (fresh !== null) {
          const freshSummary = opSummary(fresh, Date.now())
          if (freshSummary !== null && (freshSummary.result === 'ok' || freshSummary.result === 'failed')
            && (freshSummary.result !== lastOp.result || freshSummary.reason !== lastOp.reason || freshSummary.windowMs !== lastOp.windowMs)) {
            lastOp = {
              ...freshSummary,
              startedAt: Number.isFinite(freshSummary.ageMs) ? new Date(Date.now() - freshSummary.ageMs).toISOString() : null,
              helperAlive: null,
              helperVerified: fresh.helperVerified === true,
              needsManualCheck: false,
              busy: false,
            }
          }
        }
      }
      return lastOp
    }
    const op = readEffectiveOp(currentOp, profileId)
    if (op === null) {
      // 记录缺失/损坏时，进程表里的证据没了。唯一还能问的是 restart.lock：
      // helper 必须先拿到这把锁才动手，锁里存着它的 pid。
      // 2026-11-03 独立审查建议：探测锁持有者，`ESRCH` 就说明没有活着的 helper
      // 在操作（活着的 helper 会把记录写回来，记录也就不会一直缺失）。
      const id = currentOp
      const lockPid = restartLockPid()
      // r2 审查 A1：锁文件不存在同样说明没有 helper 在临界区（成功重启后锁必然
      // 已删）—— 但为挡住「锁与记录同瞬间被误删」的窄窗口，走时间闸而非立刻放行。
      const lockGone = (lockPid !== null && probePid(lockPid) === 'absent')
        || (lockPid === null && opMissingForMs(id) > HANDOFF_DEADLINE_MS)
      if (lockGone) {
        opMissingSince.delete(id)
        lastOp = {
          id: currentOp,
          phase: 'unknown',
          result: 'unknown',
          reason: 'record-missing',
          stages: {},
          ageMs: null,
          argsPreserved: false,
          helperAlive: null,
          helperVerified: false,
          needsManualCheck: true,
          busy: false,
        }
        currentOp = null
        opRegistry.delete(profileId)
        return lastOp
      }
      // Missing/corrupt/unreadable records provide no evidence that the helper exited.
      // Keep the profile locked until an operator verifies/restarts DSH manually.
      lastOp = {
        id: currentOp,
        phase: 'unknown',
        result: 'unknown',
        reason: 'record-missing',
        stages: {},
        ageMs: null,
        argsPreserved: false,
        helperAlive: null,
        helperVerified: false,
        needsManualCheck: true,
        busy: true,
      }
      return lastOp
    }
    // 记录又能读出来了：此前若登记过「缺失计时」，就此清掉。
    opMissingSince.delete(currentOp)
    const summary = opSummary(op, Date.now())
    if (summary.result === 'ok' || summary.result === 'failed') {
      lastOp = {
        ...summary,
        // 终态投影冻结开始时刻：结案诊断用它划界线。不能让调用方用
        // 「now - ageMs」每次反推 —— lastOp 缓存后 ageMs 不再刷新，界线会
        // 随时钟漂移。只对终态给这个字段（时间戳不比 ageMs 多泄露什么）。
        startedAt: Number.isFinite(summary.ageMs) ? new Date(Date.now() - summary.ageMs).toISOString() : null,
        helperAlive: null,
        helperVerified: op.helperVerified === true,
        needsManualCheck: false,
        busy: false,
      }
      currentOp = null
      opRegistry.delete(profileId)
      return lastOp
    }
    const helper = helperProcessState(op)
    const state = {
      ...summary,
      helperAlive: helper.alive,
      helperVerified: helper.verified,
      // r2 审查 E5：startedAt 读不出来时 ageMs 为 null —— 既不会标超时、也进不了
      // 回收（两处都要求 ageMs 有限），结果是 pending 挂到永远。至少要把
      // 「需要人工核对」说出来，不能让界面看起来像「正在重启」。
      needsManualCheck: summary.result === 'unknown' || (summary.result === 'pending' && summary.ageMs === null),
      busy: true,
    }
    if (summary.result === 'pending' && helper.verified && helper.alive === false) {
      // 2026-11-10：判定前必须重读一次 —— helper 写下终态后立刻退出，
      // 手里的 summary 可能还停在上一版 pending。重读出 ok/failed 就以此为准。
      const fresh = readEffectiveOp(currentOp, profileId)
      // 2026-11-10 审查 R07：只接受显式终态。result 缺失或非法时摘要会归一成
      // pending，若此时清掉 currentOp，就会永久停在 pending 且进不了纠正通道。
      const freshTerminal = fresh !== null && fresh.id === op.id
        && (fresh.result === 'ok' || fresh.result === 'failed' || fresh.result === 'unknown')
      if (freshTerminal) {
        const freshSummary = opSummary(fresh, Date.now())
        lastOp = {
          ...freshSummary,
          startedAt: Number.isFinite(freshSummary.ageMs) ? new Date(Date.now() - freshSummary.ageMs).toISOString() : null,
          helperAlive: false,
          helperVerified: fresh.helperVerified === true,
          needsManualCheck: freshSummary.result === 'unknown',
          busy: false,
        }
        currentOp = null
        opRegistry.delete(profileId)
        return lastOp
      }
      lastOp = { ...state, phase: 'unknown', result: 'unknown', reason: 'helper-exited', needsManualCheck: true, busy: false }
      currentOp = null
      opRegistry.delete(profileId)
      return lastOp
    }
    if (summary.result === 'unknown') {
      // issue #5：helper 已确认退出 → 立刻解锁（原行为）。
      if (helper.alive === false && helper.verified) {
        lastOp = state
        lastOp.busy = false
        currentOp = null
        opRegistry.delete(profileId)
        return lastOp
      }
      // issue #5：身份证据拿不到（helper 早已退出、进程表里查不到同款条目）
      // 时，超过回收时限且新实例确认存活，则回收成「已结束、结果未知」——
      // 否则 busy 永远为 true，用户所有重启入口都点不动。
      if (reclaimable(op, summary)) {
        lastOp = { ...state, busy: false, needsManualCheck: false, reason: summary.reason ?? 'reclaimed' }
        currentOp = null
        opRegistry.delete(profileId)
        return lastOp
      }
      return state
    }
    // pending：超过预算就明确标成「结果未知」，不谎称失败、也不悄悄放行。
    if (Number.isFinite(summary.ageMs) && summary.ageMs > HANDOFF_DEADLINE_MS) {
      const markedState = { ...state, result: 'unknown', phase: 'unknown', reason: 'timeout', needsManualCheck: true }
      if (helper.alive === false && helper.verified) {
        lastOp = markedState
        lastOp.busy = false
        currentOp = null
        opRegistry.delete(profileId)
        return lastOp
      }
      // issue #5：同样的回收通道，覆盖「超时但身份不可验证」的卡死。
      if (reclaimable(op, summary)) {
        lastOp = { ...markedState, busy: false, needsManualCheck: false, reason: 'reclaimed' }
        currentOp = null
        opRegistry.delete(profileId)
        return lastOp
      }
      return markedState
    }
    return state
  }

  /** The state object's busy field is the single source of truth for request gating. */
  function restartBusy() {
    const state = restartState()
    return state?.busy === true ? state : null
  }

  const preparing = () => restartRequest !== null && ['waiting', 'countdown', 'paused'].includes(restartRequest.state)
  const hasActiveRequest = () => preparing() || restartRequest?.state === 'executing'
  const countdownSeconds = (settings = readSettings(settingsFile)) => {
    const value = settings.countdown ?? 0
    return Number.isInteger(value) && value >= 0 && value <= 60 ? value : 0
  }

  /**
   * 警告态（有任务在跑、主按钮已进入「仍要重启？」）的有效秒数。
   * 2026-10-29：客户端 warn 态此前永不过期（无 expireLater），用户离开后
   * 误碰一击即强制重启。过期时长存插件设置，默认 15 秒，范围 5–60；
   * 非法值一律回落 15（宁可短不可永不过期）。
   */
  const warnExpireSeconds = (settings = readSettings(settingsFile)) => {
    const value = settings.warnExpire ?? 15
    return Number.isInteger(value) && value >= 5 && value <= 60 ? value : 15
  }

  // Temporary menu timing capture. Only opt-in, read once at plugin activation.
  const menuTraceEnabled = process.env.DSH_RESTART_MENU_TRACE === '1' || readSettings(join(STATE_DIR, 'menu-trace-control.json')).enabled === true
  const menuTracePath = join(STATE_DIR, `menu-trace-${profileId}.json`)
  const authCookieStatePath = join(STATE_DIR, `auth-cookie-${profileId}.json`)
  const authCookieHealth = (settings = readSettings(settingsFile)) => {
    const last = readSettings(authCookieStatePath)
    return { backup: settings.authCookieBackup === true, warn: settings.authCookieWarn !== false, prune: settings.authCookiePrune === true, limitBytes: 16384,
      checkPending: typeof settings.authCookieCheckAt === 'string' && (!last.checkedAt || settings.authCookieCheckAt > last.checkedAt),
      last: last.schema === 1 ? last : null }
  }

  /** 手动请求不会跨宿主恢复。定时任务仅恢复仍有效的等待，不恢复执行授权。 */
  function clearWaiting() {
    if (requestTimer !== null) clearTimeout(requestTimer)
    requestTimer = null
  }

  function finishRequest(reason, message) {
    clearWaiting()
    Object.assign(restartRequest, { state: 'terminal', reason, message, ask: null, pausedReason: null, countdownUntil: null })
  }

  function expireRequest() {
    if (!preparing() || Date.now() < restartRequest.deadline) return false
    finishRequest('deadline-expired', '等待请求已到 30 分钟总期限，已取消；没有执行重启。')
    if (restartRequest.scheduled) scheduleOutcome(restartRequest.scheduled, 'idle-timeout')
    return true
  }

  function requestSnapshot(op = null) {
    expireRequest()
    if (restartRequest === null) return { state: 'idle', countdownUntil: null, countdownRemainingMs: null, deadlineAt: null, pausedReason: null, ask: null }
    if (restartRequest.state === 'executing' && op !== null && op.id === restartRequest.opId && ['ok', 'failed', 'unknown'].includes(op.result)) {
      finishRequest(op.reason ?? op.result, op.result === 'ok' ? '重启完成。' : '重启结果：' + op.result)
    }
    const request = restartRequest
    return {
      id: request.id, state: request.state,
      countdownUntil: request.state === 'countdown' ? new Date(request.countdownUntil).toISOString() : null,
      countdownRemainingMs: request.state === 'countdown' ? Math.max(0, request.countdownUntil - Date.now()) : null,
      deadlineAt: new Date(request.deadline).toISOString(),
      pausedReason: request.state === 'paused' ? request.pausedReason : null,
      ask: request.state === 'paused' ? request.ask : null,
      countdownSeconds: request.countdown, reason: request.reason, message: request.message, executed: request.executed,
      // 2026-12-18 晚：'all' = 等全部空闲（默认）；'turn' = 只等发起时正在生成的那一轮结束。
      waitMode: request.waitMode === 'turn' ? 'turn' : 'all',
    }
  }

  function armRequest() {
    clearWaiting()
    if (!preparing()) return
    const request = restartRequest
    const untilDeadline = request.deadline - Date.now()
    const delay = request.state === 'paused' ? untilDeadline
      : request.state === 'countdown' ? Math.min(1000, request.countdownUntil - Date.now(), untilDeadline)
      : Math.min(WAIT_POLL_MS, untilDeadline)
    requestTimer = setTimeout(() => { requestTimer = null; void advanceRequest(request.id) }, Math.max(0, delay))
    requestTimer.unref?.()
  }

  function acceptedRequest() {
    return { status: 202, body: { ok: true, waiting: true, since: new Date(restartRequest.since).toISOString(), pollMs: WAIT_POLL_MS, maxMs: WAIT_MAX_MS, restartRequest: requestSnapshot() } }
  }

  function readScheduleSettings() {
    try {
      return readSettings(settingsFile, true)
    } catch (error) {
      console.error('cannot verify current schedule:', error.code ?? error.name)
      return null
    }
  }

  function reconcilePendingSchedule(schedule) {
    if (!enabled || scheduleUnavailable) return
    const changes = {}
    const item = schedState.pendingWait
    if (item && item.rule !== scheduleRule(schedule, item.key)) {
      if (preparing() && restartRequest.scheduled) finishRequest('cancelled', '定时规则已停用或改变，已取消本次等待。')
      changes.pendingWait = null
    }
    const pending = schedState.postpone
    if (pending && !postponeMatches(schedule, pending)) {
      changes.postpone = null
      changes.missed = [...schedState.missed, { ...scheduleRecord(pending.kind, pending.untilMs), reason: 'rule-changed' }]
    }
    if (schedState.intervalAfter && schedState.intervalAfter.rule !== scheduleRule(schedule, 'hours')) changes.intervalAfter = null
    if (Object.keys(changes).length && !saveSchedState(changes)) scheduleUnavailable = true
    syncScheduleTimer(schedule)
  }

  function pauseRequest(reason) {
    Object.assign(restartRequest, { state: 'paused', ask: randomUUID(), pausedReason: reason, countdownUntil: null })
    if (restartRequest.scheduled && !schedState.pendingWait?.paused
      && !saveSchedState({ pendingWait: { ...restartRequest.scheduled, paused: true } })) {
      restartRequest.pausedReason += '；等待确认状态未保存，请在退出前取消本次定时。'
    }
  }

  async function executeRequest() {
    // Execute-time hard checks remain in the original pipeline as well.
    const refusal = executionRefusal()
    if (refusal !== null) {
      if (restartRequest.state !== 'paused') pauseRequest(String(refusal.body.error))
      armRequest()
      return { ...refusal, body: { ...refusal.body, restartRequest: requestSnapshot() } }
    }
    clearWaiting()
    const request = restartRequest
    const item = request.scheduled
    const anchors = item && { lastAutoRestartMs: schedState.lastAutoRestartMs, hits: schedState.hits }
    if (item) {
      const now = Date.now()
      if (!saveSchedState({ pendingWait: null, lastAutoRestartMs: now, hits: [...schedState.hits, now] })) {
        scheduleOutcome(item, 'failed')
        finishRequest('execution-refused', '无法保存定时状态，本次重启未执行。')
        return { status: 500, body: { ok: false, error: request.message, restartRequest: requestSnapshot() } }
      }
    }
    Object.assign(request, { state: 'executing', executed: true, ask: null, pausedReason: null, countdownUntil: null })
    const pending = scheduleExecution({ force: true })
    request.opId = currentOp ?? lastOp?.id
    const response = await pending
    if (item) scheduleOutcome(item, response.body.ok ? null : (response.status === 500 ? 'failed' : 'blocked'), anchors)
    if (!response.body.ok) finishRequest('execution-refused', String(response.body.error))
    return { ...response, body: { ...response.body, restartRequest: requestSnapshot() } }
  }

  async function advanceRequest(id) {
    if (disposed || restartRequest?.id !== id || !preparing()) return
    if (expireRequest()) return { status: 409, body: { ok: false, error: restartRequest.message, restartRequest: requestSnapshot() } }
    if (restartRequest.scheduled) {
      const settings = readScheduleSettings()
      if (settings === null) {
        pauseRequest('无法核对当前定时，已暂停本次重启。')
        armRequest()
        return acceptedRequest()
      }
      reconcilePendingSchedule(scheduleConfigOf(settings))
      if (!preparing()) return { status: 409, body: { ok: false, error: restartRequest.message, restartRequest: requestSnapshot() } }
    }
    if (restartRequest.state === 'paused') { armRequest(); return acceptedRequest() }
    const guard = guardSnapshot(ctx, profileDir)
    let busy
    if (restartRequest.waitMode === 'turn') {
      // 「这一轮答完就重启」（2026-12-18 晚）：只盯发起时正在生成的会话，看它们那一轮是否结束；
      // 排队消息、别的后台任务不耽误。插件正在安装/更新仍算忙（不能打断安装），忙闲读不出也耐心等。
      busy = guard.installs.active === true || turnWaitPending(guard.tasks, restartRequest.turnWait?.targets)
    } else {
      busy = guard.active || guard.tasks.known !== true
    }
    if (restartRequest.state === 'countdown' && busy) {
      pauseRequest(guard.reasons.join('；') || '无法核实任务忙闲状态')
    } else if (waitingDecision({active:busy}, restartRequest.since, Date.now()) === 'restart') {
      if (restartRequest.state === 'waiting') Object.assign(restartRequest, { state: 'countdown', countdownUntil: Date.now() + restartRequest.countdown * 1000 })
      if (Date.now() >= restartRequest.countdownUntil) return executeRequest()
    }
    armRequest()
    return acceptedRequest()
  }

  let restartPriority = 0
  async function scheduleOnce(options = {}) {
    const snapshot = {since:Date.now(),countdown:countdownSeconds()}
    const expired = () => options.expiresAt !== undefined && Date.now() >= options.expiresAt
    const expiredResponse = () => ({status:408,body:{ok:false,error:'提交已过有效期，没有接受本次重启请求。'}})
    if (expired()) return expiredResponse()
    restartPriority += 1
    try {
      if (sweeping !== null) { sweepControl.cancelled = true; await sweeping }
      if (disposed) return {status:409,body:{ok:false,error:'插件已卸载；没有执行重启。'}}
      if (expired()) return expiredResponse()
      return await scheduleRequest(options, snapshot)
    } finally { restartPriority -= 1 }
  }

  /**
   * 「立即执行」的判定：只有 force 与 now（wait=false）**同时**显式出现才算。
   *
   * 2026-10-26 缺陷 1 修复：此前 `force === true` 单独就能跳过等待与倒计时。
   * 客户端 warn 态（宿主回 409 + guard 之后）的第二次点击只带 force=1 ——
   * 用户本意只是「确认」，结果成了「立即重启」，倒计时形同虚设。现在：
   * - 普通请求（含裸 force、裸 now、wait）一律走 waiting → countdown → executing；
   * - 只有「仍要重启 / 立即重启」这类显式动作同时带 force=1&now=1 才跳过，
   *   warn 两击直接发送这两个标志；暂停询问的立即执行另有确认框。
   * @param {{ force?: boolean, wait?: boolean }} options - 请求参数。
   * @returns {boolean} 是否立即执行。
   */
  function immediateRequested(options) {
    return options.force === true && options.wait === false
  }

  function waitingRestart(scheduled, since, countdown, waitMode = 'all') {
    return { id: randomUUID(), scheduled, state: 'waiting', since, deadline: since + WAIT_MAX_MS, countdown, countdownUntil: null, ask: null, pausedReason: null, reason: null, message: '', executed: false, waitMode }
  }

  /**
   * 「这一轮答完就重启」的等待目标：发起那一刻正在生成的每个会话的 id 与其当前轮的起始序号。
   * 只记会话 id 与序号（不带标题），且只活在这个内存请求对象里，不落盘、不进诊断。
   * @returns {{ targets: {id: string, turnSeq: number | null}[] }} 目标清单。
   */
  function captureTurnWait() {
    let snap
    try { snap = taskSnapshot(ctx) } catch { snap = null }
    const targets = []
    if (snap !== null && Array.isArray(snap.runningSessions)) {
      for (const item of snap.runningSessions) {
        if (item.id !== '') targets.push({ id: item.id, turnSeq: Number.isInteger(item.turnSeq) ? item.turnSeq : null })
      }
    }
    return { targets }
  }

  /**
   * 真正动手前一刻的「被打断清单」（2026-12-18 晚）。
   *
   * 只记用户自己的会话标题 + 会话 id 与后台任务 label，最多各 5 个，外加三个计数；
   * 没有任何工作在跑（或被强制重启但此刻恰好查不到任务）就返回 null，记录里不写这个字段。
   * 只在 restart（不是定时关闭）时记录；写进 op 后由 /status 的 restartOp 带回界面。
   * @returns {{turns: number, queued: number, jobs: number, sessions: {id: string, title: string}[], jobNames: string[]} | null} 清单。
   */
  function captureInterrupted() {
    let snap
    try { snap = taskSnapshot(ctx) } catch { return null }
    if (snap === null || snap.known !== true || snap.active !== true) return null
    if (snap.turns === 0 && snap.queued === 0 && snap.jobs === 0) return null
    const sessions = []
    for (const item of Array.isArray(snap.runningSessions) ? snap.runningSessions : []) {
      if (sessions.length >= 5) break
      if (item.id !== '' && item.title !== '') sessions.push({ id: item.id, title: item.title.slice(0, 60) })
    }
    const jobNames = Array.isArray(snap.jobNames) ? snap.jobNames.slice(0, 5).map((name) => String(name).slice(0, 60)) : []
    return { turns: snap.turns, queued: snap.queued, jobs: snap.jobs, sessions, jobNames }
  }

  async function scheduleRequest(options, snapshot) {
    expireRequest()
    if (options.scheduled) {
      const settings = readScheduleSettings()
      if (settings === null) return { status: 503, body: { ok: false, error: '无法核对当前定时，未执行重启。' } }
      const latest = scheduleConfigOf(settings)
      const item = options.scheduled
      if (hasActiveRequest() || scheduleRule(latest, item.key) !== item.rule) {
        return { status: 409, body: { ok: false, error: '该定时已变化，未执行重启。' } }
      }
      if (!latest.force) options = { ...options, force: false }
    }
    if (options.choice !== undefined) {
      if (!['wait', 'now', 'cancel'].includes(options.choice)) return { status: 400, body: { ok: false, error: '无效的请求选择' } }
      if (restartRequest?.state !== 'paused' || options.ask !== restartRequest.ask) return { status: 409, body: { ok: false, error: '该询问已失效，未执行选择', restartRequest: requestSnapshot() } }
      if (options.choice === 'cancel') return cancelRequest(options.request)
      if (options.choice === 'now') return executeRequest()
      if (restartRequest.scheduled && !saveSchedState({ pendingWait: { ...restartRequest.scheduled, paused: false } })) {
        return { status: 500, body: { ok: false, error: '选择未保存，仍需确认。', restartRequest: requestSnapshot() } }
      }
      Object.assign(restartRequest, { state: 'waiting', ask: null, pausedReason: null, countdownUntil: null })
      armRequest()
      return acceptedRequest()
    }
    const refusal = executionRefusal()
    if (refusal !== null) return refusal
    // F02（发版后审查 4b 重写）：立即执行的三种情形 ——
    // ① 携带绑定（request=<id>）：必须仍是当前**活动**请求才执行；A 被取消/过期
    //    后（terminal）迟到的绑定确认一律 409，绝不绕过动作绑定生成新重启。
    // ② 无绑定但有活动请求（旧确认框/斜杠命令）：绝不执行 B —— 降级为普通重排
    //    （10-26 缺陷 1 的语义：跳过标志在有活动排程时不生效）。
    // ③ 无绑定且无活动请求：真正的独立 force+now，保持可用。
    if (immediateRequested(options)) {
      if (options.request !== undefined && (!preparing() || options.request !== restartRequest.id)) {
        return { status: 409, body: { ok: false, error: '该立即执行对应的请求已不是当前请求', restartRequest: requestSnapshot() } }
      }
      if (options.request === undefined && preparing()) return advanceRequest(restartRequest.id)
    }
    if (preparing()) return immediateRequested(options) ? executeRequest() : acceptedRequest()
    // 「只等当前这一轮答完」只对手动、非立即的等待请求生效；定时重启、强制立即都不走它。
    const turnOnly = options.turnOnly === true && options.wait !== false && options.scheduled === undefined
    if (options.turnOnly === true && options.scheduled === undefined && options.wait === false) {
      return { status: 400, body: { ok: false, error: 'waitTurn 只能和等待一起使用，不能与立即执行同时提交' } }
    }
    restartRequest = waitingRestart(options.scheduled ?? null, snapshot.since, snapshot.countdown, turnOnly ? 'turn' : 'all')
    if (turnOnly) restartRequest.turnWait = captureTurnWait()
    if (expireRequest()) return {status:409,body:{ok:false,error:restartRequest.message,restartRequest:requestSnapshot()}}
    return immediateRequested(options) ? executeRequest() : advanceRequest(restartRequest.id)
  }

  function cancelRequest(requestId = undefined) {
    expireRequest()
    // F01：取消必须绑定原请求 —— 活动请求存在而 ID 缺失/不符时拒绝，防止有效期内的
    // 旧取消把新排程 B 取消掉。没有活动请求时 cancelled:false 是安全的幂等应答。
    // terminal 是历史记录不是活动请求：对它取消是幂等 no-op，不做绑定校验。
    if (hasActiveRequest() && (requestId === undefined || requestId !== restartRequest.id)) {
      return { status: 409, body: { ok: false, error: '该取消对应的请求已不是当前请求', restartRequest: requestSnapshot() } }
    }
    const cancelled = preparing()
    if (cancelled && restartRequest.scheduled && !saveSchedState({ pendingWait: null })) {
      return { status: 500, body: { ok: false, error: '取消未保存，原定时仍然有效', restartRequest: requestSnapshot() } }
    }
    if (cancelled) finishRequest('cancelled', '已取消请求；没有执行重启。')
    return { status: 200, body: { ok: true, cancelled, restartRequest: requestSnapshot() } }
  }

  // ── 快照候选扫描（见 lib/sweep.js）───────────────────────────────────────
  // 没有可靠的活动 owner 凭据时只预览，不删除。开关存插件自己的 settings.json。
  const startedAtMs = Date.now() - Math.round(process.uptime() * 1000)
  let sweepLast = null
  // 客户端二击确认窗口为 6 秒；服务端批次有效期收紧至 15 秒（含 IPC/事件循环抖动余量），防止旧预览长期有效。
  const SWEEP_BATCH_TTL_MS = 15 * 1000
  let sweeping = null
  let sweepingKind = null
  let sweepControl = null
  let sweepActiveBatch = null
  let sweepDeleteEpoch = 0

  /**
   * 当前是否开启「启动时自动扫描」：用户改过的值优先，否则看 config。
   *
   * 配置或用户设置开启时启动自动扫描；扫描不删除文件。用户设置优先于 config。
   */
  /**
   * 是否允许「真正删除候选项」。与「扫描」分开，默认关闭：
   * 删除不可逆，必须由用户显式打开，且每次删除仍要带 delete=1。
   * @returns {boolean} 允许删除时为 true。
   */
  function sweepDeleteEnabled(settings = readSettings(settingsFile)) {
    const stored = settings.sweepDelete
    if (typeof stored === 'boolean') return stored
    return config.sweepDelete === true
  }

  function sweepEnabled(settings = readSettings(settingsFile)) {
    const stored = settings.sweep
    if (typeof stored === 'boolean') return stored
    return config.sweep === true
  }

  /** 把扫描模块给的一行诊断写进插件日志。 */
  const sweepLog = (line) => {
    try {
      ctx.logger('dsh-desktop-restart').info('%s', line)
    } catch {
      /* 日志不可用不影响扫描 */
    }
  }

  /**
   * 跑一次扫描；同一时刻只允许一次，并发调用共享同一个结果。
   * @returns {Promise<Record<string, unknown>>} 摘要（也会记进 {@link sweepLast}）。
   */
  function runSweep(options = {}) {
    const opts = typeof options === 'boolean' ? { deleteCandidates: options, manual: true } : options
    const manual = opts.manual !== false
    if (opts.deleteCandidates === true) return runDeleteSweep(opts.previewId ?? null)
    if (sweeping !== null) {
      if (sweepingKind === 'preview') return sweeping
      return sweeping.then(() => runSweep({ manual, deleteCandidates: false }))
    }
    if (restartPriority > 0 || preparing() || restartRequest?.state === 'executing') {
      if (manual) sweepActiveBatch = null
      return Promise.resolve(sweepSummaryOf({ partial: true, error: { code: 'restart-priority' }, removed: [], failed: [], candidates: [] }, null))
    }
    const control = { cancelled: false }
    const scanDeleteEnabled = sweepDeleteEnabled()
    const scanDeleteEpoch = sweepDeleteEpoch
    sweepControl = control
    sweepingKind = 'preview'
    sweeping = sweepOrphanSnapshots({
      tempRoot: tmpdir(),
      startedAtMs,
      minAgeMs: MIN_ORPHAN_AGE_MS,
      log: sweepLog,
      deleteCandidates: false,
      shouldStop: () => control.cancelled || restartPriority > 0 || preparing() || restartRequest?.state === 'executing',
    }).then((result) => {
      if (control.cancelled) result.partial = true
      let issuedPreviewId = null
      const grantValid = manual
        && !disposed
        && !control.cancelled
        && scanDeleteEnabled === true
        && sweepDeleteEnabled() === true
        && sweepDeleteEpoch === scanDeleteEpoch
        && result.error === null
        && !result.partial
        && Array.isArray(result.candidates)
        && result.candidates.length > 0
      if (grantValid) {
        issuedPreviewId = randomUUID()
        sweepActiveBatch = {
          previewId: issuedPreviewId,
          candidates: result.candidates,
          issuedAtMs: Date.now(),
          deleteEpoch: scanDeleteEpoch,
        }
      } else if (manual) {
        sweepActiveBatch = null
      }
      sweepLast = sweepSummaryOf(result, issuedPreviewId)
      if (result.candidates?.length > 0 || result.failed.length > 0) {
        sweepLog(`snapshot preview: ${String(result.candidates?.length ?? 0)} candidate(s), ${String(result.failed.length)} failed`)
      }
      return sweepLast
    }).catch((error) => {
      if (manual) sweepActiveBatch = null
      sweepLog(`snapshot preview failed: ${String((error && error.message) || error)}`)
      sweepLast = {
        at: new Date().toISOString(),
        scanned: 0,
        removed: 0,
        failed: 0,
        bytes: 0,
        candidateCount: 0,
        candidateBytes: 0,
        skippedCount: 0,
        skipReason: null,
        previewId: null,
        partial: false,
        prefiltered: 0,
        error: { code: typeof error?.code === 'string' ? error.code : 'sweep-crashed' },
      }
      return sweepLast
    }).finally(() => { sweeping = null; sweepingKind = null; sweepControl = null })
    return sweeping
  }

  function runDeleteSweep(previewId) {
    if (sweeping !== null) {
      return Promise.resolve({
        conflict: true,
        status: 409,
        error: '当前有扫描或清理任务正在进行，请稍候再试',
        reason: 'scan-in-progress',
        last: sweepLast,
      })
    }
    if (restartPriority > 0 || preparing() || restartRequest?.state === 'executing') {
      return Promise.resolve(sweepSummaryOf({ partial: true, error: { code: 'restart-priority' }, removed: [], failed: [], candidates: [] }, null))
    }
    const buildSkippedSummary = (skipReason) => {
      const prev = sweepLast ?? {}
      const candidates = Array.isArray(prev.candidates) ? prev.candidates : []
      return {
        at: new Date().toISOString(),
        scanned: Number(prev.scanned) || 0,
        removed: 0,
        failed: 0,
        bytes: 0,
        candidateCount: Number(prev.candidateCount) || candidates.length,
        candidateBytes: Number(prev.candidateBytes) || 0,
        candidates,
        removedNames: [],
        freedBytes: 0,
        skippedCount: candidates.length || Number(prev.candidateCount) || 0,
        skipReason,
        previewId: null,
        error: null,
        partial: false,
        prefiltered: Number(prev.prefiltered) || 0,
      }
    }
    if (sweepActiveBatch === null || !sweepDeleteEnabled()) {
      return Promise.resolve(buildSkippedSummary('not-previewed'))
    }
    if (typeof previewId !== 'string' || previewId === '') {
      return Promise.resolve(buildSkippedSummary('not-previewed'))
    }
    if (previewId !== sweepActiveBatch.previewId) {
      return Promise.resolve(buildSkippedSummary('preview-expired'))
    }
    const batchAgeMs = Date.now() - sweepActiveBatch.issuedAtMs
    if (sweepActiveBatch.deleteEpoch !== sweepDeleteEpoch || !Number.isFinite(batchAgeMs) || batchAgeMs < 0 || batchAgeMs > SWEEP_BATCH_TTL_MS) {
      sweepActiveBatch = null
      return Promise.resolve(buildSkippedSummary('preview-expired'))
    }
    // Consume the one-time token before any async await so concurrent/replay calls cannot reuse it.
    const expectedCandidates = sweepActiveBatch.candidates
    sweepActiveBatch = null
    const control = { cancelled: false }
    sweepControl = control
    sweepingKind = 'delete'
    sweeping = sweepOrphanSnapshots({
      tempRoot: tmpdir(),
      startedAtMs,
      minAgeMs: MIN_ORPHAN_AGE_MS,
      log: sweepLog,
      deleteCandidates: true,
      expectedCandidates,
      shouldStop: () => control.cancelled || disposed || !sweepDeleteEnabled() || restartPriority > 0 || preparing() || restartRequest?.state === 'executing',
    }).then((result) => {
      if (control.cancelled) result.partial = true
      sweepLast = sweepSummaryOf(result, null)
      if (result.candidates?.length > 0 || result.failed.length > 0) {
        sweepLog(`snapshot delete: ${String(result.removed?.length ?? 0)} removed, ${String(result.failed.length)} failed`)
      }
      return sweepLast
    }).catch((error) => {
      sweepLog(`snapshot delete failed: ${String((error && error.message) || error)}`)
      sweepLast = {
        at: new Date().toISOString(),
        scanned: 0,
        removed: 0,
        failed: 0,
        bytes: 0,
        candidateCount: 0,
        candidateBytes: 0,
        skippedCount: 0,
        skipReason: null,
        previewId: null,
        partial: false,
        prefiltered: 0,
        error: { code: typeof error?.code === 'string' ? error.code : 'sweep-crashed' },
      }
      return sweepLast
    }).finally(() => { sweeping = null; sweepingKind = null; sweepControl = null })
    return sweeping
  }

  let disposed = false
  const startupSettings = readScheduleSettings()
  const startupScan = startupSettings !== null && sweepEnabled(startupSettings) ? setTimeout(() => {
    if (!disposed && sweepEnabled()) void runSweep({ manual: false, deleteCandidates: false })
  }, SWEEP_START_DELAY_MS) : null
  startupScan?.unref?.()

  // ── 定时重启 / 定时关闭的轮询（2026-11-27）──────────────────────────────
  // 用固定间隔轮询比 setTimeout(几小时) 可靠：休眠唤醒后长延时会被推迟或吞掉，
  // 轮询每次比墙钟，睡醒后最多晚 SCHED_TICK_MS 就知道「错过了」。
  //
  // 熔断计数必须**落盘**：定时重启成功后宿主会重启，内存状态归零，
  // 不持久化就永远触发不了熔断。状态单独一个文件，不混进用户设置。
  const schedStateFile = join(STATE_DIR, `schedule-state-${profileId}.json`)
  const schedState = {
    lastAutoRestartMs: 0,
    intervalAfter: null,
    pendingWait: null,
    hits: [],
    fired: new Set(),
    // 2026-12-02：被推迟的那一次（{key, kind, untilMs}）。null = 没有推迟。
    // 落盘是为了让「推迟到 30 分钟后」这件事熬过一次重启，不会一重启就丢。
    postpone: null,
    // 2026-12-11：错过的定时（{key, kind, plannedAt, reason}）。到点时应用没开、
    // 或窗口过了还没轮到，原来都是静默跳过 —— 用户只会觉得「昨晚怎么没重启」。
    missed: [],
    // 2026-12-11：最近一次真正执行的定点（{key, kind, plannedAt, actualAt, driftMs}）。
    // 计划时刻 vs 实际触发时刻，用来回答「定时准不准」。
    lastFire: null,
  }
  let scheduleUnavailable = startupSettings === null
  let scheduleRollbackFailed = false
  try {
    const stored = readSettings(schedStateFile, true)
    if (Number.isFinite(stored.intervalAfter?.at) && typeof stored.intervalAfter.rule === 'string') {
      schedState.intervalAfter = { at: stored.intervalAfter.at, rule: stored.intervalAfter.rule }
    }
    if (stored.pendingWait != null) {
      const { key, kind, rule, at, sinceMs, source } = stored.pendingWait
      if (!(key === 'shutdownAt' ? kind === 'shutdown' : (key === 'hours' || key === 'restartAt') && kind === 'restart')
        || typeof rule !== 'string' || !Number.isFinite(at) || !Number.isFinite(sinceMs)) throw new TypeError('invalid scheduled wait')
      schedState.pendingWait = { key, kind, rule, at, sinceMs, paused: stored.pendingWait.paused === true, source: source ?? (key === 'hours' ? 'every' : 'daily') }
    }
    if (Number.isFinite(stored.lastAutoRestartMs)) schedState.lastAutoRestartMs = stored.lastAutoRestartMs
    if (Array.isArray(stored.hits)) schedState.hits = stored.hits.filter((v) => Number.isFinite(v))
    if (Array.isArray(stored.fired)) schedState.fired = new Set(stored.fired.filter((v) => typeof v === 'string'))
    if (stored.lastFire !== null && typeof stored.lastFire === 'object'
      && typeof stored.lastFire.key === 'string'
      && Number.isFinite(stored.lastFire.plannedAt) && Number.isFinite(stored.lastFire.actualAt)) {
      schedState.lastFire = {
        key: stored.lastFire.key,
        kind: stored.lastFire.kind === 'shutdown' ? 'shutdown' : 'restart',
        plannedAt: stored.lastFire.plannedAt,
        actualAt: stored.lastFire.actualAt,
        driftMs: Number.isFinite(stored.lastFire.driftMs) ? stored.lastFire.driftMs : stored.lastFire.actualAt - stored.lastFire.plannedAt,
      }
    }
    if (Array.isArray(stored.missed)) {
      schedState.missed = stored.missed
        .filter((m) => m !== null && typeof m === 'object'
          && typeof m.key === 'string' && Number.isFinite(m.plannedAt)
          && (m.kind === 'restart' || m.kind === 'shutdown'))
        .slice(-20)
        .map((m) => ({ key: m.key, kind: m.kind, plannedAt: m.plannedAt, reason: String(m.reason ?? 'unknown') }))
    }
    if (stored.postpone !== null && typeof stored.postpone === 'object'
      && Number.isFinite(stored.postpone.untilMs)
      && (stored.postpone.kind === 'restart' || stored.postpone.kind === 'shutdown')) {
      const { key, kind, rule, untilMs } = stored.postpone
      if (key === 'shutdownAt' ? kind === 'shutdown' : (key === 'hours' || key === 'restartAt') && kind === 'restart') {
        schedState.postpone = { key, kind, rule, untilMs }
      }
    }
  } catch (error) {
    // 丢弃已取消的记录可能重新激活本次关停；保留原文件，手动操作仍可用。
    scheduleUnavailable = true
    console.error('schedule state unreadable; automatic actions paused:', error.code ?? error.name)
  }

  const schedLog = (line) => {
    try {
      ctx.logger('dsh-desktop-restart').info('%s', line)
    } catch {
      /* 日志不可用不影响定时 */
    }
  }

  /** 把定时状态写回磁盘（熔断与「错过」判定跨重启要用）。 */
  function saveSchedState(changes = {}) {
    const next = { ...schedState, ...changes }
    const stored = {
      ...next, schema: 1,
      hits: next.hits.slice(-20),
      fired: [...next.fired].slice(-40),
      missed: next.missed.slice(-20),
    }
    if (!writeJsonAtomic(schedStateFile, stored)) {
      schedLog('schedule state could not be saved')
      return false
    }
    Object.assign(schedState, stored, { fired: new Set(stored.fired) })
    scheduleRollbackFailed = false
    return true
  }

  function postponeMatches(config, pending) {
    return config.on[pending.key] && (
      pending.rule === undefined ? config.revisions[pending.key] === undefined : pending.rule === scheduleRule(config, pending.key)
    )
  }

  /** 计算下一次定时所需的上下文（与 scheduleTick 用同一批锚点）。 */
  function scheduleClockContext(config) {
    const pending = schedState.postpone
    const matches = pending !== null && postponeMatches(config, pending)
    const nowMs = Date.now()
    const expired = matches && (pending.untilMs < hostStartedAtMs || nowMs - pending.untilMs > SCHED_DAILY_WINDOW_MS)
    return {
      nowMs,
      startedAtMs: hostStartedAtMs,
      lastAutoRestartMs: schedState.lastAutoRestartMs,
      intervalAfterMs: schedState.intervalAfter?.rule === scheduleRule(config, 'hours') ? schedState.intervalAfter.at : 0,
      fired: schedState.fired,
      postpone: matches && !expired ? pending : null,
      missedPostpone: expired ? pending : null,
      shutdownWait: schedState.pendingWait?.kind === 'shutdown' && schedState.pendingWait.rule === scheduleRule(config, 'shutdownAt')
        ? schedState.pendingWait : null,
    }
  }

  // 同一时刻的不同规则、前一次宿主和已经推迟的任务都不能互相替代。
  const scheduleSession = randomUUID()
  const OFFERED_OCCURRENCE_LIMIT = 8
  const offeredOccurrences = []
  function rememberOfferedOccurrences(items) {
    for (const item of items) {
      const occ = item?.occurrence
      if (typeof occ !== 'string' || occ === '') continue
      const existing = offeredOccurrences.indexOf(occ)
      if (existing !== -1) offeredOccurrences.splice(existing, 1)
      offeredOccurrences.push(occ)
    }
    if (offeredOccurrences.length > OFFERED_OCCURRENCE_LIMIT) {
      offeredOccurrences.splice(0, offeredOccurrences.length - OFFERED_OCCURRENCE_LIMIT)
    }
  }
  const occurrenceOf = (next, config) => [scheduleSession, scheduleRule(config, next.key), next.source, next.at].join('/')

  /**
   * 把内部的下一次定时转成界面视图。
   * @param {{key:string, kind:string, source:string, at:number}} next - nextScheduleList 的一项。
   * @param {object} config - 当前规则和提醒设置。
   * @returns {{occurrence:string, key:string, kind:string, source:string, at:string, inMs:number, imminent:boolean}} 视图。
   */
  function scheduleNextView(next, config) {
    return {
      occurrence: occurrenceOf(next, config),
      waitingForIdle: Number.isFinite(next.sinceMs),
      key: next.key,
      kind: next.kind,
      source: next.source,
      at: new Date(next.at).toISOString(),
      inMs: Math.max(0, next.at - Date.now()),
      // 2026-12-02：宿主算好的整秒，客户端据此本地递减并在下次轮询时校正 ——
      // 只靠 at 与本机时钟的差值，一旦两边时钟有偏差或漏了一轮，倒计时就会错位。
      remainSec: Math.max(0, Math.ceil((next.at - Date.now()) / 1000)),
      // 临期窗口：默认 60 秒。关掉提醒时仍给 inMs（设置页照样显示下次时间），
      // 只是不再弹横幅、不再把入口标记转红。
      imminent: config.warn && next.at - Date.now() <= SCHED_WARN_LEAD_MS,
    }
  }

  function scheduleRecord(kind, plannedAt) {
    const key = localDateOf(plannedAt) + ' ' + new Date(plannedAt).toTimeString().slice(0, 5)
    return { key, kind, plannedAt }
  }

  function scheduleOutcome(item, failure = null, anchors = null) {
    const record = scheduleRecord(item.kind, item.at)
    if (failure !== null) {
      // 回滚与未执行原因一起写。磁盘仍不可写时也不能把失败算进熔断次数。
      const missed = [...schedState.missed, { ...record, reason: failure }]
      if (!saveSchedState({ ...anchors, pendingWait: null, missed }) && anchors) {
        missed[missed.length - 1].reason = 'rollback-failed'
        Object.assign(schedState, anchors, { pendingWait: null, missed: missed.slice(-20) })
        scheduleRollbackFailed = !saveSchedState()
        if (scheduleRollbackFailed) syncScheduleTimer(lastScheduleConfig)
      }
    } else if (item.key !== 'hours') {
      const actualAt = Date.now()
      saveSchedState({ lastFire: { ...record, actualAt, driftMs: actualAt - item.at } })
    }
  }

  async function checkScheduledClose(item, config, now) {
    // 休眠超过总期限，即使醒来时空闲，也不能突然关闭应用。
    if (now - item.sinceMs >= WAIT_MAX_MS) {
      scheduleOutcome(item, 'idle-timeout')
      schedLog('scheduled shutdown gave up waiting for idle')
      return
    }
    const guard = guardSnapshot(ctx, profileDir)
    if (shutdownGate(guard, item.sinceMs, now, config.force) === 'wait') {
      return { status: 202, body: { ok: true, waiting: true } }
    }
    const result = await scheduleExecution({ force: config.force, stopOnly: true })
    if (result.body.waiting) return result
    scheduleOutcome(item, result.body.ok ? null : (result.status === 500 ? 'failed' : 'blocked'))
    schedLog(result.body.ok ? 'scheduled shutdown handed off' : 'scheduled shutdown not accepted: ' + result.body.error)
    return result
  }

  async function scheduleTick() {
    if (disposed || !enabled || scheduleUnavailable) return
    if (scheduleRollbackFailed) {
      if (!saveSchedState()) return
      // 回滚重试成功后若当前设置暂时不可读，至少按最近配置撤掉仅为重试保留的定时器。
      const settingsAfterRollback = readScheduleSettings()
      if (settingsAfterRollback === null) {
        syncScheduleTimer(lastScheduleConfig)
        return
      }
      const configAfterRollback = scheduleConfigOf(settingsAfterRollback)
      reconcilePendingSchedule(configAfterRollback)
      if (scheduleUnavailable) return
      const breakerOn = configAfterRollback.on.hours || configAfterRollback.on.restartAt
      if (!breakerOn && !configAfterRollback.on.shutdownAt) return
    }
    const settings = readScheduleSettings()
    if (settings === null) return
    const config = scheduleConfigOf(settings)
    reconcilePendingSchedule(config)
    if (scheduleUnavailable) return
    // 2026-12-02 崩溃修复：这里曾写成裸 `on.hours`，但 apply() 作用域里没有 on 这个变量
    // （`const on = config.on ?? {...}` 只存在于 scheduleDecision / nextScheduleList 两个纯函数内），
    // 于是宿主一加载插件、第一次心跳就抛 ReferenceError: on is not defined。
    const breakerOn = config.on.hours || config.on.restartAt
    // 「有没有启用」以标志为准；值可以留着（停用不清空），所以不能再拿空值当「没配」。
    if (!breakerOn && !config.on.shutdownAt) return

    const now = Date.now()
    // 熔断窗口内的自动重启次数（跨重启计数，来自落盘状态）。
    schedState.hits = schedState.hits.filter((t) => now - t < SCHED_BREAKER_WINDOW_MS)
    if (breakerOn && schedState.hits.length >= SCHED_BREAKER_MAX) {
      // 连续自动重启太密：关掉定时并留一条诊断说明原因 —— 不能让人靠猜。
      // 只关启用标志，保留用户设的小时/时间，事后可一键恢复。
      const saved = writeSettingsChecked(current => schedulePatch(current, { schedHoursOn: false, schedRestartAtOn: false }), settingsFile)
      if (!saved.ok) {
        schedLog('scheduled restart blocked; cannot persist breaker settings: ' + (saved.error.code ?? saved.error.name))
        return
      }
      reconcilePendingSchedule(scheduleConfigOf(saved.value))
      saveSchedState({ hits: [] })
      schedLog('scheduled restart disabled by breaker: ' + String(SCHED_BREAKER_MAX) + ' automatic restarts within one hour')
      return
    }

    // 已经有重启在进行 / 已排程 / 正在准备：这一轮不动。
    requestSnapshot(restartRequest?.state === 'executing' ? restartState() : null)
    if (hasActiveRequest() || restartPriority > 0) return

    // 先继续上一轮已经认领的等待任务，再决定是否该处理新任务。
    const clock = scheduleClockContext(config)
    if (clock.missedPostpone !== null) {
      const { key, kind, untilMs } = clock.missedPostpone
      const reason = untilMs < hostStartedAtMs ? 'app-not-running' : 'window-passed'
      const missed = [...schedState.missed, { ...scheduleRecord(kind, untilMs), reason }]
      const changes = { postpone: null, missed }
      if (key === 'hours') changes.intervalAfter = { rule: scheduleRule(config, key), at: now + config.restartHours * 3_600_000 }
      saveSchedState(changes)
      return
    }
    // 等扫描收尾时先不占用本次定时。用户仍能取消、推迟或改规则。
    if (sweeping !== null && nextScheduleOf(config, clock)?.at <= now) {
      restartPriority += 1
      try {
        sweepControl.cancelled = true
        await sweeping
      } finally { restartPriority -= 1 }
      return scheduleTick()
    }
    if (clock.shutdownWait !== null) return checkScheduledClose(clock.shutdownWait, config, now)

    const fired = new Set(schedState.fired)
    const missedNow = []
    const decision = scheduleDecision(config, { ...clock, fired, missed: missedNow })
    const changes = { fired }
    if (missedNow.length > 0) changes.missed = [...schedState.missed, ...missedNow]
    if (decision.action === null) {
      if (missedNow.length > 0) saveSchedState(changes)
      return
    }

    // 先持久化本次占位，交接成功才会写入 lastFire。
    if (decision.key !== null) fired.add(decision.key)
    const postponed = decision.reason === 'postponed'
    if (postponed) changes.postpone = null
    const interval = postponed ? clock.postpone.key === 'hours' : decision.reason === 'scheduled-every'
    if (interval) changes.intervalAfter = { rule: scheduleRule(config, 'hours'), at: now + config.restartHours * 3_600_000 }
    const at = postponed ? clock.postpone.untilMs
      : decision.key !== null ? localTimeOf(...decision.key.split(' ')) : intervalAt(config, clock)
    const key = decision.action === 'shutdown' ? 'shutdownAt' : interval ? 'hours' : 'restartAt'
    const scheduled = { key, kind: decision.action, at, rule: scheduleRule(config, key), sinceMs: now,
      source: postponed ? 'postponed' : interval ? 'every' : 'daily' }
    // 占位与等待一起落盘。强制执行没有等待，不得在下次启动补执行。
    changes.pendingWait = config.force ? null : scheduled
    if (!saveSchedState(changes)) return
    if (decision.action === 'shutdown') return checkScheduledClose(scheduled, config, now)
    const occurrence = occurrenceOf(scheduled, config)
    const result = await scheduleOnce({ ...scheduledRestartOptions(config.force), scheduled: { ...scheduled, occurrence } })
    if (!result.body.ok && restartRequest?.scheduled?.occurrence !== occurrence) {
      scheduleOutcome(scheduled, result.status === 500 ? 'failed' : 'blocked')
    }
    schedLog('scheduled restart request -> ' + result.status + (config.force ? ' (forced)' : ''))
  }

  let schedTimer
  let lastScheduleConfig = scheduleConfigOf(startupSettings ?? {})
  function syncScheduleTimer(schedule) {
    lastScheduleConfig = schedule
    // 推迟、跳过与等待均绑定开启的规则，失效的旧记录不能让计时器常驻；
    // 但回滚失败期间需要保留重试定时器，直到状态重新落盘。
    if (disposed || !enabled || scheduleUnavailable || (!Object.values(schedule.on).some(Boolean) && !scheduleRollbackFailed)) {
      if (schedTimer !== undefined) globalThis.clearInterval(schedTimer)
      schedTimer = undefined
      return
    }
    if (schedTimer !== undefined) return
    schedTimer = globalThis.setInterval?.(() => scheduleTick().catch(error => {
      console.error('scheduled action failed:', error.code ?? error.name)
    }), SCHED_TICK_MS)
    schedTimer?.unref?.()
  }

  const startupSchedule = scheduleConfigOf(startupSettings)
  // 只恢复等待，不在插件加载时直接交接。手动请求、旧确认按钮都不会复用。
  if (enabled && !scheduleUnavailable && schedState.pendingWait) {
    const item = schedState.pendingWait
    const elapsed = Date.now() - item.sinceMs
    if (elapsed < 0 || elapsed >= WAIT_MAX_MS || item.rule !== scheduleRule(startupSchedule, item.key)) {
      const reason = elapsed >= WAIT_MAX_MS
        ? 'expired-while-closed'
        : item.rule !== scheduleRule(startupSchedule, item.key)
          ? 'rule-changed'
          : 'host-restarted'
      scheduleOutcome(item, reason)
    } else if (item.kind === 'restart') {
      restartRequest = waitingRestart(item, item.sinceMs, countdownSeconds(startupSettings))
      if (item.paused) pauseRequest('重启前的确认尚未完成，请重新选择。')
      armRequest()
    }
  }
  reconcilePendingSchedule(startupSchedule)

  // 标记由上一个宿主在排程重启前写下；helper 将 nonce 放入新 Host 环境，
  // 用它确认该启动确实对应这次交接。
  const restartMark = restartReceipt(readSettings(restartMarkerFile), restartId, profileId, instanceId, Date.now())
  if (restartMark !== null) {
    try {
      ctx.logger('dsh-desktop-restart').info(
        'restart detected: previous boot %s, downtime ~%ds',
        restartMark.requestedAt, Math.round(restartMark.downtimeMs / 1000),
      )
    } catch { /* 日志不可用不影响 */ }
  }

  /**
   * 排程一次重启。路由与斜杠命令共用这一条路径，因此守卫只需要维护一份。
   * @param {{ force?: boolean }} [options] - `force` 表示调用方已看过警告仍要继续。
   * @returns {Promise<{ status: number, body: Record<string, unknown> }>} 给调用方的结果。
   */
  function executionRefusal() {
    if (!enabled) {
      return { status: 403, body: { ok: false, error: '插件配置里把 enabled 设成了 false，重启功能已停用' } }
    }
    if (target === null) {
      return {
        status: 409,
        body: { ok: false, error: '当前不是 DeepSeek Harness 桌面版；本插件只负责重启桌面应用' },
      }
    }
    const busy = restartBusy()
    if (busy !== null) {
      return {
        status: 409,
        body: {
          ok: false,
          error: busy.result === 'unknown'
            ? '上一次重启结果无法核实，插件已阻止重复操作；请手动核对或重启桌面应用后再试'
            : '已经有一次重启正在进行中',
          restartOp: busy,
        },
      }
    }
    // 跨实例重启锁（2026-12-04 issue #5）：探不到 ≠ 一定是活人。
    // 能回收的这里放行，交给后面的 acquireRestartLock 接管；这里再拦一次
    // 就永远走不到接管逻辑 —— 那正是 0.5.0 永久卡死的死锁点。
    const lockState = restartLockState()
    if (lockState.state === 'corrupt') {
      return {status:409,body:{ok:false,error:`无法读取跨实例重启锁（${describeFileError(lockState.error)}）；完全退出 DSH 后可删除 ${RESTART_LOCK}`}}
    }
    if (lockState.state === 'ok') {
      const probeText = describeProcess(lockState.probe, lockState.code)
      const ageText = Number.isFinite(lockState.ageMs) ? `${Math.max(0, Math.round(Number(lockState.ageMs) / 1000))} 秒` : '未知'
      if (lockState.decision === 'refuse-identity') {
        return {status:409,body:{ok:false,error:`跨实例重启锁身份无法核实（锁里没有可用的进程号）；完全退出 DSH 后可删除 ${RESTART_LOCK}`}}
      }
      if (lockState.decision === 'refuse-alive') {
        return {status:409,body:{ok:false,error:'另一实例正在重启'}}
      }
      if (lockState.decision === 'refuse-busy') {
        return {status:409,body:{ok:false,error:`另一实例正在重启：重启锁 pid ${String(lockState.pid)}，${probeText}，且仍有进行中的重启记录`}}
      }
      if (lockState.decision === 'refuse-young') {
        return {status:409,body:{ok:false,error:`跨实例重启锁进程状态无法核实：pid ${String(lockState.pid)}，${probeText}，锁龄 ${ageText}。${Math.round(STALE_LOCK_AFTER_MS / 1000)} 秒后若仍是残留会自动回收；也可完全退出 DSH 后删除 ${RESTART_LOCK}`}}
      }
      // reclaim-dead / reclaim-unprobeable：不拦，交给下面的 acquireRestartLock 接管。
      if (RECLAIM_DECISIONS.has(lockState.decision)) {
        try {
          ctx.logger('dsh-desktop-restart').warn(
            'stale restart lock will be taken over: decision=%s pid=%s probe=%s code=%s age=%ss',
            String(lockState.decision), String(lockState.pid), String(lockState.probe),
            String(lockState.code), ageText,
          )
        } catch { /* 日志不可用不影响重启 */ }
      }
    }
    // 平台（2026-10-20 C 项）：排在「不是桌面版」之后 —— dsh web 上那句更准确；
    // 真到了桌面宿主但平台不对（假想的 Linux 桌面版），就把话说在入口，
    // 别让重启走到一半才以晦涩的方式失败。
    const unsupported = platformUnsupported()
    if (unsupported !== null) {
      return { status: 409, body: { ok: false, error: unsupported } }
    }
    // 硬拦：插件正在安装/更新，而且记录里的那个进程**此刻还活着**。
    // 这一条 force 也绕不过去 —— 腰斩 pnpm 会把 profile 的依赖树弄成半新半旧，
    // 不属于「用户看清楚了就可以继续」的风险。它不会锁死按钮：进程一停，
    // 判断立刻变成「没在装」（见 installInProgress）。
    const installing = installInProgress(profileDir)
    if (installing.blocked) {
      return {
        status: 409,
        body: {
          ok: false,
          blocked: true,
          guard: {
            active: true,
            reasons: guardReasons({ known: false, active: false, turns: 0, queued: 0, jobs: 0, sessions: 0 }, installing),
            blocked: true,
          },
          error: `插件正在安装或更新（进程 ${String(installing.pid)} 还在跑）。这时候重启会让它半途中断，依赖可能只装一半；等它装完再重启，通常一两分钟。`,
        },
      }
    }
    return null
  }

  async function scheduleExecution(options = {}) {
    const refusal = executionRefusal()
    if (refusal !== null) return refusal
    // 其余守卫排在「已经在交接中」之后：那一条是状态冲突，不是「要不要继续」的问题，
    // 不该被 force 绕过去。这里只警告，不硬拦 —— 见文件头。
    if (options.force !== true) {
      const guard = guardSnapshot(ctx, profileDir)
      if (options.stopOnly && (guard.active || !guard.tasks.known)) {
        return { status: 202, body: { ok: true, waiting: true } }
      }
      if (guard.active) {
        const queuedOnly = guard.tasks.known && guard.tasks.turns === 0 && guard.tasks.jobs === 0 && guard.tasks.queued > 0 && !guard.installs.active
        return {
          status: 409,
          body: {
            ok: false,
            guard,
            error: queuedOnly
              ? `${guard.reasons.join('；')}。建议等待处理完成后再重启，确认要强制立即重启吗？`
              : `${guard.reasons.join('；')}。继续重启会打断它们（正在写的文件可能停在半路），确认要继续吗？`,
          },
        }
      }
    }
    // 新 Host 必须通过 helper 传回的 nonce 命中本次交接，并且 profile 完全一致。
    // 最后一次忙闲检查通过后再清除等待，避免重载后重复交接。
    if (options.stopOnly && schedState.pendingWait && !saveSchedState({ pendingWait: null })) {
      return { status: 500, body: { ok: false, error: '无法保存定时状态，本次关闭未执行。' } }
    }
    const restartNonce = randomUUID()
    const lock = acquireRestartLock(restartNonce, lockReclaimable)
    if (!lock.ok) return {status:lock.status,body:{ok:false,error:lock.error}}
    let handedOff = false
    try {
    const requestedAt = new Date().toISOString()
    // 定时关闭共用执行检查和锁交接，但不留重启凭据、不启动 Cookie 任务。
    const stopOnly = options.stopOnly === true
    const marker = stopOnly ? null : {
      schema: 1,
      status: 'pending',
      profileId,
      instanceId,
      restartId: restartNonce,
      requestedAt,
    }
    if (marker !== null && !writeJsonAtomic(restartMarkerFile, marker)) {
      return { status: 500, body: { ok: false, error: '无法保存本次重启凭据，重启未执行' } }
    }

    currentOp = restartNonce
    opRegistry.set(profileId, restartNonce)
    // 2026-12-18 晚：动手前一刻记下「正在跑的是什么」；只记重启、不记定时关闭。
    const interrupted = stopOnly ? null : captureInterrupted()
    const initialOp = patchOp(restartNonce, {
      phase: 'scheduled',
      result: 'pending',
      reason: null,
      startedAt: requestedAt,
      hostPid: process.pid,
      profileId,
      pid: null,
      ackProtocol: 2,
      stages: {},
      ...(interrupted === null ? {} : { interrupted }),
    })
    if (initialOp === null) {
      currentOp = null
      opRegistry.delete(profileId)
      lastOp = {
        id: restartNonce,
        phase: 'failed',
        result: 'failed',
        reason: 'state-write-failed',
        stages: {},
        ageMs: 0,
        argsPreserved: false,
        helperAlive: false,
        helperVerified: false,
        needsManualCheck: false,
        busy: false,
      }
      if (marker !== null) writeJsonAtomic(restartMarkerFile, { ...marker, status: 'failed' })
      return { status: 500, body: { ok: false, error: '无法保存重启操作记录，未启动辅助进程' } }
    }

    let result
    try {
      const captureChildOutput = process.env.DSH_DESKTOP_RESTART_CAPTURE === '1'
      const authCookie = stopOnly ? undefined : {
        databasePath: defaultCookieDatabasePath(),
        statePath: authCookieStatePath, backupDir: join(STATE_DIR, `auth-cookie-backups-${profileId}`), backup: authCookieHealth().backup, pruneStale: authCookieHealth().prune,
      }
      result = await scheduleRestart(target, ctx.webServer.port ?? null, restartNonce, authCookie, { stopOnly, captureChildOutput })
    } catch (error) {
      const existingOp = readEffectiveOp(restartNonce, profileId)
      const terminalExisting = existingOp !== null && ['ok', 'failed', 'unknown'].includes(existingOp.result)
      const failedOp = terminalExisting ? existingOp : patchOp(restartNonce, { result: 'failed', phase: 'failed', reason: 'helper-spawn-failed' })
      currentOp = null
      opRegistry.delete(profileId)
      lastOp = {
        ...opSummary(failedOp ?? {
          id: restartNonce, phase: 'failed', result: 'failed', reason: 'helper-spawn-failed',
          startedAt: requestedAt, stages: {}, argsPreserved: false,
        }, Date.now()),
        helperAlive: false,
        helperVerified: failedOp?.helperVerified === true,
        needsManualCheck: failedOp?.result === 'unknown',
        busy: false,
      }
      if (marker !== null && lastOp.result !== 'ok') writeJsonAtomic(restartMarkerFile, { ...marker, status: lastOp.result })
      return { status: 500, body: { ok: false, error: String((error && error.message) || error) } }
    }

    handedOff = true
    // spawn 成功不等于 helper 活着：三态探活。
    //   · absent（ESRCH）：确认退出 → 仅在未落终态时回收 op 与 restart.lock；
    //   · unknown（EPERM/EACCES）：无法证明退出 → 保留锁、保持互斥、绝不抢写 op，避免双拉起；
    //   · present：确认存活 → 正常返回 202。
    const helperProbe = await probeHelperAlive(result.helperPid)
    if (helperProbe === 'absent') {
      handedOff = false
      const existingOp = readEffectiveOp(restartNonce, profileId)
      const terminalExisting = existingOp !== null && ['ok', 'failed', 'unknown'].includes(existingOp.result)
      const failedOp = terminalExisting ? existingOp : patchOp(restartNonce, { result: 'failed', phase: 'failed', reason: 'helper-died' })
      currentOp = null
      opRegistry.delete(profileId)
      lastOp = {
        ...opSummary(failedOp ?? {
          id: restartNonce, phase: 'failed', result: 'failed', reason: 'helper-died',
          startedAt: requestedAt, stages: {}, argsPreserved: false,
        }, Date.now()),
        helperAlive: false,
        helperVerified: failedOp?.helperVerified === true,
        needsManualCheck: failedOp?.result === 'unknown',
        busy: false,
      }
      if (marker !== null && lastOp.result !== 'ok') writeJsonAtomic(restartMarkerFile, { ...marker, status: lastOp.result })
      if (lastOp.result === 'ok') {
        return { status: 202, body: { ok: true, ...result } }
      }
      return {
        status: 500,
        body: { ok: false, error: '负责重启的辅助进程没能启动，这次重启没有开始；可以再试一次' },
      }
    }
    if (helperProbe === 'unknown') {
      const existingOp = readEffectiveOp(restartNonce, profileId)
      if (existingOp !== null && existingOp.result === 'ok') {
        currentOp = null
        opRegistry.delete(profileId)
        lastOp = {
          ...opSummary(existingOp, Date.now()),
          startedAt: Number.isFinite(Date.parse(existingOp.startedAt)) ? existingOp.startedAt : requestedAt,
          helperAlive: null,
          helperVerified: existingOp.helperVerified === true,
          needsManualCheck: false,
          busy: false,
        }
        return { status: 202, body: { ok: true, ...result } }
      }
      if (existingOp !== null && existingOp.result === 'failed') {
        currentOp = null
        opRegistry.delete(profileId)
        lastOp = {
          ...opSummary(existingOp, Date.now()),
          startedAt: Number.isFinite(Date.parse(existingOp.startedAt)) ? existingOp.startedAt : requestedAt,
          helperAlive: null,
          helperVerified: existingOp.helperVerified === true,
          needsManualCheck: false,
          busy: false,
        }
        if (marker !== null) writeJsonAtomic(restartMarkerFile, { ...marker, status: 'failed' })
        return {
          status: 500,
          body: { ok: false, error: '负责重启的辅助进程报告失败，请先查看状态或诊断' },
        }
      }
      try {
        ctx.logger('dsh-desktop-restart').warn(
          'helper liveness unprobeable after spawn (pid %s); keeping lock and waiting on operation record',
          String(result.helperPid),
        )
      } catch { /* 日志不可用不影响交接 */ }
      return { status: 202, body: { ok: true, liveness: 'unknown', ...result } }
    }

    // 兜底：helper 活着却迟迟没让应用重启（卡住、主进程杀不掉）时，放行重试。
    // 正常路径下应用已经重启，这个定时器随旧进程一起消失。
    // 超预算的处置已移到 restartState()：标 unknown，但**不**无条件放行 ——
    // helper 还活着就继续占着互斥（DR-OPT-02 第 2 项）。这里不再设盲复位定时器。

    try {
      ctx.logger('dsh-desktop-restart').info(
        (stopOnly ? 'shutdown' : 'restart') + ' scheduled: host pid %d, main pid %d, helper pid %s',
        result.hostPid, result.mainPid, String(result.helperPid),
      )
    } catch {
      /* 日志不可用不影响交接 */
    }
    return { status: 202, body: { ok: true, ...result } }
    } finally { if (!handedOff) releaseRestartLock(restartNonce) }
  }

  /**
   * 拼一段可复制的诊断摘要（2026-12-11）。
   *
   * 只放抽象结论：版本、能力、最近几次重启的结果与耗时、定时状态、两份日志的最后一行。
   * **不放**绝对路径、可执行文件名、PID、cookie —— 用户会把它粘到公开的 issue 里。
   * @param {{ available: boolean, error: string | null }} fence - 平台鉴权结论。
   * @returns {string} 纯文本。
   */
  const DIAG_RESULT_ALLOWLIST = new Set(['pending', 'ok', 'failed', 'unknown'])
  const DIAG_REASON_ALLOWLIST = new Set([
    'args-uncertain', 'bad-handoff', 'identity-unproven', 'identity-changed',
    'stop-failed', 'host-kill-failed', 'port-foreign', 'port-unowned', 'port-held',
    'relaunch-failed', 'ready-port-missing', 'ready-unverifiable', 'ready-unconfirmed',
    'ready-without-port', 'ready-host-only', 'late-receipt', 'stopped-by-schedule',
    'helper-exited', 'record-missing', 'timeout', 'helper-spawn-failed', 'helper-died',
    'state-write-failed', 'helper-error', 'reclaimed', 'submission-unknown', 'unknown-reason',
  ])
  const DIAG_MISSED_KEY_ALLOWLIST = new Set(['hours', 'restartAt', 'shutdownAt'])
  const DIAG_MISSED_REASON_ALLOWLIST = new Set([
    'app-not-running', 'window-passed', 'rule-changed', 'host-restarted',
    'expired-while-closed', 'idle-timeout', 'failed', 'blocked', 'rollback-failed',
  ])

  function allowlistedResult(value) {
    const raw = typeof value === 'string' ? value.trim() : ''
    return DIAG_RESULT_ALLOWLIST.has(raw) ? raw : 'unknown'
  }

  function allowlistedRestartReason(value) {
    const raw = typeof value === 'string' ? value.trim() : ''
    return DIAG_REASON_ALLOWLIST.has(raw) ? raw : 'other'
  }

  function allowlistedMissedKey(value) {
    const raw = typeof value === 'string' ? value.trim() : ''
    if (DIAG_MISSED_KEY_ALLOWLIST.has(raw) || /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u.test(raw)) return raw
    return 'schedule'
  }

  function allowlistedMissedReason(value) {
    const raw = typeof value === 'string' ? value.trim() : ''
    return DIAG_MISSED_REASON_ALLOWLIST.has(raw) ? raw : 'other'
  }

  function safeFenceCategory(fence) {
    if (!platformAuth) return '未启用检查'
    if (fence?.available) return '可用'
    const text = String(fence?.error ?? '').toLowerCase()
    let category = 'auth-unavailable'
    if (text === '') category = 'service-not-ready'
    else if (text.includes('timeout') || text.includes('timed out')) category = 'auth-timeout'
    else if (text.includes('eacces') || text.includes('eperm') || text.includes('denied') || text.includes('forbidden')) category = 'auth-permission-denied'
    else if (text.includes('missing') || text.includes('not found') || text.includes('unavailable')) category = 'auth-unavailable'
    else category = 'auth-check-error'
    return '不可用（' + category + '；详情见本机日志）'
  }

  function formatSafeIso(raw) {
    const text = String(raw ?? '').trim()
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(text)) return null
    return Number.isFinite(Date.parse(text)) ? text : null
  }

  function summarizeClientTimingTail(tailLines) {
    if (tailLines.length === 0) return 'client-timing.log: 无'
    const last = tailLines[tailLines.length - 1]
    const ts = formatSafeIso(last.split(/\s+/u)[0])
    const pickInt = (key) => {
      const m = new RegExp(`(?:^|\\s)${key}=(\\d{1,8})(?=\\s|$)`, 'u').exec(last)
      return m ? m[1] : '—'
    }
    const matched = /(?:^|\s)matched=1(?:\s|$)/u.test(last) ? '是' : '否'
    return `client-timing.log: ${tailLines.length} 行；最近样本 ${ts ?? '时间戳无效'} matched=${matched} pageMs=${pickInt('pageMs')} domMs=${pickInt('domMs')} loadMs=${pickInt('loadMs')} ackMs=${pickInt('ackMs')}`
  }

  function summarizePanelProbeTail(tailLines) {
    if (tailLines.length === 0) return 'panel-probe.log: 无'
    const last = tailLines[tailLines.length - 1]
    const parts = last.trim().split(/\s+/u)
    const ts = formatSafeIso(parts[0])
    const tagRaw = parts.length === 2 ? parts[1] : ''
    const tag = /^(?:opened|layout-unavailable|panel-missing|open-error|fallback|clicked|ok)$/iu.test(tagRaw)
      ? tagRaw.toLowerCase()
      : 'recorded'
    return `panel-probe.log: ${tailLines.length} 行；最近分支 ${ts ?? '时间戳无效'} status=${tag}`
  }

  /**
   * 公开诊断摘要（v5 结构化白名单）：只输出安全分类、平台与数字指标；绝不拼接原始日志尾行、路径、PID 或标识。
   */
  function diagnosticsText(fence) {
    const lines = []
    const safeVersion = typeof PLUGIN_VERSION === 'string' && /^[0-9A-Za-z._-]{1,32}$/u.test(PLUGIN_VERSION) ? PLUGIN_VERSION : '未知'
    lines.push('dsh-desktop-restart 诊断摘要（公开摘要不含路径、标识、进程号与原始日志）')
    lines.push('生成时间: ' + new Date().toISOString())
    lines.push('版本: ' + safeVersion)
    lines.push('平台: ' + String(process.platform))
    lines.push('桌面版: ' + (target === null ? '否' : '是'))
    lines.push('插件启用: ' + (enabled ? '是' : '否'))
    lines.push('平台鉴权: ' + safeFenceCategory(fence))
    try {
      const names = readdirSync(STATE_DIR)
      let bytes = 0
      for (const name of names) {
        try { bytes += Number(statSync(join(STATE_DIR, name)).size) || 0 } catch { /* 统计不到就跳过 */ }
      }
      lines.push('状态目录: ' + String(names.length) + ' 个文件 / ' + String(Math.round(bytes / 1024)) + ' KB')
    } catch { lines.push('状态目录: 读取失败') }
    lines.push('')
    lines.push('最近重启（最多 3 条记录）:')
    try {
      const history = restartHistory(STATE_DIR, 3, profileId)
      if (history.items.length === 0) lines.push('  （没有记录）')
      history.items.forEach((item, index) => {
        const safeResult = allowlistedResult(item.result)
        const safeReason = item.reason !== null ? allowlistedRestartReason(item.reason) : null
        const parts = [String(index + 1) + ')', item.at, safeResult]
        if (safeReason !== null) parts.push('原因=' + safeReason)
        const ackStatus = safeReason === 'stopped-by-schedule' || item.receiptStatus === 'not-applicable'
          ? '不适用'
          : (safeReason === 'ready-host-only' || item.receiptStatus === 'host-only'
            ? '仅宿主就绪'
            : (item.receiptStatus === 'confirmed' ? '已确认' : '未确认'))
        parts.push('回执=' + ackStatus)
        if (Number.isFinite(item.totalMs)) parts.push('总耗时=' + String(Math.round(item.totalMs / 1000)) + 's')
        if (Number.isFinite(item.readyWaitMs)) parts.push('等就绪=' + String(Math.round(item.readyWaitMs / 1000)) + 's')
        if (Number.isFinite(item.windowMs)) parts.push('窗口=' + String(Math.round(item.windowMs / 1000)) + 's')
        lines.push('  ' + parts.join(' '))
      })
      if (history.stats !== null) {
        lines.push('最近 ' + String(history.items.length) + ' 条记录中的有效重启统计（'
          + (history.stats.metric === 'window' ? '窗口恢复耗时' : '等待就绪耗时')
          + '）: n=' + String(history.stats.n)
          + ' 中位=' + String(Math.round(history.stats.medianMs / 1000)) + 's'
          + ' 最小=' + String(Math.round(history.stats.minMs / 1000)) + 's'
          + ' 最大=' + String(Math.round(history.stats.maxMs / 1000)) + 's')
      }
    } catch { lines.push('  （读取失败）') }
    lines.push('')
    lines.push('定时:')
    try {
      const schedCfg = scheduleConfigOf(readSettings(settingsFile))
      const next = nextScheduleOf(schedCfg, scheduleClockContext(schedCfg))
      lines.push('  下次: ' + (next === null ? '无' : new Date(next.at).toISOString() + '（' + (next.kind === 'shutdown' ? '关闭' : '重启') + '）'))
      lines.push('  上次执行: ' + (schedState.lastFire === null
        ? '无'
        : new Date(schedState.lastFire.actualAt).toISOString() + ' 偏差=' + String(Math.round(schedState.lastFire.driftMs / 1000)) + 's'))
      const lastMissed = schedState.missed.length > 0 ? schedState.missed[schedState.missed.length - 1] : null
      lines.push('  最近错过: ' + (lastMissed === null ? '无' : allowlistedMissedKey(lastMissed.key) + '（' + allowlistedMissedReason(lastMissed.reason) + '）'))
    } catch { lines.push('  （读取失败）') }
    lines.push('')
    for (const [name, formatter] of [['client-timing.log', summarizeClientTimingTail], ['panel-probe.log', summarizePanelProbeTail]]) {
      try {
        const text = readFileSync(join(STATE_DIR, name), 'utf8')
        const tail = text.split('\n').filter((line) => line.trim() !== '')
        lines.push(formatter(tail))
      } catch { lines.push(name + ': 无') }
    }
    lines.push('完整本机诊断请查看状态目录下的 restart-*.log，勿直接上传含路径或凭据的原文件。')
    return lines.join('\n')
  }

  // 2026-12-11：只读诊断摘要，供「复制诊断」按钮用。信任级别与 /status 相同。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_DIAGNOSTICS,
    handler: (req, res) => {
      const send = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(body))
      }
      if (req.method !== 'GET') {
        res.writeHead(405, { allow: 'GET' })
        res.end()
        return
      }
      if (!trustedRequest(req)) {
        send(403, { ok: false, error: '诊断摘要只接受来自本机页面的请求' })
        return
      }
      try {
        const fence = platformAuth ? checkPlatform(req) : { available: false, error: null }
        send(200, { ok: true, text: diagnosticsText(fence) })
      } catch (error) { send(500, { ok: false, error: String(error?.code ?? error?.name ?? 'failed') }) }
    },
  }), 'dsh-desktop-restart: diagnostics route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_STATUS,
    handler: (req, res) => {
      const send = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(body))
      }
      if (req.method !== 'GET') {
        res.writeHead(405, { allow: 'GET' })
        res.end()
        return
      }
      // 状态里不再返回 pid 与可执行文件路径：客户端只需要知道「是不是桌面版」，
      // 而那些字段会把本机路径（含用户名）交给任何能访问到这个端口的人。
      if (!trustedRequest(req)) {
        send(403, { ok: false, error: '状态查询只接受来自本机页面的请求' })
        return
      }
      // DR-RESTART-PERF-20261122：重启后的首次客户端回执只问「本次 recoveryId 是什么」。
      // 走全量状态要过 guardSnapshot、restartState()（pending 时同步跑 CIM）和诊断列表，
      // 这些都是秒级；回执却只要一次读文件。这里用 ?recoveryOnly=1 提前短路，
      // 保持原 trustedRequest 校验不变；不匹配时返回 null 而不给任何 pending 摘要。
      const paramsEarly = new URL(req.url, 'http://localhost').searchParams
      if (paramsEarly.get('recoveryOnly') === '1') {
        const op = restartMark === null ? null : readEffectiveOp(restartMark.restartId, profileId)
        const eligible = isRecoveryEligible(op, profileId, process.pid)
        send(200, { ok: true, recoveryId: eligible ? restartMark.restartId : null })
        return
      }
      const guard = guardSnapshot(ctx, profileDir)
      // 只诊断、不拦：状态路由必须能在鉴权失败时也把原因说出来，所以真正的门
      // 在下面两条写路由上；这里只报「本次请求的鉴权判定是什么」，好让界面能
      // 解释为什么按钮不能用，而不是让人对着一个 401 猜。
      const fence = platformAuth ? checkPlatform(req) : { available: false, verdict: null, error: null }
      const restartOp = restartState()
      const request = requestSnapshot(restartOp)
      // 2026-11-27：历史摘要 + 明细一次算好（宿主 60 秒缓存），面板与设置页共用。
      const settings = readSettings(settingsFile)
      const storedEntries = persistedEntriesOf(settings)
      const schedule = scheduleConfigOf(settings)
      const clock = scheduleClockContext(schedule)
      const upcoming = !enabled || scheduleUnavailable ? []
        : restartRequest?.state === 'waiting' && restartRequest.scheduled ? [scheduleNextView(restartRequest.scheduled, schedule)]
          : hasActiveRequest() ? [] : nextScheduleList(schedule, clock).map(item => scheduleNextView(item, schedule))
      if (upcoming.length > 0) rememberOfferedOccurrences(upcoming)
      const historyNow = restartHistoryCached(STATE_DIR, HISTORY_LIMIT, profileId)
      let notifications
      const noticeError = notices.ensure(restartOp)
      // 一次已确认成功的重启，就是此前「结果未知」的答案：把更早的未读诊断结案，
      // 免得重启明明成功、面板上还挂着上一次的「请手动核对」（2026-11-03 用户复现）。
      // 只写已读标记、不删记录；真正的失败诊断（更晚、没被回答的）仍然保持未读。
      // 界线用终态投影里冻结的 startedAt（写回执那一刻算好的），不随状态轮询漂移。
      if (restartOp !== null && restartOp.result === 'ok' && typeof restartOp.startedAt === 'string') {
        try { notices.supersede(restartOp.startedAt, restartOp.id) } catch { /* 结案失败不该拖累状态返回 */ }
        // 2026-11-10：同一次重启先被判「结果未确认」、后来又被证明成功时，
        // 那条诊断已经被这次 ok 回答了 —— 直接结案，别让面板挂着一条假红字。
        try { notices.markRead(`notice-${profileId}-${restartOp.id}-unknown`) } catch { /* 没有该诊断就算了 */ }
      }
      try { notifications = { items: notices.list(), error: noticeError } }
      catch { notifications = { items: [], error: { code: 'notice-read-failed' } } }
      send(200, {
        // 自己的版本号（C 项）：排查「装的哪一版」一眼可见，不必翻 node_modules。
        version: PLUGIN_VERSION,
        menuTraceEnabled,
        serverNow: Date.now(),
        requestExpiry: true,
        recoveryId: restartMark !== null && isRecoveryEligible(readEffectiveOp(restartMark.restartId, profileId), profileId, process.pid)
          ? restartMark.restartId : null,
        desktop: target !== null,
        enabled: enabled && (!platformAuth || (fence.available && fence.error === null)),
        platformAuth: { enforced: platformAuth, available: fence.available, verdict: fence.verdict, error: fence.error },
        // 挂起的「等空闲再重启」：界面据此显示/取消。只给时间与节奏，不给内部句柄。
        waiting: preparing() ? { since: new Date(restartRequest.since).toISOString(), pollMs: WAIT_POLL_MS, maxMs: WAIT_MAX_MS } : null,
        restartRequest: request,
        notifications,
        settingsMigrationError,
        settingsMigrated,
        countdownSeconds: countdownSeconds(settings),
        warnExpireSeconds: warnExpireSeconds(settings),
        authCookie: authCookieHealth(settings),
        // 本次启动是否由一次重启而来（2026-10-21）：界面据此显示回执。
        // 重启凭据里的 sessions 只给**个数**，不把重启时记录的会话 id 原样交给界面。
        // （2026-12-18 晚：guard.details.sessions 与会话回执里的 interrupted.sessions 是另一回事 ——
        //  那是界面上本来就列着的会话 id，只为让名字可点击跳转。）
        // 本次重启的操作状态（DR-OPT-02 第 1 项）：阶段、结果、原因码、阶段耗时。
        // 202 只表示「已接受排程」；后续成功/失败/未知都由这里如实给出。
        restartOp,
        restartBusy: restartOp?.busy === true,
        // 2026-11-27：最近几次的耗时摘要 + 明细（带缓存，不每次读文件）。
        // 明细一起带是为了面板：面板只允许一条 5 秒轮询，不能再单发 /api/history。
        historyCount: historyNow.count,
        historyStats: historyNow.stats,
        historyItems: historyNow.items,
        // 2026-11-27：定时配置（界面读它回填输入框）。
        schedule,
        scheduleUnavailable,
        scheduleRollbackFailed,
        scheduleNext: upcoming[0] ?? null,
        scheduleNextAll: upcoming,
        schedulePostponed: clock.postpone === null ? null : {
          kind: clock.postpone.kind,
          until: new Date(clock.postpone.untilMs).toISOString(),
        },
        // 2026-12-11：最近一次「错过的定时」（到点时应用没开 / 窗口过了）。
        // 面板据此说明「上次定时为什么没执行」，不再静默。
        // 2026-12-11：最近一次真正执行的定点（计划时刻 vs 实际时刻）。
        scheduleLastFire: schedState.lastFire === null ? null : {
          key: schedState.lastFire.key,
          kind: schedState.lastFire.kind,
          plannedAt: new Date(schedState.lastFire.plannedAt).toISOString(),
          actualAt: new Date(schedState.lastFire.actualAt).toISOString(),
          driftMs: schedState.lastFire.driftMs,
        },
        scheduleMissed: (() => {
          const last = schedState.missed.length > 0 ? schedState.missed[schedState.missed.length - 1] : null
          if (last === null) return null
          return {
            key: last.key,
            kind: last.kind,
            reason: last.reason,
            at: new Date(last.plannedAt).toISOString(),
          }
        })(),
        lastRestart: restartMark === null
          ? null
          : { at: restartMark.requestedAt, requestedAt: restartMark.requestedAt, hostReadyAt: restartMark.hostReadyAt, downtimeMs: restartMark.downtimeMs },
        // 让两个入口在按之前就能提示「现在有多少活在跑」。reasons 仍是宿主拼好的
        // 中文整句（斜杠命令直接用）；tasks / installs 是**结构化计数**（2026-10-20
        // E 项）—— 客户端拿它按界面语言自己组句，英文界面不再夹中文。
        guard: {
          active: guard.active,
          reasons: guard.reasons,
          blocked: guard.installs.running === true,
          tasks: {
            known: guard.tasks.known,
            active: guard.tasks.active,
            turns: guard.tasks.turns,
            queued: guard.tasks.queued,
            jobs: guard.tasks.jobs,
          },
          // 2026-12-18：在跑的是谁（会话标题 / 后台任务名），用来让面板说清「打断的是什么」。
          // 2026-12-18 晚：sessions 另带会话 id（与官方工作区列表同一个 id），面板上点名字可以直接跳回该会话。
          details: {
            turns: Array.isArray(guard.tasks.runningNames) ? guard.tasks.runningNames.slice(0, 5) : [],
            jobs: Array.isArray(guard.tasks.jobNames) ? guard.tasks.jobNames.slice(0, 5) : [],
            sessions: Array.isArray(guard.tasks.runningSessions)
              ? guard.tasks.runningSessions.filter((item) => item.id !== '' && item.title !== '').slice(0, 5).map((item) => ({ id: item.id, title: item.title.slice(0, 120) }))
              : [],
          },
          installs: { active: guard.installs.active, running: guard.installs.running },
        },
        // 每个入口的**默认**开关（config 里配的）；客户端那份还会被它自己的设置页覆盖。
        entries: readEntries(config, storedEntries ?? {}),
        // 2026-11-15 B1：entriesStored 只在 settings.entries 是**非空对象**时为 true
        // （null/{} 都算未迁移）；hideContactStored 区分「未存」与「明确 false」。
        // 客户端据此区分宿主权威（覆盖缓存）与待导入（读旧缓存）。
        entriesStored: storedEntries !== null,
        // 2026-11-15 发版后审查 3a：宿主已存键列表 —— 部分迁移（宿主已有 panel，
        // footer/反馈还没迁）时 entriesStored 已是 true，客户端据此只申请导入
        // 「宿主尚未保存」的键，不能因一项已存就阻断其余迁移。
        entriesSavedKeys: Object.keys(storedEntries ?? {}),
        hideContact: settings.hideContact === true,
        hideContactStored: typeof settings.hideContact === 'boolean',
        // 2026-12-19：隐藏右下角的「NodeJS 诊断」悬浮按钮（隐藏脚本照 hideContact 的做法，设置存这里）。
        hideNodeInspector: settings.hideNodeInspector === true,
        hideNodeInspectorStored: typeof settings.hideNodeInspector === 'boolean',
        // 孤儿快照预览：开关状态 + 本次进程里最后一次扫描的结果（没有就是 null）。
        // 2026-11-14：sweepDelete 也必须从这里出去 —— 界面每次加载读的是 status，
        // 只在设置路由给的话，开关在重载后会显示回「关」，与存储值不符。
        sweep: {
          running: sweeping !== null, enabled: sweepEnabled(settings), last: sweepLast, minAgeHours: MIN_ORPHAN_AGE_MS / 3_600_000 },
        sweepDelete: sweepDeleteEnabled(settings),
      })
    },
  }), 'dsh-desktop-restart: status route')

  function admitSettingsWrite(req, send) {
    if (!trustedRequest(req)) {
      send(403, { ok: false, error: '设置只接受来自本机页面的请求' })
      return false
    }
    const fence = platformAuth ? checkPlatform(req) : { available: false, verdict: null, error: null }
    if (fence.verdict !== null) {
      send(fence.verdict, { ok: false, error: describeFenceRefusal(fence, '设置') })
      return false
    }
    if (platformAuth && (!fence.available || fence.error !== null)) {
      send(503, { ok: false, error: !fence.available ? '本组合缺少平台鉴权服务，重启及设置写入已禁用' : '平台浏览器鉴权暂时不可用，设置未保存' })
      return false
    }
    if (settingsMigrationError !== null) {
      send(503, { ok: false, error: 'profile 设置迁移失败：' + settingsMigrationError })
      return false
    }
    return true
  }

  // 用查询参数而不是请求体：与重启路由同一个理由 —— 桌面壳转发页面 fetch 时
  // 只保证 URL 与头部到达，少一种失败形态。
  //   POST /api/prefs?enabled=1|0              自动预览开关（=1 时顺手立刻扫描）
  //   POST /api/prefs?run=1                    不改开关，只立刻预览候选
  // `/api/sweep` 是同一个处理器的旧路径，留给已经装在用户机器上的老客户端。
  const settingsHandler = async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' })
      res.end()
      return
    }
    if (!admitSettingsWrite(req, send)) return
    let params
    try {
      params = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams
    } catch {
      send(400, { ok: false, error: '请求地址无法解析' })
      return
    }
    // Temporary diagnostic receiver; uses the same authenticated prefs fence.
    if (params.has('menuTrace')) {
      if (!menuTraceEnabled) { send(404, {ok:false}); return }
      const raw = params.get('menuTrace')
      if (raw.length > 2500) { send(413, {ok:false}); return }
      try {
        const input = JSON.parse(raw)
        if (!/^\d+-\d+$/u.test(input.id) || !Array.isArray(input.events) || input.events.length > 8) { send(400, {ok:false}); return }
        const token = value => typeof value === 'string' && /^[a-z0-9-]{1,64}$/u.test(value) ? value : null
        const events = input.events.map(event => ({at:Number(event.at),type:token(event.type),outcome:token(event.outcome),
          expanded:event.expanded === 'true' ? 'true' : event.expanded === 'false' ? 'false' : null,
          connected:event.connected === true,menus:Math.min(100,Math.max(0,Number(event.menus)||0)),
          menuitem:event.menuitem === true,viewport:event.viewport === true,
          bodyDeliveries:Math.min(10000,Math.max(0,Number(event.bodyDeliveries)||0)),
          bodyRecords:Math.min(10000,Math.max(0,Number(event.bodyRecords)||0)),
          injected:event.injected === true,first:event.first === true,
          visibility:event.visibility === 'visible' ? 'visible' : event.visibility === 'hidden' ? 'hidden' : null}))
        const saved = existsSync(menuTracePath) ? JSON.parse(readFileSync(menuTracePath,'utf8')) : {schema:1,sessions:[]}
        if (!Array.isArray(saved.sessions)) { send(500,{ok:false}); return }
        let session = saved.sessions.find(item => item.id === input.id)
        if (!session) { session={id:input.id,startedAt:new Date(Number(input.startedAt)).toISOString(),events:[]};saved.sessions.push(session) }
        session.endReason=token(input.endReason)
        session.events.push(...events)
        session.events=session.events.slice(0,80)
        saved.sessions=saved.sessions.slice(-50)
        mkdirSync(STATE_DIR,{recursive:true})
        const written=writeJsonAtomic(menuTracePath,saved)
        send(written?200:500,{ok:written})
      } catch (error) { console.error('menu trace record failed:',error.code ?? error.name);send(500,{ok:false}) }
      return
    }
    // 2026-12-08：设置页那颗「打开重启面板」按钮的分支诊断。
    //
    // 客户端拿不到 `layout` 服务时无法跳转，而「点击毫无反应」在界面上无从判断
    // 到底走了哪条分支。这里让客户端把结论写进来，排查时有据可查，不用猜。
    // 只记抽象结论（有没有服务、类型对不对、有没有抛错），不记路径与个人数据。
    if (params.has('panelProbe')) {
      try {
        const detail = String(params.get('panelProbe') ?? '').slice(0, 200).replace(/[\r\n\t]/gu, ' ')
        mkdirSync(STATE_DIR, { recursive: true })
        appendCappedLog(join(STATE_DIR, 'panel-probe.log'), `${new Date().toISOString()} ${detail}\n`)
        send(200, { ok: true })
      } catch (error) { send(500, { ok: false, error: String(error?.code ?? error?.name ?? 'write-failed') }) }
      return
    }
    // 2026-12-11：界面挂载耗时取证。回执偶尔会拖到 50 秒以上（页面恢复大会话时），
    // 光看 hostReadyAt→clientReadyAt 分不清「页面加载慢」还是「插件挂载慢」。
    // 这里让客户端把 performance 的几个节点报上来，只写一行日志，不参与任何判定。
    if (params.has('clientTiming')) {
      try {
        const id = String(params.get('clientTiming') ?? '').slice(0, 64)
        const num = (key) => {
          const value = Number(params.get(key))
          return Number.isFinite(value) && value >= 0 ? Math.round(value) : null
        }
        const matched = restartMark !== null && id === restartMark.restartId
        const line = `${new Date().toISOString()} restart=${id} matched=${matched ? '1' : '0'}`
          + ` pageMs=${num('pageMs')} domMs=${num('domMs')} loadMs=${num('loadMs')} ackMs=${num('ackMs')}`
          + ` ready=${String(params.get('ready') ?? '').slice(0, 16).replace(/[\r\n\t]/gu, ' ')}\n`
        mkdirSync(STATE_DIR, { recursive: true })
        appendCappedLog(join(STATE_DIR, 'client-timing.log'), line)
        send(200, { ok: true })
      } catch (error) { send(500, { ok: false, error: String(error?.code ?? error?.name ?? 'write-failed') }) }
      return
    }
    if (params.has('clientReady')) {
      const id = params.get('clientReady')
      if (restartMark === null || id !== restartMark.restartId) {
        send(409, {ok:false,error:'本次客户端恢复凭据不匹配'})
        return
      }
      const op = readEffectiveOp(id, profileId)
      if (op === null || (op.profileId !== undefined && op.profileId !== profileId) || op.readyHostPid !== process.pid) {
        send(409, {ok:false,error:'本次宿主恢复尚未确认'})
        return
      }
      const hostReadyMs = Date.parse(op.hostReadyAt ?? '')
      if (!Number.isFinite(hostReadyMs)) {
        send(409, {ok:false,error:'本次宿主恢复时间无效'})
        return
      }
      const opStartMs = Date.parse(op.startedAt ?? '')
      if (Number.isFinite(opStartMs) && hostReadyMs < opStartMs) {
        send(409, {ok:false,error:'本次宿主恢复时间早于操作开始时刻'})
        return
      }
      // 失败记录绝不被迟到回执改写成功（也不写伪造升级）。
      if (op.result === 'failed' || op.relaunchAlive === false) {
        send(200, { ok: true, upgraded: false })
        return
      }
      const queryMsRaw = Number(params.get('queryMs'))
      const queryMs = Number.isFinite(queryMsRaw) && queryMsRaw >= 0 ? Math.round(queryMsRaw) : null
      const extra = op.clientReadyQueryMs === undefined && queryMs !== null ? { clientReadyQueryMs: queryMs } : {}
      const firstReceipt = !(typeof op.clientReadyAt === 'string' && op.clientReadyAt !== '')
      const clientReadyAt = firstReceipt
        ? new Date(Math.max(Date.now(), hostReadyMs)).toISOString()
        : op.clientReadyAt
      const liveHostPort = Number.isInteger(ctx.webServer?.port) && ctx.webServer.port > 0 ? ctx.webServer.port : null
      const currentAck = readAck(id, profileId)
      const resolvedPort = Number.isInteger(op.readyHostPort) && op.readyHostPort > 0
        ? op.readyHostPort
        : liveHostPort
      const portMissingKey = currentAck === null || !Object.hasOwn(currentAck, 'readyHostPort')
      const portBackfilled = !(Number.isInteger(op.readyHostPort) && op.readyHostPort > 0) && resolvedPort !== null
      const needsWrite = firstReceipt || portBackfilled || portMissingKey || currentAck === null
      let saved = true
      if (needsWrite) {
        const writtenAck = writeAckAtomic(id, {
          id,
          profileId,
          ackProtocol: 2,
          readyHostPid: process.pid,
          hostReadyAt: op.hostReadyAt,
          clientReadyAt,
          readyHostPort: resolvedPort,
          ...extra,
        }, Number.isFinite(opStartMs) ? { minHostReadyAtMs: opStartMs } : {})
        saved = writtenAck !== null
      }
      if (saved) {
        const effective = readEffectiveOp(id, profileId)
        syncEffectiveOpState(id, effective)
      }
      send(saved ? 200 : 500, { ok: saved })
      return
    }
    if (params.get('cancelSweep') === '1') {
      const cancelled = sweeping !== null
      if (cancelled) { sweepControl.cancelled = true; await sweeping }
      send(200, {ok:true,cancelled,enabled:sweepEnabled(),last:sweepLast,countdownSeconds:countdownSeconds(),warnExpireSeconds:warnExpireSeconds()})
      return
    }
    if (params.get('clearReadNotices') === '1') {
      try {
        const removed = notices.clearRead()
        send(200, { ok: true, removed })
      } catch { send(500, { ok: false, error: '清空已读诊断失败' }) }
      return
    }
    if (params.has('readNotice')) {
      try {
        const read = notices.markRead(params.get('readNotice'))
        send(read ? 200 : 404, {ok:read, read})
      } catch { send(500, {ok:false, error:'诊断已读状态保存失败'}) }
      return
    }
    const wanted = params.get('enabled')
    const countdown = params.get('countdown')
    if (countdown !== null && (!/^\d+$/u.test(countdown) || Number(countdown) > 60)) {
      send(400, { ok: false, error: 'countdown 必须为 0–60 的整数秒', countdownSeconds: countdownSeconds() })
      return
    }
    const warnExpire = params.get('warnExpire')
    if (warnExpire !== null && (!/^\d+$/u.test(warnExpire) || Number(warnExpire) < 5 || Number(warnExpire) > 60)) {
      send(400, { ok: false, error: 'warnExpire 必须为 5–60 的整数秒', warnExpireSeconds: warnExpireSeconds() })
      return
    }
    // Only dismiss a completed, non-busy summary. Unknown identity is not proof of exit.
    if (params.get('clearOp') === '1') {
      const state = currentOp === null ? lastOp : restartState()
      // 2026-11-03 独立审查方案三：`record-missing` 给一个人工出口。
      // 记录都读不出来了，任何自动判定都缺依据；此时用户是唯一能核对现场的人。
      // 该路由与 /api/restart 同一信任级别（能调 clearOp 的进程本来就能重启），
      // 不新增攻击面。仍加一道闸：restart.lock 里若还有活着的持有者就拒绝。
      if (state?.reason === 'record-missing') {
        const lockPid = restartLockPid()
        if (lockPid !== null && probePid(lockPid) === 'present') {
          send(409, { ok: false, error: '重启锁仍被活动进程持有，无法清除', cleared: false, restartOp: state })
          return
        }
        const cleared = lastOp !== null || currentOp !== null
        lastOp = null
        currentOp = null
        opRegistry.delete(profileId)
        opMissingSince.clear()
        send(200, { ok: true, cleared })
        return
      }
      if (currentOp !== null || state?.busy === true) {
        send(409, {
          ok: false,
          error: state?.helperAlive === false && state.helperVerified === true
            ? '重启操作仍未到可清除状态'
            : '无法确认辅助进程已退出；请先手动核对或重启桌面应用',
          cleared: false,
          restartOp: state,
        })
        return
      }
      const cleared = lastOp !== null
      lastOp = null
      opMissingSince.clear()
      send(200, { ok: true, cleared })
      return
    }
    const patch = {}
    // 2026-11-15 B3：prefs 写入合同收紧 —— 一次请求只允许一种写法：
    //   ① entry-<key>=1|0（key 必须是已知 UI 入口且不是 command——command 由 config 控制）；
    //   ② hideContact=1|0 单独；
    //   ③ entriesImport=<URL 编码 JSON>（可带 hideContactImport=1|0）一次性迁移导入，
    //      只填宿主尚未保存的键，宿主已保存的值（含显式 false）优先 → 重复导入安全、
    //      失败可重试。未知入口/多键混合/坏 JSON 一律 400；写文件失败 500 且旧值保留。
    const entryWrites = ENTRY_KEYS.filter((key) => params.get('entry-' + key) !== null)
    // 未知 entry-* 键显式拒绝（发版前审查 B3：不认识就 400，不静默忽略）。
    // 3c：重复同键与未知键都在拒绝之列（URLSearchParams.get 会吞掉重复，先查 keys）。
    const rawEntryParams = [...params.keys()].filter((key) => key.startsWith('entry-'))
    const duplicateEntry = rawEntryParams.find((key, index) => rawEntryParams.indexOf(key) !== index)
    if (duplicateEntry !== undefined) { send(400, { ok: false, error: '重复的设置键：' + duplicateEntry }); return }
    const unknownEntry = rawEntryParams.find((key) => !ENTRY_KEYS.includes(key.slice(6)))
    if (unknownEntry !== undefined) { send(400, { ok: false, error: '未知入口：' + unknownEntry.slice(6) }); return }
    const importParam = params.get('entriesImport')
    const hideImportParam = params.get('hideContactImport')
    const hideParam = params.get('hideContact')
    const hideInspectorParam = params.get('hideNodeInspector')
    if (entryWrites.includes('command')) { send(400, { ok: false, error: 'command 入口由 config 控制，不接受写入' }); return }
    if (entryWrites.length > 1 || (entryWrites.length > 0 && (importParam !== null || hideImportParam !== null || hideParam !== null || hideInspectorParam !== null))) {
      send(400, { ok: false, error: '一次请求只允许写入一个设置键' })
      return
    }
    if (hideInspectorParam !== null && (hideParam !== null || importParam !== null || hideImportParam !== null)) {
      send(400, { ok: false, error: '一次请求只允许写入一个设置键' })
      return
    }
    if (entryWrites.length === 1) {
      const key = entryWrites[0]
      const value = params.get('entry-' + key)
      if (value !== '0' && value !== '1') { send(400, { ok: false, error: 'entry preference must be 0 or 1' }); return }
      const saved = writeSettingsChecked(current => ({
        entries: { ...persistedEntriesOf(current), [key]: value === '1' },
      }), settingsFile)
      if (!saved.ok) { send(500, { ok: false, error: '设置写入失败' }); return }
      send(200, { ok: true, entries: readEntries(config, saved.value.entries), entriesStored: true, sweepDelete: sweepDeleteEnabled() })
      return
    }
    if (importParam !== null || hideImportParam !== null) {
      let imported = null
      if (importParam !== null) {
        try { imported = JSON.parse(importParam) } catch { send(400, { ok: false, error: 'entriesImport 必须是合法 JSON' }); return }
        if (imported === null || typeof imported !== 'object' || Array.isArray(imported)) { send(400, { ok: false, error: 'entriesImport 必须是对象' }); return }
        for (const key of Object.keys(imported)) {
          if (!ENTRY_KEYS.includes(key) || key === 'command') { send(400, { ok: false, error: 'entriesImport 含未知入口：' + key }); return }
          if (typeof imported[key] !== 'boolean') { send(400, { ok: false, error: 'entriesImport 的值必须是布尔：' + key }); return }
        }
      }
      if (hideImportParam !== null && hideImportParam !== '0' && hideImportParam !== '1') {
        send(400, { ok: false, error: 'hideContactImport must be 0 or 1' })
        return
      }
      const saved = writeSettingsChecked(current => {
        const importPatch = { entries: { ...imported, ...persistedEntriesOf(current) } }
        if (hideImportParam !== null && typeof current.hideContact !== 'boolean') importPatch.hideContact = hideImportParam === '1'
        return importPatch
      }, settingsFile)
      if (!saved.ok) { send(500, { ok: false, error: '设置写入失败' }); return }
      send(200, {
        ok: true,
        entries: readEntries(config, saved.value.entries),
        entriesStored: persistedEntriesOf(saved.value) !== null,
        hideContact: saved.value.hideContact === true,
        hideContactStored: typeof saved.value.hideContact === 'boolean',
        sweepDelete: sweepDeleteEnabled(),
      })
      return
    }
    // 2026-11-14 ADR：隐藏意见反馈开关同批迁移（settings.hideContact，强杀不丢）。
    const hideContactParam = params.get('hideContact')
    if (hideContactParam !== null) {
      if (hideContactParam !== '0' && hideContactParam !== '1') { send(400, { ok: false, error: 'hideContact preference must be 0 or 1' }); return }
      const savedHide = writeSettingsChecked({ hideContact: hideContactParam === '1' }, settingsFile)
      if (!savedHide.ok) { send(500, { ok: false, error: '设置写入失败' }); return }
      send(200, { ok: true, hideContact: savedHide.value.hideContact === true, hideContactStored: typeof savedHide.value.hideContact === 'boolean' })
      return
    }
    // 2026-12-19：隐藏右下角的「NodeJS 诊断」悬浮按钮（界面侧照 hideContact 的 DOM 隐藏）。
    if (hideInspectorParam !== null) {
      if (hideInspectorParam !== '0' && hideInspectorParam !== '1') { send(400, { ok: false, error: 'hideNodeInspector preference must be 0 or 1' }); return }
      const savedInspector = writeSettingsChecked({ hideNodeInspector: hideInspectorParam === '1' }, settingsFile)
      if (!savedInspector.ok) { send(500, { ok: false, error: '设置写入失败' }); return }
      send(200, { ok: true, hideNodeInspector: savedInspector.value.hideNodeInspector === true, hideNodeInspectorStored: typeof savedInspector.value.hideNodeInspector === 'boolean' })
      return
    }
    for (const key of ['authCookieBackup', 'authCookieWarn', 'authCookiePrune']) {
      const value = params.get(key)
      if (value !== null && value !== '0' && value !== '1') { send(400, {ok:false,error:'Cookie preference must be 0 or 1'}); return }
      if (value !== null) patch[key] = value === '1'
    }
    if (params.get('checkAuthCookie') === '1') patch.authCookieCheckAt = new Date().toISOString()
    if (countdown !== null) patch.countdown = Number(countdown)
    if (warnExpire !== null) patch.warnExpire = Number(warnExpire)
    // 2026-11-27：定时重启 / 定时关闭。0 小时或空字符串都表示「关闭」。
    const schedHours = params.get('schedRestartHours')
    if (schedHours !== null) {
      if (!/^\d+$/u.test(schedHours) || Number(schedHours) > 72) {
        send(400, { ok: false, error: 'schedRestartHours 必须为 0–72 的整数小时' })
        return
      }
      patch.schedRestartHours = Number(schedHours)
    }
    for (const key of ['schedHoursOn', 'schedRestartAtOn', 'schedShutdownAtOn']) {
      const value = params.get(key)
      if (value === null) continue
      if (value !== '0' && value !== '1') { send(400, { ok: false, error: key + ' must be 0 or 1' }); return }
      patch[key] = value === '1'
    }
    const schedBadge = params.get('schedBadge')
    if (schedBadge !== null) {
      if (schedBadge !== '0' && schedBadge !== '1') { send(400, { ok: false, error: 'schedBadge must be 0 or 1' }); return }
      patch.schedBadge = schedBadge === '1'
    }
    const schedWarn = params.get('schedWarn')
    if (schedWarn !== null) {
      if (schedWarn !== '0' && schedWarn !== '1') { send(400, { ok: false, error: 'schedWarn must be 0 or 1' }); return }
      patch.schedWarn = schedWarn === '1'
    }
    const schedForce = params.get('schedForce')
    if (schedForce !== null) {
      if (schedForce !== '0' && schedForce !== '1') { send(400, { ok: false, error: 'schedForce must be 0 or 1' }); return }
      patch.schedForce = schedForce === '1'
    }
    for (const key of ['schedRestartAt', 'schedShutdownAt']) {
      const value = params.get(key)
      if (value === null) continue
      if (value !== '' && !/^([01]\d|2[0-3]):[0-5]\d$/u.test(value)) {
        send(400, { ok: false, error: key + ' 必须是 HH:MM 或空字符串' })
        return
      }
      patch[key] = value
    }
    if (wanted === '0' || wanted === '1') patch.sweep = wanted === '1'
    const wantedDelete = params.get('sweepDelete')
    if (wantedDelete !== null) {
      if (wantedDelete !== '0' && wantedDelete !== '1') { send(400, { ok: false, error: 'sweepDelete must be 0 or 1' }); return }
      patch.sweepDelete = wantedDelete === '1'
    }
    if (Object.keys(patch).length > 0) {
      let prevDelete = null
      const saved = writeSettingsChecked((current) => {
        if (patch.sweepDelete !== undefined) prevDelete = sweepDeleteEnabled(current)
        return schedulePatch(current, patch)
      }, settingsFile)
      if (!saved.ok) {
        send(500, { ok: false, error: '设置写入失败', enabled: sweepEnabled() })
        return
      }
      const nextDelete = sweepDeleteEnabled(saved.value)
      if (patch.sweepDelete !== undefined && (nextDelete !== prevDelete || nextDelete === false)) {
        if (nextDelete !== prevDelete) sweepDeleteEpoch += 1
        sweepActiveBatch = null
        if (sweepLast !== null && sweepLast.previewId != null) sweepLast = { ...sweepLast, previewId: null }
        if (!nextDelete && sweepingKind === 'delete' && sweepControl !== null) {
          sweepControl.cancelled = true
        }
      }
      if (scheduleRollbackFailed) saveSchedState()
      reconcilePendingSchedule(scheduleConfigOf(saved.value))
    }
    const wantsDelete = params.get('delete') === '1'
    const shouldRun = params.get('run') === '1' || wanted === '1' || wantsDelete
    // 2026-11-13：删除候选项是独立、默认关闭的能力。没开开关时明确拒绝，
    // 而不是静默退化成「只预览」—— 静默会让人以为删了。
    if (wantsDelete && !sweepDeleteEnabled()) {
      sweepActiveBatch = null
      send(403, { ok: false, error: '删除候选项未在设置里开启', enabled: sweepEnabled(), sweepDelete: false })
      return
    }
    const runResult = shouldRun
      ? await runSweep({ manual: true, deleteCandidates: wantsDelete, previewId: params.get('previewId') })
      : sweepLast
    if (runResult?.conflict === true) {
      send(runResult.status ?? 409, {
        ok: false,
        error: runResult.error,
        reason: runResult.reason,
        enabled: sweepEnabled(),
        sweepDelete: sweepDeleteEnabled(),
        last: runResult.last ?? sweepLast,
      })
      return
    }
    const last = runResult
    // 2026-11-29 通读自查：定时那几行的 save 读的是**这个响应**里的 schedule，而这里一直没给 ——
    // 于是每次保存成功后界面反而报「宿主太旧」并把整块定时设置变灰（宿主其实写成功了）。
    // schedule 只在 /status 里有；保存后客户端不想再等一轮 5 秒轮询，这里一起带出去。
    send(200, { ok: true, authCookie: authCookieHealth(), enabled: sweepEnabled(), sweepDelete: sweepDeleteEnabled(), last, countdownSeconds: countdownSeconds(), warnExpireSeconds: warnExpireSeconds(), schedule: scheduleConfigOf(readSettings(settingsFile)) })
  }
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_SWEEP,
    handler: settingsHandler,
  }), 'dsh-desktop-restart: sweep route')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_PREFS,
    handler: settingsHandler,
  }), 'dsh-desktop-restart: prefs route')

  /**
   * 定时的一次性操作（2026-12-02）：
   * - `action=postpone&minutes=30`：把**这一次**往后推 N 分钟，定时规则原样保留；
   * - `action=skip`：跳过**这一次**，定时规则原样保留（明天照常）。
   *
   * 两者都不改用户的设置值 —— 想彻底关掉是设置页的开关。
   */
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_SCHEDULE,
    handler: (req, res) => {
      const send = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(body))
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      if (!admitSettingsWrite(req, send)) return
      if (!enabled || scheduleUnavailable) {
        send(503, { ok: false, error: '自动定时已暂停，未修改计划' })
        return
      }
      const url = new URL(req.url, 'http://127.0.0.1')
      const action = url.searchParams.get('action')
      if (action !== 'postpone' && action !== 'skip') {
        send(400, { ok: false, error: 'action must be postpone or skip' })
        return
      }
      const settings = readScheduleSettings()
      if (settings === null) {
        send(503, { ok: false, error: '无法核对当前定时，未修改计划' })
        return
      }
      const config = scheduleConfigOf(settings)
      const next = nextScheduleOf(config, scheduleClockContext(config))
      const occurrence = url.searchParams.get('occurrence')
      if (!hasActiveRequest() && !next && action === 'skip' && occurrence && offeredOccurrences.includes(occurrence)) {
        send(200, { ok: true, alreadyEnded: true })
        return
      }
      if (hasActiveRequest() || next === null || occurrence !== occurrenceOf(next, config)) {
        send(409, { ok: false, error: '这次定时已变化或结束，请刷新后再试' })
        return
      }
      const fired = new Set(schedState.fired)
      if (next.source === 'daily') fired.add(localDateOf(next.at) + ' ' + config[next.key])
      const changes = { fired, postpone: null, pendingWait: null }
      if (action === 'postpone') {
        const raw = Number(url.searchParams.get('minutes'))
        const minutes = Number.isFinite(raw) && raw >= 5 && raw <= 240 ? Math.round(raw) : SCHED_POSTPONE_MINUTES
        changes.postpone = { key: next.key, kind: next.kind, rule: scheduleRule(config, next.key), untilMs: Math.max(Date.now(), next.at) + minutes * 60_000 }
        if (!saveSchedState(changes)) {
          send(500, { ok: false, error: '推迟未保存，原定时仍然有效' })
          return
        }
        schedLog('scheduled ' + next.kind + ' postponed by ' + String(minutes) + ' minutes')
        send(200, { ok: true, postponedUntil: new Date(changes.postpone.untilMs).toISOString(), minutes })
        return
      }
      if (next.key === 'hours') changes.intervalAfter = { rule: scheduleRule(config, 'hours'), at: Math.max(Date.now(), next.at) + config.restartHours * 3_600_000 }
      if (!saveSchedState(changes)) {
        send(500, { ok: false, error: '取消未保存，原定时仍然有效' })
        return
      }
      schedLog('scheduled ' + next.kind + ' skipped for this occurrence')
      send(200, { ok: true, skipped: true })
    },
  }), 'dsh-desktop-restart: schedule route')

  // 2026-11-27：重启历史。只读、只认本机页面，和 /status 同一道 trustedRequest。
  // 单次读 op 文件（上限 STATE_KEEP 组），不参与 5 秒轮询。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_HISTORY,
    handler: (req, res) => {
      const send = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(body))
      }
      if (req.method !== 'GET') {
        res.writeHead(405, { allow: 'GET' })
        res.end()
        return
      }
      if (!trustedRequest(req)) {
        send(403, { ok: false, error: '历史只接受来自本机页面的请求' })
        return
      }
      let limit = 10
      try {
        const asked = Number(new URL(req.url, 'http://localhost').searchParams.get('n'))
        if (Number.isInteger(asked) && asked > 0 && asked <= 50) limit = asked
      } catch { /* 查询串坏了就用默认值 */ }
      try {
        const history = restartHistory(STATE_DIR, limit, profileId)
        send(200, { ok: true, ...history })
      } catch {
        send(500, { ok: false, error: 'history-unavailable' })
      }
    },
  }), 'dsh-desktop-restart: history route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_RESTART,
    handler: async (req, res) => {
      const send = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(body))
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      if (!trustedRequest(req)) {
        send(403, { ok: false, error: '重启只接受来自本机页面的请求' })
        return
      }
      // 写路由走完整的平台门（栅栏 + 浏览器鉴权）。这是本插件最敏感的一条：
      // 过了它就能结束整个应用，所以「不带 cookie 的本机进程」也必须被挡下。
      const fence = platformAuth ? checkPlatform(req) : { available: false, verdict: null, error: null }
      if (fence.verdict !== null) {
        send(fence.verdict, { ok: false, error: describeFenceRefusal(fence, '重启') })
        return
      }
      if (platformAuth && (!fence.available || fence.error !== null)) {
        send(503, { ok: false, error: !fence.available ? '本组合缺少平台鉴权服务，重启功能已禁用' : '平台浏览器鉴权暂时不可用，重启请求未执行' })
        return
      }
      let params
      try { params = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams }
      catch { send(400, { ok: false, error: '请求地址无法解析' }); return }
      const expiry = params.get('expiresAt')
      if (expiry !== null && (!/^\d{1,16}$/u.test(expiry) || !Number.isSafeInteger(Number(expiry)))) {
        send(400, {ok:false,error:'expiresAt 必须为毫秒时间戳'})
        return
      }
      if (expiry !== null && Date.now() >= Number(expiry)) {
        send(408, {ok:false,error:'提交已过有效期，没有接受本次重启请求。'})
        return
      }
      // Expired cancellation requests must not cancel a newer waiting request.
      if (cancelWaitRequested(req.url)) {
        const result = cancelRequest(params.has('request') ? params.get('request') : undefined)
        send(result.status, result.body)
        return
      }
      const { status, body } = await scheduleOnce({ expiresAt:expiry === null ? undefined : Number(expiry), force: forceRequested(req.url), wait: shouldWaitForIdle(req.url), turnOnly: turnWaitRequested(req.url), choice: params.has('choice') ? params.get('choice') : undefined, ask: params.has('ask') ? params.get('ask') : undefined, request: params.has('request') ? params.get('request') : undefined })
      send(status, body)
    },
  }), 'dsh-desktop-restart: restart route')

  // 斜杠命令：在输入框里打 /restart-desktop 就能重启，不必翻到设置页。
  // commands 是可选的 —— 没有它时插件照常提供上面两条路由；config.command === false 时整个不注册。
  if (readEntries(config).command) ctx.inject(['commands'], (commandCtx) => {
    commandCtx.effect(() => commandCtx.commands.register({
      name: 'restart-desktop',
      description: '重启整个 DeepSeek Harness 桌面应用',
      handler: async (invocation) => {
        // 正常提交先等待已核实空闲；`/restart-desktop --force` 是显式的
        // 「我看过了，立即执行」（force+now 两个标志都置位才跳过等待与倒计时，
        // 与界面上「仍要重启 / 立即重启」按钮同一条路）；`--wait` 则是
        // 「等它们跑完再重启」。rawInput 取不到（不同版本形状不同）就退化成
        // 必须用按钮确认，不会误动手。
        const rawInput = typeof invocation?.rawInput === 'string' ? invocation.rawInput : ''
        const trimmed = rawInput.trim()
        const force = /(?:^|\s)--force(?:\s|$)/u.test(trimmed)
        const wait = !force && !/(?:^|\s)--now(?:\s|$)/u.test(trimmed)
        const { status, body } = await scheduleOnce({ force, wait })
        if (body.ok === true) {
          return {
            kind: 'success',
            text: body.waiting === true
              ? '已安排：等任务跑完后自动重启。重复请求不会延长等待期限；可在重启面板取消等待。'
              : '已排程重启：窗口会关闭，随后自动打开。',
          }
        }
        const hint = body.guard === undefined
          ? ''
          : (body.blocked === true
              ? '。等安装或更新结束后再提交重启请求。'
              : '。确认要继续就再执行一次：/restart-desktop --force；也可以 --wait 等它们跑完再重启。')
        return { kind: 'error', text: String(body.error ?? `重启被拒绝（HTTP ${String(status)}）`) + hint }
      },
    }), 'dsh-desktop-restart: /restart-desktop command')
  })

  // 宿主半卸载时撤掉挂起的等待，别留下一个还会触发重启的定时器。
  ctx.effect(() => () => {
    disposed = true
    if (schedTimer !== undefined) globalThis.clearInterval(schedTimer)
    if (startupScan !== null) clearTimeout(startupScan)
    if (sweepControl !== null) sweepControl.cancelled = true
    sweepActiveBatch = null
    clearWaiting()
  })
  // 新宿主只在独立 ack-<id>.json 记录宿主与客户端回执，绝不与 helper 并发改写 op-<id>.json。
  if (restartMark !== null) {
    const op = readEffectiveOp(restartMark.restartId, profileId)
    const opStartMs = Date.parse(op?.startedAt ?? '')
    const markHostMs = Date.parse(restartMark.hostReadyAt ?? '')
    if (op !== null && (op.profileId === undefined || op.profileId === profileId)
      && (!Number.isInteger(op.readyHostPid) || op.readyHostPid === process.pid)
      && (!Number.isFinite(opStartMs) || (Number.isFinite(markHostMs) && markHostMs >= opStartMs))
      && op.result !== 'failed' && op.reason !== 'stopped-by-schedule' && op.relaunchAlive !== false
      && (op.result === 'pending' || op.result === 'ok' || (op.result === 'unknown' && op.reason === 'ready-unconfirmed'))) {
      const readyHostPort = Number.isInteger(ctx.webServer?.port) && ctx.webServer.port > 0 ? ctx.webServer.port : null
      writeAckAtomic(restartMark.restartId, {
        id: restartMark.restartId,
        profileId,
        ackProtocol: 2,
        hostReadyAt: restartMark.hostReadyAt,
        readyHostPid: process.pid,
        readyHostPort,
      }, Number.isFinite(opStartMs) ? { minHostReadyAtMs: opStartMs } : {})
    }
  }
}

/**
 * 给离线冒烟测试用的内部函数（不参与运行时行为）。
 * @internal
 */
export const __test = {
  acquireRestartLock, releaseRestartLock, RESTART_LOCK,
  // 2026-12-14：Cookie 路径选择抽成纯函数，Windows CI 上也能覆盖 macOS 分支。
  pickCookieDatabasePath, defaultCookieDatabasePath,
  // 2026-12-04 issue #5：陈旧锁判定（纯函数 + 三态探测），供回归直接喂参数。
  staleLockDecision, lockAgeMs, probeProcess, STALE_LOCK_AFTER_MS,
  // 2026-12-11：错误码 → 人话（用户可见文案不再直接露 EPERM/ESRCH）。
  describeProcess, describeFileError,
  readEntries,
  readSettings,
  writeSettings,
  taskSnapshot,
  runAlive,
  installInProgress,
  guardReasons,
  guardSnapshot,
  forceRequested,
  shouldWaitForIdle,
  cancelWaitRequested,
  turnWaitRequested,
  turnWaitPending,
  nextScheduleOf,
  nextScheduleList,
  platformUnsupported,
  waitingDecision,
  WAIT_MAX_MS,
  restartReceipt,
  profileIdentity,
  writeSettingsChecked,
  writeJsonAtomic,
  opFileOf,
  ackFileOf,
  readOp,
  readAck,
  readEffectiveOp,
  writeAckAtomic,
  patchOp,
  opSummary,
  interruptedSummaryOf,
  restartHistory,
  scheduleDecision,
  scheduleConfigOf,
  shutdownGate,
  scheduledRestartOptions,
  localTimeOf,
  localDateOf,
  restartHistoryCached,
  sweepSummaryOf,
  validProfileDir,
  pruneState,
  desktopTarget,
  trustedRequest,
  platformFence,
  describeFenceRefusal,
  createPlatformFence,
}
