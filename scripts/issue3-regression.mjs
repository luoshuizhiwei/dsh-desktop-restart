// 2026-11-03 issue #3 回归用例
//
// 两件事：
//   A. confirm 态必须是危险色 —— 用户看不到文字变化时，颜色是唯一的信号。
//   B. 皮肤接管账号菜单时：2026-12-20 起改为把实时重启项注入皮肤容器内部（不抢
//      viewport 首位，不与皮肤挤位）；皮肤在但没重绘时照常注入原生菜单。
//
// 运行：node --experimental-vm-modules scripts/issue3-regression.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeHarness, reply, flush, statusBody } from './fixtures/client-harness.mjs';
import { accountMenuDOM } from './fixtures/account-menu-dom.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8');
let passed = 0;

// ── A1. confirm 态配色：三个入口都必须有独立的 confirm 规则 ────────────────
{
  const rules = {
    'sidebar footer': '.dshdr-foot-badge[data-phase=confirm]',
    'session header': '.dshdr-trigger[data-phase=confirm]',
  };
  for (const [entry, selector] of Object.entries(rules)) {
    const at = source.indexOf(selector + '{');
    assert.ok(at !== -1, `A1: ${entry} 必须有 confirm 态样式规则`);
    const rule = source.slice(at, source.indexOf('}', at) + 1);
    assert.match(rule, /state-error-primary/u, `A1: ${entry} 的 confirm 态必须用危险色`);
    assert.doesNotMatch(rule, /label-primary/u, `A1: ${entry} 的 confirm 态不得与 idle 同色（那是 issue #3 的原始缺陷）`);
  }
  passed += 1;
  console.log(`ok ${passed} - A1 confirm 态在侧栏底部与标题栏都改用危险色`);
}

// ── A2. 账号菜单注入项与共用外观函数在 confirm/warn 态都要上危险色 ─────────
{
  const h = makeHarness(async () => reply(200, statusBody('off')), { language: 'zh-CN' });
  const baseAction = {
    phase: 'idle',
    armed: false,
    desktop: true,
    hostEnabled: true,
    waiting: false,
    opBusy: false,
    op: null,
    request: null,
    guardHint: '',
    statusError: '',
    message: '',
    warnAt: 0,
    warnExpireMs: 15000,
    scheduleNext: null,
    remindersOff: false,
  };
  for (const entry of ['account', 'footer', 'header']) {
    const confirmView = h.entryAppearanceOf({ ...baseAction, phase: 'confirm' }, entry);
    assert.equal(confirmView.phase, 'confirm', `A2: ${entry} confirm phase preserved`);
    assert.equal(confirmView.danger, true, `A2: ${entry} confirm must be marked danger`);
    assert.match(confirmView.color, /state-error-primary/u, `A2: ${entry} confirm color must be error-primary`);
    const warnView = h.entryAppearanceOf({ ...baseAction, phase: 'warn', armed: true }, entry);
    assert.equal(warnView.phase, 'warn', `A2: ${entry} warn phase preserved`);
    assert.equal(warnView.danger, true, `A2: ${entry} warn must be marked danger`);
    assert.match(warnView.color, /state-error-primary/u, `A2: ${entry} warn color must be error-primary`);
    const idleView = h.entryAppearanceOf(baseAction, entry);
    assert.equal(idleView.danger, false, `A2: ${entry} idle must not be marked danger`);
    assert.equal(idleView.color, '', `A2: ${entry} idle color must remain unset`);
  }
  h.dispose();
  // 再验证真实渲染到账号菜单 DOM 按钮上的 confirm / warn 染色结果。
  for (const [label, body, expectedPhase] of [
    ['confirm', statusBody('off'), 'confirm'],
    ['warn', statusBody('off', { guard: { active: true, blocked: false, tasks: { active: true, turns: 1, queued: 0, jobs: 0 }, installs: { active: false, running: false } } }), 'warn'],
  ]) {
    const dom = accountMenuDOM();
    const menuHarness = makeHarness(async () => reply(200, body), { dom, timer: true, language: 'zh-CN' });
    await flush();
    dom.open();
    await flush();
    menuHarness.settleMenu();
    const injected = dom.injected();
    assert.equal(injected.length, 1, `A2(${label}): 账号菜单应注入 1 个重启项`);
    assert.equal(injected[0].style.color, '', `A2(${label}): idle 态不应染危险色`);
    dom.clickItem();
    await flush();
    assert.equal(injected[0].getAttribute('data-phase'), expectedPhase, `A2(${label}): 首击应进入 ${expectedPhase}`);
    assert.match(injected[0].style.color, /state-error-primary/u, `A2(${label}): 账号菜单按钮在 ${expectedPhase} 态必须染 error-primary`);
    dom.close();
    await flush();
    menuHarness.dispose();
  }
  passed += 1;
  console.log(`ok ${passed} - A2 共用外观函数与账号菜单注入项 confirm/warn 态均染 error-primary`);
}

// ── B1. 皮肤接管时：不再抢 viewport 首位，实时项注入皮肤容器内部 ─────────────
{
  const dom = accountMenuDOM();
  // 模拟皮肤**真的在重绘**：菜单视口里有皮肤自己的容器。这是判据的全部 ——
  // 只看 body 标记是不够的（关掉「重绘账户区」后标记还在，容器没了）。
  const skinBox = dom.document.createElement('div');
  skinBox.className = 'dsh-claude-account-inject';
  dom.viewport.insertBefore(skinBox, dom.viewport.firstElementChild);

  const h = makeHarness(async () => reply(200, statusBody('off')), { dom });
  await flush();
  dom.open();
  await flush();
  h.fireFrame();
  await flush();

  // 2026-12-20：用户要求账号菜单里的重启按钮也能正常用（两步确认、文字跟着状态变）。
  // 皮肤容器在时，我们把实时项放进容器里，而不是塞到 viewport 最前面跟皮肤抢位。
  assert.equal(dom.injected().length, 1, 'B1: 皮肤重绘菜单时，实时重启项注入皮肤容器内（不再是让位、留一份静态镜像）');
  // 2026-12-21：注入项外面多了一层和原生菜单项同款的包裹层（主题样式只认 .i9XceG_itemWrap > [role=menuitem]）。
  assert.equal(dom.injected()[0].parentElement.parentElement, skinBox, 'B1: 注入项的包裹层挂在皮肤容器里，不直接进 viewport');
  assert.equal(dom.injected()[0].parentElement.className, 'official_itemWrap', 'B1: 包裹层沿用宿主菜单项包裹层的类名（主题会把它当原生 menu-item 来套样式）');
  assert.equal(dom.viewport.firstElementChild, skinBox, 'B1: viewport 首位仍是皮肤容器，不抢位');
  assert.equal(dom.injected()[0].getAttribute('role'), 'menuitem', 'B1: 注入的实时项仍是可访问的菜单项');
  h.dispose();
  passed += 1;
  console.log(`ok ${passed} - B1 皮肤重绘菜单时，实时项注入皮肤容器内且不抢 viewport 首位`);
}

// ── B1b. 皮肤装了但关掉重绘：必须照常注入（真机 11-03 回归）─────────────
{
  const dom = accountMenuDOM();
  // body 有皮肤标记，但菜单里没有皮肤容器 —— 用户关掉了「重绘账户区」。
  dom.document.body.attributes = dom.document.body.attributes ?? new Map();
  Object.defineProperty(dom.document.body, 'hasAttribute', {
    value: key => dom.document.body.attributes.has(key),
    configurable: true,
  });
  dom.document.body.attributes.set('data-dsh-claude-style', '');

  const h = makeHarness(async () => reply(200, statusBody('off')), { dom });
  await flush();
  dom.open();
  await flush();
  h.fireFrame();
  await flush();

  assert.equal(dom.injected().length, 1, 'B1b: 关掉皮肤重绘后必须恢复注入（否则入口凭空消失）');
  assert.equal(dom.viewport.firstElementChild, dom.injected()[0], 'B1b: 注入项位于视口首位');
  h.dispose();
  passed += 1;
  console.log(`ok ${passed} - B1b 皮肤在但未重绘时照常注入`);
}

// ── B2. 无皮肤时行为不变（防回归）────────────────────────────────────────
{
  const dom = accountMenuDOM();
  const h = makeHarness(async () => reply(200, statusBody('off')), { dom });
  await flush();
  dom.open();
  await flush();
  h.fireFrame();
  await flush();

  assert.equal(dom.injected().length, 1, 'B2: 无皮肤时必须照常注入');
  assert.equal(dom.viewport.firstElementChild, dom.injected()[0], 'B2: 仍位于 viewport 首位');
  h.dispose();
  passed += 1;
  console.log(`ok ${passed} - B2 无皮肤时注入行为不变`);
}

console.log(`\nissue3 regression: ${passed} checks passed`);
