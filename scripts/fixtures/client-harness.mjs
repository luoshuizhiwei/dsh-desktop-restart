import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', '..', 'lib', 'client.js'), 'utf8')
function element(type, props, ...children) {
  return { type, props: props ?? {}, children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children }
}

function walk(node, predicate) {
  if (node === null || node === undefined || typeof node !== 'object') return null
  if (predicate(node)) return node
  const children = Array.isArray(node.children) ? node.children : [node.children]
  for (const child of children) {
    const found = walk(child, predicate)
    if (found !== null) return found
  }
  return node.props?.children ? walk(node.props.children, predicate) : null
}

function hookState() {
  return { states: [], cursor: 0, effectMeta: [], pendingEffects: [], effectCursor: 0 }
}

function makeHarness(fetchHandler, options = {}) {
  const clock = options.clock
  let factory
  let activeHook
  let settingsSection
  let settingsRestartRow
  let sidebarRestartAction
  let restartPanel
  let headerRestartButton
  let toastOverlay
  let sweepRow
  let nextTimerId = 1
  const timers = new Map()
  const frames = new Map()
  const registrations = new Map()
  const style = options.existingStyle ?? { dataset: {}, textContent: '' }
  // 2026-12-18：页面可见性（最小化 / 切到别的应用）。默认可见；用例用 setVisibility 切换。
  const env = { visibility: options.visibility ?? 'visible' }
  const document = options.dom?.document ?? {
    querySelector: (selector) => selector === ".dsh-claude-account-inject"
      ? (options.claudeAccountInject === true ? {} : null)
      : (options.existingStyle ? style : null),
    createElement: () => style,
    head: { appendChild() {} },
    body: { querySelectorAll: () => options.menuItems ?? [], hasAttribute: (name) => options.claudeFooterTakeover === true && name === "data-dsh-claude-footer-takeover" },
    querySelectorAll: () => (options.menuItems ?? []).filter(item => item.attributes.has('data-dshdr-hidden')),
    get visibilityState() { return env.visibility },
  }
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: element,
    useState(initial) {
      const hook = activeHook
      const index = hook.cursor++
      if (!(index in hook.states)) hook.states[index] = typeof initial === 'function' ? initial() : initial
      const set = (next) => {
        hook.states[index] = typeof next === 'function' ? next(hook.states[index]) : next
      }
      return [hook.states[index], set]
    },
    useEffect(effect, deps) {
      const hook = activeHook
      const index = hook.effectCursor++
      hook.pendingEffects.push({ index, effect, deps })
    },
    useRef(initial) {
      const hook = activeHook
      const index = hook.cursor++
      if (!(index in hook.states)) hook.states[index] = { current: initial }
      return hook.states[index]
    },
  }
  const window = {
    // 2026-11-13：settingsRow 生产默认已关闭。夹具需要那一行组件在场才能测它的状态文案，
    // 所以在「未显式给 storage」时预置 settingsRow:true；生产默认值由 smoke 断言把关。
    localStorage: options.storage ?? { getItem: (key) => (key === 'dsh-desktop-restart.entries' ? JSON.stringify({ settingsRow: true }) : null), setItem() {} },
    setTimeout(callback, delay) { const id = nextTimerId++; timers.set(id, { callback, delay }); return id },
    clearTimeout(id) { timers.delete(id) },
    requestAnimationFrame(callback) { const id = nextTimerId++; frames.set(id, callback); return id },
    cancelAnimationFrame(id) { frames.delete(id) },
    __ModuleLoader__: { load(definition) { factory = definition.factory } },
    // 测试时钟接缝：只在传了 clock 时暴露，生产没有这个字段
    ...(clock ? { __dshdrNow: () => clock.now } : {}),
  }
  // 2026-12-18：window 事件桩（只在 options.events 时提供，保持旧用例的「没有 addEventListener」不变）。
  const windowListeners = new Map()
  if (options.events) {
    window.addEventListener = (type, fn) => {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set())
      windowListeners.get(type).add(fn)
    }
    window.removeEventListener = (type, fn) => { windowListeners.get(type)?.delete(fn) }
  }
  // 2026-11-22（DR-RESTART-PERF）：客户端启动时会先发一次 ?recoveryOnly=1 的轻量回执查询。
  // 默认在这里直接应答并短路，不交给用例的 fetchHandler —— 否则「第 N 次状态请求」这类
  // 计数会被它提前占用，把一批与回执无关的旧用例全带崩。
  // 需要专门验证这条通道时，用 options.recoveryHandler 自己接管。
  const recoveryHandler = options.recoveryHandler ?? ((url, opts) => reply(200, { ok: true, recoveryId: null }))
  const fetch = (url, options = {}) => String(url).includes('recoveryOnly=1')
    ? recoveryHandler(url, options)
    : fetchHandler(url, options)
  vm.runInNewContext((options.source ?? source)
    .replace("const restartStore = createRestartStore();", "const restartStore = createRestartStore(); window.__testRestartStore = restartStore; window.__testUseRestart = useRestart;")
    .replace("openPanelByLayout = () => {", "window.__testEntryAppearanceOf = entryAppearanceOf; openPanelByLayout = () => {"), {
    window,
    document,
    MutationObserver: options.dom?.MutationObserver,
    // 2026-12-11：可选剪贴板桩（诊断摘要「已复制」路径要能测）。
    navigator: {
      language: options.language ?? 'en-US',
      ...(typeof options.platform === 'string' ? { platform: options.platform } : {}),
      ...(typeof options.clipboard === 'function' ? { clipboard: { writeText: options.clipboard } } : {}),
    },
    fetch,
    console,
    Symbol,
  })
  const plugin = factory((name) => {
    if (name === 'react') return React
    if (name === '@deepseek-ai/dsh-client-ui-primitives' && options.primitives) return options.primitives
    throw new Error(`unexpected module ${name}`)
  })
  // 2026-12-13：可让指定槽位在 inject 时抛错，用来验证「一个槽失效不拖垮整个插件」。
  const throwingSlots = new Set(Array.isArray(options.throwingSlots) ? options.throwingSlots : [])
  const slotEvents = []
  const slotEntries = new Map()
  const slotListeners = new Map()
  const notifySlot = (name) => {
    const list = slotListeners.get(name)
    if (!list) return
    for (const fn of [...list]) fn()
  }
  const slots = {
    inject(name, callback) {
      if (throwingSlots.has(name)) throw new Error('slot "' + name + '" is not declared by this host')
      return callback()
    },
    entriesOfSlot(name) {
      return [...(slotEntries.get(name) ?? [])]
    },
    subscribe(name, fn) {
      let set = slotListeners.get(name)
      if (!set) { set = new Set(); slotListeners.set(name, set) }
      set.add(fn)
      return () => { set.delete(fn) }
    },
    register(spec, component) {
      const key = `${spec.name}:${spec.id ?? spec.key}`
      const entry = { options: spec, component }
      let list = slotEntries.get(spec.name)
      if (!list) { list = []; slotEntries.set(spec.name, list) }
      list.push(entry)
      slotEvents.push({ op: 'register', key, order: spec.order })
      registrations.set(key, component)
      if (spec.name === 'settings.section') settingsSection = component
      if (spec.name === 'settings.general.item') settingsRestartRow = component
      if (spec.name === 'sidebar.footer.action') sidebarRestartAction = component
      if (spec.name === 'main' && spec.key === 'dsh-desktop-restart') restartPanel = component
      if (spec.name === 'conversation.session.header.actions') headerRestartButton = component
      if (spec.name === 'shell.overlay' && spec.id === 'dsh-desktop-restart.toast') toastOverlay = component
      notifySlot(spec.name)
      return () => {
        const cur = slotEntries.get(spec.name)
        if (cur) {
          const idx = cur.indexOf(entry)
          if (idx >= 0) cur.splice(idx, 1)
        }
        slotEvents.push({ op: 'dispose', key })
        registrations.delete(key)
        notifySlot(spec.name)
      }
    },
  }
  if (Array.isArray(options.presetPanels)) {
    for (const preset of options.presetPanels) {
      let list = slotEntries.get('sidebar.panellist')
      if (!list) { list = []; slotEntries.set('sidebar.panellist', list) }
      list.push({ options: preset, component: () => null })
    }
  }
  const pluginCleanups = []
  const layoutCalls = []
  const layoutStub = options.layout === null ? undefined : (options.layout ?? { selectPanel(id) { layoutCalls.push(id) } })
  const pluginCtx = {
    // 2026-12-08 真机教训：`layout` 是 Cordis 服务，未在 inject 里声明就**读属性会抛错**
    //（"cannot get property layout without inject"）。真机首版正是死在这一点上：点击毫无反应。
    // 夹具照真实行为建一个会抛的 getter，任何靠 ctx.layout 的实现都会当场失败。
    get layout() { throw new Error('cannot get property "layout" without inject') },
    get(name) {
      // 2026-10-29 E 系列：可选注入客户端 timer 服务（armLater/expireLater 走
      // harness 的 timers Map，可 fireTimer 快进）；默认不开 —— 既有用例的
      // 「无 timer 服务 → armLater 立即生效」行为保持不变。
      // 2026-12-27：DSH 0.4.0-rc.1 把 timer 服务键改为 std:timer；options.timerKey 可模拟
      // 不同宿主（默认旧键 'timer'，rc.1 用例传 'std:timer'，另一键返回 undefined）。
      if (name === (options.timerKey ?? 'timer') && options.timer) return { timeout: (fn, ms) => window.setTimeout(fn, ms) }
      // 2026-12-08：layout 服务只能经 ctx.get 取（显式读取，不受 inject 声明限制）。
      // options.layout = null 用来模拟「宿主没有该服务」。
      if (name === 'layout') return layoutStub
      // 2026-12-18：额外可选服务（shortcuts 等），用例自己给桩。
      if (options.services && Object.prototype.hasOwnProperty.call(options.services, name)) return options.services[name]
      return name === 'slots' ? slots : undefined
    },
    effect(run) { const cleanup = run(); if (typeof cleanup === "function") pluginCleanups.push(cleanup) },
  }
  plugin.apply(pluginCtx)

  function render(component, hook = hookState(), runEffects = true) {
    hook.cursor = 0
    hook.effectCursor = 0
    hook.pendingEffects = []
    activeHook = hook
    let tree
    try {
      tree = component()
    } finally {
      activeHook = undefined
    }
    if (runEffects) for (const pending of hook.pendingEffects) {
      const previous = hook.effectMeta[pending.index]
      const changed = previous === undefined || pending.deps === undefined
        || pending.deps.length !== previous.deps.length
        || pending.deps.some((value, index) => !Object.is(value, previous.deps[index]))
      if (!changed) continue
      if (typeof previous?.cleanup === 'function') previous.cleanup()
      const cleanup = pending.effect()
      hook.effectMeta[pending.index] = { deps: pending.deps, cleanup }
    }
    return { tree, hook }
  }
  const section = render(settingsSection, hookState(), false)
  sweepRow = walk(section.tree, (node) => node.type?.name === 'SweepRow')
  assert.ok(sweepRow, 'SettingsSection must contain SweepRow')
  return {
    render,
    dispose() { for (const cleanup of pluginCleanups.reverse()) cleanup() },
    store: window.__testRestartStore,
    useRestart: window.__testUseRestart,
    entryAppearanceOf: window.__testEntryAppearanceOf,
    settingsComponent: settingsSection,
    authCookieComponent: walk(section.tree, node => node.type?.name === 'AuthCookieHealth').type,
    hideContactComponent: walk(section.tree, node => node.type?.name === 'HideContactRow').type,
    hideInspectorComponent: walk(section.tree, node => node.type?.name === 'HideInspectorRow').type,
    ignoreSubagentsComponent: walk(section.tree, node => node.type?.name === 'IgnoreSubagentsRow').type,
    activeSlots: () => Array.from(registrations.keys()).sort(),
    slotEvents: () => slotEvents.slice(),
    registerExternalPanel: (spec) => slots.register({ name: 'sidebar.panellist', ...spec }, () => null),
    layoutCalls: () => layoutCalls.slice(),
    settingsRestartComponent: settingsRestartRow,
    sidebarComponent: sidebarRestartAction,
    sweepComponent: sweepRow.type,
    panelComponent: restartPanel,
    headerComponent: headerRestartButton,
    toastComponent: toastOverlay,
    // 注入 <style> 后的完整 CSS 文本（stub 的 style.textContent 被 factory 写入）。
    // 「恰好一次」断言用它推导各 span 在宽/窄屏下的真实可见性 —— 不硬编码。
    cssText: () => String(style.textContent),
    fireTimer(delay) {
      const entry = Array.from(timers.entries()).find(([, timer]) => delay === undefined || timer.delay === delay)
      assert.ok(entry, `timer with delay ${delay ?? 'any'} should exist`)
      timers.delete(entry[0])
      entry[1].callback()
    },
    frameCount() { return frames.size },
    fireFrame() { const pending = [...frames]; frames.clear(); for (const [,callback] of pending) callback() },
    settleMenu() { for (let i=0; frames.size && i<10; i++) this.fireFrame(); assert.equal(frames.size,0,'menu frame work must settle') },
    timerDelays() { return Array.from(timers.values(), (timer) => timer.delay) },
    // 2026-12-18：切页面可见性并派发 window 事件（需要 options.events: true）。
    setVisibility(next) { env.visibility = next },
    fireWindowEvent(type) { for (const fn of Array.from(windowListeners.get(type) ?? [])) fn({ type }) },
    windowListenerCount(type) { return windowListeners.get(type)?.size ?? 0 },
    unmount(hook) {
      for (const entry of hook.effectMeta) if (typeof entry?.cleanup === 'function') entry.cleanup()
      hook.effectMeta = []
    },
  }
}

function reply(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }
}

async function flush() {
  await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
  await Promise.resolve()
}

async function acceptRestart(harness, component) {
  const instance = harness.render(component)
  await flush()
  let tree = harness.render(component, instance.hook).tree
  // 2026-11-23：悬停提示改成「只说状态」后不再含固定说明短语，改用类名/变体定位。
  const findRestart = () => buttons(tree).find((button) => (
    button.props['data-variant'] === 'primary'
    || /dshdr-foot-badge|dshdr-trigger/u.test(String(button.props.className ?? ''))
  ) && button.props.onClick)
  let button = findRestart()
  assert.ok(button, 'restart button exists')
  assert.equal(button.props.disabled, false, 'old terminal state allows a new request')
  button.props.onClick()
  tree = harness.render(component, instance.hook).tree
  button = findRestart()
  button.props.onClick()
  await flush()
  for (let i = 0; i < 3; i += 1) tree = harness.render(component, instance.hook).tree
  return { tree, hook: instance.hook }
}

function buttons(tree) {
  const found = []
  const visit = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (node.type === 'button') found.push(node)
    const children = Array.isArray(node.children) ? node.children : [node.children]
    for (const child of children) visit(child)
  }
  visit(tree)
  return found
}

function buttonWithText(tree, text) {
  const result = buttons(tree).find((button) => button.children === text || button.props['aria-label'] === text)
  assert.ok(result, `button "${text}" should exist`)
  return result
}

function textContent(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (node === null || node === undefined || typeof node !== 'object') return ''
  const children = Array.isArray(node.children) ? node.children : [node.children]
  return children.map(textContent).join(' ')
}


function hintText(tree) {
  const hint = walk(tree, (node) => node.type === 'span' && node.props.className === 'dshdr-set-hint' && node.props['aria-live'] === 'polite')
  return hint?.children ?? ''
}

/**
 * 把一条 prefs 查询应用到夹具的 schedule 上。
 *
 * 2026-12-02：定时「值」与「启用标志」分开了 —— 停用只翻标志、值留着，
 * 所以夹具也按这个口径存，否则界面回读不到开关状态。
 * 口径对齐宿主 lib/index.js 的 prefs 路由。
 * @param {object} schedule - 当前的 schedule。
 * @param {URLSearchParams} q - 查询参数。
 * @returns {object} 更新后的 schedule。
 */
function applySchedulePref(schedule, q) {
  const next = { ...schedule, on: { ...(schedule.on ?? {}) } }
  if (q.has('schedRestartHours')) next.restartHours = Number(q.get('schedRestartHours'))
  if (q.has('schedRestartAt')) next.restartAt = q.get('schedRestartAt')
  if (q.has('schedShutdownAt')) next.shutdownAt = q.get('schedShutdownAt')
  if (q.has('schedForce')) next.force = q.get('schedForce') === '1'
  if (q.has('schedWarn')) next.warn = q.get('schedWarn') === '1'
  if (q.has('schedHoursOn')) next.on.hours = q.get('schedHoursOn') === '1'
  if (q.has('schedRestartAtOn')) next.on.restartAt = q.get('schedRestartAtOn') === '1'
  if (q.has('schedShutdownAtOn')) next.on.shutdownAt = q.get('schedShutdownAtOn') === '1'
  return next
}

/**
 * 按宿主的口径归一化 schedule 的 on 标志。
 *
 * 与 lib/index.js 的 scheduleConfigOf 完全一致：
 * - 值为空 → 一定没启用（清空值就是停用）；
 * - 值非空 → 启用与否看显式标志；没给标志时按「有值即启用」（老设置迁移口径）。
 * @param {object} schedule - 原始 schedule。
 * @returns {object} 带 on 的 schedule。
 */
function normalizeSchedule(schedule) {
  if (schedule === null || typeof schedule !== 'object') return schedule
  const restartHours = Number(schedule.restartHours)
  const restartAt = String(schedule.restartAt ?? '')
  const shutdownAt = String(schedule.shutdownAt ?? '')
  const explicit = schedule.on ?? {}
  const flag = (key, hasValue) => (typeof explicit[key] === 'boolean' ? explicit[key] === true : hasValue)
  return {
    ...schedule,
    on: {
      hours: Number.isFinite(restartHours) && restartHours > 0 && flag('hours', true),
      restartAt: restartAt !== '' && flag('restartAt', true),
      shutdownAt: shutdownAt !== '' && flag('shutdownAt', true),
    },
  }
}

function statusBody(resume = 'off', extras = {}) {
  const body = {
    desktop: true,
    guard: { active: false, tasks: { active: false, turns: 0, queued: 0, jobs: 0 }, installs: { active: false, running: false } },
    entries: { panel: false, footer: false, header: false, settingsRow: false },
    resume,
    // 2026-12-01：真实宿主 /status 一直带这三样；「重启行为」表单靠它们判定宿主是否支持。
    // 夹具默认也给，免得每个用例都要手写；要测「老宿主」的用例显式覆盖成 undefined。
    countdownSeconds: 0,
    warnExpireSeconds: 15,
    schedule: { restartHours: 0, restartAt: '', shutdownAt: '', force: false },
    ...extras,
  }
  // 2026-12-02：宿主 /status 的 schedule 一定带 on（启用标志与值分开），且由宿主归一化。
  // 夹具照同一口径归一化，否则界面读开关状态会和真机对不上。
  body.schedule = normalizeSchedule(body.schedule)
  return body
}


export { source, element, walk, hookState, makeHarness, reply, flush, acceptRestart, buttons, buttonWithText, textContent, hintText, statusBody, applySchedulePref, normalizeSchedule }
