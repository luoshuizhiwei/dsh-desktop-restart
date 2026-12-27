/**
 * Client half of dsh-desktop-restart.
 *
 * 面板、底栏、标题栏和账号菜单共用宿主状态；设置通用行只读并刷新。
 * 宿主另提供 /restart-desktop 命令。空闲时按钮两击提交普通等待请求；
 * 最近查询已知有任务时两击强制立即重启，带冷却及过期窗口。
 * 等待/倒计时/暂停期间主按钮锁定。安装及实例身份守卫不能被强制绕过。
 * 桌面主进程没有公开重启接口，实际停止与拉起由分离 helper 执行。
 *
 * ## 界面：直接用官方标准件（2026-10-08 第三轮）
 *
 * 前两轮我在「像不像官方」上走过弯路：先自己写内联样式，再照抄了一个**只读标签**
 * 的数值。真正的官方标准在安装包里：
 *
 * - `@deepseek-ai/dsh-client-ui-primitives`：官方共享组件库，`Button`（variant
 *   primary/ghost/outline/toolbar，size md=H36/R12、sm=H28/R8）、`Pill`、`Tag`、
 *   `StateDot`、`Modal`、**`RiskConfirmation`**（显式勾选把关的敏感操作确认），
 *   以及整套 `Icon*` 图标（`IconRefreshOutlineRegular`、`IconWarningOutlineRegular`…）。
 * - 同一个座位里官方真正的按钮是 `ui-jobs` 的 `JobListAction`：`min-height:28px`、
 *   `--dsw-radius-sm`、`padding:3px 2px`、`gap:3px`、`12px/18px`、字色
 *   `--dsw-alias-label-tertiary`，**hover / focus-visible 只把字色提到
 *   `--dsw-alias-label-secondary`，不加任何底色**。
 *
 * 所以这一版：官方组件能拿到就直接用（`dsh.client.inject` 里声明后，加载器会先把
 * 那个包注册好再执行我们的 factory），拿不到才退回自己那份**逐字照抄官方数值**的
 * 样式。完整对照见 `docs/official-ui-standard.md`。
 *
 * 本文件是包里的 `./client` bundle：交给 `window.__ModuleLoader__` 的工厂形式，
 * 无 import，`require("react")` 由打包器提供，导出 plain-Cordis 插件
 * `{ name, inject, apply }`。
 */

/**
 * 文件分节：模块外壳、常量、双语字典、纯判定、本机存储、样式、
 * 路由请求、共享 store、组件、入口/设置注册、导出。
 * apply 内的组件共用当前宿主服务；本轮不进行模块拆分。
 */
// ── §1 模块外壳（loader / 运行时 / 官方组件） ──────────────────────────
window.__ModuleLoader__.load({
	// factory id 必须等于 package.json 的包名（client-modules 文档约定：
	// "registers a lazy factory whose id equals the package name"）。
	// 包名改为 @luoshuizhiwei/dsh-desktop-restart 后此 id 若不同步，boot 图里
	// 对应行找不到 factory → import 失败 → 重试把同一 bundle 再执行一遍 →
	// "duplicate factory registration for 'dsh-desktop-restart'"，web boot 整体失败。
	id: "@luoshuizhiwei/dsh-desktop-restart",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const React = require("react");

		/**
		 * 官方共享组件库。它声明在 `dsh.client.inject` 里，加载器会在执行本 factory
		 * 之前先把那个包带进图并注册（`arriveDependency`），所以这里能同步拿到官方本体。
		 * DSH 以后若改名或挪包，require 会抛错 —— 那就退回下面那份逐字照抄官方数值的
		 * 样式，界面不会崩。
		 */
		let UI = null;
		try {
			UI = require("@deepseek-ai/dsh-client-ui-primitives");
		} catch {
			UI = null;
		}
		/** 2026-12-24：轻提示改用插件自己的卡片样式，需要把浮层挂到 document.body 上（createPortal）。拿不到就退化为原位渲染。 */
		let ReactDOM = null;
		try {
			ReactDOM = require("react-dom");
		} catch {
			ReactDOM = null;
		}
		const OfficialButton = UI && typeof UI.Button === "function" ? UI.Button : null;
		const OfficialRiskConfirmation = UI && typeof UI.RiskConfirmation === "function" ? UI.RiskConfirmation : null;
		const OfficialRefreshIcon = UI && typeof UI.IconRefreshOutlineRegular === "function" ? UI.IconRefreshOutlineRegular : null;
		const OfficialSwitch = UI && typeof UI.Switch === "function" ? UI.Switch : null;
		// 2026-12-24：轻提示卡片用的官方图标（拿不到就退回内联 SVG）。
		const OfficialCheckCircleIcon = UI && typeof UI.IconCheckCircleOutlineRegular === "function" ? UI.IconCheckCircleOutlineRegular : null;
		const OfficialChevronRightIcon = UI && typeof UI.IconChevronRightOutlineRegular === "function" ? UI.IconChevronRightOutlineRegular : null;
		const OfficialChevronDownIcon = UI && typeof UI.IconChevronDownOutlineRegular === "function" ? UI.IconChevronDownOutlineRegular : null;
		const OfficialSegmentedTabs = UI && typeof UI.SegmentedTabs === "function" ? UI.SegmentedTabs : null;

