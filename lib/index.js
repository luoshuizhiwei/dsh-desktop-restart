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
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createNoticeStore,
  pickCookieDatabasePath,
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
  desktopUserDataDir,
  profileIdentity,
  validProfileDir,
  resolveProfileDir as resolveProfileDirInHome,
  desktopTarget,
} from './host/state-paths.js'
import {
  probeProcess,
  runAlive,
  installInProgress,
  taskSnapshot,
  guardReasons,
  guardSnapshot,
} from './host/guard-service.js'
import { createOpStore } from './host/op-store.js'
import {
  SCHED_BREAKER_WINDOW_MS,
  SCHED_BREAKER_MAX,
  SCHED_DAILY_WINDOW_MS,
  SCHED_WARN_LEAD_MS,
  SCHED_POSTPONE_MINUTES,
  SCHED_TICK_MS,
  WAIT_MAX_MS,
  SCHED_MAX_PLANS,
  localDateOf,
  localTimeOf,
  isValidLocalDate,
  isValidScheduleKey,
  planByKey,
  planFiredKey,
  effectiveScheduleForce,
  isRuleEnabled,
  hasEnabledSchedule,
  normalizePlanInput,
  planOccursOnDate,
  nextPlanOccurrence,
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
const RESTART_LOCK = join(STATE_DIR, 'restart.lock')

function resolveProfileDir() {
  return resolveProfileDirInHome(DSH_HOME)
}

function defaultCookieDatabasePath() {
  const root = desktopUserDataDir()
  if (root === null) return null
  return pickCookieDatabasePath(root, process.platform, existsSync)
}

/** 交接目录保留的组数：每次重启写一份 handoff + 一份 log，旧的要清掉。 */
const STATE_KEEP = 20

/**
 * 插件设置按 profile 身份隔离；旧 settings.json 仅用于首次迁移，永不改写。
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

/** 读取是否忽略 origin === 'subagent' 的隐藏子代理（默认开）。 */
function ignoreSubagentsOf(settings = readSettings(SETTINGS_FILE)) {
  return settings?.ignoreSubagents !== false
}

/** 读取是否弹出重启状态与完成轻提示（默认开）。 */
function showToastsOf(settings = readSettings(SETTINGS_FILE)) {
  return settings?.showToasts !== false
}

/** helper 在动手前的等待时间，让 HTTP 响应先送达浏览器。 */
const HANDOFF_DELAY_MS = 1500
/** helper 探活的两轮等待（毫秒）：先短后长。 */
const HELPER_PROBE_WAITS_MS = [300, 700]
// ── 卡死状态的自动回收与陈旧锁（常量见 lib/host/platform.js）──────────────
const RECLAIM_AFTER_MS = 10 * 60_000
// Cover one 2s UI poll without reusing identity evidence past the handoff budget.
const HELPER_IDENTITY_CACHE_MS = 3000
/** 「等空闲再重启」的轮询间隔（WAIT_MAX_MS 见 lib/host/schedule-core.js）。 */
const WAIT_POLL_MS = 5_000

/** 本插件自己的版本号（`package.json` 的 `version`）。 */
const PLUGIN_VERSION = (() => {
  try {
    const parsed = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return typeof parsed?.version === 'string' && parsed.version !== '' ? parsed.version : null
  } catch {
    return null
  }
})()

/** 交接 helper 进程探活三态判定。 */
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

// ── state-paths / guard-service / op-store 已下沉至 lib/host/ ──────────────
const {
  pruneState,
  opFileOf,
  ackFileOf,
  readOp,
  readAck,
  readEffectiveOp,
  writeAckAtomic,
  patchOp,
  restartHistory,
  restartHistoryCached,
  releaseRestartLock,
  acquireRestartLock,
} = createOpStore({
  stateDir: STATE_DIR,
  restartLock: RESTART_LOCK,
  stateKeep: STATE_KEEP,
  opSchema: OP_SCHEMA,
  staleLockAfterMs: STALE_LOCK_AFTER_MS,
  nonNegativeIntOrNull,
  parseOpRecordRaw,
  parseAckRecord,
  sharedMergeOpUpdate,
  buildHostAckRecord,
  projectOpWithAck,
  probeProcess,
  describeProcess,
})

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
  const showToastsEnabled = (settings = readSettings(settingsFile)) => showToastsOf(settings)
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
    isValidScheduleKey,
    planByKey,
    planFiredKey,
    effectiveScheduleForce,
    isRuleEnabled,
    hasEnabledSchedule,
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
    normalizePlanInput,
    planFiredKey,
    localDateOf,
    localTimeOf,
    schedDailyWindowMs: SCHED_DAILY_WINDOW_MS,
    schedMaxPlans: SCHED_MAX_PLANS,
    countdownSeconds,
    warnExpireSeconds,
    ignoreSubagentsOf: ignoreSubagentsEnabled,
    showToastsOf: showToastsEnabled,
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
    planByKey,
    planFiredKey,
    nextScheduleOf,
    nextScheduleList,
    localDateOf,
    guardSnapshot: currentGuardSnapshot,
    countdownSeconds,
    warnExpireSeconds,
    ignoreSubagentsOf: ignoreSubagentsEnabled,
    showToastsOf: showToastsEnabled,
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
  showToastsOf,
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
  isValidLocalDate,
  isValidScheduleKey,
  normalizePlanInput,
  planOccursOnDate,
  nextPlanOccurrence,
  planFiredKey,
  effectiveScheduleForce,
  scheduleRule,
  schedulePatch,
  SCHED_MAX_PLANS,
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
