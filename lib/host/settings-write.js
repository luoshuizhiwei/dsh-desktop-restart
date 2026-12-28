/**
 * 设置写入准入与 /api/prefs + /api/sweep 处理器服务。
 * 按子职责拆分为独立小处理器，保持所有状态码、字段校验、合并与回执语义完全不变。
 */

/**
 * 创建设置写入与准入服务。
 * @param {object} deps - 依赖与服务实例。
 */
export function createSettingsWriter(deps) {
  const {
    ctx,
    config,
    platformAuth,
    checkPlatform,
    profileId,
    stateDir,
    settingsFile,
    settingsMigrationError,
    menuTraceEnabled,
    menuTracePath,
    entryKeys,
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
    schedDailyWindowMs,
    schedMaxPlans,
    countdownSeconds,
    warnExpireSeconds,
    ignoreSubagentsOf,
    showToastsOf,
    authCookieHealth,
    restartService,
    sweepService,
    scheduleService,
  } = deps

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

  function handleMenuTrace(params, send) {
    if (!menuTraceEnabled) { send(404, { ok: false }); return }
    const raw = params.get('menuTrace')
    if (raw.length > 2500) { send(413, { ok: false }); return }
    try {
      const input = JSON.parse(raw)
      if (!/^\d+-\d+$/u.test(input.id) || !Array.isArray(input.events) || input.events.length > 8) { send(400, { ok: false }); return }
      const token = value => typeof value === 'string' && /^[a-z0-9-]{1,64}$/u.test(value) ? value : null
      const events = input.events.map(event => ({
        at: Number(event.at), type: token(event.type), outcome: token(event.outcome),
        expanded: event.expanded === 'true' ? 'true' : event.expanded === 'false' ? 'false' : null,
        connected: event.connected === true, menus: Math.min(100, Math.max(0, Number(event.menus) || 0)),
        menuitem: event.menuitem === true, viewport: event.viewport === true,
        bodyDeliveries: Math.min(10000, Math.max(0, Number(event.bodyDeliveries) || 0)),
        bodyRecords: Math.min(10000, Math.max(0, Number(event.bodyRecords) || 0)),
        injected: event.injected === true, first: event.first === true,
        visibility: event.visibility === 'visible' ? 'visible' : event.visibility === 'hidden' ? 'hidden' : null,
      }))
      const saved = existsSync(menuTracePath) ? JSON.parse(readFileSync(menuTracePath, 'utf8')) : { schema: 1, sessions: [] }
      if (!Array.isArray(saved.sessions)) { send(500, { ok: false }); return }
      let session = saved.sessions.find(item => item.id === input.id)
      if (!session) { session = { id: input.id, startedAt: new Date(Number(input.startedAt)).toISOString(), events: [] }; saved.sessions.push(session) }
      session.endReason = token(input.endReason)
      session.events.push(...events)
      session.events = session.events.slice(0, 80)
      saved.sessions = saved.sessions.slice(-50)
      mkdirSync(stateDir, { recursive: true })
      const written = writeJsonAtomic(menuTracePath, saved)
      send(written ? 200 : 500, { ok: written })
    } catch (error) { console.error('menu trace record failed:', error.code ?? error.name); send(500, { ok: false }) }
  }

  function handlePanelProbe(params, send) {
    try {
      const detail = String(params.get('panelProbe') ?? '').slice(0, 200).replace(/[\r\n\t]/gu, ' ')
      mkdirSync(stateDir, { recursive: true })
      appendCappedLog(join(stateDir, 'panel-probe.log'), `${new Date().toISOString()} ${detail}\n`)
      send(200, { ok: true })
    } catch (error) { send(500, { ok: false, error: String(error?.code ?? error?.name ?? 'write-failed') }) }
  }

  function handleClientTiming(params, send) {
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
      mkdirSync(stateDir, { recursive: true })
      appendCappedLog(join(stateDir, 'client-timing.log'), line)
      send(200, { ok: true })
    } catch (error) { send(500, { ok: false, error: String(error?.code ?? error?.name ?? 'write-failed') }) }
  }

  function handleClientReady(params, send) {
    const id = params.get('clientReady')
    if (restartMark === null || id !== restartMark.restartId) {
      send(409, { ok: false, error: '本次客户端恢复凭据不匹配' })
      return
    }
    const op = readEffectiveOp(id, profileId)
    if (op === null || (op.profileId !== undefined && op.profileId !== profileId) || op.readyHostPid !== process.pid) {
      send(409, { ok: false, error: '本次宿主恢复尚未确认' })
      return
    }
    const hostReadyMs = Date.parse(op.hostReadyAt ?? '')
    if (!Number.isFinite(hostReadyMs)) {
      send(409, { ok: false, error: '本次宿主恢复时间无效' })
      return
    }
    const opStartMs = Date.parse(op.startedAt ?? '')
    if (Number.isFinite(opStartMs) && hostReadyMs < opStartMs) {
      send(409, { ok: false, error: '本次宿主恢复时间早于操作开始时刻' })
      return
    }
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
      restartService.syncEffectiveOpState(id, effective)
    }
    send(saved ? 200 : 500, { ok: saved })
  }

  function handleClearOp(send) {
    const state = opState.currentOp === null ? opState.lastOp : restartService.restartState()
    if (state?.reason === 'record-missing') {
      const lockPid = restartService.restartLockPid()
      if (lockPid !== null && restartService.probePid(lockPid) === 'present') {
        send(409, { ok: false, error: '重启锁仍被活动进程持有，无法清除', cleared: false, restartOp: state })
        return
      }
      const cleared = opState.lastOp !== null || opState.currentOp !== null
      opState.lastOp = null
      opState.currentOp = null
      opState.opRegistry.delete(profileId)
      opState.opMissingSince.clear()
      send(200, { ok: true, cleared })
      return
    }
    if (opState.currentOp !== null || state?.busy === true) {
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
    const cleared = opState.lastOp !== null
    opState.lastOp = null
    opState.opMissingSince.clear()
    send(200, { ok: true, cleared })
  }

  function handleEntriesImport(importParam, hideImportParam, send) {
    let imported = null
    if (importParam !== null) {
      try { imported = JSON.parse(importParam) } catch { send(400, { ok: false, error: 'entriesImport 必须是合法 JSON' }); return }
      if (imported === null || typeof imported !== 'object' || Array.isArray(imported)) { send(400, { ok: false, error: 'entriesImport 必须是对象' }); return }
      for (const key of Object.keys(imported)) {
        if (!entryKeys.includes(key) || key === 'command') { send(400, { ok: false, error: 'entriesImport 含未知入口：' + key }); return }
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
      sweepDelete: sweepService.sweepDeleteEnabled(),
    })
  }

  function handleEntryAndHideWrites(params, send) {
    const entryWrites = entryKeys.filter((key) => params.get('entry-' + key) !== null)
    const rawEntryParams = [...params.keys()].filter((key) => key.startsWith('entry-'))
    const duplicateEntry = rawEntryParams.find((key, index) => rawEntryParams.indexOf(key) !== index)
    if (duplicateEntry !== undefined) { send(400, { ok: false, error: '重复的设置键：' + duplicateEntry }); return true }
    const unknownEntry = rawEntryParams.find((key) => !entryKeys.includes(key.slice(6)))
    if (unknownEntry !== undefined) { send(400, { ok: false, error: '未知入口：' + unknownEntry.slice(6) }); return true }
    const importParam = params.get('entriesImport')
    const hideImportParam = params.get('hideContactImport')
    const hideInspectorParam = params.get('hideNodeInspector')
    const ignoreSubagentsParam = params.get('ignoreSubagents')
    const showToastsParam = params.get('showToasts')
    if (entryWrites.includes('command')) { send(400, { ok: false, error: 'command 入口由 config 控制，不接受写入' }); return true }
    const hasOtherParams = (allowedKeys) => {
      for (const key of params.keys()) {
        if (!allowedKeys.has(key)) return true
      }
      for (const key of allowedKeys) {
        if (params.getAll(key).length > 1) return true
      }
      return false
    }
    if (entryWrites.length > 1) {
      send(400, { ok: false, error: '一次请求只允许写入一个设置键' })
      return true
    }
    if (entryWrites.length === 1) {
      const key = entryWrites[0]
      if (hasOtherParams(new Set(['entry-' + key]))) {
        send(400, { ok: false, error: '一次请求只允许写入一个设置键' })
        return true
      }
      const value = params.get('entry-' + key)
      if (value !== '0' && value !== '1') { send(400, { ok: false, error: 'entry preference must be 0 or 1' }); return true }
      const saved = writeSettingsChecked(current => ({
        entries: { ...persistedEntriesOf(current), [key]: value === '1' },
      }), settingsFile)
      if (!saved.ok) { send(500, { ok: false, error: '设置写入失败' }); return true }
      send(200, { ok: true, entries: readEntries(config, saved.value.entries), entriesStored: true, sweepDelete: sweepService.sweepDeleteEnabled() })
      return true
    }
    if (importParam !== null || hideImportParam !== null) {
      if (hasOtherParams(new Set(['entriesImport', 'hideContactImport']))) {
        send(400, { ok: false, error: '一次请求只允许写入一个设置键' })
        return true
      }
      handleEntriesImport(importParam, hideImportParam, send)
      return true
    }
    const hideContactParam = params.get('hideContact')
    if (hideContactParam !== null) {
      if (hasOtherParams(new Set(['hideContact']))) {
        send(400, { ok: false, error: '一次请求只允许写入一个设置键' })
        return true
      }
      if (hideContactParam !== '0' && hideContactParam !== '1') { send(400, { ok: false, error: 'hideContact preference must be 0 or 1' }); return true }
      const savedHide = writeSettingsChecked({ hideContact: hideContactParam === '1' }, settingsFile)
      if (!savedHide.ok) { send(500, { ok: false, error: '设置写入失败' }); return true }
      send(200, { ok: true, hideContact: savedHide.value.hideContact === true, hideContactStored: typeof savedHide.value.hideContact === 'boolean' })
      return true
    }
    if (hideInspectorParam !== null) {
      if (hasOtherParams(new Set(['hideNodeInspector']))) {
        send(400, { ok: false, error: '一次请求只允许写入一个设置键' })
        return true
      }
      if (hideInspectorParam !== '0' && hideInspectorParam !== '1') { send(400, { ok: false, error: 'hideNodeInspector preference must be 0 or 1' }); return true }
      const savedInspector = writeSettingsChecked({ hideNodeInspector: hideInspectorParam === '1' }, settingsFile)
      if (!savedInspector.ok) { send(500, { ok: false, error: '设置写入失败' }); return true }
      send(200, { ok: true, hideNodeInspector: savedInspector.value.hideNodeInspector === true, hideNodeInspectorStored: typeof savedInspector.value.hideNodeInspector === 'boolean' })
      return true
    }
    if (ignoreSubagentsParam !== null) {
      if (hasOtherParams(new Set(['ignoreSubagents']))) {
        send(400, { ok: false, error: '一次请求只允许写入一个设置键' })
        return true
      }
      if (ignoreSubagentsParam !== '0' && ignoreSubagentsParam !== '1') { send(400, { ok: false, error: 'ignoreSubagents preference must be 0 or 1' }); return true }
      const savedSubagents = writeSettingsChecked({ ignoreSubagents: ignoreSubagentsParam === '1' }, settingsFile)
      if (!savedSubagents.ok) { send(500, { ok: false, error: '设置写入失败' }); return true }
      send(200, { ok: true, ignoreSubagents: ignoreSubagentsOf(savedSubagents.value), ignoreSubagentsStored: typeof savedSubagents.value.ignoreSubagents === 'boolean' })
      return true
    }
    if (showToastsParam !== null) {
      if (hasOtherParams(new Set(['showToasts']))) {
        send(400, { ok: false, error: '一次请求只允许写入一个设置键' })
        return true
      }
      if (showToastsParam !== '0' && showToastsParam !== '1') { send(400, { ok: false, error: 'showToasts preference must be 0 or 1' }); return true }
      const savedToasts = writeSettingsChecked({ showToasts: showToastsParam === '1' }, settingsFile)
      if (!savedToasts.ok) { send(500, { ok: false, error: '设置写入失败' }); return true }
      send(200, { ok: true, showToasts: showToastsOf(savedToasts.value), showToastsStored: typeof savedToasts.value.showToasts === 'boolean' })
      return true
    }
    return false
  }

  /**
   * 2026-12-28（issue #11 收尾）：把旧的「每日定时重启 / 每日定时关闭」并进日历计划。
   *
   * 由设置页打开时触发（POST schedMigrateLegacy=1）。只有旧字段仍有值、且没有
   * 进行中的定时等待/推迟/重启请求时才迁移；否则返回 deferred，让旧的每日行继续显示可用。
   * 迁移时保留开关状态；今天已经触发过的旧规则把 fired 键一并带到新计划，避免重复触发。
   */
  function migrateLegacyDailyPlans() {
    let snapshot = null
    try {
      snapshot = readSettings(settingsFile, true)
    } catch {
      return { ok: false, status: 503, error: '无法读取当前设置，未执行迁移' }
    }
    const base = scheduleConfigOf(snapshot)
    const legacySpecs = [
      ['schedRestartAt', 'schedRestartAtOn', 'restart', 'legacy-restartAt'],
      ['schedShutdownAt', 'schedShutdownAtOn', 'shutdown', 'legacy-shutdownAt'],
    ]
    const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/u
    const validLegacy = legacySpecs.filter(([field]) => timeRe.test(String(snapshot?.[field] ?? '')))
    if (validLegacy.length === 0) return { ok: true, migrated: [], deferred: false, schedule: base }
    if (scheduleService.isUnavailable()) {
      return { ok: true, migrated: [], deferred: true, reason: 'schedule-unavailable', schedule: base }
    }
    if (scheduleService.isRollbackFailed()) {
      return { ok: true, migrated: [], deferred: true, reason: 'rollback-failed', schedule: base }
    }
    const st = scheduleService.getState()
    const legacyInFlight = (st.pendingWait !== null && (st.pendingWait.key === 'restartAt' || st.pendingWait.key === 'shutdownAt'))
      || (st.postpone !== null && (st.postpone.key === 'restartAt' || st.postpone.key === 'shutdownAt'))
      || restartService.hasActiveRequest() === true || restartService.getPriority() > 0
    if (legacyInFlight) return { ok: true, migrated: [], deferred: true, reason: 'in-flight', schedule: base }
    if (base.plans.length + validLegacy.length > schedMaxPlans) {
      return { ok: true, migrated: [], deferred: true, reason: 'plan-limit', schedule: base }
    }

    const today = localDateOf(Date.now())
    const plannedIds = []
    const usedIds = new Set(base.plans.map((p) => p.id))
    const planned = []
    for (const [field, flagKey, kind, baseId] of validLegacy) {
      const time = String(snapshot[field])
      const enabled = typeof snapshot?.[flagKey] === 'boolean' ? snapshot[flagKey] === true : true
      let id = baseId
      let n = 2
      while (usedIds.has(id)) { id = baseId + '-' + String(n); n += 1 }
      usedIds.add(id)
      const checked = normalizePlanInput({ id, enabled, kind, date: today, time, repeat: 'daily', every: 1, unit: 'day' }, { requireId: true, checkPastOnce: false })
      if (!checked.ok) continue
      planned.push({ field, flagKey, plan: checked.plan })
      plannedIds.push(id)
    }
    if (planned.length === 0) return { ok: true, migrated: [], deferred: false, schedule: base }

    // 先持久化携带的 fired 键（幂等且无副作用），失败则绝不清空旧字段，杜绝同一天重复触发。
    const fired = new Set(st.fired)
    let firedChanged = false
    for (const item of planned) {
      if (fired.has(today + ' ' + item.plan.time)) {
        const carried = planFiredKey(item.plan, today)
        if (!fired.has(carried)) {
          fired.add(carried)
          firedChanged = true
        }
      }
    }
    if (firedChanged && !scheduleService.saveSchedState({ fired })) {
      return { ok: false, status: 500, error: '定时状态写入失败，未执行迁移' }
    }

    let deferredReason = null
    const abortErr = new Error('migrate-abort')
    const saved = writeSettingsChecked((current) => {
      const cur = scheduleConfigOf(current)
      const curLegacy = legacySpecs.filter(([field]) => timeRe.test(String(current?.[field] ?? '')))
      if (curLegacy.length === 0) { deferredReason = 'already-migrated'; throw abortErr }
      if (cur.plans.length + curLegacy.length > schedMaxPlans) { deferredReason = 'plan-limit'; throw abortErr }
      // 确认并发期间计划 ID 未被占用，否则延后到下一轮重新分配，确保 fired 键与新计划一致。
      const curIds = new Set(cur.plans.map((p) => p.id))
      if (plannedIds.some((id) => curIds.has(id)) || curLegacy.length !== planned.length) {
        deferredReason = 'concurrent-change'
        throw abortErr
      }
      const nextPlans = [...cur.plans, ...planned.map((item) => item.plan)]
      const patch = { schedPlans: nextPlans }
      for (const item of planned) {
        if (String(current?.[item.field] ?? '') !== item.plan.time) {
          deferredReason = 'concurrent-change'
          throw abortErr
        }
        patch[item.field] = ''
        patch[item.flagKey] = false
      }
      return schedulePatch(current, patch)
    }, settingsFile)

    if (deferredReason === 'already-migrated') {
      return { ok: true, migrated: [], deferred: false, schedule: scheduleConfigOf(readSettings(settingsFile)) }
    }
    if (deferredReason !== null) {
      return { ok: true, migrated: [], deferred: true, reason: deferredReason, schedule: scheduleConfigOf(readSettings(settingsFile)) }
    }
    if (!saved.ok) return { ok: false, status: 500, error: '设置写入失败' }
    const schedule = scheduleConfigOf(saved.value)
    scheduleService.reconcilePendingSchedule(schedule)
    scheduleService.syncScheduleTimer(schedule)
    return { ok: true, migrated: planned.map((item) => ({ field: item.field, plan: item.plan })), deferred: false, schedule }
  }

  /**
   * 2026-12-28：清掉「间隔重启」被「取消本次」累计出来的顺延（intervalAfter）。
   * 只接受单独参数 schedResetInterval=1；清掉后下一次间隔从「启动满 N 小时 / 上次自动重启 + 4 小时」重新算。
   */
  function handleIntervalReset(params, send) {
    const reset = params.get('schedResetInterval')
    if (reset === null) return false
    const keys = [...params.keys()]
    if (reset !== '1' || keys.length !== 1) {
      send(400, { ok: false, error: 'schedResetInterval 只能单独使用且值为 1' })
      return true
    }
    if (scheduleService.isUnavailable()) {
      send(503, { ok: false, error: '定时状态不可用，未重置' })
      return true
    }
    const cleared = scheduleService.getState().intervalAfter !== null
    if (cleared && !scheduleService.saveSchedState({ intervalAfter: null })) {
      send(500, { ok: false, error: '定时状态写入失败，未重置' })
      return true
    }
    const schedule = scheduleConfigOf(readSettings(settingsFile) ?? {})
    if (cleared) scheduleService.syncScheduleTimer(schedule)
    send(200, { ok: true, cleared, schedule, countdownSeconds: countdownSeconds(), warnExpireSeconds: warnExpireSeconds() })
    return true
  }

  function handlePlanWrites(params, send) {
    const migrateLegacy = params.get('schedMigrateLegacy')
    if (migrateLegacy !== null) {
      const keys = [...params.keys()]
      if (migrateLegacy !== '1' || keys.length !== 1) {
        send(400, { ok: false, error: 'schedMigrateLegacy 只能单独使用且值为 1' })
        return true
      }
      const result = migrateLegacyDailyPlans()
      if (!result.ok) { send(result.status ?? 500, { ok: false, error: result.error }); return true }
      send(200, {
        ok: true,
        migrated: result.migrated,
        deferred: result.deferred === true,
        ...(result.reason ? { reason: result.reason } : {}),
        schedule: result.schedule,
        countdownSeconds: countdownSeconds(),
        warnExpireSeconds: warnExpireSeconds(),
      })
      return true
    }
    const planClearEnded = params.get('schedPlansClearEnded')
    if (planClearEnded !== null) {
      const keys = [...params.keys()]
      if (planClearEnded !== '1' || keys.length !== 1) {
        send(400, { ok: false, error: 'schedPlansClearEnded 只能单独使用且值为 1' })
        return true
      }
      const nowMs = Date.now()
      let removed = 0
      let noOp = false
      const abortErr = new Error('plan-clear-noop')
      const saved = writeSettingsChecked((current) => {
        const curCfg = scheduleConfigOf(current)
        const nextPlans = curCfg.plans.filter((p) => {
          if (p.repeat !== 'once' || p.enabled === true) return true
          const at = localTimeOf(p.date, p.time)
          if (at !== null && at + schedDailyWindowMs < nowMs) {
            removed += 1
            return false
          }
          return true
        })
        if (removed === 0) { noOp = true; throw abortErr }
        return schedulePatch(current, { schedPlans: nextPlans })
      }, settingsFile)
      if (noOp) {
        let schedule = null
        try { schedule = scheduleConfigOf(readSettings(settingsFile, true)) } catch { schedule = scheduleConfigOf(readSettings(settingsFile)) }
        send(200, { ok: true, removed: 0, schedule, countdownSeconds: countdownSeconds(), warnExpireSeconds: warnExpireSeconds() })
        return true
      }
      if (!saved.ok) {
        send(500, { ok: false, error: '设置写入失败' })
        return true
      }
      if (scheduleService.isRollbackFailed()) scheduleService.saveSchedState()
      const schedule = scheduleConfigOf(saved.value)
      scheduleService.reconcilePendingSchedule(schedule)
      send(200, { ok: true, removed, schedule, countdownSeconds: countdownSeconds(), warnExpireSeconds: warnExpireSeconds() })
      return true
    }
    const planSaveRaw = params.get('schedPlanSave')
    const planToggleId = params.get('schedPlanToggle')
    const planForceId = params.get('schedPlanForce')
    const planDeleteId = params.get('schedPlanDelete')
    const hasAny = planSaveRaw !== null || planToggleId !== null || planForceId !== null || planDeleteId !== null
    if (!hasAny) return false

    const allowedKeys = planSaveRaw !== null
      ? new Set(['schedPlanSave'])
      : planToggleId !== null
        ? new Set(['schedPlanToggle', 'schedPlanEnabled'])
        : planForceId !== null
          ? new Set(['schedPlanForce', 'schedPlanForceValue'])
          : new Set(['schedPlanDelete'])
    for (const key of params.keys()) {
      if (!allowedKeys.has(key)) {
        send(400, { ok: false, error: '一次请求只允许修改一条日历定时计划' })
        return true
      }
    }

    const finalize = (saved, extra = {}) => {
      if (!saved.ok) {
        send(500, { ok: false, error: '设置写入失败' })
        return
      }
      if (scheduleService.isRollbackFailed()) scheduleService.saveSchedState()
      const schedule = scheduleConfigOf(saved.value)
      scheduleService.reconcilePendingSchedule(schedule)
      send(200, { ok: true, schedule, countdownSeconds: countdownSeconds(), warnExpireSeconds: warnExpireSeconds(), ...extra })
    }

    if (planSaveRaw !== null) {
      if (planSaveRaw.length > 2048) {
        send(400, { ok: false, error: '定时计划内容过长' })
        return true
      }
      let parsed
      try { parsed = JSON.parse(planSaveRaw) }
      catch { send(400, { ok: false, error: 'schedPlanSave 必须是合法 JSON' }); return true }
      const checked = normalizePlanInput(parsed, { requireId: false, checkPastOnce: false })
      if (!checked.ok) {
        send(400, { ok: false, error: checked.error })
        return true
      }
      let errorOut = null
      let savedPlan = null
      const abortErr = new Error('plan-validation-abort')
      const saved = writeSettingsChecked((current) => {
        const curCfg = scheduleConfigOf(current)
        const existing = curCfg.plans.find((p) => p.id === checked.plan.id) ?? null
        const timeChanged = existing === null
          || existing.enabled !== checked.plan.enabled
          || existing.date !== checked.plan.date
          || existing.time !== checked.plan.time
          || existing.repeat !== checked.plan.repeat
        if (timeChanged) {
          const pastCheck = normalizePlanInput(checked.plan, { requireId: true, nowMs: Date.now(), checkPastOnce: true })
          if (!pastCheck.ok) { errorOut = { status: 400, error: pastCheck.error }; throw abortErr }
        }
        if (existing === null && curCfg.plans.length >= schedMaxPlans) {
          errorOut = { status: 400, error: `最多支持 ${schedMaxPlans} 条日历定时计划` }
          throw abortErr
        }
        savedPlan = checked.plan
        const nextPlans = existing === null
          ? [...curCfg.plans, checked.plan]
          : curCfg.plans.map((p) => (p.id === checked.plan.id ? checked.plan : p))
        return schedulePatch(current, { schedPlans: nextPlans })
      }, settingsFile)
      if (errorOut !== null) { send(errorOut.status, { ok: false, error: errorOut.error }); return true }
      finalize(saved, { plan: savedPlan })
      return true
    }

    if (planToggleId !== null) {
      const enabledRaw = params.get('schedPlanEnabled')
      if (enabledRaw !== '0' && enabledRaw !== '1') {
        send(400, { ok: false, error: 'schedPlanEnabled must be 0 or 1' })
        return true
      }
      const nextEnabled = enabledRaw === '1'
      let errorOut = null
      let savedPlan = null
      const abortErr = new Error('plan-validation-abort')
      const saved = writeSettingsChecked((current) => {
        const curCfg = scheduleConfigOf(current)
        const existing = curCfg.plans.find((p) => p.id === planToggleId) ?? null
        if (existing === null) { errorOut = { status: 404, error: '未找到对应的日历定时计划' }; throw abortErr }
        if (nextEnabled && existing.repeat === 'once') {
          const pastCheck = normalizePlanInput({ ...existing, enabled: true }, { requireId: true, nowMs: Date.now(), checkPastOnce: true })
          if (!pastCheck.ok) { errorOut = { status: 400, error: pastCheck.error }; throw abortErr }
        }
        savedPlan = { ...existing, enabled: nextEnabled }
        const nextPlans = curCfg.plans.map((p) => (p.id === planToggleId ? savedPlan : p))
        return schedulePatch(current, { schedPlans: nextPlans })
      }, settingsFile)
      if (errorOut !== null) { send(errorOut.status, { ok: false, error: errorOut.error }); return true }
      finalize(saved, { plan: savedPlan })
      return true
    }

    if (planForceId !== null) {
      const valRaw = params.get('schedPlanForceValue')
      if (valRaw !== '0' && valRaw !== '1' && valRaw !== 'auto') {
        send(400, { ok: false, error: 'schedPlanForceValue must be 0, 1 or auto' })
        return true
      }
      let errorOut = null
      let savedPlan = null
      const abortErr = new Error('plan-validation-abort')
      const saved = writeSettingsChecked((current) => {
        const curCfg = scheduleConfigOf(current)
        const existing = curCfg.plans.find((p) => p.id === planForceId) ?? null
        if (existing === null) { errorOut = { status: 404, error: '未找到对应的日历定时计划' }; throw abortErr }
        const nextPlan = { ...existing }
        if (valRaw === 'auto') delete nextPlan.force
        else nextPlan.force = valRaw === '1'
        savedPlan = nextPlan
        const nextPlans = curCfg.plans.map((p) => (p.id === planForceId ? nextPlan : p))
        return schedulePatch(current, { schedPlans: nextPlans })
      }, settingsFile)
      if (errorOut !== null) { send(errorOut.status, { ok: false, error: errorOut.error }); return true }
      finalize(saved, { plan: savedPlan })
      return true
    }

    let errorOut = null
    const abortErr = new Error('plan-validation-abort')
    const saved = writeSettingsChecked((current) => {
      const curCfg = scheduleConfigOf(current)
      if (!curCfg.plans.some((p) => p.id === planDeleteId)) {
        errorOut = { status: 404, error: '未找到对应的日历定时计划' }
        throw abortErr
      }
      const nextPlans = curCfg.plans.filter((p) => p.id !== planDeleteId)
      return schedulePatch(current, { schedPlans: nextPlans })
    }, settingsFile)
    if (errorOut !== null) { send(errorOut.status, { ok: false, error: errorOut.error }); return true }
    finalize(saved, { deletedId: planDeleteId })
    return true
  }

  function collectSettingsPatch(params, countdown, warnExpire, wanted, send) {
    const patch = {}
    for (const key of ['authCookieBackup', 'authCookieWarn', 'authCookiePrune']) {
      const value = params.get(key)
      if (value !== null && value !== '0' && value !== '1') { send(400, { ok: false, error: 'Cookie preference must be 0 or 1' }); return null }
      if (value !== null) patch[key] = value === '1'
    }
    if (params.get('checkAuthCookie') === '1') patch.authCookieCheckAt = new Date().toISOString()
    if (countdown !== null) patch.countdown = Number(countdown)
    if (warnExpire !== null) patch.warnExpire = Number(warnExpire)
    const schedHours = params.get('schedRestartHours')
    if (schedHours !== null) {
      if (!/^\d+$/u.test(schedHours) || Number(schedHours) > 72) {
        send(400, { ok: false, error: 'schedRestartHours 必须为 0–72 的整数小时' })
        return null
      }
      patch.schedRestartHours = Number(schedHours)
    }
    for (const key of ['schedHoursOn', 'schedRestartAtOn', 'schedShutdownAtOn']) {
      const value = params.get(key)
      if (value === null) continue
      if (value !== '0' && value !== '1') { send(400, { ok: false, error: key + ' must be 0 or 1' }); return null }
      patch[key] = value === '1'
    }
    const schedBadge = params.get('schedBadge')
    if (schedBadge !== null) {
      if (schedBadge !== '0' && schedBadge !== '1') { send(400, { ok: false, error: 'schedBadge must be 0 or 1' }); return null }
      patch.schedBadge = schedBadge === '1'
    }
    const schedWarn = params.get('schedWarn')
    if (schedWarn !== null) {
      if (schedWarn !== '0' && schedWarn !== '1') { send(400, { ok: false, error: 'schedWarn must be 0 or 1' }); return null }
      patch.schedWarn = schedWarn === '1'
    }
    const schedForce = params.get('schedForce')
    if (schedForce !== null) {
      if (schedForce !== '0' && schedForce !== '1') { send(400, { ok: false, error: 'schedForce must be 0 or 1' }); return null }
      patch.schedForce = schedForce === '1'
    }
    const schedBreakerOn = params.get('schedBreakerOn')
    if (schedBreakerOn !== null) {
      if (schedBreakerOn !== '0' && schedBreakerOn !== '1') { send(400, { ok: false, error: 'schedBreakerOn must be 0 or 1' }); return null }
      patch.schedBreakerOn = schedBreakerOn === '1'
    }
    const schedBreakerMax = params.get('schedBreakerMax')
    if (schedBreakerMax !== null) {
      if (!/^\d+$/u.test(schedBreakerMax) || Number(schedBreakerMax) < 1 || Number(schedBreakerMax) > 10) {
        send(400, { ok: false, error: 'schedBreakerMax 必须为 1–10 的整数' })
        return null
      }
      patch.schedBreakerMax = Number(schedBreakerMax)
    }
    const schedBreakerWindowMin = params.get('schedBreakerWindowMin')
    if (schedBreakerWindowMin !== null) {
      if (!/^\d+$/u.test(schedBreakerWindowMin) || Number(schedBreakerWindowMin) < 15 || Number(schedBreakerWindowMin) > 240) {
        send(400, { ok: false, error: 'schedBreakerWindowMin 必须为 15–240 的整数分钟' })
        return null
      }
      patch.schedBreakerWindowMin = Number(schedBreakerWindowMin)
    }
    for (const key of ['schedRestartAt', 'schedShutdownAt']) {
      const value = params.get(key)
      if (value === null) continue
      if (value !== '' && !/^([01]\d|2[0-3]):[0-5]\d$/u.test(value)) {
        send(400, { ok: false, error: key + ' 必须是 HH:MM 或空字符串' })
        return null
      }
      patch[key] = value
    }
    if (wanted === '0' || wanted === '1') patch.sweep = wanted === '1'
    const wantedDelete = params.get('sweepDelete')
    if (wantedDelete !== null) {
      if (wantedDelete !== '0' && wantedDelete !== '1') { send(400, { ok: false, error: 'sweepDelete must be 0 or 1' }); return null }
      patch.sweepDelete = wantedDelete === '1'
    }
    return patch
  }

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
    if (params.has('menuTrace')) { handleMenuTrace(params, send); return }
    if (params.has('panelProbe')) { handlePanelProbe(params, send); return }
    if (params.has('clientTiming')) { handleClientTiming(params, send); return }
    if (params.has('clientReady')) { handleClientReady(params, send); return }
    if (params.get('cancelSweep') === '1') {
      const activeSweep = sweepService.cancelActive()
      const cancelled = activeSweep !== null
      if (cancelled) await activeSweep
      send(200, { ok: true, cancelled, enabled: sweepService.sweepEnabled(), last: sweepService.getLast(), countdownSeconds: countdownSeconds(), warnExpireSeconds: warnExpireSeconds() })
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
        send(read ? 200 : 404, { ok: read, read })
      } catch { send(500, { ok: false, error: '诊断已读状态保存失败' }) }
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
    if (params.get('clearOp') === '1') { handleClearOp(send); return }
    if (handleEntryAndHideWrites(params, send)) return
    if (handlePlanWrites(params, send)) return
    if (handleIntervalReset(params, send)) return
    const patch = collectSettingsPatch(params, countdown, warnExpire, wanted, send)
    if (patch === null) return
    if (Object.keys(patch).length > 0) {
      let prevDelete = null
      const saved = writeSettingsChecked((current) => {
        if (patch.sweepDelete !== undefined) prevDelete = sweepService.sweepDeleteEnabled(current)
        return schedulePatch(current, patch)
      }, settingsFile)
      if (!saved.ok) {
        send(500, { ok: false, error: '设置写入失败', enabled: sweepService.sweepEnabled() })
        return
      }
      const nextDelete = sweepService.sweepDeleteEnabled(saved.value)
      if (patch.sweepDelete !== undefined) sweepService.onDeleteToggle(prevDelete, nextDelete)
      if (scheduleService.isRollbackFailed()) scheduleService.saveSchedState()
      scheduleService.reconcilePendingSchedule(scheduleConfigOf(saved.value))
    }
    const wantsDelete = params.get('delete') === '1'
    const shouldRun = params.get('run') === '1' || wanted === '1' || wantsDelete
    if (wantsDelete && !sweepService.sweepDeleteEnabled()) {
      sweepService.clearBatch()
      send(403, { ok: false, error: '删除候选项未在设置里开启', enabled: sweepService.sweepEnabled(), sweepDelete: false })
      return
    }
    const runResult = shouldRun
      ? await sweepService.runSweep({ manual: true, deleteCandidates: wantsDelete, previewId: params.get('previewId') })
      : sweepService.getLast()
    if (runResult?.conflict === true) {
      send(runResult.status ?? 409, {
        ok: false,
        error: runResult.error,
        reason: runResult.reason,
        enabled: sweepService.sweepEnabled(),
        sweepDelete: sweepService.sweepDeleteEnabled(),
        last: runResult.last ?? sweepService.getLast(),
      })
      return
    }
    const last = runResult
    send(200, { ok: true, authCookie: authCookieHealth(), enabled: sweepService.sweepEnabled(), sweepDelete: sweepService.sweepDeleteEnabled(), last, countdownSeconds: countdownSeconds(), warnExpireSeconds: warnExpireSeconds(), schedule: scheduleConfigOf(readSettings(settingsFile)) })
  }

  return { admitSettingsWrite, settingsHandler }
}
