/**
 * 定时重启 / 定时关闭轮询与持久化状态服务。
 * 封装 schedule-state 文件读写、熔断计数、推迟/跳过/错过记录与定时器同步。
 */

const OFFERED_OCCURRENCE_LIMIT = 8

/**
 * 创建定时服务。
 * @param {object} deps - 依赖与配置。
 */
export function createScheduleService(deps) {
  const {
    ctx,
    enabled,
    profileId,
    profileDir,
    stateDir,
    settingsFile,
    hostStartedAtMs,
    startupSettings,
    join,
    randomUUID,
    readSettings,
    writeSettingsChecked,
    writeJsonAtomic,
    logger,
    constants,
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
    guardSnapshot,
    countdownSeconds,
    restartService,
    sweepService,
    scheduleExecution,
    isDisposed,
  } = deps

  const {
    schedBreakerWindowMs,
    schedBreakerMax,
    schedDailyWindowMs,
    schedWarnLeadMs,
    schedTickMs,
    waitMaxMs,
  } = constants

  const schedStateFile = join(stateDir, `schedule-state-${profileId}.json`)
  const schedState = {
    lastAutoRestartMs: 0,
    intervalAfter: null,
    pendingWait: null,
    hits: [],
    fired: new Set(),
    postpone: null,
    missed: [],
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
      if (!isValidScheduleKey(key, kind)
        || typeof rule !== 'string' || !Number.isFinite(at) || !Number.isFinite(sinceMs)) throw new TypeError('invalid scheduled wait')
      schedState.pendingWait = { key, kind, rule, at, sinceMs, paused: stored.pendingWait.paused === true, source: source ?? (key === 'hours' ? 'every' : key.startsWith('plan:') ? 'plan' : 'daily') }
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
      if (isValidScheduleKey(key, kind)) {
        schedState.postpone = { key, kind, rule, untilMs }
      }
    }
  } catch (error) {
    scheduleUnavailable = true
    console.error('schedule state unreadable; automatic actions paused:', error.code ?? error.name)
  }

  const schedLog = (line) => {
    try {
      logger('dsh-desktop-restart').info('%s', line)
    } catch {
      /* 日志不可用不影响定时 */
    }
  }

  function readScheduleSettings() {
    try {
      return readSettings(settingsFile, true)
    } catch (error) {
      console.error('cannot verify current schedule:', error.code ?? error.name)
      return null
    }
  }

  function saveSchedState(changes = {}) {
    const next = { ...schedState, ...changes }
    const stored = {
      ...next, schema: 1,
      hits: next.hits.slice(-20),
      fired: [...next.fired].slice(-100),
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
    return isRuleEnabled(config, pending.key) && (
      pending.rule === undefined ? config.revisions[pending.key] === undefined : pending.rule === scheduleRule(config, pending.key)
    )
  }

  function disableOncePlanIfMatching(key, rule) {
    if (typeof key !== 'string' || !key.startsWith('plan:')) return false
    const id = key.slice('plan:'.length)
    let changed = false
    const saved = writeSettingsChecked((current) => {
      const cfg = scheduleConfigOf(current)
      const target = planByKey(cfg, key)
      if (target === null || target.enabled !== true || target.repeat !== 'once') return {}
      if (rule !== undefined && scheduleRule(cfg, key) !== rule) return {}
      changed = true
      const nextPlans = cfg.plans.map((p) => (p.id === id ? { ...p, enabled: false } : p))
      return schedulePatch(current, { schedPlans: nextPlans })
    }, settingsFile)
    if (!saved.ok) {
      schedLog('once plan could not be disabled: ' + (saved.error.code ?? saved.error.name))
      return false
    }
    if (changed) syncScheduleTimer(scheduleConfigOf(saved.value))
    return changed
  }

  function sweepFinishedOncePlans(config) {
    const activeKeys = new Set()
    if (schedState.pendingWait?.key) activeKeys.add(schedState.pendingWait.key)
    if (schedState.postpone?.key) activeKeys.add(schedState.postpone.key)
    for (const plan of Array.isArray(config.plans) ? config.plans : []) {
      if (!plan.enabled || plan.repeat !== 'once') continue
      const key = 'plan:' + plan.id
      if (activeKeys.has(key)) continue
      if (schedState.fired.has(planFiredKey(plan, plan.date))) {
        disableOncePlanIfMatching(key, scheduleRule(config, key))
      }
    }
  }

  function scheduleClockContext(config) {
    const pending = schedState.postpone
    const matches = pending !== null && postponeMatches(config, pending)
    const nowMs = Date.now()
    const expired = matches && (pending.untilMs < hostStartedAtMs || nowMs - pending.untilMs > schedDailyWindowMs)
    return {
      nowMs,
      startedAtMs: hostStartedAtMs,
      lastAutoRestartMs: schedState.lastAutoRestartMs,
      intervalAfterMs: schedState.intervalAfter?.rule === scheduleRule(config, 'hours') ? schedState.intervalAfter.at : 0,
      fired: schedState.fired,
      postpone: matches && !expired ? pending : null,
      missedPostpone: expired ? pending : null,
      shutdownWait: schedState.pendingWait?.kind === 'shutdown' && schedState.pendingWait.rule === scheduleRule(config, schedState.pendingWait.key)
        ? schedState.pendingWait : null,
    }
  }

  const scheduleSession = randomUUID()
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

  function scheduleNextView(next, config) {
    const plan = planByKey(config, next.key)
    const force = typeof effectiveScheduleForce === 'function'
      ? effectiveScheduleForce(config, next.key)
      : (typeof plan?.force === 'boolean' ? plan.force : config?.force === true)
    return {
      occurrence: occurrenceOf(next, config),
      waitingForIdle: Number.isFinite(next.sinceMs),
      key: next.key,
      kind: next.kind,
      source: next.source,
      force,
      at: new Date(next.at).toISOString(),
      inMs: Math.max(0, next.at - Date.now()),
      remainSec: Math.max(0, Math.ceil((next.at - Date.now()) / 1000)),
      imminent: config.warn && next.at - Date.now() <= schedWarnLeadMs,
      ...(plan ? {
        label: plan.label ?? '',
        repeat: plan.repeat,
        every: plan.every,
        unit: plan.unit,
        date: plan.date,
        time: plan.time,
        ...(Array.isArray(plan.weekdays) ? { weekdays: plan.weekdays } : {}),
      } : {}),
    }
  }

  function scheduleRecord(kind, plannedAt) {
    const key = localDateOf(plannedAt) + ' ' + new Date(plannedAt).toTimeString().slice(0, 5)
    return { key, kind, plannedAt }
  }

  let schedTimer
  let lastScheduleConfig = scheduleConfigOf(startupSettings ?? {})

  function syncScheduleTimer(schedule) {
    lastScheduleConfig = schedule
    if (isDisposed() || !enabled || scheduleUnavailable || (!hasEnabledSchedule(schedule) && !scheduleRollbackFailed)) {
      if (schedTimer !== undefined) globalThis.clearInterval(schedTimer)
      schedTimer = undefined
      return
    }
    if (schedTimer !== undefined) return
    schedTimer = globalThis.setInterval?.(() => scheduleTick().catch(error => {
      console.error('scheduled action failed:', error.code ?? error.name)
    }), schedTickMs)
    schedTimer?.unref?.()
  }

  function scheduleOutcome(item, failure = null, anchors = null) {
    const record = scheduleRecord(item.kind, item.at)
    if (failure !== null) {
      const missed = [...schedState.missed, { ...record, reason: failure }]
      if (!saveSchedState({ ...anchors, pendingWait: null, missed }) && anchors) {
        missed[missed.length - 1].reason = 'rollback-failed'
        Object.assign(schedState, anchors, { pendingWait: null, missed: missed.slice(-20) })
        scheduleRollbackFailed = !saveSchedState()
        if (scheduleRollbackFailed) syncScheduleTimer(lastScheduleConfig)
      }
      disableOncePlanIfMatching(item.key, item.rule)
    } else if (item.key !== 'hours') {
      const actualAt = Date.now()
      saveSchedState({ lastFire: { ...record, actualAt, driftMs: actualAt - item.at } })
    }
  }

  function reconcilePendingSchedule(schedule) {
    if (!enabled || scheduleUnavailable) return
    const changes = {}
    const item = schedState.pendingWait
    if (item && item.rule !== scheduleRule(schedule, item.key)) {
      if (restartService.preparing() && restartService.getRequest().scheduled) {
        restartService.finishRequest('cancelled', '定时规则已停用或改变，已取消本次等待。')
      }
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

  async function checkScheduledClose(item, config, now) {
    if (now - item.sinceMs >= waitMaxMs) {
      scheduleOutcome(item, 'idle-timeout')
      schedLog('scheduled shutdown gave up waiting for idle')
      return
    }
    const forceRun = typeof effectiveScheduleForce === 'function'
      ? effectiveScheduleForce(config, item.key)
      : config.force === true
    const guard = guardSnapshot(ctx, profileDir)
    if (shutdownGate(guard, item.sinceMs, now, forceRun) === 'wait') {
      return { status: 202, body: { ok: true, waiting: true } }
    }
    const result = await scheduleExecution({ force: forceRun, stopOnly: true })
    if (result.body.waiting) return result
    scheduleOutcome(item, result.body.ok ? null : (result.status === 500 ? 'failed' : 'blocked'))
    if (result.body.ok) disableOncePlanIfMatching(item.key, item.rule)
    schedLog(result.body.ok ? 'scheduled shutdown handed off' : 'scheduled shutdown not accepted: ' + result.body.error)
    return result
  }

  async function scheduleTick() {
    if (isDisposed() || !enabled || scheduleUnavailable) return
    if (scheduleRollbackFailed) {
      if (!saveSchedState()) return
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
    const breakerOn = config.on.hours || config.on.restartAt || config.plans.some((p) => p.enabled && p.kind === 'restart')
    const hasShutdown = config.on.shutdownAt || config.plans.some((p) => p.enabled && p.kind === 'shutdown')
    if (!breakerOn && !hasShutdown) return

    const now = Date.now()
    const breakerCfg = config.breaker ?? { enabled: true, max: schedBreakerMax, windowMin: Math.round(schedBreakerWindowMs / 60_000) }
    const breakerWindowMs = breakerCfg.windowMin * 60_000
    schedState.hits = schedState.hits.filter((t) => now - t < breakerWindowMs)
    if (breakerOn && breakerCfg.enabled !== false && schedState.hits.length >= breakerCfg.max) {
      const saved = writeSettingsChecked(current => {
        const curCfg = scheduleConfigOf(current)
        const patch = { schedHoursOn: false, schedRestartAtOn: false }
        if (curCfg.plans.some((p) => p.enabled && p.kind === 'restart')) {
          patch.schedPlans = curCfg.plans.map((p) => (p.kind === 'restart' ? { ...p, enabled: false } : p))
        }
        return schedulePatch(current, patch)
      }, settingsFile)
      if (!saved.ok) {
        schedLog('scheduled restart blocked; cannot persist breaker settings: ' + (saved.error.code ?? saved.error.name))
        return
      }
      reconcilePendingSchedule(scheduleConfigOf(saved.value))
      saveSchedState({ hits: [] })
      schedLog('scheduled restart disabled by breaker: ' + String(breakerCfg.max) + ' automatic restarts within ' + String(breakerCfg.windowMin) + ' minutes')
      return
    }

    const request = restartService.getRequest()
    restartService.requestSnapshot(request?.state === 'executing' ? restartService.restartState() : null)
    if (restartService.hasActiveRequest() || restartService.getPriority() > 0) return

    sweepFinishedOncePlans(config)

    const clock = scheduleClockContext(config)
    if (clock.missedPostpone !== null) {
      const { key, kind, rule, untilMs } = clock.missedPostpone
      const reason = untilMs < hostStartedAtMs ? 'app-not-running' : 'window-passed'
      const missed = [...schedState.missed, { ...scheduleRecord(kind, untilMs), reason }]
      const changes = { postpone: null, missed }
      if (key === 'hours') changes.intervalAfter = { rule: scheduleRule(config, key), at: now + config.restartHours * 3_600_000 }
      if (saveSchedState(changes)) disableOncePlanIfMatching(key, rule)
      return
    }
    if (sweepService.isRunning() && nextScheduleOf(config, clock)?.at <= now) {
      restartService.enterPriority()
      try {
        const activeSweep = sweepService.cancelActive()
        if (activeSweep !== null) await activeSweep
      } finally { restartService.leavePriority() }
      return scheduleTick()
    }
    if (clock.shutdownWait !== null) return checkScheduledClose(clock.shutdownWait, config, now)

    const fired = new Set(schedState.fired)
    const missedNow = []
    const decision = scheduleDecision(config, { ...clock, fired, missed: missedNow })
    const changes = { fired }
    if (missedNow.length > 0) changes.missed = [...schedState.missed, ...missedNow]
    if (decision.action === null) {
      if (missedNow.length > 0) {
        saveSchedState(changes)
        sweepFinishedOncePlans(config)
      }
      return
    }

    if (decision.key !== null) fired.add(decision.key)
    const postponed = decision.reason === 'postponed'
    if (postponed) changes.postpone = null
    const interval = postponed ? clock.postpone.key === 'hours' : decision.reason === 'scheduled-every'
    if (interval) changes.intervalAfter = { rule: scheduleRule(config, 'hours'), at: now + config.restartHours * 3_600_000 }
    const isPlan = !postponed && decision.reason === 'scheduled-plan'
    const at = postponed ? clock.postpone.untilMs
      : isPlan ? decision.plannedAt
        : decision.key !== null ? localTimeOf(...decision.key.split(' ')) : intervalAt(config, clock)
    const key = postponed ? clock.postpone.key
      : isPlan ? decision.planKey
        : decision.action === 'shutdown' ? 'shutdownAt' : interval ? 'hours' : 'restartAt'
    const source = postponed ? 'postponed' : isPlan ? 'plan' : interval ? 'every' : 'daily'
    const forceRun = typeof effectiveScheduleForce === 'function'
      ? effectiveScheduleForce(config, key)
      : config.force === true
    const scheduled = { key, kind: decision.action, at, rule: scheduleRule(config, key), sinceMs: now, source }
    changes.pendingWait = forceRun ? null : scheduled
    if (!saveSchedState(changes)) return
    if (missedNow.length > 0) sweepFinishedOncePlans(config)
    if (decision.action === 'shutdown') return checkScheduledClose(scheduled, config, now)
    const occurrence = occurrenceOf(scheduled, config)
    const result = await restartService.scheduleOnce({ ...scheduledRestartOptions(forceRun), scheduled: { ...scheduled, occurrence } })
    if (!result.body.ok && restartService.getRequest()?.scheduled?.occurrence !== occurrence) {
      scheduleOutcome(scheduled, result.status === 500 ? 'failed' : 'blocked')
    } else if (forceRun && result.body.ok) {
      disableOncePlanIfMatching(scheduled.key, scheduled.rule)
    }
    schedLog('scheduled restart request -> ' + result.status + (forceRun ? ' (forced)' : ''))
  }

  function restorePendingWait(startupSchedule) {
    if (enabled && !scheduleUnavailable && schedState.pendingWait) {
      const item = schedState.pendingWait
      const elapsed = Date.now() - item.sinceMs
      if (elapsed < 0 || elapsed >= waitMaxMs || item.rule !== scheduleRule(startupSchedule, item.key)) {
        const reason = elapsed >= waitMaxMs
          ? 'expired-while-closed'
          : item.rule !== scheduleRule(startupSchedule, item.key)
            ? 'rule-changed'
            : 'host-restarted'
        scheduleOutcome(item, reason)
      } else if (item.kind === 'restart') {
        restartService.setRequest(restartService.waitingRestart(item, item.sinceMs, countdownSeconds(startupSettings)))
        if (item.paused) restartService.pauseRequest('重启前的确认尚未完成，请重新选择。')
        restartService.armRequest()
      }
    }
  }

  function dispose() {
    if (schedTimer !== undefined) globalThis.clearInterval(schedTimer)
  }

  return {
    getState: () => schedState,
    isUnavailable: () => scheduleUnavailable,
    isRollbackFailed: () => scheduleRollbackFailed,
    getOfferedOccurrences: () => offeredOccurrences,
    schedLog,
    readScheduleSettings,
    saveSchedState,
    postponeMatches,
    scheduleClockContext,
    rememberOfferedOccurrences,
    occurrenceOf,
    scheduleNextView,
    scheduleRecord,
    scheduleOutcome,
    reconcilePendingSchedule,
    scheduleTick,
    syncScheduleTimer,
    restorePendingWait,
    disableOncePlanIfMatching,
    dispose,
  }
}
