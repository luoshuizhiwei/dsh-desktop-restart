'use strict'

const { execFileSync } = require('node:child_process')

const PLATFORM = process.platform
const WINDOWS = PLATFORM === 'win32'
const DARWIN = PLATFORM === 'darwin'

/** 比较路径时统一分隔符、大小写与尾部分隔符。 */
function normalizePath(value) {
  const text = String(value ?? '')
  // POSIX 用 '/' 作分隔符；Windows 归一成反斜杠。两者都去掉尾部同类分隔符并忽略大小写
  // （macOS 默认 HFS+/APFS 大小写不敏感，与 Windows 的语义一致）。
  if (WINDOWS) return text.replace(/\//gu, '\\').replace(/\\+$/u, '').toLowerCase()
  return text.replace(/\/+$/u, '').toLowerCase()
}

/**
 * 按 Windows 的规则把命令行拆成参数。
 *
 * 只需要处理常见的两种写法：引号包裹、以及引号里的 `\"`。刻意不实现完整的
 * 反斜杠连写规则 —— 遇到 `\"` 时调用方会直接放弃复用原始参数（见
 * {@link relaunchArgsFrom}），所以这里不需要为罕见形态承担有损解析的风险。
 * @param {string} text - 命令行原文。
 * @returns {string[]} 参数列表（含第 0 个可执行文件）。
 */
function tokenizeCommandLine(text) {
  const tokens = []
  let current = ''
  let started = false
  let inQuotes = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (char === '\\' && text[index + 1] === '"') {
      current += '"'
      started = true
      index += 1
      continue
    }
    if (char === '"') {
      inQuotes = !inQuotes
      started = true
      continue
    }
    if (!inQuotes && (char === ' ' || char === '\t')) {
      if (started) {
        tokens.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += char
    started = true
  }
  if (started) tokens.push(current)
  return tokens
}

/**
 * 读当前平台的系统代理设置（只读，不启动代理软件）。
 *
 * 为什么需要它：新实例继承的是**旧宿主进程**的环境。用户关掉代理软件后，
 * 旧环境里的 HTTP_PROXY 还指向那个已经没人监听的端口，新实例会拿它去连，
 * 表现为「关掉代理后 DSH 连不上网」。
 *
 * 判定不看「端口通不通」，而看**系统代理开关**——那才是用户的真实意图：
 *   · 系统代理开着 → 按系统值设置 HTTP_PROXY/HTTPS_PROXY
 *   · 系统代理关着 → 删掉所有代理变量（旧的就是残留）
 *
 * - Windows：读注册表 `Internet Settings` 下的 ProxyEnable / ProxyServer。
 * - macOS：读 `scutil --proxy` 的 HTTPEnable / HTTPSEnable + HTTPProxy:HTTPPort。
 * - 其它平台：读不出来返回 null（调用方原样保留环境）。
 * @returns {{ enabled: boolean, server: string | null } | null} 读不出来时 null。
 */
function readSystemProxy() {
  if (DARWIN) return readSystemProxyDarwin()
  if (!WINDOWS) return null
  try {
    const out = execFileSync('reg', [
      'query',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '/v', 'ProxyEnable',
    ], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
    const enableMatch = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(out)
    if (enableMatch === null) return null
    const enabled = parseInt(enableMatch[1], 16) === 1
    if (!enabled) return { enabled: false, server: null }
    const serverOut = execFileSync('reg', [
      'query',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '/v', 'ProxyServer',
    ], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
    const serverMatch = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(serverOut)
    const server = serverMatch === null ? null : serverMatch[1].trim()
    return { enabled: true, server: server === '' ? null : server }
  } catch {
    return null
  }
}

/**
 * macOS 的系统代理。`scutil --proxy` 输出形如：
 *   HTTPEnable : 1 / HTTPProxy : 127.0.0.1 / HTTPPort : 7897
 * 只要 HTTP 或 HTTPS 任一开启，就视为系统代理开启，取对应的 host:port。
 * @returns {{ enabled: boolean, server: string | null } | null}
 */
function readSystemProxyDarwin() {
  try {
    const out = execFileSync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', timeout: 5000 })
    const int = (name) => {
      const m = new RegExp('^\\s*' + name + '\\s*:\\s*(\\d+)\\s*$', 'mu').exec(out)
      return m === null ? null : Number(m[1])
    }
    const str = (name) => {
      const m = new RegExp('^\\s*' + name + '\\s*:\\s*(\\S+)\\s*$', 'mu').exec(out)
      return m === null ? null : m[1]
    }
    const httpOn = int('HTTPEnable') === 1
    const httpsOn = int('HTTPSEnable') === 1
    if (!httpOn && !httpsOn) return { enabled: false, server: null }
    const host = (httpOn ? str('HTTPProxy') : null) ?? str('HTTPSProxy')
    const port = (httpOn ? int('HTTPPort') : null) ?? int('HTTPSPort')
    if (host === null || port === null) return { enabled: true, server: null }
    return { enabled: true, server: host + ':' + String(port) }
  } catch {
    return null
  }
}

/**
 * 按系统代理状态修正环境里的代理变量。
 *
 * 只在**能读到系统代理**时动手；读不出来（非 Windows、注册表被策略锁住）
 * 就原样保留，绝不因为猜不到而擅自删掉用户的环境。
 * @param {Record<string, string | undefined>} env - 待修正的环境（原地修改）。
 * @param {{ enabled: boolean, server: string | null } | null} proxy - readSystemProxy 的结果。
 * @returns {string[]} 实际做过的动作（写进诊断日志）。
 */
function applyProxyPolicy(env, proxy) {
  const notes = []
  if (proxy === null) return notes
  const keys = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']
  const had = keys.filter((k) => typeof env[k] === 'string' && env[k] !== '')
  if (proxy.enabled === false) {
    // 系统代理已关：旧环境里的代理值是上一个代理软件留下的，必须清掉。
    if (had.length === 0) return notes
    for (const k of keys) delete env[k]
    notes.push(`system proxy is off; cleared ${String(had.length)} inherited proxy variable(s)`)
    return notes
  }
  if (proxy.server === null) return notes
  // 系统代理开着：用系统值覆盖，保证新实例与用户当前设置一致。
  const url = 'http://' + proxy.server
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) env[k] = url
  notes.push(`system proxy is on; proxy variables set from the system setting (host:port only, value redacted)`)
  return notes
}

function launchEnvFrom(source, notes) {
  const env = { ...source }
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase()
    // Node 模式下这两个变量会跟着继承；不清掉，新实例会变成一个没有窗口的进程。
    if (upper === 'ELECTRON_RUN_AS_NODE' || upper === 'DSH_DESKTOP_NODE_EXECUTABLE') delete env[key]
    // 上一次宿主的痕迹：会话 id 属于旧进程、旧端口已经没人听、shell 标记对新实例是假的。
    if (upper === 'DSH_SESSION_ID' || upper === 'DSH_WEB_URL' || upper === 'DSH_SHELL'
      || upper === 'DSH_DESKTOP_RESTART_ID' || upper === 'DSH_DESKTOP_RESTART_EXE') delete env[key]
  }
  // 2026-11-24：代理变量按**当前系统代理状态**修正，而不是原样继承。
  // 关掉代理软件后重启，旧环境里的 HTTP_PROXY 还指向已失效的端口。
  // 代理策略的说明通过 notes 传出（这个函数保持纯的，不自己写日志）。
  const proxyNotes = applyProxyPolicy(env, readSystemProxy())
  if (Array.isArray(notes)) notes.push(...proxyNotes)
  return env
}

/**
 * 从主进程的命令行里取出「除可执行文件之外」的启动参数。
 *
 * 重启必须把原来的参数带上：否则一个用 `--user-data-dir` 或别的开关启动的
 * 实例，重启后会悄悄变成默认形态。拿不准返回 null；调用方拒绝停止旧实例，
 * 以免丢失启动参数或改用错误 profile。
 * @param {string | null | undefined} commandLine - 主进程命令行。
 * @param {string} exe - 期望的可执行文件绝对路径。
 * @returns {string[] | null} 参数数组（可能为空），或 null 表示放弃复用。
 */
function relaunchArgsFrom(commandLine, exe) {
  if (typeof commandLine !== 'string' || commandLine.trim() === '') return null
  if (!WINDOWS) return relaunchArgsFromPosix(commandLine, exe)
  return relaunchArgsFromWindows(commandLine, exe)
}

/**
 * Windows 分支：按 Windows 命令行规则（双引号包裹、`\"` 转义）还原启动参数。
 * @param {string} commandLine - 主进程命令行。
 * @param {string} exe - 期望的可执行文件绝对路径。
 * @returns {string[] | null} 参数数组，或 null 表示放弃复用。
 */
function relaunchArgsFromWindows(commandLine, exe) {
  if (typeof commandLine !== 'string' || commandLine.trim() === '') return null
  // 带转义引号的命令行不做有损解析，直接放弃。
  if (commandLine.includes('\\"')) return null
  const tokens = tokenizeCommandLine(commandLine)
  if (tokens.length === 0) return null
  if (normalizePath(tokens[0]) !== normalizePath(exe)) return null
  const args = tokens.slice(1)
  // 同一个可执行文件有好几种身份：主进程、host、渲染/GPU 子进程都用它。
  // 带上 `--type=` 或 `--expose-internals` 说明抓到的是 Chromium 子进程或宿主，
  // 那不是「用户当初怎么启动这个应用」的答案，应拒绝继续。
  for (const arg of args) {
    if (/^--type=/u.test(arg) || arg === '--expose-internals') return null
  }
  return args
}

/**
 * POSIX（macOS）的启动参数还原。
 *
 * `ps -o command` 把 argv 用空格拼成一行、且不加引号。macOS 上应用可执行文件的
 * 绝对路径**常含空格**（`…/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness`），
 * 用 Windows 那套分词会把 argv[0] 拆成三段、随后与 exe 比对必然失败 —— 那样每次
 * 重启都会以 args-uncertain 拒绝。正确做法：命令行必须**以 exe 路径原样开头**，
 * 去掉这段前缀后，剩下的才是真正的参数（这里的参数通常不含空格）。
 * @param {string} commandLine - `ps -o command` 的一行。
 * @param {string} exe - 期望的可执行文件绝对路径。
 * @returns {string[] | null} 参数数组（可能为空），或 null 表示放弃复用。
 */
function relaunchArgsFromPosix(commandLine, exe) {
  if (typeof commandLine !== 'string' || commandLine.trim() === '') return null
  const line = commandLine.trim()
  const want = String(exe ?? '')
  if (want === '') return null
  // argv[0] 必须就是我们要拉起的那个可执行文件本身。
  if (line === want) return []
  if (!line.startsWith(want + ' ')) return null
  const rest = line.slice(want.length).trim()
  const args = rest === '' ? [] : tokenizePosix(rest)
  for (const arg of args) {
    // 与 Windows 同一条纪律：抓到子进程/宿主的启动形态就拒绝，不去猜。
    if (/^--type=/u.test(arg) || arg === '--expose-internals') return null
  }
  return args
}

/**
 * 按 POSIX 常见规则把一段参数串拆开：空白分隔，单/双引号内的空白保留并去掉引号。
 * 只覆盖重启需要复原的常见形态（`--user-data-dir=/x`、带引号的单个参数）。
 * @param {string} text - 参数串（不含 argv[0]）。
 * @returns {string[]} 参数列表。
 */
function tokenizePosix(text) {
  const out = []
  let current = ''
  let quote = null
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quote !== null) {
      if (char === quote) quote = null
      else current += char
      continue
    }
    if (char === '"' || char === "'") { quote = char; continue }
    if (char === ' ' || char === '\t') {
      if (current !== '') { out.push(current); current = '' }
      continue
    }
    current += char
  }
  if (current !== '') out.push(current)
  return out
}

module.exports = {
  normalizePath,
  tokenizeCommandLine,
  tokenizePosix,
  readSystemProxy,
  readSystemProxyDarwin,
  applyProxyPolicy,
  launchEnvFrom,
  relaunchArgsFrom,
  relaunchArgsFromWindows,
  relaunchArgsFromPosix,
}
