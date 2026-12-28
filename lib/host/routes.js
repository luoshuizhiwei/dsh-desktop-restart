/**
 * 宿主 HTTP 路由与斜杠命令注册服务。
 * 封装 admitSettingsWrite、settingsHandler 与全部 7 组 webServer 路由及 /restart-desktop 命令。
 */

/**
 * 创建宿主路由与命令注册服务。
 * @param {object} deps - 依赖与服务实例。
 */
export function createHostRoutes(deps) {
  const {
    ctx,
    config,
    enabled,
    target,
    platformAuth,
    checkPlatform,
    profileDir,
    profileId,
    stateDir,
    settingsFile,
    settingsMigrated,
    settingsMigrationError,
    menuTraceEnabled,
    pluginVersion,
    historyLimit,
    minOrphanAgeMs,
    waitPollMs,
    waitMaxMs,
    schedPostponeMinutes,
    routes,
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
    guardSnapshot,
    countdownSeconds,
    warnExpireSeconds,
    ignoreSubagentsOf,
    showToastsOf,
    authCookieHealth,
    restartService,
    sweepService,
    scheduleService,
    diagnosticsService,
    settingsWriter,
  } = deps

  const { admitSettingsWrite, settingsHandler } = settingsWriter

  const diagnosticsHandler = (req, res) => {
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
      send(200, { ok: true, text: diagnosticsService.diagnosticsText(fence) })
    } catch (error) { send(500, { ok: false, error: String(error?.code ?? error?.name ?? 'failed') }) }
  }

  const statusHandler = (req, res) => {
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
      send(403, { ok: false, error: '状态查询只接受来自本机页面的请求' })
      return
    }
    const paramsEarly = new URL(req.url, 'http://localhost').searchParams
    if (paramsEarly.get('recoveryOnly') === '1') {
      const op = restartMark === null ? null : readEffectiveOp(restartMark.restartId, profileId)
      const eligible = isRecoveryEligible(op, profileId, process.pid)
      send(200, { ok: true, recoveryId: eligible ? restartMark.restartId : null })
      return
    }
    const settings = readSettings(settingsFile)
    const guard = guardSnapshot(ctx, profileDir, settings)
    const fence = platformAuth ? checkPlatform(req) : { available: false, verdict: null, error: null }
    const restartOp = restartService.restartState()
    const request = restartService.requestSnapshot(restartOp)
    const restartRequest = restartService.getRequest()
    const storedEntries = persistedEntriesOf(settings)
    const schedule = scheduleConfigOf(settings)
    const clock = scheduleService.scheduleClockContext(schedule)
    const schedState = scheduleService.getState()
    const scheduleUnavailable = scheduleService.isUnavailable()
    const upcoming = !enabled || scheduleUnavailable ? []
      : restartRequest?.state === 'waiting' && restartRequest.scheduled ? [scheduleService.scheduleNextView(restartRequest.scheduled, schedule)]
        : restartService.hasActiveRequest() ? [] : nextScheduleList(schedule, clock).map(item => scheduleService.scheduleNextView(item, schedule))
    if (upcoming.length > 0) scheduleService.rememberOfferedOccurrences(upcoming)
    const historyNow = restartHistoryCached(stateDir, historyLimit, profileId)
    let notifications
    const noticeError = notices.ensure(restartOp)
    if (restartOp !== null && restartOp.result === 'ok' && typeof restartOp.startedAt === 'string') {
      try { notices.supersede(restartOp.startedAt, restartOp.id) } catch { /* 结案失败不该拖累状态返回 */ }
      try { notices.markRead(`notice-${profileId}-${restartOp.id}-unknown`) } catch { /* 没有该诊断就算了 */ }
    }
    try { notifications = { items: notices.list(), error: noticeError } }
    catch { notifications = { items: [], error: { code: 'notice-read-failed' } } }
    send(200, {
      version: pluginVersion,
      menuTraceEnabled,
      serverNow: Date.now(),
      requestExpiry: true,
      recoveryId: restartMark !== null && isRecoveryEligible(readEffectiveOp(restartMark.restartId, profileId), profileId, process.pid)
        ? restartMark.restartId : null,
      desktop: target !== null,
      enabled: enabled && (!platformAuth || (fence.available && fence.error === null)),
      platformAuth: { enforced: platformAuth, available: fence.available, verdict: fence.verdict, error: fence.error },
      waiting: restartService.preparing() ? { since: new Date(restartRequest.since).toISOString(), pollMs: waitPollMs, maxMs: waitMaxMs } : null,
      restartRequest: request,
      notifications,
      settingsMigrationError,
      settingsMigrated,
      countdownSeconds: countdownSeconds(settings),
      warnExpireSeconds: warnExpireSeconds(settings),
      authCookie: authCookieHealth(settings),
      restartOp,
      restartBusy: restartOp?.busy === true,
      historyCount: historyNow.count,
      historyStats: historyNow.stats,
      historyItems: historyNow.items,
      schedule,
      scheduleUnavailable,
      scheduleRollbackFailed: scheduleService.isRollbackFailed(),
      scheduleNext: upcoming[0] ?? null,
      scheduleNextAll: upcoming,
      // 2026-12-28：间隔重启被「取消本次」顺延后的时刻（仅在顺延仍有效时给 ISO 字符串），界面据此给「恢复原计划」入口。
      scheduleIntervalDeferred: clock.intervalAfterMs > 0 ? new Date(clock.intervalAfterMs).toISOString() : null,
      schedulePostponed: clock.postpone === null ? null : {
        kind: clock.postpone.kind,
        until: new Date(clock.postpone.untilMs).toISOString(),
      },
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
        details: {
          turns: Array.isArray(guard.tasks.runningNames) ? guard.tasks.runningNames.slice(0, 5) : [],
          jobs: Array.isArray(guard.tasks.jobNames) ? guard.tasks.jobNames.slice(0, 5) : [],
          sessions: Array.isArray(guard.tasks.runningSessions)
            ? guard.tasks.runningSessions.filter((item) => item.id !== '' && item.title !== '').slice(0, 5).map((item) => ({ id: item.id, title: item.title.slice(0, 120) }))
            : [],
        },
        installs: { active: guard.installs.active, running: guard.installs.running },
      },
      entries: readEntries(config, storedEntries ?? {}),
      entriesStored: storedEntries !== null,
      entriesSavedKeys: Object.keys(storedEntries ?? {}),
      hideContact: settings.hideContact === true,
      hideContactStored: typeof settings.hideContact === 'boolean',
      hideNodeInspector: settings.hideNodeInspector === true,
      hideNodeInspectorStored: typeof settings.hideNodeInspector === 'boolean',
      ignoreSubagents: ignoreSubagentsOf(settings),
      ignoreSubagentsStored: typeof settings.ignoreSubagents === 'boolean',
      showToasts: showToastsOf(settings),
      showToastsStored: typeof settings.showToasts === 'boolean',
      platform: process.platform,
      sweep: {
        running: sweepService.isRunning(), enabled: sweepService.sweepEnabled(settings), last: sweepService.getLast(), minAgeHours: minOrphanAgeMs / 3_600_000,
      },
      sweepDelete: sweepService.sweepDeleteEnabled(settings),
    })
  }

  const scheduleHandler = (req, res) => {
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
    if (!enabled || scheduleService.isUnavailable()) {
      send(503, { ok: false, error: '自动定时已暂停，未修改计划' })
      return
    }
    const url = new URL(req.url, 'http://127.0.0.1')
    const action = url.searchParams.get('action')
    if (action !== 'postpone' && action !== 'skip') {
      send(400, { ok: false, error: 'action must be postpone or skip' })
      return
    }
    const settings = scheduleService.readScheduleSettings()
    if (settings === null) {
      send(503, { ok: false, error: '无法核对当前定时，未修改计划' })
      return
    }
    const schedConfig = scheduleConfigOf(settings)
    const next = nextScheduleOf(schedConfig, scheduleService.scheduleClockContext(schedConfig))
    const occurrence = url.searchParams.get('occurrence')
    if (!restartService.hasActiveRequest() && !next && action === 'skip' && occurrence && scheduleService.getOfferedOccurrences().includes(occurrence)) {
      send(200, { ok: true, alreadyEnded: true })
      return
    }
    if (restartService.hasActiveRequest() || next === null || occurrence !== scheduleService.occurrenceOf(next, schedConfig)) {
      send(409, { ok: false, error: '这次定时已变化或结束，请刷新后再试' })
      return
    }
    const fired = new Set(scheduleService.getState().fired)
    const plan = next.source === 'plan' ? planByKey(schedConfig, next.key) : null
    if (next.source === 'daily') fired.add(localDateOf(next.at) + ' ' + schedConfig[next.key])
    else if (plan !== null) fired.add(planFiredKey(plan, localDateOf(next.at), plan.time))
    const changes = { fired, postpone: null, pendingWait: null }
    if (action === 'postpone') {
      const raw = Number(url.searchParams.get('minutes'))
      const minutes = Number.isFinite(raw) && raw >= 5 && raw <= 240 ? Math.round(raw) : schedPostponeMinutes
      changes.postpone = { key: next.key, kind: next.kind, rule: scheduleRule(schedConfig, next.key), untilMs: Math.max(Date.now(), next.at) + minutes * 60_000 }
      if (!scheduleService.saveSchedState(changes)) {
        send(500, { ok: false, error: '推迟未保存，原定时仍然有效' })
        return
      }
      scheduleService.schedLog('scheduled ' + next.kind + ' postponed by ' + String(minutes) + ' minutes')
      send(200, { ok: true, postponedUntil: new Date(changes.postpone.untilMs).toISOString(), minutes })
      return
    }
    if (next.key === 'hours') changes.intervalAfter = { rule: scheduleRule(schedConfig, 'hours'), at: Math.max(Date.now(), next.at) + schedConfig.restartHours * 3_600_000 }
    if (!scheduleService.saveSchedState(changes)) {
      send(500, { ok: false, error: '取消未保存，原定时仍然有效' })
      return
    }
    if (plan !== null && plan.repeat === 'once') {
      scheduleService.disableOncePlanIfMatching(next.key, scheduleRule(schedConfig, next.key))
    }
    scheduleService.schedLog('scheduled ' + next.kind + ' skipped for this occurrence')
    send(200, { ok: true, skipped: true })
  }

  const historyHandler = (req, res) => {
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
      const history = restartHistory(stateDir, limit, profileId)
      send(200, { ok: true, ...history })
    } catch {
      send(500, { ok: false, error: 'history-unavailable' })
    }
  }

  const restartHandler = async (req, res) => {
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
      send(400, { ok: false, error: 'expiresAt 必须为毫秒时间戳' })
      return
    }
    if (expiry !== null && Date.now() >= Number(expiry)) {
      send(408, { ok: false, error: '提交已过有效期，没有接受本次重启请求。' })
      return
    }
    if (cancelWaitRequested(req.url)) {
      const result = restartService.cancelRequest(params.has('request') ? params.get('request') : undefined)
      send(result.status, result.body)
      return
    }
    const { status, body } = await restartService.scheduleOnce({
      expiresAt: expiry === null ? undefined : Number(expiry),
      force: forceRequested(req.url),
      wait: shouldWaitForIdle(req.url),
      turnOnly: turnWaitRequested(req.url),
      choice: params.has('choice') ? params.get('choice') : undefined,
      ask: params.has('ask') ? params.get('ask') : undefined,
      request: params.has('request') ? params.get('request') : undefined,
    })
    send(status, body)
  }

  function registerRoutes() {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: routes.diagnostics,
      handler: diagnosticsHandler,
    }), 'dsh-desktop-restart: diagnostics route')

    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: routes.status,
      handler: statusHandler,
    }), 'dsh-desktop-restart: status route')

    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: routes.sweep,
      handler: settingsHandler,
    }), 'dsh-desktop-restart: sweep route')

    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: routes.prefs,
      handler: settingsHandler,
    }), 'dsh-desktop-restart: prefs route')

    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: routes.schedule,
      handler: scheduleHandler,
    }), 'dsh-desktop-restart: schedule route')

    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: routes.history,
      handler: historyHandler,
    }), 'dsh-desktop-restart: history route')

    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: routes.restart,
      handler: restartHandler,
    }), 'dsh-desktop-restart: restart route')
  }

  function registerCommands() {
    if (readEntries(config).command) ctx.inject(['commands'], (commandCtx) => {
      commandCtx.effect(() => commandCtx.commands.register({
        name: 'restart-desktop',
        description: '重启整个 DeepSeek Harness 桌面应用',
        handler: async (invocation) => {
          const rawInput = typeof invocation?.rawInput === 'string' ? invocation.rawInput : ''
          const trimmed = rawInput.trim()
          const force = /(?:^|\s)--force(?:\s|$)/u.test(trimmed)
          const wait = !force && !/(?:^|\s)--now(?:\s|$)/u.test(trimmed)
          const { status, body } = await restartService.scheduleOnce({ force, wait })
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
  }

  return { admitSettingsWrite, registerRoutes, registerCommands }
}
