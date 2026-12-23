'use strict'

const fs = require('node:fs')
const path = require('node:path')

/**
 * 把交接描述脱敏成回执（2026-11-29 通读自查）。
 *
 * 交接描述由宿主写出、helper 启动时读一次；它带着 Cookie 库路径、状态目录、锁路径、
 * 可执行文件名等本机私有路径。helper 读完就不再需要它，但文件要留到 STATE_KEEP 组
 * 轮替。这里把它原地改写成只含 pid / 端口 / 时刻 / 结果码等非敏感字段的回执 ——
 * 日志（restart-*.log）才是排查主依据，那份本来就脱敏。
 *
 * 只删字段、不改语义：handoffPath 自己保留（它就是这份文件），logPath/opPath/锁路径/
 * Cookie 配置/可执行文件全部去掉。写失败不抛，文件原样留着比让重启失败强。
 * @param {Record<string, unknown>} handoff - 已读入内存的交接描述（不会被修改）。
 * @param {(line: string) => void} note - 诊断日志。
 */
function redactHandoffFile(handoff, note) {
  const file = handoff.handoffPath
  if (typeof file !== 'string' || file === '' || !fs.existsSync(file)) return
  const keep = {}
  for (const key of ['restartId', 'profileId', 'mainPid', 'hostPid', 'port', 'delayMs', 'startedAt', 'stopOnly', 'exeFromEnv']) {
    if (handoff[key] !== undefined) keep[key] = handoff[key]
  }
  keep.redacted = true
  keep.redactedAt = new Date().toISOString()
  keep.exe = typeof handoff.exe === 'string' ? path.basename(handoff.exe) : undefined
  const temporary = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(keep, null, 2), 'utf8')
  fs.renameSync(temporary, file)
  note('handoff description redacted in place (private paths removed)')
}

const TERMINAL_OP_RESULTS = new Set(['ok', 'failed', 'unknown'])
const VALID_OP_RESULTS = new Set(['pending', 'ok', 'failed', 'unknown'])
const OP_STRING_DATE_FIELDS = ['startedAt', 'updatedAt', 'windowAt']
const OP_RECEIPT_ISO_FIELDS = ['hostReadyAt', 'clientReadyAt']
const OP_POSITIVE_INT_FIELDS = ['hostPid', 'pid', 'readyHostPid', 'readyHostPort', 'readyPort']

function validIsoMs(value) {
  if (typeof value !== 'string' || value === '') return NaN
  return Date.parse(value)
}

function validateOpRecord(value, options = {}) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, kind: 'corrupt', reason: 'non-object' }
  }
  const expectedId = typeof options.expectedId === 'string' && options.expectedId !== '' ? options.expectedId : null
  const expectedProfileId = typeof options.expectedProfileId === 'string' && options.expectedProfileId !== '' ? options.expectedProfileId : null
  const allowMissingId = options.allowMissingId === true
  const allowMissingProfile = options.allowMissingProfile !== false

  if (value.id !== undefined) {
    if (typeof value.id !== 'string' || value.id === '') {
      return { ok: false, kind: 'invalid', reason: 'invalid-id' }
    }
    if (expectedId !== null && value.id !== expectedId) {
      return { ok: false, kind: 'wrong-id', reason: 'id-mismatch' }
    }
  } else if (expectedId !== null && !allowMissingId) {
    return { ok: false, kind: 'invalid', reason: 'missing-id' }
  }

  if (value.profileId !== undefined) {
    if (typeof value.profileId !== 'string' || value.profileId === '') {
      return { ok: false, kind: 'invalid', reason: 'invalid-profile' }
    }
    if (expectedProfileId !== null && value.profileId !== expectedProfileId) {
      return { ok: false, kind: 'wrong-profile', reason: 'profile-mismatch' }
    }
  } else if (expectedProfileId !== null && !allowMissingProfile) {
    return { ok: false, kind: 'invalid', reason: 'missing-profile' }
  }

  if (value.result !== undefined && value.result !== null && !VALID_OP_RESULTS.has(value.result)) {
    return { ok: false, kind: 'invalid', reason: 'invalid-result' }
  }
  if (value.phase !== undefined && value.phase !== null && (typeof value.phase !== 'string' || value.phase === '')) {
    return { ok: false, kind: 'invalid', reason: 'invalid-phase' }
  }
  if (value.stages !== undefined && value.stages !== null && (typeof value.stages !== 'object' || Array.isArray(value.stages))) {
    return { ok: false, kind: 'invalid', reason: 'invalid-stages' }
  }
  if (value.ackProtocol !== undefined && value.ackProtocol !== null && (!Number.isInteger(value.ackProtocol) || value.ackProtocol < 1)) {
    return { ok: false, kind: 'invalid', reason: 'invalid-ack-protocol' }
  }
  for (const field of OP_STRING_DATE_FIELDS) {
    if (value[field] !== undefined && value[field] !== null && typeof value[field] !== 'string') {
      return { ok: false, kind: 'invalid', reason: `invalid-${field}` }
    }
  }
  for (const field of OP_RECEIPT_ISO_FIELDS) {
    if (value[field] !== undefined && value[field] !== null && !Number.isFinite(validIsoMs(value[field]))) {
      return { ok: false, kind: 'invalid', reason: `invalid-${field}` }
    }
  }
  for (const field of OP_POSITIVE_INT_FIELDS) {
    if (value[field] !== undefined && value[field] !== null && (!Number.isInteger(value[field]) || value[field] <= 0)) {
      return { ok: false, kind: 'invalid', reason: `invalid-${field}` }
    }
  }
  return { ok: true, op: value }
}

function parseOpRecordRaw(raw, options = {}) {
  if (typeof raw !== 'string') return { ok: false, kind: 'corrupt', reason: 'not-string' }
  let parsed
  try { parsed = JSON.parse(raw) } catch {
    return { ok: false, kind: 'corrupt', reason: 'invalid-json' }
  }
  return validateOpRecord(parsed, options)
}

function validateAckRecord(value, options = {}) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: 'non-object' }
  }
  const expectedId = typeof options.expectedId === 'string' && options.expectedId !== '' ? options.expectedId : null
  const expectedProfileId = typeof options.expectedProfileId === 'string' && options.expectedProfileId !== '' ? options.expectedProfileId : null
  const expectedHostPid = Number.isInteger(options.expectedHostPid) && options.expectedHostPid > 0 ? options.expectedHostPid : null
  const minHostReadyAtMs = Number.isFinite(options.minHostReadyAtMs) ? options.minHostReadyAtMs : null

  if (typeof value.id !== 'string' || value.id === '') return { ok: false, reason: 'invalid-id' }
  if (expectedId !== null && value.id !== expectedId) return { ok: false, reason: 'id-mismatch' }
  if (typeof value.profileId !== 'string' || value.profileId === '') return { ok: false, reason: 'invalid-profile' }
  if (expectedProfileId !== null && value.profileId !== expectedProfileId) return { ok: false, reason: 'profile-mismatch' }

  if (value.readyHostPid !== undefined && value.readyHostPid !== null) {
    if (!Number.isInteger(value.readyHostPid) || value.readyHostPid <= 0) return { ok: false, reason: 'invalid-host-pid' }
    if (expectedHostPid !== null && value.readyHostPid !== expectedHostPid) return { ok: false, reason: 'host-pid-mismatch' }
  }
  if (value.ackProtocol !== undefined && value.ackProtocol !== null) {
    if (!Number.isInteger(value.ackProtocol) || value.ackProtocol < 1) return { ok: false, reason: 'invalid-ack-protocol' }
  }
  if (value.readyHostPort !== undefined && value.readyHostPort !== null) {
    if (!Number.isInteger(value.readyHostPort) || value.readyHostPort <= 0) return { ok: false, reason: 'invalid-host-port' }
  }
  if (value.clientReadyQueryMs !== undefined && value.clientReadyQueryMs !== null) {
    if (typeof value.clientReadyQueryMs !== 'number' || !Number.isFinite(value.clientReadyQueryMs) || value.clientReadyQueryMs < 0) {
      return { ok: false, reason: 'invalid-query-ms' }
    }
  }
  let hostMs = NaN
  if (value.hostReadyAt !== undefined && value.hostReadyAt !== null) {
    hostMs = validIsoMs(value.hostReadyAt)
    if (!Number.isFinite(hostMs)) return { ok: false, reason: 'invalid-host-ready-at' }
    if (minHostReadyAtMs !== null && hostMs < minHostReadyAtMs) return { ok: false, reason: 'host-ready-before-launch' }
  }
  if (value.clientReadyAt !== undefined && value.clientReadyAt !== null) {
    const clientMs = validIsoMs(value.clientReadyAt)
    if (!Number.isFinite(clientMs)) return { ok: false, reason: 'invalid-client-ready-at' }
    if (!Number.isFinite(hostMs) || clientMs < hostMs) return { ok: false, reason: 'client-before-host' }
    if (!Number.isInteger(value.readyHostPid) || value.readyHostPid <= 0) return { ok: false, reason: 'missing-host-pid' }
  }
  if (options.requireHostPid === true && (!Number.isInteger(value.readyHostPid) || value.readyHostPid <= 0)) {
    return { ok: false, reason: 'missing-host-pid' }
  }
  if (value.updatedAt !== undefined && value.updatedAt !== null && !Number.isFinite(validIsoMs(value.updatedAt))) {
    return { ok: false, reason: 'invalid-updated-at' }
  }
  return { ok: true, ack: value }
}

function parseAckRecord(raw, options = {}) {
  if (typeof raw !== 'string') return { ok: false, reason: 'not-string' }
  let parsed
  try { parsed = JSON.parse(raw) } catch {
    return { ok: false, reason: 'invalid-json' }
  }
  return validateAckRecord(parsed, options)
}

function earliestValidIso(first, second, minMs = -Infinity) {
  const candidates = []
  for (const raw of [first, second]) {
    const ms = validIsoMs(raw)
    if (Number.isFinite(ms) && ms >= minMs) candidates.push({ raw, ms })
  }
  if (candidates.length === 0) return undefined
  candidates.sort((a, b) => a.ms - b.ms)
  return candidates[0].raw
}

function mergeOpUpdate(previous = {}, patch = {}, options = {}) {
  const base = previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {}
  const prevTerminal = TERMINAL_OP_RESULTS.has(base.result)
  const effectivePatch = { ...patch }
  const allowUnknownUpgrade = options.allowUnknownUpgrade === true

  if (prevTerminal) {
    const allowedUpgrade = allowUnknownUpgrade && base.result === 'unknown' && (effectivePatch.result === 'ok' || effectivePatch.result === 'failed')
    if (!allowedUpgrade) {
      if (effectivePatch.result !== undefined && (effectivePatch.result !== base.result || options.blockSameTerminalResult === true)) {
        return { conflict: true, reason: `terminal result ${base.result} preserved against ${String(effectivePatch.result)}`, next: null }
      }
      delete effectivePatch.result
      if (effectivePatch.phase !== undefined && effectivePatch.phase !== base.phase) {
        delete effectivePatch.phase
      }
      if (effectivePatch.reason !== undefined) delete effectivePatch.reason
      if (effectivePatch.needsManualCheck !== undefined) delete effectivePatch.needsManualCheck
    }
  }
  // Never overwrite a valid recorded windowMs with timeout null.
  if (effectivePatch.windowMs === null && Number.isFinite(base.windowMs) && base.windowMs >= 0) {
    delete effectivePatch.windowMs
    if (effectivePatch.windowProbe === 'timeout') delete effectivePatch.windowProbe
  }
  if (effectivePatch.hostReadyAt !== undefined) {
    const earliestHost = earliestValidIso(base.hostReadyAt, effectivePatch.hostReadyAt)
    if (earliestHost !== undefined) effectivePatch.hostReadyAt = earliestHost
    else delete effectivePatch.hostReadyAt
  }
  const minClientMs = validIsoMs(effectivePatch.hostReadyAt ?? base.hostReadyAt)
  if (effectivePatch.clientReadyAt !== undefined) {
    const earliestClient = earliestValidIso(
      base.clientReadyAt,
      effectivePatch.clientReadyAt,
      Number.isFinite(minClientMs) ? minClientMs : -Infinity,
    )
    if (earliestClient !== undefined) effectivePatch.clientReadyAt = earliestClient
    else delete effectivePatch.clientReadyAt
  }

  const prevStages = base.stages && typeof base.stages === 'object' && !Array.isArray(base.stages) ? base.stages : {}
  const nextStages = effectivePatch.stages && typeof effectivePatch.stages === 'object' && !Array.isArray(effectivePatch.stages)
    ? effectivePatch.stages
    : {}
  const stages = { ...prevStages, ...nextStages }
  delete effectivePatch.stages
  if (prevTerminal && Object.keys(effectivePatch).length === 0 && Object.keys(stages).length === Object.keys(prevStages).length) {
    return { conflict: true, reason: 'stale update ignored after terminal op state', next: null }
  }
  const nowIso = typeof options.nowIso === 'string' ? options.nowIso : new Date().toISOString()
  const resolvedId = typeof options.defaultId === 'string' && options.defaultId !== ''
    ? options.defaultId
    : String(effectivePatch.id ?? base.id ?? '')
  const next = {
    ...base,
    ...effectivePatch,
    ...(resolvedId !== '' ? { id: resolvedId } : {}),
    schema: 1,
    updatedAt: nowIso,
    stages,
  }
  if (options.pid !== undefined) next.pid = options.pid
  if (next.summaryOverride === null) delete next.summaryOverride
  return { conflict: false, reason: null, next }
}

function buildHostAckRecord(existingAck = null, patch = {}, options = {}) {
  const id = String(patch.id ?? existingAck?.id ?? '')
  const profileId = String(patch.profileId ?? existingAck?.profileId ?? '')
  if (id === '' || profileId === '') {
    return { conflict: true, reason: 'missing-ack-identity', next: null }
  }
  if (existingAck !== null && typeof existingAck === 'object') {
    if (existingAck.id !== id) return { conflict: true, reason: 'ack-id-mismatch', next: null }
    if (existingAck.profileId !== profileId) return { conflict: true, reason: 'ack-profile-mismatch', next: null }
    if (Number.isInteger(existingAck.readyHostPid) && existingAck.readyHostPid > 0
      && Number.isInteger(patch.readyHostPid) && patch.readyHostPid > 0
      && patch.readyHostPid !== existingAck.readyHostPid) {
      return { conflict: true, reason: 'ack-host-pid-mismatch', next: null }
    }
  }
  const ackProtocol = Number.isInteger(patch.ackProtocol) && patch.ackProtocol >= 1
    ? patch.ackProtocol
    : (Number.isInteger(existingAck?.ackProtocol) && existingAck.ackProtocol >= 1 ? existingAck.ackProtocol : 2)
  const readyHostPid = Number.isInteger(existingAck?.readyHostPid) && existingAck.readyHostPid > 0
    ? existingAck.readyHostPid
    : (Number.isInteger(patch.readyHostPid) && patch.readyHostPid > 0 ? patch.readyHostPid : null)
  const minHostMs = Number.isFinite(options.minHostReadyAtMs) ? options.minHostReadyAtMs : -Infinity
  const hostReadyAt = earliestValidIso(existingAck?.hostReadyAt, patch.hostReadyAt, minHostMs) ?? null
  const hostMs = validIsoMs(hostReadyAt)
  const clientReadyAt = Number.isFinite(hostMs)
    ? (earliestValidIso(existingAck?.clientReadyAt, patch.clientReadyAt, hostMs) ?? null)
    : null
  const readyHostPort = Number.isInteger(existingAck?.readyHostPort) && existingAck.readyHostPort > 0
    ? existingAck.readyHostPort
    : (Number.isInteger(patch.readyHostPort) && patch.readyHostPort > 0 ? patch.readyHostPort : null)
  const clientReadyQueryMs = existingAck?.clientReadyQueryMs !== undefined
    ? existingAck.clientReadyQueryMs
    : (typeof patch.clientReadyQueryMs === 'number' && Number.isFinite(patch.clientReadyQueryMs) && patch.clientReadyQueryMs >= 0
      ? Math.round(patch.clientReadyQueryMs)
      : undefined)
  const nowIso = typeof options.nowIso === 'string' ? options.nowIso : new Date().toISOString()
  const next = {
    schema: 1,
    ackProtocol,
    id,
    profileId,
    ...(readyHostPid !== null ? { readyHostPid } : {}),
    ...(hostReadyAt !== null ? { hostReadyAt } : {}),
    ...(clientReadyAt !== null ? { clientReadyAt } : {}),
    readyHostPort,
    ...(clientReadyQueryMs !== undefined ? { clientReadyQueryMs } : {}),
    updatedAt: nowIso,
  }
  return { conflict: false, reason: null, next }
}

function projectOpWithAck(op, ack = null, options = {}) {
  if (!op || typeof op !== 'object' || Array.isArray(op)) return null
  const effective = { ...op }
  const opStartMs = validIsoMs(op.startedAt)
  const relaunchStartMs = validIsoMs(op.relaunchStartedAt)
  const minHostMs = Number.isFinite(opStartMs) && Number.isFinite(relaunchStartMs)
    ? Math.max(opStartMs, relaunchStartMs)
    : (Number.isFinite(opStartMs) ? opStartMs : (Number.isFinite(relaunchStartMs) ? relaunchStartMs : NaN))

  let ackValid = false
  if (ack !== null && ack !== undefined) {
    if (typeof ack !== 'object' || Array.isArray(ack)) return effective
    if (typeof op.id !== 'string' || op.id === '' || ack.id !== op.id) return effective
    if (typeof op.profileId === 'string' && op.profileId !== '' && ack.profileId !== op.profileId) return effective
    if (Number.isInteger(op.readyHostPid) && op.readyHostPid > 0
      && Number.isInteger(ack.readyHostPid) && ack.readyHostPid > 0
      && op.readyHostPid !== ack.readyHostPid) {
      return effective
    }
    const ackCheck = validateAckRecord(ack, {
      expectedId: op.id,
      expectedProfileId: typeof options.expectedProfileId === 'string' && options.expectedProfileId !== ''
        ? options.expectedProfileId
        : (typeof op.profileId === 'string' && op.profileId !== '' ? op.profileId : undefined),
      ...(Number.isInteger(options.expectedHostPid) && options.expectedHostPid > 0 ? { expectedHostPid: options.expectedHostPid } : {}),
      ...(Number.isFinite(minHostMs) ? { minHostReadyAtMs: minHostMs } : {}),
    })
    if (!ackCheck.ok) return effective
    ackValid = true

    const hostReadyAt = earliestValidIso(op.hostReadyAt, ack.hostReadyAt, Number.isFinite(minHostMs) ? minHostMs : -Infinity)
    const hostMs = validIsoMs(hostReadyAt)
    const clientReadyAt = Number.isFinite(hostMs)
      ? earliestValidIso(op.clientReadyAt, ack.clientReadyAt, hostMs)
      : undefined
    const readyHostPid = Number.isInteger(op.readyHostPid) && op.readyHostPid > 0
      ? op.readyHostPid
      : (Number.isInteger(ack.readyHostPid) && ack.readyHostPid > 0 ? ack.readyHostPid : op.readyHostPid)
    const hasExplicitOpPort = Object.hasOwn(op, 'readyHostPort')
    const hasExplicitAckPort = Object.hasOwn(ack, 'readyHostPort')
    const readyHostPort = Number.isInteger(op.readyHostPort) && op.readyHostPort > 0
      ? op.readyHostPort
      : (Number.isInteger(ack.readyHostPort) && ack.readyHostPort > 0
        ? ack.readyHostPort
        : (hasExplicitOpPort ? op.readyHostPort : (hasExplicitAckPort ? ack.readyHostPort : undefined)))
    const clientReadyQueryMs = op.clientReadyQueryMs !== undefined ? op.clientReadyQueryMs : ack.clientReadyQueryMs

    if (hostReadyAt !== undefined) effective.hostReadyAt = hostReadyAt
    if (clientReadyAt !== undefined) effective.clientReadyAt = clientReadyAt
    if (readyHostPid !== undefined) effective.readyHostPid = readyHostPid
    if (readyHostPort !== undefined) effective.readyHostPort = readyHostPort
    if (clientReadyQueryMs !== undefined) effective.clientReadyQueryMs = clientReadyQueryMs
    if (Number.isInteger(ack.ackProtocol) && ack.ackProtocol >= 1
      && (!Number.isInteger(effective.ackProtocol) || effective.ackProtocol < ack.ackProtocol)) {
      effective.ackProtocol = ack.ackProtocol
    }
  }

  // Monotonic outcome projection: failed is never upgraded by ack.
  if (effective.result === 'failed') return effective

  const effHostMs = validIsoMs(effective.hostReadyAt)
  const effClientMs = validIsoMs(effective.clientReadyAt)
  const hasValidHostPid = Number.isInteger(effective.readyHostPid) && effective.readyHostPid > 0
  const isNewOrSplitProtocol = ackValid || (Number.isInteger(effective.ackProtocol) && effective.ackProtocol >= 2)
  const hasProfileIdentity = !isNewOrSplitProtocol || (typeof effective.profileId === 'string' && effective.profileId !== '')
  const ackProvidesFullEvidence = !ackValid || (
    Number.isInteger(ack.readyHostPid) && ack.readyHostPid > 0
    && Number.isFinite(validIsoMs(ack.hostReadyAt))
    && (!Number.isFinite(minHostMs) || validIsoMs(ack.hostReadyAt) >= minHostMs)
    && Number.isFinite(validIsoMs(ack.clientReadyAt))
    && validIsoMs(ack.clientReadyAt) >= validIsoMs(ack.hostReadyAt)
  )
  const fullRecoveryEvidence = hasProfileIdentity
    && hasValidHostPid
    && ackProvidesFullEvidence
    && Number.isFinite(opStartMs)
    && Number.isFinite(minHostMs)
    && Number.isFinite(effHostMs) && effHostMs >= minHostMs
    && Number.isFinite(effClientMs) && effClientMs >= effHostMs
    && effective.relaunchAlive !== false

  if (effective.result === 'ok') {
    if (fullRecoveryEvidence && effective.reason === 'ready-host-only') {
      effective.reason = 'ready-without-port'
      delete effective.summaryOverride
    }
    return effective
  }
  if (effective.result === 'unknown') {
    if (effective.reason === 'ready-unconfirmed'
      && effective.helperVerified === true
      && fullRecoveryEvidence) {
      effective.phase = 'done'
      effective.result = 'ok'
      effective.reason = 'late-receipt'
      effective.needsManualCheck = false
      delete effective.summaryOverride
    }
  }
  return effective
}

module.exports = {
  TERMINAL_OP_RESULTS,
  validateOpRecord,
  parseOpRecordRaw,
  validateAckRecord,
  parseAckRecord,
  validIsoMs,
  mergeOpUpdate,
  buildHostAckRecord,
  projectOpWithAck,
  redactHandoffFile,
}
