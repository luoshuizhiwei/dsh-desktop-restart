import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, utimesSync, lstatSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename, dirname, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import {createRequire} from 'node:module'
import { MIN_ORPHAN_AGE_MS, sweepOrphanSnapshots } from '../lib/sweep.js'

const root = dirname(fileURLToPath(import.meta.url))
const helperPath = join(root, '..', 'lib', 'helper.cjs')
const helperSource = readFileSync(helperPath, 'utf8')
const targetExe = 'C:\\DSH\\app.exe'

function makeLocalCjsLoader(entryFile, baseRequire, makeGlobals) {
  const cache = new Map()
  const load = (specifier, fromFile = entryFile) => {
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) return baseRequire(specifier)
    const resolved = join(dirname(fromFile), specifier)
    if (cache.has(resolved)) return cache.get(resolved).exports
    const subMod = { exports: {} }
    cache.set(resolved, subMod)
    const subRequire = Object.assign((dep) => load(dep, resolved), { main: baseRequire.main })
    const subSource = readFileSync(resolved, 'utf8')
    vm.runInNewContext(subSource, makeGlobals(subMod, subRequire, resolved), { filename: resolved })
    return subMod.exports
  }
  return load
}

function makeProcess(pid, parentPid, path, createdAt, commandLine = 'app.exe') {
  return { pid, parentPid, path, createdAt: new Date(createdAt).toISOString(), commandLine }
}

function runHelperScenario({ foreignPath = targetExe, foreignListener = true, startNewHost = false, hostOnlyReady = false, handoffPort = 18000, failOperationWrite = false, failLaunchWrite = false, failIdentityWrite = false, incompleteCim = false, legacyHandoff = false, notifications = false, authCookieFailure = false, acknowledgeRecovery = true, keepOldHost = false, disappearBeforeKill = false, opReadError = null, missingOp = false, finalWriteFailure = false, withLock = false, throwCore = false, badHandoff = false, privateExe = false, newHostListener = true, newHostListenerPid = 301, extraNewHostListeners = null, readyHostPort = undefined, listenerOrderReversed = false, delayedHostPortBackfill = undefined, portRelistenTimeoutMs = 3, incompleteNewHostRow = false, windowHandle = null, windowForeground = false, relaunchGoneAfterVerify = false, relaunchLogPath = '', relaunchSpawnThrows = false, relaunchAttempts = 1, captureChildOutput = false, taskkillFails = false, reuseMainAtKill = false, killReadIncomplete = false, killTableEmpty = false, receiptDuringProbe = false, probeClockAdvanceMs = 0, probeKillErrors = null, systemProxy = null, stopOnly = false, redactHandoff = false, onOpRead = null, onAckRead = null, onCimCall = null, onNetstat = null, useAckFile = false, ackProtocolOverride = undefined, seedOpRaw = undefined, windowProbeThrows = false } = {}) {
  let clock = Date.now()
  const main = makeProcess(100, 1, targetExe, clock - 20_000, '"C:\\DSH\\app.exe" --user-data-dir=C:\\profile-A')
  const host = makeProcess(101, 100, targetExe, clock - 15_000, '"C:\\DSH\\app.exe" --expose-internals')
  const helper = makeProcess(102, 101, targetExe, clock - 10_000, '"C:\\DSH\\app.exe" helper.cjs handoff.json')
  const oldHostChild = makeProcess(103, 101, targetExe, clock - 8_000, '"C:\\DSH\\app.exe" --type=utility')
  const foreignMain = makeProcess(200, 1, foreignPath, clock - 60_000, '"C:\\DSH\\app.exe" --user-data-dir=C:\\profile-B')
  const foreignHost = makeProcess(201, 200, foreignPath, clock - 55_000, '"C:\\DSH\\app.exe" --expose-internals')
  const processes = new Map([main, host, helper, oldHostChild, foreignMain, foreignHost].map((entry) => [entry.pid, entry]))
  const killed = []
const taskkillCalls = []
  const noticesSent = []
  const notes = []
  const launchEnvs = []
  const launchCalls = []
  const openCalls = []
  const closeCalls = []
  let targetSpawnCalls = 0
  const killCalls300 = { count: 0 }
  let cimReads=0
  let netstatCalls=0
  const operationFiles = new Map()
  const opPath = 'C:\\virtual\\desktop-restart\\op-restart-test-123.json'
  const ackPath = 'C:\\virtual\\desktop-restart\\ack-restart-test-123.json'
  operationFiles.set(opPath, JSON.stringify({ id: 'restart-test-123', schema: 1, phase: 'scheduled', result: 'pending', pid: null, hostPid: 101, startedAt: new Date(clock).toISOString(), stages: {} }))
  if (seedOpRaw !== undefined) operationFiles.set(opPath, seedOpRaw)
  const originalOp = operationFiles.get(opPath)
  if (missingOp) operationFiles.delete(opPath)
  if (opReadError === 'json') operationFiles.set(opPath, '{broken json')
  const lockPath='C:\\virtual\\restart.lock'
  if (withLock) operationFiles.set(lockPath,JSON.stringify({pid:101,token:'restart-test-123',at:new Date(clock).toISOString()}))
  const listeners = new Map()
  if (foreignListener) listeners.set(18000, 201)
  if (!listenerOrderReversed && Array.isArray(extraNewHostListeners)) for (const p of extraNewHostListeners) listeners.set(p, 301)
  if (startNewHost) listeners.set(19001, newHostListenerPid)
  if (listenerOrderReversed && Array.isArray(extraNewHostListeners)) for (const p of extraNewHostListeners) listeners.set(p, 301)
  const fakeDate = class extends Date {
    constructor(value) { super(value === undefined ? clock : value) }
    static now() { return clock }
  }
  const childProcess = {
    // 2026-11-30：窗口等待改用 execFile（异步，不阻塞就绪等待）。桩里同步回调，
    // 由调用方的 microtask 继续；elapsedMs 固定 120ms 便于断言。
    execFile(command, args, options, callback) {
      if (command === 'powershell.exe' || command === 'pwsh.exe') {
        const decoded = Buffer.from(String(args[args.indexOf('-EncodedCommand') + 1] ?? ''), 'base64').toString('utf16le')
        if (decoded.includes('MainWindowHandle') && decoded.includes('Stopwatch')) {
          if (windowProbeThrows) {
            callback(Object.assign(new Error('fixture window probe failure'), { code: 'EIO' }))
            return { kill() {} }
          }
          const handle = windowHandle === null ? 0 : windowHandle
          callback(null, JSON.stringify({ elapsedMs: windowHandle === null ? 20000 : 120, handle }))
          return { kill() {} }
        }
      }
      callback(Object.assign(new Error('fixture: unexpected execFile'), { code: 'ENOENT' }))
      return { kill() {} }
    },
    execFileSync(command, args) {
      // 2026-11-24：代理策略要读系统代理开关。默认（systemProxy === null）模拟
      // 「读不出来」——生产上会原样保留环境变量，与既有用例的期望一致。
      if (command === 'reg') {
        if (systemProxy === null) throw new Error('fixture: registry unreadable')
        const value = args[args.indexOf('/v') + 1]
        if (value === 'ProxyEnable') return '    ProxyEnable    REG_DWORD    0x' + (systemProxy.enabled ? '1' : '0')
        if (value === 'ProxyServer') return '    ProxyServer    REG_SZ    ' + String(systemProxy.server ?? '')
        throw new Error('fixture: unknown registry value')
      }
      if (command === 'netstat') {
        netstatCalls += 1
        if (onNetstat) {
          const custom = onNetstat({ netstatCalls, listeners, clock, processes })
          if (custom !== undefined) return custom
        }
        const rows = [...listeners].map(([port, pid]) => ` TCP 127.0.0.1:${port} 0.0.0.0:0 LISTENING ${pid}`)
        return rows.length === 0 ? 'Active Connections' : rows.join('\n')
      }
      if (command === 'taskkill') {
        const pid = Number(args[args.indexOf('/PID') + 1])
        // 2026-11-15 A2：独立命令调用记录——先记录再谈成败，killed 只在真成功后记。
        taskkillCalls.push(pid)
        // 2026-11-14 P2：taskkill 失败注入——核验通过但执行失败，沿原 stop-failed 语义。
        if (taskkillFails) throw Object.assign(new Error('fixture taskkill denied'), { code: 'EACCES' })
        killed.push(pid)
        processes.delete(pid)
        if (authCookieFailure && !keepOldHost && pid === 100) { processes.delete(101); processes.delete(103) }
        for (const [port, owner] of listeners) if (owner === pid) listeners.delete(port)
        return ''
      }
      // 2026-11-07 窗口探测：helper 的 unknown 收尾会发一条带 MainWindowHandle 的
      // 编码命令。默认（windowHandle === null）不拦截、让它落进 CIM 分支返回进程表
      // —— 解析不出 handle，等价「问不出来」；显式传 windowHandle 才回窗口结果。
      // 不递增 cimReads：这个调用不属于 CIM 身份查询，不能扰动 disappearBeforeKill
      // 一类按第 N 次 CIM 读取触发的时序。
      // 2026-11-30：窗口句柄轮询（只读）也是 powershell，但它**不是** CIM 进程表查询 ——
      // 不能计入 cimReads，否则「回执未齐前不轮询 CIM」那条性能断言会被它带偏。
      if ((command === 'powershell.exe' || command === 'pwsh.exe')
        && String(args[args.indexOf('-EncodedCommand') + 1] ?? '') !== '') {
        const decoded = Buffer.from(String(args[args.indexOf('-EncodedCommand') + 1] ?? ''), 'base64').toString('utf16le')
        const isWindowProbe = decoded.includes('MainWindowHandle')
        const isForegroundProbe = decoded.includes('DshRestartForeground')
        // 只有「只读句柄探测」在没设 windowHandle 时回 0；**抬窗口**那条
        // （DshRestartForeground）必须维持原行为（落进 CIM → 解析不出 → 问不出来），
        // 否则「问不出来时不写窗口字段」那条老断言会被推翻。
        if (isWindowProbe && !isForegroundProbe && windowHandle === null) {
          return '{"handle":0}'
        }
        if (isWindowProbe && windowHandle !== null && !isForegroundProbe) {
          return JSON.stringify({ handle: windowHandle })
        }
      }
      if (windowHandle !== null && (command === 'powershell.exe' || command === 'pwsh.exe')) {
        const encoded = String(args[args.indexOf('-EncodedCommand') + 1] ?? '')
        if (Buffer.from(encoded, 'base64').toString('utf16le').includes('MainWindowHandle')) {
          // 2026-11-15 R06 复核回归：探测是同步 PowerShell 调用、耗时以秒计——把时钟
          // 推进 probeClockAdvanceMs 模拟；receiptDuringProbe 让有效双回执恰好在探测期间落盘。
          if (probeClockAdvanceMs > 0) clock += probeClockAdvanceMs
          if (receiptDuringProbe && operationFiles.has(opPath)) {
            const previous = JSON.parse(operationFiles.get(opPath))
            operationFiles.set(opPath, JSON.stringify({ ...previous, profileId: 'engine-fixture', readyHostPid: 301, hostReadyAt: new Date(clock - probeClockAdvanceMs - 2000).toISOString(), clientReadyAt: new Date(clock - 500).toISOString() }))
          }
          return JSON.stringify({ handle: windowHandle, foreground: windowForeground })
        }
      }
      if (command === 'powershell.exe' || command === 'pwsh.exe') {
        cimReads++
        // 2026-11-14 P2：第 2 次 CIM 读取即杀前最终核验（第 1 次是 verify 快照），
        // 在此注入退出；旧中间查询已合并，编号不再是 3。
        if(disappearBeforeKill && cimReads===2) processes.delete(100)
        const rows = [...processes.values()].filter((entry) => win32.basename(entry.path).toLowerCase() === 'app.exe')
        const result = rows.map((entry) => ({
          ProcessId: entry.pid,
          ParentProcessId: entry.parentPid,
          ExecutablePath: entry.path,
          CommandLine: entry.commandLine,
          CreatedAt: entry.createdAt,
        }))
        if (incompleteCim) delete result.find((entry) => entry.ProcessId === 102).CreatedAt
        // 2026-11-03（回执晚到）：只让**新宿主**那一行不完整。整表按
        // rows.every(processIdentityComplete) 作废 → 就绪轮询里永远建不出进程树，
        // 于是「回执已落盘却读不到」被误报成结果未知 —— 正是真机第二次的形态。
        // 动手前的 verify/stop 阶段新宿主还不存在，所以不影响前置流程。
        if (incompleteNewHostRow) delete result.find((entry) => entry.ProcessId === 301)?.CreatedAt
        // 2026-11-14 P2：杀前核验负例注入（第 2 次读取起生效，verify 读取不受影响）。
        if (reuseMainAtKill && cimReads >= 2) { const reused = result.find((entry) => entry.ProcessId === 100); if (reused) reused.CreatedAt = new Date(clock + 5000).toISOString() }
        if (killReadIncomplete && cimReads >= 2) { const row = result.find((entry) => entry.ProcessId === 100); if (row) delete row.CreatedAt }
        if (killTableEmpty && cimReads >= 2) return '[]'
        if (onCimCall) {
          const custom = onCimCall({ cimReads, result, processes, clock, command })
          if (custom !== undefined) return custom
        }
        return JSON.stringify(result)
      }
      throw new Error(`Unexpected process command in fake: ${command}`)
    },
    spawn(command, args, options) {
      launchCalls.push({ command, args, options })
      if (command === targetExe) {
        targetSpawnCalls += 1
        // 2026-11-08 事故回归：第一次拉起同步抛 EBADF（真机形态：stdio 句柄先关再传）。
        if (relaunchSpawnThrows && targetSpawnCalls === 1) { throw Object.assign(new Error('bad file descriptor'), { code: 'EBADF' }) }
        launchEnvs.push(options.env)
        const launchedAt = clock
        processes.set(300, makeProcess(300, 1, targetExe, launchedAt, '"C:\\DSH\\app.exe" --user-data-dir=C:\\profile-A'))
        if (startNewHost) {
          processes.set(301, makeProcess(301, 300, targetExe, launchedAt, '"C:\\DSH\\app.exe" --expose-internals'))
          const writeTarget = useAckFile ? ackPath : opPath
          const readBase = () => {
            if (!useAckFile) return JSON.parse(operationFiles.get(opPath))
            return operationFiles.has(ackPath) ? JSON.parse(operationFiles.get(ackPath)) : { schema: 1, id: 'restart-test-123', profileId: 'engine-fixture' }
          }
          if(acknowledgeRecovery) {
            operationFiles.set(writeTarget,JSON.stringify({...readBase(),profileId:'engine-fixture',readyHostPid:301,...(readyHostPort !== undefined ? {readyHostPort} : {}),hostReadyAt:new Date(launchedAt).toISOString(),clientReadyAt:new Date(launchedAt).toISOString()}))
            if (!newHostListener) listeners.delete(19001)
          } else if (hostOnlyReady) {
            operationFiles.set(writeTarget,JSON.stringify({...readBase(),profileId:'engine-fixture',readyHostPid:301,hostReadyAt:new Date(launchedAt).toISOString()}))
            if (!newHostListener) listeners.delete(19001)
          }
        }
        return { pid: 300, on() { return this }, unref() {} }
      }
      if (command === 'powershell.exe') noticesSent.push(args)
      return { pid: 900, on() { return this }, unref() {} }
    },
  }
  const fakeProcess = {
    pid: 102,
    platform: 'win32',
    ppid: 101,
    argv: [],
    // 2026-11-24：带上代理残留 —— 真机形态是「关掉代理软件后，旧宿主环境里
    // HTTP_PROXY 仍指向已失效的端口」。没有这个变量，代理清理逻辑就无事可做。
    env: { ELECTRON_RUN_AS_NODE: '1', DSH_DESKTOP_RESTART_ID: 'old', HTTP_PROXY: 'http://127.0.0.1:7890', HTTPS_PROXY: 'http://127.0.0.1:7890', ...(privateExe ? {DSH_DESKTOP_RESTART_EXE:targetExe} : {}) },
    kill(pid) {
      // 2026-11-15 A2：按 PID 注入探活错误码（EPERM/EACCES = 权限拒绝，非 ESRCH）。
      if (probeKillErrors !== null && probeKillErrors[Number(pid)] !== undefined) { const error = new Error('probe denied'); error.code = probeKillErrors[Number(pid)]; throw error }
      // relaunchGoneAfterVerify：第 1 次 kill(300,0) 对应拉起确认（verifyMs 后仍活着），
      // 第 2 次对应 unknown 收尾的下落核查 —— 让它在收尾时报告新实例已退出。
      if (Number(pid) === 300 && relaunchGoneAfterVerify) {
        killCalls300.count += 1
        if (killCalls300.count >= 2) { const error = new Error('gone'); error.code = 'ESRCH'; throw error }
      }
      if (!processes.has(pid)) { const error = new Error('gone'); error.code = 'ESRCH'; throw error }
    },
  }
  const fakeNet = {
    connect({ port }) {
      const handlers = new Map()
      const socket = {
        on(event, callback) {
          handlers.set(event, callback)
          if (event === 'connect' && listeners.has(port)) queueMicrotask(callback)
          if (event === 'error' && !listeners.has(port)) queueMicrotask(callback)
          return socket
        },
        setTimeout() { return socket },
        destroy() {},
      }
      return socket
    },
  }
  const fakeRequire = (specifier) => {
    if (specifier === 'node:worker_threads') return {Worker:class extends EventEmitter {
      constructor(_file,{workerData}) {super();if(authCookieFailure==='timeout'||authCookieFailure==='terminate-fails')return;queueMicrotask(async()=>{
        const result=await module.exports.checkAuthCookies(workerData.authCookieCheck,line=>this.emit('message',{note:line}))
        this.emit('message',{result});this.emit('exit',0)
      })}
      async terminate(){notes.push('fixture Cookie worker terminated');if(authCookieFailure==='terminate-fails')throw Object.assign(new Error('cannot terminate'),{code:'EPERM'});this.emit('exit',1)}
    }}
    if (specifier === 'node:child_process') return childProcess
    if (specifier === 'node:fs') return {
      readFileSync(file) {
        if (onOpRead && String(file) === opPath) onOpRead({ operationFiles, opPath })
        if (onAckRead && String(file) === ackPath) onAckRead({ operationFiles, ackPath, clock, netstatCalls, cimReads, listeners })
        if (delayedHostPortBackfill !== undefined && String(file) === ackPath && operationFiles.has(ackPath)) {
          delayedHostPortBackfill.reads = (delayedHostPortBackfill.reads ?? 0) + 1
          if (delayedHostPortBackfill.reads >= delayedHostPortBackfill.onRead) {
            const cur = JSON.parse(operationFiles.get(ackPath))
            operationFiles.set(ackPath, JSON.stringify({ ...cur, readyHostPort: delayedHostPortBackfill.port }))
          }
        }
        if (String(file)===opPath && opReadError === 'EACCES') { const e=new Error('locked fixture');e.code='EACCES';throw e }
        if (!operationFiles.has(String(file))) { const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error }
        return operationFiles.get(String(file))
      },
      mkdirSync() {},
      unlinkSync(file){operationFiles.delete(String(file))},
      statSync(file) {if(operationFiles.has(String(file))) return {mtimeMs:0,ctimeMs:0,size:Buffer.byteLength(operationFiles.get(String(file)))};if(String(file)===win32.dirname(opPath)) return {mtimeMs:operationFiles.size,ctimeMs:operationFiles.size,size:0};const e=new Error('missing');e.code='ENOENT';throw e},
      existsSync: file => operationFiles.has(String(file)),
      readdirSync: dir => [...operationFiles.keys()].filter(file=>win32.dirname(file)===dir).map(file=>win32.basename(file)),
      writeFileSync(file, text, options) {
        if (options?.flag === 'wx' && operationFiles.has(String(file))) {const e=new Error('exists');e.code='EEXIST';throw e}
        if (finalWriteFailure && String(file).startsWith(opPath) && (String(text).includes('"result":"ok"') || String(text).includes('"stages":{"verify"'))) throw new Error('fixture final/timing disk full')
        if (failLaunchWrite && String(file).startsWith(opPath) && (String(text).includes('"phase":"port-wait"') || String(text).includes('"phase":"launch"'))) throw new Error('fixture launch bookkeeping disk full')
        if ((failOperationWrite && String(file).startsWith(opPath)) || (failIdentityWrite && String(text).includes('"helperIdentity"'))) throw new Error('simulated operation record write failure')
        operationFiles.set(String(file), String(text))
      },
      renameSync(from, to) { operationFiles.set(String(to), operationFiles.get(String(from))); operationFiles.delete(String(from)) },
      openSync(file, flags) { openCalls.push({ file: String(file), flags: String(flags) }); return 77 },
      closeSync(file) { closeCalls.push(String(file)) },
    }
    if (specifier === 'node:sqlite' && authCookieFailure) return {
      DatabaseSync:class {
        constructor(){if(authCookieFailure!=='delete'){const e=new Error('isolated fake Cookie DB locked');e.code='SQLITE_BUSY';throw e}}
        prepare(sql){return sql.startsWith('SELECT')?{get:()=>({count:60,bytes:13560,authCount:60})}:{run(){const e=new Error('isolated fixture DELETE denied');e.code='SQLITE_IOERR';throw e}}}
        exec(sql){notes.push('fixture SQLite '+sql)}
        close(){}
      },
      backup:async()=>{notes.push('fixture consistent backup completed')},
    }
    if (specifier === 'node:net') return fakeNet
    if (specifier === 'node:path') return win32
    throw new Error(`Unexpected module in fake: ${specifier}`)
  }
  const module = { exports: {} }
  fakeRequire.main = {}
  const makeSandboxGlobals = (mod, req, filename) => ({
    require: req,
    __filename: filename,
    module: mod,
    exports: mod.exports,
    process: fakeProcess,
    Buffer,
    URL,
    Date: fakeDate,
    Promise,
    setTimeout(callback, ms) { if(ms===8000){if(authCookieFailure==='timeout'||authCookieFailure==='terminate-fails')queueMicrotask(callback);return {unref(){}}}; clock += ms; callback(); return { unref() {} } },
    clearTimeout() {},
    queueMicrotask,
  })
  const sandboxRequire = Object.assign(makeLocalCjsLoader(helperPath, fakeRequire, makeSandboxGlobals), { main: fakeRequire.main })
  vm.runInNewContext(helperSource, makeSandboxGlobals(module, sandboxRequire, helperPath), { filename: helperPath })
  const helperApi = module.exports
  const handoff = {
    mainPid: 100,
    hostPid: 101,
    exe: targetExe,
    restartId: 'restart-test-123',
    port: handoffPort,
    opPath,
    ...(useAckFile ? { ackPath, ackProtocol: ackProtocolOverride ?? 2 } : {}),
    delayMs: 1,
    relaunchAttempts,
    relaunchVerifyMs: 1,
    mainExitTimeoutMs: 2,
    portFreeTimeoutMs: 2,
    portRelistenTimeoutMs,
    alertOnFailure: notifications,
    profileId: 'engine-fixture',
    // 2026-11-27：定时关闭只结束进程、不拉起。
    stopOnly,
  }
  if (authCookieFailure) {
    operationFiles.set('C:\\profile-A\\Network\\Cookies','fixture')
    handoff.authCookie={databasePath:'C:\\virtual\\Cookies',statePath:'C:\\virtual\\health.json',backupDir:'C:\\virtual\\backups',clean:true}
  }
  // 旧宿主（0.4.4）的交接里没有 opPath —— 真机 2026-10-22 因此死锁过。
  if (legacyHandoff) delete handoff.opPath
  if (withLock) handoff.restartLock={path:lockPath,token:'restart-test-123'}
  if (privateExe) {handoff.exe=win32.basename(targetExe);handoff.exeFromEnv=true}
  if (relaunchLogPath !== '') handoff.logPath = relaunchLogPath
if (captureChildOutput) handoff.captureChildOutput = true
  if (badHandoff) handoff.mainPid=0
  if (throwCore) handoff.mainPid={valueOf(){throw new Error('fixture unexpected core failure')}}
  // 2026-11-29 通读自查：交接描述脱敏回归。默认不给 handoffPath（= 老形态，脱敏函数直接返回），
  // 显式传 redactHandoff 才把一份含私有路径的交接文件放进 fake fs，跑完后由返回值暴露它的终态。
  const handoffPath = 'C:\\virtual\\desktop-restart\\handoff-fixture.json'
  if (redactHandoff) {
    handoff.handoffPath = handoffPath
    handoff.logPath = 'C:\\virtual\\desktop-restart\\restart-fixture.log'
    handoff.restartLock = handoff.restartLock ?? { path: lockPath, token: 'restart-test-123' }
    handoff.authCookie = handoff.authCookie ?? { databasePath: 'C:\\Users\\someone\\AppData\\Roaming\\@deepseek-ai\\dsh-desktop\\Network\\Cookies', statePath: 'C:\\virtual\\health.json', backupDir: 'C:\\virtual\\backups', backup: true }
    operationFiles.set(lockPath, JSON.stringify({ pid: 101, token: 'restart-test-123', at: new Date(clock).toISOString() }))
    operationFiles.set(handoffPath, JSON.stringify(handoff))
  }
  let coreError=null
  return helperApi.performRestart(handoff, (line) => notes.push(line)).catch(error=>{if(!throwCore)throw error;coreError=error.message}).then(async () => {
    // 窗口监视是 fire-and-forget，读 op 前先让它那几个 microtask 落地。
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
    return ({ coreError, noticesSent, noticeRecords:[...operationFiles.entries()].filter(([file])=>win32.basename(file).startsWith('notice-') && file.endsWith('.json')).map(([,value])=>JSON.parse(value)), originalOp, rawOp:operationFiles.get(opPath), lockPresent:operationFiles.has(lockPath), cookieHealth:authCookieFailure?JSON.parse(operationFiles.get('C:\\virtual\\health.json')):null, killed, taskkillCalls, notes, launchEnvs, launchCalls, openCalls, closeCalls, processes: [...processes.keys()], listeners: [...listeners], operation: legacyHandoff ? null : (() => { try { return JSON.parse(operationFiles.get(opPath)) } catch { return null } })(), cimReads, netstatCalls, cimReadResult: helperApi.queryApplicationProcesses('app.exe'), helperApi, handoffFile: operationFiles.get(handoffPath) ?? null })
  })
}

// Same image and same executable, different profile: only the old host tree is eligible.
const sameExeOtherProfile = await runHelperScenario({ foreignPath: targetExe, foreignListener: true })
assert(sameExeOtherProfile.killed.includes(100), 'the verified old main is stopped')
assert(sameExeOtherProfile.killed.includes(103), 'a verified descendant of the old host may be stopped')
assert(!sameExeOtherProfile.killed.includes(200) && !sameExeOtherProfile.killed.includes(201), 'another profile tree is preserved')
assert(sameExeOtherProfile.notes.some((line) => line.includes('ownership by this instance could not be proved')), 'foreign listener aborts restart')
assert.equal(sameExeOtherProfile.operation.helperVerified, true, 'helper persists its verified process identity')
assert.equal(sameExeOtherProfile.operation.helperIdentity.pid, 102)
assert.equal(Object.hasOwn(sameExeOtherProfile.operation.helperIdentity, 'commandLine'), false, 'operation record does not persist full process command line')

// Different install path, same executable name: name matching is never used to expand the kill set.
// 真机 2026-10-22 的教训：旧宿主的交接没有 opPath，新 helper 不得因此拒绝执行。
const legacyHandoff = await runHelperScenario({ legacyHandoff: true })
assert(legacyHandoff.killed.includes(100), 'legacy handoff still stops the verified main (no deadlock)')
assert(legacyHandoff.notes.some((line) => line.includes('legacy handoff')), 'logs that state records are unavailable')
assert(!legacyHandoff.notes.some((line) => line.includes('could not be persisted')), 'a missing opPath is not a write failure')

const otherInstall = await runHelperScenario({ foreignPath: 'D:\\OtherInstall\\app.exe', foreignListener: true })
assert(!otherInstall.killed.includes(200) && !otherInstall.killed.includes(201), 'another install is preserved')

// The main PID alone is not readiness. An unrelated app host listener must time out as unknown.
const foreignListenerOnly = await runHelperScenario({
  foreignPath: targetExe,
  foreignListener: true,
  startNewHost: false,
  handoffPort: null,
})
assert.equal(foreignListenerOnly.launchEnvs.length, 1, 'readiness case reaches new-instance launch')
assert(!foreignListenerOnly.notes.some((line) => line.includes('restart complete')), 'another profile listener is not readiness')
assert.equal(foreignListenerOnly.operation.reason,'ready-unconfirmed','a foreign listener cannot establish host/client readiness')
// 2026-11-14 P7：等待回执的耗时计入 readyWait，不再挂在 launch 名下。
assert.ok(foreignListenerOnly.operation.stages.readyWait >= 500, 'P7: the readiness wait is measured in readyWait')
assert.ok(foreignListenerOnly.operation.stages.launch <= 5, 'P7: launch covers spawn + survival observation only')

// 2026-11-15 R06 复核复位回归：探测期间落盘的有效双回执必须判成功，ready 计时
// 包含探测耗时；无回执的对照仍为 unknown。
const probeReceipt = await runHelperScenario({ foreignListener: false, startNewHost: true, acknowledgeRecovery: false, windowHandle: 4321, receiptDuringProbe: true, probeClockAdvanceMs: 1500 })
assert.equal(probeReceipt.operation.result, 'ok', 'a receipt landing during the window probe is success, not unknown')
assert.equal(probeReceipt.operation.reason, 'ready-without-port')
assert.ok(probeReceipt.notes.some((line) => line.includes('restart complete without a port')), 'the restored recheck keeps the completion note')
assert.ok(probeReceipt.operation.stages.ready >= 1500, 'ready covers the probe duration')
const probeSilent = await runHelperScenario({ foreignListener: false, startNewHost: true, acknowledgeRecovery: false, windowHandle: 4321, probeClockAdvanceMs: 1500 })
assert.equal(probeSilent.operation.result, 'unknown', 'no receipt during the probe still yields unknown')
assert.equal(probeSilent.operation.reason, 'ready-unconfirmed')
assert.ok(probeSilent.operation.stages.ready >= 1500, 'the silent probe is still measured inside ready')

// Both verified transport and matching host/client receipts are required.
// ── 2026-11-24：代理环境变量按「当前系统代理状态」修正，而不是原样继承 ──
// 真机场景：关掉 FlClash 后重启，旧环境里的 HTTP_PROXY 还指向已失效的端口。

// ① 系统代理关着 + 旧环境里有残留 → 必须清掉
const proxyOff = await runHelperScenario({
  foreignPath: targetExe, foreignListener: false, startNewHost: true,
  systemProxy: { enabled: false, server: null },
})
const envOff = proxyOff.launchEnvs[0]
assert.equal(envOff.HTTP_PROXY, undefined, 'proxy off: inherited HTTP_PROXY must be cleared')
assert.equal(envOff.HTTPS_PROXY, undefined, 'proxy off: inherited HTTPS_PROXY must be cleared')
assert.ok(proxyOff.notes.some(l => l.includes('system proxy is off')), 'proxy off: logs what it cleared')

// ② 系统代理开着 → 用系统值覆盖（不看旧环境）
const proxyOn = await runHelperScenario({
  foreignPath: targetExe, foreignListener: false, startNewHost: true,
  systemProxy: { enabled: true, server: '127.0.0.1:9999' },
})
const envOn = proxyOn.launchEnvs[0]
assert.equal(envOn.HTTP_PROXY, 'http://127.0.0.1:9999', 'proxy on: HTTP_PROXY comes from the system setting')
assert.equal(envOn.HTTPS_PROXY, 'http://127.0.0.1:9999', 'proxy on: HTTPS_PROXY comes from the system setting')
assert.ok(proxyOn.notes.some(l => l.includes('system proxy is on')), 'proxy on: logs the source')
assert.ok(!proxyOn.notes.some(l => l.includes('9999')), 'proxy on: the value never reaches the log')

// ③ 读不出系统代理（非 Windows / 策略锁住）→ 原样保留，不擅自删
const proxyUnknown = await runHelperScenario({
  foreignPath: targetExe, foreignListener: false, startNewHost: true,
  systemProxy: null,
})
assert.equal(proxyUnknown.launchEnvs[0].HTTP_PROXY, 'http://127.0.0.1:7890', 'proxy unknown: environment is left untouched')
assert.ok(!proxyUnknown.notes.some(l => l.includes('system proxy')), 'proxy unknown: no claim is made')

console.log('PASS PROXY: off clears inherited values; on follows the system setting; unreadable leaves them alone')

// ── 2026-12-26 issue #10：系统代理按协议解析（不硬拼 http://、支持分协议/SOCKS/macOS/脱敏） ──
{
  const relaunch = createRequire(import.meta.url)('../lib/helper/relaunch.cjs')
  const { parseProxyServer, parseScutilProxy, applyProxyPolicy } = relaunch
  const baseEnv = () => ({
    HTTP_PROXY: 'http://old-http:1111',
    http_proxy: 'http://old-http:1111',
    HTTPS_PROXY: 'http://old-https:2222',
    https_proxy: 'http://old-https:2222',
    ALL_PROXY: 'socks5://old-all:3333',
    all_proxy: 'socks5://old-all:3333',
    Http_Proxy: 'http://mixed-case:4444',
    NO_PROXY: 'localhost,127.0.0.1',
  })

  // ① parseProxyServer + applyProxyPolicy 表驱动覆盖全部典型/边界格式
  const cases = [
    ['bare host:port', '127.0.0.1:7890', { HTTP_PROXY: 'http://127.0.0.1:7890', HTTPS_PROXY: 'http://127.0.0.1:7890', ALL_PROXY: undefined }],
    ['prefixed http://', 'http://127.0.0.1:7890', { HTTP_PROXY: 'http://127.0.0.1:7890', HTTPS_PROXY: 'http://127.0.0.1:7890', ALL_PROXY: undefined }],
    ['prefixed uppercase HTTP://', 'HTTP://127.0.0.1:7890', { HTTP_PROXY: 'HTTP://127.0.0.1:7890', HTTPS_PROXY: 'HTTP://127.0.0.1:7890', ALL_PROXY: undefined }],
    ['prefixed https://', 'https://proxy.example:443', { HTTP_PROXY: 'https://proxy.example:443', HTTPS_PROXY: 'https://proxy.example:443', ALL_PROXY: undefined }],
    ['prefixed socks5://', 'socks5://127.0.0.1:7891', { HTTP_PROXY: undefined, HTTPS_PROXY: undefined, ALL_PROXY: 'socks5://127.0.0.1:7891' }],
    ['prefixed socks4://', 'socks4://127.0.0.1:1080', { HTTP_PROXY: undefined, HTTPS_PROXY: undefined, ALL_PROXY: 'socks4://127.0.0.1:1080' }],
    ['split http+https different ports (https defaults to http://)', 'http=127.0.0.1:8080;https=127.0.0.1:8443', { HTTP_PROXY: 'http://127.0.0.1:8080', HTTPS_PROXY: 'http://127.0.0.1:8443', ALL_PROXY: undefined }],
    ['split http+https explicit https:// preserved', 'http=127.0.0.1:8080;https=https://127.0.0.1:8443', { HTTP_PROXY: 'http://127.0.0.1:8080', HTTPS_PROXY: 'https://127.0.0.1:8443', ALL_PROXY: undefined }],
    ['split nested http=http://', 'http=http://127.0.0.1:8080; https=http://127.0.0.1:8443; ', { HTTP_PROXY: 'http://127.0.0.1:8080', HTTPS_PROXY: 'http://127.0.0.1:8443', ALL_PROXY: undefined }],
    ['bare default + socks', '127.0.0.1:7890;socks=127.0.0.1:7891', { HTTP_PROXY: 'http://127.0.0.1:7890', HTTPS_PROXY: 'http://127.0.0.1:7890', ALL_PROXY: 'socks5://127.0.0.1:7891' }],
    ['http + socks clears HTTPS_PROXY', 'http=127.0.0.1:7890;socks=127.0.0.1:7891', { HTTP_PROXY: 'http://127.0.0.1:7890', HTTPS_PROXY: undefined, ALL_PROXY: 'socks5://127.0.0.1:7891' }],
    ['http-only clears HTTPS_PROXY and ALL_PROXY', 'http=127.0.0.1:8080;;ftp=127.0.0.1:2121', { HTTP_PROXY: 'http://127.0.0.1:8080', HTTPS_PROXY: undefined, ALL_PROXY: undefined }],
    ['socks-only clears HTTP(S)_PROXY', 'socks=127.0.0.1:7891', { HTTP_PROXY: undefined, HTTPS_PROXY: undefined, ALL_PROXY: 'socks5://127.0.0.1:7891' }],
    ['socks4= entry', 'socks4=127.0.0.1:1080', { HTTP_PROXY: undefined, HTTPS_PROXY: undefined, ALL_PROXY: 'socks4://127.0.0.1:1080' }],
    ['ipv6 literal', '[::1]:7890', { HTTP_PROXY: 'http://[::1]:7890', HTTPS_PROXY: 'http://[::1]:7890', ALL_PROXY: undefined }],
    ['credentials preserved and redacted', 'alice:s3cr3t@127.0.0.1:7890', { HTTP_PROXY: 'http://alice:s3cr3t@127.0.0.1:7890', HTTPS_PROXY: 'http://alice:s3cr3t@127.0.0.1:7890', ALL_PROXY: undefined }],
  ]
  for (const [label, raw, expect] of cases) {
    const env = baseEnv()
    const notes = applyProxyPolicy(env, { enabled: true, server: raw })
    assert.equal(env.HTTP_PROXY, expect.HTTP_PROXY, `issue10(${label}): HTTP_PROXY`)
    assert.equal(env.http_proxy, expect.HTTP_PROXY, `issue10(${label}): http_proxy`)
    assert.equal(env.HTTPS_PROXY, expect.HTTPS_PROXY, `issue10(${label}): HTTPS_PROXY`)
    assert.equal(env.https_proxy, expect.HTTPS_PROXY, `issue10(${label}): https_proxy`)
    assert.equal(env.ALL_PROXY, expect.ALL_PROXY, `issue10(${label}): ALL_PROXY`)
    assert.equal(env.all_proxy, expect.ALL_PROXY, `issue10(${label}): all_proxy`)
    assert.equal(env.Http_Proxy, undefined, `issue10(${label}): mixed-case Http_Proxy cleared`)
    assert.equal(env.NO_PROXY, 'localhost,127.0.0.1', `issue10(${label}): NO_PROXY untouched`)
    assert.doesNotMatch(String(env.HTTP_PROXY ?? ''), /^socks/iu, `issue10(${label}): never put socks in HTTP_PROXY`)
    assert.doesNotMatch(String(env.HTTPS_PROXY ?? ''), /^socks/iu, `issue10(${label}): never put socks in HTTPS_PROXY`)
    const log = notes.join('\n')
    assert.ok(!log.includes('7890') && !log.includes('7891') && !log.includes('8080') && !log.includes('8443') && !log.includes('s3cr3t') && !log.includes('alice'), `issue10(${label}): log is redacted`)
  }

  // ② 非法 / 仅 ftp 串：原样保留旧环境、不硬拼垃圾 URL、日志不含原文
  for (const bad of ['http://', 'ftp=127.0.0.1:2121', '127.0.0.1:99999', 'bad host:7890']) {
    const parsed = parseProxyServer(bad)
    assert.equal(parsed.recognized, false, `issue10(bad:${bad}): unrecognized`)
    const env = baseEnv()
    const notes = applyProxyPolicy(env, { enabled: true, server: bad })
    assert.equal(env.HTTP_PROXY, 'http://old-http:1111', `issue10(bad:${bad}): leaves HTTP_PROXY untouched`)
    assert.equal(env.HTTPS_PROXY, 'http://old-https:2222', `issue10(bad:${bad}): leaves HTTPS_PROXY untouched`)
    assert.equal(env.ALL_PROXY, 'socks5://old-all:3333', `issue10(bad:${bad}): leaves ALL_PROXY untouched`)
    assert.ok(!notes.join('\n').includes(bad), `issue10(bad:${bad}): log never leaks raw value`)
  }

  // ③ 关闭分支同样按大小写不敏感清理混写变体
  {
    const env = baseEnv()
    const notes = applyProxyPolicy(env, { enabled: false, server: null })
    assert.equal(env.HTTP_PROXY, undefined)
    assert.equal(env.Http_Proxy, undefined)
    assert.equal(env.ALL_PROXY, undefined)
    assert.equal(env.NO_PROXY, 'localhost,127.0.0.1')
    assert.ok(notes.some(l => l.includes('system proxy is off')), 'issue10(off): logs clearing')
  }

  // ④ macOS scutil --proxy：HTTP+HTTPS 不同端口 / 仅 HTTPS / 仅 SOCKS / 全关 / HTTP+SOCKS 混用
  const macBoth = parseScutilProxy('<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 8080\n  HTTPProxy : 127.0.0.1\n  HTTPSEnable : 1\n  HTTPSPort : 8443\n  HTTPSProxy : 127.0.0.1\n}')
  assert.deepEqual({ http: macBoth.http, https: macBoth.https, socks: macBoth.socks }, { http: 'http://127.0.0.1:8080', https: 'http://127.0.0.1:8443', socks: null })
  const macHttpsOnly = parseScutilProxy('<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 1\n  HTTPSPort : 8443\n  HTTPSProxy : ::1\n}')
  assert.deepEqual({ http: macHttpsOnly.http, https: macHttpsOnly.https, socks: macHttpsOnly.socks }, { http: null, https: 'http://[::1]:8443', socks: null })
  const macSocksOnly = parseScutilProxy('<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 0\n  SOCKSEnable : 1\n  SOCKSPort : 7891\n  SOCKSProxy : 127.0.0.1\n}')
  assert.equal(macSocksOnly.enabled, true)
  const macSocksEnv = baseEnv()
  applyProxyPolicy(macSocksEnv, macSocksOnly)
  assert.equal(macSocksEnv.HTTP_PROXY, undefined)
  assert.equal(macSocksEnv.HTTPS_PROXY, undefined)
  assert.equal(macSocksEnv.ALL_PROXY, 'socks5://127.0.0.1:7891')
  const macMixed = parseScutilProxy('<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 7890\n  HTTPProxy : 127.0.0.1\n  SOCKSEnable : 1\n  SOCKSPort : 7891\n  SOCKSProxy : 127.0.0.1\n}')
  const macMixedEnv = baseEnv()
  applyProxyPolicy(macMixedEnv, macMixed)
  assert.equal(macMixedEnv.HTTP_PROXY, 'http://127.0.0.1:7890')
  assert.equal(macMixedEnv.HTTPS_PROXY, undefined)
  assert.equal(macMixedEnv.ALL_PROXY, 'socks5://127.0.0.1:7891')
  const macOff = parseScutilProxy('<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 0\n  SOCKSEnable : 0\n}')
  assert.equal(macOff.enabled, false)

  console.log('PASS ISSUE10 PROXY: per-protocol parsing, https->http default, SOCKS->ALL_PROXY, redaction, mixed-case cleanup, and macOS scutil')
}

// ── 2026-11-27：定时关闭（stopOnly）—— 关键安全性：绝不能顺手拉起新实例 ──
{
  const shutdownRun = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true, stopOnly: true,
  })
  assert.equal(shutdownRun.launchCalls.length, 0, 'scheduled shutdown must not spawn a replacement instance')
  assert.ok(shutdownRun.killed.includes(100), 'the verified main process is still stopped')
  const record = shutdownRun.operation
  assert.equal(record.result, 'ok', 'a completed shutdown is recorded as ok, not failed')
  assert.equal(record.reason, 'stopped-by-schedule', 'the reason code distinguishes shutdown from restart')
  assert.equal(record.readyPort, null, 'no port is claimed for a process that was never started')
  console.log('PASS SHUTDOWN: stopOnly stops the app without ever spawning a replacement')
}

// ── 2026-11-29 通读自查：交接描述读完即脱敏 ──
// 交接文件带着 Cookie 库路径、状态目录、锁路径（含用户名），却要在磁盘上躺满 STATE_KEEP 组（20 份）。
// helper 只在启动时读它一次，之后全靠局部变量 —— 读完就该把文件改写成只含 pid/端口/时刻的回执。
{
  const redacted = await runHelperScenario({ foreignPath: targetExe, foreignListener: false, startNewHost: true, redactHandoff: true })
  assert.equal(redacted.operation.result, 'ok', 'redaction must not change the restart outcome')
  assert.ok(redacted.notes.some((line) => line.includes('handoff description redacted in place')), 'the helper says it redacted the handoff')
  const file = JSON.parse(redacted.handoffFile)
  assert.equal(file.redacted, true, 'the handoff file is marked as redacted')
  assert.equal(file.mainPid, 100); assert.equal(file.hostPid, 101); assert.equal(file.port, 18000)
  assert.equal(file.restartId, 'restart-test-123', 'the nonce stays — it is what ties the receipt to this run')
  assert.equal(file.exe, 'app.exe', 'only the executable name survives, never the full path')
  for (const key of ['authCookie', 'logPath', 'opPath', 'restartLock', 'handoffPath']) {
    assert.equal(Object.hasOwn(file, key), false, `the redacted handoff must not carry ${key}`)
  }
  assert.doesNotMatch(redacted.handoffFile, /someone|Users|virtual|Cookies/u, 'no private path survives in the handoff file')
  // 不传 redactHandoff（老形态、没有 handoffPath）→ 什么都不做，不能因为脱敏去动一个不存在的文件。
  const untouched = await runHelperScenario({ foreignPath: targetExe, foreignListener: false, startNewHost: true })
  assert.equal(untouched.handoffFile, null, 'a handoff without handoffPath is left alone')
  assert.ok(!untouched.notes.some((line) => line.includes('handoff description redacted')), 'no handoff-redaction claim when there was no handoff file')
  console.log('PASS HANDOFF REDACTION: the helper rewrites its consumed handoff into a path-free receipt; legacy handoffs are untouched')
}

// 2026-11-30：用户要的「重启时间」= 窗口关闭 → 窗口重新出现。helper 在杀主进程时打点，
// 拉起后每 300ms 探一次窗口句柄（只读，不抬窗口），第一次非零即「窗口出现」。
{
  const withWindow = await runHelperScenario({ foreignPath: targetExe, foreignListener: false, startNewHost: true, windowHandle: 4321 })
  assert.equal(typeof withWindow.operation.windowMs, 'number', 'the op records the window-close→window-shown span')
  assert.ok(withWindow.operation.windowMs >= 0, 'the span is non-negative')
  assert.equal(typeof withWindow.operation.windowAt, 'string', 'it also records when the window appeared, for diagnosis')
  assert.ok(withWindow.notes.some((line) => line.includes('window shown after')), 'the log states the span')
  assert.notEqual(withWindow.operation.result, 'unknown', 'probing the window must not disturb the restart conclusion')

  // 探不到窗口（句柄恒为 0 / 查询失败）→ 不写 windowMs，绝不编一个数。
  const noWindow = await runHelperScenario({ foreignPath: targetExe, foreignListener: false, startNewHost: true })
  // 2026-11-30：探不到时明确写 null + windowProbe:'timeout'，表示「这次没量到」，
  // 而不是「量到 0 秒」；界面看到一个数字都不显示。
  assert.equal(noWindow.operation.windowMs, null, 'no window handle means no duration — not a guess')
  assert.equal(noWindow.operation.windowProbe, 'timeout', 'the record says the probe timed out instead of staying silent')
  assert.ok(!noWindow.notes.some((line) => line.includes('window shown after')), 'no claim without evidence')
  console.log('PASS WINDOW SPAN: the helper times close→shown, and stays silent when it cannot see the window')
}

const newHostReady = await runHelperScenario({ foreignPath: targetExe, foreignListener: false, startNewHost: true })
assert(newHostReady.notes.some((line) => line.includes('acknowledged recovery on port 19001')), 'nonce-bound host and client acknowledge the verified transport')
assert.equal(newHostReady.launchEnvs[0].DSH_DESKTOP_RESTART_ID, 'restart-test-123', 'handoff nonce reaches the new host environment')
assert.equal(newHostReady.launchEnvs[0].ELECTRON_RUN_AS_NODE, undefined, 'Node mode is still removed')
// 2026-11-14 P7：launch 只覆盖拉起与存活观察；等待回执单列 readyWait。
assert.equal(typeof newHostReady.operation.stages.readyWait, 'number', 'P7: readiness wait is its own stage')
assert.ok(newHostReady.operation.stages.readyWait >= 0)
assert.equal(typeof newHostReady.operation.stages.launch, 'number', 'P7: launch timing kept')
assert.equal(typeof newHostReady.operation.stages.ready, 'number', 'P7: closure timing kept')
// DR-RESTART-PERF-20261122：回执未齐前不再每轮跑进程树查询。
// 这个场景的回执在启动后 ~2s 落盘，verify/stop 各一次 CIM 是历史基线；
// 若 readyWait 里还在每轮查表，cimReads 会明显超出 3。
assert.ok(newHostReady.cimReads <= 4, `the readiness loop does not poll CIM before the receipt exists (got ${newHostReady.cimReads})`)
console.log('PASS PERF: CIM queries stay bounded before the receipt lands; full verification runs after it does')

const listenerWithoutReceipt=await runHelperScenario({foreignListener:false,startNewHost:true,acknowledgeRecovery:false})
assert.equal(listenerWithoutReceipt.operation.result,'unknown')
assert.equal(listenerWithoutReceipt.operation.reason,'ready-unconfirmed','an inspector-only listener is not success')

// ── 2026-11-07 事故改进：unknown 收尾核查下落、尽力找回窗口、捕获新实例输出 ──
// 真机 11-07：重启后宿主就绪 3 秒退出，页面永远不回；helper 只留一句通用「结果
// 未知」就撒手，用户干等十几分钟（实际新实例窗口缩在后台），随后系统更新重启
// 清了现场，根因成谜。三条改进各挂一条用例：窗口在 → 提示去后台并尝试置前；
// 进程没了 → 明说请手动重开；relaunch 的 stdout/stderr 必须捕获进诊断日志。

const unknownWindowFound = await runHelperScenario({
  foreignListener: false, startNewHost: true, acknowledgeRecovery: false,
  notifications: true, windowHandle: 4177, windowForeground: true,
  relaunchLogPath: 'C:\\virtual\\desktop-restart\\restart-window.log', captureChildOutput: true,
})
assert.equal(unknownWindowFound.operation.result, 'unknown')
assert.equal(unknownWindowFound.operation.reason, 'ready-unconfirmed', '下落核查不改变结果分类')
assert.equal(unknownWindowFound.operation.relaunchAlive, true, '下落核查：新实例活着要如实记录')
assert.equal(unknownWindowFound.operation.relaunchWindow, true, '下落核查：窗口在')
assert.equal(unknownWindowFound.operation.relaunchForeground, true, '下落核查：已尝试置前')
assert(unknownWindowFound.noticeRecords.some((record) => record.summary.includes('窗口已尝试带回前台')), '诊断摘要要说人话：窗口已尝试带回前台')
assert(unknownWindowFound.notes.some((line) => line.includes('relaunch stdout/stderr is captured')), '日志要声明输出已被捕获')
assert(unknownWindowFound.openCalls.some((call) => call.file === 'C:\\virtual\\desktop-restart\\restart-window.log' && call.flags === 'a'), 'relaunch 输出要以追加模式捕获进诊断日志')
const windowFoundSpawn = unknownWindowFound.launchCalls.find((call) => call.command === targetExe)
// stdio 数组产自 VM realm，原型与测试侧不同，deepEqual 会因原型不等而误报 —— 逐元素比。
assert.equal(Array.from(windowFoundSpawn.options.stdio).join('|'), 'ignore|77|77', 'spawn 的 stdio 要重定向到诊断日志 fd')
assert.equal(unknownWindowFound.closeCalls.length, 0, '句柄必须保持打开：spawn 之前不得 closeSync（2026-11-08 事故根因）')

const unknownWindowMissing = await runHelperScenario({
  foreignListener: false, startNewHost: true, acknowledgeRecovery: false,
  notifications: true, windowHandle: 0,
})
assert.equal(unknownWindowMissing.operation.relaunchAlive, true, '句柄为 0 时进程仍然活着')
assert.equal(unknownWindowMissing.operation.relaunchWindow, false, '窗口句柄为 0 要如实记录「没有窗口」')
assert.equal(Object.hasOwn(unknownWindowMissing.operation, 'relaunchForeground'), false, '没有窗口就没有置前可言')
assert(unknownWindowMissing.noticeRecords.some((record) => record.summary.includes('暂时没有窗口')), '诊断摘要要指向「稍候观察或手动重开」')

const unknownProcessGone = await runHelperScenario({
  foreignListener: false, startNewHost: true, acknowledgeRecovery: false,
  notifications: true, relaunchGoneAfterVerify: true,
})
assert.equal(unknownProcessGone.operation.relaunchAlive, false, '新实例已退出要如实记录')
assert.equal(Object.hasOwn(unknownProcessGone.operation, 'relaunchWindow'), false, '进程没了就不报窗口结论')
assert(unknownProcessGone.noticeRecords.some((record) => record.summary.includes('已退出')), '诊断摘要要明确「请手动重新打开」')
assert(unknownProcessGone.notes.some((line) => line.includes('has exited by the time readiness timed out')), '日志要写明新实例在收尾前退出')

const unknownProbeUnavailable = await runHelperScenario({
  foreignListener: false, startNewHost: true, acknowledgeRecovery: false,
  notifications: true,
})
assert.equal(unknownProbeUnavailable.operation.reason, 'ready-unconfirmed')
assert.equal(unknownProbeUnavailable.operation.relaunchAlive, true, '存活是信号 0 检查，总能得出结论')
assert.equal(Object.hasOwn(unknownProbeUnavailable.operation, 'relaunchWindow'), false, '窗口探测问不出来时不写窗口字段')
assert.equal(Object.hasOwn(unknownProbeUnavailable.operation, 'relaunchForeground'), false, '窗口探测问不出来时不写置前字段')
assert(unknownProbeUnavailable.noticeRecords.some((record) => record.summary.includes('（ready-unconfirmed）')), '下落查不清时诊断摘要走通用 reason 文案')

// ── 2026-12-08：结论不再死等界面回执 ─────────────────────────────────────────
// 真机 12-02（65 秒）与 12-04（53 秒）两次「明明成功却判未知」，都是新宿主 12 秒
// 就写好了 hostReadyAt、窗口 25 秒就出来了，只有页面挂载慢。新判据：宿主已就绪 +
// 进程存活 + 窗口出现 → 结案成功（ready-host-only），界面回执迟到只补记。
const hostReadyNoReceipt = await runHelperScenario({
  foreignListener: false, startNewHost: true, acknowledgeRecovery: false, hostOnlyReady: true,
  notifications: true, windowHandle: 4177, windowForeground: true,
})
assert.equal(hostReadyNoReceipt.operation.result, 'ok', '宿主就绪 + 窗口出现 + 进程存活 = 成功，不再等界面回执')
assert.equal(hostReadyNoReceipt.operation.reason, 'ready-host-only')
assert.equal(hostReadyNoReceipt.operation.relaunchAlive, true)
assert.equal(hostReadyNoReceipt.operation.relaunchWindow, true)
assert.equal(hostReadyNoReceipt.operation.needsManualCheck, false, '结案成功就不该再要求人工核对')
assert(hostReadyNoReceipt.notes.some((line) => line.includes('concluding success without the client receipt')), '日志要写明是按宿主回执结案的')
assert(String(hostReadyNoReceipt.operation.summaryOverride).includes('界面回执尚未到达'), '记录里要如实写明界面回执未到（成功不产生诊断卡，所以这句话留在记录上）')

// 反向：宿主就绪但窗口没出来 → 仍然是未知（不能因为宿主起来了就报成功）。
const hostReadyNoWindow = await runHelperScenario({
  foreignListener: false, startNewHost: true, acknowledgeRecovery: false, hostOnlyReady: true,
  notifications: true, windowHandle: 0,
})
assert.equal(hostReadyNoWindow.operation.result, 'unknown', '没有窗口就不能判成功')
assert.equal(hostReadyNoWindow.operation.reason, 'ready-unconfirmed')
assert.equal(hostReadyNoWindow.operation.relaunchWindow, false)

// ── 2026-12-17：宿主已就绪 + 窗口已出现 → 不再等满回执窗口，立刻结案 ───────────
// 真机 12-16 两次：窗口在启动后约 30/40 秒出现，界面回执要到约 37/47 秒才齐；
// 原先要等满 35 秒窗口再进超时兜底，白等约 7 秒。判据不变，只是不再拖到超时。
const earlyHostOnly = await runHelperScenario({
  foreignListener: false, startNewHost: true, hostOnlyReady: true, acknowledgeRecovery: false,
  useAckFile: true, windowHandle: 4177, portRelistenTimeoutMs: 35000,
})
assert.equal(earlyHostOnly.operation.result, 'ok', 'early host-only: host ready + window up + process alive is success')
assert.equal(earlyHostOnly.operation.reason, 'ready-host-only')
assert.equal(typeof earlyHostOnly.operation.windowMs, 'number', 'early host-only: the window span is recorded')
assert.ok(earlyHostOnly.operation.stages.readyWait < 35000, `early host-only: concludes long before the 35s receipt window (readyWait=${String(earlyHostOnly.operation.stages.readyWait)})`)
assert.equal(earlyHostOnly.operation.relaunchAlive, true)
assert.equal(earlyHostOnly.operation.relaunchWindow, true)
assert.equal(earlyHostOnly.operation.needsManualCheck, false)
assert.ok(earlyHostOnly.operation.readyPort == null, 'early host-only never invents a port')
assert(String(earlyHostOnly.operation.summaryOverride).includes('界面回执尚未到达'))
assert.ok(earlyHostOnly.notes.some((line) => line.includes('concluding success without the client receipt (early')), 'the early conclusion is logged as such')
assert.ok(!earlyHostOnly.notes.some((line) => line.includes('after the wait window closed')), 'the timeout/grace path was not taken')
assert.equal(earlyHostOnly.netstatCalls, 1, 'the bounded first probe still happens before the early conclusion')
assert.equal(earlyHostOnly.cimReads, 2, 'no CIM polling while unacked')

// 反向对照：同样的 35 秒预算，宿主就绪但窗口没出现 → 不能提前判成功，仍是结果未知。
const earlyNoWindow = await runHelperScenario({
  foreignListener: false, startNewHost: true, hostOnlyReady: true, acknowledgeRecovery: false,
  useAckFile: true, windowHandle: 0, portRelistenTimeoutMs: 35000,
})
assert.equal(earlyNoWindow.operation.result, 'unknown', 'without a window the host-only shortcut must not fire')
assert.equal(earlyNoWindow.operation.reason, 'ready-unconfirmed')

// 回执已齐的正常路径不被抢跑：仍走进程树 + 端口核对并记下端口。
const receiptFirst = await runHelperScenario({
  foreignPath: targetExe, foreignListener: false, startNewHost: true, windowHandle: 4321, useAckFile: true, readyHostPort: 19001,
})
assert.equal(receiptFirst.operation.result, 'ok')
assert.equal(receiptFirst.operation.readyPort, 19001, 'a complete receipt still gets the verified port')
assert.ok(!receiptFirst.notes.some((line) => line.includes('concluding success without the client receipt')), 'the early shortcut never preempts a complete receipt')

const noLogPathStdio = await runHelperScenario({ foreignListener: false, startNewHost: true, acknowledgeRecovery: false })
const plainSpawn = noLogPathStdio.launchCalls.find((call) => call.command === targetExe)
assert.equal(plainSpawn.options.stdio, 'ignore', '没有日志路径时 stdio 保持 ignore（向后兼容）')
assert.deepEqual(noLogPathStdio.openCalls, [], '没有日志路径时不得打开任何文件句柄')

// 2026-11-10 审查 R03：新实例原始输出含 token/路径，默认不捕获；只有交接显式要求才开。
const logPathNoCapture = await runHelperScenario({
  foreignListener: false, startNewHost: true, acknowledgeRecovery: false,
  relaunchLogPath: 'C:\\virtual\\desktop-restart\\restart-nocapture.log',
})
const noCaptureSpawn = logPathNoCapture.launchCalls.find((call) => call.command === targetExe)
assert.equal(noCaptureSpawn.options.stdio, 'ignore', 'raw child output stays uncaptured unless explicitly requested')
assert.deepEqual(logPathNoCapture.openCalls, [], 'no log handle is opened when capture is off')

// 2026-11-08 事故加固：stdio 句柄抛 EBADF 时，后续尝试必须退回 ignore ——「捕获
// 日志」是增强功能，绝不能拖死重启本身（与本段引入时的原则一致：日志不可用保持
// ignore）。真机形态：句柄先关再传，Windows 上 spawn 同步抛 EBADF、三次全灭。
// VM 里让第一次 spawn 抛 EBADF，断言第二次退回。
const ebadfFallback = await runHelperScenario({
  foreignListener: false, startNewHost: true, acknowledgeRecovery: false,
  relaunchSpawnThrows: true, relaunchAttempts: 2,
  relaunchLogPath: 'C:\\virtual\\desktop-restart\\restart-ebadf-fallback.log', captureChildOutput: true,
})
assert.equal(ebadfFallback.launchCalls.length, 2, 'EBADF 之后仍要发起第二次尝试')
assert.equal(Array.from(ebadfFallback.launchCalls[0].options.stdio).join('|'), 'ignore|77|77', '第一次尝试仍带着捕获句柄')
assert.equal(ebadfFallback.launchCalls[1].options.stdio, 'ignore', 'EBADF 后的尝试必须退回 ignore')
assert(ebadfFallback.notes.some((line) => line.includes('relaunch threw: EBADF')), 'EBADF 要如实进日志')
assert(ebadfFallback.notes.some((line) => line.includes('fall back to ignore')), '退回 ignore 要留痕')
assert.equal(ebadfFallback.closeCalls.length, 0, '句柄保持打开：spawn 之前不得 closeSync（2026-11-08 事故根因）')
assert.equal(ebadfFallback.operation.result, 'unknown', '退回后第二次尝试照常走完（本夹具新实例回执不齐 → unknown）')
assert.equal(ebadfFallback.operation.reason, 'ready-unconfirmed')

// 2026-11-03 issue #4：真机 06:38 那次重启成功，但 netstat 里没匹配到新宿主的
// 监听项，旧逻辑等到超时判 unknown/ready-unconfirmed，用户看到「结果未知」。
// 回执（nonce + readyHostPid + 时间序）已经证明新宿主起来了、客户端连上了，
// 端口只是佐证：缺端口应当判成功，并把「未取得端口」如实记进 reason。
const readyWithoutPort = await runHelperScenario({ foreignListener: false, startNewHost: true, newHostListener: false })
assert.equal(readyWithoutPort.operation.result, 'ok', 'issue #4: 回执齐全但缺端口时必须判成功，不能报未知')
assert.equal(readyWithoutPort.operation.reason, 'ready-without-port', 'issue #4: 缺端口要如实记录原因码')
assert.equal(readyWithoutPort.operation.readyPort, null, 'issue #4: 不得伪造 readyPort')
assert(readyWithoutPort.notes.some((line) => line.includes('restart complete without a port')), 'issue #4: 日志要说明「完成但无端口」')
const exitedBeforeKill=await runHelperScenario({foreignListener:false,startNewHost:true,disappearBeforeKill:true})
assert.equal(exitedBeforeKill.operation.result,'ok')
assert.ok(!exitedBeforeKill.killed.includes(100),'an already-exited main does not require taskkill')

// 2026-11-14 P2：杀前最终核验的四种结局——匹配才杀、已退出跳过、复用/不可读拒绝、taskkill 失败沿原语义。
const reuseMain=await runHelperScenario({foreignListener:false,startNewHost:true,reuseMainAtKill:true})
assert.equal(reuseMain.operation.result,'failed')
assert.equal(reuseMain.operation.reason,'identity-changed','a reused PID is refused, not killed')
assert.ok(!reuseMain.killed.includes(100),'a reused PID is never killed')
const killReadBad=await runHelperScenario({foreignListener:false,startNewHost:true,killReadIncomplete:true})
assert.equal(killReadBad.operation.result,'failed')
assert.equal(killReadBad.operation.reason,'identity-changed','an unreadable table never authorizes a kill')
assert.ok(!killReadBad.killed.includes(100),'an unreadable table is never treated as exited')
const emptyKillTable=await runHelperScenario({foreignListener:false,startNewHost:true,killTableEmpty:true})
assert.equal(emptyKillTable.operation.result,'failed')
assert.equal(emptyKillTable.operation.reason,'identity-changed','an alive PID behind an empty table is refused')
assert.ok(!emptyKillTable.killed.includes(100),'an alive PID is never treated as exited')
const killFails=await runHelperScenario({foreignListener:false,startNewHost:true,taskkillFails:true})
assert.equal(killFails.operation.result,'failed')
assert.equal(killFails.operation.reason,'stop-failed','verified-but-failed keeps the original stop-failed semantics')
assert.ok(!killFails.killed.includes(100),'a failed taskkill does not claim a kill')
assert(killFails.notes.some((line) => line.includes('could not be ended')),'verified-but-failed is reported distinctly')
assert.deepEqual(killFails.taskkillCalls, [100], 'a verified kill actually reaches taskkill')
// 2026-11-15 A2：空表 + ESRCH 对照——杀前核验时目标已从表中消失、信号 0 返回
// ESRCH，才允许跳过 kill 继续。
const esrchEmpty = await runHelperScenario({ foreignListener: false, startNewHost: true, disappearBeforeKill: true, killTableEmpty: true })
assert.equal(esrchEmpty.operation.result, 'ok', 'empty table + ESRCH-confirmed absence proceeds without a kill')
assert.deepEqual(esrchEmpty.taskkillCalls, [], 'an ESRCH-confirmed exit never reaches taskkill')
// 空表 + EPERM 对照——权限错误必须按无法核验拒绝，不得当作已退出。
const epermEmpty = await runHelperScenario({ foreignListener: false, startNewHost: true, disappearBeforeKill: true, killTableEmpty: true, probeKillErrors: { 100: 'EPERM' } })
assert.equal(epermEmpty.operation.result, 'failed', 'an unverifiable PID behind an empty table is refused')
assert.equal(epermEmpty.operation.reason, 'identity-changed')
assert.deepEqual(epermEmpty.taskkillCalls, [], 'an unverifiable PID never reaches taskkill')
// 等待循环收紧：taskkill 成功但退出无法确认（EPERM）→ stop-failed，不得盲拉起。
const epermWait = await runHelperScenario({ foreignListener: false, startNewHost: true, probeKillErrors: { 100: 'EPERM' } })
assert.equal(epermWait.operation.result, 'failed', 'taskkill success without a confirmable exit still aborts')
assert.equal(epermWait.operation.reason, 'stop-failed')
assert.deepEqual(epermWait.taskkillCalls, [100], 'the verified kill did run')
assert.ok(epermWait.notes.some((line) => line.includes('did not confirm exit')), 'the stop wait distinguishes unverifiable from exited')

// 2026-11-03 真机第二次：新宿主回执已经落盘，但轮询里因为进程表整表作废而
// 建不出进程树 → 回执从来没被读到 → 判成结果未知（日志：判定 08:43:54.908，
// clientReadyAt 08:43:54.461，只差 60ms）。关闸后必须补读一次回执。
const lateReceipt = await runHelperScenario({
  foreignListener: false,
  startNewHost: true,
  incompleteNewHostRow: true,
})
assert.equal(lateReceipt.operation.result, 'ok', '回执已在盘上、只是轮询读不到时必须判成功，不能报未知')
assert.equal(lateReceipt.operation.reason, 'ready-without-port')
assert(lateReceipt.notes.some((line) => line.includes('readiness receipt appeared after the wait window closed')), '日志要说明回执是关闸后补读到的')

const operationWriteFailure = await runHelperScenario({ foreignListener: false, failOperationWrite: true })
assert.deepEqual(operationWriteFailure.killed, [], 'helper refuses to stop processes when operation state cannot be persisted')
assert(operationWriteFailure.notes.some((line) => line.includes('operation state could not be persisted')), 'helper reports the fail-closed state write error')
const identityWriteFailure = await runHelperScenario({ foreignListener: false, failIdentityWrite: true })
assert.deepEqual(identityWriteFailure.killed, [], 'helper refuses to stop processes when verified identity cannot be persisted')
assert(identityWriteFailure.notes.some((line) => line.includes('verified helper identity could not be persisted')), 'helper reports the identity write failure')
const incompleteCim = await runHelperScenario({ foreignListener: false, incompleteCim: true })
assert.equal(incompleteCim.cimReadResult, null, 'incomplete CIM rows are a failed query, not an empty process table')
assert.deepEqual(incompleteCim.killed, [], 'partial CIM results do not prove process ownership')
assert(incompleteCim.notes.some((line) => line.includes('process ancestry, executable path, or creation time could not prove')), 'partial CIM results abort before process termination')

const fixture = mkdtempSync(join(tmpdir(), 'dsh-engine-safe-'))
try {
  const tempRoot = join(fixture, 'Temp')
  const active = join(tempRoot, 'dsh-workspace-changes-active')
  mkdirSync(join(active, 'objects'), { recursive: true })
  const existingObject = join(active, 'objects', 'item.bin')
  writeFileSync(existingObject, 'old content')
  const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
  utimesSync(active, old, old)
  utimesSync(existingObject, old, old)
  const rootMtimeBefore = lstatSync(active).mtimeMs
  const startedAtMs = Date.now() - 60_000
  writeFileSync(existingObject, 'rewritten after this host started')
  const recent = new Date()
  utimesSync(existingObject, recent, recent)
  const rootMtimeAfter = lstatSync(active).mtimeMs
  assert.equal(rootMtimeAfter, rootMtimeBefore, 'overwriting an existing child file leaves root mtime unchanged')

  const preview = await sweepOrphanSnapshots({
    tempRoot,
    startedAtMs,
    minAgeMs: 0,
    statOf: async (target) => {
      const info = await import('node:fs/promises').then((fs) => fs.stat(target))
      if (target !== active) return info
      return { isDirectory: () => true, birthtimeMs: old.getTime(), ctimeMs: old.getTime(), mtimeMs: rootMtimeAfter }
    },
  })
  assert.deepEqual(preview.removed, [], 'snapshot scanning is always preview-only')
  assert.equal(preview.candidates.length, 0, 'recent child content write excludes active tree')
  assert.equal(preview.skipReason, 'preview-only', 'unknown owners are reported')

  const oldCandidate = join(tempRoot, 'dsh-workspace-changes-old')
  mkdirSync(oldCandidate)
  const oldCreated = Date.now() - 30 * 24 * 60 * 60 * 1000
  const stats = await import('node:fs/promises')
  const realStat = await stats.stat(oldCandidate)
  const ownerUnknown = await sweepOrphanSnapshots({
    tempRoot,
    startedAtMs: Date.now() + 60_000,
    minAgeMs: 0,
    statOf: async (target) => {
      const info = await stats.stat(target)
      return target === oldCandidate
        ? { ...info, birthtimeMs: oldCreated, ctimeMs: oldCreated, mtimeMs: oldCreated }
        : info
    },
  })
  assert(ownerUnknown.candidates.some((entry) => entry.name === basename(oldCandidate)), 'old directory appears in preview')
  assert(ownerUnknown.skipped.some((entry) => entry.name === basename(oldCandidate) && entry.reason === 'preview-only'), 'preview explains why candidates remain')
  assert.equal(ownerUnknown.removed.length, 0, 'preview never deletes')
  assert.equal(realStat.isDirectory(), true)
} finally {
  rmSync(fixture, { recursive: true, force: true })
}


if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '2') {
  const api = createRequire(import.meta.url)('../lib/helper.cjs')
  assert.equal(typeof api.createNoticeStore, 'function', '4B-2: durable toast/diagnostic store must be available')
  const memory = new Map(), sent = []
  const io = {
    mkdirSync() {},
    statSync(file) {if(memory.has(file)) return {mtimeMs:0,ctimeMs:0,size:Buffer.byteLength(memory.get(file))};if(file==='E:\\fixture-notices') return {mtimeMs:memory.size,ctimeMs:memory.size,size:0};const e=new Error('missing');e.code='ENOENT';throw e},
    writeFileSync(file, value, options) { if(options?.flag === 'wx' && memory.has(file)) { const e = new Error('exists'); e.code='EEXIST'; throw e }; memory.set(file,String(value)) },
    readFileSync(file) { if(!memory.has(file)) throw new Error('missing'); return memory.get(file) },
    readdirSync(dir) { return [...memory.keys()].filter(k=>win32.dirname(k)===dir).map(k=>win32.basename(k)) },
    existsSync(file) { return memory.has(file) },
  }
  const store = api.createNoticeStore({ dir:'E:\\fixture-notices', profileId:'profile-A', io, send(record, paths) { sent.push({record,paths}); return {status:'failed',code:'notifications-disabled'} } })
  const operation = { id:'op-fixture', result:'failed', reason:'stop-failed', phase:'stop', commandLine:'secret-token', path:'C:\\private\\app.exe', stages:{stop:35, bogusKey:9}, busy:true }
  store.ensure(operation); store.ensure(operation)
  assert.equal(sent.length,1,'one failed operation submits once')
  assert.equal(store.list().length,1,'one durable failure record')
  assert.equal(store.list()[0].unread,true)
  assert.equal(Object.hasOwn(store.list()[0].details.stages,'bogusKey'),false,'unknown stage keys are filtered from diagnostics')
  assert.equal(store.list()[0].details.stages.readyWait,undefined,'readyWait enters diagnostics only from real runs')
  assert.equal(store.list()[0].delivery.status,'failed')
  const raw = [...memory.values()].join('\n')
  assert.doesNotMatch(raw,/secret-token|private|commandLine/u,'persisted public diagnostics must be redacted')
  assert.match(raw,/stop-failed/u)
  const id=store.list()[0].id
  const recordPath=sent[0].paths.record
  const preserved=memory.get(recordPath)
  assert.equal(store.markRead(id),true)
  assert.equal(store.list()[0].unread,false)
  store.ensure(operation)
  assert.equal(sent.length,1,'read records never notify again')
  assert.equal(memory.get(recordPath),preserved,'read must not delete or change diagnostic record')
  assert.equal(operation.busy,true,'read must not release the operation')
  store.ensure({...operation,result:'unknown',reason:'ready-unverifiable'})
  store.ensure({...operation,result:'unknown',reason:'ready-unverifiable'})
  assert.equal(sent.length,2,'unknown result also submits once')
  const reopened=api.createNoticeStore({dir:'E:\\fixture-notices',profileId:'profile-A',io,send(){throw new Error('duplicate toast forbidden')}})
  reopened.ensure(operation)
  assert.equal(reopened.list().filter(n=>n.unread).length,1,'unread survives reopening; read failure does not remind again')
  const scripts=api.toastScript({summary:'重启未成功（stop-failed）',title:'DSH',id:'op-fixture'},'E:\\fixture-notices\\diagnostic.html','E:\\fixture-notices\\delivery.json')
  assert.match(scripts,/Windows.UI.Notifications/u)
  assert.doesNotMatch(scripts,/MessageBox|performRestart|taskkill|followup|inject/u)
  assert.match(scripts,/UseShellExecute/u,'activation only opens the saved diagnostic document')
  for (const scenario of [{incompleteCim:true},{foreignListener:false,startNewHost:false}]) {
    const actual=await runHelperScenario({...scenario,notifications:true})
    assert.equal(actual.noticesSent.length,1,'real helper entry dispatches one toast for failed/unknown outcome')
    assert.equal(actual.noticeRecords.length,1,'helper saves one durable diagnosis')
    assert.doesNotMatch(JSON.stringify(actual.noticeRecords),/Program Files|user-data-dir|commandLine/u)
  }
  console.log('PASS 4B-2 one toast per outcome; durable unread; read preserves diagnosis and lock; redacted details; diagnostic-only click')
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '3') {
  const root=mkdtempSync(join(tmpdir(),'dshdr4b-cancel-'))
  try {
    const candidate=join(root,'dsh-workspace-changes-cancel');mkdirSync(candidate)
    for(let i=0;i<10;i++) writeFileSync(join(candidate,'fixture-'+i+'.txt'),'test')
    let polls=0
    const result=await sweepOrphanSnapshots({tempRoot:root,startedAtMs:Date.now()+60_000,minAgeMs:0,shouldStop:()=>++polls>=3,statOf:async()=>({isDirectory:()=>true,birthtimeMs:1,mtimeMs:1})})
    assert.equal(result.partial,true,'4B-3: cancellation must be observed inside recursive inspection')
    assert.equal(result.removed.length,0)
    const stopped=polls;await new Promise(resolve=>setImmediate(resolve));assert.equal(polls,stopped,'no traversal continues after cancellation settles')
    assert.ok(polls<=4,'cancellation should stop before the ten children are traversed')
  } finally {rmSync(root,{recursive:true,force:true})}
  console.log('PASS 4B-3 recursive cancellation returns partial, stops traversal and removes nothing')

// 2026-11-13：候选删除必须默认不发生，且只在显式要求时删除「已核验的普通目录」。
{
  const root = mkdtempSync(join(tmpdir(), 'dshdr-sweep-delete-'))
  try {
    const old = join(root, 'dsh-workspace-changes-old')
    mkdirSync(old)
    const oldFile = join(old, 'a.bin')
    writeFileSync(oldFile, 'x')
    // inspectTree 读真实 mtime：必须把目录与文件都回拨到很久以前，否则会被判成活目录。
    const past = new Date(Date.now() - 5 * 86400000)
    utimesSync(old, past, past)
    utimesSync(oldFile, past, past)
    const young = join(root, 'dsh-workspace-changes-young')
    mkdirSync(young)
    const now = Date.now()
    const startedAtMs = now - 60_000
    const statOf = (target) => {
      const isOld = target === old
      return { isDirectory: () => true, birthtimeMs: isOld ? now - 5 * 86400000 : now - 1000, ctimeMs: now - 5 * 86400000, mtimeMs: isOld ? now - 86400000 : now - 1000 }
    }
    const previewOnly = await sweepOrphanSnapshots({ tempRoot: root, startedAtMs, minAgeMs: 0, now, statOf })
    assert.deepEqual(previewOnly.removed, [], 'preview never deletes by default')
    assert(existsSync(old), 'old candidate still on disk after a preview scan')
    const unpreviewedDelete = await sweepOrphanSnapshots({ tempRoot: root, startedAtMs, minAgeMs: 0, now, statOf, deleteCandidates: true })
    assert.deepEqual(unpreviewedDelete.removed, [], 'delete without expectedCandidates fails closed')
    assert.equal(unpreviewedDelete.skipReason, 'not-previewed', 'missing preview reports not-previewed skipReason')
    assert(existsSync(old), 'old candidate still on disk after unpreviewed delete attempt')
    const deleted = await sweepOrphanSnapshots({ tempRoot: root, startedAtMs, minAgeMs: 0, now, statOf, deleteCandidates: true, expectedCandidates: previewOnly.candidates })
    assert.deepEqual(deleted.removed, ['dsh-workspace-changes-old'], 'only the verified old folder is removed')
    assert.equal(existsSync(old), false, 'candidate folder is gone')
    assert.equal(existsSync(young), true, 'too-young folder is never touched')
    console.log('PASS SWEEP DELETE: preview never deletes; explicit delete removes only verified old folders')
  } finally { rmSync(root, { recursive: true, force: true }) }
}
}

if (!process.env.DSHDR4C_CASE || process.env.DSHDR4C_CASE === 'A') {
  const io=await import('node:fs')
  const {createNoticeStore}=createRequire(import.meta.url)('../lib/helper.cjs')
  const dir=mkdtempSync(join(tmpdir(),'dshdr4c-retention-'))
  const profileId='retention-fixture', prefix='notice-'+profileId+'-'
  const seed=(name,at,read)=>{
    const id=prefix+name+'-failed'
    writeFileSync(join(dir,id+'.json'),JSON.stringify({schema:1,id,profileId,result:'failed',reason:'stop-failed',summary:'fixture',at,details:{reason:'stop-failed'}}))
    writeFileSync(join(dir,id+'.html'),'fixture diagnostic')
    writeFileSync(join(dir,id+'.delivery'),JSON.stringify({status:'submitted',code:'visibility-unconfirmed'}))
    if(read) writeFileSync(join(dir,id+'.read'),'{}')
    return id
  }
  try {
    const readIds=Array.from({length:60},(_,i)=>seed('read-'+String(i).padStart(2,'0'),new Date(Date.UTC(2026,9,1,0,i)).toISOString(),true))
    const unreadIds=Array.from({length:3},(_,i)=>seed('unread-'+i,new Date(Date.UTC(2020,0,1,0,i)).toISOString(),false))
    const store=createNoticeStore({dir,profileId,send(){throw new Error('no real notifications')}})
    assert.equal(store.list().length,63)
    assert.equal(store.markRead(readIds[59]),true)
    let records=store.list()
    assert.equal(records.filter(n=>!n.unread).length,50,'4C-A: retain only the newest fifty read records')
    assert.equal(records.filter(n=>n.unread).length,3,'all unread records survive regardless of age')
    assert.deepEqual(records.filter(n=>!n.unread).map(n=>n.id),readIds.slice(10).reverse())
    for(const id of readIds.slice(0,10)) for(const suffix of ['json','html','delivery','read']) assert.equal(io.existsSync(join(dir,id+'.'+suffix)),false,'all four files retire as a group')
    for(const file of io.readdirSync(dir)) if(file.startsWith(prefix)) assert.ok(io.existsSync(join(dir,file.replace(/\.(?:html|delivery|read)$/u,'.json'))),'no orphan siblings remain after cleanup')
    writeFileSync(join(dir,prefix+'orphan-failed.html'),'partial removal residue')
    assert.doesNotThrow(()=>store.list(),'html-only residue must not break listing')
    io.unlinkSync(join(dir,unreadIds[0]+'.delivery'))
    assert.equal(store.list().find(n=>n.id===unreadIds[0]).delivery.code,'visibility-unconfirmed')
    // 2026-11-10 审查 R08：已读标记不能被重复调用重写（会改时间戳、抹掉结案归因）。
    const markerBefore=io.readFileSync(join(dir,readIds[59]+'.read'),'utf8')
    store.markRead(readIds[59])
    assert.equal(io.readFileSync(join(dir,readIds[59]+'.read'),'utf8'),markerBefore,'an already-read marker is never rewritten')
    io.unlinkSync(join(dir,readIds[59]+'.read'))
    assert.equal(store.list().find(n=>n.id===readIds[59]).unread,true,'a missing read marker is immediately unread')
    for(let i=0;i<12;i++) seed('extra-'+i,new Date(Date.UTC(2027,0,1,0,i)).toISOString(),true)
    assert.equal(store.list().filter(n=>!n.unread).length,61,'listing alone must not prune records')
    store.ensure({id:'new-diagnostic',result:'failed',reason:'stop-failed'})
    assert.equal(store.list().filter(n=>!n.unread).length,50,'creating a new notice also prunes read records')
    assert.ok(io.existsSync(join(dir,readIds[59]+'.json')),'unread record is never selected for retirement')
    for(let i=0;i<12;i++) seed('delivery-error-'+i,new Date(Date.UTC(2028,0,1,0,i)).toISOString(),true)
    const deliveryFailure=createNoticeStore({dir,profileId,io:{...io,writeFileSync(file,...args){if(String(file).endsWith('.delivery')) throw new Error('fixture delivery write failed');return io.writeFileSync(file,...args)}},send(){throw new Error('no notifications')}})
    assert.equal(deliveryFailure.ensure({id:'failed-delivery',result:'failed',reason:'stop-failed'}).code,'notice-delivery-write-failed')
    assert.equal(deliveryFailure.list().filter(n=>!n.unread).length,50,'new record cleanup still runs when delivery recording fails')
    const raced=unreadIds[1]
    const concurrent=createNoticeStore({dir,profileId,io:{...io,readFileSync(file,...args){if(String(file)===join(dir,raced+'.json') && io.existsSync(file)) io.unlinkSync(file);return io.readFileSync(file,...args)}},send(){throw new Error('no notifications')}})
    assert.doesNotThrow(()=>concurrent.list(),'record disappearing between enumeration and read is skipped')
    console.log('PASS 4C-A 60 read + 3 unread -> 50 read + 3 unread; four-file retirement; partial deletion tolerated; unread protected')
  } finally {rmSync(dir,{recursive:true,force:true})}
}

if (!process.env.DSHDR4C_CASE || process.env.DSHDR4C_CASE === 'D') {
  const {createNoticeStore}=createRequire(import.meta.url)('../lib/helper.cjs')
  const dir=mkdtempSync(join(tmpdir(),'dshdr4c-supersede-'))
  const profileId='supersede-fixture', prefix='notice-'+profileId+'-'
  const seed=(name,at)=>{
    const id=prefix+name+'-unknown'
    writeFileSync(join(dir,id+'.json'),JSON.stringify({schema:1,id,profileId,result:'unknown',reason:'ready-unconfirmed',summary:'fixture',at,details:{reason:'ready-unconfirmed'}}))
    writeFileSync(join(dir,id+'.html'),'fixture diagnostic')
    return id
  }
  try {
    const older=seed('older',new Date(Date.UTC(2026,10,3,6,39,2)).toISOString())
    const newer=seed('newer',new Date(Date.UTC(2026,10,3,8,43,54)).toISOString())
    const store=createNoticeStore({dir,profileId,send(){throw new Error('no real notifications')}})
    assert.equal(store.list().filter(n=>n.unread).length,2,'both diagnostics start unread')
    const boundary=new Date(Date.UTC(2026,10,3,7,0,0)).toISOString()
    assert.equal(store.supersede(boundary,'restart-ok-1'),1,'only the diagnostic older than the confirmed restart is closed')
    let records=store.list()
    assert.deepEqual(records.filter(n=>n.unread).map(n=>n.id),[newer],'a later unanswered diagnostic stays unread')
    const marker=JSON.parse(readFileSync(join(dir,older+'.read'),'utf8'))
    assert.equal(marker.auto,true,'automatic closure must say so in the marker')
    assert.equal(marker.supersededBy,'restart-ok-1')
    assert.equal(records.find(n=>n.id===older).unread,false)
    assert.equal(store.supersede(boundary,'restart-ok-1'),0,'closing twice writes nothing new')
    assert.equal(store.supersede(new Date(Date.UTC(2026,10,3,9,0,0)).toISOString(),'restart-ok-2'),1,'a later confirmed restart closes the remaining older one')
    assert.equal(store.list().filter(n=>n.unread).length,0)
    assert.equal(store.supersede(undefined,'restart-ok-3'),0,'a missing boundary closes nothing')
    assert.equal(store.supersede(boundary,'bad id!'),0,'an unsafe operation id is refused')
    console.log('PASS 4C-D a confirmed restart closes only older unread diagnostics; boundary and id guards hold')
  } finally {rmSync(dir,{recursive:true,force:true})}
}
console.log(JSON.stringify({
  helper: {
    sameExeOtherProfileKilled: sameExeOtherProfile.killed,
    otherInstallKilled: otherInstall.killed,
    foreignListenerAccepted: foreignListenerOnly.notes.some((line) => line.includes('restart complete')),
    newHostAndClientAcknowledged: newHostReady.notes.some((line) => line.includes('acknowledged recovery on port 19001')),
    operationWriteFailureStoppedNoProcesses: operationWriteFailure.killed.length === 0,
    identityWriteFailureStoppedNoProcesses: identityWriteFailure.killed.length === 0,
    incompleteCimQueryFailsClosed: incompleteCim.cimReadResult === null && incompleteCim.killed.length === 0,
  },
  sweep: {
    activeChildRewriteKeptRootMtime: true,
    recursiveChildMtimeExcludedActiveTree: true,
    snapshotPreviewOnly: true,
    snapshotPreviewNeverDeletes: true,
    minAgeMs: MIN_ORPHAN_AGE_MS,
  },
}, null, 2))

const cookieFailureRun=await runHelperScenario({foreignListener:false,startNewHost:true,authCookieFailure:true})
assert.equal(cookieFailureRun.operation.result,'ok','Cookie DB failure must not stop restart')
assert.equal(cookieFailureRun.cookieHealth.status,'unavailable')
assert.equal(cookieFailureRun.cookieHealth.reason,'database-unavailable')
console.log('PASS AUTH COOKIE: helper continues successful restart after Cookie database failure')
const oldHostSurvives=await runHelperScenario({foreignListener:false,startNewHost:true,authCookieFailure:true,keepOldHost:true})
assert.equal(oldHostSurvives.cookieHealth.reason,'old-instance-running','main absence must not hide the surviving old host')
assert.equal(oldHostSurvives.cookieHealth.cleanup.performed,false)
assert.equal(oldHostSurvives.operation.result,'ok','skip Cookie access and continue restart')
console.log('PASS AUTH COOKIE: surviving old host skips SQLite despite exited main')
await import('./auth-cookie-regression.mjs')

for (const opReadError of ['EACCES','json']) {
  const r=await runHelperScenario({opReadError,withLock:true})
  assert.equal(r.killed.length,0)
  assert.equal(r.launchEnvs.length,0)
  assert.equal(r.rawOp,opReadError === 'json' ? '{broken json' : r.originalOp)
  assert.ok(r.notes.some(n=>n.includes('original record preserved')))
  assert.equal(r.lockPresent,false)
  console.log('PASS BATCH1-3: '+opReadError+' preserves original bytes; no stop or launch; lock released')
}
const firstOp=await runHelperScenario({missingOp:true,foreignListener:false,startNewHost:true,withLock:true})
assert.equal(firstOp.operation.result,'ok');assert.equal(firstOp.lockPresent,false)
console.log('PASS BATCH1-3: ENOENT creates first operation record; normal restart and lock release succeed')
const failedRecord=await runHelperScenario({badHandoff:true,failOperationWrite:true,withLock:true})
assert.ok(failedRecord.notes.some(n=>n.includes('result could not be persisted: failed/bad-handoff')))
assert.equal(failedRecord.lockPresent,false)
console.log('PASS BATCH1-4 log: '+failedRecord.notes.find(n=>n.includes('result could not be persisted')))
const finalRecord=await runHelperScenario({foreignListener:false,startNewHost:true,finalWriteFailure:true})
assert.ok(finalRecord.notes.some(n=>n.includes('result could not be persisted: ok; restart itself completed')))
assert.ok(finalRecord.notes.some(n=>n.includes('timing could not be persisted')))
assert.ok(finalRecord.killed.includes(100));assert.equal(finalRecord.launchEnvs.length,1)
console.log('PASS BATCH1-4 log: '+finalRecord.notes.find(n=>n.includes('result could not be persisted: ok')))
const abnormal=await runHelperScenario({withLock:true,throwCore:true})
assert.match(abnormal.coreError,/unexpected core failure/);assert.equal(abnormal.lockPresent,false)
console.log('PASS BATCH1-1: unexpected helper exception releases owned lock')

await import('./batch1-lock-regression.mjs')

const privateTransport=await runHelperScenario({foreignListener:false,startNewHost:true,privateExe:true})
assert.equal(privateTransport.operation.result,'ok')
assert.ok(!privateTransport.notes.join(' ').includes(targetExe))
assert.ok(!privateTransport.notes.join(' ').includes('--user-data-dir'))
assert.equal(privateTransport.launchEnvs[0].DSH_DESKTOP_RESTART_EXE,undefined)
console.log('PASS BATCH2-14/15: basename handoff, child-only executable transport, redacted log, no private transport inherited by relaunched app')

await import('./cookie-window-regression.mjs')

const timedCookie=await runHelperScenario({foreignListener:false,startNewHost:true,authCookieFailure:'timeout'})
assert.equal(timedCookie.cookieHealth.reason,'check-timeout')
assert.equal(timedCookie.operation.result,'ok')
assert.equal(timedCookie.launchEnvs.length,1)
// 2026-11-30：Cookie 体检已挪到**拉起之后**（它只是诊断，卡在拉起前白挡 1.5 秒）。
// 契约随之变为：拉起先发生；体检超时仍要终止 worker、仍要落 unavailable、重启仍成功。
const relaunchIdx = timedCookie.notes.findIndex(n => n.includes('relaunched "'))
const terminateIdx = timedCookie.notes.findIndex(n => n.includes('worker terminated'))
assert.ok(relaunchIdx !== -1 && terminateIdx !== -1, 'both the relaunch and the worker termination are logged')
assert.ok(relaunchIdx < terminateIdx, 'the optional Cookie check no longer blocks the relaunch')
assert.equal(timedCookie.cookieHealth.reason, 'check-timeout')
console.log('PASS COOKIE BUDGET FLOW: the optional check runs after the relaunch; a timed-out worker is still terminated and recorded')

// 2026-11-02 自检发现的两条「杀完主进程后不拉起」路径；修复后必须有回归覆盖。
const terminateFails=await runHelperScenario({foreignListener:false,startNewHost:true,authCookieFailure:'terminate-fails'})
assert.equal(terminateFails.coreError,null)
assert.equal(terminateFails.launchEnvs.length,1)
assert.equal(terminateFails.operation.result,'ok')
assert.equal(terminateFails.cookieHealth.reason,'check-aborted')
assert.ok(terminateFails.notes.some(n=>n.includes('check aborted')&&n.includes('restart continues')))
assert.ok(terminateFails.notes.findIndex(n=>n.includes('relaunched "'))<terminateFails.notes.findIndex(n=>n.includes('check aborted')),
  'with the check behind the relaunch, a rejected terminate still cannot abort it')
assert.equal(terminateFails.launchEnvs.length, 1, 'exactly one relaunch happened')
console.log('PASS COOKIE TERMINATE-REJECT: rejecting terminate can no longer abort the relaunch; unavailable record keeps the last sample contract')

const launchWriteFails=await runHelperScenario({foreignListener:false,startNewHost:true,failLaunchWrite:true})
assert.equal(launchWriteFails.coreError,null)
assert.equal(launchWriteFails.launchEnvs.length,1)
assert.equal(launchWriteFails.operation.result,'ok')
assert.ok(launchWriteFails.notes.some(n=>n.includes('port-wait phase could not be persisted; restart continues')))
console.log('PASS LAUNCH BOOKKEEPING: failing op-record writes after the kill no longer strand the user with a closed app')

// S2：helper writeOp 写前双读并发合并 + 终态护栏
{
  let injectedReady = false
  let opReadCount = 0
  let expectedHostAt = ''
  let expectedClientAt = ''
  const interleaved = await runHelperScenario({
    foreignListener: false, startNewHost: true, acknowledgeRecovery: false, windowHandle: 4177,
    onOpRead({ operationFiles, opPath }) {
      opReadCount += 1
      const cur = JSON.parse(operationFiles.get(opPath))
      // 在一次 writeOp 的首次读取与二次校验之间，模拟宿主刚写入 hostReadyAt + clientReadyAt
      if (!injectedReady && cur.phase === 'launch' && opReadCount % 2 === 0) {
        injectedReady = true
        const baseMs = Date.parse(cur.startedAt) + 60_000
        expectedHostAt = new Date(baseMs).toISOString()
        expectedClientAt = new Date(baseMs + 2000).toISOString()
        operationFiles.set(opPath, JSON.stringify({
          ...cur,
          profileId: 'engine-fixture',
          hostReadyAt: expectedHostAt,
          readyHostPid: 301,
          clientReadyAt: expectedClientAt,
          clientReadyQueryMs: 4321,
        }))
      }
    },
  })
  assert.equal(injectedReady, true, 'S2: concurrent host receipt was injected mid-write')
  assert.equal(interleaved.operation.result, 'ok')
  assert.equal(interleaved.operation.hostReadyAt, expectedHostAt, 'S2: helper writeOp preserves hostReadyAt')
  assert.equal(interleaved.operation.clientReadyAt, expectedClientAt, 'S2: helper writeOp preserves clientReadyAt')
  assert.equal(interleaved.operation.clientReadyQueryMs, 4321, 'S2: helper writeOp preserves host query timing')
  assert.equal(typeof interleaved.operation.windowMs, 'number', 'S2: helper windowMs is also preserved')

  let injectedTerminal = false
  const terminalProtected = await runHelperScenario({
    foreignListener: false, startNewHost: false,
    onOpRead({ operationFiles, opPath }) {
      const cur = JSON.parse(operationFiles.get(opPath))
      if (!injectedTerminal && cur.phase === 'launch') {
        injectedTerminal = true
        operationFiles.set(opPath, JSON.stringify({
          ...cur,
          phase: 'done',
          result: 'ok',
          reason: 'late-receipt',
          hostReadyAt: '2026-12-14T10:00:05.000Z',
          clientReadyAt: '2026-12-14T10:00:07.000Z',
        }))
      }
    },
  })
  assert.equal(injectedTerminal, true)
  assert.equal(terminalProtected.operation.result, 'ok', 'S2: helper writeOp cannot overwrite terminal ok with unknown')
  assert.equal(terminalProtected.operation.phase, 'done')
  assert.ok(terminalProtected.notes.some(n => n.includes('operation record') && (n.includes('skipped') || n.includes('conflict'))), 'S2: terminal conflict is logged')
}
console.log('PASS S2-HELPER: helper writeOp re-merges concurrent host receipts and preserves terminal results')

// B14(a)：拉起后探活遇到 EPERM/EACCES 时改走三态 unknown，不把权限受限误判成已退出而重复拉起
{
  const epermRelaunch = await runHelperScenario({
    foreignListener: false, startNewHost: true, relaunchAttempts: 3, probeKillErrors: { 300: 'EPERM' },
  })
  assert.equal(epermRelaunch.operation.result, 'ok', 'B14a: unprobeable relaunched child still succeeds via receipts')
  assert.equal(epermRelaunch.launchCalls.filter(c => c.command === targetExe).length, 1, 'B14a: EPERM never triggers duplicate relaunch attempts')
  assert.ok(epermRelaunch.notes.some(n => n.includes('liveness unprobeable after')), 'B14a: logs unprobeable liveness clearly')

  const esrchRelaunch = await runHelperScenario({
    foreignListener: false, startNewHost: false, relaunchAttempts: 3, probeKillErrors: { 300: 'ESRCH' },
  })
  assert.equal(esrchRelaunch.launchCalls.filter(c => c.command === targetExe).length, 3, 'B14a: confirmed ESRCH still retries up to max attempts')
  assert.equal(esrchRelaunch.operation.result, 'failed')
}
console.log('PASS B14a: relaunch liveness check distinguishes EPERM/unknown from confirmed ESRCH exit')

// B08：sweepOrphanSnapshots 绑定预览批次；预览后文件内容变更或新增目录均不删除
{
  const root = mkdtempSync(join(tmpdir(), 'dshdr-b08-bind-'))
  try {
    const old = join(root, 'dsh-workspace-changes-previewed')
    const addedLater = join(root, 'dsh-workspace-changes-added-later')
    mkdirSync(old)
    const oldFile = join(old, 'a.bin')
    writeFileSync(oldFile, 'x')
    const past = new Date(Date.now() - 5 * 86400000)
    utimesSync(old, past, past)
    utimesSync(oldFile, past, past)
    const now = Date.now()
    const startedAtMs = now - 60_000
    const statOf = () => ({ isDirectory: () => true, birthtimeMs: now - 5 * 86400000, ctimeMs: now - 5 * 86400000, mtimeMs: now - 86400000 })

    const preview = await sweepOrphanSnapshots({ tempRoot: root, startedAtMs, minAgeMs: 0, now, statOf })
    assert.equal(preview.candidates.length, 1)

    // 1) 预览后新出现同规则目录：未在预览批次中，不得删除
    mkdirSync(addedLater)
    writeFileSync(join(addedLater, 'b.bin'), 'y')
    utimesSync(addedLater, past, past)
    utimesSync(join(addedLater, 'b.bin'), past, past)

    // 2) 已预览目录在预览后被重写了文件（即使时间戳未变导致仍符合孤儿规则）：指纹变更，不得删除
    writeFileSync(oldFile, 'rewritten-after-preview')
    utimesSync(oldFile, past, past)
    const attempt1 = await sweepOrphanSnapshots({
      tempRoot: root, startedAtMs, minAgeMs: 0, now, statOf,
      deleteCandidates: true, expectedCandidates: preview.candidates,
    })
    assert.deepEqual(attempt1.removed, [], 'B08: rewritten candidate and unpreviewed folder must not be deleted')
    assert.equal(attempt1.skipReason, 'changed-since-preview')
    assert.equal(existsSync(old), true)
    assert.equal(existsSync(addedLater), true)
    assert.ok(attempt1.failed.some(f => f.name === 'dsh-workspace-changes-previewed' && f.error === 'changed-since-preview'))
    assert.ok(attempt1.failed.some(f => f.name === 'dsh-workspace-changes-added-later' && f.error === 'unpreviewed-candidate'))

    const unpreviewedAttempt = await sweepOrphanSnapshots({
      tempRoot: root, startedAtMs, minAgeMs: 0, now, statOf,
      deleteCandidates: true, expectedCandidates: [],
    })
    assert.equal(unpreviewedAttempt.skipReason, 'not-previewed')

    // 3) 重新预览后与批次完全一致时允许删除
    const freshPreview = await sweepOrphanSnapshots({ tempRoot: root, startedAtMs, minAgeMs: 0, now, statOf })
    const attempt2 = await sweepOrphanSnapshots({
      tempRoot: root, startedAtMs, minAgeMs: 0, now, statOf,
      deleteCandidates: true, expectedCandidates: freshPreview.candidates,
    })
    assert.deepEqual(attempt2.removed.sort(), ['dsh-workspace-changes-added-later', 'dsh-workspace-changes-previewed'])
    assert.equal(existsSync(old), false)
    assert.equal(existsSync(addedLater), false)
  } finally { rmSync(root, { recursive: true, force: true }) }
}
console.log('PASS B08: snapshot deletion verifies preview batch identity and skips changed or unpreviewed candidates')

// B09(a)：helper 显式 --user-data-dir 与默认路径统一走 macOS/Windows 候选规则
{
  const helperApi = createRequire(import.meta.url)('../lib/helper.cjs')
  assert.equal(helperApi.pickCookieDatabasePath('C:\\profile', 'win32', () => true), 'C:\\profile\\Network\\Cookies')
  assert.equal(helperApi.pickCookieDatabasePath('/Users/a/profile', 'darwin', p => p === '/Users/a/profile/Network/Cookies'), '/Users/a/profile/Network/Cookies')
  assert.equal(helperApi.pickCookieDatabasePath('/Users/a/profile', 'darwin', p => p === '/Users/a/profile/Cookies'), '/Users/a/profile/Cookies')
  assert.equal(helperApi.pickCookieDatabasePath('/Users/a/profile', 'darwin', () => false), '/Users/a/profile/Cookies')
}
console.log('PASS B09a: helper explicit user-data-dir uses the same dual Cookie candidate selection on macOS')

// B13：新宿主上报 readyHostPort 时，即使 9230 检查器先出现在监听列表也不误选 9230
{
  const withInspectorFirst = await runHelperScenario({
    foreignListener: false, startNewHost: true, extraNewHostListeners: [9230], readyHostPort: 19001,
  })
  assert.equal(withInspectorFirst.operation.result, 'ok')
  assert.equal(withInspectorFirst.operation.readyPort, 19001, 'B13: selects reported readyHostPort over earlier 9230 listener')

  const inspectorOnly = await runHelperScenario({
    foreignListener: false, startNewHost: true, newHostListener: false, extraNewHostListeners: [9230], readyHostPort: 19001,
  })
  assert.equal(inspectorOnly.operation.result, 'ok')
  assert.equal(inspectorOnly.operation.reason, 'ready-without-port', 'B13: stays ready-without-port when only non-web listener 9230 exists')
  assert.equal(inspectorOnly.operation.readyPort, null, 'B13: never fills readyPort with unrelated port 9230')
}
console.log('PASS B13: helper matches readyHostPort against host listeners instead of blindly picking 9230')

// V5-R1-helper-final-rename & V5-R1-legacy-protocol：ackPath 单写者与兼容旧宿主内嵌回执，并发窗口/终态互不覆盖
{
  const splitOk = await runHelperScenario({
    foreignListener: false, startNewHost: true, useAckFile: true, windowHandle: 4242, readyHostPort: 19001,
  })
  assert.equal(splitOk.operation.result, 'ok')
  assert.equal(splitOk.operation.phase, 'done')
  assert.equal(splitOk.operation.readyPort, 19001)
  assert.ok(Number.isFinite(splitOk.operation.windowMs) && splitOk.operation.windowMs >= 0, 'V5-R1: split ack preserves windowMs on op')
  assert.equal(splitOk.operation.clientReadyAt, undefined, 'V5-R1: helper never copies ack fields back into op-*.json')

  const legacyEmbedded = await runHelperScenario({
    foreignListener: false, startNewHost: true, useAckFile: false, windowHandle: 4242, readyHostPort: 19001,
  })
  assert.equal(legacyEmbedded.operation.result, 'ok', 'V5-R1-legacy-protocol: new helper accepts legacy embedded op receipt when ackPath absent')
  assert.ok(Number.isFinite(legacyEmbedded.operation.windowMs))
}
console.log('PASS V5-R1-helper-final-rename & V5-R1-legacy-protocol')

// V5-R1-async-window-error：watchWindowShown 异步失败不得触发未处理 rejection 或破坏终态
{
  const r = await runHelperScenario({
    foreignListener: false, startNewHost: true, useAckFile: true, windowProbeThrows: true,
  })
  assert.equal(r.operation.result, 'ok', 'V5-R1-async-window-error: async window probe failure leaves ok result intact')
  assert.equal(r.operation.windowMs, null)
  assert.equal(r.operation.windowProbe, 'timeout')
}
console.log('PASS V5-R1-async-window-error')

// V5-R1-terminal-error：start() catch 必须遵守终态保护，不能把已写入的 ok 覆盖成 unknown/helper-error，也不能覆写坏 JSON
{
  const runStartCatch = (initialOpRaw) => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-v5-start-catch-'))
    const handoffPath = join(dir, 'handoff.json')
    const opPath = join(dir, 'op-err-1.json')
    const logPath = join(dir, 'restart.log')
    writeFileSync(opPath, initialOpRaw, 'utf8')
    writeFileSync(handoffPath, JSON.stringify({ restartId: 'err-1' }), 'utf8')
    try {
      const files = new Map([[handoffPath, readFileSync(handoffPath, 'utf8')], [opPath, initialOpRaw], [logPath, '']])
      const fakeRequire = (spec) => {
        if (spec === 'node:child_process') return { execFile() {}, execFileSync() {}, spawn() {} }
        if (spec === 'node:net') return { connect() {} }
        if (spec === 'node:path') return win32
        if (spec === 'node:fs') return {
          readFileSync(f) {
            if (String(f) === opPath || String(f) === handoffPath) return files.get(String(f))
            const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e
          },
          writeFileSync(f, c) { files.set(String(f), String(c)) },
          renameSync(a, b) { files.set(String(b), files.get(String(a))); files.delete(String(a)) },
          unlinkSync(f) { files.delete(String(f)) },
          readdirSync() { return [] },
          existsSync: f => files.has(String(f)),
          mkdirSync() {},
          appendFileSync(f, c) { files.set(String(f), (files.get(String(f)) ?? '') + String(c)) },
        }
        return {}
      }
      const mod = { exports: {} }
      fakeRequire.main = mod
      const fakeProc = {
        argv: ['node', 'helper.cjs', handoffPath], pid: 777, ppid: 1, platform: 'win32', env: {},
        exitCode: 0, exit() { throw new Error('exit') }, kill() {},
      }
      const poison = {
        mainPid: 100, hostPid: 101, exe: 'C:\\DSH\\app.exe', restartId: 'err-1', profileId: 'p1', opPath, logPath,
        get restartLock() { throw new Error('boom-after-terminal') },
      }
      const makeCatchGlobals = (targetMod, req, filename) => ({
        require: req, __filename: filename, module: targetMod, exports: targetMod.exports,
        process: fakeProc, Buffer, Date, Promise, setTimeout, clearTimeout, queueMicrotask,
        JSON: { parse: (s) => (s === files.get(handoffPath) ? poison : JSON.parse(s)), stringify: JSON.stringify },
      })
      const sandboxRequire = Object.assign(makeLocalCjsLoader(helperPath, fakeRequire, makeCatchGlobals), { main: fakeRequire.main })
      vm.runInNewContext(helperSource, makeCatchGlobals(mod, sandboxRequire, helperPath))
      return new Promise((resolve) => setTimeout(() => resolve({ opRaw: files.get(opPath), exitCode: fakeProc.exitCode }), 30))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const okSeed = JSON.stringify({ schema: 1, id: 'err-1', profileId: 'p1', phase: 'done', result: 'ok', windowMs: 4200, stages: { readyWait: 1000 } })
  const resOk = await runStartCatch(okSeed)
  assert.equal(resOk.exitCode, 1)
  assert.equal(JSON.parse(resOk.opRaw).result, 'ok', 'V5-R1-terminal-error: start catch must never downgrade terminal ok to unknown')
  assert.equal(JSON.parse(resOk.opRaw).windowMs, 4200)
  const arrRes = await runStartCatch('[]')
  assert.equal(arrRes.opRaw, '[]', 'V5-R3: start catch preserves corrupt array JSON bytes without overwriting')
}
console.log('PASS V5-R1-terminal-error')

// V5-R3-invalid-record & V5-R3-legacy-record：异常操作记录全部在杀进程与拉起之前拒收并保留原字节；旧无 profileId 记录合法兼容
{
  const invalidPayloads = [
    ['syntax-error', '{not valid json'],
    ['array', '[]'],
    ['null', 'null'],
    ['string', '"hello"'],
    ['number', '42'],
    ['wrong-restartId', JSON.stringify({ schema: 1, id: 'other-id', profileId: 'engine-fixture', phase: 'scheduled', result: 'pending', stages: {} })],
    ['wrong-profileId', JSON.stringify({ schema: 1, id: 'restart-test-123', profileId: 'other-profile', phase: 'scheduled', result: 'pending', stages: {} })],
    ['bad-stages-type', JSON.stringify({ schema: 1, id: 'restart-test-123', profileId: 'engine-fixture', phase: 'scheduled', result: 'pending', stages: [] })],
    ['bad-id-type', JSON.stringify({ schema: 1, id: 999, profileId: 'engine-fixture', phase: 'scheduled', result: 'pending', stages: {} })],
  ]
  for (const [label, payload] of invalidPayloads) {
    const r = await runHelperScenario({ seedOpRaw: payload, withLock: true, foreignListener: false, startNewHost: true })
    assert.deepEqual(r.killed, [], `V5-R3(${label}): must not stop any process`)
    assert.equal(r.launchEnvs.length, 0, `V5-R3(${label}): must not launch any replacement`)
    assert.equal(r.rawOp, payload, `V5-R3(${label}): must preserve exact original bytes`)
    assert.equal(r.lockPresent, false, `V5-R3(${label}): lock must be released on abort`)
  }
  const legacyNoProfile = JSON.stringify({ schema: 1, id: 'restart-test-123', phase: 'scheduled', result: 'pending', stages: {} })
  const rLegacy = await runHelperScenario({ seedOpRaw: legacyNoProfile, foreignListener: false, startNewHost: true })
  assert.equal(rLegacy.operation.result, 'ok', 'V5-R3-legacy-record: valid record without profileId completes normally')
}
console.log('PASS V5-R3-invalid-record & V5-R3-legacy-record')

// V5-R2-directory-replacement & V5-R2-final-cancel：同名同大小同时间替换目录识别（dev/ino），及最终检查期间取消
{
  const root = mkdtempSync(join(tmpdir(), 'dsh-v5-r2-sweep-'))
  try {
    const startedAtMs = Date.now() + 10_000
    const now = startedAtMs + 60_000
    const snap = join(root, 'dsh-workspace-changes-swap')
    mkdirSync(snap)
    const filePath = join(snap, 'payload.txt')
    writeFileSync(filePath, 'abcd', 'utf8')
    const fixedTime = new Date(startedAtMs - 120_000)
    utimesSync(filePath, fixedTime, fixedTime)
    utimesSync(snap, fixedTime, fixedTime)

    const preview = await sweepOrphanSnapshots({ tempRoot: root, startedAtMs, minAgeMs: 0, now })
    assert.equal(preview.candidates.length, 1)

    rmSync(snap, { recursive: true, force: true })
    mkdirSync(snap)
    const swappedFile = join(snap, 'payload.txt')
    writeFileSync(swappedFile, 'wxyz', 'utf8')
    utimesSync(swappedFile, fixedTime, fixedTime)
    utimesSync(snap, fixedTime, fixedTime)

    const liveAfterSwap = lstatSync(snap)
    if (preview.candidates[0].identity?.ino && String(liveAfterSwap.ino) !== preview.candidates[0].identity.ino) {
      const attempt = await sweepOrphanSnapshots({
        tempRoot: root, startedAtMs, minAgeMs: 0, now, deleteCandidates: true, expectedCandidates: preview.candidates,
      })
      assert.deepEqual(attempt.removed, [], 'V5-R2-directory-replacement: swapped dir with new ino must not be deleted')
      assert.equal(attempt.skipReason, 'changed-since-preview')
      assert.equal(existsSync(snap), true)
    }

    const snapA = join(root, 'dsh-workspace-changes-cancel-a')
    const snapB = join(root, 'dsh-workspace-changes-cancel-b')
    mkdirSync(snapA); writeFileSync(join(snapA, 'f.txt'), 'aa', 'utf8')
    mkdirSync(snapB); writeFileSync(join(snapB, 'f.txt'), 'bb', 'utf8')
    const p2 = await sweepOrphanSnapshots({
      tempRoot: root, startedAtMs, minAgeMs: 0, now, statOf: async () => ({ isDirectory: () => true, birthtimeMs: 1, mtimeMs: 1 }),
    })
    let calls = 0
    const cancelDuringFinalTree = await sweepOrphanSnapshots({
      tempRoot: root, startedAtMs, minAgeMs: 0, now,
      statOf: async () => ({ isDirectory: () => true, birthtimeMs: 1, mtimeMs: 1 }),
      deleteCandidates: true, expectedCandidates: p2.candidates,
      shouldStop: () => { calls += 1; return calls > 25 },
    })
    assert.equal(cancelDuringFinalTree.partial, true, 'V5-R2-final-cancel: partial flag set on cancel')
    assert.ok(cancelDuringFinalTree.skipped.every(s => s.reason !== 'remove-failed'), 'V5-R2-final-cancel: skipped unattempted dirs are cancelled, not remove-failed')
    if (cancelDuringFinalTree.removed.length === 0) {
      assert.equal(cancelDuringFinalTree.skipReason, 'cancelled')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
console.log('PASS V5-R2-directory-replacement & V5-R2-final-cancel')

// V51-F03-new-protocol-port-matching：新协议缺/空 readyHostPort 绝不回退 candidates[0] 误选 9230；迟到 clientReady 可补写端口；旧协议兼容保留
{
  const okRealPort = await runHelperScenario({
    foreignListener: false, startNewHost: true, useAckFile: true, extraNewHostListeners: [9230], readyHostPort: 19001,
  })
  assert.equal(okRealPort.operation.result, 'ok')
  assert.equal(okRealPort.operation.readyPort, 19001)

  const okReversed = await runHelperScenario({
    foreignListener: false, startNewHost: true, useAckFile: true, extraNewHostListeners: [9230], listenerOrderReversed: true, readyHostPort: 19001,
  })
  assert.equal(okReversed.operation.readyPort, 19001, 'V51-F03: reversed listener order matches 19001')

  for (const [label, unsetPort] of [['null', null], ['undefined', undefined]]) {
    const res = await runHelperScenario({
      foreignListener: false, startNewHost: true, useAckFile: true, extraNewHostListeners: [9230], readyHostPort: unsetPort,
    })
    assert.equal(res.operation.result, 'ok', `V51-F03(${label}): missing web port still succeeds`)
    assert.equal(res.operation.reason, 'ready-without-port', `V51-F03(${label}): uses ready-without-port`)
    assert.equal(res.operation.readyPort, null, `V51-F03(${label}): must never select 9230 inspector from candidates[0]`)
  }

  const inspectorOnlyAck = await runHelperScenario({
    foreignListener: false, startNewHost: true, useAckFile: true, newHostListener: false, extraNewHostListeners: [9230], readyHostPort: 19001,
  })
  assert.equal(inspectorOnlyAck.operation.result, 'ok')
  assert.equal(inspectorOnlyAck.operation.reason, 'ready-without-port')
  assert.equal(inspectorOnlyAck.operation.readyPort, null, 'V51-F03: inspector-only never selected under ack protocol')

  // Delayed port backfill when startup readyHostPort was null and clientReady backfills 19001
  const delayed = await runHelperScenario({
    foreignListener: false, startNewHost: true, useAckFile: true, extraNewHostListeners: [9230], readyHostPort: null,
    portRelistenTimeoutMs: 1200,
    delayedHostPortBackfill: { onRead: 3, port: 19001 },
  })
  assert.equal(delayed.operation.result, 'ok')
  assert.equal(delayed.operation.readyPort, 19001, 'V51-F03: clientReady backfilled port is matched on next poll without picking 9230')

  // Legacy host compatibility (no ackPath, no ackProtocol, no readyHostPort key) preserves fallback
  const legacyNoPortField = await runHelperScenario({
    foreignListener: false, startNewHost: true, useAckFile: false, readyHostPort: undefined,
  })
  assert.equal(legacyNoPortField.operation.result, 'ok')
  assert.equal(legacyNoPortField.operation.readyPort, 19001, 'V51-F03: legacy host without port field preserves compatibility')
}
console.log('PASS V51-F03-new-protocol-port-matching')

// V51-F04-helper-ack-validation：helper.cjs 纯函数严格区分子回执读取与完整升级证据，并保住 explicit null readyHostPort
{
  const hMod = createRequire(import.meta.url)(helperPath)
  const baseMs = Date.now()
  const startIso = new Date(baseMs - 10_000).toISOString()
  const opBase = {
    schema: 1, id: 'p4-op', profileId: 'prof-1', hostPid: 100, pid: 102, ackProtocol: 2,
    phase: 'unknown', result: 'unknown', reason: 'ready-unconfirmed', helperVerified: true, relaunchAlive: true,
    startedAt: startIso, updatedAt: new Date(baseMs - 5_000).toISOString(), stages: {},
  }

  // Partial boot ack with readyHostPort: null stays readable AND retains explicit null without dropping to undefined
  const builtNull = hMod.buildHostAckRecord(null, {
    id: 'p4-op', profileId: 'prof-1', readyHostPid: 301, hostReadyAt: new Date(baseMs - 4_000).toISOString(), readyHostPort: null,
  })
  assert.equal(builtNull.conflict, false)
  assert.equal(builtNull.next.ackProtocol, 2)
  assert.equal(builtNull.next.readyHostPort, null)
  const partialCheck = hMod.validateAckRecord(builtNull.next, { expectedId: 'p4-op', expectedProfileId: 'prof-1' })
  assert.equal(partialCheck.ok, true, 'V51-F04: partial host boot ack with readyHostPid is readable')
  const projPartial = hMod.projectOpWithAck(opBase, builtNull.next)
  assert.equal(projPartial.result, 'unknown', 'V51-F04: partial boot ack without clientReadyAt stays unknown')
  assert.equal(projPartial.readyHostPort, null, 'V51-F04: projectOpWithAck preserves explicit null readyHostPort')

  // Reject ack with clientReadyAt lacking readyHostPid & reject backdated hostReadyAt
  const noPidCheck = hMod.validateAckRecord({
    schema: 1, id: 'p4-op', profileId: 'prof-1',
    hostReadyAt: new Date(baseMs - 4_000).toISOString(),
    clientReadyAt: new Date(baseMs - 3_000).toISOString(),
  }, { expectedId: 'p4-op', expectedProfileId: 'prof-1' })
  assert.equal(noPidCheck.ok, false)
  assert.equal(noPidCheck.reason, 'missing-host-pid')
  assert.equal(hMod.projectOpWithAck(opBase, {
    schema: 1, id: 'p4-op', profileId: 'prof-1',
    hostReadyAt: new Date(baseMs - 4_000).toISOString(), clientReadyAt: new Date(baseMs - 3_000).toISOString(),
  }).result, 'unknown')
  assert.equal(hMod.projectOpWithAck(opBase, {
    schema: 1, id: 'p4-op', profileId: 'prof-1', readyHostPid: 301,
    hostReadyAt: new Date(baseMs - 3_600_000).toISOString(), clientReadyAt: new Date(baseMs - 3_599_000).toISOString(),
  }).result, 'unknown')
}
console.log('PASS V51-F04-helper-ack-validation')

// V52-P101：关停前目标身份局部复核（18 类场景：无关行缺字段不连坐、单次瞬态 unknown 重试、different 绝不重试绕过、其余调用方仍严格整表）
{
  const neverKilledForeign = (r) => {
    assert.ok(!r.killed.includes(200) && !r.killed.includes(201), 'P1-01: foreign profile PIDs must never be killed')
    assert.ok(!r.taskkillCalls.includes(200) && !r.taskkillCalls.includes(201), 'P1-01: foreign profile PIDs must never reach taskkill')
  }

  // 1) 完整进程表正常重启 + 正常路径查询次数与预算无退化
  const normal = await runHelperScenario({ foreignPath: targetExe, foreignListener: false, startNewHost: true, useAckFile: true, readyHostPort: 19001 })
  assert.equal(normal.operation.result, 'ok')
  assert.ok(normal.killed.includes(100))
  assert.ok(normal.cimReads <= 3, `V52-P101: normal path does zero extra CIM retries (got ${normal.cimReads})`)
  neverKilledForeign(normal)

  // 2) 双实例（同 exe 同路径）+ 无关进程 201 缺 ExecutablePath
  const foreignNoPath = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true, useAckFile: true, readyHostPort: 19001,
    onCimCall: ({ cimReads, result }) => {
      if (cimReads === 2) result.find((e) => e.ProcessId === 201).ExecutablePath = null
    },
  })
  assert.equal(foreignNoPath.operation.result, 'ok', 'V52-P101: unrelated null ExecutablePath must not abort verified shutdown')
  assert.ok(foreignNoPath.killed.includes(100))
  assert.equal(foreignNoPath.cimReads, 3, 'V52-P101: unrelated incomplete row triggers zero extra kill retries')
  assert.ok(foreignNoPath.notes.some((n) => n.includes('ignored 1 incomplete unrelated row(s); missing=path')))
  neverKilledForeign(foreignNoPath)

  // 3) 双实例（同 exe 同路径）+ 无关进程 201 缺 CreatedAt + 无关同名同路径进程绝不被操作
  const foreignNoCreated = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true, useAckFile: true, readyHostPort: 19001,
    onCimCall: ({ cimReads, result }) => {
      if (cimReads === 2) delete result.find((e) => e.ProcessId === 201).CreatedAt
    },
  })
  assert.equal(foreignNoCreated.operation.result, 'ok', 'V52-P101: unrelated missing CreatedAt must not abort verified shutdown')
  assert.ok(foreignNoCreated.killed.includes(100))
  assert.ok(foreignNoCreated.notes.some((n) => n.includes('missing=createdAt')))
  neverKilledForeign(foreignNoCreated)

  // 4-6) 目标身份变更：CreatedAt / ParentProcessId / ExecutablePath 变化 → 立即拒绝且绝不重试绕过
  for (const [label, mutate] of [
    ['createdAt', (row, clock) => { row.CreatedAt = new Date(clock + 9000).toISOString() }],
    ['parentPid', (row) => { row.ParentProcessId = 999 }],
    ['path', (row) => { row.ExecutablePath = 'D:\\Hijack\\app.exe' }],
  ]) {
    const res = await runHelperScenario({
      foreignPath: targetExe, foreignListener: false, startNewHost: true, useAckFile: true,
      onCimCall: ({ cimReads, result, clock }) => {
        // Attempt 2 (=cimReads 2) mutates target to different; Attempt 3 would restore match -> MUST NOT retry!
        if (cimReads === 2) mutate(result.find((e) => e.ProcessId === 100), clock)
      },
    })
    assert.equal(res.operation.result, 'failed', `V52-P101(${label}): target identity change refuses shutdown`)
    assert.equal(res.operation.reason, 'identity-changed')
    assert.deepEqual(res.killed, [], `V52-P101(${label}): never kills mismatched process`)
    assert.deepEqual(res.taskkillCalls, [])
    assert.equal(res.cimReads, 2, `V52-P101(${label}): explicit different never retries to bypass refusal`)
    assert.ok(res.notes.some((n) => n.includes('refusing: main process identity is different (identity-mismatch)')))
    neverKilledForeign(res)
  }

  // 7) 目标自身身份字段缺失（连续缺少路径/创建时间）→ 拒绝、无路径/PID泄露
  const targetMissing = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true,
    onCimCall: ({ cimReads, result }) => {
      if (cimReads >= 2) result.find((e) => e.ProcessId === 100).ExecutablePath = null
    },
  })
  assert.equal(targetMissing.operation.result, 'failed')
  assert.equal(targetMissing.operation.reason, 'identity-changed')
  assert.deepEqual(targetMissing.killed, [])
  assert.equal(targetMissing.cimReads, 3, 'V52-P101: persistent unknown tries at most 1 bounded retry (verify + 2 kill attempts)')
  assert.ok(targetMissing.notes.some((n) => n.includes('target-incomplete') && n.includes('missing=path')))
  neverKilledForeign(targetMissing)

  // 8) 目标行缺失于非空表（只有 200/201 在表）但 PID 100 仍存活 → row-missing-but-pid-alive 拒绝
  const targetMissingPidAlive = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true,
    onCimCall: ({ cimReads, result }) => {
      if (cimReads >= 2) return JSON.stringify(result.filter((e) => e.ProcessId !== 100))
    },
  })
  assert.equal(targetMissingPidAlive.operation.result, 'failed')
  assert.equal(targetMissingPidAlive.operation.reason, 'identity-changed')
  assert.deepEqual(targetMissingPidAlive.killed, [])
  assert.ok(targetMissingPidAlive.notes.some((n) => n.includes('row-missing-but-pid-alive')))
  neverKilledForeign(targetMissingPidAlive)

  // 9-10) 空表 + ESRCH vs 空表 + EPERM
  const esrchEmptyCase = await runHelperScenario({ foreignPath: targetExe, foreignListener: false, startNewHost: true, disappearBeforeKill: true, killTableEmpty: true })
  assert.equal(esrchEmptyCase.operation.result, 'ok')
  assert.deepEqual(esrchEmptyCase.taskkillCalls, [])
  const epermEmptyCase = await runHelperScenario({ foreignPath: targetExe, foreignListener: false, startNewHost: true, disappearBeforeKill: true, killTableEmpty: true, probeKillErrors: { 100: 'EPERM' } })
  assert.equal(epermEmptyCase.operation.result, 'failed')
  assert.equal(epermEmptyCase.operation.reason, 'identity-changed')
  assert.ok(epermEmptyCase.notes.some((n) => n.includes('pid-unverifiable')))

  // 11) 查询异常、超时、无效 JSON 分别精确落入对应脱敏分类并拒绝
  for (const [label, expectedCat, action] of [
    ['exec-failed', 'query-failed', () => { throw Object.assign(new Error('pwsh blocked by av'), { code: 'EACCES' }) }],
    ['timeout', 'query-timeout', () => { throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT', killed: true }) }],
    ['invalid-json', 'parse-failed', () => '{broken json'],
  ]) {
    const errRes = await runHelperScenario({
      foreignPath: targetExe, foreignListener: false, startNewHost: true,
      onCimCall: ({ cimReads }) => { if (cimReads >= 2) return action() },
    })
    assert.equal(errRes.operation.result, 'failed', `V52-P101(${label}) refuses cleanly`)
    assert.equal(errRes.operation.reason, 'identity-changed')
    assert.deepEqual(errRes.killed, [])
    assert.ok(errRes.notes.some((n) => n.includes(expectedCat)), `V52-P101(${label}) emits sanitized category ${expectedCat}`)
  }

  // 12) 首次瞬态 unknown（例如首个查询报错/目标缺字段）随后一次重查恢复 → 正常通过且不误杀异构进程
  const transientRecover = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true, useAckFile: true, readyHostPort: 19001,
    onCimCall: ({ cimReads, result }) => {
      if (cimReads === 2) delete result.find((e) => e.ProcessId === 100).CreatedAt
    },
  })
  assert.equal(transientRecover.operation.result, 'ok', 'V52-P101: single transient unknown recovers on bounded retry')
  assert.ok(transientRecover.killed.includes(100))
  assert.ok(transientRecover.notes.some((n) => n.includes('recovered on retry (first=target-incomplete)')))
  neverKilledForeign(transientRecover)

  // 13) 全局严格契约与其余调用方未被削弱：
  // 13a) queryApplicationProcesses 本身遇任意行缺字段仍返回 null（verify / newTree / Cookie 检查延续严格整表）
  const verifyStrict = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true,
    onCimCall: ({ cimReads, result }) => {
      if (cimReads === 1) delete result.find((e) => e.ProcessId === 201).CreatedAt
    },
  })
  assert.equal(verifyStrict.operation.result, 'failed')
  assert.equal(verifyStrict.operation.reason, 'identity-unproven', 'V52-P101: initial verify/hostTreeOf STILL rejects incomplete foreign row')
  assert.deepEqual(verifyStrict.killed, [])

  // 13b) Cookie 检查在旧进程后代退出核对阶段遇无关/残留行缺字段仍严格 blocked=true，不碰 Cookie DB
  const cookieStrict = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true, useAckFile: true, readyHostPort: 19001,
    authCookieFailure: 'delete',
    onCimCall: ({ cimReads, result }) => {
      if (cimReads === 3) {
        result.push({ ProcessId: 888, ParentProcessId: 101, ExecutablePath: targetExe, CommandLine: 'app.exe', CreatedAt: null })
      }
    },
  })
  assert.equal(cookieStrict.cookieHealth?.reason, 'old-instance-running', 'V52-P101: authCookie check stays strict when remaining table has incomplete row')

  // 13c) 直调 queryApplicationProcesses 在存在残缺无关行时仍严格返回 null；verifyTargetProcessForShutdown 遇重复 PID 判 ambiguous-pid 拒绝
  const strictProbeRes = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true,
    onCimCall: ({ cimReads, result }) => {
      if (cimReads >= 2) delete result.find((e) => e.ProcessId === 201)?.CreatedAt
    },
  })
  assert.equal(strictProbeRes.cimReadResult, null, 'V52-P101: queryApplicationProcesses remains strict whole-table contract')
  const hModDirect = createRequire(import.meta.url)(helperPath)
  const expectedTarget = { pid: 100, parentPid: 1, path: targetExe, createdAt: new Date(Date.now() - 10_000).toISOString() }
  const ambiguous = hModDirect.verifyTargetProcessForShutdown('app.exe', expectedTarget, {
    queryFn: () => ({ ok: true, rows: [expectedTarget, { ...expectedTarget }], category: 'ok', incompleteRows: 0, missingFields: [] }),
  })
  assert.equal(ambiguous.state, 'unknown')
  assert.equal(ambiguous.category, 'ambiguous-pid', 'V52-P101: duplicate target PID is rejected cleanly')
}
console.log('PASS V52-P101-helper-identity-recheck')

// V52-P102 & V52-P201：无客户端回执时减少冗余 netstat 派生并精确日志；F03 补充端口归属错误与仅宿主回执共现 9230 断言
{
  const hostOnly9230 = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true, hostOnlyReady: true, acknowledgeRecovery: false, useAckFile: true,
    extraNewHostListeners: [9230], newHostListener: true, readyHostPort: 19001, windowHandle: 4177, windowForeground: true, portRelistenTimeoutMs: 40,
  })
  assert.equal(hostOnly9230.operation.result, 'ok')
  assert.equal(hostOnly9230.operation.reason, 'ready-host-only', 'V52-P201: host-only with 9230 stays ready-host-only')
  assert.ok(hostOnly9230.operation.readyPort == null, 'V52-P201: ready-host-only must never select 9230 or set readyPort')
  assert.equal(hostOnly9230.cimReads, 2, 'V52-P102: zero CIM polling while clientReceipt is absent')
  assert.equal(hostOnly9230.netstatCalls, 1, 'V52-P102: probes netstat at most once per unacked loop once tableReadable=true')
  // 2026-12-17：宿主已就绪 + 窗口出现 + 进程存活时不再等满回执窗口（原先是超时兜底），
  // 所以这里不再有 relisten/grace 超时日志，而是提前结案那一句。
  assert.ok(hostOnly9230.notes.some((l) => l.includes('concluding success without the client receipt (early')), 'V52-P102: early host-only conclusion is logged')

  const foreignOwnedReportedPort = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true, useAckFile: true,
    extraNewHostListeners: [9230], newHostListener: true, newHostListenerPid: 999, readyHostPort: 19001, portRelistenTimeoutMs: 40,
  })
  assert.equal(foreignOwnedReportedPort.operation.result, 'ok')
  assert.equal(foreignOwnedReportedPort.operation.reason, 'ready-without-port', 'V52-P201: wrong-owner reported port stays conservative ready-without-port')
  assert.equal(foreignOwnedReportedPort.operation.readyPort, null, 'V52-P201: wrong port owner rejects both 19001 and serving 9230')
}
console.log('PASS V52-P102-helper & V52-P201-f03-audit')

// V521-F01：明确身份冲突与字段缺失同时出现时，优先拒绝（identity-mismatch），不得因缺字段触发重试掩盖冲突
{
  const neverKilledForeign = (r) => {
    assert.ok(!r.killed.includes(200) && !r.killed.includes(201), 'V521-F01: foreign profile PIDs must never be killed')
    assert.ok(!r.taskkillCalls.includes(200) && !r.taskkillCalls.includes(201), 'V521-F01: foreign profile PIDs must never reach taskkill')
  }
  const hModDirect = createRequire(import.meta.url)(helperPath)
  const expectedTarget = { pid: 100, parentPid: 1, path: targetExe, createdAt: new Date(Date.now() - 10_000).toISOString() }

  // 1-4) 单行目标同时出现「明确字段冲突 + 另一字段缺失」，第 3 次 CIM 恢复正常以验证绝不会触发重试绕过
  const f01Combos = [
    ['createdAt-changed+path-null', (row, clock) => { row.CreatedAt = new Date(clock + 9000).toISOString(); row.ExecutablePath = null }, 'createdAt'],
    ['createdAt-changed+parentPid-null', (row, clock) => { row.CreatedAt = new Date(clock + 9000).toISOString(); row.ParentProcessId = null }, 'createdAt'],
    ['path-changed+createdAt-null', (row) => { row.ExecutablePath = 'D:\\Hijack\\app.exe'; row.CreatedAt = null }, 'path'],
    ['parentPid-changed+createdAt-null', (row) => { row.ParentProcessId = 999; row.CreatedAt = null }, 'parentPid'],
  ]
  for (const [label, mutate, conflictField] of f01Combos) {
    const res = await runHelperScenario({
      foreignPath: targetExe, foreignListener: false, startNewHost: true, useAckFile: true, readyHostPort: 19001,
      onCimCall: ({ cimReads, result, clock }) => {
        if (cimReads === 2) mutate(result.find((e) => e.ProcessId === 100), clock)
      },
    })
    assert.equal(res.operation.result, 'failed', `V521-F01(${label}): conflict+missing must refuse shutdown`)
    assert.equal(res.operation.reason, 'identity-changed', `V521-F01(${label}): reason must be identity-changed`)
    assert.deepEqual(res.taskkillCalls, [], `V521-F01(${label}): taskkillCalls must remain empty`)
    assert.deepEqual(res.killed, [], `V521-F01(${label}): must never kill`)
    assert.equal(res.cimReads, 2, `V521-F01(${label}): must reject immediately without retrying CIM`)
    assert.ok(res.notes.some((n) => n.includes('refusing: main process identity is different (identity-mismatch)') && n.includes(`conflicted=${conflictField}`)), `V521-F01(${label}): emits identity-mismatch + conflicted=${conflictField}`)
    neverKilledForeign(res)
  }

  // 5) 重复目标 PID 且至少一条与预期冲突 → 直接拒绝，绝不重试绕过
  const dupConflict = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true, useAckFile: true, readyHostPort: 19001,
    onCimCall: ({ cimReads, result, clock }) => {
      if (cimReads === 2) {
        const clean = result.find((e) => e.ProcessId === 100)
        result.push({ ...clean, ParentProcessId: 999, CreatedAt: new Date(clock + 9000).toISOString() })
      }
    },
  })
  assert.equal(dupConflict.operation.result, 'failed', 'V521-F01(dup-pid-conflict): must refuse shutdown')
  assert.equal(dupConflict.operation.reason, 'identity-changed')
  assert.deepEqual(dupConflict.taskkillCalls, [], 'V521-F01(dup-pid-conflict): taskkillCalls must be empty')
  assert.deepEqual(dupConflict.killed, [])
  assert.equal(dupConflict.cimReads, 2, 'V521-F01(dup-pid-conflict): must reject immediately without retrying')
  assert.ok(dupConflict.notes.some((n) => n.includes('refusing: main process identity is different (identity-mismatch)')))
  neverKilledForeign(dupConflict)

  // 直接单元测试：conflict+missing 与无冲突重复 PID 区分
  let unitQueries = 0
  const conflictAndMissingDirect = hModDirect.verifyTargetProcessForShutdown('app.exe', expectedTarget, {
    queryFn: () => {
      unitQueries += 1
      return {
        ok: true,
        rows: [{ pid: 100, parentPid: 1, path: null, createdAt: new Date(Date.now() + 9000).toISOString() }],
        category: 'incomplete-rows-ignored',
        incompleteRows: 1,
        missingFields: ['path'],
      }
    },
  })
  assert.equal(conflictAndMissingDirect.state, 'different')
  assert.equal(conflictAndMissingDirect.category, 'identity-mismatch')
  assert.equal(conflictAndMissingDirect.retries, 0)
  assert.equal(unitQueries, 1, 'V521-F01(direct): conflict+missing never calls second query')

  // 正向对照：单纯缺字段（无冲突）仍可经单次有界重试恢复；无关行缺字段仍放行；无冲突重复 PID 仍判 ambiguous-pid
  const pureMissingRecover = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true, useAckFile: true, readyHostPort: 19001,
    onCimCall: ({ cimReads, result }) => {
      if (cimReads === 2) result.find((e) => e.ProcessId === 100).ExecutablePath = null
    },
  })
  assert.equal(pureMissingRecover.operation.result, 'ok', 'V521-F01(control-pure-missing): single missing field recovers on bounded retry')
  assert.ok(pureMissingRecover.killed.includes(100))
  neverKilledForeign(pureMissingRecover)

  const unrelatedStillOk = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true, useAckFile: true, readyHostPort: 19001,
    onCimCall: ({ cimReads, result }) => {
      if (cimReads === 2) result.find((e) => e.ProcessId === 201).ExecutablePath = null
    },
  })
  assert.equal(unrelatedStillOk.operation.result, 'ok', 'V521-F01(control-unrelated-missing): unrelated incomplete row does not block shutdown')
  neverKilledForeign(unrelatedStillOk)

  const dupNoConflict = hModDirect.verifyTargetProcessForShutdown('app.exe', expectedTarget, {
    queryFn: () => ({ ok: true, rows: [expectedTarget, { ...expectedTarget }], category: 'ok', incompleteRows: 0, missingFields: [] }),
  })
  assert.equal(dupNoConflict.state, 'unknown')
  assert.equal(dupNoConflict.category, 'ambiguous-pid', 'V521-F01(control-dup-no-conflict): preserves ambiguous-pid when duplicate rows match')
}
console.log('PASS V521-F01-conflict-precedence')

// V521-F02：无客户端回执且 netstat 持续失败时的有界退避探测与实时重查保障
{
  // 1) 无回执且 netstat 正常（完整 35000ms 窗口）：仅 1 次 netstat
  const unackedNormal = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true, hostOnlyReady: true, acknowledgeRecovery: false, useAckFile: true,
    readyHostPort: 19001, windowHandle: 4177, windowForeground: true, portRelistenTimeoutMs: 35000,
  })
  assert.equal(unackedNormal.operation.result, 'ok')
  assert.equal(unackedNormal.operation.reason, 'ready-host-only')
  assert.equal(unackedNormal.netstatCalls, 1, 'V521-F02(normal): healthy netstat runs once while unacked')
  assert.equal(unackedNormal.cimReads, 2)

  // 2a) 无回执且 netstat 持续失败（35000ms 主等待）：有界退避 ≤ 4 次（不再 175 次），window+hostOnly 仍成功
  const unackedContFailHostOnly = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true, hostOnlyReady: true, acknowledgeRecovery: false, useAckFile: true,
    readyHostPort: 19001, windowHandle: 4177, windowForeground: true, portRelistenTimeoutMs: 35000,
    onNetstat: () => { throw Object.assign(new Error('netstat disabled'), { code: 'EPERM' }) },
  })
  assert.equal(unackedContFailHostOnly.operation.result, 'ok')
  assert.equal(unackedContFailHostOnly.operation.reason, 'ready-host-only')
  assert.ok(unackedContFailHostOnly.netstatCalls >= 1 && unackedContFailHostOnly.netstatCalls <= 4, `V521-F02(cont-fail-hostOnly): expected <=4 netstat calls, got ${unackedContFailHostOnly.netstatCalls}`)
  assert.equal(unackedContFailHostOnly.cimReads, 2)

  // 2b) 无回执无窗且 netstat 持续失败（35000ms）：有界 ≤ 4 次，保留 ready-unverifiable
  const unackedContFailUnverifiable = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true, hostOnlyReady: false, acknowledgeRecovery: false, useAckFile: true,
    windowHandle: 0, portRelistenTimeoutMs: 35000,
    onNetstat: () => { throw Object.assign(new Error('netstat disabled'), { code: 'EPERM' }) },
  })
  assert.equal(unackedContFailUnverifiable.operation.result, 'unknown')
  assert.equal(unackedContFailUnverifiable.operation.reason, 'ready-unverifiable', 'V521-F02: preserves ready-unverifiable when netstat stays unreadable')
  assert.ok(unackedContFailUnverifiable.netstatCalls >= 1 && unackedContFailUnverifiable.netstatCalls <= 4, `V521-F02(cont-fail-unverifiable): expected <=4 netstat calls, got ${unackedContFailUnverifiable.netstatCalls}`)
  assert.equal(unackedContFailUnverifiable.cimReads, 2)

  // 3) 首次 netstat 失败，随后退避重试恢复 → 转 ready-unconfirmed 且停在 2 次
  const firstFailRecover = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true, hostOnlyReady: false, acknowledgeRecovery: false, useAckFile: true,
    windowHandle: 0, portRelistenTimeoutMs: 2500,
    onNetstat: ({ netstatCalls }) => {
      if (netstatCalls === 1) throw Object.assign(new Error('transient netstat error'), { code: 'EIO' })
    },
  })
  assert.equal(firstFailRecover.operation.result, 'unknown')
  assert.equal(firstFailRecover.operation.reason, 'ready-unconfirmed', 'V521-F02(first-fail-recover): transitions from unverifiable to ready-unconfirmed once netstat recovers')
  assert.equal(firstFailRecover.netstatCalls, 2, 'V521-F02(first-fail-recover): stops unacked probes once tableReadable flips true')

  // 4a) 初始 netstat 失败后，客户端完整回执到达且监听表已可读 → 实时重查选中真实 Web 端口（跳过 9230）
  let injectedAfterFail = false
  const failThenReceipt = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true, hostOnlyReady: true, acknowledgeRecovery: false, useAckFile: true,
    extraNewHostListeners: [9230], newHostListener: true, portRelistenTimeoutMs: 1200,
    onNetstat: ({ netstatCalls }) => {
      if (netstatCalls === 1) throw Object.assign(new Error('transient netstat error'), { code: 'EIO' })
    },
    onAckRead: ({ operationFiles, ackPath, clock, netstatCalls }) => {
      if (!injectedAfterFail && netstatCalls >= 1) {
        injectedAfterFail = true
        const cur = JSON.parse(operationFiles.get(ackPath))
        operationFiles.set(ackPath, JSON.stringify({ ...cur, readyHostPort: 19001, clientReadyAt: new Date(clock).toISOString() }))
      }
    },
  })
  assert.equal(failThenReceipt.operation.result, 'ok')
  assert.equal(failThenReceipt.operation.reason, null)
  assert.equal(failThenReceipt.operation.readyPort, 19001, 'V521-F02(fail-then-receipt): live netstat re-probe ignores 9230 and picks 19001')
  assert.ok(failThenReceipt.netstatCalls >= 2)

  // 4b) 初始无回执时 netstat 曾可读但尚无 Web 端口；随后回执与端口同时就绪 → 绝不复用早期空快照，必须实时重查命中 19001
  let emptyProbeDone = false
  const staleSnapshotGuard = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true, hostOnlyReady: true, acknowledgeRecovery: false, useAckFile: true,
    newHostListener: false, portRelistenTimeoutMs: 1200,
    onAckRead: ({ operationFiles, ackPath, clock, netstatCalls, listeners }) => {
      if (netstatCalls >= 1 && !emptyProbeDone) {
        emptyProbeDone = true
        listeners.set(9230, 301)
        listeners.set(19001, 301)
        const cur = JSON.parse(operationFiles.get(ackPath))
        operationFiles.set(ackPath, JSON.stringify({ ...cur, readyHostPort: 19001, clientReadyAt: new Date(clock).toISOString() }))
      }
    },
  })
  assert.equal(staleSnapshotGuard.operation.result, 'ok')
  assert.equal(staleSnapshotGuard.operation.reason, null)
  assert.equal(staleSnapshotGuard.operation.readyPort, 19001, 'V521-F02(no-stale-snapshot): never relies on earlier tableReadable probe')
  assert.ok(staleSnapshotGuard.netstatCalls >= 2)

  // 5) 已取得完整回执但监听表持续不可读 → 保守判 ok/ready-without-port（绝不误判失败或伪造端口）
  const ackedUnreadable = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true, acknowledgeRecovery: true, useAckFile: true,
    readyHostPort: 19001, windowHandle: null, portRelistenTimeoutMs: 100,
    onNetstat: () => { throw Object.assign(new Error('netstat permanently blocked'), { code: 'EACCES' }) },
  })
  assert.equal(ackedUnreadable.operation.result, 'ok', 'V521-F02(acked-unreadable): completes as ok via client receipt even when netstat stays unreadable')
  assert.equal(ackedUnreadable.operation.reason, 'ready-without-port')
  assert.equal(ackedUnreadable.operation.readyPort, null)

  // 6) 9230 在真实端口之前出现 + 完整回执 → readyPort 精准选中 19001
  const coexisting9230Before = await runHelperScenario({
    foreignPath: targetExe, foreignListener: false, startNewHost: true, acknowledgeRecovery: true, useAckFile: true,
    extraNewHostListeners: [9230], listenerOrderReversed: false, newHostListener: true, readyHostPort: 19001, portRelistenTimeoutMs: 40,
  })
  assert.equal(coexisting9230Before.operation.result, 'ok')
  assert.equal(coexisting9230Before.operation.reason, null)
  assert.equal(coexisting9230Before.operation.readyPort, 19001, 'V521-F02(9230-before-19001): selects real Web port 19001 over 9230')
}
console.log('PASS V521-F02-netstat-backoff')
