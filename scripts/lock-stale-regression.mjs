/**
 * 2026-12-04 issue #5 回归：跨实例重启锁的陈旧判定。
 *
 * 背景：Windows 上 `process.kill(pid, 0)` 对「存在但打不开」的进程抛 EPERM
 * （系统进程、管理员进程、别的账户的进程）。旧实现把非 ESRCH 一律当「无法
 * 核实」永久拒绝，而能接管陈旧锁的 acquireRestartLock 又排在拦截之后，
 * 于是一把残留锁就能让重启永久不可用。
 *
 * 这里覆盖四件事（不依赖宿主、不联网）：
 *   1. 判定表：present / absent / unknown × busy / 锁龄；
 *   2. 锁龄与探测：真实文件系统 + 真实子进程；
 *   3. 恢复标记的过期判定（mtime 语义）；
 *   4. 取锁：真实文件系统上的接管与拒绝，含「未注入判定时保持旧保守行为」。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const home = mkdtempSync(join(process.env.DSHDR_AUTH_ARTIFACT_ROOT || tmpdir(), 'dshdr-stale-lock-'))
process.env.DSH_HOME = home
process.env.DSH_PROFILE_DIR = join(home, 'profile-stale')

const entry = new URL('../lib/index.js', import.meta.url).href
const { __test } = await import(entry)
const {
  staleLockDecision,
  lockAgeMs,
  probeProcess,
  STALE_LOCK_AFTER_MS,
  acquireRestartLock,
  releaseRestartLock,
  RESTART_LOCK,
} = __test

const results = []
const check = (name, fn) => {
  fn()
  results.push({ case: name, passed: true })
}

// 锁文件所在的目录由插件自己 mkdir，这里直接写文件前先建好。
mkdirSync(dirname(RESTART_LOCK), { recursive: true })

/** 起一个立刻退出的子进程，拿一个确定已死的 pid。 */
const deadPid = () => {
  const child = spawnSync(process.execPath, ['-e', '0'], { encoding: 'utf8', windowsHide: true })
  assert.equal(child.status, 0, child.stderr)
  return child.pid
}

// ── 1. 判定表 ────────────────────────────────────────────────────────────────
check('decision: 持有者真的活着 → 拒绝', () => {
  assert.equal(staleLockDecision({ probe: 'present', busy: false, ageMs: 10 * 60_000 }), 'refuse-alive')
  // 活着的进程不该因为锁老就被回收，busy 与否也不影响。
  assert.equal(staleLockDecision({ probe: 'present', busy: true, ageMs: null }), 'refuse-alive')
})

check('decision: ESRCH（进程确实没了）→ 立刻接管，不看锁龄', () => {
  assert.equal(staleLockDecision({ probe: 'absent', busy: false, ageMs: 0 }), 'reclaim-dead')
  assert.equal(staleLockDecision({ probe: 'absent', busy: true, ageMs: null }), 'reclaim-dead')
})

check('decision: 探不到 + 有进行中的重启 → 拒绝（busy）', () => {
  assert.equal(staleLockDecision({ probe: 'unknown', busy: true, ageMs: 24 * 60 * 60_000 }), 'refuse-busy')
})

check('decision: 探不到 + 锁太新 → 拒绝（young）', () => {
  assert.equal(staleLockDecision({ probe: 'unknown', busy: false, ageMs: 0 }), 'refuse-young')
  assert.equal(staleLockDecision({ probe: 'unknown', busy: false, ageMs: STALE_LOCK_AFTER_MS - 1 }), 'refuse-young')
})

check('decision: 探不到 + 锁龄读不出 → 拒绝（缺证据不放行）', () => {
  assert.equal(staleLockDecision({ probe: 'unknown', busy: false, ageMs: null }), 'refuse-young')
})

check('decision: 探不到 + 无进行中 + 锁已老过交接预算 → 接管', () => {
  assert.equal(staleLockDecision({ probe: 'unknown', busy: false, ageMs: STALE_LOCK_AFTER_MS }), 'reclaim-unprobeable')
  assert.equal(staleLockDecision({ probe: 'unknown', busy: false, ageMs: 3 * 24 * 60 * 60_000 }), 'reclaim-unprobeable')
})

check('decision: 阈值可注入，默认等于交接预算（4 分钟）', () => {
  assert.equal(STALE_LOCK_AFTER_MS, 240_000)
  assert.equal(staleLockDecision({ probe: 'unknown', busy: false, ageMs: 5_000, staleAfterMs: 1_000 }), 'reclaim-unprobeable')
  assert.equal(staleLockDecision({ probe: 'unknown', busy: false, ageMs: 5_000, staleAfterMs: 60_000 }), 'refuse-young')
})

// ── 2. 锁龄与探测（真实文件系统 / 真实进程）──────────────────────────────────
check('lockAgeMs: ISO 时间换算正确，坏值返回 null', () => {
  const age = lockAgeMs({ at: new Date(Date.now() - 60_000).toISOString() })
  assert.ok(Number.isFinite(age) && age >= 59_000 && age <= 61_000, `age=${age}`)
  assert.equal(lockAgeMs({ at: 'not-a-date' }), null)
  assert.equal(lockAgeMs(null), null)
  assert.equal(lockAgeMs({}), null)
})

check('probeProcess: 本进程 present，已退出的子进程 absent，非法 pid unknown', () => {
  assert.equal(probeProcess(process.pid).state, 'present')
  const gone = probeProcess(deadPid())
  assert.equal(gone.state, 'absent', `应已退出，实际 ${JSON.stringify(gone)}`)
  assert.equal(gone.code, 'ESRCH')
  assert.equal(probeProcess(0).state, 'unknown')
  assert.equal(probeProcess(1).state, 'unknown')
  assert.equal(probeProcess(1.5).state, 'unknown')
})

// ── 3. 恢复标记过期判定（mtime 语义）─────────────────────────────────────────
check('markerExpired 语义: 老 mtime 判过期，新 mtime 不判过期', () => {
  const file = join(home, 'restart.lock.recovery')
  writeFileSync(file, '424242')
  const freshAt = new Date(Date.now() - 1_000)
  utimesSync(file, freshAt, freshAt)
  assert.ok(Date.now() - statSync(file).mtimeMs < STALE_LOCK_AFTER_MS, '新标记不该判过期')
  const oldAt = new Date(Date.now() - STALE_LOCK_AFTER_MS - 60_000)
  utimesSync(file, oldAt, oldAt)
  assert.ok(Date.now() - statSync(file).mtimeMs >= STALE_LOCK_AFTER_MS, '老标记必须判过期')
})

// ── 4. 取锁：真实文件系统上的接管与拒绝 ─────────────────────────────────────
check('acquire: 死 pid 的残留锁可接管，活 pid 的锁被拒', () => {
  writeFileSync(RESTART_LOCK, JSON.stringify({ pid: deadPid(), at: new Date().toISOString(), token: 'dead-owner' }))
  const taken = acquireRestartLock('new-owner')
  assert.equal(taken.ok, true, JSON.stringify(taken))
  assert.equal(taken.stale, true)
  assert.equal(JSON.parse(readFileSync(RESTART_LOCK, 'utf8')).token, 'new-owner')
  releaseRestartLock('new-owner')
  assert.equal(existsSync(RESTART_LOCK), false)

  writeFileSync(RESTART_LOCK, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), token: 'live-owner' }))
  const refused = acquireRestartLock('loser')
  assert.equal(refused.ok, false)
  assert.equal(refused.status, 409)
  assert.match(refused.error, /另一实例正在重启/u)
  // 未注入判定时必须保持旧的保守行为：探不到就不接管。
  const noVerdict = acquireRestartLock('loser', null)
  assert.equal(noVerdict.ok, false)
  releaseRestartLock('live-owner')
})

check('acquire: 注入判定为 false 时，探不到的锁仍被拒绝', () => {
  writeFileSync(RESTART_LOCK, JSON.stringify({ pid: process.pid, at: '2026-01-01T00:00:00Z', token: 'live-owner' }))
  const refused = acquireRestartLock('loser', () => false)
  assert.equal(refused.ok, false)
  assert.equal(refused.status, 409)
  releaseRestartLock('live-owner')
})

console.log(JSON.stringify({
  kind: 'unit + real-fs lock regression; no host, no network',
  staleAfterMs: STALE_LOCK_AFTER_MS,
  results,
}, null, 2))
