// 平台探测、请求信任栅栏、查询参数解析与错误文案翻译（从 lib/index.js 抽出）。
import { join } from 'node:path'

/** 一次交接的总兜底时限（毫秒）。 */
export const HANDOFF_DEADLINE_MS = 240_000
/** 跨实例重启锁允许接管的最短锁龄（毫秒）。 */
export const STALE_LOCK_AFTER_MS = HANDOFF_DEADLINE_MS
/** 判定里表示「可以接管」的那几种。 */
export const RECLAIM_DECISIONS = new Set(['reclaim-dead', 'reclaim-unprobeable'])

/**
 * 从 Electron userData 根下挑 Cookie 数据库路径（纯函数）。
 * @param {string} root - Electron userData 目录。
 * @param {string} platform - `process.platform` 的值。
 * @param {(path: string) => boolean} exists - 存在性判断。
 * @returns {string} 选中的路径。
 */
export function pickCookieDatabasePath(root, platform, exists) {
  if (platform === 'win32') return join(root, 'Network', 'Cookies')
  const candidates = [join(root, 'Network', 'Cookies'), join(root, 'Cookies')]
  for (const candidate of candidates) {
    try { if (exists(candidate) === true) return candidate } catch { /* 探测失败就当不存在 */ }
  }
  return candidates[candidates.length - 1]
}

/**
 * 本平台是否不支持自动重启（只有 Windows 与 macOS）。
 * @param {string} [platform] - `process.platform`。
 * @returns {boolean} 不支持返回 true。
 */
export function platformUnsupported(platform = process.platform) {
  if (platform === 'win32' || platform === 'darwin') return null
  return `本插件的重启助手依赖 Windows 的 PowerShell/CIM 与 taskkill，或 macOS 的 ps/lsof/kill；当前平台是 ${platform}，不在已支持范围内（Windows / macOS）`
}

/** Host 头是否指向回环地址（含 IPv6 字面量写法）。 */
export function isLoopbackHost(host) {
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]
  return name === '127.0.0.1' || name === 'localhost' || name === '[::1]' || name === '::1'
}

/** TCP 对端是否就是本机。 */
export function loopbackPeer(req) {
  const address = req.socket.remoteAddress
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** 桌面壳转发过来的请求是否可以信任。 */
export function desktopForwarded(req) {
  const site = req.headers['sec-fetch-site']
  if (site !== undefined && site !== 'same-origin') return false
  if (req.headers.forwarded !== undefined
    || req.headers['x-forwarded-for'] !== undefined
    || req.headers['x-real-ip'] !== undefined) return false
  const host = req.headers.host
  if (host === undefined || !isLoopbackHost(host)) return false
  return loopbackPeer(req)
}

/** 请求是否来自可信的调用方。 */
export function trustedRequest(req) {
  if (!loopbackPeer(req)) return false
  const host = req.headers.host
  if (host === undefined) return false
  const origin = req.headers.origin
  if (origin === undefined) return desktopForwarded(req)
  try {
    const parsed = new URL(origin)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host === host
  } catch {
    return false
  }
}

/** 组合里根本没有平台鉴权服务时的判定。 */
export function missingPlatformAuth() {
  return { available: false, verdict: null, error: '本组合缺少平台鉴权服务，重启功能已禁用' }
}

/** 每次 apply 独立跟踪鉴权上下文；过渡期双键兼容旧版（`.`）与 0.4.0-rc.1+（`:`）。 */
export function createPlatformFence(ctx) {
  const active = []
  const currentCaller = () => (active.length > 0 ? active[active.length - 1].authed : ctx)
  const bind = (authed) => {
    authed.effect(() => {
      const entry = { authed }
      active.push(entry)
      return () => {
        const index = active.indexOf(entry)
        if (index >= 0) active.splice(index, 1)
      }
    }, 'dsh-desktop-restart: admit 调用口')
  }
  if (typeof ctx?.inject === 'function') {
    ctx.inject(['connection', 'connection:authentication'], bind)
    ctx.inject(['connection', 'connection.authentication'], bind)
  }
  return (req) => platformFence(currentCaller(), req)
}

/** 把 node:http 的请求摊成 ConnectionTrustRequest。 */
export function trustRequest(req) {
  const rawHost = req?.headers?.host
  const authority = Array.isArray(rawHost) ? rawHost[0] : rawHost
  let url = req?.url
  const absolute = typeof url === 'string' && /^[a-z][a-z0-9+.-]*:\/\//iu.test(url)
  if (typeof url === 'string' && !absolute && typeof authority === 'string' && authority !== '') {
    const scheme = req?.socket?.encrypted === true ? 'https' : 'http'
    url = `${scheme}://${authority}${url.startsWith('/') ? '' : '/'}${url}`
  }
  return {
    headers: req?.headers ?? {},
    ...(typeof req?.method === 'string' ? { method: req.method } : {}),
    ...(typeof url === 'string' ? { url } : {}),
    ...(req?.socket ? { socket: { destroyed: req.socket.destroyed === true } } : {}),
    ...(req?.signal ? { signal: req.signal } : {}),
  }
}

/** DSH 0.2.3 起的准入接口：admit(request)。 */
export function admitFence(connection, req) {
  let admission
  try {
    admission = connection.admit(trustRequest(req))
  } catch (error) {
    return { available: true, verdict: null, error: String((error && error.message) || error) }
  }
  if (typeof admission?.then === 'function') {
    void Promise.resolve(admission).catch(() => {})
    return { available: true, verdict: null, error: '平台鉴权接口返回了 Promise，本插件尚不支持异步准入' }
  }
  const rejection = admission?.rejection
  if (rejection === 401 || rejection === 403) return { available: true, verdict: rejection, error: null }
  if (rejection === 503) return { available: true, verdict: null, error: '平台鉴权服务暂时不可用（凭据校验失败）' }
  if (admission !== null && typeof admission === 'object' && admission.peer !== null && admission.peer !== undefined) {
    return { available: true, verdict: null, error: null }
  }
  return { available: true, verdict: null, error: '平台鉴权接口返回了未识别的结果，已拒绝执行' }
}

/** DSH 0.2.1–0.2.2 的准入接口：requestRejection(request)。 */
export function rejectionFence(connection, req) {
  let rejection
  try {
    rejection = connection.requestRejection(req)
  } catch (error) {
    return { available: true, verdict: null, error: String((error && error.message) || error) }
  }
  if (rejection === 401 || rejection === 403) return { available: true, verdict: rejection, error: null }
  return { available: true, verdict: null, error: null }
}

/** 平台的浏览器信任栅栏 + 浏览器鉴权。 */
export function platformFence(ctx, req) {
  let connection
  try {
    connection = typeof ctx?.get === 'function' ? ctx.get('connection') : undefined
  } catch (error) {
    return { available: false, verdict: null, error: String((error && error.message) || error) }
  }
  if (connection === undefined || connection === null) return missingPlatformAuth()
  if (typeof connection.admit === 'function') return admitFence(connection, req)
  if (typeof connection.requestRejection === 'function') return rejectionFence(connection, req)
  return missingPlatformAuth()
}

/** 把平台的拒绝判定翻成一句人话。 */
export function describeFenceRefusal(fence, what) {
  return fence.verdict === 401
    ? `${what}需要浏览器的会话凭据，而这个请求没有带上 —— 不带 cookie 的本机进程会被挡在这里。请从 DeepSeek Harness 的页面里操作。`
    : `${what}被平台的信任栅栏拒绝：Host / Origin 或跨站标记不符。`
}

/** 请求是否显式要求 force=1。 */
export function forceRequested(url) {
  try {
    return new URL(url ?? '/', 'http://127.0.0.1').searchParams.get('force') === '1'
  } catch {
    return false
  }
}

/** 请求是否要求「等空闲再重启」。 */
export function shouldWaitForIdle(url) {
  try {
    const params = new URL(url ?? '/', 'http://127.0.0.1').searchParams
    if (params.get('now') === '1') return false
    if (params.get('wait') === '0') return false
    return true
  } catch {
    return true
  }
}

/** 请求是否要求取消挂起的等待。 */
export function cancelWaitRequested(url) {
  try {
    return new URL(url ?? '/', 'http://127.0.0.1').searchParams.get('cancelWait') === '1'
  } catch {
    return false
  }
}

/** 请求是否要求「只等当前这一轮答完就重启」。 */
export function turnWaitRequested(url) {
  try {
    return new URL(url ?? '/', 'http://127.0.0.1').searchParams.get('waitTurn') === '1'
  } catch {
    return false
  }
}

/** 进程探测结论 → 用户能看懂的话。 */
export function describeProcess(probe, code) {
  if (probe === 'present') return '进程存在'
  if (probe === 'absent') return '进程已退出'
  const plain = {
    EPERM: '进程存在但当前账户无权访问',
    EACCES: '权限不足，无法访问该进程',
    EINVAL: '进程号无效',
    ESRCH: '进程已退出',
  }[String(code ?? '')] ?? '探测不到该进程的状态'
  return code === null || code === undefined || code === '' ? plain : `${plain}（${String(code)}）`
}

/** 文件错误码 → 人话。 */
export function describeFileError(code) {
  const text = String(code ?? '')
  if (/[\u4e00-\u9fff]/u.test(text)) return text
  const plain = { EACCES: '权限不足', EPERM: '权限不足', ENOENT: '文件不存在' }[text] ?? '读取失败'
  return text === '' ? plain : `${plain}（${text}）`
}

/** 锁里的 `at` 换算成锁龄；读不出返回 null。 */
export function lockAgeMs(record) {
  const at = Date.parse(String(record?.at ?? ''))
  return Number.isFinite(at) ? Date.now() - at : null
}

/** 陈旧锁判定（纯函数）。 */
export function staleLockDecision({ probe, busy, ageMs, staleAfterMs = STALE_LOCK_AFTER_MS }) {
  if (probe === 'present') return 'refuse-alive'
  if (probe === 'absent') return 'reclaim-dead'
  if (busy === true) return 'refuse-busy'
  if (!Number.isFinite(ageMs) || ageMs < staleAfterMs) return 'refuse-young'
  return 'reclaim-unprobeable'
}
