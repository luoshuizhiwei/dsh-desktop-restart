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
/** 自定义日历定时计划数量上限。 */
export const SCHED_MAX_PLANS = 12
/** 自定义定时计划的 key 前缀（与旧有 hours / restartAt / shutdownAt 区分）。 */
export const SCHED_PLAN_PREFIX = 'plan:'
/** 自定义计划允许的重复模式与自定义单位。 */
export const SCHED_PLAN_REPEATS = Object.freeze(['once', 'daily', 'weekly', 'monthly', 'yearly', 'custom'])
export const SCHED_PLAN_UNITS = Object.freeze(['day', 'week', 'month', 'year'])
const PLAN_ID_RE = /^[A-Za-z0-9_-]{1,40}$/u
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/u
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/u
const PLAN_LABEL_MAX = 40
const DAY_MS = 86_400_000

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
 * 校验公历本地日期字符串（YYYY-MM-DD），拒绝 2026-02-29 / 2026-04-31 等不存在的日期。
 * @param {unknown} dateStr - 待校验字符串。
 * @returns {boolean} 是否合法。
 */
export function isValidLocalDate(dateStr) {
  if (typeof dateStr !== 'string') return false
  const m = DATE_RE.exec(dateStr)
  if (m === null) return false
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (y < 1970 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return false
  const dt = new Date(Date.UTC(y, mo - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d
}

/** 某公历年月的天数（month 为 1–12，自动处理闰年）。 */
export function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

function utcDayNumber(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number)
  return Math.floor(Date.UTC(y, m - 1, d) / DAY_MS)
}

function dateFromUtcDay(dayNum) {
  const dt = new Date(dayNum * DAY_MS)
  return String(dt.getUTCFullYear()).padStart(4, '0')
    + '-' + String(dt.getUTCMonth() + 1).padStart(2, '0')
    + '-' + String(dt.getUTCDate()).padStart(2, '0')
}

function dayOfWeekOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay()
}

/** 计划键名与操作类型是否匹配（兼容旧 key 与 plan:<id>）。 */
export function isValidScheduleKey(key, kind) {
  if (key === 'shutdownAt') return kind === 'shutdown'
  if (key === 'hours' || key === 'restartAt') return kind === 'restart'
  if (typeof key === 'string' && key.startsWith(SCHED_PLAN_PREFIX)) {
    return PLAN_ID_RE.test(key.slice(SCHED_PLAN_PREFIX.length)) && (kind === 'restart' || kind === 'shutdown')
  }
  return false
}

/** 生成自定义计划在 fired 集合中的唯一键（与旧每日 key 隔离）。 */
export function planFiredKey(plan, dateStr, timeStr = plan.time) {
  return SCHED_PLAN_PREFIX + plan.id + '@' + dateStr + ' ' + timeStr
}

/** 从配置中按 key 查找自定义计划。 */
export function planByKey(config, key) {
  if (typeof key !== 'string' || !key.startsWith(SCHED_PLAN_PREFIX)) return null
  const id = key.slice(SCHED_PLAN_PREFIX.length)
  return Array.isArray(config?.plans) ? (config.plans.find((p) => p.id === id) ?? null) : null
}

/** 判断某条规则（旧 key 或 plan:<id>）当前是否启用。 */
export function isRuleEnabled(config, key) {
  if (typeof key === 'string' && key.startsWith(SCHED_PLAN_PREFIX)) {
    const plan = planByKey(config, key)
    return plan !== null && plan.enabled === true
  }
  return config?.on?.[key] === true
}

/** 配置里是否有任一启用的定时规则（含自定义计划）。 */
export function hasEnabledSchedule(config) {
  const on = config?.on ?? {}
  if (on.hours === true || on.restartAt === true || on.shutdownAt === true) return true
  return Array.isArray(config?.plans) && config.plans.some((p) => p.enabled === true)
}

/**
 * 校验并规整单条自定义日历定时计划。
 * @param {unknown} raw - 原始输入。
 * @param {{ requireId?: boolean, nowMs?: number, checkPastOnce?: boolean }} [opts] - 校验选项。
 * @returns {{ ok: true, plan: object } | { ok: false, error: string }} 校验结果。
 */
export function normalizePlanInput(raw, opts = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '定时计划必须是对象' }
  }
  let id
  if (raw.id === undefined || raw.id === null || raw.id === '') {
    if (opts.requireId === true) return { ok: false, error: '缺少定时计划 id' }
    id = randomUUID().slice(0, 12)
  } else if (typeof raw.id === 'string' && PLAN_ID_RE.test(raw.id)) {
    id = raw.id
  } else {
    return { ok: false, error: '定时计划 id 格式不合法' }
  }
  const enabled = raw.enabled === undefined ? true : raw.enabled
  if (typeof enabled !== 'boolean') return { ok: false, error: 'enabled 必须是布尔值' }
  const kind = raw.kind
  if (kind !== 'restart' && kind !== 'shutdown') return { ok: false, error: 'kind 必须是 restart 或 shutdown' }
  const date = raw.date
  if (!isValidLocalDate(date)) return { ok: false, error: 'date 必须是合法的 YYYY-MM-DD 日期' }
  const time = raw.time
  if (typeof time !== 'string' || !TIME_RE.test(time)) return { ok: false, error: 'time 必须是 HH:MM（00:00–23:59）' }
  const repeat = raw.repeat
  if (!SCHED_PLAN_REPEATS.includes(repeat)) return { ok: false, error: 'repeat 不受支持' }

  let every = 1
  let unit = repeat === 'weekly' ? 'week' : repeat === 'monthly' ? 'month' : repeat === 'yearly' ? 'year' : 'day'
  if (repeat === 'custom') {
    const n = Number(raw.every)
    if (!Number.isInteger(n) || n < 1 || n > 365) return { ok: false, error: '自定义间隔 every 必须为 1–365 的整数' }
    if (!SCHED_PLAN_UNITS.includes(raw.unit)) return { ok: false, error: '自定义单位 unit 必须是 day/week/month/year' }
    every = n
    unit = raw.unit
  }

  let weekdays
  if (repeat === 'weekly' || (repeat === 'custom' && unit === 'week')) {
    if (raw.weekdays === undefined || raw.weekdays === null) {
      weekdays = [dayOfWeekOf(date)]
    } else {
      if (!Array.isArray(raw.weekdays) || raw.weekdays.length === 0) {
        return { ok: false, error: 'weekdays 至少需选择一天（0–6）' }
      }
      const unique = new Set()
      for (const item of raw.weekdays) {
        if (!Number.isInteger(item) || item < 0 || item > 6) {
          return { ok: false, error: 'weekdays 元素必须是 0–6 的整数' }
        }
        unique.add(item)
      }
      weekdays = [...unique].sort((a, b) => a - b)
    }
  }

  let label = ''
  if (raw.label !== undefined && raw.label !== null) {
    if (typeof raw.label !== 'string') return { ok: false, error: 'label 必须是字符串' }
    if (/[\x00-\x1f\x7f]/u.test(raw.label)) return { ok: false, error: 'label 不能包含控制字符' }
    label = raw.label.trim()
    if (label.length > PLAN_LABEL_MAX) return { ok: false, error: `label 最多 ${PLAN_LABEL_MAX} 个字符` }
  }

  let force
  if (raw.force !== undefined && raw.force !== null) {
    if (typeof raw.force !== 'boolean') return { ok: false, error: 'force 必须是布尔值' }
    force = raw.force
  }

  if (opts.checkPastOnce === true && enabled === true && repeat === 'once') {
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
    const target = localTimeOf(date, time)
    if (target === null || target + SCHED_DAILY_WINDOW_MS < nowMs) {
      return { ok: false, error: '一次性定时必须晚于当前时间' }
    }
  }

  const plan = { id, enabled, kind, date, time, repeat, every, unit }
  if (weekdays !== undefined) plan.weekdays = weekdays
  if (label !== '') plan.label = label
  if (force !== undefined) plan.force = force
  return { ok: true, plan }
}

function normalizePlansFromSettings(rawPlans) {
  if (!Array.isArray(rawPlans)) return []
  const seen = new Set()
  const out = []
  for (const item of rawPlans) {
    if (out.length >= SCHED_MAX_PLANS) break
    const res = normalizePlanInput(item, { requireId: true, checkPastOnce: false })
    if (!res.ok || seen.has(res.plan.id)) continue
    seen.add(res.plan.id)
    out.push(res.plan)
  }
  return out
}

function planSignature(plan) {
  return JSON.stringify([
    plan.enabled, plan.kind, plan.date, plan.time,
    plan.repeat, plan.every, plan.unit, plan.weekdays ?? null,
    typeof plan.force === 'boolean' ? plan.force : null,
  ])
}

/** 计算某条定时规则（含日历计划单条覆盖）最终生效的强制执行标志。 */
export function effectiveScheduleForce(config, key) {
  if (typeof key === 'string' && key.startsWith(SCHED_PLAN_PREFIX)) {
    const plan = planByKey(config, key)
    if (plan !== null && typeof plan.force === 'boolean') return plan.force
  }
  return config?.force === true
}

/**
 * 判断某自定义计划在指定本地日期（YYYY-MM-DD）是否应触发。
 * 规则：月末锚定按 plan.date 的日 clamp 到当月最后一天（不漂移）；周/日用 UTC 整数日序号避免夏令时偏移。
 */
export function planOccursOnDate(plan, dateStr) {
  if (!plan || !isValidLocalDate(dateStr) || dateStr < plan.date) return false
  if (plan.repeat === 'once') return dateStr === plan.date
  const targetDay = utcDayNumber(dateStr)
  const anchorDay = utcDayNumber(plan.date)
  if (plan.repeat === 'daily' || (plan.repeat === 'custom' && plan.unit === 'day')) {
    const step = plan.repeat === 'daily' ? 1 : plan.every
    return (targetDay - anchorDay) % step === 0
  }
  if (plan.repeat === 'weekly' || (plan.repeat === 'custom' && plan.unit === 'week')) {
    const step = plan.repeat === 'weekly' ? 1 : plan.every
    const anchorWeekStart = anchorDay - dayOfWeekOf(plan.date)
    const weekIndex = Math.floor((targetDay - anchorWeekStart) / 7)
    const days = Array.isArray(plan.weekdays) && plan.weekdays.length > 0 ? plan.weekdays : [dayOfWeekOf(plan.date)]
    return weekIndex >= 0 && weekIndex % step === 0 && days.includes(dayOfWeekOf(dateStr))
  }
  const [ay, am, ad] = plan.date.split('-').map(Number)
  const [ty, tm, td] = dateStr.split('-').map(Number)
  if (plan.repeat === 'monthly' || (plan.repeat === 'custom' && plan.unit === 'month')) {
    const step = plan.repeat === 'monthly' ? 1 : plan.every
    const monthDiff = (ty - ay) * 12 + (tm - am)
    return monthDiff >= 0 && monthDiff % step === 0 && td === Math.min(ad, daysInMonth(ty, tm))
  }
  if (plan.repeat === 'yearly' || (plan.repeat === 'custom' && plan.unit === 'year')) {
    const step = plan.repeat === 'yearly' ? 1 : plan.every
    const yearDiff = ty - ay
    return yearDiff >= 0 && yearDiff % step === 0 && tm === am && td === Math.min(ad, daysInMonth(ty, tm))
  }
  return false
}

/** 计算自定义计划从当前时刻起的下一次有效触发时刻（含窗口内未错过且未 fired）。 */
export function nextPlanOccurrence(plan, ctx) {
  if (!plan || plan.enabled !== true) return null
  const { nowMs, startedAtMs, fired } = ctx
  const today = localDateOf(nowMs)
  const eligible = (dateStr) => {
    const at = localTimeOf(dateStr, plan.time)
    if (at === null) return null
    if (fired.has(planFiredKey(plan, dateStr))) return null
    if (at < startedAtMs) return null
    if (nowMs - at > SCHED_DAILY_WINDOW_MS) return null
    return at
  }
  if (plan.repeat === 'once') {
    const at = eligible(plan.date)
    return at === null ? null : { date: plan.date, at }
  }
  const todayDay = utcDayNumber(today)
  const anchorDay = utcDayNumber(plan.date)
  if (plan.repeat === 'daily' || (plan.repeat === 'custom' && plan.unit === 'day')) {
    const step = plan.repeat === 'daily' ? 1 : plan.every
    let k = todayDay <= anchorDay ? 0 : Math.floor((todayDay - anchorDay) / step)
    for (let i = 0; i < 200; i++, k++) {
      const dateStr = dateFromUtcDay(anchorDay + k * step)
      const at = eligible(dateStr)
      if (at !== null) return { date: dateStr, at }
    }
    return null
  }
  if (plan.repeat === 'weekly' || (plan.repeat === 'custom' && plan.unit === 'week')) {
    const step = plan.repeat === 'weekly' ? 1 : plan.every
    const anchorWeekStart = anchorDay - dayOfWeekOf(plan.date)
    const days = Array.isArray(plan.weekdays) && plan.weekdays.length > 0
      ? [...plan.weekdays].sort((a, b) => a - b)
      : [dayOfWeekOf(plan.date)]
    let w = todayDay <= anchorWeekStart ? 0 : Math.floor((todayDay - anchorWeekStart) / (7 * step))
    for (let i = 0; i < 104; i++, w++) {
      const weekStart = anchorWeekStart + w * 7 * step
      for (const dow of days) {
        const dNum = weekStart + dow
        if (dNum < anchorDay || dNum < todayDay) continue
        const dateStr = dateFromUtcDay(dNum)
        const at = eligible(dateStr)
        if (at !== null) return { date: dateStr, at }
      }
    }
    return null
  }
  const [ay, am, ad] = plan.date.split('-').map(Number)
  const [ty, tm] = today.split('-').map(Number)
  if (plan.repeat === 'monthly' || (plan.repeat === 'custom' && plan.unit === 'month')) {
    const step = plan.repeat === 'monthly' ? 1 : plan.every
    const monthDiff = (ty - ay) * 12 + (tm - am)
    let k = monthDiff <= 0 ? 0 : Math.floor(monthDiff / step)
    for (let i = 0; i < 200; i++, k++) {
      const total = (am - 1) + k * step
      const y = ay + Math.floor(total / 12)
      const m = (total % 12) + 1
      if (y > 2100) return null
      const dateStr = String(y).padStart(4, '0') + '-' + String(m).padStart(2, '0') + '-' + String(Math.min(ad, daysInMonth(y, m))).padStart(2, '0')
      if (dateStr < today) continue
      const at = eligible(dateStr)
      if (at !== null) return { date: dateStr, at }
    }
    return null
  }
  if (plan.repeat === 'yearly' || (plan.repeat === 'custom' && plan.unit === 'year')) {
    const step = plan.repeat === 'yearly' ? 1 : plan.every
    const yearDiff = ty - ay
    let k = yearDiff <= 0 ? 0 : Math.floor(yearDiff / step)
    for (let i = 0; i < 200; i++, k++) {
      const y = ay + k * step
      if (y > 2100) return null
      const dateStr = String(y).padStart(4, '0') + '-' + String(am).padStart(2, '0') + '-' + String(Math.min(ad, daysInMonth(y, am))).padStart(2, '0')
      if (dateStr < today) continue
      const at = eligible(dateStr)
      if (at !== null) return { date: dateStr, at }
    }
    return null
  }
  return null
}

/**
 * 设置里的定时字段规整成可用值。
 *
 * 值与启用分开：`restartHours` / `restartAt` / `shutdownAt` 永远是用户设过的值，
 * `on.*` 才是「这一条现在生不生效」。停用不会清值，所以重启后仍能看到设过什么。
 * 新增 `plans` 保存自定义日历定时计划（仅一次/每天/每周/每月/每年/自定义）。
 * @param {Record<string, unknown>} settings - 插件设置。
 */
export function scheduleConfigOf(settings) {
  const hours = Number(settings?.schedRestartHours)
  const restartHours = Number.isFinite(hours) && hours >= 1 && hours <= 72 ? Math.round(hours) : 0
  const restartAt = TIME_RE.test(String(settings?.schedRestartAt ?? '')) ? String(settings.schedRestartAt) : ''
  const shutdownAt = TIME_RE.test(String(settings?.schedShutdownAt ?? '')) ? String(settings.schedShutdownAt) : ''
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
    plans: normalizePlansFromSettings(settings?.schedPlans),
    force: settings?.schedForce === true,
    warn: settings?.schedWarn !== false,
    badge: settings?.schedBadge !== false,
    breaker: {
      enabled: settings?.schedBreakerOn !== false,
      max: (() => {
        const n = Number(settings?.schedBreakerMax)
        return Number.isInteger(n) && n >= 1 && n <= 10 ? n : SCHED_BREAKER_MAX
      })(),
      windowMin: (() => {
        const n = Number(settings?.schedBreakerWindowMin)
        return Number.isInteger(n) && n >= 15 && n <= 240 ? n : Math.round(SCHED_BREAKER_WINDOW_MS / 60_000)
      })(),
    },
    revisions: settings?.schedRevisions ?? {},
    // 2026-12-28（issue #11 收尾）：旧的每日定时是否已经并进日历计划（没有旧值可迁移也算已合并）。
    // 客户端据此决定是否还显示「每日定时重启 / 每日定时关闭」这两行旧入口。
    legacyMigrated: restartAt === '' && shutdownAt === '',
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
  const beforePlans = new Map(before.plans.map((p) => [p.id, p]))
  const afterPlans = new Map(after.plans.map((p) => [p.id, p]))
  for (const [id, plan] of beforePlans) {
    const next = afterPlans.get(id)
    if (next === undefined || planSignature(plan) !== planSignature(next)) changed.push(SCHED_PLAN_PREFIX + id)
  }
  for (const [id] of afterPlans) {
    if (!beforePlans.has(id)) changed.push(SCHED_PLAN_PREFIX + id)
  }
  if (changed.length === 0) return patch
  const schedRevisions = { ...before.revisions }
  for (const key of changed) schedRevisions[key] = randomUUID()
  return { ...patch, schedRevisions }
}

export function scheduleRule(config, key) {
  if (typeof key === 'string' && key.startsWith(SCHED_PLAN_PREFIX)) {
    const plan = planByKey(config, key)
    if (plan === null || plan.enabled !== true) return null
    return [
      key,
      plan.kind,
      plan.repeat,
      plan.every,
      plan.unit,
      (plan.weekdays ?? []).join(','),
      plan.date,
      plan.time,
      config.revisions[key],
    ].join('/')
  }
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
  for (const plan of Array.isArray(config.plans) ? config.plans : []) {
    if (!plan.enabled) continue
    const hit = nextPlanOccurrence(plan, ctx)
    if (hit !== null) {
      candidates.push({
        key: SCHED_PLAN_PREFIX + plan.id,
        kind: plan.kind,
        at: hit.at,
        source: 'plan',
      })
    }
  }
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

  const plans = Array.isArray(config.plans) ? config.plans : []
  const planDue = (targetKind) => {
    const hits = []
    for (const plan of plans) {
      if (!plan.enabled || plan.kind !== targetKind) continue
      const matchDate = plan.repeat === 'once' ? plan.date : (planOccursOnDate(plan, today) ? today : null)
      if (matchDate === null) continue
      const firedKey = planFiredKey(plan, matchDate)
      if (fired.has(firedKey)) continue
      const target = localTimeOf(matchDate, plan.time)
      if (target === null) continue
      if (target < startedAtMs) {
        fired.add(firedKey)
        missed?.push({ key: firedKey, kind: plan.kind, plannedAt: target, reason: 'app-not-running' })
        continue
      }
      if (nowMs < target) continue
      if (nowMs - target > SCHED_DAILY_WINDOW_MS) {
        fired.add(firedKey)
        missed?.push({ key: firedKey, kind: plan.kind, plannedAt: target, reason: 'window-passed' })
        continue
      }
      hits.push({ key: firedKey, planKey: SCHED_PLAN_PREFIX + plan.id, plannedAt: target, kind: plan.kind })
    }
    hits.sort((a, b) => a.plannedAt - b.plannedAt)
    return hits.length > 0 ? hits[0] : null
  }

  const shutdownKey = dailyDue(on.shutdownAt ? config.shutdownAt : '', 'shutdown')
  if (shutdownKey !== null) return { action: 'shutdown', reason: 'scheduled-daily', key: shutdownKey }

  const planShutdown = planDue('shutdown')
  if (planShutdown !== null) {
    return {
      action: 'shutdown',
      reason: 'scheduled-plan',
      key: planShutdown.key,
      planKey: planShutdown.planKey,
      plannedAt: planShutdown.plannedAt,
    }
  }

  const dailyKey = dailyDue(on.restartAt ? config.restartAt : '', 'restart')
  if (dailyKey !== null) return { action: 'restart', reason: 'scheduled-daily', key: dailyKey }

  const planRestart = planDue('restart')
  if (planRestart !== null) {
    return {
      action: 'restart',
      reason: 'scheduled-plan',
      key: planRestart.key,
      planKey: planRestart.planKey,
      plannedAt: planRestart.plannedAt,
    }
  }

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
