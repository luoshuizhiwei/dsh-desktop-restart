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

const ALL_PROXY_KEYS = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'])
const HTTP_PROTOCOLS = new Set(['http:', 'https:'])
const SOCKS_PROTOCOLS = new Set(['socks:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:'])
const ALLOWED_PROXY_PROTOCOLS = new Set([...HTTP_PROTOCOLS, ...SOCKS_PROTOCOLS])
const HAS_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//iu
const CONTROL_OR_SPACE_RE = /[\s\u0000-\u001f\u007f]/u

/**
 * 规范化并校验单个代理地址（保留已有合法协议与凭据，绝不双重拼接）。
 * @param {string} rawValue - 单个代理地址原文。
 * @param {string} defaultScheme - 缺省协议（不带 `://`）。
 * @returns {{ url: string, protocol: string } | null}
 */
function normalizeProxyUrl(rawValue, defaultScheme) {
  const text = String(rawValue ?? '').trim()
  if (text === '' || CONTROL_OR_SPACE_RE.test(text)) return null
  const candidate = HAS_SCHEME_RE.test(text) ? text : defaultScheme + '://' + text
  let parsed
  try {
    parsed = new URL(candidate)
  } catch {
    return null
  }
  if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol) || parsed.hostname === '') return null
  return { url: candidate, protocol: parsed.protocol }
}

/** 拼装主机与端口（IPv6 字面量补方括号）。 */
function formatHostPort(host, port) {
  const cleanHost = String(host ?? '').trim()
  if (cleanHost === '' || !Number.isInteger(port) || port <= 0 || port > 65535) return ''
  const wrapped = cleanHost.includes(':') && !cleanHost.startsWith('[') ? '[' + cleanHost + ']' : cleanHost
  return wrapped + ':' + String(port)
}

/**
 * 解析 Windows 注册表 `ProxyServer` 字符串为按协议的结构。
 * - 支持单一 `host:port`、带协议地址、分号分隔 `k=v` 以及「裸默认 + 分协议」混写。
 * - `https=` 缺协议时补 `http://`（WinINet 里表示 HTTPS 目标的 HTTP CONNECT 代理）。
 * - `socks=` / `socks5=` 缺协议时补 `socks5://`；`socks4=` 补 `socks4://`；`ftp=` 与未知键忽略。
 * @param {string | null | undefined} raw - `ProxyServer` 原文。
 * @returns {{ recognized: boolean, http: string | null, https: string | null, socks: string | null }}
 */
function parseProxyServer(raw) {
  const empty = { recognized: false, http: null, https: null, socks: null }
  if (typeof raw !== 'string') return empty
  const text = raw.trim()
  if (text === '') return empty
  let http = null
  let https = null
  let socks = null
  let defaultUrl = null
  let recognized = false
  for (const rawPart of text.split(';')) {
    const part = rawPart.trim()
    if (part === '') continue
    const eq = part.indexOf('=')
    const hasScheme = HAS_SCHEME_RE.test(part)
    if (!hasScheme && eq > 0) {
      const key = part.slice(0, eq).trim().toLowerCase()
      if (/^[a-z0-9]+$/iu.test(key)) {
        const val = part.slice(eq + 1).trim()
        if (key === 'http') {
          const item = normalizeProxyUrl(val, 'http')
          if (item !== null && HTTP_PROTOCOLS.has(item.protocol)) { http = item.url; recognized = true }
        } else if (key === 'https') {
          const item = normalizeProxyUrl(val, 'http')
          if (item !== null && HTTP_PROTOCOLS.has(item.protocol)) { https = item.url; recognized = true }
        } else if (key === 'socks' || key === 'socks5') {
          const item = normalizeProxyUrl(val, 'socks5')
          if (item !== null && SOCKS_PROTOCOLS.has(item.protocol)) { socks = item.url; recognized = true }
        } else if (key === 'socks4') {
          const item = normalizeProxyUrl(val, 'socks4')
          if (item !== null && SOCKS_PROTOCOLS.has(item.protocol)) { socks = item.url; recognized = true }
        }
        continue
      }
    }
    const item = normalizeProxyUrl(part, 'http')
    if (item === null) continue
    if (HTTP_PROTOCOLS.has(item.protocol)) {
      defaultUrl = item.url
      recognized = true
    } else if (SOCKS_PROTOCOLS.has(item.protocol)) {
      socks = item.url
      recognized = true
    }
  }
  if (!recognized) return empty
  if (defaultUrl !== null) {
    if (http === null) http = defaultUrl
    if (https === null) https = defaultUrl
  }
  return { recognized: true, http, https, socks }
}

/**
 * 解析 macOS `scutil --proxy` 输出为按协议的统一结构。
 * @param {string | null | undefined} out - `scutil --proxy` 文本。
 * @returns {{ enabled: boolean, server: string | null, http: string | null, https: string | null, socks: string | null } | null}
 */
function parseScutilProxy(out) {
  if (typeof out !== 'string') return null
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
  const socksOn = int('SOCKSEnable') === 1
  if (!httpOn && !httpsOn && !socksOn) {
    return { enabled: false, server: null, http: null, https: null, socks: null }
  }
  const httpItem = httpOn ? normalizeProxyUrl(formatHostPort(str('HTTPProxy'), int('HTTPPort')), 'http') : null
  const httpsItem = httpsOn ? normalizeProxyUrl(formatHostPort(str('HTTPSProxy'), int('HTTPSPort')), 'http') : null
  const socksItem = socksOn ? normalizeProxyUrl(formatHostPort(str('SOCKSProxy'), int('SOCKSPort')), 'socks5') : null
  const http = httpItem !== null && HTTP_PROTOCOLS.has(httpItem.protocol) ? httpItem.url : null
  const https = httpsItem !== null && HTTP_PROTOCOLS.has(httpsItem.protocol) ? httpsItem.url : null
  const socks = socksItem !== null && SOCKS_PROTOCOLS.has(socksItem.protocol) ? socksItem.url : null
  return { enabled: true, server: http ?? https ?? socks ?? null, http, https, socks }
}

/** 按大小写不敏感匹配清理代理环境变量，返回清理前非空变量数量。 */
function clearProxyEnvKeys(env) {
  let cleared = 0
  for (const key of Object.keys(env)) {
    if (!ALL_PROXY_KEYS.has(key.toUpperCase())) continue
    if (typeof env[key] === 'string' && env[key] !== '') cleared += 1
    delete env[key]
  }
  return cleared
}

/**
 * 读当前平台的系统代理设置（只读，不启动代理软件）。
 *
 * 为什么需要它：新实例继承的是**旧宿主进程**的环境。用户关掉代理软件后，
 * 旧环境里的 HTTP_PROXY 还指向那个已经没人监听的端口，新实例会拿它去连，
 * 表现为「关掉代理后 DSH 连不上网」。
 *
 * 判定不看「端口通不通」，而看**系统代理开关**——那才是用户的真实意图：
 *   · 系统代理开着 → 按系统实际协议设置 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY
 *   · 系统代理关着 → 删掉所有代理变量（含大小写变体残留）
 *
 * - Windows：读注册表 `Internet Settings` 下的 ProxyEnable / ProxyServer。
 * - macOS：读 `scutil --proxy` 的 HTTP / HTTPS / SOCKS。
 * - 其它平台：读不出来返回 null（调用方原样保留环境）。
 * @returns {{ enabled: boolean, server: string | null, http?: string | null, https?: string | null, socks?: string | null } | null} 读不出来时 null。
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
    if (!enabled) return { enabled: false, server: null, http: null, https: null, socks: null }
    const serverOut = execFileSync('reg', [
      'query',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '/v', 'ProxyServer',
    ], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
    const serverMatch = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(serverOut)
    const server = serverMatch === null ? null : serverMatch[1].trim()
    if (server === null || server === '') return { enabled: true, server: null }
    const parsed = parseProxyServer(server)
    return { enabled: true, server, http: parsed.http, https: parsed.https, socks: parsed.socks }
  } catch {
    return null
  }
}

/**
 * macOS 的系统代理。独立读取 HTTP / HTTPS / SOCKS 三组。
 * @returns {{ enabled: boolean, server: string | null, http: string | null, https: string | null, socks: string | null } | null}
 */
function readSystemProxyDarwin() {
  try {
    const out = execFileSync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', timeout: 5000 })
    return parseScutilProxy(out)
  } catch {
    return null
  }
}

/**
 * 按系统代理状态修正环境里的代理变量（兼容旧 `{ enabled, server }` 与新 `{ enabled, http, https, socks }`）。
 *
 * 只在**能读到并识别系统代理**时动手；读不出来或格式无法识别时原样保留，绝不硬拼垃圾 URL 或误删环境。
 * @param {Record<string, string | undefined>} env - 待修正的环境（原地修改）。
 * @param {{ enabled: boolean, server?: string | null, http?: string | null, https?: string | null, socks?: string | null } | null} proxy - readSystemProxy 的结果。
 * @returns {string[]} 实际做过的动作（写进诊断日志，不含地址、端口或凭据）。
 */
function applyProxyPolicy(env, proxy) {
  const notes = []
  if (proxy === null || typeof proxy !== 'object') return notes
  if (proxy.enabled === false) {
    // 系统代理已关：旧环境里的代理值是上一个代理软件留下的，必须按大小写不敏感清掉。
    const cleared = clearProxyEnvKeys(env)
    if (cleared === 0) return notes
    notes.push(`system proxy is off; cleared ${String(cleared)} inherited proxy variable(s)`)
    return notes
  }
  const hasExplicit = Object.prototype.hasOwnProperty.call(proxy, 'http')
    || Object.prototype.hasOwnProperty.call(proxy, 'https')
    || Object.prototype.hasOwnProperty.call(proxy, 'socks')
  let http = null
  let https = null
  let socks = null
  if (hasExplicit) {
    const h = normalizeProxyUrl(proxy.http, 'http')
    const s = normalizeProxyUrl(proxy.https, 'http')
    const k = normalizeProxyUrl(proxy.socks, 'socks5')
    http = h !== null && HTTP_PROTOCOLS.has(h.protocol) ? h.url : null
    https = s !== null && HTTP_PROTOCOLS.has(s.protocol) ? s.url : null
    socks = k !== null && SOCKS_PROTOCOLS.has(k.protocol) ? k.url : null
  } else if (typeof proxy.server === 'string' && proxy.server.trim() !== '') {
    const parsed = parseProxyServer(proxy.server)
    if (!parsed.recognized) {
      notes.push('system proxy is on, but its format was not recognized; kept inherited proxy variables')
      return notes
    }
    http = parsed.http
    https = parsed.https
    socks = parsed.socks
  } else {
    return notes
  }
  if (http === null && https === null && socks === null) {
    if (typeof proxy.server === 'string' && proxy.server.trim() !== '') {
      notes.push('system proxy is on, but its format was not recognized; kept inherited proxy variables')
    }
    return notes
  }
  // 系统代理开着且已识别：先清全部旧代理键（含混写大小写残留），再仅写入实际存在的协议。
  clearProxyEnvKeys(env)
  if (http !== null) {
    env.HTTP_PROXY = http
    env.http_proxy = http
  }
  if (https !== null) {
    env.HTTPS_PROXY = https
    env.https_proxy = https
  }
  if (socks !== null) {
    env.ALL_PROXY = socks
    env.all_proxy = socks
  }
  notes.push('system proxy is on; proxy variables set from the system setting (values redacted)')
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
  const lineLower = line.toLowerCase()
  const wantLower = want.toLowerCase()
  // argv[0] 必须就是我们要拉起的那个可执行文件本身（APFS 默认大小写不敏感）。
  // 逐 code point 累计折叠后长度，避免 Unicode 大小写扩展字符（如 İ → i̇）切错原始串边界。
  if (lineLower === wantLower) return []
  if (!lineLower.startsWith(wantLower + ' ')) return null
  let rawEnd = 0
  let foldedLen = 0
  for (const ch of line) {
    foldedLen += ch.toLowerCase().length
    rawEnd += ch.length
    if (foldedLen >= wantLower.length) break
  }
  if (foldedLen !== wantLower.length || line[rawEnd] !== ' ') return null
  const rest = line.slice(rawEnd).trim()
  const args = rest === '' ? [] : tokenizePosix(rest)
  for (const arg of args) {
    // 与 Windows 同一条纪律：抓到子进程/宿主的启动形态就拒绝，不去猜（大小写不敏感）。
    const lowerArg = arg.toLowerCase()
    if (/^--type=/u.test(lowerArg) || lowerArg === '--expose-internals') return null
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
  parseProxyServer,
  parseScutilProxy,
  readSystemProxy,
  readSystemProxyDarwin,
  applyProxyPolicy,
  launchEnvFrom,
  relaunchArgsFrom,
  relaunchArgsFromWindows,
  relaunchArgsFromPosix,
}
