'use strict'

const { execFileSync, spawn } = require('node:child_process')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')
const { normalizePath } = require('./utils.cjs')
const { relaunchArgsFrom, launchEnvFrom } = require('./relaunch.cjs')
const {
  parseNetstatListeners,
  parseLsofListeners,
  leftoverPids,
  processStartMs,
  descendantProcesses,
  processIdentityState,
  processOf,
  hostTreeOf,
  queryApplicationProcesses,
  verifyTargetProcessForShutdown,
} = require('./process.cjs')
const { waitForWindowShown, probeRelaunchWindow, createNoticeStore } = require('./window.cjs')
const { checkAuthCookiesInWindow, writeAuthCookieResult, pickCookieDatabasePath } = require('./cookies.cjs')
const { parseOpRecordRaw, parseAckRecord, validIsoMs, mergeOpUpdate, projectOpWithAck, redactHandoffFile } = require('./records.cjs')

const PLATFORM = process.platform
const WINDOWS = PLATFORM === 'win32'
const DARWIN = PLATFORM === 'darwin'

const MAIN_EXIT_TIMEOUT_MS = 15000
const PORT_FREE_TIMEOUT_MS = 30000
const DEFAULT_DELAY_MS = 1500
const DEFAULT_RELAUNCH_ATTEMPTS = 3
const DEFAULT_RELAUNCH_VERIFY_MS = 1200
const RELAUNCH_RETRY_GAP_MS = 1500
const PORT_RELISTEN_TIMEOUT_MS = 35000
const RECEIPT_GRACE_MS = 20000
const PROCESS_QUERY_TIMEOUT_MS = 8000
const UNACKED_LIST_PROBE_DELAYS_MS = [400, 4000, 16000]

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 阶段 0：解析交接参数、构建进程探测工具与 op 日志读写器，并原地脱敏交接文件。
 */
function createFlowContext(handoff, note) {
  const mainPid = Number(handoff.mainPid)
  const exe = String(handoff.exeFromEnv === true ? process.env.DSH_DESKTOP_RESTART_EXE ?? '' : handoff.exe ?? '')
  const hostPid = Number(handoff.hostPid)
  const port = Number(handoff.port)
  const delayMs = Number(handoff.delayMs) > 0 ? Number(handoff.delayMs) : DEFAULT_DELAY_MS
  const attempts = Number(handoff.relaunchAttempts) > 0 ? Number(handoff.relaunchAttempts) : DEFAULT_RELAUNCH_ATTEMPTS
  const verifyMs = Number(handoff.relaunchVerifyMs) > 0 ? Number(handoff.relaunchVerifyMs) : DEFAULT_RELAUNCH_VERIFY_MS
  const mainExitTimeoutMs = Number(handoff.mainExitTimeoutMs) > 0 ? Number(handoff.mainExitTimeoutMs) : MAIN_EXIT_TIMEOUT_MS
  const portFreeTimeoutMs = Number(handoff.portFreeTimeoutMs) > 0 ? Number(handoff.portFreeTimeoutMs) : PORT_FREE_TIMEOUT_MS
  const portRelistenTimeoutMs = Number(handoff.portRelistenTimeoutMs) > 0 ? Number(handoff.portRelistenTimeoutMs) : PORT_RELISTEN_TIMEOUT_MS
  const alertOnFailure = handoff.alertOnFailure !== false

  const alive = (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  const probePidState = (pid) => {
    try {
      process.kill(pid, 0)
      return 'present'
    } catch (error) {
      return String(error?.code ?? '') === 'ESRCH' ? 'absent' : 'unknown'
    }
  }

  const listening = (p) => new Promise((resolve) => {
    let settled = false
    const probe = net.connect({ host: '127.0.0.1', port: p })
    const finish = (value) => {
      if (settled) return
      settled = true
      probe.destroy()
      resolve(value)
    }
    probe.on('connect', () => finish(true))
    probe.on('error', () => finish(false))
    probe.setTimeout(500, () => finish(false))
  })

  const killVerified = (expected) => {
    const verification = verifyTargetProcessForShutdown(path.basename(exe), expected)
    if (verification.state === 'absent') {
      const pidState = probePidState(expected.pid)
      if (pidState === 'absent') return { outcome: 'absent' }
      return {
        outcome: 'refused',
        reason: pidState === 'present' ? 'row-missing-but-pid-alive' : 'pid-unverifiable',
        category: verification.category,
        incompleteRows: verification.incompleteRows,
        missingFields: verification.missingFields,
      }
    }
    if (verification.state !== 'same') {
      return {
        outcome: 'refused',
        reason: verification.state,
        category: verification.category,
        incompleteRows: verification.incompleteRows,
        missingFields: verification.missingFields,
        conflictedFields: verification.conflictedFields,
        retries: verification.retries,
        firstCategory: verification.firstCategory,
      }
    }
    if (verification.retries > 0) {
      note(`process identity check for pid ${String(expected.pid)} recovered on retry (first=${verification.firstCategory})`)
    }
    if (verification.incompleteRows > 0) {
      const fields = verification.missingFields.length > 0 ? verification.missingFields.join(',') : 'unknown'
      note(`process identity verified for pid ${String(expected.pid)} (ignored ${String(verification.incompleteRows)} incomplete unrelated row(s); missing=${fields})`)
    }
    try {
      if (WINDOWS) {
        execFileSync('taskkill', ['/PID', String(expected.pid), '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: PROCESS_QUERY_TIMEOUT_MS,
        })
      } else {
        process.kill(expected.pid, 'SIGKILL')
      }
      return { outcome: 'killed' }
    } catch (error) {
      return { outcome: 'taskkill-failed', error: String(error.code ?? error.name ?? 'taskkill-error') }
    }
  }

  const listListening = () => {
    try {
      if (WINDOWS) {
        const out = execFileSync('netstat', ['-ano'], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: PROCESS_QUERY_TIMEOUT_MS,
        })
        return parseNetstatListeners(out)
      }
      const lsof = DARWIN ? '/usr/sbin/lsof' : 'lsof'
      const out = execFileSync(lsof, ['-nP', '-iTCP', '-sTCP:LISTEN'], {
        encoding: 'utf8',
        timeout: PROCESS_QUERY_TIMEOUT_MS,
      })
      return parseLsofListeners(out)
    } catch {
      return null
    }
  }

  note(`helper started: helper=${process.pid} host=${hostPid} main=${mainPid} port=${port} exe=${path.basename(exe)}`)

  const opPath = typeof handoff.opPath === 'string' ? handoff.opPath : ''
  const ackPath = typeof handoff.ackPath === 'string' ? handoff.ackPath : ''
  const logPath = typeof handoff.logPath === 'string' ? handoff.logPath : ''
  const expectedId = typeof handoff.restartId === 'string' && handoff.restartId !== '' ? handoff.restartId : undefined
  const expectedProfileId = typeof handoff.profileId === 'string' && handoff.profileId !== '' ? handoff.profileId : undefined
  let legacyNoOpState = opPath === ''
  const notices = createNoticeStore({ dir: path.dirname(opPath || handoff.logPath || '.'), profileId: String(handoff.profileId ?? 'legacy') })
  const authCookieOptions = handoff.authCookie && typeof handoff.authCookie === 'object' ? { ...handoff.authCookie } : null
  try { redactHandoffFile(handoff, note) } catch { /* 脱敏失败不影响重启本身；文件原样留着 */ }

  const readOpWithRaw = () => {
    try {
      const raw = fs.readFileSync(opPath, 'utf8')
      const checked = parseOpRecordRaw(raw, {
        expectedId,
        expectedProfileId,
        allowMissingId: expectedId === undefined,
        allowMissingProfile: true,
      })
      if (!checked.ok) {
        note(`operation record invalid (${checked.reason}); original record preserved`)
        return { ok: false, raw: null, op: null }
      }
      return { ok: true, raw, op: checked.op }
    } catch (error) {
      if (error.code === 'ENOENT') return { ok: true, raw: null, op: {} }
      note(`operation record read failed: ${error.code ?? error.name}; original record preserved`)
      return { ok: false, raw: null, op: null }
    }
  }

  const mergeOpWithGuard = (previous, patch) => mergeOpUpdate(previous, patch, {
    defaultId: expectedId ?? String(previous?.id ?? ''),
    pid: process.pid,
  })

  const writeOp = (patch) => {
    if (opPath === '') {
      if (legacyNoOpState) {
        legacyNoOpState = false
        note('legacy handoff: no operation-state path was provided by the host; continuing without state records')
      }
      return true
    }
    const temporary = `${opPath}.${String(process.pid)}.tmp`
    try {
      const first = readOpWithRaw()
      if (!first.ok) return false
      const firstMerged = mergeOpWithGuard(first.op, patch)
      if (firstMerged.conflict) {
        note(`operation record write skipped: ${firstMerged.reason}`)
        return false
      }
      let merged = firstMerged.next
      fs.writeFileSync(temporary, JSON.stringify(merged), 'utf8')
      const second = readOpWithRaw()
      if (!second.ok) {
        try { fs.unlinkSync(temporary) } catch { }
        return false
      }
      if (second.raw !== first.raw) {
        const remerged = mergeOpWithGuard(second.op, patch)
        if (remerged.conflict) {
          try { fs.unlinkSync(temporary) } catch { }
          note(`operation record concurrent conflict: ${remerged.reason}`)
          return false
        }
        merged = remerged.next
        fs.writeFileSync(temporary, JSON.stringify(merged), 'utf8')
        const third = readOpWithRaw()
        if (!third.ok || third.raw !== second.raw) {
          try { fs.unlinkSync(temporary) } catch { }
          note('operation record concurrent write aborted after retry; original record preserved')
          return false
        }
      }
      fs.renameSync(temporary, opPath)
      if (alertOnFailure && ['failed', 'unknown'].includes(patch.result)) {
        const error = notices.ensure(merged)
        if (error) note('notification persistence failed: ' + error.code)
      }
      return true
    } catch (error) {
      try { fs.unlinkSync(temporary) } catch { }
      note(`operation record write failed: ${error.code ?? error.name}`)
      return false
    }
  }

  const markStage = (name, sinceMs) => {
    if (!writeOp({ stages: { [name]: Math.max(0, Date.now() - sinceMs) } })) note(`stage ${name}: timing could not be persisted`)
  }

  const fail = (reason, phase = 'failed') => {
    const saved = writeOp({ phase, result: 'failed', reason })
    if (!saved) note(`result could not be persisted: failed/${reason}`)
    return saved
  }

  return {
    handoff,
    note,
    mainPid,
    exe,
    hostPid,
    port,
    delayMs,
    attempts,
    verifyMs,
    mainExitTimeoutMs,
    portFreeTimeoutMs,
    portRelistenTimeoutMs,
    opPath,
    ackPath,
    logPath,
    expectedId,
    expectedProfileId,
    authCookieOptions,
    alive,
    probePidState,
    listening,
    killVerified,
    listListening,
    writeOp,
    markStage,
    fail,
  }
}

/**
 * 阶段 1：校验交接字段、等待 delayMs、核验 main→host→helper 进程树身份并还原启动参数。
 */
async function verifyAndCaptureTree(ctx) {
  const { mainPid, exe, hostPid, delayMs, expectedId, expectedProfileId, note, writeOp, markStage, fail } = ctx
  if (!Number.isInteger(mainPid) || mainPid <= 1) {
    note('refusing: the handoff carries no usable main process id')
    fail('bad-handoff')
    return null
  }
  if (exe === '') {
    note('refusing: the handoff carries no application executable')
    fail('bad-handoff')
    return null
  }
  if (!writeOp({
    ...(expectedId !== undefined ? { id: expectedId } : {}),
    ...(expectedProfileId !== undefined ? { profileId: expectedProfileId } : {}),
    phase: 'verify',
    result: 'pending',
    reason: null,
    pid: process.pid,
    helperVerified: false,
  })) {
    note('refusing: operation state could not be persisted; no process was stopped')
    return null
  }
  const verifyStartedAt = Date.now()
  await sleep(delayMs)

  const processes = queryApplicationProcesses(path.basename(exe))
  const tree = hostTreeOf(processes, mainPid, exe)
  const helperEntry = processOf(processes, process.pid)
  if (tree === null || tree.host.pid !== hostPid || helperEntry === null
    || helperEntry.parentPid !== hostPid || normalizePath(helperEntry.path) !== normalizePath(exe)
    || processStartMs(helperEntry) < processStartMs(tree.host)) {
    note('refusing: process ancestry, executable path, or creation time could not prove this handoff belongs to the target instance')
    fail('identity-unproven')
    return null
  }
  if (!writeOp({
    pid: process.pid,
    helperIdentity: {
      pid: helperEntry.pid,
      parentPid: helperEntry.parentPid,
      path: helperEntry.path,
      createdAt: helperEntry.createdAt,
    },
    helperVerified: true,
    phase: 'verify',
    result: 'pending',
  })) {
    note('refusing: verified helper identity could not be persisted; no process was stopped')
    return null
  }
  markStage('verify', verifyStartedAt)
  const { main: mainEntry, host: hostEntry } = tree
  const relaunchArgs = relaunchArgsFrom(mainEntry.commandLine, exe)
  if (relaunchArgs === null) {
    note('refusing: launch arguments could not be recovered; not stopping the instance')
    if (!writeOp({ argsPreserved: false })) note('argument preservation result could not be persisted')
    fail('args-uncertain')
    return null
  }
  if (!writeOp({ argsPreserved: relaunchArgs !== null })) {
    note('refusing: launch argument status could not be persisted; no process was stopped')
    return null
  }
  note(relaunchArgs === null
    ? 'launch arguments unavailable; relaunching with no arguments (explicitly allowed)'
    : `preserving ${String(relaunchArgs.length)} launch argument(s); values redacted`)
  return { processes, tree, mainEntry, hostEntry, relaunchArgs }
}

/**
 * 阶段 2 & 3：杀前最终核验结束主进程（不带 /T），并等待 ESRCH 确认退出。
 */
async function stopMainProcess(ctx, mainEntry) {
  const { mainPid, mainExitTimeoutMs, note, writeOp, markStage, fail, killVerified, probePidState } = ctx
  if (!writeOp({ phase: 'stop' })) {
    note('refusing: stop phase could not be persisted; no process was stopped')
    return null
  }
  const stopStartedAt = Date.now()
  let killedAt = null
  note(WINDOWS
    ? `ending verified Electron main ${mainPid} without /T, so its host can close gracefully`
    : `ending verified Electron main ${mainPid} with SIGKILL only (not its process group), so its host can close gracefully`)
  const killOutcome = killVerified(mainEntry)
  if (killOutcome.outcome === 'killed' || killOutcome.outcome === 'absent') killedAt = Date.now()
  if (killOutcome.outcome === 'killed') {
    note(WINDOWS ? `taskkill /PID ${mainPid} /F ok` : `SIGKILL -> pid ${mainPid} ok`)
  } else if (killOutcome.outcome === 'absent') {
    note(`verified main ${mainPid} is already gone; skipping the kill`)
  } else if (killOutcome.outcome === 'taskkill-failed') {
    note(`verified main ${mainPid} could not be ended (${killOutcome.error})`)
  } else {
    const hasConflicts = Array.isArray(killOutcome.conflictedFields) && killOutcome.conflictedFields.length > 0
    const diagParts = [killOutcome.category ?? killOutcome.reason]
    if (!hasConflicts && Array.isArray(killOutcome.missingFields) && killOutcome.missingFields.length > 0) diagParts.push(`missing=${killOutcome.missingFields.join(',')}`)
    if (!hasConflicts && killOutcome.incompleteRows > 0) diagParts.push(`incompleteRows=${killOutcome.incompleteRows}`)
    if (killOutcome.retries > 0 && killOutcome.firstCategory) diagParts.push(`retriedFrom=${killOutcome.firstCategory}`)
    const extraParts = []
    if (hasConflicts) {
      extraParts.push(`conflicted=${killOutcome.conflictedFields.join(',')}`)
      if (Array.isArray(killOutcome.missingFields) && killOutcome.missingFields.length > 0) extraParts.push(`missing=${killOutcome.missingFields.join(',')}`)
      if (killOutcome.incompleteRows > 0) extraParts.push(`incompleteRows=${killOutcome.incompleteRows}`)
    }
    const extraDetail = extraParts.length > 0 ? ` [${extraParts.join('; ')}]` : ''
    note(`refusing: main process identity is ${killOutcome.reason} (${diagParts.join('; ')})${extraDetail}; no process was killed`)
    fail('identity-changed')
    return null
  }

  const goneBy = Date.now() + mainExitTimeoutMs
  let mainExitState = probePidState(mainPid)
  while (Date.now() < goneBy && mainExitState !== 'absent') {
    await sleep(200)
    mainExitState = probePidState(mainPid)
  }
  note(mainExitState === 'absent' ? 'main process exited' : `main process did not confirm exit within ${mainExitTimeoutMs}ms (probe: ${mainExitState})`)
  if (mainExitState !== 'absent') {
    note('restart aborted: verified main process did not exit')
    fail('stop-failed')
    return null
  }
  markStage('stop', stopStartedAt)
  return { killedAt }
}

/**
 * 阶段 4：等待端口释放；超时则只清理已核验旧宿主树的后代及（最后手段）旧宿主自身。
 */
async function waitForPortFree(ctx, snapshot) {
  const { port, exe, hostPid, portFreeTimeoutMs, note, writeOp, markStage, fail, listening, listListening, killVerified, alive } = ctx
  const { processes, hostEntry } = snapshot
  if (!writeOp({ phase: 'port-wait' })) {
    note('port-wait phase could not be persisted; restart continues')
  }
  const portWaitStartedAt = Date.now()
  if (Number.isInteger(port) && port > 0) {
    const freeBy = Date.now() + portFreeTimeoutMs
    while (Date.now() < freeBy && await listening(port)) await sleep(300)
    if (await listening(port)) {
      note(`port ${port} is still held; checking only descendants of verified host ${hostEntry.pid}`)
      const descendants = leftoverPids(processes, hostEntry.pid, exe, [process.pid])
      for (const pid of descendants) {
        const expectedProcess = processOf(processes, pid)
        if (expectedProcess === null) continue
        note(`ending verified host descendant ${pid}`)
        const descendantKill = killVerified(expectedProcess)
        if (descendantKill.outcome === 'refused') note(`skipped pid ${pid}: current process identity no longer matches the snapshot`)
        else if (descendantKill.outcome === 'taskkill-failed') note(`skipped pid ${pid}: ${WINDOWS ? 'taskkill' : 'SIGKILL'} failed (${descendantKill.error})`)
      }
      await sleep(1500)
      if (await listening(port)) {
        const held = listListening()
        const owners = held === null ? null : held.filter((entry) => entry.port === port)
        const hostStillVerified = verifyTargetProcessForShutdown(path.basename(exe), hostEntry, { retryOnUnknown: false }).state === 'same'
        if (owners !== null && owners.length > 0 && owners.every((entry) => entry.pid === hostPid)
          && hostStillVerified && alive(hostPid)) {
          note(`verified host ${hostPid} still owns port ${port}; ending as a last resort — session logs may be incomplete`)
          const hostKill = killVerified(hostEntry)
          if (hostKill.outcome === 'refused') {
            note(`restart aborted: host ${hostPid} identity changed before the last-resort kill`)
            fail('host-kill-failed')
            return false
          }
          if (hostKill.outcome === 'taskkill-failed') {
            note(`restart aborted: host ${hostPid} ${WINDOWS ? 'taskkill' : 'SIGKILL'} failed (${hostKill.error}) before the last-resort kill`)
            fail('host-kill-failed')
            return false
          }
          note(WINDOWS ? `taskkill /PID ${hostPid} /F ok` : `SIGKILL -> pid ${hostPid} ok`)
          await sleep(1500)
          if (await listening(port)) {
            note(`restart aborted: port ${port} remains occupied after the verified host exited`)
            fail('port-held')
            return false
          }
        } else {
          note(`restart aborted: port ${port} remains occupied, but ownership by this instance could not be proved`)
          fail('port-foreign')
          return false
        }
      } else {
        note(`port ${port} released by verified instance descendants`)
      }
    } else {
      note(`port ${port} released`)
    }
  }
  markStage('portWait', portWaitStartedAt)
  return true
}

function createAuthCookieRunner(ctx, snapshot) {
  const { authCookieOptions, exe, note } = ctx
  const { mainEntry, tree, relaunchArgs } = snapshot
  return async () => {
    const options = authCookieOptions
    const userDataAt = relaunchArgs.findIndex(arg => arg === '--user-data-dir' || arg.startsWith('--user-data-dir='))
    if (userDataAt !== -1) {
      const arg = relaunchArgs[userDataAt]
      const userData = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : relaunchArgs[userDataAt + 1]
      options.databasePath = typeof userData === 'string' && path.isAbsolute(userData) ? pickCookieDatabasePath(userData, process.platform, fs.existsSync) : null
    }
    const remaining = queryApplicationProcesses(path.basename(exe))
    const oldInstance = [mainEntry, ...tree.descendants].filter(entry => entry.pid !== process.pid)
    options.blocked = remaining === null || remaining.length === 0 || oldInstance.some(expected => {
      const identity = processIdentityState(remaining, expected)
      return identity === 'same' || identity === 'unknown'
    }) || remaining.some(entry => entry.pid !== process.pid
      && oldInstance.some(parent => entry.parentPid === parent.pid
        && processStartMs(entry) >= processStartMs(parent)))
    try { await checkAuthCookiesInWindow(options, note) }
    catch (error) {
      const reason = String(error.code ?? error.name ?? 'unknown-error')
      note(`auth-cookie: check aborted (${reason}); worker may still hold the database; restart continues`)
      try {
        let previousSample = null
        try { previousSample = JSON.parse(fs.readFileSync(options.statePath, 'utf8'))?.sample ?? null } catch { }
        writeAuthCookieResult(options, { schema: 1, checkedAt: new Date().toISOString(), status: 'unavailable', reason: 'check-aborted', errorCode: reason, limitBytes: 16384, sample: previousSample, backup: { enabled: options.backup === true, performed: false }, cleanup: { enabled: false, performed: false, removed: 0 } }, note)
      } catch { /* bookkeeping only; the relaunch must not depend on it */ }
    }
  }
}

/**
 * 阶段 5：清洗环境并拉起新实例（并行启动窗口监听与可选 Cookie 体检）。
 */
async function launchNewInstance(ctx, snapshot, killedAt, runAuthCookieCheck) {
  const { handoff, exe, logPath, attempts, verifyMs, authCookieOptions, note, writeOp, markStage, fail, probePidState } = ctx
  const { relaunchArgs } = snapshot
  if (!writeOp({ phase: 'launch' })) {
    note('launch phase could not be persisted; restart continues without a launch record')
  }
  const launchPhaseStartedAt = Date.now()
  const launchNotes = []
  const env = launchEnvFrom(process.env, launchNotes)
  for (const line of launchNotes) note(line)
  if (typeof handoff.restartId === 'string' && handoff.restartId !== '') {
    env.DSH_DESKTOP_RESTART_ID = handoff.restartId
  }

  const windowState = { shown: null }
  const watchWindowShown = async (pid) => {
    try {
      const target = Number(pid)
      if (!Number.isInteger(target) || target <= 1) return
      const state = await waitForWindowShown(target)
      if (state === null) {
        note('window handle could not be observed; the close→shown span stays unrecorded')
        writeOp({ windowMs: null, windowProbe: 'timeout' })
        return
      }
      const shownAt = state.startedAt + state.elapsedMs
      const windowMs = killedAt === null ? null : Math.max(0, shownAt - killedAt)
      windowState.shown = { pid: target, shownAt }
      note(`window shown after ${windowMs === null ? 'unknown' : String(windowMs)}ms from the close (probe cost ${String(Date.now() - shownAt)}ms)`)
      if (windowMs !== null && !writeOp({ windowMs, windowAt: new Date(shownAt).toISOString() })) {
        note('window timing could not be persisted; restart continues')
      }
    } catch (error) {
      note(`window probe failed (${String(error?.code ?? error?.name ?? 'unknown-error')}); restart continues`)
    }
  }

  let authCookieCheckStarted = false
  let childPid = null
  let childStartAt = null
  let readyWaitStartedAt = null
  let relaunchStdio = 'ignore'
  if (logPath !== '' && handoff.captureChildOutput === true) {
    try {
      const fd = fs.openSync(logPath, 'a')
      relaunchStdio = ['ignore', fd, fd]
      note('relaunch stdout/stderr is captured into this diagnostic log (explicitly enabled)')
    } catch { relaunchStdio = 'ignore' }
  }
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (attempt > 1) {
      note(`relaunch attempt ${attempt}/${attempts} in ${RELAUNCH_RETRY_GAP_MS}ms`)
      await sleep(RELAUNCH_RETRY_GAP_MS)
    }
    let spawned = null
    const launchStartedAt = Date.now()
    try {
      const child = spawn(exe, relaunchArgs ?? [], {
        detached: true,
        stdio: relaunchStdio,
        windowsHide: false,
        cwd: path.dirname(exe),
        env,
      })
      child.on('error', (error) => note(`relaunch failed: ${String((error && error.code) || error?.name || 'unknown-error')}`))
      spawned = child.pid
      child.unref()
      note(`relaunched "${path.basename(exe)}" as pid ${String(spawned)}${attempt > 1 ? ` (attempt ${attempt})` : ''}`)
      void watchWindowShown(spawned).catch((error) => note(`window probe failed (${String(error?.code ?? error?.name ?? 'unknown-error')}); restart continues`))
      if (authCookieOptions && !authCookieCheckStarted) {
        authCookieCheckStarted = true
        void runAuthCookieCheck().catch((error) => note(`auth-cookie: check crashed (${String(error?.code ?? error?.name ?? 'unknown')}); restart continues`))
      }
    } catch (error) {
      note(`relaunch threw: ${error.code ?? error.name ?? 'unknown-error'}; details redacted`)
      if (error.code === 'EBADF' && relaunchStdio !== 'ignore' && attempt < attempts) {
        relaunchStdio = 'ignore'
        note('relaunch stdio capture disabled after EBADF; remaining attempts fall back to ignore')
      }
      continue
    }

    await sleep(verifyMs)
    const spawnedState = Number.isInteger(spawned) ? probePidState(spawned) : 'absent'
    if (spawnedState === 'present' || spawnedState === 'unknown') {
      note(spawnedState === 'present'
        ? `relaunched process (pid ${String(spawned)}) is still alive after ${verifyMs}ms`
        : `relaunched process (pid ${String(spawned)}) liveness unprobeable after ${verifyMs}ms; continuing via receipt polling`)
      childPid = spawned
      childStartAt = launchStartedAt
      markStage('launch', launchPhaseStartedAt)
      readyWaitStartedAt = Date.now()
      break
    }
    note(`the relaunched process (pid ${String(spawned)}) is already gone — attempt ${attempt} did not take`)
  }

  if (childPid === null) {
    note(`the restart did not take after ${attempts} attempt(s); the application is not running`)
    markStage('launch', launchPhaseStartedAt)
    fail('relaunch-failed')
    return null
  }
  return { childPid, childStartAt, readyWaitStartedAt, windowState }
}

function createReceiptReaders(ctx, childStartAt, readyWaitStartedAt) {
  const { handoff, opPath, ackPath, expectedId, expectedProfileId, note, writeOp, markStage } = ctx
  let receiptReadError = null
  let lastReceiptFromAck = false

  const readEffectiveReceiptRecord = (trackReadError = false) => {
    lastReceiptFromAck = false
    if (opPath === '' && ackPath === '') return null
    let op = null
    let ack = null
    if (opPath !== '') {
      try {
        const res = parseOpRecordRaw(fs.readFileSync(opPath, 'utf8'), {
          expectedId,
          expectedProfileId,
          allowMissingId: expectedId === undefined,
          allowMissingProfile: true,
        })
        if (res.ok) {
          op = res.op
          if (trackReadError) receiptReadError = null
        } else if (trackReadError && receiptReadError !== res.reason) {
          note(`readiness receipt invalid (${res.reason})`)
          receiptReadError = res.reason
        }
      } catch (error) {
        if (trackReadError && ackPath === '') {
          const code = String(error.code ?? error.name)
          if (receiptReadError !== code) note(`readiness receipt unavailable (${code})`)
          receiptReadError = code
        }
      }
    }
    if (ackPath !== '') {
      const opStartMs = validIsoMs(op?.startedAt)
      try {
        const ackRes = parseAckRecord(fs.readFileSync(ackPath, 'utf8'), {
          expectedId,
          expectedProfileId,
          ...(Number.isFinite(opStartMs) ? { minHostReadyAtMs: opStartMs } : {}),
        })
        if (ackRes.ok) {
          ack = ackRes.ack
          lastReceiptFromAck = true
          if (trackReadError) receiptReadError = null
        } else if (trackReadError && receiptReadError !== ackRes.reason) {
          note(`readiness ack invalid (${ackRes.reason})`)
          receiptReadError = ackRes.reason
        }
      } catch (error) {
        if (trackReadError && error.code !== 'ENOENT') {
          const code = String(error.code ?? error.name)
          if (receiptReadError !== code) note(`readiness receipt unavailable (${code})`)
          receiptReadError = code
        }
      }
    }
    if (op !== null) return projectOpWithAck(op, ack)
    if (ack !== null) lastReceiptFromAck = true
    return ack
  }

  const readReceiptLite = () => {
    const receipt = readEffectiveReceiptRecord(false)
    if (receipt === null) return null
    if (receipt.id !== handoff.restartId || receipt.profileId !== handoff.profileId) return null
    if (!Number.isInteger(receipt.readyHostPid) || receipt.readyHostPid <= 0) return null
    const hostAt = Date.parse(receipt.hostReadyAt)
    const clientAt = Date.parse(receipt.clientReadyAt)
    if (!Number.isFinite(hostAt) || !Number.isFinite(clientAt)) return null
    if (hostAt < childStartAt || clientAt < hostAt) return null
    return receipt
  }

  const readHostReadyOnly = () => {
    const late = readEffectiveReceiptRecord(false)
    if (late === null) return null
    if (!Number.isInteger(late.readyHostPid) || late.readyHostPid <= 0) return null
    const lateHostReadyAt = Date.parse(late.hostReadyAt)
    if (late.id === handoff.restartId && late.profileId === handoff.profileId
      && Number.isFinite(lateHostReadyAt) && lateHostReadyAt >= childStartAt) return late
    return null
  }

  const concludeHostOnlyEarly = () => {
    if (readyWaitStartedAt !== null) markStage('readyWait', readyWaitStartedAt)
    if (!writeOp({ phase: 'ready' })) note('stage ready could not be persisted')
    const readyStartedAt = Date.now()
    const patch = {
      phase: 'done',
      result: 'ok',
      reason: 'ready-host-only',
      needsManualCheck: false,
      relaunchAlive: true,
      relaunchWindow: true,
      summaryOverride: '新实例在运行，窗口已出现；界面回执尚未到达',
    }
    if (!writeOp(patch)) note('result could not be persisted: ok/ready-host-only; restart itself completed')
    markStage('ready', readyStartedAt)
    note('host is ready and the relaunch window is up — concluding success without the client receipt (early, without waiting for the full readiness window)')
  }

  return {
    readEffectiveReceiptRecord,
    readReceiptLite,
    readHostReadyOnly,
    concludeHostOnlyEarly,
    isLastReceiptFromAck: () => lastReceiptFromAck,
  }
}

/**
 * 阶段 6：等待回执与端口佐证（含提前结案与 RECEIPT_GRACE_MS 宽限复读）。
 */
async function waitForReadiness(ctx, launchState, readers) {
  const { handoff, exe, opPath, ackPath, portRelistenTimeoutMs, listListening, probePidState, note } = ctx
  const { childPid, childStartAt, windowState } = launchState
  const { readEffectiveReceiptRecord, readReceiptLite, readHostReadyOnly, concludeHostOnlyEarly, isLastReceiptFromAck } = readers

  const listenBy = Date.now() + portRelistenTimeoutMs
  let readyPort = null
  let tableReadable = false
  let receiptWithoutPort = null
  let unackedListProbes = 0
  let nextUnackedListProbeAt = 0
  let receiptSeen = readReceiptLite()

  while (Date.now() < listenBy) {
    if (receiptSeen === null) {
      const nowMs = Date.now()
      if (!tableReadable && unackedListProbes <= UNACKED_LIST_PROBE_DELAYS_MS.length && nowMs >= nextUnackedListProbeAt) {
        if (listListening() !== null) {
          tableReadable = true
        } else {
          const retryDelay = UNACKED_LIST_PROBE_DELAYS_MS[unackedListProbes]
          nextUnackedListProbeAt = retryDelay !== undefined ? nowMs + retryDelay : Infinity
        }
        unackedListProbes += 1
      }
      if (windowState.shown !== null && windowState.shown.pid === childPid && probePidState(childPid) === 'present') {
        const hostReady = readHostReadyOnly()
        if (hostReady !== null && readReceiptLite() === null) {
          concludeHostOnlyEarly()
          return { earlyConcluded: true, readyPort: null, receiptWithoutPort: null, tableReadable }
        }
      }
      await sleep(200)
      receiptSeen = readReceiptLite()
      continue
    }
    const listeningTable = listListening()
    if (listeningTable !== null) {
      tableReadable = true
      const entries = listeningTable
      const freshProcesses = queryApplicationProcesses(path.basename(exe))
      const newTree = hostTreeOf(freshProcesses, childPid, exe, childStartAt - 2000)
      if (newTree !== null) {
        const servingPids = new Set([
          newTree.host.pid,
          ...descendantProcesses(freshProcesses, newTree.host.pid, exe).map((entry) => entry.pid),
        ])
        const candidates = entries.filter((entry) => servingPids.has(entry.pid) && entry.pid !== childPid)
        const receipt = readEffectiveReceiptRecord(true)
        const receiptMatches = receipt?.id === handoff.restartId
          && receipt.profileId === handoff.profileId && receipt.readyHostPid === newTree.host.pid
          && Date.parse(receipt.hostReadyAt) >= childStartAt
          && Date.parse(receipt.hostReadyAt) >= processStartMs(newTree.host)
          && Date.parse(receipt.clientReadyAt) >= Date.parse(receipt.hostReadyAt)
        const isNewProtocolReceipt = isLastReceiptFromAck()
          || (Number.isInteger(handoff.ackProtocol) && handoff.ackProtocol >= 2)
          || (Number.isInteger(receipt?.ackProtocol) && receipt.ackProtocol >= 2)
          || (receipt !== null && Object.hasOwn(receipt, 'readyHostPort'))
        const reportedPort = receipt?.readyHostPort
        const matchedPortEntry = Number.isInteger(reportedPort) && reportedPort > 0
          ? candidates.find((entry) => entry.port === reportedPort)
          : (!isNewProtocolReceipt && reportedPort === undefined ? candidates[0] : null)
        if (receiptMatches && matchedPortEntry != null) {
          readyPort = matchedPortEntry.port
          break
        }
        if (receiptMatches) receiptWithoutPort = { readyHostPid: newTree.host.pid }
      }
    }
    await sleep(500)
  }

  if (readyPort === null && receiptWithoutPort === null && (opPath !== '' || ackPath !== '')) {
    const graceBy = Date.now() + RECEIPT_GRACE_MS
    while (Date.now() < graceBy) {
      const late = readEffectiveReceiptRecord(false)
      if (late !== null) {
        const lateHostReadyAt = Date.parse(late.hostReadyAt)
        const lateClientReadyAt = Date.parse(late.clientReadyAt)
        if (late.id === handoff.restartId && late.profileId === handoff.profileId
          && Number.isFinite(lateHostReadyAt) && Number.isFinite(lateClientReadyAt)
          && lateHostReadyAt >= childStartAt && lateClientReadyAt >= lateHostReadyAt) {
          receiptWithoutPort = { readyHostPid: late.readyHostPid ?? null, late: true }
          note('readiness receipt appeared after the wait window closed — treating as confirmed')
          break
        }
      }
      await sleep(500)
    }
  }
  return { earlyConcluded: false, readyPort, receiptWithoutPort, tableReadable }
}

/**
 * 阶段 7：结案（探窗前后复读回执、ready-host-only 降级与 unknown 下落核查）。
 */
async function concludeReadiness(ctx, launchState, readers, readiness) {
  const { portRelistenTimeoutMs, note, writeOp, markStage, probePidState } = ctx
  const { childPid, readyWaitStartedAt } = launchState
  const { readReceiptLite, readHostReadyOnly } = readers
  const { readyPort, receiptWithoutPort, tableReadable } = readiness
  const readValidReceipt = () => readReceiptLite()

  if (readyPort === null && receiptWithoutPort === null && readValidReceipt() !== null) {
    if (readyWaitStartedAt !== null) markStage('readyWait', readyWaitStartedAt)
    if (!writeOp({ phase: 'ready' })) note('stage ready could not be persisted')
    const readyStartedAt = Date.now()
    if (!writeOp({ phase: 'done', result: 'ok', reason: 'ready-without-port', readyPort: null })) {
      note('result could not be persisted: ok; restart itself completed')
    }
    markStage('ready', readyStartedAt)
    note('readiness receipt arrived after the wait closed — the new instance host and restart client both acknowledged recovery; restart complete without a port')
    return
  }
  if (readyWaitStartedAt !== null) markStage('readyWait', readyWaitStartedAt)
  if (!writeOp({ phase: 'ready' })) note('stage ready could not be persisted')
  const readyStartedAt = Date.now()

  const concludeUnknown = async (reason) => {
    const patch = { phase: 'unknown', result: 'unknown', reason }
    const outcome = { alive: null, window: null, foreground: null }
    try {
      const childState = probePidState(childPid)
      outcome.alive = childState === 'present' ? true : childState === 'absent' ? false : null
    } catch { outcome.alive = null }
    if (outcome.alive === true) {
      const probe = probeRelaunchWindow(childPid)
      if (probe !== null && probe.handle > 0) {
        outcome.window = true
        outcome.foreground = probe.foreground === true
      } else if (probe !== null && probe.handle === 0) {
        outcome.window = false
      }
    }
    if (outcome.alive !== null) patch.relaunchAlive = outcome.alive
    if (outcome.window !== null) patch.relaunchWindow = outcome.window
    if (outcome.foreground !== null) patch.relaunchForeground = outcome.foreground
    if (outcome.alive === false) {
      patch.summaryOverride = '新实例已退出，重启未完成；请手动重新打开应用'
    } else if (outcome.window === true) {
      patch.summaryOverride = outcome.foreground === true
        ? '新实例在运行，窗口已尝试带回前台；界面连接未确认，请到应用窗口里查看'
        : (WINDOWS
          ? '新实例在运行，但窗口没能自动带到前台；请用任务栏或 Alt+Tab 找回应用窗口'
          : '新实例在运行，但窗口没能自动带到前台；请用程序坞（Dock）找回应用窗口')
    } else if (outcome.window === false) {
      patch.summaryOverride = '新实例进程在运行但暂时没有窗口；请稍候观察，必要时手动重开应用'
    }
    const postProbeReceipt = readValidReceipt()
    if (postProbeReceipt !== null) {
      if (!writeOp({ phase: 'done', result: 'ok', reason: 'ready-without-port', readyPort: null })) {
        note('result could not be persisted: ok; restart itself completed')
      }
      markStage('ready', readyStartedAt)
      note('readiness receipt arrived while the window was being probed — treating as confirmed; restart complete without a port')
      return 'ok'
    }
    const hostReadyOnly = readHostReadyOnly()
    if (hostReadyOnly !== null && outcome.alive === true && outcome.window === true) {
      patch.phase = 'done'
      patch.result = 'ok'
      patch.reason = 'ready-host-only'
      patch.needsManualCheck = false
      patch.summaryOverride = outcome.foreground === true
        ? '新实例在运行，窗口已出现并已尝试带回前台；界面回执尚未到达'
        : '新实例在运行，窗口已出现；界面回执尚未到达'
      if (!writeOp(patch)) note('result could not be persisted: ok/ready-host-only; restart itself completed')
      markStage('ready', readyStartedAt)
      note('host is ready and the relaunch window is up — concluding success without the client receipt')
      return 'ok'
    }
    if (!writeOp(patch)) note('result could not be persisted: unknown/' + reason)
    if (outcome.alive === false) {
      note('the relaunched process (pid ' + String(childPid) + ') has exited by the time readiness timed out')
    } else if (outcome.window === true) {
      note('relaunch window probe: window found; foreground raise ' + (outcome.foreground === true ? 'requested' : 'failed or restricted'))
    } else if (outcome.window === false) {
      note('relaunch window probe: the relaunched process reports no window')
    }
    return 'unknown'
  }

  if (readyPort !== null) {
    note(`the new instance host and restart client acknowledged recovery on port ${readyPort} — restart complete`)
    if (!writeOp({ phase: 'done', result: 'ok', reason: null, readyPort })) note('result could not be persisted: ok; restart itself completed')
    markStage('ready', readyStartedAt)
  } else if (receiptWithoutPort !== null) {
    note('the new instance host and restart client both acknowledged recovery; the listening port could not be matched — restart complete without a port')
    if (!writeOp({ phase: 'done', result: 'ok', reason: 'ready-without-port', readyPort: null })) note('result could not be persisted: ok; restart itself completed')
  } else if (tableReadable) {
    note(`the new instance is alive but verified host/client recovery was not acknowledged within ${portRelistenTimeoutMs}ms (+${RECEIPT_GRACE_MS}ms grace)`)
    if ((await concludeUnknown('ready-unconfirmed')) === 'unknown') markStage('ready', readyStartedAt)
  } else {
    note(`the new instance is alive; the listening port table could not be read within ${portRelistenTimeoutMs}ms (+${RECEIPT_GRACE_MS}ms grace), so readiness is unknown`)
    if ((await concludeUnknown('ready-unverifiable')) === 'unknown') markStage('ready', readyStartedAt)
  }
}

/**
 * 编排 7 个阶段完成一次重启交接。
 */
async function performRestartCore(handoff, note) {
  const ctx = createFlowContext(handoff, note)
  const snapshot = await verifyAndCaptureTree(ctx)
  if (snapshot === null) return
  const stopResult = await stopMainProcess(ctx, snapshot.mainEntry)
  if (stopResult === null) return
  const portFree = await waitForPortFree(ctx, snapshot)
  if (!portFree) return

  await sleep(400)
  const runAuthCookieCheck = createAuthCookieRunner(ctx, snapshot)
  if (handoff.stopOnly === true) {
    if (!ctx.writeOp({ phase: 'done', result: 'ok', reason: 'stopped-by-schedule', readyPort: null })) {
      note('result could not be persisted: ok; scheduled shutdown')
    }
    note('scheduled shutdown: the app was closed and will not be relaunched')
    return
  }

  const launchState = await launchNewInstance(ctx, snapshot, stopResult.killedAt, runAuthCookieCheck)
  if (launchState === null) return
  const readers = createReceiptReaders(ctx, launchState.childStartAt, launchState.readyWaitStartedAt)
  const readiness = await waitForReadiness(ctx, launchState, readers)
  if (readiness.earlyConcluded) return
  await concludeReadiness(ctx, launchState, readers, readiness)
}

/**
 * start() 顶层异常的终态保护记录写入（绝不覆盖已落盘终态或损坏 JSON）。
 */
function recordFatalHelperError(handoff, note) {
  if (typeof handoff.opPath !== 'string' || handoff.opPath === '') return
  const expectedId = typeof handoff.restartId === 'string' && handoff.restartId !== '' ? handoff.restartId : undefined
  const expectedProfileId = typeof handoff.profileId === 'string' && handoff.profileId !== '' ? handoff.profileId : undefined
  const temporary = `${handoff.opPath}.${process.pid}.tmp`
  try {
    let previous = {}
    try {
      const raw = fs.readFileSync(handoff.opPath, 'utf8')
      const checked = parseOpRecordRaw(raw, {
        expectedId,
        expectedProfileId,
        allowMissingId: expectedId === undefined,
        allowMissingProfile: true,
      })
      if (!checked.ok) {
        note(`helper error record skipped (${checked.reason}); original record preserved`)
        return
      }
      previous = checked.op
    } catch (readError) {
      if (readError?.code !== 'ENOENT') throw readError
    }
    const merged = mergeOpUpdate(
      previous,
      {
        ...(expectedId !== undefined ? { id: expectedId } : {}),
        ...(expectedProfileId !== undefined ? { profileId: expectedProfileId } : {}),
        phase: 'unknown',
        result: 'unknown',
        reason: 'helper-error',
      },
      { defaultId: expectedId ?? String(previous?.id ?? ''), pid: process.pid, blockSameTerminalResult: true },
    )
    if (merged.conflict) {
      note(`helper error record skipped: ${merged.reason}`)
      return
    }
    fs.writeFileSync(temporary, JSON.stringify(merged.next), 'utf8')
    fs.renameSync(temporary, handoff.opPath)
    const notices = createNoticeStore({ dir: path.dirname(handoff.opPath), profileId: String(handoff.profileId ?? 'legacy') })
    const notificationError = notices.ensure(merged.next)
    if (notificationError) note('helper error notification failed: ' + notificationError.code)
  } catch (recordError) {
    try { fs.unlinkSync(temporary) } catch { }
    note(`helper error record failed: ${recordError.code ?? recordError.name ?? 'unknown-error'}`)
  }
}

module.exports = {
  createFlowContext,
  verifyAndCaptureTree,
  stopMainProcess,
  waitForPortFree,
  createAuthCookieRunner,
  launchNewInstance,
  createReceiptReaders,
  waitForReadiness,
  concludeReadiness,
  performRestartCore,
  recordFatalHelperError,
}
