/**
 * 宿主重启交接执行与启动恢复辅助服务。
 * 收拢旧设置迁移、执行前基础拒绝判定、加锁/交接/helper 探活与启动 ack 回执写入。
 */

/**
 * 一次性迁移旧版 settings.json 到 profile 隔离设置文件；保留旧文件只读不动。
 */
export function adoptLegacySettings({ stateDir, settingsFile, legacySettingsFile, settingsMigrationMarker, existsSync, mkdirSync, readFileSync, writeFileSync }) {
  let settingsMigrated = existsSync(settingsMigrationMarker)
  let settingsMigrationError = null
  if (!settingsMigrated && (existsSync(settingsFile) || existsSync(legacySettingsFile))) {
    try {
      mkdirSync(stateDir, { recursive: true })
      if (!existsSync(settingsFile)) {
        try { writeFileSync(settingsFile, readFileSync(legacySettingsFile, 'utf8'), { encoding: 'utf8', flag: 'wx' }) }
        catch (error) { if (error.code !== 'EEXIST') throw error }
      }
      try { writeFileSync(settingsMigrationMarker, '1\n', { encoding: 'utf8', flag: 'wx' }) }
      catch (error) { if (error.code !== 'EEXIST') throw error }
      settingsMigrated = true
    } catch (error) {
      settingsMigrationError = typeof error.code === 'string' ? error.code : 'migration-failed'
    }
  }
  return { settingsMigrated, settingsMigrationError }
}

/**
 * 新宿主启动时在独立 ack-<id>.json 写入宿主恢复回执。
 */
export function recordStartupHostAck({ restartMark, profileId, port, hostPid, readEffectiveOp, writeAckAtomic }) {
  if (restartMark === null) return
  const op = readEffectiveOp(restartMark.restartId, profileId)
  const opStartMs = Date.parse(op?.startedAt ?? '')
  const markHostMs = Date.parse(restartMark.hostReadyAt ?? '')
  if (op !== null && (op.profileId === undefined || op.profileId === profileId)
    && (!Number.isInteger(op.readyHostPid) || op.readyHostPid === hostPid)
    && (!Number.isFinite(opStartMs) || (Number.isFinite(markHostMs) && markHostMs >= opStartMs))
    && op.result !== 'failed' && op.reason !== 'stopped-by-schedule' && op.relaunchAlive !== false
    && (op.result === 'pending' || op.result === 'ok' || (op.result === 'unknown' && op.reason === 'ready-unconfirmed'))) {
    const readyHostPort = Number.isInteger(port) && port > 0 ? port : null
    writeAckAtomic(restartMark.restartId, {
      id: restartMark.restartId,
      profileId,
      ackProtocol: 2,
      hostReadyAt: restartMark.hostReadyAt,
      readyHostPid: hostPid,
      readyHostPort,
    }, Number.isFinite(opStartMs) ? { minHostReadyAtMs: opStartMs } : {})
  }
}

/**
 * 创建重启交接执行服务（不含 installing.blocked 与 options.force 的入口顺序锚点）。
 * @param {object} deps - 依赖与共享状态。
 */
export function createExecutionService(deps) {
  const {
    ctx,
    enabled,
    target,
    profileId,
    instanceId,
    restartLockPath,
    staleLockAfterMs,
    reclaimDecisions,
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
  } = deps

  function checkBaseRefusal() {
    if (!enabled) {
      return { status: 403, body: { ok: false, error: '插件配置里把 enabled 设成了 false，重启功能已停用' } }
    }
    if (target === null) {
      return {
        status: 409,
        body: { ok: false, error: '当前不是 DeepSeek Harness 桌面版；本插件只负责重启桌面应用' },
      }
    }
    const busy = restartService.restartBusy()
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
    const lockState = restartService.restartLockState()
    if (lockState.state === 'corrupt') {
      return { status: 409, body: { ok: false, error: `无法读取跨实例重启锁（${describeFileError(lockState.error)}）；完全退出 DSH 后可删除 ${restartLockPath}` } }
    }
    if (lockState.state === 'ok') {
      const probeText = describeProcess(lockState.probe, lockState.code)
      const ageText = Number.isFinite(lockState.ageMs) ? `${Math.max(0, Math.round(Number(lockState.ageMs) / 1000))} 秒` : '未知'
      if (lockState.decision === 'refuse-identity') {
        return { status: 409, body: { ok: false, error: `跨实例重启锁身份无法核实（锁里没有可用的进程号）；完全退出 DSH 后可删除 ${restartLockPath}` } }
      }
      if (lockState.decision === 'refuse-alive') {
        return { status: 409, body: { ok: false, error: '另一实例正在重启' } }
      }
      if (lockState.decision === 'refuse-busy') {
        return { status: 409, body: { ok: false, error: `另一实例正在重启：重启锁 pid ${String(lockState.pid)}，${probeText}，且仍有进行中的重启记录` } }
      }
      if (lockState.decision === 'refuse-young') {
        return { status: 409, body: { ok: false, error: `跨实例重启锁进程状态无法核实：pid ${String(lockState.pid)}，${probeText}，锁龄 ${ageText}。${Math.round(staleLockAfterMs / 1000)} 秒后若仍是残留会自动回收；也可完全退出 DSH 后删除 ${restartLockPath}` } }
      }
      if (reclaimDecisions.has(lockState.decision)) {
        try {
          ctx.logger('dsh-desktop-restart').warn(
            'stale restart lock will be taken over: decision=%s pid=%s probe=%s code=%s age=%ss',
            String(lockState.decision), String(lockState.pid), String(lockState.probe),
            String(lockState.code), ageText,
          )
        } catch { /* 日志不可用不影响重启 */ }
      }
    }
    const unsupported = platformUnsupported()
    if (unsupported !== null) {
      return { status: 409, body: { ok: false, error: unsupported } }
    }
    return null
  }

  function recordFailedHandoff(restartNonce, requestedAt, reason, marker) {
    const existingOp = readEffectiveOp(restartNonce, profileId)
    const terminalExisting = existingOp !== null && ['ok', 'failed', 'unknown'].includes(existingOp.result)
    const failedOp = terminalExisting ? existingOp : patchOp(restartNonce, { result: 'failed', phase: 'failed', reason })
    opState.currentOp = null
    opState.opRegistry.delete(profileId)
    opState.lastOp = {
      ...opSummary(failedOp ?? {
        id: restartNonce, phase: 'failed', result: 'failed', reason,
        startedAt: requestedAt, stages: {}, argsPreserved: false,
      }, Date.now()),
      helperAlive: false,
      helperVerified: failedOp?.helperVerified === true,
      needsManualCheck: failedOp?.result === 'unknown',
      busy: false,
    }
    if (marker !== null && opState.lastOp.result !== 'ok') writeJsonAtomic(restartMarkerFile, { ...marker, status: opState.lastOp.result })
  }

  function settleUnknownProbe(restartNonce, requestedAt, result, marker) {
    const existingOp = readEffectiveOp(restartNonce, profileId)
    if (existingOp !== null && existingOp.result === 'ok') {
      opState.currentOp = null
      opState.opRegistry.delete(profileId)
      opState.lastOp = {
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
      opState.currentOp = null
      opState.opRegistry.delete(profileId)
      opState.lastOp = {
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

  async function handoff(options, authCookie) {
    const stopOnly = options.stopOnly === true
    if (stopOnly && scheduleService.getState().pendingWait && !scheduleService.saveSchedState({ pendingWait: null })) {
      return { status: 500, body: { ok: false, error: '无法保存定时状态，本次关闭未执行。' } }
    }
    const restartNonce = randomUUID()
    const lock = acquireRestartLock(restartNonce, restartService.lockReclaimable)
    if (!lock.ok) return { status: lock.status, body: { ok: false, error: lock.error } }
    let handedOff = false
    try {
      const requestedAt = new Date().toISOString()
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

      opState.currentOp = restartNonce
      opState.opRegistry.set(profileId, restartNonce)
      const interrupted = stopOnly ? null : restartService.captureInterrupted()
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
        opState.currentOp = null
        opState.opRegistry.delete(profileId)
        opState.lastOp = {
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
        result = await scheduleRestart(target, ctx.webServer.port ?? null, restartNonce, authCookie, { stopOnly, captureChildOutput })
      } catch (error) {
        recordFailedHandoff(restartNonce, requestedAt, 'helper-spawn-failed', marker)
        return { status: 500, body: { ok: false, error: String((error && error.message) || error) } }
      }

      handedOff = true
      const helperProbe = await probeHelperAlive(result.helperPid)
      if (helperProbe === 'absent') {
        handedOff = false
        recordFailedHandoff(restartNonce, requestedAt, 'helper-died', marker)
        if (opState.lastOp.result === 'ok') {
          return { status: 202, body: { ok: true, ...result } }
        }
        return {
          status: 500,
          body: { ok: false, error: '负责重启的辅助进程没能启动，这次重启没有开始；可以再试一次' },
        }
      }
      if (helperProbe === 'unknown') {
        return settleUnknownProbe(restartNonce, requestedAt, result, marker)
      }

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

  return { checkBaseRefusal, handoff }
}
