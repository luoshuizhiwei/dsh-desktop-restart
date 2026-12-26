'use strict'

const { execFileSync } = require('node:child_process')
const { normalizePath, tokenizeCommandLine } = require('./relaunch.cjs')

const WINDOWS = process.platform === 'win32'
const PROCESS_QUERY_TIMEOUT_MS = 8000

/**
 * 从 `netstat -ano` 的输出里挑出「回环（或通配）地址上正在 LISTEN 的 TCP 行」。
 *
 * 用来回答一个问题：**新拉起的实例到底接没接上界面**。0.2.1-rc.2 起桌面版不再
 * 固定用 19387 —— 每次启动挑一个空闲端口（实测 19387 → 14246 → 8418 → 10317），
 * 所以「等旧端口回来」这个判据已经失效，只能反过来找「谁在听」。
 *
 * 解析不出来返回 `null`，与 `tasklist` 那条同一条原则：**「问不出来」不等于
 * 「没有」**。调用方据此说「无法确认」，而不是报「没接回端口」。
 * @param {string} text - `netstat -ano` 的原始输出。
 * @returns {{ port: number, pid: number }[] | null} 监听条目，或 null 表示读不懂。
 */
function parseNetstatListeners(text) {
  if (typeof text !== 'string' || text.trim() === '') return null
  const rows = []
  for (const line of text.split('\n')) {
    const match = /^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/u.exec(line)
    if (match === null) continue
    if (!/^(?:127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0|\[::\])$/u.test(match[1])) continue
    const port = Number(match[2])
    const pid = Number(match[3])
    if (!Number.isInteger(port) || port <= 0 || !Number.isInteger(pid) || pid <= 0) continue
    rows.push({ port, pid })
  }
  return rows
}

/**
 * 从 `lsof -nP -iTCP -sTCP:LISTEN` 的输出里挑出「回环（或通配）地址上正在监听」的
 * TCP 行。POSIX（macOS）上替代 {@link parseNetstatListeners}；两者语义相同：
 * 解析不出来返回 `null`（「问不出来」不等于「没有」）。
 * @param {string} text - lsof 的原始输出。
 * @returns {{ port: number, pid: number }[] | null} 监听条目，或 null 表示读不懂。
 */
function parseLsofListeners(text) {
  if (typeof text !== 'string' || text.trim() === '') return null
  const rows = []
  for (const line of text.split('\n')) {
    const tokens = line.trim().split(/\s+/u)
    // 监听行固定以 "(LISTEN)" 结尾：COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME (LISTEN)
    if (tokens.length < 3 || tokens[tokens.length - 1] !== '(LISTEN)') continue
    const pid = Number(tokens[1])
    const name = tokens[tokens.length - 2]
    const sep = name.lastIndexOf(':')
    if (sep <= 0) continue
    const host = name.slice(0, sep)
    const port = Number(name.slice(sep + 1))
    if (!Number.isInteger(port) || port <= 0 || !Number.isInteger(pid) || pid <= 0) continue
    if (!/^(?:127\.\d+\.\d+\.\d+|\[::1\]|::1|\*|0\.0\.0\.0)$/u.test(host)) continue
    rows.push({ port, pid })
  }
  return rows
}

/**
 * 兜底清理时应当结束哪些 pid。
 *
 * 只返回 rootPid 的可验证后代，并要求相同可执行文件路径与不早于父进程的创建时间。
 * 同路径也可能对应不同 profile，因此不以路径单独判断实例归属。
 *
 * @param {{ pid: number, parentPid: number, path: string | null, createdAt: string }[]} processes - 进程表。
 * @param {number} rootPid - 所属实例进程树根。
 * @param {string} exe - 期望的可执行文件。
 * @param {(number | undefined)[]} [skip] - 不参与批量清理的 pid。
 * @returns {number[]} 应当结束的 pid。
 */
function leftoverPids(processes, rootPid, exe, skip = []) {
  const skipSet = new Set((Array.isArray(skip) ? skip : []).filter((pid) => Number.isInteger(pid) && pid > 0))
  return descendantProcesses(processes, rootPid, exe)
    .map((entry) => entry.pid)
    .filter((pid) => !skipSet.has(pid))
}

/** CreationDate is required because a reused PID is not the same process. */
function processStartMs(entry) {
  const value = Date.parse(entry?.createdAt)
  return Number.isFinite(value) ? value : null
}

/** Return same-executable descendants with a provable parent chain and newer start time. */
function descendantProcesses(processes, rootPid, exe) {
  if (!Array.isArray(processes) || !Number.isInteger(rootPid) || rootPid <= 0) return []
  const root = processes.find((entry) => entry?.pid === rootPid)
  const rootStarted = processStartMs(root)
  if (rootStarted === null || normalizePath(root?.path) !== normalizePath(exe)) return []
  const included = new Map([[rootPid, rootStarted]])
  const descendants = []
  let changed = true
  while (changed) {
    changed = false
    for (const entry of processes) {
      if (!Number.isInteger(entry?.pid) || included.has(entry.pid)) continue
      const parentStarted = included.get(entry.parentPid)
      const started = processStartMs(entry)
      if (parentStarted === undefined || started === null || started < parentStarted) continue
      if (normalizePath(entry.path) !== normalizePath(exe)) continue
      included.set(entry.pid, started)
      descendants.push(entry)
      changed = true
    }
  }
  return descendants
}

function sameProcessIdentity(expected, actual) {
  return expected != null && actual != null
    && expected.pid === actual.pid
    && expected.parentPid === actual.parentPid
    && normalizePath(expected.path) === normalizePath(actual.path)
    && processStartMs(expected) !== null
    && processStartMs(expected) === processStartMs(actual)
}

function missingProcessIdentityFields(entry) {
  const missing = []
  if (!Number.isInteger(entry?.pid) || entry.pid <= 0) missing.push('pid')
  if (!Number.isInteger(entry?.parentPid) || entry.parentPid < 0) missing.push('parentPid')
  if (typeof entry?.path !== 'string' || entry.path === '') missing.push('path')
  if (processStartMs(entry) === null) missing.push('createdAt')
  return missing
}

function processIdentityComplete(entry) {
  return missingProcessIdentityFields(entry).length === 0
}

function parseIntOrNaN(value) {
  if (typeof value === 'number') return Number.isInteger(value) ? value : NaN
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isInteger(parsed) ? parsed : NaN
  }
  return NaN
}

function collectIncompleteStats(rows) {
  let incompleteRows = 0
  const missingSet = new Set()
  for (const row of rows) {
    const missing = missingProcessIdentityFields(row)
    if (missing.length > 0) {
      incompleteRows += 1
      for (const field of missing) missingSet.add(field)
    }
  }
  return { incompleteRows, missingFields: [...missingSet] }
}

function processIdentityState(processes, expected) {
  if (!Array.isArray(processes)) return 'unknown'
  if (!processIdentityComplete(expected)) return 'unknown'
  const actual = processOf(processes, expected?.pid)
  if (actual === null) return 'absent'
  if (!processIdentityComplete(actual)) return 'unknown'
  return sameProcessIdentity(expected, actual) ? 'same' : 'different'
}

function identityConflictsOf(expected, actual) {
  const conflicts = []
  if (expected == null || actual == null) return conflicts
  if (Number.isInteger(actual.pid) && actual.pid > 0 && actual.pid !== expected.pid) conflicts.push('pid')
  if (Number.isInteger(actual.parentPid) && actual.parentPid >= 0 && actual.parentPid !== expected.parentPid) conflicts.push('parentPid')
  if (typeof actual.path === 'string' && actual.path !== '' && normalizePath(actual.path) !== normalizePath(expected.path)) conflicts.push('path')
  const actualStartMs = processStartMs(actual)
  const expectedStartMs = processStartMs(expected)
  if (actualStartMs !== null && expectedStartMs !== null && actualStartMs !== expectedStartMs) conflicts.push('createdAt')
  return conflicts
}

function inspectSingleTargetProcess(res, expected) {
  if (!res || !res.ok || !Array.isArray(res.rows)) {
    return {
      state: 'unknown',
      category: res?.category ?? 'query-failed',
      incompleteRows: Number(res?.incompleteRows) || 0,
      missingFields: Array.isArray(res?.missingFields) ? res.missingFields : [],
    }
  }
  const matches = res.rows.filter((entry) => entry?.pid === expected.pid)
  if (matches.length === 0) {
    return {
      state: 'absent',
      category: res.rows.length === 0 ? 'empty-table' : 'target-absent',
      incompleteRows: res.incompleteRows,
      missingFields: res.missingFields,
    }
  }
  if (matches.length > 1) {
    const conflictSet = new Set()
    const missingSet = new Set()
    for (const entry of matches) {
      for (const field of identityConflictsOf(expected, entry)) conflictSet.add(field)
      for (const field of missingProcessIdentityFields(entry)) missingSet.add(field)
    }
    if (conflictSet.size > 0) {
      return {
        state: 'different',
        category: 'identity-mismatch',
        incompleteRows: res.incompleteRows,
        missingFields: [...missingSet],
        conflictedFields: [...conflictSet],
      }
    }
    return {
      state: 'unknown',
      category: 'ambiguous-pid',
      incompleteRows: res.incompleteRows,
      missingFields: missingSet.size > 0 ? [...missingSet] : res.missingFields,
    }
  }
  const actual = matches[0]
  // 先校验已存在且有效的身份字段是否冲突；只要已出现明确冲突，立即判 different 拒绝，
  // 绝不能因为同一行还缺少其他字段而退回 target-incomplete 并触发重查掩盖冲突。
  const conflicts = identityConflictsOf(expected, actual)
  const targetMissing = missingProcessIdentityFields(actual)
  if (conflicts.length > 0) {
    return {
      state: 'different',
      category: 'identity-mismatch',
      incompleteRows: res.incompleteRows,
      missingFields: targetMissing,
      conflictedFields: conflicts,
    }
  }
  if (targetMissing.length > 0) {
    return {
      state: 'unknown',
      category: 'target-incomplete',
      incompleteRows: res.incompleteRows,
      missingFields: targetMissing,
    }
  }
  if (sameProcessIdentity(expected, actual)) {
    return {
      state: 'same',
      category: res.incompleteRows > 0 ? 'unrelated-incomplete-ignored' : 'ok',
      incompleteRows: res.incompleteRows,
      missingFields: res.missingFields,
    }
  }
  return {
    state: 'different',
    category: 'identity-mismatch',
    incompleteRows: res.incompleteRows,
    missingFields: res.missingFields,
  }
}

function processOf(processes, pid) {
  return Array.isArray(processes) ? processes.find((entry) => entry.pid === pid) ?? null : null
}

function hostTreeOf(processes, mainPid, exe, minStartMs = null) {
  const main = processOf(processes, mainPid)
  if (main === null || processStartMs(main) === null || normalizePath(main.path) !== normalizePath(exe)) return null
  if (minStartMs !== null && processStartMs(main) < minStartMs) return null
  const descendants = descendantProcesses(processes, mainPid, exe)
  const host = descendants.find((entry) => entry.commandLine !== null
    && entry.parentPid === mainPid
    && tokenizeCommandLine(entry.commandLine).includes('--expose-internals'))
  return host === undefined ? null : { main, host, descendants }
}

/**
 * 查同名进程的 pid、父 pid、可执行文件路径、命令行与创建时间。
 *
 * - Windows：`Get-CimInstance Win32_Process`，用 `-EncodedCommand` 送脚本避开引号转义。
 * - macOS/POSIX：三条 `ps -Ao` 一起取 `comm`（可执行文件全路径）、`command`、`lstart`
 *   （创建时间），按可执行文件 basename 过滤（与 Windows 按映像名过滤同义；桌面版的
 *   主进程与 host 共用同一个 exe，渲染/GPU 助手进程的 basename 不同，天然被排除）。
 * 任何失败都返回 null，身份查询失败时调用方保留进程并报告无法确认，不按映像名扩大操作范围。
 * @param {string} exeName - 映像名/可执行文件名（可含路径，POSIX 上用其 basename）。
 * @returns {{ pid: number, parentPid: number, path: string | null, commandLine: string | null, createdAt: string | null }[] | null} 进程表，或 null。
 */
function queryApplicationProcessesDetailed(exeName, options = {}) {
  const allowIncompleteTable = options?.allowIncompleteTable === true
  if (!WINDOWS) return queryProcessesPosixDetailed(exeName, options)
  const safeName = String(exeName).replace(/'/gu, "''")
  const script = [
    "$ProgressPreference='SilentlyContinue'",
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8",
    `Get-CimInstance Win32_Process -Filter "Name='${safeName}'" | ForEach-Object { [PSCustomObject]@{ ProcessId=$_.ProcessId; ParentProcessId=$_.ParentProcessId; ExecutablePath=$_.ExecutablePath; CommandLine=$_.CommandLine; CreatedAt=$_.CreationDate.ToUniversalTime().ToString('o') } } | ConvertTo-Json -Compress`,
  ].join('; ')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  let out = ''
  let ran = false
  let sawTimeout = false
  for (const shell of ['powershell.exe', 'pwsh.exe']) {
    try {
      out = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
        encoding: 'utf8',
        timeout: PROCESS_QUERY_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
      })
      ran = true
      break
    } catch (error) {
      if (error?.code === 'ETIMEDOUT' || error?.killed === true) sawTimeout = true
      // 2026-11-03 独立审查：此前非 ENOENT 失败会直接放弃，连 pwsh.exe 都不试。
      // 杀软拦掉 powershell.exe 时，pwsh.exe 往往还能用 —— 一律换下一个 shell，
      // 两个都失败才认输（下面 ran 为 false 时返回 null）。
      out = ''
    }
  }
  if (!ran) {
    return {
      ok: false,
      rows: null,
      category: sawTimeout ? 'query-timeout' : 'query-failed',
      incompleteRows: 0,
      missingFields: [],
    }
  }
  const text = out.trim()
  if (text === '') {
    return { ok: true, rows: [], category: 'empty-table', incompleteRows: 0, missingFields: [] }
  }
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object') {
      return { ok: false, rows: null, category: 'parse-failed', incompleteRows: 0, missingFields: [] }
    }
    const list = Array.isArray(parsed) ? parsed : [parsed]
    const rows = list.map((entry) => ({
      pid: parseIntOrNaN(entry?.ProcessId),
      parentPid: parseIntOrNaN(entry?.ParentProcessId),
      path: typeof entry?.ExecutablePath === 'string' ? entry.ExecutablePath : null,
      commandLine: typeof entry?.CommandLine === 'string' ? entry.CommandLine : null,
      createdAt: typeof entry?.CreatedAt === 'string' ? entry.CreatedAt : null,
    }))
    const { incompleteRows, missingFields } = collectIncompleteStats(rows)
    if (!allowIncompleteTable && incompleteRows > 0) {
      return { ok: false, rows: null, category: 'incomplete-table', incompleteRows, missingFields }
    }
    return {
      ok: true,
      rows,
      category: incompleteRows > 0 ? 'incomplete-rows-ignored' : 'ok',
      incompleteRows,
      missingFields,
    }
  } catch {
    return { ok: false, rows: null, category: 'parse-failed', incompleteRows: 0, missingFields: [] }
  }
}

function queryApplicationProcesses(exeName) {
  return queryApplicationProcessesDetailed(exeName, { allowIncompleteTable: false }).rows
}

function verifyTargetProcessForShutdown(exeName, expected, options = {}) {
  if (!processIdentityComplete(expected)) {
    return {
      state: 'unknown',
      category: 'expected-incomplete',
      incompleteRows: 0,
      missingFields: missingProcessIdentityFields(expected),
      retries: 0,
    }
  }
  const queryFn = typeof options?.queryFn === 'function' ? options.queryFn : queryApplicationProcessesDetailed
  const first = inspectSingleTargetProcess(queryFn(exeName, { allowIncompleteTable: true }), expected)
  if (first.state !== 'unknown' || options?.retryOnUnknown === false) {
    return { ...first, retries: 0 }
  }
  // 仅对瞬态 unknown 做一次立即重查，绝不用重试绕过明确的 identity-mismatch（different）。
  const second = inspectSingleTargetProcess(queryFn(exeName, { allowIncompleteTable: true }), expected)
  return {
    ...second,
    retries: 1,
    firstCategory: first.category,
    firstMissingFields: first.missingFields,
  }
}

/**
 * POSIX（macOS）的进程表查询。三条 ps 输出各自成表再按 pid 拼起来 ——
 * comm 里有空格时不能用「按列切分」去猜 command，否则路径会被切坏。
 * @param {string} exeName - 映像名或可达路径（取其 basename 比较）。
 * @returns {{ pid: number, parentPid: number, path: string | null, commandLine: string | null, createdAt: string | null }[] | null}
 */
function queryProcessesPosixDetailed(exeName, options = {}) {
  const allowIncompleteTable = options?.allowIncompleteTable === true
  const rawName = String(exeName ?? '')
  const wantBase = rawName.includes('/') ? rawName.slice(rawName.lastIndexOf('/') + 1) : rawName
  if (wantBase === '') return { ok: false, rows: null, category: 'bad-exe', incompleteRows: 0, missingFields: [] }
  const psOpts = { encoding: 'utf8', timeout: PROCESS_QUERY_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } }
  let commOut
  let cmdOut
  let lstOut
  try {
    commOut = execFileSync('ps', ['-Ao', 'pid=,ppid=,comm='], psOpts)
    cmdOut = execFileSync('ps', ['-Ao', 'pid=,command='], psOpts)
    lstOut = execFileSync('ps', ['-Ao', 'pid=,lstart='], psOpts)
  } catch (error) {
    const timedOut = error?.code === 'ETIMEDOUT' || error?.killed === true
    return {
      ok: false,
      rows: null,
      category: timedOut ? 'query-timeout' : 'query-failed',
      incompleteRows: 0,
      missingFields: [],
    }
  }
  const byPid = (text, re) => {
    const map = new Map()
    for (const line of text.split('\n')) {
      const m = re.exec(line)
      if (m !== null) map.set(Number(m[1]), m[2])
    }
    return map
  }
  const cmdMap = byPid(cmdOut, /^\s*(\d+)\s+(.*)$/u)
  const lstMap = byPid(lstOut, /^\s*(\d+)\s+(.*)$/u)
  const rows = []
  for (const line of commOut.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/u.exec(line)
    if (m === null) continue
    const pid = Number(m[1])
    const parentPid = Number(m[2])
    const comm = m[3]
    const base = comm.includes('/') ? comm.slice(comm.lastIndexOf('/') + 1) : comm
    if (base !== wantBase) continue
    const createdAt = (lstMap.get(pid) ?? '').trim()
    rows.push({
      pid,
      parentPid,
      path: comm,
      commandLine: cmdMap.get(pid) ?? null,
      createdAt: createdAt === '' ? null : createdAt,
    })
  }
  const { incompleteRows, missingFields } = collectIncompleteStats(rows)
  if (!allowIncompleteTable && incompleteRows > 0) {
    return { ok: false, rows: null, category: 'incomplete-table', incompleteRows, missingFields }
  }
  return {
    ok: true,
    rows,
    category: incompleteRows > 0 ? 'incomplete-rows-ignored' : (rows.length === 0 ? 'empty-table' : 'ok'),
    incompleteRows,
    missingFields,
  }
}

function queryProcessesPosix(exeName) {
  return queryProcessesPosixDetailed(exeName, { allowIncompleteTable: false }).rows
}

module.exports = {
  parseNetstatListeners,
  parseLsofListeners,
  leftoverPids,
  processStartMs,
  descendantProcesses,
  sameProcessIdentity,
  missingProcessIdentityFields,
  processIdentityComplete,
  parseIntOrNaN,
  collectIncompleteStats,
  processIdentityState,
  identityConflictsOf,
  inspectSingleTargetProcess,
  processOf,
  hostTreeOf,
  queryApplicationProcessesDetailed,
  queryApplicationProcesses,
  verifyTargetProcessForShutdown,
  queryProcessesPosixDetailed,
  queryProcessesPosix,
}
