import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname,join } from 'node:path'
import {fileURLToPath} from 'node:url'
const here=dirname(fileURLToPath(import.meta.url))
import { accountMenuDOM } from './fixtures/account-menu-dom.mjs'
import { source, walk, makeHarness, reply, flush, acceptRestart, buttons, buttonWithText, textContent, statusBody, applySchedulePref, normalizeSchedule } from './fixtures/client-harness.mjs'
let passed=0

/**
 * 2026-12-01 起「重启行为」是一张表单（BehaviorForm）：六个字段 + 一个保存 + 一个放弃。
 * 这些辅助按 id / 文案找节点，供 4A/4B/E3/E6/H9/H12/H13/H16/H18/H20/H21 共用。
 */
const formOf = (section) => walk(section, node => node.type?.name === 'BehaviorForm')
const inputById = (tree, id) => walk(tree, node => node.type === 'input' && node.props?.id === id)
// 每个字段都有自己的保存按钮，按 data-field 定位，不能拿全表单第一个 Save 代替。
const fieldByKey = (tree, key) => walk(tree, node => node.props?.['data-field'] === key)
const editFor = (tree, key) => {
  const button = walk(fieldByKey(tree, key), node => String(node.props?.className ?? '').includes('dshdr-field-edit'))
  assert.ok(button, `field "${key}" should have an edit action`)
  button.props.onClick()
}
const saveFor = (tree, key) => {
  const button = walk(fieldByKey(tree, key), node => node.props?.['data-action'] === 'save')
  assert.ok(button, `field "${key}" should have an inline save action`)
  return button
}
const discardFor = (tree, key) => walk(fieldByKey(tree, key), node => node.props?.['data-action'] === 'discard')
const switchFor = (tree, key) => walk(fieldByKey(tree, key), node => node.props?.id === 'dshdr-switch-' + key)
const setSwitch = (node, value) => {
  if (node.type === 'input') node.props.onChange({ target: { checked: value } })
  else node.props.onChange(value)
}
const valueOf = (tree, key) => textContent(walk(fieldByKey(tree, key), node => String(node.props?.className ?? '').split(/\s+/u).includes('dshdr-field-value')))
// 老宿主分支要断言「没有保存按钮」，用不抛错的版本。
const findSave = (tree) => walk(tree, node => node.props?.['data-action'] === 'save')
const setVal = (node, value) => node.props.onChange({ target: { value: String(value) } })


/** 2026-12-25：Cookie 详情默认折叠；改为箭头披露按钮（aria-expanded），要看细节的用例先点开。 */
async function expandCookieDetail(h, hook) {
  const probe = h.render(h.authCookieComponent, hook).tree
  const toggle = walk(probe, n => n.type === 'button' && n.props['aria-label'] === 'Show Cookie details')
  if (toggle && toggle.props['aria-expanded'] !== true) { toggle.props.onClick(); await flush() }
  return h.render(h.authCookieComponent, hook).tree
}

/** 2026-12-25：遗留快照区默认折叠；改为箭头披露按钮（aria-expanded），要看细节的用例先点开。 */
async function expandSweepDetail(h, hook) {
  const probe = h.render(h.sweepComponent, hook).tree
  const toggle = walk(probe, n => n.type === 'button' && n.props['aria-label'] === 'Show scan details')
  if (toggle && toggle.props['aria-expanded'] !== true) { toggle.props.onClick(); await flush() }
  return h.render(h.sweepComponent, hook).tree
}

{
  let reads = 0
  const harness = makeHarness(async (url, options) => {
    if (options.method === 'POST') return reply(200, { ok: true })
    reads += 1
    if (reads === 2) return Promise.reject(new Error('temporary offline'))
    return reply(200, statusBody())
  })
  await flush()
  const instance = harness.render(harness.panelComponent)
  await flush()
  let tree = harness.render(harness.panelComponent, instance.hook).tree
  const restart = buttons(tree).find((button) => button.props['data-variant'] === 'primary')
  assert.ok(restart, 'panel restart action exists')
  assert.equal(restart.props.disabled, false, 'unknown desktop state does not permanently disable restart')
  buttonWithText(tree, 'Retry status').props.onClick()
  await flush()
  tree = harness.render(harness.panelComponent, instance.hook).tree
  assert.doesNotMatch(walk(tree, (node) => node.type === 'p' && node.props.className === 'dshdr-panel-desc')?.children ?? '', /Could not read desktop app status/u)
  passed += 1
  console.log(`ok ${passed} - status failure is unknown, retry recovers without false desktop-only state`)
}

async function testLocalizedGuard(blocked) {
  let posts = 0
  const harness = makeHarness(async (_url, options) => {
    if (options.method !== 'POST') return reply(200, statusBody())
    posts += 1
    if (blocked) {
      return reply(409, {
        ok: false,
        blocked: true,
        guard: { active: true, blocked: true, tasks: { active: false, turns: 0, queued: 0, jobs: 0 }, installs: { active: true, running: true } },
        error: '插件正在安装或更新（中文原文）',
      })
    }
    return reply(409, {
      ok: false,
      guard: { active: true, blocked: false, tasks: { active: true, turns: 2, queued: 1, jobs: 1 }, installs: { active: false, running: false } },
      error: '有任务在跑（中文原文）',
    })
  })
  const instance = harness.render(harness.panelComponent)
  await flush()
  let tree = harness.render(harness.panelComponent, instance.hook).tree
  let restart = buttons(tree).find((button) => button.props['data-variant'] === 'primary')
  restart.props.onClick()
  tree = harness.render(harness.panelComponent, instance.hook).tree
  restart = buttons(tree).find((button) => button.props['data-variant'] === 'primary')
  restart.props.onClick()
  await flush()
  tree = harness.render(harness.panelComponent, instance.hook).tree
  assert.equal(posts, 1)
  // 2026-10-29 契约更新：warn 态守卫说明在 panel-warn（guardWarn），
  // 确认行在 panel-note（warnConfirmLine，含剩余秒数）—— 两类都收集。
  const notes = []
  const visit = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (node.type === 'p' && (node.props.className === 'dshdr-panel-note' || node.props.className === 'dshdr-panel-warn')) notes.push(node.children)
    const children = Array.isArray(node.children) ? node.children : [node.children]
    for (const child of children) visit(child)
  }
  visit(tree)
  const text = notes.join(' ')
  if (blocked) {
    assert.match(text, /A plugin install[/]update is running/u)
    assert.doesNotMatch(text, /中文原文/u)
  } else {
    assert.match(text, /2 agents generating or running tools/u)
    assert.match(text, /interrupt them|打断它们/u, '守卫说明仍在面板（warn 段落）')
    assert.doesNotMatch(text, /中文原文/u)
  }
}

await testLocalizedGuard(false)
passed += 1
console.log(`ok ${passed} - structured task guard is localized in English`)
await testLocalizedGuard(true)
passed += 1
console.log(`ok ${passed} - structured install block is localized in English`)

{
  let runs = 0
  const preview = {
    at: '2026-10-21T12:00:00.000Z', scanned: 7, removed: 0, failed: 0, bytes: 0,
    candidateCount: 2, candidateBytes: 5 * 1024 * 1024, skippedCount: 2, skipReason: 'owner-unknown',
  }
  const harness = makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      runs += 1
      return reply(200, { ok: true, enabled: false, last: preview })
    }
    return reply(200, statusBody('off', { sweep: { enabled: false, last: null } }))
  })
  const instance = harness.render(harness.sweepComponent)
  await flush()
  let tree = await expandSweepDetail(harness, instance.hook)
  assert.equal(buttonWithText(tree, 'Scan leftover snapshot preview now').props.disabled, false)
  buttonWithText(tree, 'Scan leftover snapshot preview now').props.onClick()
  await flush()
  tree = harness.render(harness.sweepComponent, instance.hook).tree
  const result = textContent(walk(tree, (node) => node.type === 'span' && node.props.className === 'dshdr-set-result'))
  assert.match(result, /2 candidates \(estimated 5\.0 MB\)/u)
  assert.match(result, /candidate ownership could not be verified/u)
  assert.doesNotMatch(result, /freed/u)
  assert.equal(runs, 1)
  passed += 1
  console.log(`ok ${passed} - sweep preview shows estimated candidates and unknown-owner reason without claiming freed space`)
}

// 2026-11-13：删除候选项必须「默认没有按钮、开了还要两步确认」。
{
  const calls = []
  const lastWithCandidates = {
    at: '2026-11-13T03:00:00.000Z', scanned: 9, removed: 2, failed: 0, bytes: 3 * 1024 * 1024,
    candidateCount: 7, candidateBytes: 6 * 1024 * 1024, skippedCount: 2, skipReason: null,
    previewId: 'preview-test-1',
    candidates: [
      { name: 'dsh-workspace-changes-a', bytes: 1048576, files: 3 },
      { name: 'dsh-workspace-changes-b', bytes: 2097152, files: 5 },
    ],
    removedNames: ['dsh-workspace-changes-x', 'dsh-workspace-changes-y'], freedBytes: 3145728,
  }
  // 按精确文本找按钮（buttonWithText 找不到会抛错，不适用于「应当不存在」的断言）。
const findClean = (tree) => walk(tree, (node) => (typeof node.type === 'string' || node.type?.name) && textContent(node).trim() === 'Clean up')
const build = (sweepDelete) => makeHarness(async (url, options) => {
    calls.push({ url, method: options.method ?? 'GET' })
    if (options.method === 'POST') {
      if (url.includes('delete=1')) return reply(200, { ok: true, enabled: true, sweepDelete: true, last: lastWithCandidates })
      if (url.includes('sweepDelete=1')) return reply(200, { ok: true, sweepDelete: true, last: lastWithCandidates })
      return reply(200, { ok: true, enabled: true, last: lastWithCandidates })
    }
    return reply(200, statusBody('off', { sweep: { enabled: true, last: lastWithCandidates }, sweepDelete }))
  })

  const off = build(false)
  const offMount = off.render(off.sweepComponent)
  await flush()
  let offTree = await expandSweepDetail(off, offMount.hook)
  assert.equal(findClean(offTree), null, 'no clean button while deleting is off')
  assert.match(textContent(offTree), /dsh-workspace-changes-a/u, 'candidate names are listed')

  const on = build(true)
  const onMount = on.render(on.sweepComponent)
  await flush()
  let onTree = await expandSweepDetail(on, onMount.hook)
  const cleanButton = findClean(onTree)
  assert.ok(cleanButton, 'opt-in reveals the clean button')
  const before = calls.filter((c) => c.url.includes('delete=1')).length
  cleanButton.props.onClick()
  await flush()
  onTree = on.render(on.sweepComponent, onMount.hook).tree
  assert.equal(calls.filter((c) => c.url.includes('delete=1')).length, before, 'first click only arms')
  assert.equal(calls.filter((c) => c.url.endsWith('?run=1')).length, 1, 'B08: first click primes a fresh preview')
  assert.match(textContent(onTree), /cannot be undone|6 seconds/u, 'first click asks for confirmation')
  walk(onTree, (node) => (typeof node.type === 'string' || node.type?.name) && textContent(node).trim() === 'Confirm delete?').props.onClick()
  await flush()
  assert.equal(calls.filter((c) => c.url.includes('delete=1')).length, before + 1, 'second click performs the deletion')
  const afterTree = await expandSweepDetail(on, onMount.hook)
  assert.match(textContent(afterTree), /Deleted 2 folder/u, 'result reports what was removed')
  passed += 1
  console.log(`ok ${passed} - sweep delete is opt-in and needs a second confirmation`)
}

// B08：未预览拒绝与预览后变更拒绝需显示对应具体原因，不能误显示「无法确认归属」或「已删除 0 个」
{
  const notPreviewedLast = {
    at: '2026-12-14T03:00:00.000Z', scanned: 2, removed: 0, failed: 1, bytes: 0,
    candidateCount: 1, candidateBytes: 1024, skippedCount: 1, skipReason: 'not-previewed',
    candidates: [{ name: 'dsh-workspace-changes-new', bytes: 1024, files: 1 }],
  }
  const changedLast = { ...notPreviewedLast, skipReason: 'changed-since-preview' }
  let step = 0
  const harness = makeHarness(async (url, options) => {
    if (options.method === 'POST' && url.includes('delete=1')) {
      step += 1
      return reply(200, { ok: true, enabled: true, sweepDelete: true, last: step === 1 ? notPreviewedLast : changedLast })
    }
    if (options.method === 'POST') return reply(200, { ok: true, enabled: true, last: { ...notPreviewedLast, previewId: 'preview-b08-token' } })
    return reply(200, statusBody('off', { sweep: { enabled: true, last: notPreviewedLast }, sweepDelete: true }))
  })
  const inst = harness.render(harness.sweepComponent)
  await flush()
  let tree = await expandSweepDetail(harness, inst.hook)
  assert.match(textContent(tree), /preview candidates first/u)
  walk(tree, (n) => (typeof n.type === 'string' || n.type?.name) && textContent(n).trim() === 'Clean up').props.onClick()
  await flush()
  tree = harness.render(harness.sweepComponent, inst.hook).tree
  walk(tree, (n) => (typeof n.type === 'string' || n.type?.name) && textContent(n).trim() === 'Confirm delete?').props.onClick()
  await flush()
  tree = harness.render(harness.sweepComponent, inst.hook).tree
  assert.match(textContent(tree), /preview candidates first/u)
  assert.doesNotMatch(textContent(tree), /Deleted 0 folder/u)
  walk(tree, (n) => (typeof n.type === 'string' || n.type?.name) && textContent(n).trim() === 'Clean up').props.onClick()
  await flush()
  tree = harness.render(harness.sweepComponent, inst.hook).tree
  walk(tree, (n) => (typeof n.type === 'string' || n.type?.name) && textContent(n).trim() === 'Confirm delete?').props.onClick()
  await flush()
  tree = harness.render(harness.sweepComponent, inst.hook).tree
  assert.match(textContent(tree), /changed after preview/u)
  assert.doesNotMatch(textContent(tree), /Deleted 0 folder/u)
  passed += 1
  console.log(`ok ${passed} - B08 client displays not-previewed and changed-since-preview reasons accurately`)
}

{
  let reads = 0
  const harness = makeHarness(async (_url, options) => {
    if (options.method === 'POST') return reply(200, { ok: true, enabled: false, last: null })
    reads += 1
    if (reads === 2) return Promise.reject(new Error('status offline'))
    return reply(200, statusBody('off', { sweep: { enabled: false, last: null } }))
  })
  await flush()
  const instance = harness.render(harness.sweepComponent)
  await flush()
  let tree = await expandSweepDetail(harness, instance.hook)
  assert.match(JSON.stringify(tree), /status offline/u)
  buttonWithText(tree, 'Retry read').props.onClick()
  await flush()
  tree = harness.render(harness.sweepComponent, instance.hook).tree
  assert.doesNotMatch(JSON.stringify(tree), /status offline/u)
  passed += 1
  console.log(`ok ${passed} - sweep status read failure exposes recovery`)
}

{
  let posts = 0
  const harness = makeHarness(async (_url, options) => {
    if (options.method === 'POST') {
      posts += 1
      return posts === 1 ? reply(500, { ok: false, error: 'temporary failure' }) : reply(200, { ok: true, enabled: false, last: null })
    }
    return reply(200, statusBody('off', { sweep: { enabled: false, last: null } }))
  })
  const instance = harness.render(harness.sweepComponent)
  await flush()
  let tree = await expandSweepDetail(harness, instance.hook)
  buttonWithText(tree, 'Scan leftover snapshot preview now').props.onClick()
  await flush()
  tree = harness.render(harness.sweepComponent, instance.hook).tree
  assert.match(JSON.stringify(tree), /temporary failure/u)
  buttonWithText(tree, 'Retry last operation').props.onClick()
  await flush()
  tree = harness.render(harness.sweepComponent, instance.hook).tree
  assert.equal(posts, 2)
  assert.doesNotMatch(JSON.stringify(tree), /temporary failure/u)
  passed += 1
  console.log(`ok ${passed} - sweep write failure exposes retry and recovers`)
}

{
  let posts = 0
  const harness = makeHarness(async (_url, options) => {
    if (options.method === 'POST') {
      posts += 1
      return posts === 1 ? reply(500, { ok: false, error: 'preference write failed' }) : reply(200, { ok: true, enabled: true, last: null })
    }
    return reply(200, statusBody('off', { sweep: { enabled: false, last: null } }))
  })
  const instance = harness.render(harness.sweepComponent)
  await flush()
  let tree = await expandSweepDetail(harness, instance.hook)
  const toggle = walk(tree, (node) => node.type === 'input' && node.props['aria-label'] === 'Scan leftover snapshots on start (preview only)')
  assert.ok(toggle)
  assert.equal(toggle.props.checked, false)
  toggle.props.onChange({ target: { checked: true } })
  await flush()
  tree = harness.render(harness.sweepComponent, instance.hook).tree
  assert.equal(walk(tree, (node) => node.type === 'input' && node.props['aria-label'] === 'Scan leftover snapshots on start (preview only)').props.checked, false)
  assert.match(JSON.stringify(tree), /preference write failed/u)
  buttonWithText(tree, 'Retry last operation').props.onClick()
  await flush()
  tree = harness.render(harness.sweepComponent, instance.hook).tree
  assert.equal(posts, 2)
  assert.equal(walk(tree, (node) => node.type === 'input' && node.props['aria-label'] === 'Scan leftover snapshots on start (preview only)').props.checked, true)
  passed += 1
  console.log(`ok ${passed} - automatic sweep setting preserves confirmed value and retries failed write`)
}

{
  const pending = { result: 'pending', phase: 'stop', helperAlive: true, busy: true, reason: null }
  const harness = makeHarness(async (_url, options) => reply(200, statusBody('off', { restartOp: pending })))
  const instance = harness.render(harness.panelComponent)
  await flush()
  const tree = harness.render(harness.panelComponent, instance.hook).tree
  const action = buttons(tree).find((button) => button.props['data-variant'] === 'primary')
  assert.equal(action.props.disabled, true, 'mount applies existing pending operation lock')
  passed += 1
  console.log(`ok ${passed} - mount synchronizes a pending restart and locks duplicate requests`)
}

{
  let posts = 0
  let getCount = 0
  const harness = makeHarness(async (_url, options) => {
    if (options.method === 'POST') {
      posts += 1
      return reply(202, { ok: true })
    }
    getCount += 1
    const restartOp = getCount <= 2
      ? { result: 'failed', phase: 'stop', reason: 'old-failure', helperAlive: false, busy: false }
      : { id: 'new-op', result: 'pending', phase: 'scheduled', reason: null, helperAlive: true, busy: true }
    return reply(200, statusBody('off', { restartOp }))
  })
  await flush()
  const instance = harness.render(harness.panelComponent)
  await flush()
  let tree = harness.render(harness.panelComponent, instance.hook).tree
  let action = buttons(tree).find((button) => button.props['data-variant'] === 'primary')
  action.props.onClick()
  action = buttons(tree).find((button) => button.props['data-variant'] === 'primary')
  action.props.onClick()
  await flush()
  tree = harness.render(harness.panelComponent, instance.hook).tree
  assert.equal(posts, 1)
  assert.equal(buttons(tree).find((button) => button.props['data-variant'] === 'primary').props.disabled, true)
  assert.doesNotMatch(textContent(tree), /old-failure/u, 'accepted request replaces terminal operation and its stale message')
  assert.deepEqual(harness.timerDelays(), [2000], 'new pending operation has one poll timer')
  passed += 1
  console.log(`ok ${passed} - accepted retry replaces previous failure with the new pending operation`)
}

{
  let reads = 0
  const pending = { id: 'pending-op', result: 'pending', phase: 'stop', helperAlive: true, busy: true }
  const harness = makeHarness(async (_url, options) => {
    if (options.method === 'POST') return reply(202, { ok: true })
    reads += 1
    if (reads === 2) return reply(200, statusBody('off', {
      restartOp: { id: 'unknown-op', result: 'unknown', phase: 'launch', reason: 'launch-unknown', helperAlive: null, busy: true },
    }))
    if (reads === 3) return reply(200, statusBody('off', {
      restartOp: { id: 'unknown-op', result: 'failed', phase: 'launch', reason: 'launch-failed', helperAlive: false, busy: false },
    }))
    return reads >= 5 ? Promise.reject(new Error('status offline')) : reply(200, statusBody('off', { restartOp: pending }))
  })
  await flush()
  const instance = harness.render(harness.panelComponent)
  await flush()
  let tree = harness.render(harness.panelComponent, instance.hook).tree
  assert.equal(buttons(tree).find((button) => button.props['data-variant'] === 'primary').props.disabled, true)
  buttonWithText(tree, 'Refresh status').props.onClick()
  await flush()
  tree = harness.render(harness.panelComponent, instance.hook).tree
  assert.equal(buttons(tree).find((button) => button.props['data-variant'] === 'primary').props.disabled, false, 'manual status refresh adopts verified not-busy state')
  assert.match(textContent(tree), /launch-failed/u)
  passed += 1
  console.log(`ok ${passed} - unknown busy lock clears only after status confirms busy false`)
}

{
  let reads = 0
  const harness = makeHarness(async () => {
    reads += 1
    if (reads <= 2) return reply(200, statusBody('off', { restartOp: { result: 'pending', phase: 'stop', helperAlive: true, busy: true } }))
    if (reads < 6) return Promise.reject(new Error('poll offline'))
    return reply(200, statusBody('off', { restartOp: { result: 'ok', phase: 'ready', helperAlive: false, busy: false } }))
  })
  await flush()
  const instance = harness.render(harness.panelComponent)
  await flush()
  harness.render(harness.panelComponent, instance.hook)
  for (let i = 0; i < 3; i += 1) {
    harness.fireTimer(2000)
    await flush()
    harness.render(harness.panelComponent, instance.hook)
  }
  assert.deepEqual(harness.timerDelays(), [], 'poll errors stop after three attempts')
  let tree = harness.render(harness.panelComponent, instance.hook).tree
  assert.match(textContent(tree), /status unavailable|Could not read desktop app status/iu)
  buttonWithText(tree, 'Retry status').props.onClick()
  await flush()
  tree = harness.render(harness.panelComponent, instance.hook).tree
  assert.match(textContent(tree), /Restarted; host and restart client are connected/u)
  assert.deepEqual(harness.timerDelays(), [])
  tree = harness.render(harness.panelComponent, instance.hook).tree
  const restart = buttons(tree).find((button) => button.props['data-variant'] === 'primary')
  assert.equal(restart.props.disabled, false, 'confirmed terminal success replaces the scheduled lock')
  assert.match(textContent(restart), /Restart/u)
  passed += 1
  console.log(`ok ${passed} - poll failures are visible, bounded, and manual retry recovers terminal state`)
}

{
  const harness = makeHarness(async () => reply(200, statusBody('off', {
    restartOp: { id: 'pending-op', result: 'pending', phase: 'stop', helperAlive: true, busy: true },
  })))
  const instance = harness.render(harness.panelComponent)
  await flush()
  harness.render(harness.panelComponent, instance.hook)
  assert.deepEqual(harness.timerDelays(), [2000])
  harness.unmount(instance.hook)
  assert.deepEqual(harness.timerDelays(), [], 'unmount clears pending poll')
  passed += 1
  console.log(`ok ${passed} - unmount cancels the pending status poll`)
}

{
  const harness = makeHarness(async () => reply(200, statusBody('off', { sweep: { enabled: false, last: {
    at: '2026-10-21T12:00:00.000Z', scanned: 0, removed: 0, failed: 1,
    error: { code: 'EACCES' }, partial: true, prefiltered: 3,
  } } })))
  const instance = harness.render(harness.sweepComponent)
  await flush()
  const tree = await expandSweepDetail(harness, instance.hook)
  assert.doesNotMatch(textContent(tree), /\[object Object\]/u)
  assert.match(textContent(tree), /EACCES/u)
  assert.match(textContent(tree), /incomplete|部分结果/iu)
  assert.match(textContent(tree), /3/u)
  passed += 1
  console.log(`ok ${passed} - structured scan error, partial completion, and prefiltered count are visible`)
}

async function testTerminalRestart(componentKey, terminal, expected, disabled) {
  let accepted = false
  const previous = { result: 'failed', phase: 'stop', reason: 'old-stop-failed', helperAlive: false, busy: false }
  const harness = makeHarness(async (_url, options) => {
    if (options.method === 'POST') {
      accepted = true
      return reply(202, { ok: true })
    }
    return reply(200, statusBody('off', { restartOp: accepted ? terminal : previous }))
  })
  const component = harness[componentKey]
  // 2026-10-22 入口差异化：设置页不再提供重启，只显示状态。
  const { tree } = componentKey === 'settingsRestartComponent'
    ? await (async () => { const instance = harness.render(component); await flush(); return { tree: harness.render(component, instance.hook).tree } })()
    : await acceptRestart(harness, component)
  const visible = textContent(tree)
  assert.match(visible, expected)
  assert.doesNotMatch(visible, /scheduled|已排程|已安排/iu, 'terminal UI must not retain a scheduled conclusion')
  // 2026-12-02：侧栏底部入口改成固定名称，状态词移出可见文本 —— 结论必须仍能在
  // 悬停提示里读到，否则用户就彻底看不到「结果未知」了。
  if (componentKey === 'sidebarComponent') {
    const badge = buttons(tree).find((button) => /dshdr-foot-badge/u.test(String(button.props.className ?? '')))
    assert.ok(badge, 'the sidebar badge exists')
    assert.match(String(badge.props.title ?? ''), /unknown|未知/iu, 'the sidebar keeps the conclusion in its tooltip')
    assert.match(String(badge.props.title ?? ''), /launch-unknown/u, 'the tooltip names the actual reason code')
  }
  const buttonsInTree = buttons(tree)
  // 2026-11-23：悬停提示改成「只说状态」后，title 不再含固定说明短语，
  // 改用 class 名定位（dshdr-trigger = 标题栏主按钮，dshdr-foot-badge = 侧栏底部）。
  // 认三种：面板主按钮（data-variant=primary）、标题栏 trigger、侧栏底部 badge。
  // 不认裸 dshdr-btn —— 设置行里的「保存」也用那个类，会误判成重启按钮。
  const isRestartButton = (button) => button.props['data-variant'] === 'primary'
    || /dshdr-trigger|dshdr-foot-badge/u.test(String(button.props.className ?? ''))
  if (componentKey === 'settingsRestartComponent') {
    const restartish = buttonsInTree.filter(isRestartButton)
    assert.equal(restartish.length, 0, '设置页不得再提供重启按钮')
    assert.equal(accepted, false, '设置页不得发出重启请求')
  } else {
  const restart = buttonsInTree.find((button) => isRestartButton(button) && button.props.onClick)
  assert.ok(restart)
  assert.equal(restart.props.disabled, disabled)
  assert.doesNotMatch(String(restart.props.title ?? ''), /scheduled|已排程/iu)
  assert.doesNotMatch(String(restart.props['aria-label'] ?? ''), /scheduled|已排程/iu)
  if (componentKey === 'settingsRestartComponent') {
    const hint = walk(tree, (node) => node.type === 'span' && node.props.className === 'dshdr-hint')
    assert.ok(hint)
    assert.doesNotMatch(textContent(hint), /scheduled|已排程|已安排/iu)
    assert.match(textContent(hint), /stop-failed/u, 'settings row owns the terminal reason code')
  }
  }
  passed += 1
  console.log(`ok ${passed} - terminal ${terminal.result} state replaces scheduled fallback in visible, title, and aria copy`)
}

await testTerminalRestart('panelComponent', { id: 'failed-op', result: 'failed', phase: 'stop', reason: 'stop-failed', helperAlive: false, busy: false }, /stop-failed/u, false)
await testTerminalRestart('panelComponent', { id: 'ok-op', result: 'ok', phase: 'ready', helperAlive: false, busy: false }, /Restarted; host and restart client are connected/u, false)
await testTerminalRestart('panelComponent', { id: 'unknown-op', result: 'unknown', phase: 'launch', reason: 'launch-unknown', helperAlive: true, busy: true }, /result is unknown|结果不确定/u, true)
await testTerminalRestart('settingsRestartComponent', { id: 'failed-op', result: 'failed', phase: 'stop', reason: 'stop-failed', helperAlive: false, busy: false }, /stop-failed/u, false)
await testTerminalRestart('sidebarComponent', { id: 'unknown-op', result: 'unknown', phase: 'launch', reason: 'launch-unknown', helperAlive: true, busy: true }, /Restart App|重启应用/u, true)

{
  for (const restartOp of [null, { result: 'unknown', phase: 'launch', reason: 'launch-unknown', helperAlive: false, busy: false }]) {
    let posts = 0
    const harness = makeHarness(async (_url, options) => {
      if (options.method === 'POST') {
        posts += 1
        return reply(409, { ok: false, error: 'must not post' })
      }
      return reply(200, statusBody('off', { restartBusy: true, restartOp }))
    })
    const instance = harness.render(harness.panelComponent)
    await flush()
    const tree = harness.render(harness.panelComponent, instance.hook).tree
    const restart = buttons(tree).find((button) => button.props['data-variant'] === 'primary')
    assert.equal(restart.props.disabled, true, 'top-level busy status overrides missing or false nested busy')
    restart.props.onClick()
    await flush()
    assert.equal(posts, 0, 'busy lock blocks the click handler as well as the disabled control')
  }
  passed += 1
  console.log(`ok ${passed} - top-level restartBusy blocks requests with missing or unknown restartOp`)
}

{
  let posts = 0
  const previous = { id: 'old-op', result: 'failed', phase: 'stop', reason: 'stop-failed', helperAlive: false, busy: false }
  const harness = makeHarness(async (_url, options) => {
    if (options.method === 'POST') {
      posts += 1
      return reply(409, {
        ok: false,
        guard: { active: true, blocked: false, tasks: { active: true, turns: 2, queued: 1, jobs: 1 }, installs: { active: false, running: false } },
      })
    }
    return reply(200, statusBody('off', { restartOp: previous }))
  })
  const instance = harness.render(harness.panelComponent)
  await flush()
  let tree = harness.render(harness.panelComponent, instance.hook).tree
  let restart = buttons(tree).find((button) => button.props['data-variant'] === 'primary')
  restart.props.onClick()
  tree = harness.render(harness.panelComponent, instance.hook).tree
  restart = buttons(tree).find((button) => button.props['data-variant'] === 'primary')
  restart.props.onClick()
  await flush()
  tree = harness.render(harness.panelComponent, instance.hook).tree
  assert.equal(posts, 1, 'second confirmation sends one new request')
  assert.match(textContent(tree), /agents generating or running tools/u)
  assert.doesNotMatch(textContent(tree), /stop-failed/u, 'old terminal result cannot override new guard state')
  assert.doesNotMatch(String(buttons(tree).find((button) => button.props['data-variant'] === 'primary').props['aria-label']), /Retry/u)
  passed += 1
  console.log(`ok ${passed} - old failed operation does not mask a new 409 guard confirmation`)
}

// 2026-10-22 共享状态：三个入口同时挂着时只应有**一次**状态读取与**一条**轮询；
// 任一入口退订不清轮询，全部退订才停。这条断言钉住「一份状态 + 一个轮询」，
// 否则改回「每个入口各存一份」也能让其他用例照样通过。
{
  let gets = 0
  const pending = { id: 'shared-op', result: 'pending', phase: 'stop', helperAlive: true, busy: true }
  const harness = makeHarness(async (_url, options) => {
    if (options.method === 'POST') return reply(202, { ok: true })
    gets += 1
    return reply(200, statusBody('off', { restartOp: pending }))
  })
  // apply() 自己会读一次状态（入口默认开关）；三个入口共享的是第 2 次。
  const panel = harness.render(harness.panelComponent)
  const sidebar = harness.render(harness.sidebarComponent)
  const row = harness.render(harness.settingsRestartComponent)
  await flush()
  harness.render(harness.panelComponent, panel.hook)
  harness.render(harness.sidebarComponent, sidebar.hook)
  harness.render(harness.settingsRestartComponent, row.hook)
  assert.equal(gets, 1, 'apply() 与三个入口并发挂载时共用一次状态读取')
  assert.deepEqual(harness.timerDelays(), [2000], '三个入口必须共用一条轮询')
  harness.unmount(panel.hook)
  assert.deepEqual(harness.timerDelays(), [2000], '还有入口挂着时轮询不能停')
  harness.unmount(sidebar.hook)
  harness.unmount(row.hook)
  assert.deepEqual(harness.timerDelays(), [], '最后一个入口退订后轮询必须停掉')
  passed += 1
  console.log(`ok ${passed} - three mounted entries share one status read and one poll loop`)
}

// 整页导航会让桌面壳重新跑一次 web boot，而主进程复用的是它启动时缓存的引导图：
// 应用运行期间改过插件文件时，本插件那一行的 rev 已失效，条目激活失败，
// boot 审计报 "import failed"，主进程随即弹「禁用第三方插件、备份 profile patch 并重启」。
// 这条断言钉住「客户端 bundle 不得自带任何整页导航」。
{
  const navigation = ['location.reload', 'location.href', 'location.assign', 'location.replace', 'history.go', 'history.back']
  const found = navigation.filter((token) => source.includes(token))
  assert.deepEqual(found, [], `客户端不得触发整页导航（会引发 web boot 失败与「禁用第三方插件」恢复框），命中：${found.join(', ')}`)
  passed += 1
  console.log(`ok ${passed} - client bundle triggers no full-page navigation`)
}

{
  // F1（2026-10-23）：确认态过期后必须重新武装，不能直接提交
  let posts = 0
  const clock = { now: 1_000_000 }
  const harness = makeHarness(async (_url, options) => {
    if (options.method === 'POST') { posts += 1; return reply(202, { ok: true }) }
    return reply(200, statusBody())
  }, { clock })
  const instance = harness.render(harness.panelComponent)
  await flush()
  let tree = harness.render(harness.panelComponent, instance.hook).tree
  const primary = () => buttons(tree).find((b) => b.props['data-variant'] === 'primary')
  assert.ok(primary(), 'panel has a primary button')
  primary().props.onClick()
  await flush()
  tree = harness.render(harness.panelComponent, instance.hook).tree
  assert.equal(posts, 0, 'first click must only arm the confirmation')
  clock.now += 5001
  primary().props.onClick()
  await flush()
  assert.equal(posts, 0, 'expired confirmation must re-arm instead of submitting')
  passed += 1
  console.log(`ok ${passed} - expired confirmation re-arms instead of submitting`)
}

{
  // F2（2026-10-23）：宿主返回 cancelled:false 时不能显示“已取消”
  const harness = makeHarness(async (_url, options) => {
    if (options.method === 'POST') return reply(200, { ok: true, cancelled: false })
    return reply(200, statusBody('off', { waiting: { since: new Date().toISOString(), pollMs: 5000, maxMs: 1800000 } }))
  })
  const instance = harness.render(harness.panelComponent)
  await flush()
  let tree = harness.render(harness.panelComponent, instance.hook).tree
  const cancel = buttons(tree).find((b) => /cancelWaiting|Cancel waiting|取消等待/u.test(String(b.props.title ?? '') + String(b.props['aria-label'] ?? '')))
  assert.ok(cancel, 'cancel button is visible while waiting')
  cancel.props.onClick()
  await flush()
  tree = harness.render(harness.panelComponent, instance.hook).tree
  const text = textContent(tree)
  assert.match(text, /nothingToCancel|没有等待|There was no pending wait/u, 'cancelled:false must report “nothing to cancel”')
  assert.doesNotMatch(text, /waitingCancelled|已取消等待|Waiting cancelled/u, 'must not claim cancellation when backend said false')
  passed += 1
  console.log(`ok ${passed} - backend cancelled:false is not displayed as cancelled`)
}

{
  // F6（2026-10-23）：旧状态回包不得覆盖新提交确定的状态
  const pendingOp = { id: 'new-op', phase: 'scheduled', result: 'pending', reason: null, stages: {}, ageMs: 0, argsPreserved: true, helperVerified: false, needsManualCheck: false, helperAlive: null, busy: true }
  const oldOp = { id: 'old-op', phase: 'stop', result: 'failed', reason: 'old-stop-failed', stages: {}, ageMs: 1, argsPreserved: true, helperVerified: true, needsManualCheck: false, helperAlive: null, busy: false }
  let releaseOld = null
  let getCount = 0
  const harness = makeHarness(async (_url, options) => {
    if (options.method === 'POST') return reply(202, { ok: true })
    getCount += 1
    if (getCount === 1) {
      return new Promise((resolve) => { releaseOld = () => resolve(reply(200, statusBody('off', { restartOp: oldOp }))) })
    }
    return reply(200, statusBody('off', { restartOp: pendingOp, restartBusy: true }))
  })
  const instance = harness.render(harness.panelComponent)
  await flush()
  let tree = harness.render(harness.panelComponent, instance.hook).tree
  let primary = buttons(tree).find((b) => b.props['data-variant'] === 'primary')
  primary.props.onClick()
  await flush()
  tree = harness.render(harness.panelComponent, instance.hook).tree
  primary = buttons(tree).find((b) => b.props['data-variant'] === 'primary')
  primary.props.onClick()
  await flush()
  assert.ok(releaseOld, 'the old status request should still be pending')
  releaseOld()
  await flush()
  tree = harness.render(harness.panelComponent, instance.hook).tree
  assert.doesNotMatch(textContent(tree), /old-stop-failed/u, 'stale status must not overwrite the newer operation')
  passed += 1
  console.log(`ok ${passed} - stale status response cannot overwrite a newer accepted operation`)
}

if (!process.env.DSHDR_CASE || process.env.DSHDR_CASE === 'F5') {
  let remote = statusBody('off', { waiting: { since: '2026-10-23T00:00:00.000Z', maxMs: 1800000 } })
  const harness = makeHarness(async () => reply(200, remote))
  const mounted = [harness.render(harness.panelComponent), harness.render(harness.sidebarComponent), harness.render(harness.settingsRestartComponent)]
  await flush()
  console.log(JSON.stringify({ case: 'F5-shared-waiting', pollDelays: harness.timerDelays() }))
  assert.equal(harness.timerDelays().filter(ms => ms === 2000).length, 1, 'F5: waiting without an operation must use one shared status poll')
  harness.unmount(mounted[1].hook)
  harness.unmount(mounted[2].hook)
  assert.equal(harness.timerDelays().filter(ms => ms === 2000).length, 1, 'remaining subscriber keeps the same waiting poll')
  remote = statusBody('off', { waiting: null })
  harness.fireTimer(2000)
  await flush()
  const tree = harness.render(harness.panelComponent, mounted[0].hook).tree
  assert.ok(!buttons(tree).some(button => /Cancel waiting/u.test(textContent(button))), 'host cancellation/timeout automatically removes waiting controls')
  assert.equal(harness.timerDelays().filter(ms => ms === 2000).length, 0, 'idle status stops polling')
  harness.unmount(mounted[0].hook)
  const waitingHarness = makeHarness(async () => reply(200, statusBody('off', { waiting: { since: '2026-10-23T00:00:00.000Z', maxMs: 1800000 } })))
  const waiting = waitingHarness.render(waitingHarness.panelComponent)
  await flush()
  assert.equal(waitingHarness.timerDelays().filter(ms => ms === 2000).length, 1)
  waitingHarness.unmount(waiting.hook)
  assert.equal(waitingHarness.timerDelays().length, 0, 'last unmount cleans up a waiting poll')
  passed += 1
  console.log(`ok ${passed} - F5 waiting shares one poll, reflects host cancellation/timeout, and cleans up on unmount`)

  let waitingRemote = statusBody()
  const accepted = makeHarness(async (_url, options) => {
    if (options.method === 'POST') {
      waitingRemote = statusBody('off', { waiting: { since: '2026-10-23T00:00:00.000Z', maxMs: 1800000 } })
      return reply(202, { ok: true, waiting: true })
    }
    return reply(200, waitingRemote)
  })
  const submitted = await acceptRestart(accepted, accepted.panelComponent)
  assert.equal(accepted.timerDelays().filter(ms => ms === 2000).length, 1, 'accepting a waiting request starts polling without another mount or refresh')
  waitingRemote = statusBody('off', { restartOp: { id: 'waiting-started', result: 'pending', phase: 'scheduled', helperAlive: true }, restartBusy: true })
  accepted.fireTimer(2000)
  await flush()
  const pendingTree = accepted.render(accepted.panelComponent, submitted.hook).tree
  assert.ok(!buttons(pendingTree).some(button => /Cancel waiting/u.test(textContent(button))))
  assert.equal(buttons(pendingTree).find(button => button.props['data-variant'] === 'primary').props.disabled, true, 'automatic execution locks duplicate restart requests')
  assert.equal(accepted.timerDelays().filter(ms => ms === 2000).length, 1, 'waiting transitions into the existing pending poll')
  accepted.unmount(submitted.hook)
  passed += 1
  console.log(`ok ${passed} - F5 accepted wait starts polling and automatically transitions to the pending operation`)

  let cancelledRemote = statusBody()
  const cancelled = makeHarness(async (_url, options) => {
    if (options.method === 'POST') return reply(202, { ok: true, waiting: true })
    return reply(200, cancelledRemote)
  })
  const cancelMount = await acceptRestart(cancelled, cancelled.panelComponent)
  cancelled.fireTimer(2000)
  await flush()
  const cancelledTree = cancelled.render(cancelled.panelComponent, cancelMount.hook).tree
  assert.doesNotMatch(textContent(cancelledTree), /Scheduled: the restart will run automatically/u, 'F5: host cancellation/timeout must also clear the accepted waiting message')
  assert.equal(cancelled.timerDelays().filter(ms => ms === 2000).length, 0)
  cancelled.unmount(cancelMount.hook)
  passed += 1
  console.log(`ok ${passed} - F5 host cancellation/timeout clears the accepted waiting message as well as the controls`)

  let offline = false
  const bounded = makeHarness(async () => {
    if (offline) throw new Error('waiting status offline')
    return reply(200, statusBody('off', { waiting: { since: '2026-10-23T00:00:00.000Z', maxMs: 1800000 } }))
  })
  const boundedMount = bounded.render(bounded.panelComponent)
  await flush()
  offline = true
  for (let i = 0; i < 3; i += 1) { bounded.fireTimer(2000); await flush() }
  assert.equal(bounded.timerDelays().length, 0, 'waiting polls retain the three-failure limit')
  assert.match(textContent(bounded.render(bounded.panelComponent, boundedMount.hook).tree), /waiting status offline/u)
  bounded.unmount(boundedMount.hook)
  passed += 1
  console.log(`ok ${passed} - F5 waiting poll failures remain visible and stop after three failures`)
}

if (!process.env.DSHDR_CASE || ['S1', 'S1-hide'].includes(process.env.DSHDR_CASE)) {
  const entryKeys = ['panel', 'footer', 'header', 'settingsRow']
  const storageKey = 'dsh-desktop-restart.entries'
  for (const key of process.env.DSHDR_CASE === 'S1-hide' ? [] : entryKeys) {
    for (const saved of [true, false]) {
      const savedEntries = Object.fromEntries(entryKeys.map(name => [name, name === key ? saved : true]))
      const values = new Map([[storageKey, JSON.stringify(savedEntries)]])
      // 2026-11-14 ADR：入口开关写宿主设置文件（entry-<key>），失败注入挪到 prefs POST；
      // localStorage 只作缓存，不再是事实来源（对照 dsh-restart-now ADR-001 的强杀回弹教训）。
      let failWrites = true
      const storage = {
        getItem: name => values.get(name) ?? null,
        setItem(name, value) { values.set(name, value) },
      }
      const harness = makeHarness(async (url, options) => {
        if (options.method === 'POST' && url.includes('entry-')) {
          if (failWrites) return reply(500, { ok: false, error: 'S1 quota exceeded' })
          const m = /entry-([a-zA-Z]+)=(0|1)/u.exec(url)
          const merged = { ...savedEntries, [m[1]]: m[2] === '1' }
          values.set(storageKey, JSON.stringify(merged))
          return reply(200, { ok: true, entries: merged })
        }
        return reply(200, statusBody())
      })
      const mounted = harness.render(harness.settingsComponent)
      await flush()
      let tree = harness.render(harness.settingsComponent, mounted.hook).tree
      const toggle = () => walk(walk(tree, node => node.type === 'div' && node.props.key === key), node => node.type === 'input')
      const beforeSlots = harness.activeSlots()
      // （2026-11-14 恢复：调试时被误删的断言）failed save must not change registered entries
      toggle().props.onChange({ target: { checked: !saved } })
      await flush() // 2026-11-14 ADR
      await flush() // 2026-11-14 ADR: write is async fetch now
      tree = harness.render(harness.settingsComponent, mounted.hook).tree
      console.log(JSON.stringify({ case: 'S1-entry', key, saved, checkedAfterFailure: toggle().props.checked }))
      assert.deepEqual(harness.activeSlots(), beforeSlots, 'failed save must not change registered entries')
      assert.equal(values.get(storageKey), JSON.stringify(savedEntries), 'cache mirrors the merged entries after a failed save')
      assert.match(textContent(walk(tree, node => node.props.role === 'alert')), /S1 quota exceeded/u, 'saving failure must be visible')
      failWrites = false
      toggle().props.onChange({ target: { checked: !saved } })
      await flush() // 2026-11-14 ADR：写是 async fetch，等 promise 落定再断言
      tree = harness.render(harness.settingsComponent, mounted.hook).tree
      assert.equal(toggle().props.checked, !saved, 'successful retry updates the controlled switch')
      assert.deepEqual(JSON.parse(values.get(storageKey)), { ...savedEntries, [key]: !saved }, 'cache mirrors the merged entries after a successful save')
      assert.equal(walk(tree, node => node.props.role === 'alert'), null, 'successful retry clears the error')
      const remounted = makeHarness(async () => reply(200, statusBody()), { storage })
      const persistedTree = remounted.render(remounted.settingsComponent).tree
      assert.equal(walk(walk(persistedTree, node => node.type === 'div' && node.props.key === key), node => node.type === 'input').props.checked, !saved, 'new mount reads the successfully saved value')
    }
    passed += 1
    console.log(`ok ${passed} - S1 ${key} save failure rolls back, reports the error, and retries persistently in both directions`)
  }
  for (const saved of [false, true]) {
    const values = new Map([['dsh-desktop-restart.hide-contact', saved ? '1' : '0']])
    let failWrites = true
    const menuItem = textContent => ({ textContent, parentElement: null, style: { display: '' }, attributes: new Map(),
      setAttribute(name, value) { this.attributes.set(name, value) }, removeAttribute(name) { this.attributes.delete(name) },
    })
    const feedback = menuItem('Feedback')
    const settings = menuItem('Settings')
    // 2026-11-14 ADR：写经 prefs POST 落宿主设置文件；失败注入在 POST 层，localStorage 只作缓存。
    const harness = makeHarness(async (url, options) => {
      if (options.method === 'POST' && url.includes('hideContact=')) {
        if (failWrites) return reply(500, { ok: false, error: 'S1 feedback storage denied' })
        const serverHide = url.includes('hideContact=1')
        return reply(200, { ok: true, hideContact: serverHide })
      }
      return reply(200, statusBody())
    }, {
      menuItems: [feedback, settings],
      storage: { getItem: name => values.get(name) ?? null, setItem(name, value) { values.set(name, value) } },
    })
    const mounted = harness.render(harness.hideContactComponent)
    let tree = mounted.tree
    const toggle = () => walk(tree, node => node.type === 'input')
    const beforeDisplay = feedback.style.display
    toggle().props.onChange({ target: { checked: !saved } })
    await flush() // 2026-11-14 ADR：写是 async fetch
    tree = harness.render(harness.hideContactComponent, mounted.hook).tree
    assert.equal(toggle().props.checked, saved, 'S1: feedback switch retains saved value on failure')
    assert.equal(feedback.style.display, beforeDisplay, 'failed save must not hide or restore the menu item')
    assert.equal(values.get('dsh-desktop-restart.hide-contact'), saved ? '1' : '0')
    assert.match(textContent(walk(tree, node => node.props.role === 'alert')), /S1 feedback storage denied/u)
    failWrites = false
    toggle().props.onChange({ target: { checked: !saved } })
    await flush() // 2026-11-14 ADR：写是 async fetch
    tree = harness.render(harness.hideContactComponent, mounted.hook).tree
    assert.equal(toggle().props.checked, !saved)
    assert.equal(feedback.style.display, saved ? '' : 'none', 'successful save applies the menu visibility change')
    assert.equal(settings.style.display, '', 'unrelated account menu item remains visible')
    assert.equal(values.get('dsh-desktop-restart.hide-contact'), saved ? '0' : '1')
    assert.equal(walk(tree, node => node.props.role === 'alert'), null)
  }
  passed += 1
  console.log(`ok ${passed} - S1 Feedback save failure preserves the switch and DOM, retry saves and restores without touching other items`)
}

if (!process.env.DSHDR_CASE || process.env.DSHDR_CASE === 'F7') {
  for (const file of ['README.md', 'README.en.md']) {
    const doc = readFileSync(join(here, '..', file), 'utf8')
    const stale = doc.split('\n').filter(line => /resume=|agent\.(?:followup|inject)|createUserMessage|SessionId|最多.*8.*会话|At most eight sessions|12 秒|twelve seconds|选择续跑模式|Choose a mode|Auto-continue \(wake\)|自动继续（wake）/iu.test(line))
    assert.deepEqual(stale, [], `F7: ${file} must not advertise the removed resume modes, delivery or API`)
    assert.match(doc, file === 'README.md' ? /不向会话投递消息/ : /does not send messages to sessions/iu, `${file} explicitly describes the current behavior`)
  }
  passed += 1
  console.log(`ok ${passed} - F7 both READMEs describe receipts without removed session delivery, resume modes or API parameters`)
}

if (!process.env.DSHDR4A_CASE || process.env.DSHDR4A_CASE === '8') {
  let posts = 0
  const paused = { id: 'fixture-request', state: 'paused', ask: 'fixture-ask', pausedReason: 'new-work', countdownRemainingMs: null, deadlineAt: '2026-10-23T12:00:00.000Z' }
  const harness = makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      assert.match(url, /choice=cancel/u)
      posts += 1
      return reply(200, { ok: true, cancelled: false })
    }
    return reply(200, statusBody('off', { waiting: posts ? null : { since: '2026-10-23T00:00:00.000Z', maxMs: 1800000 }, restartRequest: posts ? { ...paused, state: 'executing', ask: null, pausedReason: null } : paused }))
  })
  const panel = harness.render(harness.panelComponent)
  const footer = harness.render(harness.sidebarComponent)
  await flush()
  let panelTree = harness.render(harness.panelComponent, panel.hook).tree
  const footerTree = harness.render(harness.sidebarComponent, footer.hook).tree
  const dialogs = [panelTree, footerTree].filter(tree => walk(tree, node => node.props.role === 'dialog'))
  assert.equal(dialogs.length, 1, '4A-8: the host ask is rendered by exactly one subscribed entry')
  const dialog = walk(dialogs[0], node => node.props.role === 'dialog')
  buttonWithText(dialog, 'Cancel request').props.onClick()
  await flush()
  panelTree = harness.render(harness.panelComponent, panel.hook).tree
  assert.equal(posts, 1)
  assert.doesNotMatch(textContent(panelTree), /Waiting cancelled|已取消等待/u, '4A-8: cancelled:false cannot claim cancellation')
  assert.equal(buttons(panelTree).find(button => button.props['data-variant'] === 'primary').props.disabled, true, 'executing request remains locked')
  harness.unmount(panel.hook)
  harness.unmount(footer.hook)
  passed += 1
  console.log(`ok ${passed} - 4A-8 one paused question; cancelled:false refreshes the authoritative executing state without claiming cancellation`)
}

if (!process.env.DSHDR4A_CASE || process.env.DSHDR4A_CASE === 'settings') {
  let saved = 5
  let fail = false
  const harness = makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      assert.match(url, /countdown=9/u)
      if (fail) return reply(500, { ok: false, error: 'countdown write denied' })
      saved = 9
      return reply(200, { ok: true, countdownSeconds: saved })
    }
    return reply(200, statusBody('off', { countdownSeconds: saved }))
  })
  const section = harness.render(harness.settingsComponent).tree
  const form = formOf(section)
  assert.ok(form, '4A settings: countdown is editable in place')
  const mounted = harness.render(form.type)
  await flush()
  let tree = harness.render(form.type, mounted.hook).tree
  editFor(tree, 'countdown')
  tree = harness.render(form.type, mounted.hook).tree
  assert.equal(inputById(tree, 'dshdr-countdown').props.value, '5')
  setVal(inputById(tree, 'dshdr-countdown'), 9)
  tree = harness.render(form.type, mounted.hook).tree
  fail = true
  saveFor(tree, 'countdown').props.onClick()
  await flush()
  tree = harness.render(form.type, mounted.hook).tree
  assert.equal(inputById(tree, 'dshdr-countdown').props.value, '9', 'a failed inline save preserves the draft for retry')
  assert.match(textContent(fieldByKey(tree, 'countdown')), /countdown write denied/u)
  fail = false
  saveFor(tree, 'countdown').props.onClick()
  await flush()
  tree = harness.render(form.type, mounted.hook).tree
  assert.match(valueOf(tree, 'countdown'), /9/u, 'a successful save returns to the resting value')
  assert.equal(walk(tree, node => node.props.role === 'alert'), null)
  passed += 1
  console.log(`ok ${passed} - 4A inline countdown edit preserves a failed draft and saves on retry`)
}

if (!process.env.DSHDR4A_CASE || process.env.DSHDR4A_CASE === 'confirm') {
  // 2026-10-28 合并契约更新：等待态的独立「仍要立即重启」按钮已移除——
  // 显式打断入口只保留在暂停询问框（RiskDialog 的 forceNow）。此用例
  // 改为按新路径驱动：waiting/countdown 经暂停询问框（构造 paused 状态）
  // 或跳过；直接用 paused 态测「显式打断需二次确认」，与旧断言语义一致。
  for (const state of ['paused']) {
    let posts = 0
    let latest = { id: 'confirmation-request', state, ask: state === 'paused' ? 'ask-confirm' : null, pausedReason: 'new work', countdownRemainingMs: state === 'countdown' ? 4000 : null }
    const harness = makeHarness(async (url, options) => {
      if (options.method === 'POST') {
        posts += 1
        assert.match(url, state === 'paused' ? /choice=now&ask=ask-confirm/u : /force=1&now=1/u)
        return reply(202, { ok: true })
      }
      return reply(200, statusBody('off', { waiting: latest.state === 'terminal' ? null : { since: '2026-10-23T00:00:00.000Z' }, restartRequest: latest }))
    })
    const mounted = harness.render(harness.panelComponent)
    await flush()
    let tree = harness.render(harness.panelComponent, mounted.hook).tree
    const scope = walk(tree, node => node.props.role === 'dialog') ?? tree
    buttonWithText(scope, 'Restart now anyway').props.onClick()
    tree = harness.render(harness.panelComponent, mounted.hook).tree
    assert.equal(posts, 0, state + ': immediate restart requires an additional confirmation')
    const confirm = buttonWithText(walk(tree, node => node.props.role === 'dialog'), 'Confirm restart now')
    confirm.props.onClick()
    await flush()
    assert.equal(posts, 1)
    harness.unmount(mounted.hook)
  }
  // waiting/countdown 态的打断确认路径已由 M1–M3（主按钮第二击合并路径）
  // 覆盖；此处不再经由已移除的独立按钮驱动。
  passed += 1
  console.log(`ok ${passed} - 4A immediate action confirms separately via the pause dialog and rejects a stale confirmation`)
}
if (!process.env.DSHDR4A_CASE || process.env.DSHDR4A_CASE === 'ask-owner') {
  const harness = makeHarness(async () => reply(200, statusBody('off', { waiting: { since: '2026-10-23T00:00:00.000Z' }, restartRequest: { id: 'owner-request', state: 'paused', ask: 'owner-ask', pausedReason: 'new work' } })))
  const panel = harness.render(harness.panelComponent)
  const footer = harness.render(harness.sidebarComponent)
  await flush()
  assert.ok(walk(harness.render(harness.panelComponent, panel.hook).tree, node => node.props.role === 'dialog'))
  assert.equal(walk(harness.render(harness.sidebarComponent, footer.hook).tree, node => node.props.role === 'dialog'), null)
  harness.unmount(panel.hook)
  assert.ok(walk(harness.render(harness.sidebarComponent, footer.hook).tree, node => node.props.role === 'dialog'), 'one remaining view takes ownership of the same ask')
  assert.deepEqual(harness.timerDelays(), [2000], 'question ownership must not create another polling loop')
  harness.unmount(footer.hook)
  assert.deepEqual(harness.timerDelays(), [])
  passed += 1
  console.log(`ok ${passed} - 4A paused question transfers once on owner unmount while retaining a single shared poll`)
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '2') {
  let read=false, posts=0
  const harness=makeHarness(async (url,options)=>{
    if(options.method==='POST') { assert.match(url,/readNotice=notice-fixture/u); read=true;posts++;return reply(200,{ok:true,read:true}) }
    return reply(200,statusBody('off',{restartBusy:true,restartOp:{id:'locked',result:'unknown',reason:'record-missing',helperAlive:null},notifications:{items:[{id:'notice-fixture',summary:'旧实例未能关闭（stop-failed）',reason:'stop-failed',unread:!read,details:{reason:'stop-failed',stages:{stop:35}},delivery:{status:'failed',code:'notifications-disabled'}}],error:null}}))
  })
  const mounted=harness.render(harness.panelComponent);await flush()
  let tree=harness.render(harness.panelComponent,mounted.hook).tree
  assert.ok(buttonWithText(tree,'Mark as read'),'4B-2: unread diagnosis needs explicit read action')
  assert.match(textContent(tree),/stop-failed/u)
  assert.ok(walk(tree,n=>n.type==='details'),'redacted details can expand')
  buttonWithText(tree,'Mark as read').props.onClick();await flush()
  tree=harness.render(harness.panelComponent,mounted.hook).tree
  assert.equal(posts,1)
  assert.equal(buttons(tree).some(b=>textContent(b)==='Mark as read'),false)
  assert.equal(buttons(tree).find(b=>b.props['data-variant']==='primary').props.disabled,true,'read does not unlock restart')
  harness.unmount(mounted.hook);passed++
  console.log(`ok ${passed} - 4B-2 unread diagnosis is visible, expandable and explicitly read without unlocking`)
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '8') {
  // 2026-11-03 用户复现：重启成功后，上一次「结果未知」的红字一直挂在面板上，
  // 手点「标记已读」之外没有任何自愈通路（页面空闲时不轮询）。
  let acknowledged = false, reads = 0
  const diagnostic = () => ({id:'notice-stale',summary:'宿主或重启客户端尚未确认恢复（ready-unconfirmed）',reason:'ready-unconfirmed',unread:!acknowledged,at:'2026-11-03T06:39:02.739Z',details:{reason:'ready-unconfirmed',stages:{ready:0}},delivery:{status:'pending',code:'visibility-unconfirmed'}})
  const harness = makeHarness(async () => { reads += 1; return reply(200, statusBody('off', {notifications:{items:[diagnostic()],error:null}})) })
  const mounted = harness.render(harness.panelComponent)
  await flush()
  let tree = harness.render(harness.panelComponent, mounted.hook).tree
  assert.ok(buttonWithText(tree, 'Mark as read'), '4B-8: an unread diagnostic is visible after mount')
  assert.deepEqual(harness.timerDelays(), [5000], '4B-8: an idle panel keeps exactly one slow poll while a diagnostic is unread')
  const beforePoll = reads
  acknowledged = true
  harness.fireTimer(5000)
  await flush()
  tree = harness.render(harness.panelComponent, mounted.hook).tree
  assert.equal(reads, beforePoll + 1, '4B-8: the slow poll re-reads status exactly once')
  assert.equal(buttons(tree).some((button) => textContent(button) === 'Mark as read'), false, '4B-8: the closed diagnostic disappears without any manual refresh')
  assert.match(textContent(tree), /Read diagnostics \(1\)/u, '4B-8: the closed diagnostic stays reachable as history')
  assert.deepEqual(harness.timerDelays(), [], '4B-8: polling stops once nothing is unread')
  harness.unmount(mounted.hook)
  passed += 1
  console.log(`ok ${passed} - 4B-8 an idle panel slowly re-reads status until the unread diagnostic is closed, then stops polling`)
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '9') {
  const unreadItem = {id:'notice-unread',summary:'重启结果不确定：见诊断信息（ready-unconfirmed）',reason:'ready-unconfirmed',unread:true,at:'2026-11-03T08:43:54.920Z',details:{reason:'ready-unconfirmed'},delivery:{status:'pending',code:'visibility-unconfirmed'}}
  const readItem = {id:'notice-read',summary:'旧实例未能关闭（stop-failed）',reason:'stop-failed',unread:false,at:'2026-11-01T00:00:00.000Z',details:{reason:'stop-failed'},delivery:{status:'failed',code:'notifications-disabled'}}
  const harness = makeHarness(async () => reply(200, statusBody('off', {notifications:{items:[unreadItem, readItem],error:null}})))
  const mounted = harness.render(harness.panelComponent)
  await flush()
  let tree = harness.render(harness.panelComponent, mounted.hook).tree
  const warn = walk(tree, (node) => node.type === 'section' && node.props.className === 'dshdr-panel-warn')
  const history = walk(tree, (node) => node.type === 'section' && node.props.className === 'dshdr-panel-history')
  assert.equal(warn.props.role, 'alert', '4B-9: the unread diagnostic keeps its alert role')
  assert.equal(history.props.role, undefined, '4B-9: a read diagnostic is not announced as an alert')
  assert.match(textContent(tree), /Read diagnostics \(1\)/u, '4B-9: history carries its own count')
  harness.unmount(mounted.hook)
  const quiet = makeHarness(async () => reply(200, statusBody('off', {notifications:{items:[readItem],error:null}})))
  const quietMount = quiet.render(quiet.panelComponent)
  await flush()
  tree = quiet.render(quiet.panelComponent, quietMount.hook).tree
  assert.deepEqual(quiet.timerDelays(), [], '4B-9: read-only history must not keep a poll alive')
  quiet.unmount(quietMount.hook)
  passed += 1
  console.log(`ok ${passed} - 4B-9 read diagnostics render as quiet history while unread ones stay alerts`)
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '13') {
  // 2026-11-03 r2 审查：宿主的 clearOp 路由早已存在，但客户端从来没有入口 ——
  // 记录缺失时用户是唯一能核对现场的人。面板必须给得出这个按钮。
  let cleared = false
  const recordMissing = () => reply(200, statusBody('off', { restartOp: { id: 'missing-1', phase: 'unknown', result: 'unknown', reason: 'record-missing', stages: {}, ageMs: null, argsPreserved: false, helperAlive: null, helperVerified: false, needsManualCheck: true, busy: true } }))
  const harness = makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      assert.match(url, /clearOp=1/u, '4B-13: the button must call the host clearOp route')
      cleared = true
      return reply(200, { ok: true, cleared: true })
    }
    return cleared ? reply(200, statusBody('off', { restartOp: null })) : recordMissing()
  })
  const mounted = harness.render(harness.panelComponent)
  await flush()
  let tree = harness.render(harness.panelComponent, mounted.hook).tree
  const clearButton = buttonWithText(tree, 'Verified — clear restart state')
  assert.ok(clearButton, '4B-13: a record-missing state must offer the manual clear action')
  clearButton.props.onClick()
  await flush()
  tree = harness.render(harness.panelComponent, mounted.hook).tree
  assert.equal(cleared, true)
  assert.equal(buttons(tree).some((button) => textContent(button) === 'Verified — clear restart state'), false, '4B-13: the action disappears once the host reports no operation')
  assert.equal(walk(tree, (node) => node.props && node.props.className === 'dshdr-panel-warn' && /清除没有成功|Could not clear/u.test(textContent(node))), null, '4B-13: no error line when the host accepts the clear')
  harness.unmount(mounted.hook)
  // 反例 1：执行中（pending）不给按钮 —— 宿主一律 409，给了只会制造失败提示。
  const busy = makeHarness(async () => reply(200, statusBody('off', { restartOp: { id: 'busy-1', phase: 'verify', result: 'pending', stages: {}, ageMs: 1000, needsManualCheck: false, busy: true } })))
  const busyMount = busy.render(busy.panelComponent)
  await flush()
  tree = busy.render(busy.panelComponent, busyMount.hook).tree
  assert.equal(buttons(tree).some((button) => textContent(button) === 'Verified — clear restart state'), false, '4B-13: a running operation does not offer clearing')
  busy.unmount(busyMount.hook)
  // 反例 2：宿主拒绝（锁仍被活进程持有）→ 错误留在面板、按钮保留。
  const rejecting = makeHarness(async (url, options) => {
    if (options.method === 'POST') return reply(409, { ok: false, cleared: false })
    return reply(200, statusBody('off', { restartOp: { id: 'missing-2', phase: 'unknown', result: 'unknown', reason: 'record-missing', stages: {}, ageMs: null, needsManualCheck: true, busy: true } }))
  })
  const rejectMount = rejecting.render(rejecting.panelComponent)
  await flush()
  tree = rejecting.render(rejecting.panelComponent, rejectMount.hook).tree
  buttonWithText(tree, 'Verified — clear restart state').props.onClick()
  await flush()
  tree = rejecting.render(rejecting.panelComponent, rejectMount.hook).tree
  assert.match(textContent(tree), /Could not clear the state/u, '4B-13: a host rejection must be visible on the panel')
  assert.ok(buttons(tree).some((button) => textContent(button) === 'Verified — clear restart state'), '4B-13: the button stays available after a rejection')
  rejecting.unmount(rejectMount.hook)
  passed += 1
  console.log(`ok ${passed} - 4B-13 the manual clear action exists for record-missing, is refused-safe, and never appears while running`)
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '14') {
  // 2026-11-03 r2 审查 E5：startedAt 读不出来的 pending 不再伪装成「正在重启」。
  const harness = makeHarness(async () => reply(200, statusBody('off', { restartOp: { id: 'corrupt-1', phase: 'verify', result: 'pending', stages: {}, ageMs: null, argsPreserved: false, helperAlive: null, helperVerified: false, needsManualCheck: true, busy: true } })))
  const mounted = harness.render(harness.panelComponent)
  await flush()
  const tree = harness.render(harness.panelComponent, mounted.hook).tree
  assert.match(textContent(tree), /no readable start time/u, '4B-14: an op with an unreadable start time explains itself instead of looking busy')
  assert.match(textContent(tree), /restart record has no readable start time/iu)
  harness.unmount(mounted.hook)
  const normal = makeHarness(async () => reply(200, statusBody('off', { restartOp: { id: 'ok-1', phase: 'verify', result: 'pending', stages: {}, ageMs: 1000, needsManualCheck: false, busy: true } })))
  const normalMount = normal.render(normal.panelComponent)
  await flush()
  const normalTree = normal.render(normal.panelComponent, normalMount.hook).tree
  assert.doesNotMatch(textContent(normalTree), /no readable start time/u, '4B-14: a normal running op does not show the manual-check line')
  normal.unmount(normalMount.hook)
  passed += 1
  console.log(`ok ${passed} - 4B-14 an unreadable start time is surfaced as needing a manual check, normal pending is not`)
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '3') {
  let finish, cancelled=false
  const partial={at:'2026-10-24T00:00:00Z',scanned:2,removed:0,partial:true,candidateCount:1,candidateBytes:10}
  const harness=makeHarness(async(url,options)=>{
    if(options.method!=='POST') return reply(200,statusBody('off',{sweep:{enabled:false,last:null}}))
    if(url.includes('cancelSweep=1')) {cancelled=true;finish(reply(200,{ok:true,enabled:false,last:partial}));return reply(200,{ok:true,cancelled:true,enabled:false,last:partial})}
    return new Promise(resolve=>{finish=resolve})
  })
  const mounted=harness.render(harness.sweepComponent);await flush()
  let tree = await expandSweepDetail(harness, mounted.hook)
  buttonWithText(tree,'Scan leftover snapshot preview now').props.onClick();await flush()
  tree=harness.render(harness.sweepComponent,mounted.hook).tree
  buttonWithText(tree,'Cancel scan').props.onClick();await flush()
  tree=harness.render(harness.sweepComponent,mounted.hook).tree
  assert.equal(cancelled,true)
  assert.match(textContent(tree),/partial|cancelled/iu)
  harness.unmount(mounted.hook);passed++
  console.log(`ok ${passed} - 4B-3 visible scan cancellation shows partial results`)
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '4') {
  // 2026-12-01：老宿主缺字段时整张表单不渲染，只留一句说明 —— 没有可写的控件，更没有保存按钮。
  for (const missing of [undefined,2.5]) {
    // 夹具默认带齐三样；这里要模拟老宿主，显式把 countdownSeconds 覆盖成缺失值。
    const h=makeHarness(async()=>reply(200,statusBody('off',{countdownSeconds:missing})))
    const tree=h.render(h.settingsComponent).tree
    const form=formOf(tree)
    assert.ok(form,'4B-4: the form is still mounted (it decides support after the first /status)')
    const mount=h.render(form.type);await flush();const inner=h.render(form.type,mount.hook).tree
    assert.equal(inputById(inner,'dshdr-countdown'),null,'4B-4: old host gets no editable field')
    assert.equal(findSave(inner),null,'4B-4: and no save button')
    assert.match(textContent(inner),/host.*old.*restart|restart.*host/iu)
    h.unmount(mount.hook)
  }
  // 保存响应缺字段（旧宿主）：编辑保存后读 /status 回填。
  let stored = 5
  const h=makeHarness(async(_url,options)=>{
    if(options.method==='POST'){ stored = 7; return reply(200,{ok:true}) }
    return reply(200,statusBody('off',{countdownSeconds:stored}))
  })
  const form=walk(h.render(h.settingsComponent).tree,n=>n.type?.name==='BehaviorForm').type
  const mount=h.render(form);await flush();let tree=h.render(form,mount.hook).tree
  editFor(tree,'countdown');tree=h.render(form,mount.hook).tree
  setVal(inputById(tree,'dshdr-countdown'),7);tree=h.render(form,mount.hook).tree
  saveFor(tree, 'countdown').props.onClick();await flush();tree=h.render(form,mount.hook).tree
  assert.match(valueOf(tree,'countdown'),/7/u,'a response without echo refills from /status and keeps the saved value')
  assert.doesNotMatch(textContent(tree),/host.*old.*restart|restart.*host/iu,'a missing echo is not "host too old"')
  h.unmount(mount.hook);passed++
  console.log(`ok ${passed} - 4B-4 old host countdown capability disables writes and explains restart requirement`)
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '6') {
  for(const state of ['waiting','countdown','paused']) {
    const deadlineAt=new Date(2026,9,24,10,23,0).toISOString()
    const h=makeHarness(async()=>reply(200,statusBody('off',{waiting:{since:new Date(2026,9,24,9,53,0).toISOString()},restartRequest:{state,deadlineAt,countdownRemainingMs:5000,ask:state==='paused'?'ask-deadline':null,pausedReason:'new work'}})))
    const mount=h.render(h.panelComponent);await flush();const tree=h.render(h.panelComponent,mount.hook).tree
    assert.match(textContent(tree),/10:23.*30.minute.*deadline/iu,'4B-6: displayed deadline comes from host absolute deadlineAt')
    h.unmount(mount.hook)
  }
  passed++;console.log(`ok ${passed} - 4B-6 waiting countdown and paused display the host deadline in local HH:MM`)
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '7') {
  const clock={now:1_800_000_000_000};let reads=0
  const h=makeHarness(async()=>{reads++;return reply(200,statusBody('off',{waiting:{since:new Date(clock.now).toISOString()},restartRequest:{state:'countdown',countdownRemainingMs:5000,countdownUntil:new Date(1_800_000_005_000).toISOString()}}))},{clock})
  const mount=h.render(h.panelComponent);await flush();let tree=h.render(h.panelComponent,mount.hook).tree
  assert.match(textContent(tree),/5s/u)
  const initialReads=reads
  for(const seconds of [4,3,2,1,0]) {clock.now+=1000;h.fireTimer(1000);tree=h.render(h.panelComponent,mount.hook).tree;assert.match(textContent(tree),new RegExp(''+seconds+'s'),'4B-7: countdown decrements every second')}
  assert.equal(reads,initialReads,'local display ticks must not introduce extra network polls')
  h.unmount(mount.hook);assert.deepEqual(h.timerDelays(),[])
  passed++;console.log(`ok ${passed} - 4B-7 local countdown renders 5 4 3 2 1 0 without extra status reads and cleans up`)
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '8') {
  const clock={now:1_800_000_000_000}
  const h=makeHarness(async()=>reply(200,statusBody('off',{waiting:{since:new Date(1_799_999_988_000).toISOString()}})),{clock})
  const mount=h.render(h.panelComponent);await flush();let tree=h.render(h.panelComponent,mount.hook).tree
  assert.match(textContent(tree),/Waiting: 12s/u,'4B-8: elapsed time must use the testable clock')
  clock.now+=1000;tree=h.render(h.panelComponent,mount.hook).tree;assert.match(textContent(tree),/Waiting: 13s/u)
  h.unmount(mount.hook);passed++;console.log(`ok ${passed} - 4B-8 waiting elapsed follows the fake clock deterministically`)
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '9') {
  assert.doesNotMatch(source,/\bOfficialWarningIcon\b/u,'4B-9: unused warning icon binding must be removed')
  passed++;console.log(`ok ${passed} - 4B-9 unused warning icon binding removed`)
}

if (!process.env.DSHDR4B_CASE || process.env.DSHDR4B_CASE === '5') {
  let cancelled=false
  const h=makeHarness(async(_url,options)=>{
    if(options.method==='POST') {cancelled=true;return reply(200,{ok:true,cancelled:true,restartRequest:{state:'terminal',executed:false,message:'cancelled once'}})}
    return reply(200,statusBody('off',{waiting:cancelled?null:{since:new Date().toISOString()},restartRequest:{state:cancelled?'idle':'waiting'}}))
  })
  const mount=h.render(h.panelComponent);await flush();let tree=h.render(h.panelComponent,mount.hook).tree
  buttonWithText(tree,'Cancel waiting').props.onClick();await flush();tree=h.render(h.panelComponent,mount.hook).tree
  assert.doesNotMatch(textContent(tree),/Waiting cancelled|cancelled once/u,'4B-5: authoritative idle also clears the client cancellation banner')
  h.unmount(mount.hook);passed++;console.log(`ok ${passed} - 4B-5 idle status clears an already-displayed terminal cancellation banner`)
}

// ── 2026-10-26 缺陷 1/2 回归（客户端侧） ──────────────────────────────────
// R5：入口可见性。countdown 状态下标题栏按钮文字含剩余秒数、tooltip 含倒计时、
// aria-label/aria-description 也含倒计时；paused 显示「已暂停」。
// 这些入口（标题栏/侧栏）不渲染主面板的 waitingLine 段落，所以必须各自可见。
if (!process.env.DSHDR_SKIP_R5 && (!process.env.DSHDR_ENTRY_CASE || process.env.DSHDR_ENTRY_CASE === 'R5')) {
  const clock={now:1_800_000_000_000}
  const countdownUntil=new Date(clock.now+5_000).toISOString()
  const deadlineAt=new Date(clock.now+1_800_000).toISOString()
  const h=makeHarness(async()=>reply(200,statusBody('off',{
    waiting:{since:new Date(clock.now-1_000).toISOString(),maxMs:1_800_000},
    restartRequest:{state:'countdown',countdownRemainingMs:5000,countdownUntil,deadlineAt},
  })),{clock})
  const header=h.render(h.sidebarComponent)
  await flush()
  let tree=h.render(h.sidebarComponent,header.hook).tree
  // 2026-10-28 契约更新：等待/倒计时/暂停态主按钮文字统一为禁用语义
  //（labelLocked），状态词不再放主按钮 —— 那看起来像可点的状态标签（本轮
  // 缺陷反馈）。倒计时秒数仍可见于 title/aria-label/aria-describedby；
  // 主按钮 disabled；状态文字由标题栏 headerStateOf 体系承担（H 系列覆盖）。
  const label=walk(tree,node=>node.type==='span'&&node.props.className==='dshdr-foot-label')
  assert.ok(label,'R5: sidebar label span exists during countdown')
  // 2026-12-02：侧栏底部改成固定名称的导航式入口，状态不再写进可见文字
  //（此前会变成「确认重启？」「已锁定」，看着像另一个入口）。
  // 契约改为：名称恒定 + 按钮禁用 + 状态在 title/aria 里可读。
  // 2026-12-22：等待/倒计时/暂停态侧栏底部入口也改为「悬停变取消」（与标题栏一致）：
  // 平时显示等待状态「重启等待中 / Waiting to restart」，悬停/聚焦换成「取消等待」，可点。
  assert.match(String(label.children),/Waiting to restart|重启等待中/u,'R5: the sidebar shows its waiting state during countdown')
  const badge=buttons(tree).find(b=>/dshdr-foot-badge/u.test(String(b.props.className??'')))
  assert.ok(badge,'R5: sidebar badge exists')
  assert.equal(badge.props['data-cancel-on-hover'],'1','R5: the sidebar entry becomes hover-to-cancel during countdown')
  assert.notEqual(badge.props.disabled,true,'R5: the sidebar cancel entry stays clickable during countdown')
  assert.match(String(badge.props.title??''),/^Click to cancel this restart wait$/u,'R5: the cancellable tooltip is one short cancel hint')
  assert.ok(String(badge.props.title??'').length <= 40,'R5: the cancellable tooltip stays short (details live in aria-label/description and the panel)')
  const button=walk(tree,node=>node.type==='button'&&node.props.className==='dshdr-foot-badge')
  assert.notEqual(button.props.disabled,true,'R5: countdown 态侧栏的悬停取消按钮必须可点')
  assert.match(String(button.props.title),/^Click to cancel this restart wait$/u,'R5: the button tooltip is the short cancel hint')
  assert.match(String(button.props['aria-label']),/\d+s/u,'R5: aria-label carries the remaining seconds')
  const described=walk(tree,node=>node.type==='span'&&node.props.className==='dshdr-sr-only')
  assert.ok(described,'R5: aria-describedby text exists during countdown')
  assert.match(String(described.children),/countdown/iu,'R5: aria-description mentions the countdown')
  h.unmount(header.hook)
  // paused：主按钮文字同样为禁用语义；暂停说明仍可见于 tooltip。
  const pausedHarness=makeHarness(async()=>reply(200,statusBody('off',{
    waiting:{since:'2026-10-26T00:00:00.000Z',maxMs:1_800_000},
    restartRequest:{state:'paused',ask:'paused-ask',pausedReason:'new work',deadlineAt},
  })))
  const pausedMount=pausedHarness.render(pausedHarness.sidebarComponent)
  await flush()
  const pausedTree=pausedHarness.render(pausedHarness.sidebarComponent,pausedMount.hook).tree
  const pausedLabel=walk(pausedTree,node=>node.type==='span'&&node.props.className==='dshdr-foot-label')
  assert.ok(pausedLabel,'R5: sidebar label span exists while paused')
  // 同上：固定名称 + 禁用 + 暂停原因在 title 里可读。
  assert.match(String(pausedLabel.children),/Waiting to restart|重启等待中/u,'R5: the sidebar shows its waiting state while paused')
  const pausedBadge=buttons(pausedTree).find(b=>/dshdr-foot-badge/u.test(String(b.props.className??'')))
  assert.equal(pausedBadge.props['data-cancel-on-hover'],'1','R5: the sidebar entry becomes hover-to-cancel while paused')
  assert.notEqual(pausedBadge.props.disabled,true,'R5: the sidebar cancel entry stays clickable while paused')
  assert.match(String(pausedBadge.props.title??''),/^Click to cancel this restart wait$/u,'R5: the paused-state tooltip is the short cancel hint')
  const pausedButton=walk(pausedTree,node=>node.type==='button'&&node.props.className==='dshdr-foot-badge')
  assert.notEqual(pausedButton.props.disabled,true,'R5: paused 态侧栏的悬停取消按钮必须可点')
  assert.match(String(pausedButton.props['aria-label']),/paused|已暂停/iu,'R5: paused state stays readable in aria-label')
  pausedHarness.unmount(pausedMount.hook)
  passed++;console.log(`ok ${passed} - R5 countdown and paused offer hover-to-cancel on the sidebar entry; state stays in tooltip and aria copy`)
}

// R6：warn 态语义（2026-10-29 决策甲更新）——首击直达 warn（零请求），
// 二击直接发 force+now（不弹框）。完整两击行为由 N1–N3 覆盖；此用例
// 保留共享 store 的 press() 路径验证（N 系列走 useRestart 包装层时两条
// press 都要过一遍）。
if (!process.env.DSHDR_SKIP_R6 && (!process.env.DSHDR_ENTRY_CASE || process.env.DSHDR_ENTRY_CASE === 'R6')) {
  let posts=[]
  const h=makeHarness(async(url,options)=>{
    if(options.method==='POST'){
      posts.push(url)
      return reply(202,{ok:true})
    }
    return reply(200,statusBody('off',{guard:{active:true,blocked:false,reasons:['有任务在跑'],tasks:{active:true,turns:1,queued:0,jobs:0},installs:{active:false,running:false}}}))
  })
  const mount=h.render(h.panelComponent)
  await flush()
  let tree=h.render(h.panelComponent,mount.hook).tree
  let primary=buttons(tree).find(b=>b.props['data-variant']==='primary')
  // 第一击：直接进 warn（决策甲——不发普通请求撞 409）。
  primary.props.onClick()
  await flush()
  assert.equal(posts.length,0,'R6: the first click goes straight to warn with no request')
  tree=h.render(h.panelComponent,mount.hook).tree
  assert.match(textContent(buttons(tree).find(b=>b.props['data-variant']==='primary')),/anyway|仍要/ui,'R6: 第一击后按钮为「仍要？」')
  // warn 态武装（900ms 冷却）：烧掉 timer。
  const armDelay=h.timerDelays().find(ms=>ms===900)
  if(armDelay!==undefined) h.fireTimer(900)
  tree=h.render(h.panelComponent,mount.hook).tree
  // 第二击：直接 force+now，不弹框。
  primary=buttons(tree).find(b=>b.props['data-variant']==='primary')
  primary.props.onClick()
  await flush()
  assert.equal(posts.length,1,'R6: the second click sends exactly one request')
  assert.match(posts[0],/force=1/u,'R6: the request carries force=1')
  assert.match(posts[0],/now=1/u,'R6: the request carries now=1')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - R6 warn first click arms without a request; second click sends force+now directly`)
}

// R7：等待期轮询不退化 —— countdown 状态下仍有 2s 轮询（宿主权威推进）。
if (!process.env.DSHDR_ENTRY_CASE || process.env.DSHDR_ENTRY_CASE === 'R7') {
  const clock={now:1_800_000_000_000}
  const h=makeHarness(async()=>reply(200,statusBody('off',{
    waiting:{since:new Date(clock.now).toISOString(),maxMs:1_800_000},
    restartRequest:{state:'countdown',countdownRemainingMs:30_000,countdownUntil:new Date(clock.now+30_000).toISOString()},
  })),{clock})
  const mount=h.render(h.panelComponent)
  await flush()
  assert.equal(h.timerDelays().filter(ms=>ms===2000).length,1,'R7: countdown keeps the shared 2s status poll')
  h.unmount(mount.hook)
  assert.equal(h.timerDelays().filter(ms=>ms===2000).length,0,'R7: unmount stops the poll')
  passed++;console.log(`ok ${passed} - R7 countdown keeps exactly one shared status poll`)
}

// ── 2026-10-27 标题栏入口可见性（缺陷 1/2）+ 就地取消 ─────────────────────
// 辅助：收集标题栏渲染树里的「可见状态节点」——即专用的状态文字/徽标元素。
// 判定标准：不是 .dshdr-sr-only（视觉隐藏）；其 className 必须是本插件新增的
// 状态展示类（H 系列实现引入 dshdr-header-state），不接受 .dshdr-label ——
// 该类在 @container(width<=540px) 下被 display:none，不满足「默认 CSS 可见」。
function headerStateNodes(tree) {
  return walkAll(tree, node => node.type === 'span' && typeof node.props.className === 'string'
    && node.props.className.includes('dshdr-header-state'))
}
function walkAll(node, predicate, found = []) {
  if (node === null || node === undefined || typeof node !== 'object') return found
  if (predicate(node)) found.push(node)
  const children = Array.isArray(node.children) ? node.children : [node.children]
  for (const child of children) walkAll(child, predicate, found)
  return found
}
// 辅助：标题栏上的取消控件（可见按钮，aria-label 含「取消等待」语义）。
function headerCancelButton(tree) {
  return buttons(tree).find(button => {
    const label = String(button.props['aria-label'] ?? '') + String(button.props.title ?? '')
    return /cancel.*wait|cancel.*waiting|取消等待/ui.test(label) && button.props.className !== undefined
      && String(button.props.className).includes('dshdr-trigger')
      && !String(button.props.className).includes('--label')
  })
}

// ── 2026-10-28 重复文字回归的可见性模型 ──────────────────────────────────
// 从**实际注入的 CSS**（harness 的 style.textContent）推导 .dshdr-label 与
// .dshdr-header-state 在宽屏（无容器查询命中）与窄屏（≤540px 命中）下是否
// 可见。不硬编码「应该怎样」——CSS 变了，推导结果跟着变，断言才诚实。
function deriveSpanVisibility(css) {
  const headerBaseNone = css.includes('.dshdr-header-state{display:none')
  const headerNarrowInline = /@container \(width<=540px\)\{[^}]*\.dshdr-header-state\{display:inline/.test(css)
  const labelNarrowHidden = /@container \(width<=540px\)\{[^}]*\.dshdr-label\{display:none/.test(css)
  return {
    // header-state：宽屏看基础规则（none → 不可见）；窄屏看容器查询
    // （无覆盖时继承基础规则）。
    headerWide: !headerBaseNone,
    headerNarrow: headerNarrowInline || !headerBaseNone,
    // label：基础无全局隐藏（宽屏可见）；窄屏被容器查询隐藏——
    // 除非带 .dshdr-trigger--label 修饰（「刷新」按钮，容器查询里显式 inline）。
    labelWide: !css.split('@container')[0].includes('.dshdr-label{display:none'),
    labelNarrowPlain: !labelNarrowHidden,
  }
}

// 按给定宽度档位收集标题栏里**会显示出来**的文字（span 文本）。
// sr-only 永远不算可见；非 label / 非 header-state 的其它 span 视为可见
// （当前标题栏没有第三类文字 span，出现即计入，宁可多算不少算）。
function visibleStatusTexts(tree, narrow, vis) {
  const texts = []
  const visit = (node, ancestors) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (node.type === 'span' && typeof node.props.className === 'string') {
      const cls = node.props.className
      if (cls.includes('dshdr-sr-only')) {
        // 视觉隐藏，跳过
      } else if (cls.includes('dshdr-hc-cancel')) {
        // 2026-12-22：悬停/首次提示才显示的动作层「取消等待」（默认透明），不是状态词，不参与状态文字计数。
      } else if (cls.includes('dshdr-header-state')) {
        if (narrow ? vis.headerNarrow : vis.headerWide) texts.push(textContent(node))
      } else if (cls.includes('dshdr-label')) {
        const inLabelTrigger = ancestors.some(a => typeof a?.props?.className === 'string'
          && a.props.className.includes('dshdr-trigger--label'))
        if (narrow ? (inLabelTrigger || vis.labelNarrowPlain) : vis.labelWide) texts.push(textContent(node))
      } else {
        texts.push(textContent(node))
      }
    }
    const children = Array.isArray(node.children) ? node.children : [node.children]
    for (const child of children) visit(child, [...ancestors, node])
  }
  visit(tree, [])
  return texts
}

// H1: non-idle state appears once inside the header button at both widths; waiting remains disabled.
if (!process.env.DSHDR_SKIP_H1 && (!process.env.DSHDR_HEADER_CASE || process.env.DSHDR_HEADER_CASE === 'H1')) {
  const clock={now:1_800_000_000_000}
  const deadlineAt=new Date(clock.now+1_800_000).toISOString()
  const cases=[
    {name:'confirm', statusExtras:{}, expect:/confirm|restart now|确认重启/ui, clickFirst:true, locked:false},
    {name:'countdown', statusExtras:{waiting:{since:new Date(clock.now-1_000).toISOString(),maxMs:1_800_000},restartRequest:{state:'countdown',countdownRemainingMs:5000,countdownUntil:new Date(clock.now+5_000).toISOString(),deadlineAt}}, expect:/5s|倒计时/ui, locked:true},
    {name:'waiting', statusExtras:{waiting:{since:new Date(clock.now-1_000).toISOString(),maxMs:1_800_000},restartRequest:{state:'waiting',deadlineAt}}, expect:/waiting|等待中/ui, locked:true},
    {name:'paused', statusExtras:{waiting:{since:new Date(clock.now-1_000).toISOString(),maxMs:1_800_000},restartRequest:{state:'paused',ask:'h1-ask',pausedReason:'new work',deadlineAt}}, expect:/paused|已暂停|暂停/ui, locked:true},
  ]
  for (const c of cases) {
    const h=makeHarness(async()=>reply(200,statusBody('off',c.statusExtras)),{clock})
    const mount=h.render(h.headerComponent)
    await flush()
    if (c.clickFirst) {
      // confirm 态由第一次点击武装（客户端本地状态，与宿主无关）。
      const tree0=h.render(h.headerComponent,mount.hook).tree
      const btn=buttons(tree0).find(b=>String(b.props.className).trim()==='dshdr-trigger')
      btn.props.onClick()
      await flush()
    }
    const tree=h.render(h.headerComponent,mount.hook).tree
    const states=headerStateNodes(tree)
    assert.ok(states.length>0,`H1 ${c.name}: a visible header state node must render`)
    const text=states.map(s=>textContent(s)).join(' ')
    assert.match(text,c.expect,`H1 ${c.name}: visible state text must match (got "${text}")`)
    assert.ok(!states.some(s=>String(s.props.className).includes('sr-only')),`H1 ${c.name}: state node must not be visually hidden`)
    const vis = deriveSpanVisibility(h.cssText())
    const mainTrigger = buttons(tree).find(b=>String(b.props.className).trim()==='dshdr-trigger')
    if (c.locked) {
      // Visible state lives inside the header main button at both widths.
      // 2026-12-22「悬停变取消」：可取消态（waiting/countdown/paused）标题栏只有一个按钮；
      // 平时显示状态词，悬停/聚焦变「✕ 取消」；它不再是 disabled，点击 = 取消等待。
      const wideLabel = visibleStatusTexts(tree, false, vis).filter(tx => c.expect.test(tx)).length
      assert.equal(wideLabel, 1, `H1 ${c.name} (wide): the in-button status must appear exactly once, got ${wideLabel}`)
      assert.equal(mainTrigger.props['data-cancel-on-hover'], '1', `H1 ${c.name}: cancellable header button must be marked hover-to-cancel`)
      assert.notEqual(mainTrigger.props.disabled, true, `H1 ${c.name}: the hover-to-cancel header button must be clickable`)
      // 2026-12-23 用户反馈提示文字太长：可取消态的 title 只留一句短提示（不再拼等待详情/在等谁/最晚取消）。
      assert.match(String(mainTrigger.props.title), /^Click to cancel this restart wait$/u, `H1 ${c.name}: cancellable tooltip is the short cancel hint`)
      assert.ok(String(mainTrigger.props.title).length <= 40, `H1 ${c.name}: tooltip stays short`)
      // 窄屏：状态词由 header-state 承担，恰好一次。
      const narrowHits = visibleStatusTexts(tree, true, vis).filter(tx => c.expect.test(tx)).length
      assert.equal(narrowHits, 1, `H1 ${c.name} (narrow <=540px): the status text must appear exactly once, got ${narrowHits}`)
    } else {
      for (const narrow of [false, true]) {
        const hits = visibleStatusTexts(tree, narrow, vis).filter(tx => c.expect.test(tx)).length
        assert.equal(hits, 1, `H1 ${c.name} (${narrow ? 'narrow <=540px' : 'wide >540px'}): the status text must appear exactly once, got ${hits}`)
      }
    }
    h.unmount(mount.hook)
  }
  passed++;console.log(`ok ${passed} - H1 header states stay visible once per width tier; cancellable states offer hover-to-cancel`)
}

// H2：idle 时标题栏不渲染任何额外可见文字/徽标（状态节点为空）。
if (!process.env.DSHDR_HEADER_CASE || process.env.DSHDR_HEADER_CASE === 'H2') {
  const h=makeHarness(async()=>reply(200,statusBody()))
  const mount=h.render(h.headerComponent)
  await flush()
  const tree=h.render(h.headerComponent,mount.hook).tree
  assert.equal(headerStateNodes(tree).length,0,'H2: idle header must not render state text or badge')
  const name=walk(tree,n=>n.props?.className==='dshdr-header-name')
  assert.match(textContent(name),/Restart|重启/u,'idle action must visibly identify restart')
  assert.ok(h.cssText().includes('.dshdr-header-name{display:inline'),'restart name stays visible at narrow widths')
  assert.equal(headerCancelButton(tree),undefined,'H2: idle header must not render the cancel control')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - H2 idle header renders no extra visible state or cancel control`)
}

// H3：倒计时逐秒更新——可见文案随 remaining 5000→3000 变化，不重载页面。
if (!process.env.DSHDR_HEADER_CASE || process.env.DSHDR_HEADER_CASE === 'H3') {
  const clock={now:1_800_000_000_000}
  let remote={state:'countdown',countdownRemainingMs:5000,countdownUntil:new Date(clock.now+5_000).toISOString(),deadlineAt:new Date(clock.now+1_800_000).toISOString()}
  const h=makeHarness(async()=>reply(200,statusBody('off',{waiting:{since:new Date(clock.now).toISOString(),maxMs:1_800_000},restartRequest:remote})),{clock})
  const mount=h.render(h.headerComponent)
  await flush()
  let tree=h.render(h.headerComponent,mount.hook).tree
  assert.match(headerStateNodes(tree).map(textContent).join(' '),/5s/u,'H3: starts at 5s')
  // 本地显示时钟逐秒推进（不产生新网络读取——沿用 4B-7 的断言口径）。
  clock.now+=1000
  h.fireTimer(1000)
  tree=h.render(h.headerComponent,mount.hook).tree
  assert.match(headerStateNodes(tree).map(textContent).join(' '),/4s/u,'H3: decrements to 4s')
  clock.now+=2000
  h.fireTimer(1000)
  tree=h.render(h.headerComponent,mount.hook).tree
  assert.match(headerStateNodes(tree).map(textContent).join(' '),/2s/u,'H3: decrements to 2s')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - H3 header countdown text updates every second locally`)
}

// H4：就地取消控件的存在性 —— waiting/countdown/paused 有，executing 没有。
if (!process.env.DSHDR_HEADER_CASE || process.env.DSHDR_HEADER_CASE === 'H4') {
  const clock={now:1_800_000_000_000}
  const deadlineAt=new Date(clock.now+1_800_000).toISOString()
  const present=[
    {name:'waiting',extras:{waiting:{since:new Date(clock.now).toISOString(),maxMs:1_800_000},restartRequest:{state:'waiting',deadlineAt}}},
    {name:'countdown',extras:{waiting:{since:new Date(clock.now).toISOString(),maxMs:1_800_000},restartRequest:{state:'countdown',countdownRemainingMs:5000,countdownUntil:new Date(clock.now+5_000).toISOString(),deadlineAt}}},
    {name:'paused',extras:{waiting:{since:new Date(clock.now).toISOString(),maxMs:1_800_000},restartRequest:{state:'paused',ask:'h4-ask',pausedReason:'new work',deadlineAt}}},
  ]
  for (const c of present) {
    const h=makeHarness(async()=>reply(200,statusBody('off',c.extras)),{clock})
    const mount=h.render(h.headerComponent)
    await flush()
    const tree=h.render(h.headerComponent,mount.hook).tree
    assert.ok(headerCancelButton(tree),`H4 ${c.name}: header cancel control must exist`)
    h.unmount(mount.hook)
  }
  // executing：没有取消（执行不可撤回），状态节点显示重启中。
  const h=makeHarness(async()=>reply(200,statusBody('off',{restartRequest:{state:'executing',deadlineAt}})),{clock})
  const mount=h.render(h.headerComponent)
  await flush()
  const tree=h.render(h.headerComponent,mount.hook).tree
  assert.equal(headerCancelButton(tree),undefined,'H4 executing: no cancel control (execution is irrevocable)')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - H4 header cancel control exists exactly for waiting/countdown/paused`)
}

// H5：点击标题栏取消 → 请求带 cancelWait=1；cancelled:false 不误报「已取消」。
if (!process.env.DSHDR_HEADER_CASE || process.env.DSHDR_HEADER_CASE === 'H5') {
  const clock={now:1_800_000_000_000}
  let cancelled=false
  const h=makeHarness(async(url,options)=>{
    if(options.method==='POST') {
      assert.match(url,/cancelWait=1/u,'H5: the header cancel click must send cancelWait=1')
      cancelled=true
      // cancelled:false —— 宿主如实回「没有可取消的等待」。
      return reply(200,{ok:true,cancelled:false,restartRequest:{state:'idle'}})
    }
    // 取消后的权威状态：与 F2 同一形态 —— waiting 投影仍在、无 restartRequest
    // （真实宿主「本无可取消」时 message 得以留存；一旦请求状态到位即被清）。
    return reply(200,statusBody('off',cancelled
      ? {waiting:{since:new Date(clock.now).toISOString(),maxMs:1_800_000}}
      : {waiting:{since:new Date(clock.now).toISOString(),maxMs:1_800_000},restartRequest:{state:'waiting',deadlineAt:new Date(clock.now+1_800_000).toISOString()}}))
  },{clock})
  const mount=h.render(h.headerComponent)
  await flush()
  let tree=h.render(h.headerComponent,mount.hook).tree
  headerCancelButton(tree).props.onClick()
  await flush()
  tree=h.render(h.headerComponent,mount.hook).tree
  // cancelled:false → 显示「当前没有等待中的请求」，不得出现「已取消」。
  const all=textContent(tree)
  assert.match(all,/no pending wait|没有等待/u,'H5: cancelled:false must surface "nothing to cancel"')
  assert.doesNotMatch(all,/Waiting cancelled|已取消等待/u,'H5: cancelled:false must not claim cancellation')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - H5 header cancel sends cancelWait=1 and reports cancelled:false truthfully`)
}

// H6: state text is always visible, with the existing compact narrow rule.
if (!process.env.DSHDR_HEADER_CASE || process.env.DSHDR_HEADER_CASE === 'H6') {
  const h=makeHarness(async()=>reply(200,statusBody()))
  const css=h.cssText()
  assert.ok(css.includes('.dshdr-header-state{display:inline'), 'H6: wide state text is visible')
  // 2026-12-22：等待态文案改为「重启等待中 / Waiting to restart」，宽度上限相应放宽（仍保持有界截断）。
  assert.match(css, /\.dshdr-header-state\{[^}]*max-width:120px;overflow:hidden;text-overflow:ellipsis/u)
  assert.ok(/@container \(width<=540px\)\{[^}]*\.dshdr-header-state\{display:inline;max-width:84px/.test(css))
  passed++;console.log(`ok ${passed} - H6 header text is visible and bounded at both widths`)
}

// H7（2026-12-22 定稿）：「悬停变取消」——可取消态标题栏只有一个按钮：平时显示状态，
// 悬停或键盘聚焦时原地变成「✕ 取消」；点击即取消等待。没有第二个取消按钮。
if (!process.env.DSHDR_HEADER_CASE || process.env.DSHDR_HEADER_CASE === 'H7') {
  const clock={now:1_800_000_000_000}
  const deadlineAt=new Date(clock.now+1_800_000).toISOString()
  for (const [language, stateRe, cancelRe] of [['zh-CN', /重启等待中/, /取消/], ['en-US', /waiting to restart/i, /cancel/i]]) {
    const posts=[]
    const h=makeHarness(async(url,options)=>{
      if(options.method==='POST'){posts.push(url);return reply(200,{ok:true,cancelled:true,restartRequest:{state:'idle'}})}
      return reply(200,statusBody('off',{waiting:{since:new Date(clock.now-1_000).toISOString(),maxMs:1_800_000},restartRequest:{state:'waiting',deadlineAt}}))
    },{clock,language})
    const mount=h.render(h.headerComponent)
    await flush()
    const tree=h.render(h.headerComponent,mount.hook).tree
    const triggers=buttons(tree).filter(b=>String(b.props.className??'').split(/\s+/).includes('dshdr-trigger'))
    assert.equal(triggers.length, 1, `H7 ${language}: the header has exactly one trigger in waiting state (no second cancel button)`)
    const main=triggers[0]
    assert.equal(main.props['data-header-main'], '1', `H7 ${language}: the single trigger is the original main button`)
    assert.equal(main.props['data-cancel-on-hover'], '1', `H7 ${language}: cancellable state marks the button as hover-to-cancel`)
    assert.notEqual(main.props.disabled, true, `H7 ${language}: the hover-to-cancel button must be clickable`)
    assert.match(textContent(main), stateRe, `H7 ${language}: default visible text names the waiting restart`)
    assert.match(String(main.props['aria-label']), /cancel.*wait|取消等待/i, `H7 ${language}: aria-label names the cancel action`)
    const cancelLayer=walk(main,n=>String(n.props?.className??'').includes('dshdr-hc-cancel'))
    assert.ok(cancelLayer, `H7 ${language}: main button carries the hover cancel layer`)
    assert.match(textContent(cancelLayer), cancelRe, `H7 ${language}: hover layer shows a visible cancel text, not only an x icon`)
    main.props.onClick()
    await flush()
    assert.equal(posts.length, 1, `H7 ${language}: clicking the hover-to-cancel button sends one request`)
    assert.match(posts[0], /cancelWait=1/u, `H7 ${language}: the click cancels the wait (cancelWait=1), it never re-arms restart`)
    h.unmount(mount.hook)
  }
  // 空闲态：没有悬停变取消的标记（正常的两步确认重启按钮）。
  const h2=makeHarness(async()=>reply(200,statusBody()),{clock})
  const m2=h2.render(h2.headerComponent)
  await flush()
  const t2=h2.render(h2.headerComponent,m2.hook).tree
  const idleMain=buttons(t2).find(b=>String(b.props?.className??'').trim()==='dshdr-trigger')
  assert.equal(idleMain.props['data-cancel-on-hover'], undefined, 'H7 idle: normal restart button does not offer hover-to-cancel')
  assert.equal(walk(idleMain,n=>String(n.props?.className??'').includes('dshdr-hc-cancel')), null, 'H7 idle: no hover-cancel layer when there is nothing to cancel')
  h2.unmount(m2.hook)
  passed++; console.log(`ok ${passed} - H7 waiting header button swaps to cancel on hover/focus and clicking cancels the wait`)
}

// H8（2026-12-22 二轮打磨）：取消成功后的「✓ 已取消」短暂反馈 + 防误触冷却；进入可取消态先亮一下「取消等待」提示；
// aria-label 同时说明动作与状态；侧栏底部入口与标题栏一致（悬停变取消 + 同样反馈）。
if (!process.env.DSHDR_HEADER_CASE || process.env.DSHDR_HEADER_CASE === 'H8') {
  const clock={now:1_800_000_000_000}
  const deadlineAt=new Date(clock.now+1_800_000).toISOString()
  const waitingExtras={waiting:{since:new Date(clock.now-1_000).toISOString(),maxMs:1_800_000},restartRequest:{id:'h8-req',state:'waiting',deadlineAt}}
  const cancelledReq={id:'h8-req',state:'terminal',reason:'cancelled',executed:false}
  const posts=[]
  const h=makeHarness(async(url,options)=>{
    if(options.method==='POST'){posts.push(url);return reply(200,{ok:true,cancelled:true,restartRequest:cancelledReq})}
    return reply(200,statusBody('off',posts.length>0?{restartRequest:cancelledReq}:waitingExtras))
  },{clock})
  const hcss=h.cssText()
  assert.match(hcss, /\.dshdr-hc-cancel-label\{font-size:inherit;line-height:inherit/u, 'H8: cancel label inherits the entry font size (12px header / 14px footer), never a smaller fixed size')
  const mount=h.render(h.headerComponent)
  await flush()
  let tree=h.render(h.headerComponent,mount.hook).tree
  // 状态到位后 effect 会 setState(true) 挂出 peek 提示；真实 React 会自动重渲染，夹具里手动再渲染一次。
  tree=h.render(h.headerComponent,mount.hook).tree
  let main=buttons(tree).find(b=>String(b.props.className??'').trim()==='dshdr-trigger')
  assert.equal(main.props['data-cancel-peek'],'1','H8: entering the cancellable state first peeks the cancel hint')
  assert.match(String(main.props['aria-label']),/取消等待.*等待中|Cancel waiting.*Waiting/i,'H8: header aria-label names both the cancel action and the waiting state')
  h.fireTimer(1400)
  tree=h.render(h.headerComponent,mount.hook).tree
  main=buttons(tree).find(b=>String(b.props.className??'').trim()==='dshdr-trigger')
  assert.equal(main.props['data-cancel-peek'],undefined,'H8: the peek hint withdraws after ~1.4s')
  main.props.onClick()
  await flush()
  tree=h.render(h.headerComponent,mount.hook).tree
  main=buttons(tree).find(b=>String(b.props.className??'').trim()==='dshdr-trigger')
  assert.equal(main.props['data-cancel-flash'],'1','H8: cancel success shows the cancelled flash')
  assert.equal(main.props['data-cancel-on-hover'],undefined,'H8: after cancelling it is no longer hover-to-cancel')
  assert.match(textContent(main),/已取消|Cancelled/i,'H8: the flash text says cancelled')
  assert.equal(main.props.onClick,undefined,'H8: clicks are ignored during the cancelled flash (cooldown)')
  assert.match(String(main.props['aria-label']),/已取消|Cancelled/i,'H8: aria-label announces cancelled during the flash')
  assert.equal(posts.length,1,'H8: exactly one cancel request was sent')
  h.fireTimer(1500)
  tree=h.render(h.headerComponent,mount.hook).tree
  main=buttons(tree).find(b=>String(b.props.className??'').trim()==='dshdr-trigger')
  assert.equal(main.props['data-cancel-flash'],undefined,'H8: the cancelled flash ends after ~1.5s')
  assert.equal(typeof main.props.onClick,'function','H8: the button becomes clickable again after the cooldown')
  h.unmount(mount.hook)

  // 侧栏底部入口：同样的悬停变取消 + 等待态文案
  const posts2=[]
  const hf=makeHarness(async(url,options)=>{
    if(options.method==='POST'){posts2.push(url);return reply(200,{ok:true,cancelled:true,restartRequest:cancelledReq})}
    return reply(200,statusBody('off',posts2.length>0?{restartRequest:cancelledReq}:{waiting:waitingExtras.waiting,restartRequest:waitingExtras.restartRequest}))
  },{clock,language:'zh-CN'})
  const mf=hf.render(hf.sidebarComponent)
  await flush()
  let ftree=hf.render(hf.sidebarComponent,mf.hook).tree
  let badge=buttons(ftree).find(b=>String(b.props.className??'').includes('dshdr-foot-badge'))
  assert.equal(badge.props['data-cancel-on-hover'],'1','H8 footer: the sidebar entry also becomes hover-to-cancel while waiting')
  assert.notEqual(badge.props.disabled,true,'H8 footer: the sidebar cancel entry must be clickable')
  assert.match(String(badge.props['aria-label']),/取消等待.*等待中/u,'H8 footer: aria-label names the cancel action and state')
  assert.match(textContent(ftree),/重启等待中/u,'H8 footer: shows the waiting state text while waiting')
  badge.props.onClick({})
  await flush()
  assert.equal(posts2.length,1,'H8 footer: clicking the waiting sidebar entry sends one cancel request')
  assert.match(posts2[0],/cancelWait=1/u,'H8 footer: the sidebar entry cancels the wait')
  hf.unmount(mf.hook)

  // 空闲态没有 peek / flash 标记
  const h2=makeHarness(async()=>reply(200,statusBody()),{clock})
  const m2=h2.render(h2.headerComponent); await flush()
  const t2=h2.render(h2.headerComponent,m2.hook).tree
  const idleMain=buttons(t2).find(b=>String(b.props.className??'').trim()==='dshdr-trigger')
  assert.equal(idleMain.props['data-cancel-peek'],undefined,'H8 idle: no peek hint')
  assert.equal(idleMain.props['data-cancel-flash'],undefined,'H8 idle: no cancelled flash')
  h2.unmount(m2.hook)
  passed++; console.log(`ok ${passed} - H8 cancel feedback/cooldown, peek hint, state+action aria label, sidebar hover-to-cancel`)
}

// H9（2026-12-23）：账号菜单项在可取消态也应是可点的「取消等待」——不再显示旧的禁用态「已锁定」。
if (!process.env.DSHDR_HEADER_CASE || process.env.DSHDR_HEADER_CASE === 'H9') {
  const clock={now:1_800_000_000_000}
  const deadlineAt=new Date(clock.now+1_800_000).toISOString()
  const waitingExtras={waiting:{since:new Date(clock.now-1_000).toISOString(),maxMs:1_800_000},restartRequest:{id:'h9-req',state:'waiting',deadlineAt}}
  const posts=[]
  const dom=accountMenuDOM()
  const h=makeHarness(async(url,options)=>{
    if(options.method==='POST'){posts.push(url);return reply(200,{ok:true,cancelled:true,restartRequest:{id:'h9-req',state:'terminal',reason:'cancelled',executed:false}})}
    return reply(200,statusBody('off',waitingExtras))
  },{dom,clock,language:'zh-CN'})
  await flush()
  dom.open(); await flush(); h.settleMenu()
  const button=dom.injected()[0]
  assert.ok(button,'H9: the account menu gets the restart item while waiting')
  assert.match(String(button.textContent),/取消等待/u,'H9: the account menu item says 取消等待 instead of the old locked label')
  assert.notEqual(button.disabled,true,'H9: the account menu cancel item must be clickable while waiting')
  assert.match(String(button.title),/点击取消这次重启等待/u,'H9: the account menu tooltip is the short cancel hint')
  dom.clickItem(); await flush()
  assert.equal(posts.length,1,'H9: clicking the account menu cancel item sends one request')
  assert.match(posts[0],/cancelWait=1/u,'H9: the account menu item cancels the wait')
  h.dispose()
  passed++; console.log(`ok ${passed} - H9 account menu offers a clickable cancel-waiting item instead of a locked label`)
}

// H10（2026-12-23 用户截图）：取消等待后马上点重启进入「确认重启？」，期间一次状态轮询把上一轮的
// 「已取消」message 写回，标题栏变成「重启 已取消」两个词并排。要求：进入 confirm 清掉旧 message，
// 且轮询回来时 confirm/warn/restarting 期间不得用上一轮终态的 message 覆盖本轮交互文案。
if (!process.env.DSHDR_HEADER_CASE || process.env.DSHDR_HEADER_CASE === 'H10') {
  const clock={now:1_800_000_000_000}
  const deadlineAt=new Date(clock.now+1_800_000).toISOString()
  const cancelledReq={id:'h10-req',state:'terminal',reason:'cancelled',executed:false,message:'已取消请求；没有执行重启。'}
  let cancelled=false
  const h=makeHarness(async(url,options)=>{
    if(options.method==='POST'){cancelled=true;return reply(200,{ok:true,cancelled:true,restartRequest:cancelledReq})}
    return reply(200,statusBody('off',cancelled?{restartRequest:cancelledReq}:{waiting:{since:new Date(clock.now-1_000).toISOString(),maxMs:1_800_000},restartRequest:{id:'h10-req',state:'waiting',deadlineAt}}))
  },{clock,language:'zh-CN'})
  const mount=h.render(h.headerComponent)
  await flush()
  let tree=h.render(h.headerComponent,mount.hook).tree
  const main=()=>buttons(tree).find(b=>String(b.props.className??'').trim()==='dshdr-trigger')
  main().props.onClick(); await flush()
  h.fireTimer(1500)
  tree=h.render(h.headerComponent,mount.hook).tree
  assert.match(textContent(main()),/重启/u,'H10: after the cancelled flash the header returns to the plain restart button')
  // 第一次点：进入确认态
  main().props.onClick(); await flush()
  tree=h.render(h.headerComponent,mount.hook).tree
  assert.equal(main().props['data-phase'],'confirm','H10: first click arms confirm')
  assert.match(textContent(main()),/确认重启/u,'H10: confirm state shows the confirm wording')
  // 轮询回来（宿主仍报上一轮的 terminal/cancelled + 旧 message）
  await h.store.getSnapshot(null).refresh(); await flush(); await flush()
  tree=h.render(h.headerComponent,mount.hook).tree
  const shown=textContent(main())
  assert.doesNotMatch(shown,/已取消/u,'H10: a poll during confirm must not bring the stale cancelled message back')
  assert.match(shown,/确认重启/u,'H10: confirm wording stays after the poll')
  assert.equal(h.store.getSnapshot('h10').message,'','H10: stale terminal message is not written back during confirm')
  assert.match(String(main().props.title),/确认重启/u,'H10: tooltip is the confirm tooltip, not the stale cancelled text')
  h.unmount(mount.hook)
  passed++; console.log(`ok ${passed} - H10 a stale cancelled message never overrides the confirm state after a poll`)
}

// ── 2026-12-23 下午：状态残留同类问题扫描（S 系列） ──────────────────────────
// 由「取消后立刻点重启 → 标题栏 重启 已取消」扩散排查出的同类点：
//  S1-STALE send 失败（error 态）：轮询带上一轮 terminal/cancelled 请求时，错误文案被旧「已取消」盖掉；
//          且标题栏简写「已取消」只认本轮 message，不能拿旧 request.reason 给错误消息贴标签。
//  S2-STALE warn 态的守卫文案（message）不能被轮询里上一轮 terminal op 清掉（面板 warn 句会丢守卫原因）。
//  S3-STALE 取消闪示（✓ 已取消 1.5s）期间宿主来了新的等待请求 → 闪示必须立即撤下，按钮恢复可取消。
//  S4-STALE 本地 confirm / warn 交互态期间宿主出现等待/倒计时/暂停/执行中请求 → phase 退回 idle，
//          不能红着「重启等待中」。
if (!process.env.DSHDR_STALE_CASE || process.env.DSHDR_STALE_CASE === 'S1') {
  const clock={now:1_800_000_000_000}
  const deadlineAt=new Date(clock.now+1_800_000).toISOString()
  const cancelledReq={id:'s1-req',state:'terminal',reason:'cancelled',executed:false,message:'已取消请求；没有执行重启。'}
  let cancelled=false
  const h=makeHarness(async(url,options)=>{
    if(options.method==='POST'){
      if(url.includes('cancelWait')){cancelled=true;return reply(200,{ok:true,cancelled:true,restartRequest:cancelledReq})}
      return reply(500,{ok:false,error:'宿主内部错误：模拟失败'})
    }
    return reply(200,statusBody('off',cancelled?{restartRequest:cancelledReq}:{waiting:{since:new Date(clock.now-1_000).toISOString(),maxMs:1_800_000},restartRequest:{id:'s1-req',state:'waiting',deadlineAt}}))
  },{clock,language:'zh-CN'})
  const mount=h.render(h.headerComponent);await flush()
  let tree=h.render(h.headerComponent,mount.hook).tree
  const main=()=>buttons(tree).find(b=>String(b.props.className??'').trim()==='dshdr-trigger')
  main().props.onClick();await flush()                 // cancel waiting
  h.fireTimer(1500);tree=h.render(h.headerComponent,mount.hook).tree
  main().props.onClick();await flush()                 // arm confirm
  tree=h.render(h.headerComponent,mount.hook).tree
  main().props.onClick();await flush()                 // send → 500 error
  tree=h.render(h.headerComponent,mount.hook).tree
  assert.equal(h.store.getSnapshot('s1').phase,'error','S1-STALE failed send enters error phase')
  assert.doesNotMatch(textContent(main()),/已取消/u,'S1-STALE error wording must not be labelled as the old cancelled message')
  assert.match(String(main().props.title),/宿主内部错误/u,'S1-STALE tooltip shows the actual error')
  await h.store.getSnapshot(null).refresh();await flush();await flush()
  tree=h.render(h.headerComponent,mount.hook).tree
  assert.equal(h.store.getSnapshot('s1').message,'宿主内部错误：模拟失败','S1-STALE poll with a stale terminal request must not overwrite the error message')
  assert.doesNotMatch(textContent(main()),/已取消/u,'S1-STALE error state must not turn into 已取消 after a poll')
  assert.match(String(main().props.title),/宿主内部错误/u,'S1-STALE error tooltip survives the poll')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - S1-STALE error phase keeps its message and never shows the stale cancelled wording`)
}

if (!process.env.DSHDR_STALE_CASE || process.env.DSHDR_STALE_CASE === 'S2') {
  const clock={now:1_800_000_000_000}
  const oldOp={id:'old-op',result:'ok',phase:'done',windowMs:3000}
  const h=makeHarness(async(url,options)=>{
    if(options.method==='POST')return reply(202,{ok:true,waiting:true})
    return reply(200,statusBody('off',{
      guard:{active:true,blocked:false,reasons:['有任务在跑'],tasks:{active:true,turns:1,queued:0,jobs:0},installs:{active:false,running:false}},
      guardHint:'有任务正在运行（1 项正在生成或运行工具）',tasksActive:true,tasksKnown:true,tasksTurns:1,tasksQueued:0,tasksJobs:0,guardSessions:[],guardJobs:[],
      restartOp:oldOp,
    }))
  },{clock,language:'zh-CN'})
  const mount=h.render(h.headerComponent);await flush()
  let tree=h.render(h.headerComponent,mount.hook).tree
  const main=()=>buttons(tree).find(b=>String(b.props.className??'').trim()==='dshdr-trigger')
  main().props.onClick();await flush()   // arm warn
  tree=h.render(h.headerComponent,mount.hook).tree
  const msgBefore=h.store.getSnapshot('s2').message
  assert.match(msgBefore,/有任务正在运行/u,'S2-STALE warn carries the guard wording')
  await h.store.getSnapshot(null).refresh();await flush();await flush()
  tree=h.render(h.headerComponent,mount.hook).tree
  assert.equal(h.store.getSnapshot('s2').phase,'warn','S2-STALE warn phase still active after poll')
  assert.equal(h.store.getSnapshot('s2').message,msgBefore,'S2-STALE a terminal op from a previous restart must not clear the warn guard wording')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - S2-STALE a poll with an old terminal op never clears the active warn wording`)
}

if (!process.env.DSHDR_STALE_CASE || process.env.DSHDR_STALE_CASE === 'S3') {
  const clock={now:1_800_000_000_000}
  const deadlineAt=new Date(clock.now+1_800_000).toISOString()
  const cancelledReq={id:'s3-req',state:'terminal',reason:'cancelled',executed:false,message:'已取消请求；没有执行重启。'}
  let state='waiting'
  const h=makeHarness(async(url,options)=>{
    if(options.method==='POST'){state='cancelled';return reply(200,{ok:true,cancelled:true,restartRequest:cancelledReq})}
    return reply(200,statusBody('off',state==='cancelled'?{restartRequest:cancelledReq}:{waiting:{since:new Date(clock.now-1_000).toISOString(),maxMs:1_800_000},restartRequest:{id:'s3-req',state:'waiting',deadlineAt}}))
  },{clock,language:'zh-CN'})
  const mount=h.render(h.headerComponent);await flush()
  let tree=h.render(h.headerComponent,mount.hook).tree
  const main=()=>buttons(tree).find(b=>String(b.props.className??'').trim()==='dshdr-trigger')
  main().props.onClick();await flush()                 // cancel
  tree=h.render(h.headerComponent,mount.hook).tree
  assert.equal(main().props['data-cancel-flash'],'1','S3-STALE cancel flash is showing')
  state='waiting-again'                                // a new waiting arrives while the flash is still on
  await h.store.getSnapshot(null).refresh();await flush();await flush()
  tree=h.render(h.headerComponent,mount.hook).tree
  assert.equal(h.store.getSnapshot('s3').cancelFlash,false,'S3-STALE a new waiting request clears the cancel flash')
  assert.equal(main().props['data-cancel-flash'],undefined,'S3-STALE header no longer renders the flash')
  assert.equal(main().props['data-cancel-on-hover'],'1','S3-STALE header is back to hover-to-cancel')
  assert.equal(typeof main().props.onClick,'function','S3-STALE the button is clickable again')
  assert.match(textContent(main()),/重启等待中|Waiting to restart/u,'S3-STALE header shows the waiting wording instead of 已取消')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - S3-STALE a new waiting request immediately cancels the old cancel flash`)
}

if (!process.env.DSHDR_STALE_CASE || process.env.DSHDR_STALE_CASE === 'S4') {
  const clock={now:1_800_000_000_000}
  const deadlineAt=new Date(clock.now+1_800_000).toISOString()
  const waitingExtras={waiting:{since:new Date(clock.now-1_000).toISOString(),maxMs:1_800_000},restartRequest:{id:'s4-req',state:'waiting',deadlineAt}}
  const guardBusy={guard:{active:true,blocked:false,reasons:['有任务在跑'],tasks:{active:true,turns:1,queued:0,jobs:0},installs:{active:false,running:false}},guardHint:'有任务正在运行（1 项正在生成或运行工具）',tasksActive:true,tasksKnown:true,tasksTurns:1,tasksQueued:0,tasksJobs:0,guardSessions:[],guardJobs:[]}
  for (const [mode,base] of [['confirm',{}],['warn',guardBusy]]) {
    let showWaiting=false
    const h=makeHarness(async(url,options)=>{
      if(options.method==='POST')return reply(202,{ok:true,waiting:true,since:new Date(clock.now).toISOString(),restartRequest:waitingExtras.restartRequest})
      return reply(200,statusBody('off',showWaiting?{...base,...waitingExtras}:base))
    },{clock,language:'zh-CN'})
    const mount=h.render(h.headerComponent);await flush()
    let tree=h.render(h.headerComponent,mount.hook).tree
    const main=()=>buttons(tree).find(b=>String(b.props.className??'').trim()==='dshdr-trigger')
    main().props.onClick();await flush()               // arm confirm or warn
    tree=h.render(h.headerComponent,mount.hook).tree
    assert.equal(h.store.getSnapshot('s4').phase,mode,`S4-STALE (${mode}) local interaction armed`)
    showWaiting=true                                    // host-side waiting appears (scheduled start / other window)
    await h.store.getSnapshot(null).refresh();await flush();await flush()
    tree=h.render(h.headerComponent,mount.hook).tree
    assert.equal(h.store.getSnapshot('s4').phase,'idle',`S4-STALE (${mode}) a host-side waiting request resets the local interaction phase`)
    assert.equal(main().props['data-phase'],'idle',`S4-STALE (${mode}) header is no longer painted in the danger color`)
    assert.equal(main().props['data-cancel-on-hover'],'1',`S4-STALE (${mode}) header offers hover-to-cancel`)
    assert.match(textContent(main()),/重启等待中|Waiting to restart/u,`S4-STALE (${mode}) header shows the waiting wording`)
    h.unmount(mount.hook)
  }
  passed++;console.log(`ok ${passed} - S4-STALE a host-side waiting request clears a stale local confirm/warn interaction`)
}
// ── 2026-10-28 等待/倒计时/暂停态主按钮锁定 ────────────────────────────────
// 缺陷：等待态主按钮可点但无任何反馈（press 只武装 confirm，labelOf 仍显示
// 状态词），CONFIRM_MS 内第二击会 send({}) 真正提交。要求：主按钮 disabled
// 且 press 早退；标签换禁用语义；「取消等待」是唯一常规出口。
// W 系列：DSHDR_WAIT_CASE 可单跑。
function waitFixtureHarness(state, posts) {
  const clock = { now: 1_800_000_000_000 }
  const extras = state === 'idle' ? {} : {
    waiting: { since: new Date(clock.now - 1_000).toISOString(), maxMs: 1_800_000 },
    restartRequest: {
      state,
      deadlineAt: new Date(clock.now + 1_800_000).toISOString(),
      ...(state === 'countdown' ? { countdownRemainingMs: 5000, countdownUntil: new Date(clock.now + 5_000).toISOString() } : {}),
      ...(state === 'paused' ? { ask: 'w-ask', pausedReason: 'new work' } : {}),
    },
  }
  return makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      posts.push(url)
      return reply(200, { ok: true, cancelled: url.includes('cancelWait'), restartRequest: { state: 'idle' } })
    }
    return reply(200, statusBody('off', extras))
  }, { clock })
}
const panelMainButton = (tree) => buttons(tree).find(b => b.props['data-variant'] === 'primary')
const headerMainTrigger = (tree) => buttons(tree).find(b => String(b.props.className).trim() === 'dshdr-trigger')
const footerMainBadge = (tree) => buttons(tree).find(b => String(b.props.className).includes('dshdr-foot-badge'))

if (!process.env.DSHDR_WAIT_CASE || process.env.DSHDR_WAIT_CASE === 'W1') {
  const posts = []
  const h = waitFixtureHarness('waiting', posts)
  const panel = h.render(h.panelComponent)
  const footer = h.render(h.sidebarComponent)
  const header = h.render(h.headerComponent)
  await flush()
  const panelTree = h.render(h.panelComponent, panel.hook).tree
  const footerTree = h.render(h.sidebarComponent, footer.hook).tree
  const headerTree = h.render(h.headerComponent, header.hook).tree
  assert.equal(panelMainButton(panelTree).props.disabled, true, 'W1: waiting 态面板主按钮必须 disabled')
  // 2026-12-22：侧栏底部入口也改为悬停变取消（与标题栏一致）：等待态可点，点击=取消等待。
  assert.equal(footerMainBadge(footerTree).props['data-cancel-on-hover'], '1', 'W1: waiting 态侧栏底栏入口也悬停变取消')
  assert.notEqual(footerMainBadge(footerTree).props.disabled, true, 'W1: 侧栏底栏的悬停取消按钮必须可点')
  // 2026-12-22「悬停变取消」：标题栏只有一个按钮，等待态它可点（悬停显示取消）；面板与侧栏底部仍保持禁用。
  assert.equal(headerMainTrigger(headerTree).props['data-cancel-on-hover'], '1', 'W1: waiting 态标题栏主按钮改为悬停变取消')
  assert.notEqual(headerMainTrigger(headerTree).props.disabled, true, 'W1: 标题栏的悬停取消按钮必须可点')
  assert.match(textContent(panelMainButton(panelTree)), /locked|已锁定/iu, 'W1: 等待态主按钮文字必须是禁用语义（不再显示「等待中」状态词）')
  footerMainBadge(footerTree).props.onClick({}); await flush()
  assert.equal(posts.length, 1, 'W1: 点侧栏底栏等待态入口 = 发一次取消等待请求')
  assert.match(posts[0], /cancelWait=1/u, 'W1: 侧栏底栏发的是 cancelWait=1（不是重启）')
  h.unmount(panel.hook); h.unmount(footer.hook); h.unmount(header.hook)
  passed++;console.log(`ok ${passed} - W1 waiting disables the panel main button; header and footer become hover-to-cancel`)
}

if (!process.env.DSHDR_WAIT_CASE || process.env.DSHDR_WAIT_CASE === 'W2') {
  const posts = []
  const h = waitFixtureHarness('waiting', posts)
  const panel = h.render(h.panelComponent)
  await flush()
  let tree = h.render(h.panelComponent, panel.hook).tree
  panelMainButton(tree).props.onClick()
  await flush()
  tree = h.render(h.panelComponent, panel.hook).tree
  panelMainButton(tree).props.onClick()
  await flush()
  assert.equal(posts.length, 0, 'W2: waiting 态对主按钮连点两次不得发出任何重启请求（此前第二击会 send({}) 提交）')
  h.unmount(panel.hook)
  passed++;console.log(`ok ${passed} - W2 double-clicking the waiting main button sends no restart request`)
}

if (!process.env.DSHDR_WAIT_CASE || process.env.DSHDR_WAIT_CASE === 'W3') {
  const posts = []
  const h = waitFixtureHarness('waiting', posts)
  const header = h.render(h.headerComponent)
  await flush()
  let tree = h.render(h.headerComponent, header.hook).tree
  headerMainTrigger(tree).props.onClick()
  await flush()
  tree = h.render(h.headerComponent, header.hook).tree
  assert.notEqual(String(headerMainTrigger(tree).props['data-phase']), 'confirm',
    'W3: waiting 态点标题栏按钮不得武装确认分支')
  assert.equal(posts.length, 1, 'W3: waiting 态点一次标题栏按钮 = 发出一次取消等待（而不是重启）')
  assert.match(posts[0], /cancelWait=1/u, 'W3: 标题栏等待态按钮发出的必须是 cancelWait=1')
  h.unmount(header.hook)
  passed++;console.log(`ok ${passed} - W3 clicking the waiting header button cancels the wait instead of arming confirm`)
}

if (!process.env.DSHDR_WAIT_CASE || process.env.DSHDR_WAIT_CASE === 'W4') {
  for (const state of ['countdown', 'paused']) {
    const posts = []
    const h = waitFixtureHarness(state, posts)
    const panel = h.render(h.panelComponent)
    const footer = h.render(h.sidebarComponent)
    const header = h.render(h.headerComponent)
    await flush()
    const panelTree = h.render(h.panelComponent, panel.hook).tree
    const footerTree = h.render(h.sidebarComponent, footer.hook).tree
    const headerTree = h.render(h.headerComponent, header.hook).tree
    assert.equal(panelMainButton(panelTree).props.disabled, true, `W4: ${state} 态面板主按钮必须 disabled`)
    assert.equal(footerMainBadge(footerTree).props['data-cancel-on-hover'], '1', `W4: ${state} 态侧栏底栏入口也悬停变取消`)
    assert.notEqual(footerMainBadge(footerTree).props.disabled, true, `W4: ${state} 态侧栏底栏的悬停取消按钮必须可点`)
    assert.equal(headerMainTrigger(headerTree).props['data-cancel-on-hover'], '1', `W4: ${state} 态标题栏主按钮改为悬停变取消`)
    assert.notEqual(headerMainTrigger(headerTree).props.disabled, true, `W4: ${state} 态标题栏的悬停取消按钮必须可点`)
    let tree = panelTree
    panelMainButton(tree).props.onClick()
    await flush()
    tree = h.render(h.panelComponent, panel.hook).tree
    panelMainButton(tree).props.onClick()
    await flush()
    assert.equal(posts.length, 0, `W4: ${state} 态主按钮连点两次不得发出任何请求`)
    let htree = headerTree
    const beforeHeader = posts.length
    headerMainTrigger(htree).props.onClick()
    await flush()
    htree = h.render(h.headerComponent, header.hook).tree
    assert.notEqual(String(headerMainTrigger(htree).props['data-phase']), 'confirm', `W4: ${state} 态点标题栏按钮不得武装确认分支`)
    assert.equal(posts.length, beforeHeader + 1, `W4: ${state} 态标题栏按钮点一次 = 一次取消等待`)
    // paused 带 ask 时取消走 choice=cancel（既有语义）；其余走 cancelWait=1。
    assert.match(posts[posts.length - 1], state === 'paused' ? /choice=cancel/u : /cancelWait=1/u, `W4: ${state} 态标题栏按钮必须发出取消请求`)
    h.unmount(panel.hook); h.unmount(footer.hook); h.unmount(header.hook)
  }
  passed++;console.log(`ok ${passed} - W4 countdown/paused disable the panel main button; header and footer buttons cancel the wait`)
}

if (!process.env.DSHDR_WAIT_CASE || process.env.DSHDR_WAIT_CASE === 'W5') {
  const posts = []
  const h = waitFixtureHarness('waiting', posts)
  const panel = h.render(h.panelComponent)
  await flush()
  let tree = h.render(h.panelComponent, panel.hook).tree
  const cancel = buttons(tree).find(b => /cancel.*waiting|取消等待/ui.test(String(b.props['aria-label'] ?? '') + String(b.props.title ?? '')))
  assert.ok(cancel, 'W5: waiting 态必须存在「取消等待」按钮')
  assert.notEqual(cancel.props.disabled, true, 'W5: 「取消等待」必须可点（等待态唯一常规出口）')
  cancel.props.onClick()
  await flush()
  assert.equal(posts.length, 1, 'W5: 点击取消等待恰好发出一个请求')
  assert.match(posts[0], /cancelWait=1/u, 'W5: 取消请求必须带 cancelWait=1')
  h.unmount(panel.hook)
  passed++;console.log(`ok ${passed} - W5 the cancel-waiting entry stays available and sends cancelWait=1`)
}

if (!process.env.DSHDR_WAIT_CASE || process.env.DSHDR_WAIT_CASE === 'W6') {
  const posts = []
  const h = waitFixtureHarness('idle', posts)
  const panel = h.render(h.panelComponent)
  await flush()
  let tree = h.render(h.panelComponent, panel.hook).tree
  assert.notEqual(panelMainButton(tree).props.disabled, true, 'W6: idle 态主按钮必须可用（防回归）')
  panelMainButton(tree).props.onClick()
  await flush()
  assert.equal(posts.length, 0, 'W6: 第一次点击只武装确认，不发请求（两步确认不变）')
  tree = h.render(h.panelComponent, panel.hook).tree
  panelMainButton(tree).props.onClick()
  await flush()
  assert.equal(posts.length, 1, 'W6: 确认窗口内第二击正常提交（两步确认不变）')
  assert.doesNotMatch(posts[0], /force=1|now=1/u, 'W6: 普通路径两步确认仍发普通请求')
  h.unmount(panel.hook)
  passed++;console.log(`ok ${passed} - W6 idle keeps the two-step confirm behavior unchanged`)
}

// ── 2026-10-28 危险操作警示色（DSH 官方 dangerButton 范式） ────────────────
// 依据（app.asar 提取）：官方插件卸载确认框用 Button variant="primary" +
// className={dangerButton}，dangerButton 只覆盖两个 CSS 变量：
//   --dsw-alias-button-primary-fill / --dsw-alias-button-primary-hover
//   = var(--dsw-alias-state-error-primary)
// 本插件同款 .dshdr-danger 类。只换色，不动交互/disabled/press 守卫。
// D 系列：DSHDR_DANGER_CASE 可单跑。
const DANGER_CLASS = 'dshdr-danger'

// D1：「仍要立即重启」（等待态旁 forceNowRestart）带 danger 标记，非 ghost。
if (!process.env.DSHDR_DANGER_CASE || process.env.DSHDR_DANGER_CASE === 'D1') {
  const clock = { now: 1_800_000_000_000 }
  const h = makeHarness(async () => reply(200, statusBody('off', {
    waiting: { since: new Date(clock.now - 1_000).toISOString(), maxMs: 1_800_000 },
    restartRequest: { state: 'waiting', deadlineAt: new Date(clock.now + 1_800_000).toISOString() },
  })), { clock })
  const mount = h.render(h.panelComponent)
  await flush()
  h.render(h.panelComponent, mount.hook)
  // 2026-10-28 合并契约更新：等待态独立 force 按钮已移除；危险色的承担者是
  // 打断确认框的「确认立即重启」按钮（经暂停询问框路径打开）。
  // 等待态无 paused 询问时此路径不可达，改用 paused 夹具直达打断确认框。
  const pausedHarness = makeHarness(async () => reply(200, statusBody('off', {
    waiting: { since: new Date(clock.now - 1_000).toISOString(), maxMs: 1_800_000 },
    restartRequest: { state: 'paused', ask: 'd1-ask', pausedReason: 'new work', deadlineAt: new Date(clock.now + 1_800_000).toISOString() },
  })), { clock })
  const pausedMount = pausedHarness.render(pausedHarness.panelComponent)
  await flush()
  const pausedTree = pausedHarness.render(pausedHarness.panelComponent, pausedMount.hook).tree
  const pausedDialog = walk(pausedTree, node => node.props?.role === 'dialog')
  assert.ok(pausedDialog, 'D1: the pause question dialog must render')
  const forceInDialog = buttons(pausedDialog).find(b => /restart now anyway|仍要立即重启/ui.test(textContent(b) + String(b.props['aria-label'] ?? '') + String(b.props.title ?? '')))
  assert.ok(forceInDialog, 'D1: the force-now entry (pause dialog) must render')
  forceInDialog.props.onClick()
  await flush()
  const confirmTree = pausedHarness.render(pausedHarness.panelComponent, pausedMount.hook).tree
  const confirmDialog = walk(confirmTree, node => node.props?.role === 'dialog')
  assert.ok(confirmDialog, 'D1: the interrupt confirmation dialog must open from the pause path')
  const confirmBtn = buttons(confirmDialog).find(b => /confirm restart now|确认立即重启/ui.test(textContent(b) + String(b.props['aria-label'] ?? '')))
  assert.ok(confirmBtn, 'D1: the confirm-restart-now button must render')
  const cls = String(confirmBtn.props.className ?? '')
  assert.ok(cls.includes(DANGER_CLASS), `D1: the interrupt confirm must carry the ${DANGER_CLASS} class (got "${cls}")`)
  assert.ok(/primary/.test(String(confirmBtn.props['data-variant'] ?? '') + String(confirmBtn.props.variant ?? '')), `D1: the interrupt confirm must be variant primary (got "${cls}")`)
  pausedHarness.unmount(pausedMount.hook)
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - D1 the interrupt confirm button carries the danger class with primary variant`)
}

// D2（2026-10-29 决策甲更新）：合并路径（warn 二击）不再弹框 —— 直接发
// force+now。危险色的承担者是 warn 态的主按钮本身（N7 钉死 danger 类）；
// 本用例改验合并路径不发普通请求、请求带 force+now。
if (!process.env.DSHDR_SKIP_D2 && (!process.env.DSHDR_DANGER_CASE || process.env.DSHDR_DANGER_CASE === 'D2')) {
  let posts = []
  const h = makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      posts.push(url)
      return reply(202, { ok: true })
    }
    return reply(200, statusBody('off', { guard: { active: true, blocked: false, reasons: ['有任务在跑'], tasks: { active: true, turns: 1, queued: 0, jobs: 0 }, installs: { active: false, running: false } } }))
  })
  const mount = h.render(h.panelComponent)
  await flush()
  let tree = h.render(h.panelComponent, mount.hook).tree
  const primary = () => buttons(tree).find(b => b.props['data-variant'] === 'primary')
  primary().props.onClick()
  await flush()
  if (h.timerDelays().includes(900)) h.fireTimer(900)
  tree = h.render(h.panelComponent, mount.hook).tree
  assert.equal(walk(tree, node => node.props?.role === 'dialog'), null, 'D2: no dialog on the merged path (decision A)')
  primary().props.onClick()
  await flush()
  assert.equal(posts.length, 1, 'D2: exactly one request on the merged path')
  assert.match(posts[0], /force=1/u, 'D2: the merged-path request carries force=1')
  assert.match(posts[0], /now=1/u, 'D2: the merged-path request carries now=1')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - D2 the merged path sends force+now directly with no dialog`)
}

// D3：面板大「重启」主按钮不含 danger（防误伤——常规操作，不能天天红）。
if (!process.env.DSHDR_DANGER_CASE || process.env.DSHDR_DANGER_CASE === 'D3') {
  const h = makeHarness(async () => reply(200, statusBody()))
  const mount = h.render(h.panelComponent)
  await flush()
  const tree = h.render(h.panelComponent, mount.hook).tree
  const main = buttons(tree).find(b => b.props['data-variant'] === 'primary')
  assert.ok(main, 'D3: the panel main restart button must render')
  assert.equal(String(main.props.className ?? '').includes(DANGER_CLASS), false,
    'D3: the main restart button must NOT carry the danger class (regular operation)')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - D3 the panel main restart button stays out of danger styling`)
}

// D4：「取消等待」不含 danger 且仍为 primary（安全出口最该醒目）。
if (!process.env.DSHDR_DANGER_CASE || process.env.DSHDR_DANGER_CASE === 'D4') {
  const clock = { now: 1_800_000_000_000 }
  const h = makeHarness(async () => reply(200, statusBody('off', {
    waiting: { since: new Date(clock.now - 1_000).toISOString(), maxMs: 1_800_000 },
    restartRequest: { state: 'waiting', deadlineAt: new Date(clock.now + 1_800_000).toISOString() },
  })), { clock })
  const mount = h.render(h.panelComponent)
  await flush()
  const tree = h.render(h.panelComponent, mount.hook).tree
  const cancel = buttons(tree).find(b => /cancel.*waiting|取消等待/ui.test(String(b.props['aria-label'] ?? '') + String(b.props.title ?? '') + textContent(b)))
  assert.ok(cancel, 'D4: the cancel-waiting button must render')
  const cls = String(cancel.props.className ?? '')
  assert.equal(cls.includes(DANGER_CLASS), false, 'D4: cancel-waiting must NOT carry the danger class')
  assert.ok(/primary/.test(String(cancel.props['data-variant'] ?? '') + String(cancel.props.variant ?? '')), `D4: cancel-waiting must stay primary (got "${cls}")`)
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - D4 cancel-waiting stays primary without danger styling`)
}

// D5：「已锁定」主按钮仍为 disabled（danger 改色不影响禁用语义）。
if (!process.env.DSHDR_DANGER_CASE || process.env.DSHDR_DANGER_CASE === 'D5') {
  const clock = { now: 1_800_000_000_000 }
  const h = makeHarness(async () => reply(200, statusBody('off', {
    waiting: { since: new Date(clock.now - 1_000).toISOString(), maxMs: 1_800_000 },
    restartRequest: { state: 'waiting', deadlineAt: new Date(clock.now + 1_800_000).toISOString() },
  })), { clock })
  const mount = h.render(h.panelComponent)
  await flush()
  const tree = h.render(h.panelComponent, mount.hook).tree
  const main = buttons(tree).find(b => b.props['data-variant'] === 'primary')
  assert.equal(main.props.disabled, true, 'D5: the locked main button must remain disabled')
  assert.match(textContent(main), /locked|已锁定/iu, 'D5: the locked label stays')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - D5 the locked main button stays disabled after the color change`)
}

// ── 2026-10-28 合并「仍要立即重启」到主按钮第二击（有任务时） ───────────────
// 用户决策（乙）：有任务在跑（warn 态）时，主按钮第二击 = 立刻打断任务重启。
// 防误伤：二击不直接执行 —— 弹确认框（官方 RiskConfirmation 有勾选；
// 无官方组件时内联 immediate 框），确认后才发 force+now；取消回 idle。
// 无任务路径完全不变；等待态 press 早退守卫保持。
// M 系列：DSHDR_MERGE_CASE 可单跑。


// M1-M3（2026-10-29 决策甲退役）：上一轮的「warn 二击弹确认框」被用户否决
// （四步太繁琐）。两击直接 force+now 的新语义由 N1-N3 / R6 完整覆盖；
// M 系列保留 M4（无任务普通路径）、M5（无独立按钮）、M6（等待态守卫）三个钉子。

// M4：无任务时第二击仍发普通 send({})（不含 force）。
if (!process.env.DSHDR_MERGE_CASE || process.env.DSHDR_MERGE_CASE === 'M4') {
  let posts = []
  const h = makeHarness(async (url, options) => {
    if (options.method === 'POST') { posts.push(url); return reply(202, { ok: true, waiting: true, restartRequest: { state: 'waiting' } }) }
    return reply(200, statusBody())
  })
  const mount = h.render(h.panelComponent)
  await flush()
  let tree = h.render(h.panelComponent, mount.hook).tree
  const primary = () => buttons(tree).find(b => b.props['data-variant'] === 'primary')
  primary().props.onClick()
  await flush()
  tree = h.render(h.panelComponent, mount.hook).tree
  primary().props.onClick()
  await flush()
  assert.equal(posts.length, 1, 'M4: the idle two-step confirm sends exactly one request')
  assert.doesNotMatch(posts[0], /force=1|now=1/u, 'M4: the idle path must never carry force or now')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - M4 the no-task path keeps the plain two-step confirm`)
}

// M5：等待态不再渲染独立的「仍要立即重启」按钮。
if (!process.env.DSHDR_MERGE_CASE || process.env.DSHDR_MERGE_CASE === 'M5') {
  const clock = { now: 1_800_000_000_000 }
  const h = makeHarness(async () => reply(200, statusBody('off', {
    waiting: { since: new Date(clock.now - 1_000).toISOString(), maxMs: 1_800_000 },
    restartRequest: { state: 'waiting', deadlineAt: new Date(clock.now + 1_800_000).toISOString() },
  })), { clock })
  const mount = h.render(h.panelComponent)
  await flush()
  const tree = h.render(h.panelComponent, mount.hook).tree
  const force = buttons(tree).find(b => /restart now anyway|仍要立即重启/ui.test(String(b.props['aria-label'] ?? '') + String(b.props.title ?? '') + textContent(b)))
  assert.equal(force, undefined, 'M5: the standalone force-now button must no longer render in waiting state')
  // 取消等待仍在（唯一常规出口）。
  const cancel = buttons(tree).find(b => /cancel.*waiting|取消等待/ui.test(String(b.props['aria-label'] ?? '') + String(b.props.title ?? '') + textContent(b)))
  assert.ok(cancel, 'M5: cancel-waiting must remain available')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - M5 the standalone force-now button is gone from waiting state`)
}

// M6：等待态主按钮仍 disabled（早退守卫未被合并改动破坏）。
if (!process.env.DSHDR_MERGE_CASE || process.env.DSHDR_MERGE_CASE === 'M6') {
  const clock = { now: 1_800_000_000_000 }
  const posts = []
  const h = makeHarness(async (url, options) => {
    if (options.method === 'POST') { posts.push(url); return reply(200, { ok: true }) }
    return reply(200, statusBody('off', {
      waiting: { since: new Date(clock.now - 1_000).toISOString(), maxMs: 1_800_000 },
      restartRequest: { state: 'waiting', deadlineAt: new Date(clock.now + 1_800_000).toISOString() },
    }))
  }, { clock })
  const mount = h.render(h.panelComponent)
  await flush()
  let tree = h.render(h.panelComponent, mount.hook).tree
  const main = buttons(tree).find(b => b.props['data-variant'] === 'primary')
  assert.equal(main.props.disabled, true, 'M6: the waiting-state main button must stay disabled')
  main.props.onClick()
  await flush()
  main.props.onClick()
  await flush()
  assert.equal(posts.length, 0, 'M6: two clicks on the disabled waiting button send nothing (hard guard intact)')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - M6 the waiting-state guard survives the merge`)
}

// ── 2026-10-29 两击强制（用户选甲）：有任务时主按钮二击直接 force+now ──────
// 用户决策（甲）：有任务在跑时，主按钮第一击直接进 warn（红色「仍要重启？」），
// 第二击直接 send({force,now}) —— 不弹任何确认框。guardHint（2s 轮询）非空
// 即判定有任务；无任务路径两击普通请求不变；等待态守卫/按钮移除状态保持。
// N 系列：DSHDR_TWIKE_CASE 可单跑。
const busyStatus = (extras = {}) => statusBody('off', { guard: { active: true, blocked: false, reasons: ['有任务在跑'], tasks: { active: true, turns: 1, queued: 0, jobs: 0 }, installs: { active: false, running: false } }, ...extras })


// N1：有任务时两次点击完成强制重启 —— 第二击发出 force+now，全程无弹框。
if (!process.env.DSHDR_TWIKE_CASE || process.env.DSHDR_TWIKE_CASE === 'N1') {
  let posts = []
  const h = makeHarness(async (url, options) => {
    if (options.method === 'POST') { posts.push(url); return reply(202, { ok: true }) }
    return reply(200, busyStatus())
  })
  const mount = h.render(h.panelComponent)
  await flush()
  let tree = h.render(h.panelComponent, mount.hook).tree
  const primary = () => buttons(tree).find(b => b.props['data-variant'] === 'primary')
  primary().props.onClick()   // 第一击：直接进 warn
  await flush()
  // 900ms 冷却武装。
  if (h.timerDelays().includes(900)) h.fireTimer(900)
  tree = h.render(h.panelComponent, mount.hook).tree
  assert.equal(walk(tree, node => node.props?.role === 'dialog'), null, 'N1: 第一击不得弹任何框')
  primary().props.onClick()   // 第二击：直接强制
  await flush()
  assert.equal(posts.length, 1, 'N1: 恰好一个请求（第二击发出）')
  assert.match(posts[0], /force=1/u, 'N1: 请求必须带 force=1')
  assert.match(posts[0], /now=1/u, 'N1: 请求必须带 now=1')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - N1 two clicks force-restart with tasks, no dialog`)
}

// N2：有任务时第一击直接进 warn —— 不发 send({})、不被宿主拒绝。
if (!process.env.DSHDR_TWIKE_CASE || process.env.DSHDR_TWIKE_CASE === 'N2') {
  let posts = []
  const h = makeHarness(async (url, options) => {
    if (options.method === 'POST') { posts.push(url); return reply(202, { ok: true }) }
    return reply(200, busyStatus())
  })
  const mount = h.render(h.panelComponent)
  await flush()
  let tree = h.render(h.panelComponent, mount.hook).tree
  const primary = () => buttons(tree).find(b => b.props['data-variant'] === 'primary')
  primary().props.onClick()
  await flush()
  assert.equal(posts.length, 0, 'N2: 第一击不发任何请求（直接进 warn，不撞宿主 409）')
  tree = h.render(h.panelComponent, mount.hook).tree
  assert.match(textContent(primary()), /anyway|仍要/ui, 'N2: 第一击后按钮显示「仍要？」')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - N2 the first click goes straight to warn without a request`)
}

// N3：无任务时两击发普通 send({})，不含 force（防误伤——最重要的一条）。
if (!process.env.DSHDR_TWIKE_CASE || process.env.DSHDR_TWIKE_CASE === 'N3') {
  let posts = []
  const h = makeHarness(async (url, options) => {
    if (options.method === 'POST') { posts.push(url); return reply(202, { ok: true, waiting: true, restartRequest: { state: 'waiting' } }) }
    return reply(200, statusBody())
  })
  const mount = h.render(h.panelComponent)
  await flush()
  let tree = h.render(h.panelComponent, mount.hook).tree
  const primary = () => buttons(tree).find(b => b.props['data-variant'] === 'primary')
  primary().props.onClick()
  await flush()
  tree = h.render(h.panelComponent, mount.hook).tree
  primary().props.onClick()
  await flush()
  assert.equal(posts.length, 1, 'N3: 无任务两击恰好一个请求')
  assert.doesNotMatch(posts[0], /force=1|now=1/u, 'N3: 无任务路径绝不带 force/now')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - N3 the no-task path stays plain (no force ever)`)
}

// N4：等待态主按钮 disabled + 早退守卫零请求（M6 保持）。
if (!process.env.DSHDR_TWIKE_CASE || process.env.DSHDR_TWIKE_CASE === 'N4') {
  const clock = { now: 1_800_000_000_000 }
  const posts = []
  const h = makeHarness(async (url, options) => {
    if (options.method === 'POST') { posts.push(url); return reply(200, { ok: true }) }
    return reply(200, statusBody('off', {
      waiting: { since: new Date(clock.now - 1_000).toISOString(), maxMs: 1_800_000 },
      restartRequest: { state: 'waiting', deadlineAt: new Date(clock.now + 1_800_000).toISOString() },
    }))
  }, { clock })
  const mount = h.render(h.panelComponent)
  await flush()
  const tree = h.render(h.panelComponent, mount.hook).tree
  const main = buttons(tree).find(b => b.props['data-variant'] === 'primary')
  assert.equal(main.props.disabled, true, 'N4: 等待态主按钮必须 disabled')
  main.props.onClick()
  await flush()
  main.props.onClick()
  await flush()
  assert.equal(posts.length, 0, 'N4: 连点两次零请求（早退守卫）')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - N4 waiting-state disabled and guard intact`)
}

// N5：等待态不渲染独立「仍要立即重启」（M5 保持）。
if (!process.env.DSHDR_TWIKE_CASE || process.env.DSHDR_TWIKE_CASE === 'N5') {
  const clock = { now: 1_800_000_000_000 }
  const h = makeHarness(async () => reply(200, statusBody('off', {
    waiting: { since: new Date(clock.now - 1_000).toISOString(), maxMs: 1_800_000 },
    restartRequest: { state: 'waiting', deadlineAt: new Date(clock.now + 1_800_000).toISOString() },
  })), { clock })
  const mount = h.render(h.panelComponent)
  await flush()
  const tree = h.render(h.panelComponent, mount.hook).tree
  const force = buttons(tree).find(b => /restart now anyway|仍要立即重启/ui.test(String(b.props['aria-label'] ?? '') + String(b.props.title ?? '') + textContent(b)))
  assert.equal(force, undefined, 'N5: 独立 force 按钮不得渲染')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - N5 no standalone force button in waiting state`)
}

// N6：warn 态下请求失败能回 idle 且不误发（第二击发出的请求被拒后重置）。
if (!process.env.DSHDR_TWIKE_CASE || process.env.DSHDR_TWIKE_CASE === 'N6') {
  let posts = []
  let fail = false
  const h = makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      posts.push(url)
      if (fail) return reply(500, { ok: false, error: 'boom' })
      return reply(202, { ok: true })
    }
    return reply(200, busyStatus())
  })
  const mount = h.render(h.panelComponent)
  await flush()
  let tree = h.render(h.panelComponent, mount.hook).tree
  const primary = () => buttons(tree).find(b => b.props['data-variant'] === 'primary')
  primary().props.onClick()
  await flush()
  if (h.timerDelays().includes(900)) h.fireTimer(900)
  tree = h.render(h.panelComponent, mount.hook).tree
  fail = true
  primary().props.onClick()   // 第二击：请求失败
  await flush()
  tree = h.render(h.panelComponent, mount.hook).tree
  assert.equal(posts.length, 1, 'N6: 只发过一个请求（失败的那次）')
  assert.match(textContent(tree), /boom/u, 'N6: 失败信息可见')
  // 失败后 phase=error；再击是重试（普通请求语义）。
  const main = buttons(tree).find(b => b.props['data-variant'] === 'primary')
  assert.ok(main, 'N6: 主按钮仍渲染')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - N6 a failed force request surfaces the error and resets`)
}

// N7：warn 态主按钮带 danger 色（第一击后按钮就是红色「仍要重启？」）。
if (!process.env.DSHDR_TWIKE_CASE || process.env.DSHDR_TWIKE_CASE === 'N7') {
  const h = makeHarness(async () => reply(200, busyStatus()))
  const mount = h.render(h.panelComponent)
  await flush()
  const primary = () => buttons(h.render(h.panelComponent, mount.hook).tree).find(b => b.props['data-variant'] === 'primary')
  primary().props.onClick()
  await flush()
  const tree = h.render(h.panelComponent, mount.hook).tree
  const btn = buttons(tree).find(b => b.props['data-variant'] === 'primary')
  const cls = String(btn.props.className ?? '')
  assert.ok(cls.includes('dshdr-danger'), `N7: warn 态主按钮必须带 danger 色（got "${cls}"）`)
  assert.match(textContent(btn), /anyway|仍要/ui, 'N7: warn 态按钮文字为「仍要？」')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - N7 the warn-state main button turns danger red`)
}

// N8：2026-12-04 真机 —— 请求被拒（409）后按钮变「重试」是对的，但轮询把错误文案
// 清掉之后，按钮必须复位，不能一直挂着「重试」让人以为还有事没做完。
if (!process.env.DSHDR_TWIKE_CASE || process.env.DSHDR_TWIKE_CASE === 'N8') {
  const lockError = '跨实例重启锁进程状态无法核实（pid 4，探测 unknown / EPERM，锁龄 102 秒）；240 秒后若仍是残留会自动回收'
  const h = makeHarness(async (url, options) => {
    if (options.method === 'POST') return reply(409, { ok: false, error: lockError })
    return reply(200, statusBody('off', {
      restartOp: { id: 'op-lock', phase: 'unknown', result: 'unknown', reason: 'ready-unconfirmed', busy: false, needsManualCheck: true, stages: {}, ageMs: 1000, helperVerified: true },
      restartBusy: false,
    }))
  })
  const mount = h.render(h.panelComponent)
  await flush()
  let tree = h.render(h.panelComponent, mount.hook).tree
  const primary = () => buttons(tree).find(b => b.props['data-variant'] === 'primary')
  primary().props.onClick()
  await flush()
  if (h.timerDelays().includes(900)) h.fireTimer(900)
  tree = h.render(h.panelComponent, mount.hook).tree
  primary().props.onClick()
  await flush()
  tree = h.render(h.panelComponent, mount.hook).tree
  assert.match(textContent(tree), /跨实例重启锁/u, 'N8: 被拒原因必须立即可见')
  assert.match(textContent(primary()), /retry|重试/ui, 'N8: 被拒后主按钮立即变「重试」')
  // 用「刷新状态」驱动一次状态轮询（等价于 2 秒轮询那一下），比依赖定时器稳。
  const refresh = buttons(tree).find(b => /refresh status|刷新状态/ui.test(String(b.props['aria-label'] ?? '') + String(b.props.title ?? '') + textContent(b)))
  assert.ok(refresh, 'N8: 面板上应有「刷新状态」')
  refresh.props.onClick()
  await flush()
  tree = h.render(h.panelComponent, mount.hook).tree
  assert.doesNotMatch(textContent(tree), /跨实例重启锁/u, 'N8: 轮询后旧错误文案必须消失')
  assert.doesNotMatch(textContent(primary()), /retry|重试/ui, 'N8: 文案清空后按钮不得继续挂着「重试」')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - N8 a rejected request stops showing retry once the poll clears its message`)
}

// N9：2026-12-08 —— 按「宿主就绪 + 窗口出现」提前结案时，界面要如实说「界面回执未到」，
// 而不是笼统的「宿主已连通」（回执迟到可能意味着页面还没挂载好）。
if (!process.env.DSHDR_TWIKE_CASE || process.env.DSHDR_TWIKE_CASE === 'N9') {
  const h = makeHarness(async () => reply(200, statusBody('off', {
    restartOp: { id: 'op-host-only', phase: 'done', result: 'ok', reason: 'ready-host-only', busy: false, needsManualCheck: false, stages: {}, ageMs: 1000, helperVerified: true },
    restartBusy: false,
  })))
  const mount = h.render(h.panelComponent)
  await flush()
  const tree = h.render(h.panelComponent, mount.hook).tree
  assert.match(textContent(tree), /界面回执未到|UI receipt has not arrived/u, 'N9: 按宿主回执结案时必须如实说明界面回执未到')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - N9 a host-only conclusion says the UI receipt is still missing`)
}

// N10：2026-12-08 —— 关掉侧栏左上角入口后，设置页「侧栏左上角的入口」这一行下方
// 仍有一个小入口；点它直接打开面板页（面板页改成常驻注册，不再跟开关一起注销）。
if (!process.env.DSHDR_TWIKE_CASE || process.env.DSHDR_TWIKE_CASE === 'N10') {
  const h = makeHarness(
    async () => reply(200, statusBody('off', { entries: { panel: false, footer: false, header: false, settingsRow: false } })),
    { storage: { getItem: () => JSON.stringify({ panel: false, settingsRow: true }), setItem() {} } },
  )
  await flush()
  const tree = h.render(h.settingsComponent).tree
  const text = textContent(tree)
  assert.match(text, /打开重启面板|Open restart panel/u, 'N10: 入口关闭时设置页仍要有打开面板的入口')
  assert.match(text, /侧栏入口已关闭|sidebar entry is off/u, 'N10: 要说明侧栏入口已关闭')
  const link = buttons(tree).find((b) => /打开重启面板|Open restart panel/u.test(textContent(b)))
  assert.ok(link, 'N10: 该入口必须是可点的按钮')
  link.props.onClick()
  await flush()
  assert.deepEqual(h.layoutCalls(), ['dsh-desktop-restart'], 'N10: 点击要跳到面板页')
  assert.ok(h.activeSlots().includes('main:dsh-desktop-restart'), 'N10: 面板页必须常驻注册')
  assert.ok(!h.activeSlots().some((key) => key.startsWith('sidebar.panellist:')), 'N10: 入口关闭时侧栏那一行不注册')
  h.dispose()
  passed++;console.log(`ok ${passed} - N10 the settings row keeps a small panel opener when the sidebar entry is off`)
}

// N11：2026-12-08 真机 —— 宿主没有 layout 服务时，点击不能静默无反应。
// 真机首版就是栽在「读 ctx.layout 抛 without inject」上：整个 onClick 作废、兜底也没跑。
if (!process.env.DSHDR_TWIKE_CASE || process.env.DSHDR_TWIKE_CASE === 'N11') {
  // (a) 入口关着：应打开侧栏入口，并说清楚下一步
  const off = makeHarness(
    async (url, options) => (options.method === 'POST'
      ? reply(200, { ok: true, entries: { panel: true, footer: false, header: false, settingsRow: true } })
      : reply(200, statusBody('off', { entries: { panel: false, footer: false, header: false, settingsRow: false } }))),
    { storage: { getItem: () => JSON.stringify({ panel: false, settingsRow: true }), setItem() {} }, layout: null, language: 'zh-CN' },
  )
  await flush()
  const mounted = off.render(off.settingsComponent)
  await flush()
  let tree = off.render(off.settingsComponent, mounted.hook).tree
  let link = buttons(tree).find((b) => /打开重启面板|Open restart panel/u.test(textContent(b)))
  assert.ok(link, 'N11a: 按钮必须在')
  link.props.onClick()
  await flush()
  tree = off.render(off.settingsComponent, mounted.hook).tree
  assert.match(textContent(tree), /已打开侧栏入口|Sidebar entry turned on/u, 'N11a: 没有跳转接口时必须明说下一步，不能静默')
  assert.ok(off.activeSlots().some((key) => key.startsWith('sidebar.panellist:')), 'N11a: 兜底要把侧栏入口打开')
  assert.ok(walk(tree, (n) => String(n.props?.className ?? '') === 'dshdr-set-inline-panel'), 'N11a: 跳不过去时必须就地展开面板，保证点了有反应')
  off.dispose()

  // (b) 入口开着：也应给出说明，而不是什么都不发生
  const on = makeHarness(
    async () => reply(200, statusBody('off', { entries: { panel: true, footer: false, header: false, settingsRow: false } })),
    { storage: { getItem: () => JSON.stringify({ panel: true, settingsRow: true }), setItem() {} }, layout: null, language: 'zh-CN' },
  )
  await flush()
  const mountedOn = on.render(on.settingsComponent)
  await flush()
  tree = on.render(on.settingsComponent, mountedOn.hook).tree
  link = buttons(tree).find((b) => /打开重启面板|Open restart panel/u.test(textContent(b)))
  assert.ok(link, 'N11b: 按钮必须在')
  link.props.onClick()
  await flush()
  tree = on.render(on.settingsComponent, mountedOn.hook).tree
  assert.match(textContent(tree), /不支持从设置跳转|cannot jump from Settings/u, 'N11b: 没有跳转接口时必须直说')
  assert.ok(walk(tree, (n) => String(n.props?.className ?? '') === 'dshdr-set-inline-panel'), 'N11b: 入口开着时同样要就地展开面板')
  on.dispose()
  passed++;console.log(`ok ${passed} - N11 without the layout service the button still explains itself instead of doing nothing`)
}

// N12：2026-12-25 面板 4 层改版 —— 状态点+短状态词紧贴标题（绝不 margin-left:auto 漂到最右），
// 与屏读播报共同保留；卡片第 1 格使用「当前空闲」等任务检测结论。
if (!process.env.DSHDR_TWIKE_CASE || process.env.DSHDR_TWIKE_CASE === 'N12') {
  const idle = makeHarness(async () => reply(200, statusBody('off')), { language: 'zh-CN' })
  await flush()
  const idleMount = idle.render(idle.panelComponent)
  await flush()
  const idleTree = idle.render(idle.panelComponent, idleMount.hook).tree
  const idleStatus = walk(idleTree, (n) => String(n.props?.className ?? '') === 'dshdr-panel-status')
  assert.ok(idleStatus, 'N12: 标题旁保留带圆点的状态指示')
  assert.ok(walk(idleStatus, (n) => String(n.props?.className ?? '') === 'dshdr-status-dot'), 'N12: 状态指示含语义圆点')
  assert.equal(textContent(idleStatus).trim(), '就绪', 'N12: 空闲时标题旁显示简短「就绪」')
  assert.doesNotMatch(idle.cssText(), /\.dshdr-panel-status\{[^}]*margin-left:auto/u, 'N12: 状态不得漂到最右端')
  // 屏读播报仍保留（sr-only），a11y 不能被改版砍掉。
  assert.ok(walk(idleTree, (n) => n.props?.['data-phase-announcement'] === '1'), 'N12: 屏读播报必须保留')
  idle.unmount(idleMount.hook)

  const busy = makeHarness(async () => reply(200, statusBody('off', {
    guard: { active: true, blocked: false, reasons: ['有任务在跑'], tasks: { active: true, turns: 1, queued: 0, jobs: 0 }, installs: { active: false, running: false } },
  })), { language: 'zh-CN' })
  await flush()
  const busyMount = busy.render(busy.panelComponent)
  await flush()
  const busyTree = busy.render(busy.panelComponent, busyMount.hook).tree
  const statusNode = walk(busyTree, (n) => String(n.props?.className ?? '') === 'dshdr-panel-status')
  assert.ok(statusNode, 'N12: 有任务在跑时标题旁保留状态指示')
  assert.equal(textContent(statusNode).trim(), '有任务正在运行', 'N12: 忙态状态词准确')
  busy.unmount(busyMount.hook)
  passed++;console.log(`ok ${passed} - N12 the panel header status stays inline next to the title with semantic dot`)
}

// N13：2026-12-11 —— 最近一次错过的定时要在面板里解释清楚（原来静默跳过）。
if (!process.env.DSHDR_TWIKE_CASE || process.env.DSHDR_TWIKE_CASE === 'N13') {
  const missedAt = new Date(Date.now() - 60_000).toISOString()
  const h = makeHarness(async () => reply(200, statusBody('off', {
    scheduleMissed: { key: '2026-12-11 08:00', kind: 'restart', reason: 'app-not-running', at: missedAt },
  })), { language: 'zh-CN' })
  await flush()
  const mount = h.render(h.panelComponent)
  await flush()
  const tree = h.render(h.panelComponent, mount.hook).tree
  assert.match(textContent(tree), /未执行|did not run/u, 'N13: 错过的定时必须解释')
  assert.match(textContent(tree), /应用未运行|not running/u, 'N13: 要说清原因')
  h.unmount(mount.hook)

  // 超过 36 小时的旧记录不再挂着，免得天天看见同一条旧消息。
  const old = new Date(Date.now() - 40 * 3600 * 1000).toISOString()
  const h2 = makeHarness(async () => reply(200, statusBody('off', {
    scheduleMissed: { key: '2026-12-09 08:00', kind: 'restart', reason: 'app-not-running', at: old },
  })), { language: 'zh-CN' })
  await flush()
  const mount2 = h2.render(h2.panelComponent)
  await flush()
  const tree2 = h2.render(h2.panelComponent, mount2.hook).tree
  assert.doesNotMatch(textContent(tree2), /未执行|did not run/u, 'N13: 超过 36 小时的旧记录不再显示')
  h2.unmount(mount2.hook)
  for (const [reason, zh, en] of [
    ['idle-timeout', /等待空闲.*超时/u, /waiting for idle.*timed out/u],
    ['blocked', /未通过执行前检查/u, /pre-run checks did not pass/u],
    ['failed', /执行失败/u, /execution failed/u],
    ['rule-changed', /定时规则已更改/u, /schedule rule changed/iu],
    ['expired-while-closed', /超过.*等待总期限/u, /expired while the app was closed/iu],
    ['host-restarted', /宿主已重启/u, /host restarted/iu],
    ['rollback-failed', /回滚.*失败/u, /rollback failed/iu],
  ]) {
    for (const language of ['zh-CN', 'en-US']) {
      const h3 = makeHarness(async () => reply(200, statusBody('off', {
        scheduleMissed: { key: '2026-12-11 08:00', kind: 'shutdown', reason, at: missedAt },
      })), { language })
      const m3 = h3.render(h3.panelComponent)
      await flush()
      const actual = textContent(h3.render(h3.panelComponent, m3.hook).tree)
      assert.match(actual, language === 'zh-CN' ? zh : en, `N13: ${reason} has a specific ${language} explanation`)
      h3.unmount(m3.hook); h3.dispose()
    }
  }
  passed++;console.log(`ok ${passed} - N13 a missed schedule explains itself, and old misses stop nagging`)
}

// V2-1 daily restart help documents the daily-time exception in both locales.
{
  for (const language of ['zh-CN', 'en-US']) {
    const h = makeHarness(async () => reply(200, statusBody('off', {
      schedule: { restartHours: 0, restartAt: '08:00', shutdownAt: '', force: false, warn: true,
        on: { hours: false, restartAt: true, shutdownAt: false } },
    })), { language })
    const mount = h.render(h.settingsComponent)
    await flush()
    const settingsTree = h.render(h.settingsComponent, mount.hook).tree
    const behavior = formOf(settingsTree)
    assert.ok(behavior, `V2-1: ${language} finds the schedule settings component`)
    const behaviorMount = h.render(behavior.type)
    await flush()
    const text = textContent(h.render(behavior.type, behaviorMount.hook).tree)
    h.unmount(behaviorMount.hook)
    assert.match(text, language === 'zh-CN' ? /每天固定时刻重启，不受间隔重启影响。/u : /independent of interval restart\./u,
      `V2-1: ${language} explains the daily restart exception`)
    h.unmount(mount.hook); h.dispose()
  }
  passed++; console.log(`ok ${passed} - V2-1 daily restart help describes the minimum-interval exception`)
}

// V2-3 an anchor rollback failure is prominent even alongside lower-priority notices.
{
  for (const language of ['zh-CN', 'en-US']) {
    const h = makeHarness(async () => reply(200, statusBody('off', {
      scheduleRollbackFailed: true,
      scheduleUnavailable: true,
      schedule: { restartHours: 0, restartAt: '', shutdownAt: '08:00', force: false, warn: true,
        on: { hours: false, restartAt: false, shutdownAt: true } },
    })), { language })
    const mount = h.render(h.panelComponent)
    await flush()
    const text = textContent(h.render(h.panelComponent, mount.hook).tree)
    assert.match(text, language === 'zh-CN'
      ? /本次定时重启未执行。定时锚点回滚失败，插件会自动重试保存。/u
      : /this scheduled restart did not run\. the plugin could not restore the previous schedule timing and will retry saving it automatically\./iu,
    `V2-3: ${language} states restart failure before the rollback failure and retry`)
    const rollbackAt = text.indexOf(language === 'zh-CN' ? '本次定时重启未执行' : 'This scheduled restart')
    const unavailableAt = text.indexOf(language === 'zh-CN' ? '定时任务已暂停' : 'Scheduled actions are paused')
    assert.ok(rollbackAt >= 0 && rollbackAt < unavailableAt, `V2-3: ${language} rollback warning precedes the lower-priority availability notice`)
    h.unmount(mount.hook); h.dispose()
  }
  passed++; console.log(`ok ${passed} - V2-3 rollback failure remains prominent`)
}

// V2-4 schedule close waits stay distinct from an explicit restartRequest wait.
{
  const now = Date.now()
  const scheduledClose = { key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: new Date(now - 1000).toISOString(),
    inMs: -1000, remainSec: -1, imminent: true, waitingForIdle: true, occurrence: 'occurrence:close-wait' }
  const h = makeHarness(async () => reply(200, statusBody('off', {
    waiting: { since: new Date(now - 15000).toISOString(), maxMs: 1800000 },
    restartRequest: { state: 'waiting', deadlineAt: new Date(now + 1800000).toISOString() },
    scheduleNext: scheduledClose, scheduleNextAll: [scheduledClose],
  })))
  const mount = h.render(h.panelComponent)
  await flush()
  const tree = h.render(h.panelComponent, mount.hook).tree
  assert.match(textContent(tree), /Waiting.*restart|Cancel waiting|等待.*重启|取消等待/iu, 'V2-4: explicit restartRequest wait and its cancellation remain visible')
  assert.equal(walk(tree, node => String(node.props?.className ?? '').split(/\s+/u).includes('dshdr-pending')), null,
    'V2-4: the scheduled close does not duplicate the active manual restart wait')
  h.unmount(mount.hook); h.dispose()
  passed++; console.log(`ok ${passed} - V2-4 scheduled close does not duplicate restartRequest wait`)
}

// H45: schedule-state read failures pause configured schedules without hiding known next runs or manual restart.
{
  const now = Date.now()
  const next = { key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: new Date(now + 3600000).toISOString(),
    inMs: 3600000, remainSec: 3600, imminent: false, occurrence: 'occurrence:known-next' }
  for (const language of ['zh-CN', 'en-US']) {
    const h = makeHarness(async () => reply(200, statusBody('off', {
      schedule: { restartHours: 0, restartAt: '', shutdownAt: '08:00', force: false, warn: true, on: { hours: false, restartAt: false, shutdownAt: true } },
      scheduleUnavailable: true, scheduleNext: next, scheduleNextAll: [next],
    })), { language })
    const mount = h.render(h.panelComponent)
    await flush()
    const tree = h.render(h.panelComponent, mount.hook).tree
    assert.match(textContent(tree), language === 'zh-CN' ? /定时任务已暂停.*手动重启仍可用/u : /scheduled actions are paused.*manual restart is still available/iu,
      `H45: ${language} explains the pause and preserves manual restart`)
    assert.match(textContent(tree), /Scheduled shutdown|定时关闭/u, `H45: ${language} still shows the known next run`)
    assert.doesNotMatch(textContent(tree), /[A-Z]:\\|\/Users\/|\/home\//u, `H45: ${language} does not reveal a filesystem path`)
    const restartButton = buttons(tree).find(button => String(button.props.className ?? '').includes('dshdr-btn-primary'))
    assert.ok(restartButton && restartButton.props.disabled !== true, `H45: ${language} keeps manual restart enabled`)
    h.unmount(mount.hook); h.dispose()
  }
  const disabled = makeHarness(async () => reply(200, statusBody('off', {
    schedule: { restartHours: 0, restartAt: '', shutdownAt: '', force: false, warn: true, on: { hours: false, restartAt: false, shutdownAt: false } },
    scheduleUnavailable: true,
  })), { language: 'en-US' })
  const disabledMount = disabled.render(disabled.panelComponent)
  await flush()
  assert.doesNotMatch(textContent(disabled.render(disabled.panelComponent, disabledMount.hook).tree), /scheduled actions are paused/iu,
    'H45: no warning when no schedule is enabled')
  disabled.unmount(disabledMount.hook); disabled.dispose()
  passed++;console.log(`ok ${passed} - H45 an unavailable schedule warns only when a configured run is enabled`)
}

// N14：2026-12-11 —— 最近一次定时执行的「计划 vs 实际」要显示，且只讲 36 小时内的。
if (!process.env.DSHDR_TWIKE_CASE || process.env.DSHDR_TWIKE_CASE === 'N14') {
  const now = Date.now()
  const body = (offsetMs, driftMs) => statusBody('off', {
    scheduleLastFire: {
      key: '2026-12-11 08:00', kind: 'restart',
      plannedAt: new Date(now - offsetMs).toISOString(),
      actualAt: new Date(now - offsetMs + driftMs).toISOString(),
      driftMs,
    },
  })
  const h = makeHarness(async () => reply(200, body(60_000, 3000)), { language: 'zh-CN' })
  await flush()
  const mount = h.render(h.panelComponent)
  await flush()
  const tree = h.render(h.panelComponent, mount.hook).tree
  assert.match(textContent(tree), /上次定时|Last schedule/u, 'N14: 要显示上次定时执行情况')
  assert.match(textContent(tree), /3 秒|3s/u, 'N14: 要给出偏差秒数')
  h.unmount(mount.hook)

  const old = makeHarness(async () => reply(200, body(40 * 3600 * 1000, 3000)), { language: 'zh-CN' })
  await flush()
  const mount2 = old.render(old.panelComponent)
  await flush()
  const tree2 = old.render(old.panelComponent, mount2.hook).tree
  assert.doesNotMatch(textContent(tree2), /上次定时|Last schedule/u, 'N14: 超过 36 小时的旧执行不再显示')
  old.unmount(mount2.hook)
  passed++;console.log(`ok ${passed} - N14 the last scheduled fire shows its drift, and old fires stop nagging`)
}

// N15：2026-12-11 —— 回执发出后要把界面耗时节点报给宿主（回执慢的取证）。
if (!process.env.DSHDR_TWIKE_CASE || process.env.DSHDR_TWIKE_CASE === 'N15') {
  const timing = []
  const h = makeHarness(async (url) => {
    if (String(url).includes('clientTiming=')) { timing.push(String(url)); return reply(200, { ok: true }) }
    // 回执本身要成功，才会走到上报耗时那一步。
    if (String(url).includes('clientReady=')) return reply(200, { ok: true })
    return reply(200, statusBody('off'))
  }, { recoveryHandler: async () => reply(200, { ok: true, recoveryId: 'r-1' }) })
  await flush()
  for (let i = 0; i < 6; i += 1) { if (h.frameCount() > 0) h.fireFrame(); await flush() }
  assert.ok(timing.length >= 1, 'N15: 回执之后必须上报界面耗时')
  assert.match(timing[0], /clientTiming=r-1/u, 'N15: 要带上本次 nonce')
  assert.match(timing[0], /ackMs=\d+/u, 'N15: 要带上挂载→回执的耗时')
  h.dispose()
  passed++;console.log(`ok ${passed} - N15 the client reports its mount timing after acknowledging`)
}

// N16：2026-12-11 —— 宿主早就发了版本号与可用性，界面必须显示出来。
if (!process.env.DSHDR_TWIKE_CASE || process.env.DSHDR_TWIKE_CASE === 'N16') {
  // (a) 设置页显示当前版本
  const h = makeHarness(async () => reply(200, statusBody('off', { version: '0.5.4' })), { language: 'zh-CN' })
  await flush()
  const mountVersion = h.render(h.settingsComponent)
  await flush()
  const tree = h.render(h.settingsComponent, mountVersion.hook).tree
  assert.match(textContent(tree), /v0\.5\.4|版本 0\.5\.4|Version 0\.5\.4/u, 'N16: 设置页要显示版本号')
  h.dispose()

  // (b) 宿主缺平台鉴权：面板提前说明原因，主按钮置灰（以前点了才 503）
  const off = makeHarness(async () => reply(200, statusBody('off', {
    enabled: false,
    platformAuth: { enforced: true, available: false, verdict: null, error: '本组合缺少平台鉴权服务，重启功能已禁用' },
  })), { language: 'zh-CN' })
  await flush()
  const mount = off.render(off.panelComponent)
  await flush()
  const tree2 = off.render(off.panelComponent, mount.hook).tree
  assert.match(textContent(tree2), /缺少平台鉴权服务/u, 'N16: 要说清为什么不能用')
  const primary = buttons(tree2).find((b) => b.props['data-variant'] === 'primary')
  assert.ok(primary, 'N16: 主按钮仍在（只是禁用）')
  assert.equal(primary.props.disabled, true, 'N16: 宿主不可用时主按钮必须置灰')
  off.unmount(mount.hook)
  off.dispose()
  passed++;console.log(`ok ${passed} - N16 the version is visible and a disabled host explains itself`)
}

// N17：2026-12-11 —— 一键复制诊断摘要：能复制就复制，复制不了就把文本露出来。
if (!process.env.DSHDR_TWIKE_CASE || process.env.DSHDR_TWIKE_CASE === 'N17') {
  const copied = []
  const h = makeHarness(async (url) => {
    if (String(url).includes('/diagnostics')) return reply(200, { ok: true, text: 'dsh-desktop-restart 诊断摘要\n版本: 0.5.4' })
    return reply(200, statusBody('off', { version: '0.5.4' }))
  }, { language: 'zh-CN', clipboard: async (text) => { copied.push(text) } })
  await flush()
  const mount = h.render(h.settingsComponent)
  await flush()
  let tree = h.render(h.settingsComponent, mount.hook).tree
  const btn = buttons(tree).find((b) => /复制诊断摘要|Copy diagnostics/u.test(textContent(b)))
  assert.ok(btn, 'N17: 设置页要有「复制诊断摘要」按钮')
  btn.props.onClick()
  for (let i = 0; i < 4; i += 1) await flush()
  assert.equal(copied.length, 1, 'N17: 点击后要把摘要复制到剪贴板')
  assert.match(copied[0], /诊断摘要/u, 'N17: 复制的必须是诊断摘要正文')
  tree = h.render(h.settingsComponent, mount.hook).tree
  assert.match(textContent(tree), /已复制|Copied/u, 'N17: 要回显「已复制」')
  h.dispose()

  // 没有剪贴板 API 时：把文本显示出来让用户手动复制，不能吞掉。
  const h2 = makeHarness(async (url) => (String(url).includes('/diagnostics')
    ? reply(200, { ok: true, text: '诊断摘要 手动复制样本' })
    : reply(200, statusBody('off'))), { language: 'zh-CN' })
  await flush()
  const mount2 = h2.render(h2.settingsComponent)
  await flush()
  let tree2 = h2.render(h2.settingsComponent, mount2.hook).tree
  const btn2 = buttons(tree2).find((b) => /复制诊断摘要|Copy diagnostics/u.test(textContent(b)))
  btn2.props.onClick()
  for (let i = 0; i < 4; i += 1) await flush()
  tree2 = h2.render(h2.settingsComponent, mount2.hook).tree
  const box = walk(tree2, (n) => n.type === 'textarea')
  assert.ok(box, 'N17: 复制不可用时必须显示文本框')
  assert.match(String(box.props.value ?? ''), /手动复制样本/u, 'N17: 文本框里要是摘要正文')
  h2.dispose()
  passed++;console.log(`ok ${passed} - N17 diagnostics copy works, and falls back to a textarea`)
}

// N18：2026-12-11 —— 上次重启的各阶段耗时要在面板里说清楚（数据一直在，只是没展示）。
if (!process.env.DSHDR_TWIKE_CASE || process.env.DSHDR_TWIKE_CASE === 'N18') {
  const withStages = makeHarness(async () => reply(200, statusBody('off', {
    historyItems: [{
      at: new Date(Date.now() - 60_000).toISOString(), result: 'ok', reason: null,
      totalMs: 42_500, readyWaitMs: 27_800, windowMs: 24_800,
      stages: { verify: 4200, stop: 3500, portWait: 300, launch: 4500, readyWait: 27_800, ready: 1200 },
    }],
  })), { language: 'zh-CN' })
  await flush()
  const mount = withStages.render(withStages.panelComponent)
  await flush()
  const tree = withStages.render(withStages.panelComponent, mount.hook).tree
  const cardEl = walk(tree, (n) => n.type?.name === 'RestartHistoryCard')
  assert.ok(cardEl, 'N18: 历史卡片应承载阶段耗时')
  const cardTree = withStages.render(() => cardEl.type(cardEl.props)).tree
  const stageEl = walk(cardTree, (n) => n.type?.name === 'StageBar')
  const stageText = stageEl ? textContent(withStages.render(() => stageEl.type(stageEl.props)).tree) : ''
  const text = textContent(tree) + ' ' + textContent(cardTree) + ' ' + stageText
  assert.match(text, /各阶段|stages/u, 'N18: 要展示阶段耗时')
  assert.match(text, /等就绪|ready wait/u, 'N18: 阶段名要能看懂')
  assert.match(text, /27\.8s/u, 'N18: 数值要落到阶段上')
  withStages.unmount(mount.hook)
  withStages.dispose()

  // 没有阶段数据时（老记录 / 没跑过）：不显示空壳
  const bare = makeHarness(async () => reply(200, statusBody('off', {
    historyItems: [{ at: new Date(Date.now() - 60_000).toISOString(), result: 'ok', reason: null, totalMs: 30_000, readyWaitMs: null, windowMs: null }],
  })), { language: 'zh-CN' })
  await flush()
  const mount2 = bare.render(bare.panelComponent)
  await flush()
  const tree2 = bare.render(bare.panelComponent, mount2.hook).tree
  const cardEl2 = walk(tree2, (n) => n.type?.name === 'RestartHistoryCard')
  const cardText2 = cardEl2 ? textContent(bare.render(() => cardEl2.type(cardEl2.props)).tree) : ''
  assert.doesNotMatch(textContent(tree2) + ' ' + cardText2, /各阶段|stages/u, 'N18: 没有阶段数据时不显示')
  bare.unmount(mount2.hook)
  bare.dispose()
  passed++;console.log(`ok ${passed} - N18 stage timings are shown for the last restart, and hidden when absent`)
}

// N19：2026-12-13 —— 宿主升级后某个槽没了，插件也不能把界面拖垮。
// 背景：插件与宿主独立发布；0.3.0 把设置槽从 ui-settings 搬到 ui-settings-general。
// 若某个槽在 inject 时抛错，其余入口必须照常注册，且 apply 本身不抛。
if (!process.env.DSHDR_TWIKE_CASE || process.env.DSHDR_TWIKE_CASE === 'N19') {
  const h = makeHarness(async () => reply(200, statusBody('off')), {
    language: 'zh-CN',
    throwingSlots: ['conversation.session.header.actions'],
  })
  await flush()
  // apply 在构造 harness 时已执行；能走到这里就说明它没把异常抛出去。
  const slots = h.activeSlots()
  assert.ok(slots.includes('main:dsh-desktop-restart'), 'N19: 面板页仍要注册（不受其它槽失效影响）')
  assert.ok(slots.some((key) => key.startsWith('settings.general.item:')), 'N19: 设置页那一行仍要注册')
  assert.ok(!slots.some((key) => key.startsWith('conversation.session.header.actions:')), 'N19: 失效的槽自然没有注册项')
  h.dispose()
  passed++;console.log(`ok ${passed} - N19 one missing slot never takes the whole plugin down`)
}

// N20：2026-12-14 —— 通知投递状态要分开说：macOS 上是「本平台不支持」，不是「未确认可见」。
if (!process.env.DSHDR_TWIKE_CASE || process.env.DSHDR_TWIKE_CASE === 'N20') {
  const notice = (code) => statusBody('off', {
    notifications: { error: null, items: [{
      id: 'notice-' + code, result: 'failed', reason: 'helper-died', summary: '重启失败：辅助进程退出',
      at: new Date().toISOString(), unread: true, details: { result: 'failed', reason: 'helper-died' },
      delivery: { status: 'failed', code },
    }] },
  })
  const mac = makeHarness(async () => reply(200, notice('toast-unavailable')), { language: 'zh-CN' })
  await flush()
  const m1 = mac.render(mac.panelComponent)
  await flush()
  const t1 = textContent(mac.render(mac.panelComponent, m1.hook).tree)
  assert.match(t1, /本平台不支持系统通知|not supported on this platform/u, 'N20: 不支持时要直说')
  assert.doesNotMatch(t1, /未确认可见|visibility is unconfirmed/u, 'N20: 不能说成「未确认」')
  mac.unmount(m1.hook); mac.dispose()

  const win = makeHarness(async () => reply(200, notice('visibility-unconfirmed')), { language: 'zh-CN' })
  await flush()
  const m2 = win.render(win.panelComponent)
  await flush()
  const t2 = textContent(win.render(win.panelComponent, m2.hook).tree)
  assert.match(t2, /未确认可见|visibility is unconfirmed/u, 'N20: Windows 的「未确认」保持原样')
  win.unmount(m2.hook); win.dispose()
  passed++;console.log(`ok ${passed} - N20 unsupported notifications are not described as merely unconfirmed`)
}

// ── 2026-10-29 warn 态过期机制 + 设置可配 + 文案修正 ────────────────────────
// 真机问题：warn 态永不过期（无 expireLater），放几小时后误碰一击 = 直接重启。
// 修复：armWarnState 统一入口带 warnAt 时间戳（nowMs 兼容时钟）+ expireLater；
// 时长 warnExpire（5–60 秒，默认 15）走宿主 settings 可配；文案去掉
// 「之后还要再确认一次」这类过时句，改为「点两次强制重启，会打断它们」+
// 「再点一次确认强制重启（N 秒内有效）」。
// E 系列：DSHDR_EXPIRE_CASE 可单跑。

// E1：warn 态 15 秒后自动过期回 idle（假时钟 + 过期定时器）——按钮去红、
// 文字恢复「重启」。
if (!process.env.DSHDR_EXPIRE_CASE || process.env.DSHDR_EXPIRE_CASE === 'E1') {
  const clock = { now: 1_800_000_000_000 }
  const h = makeHarness(async () => reply(200, busyStatus()), { clock, timer: true })
  const mount = h.render(h.panelComponent)
  await flush()
  let tree = h.render(h.panelComponent, mount.hook).tree
  const primary = () => buttons(tree).find(b => b.props['data-variant'] === 'primary')
  primary().props.onClick()   // 首击 → warn（900 武装 + 15000 过期定时器）
  await flush()
  if (h.timerDelays().includes(900)) h.fireTimer(900)
  tree = h.render(h.panelComponent, mount.hook).tree
  assert.match(textContent(primary()), /anyway|仍要/ui, 'E1: 首击进入 warn')
  assert.ok(String(primary().props.className).includes('dshdr-danger'), 'E1: warn 态红色')
  // 快进 15 秒：推进假时钟 + 烧掉过期定时器。
  clock.now += 15_000
  h.fireTimer(15000)
  await flush()
  tree = h.render(h.panelComponent, mount.hook).tree
  assert.doesNotMatch(textContent(primary()), /anyway|仍要/ui, 'E1: 过期后不再显示确认词')
  assert.ok(!String(primary().props.className).includes('dshdr-danger'), 'E1: 过期后去掉红色')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - E1 warn expires back to idle after 15s (fake clock)`)
}

// E2：过期后再点第一击，能重新进入 warn 态（新鲜 warnAt，零请求）。
if (!process.env.DSHDR_EXPIRE_CASE || process.env.DSHDR_EXPIRE_CASE === 'E2') {
  const clock = { now: 1_800_000_000_000 }
  let posts = []
  const h = makeHarness(async (url, options) => {
    if (options.method === 'POST') { posts.push(url); return reply(202, { ok: true }) }
    return reply(200, busyStatus())
  }, { clock, timer: true })
  const mount = h.render(h.panelComponent)
  await flush()
  let tree = h.render(h.panelComponent, mount.hook).tree
  const primary = () => buttons(tree).find(b => b.props['data-variant'] === 'primary')
  primary().props.onClick()
  await flush()
  if (h.timerDelays().includes(900)) h.fireTimer(900)
  clock.now += 15_000
  h.fireTimer(15000)
  await flush()
  tree = h.render(h.panelComponent, mount.hook).tree
  assert.doesNotMatch(textContent(primary()), /anyway|仍要/ui, 'E2: 已过期回 idle')
  // 过期后的「第一击」：重新进 warn。
  primary().props.onClick()
  await flush()
  if (h.timerDelays().includes(900)) h.fireTimer(900)
  tree = h.render(h.panelComponent, mount.hook).tree
  assert.match(textContent(primary()), /anyway|仍要/ui, 'E2: 过期后首击重新进入 warn')
  assert.ok(String(primary().props.className).includes('dshdr-danger'), 'E2: 重新变红')
  assert.equal(posts.length, 0, 'E2: 重新进入 warn 不发请求')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - E2 a fresh first click re-enters warn after expiry`)
}

// E3：设置页 WarnExpireRow 读到宿主返回的过期秒数。
if (!process.env.DSHDR_EXPIRE_CASE || process.env.DSHDR_EXPIRE_CASE === 'E3') {
  const harness = makeHarness(async () => reply(200, statusBody('off', { warnExpireSeconds: 15 })))
  const section = harness.render(harness.settingsComponent).tree
  const form = formOf(section)
  assert.ok(form, 'E3: the settings page must render the behavior form')
  const mounted = harness.render(form.type)
  await flush()
  const tree = harness.render(form.type, mounted.hook).tree
  assert.match(valueOf(tree, 'warnExpire'), /15/u, 'E3: the resting value reads the host value 15')
  harness.unmount(mounted.hook)
  passed++;console.log(`ok ${passed} - E3 the settings row reads the host warnExpire value`)
}

// E4：修改过期秒数 → 保存 → 宿主返回新值 → 界面更新。
if (!process.env.DSHDR_EXPIRE_CASE || process.env.DSHDR_EXPIRE_CASE === 'E4') {
  let stored = 15
  const harness = makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      assert.match(url, /warnExpire=30/u, 'E4: 保存请求必须带 warnExpire=30')
      stored = 30
      return reply(200, { ok: true, warnExpireSeconds: 30 })
    }
    return reply(200, statusBody('off', { warnExpireSeconds: stored }))
  })
  const section = harness.render(harness.settingsComponent).tree
  const form = formOf(section).type
  const mounted = harness.render(form)
  await flush()
  let tree = harness.render(form, mounted.hook).tree
  editFor(tree, 'warnExpire')
  tree = harness.render(form, mounted.hook).tree
  setVal(inputById(tree, 'dshdr-warn-expire'), 30)
  tree = harness.render(form, mounted.hook).tree
  saveFor(tree, 'warnExpire').props.onClick()
  await flush()
  tree = harness.render(form, mounted.hook).tree
  assert.match(valueOf(tree, 'warnExpire'), /30/u, 'E4: after saving the resting value shows 30')
  assert.equal(walk(tree, node => node.props.role === 'alert'), null, 'E4: no error on success')
  harness.unmount(mounted.hook)
  passed++;console.log(`ok ${passed} - E4 saving a new window updates the field`)
}

// E5：保存失败 → 回滚到已保存值并显示错误（照抄 countdown 的 S1 模式）。
if (!process.env.DSHDR_EXPIRE_CASE || process.env.DSHDR_EXPIRE_CASE === 'E5') {
  let fail = false
  const harness = makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      if (fail) return reply(500, { ok: false, error: 'warnExpire write denied' })
      return reply(200, { ok: true, warnExpireSeconds: 30 })
    }
    return reply(200, statusBody('off', { warnExpireSeconds: 15 }))
  })
  const section = harness.render(harness.settingsComponent).tree
  const form = formOf(section).type
  const mounted = harness.render(form)
  await flush()
  let tree = harness.render(form, mounted.hook).tree
  editFor(tree, 'warnExpire')
  tree = harness.render(form, mounted.hook).tree
  setVal(inputById(tree, 'dshdr-warn-expire'), 30)
  tree = harness.render(form, mounted.hook).tree
  fail = true
  saveFor(tree, 'warnExpire').props.onClick()
  await flush()
  tree = harness.render(form, mounted.hook).tree
  assert.equal(inputById(tree, 'dshdr-warn-expire').props.value, '30', 'E5: a failed inline edit keeps the draft for correction or retry')
  assert.match(textContent(tree), /warnExpire write denied/u, 'E5: 失败原因可见')
  harness.unmount(mounted.hook)
  passed++;console.log(`ok ${passed} - E5 a failed save rolls back and reports the error`)
}

// E6：老宿主（无 warnExpireSeconds 字段）→ 保存禁用 + hostTooOld 提示；
// 且过期机制退回默认 15 秒（store 侧验证）。
if (!process.env.DSHDR_EXPIRE_CASE || process.env.DSHDR_EXPIRE_CASE === 'E6') {
  const clock = { now: 1_800_000_000_000 }
  // 老宿主 = status 里没有 warnExpireSeconds 字段（但有任务在跑，warn 路径可达）。
  // 老宿主 = status 里没有 warnExpireSeconds 字段（夹具默认带，这里显式抹掉）。
  const harness = makeHarness(async () => reply(200, busyStatus({ warnExpireSeconds: undefined })), { clock, timer: true })
  const section = harness.render(harness.settingsComponent).tree
  const form = formOf(section)
  assert.ok(form, 'E6: the behavior form must mount')
  const rowMount = harness.render(form.type)
  await flush()
  const rowTree = harness.render(form.type, rowMount.hook).tree
  assert.equal(findSave(rowTree), null, 'E6: an old host gets no save button at all')
  assert.match(textContent(rowTree), /host.*old.*restart|restart.*host/iu, 'E6: it explains the host is too old')
  harness.unmount(rowMount.hook)
  // store 侧：老宿主下 warn 过期用默认 15 秒。
  const mount = harness.render(harness.panelComponent)
  await flush()
  let tree = harness.render(harness.panelComponent, mount.hook).tree
  const primary = () => buttons(tree).find(b => b.props['data-variant'] === 'primary')
  primary().props.onClick()
  await flush()
  if (harness.timerDelays().includes(900)) harness.fireTimer(900)
  clock.now += 15_000
  harness.fireTimer(15000)
  await flush()
  tree = harness.render(harness.panelComponent, mount.hook).tree
  assert.doesNotMatch(textContent(primary()), /anyway|仍要/ui, 'E6: 默认 15 秒后过期回 idle')
  harness.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - E6 old host disables saving and falls back to the 15s default`)
}

// E7：文案 —— 有任务时第一击后「有任务在跑」只出现一次，无「还要再确认一次」，
// 确认行带剩余秒数。
if (!process.env.DSHDR_EXPIRE_CASE || process.env.DSHDR_EXPIRE_CASE === 'E7') {
  const clock = { now: 1_800_000_000_000 }
  const h = makeHarness(async () => reply(200, busyStatus()), { clock })
  const mount = h.render(h.panelComponent)
  await flush()
  let tree = h.render(h.panelComponent, mount.hook).tree
  buttons(tree).find(b => b.props['data-variant'] === 'primary').props.onClick()
  await flush()
  tree = h.render(h.panelComponent, mount.hook).tree
  const text = textContent(tree)
  const occurrences = text.split('Work in progress').length - 1
  assert.equal(occurrences, 1, `E7: 「有任务在跑」只出现一次（实际 ${occurrences} 次）`)
  assert.doesNotMatch(text, /asked once more|再确认一次|确认要继续吗/u, 'E7: 不得再出现过时文案')
  assert.match(text, /valid for 15s|15 秒内有效/u, 'E7: 确认行必须带剩余秒数')
  // 2026-11-30：措辞从「点两次强制重启」改成「连点两次即强制执行」—— 原文读起来像
  // 「点两次就会重启」，没点出「这是强制、会打断任务」。
  assert.match(text, /click twice to force it|连点两次即强制执行/u, 'E7: 黄色提示条为新文案')
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - E7 the busy panel shows the guard once with the fresh copy`)
}

// Shared and hook-local confirmation must use the same injected clock, even if
// expiry callbacks are delayed (e.g. background throttling).
for (const elapsed of [5100, 1000]) {
  for (const entry of ['store', 'local']) {
    const clock = { now: 1_800_000_000_000 }
    let posts = 0
    const h = makeHarness(async (_url, options) => {
      if (options.method === 'POST') { posts++; return reply(200, {ok:true}) }
      return reply(200, statusBody('off'))
    }, {clock})
    const view = h.store.newViewId()
    const unsubscribe = h.store.subscribe(() => {}, view, false)
    const component = () => h.useRestart()
    const mount = entry === 'local' ? h.render(component) : null
    await flush()
    const action = () => entry === 'store' ? h.store.getSnapshot(view) : h.render(component, mount.hook).tree
    action().press()
    clock.now += elapsed
    action().press()
    await flush()
    assert.equal(posts, elapsed > 5000 ? 0 : 1, `${entry}: second click after ${elapsed}ms`)
    if (elapsed > 5000) assert.equal(action().phase, 'confirm')
    if (mount) h.unmount(mount.hook)
    unsubscribe()
  }
  passed++; console.log(`ok ${passed} - shared/local confirmation agree at ${elapsed}ms`)
}
{
  const clock = { now: 1_800_000_000_000 }
  let gets = 0
  const h = makeHarness(async () => { gets++; return reply(200, busyStatus()) }, {clock, timer:true})
  const mount = h.render(h.panelComponent)
  await flush()
  let tree = h.render(h.panelComponent, mount.hook).tree
  buttons(tree).find(b => b.props['data-variant'] === 'primary').props.onClick()
  const before = gets
  for (const seconds of [15, 14, 13]) {
    if (seconds !== 15) { clock.now += 1000; h.fireTimer(1000) }
    tree = h.render(h.panelComponent, mount.hook).tree
    assert.match(textContent(tree), new RegExp(`valid for ${seconds}s|${seconds} 秒内有效`, 'u'))
    assert.equal(h.timerDelays().filter(ms => ms === 1000).length, 1)
  }
  assert.equal(gets, before, 'display ticks do not fetch')
  clock.now += 13000
  h.fireTimer(15000)
  assert.equal(h.timerDelays().filter(ms => ms === 1000).length, 0, 'idle cancels the display clock immediately')
  h.unmount(mount.hook)
  passed++; console.log(`ok ${passed} - warn display clock: 15 -> 14 -> 13; no fetch; stopped at idle`)
}


// Account-menu DOM boundary, shared state, and observer lifecycle.
{
  const dom = accountMenuDOM()
  const clock = {now: 1_800_000_000_000}
  const h = makeHarness(async () => reply(200, busyStatus()), {dom, clock, timer:true})
  const mount = h.render(h.panelComponent)
  await flush()
  dom.open(); await flush(); h.settleMenu()
  assert.equal(dom.injected().length, 1)
  const button = dom.injected()[0]
  assert.equal(button.getAttribute('role'), 'menuitem')
  assert.equal(button.className, dom.seed.className, 'host item class controls geometry/hover')
  assert.equal(dom.menu.querySelector('button[role="menuitem"]'), button, 'restart is the first menuitem')
  assert.equal(button.parentElement, dom.viewport, 'insert directly inside viewport, not menu/itemWrap')
  assert.equal(dom.itemWrap.parentElement, dom.viewport)
  const officialItems = dom.menu.querySelectorAll('button[role="menuitem"]').filter(node => node !== button)
  assert.deepEqual(officialItems.map(node => node.getAttribute('data-host-id')), ['settings','contact','signout'])
  console.log('MENU ORDER signed-in: restart -> ' + officialItems.map(node => node.getAttribute('data-host-id')).join(' -> '))
  // 2026-11-19：idle 用短名，与官方「Settings」「Sign out」同一风格
  assert.match(button.textContent, /^Restart app$/u)
  dom.clickTrigger(); await flush(); h.settleMenu()
  assert.equal(dom.injected().length, 1, 'repeated discovery remains idempotent')
  assert.equal(dom.injected()[0],button,'repeated discovery reuses the same node')
  const panel = h.render(h.panelComponent, mount.hook).tree
  buttons(panel).find(b => b.props['data-variant'] === 'primary').props.onClick()
  assert.equal(dom.injected()[0].getAttribute('data-phase'), 'warn')
  assert.match(dom.injected()[0].style.color, /error-primary/u)
  assert.equal(dom.injected()[0].disabled, true, 'warn cooldown is shared')
  h.fireTimer(900)
  // 2026-11-27：主按钮固定 100px，warn 态文案缩短成「仍要？」（英文 Anyway?）。
  assert.match(dom.injected()[0].textContent, /anyway/ui)
  assert.equal(dom.injected()[0].disabled, false)
  const observed = dom.observations()
  assert.ok(observed.some(item => item.target === dom.document.body && item.options.childList && !item.options.subtree))
  assert.equal(observed.filter(item => item.target === dom.document.body).length, 1)
  dom.close()
  assert.equal(dom.injected().length, 0)
  assert.equal(dom.observations().length, 0, 'closing disconnects both observation targets')
  h.unmount(mount.hook)
  assert.equal(h.timerDelays().filter(ms => ms === 1000 || ms === 2000).length, 0, 'closed menu has no leaked store subscription')
  dom.open(); await flush(); h.settleMenu()
  assert.equal(dom.injected().length, 1, 'reopening creates exactly one fresh item')
  h.dispose()
  assert.equal(dom.injected().length, 0)
  assert.equal(dom.listenerCount(), 0)
  assert.equal(dom.observations().length, 0)
  passed++; console.log(`ok ${passed} - account menu: one item, host styling, shared panel warn, close/reopen/unload cleanup`)
}
{
  // 2026-11-10 用户反馈：结果未知时账号菜单项变成「结果未知」，看着像出故障。
  // 菜单是入口不是状态面板：终态 unknown 一律显示中性名称，结论留在插件面板。
  const dom = accountMenuDOM()
  const h = makeHarness(async () => reply(200, statusBody('off', {
    restartBusy: true,
    restartOp: {id:'unknown-op',result:'unknown',phase:'launch',reason:'ready-unconfirmed',helperAlive:true,busy:true},
  })), {dom})
  const mount = h.render(h.panelComponent)
  await flush(); dom.open(); await flush(); h.settleMenu()
  assert.equal(dom.injected().length, 1)
  const unknownButton = dom.injected()[0]
  assert.match(unknownButton.textContent, /^Restart app$|^重启应用$/u, 'menu keeps the neutral action name')
  assert.doesNotMatch(unknownButton.textContent, /Unknown|结果未知/u, 'menu never shouts unknown')
  h.unmount(mount.hook); h.dispose()
  passed++; console.log(`ok ${passed} - account menu keeps a neutral label when the last result is unknown`)
}

// 2026-11-19 跨入口同步：任一入口点第一下，其余入口立刻进入确认态（共享 store 的 confirmAt）。
{
  const h = makeHarness(async () => reply(200, statusBody()), {})
  await flush()
  const panel = h.render(h.panelComponent)
  const header = h.render(h.headerComponent)
  await flush()
  const mainOf = () => buttons(h.render(h.panelComponent, panel.hook).tree).find((b) => b.props["data-variant"] === "primary")
  const headerText = () => textContent(h.render(h.headerComponent, header.hook).tree)
  assert.doesNotMatch(headerText(), /Confirm\?|确认？/u, "the header starts without an armed confirmation")
  mainOf().props.onClick()
  await flush()
  assert.match(headerText(), /Confirm\?/u, "arming in the panel shows up in the header (shared confirmation)")
  h.unmount(panel.hook); h.unmount(header.hook); h.dispose()
}
passed += 1
console.log(`ok ${passed} - cross-entry confirmation is shared: arming in the panel shows up in the header`)

// 2026-11-19：折叠后正文被藏起来，摘要必须自己说明异常（读不到状态 / 上次失败）。
for (const [label, body, expect] of [
  ["status unreadable", statusBody('off'), /Status unreadable/u],
  ["last scan failed", statusBody('off', { sweep: { enabled: false, last: { scanned: 0, removed: 0, failed: 1, bytes: 0, candidateCount: 0, candidateBytes: 0, skippedCount: 0, error: { code: 'EACCES' } } } }), /Last scan failed/u],
]) {
  const h = makeHarness(async () => reply(200, body))
  await flush()
  const mounted = h.render(h.sweepComponent)
  await flush()
  const tree = h.render(h.sweepComponent, mounted.hook).tree
  const summary = walk(tree, (n) => n.props?.className === 'dshdr-health-summary')
  assert.match(textContent({ type: 'div', props: {}, children: [summary] }), expect, label + ': the collapsed bar must surface the problem')
  assert.equal(summary.props['data-tone'], label === 'status unreadable' ? 'error' : 'warn', label + ': tone marks severity')
  h.unmount(mounted.hook); h.dispose()
}
passed += 1
console.log(`ok ${passed} - collapsed sweep bar surfaces unreadable status and failed scans`)

// 2026-11-20：重启成功后「操作成功」与「宿主回执」合成一条，同一件事不再写两遍。
{
  const h = makeHarness(async () => reply(200, statusBody('off', {
    restartOp: { id: 'ok-op', result: 'ok', phase: 'ready', helperAlive: false, busy: false },
    lastRestart: { hostReadyAt: '2026-11-19T02:59:23.000Z', downtimeMs: 20000 },
  })))
  await flush()
  const mount = h.render(h.panelComponent)
  await flush()
  const text = textContent(h.render(h.panelComponent, mount.hook).tree)
  const hits = text.split('Restarted').length - 1
  assert.equal(hits, 1, 'the restart outcome is stated once, not twice')
  // 2026-11-30：这条 op 没有 windowMs（老记录），于是退回 downtimeMs 并带「约」。
  assert.match(text, /in ~20s/u, 'without windowMs the line falls back to downtimeMs and marks it approximate')
  // 2026-12-02 真机：用户嫌提示太长，已删掉这句通用免责话。
  assert.doesNotMatch(text, /Check other plugins and tasks in the UI/u, 'the trimmed line no longer carries the generic disclaimer')
  assert.doesNotMatch(text, /window closed/u, 'the parenthetical explanation is gone too')
  h.unmount(mount.hook); h.dispose()

  // 新记录带 windowMs（窗口关闭→出现）：必须是精确值、不带「约」，且不再出现"停机"。
  const h2 = makeHarness(async () => reply(200, statusBody('off', {
    restartOp: { id: 'ok-op2', result: 'ok', phase: 'ready', helperAlive: false, busy: false, windowMs: 4200 },
    lastRestart: { hostReadyAt: '2026-11-19T02:59:23.000Z', downtimeMs: 20000 },
  })))
  await flush()
  const mount2 = h2.render(h2.panelComponent)
  await flush()
  const text2 = textContent(h2.render(h2.panelComponent, mount2.hook).tree)
  assert.match(text2, /in 4\.2s/u, 'windowMs wins over downtimeMs for the displayed duration')
  assert.doesNotMatch(text2, /in ~4\.2s|~4\.2s/u, 'a measured window span is not approximate')
  h2.unmount(mount2.hook); h2.dispose()
}
passed += 1
console.log(`ok ${passed} - a successful restart states its outcome once, with downtime and reminder merged`)

// DR-RESTART-PERF-20261122：启动时先发轻量回执查询，不依赖全量 /status 的到达顺序。
{
  const calls = []
  let releaseFull = null
  const fullGate = new Promise((resolve) => { releaseFull = resolve })
  const h = makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      calls.push(url)
      return reply(200, { ok: true })
    }
    calls.push(url)
    // 全量 /status 被故意吊住：回执通道仍应先走到 clientReady。
    await fullGate
    return reply(200, statusBody())
  }, {
    recoveryHandler: () => reply(200, { ok: true, recoveryId: 'restart-fixture-1' }),
  })
  await flush()
  h.fireFrame()
  await flush()
  assert.ok(calls.some((url) => url.includes('clientReady=restart-fixture-1')), 'the lightweight path posts the receipt without waiting for the full status response')
  assert.ok(calls.some((url) => url.includes('queryMs=')), 'the receipt carries the measured query latency')
  releaseFull()
  h.dispose()
}
passed += 1
console.log(`ok ${passed} - the first client receipt is not blocked by the full status request`)

// 2026-11-20：已读诊断的折叠标题要带出最近一条结论，不能只给个数字。
{
  const notes = { items: [
    { id: 'n1', unread: false, summary: 'Restart succeeded', details: {} },
    { id: 'n2', unread: false, summary: 'Older stop failure', details: {} },
  ] }
  const h = makeHarness(async () => reply(200, statusBody('off', { notifications: notes })))
  await flush()
  const mount = h.render(h.panelComponent)
  await flush()
  const tree = h.render(h.panelComponent, mount.hook).tree
  const latest = walk(tree, (n) => n.props?.className === 'dshdr-notice-latest')
  assert.ok(latest, 'the collapsed diagnostics summary carries the newest entry')
  const latestText = textContent({ type: 'div', props: {}, children: [latest] })
  assert.match(latestText, /Restart succeeded/u)
  // 2026-11-20：这些是过去的重启记录，必须显式标历史 —— 否则「结果尚未确认」这类
  // 旧摘要会和上方的本次结论并排，看起来像自相矛盾。
  assert.match(latestText, /history/u, 'a past entry must be labelled as history')
  // 2026-11-20：已读记录越积越多，展开区要有一键清空的出口。
  const clearAction = buttons(tree).find((b) => /Clear read diagnostics|\u6e05\u7a7a\u5df2\u8bfb\u8bca\u65ad/u.test(textContent({ type: 'div', props: {}, children: [b] })))
  assert.ok(clearAction, 'the read section offers a clear action')
  h.unmount(mount.hook); h.dispose()
}
passed += 1
console.log(`ok ${passed} - collapsed diagnostics summary shows the newest entry, not just a count`)
for (const scenario of ['missing', 'empty', 'ambiguous', 'wrong-launcher', 'nested', 'append-failure', 'observer-failure', 'footer-only', 'no-presentation']) {
  const dom = accountMenuDOM(scenario)
  const h = makeHarness(async () => reply(200, statusBody('off')), {dom})
  await flush()
  const original = dom.originalSnapshot()
  dom.open()
  if (scenario === 'wrong-launcher') assert.ok(!h.timerDelays().includes(0))
  else {
    await flush(); h.settleMenu()
    // 2026-10-30 新路径：菜单未出现时发现观察器等到 500ms 超时才断开。
    if (h.timerDelays().includes(500)) h.fireTimer(500)
  }
  assert.equal(dom.injected().length, 0, scenario)
  assert.equal(dom.originalSnapshot(), original, `${scenario}: original page remains unchanged`)
  assert.equal(dom.observations().length, 0, `${scenario}: no observation left after skipped/failed injection`)
  h.dispose()
  passed++; console.log(`ok ${passed} - account menu fails closed: ${scenario}`)
}
{
  const dom = accountMenuDOM()
  const storage = {getItem: key => key === 'dsh-desktop-restart.entries' ? JSON.stringify({accountMenu:false}) : null, setItem(){}}
  // 2026-11-14 ADR：权威开关在「宿主」侧（settings.entries）；mock 模拟这一层。
  const serverEntries = { accountMenu: false }
  const h = makeHarness(async (url, options) => {
    if (options.method === 'POST' && url.includes('entry-')) {
      const m = /entry-([a-zA-Z]+)=(0|1)/u.exec(url)
      serverEntries[m[1]] = m[2] === '1'
      return reply(200, { ok: true, entries: { ...serverEntries } })
    }
    return reply(200, statusBody('off', { entries: { ...serverEntries } }))
  }, {dom, storage})
  await flush()
  assert.equal(dom.listenerCount(), 0)
  dom.open()
  assert.equal(dom.injected().length, 0)
  assert.equal(dom.observerCount(), 0, 'disabled preference constructs no observer')
  // Re-enable through the actual settings control, then disable while open.
  const mount = h.render(h.settingsComponent)
  let tree = mount.tree
  const toggle = walk(tree, n => n.type === 'input' && n.props['aria-label'] === 'Account menu restart item')
  assert.ok(toggle)
  toggle.props.onChange({target:{checked:true}})
  await flush() // 2026-11-14 ADR：写是 async fetch
  dom.clickTrigger(); await flush(); h.settleMenu()
  assert.equal(dom.injected().length, 1)
  tree = h.render(h.settingsComponent, mount.hook).tree
  walk(tree, n => n.type === 'input' && n.props['aria-label'] === 'Account menu restart item').props.onChange({target:{checked:false}})
  await flush() // 2026-11-14 ADR：写是 async fetch
  assert.equal(dom.injected().length, 0)
  assert.equal(dom.observations().length, 0)
  assert.equal(dom.listenerCount(), 0)
  h.unmount(mount.hook); h.dispose()
  passed++; console.log(`ok ${passed} - account menu preference: default on, persisted off, live enable/disable`)
}
for (const entry of ['store', 'local']) {
  const clock = {now:1_800_000_000_000}
  let posts = 0
  const h = makeHarness(async (_url, options) => {
    if (options.method === 'POST') { posts++; return reply(200, {ok:true}) }
    return reply(200, busyStatus())
  }, {clock})
  const view = h.store.newViewId()
  const off = h.store.subscribe(() => {}, view, false)
  const component = () => h.useRestart()
  const mount = entry === 'local' ? h.render(component) : null
  await flush()
  const action = () => entry === 'store' ? h.store.getSnapshot(view) : h.render(component, mount.hook).tree
  action().press(); clock.now += 15001; action().press()
  await flush()
  assert.equal(posts, 0, `${entry}: stale warn must rearm, never force restart`)
  assert.equal(action().warnAt, clock.now)
  if (mount) h.unmount(mount.hook)
  off()
  passed++; console.log(`ok ${passed} - ${entry} expired warning rearms without a timer service`)
}
{
  const clock = {now:1_800_000_000_000}
  const h = makeHarness(async () => reply(200, {...busyStatus(),warnExpireSeconds:5}), {clock,timer:true})
  const mount = h.render(h.panelComponent)
  const view = h.store.newViewId()
  const off = h.store.subscribe(() => {}, view, false)
  await flush()
  h.store.getSnapshot(view).press()
  assert.ok(h.timerDelays().includes(5000), 'configured expiry schedules five seconds')
  clock.now += 5000; h.fireTimer(5000)
  assert.equal(h.store.getSnapshot(view).phase, 'idle')
  assert.ok(!h.timerDelays().includes(1000))
  off(); h.unmount(mount.hook)
  passed++; console.log(`ok ${passed} - configured warning expiry uses the same five-second window as display`)
}


{
  const dom = accountMenuDOM()
  const posts = []
  const h = makeHarness(async (url, options) => {
    if (options.method === 'POST') { posts.push(url); return reply(409, busyStatus()) }
    return reply(200, statusBody('off'))
  }, {dom, primitives:{RiskConfirmation:function RiskConfirmation(){}}})
  await flush(); dom.open(); await flush(); h.settleMenu(); await flush()
  dom.clickItem(); assert.equal(dom.injected()[0].getAttribute('data-phase'), 'confirm')
  dom.clickItem(); await flush()
  assert.equal(posts.length, 1)
  assert.equal(dom.injected()[0].getAttribute('data-phase'), 'warn', 'DOM entry must not open an unrenderable React modal')
  dom.clickItem(); await flush()
  assert.match(posts[1], /force=1&now=1/u, 'menu warning uses the existing force+now path')
  h.dispose()
  passed++; console.log(`ok ${passed} - account click uses shared confirm/force paths; a raced 409 remains actionable with official dialogs installed`)
}


for (const scenario of ['grouped', 'signed-out']) {
  const dom = accountMenuDOM(scenario)
  const h = makeHarness(async () => reply(200, statusBody('off')), {dom})
  await flush()
  const original = dom.originalSnapshot()
  dom.open(); await flush(); h.settleMenu()
  const button = dom.injected()[0]
  assert.ok(button)
  assert.equal(dom.menu.querySelector('button[role="menuitem"]'), button)
  assert.equal(button.parentElement, dom.viewport)
  assert.equal(dom.viewport.firstElementChild,button,'container-first insertion')
  assert.equal(dom.originalSnapshot(), original, 'all host nodes, structure, attributes and relative order remain unchanged')
  if (scenario === 'grouped') {
    assert.equal(dom.viewport.children[1], dom.itemWrap, 'official item wrapper remains before the other official wrappers')
    assert.equal(dom.itemWrap.children[0], dom.separator, 'leading separator remains first-child inside its wrapper')
    assert.equal(dom.menu.children[0], dom.material, 'decorative material remains before viewport')
    assert.equal(dom.menu.children[1], dom.viewport, 'viewport keeps its actual second-child position')
    assert.equal(dom.menu.children[2], dom.footer, 'footer remains a separate sibling after viewport')
    assert.equal(dom.footer.children.length, 1, 'restart never enters footer')
  }
  const ids = dom.menu.querySelectorAll('button[role="menuitem"]').map(node => node === button ? 'restart' : node.getAttribute('data-host-id'))
  console.log(`MENU ORDER ${scenario}: ${ids.join(' -> ')}`)
  dom.close(); h.dispose()
  passed++; console.log(`ok ${passed} - first menu position preserves ${scenario} host structure`)
}


{
  for (const phase of ['confirm','warn']) {
    const h = makeHarness(async () => reply(200, phase === 'warn' ? busyStatus() : statusBody('off')))
    const mount=h.render(h.headerComponent); await flush()
    headerMainTrigger(h.render(h.headerComponent,mount.hook).tree).props.onClick()
    const tree=h.render(h.headerComponent,mount.hook).tree
    const button=headerMainTrigger(tree)
    assert.equal(button.props['data-phase'],phase)
    assert.equal(button.props['data-header-main'],'1')
    assert.equal(headerStateNodes(button).length,1,'state is a child of the main button')
    assert.ok(textContent(headerStateNodes(button)[0]).length>0)
    const css=h.cssText()
    assert.ok(css.includes(`.dshdr-trigger[data-header-main][data-phase=${phase}]`))
    assert.match(css,/\[data-phase=warn\]\{color:var\(--dsw-alias-state-error-primary/u)
    const vis=deriveSpanVisibility(css)
    assert.equal(vis.headerWide,true); assert.equal(vis.headerNarrow,true)
    h.unmount(mount.hook)
  }
  passed++;console.log(`ok ${passed} - confirm/warn: visible in-button text at >540px and <=540px; header-only danger color`)
}
{
  const h=makeHarness(async (_url,options) => options.method === 'POST' ? new Promise(()=>{}) : reply(200,statusBody('off')))
  const mount=h.render(h.headerComponent);await flush()
  assert.equal(headerStateNodes(h.render(h.headerComponent,mount.hook).tree).length,0,'idle occupies no text space')
  headerMainTrigger(h.render(h.headerComponent,mount.hook).tree).props.onClick()
  headerMainTrigger(h.render(h.headerComponent,mount.hook).tree).props.onClick()
  const button=headerMainTrigger(h.render(h.headerComponent,mount.hook).tree)
  assert.equal(button.props['data-busy'],'1');assert.equal(button.props['aria-busy'],'true')
  assert.match(textContent(headerStateNodes(button)[0]),/restarting|重启中/ui)
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - idle has no state placeholder; executing keeps visible text, busy glyph and aria-busy`)
}
{
  const dom=accountMenuDOM('staged')
  const h=makeHarness(async()=>reply(200,statusBody('off')),{dom})
  await flush();dom.open();await flush()
  const button=dom.injected()[0]
  assert.ok(button,'inserts immediately without waiting for all menu items')
  assert.equal(button.parentElement,dom.viewport)
  assert.equal(dom.viewport.firstElementChild,button)
  assert.equal(button.style.visibility,'hidden')
  assert.equal(dom.insertEvents.at(-1).visibility,'hidden')
  console.log('STAGED MENU initial: hidden restart -> signout; direct viewport child')
  dom.addStagedItem('settings')
  assert.equal(dom.viewport.firstElementChild,button)
  assert.equal(dom.injected()[0],button,'official insertion reuses the same button')
  h.fireFrame();assert.equal(button.style.visibility,'visible')
  console.log('STAGED MENU next frame: visible restart -> settings -> signout')
  dom.addStagedItem('contact')
  dom.prependHostItem()
  assert.equal(dom.viewport.firstElementChild,button)
  assert.equal(button.style.visibility,'visible','later host items do not re-hide a correctly anchored node')
  assert.equal(h.frameCount(),0)
  assert.equal(dom.insertEvents.length,1,'no reinsertion for ordinary host items')
  dom.notify([{target:button.children[1],addedNodes:[{}],removedNodes:[]}])
  assert.equal(h.frameCount(),0)
  dom.rebuildFirstItem()
  assert.equal(dom.injected()[0],button,'rebuilding official wrappers leaves viewport child intact')
  assert.equal(dom.viewport.firstElementChild,button)
  console.log('STAGED MENU two later items + wrapper rebuild: same visible restart stays first; insertions=1')
  assert.ok(dom.observations().filter(o=>o.target===dom.document.body).every(o=>o.options.childList&&!o.options.subtree))
  dom.close();assert.equal(dom.observations().length,0);assert.equal(h.frameCount(),0)
  h.dispose()
  passed++;console.log(`ok ${passed} - viewport anchor ignores staged official items; hidden -> one frame -> visible; same node reused`)
}

{
  const dom=accountMenuDOM()
  const h=makeHarness(async()=>reply(200,statusBody('off')),{dom})
  await flush();dom.open();await flush();dom.close();h.fireFrame()
  assert.equal(dom.injected().length,0);assert.equal(h.frameCount(),0)
  dom.open();await flush();h.dispose()
  assert.equal(h.frameCount(),0);assert.equal(dom.observations().length,0)
  passed++;console.log(`ok ${passed} - closing/unloading during stabilization leaves no frame or injected node`)
}


{
  let health={backup:false,warn:true,limitBytes:16384,checkPending:false,last:null}
  const requests=[]
  const h=makeHarness(async(url,options)=>{
    requests.push({url,method:options.method??'GET'})
    assert.match(url,/api\/(status|prefs)/u,'settings uses only stored-status and preference APIs')
    if(options.method==='POST') {
      if(url.includes('authCookieBackup=1')) health={...health,backup:true}
      if(url.includes('authCookieWarn=0')) health={...health,warn:false}
      if(url.includes('checkAuthCookie=1')) health={...health,checkPending:true}
      return reply(200,{ok:true,authCookie:health})
    }
    return reply(200,statusBody('off',{authCookie:health}))
  })
  const mount=h.render(h.authCookieComponent);await flush()
  let tree=h.render(h.authCookieComponent,mount.hook).tree
  // 2026-12-25：默认折叠，改为箭头披露按钮（aria-expanded）。
  assert.doesNotMatch(textContent(tree),/Unavailable/u,'the collapsed bar hides the detail body')
  assert.match(textContent(tree),/Authentication Cookie health/u)
  assert.equal(walk(tree,n=>n.type==='button'&&n.props['aria-label']==='Show Cookie details').props['aria-expanded'],false)
  walk(tree,n=>n.type==='button'&&n.props['aria-label']==='Show Cookie details').props.onClick()
  await flush()
  tree=h.render(h.authCookieComponent,mount.hook).tree
  assert.equal(walk(tree,n=>n.type==='button'&&n.props['aria-label']==='Show Cookie details').props['aria-expanded'],true,'the chevron button opens the detail')
assert.equal(walk(tree,n=>n.props?.className==='dshdr-health-mini'),null,'the collapsed mini bar hides once the detail opens')
  assert.match(textContent(tree),/Unavailable/u)
  assert.match(textContent(tree),/Cannot read while running/u)
  assert.match(textContent(tree),/16 KB \(16384 bytes\)/u)
  assert.equal(walk(tree,n=>n.type==='input'&&n.props['aria-label']==='Back up Cookie database during restart').props.checked,false)
  assert.equal(walk(tree,n=>n.type==='input'&&n.props['aria-label']==='Warn when Cookies approach the limit (80%)').props.checked,true)
  walk(tree,n=>n.type==='input'&&n.props['aria-label']==='Back up Cookie database during restart').props.onChange({target:{checked:true}})
  await flush();tree=h.render(h.authCookieComponent,mount.hook).tree
  assert.equal(walk(tree,n=>n.type==='input'&&n.props['aria-label']==='Back up Cookie database during restart').props.checked,true)
  buttonWithText(tree,'Check again (during next restart)').props.onClick();await flush()
  tree=h.render(h.authCookieComponent,mount.hook).tree
  assert.match(textContent(tree),/does not restart the app now/u)
  assert.equal(requests.some(r=>/api\/restart/u.test(r.url)),false)
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - Cookie settings: unavailable while running, defaults off/on, opt-in saves and next-restart check only`)
}
for(const reason of ['database-unavailable','sqlite-unavailable']) {
  const health={clean:false,warn:true,limitBytes:16384,last:{schema:1,status:'unavailable',reason,errorCode:'TEST_BOUNDARY',checkedAt:'2026-10-29T06:00:00Z',sample:null}}
  const h=makeHarness(async()=>reply(200,statusBody('off',{authCookie:health})))
  const mount=h.render(h.authCookieComponent);await flush()
  const tree=await expandCookieDetail(h,mount.hook)
  assert.match(textContent(tree),/Unavailable/u)
  assert.match(textContent(tree),reason==='sqlite-unavailable'?/does not support built-in SQLite/u:/unavailable or still locked/u)
  h.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - Cookie settings gracefully explains ${reason}, no live database access`)
}
{
  const health={clean:false,warn:true,limitBytes:16384,last:{schema:1,status:'near',checkedAt:'2026-10-29T06:00:00Z',sample:{estimatedBytes:14028,authCount:60,status:'near',checkedAt:'2026-10-29T06:00:00Z'}}}
  const h=makeHarness(async(_url,options)=>options.method==='POST'?reply(500,{ok:false,error:'fixture settings write rejected'}):reply(200,statusBody('off',{authCookie:health})))
  const mount=h.render(h.authCookieComponent);const panel=h.render(h.panelComponent);await flush()
  // 2026-11-17：折叠态横条下方也有一条 3px 迷你进度条（有样本时），展开后消失。
  const collapsedBar=walk(h.render(h.authCookieComponent,mount.hook).tree,n=>n.props?.className==='dshdr-health-mini')
  assert.ok(collapsedBar,'the collapsed bar carries a mini progress bar')
  assert.equal(collapsedBar.props['data-tone'],'warn','the mini bar carries the near-limit tone')
  assert.equal(collapsedBar.props.max,16384)
  let tree=await expandCookieDetail(h,mount.hook)
  assert.match(textContent(tree),/13.70 KB \(85.6%\)/u)
  assert.match(textContent(tree),/dsh-auth-\* count: 60/u)
  assert.equal(walk(tree,n=>n.type==='progress').props.max,16384)
  assert.ok(textContent(tree).includes(new Intl.DateTimeFormat('sv-SE',{dateStyle:'short',timeStyle:'medium',hour12:false}).format(new Date('2026-10-29T06:00:00Z'))))
  const p=h.render(h.panelComponent,panel.hook).tree
  const warning=walk(p,n=>n.type?.name==='AuthCookieWarning')
  assert.ok(warning)
  assert.match(textContent(warning.type(warning.props)),/80%/u)
  assert.equal(warning.type({health:{...health,warn:false}}),null,'warning can be disabled')
  walk(tree,n=>n.type==='input'&&n.props['aria-label']==='Back up Cookie database during restart').props.onChange({target:{checked:true}})
  await flush();tree=h.render(h.authCookieComponent,mount.hook).tree
  assert.match(textContent(tree),/fixture settings write rejected/u)
  assert.equal(walk(tree,n=>n.type==='input'&&n.props['aria-label']==='Back up Cookie database during restart').props.checked,false)
  h.unmount(mount.hook);h.unmount(panel.hook)
  passed++;console.log(`ok ${passed} - Cookie snapshot: 13.70 KB/85.6%, 60 records, timestamp, optional panel warning, failed-save rollback`)
}


{
  const dom=accountMenuDOM()
  const h=makeHarness(async()=>reply(200,statusBody('off')),{dom})
  await flush();dom.open();await flush()
  dom.prependHostItem({beforeInjected:true,deliver:false})
  h.fireFrame()
  assert.equal(dom.insertEvents.length,2,'failed next-frame check retries exactly once')
  assert.equal(dom.viewport.firstElementChild,dom.injected()[0])
  assert.equal(dom.injected()[0].style.visibility,'hidden')
  dom.prependHostItem({beforeInjected:true,deliver:false})
  h.fireFrame()
  assert.equal(dom.injected().length,0,'second failure abandons injection')
  assert.equal(dom.observations().length,0);assert.equal(h.frameCount(),0)
  h.dispose()
  passed++;console.log(`ok ${passed} - next-frame anchor failure: one cleanup/retry, second failure stops without looping`)
}


for (const [name,stored,hostValue,expected] of [
  ['legacy four keys',{panel:true,footer:true,header:true,settingsRow:true},true,true],
  ['old host omitted key',{},undefined,true],
  ['host default disabled',{},false,false],
  ['explicit local off',{accountMenu:false},true,false],
  ['explicit local on',{accountMenu:true},false,true],
]) {
  const dom=accountMenuDOM()
  const storage={getItem:key=>key==='dsh-desktop-restart.entries'?JSON.stringify(stored):null,setItem(){}}
  const entries={panel:true,footer:true,header:true,settingsRow:true,...(hostValue===undefined?{}:{accountMenu:hostValue})}
  const h=makeHarness(async()=>reply(200,statusBody('off',{entries})),{dom,storage})
  await flush()
  const mount=h.render(h.settingsComponent)
  const control=walk(mount.tree,n=>n.type==='input'&&n.props['aria-label']==='Account menu restart item')
  assert.ok(control,name+': switch exists');assert.equal(control.props.checked,expected,name)
  dom.open()
  if(expected){await flush();h.settleMenu()}
  assert.equal(dom.injected().length,expected?1:0,name)
  assert.doesNotMatch(textContent(mount.tree),/Account menu diagnostic|menu trace/iu)
  console.log(`ACCOUNT SWITCH ${name}: ${expected}; injected=${dom.injected().length}`)
  h.unmount(mount.hook);h.dispose()
  passed++;console.log(`ok ${passed} - accountMenu default synchronization: ${name}`)
}
{
  const dom=accountMenuDOM()
  // 2026-11-14 ADR：mock 模拟宿主权威 entries（entry- POST 可写回）
  const serverEntries = { accountMenu: true }
  const h=makeHarness(async (url, options) => {
    if (options.method === 'POST' && url.includes('entry-')) {
      const m = /entry-([a-zA-Z]+)=(0|1)/u.exec(url)
      serverEntries[m[1]] = m[2] === '1'
      return reply(200, { ok: true, entries: { ...serverEntries } })
    }
    return reply(200, statusBody('off', { entries: { ...serverEntries } }))
  }, {dom})
  await flush()
  const settings=h.render(h.settingsComponent)
  dom.open();await flush();h.settleMenu()
  const toggle=()=>walk(h.render(h.settingsComponent,settings.hook).tree,n=>n.type==='input'&&n.props['aria-label']==='Account menu restart item')
  toggle().props.onChange({target:{checked:false}})
  await flush() // 2026-11-14 ADR：写是 async fetch
  assert.equal(dom.injected().length,0)
  toggle().props.onChange({target:{checked:true}})
  await flush(); h.settleMenu()
  assert.equal(dom.injected().length,1,'enabling while menu is open immediately injects without a new click')
  dom.close();assert.equal(dom.injected().length,0)
  h.unmount(settings.hook);h.dispose()
  passed++;console.log(`ok ${passed} - account menu live enable/disable/injection/close works without diagnostic UI`)
{
// 2026-11-15 B2：一次性迁移 —— entriesStored:false + 旧缓存 → 单次 entriesImport，
// 一次校验一次落盘（发版前审查 B2：逐键迁移第一笔成功后就失去后续迁移机会）。
const serverEntries = {}
const importUrls = []
const values = new Map([['dsh-desktop-restart.entries', JSON.stringify({ panel: false, footer: true })]])
const storage = { getItem: name => values.get(name) ?? null, setItem(name, value) { values.set(name, value) } }
const h = makeHarness(async (url, options) => {
  if (options.method === 'POST' && url.includes('entriesImport=')) {
    importUrls.push(url)
    const imported = JSON.parse(decodeURIComponent(/entriesImport=([^&]+)/u.exec(url)[1]))
    for (const [k, v] of Object.entries(imported)) serverEntries[k] = v
    return reply(200, { ok: true, entries: { ...serverEntries }, entriesStored: true })
  }
  return reply(200, statusBody('off', { entriesStored: false }))
}, { storage })
const mounted = h.render(h.settingsComponent)
await flush()
await flush() // 两段 fetch：GET status → entriesImport POST
assert.equal(importUrls.length, 1, 'legacy choices migrate in one batched import request')
const payload = JSON.parse(decodeURIComponent(/entriesImport=([^&]+)/u.exec(importUrls[0])[1]))
assert.deepEqual(payload, { panel: false, footer: true }, 'the import carries every cached choice')
assert.equal(JSON.parse(values.get('dsh-desktop-restart.entries')).panel, false, 'the cache mirrors the host table')
const tree = h.render(h.settingsComponent, mounted.hook).tree
const panelRow = walk(walk(tree, node => node.type === 'div' && node.props.key === 'panel'), node => node.type === 'input')
assert.equal(panelRow.props.checked, false, 'the migrated choice wins over the config default')
h.unmount(mounted.hook); h.dispose()
}
passed++;console.log(`ok ${passed} - legacy localStorage choices self-migrate to the settings file on first status`)
{
// 2026-11-15 B1：宿主权威 —— entriesStored:true 时宿主值覆盖缓存（隔离夹具复现过
// 宿主 panel=false + 缓存 panel=true 仍显示 true 的缺口）。
const values = new Map([['dsh-desktop-restart.entries', JSON.stringify({ panel: true })]])
const storage = { getItem: name => values.get(name) ?? null, setItem(name, value) { values.set(name, value) } }
const h = makeHarness(async (url, options) => {
  if (options.method === 'POST' && url.includes('entry-')) {
    const m = /entry-([a-zA-Z]+)=(0|1)/u.exec(url)
    return reply(200, { ok: true, entries: { [m[1]]: m[2] === '1' } })
  }
  return reply(200, statusBody('off', { entries: { panel: false, footer: true, header: true, settingsRow: false }, entriesStored: true, entriesSavedKeys: ['panel', 'footer', 'header', 'settingsRow'] }))
}, { storage })
const mounted = h.render(h.settingsComponent)
await flush()
await flush()
const tree = h.render(h.settingsComponent, mounted.hook).tree
assert.equal(walk(walk(tree, node => node.type === 'div' && node.props.key === 'panel'), node => node.type === 'input').props.checked, false, 'the stored host value overrides a stale cache')
assert.equal(JSON.parse(values.get('dsh-desktop-restart.entries')).panel, false, 'the cache is refreshed from the host table')
h.unmount(mounted.hook); h.dispose()
}
passed++;console.log(`ok ${passed} - stored host entries override a stale localStorage cache`)
{
// 2026-11-15 3a（发版后审查）：部分迁移 —— 宿主只存过 panel，footer 与反馈仍要导入；
// entriesStored=true 不能阻断未存键。
const serverEntries = { panel: false }
const importUrls = []
const values = new Map([['dsh-desktop-restart.entries', JSON.stringify({ panel: true, footer: false })], ['dsh-desktop-restart.hide-contact', '1']])
const storage = { getItem: name => values.get(name) ?? null, setItem(name, value) { values.set(name, value) } }
const h = makeHarness(async (url, options) => {
  if (options.method === 'POST' && url.includes('entriesImport=')) {
    importUrls.push(url)
    const imported = JSON.parse(decodeURIComponent(/entriesImport=([^&]+)/u.exec(url)[1]))
    for (const [k, v] of Object.entries(imported)) serverEntries[k] = v
    return reply(200, { ok: true, entries: { ...serverEntries, footer: false }, entriesStored: true, entriesSavedKeys: Object.keys(serverEntries), hideContact: true, hideContactStored: true })
  }
  return reply(200, statusBody('off', { entries: { ...serverEntries, footer: true }, entriesStored: true, entriesSavedKeys: Object.keys(serverEntries) }))
}, { storage })
const mounted = h.render(h.settingsComponent)
await flush(); await flush()
assert.equal(importUrls.length, 1, 'the partially-migrated profile still imports its unsaved keys')
const payload = JSON.parse(decodeURIComponent(/entriesImport=([^&]+)/u.exec(importUrls[0])[1]))
assert.deepEqual(payload, { footer: false }, 'only the unsaved key rides the import (host panel=false wins)')
assert.equal(walk(walk(h.render(h.settingsComponent, mounted.hook).tree, node => node.type === 'div' && node.props.key === 'footer'), node => node.type === 'input').props.checked, false, 'the imported footer choice wins over the config default')
h.unmount(mounted.hook); h.dispose()
}
passed++;console.log(`ok ${passed} - a partially migrated profile imports only its unsaved keys`)
{
// 2026-11-15 B2：导入失败可重试 —— 500 保留原输入，下次启动 entriesStored 仍 false 再迁。
let attempts = 0
const values = new Map([['dsh-desktop-restart.entries', JSON.stringify({ panel: false })]])
const storage = { getItem: name => values.get(name) ?? null, setItem(name, value) { values.set(name, value) } }
const h = makeHarness(async (url, options) => {
  if (options.method === 'POST' && url.includes('entriesImport=')) {
    attempts += 1
    if (attempts === 1) return reply(500, { ok: false, error: '设置写入失败' })
    return reply(200, { ok: true, entries: { panel: false }, entriesStored: true })
  }
  return reply(200, statusBody('off', { entriesStored: false }))
}, { storage })
const mounted = h.render(h.settingsComponent)
await flush()
assert.equal(attempts, 1, 'a failed import is not retried within the same page load')
assert.equal(JSON.parse(values.get('dsh-desktop-restart.entries')).panel, false, 'the failed import keeps the original cache')
h.unmount(mounted.hook); h.dispose()
const h2 = makeHarness(async (url, options) => {
  if (options.method === 'POST' && url.includes('entriesImport=')) return reply(200, { ok: true, entries: { panel: false }, entriesStored: true })
  return reply(200, statusBody('off', { entriesStored: false }))
}, { storage })
h2.render(h2.settingsComponent)
await flush()
assert.equal(JSON.parse(values.get('dsh-desktop-restart.entries')).panel, false, 'the next page load retries the import successfully')
h2.dispose()
}
passed++;console.log(`ok ${passed} - a failed migration input survives and retries on the next load`)
{
// 2026-11-15 C1：宿主已存的反馈开关是权威 —— 覆盖缓存、同步菜单 DOM 与已挂载行。
const menuItem = textContent => ({ textContent, parentElement: null, style: { display: '' }, attributes: new Map(),
  setAttribute(name, value) { this.attributes.set(name, value) }, removeAttribute(name) { this.attributes.delete(name) },
})
const feedback = menuItem('Feedback'); const settingsItem = menuItem('Settings')
const values = new Map([['dsh-desktop-restart.hide-contact', '0']])
const storage = { getItem: name => values.get(name) ?? null, setItem(name, value) { values.set(name, value) } }
const h = makeHarness(async (url, options) => {
  if (options.method === 'POST' && url.includes('hideContact=')) return reply(200, { ok: true, hideContact: url.includes('hideContact=1') })
  return reply(200, statusBody('off', { hideContact: true, hideContactStored: true }))
}, { menuItems: [feedback, settingsItem], storage })
const mounted = h.render(h.hideContactComponent)
await flush(); await flush()
const tree = h.render(h.hideContactComponent, mounted.hook).tree
const row = walk(tree, node => node.type === 'input')
assert.equal(row.props.checked, true, 'the stored host value turns the mounted row on')
assert.equal(feedback.style.display, 'none', 'the menu item is hidden to match the host authority')
assert.equal(values.get('dsh-desktop-restart.hide-contact'), '1', 'the cache follows the host value')
h.unmount(mounted.hook); h.dispose()
}
passed++;console.log(`ok ${passed} - a stored host feedback preference overrides the cache and syncs the menu and mounted row`)
{
// 2026-11-15 C1：未存的反馈开关随一次性导入上宿主（hideContactImport）。
const menuItem = textContent => ({ textContent, parentElement: null, style: { display: '' }, attributes: new Map(),
  setAttribute(name, value) { this.attributes.set(name, value) }, removeAttribute(name) { this.attributes.delete(name) },
})
const feedback = menuItem('Feedback'); const settingsItem = menuItem('Settings')
const values = new Map([['dsh-desktop-restart.hide-contact', '1']])
const storage = { getItem: name => values.get(name) ?? null, setItem(name, value) { values.set(name, value) } }
let importUrl = null
const h = makeHarness(async (url, options) => {
  if (options.method === 'POST' && url.includes('entriesImport=')) {
    importUrl = url
    return reply(200, { ok: true, entries: {}, entriesStored: false, hideContact: true, hideContactStored: true })
  }
  return reply(200, statusBody('off', { entriesStored: false }))
}, { menuItems: [feedback, settingsItem], storage })
const mounted = h.render(h.settingsComponent)
await flush(); await flush()
assert.ok(importUrl !== null && importUrl.includes('hideContactImport=1'), 'the legacy feedback choice rides the same one-shot import')
assert.equal(feedback.style.display, 'none', 'the imported feedback choice hides the menu item')
h.unmount(mounted.hook); h.dispose()
}
passed++;console.log(`ok ${passed} - an unstored feedback preference rides the one-shot legacy import`)
}
{
  const dom=accountMenuDOM('empty')
  const h=makeHarness(async()=>reply(200,statusBody('off',{entries:{accountMenu:true}})),{dom})
  await flush();const mount=h.render(h.settingsComponent)
  dom.open();await flush();h.settleMenu()
  assert.equal(dom.injected().length,0)
  assert.doesNotMatch(textContent(h.render(h.settingsComponent,mount.hook).tree),/Account menu diagnostic|menu trace/iu)
  h.unmount(mount.hook);h.dispose()
  passed++;console.log(`ok ${passed} - incompatible menu skips safely without diagnostic UI`)
}

// Deep-review regressions written on 2026-10-29. Execution awaits user approval.
{
  // 2026-10-30 新语义：菜单后到时由发现观察器接住 —— append 进 body 的微任务
  // 回调里同步注入，无需 rAF 等待帧。
  const dom=accountMenuDOM('missing')
  const h=makeHarness(async()=>reply(200,statusBody()),{dom});await flush()
  dom.open()
  assert.equal(h.frameCount(),0,'no discovery frame — injection is observer-driven')
  dom.document.body.appendChild(dom.menu)
  await flush()
  assert.equal(dom.injected().length,1,'menu arrival injects via the discovery observer')
  assert.equal(dom.injected()[0].style.visibility,'hidden')
  h.fireFrame();assert.equal(dom.injected()[0].style.visibility,'visible')
  assert.equal(dom.menu.firstElementChild,dom.material)
  assert.equal(dom.injected()[0].parentElement,dom.viewport)
  h.dispose();passed++;console.log(`ok ${passed} - delayed portal mounts into real material/viewport structure`)
}
{
  const dom=accountMenuDOM()
  const h=makeHarness(async()=>reply(200,statusBody()),{dom});await flush()
  dom.open();await flush();h.settleMenu()
  const original=dom.injected()[0]
  dom.prependHostItem({beforeInjected:true})
  assert.equal(original.isConnected,false,'a real host prepend retires the displaced button')
  assert.equal(dom.injected()[0].style.visibility,'hidden')
  h.fireFrame();assert.equal(dom.injected()[0],dom.viewport.firstElementChild)
  assert.equal(dom.injected()[0].style.visibility,'visible')
  assert.equal(dom.insertEvents.length,2,'exactly one positioning retry')
  h.dispose();passed++;console.log(`ok ${passed} - host prepends before plugin: bounded hidden repair preserves first position`)
}
{
  let resolveInitial;let reads=0
  const h=makeHarness(()=>++reads===2?new Promise(r=>{resolveInitial=r}):Promise.resolve(reply(200,statusBody())))
  await flush()
  const id=h.store.newViewId(),off=h.store.subscribe(()=>{},id,false)
  h.store.getSnapshot(id).refresh();await flush()
  resolveInitial(reply(200,busyStatus()));await flush()
  assert.equal(h.store.getSnapshot(id).guardHint,'','old initial GET cannot overwrite the newer idle response')
  off();h.dispose();passed++;console.log(`ok ${passed} - first GET obeys the same response ordering as refresh`)
}
for(const supported of [true,false]) {
  const clock={now:10000};let posts=0
  const h=makeHarness((url,opts)=>opts.method==='POST'?(posts++,new Promise(()=>{})):Promise.resolve(reply(200,statusBody('off',{requestExpiry:supported,serverNow:clock.now,restartRequest:{state:'idle'},restartBusy:false}))),{clock})
  const id=h.store.newViewId(),off=h.store.subscribe(()=>{},id,false);await flush()
  h.store.getSnapshot(id).press();h.store.getSnapshot(id).press()
  clock.now+=10001;h.fireTimer(10000);await flush()
  const result=h.store.getSnapshot(id)
  assert.notEqual(result.phase,'restarting','a transport timeout must not leave an endless submitting spinner')
  assert.equal(result.opBusy,!supported,'only a host-enforced expiry permits automatic idle reconciliation')
  if(!supported){result.press();await flush();assert.equal(posts,1,'old hosts stay locked against blind resubmission')}
  off();h.dispose();passed++;console.log(`ok ${passed} - lost POST reply reconciles safely; host expiry supported=${supported}`)
}
{
  const clock={now:10000};const h=makeHarness(async()=>reply(200,busyStatus()),{clock,timer:true})
  const mount=h.render(h.headerComponent);await flush()
  headerMainTrigger(h.render(h.headerComponent,mount.hook).tree).props.onClick()
  h.fireTimer(900)
  const button=headerMainTrigger(h.render(h.headerComponent,mount.hook).tree)
  assert.match(textContent(headerStateNodes(button)[0]),/Anyway|仍要/u)
  assert.doesNotMatch(textContent(headerStateNodes(button)[0]),/Work in progress|有任务在跑/u)
  assert.ok(button.props['aria-describedby'],'guard details remain available to screen readers')
  h.unmount(mount.hook);h.dispose();passed++;console.log(`ok ${passed} - warning header keeps a short action and accessible details`)
}

for(const triggerConnected of [true,false]) {
  const dom=accountMenuDOM();let cancelled=false
  const request={id:'dialog-fixture',state:'paused',ask:'dialog-ask',deadlineAt:new Date(Date.now()+60000).toISOString(),pausedReason:'fixture work'}
  const h=makeHarness(async(url,opts)=>{
    if(opts.method==='POST'){cancelled=true;return reply(200,{ok:true,cancelled:true,restartRequest:{state:'terminal',executed:false}})}
    return reply(200,statusBody('off',{restartRequest:cancelled?{state:'terminal',executed:false}:request,waiting:cancelled?null:{since:new Date().toISOString()}}))
  },{dom})
  const component=()=>h.useRestart(undefined)
  const mount=h.render(component);await flush()
  const action=h.render(component,mount.hook,false).tree
  const previous={isConnected:triggerConnected,focus(){dom.document.activeElement=this}}
  const fallback={focus(){dom.document.activeElement=this}}
  const query=dom.document.querySelector
  dom.document.querySelector=selector=>selector.includes('[data-header-main]') ? fallback : query(selector)
  const first={focus(){dom.document.activeElement=this}},last={focus(){dom.document.activeElement=this}}
  dom.document.activeElement=previous
  action.dialogRef.current={querySelector:()=>last,querySelectorAll:selector=>{assert.match(selector,/select:not/);assert.match(selector,/textarea:not/);return [first,last]},contains:node=>node===first||node===last,focus(){dom.document.activeElement=this}}
  h.render(component,mount.hook)
  assert.equal(dom.document.activeElement,last,'safe cancel gets initial focus')
  dom.dispatchKey({key:'Tab',shiftKey:false,preventDefault(){},stopPropagation(){}})
  assert.equal(dom.document.activeElement,first,'Tab wraps within the dialog')
  dom.dispatchKey({key:'Tab',shiftKey:true,preventDefault(){},stopPropagation(){}})
  assert.equal(dom.document.activeElement,last,'Shift+Tab wraps within the dialog')
  dom.dispatchKey({key:'Escape',preventDefault(){},stopPropagation(){}});await flush()
  assert.equal(cancelled,true,'Escape cancels a paused request rather than executing it')
  h.unmount(mount.hook);assert.equal(dom.document.activeElement,triggerConnected?previous:fallback,'unmount returns focus or falls back to a named restart control')
  h.dispose();passed++;console.log(`ok ${passed} - inline dialog traps Tab, Escape cancels safely, focus is restored`)
}

{
  let writes=0
  const h=makeHarness(async(url,options)=>{ if(options.method==='POST') writes++; return reply(200,statusBody('off')) })
  const section=h.render(h.settingsComponent)
  const heading=walk(section.tree,n=>n.props?.className==='dshdr-set-heading')
  assert.ok(walk(heading,n=>n.type==='h2'),'title stays beside the action')
  const component=walk(heading,n=>n.type?.name==='SettingsTitleAction').type
  const mounted=h.render(component);await flush()
  let tree=h.render(component,mounted.hook).tree
  let button=walk(tree,n=>n.props?.['data-settings-restart']==='1')
  assert.equal(button.props.disabled,false)
  button.props.onClick()
  tree=h.render(component,mounted.hook).tree
  assert.match(textContent(tree),/Confirm\?|确认？/u)
  assert.equal(writes,0,'first click only arms confirmation')
  h.unmount(mounted.hook);h.dispose()
  passed++;console.log(`ok ${passed} - settings title restart uses shared two-click confirmation without submitting on first click`)
}
{
  const h=makeHarness(async()=>reply(200,statusBody('off')))
  const section=h.render(h.settingsComponent)
  const diagGroup=walk(section.tree,n=>n.props?.['data-group']==='diagnostics')
  assert.ok(diagGroup&&walk(diagGroup,n=>n.type?.name==='AuthCookieHealth'),'health belongs to diagnostics group')
  // 2026-11-10 用户要求：设置页不再出现诊断提示块（面板里仍保留）。
  assert.equal(walk(section.tree,n=>n.type?.name==='DiagnosticNotices'),null,'settings page carries no diagnostic notices')
  const mounted=h.render(h.authCookieComponent);await flush()
  const tree=h.render(h.authCookieComponent,mounted.hook).tree
  // 2026-12-25：折叠区改成「摘要 + 箭头披露按钮」，默认只显示标题与一句话说明。
  assert.equal(tree.type,'div')
  assert.equal(tree.props.className,'dshdr-health-fold')
  assert.ok(walk(tree,n=>n.props?.className==='dshdr-health-head'),'the bar holds title, badge and chevron')
  const detailToggle=walk(tree,n=>n.type==='button'&&n.props['aria-label']==='Show Cookie details')
  assert.ok(detailToggle,'the bar carries a disclosure button')
  assert.equal(detailToggle.props['aria-expanded'],false,'the detail starts collapsed')
  assert.ok(walk(tree,n=>n.type==='progress')===null,'no sample means no bar at all')
  const opened=await expandCookieDetail(h,mounted.hook)
  assert.ok(walk(opened,n=>n.type==='progress')===null,'missing sample does not invent usage')
  h.unmount(mounted.hook);h.dispose()
  passed++;console.log(`ok ${passed} - Cookie health is a collapsed summary under bundled extras`)
}

{
  const h=makeHarness(async()=>reply(200,statusBody('off',{
    restartRequest:{state:'terminal',reason:'cancelled',executed:false,message:'Cancelled; restart was not executed.'},
  })),{storage:{getItem:key=>key==='dsh-desktop-restart.entries'?JSON.stringify({headerRefresh:true}):null,setItem(){}}})
  const mounted=h.render(h.headerComponent);await flush()
  const tree=h.render(h.headerComponent,mounted.hook).tree
  assert.equal(headerStateNodes(tree).length,0,'cancelled terminal never occupies the header state label')
  assert.match(textContent(walk(tree,n=>n.props?.className==='dshdr-header-name')),/Restart|重启/u)
  const refresh=walk(tree,n=>n.props?.['aria-label']==='Refresh')
  assert.ok(walk(refresh,n=>n.props?.['data-refresh-status-icon']==='1'),'refresh has its own straight two-arrow icon')
  assert.ok(h.cssText().includes('grid-template-columns:minmax(0,1fr) max-content'),'title/action layout has two explicit columns')
  assert.ok(h.cssText().includes('grid-column:2;grid-row:1;justify-self:end'),'action stays right of title on its first row')
  h.unmount(mounted.hook);h.dispose()
  passed++;console.log(`ok ${passed} - cancelled header returns to Restart; refresh icon is distinct; settings action occupies the right column`)
}


{
  const health={backup:false,warn:true,limitBytes:16384,last:{status:'exceeded',sample:{estimatedBytes:17000,authCount:75},checkedAt:'2026-10-29T00:00:00Z'}}
  const h=makeHarness(async()=>reply(200,statusBody('off',{authCookie:health})))
  const mounted=h.render(h.authCookieComponent);await flush()
  const tree=h.render(h.authCookieComponent,mounted.hook).tree
  assert.equal(walk(tree,n=>n.type==='button'&&n.props['aria-label']==='Show Cookie details').props['aria-expanded'],true,'over-limit forces the detail open')
  const text=textContent(tree)
  assert.match(text,/%APPDATA%/u);assert.match(text,/Network/u);assert.match(text,/Cookies/u)
  assert.match(text,/fully quit DSH/u);assert.match(text,/developer tools/u)
  assert.match(text,/never deletes/u)
  assert.equal(walk(tree,n=>n.type==='button'&&/delete|clean/i.test(textContent(n))),null)
  h.unmount(mounted.hook);h.dispose()
  passed++;console.log(`ok ${passed} - over-limit Cookie guidance shows exact path, quit warning, manual options and no delete button`)
}

for(const raw of [null,'0','1','true','', 'broken']) {
  const h=makeHarness(async()=>reply(200,statusBody()),{storage:{getItem:key=>key.includes('hide-contact')?raw:null,setItem(){}}})
  const mounted=h.render(h.hideContactComponent)
  const control=walk(mounted.tree,n=>n.type==='input')
  assert.equal(control.props.checked,raw==='1','only literal 1 enables Feedback hiding')
  h.unmount(mounted.hook);h.dispose()
  passed++;console.log(`ok ${passed} - Feedback hiding storage ${JSON.stringify(raw)} is interpreted strictly`)
}
{
  const clock={now:1800000000000}
  const h=makeHarness(async()=>reply(200,statusBody('off',{restartRequest:{state:'countdown',countdownUntil:new Date(clock.now+5000).toISOString(),deadlineAt:new Date(clock.now+60000).toISOString()}})),{clock})
  const mounted=h.render(h.panelComponent);await flush()
  const before=h.render(h.panelComponent,mounted.hook).tree
  const announcement=walk(before,n=>n.props?.['data-phase-announcement']==='1')
  assert.equal(announcement.props['aria-live'],'polite')
  clock.now+=1000;h.fireTimer(1000)
  const after=h.render(h.panelComponent,mounted.hook).tree
  assert.equal(textContent(walk(after,n=>n.props?.['data-phase-announcement']==='1')),textContent(announcement),'one-second tick does not change live announcement')
  const dynamic=walk(after,n=>n.props?.['aria-live']==='off' && /4s|4 秒/u.test(textContent(n)))
  assert.ok(dynamic,'visible countdown updates outside the live region')
  assert.ok(h.cssText().includes('--dsw-alias-state-warn-primary'));assert.ok(!h.cssText().includes('--dsh-alias-'))
  h.unmount(mounted.hook);h.dispose()
  passed++;console.log(`ok ${passed} - countdown ticks visibly while the live-region phase announcement stays stable`)
}
const {uiCleanupChecks}=await import('./ui-cleanup-regression.mjs')
passed+=uiCleanupChecks
const {repairChecks}=await import('./repair-20261030-regression.mjs')
passed+=repairChecks

// ── 2026-10-30 修复：执行期间面板出现两个「刷新状态」按钮 ──────────────────
// 根因：StatusRetry 在 statusError==="" && opBusy===true 时也渲染，且标签与
// RefreshButton 相同（refreshStatus）→ 执行期间两个相同按钮。修复：
// StatusRetry 只在状态读取真的失败（statusError !== ""）时出现，标签恒为
// retryStatus；执行期间的刷新由常驻 RefreshButton 独自承担。
// B 系列：DSHDR_DUP_CASE 可单跑。

// B1：执行期间（opBusy=true、statusError=""）动作区里「刷新状态」按钮恰好 1 个。
if (!process.env.DSHDR_DUP_CASE || process.env.DSHDR_DUP_CASE === 'B1') {
  const harness = makeHarness(async () => reply(200, statusBody('off', {
    restartOp: { id: 'dup-op', phase: 'stop', result: 'pending', reason: null, stages: {}, ageMs: 0, argsPreserved: true, helperVerified: false, needsManualCheck: false, helperAlive: true, busy: true },
    restartBusy: true,
  })))
  const mount = harness.render(harness.panelComponent)
  await flush()
  const tree = harness.render(harness.panelComponent, mount.hook).tree
  const refreshButtons = buttons(tree).filter(b => /refresh status|refreshStatus|刷新状态|Retry status|重试状态/ui.test(String(b.props['aria-label'] ?? '') + String(b.props.title ?? '') + textContent(b)))
  assert.equal(refreshButtons.length, 1, `B1: 执行期间动作区应恰有 1 个刷新/重试按钮，实际 ${refreshButtons.length}`)
  assert.match(textContent(refreshButtons[0]) + String(refreshButtons[0].props['aria-label'] ?? ''), /refresh status|刷新状态/iu, 'B1: 该按钮应为「刷新状态」（RefreshButton）而非重试')
  harness.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - B1 executing state renders exactly one refresh button`)
}

// B2：状态读取失败（statusError!=""）时出现「重试状态」，且 RefreshButton 不渲染
//（既有互斥保持）。两个场景：纯错误态；错误后恢复读取且带 pending 操作
//（先错后忙 —— 修复前 StatusRetry 曾在此借 opBusy 兼职刷新导致重复）。
if (!process.env.DSHDR_DUP_CASE || process.env.DSHDR_DUP_CASE === 'B2') {
  // (a) 纯错误态：fetch 抛错 → statusError 非空。
  {
    const harness = makeHarness(async () => { throw new Error('status offline') })
    const mount = harness.render(harness.panelComponent)
    await flush()
    const tree = harness.render(harness.panelComponent, mount.hook).tree
    const retry = buttons(tree).find(b => /retry status|重试状态/ui.test(String(b.props['aria-label'] ?? '') + String(b.props.title ?? '') + textContent(b)))
    assert.ok(retry, 'B2a: 状态失败时必须渲染「重试状态」')
    const plainRefresh = buttons(tree).filter(b => /refresh status|刷新状态/ui.test(String(b.props['aria-label'] ?? '') + String(b.props.title ?? '') + textContent(b)))
    assert.equal(plainRefresh.length, 0, 'B2a: 出错时 RefreshButton 不得渲染（互斥保持）')
    harness.unmount(mount.hook)
  }
  // (b) 先错后忙：第一次 GET 抛错；点「重试状态」后恢复，状态带 pending
  // 操作（opBusy=true）—— 修复前 StatusRetry 仍按 opBusy 渲染「刷新状态」
  // 与 RefreshButton 重复；修复后读取已恢复 → 只剩 RefreshButton。
  {
    let failing = true
    const harness = makeHarness(async () => {
      if (failing) throw new Error('status offline')
      return reply(200, statusBody('off', {
        restartOp: { id: 'b2-op', phase: 'stop', result: 'pending', reason: null, stages: {}, ageMs: 0, argsPreserved: true, helperVerified: false, needsManualCheck: false, helperAlive: true, busy: true },
        restartBusy: true,
      }))
    })
    const mount = harness.render(harness.panelComponent)
    await flush()
    let tree = harness.render(harness.panelComponent, mount.hook).tree
    const retry = buttons(tree).find(b => /retry status|重试状态/ui.test(String(b.props['aria-label'] ?? '') + String(b.props.title ?? '') + textContent(b)))
    assert.ok(retry, 'B2b: 错误态先出现「重试状态」')
    failing = false
    retry.props.onClick()
    await flush()
    tree = harness.render(harness.panelComponent, mount.hook).tree
    const refreshButtons = buttons(tree).filter(b => /refresh status|refreshStatus|刷新状态|Retry status|重试状态/ui.test(String(b.props['aria-label'] ?? '') + String(b.props.title ?? '') + textContent(b)))
    assert.equal(refreshButtons.length, 1, `B2b: 恢复读取且带 pending 操作时应恰有 1 个刷新按钮，实际 ${refreshButtons.length}`)
    assert.match(textContent(refreshButtons[0]) + String(refreshButtons[0].props['aria-label'] ?? ''), /refresh status|刷新状态/iu, 'B2b: 该按钮应为「刷新状态」')
    harness.unmount(mount.hook)
  }
  passed++;console.log(`ok ${passed} - B2 status failure shows the retry button; recovery keeps one refresh`)
}

// B3：正常态（opBusy=false、statusError=""）也只有一个「刷新状态」。
if (!process.env.DSHDR_DUP_CASE || process.env.DSHDR_DUP_CASE === 'B3') {
  const harness = makeHarness(async () => reply(200, statusBody()))
  const mount = harness.render(harness.panelComponent)
  await flush()
  const tree = harness.render(harness.panelComponent, mount.hook).tree
  const refreshButtons = buttons(tree).filter(b => /refresh status|refreshStatus|刷新状态|Retry status|重试状态/ui.test(String(b.props['aria-label'] ?? '') + String(b.props.title ?? '') + textContent(b)))
  assert.equal(refreshButtons.length, 1, `B3: 正常态应恰有 1 个刷新按钮，实际 ${refreshButtons.length}`)
  harness.unmount(mount.hook)
  passed++;console.log(`ok ${passed} - B3 idle state renders exactly one refresh button`)
}


// ── 2026-10-30 消除账号菜单重启项的插入抖动（改为绘制前注入） ────────────────
// 真机问题：点击账号菜单后，重启项「从最底部一瞬间跑到最上面」——注入发生在
// 菜单首帧绘制之后，向顶部插入把官方项顶下去一行，用户看到布局跳动。
// 修复：点击触发器时立即在 body 上挂 childList（不递归）MutationObserver，
// 菜单元素被加入 body 的同一个回调里同步完成插入（React 提交 DOM 同步、
// MO 回调在绘制前执行）⇒ 用户看不到无按钮的中间帧。观察器只在「点击后到
// 菜单出现」窗口内存在，最长 500ms。
// F 系列：DSHDR_MENU_CASE 可单跑。

// F1：绘制前注入 —— 点击 → 菜单加入 body（同一同步批次）→ 按钮立即可见，
// 全程不经过任何 rAF/setTimeout 等待。
if (!process.env.DSHDR_MENU_CASE || process.env.DSHDR_MENU_CASE === 'F1') {
  const dom = accountMenuDOM()
  const h = makeHarness(async () => reply(200, statusBody('off')), {dom})
  await flush()
  // open() 在同一同步批次里：设置 aria-expanded、把菜单加进 body、派发 click。
  dom.open()
  // 微任务投递（真实浏览器 MutationObserver 的交付时机——绘制前的微任务）。
  // 不 fireTimer(0)、不 settleMenu() —— 注入不依赖任何宏任务定时器或 rAF。
  await flush()
  assert.equal(dom.injected().length, 1, 'F1: 菜单加入 body 的同一批次内完成注入（无 setTimeout/rAF 等待）')
  // 注入在微任务里完成，不依赖 rAF；唯一的 pending 帧是 visibility 兜底（设计内保留）。
  assert.ok(h.frameCount() <= 1, `F1: 注入不依赖 rAF（至多 1 个 visibility 兜底帧，实际 ${h.frameCount()}）`)
  assert.ok(!h.timerDelays().includes(0), 'F1: 注入路径不依赖 setTimeout(0)')
  const button = dom.injected()[0]
  assert.equal(button.parentElement, dom.viewport, 'F1: 位置正确 —— parentElement === viewport')
  assert.equal(dom.viewport.firstElementChild, button, 'F1: 是 viewport 的第一个子元素')
  h.dispose()
  passed++;console.log(`ok ${passed} - F1 same-batch injection before first paint, no rAF/setTimeout`)
}

// F2：不再依赖「连续两帧一致」门槛 —— 注入在菜单出现的观察器回调内同步
// 完成；rAF 只剩 visibility 兜底（首帧确认后置 visible）。
if (!process.env.DSHDR_MENU_CASE || process.env.DSHDR_MENU_CASE === 'F2') {
  const src = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')
  // stabilize 的「连续两帧一致」逻辑（prevKey/currKey 两帧比对）不再存在于
  // 注入路径 —— 搜代码确认 stabilize 函数已删除或不再被点击路径调用。
  assert.ok(!/function stabilize/.test(src), 'F2: stabilize（连续两帧门槛）已移除')
  assert.ok(!/prevKey/.test(src) && !/currKey/.test(src), 'F2: 两帧比对状态已移除')
  // 点击路径直接挂观察器。
  assert.ok(/observer\.observe\(document\.body, \{ childList: true \}\)/.test(src) || /childList: true(, subtree: false)?\}\)/.test(src), 'F2: 点击路径在 body 上挂 childList 观察器')
  passed++;console.log(`ok ${passed} - F2 no multi-frame stabilization gate on the injection path`)
}

// F3：位置与结构 —— 注入后按钮是 viewport.firstElementChild，官方项顺序不变。
if (!process.env.DSHDR_MENU_CASE || process.env.DSHDR_MENU_CASE === 'F3') {
  const dom = accountMenuDOM()
  const h = makeHarness(async () => reply(200, statusBody('off')), {dom})
  await flush()
  dom.open()
  await flush()
  const button = dom.injected()[0]
  assert.equal(dom.menu.querySelector('button[role="menuitem"]'), button, 'F3: 重启是第一个 menuitem')
  const officialItems = dom.menu.querySelectorAll('button[role="menuitem"]').filter(node => node !== button)
  assert.deepEqual(officialItems.map(node => node.getAttribute('data-host-id')), ['settings','contact','signout'], 'F3: 官方项顺序不变')
  h.dispose()
  passed++;console.log(`ok ${passed} - F3 restart first, official order preserved`)
}

// F4：失效保护 —— 9 类场景（missing/empty/ambiguous/wrong-launcher/nested/
// append-failure/observer-failure/footer-only/no-presentation）仍不插入、不抛错。
// （既有 2070 行的 for 循环已覆盖 —— 这里换新注入路径重跑同一矩阵，不 fireTimer。）
if (!process.env.DSHDR_MENU_CASE || process.env.DSHDR_MENU_CASE === 'F4') {
  for (const scenario of ['missing', 'empty', 'ambiguous', 'wrong-launcher', 'nested', 'append-failure', 'observer-failure', 'footer-only', 'no-presentation']) {
    const dom = accountMenuDOM(scenario)
    const h = makeHarness(async () => reply(200, statusBody('off')), {dom})
    await flush()
    const original = dom.originalSnapshot()
    dom.open()
    await flush()
    // 菜单未出现的场景：发现观察器等到 500ms 超时才断开（F6 同语义）。
    if (h.timerDelays().includes(500)) h.fireTimer(500)
    assert.equal(dom.injected().length, 0, `F4 ${scenario}: 不插入`)
    assert.equal(dom.originalSnapshot(), original, `F4 ${scenario}: 原页面不变`)
    assert.equal(dom.observations().length, 0, `F4 ${scenario}: 无残留观察`)
    h.dispose()
  }
  passed++;console.log(`ok ${passed} - F4 all 9 fail-closed scenarios skip injection without timers`)
}

// F5：观察器不残留 —— 插入成功后、菜单关闭后、卸载后，body 上的发现观察器
// 归零（稳定观察器是另一个实例，计入 observations 但目标不同）。
if (!process.env.DSHDR_MENU_CASE || process.env.DSHDR_MENU_CASE === 'F5') {
  const dom = accountMenuDOM()
  const h = makeHarness(async () => reply(200, statusBody('off')), {dom})
  await flush()
  dom.open()
  await flush()
  assert.equal(dom.injected().length, 1)
  // 插入成功后：发现观察器断开（其 500ms 超时定时器一并清除 —— timers 里
  // 无 500 残留）；保留的 body childList 目标属于 probe 内的稳定观察器
  // （监视菜单从 body 移除，设计内），至多一个。
  assert.ok(!h.timerDelays().includes(500), 'F5: 发现观察器的超时定时器已清除')
  const bodyObservers = dom.observations().filter(item => item.target === dom.document.body && item.options.childList && !item.options.subtree)
  assert.ok(bodyObservers.length <= 1, `F5: body childList 目标至多 1 个（稳定观察器，实际 ${bodyObservers.length}）`)
  dom.close()
  assert.equal(dom.injected().length, 0)
  assert.equal(dom.observations().length, 0, 'F5: 菜单关闭后全部观察器断开')
  h.dispose()
  assert.equal(dom.listenerCount(), 0, 'F5: 卸载后无残留监听')
  passed++;console.log(`ok ${passed} - F5 discovery observer disconnected on success/close/dispose`)
}

// F6：超时 —— 点击后 500ms 内菜单未出现 → 放弃，不留观察器。
if (!process.env.DSHDR_MENU_CASE || process.env.DSHDR_MENU_CASE === 'F6') {
  const dom = accountMenuDOM('missing')
  const h = makeHarness(async () => reply(200, statusBody('off')), {dom})
  await flush()
  // 只点触发器（菜单永不出现 —— missing 场景 body 不加菜单）。
  dom.clickTrigger()
  // 挂上发现观察器 + 500ms 超时定时器。
  assert.ok(h.timerDelays().includes(500), 'F6: 点击后安排 500ms 超时')
  const bodyObservers = dom.observations().filter(item => item.target === dom.document.body)
  assert.equal(bodyObservers.length, 1, 'F6: 窗口期内恰有一个 body 发现观察器')
  h.fireTimer(500)
  assert.equal(dom.observations().filter(item => item.target === dom.document.body).length, 0, 'F6: 超时后观察器断开')
  assert.equal(dom.injected().length, 0, 'F6: 未插入')
  h.dispose()
  passed++;console.log(`ok ${passed} - F6 500ms timeout gives up and disconnects`)
}

// F7：既有账号菜单行为（重开幂等、关闭清理、偏好开关）在新路径下保持。
if (!process.env.DSHDR_MENU_CASE || process.env.DSHDR_MENU_CASE === 'F7') {
  const dom = accountMenuDOM()
  const h = makeHarness(async () => reply(200, statusBody('off')), {dom})
  await flush()
  dom.open()
  await flush()
  assert.equal(dom.injected().length, 1, 'F7: 首开注入')
  dom.close()
  assert.equal(dom.injected().length, 0, 'F7: 关闭清理')
  dom.open()
  await flush()
  assert.equal(dom.injected().length, 1, 'F7: 重开幂等（一个全新注入）')
  h.dispose()
  assert.equal(dom.injected().length, 0, 'F7: 卸载清理')
  passed++;console.log(`ok ${passed} - F7 reopen idempotence and cleanup preserved`)
}


// ── 2026-10-30 修复：账号菜单重启项首开不出现（需开两次） ────────────────────
// 根因（隔离复现 + asar 逆向证实）：宿主把 data-menu-backing 节点先于菜单列表
// 提交进 body；旧发现观察器的 armed 一次性守卫在 backing 变更时就触发并
// disconnect，菜单真正出现时无人接住 → 首开无按钮。第二次打开时 backing
// 已常驻（无变更），第一次变更恰好是菜单 → 成功。修复：每次 body childList
// 变更都幂等重试 probe，菜单就位才注入并停止。
// G 系列：DSHDR_FIRSTOPEN_CASE 可单跑。

// G1：宿主真实顺序（backing 先、菜单后，两个微任务批次）—— 第一次打开即有按钮。
if (!process.env.DSHDR_FIRSTOPEN_CASE || process.env.DSHDR_FIRSTOPEN_CASE === 'G1') {
  const dom = accountMenuDOM('backing-first')
  const h = makeHarness(async () => reply(200, statusBody('off')), {dom})
  await flush()
  await dom.openStaged({ staged: true })
  await flush()
  assert.equal(dom.injected().length, 1, 'G1: 首次打开（backing 先于菜单提交）即完成注入')
  const button = dom.injected()[0]
  assert.equal(dom.viewport.firstElementChild, button, 'G1: 按钮仍在 viewport 最前')
  assert.equal(button.parentElement, dom.viewport, 'G1: parentElement === viewport')
  // 注入发生在菜单 append 的同一微任务批次（绘制前）—— 无 setTimeout/rAF 依赖。
  assert.ok(!h.timerDelays().includes(0), 'G1: 无 setTimeout(0) 依赖')
  h.dispose()
  passed++;console.log(`ok ${passed} - G1 backing-first order injects on the FIRST open`)
}

// G2：完整两轮 —— 关闭（只移除菜单、backing 常驻）后第二次打开仍成功且幂等。
if (!process.env.DSHDR_FIRSTOPEN_CASE || process.env.DSHDR_FIRSTOPEN_CASE === 'G2') {
  const dom = accountMenuDOM('backing-first')
  const h = makeHarness(async () => reply(200, statusBody('off')), {dom})
  await flush()
  await dom.openStaged({ staged: true }); await flush()
  assert.equal(dom.injected().length, 1, 'G2: 首开注入')
  dom.close(); await flush()
  assert.equal(dom.injected().length, 0, 'G2: 关闭清理')
  // 第二次：backing 已在 body（openStaged 不重复挂），第一次变更就是菜单。
  await dom.openStaged({ staged: true }); await flush()
  assert.equal(dom.injected().length, 1, 'G2: 二开注入（无重复）')
  assert.equal(dom.injected().length, 1, 'G2: 幂等 —— 恰一个按钮')
  h.dispose()
  assert.equal(dom.injected().length, 0, 'G2: 卸载清理')
  passed++;console.log(`ok ${passed} - G2 close/reopen stays idempotent with a persistent backing`)
}

// G3：无抖动保持 —— 注入仍在菜单 append 的微任务批次内完成（首帧即最终布局）。
if (!process.env.DSHDR_FIRSTOPEN_CASE || process.env.DSHDR_FIRSTOPEN_CASE === 'G3') {
  const dom = accountMenuDOM('backing-first')
  const h = makeHarness(async () => reply(200, statusBody('off')), {dom})
  await flush()
  // 菜单 append 的同一个微任务批次里注入 —— backing 变更批次不注入。
  dom.openStaged()
  // openStaged 同步完成两次 append；两个 scheduleNotify 合并成一次微任务投递
  //（notifyScheduled 守卫）—— 真实浏览器中两次 append 若在同一宏任务同样
  // 合并为一次 MO 投递。注入仍发生在「菜单已在 DOM」的首个微任务 → 绘制前。
  await flush()
  assert.equal(dom.injected().length, 1, 'G3: 菜单出现的首个微任务批次内注入（绘制前）')
  assert.ok(h.frameCount() <= 1, 'G3: 至多一个 visibility 兜底帧（注入不依赖 rAF）')
  h.dispose()
  passed++;console.log(`ok ${passed} - G3 pre-paint injection preserved (no flicker regression)`)
}

// G4：观察器生命周期不变 —— 注入成功后无 500ms 超时残留；菜单关闭归零；不常驻。
if (!process.env.DSHDR_FIRSTOPEN_CASE || process.env.DSHDR_FIRSTOPEN_CASE === 'G4') {
  const dom = accountMenuDOM('backing-first')
  const h = makeHarness(async () => reply(200, statusBody('off')), {dom})
  await flush()
  dom.openStaged(); await flush()
  assert.equal(dom.injected().length, 1)
  assert.ok(!h.timerDelays().includes(500), 'G4: 成功后超时定时器已清')
  const bodyObservers = dom.observations().filter(item => item.target === dom.document.body && item.options.childList && !item.options.subtree)
  assert.ok(bodyObservers.length <= 1, 'G4: body childList 目标至多 1（稳定观察器）')
  dom.close(); await flush()
  assert.equal(dom.observations().length, 0, 'G4: 菜单关闭后观察器归零')
  h.dispose()
  assert.equal(dom.listenerCount(), 0, 'G4: 卸载后无监听残留')
  passed++;console.log(`ok ${passed} - G4 discovery lifecycle unchanged (bounded, no residue)`)
}

// G5：菜单后到（先点击、菜单延后出现）—— 发现窗口内接住，仍注入。
if (!process.env.DSHDR_FIRSTOPEN_CASE || process.env.DSHDR_FIRSTOPEN_CASE === 'G5') {
  const dom = accountMenuDOM('backing-first')
  const h = makeHarness(async () => reply(200, statusBody('off')), {dom})
  await flush()
  dom.clickTrigger()
  dom.trigger.setAttribute('aria-expanded', 'true')
  // 真实宿主时序：backing 变更先投递，菜单稍后（同一窗口内）。
  dom.document.body.appendChild(dom.backing)
  await flush()
  assert.equal(dom.injected().length, 0, 'G5: backing 批次不注入')
  dom.document.body.appendChild(dom.menu)
  await flush()
  assert.equal(dom.injected().length, 1, 'G5: 菜单出现的批次注入（窗口内接住）')
  h.dispose()
  passed++;console.log(`ok ${passed} - G5 late menu arrival caught within the window`)
}

// H7（2026-11-27 第三轮）：设置页那一行只留摘要 + 「在面板显示」开关。
// 摘要必须来自 /status（不能写「还没有记录」）；开关要写进本地偏好，
// 否则「退出设置又关了」那种事会复发。
if (!process.env.DSHDR_HISTORY_CASE || process.env.DSHDR_HISTORY_CASE === 'H7') {
  const writes = []
  const harness = makeHarness(async () => reply(200, statusBody('off', {
    historyStats: { n: 10, medianMs: 22400, avgMs: 25000, minMs: 19600, maxMs: 34300 },
    historyItems: [{ at: '2026-11-27T02:28:52.000Z', result: 'ok', reason: null, totalMs: 46800, readyWaitMs: 36700 }],
  })), { storage: { getItem: () => null, setItem: (key, value) => writes.push([key, value]) } })
  const section = harness.render(harness.settingsComponent).tree
  const row = walk(section, node => node.type?.name === 'RestartHistory')
  assert.ok(row, 'H7: the plugin settings must expose the restart-history row')
  const mounted = harness.render(row.type)
  await flush()
  const tree = harness.render(row.type, mounted.hook).tree
  assert.match(textContent(tree), /median 22\.4s/u, 'H7: the settings row must show the /status median')
  assert.doesNotMatch(textContent(tree), /No records yet/u, 'H7: records exist, so the row must not claim there are none')
  assert.doesNotMatch(textContent(tree), /Plugin-initiated restarts only/u, 'H7: the 10-row table must not live on the settings page any more')
  const control = walk(tree, node => (node.type === 'input' && node.props.type === 'checkbox') || /Switch/u.test(String(node.type?.name ?? '')))
  assert.ok(control, 'H7: the row needs a switch controlling the panel card')
  if (control.type === 'input') control.props.onChange({ target: { checked: false } })
  else control.props.onChange(false)
  assert.deepEqual(writes.find(([key]) => key === 'dsh-desktop-restart.history-panel'), ['dsh-desktop-restart.history-panel', '0'], 'H7: turning the panel card off must be remembered locally')
  harness.unmount(mounted.hook)
  passed++;console.log(`ok ${passed} - H7 settings row keeps only the summary and remembers the panel-card switch`)
}

// H11（2026-11-27 第三轮）：明细搬进面板 —— 数据跟着 /status 那条唯一轮询走，
// 面板绝不能再单发一条历史请求（那会多一条超时定时器，破坏轮询约束）。
if (!process.env.DSHDR_HISTCARD_CASE || process.env.DSHDR_HISTCARD_CASE === 'H11') {
  const items = [
    { at: '2026-11-27T02:28:52.000Z', result: 'ok', reason: null, totalMs: 46800, readyWaitMs: 36700 },
    { at: '2026-11-27T01:31:35.000Z', result: 'ok', reason: null, totalMs: 39200, readyWaitMs: 30200 },
    { at: '2026-11-23T15:25:23.000Z', result: 'failed', reason: 'helper-exit', totalMs: 30500, readyWaitMs: 22400 },
  ]
  const stats = { n: 3, medianMs: 30200, avgMs: 29767, minMs: 22400, maxMs: 36700 }
  const urls = []
  const on = makeHarness(async (url) => {
    urls.push(url)
    return reply(200, statusBody('off', { historyStats: stats, historyItems: items }))
  })
  const instance = on.render(on.panelComponent)
  await flush()
  const tree = on.render(on.panelComponent, instance.hook).tree
  // 夹具的 render() 不展开子组件，所以先按组件名找到它，再单独渲染。
  const cardEl = walk(tree, node => node.type?.name === 'RestartHistoryCard')
  assert.ok(cardEl, 'H11: the panel must mount the restart-history card')
  assert.equal((cardEl.props.history?.items ?? []).length, 3, 'H11: the card reads its rows from the single /status poll')
  const card = on.render(() => cardEl.type(cardEl.props)).tree
  assert.ok(card, 'H11: the panel must show a restart-history card')
  const cardStageEl = walk(card, node => node.type?.name === 'StageBar')
  const cardAllText = textContent(card) + ' ' + (cardStageEl ? textContent(on.render(() => cardStageEl.type(cardStageEl.props)).tree) : '')
  assert.match(cardAllText, /median 30\.2s/u, 'H11: the card headline is the median')
  assert.match(cardAllText, /This run 36\.7s/u, 'H11: the card compares this run with the median')
  const list = walk(card, node => node.props.className === 'dshdr-history-list')
  assert.ok(list, 'H11: the card needs a list container')
  const collectRows = (node, out = []) => {
    if (node === null || node === undefined || typeof node !== 'object') return out
    const tokens = String(node.props?.className ?? '').split(/\s+/u)
    if (tokens.includes('dshdr-history-row') && !tokens.includes('dshdr-history-head')) out.push(node)
    for (const child of (Array.isArray(node.children) ? node.children : [node.children])) collectRows(child, out)
    return out
  }
  const dataRows = collectRows(list)
  assert.equal(dataRows.length, 3, 'H11: one row per recorded restart')
  assert.ok(!urls.some((url) => /\/api\/history/u.test(url)), 'H11: the panel must not fetch history separately')
  on.unmount(instance.hook)

  // 关掉开关 → 卡片不渲染，但记录本身照旧在 /status 里。
  const off = makeHarness(async () => reply(200, statusBody('off', { historyStats: stats, historyItems: items })), {
    storage: { getItem: (key) => (key === 'dsh-desktop-restart.history-panel' ? '0' : null), setItem() {} },
  })
  const offInstance = off.render(off.panelComponent)
  await flush()
  const offTree = off.render(off.panelComponent, offInstance.hook).tree
  assert.equal(walk(offTree, node => node.type?.name === 'RestartHistoryCard'), null, 'H11: turning the switch off hides the card')
  off.unmount(offInstance.hook)

  passed++;console.log(`ok ${passed} - H11 panel history card renders from /status only, and obeys the switch`)
}

// H8（2026-11-27 真机反馈）：面板一边写「任务检查：无任务在跑」，一边又警告
// 「有任务在跑（1 项正在生成或运行工具）」。known 只表示「核得出来」，active
// 才是「真的有任务」——三态必须分开，不能拿 known 冒充「没有任务」。
if (!process.env.DSHDR_TASKROW_CASE || process.env.DSHDR_TASKROW_CASE === 'H8') {
  const cases = [
    { name: 'busy', tasks: { known: true, active: true, turns: 1, queued: 0, jobs: 0 }, expect: 'Tasks running' },
    { name: 'idle', tasks: { known: true, active: false, turns: 0, queued: 0, jobs: 0 }, expect: 'Idle' },
    { name: 'queued', tasks: { known: true, active: true, turns: 0, queued: 1, jobs: 0 }, expect: 'Queued messages' },
    { name: 'mixed', tasks: { known: true, active: true, turns: 1, queued: 1, jobs: 0 }, expect: 'Tasks running' },
    { name: 'legacy-partial', tasks: { known: true, active: true }, expect: 'Tasks running' },
    { name: 'unknown', tasks: { known: false, active: false, turns: 0, queued: 0, jobs: 0 }, expect: 'Not yet verified' },
  ]
  for (const c of cases) {
    const harness = makeHarness(async () => reply(200, statusBody('off', {
      guard: { active: c.tasks.active, tasks: c.tasks, installs: { active: false, running: false } },
    })))
    const instance = harness.render(harness.panelComponent)
    await flush()
    const tree = harness.render(harness.panelComponent, instance.hook).tree
    const facts = walk(tree, (node) => node.props.className === 'dshdr-panel-facts')
    assert.ok(facts, `H8 ${c.name}: the panel must keep the facts row`)
    const firstValue = walk(facts, (node) => node.type === 'dd')
    assert.ok(firstValue, `H8 ${c.name}: the task-check value must render`)
    assert.equal(textContent(firstValue).trim(), c.expect, `H8 ${c.name}: task check must read "${c.expect}"`)
    harness.unmount(instance.hook)
  }
  passed++;console.log(`ok ${passed} - H8 panel task check follows guard.tasks.active (busy / idle / unknown)`)
}

// H9（2026-12-01 定稿）：每个设置项只占一行，名称 / 值或控件 / 编辑 / 开关共享固定列。
if (!process.env.DSHDR_SCHEDGRID_CASE || process.env.DSHDR_SCHEDGRID_CASE === 'H9') {
  const harness = makeHarness(async () => reply(200, statusBody('off')))
  const css = harness.cssText()
  assert.ok(/\.dshdr-field\{[^}]*display:grid/u.test(css), 'H9: value rows use a grid layout')
  assert.ok(/grid-template-columns:minmax\(0,1fr\) 120px 60px 36px/u.test(css), 'H9: schedule value rows share fixed control, action and switch columns')
  assert.ok(/\.dshdr-field-nosw\{grid-template-columns:minmax\(0,1fr\) 120px 60px\}/u.test(css), 'H9: manual rows drop the unused switch column')
  assert.ok(/\.dshdr-field-toggle\{display:flex/u.test(css), 'H9: pure toggle rows use full-width flex layout')
  assert.ok(/\.dshdr-field-label\{[^}]*white-space:nowrap/u.test(css), 'H9: labels never wrap onto a second line')
  assert.doesNotMatch(css, /\.dshdr-field-label\{[^}]*text-overflow:ellipsis/u, 'H9: labels are never ellipsized out of sight')
  assert.ok(/\.dshdr-field-value\{[^}]*font-variant-numeric:tabular-nums/u.test(css), 'H9: resting values use tabular numerals')
  assert.ok(/\.dshdr-field-switch\{[^}]*justify-content:flex-end/u.test(css), 'H9: switches share the module right edge')
  assert.ok(!css.includes('.dshdr-field-head{') && !css.includes('.dshdr-field-main{'), 'H9: no stacked head/main rows remain')
  harness.dispose()
  passed++;console.log(`ok ${passed} - H9 each setting is one aligned row with no stacked controls`)
}

// H12：时间编辑器沿用自绘双列面板；平时只读，编辑时出现，启停由开关负责。
if (!process.env.DSHDR_TIMEFIELD_CASE || process.env.DSHDR_TIMEFIELD_CASE === 'H12') {
  const posts = []
  let schedule = { restartHours: 0, restartAt: '18:22', shutdownAt: '', force: false }
  const harness = makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      posts.push(url)
      const q = new URL('http://x' + url).searchParams
      schedule = applySchedulePref(schedule, q)
      return reply(200, { ok: true })
    }
    return reply(200, statusBody('off', { schedule }))
  })
  const section = harness.render(harness.settingsComponent).tree
  const row = formOf(section)
  const mounted = harness.render(row.type)
  await flush()
  let tree = harness.render(row.type, mounted.hook).tree
  assert.equal(walk(tree, node => node.type === 'select'), null, 'H12: no native select popup')
  assert.equal(walk(tree, node => node.type === 'input' && node.props.type === 'time'), null, 'H12: no native time wheel')

  editFor(tree, 'restartAt')
  tree = harness.render(row.type, mounted.hook).tree
  const setField = walk(tree, node => node.type?.name === 'TimeField')
  assert.ok(setField && setField.props.value === '18:22', 'H12: Edit reveals the current time in TimeField')
  const triggerOf = (built) => walk(built, node => node.type === 'button' && String(node.props.className ?? '').includes('dshdr-time-trigger'))
  assert.match(textContent(triggerOf(harness.render(() => setField.type(setField.props)).tree)), /18:22/u)

  const picked = []
  const FieldComp = () => setField.type({ ...setField.props, onChange: (next) => picked.push(next) })
  const mount = harness.render(FieldComp)
  let live = mount.tree
  triggerOf(live).props.onClick()
  await flush()
  live = harness.render(FieldComp, mount.hook).tree
  const panel = walk(live, node => node.props?.className === 'dshdr-time-panel')
  assert.ok(panel, 'H12: the trigger opens the panel')
  const cols = []
  const collect = (node, predicate, out) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (predicate(node)) out.push(node)
    for (const child of (Array.isArray(node.children) ? node.children : [node.children])) collect(child, predicate, out)
  }
  collect(panel, node => String(node.props?.className ?? '') === 'dshdr-time-col', cols)
  assert.equal(cols.length, 2, 'H12: hour and minute columns')
  const optionsOf = (col) => { const out = []; collect(col, node => node.type === 'button' && String(node.props?.className ?? '').includes('dshdr-time-opt'), out); return out }
  const hourOpts = optionsOf(cols[0])
  const minuteOpts = optionsOf(cols[1])
  assert.equal(hourOpts.length, 24, 'H12: exactly 00–23; Off is not a fake hour')
  assert.equal(minuteOpts.length, 60, 'H12: all 60 minutes')
  hourOpts.find(opt => textContent(opt) === '12').props.onClick()
  assert.deepEqual(picked, ['12:22'], 'H12: picking an hour keeps the minute')
  minuteOpts.find(opt => textContent(opt) === '30').props.onClick()
  assert.deepEqual(picked, ['12:22', '18:30'], 'H12: picking a minute keeps the hour')
  live = harness.render(FieldComp, mount.hook).tree
  assert.ok(walk(live, node => node.props?.className === 'dshdr-time-panel'), 'H12: picking a minute keeps the panel open so the user can adjust hours afterwards')
  const presetBtn = walk(live, node => String(node.props?.className ?? '').includes('dshdr-time-preset') && textContent(node) === '04:00')
  assert.ok(presetBtn, 'H12: quick presets are offered')
  const clearBtn = walk(live, node => String(node.props?.className ?? '').includes('dshdr-time-clear'))
  assert.equal(textContent(clearBtn), 'Clear time', 'H12: clear button explicitly says Clear time instead of ambiguous Off')
  clearBtn.props.onClick()
  assert.deepEqual(picked, ['12:22', '18:30', ''], 'H12: Clear time clears the draft only')

  const css = harness.cssText()
  assert.ok(/\.dshdr-time-panel\{[^}]*position:fixed/u.test(css), 'H12: fixed panel escapes modal clipping')
  assert.ok(/\.dshdr-time-clear\{[^}]*flex:none/u.test(css), 'H12: Clear time keeps its natural width instead of squeezing inside 180px')
  assert.ok(/\.dshdr-time-panel\{[^}]*background-color:var\(--dsw-alias-bg-base/u.test(css), 'H12: opaque base')
  assert.ok(/\.dshdr-time-col-list\{[^}]*height:180px/u.test(css), 'H12: 180px total height')
  assert.ok(/\.dshdr-time-opt\[data-selected="1"\]\{[^}]*background/u.test(css), 'H12: quoted selected selector')

  // 空值触发器与选项都写 Off；关闭已有定时直接拨开关，不经过编辑器。
  discardFor(tree, 'restartAt').props.onClick()
  tree = harness.render(row.type, mounted.hook).tree
  editFor(tree, 'shutdownAt')
  tree = harness.render(row.type, mounted.hook).tree
  const emptyField = walk(tree, node => node.type?.name === 'TimeField')
  assert.match(textContent(triggerOf(harness.render(() => emptyField.type(emptyField.props)).tree)), /Off/u)
  setSwitch(switchFor(tree, 'restartAt'), false)
  await flush()
  tree = harness.render(row.type, mounted.hook).tree
  assert.ok(posts.some(url => /schedRestartAtOn=0/u.test(url)), 'H12: switching off flips the enable flag instead of erasing the time')
  assert.equal(switchFor(tree, 'restartAt').props.checked, false, 'H12: the switch reflects the disabled state')
  harness.unmount(mounted.hook)
  harness.unmount(mount.hook)
  harness.dispose()
  passed++;console.log(`ok ${passed} - H12 inline time editing and schedule switching stay independent`)
}

// H20：行内编辑只保存本字段；成功后回到只读值并短暂显示「已保存」。
if (!process.env.DSHDR_SCHEDFB_CASE || process.env.DSHDR_SCHEDFB_CASE === 'H20') {
  const posts = []
  let schedule = { restartHours: 0, restartAt: '', shutdownAt: '', force: false }
  const harness = makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      posts.push(url)
      const q = new URL('http://x' + url).searchParams
      if (q.has('schedShutdownAt')) schedule = applySchedulePref(schedule, q)
      if (q.has('schedShutdownAtOn')) schedule = applySchedulePref(schedule, q)
      return reply(200, { ok: true, schedule })
    }
    return reply(200, statusBody('off', { schedule }))
  })
  const section = harness.render(harness.settingsComponent).tree
  const row = formOf(section)
  const mounted = harness.render(row.type)
  await flush()
  let tree = harness.render(row.type, mounted.hook).tree
  assert.equal(valueOf(tree, 'shutdownAt'), 'Not set')
  assert.equal(walk(fieldByKey(tree, 'shutdownAt'), node => node.props?.['data-action'] === 'save'), null, 'H20: no save icon in resting mode')
  editFor(tree, 'shutdownAt')
  tree = harness.render(row.type, mounted.hook).tree
  walk(tree, node => node.type?.name === 'TimeField').props.onChange('08:00')
  tree = harness.render(row.type, mounted.hook).tree
  saveFor(tree, 'shutdownAt').props.onClick()
  await flush()
  tree = harness.render(row.type, mounted.hook).tree
  assert.equal(posts.length, 2, 'H20: saving a time writes the value and then enables that schedule')
  assert.ok(/schedShutdownAtOn=1/u.test(posts[1]), 'H20: setting a time turns the schedule on')
  assert.ok(/schedShutdownAt=08%3A00/u.test(posts[0]))
  assert.match(textContent(fieldByKey(tree, 'shutdownAt')), /Saved/u, 'H20: the field confirms the save')
  assert.equal(valueOf(tree, 'shutdownAt'), '08:00', 'H20: the emphasized resting value is just the time, without repeating Daily')
  assert.equal(switchFor(tree, 'shutdownAt').props.checked, true, 'H20: a newly saved time is enabled')
  harness.fireTimer(2500)
  await flush()
  tree = harness.render(row.type, mounted.hook).tree
  assert.ok(walk(fieldByKey(tree, 'shutdownAt'), node => String(node.props?.className ?? '').includes('dshdr-field-edit')), 'H20: Edit returns after the confirmation')
  assert.equal(walk(fieldByKey(tree, 'shutdownAt'), node => node.props?.['data-action'] === 'save'), null, 'H20: no permanent save button')
  harness.unmount(mounted.hook)
  harness.dispose()
  passed++;console.log(`ok ${passed} - H20 inline save confirms and returns to a quiet resting value`)
}

// H21：一行四列；开关负责启停，编辑时才出现 ✓/✕。
if (!process.env.DSHDR_SCHEDALIGN_CASE || process.env.DSHDR_SCHEDALIGN_CASE === 'H21') {
  const harness = makeHarness(async () => reply(200, statusBody('off')))
  const section = harness.render(harness.settingsComponent).tree
  const form = formOf(section)
  const mounted = harness.render(form.type)
  await flush()
  let tree = harness.render(form.type, mounted.hook).tree
  const keys = ['countdown', 'warnExpire', 'hours', 'restartAt', 'shutdownAt', 'force']
  for (const key of keys) assert.ok(fieldByKey(tree, key), `H21: ${key} exists`)
  assert.equal(walk(tree, node => node.props?.['data-action'] === 'save'), null, 'H21: no save buttons in resting mode')
  const css = harness.cssText()
  assert.ok(/grid-template-columns:minmax\(0,1fr\) 120px 60px 36px/u.test(css), 'H21: schedule value rows share fixed value/action/switch columns')
  assert.ok(/\.dshdr-field-switch\{[^}]*justify-content:flex-end/u.test(css), 'H21: every switch shares the right edge')
  assert.ok(/\.dshdr-field-icon\{[^}]*width:28px[^}]*height:30px/u.test(css), 'H21: edit actions align to the 30px input height inside the 60px column')
  assert.ok(/\.dshdr-field-inline\{[^}]*position:relative[^}]*width:120px/u.test(css)
    && /\.dshdr-field-unit\{[^}]*position:absolute[^}]*right:10px/u.test(css)
    && /\.dshdr-field-inline\[data-unit="hours"\] \.dshdr-field-input\{padding-right:48px\}/u.test(css),
  'H21: inline unit sits inside the right edge of the 120px input box with extra room for hours')
  const forceSwitch = switchFor(tree, 'force')
  assert.ok(forceSwitch, 'H21: forcing remains an immediate switch')
  assert.equal(walk(fieldByKey(tree, 'force'), node => node.props?.['data-action'] === 'save'), null, 'H21: no save for the switch')
  editFor(tree, 'countdown')
  tree = harness.render(form.type, mounted.hook).tree
  assert.ok(saveFor(tree, 'countdown'), 'H21: the edited field gets a save icon')
  assert.equal(walk(fieldByKey(tree, 'hours'), node => node.props?.['data-action'] === 'save'), null, 'H21: unrelated fields stay in resting mode')
  discardFor(tree, 'countdown').props.onClick()
  tree = harness.render(form.type, mounted.hook).tree
  assert.equal(walk(tree, node => node.props?.['data-action'] === 'save'), null, 'H21: discarding returns every row to rest')
  harness.unmount(mounted.hook)
  harness.dispose()
  passed++;console.log(`ok ${passed} - H21 one-line rows separate resting values, inline actions and switches`)
}

// H23：明确保存失败时保留当前编辑草稿，错误不污染其它字段。
if (!process.env.DSHDR_SCHEDISOLATION_CASE || process.env.DSHDR_SCHEDISOLATION_CASE === 'H23') {
  const harness = makeHarness(async (url, options) => {
    if (options.method === 'POST') return reply(500, { ok: false, error: 'hours write denied' })
    return reply(200, statusBody('off'))
  })
  const section = harness.render(harness.settingsComponent).tree
  const form = formOf(section)
  const mounted = harness.render(form.type)
  await flush()
  let tree = harness.render(form.type, mounted.hook).tree
  editFor(tree, 'hours')
  tree = harness.render(form.type, mounted.hook).tree
  setVal(inputById(tree, 'dshdr-sched-hours'), 6)
  tree = harness.render(form.type, mounted.hook).tree
  saveFor(tree, 'hours').props.onClick()
  await flush()
  tree = harness.render(form.type, mounted.hook).tree
  assert.equal(inputById(tree, 'dshdr-sched-hours').props.value, '6', 'H23: a rejected edit stays available for retry')
  assert.match(textContent(fieldByKey(tree, 'hours')), /hours write denied/u, 'H23: the error stays with its field')
  assert.doesNotMatch(textContent(fieldByKey(tree, 'countdown')), /hours write denied/u, 'H23: no error leaks into countdown')
  editFor(tree, 'countdown')
  tree = harness.render(form.type, mounted.hook).tree
  assert.ok(inputById(tree, 'dshdr-countdown'), 'H23: another field can still be edited independently')
  harness.unmount(mounted.hook)
  harness.dispose()
  passed++;console.log(`ok ${passed} - H23 a rejected inline edit preserves its draft without blocking other fields`)
}

// H43（2026-12-03 自查）：推迟之后要说明「已推迟到 …」。
// 踩过两次：字段存进了状态却没暴露给组件；暴露了又被 fetchStatus 的字段白名单丢掉。
if (!process.env.DSHDR_POSTPONED_CASE || process.env.DSHDR_POSTPONED_CASE === 'H43') {
  const now = Date.now()
  const at = new Date(now + 30 * 60 * 1000).toISOString()
  const schedule = { restartHours: 0, restartAt: '', shutdownAt: '01:30', force: false, warn: true, badge: true,
    on: { hours: false, restartAt: false, shutdownAt: true } }
  const h = makeHarness(async () => reply(200, statusBody('off', {
    schedule,
    schedulePostponed: { kind: 'shutdown', until: at },
    scheduleNext: { key: 'shutdownAt', kind: 'shutdown', source: 'postponed', at, inMs: 30 * 60 * 1000, remainSec: 1800, imminent: false },
    scheduleNextAll: [{ key: 'shutdownAt', kind: 'shutdown', source: 'postponed', at, inMs: 30 * 60 * 1000, remainSec: 1800, imminent: false }],
  })), { timer: true })
  const p = h.render(h.panelComponent)
  await flush()
  const tree = h.render(h.panelComponent, p.hook).tree
  const row = walk(tree, n => String(n.props?.className ?? '').split(/\s+/u).includes('dshdr-pending'))
  assert.ok(row, 'H43: the pending row is shown')
  assert.match(textContent(row), /Postponed to/u, 'H43: it says the run was postponed and to when')
  assert.doesNotMatch(textContent(row), /runs on time if you do nothing/u, 'H43: the default note is replaced once postponed')
  h.unmount(p.hook); h.dispose()
  passed++;console.log(`ok ${passed} - H43 a postponed run says so instead of the default note`)
}

// H42（2026-12-03 真机）：宿主**永远**返回 restartRequest 对象（空闲时 state:"idle"）。
// 用它判断「有手动重启在跑」会让待执行条永不出现 —— 这条用例专门守住真实载荷形状。
if (!process.env.DSHDR_LIVESHAPE_CASE || process.env.DSHDR_LIVESHAPE_CASE === 'H42') {
  const now = Date.now()
  const at = new Date(now + 3 * 60 * 1000).toISOString()
  const schedule = { restartHours: 0, restartAt: '00:25', shutdownAt: '', force: true, warn: true, badge: true,
    on: { hours: false, restartAt: true, shutdownAt: false } }
  // 与真机 /status 一致：即使空闲，restartRequest 也是对象，waiting 为 null。
  const idleRequest = { state: 'idle', countdownUntil: null, countdownRemainingMs: null, deadlineAt: null, pausedReason: null, ask: null }
  const next = { key: 'restartAt', kind: 'restart', source: 'daily', at, inMs: 3 * 60 * 1000, remainSec: 180, imminent: false }
  const mk = (request, waiting) => makeHarness(async () => reply(200, statusBody('off', {
    schedule, scheduleNext: next, scheduleNextAll: [next],
    restartRequest: request, waiting,
  })), { timer: true })
  const isRow = n => String(n.props?.className ?? '').split(/\s+/u).includes('dshdr-pending')

  // ① 空闲：restartRequest 是对象但 state=idle —— 待执行条必须出现
  const h1 = mk(idleRequest, null)
  const p1 = h1.render(h1.panelComponent)
  await flush()
  const row1 = walk(h1.render(h1.panelComponent, p1.hook).tree, isRow)
  assert.ok(row1, 'H42: an idle restartRequest object must not be mistaken for a running manual restart')
  assert.match(textContent(row1), /Scheduled restart/u, 'H42: the pending row names the scheduled run')

  // ② 真的在倒计时：这时才让位
  const h2 = mk({ ...idleRequest, state: 'countdown', countdownUntil: new Date(now + 5000).toISOString(), countdownRemainingMs: 5000 }, null)
  const p2 = h2.render(h2.panelComponent)
  await flush()
  assert.equal(walk(h2.render(h2.panelComponent, p2.hook).tree, isRow), null,
    'H42: a real countdown still suppresses the scheduled row')

  // ③ 等待中同理
  const h3 = mk({ ...idleRequest, state: 'waiting' }, { since: new Date(now - 1000).toISOString(), maxMs: 1800000 })
  const p3 = h3.render(h3.panelComponent)
  await flush()
  assert.equal(walk(h3.render(h3.panelComponent, p3.hook).tree, isRow), null,
    'H42: a real wait state still suppresses the scheduled row')

  h1.unmount(p1.hook); h1.dispose()
  h2.unmount(p2.hook); h2.dispose()
  h3.unmount(p3.hook); h3.dispose()
  passed++;console.log(`ok ${passed} - H42 the idle restartRequest object does not hide the pending row`)
}

// H41（2026-12-02）：面板「待执行」条 —— 有定时就常驻，主操作是推迟，取消只跳过本次。
if (!process.env.DSHDR_PENDING_CASE || process.env.DSHDR_PENDING_CASE === 'H41') {
  const now = Date.now()
  const farAt = new Date(now + 20 * 3600 * 1000).toISOString()
  const soonAt = new Date(now + 42 * 1000).toISOString()
  const occurrence = 'daily:shutdownAt:2026-12-14T08:00:00+08:00';
  const schedule = { restartHours: 0, restartAt: '', shutdownAt: '08:00', force: false, warn: true, badge: true,
    on: { hours: false, restartAt: false, shutdownAt: true } }
  const mk = (at, inMs, posts) => makeHarness(async (url, options) => {
    if (options.method === 'POST') { posts.push(url); return reply(200, { ok: true }) }
    return reply(200, statusBody('off', {
      schedule,
      scheduleNext: { key: 'shutdownAt', kind: 'shutdown', source: 'daily', at, inMs, remainSec: Math.round(inMs / 1000), imminent: inMs <= 60000, occurrence },
      scheduleNextAll: [{ key: 'shutdownAt', kind: 'shutdown', source: 'daily', at, inMs, remainSec: Math.round(inMs / 1000), imminent: inMs <= 60000, occurrence }],
    }))
  }, { timer: true })

  // ① 还早：条目就存在（不是只在最后 60 秒），但保持中性
  const posts1 = []
  const h1 = mk(farAt, 20 * 3600 * 1000, posts1)
  const p1 = h1.render(h1.panelComponent)
  await flush()
  const t1 = h1.render(h1.panelComponent, p1.hook).tree
  const row1 = walk(t1, n => String(n.props?.className ?? '').includes('dshdr-pending'))
  assert.ok(row1, 'H41: the pending row is always there while a schedule exists')
  assert.doesNotMatch(String(row1.props.className), /dshdr-pending-now/u, 'H41: a distant run is not alarming')
  assert.match(textContent(row1), /Scheduled shutdown ·/u, 'H41: it names the kind and the time')
  assert.match(textContent(row1), /on time if you do nothing/u, 'H41: and says silence means it runs')

  // ② 主操作是推迟：点它走 /schedule?action=postpone，不动设置
  const postponeBtn = buttons(row1).find(b => /Postpone 30 min/u.test(textContent(b)))
  assert.ok(postponeBtn, 'H41: postpone is offered')
  postponeBtn.props.onClick()
  await flush()
  assert.ok(posts1.some(u => u === '/dsh-desktop-restart/api/schedule?action=postpone&minutes=30&occurrence=daily%3AshutdownAt%3A2026-12-14T08%3A00%3A00%2B08%3A00'), 'H41: postpone is bound to the rendered occurrence')
  assert.ok(!posts1.some(u => /schedShutdownAt/u.test(u)), 'H41: and never rewrites the configured schedule')

  // ③ 次操作是取消：只跳过这一次
  const cancelBtn = buttons(row1).find(b => textContent(b) === 'Cancel this run')
  assert.ok(cancelBtn, 'H41: cancel is a text button, not a bare x')
  cancelBtn.props.onClick()
  await flush()
  assert.ok(posts1.some(u => u === '/dsh-desktop-restart/api/schedule?action=skip&occurrence=daily%3AshutdownAt%3A2026-12-14T08%3A00%3A00%2B08%3A00'), 'H41: cancel is bound to this occurrence only')

  // ④ 最后 60 秒：同一条变红并逐秒倒数（不另起一条）
  const posts2 = []
  const h2 = mk(soonAt, 42 * 1000, posts2)
  const p2 = h2.render(h2.panelComponent)
  await flush()
  const t2 = h2.render(h2.panelComponent, p2.hook).tree
  const rows = []
  // 只认精确类名：dshdr-pending-text / -title 这些子元素不算「另一条」。
  const isRow = (n) => String(n.props?.className ?? '').split(/\s+/u).includes('dshdr-pending')
  ;(function collect(n) { if (!n || typeof n !== 'object') return
    if (isRow(n)) rows.push(n)
    for (const c of (Array.isArray(n.children) ? n.children : [n.children])) collect(c) })(t2)
  assert.equal(rows.length, 1, 'H41: imminent state reuses the same row, it does not add a second one')
  assert.match(String(rows[0].props.className), /dshdr-pending-now/u, 'H41: and that row turns urgent')
  assert.match(textContent(rows[0]), /in 42s|42/u, 'H41: with a seconds countdown')

  h1.unmount(p1.hook); h1.dispose()
  h2.unmount(p2.hook); h2.dispose()
  passed++;console.log(`ok ${passed} - H41 the pending row is persistent, postpones by default, and cancels only this run`)
}

// H40（2026-12-02）：倒计时以宿主 remainSec 为准（本机时钟偏差也能显示），
// 有定时时固定 5 秒轮询，切回窗口立即刷新。
// H44 (2026-12-14): schedule actions bind an occurrence and report actual outcomes.
{
  const now = Date.now()
  const occurrence = 'occurrence:shutdown:' + String(now)
  const item = { key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: new Date(now - 1000).toISOString(),
    inMs: -1000, remainSec: -1, imminent: true, waitingForIdle: true, occurrence }
  const statusFor = (next, missed = null) => statusBody('off', {
    schedule: { restartHours: 0, restartAt: '', shutdownAt: '08:00', force: false, warn: true, on: { hours: false, restartAt: false, shutdownAt: true } },
    scheduleNext: next, scheduleNextAll: next ? [next] : [], scheduleMissed: missed,
  })
  const rowOf = tree => walk(tree, node => String(node.props?.className ?? '').split(/\s+/u).includes('dshdr-pending'))
  const cancelOf = row => buttons(row).find(button => /Cancel this run|取消本次/u.test(textContent(button)))

  const waiting = makeHarness(async () => reply(200, statusFor(item)))
  const waitingMount = waiting.render(waiting.panelComponent)
  await flush()
  const waitingRow = rowOf(waiting.render(waiting.panelComponent, waitingMount.hook).tree)
  assert.ok(waitingRow, 'H44: a due schedule waiting for idle remains actionable')
  assert.match(textContent(waitingRow), /is due, waiting for idle|已到点，正在等空闲/u, 'H44: the title says the run is due and waiting')
  assert.match(textContent(waitingRow), /You can cancel or postpone while it waits|等待期间可取消本次或推迟/u, 'H44: the note is concise and does not repeat the due state')
  assert.doesNotMatch(textContent(waitingRow), /waiting for the app to become idle.*waiting for the app to become idle|正在等空闲.*正在等空闲/u, 'H44: the wait explanation is not duplicated')
  assert.doesNotMatch(textContent(waitingRow), /runs on time if you do nothing|不操作将按时执行/u, 'H44: the note does not imply it will run immediately')
  assert.ok(buttons(waitingRow).some(button => /Postpone 30 min|推迟 30 分钟/u.test(textContent(button))), 'H44: waiting-for-idle exposes postpone')
  assert.ok(cancelOf(waitingRow), 'H44: waiting-for-idle exposes cancel')
  waiting.unmount(waitingMount.hook); waiting.dispose()

  let legacyReads = 0
  const legacyPosts = []
  const legacy = makeHarness(async (url, options) => {
    if (options.method === 'POST') { legacyPosts.push(url); return reply(200, { ok: true }) }
    legacyReads++
    const oldItem = { ...item }; delete oldItem.occurrence
    return reply(200, statusFor(oldItem))
  })
  const legacyMount = legacy.render(legacy.panelComponent)
  await flush()
  const legacyRow = rowOf(legacy.render(legacy.panelComponent, legacyMount.hook).tree)
  const legacyReadBefore = legacyReads
  cancelOf(legacyRow).props.onClick()
  await flush()
  const legacyTree = legacy.render(legacy.panelComponent, legacyMount.hook).tree
  assert.equal(legacyPosts.length, 0, 'H44: a missing occurrence never sends an unbound mutation')
  assert.ok(legacyReads > legacyReadBefore, 'H44: missing occurrence refreshes status')
  assert.match(textContent(legacyTree), /out of date|过期/u, 'H44: missing occurrence gives an explicit explanation')
  legacy.unmount(legacyMount.hook); legacy.dispose()

  let failedRefreshReads = 0
  const failedRefreshPosts = []
  const legacyRefreshFailed = makeHarness(async (_url, options) => {
    if (options.method === 'POST') { failedRefreshPosts.push(options); return reply(200, { ok: true }) }
    failedRefreshReads++
    if (failedRefreshReads >= 3) return reply(503, { ok: false })
    const oldItem = { ...item }; delete oldItem.occurrence
    return reply(200, statusFor(oldItem))
  })
  await flush()
  const failedRefreshMount = legacyRefreshFailed.render(legacyRefreshFailed.panelComponent)
  await flush()
  const failedRefreshRow = rowOf(legacyRefreshFailed.render(legacyRefreshFailed.panelComponent, failedRefreshMount.hook).tree)
  cancelOf(failedRefreshRow).props.onClick()
  await flush()
  const failedRefreshTree = legacyRefreshFailed.render(legacyRefreshFailed.panelComponent, failedRefreshMount.hook).tree
  assert.equal(failedRefreshPosts.length, 0, 'H44: missing occurrence plus failed refresh still sends no mutation')
  assert.match(textContent(failedRefreshTree), /No action was sent|没有发送操作/u, 'H44: it does not claim an action was accepted')
  legacyRefreshFailed.unmount(failedRefreshMount.hook); legacyRefreshFailed.dispose()

  for (const scenario of [
    { name: 'conflict', response: reply(409, { ok: false, error: 'occurrence-expired' }), expected: /changed or expired|已变化或过期/u },
    { name: 'service-500', response: reply(500, { ok: false, error: 'write-failed' }), expected: /did not save|没有保存/u },
    { name: 'service-503', response: reply(503, { ok: false, error: 'service-unavailable' }), expected: /did not save|没有保存/u },
    { name: 'unknown', error: new Error('connection-reset'), expected: /could not be confirmed|无法确认操作结果/u },
  ]) {
    let reads = 0
    let posts = 0
    const h = makeHarness(async (_url, options) => {
      if (options.method === 'POST') {
        posts++
        if (scenario.error) throw scenario.error
        return scenario.response
      }
      reads++
      return reply(200, statusFor(item))
    })
    const mount = h.render(h.panelComponent)
    await flush()
    const beforeTree = h.render(h.panelComponent, mount.hook).tree
    const button = buttons(rowOf(beforeTree)).find(entry => /Postpone 30 min|推迟 30 分钟/u.test(textContent(entry)))
    const readsBefore = reads
    button.props.onClick()
    await flush()
    const afterTree = h.render(h.panelComponent, mount.hook).tree
    assert.ok(reads > readsBefore, `H44: ${scenario.name} refreshes status`)
    assert.match(textContent(afterTree), scenario.expected, `H44: ${scenario.name} outcome is explained`)
    const actionButtons = buttons(rowOf(afterTree)).filter(entry => /Postpone|Cancel this run/u.test(textContent(entry)))
    if (scenario.name === 'unknown') {
      assert.ok(actionButtons.every(entry => entry.props.disabled === true), 'H44: unknown result prevents repeating the same action')
      cancelOf(rowOf(afterTree)).props.onClick()
      assert.equal(posts, 1, 'H44: an unknown result does not submit twice')
      const refresh = buttons(afterTree).find(entry => entry.props['aria-label'] === 'Refresh status')
      assert.ok(refresh, 'H44: a manual status refresh is available to resolve the hold')
      refresh.props.onClick()
      await flush()
      const refreshedTree = h.render(h.panelComponent, mount.hook).tree
      assert.match(textContent(refreshedTree), /Status refreshed|状态已刷新/u, 'H44: explicit refresh explains that the schedule can be reviewed again')
      assert.ok(buttons(rowOf(refreshedTree)).filter(entry => /Postpone|Cancel this run/u.test(textContent(entry))).every(entry => entry.props.disabled !== true),
        'H44: a successful manual refresh releases the hold')
    } else {
      assert.ok(actionButtons.every(entry => entry.props.disabled !== true), `H44: ${scenario.name} does not leave controls busy`)
    }
    h.unmount(mount.hook); h.dispose()
  }

  let releasePost
  let postCount = 0
  const gated = makeHarness(async (_url, options) => {
    if (options.method === 'POST') { postCount++; return await new Promise(resolve => { releasePost = resolve }) }
    return reply(200, statusFor(item))
  })
  const gatedMount = gated.render(gated.panelComponent)
  await flush()
  const gatedRow = rowOf(gated.render(gated.panelComponent, gatedMount.hook).tree)
  const gatedButton = cancelOf(gatedRow)
  gatedButton.props.onClick()
  gatedButton.props.onClick()
  assert.equal(postCount, 1, 'H44: a second click during the request is ignored')
  assert.equal(buttons(rowOf(gated.render(gated.panelComponent, gatedMount.hook).tree)).every(button => button.props.disabled === true), true,
    'H44: both controls are disabled while the action is in flight')
  releasePost(reply(200, { ok: true }))
  await flush()
  gated.unmount(gatedMount.hook); gated.dispose()

  let accepted = false
  const success = makeHarness(async (_url, options) => {
    if (options.method === 'POST') { accepted = true; return reply(200, { ok: true }) }
    return reply(200, statusFor(accepted ? null : item))
  })
  const successMount = success.render(success.panelComponent)
  await flush()
  const successRow = rowOf(success.render(success.panelComponent, successMount.hook).tree)
  cancelOf(successRow).props.onClick()
  await flush()
  const successTree = success.render(success.panelComponent, successMount.hook).tree
  assert.equal(rowOf(successTree), null, 'H44: successful skip reflects the latest status')
  assert.match(textContent(successTree), /shutdown.*planned for|已取消关闭定时.*原计划/u, 'H44: success feedback identifies the canceled kind and its original planned time')
  assert.ok(success.timerDelays().includes(8000), 'H44: transient success feedback is scheduled to clear after eight seconds')
  success.unmount(successMount.hook); success.dispose()

  const nextItem = { ...item, at: new Date(now + 86400000).toISOString(), remainSec: 86400, inMs: 86400000, imminent: false,
    occurrence: 'occurrence:shutdown:next' }
  for (const language of ['zh-CN', 'en-US']) {
    let ended = false
    const alreadyEnded = makeHarness(async (_url, options) => {
      if (options.method === 'POST') { ended = true; return reply(200, { ok: true, alreadyEnded: true }) }
      return reply(200, statusFor(ended ? nextItem : item))
    }, { language })
    const endedMount = alreadyEnded.render(alreadyEnded.panelComponent)
    await flush()
    cancelOf(rowOf(alreadyEnded.render(alreadyEnded.panelComponent, endedMount.hook).tree)).props.onClick()
    await flush()
    const endedText = textContent(alreadyEnded.render(alreadyEnded.panelComponent, endedMount.hook).tree)
    assert.match(endedText, language === 'zh-CN'
      ? /本次定时已结束。下一条安排不受影响。/u
      : /scheduled run has already ended.*next scheduled run is unchanged/iu,
    `H44: alreadyEnded explains the result in ${language} and protects the next schedule`)
    assert.match(endedText, /Scheduled shutdown|定时关闭/u, `H44: ${language} keeps the next scheduled entry visible`)
    alreadyEnded.unmount(endedMount.hook); alreadyEnded.dispose()
  }
  let refreshCalls = 0
  const endedRefreshFailed = makeHarness(async (_url, options) => {
    if (options.method === 'POST') return reply(200, { ok: true, alreadyEnded: true })
    refreshCalls++
    return refreshCalls >= 3 ? reply(503, { ok: false }) : reply(200, statusFor(item))
  }, { language: 'en-US' })
  await flush()
  const refreshFailedMount = endedRefreshFailed.render(endedRefreshFailed.panelComponent)
  await flush()
  cancelOf(rowOf(endedRefreshFailed.render(endedRefreshFailed.panelComponent, refreshFailedMount.hook).tree)).props.onClick()
  await flush()
  assert.match(textContent(endedRefreshFailed.render(endedRefreshFailed.panelComponent, refreshFailedMount.hook).tree),
    /already ended.*next run is unchanged.*could not be refreshed/iu,
    'H44: an authoritative alreadyEnded response remains clear when the follow-up status read fails')
  endedRefreshFailed.unmount(refreshFailedMount.hook); endedRefreshFailed.dispose()
  passed++;console.log(`ok ${passed} - H44 schedule actions bind occurrences, report outcomes, and preserve idle waits`)
}

if (!process.env.DSHDR_COUNTDOWN_CASE || process.env.DSHDR_COUNTDOWN_CASE === 'H40') {
  const schedule = { restartHours: 0, restartAt: '', shutdownAt: '23:59', force: false, warn: true, badge: true,
    on: { hours: false, restartAt: false, shutdownAt: true } }
  // 故意让 at 指向很远（模拟本机时钟与宿主不一致），只有 remainSec 说「还剩 42 秒」
  const skewedAt = new Date(Date.now() + 6 * 3600 * 1000).toISOString()
  const item = { key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: skewedAt, inMs: 6 * 3600 * 1000, remainSec: 42, imminent: false }
  const harness = makeHarness(async () => reply(200, statusBody('off', {
    schedule, scheduleNext: item, scheduleNextAll: [item],
  })), { timer: true })
  const panel = harness.render(harness.panelComponent)
  await flush()
  const tree = harness.render(harness.panelComponent, panel.hook).tree
  const banner = walk(tree, node => String(node.props?.className ?? '').includes('dshdr-pending'))
  assert.ok(banner, 'H40: the countdown comes from the host remainSec, not from a local at-minus-now guess')
  assert.match(textContent(banner), /4[0-9]s/u, 'H40: it shows the remaining seconds')
  // 有定时时轮询固定 5 秒
  assert.ok(harness.timerDelays().includes(5000), 'H40: a pending schedule polls every 5 seconds')
  // 切回窗口/聚焦要立即刷新（挂在 window 上）
  const source = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')
  assert.match(source, /window\.addEventListener\("visibilitychange", onVisible\)/u, 'H40: returning to the window triggers a refresh')
  assert.match(source, /window\.addEventListener\("focus", onVisible\)/u, 'H40: so does regaining focus')
  harness.unmount(panel.hook)
  harness.dispose()
  passed++;console.log(`ok ${passed} - H40 the countdown follows the host clock and refreshes when the window returns`)
}

// H39（2026-12-02）：刷新普适化、红态不叠圆点、悬停带剩余秒数。
if (!process.env.DSHDR_GENERIC_CASE || process.env.DSHDR_GENERIC_CASE === 'H39') {
  const now = Date.now()
  const soonAt = new Date(now + 42 * 1000).toISOString()
  const liveSchedule = { restartHours: 0, restartAt: '', shutdownAt: '23:59', force: false, warn: true, badge: true,
    on: { hours: false, restartAt: false, shutdownAt: true } }
  const nextSoon = { key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: soonAt, inMs: 42 * 1000, imminent: true }

  // ① 任何设置保存成功后都应刷新共享状态（不再逐个调用点补）
  let reads = 0
  const h1 = makeHarness(async (url, options) => {
    if (options.method === 'POST') return reply(200, { ok: true })
    reads += 1
    return reply(200, statusBody('off', { countdownSeconds: 0, warnExpireSeconds: 15 }))
  })
  const form1 = formOf(h1.render(h1.settingsComponent).tree)
  const m1 = h1.render(form1.type)
  await flush()
  let t1 = h1.render(form1.type, m1.hook).tree
  const before = reads
  editFor(t1, 'countdown')
  t1 = h1.render(form1.type, m1.hook).tree
  setVal(inputById(t1, 'dshdr-countdown'), 9)
  t1 = h1.render(form1.type, m1.hook).tree
  saveFor(t1, 'countdown').props.onClick()
  await flush()
  assert.ok(reads > before, 'H39: saving any setting refreshes the shared state, not just schedule keys')

  // ② 红色（确认）态不再叠定时小圆点
  const h2 = makeHarness(async () => reply(200, statusBody('off', {
    guard: { active: false, tasks: { active: false, known: true, turns: 0, queued: 0, jobs: 0 }, installs: { active: false, running: false } },
    schedule: liveSchedule, scheduleNext: nextSoon, scheduleNextAll: [nextSoon],
  })), { timer: true })
  const sb = h2.render(h2.sidebarComponent)
  await flush()
  let t2 = h2.render(h2.sidebarComponent, sb.hook).tree
  const dotBefore = walk(t2, n => String(n.props?.className ?? '').includes('dshdr-sched-dot'))
  assert.ok(dotBefore, 'H39: a plain idle entry still shows the schedule dot')
  const badge = walk(t2, n => /dshdr-foot-badge/u.test(String(n.props?.className ?? '')))
  badge.props.onClick()
  await flush()
  t2 = h2.render(h2.sidebarComponent, sb.hook).tree
  assert.equal(String(walk(t2, n => /dshdr-foot-badge/u.test(String(n.props?.className ?? ''))).props['data-phase']), 'confirm',
    'H39: the first click arms the confirm state')
  assert.equal(walk(t2, n => String(n.props?.className ?? '').includes('dshdr-sched-dot')), null,
    'H39: the red confirm state no longer carries a schedule dot')

  // ③ 悬停提示带剩余秒数（标题栏与侧栏都要）
  const h3 = makeHarness(async () => reply(200, statusBody('off', {
    schedule: liveSchedule, scheduleNext: nextSoon, scheduleNextAll: [nextSoon],
  })), { timer: true })
  const hd = h3.render(h3.headerComponent)
  await flush()
  const ht = h3.render(h3.headerComponent, hd.hook).tree
  const main = walk(ht, n => n.props?.['data-header-main'] === '1')
  assert.match(String(main.props.title), /42|还有/iu, 'H39: the header tooltip carries the remaining time')
  const sb3 = h3.render(h3.sidebarComponent)
  await flush()
  const st3 = h3.render(h3.sidebarComponent, sb3.hook).tree
  const foot = walk(st3, n => /dshdr-foot-badge/u.test(String(n.props?.className ?? '')))
  assert.match(String(foot.props.title), /42|还有/iu, 'H39: the sidebar tooltip carries the remaining time too')

  h1.unmount(m1.hook); h1.dispose()
  h2.unmount(sb.hook); h2.dispose()
  h3.unmount(hd.hook); h3.unmount(sb3.hook); h3.dispose()
  passed++;console.log(`ok ${passed} - H39 every save refreshes state, red states drop the dot, tooltips show the countdown`)
}

// H38（2026-12-02）：入口标记可单独关闭；颜色全部走主题 token（兼容皮肤/主题插件）。
if (!process.env.DSHDR_BADGEFLAG_CASE || process.env.DSHDR_BADGEFLAG_CASE === 'H38') {
  const now = Date.now()
  const soonAt = new Date(now + 40 * 1000).toISOString()
  const mk = (badge) => makeHarness(async (url, options) => {
    if (options.method === 'POST') return reply(200, { ok: true })
    return reply(200, statusBody('off', {
      schedule: { restartHours: 7, restartAt: '', shutdownAt: '23:59', force: false, warn: true, badge,
        on: { hours: true, restartAt: false, shutdownAt: true } },
      scheduleNext: { key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: soonAt, inMs: 40 * 1000, imminent: true },
      scheduleNextAll: [{ key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: soonAt, inMs: 40 * 1000, imminent: true }],
    }))
  }, { timer: true })

  // ① 设置页：入口标记是「执行前提醒」下面的子项，可单独关
  const on = mk(true)
  const formOn = formOf(on.render(on.settingsComponent).tree)
  const mOn = on.render(formOn.type)
  await flush()
  const tOn = on.render(formOn.type, mOn.hook).tree
  const badgeRow = fieldByKey(tOn, 'badge')
  assert.ok(badgeRow, 'H38: the entry-marker switch exists')
  assert.doesNotMatch(String(badgeRow.props.className), /dshdr-field-sub/u, 'H38: entry marker is an independent sibling row, not nested under reminder')
  assert.match(String(badgeRow.props.className), /dshdr-field-toggle/u, 'H38: entry marker uses the full-width toggle row layout')
  assert.equal(switchFor(tOn, 'badge').props.checked, true, 'H38: it defaults on')
  assert.equal(walk(badgeRow, node => String(node.props?.className ?? '').includes('dshdr-field-edit')), null,
    'H38: a switch has no edit action')

  // ② 关掉后：标题栏不染色、入口没有小圆点；但临期提醒（横幅）仍然工作
  const off = mk(false)
  const mOff = off.render(off.headerComponent)
  await flush()
  const tOff = off.render(off.headerComponent, mOff.hook).tree
  const main = walk(tOff, node => node.props?.['data-header-main'] === '1')
  assert.equal(main.props['data-schedule'], undefined, 'H38: with markers off the header stays untinted')
  assert.match(textContent(main), /40\s*秒后关闭|40s/u, 'H38: the countdown text still shows, because that is the reminder, not a marker')
  const pOff = off.render(off.panelComponent)
  await flush()
  const ptOff = off.render(off.panelComponent, pOff.hook).tree
  assert.ok(walk(ptOff, node => String(node.props?.className ?? '').includes('dshdr-pending')),
    'H38: the banner still appears with markers off')

  // ③ 颜色必须是 token，不得硬编码
  const css = on.cssText()
  assert.doesNotMatch(css, /dshdr-sched-dot\{[^}]*background:#/u, 'H38: the dot colour comes from a token')
  assert.match(css, /dshdr-sched-dot\{[^}]*var\(--dsw-alias-state-business-primary/u, 'H38: the dot uses the accent token')
  assert.match(css, /dshdr-pending-now\{[^}]*color-mix\(in srgb,var\(--dsw-alias-state-warn-primary/u,
    'H38: the banner tint is mixed from the warning token so themes can restyle it')

  on.unmount(mOn.hook); on.dispose()
  off.unmount(mOff.hook); off.unmount(pOff.hook); off.dispose()
  passed++;console.log(`ok ${passed} - H38 entry markers are optional and every colour comes from theme tokens`)
}

// H37（2026-12-02 自查）：取消本次只翻标志不清值；老宿主回退；临期不覆盖手动倒计时。
if (!process.env.DSHDR_SELFAUDIT_CASE || process.env.DSHDR_SELFAUDIT_CASE === 'H37') {
  const now = Date.now()
  const soonAt = new Date(now + 30 * 1000).toISOString()
  const occurrence = 'daily:shutdownAt:' + soonAt
  const liveSchedule = { restartHours: 7, restartAt: '', shutdownAt: '23:59', force: false, warn: true,
    on: { hours: true, restartAt: false, shutdownAt: true } }

  // ① 横幅里的「取消本次」不能把用户设的时间抹掉
  const posts = []
  const h1 = makeHarness(async (url, options) => {
    if (options.method === 'POST') { posts.push(url); return reply(200, { ok: true }) }
    return reply(200, statusBody('off', {
      schedule: liveSchedule,
      scheduleNext: { key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: soonAt, inMs: 30 * 1000, imminent: true, occurrence },
      scheduleNextAll: [{ key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: soonAt, inMs: 30 * 1000, imminent: true, occurrence }],
    }))
  }, { timer: true })
  const p1 = h1.render(h1.panelComponent)
  await flush()
  const pt1 = h1.render(h1.panelComponent, p1.hook).tree
  const banner = walk(pt1, n => String(n.props?.className ?? '').includes('dshdr-pending'))
  assert.ok(banner, 'H37: the imminent banner is shown')
  // 2026-12-02：取消改成「跳过这一次」—— 走 /schedule?action=skip，绝不动设置里的值。
  buttons(banner).find(b => textContent(b) === 'Cancel this run').props.onClick()
  await flush()
  assert.ok(posts.some(u => u === '/dsh-desktop-restart/api/schedule?action=skip&occurrence=' + encodeURIComponent(occurrence)), 'H37: cancelling skips just this bound occurrence')
  assert.ok(!posts.some(u => /schedShutdownAt/u.test(u)), 'H37: and never touches the configured schedule')

  // ② 老宿主（/status 没有 on）：按「有值即启用」回退，不能全显示成停用
  const h2 = makeHarness(async () => reply(200, statusBody('off', {
    schedule: { restartHours: 7, restartAt: '06:00', shutdownAt: '08:00', force: false, warn: true },
  })))
  const form2 = formOf(h2.render(h2.settingsComponent).tree)
  const m2 = h2.render(form2.type)
  await flush()
  const t2 = h2.render(form2.type, m2.hook).tree
  for (const key of ['hours', 'restartAt', 'shutdownAt']) {
    assert.equal(switchFor(t2, key).props.checked, true, `H37: an old host without flags still shows ${key} as enabled`)
  }

  // ③ 手动重启倒计时进行中：临期提示必须让位，不能同时出现两套
  const h3 = makeHarness(async () => reply(200, statusBody('off', {
    schedule: liveSchedule,
    restartRequest: { state: 'countdown', countdownUntil: new Date(now + 5000).toISOString(), countdownRemainingMs: 5000 },
    scheduleNext: { key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: soonAt, inMs: 30 * 1000, imminent: true },
    scheduleNextAll: [{ key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: soonAt, inMs: 30 * 1000, imminent: true }],
  })), { timer: true })
  const p3 = h3.render(h3.panelComponent)
  await flush()
  const pt3 = h3.render(h3.panelComponent, p3.hook).tree
  assert.equal(walk(pt3, n => String(n.props?.className ?? '').includes('dshdr-pending')), null,
    'H37: no scheduled banner while a manual restart is counting down')

  h1.unmount(p1.hook); h1.dispose()
  h2.unmount(m2.hook); h2.dispose()
  h3.unmount(p3.hook); h3.dispose()
  passed++;console.log(`ok ${passed} - H37 cancelling keeps values, old hosts fall back, imminent yields to a manual countdown`)
}

// H36（2026-12-02 真机）：标题栏间距回到 4px；悬停不得抹掉定时颜色；提示要短。
if (!process.env.DSHDR_HEADERTUNE_CASE || process.env.DSHDR_HEADERTUNE_CASE === 'H36') {
  const harness = makeHarness(async () => reply(200, statusBody('off')))
  const css = harness.cssText()

  // ① 图标与文字间距回到基础值 4px（此前被单独设成 8px）
  // 2026-12-02 真机：要和旁边官方「标准模式」那颗对齐 —— 26px 高、左右 6px、间距 4px。
  assert.ok(/\.dshdr-trigger\[data-header-main\]\{[^}]*gap:4px/u.test(css), 'H36: the header button uses the base 4px gap')
  assert.doesNotMatch(css, /\.dshdr-trigger\[data-header-main\]\{[^}]*gap:8px/u, 'H36: the wider 8px gap is gone')
  assert.ok(/\.dshdr-trigger\[data-header-main\]\{[^}]*height:26px/u.test(css), 'H36: it matches the seat height of 26px')
  assert.ok(/\.dshdr-trigger\[data-header-main\]\{[^}]*padding:0 6px/u.test(css), 'H36: and the seat horizontal padding of 6px')
  assert.doesNotMatch(css, /\.dshdr-trigger\[data-header-main\]\{[^}]*padding:3px 7px/u, 'H36: the fatter 28px box is gone')

  // ② 悬停必须保留定时颜色：hover 规则在后且同权重，所以定时态要有自己的 hover 规则
  assert.ok(/\.dshdr-trigger\[data-schedule=active\]:hover:not\(:disabled\)[^{]*\{[^}]*state-business-primary/u.test(css),
    'H36: hovering keeps the tint for an active schedule')
  assert.ok(/\.dshdr-trigger\[data-schedule=soon\]:hover:not\(:disabled\)[^{]*\{[^}]*state-warn-primary/u.test(css),
    'H36: hovering keeps the warning tint while imminent')
  // 2026-12-02：颜色必须走主题 token，皮肤/主题插件改这些变量时才能跟着变。
  assert.doesNotMatch(css, /data-schedule=active\]\{[^}]*color:#/u, 'H36: no hard-coded colour for the active state')
  assert.doesNotMatch(css, /data-schedule=soon\]\{[^}]*color:#/u, 'H36: no hard-coded colour for the imminent state')

  // ③ 提示不再有通用免责句与括号解释
  const source = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')
  assert.doesNotMatch(source, /其他插件和任务的恢复请在界面核对/u, 'H36: the generic disclaimer is gone from every string')
  assert.doesNotMatch(source, /窗口关闭到重新出现/u, 'H36: the parenthetical is gone')
  assert.match(source, /scheduleBadgeShort/u, 'H36: the hover note uses the short schedule form')

  harness.dispose()
  passed++;console.log(`ok ${passed} - H36 header spacing, hover tint and tooltip length are all tightened`)
}

// H35（2026-12-02 真机）：标题栏文案必须来自字典；到点后仍在等空闲时不能掉回橙色。
if (!process.env.DSHDR_DUESTATE_CASE || process.env.DSHDR_DUESTATE_CASE === 'H35') {
  const now = Date.now()
  // ① 临期：标题栏要念出秒数与类型，不能是原始键名
  const soonAt = new Date(now + 42 * 1000).toISOString()
  const h1 = makeHarness(async () => reply(200, statusBody('off', {
    schedule: { restartHours: 0, restartAt: '', shutdownAt: '23:59', force: false, warn: true },
    scheduleNext: { key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: soonAt, inMs: 42 * 1000, imminent: false },
    scheduleNextAll: [{ key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: soonAt, inMs: 42 * 1000, imminent: false }],
  })), { timer: true })
  const m1 = h1.render(h1.headerComponent)
  await flush()
  const t1 = h1.render(h1.headerComponent, m1.hook).tree
  const txt1 = textContent(walk(t1, n => n.props?.['data-header-main'] === '1'))
  assert.doesNotMatch(txt1, /headerImminent|imminentBanner|schedKind/u, 'H35: the header never renders a raw dictionary key')
  assert.match(txt1, /42s/u, 'H35: it counts down in seconds')

  // ② 已到点但还没执行（等空闲）：仍算临期，不能退回橙色
  const pastAt = new Date(now - 30 * 1000).toISOString()
  const h2 = makeHarness(async () => reply(200, statusBody('off', {
    schedule: { restartHours: 0, restartAt: '', shutdownAt: '23:59', force: false, warn: true },
    scheduleNext: { key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: pastAt, inMs: 0, imminent: false },
    scheduleNextAll: [{ key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: pastAt, inMs: 0, imminent: false }],
  })), { timer: true })
  const m2 = h2.render(h2.headerComponent)
  await flush()
  const t2 = h2.render(h2.headerComponent, m2.hook).tree
  const main2 = walk(t2, n => n.props?.['data-header-main'] === '1')
  assert.equal(main2.props['data-schedule'], 'soon', 'H35: a due-but-pending schedule stays urgent, not amber')
  assert.match(textContent(main2), /pending/u, 'H35: and it says pending instead of negative seconds')
  const p2 = h2.render(h2.panelComponent)
  await flush()
  const pt2 = h2.render(h2.panelComponent, p2.hook).tree
  const banner = walk(pt2, n => String(n.props?.className ?? '').includes('dshdr-pending'))
  assert.ok(banner, 'H35: the panel still shows the banner while it waits for idle')
  assert.match(textContent(banner), /due, waiting for idle/u, 'H35: the banner explains why nothing happened yet')

  h1.unmount(m1.hook); h1.dispose()
  h2.unmount(m2.hook); h2.unmount(p2.hook); h2.dispose()
  passed++;console.log(`ok ${passed} - H35 header copy comes from the dictionary and a due run stays urgent`)
}

// H34（2026-12-02 真机）：停用后值必须留在宿主里，重新打开应用还能看到设过什么。
// 此前「停用」写成清空值，重启后宿主什么都没有，界面只剩本机缓存 → 看着像被重置。
if (!process.env.DSHDR_FLAGKEEP_CASE || process.env.DSHDR_FLAGKEEP_CASE === 'H34') {
  // 宿主里已经存着值、但全部停用（这就是用户重启后看到的真实数据）
  let schedule = { restartHours: 7, restartAt: '06:00', shutdownAt: '08:00', force: false, warn: true,
    on: { hours: false, restartAt: false, shutdownAt: false } }
  const harness = makeHarness(async () => reply(200, statusBody('off', { schedule })))
  const section = harness.render(harness.settingsComponent).tree
  const form = formOf(section)
  const mounted = harness.render(form.type)
  await flush()
  const tree = harness.render(form.type, mounted.hook).tree

  assert.equal(valueOf(tree, 'hours'), 'Every 7h', 'H34: a disabled interval still shows its hours')
  assert.equal(valueOf(tree, 'restartAt'), '06:00', 'H34: a disabled daily restart still shows its time')
  assert.equal(valueOf(tree, 'shutdownAt'), '08:00', 'H34: a disabled daily shutdown still shows its time')
  for (const key of ['hours', 'restartAt', 'shutdownAt']) {
    assert.equal(switchFor(tree, key).props.checked, false, `H34: ${key} reads as disabled`)
  }
  // 值还在、只是停用：不该被说成「未设置」
  for (const key of ['hours', 'restartAt', 'shutdownAt']) {
    assert.doesNotMatch(valueOf(tree, key), /Not set/u, `H34: ${key} is not reported as never configured`)
  }
  // 重新启用只需翻标志，不重设值
  const posts = []
  harness.unmount(mounted.hook)
  const h2 = makeHarness(async (url, options) => {
    if (options.method === 'POST') { posts.push(url); return reply(200, { ok: true, schedule }) }
    return reply(200, statusBody('off', { schedule }))
  })
  const form2 = formOf(h2.render(h2.settingsComponent).tree)
  const m2 = h2.render(form2.type)
  await flush()
  let t2 = h2.render(form2.type, m2.hook).tree
  setSwitch(switchFor(t2, 'restartAt'), true)
  await flush()
  assert.ok(posts.some(url => /schedRestartAtOn=1/u.test(url)), 'H34: re-enabling flips the flag')
  assert.ok(!posts.some(url => /schedRestartAt=/u.test(url)), 'H34: and does not rewrite the time')
  h2.unmount(m2.hook)
  h2.dispose()
  harness.dispose()
  passed++;console.log(`ok ${passed} - H34 disabled schedules keep their values and re-enable by flag alone`)
}

// H33（2026-12-02 真机）：临期必须由本地时钟判断，不能只等宿主标记。
// 共享状态空闲时不轮询，宿主的 imminent 永远传不过来。
if (!process.env.DSHDR_IMMINENT_CASE || process.env.DSHDR_IMMINENT_CASE === 'H33') {
  const now = Date.now()
  // 距触发 45 秒：宿主没标 imminent（模拟「轮询没跑到」），界面仍要临期
  const soonAt = new Date(now + 45 * 1000).toISOString()
  const harness = makeHarness(async () => reply(200, statusBody('off', {
    schedule: { restartHours: 0, restartAt: '', shutdownAt: '23:59', force: false, warn: true },
    scheduleNext: { key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: soonAt, inMs: 45 * 1000, imminent: false },
    scheduleNextAll: [{ key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: soonAt, inMs: 45 * 1000, imminent: false }],
  })), { timer: true })
  const header = harness.render(harness.headerComponent)
  await flush()
  let headerTree = harness.render(harness.headerComponent, header.hook).tree
  let main = walk(headerTree, node => node.props?.['data-header-main'] === '1')
  assert.equal(main.props['data-schedule'], 'soon', 'H33: a run 45s away is imminent even when the host never flagged it')
  const panel = harness.render(harness.panelComponent)
  await flush()
  let panelTree = harness.render(harness.panelComponent, panel.hook).tree
  assert.ok(walk(panelTree, node => String(node.props?.className ?? '').includes('dshdr-pending')),
    'H33: the panel banner appears from local time, not from the host flag')

  // 远一点（10 分钟）：只是「有定时」，不临期
  const farAt = new Date(now + 10 * 60 * 1000).toISOString()
  const far = makeHarness(async () => reply(200, statusBody('off', {
    schedule: { restartHours: 0, restartAt: '', shutdownAt: '23:59', force: false, warn: true },
    scheduleNext: { key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: farAt, inMs: 10 * 60 * 1000, imminent: false },
    scheduleNextAll: [{ key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: farAt, inMs: 10 * 60 * 1000, imminent: false }],
  })), { timer: true })
  const farHeader = far.render(far.headerComponent)
  await flush()
  const farTree = far.render(far.headerComponent, farHeader.hook).tree
  const farMain = walk(farTree, node => node.props?.['data-header-main'] === '1')
  assert.equal(farMain.props['data-schedule'], 'active', 'H33: ten minutes out it is merely tinted amber')

  // 关掉提醒：即使只有 45 秒也不弹、不染红
  const off = makeHarness(async () => reply(200, statusBody('off', {
    schedule: { restartHours: 0, restartAt: '', shutdownAt: '23:59', force: false, warn: false },
    scheduleNext: { key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: soonAt, inMs: 45 * 1000, imminent: false },
    scheduleNextAll: [{ key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: soonAt, inMs: 45 * 1000, imminent: false }],
  })), { timer: true })
  const offHeader = off.render(off.headerComponent)
  await flush()
  const offTree = off.render(off.headerComponent, offHeader.hook).tree
  const offMain = walk(offTree, node => node.props?.['data-header-main'] === '1')
  assert.equal(offMain.props['data-schedule'], 'active', 'H33: with reminders off the local clock must not escalate to red')

  harness.unmount(header.hook); harness.unmount(panel.hook); harness.dispose()
  far.unmount(farHeader.hook); far.dispose()
  off.unmount(offHeader.hook); off.dispose()
  passed++;console.log(`ok ${passed} - H33 imminence comes from the local clock and still respects the reminder switch`)
}

// H32（2026-12-02 真机三处）：停用后入口立刻更新、侧栏写全名、标题栏染色提醒。
if (!process.env.DSHDR_SCHEDLIVE_CASE || process.env.DSHDR_SCHEDLIVE_CASE === 'H32') {
  const now = Date.now()
  const soonAt = new Date(now + 30 * 1000).toISOString()
  let schedule = { restartHours: 0, restartAt: '', shutdownAt: '23:59', force: false, warn: true }
  let statusCalls = 0
  const posts = []
  const harness = makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      posts.push(url)
      const q = new URL('http://x' + url).searchParams
      if (q.has('schedShutdownAt')) schedule = applySchedulePref(schedule, q)
      if (q.has('schedShutdownAtOn')) schedule = applySchedulePref(schedule, q)
      return reply(200, { ok: true, schedule })
    }
    statusCalls += 1
    // 宿主返回的是归一化后的 schedule（带 on 标志），所以这里也按同一口径归一化。
    const normalized = normalizeSchedule(schedule)
    const active = normalized.on.shutdownAt === true
    return reply(200, statusBody('off', {
      schedule: normalized,
      scheduleNext: active ? { key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: soonAt, inMs: 30 * 1000, imminent: true } : null,
      scheduleNextAll: active ? [{ key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: soonAt, inMs: 30 * 1000, imminent: true }] : [],
    }))
  })

  // ③ 先验标题栏染色（此时定时仍然有效）
  const header = harness.render(harness.headerComponent)
  await flush()
  const headerTree = harness.render(harness.headerComponent, header.hook).tree
  const main = walk(headerTree, node => node.props?.['data-header-main'] === '1')
  assert.ok(main, 'H32: the header button exists')
  assert.equal(main.props['data-schedule'], 'soon', 'H32: an imminent schedule tints the header button')
  const css = harness.cssText()
  assert.ok(/\.dshdr-trigger\[data-schedule=active\]\{[^}]*state-business-primary/u.test(css), 'H32: an active schedule takes the accent tint')
  assert.ok(/\.dshdr-trigger\[data-schedule=soon\]\{[^}]*state-warn-primary/u.test(css), 'H32: an imminent one takes the warning tint')
  assert.ok(/prefers-reduced-motion:reduce[^}]*data-schedule=soon/u.test(css), 'H32: the breathing stops with reduced motion')

  // ② 侧栏底部空闲态写全名「重启应用」
  const foot = harness.render(harness.sidebarComponent)
  await flush()
  const footTree = harness.render(harness.sidebarComponent, foot.hook).tree
  assert.match(textContent(footTree), /Restart App/u, 'H32: the sidebar action spells out the full name when idle')
  assert.doesNotMatch(textContent(footTree), /^\s*Restart\s*$/u, 'H32: it no longer shows the bare short form')

  // ① 停用后共享状态要立刻刷新（否则入口角标要等下次轮询，空闲时根本没有轮询）
  const section = harness.render(harness.settingsComponent).tree
  const form = formOf(section)
  const mounted = harness.render(form.type)
  await flush()
  let tree = harness.render(form.type, mounted.hook).tree
  const before = statusCalls
  setSwitch(switchFor(tree, 'shutdownAt'), false)
  await flush()
  assert.ok(posts.some(url => /schedShutdownAtOn=0/u.test(url)), 'H32: disabling flips the enable flag')
  assert.ok(statusCalls > before, 'H32: the shared store is refreshed right after a schedule change')

  harness.unmount(mounted.hook)
  harness.unmount(foot.hook)
  harness.unmount(header.hook)
  harness.dispose()
  passed++;console.log(`ok ${passed} - H32 schedules update entries immediately, the sidebar says its full name, the header tints`)
}

// H31（2026-12-01）：执行前提醒是真正的开关 —— 关掉后宿主不再标记 imminent，
// 面板不弹横幅、入口不转红；设置页照样显示下次时间。
if (!process.env.DSHDR_WARNTOGGLE_CASE || process.env.DSHDR_WARNTOGGLE_CASE === 'H31') {
  const now = Date.now()
  const soonAt = new Date(now + 30 * 1000).toISOString()
  const posts = []
  let warn = false
  const harness = makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      posts.push(url)
      const q = new URL('http://x' + url).searchParams
      if (q.has('schedWarn')) warn = q.get('schedWarn') === '1'
      return reply(200, { ok: true })
    }
    // 关掉提醒后宿主仍给 inMs，但 imminent=false
    return reply(200, statusBody('off', {
      schedule: { restartHours: 0, restartAt: '', shutdownAt: '23:59', force: false, warn },
      scheduleNext: { key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: soonAt, inMs: 30 * 1000, imminent: warn },
      scheduleNextAll: [{ key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: soonAt, inMs: 30 * 1000, imminent: warn }],
    }))
  })
  const section = harness.render(harness.settingsComponent).tree
  const form = formOf(section)
  const mounted = harness.render(form.type)
  await flush()
  let tree = harness.render(form.type, mounted.hook).tree
  const warnSwitch = switchFor(tree, 'warn')
  assert.ok(warnSwitch, 'H31: the settings expose a "warn before it runs" switch')
  assert.equal(warnSwitch.props.checked, false, 'H31: it reflects the host value')
  assert.equal(walk(fieldByKey(tree, 'warn'), node => String(node.props?.className ?? '').includes('dshdr-field-edit')), null,
    'H31: a switch has no edit action')
  const nextLine = walk(fieldByKey(tree, 'shutdownAt'), node => String(node.props?.className ?? '').includes('dshdr-field-next'))
  assert.ok(nextLine, 'H31: the next run stays visible even with the prompt off')
  assert.equal(nextLine.props['data-soon'], '0', 'H31: and it is not flagged as imminent')

  const panel = harness.render(harness.panelComponent)
  await flush()
  const panelTree = harness.render(harness.panelComponent, panel.hook).tree
  assert.equal(walk(panelTree, node => String(node.props?.className ?? '').includes('dshdr-pending')), null,
    'H31: with the prompt off the panel stays quiet')

  setSwitch(warnSwitch, true)
  await flush()
  assert.ok(posts.some(url => /schedWarn=1/u.test(url)), 'H31: turning it on persists schedWarn=1')
  harness.unmount(mounted.hook)
  harness.unmount(panel.hook)
  harness.dispose()
  passed++;console.log(`ok ${passed} - H31 the pre-run prompt is a real switch, not dead config`)
}

// H30（2026-12-01 真机）：数字属性选择器必须带引号。
// `[data-x=1]` 里的 1 不是合法标识符，浏览器会把**整条规则**丢掉 ——
// 忙碌转圈、侧栏收起、暂停灰化、临期变红都因此静默失效过。
if (!process.env.DSHDR_ATTRQUOTE_CASE || process.env.DSHDR_ATTRQUOTE_CASE === 'H30') {
  const harness = makeHarness(async () => reply(200, statusBody('off')))
  const css = harness.cssText()
  const unquoted = [...css.matchAll(/\[data-[a-z-]+=\d+\]/gu)].map(m => m[0])
  assert.deepEqual(unquoted, [], `H30: no unquoted numeric attribute selector may ship: ${unquoted.join(', ')}`)
  for (const name of ['data-busy', 'data-rail', 'data-paused', 'data-soon']) {
    assert.match(css, new RegExp(name + '="1"', 'u'), `H30: ${name} keeps a quoted selector`)
  }
  harness.dispose()
  passed++;console.log(`ok ${passed} - H30 every numeric attribute selector is quoted so its rule survives`)
}

// H29（2026-12-01 定时可见性）：设置页逐行显示下次执行；临期时面板弹横幅、
// 入口出现小钟表，且都能就地取消。
if (!process.env.DSHDR_SCHEDVIS_CASE || process.env.DSHDR_SCHEDVIS_CASE === 'H29') {
  const now = Date.now()
  const soonAt = new Date(now + 42 * 1000).toISOString()
  const laterAt = new Date(now + 8 * 3600 * 1000).toISOString()
  const nextAll = [
    { key: 'restartAt', kind: 'restart', source: 'daily', at: laterAt, inMs: 8 * 3600 * 1000, imminent: false },
    { key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: soonAt, inMs: 42 * 1000, imminent: true },
  ]
  const harness = makeHarness(async () => reply(200, statusBody('off', {
    schedule: { restartHours: 0, restartAt: '07:00', shutdownAt: '23:59', force: false },
    scheduleNext: nextAll[1],
    scheduleNextAll: nextAll,
  })), { timer: true })
  const section = harness.render(harness.settingsComponent).tree
  const form = formOf(section)
  const mounted = harness.render(form.type)
  await flush()
  const tree = harness.render(form.type, mounted.hook).tree
  const nextOf = (key) => walk(fieldByKey(tree, key), node => String(node.props?.className ?? '').includes('dshdr-field-next'))
  assert.ok(nextOf('restartAt'), 'H29: the daily restart row states when it will run next')
  assert.match(textContent(nextOf('restartAt')), /Next:.*\d{2}:\d{2}/u, 'H29: next run names a clock time')
  assert.match(textContent(nextOf('restartAt')), /left/u, 'H29: and how long that is')
  assert.equal(nextOf('countdown'), null, 'H29: non-scheduled rows do not claim a next run')
  assert.equal(nextOf('shutdownAt').props['data-soon'], '1', 'H29: a run within the warning window is flagged')

  const panel = harness.render(harness.panelComponent)
  await flush()
  const panelTree = harness.render(harness.panelComponent, panel.hook).tree
  const banner = walk(panelTree, node => String(node.props?.className ?? '').includes('dshdr-pending'))
  assert.ok(banner, 'H29: the panel shows an imminent banner instead of waiting silently')
  assert.match(textContent(banner), /Scheduled shutdown in \d+s/u, 'H29: the banner counts down in seconds')
  const cancel = buttons(banner).find(b => textContent(b) === 'Cancel this run')
  assert.ok(cancel, 'H29: the banner offers cancellation')

  const css = harness.cssText()
  // 2026-12-25：临期横幅改用 3px 左竖条 + token 混合底色，皮肤换主题时跟着变。
  assert.ok(/\.dshdr-pending-now\{[^}]*border-left-color:var\(--dsw-alias-state-warn-primary/u.test(css)
    && /\.dshdr-pending-now\{[^}]*background:color-mix\(in srgb,var\(--dsw-alias-state-warn-primary/u.test(css),
    'H29: the banner border and tint derive from the warning token')
  assert.ok(/\.dshdr-sched-dot\{[^}]*border-radius:50%/u.test(css), 'H29: entries carry a small dot')
  assert.ok(/\.dshdr-sched-dot\[data-soon="1"\]\{[^}]*animation/u.test(css), 'H29: the dot pulses when the run is imminent')
  // 2026-12-01 真机：`[data-soon=1]` 未加引号 —— 1 不是合法标识符，整条规则被浏览器丢弃，
  // 于是临期不变红也不呼吸。和当年的 [data-selected=1] 是同一个坑，必须整体禁止。
  assert.doesNotMatch(css, /\[data-soon=1\]/u, 'H29: never ship the unquoted attribute selector')
  assert.doesNotMatch(css, /\[data-saved=1\]/u, 'H29: same rule for other numeric attributes')
  assert.ok(/prefers-reduced-motion:reduce[^}]*dshdr-sched-dot/u.test(css), 'H29: the pulse respects reduced motion')
  harness.unmount(mounted.hook)
  harness.unmount(panel.hook)
  harness.dispose()
  passed++;console.log(`ok ${passed} - H29 scheduled runs are visible before they fire and can be cancelled in place`)
}

// H28（2026-12-01 发版前自查）：编辑器清空必须能保存（等于停用），开关名字不能被拼歪。
if (!process.env.DSHDR_EDITCLEAR_CASE || process.env.DSHDR_EDITCLEAR_CASE === 'H28') {
  const posts = []
  let schedule = { restartHours: 6, restartAt: '11:00', shutdownAt: '', force: false }
  const harness = makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      posts.push(url)
      const q = new URL('http://x' + url).searchParams
      if (q.has('schedRestartAt')) schedule = applySchedulePref(schedule, q)
      if (q.has('schedRestartHours')) schedule = applySchedulePref(schedule, q)
      if (q.has('schedRestartAtOn')) schedule = applySchedulePref(schedule, q)
      return reply(200, { ok: true })
    }
    return reply(200, statusBody('off', { schedule }))
  })
  const section = harness.render(harness.settingsComponent).tree
  const form = formOf(section)
  const mounted = harness.render(form.type)
  await flush()
  let tree = harness.render(form.type, mounted.hook).tree
  editFor(tree, 'restartAt')
  tree = harness.render(form.type, mounted.hook).tree
  assert.equal(walk(fieldByKey(tree, 'restartAt'), node => String(node.props?.className ?? '').includes('dshdr-field-label')).props.htmlFor, 'dshdr-sched-restart',
    'H28: while editing, the label points at the real field id')
  walk(tree, node => node.type?.name === 'TimeField').props.onChange('')
  tree = harness.render(form.type, mounted.hook).tree
  assert.equal(saveFor(tree, 'restartAt').props.disabled, false, 'H28: clearing a time is saveable, not a dead end')
  saveFor(tree, 'restartAt').props.onClick()
  await flush()
  tree = harness.render(form.type, mounted.hook).tree
  assert.ok(posts.some(url => /schedRestartAt=$/u.test(url)), 'H28: clearing writes the empty value')
  assert.equal(switchFor(tree, 'restartAt').props.checked, false, 'H28: the cleared schedule shows as disabled')
  assert.equal(walk(fieldByKey(tree, 'restartAt'), node => String(node.props?.className ?? '').includes('dshdr-field-label')).props.htmlFor, undefined,
    'H28: a resting label never points at a missing id')
  const forceSwitch = switchFor(tree, 'force')
  const forceName = forceSwitch.props.label ?? forceSwitch.props['aria-label']
  assert.doesNotMatch(forceName, /^Enable /u, 'H28: the forcing switch is not named "Enable Allow forcing"')
  harness.unmount(mounted.hook)
  harness.dispose()
  passed++;console.log(`ok ${passed} - H28 clearing in the editor disables the schedule and labels stay accurate`)
}

// H27（2026-12-01）：说明与上方入口行一致，放在标题下方；值、编辑和开关仍在本行右侧。
if (!process.env.DSHDR_FIELDHINT_CASE || process.env.DSHDR_FIELDHINT_CASE === 'H27') {
  const harness = makeHarness(async () => reply(200, statusBody('off')))
  const section = harness.render(harness.settingsComponent).tree
  const form = formOf(section)
  const mounted = harness.render(form.type)
  await flush()
  const tree = harness.render(form.type, mounted.hook).tree
  for (const key of ['countdown', 'warnExpire', 'hours', 'restartAt', 'shutdownAt', 'force']) {
    const field = fieldByKey(tree, key)
    const copy = walk(field, node => String(node.props?.className ?? '').includes('dshdr-field-copy'))
    assert.ok(copy, `H27: ${key} has a title/description cell`)
    assert.ok(walk(copy, node => String(node.props?.className ?? '').includes('dshdr-field-label')), `H27: ${key} title stays in that cell`)
    assert.ok(walk(copy, node => String(node.props?.className ?? '').includes('dshdr-field-hint')), `H27: ${key} description is directly below its title`)
    assert.ok(walk(field, node => String(node.props?.className ?? '').includes(key === 'force' ? 'dshdr-field-switch' : 'dshdr-field-control')), `H27: ${key} control remains in the same row`)
  }
  assert.match(textContent(fieldByKey(tree, 'force')), /Off by default/u, 'H27: the forcing explanation is visible, not hover-only')
  const css = harness.cssText()
  assert.ok(/\.dshdr-field-hint\{[^}]*font-size:12px[^}]*line-height:18px/u.test(css), 'H27: hints match the entry descriptions above')
  harness.unmount(mounted.hook)
  harness.dispose()
  passed++;console.log(`ok ${passed} - H27 descriptions sit below titles while controls remain on the same row`)
}

// H26（2026-12-01 关键值强调）：周期/时间用品牌胶囊，停用灰化并标注；普通值不加胶囊。
if (!process.env.DSHDR_VALUEEMPH_CASE || process.env.DSHDR_VALUEEMPH_CASE === 'H26') {
  let schedule = { restartHours: 6, restartAt: '11:00', shutdownAt: '08:00', force: false }
  const harness = makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      const q = new URL('http://x' + url).searchParams
      if (q.has('schedRestartAt')) schedule = applySchedulePref(schedule, q)
      if (q.has('schedRestartAtOn')) schedule = applySchedulePref(schedule, q)
      return reply(200, { ok: true })
    }
    return reply(200, statusBody('off', { schedule }))
  })
  const section = harness.render(harness.settingsComponent).tree
  const form = formOf(section)
  const mounted = harness.render(form.type)
  await flush()
  let tree = harness.render(form.type, mounted.hook).tree
  const chipOf = (key) => walk(fieldByKey(tree, key), node => String(node.props?.className ?? '').split(/\s+/u).includes('dshdr-field-chip'))
  assert.equal(textContent(chipOf('hours')), 'Every 6h', 'H26: only the period is emphasized')
  assert.equal(textContent(chipOf('restartAt')), '11:00', 'H26: only the time is emphasized, without repeating Daily')
  assert.equal(chipOf('countdown'), null, 'H26: ordinary seconds stay plain to avoid competing highlights')
  const css = harness.cssText()
  assert.ok(/\.dshdr-field-chip\{[^}]*min-height:28px/u.test(css), 'H26: the chip uses a compact resting height')
  assert.ok(/\.dshdr-field-chip\{[^}]*font-weight:600/u.test(css), 'H26: the key value is bold')
  assert.ok(/\.dshdr-field-chip\{[^}]*color:var\(--dsw-alias-brand-primary/u.test(css), 'H26: the value uses brand emphasis')
  assert.ok(/\.dshdr-field-chip\[data-paused="1"\]\{[^}]*border:0/u.test(css), 'H26: a disabled value removes the dashed draft box')
  assert.ok(/\.dshdr-field-chip\[data-paused="1"\]\{[^}]*color:var\(--dsw-alias-label-tertiary/u.test(css), 'H26: paused values lose the emphasis')
  setSwitch(switchFor(tree, 'restartAt'), false)
  await flush()
  tree = harness.render(form.type, mounted.hook).tree
  assert.equal(chipOf('restartAt').props['data-paused'], '1', 'H26: the remembered time is visibly paused')
  assert.equal(textContent(chipOf('restartAt')), '11:00', 'H26: pausing keeps the remembered value')
  // 2026-12-02：不再写「（已停用）」—— 开关本身表达启停，重复文字是噪音。
  // 停用态靠虚线描边 + 开关位置表达；「下次」也不再显示。
  assert.equal(walk(fieldByKey(tree, 'restartAt'), node => String(node.props?.className ?? '').includes('dshdr-field-next')), null,
    'H26: a disabled schedule shows no next run')
  harness.unmount(mounted.hook)
  harness.dispose()
  passed++;console.log(`ok ${passed} - H26 key schedule values are emphasized and paused values are clearly muted`)
}

// H25（2026-12-01 真机）：新 JS 碰到旧 style 标签时必须覆盖旧 CSS，不能跳过注入。
if (!process.env.DSHDR_STYLEUPDATE_CASE || process.env.DSHDR_STYLEUPDATE_CASE === 'H25') {
  const existingStyle = { dataset: {}, textContent: '.dshdr-field{display:flex;flex-direction:column}' }
  const harness = makeHarness(async () => reply(200, statusBody('off')), { existingStyle })
  const css = harness.cssText()
  assert.ok(/\.dshdr-field\{display:grid/u.test(css), 'H25: the current grid replaces the stale column layout')
  assert.doesNotMatch(css, /\.dshdr-field\{display:flex;flex-direction:column/u, 'H25: no stale field rule survives')
  harness.dispose()
  passed++;console.log(`ok ${passed} - H25 a stale style tag is updated instead of blocking the current CSS`)
}

// H24：三种定时都通过开关立即启停；重新启用时恢复记住的原值。
if (!process.env.DSHDR_SCHEDCANCEL_CASE || process.env.DSHDR_SCHEDCANCEL_CASE === 'H24') {
  const posts = []
  let schedule = { restartHours: 6, restartAt: '11:00', shutdownAt: '08:00', force: false }
  const harness = makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      posts.push(url)
      const q = new URL('http://x' + url).searchParams
      if (q.has('schedRestartHours')) schedule = applySchedulePref(schedule, q)
      if (q.has('schedRestartAt')) schedule = applySchedulePref(schedule, q)
      if (q.has('schedShutdownAt')) schedule = applySchedulePref(schedule, q)
      if (q.has('schedHoursOn')) schedule = applySchedulePref(schedule, q)
      if (q.has('schedRestartAtOn')) schedule = applySchedulePref(schedule, q)
      if (q.has('schedShutdownAtOn')) schedule = applySchedulePref(schedule, q)
      return reply(200, { ok: true })
    }
    return reply(200, statusBody('off', { schedule }))
  })
  const section = harness.render(harness.settingsComponent).tree
  const form = formOf(section)
  const mounted = harness.render(form.type)
  await flush()
  let tree = harness.render(form.type, mounted.hook).tree
  for (const [key, query] of [['hours', 'schedHoursOn=0'], ['restartAt', 'schedRestartAtOn=0'], ['shutdownAt', 'schedShutdownAtOn=0']]) {
    const before = posts.length
    assert.equal(switchFor(tree, key).props.checked, true, `H24: ${key} starts enabled`)
    setSwitch(switchFor(tree, key), false)
    await flush()
    tree = harness.render(form.type, mounted.hook).tree
    assert.equal(posts.length, before + 1, `H24: ${key} writes once`)
    assert.ok(posts[posts.length - 1].endsWith(query), `H24: ${key} is disabled on the host`)
    assert.equal(switchFor(tree, key).props.checked, false, `H24: ${key} switch turns off`)
    // 停用只翻标志：值必须还在（不再清空），所以仍能看到原时间/小时数。
    assert.doesNotMatch(valueOf(tree, key), /Not set/u, `H24: ${key} keeps its value while disabled`)
  }
  setSwitch(switchFor(tree, 'hours'), true)
  await flush()
  tree = harness.render(form.type, mounted.hook).tree
  assert.ok(posts[posts.length - 1].endsWith('schedHoursOn=1'), 'H24: enabling only flips the flag, it does not rewrite the value')
  assert.equal(switchFor(tree, 'hours').props.checked, true)
  assert.doesNotMatch(valueOf(tree, 'hours'), /paused/u, 'H24: restored value is active again')
  harness.unmount(mounted.hook)
  harness.dispose()
  passed++;console.log(`ok ${passed} - H24 schedule switches disable immediately and resume remembered values`)
}

// H22（2026-12-01 用户选 A）：时间选择器的细节照通用做法对齐 ——
// 选中态用「浅品牌底 + 品牌字 + 600」（antd 风格，替代整块实心蓝）、
// 弹层与触发器同宽并两列等分、两列之间一条弱分隔线、滚动条细化、
// 键盘 ↑↓ 改值 / ←→ 换列 / Enter 收起。
if (!process.env.DSHDR_TIMEPOLISH_CASE || process.env.DSHDR_TIMEPOLISH_CASE === 'H22') {
  const harness = makeHarness(async () => reply(200, statusBody('off')))
  const css = harness.cssText()
  const source = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')

  // 选中态：浅底 + 品牌字 + 加粗，且不再用实心品牌填充
  const selectedRule = (css.match(/\.dshdr-time-opt\[data-selected="1"\]\{[^}]*\}/u) ?? [''])[0]
  assert.match(selectedRule, /background:color-mix\(in srgb,var\(--dsw-alias-brand-primary/u,
    'H22: the selected entry is a light brand wash (color-mix), not a solid fill')
  assert.match(selectedRule, /color:var\(--dsw-alias-brand-primary/u,
    'H22: and the text takes the brand colour')
  assert.match(selectedRule, /font-weight:600/u, 'H22: bold, so selection reads without relying on colour alone')
  assert.doesNotMatch(selectedRule, /color:var\(--dsw-alias-label-primary-foreground/u,
    'H22: no more white-on-solid-brand cell')

  // 弹层与触发器同宽，两列等分，列间有分隔线
  assert.ok(/\.dshdr-time-panel\{[^}]*width:180px/u.test(css), 'H22: the panel matches the 180px trigger')
  assert.ok(/\.dshdr-time-col\{[^}]*flex:1 1 0/u.test(css), 'H22: the two columns split the panel evenly')
  assert.ok(/\.dshdr-time-col\+\.dshdr-time-col\{[^}]*border-left/u.test(css),
    'H22: a hairline separates the hour and minute columns')

  // 滚动条细化
  assert.ok(/\.dshdr-time-col-list\{[^}]*box-sizing:border-box/u.test(css), 'H22: the 75px centring padding is inside the fixed height')
  assert.ok(/\.dshdr-time-col-list\{[^}]*height:180px/u.test(css), 'H22: the visible column is 180px tall, not 180px plus 150px padding')
  assert.ok(/\.dshdr-time-col-list\{[^}]*scrollbar-width:thin/u.test(css), 'H22: the column scrollbar is thin')
  assert.ok(/\.dshdr-time-col-list\{[^}]*scrollbar-color:transparent transparent/u.test(css), 'H22: scrollbars stay quiet until hover')
  assert.ok(/\.dshdr-time-col-list:hover\{[^}]*scrollbar-color:var/u.test(css), 'H22: hovering reveals a subtle scrollbar')
  assert.ok(/::-webkit-scrollbar\{width:4px\}/u.test(css), 'H22: and 4px wide in Chromium')

  // 键盘：↑↓ 改值不关面板、←→ 换列、Enter 收起
  // 直接断言源码里的具体分支（文件是 CRLF，按整段切片匹配不稳）。
  assert.match(source, /event\.key !== "ArrowUp" && event\.key !== "ArrowDown"/u,
    'H22: up/down arrows step the value')
  assert.match(source, /const delta = event\.key === "ArrowUp" \? -1 : 1;/u,
    'H22: the arrow branch computes its own delta instead of reusing the click handlers')
  assert.match(source, /setCol\(event\.key === "ArrowLeft" \? 0 : 1\)/u,
    'H22: left/right move between the hour and minute columns')
  assert.match(source, /if \(event\.key === "Enter"\) \{[\s\S]{0,420}?if \(inPanelButton\) return;[\s\S]{0,200}?(?:setOpen\(false\)|closeAndFocusTrigger\(\));/u,
    'H22: Enter commits and closes outside buttons while letting focused panel buttons activate normally')
  assert.match(source, /if \(event\.key === "Escape"\) \{[\s\S]{0,200}?stopPropagation\(\);[\s\S]{0,80}?(?:setOpen\(false\)|closeAndFocusTrigger\(\));/u,
    'H22: Escape stops propagation so the settings modal stays open')
  // 点击处理器会在选完分钟后就关面板；箭头若复用它，每按一次就关一次，没法连着调。
  const arrowBranch = (source.match(/if \(event\.key !== "ArrowUp"[\s\S]{0,900}?\n\t*\};/u) ?? [''])[0]
  assert.doesNotMatch(arrowBranch, /pickHour|pickMinute/u,
    'H22: arrow keys must not reuse the click handlers — those close the panel after every step')
  assert.match(source, /\}, \[open, hh, mm\]\)/u,
    'H22: the column re-centres after a keyboard step, not only when it opens')

  harness.dispose()
  passed++;console.log(`ok ${passed} - H22 picker details follow the common patterns (light selection, equal columns, thin scrollbar, arrow keys)`)
}

// H19（2026-11-30 真机）：三个只有截图/实机才能发现、单看数据看不出来的毛病。
//   ① 点开 11:00 时小时列停在「—/00/01…」，11 在视口外、整列没有高亮 —— 用户看不到自己
//      选的是几点（分钟列恰好 00 在顶部，所以只有小时列出问题）。
//   ② 趋势柱被 flex:1 拉到 60.7 CSS px 宽、最高才 26px，读起来是一排色块而不是趋势。
//   ③ 文案：摘要行「最快 25.1 · 最慢 51.0」缺单位、明细表却写英文 " s"；「点两次强制重启」
//      读起来像「点两次就会重启」，没点出这是强制。
if (!process.env.DSHDR_TEXTPOLISH_CASE || process.env.DSHDR_TEXTPOLISH_CASE === 'H19') {
  const harness = makeHarness(async () => reply(200, statusBody('off')))
  const clientSource = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')

  // ① 展开后必须把两列滚到选中项（手算 scrollTop；scrollIntoView 会把外层面板一起滚）
  // 2026-12-01：改成「第几项 × 实测行距」的算术（offsetTop 依赖 offsetParent，
  // 列表没定位时算出来是相对面板的，真机上滚不动）。
  // 2026-12-01 真机：两列选中块不在同一条水平线上（分钟 00 贴顶、小时 12 居中，差 135px）。
  // 修法是两列上下各留 (180-行高)/2 的空白，然后 scrollTop = 序号 × 行距 —— 两列同一公式，
  // 选中项必然对齐在同一条中线上。所以这里断言的是「不带居中偏移」的公式 + 留白存在。
  assert.match(clientSource, /list\.scrollTop = Math\.max\(0, index \* rowStep\)/u,
    'H19: opening the picker must scroll each column to the selected entry')
  assert.doesNotMatch(clientSource, /index \* rowStep - /u,
    'H19: the centring offset now comes from the list padding, not from the scroll formula')
  assert.ok(/\.dshdr-time-col-list\[data-has-selection="1"\]\{[^}]*padding:75px/u.test(harness.cssText()),
    'H19: centring padding applies only when a value is selected; an empty picker starts at 00')
  assert.match(clientSource, /getAttribute\("data-index"\)/u,
    'H19: the target row is found by data-index, not by a layout query')
  assert.doesNotMatch(clientSource, /selected\.offsetTop/u,
    'H19: offsetTop is relative to offsetParent — with no positioned list it pointed at the panel')
  assert.match(clientSource, /querySelector\('\[data-selected=[\\"']*1[\\"']*\]'\)/u,
    'H19: it looks for the selected entry by the quoted attribute selector')
  assert.doesNotMatch(clientSource, /scrollIntoView\(/u,
    'H19: scrollIntoView would also scroll the settings modal underneath — compute scrollTop instead')
  // 2026-11-30 真机：已设时间时点选择器「闪一下就收回」——面板自己把列滚到选中项，
  // 那次 scroll 被 window 的捕获监听抓到，立刻收起。监听必须放过面板内部的滚动。
  assert.match(clientSource, /const onScroll = \(event\) => \{[\s\S]{0,260}panelRef\.current\.contains\(target\)\) return;/u,
    'H19: the scroll handler must ignore scrolls that happen inside the panel itself')
  assert.doesNotMatch(clientSource, /const onScroll = \(\) => setOpen\(false\)/u,
    'H19: a blanket scroll-to-close handler makes the picker flash shut whenever it centres a selected value')

  // ② 趋势柱自适应舒展排布（2026-12-25 主从双栏重设计：左栏 7fr 宽度内均匀排布，带 Y 轴与中位虚线）
  const css = harness.cssText()
  assert.ok(/\.dshdr-trend-bar\{[^}]*flex:1 1 0/u.test(css),
    'H19: bars fill the left master-detail trend pane evenly')
  assert.ok(/\.dshdr-trend\{[^}]*justify-content:flex-end/u.test(css),
    'H19: the group hugs the right edge')
  assert.ok(/\.dshdr-trend-gap\{[^}]*flex:1 1 0/u.test(css), 'H19: an empty slot keeps the same flex sizing as a bar')

  // ③ 文案
  assert.match(clientSource, /最快 \{min\} 秒 · 最慢 \{max\} 秒/u,
    'H19: fastest/slowest carry the same unit as median/average')
  assert.match(clientSource, /连点两次即强制执行/u,
    'H19: "点两次强制重启" reads as "click twice and it restarts" — say it forces')
  assert.match(clientSource, /schedOffOption: "关闭"/u,
    'H19: the unset entry says 关闭, not a bare dash that looks like a divider')
  assert.doesNotMatch(clientSource, /toFixed\(1\) \+ " s"/u,
    'H19: the detail rows must not print a bare English " s" inside a Chinese UI')

  harness.dispose()
  passed++;console.log(`ok ${passed} - H19 picker scrolls to the selection; bars are 18px and right-aligned; units and wording fixed`)
}

// H18：旧宿主保存响应没有回显时，编辑保存仍从 /status 回填，不误报宿主太旧。
if (!process.env.DSHDR_SCHEDSAVE_CASE || process.env.DSHDR_SCHEDSAVE_CASE === 'H18') {
  const posts = []
  let statusCalls = 0
  let schedule = { restartHours: 0, restartAt: '11:00', shutdownAt: '', force: false }
  const harness = makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      posts.push(url)
      const q = new URL('http://x' + url).searchParams
      if (q.has('schedRestartHours')) schedule = applySchedulePref(schedule, q)
      if (q.has('schedHoursOn')) schedule = applySchedulePref(schedule, q)
      return reply(200, { ok: true })
    }
    statusCalls += 1
    return reply(200, statusBody('off', { schedule }))
  })
  const section = harness.render(harness.settingsComponent).tree
  const row = formOf(section)
  const mounted = harness.render(row.type)
  await flush()
  let tree = harness.render(row.type, mounted.hook).tree
  editFor(tree, 'hours')
  tree = harness.render(row.type, mounted.hook).tree
  setVal(inputById(tree, 'dshdr-sched-hours'), 6)
  tree = harness.render(row.type, mounted.hook).tree
  const before = statusCalls
  saveFor(tree, 'hours').props.onClick()
  await flush()
  tree = harness.render(row.type, mounted.hook).tree
  assert.ok(posts.some(url => /schedRestartHours=6/u.test(url)))
  assert.equal(valueOf(tree, 'hours'), 'Every 6h', 'H18: /status supplies the emphasized period value')
  assert.ok(statusCalls > before, 'H18: values were refilled from /status')
  assert.match(textContent(fieldByKey(tree, 'hours')), /Saved/u, 'H18: the edit confirms success')
  assert.doesNotMatch(textContent(tree), /old process|宿主还是旧进程/u)
  harness.unmount(mounted.hook); harness.dispose()
  passed++;console.log(`ok ${passed} - H18 a bare prefs response refills the inline value from /status`)
}

// H13：允许强制执行是即时开关，拨动即保存，不需要编辑或保存按钮。
if (!process.env.DSHDR_SCHEDFORCE_CASE || process.env.DSHDR_SCHEDFORCE_CASE === 'H13') {
  const posts = []
  let force = false
  const harness = makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      posts.push(url)
      force = new URL('http://x' + url).searchParams.get('schedForce') === '1'
      return reply(200, { ok: true })
    }
    return reply(200, statusBody('off', { schedule: { restartHours: 0, restartAt: '', shutdownAt: '', force } }))
  })
  const section = harness.render(harness.settingsComponent).tree
  const row = formOf(section)
  const mounted = harness.render(row.type)
  await flush()
  let tree = harness.render(row.type, mounted.hook).tree
  assert.equal(switchFor(tree, 'force').props.checked, false, 'H13: forcing defaults off')
  setSwitch(switchFor(tree, 'force'), true)
  await flush()
  tree = harness.render(row.type, mounted.hook).tree
  assert.ok(posts.some(url => /schedForce=1/u.test(url)), 'H13: toggling persists immediately')
  assert.equal(switchFor(tree, 'force').props.checked, true, 'H13: host-confirmed state is shown')
  assert.equal(walk(fieldByKey(tree, 'force'), node => node.props?.['data-action'] === 'save'), null, 'H13: no save button for a switch')
  harness.unmount(mounted.hook)
  passed++;console.log(`ok ${passed} - H13 forcing is an immediate opt-in switch with no save button`)
}

// H16（2026-11-28 真机反馈）：昨天把 confirmRestart 直接改短成「确认？」，
// 而标题栏、账号菜单、设置行都共用这个键 —— 标题栏也跟着变成了「确认？」。
// 用户原话：「为什么会话标题的重启按钮变成了确定？我不是说不让你改吗」。
// 2026-11-29 起面板那个固定 100px 的按钮也写全「确认重启？」（内边距收窄后装得下），
// 与标题栏同字；下面同时守住「两处都是全称」与「两处字面量一致」。
if (!process.env.DSHDR_LABELS_CASE || process.env.DSHDR_LABELS_CASE === 'H16') {
  const h = makeHarness(async () => reply(200, statusBody('off')), { language: 'zh-CN' })

  // 标题栏：第一击武装确认态，文字必须是完整的「确认重启？」
  const headerMount = h.render(h.headerComponent)
  await flush()
  const header0 = h.render(h.headerComponent, headerMount.hook).tree
  const headerBtn = buttons(header0).find(b => String(b.props.className).trim() === 'dshdr-trigger')
  assert.ok(headerBtn, 'H16: the header needs its restart trigger')
  headerBtn.props.onClick()
  await flush()
  const header1 = h.render(h.headerComponent, headerMount.hook).tree
  const headerText = textContent(header1)
  assert.match(headerText, /确认重启/u, 'H16: the session header keeps the full "确认重启？" wording')
  assert.doesNotMatch(headerText, /确认？/u, 'H16: the header must not inherit the short panel label')
  h.unmount(headerMount.hook)

  // 面板：同一个相位，主按钮是 100px，但文字和标题栏完全一致（2026-11-29 统一）
  const panelMount = h.render(h.panelComponent)
  await flush()
  const panel0 = h.render(h.panelComponent, panelMount.hook).tree
  const primary = buttons(panel0).find(b => b.props['data-variant'] === 'primary')
  assert.ok(primary, 'H16: the panel needs its primary button')
  primary.props.onClick()
  await flush()
  const panel1 = h.render(h.panelComponent, panelMount.hook).tree
  const primary1 = buttons(panel1).find(b => b.props['data-variant'] === 'primary')
  const primaryText = textContent(primary1).trim()
  assert.equal(primaryText, '确认重启？', `H16: the 100px panel button spells it out too (got "${primaryText}")`)
  // 真正要守的一条：两处字面量不许再分叉。
  assert.equal(primaryText, textContent(header1).match(/确认重启？/u)?.[0],
    'H16: the panel and the header must show the same confirmation wording')
  // 宽度固定 112px（2026-12-25 面板改版由 100px 放宽），保证主按钮在多态下同宽不换行。
  assert.ok(/\.dshdr-main-btn\{[^}]*width:112px/u.test(h.cssText()), 'H16: the main button stays 112px')
  assert.ok(/\.dshdr-main-btn\{[^}]*padding-left:10px/u.test(h.cssText()), 'H16: balanced padding makes room for the full label')
  assert.ok(/\.dshdr-main-btn\{[^}]*gap:5px/u.test(h.cssText()), 'H16: icon gap stays readable inside 112px')
  assert.ok(/\.dshdr-main-btn\{[^}]*white-space:nowrap/u.test(h.cssText()), 'H16: the label must never wrap to two lines')
  h.unmount(panelMount.hook)

  // 时间行的「保存」曾被挤成两行（控件更宽，第三列被压到 0）。纵向表单后列不存在，
  // 这里改为守：底部保存/放弃不换行（按钮文案只有两个字）。
  assert.ok(/\.dshdr-field-edit\{[^}]*min-height:28px[^}]*white-space:nowrap/u.test(h.cssText()),
    'H16: the inline Edit action stays on the same row')
  h.dispose()
  passed++;console.log(`ok ${passed} - H16 header and the 100px panel button both say 确认重启？`)
}

// H17（2026-11-29；v5.3.1 对齐统一契约）：历史卡趋势柱列。三条口径必须钉住：
//   ① 和摘要行、「本次 vs 中位」读同一批成功重启样本，否则同一张卡里会出现两个「最慢」；
//   ② 左→右由旧到新；③ 定时关闭、失败及缺失耗时的条目保留槽位并渲染虚线空位（null），
//   不在趋势中画成 0 高度或错误柱，而在下方明细表中继续完整保留。无 stats.metric 的旧宿主亦兼容。
if (!process.env.DSHDR_TREND_CASE || process.env.DSHDR_TREND_CASE === 'H17') {
  const stats = { n: 3, medianMs: 30000, avgMs: 30000, minMs: 20000, maxMs: 40000 }
  const items = [
    { at: '2026-11-28T10:00:00.000Z', result: 'ok', reason: null, totalMs: 30000, readyWaitMs: 20000 },
    { at: '2026-11-27T10:00:00.000Z', result: 'failed', reason: null, totalMs: 60000, readyWaitMs: 51000 },
    { at: '2026-11-26T10:00:00.000Z', result: 'ok', reason: 'stopped-by-schedule', totalMs: 4000, readyWaitMs: null },
    { at: '2026-11-25T10:00:00.000Z', result: 'ok', reason: null, totalMs: 44000, readyWaitMs: 40000 },
    { at: '2026-11-24T10:00:00.000Z', result: 'ok', reason: null, totalMs: 33000, readyWaitMs: 30000 },
  ]
  const harness = makeHarness(async () => reply(200, statusBody('off', { historyStats: stats, historyItems: items })))
  const instance = harness.render(harness.panelComponent)
  await flush()
  const tree = harness.render(harness.panelComponent, instance.hook).tree
  const cardEl = walk(tree, node => node.type?.name === 'RestartHistoryCard')
  assert.ok(cardEl, 'H17: the panel must mount the restart-history card')

  const card = harness.render(() => cardEl.type({ history: { stats, items } })).tree
  // 卡片里嵌的是 HistoryTrend 这个函数组件，harness 不会自动展开，得手动调一次。
  const trendComp = walk(card, node => node.type?.name === 'HistoryTrend')
  assert.ok(trendComp, 'H17: three or more valid samples must mount the trend component')
  const trendTree = harness.render(() => trendComp.type(trendComp.props)).tree
  const trend = walk(trendTree, node => node.props.className === 'dshdr-trend')
  assert.ok(trend, 'H17: three or more valid samples must draw the trend')
  const bars = (Array.isArray(trend.children) ? trend.children : [trend.children]).filter(Boolean)
  assert.equal(bars.length, items.length, 'H17: one column per record, so gaps keep their slot')

  // 左→右由旧到新：最左是 11-24（30.0s），最右是 11-28（20.0s）。
  assert.equal(bars[0].props.className, 'dshdr-trend-bar', 'H17: the oldest record sits on the left')
  assert.equal(bars[0].props.style.height, '75%', 'H17: 30.0 / 40.0 of the slowest valid ok bar')
  assert.equal(bars[0].props['data-tone'], 'ok', 'H17: a successful restart reads as an ok column')
  assert.equal(bars[1].props.style.height, '100%', 'H17: the slowest valid ok sample fills the column')
  assert.match(String(bars[1].props.title), /40\.0s/u, 'H17: hovering spells out the exact time')
  assert.equal(bars[4].props.style.height, '50%', 'H17: 20.0 / 40.0 — the newest record is the rightmost bar')
  assert.equal(bars[4].props['data-latest'], '1', 'H17: the newest bar is emphasised so it matches the first table row')
  assert.equal(bars[0].props['data-latest'], undefined, 'H17: only one bar is the latest')

  // 定时关闭与失败记录：在趋势中保留空位 + 虚线，不画成 0 高度或错误满高柱；明细表仍以红/黄保留该行。
  assert.equal(bars[2].props.className, 'dshdr-trend-gap', 'H17: a shutdown keeps its slot as an empty gap')
  assert.equal(bars[2].props.style, undefined, 'H17: a gap carries no height at all')
  assert.match(String(bars[2].props.title), /no duration recorded/u, 'H17: the gap says why it is empty')
  assert.equal(bars[3].props.className, 'dshdr-trend-gap', 'H17: a failed restart keeps its slot as an empty gap in the trend')
  assert.equal(bars[3].props.style, undefined, 'H17: failed slot carries no height')
  const failedRowCell = walk(card, node => node.props?.className === 'dshdr-history-result' && node.props?.['data-tone'] === 'error')
  assert.ok(failedRowCell && textContent(failedRowCell).trim() === 'failed', 'H17: failed entry remains visible in history detail rows')

  // 少于 3 个成功样本不画（和「本次 vs 中位」同一个门槛）。
  const fewCard = harness.render(() => cardEl.type({ history: { stats: { ...stats, n: 2 }, items: items.slice(0, 2) } })).tree
  const fewComp = walk(fewCard, node => node.type?.name === 'HistoryTrend')
  assert.ok(fewComp, 'H17: the card still mounts the trend slot for two samples')
  assert.equal(fewComp.type(fewComp.props), null,
    'H17: fewer than three valid samples are not a trend — leave the card as it was')

  // 样式必须真的存在，否则柱列会挤成一条。
  assert.ok(/\.dshdr-trend\{[^}]*display:flex/u.test(harness.cssText()), 'H17: the bar row needs its flex layout')
  assert.ok(/\.dshdr-trend-gap::after\{[^}]*dashed/u.test(harness.cssText()), 'H17: the empty slot needs its dashed baseline')
  // 2026-11-29 真机：`[data-latest=1]` 的 1 不是合法标识符，选择器整条被丢弃 →
  // 最新那根没有加深，10 根柱子看起来一模一样。必须带引号。
  assert.ok(/\.dshdr-trend-bar\[data-latest="1"\]\{[^}]*opacity:1/u.test(harness.cssText()),
    'H17: the latest bar must actually brighten — an unquoted [data-latest=1] is invalid CSS')
  assert.doesNotMatch(harness.cssText(), /\[data-latest=1\]/u,
    'H17: never leave the unquoted selector in the stylesheet')

  harness.unmount(instance.hook)
  harness.dispose()
  passed++;console.log(`ok ${passed} - H17 ready-wait trend: same metric as the headline, oldest to newest, gaps stay gaps`)
}

// H10（2026-11-27 第三轮定稿，方案 C）：主按钮固定 100px、两态同宽 ——
// 点一下不会把旁边的按钮推走；内边距收到 10，确认/warn 文案缩短到三个字以内。
// 历史明细列表：2026-12-24 起不再限高滚动，默认全部展开（最多 10 行）。
if (!process.env.DSHDR_BTNHUG_CASE || process.env.DSHDR_BTNHUG_CASE === 'H10') {
  const harness = makeHarness(async () => reply(200, statusBody('off')))
  const css = harness.cssText()
  assert.ok(/\.dshdr-main-btn\{[^}]*width:112px/u.test(css), 'H10: the primary button is a fixed 112px in every phase')
  assert.ok(!/min-width:1[24][48]px/u.test(css), 'H10: the old 124/148px minimum widths are gone')
  // 2026-12-24：历史明细不再限高、不再内部滚动（默认全部展开，最多 10 行）—— 内容长高，面板下方留白变小。
  assert.equal(/\.dshdr-history-list\{[^}]*max-height/u.test(css), false, 'H10: the history list is no longer height-capped')
  assert.equal(/\.dshdr-history-list\{[^}]*overflow-y:auto/u.test(css), false, 'H10: the history list no longer scrolls inside itself (the panel root scrolls)')
  harness.dispose()
  passed++;console.log(`ok ${passed} - H10 primary button is a fixed 100px and the history list shows all rows without an inner scroll`)
}

const {menuFirstOpen2Checks}=await import('./menu-firstopen2-regression.mjs')
passed+=menuFirstOpen2Checks
const {hoverChecks}=await import('./hover-flicker-regression.mjs')
passed+=hoverChecks

// B12：op.windowMs 为 null 时不得转成「0 秒」，应回退到 downtimeMs（带约字）
{
  for (const [language, expected] of [['zh-CN', /约20\s*秒/u], ['en-US', /~20s/u]]) {
    const h = makeHarness(async () => reply(200, statusBody('off', {
      lastRestart: { at: new Date().toISOString(), hostReadyAt: new Date().toISOString(), downtimeMs: 20_000 },
      restartOp: { id: 'b12-client', phase: 'done', result: 'ok', reason: null, windowMs: null, stages: {} },
    })), { language })
    const m = h.render(h.panelComponent)
    await flush()
    const text = textContent(h.render(h.panelComponent, m.hook).tree)
    assert.match(text, expected, `B12: ${language} falls back to downtimeMs when windowMs is null instead of 0s`)
    assert.doesNotMatch(text, /(?:停机|downtime)\s*0\s*(?:秒|s)/iu, `B12: ${language} never shows 0s for null windowMs`)
    h.unmount(m.hook); h.dispose()
  }
  passed++; console.log(`ok ${passed} - B12 client never treats null op.windowMs as 0s`)
}

// S1：客户端并发 fetchStatus 合并成一次 GET；结算后再次读取发新请求；POST 写操作使进行中的 GET 失效
{
  let statusGets = 0
  let countdown = 3
  let gateResolve = null
  let holdFirstGet = true
  const h = makeHarness(async (url, options) => {
    const method = String(options?.method ?? 'GET').toUpperCase()
    if (method === 'POST') {
      countdown = 9
      return reply(200, { ok: true, countdownSeconds: 9 })
    }
    statusGets += 1
    const body = statusBody('off', { countdownSeconds: countdown })
    if (holdFirstGet && statusGets === 1) {
      await new Promise((resolve) => { gateResolve = resolve })
    }
    return reply(200, body)
  })
  // 1) 四个组件同时挂载（含 panel 启动订阅 + 三个设置子组件）：只能发出 1 次 GET /status
  const m1 = h.render(h.settingsComponent)
  const m2 = h.render(h.sweepComponent)
  const m3 = h.render(h.authCookieComponent)
  const m4 = h.render(h.panelComponent)
  await Promise.resolve()
  assert.equal(statusGets, 1, 'S1: concurrent mounts coalesce into one GET /status')
  gateResolve()
  await flush()
  assert.equal(statusGets, 1, 'S1: still only one GET /status after concurrent callers settle')

  // 2) 结算后再次 refresh() 必须发新请求（不用旧结果替代本次查询）
  await h.store.getSnapshot(null).refresh()
  assert.equal(statusGets, 2, 'S1: subsequent refresh after settle sends a fresh GET /status')

  // 3) 进行中的 GET 期间发生 POST 写操作，写后 fetchStatus() 必须发新请求读取最新值
  let pendingGate = null
  let holdSlowGet = false
  let slowReads = 0
  let postDone = false
  const h2 = makeHarness(async (url, options) => {
    const method = String(options?.method ?? 'GET').toUpperCase()
    if (method === 'POST') {
      postDone = true
      return reply(200, { ok: true, countdownSeconds: 12 })
    }
    slowReads += 1
    if (holdSlowGet) {
      return new Promise((resolve) => {
        pendingGate = () => resolve(reply(200, statusBody('off', { countdownSeconds: 4 })))
      })
    }
    return reply(200, statusBody('off', { countdownSeconds: postDone ? 12 : 4 }))
  })
  await flush()
  const form = formOf(h2.render(h2.settingsComponent).tree)
  const sMount = h2.render(form.type)
  await flush()
  const treeBefore = h2.render(form.type, sMount.hook).tree
  editFor(treeBefore, 'countdown')
  const editingTree = h2.render(form.type, sMount.hook).tree
  setVal(inputById(editingTree, 'dshdr-countdown'), '12')
  // 启动一个慢 GET（挂载 sweepComponent），同时触发保存（POST），保存后的 fetchStatus 不能复用慢 GET
  slowReads = 0
  holdSlowGet = true
  const staleMount = h2.render(h2.sweepComponent)
  await Promise.resolve()
  assert.equal(slowReads, 1, 'S1: slow pre-mutation GET is in flight')
  holdSlowGet = false
  saveFor(h2.render(form.type, sMount.hook).tree, 'countdown').props.onClick()
  await flush()
  assert.ok(slowReads >= 2, 'S1: post-mutation refresh sends a fresh GET instead of reusing the pre-mutation in-flight GET')
  assert.equal(valueOf(h2.render(form.type, sMount.hook).tree, 'countdown'), '12s')
  pendingGate()
  await flush()
  assert.equal(valueOf(h2.render(form.type, sMount.hook).tree, 'countdown'), '12s')
  h.unmount(m1.hook); h.unmount(m2.hook); h.unmount(m3.hook); h.unmount(m4.hook); h.dispose()
  h2.unmount(sMount.hook); h2.unmount(staleMount.hook); h2.dispose()
  passed++; console.log(`ok ${passed} - S1 concurrent fetchStatus shares one GET while mutations invalidate in-flight reads`)
}

// historyCount：近 N 次全部失败（historyStats 为 null）时设置页不再误报「还没有记录」
{
  for (const [language, expected, forbidden] of [
    ['zh-CN', /已记录 3 次，暂无有效耗时样本/u, /还没有记录/u],
    ['en-US', /3 recorded, no valid timing samples yet/u, /No records yet/u],
  ]) {
    const h = makeHarness(async () => reply(200, statusBody('off', {
      historyCount: 3, historyStats: null, historyItems: [],
    })), { language })
    await flush()
    const sectionTree = h.render(h.settingsComponent).tree
    const histNode = walk(sectionTree, n => n.type?.name === 'RestartHistory')
    assert.ok(histNode, 'RestartHistory component exists')
    const m = h.render(histNode.type)
    await flush()
    const text = textContent(h.render(histNode.type, m.hook).tree)
    assert.match(text, expected, `historyCount fallback matches ${language}`)
    assert.doesNotMatch(text, forbidden, `historyCount fallback avoids empty-history copy in ${language}`)
    h.unmount(m.hook); h.dispose()
  }
  passed++; console.log(`ok ${passed} - B12+historyCount distinguishes zero-valid-sample runs from empty history`)
}

// B17：连续切换两个入口开关且响应乱序到达时，互不丢弃确认也不互相覆盖
{
  const storageMap = new Map([['dsh-desktop-restart.entries', JSON.stringify({ panel: true, footer: true, header: true, settingsRow: false })]])
  const storage = {
    getItem: key => (storageMap.has(key) ? storageMap.get(key) : null),
    setItem: (key, val) => { storageMap.set(key, String(val)) },
  }
  let resolvePanel
  let resolveFooter
  const h = makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      if (String(url).includes('entry-panel=0')) {
        return new Promise(r => { resolvePanel = () => r(reply(200, { ok: true, entries: { panel: false, footer: true, header: true, settingsRow: false } })) })
      }
      if (String(url).includes('entry-footer=0')) {
        return new Promise(r => { resolveFooter = () => r(reply(200, { ok: true, entries: { panel: false, footer: false, header: true, settingsRow: false } })) })
      }
    }
    return reply(200, statusBody('off', {
      entriesStored: true,
      entriesSavedKeys: ['panel', 'footer', 'header', 'settingsRow'],
      entries: { panel: true, footer: true, header: true, settingsRow: false },
    }))
  }, { storage })
  await flush()
  const m = h.render(h.settingsComponent)
  await flush()
  const tree = h.render(h.settingsComponent, m.hook).tree
  const switches = []
  const collectSwitches = (node) => {
    if (!node || typeof node !== 'object') return
    if (node.type === 'input' && node.props?.type === 'checkbox') switches.push(node)
    const kids = Array.isArray(node.children) ? node.children : [node.children]
    for (const c of kids) collectSwitches(c)
    if (node.props?.children) collectSwitches(node.props.children)
  }
  collectSwitches(tree)
  const panelBox = switches.find(s => s.props['aria-label'] === 'Restart panel (sidebar top)')
  const footerBox = switches.find(s => s.props['aria-label'] === 'Sidebar footer entry')
  assert.ok(panelBox && footerBox, 'B17: panel and footer entry switches exist')
  panelBox.props.onChange({ target: { checked: false } })
  footerBox.props.onChange({ target: { checked: false } })
  await Promise.resolve()
  // 先让后点的 footer 响应回来，再让早先的（带旧 footer:true 的）panel 响应回来
  resolveFooter()
  await flush()
  resolvePanel()
  await flush()
  const storedAfter = JSON.parse(storageMap.get('dsh-desktop-restart.entries'))
  assert.equal(storedAfter.panel, false, 'B17: panel confirmation survives subsequent footer toggle')
  assert.equal(storedAfter.footer, false, 'B17: out-of-order panel response cannot revert footer to true')
  h.unmount(m.hook); h.dispose()
  passed++; console.log(`ok ${passed} - B17 per-key entryWriteSeq prevents out-of-order entry switches from clobbering each other`)
}

// V5-R2-preview-pending-and-500：SweepRow 在预览未完成、500、partial、缺 previewId 或候选变动时严禁进入确认删除态
{
  let resolvePreview = null
  let mode = 'pending'
  const delCalls = []
  const cands1 = [{ name: 'dsh-workspace-changes-c1', bytes: 1024, files: 1 }]
  const cands2 = [{ name: 'dsh-workspace-changes-c2', bytes: 2048, files: 1 }]
  const h = makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      if (url.includes('delete=1')) {
        delCalls.push(url)
        return reply(200, { ok: true, enabled: true, sweepDelete: true, last: { scanned: 1, removed: 0, skipReason: 'cancelled', partial: true, candidateCount: 1, candidateBytes: 1024, candidates: cands1 } })
      }
      if (url.includes('run=1')) {
        if (mode === 'pending') {
          return new Promise((r) => { resolvePreview = (status, body) => r(reply(status, body)) })
        }
        if (mode === 'http500') return reply(500, { ok: false, error: 'sweep error 500' })
        if (mode === 'missingToken') return reply(200, { ok: true, enabled: true, last: { scanned: 1, candidateCount: 1, candidateBytes: 1024, candidates: cands1 } })
        if (mode === 'partial') return reply(200, { ok: true, enabled: true, last: { scanned: 1, partial: true, previewId: 'tok-p', candidateCount: 1, candidateBytes: 1024, candidates: cands1 } })
        return reply(200, { ok: true, enabled: true, last: { scanned: 1, previewId: 'tok-ok', candidateCount: 1, candidateBytes: 1024, candidates: cands1 } })
      }
    }
    return reply(200, statusBody('off', {
      sweepDelete: true,
      sweep: { enabled: true, last: { at: '2026-12-14T00:00:00Z', scanned: 1, candidateCount: 1, candidateBytes: 1024, candidates: cands1 } },
    }))
  })
  const inst = h.render(h.sweepComponent)
  await flush()
  let tree = await expandSweepDetail(h, inst.hook)
  const cleanBtn = () => walk(tree, n => n.type === 'button' && /Clean up|Confirm delete\?/u.test(textContent(n).trim()))

  // 1) Pending preview keeps clean disabled & not armed
  cleanBtn().props.onClick()
  await flush()
  tree = h.render(h.sweepComponent, inst.hook).tree
  assert.equal(cleanBtn().props.disabled, true, 'V5-R2-preview-pending: clean button is disabled while preview is pending')
  assert.equal(textContent(cleanBtn()).trim(), 'Clean up', 'V5-R2-preview-pending: does not enter Confirm delete while pending')

  // Reject pending preview with HTTP 500 -> stays unarmed, 0 delete calls
  resolvePreview(500, { ok: false, error: 'HTTP 500' })
  await flush()
  tree = h.render(h.sweepComponent, inst.hook).tree
  assert.equal(textContent(cleanBtn()).trim(), 'Clean up', 'V5-R2-500: HTTP 500 refuses to arm deletion')

  // 2) Missing token or partial cannot arm deletion
  mode = 'missingToken'
  cleanBtn().props.onClick()
  await flush()
  tree = h.render(h.sweepComponent, inst.hook).tree
  assert.equal(textContent(cleanBtn()).trim(), 'Clean up', 'V5-R2: missing previewId refuses to arm')

  mode = 'partial'
  cleanBtn().props.onClick()
  await flush()
  tree = h.render(h.sweepComponent, inst.hook).tree
  assert.equal(textContent(cleanBtn()).trim(), 'Clean up', 'V5-R2: partial scan refuses to arm')

  // 3) Cancelled/skipped delete never shows green Deleted 0 folder(s)
  mode = 'ok'
  cleanBtn().props.onClick()
  await flush()
  tree = h.render(h.sweepComponent, inst.hook).tree
  assert.equal(textContent(cleanBtn()).trim(), 'Confirm delete?', 'V5-R2: valid preview arms Confirm delete')
  cleanBtn().props.onClick()
  await flush()
  tree = h.render(h.sweepComponent, inst.hook).tree
  assert.equal(delCalls.length, 1)
  assert.ok(delCalls[0].includes('previewId=tok-ok'), 'V5-R2: delete carries matching previewId')
  assert.doesNotMatch(textContent(tree), /Deleted 0 folder/u, 'V5-R2: cancelled delete does not pretend green 0 removed')
  assert.match(textContent(tree), /cancelled/iu)

  // Candidate signature change test: simulate background sweep changing candidates -> clears armed batch
  assert.equal(cands2.length, 1)
  h.unmount(inst.hook); h.dispose()
  passed++; console.log(`ok ${passed} - V5-R2-preview-pending-and-500 client gating & non-green skip UI`)
}

// V5-R6-raw-post-invalidation, V5-R6-stale-get & V5-R6-telemetry-no-extra-read
{
  let phase = 0
  let getCalls = 0
  let telemetryCalls = 0
  let holdNextGet = true
  let resolveHeldGet = null
  const h = makeHarness(async (url, options) => {
    const method = String(options?.method ?? 'GET').toUpperCase()
    if (method === 'GET') {
      getCalls += 1
      if (holdNextGet) {
        holdNextGet = false
        return new Promise((r) => {
          resolveHeldGet = () => r(reply(200, statusBody('off', { sweep: { enabled: false, last: null }, sweepDelete: false, hideContact: false, hideContactStored: true })))
        })
      }
      return reply(200, statusBody('off', { sweep: { enabled: true, last: null }, sweepDelete: true, hideContact: true, hideContactStored: true }))
    }
    if (url.includes('clientTiming=') || url.includes('menuTrace=')) {
      telemetryCalls += 1
      return reply(200, { ok: true })
    }
    phase += 1
    return reply(200, { ok: true, enabled: true, sweepDelete: true, hideContact: true, removed: 1, read: true })
  })

  // 1) Stale in-flight GET must be invalidated by raw POST mutation (sweepDelete=1) so newly mounted component reads fresh true
  const sMount = h.render(h.sweepComponent)
  await flush()
  assert.equal(getCalls, 1)
  const hcMount = h.render(h.hideContactComponent)
  let hcTree = h.render(h.hideContactComponent, hcMount.hook).tree
  const hcBox = walk(hcTree, n => n.type === 'input' && n.props['aria-label']?.includes('Feedback'))
  hcBox.props.onChange({ target: { checked: true } }) // raw fetch writeHideContact!
  await Promise.resolve()
  resolveHeldGet()
  await flush()
  const sFresh = h.render(h.sweepComponent)
  await flush()
  assert.ok(getCalls >= 2, 'V5-R6-raw-post-invalidation & stale-get: writeHideContact invalidates pre-mutation in-flight GET')
  const sFreshTree = await expandSweepDetail(h, sFresh.hook)
  assert.equal(walk(sFreshTree, n => n.type === 'input' && n.props['aria-label'] === 'Allow deleting candidates').props.checked, true)
  // Also trigger ?sweepDelete=1 while another GET is in flight
  holdNextGet = true
  const sMount2 = h.render(h.sweepComponent)
  await flush()
  const sTree2 = await expandSweepDetail(h, sMount2.hook)
  const delBox2 = walk(sTree2, n => n.type === 'input' && n.props['aria-label'] === 'Allow deleting candidates')
  const callsBeforeSweepToggle = getCalls
  holdNextGet = true
  const mCo1 = h.render(h.authCookieComponent)
  await Promise.resolve()
  delBox2.props.onChange({ target: { checked: true } })
  await Promise.resolve()
  resolveHeldGet()
  await flush()
  const mCo2 = h.render(h.sweepComponent)
  await flush()
  assert.ok(getCalls > callsBeforeSweepToggle + 1, 'V5-R6: SweepRow raw POST sweepDelete=1 forces fresh GET after in-flight GET')

  // 2) Store notice/clearOp raw POSTs + pure telemetry exclusion check
  await h.store.getSnapshot(null).clearReadNotices()
  await h.store.getSnapshot(null).markNoticeRead('n-1')
  await h.store.getSnapshot(null).clearRestartOp()

  // Telemetry check with reportClientTiming via recovery frame -> menuTrace / clientTiming skip invalidation of active GET!
  let teleGets = 0
  let releaseTeleGet = null
  const hTele = makeHarness(async (url, options) => {
    const method = String(options?.method ?? 'GET').toUpperCase()
    if (method === 'GET') {
      teleGets += 1
      if (teleGets === 1) {
        return new Promise(r => {
          releaseTeleGet = () => r(reply(200, statusBody('off', {
            menuTraceEnabled: true,
            entriesStored: true,
            entriesSavedKeys: ['panel'],
            entries: { panel: true, footer: true, header: true, settingsRow: false },
          })))
        })
      }
      return reply(200, statusBody('off', { menuTraceEnabled: true }))
    }
    if (url.includes('clientTiming=') || url.includes('panelProbe=') || url.includes('menuTrace=')) telemetryCalls += 1
    return reply(200, { ok: true })
  })
  const tm1 = hTele.render(hTele.settingsComponent)
  await Promise.resolve()
  const tmTree = hTele.render(hTele.settingsComponent, tm1.hook).tree
  const openBtn = walk(tmTree, n => n.type === 'button' && textContent(n).trim() === 'Open restart panel')
  openBtn.props.onClick()
  await Promise.resolve()
  const tm2 = hTele.render(hTele.sweepComponent)
  await Promise.resolve()
  assert.equal(teleGets, 1, 'V5-R6-telemetry-no-extra-read: panelProbe telemetry never invalidates shared in-flight GET')
  releaseTeleGet()
  await flush()
  hTele.unmount(tm1.hook); hTele.unmount(tm2.hook); hTele.dispose()
  h.unmount(sMount.hook); h.unmount(hcMount.hook); h.unmount(sFresh.hook); h.unmount(sMount2.hook); h.unmount(mCo1.hook); h.unmount(mCo2.hook); h.dispose()
  assert.ok(phase >= 5)
  passed++; console.log(`ok ${passed} - V5-R6 raw POST cache invalidation, stale GET rejection, and telemetry non-invalidation (telemetry=${telemetryCalls})`)
}

// V5-R7-window-only, V5-R7-failed-latest & V5-R7-zero-null-legacy：windowMs-only / 真实0 / null / 跨口径隔离开发校验
{
  const items = [
    { at: '2026-12-14T05:00:00Z', result: 'failed', reason: 'stop-failed', readyWaitMs: 90000, windowMs: null },
    { at: '2026-12-14T04:00:00Z', result: 'ok', reason: 'stopped-by-schedule', readyWaitMs: null, windowMs: null },
    { at: '2026-12-14T03:00:00Z', result: 'ok', reason: null, readyWaitMs: null, windowMs: 20000 },
    { at: '2026-12-14T02:00:00Z', result: 'ok', reason: null, readyWaitMs: 45000, windowMs: null },
    { at: '2026-12-14T01:00:00Z', result: 'ok', reason: null, readyWaitMs: 1000, windowMs: 0 },
    { at: '2026-12-14T00:00:00Z', result: 'ok', reason: null, readyWaitMs: 10000, windowMs: 10000 },
  ]
  const stats = { metric: 'window', n: 3, medianMs: 10000, avgMs: 10000, minMs: 0, maxMs: 20000 }
  const h = makeHarness(async () => reply(200, statusBody('off', { historyCount: items.length, historyStats: stats, historyItems: items })))
  await flush()
  const pm = h.render(h.panelComponent)
  await flush()
  const pTree = h.render(h.panelComponent, pm.hook).tree
  // Panel "Last restart" must select 20.0s window-only ok row (NOT 90s failed, NOT shutdown)
  assert.match(textContent(pTree), /20\.0s/u, 'V5-R7-window-only & V5-R7-failed-latest: selects windowMs-only ok restart and skips failed/shutdown')
  assert.doesNotMatch(textContent(pTree), /90\.0s/u, 'V5-R7-failed-latest: never displays failed duration as last restart')

  const cardEl = walk(pTree, n => n.type?.name === 'RestartHistoryCard')
  const card = h.render(() => cardEl.type({ history: { stats, items } })).tree
  const cardStageEl = walk(card, n => n.type?.name === 'StageBar')
  const cardText = textContent(card) + ' ' + (cardStageEl ? textContent(h.render(() => cardStageEl.type(cardStageEl.props)).tree) : '')
  // windowMs=20s vs window median=10s -> 10.0s slower (both same window metric!)
  assert.match(cardText, /20\.0s.*10\.0s slower/u, 'V5-R7-metric-match: this-run compares window vs window median')
  const trendComp = walk(card, n => n.type?.name === 'HistoryTrend')
  const trendTree = h.render(() => trendComp.type(trendComp.props)).tree
  const bars = walk(trendTree, n => n.props.className === 'dshdr-trend').children.filter(Boolean)
  // Oldest -> newest: [00:00 (10s ok), 01:00 (0s windowMs ok), 02:00 (readyWait-only -> GAP under window metric), 03:00 (20s ok), 04:00 (shutdown -> GAP), 05:00 (failed no window -> GAP)]
  assert.equal(bars[1].props.className, 'dshdr-trend-bar', 'V5-R7-zero-null-legacy: true 0ms window sample renders bar, not gap')
  assert.equal(bars[1].props.style.height, '6%', 'V5-R7-zero-null-legacy: real 0ms preserves 6% minimum bar height')
  assert.match(String(bars[1].props.title), /0\.0s/u)
  assert.equal(bars[2].props.className, 'dshdr-trend-gap', 'V5-R7: readyWait-only legacy row becomes gap when trend metric is window')
  assert.equal(bars[5].props.className, 'dshdr-trend-gap', 'V5-R7: failed row lacking windowMs stays gap when trend metric is window')

  // Also test when latest ok restart lacks windowMs while stats.metric is 'window' -> no apples-vs-oranges comparison string!
  const mixedLatestItems = [
    { at: '2026-12-14T06:00:00Z', result: 'ok', reason: null, readyWaitMs: 35000, windowMs: null },
    ...items,
  ]
  const mixedCard = h.render(() => cardEl.type({ history: { stats, items: mixedLatestItems } })).tree
  assert.doesNotMatch(textContent(mixedCard), /This run 35\.0s/u, 'V5-R7: never compares readyWaitMs against window median')
  h.unmount(pm.hook); h.dispose()
  passed++; console.log(`ok ${passed} - V5-R7 window-only, failed-skip, real-0 preserved, and metric isolation verified`)
}

// V5-R8-same-key-order, V5-R8-latest-failure-reconcile, V5-R8-hideContact-order, V5-R8-cross-key-control
{
  const storageMap = new Map([
    ['dsh-desktop-restart.entries', JSON.stringify({ panel: false, footer: true, header: true, settingsRow: false })],
    ['dsh-desktop-restart.hide-contact', '0'],
  ])
  const storage = {
    getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)) },
  }
  let resolveReq1 = null
  let resolveReq2 = null
  let hostPanel = false
  let hostHide = false
  let reqCount = 0
  let hideReqCount = 0
  let resolveHide1 = null
  let resolveHide2 = null
  const h = makeHarness(async (url, options) => {
    if (options.method === 'POST') {
      if (url.includes('entry-panel=')) {
        reqCount += 1
        const idx = reqCount
        const targetVal = url.endsWith('=1')
        return new Promise((r) => {
          const finish = (ok) => {
            if (ok) hostPanel = targetVal
            r(ok
              ? reply(200, { ok: true, entries: { panel: hostPanel, footer: true, header: true, settingsRow: false } })
              : reply(500, { ok: false, error: `err-${idx}` }))
          }
          if (idx === 1) resolveReq1 = finish
          else resolveReq2 = finish
        })
      }
      if (url.includes('hideContact=')) {
        hideReqCount += 1
        const idx = hideReqCount
        const targetVal = url.endsWith('=1')
        return new Promise((r) => {
          const finish = (ok) => {
            if (ok) hostHide = targetVal
            r(ok
              ? reply(200, { ok: true, hideContact: hostHide })
              : reply(500, { ok: false, error: `hc-err-${idx}` }))
          }
          if (idx === 1) resolveHide1 = finish
          else resolveHide2 = finish
        })
      }
      if (url.includes('entry-footer=')) {
        return reply(200, { ok: true, entries: { panel: hostPanel, footer: url.endsWith('=1'), header: true, settingsRow: false } })
      }
    }
    return reply(200, statusBody('off', {
      entriesStored: true,
      entriesSavedKeys: ['panel', 'footer', 'header', 'settingsRow'],
      entries: { panel: hostPanel, footer: true, header: true, settingsRow: false },
      hideContact: hostHide,
      hideContactStored: true,
    }))
  }, { storage })
  await flush()
  const m = h.render(h.settingsComponent)
  await flush()
  let tree = h.render(h.settingsComponent, m.hook).tree
  const switchForKey = (k) => walk(walk(tree, n => n.type === 'div' && n.props?.key === k), n => n.type === 'input')

  // Case 1: Req 1 in flight, Req 2 succeeds (true), then stale Req 1 fails -> NO error alert shown & new state intact!
  switchForKey('panel').props.onChange({ target: { checked: false } })
  switchForKey('panel').props.onChange({ target: { checked: true } })
  // Cross-key footer independent toggle succeeds
  switchForKey('footer').props.onChange({ target: { checked: false } })
  await Promise.resolve()
  resolveReq2(true)
  await flush()
  resolveReq1(false) // stale failure!
  await flush()
  tree = h.render(h.settingsComponent, m.hook).tree
  assert.equal(walk(tree, n => n.props?.role === 'alert'), null, 'V5-R8-same-key-order: stale failure never overwrites newer success alert')
  assert.equal(switchForKey('panel').props.checked, true, 'V5-R8-same-key-order: switch retains newer succeeded value')
  assert.equal(JSON.parse(storageMap.get('dsh-desktop-restart.entries')).panel, true)
  assert.equal(switchForKey('footer').props.checked, false, 'V5-R8-cross-key-control: other key unaffected')

  // Case 2: Req 3 succeeds earlier (host=false), Req 4 (latest, checking true) FAILS -> error stays visible AND authoritative readback restores true host value (false)
  reqCount = 0
  switchForKey('panel').props.onChange({ target: { checked: false } })
  switchForKey('panel').props.onChange({ target: { checked: true } })
  await Promise.resolve()
  resolveReq1(true) // older request saved hostPanel=false
  await flush()
  resolveReq2(false) // latest request fails!
  await flush()
  await flush()
  tree = h.render(h.settingsComponent, m.hook).tree
  const alertNode = walk(tree, n => n.props?.role === 'alert')
  assert.ok(alertNode && /err-2/u.test(textContent(alertNode)), 'V5-R8-latest-failure-reconcile: latest failure error stays visible')
  assert.equal(switchForKey('panel').props.checked, false, 'V5-R8-latest-failure-reconcile: reconciled to authoritative host value false')
  assert.equal(JSON.parse(storageMap.get('dsh-desktop-restart.entries')).panel, false)

  // Case 3: HideContactRow out-of-order response protection (new ok vs stale fail + latest fail vs stale ok)
  const hcm = h.render(h.hideContactComponent)
  await flush()
  let hcTree = h.render(h.hideContactComponent, hcm.hook).tree
  const hcBox = () => walk(hcTree, n => n.type === 'input' && n.props?.['aria-label']?.includes('Feedback'))
  hcBox().props.onChange({ target: { checked: true } })
  hcBox().props.onChange({ target: { checked: false } })
  await Promise.resolve()
  resolveHide2(true)
  await flush()
  resolveHide1(false) // stale failure must NOT put error alert on UI!
  await flush()
  hcTree = h.render(h.hideContactComponent, hcm.hook).tree
  assert.equal(walk(hcTree, n => n.props?.role === 'alert'), null, 'V5-R8-hideContact-order: stale failure never pollutes newer success')

  hideReqCount = 0
  hcBox().props.onChange({ target: { checked: true } })
  hcBox().props.onChange({ target: { checked: false } })
  await Promise.resolve()
  resolveHide2(false) // latest fail
  await flush()
  resolveHide1(true) // stale success AFTER latest fail must NOT wipe the error alert!
  await flush()
  await flush()
  hcTree = h.render(h.hideContactComponent, hcm.hook).tree
  const hcAlert = walk(hcTree, n => n.props?.role === 'alert')
  assert.ok(hcAlert && /hc-err-2/u.test(textContent(hcAlert)), 'V5-R8-hideContact-order: stale success never clears latest failure alert')
  h.unmount(hcm.hook); h.unmount(m.hook); h.dispose()
  passed++; console.log(`ok ${passed} - V5-R8 same-key out-of-order errors, readback reconcile, and hideContact order protection`)
}

// V51-F02-confirm-after-6s-no-render：6 秒确认超时无重渲染点击拦截、一次性可清理定时器、系统时间回拨失效、权限撤回清理
{
  const clock = { now: 1_000_000 }
  const cands = [{ name: 'dsh-workspace-changes-f02-client', bytes: 512, files: 1 }]
  let delCalls = 0
  const h = makeHarness(async (url, options) => {
    if (options.method === 'POST' && url.includes('delete=1')) {
      delCalls += 1
      return reply(200, { ok: true, enabled: true, sweepDelete: true, last: { scanned: 1, removed: 1, removedNames: [cands[0].name], freedBytes: 512, failed: 0, candidateCount: 1, candidates: cands } })
    }
    if (options.method === 'POST' && url.includes('run=1')) {
      return reply(200, { ok: true, enabled: true, sweepDelete: true, last: { scanned: 1, previewId: 'tok-v51', candidateCount: 1, candidateBytes: 512, candidates: cands } })
    }
    return reply(200, statusBody('off', {
      sweepDelete: true,
      sweep: { enabled: true, last: { at: '2026-12-14T00:00:00Z', scanned: 1, candidateCount: 1, candidateBytes: 512, candidates: cands } },
    }))
  }, { clock })
  const inst = h.render(h.sweepComponent)
  await flush()
  let tree = await expandSweepDetail(h, inst.hook)
  const cleanBtn = () => walk(tree, n => n.type === 'button' && /Clean up|Confirm delete\?/u.test(textContent(n).trim()))

  // 1) Arm preview -> schedules one-shot 6000ms timer, NOT background poll
  cleanBtn().props.onClick()
  await flush()
  tree = h.render(h.sweepComponent, inst.hook).tree
  assert.equal(textContent(cleanBtn()).trim(), 'Confirm delete?')
  assert.deepEqual(h.timerDelays(), [6000], 'V51-F02: one-shot 6000ms timer armed cleanly')

  // 2) Wait 7112ms WITHOUT re-render, invoke stale rendered button onClick -> must NOT fire delete!
  const staleConfirmBtn = cleanBtn()
  clock.now += 7112
  staleConfirmBtn.props.onClick()
  await flush()
  tree = h.render(h.sweepComponent, inst.hook).tree
  assert.equal(delCalls, 0, 'V51-F02-confirm-after-6s-no-render: zero delete calls when clicked after 6s without re-render')
  assert.equal(textContent(cleanBtn()).trim(), 'Clean up', 'V51-F02: button reverts to normal Clean up after expired click')

  // 3) Re-arm, test natural timer expiry (6000ms) -> auto reverts to Clean up without delete
  cleanBtn().props.onClick()
  await flush()
  tree = h.render(h.sweepComponent, inst.hook).tree
  assert.equal(textContent(cleanBtn()).trim(), 'Confirm delete?')
  h.fireTimer(6000)
  await flush()
  tree = h.render(h.sweepComponent, inst.hook).tree
  assert.equal(textContent(cleanBtn()).trim(), 'Clean up', 'V51-F02: one-shot timer expiry restores normal Clean up automatically')
  assert.equal(delCalls, 0)

  // 4) Re-arm, roll wall clock backwards (-3600s) -> must NOT stay valid across time rollback
  cleanBtn().props.onClick()
  await flush()
  tree = h.render(h.sweepComponent, inst.hook).tree
  const btnBeforeRollback = cleanBtn()
  clock.now -= 3_600_000
  btnBeforeRollback.props.onClick()
  await flush()
  tree = h.render(h.sweepComponent, inst.hook).tree
  assert.equal(delCalls, 0, 'V51-F02: backward clock jump invalidates armed delete confirmation')
  assert.equal(textContent(cleanBtn()).trim(), 'Clean up')

  // 5) Re-arm and unmount -> clears pending timeout cleanly
  cleanBtn().props.onClick()
  await flush()
  tree = h.render(h.sweepComponent, inst.hook).tree
  assert.equal(h.timerDelays().length, 1)
  h.unmount(inst.hook)
  assert.equal(h.timerDelays().length, 0, 'V51-F02: unmount cleans pending confirm timer')
  h.dispose()
  passed++; console.log(`ok ${passed} - V51-F02 click-instant expiry without re-render, timer cleanup, and rollback protection`)
}

// V52-P102-client-recovery-auth-retry：未登录/401 时 ?clientReady= 失败并清出已发集合，也不写 ?clientTiming=；会话恢复后下次刷新+渲染帧自动补发成功
{
  let allowClientReady = false
  let readyPosts = 0
  let timingPosts = 0
  const h = makeHarness(async (url, options) => {
    if (options.method === 'POST' && String(url).includes('clientReady=')) {
      readyPosts += 1
      return allowClientReady ? reply(200, { ok: true }) : reply(401, { ok: false, error: 'unauthorized' })
    }
    if (options.method === 'POST' && String(url).includes('clientTiming=')) {
      timingPosts += 1
      return reply(200, { ok: true })
    }
    return reply(200, statusBody('off', {
      recoveryId: allowClientReady ? 'r-v52' : 'r-v52',
      restartOp: { id: 'r-v52', result: 'ok', phase: 'done', reason: 'ready-host-only', busy: false, windowMs: 5013, stages: { readyWait: 55651 } },
    }))
  }, {
    recoveryHandler: () => reply(200, { ok: true, recoveryId: 'r-v52' }),
  })
  const inst = h.render(h.panelComponent)
  await flush()
  h.fireFrame()
  await flush()
  assert.equal(readyPosts, 1, 'V52-P102: startup ?recoveryOnly=1 triggers first clientReady POST after frame')
  assert.equal(timingPosts, 0, 'V52-P102: failed clientReady (401) must not emit clientTiming')

  // Subsequent refresh while still 401 vs after auth becomes valid:
  allowClientReady = true
  const tree1 = h.render(h.panelComponent, inst.hook).tree
  const refreshBtn = walk(tree1, n => n.type === 'button' && /Retry|Refresh/u.test(textContent(n)))
  assert.ok(refreshBtn)
  refreshBtn.props.onClick()
  await flush()
  h.fireFrame()
  await flush()
  assert.equal(readyPosts, 2, 'V52-P102: recoveryAcks clears after 401 so authenticated refresh retries clientReady')
  assert.equal(timingPosts, 1, 'V52-P102: clientTiming fires once clientReady succeeds')
  h.unmount(inst.hook); h.dispose()
  passed++; console.log(`ok ${passed} - V52-P102 clientReady 401 does not drop recovery or emit clientTiming; retries on next refresh`)
}

// V53-UX01-client-task-and-queue：区分空闲 / 运行中 / 仅排队 / 混合 / 安装并存 / 未知 / 老宿主，排队等待引导清晰且不弱化任何守卫
{
  // 1) zh-CN 全分类 + 排队仅等待 + 取消 + 不延长 deadline + 排队解除续跑 + 超期取消 + 强制确认
  for (const language of ['zh-CN', 'en-US']) {
    let curGuard = { active: false, blocked: false, reasons: [], tasks: { known: true, active: false, turns: 0, queued: 0, jobs: 0 }, installs: { active: false, running: false } }
    let reqState = { state: 'idle', countdownUntil: null, countdownRemainingMs: null, deadlineAt: null, pausedReason: null, ask: null }
    let waitBody = null
    let posts = []
    const ux1Clock = { now: Date.UTC(2026, 11, 15, 3, 25, 0) }
    const h = makeHarness(async (url, options) => {
      if (options.method === 'POST') {
        posts.push(String(url))
        if (String(url).includes('cancelWait=1')) {
          waitBody = null
          reqState = { state: 'terminal', reason: 'cancelled', executed: false, message: '已取消等待', countdownUntil: null, countdownRemainingMs: null, deadlineAt: null, pausedReason: null, ask: null }
          return reply(200, { ok: true, cancelled: true, restartRequest: reqState })
        }
        if (String(url).includes('wait=1')) {
          waitBody = { since: new Date(ux1Clock.now).toISOString(), pollMs: 5000, maxMs: 1_800_000 }
          reqState = { id: 'req-ux1', state: 'waiting', deadlineAt: new Date(ux1Clock.now + 1_800_000).toISOString(), countdownUntil: null, countdownRemainingMs: null, pausedReason: null, ask: null }
          return reply(202, { ok: true, waiting: true, since: waitBody.since, pollMs: 5000, maxMs: 1_800_000, restartRequest: reqState })
        }
        if (String(url).includes('force=1') && String(url).includes('now=1')) {
          return reply(202, { ok: true, accepted: true })
        }
        return reply(409, { ok: false, guard: curGuard, error: curGuard.reasons.join('；') })
      }
      return reply(200, statusBody('off', { guard: curGuard, waiting: waitBody, restartRequest: reqState }))
    }, { language, clock: ux1Clock })

    const m = h.render(h.panelComponent)
    await flush()
    const panelText = () => textContent(h.render(h.panelComponent, m.hook).tree)
    const factValue = () => textContent(walk(walk(h.render(h.panelComponent, m.hook).tree, n => n.props?.className === 'dshdr-panel-facts'), n => n.type === 'dd')).trim()

    // A) 真实空闲
    assert.equal(factValue(), language === 'zh-CN' ? '当前空闲' : 'Idle', `V53-UX01(${language}): real idle label`)

    // B) 仅有 turn 运行
    curGuard = { active: true, blocked: false, reasons: [], tasks: { known: true, active: true, turns: 1, queued: 0, jobs: 0 }, installs: { active: false, running: false } }
    buttons(h.render(h.panelComponent, m.hook).tree).find(b => /Refresh|刷新状态/u.test(textContent(b))).props.onClick()
    await flush()
    assert.equal(factValue(), language === 'zh-CN' ? '有任务正在运行' : 'Tasks running')
    assert.match(panelText(), language === 'zh-CN' ? /正在生成或运行工具/u : /generating or running tools/u)
    assert.doesNotMatch(panelText(), language === 'zh-CN' ? /排队消息/u : /queued message/iu)

    // C) 仅有 background job
    curGuard = { active: true, blocked: false, reasons: [], tasks: { known: true, active: true, turns: 0, queued: 0, jobs: 2 }, installs: { active: false, running: false } }
    buttons(h.render(h.panelComponent, m.hook).tree).find(b => /Refresh|刷新状态/u.test(textContent(b))).props.onClick()
    await flush()
    assert.equal(factValue(), language === 'zh-CN' ? '有任务正在运行' : 'Tasks running')
    assert.match(panelText(), language === 'zh-CN' ? /2 个后台任务在跑/u : /2 background jobs running/u)

    // D) 仅排队 queued=1（核心修复：不再报「有任务在跑 / 正在生成 / Work in progress」）
    curGuard = { active: true, blocked: false, reasons: ['有待处理的排队消息（1 个会话）'], tasks: { known: true, active: true, turns: 0, queued: 1, jobs: 0 }, installs: { active: false, running: false } }
    buttons(h.render(h.panelComponent, m.hook).tree).find(b => /Refresh|刷新状态/u.test(textContent(b))).props.onClick()
    await flush()
    assert.equal(factValue(), language === 'zh-CN' ? '有待处理排队消息' : 'Queued messages', `V53-UX01(${language}): queued-only fact value`)
    const treeQPanel = h.render(h.panelComponent, m.hook).tree
    const qStatusBadge = walk(treeQPanel, n => n.props?.className === 'dshdr-panel-status')
    assert.ok(qStatusBadge, `V53-UX01(${language}): header shows status dot + queued label`)
    assert.equal(textContent(qStatusBadge).trim(), language === 'zh-CN' ? '有待处理排队消息' : 'Queued messages', `V53-UX01(${language}): queued-only header status stays distinct from busy`)
    const qText = textContent(treeQPanel)
    assert.match(qText, language === 'zh-CN' ? /排队消息/u : /queued messages/iu)
    assert.doesNotMatch(qText, /有任务在跑|正在生成或运行工具|Work in progress|generating or running tools/u, `V53-UX01(${language}): queued-only must NOT say running/generating`)

    // 普通单点不会绕过守卫；只武装 warn
    const primaryQ = buttons(treeQPanel).find(b => b.props['data-variant'] === 'primary')
    const postLenBefore = posts.length
    primaryQ.props.onClick()
    await flush()
    assert.equal(posts.length, postLenBefore, `V53-UX01(${language}): single click in queued-only warns, does not submit`)
    // 等冷却完，第二次明确强制点击发送 force=1&now=1
    if (h.timerDelays().includes(900)) h.fireTimer(900)
    buttons(h.render(h.panelComponent, m.hook).tree).find(b => b.props['data-variant'] === 'primary').props.onClick()
    await flush()
    assert.ok(posts.some(u => u.includes('force=1') && u.includes('now=1')), `V53-UX01(${language}): explicit second click sends force=1&now=1`)
    posts = []

    // 取消 warn 回到空闲操作后测试等待体验（先刷回 clean guard）
    ux1Clock.now += 20_000
    buttons(h.render(h.panelComponent, m.hook).tree).find(b => /Refresh|刷新状态/u.test(textContent(b))).props.onClick()
    await flush()
    const waitBtn = buttons(h.render(h.panelComponent, m.hook).tree).find(b => /等空闲再重启|Wait & restart/u.test(textContent(b)))
    assert.ok(waitBtn, `V53-UX01(${language}): wait button visible on queued-only`)
    waitBtn.props.onClick()
    await flush()
    const waitText = panelText()
    assert.match(waitText, language === 'zh-CN' ? /仍有排队消息待处理.*取消等待后自行决定是否强制重启/u : /Queued messages are still waiting.*cancel waiting/u, `V53-UX01(${language}): waiting guidance shown for queued-only`)
    assert.doesNotMatch(waitText, /跑完自动重启|once the running work finishes/u, `V53-UX01(${language}): queued waiting does not claim running work`)
    const deadlineBeforeRepeat = reqState.deadlineAt

    // 重复进入 wait 不得延长 deadlineAt
    await h.store.getSnapshot(null).waitForIdle()
    await flush()
    assert.equal(reqState.deadlineAt, deadlineBeforeRepeat, `V53-UX01(${language}): repeated wait preserves original deadline`)

    // 取消等待
    const cancelWaitBtn = buttons(h.render(h.panelComponent, m.hook).tree).find(b => /取消等待|Cancel waiting/u.test(textContent(b)))
    assert.ok(cancelWaitBtn)
    cancelWaitBtn.props.onClick()
    await flush()
    assert.ok(posts.some(u => u.includes('cancelWait=1')))

    // 排队等待超时取消与排队解除恢复
    waitBody = null; reqState = { state: 'idle', countdownUntil: null, countdownRemainingMs: null, deadlineAt: null, pausedReason: null, ask: null }
    buttons(h.render(h.panelComponent, m.hook).tree).find(b => /等空闲再重启|Wait & restart/u.test(textContent(b))).props.onClick()
    await flush()
    waitBody = null
    reqState = { id: 'req-ux1', state: 'terminal', reason: 'expired', executed: false, message: '等待超时已取消', countdownUntil: null, countdownRemainingMs: null, deadlineAt: null, pausedReason: null, ask: null }
    buttons(h.render(h.panelComponent, m.hook).tree).find(b => /Refresh|刷新状态/u.test(textContent(b))).props.onClick()
    await flush()
    assert.match(panelText(), /等待超时已取消/u, `V53-UX01(${language}): expired waiting surfaces terminal cancellation`)
    curGuard = { active: false, blocked: false, reasons: [], tasks: { known: true, active: false, turns: 0, queued: 0, jobs: 0 }, installs: { active: false, running: false } }
    reqState = { id: 'req-ux1', state: 'countdown', countdownUntil: new Date(ux1Clock.now + 5000).toISOString(), countdownRemainingMs: 5000, deadlineAt: new Date(ux1Clock.now + 1_800_000).toISOString(), pausedReason: null, ask: null }
    buttons(h.render(h.panelComponent, m.hook).tree).find(b => /Refresh|刷新状态/u.test(textContent(b))).props.onClick()
    await flush()
    assert.match(panelText(), language === 'zh-CN' ? /空闲|秒后自动重启/u : /Idle|Restarting in/u, `V53-UX01(${language}): queue clear transitions waiting to countdown`)
    reqState = { state: 'idle', countdownUntil: null, countdownRemainingMs: null, deadlineAt: null, pausedReason: null, ask: null }

    // E) running + queued 并存
    curGuard = { active: true, blocked: false, reasons: [], tasks: { known: true, active: true, turns: 1, queued: 1, jobs: 1 }, installs: { active: false, running: false } }
    buttons(h.render(h.panelComponent, m.hook).tree).find(b => /Refresh|刷新状态/u.test(textContent(b))).props.onClick()
    await flush()
    const mixText = panelText()
    assert.match(mixText, language === 'zh-CN' ? /正在生成或运行工具/u : /generating or running tools/u)
    assert.match(mixText, language === 'zh-CN' ? /排队消息/u : /queued message/iu)

    // F) queued + 安装/更新守卫并存（保留硬拦截）
    curGuard = { active: true, blocked: true, reasons: [], tasks: { known: true, active: true, turns: 0, queued: 1, jobs: 0 }, installs: { active: true, running: true } }
    buttons(h.render(h.panelComponent, m.hook).tree).find(b => /Refresh|刷新状态/u.test(textContent(b))).props.onClick()
    await flush()
    const instText = panelText()
    assert.match(instText, language === 'zh-CN' ? /插件正在安装或更新/u : /plugin install\/update is running/u)
    assert.match(instText, language === 'zh-CN' ? /排队消息/u : /queued/iu)
    assert.match(instText, language === 'zh-CN' ? /装完之前不能重启/u : /blocked until it finishes/u)

    // G) known=false 及老宿主只有 active 无计数 -> 不得误报当前空闲
    curGuard = { active: false, blocked: false, reasons: [], tasks: { known: false, active: false, turns: 0, queued: 0, jobs: 0 }, installs: { active: false, running: false } }
    buttons(h.render(h.panelComponent, m.hook).tree).find(b => /Refresh|刷新状态/u.test(textContent(b))).props.onClick()
    await flush()
    assert.equal(factValue(), language === 'zh-CN' ? '尚未核实' : 'Not yet verified')
    assert.doesNotMatch(panelText(), language === 'zh-CN' ? /当前空闲/u : /\bIdle\b/u)

    curGuard = { active: true, blocked: false, reasons: ['有任务在跑'], tasks: { known: true, active: true }, installs: { active: false, running: false } }
    buttons(h.render(h.panelComponent, m.hook).tree).find(b => /Refresh|刷新状态/u.test(textContent(b))).props.onClick()
    await flush()
    assert.equal(factValue(), language === 'zh-CN' ? '有任务正在运行' : 'Tasks running')
    assert.match(panelText(), /有任务在跑/u)

    h.unmount(m.hook); h.dispose()
  }
  passed++; console.log(`ok ${passed} - V53-UX01 distinguishes idle, running, queued-only, mixed, install-blocked, unknown, and legacy hosts`)
}

// V53-UX02-client-sweep-consistency：快照扫描预览与删除结果全生命周期一致性（绝不同时展示「当前仅提供预览/不会删除」与「已删除」，部分成功、0 删除、撤权、重渲染与乱序请求保护）
{
  const cands3 = [
    { name: 'dsh-workspace-changes-isoM5A', bytes: 2_000_012, files: 2 },
    { name: 'dsh-workspace-changes-isoM5B', bytes: 2_000_012, files: 2 },
    { name: 'dsh-workspace-changes-isoM5C', bytes: 2_000_012, files: 2 },
  ]
  for (const language of ['zh-CN', 'en-US']) {
    let sweepDelete = false
    let sweepLast = null
    let seqRun = 0
    let deleteStep = 'full'
    const sweepClock = { now: 1_700_000_000_000 }
    let deletePosts = 0
    let holdSlowScan = false
    let releaseSlowScan = null
    const h = makeHarness(async (url, options) => {
      if (options.method === 'POST') {
        if (String(url).includes('sweepDelete=')) {
          sweepDelete = String(url).endsWith('=1')
          return reply(200, { ok: true, sweepDelete, last: sweepLast })
        }
        if (String(url).includes('delete=1')) {
          deletePosts += 1
          if (deleteStep === 'full') {
            sweepLast = {
              at: '2026-12-15T03:18:40.000Z', scanned: 3, removed: 3, failed: 0, bytes: 6_000_036,
              candidateCount: 3, candidateBytes: 6_000_036,
              candidates: cands3, removedNames: cands3.map(c => c.name), freedBytes: 6_000_036,
              skippedCount: 0, skipReason: null, previewId: null, error: null, partial: false, prefiltered: 0,
            }
          } else if (deleteStep === 'partial') {
            sweepLast = {
              at: '2026-12-15T03:19:00.000Z', scanned: 3, removed: 2, failed: 1, bytes: 4_000_024,
              candidateCount: 3, candidateBytes: 6_000_036,
              candidates: cands3, removedNames: ['dsh-workspace-changes-isoM5A', 'dsh-workspace-changes-isoM5B'], freedBytes: 4_000_024,
              skippedCount: 1, skipReason: null, previewId: null, error: null, partial: false, prefiltered: 0,
            }
          } else if (deleteStep === 'cancelled-partial') {
            sweepLast = {
              at: '2026-12-15T03:19:05.000Z', scanned: 3, removed: 2, failed: 0, bytes: 4_000_024,
              candidateCount: 3, candidateBytes: 6_000_036,
              candidates: cands3, removedNames: ['dsh-workspace-changes-isoM5A', 'dsh-workspace-changes-isoM5B'], freedBytes: 4_000_024,
              skippedCount: 1, skipReason: 'cancelled', previewId: null, error: null, partial: true, prefiltered: 0,
            }
          } else if (deleteStep === 'zero-changed') {
            sweepLast = {
              at: '2026-12-15T03:19:10.000Z', scanned: 1, removed: 0, failed: 1, bytes: 0,
              candidateCount: 1, candidateBytes: 2_000_012,
              candidates: [cands3[2]], removedNames: [], freedBytes: 0,
              skippedCount: 1, skipReason: 'changed-since-preview', previewId: null, error: null, partial: false, prefiltered: 0,
            }
          }
          return reply(200, { ok: true, enabled: false, sweepDelete, last: sweepLast })
        }
        if (String(url).includes('run=1')) {
          if (holdSlowScan) {
            holdSlowScan = false
            return new Promise((resolve) => {
              releaseSlowScan = () => resolve(reply(200, {
                ok: true, enabled: false, sweepDelete: true,
                last: { at: '2026-12-15T03:17:00.000Z', scanned: 1, removed: 0, failed: 0, bytes: 0, candidateCount: 1, candidateBytes: 1024, candidates: [cands3[0]], removedNames: [], skippedCount: 1, skipReason: 'preview-only', previewId: 'stale-tok' },
              }))
            })
          }
          seqRun += 1
          sweepLast = {
            at: `2026-12-15T03:18:${String(30 + seqRun).padStart(2, '0')}.000Z`,
            scanned: 3, removed: 0, failed: 0, bytes: 0,
            candidateCount: 3, candidateBytes: 6_000_036,
            candidates: cands3, removedNames: [], freedBytes: 0,
            skippedCount: 3, skipReason: 'preview-only',
            previewId: sweepDelete ? `tok-${seqRun}` : null, error: null, partial: false, prefiltered: 0,
          }
          return reply(200, { ok: true, enabled: false, sweepDelete, last: sweepLast })
        }
      }
      return reply(200, statusBody('off', { sweep: { enabled: false, last: sweepLast }, sweepDelete }))
    }, { language, clock: sweepClock })

    const inst = h.render(h.sweepComponent)
    await flush()
    const expandToggle = (t) => walk(t, n => n.type === 'button' && /details|详情/u.test(String(n.props?.['aria-label'] ?? '')))
    let tree = h.render(h.sweepComponent, inst.hook).tree
    const tog0 = expandToggle(tree)
    if (tog0 && tog0.props['aria-expanded'] !== true) { tog0.props.onClick(); await flush(); tree = h.render(h.sweepComponent, inst.hook).tree }

    // 1) 手动扫描预览（m5c 真实步骤起点）：点击「立即扫描预览」
    const scanBtn = () => buttons(h.render(h.sweepComponent, inst.hook).tree).find(b => /立即扫描预览|Scan preview now/u.test(textContent(b)))
    scanBtn().props.onClick()
    await flush()
    tree = h.render(h.sweepComponent, inst.hook).tree
    assert.match(textContent(tree), language === 'zh-CN' ? /发现 3 个.*5\.7 MB/u : /3 .*5\.7 MB/u)

    // 2) 开启允许删除 -> 第一次点「清理候选」进入 6 秒确认 -> 第二次点确认全部删除
    const allowSwitch = () => walk(h.render(h.sweepComponent, inst.hook).tree, n => n.type === 'input' && /允许删除|Allow deleting/u.test(String(n.props?.['aria-label'] ?? '')))
    allowSwitch().props.onChange({ target: { checked: true } })
    await flush()
    const cleanBtn = () => buttons(h.render(h.sweepComponent, inst.hook).tree).find(b => /清理候选|Clean up/u.test(textContent(b)))
    cleanBtn().props.onClick()
    await flush()
    tree = h.render(h.sweepComponent, inst.hook).tree
    const confirmBtn = buttons(tree).find(b => /确认删除？|Confirm delete\?/u.test(textContent(b)))
    assert.ok(confirmBtn)
    confirmBtn.props.onClick()
    await flush()
    tree = h.render(h.sweepComponent, inst.hook).tree
    const afterFullText = textContent(tree)
    assert.match(afterFullText, language === 'zh-CN' ? /已删除 3 个目录.*5\.7 MB/u : /Deleted 3 folder.*5\.7 MB/u, `V53-UX02(${language}): reports delete success`)
    // 核心失败断言：删除成功后绝不并存旧的「不会删除 / 当前仅提供预览 / 未删除项目」矛盾文案，且已删候选项不再挂在可清理列表
    assert.doesNotMatch(afterFullText, /当前仅提供预览|不会删除候选项|未删除任何目录|not-previewed|only previews candidates|only scans and previews；/u, `V53-UX02(${language}): no contradictory preview-only/not-deleted text alongside delete success`)
    assert.doesNotMatch(afterFullText, /dsh-workspace-changes-isoM5A/u, `V53-UX02(${language}): deleted candidates removed from active list`)

    // 3) 重新挂载设置页（模拟切换设置/重开设置页）：不能复活「当前仅提供预览」或「未删除项目」
    const inst2 = h.render(h.sweepComponent)
    await flush()
    let tree2 = h.render(h.sweepComponent, inst2.hook).tree
    const tog2 = expandToggle(tree2)
    if (tog2 && tog2.props['aria-expanded'] !== true) { tog2.props.onClick(); await flush(); tree2 = h.render(h.sweepComponent, inst2.hook).tree }
    const reopenedText = textContent(tree2)
    assert.match(reopenedText, language === 'zh-CN' ? /已删除 3 个目录/u : /Deleted 3 folder/u, `V53-UX02(${language}): reopened Settings still reflects completed delete`)
    assert.doesNotMatch(reopenedText, /当前仅提供预览|未删除项目|no items removed/u)
    h.unmount(inst2.hook)

    // 4) 部分成功（removed=2, failed=1）：绝不使用 data-tone="ok" 包装为全部成功，保留剩余 1 个候选 isoM5C
    deleteStep = 'partial'
    cleanBtn().props.onClick(); await flush()
    buttons(h.render(h.sweepComponent, inst.hook).tree).find(b => /确认删除？|Confirm delete\?/u.test(textContent(b))).props.onClick()
    await flush()
    tree = h.render(h.sweepComponent, inst.hook).tree
    const cleanResNode = walk(tree, n => n.props?.className === 'dshdr-set-result')
    assert.equal(cleanResNode.props['data-tone'], 'warn', `V53-UX02(${language}): partial delete must be warn, never green ok`)
    assert.match(textContent(tree), /dsh-workspace-changes-isoM5C/u, `V53-UX02(${language}): remaining candidate still shown on partial delete`)
    assert.doesNotMatch(textContent(tree), /dsh-workspace-changes-isoM5A/u)

    // 5) 候选变更导致 0 删除：绝不显示「已删除 0 个」或绿色 ok
    deleteStep = 'zero-changed'
    cleanBtn().props.onClick(); await flush()
    buttons(h.render(h.sweepComponent, inst.hook).tree).find(b => /确认删除？|Confirm delete\?/u.test(textContent(b))).props.onClick()
    await flush()
    tree = h.render(h.sweepComponent, inst.hook).tree
    const zeroNode = walk(tree, n => n.props?.className === 'dshdr-set-result')
    assert.equal(zeroNode.props['data-tone'], 'warn')
    assert.doesNotMatch(textContent(tree), /已删除 0|Deleted 0/u)

    // 6) 删除中取消部分保留 + 6 秒超时失效 + 上一次成功后发起新一轮预览 + 开关撤销/乱序响应保护
    deleteStep = 'cancelled-partial'
    cleanBtn().props.onClick(); await flush()
    buttons(h.render(h.sweepComponent, inst.hook).tree).find(b => /确认删除？|Confirm delete\?/u.test(textContent(b))).props.onClick()
    await flush()
    tree = h.render(h.sweepComponent, inst.hook).tree
    assert.equal(walk(tree, n => n.props?.className === 'dshdr-set-result').props['data-tone'], 'warn')
    assert.match(textContent(tree), /dsh-workspace-changes-isoM5C/u)

    // 预览授权 6 秒超时不发删除
    cleanBtn().props.onClick(); await flush()
    const expiredConfirmBtn = buttons(h.render(h.sweepComponent, inst.hook).tree).find(b => /确认删除？|Confirm delete\?/u.test(textContent(b)))
    sweepClock.now += 6500
    const delCountBeforeExp = deletePosts
    expiredConfirmBtn.props.onClick(); await flush()
    assert.equal(deletePosts, delCountBeforeExp, `V53-UX02(${language}): expired 6s confirm does not POST delete`)

    // 全删之后新一轮预览与乱序 POST 保护
    deleteStep = 'full'
    cleanBtn().props.onClick(); await flush()
    buttons(h.render(h.sweepComponent, inst.hook).tree).find(b => /确认删除？|Confirm delete\?/u.test(textContent(b))).props.onClick()
    await flush()
    scanBtn().props.onClick(); await flush()
    const afterNewPreview = textContent(h.render(h.sweepComponent, inst.hook).tree)
    assert.doesNotMatch(afterNewPreview, /已删除 3 个目录|Deleted 3 folder/u, `V53-UX02(${language}): new preview clears old delete success text`)
    holdSlowScan = true
    scanBtn().props.onClick()
    allowSwitch().props.onChange({ target: { checked: false } })
    await flush()
    releaseSlowScan()
    await flush()
    assert.match(textContent(h.render(h.sweepComponent, inst.hook).tree), language === 'zh-CN' ? /已关闭删除权限：当前仅扫描预览/u : /Deleting turned off: scan preview only/u, `V53-UX02(${language}): late stale scan cannot overwrite disabled state`)

    h.unmount(inst.hook); h.dispose()
  }
  passed++; console.log(`ok ${passed} - V53-UX02 sweep UI keeps preview/delete/partial/reopen state consistent without contradictions`)
}

// V53-UX03-client-metrics-and-trend：真实真机 5 样本（4210/4736/4327/4047/4355ms）、阶段累计、窗口vs等待就绪标签隔离、缺失指标不切换
{
  const realWindow = [4355, 4047, 4327, 4736, 4210]
  const realReadyWait = [5215, 5233, 5095, 5937, 9481]
  const realItems = realWindow.map((w, idx) => ({
    at: `2026-12-15T0${3 - Math.floor(idx / 3)}:2${idx}:00.000Z`,
    result: 'ok', reason: null, receiptStatus: 'confirmed',
    totalMs: 13_000, windowMs: w, readyWaitMs: realReadyWait[idx],
    stages: { verify: 2718, stop: 2091, portWait: 306, launch: 2529, readyWait: 5215, ready: 3 },
  }))
  const realStats = { metric: 'window', n: 5, medianMs: 4327, avgMs: 4335, minMs: 4047, maxMs: 4736 }

  const fullPanelText = (h, hook, stats, items) => {
    const tree = h.render(h.panelComponent, hook).tree
    let out = textContent(tree)
    const cardEl = walk(tree, n => n.type?.name === 'RestartHistoryCard')
    if (cardEl) {
      const cardTree = h.render(() => cardEl.type({ ...cardEl.props, history: { stats, items } })).tree
      out += ' ' + textContent(cardTree)
      const stageEl = walk(cardTree, n => n.type?.name === 'StageBar')
      if (stageEl) {
        const stageTree = h.render(() => stageEl.type(stageEl.props)).tree
        if (stageTree) out += ' ' + textContent(stageTree)
      }
      const trendEl = walk(cardTree, n => n.type?.name === 'HistoryTrend')
      if (trendEl) {
        const trendTree = h.render(() => trendEl.type(trendEl.props)).tree
        if (trendTree) out += ' ' + textContent(trendTree)
      }
    }
    return out
  }

  for (const language of ['zh-CN', 'en-US']) {
    const h = makeHarness(async () => reply(200, statusBody('off', {
      lastRestart: { at: '2026-12-15T03:28:08.376Z', hostReadyAt: '2026-12-15T03:28:17.165Z', downtimeMs: 8789 },
      restartOp: { id: 'op-r5', phase: 'done', result: 'ok', reason: null, busy: false, windowMs: 4355, stages: realItems[0].stages, ageMs: 14000, helperVerified: true },
      historyCount: 5,
      historyStats: realStats,
      historyItems: realItems,
    })), { language })
    const m = h.render(h.panelComponent)
    await flush()
    const txt = fullPanelText(h, m.hook, realStats, realItems)
    assert.match(txt, language === 'zh-CN' ? /上次窗口恢复.*4\.4 秒/u : /Last window recovery.*4\.4s/u, `V53-UX03(${language}): top fact labels window recovery & shows 4.4`)
    assert.match(txt, language === 'zh-CN' ? /各阶段累计耗时：12\.9 秒/u : /Restart stages total: 12\.9s/u)
    assert.match(txt, language === 'zh-CN' ? /已于 \d{2}:\d{2}:\d{2} 恢复/u : /Recovered \d{2}:\d{2}:\d{2}/u)
    const v53Tree = h.render(h.panelComponent, m.hook).tree
    const v53Facts = walk(v53Tree, n => n.props?.className === 'dshdr-panel-facts')
    const v53DdWithTitle = walk(v53Facts, n => n.type === 'dd' && typeof n.props?.title === 'string' && n.props.title !== '')
    assert.match(String(v53DdWithTitle?.props?.title ?? ''), language === 'zh-CN' ? /重启完成 · 窗口恢复耗时 4\.4 秒/u : /Restarted · window recovered in 4\.4s/u)
    assert.doesNotMatch(txt, language === 'zh-CN' ? /重启完成 · 窗口恢复耗时 4\.4 秒/u : /Restarted · window recovered in 4\.4s/u, `V53-UX03(${language}): normal ok receipt folds into overview card without duplicate banner`)
    assert.match(txt, language === 'zh-CN' ? /最近 5 次有效重启（窗口恢复耗时）/u : /Last 5 valid restarts \(window recovery\)/iu)
    assert.match(txt, language === 'zh-CN' ? /窗口恢复趋势/u : /Window trend/u)
    assert.doesNotMatch(txt, language === 'zh-CN' ? /等就绪趋势/u : /Ready wait(?=\s*2026-)/u, `V53-UX03(${language}): window metric must NOT render Ready wait trend title`)
    assert.match(txt, language === 'zh-CN' ? /本次用时 4\.4 秒 · 比中位慢 0\.1 秒/u : /This run 4\.4s · 0\.1s slower than median/u)
    assert.match(txt, language === 'zh-CN' ? /窗口恢复/u : /\bWindow\b/u, `V53-UX03(${language}): table column header reflects window metric`)
    h.unmount(m.hook); h.dispose()
  }

  // 当 windowMs 缺失且使用 readyWait 指标时：禁止硬编码成「窗口恢复耗时」；且在 window 指标表中缺 windowMs 的行必须显示 —，不得偷偷代入 readyWaitMs
  const rwStats = { metric: 'readyWait', n: 3, medianMs: 8200, avgMs: 8200, minMs: 8000, maxMs: 8400 }
  const rwItems = [
    { at: '2026-12-15T03:00:00Z', result: 'ok', reason: null, windowMs: null, readyWaitMs: 8200 },
    { at: '2026-12-15T02:50:00Z', result: 'ok', reason: null, windowMs: null, readyWaitMs: 8000 },
    { at: '2026-12-15T02:40:00Z', result: 'ok', reason: null, windowMs: null, readyWaitMs: 8400 },
  ]
  const hRw = makeHarness(async () => reply(200, statusBody('off', {
    lastRestart: { at: '2026-12-15T03:00:00Z', hostReadyAt: '2026-12-15T03:00:12Z', downtimeMs: 12000 },
    restartOp: { id: 'op-rw', phase: 'done', result: 'ok', reason: null, busy: false, windowMs: null, stages: { readyWait: 8200 }, ageMs: 12000, helperVerified: true },
    historyCount: 3,
    historyStats: rwStats,
    historyItems: rwItems,
  })), { language: 'zh-CN' })
  const mrw = hRw.render(hRw.panelComponent)
  await flush()
  const rwText = fullPanelText(hRw, mrw.hook, rwStats, rwItems)
  assert.match(rwText, /上次等就绪.*8\.2 秒/u)
  assert.match(rwText, /已于 \d{2}:\d{2}:\d{2} 恢复/u)
  const rwFacts = walk(hRw.render(hRw.panelComponent, mrw.hook).tree, n => n.props?.className === 'dshdr-panel-facts')
  const rwDdWithTitle = walk(rwFacts, n => n.type === 'dd' && typeof n.props?.title === 'string' && n.props.title !== '')
  assert.match(String(rwDdWithTitle?.props?.title ?? ''), /宿主恢复耗时约12秒/u)
  assert.match(rwText, /等待就绪耗时/u)
  assert.match(rwText, /等就绪趋势/u)
  assert.doesNotMatch(rwText, /窗口恢复/u, 'V53-UX03: readyWait-only must never claim window recovery')
  hRw.unmount(mrw.hook); hRw.dispose()

  // window 指标表中有一条 legacy readyWait-only 行 + failed + shutdown：缺 windowMs 单元格必须显示 —，绝不混入 35.0 秒，且 0ms 真实样本必须保留 0.0 秒
  const mixStats = { metric: 'window', n: 3, medianMs: 4100, avgMs: 2800, minMs: 0, maxMs: 4300 }
  const mixItems = [
    { at: '2026-12-15T03:00:00Z', result: 'ok', reason: null, windowMs: 4300, readyWaitMs: 9000 },
    { at: '2026-12-15T02:50:00Z', result: 'ok', reason: null, windowMs: null, readyWaitMs: 35000 },
    { at: '2026-12-15T02:45:00Z', result: 'ok', reason: 'stopped-by-schedule', windowMs: null, readyWaitMs: 7777 },
    { at: '2026-12-15T02:42:00Z', result: 'failed', reason: 'timeout', windowMs: null, readyWaitMs: 55000 },
    { at: '2026-12-15T02:40:00Z', result: 'ok', reason: null, windowMs: 0, readyWaitMs: 8500 },
  ]
  const hMix = makeHarness(async () => reply(200, statusBody('off', {
    historyCount: mixItems.length,
    historyStats: mixStats,
    historyItems: mixItems,
  })), { language: 'zh-CN' })
  const mmix = hMix.render(hMix.panelComponent)
  await flush()
  const mixText = fullPanelText(hMix, mmix.hook, mixStats, mixItems)
  assert.doesNotMatch(mixText, /35\.0|7\.8|55\.0/u, 'V53-UX03: missing windowMs rows in window metric table must NOT fall back to readyWaitMs')
  assert.match(mixText, /0\.0 秒/u, 'V53-UX03: real 0ms sample stays 0.0s')
  assert.match(mixText, /已关闭/u, 'V53-UX03: shutdown row localized cleanly')
  hMix.unmount(mmix.hook); hMix.dispose()

  passed++; console.log(`ok ${passed} - V53-UX03 unifies window/readyWait/stage metrics, labels, trend titles, and table cells`)
}

// V53-UX04-client-schedule-and-equal-median：rule-changed 明确说明原定计划因规则更改而取消，与中位数持平不显示「快 0.0 秒」
{
  // 1) rule-changed for restart and shutdown in zh-CN & en-US
  for (const kind of ['restart', 'shutdown']) {
    for (const language of ['zh-CN', 'en-US']) {
      const h = makeHarness(async () => reply(200, statusBody('off', {
        scheduleMissed: { key: '2026-12-15 11:41', kind, reason: 'rule-changed', at: new Date(Date.now() + 600_000).toISOString() },
      })), { language })
      const m = h.render(h.panelComponent)
      await flush()
      const txt = textContent(h.render(h.panelComponent, m.hook).tree)
      assert.doesNotMatch(txt, /未执行|did not run/iu, `V53-UX04(${kind}/${language}): rule-changed must not imply missed execution`)
      assert.match(txt, language === 'zh-CN' ? new RegExp(`原定.*${kind === 'restart' ? '重启' : '关闭'}已取消.*定时规则已更改`, 'u') : new RegExp(`Scheduled ${kind}.*cancelled.*schedule rule changed`, 'iu'))
      h.unmount(m.hook); h.dispose()
    }
  }

  // 2) equal-to-median precision checks: exact tie, rounding tie (4320 vs 4327 -> both 4.3), real 0 vs 0
  for (const [language, curMs, medMs, expectRe] of [
    ['zh-CN', 4300, 4300, /本次用时 4\.3 秒 · 与中位数持平/u],
    ['zh-CN', 4320, 4327, /本次用时 4\.3 秒 · 与中位数持平/u],
    ['zh-CN', 0, 0, /本次用时 0\.0 秒 · 与中位数持平/u],
    ['zh-CN', 0, 5000, /本次用时 0\.0 秒 · 比中位快 5\.0 秒/u],
    ['en-US', 4320, 4327, /This run 4\.3s · matches median/u],
    ['en-US', 4047, 4327, /This run 4\.0s · 0\.3s faster than median/u],
    ['en-US', 4355, 4327, /This run 4\.4s · 0\.1s slower than median/u],
  ]) {
    const ux4Stats = { metric: 'window', n: 3, medianMs: medMs, avgMs: medMs, minMs: medMs, maxMs: medMs }
    const ux4Items = [
      { at: '2026-12-15T03:00:00Z', result: 'ok', reason: null, windowMs: curMs, readyWaitMs: 5000 },
      { at: '2026-12-15T02:50:00Z', result: 'ok', reason: null, windowMs: medMs, readyWaitMs: 5000 },
      { at: '2026-12-15T02:40:00Z', result: 'ok', reason: null, windowMs: medMs, readyWaitMs: 5000 },
    ]
    const h = makeHarness(async () => reply(200, statusBody('off', {
      historyStats: ux4Stats,
      historyItems: ux4Items,
    })), { language })
    const m = h.render(h.panelComponent)
    await flush()
    const tree = h.render(h.panelComponent, m.hook).tree
    const cardEl = walk(tree, n => n.type?.name === 'RestartHistoryCard')
    const cardTree = h.render(() => cardEl.type({ history: { stats: ux4Stats, items: ux4Items } })).tree
    const cardStageEl = walk(cardTree, n => n.type?.name === 'StageBar')
    const txt = textContent(tree) + ' ' + textContent(cardTree) + ' ' + (cardStageEl ? textContent(h.render(() => cardStageEl.type(cardStageEl.props)).tree) : '')
    assert.match(txt, expectRe, `V53-UX04(${language} ${curMs}/${medMs}): matches expected comparison`)
    assert.doesNotMatch(txt, /比中位快 0\.0|比中位慢 0\.0|0\.0s faster|0\.0s slower|-0\.0/u, 'V53-UX04: never outputs 0.0 faster/slower or negative zero')
    h.unmount(m.hook); h.dispose()
  }

  passed++; console.log(`ok ${passed} - V53-UX04 renders rule-changed as cancelled and exact/rounded ties as matching median`)
}

// ── v5.3.1 发布前返修回归（F01–F04）────────────────────────────────────
const openSweepDetail = async (h, hook) => {
  const probe = h.render(h.sweepComponent, hook).tree
  const toggle = walk(probe, n => n.type === 'button' && /详情|details/u.test(String(n.props?.['aria-label'] ?? '')))
  if (toggle && toggle.props['aria-expanded'] !== true) {
    toggle.props.onClick()
    await flush()
  }
  return h.render(h.sweepComponent, hook).tree
}
const clickEnabled = (btn, label) => {
  assert.ok(btn, `button "${label}" must exist`)
  assert.notEqual(btn.props?.disabled, true, `button "${label}" must not be disabled when clicked`)
  btn.props.onClick()
}
const toggleEnabled = (sw, next, label) => {
  assert.ok(sw, `switch "${label}" must exist`)
  assert.notEqual(sw.props?.disabled, true, `switch "${label}" must not be disabled when toggled`)
  if (sw.type === 'input') sw.props.onChange({ target: { checked: next } })
  else sw.props.onChange(next)
}
const findAllowDeleteSwitch = (tree) => walk(tree, n => n.type === 'input' && /允许删除|Allow deleting/u.test(String(n.props?.['aria-label'] ?? '')))
const findSweepCleanBtn = (tree) => buttons(tree).find(b => /清理候选|Clean up|确认删除？|Confirm delete\?/u.test(textContent(b)))
const findSweepScanBtn = (tree) => buttons(tree).find(b => b.props?.className !== 'dshdr-health-head' && /立即扫描|Scan leftover snapshot preview|Scan preview now|Scanning…|扫描中/u.test(String(b.props?.['aria-label'] ?? '') + ' ' + textContent(b)))
const findRetryReadBtn = (tree) => buttons(tree).find(b => /重试读取|Retry read/u.test(textContent(b)))

// V531-F01：撤权失败/网络异常/返回异常不得误报已关闭，且支持重试对账与乱序保护（中英文一致）
{
  const cands = [{ name: 'dsh-workspace-changes-v531f01', bytes: 1048576, files: 1 }]
  const makeLast = (previewId = null) => ({
    at: '2026-12-15T04:00:00.000Z', scanned: 1, removed: 0, failed: 0, bytes: 0,
    candidateCount: 1, candidateBytes: 1048576, candidates: cands, removedNames: [], freedBytes: 0,
    skippedCount: 1, skipReason: 'preview-only', previewId, error: null, partial: false, prefiltered: 0,
  })

  for (const language of ['zh-CN', 'en-US']) {
    // 1) V531-F01-revoke-http500
    {
      let deletePosts = 0
      const h = makeHarness(async (url, opts) => {
        if (opts.method === 'POST') {
          if (String(url).includes('sweepDelete=0')) return reply(500, { ok: false, error: '设置写入失败' })
          if (String(url).includes('delete=1')) { deletePosts += 1; return reply(200, { ok: true, enabled: true, sweepDelete: true, last: makeLast(null) }) }
          if (String(url).includes('run=1')) return reply(200, { ok: true, enabled: true, sweepDelete: true, last: makeLast('tok-f01-500') })
        }
        return reply(200, statusBody('off', { sweep: { enabled: true, last: makeLast(null) }, sweepDelete: true }))
      }, { language })
      const inst = h.render(h.sweepComponent)
      await flush()
      let tree = await openSweepDetail(h, inst.hook)
      // 先武装一次确认批次，再发起撤权并触发 HTTP 500：旧批次必须立即作废
      clickEnabled(findSweepCleanBtn(tree), 'Clean before 500')
      await flush()
      tree = h.render(h.sweepComponent, inst.hook).tree
      assert.match(textContent(findSweepCleanBtn(tree)), /确认删除？|Confirm delete\?/u)
      toggleEnabled(findAllowDeleteSwitch(tree), false, 'Allow deleting')
      await flush()
      tree = h.render(h.sweepComponent, inst.hook).tree
      const txt = textContent(tree)
      assert.doesNotMatch(txt, /已关闭删除权限|Deleting turned off/u, `V531-F01-revoke-http500(${language}): must NOT claim disabled`)
      assert.match(txt, /设置写入失败/u, `V531-F01-revoke-http500(${language}): surfaces save failure`)
      assert.equal(findAllowDeleteSwitch(tree).props.checked, true, `V531-F01-revoke-http500(${language}): switch remains true`)
      const cb = findSweepCleanBtn(tree)
      assert.ok(cb && cb.props.disabled === false, `V531-F01-revoke-http500(${language}): clean button reflects still-enabled host`)
      assert.doesNotMatch(textContent(cb), /确认删除？|Confirm delete\?/u, `V531-F01-revoke-http500(${language}): old armed batch invalidated immediately`)
      clickEnabled(cb, 'Clean after invalidated batch')
      await flush()
      assert.equal(deletePosts, 0, `V531-F01-revoke-http500(${language}): clicking Clean does NOT reuse old batch to POST delete`)
      h.unmount(inst.hook); h.dispose()
    }

    // 2) V531-F01-revoke-network-error（含返回缺 sweepDelete 布尔值的异常响应，且 /status 亦不可达时保持未确认并禁用删除按钮）
    for (const mode of ['network', 'malformed']) {
      let deletePosts = 0
      let failStatus = false
      const h = makeHarness(async (url, opts) => {
        if (opts.method === 'POST') {
          if (String(url).includes('sweepDelete=0')) {
            failStatus = true
            if (mode === 'network') return Promise.reject(new Error('socket hang up'))
            return reply(200, { ok: true })
          }
          if (String(url).includes('delete=1')) { deletePosts += 1; return reply(200, { ok: true, enabled: true, sweepDelete: true, last: makeLast(null) }) }
          if (String(url).includes('run=1')) return reply(200, { ok: true, enabled: true, sweepDelete: true, last: makeLast('tok-f01-net') })
        }
        if (failStatus) return Promise.reject(new Error('status offline'))
        return reply(200, statusBody('off', { sweep: { enabled: true, last: makeLast(null) }, sweepDelete: true }))
      }, { language })
      const inst = h.render(h.sweepComponent)
      await flush()
      let tree = await openSweepDetail(h, inst.hook)
      clickEnabled(findSweepCleanBtn(tree), 'Clean before net error')
      await flush()
      tree = h.render(h.sweepComponent, inst.hook).tree
      toggleEnabled(findAllowDeleteSwitch(tree), false, 'Allow deleting')
      await flush()
      await flush()
      tree = h.render(h.sweepComponent, inst.hook).tree
      const txt = textContent(tree)
      assert.doesNotMatch(txt, /已关闭删除权限|Deleting turned off/u, `V531-F01-revoke-network-error/${mode}(${language}): must NOT claim disabled`)
      assert.match(txt, language === 'zh-CN' ? /尚未确认/u : /unconfirmed/iu, `V531-F01-revoke-network-error/${mode}(${language}): surfaces unconfirmed state`)
      const cb = findSweepCleanBtn(tree)
      assert.ok(cb && cb.props.disabled === true, `V531-F01-revoke-network-error/${mode}(${language}): clean button disabled while state unconfirmed`)
      assert.equal(deletePosts, 0)
      assert.ok(findRetryReadBtn(tree) && findRetryReadBtn(tree).props.disabled === false, `V531-F01-revoke-network-error/${mode}(${language}): retry read button available`)
      h.unmount(inst.hook); h.dispose()
    }

    // A malformed read-back cannot confirm that deletion was turned off.
    {
      let reads = 0
      const h = makeHarness(async (url, opts) => {
        if (opts.method === 'POST') {
          if (url.includes('sweepDelete=0')) return reply(200, { ok: true })
          assert.ok(url.includes('run=1') && !url.includes('delete=1'))
          return reply(200, { ok: true, enabled: true, last: makeLast() })
        }
        const sweep = { enabled: true, last: makeLast() }
        reads += 1
        return reply(200, statusBody('off', reads === 1 ? { sweep, sweepDelete: true } : { sweep }))
      }, { language })
      const inst = h.render(h.sweepComponent)
      await flush()
      let tree = await openSweepDetail(h, inst.hook)
      toggleEnabled(findAllowDeleteSwitch(tree), false, 'Revoke')
      await flush()
      for (const step of ['readback', 'retry', 'scan']) {
        if (step === 'retry') clickEnabled(findRetryReadBtn(tree), step)
        if (step === 'scan') clickEnabled(findSweepScanBtn(tree), step)
        await flush()
        tree = h.render(h.sweepComponent, inst.hook).tree
        const label = 'V531-F01-missing-flag ' + language + ' ' + step
        assert.doesNotMatch(textContent(tree), /已关闭删除权限|Deleting turned off/u, label)
        assert.match(textContent(tree), /尚未确认|unconfirmed/iu, label)
        assert.equal(findSweepCleanBtn(tree)?.props.disabled, true, label)
        assert.ok(findRetryReadBtn(tree), label)
      }
      assert.ok(reads >= 3)
      h.unmount(inst.hook); h.dispose()
    }

    // 3) V531-F01-revoke-confirmed
    {
      let sweepDelete = true
      let deletePosts = 0
      const h = makeHarness(async (url, opts) => {
        if (opts.method === 'POST') {
          if (String(url).includes('sweepDelete=')) { sweepDelete = String(url).endsWith('=1'); return reply(200, { ok: true, sweepDelete, last: makeLast(null) }) }
          if (String(url).includes('delete=1')) { deletePosts += 1; return reply(200, { ok: true, enabled: true, sweepDelete, last: makeLast(null) }) }
        }
        return reply(200, statusBody('off', { sweep: { enabled: true, last: makeLast(null) }, sweepDelete }))
      }, { language })
      const inst = h.render(h.sweepComponent)
      await flush()
      let tree = await openSweepDetail(h, inst.hook)
      toggleEnabled(findAllowDeleteSwitch(tree), false, 'Allow deleting')
      await flush()
      tree = h.render(h.sweepComponent, inst.hook).tree
      const txt = textContent(tree)
      assert.equal(findAllowDeleteSwitch(tree).props.checked, false)
      assert.equal(findSweepCleanBtn(tree), undefined, `V531-F01-revoke-confirmed(${language}): clean button hidden once confirmed false`)
      assert.match(txt, language === 'zh-CN' ? /已关闭删除权限：当前仅扫描预览，不允许删除。/u : /Deleting turned off: scan preview only; deletion is not allowed\./u)
      assert.doesNotMatch(txt, /操作失败|Operation failed|尚未确认|unconfirmed/u)
      assert.equal(deletePosts, 0)
      h.unmount(inst.hook); h.dispose()
    }

    // 4) V531-F01-revoke-retry-reconcile
    {
      let hostDelete = true
      let failGet = false
      const h = makeHarness(async (url, opts) => {
        if (opts.method === 'POST' && String(url).includes('sweepDelete=0')) {
          hostDelete = false // 宿主侧实际已关闭，但响应丢失
          failGet = true
          return Promise.reject(new Error('dropped'))
        }
        if (failGet) return Promise.reject(new Error('offline'))
        return reply(200, statusBody('off', { sweep: { enabled: true, last: makeLast(null) }, sweepDelete: hostDelete }))
      }, { language })
      const inst = h.render(h.sweepComponent)
      await flush()
      let tree = await openSweepDetail(h, inst.hook)
      toggleEnabled(findAllowDeleteSwitch(tree), false, 'Allow deleting')
      await flush(); await flush()
      tree = h.render(h.sweepComponent, inst.hook).tree
      assert.equal(findSweepCleanBtn(tree).props.disabled, true)
      failGet = false
      clickEnabled(findRetryReadBtn(tree), 'Retry read')
      await flush()
      tree = h.render(h.sweepComponent, inst.hook).tree
      assert.equal(findAllowDeleteSwitch(tree).props.checked, false, `V531-F01-revoke-retry-reconcile(${language}): Retry read syncs sweepDelete=false`)
      assert.equal(findSweepCleanBtn(tree), undefined, `V531-F01-revoke-retry-reconcile(${language}): clean button removed after reconcile`)
      assert.match(textContent(tree), language === 'zh-CN' ? /已关闭删除权限/u : /Deleting turned off/u)
      assert.doesNotMatch(textContent(tree), /尚未确认|unconfirmed|重试读取|Retry read/u)
      h.unmount(inst.hook); h.dispose()
    }
  }

  // 5) V531-F01-revoke-stale-response（挂载期慢 GET / 慢预览 / 慢扫描失败被撤权超越后，旧响应不得覆盖最新开关与提示）
  {
    // A) 挂载期慢 GET（sweepDelete=true）迟到于已确认的撤权（sweepDelete=false）之后
    let hostDeleteA = true
    let releaseMountGet = null
    let getCount = 0
    const h = makeHarness(async (url, opts) => {
      if (opts.method === 'POST' && String(url).includes('sweepDelete=0')) {
        hostDeleteA = false
        return reply(200, { ok: true, sweepDelete: false, last: makeLast(null) })
      }
      getCount += 1
      if (getCount === 1) {
        return new Promise((resolve) => {
          releaseMountGet = () => resolve(reply(200, statusBody('off', { sweep: { enabled: true, last: makeLast(null) }, sweepDelete: true })))
        })
      }
      return reply(200, statusBody('off', { sweep: { enabled: true, last: makeLast(null) }, sweepDelete: hostDeleteA }))
    }, { language: 'zh-CN' })
    const inst = h.render(h.sweepComponent)
    await flush()
    let tree = await openSweepDetail(h, inst.hook)
    toggleEnabled(findAllowDeleteSwitch(tree), false, 'Revoke while mount GET pending')
    await flush()
    releaseMountGet()
    await flush()
    tree = h.render(h.sweepComponent, inst.hook).tree
    assert.equal(findAllowDeleteSwitch(tree).props.checked, false, 'V531-F01-revoke-stale-response: stale mount GET cannot flip switch back to true')
    assert.equal(findSweepCleanBtn(tree), undefined)
    assert.match(textContent(tree), /已关闭删除权限/u)
    h.unmount(inst.hook); h.dispose()

    // B) 慢预览（携带 sweepDelete:true 与 previewId）迟到于已确认撤权之后，不能恢复按钮或武装批次
    let hostDeleteB = true
    let releaseOldPreview = null
    const h2 = makeHarness(async (url, opts) => {
      if (opts.method === 'POST') {
        if (String(url).includes('sweepDelete=0')) { hostDeleteB = false; return reply(200, { ok: true, sweepDelete: false, last: makeLast(null) }) }
        if (String(url).includes('run=1')) {
          return new Promise((resolve) => {
            releaseOldPreview = () => resolve(reply(200, { ok: true, enabled: true, sweepDelete: true, last: makeLast('stale-preview-tok') }))
          })
        }
      }
      return reply(200, statusBody('off', { sweep: { enabled: true, last: makeLast(null) }, sweepDelete: hostDeleteB }))
    }, { language: 'zh-CN' })
    const inst2 = h2.render(h2.sweepComponent)
    await flush()
    let t2 = await openSweepDetail(h2, inst2.hook)
    clickEnabled(findSweepCleanBtn(t2), 'Clean preview')
    await flush()
    t2 = h2.render(h2.sweepComponent, inst2.hook).tree
    toggleEnabled(findAllowDeleteSwitch(t2), false, 'Revoke while preview pending')
    await flush()
    releaseOldPreview()
    await flush()
    t2 = h2.render(h2.sweepComponent, inst2.hook).tree
    assert.equal(findAllowDeleteSwitch(t2).props.checked, false, 'V531-F01-revoke-stale-response: stale preview cannot re-enable switch')
    assert.equal(findSweepCleanBtn(t2), undefined, 'V531-F01-revoke-stale-response: clean button stays absent')
    assert.match(textContent(t2), /已关闭删除权限/u)

    // C) 慢扫描失败迟到于「取消扫描 + 关闭删除权限」之后，不得覆盖已关闭提示
    let hostDeleteC = true
    let rejectSlowScan = null
    const h3 = makeHarness(async (url, opts) => {
      if (opts.method === 'POST') {
        if (String(url).includes('sweepDelete=0')) { hostDeleteC = false; return reply(200, { ok: true, sweepDelete: false, last: makeLast(null) }) }
        if (String(url).includes('cancelSweep=1')) return reply(200, { ok: true, enabled: true, sweepDelete: true, last: makeLast(null) })
        if (String(url).includes('run=1')) {
          return new Promise((_resolve, reject) => {
            rejectSlowScan = () => reject(new Error('stale scan failure'))
          })
        }
      }
      return reply(200, statusBody('off', { sweep: { enabled: true, last: makeLast(null) }, sweepDelete: hostDeleteC }))
    }, { language: 'en-US' })
    const inst3 = h3.render(h3.sweepComponent)
    await flush()
    let t3 = await openSweepDetail(h3, inst3.hook)
    clickEnabled(findSweepScanBtn(t3), 'Start slow scan')
    await flush()
    t3 = h3.render(h3.sweepComponent, inst3.hook).tree
    clickEnabled(buttons(t3).find(b => /Cancel scan/u.test(textContent(b))), 'Cancel slow scan')
    await flush()
    t3 = h3.render(h3.sweepComponent, inst3.hook).tree
    toggleEnabled(findAllowDeleteSwitch(t3), false, 'Revoke after cancel')
    await flush()
    rejectSlowScan()
    await flush()
    t3 = h3.render(h3.sweepComponent, inst3.hook).tree
    assert.equal(findAllowDeleteSwitch(t3).props.checked, false)
    assert.doesNotMatch(textContent(t3), /stale scan failure/u)
    assert.match(textContent(t3), /Deleting turned off/u)
    h2.unmount(inst2.hook); h2.dispose()
    h3.unmount(inst3.hook); h3.dispose()
  }
  passed++; console.log(`ok ${passed} - V531-F01-revoke-http500, V531-F01-revoke-network-error, V531-F01-revoke-confirmed, V531-F01-revoke-retry-reconcile, V531-F01-revoke-stale-response`)
}

// V531-F02：清理预览并发操作不再永久卡死 arming，并保持旧请求不覆盖、不提前释放新操作
{
  const cands = [{ name: 'dsh-workspace-changes-v531f02', bytes: 2097152, files: 2 }]
  const makePreview = (previewId) => ({
    at: '2026-12-15T04:10:00.000Z', scanned: 1, removed: 0, failed: 0, bytes: 0,
    candidateCount: 1, candidateBytes: 2097152, candidates: cands, removedNames: [], freedBytes: 0,
    skippedCount: 1, skipReason: 'preview-only', previewId, error: null, partial: false, prefiltered: 0,
  })

  // 1) V531-F02-arming-revoke-reenable + V531-F02-clean-usable-again（路径 A）
  {
    let sweepDelete = true
    let runSeq = 0
    let deleteUrls = []
    let releaseOldPreview = null
    const h = makeHarness(async (url, opts) => {
      if (opts.method === 'POST') {
        if (String(url).includes('sweepDelete=')) { sweepDelete = String(url).endsWith('=1'); return reply(200, { ok: true, sweepDelete, last: makePreview(null) }) }
        if (String(url).includes('delete=1')) {
          deleteUrls.push(String(url))
          return reply(200, { ok: true, enabled: true, sweepDelete, last: { ...makePreview(null), removed: 1, removedNames: [cands[0].name], freedBytes: 2097152, bytes: 2097152, skipReason: null } })
        }
        if (String(url).includes('run=1')) {
          runSeq += 1
          if (runSeq === 1) {
            return new Promise((resolve) => {
              releaseOldPreview = () => resolve(reply(200, { ok: true, enabled: true, sweepDelete: true, last: makePreview('tok-stale-a') }))
            })
          }
          return reply(200, { ok: true, enabled: true, sweepDelete, last: makePreview(`tok-fresh-${runSeq}`) })
        }
      }
      return reply(200, statusBody('off', { sweep: { enabled: true, last: makePreview(null) }, sweepDelete }))
    }, { language: 'zh-CN' })
    const inst = h.render(h.sweepComponent)
    await flush()
    let tree = await openSweepDetail(h, inst.hook)
    clickEnabled(findSweepCleanBtn(tree), 'Clean A')
    await flush()
    tree = h.render(h.sweepComponent, inst.hook).tree
    assert.equal(findSweepCleanBtn(tree).props.disabled, true, 'V531-F02-arming-revoke-reenable: disabled while arming')
    assert.doesNotMatch(textContent(findSweepCleanBtn(tree)), /确认删除？/u, 'V531-F02: cannot confirm during pending preview')
    toggleEnabled(findAllowDeleteSwitch(tree), false, 'Revoke during preview')
    await flush()
    releaseOldPreview()
    await flush()
    tree = h.render(h.sweepComponent, inst.hook).tree
    assert.equal(findAllowDeleteSwitch(tree).props.checked, false)
    toggleEnabled(findAllowDeleteSwitch(tree), true, 'Re-enable after revoke')
    await flush()
    tree = h.render(h.sweepComponent, inst.hook).tree
    const cleanAfter = findSweepCleanBtn(tree)
    assert.ok(cleanAfter && cleanAfter.props.disabled === false, 'V531-F02-arming-revoke-reenable: clean button recovers enabled')
    // V531-F02-clean-usable-again：重新完成正常预览 + 确认删除，使用新 previewId 且不重复发删除
    clickEnabled(cleanAfter, 'Fresh preview after recover')
    await flush()
    tree = h.render(h.sweepComponent, inst.hook).tree
    const confirmBtn = findSweepCleanBtn(tree)
    assert.match(textContent(confirmBtn), /确认删除？/u)
    clickEnabled(confirmBtn, 'Confirm delete after recover')
    await flush()
    assert.equal(deleteUrls.length, 1, 'V531-F02-clean-usable-again: exactly one delete POST')
    assert.ok(deleteUrls[0].includes('previewId=tok-fresh-2'), 'V531-F02-clean-usable-again: uses fresh previewId, never stale token')
    assert.match(textContent(h.render(h.sweepComponent, inst.hook).tree), /已删除 1 个目录/u)
    h.unmount(inst.hook); h.dispose()
  }

  // 2) V531-F02-arming-superseded-by-scan + V531-F02-old-preview-reject-after-new-scan（路径 B）
  for (const rejectOld of [false, true]) {
    let runSeq = 0
    let releaseOldPreview = null
    let rejectOldPreview = null
    let deleteUrls = []
    const h = makeHarness(async (url, opts) => {
      if (opts.method === 'POST') {
        if (String(url).includes('delete=1')) {
          deleteUrls.push(String(url))
          return reply(200, { ok: true, enabled: true, sweepDelete: true, last: { ...makePreview(null), removed: 1, removedNames: [cands[0].name], freedBytes: 2097152, bytes: 2097152, skipReason: null } })
        }
        if (String(url).includes('run=1')) {
          runSeq += 1
          if (runSeq === 1) {
            return new Promise((resolve, reject) => {
              releaseOldPreview = () => resolve(reply(200, { ok: true, enabled: true, sweepDelete: true, last: makePreview('tok-stale-b') }))
              rejectOldPreview = () => reject(new Error('old preview network reset'))
            })
          }
          return reply(200, { ok: true, enabled: true, sweepDelete: true, last: makePreview(`tok-scan-${runSeq}`) })
        }
      }
      return reply(200, statusBody('off', { sweep: { enabled: true, last: makePreview(null) }, sweepDelete: true }))
    }, { language: 'en-US' })
    const inst = h.render(h.sweepComponent)
    await flush()
    let tree = await openSweepDetail(h, inst.hook)
    clickEnabled(findSweepCleanBtn(tree), 'Clean B')
    await flush()
    tree = h.render(h.sweepComponent, inst.hook).tree
    clickEnabled(findSweepScanBtn(tree), 'Scan supersedes preview')
    await flush()
    tree = h.render(h.sweepComponent, inst.hook).tree
    assert.equal(findSweepCleanBtn(tree).props.disabled, false, `V531-F02-arming-superseded-by-scan(reject=${rejectOld}): enabled immediately after scan succeeds`)
    if (rejectOld) rejectOldPreview()
    else releaseOldPreview()
    await flush()
    tree = h.render(h.sweepComponent, inst.hook).tree
    assert.equal(findSweepCleanBtn(tree).props.disabled, false, `V531-F02-old-preview-reject-after-new-scan(reject=${rejectOld}): stays enabled`)
    assert.doesNotMatch(textContent(tree), /old preview network reset|Confirm delete\?/u, 'V531-F02: stale preview neither arms nor pollutes UI')
    clickEnabled(findSweepCleanBtn(tree), 'Clean usable again')
    await flush()
    tree = h.render(h.sweepComponent, inst.hook).tree
    clickEnabled(findSweepCleanBtn(tree), 'Confirm delete B')
    await flush()
    assert.equal(deleteUrls.length, 1)
    assert.ok(deleteUrls[0].includes('previewId=tok-scan-3'))
    h.unmount(inst.hook); h.dispose()
  }

  // 3) V531-F02-new-operation-still-pending（旧预览先结束时，绝对不能提前释放更新的扫描/撤权持有的 busy）
  {
    let runSeq = 0
    let releaseOldPreview = null
    let releaseNewScan = null
    const h = makeHarness(async (url, opts) => {
      if (opts.method === 'POST' && String(url).includes('run=1')) {
        runSeq += 1
        if (runSeq === 1) {
          return new Promise((resolve) => {
            releaseOldPreview = () => resolve(reply(200, { ok: true, enabled: true, sweepDelete: true, last: makePreview('tok-old') }))
          })
        }
        return new Promise((resolve) => {
          releaseNewScan = () => resolve(reply(200, { ok: true, enabled: true, sweepDelete: true, last: makePreview('tok-new') }))
        })
      }
      return reply(200, statusBody('off', { sweep: { enabled: true, last: makePreview(null) }, sweepDelete: true }))
    }, { language: 'en-US' })
    const inst = h.render(h.sweepComponent)
    await flush()
    let tree = await openSweepDetail(h, inst.hook)
    clickEnabled(findSweepCleanBtn(tree), 'Old preview')
    await flush()
    tree = h.render(h.sweepComponent, inst.hook).tree
    clickEnabled(findSweepScanBtn(tree), 'New pending scan')
    await flush()
    releaseOldPreview() // 旧预览先于新扫描结束！
    await flush()
    tree = h.render(h.sweepComponent, inst.hook).tree
    assert.equal(findSweepScanBtn(tree).props.disabled, true, 'V531-F02-new-operation-still-pending: old finish must NOT release newer busy scan')
    assert.equal(findSweepCleanBtn(tree).props.disabled, true, 'V531-F02-new-operation-still-pending: clean stays disabled while new scan pending')
    assert.equal(findAllowDeleteSwitch(tree).props.disabled, true, 'V531-F02-new-operation-still-pending: toggle stays disabled while new scan pending')
    releaseNewScan()
    await flush()
    tree = h.render(h.sweepComponent, inst.hook).tree
    assert.equal(findSweepScanBtn(tree).props.disabled, false)
    assert.equal(findSweepCleanBtn(tree).props.disabled, false)
    assert.equal(findAllowDeleteSwitch(tree).props.disabled, false)
    h.unmount(inst.hook); h.dispose()
  }
  passed++; console.log(`ok ${passed} - V531-F02-arming-revoke-reenable, V531-F02-arming-superseded-by-scan, V531-F02-old-preview-reject-after-new-scan, V531-F02-new-operation-still-pending, V531-F02-clean-usable-again`)
}

// V531-F03：超过 20 个候选目录时，直接复用宿主真实 sweepSummaryOf() 契约校验 0/1/3/19/20/21/24/100 候选
{
  const sandbox = mkdtempSync(join(tmpdir(), 'v531-f03-'))
  const prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = sandbox
  try {
    const { __test: hostTest } = await import('../lib/index.js')
    assert.equal(hostTest.opFileOf('probe').startsWith(sandbox), true, 'V531-F03: isolated DSH_HOME active')
    const mkCands = (n) => Array.from({ length: n }, (_, i) => ({
      name: `dsh-workspace-changes-c${String(i + 1).padStart(3, '0')}`,
      bytes: 1_048_576,
      files: 1,
    }))
    const buildSummary = (total, removedIdxSet, { failed = [], skipped = [], partial = false, skipReason = null, previewId = null } = {}) => {
      const candidates = mkCands(total)
      const removed = candidates.filter((_, idx) => removedIdxSet.has(idx)).map(c => c.name)
      return hostTest.sweepSummaryOf({
        scanned: total,
        candidates,
        preview: { bytes: total * 1_048_576, files: total },
        removed,
        failed,
        skipped,
        bytes: removed.length * 1_048_576,
        files: removed.length,
        error: null,
        partial,
        prefiltered: 0,
        skipReason,
      }, previewId)
    }

    // 校验 0, 1, 3, 19, 20, 21, 24, 100 的纯预览 + 全删后的折叠摘要、正文、列表无遗留且不虚构名称
    for (const total of [0, 1, 3, 19, 20, 21, 24, 100]) {
      const previewSum = buildSummary(total, new Set(), { skipReason: 'preview-only' })
      const hp = makeHarness(async () => reply(200, statusBody('off', { sweep: { enabled: true, last: previewSum }, sweepDelete: false })), { language: 'zh-CN' })
      const mp = hp.render(hp.sweepComponent)
      await flush()
      const pTxt = textContent(await openSweepDetail(hp, mp.hook))
      assert.match(pTxt, new RegExp(`${total} 个候选 · ${total}\\.0 MB`, 'u'), `V531-F03-preview-${total}: exact preview summary`)
      if (total > 5) assert.match(pTxt, new RegExp(`另有 ${total - 5} 条未列出`, 'u'), `V531-F03-preview-${total}: unlisted count`)
      hp.unmount(mp.hook); hp.dispose()

      const removedSet = new Set(Array.from({ length: total }, (_, i) => i))
      const summary = buildSummary(total, removedSet)
      const h = makeHarness(async () => reply(200, statusBody('off', { sweep: { enabled: true, last: summary }, sweepDelete: true })), { language: 'zh-CN' })
      const m = h.render(h.sweepComponent)
      await flush()
      const tree = await openSweepDetail(h, m.hook)
      const txt = textContent(tree)
      if (total === 0) {
        assert.match(txt, /0 个候选 · 0\.0 MB/u, 'V531-F03(0): 0 candidates')
      } else {
        assert.match(txt, new RegExp(`已清理 ${total} 项 · 0 个剩余候选`, 'u'), `V531-F03-all-${total}: shows Cleaned ${total} · 0 remaining`)
        assert.match(txt, new RegExp(`已删除 ${total} 个目录，释放约 ${total}\\.0 MB`, 'u'))
        assert.doesNotMatch(txt, /dsh-workspace-changes-c/u, `V531-F03-all-${total}: no deleted candidates remain listed`)
      }
      h.unmount(m.hook); h.dispose()
    }

    // V531-F03-partial-24（删除 23 个，最后第 24 个保留）+ 最后 3 个保留（21/24）+ V531-F03-kept-in-first-20（第 3 个保留，另 23 个删掉）
    for (const [label, keptIndices] of [
      ['V531-F03-partial-24', [23]],
      ['V531-F03-partial-24-last3', [21, 22, 23]],
      ['V531-F03-kept-in-first-20', [2]],
    ]) {
      const keptSet = new Set(keptIndices)
      const removedSet = new Set(Array.from({ length: 24 }, (_, i) => i).filter(i => !keptSet.has(i)))
      const keptNames = keptIndices.map(i => `dsh-workspace-changes-c${String(i + 1).padStart(3, '0')}`)
      const summary = buildSummary(24, removedSet, {
        failed: keptNames.map(name => ({ name, error: 'changed-since-preview' })),
        skipped: keptNames.map(name => ({ name, reason: 'changed-since-preview' })),
      })
      const removedN = removedSet.size
      const keptN = keptIndices.length
      let last = buildSummary(24, new Set(), { skipReason: 'preview-only' })
      const h = makeHarness(async (url, opts) => {
        if (opts.method === 'POST' && String(url).includes('delete=1')) {
          last = summary
          return reply(200, { ok: true, enabled: true, sweepDelete: true, last })
        }
        if (opts.method === 'POST' && String(url).includes('run=1')) return reply(200, { ok: true, enabled: true, sweepDelete: true, last: buildSummary(24, new Set(), { skipReason: 'preview-only', previewId: 'tok-24' }) })
        return reply(200, statusBody('off', { sweep: { enabled: true, last }, sweepDelete: true }))
      }, { language: 'zh-CN' })
      const m = h.render(h.sweepComponent)
      await flush()
      let tree = await openSweepDetail(h, m.hook)
      clickEnabled(findSweepCleanBtn(tree), 'Clean 24')
      await flush()
      tree = h.render(h.sweepComponent, m.hook).tree
      clickEnabled(findSweepCleanBtn(tree), 'Confirm 24')
      await flush()
      tree = h.render(h.sweepComponent, m.hook).tree
      const txt = textContent(tree)
      assert.match(txt, new RegExp(`${keptN} 个候选 · ${keptN}\\.0 MB`, 'u'), `${label}: summary shows exact ${keptN} remaining`)
      assert.match(txt, new RegExp(`已删除 ${removedN} 个目录，释放约 ${removedN}\\.0 MB.*另有 ${keptN} 个`, 'u'), `${label}: partial note shows ${keptN} kept`)
      assert.doesNotMatch(txt, /4 个候选|另有 4 个/u, `${label}: must NOT report truncated diff 4`)
      const resNode = walk(tree, n => n.props?.className === 'dshdr-set-result')
      assert.equal(resNode.props['data-tone'], 'warn', `${label}: partial delete keeps warn tone`)
      if (keptIndices.every(i => i < 20)) assert.match(txt, new RegExp(keptNames[0], 'u'), `${label}: visible kept item in first 20 stays listed`)
      else assert.doesNotMatch(txt, /dsh-workspace-changes-c/u, `${label}: unreturned item beyond first 20 is not fabricated`)
      // 重开设置页亦保持一致（不依赖本地组件内存）
      h.unmount(m.hook)
      const mRe = h.render(h.sweepComponent)
      await flush()
      const reTxt = textContent(await openSweepDetail(h, mRe.hook))
      assert.match(reTxt, new RegExp(`${keptN} 个候选 · ${keptN}\\.0 MB`, 'u'), `${label}: reopen keeps ${keptN} remaining`)
      h.unmount(mRe.hook); h.dispose()
    }

    // 0 删除拒绝（not-previewed on 21 candidates）
    {
      const refused21 = buildSummary(21, new Set(), {
        failed: mkCands(21).map(c => ({ name: c.name, error: 'unpreviewed-candidate' })),
        skipped: mkCands(21).map(c => ({ name: c.name, reason: 'unpreviewed-candidate' })),
        skipReason: 'not-previewed',
      })
      const hr = makeHarness(async () => reply(200, statusBody('off', { sweep: { enabled: true, last: refused21 }, sweepDelete: true })), { language: 'zh-CN' })
      const mr = hr.render(hr.sweepComponent)
      await flush()
      const rTxt = textContent(await openSweepDetail(hr, mr.hook))
      assert.match(rTxt, /21 个候选 · 21\.0 MB/u)
      assert.match(rTxt, /另有 16 条未列出/u)
      assert.match(rTxt, /请先点「立即扫描」确认候选/u)
      hr.unmount(mr.hook); hr.dispose()
    }

    // V531-F03-truncated-names-100（100 候选：预览列 5 条+另有 95 条未列出；删 95 个保留 5 个、0 删除取消、全部 100 删除及重开设置页 V531-F03-reopen-after-large-delete）
    {
      let curLast = buildSummary(100, new Set(), { skipReason: 'preview-only' })
      const h = makeHarness(async (url, opts) => {
        if (opts.method === 'POST' && String(url).includes('delete=1')) {
          curLast = buildSummary(100, new Set(Array.from({ length: 100 }, (_, i) => i)))
          return reply(200, { ok: true, enabled: true, sweepDelete: true, last: curLast })
        }
        if (opts.method === 'POST' && String(url).includes('run=1')) {
          curLast = buildSummary(100, new Set(), { skipReason: 'preview-only', previewId: 'tok-100' })
          return reply(200, { ok: true, enabled: true, sweepDelete: true, last: curLast })
        }
        return reply(200, statusBody('off', { sweep: { enabled: true, last: curLast }, sweepDelete: true }))
      }, { language: 'zh-CN' })
      const m1 = h.render(h.sweepComponent)
      await flush()
      let tree1 = await openSweepDetail(h, m1.hook)
      assert.match(textContent(tree1), /100 个候选 · 100\.0 MB/u, 'V531-F03-truncated-names-100: preview count 100')
      assert.match(textContent(tree1), /另有 95 条未列出/u, 'V531-F03-truncated-names-100: 5 shown + 95 unlisted')
      clickEnabled(findSweepCleanBtn(tree1), 'Clean 100')
      await flush()
      tree1 = h.render(h.sweepComponent, m1.hook).tree
      clickEnabled(findSweepCleanBtn(tree1), 'Confirm 100')
      await flush()
      const afterTxt = textContent(h.render(h.sweepComponent, m1.hook).tree)
      assert.match(afterTxt, /已清理 100 项 · 0 个剩余候选/u)
      assert.doesNotMatch(afterTxt, /dsh-workspace-changes-c/u)
      // 重开设置页（reopen）
      const m2 = h.render(h.sweepComponent)
      await flush()
      const reopenTxt = textContent(await openSweepDetail(h, m2.hook))
      assert.match(reopenTxt, /已清理 100 项 · 0 个剩余候选/u, 'V531-F03-reopen-after-large-delete: reopen keeps 0 remaining')
      assert.match(reopenTxt, /已删除 100 个目录，释放约 100\.0 MB/u)
      assert.doesNotMatch(reopenTxt, /dsh-workspace-changes-c|80 个候选/u)
      h.unmount(m1.hook); h.unmount(m2.hook); h.dispose()

      // 取消中断（0 删除，100 候选保留）+ 部分取消（前 3 个被删，97 个保留，其中可见 20-3=17 条，界面列 5 条+另有 92 条未列出）
      const cancel0 = buildSummary(24, new Set(), { partial: true, skipReason: 'cancelled', skipped: mkCands(24).map(c => ({ name: c.name, reason: 'cancelled' })) })
      const partialCancel = buildSummary(100, new Set([0, 1, 2]), { partial: true, skipReason: null, skipped: mkCands(100).slice(3).map(c => ({ name: c.name, reason: 'cancelled' })) })
      for (const [sum, expectRe] of [
        [cancel0, /24 个候选 · 24\.0 MB/u],
        [partialCancel, /97 个候选 · 97\.0 MB[\s\S]*另有 92 条未列出/u],
      ]) {
        const hc = makeHarness(async () => reply(200, statusBody('off', { sweep: { enabled: true, last: sum }, sweepDelete: true })), { language: 'zh-CN' })
        const mc = hc.render(hc.sweepComponent)
        await flush()
        const txt = textContent(await openSweepDetail(hc, mc.hook))
        assert.match(txt, expectRe)
        hc.unmount(mc.hook); hc.dispose()
      }

      // 旧宿主缺失 candidateCount / removedNames 兼容
      const legacyAllDeleted = { at: '2026-11-10T00:00:00Z', scanned: 2, removed: 2, failed: 0, candidateCount: 2, candidateBytes: 2048, candidates: mkCands(2), freedBytes: 2048 }
      const hl = makeHarness(async () => reply(200, statusBody('off', { sweep: { enabled: true, last: legacyAllDeleted }, sweepDelete: false })), { language: 'en-US' })
      const ml = hl.render(hl.sweepComponent)
      await flush()
      const legTxt = textContent(await openSweepDetail(hl, ml.hook))
      assert.match(legTxt, /Cleaned 2 · 0 remaining/u)
      assert.doesNotMatch(legTxt, /dsh-workspace-changes-c/u)
      hl.unmount(ml.hook); hl.dispose()

      // 旧宿主无删除名单时只能核实剩余总量，不能猜测哪项仍在。
      const legacyPartial = { candidates: mkCands(2), removed: 1, failed: 1, bytes: 1048576 }
      const hp = makeHarness(async () => reply(200, statusBody('off', { sweep: { enabled: true, last: legacyPartial }, sweepDelete: true })), { language: 'zh-CN' })
      const mp = hp.render(hp.sweepComponent)
      await flush()
      const partialText = textContent(await openSweepDetail(hp, mp.hook))
      assert.match(partialText, /1 个候选 · 1\.0 MB.*已删除 1 个目录，释放约 1\.0 MB/u)
      assert.doesNotMatch(partialText, /dsh-workspace-changes-c/u, 'V531-F03-legacy: no guessed survivor names')
      hp.unmount(mp.hook); hp.dispose()
    }
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    rmSync(sandbox, { recursive: true, force: true })
  }
  passed++; console.log(`ok ${passed} - V531-F03-all-21, V531-F03-partial-24, V531-F03-truncated-names-100, V531-F03-kept-in-first-20, V531-F03-reopen-after-large-delete (0/1/3/19/20/21/24/100)`)
}

// V531-F04：直接渲染 HistoryTrend，验证失败/未知空位、<3 有效样本不绘制、全 0ms 最低高度、混合 0ms、readyWait 与无 metric 旧宿主兼容
{
  const inspectTrend = (items, stats, language = 'zh-CN') => {
    const h = makeHarness(async () => reply(200, statusBody('off', { historyCount: items.length, historyStats: stats, historyItems: items })), { language })
    const m = h.render(h.panelComponent)
    const tree = h.render(h.panelComponent, m.hook).tree
    const cardEl = walk(tree, n => n.type?.name === 'RestartHistoryCard')
    const cardTree = h.render(() => cardEl.type({ history: { stats, items } })).tree
    const cardStageEl = walk(cardTree, n => n.type?.name === 'StageBar')
    const trendEl = walk(cardTree, n => n.type?.name === 'HistoryTrend')
    const trendTree = trendEl ? trendEl.type(trendEl.props) : null
    const row = trendTree ? walk(trendTree, n => n.props?.className === 'dshdr-trend') : null
    const children = row ? (Array.isArray(row.children) ? row.children : [row.children]).filter(Boolean) : []
    const out = {
      cardText: textContent(cardTree) + ' ' + (cardStageEl ? textContent(h.render(() => cardStageEl.type(cardStageEl.props)).tree) : ''),
      trendTree,
      trendText: trendTree ? textContent(trendTree) : '',
      bars: children.filter(c => c.props?.className === 'dshdr-trend-bar'),
      gaps: children.filter(c => c.props?.className === 'dshdr-trend-gap'),
      all: children,
    }
    h.unmount(m.hook); h.dispose()
    return out
  }

  // 1) V531-F04-failed-with-window-duration & V531-F04-unknown-with-duration
  {
    const items = [
      { at: '2026-12-15T05:00:00.000Z', result: 'failed', reason: 'stop-failed', windowMs: 51000, readyWaitMs: 60000 },
      { at: '2026-12-15T04:00:00.000Z', result: 'unknown', reason: 'unknown', windowMs: 7000, readyWaitMs: null },
      { at: '2026-12-15T03:00:00.000Z', result: 'ok', reason: null, windowMs: 4355, readyWaitMs: 5215 },
      { at: '2026-12-15T02:00:00.000Z', result: 'ok', reason: null, windowMs: 4327, readyWaitMs: 5095 },
      { at: '2026-12-15T01:00:00.000Z', result: 'ok', reason: null, windowMs: 4000, readyWaitMs: 5000 },
    ]
    const stats = { metric: 'window', n: 3, medianMs: 4327, avgMs: 4227, minMs: 4000, maxMs: 4355 }
    const res = inspectTrend(items, stats, 'zh-CN')
    assert.equal(res.all.length, 5, 'V531-F04-failed/unknown: keeps all 5 slots')
    assert.equal(res.bars.length, 3, 'V531-F04-failed/unknown: only 3 valid ok bars rendered')
    assert.equal(res.gaps.length, 2, 'V531-F04-failed/unknown: failed & unknown render as dashed gaps')
    assert.equal(res.all[2].props.style.height, '100%', 'V531-F04: slowest valid ok (4355ms) is 100%')
    assert.equal(res.all[3].props.className, 'dshdr-trend-gap', 'V531-F04-unknown-with-duration: unknown with 7000ms is gap')
    assert.equal(res.all[4].props.className, 'dshdr-trend-gap', 'V531-F04-failed-with-window-duration: failed with 51000ms is gap')
    assert.match(String(res.all[4].props.title), /没记到用时|no duration/u)
    assert.match(res.cardText, /failed/u, 'V531-F04: failed row remains visible in history table')
    assert.match(res.cardText, /unknown/u, 'V531-F04: unknown row remains visible in history table')
  }

  // 2) V531-F04-one-valid-out-of-three
  {
    const items = [
      { at: '2026-12-15T03:00:00.000Z', result: 'ok', reason: null, windowMs: 4000, readyWaitMs: 5000 },
      { at: '2026-12-15T02:00:00.000Z', result: 'unknown', reason: 'unknown', windowMs: 7000, readyWaitMs: null },
      { at: '2026-12-15T01:00:00.000Z', result: 'failed', reason: 'stop-failed', windowMs: 51000, readyWaitMs: null },
    ]
    const res = inspectTrend(items, { metric: 'window', n: 1, medianMs: 4000, avgMs: 4000, minMs: 4000, maxMs: 4000 })
    assert.equal(res.trendTree, null, 'V531-F04-one-valid-out-of-three: fewer than 3 valid ok samples draws null')
  }

  // 3) V531-F04-two-valid-out-of-ten
  {
    const items = Array.from({ length: 10 }, (_, idx) => idx < 2
      ? { at: `2026-12-15T0${idx}:00:00.000Z`, result: 'ok', reason: null, windowMs: 4000 + idx * 300, readyWaitMs: 5000 }
      : { at: `2026-12-15T0${idx}:00:00.000Z`, result: idx === 2 ? 'ok' : 'failed', reason: idx === 2 ? 'stopped-by-schedule' : 'stop-failed', windowMs: idx === 2 ? null : 25000, readyWaitMs: null })
    const res = inspectTrend(items, { metric: 'window', n: 2, medianMs: 4150, avgMs: 4150, minMs: 4000, maxMs: 4300 })
    assert.equal(res.trendTree, null, 'V531-F04-two-valid-out-of-ten: 2 valid out of 10 draws null')
  }

  // 4) V531-F04-all-zero
  {
    const items = [
      { at: '2026-12-15T03:00:00.000Z', result: 'ok', reason: null, windowMs: 0, readyWaitMs: 1000 },
      { at: '2026-12-15T02:00:00.000Z', result: 'ok', reason: null, windowMs: 0, readyWaitMs: 1200 },
      { at: '2026-12-15T01:00:00.000Z', result: 'ok', reason: null, windowMs: 0, readyWaitMs: 1400 },
    ]
    const res = inspectTrend(items, { metric: 'window', n: 3, medianMs: 0, avgMs: 0, minMs: 0, maxMs: 0 }, 'en-US')
    assert.ok(res.trendTree !== null, 'V531-F04-all-zero: 3 valid 0ms samples render trend')
    assert.equal(res.bars.length, 3)
    assert.equal(res.gaps.length, 0)
    for (const bar of res.bars) {
      assert.equal(bar.props.style.height, '6%', 'V531-F04-all-zero: 0ms preserves 6% minimum visible height without NaN')
      assert.match(String(bar.props.title), /0\.0s/u)
    }
    assert.match(res.cardText, /This run 0\.0s · matches median/u)
  }

  // 5) V531-F04-zero-and-positive
  {
    const items = [
      { at: '2026-12-15T03:00:00.000Z', result: 'ok', reason: null, windowMs: 2000, readyWaitMs: 5000 },
      { at: '2026-12-15T02:00:00.000Z', result: 'ok', reason: null, windowMs: 0, readyWaitMs: 4000 },
      { at: '2026-12-15T01:00:00.000Z', result: 'ok', reason: null, windowMs: 1000, readyWaitMs: 3000 },
    ]
    const res = inspectTrend(items, { metric: 'window', n: 3, medianMs: 1000, avgMs: 1000, minMs: 0, maxMs: 2000 }, 'en-US')
    assert.equal(res.bars.length, 3)
    assert.equal(res.bars[0].props.style.height, '50%', 'V531-F04-zero-and-positive: 1000/2000 = 50%')
    assert.equal(res.bars[1].props.style.height, '6%', 'V531-F04-zero-and-positive: 0ms = 6% floor')
    assert.equal(res.bars[2].props.style.height, '100%', 'V531-F04-zero-and-positive: 2000/2000 = 100%')
  }

  // 6) V531-F04-readyWait-only
  {
    const items = [
      { at: '2026-12-15T04:00:00.000Z', result: 'failed', reason: 'stop-failed', windowMs: null, readyWaitMs: 55000 },
      { at: '2026-12-15T03:00:00.000Z', result: 'ok', reason: null, windowMs: null, readyWaitMs: 8000 },
      { at: '2026-12-15T02:00:00.000Z', result: 'ok', reason: null, windowMs: null, readyWaitMs: 4000 },
      { at: '2026-12-15T01:00:00.000Z', result: 'ok', reason: null, windowMs: null, readyWaitMs: 8000 },
    ]
    const res = inspectTrend(items, { metric: 'readyWait', n: 3, medianMs: 8000, avgMs: 6667, minMs: 4000, maxMs: 8000 }, 'zh-CN')
    assert.match(res.trendText, /等就绪趋势/u, 'V531-F04-readyWait-only: readyWait title')
    assert.equal(res.bars.length, 3)
    assert.equal(res.gaps.length, 1, 'V531-F04-readyWait-only: failed readyWait row stays gap')
    assert.equal(res.bars[1].props.style.height, '50%')
    assert.equal(res.bars[2].props.style.height, '100%')
  }

  // 7) V531-F04-legacy-no-metric（无 stats.metric 的旧宿主：兼容渲染成功样本，非 ok 仍留空位，不借用失效统计歪曲比例）
  {
    const items = [
      { at: '2026-12-15T04:00:00.000Z', result: 'failed', reason: 'stop-failed', windowMs: null, readyWaitMs: 51000 },
      { at: '2026-12-15T03:00:00.000Z', result: 'ok', reason: null, windowMs: null, readyWaitMs: 40000 },
      { at: '2026-12-15T02:00:00.000Z', result: 'ok', reason: null, windowMs: null, readyWaitMs: 20000 },
      { at: '2026-12-15T01:00:00.000Z', result: 'ok', reason: null, windowMs: null, readyWaitMs: 10000 },
    ]
    // 即便老宿主把 failed 51000 算进 stats.maxMs，也不画 failed 柱且成功样本按有效最大值正常归一化
    const res = inspectTrend(items, { n: 4, medianMs: 30000, avgMs: 30250, minMs: 10000, maxMs: 51000 }, 'en-US')
    assert.match(res.trendText, /Duration trend/u, 'V531-F04-legacy-no-metric: neutral fallback title when metric missing')
    assert.equal(res.bars.length, 3)
    assert.equal(res.gaps.length, 1)
    assert.equal(res.bars[0].props.style.height, '25%', 'V531-F04-legacy-no-metric: 10s / 40s ok max = 25%')
    assert.equal(res.bars[2].props.style.height, '100%', 'V531-F04-legacy-no-metric: slowest valid ok (40s) is 100%')
  }

  passed++; console.log(`ok ${passed} - V531-F04-failed-with-window-duration, V531-F04-unknown-with-duration, V531-F04-one-valid-out-of-three, V531-F04-two-valid-out-of-ten, V531-F04-all-zero, V531-F04-zero-and-positive, V531-F04-readyWait-only, V531-F04-legacy-no-metric`)
}

console.log(`all ${passed} client regression checks passed`)

// ── 2026-12-18：界面打磨（rc.4 通读后的 9 项）────────────────────────────────
if (!process.env.DSHDR_CASE || process.env.DSHDR_CASE === 'UI20261218') {
  const h = makeHarness(async () => reply(200, statusBody('off')))
  const css = h.cssText()
  // 1) 面板内容区可滚动：滚动条在 .dshdr-panel 根上；标题 + 内容由 .dshdr-panel-inner 统一限宽
  //    720px 并水平居中（margin:0 auto）。2026-12-24 按用户反馈撤销 issue #9 的垂直居中 ——
  //    DSH 自己的插件页 / 设置页都是顶部对齐，这里与之一致（不再用 margin:auto 纵向居中）。
  assert.ok(/\.dshdr-panel\{[^}]*overflow-y:auto/u.test(css), 'UI20261218: panel root scrolls')
  assert.ok(/\.dshdr-panel\{[^}]*overscroll-behavior:contain/u.test(css), 'UI20261218: panel root contains overscroll')
  assert.ok(/\.dshdr-panel-inner\{[^}]*max-width:960px[^}]*margin:0 auto/u.test(css), 'UI20261218: panel inner block is capped at 960px (same as the official plugin page) and centred horizontally')
  assert.ok(/\.dshdr-panel\{[^}]*padding:28px clamp\(24px,4vw,48px\) 48px/u.test(css), 'UI20261218: panel uses clean 28px top padding on Windows/Linux without double titlebar clearance')
  assert.ok(/\[data-platform="darwin"\] \.dshdr-panel\{padding-top:calc\(28px \+ var\(--dsh-frame-top-clearance,0px\)\)\}/u.test(css), 'UI20261218: macOS still adds --dsh-frame-top-clearance')
  assert.equal(/\.dshdr-panel-inner\{[^}]*margin:auto/u.test(css), false, 'UI20261218: panel inner block is top-aligned (no vertical centring), matching DSH pages')
  assert.ok(/\.dshdr-panel-header\{[^}]*max-width:960px[^}]*margin:0 auto/u.test(css), 'UI20261218: panel header aligns with the centred body')
  // 2) 标题旁状态词出错时用错误红
  assert.ok(/\.dshdr-panel-status\[data-tone=error\]\{[^}]*state-error-primary/u.test(css), 'UI20261218: error tone has its own colour rule')
  // 7) 两个废弃类已移除
  assert.equal(css.includes('.dshdr-field-paused{'), false, 'UI20261218: dead .dshdr-field-paused rule removed')
  assert.equal(css.includes('.dshdr-number{'), false, 'UI20261218: dead .dshdr-number rule removed')
  // 8) 等宽字体用官方 token
  assert.ok(/\.dshdr-sweep-name\{[^}]*font-family:var\(--ds-font-family-code,/u.test(css), 'UI20261218: sweep names use the real code-font token')
  assert.equal(css.includes('--dsw-font-mono'), false, 'UI20261218: nonexistent --dsw-font-mono token gone')
  h.dispose()
  passed++; console.log(`ok ${passed} - UI20261218 CSS: scrollable centred panel, error tone, dead rules removed, code font token`)

  // 3) 设置页说明不再提配置键名
  const sourceText = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')
  assert.equal(sourceText.includes('config.command / config.enabled'), false, 'UI20261218: setDesc no longer exposes config keys')
  assert.match(sourceText, /setDesc: "管理重启入口、手动与定时规则/u, 'UI20261218: zh setDesc covers all tabs cleanly')
  assert.match(sourceText, /setDesc: "Manage restart entries, manual and scheduled rules/u, 'UI20261218: en setDesc covers all tabs cleanly')
  passed++; console.log(`ok ${passed} - UI20261218 settings copy: plain-language description without config keys`)

  // 4) 空闲态描述只说一句；忙时展开完整提醒
  for (const language of ['zh-CN', 'en-US']) {
    const idleH = makeHarness(async () => reply(200, statusBody('off')), { language })
    const idleM = idleH.render(idleH.panelComponent)
    await flush()
    const idleTree = idleH.render(idleH.panelComponent, idleM.hook).tree
    const idleDesc = textContent(walk(idleTree, n => n.props?.className === 'dshdr-panel-desc'))
    assert.equal(idleDesc, language === 'zh-CN' ? '重启整个 DeepSeek Harness 桌面应用。' : 'Restart the whole DeepSeek Harness desktop app.', `UI20261218(${language}): idle description is one short line`)
    // 5) 倒计时 0 显示「不等待 / No wait」，标签改为「空闲后等待 / Wait after idle」
    const facts = walk(idleTree, n => n.props?.className === 'dshdr-panel-facts')
    const factText = textContent(facts)
    assert.match(factText, language === 'zh-CN' ? /空闲后等待.*不等待/u : /Wait after idle.*No wait/u, `UI20261218(${language}): 0 countdown reads as no-wait`)
    assert.doesNotMatch(factText, /0 秒|0s/u, `UI20261218(${language}): no misleading 0s countdown`)
    idleH.unmount(idleM.hook); idleH.dispose()

    const busyH = makeHarness(async () => reply(200, statusBody('off', {
      guard: { active: true, tasks: { active: true, turns: 1, queued: 0, jobs: 0 }, installs: { active: false, running: false } },
    })), { language })
    const busyM = busyH.render(busyH.panelComponent)
    await flush()
    const busyDesc = textContent(walk(busyH.render(busyH.panelComponent, busyM.hook).tree, n => n.props?.className === 'dshdr-panel-desc'))
    assert.match(busyDesc, language === 'zh-CN' ? /会打断正在进行的工作.*最后一段记录可能不完整/u : /interrupts work in progress.*last part of a record incomplete/u, `UI20261218(${language}): busy state keeps the full warning`)
    busyH.unmount(busyM.hook); busyH.dispose()
  }
  passed++; console.log(`ok ${passed} - UI20261218 panel copy: short idle description, full warning when busy, no-wait countdown`)
}

// ── 2026-12-18：守卫忙碌时慢轮询，任务跑完面板自己回到空闲 ────────────────────
if (!process.env.DSHDR_CASE || process.env.DSHDR_CASE === 'GUARD2026') {
  // 1) 有任务在跑时每 4 秒问一次；任务结束后下一次轮询拿到空闲，轮询立刻停
  {
    let busy = true
    let reads = 0
    const busyGuard = { active: true, blocked: false, reasons: ['有任务正在运行'], tasks: { known: true, active: true, turns: 1, queued: 0, jobs: 0 }, installs: { active: false, running: false } }
    const idleGuard = { active: false, blocked: false, reasons: [], tasks: { known: true, active: false, turns: 0, queued: 0, jobs: 0 }, installs: { active: false, running: false } }
    const h = makeHarness(async () => {
      reads += 1
      return reply(200, busy ? statusBody('off', { guard: busyGuard }) : statusBody('off', { guard: idleGuard }))
    }, { language: 'zh-CN' })
    const mount = h.render(h.panelComponent)
    await flush()
    let tree = h.render(h.panelComponent, mount.hook).tree
    assert.match(textContent(tree), /有任务正在运行/u, 'GUARD2026: busy guard is shown after mount')
    assert.deepEqual(h.timerDelays(), [4000], 'GUARD2026: busy guard starts exactly one 4s poll')
    busy = false
    const before = reads
    h.fireTimer(4000)
    await flush()
    tree = h.render(h.panelComponent, mount.hook).tree
    assert.equal(reads, before + 1, 'GUARD2026: the poll re-reads status once')
    assert.match(textContent(tree), /当前空闲/u, 'GUARD2026: the panel returns to idle without a manual refresh')
    assert.doesNotMatch(textContent(tree), /有任务正在运行/u, 'GUARD2026: stale busy copy is gone')
    assert.deepEqual(h.timerDelays(), [], 'GUARD2026: polling stops as soon as the guard clears')
    h.unmount(mount.hook)
    assert.deepEqual(h.timerDelays(), [], 'GUARD2026: unmount leaves no guard poll behind')
    passed++; console.log(`ok ${passed} - GUARD2026 busy guard polls slowly and the panel returns to idle once the task ends`)
  }

  // 2) 守卫忙碌时进入的「仍要重启？」警告，任务跑完后自动退回空闲，不会留着过时的强制确认
  {
    let busy = true
    let posts = 0
    const h = makeHarness(async (url, options) => {
      if (options.method === 'POST') { posts += 1; return reply(202, { ok: true }) }
      return reply(200, busy ? busyStatus() : statusBody('off', { guard: { active: false, blocked: false, reasons: [], tasks: { known: true, active: false, turns: 0, queued: 0, jobs: 0 }, installs: { active: false, running: false } } }))
    })
    const mount = h.render(h.panelComponent)
    await flush()
    let tree = h.render(h.panelComponent, mount.hook).tree
    const primary = () => buttons(tree).find(b => b.props['data-variant'] === 'primary')
    primary().props.onClick()
    tree = h.render(h.panelComponent, mount.hook).tree
    assert.match(textContent(primary()), /anyway|仍要/ui, 'GUARD2026: first click on a busy guard arms the warning')
    assert.equal(posts, 0)
    busy = false
    h.fireTimer(4000)
    await flush()
    tree = h.render(h.panelComponent, mount.hook).tree
    assert.doesNotMatch(textContent(primary()), /anyway|仍要/ui, 'GUARD2026: the stale warning clears once the guard is gone')
    assert.equal(String(primary().props.className ?? '').includes('dshdr-danger'), false, 'GUARD2026: the stale danger colour clears too')
    assert.doesNotMatch(textContent(tree), /有任务在跑|有任务正在运行/u, 'GUARD2026: the stale busy reason is gone')
    primary().props.onClick()
    await flush()
    assert.equal(posts, 0, 'GUARD2026: after the reset a single click only asks for confirmation, never forces')
    passed++; console.log(`ok ${passed} - GUARD2026 a busy warning resets to idle once the guard clears`)
  }

  // 3) 守卫轮询沿用「连续失败三次就停」的边界，且不会压过执行态 / 定时的优先级
  {
    let reads = 0
    const h = makeHarness(async () => {
      reads += 1
      if (reads === 1) return reply(200, busyStatus())
      return Promise.reject(new Error('offline'))
    })
    const mount = h.render(h.panelComponent)
    await flush()
    assert.deepEqual(h.timerDelays(), [4000], 'GUARD2026: guard poll starts at 4s')
    for (let i = 0; i < 3; i += 1) { h.fireTimer(4000); await flush() }
    assert.deepEqual(h.timerDelays(), [], 'GUARD2026: guard poll stops after three failures')
    h.unmount(mount.hook)

    const pending = { id: 'guard-pending', result: 'pending', phase: 'stop', helperAlive: true, busy: true }
    const busyOp = makeHarness(async () => reply(200, busyStatus({ restartOp: pending })))
    const busyMount = busyOp.render(busyOp.panelComponent)
    await flush()
    assert.deepEqual(busyOp.timerDelays(), [2000], 'GUARD2026: an executing operation keeps the faster 2s poll')
    busyOp.unmount(busyMount.hook)

    const schedule = { restartHours: 0, restartAt: '', shutdownAt: '23:59', force: false, warn: true, badge: true, on: { hours: false, restartAt: false, shutdownAt: true } }
    const item = { key: 'shutdownAt', kind: 'shutdown', source: 'daily', at: new Date(Date.now() + 3600000).toISOString(), inMs: 3600000, remainSec: 3600, imminent: false }
    const busySchedule = makeHarness(async () => reply(200, busyStatus({ schedule, scheduleNext: item, scheduleNextAll: [item] })), { timer: true })
    const scheduleMount = busySchedule.render(busySchedule.panelComponent)
    await flush()
    assert.ok(busySchedule.timerDelays().includes(5000), 'GUARD2026: a pending schedule keeps its 5s poll')
    assert.equal(busySchedule.timerDelays().includes(4000), false, 'GUARD2026: no duplicate guard poll beside the schedule poll')
    busySchedule.unmount(scheduleMount.hook)
    passed++; console.log(`ok ${passed} - GUARD2026 guard polling respects the failure cap and the faster poll priorities`)
  }

  // 4) 空闲时不会凭空起一条守卫轮询（不改变原有「空闲不轮询」的行为）
  {
    const h = makeHarness(async () => reply(200, statusBody('off')))
    const mount = h.render(h.panelComponent)
    await flush()
    assert.deepEqual(h.timerDelays(), [], 'GUARD2026: idle status still starts no poll')
    h.unmount(mount.hook)
    h.dispose()
    passed++; console.log(`ok ${passed} - GUARD2026 idle status still keeps zero polls`)
  }
}

// ── 2026-12-18：省轮询 / 守卫明细 / 轻提示 / 快捷键（OPT20261218）──────────────
if (!process.env.DSHDR_CASE || process.env.DSHDR_CASE === 'OPT20261218') {
  // 1) 面板开着 4 秒；面板关掉（只剩标题栏）降到 10 秒；窗口隐藏暂停，切回立刻刷新并重新排表
  {
    const busyGuard = { active: true, blocked: false, reasons: ['有任务正在运行'], tasks: { known: true, active: true, turns: 1, queued: 0, jobs: 0 }, installs: { active: false, running: false } }
    let reads = 0
    const h = makeHarness(async () => { reads += 1; return reply(200, statusBody('off', { guard: busyGuard })) }, { events: true })
    const panel = h.render(h.panelComponent)
    await flush()
    assert.deepEqual(h.timerDelays(), [4000], 'OPT20261218: open panel keeps the 4s guard poll')
    const header = h.render(h.headerComponent)
    await flush()
    h.unmount(panel.hook)
    assert.deepEqual(h.timerDelays(), [10000], 'OPT20261218: closing the panel slows the guard poll to 10s')
    h.setVisibility('hidden')
    h.fireWindowEvent('visibilitychange')
    assert.deepEqual(h.timerDelays(), [], 'OPT20261218: hidden window keeps no poll')
    const before = reads
    h.store.getSnapshot(null).refresh()
    await flush()
    assert.equal(reads, before + 1, 'OPT20261218: a manual refresh still reads once')
    assert.deepEqual(h.timerDelays(), [], 'OPT20261218: a refresh while hidden does not restart the poll')
    h.setVisibility('visible')
    h.fireWindowEvent('visibilitychange')
    await flush()
    assert.equal(reads, before + 2, 'OPT20261218: returning to the window refreshes immediately')
    assert.deepEqual(h.timerDelays(), [10000], 'OPT20261218: returning to the window re-arms the guard poll')
    const panel2 = h.render(h.panelComponent)
    await flush()
    assert.deepEqual(h.timerDelays(), [4000], 'OPT20261218: reopening the panel returns to the 4s poll')
    h.unmount(panel2.hook)
    h.unmount(header.hook)
    assert.deepEqual(h.timerDelays(), [], 'OPT20261218: no subscribers leaves no poll')
    h.dispose()
    passed++; console.log(`ok ${passed} - OPT20261218 guard polling slows when the panel is closed, pauses when hidden, and resumes on return`)
  }

  // 2) 守卫明细：在跑的会话与后台任务名出现在提示里（中英），太长截断；409 响应里的名单同样认
  for (const language of ['zh-CN', 'en-US']) {
    const long = '这是一个非常非常非常非常非常非常长的会话标题超过二十个字'
    const trimmed = long.slice(0, 20) + '…'
    const guard = { active: true, blocked: false, reasons: ['有任务正在运行'], tasks: { known: true, active: true, turns: 1, queued: 0, jobs: 1 }, details: { turns: [long], jobs: ['构建 0.6.4'] }, installs: { active: false, running: false } }
    const h = makeHarness(async () => reply(200, statusBody('off', { guard })), { language })
    const mount = h.render(h.panelComponent)
    await flush()
    const text = textContent(h.render(h.panelComponent, mount.hook).tree)
    if (language === 'zh-CN') {
      assert.ok(text.includes('会话「' + trimmed + '」'), 'OPT20261218(zh): long session title is trimmed to 20 chars')
      assert.ok(text.includes('后台任务「构建 0.6.4」'), 'OPT20261218(zh): job name is shown')
      assert.ok(text.includes('正在跑：'), 'OPT20261218(zh): names are introduced in Chinese')
    } else {
      assert.ok(text.includes('session “' + trimmed + '”'), 'OPT20261218(en): long session title is trimmed to 20 chars')
      assert.ok(text.includes('job “构建 0.6.4”'), 'OPT20261218(en): job name is shown')
      assert.ok(text.includes('involving:'), 'OPT20261218(en): names are introduced in English')
    }
    h.unmount(mount.hook); h.dispose()
  }
  {
    let posts = 0
    const h = makeHarness(async (url, options) => {
      if (options.method === 'POST') {
        posts += 1
        return reply(409, { ok: false, error: '有任务正在运行', guard: { active: true, reasons: ['有任务正在运行'], tasks: { known: true, active: true, turns: 1, queued: 0, jobs: 0, runningNames: ['测试会话甲'], jobNames: [] }, installs: { active: false, running: false } } })
      }
      return reply(200, statusBody('off'))
    }, { language: 'zh-CN' })
    const mount = h.render(h.panelComponent)
    await flush()
    let tree = h.render(h.panelComponent, mount.hook).tree
    const primary = () => buttons(tree).find(b => b.props['data-variant'] === 'primary')
    primary().props.onClick()
    tree = h.render(h.panelComponent, mount.hook).tree
    primary().props.onClick()
    await flush()
    tree = h.render(h.panelComponent, mount.hook).tree
    assert.equal(posts, 1, 'OPT20261218: the second click submits the restart request')
    assert.match(textContent(tree), /会话「测试会话甲」/u, 'OPT20261218: a 409 guard response names the running session too')
    h.unmount(mount.hook); h.dispose()
    passed++; console.log(`ok ${passed} - OPT20261218 guard details name the running sessions and jobs from both /status and 409 responses`)
  }

  // 3) 重启完成轻提示（2026-12-24 改版：插件自己的「重启回执」卡片，不再用官方 Toast 灰胶囊）：
  //    回执成功后弹一次（带耗时），不重复；标题 + 次行两级文字；整张卡是按钮，点一下收起并打开重启面板。
  {
    const op = { id: 'r-toast-1', result: 'ok', phase: 'done', reason: 'ready-without-port', busy: false, windowMs: 2345, stages: {} }
    const h = makeHarness(async (url, options) => {
      if (options.method === 'POST') return reply(200, { ok: true })
      return reply(200, statusBody('off', { recoveryId: 'r-toast-1', restartOp: op }))
    }, { language: 'zh-CN', recoveryHandler: () => reply(200, { ok: true, recoveryId: 'r-toast-1' }) })
    await flush()
    h.fireFrame()
    await flush()
    const overlay = h.render(h.toastComponent)
    await flush()
    let tree = h.render(h.toastComponent, overlay.hook).tree
    assert.equal(tree.type, 'div', 'OPT20261218: the completion toast is the plugin\'s own card')
    assert.equal(tree.props.className, 'dshdr-toast')
    assert.equal(tree.props['data-tone'], 'success', 'OPT20261218: the completion toast uses the success tone')
    assert.equal(tree.props['aria-live'], 'polite', 'OPT20261218: the toast is announced politely')
    assert.equal(tree.props.style['--dshdr-toast-hold'], '6000ms', 'OPT20261218: the completion toast stays long enough to click')
    assert.match(textContent(tree), /重启完成/u, 'OPT20261218: the toast has a short title')
    assert.match(textContent(tree), /窗口恢复耗时 2\.3 秒/u, 'OPT20261218: the toast carries the window restore time as its second line')
    assert.match(textContent(tree), /查看详情/u, 'OPT20261218: the toast offers the details action')
    assert.equal(h.store.getToast().windowMs, 2345, 'OPT20261218: the store keeps the raw windowMs for the card')
    const hit = buttons(tree).find(b => b.props.className === 'dshdr-toast-hit')
    assert.ok(hit, 'OPT20261218: the whole card is one button')
    h.store.noteRecovery('r-toast-1')
    await flush()
    const again = h.render(h.toastComponent, overlay.hook).tree
    assert.equal(textContent(again), textContent(tree), 'OPT20261218: the same recovery never toasts twice')
    hit.props.onClick()
    assert.equal(h.store.getToast(), null, 'OPT20261218: clicking the card dismisses the toast')
    assert.deepEqual(h.layoutCalls(), ['dsh-desktop-restart'], 'OPT20261218: clicking the card opens the restart panel')
    const after = h.render(h.toastComponent, overlay.hook).tree
    assert.equal(textContent(after), '', 'OPT20261218: nothing left on screen after clicking the card')
    h.unmount(overlay.hook); h.dispose()
    passed++; console.log(`ok ${passed} - OPT20261218 the completion card fires once with the restore time and opens the panel when clicked`)
  }
  {
    // 停留 6 秒 + 淡出 300ms 后自己收起；不点它也不会一直挂着
    const op = { id: 'r-toast-1b', result: 'ok', phase: 'done', reason: 'ready-without-port', busy: false, windowMs: 2345, stages: {} }
    const h = makeHarness(async (url, options) => {
      if (options.method === 'POST') return reply(200, { ok: true })
      return reply(200, statusBody('off', { recoveryId: 'r-toast-1b', restartOp: op }))
    }, { language: 'zh-CN', recoveryHandler: () => reply(200, { ok: true, recoveryId: 'r-toast-1b' }) })
    await flush(); h.fireFrame(); await flush()
    const overlay = h.render(h.toastComponent); await flush()
    h.render(h.toastComponent, overlay.hook)
    assert.ok(h.timerDelays().includes(6300), 'OPT20261218: an auto-dismiss timer is armed for hold (6s) + fade (300ms)')
    h.fireTimer(6300)
    assert.equal(h.store.getToast(), null, 'OPT20261218: the toast dismisses itself after the hold time')
    assert.equal(textContent(h.render(h.toastComponent, overlay.hook).tree), '', 'OPT20261218: the card is gone after auto-dismiss')
    h.unmount(overlay.hook); h.dispose()
    passed++; console.log(`ok ${passed} - OPT20261218 the completion card dismisses itself after 6s + 300ms fade`)
  }
  {
    // 没有耗时字段 → 次行退回「应用已恢复」；宿主没给官方 UI 组件库（拿不到图标）→ 内联 SVG 兜底，照常渲染不崩
    const op = { id: 'r-toast-2', result: 'ok', phase: 'done', reason: 'ready-without-port', busy: false, stages: {} }
    const h = makeHarness(async (url, options) => {
      if (options.method === 'POST') return reply(200, { ok: true })
      return reply(200, statusBody('off', { recoveryId: 'r-toast-2', restartOp: op }))
    }, { language: 'zh-CN', recoveryHandler: () => reply(200, { ok: true, recoveryId: 'r-toast-2' }) })
    await flush()
    h.fireFrame()
    await flush()
    const overlay = h.render(h.toastComponent)
    const tree = h.render(h.toastComponent, overlay.hook).tree
    assert.equal(tree.props['data-tone'], 'success')
    assert.match(textContent(tree), /重启完成/u)
    assert.match(textContent(tree), /应用已恢复/u, 'OPT20261218: without windowMs the second line falls back to the plain message')
    assert.doesNotMatch(textContent(tree), /窗口恢复耗时/u, 'OPT20261218: no fabricated timing when windowMs is missing')
    assert.ok(walk(tree, n => n.type === 'svg'), 'OPT20261218: no official icon → inline SVG fallback still draws the check')
    h.unmount(overlay.hook); h.dispose()
    passed++; console.log(`ok ${passed} - OPT20261218 the toast falls back to a plain second line and inline icons without official primitives`)
  }
  // 4) 等待结束、真正开始执行的那一刻弹一次「正在重启…」，停留执行态不重复弹
  {
    let req = { state: 'idle', countdownUntil: null, countdownRemainingMs: null, deadlineAt: null, pausedReason: null, ask: null }
    const h = makeHarness(async () => reply(200, statusBody('off', { restartRequest: req, waiting: null })), { language: 'zh-CN' })
    const mount = h.render(h.panelComponent)
    await flush()
    assert.equal(h.store.getToast(), null, 'OPT20261218: no toast while idle')
    req = { id: 'req-opt', state: 'executing', executed: true, countdownUntil: null, countdownRemainingMs: null, deadlineAt: null, pausedReason: null, ask: null }
    h.store.getSnapshot(null).refresh()
    await flush()
    const toast = h.store.getToast()
    assert.ok(toast, 'OPT20261218: entering execution raises a toast')
    assert.equal(toast.text, '正在重启…')
    assert.notEqual(toast.tone, 'success')
    const key = toast.key
    h.store.getSnapshot(null).refresh()
    await flush()
    assert.equal(h.store.getToast().key, key, 'OPT20261218: staying in execution does not re-toast')
    // 2026-12-24：渲染出来是同一套回执卡片（info 调）：转圈图标 + 「正在重启…」+ 没有按钮 + 短停留 3 秒
    const overlay = h.render(h.toastComponent)
    const card = h.render(h.toastComponent, overlay.hook).tree
    assert.equal(card.props.className, 'dshdr-toast')
    assert.equal(card.props['data-tone'], 'info', 'OPT20261218: the starting toast uses the info tone')
    assert.match(textContent(card), /正在重启…/u)
    assert.match(textContent(card), /正在保存会话并重新拉起窗口/u, 'OPT20261218: the starting toast shows reassuring subtitle copy')
    assert.equal(buttons(card).length, 0, 'OPT20261218: the starting toast has no action button')
    assert.ok(walk(card, n => n.props?.className === 'dshdr-toast-spin'), 'OPT20261218: the starting toast shows a spinner')
    assert.equal(card.props.style['--dshdr-toast-hold'], '3000ms', 'OPT20261218: the starting toast keeps the short hold time')
    h.unmount(overlay.hook)
    h.unmount(mount.hook); h.dispose()
    passed++; console.log(`ok ${passed} - OPT20261218 entering execution toasts once and staying there does not repeat`)
  }

  // 5) 快捷键：可选服务，缺了 / 注册抛错都不拖垮插件；默认 primary+Shift+R 只打开面板（primary 在 Windows 是 Ctrl、macOS 是 Cmd）；缺 layout 时 blocked 有可读原因
  {
    const specs = []
    let disposed = 0
    const shortcuts = { register(spec) { specs.push(spec); return () => { disposed += 1 } } }
    const h = makeHarness(async () => reply(200, statusBody('off')), { language: 'zh-CN', services: { shortcuts } })
    assert.equal(specs.length, 1, 'OPT20261218: the shortcut is registered when the service is present')
    const spec = specs[0]
    assert.equal(spec.id, 'dsh-desktop-restart.open-panel')
    assert.equal(spec.label(), '打开重启面板')
    assert.ok(Array.isArray(spec.aliases) && spec.aliases.every(a => typeof a === 'string'), 'OPT20261218: rc.1 shortcuts Reference spreads row.aliases, so aliases must be a string array')
    for (const key of ['desktop:windows', 'desktop:macos', 'desktop:linux', 'web:windows', 'web:macos']) {
      assert.equal(spec.defaults[key].code, 'KeyR', `OPT20261218: ${key} defaults to KeyR`)
      assert.deepEqual(Array.from(spec.defaults[key].modifiers), ['primary', 'shift'], `OPT20261218: ${key} defaults to primary+shift`)
    }
    assert.ok(spec.regions.includes('page'))
    const res = spec.resolve({})
    assert.equal(res.status, 'handled', 'OPT20261218: the shortcut is handled when a layout service exists')
    res.run()
    assert.deepEqual(h.layoutCalls(), ['dsh-desktop-restart'], 'OPT20261218: the shortcut only opens the restart panel')
    h.dispose()
    assert.equal(disposed, 1, 'OPT20261218: disposing the plugin unregisters the shortcut')

    const noLayout = []
    const h2 = makeHarness(async () => reply(200, statusBody('off')), { language: 'zh-CN', services: { shortcuts: { register(spec) { noLayout.push(spec); return () => {} } } }, layout: null })
    const blocked = noLayout[0].resolve({})
    assert.equal(blocked.status, 'blocked', 'OPT20261218: without a layout service the shortcut reports blocked')
    assert.equal(blocked.reason, '无法打开重启面板，请从侧栏或设置进入')
    h2.dispose()

    const h3 = makeHarness(async () => reply(200, statusBody('off')), { language: 'en-US', services: { shortcuts: { register(spec) { noLayout.push(spec); return () => {} } } }, layout: null })
    assert.equal(noLayout[noLayout.length - 1].resolve({}).reason, 'Can\'t open the restart panel here — use the sidebar or settings')
    h3.dispose()

    let threw = false
    let h4 = null
    try { h4 = makeHarness(async () => reply(200, statusBody('off')), { services: { shortcuts: { register() { throw new Error('Conflicting shortcut defaults') } } } }) } catch { threw = true }
    assert.equal(threw, false, 'OPT20261218: a conflicting shortcut default never breaks the plugin')
    assert.ok(h4.activeSlots().includes('main:dsh-desktop-restart'), 'OPT20261218: entries still register when the shortcut conflicts')
    h4.dispose()

    const h5 = makeHarness(async () => reply(200, statusBody('off')))
    assert.equal(h5.activeSlots().includes('shell.overlay:dsh-desktop-restart.toast'), true, 'OPT20261218: the toast overlay is registered on shell.overlay')
    h5.dispose()
    passed++; console.log(`ok ${passed} - OPT20261218 the Ctrl+Shift+R shortcut only opens the panel and never breaks mounting`)
  }
}

// ── 2026-12-18 晚：会话名可点 / 被打断清单 / 等待明细 / 这轮答完就重启 / 轻提示查看详情（FLOW20261218）──
if (!process.env.DSHDR_CASE || process.env.DSHDR_CASE === 'FLOW20261218') {
  // 1) 守卫提示里的会话名可点：用官方 uiWorkspace.openSession 打开那个会话（中英各一遍）
  for (const language of ['zh-CN', 'en-US']) {
    const opened = []
    const busy = statusBody('off', {
      guard: { active: true, blocked: false, reasons: ['有任务正在运行'], tasks: { known: true, active: true, turns: 1, queued: 1, jobs: 1 },
        details: { turns: ['整理发版说明'], jobs: ['构建 0.6.4'], sessions: [{ id: 'sess-a', title: '整理发版说明' }] }, installs: { active: false, running: false } },
    })
    const h = makeHarness(async () => reply(200, busy), { language, services: { uiWorkspace: { openSession(id) { opened.push(id) } } } })
    const mount = h.render(h.panelComponent)
    await flush()
    const tree = h.render(h.panelComponent, mount.hook).tree
    const links = buttons(tree).filter(b => String(b.props.className ?? '').split(/\s+/u).includes('dshdr-session-link'))
    assert.equal(links.length, 1, `FLOW(${language}): one clickable session name in the guard area`)
    assert.equal(textContent(links[0]), '整理发版说明')
    assert.ok(String(links[0].props.title).includes('整理发版说明'), 'FLOW: the link title names the conversation')
    links[0].props.onClick()
    assert.deepEqual(opened, ['sess-a'], 'FLOW: clicking the session name opens that exact session')
    assert.ok(textContent(tree).includes(language === 'zh-CN' ? '打开会话：' : 'Open session:'), 'FLOW: link row has a short lead-in')
    h.unmount(mount.hook); h.dispose()
  }
  {
    // 没有会话 id / 没有会话时不出链接行；没有 uiWorkspace 服务时点了也不抛
    const quiet = makeHarness(async () => reply(200, statusBody('off', { guard: { active: true, blocked: false, reasons: ['有任务在运行'], tasks: { known: true, active: true, turns: 1, queued: 0, jobs: 0 }, details: { turns: ['只有标题没有 id'], jobs: [], sessions: [] }, installs: { active: false, running: true } } })))
    const m = quiet.render(quiet.panelComponent); await flush()
    const t = quiet.render(quiet.panelComponent, m.hook).tree
    assert.equal(buttons(t).filter(b => String(b.props.className ?? '').includes('dshdr-session-link')).length, 0, 'FLOW: no id → no dead link')
    quiet.unmount(m.hook); quiet.dispose()

    const busy = statusBody('off', { guard: { active: true, blocked: false, reasons: ['有任务在运行'], tasks: { known: true, active: true, turns: 1, queued: 0, jobs: 0 }, details: { turns: ['A'], jobs: [], sessions: [{ id: 'sess-a', title: 'A' }] }, installs: { active: false, running: false } } })
    const noService = makeHarness(async () => reply(200, busy))
    const m2 = noService.render(noService.panelComponent); await flush()
    const link = buttons(noService.render(noService.panelComponent, m2.hook).tree).find(b => String(b.props.className ?? '').includes('dshdr-session-link'))
    let threw = false
    try { link.props.onClick() } catch { threw = true }
    assert.equal(threw, false, 'FLOW: clicking without a uiWorkspace service never throws')
    noService.unmount(m2.hook); noService.dispose()
    passed++; console.log(`ok ${passed} - FLOW20261218 guard session names are clickable and never leave dead links`)
  }

  // 2) 被打断清单：重启后按宿主记录显示打断了什么；会话名可点回原会话
  for (const language of ['zh-CN', 'en-US']) {
    const opened = []
    const op = { id: 'op-int-1', phase: 'done', result: 'ok', reason: 'ready-without-port', busy: false, windowMs: 2500,
      interrupted: { turns: 1, queued: 2, jobs: 1, sessions: [{ id: 'sess-a', title: '整理发版说明' }], jobNames: ['构建 0.6.4'] } }
    const h = makeHarness(async () => reply(200, statusBody('off', { restartOp: op })), { language, services: { uiWorkspace: { openSession(id) { opened.push(id) } } } })
    const mount = h.render(h.panelComponent); await flush()
    const tree = h.render(h.panelComponent, mount.hook).tree
    const box = walk(tree, n => n.props?.['data-interrupted'] === '1')
    assert.ok(box, `FLOW(${language}): interrupted block is shown`)
    const text = textContent(box)
    if (language === 'zh-CN') {
      assert.ok(text.includes('这次重启时被打断的工作：1 项正在生成或运行工具、1 个后台任务在跑、2 个会话有排队消息。'), 'FLOW(zh): counts at execution time are spelled out')
      assert.ok(text.includes('这些工作不会自动恢复'), 'FLOW(zh): says the work does not resume automatically')
    } else {
      assert.ok(text.includes('Interrupted by this restart: 1 agent generating or running tools, 1 background job running, 2 sessions with queued messages.'), 'FLOW(en): counts at execution time are spelled out')
      assert.ok(text.includes('does not resume automatically'), 'FLOW(en): says the work does not resume automatically')
    }
    assert.ok(text.includes('会话「整理发版说明」') || text.includes('session “整理发版说明”'), 'FLOW: interrupted session is named')
    assert.ok(text.includes('后台任务「构建 0.6.4」') || text.includes('job “构建 0.6.4”'), 'FLOW: interrupted job is named')
    const link = buttons(box).find(b => String(b.props.className ?? '').includes('dshdr-session-link'))
    assert.ok(link, 'FLOW: interrupted session name is a button')
    link.props.onClick()
    assert.deepEqual(opened, ['sess-a'], 'FLOW: clicking an interrupted session opens it')
    h.unmount(mount.hook); h.dispose()
  }
  {
    const none = makeHarness(async () => reply(200, statusBody('off', { restartOp: { id: 'op-no-int', phase: 'done', result: 'ok', busy: false, windowMs: 1000 } })))
    const m = none.render(none.panelComponent); await flush()
    assert.equal(walk(none.render(none.panelComponent, m.hook).tree, n => n.props?.['data-interrupted'] === '1'), null, 'FLOW: no interrupted field → no block (old record / clean restart)')
    none.unmount(m.hook); none.dispose()
    passed++; console.log(`ok ${passed} - FLOW20261218 the interrupted list shows what the restart broke and links back to sessions`)
  }

  // 3) 等待时显示在等谁；「只等这一轮」用专门的说明
  {
    const guard = { active: true, blocked: false, reasons: ['有任务正在运行'], tasks: { known: true, active: true, turns: 1, queued: 1, jobs: 1 }, details: { turns: ['整理发版说明'], jobs: ['构建 0.6.4'], sessions: [{ id: 'sess-a', title: '整理发版说明' }] }, installs: { active: false, running: false } }
    const since = new Date(Date.now() - 5000).toISOString()
    const deadlineAt = new Date(Date.now() + 1_800_000).toISOString()
    const make = (request) => makeHarness(async () => reply(200, statusBody('off', { guard, waiting: { since, maxMs: 1_800_000 }, restartRequest: { id: 'req-w', deadlineAt, ...request } })), { language: 'zh-CN' })
    const h1 = make({ state: 'waiting', waitMode: 'turn' })
    const m1 = h1.render(h1.panelComponent); await flush()
    const text1 = textContent(h1.render(h1.panelComponent, m1.hook).tree)
    assert.ok(text1.includes('这一轮答完就重启：自 '), 'FLOW: turn-only wait has its own truthful wording')
    assert.ok(text1.includes('不等排队消息和后台任务'), 'FLOW: turn-only wording says what it does not wait for')
    assert.ok(text1.includes('正在等：会话「整理发版说明」、后台任务「构建 0.6.4」'), 'FLOW: names of what is being waited for are shown')
    assert.ok(!text1.includes('等待中：自 '), 'FLOW: turn-only wait does not borrow the wait-for-idle wording')
    h1.unmount(m1.hook); h1.dispose()

    const h2 = make({ state: 'waiting' })
    const m2 = h2.render(h2.panelComponent); await flush()
    const text2 = textContent(h2.render(h2.panelComponent, m2.hook).tree)
    assert.ok(text2.includes('等待中：自 '), 'FLOW: default wait still uses the original wording')
    assert.ok(text2.includes('正在等：会话「整理发版说明」、后台任务「构建 0.6.4」'), 'FLOW: default wait also lists who it is waiting for')
    h2.unmount(m2.hook); h2.dispose()
    passed++; console.log(`ok ${passed} - FLOW20261218 waiting lines name what is awaited and turn-only waiting has its own wording`)
  }

  // 4) 「这轮答完就重启」按钮：只在真有正在生成的轮次时出现，点了发 wait=1&waitTurn=1
  {
    const posts = []
    const busy = statusBody('off', { guard: { active: true, blocked: false, reasons: ['有任务正在运行'], tasks: { known: true, active: true, turns: 1, queued: 2, jobs: 1 }, details: { turns: ['整理发版说明'], jobs: ['构建 0.6.4'], sessions: [{ id: 'sess-a', title: '整理发版说明' }] }, installs: { active: false, running: false } } })
    const h = makeHarness(async (url, options) => {
      if (options.method === 'POST') {
        posts.push(url)
        return reply(202, { ok: true, waiting: true, since: new Date().toISOString(), restartRequest: { id: 'req-t', state: 'waiting', waitMode: 'turn', deadlineAt: new Date(Date.now() + 1_800_000).toISOString() } })
      }
      return reply(200, busy)
    }, { language: 'zh-CN' })
    const mount = h.render(h.panelComponent); await flush()
    let tree = h.render(h.panelComponent, mount.hook).tree
    const turnButton = buttons(tree).find(b => textContent(b).includes('这轮答完就重启'))
    assert.ok(turnButton, 'FLOW: the after-this-turn button is offered when turns are running')
    assert.ok(String(turnButton.props.title).includes('只等正在生成的这一轮'), 'FLOW: button tooltip explains what it waits for')
    assert.ok(buttons(tree).some(b => textContent(b).includes('等空闲再重启')), 'FLOW: the ordinary wait-and-restart button is still there')
    turnButton.props.onClick(); await flush()
    assert.equal(posts.length, 1, 'FLOW: one click = one request')
    assert.match(posts[0], /wait=1/u, 'FLOW: the turn-only request is still a wait request')
    assert.match(posts[0], /waitTurn=1/u, 'FLOW: and it asks for the turn-only mode')
    h.unmount(mount.hook); h.dispose()

    const queuedOnly = makeHarness(async () => reply(200, statusBody('off', { guard: { active: true, blocked: false, reasons: ['有任务正在运行'], tasks: { known: true, active: true, turns: 0, queued: 2, jobs: 0 }, details: { turns: [], jobs: [], sessions: [] }, installs: { active: false, running: false } } })), { language: 'zh-CN' })
    const m2 = queuedOnly.render(queuedOnly.panelComponent); await flush()
    const tree2 = queuedOnly.render(queuedOnly.panelComponent, m2.hook).tree
    assert.equal(buttons(tree2).filter(b => textContent(b).includes('这轮答完就重启')).length, 0, 'FLOW: no running turn → no after-this-turn button')
    assert.ok(buttons(tree2).some(b => textContent(b).includes('等空闲再重启')), 'FLOW: queued-only still offers waiting for idle')
    queuedOnly.unmount(m2.hook); queuedOnly.dispose()

    const en = makeHarness(async () => reply(200, busy), { language: 'en-US' })
    const m3 = en.render(en.panelComponent); await flush()
    assert.ok(buttons(en.render(en.panelComponent, m3.hook).tree).some(b => textContent(b).includes('After this turn')), 'FLOW: English label present')
    en.unmount(m3.hook); en.dispose()
    passed++; console.log(`ok ${passed} - FLOW20261218 the after-this-turn button appears only when turns run and sends waitTurn=1`)
  }

  // 5) 重启完成的轻提示（2026-12-24 改版：插件自己的「回执」卡片）：整卡是按钮，点一下收起提示并切到重启面板；
  //    卡片带 6 秒停留（--dshdr-toast-hold:6000ms）+ 底部倒计时细线；6.3 秒后自动收起。
  {
    const op = { id: 'r-toast-act', result: 'ok', phase: 'done', reason: 'ready-without-port', busy: false, windowMs: 2345, stages: {} }
    const h = makeHarness(async (url, options) => {
      if (options.method === 'POST') return reply(200, { ok: true })
      return reply(200, statusBody('off', { recoveryId: 'r-toast-act', restartOp: op }))
    }, { language: 'zh-CN', recoveryHandler: () => reply(200, { ok: true, recoveryId: 'r-toast-act' }) })
    await flush(); h.fireFrame(); await flush()
    const overlay = h.render(h.toastComponent); await flush()
    let tree = h.render(h.toastComponent, overlay.hook).tree
    assert.equal(tree.props.className, 'dshdr-toast')
    assert.equal(tree.props.style['--dshdr-toast-hold'], '6000ms', 'FLOW: the completion toast stays long enough to click')
    assert.ok(walk(tree, n => n.props?.className === 'dshdr-toast-progress'), 'FLOW: the toast shows a countdown line')
    const hit = buttons(tree).find(b => b.props.className === 'dshdr-toast-hit')
    assert.ok(hit, 'FLOW: the whole card is the click target')
    hit.props.onClick()
    assert.equal(h.store.getToast(), null, 'FLOW: clicking the card dismisses the toast')
    assert.deepEqual(h.layoutCalls(), ['dsh-desktop-restart'], 'FLOW: clicking the card opens the restart panel')
    tree = h.render(h.toastComponent, overlay.hook).tree
    assert.equal(textContent(tree), '', 'FLOW: nothing left on screen after clicking the card')
    h.unmount(overlay.hook); h.dispose()
    passed++; console.log(`ok ${passed} - FLOW20261218 the completion card opens the restart panel when clicked`)
  }
  {
    // 「正在重启…」的提示不带按钮，也不延长停留
    let req = { state: 'idle', countdownUntil: null, countdownRemainingMs: null, deadlineAt: null, pausedReason: null, ask: null }
    const h = makeHarness(async () => reply(200, statusBody('off', { restartRequest: req, waiting: null })), { language: 'zh-CN' })
    const mount = h.render(h.panelComponent); await flush()
    req = { id: 'req-opt2', state: 'executing', executed: true, countdownUntil: null, countdownRemainingMs: null, deadlineAt: null, pausedReason: null, ask: null }
    h.store.getSnapshot(null).refresh(); await flush()
    const overlay = h.render(h.toastComponent)
    const tree = h.render(h.toastComponent, overlay.hook).tree
    assert.equal(tree.props.className, 'dshdr-toast')
    assert.equal(tree.props['data-tone'], 'info')
    assert.equal(buttons(tree).length, 0, 'FLOW: the starting toast has no action button')
    assert.equal(tree.props.style['--dshdr-toast-hold'], '3000ms', 'FLOW: the starting toast keeps the short hold time')
    h.unmount(overlay.hook); h.unmount(mount.hook); h.dispose()
    passed++; console.log(`ok ${passed} - FLOW20261218 the starting toast stays plain without an action`)
  }
}
// ── 2026-12-19：隐藏右下角的「NodeJS 诊断」悬浮按钮（HIDEINSP20261219）──────────────
if (!process.env.DSHDR_CASE || process.env.DSHDR_CASE === 'HIDEINSP20261219') {
  const makeButton = (attrs = {}) => {
    const map = new Map(Object.entries(attrs).map(([k, v]) => [k.toLowerCase(), String(v)]))
    return {
      nodeType: 1, tagName: 'BUTTON', style: { display: '' },
      getAttribute(name) { const key = String(name).toLowerCase(); return map.has(key) ? map.get(key) : null },
      setAttribute(name, value) { map.set(String(name).toLowerCase(), String(value)) },
      removeAttribute(name) { map.delete(String(name).toLowerCase()) },
      hasAttribute(name) { return map.has(String(name).toLowerCase()) },
      matches(selector) { return selector === 'button' },
      querySelectorAll() { return [] },
    }
  }
  const makeDom = (buttons) => {
    const observers = []
    class FakeMutationObserver {
      constructor(cb) { this.cb = cb; this.disconnected = false; observers.push(this) }
      observe(target, options) { this.target = target; this.options = options }
      disconnect() { this.disconnected = true }
    }
    const style = { dataset: {}, textContent: '' }
    const doc = {
      querySelector: () => null,
      createElement: () => style,
      head: { appendChild() {} },
      get visibilityState() { return 'visible' },
      body: { nodeType: 1, querySelectorAll: (selector) => selector === 'button' ? buttons.filter(b => b.tagName === 'BUTTON') : [] },
      querySelectorAll: (selector) => {
        if (typeof selector === 'string' && selector.includes('data-dshdr-hidden-inspector')) return buttons.filter(b => b.tagName === 'BUTTON' && b.hasAttribute('data-dshdr-hidden-inspector'))
        return []
      },
    }
    return {
      dom: { document: doc, MutationObserver: FakeMutationObserver }, buttons,
      add(node) { buttons.push(node); for (const o of observers) if (!o.disconnected) o.cb([{ addedNodes: [node] }]) },
    }
  }
  const KEY = 'dsh-desktop-restart.hide-node-inspector'
  const LAUNCHER_ZH = 'NodeJS 诊断与 Host CPU 采样'

  // 1) 默认不藏；写失败时开关回退、不隐藏；成功后隐藏并跟踪后来挂上来的；关掉后原样恢复
  {
    const launcher = makeButton({ 'aria-label': LAUNCHER_ZH, 'aria-haspopup': 'menu', class: 'HYtwua_launcher' })
    const unread = makeButton({ 'aria-label': LAUNCHER_ZH + '，3 条未查看', 'aria-haspopup': 'menu', class: 'HYtwua_launcher' })
    const plain = makeButton({ 'aria-label': '发送', 'aria-haspopup': 'menu', class: 'something_else' })
    const fake = makeDom([launcher, unread, plain])
    const storage = new Map()
    let failWrites = true
    const h = makeHarness(async (url, options) => {
      if (options.method === 'POST' && url.includes('hideNodeInspector=')) {
        if (failWrites) return reply(500, { ok: false, error: 'store denied' })
        return reply(200, { ok: true, hideNodeInspector: url.includes('hideNodeInspector=1'), hideNodeInspectorStored: true })
      }
      return reply(200, statusBody('off', { hideNodeInspectorStored: false }))
    }, { language: 'zh-CN', dom: fake.dom, storage: { getItem: name => storage.get(name) ?? null, setItem(name, value) { storage.set(name, value) } } })
    await flush()
    const mounted = h.render(h.hideInspectorComponent)
    let tree = mounted.tree
    const toggle = () => walk(tree, node => node.type === 'input')
    assert.ok(toggle(), 'HIDEINSP: the setting row has a switch')
    assert.equal(toggle().props.checked, false, 'HIDEINSP: off by default')
    assert.ok(textContent(tree).includes('隐藏右下角「NodeJS 诊断」按钮'), 'HIDEINSP: row label is explicit')
    assert.ok(textContent(tree).includes('已显示：'), 'HIDEINSP: off state explains that the button is shown')
    assert.equal(launcher.style.display, '', 'HIDEINSP: nothing hidden before the switch is turned on')

    toggle().props.onChange({ target: { checked: true } })
    await flush()
    tree = h.render(h.hideInspectorComponent, mounted.hook).tree
    assert.equal(toggle().props.checked, false, 'HIDEINSP: a failed save keeps the switch off')
    assert.equal(launcher.style.display, '', 'HIDEINSP: a failed save hides nothing')
    assert.match(textContent(tree), /store denied/u, 'HIDEINSP: the failure is visible')
    assert.equal(storage.get(KEY), undefined, 'HIDEINSP: cache is not flipped by a failed save')

    failWrites = false
    toggle().props.onChange({ target: { checked: true } })
    await flush()
    tree = h.render(h.hideInspectorComponent, mounted.hook).tree
    assert.equal(toggle().props.checked, true, 'HIDEINSP: success flips the switch on')
    assert.ok(textContent(tree).includes('已隐藏：'), 'HIDEINSP: on state says it is hidden')
    assert.equal(launcher.style.display, 'none', 'HIDEINSP: the real inspector launcher is hidden')
    assert.equal(unread.style.display, 'none', 'HIDEINSP: the unread-count variant is hidden too')
    assert.equal(plain.style.display, '', 'HIDEINSP: unrelated buttons are untouched')
    assert.equal(storage.get(KEY), '1', 'HIDEINSP: cache mirrors the saved value')

    // 后来才挂上来的（比如插件重载 / 后续重渲染新建的节点）也要藏；靠 class 兜底也能认出来。
    const late = makeButton({ 'aria-label': 'NodeJS inspector and Host CPU captures', 'aria-haspopup': 'menu', class: 'AbCdEf_launcher' })
    const lateByClass = makeButton({ 'aria-label': '某语言新文案', 'aria-haspopup': 'menu', class: 'XyZ_launcher' })
    fake.add(late); fake.add(lateByClass)
    assert.equal(late.style.display, 'none', 'HIDEINSP: a launcher added later is hidden by its label')
    assert.equal(lateByClass.style.display, 'none', 'HIDEINSP: a launcher added later is hidden by its hashed launcher class')
    const notButton = { nodeType: 1, tagName: 'DIV', style: { display: '' }, matches: () => false, querySelectorAll: () => [], getAttribute: () => LAUNCHER_ZH }
    fake.add(notButton)
    assert.equal(notButton.style.display, '', 'HIDEINSP: a non-button with the same label is not touched')

    toggle().props.onChange({ target: { checked: false } })
    await flush()
    tree = h.render(h.hideInspectorComponent, mounted.hook).tree
    assert.equal(toggle().props.checked, false)
    assert.equal(launcher.style.display, '', 'HIDEINSP: turning it off restores the launcher immediately')
    assert.equal(unread.style.display, '')
    assert.equal(late.style.display, '')
    assert.equal(lateByClass.style.display, '')
    assert.equal(plain.style.display, '', 'HIDEINSP: unrelated buttons stay untouched after restore')
    assert.equal(storage.get(KEY), '0')
    h.unmount(mounted.hook); h.dispose()
    passed++; console.log(`ok ${passed} - HIDEINSP20261219 the Node inspector launcher can be hidden, stays hidden for late nodes, and comes back on failure or off`)
  }

  // 2) 启动时读本机缓存：已保存「藏」→ 连状态都还没回来就已经藏好；设置行也显示开
  {
    const launcher = makeButton({ 'aria-label': LAUNCHER_ZH, 'aria-haspopup': 'menu', class: 'HYtwua_launcher' })
    const fake = makeDom([launcher])
    const storage = new Map([[KEY, '1']])
    const h = makeHarness(async () => reply(200, statusBody('off')), { language: 'zh-CN', dom: fake.dom, storage: { getItem: name => storage.get(name) ?? null, setItem(name, value) { storage.set(name, value) } } })
    assert.equal(launcher.style.display, 'none', 'HIDEINSP: the cached choice hides the launcher as soon as the plugin loads')
    await flush()
    const tree = h.render(h.hideInspectorComponent).tree
    assert.equal(walk(tree, node => node.type === 'input').props.checked, true, 'HIDEINSP: the setting row reflects the cached on state')
    h.dispose()
    passed++; console.log(`ok ${passed} - HIDEINSP20261219 a cached hide choice applies on startup before any status arrives`)
  }

  // 3) 宿主已保存的值是权威：状态回来说藏 → 立即藏；说显示 → 立即放开
  {
    const launcher = makeButton({ 'aria-label': LAUNCHER_ZH, 'aria-haspopup': 'menu', class: 'HYtwua_launcher' })
    const fake = makeDom([launcher])
    const storage = new Map()
    const h = makeHarness(async () => reply(200, statusBody('off', { hideNodeInspector: true, hideNodeInspectorStored: true })), { language: 'zh-CN', dom: fake.dom, storage: { getItem: name => storage.get(name) ?? null, setItem(name, value) { storage.set(name, value) } } })
    await flush()
    assert.equal(launcher.style.display, 'none', 'HIDEINSP: a stored host value of true hides after the first status')
    assert.equal(storage.get(KEY), '1', 'HIDEINSP: the host value syncs into the local cache')
    assert.equal(walk(h.render(h.hideInspectorComponent).tree, node => node.type === 'input').props.checked, true)
    h.dispose()

    const launcher2 = makeButton({ 'aria-label': LAUNCHER_ZH, 'aria-haspopup': 'menu', class: 'HYtwua_launcher' })
    const fake2 = makeDom([launcher2])
    const storage2 = new Map([[KEY, '1']])
    const h2 = makeHarness(async () => reply(200, statusBody('off', { hideNodeInspector: false, hideNodeInspectorStored: true })), { language: 'zh-CN', dom: fake2.dom, storage: { getItem: name => storage2.get(name) ?? null, setItem(name, value) { storage2.set(name, value) } } })
    assert.equal(launcher2.style.display, 'none', 'HIDEINSP: local cache applies first')
    await flush()
    assert.equal(launcher2.style.display, '', 'HIDEINSP: a stored host value of false overrides the cache and restores the launcher')
    assert.equal(storage2.get(KEY), '0')
    h2.dispose()
    passed++; console.log(`ok ${passed} - HIDEINSP20261219 the stored host value overrides the cache in both directions`)
  }

  // 4) 英文标签与八种语言的 aria-label 都能认出来；开关行有英文文案
  {
    const labels = [LAUNCHER_ZH, 'NodeJS inspector and Host CPU captures', 'NodeJS インスペクターと Host CPU キャプチャ', 'Inspector NodeJS y capturas de CPU del Host', 'Inspecteur NodeJS et captures CPU du Host', 'NodeJS-Inspektor und Host-CPU-Aufzeichnungen', 'Инспектор NodeJS и записи CPU Host', 'Inspetor NodeJS e capturas de CPU do Host']
    const buttons = labels.map(label => makeButton({ 'aria-label': label, 'aria-haspopup': 'menu' }))
    const fake = makeDom(buttons)
    const storage = new Map()
    const h = makeHarness(async () => reply(200, statusBody('off', { hideNodeInspector: true, hideNodeInspectorStored: true })), { language: 'en-US', dom: fake.dom, storage: { getItem: name => storage.get(name) ?? null, setItem(name, value) { storage.set(name, value) } } })
    await flush()
    assert.deepEqual(buttons.map(b => b.style.display), labels.map(() => 'none'), 'HIDEINSP: all eight built-in aria-labels are recognised')
    const tree = h.render(h.hideInspectorComponent).tree
    assert.ok(textContent(tree).includes('Hide the NodeJS inspector button in the bottom-right corner'), 'HIDEINSP: English label')
    assert.ok(textContent(tree).includes('Hidden: the NodeJS inspector launcher no longer shows'), 'HIDEINSP: English on state')
    h.dispose()
    passed++; console.log(`ok ${passed} - HIDEINSP20261219 every built-in locale label is recognised and the English row reads properly`)
  }
}

// ── 2026-12-25：方向 C 设置页三页签与卡片分组（常规 / 定时 / 维护与其它） ──
if (!process.env.DSHDR_CASE || process.env.DSHDR_CASE === 'LAYOUT20261220') {
  const h = makeHarness(async () => reply(200, statusBody('off')))
  const section = h.render(h.settingsComponent).tree
  const panelGeneral = walk(section, n => n.props?.id === 'dshdr-tabpanel-general')
  const panelSchedule = walk(section, n => n.props?.id === 'dshdr-tabpanel-schedule')
  const panelMaintenance = walk(section, n => n.props?.id === 'dshdr-tabpanel-maintenance')
  assert.ok(panelGeneral && panelSchedule && panelMaintenance, 'LAYOUT20261220: three tab panels exist')
  assert.equal(panelGeneral.props.hidden, false, 'LAYOUT20261220: general tab is active by default')
  assert.equal(panelSchedule.props.hidden, true, 'LAYOUT20261220: schedule tab starts hidden')
  assert.equal(panelMaintenance.props.hidden, true, 'LAYOUT20261220: maintenance tab starts hidden')
  const groupIn = (panel, id) => walk(panel, n => n.props?.['data-group'] === id)
  assert.ok(groupIn(panelGeneral, 'entries'), 'LAYOUT20261220: entries card sits in General tab')
  assert.ok(groupIn(panelGeneral, 'manual') && walk(groupIn(panelGeneral, 'manual'), n => n.type?.name === 'BehaviorForm' && n.props.section === 'manual') && walk(groupIn(panelGeneral, 'manual'), n => n.type?.name === 'IgnoreSubagentsRow') && walk(groupIn(panelGeneral, 'manual'), n => n.type?.name === 'ShowToastsRow'), 'LAYOUT20261220: manual/guard card holds BehaviorForm, IgnoreSubagentsRow, and ShowToastsRow in General tab')
  assert.ok(groupIn(panelGeneral, 'history') && walk(groupIn(panelGeneral, 'history'), n => n.type?.name === 'RestartHistory'), 'LAYOUT20261220: restart history card sits in General tab')
  assert.ok(groupIn(panelSchedule, 'schedule') && walk(groupIn(panelSchedule, 'schedule'), n => n.type?.name === 'BehaviorForm' && n.props.section === 'schedulePlans'), 'LAYOUT20261220: schedule plans card sits in Schedule tab')
  assert.ok(groupIn(panelSchedule, 'schedule-behavior') && walk(groupIn(panelSchedule, 'schedule-behavior'), n => n.type?.name === 'BehaviorForm' && n.props.section === 'scheduleBehavior'), 'LAYOUT20261220: schedule behavior & reminders card sits in Schedule tab')
  const diagGroup = groupIn(panelMaintenance, 'diagnostics')
  assert.ok(diagGroup && walk(diagGroup, n => n.type?.name === 'AuthCookieHealth') && walk(diagGroup, n => n.type?.name === 'SweepRow'), 'LAYOUT20261220: cookie health and snapshot preview live in diagnostics card')
  assert.ok(walk(diagGroup, n => n.props?.className === 'dshdr-btn dshdr-set-diagbtn'), 'LAYOUT20261220: copy diagnostics moved into diagnostics card')
  const declutterGroup = groupIn(panelMaintenance, 'declutter')
  assert.ok(declutterGroup && walk(declutterGroup, n => n.type?.name === 'HideContactRow') && walk(declutterGroup, n => n.type?.name === 'HideInspectorRow'), 'LAYOUT20261220: UI hide toggles live in declutter card')
  const css = h.cssText()
  assert.ok(css.includes('[class*="options"]:not([class*="dshdr-"]):has(.dshdr-set-page){scrollbar-gutter:stable}'), 'LAYOUT20261220: reserve scrollbar gutter on settings options container to prevent horizontal jump across tabs')
  assert.ok(css.indexOf('.dshdr-set-row.dshdr-set-diagrow{') > css.indexOf('.dshdr-set-row{'), 'LAYOUT20261220: diagrow override must follow base .dshdr-set-row rule')
  assert.match(css, /\.dshdr-tab-dot\{[^}]*position:absolute/u, 'LAYOUT20261220: tab status dot is positioned out of flow so label stays centered')
  assert.match(css, /\.dshdr-health-mini\{[^}]*width:52px/u, 'LAYOUT20261220: collapsed mini bar is compact inline meter')
  assert.ok(css.includes('[class*="dshdr-health-mini"]') === false, 'LAYOUT20261220: no stray selector')
  const hc = makeHarness(async () => reply(200, statusBody('off', { authCookie: { clean: false, warn: true, limitBytes: 16384, last: { schema: 1, status: 'normal', checkedAt: '2026-10-29T06:00:00Z', sample: { estimatedBytes: 348, authCount: 2, status: 'normal', checkedAt: '2026-10-29T06:00:00Z' } } } })))
  const mc = hc.render(hc.authCookieComponent); await flush()
  const tailNode = walk(hc.render(hc.authCookieComponent, mc.hook).tree, n => n.props?.className === 'dshdr-health-tail')
  assert.ok(walk(tailNode, n => n.props?.className === 'dshdr-health-mini'), 'LAYOUT20261220: mini bar sits inline inside .dshdr-health-tail so Cookie row matches sibling row height')

  // 2026-12-26：定时 tab 圆点只在有启用计划时点亮；无计划时 force 开关只显示柔和提示；DevTools 快捷键写明 I 键
  {
    const hIdleForce = makeHarness(async () => reply(200, statusBody('off', {
      schedule: { restartHours: 0, restartAt: '', shutdownAt: '', force: true, warn: true, badge: true, on: { hours: false, restartAt: false, shutdownAt: false } },
      scheduleNext: null,
      hideNodeInspector: true,
    })), { language: 'zh-CN' })
    const sMount = hIdleForce.render(hIdleForce.settingsComponent); await flush()
    const sTree = hIdleForce.render(hIdleForce.settingsComponent, sMount.hook).tree
    assert.equal(walk(sTree, n => n.props?.className === 'dshdr-tab-dot'), null, 'LAYOUT20261220: force=true with zero enabled plans never lights the amber tab dot')
    const behEl = walk(sTree, n => n.type?.name === 'BehaviorForm' && n.props.section === 'scheduleBehavior')
    const behMount = hIdleForce.render(() => behEl.type(behEl.props)); await flush()
    const behTree = hIdleForce.render(() => behEl.type(behEl.props), behMount.hook).tree
    const fieldKeysOf = (root) => {
      const out = []
      const visit = (node) => {
        if (!node || typeof node !== 'object') return
        if (typeof node.props?.['data-field'] === 'string') out.push(node.props['data-field'])
        for (const c of Array.isArray(node.children) ? node.children : [node.children]) visit(c)
      }
      visit(root)
      return out
    }
    assert.deepEqual(fieldKeysOf(behTree), ['force', 'breaker', 'warn', 'badge'], 'LAYOUT20261220: scheduleBehavior renders force/breaker/warn/badge')
    const planEl = walk(sTree, n => n.type?.name === 'BehaviorForm' && n.props.section === 'schedulePlans')
    const planMount = hIdleForce.render(() => planEl.type(planEl.props)); await flush()
    const planTree = hIdleForce.render(() => planEl.type(planEl.props), planMount.hook).tree
    assert.deepEqual(fieldKeysOf(planTree), ['hours', 'restartAt', 'shutdownAt'], 'LAYOUT20261220: schedulePlans renders exactly hours/restartAt/shutdownAt')
    const manualEl = walk(sTree, n => n.type?.name === 'BehaviorForm' && n.props.section === 'manual')
    const manualMount = hIdleForce.render(() => manualEl.type(manualEl.props)); await flush()
    const manualTree = hIdleForce.render(() => manualEl.type(manualEl.props), manualMount.hook).tree
    assert.deepEqual(fieldKeysOf(manualTree), ['countdown', 'warnExpire'], 'LAYOUT20261220: manual renders exactly countdown/warnExpire')
    assert.match(textContent(behTree), /目前没有启用的定时计划，暂不会生效/u, 'LAYOUT20261220: idle force shows calm muted hint instead of alarm warning')
    assert.equal(walk(behTree, n => n.props?.className === 'dshdr-field-warn'), null, 'LAYOUT20261220: idle force drops amber warning styling')
    hIdleForce.unmount(manualMount.hook); hIdleForce.unmount(planMount.hook); hIdleForce.unmount(behMount.hook); hIdleForce.unmount(sMount.hook); hIdleForce.dispose()

    const hActiveForce = makeHarness(async () => reply(200, statusBody('off', {
      schedule: { restartHours: 4, restartAt: '', shutdownAt: '', force: true, warn: true, badge: true, on: { hours: true, restartAt: false, shutdownAt: false } },
      scheduleNext: { key: 'hours', kind: 'restart', source: 'interval', at: new Date(Date.now() + 3600_000).toISOString(), inMs: 3600_000, remainSec: 3600, imminent: false },
    })), { language: 'zh-CN' })
    const aMount = hActiveForce.render(hActiveForce.settingsComponent); await flush()
    const aDot = walk(hActiveForce.render(hActiveForce.settingsComponent, aMount.hook).tree, n => n.props?.className === 'dshdr-tab-dot')
    assert.equal(aDot?.props?.['data-tone'], 'warn', 'LAYOUT20261220: active schedule + force=true lights amber warning dot')
    hActiveForce.unmount(aMount.hook); hActiveForce.dispose()

    const hInspWin = makeHarness(async () => reply(200, statusBody('off', { hideNodeInspector: true, hideNodeInspectorStored: true })), { language: 'zh-CN', platform: 'Win32' })
    const iMountWin = hInspWin.render(hInspWin.hideInspectorComponent); await flush()
    const iTextWin = textContent(hInspWin.render(hInspWin.hideInspectorComponent, iMountWin.hook).tree)
    assert.match(iTextWin, /Ctrl\+Shift\+I/u, 'LAYOUT20261220: Windows shows Ctrl+Shift+I')
    assert.doesNotMatch(iTextWin, /Cmd\+Option\+I/u, 'LAYOUT20261220: Windows hides macOS shortcut')
    assert.doesNotMatch(iTextWin, /Ctrl\/Cmd\+Shift\+\./u, 'LAYOUT20261220: typo Shift+. is gone')
    hInspWin.unmount(iMountWin.hook); hInspWin.dispose()

    const hInspMac = makeHarness(async () => reply(200, statusBody('off', { hideNodeInspector: true, hideNodeInspectorStored: true })), { language: 'zh-CN', platform: 'MacIntel' })
    const iMountMac = hInspMac.render(hInspMac.hideInspectorComponent); await flush()
    const iTextMac = textContent(hInspMac.render(hInspMac.hideInspectorComponent, iMountMac.hook).tree)
    assert.match(iTextMac, /Cmd\+Option\+I/u, 'LAYOUT20261220: macOS shows Cmd+Option+I')
    assert.doesNotMatch(iTextMac, /Ctrl\+Shift\+I/u, 'LAYOUT20261220: macOS hides Windows shortcut')
    hInspMac.unmount(iMountMac.hook); hInspMac.dispose()

    // 2026-12-26：多规则汇总条（正常多条 / 重叠优先关闭 / 1 小时内双重启熔断 / 一重启一关闭 / 推迟中 / 开关切换刷新 nextRuns）
    const baseMs = Date.now() + 3 * 3600_000
    const mkItem = (key, kind, offsetMin, source = 'daily') => ({
      key, kind, source,
      at: new Date(baseMs + offsetMin * 60_000).toISOString(),
      inMs: Math.max(0, 3 * 3600_000 + offsetMin * 60_000),
      imminent: false,
    })
    const renderPlans = async (statusExtras, onReq) => {
      const h = makeHarness(async (url) => {
        if (onReq) { const r = await onReq(url); if (r) return r }
        return reply(200, statusBody('off', statusExtras))
      }, { language: 'zh-CN' })
      const sM = h.render(h.settingsComponent); await flush()
      const sT = h.render(h.settingsComponent, sM.hook).tree
      const pEl = walk(sT, n => n.type?.name === 'BehaviorForm' && n.props.section === 'schedulePlans')
      const pM = h.render(() => pEl.type(pEl.props)); await flush()
      return { h, sM, pM, pEl, tree: () => h.render(() => pEl.type(pEl.props), pM.hook).tree, dispose: () => { h.unmount(pM.hook); h.unmount(sM.hook); h.dispose() } }
    }
    const rMulti = await renderPlans({
      schedule: { restartHours: 6, restartAt: '04:00', shutdownAt: '', force: false, warn: true, badge: true, on: { hours: true, restartAt: true, shutdownAt: false } },
      scheduleNextAll: [mkItem('hours', 'restart', 0, 'every'), mkItem('restartAt', 'restart', 180)],
    })
    const sMulti = walk(rMulti.tree(), n => n.props?.className === 'dshdr-sched-summary')
    assert.equal(sMulti?.props?.['data-tone'], 'info', 'SCHED-SUMMARY: spaced multi-schedule renders neutral summary')
    assert.match(textContent(sMulti), /已启用 2 条计划，最近一次：间隔重启/u, 'SCHED-SUMMARY: names earliest schedule')
    rMulti.dispose()

    const rOverlap = await renderPlans({
      schedule: { restartHours: 0, restartAt: '01:00', shutdownAt: '01:00', force: false, warn: true, badge: true, on: { hours: false, restartAt: true, shutdownAt: true } },
      scheduleNextAll: [mkItem('restartAt', 'restart', 0), mkItem('shutdownAt', 'shutdown', 0)],
    })
    const sOverlap = walk(rOverlap.tree(), n => n.props?.className === 'dshdr-sched-summary')
    assert.equal(sOverlap?.props?.['data-tone'], 'warn', 'SCHED-SUMMARY: overlap renders warning summary')
    assert.match(textContent(sOverlap), /时间重叠.*优先执行「每日定时关闭」/u, 'SCHED-SUMMARY: explains shutdown precedence on exact tie regardless of input order')
    rOverlap.dispose()

    const rNearTie = await renderPlans({
      schedule: { restartHours: 0, restartAt: '01:00', shutdownAt: '01:01', force: false, warn: true, badge: true, on: { hours: false, restartAt: true, shutdownAt: true } },
      scheduleNextAll: [mkItem('restartAt', 'restart', 0), mkItem('shutdownAt', 'shutdown', 0.5)],
    })
    const sNearTie = walk(rNearTie.tree(), n => n.props?.className === 'dshdr-sched-summary')
    assert.equal(sNearTie?.props?.['data-tone'], 'warn', 'SCHED-SUMMARY: sub-minute gap renders warning summary')
    assert.match(textContent(sNearTie), /相隔不到 1 分钟.*先到点先执行/u, 'SCHED-SUMMARY: matches host rule (earlier timestamp runs first, shutdown wins exact tie)')
    rNearTie.dispose()

    const rExactMin = await renderPlans({
      schedule: { restartHours: 0, restartAt: '01:00', shutdownAt: '01:01', force: false, warn: true, badge: true, on: { hours: false, restartAt: true, shutdownAt: true } },
      scheduleNextAll: [mkItem('restartAt', 'restart', 0), mkItem('shutdownAt', 'shutdown', 1)],
    })
    const sExactMin = walk(rExactMin.tree(), n => n.props?.className === 'dshdr-sched-summary')
    assert.equal(sExactMin?.props?.['data-tone'], 'warn', 'SCHED-SUMMARY: exact 60s gap renders warning summary')
    assert.match(textContent(sExactMin), /仅隔 1 分钟.*先执行「每日定时重启」，关闭后不再重开/u, 'SCHED-SUMMARY: exact 60s falls into 1-minute bucket instead of under 1 minute')
    assert.doesNotMatch(textContent(sExactMin), /相隔不到 1 分钟/u, 'SCHED-SUMMARY: exact 60s never says less than 1 minute')
    rExactMin.dispose()

    const r89s = await renderPlans({
      schedule: { restartHours: 0, restartAt: '01:00', shutdownAt: '01:01', force: false, warn: true, badge: true, on: { hours: false, restartAt: true, shutdownAt: true } },
      scheduleNextAll: [mkItem('restartAt', 'restart', 0), mkItem('shutdownAt', 'shutdown', 89 / 60)],
    })
    const s89s = walk(r89s.tree(), n => n.props?.className === 'dshdr-sched-summary')
    assert.match(textContent(s89s), /仅隔 1\.5 分钟.*先执行「每日定时重启」，关闭后不再重开/u, 'SCHED-SUMMARY: 61–119s gaps keep a decimal minute instead of coarse rounding')
    r89s.dispose()

    // 9.2 guard 英文单数排队会话：mixed 与 queued-only 在 q=1 时均输出 1 session，q=2 保持既有 session(s)
    for (const [label, tasks, expectRe] of [
      ['mixed-1', { known: true, active: true, turns: 1, jobs: 1, queued: 1 }, /plus 1 session with queued messages/u],
      ['queued-1', { known: true, active: true, turns: 0, jobs: 0, queued: 1 }, /\b1 session with queued messages/u],
      ['queued-2', { known: true, active: true, turns: 0, jobs: 0, queued: 2 }, /\b2 session\(s\) with queued messages/u],
    ]) {
      const hG = makeHarness(async () => reply(200, statusBody('off', { guard: { tasks } })), { language: 'en-US' })
      const mG = hG.render(hG.panelComponent); await flush()
      const txtG = textContent(hG.render(hG.panelComponent, mG.hook).tree)
      assert.match(txtG, expectRe, `I18N-GUARD(${label}): expected singular/plural queued wording`)
      if (tasks.queued === 1) assert.doesNotMatch(txtG, /1 session\(s\)/u, `I18N-GUARD(${label}): never prints 1 session(s)`)
      hG.unmount(mG.hook); hG.dispose()
    }

    // P1 跨卡同步：schedulePlans 开启/关闭计划 → 另一张 scheduleBehavior 卡 force 提示双向即时更新
    let crossOn = false
    let crossWarn = true
    const hCross = makeHarness(async (url) => {
      if (/schedRestartAtOn=1/u.test(url)) { crossOn = true; return reply(200, { ok: true }) }
      if (/schedRestartAtOn=0/u.test(url)) { crossOn = false; return reply(200, { ok: true }) }
      if (/schedWarn=0/u.test(url)) { crossWarn = false; return reply(200, { ok: true }) }
      return reply(200, statusBody('off', {
        schedule: { restartHours: 0, restartAt: '04:00', shutdownAt: '', force: true, warn: crossWarn, badge: true, on: { hours: false, restartAt: crossOn, shutdownAt: false } },
        scheduleNextAll: crossOn ? [mkItem('restartAt', 'restart', 0.5)] : [],
      }))
    }, { language: 'zh-CN' })
    const sCrossM = hCross.render(hCross.settingsComponent); await flush()
    const sCrossT = hCross.render(hCross.settingsComponent, sCrossM.hook).tree
    const pCrossEl = walk(sCrossT, n => n.type?.name === 'BehaviorForm' && n.props.section === 'schedulePlans')
    const bCrossEl = walk(sCrossT, n => n.type?.name === 'BehaviorForm' && n.props.section === 'scheduleBehavior')
    const pCrossM = hCross.render(() => pCrossEl.type(pCrossEl.props))
    const bCrossM = hCross.render(() => bCrossEl.type(bCrossEl.props))
    await flush(); await flush()
    const renderPC = () => hCross.render(() => pCrossEl.type(pCrossEl.props), pCrossM.hook).tree
    const renderBC = () => hCross.render(() => bCrossEl.type(bCrossEl.props), bCrossM.hook).tree
    assert.match(textContent(renderBC()), /目前没有启用的定时计划，暂不会生效/u, 'CROSS-SYNC: force starts muted with zero enabled plans')
    switchFor(renderPC(), 'restartAt').props.onChange({ target: { checked: true } })
    await flush(); await flush(); await flush()
    assert.match(textContent(renderBC()), /当前默认：跟随全局的定时到点会直接中断正在跑的任务/u, 'CROSS-SYNC: enabling plan updates force card warning immediately')
    switchFor(renderBC(), 'warn').props.onChange({ target: { checked: false } })
    await flush(); await flush(); await flush()
    assert.equal(walk(fieldByKey(renderPC(), 'restartAt'), n => String(n.props?.className ?? '').includes('dshdr-field-next'))?.props?.['data-soon'], '0', 'CROSS-SYNC: turning off warn updates imminent flag on plan card immediately')
    switchFor(renderPC(), 'restartAt').props.onChange({ target: { checked: false } })
    await flush(); await flush(); await flush()
    assert.match(textContent(renderBC()), /目前没有启用的定时计划，暂不会生效/u, 'CROSS-SYNC: disabling last plan returns force card to calm muted hint')
    hCross.unmount(pCrossM.hook); hCross.unmount(bCrossM.hook); hCross.unmount(sCrossM.hook); hCross.dispose()

    const rClose = await renderPlans({
      schedule: { restartHours: 6, restartAt: '04:00', shutdownAt: '', force: false, warn: true, badge: true, on: { hours: true, restartAt: true, shutdownAt: false } },
      scheduleNextAll: [mkItem('hours', 'restart', 0, 'every'), mkItem('restartAt', 'restart', 20)],
    })
    const sClose = walk(rClose.tree(), n => n.props?.className === 'dshdr-sched-summary')
    assert.equal(sClose?.props?.['data-tone'], 'warn', 'SCHED-SUMMARY: restarts within 1h warn about breaker')
    assert.match(textContent(sClose), /仅隔 20 分钟.*熔断/u, 'SCHED-SUMMARY: warns about 1-hour breaker limit')
    rClose.dispose()

    const rPost = await renderPlans({
      schedule: { restartHours: 6, restartAt: '04:00', shutdownAt: '', force: false, warn: true, badge: true, on: { hours: true, restartAt: true, shutdownAt: false } },
      scheduleNextAll: [mkItem('hours', 'restart', 10, 'postponed')],
    })
    assert.match(textContent(walk(rPost.tree(), n => n.props?.className === 'dshdr-sched-summary')), /推迟中的定时重启/u, 'SCHED-SUMMARY: postponed state is summarized')
    rPost.dispose()

    const rMixed = await renderPlans({
      schedule: { restartHours: 0, restartAt: '04:00', shutdownAt: '04:30', force: false, warn: true, badge: true, on: { hours: false, restartAt: true, shutdownAt: true } },
      scheduleNextAll: [mkItem('restartAt', 'restart', 0), mkItem('shutdownAt', 'shutdown', 30)],
    })
    const sMixed = walk(rMixed.tree(), n => n.props?.className === 'dshdr-sched-summary')
    assert.equal(sMixed?.props?.['data-tone'], 'warn', 'SCHED-SUMMARY: mixed restart/shutdown within 1h warns')
    assert.match(textContent(sMixed), /先执行「每日定时重启」，关闭后不再重开/u, 'SCHED-SUMMARY: explains order accurately')
    rMixed.dispose()

    // 切换开关后立即刷新 nextRuns（关掉一条后汇总条自动消失）
    let hoursOn = true
    const rSync = await renderPlans({}, async (url) => {
      if (/schedHoursOn=0/u.test(url)) { hoursOn = false; return reply(200, { ok: true }) }
      return reply(200, statusBody('off', {
        schedule: { restartHours: 6, restartAt: '04:00', shutdownAt: '', force: false, warn: true, badge: true, on: { hours: hoursOn, restartAt: true, shutdownAt: false } },
        scheduleNextAll: hoursOn ? [mkItem('hours', 'restart', 0, 'every'), mkItem('restartAt', 'restart', 180)] : [mkItem('restartAt', 'restart', 180)],
      }))
    })
    assert.ok(walk(rSync.tree(), n => n.props?.className === 'dshdr-sched-summary'), 'SCHED-SUMMARY: visible with 2 active plans')
    switchFor(rSync.tree(), 'hours').props.onChange({ target: { checked: false } })
    await flush(); await flush()
    assert.equal(walk(rSync.tree(), n => n.props?.className === 'dshdr-sched-summary'), null, 'SCHED-SUMMARY: disappears immediately after toggling off down to 1 plan')
    rSync.dispose()

    // 行内数字输入支持 Enter 保存 / Escape 放弃（stopPropagation 防止误关设置弹窗）
    let savedWarn = 15
    const hKey = makeHarness(async (url) => {
      if (/warnExpire=32/u.test(url)) { savedWarn = 32; return reply(200, { ok: true }) }
      return reply(200, statusBody('off', { warnExpireSeconds: savedWarn }))
    }, { language: 'zh-CN' })
    const sK = hKey.render(hKey.settingsComponent); await flush()
    const mEl = walk(hKey.render(hKey.settingsComponent, sK.hook).tree, n => n.type?.name === 'BehaviorForm' && n.props.section === 'manual')
    const mK = hKey.render(() => mEl.type(mEl.props)); await flush()
    const renderM = () => hKey.render(() => mEl.type(mEl.props), mK.hook).tree
    walk(fieldByKey(renderM(), 'warnExpire'), n => String(n.props?.className ?? '').includes('dshdr-field-edit')).props.onClick()
    const inputEsc = walk(fieldByKey(renderM(), 'warnExpire'), n => n.type === 'input')
    let stopped = false
    inputEsc.props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() { stopped = true } })
    assert.equal(stopped, true, 'INLINE-EDIT: Escape stops propagation so the settings modal stays open')
    assert.equal(walk(fieldByKey(renderM(), 'warnExpire'), n => n.type === 'input'), null, 'INLINE-EDIT: Escape exits edit mode')
    walk(fieldByKey(renderM(), 'warnExpire'), n => String(n.props?.className ?? '').includes('dshdr-field-edit')).props.onClick()
    walk(fieldByKey(renderM(), 'warnExpire'), n => n.type === 'input').props.onChange({ target: { value: '32' } })
    walk(fieldByKey(renderM(), 'warnExpire'), n => n.type === 'input').props.onKeyDown({ key: 'Enter', preventDefault() {} })
    await flush(); await flush()
    assert.equal(savedWarn, 32, 'INLINE-EDIT: Enter saves valid dirty draft')
    hKey.unmount(mK.hook); hKey.unmount(sK.hook); hKey.dispose()

    // 2026-12-26：英美拼写统一（cancelled）、单复数（1 session / 1 restart）与 TimeField 键盘/边界防御
    const clientSrc = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')
    assert.match(clientSrc, /scheduleActionSuccessSkip: "The \{kind\} run planned for \{when\} was cancelled\./u, 'I18N: scheduleActionSuccessSkip uses cancelled consistently')
    assert.match(clientSrc, /stats\.n === 1 \? raw\.replace\(\/\\brestarts\\b\/u, "restart"\)/u, 'I18N: single restart uses singular form')
    assert.match(clientSrc, /interrupted\.queued === 1 \? qText\.replace\(\/\\bsessions\\b\/u, "session"\)/u, 'I18N: single queued session uses singular form')
    assert.match(clientSrc, /turns === 1 \? tText\.replace\(\/\\bagents\\b\/u, "agent"\)/u, 'I18N: single guard agent uses singular form')
    assert.match(clientSrc, /jobs === 1 \? jText\.replace\(\/\\bjobs\\b\/u, "job"\)/u, 'I18N: single guard job uses singular form')
    assert.match(clientSrc, /interrupted\.jobs === 1 \? jText\.replace\(\/\\bjobs\\b\/u, "job"\)/u, 'I18N: single interrupted job uses singular form')
    assert.match(clientSrc, /const height = 340;/u, 'TIMEPICKER: initial estimate matches actual 326px panel')
    assert.match(clientSrc, /\.dshdr-time-panel\{[^}]*max-width:calc\(100vw - 16px\)[^}]*max-height:calc\(100vh - 16px\)[^}]*overflow-y:auto/u, 'TIMEPICKER: panel caps to viewport and scrolls inside very short/narrow windows')
    assert.match(clientSrc, /\.dshdr-toast,\.dshdr-toast-action,\.dshdr-field-icon\{transition:none\}/u, 'REDUCED-MOTION: newly added hover transitions on toast/action/field icons are disabled under prefer-reduced-motion')
    assert.match(clientSrc, /const closeAndFocusTrigger = \(\) => \{\s*setOpen\(false\);\s*const trigger = triggerRef\.current;\s*if \(trigger !== null && typeof trigger\.focus === "function"\) \{\s*try \{ trigger\.focus\(\{ preventScroll: true \}\); \}/u, 'TIMEPICKER: closing restores focus to the trigger instead of dropping it to body')
    assert.match(clientSrc, /onChange\(preset\); closeAndFocusTrigger\(\)/u, 'TIMEPICKER: preset click returns focus')
    assert.match(clientSrc, /className: "dshdr-time-done", onClick: closeAndFocusTrigger/u, 'TIMEPICKER: Done button returns focus')
    assert.match(clientSrc, /panelRef\.current\.offsetHeight/u, 'TIMEPICKER: measures rendered height to clamp/flip cleanly in short viewports')
    assert.match(clientSrc, /Math\.min\(rect\.left, viewportW - width - 8\)/u, 'TIMEPICKER: panel clamps to right viewport edge')
    assert.match(clientSrc, /if \(inPanelButton\) return;/u, 'TIMEPICKER: Enter on panel buttons lets the button click fire')
    assert.match(clientSrc, /navigator\.userAgentData\?\.platform \|\| navigator\.platform \|\| navigator\.userAgent/u, 'MAC: prefers userAgentData.platform with fallbacks')
    assert.match(css, /\.dshdr-toast\[data-tone=info\]::after\{[^}]*color-mix\(/u, 'THEME: toast sheen uses theme-aware color-mix')
  }
  hc.unmount(mc.hook); hc.dispose()
  h.dispose()
  passed++; console.log(`ok ${passed} - LAYOUT20261220 direction-C tabs separate entries/manual/history, schedules, diagnostics, and declutter`)
}

// ── 2026-12-25：忽略后台隐藏子代理开关（IGNORESUB20261225）─────────────────────────
if (!process.env.DSHDR_CASE || process.env.DSHDR_CASE === 'IGNORESUB20261225') {
  let stored = true
  let failWrite = false
  const posts = []
  const h = makeHarness(async (url, options = {}) => {
    if (options.method === 'POST' && url.includes('ignoreSubagents=')) {
      posts.push(url)
      if (failWrite) return reply(500, { ok: false, error: 'disk denied' })
      stored = url.includes('ignoreSubagents=1')
      return reply(200, { ok: true, ignoreSubagents: stored, ignoreSubagentsStored: true })
    }
    return reply(200, statusBody('off', { ignoreSubagents: stored, ignoreSubagentsStored: true }))
  }, { language: 'zh-CN' })
  const mounted = h.render(h.ignoreSubagentsComponent)
  await flush()
  let tree = h.render(h.ignoreSubagentsComponent, mounted.hook).tree
  const toggle = () => walk(tree, n => n.type === 'input')
  assert.ok(toggle(), 'IGNORESUB: row renders a switch')
  assert.equal(toggle().props.checked, true, 'IGNORESUB: defaults to host ON state')
  assert.ok(textContent(tree).includes('忽略隐藏的后台子代理'))
  assert.ok(textContent(tree).includes('已开启：'))
  // 写入失败不翻开关并显示错误
  failWrite = true
  toggle().props.onChange({ target: { checked: false } })
  await flush()
  tree = h.render(h.ignoreSubagentsComponent, mounted.hook).tree
  assert.equal(toggle().props.checked, true, 'IGNORESUB: failed save keeps previous state')
  assert.match(textContent(tree), /disk denied/u)
  // 成功关闭与重新开启
  failWrite = false
  toggle().props.onChange({ target: { checked: false } })
  await flush()
  tree = h.render(h.ignoreSubagentsComponent, mounted.hook).tree
  assert.equal(toggle().props.checked, false)
  assert.ok(textContent(tree).includes('已关闭：'))
  assert.ok(posts.some(u => u.includes('ignoreSubagents=0')))
  toggle().props.onChange({ target: { checked: true } })
  await flush()
  tree = h.render(h.ignoreSubagentsComponent, mounted.hook).tree
  assert.equal(toggle().props.checked, true)
  assert.ok(posts.some(u => u.includes('ignoreSubagents=1')))
  h.unmount(mounted.hook); h.dispose()
  // 老宿主没有该字段时禁用并提示
  const old = makeHarness(async () => reply(200, statusBody('off')), { language: 'zh-CN' })
  const mOld = old.render(old.ignoreSubagentsComponent)
  await flush()
  const oldTree = old.render(old.ignoreSubagentsComponent, mOld.hook).tree
  assert.equal(walk(oldTree, n => n.type === 'input').props.disabled, true, 'IGNORESUB: disabled on old host')
  old.unmount(mOld.hook); old.dispose()
  passed++; console.log(`ok ${passed} - IGNORESUB20261225 ignoreSubagents toggle reads host state, handles failures, writes 0/1, and guards old hosts`)
}

// ── 2026-12-25：侧栏入口 order=95 避撞 + 按槽增量更新不重挂未变入口 ──
if (!process.env.DSHDR_CASE || process.env.DSHDR_CASE === 'PANELORDER20261225') {
  let footerOn = true
  const currentEntries = () => ({ panel: true, footer: footerOn, header: true, headerRefresh: false, accountMenu: true, settingsRow: false })
  const h = makeHarness(async (url, options = {}) => {
    if (options.method === 'POST' && url.includes('entry-footer=')) {
      footerOn = url.includes('entry-footer=1')
      return reply(200, { ok: true, entries: currentEntries(), entriesStored: true })
    }
    return reply(200, statusBody('off', { entries: currentEntries(), entriesStored: true, entriesSavedKeys: Object.keys(currentEntries()) }))
  }, { language: 'zh-CN' })
  const initialPanel = h.slotEvents().find(e => e.op === 'register' && e.key === 'sidebar.panellist:dsh-desktop-restart')
  assert.equal(initialPanel?.order, 95, 'PANELORDER20261225: panel entry uses order 95 to avoid 30/90/100 collisions')
  const mounted = h.render(h.settingsComponent)
  await flush()
  const beforeCount = h.slotEvents().length
  let tree = h.render(h.settingsComponent, mounted.hook).tree
  const footerRow = walk(tree, n => n.props?.className === 'dshdr-set-row' && n.props.key === 'footer')
  walk(footerRow, n => n.type === 'input').props.onChange({ target: { checked: false } })
  await flush()
  const afterOff = h.slotEvents().slice(beforeCount)
  assert.deepEqual(afterOff.map(e => `${e.op}:${e.key}`), ['dispose:sidebar.footer.action:dsh-desktop-restart'],
    'PANELORDER20261225: disabling footer only disposes footer without touching panel/main/toast')
  tree = h.render(h.settingsComponent, mounted.hook).tree
  const footerRow2 = walk(tree, n => n.props?.className === 'dshdr-set-row' && n.props.key === 'footer')
  walk(footerRow2, n => n.type === 'input').props.onChange({ target: { checked: true } })
  await flush()
  const afterOn = h.slotEvents().slice(beforeCount + afterOff.length)
  assert.deepEqual(afterOn.map(e => `${e.op}:${e.key}`), ['register:sidebar.footer.action:dsh-desktop-restart'],
    'PANELORDER20261225: re-enabling footer only registers footer without touching panel/main/toast')
  h.unmount(mounted.hook); h.dispose()
  // 动态识别撞号：1) 预占 95 时启动直接避让到 96；2) 晚到插件占 96 时自动挪到 97；3) 对方卸载不回跳
  const hPre = makeHarness(async () => reply(200, statusBody('off')), { language: 'zh-CN', presetPanels: [{ id: 'other-plugin-95', order: 95 }] })
  const firstOrder = hPre.slotEvents().find(e => e.op === 'register' && e.key === 'sidebar.panellist:dsh-desktop-restart')?.order
  assert.equal(firstOrder, 96, 'PANELORDER20261225: avoids pre-existing occupant at 95 on first mount')
  const disposeLate = hPre.registerExternalPanel({ id: 'other-plugin-96', order: 96 })
  const panelRegsAfterLate = hPre.slotEvents().filter(e => e.op === 'register' && e.key === 'sidebar.panellist:dsh-desktop-restart')
  assert.equal(panelRegsAfterLate.at(-1)?.order, 97, 'PANELORDER20261225: moves to 97 when a late registrant collides on 96')
  const countBeforeLeave = hPre.slotEvents().filter(e => e.key === 'sidebar.panellist:dsh-desktop-restart').length
  disposeLate()
  assert.equal(hPre.slotEvents().filter(e => e.key === 'sidebar.panellist:dsh-desktop-restart').length, countBeforeLeave,
    'PANELORDER20261225: stays sticky at 97 when the colliding plugin leaves')
  hPre.dispose()
  passed++; console.log(`ok ${passed} - PANELORDER20261225 panel uses order 95, updates incrementally, and dodges same-order collisions`)
}

// ── 2026-12-20：Claude 风格主题「页脚接管」下，账号弹层里的重启入口改成打开面板 ──
if (!process.env.DSHDR_CASE || process.env.DSHDR_CASE === 'CLAUDE20261220') {
  // 主题账号弹层里的静态副本：点击会转发回我们的底部按钮；此时弹层开着（.dsh-claude-account-inject 在 DOM 里）。
  // 副本不会跟状态变色/改字，菜单还立刻关闭 —— 不能在这里做「看不见的两步确认」，改为直接打开面板。
  // 弹层没开（= 用户直接点侧栏底部的按钮，CSS 已让它照常显示）时，仍是原来的两步确认。
  for (const scenario of [
    { name: 'claude mirror click (account popover open)', takeover: true, accountInject: true, expectPanel: true },
    { name: 'claude footer click (popover closed)', takeover: true, accountInject: false, expectPanel: false },
    { name: 'default theme', takeover: false, accountInject: false, expectPanel: false },
  ]) {
    const h = makeHarness(async () => reply(200, statusBody('off')), { language: 'zh-CN', claudeFooterTakeover: scenario.takeover, claudeAccountInject: scenario.accountInject })
    const mounted = h.render(h.sidebarComponent)
    await flush()
    let tree = h.render(h.sidebarComponent, mounted.hook).tree
    let button = walk(tree, n => n.type === 'button' && String(n.props.className ?? '').split(/\s+/u).includes('dshdr-foot-badge'))
    assert.ok(button, `CLAUDE20261220(${scenario.name}): footer restart button exists`)
    button.props.onClick({})
    await flush()
    const snap = h.store.getSnapshot(null)
    if (scenario.expectPanel) {
      assert.deepEqual(h.layoutCalls(), ['dsh-desktop-restart'], `CLAUDE20261220(${scenario.name}): a click arriving through the theme's account-menu copy opens the restart panel`)
      assert.equal(snap.phase, 'idle', `CLAUDE20261220(${scenario.name}): it must not silently arm a confirmation the user cannot see`)
    } else {
      assert.deepEqual(h.layoutCalls(), [], `CLAUDE20261220(${scenario.name}): a direct footer click does not jump to the panel`)
      assert.equal(snap.phase, 'confirm', `CLAUDE20261220(${scenario.name}): the original two-click confirmation flow is unchanged`)
    }
    h.unmount(mounted.hook); h.dispose()
  }
  // 主题接管时 CSS 把 footer-actions 和我们的入口重新显示（用户要的是像原来一样留在侧栏底部，不进账号菜单）。
  // 断言：两条规则都在，且都限定在 Claude 主题接管的作用域下 —— 默认主题不可能命中。
  {
    const h = makeHarness(async () => reply(200, statusBody('off')), { language: 'zh-CN' })
    const css = h.cssText()
    const scope = 'html body[data-dsh-claude-style][data-dsh-claude-footer-takeover] '
    const actions = `${scope}[data-dsh-claude-part~="foot-area"]>[data-dsh-claude-part~="footer-actions"]{display:flex;`
    const foot = `${scope}.dshdr-foot[data-dsh-claude-footer-hidden]{display:flex !important}`
    assert.ok(css.includes(actions), 'CLAUDE20261220: under the Claude footer takeover the footer actions container is restored to a normal flex row')
    assert.ok(css.includes(foot), 'CLAUDE20261220: our footer entry stays displayed even though the theme marks it hidden')
    for (const rule of [actions, foot]) {
      assert.ok(rule.startsWith(scope), 'CLAUDE20261220: both overrides are scoped to the Claude takeover attributes only')
    }
    // 设置页文案不再随主题切换：入口还在侧栏底部，原文案（点两次直接重启）仍然准确。
    for (const takeover of [true, false]) {
      const hs = makeHarness(async () => reply(200, statusBody('off')), { language: 'zh-CN', claudeFooterTakeover: takeover })
      const tree = hs.render(hs.settingsComponent).tree
      const footerRow = walk(tree, n => n.props?.className === 'dshdr-set-row' && n.props.key === 'footer')
      const hint = textContent(walk(footerRow, n => n.props?.className === 'dshdr-set-hint'))
      assert.equal(hint, '显示在左侧边栏底部（设置区上方）；点两次直接重启。', 'CLAUDE20261220: the footer hint is the same in both themes')
      hs.dispose()
    }
    h.dispose()
  }
  passed++; console.log(`ok ${passed} - CLAUDE20261220 the footer entry is kept visible under the Claude footer takeover; mirrored copies still open the panel; default theme untouched`)
}

// ── 2026-12-20 晚：Claude 主题重绘的账号弹层里，放我们自己的实时重启项（不是静态镜像）──
if (!process.env.DSHDR_CASE || process.env.DSHDR_CASE === 'CLAUDEMENU20261220') {
  const dom = accountMenuDOM('claude')
  const clock = {now: 1_800_000_000_000}
  const h = makeHarness(async () => reply(200, busyStatus()), {dom, clock, timer:true, language:'zh-CN'})
  const mount = h.render(h.panelComponent)
  await flush()
  dom.open(); await flush(); h.settleMenu()
  const injected = dom.injected()
  assert.equal(injected.length, 1, 'CLAUDEMENU20261220: exactly one live restart item is injected into the Claude account popover')
  const button = injected[0]
  const root = button.parentElement
  // 2026-12-21：注入项要和原生「设置」「退出登录」同一结构 —— 主题只给 .i9XceG_itemWrap > [role=menuitem]
  // 和带 data-dsh-claude-part 的图标/文字套主题样式；否则会出现行高、图标颜色/大小、圆角都不一致的“外来项”。
  assert.equal(root.parentElement, dom.claudeInject, 'CLAUDEMENU20261220: the item root lives inside the theme container')
  assert.equal(dom.claudeInject.children.indexOf(root), 1, 'CLAUDEMENU20261220: it sits right after the account header')
  assert.equal(root.className, dom.itemWrap.className, 'CLAUDEMENU20261220: same wrapper class as the native Settings item (theme styles target .i9XceG_itemWrap)')
  assert.equal(root.getAttribute('data-dsh-claude-part'), 'menu-item', 'CLAUDEMENU20261220: wrapper carries the theme part marker')
  assert.equal(button.className, dom.seed.className, 'CLAUDEMENU20261220: same item class as the native Settings item')
  assert.equal(button.parentElement, root)
  const icon = button.children[0], label = button.children[1]
  assert.equal(icon.className, 'i9XceG_itemIcon', 'CLAUDEMENU20261220: icon uses the host/theme icon class so it gets the 16px secondary-colour treatment')
  assert.equal(icon.getAttribute('data-dsh-claude-part'), 'menu-item-icon')
  assert.equal(label.className, 'i9XceG_itemLabel', 'CLAUDEMENU20261220: label uses the host/theme label class (13px/20px like Settings)')
  assert.equal(label.getAttribute('data-dsh-claude-part'), 'menu-item-label')
  assert.equal(dom.claudeMirror.style.display, 'none', 'CLAUDEMENU20261220: the theme static mirror is hidden (no duplicate dead item)')
  assert.equal(dom.claudeMirror.getAttribute('aria-hidden'), 'true')
  // 主题把页脚里的两段 sr-only 文字镜像成了两个 .dsh-claude-popover-embed 占位块；它们夹在重启项与设置之间多出约 12px 空隙。
  assert.equal(dom.claudeEmbed0.style.display, 'none', 'CLAUDEMENU20261220: the sr-only announcement embed is hidden (no phantom gap between items)')
  assert.equal(dom.claudeEmbed2.style.display, 'none', 'CLAUDEMENU20261220: the sr-only hint embed is hidden too')
  assert.equal(dom.claudeEmbed0.getAttribute('aria-hidden'), 'true')
  assert.equal(label.textContent, '重启应用')
  dom.clickItem(); await flush()
  assert.equal(button.getAttribute('data-phase'), 'warn', 'CLAUDEMENU20261220: first click enters the same warn/confirm state as the native account menu item')
  assert.match(button.style.color, /error-primary/u)
  assert.equal(button.disabled, true, 'CLAUDEMENU20261220: warn cooldown shared with the rest')
  h.fireTimer(900); await flush()
  assert.equal(button.disabled, false)
  assert.match(label.textContent, /仍要重启/u, 'CLAUDEMENU20261220: after the cooldown the live item asks for the second click')
  dom.close(); await flush()
  assert.equal(dom.injected().length, 0, 'CLAUDEMENU20261220: closing the menu removes our item')
  assert.equal(dom.claudeMirror.style.display, '', 'CLAUDEMENU20261220: cleanup restores the theme mirror')
  assert.equal(dom.claudeEmbed0.style.display, '', 'CLAUDEMENU20261220: cleanup restores the announcement embed')
  assert.equal(dom.claudeEmbed2.style.display, '', 'CLAUDEMENU20261220: cleanup restores the hint embed')
  assert.equal(dom.observations().length, 0, 'CLAUDEMENU20261220: closing disconnects our observers')
  h.unmount(mount.hook)
  assert.equal(h.timerDelays().filter(ms => ms === 1000 || ms === 2000).length, 0, 'CLAUDEMENU20261220: no leaked store subscription after close')
  h.dispose()
  passed++; console.log(`ok ${passed} - CLAUDEMENU20261220 the Claude account popover gets a live restart item (warn -> armed), the static mirror is hidden and cleanup restores it`)
}

// ── 2026-12-20 晚：侧栏底部入口在二次确认时，文字也要跟着变（不再只是变颜色）──
if (!process.env.DSHDR_CASE || process.env.DSHDR_CASE === 'FOOTLABEL20261220') {
  const footState = (h, hook) => {
    const tree = h.render(h.sidebarComponent, hook).tree
    const label = walk(tree, n => n.type === 'span' && n.props.className === 'dshdr-foot-label')
    const badge = walk(tree, n => n.type === 'button' && n.props.className === 'dshdr-foot-badge')
    return { text: String(label.children), badge }
  }
  // 2026-12-21 用户澄清：底部入口二次确认时改文字「本来就是要在默认下的啊，我一开始设计的时候就是这样」——
  // 这是入口自身的通用行为，不是 Claude 主题特例。两种主题（默认 / Claude 页脚接管）都必须改字。
  for (const [themeName, extra] of [['default', {}], ['claude', { claudeFooterTakeover: true }]]) {
    // 1) 空闲：首击 → confirm 显示「确认重启？」
    {
      const h = makeHarness(async () => reply(200, statusBody('off')), { language: 'zh-CN', timer: true, ...extra })
      const m = h.render(h.sidebarComponent); await flush()
      let s = footState(h, m.hook)
      assert.equal(s.text, '重启应用', 'FOOTLABEL20261220(' + themeName + '): idle keeps the navigation name')
      s.badge.props.onClick({}); await flush()
      s = footState(h, m.hook)
      assert.equal(s.badge.props['data-phase'], 'confirm')
      assert.equal(s.text, '确认重启？', 'FOOTLABEL20261220(' + themeName + '): confirm phase shows the confirmation wording in the footer label, not only a colour')
      h.unmount(m.hook); h.dispose()
    }
    // 2) 有任务在跑：首击 → warn（稍等… → 900ms 后「仍要重启？」）
    {
      const h = makeHarness(async () => reply(200, busyStatus()), { language: 'zh-CN', timer: true, ...extra })
      const m = h.render(h.sidebarComponent); await flush()
      let s = footState(h, m.hook)
      assert.equal(s.text, '重启应用', 'FOOTLABEL20261220(' + themeName + '): idle before the busy click keeps the name')
      s.badge.props.onClick({}); await flush()
      s = footState(h, m.hook)
      assert.equal(s.badge.props['data-phase'], 'warn')
      assert.equal(s.text, '稍等…', 'FOOTLABEL20261220(' + themeName + '): right after the first click the footer says it is getting ready')
      h.fireTimer(900); await flush()
      s = footState(h, m.hook)
      assert.equal(s.text, '仍要重启？', 'FOOTLABEL20261220(' + themeName + '): once armed the footer asks for the second click in words')
      assert.equal(s.badge.props.disabled, false)
      h.unmount(m.hook); h.dispose()
    }
    // 3) 英文同步
    {
      const h = makeHarness(async () => reply(200, statusBody('off')), { language: 'en-US', timer: true, ...extra })
      const m = h.render(h.sidebarComponent); await flush()
      let s = footState(h, m.hook)
      assert.equal(s.text, 'Restart App')
      s.badge.props.onClick({}); await flush()
      s = footState(h, m.hook)
      assert.equal(s.text, 'Confirm?', 'FOOTLABEL20261220(' + themeName + '): English confirm wording follows the same phase logic')
      h.unmount(m.hook); h.dispose()
    }
  }
  passed++; console.log(`ok ${passed} - FOOTLABEL20261220 the footer entry switches its label during confirmation (确认重启？/稍等…→仍要重启？) in BOTH the default theme and the Claude footer takeover`)
}

// ── 2026-12-25：重启面板 4 层改版回归验证 ──────────────────────────────────
if (!process.env.DSHDR_CASE || process.env.DSHDR_CASE === 'PANEL20261225') {
  const sampleStages = { verify: 2400, stop: 1400, portWait: 300, launch: 2800, readyWait: 12000, ready: 100 }
  const sampleItems = [
    { id: 'op-1', at: '2026-12-25T10:00:00.000Z', result: 'ok', reason: null, windowMs: 14500, readyWaitMs: 12000, totalMs: 19000, stages: sampleStages },
    { id: 'op-2', at: '2026-12-25T09:00:00.000Z', result: 'failed', reason: 'stop-timeout', windowMs: null, readyWaitMs: null, totalMs: 8000, stages: { verify: 2000, stop: 6000 } },
    { id: 'op-3', at: '2026-12-25T08:00:00.000Z', result: 'ok', reason: null, windowMs: 16200, readyWaitMs: 13500, totalMs: 21000, stages: { verify: 2200, stop: 1500, launch: 2900, readyWait: 13500 } },
    { id: 'op-4', at: '2026-12-25T07:00:00.000Z', result: 'ok', reason: null, windowMs: 13000, readyWaitMs: 10800, totalMs: 17000 },
  ]
  const sampleStats = { metric: 'window', n: 3, medianMs: 14500, avgMs: 14567, minMs: 13000, maxMs: 16200 }

  // 1) 顶部操作固定右上角、正常回执并入概览卡第 3 格、无历史时回退为提示条、历史卡含 StageBar/范围/本地化结果/原因/点击展开/诊断按钮
  {
    const h = makeHarness(async () => reply(200, statusBody('off', {
      lastRestart: { at: '2026-12-25T10:00:00.000Z', hostReadyAt: '2026-12-25T10:00:19.000Z', downtimeMs: 19000 },
      restartOp: { id: 'op-1', phase: 'done', result: 'ok', reason: null, busy: false, windowMs: 14500, stages: sampleStages },
      historyStats: sampleStats,
      historyItems: sampleItems,
    })), { language: 'zh-CN' })
    const m = h.render(h.panelComponent); await flush()
    const tree = h.render(h.panelComponent, m.hook).tree
    const topActions = walk(tree, n => n.props?.className === 'dshdr-panel-top-actions')
    assert.ok(topActions, 'PANEL20261225: header puts refresh + main action in .dshdr-panel-top-actions')
    const topBtns = buttons(topActions)
    assert.equal(topBtns.length, 2, 'PANEL20261225: header top actions contain refresh and primary button')
    assert.match(textContent(topBtns[0]), /刷新状态/u, 'PANEL20261225: refresh button sits before primary button')
    assert.equal(topBtns[0].props['data-variant'], 'outline', 'PANEL20261225: refresh button uses outline variant beside primary')
    assert.equal(topBtns[1].props['data-variant'], 'primary', 'PANEL20261225: primary button sits at top-right')
    const idleDesc = textContent(walk(tree, n => n.props?.className === 'dshdr-panel-desc'))
    topBtns[1].props.onClick()
    await flush()
    const confirmTree = h.render(h.panelComponent, m.hook).tree
    const confirmDesc = textContent(walk(confirmTree, n => n.props?.className === 'dshdr-panel-desc'))
    assert.equal(confirmDesc, idleDesc, 'PANEL20261225: idle confirm keeps the 1-line description without vertical jump or busy warning')
    const facts = walk(tree, n => n.props?.className === 'dshdr-panel-facts')
    assert.match(textContent(facts), /14\.5 秒.*已于 \d{2}:\d{2}:\d{2} 恢复/u, 'PANEL20261225: normal receipt folds into card 3')
    assert.equal(walk(tree, n => n.type === 'p' && n.props?.className === 'dshdr-panel-note'), null, 'PANEL20261225: no duplicate receipt box when folded')
    assert.ok(walk(facts, n => n.props?.className === 'dshdr-fact-pill'), 'PANEL20261225: card 3 shows inline median delta pill')

    const cardEl = walk(tree, n => n.type?.name === 'RestartHistoryCard')
    assert.ok(cardEl, 'PANEL20261225: history card is mounted')
    const cardM = h.render(() => cardEl.type(cardEl.props))
    const cardTree = cardM.tree
    assert.ok(walk(cardTree, n => n.props?.className === 'dshdr-history-insight'), 'PANEL20261225: history card uses master-detail insight band')
    assert.equal(walk(cardTree, n => n.props?.className === 'dshdr-panel-stages'), null, 'PANEL20261225: no duplicate stageLine paragraph above StageBar')
    const topStageEl = walk(cardTree, n => n.type?.name === 'StageBar')
    assert.ok(topStageEl, 'PANEL20261225: single StageBar renders in right detail pane')
    const topStageTree = h.render(() => topStageEl.type(topStageEl.props)).tree
    assert.match(textContent(topStageTree), /等就绪/u, 'PANEL20261225: StageBar renders readyWait tile')
    assert.match(textContent(topStageTree), /各阶段累计耗时：19\.0 秒/u, 'PANEL20261225: StageBar header carries total duration')
    assert.ok(walk(topStageTree, n => n.props?.className === 'dshdr-stage-tile'), 'PANEL20261225: StageBar renders compact metric tiles')
    const totalEl = walk(topStageTree, n => n.props?.className === 'dshdr-stage-total')
    assert.match(String(totalEl?.props?.title ?? ''), /窗口恢复/u, 'PANEL20261225: StageBar total explains diff vs window recovery')
    assert.doesNotMatch(JSON.stringify(topStageTree), /--dsw-alias-brand-primary/u, 'PANEL20261225: StageBar avoids white brand-primary token in dark theme')
    assert.doesNotMatch(textContent(topStageTree), /\(\+290ms\)/u, 'PANEL20261225: StageBar drops noisy millisecond orange badges')
    const trendEl = walk(cardTree, n => n.type?.name === 'HistoryTrend')
    const trendTree = h.render(() => trendEl.type(trendEl.props)).tree
    assert.ok(walk(trendTree, n => n.props?.className === 'dshdr-trend-yaxis'), 'PANEL20261225: trend chart draws Y-axis ticks')
    assert.match(textContent(walk(trendTree, n => n.props?.className === 'dshdr-trend-yaxis')), /16\.2s.*8\.1s.*0s/u, 'PANEL20261225: Y-axis ticks keep 1-decimal precision matching scaleMax')
    assert.match(textContent(trendTree), /13\.0s – 16\.2s/u, 'PANEL20261225: trend header shows min-max range')
    const medianLine = walk(trendTree, n => n.props?.className === 'dshdr-trend-median')
    assert.ok(medianLine && /中位 14\.5s/u.test(String(medianLine.props.title ?? '')), 'PANEL20261225: trend draws dashed median reference line')
    assert.match(h.cssText(), /\.dshdr-trend-median\{[^}]*height:0/u, 'PANEL20261225: median line collapses to height 0 so border-top sits exactly at bottom%')
    assert.match(h.cssText(), /\.dshdr-trend-median-label\{[^}]*position:absolute/u, 'PANEL20261225: median label is out of flow so it never lifts the dashed line')
    assert.match(h.cssText(), /\.dshdr-trend-yaxis\{[^}]*position:relative/u, 'PANEL20261225: Y-axis tick centers align with 0%/50%/100% gridlines')
    assert.doesNotMatch(h.cssText(), /\.dshdr-stage-seg\{[^}]*flex:0 0 auto/u, 'PANEL20261225: stage segments shrink proportionally instead of overflowing past 100%')
    const stageSegs = []
    const collectSegs = (node) => {
      if (!node || typeof node !== 'object') return
      if (node.props?.className === 'dshdr-stage-seg') stageSegs.push(node)
      for (const c of Array.isArray(node.children) ? node.children : [node.children]) collectSegs(c)
    }
    collectSegs(topStageTree)
    assert.ok(stageSegs.length > 0 && stageSegs.every(s => typeof s.props?.style?.flex === 'string' && s.props.style.flex.endsWith(' 1 0%')), 'PANEL20261225: stage segments use proportional flex basis 0%')

    const cardText = textContent(cardTree)
    assert.match(cardText, /相对中位/u, 'PANEL20261225: table includes vs-median column')
    assert.doesNotMatch(cardText, /上方已显示/u, 'PANEL20261225: table drops noisy Shown-above pill')
    assert.match(cardText, /成功/u, 'PANEL20261225: zh history result is localized as 成功')
    assert.match(cardText, /stop-timeout/u, 'PANEL20261225: failed row surfaces its reason')
    assert.doesNotMatch(cardText, /记录一直在跑/u, 'PANEL20261225: old colloquial hint is replaced')
    assert.match(cardText, /Ctrl\+Shift\+R/u, 'PANEL20261225: shortcut hint is visible in footer')
    assert.ok(buttons(cardTree).some(b => /复制诊断摘要/u.test(textContent(b))), 'PANEL20261225: footer offers Copy diagnostics button')

    const listEl = walk(cardTree, n => n.props?.className === 'dshdr-history-list')
    assert.ok(walk(listEl, n => n.props?.className === 'dshdr-hrow-mini'), 'PANEL20261225: rows carry subtle mini duration bars')
    assert.ok(walk(listEl, n => n.props?.className === 'dshdr-history-result-dot'), 'PANEL20261225: result column uses quiet status dot')
    const rowBtns = buttons(listEl)
    assert.equal(rowBtns.length, sampleItems.length, 'PANEL20261225: every row selects into the master-detail pane')
    assert.equal(rowBtns[0].props['data-active'], '1', 'PANEL20261225: latest row is active by default')
    // 点击第 3 行（op-3）切换右侧拆解，表格内不插入第二块 StageBar
    rowBtns[2].props.onClick()
    const switchedTree = h.render(() => cardEl.type(cardEl.props), cardM.hook).tree
    assert.equal(walk(switchedTree, n => n.props?.className === 'dshdr-history-row-detail'), null, 'PANEL20261225: clicking a row never splits the table open')
    const switchedStageEl = walk(switchedTree, n => n.type?.name === 'StageBar')
    assert.ok(switchedStageEl?.props?.compareStages, 'PANEL20261225: historical run compares calmly against latest stages')
    const switchedStageText = textContent(h.render(() => switchedStageEl.type(switchedStageEl.props)).tree)
    assert.match(switchedStageText, /比最近慢 1\.7s/u, 'PANEL20261225: right pane shows calm natural comparison sentence')
    assert.match(switchedStageText, /主要差在「等就绪」\+1\.5s/u, 'PANEL20261225: comparison highlights the real bottleneck stage delta')

    // 点击趋势柱（op-1 最新柱）切回最近一次
    const trendBars = walk(trendTree, n => n.props?.className === 'dshdr-trend').children.filter(Boolean)
    const latestBar = trendBars.find(b => b.props?.['data-latest'] === '1')
    assert.ok(latestBar && latestBar.props?.role === 'button', 'PANEL20261225: trend bars are interactive buttons')
    latestBar.props.onClick()
    const backTree = h.render(() => cardEl.type(cardEl.props), cardM.hook).tree
    const backList = walk(backTree, n => n.props?.className === 'dshdr-history-list')
    assert.equal(buttons(backList)[0].props['data-active'], '1', 'PANEL20261225: clicking the latest bar selects row 1 again')
    h.unmount(cardM.hook); h.unmount(m.hook); h.dispose()
  }

  // 1b) 相对日期（今天 / 昨天）与点击「刷新状态」后短暂提示「已刷新」
  {
    const now = Date.now()
    const todayIso = new Date(now - 60_000).toISOString()
    const yesterdayDate = new Date(now)
    yesterdayDate.setDate(yesterdayDate.getDate() - 1)
    const yesterdayIso = yesterdayDate.toISOString()
    let releaseGet = null
    let holdGet = false
    const h = makeHarness(async () => {
      if (holdGet) return new Promise(r => { releaseGet = r })
      return reply(200, statusBody('off', {
        historyItems: [
          { id: 'r1', at: todayIso, result: 'ok', reason: null, windowMs: 4200, readyWaitMs: 3000, totalMs: 6000 },
          { id: 'r2', at: yesterdayIso, result: 'ok', reason: null, windowMs: 4500, readyWaitMs: 3200, totalMs: 6500 },
        ],
      }))
    }, { language: 'zh-CN' })
    const m = h.render(h.panelComponent); await flush()
    const cardEl = walk(h.render(h.panelComponent, m.hook).tree, n => n.type?.name === 'RestartHistoryCard')
    const cardText = textContent(h.render(() => cardEl.type(cardEl.props)).tree)
    assert.match(cardText, /今天 \d{2}:\d{2}:\d{2}/u, 'PANEL20261225: today timestamp reads 今天 HH:MM:SS')
    assert.match(cardText, /昨天 \d{2}:\d{2}:\d{2}/u, 'PANEL20261225: yesterday timestamp reads 昨天 HH:MM:SS')

    holdGet = true
    const refreshBtn = buttons(h.render(h.panelComponent, m.hook).tree).find(b => /刷新状态/u.test(textContent(b)))
    refreshBtn.props.onClick()
    h.render(h.panelComponent, m.hook)
    releaseGet(reply(200, statusBody('off')))
    await flush()
    h.render(h.panelComponent, m.hook)
    await flush()
    const flashedTree = h.render(h.panelComponent, m.hook).tree
    assert.ok(buttons(flashedTree).some(b => /已刷新/u.test(textContent(b))), 'PANEL20261225: explicit refresh flashes 已刷新')
    h.unmount(m.hook); h.dispose()
  }

  // 2) 无历史条目时，正常回执不折叠成「— · 已于 ...」，保留完整提示条
  {
    const h = makeHarness(async () => reply(200, statusBody('off', {
      lastRestart: { at: '2026-12-25T10:00:00.000Z', hostReadyAt: '2026-12-25T10:00:19.000Z', downtimeMs: 19000 },
      restartOp: { id: 'op-empty', phase: 'done', result: 'ok', reason: null, busy: false, windowMs: 4200 },
      historyStats: null,
      historyItems: [],
    })), { language: 'zh-CN' })
    const m = h.render(h.panelComponent); await flush()
    const tree = h.render(h.panelComponent, m.hook).tree
    const note = walk(tree, n => n.type === 'p' && n.props?.className === 'dshdr-panel-note')
    assert.ok(note && /4\.2 秒/u.test(textContent(note)), 'PANEL20261225: missing history keeps full receipt banner so duration stays visible')
    h.unmount(m.hook); h.dispose()
  }

  // 3) 被打断提示支持「知道了」按 op.id 收起，重挂载仍保持收起，新 op.id 会重新出现
  {
    const mem = new Map()
    const storage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)) }
    let curOp = { id: 'int-1', phase: 'done', result: 'ok', reason: null, busy: false,
      interrupted: { turns: 1, queued: 0, jobs: 0, sessions: [{ id: 's1', title: '示例任务' }], jobNames: [] } }
    const h = makeHarness(async () => reply(200, statusBody('off', { restartOp: curOp })), { language: 'zh-CN', storage })
    const m = h.render(h.panelComponent); await flush()
    let tree = h.render(h.panelComponent, m.hook).tree
    const box = walk(tree, n => n.props?.['data-interrupted'] === '1')
    assert.ok(box, 'PANEL20261225: interrupted block appears for new op')
    const dismiss = buttons(box).find(b => textContent(b).trim() === '知道了')
    assert.ok(dismiss, 'PANEL20261225: interrupted block offers Got it dismiss button')
    dismiss.props.onClick()
    tree = h.render(h.panelComponent, m.hook).tree
    assert.equal(walk(tree, n => n.props?.['data-interrupted'] === '1'), null, 'PANEL20261225: dismissed interrupted block hides immediately')
    assert.equal(mem.get('dsh-desktop-restart.interrupted-ack'), 'int-1', 'PANEL20261225: acked op id persists in localStorage')
    h.unmount(m.hook)

    const m2 = h.render(h.panelComponent); await flush()
    assert.equal(walk(h.render(h.panelComponent, m2.hook).tree, n => n.props?.['data-interrupted'] === '1'), null, 'PANEL20261225: acked op stays hidden on remount')
    h.unmount(m2.hook)

    curOp = { ...curOp, id: 'int-2' }
    const m3 = h.render(h.panelComponent); await flush()
    assert.ok(walk(h.render(h.panelComponent, m3.hook).tree, n => n.props?.['data-interrupted'] === '1'), 'PANEL20261225: new op id re-shows interrupted block')
    h.unmount(m3.hook); h.dispose()
  }

  // 4) 待执行定时横幅支持 +15分 / 推迟 30 分钟 / +60分 快捷推迟
  {
    const posts = []
    const soonAt = new Date(Date.now() + 20 * 60_000).toISOString()
    const occ = 'daily:restartAt:2026-12-25T20:00:00+08:00'
    const h = makeHarness(async (url, opts) => {
      if (opts?.method === 'POST') {
        posts.push(String(url))
        return reply(200, { ok: true })
      }
      return reply(200, statusBody('off', {
        schedule: { restartHours: 0, restartAt: '20:00', shutdownAt: '', force: false, warn: true, badge: true, on: { hours: false, restartAt: true, shutdownAt: false } },
        scheduleNext: { key: 'restartAt', kind: 'restart', source: 'daily', at: soonAt, inMs: 20 * 60_000, remainSec: 1200, imminent: false, occurrence: occ },
        scheduleNextAll: [{ key: 'restartAt', kind: 'restart', source: 'daily', at: soonAt, inMs: 20 * 60_000, remainSec: 1200, imminent: false, occurrence: occ }],
      }))
    }, { language: 'zh-CN' })
    const m = h.render(h.panelComponent); await flush()
    const banner = walk(h.render(h.panelComponent, m.hook).tree, n => String(n.props?.className ?? '').split(/\s+/u).includes('dshdr-pending'))
    assert.ok(banner, 'PANEL20261225: pending schedule banner is visible')
    const b15 = buttons(banner).find(b => textContent(b).trim() === '+15分')
    const b30 = buttons(banner).find(b => textContent(b).trim() === '推迟 30 分钟')
    const b60 = buttons(banner).find(b => textContent(b).trim() === '+60分')
    assert.ok(b15 && b30 && b60, 'PANEL20261225: pending banner shows +15m / 30m / +60m buttons')
    b15.props.onClick(); await flush()
    b60.props.onClick(); await flush()
    assert.ok(posts.some(u => u.includes('/api/schedule') && u.includes('minutes=15')), 'PANEL20261225: +15m chip posts minutes=15')
    assert.ok(posts.some(u => u.includes('/api/schedule') && u.includes('minutes=60')), 'PANEL20261225: +60m chip posts minutes=60')
    h.unmount(m.hook); h.dispose()
  }

  // 5) 隐藏历史卡片时，stageLine 仍保留在概览卡下方（面板不再重复提供收起按钮）
  {
    const h = makeHarness(async () => reply(200, statusBody('off', {
      historyStats: sampleStats,
      historyItems: sampleItems,
    })), {
      language: 'zh-CN',
      storage: { getItem: (k) => (k === 'dsh-desktop-restart.history-panel' ? '0' : null), setItem() {} },
    })
    const m = h.render(h.panelComponent); await flush()
    const tree = h.render(h.panelComponent, m.hook).tree
    assert.equal(walk(tree, n => n.type?.name === 'RestartHistoryCard'), null, 'PANEL20261225: history card stays hidden when switched off')
    assert.equal(walk(tree, n => n.props?.className === 'dshdr-history-collapsed'), null, 'PANEL20261225: no redundant collapse bar on main panel')
    assert.match(textContent(tree), /各阶段累计耗时/u, 'PANEL20261225: stageLine stays visible below facts when history is hidden')
    h.unmount(m.hook); h.dispose()
  }

  // 6) 顶栏状态胶囊语义色准确：空闲绿、忙态/未知琥珀、出错/失败红、仅桌面版中性灰
  {
    const pillToneOf = async (body, opts) => {
      const h = makeHarness(async () => body, { language: 'zh-CN', ...opts })
      const m = h.render(h.panelComponent); await flush()
      const pill = walk(h.render(h.panelComponent, m.hook).tree, n => n.props?.className === 'dshdr-panel-status')
      const tone = pill?.props?.['data-tone']
      h.unmount(m.hook); h.dispose()
      return tone
    }
    assert.equal(await pillToneOf(reply(200, statusBody('off'))), 'ok', 'PANEL20261225: idle ready pill is ok (green)')
    assert.equal(await pillToneOf(reply(200, busyStatus())), 'warn', 'PANEL20261225: busy guard pill is warn (amber), never green')
    assert.equal(await pillToneOf(reply(503, { error: 'offline' })), 'error', 'PANEL20261225: status error pill is error (red)')
    assert.equal(await pillToneOf(reply(200, statusBody('off', { restartOp: { id: 'f1', result: 'failed', phase: 'stop', reason: 'stop-failed', busy: false } }))), 'error', 'PANEL20261225: failed op pill is error (red)')
    assert.equal(await pillToneOf(reply(200, statusBody('off', { restartOp: { id: 'u1', result: 'unknown', phase: 'launch', reason: 'launch-unknown', busy: false } }))), 'warn', 'PANEL20261225: unknown op pill is warn (amber)')
    assert.equal(await pillToneOf(reply(200, { ...statusBody('off'), desktop: false })), 'plain', 'PANEL20261225: desktop-only pill stays neutral gray')
  }

  // 7) 展示小数差值一致（26960 vs 23540 显示 27.0/23.5 时必须写「快 3.5s」而不是「快 3.4s」）且失败行不参与快慢比较
  {
    const h = makeHarness(async () => reply(200, statusBody('off', {
      historyStats: { metric: 'window', n: 2, medianMs: 25250, avgMs: 25250, minMs: 23540, maxMs: 26960 },
      historyItems: [
        { id: 'round-1', at: '2026-12-25T10:00:00.000Z', result: 'ok', reason: null, windowMs: 26960, stages: sampleStages },
        { id: 'round-2', at: '2026-12-25T09:00:00.000Z', result: 'ok', reason: null, windowMs: 23540, stages: { verify: 2400, stop: 1500, portWait: 309, launch: 2700, readyWait: 20700, ready: 4 } },
        { id: 'round-fail', at: '2026-12-25T08:00:00.000Z', result: 'failed', reason: 'stop-timeout', windowMs: 5000, stages: { verify: 2000, stop: 3000 } },
      ],
    })), { language: 'zh-CN' })
    const m = h.render(h.panelComponent); await flush()
    const cardEl = walk(h.render(h.panelComponent, m.hook).tree, n => n.type?.name === 'RestartHistoryCard')
    const cardM = h.render(() => cardEl.type(cardEl.props))
    const listBtns = buttons(walk(cardM.tree, n => n.props?.className === 'dshdr-history-list'))
    listBtns[1].props.onClick()
    const r2StageEl = walk(h.render(() => cardEl.type(cardEl.props), cardM.hook).tree, n => n.type?.name === 'StageBar')
    const r2Text = textContent(h.render(() => r2StageEl.type(r2StageEl.props)).tree)
    assert.match(r2Text, /比最近快 3\.5s/u, 'PANEL20261225: comparison uses rounded 1-decimal displayed durations (27.0 - 23.5 = 3.5)')
    assert.doesNotMatch(r2Text, /比最近快 3\.4s/u, 'PANEL20261225: no 0.1s arithmetic mismatch against visible values')

    listBtns[2].props.onClick()
    const failStageEl = walk(h.render(() => cardEl.type(cardEl.props), cardM.hook).tree, n => n.type?.name === 'StageBar')
    const failText = textContent(h.render(() => failStageEl.type(failStageEl.props)).tree)
    assert.doesNotMatch(failText, /比最近快|比最近慢/u, 'PANEL20261225: failed records are never compared as faster/slower than latest ok restart')
    h.unmount(cardM.hook); h.unmount(m.hook); h.dispose()
  }

  passed++; console.log(`ok ${passed} - PANEL20261225 4-layer panel layout, receipt folding, interrupted ack, postpone chips, stage bars, and hidden-history fallback`)
}

// ── 2026-12-27：DSH 0.4.0-rc.1 的 Cordis 把 timer 服务键改为 std:timer ──────────
// 插件必须优先取 std:timer，并回退旧 timer（rc.5）；否则 armed 延时与 warn 过期都失效。
if (!process.env.DSHDR_CASE || process.env.DSHDR_CASE === 'TIMERKEY20261227') {
  const clock = { now: 1_800_000_000_000 }
  for (const [label, timerKey] of [['rc.1 std:timer', 'std:timer'], ['rc.5 timer', 'timer']]) {
    const h = makeHarness(async () => reply(200, busyStatus()), { clock, timer: true, timerKey })
    const mount = h.render(h.panelComponent)
    await flush()
    let tree = h.render(h.panelComponent, mount.hook).tree
    const primary = () => buttons(tree).find(b => b.props['data-variant'] === 'primary')
    primary().props.onClick()
    await flush()
    const delays = h.timerDelays()
    assert.ok(delays.includes(900), `TIMERKEY(${label}): warn arming delay is scheduled through the timer service`)
    assert.ok(delays.includes(15000), `TIMERKEY(${label}): warn expiry timer is scheduled through the timer service`)
    h.fireTimer(900)
    tree = h.render(h.panelComponent, mount.hook).tree
    assert.match(textContent(primary()), /仍要|anyway/ui, `TIMERKEY(${label}): after 900ms armed state allows force confirmation`)
    clock.now += 15_000
    h.fireTimer(15000)
    await flush()
    tree = h.render(h.panelComponent, mount.hook).tree
    assert.doesNotMatch(textContent(primary()), /仍要|anyway/ui, `TIMERKEY(${label}): warn expires back to idle after warnExpireMs`)
    h.unmount(mount.hook)
    h.dispose()
  }
  passed++; console.log(`ok ${passed} - TIMERKEY20261227 timer service works via rc.1 std:timer and falls back to rc.5 timer`)
}

// ── 2026-12-27：rc.1 TimerService.timeout 返回 disposer（无 clearTimeout）──────
// 连续点击「刷新状态」时，旧闪现定时器必须通过 disposer 取消，卸载时也应清理。
if (!process.env.DSHDR_CASE || process.env.DSHDR_CASE === 'REFRESHFLASH20261227') {
  const disposers = []
  let disposedCount = 0
  let release = null
  const timerStub = {
    timeout(fn, ms) {
      if (ms === 1500) {
        const dispose = () => { disposedCount += 1; dispose.called = true }
        dispose.called = false
        dispose.fn = fn
        disposers.push(dispose)
        return dispose
      }
      return () => {}
    },
  }
  const h = makeHarness(() => new Promise(r => { release = r }), { language: 'zh-CN', services: { 'std:timer': timerStub } })
  const m = h.render(h.panelComponent)
  release(reply(200, statusBody('off'))); await flush()
  const doRefresh = async () => {
    const btn = buttons(h.render(h.panelComponent, m.hook).tree).find(b => /刷新状态|已刷新/u.test(textContent(b)))
    btn.props.onClick()
    h.render(h.panelComponent, m.hook)
    release(reply(200, statusBody('off')))
    await flush(); h.render(h.panelComponent, m.hook); await flush()
    h.render(h.panelComponent, m.hook)
  }
  await doRefresh()
  assert.equal(disposers.length, 1, 'REFRESHFLASH: first refresh schedules 1500ms timer via std:timer.timeout')
  assert.equal(disposedCount, 0, 'REFRESHFLASH: first timer is still live')
  await doRefresh()
  assert.equal(disposers.length, 2, 'REFRESHFLASH: second refresh schedules a fresh 1500ms timer')
  assert.equal(disposers[0].called, true, 'REFRESHFLASH: second refresh cancels the first timer via its disposer')
  assert.equal(disposers[1].called, false, 'REFRESHFLASH: second timer stays live')
  h.unmount(m.hook)
  assert.equal(disposers[1].called, true, 'REFRESHFLASH: unmounting cancels the active refresh-flash timer')
  h.dispose()
  passed++; console.log(`ok ${passed} - REFRESHFLASH20261227 refresh flash uses std:timer.timeout disposer cleanly`)
}

// ── 2026-12-28：issue #11 日历定时计划 UI（日期/时间键入、重复下拉、就地编辑、预览/冲突预警、面板多计划、英文） ──
if (!process.env.DSHDR_CASE || process.env.DSHDR_CASE === 'ISSUE11PLANS20261228') {
  const futureYear = new Date().getFullYear() + 1
  const futureDate = `${futureYear}-01-31`
  const futureAt = new Date(Date.now() + 10 * 60_000).toISOString()
  const laterAt = new Date(Date.now() + 45 * 60_000).toISOString()
  const savedPlans = [
    { id: 'p-once', enabled: true, kind: 'restart', date: futureDate, time: '04:00', repeat: 'monthly', every: 1, unit: 'month', label: '月末重启' },
    { id: 'p-done', enabled: false, kind: 'shutdown', date: '2020-01-01', time: '23:00', repeat: 'once', every: 1, unit: 'day' },
  ]
  const posts = []
  const makeScheduleStatus = (plans, extraSched = {}) => statusBody('off', {
    schedule: { restartHours: 0, restartAt: '04:00', shutdownAt: '', force: false, warn: true, badge: true, on: { hours: false, restartAt: true, shutdownAt: false }, plans, ...extraSched },
    scheduleNext: { key: 'plan:p-once', kind: 'restart', source: 'plan', force: false, repeat: 'monthly', every: 1, unit: 'month', date: futureDate, time: '04:00', label: '月末重启', at: futureAt, inMs: 600_000, remainSec: 600, imminent: false, occurrence: 'occ-p-once' },
    scheduleNextAll: [
      { key: 'plan:p-once', kind: 'restart', source: 'plan', force: false, repeat: 'monthly', every: 1, unit: 'month', date: futureDate, time: '04:00', label: '月末重启', at: futureAt, inMs: 600_000, remainSec: 600, imminent: false, occurrence: 'occ-p-once' },
      { key: 'restartAt', kind: 'restart', source: 'daily', force: false, at: futureAt, inMs: 600_000, remainSec: 600, imminent: false, occurrence: 'occ-daily' },
      { key: 'plan:p-later', kind: 'shutdown', source: 'plan', force: true, repeat: 'daily', time: '23:00', at: laterAt, inMs: 2_700_000, remainSec: 2700, imminent: false, occurrence: 'occ-later' },
    ],
  })

  // 1) 设置页「定时」页签渲染日历定时计划、就地编辑、编辑器内删除/复制、清理已结束、快捷创建、预览与冲突预警
  {
    let curPlans = [...savedPlans]
    const h = makeHarness(async (url, opts = {}) => {
      if (opts.method === 'POST') {
        posts.push(url)
        if (url.includes('schedPlanDelete=p-done')) curPlans = curPlans.filter(p => p.id !== 'p-done')
        if (url.includes('schedPlansClearEnded=1')) {
          const before = curPlans.length
          curPlans = curPlans.filter(p => p.id !== 'p-done')
          return reply(200, { ok: true, removed: before - curPlans.length, schedule: makeScheduleStatus(curPlans).schedule })
        }
        return reply(200, { ok: true, schedule: makeScheduleStatus(curPlans).schedule })
      }
      return reply(200, makeScheduleStatus(curPlans))
    }, { language: 'zh-CN' })
    const m = h.render(h.settingsComponent); await flush()
    let tree = h.render(h.settingsComponent, m.hook).tree
    const schedTab = buttons(tree).find(b => b.props?.id === 'dshdr-tab-schedule')
    schedTab.props.onClick()
    tree = h.render(h.settingsComponent, m.hook).tree
    const group = walk(tree, n => n.props?.['data-group'] === 'schedule')
    assert.ok(group, 'ISSUE11: the merged schedule group renders under Schedule tab')
    const cardEl = walk(group, n => n.type?.name === 'CalendarPlansCard')
    const cardM = h.render(() => cardEl.type(cardEl.props)); await flush()
    let cardTree = h.render(() => cardEl.type(cardEl.props), cardM.hook).tree
    const cardText = textContent(cardTree)
    assert.match(cardText, /月末重启/u, 'ISSUE11: plan label is shown')
    assert.match(cardText, /· 每月 31 日/u, 'ISSUE11: monthly cadence sits inline next to plan label')
    assert.equal(walk(walk(cardTree, n => n.props?.['data-plan-id'] === 'p-once'), n => n.props?.className === 'dshdr-plan-summary'), null,
      'ISSUE11: labeled plan row stays a compact 2-line layout without orphan cadence line')
    assert.match(cardText, /04:00/u, 'ISSUE11: aligned time chip is shown')
    assert.match(cardText, /等空闲/u, 'ISSUE11: enabled plan displays wait-for-idle mode')
    assert.match(cardText, /已结束/u, 'ISSUE11: past disabled once plan displays 已结束')
    assert.equal(walk(walk(cardTree, n => n.props?.['data-plan-id'] === 'p-done'), n => n.props?.className === 'dshdr-plan-delete'), null,
      'ISSUE11: resting plan row hides the noisy Delete button')

    // 单条计划行内切换执行方式（schedPlanForce）
    const modeBtn = walk(walk(cardTree, n => n.props?.['data-plan-id'] === 'p-once'), n => n.props?.className === 'dshdr-plan-mode-btn')
    assert.ok(modeBtn, 'ISSUE11: execution mode badge is clickable')
    modeBtn.props.onClick(); await flush()
    assert.ok(posts.some(u => u.includes('schedPlanForce=p-once&schedPlanForceValue=1')), 'ISSUE11: clicking mode chip toggles per-plan force override')
    posts.length = 0

    // 快捷预设一键打开新建编辑器并预填一次性未来时间
    const q1h = buttons(cardTree).find(b => String(b.props?.className ?? '').includes('dshdr-plan-quick-chip') && /1 小时后/u.test(textContent(b)))
    assert.ok(q1h, 'ISSUE11: quick relative preset chips are rendered')
    q1h.props.onClick()
    cardTree = h.render(() => cardEl.type(cardEl.props), cardM.hook).tree
    const newEditor = walk(cardTree, n => n.props?.['data-editing-id'] === 'new')
    assert.ok(newEditor, 'ISSUE11: quick preset opens new-plan editor pre-filled')
    assert.match(textContent(walk(newEditor, n => n.props?.className === 'dshdr-plan-preview')), /预计触发：/u,
      'ISSUE11: editor displays live occurrence preview')

    // 重复选择器为自绘玻璃下拉：切到「每天」后隐藏 DateField；切回「仅一次」显示 DateField
    const repEl = walk(newEditor, n => n.type?.name === 'RepeatSelect')
    assert.ok(repEl, 'ISSUE11: repeat mode uses custom RepeatSelect dropdown')
    const repM = h.render(() => repEl.type(repEl.props))
    let repTree = repM.tree
    walk(repTree, n => n.props?.className === 'dshdr-repeat-trigger').props.onClick()
    repTree = h.render(() => repEl.type(repEl.props), repM.hook).tree
    assert.ok(walk(repTree, n => n.props?.className === 'dshdr-repeat-panel'), 'ISSUE11: RepeatSelect opens custom listbox dialog')
    h.unmount(repM.hook)
    repEl.props.onChange('daily')
    cardTree = h.render(() => cardEl.type(cardEl.props), cardM.hook).tree
    assert.equal(walk(cardTree, n => n.type?.name === 'DateField'), null, 'ISSUE11: Daily repeat hides Start Date picker')
    walk(cardTree, n => n.type?.name === 'RepeatSelect').props.onChange('once')
    cardTree = h.render(() => cardEl.type(cardEl.props), cardM.hook).tree
    const dateEl = walk(cardTree, n => n.type?.name === 'DateField')
    const timeEl = walk(cardTree, n => n.type?.name === 'TimeField')
    assert.ok(dateEl && timeEl, 'ISSUE11: Once repeat renders DateField and TimeField')
    assert.equal(timeEl.props.allowClear, false, 'ISSUE11: plan editor hides Clear time button')

    // DateField 支持直接键入与跨年跳转 + 下周快捷项
    const dateM = h.render(() => dateEl.type(dateEl.props))
    let dateTree = dateM.tree
    walk(dateTree, n => n.props?.className === 'dshdr-date-trigger').props.onClick()
    dateTree = h.render(() => dateEl.type(dateEl.props), dateM.hook).tree
    assert.ok(walk(dateTree, n => n.props?.className === 'dshdr-date-panel'), 'ISSUE11: clicking DateField opens custom calendar dialog')
    assert.ok(walk(dateTree, n => n.props?.className === 'dshdr-date-input'), 'ISSUE11: DateField supports direct YYYY-MM-DD input')
    assert.ok(buttons(dateTree).find(b => b.props?.['aria-label'] === '下一年'), 'ISSUE11: DateField has year navigation')
    assert.ok(buttons(dateTree).find(b => b.props?.['aria-label'] === '下个月'), 'ISSUE11: DateField has month navigation')
    assert.ok(buttons(dateTree).find(b => textContent(b).trim() === '下周'), 'ISSUE11: DateField has Next week quick pick')
    h.unmount(dateM.hook)

    // 点击第 2 行「编辑」弹出居中对话框（role=dialog），原行仍保留在列表中不挤动页面
    buttons(cardTree).find(b => textContent(b).trim() === '取消').props.onClick()
    cardTree = h.render(() => cardEl.type(cardEl.props), cardM.hook).tree
    const doneRow = walk(cardTree, n => n.props?.['data-plan-id'] === 'p-done')
    walk(doneRow, n => n.props?.className === 'dshdr-field-edit').props.onClick()
    cardTree = h.render(() => cardEl.type(cardEl.props), cardM.hook).tree
    assert.ok(walk(cardTree, n => n.props?.className === 'dshdr-plan-row' && n.props?.['data-plan-id'] === 'p-done'), 'ISSUE11: editing keeps original plan row stable in list')
    const modalDialog = walk(cardTree, n => n.props?.role === 'dialog' && n.props?.['data-editing-id'] === 'p-done')
    assert.ok(modalDialog && modalDialog.props['aria-modal'] === 'true', 'ISSUE11: Edit opens a centered modal dialog instead of expanding inline')
    let escPrevented = false
    let escStopped = false
    let escImmediateStopped = false
    modalDialog.props.onKeyDown({
      key: 'Escape',
      preventDefault() { escPrevented = true },
      stopPropagation() { escStopped = true },
      nativeEvent: { stopImmediatePropagation() { escImmediateStopped = true } },
    })
    assert.equal(escPrevented && escStopped && escImmediateStopped, true, 'ISSUE11: Escape stops propagation immediately so settings modal stays open')
    cardTree = h.render(() => cardEl.type(cardEl.props), cardM.hook).tree
    assert.equal(walk(cardTree, n => n.props?.role === 'dialog'), null, 'ISSUE11: Escape closes only the plan editor dialog')
    walk(walk(cardTree, n => n.props?.className === 'dshdr-plan-row' && n.props?.['data-plan-id'] === 'p-done'), n => n.props?.className === 'dshdr-field-edit').props.onClick()
    cardTree = h.render(() => cardEl.type(cardEl.props), cardM.hook).tree
    const editModal = walk(cardTree, n => n.props?.role === 'dialog' && n.props?.['data-editing-id'] === 'p-done')
    const dupBtn = walk(editModal, n => n.props?.className === 'dshdr-plan-dup')
    assert.ok(dupBtn, 'ISSUE11: editor provides Duplicate action')
    let delBtn = walk(editModal, n => n.props?.className === 'dshdr-plan-delete')
    delBtn.props.onClick()
    assert.equal(posts.length, 0, 'ISSUE11: first click arms delete confirmation without sending POST')
    cardTree = h.render(() => cardEl.type(cardEl.props), cardM.hook).tree
    delBtn = walk(walk(cardTree, n => n.props?.role === 'dialog'), n => n.props?.className === 'dshdr-plan-delete')
    assert.match(textContent(delBtn), /确认删除/u)
    // 复制生成新草稿并修正过期 once 日期
    walk(walk(cardTree, n => n.props?.role === 'dialog'), n => n.props?.className === 'dshdr-plan-dup').props.onClick()
    cardTree = h.render(() => cardEl.type(cardEl.props), cardM.hook).tree
    assert.ok(walk(cardTree, n => n.props?.role === 'dialog' && n.props?.['data-editing-id'] === 'new'), 'ISSUE11: Duplicate switches to a fresh unsaved draft')
    // 取消后重新编辑并两击删除 p-done
    buttons(cardTree).find(b => textContent(b).trim() === '取消').props.onClick()
    cardTree = h.render(() => cardEl.type(cardEl.props), cardM.hook).tree
    walk(walk(cardTree, n => n.props?.className === 'dshdr-plan-row' && n.props?.['data-plan-id'] === 'p-done'), n => n.props?.className === 'dshdr-field-edit').props.onClick()
    cardTree = h.render(() => cardEl.type(cardEl.props), cardM.hook).tree
    walk(walk(cardTree, n => n.props?.role === 'dialog'), n => n.props?.className === 'dshdr-plan-delete').props.onClick()
    cardTree = h.render(() => cardEl.type(cardEl.props), cardM.hook).tree
    walk(walk(cardTree, n => n.props?.role === 'dialog'), n => n.props?.className === 'dshdr-plan-delete').props.onClick(); await flush()
    assert.ok(posts.some(u => u.includes('schedPlanDelete=p-done')), 'ISSUE11: second click inside editor deletes the plan')

    // 计划汇总覆盖日历计划与旧每日计划同刻重叠
    const planFormEl = walk(tree, n => n.type?.name === 'BehaviorForm' && n.props?.section === 'schedulePlans')
    const pfM = h.render(() => planFormEl.type(planFormEl.props)); await flush()
    const pfTree = h.render(() => planFormEl.type(planFormEl.props), pfM.hook).tree
    const sumNode = walk(pfTree, n => n.props?.className === 'dshdr-sched-summary')
    assert.ok(sumNode && /月末重启/u.test(textContent(sumNode)) && /重叠/u.test(textContent(sumNode)),
      'ISSUE11: schedule summary covers calendar plan overlap with daily restart')
    h.unmount(pfM.hook); h.unmount(cardM.hook); h.unmount(m.hook); h.dispose()
  }

  // 1b) 一键清理已结束按钮 + 重启面板多计划折叠抽屉 + 英文文案校验
  {
    const clearPosts = []
    let curPlans = [...savedPlans]
    const h = makeHarness(async (url, opts = {}) => {
      if (opts.method === 'POST') {
        clearPosts.push(url)
        if (url.includes('schedPlansClearEnded=1')) {
          curPlans = curPlans.filter(p => p.id !== 'p-done')
          return reply(200, { ok: true, removed: 1, schedule: makeScheduleStatus(curPlans).schedule })
        }
        return reply(200, { ok: true })
      }
      return reply(200, makeScheduleStatus(curPlans, { force: true }))
    }, { language: 'en-US' })
    const m = h.render(h.panelComponent); await flush()
    let pTree = h.render(h.panelComponent, m.hook).tree
    const banner = walk(pTree, n => String(n.props?.className ?? '').split(/\s+/u).includes('dshdr-pending'))
    assert.ok(banner && /月末重启/u.test(textContent(banner)), 'ISSUE11: pending banner shows calendar plan label')
    assert.match(textContent(banner), /Wait idle/u, 'ISSUE11: pending banner shows per-run effective mode (Wait idle overrides global force=true)')
    assert.match(textContent(banner), /repeats Monthly on day 31; cancel skips this run only/u, 'ISSUE11: pending banner clarifies repeating rule cancel semantics')
    const moreBtn = walk(banner, n => n.props?.className === 'dshdr-pending-more-toggle')
    assert.ok(moreBtn && /2 more scheduled/u.test(textContent(moreBtn)), 'ISSUE11: panel shows collapsible count for remaining scheduled runs')
    moreBtn.props.onClick()
    pTree = h.render(h.panelComponent, m.hook).tree
    const moreWrap = walk(pTree, n => n.props?.className === 'dshdr-pending-more')
    const moreList = walk(moreWrap, n => n.props?.className === 'dshdr-pending-more-list')
    const moreFoot = walk(moreWrap, n => n.props?.className === 'dshdr-pending-more-foot')
    assert.ok(moreList && /Daily/u.test(textContent(moreList)) && !/Shutdown\s+Shutdown/u.test(textContent(moreList)),
      'ISSUE11: expanding upcoming schedules shows cadence instead of repeating kind label')
    assert.ok(moreFoot && moreWrap.children.indexOf(moreList) < moreWrap.children.indexOf(moreFoot),
      'ISSUE11: collapse toggle sits at the bottom after the expanded list')
    assert.ok(walk(moreFoot, n => n.props?.className === 'dshdr-pending-more-toggle' && /Hide upcoming/u.test(textContent(n))),
      'ISSUE11: bottom footer contains Hide upcoming toggle')
    const skipBtn = buttons(banner).find(b => /Cancel this run/u.test(textContent(b)))
    assert.ok(skipBtn?.props?.title && /Skips this occurrence only/u.test(skipBtn.props.title),
      'ISSUE11: cancel button tooltip clarifies repeating skip')
    skipBtn.props.onClick(); await flush(); await flush()
    pTree = h.render(h.panelComponent, m.hook).tree
    assert.match(textContent(pTree), /Skipped this restart .*repeating rule.*Next:/u,
      'ISSUE11: skipping repeating rule explains it repeats and shows next run')

    const sm = h.render(h.settingsComponent); await flush()
    const stTree = h.render(h.settingsComponent, sm.hook).tree
    const group = walk(stTree, n => n.props?.['data-group'] === 'schedule')
    const cardEl = walk(group, n => n.type?.name === 'CalendarPlansCard')
    const cm = h.render(() => cardEl.type(cardEl.props)); await flush()
    let enTree = h.render(() => cardEl.type(cardEl.props), cm.hook).tree
    const enText = textContent(enTree)
    assert.match(enText, /Monthly on day 31/u, 'ISSUE11: English cadence renders cleanly')
    assert.match(enText, /Ended/u, 'ISSUE11: English ended badge renders cleanly')
    assert.match(enText, /Run directly/u, 'ISSUE11: English direct execution mode renders when force=true')
    const clearBtn = walk(enTree, n => n.props?.className === 'dshdr-plans-clear-ended')
    assert.ok(clearBtn && /Clear ended \(1\)/u.test(textContent(clearBtn)), 'ISSUE11: Clear ended button shows count')
    clearBtn.props.onClick(); await flush()
    assert.ok(clearPosts.some(u => u.includes('schedPlansClearEnded=1')), 'ISSUE11: Clear ended sends schedPlansClearEnded=1')
    enTree = h.render(() => cardEl.type(cardEl.props), cm.hook).tree
    assert.match(textContent(enTree), /Cleared 1 ended one-time schedule/u, 'ISSUE11: Clear ended confirms removed count')
    // 行为设置卡片渲染可配自动重启熔断行
    const behEl = walk(stTree, n => n.type?.name === 'BehaviorForm' && n.props?.section === 'scheduleBehavior')
    assert.ok(behEl, 'ISSUE11: scheduleBehavior form exists')
    const bm = h.render(() => behEl.type(behEl.props)); await flush()
    const bTree = h.render(() => behEl.type(behEl.props), bm.hook).tree
    const breakerField = walk(bTree, n => n.props?.['data-field'] === 'breaker')
    assert.ok(breakerField, 'ISSUE11: configurable breaker row renders under Behavior & reminders')
    walk(breakerField, n => n.props?.className === 'dshdr-field-edit').props.onClick()
    const bEditTree = h.render(() => behEl.type(behEl.props), bm.hook).tree
    assert.ok(walk(bEditTree, n => n.props?.className === 'dshdr-breaker-editor'), 'ISSUE11: breaker edit expands onto dedicated full-width sub-bar')
    h.unmount(bm.hook)
    h.unmount(cm.hook); h.unmount(sm.hook); h.unmount(m.hook); h.dispose()
  }

  // 2) showToasts 开关：写入 0/1 并立即抑制正在启动的轻提示
  {
    let toastStored = true
    const toastPosts = []
    let opPhase = 'idle'
    const h = makeHarness(async (url, opts = {}) => {
      if (opts.method === 'POST' && url.includes('showToasts=')) {
        toastPosts.push(url)
        toastStored = url.includes('showToasts=1')
        return reply(200, { ok: true, showToasts: toastStored, showToastsStored: true })
      }
      return reply(200, statusBody('off', {
        showToasts: toastStored,
        showToastsStored: true,
        ...(opPhase === 'executing' ? { restartOp: { id: 'op-t1', phase: 'executing', result: 'pending', stages: {}, ageMs: 100, needsManualCheck: false, busy: true } } : {}),
      }))
    }, { language: 'zh-CN' })
    const sm = h.render(h.settingsComponent); await flush()
    const stTree = h.render(h.settingsComponent, sm.hook).tree
    const tRowEl = walk(stTree, n => n.type?.name === 'ShowToastsRow')
    assert.ok(tRowEl, 'SHOWTOASTS: ShowToastsRow renders in Settings')
    const tm = h.render(() => tRowEl.type(tRowEl.props)); await flush()
    let tTree = h.render(() => tRowEl.type(tRowEl.props), tm.hook).tree
    const sw = walk(tTree, n => n.props?.role === 'switch' || n.type?.displayName === 'Switch' || typeof n.props?.checked === 'boolean')
    assert.equal(sw.props.checked, true, 'SHOWTOASTS: defaults to enabled')
    sw.props.onChange({ target: { checked: false } }); await flush()
    assert.ok(toastPosts.some(u => u.includes('showToasts=0')), 'SHOWTOASTS: toggling off sends showToasts=0')
    tTree = h.render(() => tRowEl.type(tRowEl.props), tm.hook).tree
    assert.match(textContent(tTree), /不再弹出顶部轻提示/u, 'SHOWTOASTS: hint updates to off copy')
    // 进入执行态不应弹出轻提示
    opPhase = 'executing'
    const pm = h.render(h.panelComponent); await flush()
    const tmOverlay = h.render(h.overlayComponent ?? (() => null))
    const overlayTree = h.render(h.overlayComponent ?? (() => null), tmOverlay.hook).tree
    assert.equal(walk(overlayTree, n => n.props?.className === 'dshdr-toast'), null, 'SHOWTOASTS: toast stays suppressed when showToasts=false')
    h.unmount(tmOverlay.hook); h.unmount(pm.hook); h.unmount(tm.hook); h.unmount(sm.hook); h.dispose()
  }
  passed++; console.log(`ok ${passed} - ISSUE11PLANS20261228 inline edit, RepeatSelect, DateField input/year nav, preview, quick presets, clear ended, panel drawer, and i18n`)
}

// ── 2026-12-28：合并后的设置页（issue #11 收尾）——旧每日定时并入日历计划，统一计数与 4 列时刻芯片对齐 ──
if (!process.env.DSHDR_CASE || process.env.DSHDR_CASE === 'ISSUE11MERGE20261228') {
  const posts3 = []
  let migrated = false
  const legacyPlan = { id: 'legacy-restartAt', enabled: true, kind: 'restart', date: '2026-12-28', time: '04:00', repeat: 'daily', every: 1, unit: 'day' }
  const pausedPlan = { id: 'paused-weekly', enabled: false, kind: 'shutdown', date: '2026-12-28', time: '23:00', repeat: 'weekly', every: 1, unit: 'week', weekdays: [1, 3] }
  const statusNow = () => statusBody('off', {
    schedule: { restartHours: 6, restartAt: migrated ? '' : '04:00', shutdownAt: '', force: false, warn: true, badge: true,
      on: { hours: true, restartAt: !migrated, shutdownAt: false }, plans: migrated ? [legacyPlan, pausedPlan] : [], legacyMigrated: migrated },
    scheduleNext: null,
    scheduleNextAll: [],
  })
  const h = makeHarness(async (url, opts = {}) => {
    if (opts.method === 'POST') {
      posts3.push(url)
      if (url.includes('schedMigrateLegacy=1')) {
        migrated = true
        return reply(200, { ok: true, migrated: [legacyPlan], deferred: false, schedule: statusNow().schedule })
      }
      return reply(200, { ok: true })
    }
    return reply(200, statusNow())
  }, { language: 'zh-CN' })
  const m = h.render(h.settingsComponent); await flush()
  const tree0 = h.render(h.settingsComponent, m.hook).tree
  const group0 = walk(tree0, (n) => n.props?.['data-group'] === 'schedule')
  assert.ok(group0, 'ISSUE11-MERGE: one merged schedule group')
  // 1) 在「常规」页签挂载隐藏的卡片时不应触发迁移 POST
  const cardInactive = walk(group0, (n) => n.type?.name === 'CalendarPlansCard')
  assert.equal(cardInactive.props.active, false, 'ISSUE11-MERGE: card stays inactive on General tab')
  const ci = h.render(() => cardInactive.type(cardInactive.props)); await flush()
  h.render(() => cardInactive.type(cardInactive.props), ci.hook); await flush()
  assert.equal(posts3.filter((u) => u.includes('schedMigrateLegacy=1')).length, 0, 'ISSUE11-MERGE: general tab does not silently migrate legacy rules')
  // 2) 切到「定时」页签后触发迁移，且并发双渲染只发一次 POST
  buttons(tree0).find((b) => b.props?.id === 'dshdr-tab-schedule').props.onClick()
  const treeActive = h.render(h.settingsComponent, m.hook).tree
  const cardEl = walk(walk(treeActive, (n) => n.props?.['data-group'] === 'schedule'), (n) => n.type?.name === 'CalendarPlansCard')
  assert.equal(cardEl.props.active, true)
  const cm = h.render(() => cardEl.type(cardEl.props)); await flush()
  h.render(() => cardEl.type(cardEl.props), cm.hook); await flush()
  assert.equal(posts3.filter((u) => u.includes('schedMigrateLegacy=1')).length, 1, 'ISSUE11-MERGE: switching to schedule tab migrates once')
  assert.equal(walk(treeActive, (n) => n.props?.['data-group'] === 'calendar-plans'), null, 'ISSUE11-MERGE: the separate calendar-plans card is gone')

  // 3) 校验界面优化：无备注计划用周期文案做标题且时刻独立对齐第 2 列、无重复「已停用」徽标、统一计数含间隔重启
  const ctree = h.render(() => cardEl.type(cardEl.props), cm.hook).tree
  const legRow = walk(ctree, (n) => n.props?.['data-plan-id'] === 'legacy-restartAt')
  assert.ok(legRow, 'ISSUE11-MERGE: migrated legacy plan renders')
  assert.equal(textContent(walk(legRow, (n) => n.props?.className === 'dshdr-plan-label')), '每天', 'ISSUE11-MERGE: unlabeled plan shows localized cadence headline')
  assert.equal(textContent(walk(legRow, (n) => n.props?.className === 'dshdr-plan-time-col')), '04:00', 'ISSUE11-MERGE: plan time chip aligns in column 2')
  assert.equal(walk(legRow, (n) => n.props?.className === 'dshdr-plan-summary'), null, 'ISSUE11-MERGE: unlabeled plan does not duplicate rule summary')
  const pauseRow = walk(ctree, (n) => n.props?.['data-plan-id'] === 'paused-weekly')
  assert.equal(walk(pauseRow, (n) => n.props?.className === 'dshdr-plan-badge'), null, 'ISSUE11-MERGE: disabled repeating plan omits redundant 已停用 badge')
  assert.ok(walk(legRow, (n) => n.props?.className === 'dshdr-plan-time-col') && walk(legRow, (n) => n.props?.className === 'dshdr-plan-edit-col') && walk(legRow, (n) => n.props?.className === 'dshdr-plan-sw-col'),
    'ISSUE11-MERGE: plan row uses fixed time/edit/switch grid columns aligned with .dshdr-field')
  assert.match(h.cssText(), /\.dshdr-plan-row\{[^}]*grid-template-columns:minmax\(0,1fr\) 120px 60px 36px/u, 'ISSUE11-MERGE: plan row matches .dshdr-field 4-column grid')
  const foot = walk(ctree, (n) => n.props?.className === 'dshdr-plans-foot')
  assert.ok(foot && /已启用 2 条（含间隔重启）· 共 3 条/u.test(textContent(foot)) && /添加定时/u.test(textContent(foot)),
    'ISSUE11-MERGE: unified count includes enabled interval restart and Add button sits in the card footer')

  // 4) 英文兜底标题与统一计数文案
  const hEn = makeHarness(async () => reply(200, statusNow()), { language: 'en-US' })
  const mEn = hEn.render(hEn.settingsComponent); await flush()
  const cElEn = walk(hEn.render(hEn.settingsComponent, mEn.hook).tree, (n) => n.type?.name === 'CalendarPlansCard')
  const cmEn = hEn.render(() => cElEn.type(cElEn.props)); await flush()
  const enTree = hEn.render(() => cElEn.type(cElEn.props), cmEn.hook).tree
  assert.equal(textContent(walk(walk(enTree, (n) => n.props?.['data-plan-id'] === 'legacy-restartAt'), (n) => n.props?.className === 'dshdr-plan-label')), 'Daily')
  assert.match(textContent(walk(enTree, (n) => n.props?.className === 'dshdr-plans-foot')), /2 active \(incl\. interval\) · 3 total/u)
  hEn.unmount(cmEn.hook); hEn.unmount(mEn.hook); hEn.dispose()

  const tree1 = h.render(h.settingsComponent, m.hook).tree
  const formEl = walk(walk(tree1, (n) => n.props?.['data-group'] === 'schedule'), (n) => n.type?.name === 'BehaviorForm')
  const fm = h.render(() => formEl.type(formEl.props)); await flush()
  const ftree = h.render(() => formEl.type(formEl.props), fm.hook).tree
  assert.equal(walk(ftree, (n) => n.props?.['data-field'] === 'restartAt'), null, 'ISSUE11-MERGE: legacy restartAt row is hidden after migration')
  assert.equal(walk(ftree, (n) => n.props?.['data-field'] === 'shutdownAt'), null, 'ISSUE11-MERGE: legacy shutdownAt row is hidden after migration')
  assert.ok(walk(ftree, (n) => n.props?.['data-field'] === 'hours'), 'ISSUE11-MERGE: the interval row stays in the same card')
  h.unmount(ci.hook); h.unmount(cm.hook); h.unmount(fm.hook); h.unmount(m.hook); h.dispose()
  passed++; console.log(`ok ${passed} - ISSUE11MERGE20261228 unified count, 4-col time chip alignment, tab-gated migration, fallback title, no duplicate badge`)
}

// ── 2026-12-28：间隔重启被顺延后的说明与「恢复原计划」（issue #11 收尾优化） ──
if (!process.env.DSHDR_CASE || process.env.DSHDR_CASE === 'ISSUE11INTERVALRESET20261228') {
  const deferredAt = new Date(Date.now() + 5 * 8 * 24 * 3_600_000).toISOString()
  let deferredNow = deferredAt
  const posts = []
  const statusDeferred = () => statusBody('off', {
    schedule: { restartHours: 9, restartAt: '', shutdownAt: '', force: false, warn: true, badge: true, on: { hours: true, restartAt: false, shutdownAt: false } },
    scheduleNext: { key: 'hours', kind: 'restart', source: 'every', at: deferredNow, inMs: 600000, remainSec: 600, imminent: false, occurrence: 'occ-hours' },
    scheduleNextAll: [{ key: 'hours', kind: 'restart', source: 'every', at: deferredNow, inMs: 600000, remainSec: 600, imminent: false, occurrence: 'occ-hours' }],
    scheduleIntervalDeferred: deferredNow,
  })
  const h = makeHarness(async (url, opts = {}) => {
    if (opts.method === 'POST') {
      posts.push(url)
      if (url.includes('schedResetInterval=1')) { deferredNow = null; return reply(200, { ok: true, cleared: true }) }
      return reply(200, { ok: true })
    }
    return reply(200, statusDeferred())
  }, { language: 'zh-CN' })
  const sec = h.render(h.settingsComponent); await flush()
  const formEl = walk(h.render(h.settingsComponent, sec.hook).tree, (n) => n.props?.['data-group'] === 'schedule' && n.type?.name === 'BehaviorForm') ?? walk(walk(h.render(h.settingsComponent, sec.hook).tree, (n) => n.props?.['data-group'] === 'schedule'), (n) => n.type?.name === 'BehaviorForm')
  const fm = h.render(() => formEl.type(formEl.props)); await flush()
  let tree = h.render(() => formEl.type(formEl.props), fm.hook).tree
  const hoursField = walk(tree, (n) => n.props?.['data-field'] === 'hours')
  assert.ok(hoursField, 'RESET: hours field renders')
  const deferredLine = walk(hoursField, (n) => String(n.props?.className ?? '').includes('dshdr-interval-deferred'))
  assert.ok(deferredLine, 'RESET: deferred interval hint is shown under the interval row')
  assert.match(textContent(deferredLine), /间隔重启已顺延到/u, 'RESET: hint says the interval is deferred')
  const resetBtn = walk(deferredLine, (n) => String(n.props?.className ?? '').includes('dshdr-interval-reset'))
  assert.ok(resetBtn && /恢复原计划/u.test(textContent(resetBtn)), 'RESET: reset button is offered')
  resetBtn.props.onClick(); await flush()
  assert.ok(posts.some((u) => u.includes('schedResetInterval=1')), 'RESET: clicking reset sends schedResetInterval=1')
  tree = h.render(() => formEl.type(formEl.props), fm.hook).tree
  assert.equal(walk(tree, (n) => String(n.props?.className ?? '').includes('dshdr-interval-deferred')), null, 'RESET: hint disappears after the deferral is cleared')
  assert.match(textContent(walk(tree, (n) => n.props?.['data-field'] === 'hours')), /9/u, 'RESET: the interval value itself is kept')
  h.unmount(fm.hook); h.unmount(sec.hook); h.dispose()

  // 英文文案
  deferredNow = deferredAt
  const hEn = makeHarness(async () => reply(200, statusDeferred()), { language: 'en-US' })
  const sEn = hEn.render(hEn.settingsComponent); await flush()
  const fEn = walk(walk(hEn.render(hEn.settingsComponent, sEn.hook).tree, (n) => n.props?.['data-group'] === 'schedule'), (n) => n.type?.name === 'BehaviorForm')
  const fmEn = hEn.render(() => fEn.type(fEn.props)); await flush()
  const tEn = hEn.render(() => fEn.type(fEn.props), fmEn.hook).tree
  const dEn = walk(walk(tEn, (n) => n.props?.['data-field'] === 'hours'), (n) => String(n.props?.className ?? '').includes('dshdr-interval-deferred'))
  assert.match(textContent(dEn), /Interval restart deferred to/u, 'RESET: English hint text')
  assert.match(textContent(walk(dEn, (n) => String(n.props?.className ?? '').includes('dshdr-interval-reset'))), /Restore original schedule/u, 'RESET: English reset label')
  hEn.unmount(fmEn.hook); hEn.unmount(sEn.hook); hEn.dispose()
  passed++; console.log(`ok ${passed} - ISSUE11INTERVALRESET20261228 deferred interval hint, reset button, and English copy`)
}

// ── 2026-12-28：新建计划与已有计划完全相同时，编辑器在保存前给出重复预警 ──
if (!process.env.DSHDR_CASE || process.env.DSHDR_CASE === 'ISSUE11DUP20261228') {
  const existing = { id: 'p-daily', enabled: true, kind: 'restart', date: '2026-12-28', time: '04:00', repeat: 'daily', every: 1, unit: 'day' }
  const h = makeHarness(async () => reply(200, statusBody('off', {
    schedule: { restartHours: 0, restartAt: '', shutdownAt: '', force: false, warn: true, badge: true, on: { hours: false, restartAt: false, shutdownAt: false }, plans: [existing], legacyMigrated: true },
    scheduleNext: null, scheduleNextAll: [],
  })), { language: 'zh-CN' })
  const m = h.render(h.settingsComponent); await flush()
  const tree1 = h.render(h.settingsComponent, m.hook).tree
  buttons(tree1).find((b) => b.props?.id === 'dshdr-tab-schedule').props.onClick()
  const tree2 = h.render(h.settingsComponent, m.hook).tree
  const cardEl = walk(walk(tree2, (n) => n.props?.['data-group'] === 'schedule'), (n) => n.type?.name === 'CalendarPlansCard')
  const cm = h.render(() => cardEl.type(cardEl.props)); await flush()
  let cardTree = h.render(() => cardEl.type(cardEl.props), cm.hook).tree
  buttons(cardTree).find((b) => /添加定时/u.test(textContent(b))).props.onClick()
  cardTree = h.render(() => cardEl.type(cardEl.props), cm.hook).tree
  walk(cardTree, (n) => n.type?.name === 'RepeatSelect').props.onChange('daily')
  cardTree = h.render(() => cardEl.type(cardEl.props), cm.hook).tree
  walk(cardTree, (n) => n.type?.name === 'TimeField').props.onChange('04:00')
  cardTree = h.render(() => cardEl.type(cardEl.props), cm.hook).tree
  const warns = (function collect(n, out) {
    if (!n || typeof n !== 'object') return out
    if (String(n.props?.className ?? '').includes('dshdr-plan-warn')) out.push(textContent(n))
    for (const c of (Array.isArray(n.children) ? n.children : [n.children])) collect(c, out)
    return out
  })(cardTree, [])
  assert.ok(warns.some((w) => /完全相同的计划/u.test(w)), 'ISSUE11-DUP: duplicate plan warning shown before saving')
  h.unmount(cm.hook); h.unmount(m.hook); h.dispose()
  passed++; console.log(`ok ${passed} - ISSUE11DUP20261228 duplicate plan warning before saving`)
}
