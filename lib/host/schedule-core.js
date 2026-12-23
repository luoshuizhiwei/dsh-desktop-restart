// 定时重启 / 定时关闭 / 等待空闲与关闭判定的纯函数与常量（无文件或进程副作用）。
import { randomUUID } from 'node:crypto'

/** 间隔重启所需的最小运行时长。 */
export const SCHED_MIN_UPTIME_MS = 10 * 60 * 1000
/** 间隔重启距上次自动重启至少要等多久。 */
export const SCHED_MIN_GAP_MS = 4 * 60 * 60 * 1000
/** 熔断窗口与次数：窗口内自动重启达到次数就自动关闭定时并记诊断。 */
export const SCHED_BREAKER_WINDOW_MS = 60 * 60 * 1000
export const SCHED_BREAKER_MAX = 2
/** 每天固定时间的触发窗口：超过这个宽度才轮询到，按「错过」处理，不补。 */
export const SCHED_DAILY_WINDOW_MS = 120 * 1000
/** 执行前提醒的提前量：到点前这段时间内，界面与入口要显式提示并可取消。 */
export const SCHED_WARN_LEAD_MS = 60 * 1000
/** 「推迟」的默认步长（分钟）。业界做法（Breeze / Automox）都是给一个固定档。 */
export const SCHED_POSTPONE_MINUTES = 30
/** 轮询间隔。用轮询而不是 setTimeout(长延时)：休眠唤醒后长延时不可靠。 */
export const SCHED_TICK_MS = 30 * 1000
/** 「等空闲再重启」与定时等待的最长时限（毫秒）。 */
export const WAIT_MAX_MS = 30 * 60 * 1000

/**
 * 本地日期字符串（YYYY-MM-DD）。
 * @param {number} ms - 时刻。
 * @returns {string} 本地日期。
 */
export function localDateOf(ms) {
  const d = new Date(ms)
  return String(d.getFullYear()) + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
}

/**
 * 把「某天的 HH:MM」换算成本地时间戳。
 * @param {string} date - YYYY-MM-DD。
 * @param {string} hhmm - HH:MM。
 * @returns {number | null} 时间戳；格式不对时 null。
 */
export function localTimeOf(date, hhmm) {
  const m = /^(\d{2}):(\d{2})$/u.exec(String(hhmm ?? ''))
  if (m === null) return null
  const hour = Number(m[1])
  const minute = Number(m[2])
  if (hour > 23 || minute > 59) return null
  const d = new Date(date + 'T00:00:00')
  if (Number.isNaN(d.getTime())) return null
  d.setHours(hour, minute, 0, 0)
  return d.getTime()
}

/**
 * 设置里的定时字段规整成可用值。
 *
 * 值与启用分开：`restartHours` / `restartAt` / `shutdownAt` 永远是用户设过的值，
 * `on.*` 才是「这一条现在生不生效」。停用不会清值，所以重启后仍能看到设过什么。
 * @param {Record<string, unknown>} settings - 插件设置。
 */
export function scheduleConfigOf(settings) {
  const hours = Number(settings?.schedRestartHours)
  const restartHours = Number.isFinite(hours) && hours >= 1 && hours <= 72 ? Math.round(hours) : 0
  const restartAt = /^\d{2}:\d{2}$/u.test(String(settings?.schedRestartAt ?? '')) ? String(settings.schedRestartAt) : ''
  const shutdownAt = /^\d{2}:\d{2}$/u.test(String(settings?.schedShutdownAt ?? '')) ? String(settings.schedShutdownAt) : ''
  const flag = (key, hasValue) => (typeof settings?.[key] === 'boolean' ? settings[key] === true : hasValue)
  return {
    restartHours,
    restartAt,
    shutdownAt,
    on: {
      hours: restartHours > 0 && flag('schedHoursOn', true),
      restartAt: restartAt !== '' && flag('schedRestartAtOn', true),
      shutdownAt: shutdownAt !== '' && flag('schedShutdownAtOn', true),
    },
    force: settings?.schedForce === true,
    warn: settings?.schedWarn !== false,
    badge: settings?.schedBadge !== false,
    revisions: settings?.schedRevisions ?? {},
  }
}

// 规则和修订标记一并保存，避免停用再启用或重开后执行旧的推迟任务。
export function schedulePatch(current, patch) {
  const before = scheduleConfigOf(current)
  const after = scheduleConfigOf({ ...current, ...patch })
  const changed = Object.keys(after.on).filter(key => {
    const field = key === 'hours' ? 'restartHours' : key
    return before.on[key] !== after.on[key] || before[field] !== after[field]
  })
  if (changed.length === 0) return patch
  const schedRevisions = { ...before.revisions }
  for (const key of changed) schedRevisions[key] = randomUUID()
  return { ...patch, schedRevisions }
}

export function scheduleRule(config, key) {
  if (!config.on[key]) return null
  const value = key === 'hours' ? config.restartHours : config[key]
  return [key, value, config.revisions[key]].join('/')
}

// 取消一个间隔只移动该次的下一档，不伪造自动重启时间或触发熔断。
export function intervalAt(config, ctx) {
  return Math.max(ctx.startedAtMs + config.restartHours * 3_600_000,
    ctx.startedAtMs + SCHED_MIN_UPTIME_MS,
    ctx.lastAutoRestartMs > 0 ? ctx.lastAutoRestartMs + SCHED_MIN_GAP_MS : 0,
    ctx.intervalAfterMs ?? 0)
}

/**
 * 「下一次定时会在什么时候」—— 纯函数，供 /status 与界面显示。
 */
export function nextScheduleList(config, ctx) {
  const { nowMs, startedAtMs, fired } = ctx
  if (ctx.shutdownWait) return [ctx.shutdownWait]
  if (ctx.postpone !== null && ctx.postpone !== undefined && Number.isFinite(ctx.postpone.untilMs)) {
    return [{
      key: ctx.postpone.key ?? 'postponed',
      kind: ctx.postpone.kind,
      at: ctx.postpone.untilMs,
      source: 'postponed',
    }]
  }
  const on = config.on ?? {
    hours: Number(config.restartHours) > 0,
    restartAt: config.restartAt !== '',
    shutdownAt: config.shutdownAt !== '',
  }
  const candidates = []
  const today = localDateOf(nowMs)
  const dailyAt = (hhmm) => {
    if (hhmm === '') return null
    const target = localTimeOf(today, hhmm)
    if (target === null) return null
    if (target >= startedAtMs && !fired.has(today + ' ' + hhmm) && nowMs - target <= SCHED_DAILY_WINDOW_MS) return target
    const date = new Date(nowMs)
    do { date.setDate(date.getDate() + 1) } while (fired.has(localDateOf(date) + ' ' + hhmm))
    return localTimeOf(localDateOf(date), hhmm)
  }
  const shutdownAt = dailyAt(on.shutdownAt ? config.shutdownAt : '')
  if (shutdownAt !== null) candidates.push({ key: 'shutdownAt', kind: 'shutdown', at: shutdownAt, source: 'daily' })
  const restartAt = dailyAt(on.restartAt ? config.restartAt : '')
  if (restartAt !== null) candidates.push({ key: 'restartAt', kind: 'restart', at: restartAt, source: 'daily' })
  if (on.hours && config.restartHours > 0) {
    candidates.push({ key: 'hours', kind: 'restart', at: intervalAt(config, ctx), source: 'every' })
  }
  candidates.sort((a, b) => a.at - b.at || (a.kind === 'shutdown' ? -1 : 1))
  return candidates
}

/**
 * 下一次定时（最早的）。用于入口标记与临期提醒。
 */
export function nextScheduleOf(config, ctx) {
  const list = nextScheduleList(config, ctx)
  return list.length === 0 ? null : list[0]
}

/**
 * 定时规则的一轮判定（纯函数，单测直接打）。
 */
export function scheduleDecision(config, ctx) {
  const { nowMs, startedAtMs, fired, missed } = ctx
  if (ctx.postpone !== null && ctx.postpone !== undefined && Number.isFinite(ctx.postpone.untilMs)) {
    if (nowMs < ctx.postpone.untilMs) return { action: null, reason: '', key: null }
    return { action: ctx.postpone.kind, reason: 'postponed', key: null }
  }
  const on = config.on ?? {
    hours: Number(config.restartHours) > 0,
    restartAt: config.restartAt !== '',
    shutdownAt: config.shutdownAt !== '',
  }
  const idle = { action: null, reason: '', key: null }
  const today = localDateOf(nowMs)

  const dailyDue = (hhmm, kind) => {
    if (hhmm === '') return null
    const key = today + ' ' + hhmm
    if (fired.has(key)) return null
    const target = localTimeOf(today, hhmm)
    if (target === null) return null
    if (target < startedAtMs) {
      fired.add(key)
      missed?.push({ key, kind, plannedAt: target, reason: 'app-not-running' })
      return null
    }
    if (nowMs < target) return null
    if (nowMs - target > SCHED_DAILY_WINDOW_MS) {
      fired.add(key)
      missed?.push({ key, kind, plannedAt: target, reason: 'window-passed' })
      return null
    }
    return key
  }

  const shutdownKey = dailyDue(on.shutdownAt ? config.shutdownAt : '', 'shutdown')
  if (shutdownKey !== null) return { action: 'shutdown', reason: 'scheduled-daily', key: shutdownKey }

  const dailyKey = dailyDue(on.restartAt ? config.restartAt : '', 'restart')
  if (dailyKey !== null) return { action: 'restart', reason: 'scheduled-daily', key: dailyKey }

  if (on.hours && config.restartHours > 0) {
    if (nowMs >= intervalAt(config, ctx)) return { action: 'restart', reason: 'scheduled-every', key: null }
  }
  return idle
}

/**
 * 「等空闲」的一轮判定（纯函数，单测直接打）。
 */
export function waitingDecision(guard, sinceMs, nowMs, maxMs = WAIT_MAX_MS) {
  if (Number.isFinite(sinceMs) && Number.isFinite(nowMs) && nowMs - sinceMs >= maxMs) return 'timeout'
  if (guard?.active !== true) return 'restart'
  return 'keep'
}

/**
 * 「这一轮答完就重启」还在等吗（纯函数，单测直接打）。
 */
export function turnWaitPending(tasks, targets) {
  if (tasks?.known !== true) return true
  const list = Array.isArray(tasks.runningSessions) ? tasks.runningSessions : []
  const live = new Map()
  for (const item of list) if (item !== null && typeof item === 'object' && typeof item.id === 'string') live.set(item.id, item)
  for (const target of Array.isArray(targets) ? targets : []) {
    if (target === null || typeof target !== 'object' || typeof target.id !== 'string') continue
    const current = live.get(target.id)
    if (current === undefined) continue
    const before = Number.isInteger(target.turnSeq) ? target.turnSeq : null
    const now = Number.isInteger(current.turnSeq) ? current.turnSeq : null
    if (before !== null && now !== null && before !== now) continue
    return true
  }
  return false
}

/**
 * 定时重启提交给 scheduleOnce 的参数。
 */
export function scheduledRestartOptions(force) {
  return force === true ? { force: true, wait: false } : {}
}

/**
 * 定时关闭的一轮判定（纯函数，单测直接打）。
 */
export function shutdownGate(guard, waitSinceMs, nowMs, force, maxMs = WAIT_MAX_MS) {
  const busy = guard?.active === true || guard?.tasks?.known !== true
  if (!busy) return 'run'
  if (force === true) return 'run'
  if (!Number.isFinite(waitSinceMs)) return 'wait'
  return nowMs - waitSinceMs >= maxMs ? 'skip' : 'wait'
}
