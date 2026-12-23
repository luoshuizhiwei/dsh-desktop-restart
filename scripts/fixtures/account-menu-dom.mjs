// Deliberately small DOM fixture: selectors, event delegation, and explicit
// MutationObserver delivery. This proves plugin contracts, not Electron layout.
export function accountMenuDOM(scenario = 'normal') {
  const observers = new Set()
  const docListeners = new Map()
  let constructed = 0
  const insertEvents = []
  let body
  function matches(node, selector) {
    // 2026-11-03 issue #3：补上类选择器。此前完全忽略 `.foo`，导致
    // `querySelector('.dsh-claude-account-inject')` 会匹配到任何节点 ——
    // 「皮肤容器在不在」这类判定在夹具里永远为真，测不出真实行为。
    const tag = selector.match(/^[a-z]+/iu)?.[0]
    if (tag && tag !== node.tagName) return false
    for (const cls of selector.matchAll(/\.([\w-]+)/gu)) {
      const owned = String(node.className ?? '').split(/\s+/u).filter(Boolean)
      if (!owned.includes(cls[1])) return false
    }
    // 2026-12-21：支持 ~= （主题/插件用 data-dsh-claude-part~="menu-item-icon" 这类空格分隔 token 选择器）。
    for (const match of selector.matchAll(/\[([^\]=~*^$|]+)(?:([~*^$|]?=)"([^"]*)")?\]/gu)) {
      const name = match[1], op = match[2], expected = match[3]
      if (!node.attributes.has(name)) return false
      if (expected === undefined) continue
      const actual = String(node.getAttribute(name) ?? '')
      if (op === '~=') { if (!actual.split(/\s+/u).includes(expected)) return false }
      else if (op === '*=') { if (!actual.includes(expected)) return false }
      else if (actual !== expected) return false
    }
    return true
  }
  class Node {
    constructor(tag) { this.tagName = tag; this.attributes = new Map(); this.children = []; this.parentElement = null; this.style = {}; this.dataset = {}; this.className = ''; this.listeners = new Map(); this.ownText = '' }
    setAttribute(key, value) { this.attributes.set(key, String(value)) }
    getAttribute(key) { return this.attributes.get(key) ?? null }
    removeAttribute(key) { this.attributes.delete(key) }
    appendChild(node) {
      node.remove(); this.children.push(node); node.parentElement = this
      if (scenario === 'append-failure' && node.attributes.has('data-dshdr-account-inject')) throw new Error('simulated append rejection after attachment')
      return node
    }
    insertBefore(node, reference) {
      if (reference !== null && reference.parentElement !== this) throw new Error('NotFoundError: reference is not a child')
      node.remove(); this.children.splice(reference === null ? this.children.length : this.children.indexOf(reference), 0, node); node.parentElement = this
      if (node.attributes.has('data-dshdr-account-inject')) insertEvents.push({visibility:node.style.visibility,parent:this,reference})
      // Retain the legacy append-failure case for the insertion API now used.
      if (scenario === 'append-failure' && node.attributes.has('data-dshdr-account-inject')) throw new Error('simulated insertion rejection after attachment')
      return node
    }
    remove() { if (this.parentElement) { this.parentElement.children = this.parentElement.children.filter(n => n !== this); this.parentElement = null } }
    get firstElementChild() { return this.children[0] ?? null }
    get nextSibling() { if (!this.parentElement) return null; const i = this.parentElement.children.indexOf(this); return this.parentElement.children[i + 1] ?? null }
    contains(node) { return node === this || this.children.some(child => child.contains(node)) }
    get isConnected() { return this === body || this.parentElement?.isConnected === true }
    get textContent() { return this.ownText + this.children.map(n => n.textContent).join('') }
    set textContent(value) { this.ownText = String(value); for (const child of this.children) child.parentElement = null; this.children = [] }
    querySelectorAll(selector) { return this.children.flatMap(n => [...(matches(n, selector) ? [n] : []), ...n.querySelectorAll(selector)]) }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
    closest(selector) { return matches(this, selector) ? this : this.parentElement?.closest(selector) ?? null }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type).add(fn) }
    removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn) }
  }
  body = new Node('body')
  // Mutation records belong only to observers already observing at mutation time.
  // A listener installed later must never receive an earlier body append.
  const pendingMicrotask = { scheduled: false }
  const pendingBodyRecords = new Map()
  const scheduleBodyNotify = record => {
    for (const observer of observers) {
      if (!observer.targets.some(entry => entry.target === body && entry.options.childList)) continue
      if (!pendingBodyRecords.has(observer)) pendingBodyRecords.set(observer,[])
      pendingBodyRecords.get(observer).push(record)
    }
    if (!pendingBodyRecords.size || pendingMicrotask.scheduled) return
    pendingMicrotask.scheduled = true
    queueMicrotask(() => {
      pendingMicrotask.scheduled = false
      const batches=[...pendingBodyRecords];pendingBodyRecords.clear()
      for (const [observer,records] of batches) if (observers.has(observer)) observer.callback(records)
    })
  }
  const rawBodyAppend = body.appendChild.bind(body)
  body.appendChild = node => { const result=rawBodyAppend(node);scheduleBodyNotify({type:'childList',target:body,addedNodes:[node],removedNodes:[]});return result }
  const rawBodyInsert = body.insertBefore.bind(body)
  body.insertBefore = (node,ref) => {const result=rawBodyInsert(node,ref);scheduleBodyNotify({type:'childList',target:body,addedNodes:[node],removedNodes:[]});return result}
  const head = new Node('head')
  const trigger = new Node('button')
  trigger.setAttribute('aria-haspopup', 'menu')
  trigger.setAttribute('data-collapsed', 'false')
  if (scenario !== 'wrong-launcher') trigger.setAttribute('data-signed-out', 'false')
  trigger.setAttribute('aria-expanded', 'false')
  body.appendChild(trigger)
  const menu = new Node('div')
  menu.setAttribute('role', 'menu'); menu.setAttribute('data-menu-material', 'translucent')
  // 2026-10-30: 宿主菜单的真实伴随节点（j1 渲染的 data-menu-backing），常驻 body。
  const backing = new Node('div')
  backing.setAttribute('data-menu-backing', ''); backing.setAttribute('aria-hidden', 'true')
  // Observed in Electron 2026-10-29: material precedes the presentation viewport.
  const material = new Node('div')
  material.className = '_material_ri079_21'; material.setAttribute('aria-hidden','true')
  menu.appendChild(material)
  const viewport = new Node('div')
  viewport.setAttribute('role', 'presentation'); viewport.className = 'official_viewport'
  menu.appendChild(viewport)
  const itemWrap = new Node('div'); itemWrap.className = 'official_itemWrap'
  const contactWrap = new Node('div'); contactWrap.className = 'official_itemWrap'
  const signoutWrap = new Node('div'); signoutWrap.className = 'official_itemWrap'
  const seed = new Node('button')
  seed.setAttribute('role', 'menuitem'); seed.textContent = 'Settings'; seed.className = 'official_item'
  const signout = new Node('button')
  signout.setAttribute('role', 'menuitem'); signout.textContent = 'Sign out'; signout.className = 'official_item'
  seed.setAttribute('data-host-id', scenario === 'signed-out' ? 'signin' : 'settings')
  signout.setAttribute('data-host-id', 'signout')
  const contact = new Node('button')
  contact.setAttribute('role', 'menuitem'); contact.setAttribute('data-host-id', 'contact'); contact.textContent = 'Feedback'; contact.className = 'official_item'
  const separator = new Node('div'); separator.setAttribute('role', 'separator')
  const footer = new Node('div'); footer.setAttribute('role', 'presentation'); footer.className = 'official_footer'
  const footerItem = new Node('button'); footerItem.setAttribute('role', 'menuitem'); footerItem.setAttribute('data-host-id', 'footer'); footerItem.textContent = 'Secondary'
  if (scenario !== 'empty') {
    if (scenario === 'signed-out') { seed.textContent = 'Sign in'; itemWrap.appendChild(seed); viewport.appendChild(itemWrap) }
    else {
      if (scenario === 'grouped') itemWrap.appendChild(separator)
      itemWrap.appendChild(seed); contactWrap.appendChild(contact); signoutWrap.appendChild(signout)
      viewport.appendChild(itemWrap); viewport.appendChild(contactWrap); viewport.appendChild(signoutWrap)
    }
  }
  if (scenario === 'grouped' || scenario === 'footer-only') { footer.appendChild(footerItem); menu.appendChild(footer) }
  if (scenario === 'staged') { itemWrap.remove(); contactWrap.remove() }
  if (scenario === 'footer-only') { for (const child of [...viewport.children]) child.remove() }
  if (scenario === 'no-presentation') viewport.removeAttribute('role')
  // 2026-12-20：Claude 风格主题「重绘账户区」时的账号弹层形态（v0.23.4 实测结构）：
  // 主题在 viewport 最前面插入 .dsh-claude-account-inject，里面依次是账号名头部、
  // 我们的 sr-only 文本镜像（embed）、一份静态的「重启应用」镜像按钮（点击先关菜单、
  // 再把点击转给 __dshActivator 指向的页脚原按钮），以及另一段 sr-only 镜像。
  // 原生菜单项（Settings / Sign out…）仍由宿主渲染在容器后面。
  let claudeInject = null
  let claudeHeader = null
  let claudeMirror = null
  let claudeBadge = null
  let claudeEmbed0 = null
  let claudeEmbed2 = null
  if (scenario === 'claude') {
    // 2026-12-21：按真实主题 DOM 补齐原生项的结构（主题样式只认 .i9XceG_itemWrap > [role=menuitem]
    // 以及带 data-dsh-claude-part 的图标/文字类名）；embed 里装的是我们页脚的 sr-only 文本。
    seed.className = 'i9XceG_item'
    itemWrap.className = 'i9XceG_itemWrap'; itemWrap.setAttribute('data-dsh-claude-part', 'menu-item')
    const seedIcon = new Node('span'); seedIcon.className = 'i9XceG_itemIcon'; seedIcon.setAttribute('data-dsh-claude-part', 'menu-item-icon'); seedIcon.setAttribute('aria-hidden', 'true')
    const seedLabel = new Node('span'); seedLabel.className = 'i9XceG_itemLabel'; seedLabel.setAttribute('data-dsh-claude-part', 'menu-item-label'); seedLabel.textContent = '设置'
    seed.ownText = ''; seed.appendChild(seedIcon); seed.appendChild(seedLabel)
    claudeInject = new Node('div'); claudeInject.className = 'dsh-claude-account-inject'
    claudeHeader = new Node('div'); claudeHeader.className = 'dsh-claude-account-popover-header'; claudeHeader.textContent = '23254'
    claudeEmbed0 = new Node('div'); claudeEmbed0.className = 'dsh-claude-popover-embed'; claudeEmbed0.setAttribute('data-embed-index', '0')
    const sr0 = new Node('span'); sr0.className = 'dshdr-sr-only'; sr0.textContent = '有任务正在运行'; claudeEmbed0.appendChild(sr0)
    claudeMirror = new Node('button'); claudeMirror.className = 'dsh-claude-popover-item'; claudeMirror.setAttribute('data-action-index', '1'); claudeMirror.textContent = '重启应用'
    const foot = new Node('div'); foot.className = 'dshdr-foot'
    claudeBadge = new Node('button'); claudeBadge.className = 'dshdr-foot-badge'; foot.appendChild(claudeBadge)
    claudeMirror.__dshActivator = claudeBadge
    claudeEmbed2 = new Node('div'); claudeEmbed2.className = 'dsh-claude-popover-embed'; claudeEmbed2.setAttribute('data-embed-index', '2')
    const sr2 = new Node('span'); sr2.className = 'dshdr-sr-only'; sr2.textContent = '有任务正在运行（1 项）；点两次仍可重启'; claudeEmbed2.appendChild(sr2)
    claudeInject.appendChild(claudeHeader); claudeInject.appendChild(claudeEmbed0); claudeInject.appendChild(claudeMirror); claudeInject.appendChild(claudeEmbed2)
    viewport.insertBefore(claudeInject, viewport.firstElementChild)
  }
  const document = {
    head, body,
    createElement: tag => new Node(tag),
    createElementNS: (_ns, tag) => new Node(tag),
    querySelectorAll: selector => [...head.querySelectorAll(selector), ...body.querySelectorAll(selector)],
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null },
    addEventListener(type, fn) { if (!docListeners.has(type)) docListeners.set(type, new Set()); docListeners.get(type).add(fn) },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn) },
  }
  class MutationObserver {
    constructor(callback) { this.callback = callback; this.targets = []; constructed++; observers.add(this) }
    observe(target, options) { this.targets.push({target, options}); if (scenario === 'observer-failure') throw new Error('simulated observer rejection') }
    disconnect() { this.targets = []; observers.delete(this);pendingBodyRecords.delete(this) }
  }
  function notify(records = []) { for (const observer of [...observers]) observer.callback(records) }
  function clickTrigger() { for (const fn of docListeners.get('click') ?? []) fn({target:trigger}) }
  return {
    document, MutationObserver, menu, material, viewport, itemWrap, footer, separator, seed, trigger, backing,
    claudeInject, claudeHeader, claudeMirror, claudeBadge, claudeEmbed0, claudeEmbed2,
    clickTrigger, notify, insertEvents,
    dispatchKey(event) { for(const fn of docListeners.get('keydown') ?? []) fn(event) },
    prependHostItem({beforeInjected=false, deliver=true} = {}) {
      const wrap = new Node('div'); wrap.className = 'official_itemWrap'
      const item = new Node('button'); item.setAttribute('role','menuitem'); item.setAttribute('data-host-id','new-first'); item.className = 'official_item'; item.textContent='New first'
      wrap.appendChild(item); viewport.insertBefore(wrap,beforeInjected ? viewport.firstElementChild : viewport.children.find(node=>!node.attributes.has('data-dshdr-account-inject')) ?? null)
      if (deliver) notify([{target:viewport,addedNodes:[wrap],removedNodes:[]}]); return item
    },
    rebuildFirstItem() {
      const old = viewport.children.find(node=>!node.attributes.has('data-dshdr-account-inject')); old.remove()
      const wrap = new Node('div'); wrap.className = 'official_itemWrap'
      const item = new Node('button'); item.setAttribute('role','menuitem'); item.setAttribute('data-host-id','settings'); item.className = 'official_item'; item.textContent='Settings rebuilt'
      wrap.appendChild(item); viewport.insertBefore(wrap,viewport.children.find(node=>!node.attributes.has('data-dshdr-account-inject')) ?? null)
      notify([{target:viewport,addedNodes:[wrap],removedNodes:[old]}]); return item
    },
    addStagedItem(id) {
      const wrap = id === 'settings' ? itemWrap : contactWrap
      viewport.insertBefore(wrap,viewport.children.find(node=>!node.attributes.has('data-dshdr-account-inject')) ?? null)
      notify([{target:viewport,addedNodes:[wrap],removedNodes:[]}])
    },
    clickItem() { const button = menu.querySelector('[data-dshdr-account-inject]'); for (const fn of button.listeners.get('click') ?? []) fn({stopPropagation(){}}) },
    open() {
      trigger.setAttribute('aria-expanded', 'true')
      // 2026-10-30 first-open fix 复现：真实宿主在菜单列表之前先向 body 提交
      // data-menu-backing 节点（j1 的 portal + useLayoutEffect 搬移）。旧实现
      // 的发现观察器一次性守卫在这种顺序下首开必失败。
      if (scenario === 'backing-first' && !backing.isConnected) body.appendChild(backing)
      if (scenario !== 'missing' && !menu.isConnected) {
        if (scenario === 'nested') { const wrapper = new Node('div'); body.appendChild(wrapper); wrapper.appendChild(menu) }
        else body.appendChild(menu)
        if (scenario === 'ambiguous') { const other = new Node('div'); other.setAttribute('role','menu'); other.setAttribute('data-menu-material','translucent'); body.appendChild(other) }
      }
      clickTrigger()
    },
    // 模拟宿主两次提交。staged=true：backing 与菜单分两个微任务批次投递
    //（真实 React 分批提交形态 —— 一致性投递合并的盲区由 G5 单独覆盖）；
    // 默认同批合并（既有用例兼容）。
    async openStaged({ staged = false } = {}) {
      // 真实顺序：用户先点击（触发 armDiscovery），React 随后分批提交。
      trigger.setAttribute('aria-expanded', 'true')
      clickTrigger()
      if (scenario !== 'missing' && !menu.isConnected) {
        if (!backing.isConnected) body.appendChild(backing)   // 变更#1: backing
        if (staged) { await Promise.resolve(); await new Promise(r => setImmediate(r)) }
        body.appendChild(menu)                                 // 变更#2: 菜单
      }
    },
    close() { trigger.setAttribute('aria-expanded', 'false'); menu.remove(); notify() },
    injected: () => menu.querySelectorAll('[data-dshdr-account-inject]'),
    observations: () => [...observers].flatMap(observer => observer.targets),
    observerCount: () => constructed,
    listenerCount: () => [...docListeners.values()].reduce((sum, set) => sum + set.size, 0),
    originalSnapshot: () => {
      const snapshot = node => ({attrs:[...node.attributes],className:node.className,text:node.ownText,style:node.style,listeners:[...node.listeners],children:node.children.filter(n => !n.attributes.has('data-dshdr-account-inject')).map(snapshot)})
      return JSON.stringify(snapshot(menu))
    },
  }
}
