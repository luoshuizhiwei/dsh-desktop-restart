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

function makeProcess(pid, parentPid, path, createdAt, commandLine = 'app.exe') {
  return { pid, parentPid, path, createdAt: new Date(createdAt).toISOString(), commandLine }
}

function runHelperScenario({ foreignPath = targetExe, foreignListener = true, startNewHost = false, hostOnlyReady = false, handoffPort = 18000, failOperationWrite = false, failLaunchWrite = false, failIdentityWrite = false, incompleteCim = false, legacyHandoff = false, notifications = false, authCookieFailure = false, acknowledgeRecovery = true, keepOldHost = false, disappearBeforeKill = false, opReadError = null, missingOp = false, finalWriteFailure = false, withLock = false, throwCore = false, badHandoff = false, privateExe = false, newHostListener = true, extraNewHostListeners = null, readyHostPort = undefined, incompleteNewHostRow = false, windowHandle = null, windowForeground = false, relaunchGoneAfterVerify = false, relaunchLogPath = '', relaunchSpawnThrows = false, relaunchAttempts = 1, captureChildOutput = false, taskkillFails = false, reuseMainAtKill = false, killReadIncomplete = false, killTableEmpty = false, receiptDuringProbe = false, probeClockAdvanceMs = 0, probeKillErrors = null, systemProxy = null, stopOnly = false, redactHandoff = false, onOpRead = null } = {}) {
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
  const operationFiles = new Map()
  const opPath = 'C:\\virtual\\desktop-restart\\op-restart-test-123.json'
  operationFiles.set(opPath, JSON.stringify({ id: 'restart-test-123', schema: 1, phase: 'scheduled', result: 'pending', pid: null, hostPid: 101, startedAt: new Date(clock).toISOString(), stages: {} }))
  const originalOp = operationFiles.get(opPath)
  if (missingOp) operationFiles.delete(opPath)
  if (opReadError === 'json') operationFiles.set(opPath, '{broken json')
  const lockPath='C:\\virtual\\restart.lock'
  if (withLock) operationFiles.set(lockPath,JSON.stringify({pid:101,token:'restart-test-123',at:new Date(clock).toISOString()}))
  const listeners = new Map()
  if (foreignListener) listeners.set(18000, 201)
  if (Array.isArray(extraNewHostListeners)) for (const p of extraNewHostListeners) listeners.set(p, 301)
  if (startNewHost) listeners.set(19001, 301)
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
          if(acknowledgeRecovery) {
            const previous=JSON.parse(operationFiles.get(opPath))
            operationFiles.set(opPath,JSON.stringify({...previous,profileId:'engine-fixture',readyHostPid:301,...(readyHostPort !== undefined ? {readyHostPort} : {}),hostReadyAt:new Date(launchedAt).toISOString(),clientReadyAt:new Date(launchedAt).toISOString()}))
            // 2026-11-03 issue #4：回执齐全但 netstat 里查不到新宿主监听项
            //（真机 06:38 那次：hostReadyPid 活着、clientReadyAt 有值、readyPort 空）。
            if (!newHostListener) listeners.delete(19001)
          } else if (hostOnlyReady) {
            // 2026-12-08 真机形态：新宿主已写 hostReadyAt，页面还没挂载（大会话恢复时
            // 会拖到 50 秒以上）→ 只有宿主回执、没有 clientReadyAt。
            const previous=JSON.parse(operationFiles.get(opPath))
            operationFiles.set(opPath,JSON.stringify({...previous,profileId:'engine-fixture',readyHostPid:301,hostReadyAt:new Date(launchedAt).toISOString()}))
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
  vm.runInNewContext(helperSource, {
    require: fakeRequire,
    __filename: helperPath,
    module,
    exports: module.exports,
    process: fakeProcess,
    Buffer,
    Date: fakeDate,
    Promise,
    setTimeout(callback, ms) { if(ms===8000){if(authCookieFailure==='timeout'||authCookieFailure==='terminate-fails')queueMicrotask(callback);return {unref(){}}}; clock += ms; callback(); return { unref() {} } },
    clearTimeout() {},
    queueMicrotask,
  }, { filename: helperPath })
  const helperApi = module.exports
  const handoff = {
    mainPid: 100,
    hostPid: 101,
    exe: targetExe,
    restartId: 'restart-test-123',
    port: handoffPort,
    opPath,
    delayMs: 1,
    relaunchAttempts,
    relaunchVerifyMs: 1,
    mainExitTimeoutMs: 2,
    portFreeTimeoutMs: 2,
    portRelistenTimeoutMs: 3,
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
    return ({ coreError, noticesSent, noticeRecords:[...operationFiles.entries()].filter(([file])=>win32.basename(file).startsWith('notice-') && file.endsWith('.json')).map(([,value])=>JSON.parse(value)), originalOp, rawOp:operationFiles.get(opPath), lockPresent:operationFiles.has(lockPath), cookieHealth:authCookieFailure?JSON.parse(operationFiles.get('C:\\virtual\\health.json')):null, killed, taskkillCalls, notes, launchEnvs, launchCalls, openCalls, closeCalls, processes: [...processes.keys()], listeners: [...listeners], operation: legacyHandoff ? null : (opReadError === 'json' ? null : JSON.parse(operationFiles.get(opPath))), cimReads, cimReadResult: helperApi.queryApplicationProcesses('app.exe'), handoffFile: operationFiles.get(handoffPath) ?? null })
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
