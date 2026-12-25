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
import {
  SCHED_BREAKER_WINDOW_MS,
  SCHED_BREAKER_MAX,
  SCHED_DAILY_WINDOW_MS,
  SCHED_WARN_LEAD_MS,
  SCHED_POSTPONE_MINUTES,
  SCHED_TICK_MS,
  WAIT_MAX_MS,
  localDateOf,
  localTimeOf,
  scheduleConfigOf,
  schedulePatch,
  scheduleRule,
  intervalAt,
  nextScheduleList,
  nextScheduleOf,
  scheduleDecision,
  waitingDecision,
  turnWaitPending,
  scheduledRestartOptions,
  shutdownGate,
} from './host/schedule-core.js'
import {
  HANDOFF_DEADLINE_MS,
  STALE_LOCK_AFTER_MS,
  RECLAIM_DECISIONS,
  pickCookieDatabasePath,
  platformUnsupported,
  trustedRequest,
  createPlatformFence,
  platformFence,
  describeFenceRefusal,
  forceRequested,
  shouldWaitForIdle,
  cancelWaitRequested,
  turnWaitRequested,
  describeProcess,
  describeFileError,
  lockAgeMs,
  staleLockDecision,
} from './host/platform.js'
import {
  OP_SCHEMA,
  restartReceipt,
  writeJsonAtomic,
  nonNegativeIntOrNull,
  isRecoveryEligible,
  interruptedSummaryOf,
  opSummary,
  sweepSummaryOf,
  appendCappedLog,
} from './host/records.js'
import {
  ENTRY_KEYS,
  readEntries,
  persistedEntriesOf,
  readSettingsFromFile,
  writeSettingsCheckedToFile,
} from './host/settings.js'
import { createDiagnosticsService } from './host/diagnostics.js'
import { createSweepService } from './host/sweep-service.js'
import { createRestartService } from './host/restart-service.js'
import { createScheduleService } from './host/schedule-service.js'
import { createHostRoutes } from './host/routes.js'
import { createSettingsWriter } from './host/settings-write.js'
import { adoptLegacySettings, createExecutionService, recordStartupHostAck } from './host/execution-service.js'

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

/** 启动后多久再扫描快照候选。 */
const SWEEP_START_DELAY_MS = 10_000

/** 读插件自己的设置文件（默认当前 profile 的 SETTINGS_FILE）。 */
function readSettings(file = SETTINGS_FILE, strict = false) {
  return readSettingsFromFile(file, strict)
}

/** 合并写插件设置（默认当前 profile 的 SETTINGS_FILE）。 */
function writeSettingsChecked(patch, file = SETTINGS_FILE) {
  return writeSettingsCheckedToFile(patch, file)
}

function writeSettings(patch, file = SETTINGS_FILE) {
  return writeSettingsChecked(patch, file).value
}

/** helper 在动手前的等待时间，让 HTTP 响应先送达浏览器。 */
const HANDOFF_DELAY_MS = 1500

function profileIdentity(profileDir) {
  const identity = typeof profileDir === 'string' ? profileDir.replaceAll('\\', '/').toLowerCase() : ''
  return createHash('sha256').update(identity).digest('hex')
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
// ── 卡死状态的自动回收与陈旧锁（常量见 lib/host/platform.js）──────────────
const RECLAIM_AFTER_MS = 10 * 60_000
// Cover one 2s UI poll without reusing identity evidence past the handoff budget.
const HELPER_IDENTITY_CACHE_MS = 3000

/** 「等空闲再重启」的轮询间隔（WAIT_MAX_MS 见 lib/host/schedule-core.js）。 */
const WAIT_POLL_MS = 5_000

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
// ── 定时重启 / 定时关闭 / 等待判定纯函数已抽至 lib/host/schedule-core.js ──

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

// ── 请求信任栅栏与查询参数解析已抽至 lib/host/platform.js ─────────────────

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
/**
 * 读取是否忽略 origin === 'subagent' 的隐藏子代理（默认开）。
 * @param {object} [settings] - 设置对象；省略时读取默认 SETTINGS_FILE。
 * @returns {boolean} 是否忽略。
 */
function ignoreSubagentsOf(settings = readSettings(SETTINGS_FILE)) {
  return settings?.ignoreSubagents !== false
}

function taskSnapshot(ctx, options = {}) {
  const empty = { known: false, active: false, turns: 0, queued: 0, jobs: 0, sessions: 0, runningNames: [], jobNames: [], runningSessions: [] }
  try {
    const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
    const jobs = typeof ctx?.get === 'function' ? ctx.get('jobs') : undefined
    if (agents === undefined || jobs === undefined) return empty
    if (typeof agents?.list !== 'function' || typeof jobs?.list !== 'function') return empty
    const live = agents.list()
    if (!Array.isArray(live)) return empty
    // 2026-12-25：开启「忽略后台隐藏子代理」开关（默认开）时，排除 origin === 'subagent'
    // 的隐藏会话（例如 MemU 记忆插件每隔几分钟跑一次的 memu-maintenance-*），避免空闲时
    // 守卫误报。关闭开关时严格对齐 DSH hasDesktopActiveTasks，计入全部会话与子代理。
    const ignoreSubagents = options?.ignoreSubagents === true
    const isSubagent = (agent) => {
      try { return agent?.session?.header?.origin === 'subagent' } catch { return false }
    }
    const visibleAgents = ignoreSubagents ? live.filter((item) => !isSubagent(item)) : live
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
    for (const agent of visibleAgents) {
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
    for (const agent of [undefined, ...visibleAgents]) {
      const list = jobs.list(agent?.id)
      if (!Array.isArray(list)) return { known: false, active: turns > 0 || queued > 0 || running > 0, turns, queued, jobs: running, sessions: visibleAgents.length, runningNames, jobNames, runningSessions }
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
    return { known: true, active: turns > 0 || queued > 0 || running > 0, turns, queued, jobs: running, sessions: visibleAgents.length, runningNames, jobNames, runningSessions }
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
function guardSnapshot(ctx, dir, options = {}) {
  const tasks = taskSnapshot(ctx, options)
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
// ── OP_SCHEMA / OP_STAGES 已抽至 lib/host/records.js ──────────────────────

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
// ── interruptedSummaryOf / opSummary / sweepSummaryOf / appendCappedLog / describe* / staleLockDecision 已抽至 lib/host/ ──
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
  // ── §A 实例上下文、恢复标记与进程状态 ───────────────────────────────────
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
  const { settingsMigrated, settingsMigrationError } = adoptLegacySettings({
    stateDir: STATE_DIR,
    settingsFile,
    legacySettingsFile: LEGACY_SETTINGS_FILE,
    settingsMigrationMarker,
    existsSync,
    mkdirSync,
    readFileSync,
    writeFileSync,
  })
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
  const opState = {
    opRegistry,
    helperStateCache,
    opMissingSince: new Map(),
    currentOp: opRegistry.get(profileId) ?? null,
    lastOp: null,
  }
  // F2：新宿主用启动环境里的 restartId 找回磁盘操作；HMR 复用进程级登记表。
  if (opState.currentOp === null && typeof restartId === 'string' && restartId !== '') opState.currentOp = restartId
  if (opState.currentOp !== null) opState.opRegistry.set(profileId, opState.currentOp)

  let disposed = false

  const countdownSeconds = (settings = readSettings(settingsFile)) => {
    const value = settings.countdown ?? 0
    return Number.isInteger(value) && value >= 0 && value <= 60 ? value : 0
  }

  /**
   * 警告态（有任务在跑、主按钮已进入「仍要重启？」）的有效秒数。
   * 过期时长存插件设置，默认 15 秒，范围 5–60；非法值一律回落 15。
   */
  const warnExpireSeconds = (settings = readSettings(settingsFile)) => {
    const value = settings.warnExpire ?? 15
    return Number.isInteger(value) && value >= 5 && value <= 60 ? value : 15
  }
  const ignoreSubagentsEnabled = (settings = readSettings(settingsFile)) => ignoreSubagentsOf(settings)
  const currentTaskSnapshot = (targetCtx = ctx, settings) => taskSnapshot(targetCtx, { ignoreSubagents: ignoreSubagentsEnabled(settings) })
  const currentGuardSnapshot = (targetCtx = ctx, dir = profileDir, settings) => guardSnapshot(targetCtx, dir, { ignoreSubagents: ignoreSubagentsEnabled(settings) })

  // Temporary menu timing capture. Only opt-in, read once at plugin activation.
  const menuTraceEnabled = process.env.DSH_RESTART_MENU_TRACE === '1' || readSettings(join(STATE_DIR, 'menu-trace-control.json')).enabled === true
  const menuTracePath = join(STATE_DIR, `menu-trace-${profileId}.json`)
  const authCookieStatePath = join(STATE_DIR, `auth-cookie-${profileId}.json`)
  const authCookieHealth = (settings = readSettings(settingsFile)) => {
    const last = readSettings(authCookieStatePath)
    return {
      backup: settings.authCookieBackup === true, warn: settings.authCookieWarn !== false, prune: settings.authCookiePrune === true, limitBytes: 16384,
      checkPending: typeof settings.authCookieCheckAt === 'string' && (!last.checkedAt || settings.authCookieCheckAt > last.checkedAt),
      last: last.schema === 1 ? last : null,
    }
  }

  // ── §C 快照候选扫描服务（见 lib/host/sweep-service.js）──────────────────
  let restartService
  let scheduleService
  const sweepService = createSweepService({
    config,
    settingsFile,
    sweepStartDelayMs: SWEEP_START_DELAY_MS,
    minOrphanAgeMs: MIN_ORPHAN_AGE_MS,
    tmpdir,
    randomUUID,
    readSettings,
    sweepOrphanSnapshots,
    sweepSummaryOf,
    logger: (name) => ctx.logger(name),
    isRestartPreempting: () => restartService.isRestartPreempting(),
    isDisposed: () => disposed,
  })
  const startupSettings = (() => {
    try {
      return readSettings(settingsFile, true)
    } catch (error) {
      console.error('cannot verify current schedule:', error.code ?? error.name)
      return null
    }
  })()
  sweepService.startStartupScan(startupSettings)

  // ── §B 重启请求与操作状态服务（见 lib/host/restart-service.js）───────────
  restartService = createRestartService({
    ctx,
    target,
    profileId,
    profileDir,
    restartLockPath: RESTART_LOCK,
    opState,
    notices,
    constants: {
      handoffDeadlineMs: HANDOFF_DEADLINE_MS,
      reclaimAfterMs: RECLAIM_AFTER_MS,
      helperIdentityCacheMs: HELPER_IDENTITY_CACHE_MS,
      waitPollMs: WAIT_POLL_MS,
      waitMaxMs: WAIT_MAX_MS,
      reclaimDecisions: RECLAIM_DECISIONS,
    },
    readFileSync,
    basename,
    randomUUID,
    queryApplicationProcesses,
    processIdentityState,
    probeProcess,
    lockAgeMs,
    staleLockDecision,
    readEffectiveOp,
    opSummary,
    guardSnapshot: currentGuardSnapshot,
    taskSnapshot: currentTaskSnapshot,
    scheduleConfigOf,
    scheduleRule,
    waitingDecision,
    turnWaitPending,
    countdownSeconds,
    executionRefusal,
    scheduleExecution,
    scheduleService: () => scheduleService,
    sweepService,
    isDisposed: () => disposed,
  })

  // ── §D 定时重启 / 定时关闭服务（见 lib/host/schedule-service.js）─────────
  scheduleService = createScheduleService({
    ctx,
    enabled,
    profileId,
    profileDir,
    stateDir: STATE_DIR,
    settingsFile,
    hostStartedAtMs,
    startupSettings,
    join,
    randomUUID,
    readSettings,
    writeSettingsChecked,
    writeJsonAtomic,
    logger: (name) => ctx.logger(name),
    constants: {
      schedBreakerWindowMs: SCHED_BREAKER_WINDOW_MS,
      schedBreakerMax: SCHED_BREAKER_MAX,
      schedDailyWindowMs: SCHED_DAILY_WINDOW_MS,
      schedWarnLeadMs: SCHED_WARN_LEAD_MS,
      schedTickMs: SCHED_TICK_MS,
      waitMaxMs: WAIT_MAX_MS,
    },
    localDateOf,
    localTimeOf,
    scheduleConfigOf,
    schedulePatch,
    scheduleRule,
    intervalAt,
    nextScheduleOf,
    scheduleDecision,
    scheduledRestartOptions,
    shutdownGate,
    guardSnapshot: currentGuardSnapshot,
    countdownSeconds,
    restartService,
    sweepService,
    scheduleExecution,
    isDisposed: () => disposed,
  })

  const startupSchedule = scheduleConfigOf(startupSettings)
  // 只恢复等待，不在插件加载时直接交接。手动请求、旧确认按钮都不会复用。
  scheduleService.restorePendingWait(startupSchedule)
  scheduleService.reconcilePendingSchedule(startupSchedule)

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
   * 保留在入口文件以显式呈现硬拦（installing.blocked）与 force 守卫顺序。
   */
  const executionService = createExecutionService({
    ctx,
    enabled,
    target,
    profileId,
    instanceId,
    restartLockPath: RESTART_LOCK,
    staleLockAfterMs: STALE_LOCK_AFTER_MS,
    reclaimDecisions: RECLAIM_DECISIONS,
    restartMarkerFile,
    opState,
    randomUUID,
    describeFileError,
    describeProcess,
    platformUnsupported,
    acquireRestartLock,
    releaseRestartLock,
    writeJsonAtomic,
    patchOp,
    readEffectiveOp,
    opSummary,
    scheduleRestart,
    probeHelperAlive,
    restartService,
    scheduleService,
  })

  function executionRefusal() {
    const baseRefusal = executionService.checkBaseRefusal()
    if (baseRefusal !== null) return baseRefusal
    // 硬拦：插件正在安装/更新，而且记录里的那个进程此刻还活着。force 也绕不过去。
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
    if (options.force !== true) {
      const guard = currentGuardSnapshot(ctx, profileDir)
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
    const authCookie = options.stopOnly === true ? undefined : {
      databasePath: defaultCookieDatabasePath(),
      statePath: authCookieStatePath, backupDir: join(STATE_DIR, `auth-cookie-backups-${profileId}`), backup: authCookieHealth().backup, pruneStale: authCookieHealth().prune,
    }
    return executionService.handoff(options, authCookie)
  }

  // ── §E 诊断摘要服务（见 lib/host/diagnostics.js）─────────────────────────
  const diagnosticsService = createDiagnosticsService({
    pluginVersion: PLUGIN_VERSION,
    target,
    enabled,
    platformAuth,
    stateDir: STATE_DIR,
    profileId,
    settingsFile,
    join,
    readdirSync,
    statSync,
    readFileSync,
    restartHistory,
    readSettings,
    scheduleConfigOf,
    nextScheduleOf,
    scheduleClockContext: (cfg) => scheduleService.scheduleClockContext(cfg),
    getSchedState: () => scheduleService.getState(),
  })

  // ── §F 设置写入与 Web 路由服务（settings-write.js + routes.js）──────────
  const settingsWriter = createSettingsWriter({
    ctx,
    config,
    platformAuth,
    checkPlatform,
    profileId,
    stateDir: STATE_DIR,
    settingsFile,
    settingsMigrationError,
    menuTraceEnabled,
    menuTracePath,
    entryKeys: ENTRY_KEYS,
    opState,
    notices,
    restartMark,
    existsSync,
    readFileSync,
    mkdirSync,
    join,
    trustedRequest,
    describeFenceRefusal,
    writeJsonAtomic,
    appendCappedLog,
    readEffectiveOp,
    readAck,
    writeAckAtomic,
    readEntries,
    persistedEntriesOf,
    readSettings,
    writeSettingsChecked,
    scheduleConfigOf,
    schedulePatch,
    countdownSeconds,
    warnExpireSeconds,
    ignoreSubagentsOf: ignoreSubagentsEnabled,
    authCookieHealth,
    restartService,
    sweepService,
    scheduleService,
  })
  const hostRoutes = createHostRoutes({
    ctx,
    config,
    enabled,
    target,
    platformAuth,
    checkPlatform,
    profileDir,
    profileId,
    stateDir: STATE_DIR,
    settingsFile,
    settingsMigrated,
    settingsMigrationError,
    menuTraceEnabled,
    pluginVersion: PLUGIN_VERSION,
    historyLimit: HISTORY_LIMIT,
    minOrphanAgeMs: MIN_ORPHAN_AGE_MS,
    waitPollMs: WAIT_POLL_MS,
    waitMaxMs: WAIT_MAX_MS,
    schedPostponeMinutes: SCHED_POSTPONE_MINUTES,
    routes: {
      diagnostics: ROUTE_DIAGNOSTICS,
      status: ROUTE_STATUS,
      sweep: ROUTE_SWEEP,
      prefs: ROUTE_PREFS,
      schedule: ROUTE_SCHEDULE,
      history: ROUTE_HISTORY,
      restart: ROUTE_RESTART,
    },
    notices,
    restartMark,
    trustedRequest,
    describeFenceRefusal,
    forceRequested,
    shouldWaitForIdle,
    cancelWaitRequested,
    turnWaitRequested,
    isRecoveryEligible,
    readEffectiveOp,
    restartHistory,
    restartHistoryCached,
    readEntries,
    persistedEntriesOf,
    readSettings,
    scheduleConfigOf,
    scheduleRule,
    nextScheduleOf,
    nextScheduleList,
    localDateOf,
    guardSnapshot: currentGuardSnapshot,
    countdownSeconds,
    warnExpireSeconds,
    ignoreSubagentsOf: ignoreSubagentsEnabled,
    authCookieHealth,
    restartService,
    sweepService,
    scheduleService,
    diagnosticsService,
    settingsWriter,
  })
  hostRoutes.registerRoutes()
  hostRoutes.registerCommands()

  // 宿主半卸载时撤掉挂起的等待，别留下一个还会触发重启的定时器。
  ctx.effect(() => () => {
    disposed = true
    scheduleService.dispose()
    sweepService.dispose()
    restartService.clearWaiting()
  })

  // 新宿主只在独立 ack-<id>.json 记录宿主与客户端回执，绝不与 helper 并发改写 op-<id>.json。
  recordStartupHostAck({
    restartMark,
    profileId,
    port: ctx.webServer?.port,
    hostPid: process.pid,
    readEffectiveOp,
    writeAckAtomic,
  })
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
  ignoreSubagentsOf,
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
