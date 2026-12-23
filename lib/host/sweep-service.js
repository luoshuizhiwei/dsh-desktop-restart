/**
 * 快照候选扫描与删除批控制服务（配合 lib/sweep.js）。
 * 封装扫描进度、取消句柄、一次性 previewId 批次与 deleteEpoch 失效逻辑。
 */

// 客户端二击确认窗口为 6 秒；服务端批次有效期收紧至 15 秒（含 IPC/事件循环抖动余量），防止旧预览长期有效。
const SWEEP_BATCH_TTL_MS = 15 * 1000

/**
 * 创建快照扫描服务。
 * @param {object} deps - 依赖与配置。
 */
export function createSweepService(deps) {
  const {
    config,
    settingsFile,
    sweepStartDelayMs,
    minOrphanAgeMs,
    tmpdir,
    randomUUID,
    readSettings,
    sweepOrphanSnapshots,
    sweepSummaryOf,
    logger,
    isRestartPreempting,
    isDisposed,
  } = deps

  const startedAtMs = Date.now() - Math.round(process.uptime() * 1000)
  let sweepLast = null
  let sweeping = null
  let sweepingKind = null
  let sweepControl = null
  let sweepActiveBatch = null
  let sweepDeleteEpoch = 0
  let startupScan = null

  /**
   * 是否允许「真正删除候选项」。与「扫描」分开，默认关闭：
   * 删除不可逆，必须由用户显式打开，且每次删除仍要带 delete=1。
   * @param {Record<string, unknown>} [settings] - 设置对象。
   * @returns {boolean} 允许删除时为 true。
   */
  function sweepDeleteEnabled(settings = readSettings(settingsFile)) {
    const stored = settings.sweepDelete
    if (typeof stored === 'boolean') return stored
    return config.sweepDelete === true
  }

  /**
   * 当前是否开启「启动时自动扫描」：用户改过的值优先，否则看 config。
   * @param {Record<string, unknown>} [settings] - 设置对象。
   * @returns {boolean} 开启时为 true。
   */
  function sweepEnabled(settings = readSettings(settingsFile)) {
    const stored = settings.sweep
    if (typeof stored === 'boolean') return stored
    return config.sweep === true
  }

  /** 把扫描模块给的一行诊断写进插件日志。 */
  const sweepLog = (line) => {
    try {
      logger('dsh-desktop-restart').info('%s', line)
    } catch {
      /* 日志不可用不影响扫描 */
    }
  }

  function runDeleteSweep(previewId) {
    if (sweeping !== null) {
      return Promise.resolve({
        conflict: true,
        status: 409,
        error: '当前有扫描或清理任务正在进行，请稍候再试',
        reason: 'scan-in-progress',
        last: sweepLast,
      })
    }
    if (isRestartPreempting()) {
      return Promise.resolve(sweepSummaryOf({ partial: true, error: { code: 'restart-priority' }, removed: [], failed: [], candidates: [] }, null))
    }
    const buildSkippedSummary = (skipReason) => {
      const prev = sweepLast ?? {}
      const candidates = Array.isArray(prev.candidates) ? prev.candidates : []
      return {
        at: new Date().toISOString(),
        scanned: Number(prev.scanned) || 0,
        removed: 0,
        failed: 0,
        bytes: 0,
        candidateCount: Number(prev.candidateCount) || candidates.length,
        candidateBytes: Number(prev.candidateBytes) || 0,
        candidates,
        removedNames: [],
        freedBytes: 0,
        skippedCount: candidates.length || Number(prev.candidateCount) || 0,
        skipReason,
        previewId: null,
        error: null,
        partial: false,
        prefiltered: Number(prev.prefiltered) || 0,
      }
    }
    if (sweepActiveBatch === null || !sweepDeleteEnabled()) {
      return Promise.resolve(buildSkippedSummary('not-previewed'))
    }
    if (typeof previewId !== 'string' || previewId === '') {
      return Promise.resolve(buildSkippedSummary('not-previewed'))
    }
    if (previewId !== sweepActiveBatch.previewId) {
      return Promise.resolve(buildSkippedSummary('preview-expired'))
    }
    const batchAgeMs = Date.now() - sweepActiveBatch.issuedAtMs
    if (sweepActiveBatch.deleteEpoch !== sweepDeleteEpoch || !Number.isFinite(batchAgeMs) || batchAgeMs < 0 || batchAgeMs > SWEEP_BATCH_TTL_MS) {
      sweepActiveBatch = null
      return Promise.resolve(buildSkippedSummary('preview-expired'))
    }
    // Consume the one-time token before any async await so concurrent/replay calls cannot reuse it.
    const expectedCandidates = sweepActiveBatch.candidates
    sweepActiveBatch = null
    const control = { cancelled: false }
    sweepControl = control
    sweepingKind = 'delete'
    sweeping = sweepOrphanSnapshots({
      tempRoot: tmpdir(),
      startedAtMs,
      minAgeMs: minOrphanAgeMs,
      log: sweepLog,
      deleteCandidates: true,
      expectedCandidates,
      shouldStop: () => control.cancelled || isDisposed() || !sweepDeleteEnabled() || isRestartPreempting(),
    }).then((result) => {
      if (control.cancelled) result.partial = true
      sweepLast = sweepSummaryOf(result, null)
      if (result.candidates?.length > 0 || result.failed.length > 0) {
        sweepLog(`snapshot delete: ${String(result.removed?.length ?? 0)} removed, ${String(result.failed.length)} failed`)
      }
      return sweepLast
    }).catch((error) => {
      sweepLog(`snapshot delete failed: ${String((error && error.message) || error)}`)
      sweepLast = {
        at: new Date().toISOString(),
        scanned: 0,
        removed: 0,
        failed: 0,
        bytes: 0,
        candidateCount: 0,
        candidateBytes: 0,
        skippedCount: 0,
        skipReason: null,
        previewId: null,
        partial: false,
        prefiltered: 0,
        error: { code: typeof error?.code === 'string' ? error.code : 'sweep-crashed' },
      }
      return sweepLast
    }).finally(() => { sweeping = null; sweepingKind = null; sweepControl = null })
    return sweeping
  }

  /**
   * 跑一次扫描；同一时刻只允许一次，并发调用共享同一个结果。
   * @param {boolean | { manual?: boolean, deleteCandidates?: boolean, previewId?: string | null }} [options] - 扫描选项。
   * @returns {Promise<Record<string, unknown>>} 摘要（也会记进 sweepLast）。
   */
  function runSweep(options = {}) {
    const opts = typeof options === 'boolean' ? { deleteCandidates: options, manual: true } : options
    const manual = opts.manual !== false
    if (opts.deleteCandidates === true) return runDeleteSweep(opts.previewId ?? null)
    if (sweeping !== null) {
      if (sweepingKind === 'preview') return sweeping
      return sweeping.then(() => runSweep({ manual, deleteCandidates: false }))
    }
    if (isRestartPreempting()) {
      if (manual) sweepActiveBatch = null
      return Promise.resolve(sweepSummaryOf({ partial: true, error: { code: 'restart-priority' }, removed: [], failed: [], candidates: [] }, null))
    }
    const control = { cancelled: false }
    const scanDeleteEnabled = sweepDeleteEnabled()
    const scanDeleteEpoch = sweepDeleteEpoch
    sweepControl = control
    sweepingKind = 'preview'
    sweeping = sweepOrphanSnapshots({
      tempRoot: tmpdir(),
      startedAtMs,
      minAgeMs: minOrphanAgeMs,
      log: sweepLog,
      deleteCandidates: false,
      shouldStop: () => control.cancelled || isRestartPreempting(),
    }).then((result) => {
      if (control.cancelled) result.partial = true
      let issuedPreviewId = null
      const grantValid = manual
        && !isDisposed()
        && !control.cancelled
        && scanDeleteEnabled === true
        && sweepDeleteEnabled() === true
        && sweepDeleteEpoch === scanDeleteEpoch
        && result.error === null
        && !result.partial
        && Array.isArray(result.candidates)
        && result.candidates.length > 0
      if (grantValid) {
        issuedPreviewId = randomUUID()
        sweepActiveBatch = {
          previewId: issuedPreviewId,
          candidates: result.candidates,
          issuedAtMs: Date.now(),
          deleteEpoch: scanDeleteEpoch,
        }
      } else if (manual) {
        sweepActiveBatch = null
      }
      sweepLast = sweepSummaryOf(result, issuedPreviewId)
      if (result.candidates?.length > 0 || result.failed.length > 0) {
        sweepLog(`snapshot preview: ${String(result.candidates?.length ?? 0)} candidate(s), ${String(result.failed.length)} failed`)
      }
      return sweepLast
    }).catch((error) => {
      if (manual) sweepActiveBatch = null
      sweepLog(`snapshot preview failed: ${String((error && error.message) || error)}`)
      sweepLast = {
        at: new Date().toISOString(),
        scanned: 0,
        removed: 0,
        failed: 0,
        bytes: 0,
        candidateCount: 0,
        candidateBytes: 0,
        skippedCount: 0,
        skipReason: null,
        previewId: null,
        partial: false,
        prefiltered: 0,
        error: { code: typeof error?.code === 'string' ? error.code : 'sweep-crashed' },
      }
      return sweepLast
    }).finally(() => { sweeping = null; sweepingKind = null; sweepControl = null })
    return sweeping
  }

  function startStartupScan(startupSettings) {
    startupScan = startupSettings !== null && sweepEnabled(startupSettings) ? setTimeout(() => {
      if (!isDisposed() && sweepEnabled()) void runSweep({ manual: false, deleteCandidates: false })
    }, sweepStartDelayMs) : null
    startupScan?.unref?.()
    return startupScan
  }

  function cancelActive() {
    if (sweeping === null) return null
    if (sweepControl !== null) sweepControl.cancelled = true
    return sweeping
  }

  function onDeleteToggle(prevDelete, nextDelete) {
    if (nextDelete !== prevDelete || nextDelete === false) {
      if (nextDelete !== prevDelete) sweepDeleteEpoch += 1
      sweepActiveBatch = null
      if (sweepLast !== null && sweepLast.previewId != null) sweepLast = { ...sweepLast, previewId: null }
      if (!nextDelete && sweepingKind === 'delete' && sweepControl !== null) {
        sweepControl.cancelled = true
      }
    }
  }

  function clearBatch() {
    sweepActiveBatch = null
  }

  function dispose() {
    if (startupScan !== null) clearTimeout(startupScan)
    if (sweepControl !== null) sweepControl.cancelled = true
    sweepActiveBatch = null
  }

  return {
    sweepDeleteEnabled,
    sweepEnabled,
    runSweep,
    runDeleteSweep,
    getLast: () => sweepLast,
    isRunning: () => sweeping !== null,
    cancelActive,
    onDeleteToggle,
    clearBatch,
    startStartupScan,
    dispose,
  }
}
