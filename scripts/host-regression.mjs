import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import * as nativeFs from 'node:fs'
import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'
import { tmpdir } from 'node:os'
import * as vm from 'node:vm'
import * as path from 'node:path'
import * as url from 'node:url'
import {
  pickCookieDatabasePath,
  processIdentityState,
  createNoticeStore,
  TERMINAL_OP_RESULTS,
  validateOpRecord,
  parseOpRecordRaw,
  validateAckRecord,
  parseAckRecord,
  mergeOpUpdate,
  buildHostAckRecord,
  projectOpWithAck,
} from '../lib/helper.cjs'
import { assertV4MessageSource } from './fixtures/session-v4-source.mjs'

const sourcePath = new URL('../lib/index.js', import.meta.url)
const code = readFileSync(sourcePath, 'utf8')
// 0.4.4 宿主（git HEAD）快照：真机上「双击确认 == 立即重启」事故的原始代码。
// R0 用它在 VM 里复现 409 → warn → force 的完整成因链，证明缺陷不是推测。
const code044 = readFileSync(new URL('./fixtures/host-044-index.mjs', import.meta.url), 'utf8')
const home = 'E:\\virtual-dsh'
const profileDir = `${home}\\profiles\\desktop`
const profileId = createHash('sha256').update(profileDir.replaceAll('\\', '/').toLowerCase()).digest('hex')
const exe = 'C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe'
const instanceId = createHash('sha256').update(`${profileId}\0${exe.replaceAll('\\', '/').toLowerCase()}`).digest('hex')
const stateDir = `${home}\\desktop-restart`
const profileSettingsPath = `${stateDir}\\settings-${profileId}.json`
const markerPath = `${stateDir}\\last-restart-${profileId}.json`
const resumeMode = 'wake'
const files = new Map([[`${stateDir}\\settings.json`, JSON.stringify({ resume: resumeMode })]])
const directories = new Set([profileDir, `${profileDir}\\node_modules`])
files.set(`${profileDir}\\package.json`, '{}')
let failSettingsWrites = false
let failNextSettingsRead = false
let failScheduleWrites = false
let failOpWrites = false
let fakeSpawnCalls = 0
let nextFd = 1
const descriptors = new Map()

const makeMarker = (restartId = 'restart-once', sessions = ['session-private-id']) => ({
  schema: 1, status: 'pending', profileId, instanceId, restartId,
  requestedAt: new Date(Date.now() - 1000).toISOString(), sessions,
})

async function boot({ hostCode = code, submoduleOverrides = {}, noticeFactory = createNoticeStore, noticeOptions = {}, fsOverride = null, sweepImpl = null, profile = profileDir, restartId = 'restart-once', authThrows = false, connectionAdmit = null, connectionLifecycle = null, deferredImports = null, sweepResult = { scanned: 0, candidates: [], preview: { files: 0, bytes: 0 }, skipped: [], partial: false, prefiltered: 0, removed: [], failed: [], error: null }, processList = [], processQueryFails = false, clock = Date, delivery = null, wakeAvailable = true, commandsEnabled = false, agentsList = () => [], jobsList = () => [], turnBoundaryOf = null, sessionTitle = null, knownTasks = true, fakeHelper = false, spawnError = null, deadLockPid = null, unprobeablePid = null, killProbe = null, webPort = 19387, entryConfig = {}, env = {}, onRead = null } = {}) {
  let processQueryCalls = 0
  let settingsReads = 0
  let spawned = 0
  const timers = []
  const intervals = []
  const deliveries = []
  const disposers = [()=>{ const lock=files.get(stateDir+"\\restart.lock"); if(lock && [200,901].includes(JSON.parse(lock).pid)) files.delete(stateDir+"\\restart.lock") }]
  const routes = new Map()
  const commands = new Map()
  const submit = (mode, message) => {
    assertV4MessageSource(message)
    if (delivery !== null) return delivery(mode, message, deliveries)
    deliveries.push({ mode, message })
  }
  const agent = {
    ...(wakeAvailable ? { followup: (message) => submit('wake', message) } : {}),
    inject: (message) => submit('notice', message),
  }
  const context = vm.createContext({
    console, URL, Date: clock, Number, String, Object, Array, Promise, Buffer,
    process: {
      env: {
        DSH_HOME: home, DSH_PROFILE_DIR: profile, DSH_DESKTOP_RESTART_ID: restartId,
        ELECTRON_RUN_AS_NODE: '1', ...env,
      },
      pid: 200, ppid: 100, execPath: exe, platform: 'win32', argv: [], uptime: () => 10,
      // 2026-12-04 issue #5：unprobeablePid 模拟 Windows 的 EPERM —— 进程存在但
      // 打不开（系统进程 / 管理员进程 / 别的账户）。抛出的错误故意不带 code，
      // 让 probeProcess 只能给出 unknown，而不是 ESRCH。
      kill(_pid, signal) { if (typeof killProbe === 'function') return killProbe(_pid, signal); if (_pid === deadLockPid) { const e=new Error('gone');e.code='ESRCH';throw e }; if (_pid === unprobeablePid) { const e = new Error('fixture: process exists but access denied'); e.code = 'EPERM'; throw e }; if (!fakeHelper || signal !== 0) throw new Error('fixture permits only fake liveness queries') },
    },
    setTimeout(fn, ms) { const timer = { fn, ms, at: clock.now() + ms, cancelled: false, unref() {} }; timers.push(timer); if (fakeHelper && spawned > 0 && ms === 300) queueMicrotask(() => { timer.cancelled = true; fn() }); return timer },
    clearTimeout(timer) { timer.cancelled = true },
    setInterval(fn, ms) { const timer = { fn, ms, cancelled: false, unref() {} }; intervals.push(timer); return timer },
    clearInterval(timer) { timer.cancelled = true },
  })
  const makeModule = async (data) => {
    const mod = new vm.SyntheticModule(Object.keys(data), function () {
      for (const [key, value] of Object.entries(data)) this.setExport(key, value)
    }, { context })
    await mod.link(() => {})
    await mod.evaluate()
    return mod
  }
  // 假文件系统一律以 Windows 反斜杠为键。但 lib/helper.cjs 在测试里是用**真实**
  // node:path 加载的（不是 VM 里的 path.win32），Linux 上它会把路径拼成 POSIX
  // 形式 —— 同一个文件就变成两个键，读不到。所有入口统一归一化，夹具才真正
  // 跨平台（Windows 上 norm 是恒等变换，行为不变）。
  const winPath = (value) => String(value).replaceAll('/', '\\')
  const fsFake = {
    readFileSync(file) {
      const key = winPath(file)
      if (key === profileSettingsPath) settingsReads += 1
      if (key === profileSettingsPath && failNextSettingsRead) {
        failNextSettingsRead = false
        throw Object.assign(new Error('simulated busy settings file'), { code: 'EBUSY' })
      }
      if (key.endsWith('package.json')) return '{"version":"0.4.5"}'
      if (onRead) onRead(key)
      if (!files.has(key)) { const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error }
      return files.get(key)
    },
    existsSync: (file) => directories.has(winPath(file)) || files.has(winPath(file)),
    mkdirSync() {},
    readdirSync: dir => [...files.keys()].filter(file => path.win32.dirname(file) === winPath(dir)).map(file => path.win32.basename(file)),
    statSync(file) { const key = winPath(file); if (directories.has(key) || key === stateDir) return { isDirectory: () => true, mtimeMs:files.size,ctimeMs:files.size,size:0 }; if(files.has(key)) return {isDirectory:()=>false,mtimeMs:parseInt(createHash('sha256').update(files.get(key)).digest('hex').slice(0,12),16),size:Buffer.byteLength(files.get(key))}; const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error },
    unlinkSync(file) { files.delete(winPath(file)) },
    openSync(file, flag) {
      const key = winPath(file)
      if (flag === 'wx' && files.has(key)) { const error = new Error('EEXIST'); error.code = 'EEXIST'; throw error }
      const fd = nextFd++
      descriptors.set(fd, key)
      files.set(key, '')
      return fd
    },
    closeSync() {},
    writeFileSync(fileOrFd, text, options) {
      const raw = typeof fileOrFd === 'number' ? descriptors.get(fileOrFd) : winPath(fileOrFd)
      if (options?.flag === 'wx' && files.has(raw)) { const error = new Error('EEXIST'); error.code = 'EEXIST'; throw error }
      if (failSettingsWrites && /settings(?:-[a-f0-9]+)?\.json\./u.test(String(raw))) throw new Error('simulated disk full')
      if (raw.includes('schedule-state-') && (failScheduleWrites === true || (failScheduleWrites && failScheduleWrites(JSON.parse(text))))) {
        throw Object.assign(new Error('simulated disk full'), { code: 'ENOSPC' })
      }
      if (failOpWrites && String(raw).includes('\\op-')) throw new Error('simulated operation-state disk failure')
      files.set(raw, String(text))
    },
    renameSync(from, to) { files.set(winPath(to), files.get(winPath(from))); files.delete(winPath(from)) },
    // 2026-12-08：分支诊断用 appendFileSync 追加一行，夹具按同一语义实现。
    appendFileSync(file, text) { const key = winPath(file); files.set(key, (files.get(key) ?? '') + String(text)) },
  }
  const pathApi = Object.fromEntries(['basename', 'dirname', 'join'].map((name) => [name, path.win32[name]]))
  const nodeModules = {
    'node:child_process': { spawn() { fakeSpawnCalls += 1; spawned += 1; if (fakeHelper) { const child=new EventEmitter();child.pid=spawnError?undefined:901;child.unref=()=>{};queueMicrotask(()=>spawnError?child.emit('error',Object.assign(new Error('fixture spawn denied'),{code:spawnError})):child.emit('spawn'));return child }; throw new Error('real process creation forbidden') } },
    'node:crypto': { createHash, randomUUID: () => `generated-${Math.random()}` },
    'node:fs': fsOverride ?? fsFake,
    'node:os': { homedir: () => home, tmpdir: () => `${home}\\Temp` },
    'node:path': pathApi,
    'node:url': { fileURLToPath: url.fileURLToPath },
    './sweep.js': { MIN_ORPHAN_AGE_MS: 86400000, sweepOrphanSnapshots: options => sweepImpl ? sweepImpl(options) : Promise.resolve(sweepResult) },
    './helper.cjs': {
      pickCookieDatabasePath,
      queryApplicationProcesses: () => { processQueryCalls += 1; return processQueryFails ? null : processList },
      processIdentityState,
      createNoticeStore: options => noticeFactory({...options, ...noticeOptions, send: () => ({status:'failed',code:'notifications-disabled'})}),
      TERMINAL_OP_RESULTS,
      validateOpRecord,
      parseOpRecordRaw,
      validateAckRecord,
      parseAckRecord,
      mergeOpUpdate,
      buildHostAckRecord,
      projectOpWithAck,
    },
  }
  const module = new vm.SourceTextModule(hostCode, {
    context,
    identifier: sourcePath.href,
    initializeImportMeta(meta) { meta.url = sourcePath.href },
    importModuleDynamically: async (specifier) => {
      if (deferredImports !== null) {
        deferredImports.enter()
        await deferredImports.promise
      }
      if (specifier === '@deepseek-ai/dsh-llm') return makeModule({ createUserMessage: (input) => input })
      if (specifier === '@deepseek-ai/dsh-session') return makeModule({ SessionId: (id) => id })
      throw new Error(`unexpected dynamic import ${specifier}`)
    },
  })
  const hostSubmodules = new Map()
  const loadHostSubmodule = async (specifier) => {
    if (hostSubmodules.has(specifier)) return hostSubmodules.get(specifier)
    const subUrl = new URL(specifier, sourcePath)
    const subCode = Object.hasOwn(submoduleOverrides, specifier)
      ? submoduleOverrides[specifier]
      : nativeFs.readFileSync(subUrl, 'utf8')
    const subMod = new vm.SourceTextModule(subCode, {
      context,
      identifier: subUrl.href,
      initializeImportMeta(meta) { meta.url = subUrl.href },
    })
    hostSubmodules.set(specifier, subMod)
    await subMod.link(async (dep) => {
      if (dep.startsWith('./host/')) return loadHostSubmodule(dep)
      return makeModule(nodeModules[dep])
    })
    await subMod.evaluate()
    return subMod
  }
  await module.link(async (specifier) => {
    if (specifier.startsWith('./host/')) return loadHostSubmodule(specifier)
    return makeModule(nodeModules[specifier])
  })
  await module.evaluate()
  const webServer = { port: webPort, register(spec) { routes.set(spec.path, spec); return () => routes.delete(spec.path) } }
  const ctx = {
    get(name) {
      if (name === 'agents' && knownTasks) return { get: () => agent, list: agentsList, ...(turnBoundaryOf === null ? {} : { turnBoundaryOf }) }
      if (name === 'jobs' && knownTasks) return { list: jobsList }
      if (name === 'sessionTitle' && sessionTitle !== null) return sessionTitle
      if (name === 'connection' && connectionLifecycle) return connectionLifecycle.get()
      if (name === 'connection' && authThrows) throw new Error('simulated connection failure')
      if (name === 'connection' && connectionAdmit !== null) return { admit: (req) => connectionAdmit(req) }
      return undefined
    },
    effect(effect) { const dispose = effect(); if (typeof dispose === 'function') disposers.push(dispose) },
    inject(services, callback) {
      if (connectionLifecycle && (services.includes('connection:authentication') || services.includes('connection.authentication'))) {
        return connectionLifecycle.inject(services, callback)
      }
      if (connectionAdmit !== null && services.includes('connection:authentication')) {
        callback({ ...ctx, get: (name) => (name === 'connection' ? { admit: (req) => connectionAdmit(req) } : ctx.get(name)) })
      }
      if (commandsEnabled && services.includes('commands')) callback({
        ...ctx,
        commands: { register(spec) { commands.set(spec.name, spec); return () => commands.delete(spec.name) } },
      })
    },
    logger: () => ({ info() {}, warn() {}, error() {} }),
    webServer,
  }
  module.namespace.apply(ctx, { sweep: false, command: commandsEnabled, platformAuth: authThrows || connectionAdmit !== null, ...entryConfig })
  const request = async (route, method, urlPath) => {
    let body
    const req = {
      method, url: urlPath,
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:19387', origin: 'http://127.0.0.1:19387' },
    }
    const res = { writeHead(status) { this.status = status }, end(value) { if (value) body = JSON.parse(value) } }
    await routes.get(route).handler(req, res)
    return { status: res.status, body }
  }
  return { module, timers, intervals, deliveries, disposers, routes, commands, request,
    setWebPort: (port) => { webServer.port = port },
    queryCount: () => processQueryCalls, spawnCount: () => spawned, settingsReads: () => settingsReads }
}

/**
 * 0.4.4 宿主（git HEAD 快照）的最小 boot：只保留 R0 复现所需的桩。
 * 与 {@link boot} 的差别：0.4.4 不 import ./helper.cjs、不用 notice store、
 * marker 是 last-restart.json（按 pid 认重启）、settings 直接写 settings.json。
 */
async function boot044({ agentsList = () => [{ id: 'fixture-running', status: 'running', inbox: { nextTurn: [], nextStep: [] } }] } = {}) {
  const timers = []
  const disposers = [()=>{ const lock=files.get(stateDir+"\\restart.lock"); if(lock && [200,901].includes(JSON.parse(lock).pid)) files.delete(stateDir+"\\restart.lock") }]
  const routes = new Map()
  const commands = new Map()
  const context = vm.createContext({
    console, URL, Date, Number, String, Object, Array, Promise, Buffer,
    process: {
      env: { DSH_HOME: home, DSH_PROFILE_DIR: profileDir, ELECTRON_RUN_AS_NODE: '1' },
      pid: 200, ppid: 100, execPath: exe, platform: 'win32', argv: [], uptime: () => 10,
      kill(_pid, signal) { if (signal !== 0) throw new Error('fixture permits only liveness queries') },
    },
    setTimeout(fn, ms) { const timer = { fn, ms, at: Date.now() + ms, cancelled: false, unref() {} }; timers.push(timer); return timer },
    clearTimeout(timer) { timer.cancelled = true },
  })
  const fsFake = {
    readFileSync(file) {
      const key = String(file)
      if (key.endsWith('package.json')) return '{"version":"0.4.4"}'
      if (!files.has(key)) { const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error }
      return files.get(key)
    },
    existsSync: (file) => directories.has(String(file)) || files.has(String(file)),
    mkdirSync() {},
    readdirSync: dir => [...files.keys()].filter(file => path.win32.dirname(file) === String(dir)).map(file => path.win32.basename(file)),
    statSync(file) { if (directories.has(String(file)) || String(file) === stateDir) return { isDirectory: () => true, mtimeMs: files.size, ctimeMs: files.size, size: 0 }; if (files.has(String(file))) return { isDirectory: () => false, mtimeMs: 0, size: 0 }; const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error },
    unlinkSync(file) { files.delete(String(file)) },
    writeFileSync(file, text) { files.set(String(file), String(text)) },
    renameSync(from, to) { files.set(String(to), files.get(String(from))); files.delete(String(from)) },
  }
  let spawned = 0
  const nodeModules = {
    'node:child_process': { spawn() { spawned += 1; return { pid: 901, unref() {} } } },
    'node:fs': fsFake,
    'node:os': { homedir: () => home, tmpdir: () => `${home}\\Temp` },
    'node:path': Object.fromEntries(['basename', 'dirname', 'join'].map((name) => [name, path.win32[name]])),
    'node:url': { fileURLToPath: url.fileURLToPath },
    './sweep.js': { MIN_ORPHAN_AGE_MS: 86400000, sweepOrphanSnapshots: () => Promise.resolve({ scanned: 0, candidates: [], preview: { bytes: 0, files: 0 }, removed: [], failed: [], skipped: [], partial: false }) },
  }
  const module = new vm.SourceTextModule(code044, {
    context,
    identifier: 'host-044-index.mjs',
    initializeImportMeta(meta) { meta.url = new URL('./fixtures/host-044-index.mjs', import.meta.url).href },
    importModuleDynamically: async () => { throw new Error('0.4.4 fixture forbids dynamic imports') },
  })
  await module.link(async (specifier) => {
    const stub = nodeModules[specifier]
    if (stub === undefined) throw new Error(`0.4.4 fixture has no stub for ${specifier}`)
    const mod = new vm.SyntheticModule(Object.keys(stub), function () {
      for (const [key, value] of Object.entries(stub)) this.setExport(key, value)
    }, { context })
    await mod.link(() => {})
    await mod.evaluate()
    return mod
  })
  await module.evaluate()
  const ctx = {
    get(name) {
      if (name === 'agents') return { get: () => ({}), list: agentsList }
      if (name === 'jobs') return { list: () => [] }
      return undefined
    },
    effect(effect) { const dispose = effect(); if (typeof dispose === 'function') disposers.push(dispose) },
    inject(services, callback) {
      if (services.includes('commands')) callback({ ...ctx, commands: { register(spec) { commands.set(spec.name, spec); return () => commands.delete(spec.name) } } })
    },
    logger: () => ({ info() {}, warn() {}, error() {} }),
    webServer: { port: 19387, register(spec) { routes.set(spec.path, spec); return () => routes.delete(spec.path) } },
  }
  module.namespace.apply(ctx, { sweep: false, command: true })
  const request = async (route, method, urlPath) => {
    let body
    const req = { method, url: urlPath, socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:19387', origin: 'http://127.0.0.1:19387' } }
    const res = { writeHead(status) { this.status = status }, end(value) { if (value) body = JSON.parse(value) } }
    await routes.get(route).handler(req, res)
    return { status: res.status, body }
  }
  return { timers, disposers, routes, commands, request, spawnCount: () => spawned }
}

const results = []
assert.throws(() => assertV4MessageSource({ source: { kind: 'plugin', plugin: 'dsh-desktop-restart' } }), /producer-owned source kind/u)
const markerWithoutSessions = makeMarker('marker-without-sessions')
delete markerWithoutSessions.sessions
files.set(markerPath, JSON.stringify(markerWithoutSessions))
const legacyShape = await boot({ restartId: 'marker-without-sessions' })
const legacyStatus = await legacyShape.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(legacyStatus.status, 200, '标记里没有 sessions 时状态接口不能 400')
assert.ok(legacyStatus.body.lastRestart, '回执仍要给出')
assert.equal(Object.hasOwn(legacyStatus.body.lastRestart, 'sessions'), false, '回执不再包含 sessions')
results.push({ case: 'status-tolerates-marker-without-sessions', passed: true })

const noResume = await boot({ restartId: 'no-resume-removed' })
const noResumeStatus = await noResume.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(Object.hasOwn(noResumeStatus.body, 'resume'), false, '续跑已移除：状态里不应再有 resume 字段')
assert.equal(Object.hasOwn(noResumeStatus.body, 'resumeStatus'), false, '续跑已移除：状态里不应再有 resumeStatus 字段')
assert.equal(noResume.deliveries.length, 0, '续跑已移除：不应有任何投递')
results.push({ case: 'resume-feature-absent', passed: true })

const scanError = await boot({ restartId: 'scan-error', sweepResult: {
  scanned: 12, candidates: [], preview: { files: 0, bytes: 0 }, skipped: [], partial: true,
  prefiltered: 7, removed: [], failed: [], error: { code: 'EACCES' },
} })
const scanErrorResponse = await scanError.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?run=1')
assert.equal(scanErrorResponse.body.last.error.code, 'EACCES')
assert.equal(scanErrorResponse.body.last.partial, true)
assert.equal(scanErrorResponse.body.last.prefiltered, 7)
results.push({ case: 'scan-api-preserves-error-partial-prefiltered', passed: true })

const scanEmpty = await boot({ restartId: 'scan-empty' })
const scanEmptyResponse = await scanEmpty.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?run=1')
assert.equal(scanEmptyResponse.body.last.error, null)
assert.equal(scanEmptyResponse.body.last.partial, false)
assert.equal(scanEmptyResponse.body.last.scanned, 0)
results.push({ case: 'scan-api-preserves-normal-empty-result', passed: true })

// 2026-11-13：删除候选项是默认关闭的独立能力；没开开关就必须明确拒绝，不能静默只预览。
const deleteOff = await boot({ restartId: 'scan-delete-off' })
const deleteOffResponse = await deleteOff.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?run=1&delete=1')
assert.equal(deleteOffResponse.status, 403, 'delete without opt-in is refused')
assert.match(String(deleteOffResponse.body.error ?? ''), /未在设置里开启/u)
results.push({ case: 'scan-delete-refused-when-switch-off', passed: true })

const deleteOn = await boot({ restartId: 'scan-delete-on' })
await deleteOn.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?sweepDelete=1')
const deletePreview = await deleteOn.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?run=1')
const deleteOnResponse = await deleteOn.request('/dsh-desktop-restart/api/prefs', 'POST', `/dsh-desktop-restart/api/prefs?run=1&delete=1&previewId=${encodeURIComponent(String(deletePreview.body.last?.previewId ?? ''))}`)
assert.equal(deleteOnResponse.status, 200)
assert.equal(deleteOnResponse.body.sweepDelete, true, 'status reflects the switch')
results.push({ case: 'scan-delete-allowed-after-opt-in', passed: true })

// 2026-11-14：status 必须带出 sweepDelete，否则界面重载后开关显示回「关」。
const deleteStatus = await deleteOn.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(deleteStatus.body.sweepDelete, true, 'status must carry sweepDelete so the UI reflects the stored switch')
results.push({ case: 'status-carries-sweep-delete-flag', passed: true })



const missingRestart = await boot({ restartId: 'missing-operation' })
const missingStatus = await missingRestart.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(missingStatus.body.restartOp.result, 'unknown')
assert.equal(missingStatus.body.restartOp.busy, true)
assert.equal(missingStatus.body.restartOp.helperAlive, null)
assert.equal(missingStatus.body.restartOp.helperVerified, false)
assert.equal(missingStatus.body.restartOp.needsManualCheck, true)
const missingDuplicate = await missingRestart.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart')
assert.equal(missingDuplicate.status, 409)
// 2026-11-03 独立审查方案三：record-missing 开放人工出口。
// 记录读不出来时任何自动判定都缺依据，用户是唯一能核对现场的人；该路由与
// /api/restart 同一信任级别，不新增攻击面。restart.lock 无活持有者即放行。
const missingClear = await missingRestart.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?clearOp=1')
assert.equal(missingClear.status, 200, 'record-missing 必须可被人工清除（否则只能重启应用）')
assert.equal(missingClear.body.cleared, true)
results.push({ case: 'missing-op-can-be-cleared-manually', passed: true })

const reusedPidId = 'reused-helper-pid'
const reusedIdentity = { pid: 777, parentPid: 200, path: exe, commandLine: 'helper.cjs', createdAt: '2026-10-22T00:00:00.000Z' }
files.set(missingRestart.module.namespace.__test.opFileOf(reusedPidId), JSON.stringify({
  id: reusedPidId, schema: 1, phase: 'unknown', result: 'unknown', pid: reusedIdentity.pid,
  hostPid: reusedIdentity.parentPid, helperIdentity: reusedIdentity, helperVerified: true,
  startedAt: new Date().toISOString(), stages: {},
}))
const reusedPid = await boot({ restartId: reusedPidId, processList: [{ ...reusedIdentity, createdAt: '2026-10-22T00:01:00.000Z' }] })
const reusedStatus = await reusedPid.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(reusedStatus.body.restartOp.helperAlive, false)
assert.equal(reusedStatus.body.restartOp.helperVerified, true)
assert.equal(reusedStatus.body.restartOp.busy, false)
results.push({ case: 'reused-pid-is-verified-as-original-helper-exited', passed: true })

const exitedPendingId = 'exited-pending-helper'
files.set(missingRestart.module.namespace.__test.opFileOf(exitedPendingId), JSON.stringify({
  id: exitedPendingId, schema: 1, phase: 'verify', result: 'pending', pid: reusedIdentity.pid,
  hostPid: reusedIdentity.parentPid, helperIdentity: reusedIdentity, helperVerified: true,
  startedAt: new Date().toISOString(), stages: {},
}))
const exitedPending = await boot({ restartId: exitedPendingId, processList: [{ ...reusedIdentity, createdAt: '2026-10-22T00:01:00.000Z' }] })
const exitedPendingStatus = await exitedPending.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(exitedPendingStatus.body.restartOp.result, 'unknown')
assert.equal(exitedPendingStatus.body.restartOp.reason, 'helper-exited')
assert.equal(exitedPendingStatus.body.restartOp.busy, false)
assert.equal(exitedPendingStatus.body.restartOp.needsManualCheck, true)
results.push({ case: 'verified-helper-exit-releases-pending-operation-as-unknown', passed: true })

// 2026-11-10 真机：helper 先写终态再退出，宿主可能在落盘前就判成 unknown。
// 记录随后写成 ok 时，下一次状态查询必须把结论纠正回来，而不是永远挂着红字。
files.set(missingRestart.module.namespace.__test.opFileOf(exitedPendingId), JSON.stringify({
  id: exitedPendingId, schema: 1, phase: 'done', result: 'ok', reason: 'ready-without-port', pid: reusedIdentity.pid,
  hostPid: reusedIdentity.parentPid, helperIdentity: reusedIdentity, helperVerified: true,
  startedAt: new Date().toISOString(), stages: { launch: 1000 },
}))
const correctedStatus = await exitedPending.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(correctedStatus.body.restartOp.result, 'ok', 'a late ok record corrects the premature unknown')
assert.equal(correctedStatus.body.restartOp.reason, 'ready-without-port')
assert.equal(correctedStatus.body.restartOp.busy, false)
results.push({ case: 'late-terminal-record-corrects-helper-exited-unknown', passed: true })

// 2026-11-10 审查 R07：二读只认显式终态。result 缺失/非法时不得当作可采纳的终态。
const invalidResultId = 'invalid-result-while-helper-exited'
files.set(missingRestart.module.namespace.__test.opFileOf(invalidResultId), JSON.stringify({
  id: invalidResultId, schema: 1, phase: 'verify', pid: reusedIdentity.pid,
  hostPid: reusedIdentity.parentPid, helperIdentity: reusedIdentity, helperVerified: true,
  startedAt: new Date().toISOString(), stages: {},
}))
const invalidResultHost = await boot({ restartId: invalidResultId, processList: [{ ...reusedIdentity, createdAt: '2026-10-22T00:01:00.000Z' }] })
const invalidResultStatus = await invalidResultHost.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(invalidResultStatus.body.restartOp.result, 'unknown', 'a result-less record is not adopted as terminal')
assert.equal(invalidResultStatus.body.restartOp.reason, 'helper-exited')
assert.equal(invalidResultStatus.body.restartOp.busy, false, 'the operation is released, not stuck pending')
results.push({ case: 'result-less-record-falls-back-to-helper-exited-unknown', passed: true })

// 2026-11-14 P7：OP_STAGES 白名单放行 readyWait、滤除未知键；旧记录（无 readyWait）照常可读。
const stagesFilterId = 'stages-filter'
files.set(missingRestart.module.namespace.__test.opFileOf(stagesFilterId), JSON.stringify({
  id: stagesFilterId, schema: 1, phase: 'done', result: 'ok', reason: null, pid: 777,
  hostPid: 200, helperIdentity: reusedIdentity, helperVerified: true,
  startedAt: new Date().toISOString(), stages: { verify: 5, readyWait: 7, bogus: 9 },
}))
const stagesFilterHost = await boot({ restartId: stagesFilterId, processList: [{ ...reusedIdentity, createdAt: '2026-10-22T00:01:00.000Z' }] })
const stagesFilterStatus = await stagesFilterHost.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
const stagesOut = stagesFilterStatus.body.restartOp.stages
assert.equal(stagesOut.readyWait, 7, 'readyWait passes the OP_STAGES whitelist')
assert.equal(stagesOut.verify, 5, 'old records without readyWait stay readable')
assert.equal(Object.hasOwn(stagesOut, 'bogus'), false, 'unknown stage keys are filtered from the summary')
results.push({ case: 'op-stages-whitelist-adds-ready-wait-and-filters-unknown', passed: true })

// 2026-11-14 ADR：入口开关落宿主设置文件（强杀不丢）。entry-<key>=1|0 写 settings.entries，
// status 经 readEntries 合并回读；非法值 400。
const entryStore = await boot({ restartId: 'entry-store' })
const entryPost = await entryStore.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?entry-footer=0')
assert.equal(entryPost.status, 200, 'entry POST is accepted')
assert.equal(entryPost.body.ok, true)
assert.equal(entryPost.body.entries.footer, false, 'the posted entry is echoed back merged')
const entrySettings = JSON.parse(files.get(profileSettingsPath))
assert.equal(entrySettings.entries.footer, false, 'the entry lands in the profile settings file (survives hard kills)')
const entryStatus = await entryStore.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(entryStatus.body.entries.footer, false, 'status reflects the stored entry override')
const entryBad = await entryStore.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?entry-footer=2')
assert.equal(entryBad.status, 400, 'a non-0/1 entry value is rejected')
assert.equal(entryStatus.body.entriesStored, true, 'entriesStored flips true once an override exists')
// 迁移缺口：干净的 profile 上 entriesStored 必须是 false（客户端据此自迁移旧缓存）。
files.delete(profileSettingsPath) // 共享 stateDir：先清掉前面用例写入的 settings 再建「干净」boot
const freshEntries = await boot({ restartId: 'entries-fresh' })
const freshStatus = await freshEntries.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(freshStatus.body.entriesStored, false, 'a clean profile reports entriesStored=false')
// hideContact：同库迁移的隐藏反馈开关（落盘 + status 回读 + 非法值 400）。
const hidePost = await entryStore.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?hideContact=1')
assert.equal(hidePost.status, 200, 'hideContact POST is accepted')
assert.equal(hidePost.body.hideContact, true)
const hideSettings = JSON.parse(files.get(profileSettingsPath))
assert.equal(hideSettings.hideContact, true, 'hideContact lands in the settings file')
const hideStatus = await entryStore.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(hideStatus.body.hideContact, true, 'status reflects the stored hideContact')
const hideBad = await entryStore.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?hideContact=2')
assert.equal(hideBad.status, 400, 'a non-0/1 hideContact value is rejected')
// 2026-12-19：隐藏右下角「NodeJS 诊断」按钮的开关（落盘 + status 回读 + 非法值与混写 400）。
const inspectorPost = await entryStore.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?hideNodeInspector=1')
assert.equal(inspectorPost.status, 200, 'hideNodeInspector POST is accepted')
assert.equal(inspectorPost.body.hideNodeInspector, true)
assert.equal(inspectorPost.body.hideNodeInspectorStored, true)
const inspectorSettings = JSON.parse(files.get(profileSettingsPath))
assert.equal(inspectorSettings.hideNodeInspector, true, 'hideNodeInspector lands in the settings file')
assert.equal(inspectorSettings.hideContact, true, 'saving it keeps the existing switches')
const inspectorStatus = await entryStore.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(inspectorStatus.body.hideNodeInspector, true, 'status reflects the stored hideNodeInspector')
assert.equal(inspectorStatus.body.hideNodeInspectorStored, true)
const inspectorBad = await entryStore.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?hideNodeInspector=2')
assert.equal(inspectorBad.status, 400, 'a non-0/1 hideNodeInspector value is rejected')
const inspectorMixed = await entryStore.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?hideNodeInspector=0&hideContact=0')
assert.equal(inspectorMixed.status, 400, 'hideNodeInspector cannot be mixed with another key in one request')
assert.equal((await entryStore.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body.hideNodeInspector, true, 'a rejected mixed write changes nothing')
results.push({ case: 'entry-switches-persist-to-profile-settings-file', passed: true })

// 2026-12-25：ignoreSubagents 开关（默认开、落盘、/status 回读、非法/混写 400、守卫与等待/interrupted 一致）。
{
  files.delete(profileSettingsPath)
  let rootBusy = false
  let subagentBusy = true
  let globalJob = false
  const subHost = await boot({
    restartId: null,
    fakeHelper: true,
    agentsList: () => [
      ...(subagentBusy ? [{ id: 'memu-maintenance-1', status: 'running', session: { id: 'memu-maintenance-1', header: { origin: 'subagent' } }, inbox: { nextTurn: ['m'], nextStep: [] } }] : []),
      { id: 'root-1', status: rootBusy ? 'running' : 'idle', session: { id: 'root-1', header: {} }, inbox: { nextTurn: [], nextStep: [] } },
    ],
    jobsList: (agentId) => (agentId === undefined && globalJob ? [{ id: 'j-global', status: 'running', label: '构建任务' }] : []),
  })
  const stDefault = (await subHost.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(stDefault.ignoreSubagents, true, 'ignoreSubagents defaults ON')
  assert.equal(stDefault.ignoreSubagentsStored, false, 'ignoreSubagentsStored is false before first write')
  assert.equal(stDefault.guard.active, false, 'default ON ignores hidden subagent')
  assert.equal(stDefault.guard.tasks.turns, 0)
  // 普通会话或全局任务不受影响
  rootBusy = true; globalJob = true
  const stMixed = (await subHost.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(stMixed.guard.active, true)
  assert.equal(stMixed.guard.tasks.turns, 1, 'only root session counted when ignoreSubagents is ON')
  assert.equal(stMixed.guard.tasks.jobs, 1, 'global job still counted when ignoreSubagents is ON')
  rootBusy = false; globalJob = false
  // 非法值与混写一律 400 且不改文件
  assert.equal((await subHost.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?ignoreSubagents=2')).status, 400)
  assert.equal((await subHost.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?ignoreSubagents=0&hideContact=0')).status, 400)
  assert.equal((await subHost.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?hideNodeInspector=0&ignoreSubagents=0')).status, 400)
  assert.equal((await subHost.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?entry-panel=1&ignoreSubagents=0')).status, 400)
  assert.equal((await subHost.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?ignoreSubagents=0&countdown=10')).status, 400, 'mixed write with countdown must not silently drop countdown')
  assert.equal((await subHost.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?hideNodeInspector=1&enabled=0')).status, 400, 'mixed write with enabled must be rejected')
  assert.equal((await subHost.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?hideContact=1&warnExpire=20')).status, 400, 'mixed write with warnExpire must be rejected')
  assert.equal((await subHost.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?entry-panel=1&countdown=5')).status, 400, 'mixed entry + countdown must be rejected')
  assert.equal((await subHost.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?ignoreSubagents=0&ignoreSubagents=1')).status, 400, 'duplicate ignoreSubagents param must be rejected')
  assert.equal((await subHost.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body.ignoreSubagents, true)
  // 关闭后立即落盘并在 /status 和非强制 /restart 守卫生效
  const offPost = await subHost.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?ignoreSubagents=0')
  assert.equal(offPost.status, 200)
  assert.equal(offPost.body.ignoreSubagents, false)
  assert.equal(offPost.body.ignoreSubagentsStored, true)
  assert.equal(JSON.parse(files.get(profileSettingsPath)).ignoreSubagents, false)
  const diagOff = await subHost.request('/dsh-desktop-restart/api/diagnostics', 'GET', '/dsh-desktop-restart/api/diagnostics')
  assert.match(String(diagOff.body.text ?? ''), /忽略隐藏后台子代理: 关/u, 'diagnostics summary reports ignoreSubagents=false')
  const stOff = (await subHost.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(stOff.ignoreSubagents, false)
  assert.equal(stOff.ignoreSubagentsStored, true)
  assert.equal(stOff.guard.active, true, 'OFF counts hidden subagent')
  assert.equal(stOff.guard.tasks.turns, 1)
  assert.equal(stOff.guard.tasks.queued, 1)
  const waitOff = (await subHost.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart')).body
  assert.equal(waitOff.waiting, true, 'OFF enters waiting on hidden subagent')
  await subHost.request('/dsh-desktop-restart/api/restart', 'POST', `/dsh-desktop-restart/api/restart?cancelWait=1&request=${encodeURIComponent(waitOff.restartRequest.id)}`)
  // 强制重启时 captureInterrupted() 按开关记录或忽略 subagent
  const opBeforeOff = new Set([...files.keys()].filter(k => k.includes('\\op-')))
  const forceOff = await subHost.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart?force=1&now=1')
  assert.equal(forceOff.status, 202)
  const opFileOff = [...files.keys()].find(k => k.includes('\\op-') && !opBeforeOff.has(k))
  assert.ok(opFileOff, 'force restart writes op record')
  assert.equal(JSON.parse(files.get(opFileOff)).interrupted?.turns, 1, 'OFF records subagent in interrupted summary')
  for (const d of subHost.disposers) d()
  // 重新开启后不再拦人、也不计入 interrupted
  const subHostOn = await boot({
    restartId: null,
    fakeHelper: true,
    agentsList: () => [{ id: 'memu-maintenance-2', status: 'running', session: { id: 'memu-maintenance-2', header: { origin: 'subagent' } }, inbox: { nextTurn: ['m'], nextStep: [] } }],
  })
  const onPost = await subHostOn.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?ignoreSubagents=1')
  assert.equal(onPost.status, 200)
  assert.equal(onPost.body.ignoreSubagents, true)
  const opBeforeOn = new Set([...files.keys()].filter(k => k.includes('\\op-')))
  const forceOn = await subHostOn.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart?force=1&now=1')
  assert.equal(forceOn.status, 202)
  const opFileOn = [...files.keys()].find(k => k.includes('\\op-') && !opBeforeOn.has(k))
  assert.ok(opFileOn, 'force restart writes op record when ON')
  assert.equal(JSON.parse(files.get(opFileOn)).interrupted ?? null, null, 'ON omits hidden subagent from interrupted summary')
  for (const d of subHostOn.disposers) d()
  results.push({ case: 'ignore-subagents-toggle-and-guard-consistency', passed: true })
}

// 2026-11-15 B3：prefs 写入合同收紧 —— 未知键/entry-command/混合请求/坏 JSON 一律 400；
// entriesImport 只填宿主尚未保存的键（重复导入安全）；hideContactImport 在已存时被忽略。
files.delete(profileSettingsPath)
const freshImport = await boot({ restartId: 'entries-import-fresh' })
const importBad = await freshImport.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?entriesImport=%7Bbroken')
assert.equal(importBad.status, 400, 'a broken entriesImport payload is rejected')
const importCmd = await freshImport.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?entry-command=1')
assert.equal(importCmd.status, 400, 'entry-command is not writable (config-owned)')
const importUnknown = await freshImport.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?entry-bogus=1')
assert.equal(importUnknown.status, 400, 'unknown entry keys are rejected, not ignored')
const importMixed = await freshImport.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?entry-panel=1&entry-footer=0')
assert.equal(importMixed.status, 400, 'two entry keys in one request are rejected')
const importMixHide = await freshImport.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?entry-panel=1&hideContact=0')
assert.equal(importMixHide.status, 400, 'entry + hideContact in one request is rejected')
const importMixInspector = await freshImport.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?entry-panel=1&hideNodeInspector=0')
assert.equal(importMixInspector.status, 400, 'entry + hideNodeInspector in one request is rejected')
const importFirst = await freshImport.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?entriesImport=' + encodeURIComponent(JSON.stringify({ panel: false, footer: true, bogus: true })) + '&hideContactImport=0')
assert.equal(importFirst.status, 400, 'an unknown key inside the import payload is rejected')
const importOk = await freshImport.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?entriesImport=' + encodeURIComponent(JSON.stringify({ panel: false, footer: true })) + '&hideContactImport=0')
assert.equal(importOk.status, 200, 'the import is accepted')
assert.equal(JSON.parse(files.get(profileSettingsPath)).entries.panel, false, 'imported entries land in the settings file')
assert.equal(JSON.parse(files.get(profileSettingsPath)).hideContact, false, 'hideContactImport lands when not yet stored')
const importSecond = await freshImport.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?entriesImport=' + encodeURIComponent(JSON.stringify({ panel: true })) + '&hideContactImport=1')
assert.equal(importSecond.status, 200)
assert.equal(JSON.parse(files.get(profileSettingsPath)).entries.panel, false, 'a repeated import never overwrites already-saved keys')
assert.equal(JSON.parse(files.get(profileSettingsPath)).hideContact, false, 'hideContactImport is ignored once stored')
assert.equal(importSecond.body.hideContactStored, true)
const emptyStored = await boot({ restartId: 'entries-empty-stored' })
files.set(profileSettingsPath, JSON.stringify({ entries: {} }))
const emptyStatus = await emptyStored.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(emptyStatus.body.entriesStored, false, 'an empty entries object still means not-yet-migrated')
results.push({ case: 'prefs-import-contract-is-strict-and-idempotent', passed: true })

const invalidIdentityId = 'invalid-helper-created-at'
const invalidIdentity = { ...reusedIdentity, pid: 781, createdAt: 'not-a-date' }
files.set(missingRestart.module.namespace.__test.opFileOf(invalidIdentityId), JSON.stringify({
  id: invalidIdentityId, schema: 1, phase: 'unknown', result: 'unknown', pid: invalidIdentity.pid,
  hostPid: invalidIdentity.parentPid, helperIdentity: invalidIdentity, helperVerified: true,
  startedAt: new Date().toISOString(), stages: {},
}))
const invalidIdentityHost = await boot({ restartId: invalidIdentityId, processList: [] })
const invalidIdentityStatus = await invalidIdentityHost.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(invalidIdentityStatus.body.restartOp.helperAlive, null)
assert.equal(invalidIdentityStatus.body.restartOp.helperVerified, false)
assert.equal(invalidIdentityStatus.body.restartOp.busy, true)
results.push({ case: 'invalid-helper-created-at-cannot-prove-exit', passed: true })

const missingParentId = 'missing-helper-parent-identity'
const missingParentIdentity = { pid: 782, parentPid: undefined, path: exe, createdAt: new Date().toISOString() }
files.set(missingRestart.module.namespace.__test.opFileOf(missingParentId), JSON.stringify({
  id: missingParentId, schema: 1, phase: 'unknown', result: 'unknown', pid: missingParentIdentity.pid,
  hostPid: undefined, helperIdentity: missingParentIdentity, helperVerified: true,
  startedAt: new Date().toISOString(), stages: {},
}))
const missingParentHost = await boot({ restartId: missingParentId, processList: [] })
const missingParentStatus = await missingParentHost.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(missingParentStatus.body.restartOp.helperAlive, null)
assert.equal(missingParentStatus.body.restartOp.helperVerified, false)
assert.equal(missingParentStatus.body.restartOp.busy, true)
results.push({ case: 'missing-helper-parent-identity-cannot-prove-exit', passed: true })

// ── 2026-11-03 issue #5：身份证据拿不到时的长期卡死必须能自动回收 ───────────
//
// 真机 11-03 的现场：记录停在 unknown/ready-unconfirmed，helper 进程早已退出，
// 但下次身份查询拿不到 verified 证据（进程表里没有它 → verified===false），
// 于是 busy 永远 true，标题栏与所有入口全部点不动。
{
  const stuckId = 'stuck-unknown-reclaimable'
  // 身份**不完整**（createdAt 非法）：helperProcessState 只能给出
  // alive=null / verified=false —— 这正是真机卡死的形态。用完整身份会让
  // 旧代码走 helper-exited 路径自己解锁，就测不到新回收通道了。
  const stuckHelper = { pid: 791, parentPid: 200, path: exe, commandLine: 'helper.cjs', createdAt: 'not-a-date' }
  // 操作发生在 3 小时前（远超 30 分钟回收时限），新宿主 792 仍活着，helper 791 已不在表里。
  const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60_000).toISOString()
  files.set(missingRestart.module.namespace.__test.opFileOf(stuckId), JSON.stringify({
    id: stuckId, schema: 1, phase: 'unknown', result: 'unknown', reason: 'ready-unconfirmed',
    pid: stuckHelper.pid, hostPid: stuckHelper.parentPid, helperIdentity: stuckHelper,
    startedAt: threeHoursAgo, stages: {}, readyHostPid: 792,
  }))
  const reclaimHost = await boot({
    restartId: stuckId,
    processList: [{ pid: 792, parentPid: 1, path: exe, commandLine: '"app.exe" --expose-internals', createdAt: threeHoursAgo }],
  })
  const reclaimStatus = await reclaimHost.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
  assert.equal(reclaimStatus.body.restartOp.busy, false, 'issue #5: 超时且新实例存活、helper 不在表里时必须解锁')
  assert.equal(reclaimStatus.body.restartOp.result, 'unknown', 'issue #5: 回收后仍如实报告结果未知')
  const reclaimRetry = await reclaimHost.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart')
  assert.notEqual(reclaimRetry.status, 409, 'issue #5: 解锁后重启请求不应再被 busy 挡回 409')
  results.push({ case: 'issue5-stuck-unknown-reclaimed-after-deadline', passed: true })
}
{
  // 同样卡着，但才过了 5 分钟 —— 不到回收时限，必须继续锁。
  // 注意：这里必须让「身份不可验证」成立（helperIdentity 不完整 → alive=null,
  // verified=false），否则会走原有的 helper-exited 路径直接解锁，测不到回收时限。
  const earlyId = 'stuck-unknown-too-early'
  const earlyIdentity = { pid: 793, parentPid: 200, path: exe, commandLine: 'helper.cjs', createdAt: 'not-a-date' }
  files.set(missingRestart.module.namespace.__test.opFileOf(earlyId), JSON.stringify({
    id: earlyId, schema: 1, phase: 'unknown', result: 'unknown', reason: 'ready-unconfirmed',
    pid: earlyIdentity.pid, hostPid: earlyIdentity.parentPid, helperIdentity: earlyIdentity,
    startedAt: new Date(Date.now() - 5 * 60_000).toISOString(), stages: {}, readyHostPid: 794,
  }))
  const earlyHost = await boot({
    restartId: earlyId,
    processList: [{ pid: 794, parentPid: 1, path: exe, commandLine: '"app.exe" --expose-internals', createdAt: new Date(Date.now() - 5 * 60_000).toISOString() }],
  })
  const earlyStatus = await earlyHost.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
  assert.equal(earlyStatus.body.restartOp.busy, true, 'issue #5: 未到回收时限不得解锁')
  results.push({ case: 'issue5-before-deadline-stays-locked', passed: true })
}
{
  // helper 仍在进程表里 —— 可能是另一个操作还在跑，绝不能回收。
  // 身份用不完整形式，确保走回收判定而非 helper-exited 路径。
  const busyHelperId = 'stuck-unknown-helper-still-alive'
  const liveHelper = { pid: 795, parentPid: 200, path: exe, commandLine: 'helper.cjs', createdAt: 'not-a-date' }
  const longAgo = new Date(Date.now() - 3 * 60 * 60_000).toISOString()
  files.set(missingRestart.module.namespace.__test.opFileOf(busyHelperId), JSON.stringify({
    id: busyHelperId, schema: 1, phase: 'unknown', result: 'unknown', reason: 'ready-unconfirmed',
    pid: liveHelper.pid, hostPid: liveHelper.parentPid, helperIdentity: liveHelper,
    startedAt: longAgo, stages: {}, readyHostPid: 796,
  }))
  const busyHelperHost = await boot({
    restartId: busyHelperId,
    processList: [
      { ...liveHelper },
      { pid: 796, parentPid: 1, path: exe, commandLine: '"app.exe" --expose-internals', createdAt: longAgo },
    ],
  })
  const busyHelperStatus = await busyHelperHost.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
  assert.equal(busyHelperStatus.body.restartOp.busy, true, 'issue #5: helper 仍在进程表里时不得回收')
  results.push({ case: 'issue5-live-helper-stays-locked', passed: true })
}

// ── 2026-11-03 独立审查：三条补充路径（P0/P1）──────────────────────────────
//
// 真机 11-03 事故的形态：回执齐全（readyHostPid 在），但进程表读不到
// （火绒拦 PowerShell）→ alive 只能是 null → 永久 busy。此时 readyHostPid
// 是否存根本不重要，缺的是「helper 还在不在」的另一条判据。
{
  const deadByProbeId = 'probe-esrch-reclaims'
  const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60_000).toISOString()
  files.set(missingRestart.module.namespace.__test.opFileOf(deadByProbeId), JSON.stringify({
    id: deadByProbeId, schema: 1, phase: 'unknown', result: 'unknown', reason: 'ready-unconfirmed',
    pid: 811, hostPid: 200,
    helperIdentity: { pid: 811, parentPid: 200, path: exe, commandLine: 'helper.cjs', createdAt: 'not-a-date' },
    startedAt: threeHoursAgo, stages: {},
    // 注意：回执齐全（事故记录就是这样），但进程表读不到。
    readyHostPid: 812, hostReadyAt: threeHoursAgo, clientReadyAt: threeHoursAgo,
  }))
  const deadByProbeHost = await boot({
    restartId: deadByProbeId,
    processQueryFails: true,   // 模拟火绒拦掉 PowerShell
    deadLockPid: 811,          // 信号 0 探测 → ESRCH
  })
  const deadByProbeStatus = await deadByProbeHost.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
  assert.equal(deadByProbeStatus.body.restartOp.busy, false, 'P0: 进程表读不到时用信号 0 后备，ESRCH 必须解锁')
  results.push({ case: 'p0-signal0-esrch-reclaims-without-process-table', passed: true })
}
{
  // 反向：信号 0 探测成功（可能还活着）→ 必须保持锁定。
  const aliveByProbeId = 'probe-present-keeps-locked'
  const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60_000).toISOString()
  files.set(missingRestart.module.namespace.__test.opFileOf(aliveByProbeId), JSON.stringify({
    id: aliveByProbeId, schema: 1, phase: 'unknown', result: 'unknown', reason: 'ready-unconfirmed',
    pid: 813, hostPid: 200,
    helperIdentity: { pid: 813, parentPid: 200, path: exe, commandLine: 'helper.cjs', createdAt: 'not-a-date' },
    startedAt: threeHoursAgo, stages: {}, readyHostPid: 814,
  }))
  const aliveByProbeHost = await boot({
    restartId: aliveByProbeId,
    processQueryFails: true,
    fakeHelper: true,          // 信号 0 探测成功 = 该 pid 上有进程
  })
  const aliveByProbeStatus = await aliveByProbeHost.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
  assert.equal(aliveByProbeStatus.body.restartOp.busy, true, 'P0: 信号 0 探测成功时必须保持锁定（错向安全）')
  results.push({ case: 'p0-signal0-present-stays-locked', passed: true })
}
{
  // P1 子场景 (a)：helper 在第一次写记录之前就死了 → 记录里 pid 为 null。
  // 依据 helper 的契约「第一笔写不进去就退出且不碰任何进程」，解锁无风险。
  const pidNullId = 'pid-null-early-death'
  const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60_000).toISOString()
  files.set(missingRestart.module.namespace.__test.opFileOf(pidNullId), JSON.stringify({
    id: pidNullId, schema: 1, phase: 'scheduled', result: 'pending',
    pid: null, hostPid: 200, startedAt: threeHoursAgo, stages: {},
  }))
  const pidNullHost = await boot({ restartId: pidNullId, processList: [] })
  const pidNullStatus = await pidNullHost.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
  assert.equal(pidNullStatus.body.restartOp.busy, false, 'P1: pid 从未写入且超龄时必须解锁')
  results.push({ case: 'p1-pid-null-early-death-reclaims', passed: true })
}
{
  // P1 子场景 (a) 反向：pid 为 null 但身份残留 → 数据异常，不回收。
  const pidNullIdentityId = 'pid-null-with-identity'
  const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60_000).toISOString()
  files.set(missingRestart.module.namespace.__test.opFileOf(pidNullIdentityId), JSON.stringify({
    id: pidNullIdentityId, schema: 1, phase: 'scheduled', result: 'pending',
    pid: null, hostPid: 200, startedAt: threeHoursAgo, stages: {},
    helperIdentity: { pid: 815, parentPid: 200, path: exe, commandLine: 'helper.cjs', createdAt: threeHoursAgo },
  }))
  const pidNullIdentityHost = await boot({ restartId: pidNullIdentityId, processList: [] })
  const pidNullIdentityStatus = await pidNullIdentityHost.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
  assert.equal(pidNullIdentityStatus.body.restartOp.busy, true, 'P1: pid 缺失但身份残留属数据异常，不得回收')
  results.push({ case: 'p1-pid-null-with-identity-stays-locked', passed: true })
}
{
  // P1 子场景 (a) 旁证：restart.lock 里还有活着的持有者 → 可能有迟醒 helper，不回收。
  const lockAliveId = 'pid-null-lock-alive'
  const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60_000).toISOString()
  files.set(missingRestart.module.namespace.__test.opFileOf(lockAliveId), JSON.stringify({
    id: lockAliveId, schema: 1, phase: 'scheduled', result: 'pending',
    pid: null, hostPid: 200, startedAt: threeHoursAgo, stages: {},
  }))
  files.set(stateDir + '\\restart.lock', JSON.stringify({ pid: 816, at: threeHoursAgo, token: lockAliveId }))
  const lockAliveHost = await boot({ restartId: lockAliveId, processList: [], fakeHelper: true })
  const lockAliveStatus = await lockAliveHost.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
  assert.equal(lockAliveStatus.body.restartOp.busy, true, 'P1: 重启锁仍被活进程持有时不得回收')
  // 这条用例故意写了一个 pid 816 的锁（夹具的自动清理只认 200/901），必须自己收尾，
  // 否则会污染后面所有涉及跨实例锁的用例。
  files.delete(stateDir + '\\restart.lock')
  results.push({ case: 'p1-pid-null-live-lock-stays-locked', passed: true })
}

const incompleteActualId = 'incomplete-current-helper-row'
const incompleteActualIdentity = { ...reusedIdentity, pid: 783 }
files.set(missingRestart.module.namespace.__test.opFileOf(incompleteActualId), JSON.stringify({
  id: incompleteActualId, schema: 1, phase: 'unknown', result: 'unknown', pid: incompleteActualIdentity.pid,
  hostPid: incompleteActualIdentity.parentPid, helperIdentity: incompleteActualIdentity, helperVerified: true,
  startedAt: new Date().toISOString(), stages: {},
}))
const incompleteActual = await boot({ restartId: incompleteActualId, processList: [{ ...incompleteActualIdentity, path: null }] })
const incompleteActualStatus = await incompleteActual.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(incompleteActualStatus.body.restartOp.helperAlive, null)
assert.equal(incompleteActualStatus.body.restartOp.helperVerified, false)
assert.equal(incompleteActualStatus.body.restartOp.busy, true)
results.push({ case: 'incomplete-actual-cim-identity-cannot-prove-exit', passed: true })

const queryFailId = 'helper-query-failure'
const queryFailIdentity = { ...reusedIdentity, pid: 778, createdAt: '2026-10-22T00:00:00.000Z' }
files.set(missingRestart.module.namespace.__test.opFileOf(queryFailId), JSON.stringify({
  id: queryFailId, schema: 1, phase: 'verify', result: 'pending', pid: queryFailIdentity.pid,
  hostPid: queryFailIdentity.parentPid, helperIdentity: queryFailIdentity, helperVerified: true,
  startedAt: new Date(Date.now() - 300000).toISOString(), stages: {},
}))
const queryFail = await boot({ restartId: queryFailId, processQueryFails: true })
const queryFailStatus = await queryFail.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(queryFailStatus.body.restartOp.result, 'unknown')
assert.equal(queryFailStatus.body.restartOp.helperAlive, null)
assert.equal(queryFailStatus.body.restartOp.helperVerified, false)
assert.equal(queryFailStatus.body.restartOp.busy, true)
results.push({ case: 'cim-query-failure-keeps-operation-locked-as-unknown', passed: true })

const liveId = 'verified-live-helper'
const liveIdentity = { ...reusedIdentity, pid: 779 }
files.set(missingRestart.module.namespace.__test.opFileOf(liveId), JSON.stringify({
  id: liveId, schema: 1, phase: 'verify', result: 'pending', pid: liveIdentity.pid,
  hostPid: liveIdentity.parentPid, helperIdentity: liveIdentity, helperVerified: true,
  startedAt: new Date().toISOString(), stages: {},
}))
const liveHelper = await boot({ restartId: liveId, processList: [liveIdentity] })
const liveStatus = await liveHelper.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(liveStatus.body.restartOp.helperAlive, true)
assert.equal(liveStatus.body.restartOp.helperVerified, true)
assert.equal(liveStatus.body.restartOp.busy, true)
assert.equal((await liveHelper.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart')).status, 409)
results.push({ case: 'verified-live-helper-blocks-duplicate-restart', passed: true })

const terminalId = 'verified-terminal'
files.set(missingRestart.module.namespace.__test.opFileOf(terminalId), JSON.stringify({
  id: terminalId, schema: 1, phase: 'done', result: 'ok', pid: 780,
  hostPid: 200, helperVerified: true, startedAt: new Date().toISOString(), stages: {},
}))
const terminal = await boot({ restartId: terminalId })
const terminalStatus = await terminal.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(terminalStatus.body.restartOp.result, 'ok')
assert.equal(terminalStatus.body.restartOp.busy, false)
results.push({ case: 'terminal-result-is-not-busy', passed: true })

const noOpRecord = await boot({ restartId: null })
fakeSpawnCalls = 0
failOpWrites = true
const opWriteFailed = await noOpRecord.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart')
failOpWrites = false
assert.equal(opWriteFailed.status, 500)
assert.equal(opWriteFailed.body.error, '无法保存重启操作记录，未启动辅助进程')
assert.equal(fakeSpawnCalls, 0)
results.push({ case: 'initial-operation-write-failure-prevents-helper-spawn', passed: true })

const busyContract = await boot({ restartId: 'missing-record-busy-contract' })
const busyResponse = await busyContract.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(busyResponse.body.restartBusy, true)
assert.equal(busyResponse.body.restartBusy, busyResponse.body.restartOp.busy)
const idleContract = await boot({ restartId: null })
const idleResponse = await idleContract.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(idleResponse.body.restartBusy, false)
assert.equal(idleResponse.body.restartOp, null)
assert.equal((await terminal.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body.restartBusy, false)
results.push({ case: 'status-top-level-busy-matches-the-operation-or-idle-state', passed: true })

let fixtureNow = Date.now()
class FixtureDate extends Date {
  constructor(value) { super(value === undefined ? fixtureNow : value) }
  static now() { return fixtureNow }
}
const cacheId = 'helper-cache-across-ui-polls'
const cachedProcesses = [liveIdentity]
files.set(missingRestart.module.namespace.__test.opFileOf(cacheId), JSON.stringify({
  id: cacheId, schema: 1, phase: 'verify', result: 'pending', pid: liveIdentity.pid,
  hostPid: liveIdentity.parentPid, helperIdentity: liveIdentity,
  startedAt: new Date(fixtureNow).toISOString(), stages: {},
}))
const cachedHost = await boot({ restartId: cacheId, processList: cachedProcesses, clock: FixtureDate })
await cachedHost.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
fixtureNow += 2000
// 2026-11-04 r2 采纳：空表是「查询静默失败」的形态，不算「helper 不在」的证据。
// 表达「helper 真的退出了」要给一张**非空**但不含 helper 的表。
cachedProcesses.length = 0
cachedProcesses.push({ pid: 300, parentPid: 1, path: exe, commandLine: '"app.exe" --expose-internals', createdAt: new Date(fixtureNow).toISOString() })
const cachedResponse = await cachedHost.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(cachedHost.queryCount(), 1, 'one UI poll reuses the verified identity result')
assert.equal(cachedResponse.body.restartBusy, true, 'a cached live helper cannot release the lock')
fixtureNow += 1001
const freshResponse = await cachedHost.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(cachedHost.queryCount(), 2, 'identity is queried again after the short cache expires')
assert.equal(freshResponse.body.restartBusy, false, 'fresh proof of helper exit permits retry')
results.push({ case: 'identity-cache-spans-a-ui-poll-and-refreshes-after-three-seconds', passed: true })

const deadlineId = 'helper-cache-operation-deadline'
files.set(missingRestart.module.namespace.__test.opFileOf(deadlineId), JSON.stringify({
  id: deadlineId, schema: 1, phase: 'verify', result: 'pending', pid: liveIdentity.pid,
  hostPid: liveIdentity.parentPid, helperIdentity: liveIdentity,
  startedAt: new Date(fixtureNow - 238000).toISOString(), stages: {},
}))
const deadlineHost = await boot({ restartId: deadlineId, processList: [liveIdentity], clock: FixtureDate })
await deadlineHost.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
fixtureNow += 2001
const deadlineResponse = await deadlineHost.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
assert.equal(deadlineHost.queryCount(), 2, 'the cache never extends across the operation deadline')
assert.equal(deadlineResponse.body.restartOp.result, 'unknown')
assert.equal(deadlineResponse.body.restartBusy, true, 'timeout still cannot release a verified live helper')
results.push({ case: 'identity-cache-does-not-reuse-evidence-beyond-operation-deadline', passed: true })


{
  let now = Date.now()
  class WaitingClock extends Date {
    constructor(value) { super(value === undefined ? now : value) }
    static now() { return now }
  }
  const host = await boot({ restartId: null, clock: WaitingClock, commandsEnabled: true,
    agentsList: () => [{ id: 'fixture-running', status: 'running', inbox: { nextTurn: [], nextStep: [] } }],
  })
  const command = host.commands.get('restart-desktop')
  const statusPath = '/dsh-desktop-restart/api/status'
  const first = await command.handler({ rawInput: '/restart-desktop' })
  const firstStatus = await host.request(statusPath, 'GET', statusPath)
  const originalSince = firstStatus.body.waiting.since
  assert.equal(first.kind, 'success', 'a single command submits a normal waiting request')
  now += 60_000
  const repeated = await command.handler({ rawInput: '/restart-desktop' })
  const repeatedStatus = await host.request(statusPath, 'GET', statusPath)
  console.log(JSON.stringify({ case: 'F4', originalSince, repeatedSince: repeatedStatus.body.waiting.since, repeatedText: repeated.text }))
  assert.equal(repeatedStatus.body.waiting.since, originalSince, 'F4: repeating a normal command must preserve the original deadline')
  assert.doesNotMatch(first.text + repeated.text, /再次执行.*取消/u, 'F4: do not promise command-based cancellation')
  await host.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart?wait=1')
  assert.equal((await host.request(statusPath, 'GET', statusPath)).body.waiting.since, originalSince, 'graphical normal requests share the original deadline')
  const active = host.timers.filter(timer => timer.ms === 5000 && !timer.cancelled)
  assert.equal(active.length, 1, 'repeated requests retain one host waiting timer')
  now = Date.parse(originalSince) + 1_800_001
  active[0].fn()
  assert.equal((await host.request(statusPath, 'GET', statusPath)).body.waiting, null, 'the original deadline still cancels the waiting request')
  for (const dispose of host.disposers) dispose()
  results.push({ case: 'F4-repeated-normal-command-keeps-original-deadline-and-truthful-copy', passed: true })
}

const settle4a = async () => { await new Promise(resolve => setImmediate(resolve)) }
async function requestFixture4a({ known = true, sweepImpl = null, agentsList = null, jobsList = null, turnBoundaryOf = null, sessionTitle = null } = {}) {
  files.delete(stateDir+"\\restart.lock") // Prior isolated fixture helper has ended.
  let now = Date.now()
  let active = false
  class RequestClock extends Date { constructor(value) { super(value === undefined ? now : value) } static now() { return now } }
  files.set(profileSettingsPath, JSON.stringify({ countdown: 0 }))
  files.delete(`${profileDir}\\.plugin-manager\\run.json`)
  const host = await boot({ restartId: null, clock: RequestClock, knownTasks: known, fakeHelper: true, sweepImpl, turnBoundaryOf, sessionTitle,
    agentsList: agentsList ?? (() => active ? [{ id: 'busy-fixture', status: 'running', inbox: { nextTurn: [], nextStep: [] } }] : []),
    ...(jobsList === null ? {} : { jobsList }),
  })
  const advance = async ms => {
    const until = now + ms
    while (true) {
      await settle4a()
      const next = host.timers.filter(timer => !timer.cancelled && timer.at <= until).sort((a, b) => a.at - b.at)[0]
      if (!next) break
      now = next.at
      next.cancelled = true
      next.fn()
    }
    now = until
    await settle4a()
  }
  return { ...host, advance, clockNow: () => now, jump: ms => { now += ms }, setBusy: value => { active = value },
    setInstalling(value) { const path = `${profileDir}\\.plugin-manager\\run.json`; if (value) files.set(path, JSON.stringify({ pid: 987, grouped: false })); else files.delete(path) },
    status: async () => (await host.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body,
    post: query => host.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart' + (query ? '?' + query : '')),
    prefs: query => host.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?' + query),
  }
}
async function pausedFixture4a() {
  const host = await requestFixture4a()
  await host.prefs('countdown=5')
  await host.post('wait=1')
  await host.advance(1000)
  host.setBusy(true)
  await host.advance(1000)
  assert.equal((await host.status()).restartRequest?.state, 'paused', 'new work during countdown must pause')
  return host
}
const cases4a = [
  ['1', 'idle countdown zero immediately executes; unknown task state waits', async () => {
    const host = await requestFixture4a()
    const pending = host.post('wait=1')
    await settle4a()
    assert.equal((await host.status()).restartRequest?.state, 'executing')
    assert.equal(host.spawnCount(), 1)
    await host.advance(500)
    assert.equal((await pending).status, 202)
    const operation = (await host.status()).restartOp
    const operationPath = host.module.namespace.__test.opFileOf(operation.id)
    const record = JSON.parse(files.get(operationPath))
    files.set(operationPath, JSON.stringify({ ...record, result: 'ok', phase: 'done' }))
    const terminal = await host.status()
    assert.equal(terminal.restartRequest.state, 'terminal', 'the current request mirrors the operation terminal result')
    assert.equal(terminal.restartRequest.reason, 'ok')
    assert.equal(terminal.restartBusy, false)
    const unknown = await requestFixture4a({ known: false })
    await unknown.post('wait=1')
    await unknown.advance(60_000)
    assert.equal((await unknown.status()).restartRequest.state, 'waiting')
    assert.equal(unknown.spawnCount(), 0)
  }],
  ['2', 'five-second countdown and immutable request settings snapshot', async () => {
    const host = await requestFixture4a()
    await host.prefs('countdown=5')
    await host.post('wait=1')
    let state = (await host.status()).restartRequest
    assert.equal(state?.state, 'countdown')
    assert.equal(state.countdownRemainingMs, 5000)
    await host.prefs('countdown=0')
    await host.advance(4999)
    assert.equal(host.spawnCount(), 0)
    assert.equal((await host.status()).restartRequest.countdownRemainingMs, 1)
    await host.advance(1)
    assert.equal(host.spawnCount(), 1)
    assert.equal((await host.status()).restartRequest.state, 'executing')
  }],
  ['3', 'new work pauses once with one stable ask identifier', async () => {
    const host = await pausedFixture4a()
    const request = (await host.status()).restartRequest
    assert.ok(request.ask)
    assert.ok(request.pausedReason)
    await host.advance(20_000)
    assert.equal((await host.status()).restartRequest.ask, request.ask)
    assert.equal(host.spawnCount(), 0)
  }],
  ['4', 'unanswered pause never executes even after work becomes idle', async () => {
    const host = await pausedFixture4a()
    host.setBusy(false)
    await host.advance(15 * 60_000)
    assert.equal((await host.status()).restartRequest.state, 'paused')
    assert.equal(host.spawnCount(), 0)
  }],
  ['5', 'continue waits and restarts the full captured countdown without extending deadline', async () => {
    const host = await pausedFixture4a()
    const paused = (await host.status()).restartRequest
    await host.prefs('countdown=9')
    await host.post('choice=wait&ask=' + encodeURIComponent(paused.ask))
    assert.equal((await host.status()).restartRequest.state, 'waiting')
    host.setBusy(false)
    await host.advance(5000)
    const countdown = (await host.status()).restartRequest
    assert.equal(countdown.state, 'countdown')
    assert.equal(countdown.countdownRemainingMs, 5000)
    assert.equal(countdown.deadlineAt, paused.deadlineAt)
    await host.advance(4999)
    assert.equal(host.spawnCount(), 0)
    await host.advance(1)
    assert.equal(host.spawnCount(), 1)
  }],
  ['6', 'immediate restart rejects live installation and keeps the request paused', async () => {
    const host = await pausedFixture4a()
    host.setInstalling(true)
    const refusal = await host.post('choice=now&ask=' + (await host.status()).restartRequest.ask)
    assert.equal(refusal.status, 409)
    assert.equal(refusal.body.blocked, true)
    assert.equal(host.spawnCount(), 0)
    assert.equal((await host.status()).restartRequest.state, 'paused')
    host.setInstalling(false)
    const accepted = host.post('choice=now&ask=' + (await host.status()).restartRequest.ask)
    await settle4a()
    assert.equal((await host.status()).restartRequest.state, 'executing')
    assert.equal(host.spawnCount(), 1)
    assert.equal((await host.post('cancelWait=1&request=' + (await host.status()).restartRequest.id)).body.cancelled, false, 'execution is irrevocable')
    await host.advance(500)
    await accepted
  }],
  ['7', 'deadline cancels all pre-execution states and explicitly reports not executed', async () => {
    const host = await pausedFixture4a()
    await host.advance(1_800_001)
    const state = (await host.status()).restartRequest
    assert.equal(state.state, 'terminal')
    assert.equal(state.reason, 'deadline-expired')
    assert.equal(state.executed, false)
    assert.match(state.message, /未执行|没有执行/u)
    assert.equal(host.spawnCount(), 0)
    assert.equal((await host.post('choice=now')).status, 409)
  }],
  ['9', 'countdown preference rejects invalid values atomically', async () => {
    const host = await requestFixture4a()
    assert.equal((await host.prefs('countdown=5')).status, 200)
    for (const value of ['-1', '61', 'no-number', '', '1.5']) {
      const response = await host.prefs('countdown=' + encodeURIComponent(value) + '&enabled=1')
      assert.equal(response.status, 400, 'invalid countdown: ' + value)
      assert.equal((await host.status()).countdownSeconds, 5)
      assert.equal(JSON.parse(files.get(profileSettingsPath)).countdown, 5)
    }
  }],
  // ── 2026-10-29 warnExpire 设置项（客户端警告态过期时长的宿主侧读写）──
  ['10', 'warnExpire preference reads, writes, validates, and defaults to 15', async () => {
    const host = await requestFixture4a()
    // 默认值：status 暴露 15（未配置时）。
    assert.equal((await host.status()).warnExpireSeconds, 15)
    // 合法写入：5–60 整数。
    assert.equal((await host.prefs('warnExpire=30')).status, 200)
    assert.equal((await host.status()).warnExpireSeconds, 30)
    assert.equal(JSON.parse(files.get(profileSettingsPath)).warnExpire, 30)
    assert.equal((await host.prefs('warnExpire=5')).status, 200)
    assert.equal((await host.prefs('warnExpire=60')).status, 200)
    assert.equal((await host.status()).warnExpireSeconds, 60)
    // 越界/非整数：400 且不改变已存值（原子性）。
    for (const value of ['4', '61', '-5', 'no-number', '', '1.5']) {
      const response = await host.prefs('warnExpire=' + encodeURIComponent(value))
      assert.equal(response.status, 400, 'invalid warnExpire: ' + value)
      assert.equal((await host.status()).warnExpireSeconds, 60)
      assert.equal(JSON.parse(files.get(profileSettingsPath)).warnExpire, 60)
    }
    // 非法存量回落 15（写坏文件后读默认，宁可短不可永不过期）。
    files.set(profileSettingsPath, JSON.stringify({ warnExpire: 999 }))
    assert.equal((await host.status()).warnExpireSeconds, 15)
  }],
  ['guards', 'stale asks are refused; concurrent choices and normal submissions spawn one helper', async () => {
    const host = await pausedFixture4a()
    const ask = (await host.status()).restartRequest.ask
    assert.equal((await host.post('choice=wait&ask=stale')).status, 409)
    assert.equal((await host.status()).restartRequest.ask, ask)
    const results = await Promise.all([host.post('choice=now&ask=' + ask), host.post('choice=now&ask=' + ask), host.post('wait=1')])
    assert.deepEqual(results.map(result => result.status), [202, 409, 409])
    assert.equal(host.spawnCount(), 1)
    assert.equal((await host.post('cancelWait=1&request=' + (await host.status()).restartRequest.id)).body.cancelled, false)
  }],
  ['late-install', 'installation appearing at countdown end pauses safely without executing', async () => {
    const host = await requestFixture4a()
    await host.prefs('countdown=1')
    await host.post('wait=1')
    host.setInstalling(true)
    await host.advance(1000)
    const paused = (await host.status()).restartRequest
    assert.equal(paused.state, 'paused')
    assert.ok(paused.ask)
    host.setInstalling(false)
    await host.advance(60_000)
    assert.equal((await host.status()).restartRequest.ask, paused.ask)
    assert.equal(host.spawnCount(), 0)
  }],
  ['deadline-fields', 'deadline status expires waiting and countdown atomically with the legacy projection', async () => {
    for (const busy of [true, false]) {
      const host = await requestFixture4a()
      await host.prefs('countdown=60')
      host.setBusy(busy)
      await host.post('wait=1')
      assert.equal((await host.post('choice=wait')).status, 409, 'choices only apply to paused requests')
      host.jump(1_800_001)
      const status = await host.status()
      assert.equal(status.restartRequest.state, 'terminal')
      assert.equal(status.restartRequest.executed, false)
      assert.equal(status.waiting, null, 'legacy waiting must expire in the same response')
      assert.equal(status.restartRequest.countdownRemainingMs, null)
      assert.equal(host.spawnCount(), 0)
      assert.equal((await host.post('cancelWait=1&request=' + (await host.status()).restartRequest?.id)).body.cancelled, false)
    }
  }],
  // ── 2026-10-26 缺陷 1 回归（普通请求一律 waiting → countdown → executing）──
  // R0：用 0.4.4 宿主快照（真机当时在跑的代码）复现完整成因链：
  // 普通请求撞上运行中的任务 → 409+guard → 客户端 warn → 第二次点击带
  // force=1 → scheduleOnce 见 force 直接 spawn。倒计时形同虚设。
  // 这条用例在 0.4.4 上必须是「缺陷成立」，在 0.4.5 修复后用来钉住历史事实。
  ['R0', 'the 0.4.4 host reproduced the force shortcut: 409 then force spawns immediately', async () => {
    const host = await boot044()
    const restart = '/dsh-desktop-restart/api/restart'
    // 第一次：普通请求，任务在跑 → 409 + guard（这就是客户端 warn 态的来源）。
    const first = await host.request(restart, 'POST', restart)
    assert.equal(first.status, 409, 'R0: 0.4.4 returns 409 for a plain request while busy')
    assert.equal(first.body.guard.active, true, 'R0: the 409 carries the guard payload')
    // 第二次：客户端 warn 态二击发 force=1 → 0.4.4 直接 spawn，没有任何等待/倒计时。
    const second = host.request(restart, 'POST', restart + '?force=1')
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(host.spawnCount(), 1, 'R0: 0.4.4 force=1 spawns at once — countdown never ran')
    // helperAlive 第一轮探活（300ms timer）在 VM 里不会自己跑，手动烧掉；
    // kill 桩对 signal 0 放行，所以一轮就判活，202 随即返回。
    for (const timer of host.timers.filter(t => !t.cancelled && t.ms === 300)) { timer.cancelled = true; timer.fn() }
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    const response = await second
    assert.equal(response.status, 202, 'R0: 0.4.4 accepts the forced request immediately')
    for (const dispose of host.disposers) dispose()
  }],
  // R1：普通请求（无任何参数）空闲时也必须真的等满倒计时，5 秒内不得 spawn。
  ['R1', 'plain idle request still waits the full five-second countdown', async () => {
    const host = await requestFixture4a()
    await host.prefs('countdown=5')
    // 不带 wait=1 的「普通」请求：点重启时若有任务会 409（0.4.4）或直接
    // 挂等待（0.4.5），客户端第二次确认点击发的就是这种裸 POST。
    const response = host.post('')
    await settle4a()
    const state = (await host.status()).restartRequest
    assert.equal(state?.state, 'countdown', 'R1: plain request must enter countdown, not execute')
    assert.equal(state.countdownRemainingMs, 5000, 'R1: full countdown from the captured setting')
    await host.advance(4_900)
    assert.equal(host.spawnCount(), 0, 'R1: 4.9s in, no helper may be spawned')
    assert.notEqual((await host.status()).restartRequest.state, 'executing')
    await host.advance(100)
    assert.equal(host.spawnCount(), 1, 'R1: only at 5.0s does execution start')
    assert.equal((await host.status()).restartRequest.state, 'executing')
    await host.advance(500)
    await response
  }],
  // R2：有任务在跑时普通请求必须 202 + waiting（不是 409，更不是 executing）。
  ['R2', 'busy plain request returns 202 waiting and executes only after idle plus countdown', async () => {
    const host = await requestFixture4a()
    await host.prefs('countdown=5')
    host.setBusy(true)
    const response = await host.post('')
    assert.equal(response.status, 202, 'R2: a plain request while busy must be accepted (202), never 409')
    assert.equal(response.body.waiting, true, 'R2: acceptance means waiting')
    let state = (await host.status()).restartRequest
    assert.equal(state.state, 'waiting', 'R2: busy request parks in waiting')
    assert.equal(host.spawnCount(), 0, 'R2: nothing executes while work runs')
    // 任务还没结束：等 5 秒也仍在 waiting，不进 countdown。
    await host.advance(5_000)
    state = (await host.status()).restartRequest
    assert.equal(state.state, 'waiting', 'R2: still waiting while the turn runs')
    // 任务结束：要等下一轮 5 秒轮询核实空闲后才进 countdown，再等满 5 秒执行。
    host.setBusy(false)
    await host.advance(5_000)
    state = (await host.status()).restartRequest
    assert.equal(state.state, 'countdown', 'R2: countdown begins once idle is verified')
    await host.advance(4_999)
    assert.equal(host.spawnCount(), 0, 'R2: 4.999s into countdown, still no spawn')
    await host.advance(1)
    assert.equal(host.spawnCount(), 1, 'R2: executes at the full 5s mark')
    await host.advance(500)
  }],
  // R3：显式立即重启。now=1 单独出现不算「已确认」；force=1 单独出现也不算
  // （0.4.5 缺陷：客户端 warn 二击只带 force=1，宿主就直接执行了）；
  // 只有 force=1&now=1（来自「仍要重启 / 立即重启」的显式动作）才跳过
  // waiting/countdown；安装中照样硬拒绝。
  ['R3', 'explicit now skips waiting and countdown; bare now or force is refused; installs stay hard-blocked', async () => {
    const host = await requestFixture4a()
    await host.prefs('countdown=5')
    host.setBusy(true)
    // 裸 now=1（未确认）：不得跳过等待 —— 必须还回 waiting。
    const bare = await host.post('now=1')
    assert.equal(bare.status, 202, 'R3: bare now is still an accepted waiting request')
    assert.equal(bare.body.restartRequest.state, 'waiting', 'R3: bare now must not jump the queue')
    await host.post('cancelWait=1&request=' + bare.body.restartRequest.id)
    // 裸 force=1（客户端 warn 态二击的形状）：同样不得跳过等待/倒计时。
    // 这正是「双击确认 == 立即重启」缺陷的宿主侧入口。
    const warnConfirm = await host.post('force=1')
    assert.equal(warnConfirm.status, 202, 'R3: bare force must be accepted as a normal waiting request')
    assert.equal(warnConfirm.body.restartRequest.state, 'waiting', 'R3: bare force must not execute immediately')
    assert.equal(host.spawnCount(), 0, 'R3: bare force spawns nothing')
    await host.post('cancelWait=1&request=' + warnConfirm.body.restartRequest.id)
    // force=1&now=1（显式「仍要重启 / 立即重启」）：跳过 waiting/countdown。
    const immediate = host.post('force=1&now=1')
    await settle4a()
    assert.equal((await host.status()).restartRequest.state, 'executing', 'R3: force+now executes at once')
    assert.equal(host.spawnCount(), 1, 'R3: exactly one helper for the immediate path')
    await host.advance(500)
    await immediate
    // 安装中：连 force+now 也硬拒绝。
    const blocked = await requestFixture4a()
    blocked.setInstalling(true)
    const refusal = await blocked.post('force=1&now=1')
    assert.equal(refusal.status, 409, 'R3: installing stays a hard refusal')
    assert.equal(refusal.body.blocked, true, 'R3: refusal carries the blocked marker')
    assert.equal(blocked.spawnCount(), 0, 'R3: nothing spawns during an install')
  }],
  // R4：忙闲不可核实（guard.tasks.known=false）时保持 waiting，绝不执行。
  ['R4', 'unknown task state keeps the request waiting without executing', async () => {
    const host = await requestFixture4a({ known: false })
    await host.prefs('countdown=5')
    const response = await host.post('wait=1')
    assert.equal(response.status, 202)
    await host.advance(60_000)
    const state = (await host.status()).restartRequest
    assert.equal(state.state, 'waiting', 'R4: unverifiable busy state must stay in waiting')
    assert.equal(host.spawnCount(), 0, 'R4: never executes on unknown evidence')
    await host.post('cancelWait=1&request=' + (await host.status()).restartRequest.id)
  }],
]
// ── 2026-11-15 F01/F02/F03（补充审查）回归 ─────────────────────────────
{
// F01：A 的取消（迟到投递）不得取消新排程的 B；B 自己的合法取消有效。
const host = await requestFixture4a()
host.setBusy(true) // 忙闲等待：请求停在 waiting（countdown=0 的空闲请求会直接执行）
await host.post('wait=1')
const staleCancel = 'cancelWait=1&request=' + (await host.status()).restartRequest.id
await host.post(staleCancel) // 先合法取消 A
await host.post('wait=1')    // 排入 B
const bId = (await host.status()).restartRequest.id
assert.notEqual(bId, /request=([^&]+)/u.exec(staleCancel)[1], 'the new request has a fresh id')
const late = await host.post(staleCancel)
assert.equal(late.status, 409, 'a stale cancellation cannot cancel the newer request B')
assert.equal((await host.status()).restartRequest.id, bId, 'B survives the stale cancellation')
const okCancel = await host.post('cancelWait=1&request=' + bId)
assert.equal(okCancel.body.cancelled, true, "B's own cancellation still works")
}
console.log('PASS F01: stale cancellation is refused; the newer request survives and its own cancel works')
{
// F02：choice=now 必须带 ask；force+now 绑定原请求 ID —— 迟到确认被拒、正确绑定执行。
const host = await pausedFixture4a()
assert.equal((await host.post('choice=now')).status, 409, 'choice=now without the ask is refused')
const host2 = await requestFixture4a()
host2.setBusy(true) // 忙闲等待：请求停在 waiting（countdown=0 的空闲请求会直接执行）
await host2.post('wait=1')
const id = (await host2.status()).restartRequest.id
const stale = await host2.post('force=1&now=1&request=stale-id')
assert.equal(stale.status, 409, 'a confirm bound to another request is refused')
assert.equal((await host2.status()).restartRequest.state, 'waiting', 'the waiting request survives the stale confirm')
const bound = await host2.post('force=1&now=1&request=' + id)
await settle4a()
assert.equal((await host2.status()).restartRequest.state, 'executing', 'the correctly bound confirm executes')
await bound
}
console.log('PASS F02: choice=now needs the ask and force+now binds the original request id')
for (const ended of ['cancelled', 'deadline', 'reloaded']) {
  const host = await requestFixture4a()
  host.setBusy(true)
  const { id } = (await host.post('wait=1')).body.restartRequest
  if (ended === 'deadline') host.jump(30 * 60_000 - 100)
  const query = 'force=1&now=1&request=' + id + '&expiresAt=' + (host.clockNow() + 10_000)
  if (ended === 'cancelled') assert.equal((await host.post('cancelWait=1&request=' + id)).body.cancelled, true)
  const receiver = ended === 'reloaded' ? await requestFixture4a() : host
  receiver.jump(200)
  const stale = await receiver.post(query)
  assert.equal(stale.status, 409, ended + ' confirmation must not start a fresh restart')
  assert.equal(receiver.spawnCount(), 0)
}
console.log('PASS RELIABILITY: late immediate confirmation never creates a fresh request')
{
// F03：崩溃残留的 recovery 标记（写入者已死）可安全回收；写入者活着 → 拒绝。
// 直接走锁协议单元路径（真实 fs 语义在 files 覆盖层上）。
const f03 = await boot({ restartId: 'f03-lock-unit', fakeHelper: true, deadLockPid: 999999 })
const f03Ns = f03.module.namespace.__test
const lockPath = String(f03Ns.RESTART_LOCK)
files.set(lockPath, JSON.stringify({ pid: 999999, at: new Date().toISOString(), token: 'stale' }))
files.set(lockPath + '.recovery', '999999')
const reclaimed = f03Ns.acquireRestartLock('f03-token-a')
assert.equal(reclaimed.ok, true, 'a crash-left recovery marker whose writer is dead is reclaimed and the takeover proceeds')
assert.equal(files.has(lockPath + '.recovery'), false, 'the recovery marker is cleaned up after the takeover')
assert.equal(JSON.parse(files.get(lockPath)).token, 'f03-token-a', 'the new owner holds the lock')
f03Ns.releaseRestartLock('f03-token-a')
assert.equal(files.has(lockPath), false, 'the new owner releases cleanly')
// 写入者活着 → 拒绝；两个竞争者只有一个能拿到标记（wx 原子性）。
files.set(lockPath, JSON.stringify({ pid: 999999, at: new Date().toISOString(), token: 'stale-2' }))
files.set(lockPath + '.recovery', String(process.pid))
const refused = f03Ns.acquireRestartLock('f03-token-b')
assert.equal(refused.ok, false, 'a recovery marker whose writer is alive still refuses')
assert.equal(refused.status, 409)
files.delete(lockPath + '.recovery')
const winner = f03Ns.acquireRestartLock('f03-token-c')
assert.equal(winner.ok, true, 'the first competitor takes the lock')
const loser = f03Ns.acquireRestartLock('f03-token-d')
assert.equal(loser.ok, false, 'the second competitor gets EEXIST')
f03Ns.releaseRestartLock('f03-token-c')
}
console.log('PASS F03: crash-left recovery markers are reclaimed; live writers still refuse')
let failed4a = 0
for (const [id, name, test] of cases4a) {
  if (process.env.DSHDR4A_CASE && process.env.DSHDR4A_CASE !== id) continue
  try { await test(); if(id==='R0'){console.log('HISTORICAL-ONLY 0.4.4 defect reproduced; excluded from current pass count');continue} results.push({ case: '4A-' + id + ': ' + name, passed: true }); console.log('PASS 4A-' + id + ': ' + name) }
  catch (error) { failed4a += 1; console.error('FAIL 4A-' + id + ': ' + name + '\n' + error.stack) }
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '1') {
  const legacy = `${stateDir}\\settings.json`
  const original = JSON.stringify({ countdown: 7, sweep: false })
  files.set(legacy, original)
  const aDir = `${home}\\profiles\\profile-A`, bDir = `${home}\\profiles\\profile-B`
  for (const dir of [aDir, bDir]) { directories.add(dir); directories.add(dir + '\\node_modules'); files.set(dir + '\\package.json', '{}') }
  const a = await boot({ profile: aDir, restartId: null })
  const b = await boot({ profile: bDir, restartId: null })
  const status = h => h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
  assert.equal((await status(b)).body.countdownSeconds, 7)
  assert.equal((await a.request('/dsh-desktop-restart/api/prefs','POST','/dsh-desktop-restart/api/prefs?countdown=11&enabled=1')).status, 200)
  assert.equal((await status(b)).body.countdownSeconds, 7, '4B-1: profile B must not see A countdown')
  assert.equal((await status(b)).body.sweep.enabled, false, '4B-1: sweep must also be isolated')
  assert.equal(files.get(legacy), original, 'migration must not modify legacy settings')
  files.set(legacy, JSON.stringify({countdown: 59, sweep: true}))
  const bAgain = await boot({ profile: bDir, restartId: null })
  assert.equal((await status(bAgain)).body.countdownSeconds, 7, 'migration only runs once')
  results.push({case:'4B-1 profile settings isolation and one-time legacy migration',passed:true})
  console.log('PASS 4B-1 profile settings isolation and one-time legacy migration')
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '2') {
  const host=await boot({restartId:'unread-missing-operation'})
  const status=()=>host.request('/dsh-desktop-restart/api/status','GET','/dsh-desktop-restart/api/status')
  const first=(await status()).body
  assert.ok(first.notifications?.items.some(n=>n.unread),'4B-2 host: unknown outcome must surface durable unread diagnostics')
  const notice=first.notifications.items.find(n=>n.unread)
  const response=await host.request('/dsh-desktop-restart/api/prefs','POST','/dsh-desktop-restart/api/prefs?readNotice='+encodeURIComponent(notice.id))
  assert.equal(response.status,200)
  const second=(await status()).body
  assert.equal(second.notifications.items.find(n=>n.id===notice.id).unread,false)
  assert.equal(second.restartBusy,true,'mark read must not clear unknown mutual exclusion')
  assert.equal(second.restartOp.reason,'record-missing')
  assert.ok(second.notifications.items.find(n=>n.id===notice.id).details,'diagnostic retained')
  console.log('PASS 4B-2 host unread persists; read action preserves diagnosis and busy lock')
  results.push({case:'4B-2 host unread/read does not clear lock',passed:true})
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '10') {
  // 2026-11-03：一次已确认成功的重启必须回答此前的「结果未知」，否则用户会在
  // 成功之后看到上一次的「请手动核对」——宿主侧这条通路只能在这里验证。
  //
  // 用**独立 profile**：状态目录是全测试共享的，用默认 profile 会让别的用例留下的
  // 几十条诊断混进列表；更致命的是 supersede 结案后会调 pruneRead()，而本用例
  // 「更早那条」是最老的已读记录，超过 50 条保留上限会被当场回收 —— Linux CI 上
  // 就是这样丢的（Windows 本地当时刚好没超限，所以一直绿）。独立 profile 的
  // notice 前缀只匹配本用例，断言才能真正钉住行为。
  const id='supersede-confirmed-ok'
  const now=Date.now()
  const d10Dir=`${home}\\profiles\\supersede-ok`
  directories.add(d10Dir); directories.add(d10Dir+'\\node_modules'); files.set(d10Dir+'\\package.json','{}')
  const d10Profile=createHash('sha256').update(d10Dir.replaceAll('\\','/').toLowerCase()).digest('hex')
  const olderId=`notice-${d10Profile}-older-unknown`
  const newerId=`notice-${d10Profile}-newer-unknown`
  const noticeBody=(noticeId,at)=>JSON.stringify({schema:1,id:noticeId,profileId:d10Profile,result:'unknown',reason:'ready-unconfirmed',summary:'fixture',at,details:{reason:'ready-unconfirmed'}})
  const d10Marker=`${stateDir}\\last-restart-${d10Profile}.json`
  files.set(d10Marker,JSON.stringify({schema:1,status:'pending',profileId:d10Profile,instanceId:'d10-instance',restartId:id,requestedAt:new Date(now-1000).toISOString(),sessions:[]}))
  files.set(`${stateDir}\\op-${id}.json`,JSON.stringify({schema:1,id,phase:'done',result:'ok',reason:null,profileId:d10Profile,hostPid:200,pid:901,startedAt:new Date(now-600000).toISOString(),updatedAt:new Date(now-590000).toISOString(),stages:{}}))
  files.set(`${stateDir}\\${olderId}.json`,noticeBody(olderId,new Date(now-3600000).toISOString()))
  files.set(`${stateDir}\\${newerId}.json`,noticeBody(newerId,new Date(now-60000).toISOString()))
  const host=await boot({profile:d10Dir,restartId:id})
  const statusOf=async()=>(await host.request('/dsh-desktop-restart/api/status','GET','/dsh-desktop-restart/api/status')).body
  const status=await statusOf()
  // 诊断：宿主到底把哪个目录当成 profile。settings 文件名由它自己的
  // profileIdentity 决定，写一次设置就能把它「问」出来 —— 比猜路径规则可靠。
  await host.request('/dsh-desktop-restart/api/prefs','POST','/dsh-desktop-restart/api/prefs?countdown=9')
  const settingsNames=[...files.keys()].filter(k=>/settings-[0-9a-f]+\.json$/u.test(k)).map(k=>k.split(/[\\/]/u).pop()).sort()
  assert.ok(settingsNames.includes(`settings-${d10Profile}.json`),
    '4B-10: host must resolve the custom profile dir (settings files seen: '+settingsNames.join(', ')+')')
  assert.equal(status.restartOp.result,'ok','4B-10: the fixture restart is a confirmed success')
  const items=status.notifications.items
  // 先钉住「列表本身没出错、两条预置诊断都在」——否则后面的断言只会报
  // 「undefined 读不到 unread」，看不出是列表空了还是被过滤/回收了。
  assert.equal(status.notifications.error, null, '4B-10: diagnostics list must not error')
  assert.deepEqual(items.map(n=>n.id).sort(), [newerId, olderId].sort(), '4B-10: exactly the two seeded diagnostics are listed')
  assert.equal(items.find(n=>n.id===olderId).unread,false,'4B-10: a confirmed restart closes the older unread diagnosis')
  assert.equal(items.find(n=>n.id===newerId).unread,true,'4B-10: a diagnosis newer than the success is untouched')
  assert.ok(items.find(n=>n.id===olderId).details,'4B-10: the closed diagnosis keeps its evidence')
  const marker=JSON.parse(files.get(`${stateDir}\\${olderId}.read`))
  assert.equal(marker.auto,true,'4B-10: the closure says it was automatic')
  assert.equal(marker.supersededBy,id)
  const again=await statusOf()
  assert.equal(again.notifications.items.find(n=>n.id===olderId).unread,false,'4B-10: repeated status reads stay idempotent')
  assert.equal(again.notifications.items.find(n=>n.id===newerId).unread,true)
  for(const dispose of host.disposers)dispose()
  for (const name of [olderId,newerId]) for (const suffix of ['json','read','html','delivery']) files.delete(`${stateDir}\\${name}.${suffix}`)
  files.delete(d10Marker)
  files.delete(`${stateDir}\\op-${id}.json`)
  console.log('PASS 4B-10 confirmed restart closes older diagnostics; the newer one stays unread')
  results.push({case:'4B-10 confirmed restart supersedes older unread diagnostics only',passed:true})
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '11') {
  // 2026-11-03 r2 审查 A1：记录缺失且 restart.lock 不存在 —— 成功重启后的常态
  //（helper 结束必然删锁；记录再被清理工具/杀软/坏块弄丢就落进这条）。旧判据
  // 只认「锁在且持有者不在」，锁不存在时永远推不出结论 → 永久锁死。
  // 现在的行为：先按 HANDOFF_DEADLINE_MS（4 分钟）的时间闸保持锁定，过期解锁。
  let a1Now = Date.now()
  class A1Date extends Date {
    constructor(value) { super(value === undefined ? a1Now : value) }
    static now() { return a1Now }
  }
  const a1Dir = `${home}\\profiles\\a1-missing`
  directories.add(a1Dir); directories.add(a1Dir + '\\node_modules'); files.set(a1Dir + '\\package.json', '{}')
  files.delete(stateDir + '\\restart.lock')
  const host = await boot({ profile: a1Dir, restartId: 'a1-missing-record', clock: A1Date })
  const statusOf = async () => (await host.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  const early = await statusOf()
  assert.equal(early.restartOp.reason, 'record-missing')
  assert.equal(early.restartOp.busy, true, '4B-11: inside the grace window the profile stays locked')
  assert.equal(early.restartOp.needsManualCheck, true)
  a1Now += 241_000
  const late = await statusOf()
  assert.equal(late.restartOp.reason, 'record-missing')
  assert.equal(late.restartOp.busy, false, '4B-11: a missing record with no lock releases after the handoff deadline')
  assert.equal(late.restartOp.needsManualCheck, true, '4B-11: releasing the lock still asks for a manual check')
  // 人工出口仍然有效（界面侧由 4B-13 覆盖按钮）。
  const cleared = await host.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?clearOp=1')
  assert.equal(cleared.status, 200)
  assert.equal((await statusOf()).restartOp, null, '4B-11: manual clear still works after the timed release')
  for (const dispose of host.disposers) dispose()
  console.log('PASS 4B-11 record-missing without a lock stays locked for the grace window, then releases')
  results.push({case:'4B-11 record-missing without lock releases after grace window',passed:true})
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '12') {
  // 2026-11-03 r2 审查 E5：startedAt 解析失败 → ageMs 为 null → 既不标超时也
  // 进不了回收，旧代码 needsManualCheck=false，界面显示得像「正在重启」却永久
  // 锁死。现在必须把「需要人工核对」说出来。
  const e5Dir = `${home}\\profiles\\e5-corrupt`
  directories.add(e5Dir); directories.add(e5Dir + '\\node_modules'); files.set(e5Dir + '\\package.json', '{}')
  files.set(`${stateDir}\\op-e5-corrupt.json`, JSON.stringify({
    schema: 1, id: 'e5-corrupt', phase: 'verify', result: 'pending', pid: 901, hostPid: 200,
    startedAt: 'not-a-date', stages: {},
  }))
  files.delete(stateDir + '\\restart.lock')
  const host = await boot({ profile: e5Dir, restartId: 'e5-corrupt' })
  const body = (await host.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(body.restartOp.result, 'pending')
  assert.equal(body.restartOp.ageMs, null, '4B-12: an unreadable startedAt keeps ageMs null')
  assert.equal(body.restartOp.busy, true, '4B-12: unverifiable age keeps the profile locked')
  assert.equal(body.restartOp.needsManualCheck, true, '4B-12: an op whose start time cannot be read must be flagged for manual check')
  const refused = await host.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart')
  assert.equal(refused.status, 409, '4B-12: restart stays refused while the state is unreadable')
  for (const dispose of host.disposers) dispose()
  files.delete(`${stateDir}\\op-e5-corrupt.json`)
  console.log('PASS 4B-12 an op with an unreadable start time stays locked and asks for a manual check')
  results.push({case:'4B-12 unreadable startedAt flags needsManualCheck and stays locked',passed:true})
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '15') {
  // 2026-11-03 r2 审查建议 1（本轮采纳）：进程表「静默说谎」—— PowerShell 非终止
  // 错误时 stdout 空、exit 0，查询返回空表，旧代码把它当「helper 不在」直接放行
  // （r2 实验 D3 复现的 F 类唯一通道）。自检：表里连宿主主进程自己都没有，就不能
  // 据此放行，交信号 0 后备；helper 真不在时信号 0 照常解锁，不产生新死锁。
  const lieDir = `${home}\\profiles\\lying-table`
  directories.add(lieDir); directories.add(lieDir + '\\node_modules'); files.set(lieDir + '\\package.json', '{}')
  const lieIdentity = { pid: 555, parentPid: 200, path: exe, commandLine: 'helper.cjs', createdAt: '2026-10-22T00:00:00.000Z' }
  const lieOp = () => JSON.stringify({
    id: 'lying-table', schema: 1, phase: 'unknown', result: 'unknown', reason: 'timeout',
    pid: lieIdentity.pid, hostPid: lieIdentity.parentPid, helperIdentity: lieIdentity,
    startedAt: new Date(Date.now() - 660_000).toISOString(), stages: {},
  })
  files.delete(stateDir + '\\restart.lock')
  files.set(`${stateDir}\\op-lying-table.json`, lieOp())
  // 空表 + helper 进程仍在（fakeHelper 让信号 0 探活返回 present）→ 必须保持锁定。
  const lying = await boot({ profile: lieDir, restartId: 'lying-table', processList: [], fakeHelper: true })
  const lyingBody = (await lying.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(lyingBody.restartOp.busy, true, '4B-15: a process table that cannot see the host itself must not release the lock')
  for (const dispose of lying.disposers) dispose()
  // 同一张空表 + helper 进程确实不在（deadLockPid → ESRCH）→ 信号 0 照常放行。
  files.set(`${stateDir}\\op-lying-table.json`, lieOp())
  const honest = await boot({ profile: lieDir, restartId: 'lying-table', processList: [], fakeHelper: true, deadLockPid: 555 })
  const honestBody = (await honest.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(honestBody.restartOp.busy, false, '4B-15: the signal-0 fallback still releases when the helper is truly gone')
  for (const dispose of honest.disposers) dispose()
  files.delete(`${stateDir}\\op-lying-table.json`)
  console.log('PASS 4B-15 an empty process table is not evidence of absence; signal 0 decides')
  results.push({case:'4B-15 lying process table falls back to signal 0',passed:true})
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '3') {
  for (const action of ['cancelSweep=1','restart']) {
    let control, finish, count=0
    const host=await boot({restartId:null,agentsList:()=>[{id:'running',status:'running',inbox:{nextTurn:[],nextStep:[]}}],sweepImpl:options=>{control=options;return new Promise(resolve=>{finish=()=>resolve({scanned:count,candidates:[],preview:{bytes:0,files:0},removed:[],failed:[],skipped:[],partial:options.shouldStop?.()===true})})}})
    const scan=host.request('/dsh-desktop-restart/api/prefs','POST','/dsh-desktop-restart/api/prefs?run=1')
    await settle4a()
    assert.equal(typeof control.shouldStop,'function','4B-3: production scan must receive cancellation signal')
    count++
    const pending=action==='restart'?host.request('/dsh-desktop-restart/api/restart','POST','/dsh-desktop-restart/api/restart?wait=1'):host.request('/dsh-desktop-restart/api/prefs','POST','/dsh-desktop-restart/api/prefs?'+action)
    await settle4a()
    assert.equal(control.shouldStop(),true)
    if(!control.shouldStop()) count++
    finish()
    const result=await scan;await pending
    assert.equal(result.body.last.partial,true)
    assert.equal(result.body.last.scanned,1)
    assert.equal(result.body.last.removed,0)
    if(action==='restart') assert.equal((await host.request('/dsh-desktop-restart/api/status','GET','/dsh-desktop-restart/api/status')).body.restartRequest.state,'waiting')
  }

  let finishScan
  const snapshotHost=await requestFixture4a({sweepImpl:()=>new Promise(resolve=>{finishScan=()=>resolve({scanned:0,candidates:[],preview:{bytes:0,files:0},removed:[],failed:[],skipped:[],partial:true})})})
  await snapshotHost.prefs('countdown=5')
  const scan=snapshotHost.prefs('run=1');await settle4a()
  const since=snapshotHost.clockNow()
  const request=snapshotHost.post('wait=1');await settle4a()
  snapshotHost.jump(3000);await snapshotHost.prefs('countdown=9')
  finishScan();await scan;await request
  const captured=(await snapshotHost.status()).restartRequest
  assert.equal(captured.countdownSeconds,5,'4B-3: stopping a scan must retain settings captured when restart arrived')
  assert.equal(Date.parse(captured.deadlineAt),since+1_800_000,'scan cleanup must not move the original deadline')

  let releaseClosingScan
  const closing=await requestFixture4a({sweepImpl:()=>new Promise(resolve=>{releaseClosingScan=()=>resolve({scanned:0,candidates:[],preview:{bytes:0,files:0},removed:[],failed:[],skipped:[],partial:true})})})
  const closingScan=closing.prefs('run=1');await settle4a()
  const closingRestart=closing.post('force=1&now=1');await settle4a()
  for(const dispose of closing.disposers) dispose()
  releaseClosingScan();await closingScan
  assert.equal((await closingRestart).status,409,'4B-3: unload while stopping scan must not execute a pending restart')
  assert.equal(closing.spawnCount(),0)
  console.log('PASS 4B-3 cancel and restart both stop the production scan; partial results; removed zero')
  results.push({case:'4B-3 scan cancellation and restart priority',passed:true})
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '5') {
  const host=await requestFixture4a();host.setBusy(true);await host.post('wait=1')
  const cancelled=await host.post('cancelWait=1&request=' + (await host.status()).restartRequest.id)
  assert.equal(cancelled.body.cancelled,true)
  assert.equal(cancelled.body.restartRequest.state,'terminal','cancel response still communicates its result')
  const next=await host.status()
  assert.deepEqual(next.restartRequest,cancelled.body.restartRequest,'terminal remains available to all status readers')
  await host.post('wait=1')
  assert.equal((await host.status()).restartRequest.state,'waiting','a new request replaces the previous terminal result')
  console.log('PASS 4B-5 cancel terminal remains until a new request replaces it')
  results.push({case:'4B-5 terminal persists for readers and is replaced by a new request',passed:true})
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '7') {
  const host=await requestFixture4a();await host.prefs('countdown=5');await host.post('wait=1')
  const state=(await host.status()).restartRequest
  assert.equal(typeof state.countdownUntil,'string','4B-7: host provides absolute countdownUntil')
  assert.equal(Date.parse(state.countdownUntil),Date.parse(state.deadlineAt)-1_800_000+5000)
  await host.post('cancelWait=1&request=' + (await host.status()).restartRequest.id);assert.equal((await host.status()).restartRequest.countdownUntil,null)
  console.log('PASS 4B-7 countdownUntil is absolute and absent outside countdown')
  results.push({case:'4B-7 absolute countdownUntil',passed:true})
}

if (!process.env.DSHDR4C_CASE || process.env.DSHDR4C_CASE === 'B') {
  const deliveryRoot=process.env.DSHDR4C_ARTIFACT_ROOT || nativeFs.mkdtempSync(path.join(tmpdir(),'dshdr4c-performance-'))
  if (!process.env.DSHDR4C_ARTIFACT_ROOT) process.on('exit',()=>nativeFs.rmSync(deliveryRoot,{recursive:true,force:true}))
  const dir=path.join(deliveryRoot,'performance-fixture')
  nativeFs.mkdirSync(dir,{recursive:true})
  const ids=Array.from({length:60},(_,i)=>'notice-'+profileId+'-perf-'+i+'-failed')
  for (const [i,id] of ids.entries()) {
    const stem=path.join(dir,id)
    if (!nativeFs.existsSync(stem+'.json')) {
      nativeFs.writeFileSync(stem+'.json',JSON.stringify({schema:1,id,profileId,result:'failed',reason:'stop-failed',summary:'性能测试诊断（stop-failed）',at:new Date(Date.UTC(2026,9,1,0,i)).toISOString(),details:{reason:'stop-failed',stages:{stop:i}}}))
      nativeFs.writeFileSync(stem+'.html','isolated performance diagnostic')
      nativeFs.writeFileSync(stem+'.delivery',JSON.stringify({status:'submitted',code:'visibility-unconfirmed'}))
      if (i%2===0) nativeFs.writeFileSync(stem+'.read','{}')
    }
  }
  const digest=createHash('sha256').update(ids.map(id=>nativeFs.readFileSync(path.join(dir,id+'.json'),'utf8')).join('\n')).digest('hex')
  const counts={readdirSync:0,readFileSync:0,statSync:0,existsSync:0}
  const io=new Proxy(nativeFs,{get(target,name){const value=target[name];return typeof value==='function' && Object.hasOwn(counts,name)?(...args)=>{counts[name]++;return value(...args)}:value}})
  let store
  const phase=process.env.DSHDR4C_PHASE || ('gate-'+Date.now())
  const before=phase==='before'
  const factory=before?createRequire(import.meta.url)(path.join(deliveryRoot,'before/source/lib/helper.cjs')).createNoticeStore:createNoticeStore
  const measuredHost=await boot({restartId:null,hostCode:before?nativeFs.readFileSync(path.join(deliveryRoot,'before/source/lib/index.js'),'utf8'):code,noticeOptions:{dir,io},noticeFactory:options=>{store=factory(options);return store}})
  const get=()=>measuredHost.request('/dsh-desktop-restart/api/status','GET','/dsh-desktop-restart/api/status')
  const samples=[]
  for(let i=0;i<10;i++) {const start=performance.now();const response=await get();samples.push(performance.now()-start);assert.equal(response.body.notifications.items.length,60)}
  const measuredSamples=samples.slice(1) // First GET warms the record cache; keep it in raw evidence only.
  const result={phase,kind:'actual status handler in VM; native NTFS notice IO; no TCP or real DSH',node:process.version,platform:process.platform,fixtureDirectory:dir,fixtureSha256:digest,recordCount:60,readCount:30,unreadCount:30,samplesMs:samples,warmupMs:samples[0],measuredSamplesMs:measuredSamples,averageMs:measuredSamples.reduce((a,b)=>a+b,0)/measuredSamples.length,maxMs:Math.max(...samples),ioCounts:{...counts}}
  nativeFs.writeFileSync(path.join(deliveryRoot,'performance-'+phase+'.json'),JSON.stringify(result,null,2))
  console.log('PERFORMANCE 4C-B '+JSON.stringify(result))
  assert.ok(result.averageMs<25,'60-record warm status GET average must remain below 25 ms')
  assert.equal(counts.readdirSync,1,'4C-B: ten consecutive status reads should enumerate notices only once')
  const original0=nativeFs.readFileSync(path.join(dir,ids[0]+'.json'),'utf8')
  const originalDelivery=nativeFs.readFileSync(path.join(dir,ids[0]+'.delivery'),'utf8')
  const original59=nativeFs.readFileSync(path.join(dir,ids[59]+'.json'),'utf8')
  const newId='notice-'+profileId+'-perf-new-failed'
  try {
    store.ensure({id:'perf-new',result:'failed',reason:'stop-failed'})
    assert.ok((await get()).body.notifications.items.some(n=>n.id===newId),'new ensure is visible on the very first GET')
    nativeFs.writeFileSync(path.join(dir,ids[0]+'.delivery'),JSON.stringify({status:'failed',code:'toast-unavailable'}))
    nativeFs.unlinkSync(path.join(dir,ids[0]+'.read'))
    let current=(await get()).body.notifications.items
    assert.equal(current.find(n=>n.id===ids[0]).unread,true,'missing read marker is immediately reflected')
    assert.equal(current.find(n=>n.id===ids[0]).delivery.code,'toast-unavailable','delivery update is not hidden by the cache')
    const updated=JSON.parse(original0);updated.at='2030-01-01T00:00:00.000Z'
    nativeFs.writeFileSync(path.join(dir,ids[0]+'.json'),JSON.stringify(updated))
    const realNow=Date.now
    try {
      Date.now=()=>realNow()+2001
      assert.equal((await get()).body.notifications.items[0].id,ids[0],'ordering matches live data when the two-second immutable-record cache expires')
    } finally {Date.now=realNow}
    const exposed=store.list();exposed.pop();exposed[0].details.reason='mutated'
    assert.equal((await get()).body.notifications.items.length,61)
    assert.equal((await get()).body.notifications.items[0].details.reason,'stop-failed','callers cannot mutate cached diagnostics')
    nativeFs.unlinkSync(path.join(dir,ids[59]+'.json'))
    assert.equal((await get()).body.notifications.items.some(n=>n.id===ids[59]),false,'cached records tolerate removal')
  } finally {
    nativeFs.writeFileSync(path.join(dir,ids[0]+'.json'),original0)
    nativeFs.writeFileSync(path.join(dir,ids[0]+'.delivery'),originalDelivery)
    nativeFs.writeFileSync(path.join(dir,ids[0]+'.read'),'{}')
    nativeFs.writeFileSync(path.join(dir,ids[59]+'.json'),original59)
    for(const suffix of ['json','html','delivery','read']) {const file=path.join(dir,newId+'.'+suffix);if(nativeFs.existsSync(file)) nativeFs.unlinkSync(file)}
  }
  console.log('PASS 4C-B cache avoids repeated directory scans; immediate new/read/delivery/order updates; warm average below 25 ms')
  results.push({case:'4C-B native 60-record status performance and coherent cache',passed:true})
}

if (!process.env.DSHDR4C_CASE || process.env.DSHDR4C_CASE === 'C') {
  const root=nativeFs.mkdtempSync(path.join(tmpdir(),'dshdr4c-migration-'))
  const translated=file=>{
    const text=String(file)
    assert.ok(text===home || text.startsWith(home+'\\'),'fixture IO must remain under the virtual home')
    return path.join(root,...path.win32.relative(home,text).split('\\'))
  }
  const adapter={}
  for(const name of ['readFileSync','writeFileSync','existsSync','statSync','mkdirSync','readdirSync','unlinkSync','renameSync','openSync','closeSync']) {
    adapter[name]=(...args)=>{
      if(name==='closeSync') return nativeFs.closeSync(...args)
      if(name==='readFileSync' && !String(args[0]).startsWith(home) && String(args[0]).endsWith('package.json')) return '{"version":"0.4.5"}'
      const translatedArgs=[translated(args[0]),...args.slice(1)]
      if(name==='renameSync') translatedArgs[1]=translated(args[1])
      return nativeFs[name](...translatedArgs)
    }
  }
  let primaryError=null
  const actualState=translated(stateDir)
  const legacy=path.join(actualState,'settings.json')
  const settings=path.join(actualState,'settings-'+profileId+'.json')
  const marker=path.join(actualState,'settings-migrated-'+profileId)
  try {
    nativeFs.mkdirSync(translated(profileDir+'\\node_modules'),{recursive:true})
    nativeFs.writeFileSync(translated(profileDir+'\\package.json'),'{}')
    nativeFs.mkdirSync(actualState,{recursive:true})
    nativeFs.writeFileSync(legacy,JSON.stringify({countdown:17,sweep:false}))
    const beforeBytes=nativeFs.readFileSync(legacy), beforeMtime=nativeFs.statSync(legacy).mtimeMs
    const get=host=>host.request('/dsh-desktop-restart/api/status','GET','/dsh-desktop-restart/api/status')
    const first=await boot({restartId:null,fsOverride:adapter})
    assert.equal((await get(first)).body.countdownSeconds,17)
    assert.equal((await get(first)).body.settingsMigrated,true,'4C-C: successful migration must persist a one-time marker')
    assert.equal(nativeFs.existsSync(marker),true)
    assert.deepEqual(nativeFs.readFileSync(legacy),beforeBytes)
    assert.equal(nativeFs.statSync(legacy).mtimeMs,beforeMtime,'legacy mtime must remain unchanged')
    nativeFs.unlinkSync(settings)
    const again=await boot({restartId:null,fsOverride:adapter})
    const second=(await get(again)).body
    assert.equal(second.settingsMigrated,true)
    assert.equal(second.countdownSeconds,0,'deleted per-profile settings must not resurrect legacy values')
    assert.equal(nativeFs.existsSync(settings),false)
    nativeFs.writeFileSync(settings,JSON.stringify({countdown:23,sweep:true}))
    nativeFs.unlinkSync(marker)
    const adoptedMtime=nativeFs.statSync(settings).mtimeMs
    const adopted=(await get(await boot({restartId:null,fsOverride:adapter}))).body
    assert.equal(adopted.settingsMigrated,true,'pre-marker profile settings are adopted without importing legacy values')
    assert.equal(adopted.countdownSeconds,23)
    assert.equal(nativeFs.statSync(settings).mtimeMs,adoptedMtime)
    nativeFs.unlinkSync(settings)
    // An operator removing the marker explicitly makes migration eligible again.
    nativeFs.unlinkSync(marker)
    const readonly={...adapter,writeFileSync(){const error=new Error('read-only fixture');error.code='EACCES';throw error}}
    const failed=await boot({restartId:null,fsOverride:readonly})
    const failure=(await get(failed)).body
    assert.ok(failure.settingsMigrationError,'read-only directory must expose migration error')
    assert.equal(failure.settingsMigrationError,'EACCES','adapter write rejection must reach the status interface')
    assert.equal(failure.settingsMigrated,false)
    assert.equal((await failed.request('/dsh-desktop-restart/api/prefs','POST','/dsh-desktop-restart/api/prefs?countdown=9')).status,503)
    assert.deepEqual(nativeFs.readFileSync(legacy),beforeBytes)
    assert.equal(nativeFs.statSync(legacy).mtimeMs,beforeMtime)
    console.log('PASS 4C-C durable migration marker; deleted profile settings stay default; legacy bytes/mtime preserved; read-only writes return 503')
    results.push({case:'4C-C persistent one-time settings migration and read-only failure',passed:true})
  } catch(error) {
    primaryError=error
    throw error
  } finally {
    try {nativeFs.rmSync(root,{recursive:true,force:true})}
    catch(error) {if(primaryError) console.error('migration fixture cleanup also failed:',error);else throw error}
  }
}

{
  const statePath = `${stateDir}\\auth-cookie-${profileId}.json`
  files.delete(statePath)
  const host = await requestFixture4a()
  let health=(await host.status()).authCookie
  assert.equal(health.backup,false);assert.equal(health.warn,true);assert.equal(health.limitBytes,16384);assert.equal(health.last,null)
  await host.prefs('authCookieClean=1')
  assert.equal((await host.status()).authCookie.backup,false,'legacy clean setting cannot enable backup or deletion')
  const enabled=await host.prefs('authCookieBackup=1&authCookieWarn=0')
  assert.equal(enabled.body.authCookie.backup,true);assert.equal(enabled.body.authCookie.warn,false)
  const saved=JSON.parse(files.get(profileSettingsPath))
  assert.equal(saved.authCookieBackup,true);assert.equal(saved.authCookieWarn,false)
  assert.equal((await host.prefs('authCookieBackup=yes')).status,400)
  assert.equal((await host.prefs('authCookieWarn=2')).status,400)
  const pruneOn=await host.prefs('authCookiePrune=1')
  assert.equal(pruneOn.body.authCookie.prune,true,'prune must be explicit opt-in')
  assert.equal(JSON.parse(files.get(profileSettingsPath)).authCookiePrune,true)
  assert.equal((await host.prefs('authCookiePrune=yes')).status,400)
  const pruneOff=await host.prefs('authCookiePrune=0')
  assert.equal(pruneOff.body.authCookie.prune,false)
  const legacyClean=await host.prefs('authCookieClean=1')
  assert.equal(legacyClean.body.authCookie.prune,false,'legacy clean still cannot enable pruning')
  const last={schema:1,checkedAt:new Date(host.clockNow()-5000).toISOString(),status:'near',sample:{estimatedBytes:14028,authCount:60,status:'near'},cleanup:{performed:false}}
  files.set(statePath,JSON.stringify(last))
  assert.deepEqual((await host.status()).authCookie.last,last)
  const scheduled=await host.prefs('checkAuthCookie=1')
  assert.equal(scheduled.body.authCookie.checkPending,true)
  assert.equal(host.spawnCount(),0,'checking in settings must not spawn or restart')
  assert.equal((await host.status()).authCookie.backup,true)
  // No live Cookie DB exists in this host fixture: GET and preference saves use only the JSON record.
  files.delete(statePath)
  console.log('PASS AUTH COOKIE HOST: defaults off/on; strict preference values; stored-only status; next-restart check; no immediate restart')
  results.push({case:'auth-cookie preferences and stored-only status',passed:true})
}


{
  for (const [entryConfig,expected] of [[{},true],[{accountMenu:false},false]]) {
    const host=await boot({restartId:null,entryConfig})
    const response=await host.request('/dsh-desktop-restart/api/status','GET','/dsh-desktop-restart/api/status')
    assert.equal(response.body.entries.accountMenu,expected)
  }
  console.log('PASS ACCOUNT MENU HOST: status entry defaults true; explicit config false disables')
  results.push({case:'accountMenu host status defaults and explicit false',passed:true})
}

// Written with the deep-review repair. Do not execute until the user approves tests.
{
  const host=await requestFixture4a()
  host.setBusy(true);await host.post('wait=1')
  await host.advance(1_800_001)
  const first=(await host.status()).restartRequest
  const second=(await host.status()).restartRequest
  assert.equal(first.state,'terminal');assert.equal(first.reason,'deadline-expired')
  assert.deepEqual(second,first,'GET must preserve the result for other readers')
  for(const dispose of host.disposers)dispose()
  results.push({case:'deep-review: terminal survives multiple status readers',passed:true})
}
{
  const host=await requestFixture4a()
  host.setBusy(true);await host.post('wait=1')
  const response=await host.post('cancelWait=1&expiresAt='+String(host.clockNow()-1))
  assert.equal(response.status,408)
  assert.equal((await host.status()).restartRequest.state,'waiting','an expired cancellation cannot affect a newer request')
  const malformed=await host.post('expiresAt=NaN')
  assert.equal(malformed.status,400)
  for(const dispose of host.disposers)dispose()
  results.push({case:'deep-review: expired and malformed submissions are rejected before state changes',passed:true})
}
{
  const host=await boot({restartId:null})
  for(let i=0;i<25;i++) files.set(`${stateDir}\\op-retention-fixture-${i}.json`,JSON.stringify({schema:1,id:`retention-fixture-${i}`,profileId:'retention-fixture-profile',result:'ok',updatedAt:new Date(Date.UTC(2026,9,1,0,i)).toISOString()}))
  for(const result of ['pending','unknown']) files.set(`${stateDir}\\op-retention-${result}.json`,JSON.stringify({schema:1,id:`retention-${result}`,profileId:'retention-fixture-profile',result,updatedAt:new Date().toISOString()}))
  files.set(`${stateDir}\\notice-retention-profile-retention-fixture-0-failed.json`,'{}')
  host.module.namespace.__test.pruneState(stateDir)
  assert.ok(files.has(`${stateDir}\\op-retention-fixture-0.json`),'unread reference protects an old completed record')
  assert.ok(!files.has(`${stateDir}\\op-retention-fixture-1.json`),'old unreferenced completed record retires')
  assert.ok(files.has(`${stateDir}\\op-retention-pending.json`));assert.ok(files.has(`${stateDir}\\op-retention-unknown.json`))
  assert.equal([...files.keys()].filter(name=>/op-retention-fixture-\d+\.json$/u.test(name)).length,21)
  for(const dispose of host.disposers)dispose()
  results.push({case:'deep-review: operation retention preserves unknown/pending/unread evidence',passed:true})
}
{
  // 2026-11-24：自动续跑在 0.4.5 已整体移除，代码里不再读 resume-*.json。
  // 它们是纯孤儿，pruneState 必须清掉，别让它们一直躺在状态目录里。
  const host=await boot({restartId:null})
  const keep=stateDir+'\\resume-'+'a'.repeat(40)+'.json'
  const keep2=stateDir+'\\resume-'+'b'.repeat(64)+'.json'
  files.set(keep,JSON.stringify({restartId:'old',profileId:'p',phase:'done'}))
  files.set(keep2,JSON.stringify({restartId:'old2',profileId:'p',phase:'done'}))
  // 名字不像 resume 的不该被动
  const untouched=stateDir+'\\resume-note.txt'
  files.set(untouched,'x')
  host.module.namespace.__test.pruneState(stateDir)
  assert.ok(!files.has(keep),'resume orphan (40 hex) is cleaned')
  assert.ok(!files.has(keep2),'resume orphan (64 hex) is cleaned')
  assert.ok(files.has(untouched),'non-matching names are left alone')
  for(const dispose of host.disposers)dispose()
  results.push({case:'2026-11-24: orphaned resume-*.json files from the removed auto-resume feature are cleaned',passed:true})
}
{
  // 2026-11-27：定时重启 / 定时关闭的规则判定（纯函数）。
  // 这些用例钉住的是**安全性质**：不循环、不补触发、关闭优先。
  const host=await boot({restartId:null})
  const {scheduleDecision, localTimeOf}=host.module.namespace.__test
  const cfg=(o)=>Object.assign({restartHours:0,restartAt:'',shutdownAt:''},o)
  const HOUR=3600*1000
  const base=new Date(2026,10,27,4,0,0,0).getTime()   // 2026-11-27 04:00 本地

  // ① 保险一：刚启动 10 分钟内一律不动（这是「重启→立刻再触发」死循环的第一道闸）
  assert.equal(scheduleDecision(cfg({restartHours:1}),{nowMs:base,startedAtMs:base-5*60*1000,lastAutoRestartMs:0,fired:new Set()}).action,null,'within 10min of boot: interval restart does not fire')

  // 2026-12-01 20:25 真机：启动后两分钟设定的每日定点不能被 10 分钟间隔保护期吃掉。
  const earlyDaily = scheduleDecision(cfg({restartAt:'04:00'}),{nowMs:base+30*1000,startedAtMs:base-60*1000,lastAutoRestartMs:0,fired:new Set()})
  assert.equal(earlyDaily.action,'restart','daily time fires even within the interval-only boot guard')
  assert.equal(earlyDaily.key,'2026-11-27 04:00','daily dedupe still uses the persistent date+time key')

  // ② 每隔 N 小时：够钟才触发；不够钟不触发
  assert.equal(scheduleDecision(cfg({restartHours:8}),{nowMs:base,startedAtMs:base-7*HOUR,lastAutoRestartMs:0,fired:new Set()}).action,null,'7h uptime with 8h rule: not yet')
  assert.equal(scheduleDecision(cfg({restartHours:8}),{nowMs:base,startedAtMs:base-9*HOUR,lastAutoRestartMs:0,fired:new Set()}).action,'restart','9h uptime with 8h rule: due')

  // ③ 保险二：两次自动重启至少隔 4 小时（防「刚重启完又立刻重启」）
  assert.equal(scheduleDecision(cfg({restartHours:8}),{nowMs:base,startedAtMs:base-9*HOUR,lastAutoRestartMs:base-1*HOUR,fired:new Set()}).action,null,'an auto restart 1h ago blocks the next one')

  // ④ 每天固定时间：到点触发
  const due=scheduleDecision(cfg({restartAt:'04:00'}),{nowMs:base+30*1000,startedAtMs:base-3*HOUR,lastAutoRestartMs:0,fired:new Set()})
  assert.equal(due.action,'restart','daily 04:00 fires at 04:00:30')
  assert.equal(due.key,'2026-11-27 04:00','the fired key is date+time')

  // ⑤ 错过不补：启动前就过点 → 今天不触发
  assert.equal(scheduleDecision(cfg({restartAt:'04:00'}),{nowMs:base+60*60*1000,startedAtMs:base+30*60*1000,lastAutoRestartMs:0,fired:new Set()}).action,null,'a time that passed before boot is not caught up')
  // ⑥ 错过不补：睡醒时早已过点（超过触发窗口）→ 不触发，并记住已过
  const fired=new Set()
  assert.equal(scheduleDecision(cfg({restartAt:'04:00'}),{nowMs:base+10*60*1000,startedAtMs:base-3*HOUR,lastAutoRestartMs:0,fired}).action,null,'waking up 10min late skips instead of firing')
  assert.ok(fired.has('2026-11-27 04:00'),'the missed slot is marked so it will not fire later today')

  // ⑦ 关闭优先：同一分钟两个规则都到，关闭赢
  const both=scheduleDecision(cfg({restartAt:'04:00',shutdownAt:'04:00'}),{nowMs:base+30*1000,startedAtMs:base-3*HOUR,lastAutoRestartMs:0,fired:new Set()})
  assert.equal(both.action,'shutdown','shutdown wins when both are due in the same minute')

  // ⑧ 空配置：什么都不做
  assert.equal(scheduleDecision(cfg({}),{nowMs:base+30*1000,startedAtMs:base-3*HOUR,lastAutoRestartMs:0,fired:new Set()}).action,null,'no schedule configured: nothing fires')

  // ⑩ 2026-12-01：下一次定时（界面常显与临期提醒的依据）。
  const {nextScheduleOf}=host.module.namespace.__test
  const base2=new Date(2026,11,1,22,0,0,0).getTime()   // 2026-12-01 22:00 本地
  const t1=nextScheduleOf({restartHours:0,restartAt:'',shutdownAt:'08:00'},{nowMs:base2,startedAtMs:base2-3*HOUR,lastAutoRestartMs:0,fired:new Set()})
  assert.equal(new Date(t1.at).getHours(),8,'next daily shutdown keeps its hour')
  assert.ok(t1.at>base2+9*HOUR && t1.at<base2+11*HOUR,'a time already past today rolls to tomorrow 08:00 (10h later)')
  assert.equal(t1.kind,'shutdown','kind is reported so the UI can say restart or shutdown')
  const t2=nextScheduleOf({restartHours:0,restartAt:'23:30',shutdownAt:''},{nowMs:base2,startedAtMs:base2-3*HOUR,lastAutoRestartMs:0,fired:new Set()})
  assert.ok(t2.at>base2 && t2.at-base2<=2*HOUR,'a time still ahead today stays today')
  const t3=nextScheduleOf({restartHours:0,restartAt:'21:00',shutdownAt:''},{nowMs:base2,startedAtMs:base2-3*HOUR,lastAutoRestartMs:0,fired:new Set(['2026-12-1 21:00','2026-12-01 21:00'])})
  assert.ok(t3.at>base2+20*HOUR,'an already fired slot rolls to tomorrow')
  const t4=nextScheduleOf({restartHours:2,restartAt:'',shutdownAt:''},{nowMs:base2,startedAtMs:base2-30*60*1000,lastAutoRestartMs:0,fired:new Set()})
  assert.equal(Math.round((t4.at-(base2-30*60*1000))/HOUR*60),120,'interval counts from boot time')
  const t5=nextScheduleOf({restartHours:2,restartAt:'',shutdownAt:''},{nowMs:base2,startedAtMs:base2-30*60*1000,lastAutoRestartMs:base2-10*60*1000,fired:new Set()})
  assert.ok(t5.at>=base2-10*60*1000+4*HOUR,'the minimum gap still applies')
  const t6=nextScheduleOf({restartHours:0,restartAt:'23:30',shutdownAt:'23:50'},{nowMs:base2,startedAtMs:base2-3*HOUR,lastAutoRestartMs:0,fired:new Set()})
  assert.equal(t6.kind,'restart','the earlier of two schedules wins')
  const t7=nextScheduleOf({restartHours:0,restartAt:'23:30',shutdownAt:'23:30'},{nowMs:base2,startedAtMs:base2-3*HOUR,lastAutoRestartMs:0,fired:new Set()})
  assert.equal(t7.kind,'shutdown','shutdown wins a tie')
  assert.equal(nextScheduleOf({restartHours:0,restartAt:'',shutdownAt:''},{nowMs:base2,startedAtMs:base2-3*HOUR,lastAutoRestartMs:0,fired:new Set()}),null,'nothing scheduled yields null')

  // ⑪ 2026-12-02：值保留 + 独立启用标志（停用不再清空，重启后仍看得到设过什么）。
  const {scheduleConfigOf}=host.module.namespace.__test
  const offCfg=scheduleConfigOf({schedRestartHours:7,schedRestartAt:'06:00',schedShutdownAt:'08:00',schedHoursOn:false,schedRestartAtOn:false,schedShutdownAtOn:false})
  assert.equal(offCfg.restartHours,7,'a disabled interval keeps its hours')
  assert.equal(offCfg.restartAt,'06:00','a disabled daily restart keeps its time')
  assert.equal(offCfg.shutdownAt,'08:00','a disabled daily shutdown keeps its time')
  assert.equal(offCfg.on.hours,false,'the interval is not enabled')
  assert.equal(offCfg.on.restartAt,false,'the daily restart is not enabled')
  assert.equal(offCfg.on.shutdownAt,false,'the daily shutdown is not enabled')
  assert.equal(scheduleDecision(offCfg,{nowMs:base+30*1000,startedAtMs:base-9*HOUR,lastAutoRestartMs:0,fired:new Set()}).action,null,'disabled schedules never fire')
  assert.equal(nextScheduleOf(offCfg,{nowMs:base,startedAtMs:base-9*HOUR,lastAutoRestartMs:0,fired:new Set()}),null,'disabled schedules have no next run')
  // 老设置没有 on 标志时按「有值即启用」迁移
  const legacyCfg=scheduleConfigOf({schedRestartHours:0,schedRestartAt:'04:00'})
  assert.equal(legacyCfg.on.restartAt,true,'a legacy time without flags counts as enabled')
  assert.equal(scheduleDecision(legacyCfg,{nowMs:base+30*1000,startedAtMs:base-3*HOUR,lastAutoRestartMs:0,fired:new Set()}).action,'restart','legacy schedules still fire')
  // 只关其中一项：另一项照常
  const mixedCfg=scheduleConfigOf({schedRestartAt:'04:00',schedShutdownAt:'04:00',schedRestartAtOn:false,schedShutdownAtOn:true})
  assert.equal(scheduleDecision(mixedCfg,{nowMs:base+30*1000,startedAtMs:base-3*HOUR,lastAutoRestartMs:0,fired:new Set()}).action,'shutdown','only the enabled one is considered')

  // ⑫ 2026-12-02：推迟（postpone）—— 被推迟的那一次就是「下一次」，其它规则让位。
  const cfgP = scheduleConfigOf({ schedRestartAt: '04:00', schedRestartAtOn: true })
  const postpone = { key: 'restartAt', kind: 'restart', untilMs: base + 30 * 60 * 1000 }
  const ctxP = { nowMs: base, startedAtMs: base - 3 * HOUR, lastAutoRestartMs: 0, fired: new Set(), postpone }
  const nextP = nextScheduleOf(cfgP, ctxP)
  assert.equal(nextP.source, 'postponed', 'a postponed run is the next run')
  assert.equal(nextP.at, postpone.untilMs, 'and it keeps the postponed time')
  assert.equal(scheduleDecision(cfgP, ctxP).action, null, 'nothing fires before the postponed time')
  const later = { ...ctxP, nowMs: postpone.untilMs + 1000 }
  assert.equal(scheduleDecision(cfgP, later).action, 'restart', 'it fires once the postponed time arrives')
  assert.equal(scheduleDecision(cfgP, later).reason, 'postponed', 'and says why')

  // 没有推迟时一切照旧（不能让 postpone 分支把正常定时吃掉）
  const ctxNo = { nowMs: base + 30 * 1000, startedAtMs: base - 3 * HOUR, lastAutoRestartMs: 0, fired: new Set(), postpone: null }
  assert.equal(scheduleDecision(cfgP, ctxNo).action, 'restart', 'without a postpone the daily rule still fires')

  // ⑨ 非法时间不炸
  assert.equal(localTimeOf('2026-11-27','25:00'),null,'invalid hour yields null')
  assert.equal(localTimeOf('2026-11-27','4:00'),null,'single-digit hour is rejected')
  for(const dispose of host.disposers)dispose()
  results.push({case:'2026-11-27: schedule rules never loop, never catch up a missed slot, and let shutdown win ties',passed:true})
}
{
  // 2026-11-27（新需求）：定时关闭不再「一有活就跳过」。这条闸门是纯函数，
  // 真机上要等 30 分钟才看得到结果，所以在这里把矩阵钉死。
  const host=await boot({restartId:null})
  const {shutdownGate, scheduleConfigOf, WAIT_MAX_MS: waitMax}=host.module.namespace.__test
  const idle={active:false,tasks:{known:true}};
  const busy={active:true,tasks:{known:true}};
  const unknown={active:false,tasks:{known:false}};
  const now=Date.now()

  assert.equal(shutdownGate(idle,null,now,false),'run','idle: close right away')
  assert.equal(shutdownGate(busy,null,now,false),'wait','busy, no forcing: wait for idle instead of skipping')
  assert.equal(shutdownGate(unknown,null,now,false),'wait','unverifiable counts as busy: wait')
  assert.equal(shutdownGate(busy,null,now,true),'run','forcing on: close even with work running')
  assert.equal(shutdownGate(busy,now-60*1000,now,false),'wait','still inside the 30min window: keep waiting')
  assert.equal(shutdownGate(busy,now-waitMax-1000,now,false),'skip','once the window is used up: give up this round')
  assert.equal(shutdownGate(idle,now-waitMax-1000,now,false),'run','it went idle before the deadline: still close')
  assert.equal(shutdownGate(busy,now-waitMax-1000,now,true),'run','forcing wins over the expired window')

  // 设置解析：默认关，只有显式 true 才算开。
  assert.equal(scheduleConfigOf({}).force,false,'forcing defaults to off')
  assert.equal(scheduleConfigOf({schedForce:true}).force,true,'schedForce:true enables forcing')
  assert.equal(scheduleConfigOf({schedForce:'1'}).force,false,'a string is not a boolean setting')

  // 2026-11-28：光把 force 传下去不算数 —— advanceRequest 不看 force，
  // 真正跳过等待的是 force+wait:false。这条缝就是「强制开关对定时重启无效」的根因。
  const {scheduledRestartOptions}=host.module.namespace.__test
  // 沙箱里的对象来自另一个 realm，deepEqual 会因为原型不同而误报，按 JSON 比。
  assert.equal(JSON.stringify(scheduledRestartOptions(true)),'{"force":true,"wait":false}','forcing on: the scheduled restart must skip the idle wait, not just carry a flag')
  assert.equal(JSON.stringify(scheduledRestartOptions(false)),'{}','forcing off: the scheduled restart keeps the normal wait-for-idle path')
  assert.equal(JSON.stringify(scheduledRestartOptions(undefined)),'{}','missing setting behaves like off')

  for(const dispose of host.disposers)dispose()
  results.push({case:'2026-11-27: scheduled shutdown waits for idle by default and only forces when explicitly enabled',passed:true})
}
{
  const host=await boot({restartId:null})
  const status=(await host.request('/dsh-desktop-restart/api/status','GET','/dsh-desktop-restart/api/status')).body
  assert.equal(status.requestExpiry,true);assert.ok(Number.isFinite(status.serverNow))
  const rejected=await host.request('/dsh-desktop-restart/api/prefs','POST','/dsh-desktop-restart/api/prefs?clientReady=foreign')
  assert.equal(rejected.status,409,'another restart cannot claim this client receipt')
  for(const dispose of host.disposers)dispose()
  results.push({case:'deep-review: status expiry capability and recovery nonce mismatch',passed:true})
}

{
  const id='deep-client-recovery'
  files.set(markerPath,JSON.stringify(makeMarker(id)))
  const rawSeed = JSON.stringify({schema:1,id,profileId,hostPid:123,pid:901,result:'pending',startedAt:new Date().toISOString(),stages:{}})
  files.set(`${stateDir}\\op-${id}.json`, rawSeed)
  const host=await boot({restartId:id})
  const ackReady=JSON.parse(files.get(`${stateDir}\\ack-${id}.json`))
  assert.equal(ackReady.readyHostPid,200);assert.ok(Number.isFinite(Date.parse(ackReady.hostReadyAt)))
  const response=await host.request('/dsh-desktop-restart/api/prefs','POST','/dsh-desktop-restart/api/prefs?clientReady='+id)
  assert.equal(response.status,200)
  assert.ok(Number.isFinite(Date.parse(JSON.parse(files.get(`${stateDir}\\ack-${id}.json`)).clientReadyAt)))
  assert.equal(files.get(`${stateDir}\\op-${id}.json`), rawSeed, 'v5 A1: host receipt writes only ack-*.json and leaves op-*.json untouched')
  for(const dispose of host.disposers)dispose()
  results.push({case:'deep-review: matching nonce records host and authenticated client recovery',passed:true})
}

{
  // 2026-12-04 真机 + v5 单写者投影：op 留在 unknown/ready-unconfirmed，新宿主仅写 ack-*.json，
  // 读侧投影及 /status 自动补正成 ok/late-receipt；失败记录仍绝不洗成成功。
  const id='late-receipt-upgrade'
  const hostReadyAt=new Date(Date.now()-6000).toISOString()
  files.set(markerPath,JSON.stringify(makeMarker(id)))
  files.set(`${stateDir}\\op-${id}.json`,JSON.stringify({
    schema:1,id,profileId,hostPid:123,pid:901,phase:'unknown',result:'unknown',reason:'ready-unconfirmed',
    helperVerified:true,relaunchAlive:true,relaunchWindow:true,needsManualCheck:true,summaryOverride:'新实例在运行，界面连接未确认',
    readyHostPid:200,hostReadyAt,startedAt:new Date(Date.now()-60000).toISOString(),stages:{},
  }))
  const host=await boot({restartId:id})
  const upgraded=await host.request('/dsh-desktop-restart/api/prefs','POST','/dsh-desktop-restart/api/prefs?clientReady='+id)
  assert.equal(upgraded.status,200)
  const effective = host.module.namespace.__test.readEffectiveOp(id, profileId)
  assert.equal(effective.result,'ok','迟到的回执必须将有效状态投影为 ok')
  assert.equal(effective.reason,'late-receipt')
  assert.equal(effective.phase,'done')
  assert.equal(effective.needsManualCheck,false)
  assert.equal(effective.summaryOverride,undefined,'补正后不得再挂着「结果未知」的说明')
  assert.ok(Number.isFinite(Date.parse(effective.clientReadyAt)))

  // 反向：真失败不能被回执洗成成功。
  const failId='late-receipt-failed'
  files.set(markerPath,JSON.stringify(makeMarker(failId)))
  files.set(`${stateDir}\\op-${failId}.json`,JSON.stringify({
    schema:1,id:failId,profileId,hostPid:123,pid:901,phase:'unknown',result:'failed',reason:'helper-died',
    helperVerified:true,relaunchAlive:false,readyHostPid:200,hostReadyAt,
    startedAt:new Date(Date.now()-60000).toISOString(),stages:{},
  }))
  const failHost=await boot({restartId:failId})
  const failed=await failHost.request('/dsh-desktop-restart/api/prefs','POST','/dsh-desktop-restart/api/prefs?clientReady='+failId)
  assert.equal(failed.status,200)
  const failedOp=failHost.module.namespace.__test.readEffectiveOp(failId, profileId)
  assert.equal(failedOp.result,'failed','失败的记录不得被回执洗成成功')
  assert.equal(failedOp.reason,'helper-died')
  for(const dispose of [...host.disposers,...failHost.disposers])dispose()
  results.push({case:'2026-12-04: a late client receipt upgrades unknown/ready-unconfirmed to ok, but never rescues a failed record',passed:true})
}

{
  // 2026-12-08 + v5：ready-host-only 后客户端回执写入 ack，投影结果变成 ready-without-port 且清掉 summaryOverride。
  const id='host-only-late-receipt'
  const hostReadyAt=new Date(Date.now()-20000).toISOString()
  files.set(markerPath,JSON.stringify(makeMarker(id)))
  files.set(`${stateDir}\\op-${id}.json`,JSON.stringify({
    schema:1,id,profileId,hostPid:123,pid:901,phase:'done',result:'ok',reason:'ready-host-only',
    helperVerified:true,relaunchAlive:true,relaunchWindow:true,summaryOverride:'新实例在运行，窗口已出现；界面回执尚未到达',
    readyHostPid:200,hostReadyAt,startedAt:new Date(Date.now()-60000).toISOString(),stages:{},
  }))
  const host=await boot({restartId:id})
  const late=await host.request('/dsh-desktop-restart/api/prefs','POST','/dsh-desktop-restart/api/prefs?clientReady='+id)
  assert.equal(late.status,200)
  const effective=host.module.namespace.__test.readEffectiveOp(id, profileId)
  assert.ok(Number.isFinite(Date.parse(effective.clientReadyAt)),'提前结案后迟到的回执仍要补记 clientReadyAt')
  assert.equal(effective.result,'ok')
  assert.equal(effective.reason,'ready-without-port','回执到了，原因要改成「宿主与客户端都确认」')
  assert.equal(effective.summaryOverride,undefined,'「界面回执未到」那句要清掉')
  for(const dispose of host.disposers)dispose()
  results.push({case:'2026-12-08: a late receipt completes a ready-host-only conclusion and clears its hint',passed:true})
}

{
  // 2026-12-08：记录回收的最后一个 EPERM 洞。探不到 helper pid（Windows 上进程存在
  // 但打不开，典型是 pid 被系统进程复用）+ 记录已老 → 必须允许回收，否则重启入口
  // 会永久卡在「结果无法核实」，只能重开应用。
  const id='reclaim-unprobeable-helper'
  files.set(`${stateDir}\\op-${id}.json`,JSON.stringify({
    schema:1,id,profileId,hostPid:200,pid:9999,phase:'unknown',result:'unknown',reason:'helper-exited',
    helperIdentity:{pid:9999,parentPid:200,path:exe,commandLine:'helper.cjs',createdAt:'not-a-date'},
    startedAt:new Date(Date.now()-3*60*60_000).toISOString(),stages:{},
  }))
  const host=await boot({restartId:id, processQueryFails:true, unprobeablePid:9999})
  const status=(await host.request('/dsh-desktop-restart/api/status','GET','/dsh-desktop-restart/api/status')).body
  assert.equal(status.restartOp.busy,false,'探不到（EPERM）+ 记录已老 → 必须允许回收，不能永久锁死')
  for(const dispose of host.disposers)dispose()
  results.push({case:'2026-12-08: an unprobeable helper pid no longer keeps an old record locked forever',passed:true})
}

console.log(JSON.stringify({ kind: 'in-memory VM; upstream V4 source admission fixture; fake fs/timers/agents; no real host, process, network, cleanup, or agent messaging', results }, null, 2))
if (failed4a) process.exitCode = 1

{
  files.delete(stateDir+'\\restart.lock')
  const first=await boot({restartId:null,fakeHelper:true})
  const api=first.module.namespace.__test
  assert.equal(api.acquireRestartLock('first-profile').ok,true)
  const second=await boot({restartId:null,fakeHelper:true,profile:profileDir+'-second'})
  const other=second.module.namespace.__test
  const response=await second.request('/dsh-desktop-restart/api/restart','POST','/dsh-desktop-restart/api/restart?force=1&now=1')
  assert.equal(response.status,409);assert.equal(second.spawnCount(),0)
  const normal=await second.request('/dsh-desktop-restart/api/restart','POST','/dsh-desktop-restart/api/restart')
  assert.equal(normal.status,409);assert.equal(second.spawnCount(),0)
  assert.equal(other.acquireRestartLock('second-profile').status,409)
  api.releaseRestartLock('wrong-token');assert.ok(files.has(api.RESTART_LOCK))
  api.releaseRestartLock('first-profile');assert.equal(files.has(api.RESTART_LOCK),false)
  console.log('PASS BATCH1-1: two profile hosts share lock; second POST=409; no second helper; wrong token cannot release')
  const stale=await boot({restartId:null,fakeHelper:true,deadLockPid:99999})
  const staleApi=stale.module.namespace.__test
  files.set(staleApi.RESTART_LOCK,JSON.stringify({pid:99999,at:'2026-01-01T00:00:00Z',token:'old'}))
  const takeoverResult = staleApi.acquireRestartLock('takeover')
assert.equal(takeoverResult.stale,true)
  assert.equal(JSON.parse(files.get(staleApi.RESTART_LOCK)).token,'takeover')
  staleApi.releaseRestartLock('takeover')
  for(const h of [first,second,stale])for(const dispose of h.disposers)dispose()
  console.log('PASS BATCH1-1: ESRCH stale owner taken over and recorded; single owner released')
}

{
  // 2026-12-04 issue #5：持有者「探不到」（Windows EPERM）时不能永久拒绝。
  // 锁老过交接预算且没有进行中的重启 → 自动接管并照常重启；锁太新 → 仍然拒绝，
  // 但文案要带 pid、探测结论与锁龄，让人能自己判断。
  const healHost = await boot({ restartId: null, fakeHelper: true, unprobeablePid: 4 })
  const healApi = healHost.module.namespace.__test
  files.set(healApi.RESTART_LOCK, JSON.stringify({ pid: 4, at: new Date(Date.now() - 3 * 60 * 60_000).toISOString(), token: 'reused-by-system' }))
  const healed = await healHost.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart?force=1&now=1')
  assert.equal(healed.status, 202, JSON.stringify(healed.body))
  const healedLock = JSON.parse(files.get(healApi.RESTART_LOCK))
  assert.notEqual(healedLock.token, 'reused-by-system', '陈旧锁必须被接管')
  assert.equal(healedLock.pid, 901, '接管后锁绑定到新 helper')
  healApi.releaseRestartLock(healedLock.token)

  const youngHost = await boot({ restartId: null, fakeHelper: true, unprobeablePid: 4 })
  const youngApi = youngHost.module.namespace.__test
  files.set(youngApi.RESTART_LOCK, JSON.stringify({ pid: 4, at: new Date().toISOString(), token: 'fresh' }))
  const young = await youngHost.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart?force=1&now=1')
  assert.equal(young.status, 409)
  assert.match(young.body.error, /跨实例重启锁进程状态无法核实/u)
  assert.match(young.body.error, /pid 4/u)
  assert.match(young.body.error, /自动回收/u)
  // 2026-12-11：用户可见文案要给人话，不能只丢一个 EPERM。
  assert.match(young.body.error, /无权访问/u, '拒绝原因要说人话')
  assert.doesNotMatch(young.body.error, /探测 unknown/u, '不再直接暴露内部探测词')
  assert.equal(youngHost.spawnCount(), 0, '锁太新时不得启动第二个 helper')
  files.delete(youngApi.RESTART_LOCK)
  for (const h of [healHost, youngHost]) for (const dispose of h.disposers) dispose()
  console.log('PASS issue#5: unprobeable stale lock auto-heals; fresh unprobeable lock stays 409 with pid + age')
}

{
  // 2026-12-11：错过的定时必须留痕。原来两条错过分支都是静默 return null，
  // 事后分不清「执行过 / 到点时应用没开 / 根本没配」，用户只会觉得「昨晚怎么没重启」。
  const host = await boot({ restartId: null })
  const { scheduleDecision, localTimeOf } = host.module.namespace.__test
  const day = '2026-12-11'
  const config = { restartAt: '08:00', shutdownAt: '', restartHours: 0, on: { hours: false, restartAt: true, shutdownAt: false } }

  // (a) 宿主 08:30 才启动，计划 08:00 → 到点时应用没在运行
  const missedNotRunning = []
  const notRunning = scheduleDecision(config, {
    nowMs: localTimeOf(day, '09:00'),
    startedAtMs: localTimeOf(day, '08:30'),
    lastAutoRestartMs: 0,
    fired: new Set(),
    missed: missedNotRunning,
  })
  assert.equal(notRunning.action, null)
  assert.equal(missedNotRunning.length, 1, '错过的定时必须被收集')
  assert.equal(missedNotRunning[0].reason, 'app-not-running')
  assert.equal(missedNotRunning[0].kind, 'restart')
  assert.equal(missedNotRunning[0].key, day + ' 08:00')

  // (b) 宿主一直在跑，但窗口（120 秒）过了才轮到 → window-passed
  const missedWindow = []
  const windowPassed = scheduleDecision(config, {
    nowMs: localTimeOf(day, '08:00') + 121_000,
    startedAtMs: localTimeOf(day, '07:00'),
    lastAutoRestartMs: 0,
    fired: new Set(),
    missed: missedWindow,
  })
  assert.equal(windowPassed.action, null)
  assert.equal(missedWindow.length, 1)
  assert.equal(missedWindow[0].reason, 'window-passed')

  // (c) 正常到点：不记错过，照常返回 key
  const missedNone = []
  const due = scheduleDecision(config, {
    nowMs: localTimeOf(day, '08:00') + 5_000,
    startedAtMs: localTimeOf(day, '07:00'),
    lastAutoRestartMs: 0,
    fired: new Set(),
    missed: missedNone,
  })
  assert.equal(due.action, 'restart')
  assert.equal(missedNone.length, 0, '正常触发不得记成错过')

  // (d) 同一次错过只记一次（fired 去重），下一轮心跳不再重复刷
  const fired = new Set()
  const first = []
  scheduleDecision(config, { nowMs: localTimeOf(day, '09:00'), startedAtMs: localTimeOf(day, '08:30'), lastAutoRestartMs: 0, fired, missed: first })
  const second = []
  scheduleDecision(config, { nowMs: localTimeOf(day, '09:01'), startedAtMs: localTimeOf(day, '08:30'), lastAutoRestartMs: 0, fired, missed: second })
  assert.equal(first.length, 1)
  assert.equal(second.length, 0, '同一次错过不能每 30 秒重复记一遍')

  for (const dispose of host.disposers) dispose()
  results.push({ case: '2026-12-11: missed daily schedules are recorded once, with the reason', passed: true })
  console.log('PASS SCHED MISSED: app-not-running / window-passed recorded once, normal fire not marked')
}

{
  // 2026-12-11：错过记录要经 /status 送到界面（面板据此解释「上次定时为什么没执行」）。
  const plannedAt = Date.now() - 60_000
  files.set(`${stateDir}\\schedule-state-${profileId}.json`, JSON.stringify({
    schema: 1,
    lastAutoRestartMs: 0,
    hits: [],
    fired: [],
    postpone: null,
    missed: [{ key: '2026-12-11 08:00', kind: 'restart', plannedAt, reason: 'app-not-running' }],
  }))
  const host = await boot({ restartId: null })
  const status = (await host.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.ok(status.scheduleMissed !== null && typeof status.scheduleMissed === 'object', 'status 必须带最近一次错过')
  assert.equal(status.scheduleMissed.reason, 'app-not-running')
  assert.equal(status.scheduleMissed.kind, 'restart')
  assert.ok(Number.isFinite(Date.parse(status.scheduleMissed.at)))
  for (const dispose of host.disposers) dispose()
  results.push({ case: '2026-12-11: /status exposes the latest missed schedule', passed: true })
  console.log('PASS SCHED MISSED STATUS: latest miss reaches the client')
}

{
  // 2026-12-11：错误码要翻成人话（用户可见文案不再直接露 EPERM/ESRCH）。
  const host = await boot({ restartId: null })
  const { describeProcess, describeFileError } = host.module.namespace.__test
  assert.match(describeProcess('unknown', 'EPERM'), /无权访问.*EPERM/u)
  assert.match(describeProcess('absent', 'ESRCH'), /进程已退出/u)
  assert.equal(describeProcess('present', null), '进程存在')
  assert.match(describeProcess('unknown', 'EWEIRD'), /探测不到该进程的状态.*EWEIRD/u)
  assert.match(describeFileError('EACCES'), /权限不足.*EACCES/u)
  assert.equal(describeFileError('JSON 解析失败'), 'JSON 解析失败', '已经是人话的不再套一层')
  for (const dispose of host.disposers) dispose()
  results.push({ case: '2026-12-11: process and file error codes are translated to plain words', passed: true })
  console.log('PASS CODE TEXT: EPERM/ESRCH/EACCES explained in plain words')
}

{
  // 2026-12-11：界面耗时取证 —— 客户端把 performance 节点报上来，宿主只写一行日志。
  const host = await boot({ restartId: null })
  const res = await host.request('/dsh-desktop-restart/api/prefs', 'POST',
    '/dsh-desktop-restart/api/prefs?clientTiming=r-1&pageMs=5200&domMs=4800&loadMs=5100&ackMs=300&ready=complete')
  assert.equal(res.status, 200)
  const log = files.get(`${stateDir}\\client-timing.log`)
  assert.ok(typeof log === 'string', 'client-timing.log 必须被写出')
  assert.ok(log.includes('restart=r-1') && log.includes('pageMs=5200') && log.includes('domMs=4800')
    && log.includes('loadMs=5100') && log.includes('ackMs=300'), '耗时字段要逐个落盘：' + String(log))
  assert.ok(log.includes('matched=0'), '没有本次 nonce 时要标成未匹配，不能冒充')
  assert.ok(log.includes('ready=complete'))

  // 换行注入必须被压平，不能伪造出第二条记录
  await host.request('/dsh-desktop-restart/api/prefs', 'POST',
    '/dsh-desktop-restart/api/prefs?clientTiming=r-2&ready=' + encodeURIComponent('a\nb'))
  const log2 = files.get(`${stateDir}\\client-timing.log`)
  assert.equal(log2.split('\n').filter(Boolean).length, 2, '两次请求只能产生两行：' + JSON.stringify(log2))
  assert.ok(!log2.includes('a\nb'), '换行必须被压平：' + JSON.stringify(log2))

  // 日志有上限：超过 64KB 要从最旧的整行开始丢
  const big = Array.from({ length: 400 }, (_, i) => '2026-12-11T00:00:00.000Z pad-' + String(i).padStart(4, '0') + ' ' + 'x'.repeat(200)).join('\n') + '\n'
  files.set(`${stateDir}\\client-timing.log`, big)
  await host.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?clientTiming=r-3')
  const capped = files.get(`${stateDir}\\client-timing.log`)
  assert.ok(capped.length <= 64 * 1024 + 256, '日志必须按 64KB 截断（实际 ' + String(capped.length) + '）')
  assert.ok(capped.includes('restart=r-3'), '截断后最新一行必须保留')

  for (const dispose of host.disposers) dispose()
  results.push({ case: '2026-12-11: client timing is logged, sanitized and capped', passed: true })
  console.log('PASS CLIENT TIMING: fields logged, newlines flattened, file capped at 64KB')
}

{
  // 2026-12-11：最近一次定时的「计划 vs 实际」要经 /status 送到界面。
  const plannedAt = Date.now() - 120_000
  files.set(`${stateDir}\\schedule-state-${profileId}.json`, JSON.stringify({
    schema: 1,
    lastAutoRestartMs: 0,
    hits: [],
    fired: [],
    postpone: null,
    missed: [],
    lastFire: { key: '2026-12-11 08:00', kind: 'restart', plannedAt, actualAt: plannedAt + 3000, driftMs: 3000 },
  }))
  const host = await boot({ restartId: null })
  const status = (await host.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.ok(status.scheduleLastFire !== null && typeof status.scheduleLastFire === 'object', 'status 必须带最近一次执行')
  assert.equal(status.scheduleLastFire.driftMs, 3000)
  assert.equal(status.scheduleLastFire.kind, 'restart')
  assert.ok(Number.isFinite(Date.parse(status.scheduleLastFire.plannedAt)))
  assert.ok(Number.isFinite(Date.parse(status.scheduleLastFire.actualAt)))
  for (const dispose of host.disposers) dispose()
  results.push({ case: '2026-12-11: /status exposes the last scheduled fire with its drift', passed: true })
  console.log('PASS SCHED LAST FIRE: planned vs actual reaches the client')
}

{
  // 2026-12-11：一键复制诊断摘要的宿主半 —— 只读、脱敏、方法受限。
  const host = await boot({ restartId: null })
  const res = await host.request('/dsh-desktop-restart/api/diagnostics', 'GET', '/dsh-desktop-restart/api/diagnostics')
  assert.equal(res.status, 200)
  const text = String(res.body.text ?? '')
  assert.ok(text.includes('dsh-desktop-restart 诊断摘要'), '要返回诊断摘要正文')
  assert.match(text, /版本: 0\.4\.5/u, '版本号来自 package.json')
  assert.match(text, /最近重启/u)
  assert.match(text, /定时:/u)
  assert.ok(!/[A-Za-z]:\\/u.test(text), '不得包含 Windows 绝对路径：' + text)
  assert.ok(!/\.exe/iu.test(text), '不得包含可执行文件名')
  const wrongMethod = await host.request('/dsh-desktop-restart/api/diagnostics', 'POST', '/dsh-desktop-restart/api/diagnostics')
  assert.equal(wrongMethod.status, 405, '只允许 GET')
  for (const dispose of host.disposers) dispose()
  results.push({ case: '2026-12-11: diagnostics summary is readable, redacted and GET-only', passed: true })
  console.log('PASS DIAGNOSTICS: summary text, redacted, GET only')
}

{
  // 2026-12-11：op 记录是原地改写，目录 mtime 不变 —— 终态写入必须立刻让历史缓存失效。
  const host = await boot({ restartId: null })
  const api = host.module.namespace.__test
  const id = 'epoch-op'
  const startedAt = new Date(Date.now() - 5000).toISOString()
  files.set(`${stateDir}\\op-${id}.json`, JSON.stringify({
    schema: 1, id, profileId, hostPid: 200, pid: 901, phase: 'launch', result: 'pending',
    startedAt, updatedAt: new Date().toISOString(), stages: {},
  }))
  const before = (await host.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.ok(!before.historyItems.some((item) => item.at === startedAt), 'pending 不该进历史')
  assert.ok(api.patchOp(id, { result: 'ok', phase: 'done', reason: null }) !== null, '写终态')
  const after = (await host.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.ok(after.historyItems.some((item) => item.at === startedAt && item.result === 'ok'),
    '终态写入后必须立刻出现在历史里（不能等 60 秒缓存过期）')
  for (const dispose of host.disposers) dispose()
  results.push({ case: '2026-12-11: a finished restart shows up in history immediately', passed: true })
  console.log('PASS HISTORY EPOCH: terminal write invalidates the history cache')
}

{
  // 2026-12-11：阶段耗时一直在 op 记录里，但界面从没拿到过 —— 历史明细要带上它。
  const host = await boot({ restartId: null })
  const id = 'stages-op'
  const startedAt = new Date(Date.now() - 3000).toISOString()
  files.set(`${stateDir}\\op-${id}.json`, JSON.stringify({
    schema: 1, id, profileId, hostPid: 200, pid: 901, phase: 'done', result: 'ok', reason: null,
    startedAt, updatedAt: new Date().toISOString(), windowMs: 24800,
    stages: { verify: 4200, stop: 3500, portWait: 300, launch: 4500, readyWait: 27800, ready: 1200 },
  }))
  const body = (await host.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  const item = body.historyItems.find((row) => row.at === startedAt)
  assert.ok(item, '历史明细里应有这条记录')
  assert.ok(item.stages !== null && typeof item.stages === 'object', '历史明细必须带阶段耗时')
  assert.equal(item.stages.readyWait, 27800)
  assert.equal(item.stages.verify, 4200)
  for (const dispose of host.disposers) dispose()
  results.push({ case: '2026-12-11: history items carry per-stage timings', passed: true })
  console.log('PASS HISTORY STAGES: stage timings reach the client')
}

{
  // 2026-12-08：设置页按钮的分支诊断必须落到文件里 —— 「点击毫无反应」无法从界面判断
  // 走了哪条分支，靠猜错过一次（Cordis 服务读属性抛错）。
  const host=await boot({restartId:null})
  const probe=await host.request('/dsh-desktop-restart/api/prefs','POST','/dsh-desktop-restart/api/prefs?panelProbe=no-layout-service')
  assert.equal(probe.status,200)
  const log=files.get(`${stateDir}\\panel-probe.log`)
  assert.ok(typeof log==='string'&&log.includes('no-layout-service'),'诊断分支要写进 panel-probe.log')
  // 换行与超长内容必须被压平，不能靠客户端自觉
  await host.request('/dsh-desktop-restart/api/prefs','POST','/dsh-desktop-restart/api/prefs?panelProbe='+encodeURIComponent('jumped\nsecond-line'))
  const log2=files.get(`${stateDir}\\panel-probe.log`)
  assert.ok(!log2.split('\n').filter(Boolean).some((line)=>line.endsWith('jumped')),'换行不得伪造出第二条记录')
  for(const dispose of host.disposers)dispose()
  results.push({case:'2026-12-08: the settings panel opener reports which branch it took into a log file',passed:true})
  console.log('PASS PANEL PROBE: branch diagnostics land in panel-probe.log with newlines flattened')
}

{
  const h=await requestFixture4a()
  const response=await h.post('force=1&now=1')
  assert.equal(response.status,202)
  const api=h.module.namespace.__test
  const lock=JSON.parse(files.get(api.RESTART_LOCK))
  assert.equal(lock.pid,901,'parent binds the lock to the spawned helper before acknowledging')
  const handoff=[...files.entries()].filter(([name])=>name.includes('handoff-')&&name.endsWith('.json')).map(([,value])=>JSON.parse(value)).find(value=>value.restartId===lock.token)
  assert.equal(handoff.exe,path.win32.basename(exe));assert.equal(handoff.exeFromEnv,true)
  api.releaseRestartLock(lock.token)
  for(const dispose of h.disposers)dispose()
  console.log('PASS BATCH1-1: normal request succeeds and lock PID is immediately transferred to helper')
}

{
  const h=await boot({restartId:null,entryConfig:{platformAuth:true}})
  const status=(await h.request('/dsh-desktop-restart/api/status','GET')).body
  assert.equal(status.platformAuth.available,false);assert.equal(status.enabled,false)
  for(const route of ['/dsh-desktop-restart/api/restart','/dsh-desktop-restart/api/prefs']){
    const result=await h.request(route,'POST',route)
    assert.equal(result.status,503);assert.match(result.body.error,/缺少平台鉴权服务/)
  }
  assert.equal(h.spawnCount(),0)
  for(const dispose of h.disposers)dispose()
  console.log('PASS BATCH2-9: missing platform auth disables status and rejects both write routes with 503')
}
{
  const h=await boot({restartId:null}),api=h.module.namespace.__test
  for(const [id,result,age] of [['old','ok',9],['recent','ok',2],['pending','pending',9],['unknown','unknown',9]])
    files.set(`${stateDir}\\op-orphan-${id}.json`,JSON.stringify({schema:1,id:'orphan-'+id,result,updatedAt:new Date(Date.now()-age*86400000).toISOString()}))
  api.pruneState(stateDir)
  assert.equal(files.has(`${stateDir}\\op-orphan-old.json`),false)
  for(const id of ['recent','pending','unknown'])assert.equal(files.has(`${stateDir}\\op-orphan-${id}.json`),true)
  for(const dispose of h.disposers)dispose()
  console.log('PASS BATCH2-14: seven-day terminal orphan records retire; recent/pending/unknown evidence stays')
}

// 2026-11-29 通读自查：定时那几行的「保存」读的是 prefs 响应里的 schedule，而这个响应一直没有它 ——
// 宿主写成功了，客户端却因为缺字段报「宿主太旧」并把整块定时设置变灰。用**真实宿主**（不 mock）
// 钉住三件事：保存后的响应必须带 schedule；schedule 必须反映刚写入的值；清空（=关闭）也要能回填。
{
  const h=await boot({restartId:null}),route='/dsh-desktop-restart/api/prefs'
  const saved=await h.request(route,'POST',route+'?schedRestartAt=11%3A00')
  assert.equal(saved.status,200,'saving a schedule time must succeed')
  assert.ok(saved.body.schedule && typeof saved.body.schedule==='object','the prefs response must carry schedule back — the settings rows read it, not /status')
  assert.equal(saved.body.schedule.restartAt,'11:00','schedule reflects the value just written')
  const forced=await h.request(route,'POST',route+'?schedForce=1')
  assert.equal(forced.body.schedule.force,true,'the forcing switch round-trips')
  const hours=await h.request(route,'POST',route+'?schedRestartHours=6')
  assert.equal(hours.body.schedule.restartHours,6,'the every-N-hours field round-trips')
  const cleared=await h.request(route,'POST',route+'?schedRestartAt=')
  assert.equal(cleared.body.schedule.restartAt,'','an empty value (= turn it off) round-trips as an empty string')
  assert.equal(cleared.body.schedule.restartHours,6,'clearing one field leaves the others alone')
  // 非法值照旧 400，不能因为补字段而放宽校验。
  const bad=await h.request(route,'POST',route+'?schedRestartAt=25%3A00')
  assert.equal(bad.status,400,'validation is unchanged')
  for(const dispose of h.disposers)dispose()
  console.log('PASS SCHED-1: the prefs response carries schedule so saving a schedule row no longer reads as "host too old"')
}

// 2026-11-30：历史统计口径换成「窗口关闭→窗口出现」（用户嘴里的重启时间）。
// 三次重启的真实值是 4.2 / 5.1 / 3.8 秒，而旧的 readyWait 是 32/33/25 秒 —— 差了一个量级。
// 钉住三件事：有 windowMs 就用它；统计只算有 windowMs 的样本；全都缺时才退回 readyWait 并标 metric。
{
  const h = await boot({ restartId: null })
  const api = h.module.namespace.__test
  // 用独立子目录：stateDir 里还有别的场景留下的 op，混进来会把样本数算错。
  const dir = `${stateDir}\\winmetric`
  const write = (id, op) => files.set(`${dir}\\op-${id}.json`, JSON.stringify({ schema: 1, id, profileId: 'p', result: 'ok', ...op }))
  write('win-1', { startedAt: '2026-11-30T03:00:07.000Z', updatedAt: '2026-11-30T03:00:48.000Z', stages: { readyWait: 32196 }, windowMs: 4200, windowAt: '2026-11-30T03:00:15.200Z' })
  write('win-2', { startedAt: '2026-11-30T02:16:13.000Z', updatedAt: '2026-11-30T02:16:56.000Z', stages: { readyWait: 33554 }, windowMs: 5100 })
  write('win-3', { startedAt: '2026-11-30T01:20:33.000Z', updatedAt: '2026-11-30T01:21:07.000Z', stages: { readyWait: 25376 }, windowMs: 3800 })
  write('old-1', { startedAt: '2026-11-20T01:20:33.000Z', updatedAt: '2026-11-20T01:21:07.000Z', stages: { readyWait: 30000 } })
  const history = api.restartHistory(dir, 10)
  const wins = history.items.filter((row) => Number.isFinite(row.windowMs))
  assert.equal(wins.length, 3, 'the rows carry windowMs when the helper recorded it')
  assert.equal(history.items.find((row) => row.at.startsWith('2026-11-20')).windowMs, null, 'an old record has no windowMs — it is not invented')
  assert.equal(history.stats.metric, 'window', 'window spans win the metric when any exist')
  assert.equal(history.stats.n, 3, 'the median counts window samples only — mixing readyWait would inflate it 6x')
  assert.equal(history.stats.medianMs, 4200, 'median of 3.8 / 4.2 / 5.1 is 4.2s')
  assert.equal(history.stats.maxMs, 5100, 'slowest window span')
  // 全部缺 windowMs（老库）→ 退回 readyWait，并如实标 metric，界面才有依据说「约」。
  const fallbackDir = `${dir}\\fallback`
  files.set(`${fallbackDir}\\op-legacy.json`, JSON.stringify({ schema: 1, id: 'legacy', profileId: 'p', result: 'ok', startedAt: '2026-11-19T01:00:00.000Z', updatedAt: '2026-11-19T01:01:00.000Z', stages: { readyWait: 28000 } }))
  const legacy = api.restartHistory(fallbackDir, 10)
  assert.equal(legacy.stats.metric, 'readyWait', 'with no window data the metric falls back honestly')
  assert.equal(legacy.stats.medianMs, 28000)
  for (const dispose of h.disposers) dispose()
  console.log('PASS WINDOW-METRIC: restart history reports window-close→window-shown, and falls back honestly')
}

for(const [value,expected] of [[undefined,false],[false,false],[true,true],['true',false]]) {
  const h=await boot({restartId:null,entryConfig:{headerRefresh:value}})
  const result=await h.request('/dsh-desktop-restart/api/status','GET')
  assert.equal(result.body.entries.headerRefresh,expected)
  for(const dispose of h.disposers)dispose()
  console.log('PASS UI CLEANUP HOST: headerRefresh config='+String(value)+' => '+expected)
}

{
  const h=await boot({restartId:null,fakeHelper:true,spawnError:'EACCES'})
  const response=await h.request('/dsh-desktop-restart/api/restart','POST','/dsh-desktop-restart/api/restart?force=1&now=1')
  assert.equal(response.status,500)
  assert.match(response.body.error,/fixture spawn denied/)
  const api=h.module.namespace.__test
  assert.equal(files.has(api.RESTART_LOCK),false,'failed asynchronous spawn releases owned lock')
  const status=(await h.request('/dsh-desktop-restart/api/status','GET')).body
  assert.equal(status.restartBusy,false)
  assert.equal(status.restartOp.reason,'helper-spawn-failed')
  for(const dispose of h.disposers)dispose()
  console.log('PASS REPAIR F1: asynchronous helper EACCES becomes HTTP500; failure recorded, lock released, host remains responsive')
}
{
  const off=await boot({restartId:null})
  const status=await off.request('/dsh-desktop-restart/api/status','GET')
  assert.equal(status.body.menuTraceEnabled,false)
  assert.equal((await off.request('/dsh-desktop-restart/api/prefs','POST','/dsh-desktop-restart/api/prefs?menuTrace=%7B%7D')).status,404)
  for(const dispose of off.disposers)dispose()
  files.set(stateDir+'\\menu-trace-control.json',JSON.stringify({enabled:true}))
  const h=await boot({restartId:null})
  assert.equal((await h.request('/dsh-desktop-restart/api/status','GET')).body.menuTraceEnabled,true)
  for(let i=0;i<51;i++){
    const data={id:'1000-'+i,startedAt:1000,endReason:'timeout',events:[{at:1000,type:'probe',outcome:'trigger-not-open',expanded:'false',connected:true,menus:0,menuitem:false,viewport:false,secret:'do-not-save'}]}
    const response=await h.request('/dsh-desktop-restart/api/prefs','POST','/dsh-desktop-restart/api/prefs?menuTrace='+encodeURIComponent(JSON.stringify(data)))
    assert.equal(response.status,200)
  }
  const raw=files.get(stateDir+'\\menu-trace-'+profileId+'.json')
  const data=JSON.parse(raw)
  assert.equal(data.sessions.length,50);assert.equal(data.sessions[0].id,'1000-1')
  assert.ok(!raw.includes('do-not-save'))
  files.delete(stateDir+'\\menu-trace-control.json')
  for(const dispose of h.disposers)dispose()
  console.log('PASS MENU TRACE: off by default; authenticated receiver opt-in; 50-session ring; extra fields discarded')
}

// 2026-11-20：清空已读诊断只能删已读 —— 未读是用户还没看见的告警，清掉等于藏起来。
{
  const { mkdtempSync, writeFileSync, existsSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'dshdr-notice-'))
  const profileId = 'clear-fixture'
  const prefix = 'notice-' + profileId + '-'
  const make = (id, at) => writeFileSync(join(dir, id + '.json'), JSON.stringify({
    profileId, id, result: 'failed', reason: 'stop-failed', summary: 'fixture ' + id,
    at, details: { stages: {} },
  }), 'utf8')
  const read = prefix + 'aaa-failed'
  const unread = prefix + 'bbb-failed'
  make(read, '2026-11-19T00:00:00.000Z')
  make(unread, '2026-11-19T01:00:00.000Z')
  writeFileSync(join(dir, read + '.read'), '', 'utf8')
  const store = createNoticeStore({ dir, profileId, io: (await import('node:fs')).default, send: () => ({ status: 'failed', code: 'notifications-disabled' }) })
  assert.equal(store.list().length, 2)
  const removed = store.clearRead()
  assert.equal(removed, 1, 'only the read entry is cleared')
  assert.equal(existsSync(join(dir, read + '.json')), false, 'the read record is gone')
  assert.equal(existsSync(join(dir, read + '.read')), false, 'the read marker is gone')
  assert.equal(existsSync(join(dir, unread + '.json')), true, 'the unread record is untouched')
  assert.equal(store.list().length, 1, 'the unread entry is still listed')
  assert.equal(store.clearRead(), 0, 'a second clear is a no-op')
  rmSync(dir, { recursive: true, force: true })
  console.log('PASS NOTICE CLEAR: clears read entries only; unread alerts survive; second call is a no-op')
}

// Drive the registered timer and real HTTP routes against a fresh in-memory profile.
const scheduleStart = new Date(2026, 0, 15, 8, 59).getTime()
const dailyClose = { schedShutdownAt: '09:00', schedShutdownAtOn: true }
async function scheduleFixture(settings, options = {}, at = scheduleStart) {
  if (settings !== null) {
    files.clear()
    files.set(`${profileDir}\\package.json`, '{}')
    files.set(profileSettingsPath, JSON.stringify(settings))
  }
  let now = at
  let busy = false
  class ScheduleClock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])) }
    static now() { return now }
  }
  const host = await boot({ clock: ScheduleClock, restartId: '', fakeHelper: true,
    agentsList: () => busy ? [{ id: 'task', status: 'running' }] : [], ...options })
  const post = (name, query) => {
    const route = '/dsh-desktop-restart/api/' + name
    return host.request(route, 'POST', route + '?' + query)
  }
  const statusPath = '/dsh-desktop-restart/api/status'
  return {
    ...host, post,
    act: (item, action = 'skip') => post('schedule', 'action=' + action + '&occurrence=' + encodeURIComponent(item.occurrence)),
    status: async () => (await host.request(statusPath, 'GET', statusPath)).body,
    setBusy: active => { busy = active },
    setTime: time => { now = time },
    async tick(time) {
      now = time
      const interval = host.intervals.find(t => t.ms === 30_000 && !t.cancelled)
      // 和真实 setInterval 一样，调用者无需等待扫描等异步任务收尾。
      if (interval) void interval.fn()
      await settle4a()
    },
  }
}

for (const ended of ['cancelled', 'expired']) {
  const h = await scheduleFixture({ schedShutdownAt: '10:00', schedShutdownAtOn: true })
  h.setBusy(true)
  const { id } = (await h.post('restart', 'wait=1')).body.restartRequest
  assert.equal((await h.status()).scheduleNext, null)
  if (ended === 'cancelled') await h.post('restart', 'cancelWait=1&request=' + id)
  else h.setTime(scheduleStart + 31 * 60_000)
  h.setBusy(false)
  const state = await h.status()
  assert.equal(state.restartRequest.state, 'terminal')
  assert.equal(state.scheduleNext?.kind, 'shutdown', ended + ' manual request no longer blocks schedules')
  assert.equal(state.scheduleNextAll.length, 1)
  await h.tick(scheduleStart + 61 * 60_000)
  assert.equal(h.spawnCount(), 1)
}
console.log('PASS RELIABILITY: terminal manual requests leave the daily schedule visible and runnable')

for (const reason of ['disabled', 'installing', 'corrupt-lock', 'record-failed', 'launch-failed', 'success']) {
  const h = await scheduleFixture({ ...dailyClose, schedForce: reason === 'installing' }, {
    entryConfig: { enabled: reason !== 'disabled' }, spawnError: reason === 'launch-failed' ? 'EACCES' : null,
  })
  const lock = stateDir + '\\restart.lock'
  if (reason === 'installing') files.set(profileDir + '\\.plugin-manager\\run.json', JSON.stringify({ pid: 444, grouped: false }))
  if (reason === 'corrupt-lock') files.set(lock, '{')
  failOpWrites = reason === 'record-failed'
  try { await h.tick(scheduleStart + 61_000) } finally { failOpWrites = false }
  assert.equal(h.spawnCount(), ['success', 'launch-failed'].includes(reason) ? 1 : 0, reason)
  assert.equal(files.has(markerPath), false, 'stop-only must not create a new restart receipt')
  if (reason === 'corrupt-lock') assert.equal(files.get(lock), '{', 'do not remove another instance’s lock')
  else if (reason === 'success') {
    const handoff = [...files].find(([name]) => name.includes('handoff-'))
    assert.equal(JSON.parse(handoff[1]).stopOnly, true)
    assert.equal(JSON.parse(handoff[1]).authCookie, undefined)
    assert.equal(JSON.parse(files.get(lock)).pid, 901, 'helper keeps the lock')
  } else {
    assert.equal(files.has(lock), false, reason + ' must not strand a lock')
    if (reason === 'record-failed') assert.equal((await h.post('restart', 'wait=1')).status, 202)
  }
}
console.log('PASS RELIABILITY: scheduled close honors hard protections and releases only its own failed handoff')

{
  const h = await scheduleFixture({ ...dailyClose, entries: { footer: false }, hideContact: true })
  const original = files.get(profileSettingsPath)
  for (const patch of ['warnExpire=12', 'entry-panel=0', 'entriesImport=%7B%22panel%22%3Afalse%7D&hideContactImport=0']) {
    failNextSettingsRead = true
    const r = await h.post('prefs', patch)
    assert.equal(r.status, 500, patch + ' must not overwrite unread settings')
    assert.equal(files.get(profileSettingsPath), original)
  }
  for (const invalid of ['{', '[]', 'null']) {
    files.set(profileSettingsPath, invalid)
    assert.equal((await h.post('prefs', 'warnExpire=12')).status, 500)
    assert.equal(files.get(profileSettingsPath), invalid)
  }
  files.delete(profileSettingsPath)
  assert.equal((await h.post('prefs', 'warnExpire=12')).status, 200, 'a new user can still save')
}
console.log('PASS RELIABILITY: a transient settings read failure or corrupt JSON never erases preferences')

{
  const h = await scheduleFixture({ ...dailyClose, schedShutdownAt: '09:01', schedRestartAt: '09:00' })
  h.setTime(scheduleStart + 59_900)
  const item = (await h.status()).scheduleNext
  assert.ok(item.occurrence, 'the displayed run has a stable identity')
  assert.equal(item.occurrence, (await h.status()).scheduleNextAll[0].occurrence)
  assert.equal((await h.post('schedule', 'action=skip')).status, 409)
  h.setTime(scheduleStart + 60_100)
  assert.equal((await h.act(item)).status, 200, 'can still cancel the displayed run before handoff')
  assert.equal((await h.act(item)).status, 409, 'repeated click cannot skip a different run')
  await h.tick(scheduleStart + 61_000)
  assert.equal(h.spawnCount(), 0)
  assert.equal((await h.status()).scheduleNext.kind, 'shutdown')
  await h.tick(scheduleStart + 121_000)
  assert.equal(h.spawnCount(), 1)
  assert.equal((await h.status()).scheduleLastFire.kind, 'shutdown')
}
{
  const h = await scheduleFixture(dailyClose, { authThrows: true })
  const item = (await h.status()).scheduleNext
  assert.equal((await h.act(item)).status, 503)
  assert.equal((await h.status()).scheduleNext.at, item.at)
}
console.log('PASS RELIABILITY: schedule actions target one displayed occurrence and require platform admission')

for (const action of ['postpone&minutes=30', 'skip']) {
  const h = await scheduleFixture(dailyClose)
  const before = (await h.status()).scheduleNext
  failScheduleWrites = true
  let r
  try { r = await h.act(before, action) } finally { failScheduleWrites = false }
  assert.equal(r.status, 500, action + ' must report failure to persist')
  assert.equal(r.body.ok, false)
  assert.deepEqual((await h.status()).scheduleNext, before, 'no phantom change in memory')
  assert.equal((await h.act(before, action)).status, 200, 'retry after storage recovered')
  const after = (await h.status()).scheduleNext
  assert.notEqual(after.at, before.at)
  const reopened = await scheduleFixture(null)
  assert.equal((await reopened.status()).scheduleNext.at, after.at)
  assert.equal((await reopened.act(before, action)).status, 409, 'pre-reload command is stale')
}
console.log('PASS RELIABILITY: failed postpone and skip preserve state, durable retries survive reopen')

for (const hours of [1, 4, 12]) {
  const h = await scheduleFixture({ schedRestartHours: hours, schedHoursOn: true })
  const one = (await h.status()).scheduleNext
  const period = hours * 3_600_000
  h.setTime(scheduleStart + period / 2)
  assert.equal((await h.act(one)).status, 200)
  const expected = scheduleStart + 2 * period
  assert.equal(Date.parse((await h.status()).scheduleNext.at), expected, 'skip exactly one interval, no fake restart')
  await h.tick(scheduleStart + period + 1_000)
  assert.equal(h.spawnCount(), 0, 'skipped interval stays skipped')
  await h.tick(expected + 1_000)
  assert.equal(h.spawnCount(), 1)
}
{
  const h = await scheduleFixture({ schedShutdownAt: '08:30' })
  const tomorrow = (await h.status()).scheduleNext
  assert.equal((await h.act(tomorrow)).status, 200)
  assert.equal((await h.status()).scheduleNext.at, new Date(2026, 0, 17, 8, 30).toISOString())
  await h.tick(Date.parse(tomorrow.at))
  assert.equal(h.spawnCount(), 0)
}
console.log('PASS RELIABILITY: skipping an interval or tomorrow advances the actual schedule by one slot')

for (const change of ['disable', 'toggle', 'retime', 'unrelated']) {
  const h = await scheduleFixture({ ...dailyClose, schedRestartAt: '13:00' })
  const item = (await h.status()).scheduleNext
  assert.equal((await h.act(item, 'postpone&minutes=30')).status, 200)
  const later = (await h.status()).scheduleNext
  assert.equal(later.source, 'postponed')
  if (change === 'disable' || change === 'toggle') {
    await h.post('prefs', 'schedShutdownAtOn=0')
    const state = await h.status()
    assert.equal(state.schedule.shutdownAt, '09:00')
    assert.equal(state.schedulePostponed, null)
    assert.equal(state.scheduleNext.kind, 'restart')
    if (change === 'toggle') await h.post('prefs', 'schedShutdownAtOn=1')
  } else await h.post('prefs', change === 'retime' ? 'schedShutdownAt=11%3A00' : 'schedRestartAt=14%3A00')
  const reopened = await scheduleFixture(null)
  await reopened.tick(scheduleStart + 31 * 60_000)
  assert.equal(reopened.spawnCount(), change === 'unrelated' ? 1 : 0, change + ' across reopen')
}
{
  const h = await scheduleFixture({ schedRestartHours: 12 })
  await h.act((await h.status()).scheduleNext)
  await h.post('prefs', 'schedRestartHours=2')
  assert.equal(Date.parse((await h.status()).scheduleNext.at), scheduleStart + 2 * 3_600_000)
}
console.log('PASS RELIABILITY: changing one rule invalidates only its own postponed or skipped interval')

for (const end of ['idle', 'still-busy', 'slept', 'cancel', 'postpone', 'disable']) {
  const h = await scheduleFixture(dailyClose)
  h.setBusy(true)
  await h.tick(scheduleStart + 61_000)
  const due = await h.status()
  assert.equal(due.scheduleLastFire, null, 'merely waiting did not execute a close')
  assert.equal(due.scheduleNext.waitingForIdle, true)
  assert.equal(due.scheduleNext.at, new Date(scheduleStart + 60_000).toISOString())
  await h.tick(scheduleStart + 91_000)
  assert.equal(h.spawnCount(), 0)
  if (end === 'cancel' || end === 'postpone') {
    if (end === 'postpone') h.setTime(scheduleStart + 5 * 60_000)
    const r = await h.act(due.scheduleNext, end === 'cancel' ? 'skip' : 'postpone&minutes=30')
    assert.equal(r.status, 200)
    if (end === 'postpone') assert.equal(Date.parse((await h.status()).scheduleNext.at), scheduleStart + 35 * 60_000)
  }
  if (end === 'disable') await h.post('prefs', 'schedShutdownAtOn=0')
  h.setBusy(end === 'still-busy')
  const timeout = ['slept', 'still-busy'].includes(end)
  const when = scheduleStart + (timeout ? 32 * 60_000 : 6 * 60_000)
  await h.tick(when)
  await h.tick(when + 30_000)
  const after = await h.status()
  assert.equal(h.spawnCount(), end === 'idle' ? 1 : 0, end + ' after waiting for idle')
  if (end === 'idle') assert.equal(Date.parse(after.scheduleLastFire.actualAt), when)
  else assert.equal(after.scheduleLastFire, null)
  if (timeout) assert.equal(after.scheduleMissed.reason, 'idle-timeout')
  if (end === 'disable') assert.equal(after.scheduleNext, null)
}
console.log('PASS RELIABILITY: scheduled close waits, remains cancellable and expires after 30 minutes even across sleep')

for (const mode of ['sleep', 'reopen', 'early-reopen']) {
  const h = await scheduleFixture(dailyClose)
  await h.act((await h.status()).scheduleNext, 'postpone&minutes=30')
  const due = scheduleStart + 31 * 60_000
  const current = mode === 'sleep' ? h : await scheduleFixture(null, {}, due + (mode === 'reopen' ? 1_000 : -1_000))
  await current.tick(due + (mode === 'sleep' ? 121_000 : 2_000))
  assert.equal(current.spawnCount(), mode === 'early-reopen' ? 1 : 0, mode + ' must honor the scheduled window')
  const now = await current.status()
  assert.equal(now.schedulePostponed, null)
  if (mode !== 'early-reopen') {
    assert.equal(now.scheduleMissed.reason, mode === 'reopen' ? 'app-not-running' : 'window-passed')
    assert.equal(now.scheduleMissed.at, new Date(due).toISOString())
  }
}
console.log('PASS RELIABILITY: a postponed close survives reopening before its due time and never fires after a missed window')

for (const end of ['wait-then-run', 'cancel', 'disable', 'retime', 'failed', 'installing', 'timeout']) {
  const h = await scheduleFixture({ schedRestartAt: '09:00' }, { spawnError: end === 'failed' ? 'EACCES' : null })
  if (end === 'installing') files.set(profileDir + '\\.plugin-manager\\run.json', JSON.stringify({ pid: 444, grouped: false }))
  h.setBusy(!['failed', 'installing'].includes(end))
  await h.tick(scheduleStart + 61_000)
  const pending = await h.status()
  assert.equal(pending.scheduleLastFire, null, 'no handoff yet for ' + end)
  if (end === 'failed' || end === 'installing') {
    assert.equal(pending.scheduleMissed.reason, end === 'failed' ? 'failed' : 'blocked')
    assert.equal(h.spawnCount(), end === 'failed' ? 1 : 0)
    continue
  }
  assert.equal(pending.restartRequest.state, 'waiting')
  if (end === 'cancel') await h.post('restart', 'cancelWait=1&request=' + pending.restartRequest.id)
  if (end === 'disable') await h.post('prefs', 'schedRestartAtOn=0')
  if (end === 'retime') await h.post('prefs', 'schedRestartAt=15%3A00')
  h.setBusy(false)
  const when = scheduleStart + (end === 'timeout' ? 32 * 60_000 : 66_000)
  h.setTime(when)
  const probe = h.timers.find(t => !t.cancelled && t.ms === 5_000)
  if (probe) probe.fn()
  await settle4a()
  const state = await h.status()
  assert.equal(h.spawnCount(), end === 'wait-then-run' ? 1 : 0, end)
  if (end === 'wait-then-run') assert.equal(Date.parse(state.scheduleLastFire.actualAt), when)
  else {
    assert.equal(state.scheduleLastFire, null)
    assert.equal(state.restartRequest.state, 'terminal')
  }
  if (end === 'timeout') assert.equal(state.scheduleMissed.reason, 'idle-timeout')
}
console.log('PASS RELIABILITY: scheduled restarts stay bound to their rule through waiting and only report successful handoffs')

{
  const badFile = stateDir + '\\schedule-state-' + profileId + '.json'
  await scheduleFixture(dailyClose)
  files.set(badFile, '{broken')
  const h = await scheduleFixture(null)
  const initial = await h.status()
  assert.equal(initial.scheduleUnavailable, true, 'reject automation without reliable cancellation history')
  assert.equal(initial.scheduleNext, null)
  await h.tick(scheduleStart + 61_000)
  assert.equal(h.spawnCount(), 0)
  assert.equal(files.get(badFile), '{broken')
  assert.equal((await h.post('restart', 'wait=1')).status, 202, 'manual restart remains available')
}
{
  const h = await scheduleFixture(dailyClose)
  failScheduleWrites = true
  try { await h.tick(scheduleStart + 61_000) } finally { failScheduleWrites = false }
  assert.equal(h.spawnCount(), 0)
  assert.equal((await h.status()).scheduleLastFire, null)
}
console.log('PASS RELIABILITY: failed state loading or reservation prevents automatic handoff and preserves manual restart')

{
  let scans = 0
  const h = await scheduleFixture({ ...dailyClose, sweep: true }, { sweepImpl: async () => { scans += 1 } })
  const start = h.timers.find(t => t.ms === 10_000)
  for (const dispose of h.disposers) dispose()
  assert.equal(start.cancelled, true, 'startup scan cancelled during unload')
  assert.equal(h.intervals.some(t => !t.cancelled), false)
  h.setTime(scheduleStart + 61_000)
  start.fn()
  await h.intervals[0].fn()
  await settle4a()
  assert.equal(scans, 0, 'even a queued callback is inert')
  assert.equal(h.spawnCount(), 0)
}
console.log('PASS RELIABILITY: unloading clears automation and prevents stale startup scans')

{
  await scheduleFixture({ schedRestartAt: '09:00', schedRestartAtOn: true, schedRestartHours: 8, schedHoursOn: true })
  const savedState = stateDir + '\\schedule-state-' + profileId + '.json'
  const hits = [scheduleStart - 300_000, scheduleStart - 60_000]
  files.set(savedState, JSON.stringify({ schema: 1, hits }))
  const h = await scheduleFixture(null)
  failSettingsWrites = true
  try { await h.tick(scheduleStart + 30_000) } finally { failSettingsWrites = false }
  assert.deepEqual(JSON.parse(files.get(savedState)).hits, hits, 'never clear the breaker until disable is durable')
  await h.tick(scheduleStart + 61_000)
  const status = await h.status()
  assert.equal(h.spawnCount(), 0)
  assert.equal(status.schedule.on.restartAt, false)
  assert.equal(status.schedule.on.hours, false)
  assert.equal(status.schedule.restartAt, '09:00')
  assert.equal(status.schedule.restartHours, 8)
}
console.log('PASS RELIABILITY: restart breaker remains effective across failed settings writes')

for (const operation of ['restart','shutdown']) {
  let finish
  let shouldStop
  const h = await scheduleFixture(operation === 'shutdown' ? dailyClose : { schedRestartAt: '09:00' }, {
    sweepImpl: options => new Promise(resolve => {
      shouldStop = options.shouldStop
      finish = () => resolve({ scanned: 0, candidates: [], skipped: [], failed: [], removed: [], partial: true })
    }),
  })
  const request = h.post('prefs', 'run=1')
  const item = (await h.status()).scheduleNext
  await h.tick(scheduleStart + 61_000)
  assert.equal(shouldStop(), true, 'an automatic action stops a running scan')
  assert.equal(h.spawnCount(), 0, 'wait for the scan to finish')
  assert.equal((await h.act(item)).status, 200, 'still cancellable before the scan has finished')
  finish()
  await request
  await settle4a()
  assert.equal(h.spawnCount(), 0)
  assert.equal((await h.status()).scheduleLastFire, null)
}
console.log('PASS RELIABILITY: automatic close and restart can be cancelled while a sweep is draining')

const scheduleFile = stateDir + '\\schedule-state-' + profileId + '.json'
const readSchedule = () => JSON.parse(files.get(scheduleFile))
{
  const h = await scheduleFixture({ schedRestartHours: 12, schedHoursOn: true })
  const now = scheduleStart + 3 * 86_400_000
  h.setTime(now)
  const { schedule, scheduleNext } = await h.status()
  assert.ok(Date.parse(scheduleNext.at) < now - 12 * 3_600_000)
  assert.equal((await h.act(scheduleNext)).status, 200)
  const { intervalAfter, lastAutoRestartMs } = readSchedule()
  assert.equal(intervalAfter.at, now + 12 * 3_600_000, 'F2: a missed interval restarts the full clock on skip')
  assert.equal(lastAutoRestartMs, 0, 'skipping never claims a successful restart')
  const ctx = { nowMs: now + 30_000, startedAtMs: scheduleStart, lastAutoRestartMs, intervalAfterMs: intervalAfter.at, fired: new Set() }
  assert.equal(h.module.namespace.__test.scheduleDecision(schedule, ctx).action, null)
  await h.tick(ctx.nowMs)
  assert.equal(h.spawnCount(), 0)
  assert.equal(Date.parse((await h.status()).scheduleNext.at), intervalAfter.at)
}
console.log('PASS RELIABILITY: F2 skip after three days defers the 12-hour interval beyond the next tick')

for (const kind of ['shutdown', 'restart']) {
  for (const end of ['resume', 'expired', 'timeout', 'cancel', 'rule-changed']) {
    const first = await scheduleFixture(kind === 'shutdown' ? dailyClose : { schedRestartAt: '09:00' })
    first.setBusy(true)
    const since = scheduleStart + 61_000
    await first.tick(since)
    const wait = readSchedule().pendingWait
    assert.equal(wait?.kind, kind, 'F1: persist the active wait with the daily claim')
    assert.equal(wait.sinceMs, since)
    assert.equal(wait.at, scheduleStart + 60_000)
    assert.ok(wait.rule)
    for (const dispose of first.disposers) dispose()
    if (end === 'rule-changed') files.set(profileSettingsPath, JSON.stringify({ schedRestartAt: '16:00' }))
    const reopenedAt = since + (end === 'expired' ? 40 : 5) * 60_000
    const h = await scheduleFixture(null, {}, reopenedAt)
    const s = await h.status()
    assert.equal(h.spawnCount(), 0, 'F1: boot never executes a pending action')
    if (end === 'expired' || end === 'rule-changed') {
      const expectedReason = end === 'expired' ? 'expired-while-closed' : 'rule-changed'
      assert.equal(readSchedule().pendingWait, null)
      assert.equal(readSchedule().missed[0].reason, expectedReason)
      assert.equal(s.scheduleMissed.reason, expectedReason)
      assert.notEqual(s.scheduleNext?.waitingForIdle, true)
      continue
    }
    assert.equal(s.scheduleNext.waitingForIdle, true)
    assert.equal(s.scheduleNext.kind, kind)
    assert.equal(readSchedule().pendingWait.sinceMs, since, 'reload does not buy another 30 minutes')
    if (kind === 'restart') assert.equal(Date.parse(s.restartRequest.deadlineAt), since + 30 * 60_000)
    if (end === 'cancel') {
      const cancel = kind === 'shutdown' ? await h.act(s.scheduleNext)
        : await h.post('restart', 'cancelWait=1&request=' + s.restartRequest.id)
      assert.equal(cancel.status, 200)
    }
    const when = end === 'timeout' ? since + 30 * 60_000 : reopenedAt + 30_000
    h.setTime(when)
    if (kind === 'restart') h.timers.find(t => !t.cancelled && t.ms === 5_000)?.fn()
    await h.tick(when)
    assert.equal(h.spawnCount(), end === 'resume' ? 1 : 0, kind + ' after reopen: ' + end)
    assert.equal(readSchedule().pendingWait, null)
    if (end === 'timeout') assert.equal((await h.status()).scheduleMissed.reason, 'idle-timeout')
    const again = await scheduleFixture(null, {}, when + 1000)
    assert.notEqual((await again.status()).scheduleNext?.waitingForIdle, true, 'no duplicate wait on the next boot')
  }
}
console.log('PASS RELIABILITY: F1 restores both waits within their original deadline, never runs on boot or after expiry')

{
  const h = await scheduleFixture({ schedRestartAt: '09:00', countdown: 10 })
  await h.tick(scheduleStart + 61_000)
  h.setBusy(true)
  h.setTime(scheduleStart + 62_000)
  h.timers.find(t => !t.cancelled && t.ms === 1_000).fn()
  await settle4a()
  const paused = (await h.status()).restartRequest
  assert.equal(paused.state, 'paused')
  for (const dispose of h.disposers) dispose()
  const reopened = await scheduleFixture(null, {}, scheduleStart + 90_000)
  const restored = (await reopened.status()).restartRequest
  assert.equal(restored.state, 'paused', 'F1: a pending decision is not consent to restart on reload')
  assert.notEqual(restored.ask, paused.ask)
  assert.equal(restored.deadlineAt, paused.deadlineAt)
  assert.equal(reopened.spawnCount(), 0)
  failScheduleWrites = true
  try {
    assert.equal((await reopened.post('restart', 'cancelWait=1&request=' + restored.id)).status, 500)
    assert.equal((await reopened.status()).restartRequest.state, 'paused')
  } finally { failScheduleWrites = false }
  assert.equal((await reopened.post('restart', 'cancelWait=1&request=' + restored.id)).status, 200)
  assert.equal(readSchedule().pendingWait, null)
}
console.log('PASS RELIABILITY: F1 preserve a paused decision across reload and only confirm a durable cancellation')

for (const change of ['busy', 'unknown', 'forced']) {
  let probes = 0
  let idle = false
  const h = await scheduleFixture({ ...dailyClose, schedForce: change === 'forced' }, {
    agentsList: () => {
      probes += 1
      if (idle || (probes === 1 && change !== 'forced')) return []
      return change === 'unknown' ? null : [{ id: 'late-message', status: 'running' }]
    },
  })
  h.setTime(scheduleStart + 61_000)
  const result = await h.intervals.find(t => t.ms === 30_000).fn()
  await settle4a()
  const forced = change === 'forced'
  assert.equal(h.spawnCount(), forced ? 1 : 0, 'F4: second check catches ' + change + ' before shutdown')
  assert.equal(result.status, 202)
  if (forced) {
    assert.notEqual(result.body.waiting, true)
  } else {
    assert.equal(result.body.waiting, true)
    assert.equal((await h.status()).scheduleNext.waitingForIdle, true)
    assert.equal(readSchedule().pendingWait.sinceMs, scheduleStart + 61_000)
    assert.equal(readSchedule().lastFire, null)
    assert.deepEqual(readSchedule().missed, [])
    idle = true
    await h.tick(scheduleStart + 91_000)
    assert.equal(h.spawnCount(), 1)
  }
  assert.equal(readSchedule().pendingWait, null)
  assert.equal(readSchedule().lastFire.kind, 'shutdown')
}
console.log('PASS RELIABILITY: F4 recheck idle at shutdown handoff; busy or unknown waits, explicit force still closes')

{
  const h = await scheduleFixture({ countdown: 9, warnExpire: 22, sweep: true, sweepDelete: true, hideContact: true,
    authCookieBackup: true, entries: { footer: false }, schedRestartHours: 12 })
  const before = h.settingsReads()
  const status = await h.status()
  assert.equal(h.settingsReads() - before, 1, 'F3: settings reads per complete status')
  assert.deepEqual([status.countdownSeconds, status.warnExpireSeconds, status.sweep.enabled, status.sweepDelete,
    status.hideContact, status.hideContactStored, status.authCookie.backup, status.entries.footer, status.schedule.restartHours],
  [9, 22, true, true, true, true, true, false, 12])
  files.set(profileSettingsPath, JSON.stringify({ countdown: 12 }))
  const again = await h.status()
  assert.equal(h.settingsReads() - before, 2)
  assert.equal(again.countdownSeconds, 12)
  assert.equal(again.hideContactStored, false)
  const path = '/dsh-desktop-restart/api/status'
  await h.request(path, 'GET', path + '?recoveryOnly=1')
  assert.equal(h.settingsReads() - before, 2, 'recovery-only stays lightweight')
}
console.log('PASS RELIABILITY: F3 one fresh settings read per full status and none for recovery-only')

{
  const h = await scheduleFixture({ schedRestartHours: 6, schedHoursOn: false })
  assert.equal(h.intervals.length, 0, 'F5: no timer when all schedules are off')
  const reads = h.settingsReads()
  await h.tick(scheduleStart + 30_000)
  assert.equal(h.settingsReads(), reads)
  assert.equal((await h.post('prefs', 'schedHoursOn=1')).status, 200)
  assert.equal(h.intervals.length, 1)
  await h.post('prefs', 'schedShutdownAt=11%3A30&schedShutdownAtOn=1')
  await h.post('prefs', 'schedHoursOn=0')
  assert.equal(h.intervals.length, 1, 'rule changes do not duplicate the clock')
  assert.equal(h.intervals[0].cancelled, false)
  await h.post('prefs', 'schedShutdownAtOn=0')
  assert.equal(h.intervals[0].cancelled, true, 'last active rule removed')
  await h.post('prefs', 'schedRestartAt=12%3A00&schedRestartAtOn=1')
  assert.equal(h.intervals.length, 2)
  assert.equal(h.intervals[1].cancelled, false)
  for (const dispose of h.disposers) dispose()
  assert.equal(h.intervals[1].cancelled, true)
}
console.log('PASS RELIABILITY: F5 no clock or periodic reads until enabled, one active timer, cleanup on disable and unload')

{
  // 用测试夹具在排程与请求之间复制对象，模拟相同的计划经序列化后再交接。
  const restartServicePath = new URL('./host/restart-service.js', sourcePath)
  const restartServiceCode = nativeFs.readFileSync(restartServicePath, 'utf8')
  const copied = restartServiceCode.replace('async function scheduleOnce(options = {}) {',
    '$&\n    if (options.scheduled) options.scheduled = { ...options.scheduled }')
  assert.notEqual(copied, restartServiceCode, 'fixture copied the scheduled argument')
  const h = await scheduleFixture({ schedRestartAt: '09:00' }, { submoduleOverrides: { './host/restart-service.js': copied }, spawnError: 'EACCES' })
  await h.tick(scheduleStart + 61_000)
  assert.equal(h.spawnCount(), 1)
  assert.equal((await h.status()).restartRequest.state, 'terminal')
  assert.deepEqual(readSchedule().missed.map(m => m.reason), ['failed'], 'F6: a copied occurrence must record only one outcome')
}
console.log('PASS RELIABILITY: F6 accepted scheduled restart records one failure even if the request copied the item')

for (const other of [false, true]) {
  const h = await scheduleFixture({ ...dailyClose, schedRestartAt: '11:00', schedRestartAtOn: other })
  const item = (await h.status()).scheduleNext
  await h.post('prefs', 'schedShutdownAtOn=0')
  const stateBefore = files.get(scheduleFile)
  const replay = await h.act(item)
  assert.equal(replay.status, other ? 409 : 200, 'A1: distinguish a finished run from a different one')
  if (!other) {
    assert.deepEqual(replay.body, { ok: true, alreadyEnded: true })
    assert.equal((await h.status()).scheduleNext, null)
    assert.deepEqual((await h.act(item)).body, replay.body)
    assert.equal((await h.act(item, 'postpone&minutes=30')).status, 409)
    assert.equal((await h.post('schedule', 'action=skip')).status, 409)
    assert.equal((await h.act({ occurrence: item.occurrence + '-unknown' })).status, 409)
    await h.post('prefs', 'schedShutdownAtOn=1')
    assert.equal((await h.act(item)).status, 409, 'a re-enabled rule is a new plan')
  } else assert.equal((await h.status()).scheduleNext.kind, 'restart')
  assert.equal(files.get(scheduleFile), stateBefore, 'a replay never writes a new skip or a postponement')
  assert.equal(h.spawnCount(), 0)
}
console.log('PASS RELIABILITY: A1 only a previously offered skip with no other plan returns alreadyEnded')

for (const how of ['edit', 'disabled-at-boot', 'already-changed']) {
  await scheduleFixture({ ...dailyClose, schedShutdownAtOn: how !== 'disabled-at-boot' })
  const untilMs = scheduleStart + 31 * 60_000
  const postpone = { key: 'shutdownAt', kind: 'shutdown', untilMs }
  if (how === 'already-changed') postpone.rule = 'shutdownAt/08:30/old'
  files.set(scheduleFile, JSON.stringify({ schema: 1, postpone, fired: [] }))
  const h = await scheduleFixture(null)
  if (how === 'edit') {
    assert.equal((await h.status()).scheduleNext.source, 'postponed', 'legacy postponement remains valid before changes')
    await h.post('prefs', 'schedRestartAt=11%3A00')
    assert.deepEqual(readSchedule().postpone, postpone, 'unrelated rule changes do not invalidate it')
    await h.post('prefs', 'schedShutdownAt=10%3A00')
  }
  assert.equal(readSchedule().postpone, null, 'A2: remove stale postpone on ' + how)
  const state = await h.status()
  assert.equal(state.schedulePostponed, null)
  assert.equal(state.scheduleMissed.reason, 'rule-changed')
  assert.equal(Date.parse(state.scheduleMissed.at), untilMs)
  assert.equal(state.scheduleMissed.kind, 'shutdown')
  await h.tick(scheduleStart + 31 * 60_000)
  assert.equal(h.spawnCount(), 0)
  assert.equal(readSchedule().missed.filter(m => m.reason === 'rule-changed').length, 1)
}
console.log('PASS RELIABILITY: A2 legacy and revised postponements are retired once when their own rule changes')

{
  const h = await scheduleFixture(dailyClose)
  const item = (await h.status()).scheduleNext
  failNextSettingsRead = true
  assert.equal((await h.act(item)).status, 503, 'busy settings cannot prove the displayed run ended')
  await h.act(item, 'postpone&minutes=30')
  const before = files.get(scheduleFile)
  failNextSettingsRead = true
  const reopened = await scheduleFixture(null)
  assert.equal((await reopened.status()).scheduleUnavailable, true, 'do not discard a postponement on a failed settings read')
  assert.equal(files.get(scheduleFile), before)
  assert.equal(reopened.spawnCount(), 0)
}
console.log('PASS RELIABILITY: A2 unreadable settings never count as a disabled rule or an ended action')

for (const persistent of [true, false]) {
  await scheduleFixture({ schedRestartAt: '09:00' })
  const earlier = scheduleStart - 12 * 60_000
  files.set(scheduleFile, JSON.stringify({ lastAutoRestartMs: earlier, hits: [earlier] }))
  const h = await scheduleFixture(null, { spawnError: 'EACCES' })
  let charged = false
  let failures = 0
  failScheduleWrites = next => {
    if (next.hits.length === 2) charged = true
    if (!charged || next.hits.length !== 1 || (!persistent && failures)) return false
    failures += 1
    return true
  }
  try {
    await h.tick(scheduleStart + 61_000)
    assert.equal(h.spawnCount(), 1)
    assert.ok(failures > 0, 'rollback write was actually rejected')
    const status = await h.status()
    assert.equal(status.scheduleMissed.reason, 'rollback-failed', 'A5: a failed rollback must be visible')
    assert.equal(status.scheduleRollbackFailed, persistent)
    assert.equal(status.scheduleLastFire, null)
    if (persistent) {
      await h.tick(scheduleStart + 91_000)
      assert.equal((await h.status()).scheduleRollbackFailed, true)
      assert.equal((await h.status()).schedule.on.restartAt, true, 'failed attempts do not trigger the breaker')
    } else assert.equal(readSchedule().missed[0].reason, 'rollback-failed')
  } finally { failScheduleWrites = false }
  await h.tick(scheduleStart + 121_000)
  assert.equal((await h.status()).scheduleRollbackFailed, false)
  assert.equal((await h.status()).schedule.on.restartAt, true)
  assert.equal(readSchedule().lastAutoRestartMs, earlier)
  assert.deepEqual(readSchedule().hits, [earlier])
  assert.deepEqual(readSchedule().missed.map(m => m.reason), ['rollback-failed'])
  assert.equal(h.spawnCount(), 1, 'retry only the storage, never the failed restart')
}
console.log('PASS RELIABILITY: A5 rollback failure stays visible until saved, never trips breaker or relaunches')

{
  const h = await scheduleFixture({ schedRestartAt: '09:00' })
  h.setBusy(true)
  await h.tick(scheduleStart + 61_000)
  h.setBusy(false)
  failScheduleWrites = next => next.hits.length > 0
  try {
    h.setTime(scheduleStart + 66_000)
    h.timers.find(t => !t.cancelled && t.ms === 5_000).fn()
    await settle4a()
  } finally { failScheduleWrites = false }
  assert.equal(h.spawnCount(), 0)
  assert.equal((await h.status()).restartRequest.state, 'terminal')
  assert.equal(readSchedule().pendingWait, null, 'F1/F6: a failed reservation cannot revive an accepted wait')
  assert.deepEqual(readSchedule().missed.map(m => m.reason), ['failed'])
  const reopened = await scheduleFixture(null, {}, scheduleStart + 70_000)
  assert.equal((await reopened.status()).restartRequest.state, 'idle')
  assert.equal(reopened.timers.some(t => t.ms === 5_000 && !t.cancelled), false)
}
console.log('PASS RELIABILITY: F1/F6 refused anchor write ends the waiting request once and cannot re-arm on reload')

// T3：时钟回拨（elapsed < 0）归入 host-restarted，超期归入 expired-while-closed，改规则归入 rule-changed
{
  const first = await scheduleFixture({ schedRestartAt: '09:00' })
  first.setBusy(true)
  const since = scheduleStart + 61_000
  await first.tick(since)
  for (const dispose of first.disposers) dispose()
  const reopened = await scheduleFixture(null, {}, since - 10_000)
  const s = await reopened.status()
  assert.equal(readSchedule().pendingWait, null)
  assert.equal(readSchedule().missed[0].reason, 'host-restarted')
  assert.equal(s.scheduleMissed.reason, 'host-restarted')
  for (const dispose of reopened.disposers) dispose()
}
console.log('PASS T3: host startup recovery separates expired-while-closed, rule-changed, and host-restarted')

// B15：captureChildOutput 写在 handoff 根字段，不再藏在 authCookie 内
for (const capture of [false, true]) {
  for (const [k] of [...files]) if (k.includes('handoff-')) files.delete(k)
  const h = await boot({
    restartId: null, fakeHelper: true,
    env: capture ? { DSH_DESKTOP_RESTART_CAPTURE: '1' } : {},
  })
  const res = await h.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart?force=1&now=1')
  assert.equal(res.status, 202)
  const handoffEntry = [...files].find(([k]) => k.includes('handoff-'))
  assert.ok(handoffEntry, 'B15: handoff file should be written')
  const handoff = JSON.parse(handoffEntry[1])
  assert.equal(handoff.captureChildOutput, capture, 'B15: captureChildOutput must live at handoff root')
  assert.equal(Object.hasOwn(handoff.authCookie, 'captureChildOutput'), false, 'B15: authCookie must not hold captureChildOutput')
  for (const dispose of h.disposers) dispose()
}
console.log('PASS B15: captureChildOutput is serialized at handoff root rather than inside authCookie')

// B12：windowMs: null 不得被 Number(null) 变成 0，且 failed/unknown 不进入历史统计
{
  for (const [k] of [...files]) if (k.includes('\\op-')) files.delete(k)
  const h = await boot({ restartId: null })
  const base = Date.now() - 10_000
  files.set(`${stateDir}\\op-b12-null.json`, JSON.stringify({
    schema: 1, id: 'b12-null', profileId, hostPid: 200, pid: 901, phase: 'done', result: 'ok', reason: null,
    startedAt: new Date(base - 3000).toISOString(), updatedAt: new Date(base - 2000).toISOString(),
    windowMs: null, windowProbe: 'timeout', stages: { readyWait: 14000 },
  }))
  files.set(`${stateDir}\\op-b12-ok.json`, JSON.stringify({
    schema: 1, id: 'b12-ok', profileId, hostPid: 200, pid: 901, phase: 'done', result: 'ok', reason: null,
    startedAt: new Date(base - 1000).toISOString(), updatedAt: new Date(base).toISOString(),
    windowMs: 12000, stages: { readyWait: 15000 },
  }))
  files.set(`${stateDir}\\op-b12-unknown.json`, JSON.stringify({
    schema: 1, id: 'b12-unknown', profileId, hostPid: 200, pid: 901, phase: 'ready', result: 'unknown', reason: 'ready-unconfirmed',
    startedAt: new Date(base + 1000).toISOString(), updatedAt: new Date(base + 2000).toISOString(),
    windowMs: 5000, stages: { readyWait: 8000 },
  }))
  const status = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  const nullRow = status.historyItems.find(row => row.reason === null && row.readyWaitMs === 14000)
  assert.ok(nullRow, 'B12: record with null windowMs stays in historyItems')
  assert.equal(nullRow.windowMs, null, 'B12: null windowMs must stay null, never 0')
  assert.deepEqual(status.historyStats, {
    metric: 'window', n: 1, medianMs: 12000, avgMs: 12000, minMs: 12000, maxMs: 12000,
  }, 'B12: only ok records with valid numeric windowMs enter historyStats')
  const summary = h.module.namespace.__test.opSummary({
    id: 'b12-sum', phase: 'done', result: 'ok', reason: null, startedAt: new Date(base).toISOString(), windowMs: null, stages: {},
  }, Date.now())
  assert.equal(summary.windowMs, null, 'B12: opSummary must preserve null windowMs')
  for (const dispose of h.disposers) dispose()
}
console.log('PASS B12: null windowMs stays null and non-ok records are excluded from historyStats')

// T1：回滚失败后即使关掉全部规则，重试定时器也继续保留，写盘恢复后自动清标志并停掉定时器
{
  await scheduleFixture({ schedRestartAt: '09:00' })
  const earlier = scheduleStart - 12 * 60_000
  files.set(scheduleFile, JSON.stringify({ lastAutoRestartMs: earlier, hits: [earlier] }))
  const h = await scheduleFixture(null, { spawnError: 'EACCES' })
  let charged = false
  let rollbackDenied = false
  failScheduleWrites = next => {
    if (next.hits.length === 2) charged = true
    if (!charged || next.hits.length !== 1) return false
    rollbackDenied = true
    return true
  }
  try {
    await h.tick(scheduleStart + 61_000)
    assert.ok(rollbackDenied)
    assert.equal((await h.status()).scheduleRollbackFailed, true)
    assert.equal((await h.post('prefs', 'schedRestartAtOn=0')).status, 200)
    assert.equal((await h.status()).schedule.on.restartAt, false)
    assert.equal((await h.status()).scheduleRollbackFailed, true)
    assert.equal(h.intervals.some(t => !t.cancelled && t.ms === 30_000), true, 'T1: keep retry timer while rollbackFailed is true even with no active rules')
  } finally { failScheduleWrites = false }
  await h.tick(scheduleStart + 91_000)
  assert.equal((await h.status()).scheduleRollbackFailed, false, 'T1: retry clears rollbackFailed after disk recovers')
  assert.equal(h.intervals.some(t => !t.cancelled), false, 'T1: retry timer stops once rollbackFailed clears and no rules are active')
  assert.equal(h.spawnCount(), 1, 'T1: retrying rollback save never fires another restart')
  for (const dispose of h.disposers) dispose()
}
console.log('PASS T1: rollback failure retries even after all rules are disabled and stops timer once saved')

// T2：多条定时展示后全部停用，跳过第 2 条展示过的 occurrence 也应返回 200 alreadyEnded:true
{
  const h = await scheduleFixture({ schedRestartAt: '09:00', schedShutdownAt: '10:00', schedRestartHours: 12 })
  const offered = (await h.status()).scheduleNextAll
  assert.equal(offered.length, 3, 'T2: status offers all 3 schedules')
  assert.equal((await h.post('prefs', 'schedRestartAtOn=0')).status, 200)
  assert.equal((await h.post('prefs', 'schedShutdownAtOn=0')).status, 200)
  assert.equal((await h.post('prefs', 'schedHoursOn=0')).status, 200)
  assert.equal((await h.status()).scheduleNext, null)
  const second = await h.act(offered[1])
  assert.equal(second.status, 200)
  assert.deepEqual(second.body, { ok: true, alreadyEnded: true }, 'T2: second offered occurrence returns alreadyEnded')
  assert.equal((await h.act({ occurrence: offered[1].occurrence + '-forged' })).status, 409, 'T2: unoffered occurrence still returns 409')
  for (const dispose of h.disposers) dispose()
}
console.log('PASS T2: A1 recognizes any recently offered occurrence up to 8 entries')

// S2：宿主 patchOp 写前双读并发合并 + 终态护栏
{
  const id = 's2-host-merge'
  const opFile = `${stateDir}\\op-${id}.json`
  const startedAt = new Date(Date.now() - 5000).toISOString()
  let readCalls = 0
  const h = await boot({
    restartId: null,
    onRead(key) {
      if (key !== opFile) return
      readCalls += 1
      if (readCalls === 2) {
        // 模拟 helper 在 patchOp 第一次读与 rename 之间写入 windowMs 与 readyWait
        const cur = JSON.parse(files.get(opFile))
        files.set(opFile, JSON.stringify({
          ...cur,
          windowMs: 17000,
          stages: { ...(cur.stages ?? {}), readyWait: 1200 },
          updatedAt: new Date().toISOString(),
        }))
      }
    },
  })
  files.set(opFile, JSON.stringify({
    schema: 1, id, profileId, hostPid: 200, pid: 901, phase: 'ready', result: 'pending',
    startedAt, updatedAt: startedAt, stages: {},
  }))
  const merged = h.module.namespace.__test.patchOp(id, { clientReadyAt: new Date().toISOString(), result: 'ok', phase: 'done' })
  assert.ok(merged !== null, 'S2: concurrent merge succeeds on single re-read')
  assert.equal(merged.windowMs, 17000, 'S2: host patchOp preserves concurrent helper windowMs')
  assert.equal(merged.stages.readyWait, 1200, 'S2: host patchOp preserves concurrent helper stage timings')
  assert.equal(merged.result, 'ok')
  const regressed = h.module.namespace.__test.patchOp(id, { phase: 'launch', result: 'pending' })
  assert.equal(regressed, null, 'S2: host patchOp refuses to downgrade terminal ok back to pending')
  assert.equal(JSON.parse(files.get(opFile)).result, 'ok')
  assert.equal(JSON.parse(files.get(opFile)).phase, 'done')
  const corruptFile = `${stateDir}\\op-s2-corrupt.json`
  files.set(corruptFile, '{broken-op')
  assert.equal(h.module.namespace.__test.patchOp('s2-corrupt', { result: 'ok', phase: 'done' }), null, 'S2: host patchOp fails closed on corrupt JSON')
  assert.equal(files.get(corruptFile), '{broken-op', 'S2: corrupt op file bytes remain preserved')
  for (const dispose of h.disposers) dispose()
}
console.log('PASS S2-HOST: patchOp re-merges concurrent helper writes, preserves corrupt files, and never downgrades terminal results')

// B11：迟到客户端在 ready-unconfirmed / ready-host-only 下仍能取到 recoveryId 补交回执；failed 与已收过回执的不发放
{
  const id = 'b11-late-id'
  const opFile = `${stateDir}\\op-${id}.json`
  const ackFile = `${stateDir}\\ack-${id}.json`
  files.delete(ackFile)
  const marker = { schema: 1, status: 'pending', profileId, instanceId, restartId: id, requestedAt: new Date(Date.now() - 60_000).toISOString() }
  files.set(markerPath, JSON.stringify(marker))
  files.set(opFile, JSON.stringify({
    schema: 1, id, profileId, hostPid: 199, readyHostPid: 200, pid: 901,
    phase: 'ready', result: 'unknown', reason: 'ready-unconfirmed',
    helperVerified: true, relaunchAlive: true,
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    updatedAt: new Date(Date.now() - 5_000).toISOString(),
    hostReadyAt: new Date(Date.now() - 45_000).toISOString(),
    stages: { readyWait: 45_000 },
  }))
  const h = await boot({ restartId: id })
  const lite = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status?recoveryOnly=1')).body
  const full = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(lite.recoveryId, id, 'B11: recoveryOnly returns recoveryId for eligible ready-unconfirmed op')
  assert.equal(full.recoveryId, id, 'B11: full status returns recoveryId for eligible ready-unconfirmed op')
  const ack = await h.request('/dsh-desktop-restart/api/prefs', 'POST', `/dsh-desktop-restart/api/prefs?clientReady=${encodeURIComponent(id)}`)
  assert.equal(ack.status, 200)
  const effectiveAfterAck = h.module.namespace.__test.readEffectiveOp(id, profileId)
  assert.equal(effectiveAfterAck.result, 'ok')
  assert.equal(effectiveAfterAck.reason, 'late-receipt')
  assert.equal(JSON.parse(files.get(opFile)).result, 'unknown', 'v5 A1: opFile keeps helper state while ack projects ok')
  const liteAfter = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status?recoveryOnly=1')).body
  assert.equal(liteAfter.recoveryId, null, 'B11: recoveryId stops once clientReadyAt is recorded')

  files.delete(ackFile)
  files.set(opFile, JSON.stringify({
    schema: 1, id, profileId, hostPid: 199, readyHostPid: 200, pid: 901,
    phase: 'done', result: 'ok', reason: 'ready-host-only',
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    updatedAt: new Date(Date.now() - 5_000).toISOString(),
    hostReadyAt: new Date(Date.now() - 45_000).toISOString(),
    stages: {},
  }))
  const hostOnlyLite = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status?recoveryOnly=1')).body
  assert.equal(hostOnlyLite.recoveryId, id, 'B11: ready-host-only also exposes recoveryId until client receipt lands')

  files.delete(ackFile)
  files.set(opFile, JSON.stringify({
    schema: 1, id, profileId, hostPid: 199, readyHostPid: 200, pid: 901,
    phase: 'unknown', result: 'unknown', reason: 'ready-unconfirmed',
    helperVerified: true,
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    updatedAt: new Date(Date.now() - 5_000).toISOString(),
    hostReadyAt: new Date(Date.now() - 45_000).toISOString(),
    stages: {},
  }))
  const unknownAliveLite = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status?recoveryOnly=1')).body
  assert.equal(unknownAliveLite.recoveryId, id, 'B11: unknown liveness (EPERM) still exposes recoveryId so late receipt proves liveness')
  const unknownAck = await h.request('/dsh-desktop-restart/api/prefs', 'POST', `/dsh-desktop-restart/api/prefs?clientReady=${encodeURIComponent(id)}`)
  assert.equal(unknownAck.status, 200)
  assert.equal(h.module.namespace.__test.readEffectiveOp(id, profileId).result, 'ok')
  assert.equal(h.module.namespace.__test.readEffectiveOp(id, profileId).reason, 'late-receipt')

  files.delete(ackFile)
  files.set(opFile, JSON.stringify({
    schema: 1, id, profileId, hostPid: 199, readyHostPid: 200, pid: 901,
    phase: 'unknown', result: 'unknown', reason: 'ready-unconfirmed',
    helperVerified: true, relaunchAlive: false,
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    updatedAt: new Date(Date.now() - 5_000).toISOString(),
    hostReadyAt: new Date(Date.now() - 45_000).toISOString(),
    stages: {},
  }))
  const deadLite = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status?recoveryOnly=1')).body
  assert.equal(deadLite.recoveryId, null, 'B11: confirmed dead child (relaunchAlive=false) never exposes recoveryId')

  files.delete(ackFile)
  files.set(opFile, JSON.stringify({
    schema: 1, id, profileId, hostPid: 199, readyHostPid: 200, pid: 901,
    phase: 'failed', result: 'failed', reason: 'relaunch-failed',
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    updatedAt: new Date(Date.now() - 5_000).toISOString(),
    hostReadyAt: new Date(Date.now() - 45_000).toISOString(),
    stages: {},
  }))
  const failedLite = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status?recoveryOnly=1')).body
  assert.equal(failedLite.recoveryId, null, 'B11: failed operations never expose recoveryId')
  for (const dispose of h.disposers) dispose()
}
console.log('PASS B11: late client recoveryId covers eligible ready-unconfirmed and ready-host-only records safely')

// historyCount：全部记录均失败时 historyStats 为 null，但 /status 必须带出 historyCount
{
  for (const [k] of [...files]) if (k.includes('\\op-') || k.includes('\\ack-')) files.delete(k)
  const h = await boot({ restartId: null })
  const base = Date.now() - 10_000
  for (let i = 0; i < 2; i += 1) {
    files.set(`${stateDir}\\op-hc-${i}.json`, JSON.stringify({
      schema: 1, id: `hc-${i}`, profileId, hostPid: 200, pid: 901, phase: 'failed', result: 'failed', reason: 'relaunch-failed',
      startedAt: new Date(base + i * 1000).toISOString(), updatedAt: new Date(base + i * 1000 + 500).toISOString(), stages: {},
    }))
  }
  const s = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(s.historyStats, null)
  assert.equal(s.historyCount, 2, 'status exposes historyCount even when no successful timing samples exist')
  for (const dispose of h.disposers) dispose()
}
console.log('PASS HISTORY-COUNT: status exposes historyCount when all recent runs lack valid timing samples')

// B15 / R5：公开诊断摘要严格使用白名单结构化字段，绝不直接拼接原始日志尾行、路径、可执行文件名或任何 PID（含 readyHostPid）
{
  const host = await boot({ restartId: null, authThrows: true })
  files.set(`${stateDir}\\client-timing.log`, '2026-12-14T10:00:00.000Z restart=secret-rid-1 matched=1 pageMs=120 domMs=80 loadMs=150 ackMs=220 err=C:\\Users\\alice\\AppData\\app.exe unc=\\\\corp\\Team Share\\sub\\dsh.exe fwd=C:/Users/bob/Desktop/dsh readyHostPid=301 pid=43210 url=http://127.0.0.1:19387/dsh-desktop-restart/api/status?token=secret99\n')
  files.set(`${stateDir}\\panel-probe.log`, '2026-12-14T10:00:01.000Z opened path=/Users/alice/Library/Application Support/dsh priv=/private/var/folders/ab/c d/T/x\n')
  const res = await host.request('/dsh-desktop-restart/api/diagnostics', 'GET', '/dsh-desktop-restart/api/diagnostics')
  assert.equal(res.status, 200)
  const text = String(res.body.text ?? '')
  assert.doesNotMatch(text, /(?<![A-Za-z])[A-Za-z]:[\\/]/u, 'R5/B15: diagnostics must contain zero Windows paths')
  assert.doesNotMatch(text, /\\\\corp|Team Share/iu, 'R5/B15: diagnostics must not leak UNC paths')
  assert.doesNotMatch(text, /\/Users\/alice|Application Support|\/private\/var\/folders/u, 'R5/B15: diagnostics must not leak POSIX paths')
  assert.doesNotMatch(text, /\.exe\b/iu, 'R5/B15: diagnostics must not contain executable names')
  // 2026-12-19：旧正则里的裸 301 会撞上「生成时间: …:26.301Z」的毫秒恰好以 301 结尾（偶发红），
  // 改成带词边界的数字匹配 —— 仍能抓住被泄漏的 301 / 43210，但不会把时间戳的毫秒当 PID。
  assert.doesNotMatch(text, /readyHostPid|\bpid=|\b301\b|\b43210\b/u, 'R5/B15: diagnostics must not expose any PID including readyHostPid')
  assert.doesNotMatch(text, /secret-rid-1|token=secret99|alice|bob/u, 'R5/B15: diagnostics must not expose raw IDs, query secrets, or usernames')
  assert.match(text, /client-timing\.log: 1 行；最近样本 2026-12-14T10:00:00\.000Z matched=是 pageMs=120 domMs=80 loadMs=150 ackMs=220/u, 'R5/B15: allowlisted timing metrics are preserved')
  assert.match(text, /panel-probe\.log: 1 行；最近分支 2026-12-14T10:00:01\.000Z status=/u)
  assert.match(text, /auth-unavailable|auth-check-error|service-not-ready/u)
  for (const dispose of host.disposers) dispose()
}
console.log('PASS B15-DIAG: diagnostics summary emits strictly allowlisted fields and excludes raw logs/paths/PIDs')

// B13 + v5 A1：新宿主启动回执上报 readyHostPort 至 ack-*.json（并在启动晚于监听时由 ?clientReady= 补写）
{
  const id = 'b13-host-port'
  const opFile = `${stateDir}\\op-${id}.json`
  const ackFile = `${stateDir}\\ack-${id}.json`
  files.delete(ackFile)
  files.set(markerPath, JSON.stringify(makeMarker(id)))
  files.set(opFile, JSON.stringify({
    schema: 1, id, profileId, hostPid: 199, pid: 901, phase: 'ready', result: 'pending',
    startedAt: new Date(Date.now() - 5000).toISOString(), updatedAt: new Date(Date.now() - 1000).toISOString(), stages: {},
  }))
  const h = await boot({ restartId: id })
  const savedAck = JSON.parse(files.get(ackFile))
  assert.equal(savedAck.readyHostPort, 19387, 'B13: new host records ctx.webServer.port on ack receipt')
  assert.equal(JSON.parse(files.get(opFile)).readyHostPort, undefined, 'v5 A1: host does not write readyHostPort into op-*.json')
  for (const dispose of h.disposers) dispose()

  const lateId = 'b13-late-port'
  const lateOpFile = `${stateDir}\\op-${lateId}.json`
  const lateAckFile = `${stateDir}\\ack-${lateId}.json`
  files.delete(lateAckFile)
  files.set(markerPath, JSON.stringify(makeMarker(lateId)))
  files.set(lateOpFile, JSON.stringify({
    schema: 1, id: lateId, profileId, hostPid: 199, pid: 901, phase: 'ready', result: 'pending',
    startedAt: new Date(Date.now() - 5000).toISOString(), updatedAt: new Date(Date.now() - 1000).toISOString(), stages: {},
  }))
  const hDelayed = await boot({ restartId: lateId, webPort: null })
  assert.equal(JSON.parse(files.get(lateAckFile)).readyHostPort, null, 'B13: preserves explicit null when webServer.port not ready at apply')
  hDelayed.setWebPort(19402)
  const lateAck = await hDelayed.request('/dsh-desktop-restart/api/prefs', 'POST', `/dsh-desktop-restart/api/prefs?clientReady=${encodeURIComponent(lateId)}`)
  assert.equal(lateAck.status, 200)
  assert.equal(JSON.parse(files.get(lateAckFile)).readyHostPort, 19402, 'B13: clientReady backfills readyHostPort once server is listening')
  for (const dispose of hDelayed.disposers) dispose()
}
console.log('PASS B13-HOST: new host reports ctx.webServer.port on ack receipt')

// B08：宿主侧删除必须绑定带一次性 previewId 的手动预览批次（未先预览或无匹配令牌时拒绝删除且不触发删除调用）
{
  let lastSeenOptions = null
  let deleteCalls = 0
  const h = await boot({
    restartId: null,
    sweepImpl: async (options) => {
      lastSeenOptions = options
      const preview = [{ name: 'dsh-workspace-changes-old', bytes: 32, files: 1, createdAtMs: 1, latestModifiedAtMs: 1 }]
      if (!options.deleteCandidates) {
        return { scanned: 1, candidates: preview, preview: { bytes: 32, files: 1 }, skipped: [], skipReason: 'preview-only', removed: [], failed: [], bytes: 0, files: 0, error: null, partial: false, prefiltered: 0 }
      }
      deleteCalls += 1
      const expected = Array.isArray(options.expectedCandidates) ? options.expectedCandidates : []
      return {
        scanned: 1,
        candidates: preview,
        preview: { bytes: 32, files: 1 },
        skipped: expected.length > 0 ? [] : [{ name: 'dsh-workspace-changes-old', reason: 'unpreviewed-candidate' }],
        skipReason: expected.length > 0 ? null : 'not-previewed',
        removed: expected.length > 0 ? ['dsh-workspace-changes-old'] : [],
        failed: [],
        bytes: expected.length > 0 ? 32 : 0,
        files: expected.length > 0 ? 1 : 0,
        error: null,
        partial: false,
        prefiltered: 0,
      }
    },
  })
  await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?sweepDelete=1')
  const delWithoutPreview = await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?run=1&delete=1')
  assert.equal(deleteCalls, 0, 'B08: delete without previewId refuses before invoking deletion')
  assert.equal(delWithoutPreview.body.last.skipReason, 'not-previewed', 'B08: delete without preview explains not-previewed')
  assert.equal(delWithoutPreview.body.last.removed, 0, 'B08: nothing deleted without prior preview')
  const previewRes = await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?run=1')
  const previewId = previewRes.body.last?.previewId
  assert.ok(typeof previewId === 'string' && previewId.length > 0, 'B08: manual preview issues single-use previewId')
  const delAfterPreview = await h.request('/dsh-desktop-restart/api/prefs', 'POST', `/dsh-desktop-restart/api/prefs?run=1&delete=1&previewId=${encodeURIComponent(previewId)}`)
  assert.equal(deleteCalls, 1)
  assert.equal(lastSeenOptions.expectedCandidates.length, 1, 'B08: delete after preview binds the previewed batch')
  assert.equal(delAfterPreview.body.last.removed, 1)
  for (const dispose of h.disposers) dispose()
}
console.log('PASS B08-HOST: sweep deletion binds the prior preview batch and refuses unpreviewed deletes')

// V5-R1-host-final-rename & V5-R1-mixed-version：宿主仅写 ack-*.json，绝不覆写 helper 的 op-*.json，且正确投影跨版本状态
{
  const id = 'v5-r1-concurrent-ack'
  const opFile = `${stateDir}\\op-${id}.json`
  const ackFile = `${stateDir}\\ack-${id}.json`
  files.delete(ackFile)
  files.set(markerPath, JSON.stringify(makeMarker(id)))
  const helperTerminalOp = JSON.stringify({
    schema: 1, id, profileId, hostPid: 199, pid: 901,
    phase: 'done', result: 'ok', reason: null, readyPort: 19387, windowMs: 17000, ackProtocol: 2,
    startedAt: new Date(Date.now() - 8000).toISOString(),
    updatedAt: new Date(Date.now() - 500).toISOString(),
    stages: { verify: 200, stop: 300, portWait: 100, launch: 400, readyWait: 1200, ready: 50 },
  })
  files.set(opFile, helperTerminalOp)
  const h = await boot({ restartId: id })
  const opBefore = files.get(opFile)
  const ackRes = await h.request('/dsh-desktop-restart/api/prefs', 'POST', `/dsh-desktop-restart/api/prefs?clientReady=${encodeURIComponent(id)}`)
  assert.equal(ackRes.status, 200)
  assert.equal(files.get(opFile), opBefore, 'V5-R1-host-final-rename: clientReady never touches op-*.json')
  const ackData = JSON.parse(files.get(ackFile))
  assert.ok(Number.isFinite(Date.parse(ackData.clientReadyAt)))
  const effective = h.module.namespace.__test.readEffectiveOp(id, profileId)
  assert.equal(effective.result, 'ok')
  assert.equal(effective.windowMs, 17000)
  assert.equal(effective.stages.readyWait, 1200)
  for (const dispose of h.disposers) dispose()

  // V5-R1-mixed-version：老 helper 写 unknown/ready-unconfirmed（无 ackProtocol），新宿主只写 ack-*.json，状态读取自动投影为 ok/late-receipt
  const mixId = 'v5-r1-mixed-old-helper'
  const mixOpFile = `${stateDir}\\op-${mixId}.json`
  const mixAckFile = `${stateDir}\\ack-${mixId}.json`
  files.delete(mixAckFile)
  files.set(markerPath, JSON.stringify(makeMarker(mixId)))
  files.set(mixOpFile, JSON.stringify({
    schema: 1, id: mixId, profileId, hostPid: 199, pid: 901,
    phase: 'unknown', result: 'unknown', reason: 'ready-unconfirmed',
    helperVerified: true, relaunchAlive: true,
    startedAt: new Date(Date.now() - 30_000).toISOString(),
    updatedAt: new Date(Date.now() - 5_000).toISOString(),
    stages: { readyWait: 5000 },
  }))
  const hMix = await boot({ restartId: mixId })
  const mixRawBefore = files.get(mixOpFile)
  const mixClientRes = await hMix.request('/dsh-desktop-restart/api/prefs', 'POST', `/dsh-desktop-restart/api/prefs?clientReady=${encodeURIComponent(mixId)}`)
  assert.equal(mixClientRes.status, 200)
  assert.equal(files.get(mixOpFile), mixRawBefore, 'V5-R1-mixed-version: no dual write to legacy op file')
  const mixStatus = (await hMix.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(mixStatus.historyItems.find(i => i.reason === 'late-receipt')?.result, 'ok', 'V5-R1-mixed-version: projected ok/late-receipt reaches history & /status')
  for (const dispose of hMix.disposers) dispose()
}
console.log('PASS V5-R1-host-final-rename & V5-R1-mixed-version')

// V5-R1-ack-retirement：pruneState 同步回收配对 ack-*.json、保留活跃/未读诊断关联 ack，并清理超龄孤儿 ack
{
  for (const [k] of [...files]) if (k.includes('\\op-') || k.includes('\\ack-') || k.includes('\\notice-')) files.delete(k)
  const h = await boot({ restartId: null })
  const api = h.module.namespace.__test
  const baseMs = Date.now() - 20 * 86400000
  for (let i = 0; i < 23; i += 1) {
    const id = `retire-${String(i).padStart(2, '0')}`
    const at = new Date(baseMs + i * 60_000).toISOString()
    files.set(`${stateDir}\\op-${id}.json`, JSON.stringify({
      schema: 1, id, profileId, hostPid: 200, pid: 900 + i, phase: 'done', result: 'ok',
      startedAt: at, updatedAt: at, stages: {},
    }))
    files.set(`${stateDir}\\ack-${id}.json`, JSON.stringify({
      schema: 1, id, profileId, readyHostPid: 200, hostReadyAt: at, clientReadyAt: at, updatedAt: at,
    }))
  }
  const orphanOldId = 'orphan-old-ack'
  const orphanFreshId = 'orphan-fresh-ack'
  const oldIso = new Date(Date.now() - 9 * 86400000).toISOString()
  const freshIso = new Date(Date.now() - 60_000).toISOString()
  files.set(`${stateDir}\\ack-${orphanOldId}.json`, JSON.stringify({ schema: 1, id: orphanOldId, profileId, updatedAt: oldIso }))
  files.set(`${stateDir}\\ack-${orphanFreshId}.json`, JSON.stringify({ schema: 1, id: orphanFreshId, profileId, updatedAt: freshIso }))
  // pending op + ack must survive regardless of age
  files.set(`${stateDir}\\op-active-pending.json`, JSON.stringify({ schema: 1, id: 'active-pending', profileId, phase: 'ready', result: 'pending', startedAt: oldIso, updatedAt: oldIso, stages: {} }))
  files.set(`${stateDir}\\ack-active-pending.json`, JSON.stringify({ schema: 1, id: 'active-pending', profileId, readyHostPid: 200, hostReadyAt: oldIso, updatedAt: oldIso }))

  api.pruneState(stateDir)
  assert.equal(files.has(`${stateDir}\\op-retire-00.json`), false, 'V5-R1-ack-retirement: expired completed op removed')
  assert.equal(files.has(`${stateDir}\\ack-retire-00.json`), false, 'V5-R1-ack-retirement: paired ack removed alongside expired op')
  assert.equal(files.has(`${stateDir}\\op-retire-22.json`), true)
  assert.equal(files.has(`${stateDir}\\ack-retire-22.json`), true)
  assert.equal(files.has(`${stateDir}\\ack-${orphanOldId}.json`), false, 'V5-R1-ack-retirement: aged orphan ack cleaned')
  assert.equal(files.has(`${stateDir}\\ack-${orphanFreshId}.json`), true, 'V5-R1-ack-retirement: fresh orphan ack kept')
  assert.equal(files.has(`${stateDir}\\ack-active-pending.json`), true, 'V5-R1-ack-retirement: active pending ack protected')
  for (const dispose of h.disposers) dispose()
}
console.log('PASS V5-R1-ack-retirement')

// V5-R2-cross-window-previewId, V5-R2-expired-and-replayed, V5-R2-disable-and-reenable, V5-R2-preview-delete-concurrent
{
  let deleteCount = 0
  let releasePendingScan = null
  let gateScan = false
  const candA = [{ name: 'dsh-workspace-changes-winA', bytes: 64, files: 1, createdAtMs: 1, latestModifiedAtMs: 1 }]
  const candB = [{ name: 'dsh-workspace-changes-winB', bytes: 128, files: 2, createdAtMs: 1, latestModifiedAtMs: 1 }]
  let scanPhase = 0
  const h = await boot({
    restartId: null,
    sweepImpl: async (options) => {
      if (gateScan && !options.deleteCandidates) {
        gateScan = false
        await new Promise((resolve) => { releasePendingScan = resolve })
      }
      if (!options.deleteCandidates) {
        scanPhase += 1
        const cands = scanPhase === 1 ? candA : candB
        return { scanned: 1, candidates: cands, preview: { bytes: cands[0].bytes, files: cands[0].files }, skipped: [], skipReason: 'preview-only', removed: [], failed: [], bytes: 0, files: 0, error: null, partial: false, prefiltered: 0 }
      }
      deleteCount += 1
      const expected = options.expectedCandidates ?? []
      return {
        scanned: 1,
        candidates: expected,
        preview: { bytes: expected[0]?.bytes ?? 0, files: expected[0]?.files ?? 0 },
        skipped: [],
        skipReason: null,
        removed: expected.map(c => c.name),
        failed: [],
        bytes: expected.reduce((s, c) => s + c.bytes, 0),
        files: expected.reduce((s, c) => s + c.files, 0),
        error: null,
        partial: false,
        prefiltered: 0,
      }
    },
  })
  await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?sweepDelete=1')
  const prevA = await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?run=1')
  const tokenA = prevA.body.last.previewId
  const prevB = await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?run=1')
  const tokenB = prevB.body.last.previewId
  assert.notEqual(tokenA, tokenB)

  // Window A tries deleting with old tokenA after Window B refreshed preview -> must refuse AND MUST NOT consume tokenB!
  const staleA = await h.request('/dsh-desktop-restart/api/prefs', 'POST', `/dsh-desktop-restart/api/prefs?run=1&delete=1&previewId=${encodeURIComponent(tokenA)}`)
  assert.equal(staleA.body.last.removed, 0)
  assert.equal(staleA.body.last.skipReason, 'preview-expired', 'V5-R2-cross-window-previewId: superseded batch A rejected')
  assert.equal(deleteCount, 0)

  // Window B deletes with tokenB -> succeeds using candB, and tokenB replay is refused!
  const validB = await h.request('/dsh-desktop-restart/api/prefs', 'POST', `/dsh-desktop-restart/api/prefs?run=1&delete=1&previewId=${encodeURIComponent(tokenB)}`)
  assert.deepEqual(validB.body.last.removedNames, ['dsh-workspace-changes-winB'])
  assert.equal(deleteCount, 1)
  const replayB = await h.request('/dsh-desktop-restart/api/prefs', 'POST', `/dsh-desktop-restart/api/prefs?run=1&delete=1&previewId=${encodeURIComponent(tokenB)}`)
  assert.equal(replayB.body.last.removed, 0, 'V5-R2-expired-and-replayed: consumed previewId replay rejected')
  assert.equal(replayB.body.last.skipReason, 'not-previewed')
  assert.equal(deleteCount, 1)

  // Disabling & re-enabling sweepDelete invalidates previous active previewId
  const prevC = await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?run=1')
  const tokenC = prevC.body.last.previewId
  await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?sweepDelete=0')
  await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?sweepDelete=1')
  const afterToggle = await h.request('/dsh-desktop-restart/api/prefs', 'POST', `/dsh-desktop-restart/api/prefs?run=1&delete=1&previewId=${encodeURIComponent(tokenC)}`)
  assert.equal(afterToggle.body.last.removed, 0, 'V5-R2-disable-and-reenable: disabling delete revokes preview token')
  assert.equal(afterToggle.body.last.skipReason, 'not-previewed')

  // Concurrent delete while preview scan is in flight must return 409 (never share preview Promise)
  gateScan = true
  const inFlightPreview = h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?run=1')
  await Promise.resolve()
  const concurrentDel = await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?run=1&delete=1&previewId=any')
  assert.equal(concurrentDel.status, 409, 'V5-R2-preview-delete-concurrent: delete during active scan returns 409')
  assert.equal(concurrentDel.body.reason, 'scan-in-progress')
  releasePendingScan()
  await inFlightPreview
  for (const dispose of h.disposers) dispose()
}
console.log('PASS V5-R2 host: cross-window previewId, replay, revoke on toggle, and 409 concurrency isolation')

// V5-R3-corrupt-ack & V5-R3-wrong-profile：损坏/跨身份/倒退时间的 ack 与错 profile 的 op 全部 fail-closed 保留原字节
{
  const h = await boot({ restartId: null })
  const api = h.module.namespace.__test
  const validT = new Date().toISOString()
  const earlierT = new Date(Date.now() - 5000).toISOString()
  const ackSamples = [
    ['syntax', '{broken'],
    ['array', '[]'],
    ['wrong-id', JSON.stringify({ schema: 1, id: 'other-id', profileId, hostReadyAt: validT })],
    ['wrong-profile', JSON.stringify({ schema: 1, id: 'r3-ack', profileId: 'other-prof', hostReadyAt: validT })],
    ['regressive-client-time', JSON.stringify({ schema: 1, id: 'r3-ack', profileId, hostReadyAt: validT, clientReadyAt: earlierT })],
    ['bad-pid-type', JSON.stringify({ schema: 1, id: 'r3-ack', profileId, readyHostPid: '200', hostReadyAt: validT })],
  ]
  for (const [label, payload] of ackSamples) {
    files.set(`${stateDir}\\ack-r3-ack.json`, payload)
    assert.equal(api.readAck('r3-ack', profileId), null, `V5-R3-corrupt-ack(${label}): readAck rejects invalid ack`)
    assert.equal(api.writeAckAtomic('r3-ack', { id: 'r3-ack', profileId, hostReadyAt: validT }), null, `V5-R3-corrupt-ack(${label}): writeAckAtomic preserves corrupt bytes`)
    assert.equal(files.get(`${stateDir}\\ack-r3-ack.json`), payload)
  }
  files.set(`${stateDir}\\op-r3-wrong-prof.json`, JSON.stringify({ schema: 1, id: 'r3-wrong-prof', profileId: 'other-profile', phase: 'done', result: 'ok', stages: {} }))
  assert.equal(api.readEffectiveOp('r3-wrong-prof', profileId), null, 'V5-R3-wrong-profile: host ignores op belonging to different profileId')
  for (const dispose of h.disposers) dispose()
}
console.log('PASS V5-R3-corrupt-ack & V5-R3-wrong-profile')

// V5-R4-late-receipt-refresh, V5-R4-history-and-notices, V5-R4-duplicate-receipt：ready-host-only 后 clientReady 必须同步 lastOp/history/notices；重复回执保持首个时间戳
{
  const id = 'v5-r4-sync'
  const opFile = `${stateDir}\\op-${id}.json`
  const ackFile = `${stateDir}\\ack-${id}.json`
  files.delete(ackFile)
  const startIso = new Date(Date.now() - 40_000).toISOString()
  const hostIso = new Date(Date.now() - 20_000).toISOString()
  files.set(markerPath, JSON.stringify(makeMarker(id)))
  // Seed op initially as pending so currentOp monitors it, then settle as ready-host-only
  files.set(opFile, JSON.stringify({
    schema: 1, id, profileId, hostPid: 199, pid: 901,
    phase: 'done', result: 'ok', reason: 'ready-host-only',
    summaryOverride: '新实例在运行，窗口已出现；界面回执尚未到达',
    startedAt: startIso, updatedAt: hostIso, hostReadyAt: hostIso, readyHostPid: 200, stages: { readyWait: 1000 },
  }))
  const h = await boot({ restartId: id })
  const status1 = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(status1.restartOp.reason, 'ready-host-only', 'V5-R4: initial status populates lastOp as ready-host-only')
  assert.equal(status1.recoveryId, id)

  const ack1 = await h.request('/dsh-desktop-restart/api/prefs', 'POST', `/dsh-desktop-restart/api/prefs?clientReady=${encodeURIComponent(id)}&queryMs=42`)
  assert.equal(ack1.status, 200)
  const firstClientReadyAt = JSON.parse(files.get(ackFile)).clientReadyAt
  // Immediately next /status (within cache window!) must reflect ready-without-port in BOTH restartOp and historyItems
  const status2 = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(status2.restartOp.reason, 'ready-without-port', 'V5-R4-late-receipt-refresh: lastOp refreshes immediately without stale ready-host-only')
  assert.equal(status2.recoveryId, null)
  assert.equal(status2.historyItems[0].reason, 'ready-without-port', 'V5-R4-history-and-notices: historyEpoch bumped for historyItems')

  // Duplicate receipt preserves earliest clientReadyAt and wrong instance returns 409
  await new Promise(r => setTimeout(r, 15))
  const dupAck = await h.request('/dsh-desktop-restart/api/prefs', 'POST', `/dsh-desktop-restart/api/prefs?clientReady=${encodeURIComponent(id)}&queryMs=999`)
  assert.equal(dupAck.status, 200)
  assert.equal(JSON.parse(files.get(ackFile)).clientReadyAt, firstClientReadyAt, 'V5-R4-duplicate-receipt: earliest clientReadyAt never moves forward')
  assert.equal(JSON.parse(files.get(ackFile)).clientReadyQueryMs, 42)
  const foreignAck = await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?clientReady=wrong-instance-id')
  assert.equal(foreignAck.status, 409)
  for (const dispose of h.disposers) dispose()
}
console.log('PASS V5-R4: ready-host-only refresh, historyEpoch/notices sync, and duplicate receipt idempotence')

// V5-R5-public-summary, V5-R5-sensitive-text, V5-R5-raw-log-excluded：中文带空格/UNC/URL参数/raw error/readyHostPid 全部被白名单阻断
{
  const h = await boot({ restartId: null, authThrows: true })
  files.set(`${stateDir}\\client-timing.log`, '2026-12-14T12:00:00.000Z restart=rid-secret-99 matched=1 pageMs=50 domMs=30 loadMs=90 ackMs=120 readyHostPid=8888 url=https://internal.local/cb?cookie=abcd unc=\\\\fileserver\\我的 目录\\App Folder\\dsh.exe\n')
  files.set(`${stateDir}\\panel-probe.log`, '2026-12-14T12:00:01.000Z selectPanel-threw:C:\\用户\\测试 用户\\Desktop App\\DeepSeek Harness.exe\n')
  const res = await h.request('/dsh-desktop-restart/api/diagnostics', 'GET', '/dsh-desktop-restart/api/diagnostics')
  assert.equal(res.status, 200)
  const txt = res.body.text
  assert.doesNotMatch(txt, /fileserver|我的 目录|测试 用户|App Folder|Desktop App|\.exe|8888|cookie=abcd|rid-secret-99|C:\\|\\\\/u, 'V5-R5: allowlist diagnostics blocks Chinese spaced paths, UNC, query params, PIDs, and IDs')
  assert.match(txt, /panel-probe\.log: 1 行；最近分支 2026-12-14T12:00:01\.000Z status=recorded/u, 'V5-R5-raw-log-excluded: unknown panel probe errors map to safe fixed token')
  assert.match(txt, /restart-\*\.log/u)
  assert.doesNotMatch(code, /captureChildOutput:\s*true/u, 'V5-R5: captureChildOutput remains opt-in off by default')
  for (const dispose of h.disposers) dispose()
}
console.log('PASS V5-R5: public diagnostics allowlist blocks UNC/Chinese/spaced paths and raw tail leakage')

// V5-R7-profile-and-metric + 性能缓存计数：按当前 profileId 统计（兼容无 profileId 旧记录，排除其它 profile 与定时关闭，保留真实 0）
{
  for (const [k] of [...files]) if (k.includes('\\op-') || k.includes('\\ack-')) files.delete(k)
  const base = Date.now() - 100_000
  const seedOp = (id, overrides) => {
    const at = new Date(base + (overrides.offset ?? 0)).toISOString()
    files.set(`${stateDir}\\op-${id}.json`, JSON.stringify({
      schema: 1, id, hostPid: 200, pid: 901, phase: 'done', result: 'ok', reason: null,
      startedAt: at, updatedAt: at, stages: { readyWait: 1000 }, ...overrides,
    }))
  }
  seedOp('r7-cur-20', { offset: 1000, profileId, windowMs: 20000 })
  seedOp('r7-other-80', { offset: 2000, profileId: 'another-profile-hash', windowMs: 80000 })
  seedOp('r7-legacy-40', { offset: 3000, windowMs: 40000 }) // valid legacy op lacking profileId
  seedOp('r7-shutdown', { offset: 4000, profileId, reason: 'stopped-by-schedule', stages: {} })
  seedOp('r7-failed', { offset: 5000, profileId, phase: 'failed', result: 'failed', reason: 'stop-failed', stages: { readyWait: 9000 } })
  seedOp('r7-zero', { offset: 6000, profileId, windowMs: 0 })

  const h = await boot({ restartId: null })
  const status = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  const histRoute = (await h.request('/dsh-desktop-restart/api/history', 'GET', '/dsh-desktop-restart/api/history?n=10')).body
  // Current profile + legacy: windowMs samples are [0, 20000, 40000] (80000 excluded; shutdown/failed excluded!)
  assert.equal(status.historyCount, 5, 'V5-R7: other profile excluded from count, legacy included')
  assert.equal(status.historyStats.n, 3, 'V5-R7: only ok restarts (incl. windowMs=0) enter stats; shutdown & failed & foreign excluded')
  assert.equal(status.historyStats.metric, 'window')
  assert.equal(status.historyStats.minMs, 0, 'V5-R7: true 0ms sample preserved')
  assert.equal(status.historyStats.medianMs, 20000, 'V5-R7: foreign 80s run does not skew current profile median')
  assert.equal(histRoute.stats.medianMs, 20000, 'V5-R7: /api/history uses the exact same profile scope and stats')

  // Cache hygiene: limit=3 vs limit=10 & second /status reuse cache without extra readdir calls
  const api = h.module.namespace.__test
  const h3 = api.restartHistoryCached(stateDir, 3, profileId)
  const h10 = api.restartHistoryCached(stateDir, 10, profileId)
  assert.equal(h3.items.length, 3)
  assert.equal(h10.items.length, 5, 'V5-R7: history cache keys preserve limit & profileId cleanly')
  for (const dispose of h.disposers) dispose()
}
console.log('PASS V5-R7-profile-and-metric & historyCache isolation')

// V51-F01-helper-liveness-tristate：helper 探活采用 present/absent/unknown 三态；EPERM/EACCES 绝不释放锁、不抢写 op、不触发双启动
{
  const driveHelperProbes = async (h, reqPromise) => {
    for (let step = 0; step < 8; step += 1) {
      await new Promise((r) => setTimeout(r, 8))
      const pending = h.timers.filter((t) => !t.cancelled && (t.ms === 300 || t.ms === 700))
      for (const t of pending) { t.cancelled = true; t.fn() }
    }
    return await reqPromise
  }
  const cleanOpState = () => {
    for (const [k] of [...files]) {
      if (k.includes('\\op-') || k.includes('\\ack-') || k.endsWith('\\restart.lock')) files.delete(k)
    }
  }

  // 1) Normal alive (present)
  cleanOpState()
  fakeSpawnCalls = 0
  const hPresent = await boot({ restartId: null, fakeHelper: true })
  const resPresent = await driveHelperProbes(hPresent, hPresent.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart?force=1&now=1'))
  assert.equal(resPresent.status, 202)
  assert.equal(files.has(`${stateDir}\\restart.lock`), true)
  for (const d of hPresent.disposers) d()

  // 2) Two EPERM probes -> 202 (liveness unknown), lock preserved, op stays pending, retry refuses with 409 & fakeSpawnCalls stays 1
  for (const errCode of ['EPERM', 'EACCES']) {
    cleanOpState()
    fakeSpawnCalls = 0
    const hErr = await boot({
      restartId: null,
      fakeHelper: true,
      killProbe: (pid) => {
        if (pid === 901) { const e = new Error('denied'); e.code = errCode; throw e }
        throw Object.assign(new Error('unexpected pid'), { code: 'ESRCH' })
      },
    })
    const first = await driveHelperProbes(hErr, hErr.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart?force=1&now=1'))
    assert.equal(first.status, 202, `V51-F01(${errCode}): first response must not falsely claim restart never started`)
    assert.equal(first.body.liveness, 'unknown')
    assert.equal(files.has(`${stateDir}\\restart.lock`), true, `V51-F01(${errCode}): restart.lock must stay locked`)
    assert.equal(fakeSpawnCalls, 1)
    const opName = [...files.keys()].find((k) => k.startsWith(`${stateDir}\\op-`))
    assert.ok(opName)
    assert.equal(JSON.parse(files.get(opName)).result, 'pending', `V51-F01(${errCode}): host must not overwrite op with failed/helper-died`)
    const second = await hErr.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart?force=1&now=1')
    assert.equal(second.status, 409, `V51-F01(${errCode}): repeat submit during unprobeable period must return 409`)
    assert.equal(fakeSpawnCalls, 1, `V51-F01(${errCode}): must never spawn a second helper`)
    for (const d of hErr.disposers) d()
  }

  // 3) First EPERM, second recovers (present) -> 202, lock preserved, no failed op
  cleanOpState()
  fakeSpawnCalls = 0
  let roundCalls = 0
  const hRecover = await boot({
    restartId: null,
    fakeHelper: true,
    killProbe: (pid) => {
      if (pid === 901) {
        roundCalls += 1
        if (roundCalls === 1) throw Object.assign(new Error('transient'), { code: 'EPERM' })
        return
      }
      throw Object.assign(new Error('gone'), { code: 'ESRCH' })
    },
  })
  const resRecover = await driveHelperProbes(hRecover, hRecover.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart?force=1&now=1'))
  assert.equal(resRecover.status, 202)
  assert.equal(files.has(`${stateDir}\\restart.lock`), true)
  const opRecover = [...files.keys()].find((k) => k.startsWith(`${stateDir}\\op-`))
  assert.equal(JSON.parse(files.get(opRecover)).result, 'pending')
  for (const d of hRecover.disposers) d()

  // 4) Two EPERM + helper already wrote terminal ok (windowMs: 17000, stages) -> 202 & preserves terminal fields
  cleanOpState()
  fakeSpawnCalls = 0
  let settledWritten = false
  const hSettledOk = await boot({
    restartId: null,
    fakeHelper: true,
    killProbe: () => {
      const opK = [...files.keys()].find((k) => k.startsWith(`${stateDir}\\op-`))
      if (opK && !settledWritten) {
        settledWritten = true
        const cur = JSON.parse(files.get(opK))
        files.set(opK, JSON.stringify({ ...cur, phase: 'done', result: 'ok', reason: null, windowMs: 17000, stages: { readyWait: 1200 }, updatedAt: new Date().toISOString() }))
      }
      throw Object.assign(new Error('eperm'), { code: 'EPERM' })
    },
  })
  const resSettled = await driveHelperProbes(hSettledOk, hSettledOk.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart?force=1&now=1'))
  assert.equal(resSettled.status, 202)
  const stAfterOk = (await hSettledOk.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(stAfterOk.restartOp.result, 'ok')
  assert.equal(stAfterOk.restartOp.windowMs, 17000, 'V51-F01: terminal ok windowMs preserved when helper unprobeable')
  assert.equal(stAfterOk.restartOp.stages.readyWait, 1200)
  for (const d of hSettledOk.disposers) d()

  // 5) Two ESRCH probes -> 500, failed/helper-died, lock released, safe retry succeeds
  cleanOpState()
  fakeSpawnCalls = 0
  let esrchDead = true
  const hDead = await boot({
    restartId: null,
    fakeHelper: true,
    killProbe: () => {
      if (esrchDead) throw Object.assign(new Error('gone'), { code: 'ESRCH' })
    },
  })
  const resDead = await driveHelperProbes(hDead, hDead.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart?force=1&now=1'))
  assert.equal(resDead.status, 500)
  assert.equal(files.has(`${stateDir}\\restart.lock`), false, 'V51-F01(ESRCH): genuine exit still releases restart.lock')
  esrchDead = false
  const retryAlive = await driveHelperProbes(hDead, hDead.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart?force=1&now=1'))
  assert.equal(retryAlive.status, 202)
  assert.equal(fakeSpawnCalls, 2)
  for (const d of hDead.disposers) d()

  // 6) Prolonged unprobeable timeout/reclaim avoids permanent deadlock after RECLAIM_AFTER_MS
  cleanOpState()
  fakeSpawnCalls = 0
  let v51Now = Date.now()
  class ReclaimClock extends Date {
    constructor(v) { super(v === undefined ? v51Now : v) }
    static now() { return v51Now }
  }
  const hReclaim = await boot({
    restartId: null,
    fakeHelper: true,
    clock: ReclaimClock,
    killProbe: () => { throw Object.assign(new Error('eperm'), { code: 'EPERM' }) },
  })
  const rUnk = await driveHelperProbes(hReclaim, hReclaim.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart?force=1&now=1'))
  assert.equal(rUnk.status, 202)
  assert.equal((await hReclaim.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body.restartBusy, true)
  v51Now += 11 * 60 * 1000
  const afterTimeout = (await hReclaim.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(afterTimeout.restartBusy, false, 'V51-F01: existing reclaim threshold still breaks stale EPERM deadlock')
  for (const d of hReclaim.disposers) d()
}
console.log('PASS V51-F01-helper-liveness-tristate')

// V51-F02-preview-revoke-reenable, V51-F02-disabled-preview-no-token, V51-F02-expired-token, V51-F02-dispose-and-cancel
{
  let f02Now = Date.now()
  class SweepClock extends Date {
    constructor(v) { super(v === undefined ? f02Now : v) }
    static now() { return f02Now }
  }
  let deleteCalls = 0
  let releasePendingScan = null
  let gateNextPreview = false
  let releaseDeleteStep = null
  let gateDeleteCheck = false
  const cand = [{ name: 'dsh-workspace-changes-f02', bytes: 128, files: 1, createdAtMs: 1, latestModifiedAtMs: 1 }]
  const h = await boot({
    restartId: null,
    clock: SweepClock,
    sweepImpl: async (options) => {
      if (!options.deleteCandidates && gateNextPreview) {
        gateNextPreview = false
        await new Promise((r) => { releasePendingScan = r })
      }
      if (!options.deleteCandidates) {
        return { scanned: 1, candidates: cand, preview: { bytes: 128, files: 1 }, skipped: [], skipReason: 'preview-only', removed: [], failed: [], bytes: 0, files: 0, error: null, partial: false, prefiltered: 0 }
      }
      if (gateDeleteCheck) {
        gateDeleteCheck = false
        await new Promise((r) => { releaseDeleteStep = r })
      }
      if (options.shouldStop?.()) {
        return { scanned: 1, candidates: cand, preview: { bytes: 128, files: 1 }, skipped: [{ name: cand[0].name, reason: 'cancelled' }], skipReason: 'cancelled', removed: [], failed: [], bytes: 0, files: 0, error: null, partial: true, prefiltered: 0 }
      }
      deleteCalls += 1
      return { scanned: 1, candidates: options.expectedCandidates ?? [], preview: { bytes: 128, files: 1 }, skipped: [], skipReason: null, removed: (options.expectedCandidates ?? []).map((x) => x.name), failed: [], bytes: 128, files: 1, error: null, partial: false, prefiltered: 0 }
    },
  })

  // V51-F02-disabled-preview-no-token: preview while sweepDelete=0 must not mint a token
  await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?sweepDelete=0')
  const disabledPreview = await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?run=1')
  assert.equal(disabledPreview.body.last.previewId, null, 'V51-F02-disabled-preview-no-token: no previewId issued while delete disabled')
  await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?sweepDelete=1')
  const delAfterDisabled = await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?run=1&delete=1')
  assert.equal(delAfterDisabled.body.last.skipReason, 'not-previewed')
  assert.equal(deleteCalls, 0)

  // V51-F02-preview-revoke-reenable: preview starts under sweepDelete=1, revoked during scan via sweepDelete=0, re-enabled -> zero delete calls!
  gateNextPreview = true
  const inFlightPreview = h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?run=1')
  await new Promise((r) => setTimeout(r, 8))
  await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?sweepDelete=0')
  releasePendingScan()
  const finishedAfterRevoke = await inFlightPreview
  assert.equal(finishedAfterRevoke.body.last.previewId, null, 'V51-F02-preview-revoke-reenable: in-flight scan resolved after revoke gets no token')
  await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?sweepDelete=1')
  const delRevoked = await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?run=1&delete=1')
  assert.equal(delRevoked.body.last.skipReason, 'not-previewed')
  assert.equal(deleteCalls, 0)

  // V51-F02-expired-token: expires within tight server TTL (15s) and on wall-clock rollback
  const validPrev = await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?run=1')
  const freshTok = validPrev.body.last.previewId
  assert.ok(typeof freshTok === 'string' && freshTok.length > 0)
  f02Now += 16_000
  const expiredRes = await h.request('/dsh-desktop-restart/api/prefs', 'POST', `/dsh-desktop-restart/api/prefs?run=1&delete=1&previewId=${encodeURIComponent(freshTok)}`)
  assert.equal(expiredRes.body.last.removed, 0)
  assert.equal(expiredRes.body.last.skipReason, 'preview-expired', 'V51-F02-expired-token: batch expires promptly after user confirm semantics')
  assert.equal(deleteCalls, 0)

  const validPrev2 = await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?run=1')
  const tokRollback = validPrev2.body.last.previewId
  f02Now -= 5000
  const rollbackRes = await h.request('/dsh-desktop-restart/api/prefs', 'POST', `/dsh-desktop-restart/api/prefs?run=1&delete=1&previewId=${encodeURIComponent(tokRollback)}`)
  assert.equal(rollbackRes.body.last.skipReason, 'preview-expired', 'V51-F02: wall clock rollback expires token')
  assert.equal(deleteCalls, 0)

  // V51-F02-dispose-and-cancel: revoking sweepDelete=0 during in-flight deletion cancels sweepControl before irreversible rm
  const validPrev3 = await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?run=1')
  const tokMidRevoke = validPrev3.body.last.previewId
  gateDeleteCheck = true
  const inFlightDelete = h.request('/dsh-desktop-restart/api/prefs', 'POST', `/dsh-desktop-restart/api/prefs?run=1&delete=1&previewId=${encodeURIComponent(tokMidRevoke)}`)
  await new Promise((r) => setTimeout(r, 8))
  await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?sweepDelete=0')
  releaseDeleteStep()
  const abortedDel = await inFlightDelete
  assert.equal(abortedDel.body.last.partial, true, 'V51-F02-dispose-and-cancel: disabling sweepDelete mid-flight signals shouldStop & partial')
  assert.equal(abortedDel.body.last.removed, 0)
  assert.equal(deleteCalls, 0)

  for (const d of h.disposers) d()
}
console.log('PASS V51-F02-host-auth-revocation-and-ttl')

// V51-F04-ack-projection-validation：缺失 readyHostPid 或时间早于 op.startedAt 的异常 ack 不得将 unknown/ready-host-only 升级成 ok；历史与当前进程区分核验
{
  for (const [k] of [...files]) if (k.includes('\\op-') || k.includes('\\ack-')) files.delete(k)
  const h = await boot({ restartId: null })
  const api = h.module.namespace.__test
  const baseMs = Date.now()
  const startIso = new Date(baseMs - 20_000).toISOString()

  // 1) Missing readyHostPid cannot upgrade unknown/ready-unconfirmed or ok/ready-host-only
  const idNoPid = 'f04-no-pid'
  files.set(`${stateDir}\\op-${idNoPid}.json`, JSON.stringify({
    schema: 1, id: idNoPid, profileId, hostPid: 199, pid: 901, ackProtocol: 2,
    phase: 'unknown', result: 'unknown', reason: 'ready-unconfirmed', helperVerified: true,
    startedAt: startIso, updatedAt: new Date(baseMs - 10_000).toISOString(), stages: { readyWait: 1000 },
  }))
  files.set(`${stateDir}\\ack-${idNoPid}.json`, JSON.stringify({
    schema: 1, id: idNoPid, profileId,
    hostReadyAt: new Date(baseMs - 5_000).toISOString(),
    clientReadyAt: new Date(baseMs - 4_000).toISOString(),
  }))
  assert.equal(api.readEffectiveOp(idNoPid, profileId).result, 'unknown', 'V51-F04: ack lacking readyHostPid must not upgrade unknown')

  const idHostOnlyNoPid = 'f04-hostonly-no-pid'
  files.set(`${stateDir}\\op-${idHostOnlyNoPid}.json`, JSON.stringify({
    schema: 1, id: idHostOnlyNoPid, profileId, hostPid: 199, readyHostPid: 198, pid: 901, ackProtocol: 2,
    phase: 'done', result: 'ok', reason: 'ready-host-only', hostReadyAt: new Date(baseMs - 8_000).toISOString(),
    startedAt: startIso, updatedAt: new Date(baseMs - 7_000).toISOString(), stages: {},
  }))
  files.set(`${stateDir}\\ack-${idHostOnlyNoPid}.json`, JSON.stringify({
    schema: 1, id: idHostOnlyNoPid, profileId,
    hostReadyAt: new Date(baseMs - 8_000).toISOString(),
    clientReadyAt: new Date(baseMs - 3_000).toISOString(),
  }))
  assert.equal(api.readEffectiveOp(idHostOnlyNoPid, profileId).reason, 'ready-host-only', 'V51-F04: ready-host-only must not upgrade without readyHostPid in ack')

  // 2) ack.hostReadyAt earlier than op.startedAt (by 1h) must not upgrade in readEffectiveOp or history
  const idEarly = 'f04-early-ack'
  files.set(`${stateDir}\\op-${idEarly}.json`, JSON.stringify({
    schema: 1, id: idEarly, profileId, hostPid: 199, pid: 901, ackProtocol: 2,
    phase: 'unknown', result: 'unknown', reason: 'ready-unconfirmed', helperVerified: true,
    startedAt: startIso, updatedAt: new Date(baseMs - 10_000).toISOString(), stages: { readyWait: 1000 },
  }))
  files.set(`${stateDir}\\ack-${idEarly}.json`, JSON.stringify({
    schema: 1, id: idEarly, profileId, readyHostPid: 200,
    hostReadyAt: new Date(baseMs - 3_600_000).toISOString(),
    clientReadyAt: new Date(baseMs - 3_599_000).toISOString(),
  }))
  assert.equal(api.readEffectiveOp(idEarly, profileId).result, 'unknown', 'V51-F04: backdated ack hostReadyAt must not upgrade unknown')

  // 3) Historical valid ack from older PID (123 != current 200) STILL upgrades cleanly in history
  const idHist = 'f04-hist-valid'
  files.set(`${stateDir}\\op-${idHist}.json`, JSON.stringify({
    schema: 1, id: idHist, profileId, hostPid: 111, pid: 901, ackProtocol: 2,
    phase: 'unknown', result: 'unknown', reason: 'ready-unconfirmed', helperVerified: true,
    startedAt: startIso, updatedAt: new Date(baseMs - 10_000).toISOString(), stages: { readyWait: 900 },
  }))
  files.set(`${stateDir}\\ack-${idHist}.json`, JSON.stringify({
    schema: 1, id: idHist, profileId, readyHostPid: 123,
    hostReadyAt: new Date(baseMs - 5_000).toISOString(),
    clientReadyAt: new Date(baseMs - 4_000).toISOString(),
  }))
  const hist = (await h.request('/dsh-desktop-restart/api/history', 'GET', '/dsh-desktop-restart/api/history')).body
  assert.equal(hist.items.find((x) => x.reason === 'late-receipt')?.result, 'ok', 'V51-F04: valid historical PID ack upgrades in history')
  assert.equal(hist.items.filter((x) => x.result === 'ok').length, 2, 'V51-F04: neither no-pid nor early-ack enters history as ok')
  for (const d of h.disposers) d()
}
console.log('PASS V51-F04-ack-projection-validation')

// V51-F05-diagnostics-true-allowlist：reason 与 missed 使用真实枚举白名单；stopped-by-schedule 与无回执 ok 不误报「已确认」
{
  for (const [k] of [...files]) if (k.includes('\\op-') || k.includes('\\ack-')) files.delete(k)
  const baseMs = Date.now()
  const seed = (id, obj) => files.set(`${stateDir}\\op-${id}.json`, JSON.stringify({
    schema: 1, id, profileId, hostPid: 200, pid: 901, stages: {}, ...obj,
  }))
  seed('f05-2', {
    phase: 'done', result: 'ok', reason: 'stopped-by-schedule',
    startedAt: new Date(baseMs - 30_000).toISOString(), updatedAt: new Date(baseMs - 29_000).toISOString(),
  })
  seed('f05-1', {
    phase: 'unknown', result: 'unknown', reason: 'PrivateToken_demoXYZ123',
    startedAt: new Date(baseMs - 20_000).toISOString(), updatedAt: new Date(baseMs - 19_000).toISOString(),
  })
  seed('f05-4', {
    phase: 'done', result: 'ok', reason: 'ready-without-port', readyHostPid: 200,
    startedAt: new Date(baseMs - 10_000).toISOString(), updatedAt: new Date(baseMs - 8_000).toISOString(),
    hostReadyAt: new Date(baseMs - 9_000).toISOString(), clientReadyAt: new Date(baseMs - 8_000).toISOString(),
  })
  const h = await boot({ restartId: null })
  const diag = (await h.request('/dsh-desktop-restart/api/diagnostics', 'GET', '/dsh-desktop-restart/api/diagnostics')).body.text
  assert.doesNotMatch(diag, /PrivateToken_demoXYZ123/u, 'V51-F05: arbitrary alphanumeric slug must not pass reason allowlist')
  assert.match(diag, /unknown 原因=other 回执=未确认/u, 'V51-F05: unknown arbitrary slug collapses to other')
  assert.match(diag, /ok 原因=stopped-by-schedule 回执=不适用/u, 'V51-F05: scheduled shutdown reports 回执=不适用')
  assert.doesNotMatch(diag, /stopped-by-schedule 回执=已确认/u)
  assert.match(diag, /ok 原因=ready-without-port 回执=已确认/u, 'V51-F05: verified receipt reports 回执=已确认')
  assert.equal((diag.match(/回执=已确认/gu) ?? []).length, 1, 'V51-F05: only genuinely confirmed receipt reports 回执=已确认')
  for (const d of h.disposers) d()

  // Round 2: ok without receipt reports unconfirmed; legitimate error reason passes allowlist; synthetic missed tokens collapse to safe defaults
  for (const [k] of [...files]) if (k.includes('\\op-') || k.includes('\\ack-')) files.delete(k)
  seed('f05-3', {
    phase: 'done', result: 'ok', reason: null,
    startedAt: new Date(baseMs - 10_000).toISOString(), updatedAt: new Date(baseMs - 9_000).toISOString(),
  })
  seed('f05-5', {
    phase: 'failed', result: 'failed', reason: 'stop-failed',
    startedAt: new Date(baseMs - 5_000).toISOString(), updatedAt: new Date(baseMs - 4_000).toISOString(),
  })
  files.set(`${stateDir}\\schedule-state-${profileId}.json`, JSON.stringify({
    schema: 1,
    missed: [{ key: 'SecretMissedKey_99', kind: 'restart', plannedAt: baseMs - 60_000, reason: 'SecretMissedReason_42' }],
  }))
  const h2 = await boot({ restartId: null })
  const diag2 = (await h2.request('/dsh-desktop-restart/api/diagnostics', 'GET', '/dsh-desktop-restart/api/diagnostics')).body.text
  assert.match(diag2, /failed 原因=stop-failed 回执=未确认/u, 'V51-F05: legitimate error reasons stay observable')
  assert.match(diag2, /ok 回执=未确认/u, 'V51-F05: result=ok without client receipt never falsely claims confirmed')
  assert.doesNotMatch(diag2, /SecretMissedKey_99|SecretMissedReason_42/u)
  assert.match(diag2, /最近错过: schedule（other）/u)
  for (const d of h2.disposers) d()
}
console.log('PASS V51-F05-diagnostics-true-allowlist')

// V52-P102-host-recovery-flow：无浏览器会话(401)仅留宿主回执且 windowMs/stages 不丢，认证恢复后再交 clientReady 立即升级且保留原 windowMs/stages
{
  for (const [k] of [...files]) if (k.includes('\\op-') || k.includes('\\ack-')) files.delete(k)
  const id = 'v52-p102-host'
  const startMs = Date.now() - 60_000
  const markerPath = `${stateDir}\\last-restart-${profileId}.json`
  files.set(markerPath, JSON.stringify({
    schema: 1, status: 'pending', profileId, instanceId, restartId: id,
    requestedAt: new Date(startMs).toISOString(), sessions: [],
  }))
  files.set(`${stateDir}\\op-${id}.json`, JSON.stringify({
    schema: 1, id, profileId, hostPid: 199, pid: 55452, ackProtocol: 2,
    phase: 'done', result: 'ok', reason: 'ready-host-only',
    summaryOverride: '新实例在运行，窗口已出现；界面回执尚未到达',
    startedAt: new Date(startMs).toISOString(),
    updatedAt: new Date(startMs + 58_000).toISOString(),
    stages: { verify: 2883, stop: 2237, portWait: 7, launch: 2538, readyWait: 55651, ready: 867 },
    windowMs: 5013,
    windowAt: new Date(startMs + 10_275).toISOString(),
  }))
  let authed = false
  const h = await boot({
    restartId: id,
    webPort: 63120,
    connectionAdmit: () => (authed ? { peer: { user: 'iso-test' } } : { rejection: 401 }),
  })

  // 1) Even when web session is unauthenticated, host ack IS written and recoveryOnly/status expose recoveryId
  const bootAck = JSON.parse(files.get(`${stateDir}\\ack-${id}.json`))
  assert.equal(bootAck.readyHostPort, 63120)
  assert.equal(bootAck.clientReadyAt, undefined)
  const lite = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status?recoveryOnly=1')).body
  assert.equal(lite.recoveryId, id, 'V52-P102: new host exposes recoveryId on recoveryOnly=1')

  // 2) Unauthenticated ?clientReady= is rejected (401); clientReadyAt stays absent, ready-host-only preserved
  const unauthPost = await h.request('/dsh-desktop-restart/api/prefs', 'POST', `/dsh-desktop-restart/api/prefs?clientReady=${encodeURIComponent(id)}`)
  assert.equal(unauthPost.status, 401, 'V52-P102: unauthenticated clientReady POST stays blocked by platformFence')
  assert.equal(JSON.parse(files.get(`${stateDir}\\ack-${id}.json`)).clientReadyAt, undefined)

  // 3) Once authenticated page posts ?clientReady=, op upgrades ready-without-port AND preserves windowMs/stages
  authed = true
  const authPost = await h.request('/dsh-desktop-restart/api/prefs', 'POST', `/dsh-desktop-restart/api/prefs?clientReady=${encodeURIComponent(id)}&queryMs=15`)
  assert.equal(authPost.status, 200)
  const st = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(st.restartOp.reason, 'ready-without-port')
  assert.equal(st.restartOp.windowMs, 5013, 'V52-P102: late client receipt never drops windowMs')
  assert.deepEqual(st.restartOp.stages, { verify: 2883, stop: 2237, portWait: 7, launch: 2538, readyWait: 55651, ready: 867 }, 'V52-P102: late client receipt never drops original stages')
  assert.equal(st.historyItems[0].windowMs, 5013)
  assert.equal(st.historyItems[0].receiptStatus, 'confirmed')
  for (const d of h.disposers) d()
}
console.log('PASS V52-P102-host-recovery-flow')

// V53-UX01-host-guard-reasons：区分 running / queued-only / mixed / install，排队消息不误报「有任务在跑 / 正在生成或运行工具」
{
  let mode = 'idle'
  let jobMode = 'none'
  const agents = () => {
    if (mode === 'running') return [{ id: 's1', status: 'running', inbox: { nextTurn: [], nextStep: [] } }]
    if (mode === 'queued') return [{ id: 's1', status: 'idle', inbox: { nextTurn: ['msg1'], nextStep: [] } }]
    if (mode === 'mixed') return [
      { id: 's1', status: 'running', inbox: { nextTurn: [], nextStep: [] } },
      { id: 's2', status: 'idle', inbox: { nextTurn: ['msg1'], nextStep: [] } },
    ]
    return [{ id: 's1', status: 'idle', inbox: { nextTurn: [], nextStep: [] } }]
  }
  const jobs = (agentId) => {
    if (agentId === undefined && jobMode === 'running') return [{ id: 'j1', status: 'running' }]
    return []
  }
  const h = await boot({ restartId: null, fakeHelper: true, agentsList: agents, jobsList: jobs })

  // 1) idle
  const stIdle = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(stIdle.guard.active, false)
  assert.deepEqual(stIdle.guard.reasons, [])

  // 2) queued-only
  mode = 'queued'
  const stQueued = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(stQueued.guard.active, true)
  assert.deepEqual(stQueued.guard.tasks, { known: true, active: true, turns: 0, queued: 1, jobs: 0 })
  assert.match(stQueued.guard.reasons[0], /排队消息/u, 'V53-UX01: queued-only reason must mention queued messages')
  assert.doesNotMatch(stQueued.guard.reasons[0], /有任务在跑|正在运行|正在生成|运行工具/u, 'V53-UX01: queued-only must NOT say tasks running/generating')
  // queued-only must NOT bypass waiting guard on normal /restart
  const waitRes = (await h.request('/dsh-desktop-restart/api/restart', 'POST', '/dsh-desktop-restart/api/restart')).body
  assert.equal(waitRes.waiting, true, 'V53-UX01: queued-only still enters waiting cleanly')
  await h.request('/dsh-desktop-restart/api/restart', 'POST', `/dsh-desktop-restart/api/restart?cancelWait=1&request=${encodeURIComponent(waitRes.restartRequest.id)}`)

  // 3) running turn only
  mode = 'running'
  const stRun = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.match(stRun.guard.reasons[0], /有任务正在运行/u)
  assert.match(stRun.guard.reasons[0], /1 项正在生成或运行工具/u)
  assert.doesNotMatch(stRun.guard.reasons[0], /排队消息/u)

  // 4) jobs only
  mode = 'idle'; jobMode = 'running'
  const stJob = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.match(stJob.guard.reasons[0], /有任务正在运行/u)
  assert.match(stJob.guard.reasons[0], /1 个后台任务在跑/u)

  // 5) mixed running + queued
  mode = 'mixed'; jobMode = 'running'
  const stMixed = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.match(stMixed.guard.reasons[0], /有任务正在运行/u)
  assert.match(stMixed.guard.reasons[0], /排队消息/u)

  // 6) queued + install running keeps hard block intact
  mode = 'queued'; jobMode = 'none'
  files.set(`${profileDir}\\.plugin-manager\\run.json`, JSON.stringify({ pid: 987, grouped: false }))
  const stInstall = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(stInstall.guard.blocked, true)
  assert.equal(stInstall.guard.reasons.length, 2)
  assert.match(stInstall.guard.reasons[0], /排队消息/u)
  assert.match(stInstall.guard.reasons[1], /正在安装或更新/u)
  files.delete(`${profileDir}\\.plugin-manager\\run.json`)
  for (const d of h.disposers) d()
}
console.log('PASS V53-UX01-host-guard-reasons')

// V53-UX03-host-diagnostics-scope：公开诊断摘要写明最多 3 条记录中的有效样本统计（3 条仅 2 条有效时不能写最近 3 次成功）
{
  for (const [k] of [...files]) if (k.includes('\\op-') || k.includes('\\ack-')) files.delete(k)
  const h = await boot({ restartId: null })
  const base = Date.now() - 30_000
  const seed = [
    { id: 'ux3-1', offset: 1000, result: 'ok', reason: null, windowMs: 4210, readyWait: 9481 },
    { id: 'ux3-2', offset: 2000, result: 'failed', reason: 'stop-failed', windowMs: null, readyWait: null },
    { id: 'ux3-3', offset: 3000, result: 'ok', reason: null, windowMs: 4355, readyWait: 5215 },
  ]
  for (const r of seed) {
    files.set(`${stateDir}\\op-${r.id}.json`, JSON.stringify({
      schema: 1, id: r.id, profileId, hostPid: 200, pid: 500, ackProtocol: 2,
      phase: r.result === 'ok' ? 'done' : 'failed', result: r.result, reason: r.reason,
      startedAt: new Date(base + r.offset).toISOString(), updatedAt: new Date(base + r.offset + 5000).toISOString(),
      windowMs: r.windowMs, stages: r.readyWait !== null ? { readyWait: r.readyWait } : {},
    }))
    if (r.result === 'ok') {
      files.set(`${stateDir}\\ack-${r.id}.json`, JSON.stringify({
        schema: 1, ackProtocol: 2, id: r.id, profileId, readyHostPid: 200,
        hostReadyAt: new Date(base + r.offset + 2000).toISOString(),
        clientReadyAt: new Date(base + r.offset + 3000).toISOString(),
      }))
    }
  }
  const diag = (await h.request('/dsh-desktop-restart/api/diagnostics', 'GET', '/dsh-desktop-restart/api/diagnostics')).body.text
  assert.match(diag, /最近重启（最多 3 条记录）/u, 'V53-UX03: diagnostics header clarifies max 3 record scope')
  assert.match(diag, /最近 3 条记录中的有效重启统计（窗口恢复耗时）: n=2 /u, 'V53-UX03: clarifies 3 scanned records vs n=2 valid samples')
  assert.doesNotMatch(diag, /C:\\|\\|200\b|500\b|ux3-/u)
  for (const d of h.disposers) d()
}
console.log('PASS V53-UX03-host-diagnostics-scope')

// #8: Cordis runs an injection only when all declared services exist.
// A plain connection rejects admit() on hosts that require the authentication context.
{
  const status = '/dsh-desktop-restart/api/status'
  const prefs = '/dsh-desktop-restart/api/prefs'
  const restart = '/dsh-desktop-restart/api/restart'
  for (const authKey of ['connection.authentication', 'connection:authentication']) {
    const available = new Set()
    const registrations = []
    let rejection
    const lifecycle = {
      get: () => available.has('connection') ? {
        admit() { throw new Error(`cannot get property "${authKey}" without inject`) },
      } : undefined,
      inject(services, callback) { registrations.push({ services, callback, dispose: undefined }) },
    }
    const h = await boot({ restartId: null, connectionLifecycle: lifecycle, entryConfig: { platformAuth: true } })
    const refresh = () => {
      for (const reg of registrations) {
        if (!reg.services.every(dep => available.has(dep))) {
          reg.dispose?.()
          reg.dispose = undefined
        } else if (!reg.dispose) {
          const connection = lifecycle.get() && { admit: () => rejection ? { rejection } : { peer: {} } }
          reg.dispose = undefined
          reg.callback({ get: () => connection, effect: fn => { reg.dispose = fn() ?? (() => {}) } })
        }
      }
    }
    const read = async () => (await h.request(status, 'GET', status)).body
    const write = () => h.request(prefs, 'POST', prefs + '?hideContact=1')
    available.add(authKey)
    refresh()
    assert.equal((await read()).enabled, false)
    assert.equal((await write()).status, 503)
    available.add('connection')
    refresh()
    const ready = await read()
    assert.equal(ready.platformAuth.error, null, `#8(${authKey}): authentication before connection must recover without a plugin reload`)
    assert.equal(ready.enabled, true)
    assert.equal((await write()).status, 200)
    for (rejection of [401, 403]) {
      assert.equal((await write()).status, rejection)
      assert.equal((await h.request(restart, 'POST', restart)).status, rejection)
    }
    available.delete('connection')
    refresh()
    assert.equal((await write()).status, 503)
    available.add('connection')
    refresh()
    assert.equal((await write()).status, 403)
    rejection = null
    assert.equal((await write()).status, 200)
    assert.equal(h.spawnCount(), 0)
    for (const reg of registrations) reg.dispose?.()
    for (const d of h.disposers) d()
  }
}
console.log('PASS issue-8-cold-start-and-rebind')

// ── 2026-12-18 晚：只等当前这一轮答完就重启 + 被打断清单 ──────────────────────
{
  const live = [{ id: 'chat-1', session: { id: 'chat-1' }, status: 'running', inbox: { nextTurn: ['排队消息'], nextStep: [] } }]
  const seq = new Map([['chat-1', 101]])
  const titles = new Map([['chat-1', '  整理发版说明  ']])
  const jobs = [{ id: 'job-1', label: '构建 0.6.4', status: 'running' }]
  const host = await requestFixture4a({
    agentsList: () => live,
    jobsList: () => jobs,
    turnBoundaryOf: (session) => ({ openTurnStartSeq: seq.get(session?.id) ?? null, lastStepStartSeq: null, lastStepBoundary: null, lastTurn: 1 }),
    sessionTitle: { get: (session) => { const title = titles.get(session?.id); return title === undefined ? undefined : { title } } },
  })
  const posted = await host.post('waitTurn=1')
  assert.equal(posted.status, 202, 'waitTurn: accepted')
  assert.equal(posted.body.waiting, true, 'waitTurn: response says waiting')
  let state = await host.status()
  assert.equal(state.restartRequest.state, 'waiting', 'waitTurn: waits while the captured turn is still running')
  assert.equal(state.restartRequest.waitMode, 'turn', 'waitTurn: status reports the turn-only wait mode')
  assert.deepEqual(state.guard.details.sessions, [{ id: 'chat-1', title: '整理发版说明' }], '/status guard.details carries session id + title for clickable names')
  await host.advance(5000)
  assert.equal(host.spawnCount(), 0, 'waitTurn: same open turn + queued messages + jobs still → no restart')
  assert.equal((await host.status()).restartRequest.state, 'waiting')
  // 这一轮的起始序号变了 = 这一轮结束，哪怕排队消息立刻开启了下一轮、后台任务还在跑。
  seq.set('chat-1', 102)
  await host.advance(5000)
  let snapshot
  for (let i = 0; i < 8 && host.spawnCount() === 0; i += 1) await host.advance(500)
  snapshot = await host.status()
  assert.equal(host.spawnCount(), 1, 'waitTurn: executes as soon as the captured turn has ended (queued messages and jobs do not delay it)')
  assert.equal(snapshot.restartRequest.state, 'executing', 'waitTurn: request is executing after the turn ended')
  const op = snapshot.restartOp
  assert.ok(op, 'waitTurn: restartOp is reported')
  assert.deepEqual(op.interrupted, {
    turns: 1, queued: 1, jobs: 1,
    sessions: [{ id: 'chat-1', title: '整理发版说明' }],
    jobNames: ['构建 0.6.4'],
  }, 'interrupted list is recorded on the op at execution time and exposed through /status')
  const onDisk = JSON.parse(files.get(host.module.namespace.__test.opFileOf(op.id)))
  assert.equal(onDisk.interrupted.turns, 1, 'interrupted list survives helper op updates on disk')
  assert.deepEqual(onDisk.interrupted.sessions, [{ id: 'chat-1', title: '整理发版说明' }])
  for (const dispose of host.disposers) dispose()
  console.log('PASS QUICKWAIT-20261218: waits for the captured turn only; records the interrupted list')
}
{
  // 「这一轮答完」倒计时期间新开的轮次（不在发起时的目标里）不会把倒计时打断；普通「等空闲」照旧会被打断。
  const live = [{ id: 'a', session: { id: 'a' }, status: 'running', inbox: { nextTurn: [], nextStep: [] } }]
  const seq = new Map([['a', 7]])
  const host = await requestFixture4a({
    agentsList: () => live,
    turnBoundaryOf: (session) => ({ openTurnStartSeq: seq.get(session?.id) ?? null }),
  })
  await host.prefs('countdown=5')
  await host.post('waitTurn=1')
  seq.set('a', 8)
  live.push({ id: 'b', session: { id: 'b' }, status: 'running', inbox: { nextTurn: [], nextStep: [] } })
  await host.advance(5000)
  assert.equal((await host.status()).restartRequest.state, 'countdown', 'waitTurn: target turn ended → countdown starts although a new task is running')
  await host.advance(1000)
  const duringCountdown = await host.status()
  assert.equal(duringCountdown.restartRequest.state, 'countdown', 'waitTurn: a newly started turn does not pause the countdown')
  await host.advance(4000)
  for (let i = 0; i < 8 && host.spawnCount() === 0; i += 1) await host.advance(500)
  assert.equal(host.spawnCount(), 1, 'waitTurn: countdown finishes and the restart executes even while other work runs')
  const recorded = (await host.status()).restartOp?.interrupted
  assert.ok(recorded && recorded.turns === 2, 'interrupted list reflects both running agents at execution time')
  for (const dispose of host.disposers) dispose()
  console.log('PASS QUICKWAIT-20261218: new turns during countdown do not pause the turn-only wait')

  const bad = await requestFixture4a()
  const refused = await bad.post('waitTurn=1&now=1')
  assert.equal(refused.status, 400, 'waitTurn combined with now=1 is rejected')
  assert.equal(refused.body.ok, false)
  assert.equal(bad.spawnCount(), 0)
  for (const dispose of bad.disposers) dispose()
  console.log('PASS QUICKWAIT-20261218: waitTurn cannot be combined with an immediate request')
}

// ── 2026-12-28：issue #11 日历定时计划（仅一次 / 重复 / 边界 / 熔断 / 校验） ──
{
  const host = await boot({ restartId: null })
  const {
    isValidLocalDate,
    isValidScheduleKey,
    normalizePlanInput,
    planOccursOnDate,
    nextPlanOccurrence,
    planFiredKey,
    scheduleConfigOf,
    schedulePatch,
    scheduleDecision,
    nextScheduleList,
    localTimeOf,
    SCHED_MAX_PLANS,
  } = host.module.namespace.__test

  // 1) 公历日期校验与 key 判定
  assert.equal(isValidLocalDate('2024-02-29'), true, 'leap year Feb 29 is valid')
  assert.equal(isValidLocalDate('2026-02-29'), false, 'non-leap year Feb 29 is invalid')
  assert.equal(isValidLocalDate('2026-04-31'), false, 'April 31 is invalid')
  assert.equal(isValidLocalDate('2026-13-01'), false, 'month 13 is invalid')
  assert.equal(isValidLocalDate('2026-4-5'), false, 'unpadded date is rejected')
  assert.equal(isValidScheduleKey('plan:abc-1_2', 'restart'), true)
  assert.equal(isValidScheduleKey('plan:abc-1_2', 'shutdown'), true)
  assert.equal(isValidScheduleKey('plan:bad id', 'restart'), false)
  assert.equal(isValidScheduleKey('shutdownAt', 'restart'), false)
  assert.equal(isValidScheduleKey('restartAt', 'shutdown'), false)

  // 2) 月末锚定（31 号遇小月不漂移）
  const monthly31 = normalizePlanInput({ id: 'm31', kind: 'restart', date: '2026-01-31', time: '04:00', repeat: 'monthly' }).plan
  assert.equal(planOccursOnDate(monthly31, '2026-01-31'), true)
  assert.equal(planOccursOnDate(monthly31, '2026-02-28'), true, 'Jan 31 monthly clamps to Feb 28 in non-leap year')
  assert.equal(planOccursOnDate(monthly31, '2026-03-31'), true, 'Jan 31 monthly restores to Mar 31')
  assert.equal(planOccursOnDate(monthly31, '2026-03-28'), false, 'Jan 31 monthly must not drift to day 28')
  assert.equal(planOccursOnDate(monthly31, '2026-04-30'), true, 'Jan 31 monthly clamps to Apr 30')
  assert.equal(planOccursOnDate(monthly31, '2026-05-31'), true)
  assert.equal(planOccursOnDate(monthly31, '2027-01-31'), true, 'cross-year monthly stays on 31')
  assert.equal(planOccursOnDate(monthly31, '2028-02-29'), true, 'Jan 31 monthly clamps to Feb 29 in leap year')

  // 3) 闰年 2 月 29 日每年重复
  const yearlyLeap = normalizePlanInput({ id: 'y29', kind: 'shutdown', date: '2024-02-29', time: '23:00', repeat: 'yearly' }).plan
  assert.equal(planOccursOnDate(yearlyLeap, '2024-02-29'), true)
  assert.equal(planOccursOnDate(yearlyLeap, '2025-02-28'), true, 'non-leap year uses Feb 28')
  assert.equal(planOccursOnDate(yearlyLeap, '2026-02-28'), true)
  assert.equal(planOccursOnDate(yearlyLeap, '2028-02-29'), true, 'next leap year restores Feb 29')
  const nextLeap = nextPlanOccurrence(yearlyLeap, {
    nowMs: localTimeOf('2025-03-01', '10:00'),
    startedAtMs: localTimeOf('2025-03-01', '09:00'),
    fired: new Set(),
  })
  assert.equal(nextLeap.date, '2026-02-28')

  // 4) 每周多选与自定义间隔（day / week / month / year）
  // 2026-12-28 是周一（day=1）
  const weekly = normalizePlanInput({ id: 'w1', kind: 'restart', date: '2026-12-28', time: '03:00', repeat: 'weekly', weekdays: [5, 1, 1, 3] }).plan
  assert.equal(JSON.stringify(weekly.weekdays), '[1,3,5]', 'weekdays are deduped and sorted')
  assert.equal(planOccursOnDate(weekly, '2026-12-28'), true)
  assert.equal(planOccursOnDate(weekly, '2026-12-29'), false)
  assert.equal(planOccursOnDate(weekly, '2026-12-30'), true)
  assert.equal(planOccursOnDate(weekly, '2027-01-01'), true, 'weekly crosses year boundary cleanly')
  assert.equal(planOccursOnDate(weekly, '2027-01-02'), false)

  const customDay = normalizePlanInput({ id: 'cd', kind: 'restart', date: '2026-12-25', time: '02:00', repeat: 'custom', every: 14, unit: 'day' }).plan
  assert.equal(planOccursOnDate(customDay, '2026-12-25'), true)
  assert.equal(planOccursOnDate(customDay, '2027-01-07'), false)
  assert.equal(planOccursOnDate(customDay, '2027-01-08'), true, 'custom 14-day crosses year boundary')

  const customWeek = normalizePlanInput({ id: 'cw', kind: 'restart', date: '2026-12-28', time: '02:00', repeat: 'custom', every: 2, unit: 'week', weekdays: [1, 4] }).plan
  assert.equal(planOccursOnDate(customWeek, '2026-12-31'), true)
  assert.equal(planOccursOnDate(customWeek, '2027-01-04'), false, 'off week skipped for every-2-weeks')
  assert.equal(planOccursOnDate(customWeek, '2027-01-11'), true, 'on week matches Monday')

  const customMonth = normalizePlanInput({ id: 'cm', kind: 'shutdown', date: '2026-11-30', time: '22:00', repeat: 'custom', every: 3, unit: 'month' }).plan
  assert.equal(planOccursOnDate(customMonth, '2027-02-28'), true, 'every 3 months from Nov 30 clamps to Feb 28')
  assert.equal(planOccursOnDate(customMonth, '2027-05-30'), true, 'and restores to May 30')

  const customYear = normalizePlanInput({ id: 'cy', kind: 'restart', date: '2024-02-29', time: '01:00', repeat: 'custom', every: 2, unit: 'year' }).plan
  assert.equal(planOccursOnDate(customYear, '2025-02-28'), false)
  assert.equal(planOccursOnDate(customYear, '2026-02-28'), true)
  assert.equal(planOccursOnDate(customYear, '2028-02-29'), true)

  // 5) 仅一次 + 同刻关闭优先 + 错过记录
  const onceRestart = normalizePlanInput({ id: 'o1', kind: 'restart', date: '2026-12-28', time: '14:00', repeat: 'once' }).plan
  const onceShutdown = normalizePlanInput({ id: 'o2', kind: 'shutdown', date: '2026-12-28', time: '14:00', repeat: 'once' }).plan
  const tieCfg = scheduleConfigOf({ schedPlans: [onceRestart, onceShutdown] })
  const tieAt = localTimeOf('2026-12-28', '14:00')
  const tieDecision = scheduleDecision(tieCfg, { nowMs: tieAt + 5000, startedAtMs: tieAt - 60_000, fired: new Set(), missed: [] })
  assert.equal(tieDecision.action, 'shutdown', 'shutdown plan wins exact tie against restart plan')
  assert.equal(tieDecision.planKey, 'plan:o2')
  const tieList = nextScheduleList(tieCfg, { nowMs: tieAt - 60_000, startedAtMs: tieAt - 120_000, fired: new Set() })
  assert.equal(tieList[0].key, 'plan:o2', 'nextScheduleList sorts shutdown before restart on tie')

  const missedList = []
  const firedMissed = new Set()
  const missedDec = scheduleDecision(scheduleConfigOf({ schedPlans: [onceRestart] }), {
    nowMs: tieAt + 200_000, startedAtMs: tieAt - 60_000, fired: firedMissed, missed: missedList,
  })
  assert.equal(missedDec.action, null, 'once plan past 120s window does not catch up')
  assert.equal(firedMissed.has(planFiredKey(onceRestart, '2026-12-28')), true)
  assert.equal(missedList.length, 1)
  assert.equal(missedList[0].reason, 'window-passed')

  // 6) label-only 编辑不递增 revision（保留待执行/推迟）
  const baseSet = { schedPlans: [onceRestart] }
  const p1 = schedulePatch(baseSet, { schedPlans: [{ ...onceRestart, label: '改备注' }] })
  assert.equal(p1.schedRevisions, undefined, 'label-only edit must not bump revision')
  const p2 = schedulePatch(baseSet, { schedPlans: [{ ...onceRestart, time: '14:05' }] })
  assert.ok(p2.schedRevisions && p2.schedRevisions['plan:o1'], 'structural edit bumps revision')

  // 7) 坏条目兼容：旧配置 + 损坏 schedPlans 条目不拖崩健康计划
  const mixed = scheduleConfigOf({
    schedRestartAt: '06:00',
    schedPlans: [
      null,
      { id: 'bad-date', kind: 'restart', date: '2026-02-29', time: '03:00', repeat: 'once' },
      { id: 'good', kind: 'restart', date: '2026-12-28', time: '15:00', repeat: 'once' },
    ],
  })
  assert.equal(mixed.on.restartAt, true, 'legacy daily schedule survives corrupt schedPlans')
  assert.equal(mixed.plans.length, 1, 'corrupt plan entry is skipped safely')
  assert.equal(mixed.plans[0].id, 'good')
  assert.ok(SCHED_MAX_PLANS >= 12)

  // 8) 坏输入严格拒绝
  assert.equal(normalizePlanInput({ kind: 'restart', date: '2026-02-29', time: '03:00', repeat: 'once' }).ok, false)
  assert.equal(normalizePlanInput({ kind: 'restart', date: '2026-12-28', time: '24:00', repeat: 'once' }).ok, false)
  assert.equal(normalizePlanInput({ kind: 'restart', date: '2026-12-28', time: '03:00', repeat: 'custom', every: 0, unit: 'day' }).ok, false)
  assert.equal(normalizePlanInput({ kind: 'restart', date: '2026-12-28', time: '03:00', repeat: 'custom', every: 366, unit: 'day' }).ok, false)
  assert.equal(normalizePlanInput({ kind: 'restart', date: '2026-12-28', time: '03:00', repeat: 'weekly', weekdays: [] }).ok, false)
  assert.equal(normalizePlanInput({ kind: 'restart', date: '2026-12-28', time: '03:00', repeat: 'weekly', weekdays: [7] }).ok, false)
  assert.equal(normalizePlanInput({ kind: 'restart', date: '2026-12-28', time: '03:00', repeat: 'once', label: 'a\nb' }).ok, false)
  assert.equal(normalizePlanInput({ kind: 'restart', date: '2026-12-28', time: '03:00', repeat: 'once', label: 'x'.repeat(41) }).ok, false)
  assert.equal(normalizePlanInput({ id: 'bad id', kind: 'restart', date: '2026-12-28', time: '03:00', repeat: 'once' }).ok, false)
  assert.equal(normalizePlanInput({ kind: 'restart', date: '2020-01-01', time: '03:00', repeat: 'once' }, { checkPastOnce: true, nowMs: tieAt }).ok, false)

  for (const dispose of host.disposers) dispose()
  console.log('PASS ISSUE11-PURE: calendar dates, month-end/leap anchors, repeat rules, tie-break, missed, corrupt compatibility, and validation')
}
{
  // 9) 端到端 HTTP + 定时器 + 仅一次自动停用 + 推迟/取消 + 1 小时 2 次熔断
  const schedStatePath = `${stateDir}\\schedule-state-${profileId}.json`
  files.delete(schedStatePath)
  const h = await requestFixture4a()
  const startMs = h.clockNow()
  const futureDate = new Date(startMs + 2 * 60_000)
  const dateStr = h.module.namespace.__test.localDateOf(futureDate.getTime())
  const timeStr = String(futureDate.getHours()).padStart(2, '0') + ':' + String(futureDate.getMinutes()).padStart(2, '0')
  const save = (obj) => h.prefs('schedPlanSave=' + encodeURIComponent(JSON.stringify(obj)))

  // 校验拒绝
  assert.equal((await h.prefs('schedPlanSave=not-json')).status, 400)
  assert.equal((await save({ kind: 'restart', date: '2026-02-29', time: '03:00', repeat: 'once' })).status, 400)
  assert.equal((await save({ kind: 'restart', date: '2020-01-01', time: '00:00', repeat: 'once' })).status, 400)
  assert.equal((await h.prefs('schedPlanSave=' + encodeURIComponent(JSON.stringify({ kind: 'restart', date: dateStr, time: timeStr, repeat: 'once' })) + '&countdown=5')).status, 400)
  assert.equal((await h.prefs('schedPlanToggle=missing&schedPlanEnabled=1')).status, 404)
  assert.equal((await h.prefs('schedPlanDelete=missing')).status, 404)

  // 保存 1 条强制「仅一次」重启计划
  await h.prefs('schedForce=1')
  const created = await save({ id: 'once-force', kind: 'restart', date: dateStr, time: timeStr, repeat: 'once', label: '发版重启' })
  assert.equal(created.status, 200, JSON.stringify(created.body))
  assert.equal(created.body.plan.id, 'once-force')
  const st0 = await h.status()
  assert.equal(st0.scheduleNext?.key, 'plan:once-force')
  assert.equal(st0.scheduleNext?.label, '发版重启')

  // 到点前推迟 15 分钟 → enabled 保持 true，occurrence 更新
  const occ0 = st0.scheduleNext.occurrence
  const postRes = await h.request('/dsh-desktop-restart/api/schedule', 'POST', `/dsh-desktop-restart/api/schedule?action=postpone&minutes=15&occurrence=${encodeURIComponent(occ0)}`)
  assert.equal(postRes.status, 200)
  const stPost = await h.status()
  assert.equal(stPost.scheduleNext?.source, 'postponed')
  assert.equal(stPost.scheduleNext?.key, 'plan:once-force')
  assert.equal(stPost.schedule.plans.find(p => p.id === 'once-force').enabled, true, 'postponed once plan stays enabled')

  // 推进到推迟时刻后执行一次 → fired + 自动停用 enabled=false
  const waitMs = Math.max(0, Date.parse(stPost.scheduleNext.at) - h.clockNow()) + 1000
  h.jump(waitMs)
  const tickTimer = () => h.intervals.find(t => !t.cancelled && t.ms === 30_000)
  assert.ok(tickTimer(), 'schedule timer is active for calendar plan')
  await tickTimer().fn()
  await settle4a()
  assert.equal(h.spawnCount(), 1, 'forced once plan executes once')
  const stAfter = await h.status()
  assert.equal(stAfter.schedule.plans.find(p => p.id === 'once-force').enabled, false, 'once plan auto-disables after execution')
  // 重新启用过期 once 必须返回 400
  assert.equal((await h.prefs('schedPlanToggle=once-force&schedPlanEnabled=1')).status, 400)
  for (const dispose of h.disposers) dispose()

  // skip 一次性计划 → 自动停用；12 条上限拒绝第 13 条；熔断停用 restart 计划、保留 shutdown 计划
  files.delete(schedStatePath)
  const hs = await requestFixture4a()
  const save2 = (obj) => hs.prefs('schedPlanSave=' + encodeURIComponent(JSON.stringify(obj)))
  const future2 = new Date(hs.clockNow() + 10 * 60_000)
  const d2 = hs.module.namespace.__test.localDateOf(future2.getTime())
  const t2 = String(future2.getHours()).padStart(2, '0') + ':' + String(future2.getMinutes()).padStart(2, '0')
  assert.equal((await save2({ id: 'once-skip', kind: 'shutdown', date: d2, time: t2, repeat: 'once' })).status, 200)
  const stSkip = await hs.status()
  const occSkip = stSkip.scheduleNext.occurrence
  assert.equal((await hs.request('/dsh-desktop-restart/api/schedule', 'POST', `/dsh-desktop-restart/api/schedule?action=skip&occurrence=${encodeURIComponent(occSkip)}`)).status, 200)
  assert.equal((await hs.status()).schedule.plans.find(p => p.id === 'once-skip').enabled, false, 'skipped once plan auto-disables')

  // 重复计划 skip 保留启用
  assert.equal((await save2({ id: 'rep-skip', kind: 'shutdown', date: d2, time: t2, repeat: 'daily' })).status, 200)
  const stRep = await hs.status()
  assert.equal((await hs.request('/dsh-desktop-restart/api/schedule', 'POST', `/dsh-desktop-restart/api/schedule?action=skip&occurrence=${encodeURIComponent(stRep.scheduleNext.occurrence)}`)).status, 200)
  assert.equal((await hs.status()).schedule.plans.find(p => p.id === 'rep-skip').enabled, true, 'skipped repeating plan stays enabled')

  // 超过 12 条上限被拒绝（当前已有 once-skip + rep-skip = 2 条）
  for (let i = 0; i < 10; i++) {
    assert.equal((await save2({ id: `cap-${i}`, kind: 'shutdown', date: d2, time: t2, repeat: 'daily' })).status, 200)
  }
  assert.equal((await save2({ id: 'cap-overflow', kind: 'shutdown', date: d2, time: t2, repeat: 'daily' })).status, 400, '13th plan is rejected')

  // 删除后再验证 1 小时 2 次熔断：停用 restart 计划，保留 shutdown 计划
  for (let i = 0; i < 10; i++) assert.equal((await hs.prefs(`schedPlanDelete=cap-${i}`)).status, 200)
  assert.equal((await save2({ id: 'b-restart', kind: 'restart', date: d2, time: t2, repeat: 'daily' })).status, 200)
  assert.equal((await save2({ id: 'b-shutdown', kind: 'shutdown', date: d2, time: t2, repeat: 'daily' })).status, 200)
  const nowHit = Date.now()
  const curState = JSON.parse(files.get(schedStatePath))
  files.set(schedStatePath, JSON.stringify({ ...curState, hits: [nowHit - 10_000, nowHit - 5_000] }))
  for (const dispose of hs.disposers) dispose()

  // 重载宿主以读入 hits，再跑一次 tick 验证熔断
  const h2 = await boot({ restartId: null })
  const t2Interval = h2.intervals.find(t => !t.cancelled && t.ms === 30_000)
  assert.ok(t2Interval)
  await t2Interval.fn()
  await settle4a()
  const stBreaker = (await h2.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(stBreaker.schedule.plans.find(p => p.id === 'b-restart').enabled, false, 'breaker disables restart calendar plan')
  assert.equal(stBreaker.schedule.plans.find(p => p.id === 'b-shutdown').enabled, true, 'breaker preserves shutdown calendar plan')
  for (const dispose of h2.disposers) dispose()
  console.log('PASS ISSUE11-E2E: prefs validation, once auto-disable, postpone/skip, 12-plan cap, and breaker semantics')
}

// ── 2026-12-28：旧「每日定时重启 / 每日定时关闭」并进日历计划（issue #11 收尾） ──
{
  const statePath = `${stateDir}\\schedule-state-${profileId}.json`
  const now0 = new Date()
  const today = String(now0.getFullYear()) + '-' + String(now0.getMonth() + 1).padStart(2, '0') + '-' + String(now0.getDate()).padStart(2, '0')

  // 没有旧字段：legacyMigrated 直接为 true，迁移是空操作
  const h0 = await requestFixture4a()
  assert.equal((await h0.status()).schedule.legacyMigrated, true)
  const noop = await h0.prefs('schedMigrateLegacy=1')
  assert.equal(noop.status, 200)
  assert.equal(noop.body.migrated.length, 0)
  for (const dispose of h0.disposers) dispose()

  // 旧的每日定时（重启开、关闭关）+ 今天已经触发过的旧 fired 键；先写文件再启动宿主
  files.set(profileSettingsPath, JSON.stringify({ countdown: 0, schedRestartAt: '04:00', schedRestartAtOn: true, schedShutdownAt: '23:30', schedShutdownAtOn: false }))
  files.set(statePath, JSON.stringify({ schema: 1, fired: [`${today} 04:00`], hits: [], missed: [] }))
  const h = await boot({ restartId: null, fakeHelper: true })
  const before = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(before.schedule.legacyMigrated, false, 'legacy daily values keep the old rows visible before migration')
  assert.equal(before.schedule.restartAt, '04:00')
  assert.equal(before.scheduleNext?.kind, 'restart')

  const res = await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedMigrateLegacy=1')
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.migrated.length, 2)
  const after = (await h.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(after.schedule.legacyMigrated, true, 'legacy rows can be hidden after migration')
  assert.equal(after.schedule.restartAt, '')
  assert.equal(after.schedule.shutdownAt, '')
  assert.equal(after.schedule.on.restartAt, false)
  const rp = after.schedule.plans.find((p) => p.kind === 'restart')
  const sp = after.schedule.plans.find((p) => p.kind === 'shutdown')
  assert.ok(rp && rp.repeat === 'daily' && rp.time === '04:00' && rp.enabled === true, 'enabled daily restart becomes an enabled daily plan')
  assert.ok(sp && sp.repeat === 'daily' && sp.time === '23:30' && sp.enabled === false, 'disabled daily shutdown is kept as a disabled plan')
  const firedAfter = JSON.parse(files.get(statePath)).fired
  assert.ok(firedAfter.includes(h.module.namespace.__test.planFiredKey(rp, today)), 'today fired key carries over to the new plan')
  const again = await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedMigrateLegacy=1')
  assert.equal(again.body.migrated.length, 0, 'second migration is a no-op')
  assert.equal((await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedMigrateLegacy=1&countdown=5')).status, 400, 'mixing other settings is refused')
  assert.equal((await h.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedMigrateLegacy=0')).status, 400, 'only value 1 is accepted')
  for (const dispose of h.disposers) dispose()

  // 有进行中的定时等待时返回 deferred，旧设置原样保留
  files.set(profileSettingsPath, JSON.stringify({ countdown: 0, schedRestartAt: '04:00', schedRestartAtOn: true }))
  const now2 = Date.now()
  files.set(statePath, JSON.stringify({ schema: 1, pendingWait: { key: 'restartAt', kind: 'restart', rule: 'restartAt/04:00/', at: now2, sinceMs: now2, paused: false, source: 'daily' } }))
  const h2 = await boot({ restartId: null, fakeHelper: true })
  const deferred = await h2.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedMigrateLegacy=1')
  assert.equal(deferred.status, 200)
  assert.equal(deferred.body.deferred, true, 'an in-flight legacy wait defers the migration')
  assert.equal(deferred.body.migrated.length, 0)
  const stDeferred = (await h2.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(stDeferred.schedule.restartAt, '04:00', 'deferred migration leaves the legacy rule untouched')
  assert.equal(stDeferred.schedule.plans.length, 0)
  for (const dispose of h2.disposers) dispose()

  // 满 12 条 / 11 条 + 两条旧规则：整批 deferred=true, reason=plan-limit，不发生半迁移且不白写磁盘
  const mkPlan = (i) => ({ id: `full-${i}`, enabled: false, kind: 'shutdown', date: today, time: '22:00', repeat: 'daily', every: 1, unit: 'day' })
  const raw11 = JSON.stringify({
    countdown: 0,
    schedRestartAt: '04:00',
    schedRestartAtOn: true,
    schedShutdownAt: '23:30',
    schedShutdownAtOn: true,
    schedPlans: Array.from({ length: 11 }, (_, i) => mkPlan(i)),
  })
  files.set(profileSettingsPath, raw11)
  files.delete(statePath)
  const hCap = await boot({ restartId: null, fakeHelper: true })
  const capRes = await hCap.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedMigrateLegacy=1')
  assert.equal(capRes.status, 200)
  assert.equal(capRes.body.deferred, true, '11 plans + 2 legacy rules must defer instead of partial migration')
  assert.equal(capRes.body.reason, 'plan-limit')
  assert.equal(files.get(profileSettingsPath), raw11, 'deferred plan-limit migration leaves settings bytes untouched')
  for (const dispose of hCap.disposers) dispose()

  // saveSchedState 写 fired 失败时：返回 500，绝不提前清空旧字段（防止同日重复触发）
  const rawSame = JSON.stringify({ countdown: 0, schedRestartAt: '05:00', schedRestartAtOn: true, schedShutdownAt: '05:00', schedShutdownAtOn: true })
  files.set(profileSettingsPath, rawSame)
  files.set(statePath, JSON.stringify({ schema: 1, fired: [`${today} 05:00`], hits: [], missed: [] }))
  const hFailFired = await boot({ restartId: null, fakeHelper: true })
  failScheduleWrites = true
  try {
    const failRes = await hFailFired.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedMigrateLegacy=1')
    assert.equal(failRes.status, 500, 'failed fired carry-over aborts migration with 500')
    assert.equal(files.get(profileSettingsPath), rawSame, 'legacy fields stay intact when saving fired fails')
  } finally {
    failScheduleWrites = false
  }
  // 恢复可写后：同时间重启与关闭共存且当天已触发 → 两者均继承 fired 键
  const okBoth = await hFailFired.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedMigrateLegacy=1')
  assert.equal(okBoth.status, 200)
  assert.equal(okBoth.body.migrated.length, 2)
  const bothFired = JSON.parse(files.get(statePath)).fired
  const rBoth = okBoth.body.schedule.plans.find((p) => p.kind === 'restart')
  const sBoth = okBoth.body.schedule.plans.find((p) => p.kind === 'shutdown')
  assert.ok(bothFired.includes(hFailFired.module.namespace.__test.planFiredKey(rBoth, today)), 'restart inherits shared fired key')
  assert.ok(bothFired.includes(hFailFired.module.namespace.__test.planFiredKey(sBoth, today)), 'shutdown inherits shared fired key')
  for (const dispose of hFailFired.disposers) dispose()

  // scheduleUnavailable 时必须 defer，不能绕过安全暂停
  files.set(profileSettingsPath, JSON.stringify({ countdown: 0, schedRestartAt: '04:00', schedRestartAtOn: true }))
  files.set(statePath, '{corrupt json')
  const hUnavail = await boot({ restartId: null, fakeHelper: true })
  const unavailRes = await hUnavail.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedMigrateLegacy=1')
  assert.equal(unavailRes.status, 200)
  assert.equal(unavailRes.body.deferred, true)
  assert.equal(unavailRes.body.reason, 'schedule-unavailable')
  assert.equal(JSON.parse(files.get(profileSettingsPath)).schedRestartAt, '04:00')
  for (const dispose of hUnavail.disposers) dispose()

  // readSettings 抛错时必须返回 503，不能伪装成 200 空操作
  files.set(profileSettingsPath, JSON.stringify({ countdown: 0, schedRestartAt: '04:00', schedRestartAtOn: true }))
  files.delete(statePath)
  const hReadErr = await boot({ restartId: null, fakeHelper: true })
  failNextSettingsRead = true
  try {
    const errRes = await hReadErr.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedMigrateLegacy=1')
    assert.equal(errRes.status, 503, 'unreadable settings returns 503 instead of masking as empty migration')
  } finally {
    failNextSettingsRead = false
  }
  for (const dispose of hReadErr.disposers) dispose()

  // 脏旧值（schedRestartAt: 'bad'）与 legacyMigrated 口径一致，且不写盘
  const rawDirty = JSON.stringify({ countdown: 0, schedRestartAt: 'bad', schedRestartAtOn: true })
  files.set(profileSettingsPath, rawDirty)
  files.delete(statePath)
  const hDirty = await boot({ restartId: null, fakeHelper: true })
  assert.equal((await hDirty.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body.schedule.legacyMigrated, true)
  const dirtyRes = await hDirty.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedMigrateLegacy=1')
  assert.equal(dirtyRes.status, 200)
  assert.equal(dirtyRes.body.migrated.length, 0)
  assert.equal(dirtyRes.body.deferred, false)
  assert.equal(files.get(profileSettingsPath), rawDirty, 'dirty legacy value triggers no wasted settings write')
  for (const dispose of hDirty.disposers) dispose()
  console.log('PASS ISSUE11-MIGRATE: legacy daily restart/shutdown become calendar plans, fired keys carry over safely, plan-limit/unavailable/read-error/dirty-value handled')
}

// ── 2026-12-28：一键清理已结束的一次性计划（schedPlansClearEnded=1） ──
{
  const futureYear = new Date().getFullYear() + 1
  const rawMixed = JSON.stringify({
    countdown: 0,
    schedPlans: [
      { id: 'past-off', enabled: false, kind: 'shutdown', date: '2020-01-01', time: '22:00', repeat: 'once', every: 1, unit: 'day' },
      { id: 'future-off', enabled: false, kind: 'restart', date: `${futureYear}-06-01`, time: '04:00', repeat: 'once', every: 1, unit: 'day' },
      { id: 'future-on', enabled: true, kind: 'restart', date: `${futureYear}-06-02`, time: '04:00', repeat: 'once', every: 1, unit: 'day' },
      { id: 'repeat-off', enabled: false, kind: 'shutdown', date: '2020-01-01', time: '23:00', repeat: 'daily', every: 1, unit: 'day' },
    ],
  })
  files.set(profileSettingsPath, rawMixed)
  const hClr = await boot({ restartId: null, fakeHelper: true })
  assert.equal((await hClr.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedPlansClearEnded=0')).status, 400)
  assert.equal((await hClr.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedPlansClearEnded=1&countdown=5')).status, 400)
  const clr1 = await hClr.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedPlansClearEnded=1')
  assert.equal(clr1.status, 200, JSON.stringify(clr1.body))
  assert.equal(clr1.body.removed, 1, 'removes only expired disabled once plan')
  const leftIds = clr1.body.schedule.plans.map((p) => p.id)
  assert.deepEqual(leftIds, ['future-off', 'future-on', 'repeat-off'])
  const bytesAfterFirst = files.get(profileSettingsPath)
  const clr2 = await hClr.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedPlansClearEnded=1')
  assert.equal(clr2.status, 200)
  assert.equal(clr2.body.removed, 0, 'second clear is a no-op')
  assert.equal(files.get(profileSettingsPath), bytesAfterFirst, 'no-op clear does not rewrite settings file')
  for (const dispose of hClr.disposers) dispose()
  console.log('PASS ISSUE11-CLEAR-ENDED: clears only expired disabled once plans, guards params, and skips no-op writes')
}

// ── 2026-12-28：单条计划执行方式覆盖（force）与可配自动重启熔断 ──
{
  const schedStatePath = `${stateDir}\\schedule-state-${profileId}.json`
  files.delete(schedStatePath)
  files.set(profileSettingsPath, JSON.stringify({ countdown: 0, schedForce: true }))
  const hOv = await boot({ restartId: null, fakeHelper: true })
  const futureDate = hOv.module.namespace.__test.localDateOf(Date.now() + 20 * 60_000)
  const ft = new Date(Date.now() + 20 * 60_000)
  const timeStr = String(ft.getHours()).padStart(2, '0') + ':' + String(ft.getMinutes()).padStart(2, '0')
  const savePlan = (obj) => hOv.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedPlanSave=' + encodeURIComponent(JSON.stringify(obj)))
  assert.equal((await savePlan({ id: 'ov-wait', kind: 'restart', date: futureDate, time: timeStr, repeat: 'daily', force: false })).status, 200)
  assert.equal((await savePlan({ id: 'ov-bad', kind: 'restart', date: futureDate, time: timeStr, repeat: 'daily', force: 'yes' })).status, 400)
  const st0 = (await hOv.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.equal(st0.schedule.force, true)
  assert.equal(st0.scheduleNext?.key, 'plan:ov-wait')
  assert.equal(st0.scheduleNext?.force, false, 'plan force=false overrides global schedForce=true')
  // 切换为 1（强制）、auto（跟随全局），并校验参数拒绝
  assert.equal((await hOv.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedPlanForce=ov-wait&schedPlanForceValue=bad')).status, 400)
  assert.equal((await hOv.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedPlanForce=missing&schedPlanForceValue=1')).status, 404)
  assert.equal((await hOv.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedPlanForce=ov-wait&schedPlanForceValue=1')).status, 200)
  assert.equal((await hOv.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body.scheduleNext?.force, true)
  assert.equal((await hOv.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedPlanForce=ov-wait&schedPlanForceValue=auto')).status, 200)
  assert.equal((await hOv.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body.schedule.plans[0].force, undefined)

  // 可配熔断参数校验与关闭熔断不误停用计划
  assert.equal((await hOv.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedBreakerMax=0')).status, 400)
  assert.equal((await hOv.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedBreakerWindowMin=10')).status, 400)
  assert.equal((await hOv.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedBreakerOn=0&schedBreakerMax=3&schedBreakerWindowMin=30')).status, 200)
  const stBrk = (await hOv.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body
  assert.deepEqual(stBrk.schedule.breaker, { enabled: false, max: 3, windowMin: 30 })
  for (const dispose of hOv.disposers) dispose()

  // 关闭熔断时即使 hits >= 3 也不停用 restart 计划；开启后按 max=3 触发
  const nowHit = Date.now()
  files.set(schedStatePath, JSON.stringify({ schema: 1, fired: [], hits: [nowHit - 10_000, nowHit - 5_000, nowHit - 2_000], missed: [] }))
  const hNoBrk = await boot({ restartId: null, fakeHelper: true })
  const tick1 = hNoBrk.intervals.find(t => !t.cancelled && t.ms === 30_000)
  assert.ok(tick1)
  await tick1.fn()
  await settle4a()
  assert.equal((await hNoBrk.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body.schedule.plans[0].enabled, true, 'disabled breaker keeps plan enabled')
  assert.equal((await hNoBrk.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?schedBreakerOn=1')).status, 200)
  await tick1.fn()
  await settle4a()
  assert.equal((await hNoBrk.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')).body.schedule.plans[0].enabled, false, 're-enabled breaker trips at configured max=3')
  for (const dispose of hNoBrk.disposers) dispose()
  console.log('PASS ISSUE11-FORCE-BREAKER: per-plan force override (0/1/auto) and configurable breaker thresholds work safely')
}

// ── 2026-12-28：showToasts 轻提示开关（默认开、非法值/混写/重复参数拒绝、诊断输出） ──
{
  files.delete(profileSettingsPath)
  const hToast = await boot({ restartId: null, fakeHelper: true })
  try {
    const st0 = await hToast.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
    assert.equal(st0.body.showToasts, true, 'showToasts defaults to true')
    assert.equal(st0.body.showToastsStored, false, 'showToastsStored is false before explicit write')
    assert.equal((await hToast.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?showToasts=2')).status, 400)
    assert.equal((await hToast.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?showToasts=0&hideContact=0')).status, 400)
    assert.equal((await hToast.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?showToasts=0&showToasts=1')).status, 400)
    const offRes = await hToast.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?showToasts=0')
    assert.equal(offRes.status, 200)
    assert.equal(offRes.body.showToasts, false)
    assert.equal(offRes.body.showToastsStored, true)
    const stOff = await hToast.request('/dsh-desktop-restart/api/status', 'GET', '/dsh-desktop-restart/api/status')
    assert.equal(stOff.body.showToasts, false)
    const diagOff = await hToast.request('/dsh-desktop-restart/api/diagnostics', 'GET', '/dsh-desktop-restart/api/diagnostics')
    assert.match(String(diagOff.body.text ?? ''), /重启状态轻提示: 关/u, 'diagnostics summary reports showToasts=false')
    const onRes = await hToast.request('/dsh-desktop-restart/api/prefs', 'POST', '/dsh-desktop-restart/api/prefs?showToasts=1')
    assert.equal(onRes.status, 200)
    assert.equal(onRes.body.showToasts, true)
    console.log('PASS SHOW-TOASTS: default true, validation, persistence, and diagnostics output work safely')
  } finally {
    for (const dispose of hToast.disposers) dispose()
  }
}

// ── 2026-12-28：间隔重启被「取消本次」顺延后的恢复（scheduleIntervalDeferred + schedResetInterval=1） ──
{
  files.clear()
  files.set(`${profileDir}\\package.json`, '{}')
  files.set(profileSettingsPath, JSON.stringify({ schedRestartHours: 9, schedHoursOn: true }))
  const far = scheduleStart + 10 * 24 * 3_600_000
  files.set(`${stateDir}\\schedule-state-${profileId}.json`, JSON.stringify({ schema: 1, intervalAfter: { rule: 'hours/9/', at: far } }))
  const hReset = await scheduleFixture(null)
  try {
    const st0 = await hReset.status()
    assert.equal(st0.scheduleIntervalDeferred, new Date(far).toISOString(), 'status exposes the deferred interval time')
    assert.equal(Date.parse(st0.scheduleNext.at), far, 'the next interval restart is the deferred time')
    assert.equal((await hReset.post('prefs', 'schedResetInterval=0')).status, 400, 'reset only accepts 1')
    assert.equal((await hReset.post('prefs', 'schedResetInterval=1&countdown=5')).status, 400, 'reset cannot be mixed with other keys')
    const reset = await hReset.post('prefs', 'schedResetInterval=1')
    assert.equal(reset.status, 200)
    assert.equal(reset.body.cleared, true, 'reset reports that a deferral was cleared')
    const st1 = await hReset.status()
    assert.equal(st1.scheduleIntervalDeferred, null, 'after reset no deferral is reported')
    assert.equal(Date.parse(st1.scheduleNext.at), scheduleStart + 9 * 3_600_000, 'next interval goes back to boot time + N hours')
    const again = await hReset.post('prefs', 'schedResetInterval=1')
    assert.equal(again.status, 200)
    assert.equal(again.body.cleared, false, 'a second reset is a no-op')
    console.log('PASS ISSUE11-INTERVAL-RESET: deferred interval is exposed, reset clears it, and validation/no-op work')
  } finally {
    for (const dispose of hReset.disposers) dispose()
  }
}
