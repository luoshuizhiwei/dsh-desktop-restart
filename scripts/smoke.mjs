import {sourceTextChecks} from './fixtures/source-text-checks.mjs'
/**
 * dsh-desktop-restart 的离线冒烟测试。
 *
 * 刻意不重启任何东西：
 * - 宿主半用桩上下文加载，只验证路由的守卫与拒绝路径；
 * - helper 只走「映像名不匹配」「拉起来又立刻退出」「端口迟迟不放」三条路径；
 *   最后那条用**测试自己拉起的替身进程**当 host、用**测试自己占住的端口**当被占端口，
 *   绝不 taskkill 一个真应用，也不弹任何窗口（测试把 alertOnFailure 关掉）；
 * - 守卫的判据（任务快照、安装记录、路径过滤、命令行解析）是纯函数，直接
 *   单测，不依赖本机当前有没有活在跑。
 *
 * 测试自己建的临时目录一律走 `scratch()` 登记、退出时统一删掉：它自己造的东西
 * 自己收走，不在系统 Temp 里留垃圾（2026-10-09 之前每跑一次就留 5 个空目录）。
 *
 * 运行：node scripts/smoke.mjs
 */

import assert from 'node:assert/strict'
import {forceContract,waitCancelContract,rollbackContract} from './critical-behavior.mjs'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

import { MIN_ORPHAN_AGE_MS, SNAPSHOT_PREFIX, orphanSnapshots, sweepOrphanSnapshots } from '../lib/sweep.js'

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

const libDir = fileURLToPath(new URL('../lib/', import.meta.url))
const helperPath = join(libDir, 'helper.cjs')

const require = createRequire(import.meta.url)
const helper = require(helperPath)

let passed = 0
let sourceTextGroups = 0
let skippedWindowsOnly = 0
/** 跑一个断言块并计数。 */
async function ok(name, fn) {
  const before = sourceTextChecks.count()
  await fn()
  if(sourceTextChecks.count()>before)sourceTextGroups++
  passed += 1
  console.log('  ok   ' + name)
}

/**
 * 只在 Windows 上跑的用例：helper 的 tasklist / taskkill / where.exe /
 * netstat **实测**依赖 Windows 命令，别的平台上那条代码路径本来就不同
 * （CI 首跑 Linux 时它们全红，2026-10-20）。跳过要如实计数 —— 文档数量
 * 校验（文件末尾那条）靠它对账，不能悄悄少跑。
 * @param {string} name - 用例名。
 * @param {() => unknown} fn - 断言块。
 */
async function okWindows(name, fn) {
  if (process.platform !== 'win32') {
    skippedWindowsOnly += 1
    console.log('  skip ' + name + '（仅 Windows）')
    return
  }
  await ok(name, fn)
}

/**
 * 本次测试建过的临时目录。
 *
 * 以前这里每跑一次就往系统 Temp 里留 5 个空目录、从不回收：2026-10-09 的
 * C 盘体检在 Temp 里数出 167 个 `dsh-desktop-restart-*`。测试自己造的东西
 * 测试自己收走，所以统一走 {@link scratch} 建、退出时统一删。
 */
const scratchDirs = []

/**
 * 建一个本次测试专用的临时目录，并登记进收尾清理清单。
 * @param {string} label - 用途标签（进目录名，便于出事时认人）。
 * @returns {string} 目录绝对路径。
 */
function scratch(label) {
  const dir = mkdtempSync(join(tmpdir(), `dsh-desktop-restart-${label}-`))
  scratchDirs.push(dir)
  return dir
}

/** 收尾：删掉本次测试建过的全部临时目录（可重复调用）。 */
function cleanScratch() {
  for (const dir of scratchDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 删不掉也别影响退出码：这只是打扫 */
    }
  }
}

// 断言失败会直接抛出、走不到文件末尾，所以清理挂在退出钩子上而不是只写一行收尾代码。
process.on('exit', cleanScratch)

/** 一个最小可用的 node:http 响应桩。 */
function makeRes() {
  const res = { statusCode: null, headers: null, body: '' }
  res.writeHead = (code, headers) => {
    res.statusCode = code
    res.headers = headers ?? null
  }
  res.end = (chunk) => {
    res.body = chunk === undefined ? '' : String(chunk)
  }
  return res
}

/** 一个最小可用的请求桩，默认是可信的同源 loopback POST。 */
function makeReq(method, overrides = {}) {
  return {
    method,
    url: overrides.url ?? '/dsh-desktop-restart/api/restart',
    socket: { remoteAddress: overrides.remoteAddress ?? '127.0.0.1' },
    headers: {
      origin: overrides.origin ?? 'http://127.0.0.1:19387',
      host: overrides.host ?? '127.0.0.1:19387',
      ...(overrides.headers ?? {}),
    },
  }
}

console.log('host half')

const routes = new Map()
const commands = []
/** 桩：命令服务只记录注册，绝不执行任何调度。 */
const commandsService = {
  register: (definition) => {
    commands.push(definition)
    return () => {}
  },
}
const ctx = {
  get: name=>name === "connection" ? {requestRejection:()=>null} : undefined,
  effect: (fn) => {
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : undefined
  },
  webServer: {
    port: 19387,
    register: (spec) => {
      routes.set(spec.path, spec)
      return () => routes.delete(spec.path)
    },
  },
  logger: () => ({ info() {}, warn() {}, error() {} }),
  inject: (deps, cb) => {
    if (deps.includes('commands')) {
      cb({
        effect: (fn) => {
          const dispose = fn()
          return typeof dispose === 'function' ? dispose : undefined
        },
        commands: commandsService,
      })
    }
  },
}

// 宿主半在**模块加载时**读 DSH_HOME 来决定状态目录（日志、交接、设置文件）在哪，
// 所以必须在 import 之前指到本次测试的临时目录 —— 否则测试会往用户真实的
// ~/.dsh/desktop-restart 里写设置。
process.env.DSH_HOME = scratch('dsh-home')

const hostHalf = await import(new URL('../lib/index.js', import.meta.url).href)
// sweep: false —— 测试绝不碰真实的系统 Temp：这个开关开着时，宿主半会在启动后
// 异步去删「判定为孤儿」的快照目录，而测试进程并不是那个拥有会话的宿主。
hostHalf.apply(ctx, { sweep: false })

const statusRoute = routes.get('/dsh-desktop-restart/api/status')
const restartRoute = routes.get('/dsh-desktop-restart/api/restart')
const sweepRoute = routes.get('/dsh-desktop-restart/api/sweep')
const { __test } = hostHalf

await ok('注册了状态、重启、清理、设置、历史、定时操作与诊断摘要七条路由', async () => {
  assert.ok(statusRoute, '缺少状态路由')
  assert.ok(restartRoute, '缺少重启路由')
  assert.ok(routes.get('/dsh-desktop-restart/api/sweep'), '缺少清理设置路由')
  // 2026-10-21：清理与「重启后自动续跑」共用同一个处理器，两条路径都注册 ——
  // prefs 是新名字，sweep 留给已经装在用户机器上的老客户端。
  assert.ok(routes.get('/dsh-desktop-restart/api/prefs'), '缺少设置路由（prefs）')
  // 2026-11-27：新增只读的历史路由（/api/history），共 5 条。
  assert.ok(routes.get('/dsh-desktop-restart/api/history'), '缺少历史路由')
  // 2026-12-02：新增定时的一次性操作路由（推迟本次 / 跳过本次），共 6 条。
  assert.ok(routes.get('/dsh-desktop-restart/api/schedule'), '缺少定时操作路由')
  // 2026-12-11：新增只读诊断摘要（一键复制用），共 7 条。
  assert.ok(routes.get('/dsh-desktop-restart/api/diagnostics'), '缺少诊断摘要路由')
  assert.equal(routes.size, 7)
  assert.equal(
    routes.get('/dsh-desktop-restart/api/sweep').handler,
    routes.get('/dsh-desktop-restart/api/prefs').handler,
    '两条路径必须指向同一个处理器（不能各写一份，否则守卫会漏一处）',
  )
})

await ok('host 半声明 webServer 依赖', async () => {
  assert.deepEqual(hostHalf.inject, ['webServer'])
})

await ok('斜杠命令：注册了 /restart-desktop', async () => {
  assert.equal(commands.length, 1, '应当恰好注册一个命令')
  assert.equal(commands[0].name, 'restart-desktop')
  assert.ok(commands[0].description.length > 0, '描述不能为空')
  assert.equal(typeof commands[0].handler, 'function')
})

await ok('斜杠命令：非桌面宿主下返回 error 结果', async () => {
  const result = await commands[0].handler({})
  assert.equal(result.kind, 'error')
  assert.match(result.text, /桌面版/u)
})

await ok('斜杠命令：--force 不会绕过「不是桌面版」这类硬拒绝', async () => {
  const result = await commands[0].handler({ rawInput: '--force' })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /桌面版/u)
})

await ok('斜杠命令：invocation 形状意外时不抛异常', async () => {
  for (const input of [undefined, null, 'plain string', { rawInput: 42 }, { rawInput: '' }]) {
    const result = await commands[0].handler(input)
    assert.equal(result.kind, 'error')
  }
})

await ok('斜杠命令：命令名符合 DSH 的命名规则', async () => {
  assert.match(commands[0].name, /^[a-z][a-z0-9_-]*$/u)
})

await ok('状态路由：GET 返回 desktop=false（当前不是桌面宿主）', async () => {
  const res = makeRes()
  await statusRoute.handler(makeReq('GET'), res)
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.desktop, false)
  assert.equal(body.enabled, true)
})

await ok('状态路由：带上一份守卫摘要（只给计数与人话，不含路径）', async () => {
  const res = makeRes()
  await statusRoute.handler(makeReq('GET'), res)
  const body = JSON.parse(res.body)
  assert.ok(body.guard, '状态里应当有 guard')
  assert.equal(typeof body.guard.active, 'boolean')
  assert.ok(Array.isArray(body.guard.reasons))
  assert.doesNotMatch(res.body, /[A-Za-z]:\\/u, 'guard 里不应出现本机路径')
})

await ok('状态路由：不再泄露 pid 与可执行文件路径', async () => {
  const res = makeRes()
  await statusRoute.handler(makeReq('GET'), res)
  const body = JSON.parse(res.body)
  assert.equal('hostPid' in body, false)
  assert.equal('mainPid' in body, false)
  assert.equal('exe' in body, false)
})

await ok('状态路由：非 loopback 来源返回 403', async () => {
  const res = makeRes()
  await statusRoute.handler(makeReq('GET', { remoteAddress: '10.1.2.3' }), res)
  assert.equal(res.statusCode, 403)
})

await ok('状态路由：Origin 与 Host 不一致返回 403', async () => {
  const res = makeRes()
  await statusRoute.handler(makeReq('GET', { origin: 'http://evil.example' }), res)
  assert.equal(res.statusCode, 403)
})

await ok('状态路由：非 GET 返回 405', async () => {
  const res = makeRes()
  await statusRoute.handler(makeReq('POST'), res)
  assert.equal(res.statusCode, 405)
})

await ok('重启路由：非 POST 返回 405', async () => {
  const res = makeRes()
  await restartRoute.handler(makeReq('GET'), res)
  assert.equal(res.statusCode, 405)
  assert.equal(res.headers.allow, 'POST')
})

await ok('重启路由：非 loopback 来源返回 403', async () => {
  const res = makeRes()
  await restartRoute.handler(makeReq('POST', { remoteAddress: '10.1.2.3' }), res)
  assert.equal(res.statusCode, 403)
})

await ok('重启路由：带 Origin 时以 Origin 为准（回环对端仍是硬前提）', async () => {
  const res = makeRes()
  await restartRoute.handler(makeReq('POST', { headers: { 'x-forwarded-for': '203.0.113.9' } }), res)
  assert.equal(res.statusCode, 409)
})

await ok('重启路由：Origin 与 Host 不一致返回 403', async () => {
  const res = makeRes()
  await restartRoute.handler(makeReq('POST', { origin: 'http://evil.example' }), res)
  assert.equal(res.statusCode, 403)
})

await ok('重启路由：桌面壳转发的无 Origin 请求被放行（走到非桌面判定）', async () => {
  const res = makeRes()
  const req = makeReq('POST')
  delete req.headers.origin
  await restartRoute.handler(req, res)
  assert.equal(res.statusCode, 409)
})

await ok('重启路由：无 Origin 且带转发头返回 403', async () => {
  const res = makeRes()
  const req = makeReq('POST', { headers: { 'x-forwarded-for': '203.0.113.9' } })
  delete req.headers.origin
  await restartRoute.handler(req, res)
  assert.equal(res.statusCode, 403)
})

await ok('重启路由：无 Origin 且 Sec-Fetch-Site 为 cross-site 返回 403', async () => {
  const res = makeRes()
  const req = makeReq('POST', { headers: { 'sec-fetch-site': 'cross-site' } })
  delete req.headers.origin
  await restartRoute.handler(req, res)
  assert.equal(res.statusCode, 403)
})

await ok('重启路由：无 Origin 且 Host 非回环返回 403', async () => {
  const res = makeRes()
  const req = makeReq('POST', { host: 'example.com' })
  delete req.headers.origin
  await restartRoute.handler(req, res)
  assert.equal(res.statusCode, 403)
})

await ok('重启路由：Origin 的 host 与 Host 一致时被放行', async () => {
  const res = makeRes()
  await restartRoute.handler(makeReq('POST', { origin: 'http://localhost:19387', host: 'localhost:19387' }), res)
  assert.equal(res.statusCode, 409)
})

await ok('重启路由：可信但非桌面宿主返回 409 并说明原因', async () => {
  const res = makeRes()
  await restartRoute.handler(makeReq('POST'), res)
  assert.equal(res.statusCode, 409)
  assert.match(JSON.parse(res.body).error, /桌面版/u)
})

await ok('重启路由：?force=1 也不绕过「不是桌面版」这类硬拒绝', async () => {
  const res = makeRes()
  await restartRoute.handler(makeReq('POST', { url: '/dsh-desktop-restart/api/restart?force=1' }), res)
  assert.equal(res.statusCode, 409)
  assert.match(JSON.parse(res.body).error, /桌面版/u)
})

await ok('重启路由：config.enabled=false 时返回 403', async () => {
  const disabled = new Map()
  const disabledCtx = {
    ...ctx,
    webServer: {
      port: 19387,
      register: (spec) => {
        disabled.set(spec.path, spec)
        return () => disabled.delete(spec.path)
      },
    },
  }
  hostHalf.apply(disabledCtx, { enabled: false })
  const res = makeRes()
  await disabled.get('/dsh-desktop-restart/api/restart').handler(makeReq('POST'), res)
  assert.equal(res.statusCode, 403)
  assert.match(JSON.parse(res.body).error, /enabled/u)
})

console.log('guard')

/** 造一个只实现 agents / jobs 两个服务（外加可选 sessionTitle）的桩上下文。 */
function guardCtx({ agents = [], jobs = {}, absent = false, titles = undefined, boundaries = undefined } = {}) {
  const services = {
    agents: { list: () => agents, ...(boundaries === undefined ? {} : { turnBoundaryOf: (session) => ({ openTurnStartSeq: boundaries[session?.id] ?? null }) }) },
    jobs: { list: (id) => jobs[id ?? 'global'] ?? [] },
  }
  if (titles !== undefined) services.sessionTitle = titles
  return {
    get: (name) => (absent ? undefined : services[name]),
  }
}

await ok('守卫：没有 agents/jobs 服务时如实回 known=false（不拦人）', async () => {
  const snapshot = __test.taskSnapshot(guardCtx({ absent: true }))
  assert.equal(snapshot.known, false)
  assert.equal(snapshot.active, false)
})

await ok('守卫：服务形状意外时也不抛异常', async () => {
  for (const weird of [{ get: () => ({}) }, { get: () => ({ list: 'nope' }) }, { get: () => ({ list: () => 'nope' }) }, {}]) {
    const snapshot = __test.taskSnapshot(weird)
    assert.equal(snapshot.known, false)
  }
})

await ok('守卫：agents 正常而 jobs 列表不可判读时保持未知，不能冒充空闲', async () => {
  for (const malformed of [null, undefined, {}, 'unexpected']) {
    const snapshot = __test.taskSnapshot({get:name=>name==='agents'?{list:()=>[]}:{list:()=>malformed}})
    assert.equal(snapshot.known,false)
  }
})

await ok('helper：进程在二次核验前退出，空身份比较安全拒绝', async () => {
  const expected={pid:123,parentPid:12,path:'C:\\DSH\\app.exe',createdAt:new Date().toISOString()}
  assert.equal(helper.sameProcessIdentity(expected,null),false)
  assert.equal(helper.sameProcessIdentity(null,expected),false)
})

await ok('诊断：保留 helper 实际写出的 portWait 阶段耗时', async () => {
  const records=new Map(),directory='memory-notice-fixture'
  const io={
    mkdirSync(){},
    writeFileSync(file,text){records.set(file,text)},
    readFileSync(file){return records.get(file)},
    readdirSync(){return [...records.keys()].map(file=>file.split(/[\\/]/u).at(-1))},
    existsSync:file=>records.has(file),
    statSync(file){if(file===directory||records.has(file))return {mtimeMs:1,ctimeMs:1,size:records.get(file)?.length??records.size};const error=new Error('missing');error.code='ENOENT';throw error},
  }
  const store=helper.createNoticeStore({dir:directory,profileId:'stage-fixture',io,send:()=>({status:'pending'})})
  store.ensure({id:'stage-check',result:'failed',reason:'port-held',stages:{verify:10,stop:20,portWait:30000}})
  const record=JSON.parse([...records].find(([file])=>file.endsWith('-failed.json'))[1])
  assert.equal(record.details.stages.portWait,30000)
  assert.equal(Object.hasOwn(record.details.stages,'port'),false)
})

await ok('守卫：正在生成的智能体算「有任务在跑」', async () => {
  const snapshot = __test.taskSnapshot(guardCtx({
    agents: [{ id: 'a1', status: 'running', inbox: { nextTurn: [], nextStep: [] } }],
  }))
  assert.equal(snapshot.known, true)
  assert.equal(snapshot.active, true)
  assert.equal(snapshot.turns, 1)
})

await ok('守卫：排队消息与后台任务同样算（复刻 hasDesktopActiveTasks）', async () => {
  const queued = __test.taskSnapshot(guardCtx({
    agents: [{ id: 'a1', status: 'idle', inbox: { nextTurn: ['x'], nextStep: [] } }],
  }))
  assert.equal(queued.active, true)
  assert.equal(queued.queued, 1)

  const busy = __test.taskSnapshot(guardCtx({
    agents: [{ id: 'a1', status: 'idle', inbox: { nextTurn: [], nextStep: [] } }],
    jobs: { a1: [{ id: 'j1', status: 'running' }], global: [{ id: 'j2', status: 'stopping' }] },
  }))
  assert.equal(busy.active, true)
  assert.equal(busy.jobs, 2)
})

await ok('守卫：闲置的智能体与已结束的任务不算', async () => {
  const snapshot = __test.taskSnapshot(guardCtx({
    agents: [{ id: 'a1', status: 'idle', inbox: { nextTurn: [], nextStep: [] } }],
    jobs: { a1: [{ id: 'j1', status: 'completed' }], global: [] },
  }))
  assert.equal(snapshot.known, true)
  assert.equal(snapshot.active, false)
})

await ok('守卫：带上在跑的是谁 —— 会话标题与后台任务名（2026-12-18）', async () => {
  const sessionA = { id: 'sess-a' }
  const sessionB = { id: 'sess-b' }
  const titles = { get: (session) => (session === sessionA ? { title: '  整理发版说明  ' } : undefined) }
  const snapshot = __test.taskSnapshot(guardCtx({
    agents: [
      { id: 'a1', status: 'running', session: sessionA, inbox: { nextTurn: [], nextStep: [] } },
      // 正在生成、但标题还没生成出来 → 只计数，不列名字
      { id: 'a2', status: 'running', session: sessionB, inbox: { nextTurn: [], nextStep: [] } },
      { id: 'a3', status: 'idle', session: { id: 'sess-c' }, inbox: { nextTurn: [], nextStep: [] } },
    ],
    jobs: {
      a1: [{ id: 'j1', status: 'running', label: '构建 0.6.4' }],
      // 同一个任务同时出现在全局与所属会话列表里 → 只列一次
      global: [
        { id: 'j1', status: 'running', label: '构建 0.6.4' },
        { id: 'j2', status: 'stopping', label: '   ' },
        { id: 'j3', status: 'completed', label: '已完成的任务' },
      ],
    },
    titles,
  }))
  assert.equal(snapshot.known, true)
  assert.equal(snapshot.turns, 2)
  // 2026-12-18 晚：同一个任务（j1）在全局与所属会话里各出现一次，按 id 去重后只数一次：j1 + j2 = 2。
  assert.equal(snapshot.jobs, 2)
  assert.deepEqual(snapshot.runningNames, ['整理发版说明'])
  assert.deepEqual(snapshot.jobNames, ['构建 0.6.4'])
  // runningSessions 带会话 id + 标题（没有 turnBoundaryOf 时 turnSeq 为 null），给「点名字跳转」用。
  assert.deepEqual(snapshot.runningSessions, [
    { id: 'a1', title: '整理发版说明', turnSeq: null },
    { id: 'a2', title: '', turnSeq: null },
  ])
  // 没给 sessionTitle 服务 → 名字为空数组，忙闲判定不受影响
  const noTitles = __test.taskSnapshot(guardCtx({
    agents: [{ id: 'a1', status: 'running', session: sessionA, inbox: { nextTurn: [], nextStep: [] } }],
  }))
  assert.equal(noTitles.active, true)
  assert.deepEqual(noTitles.runningNames, [])
  // sessionTitle 抛错 / 形状意外 → 当作没标题，不拖垮计数
  const throwing = __test.taskSnapshot(guardCtx({
    agents: [{ id: 'a1', status: 'running', session: sessionA, inbox: { nextTurn: [], nextStep: [] } }],
    titles: { get: () => { throw new Error('boom') } },
  }))
  assert.equal(throwing.known, true)
  assert.equal(throwing.turns, 1)
  assert.deepEqual(throwing.runningNames, [])
  // 取不到 agents/jobs 时两个名单也是空数组（形状稳定）
  const absent = __test.taskSnapshot(guardCtx({ absent: true }))
  assert.deepEqual(absent.runningNames, [])
  assert.deepEqual(absent.jobNames, [])
})

await ok('守卫：ignoreSubagents 开关按 origin === subagent 过滤且不影响普通会话与全局任务', async () => {
  const ctx = guardCtx({
    agents: [
      { id: 'memu-maintenance-1', status: 'running', session: { id: 'memu-maintenance-1', header: { origin: 'subagent' } }, inbox: { nextTurn: ['m'], nextStep: [] } },
      { id: 'root-idle', status: 'idle', session: { id: 'root-idle', header: {} }, inbox: { nextTurn: [], nextStep: [] } },
    ],
    jobs: {
      'memu-maintenance-1': [{ id: 'j-sub', status: 'running', label: '记忆整理任务' }],
      global: [],
    },
  })
  assert.equal(__test.ignoreSubagentsOf({}), true, 'default is ON')
  assert.equal(__test.ignoreSubagentsOf({ ignoreSubagents: false }), false)
  const ignored = __test.taskSnapshot(ctx, { ignoreSubagents: true })
  assert.equal(ignored.known, true)
  assert.equal(ignored.active, false, 'subagent running/queued/subagent-job ignored when ON')
  assert.equal(ignored.turns, 0)
  assert.equal(ignored.queued, 0)
  assert.equal(ignored.jobs, 0)
  assert.equal(ignored.sessions, 1)
  const kept = __test.taskSnapshot(ctx, { ignoreSubagents: false })
  assert.equal(kept.known, true)
  assert.equal(kept.active, true, 'subagent counted when OFF')
  assert.equal(kept.turns, 1)
  assert.equal(kept.queued, 1)
  assert.equal(kept.jobs, 1)
  assert.equal(kept.sessions, 2)
  const withGlobalAndRoot = guardCtx({
    agents: [
      { id: 'memu-maintenance-2', status: 'running', session: { id: 'memu-maintenance-2', header: { origin: 'subagent' } }, inbox: { nextTurn: [], nextStep: [] } },
      { id: 'root-busy', status: 'idle', session: { id: 'root-busy', header: {} }, inbox: { nextTurn: ['u'], nextStep: [] } },
    ],
    jobs: { global: [{ id: 'j-global', status: 'running', label: '构建任务' }] },
  })
  const mixed = __test.taskSnapshot(withGlobalAndRoot, { ignoreSubagents: true })
  assert.equal(mixed.active, true)
  assert.equal(mixed.turns, 0)
  assert.equal(mixed.queued, 1, 'root queued message still counts')
  assert.equal(mixed.jobs, 1, 'global background job still counts')
  assert.deepEqual(mixed.jobNames, ['构建任务'])
})

await ok('守卫：只等「当前这一轮」的判据 + 被打断清单的收口（2026-12-18 晚）', async () => {
  // 有 turnBoundaryOf 时把这一轮的起始序号带上（只认整数，其它一律 null）。
  const withTurns = __test.taskSnapshot(guardCtx({
    agents: [{ id: 'a1', status: 'running', inbox: { nextTurn: [], nextStep: [] }, session: { id: 'a1' } }],
    boundaries: { a1: 41 },
  }))
  assert.deepEqual(withTurns.runningSessions, [{ id: 'a1', title: '', turnSeq: 41 }])

  const targets = [{ id: 'a', turnSeq: 1 }, { id: 'b', turnSeq: 2 }]
  const tasks = (aSeq, bSeq, extra = []) => ({ known: true, runningSessions: [{ id: 'a', turnSeq: aSeq }, { id: 'b', turnSeq: bSeq }, ...extra] })
  assert.equal(__test.turnWaitPending(tasks(1, 2), targets), true, 'both turns still open → keep waiting')
  assert.equal(__test.turnWaitPending(tasks(9, 2), targets), true, 'one turn finished, the other still open → keep waiting')
  assert.equal(__test.turnWaitPending(tasks(9, 3, [{ id: 'c', turnSeq: 1 }]), targets), false, 'both captured turns ended → go, even if new work appeared')
  assert.equal(__test.turnWaitPending({ known: true, runningSessions: [] }, targets), false, 'agents gone → nothing left to wait for')
  assert.equal(__test.turnWaitPending({ known: false }, targets), true, 'unknown busy state → wait conservatively')
  assert.equal(__test.turnWaitPending(tasks(1, null), [{ id: 'a', turnSeq: 1 }, { id: 'b', turnSeq: null }]), true, 'no turn sequence available → still running means still waiting')
  assert.equal(__test.turnWaitPending(tasks(9, null), [{ id: 'a', turnSeq: 1 }, { id: 'b', turnSeq: null }]), true, 'b still running (no sequence) → keep waiting')
  assert.equal(__test.turnWaitPending({ known: true, runningSessions: [{ id: 'a', turnSeq: 1 }] }, targets), true, 'b gone from the list → b is done, a is still waiting')
  assert.equal(__test.turnWaitPending(tasks(9, 3), []), false, 'no targets → nothing to wait for')

  const good = { turns: 2, queued: 1, jobs: 3, sessions: [{ id: 'a', title: '  会话A  ' }, { id: '', title: '' }, { id: 'b', title: 'B' }], jobNames: [' 任务一 ', '', 7] }
  assert.deepEqual(__test.interruptedSummaryOf(good), { turns: 2, queued: 1, jobs: 3, sessions: [{ id: 'a', title: '会话A' }, { id: 'b', title: 'B' }], jobNames: ['任务一'] })
  assert.equal(__test.interruptedSummaryOf(null), null)
  assert.equal(__test.interruptedSummaryOf({ turns: 0, queued: 0, jobs: 0, sessions: [], jobNames: [] }), null)
  assert.equal(__test.interruptedSummaryOf('garbage'), null)
  const many = { turns: 0, queued: 0, jobs: 0, sessions: Array.from({ length: 8 }, (_, i) => ({ id: 's' + i, title: 'T' + i })), jobNames: ['a', 'b', 'c', 'd', 'e', 'f'] }
  const capped = __test.interruptedSummaryOf(many)
  assert.equal(capped.sessions.length, 5, 'at most five session names are kept')
  assert.equal(capped.jobNames.length, 5, 'at most five job names are kept')
  const summarized = __test.opSummary({ id: 'x', phase: 'done', result: 'ok', startedAt: new Date().toISOString(), stages: {}, interrupted: good }, Date.now())
  assert.equal(summarized.interrupted.sessions[0].title, '会话A', 'opSummary passes the normalized interrupted list through')
  assert.equal(__test.opSummary({ id: 'y', phase: 'done', result: 'ok', startedAt: new Date().toISOString(), stages: {} }, Date.now()).interrupted, null, 'old records without the field give null')
})

await ok('守卫：没有安装记录时不拦', async () => {
  const dir = scratch('install')
  const state = __test.installInProgress(dir)
  assert.equal(state.known, true)
  assert.equal(state.active, false)
  assert.equal(state.blocked, false)
})

await ok('守卫：记录里的进程还活着 = 正在安装（硬拦）', async () => {
  const dir = scratch('install-live')
  mkdirSync(join(dir, '.plugin-manager'), { recursive: true })
  writeFileSync(
    join(dir, '.plugin-manager', 'run.json'),
    JSON.stringify({ pid: process.pid, grouped: false }),
    'utf8',
  )
  const busy = __test.installInProgress(dir)
  assert.equal(busy.active, true)
  assert.equal(busy.running, true)
  assert.equal(busy.blocked, true, '进程还活着时必须硬拦：腰斩 pnpm 会把依赖树弄成半新半旧')
  assert.equal(busy.pid, process.pid)
})

await ok('守卫：记录里的进程已经退出 = 崩溃残留（不拦，避免 2026-10-06 那类死锁）', async () => {
  const dir = scratch('install-stale')
  mkdirSync(join(dir, '.plugin-manager'), { recursive: true })
  // 真起一个进程再让它退出：拿到的 pid 一定「曾经存在、现在不存在」，
  // 比猜一个大概率空闲的 pid 稳。
  const gone = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' })
  assert.ok(Number.isInteger(gone.pid), '取不到临时进程的 pid，这条用例无效')
  writeFileSync(
    join(dir, '.plugin-manager', 'run.json'),
    JSON.stringify({ pid: gone.pid, grouped: false }),
    'utf8',
  )
  const state = __test.installInProgress(dir)
  assert.equal(state.active, false, '残留记录不该把重启按钮锁住')
  assert.equal(state.blocked, false)
  assert.equal(state.pid, gone.pid, '残留也要如实报出记录里的 pid，便于诊断')
})

await ok('守卫：存活判据照抄上游（process.kill(pid, 0) 不抛就算活着）', async () => {
  assert.equal(__test.runAlive({ pid: process.pid }), true)
  // grouped：Windows 忽略进程组（探测目标就是 pid 本身）；POSIX 上探测 -pid
  // （整个进程组）。CI 三档矩阵里 Linux 与 Windows 都会跑到这条 ——
  // 断言必须跟着平台走，不能再把「Windows 的行为」写死成全平台的事实
  // （2026-10-20 CI 首跑 Linux 三连红就是这么来的）。
  if (process.platform === 'win32') {
    assert.equal(__test.runAlive({ pid: process.pid, grouped: true }), true, 'Windows 上 grouped 不改探测目标')
  } else {
    // 自己不在前台进程组的组长位上：grouped 探测（-pid）按「已经没了」处理，
    // 不抛异常即可 —— 这里验证的是「走的是另一条探测路径」，不假设结果。
    assert.equal(typeof __test.runAlive({ pid: process.pid, grouped: true }), 'boolean')
  }
  assert.equal(__test.runAlive({ pid: null }), false)
  assert.equal(__test.runAlive({ pid: 0 }), false)
  assert.equal(__test.runAlive({ pid: -5 }), false)
  assert.equal(__test.runAlive({ pid: 1073741824 }), false, '不存在的 pid 必须判成「已经没了」')
  assert.equal(__test.runAlive(undefined), false, '记录形状意外时不能抛')
})

await ok('守卫：安装记录损坏时只警告、不硬拦（判不了就多问一次）', async () => {
  const dir = scratch('broken')
  mkdirSync(join(dir, '.plugin-manager'), { recursive: true })
  writeFileSync(join(dir, '.plugin-manager', 'run.json'), '{not json', 'utf8')
  const state = __test.installInProgress(dir)
  assert.equal(state.active, true)
  assert.equal(state.blocked, false, '读不出进程号时不能硬拦')
  assert.equal(state.running, false)
  assert.equal(state.pid, null)
})

await ok('守卫：目录定位不到时静默跳过（known=false）', async () => {
  const state = __test.installInProgress(null)
  assert.equal(state.known, false)
  assert.equal(state.active, false)
  assert.equal(state.blocked, false)
})

await ok('守卫：安装中的硬拦排在 force 之前（force=1 也绕不过去）', async () => {
  const source = readFileSync(join(libDir, 'index.js'), 'utf8')
  const blockedAt = source.indexOf('if (installing.blocked)')
  const forceAt = source.indexOf('if (options.force !== true)')
  sourceTextChecks.ok("T097", blockedAt > 0, '必须有「插件正在安装/更新」的硬拦分支')
  assert.ok(forceAt > 0, '应当保留 force 守卫')
  sourceTextChecks.ok("T098", blockedAt < forceAt, '硬拦必须排在 force 守卫之前，否则 ?force=1 会绕过它')
})

await ok('守卫：profile 目录必须同时有 package.json 与 node_modules', async () => {
  const dir = scratch('profile')
  assert.equal(__test.validProfileDir(dir), null, '空目录不算 profile')
  writeFileSync(join(dir, 'package.json'), '{}', 'utf8')
  assert.equal(__test.validProfileDir(dir), null, '只有 package.json 也不算')
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  assert.equal(__test.validProfileDir(dir), dir)
  assert.equal(__test.validProfileDir(join(dir, 'nope')), null)
  assert.equal(__test.validProfileDir(undefined), null)
})

await ok('守卫：把会打断什么写成一句人话', async () => {
  const reasons = __test.guardReasons(
    { known: true, active: true, turns: 2, queued: 1, jobs: 3, sessions: 2 },
    { known: true, active: true, blocked: true, running: true, pid: 99, record: 'x' },
  )
  assert.equal(reasons.length, 2)
  assert.match(reasons[0], /有任务正在运行/u)
  assert.match(reasons[0], /2 项正在生成或运行工具/u)
  assert.match(reasons[0], /3 个后台任务/u)
  assert.match(reasons[0], /1 个会话有待处理的排队消息/u)
  assert.match(reasons[1], /正在安装或更新/u)

  const queuedOnly = __test.guardReasons(
    { known: true, active: true, turns: 0, queued: 1, jobs: 0, sessions: 1 },
    { known: true, active: false, blocked: false, running: false, pid: null, record: null },
  )
  assert.equal(queuedOnly.length, 1)
  assert.match(queuedOnly[0], /有待处理的排队消息/u)
  assert.doesNotMatch(queuedOnly[0], /有任务在跑|正在运行|正在生成|运行工具/u)

  const clean = __test.guardReasons(
    { known: true, active: false, turns: 0, queued: 0, jobs: 0, sessions: 1 },
    { known: true, active: false, blocked: false, running: false, pid: null, record: null },
  )
  assert.deepEqual(clean, [])
})

await ok('守卫：判不了是否在装时只说「读不出进程」，不宣称正在安装', async () => {
  const reasons = __test.guardReasons(
    { known: true, active: false, turns: 0, queued: 0, jobs: 0, sessions: 0 },
    { known: true, active: true, blocked: false, running: false, pid: null, record: 'x' },
  )
  assert.equal(reasons.length, 1)
  assert.match(reasons[0], /读不出是哪个进程/u)
  assert.doesNotMatch(reasons[0], /正在安装或更新/u, '判不了就不能说成「正在装」')
})

await ok('守卫：只有 force=1 才算「已确认」', async () => {
  assert.equal(__test.forceRequested('/dsh-desktop-restart/api/restart?force=1'), true)
  assert.equal(__test.forceRequested('/dsh-desktop-restart/api/restart?x=1&force=1'), true)
  assert.equal(__test.forceRequested('/dsh-desktop-restart/api/restart?force=0'), false)
  assert.equal(__test.forceRequested('/dsh-desktop-restart/api/restart'), false)
  assert.equal(__test.forceRequested(undefined), false)
})

await ok('等待：wait=1 / cancelWait=1 参数解析（B 项）', async () => {
  assert.equal(__test.shouldWaitForIdle('/dsh-desktop-restart/api/restart?wait=1'), true)
  assert.equal(__test.shouldWaitForIdle('/dsh-desktop-restart/api/restart?force=1&wait=1'), true)
  assert.equal(__test.shouldWaitForIdle('/dsh-desktop-restart/api/restart?wait=0'), false)
  // 2026-10-22：默认改为「先等空闲」，只有 now=1 才跳过
  assert.equal(__test.shouldWaitForIdle('/dsh-desktop-restart/api/restart'), true, '默认必须等待空闲')
  assert.equal(__test.shouldWaitForIdle(undefined), true, '没有 URL 也按默认等待')
  assert.equal(__test.shouldWaitForIdle('/dsh-desktop-restart/api/restart?now=1'), false, 'now=1 才立即执行')
  assert.equal(__test.shouldWaitForIdle('/dsh-desktop-restart/api/restart?force=1'), true, 'force 不等于跳过等待')
  assert.equal(__test.cancelWaitRequested('/dsh-desktop-restart/api/restart?cancelWait=1'), true)
  assert.equal(__test.cancelWaitRequested('/dsh-desktop-restart/api/restart'), false)
  assert.equal(__test.cancelWaitRequested(undefined), false)
})

await ok('等待：安静即重启、到顶即放弃、其余继续等（纯函数）', async () => {
  const since = 1_000_000
  // F3（2026-10-23）：总期限优先于“现在是否空闲”
  assert.equal(__test.waitingDecision({ active: false }, 0, 30 * 60 * 1000 + 1), 'timeout', '超期必须优先于空闲')
  assert.equal(__test.waitingDecision({ active: false }, since, since + 5_000), 'restart', '守卫安静了就该重启')
  assert.equal(__test.waitingDecision({ active: true }, since, since + 5_000), 'keep', '还响着就继续等')
  const max = 60_000
  assert.equal(__test.waitingDecision({ active: true }, since, since + 59_999, max), 'keep', '差一毫秒也继续等')
  assert.equal(__test.waitingDecision({ active: true }, since, since + 60_000, max), 'timeout', '到顶必须放弃，不能无限挂起')
  assert.equal(__test.waitingDecision(null, since, since), 'restart', '形状意外按安静处理')
  assert.equal(__test.waitingDecision({ active: true }, Number.NaN, since), 'keep', '时间读不出来就继续等')
})

await ok('重启回执：nonce、profile、实例与有效期匹配才接受，会话数有上限', async () => {
  const at = new Date(1_700_000_000_000).toISOString()
  const marker = { schema: 1, restartId: 'nonce', profileId: 'profile', instanceId: 'instance', status: 'pending', requestedAt: at, sessions: ['a', 'b', ''] }
  const now = 1_700_000_060_000
  assert.equal(__test.restartReceipt(null, 'nonce', 'profile', 'instance', now), null)
  assert.equal(__test.restartReceipt({ at, hostPid: 100 }, 'nonce', 'profile', 'instance', now), null, '旧记录不恢复')
  assert.equal(__test.restartReceipt(marker, 'other', 'profile', 'instance', now), null)
  assert.equal(__test.restartReceipt(marker, 'nonce', 'other', 'instance', now), null)
  assert.equal(__test.restartReceipt(marker, 'nonce', 'profile', 'other', now), null)
  assert.equal(__test.restartReceipt(marker, 'nonce', 'profile', 'instance', now + 86_400_000), null)
  const receipt = __test.restartReceipt(marker, 'nonce', 'profile', 'instance', now)
  assert.ok(receipt !== null)
  assert.equal(receipt.downtimeMs, 60_000, '交接耗时 = 现在 - 标记时间')
})

// 2026-12-14（PR #7 后续）：Cookie 路径选择是纯函数，两个平台的布局差异在这里钉死。
// macOS 真机实测只有根 Cookies（无 Network/ 子目录），而 Chromium 新版默认可能用
// Network/Cookies —— 所以 macOS 两个都探测、取存在的那个；Windows 只有一种布局。
await ok('Cookie 路径：macOS 双布局探测、Windows 固定 Network/Cookies', async () => {
  // 统一复用 helper/cookies.cjs 的跨平台实现：win32 走 path.win32.join，darwin 走 path.posix.join。
  const winRoot = 'C:\\Users\\x\\AppData\\Roaming\\@deepseek-ai\\dsh-desktop'
  const winPath = `${winRoot}\\Network\\Cookies`
  const macRoot = '/Users/x/Library/Application Support/@deepseek-ai/dsh-desktop'
  const macNetworkPath = `${macRoot}/Network/Cookies`
  const macRootPath = `${macRoot}/Cookies`
  const only = (existing) => (candidate) => candidate === existing

  assert.equal(__test.pickCookieDatabasePath(winRoot, 'win32', () => true), winPath,
    'Windows 永远用 Network/Cookies，不做探测')
  assert.equal(__test.pickCookieDatabasePath(winRoot, 'win32', () => false), winPath,
    'Windows 路径不存在也照旧返回，交给上层报不可用')
  assert.equal(__test.pickCookieDatabasePath(macRoot, 'darwin', only(macNetworkPath)), macNetworkPath,
    'macOS 有 Network/Cookies 时优先用它（新布局）')
  assert.equal(__test.pickCookieDatabasePath(macRoot, 'darwin', only(macRootPath)), macRootPath,
    'macOS 只有根 Cookies 时用它（0.3.0-rc.1 真机实测就是这种）')
  assert.equal(__test.pickCookieDatabasePath(macRoot, 'darwin', only(`${macRoot}/Network/Other`)), macRootPath,
    '两个都不存在时回退根 Cookies，保持旧行为')
  assert.equal(__test.pickCookieDatabasePath(macRoot, 'darwin', () => { throw new Error('EACCES') }), macRootPath,
    '探测抛错按不存在处理，不让体检路径把插件拖崩')
})

await ok('平台：Windows 与 macOS 放行，其它平台在入口说明白（C 项 + macOS 移植）', async () => {
  assert.equal(__test.platformUnsupported('win32'), null, 'Windows 是支持的平台')
  assert.equal(__test.platformUnsupported('darwin'), null, 'macOS 是支持的平台（ps/lsof/kill 移植）')
  for (const platform of ['linux', 'aix', 'freebsd']) {
    const message = __test.platformUnsupported(platform)
    assert.match(String(message), new RegExp(platform, 'u'), `说明里要带上平台名（${platform}）`)
    assert.match(String(message), /PowerShell\/CIM|ps\/lsof\/kill/u, '要说清各平台靠什么命令，以及当前平台不在支持范围')
  }
  assert.equal(__test.platformUnsupported('win32'), null)
})

await ok('守卫：交接目录只保留最近 20 组（handoff + log 一起清）', async () => {
  const dir = scratch('prune')
  for (let index = 0; index < 25; index += 1) {
    const stamp = `2026-10-${String(index + 1).padStart(2, '0')}T00-00-00`
    writeFileSync(join(dir, `handoff-${stamp}.json`), '{}', 'utf8')
    writeFileSync(join(dir, `restart-${stamp}.log`), '', 'utf8')
  }
  writeFileSync(join(dir, 'unrelated.txt'), '', 'utf8')
  __test.pruneState(dir)
  const names = readdirSync(dir)
  assert.equal(names.filter((name) => name.startsWith('handoff-')).length, 20)
  assert.equal(names.filter((name) => name.startsWith('restart-')).length, 20)
  assert.ok(names.includes('handoff-2026-10-25T00-00-00.json'), '最新的必须留着')
  assert.ok(!names.includes('handoff-2026-10-01T00-00-00.json'), '最旧的必须清掉')
  assert.ok(names.includes('unrelated.txt'), '不认识的文件不动')
})

await ok('守卫：先写后裁 —— 连写 25 组仍稳定在 20 组（0.3.4 修的那一位差）', async () => {
  // 复刻真实顺序：先写这一轮的 handoff + log，然后才裁剪。原先在写之前裁，
  // 于是刚写下的那一组没被计入名额，实测 handoff 21 / log 21 而不是 20。
  const dir = scratch('prune-seq')
  for (let index = 0; index < 25; index += 1) {
    const stamp = `2026-10-${String(index + 1).padStart(2, '0')}T00-00-00`
    writeFileSync(join(dir, `handoff-${stamp}.json`), '{}', 'utf8')
    writeFileSync(join(dir, `restart-${stamp}.log`), '', 'utf8')
    __test.pruneState(dir)
  }
  const names = readdirSync(dir)
  assert.equal(names.filter((name) => name.startsWith('handoff-')).length, 20, '连写 25 组后应当正好 20 组')
  assert.equal(names.filter((name) => name.startsWith('restart-')).length, 20)
  assert.ok(names.includes('handoff-2026-10-25T00-00-00.json'), '刚写下的那一组必须留下')
  assert.ok(!names.includes('handoff-2026-10-01T00-00-00.json'), '最旧的必须被挤掉')
})

console.log('platform auth')

/**
 * 造一个带 connection 服务的宿主上下文，把这次 apply 注册的路由收进自己的 Map。
 *
 * 不污染顶层那个 `routes`：顶层上下文里没有 connection 服务，走的正是
 * 「退回自检」那条分支，其余用例依赖它保持这个形状。
 * @param {unknown} connection - 假的 connection 服务。
 * @param {object} [config] - 传给 apply 的 config。
 * @returns {Map<string, object>} 路径 → 路由。
 */
function ctxWithConnection(connection, config) {
  const own = new Map()
  hostHalf.apply({
    ...ctx,
    get: (name) => (name === 'connection' ? connection : undefined),
    webServer: {
      port: 19387,
      register: (spec) => {
        own.set(spec.path, spec)
        return () => own.delete(spec.path)
      },
    },
  }, { sweep: false, ...config })
  return own
}

await ok('平台门：没有 connection 服务时明确不可用', async () => {
  const fence = __test.platformFence({get:()=>undefined}, makeReq('POST'))
  assert.equal(fence.available, false)
  assert.equal(fence.verdict, null)
  assert.match(fence.error,/缺少平台鉴权服务/)

  const bare = __test.platformFence(undefined, makeReq('POST'))
  assert.equal(bare.available, false, '取不到 ctx 也不能抛')
  assert.equal(bare.verdict, null)
})

await ok('平台门：ctx.get 异常保留诊断，由敏感写路由拒绝', async () => {
  const fence = __test.platformFence({ get: () => { throw new Error('boom') } }, makeReq('POST'))
  assert.equal(fence.available, false)
  assert.equal(fence.verdict, null)
  assert.match(String(fence.error), /boom/u, '要把原因记下来，便于诊断')
})

await ok('平台门：connection 两代准入接口都没有时按「不可用」处理', async () => {
  const fence = __test.platformFence({
    get: (name) => (name === 'connection' ? {} : undefined),
  }, makeReq('POST'))
  assert.equal(fence.available, false)
  assert.equal(fence.verdict, null)
})

await ok('平台门：401 / 403 原样透传，undefined 表示放行', async () => {
  const build = (verdict) => ({
    get: (name) => (name === 'connection' ? { requestRejection: () => verdict } : undefined),
  })
  assert.deepEqual(__test.platformFence(build(401), makeReq('POST')), { available: true, verdict: 401, error: null })
  assert.deepEqual(__test.platformFence(build(403), makeReq('POST')), { available: true, verdict: 403, error: null })
  assert.deepEqual(__test.platformFence(build(undefined), makeReq('POST')), { available: true, verdict: null, error: null })
})

await ok('平台门：requestRejection 异常与鉴权拒绝分别记录', async () => {
  const ctxThrows = {
    get: (name) => (name === 'connection' ? { requestRejection: () => { throw new Error('nope') } } : undefined),
  }
  const fence = __test.platformFence(ctxThrows, makeReq('POST'))
  assert.equal(fence.available, true)
  assert.equal(fence.verdict, null, '异常由 error 字段交给写路由处理')
  assert.match(String(fence.error), /nope/u)
})

await ok('平台门：0.2.3 的 admit 接口原样透传 401 / 403，{ peer } 放行', async () => {
  const build = (admission) => ({
    get: (name) => (name === 'connection' ? { admit: () => admission } : undefined),
  })
  assert.deepEqual(__test.platformFence(build({ rejection: 401 }), makeReq('POST')), { available: true, verdict: 401, error: null })
  assert.deepEqual(__test.platformFence(build({ rejection: 403 }), makeReq('POST')), { available: true, verdict: 403, error: null })
  assert.deepEqual(__test.platformFence(build({ peer: {} }), makeReq('POST')), { available: true, verdict: null, error: null })
})

await ok('平台门：admit 回 503 记为「暂时不可用」，不是「组合缺服务」', async () => {
  const fence = __test.platformFence({
    get: (name) => (name === 'connection' ? { admit: () => ({ rejection: 503 }) } : undefined),
  }, makeReq('POST'))
  assert.equal(fence.available, true, '服务在，只是校验器这次失败 —— 两者修法不同')
  assert.equal(fence.verdict, null)
  assert.match(String(fence.error), /暂时不可用/u)
})

await ok('平台门：admit 收到绝对 URL 与连接状态，而不是裸路径', async () => {
  let seen
  const ctxAdmit = {
    get: (name) => (name === 'connection'
      ? { admit: (request) => { seen = request; return { peer: {} } } }
      : undefined),
  }
  __test.platformFence(ctxAdmit, makeReq('POST', { url: '/dsh-desktop-restart/api/restart?force=1' }))
  assert.equal(seen.url, 'http://127.0.0.1:19387/dsh-desktop-restart/api/restart?force=1')
  assert.equal(seen.method, 'POST')
  assert.equal(seen.headers.host, '127.0.0.1:19387')
  assert.deepEqual(seen.socket, { destroyed: false })
})

await ok('平台门：admit 抛异常或返回 Promise 时都不放行', async () => {
  const ctxThrows = {
    get: (name) => (name === 'connection' ? { admit: () => { throw new Error('boom') } } : undefined),
  }
  const thrown = __test.platformFence(ctxThrows, makeReq('POST'))
  assert.equal(thrown.available, true)
  assert.equal(thrown.verdict, null, '异常由 error 字段交给写路由处理')
  assert.match(String(thrown.error), /boom/u)

  const ctxAsync = {
    get: (name) => (name === 'connection' ? { admit: async () => ({ peer: {} }) } : undefined),
  }
  const pending = __test.platformFence(ctxAsync, makeReq('POST'))
  assert.equal(pending.available, true)
  assert.equal(pending.verdict, null, '异步结果判不了就不许放行')
  assert.match(String(pending.error), /Promise/u)
})

await ok('平台门：两代接口都在时 admit 优先，旧接口不再被调用', async () => {
  let legacy = 0
  const connection = {
    admit: () => ({ peer: {} }),
    requestRejection: () => {
      legacy += 1
      return 403
    },
  }
  const fence = __test.platformFence({ get: () => connection }, makeReq('POST'))
  assert.deepEqual(fence, { available: true, verdict: null, error: null })
  assert.equal(legacy, 0, '0.2.2-rc.2 过渡版两个都有，必须先看新接口')
})

await ok('平台门：同模块的两个实例各用自己的鉴权上下文，卸载互不影响', async () => {
  const create = (admission) => {
    const disposers = []
    const check = __test.createPlatformFence({
      get: () => undefined,
      inject: (_, activate) => activate({
        get: (name) => name === 'connection' ? { admit: () => admission } : undefined,
        effect: fn => { disposers.push(fn()) },
      }),
    })
    return {
      check: () => check(makeReq('POST')),
      dispose: () => { for (const d of disposers) d?.() },
    }
  }
  const a = create({ rejection: 403 })
  const b = create({ peer: {} })
  assert.equal(a.check().verdict, 403)
  assert.deepEqual(b.check(), { available: true, verdict: null, error: null })
  b.dispose()
  assert.equal(b.check().available, false)
  assert.equal(a.check().verdict, 403)
  a.dispose()
})

await ok('平台门：两项服务联合可选注入，兼容旧版(.)与新版(:)，旧宿主仍可直接鉴权', async () => {
  assert.deepEqual(hostHalf.inject, ['webServer'])
  for (const connection of [{ admit: () => ({ rejection: 401 }) }, { requestRejection: () => 401 }]) {
    const calls = []
    const check = __test.createPlatformFence({
      get: () => connection,
      inject: services => { calls.push(services) },
    })
    assert.deepEqual(calls, [
      ['connection', 'connection:authentication'],
      ['connection', 'connection.authentication'],
    ])
    assert.equal(check(makeReq('POST')).verdict, 401)
  }
  // 过渡期两条都触发时，只卸载其中一条不会把 caller 误清回裸 ctx；两条都卸载后才不可用。
  const disposers = []
  const check = __test.createPlatformFence({
    get: () => undefined,
    inject: (_, activate) => activate({
      get: (name) => name === 'connection' ? { admit: () => ({ peer: {} }) } : undefined,
      effect: fn => { disposers.push(fn()) },
    }),
  })
  assert.equal(disposers.length, 2)
  disposers[0]()
  assert.equal(check(makeReq('POST')).available, true, '只卸载一条注入时另一条仍维持鉴权上下文')
  disposers[1]()
  assert.equal(check(makeReq('POST')).available, false, '两条注入都卸载后退回未注入状态')
})

await ok('平台门：admit 回未识别形状时拒绝执行，而不是静默放行', async () => {
  for (const admission of [undefined, null, {}, { rejection: 500 }, { peer: null }, true]) {
    const fence = __test.platformFence({
      get: (name) => (name === 'connection' ? { admit: () => admission } : undefined),
    }, makeReq('POST'))
    const label = JSON.stringify(admission) ?? 'undefined'
    assert.equal(fence.available, true, `${label} 仍应报告服务在（修法不是改配置）`)
    assert.equal(fence.verdict, null)
    assert.match(String(fence.error), /未识别/u, `${label} 不能悄悄放行 —— admit 是写路由唯一的凭据门`)
  }
})

await ok('平台门：请求事实在缺 host / host 为数组 / url 已绝对时都不崩', async () => {
  const capture = () => {
    const box = {}
    const ctx = {
      get: (name) => (name === 'connection'
        ? {
          admit: (request) => {
            box.request = request
            return { peer: {} }
          },
        }
        : undefined),
    }
    return { ctx, box }
  }

  const noHost = capture()
  const reqNoHost = makeReq('POST')
  delete reqNoHost.headers.host
  __test.platformFence(noHost.ctx, reqNoHost)
  assert.equal(noHost.box.request.url, '/dsh-desktop-restart/api/restart', 'Host 缺失就保留相对地址，别拼出 http://undefined')
  assert.equal(noHost.box.request.headers.host, undefined)

  const arrayHost = capture()
  __test.platformFence(arrayHost.ctx, makeReq('POST', { headers: { host: ['127.0.0.1:19387'] } }))
  assert.equal(arrayHost.box.request.url, 'http://127.0.0.1:19387/dsh-desktop-restart/api/restart', '数组取首个值')

  const absolute = capture()
  __test.platformFence(absolute.ctx, makeReq('POST', { url: 'https://127.0.0.1:19387/dsh-desktop-restart/api/restart' }))
  assert.equal(absolute.box.request.url, 'https://127.0.0.1:19387/dsh-desktop-restart/api/restart', '已是绝对地址就原样透传')

  const noSocket = capture()
  const reqNoSocket = makeReq('POST')
  delete reqNoSocket.socket
  __test.platformFence(noSocket.ctx, reqNoSocket)
  assert.equal('socket' in noSocket.box.request, false, 'socket 缺失就整个键省略，别塞 undefined 进去')
})

await ok('平台门：401 与 403 给出不同的修法说明', async () => {
  const unauthorized = __test.describeFenceRefusal({ verdict: 401 }, '重启')
  const forbidden = __test.describeFenceRefusal({ verdict: 403 }, '重启')
  assert.match(unauthorized, /会话凭据/u)
  assert.match(unauthorized, /页面/u)
  assert.match(forbidden, /信任栅栏/u)
  assert.notEqual(unauthorized, forbidden, '两种拒绝混成一句会让人对着 403 瞎猜')
  assert.match(__test.describeFenceRefusal({ verdict: 401 }, '清理设置'), /^清理设置/u, '要把操作名带上')
})

await ok('写路由：平台回 401 时重启被挡下，并说明缺会话凭据', async () => {
  const routes401 = ctxWithConnection({ requestRejection: () => 401 })
  const res = makeRes()
  await routes401.get('/dsh-desktop-restart/api/restart').handler(makeReq('POST'), res)
  assert.equal(res.statusCode, 401)
  const body = JSON.parse(res.body)
  assert.equal(body.ok, false)
  assert.match(body.error, /会话凭据/u)
})

await ok('写路由：平台回 403 时清理请求被挡下，提示信任栅栏', async () => {
  const routes403 = ctxWithConnection({ requestRejection: () => 403 })
  const res = makeRes()
  await routes403.get('/dsh-desktop-restart/api/sweep').handler(
    makeReq('POST', { url: '/dsh-desktop-restart/api/sweep' }),
    res,
  )
  assert.equal(res.statusCode, 403)
  assert.match(JSON.parse(res.body).error, /信任栅栏/u)
})

await ok('写路由：平台放行时照常往下走（这里走到「不是桌面版」）', async () => {
  const routesOpen = ctxWithConnection({ requestRejection: () => undefined })
  const res = makeRes()
  await routesOpen.get('/dsh-desktop-restart/api/restart').handler(makeReq('POST'), res)
  assert.equal(res.statusCode, 409, '放行之后仍要过原有的各项拒绝路径')
  assert.match(JSON.parse(res.body).error, /桌面版/u)
})

await ok('写路由：requestRejection 抛异常时返回503，不执行敏感操作', async () => {
  const routesThrow = ctxWithConnection({ requestRejection: () => { throw new Error('nope') } })
  const res = makeRes()
  await routesThrow.get('/dsh-desktop-restart/api/restart').handler(makeReq('POST'), res)
  assert.equal(res.statusCode, 503)
  assert.equal(JSON.parse(res.body).ok, false)
  assert.match(JSON.parse(res.body).error, /鉴权/u)
})

await ok('写路由：0.2.3 的组合（只有 admit）不再被判「缺少平台鉴权服务」', async () => {
  const routes = ctxWithConnection({ admit: () => ({ peer: {} }) })
  const res = makeRes()
  await routes.get('/dsh-desktop-restart/api/restart').handler(makeReq('POST'), res)
  assert.equal(res.statusCode, 409, '放行后应当走到「不是桌面版」，而不是 503')
  assert.match(JSON.parse(res.body).error, /桌面版/u)

  const denied = ctxWithConnection({ admit: () => ({ rejection: 401 }) })
  const unauthorized = makeRes()
  await denied.get('/dsh-desktop-restart/api/restart').handler(makeReq('POST'), unauthorized)
  assert.equal(unauthorized.statusCode, 401)
  assert.match(JSON.parse(unauthorized.body).error, /会话凭据/u)
})

await ok('状态路由：admit 组合下报 available:true、verdict 原样', async () => {
  const open = ctxWithConnection({ admit: () => ({ peer: {} }) })
  const res = makeRes()
  await open.get('/dsh-desktop-restart/api/status').handler(makeReq('GET'), res)
  assert.equal(res.statusCode, 200)
  assert.equal(JSON.parse(res.body).platformAuth.available, true)
  assert.equal(JSON.parse(res.body).platformAuth.verdict, null)

  const denied = ctxWithConnection({ admit: () => ({ rejection: 403 }) })
  const forbidden = makeRes()
  await denied.get('/dsh-desktop-restart/api/status').handler(makeReq('GET'), forbidden)
  assert.equal(forbidden.statusCode, 200, '状态路由只诊断不拦')
  assert.equal(JSON.parse(forbidden.body).platformAuth.verdict, 403)
})

await ok('状态路由：只诊断不拦 —— 鉴权失败也回 200 并把判定说出来', async () => {
  const routes = ctxWithConnection({ requestRejection: () => 401 })
  const res = makeRes()
  await routes.get('/dsh-desktop-restart/api/status').handler(makeReq('GET'), res)
  assert.equal(res.statusCode, 200, '状态路由必须能在鉴权失败时解释原因，而不是回 401')
  const body = JSON.parse(res.body)
  assert.equal(body.platformAuth.enforced, true)
  assert.equal(body.platformAuth.available, true)
  assert.equal(body.platformAuth.verdict, 401)
  assert.equal(body.platformAuth.error, null)
})

await ok('platformAuth=false 可退回旧行为（给桌面壳不带 cookie 的部署留后路）', async () => {
  const routes = ctxWithConnection({ requestRejection: () => 401 }, { platformAuth: false })
  const restart = makeRes()
  await routes.get('/dsh-desktop-restart/api/restart').handler(makeReq('POST'), restart)
  assert.equal(restart.statusCode, 409, '关掉平台门后应当回到「不是桌面版」，而不是 401')
  const status = makeRes()
  await routes.get('/dsh-desktop-restart/api/status').handler(makeReq('GET'), status)
  assert.equal(JSON.parse(status.body).platformAuth.enforced, false)
})

console.log('sweep')

await ok('清理：只挑「启动前就存在、启动后没被写过、且躺够最小年龄」的快照目录', async () => {
  const started = 1_000_000_000
  const day = 24 * 60 * 60 * 1000
  const now = started + 1000
  /** 造一个目录项。 */
  const entry = (name, createdAtMs, modifiedAtMs, isDir = true) => ({
    name, createdAtMs, modifiedAtMs, isDirectory: () => isDir,
  })
  const picked = orphanSnapshots([
    entry(`${SNAPSHOT_PREFIX}orphan`, started - 3 * day, started - 3 * day),
    entry(`${SNAPSHOT_PREFIX}young`, started - 1000, started - 1000),
    entry(`${SNAPSHOT_PREFIX}live`, started + 500, started + 500),
    entry(`${SNAPSHOT_PREFIX}writing`, started - 3 * day, started + 500),
    entry('not-a-snapshot', started - 3 * day, started - 3 * day),
    entry(`${SNAPSHOT_PREFIX}afile`, started - 3 * day, started - 3 * day, false),
    entry(`${SNAPSHOT_PREFIX}nan`, Number.NaN, started - 3 * day),
  ], started, { now, minAgeMs: day })
  assert.deepEqual(picked, [`${SNAPSHOT_PREFIX}orphan`])
})

await ok('清理：最小年龄默认是 24 小时', async () => {
  assert.equal(MIN_ORPHAN_AGE_MS, 24 * 60 * 60 * 1000)
})

await ok('清理：真删目录，前缀不对的、不是目录的都不动', async () => {
  const root = scratch('sweep')
  const doomed = join(root, `${SNAPSHOT_PREFIX}doomed`)
  const unrelated = join(root, 'unrelated')
  const asFile = join(root, `${SNAPSHOT_PREFIX}afile`)
  for (const dir of [doomed, unrelated]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'payload.bin'), Buffer.alloc(2048))
  }
  writeFileSync(asFile, 'x')
  // 把「启动时刻」放到未来、最小年龄放开：两条守卫本身在上面单独验，
  // 这里验证候选被统计，但所有目录都保留。
  //
  // 时间戳由测试自己固定注入（2026-10-20 的两轮 CI 教训）：Linux 上
  // stat().birthtime 常不可用（回退的 ctime 语义也不同），拿真实文件系统
  // 的时间戳喂判定，等于把「该不该删」挂在平台差异上 —— Windows 全绿、
  // Linux 随缘。判定逻辑交给上面的纯函数用例；这里用「把 mtime/创建时间
  // 拨到很久以前」保证目录必然被判为孤儿，然后专心验证「只预览、不删除」。
  const LONG_AGO = 1_000_000_000_000
  const OLD = Date.now() - LONG_AGO
  const logLines = []
  const result = await sweepOrphanSnapshots({
    tempRoot: root,
    startedAtMs: Date.now() + 60_000,
    minAgeMs: 0,
    log: (line) => logLines.push(line),
    // 注入时间戳来源：测试专用钩子，生产路径不传它。字段名与 node:fs 的
    // stat() 保持一致（birthtimeMs / ctimeMs / mtimeMs）。
    statOf: (target) => {
      const info = statSync(target)
      const isSnapshot = target.includes(SNAPSHOT_PREFIX)
      // 快照目录一律「很久以前建的、很久没写过」→ 必然命中孤儿；
      // 无关目录与文件同样给旧值，靠前缀/类型把它们挡在门外。
      const old = isSnapshot ? OLD : info.birthtimeMs
      return {
        isDirectory: () => info.isDirectory(),
        birthtimeMs: old,
        ctimeMs: old,
        mtimeMs: isSnapshot ? OLD : info.mtimeMs,
      }
    },
  })
  const scene = () => JSON.stringify({ scanned: result.scanned, removed: result.removed, failed: result.failed, logLines })
  assert.deepEqual(result.removed, [], `预览不得删除：${scene()}`)
  assert.equal(result.failed.length, 0, `有目录删失败：${scene()}`)
  assert.equal(result.bytes, 0, `字节数不符：${scene()}`)
  assert.equal(result.files, 0, `文件数不符：${scene()}`)
  assert.equal(existsSync(doomed), true, '候选必须保留，只做预览')
  assert.equal(existsSync(unrelated), true, '不是快照前缀的目录一个都不该碰')
  assert.equal(existsSync(asFile), true, '同前缀的文件不动')
})

await ok('清理：本次启动之后才建的目录一个都不碰', async () => {
  const root = scratch('sweep-live')
  const fresh = join(root, `${SNAPSHOT_PREFIX}fresh`)
  mkdirSync(fresh, { recursive: true })
  writeFileSync(join(fresh, 'payload.bin'), Buffer.alloc(512))
  const result = await sweepOrphanSnapshots({
    tempRoot: root,
    // 启动时刻在过去 → 刚建的目录「晚于启动」，必须被排除。
    startedAtMs: Date.now() - 60_000,
    minAgeMs: 0,
    log: () => {},
  })
  assert.deepEqual(result.removed, [], '活动会话的目录绝不能被删')
  assert.equal(existsSync(fresh), true)
})

await ok('清理：临时目录不存在时静默返回空结果', async () => {
  const result = await sweepOrphanSnapshots({
    tempRoot: join(tmpdir(), 'dsh-desktop-restart-does-not-exist-xyz'),
    startedAtMs: Date.now(),
    log: () => {},
  })
  assert.deepEqual(result.removed, [])
  assert.equal(result.scanned, 0)
})

await ok('插件设置：写进去读得回来，坏文件退回默认', async () => {
  const dir = scratch('settings')
  const file = join(dir, 'settings.json')
  assert.deepEqual(__test.readSettings(file), {}, '文件不存在时回空对象')
  assert.deepEqual(__test.writeSettings({ sweep: false }, file), { sweep: false })
  assert.deepEqual(__test.readSettings(file), { sweep: false })
  assert.deepEqual(__test.writeSettings({ other: 1 }, file), { sweep: false, other: 1 }, '合并写，不丢别的字段')
  writeFileSync(file, '{ 这不是 JSON')
  assert.deepEqual(__test.readSettings(file), {}, '内容坏了回空对象')
})

await ok('清理：设置文件里没有这一项时，默认值来自 config', async () => {
  // 先把设置文件清掉，模拟「用户没改过」。
  rmSync(join(String(process.env.DSH_HOME), 'desktop-restart', 'settings.json'), { force: true })

  // ① 新用户（没 config、没设置文件）→ **默认关闭**（2026-10-20 用户定）：
  //    装上插件不该顺手改掉系统行为，要清理的人自己开。
  const freshRoutes = new Map()
  hostHalf.apply({
    effect: (fn) => { fn() },
    webServer: { port: 19387, register: (spec) => { freshRoutes.set(spec.path, spec); return () => {} } },
    logger: () => ({ info() {}, warn() {}, error() {} }),
    inject: () => {},
  }, { command: false })
  const freshRes = makeRes()
  freshRoutes.get('/dsh-desktop-restart/api/status').handler(makeReq('GET'), freshRes)
  assert.equal(JSON.parse(freshRes.body).sweep.enabled, false, '新用户默认不做自动清理')

  // ② config 显式关 → 关
  const probeRoutes = new Map()
  hostHalf.apply({
    effect: (fn) => { fn() },
    webServer: { port: 19387, register: (spec) => { probeRoutes.set(spec.path, spec); return () => {} } },
    logger: () => ({ info() {}, warn() {}, error() {} }),
    inject: () => {},
  }, { sweep: false, command: false })
  const res = makeRes()
  probeRoutes.get('/dsh-desktop-restart/api/status').handler(makeReq('GET'), res)
  assert.equal(JSON.parse(res.body).sweep.enabled, false, 'config.sweep=false 且用户没改过 → 关闭')

  // ③ config 显式开 → 开（部署方要一份「默认开启」时仍可给）
  const onRoutes = new Map()
  hostHalf.apply({
    effect: (fn) => { fn() },
    webServer: { port: 19387, register: (spec) => { onRoutes.set(spec.path, spec); return () => {} } },
    logger: () => ({ info() {}, warn() {}, error() {} }),
    inject: () => {},
  }, { sweep: true, command: false })
  const onRes = makeRes()
  onRoutes.get('/dsh-desktop-restart/api/status').handler(makeReq('GET'), onRes)
  assert.equal(JSON.parse(onRes.body).sweep.enabled, true, 'config.sweep=true → 开启')
})

await ok('清理设置路由：非 POST 返回 405', async () => {
  const res = makeRes()
  await sweepRoute.handler(makeReq('GET'), res)
  assert.equal(res.statusCode, 405)
  assert.equal(res.headers.allow, 'POST')
})
await ok('清理设置路由：非 loopback 来源返回 403', async () => {
  const res = makeRes()
  await sweepRoute.handler(makeReq('POST', { remoteAddress: '10.0.0.5' }), res)
  assert.equal(res.statusCode, 403)
})

await ok('清理设置路由：run / enabled 都走通，且只动传进来的 Temp', async () => {
  // 把 TMP/TEMP 指向本次测试的目录：宿主半跑清理时读的是 tmpdir()，
  // 否则这条用例会去扫真实的系统 Temp。
  const fakeTemp = scratch('sweeptemp')
  const fresh = join(fakeTemp, `${SNAPSHOT_PREFIX}fresh`)
  mkdirSync(fresh, { recursive: true })
  writeFileSync(join(fresh, 'x.bin'), Buffer.alloc(1024))
  const savedTmp = process.env.TMP
  const savedTemp = process.env.TEMP
  process.env.TMP = fakeTemp
  process.env.TEMP = fakeTemp
  try {
    const run = makeRes()
    await sweepRoute.handler(makeReq('POST', { url: '/dsh-desktop-restart/api/sweep?run=1' }), run)
    const afterRun = JSON.parse(run.body)
    assert.equal(afterRun.ok, true)
    assert.equal(afterRun.last.removed, 0, '刚建的目录不该被删')
    assert.equal(existsSync(fresh), true)

    const off = makeRes()
    await sweepRoute.handler(makeReq('POST', { url: '/dsh-desktop-restart/api/sweep?enabled=0' }), off)
    assert.equal(JSON.parse(off.body).enabled, false)
    assert.equal(__test.readSettings().sweep, false, '开关要写进插件的设置文件')

    const on = makeRes()
    await sweepRoute.handler(makeReq('POST', { url: '/dsh-desktop-restart/api/sweep?enabled=1' }), on)
    const afterOn = JSON.parse(on.body)
    assert.equal(afterOn.enabled, true)
    assert.equal(__test.readSettings().sweep, true)
    assert.equal(existsSync(fresh), true, '打开开关顺手清一次，也不该碰新目录')
  } finally {
    if (savedTmp === undefined) delete process.env.TMP
    else process.env.TMP = savedTmp
    if (savedTemp === undefined) delete process.env.TEMP
    else process.env.TEMP = savedTemp
  }
})

await ok('状态路由：带上清理开关与上次结果', async () => {
  __test.writeSettings({ sweep: true })
  const res = makeRes()
  statusRoute.handler(makeReq('GET'), res)
  const body = JSON.parse(res.body)
  assert.equal(typeof body.sweep, 'object')
  assert.equal(body.sweep.enabled, true, '设置文件里开着就是开着')
  assert.equal(body.sweep.minAgeHours, 24, '界面要能说出「躺够 24 小时」这个数')
  __test.writeSettings({ sweep: false })
  const off = makeRes()
  statusRoute.handler(makeReq('GET'), off)
  assert.equal(JSON.parse(off.body).sweep.enabled, false, '设置文件里关着就是关着')
})

console.log('client half')

/** 载入 client bundle 顶层，取回它注册的 factory 与插件导出。 */
function loadClientBundle(options = {}) {
  const loads = []
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  // 只执行 bundle 顶层。它唯一的副作用就是注册 factory —— factory 本体不会运行，
  // 因此这里既不需要真的 react，也不会碰到任何真实环境。
  const windowObject = { __ModuleLoader__: { load: (spec) => loads.push(spec) } }
  // 需要测「本机保存的开关」时，把假的 localStorage 塞进这个 vm 的 window。
  if (options.storage !== undefined) windowObject.localStorage = options.storage
  runInNewContext(source, { window: windowObject })
  assert.equal(loads.length, 1, 'client.js 应当恰好注册一个 factory')
  assert.equal(typeof loads[0].factory, 'function', 'factory 必须是一个函数')
  const react = {
    createElement: () => null,
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
    useRef: () => ({ current: null }),
  }
  return { load: loads[0], plugin: loads[0].factory((name) => (name === 'react' ? react : undefined)) }
}

await ok('client bundle：factory id 必须等于 package.json 的包名', async () => {
  const { load } = loadClientBundle()
  assert.equal(
    load.id,
    packageJson.name,
    'client-modules 用解析出的包名作为浏览器模块身份：id 与包名不一致时，启动图里那一行永远不会激活，'
      + '重试会二次执行 bundle，并以 duplicate factory registration 让整个 web boot 失败'
      + '（2026-10-06 改 scoped 包名时正是这样崩的）',
  )
})

await ok('client bundle：确认态与警告态是两条不同的路（force 只在警告态发出）', async () => {
  await forceContract()
  await rollbackContract()
})

await ok('client bundle：等空闲再重启 —— wait/cancelWait 走通、按钮只在守卫响着时出现（B 项）', async () => {
  await waitCancelContract()
})

await ok('client bundle：守卫提示由结构化计数按语言组句（E 项）', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  sourceTextChecks.match("T001", source, /function guardHintOf/u, '必须有组句函数')
  const start = source.indexOf('function guardHintOf')
  const fn = source.slice(start, source.indexOf('\n\t\t}', start) + 3)
  sourceTextChecks.ok("T099", fn.length > 300, `guardHintOf 函数体要完整截取到（现在 ${String(fn.length)} 字符）`)
  // 有计数用计数组句；没有计数才退回宿主 reasons（宁可中文原文也不编话）。
  sourceTextChecks.match("T002", fn, /tasks\.turns/u, '要用宿主给的结构化计数（turns）')
  sourceTextChecks.match("T003", fn, /installs\.running/u, '要用宿主给的结构化计数（installs）')
  sourceTextChecks.match("T004", fn, /guard\.reasons.*join/us, '没有计数时退回宿主原句')
})

await ok('client bundle：安装中的硬拦不弹「仍要重启」，也不说「仍可重启」', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  const blockedAt = source.indexOf('result.blocked === true')
  const guardAt = source.indexOf('result.guard === true')
  sourceTextChecks.ok("T100", blockedAt > 0, '必须识别宿主半的硬拦响应')
  sourceTextChecks.ok("T101", blockedAt < guardAt, '硬拦要排在守卫确认之前，否则会弹一个勾选了也没用的确认框')
  sourceTextChecks.match("T005", source, /guardSuffix/u, '守卫提示的出路必须按 blocked 分开写')
  sourceTextChecks.match("T006", source, /blockedSuffix/u, '硬拦时必须说清「装完之前不能重启」（字典键）')
})

await ok('client bundle：字典 zh/en 两表键一致，代码引用的键全部存在（issue #1）', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  // 抠出 DICT 的两个语言表
  const dictStart = source.indexOf('const DICT = {')
  assert.ok(dictStart > 0, '必须有字典')
  const tableOf = (lang) => {
    const start = source.indexOf(lang + ': {', dictStart)
    assert.ok(start > 0, `字典里必须有 ${lang} 表`)
    const end = source.indexOf('},', start)
    return source.slice(start, end)
  }
  const keysOf = (table) => [...table.matchAll(/^\t{4}([A-Za-z0-9_]+):/gm)].map((m) => m[1])
  const zh = keysOf(tableOf('zh'))
  const en = keysOf(tableOf('en'))
  assert.equal(zh.length, en.length, '两个语言表的键数必须一致')
  const zhSet = new Set(zh)
  const enSet = new Set(en)
  assert.deepEqual(zh.filter((k) => !enSet.has(k)), [], '只在 zh 里的键是坏键')
  assert.deepEqual(en.filter((k) => !zhSet.has(k)), [], '只在 en 里的键是坏键')
  // 代码里 t("key") 引用的每一个键都必须在表里
  // 2026-12-02 真机：`t("headerImminent", {...})` 带参数，旧正则只认无参调用，
  // 于是缺键漏到了界面上（标题栏直接显示 headerImm...）。这里必须同时覆盖两种写法。
  const used = [...source.matchAll(/\bt\("([A-Za-z0-9_]+)"\s*[,)]/g)].map((m) => m[1])
  assert.ok(used.length > 40, `t() 引用应当覆盖几乎全部文案（现在 ${String(used.length)} 个）`)
  const missing = [...new Set(used)].filter((k) => !zhSet.has(k))
  assert.deepEqual(missing, [], `t() 引用了字典里不存在的键：${missing.join(', ')}`)
  // 间接引用：ENTRY_LABELS 与 DEFAULT_HINT_KEY / hostMessage 的 fallbackKey。
  // 只认 ENTRY_LABELS 那张表里的键对（锚定它后面的 t(copy[N])），否则
  // inject: ["slots", "locale"] 这类服务名数组也会被这个形状误抓
  // （0.4.1 首跑就这么红的 —— 服务声明不是字典键）。
  const entryBlock = /const ENTRY_LABELS = \{([\s\S]*?)\n\t\t\}/.exec(source)
  assert.ok(entryBlock, '必须保留 ENTRY_LABELS 表（六个开关的标题/说明键）')
  const entryKeys = [...entryBlock[1].matchAll(/\["([A-Za-z0-9_]+)",\s*"([A-Za-z0-9_]+)"\]/g)].flatMap((m) => [m[1], m[2]])
  assert.ok(entryKeys.length === 12, `ENTRY_LABELS 应有 6 行 × 2 键（现在 ${String(entryKeys.length)}）`)
  const entryMissing = entryKeys.filter((k) => !zhSet.has(k))
  assert.deepEqual(entryMissing, [], `ENTRY_LABELS 引用了不存在的键：${entryMissing.join(', ')}`)
  for (const key of ['defaultHint', 'blockedFallback', 'guardFallback', 'sweepLastPrefix', 'sweepJustNow', 'entriesGroup', 'manualGroup', 'scheduleGroup', 'historyGroup', 'diagnosticsGroup', 'declutterGroup']) {
    assert.ok(zhSet.has(key), `间接引用的键必须存在：${key}`)
  }
  // 2026-12-25 方向 C：设置页拆为「常规 / 定时 / 维护与其它」三页签 + 独立圆角分组卡，
  // 废除旧的杂物桶标题「附带功能」。
  sourceTextChecks.match("T007", source, /t\("declutterGroup"\)/u, '界面精简开关应归入独立分类')
  sourceTextChecks.doesNotMatch("T008", source, /sweepSubtitle|tidySubtitle/u, '旧的分开小标题应已移除')
  sourceTextChecks.ok(
    "T102", /declutterGroup: "界面精简",/u.test(source),
    '中文标题应明确为「界面精简」，不再叫笼统的「附带功能」',
  )
  sourceTextChecks.ok(
    "T103", /declutterGroup: "Interface cleanup",/u.test(source),
    '英文标题应明确为 "Interface cleanup"',
  )
})

await ok('client bundle：locale 服务可用则用之，不可用则按浏览器语言兜底', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  // 注册进官方 locale（语言跟随主应用）；注册失败/服务缺席时保留兜底 —— 不能起不来。
  sourceTextChecks.match("T009", source, /locale\.register\(LOCALE_NS, DICT\)/u, '必须把字典注册进官方 locale 服务')
  sourceTextChecks.match("T010", source, /locale\.bind\(LOCALE_NS\)/u, '必须用官方 bind 拿翻译函数')
  sourceTextChecks.match("T011", source, /navigator\.language/u, '兜底要按浏览器语言挑 zh/en')
  // 接入约定（0.4.0 的教训，2026-10-20 实测）：服务必须在导出的 inject 数组里
  // 声明、经 ctx.locale 访问 —— 只写 ctx.get("locale") 拿到 undefined，代码
  // 静默落到浏览器语言兜底，主应用切英文也不管用。官方插件全库 350+ 处都是
  // inject 声明的写法，ctx.get("locale") 仅 1 处例外。
  sourceTextChecks.match(
    "T012", source,
    /inject:\s*\["slots",\s*"locale"\]/u,
    '导出的 inject 数组必须声明 "locale"，否则服务根本注入不进来（0.4.0 因此失效）',
  )
  sourceTextChecks.match("T013", source, /ctx\.locale/u, '必须经 ctx.locale 访问服务（inject 声明的注入方式）')
  // 注入声明
  const pkg = JSON.parse(readFileSync(join(libDir, '..', 'package.json'), 'utf8'))
  assert.ok(
    pkg.dsh?.client?.inject?.includes('@deepseek-ai/dsh-client-locale'),
    'package.json 的 dsh.client.inject 必须声明 locale 包',
  )
  // 模块级不再有写死的界面中文 —— 字典、CONTACT_LABELS 与 INSPECTOR_LABELS（按官方
  // aria-label 原文认节点，8 种语言都要逐字对上，不能翻译）是仅有的例外。
  const dictStart = source.indexOf('const DICT = {')
  const dictEnd = source.indexOf('};', source.indexOf('hideContactOff:'))
  const inspectorStart = source.indexOf('const INSPECTOR_LABELS = [')
  const inspectorEnd = source.indexOf('];', inspectorStart)
  const outside = source.slice(0, dictStart) + source.slice(dictEnd + 2, inspectorStart) + source.slice(inspectorEnd + 2)
  const lines = outside.split('\n')
  const offenders = []
  lines.forEach((line, index) => {
    if (/const CONTACT_LABELS/.test(line)) return
    for (const hit of line.matchAll(/"([^"\n]*[\u4e00-\u9fff][^"\n]*)"/g)) offenders.push(`L${String(index + 1)}: ${hit[1]}`)
  })
  assert.deepEqual(
    offenders,
    [],
    `字典之外仍有写死的中文界面文案（issue #1 的回归）：${offenders.join(' | ')}`,
  )
})

await ok('client bundle：自己注入样式，且重复加载不重复插入', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  sourceTextChecks.match("T014", source, /typeof document !== "undefined"/u, '没有 document 的环境（测试 / SSR）不能炸')
  sourceTextChecks.match("T015", source, /querySelector\("style\[data-plugin-css=/u, '重复加载时不能重复插入同一个 style')
  sourceTextChecks.match("T016", source, /\.dshdr-/u, '选择器必须自带前缀，不能影响别的插件')
})

await ok('client bundle：标题栏按钮照抄官方座位里的真实按钮（ui-jobs JobListAction）', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  // 数值逐字取自 packages/client/ui-jobs/src/client/JobListAction.module.css 的 .trigger
  // —— 它就是会话标题栏 conversation.session.header.actions 座位里的真实按钮。
  for (const token of [
    'min-height:28px',
    'padding:3px 2px',
    'gap:3px',
    '--dsw-radius-sm',
    'line-height:18px',
    '--dsw-alias-label-tertiary',
    '@container (width<=540px)',
  ]) {
    sourceTextChecks.ok("T104", source.includes(token), `缺少与官方标题栏动作一致的 ${token}`)
  }
  sourceTextChecks.match(
    "T017", source,
    /\.dshdr-trigger:hover:not\(:disabled\),\.dshdr-trigger:focus-visible\{color:var\(--dsw-alias-label-secondary/u,
    '官方 hover / focus 只把字色提到 label-secondary，不加任何底色',
  )
})

await ok('client bundle：忙碌时有旋转动画，并尊重系统的减少动效', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  sourceTextChecks.match("T018", source, /@keyframes dshdr-spin/u)
  sourceTextChecks.match("T019", source, /data-busy=\\?"1\\?"/u)
  sourceTextChecks.match("T020", source, /prefers-reduced-motion:reduce/u)
})

// 2026-12-12：DSH 0.2.3-alpha.2 起客户端跑在 React 19 上。守住两件事：
// 不自带 React 副本（否则 React 18 元素在 React 19 下渲染不出来），
// 不用 React 19 已移除的 API（ReactDOM.render / findDOMNode / 字符串 ref 等）。
// 2026-12-13：manifest 的 client.inject 必须覆盖「槽位真正声明者」所在的包。
// 0.3.0 把 settings.general.item / settings.section 从 dsh-client-ui-settings
// 搬到了 dsh-client-ui-settings-general；两个包在 0.2.2 与 0.3.0 都存在，
// 同时声明才能在两个宿主版本上都拿到槽位。
await ok('manifest：client.inject 覆盖设置槽的声明者（0.3.0 迁移后仍可用）', async () => {
  const manifest = JSON.parse(readFileSync(join(libDir, '..', 'package.json'), 'utf8'))
  const inject = manifest?.dsh?.client?.inject
  assert.ok(Array.isArray(inject), 'dsh.client.inject 必须是数组')
  for (const required of [
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-conversation',
    '@deepseek-ai/dsh-client-ui-settings',
    '@deepseek-ai/dsh-client-ui-settings-general',
    '@deepseek-ai/dsh-client-ui-primitives',
  ]) {
    assert.ok(inject.includes(required), '缺少 inject 依赖：' + required)
  }
})

await ok('client bundle：按 React 19 的约束写（不自带 React、不用已移除 API）', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  for (const banned of ['ReactDOM.render', 'findDOMNode', 'unmountComponentAtNode', 'react-dom/test-utils', 'createClass', 'defaultProps', 'propTypes']) {
    assert.ok(!source.includes(banned), `客户端不得使用 React 19 已移除的 API：${banned}`)
  }
  // 正确形态：从 factory 的 require 取宿主共享模块表里的 React（0.3.0 起即 React 19）。
  assert.ok(/require\(["']react["']\)/u.test(source), '客户端必须从宿主共享模块表取 React（factory 的 require）')
  assert.ok(!/^\s*import\s[^\n]*from\s+["']react["']/mu.test(source), '不要用 ESM import 自带 React 副本')
})

await ok('client bundle：状态色用官方 token 名（warn，不是 warning）', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  sourceTextChecks.match("T021", source, /data-phase=warn\]\{color:var\(--dsw-alias-state-warn-primary/u, '会打断工作用官方的 warn 色')
  sourceTextChecks.match("T022", source, /data-phase=error\]\{color:var\(--dsw-alias-state-error-primary/u, '失败才是红色')
  // T023 于 2026-11-03 随 issue #3 改向：confirm 原为中性 label-primary，
  // 用户余光看不出文字变化，报「点了没反应」。改为与 warn 共用的危险色。
  sourceTextChecks.match("T023", source, /data-phase=confirm\]\{color:var\(--dsw-alias-state-error-primary/u, '普通确认要给可见的颜色信号（issue #3）')
  sourceTextChecks.ok("T105", !source.includes('--dsw-alias-state-warning-primary'), '官方没有 state-warning-primary 这个 token')
  sourceTextChecks.ok("T106", !source.includes('--dsw-alias-interactive-bg-hover-warning'), '这个 token 也不存在，别自造')
  sourceTextChecks.match("T024", source, /:active:not\(:disabled\)\{background:var\(--dsw-alias-interactive-bg-active/u, '按下态用官方 active token')
  sourceTextChecks.match("T025", source, /var\(--dsw-focus-ring-width/u, '焦点环用官方 token')
})

await ok('client bundle：状态变化对读屏可见（aria-live / aria-label / aria-busy）', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  sourceTextChecks.match("T026", source, /"aria-live": "polite"/u)
  sourceTextChecks.match("T027", source, /"aria-label": ariaLabelOf\(action\)/u)
  sourceTextChecks.match("T028", source, /"aria-busy"/u)
})

await ok('client bundle：aria-label 绝不放动态提示（皮肤插件会把它当可见标题）', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  // 2026-10-20 用户上报：dsh-claude-style 接管侧栏底部时用
  // `getAttribute("aria-label") || textContent` 当行标题，我们把
  // 「有任务在跑（…）；点两次仍可重启」塞进 aria-label，结果那句话
  // 被画成了按钮文字。这条断言把「提示不得进 aria-label」钉死。
  const start = source.indexOf('function ariaLabelOf')
  assert.ok(start > 0, '必须有 ariaLabelOf')
  const body = source.slice(start, source.indexOf('\n\t\t}', start) + 3)
  assert.ok(body.length > 100, `ariaLabelOf 函数体要能完整截取（现在 ${String(body.length)}）`)
  assert.doesNotMatch(body, /guardHint/u, 'aria-label 不得包含守卫提示（会被皮肤插件画成可见文字）')
  assert.doesNotMatch(body, /message/u, 'aria-label 不得包含结果消息')
  assert.doesNotMatch(body, /ariaWithGuard/u, '拼长句的那个键已废弃')
  // 提示改走 aria-describedby，且目标是一段视觉隐藏文本
  sourceTextChecks.match("T029", source, /function ariaDescriptionOf/u, '必须有独立的详细提示函数')
  sourceTextChecks.match("T030", source, /"aria-describedby": described === "" \? undefined : hintId/u, '两个常驻按钮都要接 describedby')
  sourceTextChecks.match("T031", source, /className: "dshdr-sr-only"/u, 'describedby 的目标必须是视觉隐藏文本')
  sourceTextChecks.match("T032", source, /\.dshdr-sr-only\{position:absolute;[^}]*clip:rect/u, 'sr-only 样式必须真的把它藏掉')
  // 提示不许进按钮的 textContent（皮肤插件在 aria-label 缺失时也会读它）
  const headerAt = source.indexOf('function HeaderRestartButton')
  const headerBody = source.slice(headerAt, source.indexOf('function SettingsRestartRow', headerAt))
  assert.match(headerBody, /described !== "" && React\.createElement\("span", \{ id: hintId/u, '隐藏提示是按钮的兄弟节点，不在按钮里面')
})

await ok('client bundle：无障碍文案压到 4 字以内（皮肤插件会把它当行标题显示）', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  const dictStart = source.indexOf('const DICT = {')
  const zhStart = source.indexOf('zh: {', dictStart)
  const zhBlock = source.slice(zhStart, source.indexOf('en: {', zhStart))
  const pairs = [...zhBlock.matchAll(/^\t{4}(aria[A-Za-z]+): "([^"]*)",/gm)].map((m) => [m[1], m[2]])
  assert.ok(pairs.length >= 7, `aria* 键应至少 7 个（现在 ${String(pairs.length)}）`)
  for (const [key, text] of pairs) {
    // 4 字是用户 2026-10-20 定的口径：这一行会原样出现在第三方皮肤的侧栏里。
    assert.ok(text.length <= 4, `${key} 超过 4 字（${String(text.length)} 字）：${text}`)
    // 黑名单只管**动态词**：计数与状态描述会被皮肤插件画成常驻行标题，
    // 而 4 字上限已经挡住了修饰语堆叠。
    assert.doesNotMatch(text, /任务|队列|安装|项|个/u, `${key} 不该带动态状态：${text}`)
  }
  // 英文侧同样要短（这一行在英文界面里也会被画出来）
  const enStart = source.indexOf('en: {', zhStart)
  const enBlock = source.slice(enStart, source.indexOf('\t\t\t},', enStart))
  const enPairs = [...enBlock.matchAll(/^\t{4}(aria[A-Za-z]+): "([^"]*)",/gm)].map((m) => [m[1], m[2]])
  assert.equal(enPairs.length, pairs.length, '中英 aria 键数必须一致')
  for (const [key, text] of enPairs) {
    assert.ok(text.length <= 16, `${key} 英文太长（${String(text.length)} 字符）：${text}`)
  }
})

await ok('client bundle：主区面板按同座位（任务看板）的页面版式排', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  // 2026-10-20 用户反馈：点左上角进去那页「布局有问题」——内容是 32/24 内边距
  // 的 560px 窄栏浮在满高主区里。原生版式（任务看板 [data-dsh-taskboard-view]）
  // 是：铺满高度 + bg-base + 14/16 内边距 + 标题 16px/700 与右侧工具同一行。
  sourceTextChecks.match("T033", source, /\.dshdr-panel\{[^}]*height:100%[^}]*\}/u, '面板要铺满主区高度')
  sourceTextChecks.match("T034", source, /\.dshdr-panel\{[^}]*background:var\(--dsw-alias-bg-base/u, '面板要自带 bg-base，别让底色透出')
  // 2026-12-26：顶部清障仅在 macOS（[data-platform="darwin"]）叠加，避免 Windows 双重留白。
  sourceTextChecks.match("T035", source, /\.dshdr-panel\{[^}]*padding:28px clamp\(24px,4vw,48px\) 48px/u, '内边距对齐 DSH 官方主区页面（默认顶部 28px、左右 clamp(24px,4vw,48px)、底部 48px）')
  assert.match(source, /\[data-platform=\\"darwin\\"\] \.dshdr-panel\{padding-top:calc\(28px \+ var\(--dsh-frame-top-clearance,0px\)\)\}/u, '仅 macOS 叠加 --dsh-frame-top-clearance 清障高度')
  sourceTextChecks.doesNotMatch("T036", source, /\.dshdr-panel\{[^}]*max-width:560px/u, '不该再用 560px 窄栏')
  sourceTextChecks.doesNotMatch("T037", source, /\.dshdr-panel\{[^}]*margin:0 auto/u, '窄栏居中会让内容浮在页面中间')
  sourceTextChecks.match("T038", source, /\.dshdr-panel-title\{[^}]*font-weight:700/u, '标题字重照原生（700，不是 500）')
  // 标题区与右上操作按钮横向排布（2026-12-25 面板 4 层改版：左侧标题+状态+说明，右上固定刷新+主按钮）
  sourceTextChecks.match("T039", source, /\.dshdr-panel-header\{[^}]*display:flex;align-items:flex-start;justify-content:space-between/u, '标题行要横向排列并左右分布')
  // 2026-12-08 真机：状态词原本 margin-left:auto 推到最右，面板铺满主区时像孤立标签；
  // 改成紧贴标题（重复文案另见 N12 去重）。
  sourceTextChecks.doesNotMatch("T040", source, /\.dshdr-panel-status\{[^}]*margin-left:auto/u, '状态词紧贴标题，不再推到最右')
  sourceTextChecks.match("T041", source, /function statusOf\(action\)/u, '要有状态词函数')
  // 说明 / 警告 / 结果都是卡片，而不是一行灰字（2026-12-25 警告条加 3px 左竖条）
  sourceTextChecks.match("T042", source, /\.dshdr-panel-warn\{[^}]*border:\.5px solid[^}]*border-left:3px solid[^}]*border-radius:(?:12px|var\(--dsw-radius-md,12px\))/u, '警告块要卡片化')
  sourceTextChecks.match("T043", source, /\.dshdr-panel-note\{[^}]*border:\.5px solid[^}]*border-radius:(?:12px|var\(--dsw-radius-md,12px\))/u, '结果块要卡片化')
  // 守卫提示单独成块，不再拼进说明里
  sourceTextChecks.match("T044", source, /const guardWarn = action\.guardHint === ""/u, '守卫提示要单独成一块')
})

await ok('client bundle：重启完成回执接进界面（2026-10-21）', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  // 宿主在状态里给 lastRestart；客户端要读它、要有一句话、要显示出来。
  sourceTextChecks.match("T045", source, /lastRestart: body\.lastRestart !== null/u, '要读宿主给的回执')
  sourceTextChecks.match("T046", source, /function restartReceiptText/u, '要有回执文案函数')
  sourceTextChecks.match("T047", source, /restartReceipt: "宿主已于 \{time\} 恢复（交接 \{sec\} 秒）/u, '回执只证明Host恢复，耗时为交接时间')
  sourceTextChecks.match("T048", source, /restart,\s*op,/u, 'useRestart 要 expose restart 与操作状态；额外状态字段不改变这个契约')
  // 主区面板里显示一行（或并入概览卡第 3 格，缺时间戳时退回提示条）
  sourceTextChecks.match("T049", source, /action\.restart !== null \? React\.createElement\("span", null, restartReceiptText\(action\.restart\)\) : null/u, '面板要显示回执行')
  // 设置行：没有别的提示时优先显示回执，而不是干巴巴的默认说明
  sourceTextChecks.match("T050", source, /action\.restart !== null \? restartReceiptText\(action\.restart\) : t\(DEFAULT_HINT_KEY\)/u, '设置行优先显示回执')
})

await ok('client bundle：图标优先用官方 IconRefreshOutlineRegular，兜底也是 16 格描边', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  sourceTextChecks.match("T051", source, /UI\.IconRefreshOutlineRegular/u, '官方图标集里有现成的刷新图标，优先用它')
  sourceTextChecks.match("T052", source, /viewBox: "0 0 16 16"/u, '兜底图标按官方约定画在 16 格里')
  sourceTextChecks.match("T053", source, /stroke: "currentColor"/u, '图标要跟文字颜色走')
  sourceTextChecks.match("T054", source, /fill: "none"/u, '描边图标必须 fill:none，否则会填成实心')
  sourceTextChecks.doesNotMatch("T055", source, /"⟳"/u, '不该再用字体符号当图标（字体缺字时会出现方框）')
})

await ok('client bundle：直接用官方组件，且取不到时有兜底', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  sourceTextChecks.match("T056", source, /require\("@deepseek-ai\/dsh-client-ui-primitives"\)/u, '要 require 官方组件库本体')
  sourceTextChecks.match("T057", source, /catch \{[\s\S]{0,40}?UI = null/u, 'require 必须在 try/catch 里：官方改名也不能把插件带崩')
  sourceTextChecks.match("T058", source, /UI\.Button/u, '设置页按钮用官方 Button')
  sourceTextChecks.match("T059", source, /UI\.RiskConfirmation/u, '风险确认用官方 RiskConfirmation')
  sourceTextChecks.match("T060", source, /variant: "ghost"/u, '官方 Button 的变体')
  sourceTextChecks.match("T061", source, /acknowledged: action\.modal\.acknowledged/u, 'RiskConfirmation 是受控的：勾选状态由调用方持有')
  sourceTextChecks.match("T062", source, /onAcknowledgedChange/u, '勾选回调用官方约定的名字')
  sourceTextChecks.match("T063", source, /data-variant": "ghost"/u, '兜底按钮也照抄官方 ghost 变体')
})

await ok('package.json：client.inject 声明了官方组件库', async () => {
  const inject = packageJson.dsh.client.inject
  assert.ok(inject.includes('@deepseek-ai/dsh-client-ui-primitives'), '必须在 inject 里声明，加载器才会先注册它')
  assert.ok(inject.includes('@deepseek-ai/dsh-client-ui-conversation'), '标题栏座位来自这个包')
})

await ok('文档：中英 README 为用户向说明并互相链接，技术细节另置 docs/technical.md', async () => {
  const enPath = join(libDir, '..', 'README.en.md')
  assert.ok(existsSync(enPath), 'README.en.md 必须存在')
  const en = readFileSync(enPath, 'utf8')
  // 英文版要有内容、要有回链、要覆盖关键用户章节 —— 不是占位文件。
  assert.ok(en.length > 4000, `英文 README 应当是完整说明而不是占位（现在 ${String(en.length)} 字符）`)
  assert.match(en, /\[简体中文\]\(README\.md\)/u, '英文版顶部要回链中文版')
  for (const section of ['## Install', '## Usage', '## Known limitations', '## Feedback and ideas']) {
    assert.ok(en.includes(section), `英文版缺少章节：${section}`)
  }
  const zh = readFileSync(join(libDir, '..', 'README.md'), 'utf8')
  assert.match(zh, /\[English\]\(README\.en\.md\)/u, '中文版顶部要前链英文版')
  for (const section of ['## 安装', '## 怎么用', '## 已知限制', '## 反馈与建议']) {
    assert.ok(zh.includes(section), `中文版缺少章节：${section}`)
  }
  assert.ok(packageJson.files.includes('README.en.md'), 'files 必须包含 README.en.md，否则 npm 包里没有它')
  // 2026-12-17：README 拆成用户向说明；实现细节、安全模型、测试边界移到 docs/technical.md。
  const tech = readFileSync(join(libDir, '..', 'docs', 'technical.md'), 'utf8')
  for (const section of ['## 第二部分：实现细节', '### 安全模型', '### 测试与验收边界']) {
    assert.ok(tech.includes(section), `技术参考缺少章节：${section}`)
  }
  assert.ok(zh.includes('docs/technical.md') && en.includes('docs/technical.md'), '两份 README 都要指向技术参考')
})

await ok('client bundle：两个侧栏入口用短名字，设置分区与页面标题保留全名', async () => {
  const { plugin } = loadClientBundle()
  const registered = []
  const slots = {
    inject: (name, fn) => { fn() },
    register: (options) => { registered.push(options); return () => {} },
  }
  plugin.apply({
    get: (key) => (key === 'slots' ? slots : undefined),
    effect: (fn) => fn(),
  })
  const labelOfEntry = (entry) => (typeof entry.label === 'function' ? entry.label() : entry.label)
  const panel = registered.find((entry) => entry.name === 'sidebar.panellist')
  const foot = registered.find((entry) => entry.name === 'sidebar.footer.action')
  const section = registered.find((entry) => entry.name === 'settings.section')
  assert.ok(panel !== undefined && foot !== undefined && section !== undefined, '三个座位都要注册')
  // 2026-10-20 用户：侧栏左上角那一条的名字也要短。侧栏行窄、收起或
  // 被第三方皮肤镜像时更容易被挤长，所以入口用 4 字，分区/标题留全名。
  for (const [name, entry] of [['左上角入口', panel], ['侧栏底部入口', foot]]) {
    assert.equal(labelOfEntry(entry), '重启应用', `${name}应当用短名字`)
  }
  assert.equal(labelOfEntry(section), '重启桌面应用', '设置分区标题保留全名')
})

await ok('会话标题栏：必须排在后台任务条目（order 20）之前', async () => {
  const { plugin } = loadClientBundle()
  const registered = []
  const slots = {
    inject: (name, fn) => { fn() },
    register: (options) => {
      registered.push(options)
      return () => {}
    },
  }
  plugin.apply({
    get: (key) => (key === 'slots' ? slots : undefined),
    effect: (fn) => fn(),
  })
  const header = registered.find((entry) => entry.name === 'conversation.session.header.actions')
  assert.ok(header !== undefined, '必须注册会话标题栏条目')
  assert.equal(typeof header.order, 'number', '标题栏条目必须显式声明 order')
  assert.ok(
    header.order < 20,
    '标题栏动作组是左紧排的：排在内置 jobs 条目（order 20）之后，'
      + '后台任务一跑起来本按钮就会被「N 个后台任务」往右顶走一截'
      + `（2026-10-06 实测 134px）。当前 order=${String(header.order)}`,
  )
})

await ok('左上角：注册进官方面板座位（同任务看板），行交给侧栏绘制', async () => {
  const { plugin } = loadClientBundle()
  const registered = []
  const slots = {
    inject: (name, fn) => { fn() },
    register: (options) => {
      registered.push(options)
      return () => {}
    },
  }
  plugin.apply({
    get: (key) => (key === 'slots' ? slots : undefined),
    effect: (fn) => fn(),
  })
  const panel = registered.find((entry) => entry.name === 'sidebar.panellist')
  assert.ok(panel !== undefined, '必须注册到左上角的面板座位')
  assert.equal(panel.id, 'dsh-desktop-restart')
  assert.equal(typeof panel.order, 'number', '官方行按 order 排序')
  assert.equal(typeof panel.label, 'function', '官方行用 label 画文字（任务看板传的也是函数）')
  const main = registered.find((entry) => entry.name === 'main')
  assert.ok(main !== undefined, '必须注册主区面板，否则点开是空的')
  assert.equal(main.key, 'dsh-desktop-restart', 'main 是按 key 配对的面板')

  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  sourceTextChecks.match("T064", source, /function PanelGlyph/u, '这个座位只提供图标组件')
  sourceTextChecks.match("T065", source, /variant: "primary"/u, '面板里的按钮用官方 Button 的 primary 变体')
})

await ok('插件开关：宿主 config 里的入口开关（缺省 true）', async () => {
  assert.deepEqual(__test.readEntries({}), { panel: true, footer: true, header: true, command: true, settingsRow: false, accountMenu: true, headerRefresh: false })
  const off = __test.readEntries({ footer: false, command: false })
  assert.equal(__test.readEntries({accountMenu:false}).accountMenu,false)
  assert.equal(__test.readEntries({accountMenu:undefined}).accountMenu,true)
  assert.equal(off.footer, false)
  assert.equal(off.command, false)
  assert.equal(off.panel, true, '没写的按 true')
})

await ok('插件开关：状态接口把默认开关给客户端', async () => {
  const res = makeRes()
  await statusRoute.handler(makeReq('GET'), res)
  const body = JSON.parse(res.body)
  assert.ok(body.entries && typeof body.entries === 'object', '状态里要有 entries')
  assert.equal(body.entries.footer, true)
  assert.equal(typeof body.entries.header, 'boolean')
})

await ok('插件开关：本机保存的选择能真的关掉入口（并保留开关页）', async () => {
  const store = new Map([['dsh-desktop-restart.entries', JSON.stringify({ footer: false })]])
  const storage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  }
  const { plugin } = loadClientBundle({ storage })
  const registered = []
  const slots = {
    inject: (name, fn) => {
      fn()
      return () => {}
    },
    register: (options) => {
      registered.push(options)
      return () => {}
    },
  }
  plugin.apply({
    get: (key) => (key === 'slots' ? slots : undefined),
    effect: (fn) => fn(),
  })
  const names = registered.map((entry) => entry.name)
  assert.ok(!names.includes('sidebar.footer.action'), '本地关掉的入口不该再注册')
  assert.ok(names.includes('sidebar.panellist'), '没关的照旧注册')
  assert.ok(names.includes('conversation.session.header.actions'))
  assert.ok(!names.includes('settings.general.item'), '设置页那一行默认关闭（2026-11-13 决定）')
{
  // 显式打开后仍应注册 —— 保留功能，只是默认不再打扰。
  const onStore = new Map([['dsh-desktop-restart.entries', JSON.stringify({ settingsRow: true })]])
  const onStorage = { getItem: (k) => (onStore.has(k) ? onStore.get(k) : null), setItem: (k, v) => onStore.set(k, String(v)), removeItem: (k) => onStore.delete(k) }
  const onBundle = loadClientBundle({ storage: onStorage })
  const onRegistered = []
  const onSlots = { inject: (name, fn) => { fn(); return () => {} }, register: (o) => { onRegistered.push(o); return () => {} } }
  onBundle.plugin.apply({ get: (k) => (k === 'slots' ? onSlots : undefined), effect: (fn) => fn() })
  assert.ok(onRegistered.map((e) => e.name).includes('settings.general.item'), '显式打开后仍注册')
}
  assert.ok(names.includes('settings.section'), '开关页本身必须一直在，否则关掉就回不来了')
})

await ok('插件开关：清理那一行读写的宿主设置，不是浏览器本地', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  sourceTextChecks.match("T066", source, /function SweepRow/u, '设置页要有这一行')
  sourceTextChecks.match("T067", source, /SWEEP_ROUTE/u, '必须打宿主路由，不能只在本地记一下')
  sourceTextChecks.match("T068", source, /\?enabled=1/u, '打开开关要通知宿主')
  sourceTextChecks.match("T069", source, /\?enabled=0/u, '关掉开关也要通知宿主')
  sourceTextChecks.match("T070", source, /\?run=1/u, '「立即清理」要能单独触发一次')
  sourceTextChecks.match("T071", source, /sweep: body\.sweep/u, '开关状态必须来自宿主的状态接口（不许客户端自己编默认值）')
  sourceTextChecks.match("T072", source, /默认只扫描并预览；开启上面的开关后才会真正删除/u, '界面明确默认只预览、删除需显式开启')
})

await ok('左侧边栏：注册进官方座位 sidebar.footer.action，照官方 42px 动作行', async () => {
  const { plugin } = loadClientBundle()
  const registered = []
  const slots = {
    inject: (name, fn) => { fn() },
    register: (options) => {
      registered.push(options)
      return () => {}
    },
  }
  plugin.apply({
    get: (key) => (key === 'slots' ? slots : undefined),
    effect: (fn) => fn(),
  })
  const footer = registered.find((entry) => entry.name === 'sidebar.footer.action')
  assert.ok(footer !== undefined, '必须注册到官方给第三方留的侧栏座位')
  assert.equal(footer.id, 'dsh-desktop-restart')
  assert.equal(footer.order, 100, '官方示例用的 order 是 100')
  assert.ok(typeof footer.label === 'string' && footer.label.length > 0, '官方示例带 label')

  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  // 数值逐字取自**同一个座位里另外两个占用者**（它们完全一致）：官方插件面板
  // CordisPanel.module.css 与第三方 dsh-diff-approval 的 PendingPanel.module.css。
  // 上一轮曾改成「侧栏设置行」（另一个座位）的数值，反而偏离了同座位的邻居。
  for (const token of [
    'height:42px',
    'border-radius:12px',
    'gap:8px',
    'padding:0 10px 0 8px',
    'font-size:14px',
    'line-height:22px',
    'width:calc(100% + 4px)',
    'margin:4px -2px',
  ]) {
    sourceTextChecks.ok("T107", source.includes(token), `缺少与同座位占用者一致的 ${token}`)
  }
  sourceTextChecks.match(
    "T073", source,
    /\.dshdr-foot-badge:hover:not\(:disabled\)\{background:var\(--dsw-alias-interactive-bg-hover/u,
    '官方 hover 是加 interactive-bg-hover 底色',
  )
  sourceTextChecks.match(
    "T074", source,
    /\.dshdr-foot\[data-rail=\\?"1\\?"\]\{width:36px;height:36px;margin:8px 0 10px\}/u,
    '收起成 rail 时官方是 36×36、margin 8px 0 10px',
  )
  sourceTextChecks.match(
    "T075", source,
    /\.dshdr-foot\[data-rail=\\?"1\\?"\] \.dshdr-foot-badge\{border-radius:50%;justify-content:center;gap:0;width:36px;height:36px;padding:0\}/u,
    '收起成 rail 时官方是圆形',
  )
  // 同座位里 dsh-diff-approval 的条目也是整行宽 + flex:none；容器不允许换行时，
  // 后注册的那个会被挤出容器、只露出一角（2026-10-09 实测）。
  sourceTextChecks.match(
    "T076", source,
    /\[class\*=\\"footerActions\\"\]:has\(\.dshdr-foot\)\{flex-wrap:wrap !important\}/u,
    '同座位多个整行条目时，容器必须允许换行，且只命中装着本插件这一行的容器',
  )
})

await ok('插件开关：手动清理必须留下看得见的回执', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  // 2026-10-10 实测：清理结果通常是「扫描 N 个、删掉 0 个」，两次一模一样时界面
  // 毫无变化，用户以为按钮坏了（其实点击成功）。所以手动清理必须写一句带时间戳的回执。
  sourceTextChecks.match("T077", source, /刚刚扫描/u, '手动扫描后必须写一句回执')
  sourceTextChecks.match("T078", source, /const clockOf/u, '回执要带时间戳，让「又跑了一次」看得见')
  sourceTextChecks.match("T079", source, /describe\(last\)/u, '提示文字统一走 describe（含时间戳）')
  sourceTextChecks.match("T080", source, /call\("\?run=1", true\)/u, '「立即清理」要标成手动触发')
  sourceTextChecks.match("T081", source, /const toggle = /u, '开关的拨动处理要单独一处，别把形状假设写死在 JSX 里')
})

await ok('插件开关：清理结果要显眼 —— 独立一行、按结果上色、跑起来转圈', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  // 2026-10-10 第二轮实测：上一轮只是把回执写成 12px 的 hint（`.dshdr-set-hint`），
  // 读完仍然觉得「好像没发生什么」。结果因此独立成行、按结果上色，忙碌时转圈。
  sourceTextChecks.match("T082", source, /className: "dshdr-set-result"/u, '结果必须有自己的那一行，不再借 hint 的位置')
  sourceTextChecks.match(
    "T083", source,
    /\.dshdr-set-result\[data-tone=ok\]\{color:var\(--dsw-alias-state-success-primary/u,
    '成功用官方成功色',
  )
  sourceTextChecks.match(
    "T084", source,
    /\.dshdr-set-result\[data-tone=warn\]\{color:var\(--dsw-alias-state-warn-primary/u,
    '有目录没删掉是警告色，不能谎报成功',
  )
  sourceTextChecks.match(
    "T085", source,
    /\.dshdr-set-result\[data-tone=error\]\{color:var\(--dsw-alias-state-error-primary/u,
    '失败用官方错误色',
  )
  sourceTextChecks.match("T086", source, /const toneOf = /u, '颜色要有唯一一处判定，别散落在各处')
  sourceTextChecks.match(
    "T087", source,
    /\.dshdr-spin\{display:inline-flex;transform-origin:center;animation:dshdr-spin/u,
    '忙碌时图标要转起来（官方 Button 不接受 data-busy，所以用可复用的类）',
  )
  sourceTextChecks.match(
    "T088", source,
    /prefers-reduced-motion:reduce\)\{[^}]*\.dshdr-spin\{animation:none\}/u,
    '系统开了「减少动效」时必须停转',
  )
})

// 2026-11-06 流畅度：只加过渡与入场动画，不改状态机；护栏锁住"减效必停 + 不整面板淡入"。
await ok('client bundle：流畅度动画有护栏（减少动效全停、只入场不退场、不碰整面板）', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  // 状态变色是渐变，不是硬闪。
  sourceTextChecks.match("T108", source, /transition:color \.18s ease/u, '状态色要有 .18s 过渡', '状态推进用渐变而非硬闪')
  // 按下反馈要真的存在（trigger / btn / foot-badge 三处）。
  sourceTextChecks.match("T109", source, /\.dshdr-trigger:active:not\(:disabled\)\{[^}]*transform:scale\(\.97\)/u, '标题栏按钮按下要缩放', '按下手感')
  sourceTextChecks.match("T110", source, /\.dshdr-btn:active:not\(:disabled\)\{transform:scale\(\.97\)\}/u, '兜底按钮按下要缩放', '按下手感')
  // 转圈改成带缓动的 0.9s（保留 keyframes 名，T018/T087 已单独断言）。
  sourceTextChecks.match("T111", source, /animation:dshdr-spin \.9s cubic-bezier\([^)]*\) infinite/u, '转圈用缓动而非匀速', '转圈观感')
  // 入场关键帧 + 只挂在三类结果块上，绝不挂 .dshdr-panel 整面板（会持续闪烁）。
  sourceTextChecks.match("T112", source, /@keyframes dshdr-enter\{from\{opacity:0;transform:translateY\(6px\)\}/u, '要有淡入+轻微上移的入场关键帧', '卡片入场')
  sourceTextChecks.match("T113", source, /\.dshdr-panel-warn,\.dshdr-panel-note,\.dshdr-panel-history\{animation:dshdr-enter \.16s ease-out both\}/u, '入场动画只给三块结果卡片', '动画作用域')
  sourceTextChecks.ok("T114", !/\.dshdr-panel\{[^}]*animation:/u.test(source), '整面板不许淡入淡出（状态刷新会变成持续闪烁）')
  // 减少动效：新增的过渡 / 入场 / 按下缩放全部被 reduce 块收进去。
  sourceTextChecks.match("T115", source, /prefers-reduced-motion:reduce\)\{[^@]*\.dshdr-panel-warn,\.dshdr-panel-note,\.dshdr-panel-history\{animation:none\}/u, '减效时卡片入场也要停', '无障碍')
  sourceTextChecks.match("T116", source, /prefers-reduced-motion:reduce\)\{[^@]*transition:none/u, '减效时所有过渡要停', '无障碍')
  sourceTextChecks.match("T117", source, /prefers-reduced-motion:reduce\)\{[^@]*transform:none\}/u, '减效时按下缩放要停', '无障碍')
})

await ok('顺手收拾界面：默认不动；明确开启后才藏，且不碰别的行', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  const react = {
    createElement: () => null,
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
    useRef: () => ({ current: null }),
  }
  /**
   * 在给定的本机存储值下跑一遍 apply。
   * @param {string | null} stored - localStorage 里存的值（null = 新用户）。
   * @returns {{ contact: object, settings: object, observerState: { observed: boolean }, load: object }} 现场。
   */
  const runWith = (stored) => {
    const loads = []
    /** 一个只够本插件用的假菜单项。 */
    const makeItem = (text) => ({
      nodeType: 1,
      role: 'menuitem',
      textContent: text,
      parentElement: null,
      style: {},
      attrs: {},
      matches: (selector) => selector === 'button[role="menuitem"]',
      querySelectorAll: () => [],
      setAttribute(key, value) { this.attrs[key] = value },
      removeAttribute(key) { delete this.attrs[key] },
    })
    const contact = makeItem('意见反馈')
    const settings = makeItem('设置')
    const observerState = { observed: false }
    class FakeMutationObserver {
      observe() { observerState.observed = true }
      disconnect() {}
    }
    runInNewContext(source, {
      window: {
        __ModuleLoader__: { load: (spec) => loads.push(spec) },
        localStorage: { getItem: () => stored, setItem: () => {} },
      },
      document: {
        body: {
          nodeType: 1,
          textContent: '',
          matches: () => false,
          querySelectorAll: (selector) => (selector === 'button[role="menuitem"]' ? [settings, contact] : []),
        },
        querySelector: () => null,
        createElement: () => ({ dataset: {} }),
        head: { appendChild: () => {} },
        querySelectorAll: () => [],
      },
      MutationObserver: FakeMutationObserver,
    })
    const plugin = loads[0].factory((name) => (name === 'react' ? react : undefined))
    const slots = { inject: (name, fn) => { fn() }, register: () => () => {} }
    plugin.apply({ get: (key) => (key === 'slots' ? slots : undefined), effect: (fn) => fn() })
    return { contact, settings, observerState, load: loads[0] }
  }

  // ① 新用户：什么都没存 → **不动**（2026-10-20 用户定：附带功能默认关闭）
  const fresh = runWith(null)
  assert.equal(fresh.contact.style.display, undefined, '没存过时默认不藏')
  assert.equal(fresh.contact.attrs['data-dshdr-hidden'], undefined, '不该留隐藏标记')
  assert.equal(fresh.observerState.observed, false, '没开启时不必盯着菜单')
  assert.equal(fresh.settings.style.display, undefined, '「设置」那一项：一个字节都不许动')

  // ② 用户明确开启（存 "1"）→ 藏掉并留标记
  const on = runWith('1')
  assert.equal(on.contact.style.display, 'none', '开启后要藏掉「意见反馈」')
  assert.equal(on.contact.attrs['data-dshdr-hidden'], '1', '要留标记，关掉开关时才恢复得回来')
  assert.equal(on.settings.style.display, undefined, '「设置」那一项：一个字节都不许动')
  assert.equal(on.observerState.observed, true, '要盯着以后挂上来的菜单（它是点开才渲染的）')

  // ③ 用户明确关闭（存 "0"）→ 不动
  const off = runWith('0')
  assert.equal(off.contact.style.display, undefined, '明确关闭时不动')
  assert.equal(off.observerState.observed, false, '关闭时也不必盯着菜单')

  assert.equal(fresh.load.factory.length, 1, 'factory 仍然只接受 require 一个参数')
})

await ok('顺手收拾界面：开关存在本机、关掉能原样恢复，认不出文字就不动手', async () => {
  const source = readFileSync(join(libDir, 'client.js'), 'utf8')
  sourceTextChecks.match("T089", source, /const CONTACT_LABELS = \["意见反馈", "Feedback"\]/u, '认人只用这两种文字')
  sourceTextChecks.match("T090", source, /button\[role=\\"menuitem\\"\]/u, '内置账号菜单给的就是这个形状，没有 id / data 可认')
  sourceTextChecks.match("T091", source, /new MutationObserver/u, '菜单是点开才挂 DOM 的，不能只在启动时扫一次')
  sourceTextChecks.match("T092", source, /node\.removeAttribute\(HIDER_ATTR\)/u, '关掉开关要把标记摘掉')
  sourceTextChecks.match("T093", source, /node\.style\.display = ""/u, '关掉开关要把被藏的元素放开')
  sourceTextChecks.match("T094", source, /HIDE_CONTACT_STORE_KEY/u, '开关存本机即可（这是纯客户端行为）')
  sourceTextChecks.match("T095", source, /raw === "1"/u, '没存过时默认不藏（新用户原样）')
  sourceTextChecks.match("T096", source, /CONTACT_LABELS\.indexOf\(text\) < 0/u, '认不出就跳过，绝不误伤别的菜单项')
})

await ok('host bundle：cordis.patch.yml 挂载的包名等于 package.json 的包名', async () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const mounted = [...patch.matchAll(/^\s*name:\s*["']?([^"'\s#]+)["']?\s*$/gmu)].map((match) => match[1])
  assert.deepEqual(mounted, [packageJson.name], 'cordis.patch.yml 里的挂载名必须与包名一致')
})

console.log('helper')

await ok('helper：缺参数时以退出码 1 结束', async () => {
  const result = spawnSync(process.execPath, [helperPath], { encoding: 'utf8' })
  assert.equal(result.status, 1)
})

await ok('helper：handoff 文件不存在时以退出码 1 结束', async () => {
  const result = spawnSync(process.execPath, [helperPath, join(tmpdir(), 'dsh-desktop-restart-missing.json')], { encoding: 'utf8' })
  assert.equal(result.status, 1)
})

await okWindows('helper：目标映像名不符时拒绝，且不启动任何进程', async () => {
  const dir = scratch('smoke')
  const logPath = join(dir, 'helper.log')
  const handoffPath = join(dir, 'handoff.json')
  writeFileSync(handoffPath, JSON.stringify({
    mainPid: process.pid,
    // 故意声明一个与当前进程映像名不同的目标：helper 必须拒绝。
    exe: 'C:\\Windows\\System32\\notepad.exe',
    hostPid: 1,
    port: 0,
    logPath,
    opPath: join(dir, 'op.json'),
    delayMs: 50,
  }), 'utf8')

  const result = spawnSync(process.execPath, [helperPath, handoffPath], { encoding: 'utf8' })
  assert.equal(result.status, 0)

  const log = readFileSync(logPath, 'utf8')
  assert.match(log, /refusing/u, 'helper 应当记录拒绝原因')
  assert.doesNotMatch(log, /relaunched/u, 'helper 不应启动任何进程')
})

await okWindows('helper：缺少可验证主进程时拒绝拉起，不伪造重启成功', () => {
  const dir = scratch('relaunch')
  const logPath = join(dir, 'helper.log')
  const handoffPath = join(dir, 'handoff.json')
  writeFileSync(handoffPath, JSON.stringify({
    // 不存在的 pid：缺少实例归属证明，必须停止，不能在未知实例旁重拉。
    mainPid: 999999999,
    // where.exe 不带参数会立即退出，正好模拟「拉起来了但没活下来」。
    exe: 'C:\\Windows\\System32\\where.exe',
    hostPid: 1,
    port: 0,
    logPath,
    opPath: join(dir, 'op.json'),
    delayMs: 50,
    relaunchAttempts: 3,
    relaunchVerifyMs: 100,
    // 测试与无人值守部署可以关掉失败弹窗，否则这里会弹出模态框。
    alertOnFailure: false,
  }), 'utf8')

  const result = spawnSync(process.execPath, [helperPath, handoffPath], { encoding: 'utf8' })
  assert.equal(result.status, 0)

  const log = readFileSync(logPath, 'utf8')
  assert.match(log, /refusing:.*could not prove/u, '必须说明无法证明实例归属')
  assert.doesNotMatch(log, /relaunched/u, '没有身份证明不能拉起')
  assert.doesNotMatch(log, /restart complete/u, '不应谎报重启完成')
})

await ok('helper：把主进程的启动参数原样带回（引号与空格，Windows 分支）', async () => {
  const exe = 'C:\\Program Files\\DSH\\DeepSeek Harness.exe'
  assert.deepEqual(helper.relaunchArgsFromWindows(`"${exe}"`, exe), [], '只有可执行文件时等于没有参数')
  assert.deepEqual(
    helper.relaunchArgsFromWindows(`"${exe}" --user-data-dir "D:\\my data\\dsh" --inspect=9229`, exe),
    ['--user-data-dir', 'D:\\my data\\dsh', '--inspect=9229'],
  )
  assert.equal(helper.relaunchArgsFromWindows(`"C:\\Other\\app.exe" --x`, exe), null, '命令行不是同一个程序时放弃复用')
  assert.equal(helper.relaunchArgsFromWindows(`"${exe}" "a\\"b"`, exe), null, '带转义引号时不做有损解析')
  // 同一个可执行文件还有渲染/GPU 子进程与 host 两种身份，抓错就宁可不带参数：
  // 2026-10-08 活体验证时，按 pid 抓错一行就能拿到一长串 Chromium 内部开关。
  assert.equal(
    helper.relaunchArgsFromWindows(`"${exe}" --type=renderer --user-data-dir="C:\\x"`, exe),
    null,
    '渲染/GPU 子进程的命令行不是启动参数',
  )
  assert.equal(
    helper.relaunchArgsFromWindows(`"${exe}" --expose-internals "C:\\host.js" "C:\\profiles\\desktop"`, exe),
    null,
    'host 子进程的命令行不是启动参数',
  )
  assert.equal(helper.relaunchArgsFromWindows('', exe), null)
  assert.equal(helper.relaunchArgsFromWindows(undefined, exe), null)
})

await ok('helper：macOS 启动参数还原——exe 路径含空格时按前缀切分（macOS 移植）', async () => {
  // macOS 上应用可执行文件路径常含空格（…/DeepSeek Harness.app/…/DeepSeek Harness），
  // 且 ps -o command 不加引号。走 POSIX 分支：命令行以 exe 原样开头，剩下的才是参数。
  const exe = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
  assert.deepEqual(helper.relaunchArgsFromPosix(exe, exe), [], '只有可执行文件时等于没有参数')
  assert.deepEqual(
    helper.relaunchArgsFromPosix(`${exe} --user-data-dir=/tmp/my data`, exe),
    ['--user-data-dir=/tmp/my', 'data'], '无引号时按空白切分（mac 少见，但语义要一致）',
  )
  assert.deepEqual(
    helper.relaunchArgsFromPosix(`${exe} --user-data-dir="/tmp/my data"`, exe),
    ['--user-data-dir=/tmp/my data'], '被引号包裹的参数保留内部空格',
  )
  assert.deepEqual(
    helper.relaunchArgsFromPosix(`${exe.toLowerCase()} --flag=1`, exe),
    ['--flag=1'], 'macOS APFS 默认大小写不敏感，前缀匹配兼容大小写差异',
  )
  assert.deepEqual(
    helper.relaunchArgsFromPosix('/app/i\u0307 --flag=1', '/App/\u0130'),
    ['--flag=1'], 'Unicode 大小写扩展字符（İ ↔ i̇）按折叠长度对齐切分，不把组合点切成参数',
  )
  assert.deepEqual(
    helper.relaunchArgsFromPosix('/App/\u0130 --flag=1', '/app/i\u0307'),
    ['--flag=1'], 'Unicode 大小写扩展字符反向同样切分准确',
  )
  assert.equal(helper.relaunchArgsFromPosix(`${exe} --TYPE=renderer`, exe), null, '大小写变体的渲染子进程标记同样拒绝')
  assert.equal(helper.relaunchArgsFromPosix(`${exe} --Expose-Internals /x.js /profile`, exe), null, '大小写变体的 host 标记同样拒绝')
  assert.match(readFileSync(join(process.cwd(), 'lib/helper/process.cjs'), 'utf8'), /LC_ALL:\s*'C'/u, 'macOS ps 调用固定 LC_ALL=C，避免非英文 locale 影响 lstart 解析')
  assert.equal(helper.relaunchArgsFromPosix('/Applications/Other.app/x --y', exe), null, '命令行不是同一个程序时放弃复用')
  assert.equal(helper.relaunchArgsFromPosix(`${exe} --type=renderer`, exe), null, '渲染子进程命令行不是启动参数')
  assert.equal(helper.relaunchArgsFromPosix(`${exe} --expose-internals /x.js /profile`, exe), null, 'host 子进程命令行不是启动参数')
  assert.equal(helper.relaunchArgsFromPosix('', exe), null)
  // 分派：Windows 用引号分词，POSIX 用前缀分词，两条路径都要在各自平台上给出正确结果。
  assert.deepEqual(helper.tokenizePosix('--a="x y" --b'), ['--a=x y', '--b'])
})
await ok('helper：拉起新实例前清掉上一次进程的痕迹，保留安装身份（2026-10-21）', async () => {
  // 借鉴 dsh-restart-desktop：只清 Node 模式变量是不够的 —— 新实例会继承
  // 上个进程的会话 id、已经没人听的旧端口、以及「我跑在 DSH shell 里」的假标记。
  const cleaned = helper.launchEnvFrom({
    ELECTRON_RUN_AS_NODE: '1',
    DSH_DESKTOP_NODE_EXECUTABLE: 'C:\\x\\node.exe',
    DSH_SESSION_ID: 'session-old',
    DSH_WEB_URL: 'http://127.0.0.1:1411',
    DSH_SHELL: '1',
    DSH_HOME: 'C:\\Users\\u\\.dsh',
    DSH_PROFILE: 'desktop',
    DSH_PROFILE_DIR: 'C:\\Users\\u\\.dsh\\profiles\\desktop',
    PATH: 'C:\\Windows',
  })
  for (const gone of ['ELECTRON_RUN_AS_NODE', 'DSH_DESKTOP_NODE_EXECUTABLE', 'DSH_SESSION_ID', 'DSH_WEB_URL', 'DSH_SHELL']) {
    assert.equal(Object.prototype.hasOwnProperty.call(cleaned, gone), false, `必须清掉 ${gone}`)
  }
  // 安装身份必须留着：否则新实例会跑去用默认 profile
  assert.equal(cleaned.DSH_HOME, 'C:\\Users\\u\\.dsh', 'DSH_HOME 要留着')
  assert.equal(cleaned.DSH_PROFILE, 'desktop', 'DSH_PROFILE 要留着')
  assert.equal(cleaned.DSH_PROFILE_DIR, 'C:\\Users\\u\\.dsh\\profiles\\desktop', 'DSH_PROFILE_DIR 要留着')
  assert.equal(cleaned.PATH, 'C:\\Windows', '无关变量原样带过')
  // 大小写不敏感（Windows 环境变量本就不分大小写）
  const lower = helper.launchEnvFrom({ dsh_shell: '1', dsh_home: 'C:\\h' })
  assert.equal(Object.prototype.hasOwnProperty.call(lower, 'dsh_shell'), false, '小写写法的 DSH_SHELL 也要清')
  assert.equal(lower.dsh_home, 'C:\\h', '小写写法的 DSH_HOME 要留着')
  // 不修改入参（纯函数）
  const source = { DSH_SHELL: '1' }
  helper.launchEnvFrom(source)
  assert.equal(source.DSH_SHELL, '1', '不能改动调用方给的对象')
})
await ok('helper：兜底只选可证明的后代，同路径其他实例不参与', async () => {
  const exe = 'C:\\Program Files\\DSH\\DeepSeek Harness.exe'
  const createdAt = '2026-10-21T01:00:00.000Z'
  const processes = [
    { pid: 10, parentPid: 1, path: exe, createdAt },
    { pid: 11, parentPid: 10, path: exe.toUpperCase(), createdAt },
    { pid: 12, parentPid: 10, path: 'D:\\Other Copy\\DeepSeek Harness.exe', createdAt },
    { pid: 13, parentPid: 10, path: null, createdAt },
    { pid: 20, parentPid: 1, path: exe, createdAt },
  ]
  assert.deepEqual(helper.leftoverPids(processes, 10, exe), [11])
  assert.deepEqual(helper.leftoverPids(processes, 10, exe, [11]), [])
  assert.deepEqual(helper.leftoverPids(processes, 99, exe), [], '未知根进程不推断归属')
  assert.deepEqual(helper.leftoverPids([], 10, exe), [])
  assert.deepEqual(helper.leftoverPids(null, 10, exe), [])
})

await okWindows('helper：端口被占但实例归属不明时保留替身host', async () => {
  // 占住一个端口，模拟「主进程已经没了，host 还攥着监听不放」。
  const server = net.createServer()
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port

  // 替身 host：一个真的测试进程；helper 无权结束它，只由本测试在finally收尾。
  const decoy = spawn(process.execPath, ['-e', 'setTimeout(function () {}, 60000)'], {
    stdio: 'ignore',
    windowsHide: true,
  })
  /** 进程是否还在。 */
  const alive = (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  try {
    const dir = scratch('host')
    const logPath = join(dir, 'helper.log')
    const handoffPath = join(dir, 'handoff.json')
    writeFileSync(handoffPath, JSON.stringify({
      // 已经不在的主进程：helper 查不到映像名，于是跳过 kill。
      mainPid: 999999999,
      exe: 'C:\\Windows\\System32\\where.exe',
      hostPid: decoy.pid,
      port,
      logPath,
      opPath: join(dir, 'op.json'),
      delayMs: 50,
      relaunchAttempts: 1,
      relaunchVerifyMs: 100,
      // 三个等待上限在这里缩短，免得这条用例真的等满 30 秒。
      mainExitTimeoutMs: 200,
      portFreeTimeoutMs: 200,
      portRelistenTimeoutMs: 200,
      alertOnFailure: false,
    }), 'utf8')

    const result = spawnSync(process.execPath, [helperPath, handoffPath], { encoding: 'utf8' })
    assert.equal(result.status, 0)

    const log = readFileSync(logPath, 'utf8')
    assert.match(log, /refusing:.*could not prove/u, '实例归属不明应拒绝')
    assert.doesNotMatch(
      log,
      new RegExp(`killing leftover pid ${String(decoy.pid)}\\b`, 'u'),
      'host 不该混在残留进程里被顺手带走',
    )

    await new Promise((resolve) => { setTimeout(resolve, 300) })
    assert.equal(alive(decoy.pid), true, '不属于已验证实例的host必须保持存活')
  } finally {
    if (alive(decoy.pid)) decoy.kill()
    server.close()
  }
})

await okWindows('helper：问不出进程表时拒绝，不盲杀或重拉', async () => {
  // 把 PATH 指到一个空目录：tasklist / taskkill / powershell 全都调不到，
  // 正好模拟「进程表读不出来」。helper 必须拒绝操作。
  const emptyPath = scratch('nopath')
  const dir = scratch('blind')
  const logPath = join(dir, 'helper.log')
  const handoffPath = join(dir, 'handoff.json')
  writeFileSync(handoffPath, JSON.stringify({
    // 不存在的 pid：正常路径下 helper 会查到「映像名 null」，据此跳过 kill。
    mainPid: 999999999,
    exe: 'C:\\Windows\\System32\\where.exe',
    hostPid: 1,
    port: 0,
    logPath,
    opPath: join(dir, 'op.json'),
    delayMs: 50,
    relaunchAttempts: 1,
    relaunchVerifyMs: 100,
    alertOnFailure: false,
  }), 'utf8')

  const result = spawnSync(process.execPath, [helperPath, handoffPath], {
    encoding: 'utf8',
    env: { ...process.env, PATH: emptyPath, Path: emptyPath },
  })
  assert.equal(result.status, 0)

  const log = readFileSync(logPath, 'utf8')
  assert.match(log, /refusing:.*could not prove/u, '读不到身份时必须如实拒绝')
  assert.doesNotMatch(log, /taskkill|relaunched/u, '身份不可验证时不能杀进程或重拉')
})

await ok('helper：拉起输出捕获——句柄保持打开时真 spawn 成功，子进程输出落进诊断日志（2026-11-08 事故机制·正确形态）', async () => {
  // 真机 2026-11-08：拉起捕获把日志句柄先 closeSync 再传给 spawn，Windows 上必然
  // EBADF。这条钉住「正确形态」——fd 保持打开（Node 官方 detached 示例同款），
  // 子进程的 stdout/stderr 真的经继承句柄写进同一个诊断日志文件。
  const dir = scratch('relaunchcapture')
  const logPath = join(dir, 'diag.log')
  const fd = openSync(logPath, 'a')
  try {
    const child = spawn(process.execPath, ['--eval', 'require("node:fs").writeSync(1, "captured-ok" + String.fromCharCode(10))'], {
      detached: true,
      stdio: ['ignore', fd, fd],
      windowsHide: false,
      cwd: dirname(process.execPath),
    })
    const code = await new Promise((resolve, reject) => { child.on('exit', resolve); child.on('error', reject) })
    assert.equal(code, 0, '子进程应正常退出')
    assert.ok(readFileSync(logPath, 'utf8').includes('captured-ok'), '子进程输出要落进诊断日志')
  } finally {
    try { closeSync(fd) } catch { /* 已关闭 */ }
  }
})

await okWindows('helper：拉起输出捕获——句柄先关再传，Windows 上 spawn 必然同步抛 EBADF（2026-11-08 事故形态钉死）', async () => {
  // 逐字复刻事故形态：openSync 后 closeSync，再把同一个 fd 数字传进 spawn 的
  // stdio。libuv 按 fd 找底层句柄，已关闭 → 同步抛 EBADF，新实例从未被创建。
  // 钉死「为什么先关再传是错的」，防止未来被无意改回去。
  const dir = scratch('relaunchebadf')
  const fd = openSync(join(dir, 'diag.log'), 'a')
  closeSync(fd)
  let thrown = null
  try {
    const child = spawn(process.execPath, ['--eval', 'process.exit(0)'], { detached: true, stdio: ['ignore', fd, fd], windowsHide: false })
    child.on('error', () => {})
    child.unref()
  } catch (error) { thrown = error }
  assert.ok(thrown, '句柄已关闭时 spawn 必须同步抛错')
  assert.equal(thrown.code, 'EBADF', '抛的必须是 EBADF：' + String(thrown))
})

await ok('helper：源代码不得再出现 closeSync——先关句柄再 spawn 就是 2026-11-08 两次重启失败的全部根因', async () => {
  // helper.cjs 里句柄只服务拉起捕获。VM 用例的 closeSync 是空操作、假 spawn 不校验
  // fd，真机全链路用例又会被调试环境里「进程消亡 + CIM 查询」的冻结干扰（见
  // 2026-11-09 交接），三者都拦不住回归 —— 源码护栏 + 上面两条机制钉死才是组合拳。
  const source = readFileSync(helperPath, 'utf8')
  assert.doesNotMatch(source, /closeSync/u, 'helper.cjs 不得调用 closeSync：日志句柄必须保持打开，helper 退出时由系统回收')
})

await ok('helper：命令行分词在引号内保留空格', async () => {
  assert.deepEqual(helper.tokenizeCommandLine('a "b c" d'), ['a', 'b c', 'd'])
  assert.deepEqual(helper.tokenizeCommandLine('  a   b  '), ['a', 'b'])
  assert.deepEqual(helper.tokenizeCommandLine('""'), [''])
  assert.deepEqual(helper.tokenizeCommandLine(''), [])
})

await ok('helper：从 netstat 里认出「谁在听」（重启完成的新判据）', async () => {
  // 0.2.1-rc.2 起桌面版每次启动换端口，所以不能再等旧端口回来，
  // 只能反过来找「同一个可执行文件开着的回环监听」。
  const sample = [
    '',
    '活动连接',
    '',
    '  协议  本地地址          外部地址        状态           PID',
    '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1000',
    '  TCP    127.0.0.1:4453         0.0.0.0:0              LISTENING       47176',
    '  TCP    127.0.0.1:8418         127.0.0.1:1335         ESTABLISHED     30396',
    '  TCP    192.168.1.5:139        0.0.0.0:0              LISTENING       4',
    '  TCP    [::1]:10317            [::]:0                 LISTENING       44896',
    '  UDP    127.0.0.1:1900         *:*                                    3000',
    '  TCP    fe80::1%12:54321       0.0.0.0:0              LISTENING       777',
    '',
  ].join('\r\n')
  const rows = helper.parseNetstatListeners(sample)
  assert.ok(Array.isArray(rows))
  assert.deepEqual(
    rows.map((row) => row.port).sort((a, b) => a - b),
    [135, 4453, 10317],
    '只取回环/通配地址上的 LISTENING：局域网地址、ESTABLISHED、UDP 都不算',
  )
  assert.deepEqual(rows.find((row) => row.port === 4453), { port: 4453, pid: 47176 })
  assert.equal(helper.parseNetstatListeners(''), null, '读不到要回 null，而不是「没有在听」')
  assert.equal(helper.parseNetstatListeners(undefined), null)
})

await ok('helper：从 lsof 里认出「谁在听」（macOS 移植）', async () => {
  const sample = [
    'COMMAND    PID   USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME',
    'DeepSeek  4641 roozen   25u  IPv4 0xf507f86bbe99fe91      0t0  TCP 127.0.0.1:54780 (LISTEN)',
    'DeepSeek  4641 roozen   29u  IPv4 0x8f13faa714e98e93      0t0  TCP 127.0.0.1:9230 (LISTEN)',
    'DeepSeek  9999 roozen   10u  IPv4 0xabc                  0t0  TCP *:6000 (LISTEN)',
    'Other      111 roozen    1u  IPv6 0xdef                     0t0  TCP [::1]:8080 (LISTEN)',
    'Other      222 roozen    1u  IPv4 0x123                     0t0  TCP 192.168.1.5:139 (LISTEN)',
    'Other      333 roozen    1u  IPv4 0x456                     0t0  TCP 127.0.0.1:5000->127.0.0.1:6000 (ESTABLISHED)',
  ].join('\n')
  const rows = helper.parseLsofListeners(sample)
  assert.ok(Array.isArray(rows))
  assert.deepEqual(
    rows.map((row) => row.port).sort((a, b) => a - b),
    [8080, 6000, 9230, 54780].sort((a, b) => a - b),
    '只取回环/通配地址上的 LISTEN：局域网地址、ESTABLISHED 都不算',
  )
  assert.deepEqual(rows.find((row) => row.port === 54780), { port: 54780, pid: 4641 })
  assert.equal(helper.parseLsofListeners(''), null, '读不到要回 null，而不是「没有在听」')
  assert.equal(helper.parseLsofListeners(undefined), null)
})

await ok('设置页：清理旧登录令牌的开关已接线（客户端键 + 宿主默认关闭，2026-11-10）', async () => {
  // 2026-11-10 用户决定启用 C 方案：默认关闭，只有显式开启才在重启窗口里删多余令牌。
  const client = readFileSync(join(libDir, 'client.js'), 'utf8')
  const host = readFileSync(join(libDir, 'index.js'), 'utf8')
  assert.match(client, /authCookiePrune/u, '设置页要能写入 authCookiePrune')
  assert.match(client, /cookiePrune:/u, '中英文都要有开关文案')
  // 2026-11-10 审查 R09：中性名称必须让位给本轮交互（确认/警告/进行中）。
  assert.match(client, /action\.phase !== "confirm" && action\.phase !== "warn" && action\.phase !== "restarting"/u, '菜单中性文案不得压过确认态')
  assert.match(host, /prune: settings\.authCookiePrune === true/u, '默认关闭：只有显式存 true 才清理')
  assert.match(host, /pruneStale: authCookieHealth\(\)\.prune/u, '交接里要带上清理意愿')
})
await ok('有任务时两击直接强制重启（2026-10-29 决策甲）', async () => {
  await forceContract()
  const broken = readFileSync(join(libDir,'client.js'),'utf8').replace('params.push("now=1")','params.push("now=0")')
  await assert.rejects(()=>forceContract(broken),/now=1/,'executed request mutation must make the behavior test fail')
})

await ok('文档：技术参考里写的冒烟测试数量与实际一致', async () => {
  // 这条挡的是「加了测试却忘了改文档」—— 也顺带挡住反过来的「文档说加了、其实没加」
  // 那种曾经出现过的情况（2026-10-15：提交说明写着新增 10 项，仓库里一项都没有）。
  // 2026-12-17：README 精简为用户向，测试边界与数量移到 docs/technical.md。
  const readme = readFileSync(join(libDir, '..', 'docs', 'technical.md'), 'utf8')
  const claimed = /离线冒烟测试（(\d+) 项，其中 (\d+) 项仅 Windows）/u.exec(readme)
  assert.ok(claimed, '技术参考必须写明「总数 + 其中仅 Windows 的数量」')
  const total = Number(claimed[1])
  const windowsOnly = Number(claimed[2])
  // 这一条自己也占一项；仅 Windows 的用例在本平台跳过时不计入。
  const expectedHere = total - (process.platform === 'win32' ? 0 : windowsOnly)
  assert.equal(passed + 1, expectedHere, '技术参考写的数量与本平台实际不符：加了测试就要同步改文档')
  // 「仅 Windows」的声明也要对账 —— 非 Windows 平台上真能数出来；Windows 上
  // 跑不到这条对账（skipped 恒为 0），由 CI 的 Linux 三档代为核对。
  if (process.platform !== 'win32') {
    assert.equal(skippedWindowsOnly, windowsOnly, '技术参考声明的「仅 Windows」数量与实际跳过的用例数不符')
  }
})

console.log('')
if (skippedWindowsOnly > 0) {
  console.log('all ' + String(passed) + ' checks passed (' + String(skippedWindowsOnly) + ' skipped: Windows-only)')
} else {


  console.log('all ' + String(passed) + ' checks passed')
}

console.log(`TEXT CHECKS ONLY: ${sourceTextChecks.count(true)} retained source regex assertions; ${sourceTextChecks.count()-sourceTextChecks.count(true)} structural assertions; not behavior acceptance`)

console.log(`GROUP SUMMARY: ${passed} total groups; ${sourceTextGroups} contain registered text-only checks (not behavior proof)`)
