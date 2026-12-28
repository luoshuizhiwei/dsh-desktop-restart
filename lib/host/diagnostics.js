/**
 * 公开诊断摘要服务（v5 结构化白名单）：
 * 只输出安全分类、平台与数字指标；绝不拼接原始日志尾行、路径、PID 或标识。
 */

const DIAG_RESULT_ALLOWLIST = new Set(['pending', 'ok', 'failed', 'unknown'])
const DIAG_REASON_ALLOWLIST = new Set([
  'args-uncertain', 'bad-handoff', 'identity-unproven', 'identity-changed',
  'stop-failed', 'host-kill-failed', 'port-foreign', 'port-unowned', 'port-held',
  'relaunch-failed', 'ready-port-missing', 'ready-unverifiable', 'ready-unconfirmed',
  'ready-without-port', 'ready-host-only', 'late-receipt', 'stopped-by-schedule',
  'helper-exited', 'record-missing', 'timeout', 'helper-spawn-failed', 'helper-died',
  'state-write-failed', 'helper-error', 'reclaimed', 'submission-unknown', 'unknown-reason',
])
const DIAG_MISSED_KEY_ALLOWLIST = new Set(['hours', 'restartAt', 'shutdownAt'])
const DIAG_MISSED_REASON_ALLOWLIST = new Set([
  'app-not-running', 'window-passed', 'rule-changed', 'host-restarted',
  'expired-while-closed', 'idle-timeout', 'failed', 'blocked', 'rollback-failed',
])

function allowlistedResult(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  return DIAG_RESULT_ALLOWLIST.has(raw) ? raw : 'unknown'
}

function allowlistedRestartReason(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  return DIAG_REASON_ALLOWLIST.has(raw) ? raw : 'other'
}

function allowlistedMissedKey(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (DIAG_MISSED_KEY_ALLOWLIST.has(raw) || /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u.test(raw)) return raw
  return 'schedule'
}

function allowlistedMissedReason(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  return DIAG_MISSED_REASON_ALLOWLIST.has(raw) ? raw : 'other'
}

function formatSafeIso(raw) {
  const text = String(raw ?? '').trim()
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(text)) return null
  return Number.isFinite(Date.parse(text)) ? text : null
}

function summarizeClientTimingTail(tailLines) {
  if (tailLines.length === 0) return 'client-timing.log: 无'
  const last = tailLines[tailLines.length - 1]
  const ts = formatSafeIso(last.split(/\s+/u)[0])
  const pickInt = (key) => {
    const m = new RegExp(`(?:^|\\s)${key}=(\\d{1,8})(?=\\s|$)`, 'u').exec(last)
    return m ? m[1] : '—'
  }
  const matched = /(?:^|\s)matched=1(?:\s|$)/u.test(last) ? '是' : '否'
  return `client-timing.log: ${tailLines.length} 行；最近样本 ${ts ?? '时间戳无效'} matched=${matched} pageMs=${pickInt('pageMs')} domMs=${pickInt('domMs')} loadMs=${pickInt('loadMs')} ackMs=${pickInt('ackMs')}`
}

function summarizePanelProbeTail(tailLines) {
  if (tailLines.length === 0) return 'panel-probe.log: 无'
  const last = tailLines[tailLines.length - 1]
  const parts = last.trim().split(/\s+/u)
  const ts = formatSafeIso(parts[0])
  const tagRaw = parts.length === 2 ? parts[1] : ''
  const tag = /^(?:opened|layout-unavailable|panel-missing|open-error|fallback|clicked|ok)$/iu.test(tagRaw)
    ? tagRaw.toLowerCase()
    : 'recorded'
  return `panel-probe.log: ${tailLines.length} 行；最近分支 ${ts ?? '时间戳无效'} status=${tag}`
}

/**
 * 创建诊断摘要服务。
 * @param {object} deps - 依赖与只读实例状态。
 * @returns {{ diagnosticsText: (fence: { available: boolean, error: string | null }) => string }} 诊断服务。
 */
export function createDiagnosticsService(deps) {
  const {
    pluginVersion,
    target,
    enabled,
    platformAuth,
    stateDir,
    profileId,
    settingsFile,
    join,
    readdirSync,
    statSync,
    readFileSync,
    restartHistory,
    readSettings,
    scheduleConfigOf,
    nextScheduleOf,
    scheduleClockContext,
    getSchedState,
  } = deps

  function safeFenceCategory(fence) {
    if (!platformAuth) return '未启用检查'
    if (fence?.available) return '可用'
    const text = String(fence?.error ?? '').toLowerCase()
    let category = 'auth-unavailable'
    if (text === '') category = 'service-not-ready'
    else if (text.includes('timeout') || text.includes('timed out')) category = 'auth-timeout'
    else if (text.includes('eacces') || text.includes('eperm') || text.includes('denied') || text.includes('forbidden')) category = 'auth-permission-denied'
    else if (text.includes('missing') || text.includes('not found') || text.includes('unavailable')) category = 'auth-unavailable'
    else category = 'auth-check-error'
    return '不可用（' + category + '；详情见本机日志）'
  }

  /**
   * 拼一段可复制的脱敏诊断摘要。
   * @param {{ available: boolean, error: string | null }} fence - 平台鉴权结论。
   * @returns {string} 纯文本。
   */
  function diagnosticsText(fence) {
    const lines = []
    const safeVersion = typeof pluginVersion === 'string' && /^[0-9A-Za-z._-]{1,32}$/u.test(pluginVersion) ? pluginVersion : '未知'
    lines.push('dsh-desktop-restart 诊断摘要（公开摘要不含路径、标识、进程号与原始日志）')
    lines.push('生成时间: ' + new Date().toISOString())
    lines.push('版本: ' + safeVersion)
    lines.push('平台: ' + String(process.platform))
    lines.push('桌面版: ' + (target === null ? '否' : '是'))
    lines.push('插件启用: ' + (enabled ? '是' : '否'))
    lines.push('平台鉴权: ' + safeFenceCategory(fence))
    try {
      const names = readdirSync(stateDir)
      let bytes = 0
      for (const name of names) {
        try { bytes += Number(statSync(join(stateDir, name)).size) || 0 } catch { /* 统计不到就跳过 */ }
      }
      lines.push('状态目录: ' + String(names.length) + ' 个文件 / ' + String(Math.round(bytes / 1024)) + ' KB')
    } catch { lines.push('状态目录: 读取失败') }
    lines.push('')
    lines.push('最近重启（最多 3 条记录）:')
    try {
      const history = restartHistory(stateDir, 3, profileId)
      if (history.items.length === 0) lines.push('  （没有记录）')
      history.items.forEach((item, index) => {
        const safeResult = allowlistedResult(item.result)
        const safeReason = item.reason !== null ? allowlistedRestartReason(item.reason) : null
        const parts = [String(index + 1) + ')', item.at, safeResult]
        if (safeReason !== null) parts.push('原因=' + safeReason)
        const ackStatus = safeReason === 'stopped-by-schedule' || item.receiptStatus === 'not-applicable'
          ? '不适用'
          : (safeReason === 'ready-host-only' || item.receiptStatus === 'host-only'
            ? '仅宿主就绪'
            : (item.receiptStatus === 'confirmed' ? '已确认' : '未确认'))
        parts.push('回执=' + ackStatus)
        if (Number.isFinite(item.totalMs)) parts.push('总耗时=' + String(Math.round(item.totalMs / 1000)) + 's')
        if (Number.isFinite(item.readyWaitMs)) parts.push('等就绪=' + String(Math.round(item.readyWaitMs / 1000)) + 's')
        if (Number.isFinite(item.windowMs)) parts.push('窗口=' + String(Math.round(item.windowMs / 1000)) + 's')
        lines.push('  ' + parts.join(' '))
      })
      if (history.stats !== null) {
        lines.push('最近 ' + String(history.items.length) + ' 条记录中的有效重启统计（'
          + (history.stats.metric === 'window' ? '窗口恢复耗时' : '等待就绪耗时')
          + '）: n=' + String(history.stats.n)
          + ' 中位=' + String(Math.round(history.stats.medianMs / 1000)) + 's'
          + ' 最小=' + String(Math.round(history.stats.minMs / 1000)) + 's'
          + ' 最大=' + String(Math.round(history.stats.maxMs / 1000)) + 's')
      }
    } catch { lines.push('  （读取失败）') }
    lines.push('')
    lines.push('定时:')
    try {
      const settings = readSettings(settingsFile)
      const schedState = getSchedState()
      const schedCfg = scheduleConfigOf(settings)
      const next = nextScheduleOf(schedCfg, scheduleClockContext(schedCfg))
      lines.push('  忽略隐藏后台子代理: ' + (settings?.ignoreSubagents !== false ? '开' : '关'))
      lines.push('  重启状态轻提示: ' + (settings?.showToasts !== false ? '开' : '关'))
      const customPlans = Array.isArray(schedCfg.plans) ? schedCfg.plans : []
      const enabledCustomPlans = customPlans.filter((p) => p.enabled === true).length
      lines.push('  日历定时计划: ' + String(customPlans.length) + ' 条（启用 ' + String(enabledCustomPlans) + ' 条）')
      const brk = schedCfg.breaker ?? { enabled: true, max: 2, windowMin: 60 }
      lines.push('  熔断: ' + (brk.enabled !== false ? '启用（' + String(brk.windowMin) + ' 分钟内 ' + String(brk.max) + ' 次）' : '已关闭'))
      lines.push('  下次: ' + (next === null ? '无' : new Date(next.at).toISOString() + '（' + (next.kind === 'shutdown' ? '关闭' : '重启') + '）'))
      lines.push('  上次执行: ' + (schedState.lastFire === null
        ? '无'
        : new Date(schedState.lastFire.actualAt).toISOString() + ' 偏差=' + String(Math.round(schedState.lastFire.driftMs / 1000)) + 's'))
      const lastMissed = schedState.missed.length > 0 ? schedState.missed[schedState.missed.length - 1] : null
      lines.push('  最近错过: ' + (lastMissed === null ? '无' : allowlistedMissedKey(lastMissed.key) + '（' + allowlistedMissedReason(lastMissed.reason) + '）'))
    } catch { lines.push('  （读取失败）') }
    lines.push('')
    for (const [name, formatter] of [['client-timing.log', summarizeClientTimingTail], ['panel-probe.log', summarizePanelProbeTail]]) {
      try {
        const text = readFileSync(join(stateDir, name), 'utf8')
        const tail = text.split('\n').filter((line) => line.trim() !== '')
        lines.push(formatter(tail))
      } catch { lines.push(name + ': 无') }
    }
    lines.push('完整本机诊断请查看状态目录下的 restart-*.log，勿直接上传含路径或凭据的原文件。')
    return lines.join('\n')
  }

  return { diagnosticsText }
}
