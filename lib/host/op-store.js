/**
 * 宿主侧操作记录（op/ack）、状态目录裁剪、重启历史缓存与跨实例重启锁存储层。
 * 通过工厂依赖注入保持零横向子模块依赖（星型 DI）。
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * 创建 op/ack/history/lock 存储实例。
 * @param {object} deps - 路径、常量与纯函数依赖。
 */
export function createOpStore(deps) {
  const {
    stateDir,
    restartLock,
    stateKeep,
    opSchema,
    staleLockAfterMs,
    nonNegativeIntOrNull,
    parseOpRecordRaw,
    parseAckRecord,
    sharedMergeOpUpdate,
    buildHostAckRecord,
    projectOpWithAck,
    probeProcess,
    describeProcess,
  } = deps

  const historyCache = { key: null, at: 0, value: null }
  let historyEpoch = 0

  function pruneState(dir) {
    try {
      const stamps = new Set()
      for (const name of readdirSync(dir)) {
        const match = /^(?:handoff|restart)-(.+)\.(?:json|log)$/u.exec(name)
        if (match !== null) stamps.add(match[1])
      }
      for (const stamp of [...stamps].sort().reverse().slice(stateKeep)) {
        for (const name of [`handoff-${stamp}.json`, `restart-${stamp}.log`]) {
          try { unlinkSync(join(dir, name)) } catch { /* 已被删掉或本来就没有 */ }
        }
      }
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
        for (const record of records.slice(stateKeep)) {
          unlinkSync(join(dir, record.name))
          unlinkAckFor(record.id)
        }
      }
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
      for (const name of readdirSync(dir)) {
        if (!/^resume-[a-f0-9]{32,}\.json$/u.test(name)) continue
        try { unlinkSync(join(dir, name)) } catch { /* 已被删掉 */ }
      }
    } catch {
      /* 清理失败不该拖累重启 */
    }
  }

  function opFileOf(restartId) {
    return join(stateDir, `op-${String(restartId)}.json`)
  }

  function ackFileOf(restartId) {
    return join(stateDir, `ack-${String(restartId)}.json`)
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

  function patchOp(restartId, patch) {
    const file = opFileOf(restartId)
    const fixed = { id: restartId, schema: opSchema, updatedAt: new Date().toISOString() }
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

  function markerExpired(file) {
    try { return Date.now() - statSync(file).mtimeMs >= staleLockAfterMs }
    catch { return false }
  }

  function releaseRestartLock(token) {
    try {
      const record = JSON.parse(readFileSync(restartLock, 'utf8'))
      if (record.token === token) unlinkSync(restartLock)
    } catch (error) { if (error.code !== 'ENOENT') console.error('restart lock release failed:', error) }
  }

  function acquireRestartLock(token, staleVerdict = null) {
    mkdirSync(stateDir, { recursive: true })
    const record = { pid: process.pid, at: new Date().toISOString(), token }
    const create = () => writeFileSync(restartLock, JSON.stringify(record), { flag: 'wx' })
    const recovery = restartLock + '.recovery'
    try {
      try { create(); return { ok: true } }
      catch (error) {
        if (error.code !== 'EEXIST') return { ok: false, status: 500, error: '无法保存跨实例重启锁' }
        try { writeFileSync(recovery, String(process.pid), { flag: 'wx' }) }
        catch (recoveryError) {
          if (recoveryError.code !== 'EEXIST') return { ok: false, status: 500, error: '无法写入重启恢复标记' }
          let owner = null
          try { owner = Number(readFileSync(recovery, 'utf8')) } catch { return { ok: false, status: 409, error: '另一实例正在重启或检查重启锁' } }
          if (!Number.isInteger(owner) || owner <= 1) return { ok: false, status: 409, error: '重启恢复标记身份无法核实，请人工检查' }
          const ownerProbe = probeProcess(owner)
          if (ownerProbe.state === 'present') return { ok: false, status: 409, error: '另一实例正在重启或检查重启锁' }
          if (ownerProbe.state === 'unknown' && !markerExpired(recovery)) {
            return { ok: false, status: 409, error: `另一实例重启恢复的状态无法核实：pid ${owner}，${describeProcess(ownerProbe.state, ownerProbe.code)}；${Math.round(staleLockAfterMs / 1000)} 秒后自动回收` }
          }
          const mine = recovery + '.' + String(process.pid) + '-' + String(token).slice(0, 8) + '.mine'
          try { renameSync(recovery, mine) }
          catch { return { ok: false, status: 409, error: '另一实例正在接管重启锁' } }
          try { unlinkSync(mine) } catch { /* 已随 rename 离开原位 */ }
          try { writeFileSync(recovery, String(process.pid), { flag: 'wx' }) }
          catch (retryError) { return { ok: false, status: retryError.code === 'EEXIST' ? 409 : 500, error: '另一实例正在重启或检查重启锁' } }
        }
        const old = JSON.parse(readFileSync(restartLock, 'utf8'))
        if (!Number.isInteger(old.pid) || old.pid <= 1) return { ok: false, status: 409, error: '重启锁身份无法核实，请人工检查' }
        const oldProbe = probeProcess(old.pid)
        if (oldProbe.state === 'present') return { ok: false, status: 409, error: '另一实例正在重启' }
        if (oldProbe.state === 'unknown' && !(typeof staleVerdict === 'function' && staleVerdict(old) === true)) {
          return { ok: false, status: 409, error: `另一实例重启锁的进程状态无法核实：pid ${old.pid}，${describeProcess(oldProbe.state, oldProbe.code)}` }
        }
        unlinkSync(restartLock)
        create()
        console.warn('stale restart lock taken over:', old.pid, old.at, oldProbe.state)
        return { ok: true, stale: true }
      }
    } finally {
      try { if (readFileSync(recovery, 'utf8') === String(process.pid)) unlinkSync(recovery) } catch { /* 已清理或他人所有 */ }
    }
  }

  return {
    pruneState,
    opFileOf,
    ackFileOf,
    readOp,
    readAck,
    readEffectiveOp,
    readOpWithRaw,
    readAckWithRaw,
    mergeOpUpdate,
    writeAckAtomic,
    patchOp,
    restartHistory,
    restartHistoryCached,
    markerExpired,
    releaseRestartLock,
    acquireRestartLock,
  }
}
