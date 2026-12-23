/**
 * 重启操作状态与等待空闲请求状态机服务。
 * 显式接收 opState（跨 HMR / 路由 / 执行共享）与外部依赖，
 * 不直接触碰磁盘模块或硬拦执行逻辑（由 lib/index.js 注入）。
 */

/**
 * 创建重启请求与操作状态服务。
 * @param {object} deps - 显式状态对象与依赖。
 */
export function createRestartService(deps) {
  const {
    ctx,
    target,
    profileId,
    profileDir,
    restartLockPath,
    opState,
    notices,
    constants,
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
    guardSnapshot,
    taskSnapshot,
    scheduleConfigOf,
    scheduleRule,
    waitingDecision,
    turnWaitPending,
    countdownSeconds,
    executionRefusal,
    scheduleExecution,
    scheduleService,
    sweepService,
    isDisposed,
  } = deps

  const {
    handoffDeadlineMs,
    reclaimAfterMs,
    helperIdentityCacheMs,
    waitPollMs,
    waitMaxMs,
    reclaimDecisions,
  } = constants

  let restartRequest = null
  let requestTimer = null
  let restartPriority = 0

  function opMissingForMs(id) {
    for (const key of [...opState.opMissingSince.keys()]) {
      if (key !== id) opState.opMissingSince.delete(key)
    }
    if (!opState.opMissingSince.has(id)) opState.opMissingSince.set(id, Date.now())
    return Date.now() - opState.opMissingSince.get(id)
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
    const cached = opState.helperStateCache.get(cacheKey)
    const now = Date.now()
    const operationDeadline = Date.parse(op.startedAt) + handoffDeadlineMs
    if (cached !== undefined && now >= cached.at && now - cached.at < helperIdentityCacheMs
      && now < operationDeadline) return cached.state
    const processes = queryApplicationProcesses(basename(target.exe))
    if (processes === null || processes.length === 0) {
      const state = { alive: null, verified: false }
      opState.helperStateCache.set(cacheKey, { at: Date.now(), state })
      return state
    }
    const identityState = processIdentityState(processes, identity)
    const state = identityState === 'unknown'
      ? { alive: null, verified: false }
      : { alive: identityState === 'same', verified: true }
    opState.helperStateCache.set(cacheKey, { at: Date.now(), state })
    return state
  }

  function probePid(pid) {
    return probeProcess(pid).state
  }

  function restartLockPid() {
    try {
      const record = JSON.parse(readFileSync(restartLockPath, 'utf8'))
      return Number.isInteger(record?.pid) && record.pid > 1 ? record.pid : null
    } catch { return null }
  }

  function restartLockState() {
    let raw = null
    try { raw = readFileSync(restartLockPath, 'utf8') }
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

  function lockReclaimable(record) {
    const pid = Number(record?.pid)
    const probed = probeProcess(pid)
    if (probed.state === 'present') return false
    if (probed.state === 'absent') return true
    if (restartBusy() !== null) return false
    return reclaimDecisions.has(staleLockDecision({ probe: probed.state, busy: false, ageMs: lockAgeMs(record) }))
  }

  function probeGoneForReclaim(pid) {
    return probePid(pid) !== 'present'
  }

  function reclaimable(op, summary) {
    if (!Number.isFinite(summary?.ageMs) || summary.ageMs <= reclaimAfterMs) return false
    const helperPid = op?.pid
    if (!Number.isInteger(helperPid) || helperPid <= 1) {
      if (op?.helperIdentity != null) return false
      const lockPid = restartLockPid()
      return lockPid === null || probeGoneForReclaim(lockPid)
    }
    const processes = queryApplicationProcesses(basename(target.exe))
    if (processes !== null) {
      if (processes.length === 0) return probeGoneForReclaim(helperPid)
      return !processes.some((entry) => entry.pid === helperPid)
    }
    return probeGoneForReclaim(helperPid)
  }

  function syncEffectiveOpState(id, effective) {
    if (effective === null || typeof effective !== 'object') return
    const now = Date.now()
    const summary = opSummary(effective, now)
    if (summary === null) return
    if (opState.lastOp !== null && opState.lastOp.id === id) {
      opState.lastOp = {
        ...opState.lastOp,
        ...summary,
        startedAt: Number.isFinite(summary.ageMs) ? new Date(now - summary.ageMs).toISOString() : (opState.lastOp.startedAt ?? null),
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
    if (opState.currentOp === null) {
      if (opState.lastOp !== null && typeof opState.lastOp.id === 'string'
        && (opState.lastOp.result === 'unknown' || (opState.lastOp.result === 'ok' && opState.lastOp.reason === 'ready-host-only'))) {
        const fresh = readEffectiveOp(opState.lastOp.id, profileId)
        if (fresh !== null) {
          const freshSummary = opSummary(fresh, Date.now())
          if (freshSummary !== null && (freshSummary.result === 'ok' || freshSummary.result === 'failed')
            && (freshSummary.result !== opState.lastOp.result || freshSummary.reason !== opState.lastOp.reason || freshSummary.windowMs !== opState.lastOp.windowMs)) {
            opState.lastOp = {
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
      return opState.lastOp
    }
    const op = readEffectiveOp(opState.currentOp, profileId)
    if (op === null) {
      const id = opState.currentOp
      const lockPid = restartLockPid()
      const lockGone = (lockPid !== null && probePid(lockPid) === 'absent')
        || (lockPid === null && opMissingForMs(id) > handoffDeadlineMs)
      if (lockGone) {
        opState.opMissingSince.delete(id)
        opState.lastOp = {
          id: opState.currentOp,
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
        opState.currentOp = null
        opState.opRegistry.delete(profileId)
        return opState.lastOp
      }
      opState.lastOp = {
        id: opState.currentOp,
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
      return opState.lastOp
    }
    opState.opMissingSince.delete(opState.currentOp)
    const summary = opSummary(op, Date.now())
    if (summary.result === 'ok' || summary.result === 'failed') {
      opState.lastOp = {
        ...summary,
        startedAt: Number.isFinite(summary.ageMs) ? new Date(Date.now() - summary.ageMs).toISOString() : null,
        helperAlive: null,
        helperVerified: op.helperVerified === true,
        needsManualCheck: false,
        busy: false,
      }
      opState.currentOp = null
      opState.opRegistry.delete(profileId)
      return opState.lastOp
    }
    const helper = helperProcessState(op)
    const state = {
      ...summary,
      helperAlive: helper.alive,
      helperVerified: helper.verified,
      needsManualCheck: summary.result === 'unknown' || (summary.result === 'pending' && summary.ageMs === null),
      busy: true,
    }
    if (summary.result === 'pending' && helper.verified && helper.alive === false) {
      const fresh = readEffectiveOp(opState.currentOp, profileId)
      const freshTerminal = fresh !== null && fresh.id === op.id
        && (fresh.result === 'ok' || fresh.result === 'failed' || fresh.result === 'unknown')
      if (freshTerminal) {
        const freshSummary = opSummary(fresh, Date.now())
        opState.lastOp = {
          ...freshSummary,
          startedAt: Number.isFinite(freshSummary.ageMs) ? new Date(Date.now() - freshSummary.ageMs).toISOString() : null,
          helperAlive: false,
          helperVerified: fresh.helperVerified === true,
          needsManualCheck: freshSummary.result === 'unknown',
          busy: false,
        }
        opState.currentOp = null
        opState.opRegistry.delete(profileId)
        return opState.lastOp
      }
      opState.lastOp = { ...state, phase: 'unknown', result: 'unknown', reason: 'helper-exited', needsManualCheck: true, busy: false }
      opState.currentOp = null
      opState.opRegistry.delete(profileId)
      return opState.lastOp
    }
    if (summary.result === 'unknown') {
      if (helper.alive === false && helper.verified) {
        opState.lastOp = state
        opState.lastOp.busy = false
        opState.currentOp = null
        opState.opRegistry.delete(profileId)
        return opState.lastOp
      }
      if (reclaimable(op, summary)) {
        opState.lastOp = { ...state, busy: false, needsManualCheck: false, reason: summary.reason ?? 'reclaimed' }
        opState.currentOp = null
        opState.opRegistry.delete(profileId)
        return opState.lastOp
      }
      return state
    }
    if (Number.isFinite(summary.ageMs) && summary.ageMs > handoffDeadlineMs) {
      const markedState = { ...state, result: 'unknown', phase: 'unknown', reason: 'timeout', needsManualCheck: true }
      if (helper.alive === false && helper.verified) {
        opState.lastOp = markedState
        opState.lastOp.busy = false
        opState.currentOp = null
        opState.opRegistry.delete(profileId)
        return opState.lastOp
      }
      if (reclaimable(op, summary)) {
        opState.lastOp = { ...markedState, busy: false, needsManualCheck: false, reason: 'reclaimed' }
        opState.currentOp = null
        opState.opRegistry.delete(profileId)
        return opState.lastOp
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
  const isRestartPreempting = () => restartPriority > 0 || preparing() || restartRequest?.state === 'executing'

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
    if (restartRequest.scheduled) scheduleService().scheduleOutcome(restartRequest.scheduled, 'idle-timeout')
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
      : Math.min(waitPollMs, untilDeadline)
    requestTimer = setTimeout(() => { requestTimer = null; void advanceRequest(request.id) }, Math.max(0, delay))
    requestTimer.unref?.()
  }

  function acceptedRequest() {
    return { status: 202, body: { ok: true, waiting: true, since: new Date(restartRequest.since).toISOString(), pollMs: waitPollMs, maxMs: waitMaxMs, restartRequest: requestSnapshot() } }
  }

  function pauseRequest(reason) {
    Object.assign(restartRequest, { state: 'paused', ask: randomUUID(), pausedReason: reason, countdownUntil: null })
    const sched = scheduleService()
    if (restartRequest.scheduled && !sched.getState().pendingWait?.paused
      && !sched.saveSchedState({ pendingWait: { ...restartRequest.scheduled, paused: true } })) {
      restartRequest.pausedReason += '；等待确认状态未保存，请在退出前取消本次定时。'
    }
  }

  async function executeRequest() {
    const refusal = executionRefusal()
    if (refusal !== null) {
      if (restartRequest.state !== 'paused') pauseRequest(String(refusal.body.error))
      armRequest()
      return { ...refusal, body: { ...refusal.body, restartRequest: requestSnapshot() } }
    }
    clearWaiting()
    const request = restartRequest
    const item = request.scheduled
    const sched = scheduleService()
    const schedState = sched.getState()
    const anchors = item && { lastAutoRestartMs: schedState.lastAutoRestartMs, hits: schedState.hits }
    if (item) {
      const now = Date.now()
      if (!sched.saveSchedState({ pendingWait: null, lastAutoRestartMs: now, hits: [...schedState.hits, now] })) {
        sched.scheduleOutcome(item, 'failed')
        finishRequest('execution-refused', '无法保存定时状态，本次重启未执行。')
        return { status: 500, body: { ok: false, error: request.message, restartRequest: requestSnapshot() } }
      }
    }
    Object.assign(request, { state: 'executing', executed: true, ask: null, pausedReason: null, countdownUntil: null })
    const pending = scheduleExecution({ force: true })
    request.opId = opState.currentOp ?? opState.lastOp?.id
    const response = await pending
    if (item) sched.scheduleOutcome(item, response.body.ok ? null : (response.status === 500 ? 'failed' : 'blocked'), anchors)
    if (!response.body.ok) finishRequest('execution-refused', String(response.body.error))
    return { ...response, body: { ...response.body, restartRequest: requestSnapshot() } }
  }

  async function advanceRequest(id) {
    if (isDisposed() || restartRequest?.id !== id || !preparing()) return
    if (expireRequest()) return { status: 409, body: { ok: false, error: restartRequest.message, restartRequest: requestSnapshot() } }
    if (restartRequest.scheduled) {
      const sched = scheduleService()
      const settings = sched.readScheduleSettings()
      if (settings === null) {
        pauseRequest('无法核对当前定时，已暂停本次重启。')
        armRequest()
        return acceptedRequest()
      }
      sched.reconcilePendingSchedule(scheduleConfigOf(settings))
      if (!preparing()) return { status: 409, body: { ok: false, error: restartRequest.message, restartRequest: requestSnapshot() } }
    }
    if (restartRequest.state === 'paused') { armRequest(); return acceptedRequest() }
    const guard = guardSnapshot(ctx, profileDir)
    let busy
    if (restartRequest.waitMode === 'turn') {
      busy = guard.installs.active === true || turnWaitPending(guard.tasks, restartRequest.turnWait?.targets)
    } else {
      busy = guard.active || guard.tasks.known !== true
    }
    if (restartRequest.state === 'countdown' && busy) {
      pauseRequest(guard.reasons.join('；') || '无法核实任务忙闲状态')
    } else if (waitingDecision({ active: busy }, restartRequest.since, Date.now()) === 'restart') {
      if (restartRequest.state === 'waiting') Object.assign(restartRequest, { state: 'countdown', countdownUntil: Date.now() + restartRequest.countdown * 1000 })
      if (Date.now() >= restartRequest.countdownUntil) return executeRequest()
    }
    armRequest()
    return acceptedRequest()
  }

  function immediateRequested(options) {
    return options.force === true && options.wait === false
  }

  function waitingRestart(scheduled, since, countdown, waitMode = 'all') {
    return { id: randomUUID(), scheduled, state: 'waiting', since, deadline: since + waitMaxMs, countdown, countdownUntil: null, ask: null, pausedReason: null, reason: null, message: '', executed: false, waitMode }
  }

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

  function cancelRequest(requestId = undefined) {
    expireRequest()
    if (hasActiveRequest() && (requestId === undefined || requestId !== restartRequest.id)) {
      return { status: 409, body: { ok: false, error: '该取消对应的请求已不是当前请求', restartRequest: requestSnapshot() } }
    }
    const cancelled = preparing()
    if (cancelled && restartRequest.scheduled && !scheduleService().saveSchedState({ pendingWait: null })) {
      return { status: 500, body: { ok: false, error: '取消未保存，原定时仍然有效', restartRequest: requestSnapshot() } }
    }
    if (cancelled) finishRequest('cancelled', '已取消请求；没有执行重启。')
    return { status: 200, body: { ok: true, cancelled, restartRequest: requestSnapshot() } }
  }

  async function scheduleRequest(options, snapshot) {
    expireRequest()
    if (options.scheduled) {
      const settings = scheduleService().readScheduleSettings()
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
      if (restartRequest.scheduled && !scheduleService().saveSchedState({ pendingWait: { ...restartRequest.scheduled, paused: false } })) {
        return { status: 500, body: { ok: false, error: '选择未保存，仍需确认。', restartRequest: requestSnapshot() } }
      }
      Object.assign(restartRequest, { state: 'waiting', ask: null, pausedReason: null, countdownUntil: null })
      armRequest()
      return acceptedRequest()
    }
    const refusal = executionRefusal()
    if (refusal !== null) return refusal
    if (immediateRequested(options)) {
      if (options.request !== undefined && (!preparing() || options.request !== restartRequest.id)) {
        return { status: 409, body: { ok: false, error: '该立即执行对应的请求已不是当前请求', restartRequest: requestSnapshot() } }
      }
      if (options.request === undefined && preparing()) return advanceRequest(restartRequest.id)
    }
    if (preparing()) return immediateRequested(options) ? executeRequest() : acceptedRequest()
    const turnOnly = options.turnOnly === true && options.wait !== false && options.scheduled === undefined
    if (options.turnOnly === true && options.scheduled === undefined && options.wait === false) {
      return { status: 400, body: { ok: false, error: 'waitTurn 只能和等待一起使用，不能与立即执行同时提交' } }
    }
    restartRequest = waitingRestart(options.scheduled ?? null, snapshot.since, snapshot.countdown, turnOnly ? 'turn' : 'all')
    if (turnOnly) restartRequest.turnWait = captureTurnWait()
    if (expireRequest()) return { status: 409, body: { ok: false, error: restartRequest.message, restartRequest: requestSnapshot() } }
    return immediateRequested(options) ? executeRequest() : advanceRequest(restartRequest.id)
  }

  async function scheduleOnce(options = {}) {
    const snapshot = { since: Date.now(), countdown: countdownSeconds() }
    const expired = () => options.expiresAt !== undefined && Date.now() >= options.expiresAt
    const expiredResponse = () => ({ status: 408, body: { ok: false, error: '提交已过有效期，没有接受本次重启请求。' } })
    if (expired()) return expiredResponse()
    restartPriority += 1
    try {
      const activeSweep = sweepService.cancelActive()
      if (activeSweep !== null) await activeSweep
      if (isDisposed()) return { status: 409, body: { ok: false, error: '插件已卸载；没有执行重启。' } }
      if (expired()) return expiredResponse()
      return await scheduleRequest(options, snapshot)
    } finally { restartPriority -= 1 }
  }

  return {
    getRequest: () => restartRequest,
    setRequest: (next) => { restartRequest = next },
    getPriority: () => restartPriority,
    enterPriority: () => { restartPriority += 1 },
    leavePriority: () => { restartPriority -= 1 },
    isRestartPreempting,
    probePid,
    restartLockPid,
    restartLockState,
    lockReclaimable,
    syncEffectiveOpState,
    restartState,
    restartBusy,
    preparing,
    hasActiveRequest,
    clearWaiting,
    finishRequest,
    requestSnapshot,
    armRequest,
    pauseRequest,
    waitingRestart,
    captureInterrupted,
    scheduleOnce,
    cancelRequest,
  }
}
