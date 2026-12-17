'use strict'

/**
 * dsh-desktop-restart — 分离 helper。
 *
 * 由 host 半用「桌面应用本身 + ELECTRON_RUN_AS_NODE=1」启动，因此不依赖系统
 * Node，也不依赖 `dsh` 在 PATH 里。它是交接期间唯一能活过宿主的东西，所以
 * 整件事由它做完：
 *
 *   1. 等一小会儿，让 host 的 HTTP 响应先送达浏览器；
 *   2. 结束 Electron 主进程 —— 故意不带 /T：host 子进程必须活下来，才能在
 *      IPC 断开后走自己的优雅关闭（`application.shutdown`），把会话日志
 *      正常落盘。带 /T 会把 host 一起强杀，那才是真的会丢数据；
 *   3. 等主进程消失，再等监听端口释放（用「连接」探测，不用「绑定」——
 *      试探性绑定恰恰会占住替代进程要用的那个端口）；
 *   4. 端口迟迟不放时只处理能由 PID、父子关系、路径与创建时间证明属于旧 host 树的进程；
 *      端口属于别的实例或归属无法确认时保留该进程并停止重拉；
 *   5. 用干净的环境拉起新实例 —— 必须去掉 ELECTRON_RUN_AS_NODE，否则新的
 *      「应用」会以 Node 模式启动，变成一个没有窗口的进程；
 *   6. 新实例立刻退出就再试，试完还不行记录诊断并尝试系统通知 —— 否则
 *      用户只会看到窗口再也没回来，而日志里写着「已拉起」。
 *
 * 还有一条贯穿全程的原则：**「问不出来」不等于「没有」**。系统进程表查不到时
 * 返回 null 而不是空列表，调用方据此区分「这个进程已经没了」与「进程表读不到」——
 * 后者若被当成前者，就会跳过结束主进程，随后在旧实例还活着时再拉起一个。
 *
 * 用法：node helper.cjs <handoff.json>
 * 所有诊断写入 handoff 里指定的 logPath；这个进程的 stdio 是 ignore。
 */

const { execFile, execFileSync, spawn } = require('node:child_process')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')

/**
 * 运行平台。WINDOWS 走 PowerShell/CIM + taskkill + netstat；POSIX（macOS 为本插件
 * 真机验证的第二个平台）走 ps + kill + lsof，其余命令差异都在下面逐条分流。
 * 不再使用 `windowsHide` 之类 Windows 专有 spawn 选项以外的假设。
 */
const PLATFORM = process.platform
const WINDOWS = PLATFORM === 'win32'
const DARWIN = PLATFORM === 'darwin'

/** 主进程消失的等待上限。 */
const MAIN_EXIT_TIMEOUT_MS = 15000
/** 端口释放的等待上限。 */
const PORT_FREE_TIMEOUT_MS = 30000
/** 默认的交接前等待。 */
const DEFAULT_DELAY_MS = 1500
/** 默认的拉起尝试次数与每次的存活观察窗口。 */
const DEFAULT_RELAUNCH_ATTEMPTS = 3
// 2026-11-30：2500 → 1200。spawn 后 1.2 秒还活着，说明进程没被立刻拒绝；
// 真在这之后死掉，后面二十多秒的就绪等待会照样发现，不会漏。
const DEFAULT_RELAUNCH_VERIFY_MS = 1200
/** 两次拉起尝试之间的间隔。 */
const RELAUNCH_RETRY_GAP_MS = 1500
/**
 * 新实例接管端口的等待上限。
 *
 * 2026-11-03 真机两次实测：从主进程结束到客户端回执落盘分别约 24.6 秒与
 * 22.9 秒，20 秒窗口本身就压在边界上，两次都判了超时。放宽到 35 秒；
 * 真正的保险仍是对「回执」的独立复查（见就绪循环之后的补读），
 * 这里只是让常态路径不再擦边。
 */
const PORT_RELISTEN_TIMEOUT_MS = 35000
/**
 * 关闸后继续盯回执的宽限时长。
 *
 * 2026-11-10 真机：宿主 14:37:06 就恢复了，客户端回执 14:37:28.568 才落盘，
 * 而单次补读发生在 .145 —— 差 0.42 秒，重启被判成「结果未知」。
 * 回执自带 nonce 可自证，多盯 20 秒只是反复读一个小 JSON，代价可以忽略。
 */
const RECEIPT_GRACE_MS = 20000 // 本机实测客户端回执常落在 32–33s；20s 窗口收窄“实际成功但判 unknown”的误判区间
/** 查进程表的超时（PowerShell 冷启动约 1 秒，留足余量）。 */
const PROCESS_QUERY_TIMEOUT_MS = 8000
/**
 * 清理旧登录令牌时保留的最新条数。
 *
 * 刻意不是 1：宿主是否只认一条认证 Cookie，插件无法证明；留 3 条既是安全余量，
 * 也只占约 0.7 KiB，照样能止住「每次启动多一条」的累积。
 */
const AUTH_COOKIE_KEEP = 3
/** 清理时数据库仍被旧宿主短暂占用的退避间隔。 */
const PRUNE_RETRY_MS = 500

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

/** 比较路径时统一分隔符、大小写与尾部分隔符。 */
function normalizePath(value) {
  const text = String(value ?? '')
  // POSIX 用 '/' 作分隔符；Windows 归一成反斜杠。两者都去掉尾部同类分隔符并忽略大小写
  // （macOS 默认 HFS+/APFS 大小写不敏感，与 Windows 的语义一致）。
  if (WINDOWS) return text.replace(/\//gu, '\\').replace(/\\+$/u, '').toLowerCase()
  return text.replace(/\/+$/u, '').toLowerCase()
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
 * 拉起新实例时该带的环境：去掉「上一次进程的痕迹」，保留安装身份。
 *
 * 2026-10-21 借鉴 dsh-restart-desktop：除了 Node 模式那两项，还要清掉上一次
 * 宿主的会话 id、已经失效的旧端口地址、以及「我正跑在 DSH shell 里」的标记。
 * `DSH_HOME` / `DSH_PROFILE` / `DSH_PROFILE_DIR` 描述的是**安装身份**，必须留下，
 * 否则新实例会去用默认 profile。
 * @param {Record<string, string | undefined>} source - 当前进程的环境。
 * @returns {Record<string, string | undefined>} 清洗后的环境。
 */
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
  const psOpts = { encoding: 'utf8', timeout: PROCESS_QUERY_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }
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

/**
 * 等新实例的窗口出现，**只起一个 powershell**，在它内部轮询（2026-11-30）。
 *
 * 第一版每 300ms 起一个 powershell（每次要一两秒），把时间轴拉长了；现在一次进程内部
 * `Stopwatch` 循环，误差几十毫秒。
 *
 * 超时给到 **60 秒**：真机实测（2026-11-30 20:33）这台机器上宿主就要 17 秒才就绪，
 * 而主窗口是**在宿主就绪之后**才创建的 —— 20 秒的窗口根本没等到它，于是那条记录
 * 什么都没写上。宁可等久一点，也不能把「窗口出现」漏成一个空字段。
 * @param {number} pid - 新实例 pid。
 * @param {number} [timeoutMs] - 最长等多久。
 * @returns {Promise<{elapsedMs: number, handle: number, startedAt: number} | null>} 句柄出现时给出耗时；等不到或问不出来给 null。
 */
function waitForWindowShown(pid, timeoutMs = 60000) {
  const safePid = Number(pid)
  if (!Number.isInteger(safePid) || safePid <= 1) return Promise.resolve(null)
  if (!WINDOWS) return waitForWindowShownPosix(safePid, timeoutMs)
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    "$sw=[Diagnostics.Stopwatch]::StartNew()",
    "$h=0",
    `while ($sw.ElapsedMilliseconds -lt ${String(Math.max(1000, Math.round(timeoutMs)))}) {`,
    `  $p = Get-Process -Id ${String(safePid)} -ErrorAction SilentlyContinue`,
    "  if ($p -ne $null) { $h = [int64]$p.MainWindowHandle }",
    "  if ($h -ne 0) { break }",
    "  Start-Sleep -Milliseconds 100",
    "}",
    "[Console]::Out.Write('{\"elapsedMs\":' + [int64]$sw.ElapsedMilliseconds + ',\"handle\":' + $h + '}')",
  ].join('; ')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const startedAt = Date.now()
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      encoding: 'utf8',
      timeout: Math.max(5000, Math.round(timeoutMs) + 8000),
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    }, (error, stdout) => {
      if (error) { resolve(null); return }
      try {
        const parsed = JSON.parse(String(stdout ?? '').trim())
        const elapsedMs = Number(parsed?.elapsedMs)
        const handle = Number(parsed?.handle)
        if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || !Number.isFinite(handle) || handle <= 0) { resolve(null); return }
        resolve({ elapsedMs, handle, startedAt })
      } catch { resolve(null) }
    })
  })
}

/**
 * macOS：等新实例的窗口出现（无辅助功能权限的替代判据）。
 *
 * Windows 用 `MainWindowHandle` 判断窗口；macOS 上等价信息要「辅助功能」权限，
 * 后台 helper 没有、也不该去申请。这里退一步用 Electron 的可观测事实：
 * **主窗口渲染进程**（`DeepSeek Harness Helper (Renderer)`，parent 为主进程）一旦
 * 出现，就说明窗口正在被创建。判据取自 ps，无需任何授权，且「问不出来」时返回
 * null（不编数字），与 Windows 侧同一纪律。开销远小于每 300ms 起 PowerShell：
 * 单次 ps 约十几毫秒。
 * @param {number} pid - 新实例主进程 pid。
 * @param {number} [timeoutMs] - 最长等多久。
 * @returns {Promise<{elapsedMs: number, handle: number, startedAt: number} | null>}
 */
async function waitForWindowShownPosix(pid, timeoutMs = 60000) {
  const startedAt = Date.now()
  const budget = Math.max(1000, Math.round(timeoutMs))
  const hasRenderer = () => {
    try {
      const out = execFileSync('ps', ['-Ao', 'pid=,ppid=,comm='], {
        encoding: 'utf8', timeout: PROCESS_QUERY_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024,
      })
      for (const line of out.split('\n')) {
        const m = /^\s*\d+\s+(\d+)\s+(.+)$/u.exec(line)
        if (m === null || Number(m[1]) !== pid) continue
        const comm = m[2]
        const base = comm.includes('/') ? comm.slice(comm.lastIndexOf('/') + 1) : comm
        if (/Helper \(Renderer\)/u.test(base)) return true
      }
      return false
    } catch {
      return null // 问不出来：与 Windows 的「null 表示没法确认」对齐
    }
  }
  while (Date.now() - startedAt < budget) {
    const shown = hasRenderer()
    if (shown === null) return null
    if (shown === true) return { elapsedMs: Date.now() - startedAt, handle: 1, startedAt }
    await sleep(250)
  }
  return null
}

/**
 * 2026-11-07 事故改进：unknown 收尾时核查新实例的窗口。
 *
 * 查主窗口句柄并尽力把窗口带回前台（SW_RESTORE + SetForegroundWindow）。
 * Windows 对后台进程抢前台有锁定限制，SetForegroundWindow 失败是常态；
 * ShowWindow(SW_RESTORE) 通常仍能把最小化/被遮挡的窗口还原到可见状态。
 * 任何失败都返回 null —— 「问不出来」不等于没有（与进程查询同一原则）。
 * @param {number} pid - 新实例主进程 PID。
 * @returns {{ handle: number, foreground: boolean } | null} 窗口探测结果，或 null。
 */
function probeRelaunchWindow(pid) {
  const safePid = Number(pid)
  if (!Number.isInteger(safePid) || safePid <= 1) return null
  if (!WINDOWS) return probeRelaunchWindowPosix(safePid)
  const script = [
    "$ErrorActionPreference='Stop'",
    `$p = Get-Process -Id ${String(safePid)} -ErrorAction Stop`,
    "$h = [int64]$p.MainWindowHandle",
    "if ($h -eq 0) { [Console]::Out.Write('{\"handle\":0,\"foreground\":false}'); exit }",
    "Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public static class DshRestartForeground { [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr h, int cmd); }'",
    "[DshRestartForeground]::ShowWindow([IntPtr]$h, 9) | Out-Null",
    "$raised = [DshRestartForeground]::SetForegroundWindow([IntPtr]$h)",
    "[Console]::Out.Write('{\"handle\":' + $h + ',\"foreground\":' + ($raised.ToString().ToLower()) + '}')",
  ].join('; ')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  for (const shell of ['powershell.exe', 'pwsh.exe']) {
    try {
      const out = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
        encoding: 'utf8',
        timeout: PROCESS_QUERY_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      })
      const parsed = JSON.parse(out.trim())
      const handle = Number(parsed?.handle)
      if (!Number.isFinite(handle) || handle < 0) return null
      return { handle, foreground: parsed?.foreground === true }
    } catch {
      // 双 shell 都失败：按「问不出来」处理，调用方不写窗口结论。
    }
  }
  return null
}

/**
 * macOS：核查新实例的窗口是否存在（无辅助功能权限版本）。
 *
 * 与 {@link waitForWindowShownPosix} 同一判据：主窗口渲染进程在 → 视为「有窗口」。
 * 无法把窗口带回前台（Windows 的 SetForegroundWindow/ShowWindow 没有免授权的
 * 等价物，AppleScript 激活会触发自动化权限弹窗），因此 foreground 恒为 false；
 * 调用方据此提示用户「用 Dock/程序坞找回窗口」，而不是谎称已置前。
 * @param {number} pid - 新实例主进程 PID。
 * @returns {{ handle: number, foreground: boolean } | null}
 */
function probeRelaunchWindowPosix(pid) {
  try {
    const out = execFileSync('ps', ['-Ao', 'pid=,ppid=,comm='], {
      encoding: 'utf8', timeout: PROCESS_QUERY_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024,
    })
    let found = false
    for (const line of out.split('\n')) {
      const m = /^\s*\d+\s+(\d+)\s+(.+)$/u.exec(line)
      if (m === null || Number(m[1]) !== pid) continue
      const comm = m[2]
      const base = comm.includes('/') ? comm.slice(comm.lastIndexOf('/') + 1) : comm
      if (/Helper \(Renderer\)/u.test(base)) { found = true; break }
    }
    return { handle: found ? 1 : 0, foreground: false }
  } catch {
    return null // 问不出来
  }
}

/**
 * 重启没成功时叫人手动打开应用。
 *
 * 只在「主进程已经结束、新实例又起不来」这条路上出现 —— 那时窗口再也不会
 * 回来，日志没人看，弹窗是唯一能把话说到用户眼前的办法。尽力而为：弹不出来
 * 就算了，绝不因此影响别的流程。
 * @param {string} text - 提示内容。
 * @returns {boolean} 是否已把请求发出去。
 */
/** Public notification content uses a fixed reason vocabulary, never raw logs. */
const NOTICE_REASONS = {
  'bad-handoff': '交接信息不完整，未执行重启',
  'identity-changed': '执行前进程身份已变化，已停止操作',
  'port-held': '旧实例端口尚未释放，已停止操作',
  'identity-unproven': '无法证明进程属于本实例，已停止操作',
  'args-uncertain': '无法可靠恢复启动参数，未继续重启',
  'stop-failed': '旧实例未能关闭，请手动核对',
  'host-kill-failed': '旧宿主未能结束，请手动核对',
  'port-foreign': '端口属于其他实例，已停止操作',
  'port-unowned': '无法证明端口归属，已停止操作',
  'relaunch-failed': '应用未能自动打开，请手动启动',
  'ready-port-missing': '新进程已启动，但未能确认界面服务就绪',
  'ready-unverifiable': '无法查询监听状态，重启结果尚未确认',
  'ready-unconfirmed': '宿主或重启客户端尚未确认恢复，请手动核对应用',
  'helper-exited': '辅助进程已退出，结果尚未确认',
  'record-missing': '操作记录缺失，结果尚未确认',
  'timeout': '交接超过预算，结果尚未确认',
  'helper-spawn-failed': '辅助进程未能启动',
  'helper-died': '辅助进程提前退出',
  'state-write-failed': '操作记录保存失败',
  'helper-error': '辅助进程出现异常，请查看诊断',
}
function toastScript(record, documentPath, deliveryPath) {
  const ps = value => "'" + String(value).replaceAll("'", "''") + "'"
  const xml = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
  const payload = '<toast duration="long"><visual><binding template="ToastGeneric"><text>DSH 重启诊断</text><text>' + xml(record.summary) + '</text><text>点击只查看诊断；不会重新启动应用或模型。</text></binding></visual></toast>'
  return `
$ErrorActionPreference = 'Stop'
function Delivery([string]$status, [string]$code) {
  $json = @{status=$status;code=$code} | ConvertTo-Json -Compress
  [System.IO.File]::WriteAllText(${ps(deliveryPath)}, $json)
}
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null
  [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null
  [Windows.UI.Notifications.NotificationSetting, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime] | Out-Null
  Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Threading;
public static class DshRestartDiagnosticClick {
  public static string Document;
  public static readonly ManualResetEvent Done = new ManualResetEvent(false);
  public static void Activated(object sender, object args) {
    try { Process.Start(new ProcessStartInfo { FileName = Document, UseShellExecute = true }); }
    finally { Done.Set(); }
  }
}
'@
  [DshRestartDiagnosticClick]::Document = ${ps(documentPath)}
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml(${ps(payload)})
  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
  $type = [Windows.Foundation.TypedEventHandler[Windows.UI.Notifications.ToastNotification,Object]]
  $handler = [Delegate]::CreateDelegate($type, [DshRestartDiagnosticClick].GetMethod('Activated'))
  $toast.add_Activated($handler) | Out-Null
  $toast.ExpirationTime = [DateTimeOffset]::Now.AddMinutes(10)
  $app = Get-StartApps | Where-Object { $_.AppID -like '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}*WindowsPowerShell*powershell.exe' } | Select-Object -First 1
  if ($null -eq $app) { throw 'notification-identity-unavailable' }
  $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app.AppID)
  if ($null -ne $notifier.Setting -and [int]$notifier.Setting -ne 0) { Delivery 'failed' 'notifications-disabled'; exit }
  $notifier.Show($toast)
  Delivery 'submitted' 'visibility-unconfirmed'
  [DshRestartDiagnosticClick]::Done.WaitOne(600000) | Out-Null
} catch { Delivery 'failed' 'toast-unavailable' }
`
}
function sendWindowsNotice(record, paths) {
  const encoded = Buffer.from(toastScript(record, paths.document, paths.delivery), 'utf16le').toString('base64')
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], { detached: true, stdio: 'ignore', windowsHide: true })
  child.on('error', () => {
    try { fs.writeFileSync(paths.delivery, JSON.stringify({ status: 'failed', code: 'toast-process-failed' }), 'utf8') }
    catch { /* Unread record already exists; the host treats missing delivery status as unconfirmed. */ }
  })
  child.unref()
  return { status: 'pending', code: 'visibility-unconfirmed' }
}

/**
 * macOS：失败诊断的「通知」。
 *
 * 后台 helper 想弹系统横幅，要么需要「自动化/通知」权限（会弹权限框、且归属可能显示
 * 为 Script Editor），要么得长期驻留等用户点击 —— 都不合适。这里做诚实降级：
 * 诊断记录（.json）与脱敏 HTML（.html）已在 createNoticeStore.ensure 里写好，插件面板
 * 会把它显示为未读；本函数只如实标记「系统横幅不可用」，绝不谎称已经弹出。
 * @param {object} record - 诊断记录。
 * @param {{ document: string, delivery: string }} paths - 相关文件路径。
 * @returns {{ status: string, code: string }} 交付状态。
 */
function sendMacNotice(record, paths) {
  try { fs.writeFileSync(paths.delivery, JSON.stringify({ status: 'failed', code: 'toast-unavailable' }), 'utf8') }
  catch { /* 面板仍能读到记录；投递状态缺失按「未确认」处理 */ }
  return { status: 'failed', code: 'toast-unavailable' }
}

/** 当前平台的失败通知发送器。 */
function platformNoticeSender() {
  return WINDOWS ? sendWindowsNotice : sendMacNotice
}

function createNoticeStore({ dir, profileId, io = fs, send = platformNoticeSender() }) {
  const prefix = 'notice-' + profileId + '-'
  const safeId = value => typeof value === 'string' && /^[a-zA-Z0-9-]{1,100}$/u.test(value)
  const location = id => ({ record:path.join(dir,id+'.json'), document:path.join(dir,id+'.html'), delivery:path.join(dir,id+'.delivery'), read:path.join(dir,id+'.read') })
  const parse = file => JSON.parse(io.readFileSync(file,'utf8'))
  let index = null
  let indexAt = 0
  let directoryKey = null
  let entries = []
  const parsedRecords = new Map()
  const parsedDeliveries = new Map()
  function invalidate() { index = null }
  function metadata(file) {
    try {
      const info=io.statSync(file)
      return String(info.mtimeMs)+':'+String(info.ctimeMs)+':'+String(info.size)
    } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  }
  function list() {
    const now=Date.now(), key=metadata(dir)
    let refreshed=false
    if (index === null || key !== directoryKey || now < indexAt || now-indexAt >= 2000) {
      try { index=new Set(io.readdirSync(dir)) }
      catch (error) { if (error.code === 'ENOENT') {index=new Set();return []}; throw error }
      indexAt=now
      directoryKey=key
      entries=[...index].filter(name=>name.startsWith(prefix) && name.endsWith('.json'))
        .map(name=>({id:name.slice(0,-5),paths:location(name.slice(0,-5))}))
      refreshed=true
    }
    const records = []
    for (const {id,paths} of entries) {
      let cached=parsedRecords.get(id)
      // Records are immutable after creation. Revalidate them with the directory index
      // or after its two-second TTL; delivery files remain live on every read.
      if (refreshed || !cached) {
        const recordKey=metadata(paths.record)
        if (recordKey === null) {parsedRecords.delete(id);parsedDeliveries.delete(id);continue}
        if (cached?.key !== recordKey) {
          let record
          try { record=parse(paths.record) } catch (error) { if (error.code === 'ENOENT') continue; throw error }
          cached={key:recordKey,value:record}
          parsedRecords.set(id,cached)
        }
      }
      const record=cached.value
      if (record.profileId !== profileId || record.id !== id) continue
      let delivery={status:'pending',code:'visibility-unconfirmed'}
      const deliveryKey=metadata(paths.delivery)
      if (deliveryKey !== null) {
        let saved=parsedDeliveries.get(id)
        if (saved?.key !== deliveryKey) {
          try {
            const raw=parse(paths.delivery)
            saved={key:deliveryKey,value:['pending','submitted','failed'].includes(raw.status)?{status:raw.status,code:['notifications-disabled','toast-unavailable','toast-process-failed','visibility-unconfirmed','diagnostic-write-failed'].includes(raw.code)?raw.code:'toast-unavailable'}:delivery}
          } catch (error) { saved={key:deliveryKey,value:error.code === 'ENOENT'?delivery:{status:'failed',code:'toast-unavailable'}} }
          parsedDeliveries.set(id,saved)
        }
        delivery=saved.value
      } else parsedDeliveries.delete(id)
      records.push({id,result:record.result,reason:record.reason,summary:record.summary,at:record.at,
        details:{...record.details,stages:{...record.details?.stages}},unread:!index.has(id+'.read'),delivery:{...delivery}})
    }
    return records.sort((a,b)=>b.at.localeCompare(a.at))
  }
  function pruneRead() {
    const retired=list().filter(record=>!record.unread).slice(50).reverse()
    for (const record of retired) {
      const paths=location(record.id)
      // Recheck the read marker at the deletion boundary; never retire unread records.
      if (!io.existsSync(paths.read)) continue
      for (const kind of ['document','delivery','record','read']) {
        try { io.unlinkSync(paths[kind]) }
        catch (error) { if (error.code !== 'ENOENT') throw error }
      }
      parsedRecords.delete(record.id)
      parsedDeliveries.delete(record.id)
      invalidate()
    }
  }
  /**
   * 清空全部已读诊断（2026-11-20）。
   *
   * 只删已读；删除边界处再查一次 .read 标记，未读记录一条都不动 —— 未读是用户还没
   * 看见的告警，清掉等于把它们藏起来。返回实际删除的条数。
   */
  function clearRead() {
    const read = list().filter(record => !record.unread)
    let removed = 0
    for (const record of read) {
      const paths = location(record.id)
      if (!io.existsSync(paths.read)) continue
      for (const kind of ['document', 'delivery', 'record', 'read']) {
        try { io.unlinkSync(paths[kind]) } catch (error) { if (error.code !== 'ENOENT') throw error }
      }
      parsedRecords.delete(record.id)
      parsedDeliveries.delete(record.id)
      removed += 1
    }
    if (removed > 0) invalidate()
    return removed
  }
  function ensure(op) {
    if (!safeId(op?.id) || !['failed','unknown'].includes(op.result)) return null
    const id=prefix+op.id+'-'+op.result, paths=location(id)
    const reason=Object.hasOwn(NOTICE_REASONS,op.reason)?op.reason:'unknown-reason'
    // summaryOverride：helper 在 unknown 收尾核查后写的**固定话术**（见 concludeUnknown），
    // 比 reason 文案表更贴近实际下落（窗口在后台 / 已退出 / 无窗口）。它由本文件自己
    // 生成、不含路径/命令行/动态值，脱敏纪律不变；没有它就走原 reason 文案表。
    const summary=(typeof op.summaryOverride==='string' && op.summaryOverride!=='' ? op.summaryOverride : (NOTICE_REASONS[reason] || '重启结果异常，请手动查看诊断')+'（'+reason+'）')
    const stages={}
    for (const stage of ['verify','stop','portWait','launch','readyWait','ready']) if (Number.isFinite(op.stages?.[stage]) && op.stages[stage]>=0) stages[stage]=op.stages[stage]
    const record={schema:1,id,profileId,result:op.result,reason,summary,at:new Date().toISOString(),details:{result:op.result,reason,stages}}
    try {
      io.mkdirSync(dir,{recursive:true})
      io.writeFileSync(paths.record,JSON.stringify(record),{encoding:'utf8',flag:'wx'})
    } catch (error) {
      if (error.code === 'EEXIST') { if (!parsedRecords.has(id)) invalidate(); return null }
      return {code:'notice-write-failed'}
    }
    invalidate()
    let deliveryError = null
    try {
      const details=JSON.stringify(record.details,null,2).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
      io.writeFileSync(paths.document,'<!doctype html><html lang="zh"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;"><title>DSH 重启诊断</title><body><h1>'+summary+'</h1><p>此页只展示脱敏诊断，不执行重启或模型动作。已读请在插件中明确标记。</p><details open><summary>诊断详情</summary><pre>'+details+'</pre></details></body></html>','utf8')
      const status=send(record,paths)
      // The asynchronous sender owns delivery updates; never overwrite them after spawn.
      if (status?.status === 'failed') io.writeFileSync(paths.delivery,JSON.stringify(status),'utf8')
    } catch {
      try { io.writeFileSync(paths.delivery,JSON.stringify({status:'failed',code:'diagnostic-write-failed'}),'utf8') } catch { deliveryError = {code:'notice-delivery-write-failed'} }
    }
    try { pruneRead() } catch { return {code:'notice-prune-failed'} }
    return deliveryError
  }
  function markRead(id) {
    const record=list().find(item=>item.id===id)
    if (!record) return false
    // 2026-11-10 审查 R08：已经是已读就直接返回。状态轮询会反复调用这里，
    // 每次重写会改时间戳、抹掉自动结案留下的 auto/supersededBy 归因，还白白失效缓存。
    if (record.unread === false) {
      // 已读：不重写标记，但保留策略仍要收尾（否则已读记录会无限累积）。
      pruneRead()
      return true
    }
    io.writeFileSync(location(id).read,JSON.stringify({at:new Date().toISOString()}),'utf8')
    invalidate()
    pruneRead()
    return true
  }
  /**
   * 结案：把 `beforeIso` 之前创建、仍**未读**的诊断标记为已读。
   *
   * 只在一次重启被新实例**确认恢复**之后调用。那次成功本身就是更早那次
   * 「结果未知」的答案，再让用户手动核对一遍只会造成误报 —— 2026-11-03 用户
   * 复现的正是这件事：重启成功了，面板上还挂着上一次的「请手动核对」。
   *
   * 只写已读标记，不删记录：标记里写明由哪次重启结案（auto / supersededBy），
   * 删掉该 `.read` 就恢复未读。更晚的（也就是真正还没被回答的）诊断不受影响。
   * @param {string | number} beforeIso - 结案界线：ISO 字符串或毫秒时间戳（成功那次的开始时刻）。
   * @param {string} byId - 结案的重启操作 id（写进标记，便于追溯）。
   * @returns {number} 本次结案的条数。
   */
  function supersede(beforeIso, byId) {
    const boundary=typeof beforeIso==='number'?beforeIso:(typeof beforeIso==='string'?Date.parse(beforeIso):NaN)
    if (!Number.isFinite(boundary) || !safeId(byId)) return 0
    let closed=0
    for (const record of list()) {
      if (!record.unread) continue
      const created=Date.parse(record.at)
      if (!Number.isFinite(created) || created>=boundary) continue
      try {
        io.writeFileSync(location(record.id).read,
          JSON.stringify({at:new Date().toISOString(),auto:true,supersededBy:byId,supersededAt:new Date(boundary).toISOString()}),'utf8')
      } catch { continue }
      closed+=1
    }
    if (closed>0) { invalidate(); pruneRead() }
    return closed
  }
  return {ensure,list,markRead,clearRead,supersede}
}


/** Conservative loopback Cookie header estimate; encrypted storage is never decrypted. */
function authCookieSample(db) {
  const row = db.prepare("SELECT count(*) AS count, coalesce(sum(length(CAST(name AS BLOB)) + 1 + max(length(CAST(value AS BLOB)), length(encrypted_value))),0) AS bytes, coalesce(sum(CASE WHEN name LIKE 'dsh-auth-%' AND substr(name,1,9)='dsh-auth-' THEN 1 ELSE 0 END),0) AS authCount FROM cookies WHERE host_key='127.0.0.1'").get()
  const estimatedBytes = Number(row.bytes) + Math.max(0, Number(row.count) - 1) * 2 + 350
  return { cookieCount: Number(row.count), authCount: Number(row.authCount), estimatedBytes,
    status: estimatedBytes > 16384 ? 'exceeded' : estimatedBytes >= 16384 * 0.8 ? 'near' : 'normal' }
}

/**
 * 删掉 127.0.0.1 上除最新若干条之外的 dsh-auth-* Cookie。
 *
 * 只碰「本机回环 + 名字以 dsh-auth- 开头」的行：别的站点、别的 Cookie、
 * 大小写不合规的同名行（DSH-auth-*）一律不动。rowid 越大越新 —— Chromium
 * 每次启动会追加一条新令牌，这正是累积的来源。
 * @param {object} db - 可写连接（由调用方在停机窗口内单独打开）。
 * @param {number} [keep] - 保留的最新条数。
 * @returns {{ removed: number, kept: number }} 删除条数与保留条数。
 */
function pruneStaleAuthCookies(db, keep = AUTH_COOKIE_KEEP) {
  const limit = Number.isInteger(keep) && keep > 0 ? keep : AUTH_COOKIE_KEEP
  // 选择与删除必须落在同一个写事务里：逐条自动提交时，中途失败会删掉一部分却
  // 报「0 条」（2026-11-10 审查 R02）。删除谓词与选择谓词保持一致，删不到就是 0，
  // 计数只看数据库回报的 changes，不按选集长度自说自话（R05）。
  db.exec('BEGIN IMMEDIATE')
  try {
    // 2026-11-10 审查 R05：真实 Chromium Cookies 库有 creation_utc（微秒整数）。
    // 排序交给 SQLite 的 INTEGER 比较（64 位精确，只有取回 JS 才会丢精度），
    // rowid 只作并列裁决。没有该列的 schema（老版本）时退回 rowid，保证兼容。
    const hasCreated = db.prepare("SELECT count(*) AS n FROM pragma_table_info('cookies') WHERE name='creation_utc'").get().n > 0
    const orderBy = hasCreated
      ? 'ORDER BY creation_utc DESC, rowid DESC'
      : 'ORDER BY rowid DESC'
    const rows = db.prepare("SELECT rowid AS rid FROM cookies WHERE host_key='127.0.0.1' AND name LIKE 'dsh-auth-%' AND substr(name,1,9)='dsh-auth-' " + orderBy).all()
    const stale = rows.slice(limit).map((row) => Number(row.rid))
    let removed = 0
    if (stale.length > 0) {
      const drop = db.prepare("DELETE FROM cookies WHERE rowid = ? AND host_key='127.0.0.1' AND name LIKE 'dsh-auth-%' AND substr(name,1,9)='dsh-auth-'")
      for (const rid of stale) { const info = drop.run(rid); removed += Number(info?.changes ?? 0) }
    }
    db.exec('COMMIT')
    return { removed, kept: Math.min(limit, rows.length), scanned: rows.length }
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* 没有活跃事务就算了 */ }
    throw error
  }
}

/** Only called in the verified downtime window; failures are optional-feature results. */
async function checkAuthCookies(options, note = () => {}, loadSqlite = () => require('node:sqlite')) {
  const checkedAt = new Date().toISOString()
  let previous = null
  try { previous = JSON.parse(fs.readFileSync(options.statePath, 'utf8')) }
  catch (error) { if (error.code !== 'ENOENT') note(`auth-cookie: previous record unreadable (${error.code ?? error.name})`) }
  const result = { schema: 1, checkedAt, status: 'unavailable', reason: null, errorCode: null,
    limitBytes: 16384, sample: previous?.sample ?? null, backup: { enabled: options.backup === true, performed: false }, cleanup: { enabled: options.pruneStale === true, performed: false, removed: 0 } }
  let db
  let stage = 'sqlite-unavailable'
  try {
    if (options.blocked) { stage = 'old-instance-running'; throw new Error(stage) }
    if (!options.databasePath || !fs.existsSync(options.databasePath)) { stage = 'database-missing'; throw new Error(stage) }
    const { DatabaseSync, backup } = loadSqlite()
    stage = 'database-unavailable'
    db = new DatabaseSync(options.databasePath, { readOnly: true })
    result.sample = { ...authCookieSample(db), checkedAt }
    result.status = result.sample.status
    // 清理不可逆（2026-11-10 审查 R01）：只要本轮要删，就先强制备份；
    // 备份失败会落到 unavailable，后面的清理分支自然跳过。
    if (options.backup === true || options.pruneStale === true) {
      stage = 'backup-failed'
      fs.mkdirSync(options.backupDir, { recursive: true })
      const backupFile = `auth-cookie-${Date.now()}-${process.pid}.sqlite`
      const pendingBackup = path.join(options.backupDir, backupFile + '.partial')
      await backup(db, pendingBackup)
      fs.renameSync(pendingBackup, path.join(options.backupDir, backupFile))
      result.backup.backupFile = backupFile
      stage = 'backup-retention-failed'
      const backups = fs.readdirSync(options.backupDir).filter(name => /^auth-cookie-\d+-\d+\.sqlite$/u.test(name))
        .sort((a,b) => Number(b.split('-')[2]) - Number(a.split('-')[2]) || b.localeCompare(a))
      for (const file of backups.slice(3)) fs.unlinkSync(path.join(options.backupDir, file))
      result.backup.performed = true
      result.backup.forcedByPrune = options.backup !== true
    }
  } catch (error) {
    result.status = 'unavailable'; result.reason = stage; result.errorCode = String(error.code ?? error.name)
    note(`auth-cookie: ${stage} (${result.errorCode}); restart continues`)
  } finally {
    if (db) {
      try { db.close() }
      catch (error) {
        result.closeErrorCode = String(error.code ?? error.name)
        if (result.status !== 'unavailable') { result.status = 'unavailable'; result.reason = 'database-close-failed'; result.errorCode = result.closeErrorCode }
        note(`auth-cookie: close failed (${result.closeErrorCode})`)
      }
    }
  }
  // 2026-11-10：可选的「重启时清理旧登录令牌」。默认关闭；必须同时满足：
  //   1) 本轮检查没失败；2) 本轮备份已完成（备份失败或用不上备份就不删，R01）。
  if (result.cleanup.enabled === true && result.status !== 'unavailable' && result.backup.performed !== true) {
    result.cleanup = { ...result.cleanup, performed: false, reason: 'backup-required' }
    note('auth-cookie: prune skipped — no completed backup this run')
  } else if (result.cleanup.enabled === true && result.status !== 'unavailable') {
    // 旧宿主可能还没把数据库句柄放掉：忙时退避重试几次再放弃。
    let lastError = null
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      let writer = null
      try {
        const { DatabaseSync: WritableDatabase } = loadSqlite()
        writer = new WritableDatabase(options.databasePath)
        // 让 SQLite 自己等一会儿，而不是立刻报忙（与下面的退避互补）。
        try { writer.exec('PRAGMA busy_timeout = 800') } catch { /* 老连接不支持就算了 */ }
        const before = authCookieSample(writer)
        const pruned = pruneStaleAuthCookies(writer, AUTH_COOKIE_KEEP)
        const after = authCookieSample(writer)
        result.cleanup = { enabled: true, performed: true, removed: pruned.removed, kept: pruned.kept,
          beforeAuthCount: before.authCount, afterAuthCount: after.authCount, attempts: attempt }
        result.sample = { ...after, checkedAt }
        result.status = after.status
        note(`auth-cookie: pruned ${String(pruned.removed)} stale auth cookie(s); kept ${String(pruned.kept)} (attempt ${String(attempt)})`)
        lastError = null
        if (writer) { try { writer.close() } catch { /* 关闭失败不影响重启本身 */ } writer = null }
        break
      } catch (error) {
        lastError = error
        // 2026-11-10 审查 R04：Node 的原生 SQLite 抛 ERR_SQLITE_ERROR + errcode 5/6
        //（message 为 database is locked），旧正则只看 code/message 会漏判。
        const code = String(error.code ?? error.name ?? '')
        const errcode = Number(error.errcode)
        const busy = errcode === 5 || errcode === 6
          || /SQLITE_BUSY|SQLITE_LOCKED|EBUSY|database (?:table )?is locked/iu.test(code + ' ' + String(error.message ?? ''))
        // 先把连接关掉再睡，别攥着句柄退避。
        if (writer) { try { writer.close() } catch { /* 关闭失败不影响重启本身 */ } writer = null }
        if (attempt < 4 && busy) {
          note(`auth-cookie: prune busy (${code}${Number.isFinite(errcode) ? '/' + String(errcode) : ''}); retrying in ${String(PRUNE_RETRY_MS)}ms`)
          await sleep(PRUNE_RETRY_MS)
          continue
        }
        break
      }
    }
    if (lastError) {
      result.cleanup = { ...result.cleanup, performed: false, errorCode: String(lastError.code ?? lastError.name) }
      note(`auth-cookie: prune failed (${result.cleanup.errorCode}); restart continues`)
    }
  }
  writeAuthCookieResult(options, result, note)
  return result
}

function writeAuthCookieResult(options, result, note) {
  try {
    fs.mkdirSync(path.dirname(options.statePath), { recursive: true })
    const temporary = options.statePath + '.tmp-' + String(process.pid)
    fs.writeFileSync(temporary, JSON.stringify(result), 'utf8'); fs.renameSync(temporary, options.statePath)
  } catch (error) { note(`auth-cookie: record write failed (${error.code ?? error.name}); restart continues`) }
}

/** Stop and join optional database work before relaunch, including a stuck backup. */
async function checkAuthCookiesInWindow(options, note = () => {}, { Worker: WorkerClass = require('node:worker_threads').Worker, timeoutMs = 8000 } = {}) {
  let failure = 'check-worker-failed'
  let errorCode = null
  const result = await new Promise((resolve, reject) => {
    let worker
    try { worker = new WorkerClass(__filename, {workerData:{authCookieCheck:options},execArgv:[]}) }
    catch (error) { errorCode = String(error.code ?? error.name); resolve(null); return }
    let sample = null
    const deadline = setTimeout(() => {
      failure = 'check-timeout'
      errorCode = 'TIMEOUT'
      // Resolving a race alone would leave the database open while DSH starts.
      // The exit handler resolves only after the worker has actually stopped.
      worker.terminate().catch(reject)
    }, timeoutMs)
    worker.on('message', message => {
      if (message.note) note(message.note)
      if (message.result) sample = message.result
    })
    worker.on('error', error => { errorCode = String(error.code ?? error.name) })
    worker.once('exit', code => {
      clearTimeout(deadline)
      resolve(failure !== 'check-timeout' && code === 0 && sample ? sample : null)
    })
  })
  if (result) return result
  let previous = null
  try { previous = JSON.parse(fs.readFileSync(options.statePath, 'utf8')) }
  catch (error) { if (error.code !== 'ENOENT') note(`auth-cookie: previous record unreadable (${error.code ?? error.name})`) }
  const unavailable = {schema:1,checkedAt:new Date().toISOString(),status:'unavailable',reason:failure,errorCode,
    limitBytes:16384,sample:previous?.sample ?? null,backup:{enabled:options.backup === true,performed:false},
    cleanup:{enabled:false,performed:false,removed:0}}
  note(`auth-cookie: ${failure} (${errorCode ?? 'worker-exited'}); worker stopped, restart continues`)
  writeAuthCookieResult(options, unavailable, note)
  return unavailable
}

/**
 * 交接并重启。
 * @param {object} handoff - 交接描述。
 * @param {(line: string) => void} note - 诊断写入。
 * @returns {Promise<void>} 完成（无论成功或已记录失败）。
 */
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

async function performRestart(handoff, note) {
  const lock = handoff.restartLock
  try {
  if (lock) {
    try {
      const record = JSON.parse(fs.readFileSync(lock.path, 'utf8'))
      if (record.token !== lock.token) { note('refusing: restart lock ownership changed; no process stopped'); return }
      // The helper owns the lock before the old host can exit.
      const temporary = lock.path + '.' + process.pid + '.tmp'
      fs.writeFileSync(temporary, JSON.stringify({...record,pid:process.pid}), 'utf8')
      fs.renameSync(temporary, lock.path)
    } catch (error) { note(`refusing: restart lock transfer failed (${error.code ?? error.name}); no process stopped`); return }
  }
  return await performRestartCore(handoff, note)
  }
  finally {
    if (lock) {
      try {
        const record = JSON.parse(fs.readFileSync(lock.path, 'utf8'))
        if (record.token === lock.token) fs.unlinkSync(lock.path)
      } catch (error) { if (error.code !== 'ENOENT') note(`restart lock release failed (${error.code ?? error.name})`) }
    }
  }
}

function pickCookieDatabasePath(root, platform = process.platform, exists = fs.existsSync) {
  const joinPath = platform === 'win32' ? path.win32.join : path.posix.join
  if (platform === 'win32') return joinPath(root, 'Network', 'Cookies')
  const candidates = [joinPath(root, 'Network', 'Cookies'), joinPath(root, 'Cookies')]
  for (const candidate of candidates) {
    try { if (exists(candidate) === true) return candidate } catch { /* 探测失败就当不存在 */ }
  }
  return candidates[candidates.length - 1]
}

async function performRestartCore(handoff, note) {
  const mainPid = Number(handoff.mainPid)
  const exe = String(handoff.exeFromEnv === true ? process.env.DSH_DESKTOP_RESTART_EXE ?? '' : handoff.exe ?? '')
  const hostPid = Number(handoff.hostPid)
  const port = Number(handoff.port)
  const delayMs = Number(handoff.delayMs) > 0 ? Number(handoff.delayMs) : DEFAULT_DELAY_MS
  const attempts = Number(handoff.relaunchAttempts) > 0 ? Number(handoff.relaunchAttempts) : DEFAULT_RELAUNCH_ATTEMPTS
  const verifyMs = Number(handoff.relaunchVerifyMs) > 0 ? Number(handoff.relaunchVerifyMs) : DEFAULT_RELAUNCH_VERIFY_MS
  // 三个等待上限同样可以被交接描述覆盖：冒烟测试要靠它把「端口迟迟不放」那条
  // 兜底路径在几百毫秒内跑完，而不是真的等满 30 秒。缺省仍是正式的那三个值。
  const mainExitTimeoutMs = Number(handoff.mainExitTimeoutMs) > 0 ? Number(handoff.mainExitTimeoutMs) : MAIN_EXIT_TIMEOUT_MS
  const portFreeTimeoutMs = Number(handoff.portFreeTimeoutMs) > 0 ? Number(handoff.portFreeTimeoutMs) : PORT_FREE_TIMEOUT_MS
  const portRelistenTimeoutMs = Number(handoff.portRelistenTimeoutMs) > 0 ? Number(handoff.portRelistenTimeoutMs) : PORT_RELISTEN_TIMEOUT_MS
  const alertOnFailure = handoff.alertOnFailure !== false

  /** 进程是否还活着（信号 0 只做存在性检查）。 */
  const alive = (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
/**
 * 信号 0 的三态存在性检查。2026-11-15（发版前审查 A2）：只有 ESRCH 能确认
 * 「不存在」；权限错误（EPERM/EACCES）或未知错误一律 unknown —— 把它们折成
 * 不存在，会让杀前核验把活着的 PID 误判成已退出、一路走向拉起。
 */
const probePidState = (pid) => {
try {
process.kill(pid, 0)
return 'present'
} catch (error) {
return String(error?.code ?? '') === 'ESRCH' ? 'absent' : 'unknown'
}
}


  /**
   * 端口上是否有人监听。
   * @param {number} p - 端口。
   * @returns {Promise<boolean>} 有人应答时为 true。
   */
  const listening = (p) => new Promise((resolve) => {
    let settled = false
    const probe = net.connect({ host: '127.0.0.1', port: p })
    const finish = (value) => {
      if (settled) return
      settled = true
      probe.destroy()
      resolve(value)
    }
    probe.on('connect', () => finish(true))
    probe.on('error', () => finish(false))
    probe.setTimeout(500, () => finish(false))
  })

  /**
   * 杀前最终核验 + 结束目标进程。2026-11-14 P2：进入 stop 后不再单独重查身份，
   * 这里是唯一一次基于新进程表的核验（PID/父 PID/路径/创建时间），结局四分类：
   *   killed          —— 核验通过且 taskkill 成功
   *   absent          —— 新表无此行且信号 0 确认 PID 不存在（已退出，跳过 kill）
   *   taskkill-failed —— 核验通过但 taskkill 失败（沿原 stop-failed 语义）
   *   refused         —— 身份不同 / 表不可读 / 行缺失但 PID 仍在（疑似复用，不得盲杀）
   * 空表按行缺失处理：PID 存活 → refused；PID 已死 → absent（信号 0 即是确认）。
   */
  const killVerified = (expected) => {
    // 关停前只需核实目标 PID 自身身份（PID/父 PID/路径/创建时间）；无关 profile 行缺字段不得连坐拒杀。
    const verification = verifyTargetProcessForShutdown(path.basename(exe), expected)
    if (verification.state === 'absent') {
      // 2026-11-15 A2：只有 ESRCH 才确认「已退出」；EPERM/EACCES/未知错误按
      // 无法核验拒绝，绝不把权限错误当成目标已消失。
      const pidState = probePidState(expected.pid)
      if (pidState === 'absent') return { outcome: 'absent' }
      return {
        outcome: 'refused',
        reason: pidState === 'present' ? 'row-missing-but-pid-alive' : 'pid-unverifiable',
        category: verification.category,
        incompleteRows: verification.incompleteRows,
        missingFields: verification.missingFields,
      }
    }
    if (verification.state !== 'same') {
      return {
        outcome: 'refused',
        reason: verification.state,
        category: verification.category,
        incompleteRows: verification.incompleteRows,
        missingFields: verification.missingFields,
        conflictedFields: verification.conflictedFields,
        retries: verification.retries,
        firstCategory: verification.firstCategory,
      }
    }
    if (verification.retries > 0) {
      note(`process identity check for pid ${String(expected.pid)} recovered on retry (first=${verification.firstCategory})`)
    }
    if (verification.incompleteRows > 0) {
      const fields = verification.missingFields.length > 0 ? verification.missingFields.join(',') : 'unknown'
      note(`process identity verified for pid ${String(expected.pid)} (ignored ${String(verification.incompleteRows)} incomplete unrelated row(s); missing=${fields})`)
    }
    try {
      if (WINDOWS) {
        // 2026-11-03 独立审查：此前没有 timeout，taskkill 挂住会让 helper 一直
        // 活着、操作记录停在 pending、宿主永远 busy（子场景 (e)）。与同文件其他
        // execFileSync 对齐，给一个硬上限。
        execFileSync('taskkill', ['/PID', String(expected.pid), '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: PROCESS_QUERY_TIMEOUT_MS,
        })
      } else {
        // POSIX：身份已按 PID/父 PID/路径/创建时间全量核验；发 SIGKILL（主进程）。
        // process.kill 同步返回、不会挂住，无需额外超时。
        process.kill(expected.pid, 'SIGKILL')
      }
      return { outcome: 'killed' }
    } catch (error) {
      return { outcome: 'taskkill-failed', error: String(error.code ?? error.name ?? 'taskkill-error') }
    }
  }

  /**
   * 当前所有「在回环地址上 LISTEN 的端口」及其归属进程；查表失败时回 null。
   * Windows 用 `netstat -ano`；POSIX 用 `lsof -nP -iTCP -sTCP:LISTEN`。
   * @returns {{ port: number, pid: number }[] | null} 条目，或 null 表示问不出来。
   */
  const listListening = () => {
    try {
      if (WINDOWS) {
        const out = execFileSync('netstat', ['-ano'], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: PROCESS_QUERY_TIMEOUT_MS,
        })
        return parseNetstatListeners(out)
      }
      const lsof = DARWIN ? '/usr/sbin/lsof' : 'lsof'
      const out = execFileSync(lsof, ['-nP', '-iTCP', '-sTCP:LISTEN'], {
        encoding: 'utf8',
        timeout: PROCESS_QUERY_TIMEOUT_MS,
      })
      return parseLsofListeners(out)
    } catch {
      return null
    }
  }

  note(`helper started: helper=${process.pid} host=${hostPid} main=${mainPid} port=${port} exe=${path.basename(exe)}`)

  // ── 操作记录（DR-OPT-02 第 1 项）────────────────────────────────────
  // 宿主在 202 之后靠这份文件知道「核验/关闭/拉起/就绪」走到哪、成没成。
  // 只写阶段、结果、原因码与耗时：不写命令行、不写凭据、不写私有路径。
  const opPath = typeof handoff.opPath === 'string' ? handoff.opPath : ''
  const ackPath = typeof handoff.ackPath === 'string' ? handoff.ackPath : ''
  const logPath = typeof handoff.logPath === 'string' ? handoff.logPath : ''
  const expectedId = typeof handoff.restartId === 'string' && handoff.restartId !== '' ? handoff.restartId : undefined
  const expectedProfileId = typeof handoff.profileId === 'string' && handoff.profileId !== '' ? handoff.profileId : undefined
  // 兼容旧宿主（2026-10-22 真机发现）：升级到带操作记录的版本时，**正在跑的旧宿主**
  // 不知道 opPath，交接里没有这个字段。上一版把「没有路径」当成「写失败」然后拒绝
  // 执行 —— 结果是升级后第一次重启永远失败（应用没重启，新宿主也就上不来），
  // 形成死锁。正确语义：
  //   opPath 为空   → 旧宿主，记录能力不存在：不要求持久化，只记一条日志；
  //   opPath 有值但写失败 → 新宿主，必须在动进程前停下（保持原样）。
  let legacyNoOpState = opPath === ''
  const notices = createNoticeStore({ dir: path.dirname(opPath || handoff.logPath || '.'), profileId: String(handoff.profileId ?? 'legacy') })
  // 2026-11-29 通读自查：交接描述里带着 Cookie 库路径、状态目录、锁路径等本机路径（含用户名），
  // 而 helper 只在**启动时读它一次**，之后全靠上面这些局部变量。读完后这份文件就没有消费者了，
  // 却要在磁盘上躺满 STATE_KEEP 组（20 份）。这里把它脱敏成「只有非敏感字段」的回执，
  // 排查时仍能看到 pnpm 那次交接的 pid / 端口 / 时刻，但不再含任何私有路径。
  // 先把 authCookie 抄出来 —— 下面第 5 步还要用它，之后才轮到脱敏。
  const authCookieOptions = handoff.authCookie && typeof handoff.authCookie === 'object' ? { ...handoff.authCookie } : null
  try { redactHandoffFile(handoff, note) } catch { /* 脱敏失败不影响重启本身；文件原样留着 */ }
  const readOpWithRaw = () => {
    try {
      const raw = fs.readFileSync(opPath, 'utf8')
      const checked = parseOpRecordRaw(raw, {
        expectedId,
        expectedProfileId,
        allowMissingId: expectedId === undefined,
        allowMissingProfile: true,
      })
      if (!checked.ok) {
        note(`operation record invalid (${checked.reason}); original record preserved`)
        return { ok: false, raw: null, op: null }
      }
      return { ok: true, raw, op: checked.op }
    } catch (error) {
      if (error.code === 'ENOENT') return { ok: true, raw: null, op: {} }
      note(`operation record read failed: ${error.code ?? error.name}; original record preserved`)
      return { ok: false, raw: null, op: null }
    }
  }
  const mergeOpWithGuard = (previous, patch) => mergeOpUpdate(previous, patch, {
    defaultId: expectedId ?? String(previous?.id ?? ''),
    pid: process.pid,
  })
  const writeOp = (patch) => {
    if (opPath === '') {
      if (legacyNoOpState) {
        legacyNoOpState = false
        note('legacy handoff: no operation-state path was provided by the host; continuing without state records')
      }
      return true
    }
    const temporary = `${opPath}.${String(process.pid)}.tmp`
    try {
      const first = readOpWithRaw()
      if (!first.ok) return false
      const firstMerged = mergeOpWithGuard(first.op, patch)
      if (firstMerged.conflict) {
        note(`operation record write skipped: ${firstMerged.reason}`)
        return false
      }
      let merged = firstMerged.next
      fs.writeFileSync(temporary, JSON.stringify(merged), 'utf8')
      const second = readOpWithRaw()
      if (!second.ok) {
        try { fs.unlinkSync(temporary) } catch { }
        return false
      }
      if (second.raw !== first.raw) {
        const remerged = mergeOpWithGuard(second.op, patch)
        if (remerged.conflict) {
          try { fs.unlinkSync(temporary) } catch { }
          note(`operation record concurrent conflict: ${remerged.reason}`)
          return false
        }
        merged = remerged.next
        fs.writeFileSync(temporary, JSON.stringify(merged), 'utf8')
        const third = readOpWithRaw()
        if (!third.ok || third.raw !== second.raw) {
          try { fs.unlinkSync(temporary) } catch { }
          note('operation record concurrent write aborted after retry; original record preserved')
          return false
        }
      }
      fs.renameSync(temporary, opPath)
      if (alertOnFailure && ['failed','unknown'].includes(patch.result)) {
        const error=notices.ensure(merged)
        if (error) note('notification persistence failed: '+error.code)
      }
      return true
    } catch (error) {
      try { fs.unlinkSync(temporary) } catch { }
      note(`operation record write failed: ${error.code ?? error.name}`)
      return false
    }
  }
  /** 记一个阶段的耗时（毫秒）并落盘。 */
  const markStage = (name, sinceMs) => {
    if (!writeOp({ stages: { [name]: Math.max(0, Date.now() - sinceMs) } })) note(`stage ${name}: timing could not be persisted`)
  }
  /** 以明确原因失败：界面据此显示可读原因，而不是停在「已排程」。 */
  const fail = (reason, phase = 'failed') => {
    const saved = writeOp({ phase, result: 'failed', reason })
    if (!saved) note(`result could not be persisted: failed/${reason}`)
    return saved
  }

  if (!Number.isInteger(mainPid) || mainPid <= 1) {
    note('refusing: the handoff carries no usable main process id')
    fail('bad-handoff')
    return
  }
  if (exe === '') {
    note('refusing: the handoff carries no application executable')
    fail('bad-handoff')
    return
  }
  if (!writeOp({
    ...(expectedId !== undefined ? { id: expectedId } : {}),
    ...(expectedProfileId !== undefined ? { profileId: expectedProfileId } : {}),
    phase: 'verify',
    result: 'pending',
    reason: null,
    pid: process.pid,
    helperVerified: false,
  })) {
    note('refusing: operation state could not be persisted; no process was stopped')
    return
  }
  const verifyStartedAt = Date.now()

  // 1. 先让浏览器拿到「已排程重启」的响应。
  await sleep(delayMs)

  // 1b. 只在 WMI 能证明 main -> host -> helper 的 PID、路径、父子关系和创建时间时继续。
  //     进程表读不全时不按 PID、映像名或同路径猜实例。
  const processes = queryApplicationProcesses(path.basename(exe))
  const tree = hostTreeOf(processes, mainPid, exe)
  const helperEntry = processOf(processes, process.pid)
  if (tree === null || tree.host.pid !== hostPid || helperEntry === null
    || helperEntry.parentPid !== hostPid || normalizePath(helperEntry.path) !== normalizePath(exe)
    || processStartMs(helperEntry) < processStartMs(tree.host)) {
    note('refusing: process ancestry, executable path, or creation time could not prove this handoff belongs to the target instance')
    fail('identity-unproven')
    return
  }
  if (!writeOp({
    pid: process.pid,
    helperIdentity: {
      pid: helperEntry.pid,
      parentPid: helperEntry.parentPid,
      path: helperEntry.path,
      createdAt: helperEntry.createdAt,
    },
    helperVerified: true,
    phase: 'verify',
    result: 'pending',
  })) {
    note('refusing: verified helper identity could not be persisted; no process was stopped')
    return
  }
  markStage('verify', verifyStartedAt)
  const { main: mainEntry, host: hostEntry } = tree
  const relaunchArgs = relaunchArgsFrom(mainEntry.commandLine, exe)
  if (relaunchArgs === null) {
    // 原命令行读不出来 = 无法证明重启后仍是同一个启动形态（--user-data-dir 之类的
    // 参数可能丢）。这时**不结束旧实例**，明确告诉用户「没有执行」及原因。
    note('refusing: launch arguments could not be recovered; not stopping the instance')
    if (!writeOp({ argsPreserved: false })) note('argument preservation result could not be persisted')
    fail('args-uncertain')
    return
  }
  if (!writeOp({ argsPreserved: relaunchArgs !== null })) {
    note('refusing: launch argument status could not be persisted; no process was stopped')
    return
  }
  note(relaunchArgs === null
    ? 'launch arguments unavailable; relaunching with no arguments (explicitly allowed)'
    : `preserving ${String(relaunchArgs.length)} launch argument(s); values redacted`)

  // 2. 结束 main（不带 /T），让 host 自己优雅关闭。2026-11-14 P2：进入 stop 后
  // 不再单独重查身份（原中间查询与 verify 快照之间隔着参数落盘等簿记，常态毫秒级、
  // 无硬上限），最终核验统一收敛到 killVerified 的一次新进程表查询——杀前仍按
  // PID/父 PID/路径/创建时间全量核验；2026-11-15 A2 收紧：空表/缺行里只有信号 0
  // 返回 ESRCH 才算「已退出」，其余（含 PID 复用、权限错误）一律拒绝。verify
  // 快照本身从不构成杀进程授权。
  if (!writeOp({ phase: 'stop' })) {
    note('refusing: stop phase could not be persisted; no process was stopped')
    return
  }
  const stopStartedAt = Date.now()
  let killedAt = null
  // 意图 note 先于结束进程发起（发版前审查：这句不能再当杀后时间戳）。
  note(WINDOWS
    ? `ending verified Electron main ${mainPid} without /T, so its host can close gracefully`
    : `ending verified Electron main ${mainPid} with SIGKILL only (not its process group), so its host can close gracefully`)
  const killOutcome = killVerified(mainEntry)
  // 2026-11-30：「页面关闭 → 页面打开」这段才是用户嘴里的「重启时间」。它的起点就是
  // 主进程被杀、窗口消失的那一刻，所以在这里打点（taskkill 返回后几十毫秒内窗口即消失）。
  if (killOutcome.outcome === 'killed' || killOutcome.outcome === 'absent') killedAt = Date.now()
  if (killOutcome.outcome === 'killed') {
    note(WINDOWS ? `taskkill /PID ${mainPid} /F ok` : `SIGKILL -> pid ${mainPid} ok`)
  } else if (killOutcome.outcome === 'absent') {
    note(`verified main ${mainPid} is already gone; skipping the kill`)
  } else if (killOutcome.outcome === 'taskkill-failed') {
    note(`verified main ${mainPid} could not be ended (${killOutcome.error})`)
  } else {
    const hasConflicts = Array.isArray(killOutcome.conflictedFields) && killOutcome.conflictedFields.length > 0
    const diagParts = [killOutcome.category ?? killOutcome.reason]
    if (!hasConflicts && Array.isArray(killOutcome.missingFields) && killOutcome.missingFields.length > 0) diagParts.push(`missing=${killOutcome.missingFields.join(',')}`)
    if (!hasConflicts && killOutcome.incompleteRows > 0) diagParts.push(`incompleteRows=${killOutcome.incompleteRows}`)
    if (killOutcome.retries > 0 && killOutcome.firstCategory) diagParts.push(`retriedFrom=${killOutcome.firstCategory}`)
    const extraParts = []
    if (hasConflicts) {
      extraParts.push(`conflicted=${killOutcome.conflictedFields.join(',')}`)
      if (Array.isArray(killOutcome.missingFields) && killOutcome.missingFields.length > 0) extraParts.push(`missing=${killOutcome.missingFields.join(',')}`)
      if (killOutcome.incompleteRows > 0) extraParts.push(`incompleteRows=${killOutcome.incompleteRows}`)
    }
    const extraDetail = extraParts.length > 0 ? ` [${extraParts.join('; ')}]` : ''
    note(`refusing: main process identity is ${killOutcome.reason} (${diagParts.join('; ')})${extraDetail}; no process was killed`)
    fail('identity-changed')
    return
  }

  // 3. 等主进程消失。2026-11-15 A2：只认 ESRCH 确认的退出；探测出错（unknown）
  // 继续等到超时，不得把权限错误当成已消失。结论快照只探一次（发版前审查 2 号：
  // 重复探活会让日志与终态不一致）。
  const goneBy = Date.now() + mainExitTimeoutMs
  let mainExitState = probePidState(mainPid)
  while (Date.now() < goneBy && mainExitState !== 'absent') {
    await sleep(200)
    mainExitState = probePidState(mainPid)
  }
  note(mainExitState === 'absent' ? 'main process exited' : `main process did not confirm exit within ${mainExitTimeoutMs}ms (probe: ${mainExitState})`)
  if (mainExitState !== 'absent') {
    note('restart aborted: verified main process did not exit')
    fail('stop-failed')
    return
  }
  markStage('stop', stopStartedAt)

  // 4. 等端口释放；迟迟不放就兜底清理残留进程。
  if (!writeOp({ phase: 'port-wait' })) {
    // The main process is already down: a bookkeeping failure must not
    // strand the user with a closed app and no relaunch attempt.
    note('port-wait phase could not be persisted; restart continues')
  }
  const portWaitStartedAt = Date.now()
  if (Number.isInteger(port) && port > 0) {
    const freeBy = Date.now() + portFreeTimeoutMs
    while (Date.now() < freeBy && await listening(port)) await sleep(300)
    if (await listening(port)) {
      note(`port ${port} is still held; checking only descendants of verified host ${hostEntry.pid}`)
      const descendants = leftoverPids(processes, hostEntry.pid, exe, [process.pid])
      for (const pid of descendants) {
        const expectedProcess = processOf(processes, pid)
        if (expectedProcess === null) continue
        note(`ending verified host descendant ${pid}`)
        const descendantKill = killVerified(expectedProcess)
        if (descendantKill.outcome === 'refused') note(`skipped pid ${pid}: current process identity no longer matches the snapshot`)
        else if (descendantKill.outcome === 'taskkill-failed') note(`skipped pid ${pid}: ${WINDOWS ? 'taskkill' : 'SIGKILL'} failed (${descendantKill.error})`)
      }
      await sleep(1500)
      if (await listening(port)) {
        const held = listListening()
        const owners = held === null ? null : held.filter((entry) => entry.port === port)
        const hostStillVerified = verifyTargetProcessForShutdown(path.basename(exe), hostEntry, { retryOnUnknown: false }).state === 'same'
        if (owners !== null && owners.length > 0 && owners.every((entry) => entry.pid === hostPid)
          && hostStillVerified && alive(hostPid)) {
          note(`verified host ${hostPid} still owns port ${port}; ending as a last resort — session logs may be incomplete`)
          const hostKill = killVerified(hostEntry)
          if (hostKill.outcome === 'refused') {
            note(`restart aborted: host ${hostPid} identity changed before the last-resort kill`)
            // F5 返修：兜底结束失败也必须落终态，不能让记录停在 port-wait/pending。
            fail('host-kill-failed')
            return
          }
          if (hostKill.outcome === 'taskkill-failed') {
            note(`restart aborted: host ${hostPid} ${WINDOWS ? 'taskkill' : 'SIGKILL'} failed (${hostKill.error}) before the last-resort kill`)
            // F5 返修：兜底结束失败也必须落终态，不能让记录停在 port-wait/pending。
            fail('host-kill-failed')
            return
          }
          note(WINDOWS ? `taskkill /PID ${hostPid} /F ok` : `SIGKILL -> pid ${hostPid} ok`)
          await sleep(1500)
          if (await listening(port)) {
            note(`restart aborted: port ${port} remains occupied after the verified host exited`)
            fail('port-held')
            return
          }
        } else {
          note(`restart aborted: port ${port} remains occupied, but ownership by this instance could not be proved`)
          fail('port-foreign')
          return
        }
      } else {
        note(`port ${port} released by verified instance descendants`)
      }
    } else {
      note(`port ${port} released`)
    }
  }

  markStage('portWait', portWaitStartedAt)

  // 5. 给文件系统和端口一点收尾时间，然后拉起新实例。
  // 2026-11-30：800ms → 400ms。端口在上面已经确认释放，这 400ms 只是给文件系统一点余量；
  // 实测这段纯等待对成功率没有贡献，纯属延迟。
  await sleep(400)
  // 2026-11-30：Cookie 体检从「拉起之前」挪到「拉起之后」（见下面的调用点）。
  // 它只写一条诊断记录，却原来卡在拉起前 —— 真机量到约 1.5 秒，纯属挡路。
  const runAuthCookieCheck = async () => {
    const options = authCookieOptions
    const userDataAt = relaunchArgs.findIndex(arg => arg === '--user-data-dir' || arg.startsWith('--user-data-dir='))
    if (userDataAt !== -1) {
      const arg = relaunchArgs[userDataAt]
      const userData = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : relaunchArgs[userDataAt + 1]
      // Relative or absent custom roots are not a safe database target.
      options.databasePath = typeof userData === 'string' && path.isAbsolute(userData) ? pickCookieDatabasePath(userData, process.platform, fs.existsSync) : null
    }
    const remaining = queryApplicationProcesses(path.basename(exe))
    // main has already exited. Its absence cannot prove that its old host/GPU/
    // network children exited: use the identities captured BEFORE stopping it.
    const oldInstance = [mainEntry, ...tree.descendants].filter(entry => entry.pid !== process.pid)
    // 2026-11-10 审查 R12：空表等于「查不了」，不是「没有别人」。helper 自己就是
    // DeepSeek Harness.exe，可读的表至少有一行 —— 空表说明这次查询没成功。
    options.blocked = remaining === null || remaining.length === 0 || oldInstance.some(expected => {
      const identity = processIdentityState(remaining, expected)
      return identity === 'same' || identity === 'unknown'
    }) || remaining.some(entry => entry.pid !== process.pid
      && oldInstance.some(parent => entry.parentPid === parent.pid
        && processStartMs(entry) >= processStartMs(parent)))
    try { await checkAuthCookiesInWindow(options, note) }
    catch (error) {
      const reason = String(error.code ?? error.name ?? 'unknown-error')
      note(`auth-cookie: check aborted (${reason}); worker may still hold the database; restart continues`)
      try {
        let previousSample = null
        try { previousSample = JSON.parse(fs.readFileSync(options.statePath, 'utf8'))?.sample ?? null } catch { }
        writeAuthCookieResult(options, { schema: 1, checkedAt: new Date().toISOString(), status: 'unavailable', reason: 'check-aborted', errorCode: reason, limitBytes: 16384, sample: previousSample, backup: { enabled: options.backup === true, performed: false }, cleanup: { enabled: false, performed: false, removed: 0 } }, note)
      } catch { /* bookkeeping only; the relaunch must not depend on it */ }
    }
  }
  // 2026-11-27 定时关闭：只结束进程，不拉起。
  //
  // **不写重启标记**（那是宿主侧的事，这里本来也不写）——但更要紧的是：
  // 这条路径结束后，明天用户手动打开应用时，绝不能被认为是「重启后的新实例」
  // 而去找一个不存在的回执。所以结果码用 stopped-by-schedule，与 ready 区分。
  if (handoff.stopOnly === true) {
    // portWait 已在上面 markStage 过，这里不重复标记。
    // **不写 ready 阶段**：关闭没有「新实例就绪」这回事，写了会误导。
    if (!writeOp({ phase: 'done', result: 'ok', reason: 'stopped-by-schedule', readyPort: null })) {
      note('result could not be persisted: ok; scheduled shutdown')
    }
    note('scheduled shutdown: the app was closed and will not be relaunched')
    return
  }

  if (!writeOp({ phase: 'launch' })) {
    note('launch phase could not be persisted; restart continues without a launch record')
  }
  const launchPhaseStartedAt = Date.now()

  const launchNotes = []
  const env = launchEnvFrom(process.env, launchNotes)
  for (const line of launchNotes) note(line)
  if (typeof handoff.restartId === 'string' && handoff.restartId !== '') {
    env.DSH_DESKTOP_RESTART_ID = handoff.restartId
  }

  /**
   * 盯「窗口什么时候出现」，并把「窗口关闭 → 出现」写进 op。
   *
   * 起点是 killedAt（taskkill 成功、窗口消失那一刻）；这里只等新实例的
   * MainWindowHandle 变非零。整个过程只起一个 powershell（见 waitForWindowShown），
   * 不阻塞重启主流程；等不到就什么都不写，绝不编一个数。
   * @param {number} pid - 新实例 pid。
   * @returns {Promise<void>}
   */
  // 2026-12-17：窗口出现的时刻留在内存里（带 pid），供回执等待循环提前结案用。
  // 只作运行期共享，不写盘、不参与其它判断。
  let windowShown = null
  const watchWindowShown = async (pid) => {
    try {
      const target = Number(pid)
      if (!Number.isInteger(target) || target <= 1) return
      const state = await waitForWindowShown(target)
      if (state === null) {
        note('window handle could not be observed; the close→shown span stays unrecorded')
        // 留一条痕迹：这次没量到窗口，而不是「量到了 0 秒」。界面看到它就不显示任何数字。
        writeOp({ windowMs: null, windowProbe: 'timeout' })
        return
      }
      const shownAt = state.startedAt + state.elapsedMs
      const windowMs = killedAt === null ? null : Math.max(0, shownAt - killedAt)
      windowShown = { pid: target, shownAt }
      note(`window shown after ${windowMs === null ? 'unknown' : String(windowMs)}ms from the close (probe cost ${String(Date.now() - shownAt)}ms)`)
      if (windowMs !== null && !writeOp({ windowMs, windowAt: new Date(shownAt).toISOString() })) {
        note('window timing could not be persisted; restart continues')
      }
    } catch (error) {
      note(`window probe failed (${String(error?.code ?? error?.name ?? 'unknown-error')}); restart continues`)
    }
  }

  let authCookieCheckStarted = false
  let childPid = null
  let childStartAt = null
  // 2026-11-14 P7：就绪等待（主等待 + 宽限 + 末尾回执复查）的起始时刻；拉起失败时保持 null。
  let readyWaitStartedAt = null
  // 2026-11-07 事故改进：新实例的输出此前是 stdio:'ignore' —— 后端若在启动后
  // 退出，一句话都不留（crash-*.log 只捕 Electron 侧异常），根因无从查起
  // （真机 11-07：宿主就绪 3 秒后退出，为何退出永远成谜，随后系统重启清了现场）。
  // 把 stdout/stderr 追加重定向进本 helper 的诊断日志；日志路径不可用时保持
  // ignore，绝不因此影响重启本身。
  // 2026-11-10 审查 R03：新实例的 stdout/stderr 里有 token、路径等私密串，
  // 默认不捕获（stdio: 'ignore'）。只有交接里显式要求捕获时才追进诊断日志，
  // 这条通道按「会落私密内容」对待，文档里单独说明。
  let relaunchStdio = 'ignore'
  if (logPath !== '' && handoff.captureChildOutput === true) {
    try {
      const fd = fs.openSync(logPath, 'a')
      // 句柄必须保持打开：stdio 数组里的数字是「当前进程的 fd」，spawn 时 libuv
      // 按它找底层句柄交给子进程——先关再传，Windows 上每次 spawn 都同步抛
      // EBADF（2026-11-08 两次真机重启全挂在这里：旧实例已关、新实例从未创建）。
      // helper 退出时系统自动回收，三次尝试共用同一个句柄。
      relaunchStdio = ['ignore', fd, fd]
      note('relaunch stdout/stderr is captured into this diagnostic log (explicitly enabled)')
    } catch { relaunchStdio = 'ignore' }
  }
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (attempt > 1) {
      note(`relaunch attempt ${attempt}/${attempts} in ${RELAUNCH_RETRY_GAP_MS}ms`)
      await sleep(RELAUNCH_RETRY_GAP_MS)
    }
    let spawned = null
    const launchStartedAt = Date.now()
    try {
      const child = spawn(exe, relaunchArgs ?? [], {
        detached: true,
        stdio: relaunchStdio,
        windowsHide: false,
        cwd: path.dirname(exe),
        env,
      })
      child.on('error', (error) => note(`relaunch failed: ${String((error && error.code) || error?.name || 'unknown-error')}`))
      spawned = child.pid
      child.unref()
      note(`relaunched "${path.basename(exe)}" as pid ${String(spawned)}${attempt > 1 ? ` (attempt ${attempt})` : ''}`)
      // 2026-11-30：从**拉起那一刻**就开始盯窗口（并行，不阻塞下面的存活观察与就绪等待）。
      // 追的是「窗口关闭 → 窗口重新出现」这一段，也就是用户嘴里的「重启时间」。
      void watchWindowShown(spawned).catch((error) => note(`window probe failed (${String(error?.code ?? error?.name ?? 'unknown-error')}); restart continues`))
      if (authCookieOptions) {
        if (!authCookieCheckStarted) {
          authCookieCheckStarted = true
          void runAuthCookieCheck().catch((error) => note(`auth-cookie: check crashed (${String(error?.code ?? error?.name ?? 'unknown')}); restart continues`))
        }
      }
    } catch (error) {
      note(`relaunch threw: ${error.code ?? error.name ?? "unknown-error"}; details redacted`)
      // 2026-11-08 事故加固：spawn 同步抛错只有 stdio 句柄这一种来源（路径/环境
      // 问题走 ENOENT 一类）。还有后续尝试时退回 ignore——兑现本段自己的原则：
      // 「日志不可用时保持 ignore，绝不因此影响重启本身」。
      if (error.code === 'EBADF' && relaunchStdio !== 'ignore' && attempt < attempts) {
        relaunchStdio = 'ignore'
        note('relaunch stdio capture disabled after EBADF; remaining attempts fall back to ignore')
      }
      continue
    }

    // spawn 成功只表示「创建进程的请求发出去了」—— 与交接那一头是同一类问题，
    // 只不过这次在链路的末端。等几秒确认新实例真的还在：它若立刻退出（端口没真正
    // 释放、单实例锁还没放），用户只会看到页面永远不回来，而日志里却写着成功。
    await sleep(verifyMs)
    const spawnedState = Number.isInteger(spawned) ? probePidState(spawned) : 'absent'
    if (spawnedState === 'present' || spawnedState === 'unknown') {
      note(spawnedState === 'present'
        ? `relaunched process (pid ${String(spawned)}) is still alive after ${verifyMs}ms`
        : `relaunched process (pid ${String(spawned)}) liveness unprobeable after ${verifyMs}ms; continuing via receipt polling`)
      childPid = spawned
      childStartAt = launchStartedAt
      // 2026-11-14 P7：launch 覆盖到「存活观察通过」为止；等待回执的耗时记入 readyWait。
      markStage('launch', launchPhaseStartedAt)
      readyWaitStartedAt = Date.now()
      break
    }
    note(`the relaunched process (pid ${String(spawned)}) is already gone — attempt ${attempt} did not take`)
  }

  if (childPid === null) {
    note(`the restart did not take after ${attempts} attempt(s); the application is not running`)
    markStage('launch', launchPhaseStartedAt)
    fail('relaunch-failed')
    return
  }

  // A listener proves transport only. Require the nonce-bound host receipt and
  // this restart client's acknowledgement before reporting recovery.
  const listenBy = Date.now() + portRelistenTimeoutMs
  let readyPort = null
  let tableReadable = false
  let receiptReadError = null
  // 2026-11-03 issue #4：回执已齐全、只差「端口↔进程」对不上的情形。
  //
  // 成功判据原本三件套一起要：回执匹配 + 进程树匹配 + 监听端口匹配。真机上
  // 出现过宿主与客户端都写了回执（readyHostPid 活着、clientReadyAt 有值），
  // 但 netstat 里找不到对应监听项 —— 于是等到超时，落进 ready-unconfirmed，
  // 用户看到「结果未知」。重启其实已经完成，只是拿不到端口号。
  //
  // 端口是**佐证**，不是恢复本身：非线程绑定的回执（nonce 绑定 restartId +
  // profileId + readyHostPid + 时间序）已经足够证明「新宿主起来了、界面连上了」。
  // 记下这条齐全但缺端口的时间，超时后据此判成功，把 readyPort 留空。
  let receiptWithoutPort = null
  // DR-RESTART-PERF-20261122：先读回执文件，**回执齐全后才做进程树与端口核验**。
  //
  // 旧实现每轮先跑 netstat + CIM（真机单轮 1.5–3.5s），再读 op 文件；在宿主与客户端
  // 都还没写回执的二十多秒里，这些查询全部是无用功，还拉长了发现回执的间隔。
  // 现在先做一次轻量读文件：restartId / profile 对得上且双回执齐备，才进入下面那一轮
  // 完整核验（新进程树 + 端口）。核验失败（查不到表、进程树对不上）不当作成功，
  // 回到轻量等待；保留原有超时、宽限与最终复读语义。
  let lastReceiptFromAck = false
  const readEffectiveReceiptRecord = (trackReadError = false) => {
    lastReceiptFromAck = false
    if (opPath === '' && ackPath === '') return null
    let op = null
    let ack = null
    if (opPath !== '') {
      try {
        const res = parseOpRecordRaw(fs.readFileSync(opPath, 'utf8'), {
          expectedId,
          expectedProfileId,
          allowMissingId: expectedId === undefined,
          allowMissingProfile: true,
        })
        if (res.ok) {
          op = res.op
          if (trackReadError) receiptReadError = null
        } else if (trackReadError && receiptReadError !== res.reason) {
          note(`readiness receipt invalid (${res.reason})`)
          receiptReadError = res.reason
        }
      } catch (error) {
        if (trackReadError && ackPath === '') {
          const code = String(error.code ?? error.name)
          if (receiptReadError !== code) note(`readiness receipt unavailable (${code})`)
          receiptReadError = code
        }
      }
    }
    if (ackPath !== '') {
      const opStartMs = validIsoMs(op?.startedAt)
      try {
        const ackRes = parseAckRecord(fs.readFileSync(ackPath, 'utf8'), {
          expectedId,
          expectedProfileId,
          ...(Number.isFinite(opStartMs) ? { minHostReadyAtMs: opStartMs } : {}),
        })
        if (ackRes.ok) {
          ack = ackRes.ack
          lastReceiptFromAck = true
          if (trackReadError) receiptReadError = null
        } else if (trackReadError && receiptReadError !== ackRes.reason) {
          note(`readiness ack invalid (${ackRes.reason})`)
          receiptReadError = ackRes.reason
        }
      } catch (error) {
        if (trackReadError && error.code !== 'ENOENT') {
          const code = String(error.code ?? error.name)
          if (receiptReadError !== code) note(`readiness receipt unavailable (${code})`)
          receiptReadError = code
        }
      }
    }
    if (op !== null) return projectOpWithAck(op, ack)
    if (ack !== null) lastReceiptFromAck = true
    return ack
  }
  const readReceiptLite = () => {
    const receipt = readEffectiveReceiptRecord(false)
    if (receipt === null) return null
    if (receipt.id !== handoff.restartId || receipt.profileId !== handoff.profileId) return null
    if (!Number.isInteger(receipt.readyHostPid) || receipt.readyHostPid <= 0) return null
    const hostAt = Date.parse(receipt.hostReadyAt)
    const clientAt = Date.parse(receipt.clientReadyAt)
    if (!Number.isFinite(hostAt) || !Number.isFinite(clientAt)) return null
    if (hostAt < childStartAt || clientAt < hostAt) return null
    return receipt
  }
  /**
   * 只认「新宿主已就绪」的回执（2026-12-08）。
   *
   * 与 {@link readReceiptLite} 的差别：不要求 clientReadyAt —— 页面挂载慢（大会话
   * 恢复时尤其慢）不该拖住结论。仍需 nonce + profile 自证，且 hostReadyAt 不早于
   * 本次拉起的子进程启动时刻，避免把上一次重启的旧回执当成本次证据。
   * 2026-12-17：定义提前到回执等待循环之前，提前结案与超时兜底共用同一个判据。
   * @returns {Record<string, unknown> | null} 有效记录或 null。
   */
  const readHostReadyOnly = () => {
    const late = readEffectiveReceiptRecord(false)
    if (late === null) return null
    if (!Number.isInteger(late.readyHostPid) || late.readyHostPid <= 0) return null
    const lateHostReadyAt = Date.parse(late.hostReadyAt)
    if (late.id === handoff.restartId && late.profileId === handoff.profileId
      && Number.isFinite(lateHostReadyAt) && lateHostReadyAt >= childStartAt) return late
    return null
  }
  /**
   * 2026-12-17：提前结案。
   *
   * 宿主已就绪 + 新实例存活 + 窗口已出现，三样齐了就是「重启已完成」——原先这组
   * 判据只在等满回执窗口、走进超时兜底时才用上（真机 12-16 两次：窗口分别在启动后
   * 约 40/30 秒出现，却等到约 47/37 秒才结案）。界面回执还没到时先按 ready-host-only
   * 落盘；回执随后到达，由 ack 投影把它升为 ready-without-port 并清掉提示。
   * 判据与超时兜底里的同一条完全一致，这里只是不再拖到超时。
   */
  const concludeHostOnlyEarly = () => {
    if (readyWaitStartedAt !== null) markStage('readyWait', readyWaitStartedAt)
    if (!writeOp({ phase: 'ready' })) note('stage ready could not be persisted')
    const readyStartedAt = Date.now()
    const patch = {
      phase: 'done',
      result: 'ok',
      reason: 'ready-host-only',
      needsManualCheck: false,
      relaunchAlive: true,
      relaunchWindow: true,
      // 没有做过「带回前台」的探测，就不写 relaunchForeground、不说已尝试带回前台。
      summaryOverride: '新实例在运行，窗口已出现；界面回执尚未到达',
    }
    if (!writeOp(patch)) note('result could not be persisted: ok/ready-host-only; restart itself completed')
    markStage('ready', readyStartedAt)
    note('host is ready and the relaunch window is up — concluding success without the client receipt (early, without waiting for the full readiness window)')
  }
  const UNACKED_LIST_PROBE_DELAYS_MS = [400, 4000, 16000]
  let unackedListProbes = 0
  let nextUnackedListProbeAt = 0
  let receiptSeen = readReceiptLite()
  while (Date.now() < listenBy) {
    // 回执未齐：正常最多探一次 netstat 确认监听表可读（用于区分 ready-unverifiable）；
    // 若 netstat 持续失败，则按有限退避步长 [400, 4000, 16000]ms 最多重试至 4 次即停止轮询，
    // 避免 35s 等待期间高频派生数百次失败的 netstat，同时不在回执未齐前轮询 CIM。
    if (receiptSeen === null) {
      const nowMs = Date.now()
      if (!tableReadable && unackedListProbes <= UNACKED_LIST_PROBE_DELAYS_MS.length && nowMs >= nextUnackedListProbeAt) {
        if (listListening() !== null) {
          tableReadable = true
        } else {
          const retryDelay = UNACKED_LIST_PROBE_DELAYS_MS[unackedListProbes]
          nextUnackedListProbeAt = retryDelay !== undefined ? nowMs + retryDelay : Infinity
        }
        unackedListProbes += 1
      }
      // 2026-12-17：回执还没到，但宿主已就绪、窗口已出现、新实例还活着 → 立刻结案，
      // 不再等满回执窗口。放在首次端口表探测之后，保持「无回执时端口探测有界」的既有节奏。
      // 回执若已经齐了就不抢：让下面的正常路径去核对进程树与端口（能记端口就记）。
      if (windowShown !== null && windowShown.pid === childPid && probePidState(childPid) === 'present') {
        const hostReady = readHostReadyOnly()
        if (hostReady !== null && readReceiptLite() === null) {
          concludeHostOnlyEarly()
          return
        }
      }
      await sleep(200)
      receiptSeen = readReceiptLite()
      continue
    }
    // 客户端完整回执一旦到达，始终基于当前实时 listListening() 重新核对端口与进程树，绝不复用早期探测结果。
    const listeningTable = listListening()
    if (listeningTable !== null) {
      tableReadable = true
      const entries = listeningTable
      const freshProcesses = queryApplicationProcesses(path.basename(exe))
      const newTree = hostTreeOf(freshProcesses, childPid, exe, childStartAt - 2000)
      if (newTree !== null) {
        const servingPids = new Set([
          newTree.host.pid,
          ...descendantProcesses(freshProcesses, newTree.host.pid, exe).map((entry) => entry.pid),
        ])
        const candidates = entries.filter((entry) => servingPids.has(entry.pid) && entry.pid !== childPid)
        const receipt = readEffectiveReceiptRecord(true)
        const receiptMatches = receipt?.id === handoff.restartId
          && receipt.profileId === handoff.profileId && receipt.readyHostPid === newTree.host.pid
          && Date.parse(receipt.hostReadyAt) >= childStartAt
          && Date.parse(receipt.hostReadyAt) >= processStartMs(newTree.host)
          && Date.parse(receipt.clientReadyAt) >= Date.parse(receipt.hostReadyAt)
        const isNewProtocolReceipt = lastReceiptFromAck
          || (Number.isInteger(handoff.ackProtocol) && handoff.ackProtocol >= 2)
          || (Number.isInteger(receipt?.ackProtocol) && receipt.ackProtocol >= 2)
          || (receipt !== null && Object.hasOwn(receipt, 'readyHostPort'))
        const reportedPort = receipt?.readyHostPort
        const matchedPortEntry = Number.isInteger(reportedPort) && reportedPort > 0
          ? candidates.find((entry) => entry.port === reportedPort)
          : (!isNewProtocolReceipt && reportedPort === undefined ? candidates[0] : null)
        if (receiptMatches && matchedPortEntry != null) {
          readyPort = matchedPortEntry.port
          break
        }
        // 回执齐全、进程树也对上，只是这一轮没找到监听项：记下来，继续等；
        // 若到超时都没等到端口，用它判成功（见下方 readyPort === null 分支）。
        if (receiptMatches) receiptWithoutPort = { readyHostPid: newTree.host.pid }
      }
    }
    // 每轮做一次 netstat 与 CIM 查询后睡 500ms；单轮实际时长由查询决定（真机
    // 1.5–3.5s），天然限频，避免在应用启动期高频拉起查询进程。
    await sleep(500)
  }
  // 2026-11-03 真机第二次复现：回执比窗口关闸晚了约 60ms（日志 08:43:54.908
  // 判定超时，clientReadyAt 为 08:43:54.461）—— 判定那一刻文件还没写出来。
  // 轮询里读回执要求同时拿到 netstat 与进程树，任何一环拿不到就根本读不到回执，
  // 这让「成功但难证明」被误报成「结果未知」。
  //
  // 关闸后补一次**独立**读取：回执由 nonce 自证（restartId + profileId + 时间序），
  // 不依赖 netstat、也不依赖 CIM，因此不受杀软拦截与轮询时机影响。
  // 2026-11-10 真机（同类问题第二次）：回执比关闸晚了 0.42 秒，单次补读落在写入之前，
  // 重启明明成功（宿主 14:37:06 已恢复）却被判「结果未知」。改为关闸后继续盯一段。
  if (readyPort === null && receiptWithoutPort === null && (opPath !== '' || ackPath !== '')) {
    const graceBy = Date.now() + RECEIPT_GRACE_MS
    while (Date.now() < graceBy) {
      const late = readEffectiveReceiptRecord(false)
      if (late !== null) {
        const lateHostReadyAt = Date.parse(late.hostReadyAt)
        const lateClientReadyAt = Date.parse(late.clientReadyAt)
        if (late.id === handoff.restartId && late.profileId === handoff.profileId
          && Number.isFinite(lateHostReadyAt) && Number.isFinite(lateClientReadyAt)
          && lateHostReadyAt >= childStartAt && lateClientReadyAt >= lateHostReadyAt) {
          receiptWithoutPort = { readyHostPid: late.readyHostPid ?? null, late: true }
          note('readiness receipt appeared after the wait window closed — treating as confirmed')
          break
        }
      }
      await sleep(500)
    }
  }
  // 2026-11-15 修正（发版前审查 A3/A4）：readyWait = 主等待 + 宽限；ready = 结案
  // （窗口探测 + 探窗后最终复读 + 结论落盘，计时在结案写盘之后取）。
  /** R06：按 nonce 谓词读回执；读不到/不匹配回 null（探窗前后共用）。 */
  const readValidReceipt = () => readReceiptLite()
  // 探窗**前**先读一次（宽限结束到探窗开始之间落盘的回执在这里收）；
  // 探窗**期间**落盘的由 concludeUnknown 探窗后的最终复读兜住——只留一处读，
  // 「探测那几秒里才恢复」的成功会被误判成 unknown（R06 复发的形态）。
  if (readyPort === null && receiptWithoutPort === null && readValidReceipt() !== null) {
    if (readyWaitStartedAt !== null) markStage('readyWait', readyWaitStartedAt)
    if (!writeOp({ phase: 'ready' })) note('stage ready could not be persisted')
    const readyStartedAt = Date.now()
    if (!writeOp({ phase: 'done', result: 'ok', reason: 'ready-without-port', readyPort: null })) {
      note('result could not be persisted: ok; restart itself completed')
    }
    markStage('ready', readyStartedAt)
    note('readiness receipt arrived after the wait closed — the new instance host and restart client both acknowledged recovery; restart complete without a port')
    return
  }
  if (readyWaitStartedAt !== null) markStage('readyWait', readyWaitStartedAt)
  if (!writeOp({ phase: 'ready' })) note('stage ready could not be persisted')
  const readyStartedAt = Date.now()
  // 2026-11-07 事故改进：unknown 不再撒手。先核查新实例的下落 —— 活着就把窗口
  // 尽力带回前台，结论写进操作记录与诊断摘要，让用户第一步就知道该去后台找窗口
  // 还是手动重开，而不是对着一句通用话术干等（真机 11-07：用户等了十几分钟，
  // 实际新实例窗口缩在后台；随后系统更新重启把现场彻底清空）。
  const concludeUnknown = async (reason) => {
    const patch = { phase: 'unknown', result: 'unknown', reason }
    const outcome = { alive: null, window: null, foreground: null }
    try {
  const childState = probePidState(childPid)
  outcome.alive = childState === 'present' ? true : childState === 'absent' ? false : null
} catch { outcome.alive = null }
    if (outcome.alive === true) {
      const probe = probeRelaunchWindow(childPid)
      if (probe !== null && probe.handle > 0) {
        outcome.window = true
        outcome.foreground = probe.foreground === true
      } else if (probe !== null && probe.handle === 0) {
        outcome.window = false
      }
    }
    // alive === false 时不写窗口结论：进程都没了，窗口字段没有信息量，
    // relaunchAlive:false 一个字段已经把下落说全（最少字段纪律）。
    if (outcome.alive !== null) patch.relaunchAlive = outcome.alive
    if (outcome.window !== null) patch.relaunchWindow = outcome.window
    if (outcome.foreground !== null) patch.relaunchForeground = outcome.foreground
    if (outcome.alive === false) {
      patch.summaryOverride = '新实例已退出，重启未完成；请手动重新打开应用'
    } else if (outcome.window === true) {
      patch.summaryOverride = outcome.foreground === true
        ? '新实例在运行，窗口已尝试带回前台；界面连接未确认，请到应用窗口里查看'
        // 2026-12-14：macOS 上不可能置前（没有免授权的 SetForegroundWindow 等价物），
        // 文案不能写「任务栏 / Alt+Tab」——那是 Windows 的说法。
        : (WINDOWS
          ? '新实例在运行，但窗口没能自动带到前台；请用任务栏或 Alt+Tab 找回应用窗口'
          : '新实例在运行，但窗口没能自动带到前台；请用程序坞（Dock）找回应用窗口')
    } else if (outcome.window === false) {
      patch.summaryOverride = '新实例进程在运行但暂时没有窗口；请稍候观察，必要时手动重开应用'
    }
  // 2026-11-15 R06 复核复位（发版前审查 A3）：窗口探测要跑 PowerShell、以秒计，
  // 期间回执可能刚好落盘。写 unknown 之前做最终复读（nonce 谓词与宽限循环同一套）；
  // 验得过就按成功收尾——别让「探测那几秒里才恢复」的成功被盖成 unknown。
  const postProbeReceipt = readValidReceipt()
  if (postProbeReceipt !== null) {
    if (!writeOp({ phase: 'done', result: 'ok', reason: 'ready-without-port', readyPort: null })) {
      note('result could not be persisted: ok; restart itself completed')
    }
    markStage('ready', readyStartedAt)
    note('readiness receipt arrived while the window was being probed — treating as confirmed; restart complete without a port')
    return 'ok'
  }
  // 2026-12-08：结论不再死等界面回执。
  //
  // 真机两次「明明重启成功却判未知」（12-02 65 秒、12-04 53 秒）都是同一个形态：
  // 新宿主 12 秒就写好了 hostReadyAt、窗口 25 秒就出来了，只有页面挂载慢（大会话
  // 恢复时更慢），回执拖到 35s+20s 预算之外。用「界面回执」当成功门槛，等于让
  // 用户为页面加载速度买单。
  //
  // 新判据：**宿主已就绪（hostReadyAt 由新宿主按 nonce+profile 写入）+ 进程存活 +
  // 窗口已出现** → 结案成功，reason=ready-host-only；界面回执迟到由回执路由补记
  // （clientReadyAt + 清掉 summaryOverride），不影响结论。
  // 反例不受影响：进程已退出、没有窗口、窗口探测不可用、宿主没就绪 —— 仍是 unknown。
  const hostReadyOnly = readHostReadyOnly()
  if (hostReadyOnly !== null && outcome.alive === true && outcome.window === true) {
    patch.phase = 'done'
    patch.result = 'ok'
    patch.reason = 'ready-host-only'
    patch.needsManualCheck = false
    patch.summaryOverride = outcome.foreground === true
      ? '新实例在运行，窗口已出现并已尝试带回前台；界面回执尚未到达'
      : '新实例在运行，窗口已出现；界面回执尚未到达'
    if (!writeOp(patch)) note('result could not be persisted: ok/ready-host-only; restart itself completed')
    markStage('ready', readyStartedAt)
    note('host is ready and the relaunch window is up — concluding success without the client receipt')
    return 'ok'
  }
  if (!writeOp(patch)) note('result could not be persisted: unknown/' + reason)
    if (outcome.alive === false) {
      note('the relaunched process (pid ' + String(childPid) + ') has exited by the time readiness timed out')
    } else if (outcome.window === true) {
      note('relaunch window probe: window found; foreground raise ' + (outcome.foreground === true ? 'requested' : 'failed or restricted'))
    } else if (outcome.window === false) {
      note('relaunch window probe: the relaunched process reports no window')
}
  return 'unknown'
}
if (readyPort !== null) {
note(`the new instance host and restart client acknowledged recovery on port ${readyPort} — restart complete`)
if (!writeOp({ phase: 'done', result: 'ok', reason: null, readyPort })) note('result could not be persisted: ok; restart itself completed')
markStage('ready', readyStartedAt)
} else if (receiptWithoutPort !== null) {
// 2026-11-03 issue #4：回执齐全（宿主活着、客户端已连上），只是端口佐证
// 没拿到。这是成功，不是未知 —— 报 unknown 会让用户以为重启坏了。
// 明确记下「端口未取得」，保留可追溯性，不伪造 readyPort。
note(`the new instance host and restart client both acknowledged recovery; the listening port could not be matched — restart complete without a port`)
if (!writeOp({ phase: 'done', result: 'ok', reason: 'ready-without-port', readyPort: null })) note('result could not be persisted: ok; restart itself completed')
} else if (tableReadable) {
note(`the new instance is alive but verified host/client recovery was not acknowledged within ${portRelistenTimeoutMs}ms (+${RECEIPT_GRACE_MS}ms grace)`)
// 进程活着但界面没接上：不能报成功，也不能报失败 —— 结果未知。结案（含探测
// 与探窗后复读）先做完，再取 ready 耗时（发版前审查 A4）。
if ((await concludeUnknown('ready-unconfirmed')) === 'unknown') markStage('ready', readyStartedAt)
} else {
note(`the new instance is alive; the listening port table could not be read within ${portRelistenTimeoutMs}ms (+${RECEIPT_GRACE_MS}ms grace), so readiness is unknown`)
if ((await concludeUnknown('ready-unverifiable')) === 'unknown') markStage('ready', readyStartedAt)
}
}

/**
 * 脚本入口：读交接描述，然后动手。
 * @returns {Promise<void>} 完成。
 */
async function start() {
  const handoffPath = process.argv[2]
  if (typeof handoffPath !== 'string' || handoffPath === '') {
    process.exit(1)
  }

  let handoff
  try {
    handoff = JSON.parse(fs.readFileSync(handoffPath, 'utf8'))
  } catch {
    process.exit(1)
  }

  const logPath = String(handoff.logPath ?? '')
  /**
   * 追加一行诊断。日志不可写时输出 stderr；诊断失败不改变重启结果。
   * @param {string} line - 内容。
   */
  const note = (line) => {
    try {
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${line}\n`)
    } catch (error) {
      console.error(`restart log unavailable (${error.code ?? error.name}): ${line}`)
    }
  }

  try {
    await performRestart(handoff, note)
  } catch (error) {
    note(`helper failed: ${error.code ?? error.name ?? "unknown-error"}; details redacted`)
    process.exitCode = 1
    if (typeof handoff.opPath === 'string' && handoff.opPath !== '') {
      const expectedId = typeof handoff.restartId === 'string' && handoff.restartId !== '' ? handoff.restartId : undefined
      const expectedProfileId = typeof handoff.profileId === 'string' && handoff.profileId !== '' ? handoff.profileId : undefined
      const temporary = `${handoff.opPath}.${process.pid}.tmp`
      try {
        let previous = {}
        try {
          const raw = fs.readFileSync(handoff.opPath, 'utf8')
          const checked = parseOpRecordRaw(raw, {
            expectedId,
            expectedProfileId,
            allowMissingId: expectedId === undefined,
            allowMissingProfile: true,
          })
          if (!checked.ok) {
            note(`helper error record skipped (${checked.reason}); original record preserved`)
            return
          }
          previous = checked.op
        } catch (readError) {
          if (readError?.code !== 'ENOENT') throw readError
        }
        const merged = mergeOpUpdate(
          previous,
          {
            ...(expectedId !== undefined ? { id: expectedId } : {}),
            ...(expectedProfileId !== undefined ? { profileId: expectedProfileId } : {}),
            phase: 'unknown',
            result: 'unknown',
            reason: 'helper-error',
          },
          { defaultId: expectedId ?? String(previous?.id ?? ''), pid: process.pid, blockSameTerminalResult: true },
        )
        if (merged.conflict) {
          note(`helper error record skipped: ${merged.reason}`)
          return
        }
        fs.writeFileSync(temporary, JSON.stringify(merged.next), 'utf8')
        fs.renameSync(temporary, handoff.opPath)
        const notices = createNoticeStore({dir:path.dirname(handoff.opPath),profileId:String(handoff.profileId ?? 'legacy')})
        const notificationError = notices.ensure(merged.next)
        if (notificationError) note('helper error notification failed: ' + notificationError.code)
      } catch (recordError) {
        try { fs.unlinkSync(temporary) } catch { }
        note(`helper error record failed: ${recordError.code ?? recordError.name ?? "unknown-error"}`)
      }
    }
  }
}

if (require.main === module) {
  const {isMainThread, workerData, parentPort} = require('node:worker_threads')
  if (!isMainThread && workerData?.authCookieCheck) {
    checkAuthCookies(workerData.authCookieCheck, line => parentPort.postMessage({note:line}))
      .then(result => parentPort.postMessage({result}))
      .catch(error => { console.error(error); process.exitCode = 1 })
  } else {
    start().catch(error => { console.error(error); process.exitCode = 1 })
  }
}

module.exports = {
  normalizePath,
  tokenizeCommandLine,
  relaunchArgsFrom,
  relaunchArgsFromWindows,
  relaunchArgsFromPosix,
  tokenizePosix,
  launchEnvFrom,
  leftoverPids,
  descendantProcesses,
  hostTreeOf,
  sameProcessIdentity,
  processIdentityState,
  parseNetstatListeners,
  parseLsofListeners,
  queryApplicationProcesses,
  queryApplicationProcessesDetailed,
  verifyTargetProcessForShutdown,
  queryProcessesPosix,
  queryProcessesPosixDetailed,
  probeRelaunchWindow,
  probeRelaunchWindowPosix,
  waitForWindowShown,
  waitForWindowShownPosix,
  performRestart,
  authCookieSample,
  pruneStaleAuthCookies,
  checkAuthCookies,
  checkAuthCookiesInWindow,
  createNoticeStore,
  toastScript,
  readSystemProxy,
  readSystemProxyDarwin,
  pickCookieDatabasePath,
  TERMINAL_OP_RESULTS,
  validateOpRecord,
  parseOpRecordRaw,
  validateAckRecord,
  parseAckRecord,
  mergeOpUpdate,
  buildHostAckRecord,
  projectOpWithAck,
}
