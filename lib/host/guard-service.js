/**
 * 宿主重启前守卫服务：三态进程探测、安装运行探测、任务快照与守卫摘要。
 * 零横向子模块依赖，仅使用 Node 内置模块。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 信号 0 探测，带原始错误码（三态：absent / present / unknown）。
 * @param {unknown} pid - 待探测的进程号。
 * @returns {{ state: 'absent' | 'present' | 'unknown', code: string | null }} 结论与错误码。
 */
export function probeProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return { state: 'unknown', code: 'EINVAL' }
  try {
    process.kill(pid, 0)
    return { state: 'present', code: null }
  } catch (error) {
    return error?.code === 'ESRCH'
      ? { state: 'absent', code: 'ESRCH' }
      : { state: 'unknown', code: String(error?.code ?? error?.name ?? 'EUNKNOWN') }
  }
}

/**
 * 记录里的那次安装运行，现在还活着吗。
 * 判据照抄应用自己（@deepseek-ai/dsh-plugin-manager 的 `treeAlive`）。
 * @param {{ pid?: number | null, grouped?: boolean }} run - 记录内容。
 * @returns {boolean} 还活着返回 true。
 */
export function runAlive(run) {
  const pid = run?.pid
  if (!Number.isInteger(pid) || pid <= 0) return false
  const target = run.grouped === true && process.platform !== 'win32' ? -pid : pid
  try {
    process.kill(target, 0)
    return true
  } catch {
    return false
  }
}

/**
 * profile 上是否有一个 pnpm 运行正在写它（`.plugin-manager/run.json`）。
 * 只读不写；崩溃残留记录（进程已退）不拦人；读不出 pid 只警告不硬拦。
 * @param {string | null} dir - profile 目录。
 * @returns {{ known: boolean, active: boolean, blocked: boolean, running: boolean, pid: number | null, record: string | null }} 状态。
 */
export function installInProgress(dir) {
  const absent = { known: true, active: false, blocked: false, running: false, pid: null, record: null }
  if (dir === null) return { ...absent, known: false }
  const record = join(dir, '.plugin-manager', 'run.json')
  if (!existsSync(record)) return absent
  let pid = null
  let grouped = false
  try {
    const parsed = JSON.parse(readFileSync(record, 'utf8'))
    if (Number.isInteger(parsed?.pid) && parsed.pid > 0) pid = parsed.pid
    grouped = parsed?.grouped === true
  } catch {
    /* 读不动或内容坏了：判不了，按「有记录」处理，只警告 */
  }
  if (pid === null) return { known: true, active: true, blocked: false, running: false, pid: null, record }
  if (!runAlive({ pid, grouped })) {
    return { known: true, active: false, blocked: false, running: false, pid, record }
  }
  return { known: true, active: true, blocked: true, running: true, pid, record }
}

/**
 * 现在停掉宿主会打断什么工作。
 * 判据复刻应用 `hasDesktopActiveTasks`；可选忽略 `origin === 'subagent'` 的隐藏子代理。
 * @param {{ get?: (name: string) => unknown }} ctx - host 上下文。
 * @param {{ ignoreSubagents?: boolean }} [options] - 采样选项。
 */
export function taskSnapshot(ctx, options = {}) {
  const empty = { known: false, active: false, turns: 0, queued: 0, jobs: 0, sessions: 0, runningNames: [], jobNames: [], runningSessions: [] }
  try {
    const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
    const jobs = typeof ctx?.get === 'function' ? ctx.get('jobs') : undefined
    if (agents === undefined || jobs === undefined) return empty
    if (typeof agents?.list !== 'function' || typeof jobs?.list !== 'function') return empty
    const live = agents.list()
    if (!Array.isArray(live)) return empty
    const ignoreSubagents = options?.ignoreSubagents === true
    const isSubagent = (agent) => {
      try { return agent?.session?.header?.origin === 'subagent' } catch { return false }
    }
    const visibleAgents = ignoreSubagents ? live.filter((item) => !isSubagent(item)) : live
    let titles
    try { titles = typeof ctx?.get === 'function' ? ctx.get('sessionTitle') : undefined } catch { titles = undefined }
    const titleOf = (agent) => {
      try {
        if (titles === undefined || titles === null || typeof titles.get !== 'function') return ''
        const snapshot = titles.get(agent?.session)
        return snapshot !== undefined && snapshot !== null && typeof snapshot.title === 'string' ? snapshot.title.trim() : ''
      } catch { return '' }
    }
    let turns = 0
    let queued = 0
    const runningNames = []
    const runningSessions = []
    for (const agent of visibleAgents) {
      if (agent?.status === 'running') {
        turns += 1
        const title = titleOf(agent)
        if (title !== '' && !runningNames.includes(title)) runningNames.push(title)
        let id = ''
        try { id = typeof agent?.id === 'string' ? agent.id : (typeof agent?.session?.id === 'string' ? agent.session.id : '') } catch { id = '' }
        let turnSeq = null
        try {
          if (typeof agents.turnBoundaryOf === 'function') {
            const boundary = agents.turnBoundaryOf(agent.session)
            if (Number.isInteger(boundary?.openTurnStartSeq)) turnSeq = boundary.openTurnStartSeq
          }
        } catch { turnSeq = null }
        if (id !== '') runningSessions.push({ id, title, turnSeq })
      }
      const inbox = agent?.inbox
      const nextTurn = Array.isArray(inbox?.nextTurn) ? inbox.nextTurn.length : 0
      const nextStep = Array.isArray(inbox?.nextStep) ? inbox.nextStep.length : 0
      if (nextTurn > 0 || nextStep > 0) queued += 1
    }
    let running = 0
    const jobNames = []
    // `jobs.list(caller)` 会同时给出该会话自己的任务和未归属任务，必须按 id 去重。
    const seenRunningJobs = new Set()
    for (const agent of [undefined, ...visibleAgents]) {
      const list = jobs.list(agent?.id)
      if (!Array.isArray(list)) return { known: false, active: turns > 0 || queued > 0 || running > 0, turns, queued, jobs: running, sessions: visibleAgents.length, runningNames, jobNames, runningSessions }
      for (const job of list) {
        if (job?.status === 'running' || job?.status === 'stopping') {
          const jobId = typeof job?.id === 'string' && job.id !== '' ? job.id : null
          if (jobId !== null) {
            if (seenRunningJobs.has(jobId)) continue
            seenRunningJobs.add(jobId)
          }
          running += 1
          const label = typeof job?.label === 'string' ? job.label.trim() : ''
          if (label !== '' && !jobNames.includes(label)) jobNames.push(label)
        }
      }
    }
    return { known: true, active: turns > 0 || queued > 0 || running > 0, turns, queued, jobs: running, sessions: visibleAgents.length, runningNames, jobNames, runningSessions }
  } catch {
    return empty
  }
}

/**
 * 把「会打断什么」写成一句人话。
 * @param {ReturnType<typeof taskSnapshot>} tasks - 任务快照。
 * @param {ReturnType<typeof installInProgress>} installs - 安装状态。
 * @returns {string[]} 逐条原因；没有则空数组。
 */
export function guardReasons(tasks, installs) {
  const reasons = []
  if (tasks.known && tasks.active) {
    const runningParts = []
    if (tasks.turns > 0) runningParts.push(`${String(tasks.turns)} 项正在生成或运行工具`)
    if (tasks.jobs > 0) runningParts.push(`${String(tasks.jobs)} 个后台任务在跑`)
    const hasRunning = runningParts.length > 0
    const hasQueued = tasks.queued > 0
    if (hasRunning && hasQueued) {
      reasons.push(`有任务正在运行（${runningParts.join('、')}），另有 ${String(tasks.queued)} 个会话有待处理的排队消息`)
    } else if (hasRunning) {
      reasons.push(`有任务正在运行（${runningParts.join('、')}）`)
    } else if (hasQueued) {
      reasons.push(`有待处理的排队消息（${String(tasks.queued)} 个会话）`)
    } else {
      reasons.push('有任务正在运行')
    }
  }
  if (installs.active) {
    reasons.push(installs.running === true
      ? '插件正在安装或更新（记录里的进程还在跑）'
      : '插件目录上留着一条安装记录，但读不出是哪个进程（无法确认是否还在装）')
  }
  return reasons
}

/**
 * 一次守卫检查。
 * @param {{ get?: (name: string) => unknown }} ctx - host 上下文。
 * @param {string | null} dir - profile 目录。
 * @param {{ ignoreSubagents?: boolean }} [options] - 采样选项。
 */
export function guardSnapshot(ctx, dir, options = {}) {
  const tasks = taskSnapshot(ctx, options)
  const installs = installInProgress(dir)
  const reasons = guardReasons(tasks, installs)
  return { active: reasons.length > 0, reasons, tasks, installs }
}
