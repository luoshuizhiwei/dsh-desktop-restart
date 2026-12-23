'use strict'

/**
 * dsh-desktop-restart — 分离 helper 入口薄壳。
 *
 * 实际职责按域拆至 lib/helper/：
 *   - relaunch.cjs：路径归一、命令行解析、系统代理与启动环境
 *   - process.cjs：netstat/lsof 监听解析、进程表与身份核验
 *   - window.cjs：窗口出现/置前探测、Toast 脚本与诊断通知存储
 *   - cookies.cjs：Auth Cookie 体检、备份、清理与 Worker 调度
 *   - records.cjs：op/ack 记录校验、合并、投影与 handoff 脱敏
 *   - flow.cjs：7 阶段重启交接主流程与顶层异常终态记录
 *
 * 本文件保留锁交接封装 `performRestart`、子进程入口 `start()`、
 * `workerData.authCookieCheck` 分支以及全部 41 个具名导出。
 */

const fs = require('node:fs')

const {
  normalizePath,
  tokenizeCommandLine,
  relaunchArgsFrom,
  relaunchArgsFromWindows,
  relaunchArgsFromPosix,
  tokenizePosix,
  launchEnvFrom,
  readSystemProxy,
  readSystemProxyDarwin,
} = require('./helper/relaunch.cjs')
const {
  parseNetstatListeners,
  parseLsofListeners,
  leftoverPids,
  descendantProcesses,
  sameProcessIdentity,
  processIdentityState,
  hostTreeOf,
  queryApplicationProcessesDetailed,
  queryApplicationProcesses,
  verifyTargetProcessForShutdown,
  queryProcessesPosixDetailed,
  queryProcessesPosix,
} = require('./helper/process.cjs')
const {
  waitForWindowShown,
  waitForWindowShownPosix,
  probeRelaunchWindow,
  probeRelaunchWindowPosix,
  toastScript,
  createNoticeStore,
} = require('./helper/window.cjs')
const {
  authCookieSample,
  pruneStaleAuthCookies,
  checkAuthCookies,
  checkAuthCookiesInWindow,
  pickCookieDatabasePath,
} = require('./helper/cookies.cjs')
const {
  TERMINAL_OP_RESULTS,
  validateOpRecord,
  parseOpRecordRaw,
  validateAckRecord,
  parseAckRecord,
  mergeOpUpdate,
  buildHostAckRecord,
  projectOpWithAck,
} = require('./helper/records.cjs')
const {
  performRestartCore,
  recordFatalHelperError,
} = require('./helper/flow.cjs')

async function performRestart(handoff, note) {
  const lock = handoff.restartLock
  try {
    if (lock) {
      try {
        const record = JSON.parse(fs.readFileSync(lock.path, 'utf8'))
        if (record.token !== lock.token) { note('refusing: restart lock ownership changed; no process stopped'); return }
        // The helper owns the lock before the old host can exit.
        const temporary = lock.path + '.' + process.pid + '.tmp'
        fs.writeFileSync(temporary, JSON.stringify({ ...record, pid: process.pid }), 'utf8')
        fs.renameSync(temporary, lock.path)
      } catch (error) { note(`refusing: restart lock transfer failed (${error.code ?? error.name}); no process stopped`); return }
    }
    return await performRestartCore(handoff, note)
  } finally {
    if (lock) {
      try {
        const record = JSON.parse(fs.readFileSync(lock.path, 'utf8'))
        if (record.token === lock.token) fs.unlinkSync(lock.path)
      } catch (error) { if (error.code !== 'ENOENT') note(`restart lock release failed (${error.code ?? error.name})`) }
    }
  }
}

/**
 * 脚本入口：读交接描述，然后动手。
 * @returns {Promise<void>} 完成。
 */
async function start() {
  const handoffPath = process.argv[2]
  if (typeof handoffPath !== 'string' || handoffPath === '') {
    process.exit(1)
  }

  let handoff
  try {
    handoff = JSON.parse(fs.readFileSync(handoffPath, 'utf8'))
  } catch {
    process.exit(1)
  }

  const logPath = String(handoff.logPath ?? '')
  const note = (line) => {
    try {
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${line}\n`)
    } catch (error) {
      console.error(`restart log unavailable (${error.code ?? error.name}): ${line}`)
    }
  }

  try {
    await performRestart(handoff, note)
  } catch (error) {
    note(`helper failed: ${error.code ?? error.name ?? 'unknown-error'}; details redacted`)
    process.exitCode = 1
    recordFatalHelperError(handoff, note)
  }
}

if (require.main === module) {
  const { isMainThread, workerData, parentPort } = require('node:worker_threads')
  if (!isMainThread && workerData?.authCookieCheck) {
    checkAuthCookies(workerData.authCookieCheck, line => parentPort.postMessage({ note: line }))
      .then(result => parentPort.postMessage({ result }))
      .catch(error => { console.error(error); process.exitCode = 1 })
  } else {
    start().catch(error => { console.error(error); process.exitCode = 1 })
  }
}

module.exports = {
  normalizePath,
  tokenizeCommandLine,
  relaunchArgsFrom,
  relaunchArgsFromWindows,
  relaunchArgsFromPosix,
  tokenizePosix,
  launchEnvFrom,
  leftoverPids,
  descendantProcesses,
  hostTreeOf,
  sameProcessIdentity,
  processIdentityState,
  parseNetstatListeners,
  parseLsofListeners,
  queryApplicationProcesses,
  queryApplicationProcessesDetailed,
  verifyTargetProcessForShutdown,
  queryProcessesPosix,
  queryProcessesPosixDetailed,
  probeRelaunchWindow,
  probeRelaunchWindowPosix,
  waitForWindowShown,
  waitForWindowShownPosix,
  performRestart,
  authCookieSample,
  pruneStaleAuthCookies,
  checkAuthCookies,
  checkAuthCookiesInWindow,
  createNoticeStore,
  toastScript,
  readSystemProxy,
  readSystemProxyDarwin,
  pickCookieDatabasePath,
  TERMINAL_OP_RESULTS,
  validateOpRecord,
  parseOpRecordRaw,
  validateAckRecord,
  parseAckRecord,
  mergeOpUpdate,
  buildHostAckRecord,
  projectOpWithAck,
}
