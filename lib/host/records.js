// 操作记录、恢复回执、摘要格式化、原子写入与受限诊断日志工具（从 lib/index.js 抽出）。
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const RESTART_RECEIPT_WINDOW_MS = 5 * 60 * 1000
export const OP_SCHEMA = 1
export const OP_STAGES = ['verify', 'stop', 'portWait', 'launch', 'readyWait', 'ready']

/** 由「上次重启」标记判断这次启动是不是一次重启，并算出回执。 */
export function restartReceipt(marker, restartId, profileId, instanceId, nowMs) {
  if (marker === null || typeof marker !== 'object' || marker.schema !== 1) return null
  if (typeof restartId !== 'string' || restartId === '' || marker.restartId !== restartId) return null
  if (typeof profileId !== 'string' || marker.profileId !== profileId) return null
  if (typeof instanceId !== 'string' || marker.instanceId !== instanceId) return null
  if (marker.status !== 'pending') return null
  const at = typeof marker.requestedAt === 'string' ? marker.requestedAt : ''
  const atMs = Date.parse(at)
  if (!Number.isFinite(atMs) || nowMs < atMs || nowMs - atMs > RESTART_RECEIPT_WINDOW_MS) return null
  return { restartId, profileId, requestedAt: at, hostReadyAt: new Date(nowMs).toISOString(), downtimeMs: nowMs - atMs }
}

/** 临时文件 + 改名原子写 JSON。 */
export function writeJsonAtomic(file, value) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    renameSync(temporary, file)
    return true
  } catch {
    try { unlinkSync(temporary) } catch { /* absent */ }
    return false
  }
}

/** 非负整数规范化，否则 null。 */
export function nonNegativeIntOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null
}

/** 判断操作记录是否符合当前宿主的恢复回执绑定资格。 */
export function isRecoveryEligible(op, profileId, hostPid) {
  if (op === null || typeof op !== 'object') return false
  if (op.profileId !== profileId || op.readyHostPid !== hostPid) return false
  if (typeof op.clientReadyAt === 'string' && op.clientReadyAt !== '') return false
  if (op.result === 'pending') return true
  if (op.result === 'unknown' && op.reason === 'ready-unconfirmed' && op.helperVerified === true && op.relaunchAlive !== false) return true
  if (op.result === 'ok' && op.reason === 'ready-host-only') return true
  return false
}

/** 规范化「这次重启动手那一刻打断了什么」清单。 */
export function interruptedSummaryOf(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const count = (value) => Number.isInteger(value) && value >= 0 ? value : 0
  const turns = count(raw.turns)
  const queued = count(raw.queued)
  const jobs = count(raw.jobs)
  const sessions = []
  if (Array.isArray(raw.sessions)) {
    for (const item of raw.sessions) {
      if (sessions.length >= 5) break
      if (item === null || typeof item !== 'object') continue
      const title = typeof item.title === 'string' ? item.title.trim() : ''
      if (title === '') continue
      sessions.push({ id: typeof item.id === 'string' ? item.id.slice(0, 96) : '', title: title.slice(0, 60) })
    }
  }
  const jobNames = []
  if (Array.isArray(raw.jobNames)) {
    for (const item of raw.jobNames) {
      if (jobNames.length >= 5) break
      if (typeof item === 'string' && item.trim() !== '') jobNames.push(item.trim().slice(0, 60))
    }
  }
  if (turns === 0 && queued === 0 && jobs === 0 && sessions.length === 0 && jobNames.length === 0) return null
  return { turns, queued, jobs, sessions, jobNames }
}

/** 把 op 记录折成界面摘要。 */
export function opSummary(op, nowMs) {
  if (op === null) return null
  const startedAtMs = Date.parse(String(op.startedAt ?? ''))
  const rawStages = op.stages !== null && typeof op.stages === 'object' ? op.stages : {}
  const stages = {}
  for (const key of OP_STAGES) {
    const value = nonNegativeIntOrNull(rawStages[key])
    if (value !== null) stages[key] = value
  }
  const result = op.result === 'ok' || op.result === 'failed' || op.result === 'unknown' ? op.result : 'pending'
  return {
    id: String(op.id),
    phase: typeof op.phase === 'string' ? op.phase.slice(0, 32) : 'unknown',
    result,
    reason: typeof op.reason === 'string' ? op.reason.slice(0, 64) : null,
    stages,
    ageMs: Number.isFinite(startedAtMs) ? Math.max(0, nowMs - startedAtMs) : null,
    argsPreserved: op.argsPreserved === true,
    helperVerified: op.helperVerified === true,
    needsManualCheck: op.needsManualCheck === true,
    windowMs: nonNegativeIntOrNull(op.windowMs),
    interrupted: interruptedSummaryOf(op.interrupted),
  }
}

/** 把快照扫描结果折成宿主摘要。 */
export function sweepSummaryOf(result, previewId = null) {
  const failed = Array.isArray(result.failed) ? result.failed : []
  const candidates = Array.isArray(result.candidates) ? result.candidates : []
  const skipped = Array.isArray(result.skipped) ? result.skipped : []
  const error = result.error !== null && typeof result.error === 'object'
    ? { code: String(result.error.code ?? 'scan-failed') }
    : null
  return {
    at: new Date().toISOString(),
    scanned: Number(result.scanned) || 0,
    removed: Array.isArray(result.removed) ? result.removed.length : 0,
    failed: failed.length,
    bytes: Number(result.bytes) || 0,
    candidateCount: candidates.length,
    candidateBytes: Number(result.preview?.bytes) || 0,
    candidates: candidates.slice(0, 20).map((entry) => ({
      name: String(entry.name).slice(0, 120),
      bytes: Number(entry.bytes) || 0,
      files: Number(entry.files) || 0,
    })),
    removedNames: (Array.isArray(result.removed) ? result.removed : []).slice(0, 20).map((name) => String(name).slice(0, 120)),
    freedBytes: Number(result.bytes) || 0,
    skippedCount: skipped.length,
    skipReason: typeof result.skipReason === 'string' ? result.skipReason : null,
    previewId: typeof previewId === 'string' && previewId !== '' ? previewId : null,
    error,
    partial: result.partial === true,
    prefiltered: Number(result.prefiltered) || 0,
  }
}

/** 追加一行到诊断日志，超过上限就丢掉最旧的部分。 */
export function appendCappedLog(file, line, maxBytes = 64 * 1024) {
  let text = ''
  try { if (existsSync(file)) text = readFileSync(file, 'utf8') } catch { text = '' }
  text += line
  if (text.length > maxBytes) {
    const tail = text.slice(text.length - maxBytes)
    const cut = tail.indexOf('\n')
    text = cut === -1 ? tail : tail.slice(cut + 1)
  }
  writeFileSync(file, text, 'utf8')
}
