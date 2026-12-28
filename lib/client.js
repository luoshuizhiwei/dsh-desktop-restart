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

		// ── §2 常量（路由 / 座位 / 开关 / 文案键） ───────────────────────────
		/** 本包自己的宿主路由。 */
		const RESTART_ROUTE = "/dsh-desktop-restart/api/restart";
		const STATUS_ROUTE = "/dsh-desktop-restart/api/status";
		const SWEEP_ROUTE = "/dsh-desktop-restart/api/sweep";
		/** 设置写路由（清理专用；sweep 是它的旧路径）。 */
		const PREFS_ROUTE = "/dsh-desktop-restart/api/prefs";
		// 2026-12-11：只读诊断摘要（脱敏），供「复制诊断」按钮。
		const DIAGNOSTICS_ROUTE = "/dsh-desktop-restart/api/diagnostics";
		/** 定时的一次性操作（推迟 / 跳过本次）。 */
		const SCHEDULE_ROUTE = "/dsh-desktop-restart/api/schedule";
		// 2026-11-27：历史单独一条只读路由 —— 要读多个 op 文件，不进 5 秒轮询。
		/** 第一次点击「武装」按钮的有效期。 */
		const CONFIRM_MS = 5000;
		/**
		 * 只剩「未读诊断」时用的轮询间隔（毫秒）。
		 *
		 * 执行态（等待/倒计时/重启进行中）仍用 2 秒；这一档只为了让**已读状态
		 * 自愈**：宿主把更早的诊断结案、或另一个窗口点了「标记已读」之后，本面板
		 * 必须自己跟上，而不是一直挂着一条早就不成立的红字告警。没有未读诊断就
		 * 立刻停，不留常驻轮询。
		 */
		const NOTICE_POLL_MS = 5000;
		/** 有定时挂起时的轮询间隔（2026-12-02）：5 秒，保证 60 秒倒计时窗口一定取得到。 */
		const SCHEDULE_POLL_MS = 5000;
		/**
		 * 守卫响着（有任务在跑 / 有排队消息 / 插件正在安装）时的轮询间隔（2026-12-18）。
		 *
		 * 以前只有等待/倒计时/重启中才轮询，守卫忙碌时一次都不问：任务跑完后
		 * 面板还一直写着「有任务正在运行」，直到手动刷新或切回窗口。
		 * 这里慢一档每 4 秒问一次；守卫一消失就停表，不留常驻轮询。
		 */
		const GUARD_POLL_MS = 4000;
		/**
		 * 面板没开着（只剩标题栏 / 侧栏按钮 / 账号菜单挂着）时的守卫轮询间隔（2026-12-18）。
		 *
		 * 面板开着是用户正盯着看，仍用 4 秒；面板没开时没人盯着，慢到 10 秒一次，省一点
		 * 后台开销。窗口不可见（最小化 / 切到别的应用）时一律暂停，切回来立刻刷新。
		 */
		const GUARD_BACKGROUND_POLL_MS = 10000;
		/** 2026-12-18 晚：带「查看详情」的完成轻提示停留时长（默认官方 3 秒太短，来不及找按钮）。 */
		const TOAST_DETAILS_HOLD_MS = 6000;
		/** 2026-12-24：轻提示自绘卡片后的两个时长 —— 淡出动画 300ms；「正在重启…」短停留 3 秒。 */
		const TOAST_EXIT_MS = 300;
		const TOAST_PLAIN_HOLD_MS = 3000;
		const REQUEST_TIMEOUT_MS = 10000;

		/** 当前时间（毫秒）。测试可注入 window.__dshdrNow；生产与 Date.now() 一致。 */
		function nowMs() {
			if (typeof window !== "undefined" && typeof window.__dshdrNow === "function") return window.__dshdrNow();
			return Date.now();
		}
		/**
		 * 兜底路径（拿不到官方 RiskConfirmation 时）警告态的最小冷却：连点不能把
		 * 「有任务在跑」这句话点过去。宿主半只认 `?force=1`，而 force 只在警告态
		 * 被点出来，所以这里挡的是「双击 = 忽略警告」。
		 */
		const WARN_ARM_MS = 900;
		/** 2026-12-22：取消成功后「✓ 已取消」反馈与防误触冷却的时长（毫秒）。 */
		const CANCEL_FLASH_MS = 1500;
		/** 2026-12-22：刚进入可取消态时先亮一下「✕ 取消等待」的时长（毫秒）。 */
		const HEADER_PEEK_MS = 1400;
		/** 会话标题栏的加性座位。 */
		const HEADER_SLOT = "conversation.session.header.actions";
		/** 通用设置页里加性一行的座位。 */
		const SETTINGS_SLOT = "settings.general.item";
		/** 应用外壳上的浮层座位（官方 Toast 挂这里；layout 用 renderSlot("shell.overlay", {}) 渲染）。 */
		const SHELL_OVERLAY_SLOT = "shell.overlay";
		/**
		 * 左侧边栏底部的动作座位（`kind: "list"`）。这是官方文档化给第三方插件的入口 ——
		 * 应用自己的插件面板（cordis）就挂在这里，所以侧栏底部本来就能并排多个入口。
		 */
		const SIDEBAR_FOOTER_SLOT = "sidebar.footer.action";
		/**
		 * 左侧边栏**左上角**的「面板行」座位，以及主区那个配对的面板座位。
		 *
		 * 这是任务看板（`@linxin666/dsh-client-ui-task-board`）用的那一套：在
		 * `sidebar.panellist` 里登记 `{ id, order, label }` 并给一个**图标组件**，
		 * 侧栏就会用**它自己的官方行**把这一条画出来（`PanelRow`：36px 高、
		 * `--dsw-radius-md`、label-primary、active 态、收起时 36×36）—— 行不是插件
		 * 画的，插件只提供图标，所以外观一定是官方的。点一下由侧栏调 `selectPanel(id)`
		 * 把主区切到 `main` 里 key 相同的那个面板。
		 */
		const PANEL_SLOT = "sidebar.panellist";
		const MAIN_SLOT = "main";
		/** 官方给插件留的设置分区座位（插件自己的设置页就挂在这里）。 */
		const SETTINGS_SECTION_SLOT = "settings.section";
		/** DSH 0.3.0+ 左侧设置导航图标插槽（按 settings.section id 匹配）。 */
		const SETTINGS_SECTION_ICON_SLOT = "settings.section.icon";
		const PANEL_ID = "dsh-desktop-restart";
		// 2026-12-25：避开 0/2/4/10/20/30（含 dsh-free-search 的 30）与整十整百（50/60/90/100），
		// 稳稳排在业务面板下方、「更多」上方；彻底消除同号竞态仍需上游 ui-sidebar 加 id 二次排序。
		const PANEL_ORDER = 95;
		/** 本插件在这两个座位里的 key。 */
		const ID = "dsh-desktop-restart";

		/**
		 * 插件自己的开关：客户端这六个入口可以逐个开关，选择存在浏览器本地；
		 * **默认值**来自插件的 config（宿主半的 `/api/status` 会给）。
		 * 斜杠命令（`config.command`）和总开关（`config.enabled`）在宿主半，改配置即可。
		 */
		const ENTRY_KEYS = ["panel", "footer", "header", "headerRefresh", "accountMenu", "settingsRow"];
		const ENTRY_STORE_KEY = "dsh-desktop-restart.entries";
/** 2026-11-17：Cookie 健康区「展开详情」的 UI 偏好（纯客户端，丢了也无妨）。 */
const COOKIE_DETAIL_KEY = "dsh-desktop-restart.cookie-detail";
/** 2026-11-17：遗留快照区「展开详情」的 UI 偏好。 */
const SWEEP_DETAIL_KEY = "dsh-desktop-restart.sweep-detail";
// 2026-11-27 第三轮：开关的含义改了 —— 明细搬进了面板，这一行开关控制
// 「面板显不显示重启历史」。持久化、默认开（他要的是「一直开着」）。
// 纯本地 UI 偏好，丢了也无妨：读不到就当开着。
const HISTORY_PANEL_KEY = "dsh-desktop-restart.history-panel";
/** 2026-12-25：记录最近一次已点击「知道了」收起的被打断提示对应 op.id。 */
const INTERRUPTED_ACK_KEY = "dsh-desktop-restart.interrupted-ack";

function isInterruptedAcked(opId) {
	if (typeof opId !== "string" || opId === "") return false;
	try { return window.localStorage.getItem(INTERRUPTED_ACK_KEY) === opId; } catch { return false; }
}

function ackInterrupted(opId) {
	if (typeof opId !== "string" || opId === "") return;
	try { window.localStorage.setItem(INTERRUPTED_ACK_KEY, opId); } catch { /* 缓存不可写：下次仍提示 */ }
}

/** 面板是否显示重启历史（读不到就当开）。 */
function historyPanelVisible() {
	try { return window.localStorage.getItem(HISTORY_PANEL_KEY) !== "0"; } catch { return true; }
}

/** 记住面板是否显示重启历史。写不进去也只是下次默认开着。 */
function setHistoryPanelVisible(value) {
	try { window.localStorage.setItem(HISTORY_PANEL_KEY, value === true ? "1" : "0"); } catch { /* 本地缓存不可写：本次会话内仍然生效 */ }
}

		/** 设置页里每一行的文案：`[标题, 说明]`（字典键，渲染时翻译）。 */
		const ENTRY_LABELS = {
			panel: ["entryPanelTitle", "entryPanelHint"],
			footer: ["entryFooterTitle", "entryFooterHint"],
			header: ["entryHeaderTitle", "entryHeaderHint"],
			settingsRow: ["entryRowTitle", "entryRowHint"],
			accountMenu: ["entryAccountTitle", "entryAccountHint"],
			headerRefresh: ["entryHeaderRefreshTitle", "entryHeaderRefreshHint"],
		};

		/** 默认提示文案：说明这一行和「重启 dsh web」的区别。 */
		const DEFAULT_HINT_KEY = "defaultHint";

		// ── §3 i18n 数据与翻译模块（I18n：冻结 zh/en 字典 + bind/t） ─────────
		const I18n = (() => {
			// 走官方 locale 服务：ctx.locale.register(NS, { zh, en }) 注册一份双语字典，
			// ctx.locale.bind(NS) 拿翻译函数 —— **语言跟随 DSH 主应用的设置**，用户
			// 不需要在这里再挑一次语言（dshmarket 同款机制）。宿主半的错误消息仍写中文
			// —— 它没有 locale 服务（官方插件同样如此），那些字符串就是英文环境下的
			// 兜底；客户端在有字典键可翻译时用自己的译文覆盖它。
			const LOCALE_NS = "dsh-desktop-restart";
			/** 键 → 两种语言。忘了配哪个键时 t() 原样返回键名，肉眼可认。 */
			const DICT = {
			zh: {
				requestTimedOut: "请求超过 10 秒未返回",
				settingSaveUncertain: "保存结果尚未确认，已尝试重新读取；请核对后再试：",
				submissionUnknown: "提交结果尚未确认，正在核对宿主状态。请勿重复提交；若一直无法确认，请手动退出并重新打开应用。",
				submissionReconciled: "已核对宿主状态，可以重新操作。",
				recoveryAckFailed: "重启客户端恢复回执尚未保存，请刷新状态重试。",
				"reason_ready-unconfirmed": "宿主或重启客户端尚未确认恢复",
				"reason_late-receipt": "回执迟到，但新实例已确认恢复（按成功计）",
				"reason_ready-host-only": "新宿主已就绪、窗口已出现；界面回执未到",
				"reason_submission-unknown": "提交结果尚未确认，请先核对宿主状态",
				guardUnknown: "无法核实任务忙闲，普通请求会继续等待",
				taskCheckTitle: "任务检查",
				taskVerified: "当前空闲",
				taskBusy: "有任务正在运行",
				taskQueued: "有待处理排队消息",
				taskUnknown: "尚未核实",
				historyLastLabel: "上次重启",
				historyLastWindowLabel: "上次窗口恢复",
				historyLastReadyLabel: "上次等就绪",
				historyTitle: "重启历史",
				historyHint: "仅统计通过本插件发起的重启；在设置里关闭显示不影响后台记录。",
				historyResultOk: "成功",
				historyResultFailed: "失败",
				historyResultUnknown: "未知",
				historyStageBottleneck: "主要耗时在「{label}」{pct}%",
				historyStageTotal: "各阶段累计耗时：{total} 秒",
				historyStageTotalTip: "从发起核验到收尾的总耗时；「窗口恢复」仅计旧窗口关闭到新窗口出现，因此两者略有差异。",
				historyRowLatest: "最近",
				historyRowHistory: "历史",
				historyMedianLine: "中位 {sec}s",
				historyColDelta: "相对中位",
				deltaFastShort: "快 {d}s",
				deltaSlowShort: "慢 {d}s",
				deltaSameShort: "持平",
				trendClickHint: "点击柱子切换右侧拆解",
				detailNoStages: "该次未记录阶段耗时明细。",
				detailNoteLatest: "{minor}主要耗时在「{label}」（{pct}%）。",
				detailCmpSlower: "比最近慢 {d}s",
				detailCmpFaster: "比最近快 {d}s",
				detailCmpSame: "与最近持平",
				detailCmpMain: "，主要差在「{label}」{d}",
				dateToday: "今天 {time}",
				dateYesterday: "昨天 {time}",
				refreshed: "已刷新",
				historyTrendRange: "（{min}s – {max}s）",
				schedPostponeShort: "+{min}分",
				receiptDoneShort: "已于 {time} 恢复",
				panelShortcutHint: "快捷键：{keys} 可随时打开此面板",
				historyPanelLabel: "在重启面板显示重启历史",
				historyPanelHint: "右侧开关：在重启面板显示明细卡片（关闭不影响后台记录）。",
				historyOpenPanel: "打开面板",
				historyRecentTitle: "最近记录",
				historyEmpty: "还没有记录",
				historyNoValidSamples: "已记录 {n} 次，暂无有效耗时样本",
				historyColWhen: "时间",
				// 2026-11-30：明细只讲一件事 —— 这次重启从窗口关闭到窗口出现用了多久。
				historyColDuration: "用时",
				historyColWindow: "窗口恢复",
				historyColReadyCol: "等就绪",
				approxMark: "约",
				historyColResult: "结果",
				schedRestartHours: "间隔重启",
				schedRestartAt: "每日定时重启",
				schedShutdownAt: "每日定时关闭",
				schedHoursUnit: "小时",
				schedHourUnit: "小时",
				schedHoursValue: "每 {n} 小时",
				// 时间面板里「不定时」那一项。原来写成「—」，夹在「小时」标题和 00 之间容易被当成分隔线。
				schedOffOption: "关闭",
				schedClearTime: "清空时间",
				schedTimeDone: "确定",
				schedQuickPick: "常用时刻",
				secondsShort: "秒",
				schedMinuteUnit: "分钟",
				// 2026-12-01：保存反馈 + 常驻摘要。
				loading: "正在读取设置…",
				editAction: "编辑",
				editField: "编辑{label}",
				discardEdit: "撤销{label}的修改",
				scheduleEnable: "启用{label}",
				notSet: "未设置",
				schedRestartHint: "每天固定时刻重启，不受间隔重启影响。",
				// 2026-12-01：定时可见性（下次执行 + 临期提醒）。
				nextRunLine: "下次：{when}",
				nextRunToday: "今天 {at}",
				nextRunTomorrow: "明天 {at}",
				nextRunDay: "{month}月{day}日 {at}",
				nextRunYearDay: "{year}年{month}月{day}日 {at}",
				remainHoursMin: "还有 {h} 小时 {m} 分",
				remainMin: "还有 {m} 分",
				remainSec: "还有 {s} 秒",
				schedKindRestart: "重启",
				schedKindShutdown: "关闭",
				imminentBanner: "定时{kind}将在 {sec} 秒后执行",
				imminentBannerDue: "定时{kind}已到点，正在等空闲",
				schedWaitingForIdle: "等待期间可取消本次或推迟。",
				headerImminent: "{sec}秒后{kind}",
				headerImminentDue: "{kind}待执行",
				cancelThisRun: "取消本次",
				schedPendingRestart: "定时重启 · {when}",
				schedLastFireOnTime: "上次定时：{when} · 准时",
				schedLastFire: "上次定时：{when} · 实际 {clock}（{drift}）",
				schedMissedNotRunning: "{kind}未执行：{when}（到点时应用未运行）",
				schedMissedWindow: "{kind}未执行：{when}（应用在运行，但错过了执行窗口）",
				schedMissedIdleTimeout: "{kind}未执行：{when}（等待空闲超时）",
				schedMissedBlocked: "{kind}未执行：{when}（未通过执行前检查）",
				schedMissedFailed: "{kind}未执行：{when}（执行失败）",
				schedMissedRuleChanged: "原定 {when} 的{kind}已取消（定时规则已更改）",
				schedMissedHostRestarted: "{kind}未执行：{when}（宿主已重启）",
				schedMissedExpiredWhileClosed: "{kind}未执行：{when}（应用关闭期间超过了等待总期限）",
				schedMissedRollbackFailed: "{kind}未执行：{when}（定时回滚失败）",
				scheduleUnavailable: "定时任务已暂停，因为定时状态暂时无法安全读取。手动重启仍可用。",
				scheduleRollbackFailed: "本次定时重启未执行。定时锚点回滚失败，插件会自动重试保存。",
				scheduleAlreadyEnded: "本次定时已结束。下一条安排不受影响。",
				scheduleAlreadyEndedRefreshFailed: "本次定时已结束。下一条安排不受影响，但当前状态未能刷新，请重新读取状态。",
				schedPendingShutdown: "定时关闭 · {when}",
				schedPendingNote: "不操作将按时执行",
				schedPendingRepeatNote: "不操作将按时执行 · {cadence}重复，取消只跳过这一次",
				schedPendingOnceNote: "不操作将按时执行 · 一次性计划",
				schedPendingCancelRepeatTip: "仅跳过这一次（{cadence}），规则仍会保留；如需停用请前往「设置 → 定时」",
				schedPendingCancelOnceTip: "取消后该一次性计划将停用",
				scheduleActionWorking: "正在更新这次定时…",
				scheduleOccurrenceMissing: "这条定时信息已过期，已刷新状态。请确认当前显示后再操作。",
				scheduleOccurrenceRefreshFailed: "没有发送操作，因为这条界面没有可用的定时标识；当前安排也无法读取。请刷新状态后再操作。",
				scheduleActionConflict: "这条定时已变化或过期。请刷新状态并检查当前安排。",
				scheduleActionFailed: "宿主没有保存这次操作。请检查当前安排后再重试。",
				scheduleActionUnknown: "暂时无法确认操作结果。请刷新并检查当前安排，确认前不要重复操作。",
				scheduleActionRefreshed: "状态已刷新，请检查当前安排后再操作。",
				scheduleActionRefreshFailed: "操作已受理，但无法读取最新安排。请先刷新状态，再继续操作。",
				scheduleActionSuccessPostpone: "已推迟{kind}定时（原计划 {when}），当前安排已刷新。",
				scheduleActionSuccessSkip: "已取消{kind}定时（原计划 {when}），当前安排已刷新。",
				scheduleActionSuccessSkipRepeat: "已跳过本次{kind}（{name} · {cadence}，原计划 {when}）。这是重复规则，停用请前往「设置 → 定时」。",
				scheduleActionSuccessSkipNext: "下次：{when}。",
				schedPendingPostponed: "已推迟到 {when}",
				schedPostpone: "推迟 {min} 分钟",
				schedWarnTitle: "定时执行前提醒",
				schedWarnHint: "到点前 60 秒在面板提示，方便临时取消或推迟。",
				schedBadgeTitle: "入口定时标记",
				schedBadgeHint: "有定时计划时在侧栏和标题栏显示着色或小圆点；关闭不影响上面「定时执行前提醒」。",
				scheduleBadgeShort: "定时{kind} {when}",
				scheduleBadgeSoon: "即将定时{kind}：{remain}",
				saveField: "保存{label}",
				countdownHint: "检测到空闲后再等多久重启；0 秒为立即重启（0–60 秒）。",
				warnExpireHint: "有任务时「仍要重启？」的有效时间（5–60 秒）。",
				schedHoursHint: "每隔 1–72 小时自动重启，右侧开关启停。",
				schedShutdownHint: "每日定点退出（不重开）；等空闲 ≤30 分。",
				schedSaved: "已保存",
				schedForceTitle: "定时默认直接执行",
				schedForceHint: "默认关闭（先等空闲）。仅作用于设为「跟随全局」的定时计划；单条日历计划可单独覆盖。",
				schedForceActiveWarn: "当前默认：跟随全局的定时到点会直接中断正在跑的任务。",
				schedForceIdleHint: "已开启，但目前没有启用的定时计划，暂不会生效。",
				schedBreakerWindowLabel: "窗口",
				schedBreakerMaxLabel: "触发",
				schedSaveShort: "保存",
				schedCancelShort: "取消",
				schedSummaryMulti: "已启用 {n} 条计划，最近一次：{first}（{when}）。",
				schedSummaryOverlap: "已启用 {n} 条计划；「{first}」与「{second}」时间重叠（{at}），将优先执行「{first}」。",
				schedSummaryNearTie: "已启用 {n} 条计划，最近一次：{first}（{when}）；与「{second}」相隔不到 1 分钟，先到点先执行（同一时刻关闭优先）。",
				schedSummaryCloseRestart: "已启用 {n} 条计划，最近一次：{first}（{when}）；与「{second}」仅隔 {gap} 分钟，{window}内连续自动重启达 {max} 次将触发熔断并自动停用重启类定时。",
				schedSummaryCloseRestartNoBreaker: "已启用 {n} 条计划，最近一次：{first}（{when}）；与「{second}」仅隔 {gap} 分钟（已关闭熔断保护）。",
				schedSummaryCloseMixed: "已启用 {n} 条计划，最近一次：{first}（{when}）；与「{second}」仅隔 {gap} 分钟，关闭触发后不再重开。",
				schedSummaryCloseMixedRestartFirst: "已启用 {n} 条计划，最近一次：{first}（{when}）；与「{second}」仅隔 {gap} 分钟，先执行「{first}」，关闭后不再重开。",
				schedSummaryPostponed: "当前有推迟中的定时{kind}（{when}），执行或取消后恢复原计划。",
				schedPlansGroup: "日历定时计划",
				schedPlansAdd: "添加定时",
				schedPlansCount: "日历计划：已启用 {enabled} 条，共 {total} 条",
				schedIntervalDeferred: "间隔重启已顺延到 {when}",
				schedIntervalReset: "恢复原计划",
				schedPlansCountMax: "日历计划：已启用 {enabled} 条，共 {total} / {max} 条",
				schedPlansEmpty: "还没有日历定时计划。可按具体日期和时间设置一次性或周期重启/关闭。",
				schedPlansLimitReached: "已达上限（{max} 条）",
				schedPlanKindLabel: "操作",
				schedPlanDateLabel: "日期",
				schedPlanTimeLabel: "时间",
				schedPlanRepeatLabel: "重复",
				schedPlanRepeatOnce: "仅一次",
				schedPlanRepeatDaily: "每天",
				schedPlanRepeatWeekly: "每周",
				schedPlanRepeatMonthly: "每月",
				schedPlanRepeatYearly: "每年",
				schedPlanRepeatCustom: "自定义",
				schedPlanEveryLabel: "每",
				schedPlanUnitDay: "天",
				schedPlanUnitWeek: "周",
				schedPlanUnitMonth: "月",
				schedPlanUnitYear: "年",
				schedPlanWeekdaysLabel: "星期",
				schedPlanWeekdayNames: "日,一,二,三,四,五,六",
				schedPlanLabelLabel: "备注（可选）",
				schedPlanLabelPlaceholder: "例如：发版前重启",
				schedPlanSave: "保存定时",
				schedPlanCancel: "取消",
				schedPlanDelete: "删除",
				schedPlanDeleteConfirm: "确认删除？",
				schedPlanEnded: "已结束",
				schedPlanMonthEndHint: "遇到小月时自动取当月最后一天（锚点仍保持 {day} 日）。",
				schedPlanLeapHint: "平年没有 2 月 29 日，会自动取 2 月 28 日，闰年恢复 29 日。",
				schedPlanDstHint: "均按本机本地时间触发；夏令时跳变日不会重复执行。",
				schedPlanPastError: "一次性定时必须晚于当前时间。",
				schedPlanWeekdayError: "请至少选择一个星期。",
				schedPlanAllWeekdaysHint: "已全选 7 天，等效于「每天」，保存后将自动归为「每天」。",
				schedPlanEveryError: "间隔必须是 1–365 的整数。",
				schedPlanTimeError: "请选择时间（HH:MM）。",
				schedPlanDateToday: "今天",
				schedPlanDateTomorrow: "明天",
				schedPlanPrevMonth: "上个月",
				schedPlanNextMonth: "下个月",
				schedPlanYearMonth: "{year} 年 {month} 月",
				schedPlanSumOnce: "仅一次 · {date} {time}",
				schedPlanSumDaily: "每天 {time}",
				schedPlanSumWeekly: "每周{days} {time}",
				schedPlanSumMonthly: "每月 {day} 日 {time}",
				schedPlanSumYearly: "每年 {month} 月 {day} 日 {time}",
				schedPlanSumCustomDay: "每 {n} 天 {time}",
				schedPlanSumCustomWeek: "每 {n} 周（{days}） {time}",
				schedPlanSumCustomMonth: "每 {n} 个月 {day} 日 {time}",
				schedPlanSumCustomYear: "每 {n} 年 {month} 月 {day} 日 {time}",
				schedPlanDayJoin: "、",
				schedPlanWeekdayPrefix: "周",
				schedPlanStartDateLabel: "开始日期",
				schedPlanTimeOnlyLabel: "时间",
				schedPlanDatePlaceholder: "YYYY-MM-DD",
				schedPlanTimePlaceholder: "HH:MM",
				schedPlanPrevYear: "上一年",
				schedPlanNextYear: "下一年",
				schedPlanDateNextWeek: "下周",
				schedPlanDateInvalid: "请输入合法日期（YYYY-MM-DD）",
				schedPlanTimeInvalid: "请输入合法时间（HH:MM）",
				schedPlanDuplicate: "复制",
				schedPlanCopySuffix: "（副本）",
				schedPlanModeWait: "等空闲",
				schedPlanModeForce: "直接执行",
				schedPlanDstShort: "按本地时间触发",
				schedPlanPreviewLabel: "预计触发：",
				schedPlanPreviewOnceSuffix: "（仅执行一次，完成后自动停用）",
				schedPlanPreviewEmpty: "暂无有效触发时刻",
				schedPlanWarnOverlap: "与「{name}」时间重叠（{at}），同一时刻关闭优先。",
				schedPlanWarnDuplicate: "已有一条完全相同的计划「{name}」：两条同时启用时只会执行其中一条，另一条会记成「错过」。",
				schedPlanWarnNearTie: "与「{name}」相隔不到 1 分钟，先到点先执行（同一时刻关闭优先）。",
				schedPlanWarnBreaker: "与「{name}」仅隔 {gap} 分钟，{window}内连续自动重启达 {max} 次将触发熔断并自动停用重启类定时。",
				schedPlanWarnBreakerOff: "与「{name}」仅隔 {gap} 分钟（当前已关闭熔断保护）。",
				schedPlanWarnMixed: "与「{name}」仅隔 {gap} 分钟，关闭触发后不再自动重开。",
				schedPlanWarnForceNote: "当前策略为「直接执行」，到点会直接中断正在跑的任务。",
				schedPlanModeToggleTitle: "点击切换本条计划的执行方式（等空闲 / 直接执行）",
				schedPlanModeLabel: "执行方式",
				schedPlanModeFollow: "跟随全局",
				schedPlanModeFollowHint: "（当前：{mode}）",
				schedBreakerTitle: "自动重启熔断",
				schedBreakerHint: "防止重启规则过于密集造成循环重启；触发后仅停用重启类定时，保留关闭类计划。",
				schedBreakerOffWarn: "已关闭熔断保护：连续自动重启不再自动停用定时规则。",
				schedBreakerValue: "{window} · {max} 次",
				schedBreakerWindowUnit: "分钟",
				schedBreakerMaxUnit: "次",
				schedBreakerWindowHours: "{h} 小时",
				schedBreakerWindowMins: "{m} 分钟",
				schedPlanQuickLabel: "快捷定时",
				schedPlanQuick30m: "30 分钟后",
				schedPlanQuick1h: "1 小时后",
				schedPlanQuick2h: "2 小时后",
				schedPlanQuickTonight23: "今晚 23:00",
				schedPlanQuickTomorrow23: "明晚 23:00",
				schedPlanQuickToday04: "今天 04:00",
				schedPlanQuickTomorrow04: "明天 04:00",
				schedPlanClearEnded: "清理已结束 ({n})",
				schedPlanClearedEnded: "已清理 {n} 条已结束的一次性计划。",
				schedPlanClearedEndedOne: "已清理 1 条已结束的一次性计划。",
				schedPlansCountUnified: "已启用 {enabled} 条 · 共 {total} 条",
				schedPlansCountUnifiedMax: "已启用 {enabled} 条 · 共 {total} 条（日历 {plans}/{max}）",
				schedPlansCountWithInterval: "已启用 {enabled} 条（含间隔重启）· 共 {total} 条",
				schedPlansCountWithIntervalMax: "已启用 {enabled} 条（含间隔重启）· 共 {total} 条（日历 {plans}/{max}）",
				schedPlansEmptyWithInterval: "已启用间隔重启；还可添加一次性或周期日历计划。",
				schedPlanNoTimeOnce: "仅一次 · {date}",
				schedPlanNoTimeDaily: "每天",
				schedPlanNoTimeWeekly: "每周{days}",
				schedPlanNoTimeMonthly: "每月 {day} 日",
				schedPlanNoTimeYearly: "每年 {month} 月 {day} 日",
				schedPlanNoTimeCustomDay: "每 {n} 天",
				schedPlanNoTimeCustomWeek: "每 {n} 周（{days}）",
				schedPlanNoTimeCustomMonth: "每 {n} 个月 {day} 日",
				schedPlanNoTimeCustomYear: "每 {n} 年 {month} 月 {day} 日",
				schedPendingMoreShow: "还有 {n} 条后续定时",
				schedPendingMoreHide: "收起后续定时",
				schedPendingMoreHint: "推迟或取消仅作用于这一次；停用或管理规则请前往「设置 → 定时」。",
				schedPendingModeForce: "直接执行",
				schedPendingModeWait: "等空闲",
				schedPlanSaveHint: "Esc 关闭",
				schedPlanCloseAria: "关闭定时计划编辑窗口",
				schedPlanIntervalTag: "间隔重启",
				schedPlanEditorNew: "新建定时计划",
				schedPlanEditorEdit: "编辑定时计划",
				shutdownConclusion: "定时关闭 · {time} 已关闭（不会自动重新打开）",
				shutdownConclusionPlain: "定时关闭 · 已关闭（不会自动重新打开）",
				historyResultShutdown: "已关闭",
				historyStat: "最近 {n} 次有效重启 · 中位 {med} 秒 · 平均 {avg} 秒 · 最快 {min} 秒 · 最慢 {max} 秒",
				historyStatMetric: "最近 {n} 次有效重启（{metric}）· 中位 {med} 秒 · 平均 {avg} 秒 · 最快 {min} 秒 · 最慢 {max} 秒",
				// 2026-12-25：设置页窄列专用短摘要（避免「最快/最慢」挤出一行孤字）。
				historyStatCompact: "最近 {n} 次有效重启 · 中位 {med} 秒 · 平均 {avg} 秒",
				historyStatMetricCompact: "最近 {n} 次有效重启（{metric}）· 中位 {med} 秒 · 平均 {avg} 秒",
				historyMetricWindow: "窗口恢复耗时",
				historyMetricReadyWait: "等待就绪耗时",
				historyThisRun: "本次用时 {cur} 秒",
				historySameAsMedian: "与中位数持平",
				historyFaster: "比中位快 {d} 秒",
				historySlower: "比中位慢 {d} 秒",
				historyTrendLabel: "耗时趋势",
				historyTrendWindowLabel: "窗口恢复趋势",
				historyTrendReadyLabel: "等就绪趋势",
				historyTrendBar: "{when} · 用时 {sec} 秒",
				historyTrendEmptyBar: "{when} · 这次没记到用时",
				nextCountdown: "空闲后等待",
				idleWaitNone: "不等待",
				secondsValue: "{sec} 秒",
				entriesGroup: "入口与按钮",
				manualGroup: "重启与任务检测",
				ignoreSubagentsLabel: "忽略隐藏的后台子代理",
				ignoreSubagentsOn: "已开启：隐藏的后台子代理不计入忙闲，你的会话照常检查。",
				ignoreSubagentsOff: "已关闭：隐藏子代理也会计入任务，部分插件的后台维护可能提示。",
				showToastsLabel: "重启状态轻提示",
				showToastsOn: "已开启：开始重启与窗口恢复后弹出顶部轻提示。",
				showToastsOff: "已关闭：不再弹出顶部轻提示；面板与入口状态照常更新。",
				scheduleGroup: "定时计划",
				scheduleBehaviorGroup: "执行与提醒",
				historyGroup: "重启历史",
				diagnosticsGroup: "健康检查与排障",
				declutterGroup: "界面精简",
				declutterHint: "以下开关与重启无关，仅用于隐藏界面上的其它按钮。",
				settingsTabsLabel: "设置分类",
				tabGeneral: "常规",
				tabSchedule: "定时",
				tabMaintenance: "维护与其它",
				tabScheduleActive: "已启用定时或直接执行",
				diagTitle: "诊断摘要",
				diagHint: "生成脱敏诊断信息，反馈问题时可复制附带。",
				versionShort: "v{version}",
				headerCancelled: "已取消",
				headerNoWait: "没有等待",
				headerResult: "操作结果",
				cookieNoSample: "尚无停机检查结果",
				// 通用
				pluginName: "重启桌面应用",
				// 两个**侧栏入口**用的短名字（4 字）：侧栏行窄、收起后更容易被挤，
				// 设置分区标题与页面标题仍用完整名字。
				navLabel: "重启应用",
				desktopOnly: "仅在桌面版可用",
				desktopOnlyRow: "当前不是桌面版，这一行只在桌面应用里可用。",
				desktopOnlyPanel: "当前不是桌面版；这个面板只在桌面应用里可用。",
				defaultHint: "这里只显示重启状态并可刷新，不会重启应用；要重启请用侧栏底部或会话标题栏的入口。",
				panelDescIdle: "重启整个 DeepSeek Harness 桌面应用。",
				panelDesc: "重启整个桌面应用。重启会打断正在进行的工作；正常关闭时通常会保存会话，但异常强制结束时最后一段记录可能不完整。建议先等空闲再重启。",
				wholeAppTooltip: "重启整个桌面应用（结束当前实例并重新打开）",
				tooltipConfirmNext: "确认重启：5 秒内再点一次立即生效",
				tooltipRestarting: "正在重启…窗口马上关闭，稍后自动打开",
				// 按钮状态
				restarting: "重启中…",
				scheduled: "已排程",
				confirmRestart: "确认重启？",
				stillRestart: "仍要重启？",
				// 2026-11-29：面板那个固定 100px 的按钮也写全「确认重启？」，不再缩成「确认？」。
				// 当年缩写的理由是「5 个字在 100px 里会挤」—— 那是左右各 10px 内边距时的结论；
				// 内边距收到 6px 后内容区 88px，装得下 4 个汉字加一个全角问号，于是两处同字。
				// 2026-11-28 那次事故是改错了 confirmRestart 本身（标题栏共用），这次两个字面量
				// 必须始终相同，H16 用断言钉住「面板文字 === 标题栏文字」。
				confirmRestartShort: "确认重启？",
				stillRestartShort: "仍要重启？",
				wait: "稍等…",
				retry: "重试",
				restart: "重启",
				// 请求结果
				scheduledRestart: "已排程重启：窗口即将关闭，稍后会自动打开。",
				blockedFallback: "插件正在安装或更新，装完再重启",
				guardFallback: "现在有任务在进行",
				// 硬拦 / 守卫的出路
				blockedSuffix: "；装完之前不能重启。",
				clickTwiceSuffix: "；点两次仍可重启",
				clickTwiceInterruptSuffix: "；现在点两次仍可重启，但那会打断它们。",
				// 2026-10-29 文案修正：第一击已直达 warn（两击强制），旧句
				// 「点「重启」之后还要再确认一次」描述的是已废弃的三步流程。
				forceTwoClickSuffix: "；连点两次即强制执行，会打断它们。",
				queuedForceTwoClickSuffix: "。建议等待处理完成后再重启；连点两次即强制执行，会中断它们。",
				warnConfirmLine: "再点一次确认强制重启（{sec} 秒内有效）",
				cookieReasonSqlite: "当前 Node 不支持内置 SQLite，已跳过检查和清理。",
				cookieReasonRunning: "旧实例尚未完全退出，已跳过检查和清理。",
				cookieReasonDatabase: "数据库不可用或仍被锁定，未强行读取或清理。",
				cookieReasonBackup: "备份未完成；原数据库未修改。",
				cookieReasonOther: "检查或备份未完成，请查看重启日志。",
				cookieReasonTimeout: "检查超过 8 秒，已结束检查并继续重启；显示上次样本。",
				announceCountdown: "已进入重启倒计时",
				cookieTitle: "登录状态检查（Cookie）",
				cookieHint: "仅在通过本插件重启、旧实例退出后检测（非实时）。",
				cookieManual: "已超限：先完全退出 DSH，运行中 Cookies 文件被锁定。请先保留备份，再手动删除 %APPDATA%\\@deepseek-ai\\dsh-desktop\\Network\\Cookies（启动时会重建，可能需要重新登录），或使用浏览器开发者工具清理 Cookie。本插件不会自动删除。",
				cookieNormal: "正常",
				cookieNear: "接近上限",
				cookieExceeded: "已超限",
				cookieUnavailable: "无法读取",
				cookieSnapshot: "上次停机检查结果（估算，非实时值）",
				cookieLocked: "运行中无法读取：DSH 独占 Cookie 数据库；只在通过本插件重启、旧实例完全退出后检查。",
				cookieUsed: "估算已用",
				cookieLimit: "默认上限",
				cookieCount: "dsh-auth-* 条数",
				cookieChecked: "上次检查时间",
				cookieNever: "尚未检查",
				cookieRecheck: "重新检查（需在重启时完成）",
				cookieDetailToggle: "显示 Cookie 详情",
				sweepDetailToggle: "显示扫描详情",
				cookiePending: "已安排下次通过本插件重启时检查；此操作不会立即重启。",
				cookieBackup: "重启时备份 Cookie 数据库",
				cookieWarn: "Cookie 接近上限时提前警告（80%）",
				cookieWarnHint: "达到 80% 时提醒你；只提醒，不会自动删除任何数据。",
				cookiePrune: "重启时清理旧登录令牌（保留最新 3 条）",
				cookiePruneHint: "只删 127.0.0.1 上多余的 dsh-auth-*；会先备份再删，默认关闭。",
				cookiePruned: "上次清理：删除 {n} 条登录令牌",
				cookiePruneFailed: "上次清理没有执行（备份或检查失败时宁可不删）；重启不受影响。",
				cookieNotesTitle: "说明与口径",
				cookieRisk: "仅保存数据库副本，保留最近 3 份；只有你开启「清理旧登录令牌」时才会删除多余的 dsh-auth-*。",
				cookieBenefit: "默认关闭。备份不会降低请求头大小。",
				cookieWarning: "上次估算达到上限的 80% 或以上，请到设置 → 维护与其它查看手动处理指引。",
				cookieError: "上次停机检查未完成；未强行访问数据库。原因：",
				cookieEstimate: "估算包含 127.0.0.1 的 Cookie 存储长度和 350 字节其他头部；加密存储会带来高估，不是精确请求头。",
				cookieUnsupported: "宿主暂不支持 Cookie 健康检查。",
				entryHeaderRefreshTitle: "会话标题栏刷新按钮",
				entryHeaderRefreshHint: "仅刷新插件状态，不重载页面；默认关闭。",
				entryAccountTitle: "账号菜单重启项",
				entryAccountHint: "在左下角账号菜单显示「重启应用」，不兼容时自动跳过。",
				accountRestart: "重启应用",
				warnExpireSetting: "强制确认有效期",
				restartingPageHint: "正在重启…本页马上会断开。",
				warnAgainHint: " 再点一次「仍要重启？」才会执行。",
				// 等空闲再重启（B 项）
				waitAndRestart: "等空闲再重启",
				cancelWaiting: "取消等待",
				headerCancelWaitHint: "点击取消这次重启等待",
				refreshShort: "刷新",
				settingsRestartMoved: "重启在会话标题栏执行",
				forceNow: "仍要立即重启",
				waitingScheduled: "已安排：等任务跑完后自动重启。",
				waitingQueuedScheduled: "已安排等待：排队消息处理完成并空闲后自动重启。",
				waitingCancelled: "已取消等待；需要时再点重启。",
				nothingToCancel: "当前没有等待中的请求（可能已经开始执行）。",
				waitingLine: "等待中：自 {at} 起已等 {elapsed} 秒（最长 {max} 分钟，空闲后自动重启）",
				waitingQueuedHint: "仍有排队消息待处理。若长时间没有进展，可检查相关会话，或取消等待后自行决定是否强制重启。",
				// 2026-12-18 晚：等空闲更明白（在等谁）+ 「只等这一轮答完」。
				waitTurnAndRestart: "这轮答完就重启",
				waitTurnTitle: "只等正在生成的这一轮结束就重启；排队消息和后台任务不耽误",
				waitingTurnScheduled: "已安排：这一轮答完就重启。",
				waitingTurnLine: "这一轮答完就重启：自 {at} 起已等 {elapsed} 秒（最长 {max} 分钟，不等排队消息和后台任务）",
				waitingForNames: "正在等：{names}",
				// 2026-12-18 晚：重启后的「被打断清单」。
				interruptedLead: "这次重启时被打断的工作：{parts}。",
				interruptedTurns: "{n} 项正在生成或运行工具",
				interruptedJobs: "{n} 个后台任务在跑",
				interruptedQueued: "{n} 个会话有排队消息",
				interruptedNote: "这些工作不会自动恢复，需要的话请到对应会话里重新发起。",
				interruptedDismiss: "知道了",
				expectedRestart: "上次同类重启交接约 {sec} 秒，可作参考。",
				"reason_args-uncertain": "读不出旧实例的启动参数，为避免丢配置，这次没有执行。可手动重开应用。",
				"reason_bad-handoff": "重启交接信息不完整，已中止。可重试一次；仍失败请手动重开应用。",
				"reason_helper-died": "辅助进程中途退出了，重启没有完成。可再试一次。",
				"reason_helper-exited": "辅助进程已退出且未确认新实例就绪。请确认窗口是否已恢复。",
				"reason_helper-spawn-failed": "无法启动辅助进程，重启没有执行。可手动重开应用。",
				"reason_host-kill-failed": "旧实例没能关闭，重启中止。可再试一次，或手动重开应用。",
				"reason_identity-changed": "目标进程的身份在操作中途变了，为安全起见中止。可再试一次。",
				"reason_identity-unproven": "无法证明要关闭的就是当前实例，为安全起见没有动手。可再试一次。",
				"reason_port-foreign": "端口被另一个实例占着，归属不明，已中止。请确认没有其它实例在运行。",
				"reason_port-held": "旧端口一直没释放，重启中止。可再试一次。",
				"reason_ready-port-missing": "新实例起来了但没找到监听端口，结果无法确认。请查看窗口是否正常。",
				"reason_ready-unverifiable": "无法确认新实例是否就绪。请查看窗口是否正常。",
				"reason_record-missing": "这次操作的状态记录缺失，无法判断进度。请确认窗口状态，必要时手动重开。",
				"reason_relaunch-failed": "新实例没能启动，重启失败。可手动重开应用。",
				"reason_state-write-failed": "无法保存操作状态，为安全起见没有动手。可再试一次。",
				"reason_stop-failed": "旧实例没能正常关闭，重启中止。可再试一次，或手动重开应用。",
				"reason_timeout": "等了很久仍未完成，结果不确定。请确认窗口状态，必要时再点一次。",
				waitingSuffix: "；已安排：跑完自动重启。",
				waitingQueuedSuffix: "；已安排：排队消息处理完成并空闲后自动重启。",
				// 2026-12-18：重启完成轻提示 / 正在重启提醒 / 快捷键（可选服务，缺了不影响）。
				toastRestartDoneSec: "重启完成 · 窗口恢复耗时 {sec} 秒",
				toastRestartDone: "重启完成，应用已恢复。",
				toastRestartStarting: "正在重启…",
				toastViewDetails: "查看详情",
				// 2026-12-24：轻提示改版为插件自己的「重启回执」卡片 —— 标题 + 次行 + 右侧动作。
				toastDoneTitle: "重启完成",
				toastDoneMeta: "窗口恢复耗时 {sec} 秒",
				toastStartingMeta: "正在保存会话并重新拉起窗口",
				toastDoneMetaPlain: "应用已恢复",
				shortcutOpenLabel: "打开重启面板",
				shortcutNoPanel: "无法打开重启面板，请从侧栏或设置进入",
				// 守卫的结构化组句（E 项）：宿主只给计数，句子由客户端按语言组
				guardTurns: "{n} 项正在生成或运行工具",
				guardJobs: "{n} 个后台任务在跑",
				guardTasksLine: "有任务正在运行（{parts}）",
				guardQueuedOnlyLine: "{q} 个会话有待处理的排队消息",
				guardMixedLine: "有任务正在运行（{running}），另有 {q} 个会话有待处理的排队消息",
				guardInstalling: "插件正在安装或更新",
				// 2026-12-18：守卫明细 —— 谁在跑（会话标题 / 后台任务名）。
				guardSessionName: "会话「{name}」",
				guardJobName: "后台任务「{name}」",
				guardNamesInline: "，正在跑：{names}",
				guardOpenSessions: "打开会话：",
				openSessionHint: "打开会话「{name}」",
				guardAsk: "。继续重启会打断它们（正在写的文件可能停在半路）。",
				listSep: "、",
				lineSep: "；",
				// 确认框
				riskTitle: "重启桌面应用？",
				riskAck: "我知道这会打断上面列出的工作（正在写的文件可能停在半路）",
				riskCancel: "取消",
				riskClose: "关闭",
				riskConfirm: "仍要重启",
				// 无障碍：**只放短状态词，一律 ≤4 个字**（2026-10-20 用户定的口径）。
				// 第三方皮肤（dsh-claude-style 等）会把 aria-label 当可见行标题
				// 画出来（源码实证：getAttribute("aria-label") || textContent），
				// 所以这里不但不能带动态提示，连修饰语也要省掉。
				ariaIdle: "重启应用",
				ariaRestarting: "重启中",
				ariaScheduled: "已排程",
				ariaWarnArmed: "仍要重启",
				ariaWarnWait: "请稍等",
				ariaConfirm: "确认重启",
				ariaError: "重试",
				ariaUnknown: "结果未知",
				// 倒计时/暂停/等待的短状态词（≤4 字，无动态数字——数字
				// 由 labelCountdown 拼接，动态内容走 aria-describedby）。
				ariaCountdown: "倒计时",
				ariaPaused: "已暂停",
				ariaWaiting: "等待中",
				// 主区面板右上角的状态词（与标题同一行，所以要短）
				statusReady: "就绪",
				statusBusy: "有任务正在运行",
				statusQueued: "有待处理排队消息",
				statusWaiting: "等待中",
				statusError: "失败",
				statusDesktopOnly: "仅桌面版",
				statusUnavailable: "暂时无法读取桌面应用状态，请重试。",
				statusUnknown: "结果未知",
				retryStatus: "重试状态",
				refreshStatus: "刷新状态",
				// 重启完成回执（2026-10-21）：{time} 是本机时刻，{sec} 是停机秒数
				restartReceipt: "宿主已于 {time} 恢复（交接 {sec} 秒）",
				restartConclusionWithReceipt: "重启完成 · 窗口恢复耗时 {sec} 秒 · {time} 恢复",
				restartConclusionHostFallback: "重启完成 · 宿主恢复耗时约{sec}秒 · {time} 恢复",
				restartConclusionPlain: "重启完成，宿主已连通",
				opScheduled: "已排程，等待辅助进程核验…",
				opVerify: "正在核验目标进程…",
				opStop: "正在关闭旧实例…",
				opPortWait: "等待端口释放…",
				opLaunch: "正在打开新实例…",
				opReady: "等待界面就绪…",
				opOk: "宿主已连通",
				// 2026-12-08：按「宿主就绪 + 窗口出现」提前结案时，如实说明界面回执还没到
				// （回执一到，宿主会把 reason 改回 ready-without-port，这句话自动消失）。
				opOkHostOnly: "宿主已连通；界面回执未到，可到应用窗口核对",
				hostOnlySuffix: "；界面回执未到，可到应用窗口核对",
				opFailed: "重启没有成功：{reason}",
				opUnknown: "重启结果不确定：{reason}。请确认窗口是否已恢复，必要时再试一次。",
				opReason: "见诊断信息",
				// 设置分区
				setTitle: "重启桌面应用",
				stageLine: "各阶段累计耗时：{total} 秒（{parts}）",
				stageVerify: "核验",
				stageStop: "关停",
				stagePortWait: "等端口",
				stageLaunch: "拉起",
				stageReadyWait: "等就绪",
				stageReady: "收尾",
				diagCopy: "复制诊断摘要",
				diagBusy: "读取中…",
				diagCopied: "已复制，可直接粘贴到反馈里",
				diagManualCopy: "无法自动复制，请手动选中下面的文本",
				diagFailed: "读取诊断失败，稍后再试",
				hostAuthUnavailable: "此宿主缺少平台鉴权服务，重启功能已禁用",
				hostDisabledByConfig: "插件配置里把 enabled 设成了 false，重启功能已停用",
				setDesc: "管理重启入口、手动与定时规则，以及记录与维护工具。多数修改立即生效；总开关与 /restart-desktop 在插件配置里。",
				localSaveFailed: "保存失败，已保留原设置：",
				noticeRead: "标记已读",
				noticeClearRead: "清空已读诊断",
				noticeUnreadLead: "以下 {n} 条重启记录尚未确认；标记已读后会收进下方历史。",
				noticeHistoryCount: "已读诊断（{n}）",
				noticeHistoryLatest: "历史 · {text}",
				noticeHistoryLatestAt: "历史 · {stamp} {text}",
				// 2026-11-03 r2 审查（A1/E5 + 人工出口）：给三条此前只有原始码/没有
				// 出口的状态配人话与动作。
				manualCheckPending: "重启记录读不出开始时间，状态可能已经过期。请核对窗口是否已恢复；必要时手动重开应用。",
				clearOpLabel: "我已核对，清除重启状态",
				clearOpFailed: "清除没有成功，请重试或手动重开应用。",
				"reason_reclaimed": "已按证据回收：没有仍在运行的辅助进程",
				noticeDetails: "展开脱敏详情",
				noticeDelivery: "系统通知未确认可见；此提醒会保留至明确标记已读。",
				// 2026-12-14：macOS 上系统横幅是「本平台不支持」，不是「未确认」——不能糊成一句。
				noticeDeliveryUnavailable: "本平台不支持系统通知；此提醒会保留在面板里，直到你标记已读。",
				noticeError: "诊断读取或已读保存失败，请重试。",
				requestDeadline: "最晚 {at} 自动取消（30 分钟总期限）",
				requestCountdown: "倒计时：{sec} 秒后执行",
				requestPaused: "倒计时已暂停，等待你的选择。",
				// 2026-10-26 缺陷 2：倒计时/暂停/等待必须出现在用户点击的那个入口。
				// 标题栏与侧栏不渲染主面板的 waitingLine 段落，所以按钮文字
				// 本身要带上状态。labelCountdown 形如「5s」。
				labelCountdown: "{sec}s",
				labelPaused: "已暂停",
				labelWaiting: "重启等待中",
				// 2026-10-28 等待态主按钮锁定：主按钮文字改禁用语义，
				// 不再显示「等待中」状态词（那看起来像个可点的状态标签）。
				labelLocked: "已锁定",
				continueWaiting: "继续等待",
				cancelRequest: "取消请求",
				confirmNow: "确认立即重启",
				confirmNowHint: "立即重启会跳过等待和倒计时，可能打断工作。安装和身份保护仍然有效。",
				hostTooOld: "当前运行的宿主还是旧进程，重启应用后这几项才能用",
				countdownSetting: "空闲后等待倒计时",
				entryPanelTitle: "重启面板（侧栏顶部）",
				entryPanelHint: "侧栏顶部入口；关闭仅隐藏入口，面板本身仍在。",
				openPanelLink: "打开重启面板",
				openPanelNoteOff: "（侧栏入口已关闭）",
				openPanelFallbackEnabled: "已打开侧栏入口，请用侧栏顶部那一条进入",
				openPanelFallbackSidebar: "此版本不支持从设置跳转，请用侧栏顶部那一条进入",
				entryFooterTitle: "侧栏底部入口",
				entryFooterHint: "显示在左侧边栏底部（设置区上方）；点两次直接重启。",
				entryHeaderTitle: "会话标题栏重启按钮",
				entryHeaderHint: "显示在会话页标题栏右侧，随手可用。",
				entryRowTitle: "「通用设置 → 常规」状态行",
				entryRowHint: "只显示状态并可刷新，不会重启应用；默认关闭。",
				// 清理与维护
				sweepLabel: "遗留快照清理预览",
				sweepHint: "扫描异常退出后遗留的临时目录；默认只预览，不自动删除。",
				sweepAutoLabel: "启动时自动扫描遗留快照（仅预览）",
				sweepAutoShort: "启动时自动扫描",
				sweepCancel: "取消扫描",
				sweepRunLabel: "立即扫描预览",
				sweepRunning: "扫描中…",
				sweepRunningLine: "正在扫描遗留快照…",
				sweepAria: "立即扫描一次遗留快照预览",
				sweepReading: "正在读取当前设置…",
				sweepOn: "已开启：每次启动时扫描并预览候选项，不会删除。",
				sweepOff: "已关闭：启动时不会自动扫描。",
				sweepLastPrefix: "上次扫描",
				sweepPreviewPrefix: "上次预览",
				sweepCleanLastPrefix: "上次清理",
				sweepJustNow: "刚刚扫描",
				sweepPreviewJustNow: "刚刚预览",
				sweepJustNowDone: "扫描已完成。",
				sweepPreviewFoundNone: "：扫描 {scanned} 项，未发现可清理候选。",
				sweepPreviewFound: "：扫描 {scanned} 项，发现 {count} 个可清理目录（预计可释放 {mb} MB）。",
				sweepPreviewReadOnlyNote: "当前仅扫描预览，不会自动删除。",
				sweepPreviewArmedNote: "仅预览，尚未删除；确认后点「清理候选」。",
				sweepPreview: "：扫描 {scanned} 项，发现 {count} 个候选项（估算 {mb} MB）",
				sweepCandidatesTitle: "候选项（最多列 5 条）",
				sweepCandidateMore: "另有 {n} 条未列出",
				sweepAllowDelete: "允许删除候选项",
				sweepAllowDeleteHint: "默认关闭。打开后才出现「清理候选」；删除不可逆，只删能核验的目录。",
				sweepCleanLabel: "清理候选",
				sweepCleanConfirmShort: "确认删除？",
				sweepCleanConfirm: "发现 {count} 个可清理目录（预计可释放 {mb} MB）；再次点击确认删除，6 秒内有效。删除不可恢复。",
				sweepArming: "正在预览确认名单…",
				sweepCleanRefused: "还没开启删除：请先打开上面那个开关。",
				sweepCleanDeleteDisabled: "已关闭删除权限：当前仅扫描预览，不允许删除。",
				sweepDeleteUnconfirmed: "删除权限状态尚未确认（{error}）；请重试读取后再清理。",
				sweepSaveUncertainReconciled: "保存响应未确认（{error}），已向宿主核对当前设置。",
				sweepDeleteStillOn: "宿主仍保持允许删除，当前未关闭删除权限。",
				sweepBadResponse: "宿主返回格式异常",
				sweepUnconfirmedShort: "状态尚未确认",
				sweepSaveErrorShort: "保存未成功",
				sweepCleanDone: "已删除 {n} 个目录，释放约 {mb} MB",
				sweepCleanPartialKept: "（另有 {kept} 个因发生变化、失败或被取消而保留）",
				sweepCleanZero: "未删除任何目录（没有符合条件且一致的候选）。",
				sweepCanDeleteHint: "上面这些只是预览；确认无误后点「清理候选」才会真正删除。",
				sweepSummary: "{n} 个候选 · {mb} MB",
				sweepSummaryCleaned: "已清理 {n} 项 · 0 个剩余候选",
				sweepSummaryNone: "尚未扫描",
				sweepRunning: "扫描中…",
				sweepReadErrorShort: "状态无法读取",
				sweepLastFailed: "上次扫描失败",
				sweepSkippedNotPreviewed: "未删除：请先点「立即扫描」确认候选，再删除。",
				sweepSkippedExpired: "未删除：预览批次已过期或被刷新，请重新扫描预览后再确认。",
				sweepSkippedCancelled: "未删除：清理已取消，未处理的候选目录已保留。",
				sweepSkippedChanged: "未删除：预览后部分候选内容已变化，请重新扫描后再试。",
				sweepSkippedOwner: "未删除原因：无法确认候选项归属。",
				sweepSkippedActive: "未删除原因：宿主仍有活动会话。",
				sweepRecovery: "操作失败：{error}",
				sweepRetryRead: "重试读取",
				sweepRetryWrite: "重试上次操作",
				// 问题 2：扫描失败/不完整要能看懂，不要把对象拼成 [object Object]
				sweepErrorShort: "读取临时目录失败（{code}）：这次没有完成扫描。",
				sweepPartialShort: "扫描未完成（已取消或超出预算），下面是已扫描到的部分结果。",
				sweepPrefiltered: " 已预先排除 {n} 项。",
				sweepPartialSummary: "已扫描 {scanned} 项，发现 {count} 个候选项（估算 {mb} MB）；仅预览，未删除。",
				sweepUnknown: "未知错误",
				sweepDetailA: "DSH 的「改动快照」会在系统 Temp 创建目录，异常退出后可能遗留。",
				sweepDetailB: "默认只扫描并预览；开启上面的开关后才会真正删除，删掉的容量也不等于立即回收磁盘。",
				// 收拾界面
				hideContactLabel: "隐藏账号菜单「意见反馈」",
				hideContactOn: "已隐藏：账号菜单只剩「设置」和登录/退出，避免误点。",
				hideContactOff: "已显示：该项照常出现在「设置」下方。",
				hideInspectorLabel: "隐藏右下角「NodeJS 诊断」按钮",
				hideInspectorOn: "已隐藏：右下角悬浮按钮不再显示，{shortcut} 仍可打开开发者工具。",
				hideInspectorOff: "已显示：右下角悬浮按钮照常出现。",
			},
			en: {
				requestTimedOut: "No response within 10 seconds",
				settingSaveUncertain: "Save outcome is unconfirmed; a read-back was attempted. Check before retrying: ",
				submissionUnknown: "Submission is unconfirmed; checking host state. Do not resubmit. If it remains unconfirmed, quit and reopen the app manually.",
				submissionReconciled: "Host state checked; actions are available again.",
				recoveryAckFailed: "The restart client recovery receipt was not saved. Refresh status to retry.",
				"reason_ready-unconfirmed": "Host or restart client recovery is unconfirmed",
				"reason_late-receipt": "The receipt arrived late; recovery was confirmed anyway (counted as success)",
				"reason_ready-host-only": "New host is ready and the window is up; the client receipt has not arrived yet",
				"reason_submission-unknown": "Submission is unconfirmed; check host state first",
				guardUnknown: "Task activity is unverified; a normal request will keep waiting",
				taskCheckTitle: "Task check",
				taskVerified: "Idle",
				taskBusy: "Tasks running",
				taskQueued: "Queued messages",
				taskUnknown: "Not yet verified",
				historyLastLabel: "Last restart",
				historyLastWindowLabel: "Last window recovery",
				historyLastReadyLabel: "Last ready wait",
				historyTitle: "Restart history",
				historyHint: "Plugin-initiated restarts only; turning off display in Settings does not pause recording.",
				historyResultOk: "ok",
				historyResultFailed: "failed",
				historyResultUnknown: "unknown",
				historyStageBottleneck: "Longest stage: {label} ({pct}%)",
				historyStageTotal: "Restart stages total: {total}s",
				historyStageTotalTip: "Total from pre-flight verify to cleanup. Window recovery only measures old window closed to new window shown.",
				historyRowLatest: "Latest",
				historyRowHistory: "Past",
				historyMedianLine: "Median {sec}s",
				historyColDelta: "vs median",
				deltaFastShort: "-{d}s",
				deltaSlowShort: "+{d}s",
				deltaSameShort: "median",
				trendClickHint: "Click a bar to inspect",
				detailNoStages: "No stage timings recorded for this run.",
				detailNoteLatest: "{minor}Longest stage: {label} ({pct}%).",
				detailCmpSlower: "{d}s slower than latest",
				detailCmpFaster: "{d}s faster than latest",
				detailCmpSame: "Matches latest",
				detailCmpMain: ", mostly in {label} ({d})",
				dateToday: "Today {time}",
				dateYesterday: "Yesterday {time}",
				refreshed: "Refreshed",
				historyTrendRange: "({min}s – {max}s)",
				schedPostponeShort: "+{min}m",
				receiptDoneShort: "Recovered {time}",
				panelShortcutHint: "Shortcut: {keys} opens this panel",
				historyPanelLabel: "Show restart history in the panel",
				historyPanelHint: "Right switch: show the history card in the restart panel (recording continues when off).",
				historyOpenPanel: "Open panel",
				historyRecentTitle: "Recent runs",
				historyEmpty: "No records yet",
				historyNoValidSamples: "{n} recorded, no valid timing samples yet",
				historyColWhen: "When",
				historyColDuration: "Duration",
				historyColWindow: "Window",
				historyColReadyCol: "Ready wait",
				approxMark: "~",
				historyColResult: "Result",
				schedRestartHours: "Interval restart",
				schedRestartAt: "Daily restart",
				schedShutdownAt: "Daily shutdown",
				schedHoursUnit: "hours",
				schedHourUnit: "hour",
				schedHoursValue: "Every {n}h",
				schedOffOption: "Off",
				schedClearTime: "Clear time",
				schedTimeDone: "Done",
				schedQuickPick: "Presets",
				secondsShort: "s",
				schedMinuteUnit: "min",
				loading: "Loading settings…",
				editAction: "Edit",
				editField: "Edit {label}",
				discardEdit: "Discard changes to {label}",
				scheduleEnable: "Enable {label}",
				notSet: "Not set",
				schedRestartHint: "Restart once a day at a fixed time; independent of interval restart.",
				nextRunLine: "Next: {when}",
				nextRunToday: "today {at}",
				nextRunTomorrow: "tomorrow {at}",
				nextRunDay: "{month}/{day} {at}",
				nextRunYearDay: "{year}/{month}/{day} {at}",
				remainHoursMin: "{h}h {m}m left",
				remainMin: "{m}m left",
				remainSec: "{s}s left",
				schedKindRestart: "restart",
				schedKindShutdown: "shutdown",
				imminentBanner: "Scheduled {kind} in {sec}s",
				imminentBannerDue: "Scheduled {kind} is due, waiting for idle",
				schedWaitingForIdle: "You can cancel or postpone while it waits.",
				headerImminent: "{kind} in {sec}s",
				headerImminentDue: "{kind} pending",
				cancelThisRun: "Cancel this run",
				schedPendingRestart: "Scheduled restart · {when}",
				schedPendingShutdown: "Scheduled shutdown · {when}",
				schedLastFireOnTime: "Last schedule: {when} · on time",
				schedLastFire: "Last schedule: {when} · fired at {clock} ({drift})",
				schedMissedNotRunning: "{kind} did not run: {when} (the app was not running at that time)",
				schedMissedWindow: "{kind} did not run: {when} (the app was running but missed the window)",
				schedMissedIdleTimeout: "{kind} did not run: {when} (waiting for idle timed out)",
				schedMissedBlocked: "{kind} did not run: {when} (pre-run checks did not pass)",
				schedMissedFailed: "{kind} did not run: {when} (execution failed)",
				schedMissedRuleChanged: "Scheduled {kind} for {when} was cancelled (schedule rule changed)",
				schedMissedHostRestarted: "{kind} did not run: {when} (the host restarted)",
				schedMissedExpiredWhileClosed: "{kind} did not run: {when} (the idle wait expired while the app was closed)",
				schedMissedRollbackFailed: "{kind} did not run: {when} (schedule rollback failed)",
				scheduleUnavailable: "Scheduled actions are paused because their state could not be read safely. Manual restart is still available.",
				scheduleRollbackFailed: "This scheduled restart did not run. The plugin could not restore the previous schedule timing and will retry saving it automatically.",
				scheduleAlreadyEnded: "This scheduled run has already ended. The next scheduled run is unchanged.",
				scheduleAlreadyEndedRefreshFailed: "This scheduled run has already ended, and the next run is unchanged. The current status could not be refreshed; read it again before acting.",
				schedPendingNote: "It runs on time if you do nothing",
				schedPendingRepeatNote: "Runs on time if you do nothing · repeats {cadence}; cancel skips this run only",
				schedPendingOnceNote: "Runs on time if you do nothing · one-time schedule",
				schedPendingCancelRepeatTip: "Skips this occurrence only ({cadence}); the rule stays active. Disable it in Settings → Schedule.",
				schedPendingCancelOnceTip: "Cancelling disables this one-time schedule",
				scheduleActionWorking: "Updating this scheduled run…",
				scheduleOccurrenceMissing: "This schedule entry is out of date. Status was refreshed. Check the current entry before acting.",
				scheduleOccurrenceRefreshFailed: "No action was sent because this view has no schedule occurrence ID, and the current plan could not be read. Refresh status before acting.",
				scheduleActionConflict: "This schedule changed or expired. Refresh status and check the current plan.",
				scheduleActionFailed: "The host did not save this action. Check the current plan before trying again.",
				scheduleActionUnknown: "The result could not be confirmed. Do not repeat this action until you check the current plan.",
				scheduleActionRefreshed: "Status refreshed. Review the current plan before acting again.",
				scheduleActionRefreshFailed: "The action was accepted, but the latest plan could not be read. Refresh status before continuing.",
				scheduleActionSuccessPostpone: "The {kind} run planned for {when} was postponed. The current plan was refreshed.",
				scheduleActionSuccessSkip: "The {kind} run planned for {when} was cancelled. The current plan was refreshed.",
				scheduleActionSuccessSkipRepeat: "Skipped this {kind} ({name} · {cadence} — planned for {when}). This is a repeating rule — disable it in Settings → Schedule.",
				scheduleActionSuccessSkipNext: " Next: {when}.",
				schedPendingPostponed: "Postponed to {when}",
				schedPostpone: "Postpone {min} min",
				schedWarnTitle: "Warn before scheduled run",
				schedWarnHint: "Shows a cancellable prompt 60s before a scheduled run.",
				schedBadgeTitle: "Scheduled entry markers",
				schedBadgeHint: "Tints the sidebar entry and header button with a dot while a schedule exists; turning it off keeps the reminder above.",
				scheduleBadgeShort: "Scheduled {kind} {when}",
				scheduleBadgeSoon: "Scheduled {kind} soon · {remain}",
				saveField: "Save {label}",
				countdownHint: "Delay after idle before restarting; 0s restarts immediately (0–60s).",
				warnExpireHint: "How long the red \"Restart anyway?\" stays valid before cancelling itself (5–60s).",
				schedHoursHint: "Restart every N hours (1–72 hours); use the switch on the right to enable or pause.",
				schedShutdownHint: "Quit once a day (does not reopen); waits up to 30 min for idle and skips missed runs.",
				schedSaved: "Saved",
				schedForceTitle: "Run schedules directly by default",
				schedForceHint: "Off by default (wait for idle). Applies only to plans set to Follow global; individual calendar plans can override it.",
				schedForceActiveWarn: "Default active: plans following global will interrupt running work.",
				schedForceIdleHint: "Enabled, though no schedule is active yet.",
				schedBreakerWindowLabel: "Window",
				schedBreakerMaxLabel: "Limit",
				schedSaveShort: "Save",
				schedCancelShort: "Cancel",
				schedSummaryMulti: "{n} schedules active. Next: {first} ({when}).",
				schedSummaryOverlap: "{n} schedules active; {first} and {second} overlap ({at}). {first} runs first.",
				schedSummaryNearTie: "{n} schedules active. Next: {first} ({when}); {second} is less than 1 minute later — the earlier one runs first (shutdown wins on an exact tie).",
				schedSummaryCloseRestart: "{n} schedules active. Next: {first} ({when}); {second} is only {gap}m later — {max} automatic restarts within {window} trigger the breaker and disable restart schedules.",
				schedSummaryCloseRestartNoBreaker: "{n} schedules active. Next: {first} ({when}); {second} is only {gap}m later (breaker is off).",
				schedSummaryCloseMixed: "{n} schedules active. Next: {first} ({when}); {second} is only {gap}m later. Once shut down, it will not reopen.",
				schedSummaryCloseMixedRestartFirst: "{n} schedules active. Next: {first} ({when}); {second} is only {gap}m later. {first} runs first; once shut down, it will not reopen.",
				schedSummaryPostponed: "A scheduled {kind} is postponed ({when}); regular schedules resume after it runs or is cancelled.",
				schedPlansGroup: "Calendar schedules",
				schedPlansAdd: "Add schedule",
				schedPlansCount: "Calendar schedules: {enabled} active, {total} total",
				schedIntervalDeferred: "Interval restart deferred to {when}",
				schedIntervalReset: "Restore original schedule",
				schedPlansCountMax: "Calendar schedules: {enabled} active, {total} / {max} total",
				schedPlansEmpty: "No calendar schedules yet. Pick a date and time for a one-time or repeating restart or shutdown.",
				schedPlansLimitReached: "Limit reached ({max})",
				schedPlanKindLabel: "Action",
				schedPlanDateLabel: "Date",
				schedPlanTimeLabel: "Time",
				schedPlanRepeatLabel: "Repeat",
				schedPlanRepeatOnce: "Once",
				schedPlanRepeatDaily: "Daily",
				schedPlanRepeatWeekly: "Weekly",
				schedPlanRepeatMonthly: "Monthly",
				schedPlanRepeatYearly: "Yearly",
				schedPlanRepeatCustom: "Custom",
				schedPlanEveryLabel: "Every",
				schedPlanUnitDay: "day(s)",
				schedPlanUnitWeek: "week(s)",
				schedPlanUnitMonth: "month(s)",
				schedPlanUnitYear: "year(s)",
				schedPlanWeekdaysLabel: "Weekdays",
				schedPlanWeekdayNames: "Sun,Mon,Tue,Wed,Thu,Fri,Sat",
				schedPlanLabelLabel: "Label (optional)",
				schedPlanLabelPlaceholder: "e.g. Pre-release restart",
				schedPlanSave: "Save",
				schedPlanCancel: "Cancel",
				schedPlanDelete: "Delete",
				schedPlanDeleteConfirm: "Confirm delete?",
				schedPlanEnded: "Ended",
				schedPlanMonthEndHint: "Shorter months clamp to the last day while keeping day {day} as the anchor.",
				schedPlanLeapHint: "Non-leap years use Feb 28 and leap years restore Feb 29.",
				schedPlanDstHint: "Runs in local time; DST fall-back days fire at most once.",
				schedPlanPastError: "A one-time schedule must be in the future.",
				schedPlanWeekdayError: "Select at least one weekday.",
				schedPlanAllWeekdaysHint: "All 7 days selected — equivalent to Daily. Will be saved as Daily.",
				schedPlanEveryError: "Interval must be an integer from 1 to 365.",
				schedPlanTimeError: "Choose a valid time (HH:MM).",
				schedPlanDateToday: "Today",
				schedPlanDateTomorrow: "Tomorrow",
				schedPlanPrevMonth: "Previous month",
				schedPlanNextMonth: "Next month",
				schedPlanYearMonth: "{year}-{month}",
				schedPlanSumOnce: "Once · {date} {time}",
				schedPlanSumDaily: "Daily at {time}",
				schedPlanSumWeekly: "Weekly on {days} at {time}",
				schedPlanSumMonthly: "Monthly on day {day} at {time}",
				schedPlanSumYearly: "Yearly on {month}/{day} at {time}",
				schedPlanSumCustomDay: "Every {n} day(s) at {time}",
				schedPlanSumCustomWeek: "Every {n} week(s) ({days}) at {time}",
				schedPlanSumCustomMonth: "Every {n} month(s) on day {day} at {time}",
				schedPlanSumCustomYear: "Every {n} year(s) on {month}/{day} at {time}",
				schedPlanDayJoin: ", ",
				schedPlanWeekdayPrefix: "",
				schedPlanStartDateLabel: "Start date",
				schedPlanTimeOnlyLabel: "Time",
				schedPlanDatePlaceholder: "YYYY-MM-DD",
				schedPlanTimePlaceholder: "HH:MM",
				schedPlanPrevYear: "Previous year",
				schedPlanNextYear: "Next year",
				schedPlanDateNextWeek: "Next week",
				schedPlanDateInvalid: "Enter a valid date (YYYY-MM-DD)",
				schedPlanTimeInvalid: "Enter a valid time (HH:MM)",
				schedPlanDuplicate: "Duplicate",
				schedPlanCopySuffix: " (copy)",
				schedPlanModeWait: "Wait for idle",
				schedPlanModeForce: "Run directly",
				schedPlanDstShort: "Uses local time",
				schedPlanPreviewLabel: "Next runs: ",
				schedPlanPreviewOnceSuffix: " (runs once, then turns off)",
				schedPlanPreviewEmpty: "No upcoming run",
				schedPlanWarnOverlap: "Overlaps with “{name}” at {at}; shutdown takes priority.",
				schedPlanWarnDuplicate: "An identical schedule already exists (“{name}”). When both are enabled only one runs; the other is recorded as missed.",
				schedPlanWarnNearTie: "Less than 1 minute from “{name}”; earlier runs first (shutdown wins ties).",
				schedPlanWarnBreaker: "Only {gap}m from “{name}”; {max} automatic restarts within {window} disable restart schedules.",
				schedPlanWarnBreakerOff: "Only {gap}m from “{name}” (breaker is off).",
				schedPlanWarnMixed: "Only {gap}m from “{name}”; the app will not reopen after shutdown.",
				schedPlanWarnForceNote: "This plan runs directly and will interrupt active work when due.",
				schedPlanModeToggleTitle: "Click to toggle execution mode for this plan (Wait for idle / Run directly)",
				schedPlanModeLabel: "When due",
				schedPlanModeFollow: "Follow global",
				schedPlanModeFollowHint: " (currently: {mode})",
				schedBreakerTitle: "Auto-restart breaker",
				schedBreakerHint: "Stops restart schedules after repeated automatic restarts in a short window; shutdown schedules stay active.",
				schedBreakerOffWarn: "Circuit breaker is off: repeated automatic restarts will not pause schedules.",
				schedBreakerValue: "{window} · {max}×",
				schedBreakerWindowUnit: "min",
				schedBreakerMaxUnit: "times",
				schedBreakerWindowHours: "{h}h",
				schedBreakerWindowMins: "{m}m",
				schedPlanQuickLabel: "Quick add",
				schedPlanQuick30m: "In 30m",
				schedPlanQuick1h: "In 1h",
				schedPlanQuick2h: "In 2h",
				schedPlanQuickTonight23: "Tonight 23:00",
				schedPlanQuickTomorrow23: "Tomorrow 23:00",
				schedPlanQuickToday04: "Today 04:00",
				schedPlanQuickTomorrow04: "Tomorrow 04:00",
				schedPlanClearEnded: "Clear ended ({n})",
				schedPlanClearedEnded: "Cleared {n} ended one-time schedule(s).",
				schedPlanClearedEndedOne: "Cleared 1 ended one-time schedule.",
				schedPlansCountUnified: "{enabled} active · {total} total",
				schedPlansCountUnifiedMax: "{enabled} active · {total} total (calendar {plans}/{max})",
				schedPlansCountWithInterval: "{enabled} active (incl. interval) · {total} total",
				schedPlansCountWithIntervalMax: "{enabled} active (incl. interval) · {total} total (calendar {plans}/{max})",
				schedPlansEmptyWithInterval: "Interval restart is active; you can also add one-time or recurring calendar schedules.",
				schedPlanNoTimeOnce: "Once · {date}",
				schedPlanNoTimeDaily: "Daily",
				schedPlanNoTimeWeekly: "Weekly on {days}",
				schedPlanNoTimeMonthly: "Monthly on day {day}",
				schedPlanNoTimeYearly: "Yearly on {month}/{day}",
				schedPlanNoTimeCustomDay: "Every {n} day(s)",
				schedPlanNoTimeCustomWeek: "Every {n} week(s) ({days})",
				schedPlanNoTimeCustomMonth: "Every {n} month(s) on day {day}",
				schedPlanNoTimeCustomYear: "Every {n} year(s) on {month}/{day}",
				schedPendingMoreShow: "{n} more scheduled",
				schedPendingMoreHide: "Hide upcoming",
				schedPendingMoreHint: "Postpone and cancel apply to this occurrence only; disable or manage rules in Settings → Schedule.",
				schedPendingModeForce: "Direct",
				schedPendingModeWait: "Wait idle",
				schedPlanSaveHint: "Esc to close",
				schedPlanCloseAria: "Close schedule editor",
				schedPlanIntervalTag: "Interval",
				schedPlanEditorNew: "New schedule",
				schedPlanEditorEdit: "Edit schedule",
				shutdownConclusion: "Scheduled shutdown · closed at {time} (it will not reopen by itself)",
				shutdownConclusionPlain: "Scheduled shutdown · closed (it will not reopen by itself)",
				historyResultShutdown: "closed",
				historyStat: "Last {n} valid restarts: median {med}s · avg {avg}s · fastest {min}s · slowest {max}s",
				historyStatMetric: "Last {n} valid restarts ({metric}): median {med}s · avg {avg}s · fastest {min}s · slowest {max}s",
				historyStatCompact: "Last {n} restarts: median {med}s · avg {avg}s",
				historyStatMetricCompact: "Last {n} restarts ({metric}): median {med}s · avg {avg}s",
				historyMetricWindow: "window recovery",
				historyMetricReadyWait: "ready wait",
				historyThisRun: "This run {cur}s",
				historySameAsMedian: "matches median",
				historyFaster: "{d}s faster than median",
				historySlower: "{d}s slower than median",
				historyTrendLabel: "Duration trend",
				historyTrendWindowLabel: "Window trend",
				historyTrendReadyLabel: "Ready wait",
				historyTrendBar: "{when} · {sec}s",
				historyTrendEmptyBar: "{when} · no duration recorded",
				nextCountdown: "Wait after idle",
				idleWaitNone: "No wait",
				secondsValue: "{sec}s",
				entriesGroup: "Entries and buttons",
				manualGroup: "Restart & task detection",
				ignoreSubagentsLabel: "Ignore hidden background subagents",
				ignoreSubagentsOn: "On: hidden background subagents are ignored; your sessions are still checked.",
				ignoreSubagentsOff: "Off: hidden subagents count as tasks; other plugins' background work may prompt you.",
				showToastsLabel: "Restart toast notifications",
				showToastsOn: "On: shows a top toast when restart starts and finishes.",
				showToastsOff: "Off: hides restart toasts; panel and entry status still update.",
				scheduleGroup: "Scheduled runs",
				scheduleBehaviorGroup: "Behavior & reminders",
				historyGroup: "Restart history",
				diagnosticsGroup: "Health and diagnostics",
				declutterGroup: "Interface cleanup",
				declutterHint: "These switches are unrelated to restarting and only hide other interface controls.",
				settingsTabsLabel: "Settings sections",
				tabGeneral: "General",
				tabSchedule: "Schedule",
				tabMaintenance: "Maintenance",
				tabScheduleActive: "Schedule or direct run active",
				diagTitle: "Diagnostics summary",
				diagHint: "Generates redacted diagnostic info you can paste into an issue.",
				versionShort: "v{version}",
				cookieNoSample: "No downtime sample yet",
				pluginName: "Restart Desktop App",
				navLabel: "Restart App",
				desktopOnly: "Desktop app only",
				desktopOnlyRow: "This is not the desktop build; this row works only inside the desktop app.",
				desktopOnlyPanel: "This is not the desktop build; this panel works only inside the desktop app.",
				defaultHint: "This row only shows and refreshes the restart status; it does not restart the app. Use the sidebar bottom or the session title bar to restart.",
				panelDescIdle: "Restart the whole DeepSeek Harness desktop app.",
				panelDesc: "Restarts the whole desktop app. A restart interrupts work in progress; sessions are usually saved on a normal shutdown, but an abnormal forced stop can leave the last part of a record incomplete. Prefer waiting until idle.",
				wholeAppTooltip: "Restart the whole desktop app (ends the current instance and opens it again)",
				tooltipConfirmNext: "Confirm restart: click again within 5 seconds",
				tooltipRestarting: "Restarting… the window will close and reopen by itself",
				restarting: "Restarting…",
				scheduled: "Scheduled",
				confirmRestart: "Confirm?",
				stillRestart: "Anyway?",
				confirmRestartShort: "Confirm?",
				stillRestartShort: "Anyway?",
				wait: "Hold on…",
				retry: "Retry",
				restart: "Restart",
				scheduledRestart: "Restart scheduled: the window will close shortly and reopen by itself.",
				blockedFallback: "A plugin install/update is running; restart again once it finishes",
				guardFallback: "Work is currently in progress",
				blockedSuffix: "; restarting stays blocked until it finishes.",
				clickTwiceSuffix: "; click twice to restart anyway",
				clickTwiceInterruptSuffix: "; you can still click twice to restart, but that would interrupt them.",
				// 2026-10-29 copy fix: the first click now goes straight to warn
				// (two clicks force-restart); the old three-step wording is stale.
				forceTwoClickSuffix: "; click twice to force it, interrupting them.",
				queuedForceTwoClickSuffix: ". Waiting until processed is recommended; click twice to force it anyway.",
				warnConfirmLine: "Click once more to confirm the force-restart (valid for {sec}s)",
				cookieReasonSqlite: "This Node runtime does not support built-in SQLite; checking and backup were skipped.",
				cookieReasonRunning: "The old instance has not fully exited; checking and backup were skipped.",
				cookieReasonDatabase: "The database is unavailable or still locked; reading and backup were not forced.",
				cookieReasonBackup: "Backup did not complete; the original database was not modified.",
				cookieReasonOther: "The check or backup did not complete; see the restart log.",
				cookieReasonTimeout: "The check exceeded 8 seconds and was stopped before relaunch; showing the previous sample.",
				announceCountdown: "Restart countdown started",
				cookieTitle: "Authentication Cookie health",
				cookieHint: "Checked only during a restart through this plugin after exit (not live).",
				cookieManual: "Over limit: fully quit DSH first; Cookies is locked while running. Keep a backup, then manually delete %APPDATA%\\@deepseek-ai\\dsh-desktop\\Network\\Cookies (rebuilt at launch; sign-in may be required), or clear Cookies using browser developer tools. This plugin never deletes them.",
				cookieNormal: "Normal",
				cookieNear: "Near limit",
				cookieExceeded: "Over limit",
				cookieUnavailable: "Unavailable",
				cookieSnapshot: "Last downtime check (estimate, not live)",
				cookieLocked: "Cannot read while running: DSH exclusively locks the Cookie database. Checks run only after the old instance fully exits during a restart through this plugin.",
				cookieUsed: "Estimated usage",
				cookieLimit: "Default limit",
				cookieCount: "dsh-auth-* count",
				cookieChecked: "Last check",
				cookieNever: "Not checked yet",
				cookieRecheck: "Check again (during next restart)",
				cookieDetailToggle: "Show Cookie details",
				sweepDetailToggle: "Show scan details",
				cookiePending: "Scheduled for the next restart through this plugin; this does not restart the app now.",
				cookieBackup: "Back up Cookie database during restart",
				cookieWarn: "Warn when Cookies approach the limit (80%)",
				cookieWarnHint: "Warns at 80%. It only notifies; nothing is deleted automatically.",
				cookiePrune: "Prune old sign-in tokens during restart (keep newest 3)",
				cookiePruneHint: "Only removes surplus dsh-auth-* rows for 127.0.0.1; backs up first. Off by default.",
				cookiePruned: "Last prune removed {n} sign-in token(s)",
				cookiePruneFailed: "Last prune did not run (skipped when backup or check fails); the restart was unaffected.",
				cookieNotesTitle: "Notes",
				cookieRisk: "Only saves database copies, retaining the latest 3; deletes surplus dsh-auth-* rows only when you enable token pruning.",
				cookieBenefit: "Off by default. Backups do not reduce header size.",
				cookieWarning: "Last estimate reached at least 80% of the limit. See Settings → Maintenance for manual guidance.",
				cookieError: "The last downtime check did not complete; database access was not forced. Reason: ",
				cookieEstimate: "Estimate includes stored Cookie lengths for 127.0.0.1 plus 350 bytes for other headers. Encrypted storage can overestimate usage; this is not an exact request header.",
				cookieUnsupported: "This host does not support Cookie health checks yet.",
				entryHeaderRefreshTitle: "Conversation header refresh button",
				entryHeaderRefreshHint: "Refreshes plugin status only, never reloads the page. Off by default.",
				entryAccountTitle: "Account menu restart item",
				entryAccountHint: "Shows \"Restart app\" in the bottom-left account menu; skipped automatically if incompatible.",
				accountRestart: "Restart app",
				warnExpireSetting: "Force-confirm window",
				restartingPageHint: "Restarting… this page is about to disconnect.",
				warnAgainHint: " Click \"Restart anyway?\" once more to proceed.",
				waitAndRestart: "Wait & restart",
				cancelWaiting: "Cancel waiting",
				headerCancelWaitHint: "Click to cancel this restart wait",
				refreshShort: "Refresh",
				settingsRestartMoved: "Restart from the session title bar",
				forceNow: "Restart now anyway",
				waitingScheduled: "Scheduled: the restart will run automatically once the running work finishes.",
				waitingQueuedScheduled: "Scheduled: the restart will run automatically once queued messages are processed and idle.",
				waitingCancelled: "Waiting cancelled. Click restart whenever you're ready.",
				nothingToCancel: "There was no pending wait to cancel (the restart may already be running).",
				waitingLine: "Waiting: {elapsed}s since {at} (up to {max} min; starts automatically when idle)",
				waitingQueuedHint: "Queued messages are still waiting to be processed. If there is no progress for a while, check the affected conversations or cancel waiting to decide whether to force-restart.",
				waitTurnAndRestart: "After this turn",
				waitTurnTitle: "Restart as soon as the turns running now finish; queued messages and background jobs don't delay it",
				waitingTurnScheduled: "Scheduled: restart as soon as the current turns finish.",
				waitingTurnLine: "Restart after this turn: {elapsed}s since {at} (up to {max} min; queued messages and background jobs don't delay it)",
				waitingForNames: "Waiting for: {names}",
				interruptedLead: "Interrupted by this restart: {parts}.",
				interruptedTurns: "{n} agents generating or running tools",
				interruptedJobs: "{n} background jobs running",
				interruptedQueued: "{n} sessions with queued messages",
				interruptedNote: "This work does not resume automatically. Go back to the conversation to start it again if you still need it.",
				interruptedDismiss: "Got it",
				expectedRestart: "The last restart handoff took about {sec}s; use it as a rough guide.",
				"reason_args-uncertain": "Could not read the running instance's launch arguments, so nothing was done. Reopen the app manually.",
				"reason_bad-handoff": "The restart handoff was incomplete, so it aborted. Retry once; if it persists, reopen manually.",
				"reason_helper-died": "The helper process exited mid-way, so the restart did not finish. Try again.",
				"reason_helper-exited": "The helper exited without confirming the new instance. Check whether the window came back.",
				"reason_helper-spawn-failed": "Could not start the helper process, so nothing was done. Reopen manually.",
				"reason_host-kill-failed": "The old instance could not be closed, so the restart aborted. Retry or reopen manually.",
				"reason_identity-changed": "The target process identity changed mid-operation; aborted for safety. Try again.",
				"reason_identity-unproven": "Could not prove the target is this instance, so nothing was done. Try again.",
				"reason_port-foreign": "The port is held by another instance with unclear ownership; aborted. Check for other instances.",
				"reason_port-held": "The old port was never released, so the restart aborted. Try again.",
				"reason_ready-port-missing": "The new instance started but no listening port was found. Check the window manually.",
				"reason_ready-unverifiable": "Could not verify the new instance became ready. Check the window manually.",
				"reason_record-missing": "The operation record is missing, so progress is unknown. Check the window; reopen if needed.",
				"reason_relaunch-failed": "The new instance failed to launch. Reopen the app manually.",
				"reason_state-write-failed": "Could not persist the operation state, so nothing was done. Try again.",
				"reason_stop-failed": "The old instance did not close cleanly, so the restart aborted. Retry or reopen manually.",
				"reason_timeout": "It took too long and the outcome is uncertain. Check the window; retry if needed.",
				waitingSuffix: "; scheduled to restart automatically once they finish.",
				waitingQueuedSuffix: "; scheduled to restart automatically once queued messages finish.",
				toastRestartDoneSec: "Restarted · window restored in {sec}s",
				toastRestartDone: "Restarted — the app is back.",
				toastRestartStarting: "Restarting now…",
				toastViewDetails: "View details",
				toastDoneTitle: "Restarted",
				toastDoneMeta: "Window restored in {sec}s",
				toastStartingMeta: "Saving sessions and relaunching",
				toastDoneMetaPlain: "The app is back",
				shortcutOpenLabel: "Open restart panel",
				shortcutNoPanel: "Can't open the restart panel here — use the sidebar or settings",
				guardTurns: "{n} agents generating or running tools",
				guardJobs: "{n} background jobs running",
				guardTasksLine: "Work in progress ({parts})",
				guardQueuedOnlyLine: "{q} session(s) with queued messages",
				guardMixedLine: "Work in progress ({running}), plus {q} session(s) with queued messages",
				guardInstalling: "A plugin install/update is running",
				guardSessionName: "session “{name}”",
				guardJobName: "job “{name}”",
				guardNamesInline: ", involving: {names}",
				guardOpenSessions: "Open session:",
				openSessionHint: "Open session “{name}”",
				guardAsk: ". Restarting now would interrupt them (files being written may stop halfway).",
				listSep: ", ",
				lineSep: "; ",
				riskTitle: "Restart the desktop app?",
				riskAck: "I understand this interrupts the work listed above (files being written may be left half-done)",
				riskCancel: "Cancel",
				riskClose: "Close",
				riskConfirm: "Restart anyway",
				ariaIdle: "Restart",
				ariaRestarting: "Restarting",
				ariaScheduled: "Scheduled",
				ariaWarnArmed: "Restart anyway",
				ariaWarnWait: "Hold on",
				ariaConfirm: "Confirm restart",
				ariaError: "Retry",
				ariaUnknown: "Unknown result",
				ariaCountdown: "Countdown",
				ariaPaused: "Paused",
				ariaWaiting: "Waiting",
				statusReady: "Ready",
				statusBusy: "Work running",
				statusQueued: "Queued messages",
				statusWaiting: "Waiting",
				statusError: "Failed",
				statusDesktopOnly: "Desktop only",
				statusUnavailable: "Could not read desktop app status. Try again.",
				statusUnknown: "Unknown",
				retryStatus: "Retry status",
				refreshStatus: "Refresh status",
				restartReceipt: "Host recovered at {time} (handoff {sec}s)",
				restartConclusionWithReceipt: "Restarted · window recovered in {sec}s · host ready at {time}",
				restartConclusionHostFallback: "Restarted · host ready in ~{sec}s at {time}",
				restartConclusionPlain: "Restarted; host and restart client are connected. Check other plugins and tasks in the UI.",
				opScheduled: "Scheduled; waiting for the helper to verify…",
				opVerify: "Verifying the target process…",
				opStop: "Closing the previous instance…",
				opPortWait: "Waiting for the port to be released…",
				opLaunch: "Starting the new instance…",
				opReady: "Waiting for the interface to come up…",
				opOk: "Host and restart client reconnected. Check the UI for other plugins and tasks.",
				opOkHostOnly: "Host reconnected; the UI receipt has not arrived yet — check the app window.",
				hostOnlySuffix: "; the UI receipt has not arrived yet — check the app window",
				opFailed: "The restart did not succeed: {reason}",
				opUnknown: "The restart result is unknown: {reason}. Check whether the window is back, then retry if needed.",
				opReason: "see diagnostics",
				setTitle: "Restart Desktop App",
				stageLine: "Restart stages total: {total}s ({parts})",
				stageVerify: "verify",
				stageStop: "stop",
				stagePortWait: "port wait",
				stageLaunch: "launch",
				stageReadyWait: "ready wait",
				stageReady: "wrap-up",
				diagCopy: "Copy diagnostics",
				diagBusy: "Reading…",
				diagCopied: "Copied — paste it into your report",
				diagManualCopy: "Could not copy automatically; select the text below",
				diagFailed: "Could not read diagnostics; try again later",
				hostAuthUnavailable: "This host lacks the platform auth service, so restart is disabled",
				hostDisabledByConfig: "The plugin config sets enabled to false, so restart is disabled",
				setDesc: "Manage restart entries, manual and scheduled rules, history, and maintenance tools. Most switches apply immediately; the master switch and /restart-desktop live in the plugin config.",
				localSaveFailed: "Could not save; the previous setting was kept: ",
				noticeRead: "Mark as read",
				noticeClearRead: "Clear read diagnostics",
				noticeUnreadLead: "{n} restart record(s) are still unconfirmed; marking one read moves it into the history below.",
				noticeHistoryCount: "Read diagnostics ({n})",
				noticeHistoryLatest: "history · {text}",
				noticeHistoryLatestAt: "history · {stamp} {text}",
				manualCheckPending: "The restart record has no readable start time, so this state may be stale. Check whether the window recovered; reopen the app if needed.",
				clearOpLabel: "Verified — clear restart state",
				clearOpFailed: "Could not clear the state. Retry, or reopen the app.",
				"reason_reclaimed": "Reclaimed by evidence: no helper process is still running",
				noticeDetails: "Show redacted details",
				noticeDelivery: "System notification visibility is unconfirmed; this reminder remains until marked read.",
				noticeDeliveryUnavailable: "System notifications are not supported on this platform; this reminder stays in the panel until you mark it read.",
				noticeError: "Could not read diagnostics or save read status. Please retry.",
				requestDeadline: "Auto-cancel by {at} (30-minute total deadline)",
				requestCountdown: "Countdown: restart in {sec}s",
				requestPaused: "Countdown paused. Waiting for your choice.",
				labelCountdown: "{sec}s",
				labelPaused: "Paused",
				labelWaiting: "Waiting to restart",
				labelLocked: "Locked",
				continueWaiting: "Continue waiting",
				cancelRequest: "Cancel request",
				confirmNow: "Confirm restart now",
				confirmNowHint: "Restart now skips waiting and countdown and may interrupt work. Install and identity guards still apply.",
				hostTooOld: "The running host is still the old process; restart the app to use these settings.",
				countdownSetting: "Idle countdown",
				entryPanelTitle: "Restart panel (sidebar top)",
				entryPanelHint: "Top sidebar entry; turning it off hides only the entry — the panel remains accessible.",
				openPanelLink: "Open restart panel",
				openPanelNoteOff: "(sidebar entry is off)",
				openPanelFallbackEnabled: "Sidebar entry turned on — open it from the top of the sidebar",
				openPanelFallbackSidebar: "This build cannot jump from Settings; use the entry at the top of the sidebar",
				entryFooterTitle: "Sidebar footer entry",
				entryFooterHint: "Shows at the bottom of the sidebar (above Settings); click twice to restart.",
				entryHeaderTitle: "Conversation header restart button",
				entryHeaderHint: "Shows on the right side of the conversation header for quick access.",
				entryRowTitle: "Status row in Settings → General",
				entryRowHint: "Shows status with a refresh action; never restarts the app. Off by default.",
				headerCancelled: "Cancelled",
				headerNoWait: "no pending wait",
				headerResult: "Result",
				sweepLabel: "Leftover snapshot scan preview",
				sweepHint: "Scans leftover temp folders after abnormal exits; preview only by default.",
				sweepAutoLabel: "Scan leftover snapshots on start (preview only)",
				sweepAutoShort: "Scan on start",
				sweepCancel: "Cancel scan",
				sweepRunLabel: "Scan preview now",
				sweepRunning: "Scanning…",
				sweepRunningLine: "Scanning leftover snapshots…",
				sweepAria: "Scan leftover snapshot preview now",
				sweepReading: "Reading current settings…",
				sweepOn: "On: scan and preview candidates on every start; nothing is deleted.",
				sweepOff: "Off: no automatic scan on start.",
				sweepLastPrefix: "Last scan",
				sweepPreviewPrefix: "Last preview",
				sweepCleanLastPrefix: "Last cleanup",
				sweepJustNow: "Scanned just now",
				sweepPreviewJustNow: "Previewed just now",
				sweepJustNowDone: "Scan completed.",
				sweepPreviewFoundNone: ": scanned {scanned} item(s); no eligible candidates found.",
				sweepPreviewFound: ": scanned {scanned} item(s); found {count} folder(s) (est. {mb} MB to free).",
				sweepPreviewReadOnlyNote: "Preview only; nothing will be deleted automatically.",
				sweepPreviewArmedNote: "Preview only, nothing removed yet; confirm via Clean up to delete.",
				sweepPreview: ": scanned {scanned} items; {count} candidates (estimated {mb} MB)",
				sweepCandidatesTitle: "Candidates (first 5 shown)",
				sweepCandidateMore: "{n} more not listed",
				sweepAllowDelete: "Allow deleting candidates",
				sweepAllowDeleteHint: "Off by default. Turning this on reveals Clean up; deletion is permanent and only touches verified folders.",
				sweepCleanLabel: "Clean up",
				sweepCleanConfirmShort: "Confirm delete?",
				sweepCleanConfirm: "Found {count} eligible folder(s) (est. {mb} MB); click again within 6 seconds to delete. This cannot be undone.",
				sweepArming: "Refreshing preview list…",
				sweepCleanRefused: "Deleting is still off. Turn on the switch above first.",
				sweepCleanDeleteDisabled: "Deleting turned off: scan preview only; deletion is not allowed.",
				sweepDeleteUnconfirmed: "Delete permission state is unconfirmed ({error}); retry reading status before cleaning.",
				sweepSaveUncertainReconciled: "Save outcome was unconfirmed ({error}); reconciled with host status.",
				sweepDeleteStillOn: "Host still reports delete enabled; deleting remains allowed.",
				sweepBadResponse: "unexpected host response",
				sweepUnconfirmedShort: "State unconfirmed",
				sweepSaveErrorShort: "Save failed",
				sweepCleanDone: "Deleted {n} folder(s), about {mb} MB freed",
				sweepCleanPartialKept: " ({kept} kept because it changed, failed, or was cancelled)",
				sweepCleanZero: "No folders removed (no matching eligible candidates).",
				sweepCanDeleteHint: "The list above is a preview only; press Clean up to delete them for real.",
				sweepSummary: "{n} candidates · {mb} MB",
				sweepSummaryCleaned: "Cleaned {n} · 0 remaining",
				sweepSummaryNone: "Not scanned yet",
				sweepRunning: "Scanning…",
				sweepReadErrorShort: "Status unreadable",
				sweepLastFailed: "Last scan failed",
				sweepSkippedNotPreviewed: "Not removed: click \"Scan now\" to preview candidates first.",
				sweepSkippedExpired: "Not removed: preview batch expired or superseded; scan again before deleting.",
				sweepSkippedCancelled: "Not removed: clean up was cancelled; remaining folders were kept.",
				sweepSkippedChanged: "Not removed: some candidates changed after preview; scan again first.",
				sweepSkippedOwner: "Not removed: candidate ownership could not be verified.",
				sweepSkippedActive: "Not removed: the host still has active sessions.",
				sweepRecovery: "Operation failed: {error}",
				sweepRetryRead: "Retry read",
				sweepRetryWrite: "Retry last operation",
				sweepErrorShort: "Could not read the temp directory ({code}); this scan did not complete.",
				sweepPartialShort: "Scan incomplete (cancelled or over budget); the figures below cover only what was scanned.",
				sweepPrefiltered: " {n} items were prefiltered.",
				sweepPartialSummary: "Scanned {scanned}; found {count} candidates (estimated {mb} MB); preview only, nothing deleted.",
				sweepUnknown: "unknown error",
				sweepDetailA: "DSH change snapshots are stored under system Temp and may remain after abnormal exits.",
				sweepDetailB: "By default it only scans and previews; deletion happens only after you enable the switch above, and freed size is not reclaimed space.",
				hideContactLabel: "Hide \"Feedback\" in the account menu",
				hideContactOn: "Hidden: the account menu keeps only Settings and sign-in/out, so it can't be misclicked.",
				hideContactOff: "Shown: the item reappears below Settings as usual.",
				hideInspectorLabel: "Hide the NodeJS inspector button in the bottom-right corner",
				hideInspectorOn: "Hidden: the NodeJS inspector launcher no longer shows in the bottom-right corner; {shortcut} still opens the developer tools.",
				hideInspectorOff: "Shown: the NodeJS inspector launcher is back in the bottom-right corner.",
			},
		};
		Object.freeze(DICT.zh);
		Object.freeze(DICT.en);
		Object.freeze(DICT);

		/**
		 * 字典当前的翻译函数。apply() 里会先注册进 ctx.locale 并 bind，
		 * 这里是**取不到 locale 服务时**的兜底：按浏览器语言挑 zh/en，
		 * 缺键原样返回键名（肉眼可认，好过一片空白）。
		 * @param {string} key - DICT 的键。
		 * @param {Record<string, string | number>} [vars] - 插值变量。
		 * @returns {string} 译文。
		 */
		function fallbackT(key, vars) {
			let lang = "zh";
			try {
				lang = String(navigator.language || "zh").toLowerCase().startsWith("zh") ? "zh" : "en";
			} catch {
				/* 拿不到 navigator 就按 zh */
			}
			const table = DICT[lang] ?? DICT.zh;
			let text = typeof table[key] === "string" ? table[key] : String(key);
			if (vars !== undefined && vars !== null) {
				for (const [name, value] of Object.entries(vars)) {
					text = text.split("{" + name + "}").join(String(value));
				}
			}
			return text;
		}
		let activeT = fallbackT;
		const t = (key, vars) => activeT(key, vars);
		function bind(locale) {
			try {
				if (locale !== undefined && locale !== null
					&& typeof locale.register === "function" && typeof locale.bind === "function") {
					locale.register(LOCALE_NS, DICT);
					const bound = locale.bind(LOCALE_NS);
					if (typeof bound === "function") activeT = bound;
				}
			} catch {
				/* 注册失败：保留兜底 t()，中文/英文仍按浏览器语言显示 */
			}
			return t;
		}
		return { NS: LOCALE_NS, DICT, bind, t };
		})();
		const t = I18n.t;
		// ── §4 纯文案 / 判定 helper（按域分组：4.1–4.5） ─────────────────────
		// ── §4.0 跨平台客户端识别与快捷键文案统一入口 ────────────────────────
		/** 识别当前操作端系统（键盘所在端），用于快捷键提示等本地 UI 差异。 */
		function clientPlatform() {
			const hint = typeof navigator !== "undefined" && navigator !== null
				? String(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || "")
				: "";
			if (/mac|darwin/i.test(hint)) return "darwin";
			if (/win/i.test(hint)) return "win32";
			return "other";
		}

		function isMacClient() {
			return clientPlatform() === "darwin";
		}

		function formatShortcut(macText, winText) {
			return isMacClient() ? macText : winText;
		}

		// ── §4.1 守卫解析与宿主消息 ─────────────────────────────────────────
		/**
		 * 把宿主给的中文错误消息换成当前语言的译文（有键可译时）。
		 * 宿主半没有 locale 服务，错误消息只写中文；英文界面下直接显示它
		 * 会很突兀。做法：错误响应里带 `code`（blocked / guard / …）时用
		 * 客户端字典重说一遍；纯文本（无 code）就原样显示 —— 宁可中文原文，
		 * 也不编一句宿主没说过的话。
		 * @param {string} hostText - 宿主返回的 message。
		 * @param {string} fallbackKey - 拿不到可译信息时用的字典键。
		 * @returns {string} 给界面显示的文本。
		 */
		function hostMessage(hostText, fallbackKey) {
			const text = String(hostText ?? "");
			if (text === "") return t(fallbackKey);
			return text;
		}

		/**
		 * 由结构化计数组一句守卫提示（2026-10-20 E 项）。
		 *
		 * 宿主的 `reasons` 是拼好的中文整句（斜杠命令直接用）；英文界面下原样
		 * 显示会夹一段中文。宿主同时给出 `guard.tasks` / `guard.installs` 的
		 * **计数** —— 有计数时按界面语言自己组句，没有时退回宿主原句（宁可
		 * 中文原文，也不编一句宿主没说过的话）。
		 * @param {object | null} body - 宿主的响应体。
		 * @returns {string} 一句话；没有守卫时为空串。
		 */
		function guardHintOf(body) {
			const guard = body !== null && typeof body === "object" && body.guard !== null && typeof body.guard === "object"
				? body.guard
				: {};
			const tasks = guard.tasks !== null && typeof guard.tasks === "object" ? guard.tasks : null;
			const installs = guard.installs !== null && typeof guard.installs === "object" ? guard.installs : null;
			const lines = [];
			if (tasks?.known === false) lines.push(t("guardUnknown"));
			if (tasks !== null && tasks.active === true) {
				const turns = Number(tasks.turns) > 0 ? Number(tasks.turns) : 0;
				const queued = Number(tasks.queued) > 0 ? Number(tasks.queued) : 0;
				const jobs = Number(tasks.jobs) > 0 ? Number(tasks.jobs) : 0;
				const runningParts = [];
				if (turns > 0) {
					const tText = t("guardTurns", { n: turns });
					runningParts.push(turns === 1 ? tText.replace(/\bagents\b/u, "agent") : tText);
				}
				if (jobs > 0) {
					const jText = t("guardJobs", { n: jobs });
					runningParts.push(jobs === 1 ? jText.replace(/\bjobs\b/u, "job") : jText);
				}
				// 2026-12-18：守卫明细 —— 在跑的是哪些会话 / 后台任务（宿主可选项，没有就不列）。
				// /status 里是 guard.details；/restart 的 409 里是 guard.tasks.runningNames / jobNames，两处都认。
				const detailSource = guard.details !== null && typeof guard.details === "object" ? guard.details : {};
				const detailTurns = Array.isArray(detailSource.turns) ? detailSource.turns : (Array.isArray(tasks.runningNames) ? tasks.runningNames : []);
				const detailJobs = Array.isArray(detailSource.jobs) ? detailSource.jobs : (Array.isArray(tasks.jobNames) ? tasks.jobNames : []);
				const detailNames = [];
				for (const name of detailTurns) {
					if (typeof name === "string" && name.trim() !== "") detailNames.push(t("guardSessionName", { name: shortGuardName(name) }));
				}
				for (const name of detailJobs) {
					if (typeof name === "string" && name.trim() !== "") detailNames.push(t("guardJobName", { name: shortGuardName(name) }));
				}
				const runningText = runningParts.join(t("listSep"))
					+ (detailNames.length > 0 ? t("guardNamesInline", { names: detailNames.join(t("listSep")) }) : "");
				if (runningParts.length > 0 && queued > 0) {
					const mText = t("guardMixedLine", { running: runningText, q: queued });
					lines.push(queued === 1 ? mText.replace(/session\(s\)/u, "session") : mText);
				} else if (runningParts.length > 0) {
					lines.push(t("guardTasksLine", { parts: runningText }));
				} else if (queued > 0) {
					const qText = t("guardQueuedOnlyLine", { q: queued });
					lines.push(queued === 1 ? qText.replace(/session\(s\)/u, "session") : qText);
				} else if (Array.isArray(guard.reasons) && guard.reasons.length > 0) {
					lines.push(guard.reasons.join("；"));
				} else {
					lines.push(t("taskBusy"));
				}
			}
			if (installs !== null && installs.running === true) lines.push(t("guardInstalling"));
			if (lines.length > 0) return lines.join(t("lineSep"));
			return Array.isArray(guard.reasons) ? guard.reasons.join("；") : "";
		}

		/**
		 * 会话名 / 任务名太长时只留前 20 个字，免得一条提示把面板撑成三行。
		 * @param {string} name - 原始名字。
		 * @returns {string} 收口后的名字。
		 */
		function shortGuardName(name) {
			const text = String(name).trim();
			return text.length > 20 ? text.slice(0, 20) + "…" : text;
		}

		/**
		 * 从 /status 的 guard.details 里取「正在跑的会话」（id + 标题），给点击跳转用（2026-12-18 晚）。
		 * 宿主不发、形状不对、标题为空都跳过；最多 5 个，与宿主的上限一致。
		 * @param {unknown} body - /status 响应体。
		 * @returns {{id: string, title: string}[]} 会话清单。
		 */
		function guardSessionsOf(body) {
			const raw = body?.guard?.details?.sessions;
			if (!Array.isArray(raw)) return [];
			const out = [];
			for (const item of raw) {
				if (out.length >= 5) break;
				if (item === null || typeof item !== "object" || typeof item.id !== "string" || item.id === "") continue;
				if (typeof item.title !== "string" || item.title.trim() === "") continue;
				out.push({ id: item.id, title: item.title.trim() });
			}
			return out;
		}

		/**
		 * 从 /status 的 guard.details 里取「正在跑的后台任务名」（只能显示，不能点击）。
		 * @param {unknown} body - /status 响应体。
		 * @returns {string[]} 任务名清单。
		 */
		function guardJobsOf(body) {
			const raw = body?.guard?.details?.jobs;
			if (!Array.isArray(raw)) return [];
			const out = [];
			for (const item of raw) {
				if (out.length >= 5) break;
				if (typeof item !== "string" || item.trim() === "") continue;
				out.push(item.trim());
			}
			return out;
		}

		function taskClassificationOf(action) {
			if (action === null || typeof action !== "object" || action.tasksKnown !== true) return "unknown";
			const hasCounts = action.tasksTurns !== null || action.tasksQueued !== null || action.tasksJobs !== null;
			const running = Number(action.tasksTurns) > 0 || Number(action.tasksJobs) > 0;
			const queued = Number(action.tasksQueued) > 0;
			if (action.tasksActive !== true && !running && !queued) return "idle";
			if (hasCounts && !running && queued) return "queued";
			return "running";
		}

		/**
		 * warn 态的确认行文案（2026-10-29）：「再点一次确认强制重启（N 秒内有效）」。
		 * N = ceil((warnAt + warnExpireMs - nowMs()) / 1000) —— nowMs 与测试假时钟
		 * （window.__dshdrNow）兼容，可快进；warnAt/warnExpireMs 由共享 store 的
		 * snapshot 暴露。渲染层每秒重算（显示时钟驱动），秒数随时间递减。
		 * @param {object} action - 动作状态。
		 * @returns {string} 文案；非 warn 态为空串。
		 */
		// ── §4.2 状态与交互文案 ─────────────────────────────────────────────
		function warnConfirmLineOf(action) {
			if (action.phase !== "warn" || !(action.warnAt > 0)) return "";
			const window_ = Number(action.warnExpireMs) > 0 ? Number(action.warnExpireMs) : 15000;
			const left = Math.ceil((action.warnAt + window_ - nowMs()) / 1000);
			// 守卫说明（armWarnState 存进 message 的那句）+ 确认行一起渲染：
			// warn 态下 guardWarn 段落已禁用（同一件事只出现一次），这里是
			// 守卫句的唯一出口 —— 直达 warn 时 message=guardHint+forceTwoClickSuffix，
			// 409 路径 message=宿主 result.text，两者都含守卫信息。
			const guard = action.message !== "" ? action.message + " " : "";
			return guard + t("warnConfirmLine", { sec: String(Math.max(0, left)) });
		}

		/**
		 * 倒计时剩余整秒（向上取整，至少 0）：与 {@link waitingLine} 同一取数规则 ——
		 * countdownUntil 优先，读不出再退 countdownRemainingMs。
		 * 2026-10-26 缺陷 2：入口的按钮文字 / aria-label 都用它拼「Ns」。
		 * @param {object} action - 动作状态。
		 * @returns {number} 剩余秒数；不在倒计时态时为 NaN。
		 */
		function requestCountdownSeconds(action) {
			if (action.request?.state !== "countdown") return Number.NaN;
			const until = Date.parse(action.request.countdownUntil);
			const remaining = Number.isFinite(until) ? until - nowMs() : Number(action.request.countdownRemainingMs);
			return Number.isFinite(remaining) ? Math.ceil(Math.max(0, remaining) / 1000) : Number.NaN;
		}

		/**
		 * 按钮上的字。
		 * 2026-10-26 缺陷 2：countdown / paused / waiting 三态必须出现在按钮
		 * 文字里 —— 标题栏与侧栏不渲染主面板的等待行，用户点击的那个入口
		 * 自己就得能看出「正在倒计时（还剩几秒）/ 已暂停 / 等待中」。
		 * @param {{ phase: string, armed: boolean, request?: object, waiting?: boolean }} action - 动作状态。
		 * @returns {string} 文案。
		 */
		/**
		 * 侧栏底部入口的文字：空闲态用完整名「重启应用」。
		 *
		 * 2026-12-02 用户反馈：这里只显示「重启」两个字，和侧栏其它入口不一致。
		 * 状态词仍交给 labelOf，避免把「等待中」「确认重启？」换成四字长词。
		 * @param {object} action - 动作状态。
		 * @returns {string} 按钮文字。
		 */
			/**
			 * 侧栏底部入口的文字。
			 *
			 * 2026-12-02 真机：这里会变成「确认重启？」「等待中」等状态词，看着像另一个入口。
			 * 侧栏底部是导航式入口，名字固定；状态用颜色（data-phase）与悬停提示表达。
			 *
			 * 2026-12-20 用户反馈：二次确认时只变颜色不够，看不出还要再点一下 ——
			 * 确认相关的瞬时态把文字也切过去（稍等… → 仍要重启？ / 确认重启？ / 重启中…）；
			 * 空闲、等待/倒计时/暂停与终态仍固定显示入口名「重启应用」。
			 *
			 * 2026-12-21 用户澄清：这个设计一开始就是要对默认主题生效的（不是主题特例），
			 * 所以这里**不判断主题**，默认主题与 Claude 主题同样切文字。
			 * @param {object} action - 动作状态。
			 * @returns {string} 按钮文字。
			 */
			/** 2026-12-22：当前是否处于可取消态（等待 / 倒计时 / 已暂停）。标题栏与侧栏底部入口共用。 */
			function isCancellable(action) {
				return action !== null && action !== undefined && action.request !== null && action.request !== undefined
					&& ["waiting", "countdown", "paused"].includes(action.request.state);
			}

			function footerLabelOf(action) {
				if (action !== undefined && action !== null) {
					if (action.phase === "warn") return action.armed ? t("stillRestart") : t("wait");
					if (action.phase === "confirm") return t("confirmRestart");
					if (action.phase === "restarting") return t("restarting");
				}
				return t("navLabel");
			}

		function labelOf(action) {
			// 2026-10-28 等待态主按钮锁定：主按钮文字必须是禁用语义（已锁定），
			// 不能再显示状态词 —— 「等待中」看起来像个可点的状态标签，用户点了
			// 却毫无反应（缺陷反馈原文）。状态词仍由 headerStateOf（标题栏可见
			// 状态文字）与 statusOf（面板右上角）承担，二者不受影响。
			if (action.request?.state === "countdown") return t("labelLocked");
			if (action.request?.state === "paused") return t("labelLocked");
			if (action.waiting === true) return t("labelLocked");
			if (action.request?.state === "executing") return t("restarting");
			// 2026-11-03 issue #6：**进行中的交互**优先于上一次的结论。
			//
			// 原顺序把 `op.result` 整体排在 phase 前面，于是上次成功留下的 ok 会
			// 短路后面所有相位：点击进入「确认重启？」/「仍要重启？」时文字仍显示
			// 「重启」，但颜色已变红 —— 真机表现就是「变红了但文字对不上」。
			//
			// 只让 transient 相位（warn/confirm/restarting/error）优先；`done` 这类
			// 相位保留在终态结论之后，否则「重启已排程」会盖掉真正的失败/未知结论
			//（旧用例 terminal UI must not retain a scheduled conclusion 守的就是这个）。
			if (action.phase === "warn") return action.armed ? t("stillRestart") : t("wait");
			if (action.phase === "confirm") return t("confirmRestart");
			if (action.phase === "restarting") return t("restarting");
			if (action.phase === "error") return t("retry");
			// 上一次操作的终态是权威结论。
			if (action.op?.result === "unknown") return t("ariaUnknown");
			if (action.op?.result === "failed") return t("retry");
			if (action.op?.result === "ok") return t("restart");
			if (action.phase === "done") return t("scheduled");
			return t("restart");
		}

		/**
		 * 标题栏的可见状态短词（2026-10-27 缺陷 1）。
		 *
		 * 与 {@link labelOf} 的分工：labelOf 喂按钮内部那个 .dshdr-label（在窄
		 * 容器下不可见、且 idle 时是「重启」这种常态词）；本函数喂**独立于容器
		 * 查询**的 .dshdr-header-state —— idle 一律 null（不渲染节点、不占
		 * 宽度），非 idle 给出肉眼可辨的短词：
		 *   confirm →「确认重启？」；countdown →「5s」；waiting →「等待中」；
		 *   paused →「已暂停」；executing →「重启中…」；warn/done/error →
		 *   复用既有按钮词（仍要可见）。倒计时秒数与 labelOf 同一取数规则。
		 * @param {object} action - 动作状态。
		 * @returns {string | null} 状态短词；idle 时为 null。
		 */
		function headerStateOf(action) {
			// A direct action result (including cancelled:false) is immediate feedback.
			// Warning messages contain long guard details, so their short action wins.
			if (action.message !== "" && action.phase !== "warn") return action.message;
			if (action.request?.state === "countdown") {
				const sec = requestCountdownSeconds(action);
				return Number.isFinite(sec) ? t("labelCountdown", {sec:String(sec)}) : t("labelWaiting");
			}
			if (action.request?.state === "paused") return t("labelPaused");
			if (action.request?.state === "executing") return t("restarting");
			if (action.waiting === true) return t("labelWaiting");
			if (action.phase === "warn") return action.armed ? t("stillRestart") : t("wait");
			// 刚发生的操作结果优先（如「当前没有等待中的请求」「已取消等待」）：
			// 这是用户在标题栏点完取消后唯一的即时反馈；超长由 CSS 的
			// max-width+ellipsis 收口，完整句子仍在主面板。等待/倒计时一旦由
			// 轮询确认（restartRequest 到位），applyStatus 会清掉 message，
			// 不会长期盖住「等待中 / 5s」这类常态词。
			if (action.phase === "confirm") return t("confirmRestart");
			if (action.phase === "done") return t("scheduled");
			if (action.phase === "restarting") return t("restarting");
			if (action.phase === "error") return t("retry");
			return null;
		}

		/**
		 * 给读屏软件的一句话：**只描述动作与状态，绝不放详细提示**。
		 *
		 * 2026-10-20（用户上报并实证）：第三方皮肤 dsh-claude-style 接管侧栏底部
		 * 时，把它读到的 `aria-label` 当**可见行标题**画出来 —— 源码是
		 * `B.getAttribute("aria-label") || (B.textContent||"").trim()`。我们曾把
		 * 「有任务在跑（2 项正在生成或运行工具）；点两次仍可重启」整句塞进
		 * aria-label（为了读屏把状态说全），于是那句话被画成了按钮文字。
		 *
		 * 现在：这里只有短状态词；详细提示交给 aria-describedby（见
		 * {@link ariaDescriptionOf}），读屏照样念得到，但不会变成可见文字。
		 * @param {{ phase: string, armed: boolean, desktop: boolean | null }} action - 动作状态。
		 * @returns {string} 无障碍标签（短）。
		 */
		// ── §4.3 无障碍与阶段播报 ───────────────────────────────────────────
		function ariaLabelOf(action) {
			if (action.desktop === false) return t("ariaIdle");
			// 2026-10-26 缺陷 2：倒计时的剩余秒数进 aria-label（短词「倒计时 5s」，
			// 与按钮文字同形）；动态详情仍走 aria-describedby。
			if (action.request?.state === "countdown") {
				const sec = requestCountdownSeconds(action);
				return Number.isFinite(sec)
					? t("ariaCountdown") + " " + t("labelCountdown", { sec: String(sec) })
					: t("ariaCountdown");
			}
			if (action.request?.state === "paused") return t("ariaPaused");
			if (action.waiting === true) return t("ariaWaiting");
			if (action.op?.result === "unknown") return t("ariaUnknown");
			if (action.op?.result === "failed") return t("ariaError");
			if (action.op?.result === "ok") return t("ariaIdle");
			if (action.phase === "restarting") return t("ariaRestarting");
			if (action.phase === "done") return t("ariaScheduled");
			if (action.phase === "warn") return action.armed ? t("ariaWarnArmed") : t("ariaWarnWait");
			if (action.phase === "confirm") return t("ariaConfirm");
			if (action.phase === "error") return t("ariaError");
			return t("ariaIdle");
		}

		/**
		 * 详细状态提示：**只给 aria-describedby 用**（读屏在标签后补念），
		 * 不进 aria-label —— 理由见 {@link ariaLabelOf}。
		 * @param {object} action - 动作状态。
		 * @returns {string} 详细提示；没有守卫时为空串。
		 */
		function ariaDescriptionOf(action) {
			if (action.statusError !== "") return action.statusError;
			// 2026-10-26 缺陷 2：countdown / paused 时守卫多半安静（guardHint 为空），
			// 此前直接返回空串 —— 读屏在倒计时期间没有任何提示。现在复用
			// waitingLine(action)：它自带倒计时秒数、最晚取消时刻与暂停说明。
			if (action.request?.state === "countdown" || action.request?.state === "paused") {
				const line = waitingLine(action);
				if (line !== "") return line;
			}
			if (action.guardHint === "") return "";
			if (action.blocked === true) return action.guardHint + t("blockedSuffix");
			if (action.waiting === true) return action.guardHint + t("waitingSuffix");
			return action.guardHint + t("clickTwiceSuffix");
		}

		/**
		 * 给 `aria-describedby` 用的稳定 id：每个挂载实例一个，卸载即弃。
		 * 不用 `useId` —— 本包要兼容 React 16.8+（useRef 就够了）。
		 * @returns {string} 形如 `dshdr-hint-3`。
		 */
		let hintSeq = 0;
		function useHintId() {
			const ref = React.useRef(null);
			if (ref.current === null) {
				hintSeq += 1;
				ref.current = "dshdr-hint-" + String(hintSeq);
			}
			return ref.current;
		}

		/**
		 * 面板右上角的状态词：与标题同一行，所以只放一个短词。
		 * @param {object} action - 动作状态。
		 * @returns {string} 状态词。
		 */
		/**
		 * 等待中那句「已等 N 秒」。
		 * 批 2：之前只显示「在等待当前的任务结束」，用户无法判断是卡住还是在正常等。
		 * @param {{ waiting: boolean, waitingSince?: string | null, waitingMaxMs?: number | null }} action - 动作状态。
		 * @returns {string} 文案；不处于等待时为空串。
		 */
		function requestDeadlineLine(action) {
			const at = Date.parse(action.request?.deadlineAt ?? "");
			return Number.isFinite(at) ? " · " + t("requestDeadline", {at:new Date(at).toTimeString().slice(0,5)}) : "";
		}

		function PhaseAnnouncement(action) {
			const stage = action.request?.state;
			const text = stage === "countdown" ? t("announceCountdown")
				: stage === "paused" ? t("labelPaused")
				: action.phase === "warn" ? t("stillRestart")
				: statusOf(action);
			return React.createElement("span", {className:"dshdr-sr-only", "data-phase-announcement":"1", "aria-live":"polite", "aria-atomic":"true"}, text);
		}

		// ── §4.4 时间、定时与操作动作 ───────────────────────────────────────
		function localDateTimeOf(iso, includeDate = true) {
			if (typeof iso !== "string" || iso === "") return "";
			const at = new Date(iso);
			if (Number.isNaN(at.getTime())) return "";
			const two = value => String(value).padStart(2, "0");
			const time = [at.getHours(), at.getMinutes(), at.getSeconds()].map(two).join(":");
			return includeDate ? String(at.getFullYear()).padStart(4,"0") + "-" + two(at.getMonth()+1) + "-" + two(at.getDate()) + " " + time : time;
		}

		function relativeDateTimeOf(iso) {
			const full = localDateTimeOf(iso);
			if (full === "") return "";
			const at = new Date(iso);
			const now = new Date(nowMs());
			const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
			const startOfAt = new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
			const dayDiff = Math.round((startOfToday - startOfAt) / 86400000);
			const clock = localDateTimeOf(iso, false);
			if (dayDiff === 0) return t("dateToday", { time: clock });
			if (dayDiff === 1) return t("dateYesterday", { time: clock });
			return full;
		}

		/**
		 * 下一次定时的人话时间：「今天 08:00」/「明天 08:00」/「12月3日 08:00」。
		 * @param {string} iso - 宿主给的下一次时刻。
		 * @returns {string} 文案；读不出来回空串。
		 */
		function nextWhenOf(iso) {
			if (typeof iso !== "string" || iso === "") return "";
			const at = new Date(iso);
			if (Number.isNaN(at.getTime())) return "";
			const two = (value) => String(value).padStart(2, "0");
			const clock = two(at.getHours()) + ":" + two(at.getMinutes());
			const today = new Date();
			const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
			const dayDiff = Math.round((new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime() - startOfToday) / 86400000);
			if (dayDiff === 0) return t("nextRunToday", { at: clock });
			if (dayDiff === 1) return t("nextRunTomorrow", { at: clock });
			if (at.getFullYear() !== today.getFullYear()) {
				return t("nextRunYearDay", { year: String(at.getFullYear()), month: String(at.getMonth() + 1), day: String(at.getDate()), at: clock });
			}
			return t("nextRunDay", { month: String(at.getMonth() + 1), day: String(at.getDate()), at: clock });
		}

		/** 星期索引列表（0=周日..6=周六）转为本地短文案。 */
		function formatPlanWeekdays(weekdays) {
			const names = String(t("schedPlanWeekdayNames")).split(",");
			const prefix = t("schedPlanWeekdayPrefix");
			const sep = t("schedPlanDayJoin");
			const list = Array.isArray(weekdays) ? weekdays : [];
			return list.map((d) => prefix + (names[d] ?? String(d))).join(sep);
		}

		function isEveryDayWeekdays(weekdays) {
			if (!Array.isArray(weekdays) || weekdays.length < 7) return false;
			const set = new Set();
			for (const d of weekdays) {
				if (Number.isInteger(d) && d >= 0 && d <= 6) set.add(d);
			}
			return set.size === 7;
		}

		/** 单条日历定时计划的人话规则摘要（含时刻）。 */
		function formatPlanRepeat(plan) {
			if (!plan || typeof plan !== "object") return "";
			const parts = String(plan.date ?? "").split("-");
			const month = parts.length === 3 ? String(Number(parts[1])) : "";
			const day = parts.length === 3 ? String(Number(parts[2])) : "";
			const time = String(plan.time ?? "");
			const days = formatPlanWeekdays(plan.weekdays);
			const n = String(plan.every ?? 1);
			if (plan.repeat === "once") return t("schedPlanSumOnce", { date: String(plan.date ?? ""), time });
			if (plan.repeat === "daily" || (plan.unit === "day" && Number(plan.every) === 1)) return t("schedPlanSumDaily", { time });
			if (plan.repeat === "weekly" || (plan.unit === "week" && Number(plan.every) === 1)) {
				return isEveryDayWeekdays(plan.weekdays) ? t("schedPlanSumDaily", { time }) : t("schedPlanSumWeekly", { days, time });
			}
			if (plan.repeat === "monthly" || (plan.unit === "month" && Number(plan.every) === 1)) return t("schedPlanSumMonthly", { day, time });
			if (plan.repeat === "yearly" || (plan.unit === "year" && Number(plan.every) === 1)) return t("schedPlanSumYearly", { month, day, time });
			if (plan.unit === "week") return t("schedPlanSumCustomWeek", { n, days, time });
			if (plan.unit === "month") return t("schedPlanSumCustomMonth", { n, day, time });
			if (plan.unit === "year") return t("schedPlanSumCustomYear", { n, month, day, time });
			return t("schedPlanSumCustomDay", { n, time });
		}

		/** 单条日历定时计划的人话周期摘要（不含时刻，配合右侧对齐时刻芯片展示）。 */
		function formatPlanCadence(plan) {
			if (!plan || typeof plan !== "object") return "";
			const parts = String(plan.date ?? "").split("-");
			const month = parts.length === 3 ? String(Number(parts[1])) : "";
			const day = parts.length === 3 ? String(Number(parts[2])) : "";
			const days = formatPlanWeekdays(plan.weekdays);
			const n = String(plan.every ?? 1);
			if (plan.repeat === "once") return t("schedPlanNoTimeOnce", { date: String(plan.date ?? "") });
			if (plan.repeat === "daily" || (plan.unit === "day" && Number(plan.every) === 1)) return t("schedPlanNoTimeDaily");
			if (plan.repeat === "weekly" || (plan.unit === "week" && Number(plan.every) === 1)) {
				return isEveryDayWeekdays(plan.weekdays) ? t("schedPlanNoTimeDaily") : t("schedPlanNoTimeWeekly", { days });
			}
			if (plan.repeat === "monthly" || (plan.unit === "month" && Number(plan.every) === 1)) return t("schedPlanNoTimeMonthly", { day });
			if (plan.repeat === "yearly" || (plan.unit === "year" && Number(plan.every) === 1)) return t("schedPlanNoTimeYearly", { month, day });
			if (plan.unit === "week") return t("schedPlanNoTimeCustomWeek", { n, days });
			if (plan.unit === "month") return t("schedPlanNoTimeCustomMonth", { n, day });
			if (plan.unit === "year") return t("schedPlanNoTimeCustomYear", { n, month, day });
			return t("schedPlanNoTimeCustomDay", { n });
		}

		/** 识别定时项是否重复及对应的人话周期标签（覆盖间隔、旧每日与日历计划）。 */
		function scheduleCadenceOf(item, schedule) {
			if (!item || typeof item !== "object") return { label: "", repeating: false };
			if (item.key === "hours" || item.source === "every") {
				const hrs = Number(schedule?.restartHours);
				return {
					label: Number.isFinite(hrs) && hrs > 0 ? t("schedHoursValue", { n: String(hrs) }) : t("schedRestartHours"),
					repeating: true,
				};
			}
			if (item.key === "restartAt" || item.key === "shutdownAt" || item.source === "daily") {
				return { label: t("schedPlanNoTimeDaily"), repeating: true };
			}
			if (item.source === "plan" && item.repeat) {
				if (item.repeat === "once") return { label: t("schedPlanRepeatOnce"), repeating: false };
				return { label: formatPlanCadence(item), repeating: true };
			}
			return { label: "", repeating: false };
		}

		/** 待执行横幅与后续定时列表共用的规则名称兜底。 */
		function pendingRuleName(item) {
			const label = typeof item?.label === "string" && item.label.trim() !== "" ? item.label.trim() : "";
			if (label !== "") return label;
			if (item?.key === "hours") return t("schedRestartHours");
			if (item?.key === "restartAt") return t("schedRestartAt");
			if (item?.key === "shutdownAt") return t("schedShutdownAt");
			if (item?.source === "plan" && item?.repeat) return formatPlanCadence(item);
			if (typeof item?.time === "string" && item.time !== "") return item.time;
			return scheduleKindOf(item?.kind);
		}

		/** 计划在提示条/汇总里的显示名称（无备注时带上时刻以便区分多条同类计划）。 */
		function planDisplayName(plan, fallbackKind) {
			if (plan && typeof plan.label === "string" && plan.label.trim() !== "") return plan.label.trim();
			const kindText = scheduleKindOf(plan?.kind ?? fallbackKind);
			return plan && typeof plan.time === "string" && plan.time !== "" ? kindText + " " + plan.time : kindText;
		}

		/**
		 * 剩余时长：不足一分钟按秒说，其余按分/小时。
		 * @param {number} ms - 剩余毫秒。
		 * @returns {string} 文案。
		 */
		function remainTextOf(ms) {
			const safe = Math.max(0, Number(ms) || 0);
			if (safe < 60000) return t("remainSec", { s: String(Math.ceil(safe / 1000)) });
			const minutes = Math.floor(safe / 60000);
			if (minutes < 60) return t("remainMin", { m: String(minutes) });
			return t("remainHoursMin", { h: String(Math.floor(minutes / 60)), m: String(minutes % 60) });
		}

		/** 定时类型的人话。 */
		/**
		 * 宿主是否允许重启，以及不允许的原因（2026-12-11）。
		 *
		 * 宿主 /status 早就给了 enabled 与 platformAuth，但客户端此前从不读 —— 缺平台鉴权
		 * 的宿主上面板看着一切正常，点了才 503。这里把结论翻译成一句人话。
		 * @param {object|null} status - /status 的响应体。
		 * @returns {{enabled: boolean|null, reason: string}} enabled 为 null 表示老宿主没给这个字段。
		 */
		function hostStateOf(status) {
			if (status === null || status === undefined || typeof status !== "object") return { enabled: null, reason: "" };
			if (status.enabled === undefined) return { enabled: null, reason: "" };
			if (status.enabled === true) return { enabled: true, reason: "" };
			const auth = status.platformAuth !== null && typeof status.platformAuth === "object" ? status.platformAuth : null;
			if (auth !== null && auth.available === false) return { enabled: false, reason: t("hostAuthUnavailable") };
			const error = auth !== null && typeof auth.error === "string" ? auth.error : "";
			return { enabled: false, reason: error !== "" ? error : t("hostDisabledByConfig") };
		}

		function scheduleKindOf(kind) {
			return kind === "shutdown" ? t("schedKindShutdown") : t("schedKindRestart");
		}

		/**
		 * 最近一次「错过的定时」的一句话（2026-12-11）。
		 *
		 * 只解释 36 小时内的：再早的挂着只会变成噪音（历史仍留在 schedule-state 里）。
		 * @param {object} action - 动作状态（含 scheduleMissed）。
		 * @returns {string | null} 文案；不该显示时 null。
		 */
		/**
		 * 「上次重启各阶段耗时」的一句话（2026-12-11）。
		 *
		 * 数据一直在 op 记录里（verify/stop/portWait/launch/readyWait/ready），但界面从没展示，
		 * 于是「这次为什么慢」只能翻文件。取最近一次已完成的重启，按顺序拼出来。
		 * @param {object[]} historyItems - 历史明细（宿主已按时间倒序）。
		 * @returns {string | null} 文案；没有阶段数据时 null。
		 */
		function stageBreakdownOf(stages) {
			if (stages === null || stages === undefined || typeof stages !== "object") return null;
			const spec = [
				["verify", "stageVerify", "var(--dsw-alias-state-business-primary,#4d6bfe)"],
				["stop", "stageStop", "var(--dsw-alias-state-warn-primary,#d29922)"],
				["portWait", "stagePortWait", "color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 45%,var(--dsw-alias-state-success-primary,#3fb950))"],
				["launch", "stageLaunch", "color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 35%,#8b5cf6)"],
				["readyWait", "stageReadyWait", "var(--dsw-alias-state-success-primary,#3fb950)"],
				["ready", "stageReady", "var(--dsw-alias-label-tertiary,#71717a)"],
			];
			const parts = [];
			let totalMs = 0;
			for (const [key, labelKey, color] of spec) {
				const ms = Number(stages[key]);
				if (!Number.isFinite(ms) || ms < 0) continue;
				totalMs += ms;
				parts.push({ key, label: t(labelKey), ms, color });
			}
			if (parts.length < 2) return null;
			let top = null;
			for (const part of parts) {
				part.pct = totalMs > 0 ? Math.round((part.ms / totalMs) * 100) : 0;
				part.text = part.ms >= 1000 ? (part.ms / 1000).toFixed(1) + "s" : String(Math.round(part.ms)) + "ms";
				if (top === null || part.ms > top.ms) top = part;
			}
			return { totalMs, parts, top };
		}

		function formatStageDeltaMs(diffMs) {
			const sign = diffMs > 0 ? "+" : "-";
			const abs = Math.abs(diffMs);
			return sign + (abs >= 1000 ? (abs / 1000).toFixed(1) + "s" : String(Math.round(abs)) + "ms");
		}

		function StageBar({ stages, headerMeta, compareStages, latestRun, winDiffMs, fallbackSummary }) {
			const data = stageBreakdownOf(stages);
			const metaWhen = headerMeta?.when ?? "";
			const metaBadge = headerMeta?.badge ?? "";
			const metaSub = headerMeta?.sub ?? "";
			const headTop = metaWhen !== ""
				? React.createElement("div", { className: "dshdr-detail-head" },
					React.createElement("div", { className: "dshdr-detail-meta" },
						React.createElement("div", { className: "dshdr-detail-when-row" },
							React.createElement("span", { className: "dshdr-detail-when" }, metaWhen),
							metaBadge !== "" ? React.createElement("span", { className: "dshdr-detail-badge" }, metaBadge) : null),
						metaSub !== "" ? React.createElement("span", { className: "dshdr-detail-sub" }, metaSub) : null),
					data !== null && data.totalMs > 0
						? React.createElement("span", { className: "dshdr-stage-total", title: t("historyStageTotalTip") },
							t("historyStageTotal", { total: (data.totalMs / 1000).toFixed(1) }))
						: null)
				: null;
			if (data === null) {
				return React.createElement("div", { className: "dshdr-detail-pane" },
					headTop,
					React.createElement("p", { className: "dshdr-detail-empty" }, fallbackSummary || t("detailNoStages")));
			}
			const tileOrder = ["readyWait", "launch", "verify", "stop"];
			const byKey = new Map();
			for (const part of data.parts) byKey.set(part.key, part);
			const mainTiles = [];
			for (const k of tileOrder) { if (byKey.has(k)) mainTiles.push(byKey.get(k)); }
			const extraParts = data.parts.filter((p) => !tileOrder.includes(p.key));
			while (mainTiles.length < 4 && extraParts.length > 0) mainTiles.push(extraParts.shift());
			const minorText = extraParts.length > 0
				? extraParts.map((p) => p.label + " " + p.text).join(" · ")
				: "";
			const compareData = compareStages ? stageBreakdownOf(compareStages) : null;
			let noteText = "";
			if (latestRun !== true && compareData !== null) {
				const hasWinDiff = typeof winDiffMs === "number" && Number.isFinite(winDiffMs);
				if (hasWinDiff) {
					let topDiff = null;
					const cmpMap = new Map();
					for (const cp of compareData.parts) cmpMap.set(cp.key, cp.ms);
					for (const p of data.parts) {
						if (!cmpMap.has(p.key)) continue;
						const d = p.ms - cmpMap.get(p.key);
						if (topDiff === null || Math.abs(d) > Math.abs(topDiff.diff)) topDiff = { label: p.label, diff: d };
					}
					const absWin = Math.abs(winDiffMs / 1000).toFixed(1);
					const base = Number(absWin) === 0
						? t("detailCmpSame")
						: (winDiffMs > 0 ? t("detailCmpSlower", { d: absWin }) : t("detailCmpFaster", { d: absWin }));
					const main = topDiff !== null && Math.abs(topDiff.diff) >= 300
						? t("detailCmpMain", { label: topDiff.label, d: formatStageDeltaMs(topDiff.diff) })
						: "";
					noteText = minorText !== ""
						? React.createElement(React.Fragment, null, base + main, React.createElement("span", { className: "dshdr-detail-minor" }, "（" + minorText + "）"), "。")
						: base + main + "。";
				} else if (data.top !== null && data.totalMs > 0) {
					noteText = t("detailNoteLatest", {
						minor: minorText !== "" ? minorText + " · " : "",
						label: data.top.label,
						pct: String(data.top.pct),
					});
				}
			} else if (data.top !== null && data.totalMs > 0) {
				noteText = t("detailNoteLatest", {
					minor: minorText !== "" ? minorText + " · " : "",
					label: data.top.label,
					pct: String(data.top.pct),
				});
			}
			return React.createElement("div", { className: "dshdr-detail-pane" },
				headTop,
				headTop === null && data.top !== null && data.totalMs > 0
					? React.createElement("div", { className: "dshdr-stage-head" },
						React.createElement("span", { className: "dshdr-stage-bottleneck" },
							t("historyStageBottleneck", { label: data.top.label, pct: String(data.top.pct) })),
						React.createElement("span", { className: "dshdr-stage-total", title: t("historyStageTotalTip") },
							t("historyStageTotal", { total: (data.totalMs / 1000).toFixed(1) })))
					: null,
				React.createElement("div", {
					className: "dshdr-stage-bar",
					role: "img",
					"aria-label": t("stageLine", { total: (data.totalMs / 1000).toFixed(1), parts: data.parts.map((p) => p.label + " " + p.text).join(" · ") }),
				}, data.parts.filter((part) => data.totalMs <= 0 || part.ms > 0).map((part) => {
					const weight = data.totalMs > 0 ? Math.max(part.ms, 0) : 1;
					return React.createElement("span", {
						key: part.key,
						className: "dshdr-stage-seg",
						style: {
							flex: `${String(weight)} 1 0%`,
							minWidth: part.ms > 0 ? "3px" : "0px",
							background: part.color,
						},
						title: part.label + " " + part.text + " (" + String(part.pct) + "%)",
					});
				})),
				React.createElement("div", { className: "dshdr-stage-grid" },
					mainTiles.map((part) => React.createElement("div", { key: part.key, className: "dshdr-stage-tile" },
						React.createElement("span", { className: "dshdr-stage-tile-name" },
							React.createElement("span", { className: "dshdr-stage-dot", style: { background: part.color }, "aria-hidden": "true" }),
							part.label),
						React.createElement("span", { className: "dshdr-stage-tile-val" },
							part.text,
							React.createElement("span", { className: "dshdr-stage-tile-pct" }, String(part.pct) + "%"))))),
				noteText !== "" ? React.createElement("p", { className: "dshdr-detail-note" }, noteText) : null);
		}

		function stageLineOf(historyItems) {
			const first = Array.isArray(historyItems) && historyItems.length > 0 ? historyItems[0] : null;
			const stages = first !== null && first !== undefined && typeof first === "object" ? first.stages : null;
			if (stages === null || stages === undefined || typeof stages !== "object") return null;
			const order = [["verify", "stageVerify"], ["stop", "stageStop"], ["portWait", "stagePortWait"], ["launch", "stageLaunch"], ["readyWait", "stageReadyWait"], ["ready", "stageReady"]];
			const parts = [];
			let totalMs = 0;
			for (const [key, label] of order) {
				const ms = Number(stages[key]);
				if (!Number.isFinite(ms) || ms < 0) continue;
				totalMs += ms;
				parts.push(t(label) + " " + (ms >= 1000 ? (ms / 1000).toFixed(1) + "s" : String(Math.round(ms)) + "ms"));
			}
			if (parts.length < 2) return null;
			return t("stageLine", { total: (totalMs / 1000).toFixed(1), parts: parts.join(" · ") });
		}

		/**
		 * 最近一次定时执行的偏差（2026-12-11）：计划时刻 vs 实际触发时刻。
		 *
		 * 只在 36 小时内显示；偏差小于 2 秒按「准时」讲，不拿毫秒数烦人。
		 * @param {object} action - 动作状态（含 scheduleLastFire）。
		 * @returns {string | null} 文案；不该显示时 null。
		 */
		function lastFireText(action) {
			const fire = action.scheduleLastFire;
			if (fire === null || fire === undefined || typeof fire !== "object") return null;
			const planned = Date.parse(String(fire.plannedAt ?? ""));
			const actual = Date.parse(String(fire.actualAt ?? ""));
			if (!Number.isFinite(planned) || !Number.isFinite(actual)) return null;
			if (Date.now() - actual > 36 * 3600 * 1000) return null;
			const when = nextWhenOf(String(fire.plannedAt));
			if (when === "") return null;
			const driftMs = Number(fire.driftMs);
			if (!Number.isFinite(driftMs) || Math.abs(driftMs) < 2000) return t("schedLastFireOnTime", { when });
			const at = new Date(actual);
			const clock = [at.getHours(), at.getMinutes(), at.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
			const signed = (driftMs > 0 ? "+" : "-") + String(Math.round(Math.abs(driftMs) / 1000));
			return t("schedLastFire", { when, clock, drift: t("secondsValue", { sec: signed }) });
		}

		function missedScheduleText(action) {
			const missed = action.scheduleMissed;
			if (missed === null || missed === undefined || typeof missed !== "object") return null;
			const at = Date.parse(String(missed.at ?? ""));
			if (!Number.isFinite(at)) return null;
			if (Date.now() - at > 36 * 3600 * 1000) return null;
			const when = nextWhenOf(String(missed.at));
			if (when === "") return null;
			const reasonKey = {
				"app-not-running": "schedMissedNotRunning",
				"idle-timeout": "schedMissedIdleTimeout",
				blocked: "schedMissedBlocked",
				failed: "schedMissedFailed",
				"rule-changed": "schedMissedRuleChanged",
				"expired-while-closed": "schedMissedExpiredWhileClosed",
				"host-restarted": "schedMissedHostRestarted",
				"rollback-failed": "schedMissedRollbackFailed",
			}[missed.reason] ?? "schedMissedWindow";
			return t(reasonKey, {
				when,
				kind: scheduleKindOf(missed.kind),
			});
		}

		/**
		 * 是否已进入「临期」窗口。
		 *
		 * 2026-12-02 真机：只信宿主标记会失效 —— 共享状态空闲时根本不轮询
		 * （syncPoll 只在等待/执行/未读诊断时挂定时器），到点前 60 秒这个标记
		 * 永远传不过来。所以这里按本地时钟自己算，宿主标记只作兜底。
		 * @param {object|null} item - scheduleNext / scheduleNextAll 的一项。
		 * @param {number} [leadMs] - 提前量，默认 60 秒。
		 * @returns {boolean} 是否临期。
		 */
		function scheduleIsImminent(item, remindersOff = false, leadMs = 60000) {
			if (item === null || item === undefined) return false;
			// 用户关掉「执行前提醒」时，这里必须安静：本地判断不能绕过那个开关。
			if (remindersOff === true) return false;
			if (item.imminent === true) return true;
			// 2026-12-02 真机：到点后（remain ≤ 0）如果还挂在 scheduleNext 里，说明宿主正在
			// 等空闲、这一轮还没执行 —— 那时掉回「只是有定时」的橙色会让人以为已跳过。
			return scheduleRemainMsOf(item) <= leadMs;
		}

		/** 这条定时是否已经到点但还没执行（在等空闲）。 */
		function scheduleIsOverdue(item) {
			return item !== null && item !== undefined && scheduleRemainMsOf(item) <= 0;
		}

		/**
		 * 悬停提示里那句定时备注。
		 *
		 * 临期时给「还有 N 秒」，平时只给时间点（用户此前嫌提示太长删过剩余时长，
		 * 但临期必须能看到还剩几秒，否则等于没提醒）。
		 * @param {object} action - 动作状态。
		 * @returns {string} 备注；没有定时或关掉标记时给空串。
		 */
		function scheduleNoteOf(action) {
			const next = action.scheduleNext;
			if (next === null || next === undefined) return "";
			if (action.badgesOff === true) return "";
			if (action.phase !== "idle") return "";
			if (scheduleIsImminent(next, action.remindersOff === true)) {
				return t("scheduleBadgeSoon", { kind: scheduleKindOf(next.kind), remain: remainTextOf(scheduleRemainMsOf(next)) });
			}
			return t("scheduleBadgeShort", { kind: scheduleKindOf(next.kind), when: nextWhenOf(next.at) });
		}

		/**
		 * 给宿主返回的定时项打上取回时刻。
		 * @param {object|null} item - scheduleNext / scheduleNextAll 的一项。
		 * @returns {object|null} 带 fetchedAt 的副本。
		 */
		function stampSchedule(item) {
			if (item === null || item === undefined || typeof item !== "object") return null;
			return { ...item, fetchedAt: nowMs() };
		}

		/** 某条定时离现在还有多久（用共享时钟，秒级刷新）。 */
		function scheduleRemainMsOf(item) {
			if (item === null || item === undefined) return 0;
			// 宿主给了整秒 + 取回时刻：本地递减，下次轮询再校正。这样即使本机时钟和宿主
			// 有偏差、或中间漏掉一轮轮询，倒计时也不会错位。
			if (Number.isFinite(item.remainSec) && Number.isFinite(item.fetchedAt)) {
				return item.remainSec * 1000 - (nowMs() - item.fetchedAt);
			}
			const at = typeof item.at === "string" ? Date.parse(item.at) : Number.NaN;
			return Number.isFinite(at) ? at - nowMs() : 0;
		}

		/** 对渲染时绑定的单条计划执行取消或推迟，并刷新宿主状态。 */
		async function changeScheduledRun(action, item, minutes = 30) {
			const store = restartStore.getSnapshot(null);
			if (store.scheduleAction?.busy === true || store.scheduleAction?.hold === true) return;
			const setResult = (busy, text, tone = "", hold = false) => store.setScheduleAction({ busy, text, tone, hold });
			setResult(true, t("scheduleActionWorking"), "info");
			const occurrence = item !== null && typeof item === "object" && typeof item.occurrence === "string" && item.occurrence.length > 0
				? item.occurrence : null;
			if (occurrence === null) {
				const status = await store.refresh();
				setResult(false, status?.statusAvailable === true ? t("scheduleOccurrenceMissing") : t("scheduleOccurrenceRefreshFailed"), "warning");
				return;
			}
			const query = action === "postpone"
				? "action=postpone&minutes=" + encodeURIComponent(String(minutes)) + "&occurrence=" + encodeURIComponent(occurrence)
				: "action=skip&occurrence=" + encodeURIComponent(occurrence);
			let outcome = "unknown";
			try {
				const {response, body} = await fetchJSON(SCHEDULE_ROUTE + "?" + query, { method: "POST", credentials: "same-origin" });
				if (response.status === 409) outcome = "conflict";
				else if (response.status >= 500 || !response.ok || body?.ok !== true) outcome = "failed";
				else outcome = action === "skip" && body?.alreadyEnded === true ? "alreadyEnded" : "success";
			} catch { outcome = "unknown"; }
			const status = await store.refresh();
			if (outcome === "success" || outcome === "alreadyEnded") {
				let text = "";
				if (outcome === "alreadyEnded") {
					text = t(status?.statusAvailable === true ? "scheduleAlreadyEnded" : "scheduleAlreadyEndedRefreshFailed");
				} else if (status?.statusAvailable !== true) {
					text = t("scheduleActionRefreshFailed");
				} else if (action === "skip") {
					const cad = scheduleCadenceOf(item, status?.schedule ?? store.schedule);
					if (cad.repeating) {
						const rawName = pendingRuleName(item);
						const name = rawName === cad.label ? scheduleKindOf(item.kind) : rawName;
						text = t("scheduleActionSuccessSkipRepeat", {
							kind: scheduleKindOf(item.kind), name, cadence: cad.label, when: nextWhenOf(item.at),
						});
						if (typeof status?.scheduleNext?.at === "string" && status.scheduleNext.at !== "") {
							text += t("scheduleActionSuccessSkipNext", { when: nextWhenOf(status.scheduleNext.at) });
						}
					} else {
						text = t("scheduleActionSuccessSkip", { kind: scheduleKindOf(item.kind), when: nextWhenOf(item.at) });
					}
				} else {
					text = t("scheduleActionSuccessPostpone", { kind: scheduleKindOf(item.kind), when: nextWhenOf(item.at) });
				}
				setResult(false, text, status?.statusAvailable === true ? "success" : "warning");
			} else {
				const key = outcome === "conflict" ? "scheduleActionConflict" : outcome === "failed" ? "scheduleActionFailed" : "scheduleActionUnknown";
				setResult(false, t(key), outcome === "failed" ? "error" : "warning", outcome === "unknown");
			}
		}

		/** 推迟渲染时绑定的计划项。 */
		async function postponeSchedule(item, minutes = 30) {
			return changeScheduledRun("postpone", item, minutes);
		}

		/**
		 * 跳过**这一次**定时；定时规则原样保留（明天照常）。
		 * @returns {Promise<void>} 完成即刷新。
		 */
		async function skipScheduledRun(item) {
			return changeScheduledRun("skip", item);
		}

		// ── §4.5 等待、状态与操作结果文案 ───────────────────────────────────
		function waitingLine(action) {
			if (action.request?.state === "countdown") return t("requestCountdown", { sec: String(Math.ceil(Math.max(0, Number.isFinite(Date.parse(action.request.countdownUntil)) ? Date.parse(action.request.countdownUntil) - nowMs() : action.request.countdownRemainingMs) / 1000)) }) + requestDeadlineLine(action);
			if (action.request?.state === "paused") return t("requestPaused") + requestDeadlineLine(action);
			if (action.waiting !== true) return "";
			const since = typeof action.waitingSince === "string" ? Date.parse(action.waitingSince) : Number.NaN;
			const maxMs = Number.isFinite(action.waitingMaxMs) ? action.waitingMaxMs : 30 * 60 * 1000;
			const elapsed = Number.isFinite(since) ? Math.max(0, Math.floor((nowMs() - since) / 1000)) : null;
			const at = Number.isFinite(since) ? new Date(since).toTimeString().slice(0, 8) : "--:--:--";
			// 2026-12-18 晚：「只等这一轮」用另一句说明；普通「等空闲」在排队消息卡住时仍给提示。
			const turnMode = action.request?.waitMode === "turn";
			const queuedNote = !turnMode && taskClassificationOf(action) === "queued" && action.blocked !== true ? " " + t("waitingQueuedHint") : "";
			// 2026-12-18 晚：等的是谁 —— 把当前在跑的会话 / 后台任务名列出来（宿主给明细才有）。
			const names = waitingNamesText(action);
			const namesNote = names === "" ? "" : " " + t("waitingForNames", { names });
			return t(turnMode ? "waitingTurnLine" : "waitingLine", { at, elapsed: elapsed === null ? "?" : String(elapsed), max: String(Math.round(maxMs / 60000)) }) + queuedNote + namesNote + requestDeadlineLine(action);
		}

		/**
		 * 把当前在跑的会话 / 后台任务名拼成一段（等待说明、被断清单共用），每个名字最多 20 字。
		 * @param {{ guardSessions?: {title: string}[], guardJobs?: string[] }} action - 快照。
		 * @returns {string} 形如「会话「A」、后台任务「B」」；没有就空串。
		 */
		function waitingNamesText(action) {
			const parts = [];
			for (const item of Array.isArray(action.guardSessions) ? action.guardSessions : []) {
				if (item !== null && typeof item === "object" && typeof item.title === "string" && item.title.trim() !== "") parts.push(t("guardSessionName", { name: shortGuardName(item.title) }));
			}
			for (const name of Array.isArray(action.guardJobs) ? action.guardJobs : []) {
				if (typeof name === "string" && name.trim() !== "") parts.push(t("guardJobName", { name: shortGuardName(name) }));
			}
			return parts.join(t("listSep"));
		}

		/**
		 * 「上次同类重启停机约 N 秒」——给等待/进行中的用户一个心理预期。
		 * @param {{ restart?: { downtimeMs?: number } | null }} action - 动作状态。
		 * @returns {string} 文案；没有历史回执时为空串。
		 */
		function expectedRestartLine(action) {
			const ms = action.restart !== null && typeof action.restart === "object" ? Number(action.restart.downtimeMs) : Number.NaN;
			if (!Number.isFinite(ms) || ms <= 0) return "";
			return t("expectedRestart", { sec: String(Math.max(1, Math.round(ms / 1000))) });
		}

		function statusOf(action) {
			if (action.desktop === false) return t("statusDesktopOnly");
			if (action.statusError !== "") return t("statusUnavailable");
			if (action.request?.state === "executing") return t("restarting");
			if (action.request?.state === "countdown" || action.request?.state === "paused") return waitingLine(action);
			// 2026-11-03 issue #6：与 labelOf 同因 —— `op.result` 原本排在相位之前，
			// 上一次成功留下的 ok 会把「有任务在跑」永久盖成「就绪」。相位先判，
			// 未知/失败仍优先于守卫提示（那是用户更该看到的结论）。
			if (action.phase === "restarting") return t("restarting");
			if (action.phase === "error") return t("statusError");
			// 终态结论优先于 `done`（避免「已排程」盖掉失败/未知），但让位给上面的
			// 进行中相位 —— 与 labelOf 同一套顺序（2026-11-03 issue #6）。
			if (action.op?.result === "unknown") return t("statusUnknown");
			if (action.op?.result === "failed") return t("statusError");
			if (action.phase === "done") return t("scheduled");
			if (action.waiting === true) return t("statusWaiting");
			if (action.guardHint !== "") return t(taskClassificationOf(action) === "queued" && action.blocked !== true ? "statusQueued" : "statusBusy");
			return t("statusReady");
		}

		/**
		 * 把宿主的操作状态翻成一句当前语言的话（第 1 项）。
		 * @param {object | null} op - 宿主给的操作摘要。
		 * @returns {string} 文案；没有操作时为 ""。
		 */
		/**
		 * 原因码 → 人话（批 3）。查不到词条时退回原始码，绝不吞掉信息。
		 * @param {unknown} code - 服务端给的原因码。
		 * @returns {string} 可读说明。
		 */
		function reasonTextOf(code) {
			if (typeof code !== "string" || code === "") return t("opReason");
			const key = "reason_" + code;
			const text = t(key);
			// 人话在前、原码在后：便于用户看懂，也便于排查时对码。
			return text === key ? code : `${text}（${code}）`;
		}

		function opTextOf(op) {
			if (op === null || typeof op !== "object") return "";
			const phaseKey = { scheduled: "opScheduled", verify: "opVerify", stop: "opStop", "port-wait": "opPortWait", launch: "opLaunch", ready: "opReady" };
			if (op.result === "ok") return op.reason === "ready-host-only" ? t("opOkHostOnly") : t("opOk");
			// r2 审查 E5：读不出开始时间的 pending 不许伪装成「正在核验…」——
			// 它永远不会自己前进，主行必须直接说出实情。
			if (op.result === "pending" && op.needsManualCheck === true) return t("manualCheckPending");
			if (op.result === "failed") return t("opFailed", { reason: reasonTextOf(op.reason) });
			if (op.result === "unknown") return t("opUnknown", { reason: reasonTextOf(op.reason) });
			return t(phaseKey[op.phase] ?? "opScheduled");
		}

		/**
		 * 重启完成回执的一句话（2026-10-21）。
		 * @param {{ at?: string, downtimeMs?: number }} restart - 宿主给的回执。
		 * @returns {string} 「已于 HH:MM:SS 完成重启（停机 N 秒）」。
		 */
		function restartReceiptText(restart) {
			const at = new Date(String(restart?.hostReadyAt ?? restart?.at ?? ""));
			const time = Number.isNaN(at.getTime())
				? "—"
				: [at.getHours(), at.getMinutes(), at.getSeconds()]
					.map((n) => String(n).padStart(2, "0"))
					.join(":");
			const sec = Math.max(0, Math.round((Number(restart?.downtimeMs) || 0) / 1000));
			return t("restartReceipt", { time, sec });
		}

		/**
		 * 按「宿主就绪 + 窗口出现」提前结案时的补充说明（2026-12-08）。
		 *
		 * 成功结论不产生诊断卡，所以这句提示必须挂在结论后面；界面回执到达后宿主会把
		 * reason 改回 ready-without-port，这句话自动消失。
		 * @param {object|null} op - 操作摘要。
		 * @returns {string} 需要时返回带分号的补充句，否则空串。
		 */
		function hostOnlyHint(op) {
			return op !== null && typeof op === "object" && op.reason === "ready-host-only" ? t("hostOnlySuffix") : "";
		}

		/**
		 * 重启成功的一句话结论（2026-11-20）。
		 *
		 * 以前「操作成功」与「宿主回执」各渲染一条，说的是同一次重启的两个侧面，
		 * 并排看着像说了两遍。这里按实际拿到的信息合成一句：有回执就带上停机时长
		 * 与恢复时刻；没有回执（老宿主 / 回执丢失）就说已连通。
		 * 只有 op.result === "ok" 才合并 —— pending / failed / unknown 必须继续走
		 * 各自的原文案，不能把失败包装成重启完成。
		 * @param {{op: object|null, restart: object|null}} action - 动作状态。
		 * @returns {string|null} 合成文案；null 表示不适用（调用方照旧渲染）。
		 */
		function restartConclusionOf(action) {
			if (action.op === null || action.op.result !== "ok") return null;
			// 2026-11-27：定时关闭的记录也是 result=ok（它确实成功完成了），但**不是重启** ——
			// 说成「重启完成 · 停机 N 秒」会让人以为应用自己回来了。按 reason 分开表述。
			if (String(action.op.reason ?? "") === "stopped-by-schedule") {
				const closedAt = new Date(String(action.op.updatedAt ?? action.op.at ?? ""));
				if (Number.isNaN(closedAt.getTime())) return t("shutdownConclusionPlain");
				const hhmmss = [closedAt.getHours(), closedAt.getMinutes(), closedAt.getSeconds()]
					.map((n) => String(n).padStart(2, "0")).join(":");
				return t("shutdownConclusion", { time: hhmmss });
			}
			if (action.restart === null) return t("restartConclusionPlain") + hostOnlyHint(action.op);
			const at = new Date(String(action.restart?.hostReadyAt ?? action.restart?.at ?? ""));
			const time = Number.isNaN(at.getTime())
				? "—"
				: [at.getHours(), at.getMinutes(), at.getSeconds()]
					.map((n) => String(n).padStart(2, "0"))
					.join(":");
			// 2026-11-30：结论文案只讲一个数 —— 窗口关闭到窗口出现（op.windowMs）。
			// 老宿主/探测失败时退回 downtimeMs（点击→宿主就绪），并标「约」，不假装精确。
			const rawWindowMs = action.op?.windowMs;
			const precise = typeof rawWindowMs === "number" && Number.isFinite(rawWindowMs) && rawWindowMs >= 0;
			if (precise) {
				return t("restartConclusionWithReceipt", { time, sec: (rawWindowMs / 1000).toFixed(1) }) + hostOnlyHint(action.op);
			}
			const fallbackSec = Math.max(0, Math.round((Number(action.restart?.downtimeMs) || 0) / 1000));
			return t("restartConclusionHostFallback", { time, sec: String(fallbackSec) }) + hostOnlyHint(action.op);
		}

		/**
		 * 提示文字的语气。
		 * @param {{ phase: string }} action - 动作状态。
		 * @returns {"plain" | "warn" | "ok" | "error"} 语气。
		 */
		function toneOf(action) {
			if (action.phase === "error") return "error";
			if (action.phase === "done") return "ok";
			if (action.phase === "warn") return "warn";
			return "plain";
		}

		// ── §5 本机存储与 DOM 隐藏模块（Prefs：入口开关 / 隐藏反馈 / 隐藏诊断按钮） ──
		const Prefs = (() => {
		/** 读本机保存的开关；读不到或被禁用时回空对象（于是全部走默认值）。 */
		function readStoredEntries() {
			try {
				const raw = window.localStorage.getItem(ENTRY_STORE_KEY);
				if (typeof raw !== "string" || raw === "") return {};
				const parsed = JSON.parse(raw);
				if (parsed === null || typeof parsed !== "object") return {};
				const out = {};
				for (const key of ENTRY_KEYS) if (typeof parsed[key] === "boolean") out[key] = parsed[key];
				return out;
			} catch {
				return {};
			}
		}

		/**
		 * 保存一个开关。
		 * @param {string} key - 入口名。
		 * @param {boolean} value - 新的值。
		 */
		/**
		 * 把开关写入宿主设置文件（entry-<key>=1|0）。返回宿主合并后的权威开关表；
		 * 同时刷新 localStorage 缓存，让本页立即生效。2026-11-14 ADR：事实来源改为
		 * settings.entries（强杀不丢），localStorage 只作「写后立即生效」的缓存层。
		 * @param {string} key - 入口名。
		 * @param {boolean} value - 新的值。
		 */
		const entryWriteSeqByKey = Object.create(null);
		// 2026-11-15 B2/C1：一次性迁移与反馈行刷新的模块级状态。
		let legacyImportStarted = false;
		let hideContactRowBump = null;
		const notifyHideContactRow = () => { try { hideContactRowBump?.(); } catch { /* 行已卸载等情况忽略 */ } };
		const readHideContactCacheValue = () => {
			try { const raw = window.localStorage.getItem(HIDE_CONTACT_STORE_KEY); return raw === "1" ? true : raw === "0" ? false : null; } catch { return null; }
		};
		/** 一次性迁移导入：一次校验、一次落盘（宿主只填尚未保存的键，重复导入安全）。 */
		async function importLegacyChoices(legacy, legacyHide) {
			invalidateStatusCache();
			try {
				// 手拼 query 而不用 URLSearchParams：本文件会在受限沙箱（vm context）里跑，
				// Node 全局在那里不存在；encodeURIComponent 是 JS 内建，处处可用。
				const query = "entriesImport=" + encodeURIComponent(JSON.stringify(legacy))
					+ (legacyHide !== null ? "&hideContactImport=" + (legacyHide ? "1" : "0") : "");
				const response = await fetch(PREFS_ROUTE + "?" + query, { method: "POST" });
				const body = await response.json().catch(() => null);
				if (!response.ok || body === null || body.ok !== true) return { ok: false, error: String(body?.error ?? ("HTTP " + String(response.status))) };
				return { ok: true, entries: body.entries ?? {}, hideContact: body.hideContact, hideContactStored: body.hideContactStored };
			} catch (error) { return { ok: false, error: String(error?.message ?? error) }; }
			finally { invalidateStatusCache(); }
		}
		async function writeStoredEntry(key, value) {
			const seq = (entryWriteSeqByKey[key] ?? 0) + 1;
			entryWriteSeqByKey[key] = seq;
			invalidateStatusCache();
			try {
				const response = await fetch(PREFS_ROUTE + "?entry-" + key + "=" + (value === true ? "1" : "0"), { method: "POST" });
				const body = await response.json().catch(() => null);
				if (!response.ok || body === null || body.ok !== true || body.entries === null || typeof body.entries !== "object") {
					return { ok: false, error: String(body?.error ?? ("HTTP " + String(response.status))), current: seq === entryWriteSeqByKey[key], seq };
				}
				const current = seq === entryWriteSeqByKey[key];
				if (current) {
					// 2026-11-15 B3：同一入口的迟到响应不得覆盖更新；按单键读写缓存，不整包覆盖其它入口。
					try {
						const cache = readStoredEntries();
						cache[key] = value === true;
						window.localStorage.setItem(ENTRY_STORE_KEY, JSON.stringify(cache));
					} catch { /* 缓存不可写：宿主已提交，读回对账 */ }
				}
				return { ok: true, entries: body.entries, current, seq };
			} catch (error) {
				return { ok: false, error: String(error?.message ?? error), current: seq === entryWriteSeqByKey[key], seq };
			} finally {
				invalidateStatusCache();
			}
		}
		async function reconcileStoredEntry(key, failedSeq) {
			if (failedSeq !== entryWriteSeqByKey[key]) return { applied: false };
			const status = await fetchStatus(true);
			if (failedSeq !== entryWriteSeqByKey[key]) return { applied: false };
			if (status?.statusAvailable !== true || status.entriesStored !== true) return { applied: false };
			if (Array.isArray(status.entriesSavedKeys) && !status.entriesSavedKeys.includes(key)) return { applied: false };
			if (typeof status.entries?.[key] !== "boolean") return { applied: false };
			const authoritative = status.entries[key];
			try {
				const cache = readStoredEntries();
				cache[key] = authoritative;
				window.localStorage.setItem(ENTRY_STORE_KEY, JSON.stringify(cache));
			} catch { /* ignore */ }
			return { applied: true, value: authoritative };
		}

		/**
		 * 「隐藏账号菜单里的『意见反馈』」。
		 *
		 * 那一项**不是本插件的**：它是 DSH 内置账号界面渲染的，位置正好紧挨在
		 * 账号菜单的「设置」下面，点错就跳外部网页。官方没给它 id、也没给 data 属性
		 * （dom 里就是一个光秃秃的 `button[role=menuitem]`），纯 CSS 认不出来，
		 * 所以只能按**文字**认人，等菜单挂进 DOM 之后再把它藏掉。
		 *
		 * 默认不藏；只有用户保存开启后才隐藏。关掉开关的瞬间，被藏起来的
		 * 节点会原样恢复，不用刷新页面。认不出文字时什么都不做 —— 宁可留着，也不误伤。
		 */
		const HIDE_CONTACT_STORE_KEY = "dsh-desktop-restart.hide-contact";
		/** 那一项的文字（中 / 英）。 */
		const CONTACT_LABELS = ["意见反馈", "Feedback"];
		/** 藏起来时打的标记，用来原样恢复。 */
		const HIDER_ATTR = "data-dshdr-hidden";
		/** 账号菜单是点开才挂上 DOM 的，所以是观察器而不是启动时扫一次。 */
		let hiderObserver = null;
		/** 当前是不是藏着（启动时读一次本机保存的值）。 */
		let hideContactOn = readHideContact();

		/**
		 * 读这个开关；没存过时默认**不藏**。
		 *
		 * 2026-10-20 用户定：附带功能对**新用户**一律默认关闭 —— 装上插件不该
		 * 悄悄改掉账号菜单的样子，想藏的人自己在设置里打开。用户明确点过的值
		 * 悄悄改掉账号菜单的样子，想藏的人自己在设置里打开。2026-11-14 ADR：与入口
		 * 开关同批迁移——事实来源改为宿主设置文件（settings.hideContact，强杀不丢），
		 * localStorage 只作缓存；没写过的用户以 status.hideContact 为准。
		 */
		function readHideContact() {
			try {
				const raw = window.localStorage.getItem(HIDE_CONTACT_STORE_KEY);
				return raw === "1";
			} catch {
				return false;
			}
		}

		/**
		 * 存这个开关。
		 * @param {boolean} value - 是否隐藏。
		 */
		let hideContactWriteSeq = 0;
		async function writeHideContact(value) {
			const seq = ++hideContactWriteSeq;
			invalidateStatusCache();
			try {
				const response = await fetch(PREFS_ROUTE + "?hideContact=" + (value === true ? "1" : "0"), { method: "POST" });
				const body = await response.json().catch(() => null);
				if (!response.ok || body === null || body.ok !== true) {
					return { ok: false, error: String(body?.error ?? ("HTTP " + String(response.status))), current: seq === hideContactWriteSeq, seq };
				}
				const current = seq === hideContactWriteSeq;
				if (current) {
					// 2026-11-15 B3：迟到响应不覆盖新状态；缓存失败不吞宿主成功（3b）。
					try { window.localStorage.setItem(HIDE_CONTACT_STORE_KEY, value === true ? "1" : "0"); } catch { /* 缓存不可写：下次加载对账 */ }
				}
				return { ok: true, hideContact: typeof body.hideContact === "boolean" ? body.hideContact : (value === true), current, seq };
			} catch (error) {
				return { ok: false, error: String(error?.message ?? error), current: seq === hideContactWriteSeq, seq };
			} finally {
				invalidateStatusCache();
			}
		}
		async function reconcileHideContact(failedSeq) {
			if (failedSeq !== hideContactWriteSeq) return { applied: false };
			const status = await fetchStatus(true);
			if (failedSeq !== hideContactWriteSeq) return { applied: false };
			if (status?.statusAvailable !== true || status.hideContactStored !== true || typeof status.hideContact !== "boolean") return { applied: false };
			hideContactOn = status.hideContact === true;
			try { window.localStorage.setItem(HIDE_CONTACT_STORE_KEY, hideContactOn ? "1" : "0"); } catch { /* ignore */ }
			if (hideContactOn) startHider();
			else stopHider();
			return { applied: true, value: hideContactOn };
		}

		/**
		 * 把 root 里（含 root 自己）那一项藏起来。
		 * @param {Element} root - 新增的节点，或 document.body。
		 */
		function hideContactIn(root) {
			if (root === null || root === undefined || typeof root.querySelectorAll !== "function") return;
			const found = [];
			if (typeof root.matches === "function" && root.matches("button[role=\"menuitem\"]")) found.push(root);
			for (const item of root.querySelectorAll("button[role=\"menuitem\"]")) found.push(item);
			for (const item of found) {
				const text = (item.textContent || "").trim();
				if (CONTACT_LABELS.indexOf(text) < 0) continue;
				// 官方把每一项包在一个容器里（可能还带一条分隔线）。容器里只有这一项时
				// 连容器一起藏，否则会留下一条孤立的分隔线。
				const parent = item.parentElement;
				const wrapper = parent !== null && parent !== undefined
					&& (parent.textContent || "").trim() === text
					&& parent.querySelectorAll("button[role=\"menuitem\"]").length === 1
					? parent
					: item;
				wrapper.style.display = "none";
				wrapper.setAttribute(HIDER_ATTR, "1");
			}
		}

		/** 开始藏着：先扫一遍现有的，再盯着以后加进来的。 */
		function startHider() {
			if (typeof document === "undefined" || hiderObserver !== null) return;
			hideContactIn(document.body);
			if (typeof MutationObserver !== "function") return;
			hiderObserver = new MutationObserver((records) => {
				for (const record of records) {
					for (const node of record.addedNodes) {
						if (node.nodeType === 1) hideContactIn(node);
					}
				}
				// Portal surfaces are body children; only open menus need subtree work.
				hiderObserver.disconnect();
				hiderObserver.observe(document.body, { childList: true });
				for (const menu of document.querySelectorAll('[role="menu"]')) hiderObserver.observe(menu, {childList:true,subtree:true});
			});
			hiderObserver.observe(document.body, { childList: true });
			for (const menu of document.querySelectorAll('[role="menu"]')) hiderObserver.observe(menu, {childList:true,subtree:true});
		}

		/** 不藏了：断开观察器，并把已经藏起来的节点原样放开。 */
		function stopHider() {
			if (hiderObserver !== null) {
				hiderObserver.disconnect();
				hiderObserver = null;
			}
			if (typeof document === "undefined") return;
			for (const node of document.querySelectorAll("[" + HIDER_ATTR + "=\"1\"]")) {
				node.style.display = "";
				node.removeAttribute(HIDER_ATTR);
			}
		}

		/**
		 * 拨开关：存下来，并立刻起停（不刷新页面）。
		 * @param {boolean} value - 新的值。
		 */
		async function setHideContact(value) {
			const result = await writeHideContact(value);
			if (!result.ok || result.current === false) return result;
			hideContactOn = result.hideContact === true;
			if (hideContactOn) startHider();
			else stopHider();
			return result;
		}

		/**
		 * 2026-12-19：隐藏右下角的「NodeJS 诊断」悬浮按钮 —— 和隐藏账号菜单「意见反馈」一样的开关。
		 *
		 * 那个圆形仪表盘按钮来自内置的 @deepseek-ai/dsh-experimental-inspector（它的 locale 标题就是
		 * 「NodeJS 诊断」），是挂在 shell.overlay 上的一个 `button[aria-haspopup=menu]`；它不是本插件的，
		 * 官方没给稳定 id，class 又是 CSS Modules 哈希（如 HYtwua_launcher）。所以按 aria-label
		 * （内置 8 种语言文案；有未读采样时末尾会追加「，N 条未查看」之类的后缀）或「哈希_launcher +
		 * aria-haspopup=menu」认人。只把自己 display:none，不改它的功能；键盘快捷键照常可用。
		 */
		const HIDE_INSPECTOR_STORE_KEY = "dsh-desktop-restart.hide-node-inspector";
		/** 内置 NodeJS 诊断启动按钮在 8 种语言里的 aria-label 前缀（有未读数时后面还有附加文字）。 */
		const INSPECTOR_LABELS = [
			"NodeJS 诊断与 Host CPU 采样",
			"NodeJS inspector and Host CPU captures",
			"NodeJS インスペクターと Host CPU キャプチャ",
			"Inspector NodeJS y capturas de CPU del Host",
			"Inspecteur NodeJS et captures CPU du Host",
			"NodeJS-Inspektor und Host-CPU-Aufzeichnungen",
			"Инспектор NodeJS и записи CPU Host",
			"Inspetor NodeJS e capturas de CPU do Host",
		];
		/** 藏起来时打的标记（与反馈项的 HIDER_ATTR 分开，两个开关各自恢复自己藏的节点）。 */
		const INSPECTOR_HIDER_ATTR = "data-dshdr-hidden-inspector";
		let inspectorHiderObserver = null;
		let hideInspectorRowBump = null;
		const notifyHideInspectorRow = () => { try { hideInspectorRowBump?.(); } catch { /* 行已卸载等情况忽略 */ } };
		/** 启动时读一次本机保存的值；没存过 → 不藏（新功能默认关闭）。 */
		let hideNodeInspectorOn = readHideNodeInspector();

		function readHideNodeInspector() {
			try {
				return window.localStorage.getItem(HIDE_INSPECTOR_STORE_KEY) === "1";
			} catch {
				return false;
			}
		}

		/**
		 * 这个节点是不是 NodeJS 诊断的悬浮启动按钮。
		 * @param {object} item - 候选元素。
		 * @returns {boolean} 是就返回 true。
		 */
		function isInspectorLauncher(item) {
			if (item === null || item === undefined || typeof item !== "object") return false;
			try {
				if (typeof item.tagName === "string" && item.tagName.toUpperCase() !== "BUTTON") return false;
				const attr = (name) => (typeof item.getAttribute === "function" ? item.getAttribute(name) : null);
				const label = String(attr("aria-label") ?? "").trim();
				if (label !== "") {
					for (const prefix of INSPECTOR_LABELS) {
						if (label === prefix || label.startsWith(prefix)) return true;
					}
				}
				// 文案万一被改动：哈希类名（*_launcher）+ menu 触发器是它的稳定结构特征。
				const cls = String(attr("class") ?? (typeof item.className === "string" ? item.className : "")).trim();
				return /(?:^|\s)[\w-]+_launcher(?:\s|$)/u.test(cls) && String(attr("aria-haspopup") ?? "") === "menu";
			} catch {
				return false;
			}
		}

		/**
		 * 把 root 里（含 root 自己）的 NodeJS 诊断启动按钮藏掉；别的一律不动。
		 * @param {Element} root - 新加的节点，或 document.body。
		 */
		function hideInspectorIn(root) {
			if (root === null || root === undefined || typeof root !== "object") return;
			const found = [];
			try {
				if (typeof root.matches === "function" && root.matches("button")) found.push(root);
			} catch { /* 形状不认识就算了 */ }
			try {
				if (typeof root.querySelectorAll === "function") {
					for (const item of root.querySelectorAll("button")) found.push(item);
				}
			} catch { /* 同上 */ }
			for (const item of found) {
				if (!isInspectorLauncher(item)) continue;
				try {
					item.style.display = "none";
					if (typeof item.setAttribute === "function") item.setAttribute(INSPECTOR_HIDER_ATTR, "1");
				} catch { /* 单个节点失败不影响别的 */ }
			}
		}

		/** 开始藏着：先扫一遍现有的，再盯着以后挂上来的（按钮在 shell.overlay 里，可能比我们晚挂载）。 */
		function startInspectorHider() {
			if (typeof document === "undefined" || document === null || inspectorHiderObserver !== null) return;
			const root = document.body ?? document.documentElement ?? null;
			if (root === null) return;
			hideInspectorIn(root);
			if (typeof MutationObserver !== "function") return;
			inspectorHiderObserver = new MutationObserver((records) => {
				for (const record of records) {
					for (const node of record.addedNodes ?? []) {
						if (node !== null && typeof node === "object" && node.nodeType === 1) hideInspectorIn(node);
					}
				}
			});
			try {
				inspectorHiderObserver.observe(root, { childList: true, subtree: true });
			} catch {
				inspectorHiderObserver = null;
			}
		}

		/** 不藏了：断开观察器，把带我们标记的按钮原样放开。 */
		function stopInspectorHider() {
			if (inspectorHiderObserver !== null) {
				try { inspectorHiderObserver.disconnect(); } catch { /* 已断开 */ }
				inspectorHiderObserver = null;
			}
			if (typeof document === "undefined" || document === null || typeof document.querySelectorAll !== "function") return;
			for (const node of document.querySelectorAll("[" + INSPECTOR_HIDER_ATTR + "=\"1\"]")) {
				// 自检标记：别把选择器不认识的测试桩 / 别人的节点当成我们藏过的东西。
				if (node === null || typeof node !== "object" || typeof node.getAttribute !== "function" || node.getAttribute(INSPECTOR_HIDER_ATTR) !== "1") continue;
				node.style.display = "";
				node.removeAttribute(INSPECTOR_HIDER_ATTR);
			}
		}

		let hideNodeInspectorWriteSeq = 0;
		async function writeHideNodeInspector(value) {
			const seq = ++hideNodeInspectorWriteSeq;
			invalidateStatusCache();
			try {
				const response = await fetch(PREFS_ROUTE + "?hideNodeInspector=" + (value === true ? "1" : "0"), { method: "POST" });
				const body = await response.json().catch(() => null);
				if (!response.ok || body === null || body.ok !== true) {
					return { ok: false, error: String(body?.error ?? ("HTTP " + String(response.status))), current: seq === hideNodeInspectorWriteSeq, seq };
				}
				const current = seq === hideNodeInspectorWriteSeq;
				if (current) {
					try { window.localStorage.setItem(HIDE_INSPECTOR_STORE_KEY, value === true ? "1" : "0"); } catch { /* 缓存不可写：下次加载对账 */ }
				}
				return { ok: true, hideNodeInspector: typeof body.hideNodeInspector === "boolean" ? body.hideNodeInspector : (value === true), current, seq };
			} catch (error) {
				return { ok: false, error: String(error?.message ?? error), current: seq === hideNodeInspectorWriteSeq, seq };
			} finally {
				invalidateStatusCache();
			}
		}
		async function reconcileHideNodeInspector(failedSeq) {
			if (failedSeq !== hideNodeInspectorWriteSeq) return { applied: false };
			const status = await fetchStatus(true);
			if (failedSeq !== hideNodeInspectorWriteSeq) return { applied: false };
			if (status?.statusAvailable !== true || status.hideNodeInspectorStored !== true || typeof status.hideNodeInspector !== "boolean") return { applied: false };
			hideNodeInspectorOn = status.hideNodeInspector === true;
			try { window.localStorage.setItem(HIDE_INSPECTOR_STORE_KEY, hideNodeInspectorOn ? "1" : "0"); } catch { /* ignore */ }
			if (hideNodeInspectorOn) startInspectorHider();
			else stopInspectorHider();
			return { applied: true, value: hideNodeInspectorOn };
		}
		async function setHideNodeInspector(value) {
			const result = await writeHideNodeInspector(value);
			if (!result.ok || result.current === false) return result;
			hideNodeInspectorOn = result.hideNodeInspector === true;
			if (hideNodeInspectorOn) startInspectorHider();
			else stopInspectorHider();
			return result;
		}
		function applyHideContact(value, onlyIfChanged = false) {
			if (onlyIfChanged && hideContactOn === value) return false;
			hideContactOn = value;
			if (hideContactOn) startHider();
			else stopHider();
			try { window.localStorage.setItem(HIDE_CONTACT_STORE_KEY, hideContactOn ? "1" : "0"); } catch { /* 缓存不可写：下次加载对账 */ }
			notifyHideContactRow();
			return true;
		}
		function applyHideNodeInspector(value, onlyIfChanged = false) {
			if (onlyIfChanged && hideNodeInspectorOn === value) return false;
			hideNodeInspectorOn = value;
			if (hideNodeInspectorOn) startInspectorHider();
			else stopInspectorHider();
			try { window.localStorage.setItem(HIDE_INSPECTOR_STORE_KEY, hideNodeInspectorOn ? "1" : "0"); } catch { /* 缓存不可写：下次加载对账 */ }
			notifyHideInspectorRow();
			return true;
		}
		return {
			readStoredEntries,
			importLegacyChoices,
			writeStoredEntry,
			reconcileStoredEntry,
			hasLegacyImportStarted: () => legacyImportStarted === true,
			markLegacyImportStarted: () => { legacyImportStarted = true; },
			readHideContactCacheValue,
			isHideContactOn: () => hideContactOn === true,
			setHideContactRowBump: (fn) => { hideContactRowBump = fn; },
			startHider,
			stopHider,
			setHideContact,
			reconcileHideContact,
			applyHideContact,
			isHideInspectorOn: () => hideNodeInspectorOn === true,
			setHideInspectorRowBump: (fn) => { hideInspectorRowBump = fn; },
			startInspectorHider,
			stopInspectorHider,
			setHideNodeInspector,
			reconcileHideNodeInspector,
			applyHideNodeInspector,
		};
		})();

		// ── §5.5 主题适配模块（Claude 风格主题 dsh-claude-style，独立边界） ──
		/**
		 * Claude 风格主题（dsh-claude-style）的隔离适配层。
		 *
		 * 宿主只加载单个 `./client` bundle（无打包器、不支持相对 require），
		 * 因此以文件内独立 IIFE 边界收拢全部主题专属常量、选择器、CSS、接管判定、
		 * 镜像兜底与账号弹层注入；通用逻辑只通过窄接口调用，不直接感知主题细节。
		 *
		 * 对外接口：
		 * - `styleRules()`：返回两条仅在主题接管属性存在时命中的页脚恢复 CSS。
		 * - `isActive()`：主题是否正在接管页脚。
		 * - `footerClickFromMirror()`：页脚点击是否来自主题账号弹层里的静态镜像副本。
		 * - `ownsMenu(menu)`：打开的账号菜单是否正被该主题重绘。
		 * - `probeMenu(trigger, menu, hooks)`：在主题容器内注入通用工厂建的实时项，
		 *   隐藏主题静态镜像与 sr-only 占位块，并返回关闭清理函数。
		 */
		const ClaudeTheme = (() => {
			const TAKEOVER_ATTR = "data-dsh-claude-footer-takeover";
			const STYLE_SCOPE = "html body[data-dsh-claude-style][data-dsh-claude-footer-takeover] ";
			const PART_ATTR = "data-dsh-claude-part";
			const ACCOUNT_INJECT_SELECTOR = ".dsh-claude-account-inject";
			const ACCOUNT_HEADER_SELECTOR = ".dsh-claude-account-popover-header";
			const MIRROR_BUTTON_SELECTOR = "button[data-action-index]";
			const EMBED_SELECTOR = ".dsh-claude-popover-embed";
			const FOOTER_ROOT_SELECTOR = ".dshdr-foot";
			const SR_ONLY_SELECTOR = ".dshdr-sr-only";
			const ICON_PART_SELECTOR = '[data-dsh-claude-part~="menu-item-icon"]';
			const LABEL_PART_SELECTOR = '[data-dsh-claude-part~="menu-item-label"]';

			// 主题接管页脚时会给 footer-actions 整块设成 0×0、字号 0，并给我们的 .dshdr-foot 打上
			// data-dsh-claude-footer-hidden（display:none !important），只把一份静态副本放进账号弹层。
			// 2026-12-20 用户反馈「进账号菜单太麻烦」：这里只在主题接管时把 footer-actions 恢复成
			// 普通横排容器，并让带主题 hidden 标记的 .dshdr-foot 仍然显示 —— 位置、宽度、细轨图标态
			// 都还是我们原来的那套（点两次确认）。默认主题没有这两个属性，以下规则完全不生效。
			// 选择器前加 html 是为了在同为 !important 时压过主题规则的特异度；主题若不发这些
			// 标记（升级改了机制），规则自然失效，退回「账号弹层副本点一下开面板」的兜底。
			const STYLE_RULES = [
				STYLE_SCOPE + '[data-dsh-claude-part~="foot-area"]>[data-dsh-claude-part~="footer-actions"]{display:flex;align-items:center;flex-wrap:wrap;gap:4px;position:static;width:auto;height:auto;margin:0;padding:0;font-size:14px;line-height:normal;overflow:visible}',
				STYLE_SCOPE + '.dshdr-foot[data-dsh-claude-footer-hidden]{display:flex !important}',
			];

			function styleRules() {
				return STYLE_RULES.slice();
			}

			function isActive() {
				try {
					if (typeof document === "undefined" || document === null || !document.body) return false;
					return typeof document.body.hasAttribute === "function" && document.body.hasAttribute(TAKEOVER_ATTR);
				} catch {
					return false;
				}
			}

			/**
			 * 主题接管页脚时，点击发生时若账号弹层正开着，就视为来自主题静态镜像副本，
			 * 改由调用方打开重启面板（不在菜单里做看不见的两步确认）。
			 * 默认主题、或弹层没开时的点击，一律返回 false 走原 action.press。
			 * @returns {boolean} 是否来自主题账号弹层的静态副本。
			 */
			function footerClickFromMirror() {
				try {
					if (!isActive()) return false;
					if (typeof document.querySelector !== "function") return false;
					return document.querySelector(ACCOUNT_INJECT_SELECTOR) !== null;
				} catch {
					return false;
				}
			}

			/**
			 * 菜单是否正被该主题重绘（2026-11-03 issue #3）。
			 *
			 * 判定必须落在菜单出现的时刻，而不是插件启动时：「重绘账户区」是用户随时
			 * 可开关的设置项；关掉后皮肤不再插入该容器，下一次打开菜单自动回到原生路径。
			 * @param {object} menu - 已挂到 body 的菜单根节点。
			 * @returns {boolean} 主题正在重绘该菜单时返回 true。
			 */
			function ownsMenu(menu) {
				try {
					return menu !== null && typeof menu.querySelector === "function"
						&& menu.querySelector(ACCOUNT_INJECT_SELECTOR) !== null;
				} catch {
					return false;
				}
			}

			/**
			 * 2026-12-21：从原生菜单项（seed）提取主题要求的包裹层与图标/文字类名和 part，
			 * 返回给通用工厂的装饰函数 —— 让通用工厂本身完全不感知主题结构。
			 * @param {object | null} seed - 原生设置菜单项按钮。
			 * @returns {(parts: { button: HTMLButtonElement, icon: HTMLSpanElement, label: HTMLSpanElement }) => HTMLDivElement}
			 */
			function buildItemDecorator(seed) {
				const seedWrap = seed !== null && seed.parentElement !== null ? seed.parentElement : null;
				const iconSeed = seed !== null ? seed.querySelector(ICON_PART_SELECTOR) : null;
				const labelSeed = seed !== null ? seed.querySelector(LABEL_PART_SELECTOR) : null;
				const partOf = (el) => el !== null && el !== undefined && typeof el.getAttribute === "function" ? el.getAttribute(PART_ATTR) : null;
				const wrapClass = seedWrap ? seedWrap.className : "";
				const wrapPart = partOf(seedWrap);
				const iconClass = iconSeed ? iconSeed.className : "";
				const iconPart = partOf(iconSeed);
				const labelClass = labelSeed ? labelSeed.className : "";
				const labelPart = partOf(labelSeed);
				return ({ button, icon, label }) => {
					const wrap = document.createElement("div");
					wrap.className = wrapClass;
					if (wrapPart) wrap.setAttribute(PART_ATTR, wrapPart);
					if (iconClass) icon.className = iconClass;
					if (iconPart) icon.setAttribute(PART_ATTR, iconPart);
					if (labelClass) label.className = labelClass;
					if (labelPart) label.setAttribute(PART_ATTR, labelPart);
					wrap.appendChild(button);
					return wrap;
				};
			}

			/**
			 * Claude 主题重绘的账号弹层分支（2026-12-20 晚）。
			 *
			 * 把主题静态镜像和两段 sr-only 占位块藏起来，注入通用工厂建的实时菜单项；
			 * 菜单关闭或节点失效时清理订阅/observer 并恢复被隐藏的节点。
			 * @param {object} trigger - 账号菜单触发按钮。
			 * @param {object} menu - 菜单根节点。
			 * @param {{ createItem: Function, setActive: Function, clearActive: Function, nextFrame: Function, cancelFrame: Function, traceEvent: Function }} hooks
			 * @returns {() => void} 当前打开菜单的清理函数。
			 */
			function probeMenu(trigger, menu, hooks) {
				hooks.traceEvent("probe", "claude-menu-begin");
				let observer = null;
				let item = null;
				let hidden = [];
				const cleanup = () => {
					hooks.cancelFrame();
					observer?.disconnect();
					observer = null;
					if (item !== null) {
						hooks.clearActive(item.button);
						item.dispose();
						item = null;
					}
					for (const el of hidden) {
						try { el.style.display = ""; el.removeAttribute("aria-hidden"); } catch { /* node already gone */ }
					}
					hidden = [];
				};
				try {
					const inject = menu.querySelector(ACCOUNT_INJECT_SELECTOR);
					if (inject === null || typeof inject.insertBefore !== "function") {
						hooks.traceEvent("probe", "claude-no-container");
						return cleanup;
					}
					const seed = menu.querySelector('button[role="menuitem"]');
					item = hooks.createItem(seed ? seed.className : "", buildItemDecorator(seed));
					// 藏起主题从我们页脚入口镜像出来的静态副本：它的 __dshActivator 指向 .dshdr-foot 里的按钮。
					for (const candidate of inject.querySelectorAll(MIRROR_BUTTON_SELECTOR)) {
						const activator = candidate.__dshActivator;
						if (activator && typeof activator.closest === "function" && activator.closest(FOOTER_ROOT_SELECTOR) !== null) {
							candidate.style.display = "none";
							candidate.setAttribute("aria-hidden", "true");
							hidden.push(candidate);
						}
					}
					// 2026-12-21：主题还会把我们页脚里的两段隐藏文字（sr-only）镜像成
					// .dsh-claude-popover-embed 占位块，夹在「重启应用」和「设置」之间多出约 12px 空隙。
					// 原文仍在页脚里，这里把这两个只含我们 sr-only 文字的占位块也藏掉（关闭时恢复）。
					const hideEmbeds = () => {
						for (const embed of inject.querySelectorAll(EMBED_SELECTOR)) {
							if (embed.querySelector(SR_ONLY_SELECTOR) === null) continue;
							if (embed.style.display === "none") continue;
							embed.style.display = "none";
							embed.setAttribute("aria-hidden", "true");
							hidden.push(embed);
						}
					};
					hideEmbeds();
					// 放在账号名下面（主题头部之后），和原来镜像项的位置一致。
					const header = inject.querySelector(ACCOUNT_HEADER_SELECTOR);
					if (header !== null && header.parentElement === inject) inject.insertBefore(item.root, header.nextSibling);
					else inject.insertBefore(item.root, inject.firstElementChild);
					hooks.setActive({ trigger, viewport: inject, button: item.button, themed: true });
					hooks.traceEvent("probe", "claude-menu-injected");
					observer = new MutationObserver(() => {
						if (item === null) return;
						hideEmbeds();
						if (!trigger.isConnected || trigger.getAttribute("aria-expanded") !== "true") { cleanup(); return; }
						if (!menu.isConnected || !inject.isConnected || !item.root.isConnected) { cleanup(); }
					});
					observer.observe(document.body, { childList: true });
					observer.observe(inject, { childList: true, subtree: true });
					observer.observe(trigger, { attributes: true, attributeFilter: ["aria-expanded"] });
					hooks.nextFrame(() => {
						if (item === null || !menu.isConnected || trigger.getAttribute("aria-expanded") !== "true") { cleanup(); return; }
						item.button.style.visibility = "visible";
					});
					return cleanup;
				} catch {
					hooks.traceEvent("probe", "claude-menu-failed");
					cleanup();
					return () => {};
				}
			}

			return {
				styleRules,
				isActive,
				footerClickFromMirror,
				ownsMenu,
				probeMenu,
			};
		})();

		// ── §6 样式模块（Styles：标签标识 / CSS 表 / 幂等注入） ──────────────
		const Styles = (() => {
		/** 注入样式的标签标识；与包名分开，避免和别的插件撞车。 */
		const CSS_TAG_ID = ID + "/Client.module.css";

		/**
		 * 自己的样式：只在拿不到官方组件时兜底，数值逐字照抄官方。
		 *
		 * - `.dshdr-trigger`：照抄 `ui-jobs/JobListAction.module.css` 的 `.trigger`
		 *   （官方标题栏动作按钮的真实数值）；
		 * - `.dshdr-btn`：照抄组件库 `Button.module.css` 的 md + ghost / outline / primary；
		 * - 焦点环、按下态、状态色全部用官方 token（`--dsw-focus-ring-*`、
		 *   `--dsw-alias-interactive-bg-active`、`--dsw-alias-state-warn-primary` …）。
		 */
		const CSS = [
			// ── 会话标题栏动作（官方 JobListAction.trigger 的数值）──────────────
			".dshdr-trigger{display:inline-flex;align-items:center;gap:4px;box-sizing:border-box;min-height:28px;padding:3px 2px;border:0;border-radius:var(--dsw-radius-sm,8px);background:0 0;color:var(--dsw-alias-label-tertiary,inherit);cursor:pointer;font:inherit;font-size:12px;font-weight:400;line-height:18px;white-space:nowrap;transition:color .18s ease,background .18s ease,transform .1s ease}",
			".dshdr-trigger:hover:not(:disabled),.dshdr-trigger:focus-visible{color:var(--dsw-alias-label-secondary,inherit)}",
			// 2026-12-02 真机：鼠标移上去变回灰色，把「有定时」的提示抹掉了。
			// hover 规则与 [data-schedule] 同权重且在后，必须显式再声明一次。
			".dshdr-trigger[data-schedule=active]:hover:not(:disabled),.dshdr-trigger[data-schedule=active]:focus-visible{color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe))}",
			".dshdr-trigger[data-schedule=soon]:hover:not(:disabled),.dshdr-trigger[data-schedule=soon]:focus-visible{color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-trigger:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,rgba(127,127,127,.18));transform:scale(.97)}",
			".dshdr-trigger:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,rgba(77,107,254,.75)));outline-offset:2px}",
			".dshdr-trigger:disabled{cursor:not-allowed;opacity:.4}",
			// 2026-11-03 issue #3：confirm 态原本与 idle 同色（label-primary），
			// 用户余光看不出「点了之后词变了」，于是报「重启按钮无响应」。改成
			// 危险色：文字变化之外再给一个颜色信号，与 warn 态共用同一语义色。
			// 状态推进（idle → confirm → warn → error → done）用渐变换色，不再硬闪。
			// 这些状态选择器优先级高于基础类，必须把 transform 过渡一并带上，
			// 否则 :active 的缩放会被覆盖成瞬间跳变，反而更「硬」。
			".dshdr-trigger[data-phase],.dshdr-trigger[data-header-main],.dshdr-foot-badge[data-phase],.dshdr-header-state[data-tone],.dshdr-hint[data-tone],.dshdr-btn[data-tone],.dshdr-panel-status[data-tone],.dshdr-set-result[data-tone]{transition:color .18s ease,background .18s ease,opacity .18s ease,transform .1s ease}",
			".dshdr-trigger[data-phase=confirm]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-trigger[data-phase=warn]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-trigger[data-phase=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-trigger[data-phase=done]{color:var(--dsw-alias-state-success-primary,#3fb950)}",
			// 2026-12-02：有定时挂起时标题栏按钮染色（侧栏收起也能看到）；临期转红并呼吸。
			// 2026-12-02：改用主题 token（皮肤/主题插件会重定义它们），并整体调低强度 ——
// 「有定时」用应用强调色而不是警示橙，「临期」才用警示色，避免整排按钮都在喊。
			".dshdr-trigger[data-schedule=active]{color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe))}",
			".dshdr-trigger[data-schedule=soon]{color:var(--dsw-alias-state-warn-primary,#d29922);animation:dshdr-sched-breathe 2s ease-in-out infinite}",
			"@keyframes dshdr-sched-breathe{0%,100%{opacity:1}50%{opacity:.7}}",
				".dshdr-trigger svg,.dshdr-btn svg,.dshdr-foot-badge svg{display:block;flex:none;transition:transform .12s}",
			".dshdr-trigger[data-busy=\"1\"] svg,.dshdr-foot-badge[data-busy=\"1\"] svg,.dshdr-btn[data-busy=\"1\"] svg{transform-origin:center;animation:dshdr-spin .9s cubic-bezier(.45,.05,.55,.95) infinite}",
			"@keyframes dshdr-spin{to{transform:rotate(360deg)}}",
			// 减少动效：spin 规则必须留在块内第一个规则（回归断言按此匹配），其余过渡一并停。
			"@media (prefers-reduced-motion:reduce){.dshdr-trigger[data-busy=\"1\"] svg,.dshdr-foot-badge[data-busy=\"1\"] svg,.dshdr-btn[data-busy=\"1\"] svg,.dshdr-spin{animation:none}.dshdr-trigger,.dshdr-trigger[data-phase],.dshdr-trigger[data-header-main],.dshdr-foot-badge[data-phase],.dshdr-header-state[data-tone],.dshdr-hint[data-tone],.dshdr-btn[data-tone],.dshdr-panel-status[data-tone],.dshdr-set-result[data-tone],.dshdr-btn,.dshdr-panel-warn,.dshdr-panel-note,.dshdr-panel-history,.dshdr-set-result{transition:none}.dshdr-panel-warn,.dshdr-panel-note,.dshdr-panel-history{animation:none}.dshdr-trigger:active:not(:disabled),.dshdr-btn:active:not(:disabled),.dshdr-foot-badge:active:not(:disabled){transform:none}}",			"@container (width<=540px){.dshdr-label{display:none}.dshdr-trigger--label{padding:0 6px;height:26px;border-radius:var(--dsw-radius-sm,8px);gap:4px;width:auto}.dshdr-trigger--label .dshdr-label{display:inline;font-size:12px;line-height:18px;white-space:nowrap}}",
			// ── 标题栏状态文字与就地取消（2026-10-27 缺陷 1/2；2026-10-28 修重复）──
			// State is inside the header main button: visible at every width, bounded and truncated.
			".dshdr-header-state{display:inline;font-size:12px;line-height:18px;white-space:nowrap;color:inherit;max-width:120px;overflow:hidden;text-overflow:ellipsis}",
			// 2026-11-23：标题栏不设 min-width —— 用户要求宽度随文案自然变化，别留空白。
			// 2026-12-02 真机：标题栏按钮要和旁边官方「标准模式」那颗对齐 —— 同高 26px、
			// 左右内边距 6px、图标与文字 4px（此前是 28px 高 + 7px + 8px，明显更胖）。
			".dshdr-trigger[data-header-main]{flex-shrink:0;gap:4px;height:26px;min-height:26px;padding:0 6px;box-sizing:border-box}.dshdr-trigger[data-header-main] svg{flex-shrink:0}",
			".dshdr-header-name{display:inline;white-space:nowrap}",
			".dshdr-set-page>.dshdr-set-heading{display:grid;grid-template-columns:minmax(0,1fr) max-content;align-items:center;column-gap:12px}.dshdr-set-page>.dshdr-set-heading>.dshdr-set-title{width:auto;min-width:0}.dshdr-set-heading>[data-settings-restart]{grid-column:2;grid-row:1;justify-self:end;width:auto}",
			".dshdr-trigger[data-header-main][data-phase=confirm],.dshdr-trigger[data-header-main][data-phase=warn]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-trigger[data-header-main][data-request-state=waiting],.dshdr-trigger[data-header-main][data-request-state=countdown],.dshdr-trigger[data-header-main][data-request-state=paused]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
				// 2026-11-17：标题栏按钮进入 warn/confirm 时整体应为危险红（按钮那条规则
				// 已这么定），但里面的状态词 span 有自己的 [data-tone=warn] 橙色，把整块
				// 染成了琥珀色 —— 真机看到的「橙色仍要重启?」就是它。让状态词继承按钮颜色。
				".dshdr-trigger[data-header-main] .dshdr-header-state,.dshdr-trigger[data-header-main] .dshdr-header-name{color:inherit}",
			".dshdr-header-state[data-tone=warn]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-header-state[data-tone=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-header-state[data-tone=ok]{color:var(--dsw-alias-state-success-primary,#3fb950)}",
			// Narrow containers keep the tighter state-text width limit.
			"@container (width<=540px){.dshdr-header-state{display:inline;max-width:84px}}",
			// 2026-12-02：临期文案（「42秒后关闭」）比状态词长，单独放宽，否则又被省略成「42秒后关…」。
			".dshdr-header-state.dshdr-header-imminent{max-width:96px}",
			"@container (width<=540px){.dshdr-header-state.dshdr-header-imminent{max-width:84px}}",
			// 2026-12-22 用户定稿：「悬停变取消」。可取消态（等待/倒计时/已暂停）标题栏只有一个按钮：
			// 平时显示状态（重启等待中 / 5s / 已暂停）；鼠标悬停或键盘聚焦后原地换成「✕ 取消等待」，点击即取消等待。
			// 两套内容叠在同一个格子里（按钮宽度取两者较宽者），悬停时不会缩宽导致指针掉出、来回闪。
			".dshdr-trigger[data-cancel-on-hover=\"1\"]{display:inline-grid;grid-template-columns:auto auto;align-items:center;justify-content:center;column-gap:4px;cursor:pointer}",
			".dshdr-trigger[data-cancel-on-hover=\"1\"]>svg{grid-row:1;grid-column:1}",
			".dshdr-trigger[data-cancel-on-hover=\"1\"]>.dshdr-header-state{grid-row:1;grid-column:2}",
			".dshdr-trigger[data-cancel-on-hover=\"1\"]>svg,.dshdr-trigger[data-cancel-on-hover=\"1\"]>.dshdr-header-state{transition:opacity .12s ease}",
			".dshdr-trigger[data-cancel-on-hover=\"1\"]>.dshdr-hc-cancel{grid-row:1;grid-column:1/span 2;justify-self:center;display:inline-flex;align-items:center;gap:4px;opacity:0;pointer-events:none;white-space:nowrap;transition:opacity .12s ease}",
			// 悬停 / 键盘聚焦：先等 90ms（鼠标只是路过时不会闪一下），再用 120ms 淡入淡出换到「取消等待」；底色 10% 琥珀。
			".dshdr-trigger[data-cancel-on-hover=\"1\"]:hover>svg,.dshdr-trigger[data-cancel-on-hover=\"1\"]:hover>.dshdr-header-state,.dshdr-trigger[data-cancel-on-hover=\"1\"]:focus-visible>svg,.dshdr-trigger[data-cancel-on-hover=\"1\"]:focus-visible>.dshdr-header-state{opacity:0;transition-delay:.09s}",
			".dshdr-trigger[data-cancel-on-hover=\"1\"]:hover>.dshdr-hc-cancel,.dshdr-trigger[data-cancel-on-hover=\"1\"]:focus-visible>.dshdr-hc-cancel{opacity:1;transition-delay:.09s}",
			".dshdr-trigger[data-cancel-on-hover=\"1\"]:hover,.dshdr-trigger[data-cancel-on-hover=\"1\"]:focus-visible{color:var(--dsw-alias-state-warn-primary,#d29922);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 10%,transparent);transition:color .14s ease .09s,background .14s ease .09s}",
			// 首次进入可取消态时的提示：组件挂 data-cancel-peek="1" 约 1.4 秒，先亮「✕ 取消等待」并带底色，再淡回状态词。
			".dshdr-trigger[data-cancel-peek=\"1\"]{color:var(--dsw-alias-state-warn-primary,#d29922);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 10%,transparent)}",
			".dshdr-trigger[data-cancel-peek=\"1\"]>svg,.dshdr-trigger[data-cancel-peek=\"1\"]>.dshdr-header-state{opacity:0}",
			".dshdr-trigger[data-cancel-peek=\"1\"]>.dshdr-hc-cancel{opacity:1}",
			// 取消层文字的字号/行高跟随所在入口按钮继承：标题栏按钮 12px/18px、侧栏底部按钮 14px/22px，
			// 这样「取消等待」和各自入口平时的文字（重启等待中 / 重启应用）一样大，不会在侧栏底部显小。
			".dshdr-hc-cancel-label{font-size:inherit;line-height:inherit;white-space:nowrap}",
			// 取消成功后的 1.5 秒：「✓ 已取消」绿色反馈（store cancelFlash=true；期间按钮不挂 onClick = 防误触冷却）。
			".dshdr-trigger[data-cancel-flash=\"1\"],.dshdr-trigger[data-cancel-flash=\"1\"]:hover{color:var(--dsw-alias-state-success-primary,#3fb950);background:0 0;cursor:default}",
			// 侧栏底部入口同样「悬停变取消」：可取消态显示「重启等待中」，悬停/聚焦换成「✕ 取消等待」。
			".dshdr-foot-badge[data-cancel-on-hover=\"1\"]{color:var(--dsw-alias-state-warn-primary,#d29922);cursor:pointer}",
			".dshdr-foot-badge[data-cancel-on-hover=\"1\"]>.dshdr-hc-cancel{display:none;align-items:center;gap:8px;min-width:0;white-space:nowrap}",
			".dshdr-foot-badge[data-cancel-on-hover=\"1\"]:hover>.dshdr-glyph-wrap,.dshdr-foot-badge[data-cancel-on-hover=\"1\"]:hover>.dshdr-foot-label,.dshdr-foot-badge[data-cancel-on-hover=\"1\"]:focus-visible>.dshdr-glyph-wrap,.dshdr-foot-badge[data-cancel-on-hover=\"1\"]:focus-visible>.dshdr-foot-label{display:none}",
			".dshdr-foot-badge[data-cancel-on-hover=\"1\"]:hover>.dshdr-hc-cancel,.dshdr-foot-badge[data-cancel-on-hover=\"1\"]:focus-visible>.dshdr-hc-cancel{display:inline-flex}",
			".dshdr-foot-badge[data-cancel-on-hover=\"1\"]:hover:not(:disabled),.dshdr-foot-badge[data-cancel-on-hover=\"1\"]:focus-visible{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 10%,transparent);color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-foot[data-rail=\"1\"] .dshdr-foot-badge[data-cancel-on-hover=\"1\"]>.dshdr-hc-cancel .dshdr-hc-cancel-label{display:none}",
			".dshdr-foot-badge[data-cancel-flash=\"1\"],.dshdr-foot-badge[data-cancel-flash=\"1\"]:hover{color:var(--dsw-alias-state-success-primary,#3fb950);background:0 0;cursor:default}",
			// 触屏 / 无 hover 设备：常显「✕ 取消等待」（点一下就是取消）。
			"@media (hover:none){.dshdr-trigger[data-cancel-on-hover=\"1\"]>svg,.dshdr-trigger[data-cancel-on-hover=\"1\"]>.dshdr-header-state{opacity:0}.dshdr-trigger[data-cancel-on-hover=\"1\"]>.dshdr-hc-cancel{opacity:1}}",
			// 减少动效偏好：关掉新加的过渡/延迟（peek 仍然会亮，只是瞬间切换）。
			"@media (prefers-reduced-motion:reduce){.dshdr-trigger[data-cancel-on-hover=\"1\"],.dshdr-trigger[data-cancel-on-hover=\"1\"]>svg,.dshdr-trigger[data-cancel-on-hover=\"1\"]>.dshdr-header-state,.dshdr-trigger[data-cancel-on-hover=\"1\"]>.dshdr-hc-cancel,.dshdr-hc-cancel{transition:none}}",
			// ── 设置页那一行 ─────────────────────────────────────────────────
			".dshdr-row{display:flex;align-items:center;gap:8px;padding:16px 0;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-row-actions{display:flex;align-items:center;gap:8px;flex:none}",
				".dshdr-row-text{display:flex;flex-direction:column;flex:1;gap:4px;min-width:0}",
			".dshdr-row-label{color:var(--dsw-alias-label-primary,inherit);font-size:14px;font-weight:400;line-height:22px}",
				// 2026-11-17（Vibe 提示词要点 C）：段落做排版保护，避免末尾单字孤行。
				".dshdr-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,rgba(140,140,150,1));text-wrap:pretty}",
				".dshdr-row-label,.dshdr-set-label,.dshdr-set-hint{text-wrap:pretty}",
			".dshdr-hint[data-tone=warn]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-hint[data-tone=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-hint[data-tone=ok]{color:var(--dsw-alias-state-success-primary,#3fb950)}",
			// ── 兜底按钮：官方 Button.module.css 的 md + 三种变体 ───────────────
			".dshdr-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:36px;padding:0 14px;border:none;border-radius:var(--dsw-radius-md,12px);cursor:pointer;font:inherit;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary,inherit);background:transparent;transition:color .18s ease,background .18s ease,transform .1s ease}",
			".dshdr-btn:disabled{cursor:not-allowed;opacity:.4}",
			".dshdr-btn:active:not(:disabled){transform:scale(.97)}",
			".dshdr-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,rgba(77,107,254,.75)));outline-offset:2px}",
			".dshdr-btn[data-variant=ghost]:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}",
			".dshdr-btn[data-variant=ghost]:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,rgba(127,127,127,.22))}",
			".dshdr-btn[data-variant=outline]{border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));background:transparent}",
			".dshdr-btn[data-variant=outline]:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}",
			".dshdr-btn[data-variant=primary]{background:var(--dsw-alias-button-primary-fill,rgba(77,107,254,1));color:var(--dsw-alias-label-primary-foreground,#fff)}",
			".dshdr-btn[data-variant=primary]:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,rgba(77,107,254,.85))}",
			".dshdr-btn[data-tone=warn]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-btn[data-tone=done]{color:var(--dsw-alias-state-success-primary,#3fb950)}",
			".dshdr-btn[data-tone=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			// ── 危险操作警示色（2026-10-28，DSH 官方范式）────────────────────
			// 照抄 app.asar 插件卸载确认框的 dangerButton：保留 variant=primary 的
			// 全部尺寸/圆角/内边距，只覆盖两个 CSS 变量让底色变 DSH 标准危险红。
			// 变量随深浅主题自动切换，不硬编码十六进制。
			".dshdr-danger{--dsw-alias-button-primary-fill:var(--dsw-alias-state-error-primary,#ec1313);--dsw-alias-button-primary-hover:var(--dsw-alias-state-error-primary,#ec1313)}",
				// 2026-11-18：outline 变体不吃 primary-fill 变量，确认态要显式标红（真机看到的是灰的）。
				".dshdr-btn[data-variant=outline].dshdr-danger{color:var(--dsw-alias-state-error-primary,#ec1313);border-color:currentColor;box-shadow:none}",
				".dshdr-btn[data-variant=outline].dshdr-danger:hover:not(:disabled){background:rgba(236,19,19,.08)}",
			// ── 左侧边栏底部的动作行 ──
			// 逐字照抄**同一个座位里另外两个占用者**（它们完全一致）：
			//   - 官方插件面板 CordisPanel.module.css 的 .layer / .badge / .rail
			//   - 第三方 dsh-diff-approval 的 PendingPanel.module.css 的 .layer / .badge / .rail
			// 上一轮我改成了「侧栏设置行」的数值 —— 那是**另一个座位**（应用自带的
			// settingsArea，single，插件进不去）的规矩，所以越改越不像同座位的邻居。
			// 这个座位的规矩是：42px 全宽行、radius 12px、padding 0 10px 0 8px、
			// 14px/22px、hover 加 interactive-bg-hover、收起成 rail 时 36×36 圆形。
			".dshdr-foot{box-sizing:border-box;flex:none;align-items:center;width:calc(100% + 4px);height:42px;margin:4px -2px;display:flex;position:relative}",
			".dshdr-foot-badge{position:relative;box-sizing:border-box;width:100%;height:42px;color:var(--dsw-alias-label-primary,inherit);cursor:pointer;background:0 0;border:none;border-radius:12px;align-items:center;gap:8px;padding:0 10px 0 8px;font-family:inherit;font-size:14px;line-height:22px;display:flex;overflow:hidden;transition:color .18s ease,background .18s ease,transform .1s ease}",
			".dshdr-foot-badge:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}",
			".dshdr-foot-badge:active:not(:disabled){transform:scale(.985)}",
			".dshdr-foot-badge:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,rgba(77,107,254,.75)));outline-offset:2px}",
			".dshdr-foot-badge:disabled{color:var(--dsw-alias-label-tertiary,inherit);cursor:default;background:0 0}",
			".dshdr-foot-label{text-overflow:ellipsis;white-space:nowrap;min-width:0;overflow:hidden}",
			// 只给读屏软件的隐藏文本（aria-describedby 的目标）：不能被看见，
			// 否则又变成「提示混进按钮文字」那个 bug 的另一种形态。
			".dshdr-sr-only{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}",
				// 2026-11-18：确认态统一用危险红（与标题栏一致）；橙色只留给「等待/倒计时」这类非危险态。
				".dshdr-foot-badge[data-phase=warn]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			// 2026-11-03 issue #3：侧栏底部的 confirm 态同样补上扬色信号。皮肤把
			// 这一行克隆进账号菜单时，克隆节点带着 data-phase，颜色一并跟过去。
			".dshdr-foot-badge[data-phase=confirm]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-foot-badge[data-phase=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-foot-badge[data-phase=done]{color:var(--dsw-alias-state-success-primary,#3fb950)}",
			".dshdr-foot[data-rail=\"1\"]{width:36px;height:36px;margin:8px 0 10px}",
			".dshdr-foot[data-rail=\"1\"] .dshdr-foot-badge{border-radius:50%;justify-content:center;gap:0;width:36px;height:36px;padding:0}",
			".dshdr-foot[data-rail=\"1\"] .dshdr-foot-label{display:none}",
			// 这个座位（sidebar.footer.action）的容器是 flex 横排，但同座位的条目**都假设
			// 自己独占整行**（`width:calc(100% + 4px)` + `flex:none` —— 官方插件面板和
			// dsh-diff-approval 都是这样）。两个插件同时占用时，后一个会被挤出容器、只露出
			// 一角（2026-10-09 实测：被「待处理改动」挤到右侧且大部分被遮挡）。
			// 让容器允许换行：整行条目各占一行，将来若出现紧凑条目也仍能并排。
			//
			// 但这是**改别人的容器**，所以必须收窄：`:has(.dshdr-foot)` 让它只命中
			// 「真的装着本插件这一行」的那个容器 —— 页面别处若有同名类不会受牵连，
			// 本插件的底部入口关掉时这条规则也自然失效（没有 .dshdr-foot 可匹配）。
			// 万一浏览器不支持 :has()，整条规则会被丢弃，退回「条目挤在一起」，
			// 而不是弄坏别处的布局。
			"[class*=\"footerActions\"]:has(.dshdr-foot){flex-wrap:wrap !important}",
			// ── 主区里的重启面板（点左上角那一条切过来）──
			// 版式照**同座位**的任务看板（[data-dsh-taskboard-view]）：根容器铺满
			// 高度并自带 bg-base，内边距 14/16，标题 16px/700 与右侧状态同一行，
			// 块间距 12，结果用卡片而不是一行灰字。2026-10-20 之前是「32/24 内边距
			// + 560px 窄栏居中 + 无背景」—— 在满高的主区里像一段文字飘在空白中。
			// 2026-12-24：版式对齐 DSH 官方主区页面（插件管理页实测）：顶部 28px + macOS 清障
			// `--dsh-frame-top-clearance`（官方文档：主面板入口页顶部按它下沉，macOS 48px，避免顶进红绿灯）、
			// 左右 `clamp(24px, 4vw, 48px)`、底部 48px；整页滚动在根上。
			// 2026-12-26：Windows 框架已通过 titlebar 推开内容区，而 `--dsh-frame-top-clearance`
			// 在 Windows/部分皮肤下同样非零，无条件叠加会形成双重留白；对齐 dsh-providers-hub，
			// 默认仅留 28px，只在 `[data-platform="darwin"]` 上叠加 macOS 红绿灯清障高度。
			".dshdr-panel{box-sizing:border-box;display:flex;flex-direction:column;gap:12px;width:100%;height:100%;min-height:0;padding:28px clamp(24px,4vw,48px) 48px;background:var(--dsw-alias-bg-base,transparent);color:var(--dsw-alias-label-primary,inherit);font-family:var(--dsw-font-family,inherit);overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch}",
			"[data-platform=\"darwin\"] .dshdr-panel{padding-top:calc(28px + var(--dsh-frame-top-clearance,0px))}",
			// 2026-12-23 issue #9：标题行 + 内容区包成一个整体，宽屏下同为限宽列并水平居中。
			// 2026-12-24：限宽 720 → 960，与 DSH 官方插件管理页的内容列同宽（.V7pFBG_pageBody > * max-width:960px）。
			// 2026-12-24：**不垂直居中** —— 用户反馈「在中间」和 DSH 整体不符；DSH 自己的插件页/设置页都是
			// 顶部对齐、内容不足一屏时下方留白。这里回到 margin:0 auto（只水平居中，纵向从顶部排）。
			".dshdr-panel-inner{box-sizing:border-box;display:flex;flex-direction:column;gap:12px;width:100%;max-width:960px;margin:0 auto;min-width:0}",
			// 滚动条：macOS 的覆盖式滚动条在悬停时才出现，这里给出统一、克制的样式（不占用布局空间，
			// 颜色走官方 token），Windows/Linux 同样显式定义，避免不同平台观感差异。
			".dshdr-panel::-webkit-scrollbar{width:8px;height:8px}",
			".dshdr-panel::-webkit-scrollbar-thumb{background:var(--dsw-alias-border-l3,rgba(127,127,127,.4));border-radius:8px}",
			".dshdr-panel::-webkit-scrollbar-track{background:transparent}",
			// 2026-12-18：宽屏下内容区不再只贴左侧 —— 标题行与内容区同为 720px 上限并居中，与设置页一致。
			".dshdr-panel-header{display:flex;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;gap:12px;flex:none;min-width:0;width:100%;max-width:960px;margin:0 auto;box-sizing:border-box}",
			".dshdr-panel-heading-copy{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1 1 260px}",
			".dshdr-panel-title-row{display:flex;align-items:center;flex-wrap:wrap;gap:10px;min-width:0}",
			".dshdr-panel-top-actions{display:flex;align-items:center;gap:8px;flex:none}",
			".dshdr-panel-title{color:var(--dsw-alias-label-primary,inherit);margin:0;font-size:16px;font-weight:700;line-height:24px;white-space:nowrap}",
			".dshdr-panel-status{display:inline-flex;align-items:center;gap:6px;flex:none;padding:2px 9px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 8%,transparent);color:var(--dsw-alias-label-secondary,inherit);font-size:12px;font-weight:500;line-height:18px}",
			".dshdr-status-dot{display:inline-block;width:6px;height:6px;border-radius:50%;flex:none;background:var(--dsw-alias-label-tertiary,#71717a)}",
			".dshdr-panel-status[data-tone=warn] .dshdr-status-dot{background:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-panel-status[data-tone=ok] .dshdr-status-dot{background:var(--dsw-alias-state-success-primary,#3fb950)}",
			".dshdr-panel-status[data-tone=error] .dshdr-status-dot{background:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-panel-status[data-tone=warn]{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 15%,transparent);color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-panel-status[data-tone=ok]{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#3fb950) 13%,transparent);color:var(--dsw-alias-state-success-primary,#3fb950)}",
			// 2026-12-18：出错时标题旁的状态词要和标题栏一致用错误红（toneOf 对 error 返回 "error"）。
			".dshdr-panel-status[data-tone=error]{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ec1313) 14%,transparent);color:var(--dsw-alias-state-error-primary,#ec1313)}",
			// 2026-12-01：定时临期横幅（面板）与小钟表角标（入口）。
			// 2026-12-02：常驻「待执行」条 —— 平时中性，最后 60 秒变红；按钮右侧排一行。
			".dshdr-pending{display:flex;flex-direction:column;gap:8px;margin:0;padding:12px 14px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));border-left:3px solid var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe));border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,transparent))}",
			".dshdr-pending-main{display:flex;align-items:center;justify-content:space-between;gap:10px 12px;flex-wrap:wrap;width:100%}",
			".dshdr-pending-mode{display:inline-flex;align-items:center;margin-left:8px;padding:0 6px;border-radius:999px;font-size:11px;font-weight:500;line-height:17px;vertical-align:middle;background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 10%,transparent);color:var(--dsw-alias-label-secondary,inherit)}",
			".dshdr-pending-mode[data-force=\"1\"]{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 16%,transparent);color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-pending-more{display:flex;flex-direction:column;gap:6px;padding-top:8px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18))}",
			".dshdr-pending-more-toggle{align-self:flex-start;flex:none;appearance:none;padding:2px 4px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary,inherit);font:inherit;font-size:12px;line-height:18px;cursor:pointer}",
			".dshdr-pending-more-toggle:hover{color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}",
			".dshdr-pending-more-toggle:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-pending-more-list{display:flex;flex-direction:column;gap:4px}",
			".dshdr-pending-more-row{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;font-size:12px;line-height:18px}",
			".dshdr-pending-more-name{color:var(--dsw-alias-label-primary,inherit);font-weight:500;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".dshdr-pending-more-cadence{color:var(--dsw-alias-label-tertiary,inherit);font-size:11px;font-weight:400;flex:none}",
			".dshdr-pending-more-when{margin-left:auto;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums}",
			".dshdr-pending-more-foot{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px 12px}",
			".dshdr-pending-more-hint{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-pending-btns{display:flex;align-items:center;flex-wrap:wrap;gap:6px;flex:none}",
			".dshdr-btn.dshdr-pending-chip{height:28px;min-height:28px;padding:0 8px;font-size:12px;line-height:18px;border-radius:var(--dsw-radius-sm,8px);color:var(--dsw-alias-label-secondary,inherit)}",
			".dshdr-btn.dshdr-pending-chip:hover:not(:disabled){color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-sched-missed{display:flex;align-items:center;gap:6px;margin:0;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));border-left:3px solid var(--dsw-alias-state-warn-primary,#d29922);border-radius:var(--dsw-radius-md,12px);background:transparent;color:var(--dsw-alias-label-secondary,inherit);font-size:12px;line-height:18px}",
			".dshdr-sched-last{margin:0;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
			".dshdr-pending-now{border-left-color:var(--dsw-alias-state-warn-primary,#d29922);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 10%,transparent)}",
			".dshdr-pending-text{display:flex;flex-direction:column;gap:1px;flex:1 1 auto;min-width:0}",
			".dshdr-pending-title{font-size:14px;line-height:20px;color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-pending-now .dshdr-pending-title{color:var(--dsw-alias-state-warn-primary,#d29922);font-weight:600;font-size:14px;font-variant-numeric:tabular-nums}",
			".dshdr-pending-note{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-pending-postpone,.dshdr-pending-cancel{flex:0 0 auto}",
			".dshdr-header-imminent{color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-glyph-wrap{position:relative;display:inline-flex;align-items:center;justify-content:center;flex:none}",
			".dshdr-sched-dot{position:absolute;top:-1px;right:-3px;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe));box-shadow:0 0 0 1.5px var(--dsw-alias-bg-layer-2,#2b3a52);pointer-events:none;opacity:.9}",
			".dshdr-sched-dot[data-soon=\"1\"]{background:var(--dsw-alias-state-warn-primary,#d29922);animation:dshdr-sched-pulse 1.6s ease-in-out infinite}",
			"@keyframes dshdr-sched-pulse{0%,100%{opacity:1}50%{opacity:.45}}",
			"@media (prefers-reduced-motion:reduce){.dshdr-sched-dot[data-soon=\"1\"],.dshdr-trigger[data-schedule=soon]{animation:none}}",
			// 2026-12-18：面板内容区可滚动 —— 宿主主区是固定高度的 overflow:hidden 容器，此前面板 body 没有 overflow，
			// 同时出现待执行条 + 诊断 + 历史卡片时下半截会被直接裁掉。滚动放在 body 上，标题行保持不动。
			".dshdr-panel-body{display:flex;flex-direction:column;gap:12px;min-width:0;min-height:0;width:100%;box-sizing:border-box}",
			".dshdr-panel-stages{margin:0;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}",
			".dshdr-panel-desc{color:var(--dsw-alias-label-secondary,inherit);margin:0;font-size:14px;line-height:22px}",
			".dshdr-panel-warn{box-sizing:border-box;margin:0;padding:12px 14px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));border-left:3px solid var(--dsw-alias-state-warn-primary,#d29922);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,transparent));color:var(--dsw-alias-state-warn-primary,#d29922);font-size:12px;line-height:18px}",
			".dshdr-panel-warn-bar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px 12px}",
			".dshdr-panel-warn-copy{display:flex;flex-direction:column;gap:6px;flex:1 1 240px;min-width:0}",
			".dshdr-panel-warn-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px;flex:none}",
			// 已读诊断：只有边框与次级文字，不给告警色 —— 它是证据，不是待办。
			".dshdr-panel-history{box-sizing:border-box;margin:0;padding:12px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));border-radius:var(--dsw-radius-md,12px);background:transparent;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px;opacity:.9}",
			".dshdr-panel-history strong{font-weight:400}",
				".dshdr-notice-latest{color:var(--dsw-alias-label-tertiary,inherit);font-weight:400}",
				// 2026-11-20：标题行用 flex 让按钮靠右，原生 marker 在 flex 下不显示，所以自己画三角。
				".dshdr-notice-summary{display:flex;align-items:center;gap:12px;cursor:pointer;list-style:none}",
				".dshdr-notice-summary::-webkit-details-marker{display:none}",
				".dshdr-notice-summary::before{content:'\\25B6';font-size:9px;line-height:1;flex:none;transition:transform .15s}",
				"details[open]>.dshdr-notice-summary::before{transform:rotate(90deg)}",
				".dshdr-notice-clear{margin-left:auto;height:26px;padding:0 10px;font-size:12px;flex:none}",
				".dshdr-notice-summary>.dshdr-notice-latest{margin-left:4px}",
				// 未读卡片：结论与「标记已读」同一行，说明用小字，详情可折叠。
				".dshdr-notice-head{display:flex;align-items:center;gap:8px}",
				".dshdr-notice-title{flex:1;min-width:0;font-weight:400}",
				".dshdr-notice-act{height:24px;padding:0 9px;font-size:12px;flex:none}",
				".dshdr-notice-note{margin:4px 0 2px;font-size:12px;line-height:18px;opacity:.85}",
				".dshdr-notice-detail>summary{cursor:pointer;font-size:12px;line-height:18px}",
				// 未读区总说明：一次说清，避免每条卡片重复同一句。
				".dshdr-notice-lead{margin:0 0 6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit)}",
				// 已读折叠标题里的摘要过长，截断，别把清空按钮挤走。
				".dshdr-notice-count{flex:none;white-space:nowrap}",
				".dshdr-notice-latest{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}",
				"details[open]>.dshdr-notice-detail>p.dshdr-notice-note:first-of-type{margin-top:6px}",
			".dshdr-panel-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
				// 主按钮尺寸（2026-11-27 第三轮定稿，方案 C）：
				// 固定 100px、两态同宽 —— 点一下不会把旁边的「刷新状态」推走。
				// 148 → 124 → 去掉最小宽度（会跳）→ 100。
				// 2026-11-29 改口：当时靠把文案缩成「确认？」来凑 100px，用户要求两处同字，
				// 于是改由收内边距 + 间隙腾地方，文案本身不再缩。
			// 100px 里要装下「图标 16 + 间隙 + 确认重启？(4 汉字 + 全角问号 = 70)」。官方按钮
			// 字号 14px、默认 gap 4px、默认内边距 0 14px：14 的内边距直接吃掉 28px，必然挤。
			// 内边距收到 4、间隙收到 2 → 可用 92px、内容 88px，留 4px 余量。
			// 2026-12-25：主按钮放宽至 112px / 5px 间距 —— 日常态「↻ 重启」舒展，确认态「确认重启？」同宽不跳。
			".dshdr-main-btn{box-sizing:border-box;width:112px;padding-left:10px;padding-right:10px;gap:5px;justify-content:center;white-space:nowrap}",
			".dshdr-panel-note{box-sizing:border-box;margin:0;padding:12px 14px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,transparent));color:var(--dsw-alias-label-secondary,inherit);font-size:12px;line-height:18px}",
			".dshdr-panel-note-bar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 12px}",
			".dshdr-panel-note-copy{display:flex;flex-direction:column;gap:4px;flex:1 1 240px;min-width:0}",
			// 2026-12-18 晚：守卫提示里可点击的会话名 / 重启后的「被打断清单」。
			".dshdr-session-links{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-session-link{appearance:none;border:0;background:transparent;padding:0;margin:0;font:inherit;color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe));cursor:pointer;text-decoration:underline;text-underline-offset:2px}",
			".dshdr-session-link:hover{text-decoration-thickness:2px}",
			".dshdr-session-link:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,rgba(77,107,254,.75)));outline-offset:2px;border-radius:2px}",
			".dshdr-interrupted{box-sizing:border-box;display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin:0;padding:12px 14px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));border-left:3px solid var(--dsw-alias-state-warn-primary,#d29922);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,transparent));color:var(--dsw-alias-label-secondary,inherit);font-size:12px;line-height:18px}",
			".dshdr-interrupted-body{display:flex;flex-direction:column;gap:6px;flex:1 1 auto;min-width:0}",
			".dshdr-interrupted p{margin:0}",
			".dshdr-interrupted-names{display:flex;flex-wrap:wrap;gap:4px 10px;align-items:baseline}",
			".dshdr-interrupted-note{opacity:.85}",
			".dshdr-btn.dshdr-interrupted-dismiss{height:26px;min-height:26px;padding:0 10px;font-size:12px;line-height:18px;border-radius:var(--dsw-radius-sm,8px);color:var(--dsw-alias-label-secondary,inherit);flex:none}",
			// ── 插件自己的设置分区（开关页）──
			".dshdr-set-page{box-sizing:border-box;display:flex;flex-direction:column;gap:20px;width:100%;max-width:720px;margin:0 auto;padding:8px 0}",
			"[class*=\"options\"]:not([class*=\"dshdr-\"]):has(.dshdr-set-page){scrollbar-gutter:stable}",
			".dshdr-set-head{display:flex;flex-direction:column;gap:6px}",
			".dshdr-set-title-wrap{display:flex;align-items:baseline;flex-wrap:wrap;gap:8px;min-width:0}",
			".dshdr-set-title{color:var(--dsw-alias-label-primary,inherit);margin:0;font-size:18px;font-weight:500;line-height:28px}",
			".dshdr-set-heading{display:grid;grid-template-columns:minmax(0,1fr) max-content;align-items:center;column-gap:12px;margin:0}.dshdr-set-heading .dshdr-set-title{margin:0}.dshdr-set-heading .dshdr-btn{height:28px;min-height:28px;padding:0 10px;gap:5px;font-size:12px;line-height:18px;border-radius:var(--dsw-radius-sm,8px)}",
			".dshdr-set-tabs{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));padding:2px;border-radius:calc(var(--dsw-radius-md,12px) + 2px);background:var(--dsw-alias-bg-module-platform,rgba(127,127,127,.12))}",
			".dshdr-set-tab{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:30px;padding:0 12px;border:.5px solid transparent;border-radius:var(--dsw-radius-md,10px);background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:14px;line-height:20px;cursor:pointer;white-space:nowrap;transition:color .14s ease,background .14s ease}",
			".dshdr-set-tab:hover{color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-set-tab[aria-selected=\"true\"]{background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-base,transparent));border-color:var(--dsw-alias-border-l3,rgba(127,127,127,.3));color:var(--dsw-alias-label-primary,inherit);font-weight:500}",
			".dshdr-set-tab:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:-2px}",
			".dshdr-tab-label{position:relative;display:inline-flex;align-items:center;line-height:20px}",
			".dshdr-tab-dot{position:absolute;left:calc(100% + 6px);top:50%;transform:translateY(-50%);width:6px;height:6px;border-radius:50%;pointer-events:none;background:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe))}",
			".dshdr-tab-dot[data-tone=\"warn\"]{background:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-tab-panel{display:flex;flex-direction:column;gap:24px;min-width:0}",
			".dshdr-tab-panel[hidden]{display:none}",
			".dshdr-set-group{display:flex;flex-direction:column;gap:8px;min-width:0}",
			".dshdr-set-group-head{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:4px 12px;min-width:0}",
			".dshdr-set-group-hint{margin:0;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
			".dshdr-set-card{display:flex;flex-direction:column;min-width:0;padding:0 16px;border:.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2,rgba(127,127,127,.2)));border-radius:var(--dsw-radius-xl,16px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-3,transparent))}",
			".dshdr-set-card>.dshdr-set-row:last-child,.dshdr-set-card>.dshdr-health-fold:last-child,.dshdr-set-card>.dshdr-form:last-child>.dshdr-field:last-child{border-bottom:0}",
			".dshdr-set-card>.dshdr-form:not(:last-child){border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-health-fold{border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));padding:12px 0}.dshdr-health-summary{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}.dshdr-health-summary[data-tone=warn]{color:var(--dsw-alias-state-warn-primary,#d29922)}.dshdr-health-summary[data-tone=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}.dshdr-health-fold .dshdr-set-text{gap:4px}.dshdr-health-fold .dshdr-set-subtitle{margin:0}",
			".dshdr-set-diag{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:16px;width:100%}",
			".dshdr-set-diagtext{width:100%;box-sizing:border-box;margin:0;padding:8px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));border-radius:var(--dsw-radius-sm,8px);background:transparent;color:inherit;font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Consolas,monospace);font-size:12px;line-height:18px;resize:vertical}",
			".dshdr-set-version{margin:0;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}",
			".dshdr-set-desc{color:var(--dsw-alias-label-tertiary,inherit);margin:0;font-size:12px;line-height:18px;text-wrap:pretty}",
			".dshdr-set-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 0;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-set-row.dshdr-set-diagrow{flex-direction:column;align-items:stretch;gap:10px}",
			".dshdr-set-row.dshdr-set-row-wrap{flex-direction:column;align-items:stretch;gap:10px}",
			".dshdr-set-row-main{display:flex;align-items:center;justify-content:space-between;gap:16px;min-width:0}",
			// 2026-12-08：「重启面板（侧栏顶部）」行内小按钮（关掉入口后的面板入口），与开关同行右侧对齐。
			".dshdr-btn.dshdr-set-linkbtn{height:28px;min-height:28px;padding:0 10px;font-size:12px;line-height:18px;border-radius:var(--dsw-radius-sm,8px);color:var(--dsw-alias-label-secondary,inherit);white-space:nowrap}",
			".dshdr-btn.dshdr-set-linkbtn:hover{color:var(--dsw-alias-label-primary,inherit);border-color:var(--dsw-alias-border-l3,rgba(127,127,127,.45))}",
			".dshdr-btn.dshdr-set-linkbtn[data-off=\"1\"]{color:var(--dsw-alias-state-warn-primary,#d29922);border-color:var(--dsw-alias-state-warn-primary,rgba(210,153,34,.55))}",
			".dshdr-btn.dshdr-set-diagbtn{height:28px;min-height:28px;padding:0 10px;font-size:12px;line-height:18px;border-radius:var(--dsw-radius-sm,8px);color:var(--dsw-alias-label-secondary,inherit);white-space:nowrap}",
			".dshdr-btn.dshdr-set-diagbtn:hover{color:var(--dsw-alias-label-primary,inherit);border-color:var(--dsw-alias-border-l3,rgba(127,127,127,.45))}",
			".dshdr-set-linknote{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
			".dshdr-set-linknote[data-tone=warn]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
			// 2026-12-08：跳不过去时就地展开的面板容器（与卡片同宽）。
			".dshdr-set-inline-panel{margin:0;padding:12px 14px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.04))}",
			".dshdr-set-text{display:flex;flex-direction:column;flex:1;gap:4px;min-width:0}",
			".dshdr-set-label{color:var(--dsw-alias-label-primary,inherit);font-size:14px;font-weight:400;line-height:22px}",
			".dshdr-set-hint{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
			".dshdr-set-hint[data-tone=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-set-subtitle{color:var(--dsw-alias-label-secondary,inherit);margin:0;font-size:12px;font-weight:600;line-height:18px}",
			".dshdr-set-actions{display:flex;align-items:center;gap:8px;flex:none}",
			// ── 2026-12-25：方向 C 表单行 —— 含值行对齐固定列；纯开关行撑满剩余宽度 ──
			".dshdr-form{display:flex;flex-direction:column}",
			".dshdr-field{display:grid;grid-template-columns:minmax(0,1fr) 120px 60px 36px;align-items:center;column-gap:10px;min-height:50px;padding:12px 0;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-field-nosw{grid-template-columns:minmax(0,1fr) 120px 60px}",
			".dshdr-field-toggle{display:flex;align-items:center;justify-content:space-between;gap:16px}",
			".dshdr-field:last-child{border-bottom:0}",
			".dshdr-field-copy{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1 1 auto}",
			".dshdr-field-label{display:block;min-width:0;color:var(--dsw-alias-label-primary,inherit);font-size:14px;font-weight:400;line-height:22px;white-space:nowrap}",
			".dshdr-field-control{display:flex;align-items:center;justify-content:flex-end;gap:8px;min-width:0}",
			".dshdr-field-value-col{display:flex;flex-direction:column;align-items:flex-end;gap:2px;min-width:0}",
			".dshdr-field-value-wrap{display:flex;align-items:center;justify-content:flex-end;gap:8px;min-width:0}",
			".dshdr-field-next{grid-column:1/-1;margin:4px 0 0;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
			// 2026-12-28：间隔重启被顺延后的说明 + 「恢复原计划」按钮。
			".dshdr-interval-deferred{display:flex;align-items:center;flex-wrap:wrap;gap:6px;color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-interval-reset{border:0;padding:0;background:transparent;color:var(--dsw-alias-brand-primary,#4d6bfe);font:inherit;font-size:12px;line-height:18px;cursor:pointer;text-decoration:underline;text-underline-offset:2px}",
			".dshdr-interval-reset:disabled{opacity:.45;cursor:not-allowed}",
			".dshdr-interval-reset:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-field-next[data-soon=\"1\"]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-field-warn{grid-column:1/-1;margin:2px 0 0;color:var(--dsw-alias-state-warn-primary,#d29922);font-size:12px;line-height:18px}",
			".dshdr-field-value{min-width:0;color:var(--dsw-alias-label-primary,inherit);font-size:14px;font-weight:500;line-height:22px;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
			".dshdr-field-chip{display:inline-flex;align-items:center;box-sizing:border-box;min-height:28px;padding:2px 10px;border-radius:var(--dsw-radius-sm,8px);background:rgba(77,107,254,.14);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 14%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe);font-size:14px;font-weight:600;line-height:20px;letter-spacing:.01em}",
			".dshdr-field-chip[data-kind=shutdown]{background:rgba(210,153,34,.14);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 15%,transparent);color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-field-chip[data-paused=\"1\"]{background:transparent;border:0;padding:0;color:var(--dsw-alias-label-tertiary,inherit);font-weight:500}",
			".dshdr-field-value[data-paused=\"1\"]{color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-field-actions{display:flex;align-items:center;justify-content:flex-end;min-width:0}",
			".dshdr-field-switch{display:flex;align-items:center;justify-content:flex-end;min-width:0;flex:none}",
			".dshdr-field-edit{min-height:28px;padding:2px 6px;border:0;background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap}",
			".dshdr-field-edit:hover{color:var(--dsw-alias-brand-primary,#4d6bfe);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));border-radius:var(--dsw-radius-sm,8px)}",
			".dshdr-field-edit:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-field-edit-actions{display:flex;align-items:center;gap:4px}",
			".dshdr-field-icon{box-sizing:border-box;width:28px;height:30px;padding:0;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:15px;line-height:1;cursor:pointer;transition:background-color .14s ease,border-color .14s ease,color .14s ease}",
			".dshdr-field-icon[data-action=save]:not(:disabled){color:var(--dsw-alias-brand-primary,#4d6bfe);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 45%,transparent);font-weight:600}",
			".dshdr-field-icon[data-action=save]:disabled{color:var(--dsw-alias-label-tertiary,inherit);opacity:.45}",
			".dshdr-field-icon:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}",
			".dshdr-field-icon:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4d6bfe));outline-offset:2px}",
			".dshdr-field-icon:disabled{opacity:.45;cursor:not-allowed}",
			".dshdr-field-saved{color:var(--dsw-alias-state-success-primary,#3fb950);font-size:12px;white-space:nowrap}",
			".dshdr-field-error{grid-column:1/-1;margin:6px 0 0}",
			".dshdr-field-input{box-sizing:border-box;width:100%;max-width:120px;height:30px;padding:0 10px;font:inherit;font-size:14px;line-height:1.5;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-bg-layer-3,transparent);border:.5px solid var(--dsw-alias-border-l4,rgba(127,127,127,.55));border-radius:var(--dsw-radius-md,8px);-moz-appearance:textfield;appearance:textfield}",
			".dshdr-field-input::-webkit-inner-spin-button,.dshdr-field-input::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}",
			".dshdr-field-input:hover:not(:disabled){border-color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-field-input:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#4d6bfe);box-shadow:0 0 0 2.5px color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 22%,transparent)}",
			".dshdr-field-input:disabled{opacity:.55;cursor:not-allowed}",
			".dshdr-field-inline{position:relative;display:flex;align-items:center;width:120px;max-width:120px;min-width:0}",
			".dshdr-field-inline .dshdr-field-input{width:100%;max-width:none;padding:0 28px 0 10px}",
			".dshdr-field-inline[data-unit=\"hours\"] .dshdr-field-input{padding-right:48px}",
			".dshdr-field-inline[data-unit=\"hours\"] input{text-align:center}",
			".dshdr-field-unit{position:absolute;right:10px;pointer-events:none;user-select:none;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:1}",
			".dshdr-sched-summary{margin:12px 0 2px;padding:8px 12px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));border-radius:var(--dsw-radius-md,10px);background:color-mix(in srgb,var(--dsw-alias-label-primary,#fff) 5%,transparent);color:var(--dsw-alias-label-secondary,inherit);font-size:12px;line-height:18px;text-wrap:pretty}",
			".dshdr-sched-summary[data-tone=\"warn\"]{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 28%,transparent);border-left:3px solid var(--dsw-alias-state-warn-primary,#d29922);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 10%,transparent);color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-field-hint{margin:0;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px;text-wrap:pretty}",
			".dshdr-field-hint[data-tone=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-form .dshdr-time-trigger,.dshdr-plan-editor .dshdr-time-trigger{height:30px;min-height:30px;width:120px;max-width:120px;padding:0 10px;background:transparent;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));border-radius:var(--dsw-radius-md,8px)}",
			".dshdr-form .dshdr-time-trigger:hover:not(:disabled),.dshdr-plan-editor .dshdr-time-trigger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));border-color:var(--dsw-alias-label-tertiary,inherit)}",
						
			// 2026-12-01：定时那几行里的动作控件（包括「允许强制执行」的开关）统一进第三列并右对齐，
			// 与「保存」按钮同一条右缘 —— 第二列是 max-content，按列宽对齐会每行都不同。
						".dshdr-set-row>label{display:flex;align-items:center;flex-wrap:wrap;gap:12px;flex:1;font-size:14px;line-height:22px}",
			// ── 重启行为两行（2026-11-09 样式微调）：卡片底、加大留白、数字加重、按钮实心 ──
			// 只改外观，不动结构：仍是「标签 + 数字框 + 保存」一行。
			// 2026-11-13 统一：所有设置项都走同一种行骨架（左文本 / 右控件 / 细分隔线），
// 不再给「重启行为」单独做卡片 —— 那正是看着不统一的原因。
// 2026-11-22：这两行的 label 长短不同，flex 下输入框会各自起步、看起来没对齐。
			// 改成网格：label 占剩余、输入框固定 88、按钮贴右，三列严格对齐。
			// 2026-11-27 真机反馈：「定时重启：每隔」那一行的「小时」被挤成两行（第二列写死 88px，
			// 88 的输入框 + 6 的间距 + 「小时」放不下）。列宽改 max-content，三行仍共用一个模板，
			// 左边缘照旧对齐，输入框自身宽度不变。
																					// 2026-11-27：定时那三行。时间框比数字框宽（HH:MM 要五个字符），
			// 「数字 + 小时」作为一组占同一列，保证三行的控件左边缘对齐。
			// 2026-11-27：时间改成两个原生 select（时/分），沿用数字框外观。
			// 只去掉浏览器给 select 的默认渲染（箭头自己画），尺寸与数字输入框一致。
			// 2026-11-30 第三轮：时间选择改成「一个触发器 + 一块自绘面板」。
			// 触发器沿用数字输入框的尺寸/边框（36px 高、8px 圆角），面板用插件卡片那套
			// token（layer-2 底 + border-l2 + radius-md + 阴影），所以看起来是应用自己的一部分，
			// 而不是系统弹出的白底长列表。
			".dshdr-time-trigger{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:space-between;gap:6px;width:104px;min-height:36px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-base,transparent);color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:14px;font-variant-numeric:tabular-nums;cursor:pointer}",
			".dshdr-time-trigger:hover:not(:disabled){border-color:var(--dsw-alias-border-l4,rgba(127,127,127,.55))}",
			".dshdr-time-trigger:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-time-trigger:disabled{cursor:not-allowed;opacity:.55}",
			".dshdr-time-trigger[aria-expanded=\"true\"]{border-color:var(--dsw-alias-brand-primary,#4d6bfe);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 20%,transparent)}",
			".dshdr-time-value{min-width:46px;text-align:left}",
			".dshdr-time-caret{color:var(--dsw-alias-label-tertiary,inherit);font-size:10px;line-height:1}",
			// 面板用 fixed 挂到触发器下方：设置弹窗本身可滚动，absolute 会被它的边缘裁掉。
			// 2026-12-01 真机：面板是半透明的，能透过它看到下面的「定时关闭」「允许强制执行」文字。
			// `--dsw-alias-bg-layer-2` 是**半透明叠层**（官方用它时下面还垫了一层不透明的 bg-base，
			// 见 MenuSurface 的 backing + material 两层结构）。这里照同样的做法：bg-base 铺底，
			// 再把 layer-2 叠上去 —— 无论 layer-2 是纯色还是 rgba，结果都是不透明的。
			"@keyframes dshdr-pop-in{0%{opacity:0;transform:translateY(-4px) scale(.96)}100%{opacity:1;transform:translateY(0) scale(1)}}",
			".dshdr-time-panel{position:fixed;z-index:1080;display:flex;flex-direction:column;gap:0;width:180px;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;box-sizing:border-box;padding:8px;border:.5px solid color-mix(in srgb,var(--dsw-alias-label-primary,#fff) 16%,transparent);border-radius:var(--dsw-radius-md,14px);background-color:var(--dsw-alias-bg-base,#14161b);background-image:linear-gradient(var(--dsw-alias-bg-layer-2,rgba(255,255,255,.05)),var(--dsw-alias-bg-layer-2,rgba(255,255,255,.05)));backdrop-filter:blur(20px) saturate(140%);-webkit-backdrop-filter:blur(20px) saturate(140%);box-shadow:inset 0 1px 0 rgba(255,255,255,.08),0 14px 36px -10px rgba(0,0,0,.36),0 3px 10px rgba(0,0,0,.18);transform-origin:top center;animation:dshdr-pop-in .18s cubic-bezier(.22,1.15,.36,1) both}",
			// 两列等分面板宽度；分隔线画在第二列左边（gap 归零，用内边距留白）。
			".dshdr-time-columns{display:flex;gap:0}",
			".dshdr-time-col{display:flex;flex-direction:column;gap:4px;flex:1 1 0;min-width:0;padding:0 4px}",
			".dshdr-time-col+.dshdr-time-col{border-left:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-time-col-title{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px;text-align:center}",
			// 两列各自滚动、最高 180px —— 24 小时 / 60 分钟都不会把面板撑出弹窗。
			// 2026-12-01 真机：两列的选中块不在同一条水平线上（分钟 00 贴顶、小时 12 居中，差 135px）。
			// 原因：各列都把选中项滚到中间，但 00 是第 0 项，滚到中间需要负值被 clamp 成 0。
			// 上下各留 (180-行高)/2 = 76px 后，任意项都能居中，两列的选中项永远对齐。
			".dshdr-time-col-list{box-sizing:border-box;display:flex;flex-direction:column;gap:2px;height:180px;max-height:180px;overflow-y:auto;overscroll-behavior:contain;padding:4px 2px;scrollbar-width:thin;scrollbar-color:transparent transparent}",
			".dshdr-time-col-list[data-has-selection=\"1\"]{padding:75px 2px}",
			".dshdr-time-col-list:hover{scrollbar-color:var(--dsw-alias-border-l3,rgba(127,127,127,.4)) transparent}",
			// 默认滚动条压着数字，改成细条、只在悬停时明显。
			".dshdr-time-col-list::-webkit-scrollbar{width:4px}",
			".dshdr-time-col-list::-webkit-scrollbar-thumb{background:transparent;border-radius:2px}",
			".dshdr-time-col-list:hover::-webkit-scrollbar-thumb{background:var(--dsw-alias-border-l3,rgba(127,127,127,.4))}",
			".dshdr-time-col-list::-webkit-scrollbar-track{background:transparent}",
			".dshdr-time-opt{box-sizing:border-box;width:100%;min-height:30px;padding:2px 8px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:14px;font-variant-numeric:tabular-nums;text-align:center;cursor:pointer}",
			".dshdr-time-opt:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}",
			// 注意引号：`[data-selected=\"1\"]` 里的 1 不是合法标识符，整条会被丢弃（同 11-29 那次）。
			// 2026-12-01 用户选 A（照 antd）：选中不再整块实心品牌蓝，改浅品牌底 + 品牌字 + 600。
			// 实心蓝在 25 行里只有 2 行被选中，对比过重，也是「看着不对劲」的一部分。
			// 品牌色的浅底没有现成 token，用 color-mix 兑 14% 透明度；老内核走上一行 rgba 兜底。
			".dshdr-time-opt[data-selected=\"1\"]{background:rgba(77,107,254,.14);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 14%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe);font-weight:600}",
			".dshdr-time-input-row{padding:0 0 5px;margin-bottom:5px;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-time-input,.dshdr-date-input{box-sizing:border-box;width:100%;height:28px;padding:0 8px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px;font-variant-numeric:tabular-nums;text-align:center}",
			".dshdr-time-input:focus,.dshdr-date-input:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#4d6bfe);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 22%,transparent)}",
			".dshdr-time-input[aria-invalid=\"true\"],.dshdr-date-input[aria-invalid=\"true\"]{border-color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-time-presets{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:3px;padding:0 0 5px;margin-bottom:4px;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-time-preset{box-sizing:border-box;min-height:24px;padding:2px 6px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.22));border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:12px;line-height:16px;font-variant-numeric:tabular-nums;cursor:pointer}",
			".dshdr-time-preset:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-time-preset[data-selected=\"1\"]{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 14%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 40%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe);font-weight:600}",
			".dshdr-time-footer{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:6px;padding-top:6px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-time-clear,.dshdr-time-done{box-sizing:border-box;min-height:28px;padding:4px 8px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap}",
			".dshdr-time-clear{flex:none;color:var(--dsw-alias-label-secondary,inherit)}",
			".dshdr-time-clear:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-time-done{flex:1 1 0;color:var(--dsw-alias-brand-primary,#4d6bfe);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 12%,transparent);font-weight:600}",
			".dshdr-time-done:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 20%,transparent)}",
			// ── 认证 Cookie 健康：一屏三层（用量 / 事实 / 选项），2026-11-10 重排 ──
			".dshdr-health-title{font-size:14px;font-weight:400;line-height:22px;color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-health-head{appearance:none;width:100%;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:0;border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;border-radius:var(--dsw-radius-sm,8px)}",
			".dshdr-health-head:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:2px}",
			".dshdr-health-meta{display:flex;flex-direction:column;gap:4px;flex:1 1 auto;min-width:0}",
			".dshdr-health-title-row{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0}",
			".dshdr-health-tail{margin-left:auto;display:inline-flex;align-items:center;gap:8px;flex:none}",
			".dshdr-health-tail .dshdr-health-summary{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}",
			".dshdr-health-chevron{display:inline-flex;align-items:center;justify-content:flex-end;width:12px;height:16px;margin-right:-2px;color:var(--dsw-alias-label-tertiary,inherit);flex:none;transition:color .14s ease}",
			".dshdr-health-head:hover .dshdr-health-chevron{color:var(--dsw-alias-label-primary,inherit)}",
				// 2026-11-27：重启历史明细。四列网格对齐，数字用等宽字形避免跳动。
				// 2026-11-27 第三轮：历史卡片搬进面板（面板下半屏本来是空的）。
				// 与面板里别的块同一套卡片语言：细边框 + layer-2 底 + 12 圆角。
				".dshdr-panel-history-card{box-sizing:border-box;display:flex;flex-direction:column;gap:0;min-height:0;margin-top:0;padding:0;border:.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2,rgba(127,127,127,.2)));border-radius:var(--dsw-radius-xl,16px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,transparent));overflow:hidden}",
				".dshdr-history-card-head{display:flex;align-items:baseline;justify-content:space-between;gap:6px 12px;flex-wrap:wrap;min-width:0;padding:14px 20px;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18))}",
				".dshdr-history-card-title{color:var(--dsw-alias-label-primary,inherit);margin:0;font-size:14px;font-weight:600;line-height:22px}",
				".dshdr-history-card-summary{margin-left:auto;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}",
				".dshdr-history-open-btn{appearance:none;box-sizing:border-box;min-height:26px;padding:0 9px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.3));border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap;flex:none}",
				".dshdr-history-open-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));color:var(--dsw-alias-label-primary,inherit)}",
				".dshdr-history-open-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
				".dshdr-history-set-card{display:flex;flex-direction:column;gap:0}",
				".dshdr-history-preview{display:flex;flex-direction:column;gap:4px;margin-top:8px;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18));border-radius:var(--dsw-radius-md,10px);background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 4%,transparent)}",
				".dshdr-history-preview-title{margin:0 0 2px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,inherit)}",
				".dshdr-history-preview-row{display:flex;align-items:center;gap:8px;font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}",
				".dshdr-history-preview-at{color:var(--dsw-alias-label-primary,inherit);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
				".dshdr-history-preview-dur{margin-left:auto;color:var(--dsw-alias-label-secondary,inherit);flex:none}",
				".dshdr-history-preview-res{color:var(--dsw-alias-label-tertiary,inherit);flex:none;display:inline-flex;align-items:center;gap:4px}",
				".dshdr-history-insight{display:grid;grid-template-columns:minmax(0,7fr) minmax(0,5fr);border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18))}",
				".dshdr-history-insight[data-single=\"1\"]{grid-template-columns:minmax(0,1fr)}",
				".dshdr-history-insight>*+*{border-left:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18))}",
				".dshdr-detail-pane{display:flex;flex-direction:column;justify-content:space-between;gap:12px;padding:16px 20px;min-width:0}",
				".dshdr-detail-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}",
				".dshdr-detail-meta{display:flex;flex-direction:column;gap:2px;min-width:0}",
				".dshdr-detail-when-row{display:flex;align-items:center;gap:6px;min-width:0}",
				".dshdr-detail-when{font-size:12px;font-weight:600;line-height:18px;color:var(--dsw-alias-label-primary,inherit);font-variant-numeric:tabular-nums}",
				".dshdr-detail-badge{display:inline-flex;align-items:center;padding:0 6px;border-radius:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,inherit);background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 7%,transparent);border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
				".dshdr-detail-sub{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums}",
				".dshdr-detail-empty{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit)}",
				".dshdr-detail-note{margin:0;padding:8px 10px;border-radius:8px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,inherit);background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 5%,transparent)}",
				".dshdr-detail-minor{white-space:nowrap}",
				".dshdr-history-note{margin:0;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
				".dshdr-history-footer{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 12px;padding:12px 20px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18));background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 3%,transparent)}",
				".dshdr-history-footer-copy{display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;flex:1 1 240px;min-width:0}",
				".dshdr-stage-head{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:4px 12px}",
				".dshdr-stage-bottleneck{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,inherit);font-variant-numeric:tabular-nums}",
				".dshdr-stage-total{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums;cursor:help;white-space:nowrap;flex:none}",
				".dshdr-stage-bar{display:flex;width:100%;height:10px;border-radius:999px;overflow:hidden;gap:2px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 10%,transparent)}",
				".dshdr-stage-seg{display:block;height:100%;transition:flex-grow .24s ease}",
				".dshdr-stage-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}",
				".dshdr-stage-tile{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:7px 10px;border-radius:9px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 4%,transparent);border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.16));font-size:12px;line-height:18px;font-variant-numeric:tabular-nums;min-width:0}",
				".dshdr-stage-tile-name{display:inline-flex;align-items:center;gap:6px;color:var(--dsw-alias-label-secondary,inherit);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
				".dshdr-stage-tile-val{display:inline-flex;align-items:baseline;gap:4px;color:var(--dsw-alias-label-primary,inherit);font-weight:600;flex:none}",
				".dshdr-stage-tile-pct{color:var(--dsw-alias-label-tertiary,inherit);font-weight:400}",
				".dshdr-stage-dot{display:inline-block;width:7px;height:7px;border-radius:50%;flex:none}",
				".dshdr-trend-pane{display:flex;flex-direction:column;justify-content:space-between;gap:12px;padding:16px 20px;min-width:0}",
				".dshdr-trend-head{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:4px 10px}",
				".dshdr-trend-label-wrap{display:inline-flex;align-items:baseline;gap:8px;flex:none}",
				".dshdr-trend-label{flex:none;color:var(--dsw-alias-label-primary,inherit);font-size:12px;font-weight:600;line-height:18px}",
				".dshdr-trend-range{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}",
				".dshdr-trend-tip{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
				".dshdr-trend-chart{display:grid;grid-template-columns:40px minmax(0,1fr);gap:8px;align-items:stretch;padding-top:20px}",
				".dshdr-trend-yaxis{position:relative;height:132px;text-align:right;font-size:12px;line-height:14px;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums}",
				".dshdr-trend-yaxis>span{position:absolute;right:0;white-space:nowrap}",
				".dshdr-trend-yaxis>span:nth-child(1){top:0;transform:translateY(-50%)}",
				".dshdr-trend-yaxis>span:nth-child(2){top:50%;transform:translateY(-50%)}",
				".dshdr-trend-yaxis>span:nth-child(3){bottom:0;transform:translateY(50%)}",
				".dshdr-trend-body{display:flex;flex-direction:column;min-width:0}",
				".dshdr-trend-wrap{position:relative;flex:1 1 auto;min-width:0;height:132px}",
				".dshdr-trend-gridline{position:absolute;left:0;right:0;border-top:.5px solid color-mix(in srgb,var(--dsw-alias-label-primary,#888) 8%,transparent);pointer-events:none;z-index:1}",
				".dshdr-trend-gridline[data-pos=\"bottom\"]{border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.26))}",
				".dshdr-trend-median{position:absolute;left:0;right:0;height:0;border-top:1px dashed color-mix(in srgb,var(--dsw-alias-label-primary,#888) 32%,transparent);pointer-events:none;z-index:2}",
				".dshdr-trend-median-label{position:absolute;right:0;top:0;padding:0 4px 0 6px;border-radius:4px;font-size:12px;line-height:16px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary,inherit);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,#1d1d1f));transform:translateY(-50%)}",
				".dshdr-trend{position:relative;z-index:3;display:flex;align-items:flex-end;justify-content:flex-end;gap:8px;height:132px;width:100%;min-width:0;padding:0 82px 0 2px;box-sizing:border-box}",
				".dshdr-trend-bar{position:relative;flex:1 1 0;max-width:28px;min-width:8px;height:100%;border-radius:5px 5px 2px 2px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 18%,transparent);opacity:1;transition:height .2s ease,background-color .14s ease,transform .14s ease}",
				".dshdr-trend-bar[role=button]{cursor:pointer}",
				".dshdr-trend-bar[role=button]:hover{transform:translateY(-2px);background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 30%,transparent)}",
				".dshdr-trend-bar[role=button]:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:2px}",
				".dshdr-trend-bar[data-active=\"1\"]{background:var(--dsw-alias-state-success-primary,#3fb950)}",
				".dshdr-trend-bar[data-active=\"1\"][data-speed=slow]{background:var(--dsw-alias-state-warn-primary,#d29922)}",
				".dshdr-trend-bar[data-active=\"1\"]::before{content:attr(data-val);position:absolute;left:50%;bottom:calc(100% + 4px);transform:translateX(-50%);font-size:12px;line-height:14px;font-weight:600;white-space:nowrap;font-variant-numeric:tabular-nums;color:var(--dsw-alias-state-success-primary,#3fb950);pointer-events:none}",
				".dshdr-trend-bar[data-active=\"1\"][data-speed=slow]::before{color:var(--dsw-alias-state-warn-primary,#d29922)}",
				".dshdr-trend-bar[data-tone=error]{background:var(--dsw-alias-state-error-primary,#ec1313)}",
				".dshdr-trend-bar[data-latest=\"1\"]{opacity:1}",
				".dshdr-trend-gap{flex:1 1 0;max-width:28px;min-width:8px;height:100%;position:relative}",
				".dshdr-trend-gap::after{content:'';position:absolute;left:0;right:0;bottom:0;border-bottom:1px dashed var(--dsw-alias-border-l2,rgba(127,127,127,.45))}",
				".dshdr-trend-xaxis{display:flex;align-items:center;justify-content:space-between;padding:10px 82px 0 2px;font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums}",
				".dshdr-history-list{display:flex;flex-direction:column}",
				".dshdr-history-row{box-sizing:border-box;display:grid;grid-template-columns:minmax(0,1fr) 172px 84px 72px;gap:12px;align-items:center;font-size:12px;line-height:18px;padding:9px 20px;font-variant-numeric:tabular-nums;border-left:2px solid transparent;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.14))}",
				".dshdr-history-row-btn{appearance:none;width:100%;border-right:0;border-bottom:0;background:transparent;color:inherit;font:inherit;font-size:12px;line-height:18px;text-align:left;cursor:pointer;transition:background-color .14s ease,border-color .14s ease}",
				".dshdr-history-row-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.07))}",
				".dshdr-history-row-btn[data-active=\"1\"]{background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 7%,transparent);border-left-color:var(--dsw-alias-label-primary,currentColor)}",
				".dshdr-history-row-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:-2px}",
				".dshdr-history-head{color:var(--dsw-alias-label-tertiary,inherit);padding:8px 20px;border-top:0}",
				".dshdr-history-at{display:inline-flex;align-items:center;gap:6px;color:var(--dsw-alias-label-secondary,inherit);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
				".dshdr-history-row[data-active=\"1\"] .dshdr-history-at{color:var(--dsw-alias-label-primary,inherit);font-weight:600}",
				".dshdr-history-reason{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
				".dshdr-history-total{display:flex;align-items:center;justify-content:flex-end;gap:10px;text-align:right;color:var(--dsw-alias-label-primary,inherit)}",
				".dshdr-hrow-mini{display:block;width:76px;height:5px;border-radius:999px;overflow:hidden;background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 9%,transparent);flex:none}",
				".dshdr-hrow-mini-fill{display:block;height:100%;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 24%,transparent)}",
				".dshdr-history-row[data-active=\"1\"] .dshdr-hrow-mini-fill{background:var(--dsw-alias-state-success-primary,#3fb950)}",
				".dshdr-history-row[data-active=\"1\"] .dshdr-hrow-mini-fill[data-speed=slow]{background:var(--dsw-alias-state-warn-primary,#d29922)}",
				".dshdr-history-delta{text-align:right;color:var(--dsw-alias-label-tertiary,inherit)}",
				".dshdr-history-delta[data-delta=fast]{color:var(--dsw-alias-state-success-primary,#3fb950)}",
				".dshdr-history-delta[data-delta=slow]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
				".dshdr-history-result{display:inline-flex;align-items:center;justify-content:flex-end;gap:6px;text-align:right;color:var(--dsw-alias-label-tertiary,inherit);font-weight:500}",
				".dshdr-history-result-dot{display:inline-block;width:6px;height:6px;border-radius:50%;flex:none;background:var(--dsw-alias-state-success-primary,#3fb950);opacity:.8}",
				".dshdr-history-result[data-tone=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
				".dshdr-history-result[data-tone=error] .dshdr-history-result-dot{background:var(--dsw-alias-state-error-primary,#ec1313);opacity:1}",
				".dshdr-history-result[data-tone=warn]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
				".dshdr-history-result[data-tone=warn] .dshdr-history-result-dot{background:var(--dsw-alias-state-warn-primary,#d29922);opacity:1}",
				"@media (max-width:720px){.dshdr-history-insight{grid-template-columns:minmax(0,1fr)}.dshdr-history-insight>*+*{border-left:0;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18))}}",
				"@media (max-width:560px){.dshdr-history-row{grid-template-columns:minmax(0,1fr) 88px 68px}.dshdr-history-delta,.dshdr-hrow-mini{display:none}}",
				".dshdr-btn.dshdr-panel-diag-btn{height:28px;min-height:28px;padding:0 10px;font-size:12px;line-height:18px;border-radius:var(--dsw-radius-sm,8px);color:var(--dsw-alias-label-secondary,inherit);white-space:nowrap;flex:none}",
				".dshdr-btn.dshdr-panel-diag-btn:hover:not(:disabled){color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-cookie-detail{display:flex;flex-direction:column;gap:8px;margin-top:12px;padding-top:12px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-health-mini{-webkit-appearance:none;appearance:none;display:block;width:52px;height:4px;margin:0;flex:none;border:0;border-radius:999px;overflow:hidden;background:rgba(127,127,127,.18);background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 12%,transparent)}",
			".dshdr-health-mini::-webkit-progress-bar{background:rgba(127,127,127,.18);background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 12%,transparent);border-radius:999px}",
			".dshdr-health-mini[data-tone=ok]::-webkit-progress-value{background:var(--dsw-alias-state-success-primary,#3fb950);border-radius:999px}",
			".dshdr-health-mini[data-tone=warn]::-webkit-progress-value{background:var(--dsw-alias-state-warn-primary,#d29922);border-radius:999px}",
			".dshdr-health-mini[data-tone=error]::-webkit-progress-value{background:var(--dsw-alias-state-error-primary,#ec1313);border-radius:999px}",
			".dshdr-cookie-badge{margin-left:0;padding:0 8px;border-radius:999px;background:color-mix(in srgb,currentColor 14%,transparent);font-size:12px;font-weight:500;line-height:18px}",
			".dshdr-cookie-badge[data-tone=ok]{color:var(--dsw-alias-state-success-primary,#3fb950)}",
			".dshdr-cookie-badge[data-tone=warn]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-cookie-badge[data-tone=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-cookie-body{display:flex;flex-direction:column;gap:12px;padding:0}",
".dshdr-cookie-body progress{-webkit-appearance:none;appearance:none;display:block;width:100%;height:6px;border:0;border-radius:999px;overflow:hidden;background:rgba(127,127,127,.18);background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 12%,transparent);accent-color:var(--dsw-alias-brand-primary,#4d6bfe)}",
			".dshdr-cookie-headline{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 12px}",
			".dshdr-cookie-usage{font-size:20px;font-weight:700;line-height:28px;font-variant-numeric:tabular-nums}",
			".dshdr-cookie-limit{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
			".dshdr-cookie-facts{display:flex;flex-wrap:wrap;gap:8px 24px;margin:0}",
			".dshdr-cookie-fact{display:flex;gap:4px;font-size:12px;line-height:18px;min-width:0}",
			".dshdr-cookie-fact-label{color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-cookie-fact-value{color:var(--dsw-alias-label-primary,inherit);font-weight:500}",
			".dshdr-cookie-options{display:flex;flex-direction:column;margin-top:2px}",
			".dshdr-cookie-option{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 0;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-cookie-option:last-of-type{border-bottom:0}",
			".dshdr-cookie-option-text{display:flex;flex-direction:column;gap:4px;min-width:0}",
			".dshdr-cookie-option-label{font-size:14px;font-weight:400;line-height:22px}",
			".dshdr-cookie-option-hint{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
			".dshdr-cookie-actions{display:flex;justify-content:flex-start}",
			".dshdr-cookie-note{color:var(--dsw-alias-label-tertiary,inherit);margin:0;font-size:12px;line-height:18px}",
			".dshdr-cookie-notes-fold{border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.14));padding-top:8px}",
			".dshdr-cookie-notes-fold>summary{cursor:pointer;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
			// ── 遗留快照候选列表（2026-11-13）：等宽名字 + 右侧大小，超出省略 ──
".dshdr-sweep-list{display:flex;flex-direction:column;gap:4px;margin:2px 0}",
".dshdr-sweep-item{display:flex;align-items:baseline;gap:12px;font-size:12px;line-height:18px;min-width:0}",
".dshdr-sweep-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary,inherit);font-family:var(--ds-font-family-code,ui-monospace,monospace)}",
".dshdr-sweep-size{flex:none;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums}",
			// 2026-11-13：这一行改成上下排列 —— 右侧挤三个控件会把名字压成一截省略号。
			".dshdr-sweep-row{flex-direction:column;align-items:stretch;gap:12px;padding:0 0 14px}",
			".dshdr-sweep-body{display:flex;flex-direction:column;margin-top:12px;padding-top:12px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-sweep-body>.dshdr-set-row:last-child{border-bottom:0;padding-bottom:0}",
			".dshdr-sweep-row .dshdr-set-text{padding-right:0;gap:8px}",
			".dshdr-sweep-row .dshdr-set-actions{justify-content:flex-start;flex-wrap:wrap;gap:8px}",
			".dshdr-sweep-row .dshdr-set-actions{align-items:center;row-gap:12px}",
			".dshdr-sweep-auto{display:inline-flex;align-items:center;gap:8px;margin-left:4px}",
			// ── 2026-11-10 审查 R10：新增卡片/开关元素自身的动效也要能被「减少动效」关掉；
			// 这一段刻意放在样式表末尾，覆盖前面同名的 transition/transform。 ──
			"@media (prefers-reduced-motion:reduce){.dshdr-cookie-body,.dshdr-cookie-option,.dshdr-set-tab,.dshdr-health-chevron,.dshdr-trend-bar{transition:none}.dshdr-time-panel{animation:none}}",
			
			".dshdr-panel-facts{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));margin:0;border:.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2,rgba(127,127,127,.2)));border-radius:var(--dsw-radius-xl,16px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,transparent));overflow:hidden}",
			".dshdr-panel-facts>div{display:flex;flex-direction:column;gap:4px;padding:12px 16px;min-width:0}",
			".dshdr-panel-facts>div+div{border-left:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-panel-facts dt{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-panel-facts dd{margin:0;display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 8px;font-size:14px;font-weight:600;line-height:22px;color:var(--dsw-alias-label-primary,inherit);font-variant-numeric:tabular-nums}",
			".dshdr-fact-main{display:inline-flex;align-items:center;gap:6px}",
			".dshdr-fact-sub{font-size:12px;font-weight:400;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-fact-pill{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:12px;line-height:16px;font-weight:500;font-variant-numeric:tabular-nums;background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 8%,transparent);color:var(--dsw-alias-label-secondary,inherit)}",
			".dshdr-fact-pill[data-delta=fast]{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#3fb950) 14%,transparent);color:var(--dsw-alias-state-success-primary,#3fb950)}",
			".dshdr-fact-pill[data-delta=slow]{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 15%,transparent);color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-fact-dot{display:inline-block;width:6px;height:6px;border-radius:50%;flex:none;background:var(--dsw-alias-label-tertiary,#71717a)}",
			".dshdr-fact-dot[data-tone=ok]{background:var(--dsw-alias-state-success-primary,#3fb950)}",
			".dshdr-fact-dot[data-tone=warn]{background:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-fact-dot[data-tone=error]{background:var(--dsw-alias-state-error-primary,#ec1313)}",
			"@media (max-width:560px){.dshdr-panel-facts{grid-template-columns:1fr}.dshdr-panel-facts>div+div{border-left:0;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}}",
			// ── 清理结果那一行（2026-10-10 第二轮）────────────────────────────
			// 上一轮把回执写进了 `.dshdr-set-hint` —— 那是 12px 的三级灰字，读完
			// 还是「好像没发生什么」。结果行独立、13px、按结果上色（成功绿 / 失败红 /
			// 有没删掉的是警告黄），并排在说明上方，扫一眼就知道成没成。
			".dshdr-set-result{color:var(--dsw-alias-label-secondary,inherit);display:flex;align-items:center;gap:8px;font-size:12px;line-height:18px}",
			".dshdr-set-result[data-tone=ok]{color:var(--dsw-alias-state-success-primary,#3fb950)}",
			".dshdr-set-result[data-tone=warn]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-set-result[data-tone=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			// ── 流畅度（2026-11-06）：只加过渡与入场动画，不改状态机与渲染 ─────
			// 卡片「柔柔出现」：淡入 + 轻微上移；不做退场，清除时立即消失才利落。
			// 只作用于三类结果块，不碰整面板，避免状态刷新时主区持续闪烁。
			"@keyframes dshdr-enter{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}",
			".dshdr-panel-warn,.dshdr-panel-note,.dshdr-panel-history{animation:dshdr-enter .16s ease-out both}",
			// 转圈：官方 Button 不接受 data-busy，所以图标自己带一个可复用的类。
			".dshdr-spin{display:inline-flex;transform-origin:center;animation:dshdr-spin .9s cubic-bezier(.45,.05,.55,.95) infinite}",
			// ── 2026-12-24：重启回执轻提示（插件自己的卡片，替代官方 Toast 的灰胶囊）──────────
			// 版式：[✓] 重启完成 ····· 查看详情 › / 窗口恢复耗时 29.0 秒；底部 2px 倒计时细线。
			// 视觉沿用面板卡片：bg-layer-2 底、1px border-l2 边、圆角 14、lv3 阴影；颜色全走 --dsw-* token。
			// 顶部居中固定（与 DSH 自己的 Toast 同一落点）；z-index 1100，与官方 Toast 同层。
			// ── 2026-12-26：重启轻提示（雕塑胶囊 + 弹性入场/退场 + 柔和呼吸光晕与流光） ──
			// 高度约 54–56px、圆角 999px、左侧 36px 圆图标配 10px 左边距实现同心圆角；
			// 「正在重启…」去掉底部切边条，改用图标呼吸光环 + 极淡流光；「重启完成」保留居中内缩 30px 的细进度线。
			".dshdr-toast{position:fixed;top:22px;left:50%;z-index:1100;box-sizing:border-box;width:min(392px,calc(100vw - 32px));overflow:hidden;border:.5px solid color-mix(in srgb,var(--dsw-alias-label-primary,#fff) 16%,transparent);border-radius:999px;background-color:color-mix(in srgb,var(--dsw-alias-bg-base,#1c1c1e) 92%,transparent);background-image:linear-gradient(180deg,color-mix(in srgb,var(--dsw-alias-label-primary,#fff) 5%,transparent) 0%,transparent 100%);backdrop-filter:blur(20px) saturate(140%);-webkit-backdrop-filter:blur(20px) saturate(140%);color:var(--dsw-alias-label-primary,inherit);box-shadow:inset 0 1px 0 rgba(255,255,255,.1),0 14px 36px -10px rgba(0,0,0,.36),0 3px 10px rgba(0,0,0,.18);font-family:var(--dsw-font-family,inherit);pointer-events:auto;transform:translateX(-50%);transition:border-color .18s ease,box-shadow .18s ease;animation:dshdr-toast-in .38s cubic-bezier(.22,1.15,.36,1) both,dshdr-toast-out .28s cubic-bezier(.4,0,1,1) var(--dshdr-toast-hold,6000ms) forwards}",
			".dshdr-toast[data-tone=info]{width:auto;min-width:264px;max-width:min(392px,calc(100vw - 32px))}",
			".dshdr-toast[data-tone=info]::after{content:'';position:absolute;inset:0;pointer-events:none;background:linear-gradient(108deg,transparent 28%,color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe)) 9%,transparent) 48%,transparent 68%);transform:translateX(-110%);animation:dshdr-toast-sheen 2.6s ease-in-out .25s infinite}",
			".dshdr-toast-hit{position:relative;z-index:1;box-sizing:border-box;display:flex;align-items:center;gap:12px;width:100%;margin:0;padding:9px 20px 9px 10px;border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;appearance:none;-webkit-appearance:none}",
			"div.dshdr-toast-hit{cursor:default}",
			".dshdr-toast-hit:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,rgba(77,107,254,.75)));outline-offset:-2px;border-radius:999px}",
			".dshdr-toast-icon{position:relative;flex:none;display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;border-radius:50%;background:rgba(63,185,80,.14);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#3fb950) 15%,transparent);color:var(--dsw-alias-state-success-primary,#3fb950)}",
			".dshdr-toast[data-tone=success] .dshdr-toast-icon svg{animation:dshdr-toast-pop .38s cubic-bezier(.22,1.25,.36,1) .08s both}",
			".dshdr-toast[data-tone=info] .dshdr-toast-icon{background:rgba(77,107,254,.14);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe)) 15%,transparent);color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe))}",
			".dshdr-toast[data-tone=info] .dshdr-toast-icon::before{content:'';position:absolute;inset:0;border-radius:50%;border:1.5px solid currentColor;opacity:0;pointer-events:none;animation:dshdr-toast-halo 1.8s cubic-bezier(.2,.6,.3,1) infinite}",
			".dshdr-toast-spin{box-sizing:border-box;width:16px;height:16px;border-radius:50%;border:1.8px solid color-mix(in srgb,currentColor 22%,transparent);border-top-color:currentColor;animation:dshdr-spin .9s cubic-bezier(.45,.05,.55,.95) infinite}",
			".dshdr-toast-text{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1 1 auto}",
			".dshdr-toast-title{font-size:14px;line-height:19px;font-weight:600;letter-spacing:.01em;color:var(--dsw-alias-label-primary,inherit);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
			".dshdr-toast-meta{font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary,inherit);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}",
			".dshdr-toast-action{flex:none;display:inline-flex;align-items:center;gap:1px;margin-left:6px;padding:4px 8px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe)) 12%,transparent);font-size:12px;line-height:16px;font-weight:500;color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe));white-space:nowrap;transition:background-color .16s ease}",
			".dshdr-toast-progress{position:absolute;left:30px;right:30px;bottom:0;height:1.5px;border-radius:999px;transform-origin:left center;background:var(--dsw-alias-state-success-primary,#3fb950);opacity:.72;animation:dshdr-toast-progress var(--dshdr-toast-hold,6000ms) linear forwards}",
			".dshdr-toast[data-tone=info] .dshdr-toast-progress{display:none}",
			"@media (hover:hover){.dshdr-toast:has(.dshdr-toast-hit:hover){border-color:color-mix(in srgb,var(--dsw-alias-label-primary,#fff) 26%,transparent);box-shadow:inset 0 1px 0 rgba(255,255,255,.14),0 18px 42px -10px rgba(0,0,0,.42),0 5px 12px rgba(0,0,0,.22)}.dshdr-toast-hit:hover .dshdr-toast-action{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe)) 20%,transparent)}}",
			"@keyframes dshdr-toast-in{0%{opacity:0;transform:translate(-50%,-18px) scale(.91);filter:blur(4px)}65%{opacity:1}100%{opacity:1;transform:translate(-50%,0) scale(1);filter:blur(0)}}",
			"@keyframes dshdr-toast-out{0%{opacity:1;transform:translate(-50%,0) scale(1);filter:blur(0)}100%{opacity:0;transform:translate(-50%,-10px) scale(.95);filter:blur(2px)}}",
			"@keyframes dshdr-toast-progress{from{transform:scaleX(1)}to{transform:scaleX(0)}}",
			"@keyframes dshdr-toast-halo{0%{opacity:.48;transform:scale(.95)}100%{opacity:0;transform:scale(1.28)}}",
			"@keyframes dshdr-toast-sheen{0%{transform:translateX(-110%)}55%,100%{transform:translateX(120%)}}",
			"@keyframes dshdr-toast-pop{0%{opacity:0;transform:scale(.62)}65%{opacity:1;transform:scale(1.08)}100%{opacity:1;transform:scale(1)}}",
			"@media (prefers-reduced-motion:reduce){.dshdr-toast{animation:dshdr-toast-out .28s ease var(--dshdr-toast-hold,6000ms) forwards}.dshdr-toast-progress,.dshdr-toast-spin,.dshdr-toast[data-tone=info]::after,.dshdr-toast[data-tone=info] .dshdr-toast-icon::before,.dshdr-toast[data-tone=success] .dshdr-toast-icon svg{animation:none}.dshdr-toast,.dshdr-toast-action,.dshdr-field-icon{transition:none}}",
			// ── 日历定时计划与自绘日期/重复选择器（issue #11 体验重设计）──
			".dshdr-plans{display:flex;flex-direction:column;gap:0;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-plan-notice{padding:8px 0 0;color:var(--dsw-alias-state-success-primary,#3fb950)}",
			".dshdr-plans-quickbar{display:flex;align-items:center;flex-wrap:wrap;gap:6px;padding:12px 0 6px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.16))}",
			".dshdr-plans-quick-label{font-size:11px;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit);margin-right:2px;flex:none}",
			".dshdr-plan-quick-chip{box-sizing:border-box;min-height:24px;padding:0 8px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:11px;line-height:16px;font-variant-numeric:tabular-nums;cursor:pointer;white-space:nowrap}",
			".dshdr-plan-quick-chip:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary,#4d6bfe);color:var(--dsw-alias-brand-primary,#4d6bfe);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 10%,transparent)}",
			".dshdr-plan-quick-chip[data-selected=\"1\"]{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 45%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 14%,transparent);font-weight:600}",
			".dshdr-plan-quick-chip:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-plan-quick-chip:disabled{opacity:.45;cursor:not-allowed}",
			".dshdr-plans-foot{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 12px;padding:10px 0 12px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.16))}",
			".dshdr-plans-foot[data-quick=\"1\"]{padding-top:6px;border-top:0}",
			".dshdr-plans-foot[data-empty=\"1\"]{border-top:0}",
			".dshdr-plans-foot-actions{display:flex;align-items:center;gap:8px;flex:none}",
			".dshdr-plans-count{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}",
			".dshdr-plans-clear-ended{box-sizing:border-box;min-height:28px;padding:0 10px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-tertiary,inherit);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap}",
			".dshdr-plans-clear-ended:hover:not(:disabled){color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}",
			".dshdr-plans-clear-ended:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-plans-add{box-sizing:border-box;display:inline-flex;align-items:center;gap:4px;min-height:28px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap;flex:none}",
			".dshdr-plans-add:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));border-color:var(--dsw-alias-brand-primary,#4d6bfe);color:var(--dsw-alias-brand-primary,#4d6bfe)}",
			".dshdr-plans-add:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-plans-add:disabled{opacity:.45;cursor:not-allowed}",
			".dshdr-plans-list{display:flex;flex-direction:column}",
			".dshdr-plan-slot{border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));padding:4px 0}",
			".dshdr-plan-slot:last-child{border-bottom:0}",
			// 与上方 .dshdr-field 共用固定 4 列网格（内容 / 时刻芯片 / 编辑 / 开关），删除收进编辑器。
			".dshdr-plan-row{display:grid;grid-template-columns:minmax(0,1fr) 120px 60px 36px;align-items:center;column-gap:10px;min-height:50px;padding:12px 0;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-plan-row:last-child{border-bottom:0}",
			".dshdr-plan-copy{display:flex;flex-direction:column;gap:3px;min-width:0}",
			".dshdr-plan-title-row{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}",
			".dshdr-plan-kind{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:600;line-height:16px;background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 14%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe);flex:none}",
			".dshdr-plan-kind[data-kind=shutdown]{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 15%,transparent);color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-plan-kind[data-paused=\"1\"]{background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 10%,transparent);color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-plan-label{font-size:14px;font-weight:500;line-height:20px;color:var(--dsw-alias-label-primary,inherit);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums}",
			".dshdr-plan-label[data-paused=\"1\"]{color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-plan-cadence-inline{font-size:12px;font-weight:400;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit);white-space:nowrap}",
			".dshdr-plan-summary{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,inherit);font-variant-numeric:tabular-nums}",
			".dshdr-plan-summary[data-paused=\"1\"]{color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-plan-badge{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,inherit);padding:0 6px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25))}",
			".dshdr-plan-mode{color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-plan-mode[data-force=\"1\"]{color:var(--dsw-alias-state-warn-primary,#d29922);font-weight:500}",
			".dshdr-plan-mode-btn{appearance:none;display:inline-flex;align-items:center;margin-left:6px;padding:0 6px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:11px;line-height:16px;cursor:pointer;vertical-align:middle;white-space:nowrap;transition:background-color .14s ease,border-color .14s ease,color .14s ease}",
			".dshdr-plan-mode-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));border-color:var(--dsw-alias-border-l3,rgba(127,127,127,.45));color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-plan-mode-btn[data-force=\"1\"]{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 12%,transparent);color:var(--dsw-alias-state-warn-primary,#d29922);font-weight:500}",
			".dshdr-plan-mode-btn[data-force=\"1\"]:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 20%,transparent)}",
			".dshdr-plan-mode-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-plan-mode-btn:disabled{opacity:.5;cursor:not-allowed}",
			".dshdr-plan-follow-note{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-plan-time-col,.dshdr-plan-edit-col,.dshdr-plan-sw-col{display:flex;align-items:center;justify-content:flex-end;min-width:0}",
			".dshdr-plan-delete{min-height:28px;padding:2px 8px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-tertiary,inherit);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap}",
			".dshdr-plan-delete:hover:not(:disabled){color:var(--dsw-alias-state-error-primary,#ec1313);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ec1313) 10%,transparent)}",
			".dshdr-plan-delete[data-confirm=\"1\"]{color:var(--dsw-alias-state-error-primary,#ec1313);font-weight:600;background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ec1313) 12%,transparent)}",
			".dshdr-plan-delete:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-plan-dup{min-height:28px;padding:2px 8px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap}",
			".dshdr-plan-dup:hover:not(:disabled){color:var(--dsw-alias-brand-primary,#4d6bfe);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}",
			".dshdr-plan-dup:disabled{opacity:.45;cursor:not-allowed}",
			".dshdr-plan-dup:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-plan-next{display:flex;align-items:center;gap:6px;min-width:0;white-space:nowrap}",
			".dshdr-plan-next-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".dshdr-plan-next .dshdr-plan-mode-btn{margin-left:0;flex:none;white-space:nowrap}",
			"@keyframes dshdr-modal-fade{0%{opacity:0}100%{opacity:1}}",
			".dshdr-plan-modal-backdrop{position:fixed;inset:0;z-index:1040;display:flex;align-items:center;justify-content:center;padding:20px;box-sizing:border-box;background:rgba(0,0,0,.48);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);animation:dshdr-modal-fade .14s ease-out}",
			".dshdr-plan-modal{width:min(520px,calc(100vw - 32px));max-height:calc(100vh - 40px);overflow-y:auto;overscroll-behavior:contain;box-sizing:border-box}",
			".dshdr-plan-editor{display:flex;flex-direction:column;gap:12px;margin:0;padding:16px 18px;border:.5px solid color-mix(in srgb,var(--dsw-alias-label-primary,#fff) 16%,transparent);border-radius:14px;background-color:var(--dsw-alias-bg-base,#1b1b1d);background-image:linear-gradient(var(--dsw-alias-bg-layer-2,rgba(255,255,255,.04)),var(--dsw-alias-bg-layer-2,rgba(255,255,255,.04)));box-shadow:inset 0 1px 0 rgba(255,255,255,.06),0 24px 60px -12px rgba(0,0,0,.55);outline:none}",
			".dshdr-plan-editor-head{display:flex;align-items:center;justify-content:space-between;gap:8px}",
			".dshdr-plan-editor-head-actions{display:inline-flex;align-items:center;gap:8px;flex:none}",
			".dshdr-plan-editor-title{font-size:14px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-plan-editor-esc{padding:1px 6px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.26));border-radius:5px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-plan-modal-close{appearance:none;display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary,inherit);font:inherit;font-size:18px;line-height:1;cursor:pointer}",
			".dshdr-plan-modal-close:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-plan-modal-close:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-plan-editor-quick{display:flex;align-items:center;flex-wrap:wrap;gap:6px;padding-bottom:8px;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.16))}",
			".dshdr-plan-grid{display:grid;grid-template-columns:76px minmax(0,1fr);align-items:center;gap:10px 12px}",
			".dshdr-plan-field-label{color:var(--dsw-alias-label-secondary,inherit);font-size:12px;line-height:18px}",
			".dshdr-plan-inline{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0}",
			".dshdr-plan-custom-every{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px}",
			".dshdr-plan-preview{display:flex;flex-direction:column;gap:4px;padding:8px 10px;border-radius:var(--dsw-radius-sm,8px);background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 6%,transparent);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}",
			".dshdr-plan-preview-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}",
			".dshdr-plan-preview-label{color:var(--dsw-alias-label-tertiary,inherit);flex:none}",
			".dshdr-plan-preview-times{color:var(--dsw-alias-label-primary,inherit);font-weight:500}",
			".dshdr-plan-preview-empty{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-plan-dst-tag{font-size:11px;color:var(--dsw-alias-label-tertiary,inherit);cursor:help;white-space:nowrap;flex:none}",
			".dshdr-plan-warns{display:flex;flex-direction:column;gap:6px}",
			".dshdr-plan-warn{margin:0;padding:7px 10px;border-radius:var(--dsw-radius-sm,8px);font-size:12px;line-height:18px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 6%,transparent);color:var(--dsw-alias-label-secondary,inherit)}",
			".dshdr-plan-warn[data-tone=warn]{border-left:3px solid var(--dsw-alias-state-warn-primary,#d29922);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 11%,transparent);color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-seg{display:inline-flex;flex-wrap:wrap;gap:4px;min-width:0}",
			".dshdr-seg-btn{box-sizing:border-box;min-height:28px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.3));border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap}",
			".dshdr-seg-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-seg-btn[aria-pressed=\"true\"]{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 14%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 45%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe);font-weight:600}",
			".dshdr-seg-btn[data-kind=shutdown][aria-pressed=\"true\"]{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 15%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 45%,transparent);color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-seg-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-weekdays{display:flex;flex-wrap:wrap;gap:6px}",
			".dshdr-weekday-chip{box-sizing:border-box;min-width:30px;height:28px;padding:0 8px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.3));border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:12px;line-height:18px;cursor:pointer}",
			".dshdr-weekday-chip:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}",
			".dshdr-weekday-chip[aria-pressed=\"true\"]{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 16%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 48%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe);font-weight:600}",
			".dshdr-weekday-chip:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-plan-text{box-sizing:border-box;width:100%;max-width:260px;height:30px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));border-radius:var(--dsw-radius-md,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px}",
			".dshdr-plan-text:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#4d6bfe);box-shadow:0 0 0 2.5px color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 22%,transparent)}",
			".dshdr-plan-num{width:68px;max-width:68px}",
			".dshdr-plan-editor-foot{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding-top:8px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-plan-editor-foot-left,.dshdr-plan-editor-foot-right{display:flex;align-items:center;gap:6px}",
			".dshdr-plan-btn{box-sizing:border-box;min-height:30px;padding:0 12px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap}",
			".dshdr-plan-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}",
			".dshdr-plan-btn[data-primary=\"1\"]{background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary,#4d6bfe));border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff);font-weight:500}",
			".dshdr-plan-btn[data-primary=\"1\"]:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,rgba(77,107,254,.85))}",
			".dshdr-plan-btn:disabled{opacity:.45;cursor:not-allowed}",
			".dshdr-plan-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-repeat-trigger{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:space-between;gap:8px;min-width:120px;height:30px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));border-radius:var(--dsw-radius-md,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}",
			".dshdr-repeat-trigger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));border-color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-repeat-trigger[aria-expanded=\"true\"]{border-color:var(--dsw-alias-brand-primary,#4d6bfe);box-shadow:0 0 0 2.5px color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 22%,transparent)}",
			".dshdr-repeat-trigger:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-repeat-panel{position:fixed;z-index:1084;display:flex;flex-direction:column;gap:2px;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);overflow-y:auto;box-sizing:border-box;padding:6px;border:.5px solid color-mix(in srgb,var(--dsw-alias-label-primary,#fff) 16%,transparent);border-radius:var(--dsw-radius-md,12px);background-color:var(--dsw-alias-bg-base,#14161b);background-image:linear-gradient(var(--dsw-alias-bg-layer-2,rgba(255,255,255,.05)),var(--dsw-alias-bg-layer-2,rgba(255,255,255,.05)));backdrop-filter:blur(20px) saturate(140%);-webkit-backdrop-filter:blur(20px) saturate(140%);box-shadow:inset 0 1px 0 rgba(255,255,255,.08),0 14px 36px -10px rgba(0,0,0,.36),0 3px 10px rgba(0,0,0,.18);transform-origin:top center;animation:dshdr-pop-in .18s cubic-bezier(.22,1.15,.36,1) both}",
			".dshdr-repeat-opt{box-sizing:border-box;width:100%;min-height:28px;padding:4px 10px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px;text-align:left;cursor:pointer;white-space:nowrap}",
			".dshdr-repeat-opt:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}",
			".dshdr-repeat-opt[data-selected=\"1\"]{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 14%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe);font-weight:600}",
			".dshdr-date-trigger{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:space-between;gap:8px;min-width:136px;height:30px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));border-radius:var(--dsw-radius-md,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px;font-variant-numeric:tabular-nums;cursor:pointer}",
			".dshdr-date-trigger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));border-color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-date-trigger[aria-expanded=\"true\"]{border-color:var(--dsw-alias-brand-primary,#4d6bfe);box-shadow:0 0 0 2.5px color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 22%,transparent)}",
			".dshdr-date-trigger:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-date-panel{position:fixed;z-index:1082;display:flex;flex-direction:column;gap:8px;width:256px;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);overflow-y:auto;box-sizing:border-box;padding:10px;border:.5px solid color-mix(in srgb,var(--dsw-alias-label-primary,#fff) 16%,transparent);border-radius:var(--dsw-radius-md,14px);background-color:var(--dsw-alias-bg-base,#14161b);background-image:linear-gradient(var(--dsw-alias-bg-layer-2,rgba(255,255,255,.05)),var(--dsw-alias-bg-layer-2,rgba(255,255,255,.05)));backdrop-filter:blur(20px) saturate(140%);-webkit-backdrop-filter:blur(20px) saturate(140%);box-shadow:inset 0 1px 0 rgba(255,255,255,.08),0 14px 36px -10px rgba(0,0,0,.36),0 3px 10px rgba(0,0,0,.18);transform-origin:top center;animation:dshdr-pop-in .18s cubic-bezier(.22,1.15,.36,1) both}",
			".dshdr-date-input-row{display:flex;flex-direction:column;gap:4px}",
			".dshdr-date-input-err{font-size:11px;line-height:14px;color:var(--dsw-alias-state-error-primary,#ec1313);text-align:center}",
			".dshdr-date-head{display:flex;align-items:center;justify-content:space-between;gap:4px}",
			".dshdr-date-nav-group{display:inline-flex;align-items:center;gap:2px}",
			".dshdr-date-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,inherit);font-variant-numeric:tabular-nums}",
			".dshdr-date-nav{box-sizing:border-box;width:24px;height:26px;padding:0;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:14px;cursor:pointer}",
			".dshdr-date-nav:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-date-grid{display:grid;grid-template-columns:repeat(7,1fr);gap:2px;text-align:center}",
			".dshdr-date-dow{font-size:11px;line-height:20px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-date-day{box-sizing:border-box;height:28px;padding:0;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;font-variant-numeric:tabular-nums;cursor:pointer}",
			".dshdr-date-day:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}",
			".dshdr-date-day[data-outside=\"1\"]{color:var(--dsw-alias-label-tertiary,inherit);opacity:.45}",
			".dshdr-date-day[data-today=\"1\"]{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 45%,transparent)}",
			".dshdr-date-day[data-selected=\"1\"]{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 18%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe);font-weight:600}",
			".dshdr-date-foot{display:flex;align-items:center;gap:6px;padding-top:6px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-date-quick{flex:1 1 0;min-height:26px;padding:0 6px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.24));border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:12px;cursor:pointer}",
			".dshdr-date-quick:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,inherit)}",
			"@media (prefers-reduced-motion:reduce){.dshdr-date-panel,.dshdr-repeat-panel,.dshdr-plan-modal-backdrop{animation:none}}",
			".dshdr-breaker-inline{display:inline-flex;align-items:center;gap:4px}",
			".dshdr-breaker-editor{grid-column:1/-1;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 12px;margin-top:8px;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.22));border-radius:var(--dsw-radius-md,10px);background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 5%,transparent)}",
			".dshdr-breaker-fields{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;font-size:12px;color:var(--dsw-alias-label-secondary,inherit)}",
			".dshdr-breaker-sep{color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-breaker-actions{display:flex;align-items:center;gap:6px;margin-left:auto}",
			".dshdr-breaker-num{box-sizing:border-box;width:50px;height:30px;padding:0 6px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));border-radius:var(--dsw-radius-md,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px;text-align:center;font-variant-numeric:tabular-nums;-moz-appearance:textfield;appearance:textfield}",
			".dshdr-breaker-num::-webkit-inner-spin-button,.dshdr-breaker-num::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}",
			".dshdr-breaker-num:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#4d6bfe);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 22%,transparent)}",
			".dshdr-breaker-unit{font-size:12px;color:var(--dsw-alias-label-tertiary,inherit);white-space:nowrap}",
			"@media (max-width:520px){.dshdr-plan-row{grid-template-columns:minmax(0,1fr) auto 36px}.dshdr-plan-time-col{display:none}.dshdr-plan-grid{grid-template-columns:minmax(0,1fr);gap:6px}}",
			...ClaudeTheme.styleRules(),
		].join("");

		// 样式必须跟随本次工厂执行更新。旧实现「同名标签存在就跳过」会在 HMR/插件重载后
		// 留下旧 CSS：新 JS 已渲染行内编辑，旧 .dshdr-field 仍按列排列（2026-12-01 真机）。
		// 标签只创建一个，但每次都用本次 CSS 覆盖其内容。
		function inject() {
			if (typeof document !== "undefined") {
				let tag = document.querySelector("style[data-plugin-css=" + JSON.stringify(CSS_TAG_ID) + "]");
				if (tag === null) {
					tag = document.createElement("style");
					tag.dataset.pluginCss = CSS_TAG_ID;
					document.head.appendChild(tag);
				}
				tag.dataset.plugin = ID;
				tag.textContent = CSS;
			}
		}
		return { tagId: CSS_TAG_ID, css: CSS, inject };
		})();
		Styles.inject();
		// ── §7 宿主路由访问模块（HostApi：fetch / status / restart / prefs / ack） ──
		const HostApi = (() => {
		/** Bound both transport and JSON-body reading; a timeout is not proof of rejection. */
		let statusEpoch = 0;
		let inFlightStatus = null;
		let inFlightStatusEpoch = -1;
		function invalidateStatusCache() {
			statusEpoch += 1;
			inFlightStatus = null;
		}
		async function fetchJSON(url, options) {
			const shouldInvalidate = String(options?.method ?? "GET").toUpperCase() !== "GET"
				&& options?.skipStatusInvalidation !== true;
			if (shouldInvalidate) invalidateStatusCache();
			const fetchOptions = options ? Object.assign({}, options) : undefined;
			if (fetchOptions) delete fetchOptions.skipStatusInvalidation;
			const controller = typeof AbortController === "function" ? new AbortController() : null;
			let timeout;
			try {
				return await Promise.race([
					(async () => {
						const response = await fetch(url, Object.assign({}, fetchOptions, controller ? {signal:controller.signal} : {}));
						const body = await response.json();
						return {response, body};
					})(),
					new Promise((_, reject) => { timeout = window.setTimeout(() => {
						controller?.abort();
						reject(new Error(t("requestTimedOut")));
					}, REQUEST_TIMEOUT_MS); }),
				]);
			} finally {
				window.clearTimeout(timeout);
				if (shouldInvalidate) invalidateStatusCache();
			}
		}

		async function savePreference(query) {
			try {
				const {response, body} = await fetchJSON(PREFS_ROUTE + "?" + query, {method:"POST",credentials:"same-origin"});
				// 明确拒绝（HTTP 非 2xx 或 ok:false）不是「响应丢失」：不能把读回旧值包装成成功。
				if (!response.ok || !body?.ok) return { ok: false, error: body?.error || t("statusUnavailable") };
				// 2026-12-02：任何设置写入成功后都刷新共享状态 —— 入口角标、标题栏染色、
				// 下次定时、临期提醒全读这份状态。放在这里而不是逐个调用点补 if：
				// 此前漏了「入口标记」，小圆点要等 15 秒才消失；以后新增设置项自动生效。
				try { restartStore.getSnapshot(null).refresh(); } catch { /* 状态服务未就绪时忽略 */ }
				return body;
			} catch (cause) {
				// A lost response cannot prove the write failed. Read back before showing a value.
				const status = await fetchStatus();
				return {reconciled:true,status,error:t("settingSaveUncertain") + String(cause?.message ?? cause)};
			}
		}

		const recoveryAcks = new Set();
		let recoveryAckError = "";
		// DR-RESTART-PERF-20261122：启动时先问一次「本次 recoveryId」，别等全量 /status。
		// 全量那一路在 pending 时会同步跑 CIM（guard + restartState + 诊断），
		// 回执却要等它完事才能发出。这里并行一个轻量查询，全量照常进行，互不阻塞。
		// 非重启启动：查询很快返回 null，不新增固定等待，也不改变原有加载顺序。
		(async () => {
			const started = Date.now();
			try {
				const {response, body} = await fetchJSON(STATUS_ROUTE + "?recoveryOnly=1", { method: "GET" });
				if (response.ok && body?.ok === true && typeof body.recoveryId === "string") {
					acknowledgeRecovery(body.recoveryId, Date.now() - started);
				}
			} catch { /* 轻量通道不可用：全量 /status 里的 acknowledgeRecovery 仍会兜底 */ }
		})();
		function acknowledgeRecovery(id, elapsedMs) {
			if (typeof id !== "string") { recoveryAckError = ""; return; }
			if (recoveryAcks.has(id)) return;
			recoveryAcks.add(id);
			// Acknowledge only after a renderer frame, not merely after finding a socket.
			window.requestAnimationFrame(() => {
				const queryMs = typeof elapsedMs === "number" && Number.isFinite(elapsedMs) ? Math.max(0, Math.round(elapsedMs)) : null;
				const suffix = queryMs !== null ? "&queryMs=" + String(queryMs) : "";
				fetchJSON(PREFS_ROUTE + "?clientReady=" + encodeURIComponent(id) + suffix, {method:"POST"})
					.then(({response,body}) => {
						if (!response.ok || body?.ok !== true) throw new Error("client-recovery-not-saved");
						recoveryAckError = "";
						reportClientTiming(id);
						try { restartStore.getSnapshot(null).refresh(); } catch { /* 尚未初始化 */ }
						// 2026-12-18：回执成功 → 弹一次「重启完成」轻提示（等状态带回耗时）。
						try { restartStore.noteRecovery(id); } catch { /* 提示失败不影响回执 */ }
					}).catch(() => {
						recoveryAcks.delete(id);
						recoveryAckError = t("recoveryAckFailed");
					});
			});
		}
		/**
		 * 复制文本到剪贴板（2026-12-11）。
		 *
		 * 拿不到 clipboard API 时返回 false，由调用方降级成「显示文本让用户手动复制」——
		 * 不能因为复制失败就把诊断内容吞掉。
		 * @param {string} text - 要复制的文本。
		 * @returns {Promise<boolean>} 是否复制成功。
		 */
		async function copyText(text) {
			try {
				const clip = typeof navigator === "object" && navigator !== null ? navigator.clipboard : undefined;
				if (clip !== undefined && clip !== null && typeof clip.writeText === "function") {
					await clip.writeText(text);
					return true;
				}
			} catch { /* 落到手动复制 */ }
			return false;
		}

		/**
		 * 把界面这边的耗时节点报给宿主（2026-12-11）。
		 *
		 * 回执偶尔拖到 50 秒以上，光看 hostReadyAt→clientReadyAt 分不清是「页面加载慢」
		 * 还是「插件挂载慢」。这里只报 performance 的几个节点，宿主写一行日志，不参与判定。
		 * @param {string} id - 本次重启的 nonce。
		 */
		function reportClientTiming(id) {
			try {
				const perf = typeof window === "object" && window !== null && typeof window.performance === "object" && window.performance !== null ? window.performance : null;
				const nav = perf !== null && typeof perf.getEntriesByType === "function" ? perf.getEntriesByType("navigation")[0] : null;
				const pageMs = perf !== null && typeof perf.now === "function" ? Math.round(perf.now()) : null;
				const domMs = nav !== null && Number.isFinite(nav.domContentLoadedEventEnd) ? Math.round(nav.domContentLoadedEventEnd) : null;
				const loadMs = nav !== null && Number.isFinite(nav.loadEventEnd) && nav.loadEventEnd > 0 ? Math.round(nav.loadEventEnd) : null;
				const ackMs = Math.round(Date.now() - CLIENT_MOUNT_AT);
				const ready = typeof document === "object" && document !== null ? String(document.readyState ?? "") : "";
				const parts = ["?clientTiming=" + encodeURIComponent(id), "ackMs=" + String(ackMs), "ready=" + encodeURIComponent(ready)];
				if (pageMs !== null) parts.push("pageMs=" + String(pageMs));
				if (domMs !== null) parts.push("domMs=" + String(domMs));
				if (loadMs !== null) parts.push("loadMs=" + String(loadMs));
				void fetchJSON(PREFS_ROUTE + parts.join("&"), { method: "POST", skipStatusInvalidation: true }).catch(() => {});
			} catch { /* 诊断失败不影响回执 */ }
		}

		/**
		 * 问一次宿主：这是不是 Electron 桌面版、现在有多少活在跑、有没有挂起的等待。
		 *
		 * `blocked` 表示宿主的**硬拦**已经生效（插件正在安装/更新，且记录里的
		 * 进程还活着）—— 那种情况下不能再说「仍可重启」。`waiting` 表示宿主
		 * 已挂起「等空闲再重启」，界面据此把等待按钮变成「取消等待」。
		 * @returns {Promise<{ statusAvailable: boolean, statusError: string, desktop: boolean | null, guardHint: string, blocked: boolean, waiting: boolean }>} 状态。
		 */
		// 返回浅拷贝快照，嵌套字段（restartOp/schedule/historyStats 等）在各组件间共享，调用方必须只读。
		async function fetchStatus(fresh = false) {
			if (!fresh && inFlightStatus !== null && inFlightStatusEpoch === statusEpoch) {
				const sharedEpoch = inFlightStatusEpoch;
				const shared = await inFlightStatus;
				if (statusEpoch === sharedEpoch) return { ...shared };
				return fetchStatus(true);
			}
			const requestEpoch = statusEpoch;
			const pending = fetchStatusUncached();
			if (!fresh) {
				inFlightStatus = pending;
				inFlightStatusEpoch = requestEpoch;
			}
			try {
				const snapshot = await pending;
				if (!fresh && statusEpoch !== requestEpoch) return fetchStatus(true);
				return { ...snapshot };
			} finally {
				if (inFlightStatus === pending) inFlightStatus = null;
			}
		}
		async function fetchStatusUncached() {
			try {
				const {response, body} = await fetchJSON(STATUS_ROUTE, { method: "GET" });
				if (response.ok && body !== null && typeof body === "object" && typeof body.desktop === "boolean") {
					acknowledgeRecovery(body.recoveryId);
					return {
						serverNow: body.serverNow,
						menuTraceEnabled: body.menuTraceEnabled === true,
						requestExpiry: body.requestExpiry === true,
						countdownSeconds: body.countdownSeconds,
							// 2026-11-27：宿主侧算好的历史摘要 + 明细（带缓存）。
						// 明细也走这里：面板只允许一条 5 秒轮询，不能再单发 /api/history。
						historyCount: typeof body.historyCount === "number"
							? body.historyCount
							: (Array.isArray(body.historyItems) ? body.historyItems.length : 0),
						historyStats: body.historyStats ?? null,
						historyItems: Array.isArray(body.historyItems) ? body.historyItems : [],
						schedule: body.schedule ?? null,
						// 2026-12-01：下一次定时（逐项 + 最早一条），界面据此常显与临期提醒。
						scheduleNext: body.scheduleNext ?? null,
						scheduleNextAll: Array.isArray(body.scheduleNextAll) ? body.scheduleNextAll : [],
						// 2026-12-28：间隔重启被「取消本次」顺延后的时刻（ISO），界面据此显示「恢复原计划」。
						scheduleIntervalDeferred: typeof body.scheduleIntervalDeferred === "string" ? body.scheduleIntervalDeferred : null,
						// 2026-12-03 自查：这里把 /status 的字段逐个挑出来重建，
						// 新加的字段不写进来就会被静默丢掉 —— 「已推迟到 …」因此不显示。
						schedulePostponed: body.schedulePostponed ?? null,
						// 2026-12-11：最近一次错过的定时（到点时应用没开 / 窗口过了）。
						scheduleMissed: body.scheduleMissed ?? null,
						scheduleUnavailable: body.scheduleUnavailable === true,
						scheduleRollbackFailed: body.scheduleRollbackFailed === true,
						// 2026-12-11：最近一次定时执行的计划/实际时刻（偏差）。
						scheduleLastFire: body.scheduleLastFire ?? null,
						// 2026-12-11：版本号与宿主可用性（此前宿主发了、界面没显示）。
						// 注意：这里逐字段重建，enabled / platformAuth 不写进来就永远是 undefined。
						enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
						platformAuth: body.platformAuth !== null && typeof body.platformAuth === "object" ? body.platformAuth : null,
						version: typeof body.version === "string" ? body.version : null,
						hostEnabled: hostStateOf(body).enabled,
						hostDisabledReason: hostStateOf(body).reason,
						statusAvailable: true,
						statusError: recoveryAckError,
						desktop: body.desktop === true,
						guardHint: guardHintOf(body),
						tasksKnown: typeof body.guard?.tasks?.known === "boolean" ? body.guard.tasks.known : null,
						// 2026-11-27 真机反馈：面板一边写「无任务在跑」，一边又警告「有任务在跑」。
						// known 只表示「核得出来」，active 才是「真的有任务」——两个都带出去。
						tasksActive: typeof body.guard?.tasks?.active === "boolean" ? body.guard.tasks.active : null,
						tasksTurns: Number.isFinite(body.guard?.tasks?.turns) ? Number(body.guard.tasks.turns) : null,
						tasksQueued: Number.isFinite(body.guard?.tasks?.queued) ? Number(body.guard.tasks.queued) : null,
						tasksJobs: Number.isFinite(body.guard?.tasks?.jobs) ? Number(body.guard.tasks.jobs) : null,
						// 2026-12-18 晚：正在跑的会话（带 id，可点击跳转）与后台任务名；等待时显示「在等谁」也用它。
						guardSessions: guardSessionsOf(body),
						guardJobs: guardJobsOf(body),
						blocked: body.guard !== null && typeof body.guard === "object" && body.guard.blocked === true,
						waiting: body.waiting !== null && typeof body.waiting === "object",
				// 批 2：等待时长要能显示，所以保留 since / maxMs（之前只压成布尔，时间信息丢了）
				waitingSince: body.waiting !== null && typeof body.waiting === "object" && typeof body.waiting.since === "string" ? body.waiting.since : null,
				waitingMaxMs: body.waiting !== null && typeof body.waiting === "object" && typeof body.waiting.maxMs === "number" ? body.waiting.maxMs : null,
						// 本次启动是不是由一次重启而来（有就给回执，界面显示一句「已于…重启」）
						lastRestart: body.lastRestart !== null && typeof body.lastRestart === "object"
							? {
								at: String(body.lastRestart.at ?? ""),
								hostReadyAt: String(body.lastRestart.hostReadyAt ?? body.lastRestart.at ?? ""),
								downtimeMs: Number(body.lastRestart.downtimeMs) || 0,
							}
							: null,
						// 重启操作阶段（宿主 restartState()；busy=正在执行）；续跑模式已整体移除
						// F1 返修：之前这里漏了 restartOp，导致界面永远看不到排程后的进展。
						restartOp: body.restartOp !== null && typeof body.restartOp === "object" ? body.restartOp : null,
						restartBusy: typeof body.restartBusy === "boolean"
							? body.restartBusy
							: (body.restartOp !== null && typeof body.restartOp === "object" && typeof body.restartOp.busy === "boolean"
								? body.restartOp.busy
								: undefined),
						notifications: body.notifications ?? { items: [], error: null },
						restartRequest: body.restartRequest ?? null,
						// 2026-10-29：警告态有效秒数（老宿主无此字段 → undefined，
						// 客户端退默认 15 并禁用保存）。
						warnExpireSeconds: body.warnExpireSeconds,
						authCookie: body.authCookie,
						// 每个入口的默认开关（config 里配的）
						entries: body.entries !== null && typeof body.entries === "object" ? body.entries : undefined,
						// 2026-11-14 迁移缺口 + 隐藏反馈迁移：这两个宿主字段必须透传，否则客户端永远看不到。
						// 三态透传：缺失 ≠ false —— 强转成布尔会把「宿主没发」误判成「宿主确认没有」，
						// 触发不该发生的自迁移（R07 同一类教训）。
						entriesStored: typeof body.entriesStored === "boolean" ? body.entriesStored : undefined,
						entriesSavedKeys: Array.isArray(body.entriesSavedKeys) ? body.entriesSavedKeys : undefined,
						hideContact: typeof body.hideContact === "boolean" ? body.hideContact : undefined,
						hideContactStored: typeof body.hideContactStored === "boolean" ? body.hideContactStored : undefined,
						// 2026-12-19：隐藏右下角 NodeJS 诊断悬浮按钮的开关与「宿主是否已存」。
						hideNodeInspector: typeof body.hideNodeInspector === "boolean" ? body.hideNodeInspector : undefined,
						hideNodeInspectorStored: typeof body.hideNodeInspectorStored === "boolean" ? body.hideNodeInspectorStored : undefined,
						// 2026-12-25：是否忽略 origin === "subagent" 的后台隐藏子代理（默认开，存宿主设置文件）。
						ignoreSubagents: typeof body.ignoreSubagents === "boolean" ? body.ignoreSubagents : undefined,
						ignoreSubagentsStored: typeof body.ignoreSubagentsStored === "boolean" ? body.ignoreSubagentsStored : undefined,
						// 2026-12-28：是否弹出重启状态与完成轻提示（默认开，存宿主设置文件）。
						showToasts: typeof body.showToasts === "boolean" ? body.showToasts : undefined,
						showToastsStored: typeof body.showToastsStored === "boolean" ? body.showToastsStored : undefined,
						platform: typeof body.platform === "string" ? body.platform : undefined,
						// 孤儿快照清理的开关与上次结果（宿主半给的）
						sweep: body.sweep !== null && typeof body.sweep === "object" ? body.sweep : undefined,
						// 2026-11-13：删除候选项是独立开关（默认关闭），必须带出来，否则界面永远看不到按钮。
						sweepDelete: typeof body.sweepDelete === "boolean" ? body.sweepDelete : undefined,
					};
				}
				const detail = body !== null && typeof body === "object" && typeof body.error === "string"
					? body.error
					: "HTTP " + String(response.status);
				return {
					statusAvailable: false,
					statusError: t("statusUnavailable") + " " + detail,
					desktop: null,
					guardHint: "",
					guardSessions: [],
					guardJobs: [],
					blocked: false,
					waiting: false,
				waitingSince: null,
				waitingMaxMs: null,
					lastRestart: null,
					restartOp: undefined,
					restartBusy: true,
					entries: undefined,
					sweep: undefined,
				};
			} catch (error) {
				return {
					statusAvailable: false,
					statusError: t("statusUnavailable") + " " + String((error && error.message) || error),
					desktop: null,
					guardHint: "",
					guardSessions: [],
					guardJobs: [],
					blocked: false,
					waiting: false,
					lastRestart: null,
					restartOp: undefined,
					restartBusy: true,
					entries: undefined,
					sweep: undefined,
				};
			}
		}

		/**
		 * 请宿主排程一次重启。
		 *
		 * `force` / `wait` / `cancelWait` 都走查询参数而不是请求体：桌面壳转发
		 * 页面 fetch 时只保证 URL 与头部到达，少一种失败形态就少一类「点了没反应」。
		 * @param {{ force?: boolean, wait?: boolean, cancelWait?: boolean }} options - 动作。
		 * @returns {Promise<{ ok: boolean, text: string, guard?: boolean, blocked?: boolean, waiting?: boolean, cancelled?: boolean }>} 要显示的结果。
		 */
		async function requestRestart(options = {}) {
			const params = [];
			if (options.choice) params.push("choice=" + encodeURIComponent(options.choice));
			if (options.ask) params.push("ask=" + encodeURIComponent(options.ask));
			// 默认等空闲（服务端默认）；只有用户在风险确认里选择「仍要立即重启」
			// 时才显式带 now=1 跳过等待。2026-10-26 缺陷 1 修复：force 与 now
			// 是两个独立标志 —— 立即执行要求两者同时出现；只带 force 的请求
			// （warn 态二击）在宿主侧被当作普通等待请求处理。
			if (options.force === true) params.push("force=1");
if (typeof options.request === "string" && options.request !== "") params.push("request=" + encodeURIComponent(options.request));
			if (options.now === true) params.push("now=1");
			if (options.wait === true) params.push("wait=1");
			if (options.turnOnly === true) params.push("waitTurn=1");
			if (options.cancelWait === true) params.push("cancelWait=1");
			const expiresAt = nowMs() + REQUEST_TIMEOUT_MS;
			params.push("expiresAt=" + String(expiresAt));
			const query = params.length > 0 ? "?" + params.join("&") : "";
			let response;
			let body;
			try {
				({response, body} = await fetchJSON(RESTART_ROUTE + query, { method: "POST" }));
			} catch (error) {
				return { ok: false, uncertain: true, expiresAt, text: t("submissionUnknown") };
			}
			if (response.ok && (!body || typeof body.ok !== "boolean")) return {ok:false,uncertain:true,expiresAt,text:t("submissionUnknown")};
			if (response.ok && body && body.ok === true) {
				if (body.waiting === true) return { ok: true, waiting: true, since: body.since, request: body.restartRequest, text: t(options.turnOnly === true ? "waitingTurnScheduled" : "waitingScheduled") };
				if (body.cancelled !== undefined) {
					// F2：宿主如实返回 cancelled:false 时不能显示“已取消”
					const really = body.cancelled === true;
					return { ok: true, cancelled: really, request: body.restartRequest, text: really ? t("waitingCancelled") : t("nothingToCancel") };
				}
				return {
					ok: true,
					text: t("scheduledRestart"),
				};
			}
			if (body && body.blocked === true) {
				// 插件正在安装/更新：宿主半**硬拦**，带 force 也过不去。所以这里
				// 绝不能弹「确认继续」—— 那只会让人勾一遍再撞一次墙，直接说清楚。
				const structured = guardHintOf(body);
				return {
					ok: false,
					blocked: true,
					text: structured !== "" ? structured + t("blockedSuffix") : hostMessage(body.error, "blockedFallback"),
				};
			}
			if (body && body.guard && body.guard.active === true) {
				const structured = guardHintOf(body);
				return {
					ok: false,
					guard: true,
					text: structured !== "" ? structured + t("guardAsk") : hostMessage(body.error, "guardFallback"),
				};
			}
			return { ok: false, text: String((body && body.error) || ("HTTP " + response.status)) };
		}
		return {
			invalidateStatusCache,
			fetchJSON,
			savePreference,
			copyText,
			fetchStatus,
			requestRestart,
		};
		})();
		const { invalidateStatusCache, fetchJSON, savePreference, copyText, fetchStatus, requestRestart } = HostApi;
		// ── §8 共享状态 store（单一状态源：纯状态迁移 + 副作用层） ───────────
		// ── §8.1 RestartStateCore（纯状态形状、迁移与轮询判定，无 DOM/网络/定时器副作用） ──
		const RestartStateCore = (() => {
			const WARN_EXPIRE_DEFAULT_SEC = 15;
			const PRE_EXECUTION_STATES = ["waiting", "countdown", "paused"];
			const TERMINAL_OP_RESULTS = ["ok", "failed", "unknown"];

			/**
			 * 共享重启状态的初始快照。
			 * 字段与原来 `useRestart` 的状态一一对应（`pollFailures` 是内部计数）。
			 */
			const INITIAL_STATE = {
				phase: "idle",
				// 2026-12-22：取消成功后短暂「✓ 已取消」反馈（store 层 1.5 秒后自动复位）。
				cancelFlash: false,
				historyStats: null,
				historyItems: [],
				message: "",
				desktop: null,
				statusError: "",
				statusPending: false,
				guardHint: "",
				tasksKnown: null,
				tasksActive: null,
				tasksTurns: null,
				tasksQueued: null,
				tasksJobs: null,
				guardSessions: [],
				guardJobs: [],
				blocked: false,
				waiting: false,
				request: null,
				displayTick: 0,
				countdownSeconds: undefined,
				ignoreSubagents: undefined,
				showToasts: undefined,
				schedule: null,
				scheduleNext: null,
				scheduleNextAll: [],
				schedulePostponed: null,
				scheduleMissed: null,
				scheduleUnavailable: false,
				scheduleRollbackFailed: false,
				scheduleLastFire: null,
				scheduleAction: null,
				version: null,
				hostEnabled: null,
				hostDisabledReason: "",
				notifications: { items: [], error: null },
				noticeReadError: "",
				clearOpError: "",
				pauseOwner: null,
				forceOwner: null,
				restart: null,
				op: null,
				opBusy: false,
				opError: "",
				armed: false,
				warnAt: 0,
				modalOpen: false,
				modalOwner: null,
				acknowledged: false,
				confirmRequestId: null,
				guardText: "",
				pollFailures: 0,
				confirmAt: 0,
				submissionUncertain: false,
				submissionExpiresAt: 0,
				toast: null,
			};

			function createInitialState() {
				return Object.assign({}, INITIAL_STATE);
			}

			function isPreExecution(request) {
				return request !== null && PRE_EXECUTION_STATES.includes(request.state);
			}

			function resolveWarnExpireMs(seconds) {
				return Number.isInteger(seconds) && seconds >= 5 && seconds <= 60
					? seconds * 1000
					: WARN_EXPIRE_DEFAULT_SEC * 1000;
			}

			function shouldUpdateState(current, patch) {
				for (const key of Object.keys(patch)) {
					if (!Object.is(current[key], patch[key])) return true;
				}
				return false;
			}

			function buildToastEntry(seq, text, tone, action, detail) {
				// 2026-12-24：轻提示改版 —— 除了纯文本 text（无障碍与旧断言用），再带上结构化的耗时，
				// 供卡片渲染「标题 + 次行」两级信息；没有耗时就退回一句「应用已恢复」。
				const windowMs = detail !== null && typeof detail === "object"
					&& typeof detail.windowMs === "number" && Number.isFinite(detail.windowMs) && detail.windowMs >= 0
					? detail.windowMs : null;
				return {
					key: "dshdr-toast-" + String(seq),
					text,
					tone: tone === "success" ? "success" : "info",
					...(action === "open-panel" ? { action: "open-panel" } : {}),
					...(windowMs !== null ? { windowMs } : {}),
				};
			}

			function computeDisplayClockWanted({ started, hidden, state, now, warnExpireMs, remainMsOf }) {
				const until = Date.parse(state.request?.countdownUntil);
				const countdown = state.request?.state === "countdown" && Number.isFinite(until) && until > now && state.pollFailures < 3;
				const warning = state.phase === "warn" && state.warnAt > 0 && now - state.warnAt < warnExpireMs;
				const soonish = state.scheduleNext !== null && remainMsOf(state.scheduleNext) <= 120000;
				return started && !hidden && (countdown || warning || soonish);
			}

			function computePollPlan({ started, hidden, panelOpen, state, schedulePollMs, guardPollMs, guardBackgroundPollMs, noticePollMs }) {
				const idlePollable = started
					&& (state.waiting === true || state.request?.state === "executing" || (state.submissionUncertain === true && state.requestExpiry === true) || (state.op !== null && state.op.result === "pending"));
				const noticesUnread = started && !idlePollable
					&& (state.notifications?.items ?? []).some((item) => item.unread === true);
				const hasSchedule = started && !idlePollable && state.scheduleNext !== null;
				const guardBusy = started && !idlePollable
					&& (state.tasksActive === true || state.blocked === true
						|| (state.guardHint !== "" && state.tasksKnown !== false));
				const wanted = !hidden && (idlePollable || guardBusy || noticesUnread || hasSchedule) && state.pollFailures < 3;
				const delayMs = idlePollable ? 2000
					: hasSchedule ? schedulePollMs
					: guardBusy ? (panelOpen ? guardPollMs : guardBackgroundPollMs) : noticePollMs;
				return { wanted, delayMs };
			}

			function reduceStatus(state, status, deps) {
				const { hostStateOf, stampSchedule, translate, pauseOwner } = deps;
				const warnExpireMs = resolveWarnExpireMs(status.warnExpireSeconds);
				const available = status.statusAvailable === true;
				const request = available ? status.restartRequest ?? null : state.request;
				const preExecution = isPreExecution(request);
				const enteringExecution = available && request?.state === "executing" && state.request?.state !== "executing";
				let { op, opBusy, pollFailures, message, phase } = state;
				let submissionUncertain = state.submissionUncertain;
				if (available) {
					// 2026-12-23 扫描：confirm/warn/restarting 期间 message / phase 是本轮交互自己的，轮询不得清掉。
					const interactivePhase = ["confirm", "warn", "restarting"].includes(phase);
					if (state.waiting === true && status.waiting !== true && !interactivePhase) message = "";
					if (state.request?.state === "terminal" && request?.state === "idle" && !interactivePhase) message = "";
					op = status.restartOp ?? null;
					opBusy = typeof status.restartBusy === "boolean"
						? status.restartBusy
						: (op !== null && (op.result === "pending"
							|| (op.result === "unknown" && op.helperAlive !== false)));
					pollFailures = 0;
					if (TERMINAL_OP_RESULTS.includes(op?.result) && !interactivePhase) message = "";
					if ((preExecution || request?.executed === false) && !opBusy) op = null;
					if (preExecution && phase !== "error" && phase !== "warn") message = "";
					// 2026-12-23：上一轮终态（如取消等待）的 message 不能盖掉本轮正在进行的交互 ——
					// 取消后马上点重启，轮询回来会把「已取消」写回 message，标题栏就会显示成「重启 已取消」。
					// 只在空闲/结果态回填；confirm / warn / restarting 期间保持本轮自己的文案。
					if (request?.state === "terminal" && request.executed === false
						&& !["confirm", "warn", "restarting", "error"].includes(phase)) message = request.message || "";
					if (submissionUncertain) {
						const expiredAtHost = status.requestExpiry === true && status.serverNow >= state.submissionExpiresAt;
						if (preExecution || request?.state === "executing" || opBusy || expiredAtHost) {
							submissionUncertain = false;
							phase = "idle";
							if (!preExecution && !opBusy && request?.state !== "terminal") message = translate("submissionReconciled");
						} else {
							op = { id: null, result: "unknown", phase: "unknown", reason: "submission-unknown", busy: true, needsManualCheck: true };
							opBusy = true;
							message = translate("submissionUnknown");
						}
					}
				}
				if (op !== null
					&& opBusy === false
					&& TERMINAL_OP_RESULTS.includes(op.result)
					&& (phase === "done" || phase === "restarting")) phase = "idle";
				if (available && phase === "error" && message === "" && opBusy === false && !preExecution) phase = "idle";
				const guardStillActive = status.tasksActive === true || status.blocked === true || status.guardHint !== "";
				// 2026-12-23 扫描：宿主侧进入等待/倒计时/暂停/执行中后，本地还挂着「确认重启？」/「仍要重启？」
				// 的红色交互态就是过时的（按钮会红着说「重启等待中」）—— 一律退回 idle。
				const resetWarn = available && phase === "warn" && (!guardStillActive || preExecution);
				const resetConfirm = available && (phase === "confirm" || phase === "done") && preExecution;
				if (resetWarn || resetConfirm) { phase = "idle"; message = ""; }
				const patch = {
					...((resetWarn || resetConfirm) ? { armed: false, warnAt: 0 } : {}),
					...(resetConfirm ? { confirmAt: 0 } : {}),
					submissionUncertain,
					requestExpiry: available ? status.requestExpiry : state.requestExpiry,
					countdownSeconds: available ? status.countdownSeconds : state.countdownSeconds,
					ignoreSubagents: available && typeof status.ignoreSubagents === "boolean" ? status.ignoreSubagents : state.ignoreSubagents,
					showToasts: available && typeof status.showToasts === "boolean" ? status.showToasts : state.showToasts,
					schedule: available ? (status.schedule ?? null) : state.schedule,
					schedulePostponed: available ? (status.schedulePostponed ?? null) : state.schedulePostponed,
					scheduleMissed: available ? (status.scheduleMissed ?? null) : state.scheduleMissed,
					scheduleUnavailable: available ? status.scheduleUnavailable === true : state.scheduleUnavailable,
					scheduleRollbackFailed: available ? status.scheduleRollbackFailed === true : state.scheduleRollbackFailed,
					scheduleLastFire: available ? (status.scheduleLastFire ?? null) : state.scheduleLastFire,
					version: available && typeof status.version === "string" ? status.version : state.version,
					hostEnabled: available ? hostStateOf(status).enabled : state.hostEnabled,
					hostDisabledReason: available ? hostStateOf(status).reason : state.hostDisabledReason,
					scheduleNext: available ? stampSchedule(status.scheduleNext) : state.scheduleNext,
					scheduleNextAll: available ? (status.scheduleNextAll ?? []).map(stampSchedule) : state.scheduleNextAll,
					historyStats: available ? (status.historyStats ?? null) : state.historyStats,
					historyItems: available ? (status.historyItems ?? state.historyItems) : state.historyItems,
					notifications: available ? status.notifications : state.notifications,
					clearOpError: available && status.restartOp == null ? "" : state.clearOpError,
					authCookie: available ? status.authCookie : state.authCookie,
					request,
					pauseOwner: request?.state === "paused" ? pauseOwner : null,
					forceOwner: preExecution || (request === null && state.waiting) ? state.forceOwner : null,
					desktop: available ? status.desktop : null,
					statusError: available ? status.statusError || "" : (status.statusError || translate("statusUnavailable")),
					guardHint: status.guardHint,
					tasksKnown: available ? status.tasksKnown : null,
					tasksActive: available ? status.tasksActive : null,
					tasksTurns: available ? status.tasksTurns : null,
					tasksQueued: available ? status.tasksQueued : null,
					tasksJobs: available ? status.tasksJobs : null,
					guardSessions: available && Array.isArray(status.guardSessions) ? status.guardSessions : [],
					guardJobs: available && Array.isArray(status.guardJobs) ? status.guardJobs : [],
					blocked: status.blocked === true,
					waiting: available ? preExecution || status.waiting === true : state.waiting,
					// 2026-12-23 扫描：取消闪示（✓ 已取消 1.5s）期间宿主又来了新的等待请求 → 立即撤下闪示，
					// 否则这一秒多里按钮显示「已取消」且不可点，盖住了新等待的可取消状态。
					cancelFlash: (available && (preExecution || status.waiting === true)) ? false : state.cancelFlash === true,
					waitingSince: status.waitingSince ?? null,
					warnExpireMs,
					waitingMaxMs: status.waitingMaxMs ?? null,
					restart: status.lastRestart ?? null,
					op,
					opBusy,
					pollFailures,
					phase,
					message,
				};
				if (available) patch.opError = "";
				return { patch, enteringExecution, warnExpireMs };
			}

			function reduceStartPatch() {
				return {
					phase: "idle",
					message: "",
					request: null,
					pauseOwner: null,
					forceOwner: null,
					armed: false,
					modalOpen: false,
					modalOwner: null,
					acknowledged: false,
					confirmRequestId: null,
					guardText: "",
					opError: "",
				};
			}

			function reduceSendResult(state, result, { owner, translate, classifyTask, hasQuestionDialog, nowIso }) {
				if (result.uncertain) {
					return {
						invalidateSeq: false,
						patch: {
							phase: "idle",
							submissionUncertain: true,
							submissionExpiresAt: result.expiresAt,
							opBusy: true,
							op: { id: null, result: "unknown", phase: "unknown", reason: "submission-unknown", busy: true, needsManualCheck: true },
							message: result.text,
						},
						syncPoll: false,
						refresh: true,
					};
				}
				if (result.ok) {
					if (result.waiting === true) {
						const waitMsg = classifyTask(state) === "queued" && state.blocked !== true
							? translate("waitingQueuedScheduled")
							: result.text;
						return {
							invalidateSeq: true,
							patch: { waiting: true, waitingSince: result.since ?? state.waitingSince ?? nowIso(), phase: "idle", message: waitMsg },
							syncPoll: true,
							refresh: result.request !== undefined,
						};
					}
					if (result.cancelled !== undefined) {
						if (result.cancelled === true) {
							return {
								invalidateSeq: true,
								// 取消成功：短暂显示「✓ 已取消」（store 排 1.5 秒后复位），期间各入口不响应点击。
								patch: { waiting: false, request: result.request ?? state.request, phase: "idle", message: result.text, cancelFlash: true },
								syncPoll: true,
								refresh: true,
								cancelFlash: true,
							};
						}
						return {
							invalidateSeq: true,
							patch: { phase: "idle", message: result.text, cancelFlash: false },
							syncPoll: false,
							refresh: true,
						};
					}
					return {
						invalidateSeq: true,
						patch: {
							phase: "done",
							message: "",
							opError: "",
							pollFailures: 0,
							opBusy: true,
							op: { id: null, phase: "scheduled", result: "pending", reason: null, stages: {}, ageMs: 0, helperAlive: true, busy: true, argsPreserved: false },
						},
						syncPoll: true,
						refresh: true,
					};
				}
				if (result.blocked === true) {
					return { invalidateSeq: false, patch: { blocked: true, phase: "error", message: result.text }, syncPoll: false, refresh: false };
				}
				if (result.guard === true) {
					if (hasQuestionDialog) {
						return {
							invalidateSeq: false,
							patch: { guardText: result.text, acknowledged: false, modalOpen: true, modalOwner: owner, phase: "idle", confirmRequestId: state.request?.id ?? null },
							syncPoll: false,
							refresh: false,
						};
					}
					return { invalidateSeq: false, armWarn: result.text };
				}
				return { invalidateSeq: false, patch: { phase: "error", message: result.text }, syncPoll: false, refresh: false };
			}

			function decidePress(state, { now, warnExpireMs, confirmMs, classifyTask }) {
				const { phase, desktop, opBusy, armed, guardHint } = state;
				if (phase === "restarting" || desktop === false || phase === "done") return { action: "ignore" };
				if (opBusy === true) return { action: "ignore" };
				if (isPreExecution(state.request)) return { action: "ignore" };
				const warnSuffixKey = classifyTask(state) === "queued" && state.blocked !== true
					? "queuedForceTwoClickSuffix"
					: "forceTwoClickSuffix";
				if (phase === "warn" && state.warnAt > 0 && now - state.warnAt >= warnExpireMs) {
					return { action: "arm-warn", warnSuffixKey };
				}
				if (phase === "warn") {
					return armed ? { action: "send-force-now" } : { action: "ignore" };
				}
				if (phase === "error") {
					return { action: "send-retry" };
				}
				if (guardHint !== "" && phase === "idle" && !state.waiting) {
					return { action: "arm-warn", warnSuffixKey };
				}
				const fresh = phase === "confirm" && typeof state.confirmAt === "number" && now - state.confirmAt <= confirmMs;
				if (!fresh) return { action: "arm-confirm" };
				return { action: "send-normal" };
			}

			function resolveCancelRequestArgs(request) {
				if (request?.state === "paused") return { choice: "cancel", ask: request.ask, request: request.id };
				return { cancelWait: true, request: request?.id };
			}

			function canForceNow(state) {
				return state.phase !== "restarting" && !state.opBusy && state.waiting === true;
			}

			function projectSnapshotMeta(state, viewId) {
				return {
					owns: state.modalOpen === true && state.modalOwner === viewId,
					remindersOff: state.schedule !== null && state.schedule !== undefined && state.schedule.warn === false,
					badgesOff: state.schedule !== null && state.schedule !== undefined && state.schedule.badge === false,
					opBusy: state.opBusy || state.request?.state === "executing",
				};
			}

			return {
				INITIAL_STATE,
				WARN_EXPIRE_DEFAULT_SEC,
				createInitialState,
				isPreExecution,
				resolveWarnExpireMs,
				shouldUpdateState,
				buildToastEntry,
				computeDisplayClockWanted,
				computePollPlan,
				reduceStatus,
				reduceStartPatch,
				reduceSendResult,
				decidePress,
				resolveCancelRequestArgs,
				canForceNow,
				projectSnapshotMeta,
			};
		})();

		// ── §8.2 createRestartStore（副作用层：轮询、定时器、请求、toast、恢复回执） ──
		function createRestartStore() {
			let state = RestartStateCore.createInitialState();
			const listeners = new Set();
			const questionViews = new Set();
			let viewSeq = 0;
			let timerService;
			let started = false;
			let statusSeq = 0;
			let appliedSeq = 0;
			let pendingStatusSeq = 0;
			let lifecycle = 0;
			let pollTimer = null;
			let pollScheduledMs = null;
			let displayTimer = null;
			let scheduleActionTimer = null;
			let cancelFlashTimer = null;
			let panelOpen = false;
			let panelOpenCount = 0;
			let pendingRecoveryId = null;
			const toastedRecoveries = new Set();
			let toastSeq = 0;
			const toastListeners = new Set();
			let warnExpireMs = RestartStateCore.WARN_EXPIRE_DEFAULT_SEC * 1000;

			function pushToast(text, tone, action, detail) {
				if (state.showToasts === false) return;
				if (typeof text !== "string" || text === "") return;
				if (state.toast !== null && state.toast.text === text) return;
				toastSeq += 1;
				update({ toast: RestartStateCore.buildToastEntry(toastSeq, text, tone, action, detail) });
			}

			function setShowToasts(next) {
				if (typeof next !== "boolean") return;
				update(next ? { showToasts: true } : { showToasts: false, toast: null });
			}

			function dismissToast(key) {
				if (state.toast === null || state.toast.key !== key) return;
				update({ toast: null });
			}

			function toastRecovery(id, windowMs) {
				if (typeof id !== "string" || id === "") return;
				if (toastedRecoveries.has(id)) return;
				toastedRecoveries.add(id);
				const hasWindow = typeof windowMs === "number" && Number.isFinite(windowMs) && windowMs >= 0;
				pushToast(hasWindow ? t("toastRestartDoneSec", { sec: (windowMs / 1000).toFixed(1) }) : t("toastRestartDone"), "success", "open-panel", hasWindow ? { windowMs } : undefined);
			}

			const hasTimer = () => timerService !== undefined && typeof timerService.timeout === "function";

			function armLater(fn, ms) {
				if (hasTimer()) timerService.timeout(fn, ms);
				else fn();
			}

			function expireLater(fn, ms) {
				if (hasTimer()) timerService.timeout(fn, ms);
			}

			/** 取消成功后：置 cancelFlash=true，CANCEL_FLASH_MS 毫秒后自动复位（期间各入口不响应点击=防误触）。 */
			function startCancelFlash() {
				if (cancelFlashTimer !== null && typeof window !== "undefined" && typeof window.clearTimeout === "function") {
					try { window.clearTimeout(cancelFlashTimer); } catch { /* 页面已卸载 */ }
				}
				cancelFlashTimer = null;
				const generation = lifecycle;
				update({ cancelFlash: true });
				if (typeof window === "undefined" || typeof window.setTimeout !== "function") return;
				cancelFlashTimer = window.setTimeout(() => {
					cancelFlashTimer = null;
					if (!started || generation !== lifecycle) return;
					update({ cancelFlash: false });
				}, CANCEL_FLASH_MS);
			}

			function armWarnState(guardText) {
				update({ phase: "warn", message: guardText, armed: false, confirmAt: 0, warnAt: nowMs() });
				const warningAt = state.warnAt;
				const generation = lifecycle;
				armLater(() => { if (generation === lifecycle && state.phase === "warn" && state.warnAt === warningAt) update({ armed: true }); }, WARN_ARM_MS);
				expireLater(() => {
					if (generation === lifecycle && state.phase === "warn" && state.warnAt === warningAt) update({ phase: "idle", armed: false, warnAt: 0, message: "" });
				}, warnExpireMs);
			}

			function emit() {
				for (const listener of Array.from(listeners)) {
					try { listener(); } catch { /* 订阅者自己的问题，丢掉 */ }
				}
				for (const listener of Array.from(toastListeners)) {
					try { listener(); } catch { /* 订阅者自己的问题，丢掉 */ }
				}
			}

			function update(patch) {
				if (!RestartStateCore.shouldUpdateState(state, patch)) return;
				state = Object.assign({}, state, patch);
				syncDisplayClock();
				emit();
			}

			function clearPoll() {
				if (pollTimer === null) return;
				if (typeof window !== "undefined" && typeof window.clearTimeout === "function") window.clearTimeout(pollTimer);
				pollTimer = null;
				pollScheduledMs = null;
			}

			function isDocumentHidden() {
				return typeof document !== "undefined" && document !== null && document.visibilityState === "hidden";
			}

			function syncDisplayClock() {
				const wanted = RestartStateCore.computeDisplayClockWanted({
					started,
					hidden: isDocumentHidden(),
					state,
					now: nowMs(),
					warnExpireMs,
					remainMsOf: scheduleRemainMsOf,
				});
				if (!wanted) {
					if (displayTimer !== null) window.clearTimeout(displayTimer);
					displayTimer = null;
					return;
				}
				if (displayTimer !== null || typeof window?.setTimeout !== "function") return;
				displayTimer = window.setTimeout(() => {
					displayTimer = null;
					if (!started) return;
					update({ displayTick: state.displayTick + 1 });
					syncDisplayClock();
				}, 1000);
			}

			function syncPoll() {
				syncDisplayClock();
				const plan = RestartStateCore.computePollPlan({
					started,
					hidden: isDocumentHidden(),
					panelOpen,
					state,
					schedulePollMs: SCHEDULE_POLL_MS,
					guardPollMs: GUARD_POLL_MS,
					guardBackgroundPollMs: GUARD_BACKGROUND_POLL_MS,
					noticePollMs: NOTICE_POLL_MS,
				});
				const canPoll = plan.wanted && typeof window !== "undefined" && typeof window.setTimeout === "function";
				if (!canPoll) {
					clearPoll();
					return;
				}
				if (pollTimer !== null && pollScheduledMs === plan.delayMs) return;
				if (pollTimer !== null) clearPoll();
				pollScheduledMs = plan.delayMs;
				pollTimer = window.setTimeout(() => {
					pollTimer = null;
					pollScheduledMs = null;
					if (!started) return;
					const seq = ++statusSeq;
					const generation = lifecycle;
					fetchStatus().then((status) => {
						if (!started || generation !== lifecycle) return;
						if (seq < appliedSeq) return;
						appliedSeq = seq;
						if (status.statusAvailable === true) {
							applyStatus(status);
							return;
						}
						const error = status.statusError || t("statusUnavailable");
						update({ opError: error, statusError: error, pollFailures: state.pollFailures + 1 });
						syncPoll();
					});
				}, plan.delayMs);
			}

			function applyStatus(status) {
				const available = status.statusAvailable === true;
				if (available) settleRecoveryToast(status);
				const pauseOwner = questionViews.has(state.pauseOwner)
					? state.pauseOwner
					: questionViews.values().next().value ?? null;
				const next = RestartStateCore.reduceStatus(state, status, {
					hostStateOf,
					stampSchedule,
					translate: t,
					pauseOwner,
				});
				warnExpireMs = next.warnExpireMs;
				if (next.patch.showToasts === false && state.toast !== null) next.patch.toast = null;
				update(next.patch);
				if (next.enteringExecution) pushToast(t("toastRestartStarting"));
				syncPoll();
			}

			function start() {
				started = true;
				lifecycle += 1;
				update(RestartStateCore.reduceStartPatch());
				refresh(true, true);
			}

			function stop() {
				started = false;
				lifecycle += 1;
				clearPoll();
				if (cancelFlashTimer !== null && typeof window !== "undefined" && typeof window.clearTimeout === "function") { try { window.clearTimeout(cancelFlashTimer); } catch { /* 页面已卸载 */ } }
				cancelFlashTimer = null;
				if (scheduleActionTimer !== null && typeof window?.clearTimeout === "function") window.clearTimeout(scheduleActionTimer);
				scheduleActionTimer = null;
				syncDisplayClock();
			}

			function refreshOnIntent() { refresh(false, true); }

			function pausePolling() {
				clearPoll();
				syncDisplayClock();
			}

			function refresh(showPending = true, allowCoalesce = false) {
				if (!started) return;
				const seq = ++statusSeq;
				const generation = lifecycle;
				const foreground = showPending !== false;
				if (foreground) {
					pendingStatusSeq = seq;
					update({ statusPending: true });
				}
				return fetchStatus(!allowCoalesce).then((status) => {
					if (!started || generation !== lifecycle) return;
					if (foreground && seq === pendingStatusSeq) update({ statusPending: false });
					if (seq < appliedSeq) return;
					appliedSeq = seq;
					applyStatus(status);
					return status;
				}, (error) => {
					if (!started || generation !== lifecycle) return;
					if (foreground && seq === pendingStatusSeq) update({ statusPending: false });
					if (seq < appliedSeq) return;
					appliedSeq = seq;
					update({ statusError: String((error && error.message) || error) });
					return { statusAvailable: false, statusError: String((error && error.message) || error) };
				});
			}

			function refreshStatus() {
				return Promise.resolve(refresh()).then((status) => {
					if (status?.statusAvailable === true && state.scheduleAction?.hold === true) {
						update({ scheduleAction: { ...state.scheduleAction, hold: false, text: t("scheduleActionRefreshed"), tone: "info" } });
					}
					return status;
				});
			}

			function send(options, owner) {
				if (state.submissionUncertain || state.phase === "restarting") return;
				const generation = lifecycle;
				appliedSeq = ++statusSeq;
				update({ phase: "restarting", message: "", op: null, opBusy: false, opError: "", pollFailures: 0, cancelFlash: false });
				syncPoll();
				requestRestart(options).then((result) => {
					if (!started || generation !== lifecycle) return;
					const outcome = RestartStateCore.reduceSendResult(state, result, {
						owner,
						translate: t,
						classifyTask: taskClassificationOf,
						hasQuestionDialog: OfficialRiskConfirmation !== null && questionViews.has(owner),
						nowIso: () => new Date().toISOString(),
					});
					if (outcome.invalidateSeq) appliedSeq = ++statusSeq;
					if (outcome.armWarn !== undefined) {
						armWarnState(outcome.armWarn);
						return;
					}
					update(outcome.patch);
					if (outcome.cancelFlash === true) startCancelFlash();
					if (outcome.syncPoll) syncPoll();
					if (outcome.refresh) refresh();
				}, (failure) => {
					if (!started || generation !== lifecycle) return;
					update({ phase: "error", message: String((failure && failure.message) || failure) });
				});
			}

			function waitForIdle(owner) {
				send({ wait: true }, owner);
			}

			function waitForTurn(owner) {
				send({ wait: true, turnOnly: true }, owner);
			}

			function cancelWait(owner) {
				send(RestartStateCore.resolveCancelRequestArgs(state.request), owner);
			}

			function forceNowRestart(owner) {
				if (!RestartStateCore.canForceNow(state)) return;
				armInterruptConfirm(owner);
			}

			function armInterruptConfirm(owner) {
				if (OfficialRiskConfirmation !== null) {
					update({
						guardText: state.guardHint !== "" ? state.guardHint + t("guardAsk") : state.message,
						acknowledged: false,
						modalOpen: true,
						modalOwner: owner,
						phase: "idle",
						confirmAt: 0,
						confirmRequestId: state.request?.id ?? null,
					});
					return;
				}
				update({ forceOwner: owner, phase: "idle", confirmAt: 0, message: "" });
			}

			function press(owner) {
				const decision = RestartStateCore.decidePress(state, {
					now: nowMs(),
					warnExpireMs,
					confirmMs: CONFIRM_MS,
					classifyTask: taskClassificationOf,
				});
				if (decision.action === "ignore") return;
				if (decision.action === "arm-warn") {
					armWarnState(state.guardHint + t(decision.warnSuffixKey));
					return;
				}
				if (decision.action === "send-force-now") {
					send({ force: true, now: true }, owner);
					return;
				}
				if (decision.action === "send-retry") {
					send({}, owner);
					return;
				}
				if (decision.action === "arm-confirm") {
					const confirmAt = nowMs();
					const generation = lifecycle;
					// 2026-12-23：进入 confirm 时清掉上一轮的 message —— 否则取消等待后立刻点重启，
					// 标题栏会把旧结果词（已取消）和新状态词（确认重启）并排显示成「重启 已取消」。
					update({ phase: "confirm", confirmAt, message: "" });
					expireLater(() => {
						if (generation === lifecycle && state.phase === "confirm" && state.confirmAt === confirmAt) update({ phase: "idle", confirmAt: 0 });
					}, CONFIRM_MS);
					return;
				}
				update({ confirmAt: 0 });
				send({}, owner);
			}

			function cancelModal(owner) {
				if (state.modalOwner !== owner) return;
				update({ modalOpen: false, modalOwner: null, acknowledged: false, phase: "idle" });
			}

			function confirmModal(owner) {
				if (state.modalOwner !== owner) return;
				update({ modalOpen: false, modalOwner: null, acknowledged: false });
				send({ force: true, now: true, request: state.confirmRequestId ?? undefined }, owner);
			}

			function setAcknowledged(owner, next) {
				if (state.modalOwner !== owner) return;
				update({ acknowledged: typeof next === "function" ? next(state.acknowledged) : next });
			}

			function getSnapshot(viewId) {
				const { phase, message, desktop, statusError, statusPending, guardHint, blocked, waiting, waitingSince, waitingMaxMs, restart, op, opError, armed, warnAt, warnExpireMs } = state;
				const meta = RestartStateCore.projectSnapshotMeta(state, viewId);
				const request = state.request;
				return {
					countdownSeconds: state.countdownSeconds,
					ignoreSubagents: state.ignoreSubagents,
					showToasts: state.showToasts,
					schedule: state.schedule,
					remindersOff: meta.remindersOff,
					badgesOff: meta.badgesOff,
					scheduleNext: state.scheduleNext,
					scheduleNextAll: state.scheduleNextAll,
					schedulePostponed: state.schedulePostponed,
					scheduleMissed: state.scheduleMissed,
					scheduleUnavailable: state.scheduleUnavailable,
					scheduleRollbackFailed: state.scheduleRollbackFailed,
					scheduleLastFire: state.scheduleLastFire,
					scheduleAction: state.scheduleAction,
					setScheduleAction: (scheduleAction) => {
						if (scheduleActionTimer !== null && typeof window?.clearTimeout === "function") window.clearTimeout(scheduleActionTimer);
						scheduleActionTimer = null;
						update({ scheduleAction });
						if (scheduleAction?.tone === "success" && typeof window?.setTimeout === "function") {
							scheduleActionTimer = window.setTimeout(() => {
								scheduleActionTimer = null;
								if (state.scheduleAction === scheduleAction) update({ scheduleAction: null });
							}, 8000);
						}
					},
					version: state.version,
					hostEnabled: state.hostEnabled,
					hostDisabledReason: state.hostDisabledReason,
					postponeSchedule,
					skipScheduledRun,
					historyStats: state.historyStats,
					historyItems: state.historyItems,
					tasksKnown: state.tasksKnown,
					tasksActive: state.tasksActive,
					tasksTurns: state.tasksTurns,
					tasksQueued: state.tasksQueued,
					tasksJobs: state.tasksJobs,
					guardSessions: state.guardSessions,
					guardJobs: state.guardJobs,
					request: state.request,
					cancelFlash: state.cancelFlash === true,
					notifications: state.notifications,
					authCookie: state.authCookie,
					noticeReadError: state.noticeReadError,
					clearOpError: state.clearOpError,
					clearReadNotices: async () => {
						invalidateStatusCache();
						try {
							const response = await fetch(PREFS_ROUTE + "?clearReadNotices=1", { method: "POST" });
							const body = await response.json();
							if (!response.ok || body.ok !== true) throw new Error("clear-notices-failed");
							update({ noticeReadError: "" }); refresh();
						} catch { update({ noticeReadError: t("noticeError") }); }
						finally { invalidateStatusCache(); }
					},
					markNoticeRead: async (id) => {
						invalidateStatusCache();
						try {
							const response = await fetch(PREFS_ROUTE + "?readNotice=" + encodeURIComponent(id), { method: "POST" });
							const body = await response.json();
							if (!response.ok || body.read !== true) throw new Error("read-not-saved");
							update({ noticeReadError: "" }); refresh();
						} catch { update({ noticeReadError: t("noticeError") }); }
						finally { invalidateStatusCache(); }
					},
					clearRestartOp: async () => {
						invalidateStatusCache();
						try {
							const response = await fetch(PREFS_ROUTE + "?clearOp=1", { method: "POST" });
							const body = await response.json();
							if (!response.ok || body.ok !== true) throw new Error("clear-rejected");
							update({ clearOpError: "" });
						} catch { update({ clearOpError: t("clearOpFailed") }); }
						finally { invalidateStatusCache(); }
						refresh();
					},
					phase,
					message,
					desktop,
					statusError,
					statusPending,
					guardHint,
					blocked,
					waiting,
					waitingSince,
					waitingMaxMs,
					restart,
					op,
					opBusy: meta.opBusy,
					opError,
					armed,
					warnAt,
					warnExpireMs,
					press: () => press(viewId),
					submit: (patch) => send(patch, viewId),
					storePress: () => press(viewId),
					forceNowRestart: () => forceNowRestart(viewId),
					refresh,
					refreshStatus,
					refreshOnIntent,
					waitForIdle: () => waitForIdle(viewId),
					waitForTurn: () => waitForTurn(viewId),
					openSession: (sessionId) => openSessionByWorkspace(sessionId),
					cancelWait: () => cancelWait(viewId),
					pause: {
						open: state.request?.state === "paused" && state.pauseOwner === viewId && state.forceOwner === null,
						wait: () => send({ choice: "wait", ask: request.ask }, viewId),
					},
					immediate: {
						open: state.forceOwner === viewId,
						cancel: () => update({ forceOwner: null }),
						confirm: () => {
							if (state.forceOwner !== viewId) return;
							if (state.request === null && state.waiting !== true) {
								update({ forceOwner: null });
								send({ force: true, now: true }, viewId);
								return;
							}
							if (state.request?.id !== request?.id || !state.waiting) return;
							update({ forceOwner: null });
							send(request?.state === "paused" ? { choice: "now", ask: request.ask, request: request.id } : { force: true, now: true, request: state.request?.id }, viewId);
						},
					},
					modal: {
						open: meta.owns,
						acknowledged: meta.owns ? state.acknowledged : false,
						text: state.guardText,
						setAcknowledged: (next) => setAcknowledged(viewId, next),
						cancel: () => cancelModal(viewId),
						confirm: () => confirmModal(viewId),
					},
				};
			}

			function subscribe(listener, viewId, canAsk) {
				listeners.add(listener);
				if (canAsk) questionViews.add(viewId);
				if (listeners.size === 1) start();
				if (state.request?.state === "paused" && state.pauseOwner === null) update({ pauseOwner: questionViews.values().next().value ?? null });
				return function unsubscribe() {
					if (!listeners.delete(listener)) return;
					questionViews.delete(viewId);
					if (state.pauseOwner === viewId) update({ pauseOwner: questionViews.values().next().value ?? null });
					if (state.forceOwner === viewId) update({ forceOwner: null });
					if (listeners.size === 0) stop();
				};
			}

			function newViewId() {
				viewSeq += 1;
				return "view-" + String(viewSeq);
			}

			function setPanelOpen(next) {
				panelOpenCount = Math.max(0, panelOpenCount + (next === true ? 1 : -1));
				const nextOpen = panelOpenCount > 0;
				if (nextOpen === panelOpen) return;
				panelOpen = nextOpen;
				if (started) syncPoll();
			}

			function noteRecovery(id) {
				if (typeof id !== "string" || id === "") return;
				pendingRecoveryId = id;
				if (started) return;
				fetchStatus().then((status) => {
					if (status?.statusAvailable === true) settleRecoveryToast(status);
				}, () => {});
			}

			function settleRecoveryToast(status) {
				if (pendingRecoveryId === null) return;
				const id = pendingRecoveryId;
				pendingRecoveryId = null;
				const op = status?.restartOp ?? null;
				const windowMs = op !== null && typeof op === "object" && op.id === id ? op.windowMs : undefined;
				toastRecovery(id, windowMs);
			}

			function getToast() { return state.toast; }

			return {
				subscribe,
				getSnapshot,
				newViewId,
				setPanelOpen,
				noteRecovery,
				getToast,
				dismissToast,
				setShowToasts,
				toastListeners,
				pausePolling,
				bindTimer(next) {
					if (next !== undefined && next !== null) timerService = next;
				},
			};
		}

		// 2026-12-11：插件客户端开始执行的时刻，用来量「加载 → 发回执」这段耗时。
		const CLIENT_MOUNT_AT = Date.now();
		const restartStore = createRestartStore();
		// 2026-12-18 晚：浮层 / 外部组件拿不到 ctx；apply 里把这两个「打开」动作挂到模块级。
		// 都是可选能力：拿不到宿主服务就返回 false，界面不假设成功、也不会抛错。
		let openPanelByLayout = () => false;
		let openSessionByWorkspace = () => false;

		// 2026-12-02：切回窗口/标签页时立刻对齐一次 —— 期间可能睡过一轮轮询，
		// 60 秒倒计时窗口一旦错过就整个不出现。
		let visibilityCleanup = null;
		// 挂在 window 上：visibilitychange 会冒泡到 window，而 document 上的监听会被
		// 账号菜单那套 DOM 桩的 listener 计数算进去（那条用例要求初始为 0）。
		if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
			const onVisible = () => {
				if (typeof document !== "undefined" && document !== null && document.visibilityState === "hidden") {
					// 2026-12-18：变不可见 → 停表；可见时刷新由下一句负责。
					try { restartStore.pausePolling(); } catch { /* 状态服务未就绪时忽略 */ }
					return;
				}
				try { restartStore.getSnapshot(null).refresh(); } catch { /* 状态服务未就绪时忽略 */ }
			};
			window.addEventListener("visibilitychange", onVisible);
			window.addEventListener("focus", onVisible);
			// 这里还没有 ctx（本工厂先于 apply 执行），把撤销交给 apply 里的 effect。
			visibilityCleanup = () => {
				window.removeEventListener("visibilitychange", onVisible);
				window.removeEventListener("focus", onVisible);
			};
		}

		// ── §9 视图小组件（图标 / 订阅 hook / 风险框） ───────────────────────
		/**
		 * 刷新图标。优先用官方 `IconRefreshOutlineRegular`（应用自己就是 size 14），
		 * 拿不到时画一个同样约定的 16 格描边 SVG。
		 * @param {number} size - 边长（像素）。
		 * @returns {object} React 元素。
		 */
		const REFRESH_PATHS = ["M14.5001 8C14.5 9.28552 14.1188 10.5422 13.4045 11.611C12.6903 12.6799 11.6752 13.5129 10.4875 14.0049C9.29982 14.4968 7.99295 14.6255 6.73212 14.3747C5.4713 14.124 4.31314 13.505 3.4041 12.596C2.49514 11.687 1.87614 10.5288 1.62537 9.26798C1.37459 8.00716 1.50331 6.70028 1.99525 5.51261C2.48719 4.32494 3.32025 3.30981 4.3891 2.59557C5.45795 1.88134 6.71458 1.50008 8.0001 1.5C9.9001 1.5 11.7001 2.3 13.0001 3.6L14.5001 5.1", "M14.4999 1.5V5.1H10.8999"];
		function Glyph(size) {
			if (OfficialRefreshIcon !== null) return React.createElement(OfficialRefreshIcon, { size: size });
			return React.createElement("svg", {
				width: String(size),
				height: String(size),
				viewBox: "0 0 16 16",
				fill: "none",
				stroke: "currentColor",
				strokeWidth: "1",
				strokeLinecap: "round",
				"aria-hidden": "true",
				focusable: "false",
			},
				React.createElement("path", { d: REFRESH_PATHS[0] }),
				React.createElement("path", { d: REFRESH_PATHS[1] }));
		}

		/**
		 * 标题栏就地取消按钮的图标：一个「×」—— 与 Glyph 同一画法（描边、
		 * currentColor），不依赖官方组件，兜底样式与重启图标保持一致。
		 * @param {number} size - 边长。
		 * @returns {object} React 元素。
		 */
		function RefreshStatusGlyph(size) {
			return React.createElement("svg", {
				width:String(size), height:String(size), viewBox:"0 0 16 16",
				fill:"none", stroke:"currentColor", strokeWidth:"1.4",
				strokeLinecap:"round", strokeLinejoin:"round", "aria-hidden":"true", focusable:"false",
				"data-refresh-status-icon":"1",
			}, React.createElement("path", {d:"M3 5h10M10 2l3 3-3 3M13 11H3M6 8l-3 3 3 3"}));
		}

		function CancelGlyph(size) {
			return React.createElement("svg", {
				width: String(size),
				height: String(size),
				viewBox: "0 0 16 16",
				fill: "none",
				stroke: "currentColor",
				strokeWidth: "1.6",
				strokeLinecap: "round",
				"aria-hidden": "true",
				focusable: "false",
			},
				React.createElement("path", { d: "M4 4L12 12" }),
				React.createElement("path", { d: "M12 4L4 12" }));
		}

		/** 「✓ 已取消」反馈用的对勾图标（与 Glyph / CancelGlyph 同一描边画法）。 */
		function CheckGlyph(size) {
			return React.createElement("svg", {
				width: String(size), height: String(size), viewBox: "0 0 16 16",
				fill: "none", stroke: "currentColor", strokeWidth: "1.6",
				strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", focusable: "false",
			}, React.createElement("path", { d: "M3.2 8.4l3 3 6.6-6.8" }));
		}

		/**
		 * 入口共用的重启动作：只订阅上面那份共享状态。
		 *
		 * 返回值形状与「每个实例自己存 state」那版**完全一致**，所以四个入口的
		 * 组件代码一行都不用改：字段、默认值、禁用判据、请求 URL 都没动。
		 * @param {object | undefined} timer - 客户端 timer 服务，用于让武装态与警告冷却过期。
		 * @returns {object} 动作状态 + `press` / `refresh` / `modal`。
		 */
		function useDialogFocus(open, cancel) {
			const ref = React.useRef(null);
			const cancelRef = React.useRef(cancel);
			cancelRef.current = cancel;
			React.useEffect(() => {
				const dialog = ref.current;
				if (!open || !dialog) return;
				const previous = document.activeElement;
				const controls = () => Array.from(dialog.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[href],[tabindex="0"]'));
				(dialog.querySelector('[data-dialog-cancel]') ?? controls()[0] ?? dialog).focus();
				const onKey = event => {
					if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancelRef.current(); return; }
					if (event.key !== "Tab") return;
					const items = controls();
					if (!items.length) { event.preventDefault(); dialog.focus(); return; }
					const first = items[0], last = items[items.length - 1];
					if (!dialog.contains(document.activeElement) || event.shiftKey && document.activeElement === first) {
						event.preventDefault(); (event.shiftKey ? last : first).focus();
					} else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
				};
				document.addEventListener("keydown", onKey, true);
				return () => { document.removeEventListener("keydown", onKey, true); if (previous?.isConnected) previous.focus(); else document.querySelector('[data-header-main]:not(:disabled),[data-settings-restart]:not(:disabled),.dshdr-panel-actions button:not(:disabled),button[aria-haspopup="menu"][data-signed-out]')?.focus(); };
			}, [open]);
			return ref;
		}

		function useRestart(timer, canAsk = true) {
			const viewRef = React.useRef(null);
			if (viewRef.current === null) viewRef.current = restartStore.newViewId();
			const bumpPair = React.useState(0);
			const bump = bumpPair[1];
			React.useEffect(() => {
				restartStore.bindTimer(timer);
				const unsubscribe = restartStore.subscribe(() => bump((count) => count + 1), viewRef.current, canAsk);
				return () => { unsubscribe(); };
			}, []);
			const snapshot = restartStore.getSnapshot(viewRef.current);
			const dialogRef = useDialogFocus(snapshot.immediate.open || snapshot.pause.open,
				() => snapshot.immediate.open ? snapshot.immediate.cancel() : snapshot.cancelWait());
			// 渲染期只决定“现在显示成什么”；是否仍在确认窗口内由点击瞬间判断。
			// 2026-11-19 跨入口同步：确认态以共享 store 的 confirmAt 为准 ——
			// 任一入口点第一下，其余入口立刻显示「确认重启」，读屏与视觉都不再割裂。
			// （此前只有点击的那个入口自己知道，其余入口仍是空转的 idle。）
			const freshForRender = snapshot.phase === "confirm" && typeof snapshot.confirmAt === "number"
				&& nowMs() - snapshot.confirmAt <= CONFIRM_MS;
			const pressLocal = () => {
				if (snapshot.phase === "restarting" || snapshot.desktop === false || snapshot.phase === "done") return;
				if (snapshot.opBusy === true) return;
				// 2026-10-28 硬守卫：与共享 store 的 press() 同步 —— 等待/倒计时/
				// 暂停态早退，不进入 confirm 分支（第一击无可见变化、第二击提交
				// 的漏洞在两套 press 里各有一份，必须一起堵）。
				if (snapshot.request !== null
					&& ["waiting", "countdown", "paused"].includes(snapshot.request.state)) return;
				if (snapshot.phase === "warn") {
					if (snapshot.warnAt > 0 && nowMs() - snapshot.warnAt >= snapshot.warnExpireMs) {
						snapshot.storePress();
						return;
					}
					// 2026-10-29 决策甲：与共享 store 的 press() 同步 —— warn 态
					// 二击直接 submit force+now（「仍要重启？」即确认，不弹框）。
					if (snapshot.armed === true) snapshot.submit({ force: true, now: true });
					return;
				}
				if (snapshot.phase === "error") {
					snapshot.submit({});
					return;
				}
				// 2026-10-29 决策甲：与共享 store 的 press() 同步 —— 已知有任务
				// （guardHint 非空）时第一击直达 warn。本地 confirm 态与正在生效的
				// 确认窗口都让位：转交共享 press()（它做 warn 武装 update+armLater），
				// 不在包装层再复制一份。
				if (snapshot.guardHint !== "" && snapshot.phase === "idle" && !snapshot.waiting) {
					snapshot.storePress();
					return;
				}
				// 2026-11-19：普通确认也交给共享 store（它自带 confirmAt + 过期 +
				// 二击 send，且 F1 要求在点击瞬间判断 —— storePress 用的正是现算的
				// nowMs()）。本地再存一份会让各入口各说各话。
				snapshot.storePress();
			};
			// 2026-11-19：store 的 confirm 过期只靠时间戳判断（expireLater 在没有
			// timer 服务时是空操作），所以这里必须把「已过期的 confirm」折回 idle ——
			// 否则确认态会一直挂在界面上，下一次单击才被 press 纠正。
			// 只有「确实带了有效时间戳且超时」才算过期；confirmAt 缺失时维持原行为
			// （夹具与旧宿主都可能有 phase=confirm 而无时间戳的记录）。
			const expiredConfirm = snapshot.phase === "confirm"
				&& typeof snapshot.confirmAt === "number" && snapshot.confirmAt > 0
				&& nowMs() - snapshot.confirmAt > CONFIRM_MS;
			return Object.assign({}, snapshot, {
				dialogRef,
				phase: freshForRender ? "confirm" : (expiredConfirm ? "idle" : snapshot.phase),
				armed: expiredConfirm ? false : (freshForRender || snapshot.armed === true),
				press: pressLocal,
			});
		}

		/**
		 * 官方风险确认框（拿不到官方组件时返回 null，由内联警告态兜底）。
		 * @param {object} action - {@link useRestart} 的返回值。
		 * @returns {object | null} React 元素或 null。
		 */
		function DiagnosticNotices(action) {
			const items = action.notifications?.items ?? [];
			const unread = items.filter((item) => item.unread);
			const history = items.filter((item) => !item.unread);
			// 未读才是需要动作的：告警色 + role=alert，失败必须被看见。
			// 已读降级成中性「历史」，只作证据可查 —— 2026-11-03 方案乙：
			// 不再让一条已经结案的记录用告警色一直挂在面板上。
			// 2026-11-20：未读卡片此前是「标题 / 说明 / 详情 / 按钮」四行堆叠，按钮在最底下，
			// 与新的折叠风格也不统一。改成标题行（结论 + 标记已读）+ 说明 + 可折叠详情。
			const view = (item) => React.createElement("section", {key:item.id, className:item.unread ? "dshdr-panel-warn" : "dshdr-panel-history", role:item.unread ? "alert" : undefined},
				item.unread
					? React.createElement(React.Fragment, null,
						// 2026-11-20：每条都重复一遍通知未确认可见这句，会让三条记录占掉半屏；
						// 这句改成整个未读区只说一次，卡片压成「结论 + 标记已读」一行。
						React.createElement("div", {className:"dshdr-notice-head"},
							React.createElement("strong", {className:"dshdr-notice-title"}, item.summary),
							React.createElement("button",{type:"button",className:"dshdr-btn dshdr-notice-act","data-variant":"outline",onClick:()=>action.markNoticeRead(item.id)},t("noticeRead"))),
						React.createElement("details", {className:"dshdr-notice-detail"},
							React.createElement("summary",null,t("noticeDetails")),
							React.createElement("p", {className:"dshdr-notice-note"}, t(item.delivery?.code === "toast-unavailable" ? "noticeDeliveryUnavailable" : "noticeDelivery")),
							React.createElement("pre",null,JSON.stringify(item.details,null,2))))
					: React.createElement(React.Fragment, null,
						React.createElement("strong", null, item.summary),
						React.createElement("details", {className:"dshdr-notice-detail"}, React.createElement("summary",null,t("noticeDetails")), React.createElement("pre",null,JSON.stringify(item.details,null,2)))));
			return React.createElement("div",null,
				(action.notifications?.error || action.noticeReadError) && React.createElement("p",{role:"alert"},action.noticeReadError || t("noticeError")),
				unread.length > 0 && React.createElement("p", {className:"dshdr-notice-lead"}, t("noticeUnreadLead", {n: unread.length})),
				...unread.map(view),
				history.length > 0 && React.createElement("details",null,React.createElement("summary",{className:"dshdr-notice-summary"},
					React.createElement("span", {className:"dshdr-notice-count"}, t("noticeHistoryCount",{n:history.length})),
					// 2026-11-20：光一个数字说明不了这些记录是好是坏，把最近一条的结论带出来；
					// 但它和本次操作无关，必须明确标成历史 —— 否则「结果尚未确认」这类旧记录
					// 会和上面那句「重启完成」并排，看起来像自相矛盾。
					history[0] && history[0].summary ? React.createElement("span",{className:"dshdr-notice-latest"}," · " + noticeHistoryLabelOf(history[0])) : null,
					// 2026-11-20：清空按钮在标题行末尾（不展开也能点）；点击要拦下来，
					// 否则会连带展开/收起。
					React.createElement("button",{type:"button",className:"dshdr-btn dshdr-notice-clear","data-variant":"outline",
						onClick:(event)=>{ event.preventDefault(); event.stopPropagation(); action.clearReadNotices(); }},t("noticeClearRead"))),
				...history.map(view)));
		}

		/**
		 * 已读诊断摘要里的「历史 · [日期] 结论」（2026-11-20）。
		 *
		 * 这些条目是**过去**的重启记录，跟本次操作没有关系；面板上方已经用一句话说了
		 * 本次结果，所以这里必须显式标成历史，有日期就带上日期。
		 * @param {{summary?: string, details?: object, at?: string}} item - 一条诊断记录。
		 * @returns {string} 带历史标记的摘要。
		 */
		function noticeHistoryLabelOf(item) {
			const raw = item?.details?.at ?? item?.details?.requestedAt ?? item?.at ?? "";
			const at = new Date(String(raw));
			// 2026-11-22：摘要末尾的英文原因码（如 （ready-unconfirmed））在标题行里
			// 又长又没有信息量 —— 展开能看到的完整摘要里还有。这里去掉，省 20 来个字符。
			const text = String(item?.summary ?? "").replace(/（[a-z][a-z-]*）\s*$/u, "").trim();
			if (Number.isNaN(at.getTime())) return t("noticeHistoryLatest", { text });
			const stamp = String(at.getMonth() + 1).padStart(2, "0") + "-" + String(at.getDate()).padStart(2, "0");
			return t("noticeHistoryLatestAt", { stamp, text });
		}

		function RiskDialog(action) {
			if (action.immediate.open || action.pause.open) {
				const immediate = action.immediate.open;
				const pending = action.phase === "restarting";
				return React.createElement("div", { role: "dialog", ref:action.dialogRef, tabIndex:-1, "aria-modal": true, "aria-label": immediate ? t("confirmNow") : t("requestPaused"),
					style: { position: "fixed", inset: 0, zIndex: 10000, background: "rgba(0,0,0,.35)", display: "grid", placeItems: "center" } },
					React.createElement("div", { className: "dshdr-panel-note", style: { maxWidth: 480, background: "var(--dsw-alias-bg-base,white)", padding: 24 } },
						React.createElement("h2", null, immediate ? t("confirmNow") : t("requestPaused")),
						React.createElement("p", null, immediate ? t("confirmNowHint") : action.request.pausedReason),
						immediate
							? React.createElement(React.Fragment, null,
								React.createElement("button", { type: "button", "data-dialog-cancel":"1", disabled: pending, onClick: action.immediate.cancel }, t("riskCancel")),
								// 2026-10-28 危险警示色：确认「立即重启」是破坏性动作的最终
								// 确认 —— 同款 danger 类（DSH 官方范式）。
								React.createElement("button", { type: "button", className: "dshdr-btn dshdr-danger", "data-variant": "primary", disabled: pending, onClick: action.immediate.confirm }, t("confirmNow")))
							: React.createElement(React.Fragment, null,
								React.createElement("button", { type: "button", disabled: pending, onClick: action.pause.wait }, t("continueWaiting")),
								React.createElement("button", { type: "button", disabled: pending, onClick: action.forceNowRestart }, t("forceNow")),
								React.createElement("button", { type: "button", "data-dialog-cancel":"1", disabled: pending, onClick: action.cancelWait }, t("cancelRequest")))));
			}

			if (OfficialRiskConfirmation === null || action.modal.open !== true) return null;
			return React.createElement(OfficialRiskConfirmation, {
				open: true,
				title: t("riskTitle"),
				description: action.modal.text,
				acknowledgeLabel: t("riskAck"),
				cancelLabel: t("riskCancel"),
				closeLabel: t("riskClose"),
				confirmLabel: t("riskConfirm"),
				acknowledged: action.modal.acknowledged,
				onAcknowledgedChange: action.modal.setAcknowledged,
				onCancel: action.modal.cancel,
				onConfirm: action.modal.confirm,
			});
		}

		/**
		 * 2026-12-18：浮层轻提示（挂 shell.overlay）。
		 * 2026-12-24 改版：不再借用官方 Toast 的灰色胶囊 —— 做成插件自己的「重启回执」小卡片：
		 *   [✓]  重启完成                        查看详情 ›
		 *        窗口恢复耗时 29.0 秒
		 *   绿色对勾徽标 + 标题/次行两级文字 + 右侧动作 + 底部 2px 倒计时细线；整张卡可点（按钮），
		 *   点一下收起提示并切到重启面板；停留 6 秒后淡出（「正在重启…」的提示 3 秒、带转圈）。
		 * 颜色全部走 DSH 的 --dsw-* token，默认主题与 Claude 主题都成立。
		 * 只在 store 里有提示时渲染。用独立的 toastListeners 订阅 —— 不算「入口订阅者」，
		 * 不参与 started / 轮询生命周期。挂到 document.body（和官方 Toast 同层 z-index:1100）。
		 * @returns {object} React 元素。
		 */
		function RestartToastOverlay() {
			const bumpPair = React.useState(0);
			const bump = bumpPair[1];
			React.useEffect(() => {
				const listener = () => bump((count) => count + 1);
				restartStore.toastListeners.add(listener);
				return () => { restartStore.toastListeners.delete(listener); };
			}, []);
			const toast = restartStore.getToast();
			const toastKey = toast === null ? null : toast.key;
			const canOpenPanel = toast !== null && toast.action === "open-panel" && typeof openPanelByLayout === "function";
			// 带「查看详情」的完成提示多停几秒，给点击留时间；「正在重启…」用短停留。
			const holdMs = canOpenPanel ? TOAST_DETAILS_HOLD_MS : TOAST_PLAIN_HOLD_MS;
			React.useEffect(() => {
				if (toastKey === null) return undefined;
				const timer = window.setTimeout(() => { restartStore.dismissToast(toastKey); }, holdMs + TOAST_EXIT_MS);
				return () => { window.clearTimeout(timer); };
			}, [toastKey, holdMs]);
			if (toast === null) return React.createElement(React.Fragment, null);

			const isDone = toast.tone === "success";
			const meta = isDone
				? (typeof toast.windowMs === "number" ? t("toastDoneMeta", { sec: (toast.windowMs / 1000).toFixed(1) }) : t("toastDoneMetaPlain"))
				: t("toastStartingMeta");
			const icon = isDone
				? React.createElement("span", { className: "dshdr-toast-icon", "aria-hidden": "true" },
					OfficialCheckCircleIcon !== null
						? React.createElement(OfficialCheckCircleIcon, { size: 18 })
						: React.createElement("svg", { width: "18", height: "18", viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: "1.4", strokeLinecap: "round", strokeLinejoin: "round" },
							React.createElement("circle", { cx: "8", cy: "8", r: "6.3" }),
							React.createElement("path", { d: "M5.2 8.2l1.9 1.9 3.8-4.1" })))
				: React.createElement("span", { className: "dshdr-toast-icon", "data-tone": "busy", "aria-hidden": "true" },
					React.createElement("span", { className: "dshdr-toast-spin" }));
			const body = React.createElement(React.Fragment, null,
				icon,
				React.createElement("span", { className: "dshdr-toast-text" },
					React.createElement("span", { className: "dshdr-toast-title" }, isDone ? t("toastDoneTitle") : toast.text),
					meta === "" ? null : React.createElement("span", { className: "dshdr-toast-meta" }, meta)),
				canOpenPanel
					? React.createElement("span", { className: "dshdr-toast-action" }, t("toastViewDetails"),
						OfficialChevronRightIcon !== null
							? React.createElement(OfficialChevronRightIcon, { size: 14 })
							: React.createElement("svg", { width: "14", height: "14", viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: "1.4", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" },
								React.createElement("path", { d: "M6 3.5L10.5 8 6 12.5" })))
					: null);
			const card = React.createElement("div", {
				className: "dshdr-toast",
				"data-tone": isDone ? "success" : "info",
				role: "status",
				"aria-live": "polite",
				style: { "--dshdr-toast-hold": holdMs + "ms" },
			},
				canOpenPanel
					? React.createElement("button", {
						type: "button",
						className: "dshdr-toast-hit",
						onClick: () => { restartStore.dismissToast(toast.key); openPanelByLayout(); },
					}, body)
					: React.createElement("div", { className: "dshdr-toast-hit" }, body),
				React.createElement("span", { className: "dshdr-toast-progress", "aria-hidden": "true" }));
			// 挂到 document.body：不受 shell.overlay 层叠上下文（z-index:20）限制，与官方 Toast 同层。
			// 拿不到 react-dom（极旧宿主 / 离线夹具）就原位渲染，样式与行为不变。
			if (ReactDOM !== null && typeof ReactDOM.createPortal === "function" && typeof document !== "undefined" && document.body) {
				return ReactDOM.createPortal(card, document.body);
			}
			return card;
		}

		// ── §10 apply / 座位注册（内部再分 10.1–10.3） ──────────────────────
		/**
		 * 插件主体：注册会话标题栏按钮与设置页那一行，都挂在本插件自己的
		 * fiber 上，卸载时随之移除。
		 * @param {object} ctx - 客户端 Cordis 上下文。
		 */
		/**
		 * 客户端半的挂载入口（2026-12-13 加固）。
		 *
		 * 为什么要有这一层：插件与宿主是**两个独立发布物**。宿主升级（例如 0.3.0 把
		 * 设置槽从 ui-settings 搬到 ui-settings-general、或删掉某个槽）时，插件若在
		 * `apply` 里抛错，轻则面板空白，重则整个 Web 界面起不来 —— 用户会被自己装的
		 * 插件锁在 DSH 外面。这里把挂载失败降级成「一条带原始错误的日志 + 其余入口照常」，
		 * 绝不静默：错误原文照常写进日志，供诊断使用。
		 * @param {object} ctx - 客户端 Cordis 上下文。
		 */
		function apply(ctx) {
			try {
				applyInner(ctx)
			} catch (error) {
				const detail = String((error && (error.stack || error.message)) || error)
				try {
					const logger = typeof ctx.logger === "function" ? ctx.logger("dsh-desktop-restart") : null
					if (logger !== null && typeof logger.error === "function") logger.error("client half failed to mount: %s", detail)
				} catch { /* 日志服务不可用 */ }
				try { console.error("dsh-desktop-restart: client half failed to mount", detail) } catch { /* 控制台不可用 */ }
			}
		}

		function applyInner(ctx) {
			// 2026-12-02：切回窗口的刷新监听随插件卸载一起撤掉。
			ctx.effect(() => () => { if (visibilityCleanup !== null) visibilityCleanup(); });
			const slots = ctx.get("slots");
			if (slots === undefined) return;
			// 2026-12-27：DSH 0.4.0-rc.1 起 Cordis 把 timer 服务键迁到 std:timer（旧 timer 不再提供）；
			// 先取新键，取不到再回退旧键，兼容 rc.5 与 rc.1+。
			const timer = ctx.get("std:timer") ?? ctx.get("timer");

			// 2026-12-18 晚：模块级的两个「用宿主服务打开」桥（可选服务，缺了只是点了没反应）。
			// 每次用的时候才去 ctx.get：apply 那一刻服务未必已经就绪。
			openPanelByLayout = () => {
				try {
					const layout = typeof ctx.get === "function" ? ctx.get("layout") : undefined;
					if (layout !== undefined && layout !== null && typeof layout.selectPanel === "function") {
						layout.selectPanel(PANEL_ID);
						return true;
					}
				} catch { /* 面板没注册上：什么都不做 */ }
				return false;
			};
			openSessionByWorkspace = (sessionId) => {
				try {
					if (typeof sessionId !== "string" || sessionId === "") return false;
					const workspace = typeof ctx.get === "function" ? ctx.get("uiWorkspace") : undefined;
					if (workspace !== undefined && workspace !== null && typeof workspace.openSession === "function") {
						workspace.openSession(sessionId);
						return true;
					}
				} catch { /* 服务不可用 / 会话已不存在：安静地什么都不做 */ }
				return false;
			};

			// ── §10.1 locale 注册 + 入口共用 helper（守卫文案 / tooltip / 禁用判据 / 外观） ──────
			// 字典注册进官方 locale 服务（issue #1）：语言跟随 DSH 主应用设置。
			// 接入方式：inject 声明 "locale" 后直接访问 ctx.locale；取不到时保留兜底 t()。
			I18n.bind(ctx.locale ?? (typeof ctx.get === "function" ? ctx.get("locale") : undefined));

			/**
			 * 2026-12-18：快捷键（可选服务）。默认 primary+shift+R → 打开重启面板。
			 *
			 * 只做「打开面板」，不直接触发重启 —— 重启是破坏性操作，面板里有两击确认与守卫提示，
			 * 快捷键只负责把人送到那个界面。拿不到 shortcuts 服务、或默认键被别的插件占了
			 * （register 会抛 Conflicting shortcut defaults）都静默跳过，不影响其它功能。
			 * 不走导出的 inject 数组（boot 回归锁定 ["slots","locale"]），用 ctx.get 可选读取。
			 * @returns {() => void} 注销函数；没注册成时是空函数。
			 */
			function registerShortcut() {
				let shortcuts;
				try { shortcuts = typeof ctx.get === "function" ? ctx.get("shortcuts") : undefined; } catch { shortcuts = undefined; }
				if (shortcuts === undefined || shortcuts === null || typeof shortcuts.register !== "function") return () => {};
				const binding = { code: "KeyR", modifiers: ["primary", "shift"] };
				try {
					return shortcuts.register({
						id: ID + ".open-panel",
						label: () => t("shortcutOpenLabel"),
						// DSH 0.4.0-rc.1 起 ShortcutCommand 必填 aliases（Reference.tsx 直接展开 ...row.aliases）。
						aliases: ["restart", "desktop restart"],
						defaults: {
							"desktop:macos": binding,
							"desktop:windows": binding,
							"desktop:linux": binding,
							"web:macos": binding,
							"web:windows": binding,
						},
						regions: ["page", "editable"],
						modals: [],
						resolve: () => {
							let layout;
							try { layout = typeof ctx.get === "function" ? ctx.get("layout") : undefined; } catch { layout = undefined; }
							if (layout === undefined || layout === null || typeof layout.selectPanel !== "function") {
								return { status: "blocked", reason: t("shortcutNoPanel") };
							}
							return {
								status: "handled",
								run: () => {
									try { layout.selectPanel(PANEL_ID); } catch { /* 面板没注册上：什么都不做 */ }
								},
							};
						},
					});
				} catch {
					return () => {};
				}
			}

			// 快捷键：可选服务，注册失败 / 缺服务都不影响插件挂载；卸载时注销。
			ctx.effect(() => registerShortcut());

			/**
			 * 守卫提示后面那句「你可以怎么办」。
			 *
			 * 两类守卫的出路完全不同：任务在跑是「确认之后仍可重启」；插件正在
			 * 安装/更新则是**硬拦**（宿主半连 force 都不放行）—— 后者再写
			 * 「仍可重启」就是骗人，只能说等它装完。
			 *
			 * 只用 `blocked` 措辞，**不用它禁用按钮**：状态是上一次查询的快照，
			 * 拿它锁人会把「其实已经装完」的情况一起锁住；真正说了算的是点下去
			 * 时宿主半的回答。
			 * @param {object} action - 动作状态。
			 * @param {string} retryText - 非硬拦时追加的那句话。
			 * @returns {string} 追加文本；没有守卫时为空串。
			 */
			function guardSuffix(action, retryKey) {
				if (action.guardHint === "") return "";
				if (action.blocked === true) return t("blockedSuffix");
				const queuedOnly = taskClassificationOf(action) === "queued";
				if (action.waiting === true) return t(queuedOnly ? "waitingQueuedSuffix" : "waitingSuffix");
				if (retryKey === "forceTwoClickSuffix" && queuedOnly) return t("queuedForceTwoClickSuffix");
				return t(retryKey);
			}

			/**
			 * 三个入口共用的 tooltip 文案。
			 * @param {object} action - 动作状态。
			 * @returns {string} 提示。
			 */
			/**
			 * 悬停提示：只说一句当前状态（2026-11-23）。
			 *
			 * 两轮反馈的结果：① 原来把「上一轮结果」放最高优先，点完按钮进入确认态甚至
			 * 正在重启时，提示还挂着上一轮那句静态说明 —— 看不出状态变了；② 改成
			 * 「状态 · 基础说明」拼接后又太长，一个悬停读不完。所以现在：**按正在发生
			 * 什么排序，且只出一句**，空闲时才回落到那句基础说明。
			 * @param {object} action - 动作状态。
			 * @returns {string} 提示文字。
			 */
			function tooltipOf(action) {
				// 2026-11-23：只给一句 —— 状态优先，不再拼「· 重启整个桌面应用（…）」。
				const one = (detail) => (detail === "" ? t("wholeAppTooltip") : detail);
				const busy = action.phase === "restarting"
					|| action.request?.state === "executing"
					|| action.op?.result === "pending";
				if (busy) return one(t("tooltipRestarting"));
				if (action.phase === "confirm") return one(t("tooltipConfirmNext"));
				if (action.phase === "warn") {
					if (action.guardHint !== "") return one(action.guardHint + guardSuffix(action, "clickTwiceSuffix"));
					return one(action.message);
				}
				// 2026-10-26 缺陷 2：countdown / paused / waiting 期间复用 waitingLine ——
				// 含剩余秒数与最晚取消时刻，标题栏与侧栏按钮都能回答「还要等多久」。
				const waiting = waitingLine(action);
				if (waiting !== "") return one(waiting);
				if (action.phase === "error") return one(action.message);
				if (action.statusError !== "") return one(action.statusError);
				if (action.desktop === false) return one(t("desktopOnly"));
				if (action.guardHint !== "") return one(action.guardHint + guardSuffix(action, "clickTwiceSuffix"));
				if (action.op !== null && action.op.result === "ok") {
					const done = restartConclusionOf(action);
					if (done !== null) return one(done);
				}
				if (action.op !== null && ["failed", "unknown"].includes(action.op.result)) {
					return one(opTextOf(action.op));
				}
				return t("wholeAppTooltip");
			}

			/**
			 * 忙碌 / 冷却 / 非桌面版时按钮不可点；已排程之后也不必再点。
			 * @param {object} action - 动作状态。
			 * @returns {boolean} 是否禁用。
			 */
			/**
			 * 主按钮的类名（2026-10-29 决策甲）：warn 态加 danger 警示色。
			 * 有任务在跑时主按钮显示「仍要重启？」且第二击会**直接打断任务**
			 * —— 破坏性动作落在按钮本身，红色预警随之落在按钮上
			 * （与 DSH 官方 dangerButton 同款变量覆盖，见 .dshdr-danger）。
			 * confirm 态（无任务，二击走普通倒计时）保持主色不变。
			 * @param {object} action - 动作状态。
			 * @returns {string} 类名（空串 = 无附加类）。
			 */
			function mainDangerClass(action) {
				// 2026-11-19：确认态（confirm）也是「即将做破坏性操作」，必须同样标红。
				// 原来只有 warn 加这个类，真机上面板的「确认重启」是蓝的。
				// 2026-11-22：始终挂 dshdr-main-btn —— 文案在「重启 / 确认重启 / 仍要重启?」
				// 之间切换，没有最小宽度时按钮会跟着变胖变瘦。
				const danger = action.phase === "warn" || action.phase === "confirm" ? " dshdr-danger" : "";
				return " dshdr-main-btn" + danger;
			}

			function isDisabled(action) {
				// 2026-12-11：宿主说「重启不可用」（配置停用 / 缺平台鉴权）时，按钮直接置灰 ——
				// 以前要点下去才收到 403/503，看着像坏了。
				if (action.hostEnabled === false) return true;
				// 2026-10-28：等待/倒计时/暂停（请求由宿主管着）一律禁用。
				// 此前不含这三态：主按钮可点但 press 只武装 confirm，界面上毫无
				// 反馈，CONFIRM_MS 内第二击会 send({}) 真正提交 —— 「一次像坏了、
				// 两次直接重启」。常规出口是旁边的「取消等待」；显式「仍要立即重启」
				// 走 forceNowRestart（设计内入口，不受此禁用影响）。
				// 这是三个入口共用的**单一判定函数**；面板原先自带一份重复表达式，
				// 本轮合并，不再维护两套。
				if (action.request !== null
					&& ["waiting", "countdown", "paused"].includes(action.request.state)) return true;
				return action.phase === "restarting"
					|| action.phase === "done"
					|| action.opBusy === true
					|| (action.desktop === false && action.statusError === "")
					|| (action.phase === "warn" && action.armed === false);
			}

			const DANGER_COLOR = "var(--dsw-alias-state-error-primary,#ec1313)";

			/**
			 * 按入口类型算出可见文案（账号菜单 / 侧栏底部 / 标题栏状态短词）。
			 * @param {object} action - 动作状态。
			 * @param {"account" | "footer" | "header"} entry - 入口类型。
			 * @returns {string | null} 文案；标题栏 idle 或刚取消时为 null。
			 */
			function entryLabelOf(action, entry) {
				if (entry === "account") {
					// 2026-12-23：账号菜单是动作列表（不像标题栏/侧栏是常驻入口），等待/倒计时/暂停态直接显示
					// 动作「取消等待」并可点——不再显示旧的禁用态「已锁定」（用户反馈：为什么这里是锁定的？）。
					if (isCancellable(action)) return t("cancelWaiting");
					// 2026-11-10 用户反馈：结果未知时菜单项变成「结果未知」，看着像坏了。
					// 账号菜单是入口，不是状态面板 —— 终态 unknown 一律显示中性名称，
					// 具体结论留在插件面板与悬停提示里（真机那次其实是成功但回执晚到）。
					// 只在「上轮结论是 unknown」且当前没有进行中交互时中性化；
					// confirm/warn/restarting 属于本轮交互，必须照常显示（R09）。
					const quietUnknown = action.op?.result === "unknown"
						&& action.phase !== "confirm" && action.phase !== "warn" && action.phase !== "restarting";
					// 2026-11-19：idle 用短名「重启」，与官方「设置」「退出登录」同一风格
					//（此前用「重启桌面应用」，在菜单里比邻项长一截）。
					return quietUnknown || (action.phase === "idle" && !action.waiting && !action.opBusy) ? t("accountRestart") : labelOf(action);
				}
				if (entry === "footer") {
					// 2026-12-22：侧栏底部入口在可取消态显示等待状态（重启等待中 / Waiting to restart），
					// 悬停/聚焦时原地换成「取消等待」——与标题栏一致（footerLabelOf 的确认/警告文案不变）。
					return isCancellable(action) ? t("labelWaiting") : footerLabelOf(action);
				}
				if (entry === "header") {
					const cancelled = action.phase === "idle" && (action.request?.reason === "cancelled" || action.message === t("waitingCancelled"));
					// 2026-12-23 扫描：非空闲态下显示「已取消」只看 message 是不是取消文案；
					// 上一轮取消留下的 request.reason 不能让本轮的错误/其它消息（如「宿主内部错误」）被贴成「已取消」。
					return cancelled ? null : action.message !== "" && action.phase !== "warn"
						? (action.message === t("nothingToCancel") ? t("headerNoWait") : action.message === t("waitingCancelled") ? t("headerCancelled") : t("headerResult"))
						: headerStateOf(action);
				}
				return labelOf(action);
			}

			/**
			 * 账号菜单、侧栏底部、标题栏三个入口共用的「动作状态 → 外观」纯函数。
			 * 各入口只负责挂位置与绑点击，不再各自重复计算文案、危险色、禁用与 data-phase。
			 * @param {object} action - 动作状态快照。
			 * @param {"account" | "footer" | "header"} entry - 入口类型。
			 * @returns {{ label: string | null, phase: string, disabled: boolean, busy: boolean, danger: boolean, color: string, title: string }}
			 */
			function entryAppearanceOf(action, entry) {
				const phase = action.phase;
				const busy = phase === "restarting"
					|| action.request?.state === "executing"
					|| action.op?.result === "pending";
				const danger = phase === "warn" || phase === "confirm";
				const color = danger ? DANGER_COLOR : "";
				const disabled = isDisabled(action);
				let title;
				if (entry === "account") {
					title = warnConfirmLineOf(action) || tooltipOf(action);
				} else {
					const scheduleNote = scheduleNoteOf(action);
					const baseTooltip = tooltipOf(action);
					title = scheduleNote === "" ? baseTooltip : baseTooltip + " · " + scheduleNote;
				}
				return {
					label: entryLabelOf(action, entry),
					phase,
					disabled,
					busy,
					danger,
					color,
					title,
				};
			}

			// ── §10.2 视图组件（Views 命名空间，按域分组 10.2a–10.2f） ───────────
			// ── §10.2a 动作按钮与提示 ─────────────────────────────────────────
			/** 状态路由失败时提供明确的重试动作。 */
			/** 常驻「刷新」：正常状态下重读一次宿主状态（出错时交给 StatusRetry）。 */
			function RefreshButton(action, flashed, onRefreshClick) {
				if (action.statusError !== "") return null;
				if (action.desktop === false) return null;
				const label = action.statusPending ? t("wait") : (flashed === true ? t("refreshed") : t("refreshStatus"));
				const handleClick = typeof onRefreshClick === "function" ? onRefreshClick : action.refreshStatus;
				const props = { variant: "outline", disabled: action.statusPending === true, onClick: handleClick, "aria-label": label, title: label };
				return OfficialButton !== null
					? React.createElement(OfficialButton, props, label)
					: React.createElement("button", Object.assign({ type: "button", className: "dshdr-btn", "data-variant": "outline" }, props), label);
			}

			function StatusRetry(action) {
				// 2026-10-30 修复重复按钮：只在状态读取**真的失败**时出现，
				// 标签恒为「重试状态」。此前 statusError==="" && opBusy===true
				// 时也渲染且标签与 RefreshButton 相同（refreshStatus）—— 执行
				// 期间面板出现两个「刷新状态」（0.4.5 就有的缺陷，真机报告）。
				// 执行期间的刷新由常驻 RefreshButton 独自承担，功能不缺失。
				if (action.statusError === "") return null;
				const label = t("retryStatus");
				const props = {
					variant: "ghost",
					disabled: action.statusPending,
					onClick: action.refreshStatus,
					"aria-label": label,
				};
				return OfficialButton !== null
					? React.createElement(OfficialButton, props, action.statusPending ? t("wait") : label)
					: React.createElement("button", Object.assign({ type: "button", className: "dshdr-btn", "data-variant": "ghost" }, props),
						action.statusPending ? t("wait") : label);
			}

			/**
			 * 人工清除出口（2026-11-03 r2 审查）：宿主的 clearOp 早已存在，但客户端
			 * 从来没有入口 —— 记录缺失时用户是唯一能核对现场的人，这条出口必须点得到。
			 *
			 * 只在宿主**可能接受**时出现：
			 *   · reason === "record-missing"：任何时候都可以试（宿主只在锁仍被活
			 *     进程持有时 409，面板会显示失败原因并保留按钮）；
			 *   · 其余情形必须是「终态且不忙」（宿主对 busy/currentOp 非 null 一律 409）。
			 * pending 中的操作（哪怕 needsManualCheck）不显示 —— 那不是清除能解决的。
			 * @param {object} action - 动作状态。
			 * @returns {object | null} 按钮元素，或 null。
			 */
			function ClearOpButton(action) {
				const op = action.op;
				if (op === null || action.desktop === false) return null;
				if (op.reason !== "record-missing" && !(op.result === "unknown" && action.opBusy !== true)) return null;
				const label = t("clearOpLabel");
				const props = { variant: "ghost", onClick: action.clearRestartOp, "aria-label": label, title: label };
				return OfficialButton !== null
					? React.createElement(OfficialButton, props, label)
					: React.createElement("button", Object.assign({ type: "button", className: "dshdr-btn", "data-variant": "ghost" }, props), label);
			}

			/**
			 * 「等空闲再重启」按钮（B 项）：只在守卫响着且非桌面版守卫之外的
			 * 场景出现；已挂起等待时变成「取消等待」。放在动作按钮旁边，
			 * 不参与两步确认 —— 等待本来就不打断任何东西。
			 * @param {object} action - 动作状态。
			 * @returns {object | null} 按钮元素，或 null（没有守卫时）。
			 */
			function WaitButton(action) {
				if (action.desktop === false) return null;
				if (action.guardHint === "" && action.waiting !== true) return null;
				const waiting = action.waiting === true;
				const onClick = waiting ? action.cancelWait : action.waitForIdle;
				const label = waiting ? t("cancelWaiting") : t("waitAndRestart");
				// 2026-10-28：等待期间主重启按钮已禁用（isDisabled 硬守卫），
				// 「取消等待」成了唯一常规出口 —— 视觉升为主操作（primary），
				// 「仍要立即重启」降为次级（ghost）。主次对调：此前取消是 ghost，
				// 与「它现在是主路径」不符，用户反馈「取消入口太弱」。
				// forceNowRestart 显式路径原样保留。
				const mainVariant = waiting ? "primary" : "ghost";
				const main = OfficialButton !== null
					? React.createElement(OfficialButton, {
						variant: mainVariant,
						onClick: onClick,
						onMouseEnter: action.refreshOnIntent,
						onFocus: action.refreshOnIntent,
						title: label,
					}, label)
					: React.createElement("button", {
						type: "button",
						className: "dshdr-btn",
						"data-variant": mainVariant,
						onClick: onClick,
						onMouseEnter: action.refreshOnIntent,
						onFocus: action.refreshOnIntent,
						title: label,
					}, label);
				// 2026-10-28 合并决策（用户选乙）：移除等待态的独立「仍要立即重启」
				// 按钮 —— 有任务时的打断确认已并入主按钮第二击（armInterruptConfirm），
				// 等待/暂停态保留的显式入口是暂停询问框的 forceNow（RiskDialog）。
				// 此处等待态只渲染「取消等待」（唯一常规出口）；非等待态保持原样
				// （「等空闲再重启」ghost）。forceNowRestart 函数与状态机保留，
				// 供暂停询问框与合并路径内部复用。
				// 2026-12-18 晚：还给出「这轮答完就重启」—— 只在确实有正在生成的轮次、且还没在等待时出现。
				// 排队消息多的时候它比「等空闲」更早放人；排队消息、后台任务不耽误这次重启。
				if (!waiting && action.guardHint !== "" && Number(action.tasksTurns) > 0 && typeof action.waitForTurn === "function") {
					const turnLabel = t("waitTurnAndRestart");
					const turnTitle = t("waitTurnTitle");
					const turnProps = { variant: "ghost", onClick: action.waitForTurn, onMouseEnter: action.refreshOnIntent, onFocus: action.refreshOnIntent, title: turnTitle };
					const turnButton = OfficialButton !== null
						? React.createElement(OfficialButton, turnProps, turnLabel)
						: React.createElement("button", Object.assign({ type: "button", className: "dshdr-btn", "data-variant": "ghost" }, turnProps), turnLabel);
					return React.createElement(React.Fragment, null, main, turnButton);
				}
				return main;
			}

			// ── §10.2b 标题栏与侧栏入口 ───────────────────────────────────────
			/** 会话标题栏上的常驻按钮：照官方那个座位里的动作按钮做。 */
			function HeaderRestartButton() {
				const action = useRestart(timer);
				const view = entryAppearanceOf(action, "header");
				// 详细提示不进 aria-label（皮肤插件会把它当可见标题），走 describedby。
				const described = ariaDescriptionOf(action);
				const hintId = useHintId();
				// 2026-10-27 缺陷 1/2：标题栏自己的可见状态与就地取消。
				// - headerStateText：非 idle 时的短状态词（确认重启 / 5s / 等待中 /
				//   已暂停 / 重启中…）。idle 为 null —— 不渲染任何节点、不占宽度。
				// - cancellable：waiting / countdown / paused 时为 true（executing
				//   不可撤回，不出现取消）。
				const headerStateText = view.label;
				const cancellable = isCancellable(action);
				// 2026-12-22 追加：取消成功后的短暂反馈（「✓ 已取消」约 1.5 秒，期间不响应点击=防误触），
				// 以及刚进入可取消态时先亮约 1.4 秒「✕ 取消等待」作为可发现性提示（随后淡回状态词）。
				const flashCancel = action.cancelFlash === true;
				const cancelBusy = action.phase === "restarting";
				const [peekCancel, setPeekCancel] = React.useState(false);
				React.useEffect(() => {
					if (!cancellable) { setPeekCancel(false); return undefined; }
					setPeekCancel(true);
					const id = window.setTimeout(() => { setPeekCancel(false); }, HEADER_PEEK_MS);
					return () => { window.clearTimeout(id); };
				}, [cancellable]);
				// 临期定时也允许就地取消（第一层提醒的可操作部分）。
				// 2026-12-02 自查：只在空闲态提示定时；否则手动重启的倒计时会被定时文案顶掉，
				// 面板也会同时出现「5s」与「定时关闭 42 秒后」两块。
				// 有手动重启在跑（等待/倒计时/暂停/执行中）时，定时提示一律让位。
				// 2026-12-03 真机：宿主**永远**返回一个 restartRequest 对象（空闲时 state 为 "idle"），
				// 所以不能用「对象非空」判断「有手动重启在跑」—— 那会让待执行条永远不显示。
				// 必须看状态值：只有真正在进行中的几种才算。
				const busyWithManual = action.waiting === true
					|| ["waiting", "countdown", "paused", "executing"].includes(action.request?.state);
				const imminentSchedule = view.phase === "idle" && !busyWithManual
					&& scheduleIsImminent(action.scheduleNext, action.remindersOff === true)
					? action.scheduleNext : null;

				const cancelAria = t("cancelWaiting") + " · " + ariaLabelOf(action);
				const content = flashCancel
					? [CheckGlyph(12), React.createElement("span", { className: "dshdr-header-state dshdr-hc-flash-label", role: "status" }, t("headerCancelled"))]
					: [
						Glyph(12),
						// 2026-12-01：临期时用按钮文字本身当提醒（比角标更容易被看到）。
						imminentSchedule !== null
							? React.createElement("span", { className: "dshdr-header-state dshdr-header-imminent", "aria-hidden": true },
								scheduleIsOverdue(imminentSchedule)
									? t("headerImminentDue", { kind: scheduleKindOf(imminentSchedule.kind) })
									: t("headerImminent", { sec: String(Math.max(0, Math.ceil(scheduleRemainMsOf(imminentSchedule) / 1000))), kind: scheduleKindOf(imminentSchedule.kind) }))
							: (headerStateText === null || (action.message !== "" && action.phase !== "warn")) && React.createElement("span", {
								className:"dshdr-header-name", "aria-hidden":true,
							}, t("restart")),
						headerStateText !== null && React.createElement("span", {
							className: "dshdr-header-state",
							"aria-hidden": true,
						}, headerStateText),
						// 悬停/键盘聚焦时显示的那一层（平时不可见，由 CSS 切换；读屏走 aria-label）。
						cancellable && React.createElement("span", { className: "dshdr-hc-cancel", "aria-hidden": true },
							CancelGlyph(12), React.createElement("span", { className: "dshdr-hc-cancel-label" }, t("cancelWaiting"))),
					];

				const mainButton = React.createElement("button", {
					type: "button",
					className: "dshdr-trigger",
					"data-phase": view.phase,
					"data-header-main": "1",
					"data-request-state": action.request?.state ?? (action.waiting ? "waiting" : undefined),
					// 2026-12-22 用户定稿：「悬停变取消」。可取消态（等待/倒计时/已暂停）标题栏只有一个按钮：
					// 平时显示状态（重启等待中 / 5s / 已暂停），鼠标悬停或键盘聚焦时原地换成「✕ 取消等待」，
					// 点击即取消这次重启等待（走既有 cancelWait 语义：cancelled:true → 已取消等待；
					// false → 没有可取消的等待，复用 F2 已修的如实上报，不把 false 显示成已取消）。
					"data-cancel-on-hover": cancellable && !flashCancel ? "1" : undefined,
					"data-cancel-peek": cancellable && peekCancel && !flashCancel ? "1" : undefined,
					"data-cancel-flash": flashCancel ? "1" : undefined,
					// 2026-12-02 用户反馈：侧边栏收起时看不到角标，标题栏要能提醒。
					// 只染空闲态：确认/警告/重启中的颜色语义优先。
					// 2026-12-02：用户可关掉「入口标记」；关掉后这里保持默认色，不染色。
					"data-schedule": action.scheduleNext === null || view.phase !== "idle" || action.badgesOff === true ? undefined
						: (scheduleIsImminent(action.scheduleNext, action.remindersOff === true) ? "soon" : "active"),
					"data-busy": view.busy ? "1" : "0",
					// 可取消时按钮不再是禁用状态（悬停显示「取消等待」，可点）；执行中/不可撤回保持禁用。
					// 「✓ 已取消」反馈期间也不禁用（不置灰），只是不挂 onClick、aria-disabled，拦截连点。
					disabled: cancellable || flashCancel ? false : view.disabled,
					// 2026-12-23 用户反馈：可取消态的悬停提示太长（等待详情+在等谁+最晚取消+点击提示堆成三行）。
					// 这里只留一句短提示「点击取消这次重启等待 / Click to cancel this restart wait」；
					// 等待详情仍在面板里，读屏走 aria-label（取消等待 · 状态）与 aria-describedby。
					title: flashCancel ? t("headerCancelled") : (cancellable ? t("headerCancelWaitHint") : view.title),
					"aria-label": flashCancel ? t("headerCancelled") : (cancellable ? cancelAria : ariaLabelOf(action)),
					"aria-disabled": flashCancel ? "true" : undefined,
					"aria-describedby": described === "" ? undefined : hintId,
					"aria-busy": view.busy ? "true" : undefined,
					onClick: flashCancel ? undefined : (cancellable ? (cancelBusy ? undefined : action.cancelWait) : action.press),
					onMouseEnter: action.refreshOnIntent,
					onFocus: action.refreshOnIntent,
				}, ...content);

				return React.createElement(React.Fragment, null,
					mainButton,
					described !== "" && React.createElement("span", { id: hintId, className: "dshdr-sr-only" }, described),
					// 2026-10-23 用户要求：标题栏要有个「刷新」。注意**只刷新状态**，
					// 绝不做整页重载——那会按旧 rev 请求 bundle，导致 boot 失败。
					EntryRegistry.switches.headerRefresh === true && React.createElement("button", {
						type: "button",
						// --label 修饰类：让文字可见（默认 .dshdr-label 是 display:none，只显示图标）
						className: "dshdr-trigger dshdr-trigger--label",
						"data-variant": "ghost",
						disabled: action.statusPending === true,
						title: t("refreshShort"),
						"aria-label": t("refreshShort"),
						onClick: action.refreshStatus,
					}, RefreshStatusGlyph(12), React.createElement("span", { className: "dshdr-label" }, t("refreshShort"))),
					// 这里不要再放「重载页面」按钮：整页 re-boot 在桌面壳里会拿主进程启动时
					// 缓存的旧引导图去请求宿主，插件文件在应用运行期间被改过时该条目的 rev 已失效，
					// 本插件那一项激活失败 → web boot 整体失败 → 主进程弹「禁用第三方插件」恢复框。
					RiskDialog(action));
			}
			/** 设置页那一行：标题、说明和两步确认的重启按钮。 */
		function SettingsRestartRow() {
				const action = useRestart(timer, false);
				const busy = action.phase === "restarting" || action.request?.state === "executing" || action.op?.result === "pending";
				const hint = busy
					? t("restartingPageHint")
					: (["ok", "failed", "unknown"].includes(action.op?.result)
						? opTextOf(action.op)
						: (action.message !== ""
						? (action.phase === "warn" ? action.message + t("warnAgainHint") : action.message)
						: (action.statusError !== ""
							? action.statusError
							: (action.desktop === false
							? t("desktopOnlyRow")
							: (action.guardHint !== ""
								? action.guardHint + guardSuffix(action, "clickTwiceInterruptSuffix")
								: (action.restart !== null ? restartReceiptText(action.restart) : t(DEFAULT_HINT_KEY)))))));
				const icon = Glyph(16);
				// 2026-10-22 入口差异化：设置页是「配置与诊断」，不放破坏性主操作。
				// 重启统一走会话标题栏；这里只提供「刷新状态」，避免在设置里误触。
				const refreshLabel = action.statusPending ? t("wait") : t("refreshStatus");
				const shared2 = {
					disabled: action.statusPending,
					title: t("settingsRestartMoved"),
					"aria-label": refreshLabel,
					onClick: action.refreshStatus,
				};
				const button = OfficialButton !== null
					? React.createElement(OfficialButton, Object.assign({ variant: "ghost", icon: icon }, shared2), refreshLabel)
					: React.createElement("button", Object.assign({
						type: "button",
						className: "dshdr-btn",
						"data-variant": "ghost",
					}, shared2), icon, refreshLabel);

				return React.createElement(React.Fragment, null,
                    PhaseAnnouncement(action),
					React.createElement("div", { className: "dshdr-row" },
						React.createElement("div", { className: "dshdr-row-text" },
							React.createElement("span", { className: "dshdr-row-label" }, t("pluginName")),
							React.createElement("span", {
								className: "dshdr-hint",
								"data-tone": toneOf(action),
								// 状态变化要能被读屏软件念出来：从「没事」变成「有任务在跑」时，
								// 只靠颜色变化对读屏用户是看不见的。
								"aria-live": "off",
							}, hint)),
						React.createElement("span", { className: "dshdr-row-actions" }, button)));
			}

			/**
			 * 左侧边栏底部的入口：照官方插件面板那个 42px 动作行做。
			 *
			 * 座位会把 `{ wide }`（侧栏是否展开）传进来：收起成 rail 时官方那个行变成
			 * 36×36 圆形、只剩图标，这里照同样规则。
			 * @param {{ wide?: boolean }} [props] - 座位传入的属性。
			 * @returns {object} React 元素。
			 */
			function SidebarRestartAction(props) {
				const action = useRestart(timer);
				const wide = !(props !== undefined && props !== null && props.wide === false);
				const view = entryAppearanceOf(action, "footer");
				// 详细提示只能走 describedby（第三方皮肤会把 aria-label 当可见行标题）。
				const described = ariaDescriptionOf(action);
				const hintId = useHintId();
				// 2026-12-22：侧栏底部入口也支持「悬停变取消」（与标题栏一致）：
				// 可取消态（等待/倒计时/已暂停）不再禁用——平时显示「重启等待中 / Waiting to restart」，
				// 悬停或键盘聚焦换成「✕ 取消等待」，点击即取消等待；取消成功后同样短暂显示「✓ 已取消」。
				const cancellable = isCancellable(action);
				const flashCancel = action.cancelFlash === true;
				const cancelBusy = action.phase === "restarting";
				const footLabel = flashCancel ? t("headerCancelled") : view.label;
				const footAria = flashCancel ? t("headerCancelled") : (cancellable ? t("cancelWaiting") + " · " + ariaLabelOf(action) : ariaLabelOf(action));
				// 2026-12-23：与标题栏一致——可取消态悬停提示只留一句短的「点击取消这次重启等待」。
				const footTitle = flashCancel ? t("headerCancelled") : (cancellable ? t("headerCancelWaitHint") : view.title);

				return React.createElement(React.Fragment, null,
                    PhaseAnnouncement(action),
					React.createElement("div", { className: "dshdr-foot", "data-rail": wide ? "0" : "1" },
						React.createElement("button", {
							type: "button",
							className: "dshdr-foot-badge",
							"data-phase": view.phase,
							"data-busy": view.busy ? "1" : "0",
							"data-cancel-on-hover": cancellable && !flashCancel ? "1" : undefined,
							"data-cancel-flash": flashCancel ? "1" : undefined,
							disabled: cancellable || flashCancel ? false : view.disabled,
							title: footTitle,
							"aria-label": footAria,
							"aria-disabled": flashCancel ? "true" : undefined,
							"aria-describedby": described === "" ? undefined : hintId,
							"aria-busy": view.busy ? "true" : undefined,
							onClick: (event) => {
								if (flashCancel) return;
								// 主题接管页脚时：账号弹层里的静态副本点一下就打开重启面板，不在菜单里做「看不见的两步确认」。
								if (ClaudeTheme.footerClickFromMirror() && openPanelByLayout()) return;
								if (cancellable) { if (!cancelBusy) action.cancelWait(); return; }
								action.press();
							},
							onMouseEnter: action.refreshOnIntent,
							onFocus: action.refreshOnIntent,
						},
							React.createElement("span", { className: "dshdr-glyph-wrap" },
								flashCancel ? CheckGlyph(14) : Glyph(14),
								// 2026-12-01：有定时挂起时加一枚小钟表；临期转红。贴着图标，不撑宽。
								// 2026-12-02 用户反馈：按钮已经是红色（确认/警告/错误）时，右上角再挂一个
								// 定时小圆点语义打架 —— 红色本身就是更强的信号，这时不再叠标记。
								!flashCancel && action.scheduleNext !== null && action.badgesOff !== true && !["confirm", "warn", "error"].includes(view.phase) && React.createElement("span", {
									className: "dshdr-sched-dot",
									"data-soon": scheduleIsImminent(action.scheduleNext, action.remindersOff === true) ? "1" : "0",
									"aria-hidden": "true",
								})),
							React.createElement("span", { className: "dshdr-foot-label" }, footLabel),
							// 悬停/聚焦时显示的取消层（默认 display:none，由 CSS 切换；读屏走 aria-label）。
							cancellable && !flashCancel && React.createElement("span", { className: "dshdr-hc-cancel", "aria-hidden": true },
								CancelGlyph(14), React.createElement("span", { className: "dshdr-hc-cancel-label" }, t("cancelWaiting"))))),
					described !== "" && React.createElement("span", { id: hintId, className: "dshdr-sr-only" }, described),
					RiskDialog(action));
			}
			/**
			 * 左上角那条面板行的图标。座位只把 `{ size, active }` 传进来 —— 整行
			 * （按钮、tooltip、文字、active 态）都是侧栏自己画的，这里只给图标。
			 * @param {{ size?: number }} [props] - 座位传入的属性。
			 * @returns {object} React 元素。
			 */
			function PanelGlyph(props) {
				const size = props !== undefined && props !== null && typeof props.size === "number" ? props.size : 16;
				// 面板入口也要能看出「有定时挂着」：座位只画图标，所以这里自己订阅共享状态再包一层。
				const action = useRestart(timer);
				const next = action.scheduleNext ?? null;
				// 2026-11-22：官方侧栏图标普遍留白多、视觉更小；我们的刷新环几乎占满画布，
				// 同一个 size 会显得大一圈。内缩 2px 让视觉重量与邻居一致（16→14、18→16）。
				const icon = Glyph(Math.max(12, size - 2));
				// 同上：红色状态不叠定时小圆点。
				if (next === null || action.badgesOff === true || ["confirm", "warn", "error"].includes(action.phase)) return icon;
				return React.createElement("span", { className: "dshdr-glyph-wrap" },
					icon,
					React.createElement("span", {
						className: "dshdr-sched-dot",
						"data-soon": scheduleIsImminent(next, action.remindersOff === true) ? "1" : "0",
						"aria-hidden": "true",
					}));
			}

			/** 设置左侧导航图标（DSH 0.3.0+ settings.section.icon 插槽），与侧栏入口同比例内缩 2px。 */
			function SettingsSectionIcon(props) {
				const size = props !== undefined && props !== null && typeof props.size === "number" ? props.size : 16;
				return Glyph(Math.max(12, size - 2));
			}

			/** 折叠区展开/收起箭头：优先用官方 IconChevron*，缺失时退回内联 SVG。 */
			function ChevronGlyph(open, size = 14) {
				if (open && OfficialChevronDownIcon !== null) return React.createElement(OfficialChevronDownIcon, { size });
				if (!open && OfficialChevronRightIcon !== null) return React.createElement(OfficialChevronRightIcon, { size });
				return React.createElement("svg", {
					width: size, height: size, viewBox: "0 0 16 16", fill: "none",
					stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round",
					"aria-hidden": "true",
				}, React.createElement("path", { d: open ? "M3.5 6L8 10.5 12.5 6" : "M6 3.5l4.5 4.5L6 12.5" }));
			}

			/**
			 * 主区里的重启面板：点左上角那一条切过来。
			 *
			 * 面板本身不是「动作座位」，所以这里放一个正经的说明 + 官方 `Button`（primary），
			 * 有任务在跑时照旧走官方 `RiskConfirmation` 确认。
			 * @returns {object} React 元素。
			 */
			/**
			 * 2026-12-18 晚：守卫提示里的会话名 —— 点一下用官方工作区服务直接打开那个会话。
			 * 只列宿主 /status 给了 id 的会话（最多 5 个）；点的时候拿不到工作区服务就安静地不做（与其它可选服务一样）。
			 * @param {object} action - 快照（guardSessions / openSession）。
			 * @returns {object | null} 行内链接行，或 null。
			 */
			function GuardSessionLinks(action) {
				const sessions = Array.isArray(action.guardSessions) ? action.guardSessions : [];
				if (sessions.length === 0 || typeof action.openSession !== "function") return null;
				return React.createElement("p", { className: "dshdr-session-links" },
					React.createElement("span", null, t("guardOpenSessions")),
					...sessions.map((item, index) => React.createElement("button", {
						key: "dshdr-session-link-" + String(index),
						type: "button",
						className: "dshdr-session-link",
						title: t("openSessionHint", { name: item.title }),
						"data-session-id": item.id,
						onClick: () => { action.openSession(item.id); },
					}, shortGuardName(item.title))));
			}

			/**
			 * 把 op.interrupted 收口成界面用的形状（宿主 opSummary 已经清洗过一次，这里再防一手坏数据）。
			 * @param {object} action - 快照（op.interrupted）。
			 * @returns {{turns: number, queued: number, jobs: number, sessions: {id: string, title: string}[], jobNames: string[]} | null} 清单。
			 */
			function interruptedViewOf(action) {
				const raw = action?.op?.interrupted;
				if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
				const count = (value) => Number.isInteger(value) && value > 0 ? value : 0;
				const turns = count(raw.turns);
				const queued = count(raw.queued);
				const jobs = count(raw.jobs);
				const sessions = [];
				if (Array.isArray(raw.sessions)) {
					for (const item of raw.sessions) {
						if (sessions.length >= 5) break;
						if (item === null || typeof item !== "object") continue;
						if (typeof item.title !== "string" || item.title.trim() === "") continue;
						sessions.push({ id: typeof item.id === "string" ? item.id : "", title: item.title.trim() });
					}
				}
				const jobNames = [];
				if (Array.isArray(raw.jobNames)) {
					for (const item of raw.jobNames) {
						if (jobNames.length >= 5) break;
						if (typeof item === "string" && item.trim() !== "") jobNames.push(item.trim());
					}
				}
				if (turns === 0 && queued === 0 && jobs === 0 && sessions.length === 0 && jobNames.length === 0) return null;
				return { turns, queued, jobs, sessions, jobNames };
			}

			/**
			 * 2026-12-18 晚：重启后的「被打断清单」—— 只在最近一次重启的记录里带了这个字段时显示。
			 * 会话名能点回原会话；后台任务只列名字。数字用宿主记下的那一刻，不受之后轮询影响。
			 * @param {object} action - 快照（op）。
			 * @returns {object | null} 说明块，或 null。
			 */
			function InterruptedNote(action, dismissState) {
				const interrupted = interruptedViewOf(action);
				if (interrupted === null) return null;
				const opId = typeof action?.op?.id === "string" ? action.op.id : "";
				if (dismissState?.ackedId === opId && opId !== "") return null;
				if (dismissState === undefined && isInterruptedAcked(opId)) return null;
				const parts = [];
				if (interrupted.turns > 0) {
					const tText = t("interruptedTurns", { n: String(interrupted.turns) });
					parts.push(interrupted.turns === 1 ? tText.replace(/\bagents\b/u, "agent") : tText);
				}
				if (interrupted.jobs > 0) {
					const jText = t("interruptedJobs", { n: String(interrupted.jobs) });
					parts.push(interrupted.jobs === 1 ? jText.replace(/\bjobs\b/u, "job") : jText);
				}
				if (interrupted.queued > 0) {
					const qText = t("interruptedQueued", { n: String(interrupted.queued) });
					parts.push(interrupted.queued === 1 ? qText.replace(/\bsessions\b/u, "session") : qText);
				}
				const names = [];
				interrupted.sessions.forEach((item, index) => {
					const label = t("guardSessionName", { name: shortGuardName(item.title) });
					if (item.id !== "" && typeof action.openSession === "function") {
						names.push(React.createElement("button", {
							key: "dshdr-interrupted-session-" + String(index),
							type: "button",
							className: "dshdr-session-link",
							title: t("openSessionHint", { name: item.title }),
							"data-session-id": item.id,
							onClick: () => { action.openSession(item.id); },
						}, label));
					} else {
						names.push(React.createElement("span", { key: "dshdr-interrupted-session-" + String(index) }, label));
					}
				});
				interrupted.jobNames.forEach((name, index) => {
					names.push(React.createElement("span", { key: "dshdr-interrupted-job-" + String(index) }, t("guardJobName", { name: shortGuardName(name) })));
				});
				const onDismiss = dismissState?.onDismiss;
				return React.createElement("div", { className: "dshdr-interrupted", "data-interrupted": "1" },
					React.createElement("div", { className: "dshdr-interrupted-body" },
						React.createElement("p", null, t("interruptedLead", { parts: parts.join(t("listSep")) })),
						names.length > 0 && React.createElement("p", { className: "dshdr-interrupted-names" }, ...names),
						React.createElement("p", { className: "dshdr-interrupted-note" }, t("interruptedNote"))),
					onDismiss && opId !== "" ? React.createElement("button", {
						type: "button",
						className: "dshdr-btn dshdr-interrupted-dismiss",
						"data-variant": "outline",
						onClick: () => onDismiss(opId),
					}, t("interruptedDismiss")) : null);
			}

			// ── §10.2c 重启面板（视图模型 + 无状态渲染辅助 + 组件壳） ───────────
			const RestartPanelCore = (() => {
				function computeViewModel(action) {
					const history = action.historyStats ?? null;
					const historyList = Array.isArray(action.historyItems) ? action.historyItems : [];
					const busyWithManual = action.waiting === true
						|| ["waiting", "countdown", "paused", "executing"].includes(action.request?.state);
					const pendingSchedule = action.phase === "idle" && !busyWithManual && action.remindersOff !== true
						? action.scheduleNext : null;
					const scheduleHasEnabledRule = action.schedule?.on?.hours === true
						|| action.schedule?.on?.restartAt === true
						|| action.schedule?.on?.shutdownAt === true
						|| (Array.isArray(action.schedule?.plans) && action.schedule.plans.some((p) => p?.enabled === true));
					const scheduleUnavailableLine = action.scheduleUnavailable === true && scheduleHasEnabledRule
						? t("scheduleUnavailable") : null;
					const scheduleRollbackFailedLine = action.scheduleRollbackFailed === true
						? t("scheduleRollbackFailed") : null;
					const pendingImminent = pendingSchedule !== null && scheduleIsImminent(pendingSchedule, false);
					const missedLine = missedScheduleText(action);
					const lastFireLine = lastFireText(action);
					const stageLine = stageLineOf(action.historyItems);
					const busy = action.phase === "restarting" || action.request?.state === "executing" || action.op?.result === "pending";
					const label = action.phase === "confirm" ? t("confirmRestartShort")
						: (action.phase === "warn" && action.armed === true ? t("stillRestartShort") : labelOf(action));
					const disabled = isDisabled(action);
					const panelBusy = action.phase === "warn"
						|| action.phase === "restarting" || action.waiting === true
						|| action.guardHint !== "" || action.op?.result === "pending"
						|| (action.request !== null && ["waiting", "countdown", "paused", "executing"].includes(action.request.state));
					const desc = action.statusError !== "" ? action.statusError
						: (action.desktop === false ? t("desktopOnlyPanel") : (panelBusy ? t("panelDesc") : t("panelDescIdle")));
					const guardWarn = action.guardHint === "" || action.phase === "warn"
						? ""
						: action.guardHint + guardSuffix(action, "forceTwoClickSuffix");
					const panelNote = scheduleNoteOf(action);
					const rawStatus = statusOf(action);
					const headerStatus = rawStatus === t("statusReady") || rawStatus === t("statusBusy") || rawStatus === t("statusQueued") ? "" : rawStatus;
					return {
						history,
						historyList,
						pendingSchedule,
						scheduleUnavailableLine,
						scheduleRollbackFailedLine,
						pendingImminent,
						missedLine,
						lastFireLine,
						stageLine,
						busy,
						label,
						disabled,
						desc,
						guardWarn,
						panelNote,
						headerStatus,
					};
				}

				function recoveredShortOf(action, historyList, conclusion) {
					if (conclusion === null || action.op?.result !== "ok" || String(action.op?.reason ?? "") === "stopped-by-schedule") return "";
					if (latestRestartOf(historyList) === null) return "";
					const at = new Date(String(action.restart?.hostReadyAt ?? action.restart?.at ?? ""));
					if (Number.isNaN(at.getTime())) return "";
					const clock = [at.getHours(), at.getMinutes(), at.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
					return t("receiptDoneShort", { time: clock });
				}

				function renderFacts(action, historyList, conclusion, historyStats) {
					const kind = taskClassificationOf(action);
					const taskKey = kind === "unknown" ? "taskUnknown" : kind === "queued" ? "taskQueued" : kind === "idle" ? "taskVerified" : "taskBusy";
					const taskTone = kind === "idle" ? "ok" : kind === "unknown" ? "warn" : "warn";
					const latest = latestRestartOf(historyList);
					const hasWin = latest !== null && typeof latest.windowMs === "number" && Number.isFinite(latest.windowMs) && latest.windowMs >= 0;
					const lastLabelKey = hasWin ? "historyLastWindowLabel" : (latest !== null ? "historyLastReadyLabel" : "historyLastLabel");
					const recoveredShort = recoveredShortOf(action, historyList, conclusion);
					const deltaShort = historyShortDeltaOf(latest, historyStats);
					return React.createElement("dl", { className: "dshdr-panel-facts" },
						React.createElement("div", null, React.createElement("dt", null, t("taskCheckTitle")),
							React.createElement("dd", null,
								React.createElement("span", { className: "dshdr-fact-main" },
									React.createElement("span", { className: "dshdr-fact-dot", "data-tone": taskTone, "aria-hidden": "true" }),
									t(taskKey)))),
						React.createElement("div", null, React.createElement("dt", null, t("nextCountdown")), React.createElement("dd", null, Number.isInteger(action.countdownSeconds) ? (action.countdownSeconds === 0 ? t("idleWaitNone") : t("secondsValue", { sec: String(action.countdownSeconds) })) : "—")),
						React.createElement("div", null, React.createElement("dt", null, t(lastLabelKey)),
							React.createElement("dd", { title: conclusion ?? undefined },
								React.createElement("span", null, lastRunReadyText(historyList)),
								deltaShort !== null ? React.createElement("span", { className: "dshdr-fact-pill", "data-delta": deltaShort.tone }, deltaShort.text) : null,
								recoveredShort !== "" ? React.createElement("span", { className: "dshdr-fact-sub" }, "· " + recoveredShort) : null)));
				}

				function pendingItemTitle(item) {
					return pendingRuleName(item);
				}

				function renderPendingBanner(action, pendingSchedule, pendingImminent, moreOpen = false, onToggleMore = null) {
					if (pendingSchedule === null) return false;
					const busyAction = action.scheduleAction?.busy === true || action.scheduleAction?.hold === true;
					const forceMode = typeof pendingSchedule.force === "boolean"
						? pendingSchedule.force
						: (action.schedule !== null && action.schedule !== undefined && typeof action.schedule.force === "boolean"
							? action.schedule.force : null);
					const pendingCadence = scheduleCadenceOf(pendingSchedule, action.schedule);
					const pendingName = pendingItemTitle(pendingSchedule);
					const pendingRuleTag = pendingName !== "" && pendingName !== scheduleKindOf(pendingSchedule.kind) ? " · " + pendingName : "";
					const pendingNote = pendingSchedule.waitingForIdle === true
						? t("schedWaitingForIdle")
						: action.schedulePostponed !== null && action.schedulePostponed !== undefined
							? t("schedPendingPostponed", { when: nextWhenOf(action.schedulePostponed.until) })
							: pendingCadence.repeating
								? t("schedPendingRepeatNote", { cadence: pendingCadence.label })
								: pendingSchedule.source === "plan" && pendingSchedule.repeat === "once"
									? t("schedPendingOnceNote")
									: t("schedPendingNote");
					const cancelTip = pendingCadence.repeating
						? t("schedPendingCancelRepeatTip", { cadence: pendingCadence.label })
						: pendingSchedule.source === "plan" && pendingSchedule.repeat === "once"
							? t("schedPendingCancelOnceTip")
							: undefined;
					const allUpcoming = Array.isArray(action.scheduleNextAll) ? action.scheduleNextAll : [];
					const moreUpcoming = allUpcoming.length > 1 ? allUpcoming.slice(1, 6) : [];
					return React.createElement("div", {
						className: "dshdr-pending" + (pendingImminent ? " dshdr-pending-now" : ""),
						role: "status",
						"aria-live": pendingImminent ? "polite" : "off",
					},
						React.createElement("div", { className: "dshdr-pending-main" },
							React.createElement("span", { className: "dshdr-pending-text" },
								React.createElement("span", { className: "dshdr-pending-title" },
									scheduleIsOverdue(pendingSchedule)
										? t("imminentBannerDue", { kind: scheduleKindOf(pendingSchedule.kind) })
										: pendingImminent
											? t("imminentBanner", {
												sec: String(Math.max(0, Math.ceil(scheduleRemainMsOf(pendingSchedule) / 1000))),
												kind: scheduleKindOf(pendingSchedule.kind),
											})
											: t(pendingSchedule.kind === "shutdown" ? "schedPendingShutdown" : "schedPendingRestart", {
												when: nextWhenOf(pendingSchedule.at),
											}) + pendingRuleTag,
									forceMode !== null ? React.createElement("span", {
										className: "dshdr-pending-mode",
										"data-force": forceMode ? "1" : "0",
									}, t(forceMode ? "schedPendingModeForce" : "schedPendingModeWait")) : null),
								React.createElement("span", { className: "dshdr-pending-note" }, pendingNote)),
							React.createElement("div", { className: "dshdr-pending-btns" },
								React.createElement("button", {
									type: "button",
									className: "dshdr-btn dshdr-pending-chip",
									"data-variant": "outline",
									disabled: busyAction,
									onClick: () => { void postponeSchedule(pendingSchedule, 15); },
								}, t("schedPostponeShort", { min: "15" })),
								React.createElement(OfficialButton ?? "button", {
									type: "button", variant: "primary",
									className: OfficialButton ? "dshdr-pending-postpone" : "dshdr-btn dshdr-btn-primary dshdr-pending-postpone",
									"data-variant": "primary",
									disabled: busyAction,
									onClick: () => { void postponeSchedule(pendingSchedule, 30); },
								}, t("schedPostpone", { min: "30" })),
								React.createElement("button", {
									type: "button",
									className: "dshdr-btn dshdr-pending-chip",
									"data-variant": "outline",
									disabled: busyAction,
									onClick: () => { void postponeSchedule(pendingSchedule, 60); },
								}, t("schedPostponeShort", { min: "60" })),
								React.createElement(OfficialButton ?? "button", {
									type: "button", variant: "outline",
									className: OfficialButton ? "dshdr-pending-cancel" : "dshdr-btn dshdr-pending-cancel",
									"data-variant": "outline",
									title: cancelTip,
									disabled: busyAction,
									onClick: () => { void skipScheduledRun(pendingSchedule); },
								}, t("cancelThisRun")))),
						moreUpcoming.length > 0 && typeof onToggleMore === "function" ? React.createElement("div", { className: "dshdr-pending-more" },
							moreOpen ? React.createElement("div", { className: "dshdr-pending-more-list" },
								...moreUpcoming.map((item, idx) => {
									const itemTitle = pendingItemTitle(item);
									const itemCad = scheduleCadenceOf(item, action.schedule).label;
									const showCad = itemCad !== "" && itemCad !== itemTitle;
									return React.createElement("div", { key: (item.key ?? "up") + "-" + idx, className: "dshdr-pending-more-row" },
										React.createElement("span", { className: "dshdr-plan-kind", "data-kind": item.kind }, scheduleKindOf(item.kind)),
										React.createElement("span", { className: "dshdr-pending-more-name" }, itemTitle),
										showCad ? React.createElement("span", { className: "dshdr-pending-more-cadence" }, "· " + itemCad) : null,
										React.createElement("span", { className: "dshdr-pending-more-when" }, nextWhenOf(item.at) + " · " + remainTextOf(scheduleRemainMsOf(item))));
								})) : null,
							moreOpen ? React.createElement("div", { className: "dshdr-pending-more-foot" },
								React.createElement("button", {
									type: "button",
									className: "dshdr-pending-more-toggle",
									"aria-expanded": "true",
									onClick: onToggleMore,
								}, t("schedPendingMoreHide") + " ▴"),
								React.createElement("span", { className: "dshdr-pending-more-hint" }, t("schedPendingMoreHint")))
								: React.createElement("button", {
									type: "button",
									className: "dshdr-pending-more-toggle",
									"aria-expanded": "false",
									onClick: onToggleMore,
								}, t("schedPendingMoreShow", { n: String(allUpcoming.length - 1) }) + " ▾")) : null);
				}

				function renderActionButton(action, vm) {
					const icon = Glyph(16);
					const shared = {
						disabled: vm.disabled,
						title: vm.panelNote === "" ? tooltipOf(action) : tooltipOf(action) + " · " + vm.panelNote,
						"aria-label": ariaLabelOf(action),
						"aria-busy": vm.busy ? "true" : undefined,
						onClick: action.press,
						onMouseEnter: action.refreshOnIntent,
						onFocus: action.refreshOnIntent,
					};
					return OfficialButton !== null
						? React.createElement(OfficialButton, Object.assign({ variant: "primary", icon: icon, className: mainDangerClass(action).trim() || undefined }, shared), vm.label)
						: React.createElement("button", Object.assign({
							type: "button",
							className: "dshdr-btn" + mainDangerClass(action),
							"data-variant": "primary",
							"data-busy": vm.busy ? "1" : "0",
						}, shared), icon, vm.label);
				}

				return { computeViewModel, recoveredShortOf, renderFacts, renderPendingBanner, renderActionButton };
			})();

			function RestartPanel() {
				const action = useRestart(timer);
				const [ackedInterruptedId, setAckedInterruptedId] = React.useState(() => {
					try { return window.localStorage.getItem(INTERRUPTED_ACK_KEY) || ""; } catch { return ""; }
				});
				const [diag, setDiag] = React.useState({ busy: false, message: "" });
				const [moreSchedulesOpen, setMoreSchedulesOpen] = React.useState(false);
				const [refreshFlashed, setRefreshFlashed] = React.useState(false);
				const refreshArmedRef = React.useRef(false);
				const refreshWasPendingRef = React.useRef(false);
				const refreshFlashCancelRef = React.useRef(null);
				const clearRefreshFlash = () => {
					const cancel = refreshFlashCancelRef.current;
					if (typeof cancel === "function") {
						refreshFlashCancelRef.current = null;
						try { cancel(); } catch { /* 定时器已失效或页面已卸载 */ }
					}
				};
				React.useEffect(() => clearRefreshFlash, []);
				React.useEffect(() => {
					if (action.statusPending === true) {
						refreshWasPendingRef.current = true;
						return;
					}
					if (refreshArmedRef.current === true && refreshWasPendingRef.current === true) {
						refreshArmedRef.current = false;
						refreshWasPendingRef.current = false;
						if (action.statusError === "") {
							setRefreshFlashed(true);
							clearRefreshFlash();
							const fire = () => {
								refreshFlashCancelRef.current = null;
								setRefreshFlashed(false);
							};
							// rc.1+ TimerService.timeout 返回 () => void 取消函数（无 clearTimeout 方法）；
							// 兼容无 timer 服务或测试桩返回数字 id 的情况。
							if (typeof timer?.timeout === "function") {
								const handle = timer.timeout(fire, 1500);
								refreshFlashCancelRef.current = typeof handle === "function"
									? handle
									: (handle !== undefined && handle !== null && typeof window !== "undefined" && typeof window.clearTimeout === "function"
										? () => { window.clearTimeout(handle); }
										: null);
							} else if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
								const id = window.setTimeout(fire, 1500);
								refreshFlashCancelRef.current = () => { window.clearTimeout?.(id); };
							}
						}
					}
				}, [action.statusPending, action.statusError]);
				const onRefreshClick = () => {
					refreshArmedRef.current = true;
					setRefreshFlashed(false);
					action.refreshStatus();
				};
				const copyDiag = () => {
					if (diag.busy === true) return;
					setDiag({ busy: true, message: "" });
					fetchJSON(DIAGNOSTICS_ROUTE, { method: "GET" })
						.then(async ({ response, body }) => {
							if (!response.ok || body?.ok !== true || typeof body.text !== "string") throw new Error("diag-failed");
							const copied = await copyText(body.text);
							setDiag({ busy: false, message: copied ? t("diagCopied") : t("diagFailed") });
						})
						.catch(() => setDiag({ busy: false, message: t("diagFailed") }));
				};
				const dismissInterrupted = (id) => {
					ackInterrupted(id);
					setAckedInterruptedId(id);
				};
				React.useEffect(() => {
					restartStore.setPanelOpen(true);
					return () => { restartStore.setPanelOpen(false); };
				}, []);
				const vm = RestartPanelCore.computeViewModel(action);
				const button = RestartPanelCore.renderActionButton(action, vm);
				const conclusion = restartConclusionOf(action);
				const foldConclusionIntoFact = RestartPanelCore.recoveredShortOf(action, vm.historyList, conclusion) !== "";
				const showHistory = historyPanelVisible();
				const retryBtn = StatusRetry(action);
				const waitBtn = WaitButton(action);
				const clearBtn = ClearOpButton(action);
				const diagBtn = React.createElement("button", {
					type: "button",
					className: "dshdr-btn dshdr-panel-diag-btn",
					"data-variant": "outline",
					disabled: diag.busy === true,
					onClick: copyDiag,
				}, diag.busy === true ? t("diagBusy") : t("diagCopy"));
				const statusText = vm.headerStatus !== "" ? vm.headerStatus : (action.guardHint !== "" ? statusOf(action) : t("statusReady"));
				const headerTone = (() => {
					if (action.desktop === false) return "plain";
					if (action.statusError !== "" || action.phase === "error" || action.op?.result === "failed") return "error";
					if (action.phase === "warn" || action.op?.result === "unknown" || action.guardHint !== "" || action.waiting === true
						|| (action.request !== null && ["waiting", "countdown", "paused"].includes(action.request.state))) return "warn";
					if (action.phase === "restarting" || action.op?.result === "pending" || action.request?.state === "executing") return "plain";
					if (statusText === t("statusReady") || action.phase === "done") return "ok";
					return toneOf(action);
				})();
				const waitingText = waitingLine(action);
				const expectedText = (action.waiting === true || action.op?.result === "pending") ? expectedRestartLine(action) : "";
				const guardBanner = (vm.guardWarn !== "" || waitingText !== "")
					? React.createElement("div", { className: "dshdr-panel-warn dshdr-panel-warn-bar" },
						React.createElement("div", { className: "dshdr-panel-warn-copy" },
							vm.guardWarn !== "" ? React.createElement("span", null, vm.guardWarn) : null,
							GuardSessionLinks(action),
							waitingText !== "" ? React.createElement("span", { "aria-live": "off" }, waitingText) : null,
							expectedText !== "" ? React.createElement("span", null, expectedText) : null),
						waitBtn !== null ? React.createElement("div", { className: "dshdr-panel-warn-actions" }, waitBtn) : null)
					: null;
				const opHasIssue = action.op !== null && !(action.op.result === "pending" && action.op.needsManualCheck !== true);
				const opBlock = conclusion !== null
					? (foldConclusionIntoFact ? null : React.createElement("p", { className: "dshdr-panel-note", "aria-live": "off" }, conclusion))
					: (action.op !== null || action.opError !== "" || action.restart !== null
						? React.createElement("div", { className: opHasIssue || action.opError !== "" ? "dshdr-panel-warn dshdr-panel-warn-bar" : "dshdr-panel-note dshdr-panel-note-bar" },
							React.createElement("div", { className: opHasIssue || action.opError !== "" ? "dshdr-panel-warn-copy" : "dshdr-panel-note-copy" },
								action.op !== null ? React.createElement("span", { "aria-live": "off" }, opTextOf(action.op)) : null,
								action.opError !== "" ? React.createElement("span", { "aria-live": "polite" }, action.opError) : null,
								action.restart !== null ? React.createElement("span", null, restartReceiptText(action.restart)) : null),
							(clearBtn !== null || opHasIssue || action.opError !== "")
								? React.createElement("div", { className: "dshdr-panel-warn-actions" }, clearBtn, (opHasIssue || action.opError !== "") ? diagBtn : null)
								: null)
						: null);
				const isStatusErrBanner = action.statusError !== "" && retryBtn !== null;
				return React.createElement(React.Fragment, null,
					PhaseAnnouncement(action),
					React.createElement("div", { className: "dshdr-panel" },
						React.createElement("div", { className: "dshdr-panel-inner" },
						React.createElement("div", { className: "dshdr-panel-header" },
							React.createElement("div", { className: "dshdr-panel-heading-copy" },
								React.createElement("div", { className: "dshdr-panel-title-row" },
									React.createElement("h2", { className: "dshdr-panel-title" }, t("pluginName")),
									React.createElement("span", {
										className: "dshdr-panel-status",
										"data-tone": headerTone,
										"aria-live": "off",
									},
										React.createElement("span", { className: "dshdr-status-dot", "aria-hidden": "true" }),
										statusText)),
								isStatusErrBanner
									? React.createElement("div", { className: "dshdr-panel-warn dshdr-panel-warn-bar", role: "alert" },
										React.createElement("span", { className: "dshdr-panel-warn-copy" }, vm.desc),
										React.createElement("div", { className: "dshdr-panel-warn-actions" }, retryBtn))
									: React.createElement("p", { className: "dshdr-panel-desc" }, vm.desc)),
							React.createElement("div", { className: "dshdr-panel-top-actions" }, RefreshButton(action, refreshFlashed, onRefreshClick), button)),
						React.createElement("div", { className: "dshdr-panel-body" },
							vm.scheduleRollbackFailedLine !== null && React.createElement("p", {
								className: "dshdr-panel-warn",
								role: "alert",
								"aria-live": "assertive",
							}, vm.scheduleRollbackFailedLine),
							action.hostDisabledReason !== "" && React.createElement("p", { className: "dshdr-panel-warn", role: "status" }, action.hostDisabledReason),
							RestartPanelCore.renderFacts(action, vm.historyList, conclusion, vm.history),
							!showHistory && vm.stageLine !== null && React.createElement("p", { className: "dshdr-panel-stages" }, vm.stageLine),
							vm.scheduleUnavailableLine !== null && React.createElement("p", {
								className: "dshdr-panel-warn",
								role: "status",
							}, vm.scheduleUnavailableLine),
							RestartPanelCore.renderPendingBanner(action, vm.pendingSchedule, vm.pendingImminent, moreSchedulesOpen, () => setMoreSchedulesOpen((v) => !v)),
							action.scheduleAction?.text ? React.createElement("p", {
								className: "dshdr-panel-note",
								"data-tone": action.scheduleAction.tone,
								role: action.scheduleAction.tone === "error" ? "alert" : "status",
								"aria-live": action.scheduleAction.tone === "error" ? "assertive" : "polite",
							}, action.scheduleAction.text) : null,
							vm.missedLine !== null && React.createElement("p", { className: "dshdr-sched-missed", role: "status" }, vm.missedLine),
							vm.lastFireLine !== null && React.createElement("p", { className: "dshdr-sched-last", role: "status" }, vm.lastFireLine),
							React.createElement(AuthCookieWarning, { health: action.authCookie }),
							DiagnosticNotices(action),
							opBlock,
							InterruptedNote(action, { ackedId: ackedInterruptedId, onDismiss: dismissInterrupted }),
							guardBanner,
							guardBanner === null && waitBtn !== null ? React.createElement("div", { className: "dshdr-panel-actions" }, waitBtn) : null,
							opBlock === null && clearBtn !== null ? React.createElement("div", { className: "dshdr-panel-actions" }, clearBtn) : null,
							action.clearOpError !== "" && React.createElement("p", { className: "dshdr-panel-warn", "aria-live": "polite" }, action.clearOpError),
							action.message !== "" && React.createElement("p", {
								className: "dshdr-panel-note",
								"aria-live": "off",
							}, action.phase === "warn" ? warnConfirmLineOf(action) : action.message),
							showHistory && React.createElement(RestartHistoryCard, {
								history: { stats: vm.history, items: vm.historyList },
								stageLine: vm.stageLine,
								diag,
								onCopyDiag: copyDiag,
							})))),
					RiskDialog(action));
			}

			/**
			 * 「重启行为」表单（2026-12-01 重排，按官方 SettingsForm / SettingsValueField 的尺寸）。
			 *
			 * 最终形态是**每项一行、行内编辑**（见 H9/H21）：名称 / 值或控件 / 编辑或保存撤销 / 开关
			 * 共用固定列（grid-template-columns: minmax(0,1fr) 160px 72px auto），行与行严格对齐。
			 * 平时只读展示当前值；点「编辑」才出现输入框，行内 ✓ 保存、× 撤销，保存后行内反馈。
			 * 定时项另有独立开关（与值分开，停用后值仍保留）。
			 * 官方组件绑的是宿主 configForms，我们走自己的 prefs 路由，所以照抄尺寸与 token，
			 * 不直接复用组件。
			 * @returns {object} React 元素。
			 */
			// ── §10.2d 设置表单与历史（纯字段核心 + 无状态行渲染 + 组件壳） ─────
			const BehaviorFormCore = (() => {
				const INITIAL_VALUES = { countdown: 0, warnExpire: 15, hours: 0, restartAt: "", shutdownAt: "", force: false, warn: true, badge: true, breaker: { enabled: true, max: 2, windowMin: 60 }, on: { hours: false, restartAt: false, shutdownAt: false }, plans: [], legacyMigrated: false, intervalDeferred: null };
				const formatBreakerWindow = (windowMin) => {
					const m = Math.max(15, Number(windowMin) || 60);
					return m % 60 === 0 ? t("schedBreakerWindowHours", { h: String(m / 60) }) : t("schedBreakerWindowMins", { m: String(m) });
				};
				const isSchedule = (key) => key === "hours" || key === "restartAt" || key === "shutdownAt";
				const isToggle = (key) => key === "force" || key === "warn" || key === "badge";
				const isValid = (key, value) => {
					if (key === "countdown") return Number.isInteger(Number(value)) && Number(value) >= 0 && Number(value) <= 60;
					if (key === "warnExpire") return Number.isInteger(Number(value)) && Number(value) >= 5 && Number(value) <= 60;
					if (key === "hours") return Number.isInteger(Number(value)) && Number(value) >= 0 && Number(value) <= 72;
					if (key === "restartAt" || key === "shutdownAt") return value === "" || /^([01]\d|2[0-3]):[0-5]\d$/u.test(String(value));
					return true;
				};
				const queryOf = (key, value) => {
					if (key === "countdown") return "countdown=" + encodeURIComponent(String(value));
					if (key === "warnExpire") return "warnExpire=" + encodeURIComponent(String(value));
					if (key === "hours") return "schedRestartHours=" + encodeURIComponent(String(value));
					if (key === "restartAt") return "schedRestartAt=" + encodeURIComponent(value);
					if (key === "shutdownAt") return "schedShutdownAt=" + encodeURIComponent(value);
					if (key === "warn") return "schedWarn=" + (value ? "1" : "0");
					if (key === "badge") return "schedBadge=" + (value ? "1" : "0");
					return "schedForce=" + (value ? "1" : "0");
				};
				const flagQueryOf = (key, value) => (key === "hours" ? "schedHoursOn=" : key === "restartAt" ? "schedRestartAtOn=" : "schedShutdownAtOn=") + (value ? "1" : "0");
				const valueText = (saved, key) => {
					if (key === "countdown" || key === "warnExpire") return t("secondsValue", { sec: String(saved[key]) });
					if (!isSchedule(key)) return "";
					const value = saved[key];
					if (value === undefined || value === "" || Number(value) === 0) return t("notSet");
					return key === "hours" ? t("schedHoursValue", { n: String(value) }) : String(value);
				};
				const renderSwitch = (key, label, checked, onChange, saving) => {
					const name = key === "force" ? label : t("scheduleEnable", { label });
					return OfficialSwitch
						? React.createElement(OfficialSwitch, { id: "dshdr-switch-" + key, checked, disabled: saving, label: name, onChange })
						: React.createElement("input", { id: "dshdr-switch-" + key, type: "checkbox", role: "switch", checked, disabled: saving, "aria-label": name, onChange: (e) => onChange(e.target.checked) });
				};
				function renderField(ctx) {
					const { key, id, label, hint, extraClass = "", saved, draft, editing, fields, nextRuns, onDraftChange, onBeginEdit, onDiscardEdit, onSaveField, onToggleForce, onToggleWarn, onToggleBadge, onToggleSchedule, onResetInterval } = ctx;
					const state = fields[key] ?? {};
					const isEditing = editing === key;
					const isDirty = String(draft[key]) !== String(saved[key]);
					const enabledFlag = saved.on?.[key] === true;
					const toggleOnly = isToggle(key);
					let control = null;
					let nextLine = null;
					// 2026-12-28：间隔重启被「取消本次」顺延到很远时，给一行说明 + 恢复原计划（清掉 intervalAfter）。
					const deferredLine = key === "hours" && typeof saved.intervalDeferred === "string"
						? React.createElement("span", { className: "dshdr-field-next dshdr-interval-deferred", "data-deferred": "1", role: "status" },
							t("schedIntervalDeferred", { when: nextWhenOf(saved.intervalDeferred) }),
							React.createElement("button", { type: "button", className: "dshdr-interval-reset", disabled: state.saving === true, onClick: () => { if (typeof onResetInterval === "function") void onResetInterval(); } }, t("schedIntervalReset")))
						: null;
					if (!toggleOnly) {
						if (!isEditing) {
							const paused = isSchedule(key) && !enabledFlag;
							const text = valueText(saved, key);
							const hasValue = paused ? text !== t("notSet") : true;
							const nextRun = isSchedule(key) && !paused ? nextRuns.find((item) => item?.key === key) ?? null : null;
							const modeLabel = saved.force === true ? t("schedPlanModeForce") : t("schedPlanModeWait");
							nextLine = nextRun !== null && nextRun.at
								? React.createElement("span", { className: "dshdr-field-next", "data-soon": scheduleIsImminent(nextRun, saved.warn === false) ? "1" : "0" },
									t("nextRunLine", { when: nextWhenOf(nextRun.at) + " · " + remainTextOf(nextRun.inMs) }),
									key === "hours" ? React.createElement("span", { className: "dshdr-plan-mode", "data-force": saved.force === true ? "1" : "0" }, " · " + modeLabel) : null)
								: null;
							control = React.createElement("span", { className: "dshdr-field-value-col" },
								React.createElement("span", { className: "dshdr-field-value-wrap" },
									React.createElement("span", {
										className: "dshdr-field-value" + (isSchedule(key) && hasValue ? " dshdr-field-chip" : ""),
										"data-paused": paused ? "1" : undefined,
									}, text)));
						} else if (key === "countdown" || key === "warnExpire" || key === "hours") {
							control = React.createElement("span", { className: "dshdr-field-inline", "data-unit": key === "hours" ? "hours" : "sec" },
								React.createElement("input", {
									id,
									className: "dshdr-field-input",
									type: "number",
									min: key === "warnExpire" ? 5 : key === "hours" ? 1 : 0,
									max: key === "countdown" ? 60 : key === "warnExpire" ? 60 : 72,
									step: 1,
									value: String(draft[key]),
									onChange: (e) => onDraftChange(key, e.target.value),
									onKeyDown: (e) => {
										if (e.key === "Enter") {
											e.preventDefault();
											if (isDirty && isValid(key, draft[key]) && state.saving !== true) void onSaveField(key);
										} else if (e.key === "Escape") {
											e.preventDefault();
											e.stopPropagation();
											onDiscardEdit(key);
										}
									},
									"aria-label": label,
								}),
								React.createElement("span", { className: "dshdr-field-unit", "aria-hidden": "true" }, key === "hours" ? t("schedHoursUnit") : t("secondsShort")));
						} else {
							control = React.createElement(TimeField, { id, value: draft[key], label, onChange: (value) => onDraftChange(key, value) });
						}
					}
					const actions = state.saved === true
						? React.createElement("span", { className: "dshdr-field-saved", role: "status" }, t("schedSaved"))
						: isEditing ? React.createElement("span", { className: "dshdr-field-edit-actions" },
							React.createElement("button", { type: "button", className: "dshdr-field-icon", "data-action": "save", disabled: !isDirty || !isValid(key, draft[key]) || state.saving === true, title: t("saveField", { label }), "aria-label": t("saveField", { label }), onClick: () => { void onSaveField(key); } }, "✓"),
							React.createElement("button", { type: "button", className: "dshdr-field-icon", "data-action": "discard", disabled: state.saving === true, title: t("discardEdit", { label }), "aria-label": t("discardEdit", { label }), onClick: () => onDiscardEdit(key) }, "×"))
						: !toggleOnly ? React.createElement("button", { type: "button", className: "dshdr-field-edit", onClick: () => onBeginEdit(key), "aria-label": t("editField", { label }) }, t("editAction")) : null;
					const hasActivePlan = saved.on?.hours === true || saved.on?.restartAt === true || saved.on?.shutdownAt === true
						|| (Array.isArray(saved.plans) && saved.plans.some((p) => p?.enabled === true));
					const forceWarn = key === "force" && draft.force === true
						? (hasActivePlan
							? React.createElement("span", { className: "dshdr-field-warn", role: "status" }, t("schedForceActiveWarn"))
							: React.createElement("span", { className: "dshdr-field-hint", role: "status" }, t("schedForceIdleHint")))
						: null;
					const rowModeClass = toggleOnly ? " dshdr-field-toggle" : (!isSchedule(key) ? " dshdr-field-nosw" : "");
					const switchNode = key === "force" ? renderSwitch(key, label, draft.force, onToggleForce, state.saving === true)
						: key === "warn" ? renderSwitch(key, label, draft.warn, onToggleWarn, state.saving === true)
						: key === "badge" ? renderSwitch(key, label, draft.badge, onToggleBadge, state.saving === true)
						: isSchedule(key) ? renderSwitch(key, label, enabledFlag, (next) => onToggleSchedule(key, next), state.saving === true) : null;
					if (toggleOnly) {
						return React.createElement("div", { className: "dshdr-field" + rowModeClass + extraClass, "data-field": key, key: key },
							React.createElement("span", { className: "dshdr-field-copy" },
								React.createElement("label", { className: "dshdr-field-label" }, label),
								React.createElement("span", { className: "dshdr-field-hint" }, hint),
								forceWarn,
								state.error ? React.createElement("p", { className: "dshdr-field-hint dshdr-field-error", "data-tone": "error", role: "alert" }, state.error) : null),
							React.createElement("span", { className: "dshdr-field-switch" }, switchNode));
					}
					return React.createElement("div", { className: "dshdr-field" + rowModeClass + extraClass, "data-field": key, key: key },
						React.createElement("span", { className: "dshdr-field-copy" },
							React.createElement("label", { className: "dshdr-field-label", htmlFor: isEditing ? id : undefined }, label),
							React.createElement("span", { className: "dshdr-field-hint" }, hint)),
						React.createElement("span", { className: "dshdr-field-control" }, control),
						React.createElement("span", { className: "dshdr-field-actions" }, actions),
						isSchedule(key) ? React.createElement("span", { className: "dshdr-field-switch" }, switchNode) : null,
						nextLine,
						deferredLine,
						state.error ? React.createElement("p", { className: "dshdr-field-hint dshdr-field-error", "data-tone": "error", role: "alert" }, state.error) : null);
				}
				const planLabelOf = (key, saved, item) => {
					if (key === "hours") return t("schedRestartHours");
					if (key === "restartAt") return t("schedRestartAt");
					if (key === "shutdownAt") return t("schedShutdownAt");
					if (typeof key === "string" && key.startsWith("plan:")) {
						const id = key.slice(5);
						const hit = Array.isArray(saved?.plans) ? saved.plans.find((p) => p?.id === id) : null;
						return planDisplayName(hit ?? item, item?.kind);
					}
					return scheduleKindOf(item?.kind);
				};
				const planRank = (item) => (item?.kind === "shutdown" ? 0 : item?.key === "restartAt" ? 1 : item?.source === "plan" ? 2 : 3);
				function summarizeSchedules(nextRuns, saved) {
					const list = Array.isArray(nextRuns) ? nextRuns : [];
					const postponed = list.find((item) => item?.source === "postponed" && Number.isFinite(Date.parse(item?.at)));
					if (postponed) {
						const when = nextWhenOf(postponed.at) + (Number.isFinite(postponed.inMs) ? " · " + remainTextOf(postponed.inMs) : "");
						return { tone: "info", text: t("schedSummaryPostponed", { kind: scheduleKindOf(postponed.kind), when }) };
					}
					const active = list
						.filter((item) => {
							if (!Number.isFinite(Date.parse(item?.at))) return false;
							if (isSchedule(item?.key)) return saved?.on?.[item.key] === true;
							if (item?.source === "plan" && typeof item?.key === "string" && item.key.startsWith("plan:")) {
								const id = item.key.slice(5);
								return Array.isArray(saved?.plans) && saved.plans.some((p) => p?.id === id && p.enabled === true);
							}
							return false;
						})
						.map((item) => ({ ...item, ms: Date.parse(item.at) }))
						.sort((a, b) => a.ms - b.ms || planRank(a) - planRank(b));
					if (active.length < 2) return null;
					const [first, second] = active;
					const firstLabel = planLabelOf(first.key, saved, first);
					const secondLabel = planLabelOf(second.key, saved, second);
					const firstAt = nextWhenOf(first.at);
					const firstWhen = firstAt + (Number.isFinite(first.inMs) ? " · " + remainTextOf(first.inMs) : "");
					const diffMs = Math.max(0, second.ms - first.ms);
					if (diffMs === 0) {
						return { tone: "warn", text: t("schedSummaryOverlap", { n: String(active.length), first: firstLabel, second: secondLabel, at: firstAt }) };
					}
					if (diffMs < 60_000) {
						return { tone: "warn", text: t("schedSummaryNearTie", { n: String(active.length), first: firstLabel, second: secondLabel, when: firstWhen }) };
					}
					const breaker = saved?.breaker && typeof saved.breaker === "object"
						? saved.breaker : { enabled: true, max: 2, windowMin: 60 };
					const breakerWindowMs = (Number(breaker.windowMin) || 60) * 60_000;
					const warnThresholdMs = first.kind === "restart" && second.kind === "restart" ? Math.max(3_600_000, breakerWindowMs) : 3_600_000;
					if (diffMs <= warnThresholdMs) {
						const gapMins = diffMs / 60_000;
						// 1–2 分钟区间保留一位小数（61–89s 不再笼统显示「1 分钟」）；其余仍按整数分钟。
						const gap = gapMins < 2
							? String(Math.max(1, Math.round(gapMins * 10) / 10))
							: String(Math.round(gapMins));
						const bothRestart = first.kind === "restart" && second.kind === "restart";
						if (bothRestart && diffMs <= breakerWindowMs) {
							const key = breaker.enabled !== false ? "schedSummaryCloseRestart" : "schedSummaryCloseRestartNoBreaker";
							return { tone: "warn", text: t(key, { n: String(active.length), first: firstLabel, second: secondLabel, when: firstWhen, gap, max: String(breaker.max), window: formatBreakerWindow(breaker.windowMin) }) };
						}
						if (!bothRestart && diffMs <= 3_600_000) {
							const key = first.kind === "shutdown" ? "schedSummaryCloseMixed" : "schedSummaryCloseMixedRestartFirst";
							return { tone: "warn", text: t(key, { n: String(active.length), first: firstLabel, second: secondLabel, when: firstWhen, gap }) };
						}
					}
					return { tone: "info", text: t("schedSummaryMulti", { n: String(active.length), first: firstLabel, when: firstWhen }) };
				}
				return { INITIAL_VALUES, isSchedule, isValid, queryOf, flagQueryOf, renderField, summarizeSchedules, formatBreakerWindow };
			})();

			// 定时页拆成「定时计划」与「执行与提醒」两张卡片后，通过共享订阅同步已保存状态与下次执行列表。
			const behaviorSyncListeners = new Set();
			function broadcastBehaviorStatus(sender, status) {
				if (status === null || typeof status !== "object") return;
				if (!Number.isInteger(status.countdownSeconds) || !Number.isInteger(status.warnExpireSeconds)
					|| status.schedule === null || typeof status.schedule !== "object") return;
				const value = readBehaviorStatus(status);
				const nextAll = Array.isArray(status.scheduleNextAll) ? status.scheduleNextAll : [];
				for (const listener of behaviorSyncListeners) {
					if (listener !== sender) {
						try { listener(value, nextAll); } catch { /* 单实例异常不拖累其他卡片 */ }
					}
				}
			}

			function BehaviorForm(props) {
				const section = ["manual", "schedule", "schedulePlans", "scheduleBehavior"].includes(props?.section) ? props.section : "all";
				const [saved, setSaved] = React.useState(BehaviorFormCore.INITIAL_VALUES);
				const [draft, setDraft] = React.useState(BehaviorFormCore.INITIAL_VALUES);
				const [supported, setSupported] = React.useState(false);
				const [busy, setBusy] = React.useState(true);
				const [loadError, setLoadError] = React.useState("");
				const [editing, setEditing] = React.useState(null);
				const [fields, setFields] = React.useState({});
				const [nextRuns, setNextRuns] = React.useState([]);
				const [breakerDraft, setBreakerDraft] = React.useState({ windowMin: "60", max: "2" });
				const editingRef = React.useRef(null);
				const syncRef = React.useRef(null);
				editingRef.current = editing;
				React.useEffect(() => {
					let mounted = true;
					const onSync = (value, nextAll) => {
						if (!mounted) return;
						setSaved(value);
						setDraft((prev) => {
							const cur = editingRef.current;
							return cur === null ? value : { ...value, [cur]: prev[cur] };
						});
						setNextRuns(nextAll);
						setSupported(true);
						setLoadError("");
						setBusy(false);
					};
					syncRef.current = onSync;
					behaviorSyncListeners.add(onSync);
					fetchStatus().then((status) => {
						if (!mounted) return;
						const ok = status.statusAvailable && Number.isInteger(status.countdownSeconds)
							&& Number.isInteger(status.warnExpireSeconds) && status.schedule && typeof status.schedule === "object";
						if (!ok) {
							setLoadError(status.statusAvailable ? t("hostTooOld") : (status.statusError || t("statusUnavailable")));
							setBusy(false);
							return;
						}
						const value = readBehaviorStatus(status);
						setSaved(value); setDraft(value); setSupported(true); setLoadError(""); setBusy(false);
						setNextRuns(Array.isArray(status.scheduleNextAll) ? status.scheduleNextAll : []);
					});
					return () => {
						mounted = false;
						behaviorSyncListeners.delete(onSync);
						if (syncRef.current === onSync) syncRef.current = null;
					};
				}, []);
				const setFieldState = (key, patch) => setFields((prev) => ({ ...prev, [key]: { ...(prev[key] ?? {}), ...patch } }));
				React.useEffect(() => {
					const timers = Object.entries(fields).filter(([, state]) => state.saved === true).map(([key]) =>
						window.setTimeout(() => setFieldState(key, { saved: false }), 2500));
					return () => { for (const timer of timers) window.clearTimeout(timer); };
				}, [fields]);
				const beginEdit = (key) => {
					setDraft((prev) => ({ ...prev, [key]: saved[key] }));
					setFieldState(key, { saved: false, error: "" });
					setEditing(key);
				};
				const discardEdit = (key) => {
					setDraft((prev) => ({ ...prev, [key]: saved[key] }));
					setFieldState(key, { error: "" });
					setEditing(null);
				};
				const saveField = async (key, override) => {
					const state = fields[key] ?? {};
					const target = override === undefined ? draft[key] : override;
					const wasEditing = editing === key;
					if (String(target) === String(saved[key]) || !BehaviorFormCore.isValid(key, target) || state.saving === true) return;
					setFieldState(key, { saving: true, saved: false, error: "" });
					try {
						const body = await savePreference(BehaviorFormCore.queryOf(key, target));
						if (body.ok === false) throw new Error(body.error || t("localSaveFailed"));
						const status = body.reconciled ? body.status : await fetchStatus();
						const value = valueFromStatus(status, key);
						if (value === undefined) throw new Error(body.reconciled ? body.error : t("statusUnavailable"));
						setNextRuns(Array.isArray(status.scheduleNextAll) ? status.scheduleNextAll : []);
						setSaved((prev) => ({ ...prev, [key]: value }));
						setDraft((prev) => ({ ...prev, [key]: value }));
						if (BehaviorFormCore.isSchedule(key)) {
							if (value !== "" && Number(value) !== 0) {
								await savePreference(BehaviorFormCore.flagQueryOf(key, true));
							}
							const after = await fetchStatus();
							setNextRuns(Array.isArray(after.scheduleNextAll) ? after.scheduleNextAll : []);
							const onValue = onFromStatus(after, key);
							if (onValue !== undefined) setSaved((prev) => ({ ...prev, on: { ...prev.on, [key]: onValue } }));
							broadcastBehaviorStatus(syncRef.current, after);
						} else {
							broadcastBehaviorStatus(syncRef.current, status);
						}
						setFieldState(key, { saving: false, saved: !body.reconciled, error: body.reconciled ? body.error : "" });
						if (wasEditing) setEditing(null);
					} catch (cause) {
						if (!wasEditing) setDraft((prev) => ({ ...prev, [key]: saved[key] }));
						setFieldState(key, { saving: false, saved: false, error: String((cause && cause.message) || cause) });
					}
				};
				const saveOnFlag = async (key, value) => {
					const state = fields[key] ?? {};
					if (state.saving === true) return;
					setFieldState(key, { saving: true, saved: false, error: "" });
					try {
						const body = await savePreference(BehaviorFormCore.flagQueryOf(key, value));
						if (body.ok === false) throw new Error(body.error || t("localSaveFailed"));
						const status = body.reconciled ? body.status : await fetchStatus();
						setNextRuns(Array.isArray(status.scheduleNextAll) ? status.scheduleNextAll : []);
						const next = onFromStatus(status, key);
						if (next !== undefined) setSaved((prev) => ({ ...prev, on: { ...prev.on, [key]: next } }));
						broadcastBehaviorStatus(syncRef.current, status);
						setFieldState(key, { saving: false, saved: false, error: body.reconciled ? body.error : "" });
					} catch (cause) {
						setFieldState(key, { saving: false, saved: false, error: String((cause && cause.message) || cause) });
					}
				};
				const resetIntervalDefer = async () => {
					const state = fields.hours ?? {};
					if (state.saving === true) return;
					setFieldState("hours", { saving: true, saved: false, error: "" });
					try {
						const body = await savePreference("schedResetInterval=1");
						if (body.ok === false) throw new Error(body.error || t("localSaveFailed"));
						const status = await fetchStatus();
						const nextVal = readBehaviorStatus(status);
						setSaved(nextVal);
						setDraft((prev) => ({ ...prev, intervalDeferred: nextVal.intervalDeferred }));
						setNextRuns(Array.isArray(status.scheduleNextAll) ? status.scheduleNextAll : []);
						broadcastBehaviorStatus(syncRef.current, status);
						setFieldState("hours", { saving: false, saved: true, error: "" });
					} catch (cause) {
						setFieldState("hours", { saving: false, saved: false, error: String((cause && cause.message) || cause) });
					}
				};
				const toggleBool = (key) => (next) => {
					const value = next === true;
					setDraft((prev) => ({ ...prev, [key]: value }));
					void saveField(key, value);
				};
				const toggleSchedule = (key, next) => {
					setEditing(null);
					if (next !== true) { void saveOnFlag(key, false); return; }
					const hasValue = key === "hours" ? Number(saved.hours) >= 1 : saved[key] !== "";
					if (hasValue) void saveOnFlag(key, true);
					else beginEdit(key);
				};
				if (busy) return React.createElement("p", { className: "dshdr-set-hint", role: "status" }, t("loading"));
				if (!supported) return React.createElement("p", { className: "dshdr-set-hint", "data-tone": "error", role: "alert" }, loadError);
				const fieldProps = {
					saved, draft, editing, fields, nextRuns,
					onDraftChange: (key, value) => setDraft((prev) => ({ ...prev, [key]: value })),
					onBeginEdit: beginEdit,
					onDiscardEdit: discardEdit,
					onSaveField: saveField,
					onToggleForce: toggleBool("force"),
					onToggleWarn: toggleBool("warn"),
					onToggleBadge: toggleBool("badge"),
					onToggleSchedule: toggleSchedule,
					onResetInterval: resetIntervalDefer,
				};
				const field = (key, id, label, hint, extraClass = "") => BehaviorFormCore.renderField({ ...fieldProps, key, id, label, hint, extraClass });
				const manualRows = [
					field("countdown", "dshdr-countdown", t("countdownSetting"), t("countdownHint")),
					field("warnExpire", "dshdr-warn-expire", t("warnExpireSetting"), t("warnExpireHint")),
				];
				const schedulePlanRows = [
					field("hours", "dshdr-sched-hours", t("schedRestartHours"), t("schedHoursHint")),
					// 2026-12-28（issue #11 收尾）：旧的「每日定时重启 / 每日定时关闭」会并入日历计划列表。
					// 宿主说「已合并」（legacyMigrated）后只保留「间隔重启」一行；未合并时旧行照常可用。
					...(saved.legacyMigrated !== true
						? [field("restartAt", "dshdr-sched-restart", t("schedRestartAt"), t("schedRestartHint"))] : []),
					...(saved.legacyMigrated !== true
						? [field("shutdownAt", "dshdr-sched-shutdown", t("schedShutdownAt"), t("schedShutdownHint"))] : []),
				];
				const breakerState = fields.breaker ?? {};
				const breakerCfg = saved.breaker ?? { enabled: true, max: 2, windowMin: 60 };
				const isBreakerEditing = editing === "breaker";
				const breakerWinNum = Number(breakerDraft.windowMin);
				const breakerMaxNum = Number(breakerDraft.max);
				const breakerValid = /^\d+$/.test(String(breakerDraft.windowMin)) && breakerWinNum >= 15 && breakerWinNum <= 240
					&& /^\d+$/.test(String(breakerDraft.max)) && breakerMaxNum >= 1 && breakerMaxNum <= 10;
				const breakerDirty = String(breakerDraft.windowMin) !== String(breakerCfg.windowMin) || String(breakerDraft.max) !== String(breakerCfg.max);
				const saveBreakerValues = async () => {
					if (!breakerValid || !breakerDirty || breakerState.saving === true) return;
					setFieldState("breaker", { saving: true, saved: false, error: "" });
					try {
						const body = await savePreference("schedBreakerWindowMin=" + encodeURIComponent(String(breakerWinNum)) + "&schedBreakerMax=" + encodeURIComponent(String(breakerMaxNum)));
						if (body.ok === false) throw new Error(body.error || t("localSaveFailed"));
						const status = body.reconciled ? body.status : await fetchStatus();
						if (status?.schedule) {
							const nextVal = readBehaviorStatus(status);
							setSaved(nextVal);
							setDraft(nextVal);
							setNextRuns(Array.isArray(status.scheduleNextAll) ? status.scheduleNextAll : []);
							broadcastBehaviorStatus(syncRef.current, status);
						}
						setFieldState("breaker", { saving: false, saved: !body.reconciled, error: body.reconciled ? body.error : "" });
						setEditing(null);
					} catch (cause) {
						setFieldState("breaker", { saving: false, saved: false, error: String((cause && cause.message) || cause) });
					}
				};
				const toggleBreaker = async (nextOn) => {
					if (breakerState.saving === true) return;
					setFieldState("breaker", { saving: true, saved: false, error: "" });
					try {
						const body = await savePreference("schedBreakerOn=" + (nextOn ? "1" : "0"));
						if (body.ok === false) throw new Error(body.error || t("localSaveFailed"));
						const status = body.reconciled ? body.status : await fetchStatus();
						if (status?.schedule) {
							const nextVal = readBehaviorStatus(status);
							setSaved(nextVal);
							setDraft(nextVal);
							setNextRuns(Array.isArray(status.scheduleNextAll) ? status.scheduleNextAll : []);
							broadcastBehaviorStatus(syncRef.current, status);
						}
						setFieldState("breaker", { saving: false, saved: false, error: body.reconciled ? body.error : "" });
					} catch (cause) {
						setFieldState("breaker", { saving: false, saved: false, error: String((cause && cause.message) || cause) });
					}
				};
				const breakerSwitch = OfficialSwitch
					? React.createElement(OfficialSwitch, { id: "dshdr-switch-breaker", checked: breakerCfg.enabled !== false, disabled: breakerState.saving === true, label: t("schedBreakerTitle"), onChange: (n) => { void toggleBreaker(n); } })
					: React.createElement("input", { id: "dshdr-switch-breaker", type: "checkbox", role: "switch", checked: breakerCfg.enabled !== false, disabled: breakerState.saving === true, "aria-label": t("schedBreakerTitle"), onChange: (e) => { void toggleBreaker(e.target.checked); } });
				const breakerRow = React.createElement("div", { key: "breaker", className: "dshdr-field", "data-field": "breaker" },
					React.createElement("span", { className: "dshdr-field-copy" },
						React.createElement("label", { className: "dshdr-field-label" }, t("schedBreakerTitle")),
						React.createElement("span", { className: "dshdr-field-hint" }, t("schedBreakerHint")),
						breakerCfg.enabled === false ? React.createElement("span", { className: "dshdr-field-warn", role: "status" }, t("schedBreakerOffWarn")) : null),
					React.createElement("span", { className: "dshdr-field-control" },
						isBreakerEditing ? null : React.createElement("span", { className: "dshdr-field-value dshdr-field-chip", "data-paused": breakerCfg.enabled === false ? "1" : undefined },
							t("schedBreakerValue", { window: BehaviorFormCore.formatBreakerWindow(breakerCfg.windowMin), max: String(breakerCfg.max) }))),
					React.createElement("span", { className: "dshdr-field-actions" },
						breakerState.saved === true
							? React.createElement("span", { className: "dshdr-field-saved", role: "status" }, t("schedSaved"))
							: isBreakerEditing
								? null
								: React.createElement("button", { type: "button", className: "dshdr-field-edit", onClick: () => { setBreakerDraft({ windowMin: String(breakerCfg.windowMin), max: String(breakerCfg.max) }); setFieldState("breaker", { saved: false, error: "" }); setEditing("breaker"); }, "aria-label": t("editField", { label: t("schedBreakerTitle") }) }, t("editAction"))),
					React.createElement("span", { className: "dshdr-field-switch" }, breakerSwitch),
					isBreakerEditing
						? React.createElement("div", { className: "dshdr-breaker-editor" },
							React.createElement("div", { className: "dshdr-breaker-fields" },
								React.createElement("span", { className: "dshdr-breaker-unit" }, t("schedBreakerWindowLabel")),
								React.createElement("input", {
									id: "dshdr-breaker-win", type: "number", min: 15, max: 240, step: 1,
									className: "dshdr-breaker-num", value: String(breakerDraft.windowMin),
									"aria-label": t("schedBreakerWindowUnit"),
									onChange: (e) => setBreakerDraft((p) => ({ ...p, windowMin: e.target.value })),
									onKeyDown: (e) => {
										if (e.key === "Enter") { e.preventDefault(); void saveBreakerValues(); }
										else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setEditing(null); }
									},
								}),
								React.createElement("span", { className: "dshdr-breaker-unit" }, t("schedBreakerWindowUnit")),
								React.createElement("span", { className: "dshdr-breaker-sep", "aria-hidden": "true" }, "·"),
								React.createElement("span", { className: "dshdr-breaker-unit" }, t("schedBreakerMaxLabel")),
								React.createElement("input", {
									id: "dshdr-breaker-max", type: "number", min: 1, max: 10, step: 1,
									className: "dshdr-breaker-num", value: String(breakerDraft.max),
									"aria-label": t("schedBreakerMaxUnit"),
									onChange: (e) => setBreakerDraft((p) => ({ ...p, max: e.target.value })),
									onKeyDown: (e) => {
										if (e.key === "Enter") { e.preventDefault(); void saveBreakerValues(); }
										else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setEditing(null); }
									},
								}),
								React.createElement("span", { className: "dshdr-breaker-unit" }, t("schedBreakerMaxUnit"))),
							React.createElement("div", { className: "dshdr-breaker-actions" },
								React.createElement("button", { type: "button", className: "dshdr-plan-btn", disabled: breakerState.saving === true, onClick: () => setEditing(null) }, t("schedCancelShort")),
								React.createElement("button", { type: "button", className: "dshdr-plan-btn", "data-primary": "1", disabled: !breakerDirty || !breakerValid || breakerState.saving === true, onClick: () => { void saveBreakerValues(); } }, t("schedSaveShort"))))
						: null,
					breakerState.error ? React.createElement("p", { className: "dshdr-field-hint dshdr-field-error", "data-tone": "error", role: "alert" }, breakerState.error) : null);
				const scheduleBehaviorRows = [
					field("force", "dshdr-sched-force", t("schedForceTitle"), t("schedForceHint")),
					breakerRow,
					field("warn", "dshdr-sched-warn", t("schedWarnTitle"), t("schedWarnHint")),
					field("badge", "dshdr-sched-badge", t("schedBadgeTitle"), t("schedBadgeHint")),
				];
				const scheduleRows = [...schedulePlanRows, ...scheduleBehaviorRows];
				const rows = section === "manual" ? manualRows
					: section === "schedulePlans" ? schedulePlanRows
					: section === "scheduleBehavior" ? scheduleBehaviorRows
					: section === "schedule" ? scheduleRows
					: [...manualRows, ...scheduleRows];
				const scheduleSummary = ["schedulePlans", "schedule", "all"].includes(section)
					? BehaviorFormCore.summarizeSchedules(nextRuns, saved)
					: null;
				const summaryNode = scheduleSummary !== null
					? React.createElement("div", { className: "dshdr-sched-summary", "data-tone": scheduleSummary.tone, role: "status" }, scheduleSummary.text)
					: null;
				return React.createElement("div", { className: "dshdr-form" }, summaryNode, ...rows);
			}

			/** 只从 /status 提取一个值字段；读不到给 undefined。 */
			function valueFromStatus(status, key) {
				if (status === null || typeof status !== "object") return undefined;
				if (key === "countdown") return Number.isInteger(status.countdownSeconds) ? status.countdownSeconds : undefined;
				if (key === "warnExpire") return Number.isInteger(status.warnExpireSeconds) ? status.warnExpireSeconds : undefined;
				const schedule = status.schedule;
				if (schedule === null || typeof schedule !== "object") return undefined;
				if (key === "hours") return Number.isFinite(Number(schedule.restartHours)) ? Number(schedule.restartHours) : undefined;
				if (key === "restartAt") return typeof schedule.restartAt === "string" ? schedule.restartAt : undefined;
				if (key === "shutdownAt") return typeof schedule.shutdownAt === "string" ? schedule.shutdownAt : undefined;
				if (key === "force") return typeof schedule.force === "boolean" ? schedule.force : undefined;
				if (key === "warn") return typeof schedule.warn === "boolean" ? schedule.warn : undefined;
				if (key === "badge") return typeof schedule.badge === "boolean" ? schedule.badge : undefined;
				return undefined;
			}

			/** 只从 /status 提取某个定时项的启用标志。 */
			function onFromStatus(status, key) {
				const on = status?.schedule?.on;
				return typeof on?.[key] === "boolean" ? on[key] : undefined;
			}

			/** 把 /status 读成表单的已保存值；缺字段表示宿主太旧。 */
			function readBehaviorStatus(status) {
				return {
					countdown: status.countdownSeconds,
					warnExpire: status.warnExpireSeconds,
					hours: Number(status.schedule.restartHours) || 0,
					restartAt: String(status.schedule.restartAt ?? ""),
					shutdownAt: String(status.schedule.shutdownAt ?? ""),
					force: status.schedule.force === true,
					warn: status.schedule.warn !== false,
					badge: status.schedule.badge !== false,
					breaker: {
						enabled: status.schedule.breaker?.enabled !== false,
						max: Number.isInteger(Number(status.schedule.breaker?.max)) && Number(status.schedule.breaker.max) >= 1 && Number(status.schedule.breaker.max) <= 10 ? Number(status.schedule.breaker.max) : 2,
						windowMin: Number.isInteger(Number(status.schedule.breaker?.windowMin)) && Number(status.schedule.breaker.windowMin) >= 15 && Number(status.schedule.breaker.windowMin) <= 240 ? Number(status.schedule.breaker.windowMin) : 60,
					},
					on: {
						hours: typeof status.schedule.on?.hours === "boolean" ? status.schedule.on.hours === true : Number(status.schedule.restartHours) > 0,
						restartAt: typeof status.schedule.on?.restartAt === "boolean" ? status.schedule.on.restartAt === true : String(status.schedule.restartAt ?? "") !== "",
						shutdownAt: typeof status.schedule.on?.shutdownAt === "boolean" ? status.schedule.on.shutdownAt === true : String(status.schedule.shutdownAt ?? "") !== "",
					},
					plans: Array.isArray(status.schedule.plans) ? status.schedule.plans : [],
					legacyMigrated: status.schedule.legacyMigrated === true,
					intervalDeferred: typeof status.scheduleIntervalDeferred === "string" ? status.scheduleIntervalDeferred : null,
				};
			}

			// 日历定时计划 UI（issue #11）：时间/日期/重复选择器、编辑弹窗、预览与冲突预警、计划列表卡片。
			// 2026-12-28 从 16-views-behavior.js 拆出；仍处于同一个工厂闭包内。
			/** 0-23 / 00-59 的候选项（时、分各一组，够用且不必引第三方）。 */
			const TIME_HOURS = Array.from({length: 24}, (_, i) => String(i).padStart(2, "0"));
			const TIME_MINUTES = Array.from({length: 60}, (_, i) => String(i).padStart(2, "0"));

			/** "HH:MM" → ["HH","MM"]；空或格式不对就两个空串（= 未设置）。 */
			function timePartsOf(value) {
				if (typeof value !== "string" || !/^\d{1,2}:\d{2}$/.test(value)) return ["", ""];
				const parts = value.split(":");
				return [parts[0].padStart(2, "0"), parts[1]];
			}

			/**
			 * 「每天 HH:MM」的输入（2026-11-27 第三轮真机反馈）。
			 *
			 * 原来用 `input[type=time]`：点右边那个小时钟会弹出 Chromium 自己的滚轮，
			 * 黑底、两列数字、直接溢出到模态外面 —— 和 DSH 完全不搭。
			 * 改成两个**原生 select**（时 / 分），沿用设置页的数字框外观，
			 * 下拉是系统列表，既不溢出也不需要手打冒号。空值 = 关闭。
			 * @param {object} props - {value, label, disabled, onChange}。
			 * @returns {object} React 元素。
			 */
			/**
			 * 时间选择（2026-11-30 第三轮）：一个触发器 + 一块自绘的深色面板。
			 *
			 * 为什么不继续用原生 `<select>`：它的弹出列表由系统绘制，CSS 管不到 —— 白底、
			 * 25 项、高度顶出设置弹窗、还盖住下面的内容（真机截图 2026-11-30 09:22）。
			 * 面板用 position:fixed 挂到触发器下方，避免被可滚动的设置弹窗裁切；点外面、
			 * 按 Esc、页面滚动都收起。两列各自滚动，最高 180px，不会顶出弹窗。
			 * @returns {object} React 元素。
			 */
			function TimeField({id, value, label, disabled, onChange, allowClear = true}) {
				const [open, setOpen] = React.useState(false);
				const [pos, setPos] = React.useState(null);
				const triggerRef = React.useRef(null);
				const panelRef = React.useRef(null);
				// 关闭面板后把焦点还给触发器：点预设/确定/清空或按 Esc 收起时，按钮随面板移除，焦点不应掉到 body。
				const closeAndFocusTrigger = () => {
					setOpen(false);
					const trigger = triggerRef.current;
					if (trigger !== null && typeof trigger.focus === "function") {
						try { trigger.focus({ preventScroll: true }); } catch { try { trigger.focus(); } catch { /* 无焦点能力时忽略 */ } }
					}
				};
				// 2026-12-01：键盘操作时「当前在哪一列」（0 小时 / 1 分钟）。鼠标点击不改变它。
				const [col, setCol] = React.useState(0);
				const parts = timePartsOf(value);
				const hh = parts[0];
				const mm = parts[1];
				const empty = hh === "" || mm === "";
				const [text, setText] = React.useState(empty ? "" : hh + ":" + mm);
				const [textErr, setTextErr] = React.useState(false);
				React.useEffect(() => {
					setText(empty ? "" : hh + ":" + mm);
					setTextErr(false);
				}, [open, hh, mm, empty]);
				React.useEffect(() => {
					// 测试沙箱里 document 存在但没有 addEventListener，所以按「函数在不在」判，而不是只看 undefined。
					if (!open || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
					const onDown = (event) => {
						const target = event.target;
						if (triggerRef.current && triggerRef.current.contains(target)) return;
						if (panelRef.current && panelRef.current.contains(target)) return;
						setOpen(false);
					};
					/**
					 * 键盘操作（照 antd / Element 的通用做法）：Esc 关、←→ 换列、
					 * ↑↓ 在当前列上下改值、Enter 收起。焦点在文本框内时放行方向键以移动光标。
					 * @param {object} event - 键盘事件。
					 */
					const onKey = (event) => {
						const target = event?.target;
						const inTextInput = target !== null && target !== undefined && String(target.tagName ?? "").toUpperCase() === "INPUT";
						if (event.key === "Escape") {
							if (typeof event.preventDefault === "function") event.preventDefault();
							if (typeof event.stopPropagation === "function") event.stopPropagation();
							event.stopImmediatePropagation?.();
							closeAndFocusTrigger();
							return;
						}
						if (inTextInput) return;
						if (event.key === "Enter") {
							const inPanelButton = panelRef.current !== null && target !== null && typeof target?.nodeType === "number"
								&& panelRef.current.contains(target)
								&& (target.tagName === "BUTTON" || (typeof target.closest === "function" && target.closest("button") !== null));
							if (inPanelButton) return;
							if (typeof event.preventDefault === "function") event.preventDefault();
							if (typeof event.stopPropagation === "function") event.stopPropagation();
							closeAndFocusTrigger();
							return;
						}
						if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
							if (typeof event.preventDefault === "function") event.preventDefault();
							setCol(event.key === "ArrowLeft" ? 0 : 1);
							return;
						}
						if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
						if (typeof event.preventDefault === "function") event.preventDefault();
						const delta = event.key === "ArrowUp" ? -1 : 1;
						if (col === 0) {
							const items = TIME_HOURS;
							const at = items.indexOf(hh);
							const next = Math.max(0, Math.min(items.length - 1, (at < 0 ? 0 : at) + delta));
							const item = items[next];
							onChange(item === "" ? "" : item + ":" + (mm === "" ? "00" : mm));
						} else {
							const at = Math.max(0, TIME_MINUTES.indexOf(mm === "" ? "00" : mm));
							const next = Math.max(0, Math.min(59, at + delta));
							onChange((hh === "" ? "00" : hh) + ":" + TIME_MINUTES[next]);
						}
					};
					// 2026-11-30 真机：已设时间时点选择器「闪一下就收回」。原因就是这一行 ——
					// 面板打开后会把两列滚到选中项（list.scrollTop = …），那次滚动本身触发
					// scroll 事件，被这个捕获监听抓到，于是立刻 setOpen(false)。
					// 只对外部滚动（设置弹窗）收起；面板内部的滚动一律放过。
					const onScroll = (event) => {
						const target = event?.target;
						if (panelRef.current !== null && target !== null && typeof target?.nodeType === "number"
							&& panelRef.current.contains(target)) return;
						setOpen(false);
					};
					const keyHost = typeof window !== "undefined" && typeof window.addEventListener === "function" ? window : document;
					document.addEventListener("mousedown", onDown, true);
					keyHost.addEventListener("keydown", onKey, true);
					if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
						window.addEventListener("scroll", onScroll, true);
						window.addEventListener("resize", onScroll);
					}
					return () => {
						document.removeEventListener("mousedown", onDown, true);
						keyHost.removeEventListener("keydown", onKey, true);
						if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
							window.removeEventListener("scroll", onScroll, true);
							window.removeEventListener("resize", onScroll);
						}
					};
				}, [open]);
				// 2026-11-30 真机：点开 11:00 时小时列停在「—/00/01…」，11 在视口外、整列没有高亮，
				// 用户看不到自己选的是几点（分钟列恰好 00 在顶部所以没事）。这里在面板展开后把
				// 两列各自滚到选中项居中 —— 用手算 scrollTop，不用 scrollIntoView（它会把外层面板一起滚）。
				React.useEffect(() => {
					if (!open || panelRef.current === null || typeof panelRef.current.querySelectorAll !== "function") return;
					// 2026-12-01 真机：已设 08:00 时点开，小时列仍停在「关闭/00/01…」，要手动滑。
					// 原因：原来直接读选中项的 offsetTop，而列表没设 position，那个值是相对
					// 面板（position:fixed）算的，值不可靠。改成「第几项 × 实测行距」的算术，
					// 完全不用布局查询，插值也不会错。
					const apply = () => {
						const lists = panelRef.current === null ? [] : panelRef.current.querySelectorAll(".dshdr-time-col-list");
						for (const list of Array.isArray(lists) ? lists : Array.from(lists)) {
							const selected = typeof list.querySelector === "function" ? list.querySelector('[data-selected=\"1\"]') : null;
							if (selected === null) { list.scrollTop = 0; continue; }
							const index = Number(selected.getAttribute("data-index"));
							if (!Number.isFinite(index)) continue;
							const kids = list.children;
							const step = kids !== undefined && kids.length > 1 ? kids[1].offsetTop - kids[0].offsetTop : 30;
							const rowStep = Number.isFinite(step) && step > 0 ? step : 30;
							// 上下各留 76px（= (180-行高)/2），所以「序号 × 行距」就是把该项放到正中。
							// 两列同一公式 → 选中项在同一条水平线上（此前分钟 00 贴顶、小时 12 居中）。
							list.scrollTop = Math.max(0, index * rowStep);
						}
					};
					// 等一帧再量：面板刚插入时尺寸可能还没算出来。
					if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(apply);
					else apply();
					// 2026-12-01：键盘改值后也要把新的选中项滚到中线，否则高亮会跑出视野。
				}, [open, hh, mm]);
				const useIsoLayoutEffect = typeof React.useLayoutEffect === "function" ? React.useLayoutEffect : React.useEffect;
				useIsoLayoutEffect(() => {
					if (!open || panelRef.current === null || triggerRef.current === null) return;
					if (typeof triggerRef.current.getBoundingClientRect !== "function") return;
					const measuredH = Number(panelRef.current.offsetHeight);
					const panelH = Number.isFinite(measuredH) && measuredH > 0 ? measuredH : 340;
					const measuredW = Number(panelRef.current.offsetWidth);
					const panelW = Number.isFinite(measuredW) && measuredW > 0 ? measuredW : 180;
					const rect = triggerRef.current.getBoundingClientRect();
					const viewportH = typeof window !== "undefined" && Number.isFinite(window.innerHeight) ? window.innerHeight : 800;
					const viewportW = typeof window !== "undefined" && Number.isFinite(window.innerWidth) ? window.innerWidth : 1280;
					const below = rect.bottom + 6;
					const nextTop = below + panelH <= viewportH - 8
						? below
						: rect.top - panelH - 6 >= 8
							? rect.top - panelH - 6
							: Math.max(8, Math.min(below, viewportH - panelH - 8));
					const nextLeft = Math.max(8, Math.min(rect.left, viewportW - panelW - 8));
					const rounded = { left: Math.round(nextLeft), top: Math.round(nextTop) };
					setPos((prev) => (prev !== null && prev.left === rounded.left && prev.top === rounded.top ? prev : rounded));
				}, [open]);
				const toggle = () => {
					if (disabled) return;
					if (open) { setOpen(false); return; }
					const rect = triggerRef.current && typeof triggerRef.current.getBoundingClientRect === "function"
						? triggerRef.current.getBoundingClientRect()
						: null;
					if (rect !== null) {
						// 面板含 2×2 预设与底部按钮，实测约 326px；首帧先按 340px 预估，挂载后再由 layout effect 实测修正。
						const height = 340;
						const width = 180;
						const viewport = typeof window !== "undefined" && Number.isFinite(window.innerHeight) ? window.innerHeight : 800;
						const viewportW = typeof window !== "undefined" && Number.isFinite(window.innerWidth) ? window.innerWidth : 1280;
						const below = rect.bottom + 6;
						const top = below + height <= viewport - 8
							? below
							: rect.top - height - 6 >= 8
								? rect.top - height - 6
								: Math.max(8, Math.min(below, viewport - height - 8));
						const left = Math.max(8, Math.min(rect.left, viewportW - width - 8));
						setPos({ left: Math.round(left), top: Math.round(top) });
					} else setPos(null);
					setOpen(true);
				};
				const pickHour = (next) => {
					// 选了小时就把分钟补齐（空值视为 00），面板留着让人接着选分钟。
					onChange(next + ":" + (mm === "" ? "00" : mm));
				};
				const pickMinute = (next) => {
					// 留着弹窗，避免先选分钟时误关；由底部「确定」或点外部收起。
					onChange((hh === "" ? "00" : hh) + ":" + next);
				};
				const presets = ["00:00", "02:00", "04:00", "08:00"];
				const column = (which, title, items, current, pick) => React.createElement("div", {className: "dshdr-time-col", key: which},
					React.createElement("span", {className: "dshdr-time-col-title"}, title),
					React.createElement("div", {className: "dshdr-time-col-list", role: "listbox", "aria-label": label + "·" + title, "data-has-selection": current === "" ? "0" : "1"},
						items.map((item, index) => React.createElement("button", {
							type: "button",
							key: item === "" ? "none" : item,
							className: "dshdr-time-opt",
							role: "option",
							"aria-selected": item === current ? "true" : "false",
							"data-selected": item === current ? "1" : "0",
							"data-index": index,
							onClick: () => pick(item),
						}, item === "" ? t("schedOffOption") : item))));
				return React.createElement(React.Fragment, null,
					React.createElement("button", {
						id,
						type: "button",
						ref: triggerRef,
						className: "dshdr-time-trigger",
						disabled,
						"aria-label": label,
						"aria-haspopup": "dialog",
						"aria-expanded": open ? "true" : "false",
						onClick: toggle,
					},
						React.createElement("span", {className: "dshdr-time-value"}, empty ? t("schedOffOption") : hh + ":" + mm),
						React.createElement("span", {className: "dshdr-time-caret", "aria-hidden": "true"}, "▾")),
					open ? React.createElement("div", {
						ref: panelRef,
						className: "dshdr-time-panel",
						role: "dialog",
						"aria-label": label,
						style: pos === null ? undefined : { left: pos.left + "px", top: pos.top + "px" },
					},
						React.createElement("div", { className: "dshdr-time-input-row" },
							React.createElement("input", {
								type: "text",
								className: "dshdr-time-input",
								maxLength: 5,
								inputMode: "numeric",
								placeholder: t("schedPlanTimePlaceholder"),
								value: text,
								"aria-label": label + " (" + t("schedPlanTimePlaceholder") + ")",
								"aria-invalid": textErr ? "true" : undefined,
								onChange: (e) => {
									const raw = String(e.target.value ?? "").replace(/[^\d:]/g, "").slice(0, 5);
									setText(raw);
									if (/^([01]\d|2[0-3]):[0-5]\d$/.test(raw)) {
										setTextErr(false);
										onChange(raw);
									} else {
										setTextErr(raw.length === 5);
									}
								},
								onKeyDown: (e) => {
									if (e.key !== "Enter") return;
									e.preventDefault();
									e.stopPropagation();
									const trimmed = String(text ?? "").trim();
									if (/^([01]\d|2[0-3]):[0-5]\d$/.test(trimmed)) {
										onChange(trimmed);
										closeAndFocusTrigger();
									} else if (trimmed === "" && allowClear) {
										onChange("");
										closeAndFocusTrigger();
									} else {
										setTextErr(true);
									}
								},
							})),
						React.createElement("div", { className: "dshdr-time-presets", role: "group", "aria-label": t("schedQuickPick") },
							presets.map((preset) => React.createElement("button", {
								type: "button",
								key: preset,
								className: "dshdr-time-preset",
								"data-selected": value === preset ? "1" : "0",
								onClick: () => { onChange(preset); closeAndFocusTrigger(); },
							}, preset))),
						React.createElement("div", { className: "dshdr-time-columns" },
							column("h", t("schedHourUnit"), TIME_HOURS, hh, pickHour),
							column("m", t("schedMinuteUnit"), TIME_MINUTES, mm, pickMinute)),
						React.createElement("div", { className: "dshdr-time-footer" },
							allowClear ? React.createElement("button", { type: "button", className: "dshdr-time-clear", onClick: () => { onChange(""); closeAndFocusTrigger(); } }, t("schedClearTime")) : null,
							React.createElement("button", { type: "button", className: "dshdr-time-done", onClick: closeAndFocusTrigger }, t("schedTimeDone")))) : null);
			}

			/** 本地 YYYY-MM-DD 日期串。 */
			function calendarDateOf(ms) {
				const d = new Date(ms);
				return String(d.getFullYear()) + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
			}

			/** 某月天数（month 为 1–12，自动处理闰年）。 */
			function calendarDaysInMonth(year, month) {
				return new Date(Date.UTC(year, month, 0)).getUTCDate();
			}

			/** 生成日历弹窗的 42 格（6 周 × 7 天）网格数据。 */
			function calendarCellsOf(year, month) {
				const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
				const total = calendarDaysInMonth(year, month);
				const prevMonth = month === 1 ? 12 : month - 1;
				const prevYear = month === 1 ? year - 1 : year;
				const prevTotal = calendarDaysInMonth(prevYear, prevMonth);
				const nextMonth = month === 12 ? 1 : month + 1;
				const nextYear = month === 12 ? year + 1 : year;
				const pad = (n) => String(n).padStart(2, "0");
				const cells = [];
				for (let i = firstDow - 1; i >= 0; i--) {
					const day = prevTotal - i;
					cells.push({ date: prevYear + "-" + pad(prevMonth) + "-" + pad(day), day, outside: true });
				}
				for (let day = 1; day <= total; day++) {
					cells.push({ date: year + "-" + pad(month) + "-" + pad(day), day, outside: false });
				}
				let nextDay = 1;
				while (cells.length < 42) {
					cells.push({ date: nextYear + "-" + pad(nextMonth) + "-" + pad(nextDay), day: nextDay, outside: true });
					nextDay += 1;
				}
				return cells;
			}

			/** 校验公历本地日期字符串（单参数 Date.UTC，免疫夏令时与单参数时钟桩）。 */
			function isValidCalendarDateStr(dateStr) {
				if (typeof dateStr !== "string") return false;
				const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
				if (m === null) return false;
				const y = Number(m[1]);
				const mo = Number(m[2]);
				const d = Number(m[3]);
				if (y < 1970 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return false;
				const dt = new Date(Date.UTC(y, mo - 1, d));
				return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
			}

			/** 自绘深色日期选择器（支持直接键入 YYYY-MM-DD 与跨年/跨月跳转）。 */
			function DateField({ id, value, label, disabled, onChange }) {
				const todayStr = calendarDateOf(Date.now());
				const parts = isValidCalendarDateStr(value) ? String(value).split("-").map(Number) : todayStr.split("-").map(Number);
				const [open, setOpen] = React.useState(false);
				const [pos, setPos] = React.useState(null);
				const [view, setView] = React.useState({ year: parts[0], month: parts[1] });
				const [text, setText] = React.useState(value || todayStr);
				const [textErr, setTextErr] = React.useState(false);
				const triggerRef = React.useRef(null);
				const panelRef = React.useRef(null);
				React.useEffect(() => {
					setText(value || todayStr);
					setTextErr(false);
				}, [open, value, todayStr]);
				const closeAndFocusTrigger = () => {
					setOpen(false);
					const trigger = triggerRef.current;
					if (trigger !== null && typeof trigger.focus === "function") {
						try { trigger.focus({ preventScroll: true }); } catch { try { trigger.focus(); } catch { /* 忽略 */ } }
					}
				};
				React.useEffect(() => {
					if (!open || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
					const onDown = (event) => {
						if (triggerRef.current && triggerRef.current.contains(event.target)) return;
						if (panelRef.current && panelRef.current.contains(event.target)) return;
						setOpen(false);
					};
					const onKey = (event) => {
						if (event.key === "Escape") {
							if (typeof event.preventDefault === "function") event.preventDefault();
							if (typeof event.stopPropagation === "function") event.stopPropagation();
							event.stopImmediatePropagation?.();
							closeAndFocusTrigger();
						}
					};
					const onScroll = (event) => {
						const target = event?.target;
						if (panelRef.current !== null && target !== null && typeof target?.nodeType === "number"
							&& panelRef.current.contains(target)) return;
						setOpen(false);
					};
					const keyHost = typeof window !== "undefined" && typeof window.addEventListener === "function" ? window : document;
					document.addEventListener("mousedown", onDown, true);
					keyHost.addEventListener("keydown", onKey, true);
					if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
						window.addEventListener("scroll", onScroll, true);
						window.addEventListener("resize", onScroll);
					}
					return () => {
						document.removeEventListener("mousedown", onDown, true);
						keyHost.removeEventListener("keydown", onKey, true);
						if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
							window.removeEventListener("scroll", onScroll, true);
							window.removeEventListener("resize", onScroll);
						}
					};
				}, [open]);
				const useIsoLayoutEffect = typeof React.useLayoutEffect === "function" ? React.useLayoutEffect : React.useEffect;
				useIsoLayoutEffect(() => {
					if (!open || panelRef.current === null || triggerRef.current === null) return;
					if (typeof triggerRef.current.getBoundingClientRect !== "function") return;
					const panelH = Number(panelRef.current.offsetHeight) > 0 ? Number(panelRef.current.offsetHeight) : 340;
					const panelW = Number(panelRef.current.offsetWidth) > 0 ? Number(panelRef.current.offsetWidth) : 256;
					const rect = triggerRef.current.getBoundingClientRect();
					const viewportH = typeof window !== "undefined" && Number.isFinite(window.innerHeight) ? window.innerHeight : 800;
					const viewportW = typeof window !== "undefined" && Number.isFinite(window.innerWidth) ? window.innerWidth : 1280;
					const below = rect.bottom + 6;
					const nextTop = below + panelH <= viewportH - 8 ? below
						: rect.top - panelH - 6 >= 8 ? rect.top - panelH - 6
							: Math.max(8, Math.min(below, viewportH - panelH - 8));
					const nextLeft = Math.max(8, Math.min(rect.left, viewportW - panelW - 8));
					const rounded = { left: Math.round(nextLeft), top: Math.round(nextTop) };
					setPos((prev) => (prev !== null && prev.left === rounded.left && prev.top === rounded.top ? prev : rounded));
				}, [open]);
				const toggle = () => {
					if (disabled) return;
					if (open) { setOpen(false); return; }
					setView({ year: parts[0], month: parts[1] });
					const rect = triggerRef.current && typeof triggerRef.current.getBoundingClientRect === "function"
						? triggerRef.current.getBoundingClientRect() : null;
					if (rect !== null) {
						const viewportH = typeof window !== "undefined" && Number.isFinite(window.innerHeight) ? window.innerHeight : 800;
						const viewportW = typeof window !== "undefined" && Number.isFinite(window.innerWidth) ? window.innerWidth : 1280;
						const below = rect.bottom + 6;
						const top = below + 340 <= viewportH - 8 ? below : Math.max(8, rect.top - 346);
						const left = Math.max(8, Math.min(rect.left, viewportW - 264));
						setPos({ left: Math.round(left), top: Math.round(top) });
					} else setPos(null);
					setOpen(true);
				};
				const shiftMonth = (delta) => {
					setView((prev) => {
						const total = prev.year * 12 + (prev.month - 1) + delta;
						const nextYear = Math.max(1970, Math.min(2100, Math.floor(total / 12)));
						const nextMonth = ((total % 12) + 12) % 12 + 1;
						return { year: nextYear, month: nextMonth };
					});
				};
				const shiftYear = (delta) => {
					setView((prev) => ({ year: Math.max(1970, Math.min(2100, prev.year + delta)), month: prev.month }));
				};
				const pickDate = (dateStr) => {
					onChange(dateStr);
					closeAndFocusTrigger();
				};
				const handleDateInput = (raw) => {
					const cleaned = String(raw ?? "").replace(/[^\d-]/g, "").slice(0, 10);
					setText(cleaned);
					if (isValidCalendarDateStr(cleaned)) {
						setTextErr(false);
						const [y, m] = cleaned.split("-").map(Number);
						setView({ year: y, month: m });
						onChange(cleaned);
					} else {
						setTextErr(cleaned.length === 10);
					}
				};
				const dowNames = String(t("schedPlanWeekdayNames")).split(",");
				const tomorrowStr = calendarDateOf(Date.now() + 86_400_000);
				const nextWeekStr = calendarDateOf(Date.now() + 7 * 86_400_000);
				const cells = calendarCellsOf(view.year, view.month);
				return React.createElement(React.Fragment, null,
					React.createElement("button", {
						id,
						type: "button",
						ref: triggerRef,
						className: "dshdr-date-trigger",
						disabled,
						"aria-label": label,
						"aria-haspopup": "dialog",
						"aria-expanded": open ? "true" : "false",
						onClick: toggle,
					},
						React.createElement("span", null, value || todayStr),
						React.createElement("span", { className: "dshdr-time-caret", "aria-hidden": "true" }, "▾")),
					open ? React.createElement("div", {
						ref: panelRef,
						className: "dshdr-date-panel",
						role: "dialog",
						"aria-label": label,
						style: pos === null ? undefined : { left: pos.left + "px", top: pos.top + "px" },
					},
						React.createElement("div", { className: "dshdr-date-input-row" },
							React.createElement("input", {
								type: "text",
								className: "dshdr-date-input",
								maxLength: 10,
								placeholder: t("schedPlanDatePlaceholder"),
								value: text,
								"aria-label": label + " (" + t("schedPlanDatePlaceholder") + ")",
								"aria-invalid": textErr ? "true" : undefined,
								onChange: (e) => handleDateInput(e.target.value),
								onKeyDown: (e) => {
									if (e.key === "Enter") {
										e.preventDefault();
										e.stopPropagation();
										if (isValidCalendarDateStr(text)) { pickDate(text); }
										else setTextErr(true);
									}
								},
							}),
							textErr ? React.createElement("span", { className: "dshdr-date-input-err", role: "alert" }, t("schedPlanDateInvalid")) : null),
						React.createElement("div", { className: "dshdr-date-head" },
							React.createElement("div", { className: "dshdr-date-nav-group" },
								React.createElement("button", { type: "button", className: "dshdr-date-nav", "aria-label": t("schedPlanPrevYear"), onClick: () => shiftYear(-1) }, "«"),
								React.createElement("button", { type: "button", className: "dshdr-date-nav", "aria-label": t("schedPlanPrevMonth"), onClick: () => shiftMonth(-1) }, "‹")),
							React.createElement("span", { className: "dshdr-date-title" }, t("schedPlanYearMonth", { year: String(view.year), month: String(view.month) })),
							React.createElement("div", { className: "dshdr-date-nav-group" },
								React.createElement("button", { type: "button", className: "dshdr-date-nav", "aria-label": t("schedPlanNextMonth"), onClick: () => shiftMonth(1) }, "›"),
								React.createElement("button", { type: "button", className: "dshdr-date-nav", "aria-label": t("schedPlanNextYear"), onClick: () => shiftYear(1) }, "»"))),
						React.createElement("div", { className: "dshdr-date-grid", role: "grid" },
							...dowNames.map((name, i) => React.createElement("span", { key: "dow-" + i, className: "dshdr-date-dow" }, name)),
							...cells.map((cell) => React.createElement("button", {
								type: "button",
								key: cell.date,
								className: "dshdr-date-day",
								"data-outside": cell.outside ? "1" : "0",
								"data-today": cell.date === todayStr ? "1" : "0",
								"data-selected": cell.date === value ? "1" : "0",
								"aria-label": cell.date,
								"aria-pressed": cell.date === value ? "true" : "false",
								onClick: () => pickDate(cell.date),
							}, String(cell.day)))),
						React.createElement("div", { className: "dshdr-date-foot" },
							React.createElement("button", { type: "button", className: "dshdr-date-quick", onClick: () => pickDate(todayStr) }, t("schedPlanDateToday")),
							React.createElement("button", { type: "button", className: "dshdr-date-quick", onClick: () => pickDate(tomorrowStr) }, t("schedPlanDateTomorrow")),
							React.createElement("button", { type: "button", className: "dshdr-date-quick", onClick: () => pickDate(nextWeekStr) }, t("schedPlanDateNextWeek")))) : null);
			}

			/** 自绘深色下拉选择（重复模式），避免原生 select 在深色主题下弹出系统白底列表。 */
			function RepeatSelect({ id, value, options, label, disabled, onChange }) {
				const [open, setOpen] = React.useState(false);
				const [pos, setPos] = React.useState(null);
				const triggerRef = React.useRef(null);
				const panelRef = React.useRef(null);
				const closeAndFocusTrigger = () => {
					setOpen(false);
					const trigger = triggerRef.current;
					if (trigger !== null && typeof trigger.focus === "function") {
						try { trigger.focus({ preventScroll: true }); } catch { try { trigger.focus(); } catch { /* 忽略 */ } }
					}
				};
				React.useEffect(() => {
					if (!open || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
					const onDown = (event) => {
						if (triggerRef.current && triggerRef.current.contains(event.target)) return;
						if (panelRef.current && panelRef.current.contains(event.target)) return;
						setOpen(false);
					};
					const onKey = (event) => {
						if (event.key === "Escape") {
							if (typeof event.preventDefault === "function") event.preventDefault();
							if (typeof event.stopPropagation === "function") event.stopPropagation();
							event.stopImmediatePropagation?.();
							closeAndFocusTrigger();
							return;
						}
						if (event.key === "ArrowDown" || event.key === "ArrowUp") {
							if (typeof event.preventDefault === "function") event.preventDefault();
							const idx = options.findIndex(([val]) => val === value);
							const delta = event.key === "ArrowDown" ? 1 : -1;
							const next = Math.max(0, Math.min(options.length - 1, (idx < 0 ? 0 : idx) + delta));
							onChange(options[next][0]);
						} else if (event.key === "Enter") {
							if (typeof event.preventDefault === "function") event.preventDefault();
							if (typeof event.stopPropagation === "function") event.stopPropagation();
							closeAndFocusTrigger();
						}
					};
					const onScroll = (event) => {
						const target = event?.target;
						if (panelRef.current !== null && target !== null && typeof target?.nodeType === "number"
							&& panelRef.current.contains(target)) return;
						setOpen(false);
					};
					const keyHost = typeof window !== "undefined" && typeof window.addEventListener === "function" ? window : document;
					document.addEventListener("mousedown", onDown, true);
					keyHost.addEventListener("keydown", onKey, true);
					if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
						window.addEventListener("scroll", onScroll, true);
						window.addEventListener("resize", onScroll);
					}
					return () => {
						document.removeEventListener("mousedown", onDown, true);
						keyHost.removeEventListener("keydown", onKey, true);
						if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
							window.removeEventListener("scroll", onScroll, true);
							window.removeEventListener("resize", onScroll);
						}
					};
				}, [open, value, options]);
				const toggle = () => {
					if (disabled) return;
					if (open) { setOpen(false); return; }
					const rect = triggerRef.current && typeof triggerRef.current.getBoundingClientRect === "function"
						? triggerRef.current.getBoundingClientRect() : null;
					if (rect !== null) {
						const viewportH = typeof window !== "undefined" && Number.isFinite(window.innerHeight) ? window.innerHeight : 800;
						const viewportW = typeof window !== "undefined" && Number.isFinite(window.innerWidth) ? window.innerWidth : 1280;
						const estH = options.length * 32 + 16;
						const below = rect.bottom + 6;
						const top = below + estH <= viewportH - 8 ? below : Math.max(8, rect.top - estH - 6);
						const left = Math.max(8, Math.min(rect.left, viewportW - Math.max(144, rect.width) - 8));
						setPos({ left: Math.round(left), top: Math.round(top), minWidth: Math.round(Math.max(132, rect.width)) });
					} else setPos(null);
					setOpen(true);
				};
				const activeOpt = options.find(([val]) => val === value) ?? options[0];
				return React.createElement(React.Fragment, null,
					React.createElement("button", {
						id,
						type: "button",
						ref: triggerRef,
						className: "dshdr-repeat-trigger",
						disabled,
						"aria-label": label,
						"aria-haspopup": "listbox",
						"aria-expanded": open ? "true" : "false",
						onClick: toggle,
					},
						React.createElement("span", null, activeOpt ? t(activeOpt[1]) : value),
						React.createElement("span", { className: "dshdr-time-caret", "aria-hidden": "true" }, "▾")),
					open ? React.createElement("div", {
						ref: panelRef,
						className: "dshdr-repeat-panel",
						role: "listbox",
						"aria-label": label,
						style: pos === null ? undefined : { left: pos.left + "px", top: pos.top + "px", minWidth: pos.minWidth + "px" },
					}, options.map(([val, key]) => React.createElement("button", {
						type: "button",
						key: val,
						className: "dshdr-repeat-opt",
						role: "option",
						"aria-selected": val === value ? "true" : "false",
						"data-selected": val === value ? "1" : "0",
						onClick: () => { onChange(val); closeAndFocusTrigger(); },
					}, t(key)))) : null);
			}

			const PLAN_MAX = 12;
			const PLAN_REPEAT_OPTIONS = [
				["once", "schedPlanRepeatOnce"],
				["daily", "schedPlanRepeatDaily"],
				["weekly", "schedPlanRepeatWeekly"],
				["monthly", "schedPlanRepeatMonthly"],
				["yearly", "schedPlanRepeatYearly"],
				["custom", "schedPlanRepeatCustom"],
			];
			const PLAN_UNIT_OPTIONS = [
				["day", "schedPlanUnitDay"],
				["week", "schedPlanUnitWeek"],
				["month", "schedPlanUnitMonth"],
				["year", "schedPlanUnitYear"],
			];

			function defaultPlanDraft() {
				const soon = new Date(Date.now() + 3600_000);
				const date = calendarDateOf(soon.getTime());
				const time = String(soon.getHours()).padStart(2, "0") + ":00";
				return { id: "", enabled: true, kind: "restart", date, time, repeat: "once", every: 2, unit: "day", weekdays: [soon.getDay()], label: "" };
			}

			const PLAN_DAY_MS = 86_400_000;
			function planUtcDayNum(dateStr) {
				const [y, m, d] = dateStr.split("-").map(Number);
				return Math.floor(Date.UTC(y, m - 1, d) / PLAN_DAY_MS);
			}
			function planDateFromUtcDay(dayNum) {
				const dt = new Date(dayNum * PLAN_DAY_MS);
				return String(dt.getUTCFullYear()).padStart(4, "0")
					+ "-" + String(dt.getUTCMonth() + 1).padStart(2, "0")
					+ "-" + String(dt.getUTCDate()).padStart(2, "0");
			}
			function planLocalMs(dateStr, hhmm) {
				if (!isValidCalendarDateStr(dateStr) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(hhmm ?? ""))) return Number.NaN;
				return new Date(dateStr + "T" + hhmm + ":00").getTime();
			}
			function planDowOf(dateStr) {
				if (!isValidCalendarDateStr(dateStr)) return new Date().getDay();
				const [y, m, d] = dateStr.split("-").map(Number);
				return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
			}

			/**
			 * 纯函数：与宿主 schedule-core.js 同套公历锚定规则，实时预览接下来 count 次触发时刻。
			 */
			function previewPlanOccurrences(plan, nowMs, count = 3) {
				if (!plan || !isValidCalendarDateStr(plan.date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(plan.time ?? ""))) return [];
				const out = [];
				const pushIfFuture = (dateStr) => {
					const at = planLocalMs(dateStr, plan.time);
					if (!Number.isFinite(at) || at + 120_000 < nowMs) return false;
					if (out.length > 0 && out[out.length - 1].at === at) return false;
					out.push({ date: dateStr, time: plan.time, at });
					return out.length >= count;
				};
				if (plan.repeat === "once") {
					pushIfFuture(plan.date);
					return out;
				}
				const today = calendarDateOf(nowMs);
				const todayDay = planUtcDayNum(today);
				const anchorDay = planUtcDayNum(plan.date);
				if (plan.repeat === "daily" || (plan.repeat === "custom" && plan.unit === "day")) {
					const step = plan.repeat === "daily" ? 1 : Number(plan.every);
					if (!Number.isInteger(step) || step < 1 || step > 365) return [];
					let k = todayDay <= anchorDay ? 0 : Math.floor((todayDay - anchorDay) / step);
					for (let i = 0; i < 60 && out.length < count; i++, k++) {
						if (pushIfFuture(planDateFromUtcDay(anchorDay + k * step))) break;
					}
					return out;
				}
				if (plan.repeat === "weekly" || (plan.repeat === "custom" && plan.unit === "week")) {
					const step = plan.repeat === "weekly" ? 1 : Number(plan.every);
					if (!Number.isInteger(step) || step < 1 || step > 365) return [];
					const days = Array.isArray(plan.weekdays) && plan.weekdays.length > 0
						? [...new Set(plan.weekdays)].sort((a, b) => a - b)
						: [];
					if (days.length === 0) return [];
					const anchorWeekStart = anchorDay - planDowOf(plan.date);
					let w = todayDay <= anchorWeekStart ? 0 : Math.floor((todayDay - anchorWeekStart) / (7 * step));
					for (let i = 0; i < 60 && out.length < count; i++, w++) {
						const weekStart = anchorWeekStart + w * 7 * step;
						for (const dow of days) {
							const dNum = weekStart + dow;
							if (dNum < anchorDay || dNum < todayDay) continue;
							if (pushIfFuture(planDateFromUtcDay(dNum))) return out;
						}
					}
					return out;
				}
				const [ay, am, ad] = plan.date.split("-").map(Number);
				const [ty, tm] = today.split("-").map(Number);
				if (plan.repeat === "monthly" || (plan.repeat === "custom" && plan.unit === "month")) {
					const step = plan.repeat === "monthly" ? 1 : Number(plan.every);
					if (!Number.isInteger(step) || step < 1 || step > 365) return [];
					const monthDiff = (ty - ay) * 12 + (tm - am);
					let k = monthDiff <= 0 ? 0 : Math.floor(monthDiff / step);
					for (let i = 0; i < 60 && out.length < count; i++, k++) {
						const total = (am - 1) + k * step;
						const y = ay + Math.floor(total / 12);
						const m = (total % 12) + 1;
						if (y > 2100) break;
						const dateStr = String(y).padStart(4, "0") + "-" + String(m).padStart(2, "0") + "-" + String(Math.min(ad, calendarDaysInMonth(y, m))).padStart(2, "0");
						if (dateStr < today) continue;
						if (pushIfFuture(dateStr)) break;
					}
					return out;
				}
				if (plan.repeat === "yearly" || (plan.repeat === "custom" && plan.unit === "year")) {
					const step = plan.repeat === "yearly" ? 1 : Number(plan.every);
					if (!Number.isInteger(step) || step < 1 || step > 365) return [];
					const yearDiff = ty - ay;
					let k = yearDiff <= 0 ? 0 : Math.floor(yearDiff / step);
					for (let i = 0; i < 60 && out.length < count; i++, k++) {
						const y = ay + k * step;
						if (y > 2100) break;
						const dateStr = String(y).padStart(4, "0") + "-" + String(am).padStart(2, "0") + "-" + String(Math.min(ad, calendarDaysInMonth(y, am))).padStart(2, "0");
						if (dateStr < today) continue;
						if (pushIfFuture(dateStr)) break;
					}
					return out;
				}
				return out;
			}

			/** 构建相对时间/高频一键快捷预设（每项保证严格晚于当前时刻）。 */
			function buildQuickPresets(nowMs) {
				const pad = (n) => String(n).padStart(2, "0");
				const fromMs = (ms) => {
					const d = new Date(ms);
					d.setSeconds(0, 0);
					return { date: calendarDateOf(d.getTime()), time: pad(d.getHours()) + ":" + pad(d.getMinutes()) };
				};
				const roundedNow = Math.ceil(nowMs / 60_000) * 60_000;
				const todayStr = calendarDateOf(nowMs);
				const tomorrowStr = calendarDateOf(nowMs + PLAN_DAY_MS);
				const t23 = planLocalMs(todayStr, "23:00");
				const useTomorrow23 = !Number.isFinite(t23) || t23 <= nowMs + 5 * 60_000;
				const t04 = planLocalMs(todayStr, "04:00");
				const useTomorrow04 = !Number.isFinite(t04) || t04 <= nowMs + 5 * 60_000;
				return [
					{ id: "30m", labelKey: "schedPlanQuick30m", ...fromMs(roundedNow + 30 * 60_000) },
					{ id: "1h", labelKey: "schedPlanQuick1h", ...fromMs(roundedNow + 60 * 60_000) },
					{ id: "2h", labelKey: "schedPlanQuick2h", ...fromMs(roundedNow + 120 * 60_000) },
					{ id: "2300", labelKey: useTomorrow23 ? "schedPlanQuickTomorrow23" : "schedPlanQuickTonight23", date: useTomorrow23 ? tomorrowStr : todayStr, time: "23:00" },
					{ id: "0400", labelKey: useTomorrow04 ? "schedPlanQuickTomorrow04" : "schedPlanQuickToday04", date: useTomorrow04 ? tomorrowStr : todayStr, time: "04:00" },
				];
			}

			/** 分析编辑器草稿与已有启用规则间的重叠/熔断风险。 */
			function analyzePlanConflicts(draft, saved, nextRuns, previewList, nowMs) {
				if (!draft || draft.enabled !== true || previewList.length === 0) return [];
				const warnings = [];
				// 2026-12-28：已有完全相同的计划时先提示（同时到点只会执行一条，另一条会记「错过」）。
				const dup = (Array.isArray(saved?.plans) ? saved.plans : []).find((p) => p && p.enabled === true && p.id !== draft.id && planRuleKeyOf(p) === planRuleKeyOf(draft));
				if (dup !== undefined) {
					warnings.push({ tone: "warn", text: t("schedPlanWarnDuplicate", { name: planDisplayName(dup, dup.kind) }) });
					return warnings;
				}
				const first = previewList[0];
				const draftKey = draft.id ? "plan:" + draft.id : "";
				const otherEntries = [];
				for (const item of Array.isArray(nextRuns) ? nextRuns : []) {
					if (!item || (draftKey !== "" && item.key === draftKey)) continue;
					const atMs = Date.parse(item.at);
					if (!Number.isFinite(atMs) || atMs + 120_000 < nowMs) continue;
					let name = scheduleKindOf(item.kind);
					if (item.key === "hours") name = t("schedRestartHours");
					else if (item.key === "restartAt") name = t("schedRestartAt");
					else if (item.key === "shutdownAt") name = t("schedShutdownAt");
					else if (typeof item.key === "string" && item.key.startsWith("plan:")) {
						const p = Array.isArray(saved?.plans) ? saved.plans.find((x) => "plan:" + x.id === item.key) : null;
						name = planDisplayName(p ?? item, item.kind);
					}
					otherEntries.push({ key: item.key, kind: item.kind, at: atMs, name });
				}
				const seenKeys = new Set(otherEntries.map((e) => e.key));
				for (const plan of Array.isArray(saved?.plans) ? saved.plans : []) {
					if (!plan || plan.enabled !== true || (draft.id && plan.id === draft.id)) continue;
					const key = "plan:" + plan.id;
					if (seenKeys.has(key)) continue;
					const hits = previewPlanOccurrences(plan, nowMs, 1);
					if (hits.length === 0) continue;
					otherEntries.push({ key, kind: plan.kind, at: hits[0].at, name: planDisplayName(plan, plan.kind) });
				}
				const breaker = saved?.breaker && typeof saved.breaker === "object"
					? saved.breaker : { enabled: true, max: 2, windowMin: 60 };
				const breakerWindowMs = (Number(breaker.windowMin) || 60) * 60_000;
				const searchMs = Math.max(3_600_000, breakerWindowMs);
				let closest = null;
				for (const other of otherEntries) {
					const diffMs = Math.abs(other.at - first.at);
					if (diffMs <= searchMs && (closest === null || diffMs < closest.diffMs)) {
						closest = { ...other, diffMs };
					}
				}
				if (closest !== null) {
					if (closest.diffMs === 0) {
						warnings.push({ tone: "warn", text: t("schedPlanWarnOverlap", { name: closest.name, at: nextWhenOf(new Date(first.at).toISOString()) }) });
					} else if (closest.diffMs < 60_000) {
						warnings.push({ tone: "warn", text: t("schedPlanWarnNearTie", { name: closest.name }) });
					} else {
						const gapMins = closest.diffMs / 60_000;
						const gap = gapMins < 2 ? String(Math.max(1, Math.round(gapMins * 10) / 10)) : String(Math.round(gapMins));
						const bothRestart = draft.kind === "restart" && closest.kind === "restart";
						if (bothRestart && closest.diffMs <= breakerWindowMs) {
							warnings.push({
								tone: "warn",
								text: t(breaker.enabled !== false ? "schedPlanWarnBreaker" : "schedPlanWarnBreakerOff", {
									name: closest.name,
									gap,
									max: String(breaker.max),
									window: BehaviorFormCore.formatBreakerWindow(breaker.windowMin),
								}),
							});
						} else if (!bothRestart && closest.diffMs <= 3_600_000) {
							warnings.push({ tone: "warn", text: t("schedPlanWarnMixed", { name: closest.name, gap }) });
						}
					}
				}
				const effectiveForce = typeof draft.force === "boolean" ? draft.force : saved?.force === true;
				if (effectiveForce) {
					warnings.push({ tone: "info", text: t("schedPlanWarnForceNote") });
				}
				return warnings;
			}

			// 模块级并发防重锁，避免严格模式双挂载或快速切页重复发起 schedMigrateLegacy=1。
			let legacyMigrateInFlight = null;

			/** 把计划的「规则」压成一个可比较的键：操作、时间、重复方式与真正影响触发日的锚点。 */
			function planRuleKeyOf(plan) {
				if (!plan || typeof plan !== "object") return "";
				const parts = String(plan.date ?? "").split("-");
				const month = Number(parts[1]) || 0;
				const day = Number(parts[2]) || 0;
				const unit = plan.repeat === "custom" ? String(plan.unit ?? "") : "";
				const every = plan.repeat === "custom" ? (plan.every ?? 1) : 1;
				const usesWeekdays = plan.repeat === "weekly" || (plan.repeat === "custom" && unit === "week");
				const weekdays = usesWeekdays && Array.isArray(plan.weekdays) ? [...plan.weekdays].sort((a, b) => a - b).join(",") : "";
				let anchor = "";
				if (plan.repeat === "once") anchor = String(plan.date ?? "");
				else if (plan.repeat === "monthly" || (plan.repeat === "custom" && unit === "month")) anchor = String(day);
				else if (plan.repeat === "yearly" || (plan.repeat === "custom" && unit === "year")) anchor = month + "-" + day;
				return [plan.kind, plan.time, plan.repeat, every, unit, weekdays, anchor].join("|");
			}

			/**
			 * 日历定时计划卡片（issue #11 体验重设计）：
			 * 就地编辑、动态显隐、快捷相对创建、实时预览/冲突预警、删除收进编辑器、一键清理已结束。
			 */
			function CalendarPlansCard(props) {
				const isActive = props?.active !== false;
				const [behavior, setBehavior] = React.useState(BehaviorFormCore.INITIAL_VALUES);
				const [nextRuns, setNextRuns] = React.useState([]);
				const [supported, setSupported] = React.useState(false);
				const [busy, setBusy] = React.useState(true);
				const [saving, setSaving] = React.useState(false);
				const [error, setError] = React.useState("");
				const [notice, setNotice] = React.useState("");
				const [draft, setDraft] = React.useState(null);
				const [confirmDeleteId, setConfirmDeleteId] = React.useState("");
				const [legacyPending, setLegacyPending] = React.useState(false);
				const syncRef = React.useRef(null);
				const editorRef = React.useRef(null);
				const backdropDownRef = React.useRef(false);
				const plans = Array.isArray(behavior.plans) ? behavior.plans : [];

				React.useEffect(() => {
					let mounted = true;
					const onSync = (value, nextAll) => {
						if (!mounted) return;
						setBehavior(value);
						setNextRuns(Array.isArray(nextAll) ? nextAll : []);
						if (value?.legacyMigrated === true) setLegacyPending(false);
						setSupported(true);
						setBusy(false);
					};
					syncRef.current = onSync;
					behaviorSyncListeners.add(onSync);
					fetchStatus().then((status) => {
						if (!mounted) return;
						if (!status.statusAvailable || !status.schedule || typeof status.schedule !== "object") {
							setError(status.statusAvailable ? t("hostTooOld") : (status.statusError || t("statusUnavailable")));
							setBusy(false);
							return;
						}
						setBehavior(readBehaviorStatus(status));
						setNextRuns(Array.isArray(status.scheduleNextAll) ? status.scheduleNextAll : []);
						setLegacyPending(status.schedule.legacyMigrated === false);
						setSupported(true);
						setBusy(false);
					});
					return () => {
						mounted = false;
						behaviorSyncListeners.delete(onSync);
						if (syncRef.current === onSync) syncRef.current = null;
					};
				}, []);

				React.useEffect(() => {
					if (notice === "" || typeof window === "undefined" || typeof window.setTimeout !== "function") return;
					const timer = window.setTimeout(() => setNotice(""), 3200);
					return () => { window.clearTimeout?.(timer); };
				}, [notice]);

				// 仅在真正切到「定时」页签时触发旧每日定时迁移，并加并发防重锁。
				React.useEffect(() => {
					if (!isActive || !supported || !legacyPending) return;
					let mounted = true;
					const run = legacyMigrateInFlight ?? (legacyMigrateInFlight = savePreference("schedMigrateLegacy=1").finally(() => { legacyMigrateInFlight = null; }));
					run.then(async (body) => {
						if (!mounted) return;
						if (body && body.ok !== false && body.deferred !== true) {
							setLegacyPending(false);
							const next = await fetchStatus();
							if (!mounted) return;
							if (next.statusAvailable && next.schedule && typeof next.schedule === "object") {
								setBehavior(readBehaviorStatus(next));
								setNextRuns(Array.isArray(next.scheduleNextAll) ? next.scheduleNextAll : []);
								broadcastBehaviorStatus(syncRef.current, next);
							}
						}
					}).catch(() => { /* 迁移失败保留旧行，不阻塞手动操作 */ });
					return () => { mounted = false; };
				}, [isActive, supported, legacyPending]);

				const validateDraft = (d) => {
					if (!isValidCalendarDateStr(d.date)) return t("schedPlanDateInvalid");
					if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(d.time ?? ""))) return t("schedPlanTimeError");
					if (d.repeat === "custom") {
						const n = Number(d.every);
						if (!Number.isInteger(n) || n < 1 || n > 365) return t("schedPlanEveryError");
					}
					if ((d.repeat === "weekly" || (d.repeat === "custom" && d.unit === "week")) && (!Array.isArray(d.weekdays) || d.weekdays.length === 0)) {
						return t("schedPlanWeekdayError");
					}
					if (d.enabled === true && d.repeat === "once") {
						const at = planLocalMs(d.date, d.time);
						if (!Number.isFinite(at) || at + 120_000 < Date.now()) return t("schedPlanPastError");
					}
					return "";
				};

				const refreshAndBroadcast = async () => {
					const status = await fetchStatus();
					if (status.statusAvailable && status.schedule && typeof status.schedule === "object") {
						setBehavior(readBehaviorStatus(status));
						setNextRuns(Array.isArray(status.scheduleNextAll) ? status.scheduleNextAll : []);
						broadcastBehaviorStatus(syncRef.current, status);
					}
					return status;
				};

				const closeEditor = () => {
					setDraft(null);
					setConfirmDeleteId("");
					setError("");
				};

				// 弹窗打开时在 window 捕获阶段拦截 Esc，避免宿主设置弹窗直接被关闭；子选择器展开时让子选择器先收起。
				const draftKey = draft === null ? "" : (draft.id || "new");
				React.useEffect(() => {
					if (draftKey === "") return undefined;
					const target = editorRef.current;
					if (target !== null && typeof target.focus === "function") {
						try { target.focus({ preventScroll: true }); } catch { /* 焦点失败不影响编辑 */ }
					}
					const keyHost = typeof window !== "undefined" && typeof window.addEventListener === "function"
						? window
						: (typeof document !== "undefined" && typeof document.addEventListener === "function" ? document : null);
					if (keyHost === null) return undefined;
					const onEditorKey = (event) => {
						if (event?.key !== "Escape") return;
						if (typeof document !== "undefined" && typeof document.querySelector === "function"
							&& document.querySelector(".dshdr-time-panel, .dshdr-date-panel, .dshdr-repeat-panel") !== null) {
							return;
						}
						if (typeof event.preventDefault === "function") event.preventDefault();
						if (typeof event.stopPropagation === "function") event.stopPropagation();
						if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();
						setDraft(null);
						setConfirmDeleteId("");
						setError("");
					};
					keyHost.addEventListener("keydown", onEditorKey, true);
					return () => { keyHost.removeEventListener("keydown", onEditorKey, true); };
				}, [draftKey]);

				const saveDraft = async () => {
					if (!draft || saving) return;
					const msg = validateDraft(draft);
					if (msg !== "") { setError(msg); return; }
					setSaving(true);
					setError("");
					const equivalentDaily = (draft.repeat === "weekly" || (draft.repeat === "custom" && draft.unit === "week" && Number(draft.every) === 1))
						&& isEveryDayWeekdays(draft.weekdays);
					const payload = {
						...(draft.id ? { id: draft.id } : {}),
						enabled: draft.enabled === true,
						kind: draft.kind,
						date: draft.date,
						time: draft.time,
						repeat: equivalentDaily ? "daily" : draft.repeat,
						...(!equivalentDaily && draft.repeat === "custom" ? { every: Number(draft.every), unit: draft.unit } : {}),
						...(!equivalentDaily && (draft.repeat === "weekly" || (draft.repeat === "custom" && draft.unit === "week")) ? { weekdays: draft.weekdays } : {}),
						...(draft.label.trim() !== "" ? { label: draft.label.trim() } : {}),
						...(typeof draft.force === "boolean" ? { force: draft.force } : {}),
					};
					try {
						const body = await savePreference("schedPlanSave=" + encodeURIComponent(JSON.stringify(payload)));
						if (body.ok === false) throw new Error(body.error || t("localSaveFailed"));
						await refreshAndBroadcast();
						closeEditor();
						setSaving(false);
					} catch (cause) {
						setError(String((cause && cause.message) || cause));
						setSaving(false);
					}
				};

				const togglePlan = async (plan, nextEnabled) => {
					if (saving) return;
					setSaving(true);
					setError("");
					try {
						const body = await savePreference("schedPlanToggle=" + encodeURIComponent(plan.id) + "&schedPlanEnabled=" + (nextEnabled ? "1" : "0"));
						if (body.ok === false) throw new Error(body.error || t("localSaveFailed"));
						await refreshAndBroadcast();
						setSaving(false);
					} catch (cause) {
						setError(String((cause && cause.message) || cause));
						setSaving(false);
					}
				};

				const togglePlanForce = async (plan, currentlyForced) => {
					if (saving) return;
					setSaving(true);
					setError("");
					const nextForceVal = currentlyForced ? "0" : "1";
					try {
						const body = await savePreference("schedPlanForce=" + encodeURIComponent(plan.id) + "&schedPlanForceValue=" + nextForceVal);
						if (body.ok === false) throw new Error(body.error || t("localSaveFailed"));
						await refreshAndBroadcast();
						setSaving(false);
					} catch (cause) {
						setError(String((cause && cause.message) || cause));
						setSaving(false);
					}
				};

				const deletePlan = async (planId) => {
					if (saving || !planId) return;
					if (confirmDeleteId !== planId) { setConfirmDeleteId(planId); return; }
					setSaving(true);
					setError("");
					try {
						const body = await savePreference("schedPlanDelete=" + encodeURIComponent(planId));
						if (body.ok === false) throw new Error(body.error || t("localSaveFailed"));
						closeEditor();
						await refreshAndBroadcast();
						setSaving(false);
					} catch (cause) {
						setError(String((cause && cause.message) || cause));
						setSaving(false);
					}
				};

				const duplicateDraft = () => {
					if (!draft || plans.length >= PLAN_MAX) return;
					setConfirmDeleteId("");
					setError("");
					const now = Date.now();
					let nextDate = draft.date;
					if (draft.repeat === "once") {
						const at = planLocalMs(draft.date, draft.time);
						if (!Number.isFinite(at) || at + 120_000 < now) nextDate = calendarDateOf(now + PLAN_DAY_MS);
					}
					const rawLabel = draft.label.trim();
					const suffix = t("schedPlanCopySuffix");
					const nextLabel = rawLabel !== "" ? (rawLabel + suffix).slice(0, 40) : "";
					setDraft({ ...draft, id: "", enabled: true, date: nextDate, label: nextLabel });
				};

				const clearEndedPlans = async () => {
					if (saving) return;
					setSaving(true);
					setError("");
					try {
						const body = await savePreference("schedPlansClearEnded=1");
						if (body.ok === false) throw new Error(body.error || t("localSaveFailed"));
						const removed = Number(body.removed) || 0;
						if (removed > 0) {
							setNotice(removed === 1 ? t("schedPlanClearedEndedOne") : t("schedPlanClearedEnded", { n: String(removed) }));
						}
						await refreshAndBroadcast();
						setSaving(false);
					} catch (cause) {
						setError(String((cause && cause.message) || cause));
						setSaving(false);
					}
				};

				const openQuickPreset = (preset) => {
					if (saving || plans.length >= PLAN_MAX) return;
					setConfirmDeleteId("");
					setError("");
					if (draft !== null && !draft.id) {
						setDraft((prev) => ({ ...prev, date: preset.date, time: preset.time, repeat: "once" }));
						return;
					}
					setDraft({
						id: "",
						enabled: true,
						kind: "shutdown",
						date: preset.date,
						time: preset.time,
						repeat: "once",
						every: 1,
						unit: "day",
						weekdays: [planDowOf(preset.date)],
						label: "",
						force: null,
					});
				};

				const openEdit = (plan) => {
					setConfirmDeleteId("");
					setError("");
					setDraft({
						id: plan.id,
						enabled: plan.enabled === true,
						kind: plan.kind,
						date: plan.date,
						time: plan.time,
						repeat: plan.repeat,
						every: Number(plan.every) || 1,
						unit: plan.unit || "day",
						weekdays: Array.isArray(plan.weekdays) && plan.weekdays.length > 0 ? [...plan.weekdays] : [planDowOf(plan.date)],
						label: String(plan.label ?? ""),
						force: typeof plan.force === "boolean" ? plan.force : null,
					});
				};

				const toggleWeekday = (dow) => {
					setDraft((prev) => {
						if (!prev) return prev;
						const set = new Set(Array.isArray(prev.weekdays) ? prev.weekdays : []);
						if (set.has(dow)) set.delete(dow);
						else set.add(dow);
						return { ...prev, weekdays: [...set].sort((a, b) => a - b) };
					});
				};

				if (busy) return React.createElement("p", { className: "dshdr-set-hint", role: "status" }, t("loading"));
				if (!supported) return React.createElement("p", { className: "dshdr-set-hint", "data-tone": "error", role: "alert" }, error);

				const nowMs = Date.now();
				const isPastOncePlan = (p) => p.repeat === "once" && p.enabled !== true && planLocalMs(p.date, p.time) + 120_000 < nowMs;
				const endedOnceCount = plans.filter(isPastOncePlan).length;
				const hoursConfigured = Number(behavior.hours) > 0;
				const hoursEnabled = behavior.on?.hours === true;
				const legacyRestartActive = behavior.legacyMigrated !== true && behavior.on?.restartAt === true;
				const legacyShutdownActive = behavior.legacyMigrated !== true && behavior.on?.shutdownAt === true;
				const legacyCount = behavior.legacyMigrated !== true ? ((behavior.restartAt ? 1 : 0) + (behavior.shutdownAt ? 1 : 0)) : 0;
				const enabledCount = plans.filter((p) => p.enabled === true).length + (hoursEnabled ? 1 : 0) + (legacyRestartActive ? 1 : 0) + (legacyShutdownActive ? 1 : 0);
				const totalCount = plans.length + (hoursConfigured ? 1 : 0) + legacyCount;
				const quickPresets = buildQuickPresets(nowMs);
				const dowNames = String(t("schedPlanWeekdayNames")).split(",");
				const dateParts = draft && isValidCalendarDateStr(draft.date) ? draft.date.split("-").map(Number) : [0, 0, 0];
				const showDateInput = draft !== null && draft.repeat !== "daily";
				const showWeekdays = draft !== null && (draft.repeat === "weekly" || (draft.repeat === "custom" && draft.unit === "week"));
				const allWeekdaysSelected = showWeekdays && (draft.repeat === "weekly" || (draft.repeat === "custom" && draft.unit === "week" && Number(draft.every) === 1)) && isEveryDayWeekdays(draft.weekdays);
				const showMonthEndHint = draft !== null && (draft.repeat === "monthly" || (draft.repeat === "custom" && draft.unit === "month")) && dateParts[2] >= 29;
				const showLeapHint = draft !== null && (draft.repeat === "yearly" || (draft.repeat === "custom" && draft.unit === "year")) && dateParts[1] === 2 && dateParts[2] === 29;
				const draftError = draft !== null ? validateDraft(draft) : "";
				const previewList = draft !== null ? previewPlanOccurrences(draft, nowMs, 3) : [];
				const conflictWarnings = draft !== null ? analyzePlanConflicts(draft, behavior, nextRuns, previewList, nowMs) : [];

				const renderEditor = () => {
					if (draft === null) return null;
					const isExisting = draft.id !== "";
					const dateLabelKey = draft.repeat === "daily" ? "schedPlanTimeOnlyLabel" : draft.repeat === "once" ? "schedPlanDateLabel" : "schedPlanStartDateLabel";
					const editorCard = React.createElement("div", {
						ref: editorRef,
						tabIndex: -1,
						className: "dshdr-plan-editor",
						role: "dialog",
						"aria-modal": "true",
						"aria-labelledby": "dshdr-plan-editor-title",
						"data-editing-id": isExisting ? draft.id : "new",
						onKeyDown: (e) => {
							if (e.key === "Escape") {
								if (typeof e.preventDefault === "function") e.preventDefault();
								if (typeof e.stopPropagation === "function") e.stopPropagation();
								if (typeof e.nativeEvent?.stopImmediatePropagation === "function") e.nativeEvent.stopImmediatePropagation();
								closeEditor();
							}
						},
					},
						React.createElement("div", { className: "dshdr-plan-editor-head" },
							React.createElement("span", { id: "dshdr-plan-editor-title", className: "dshdr-plan-editor-title" }, t(isExisting ? "schedPlanEditorEdit" : "schedPlanEditorNew")),
							React.createElement("span", { className: "dshdr-plan-editor-head-actions" },
								React.createElement("span", { className: "dshdr-plan-editor-esc" }, t("schedPlanSaveHint")),
								React.createElement("button", {
									type: "button",
									className: "dshdr-plan-modal-close",
									"aria-label": t("schedPlanCloseAria"),
									disabled: saving,
									onClick: closeEditor,
								}, "×"))),
						!isExisting ? React.createElement("div", { className: "dshdr-plan-editor-quick" },
							React.createElement("span", { className: "dshdr-plans-quick-label" }, t("schedPlanQuickLabel")),
							...quickPresets.map((preset) => React.createElement("button", {
								type: "button",
								key: preset.id,
								className: "dshdr-plan-quick-chip",
								"data-selected": draft.repeat === "once" && draft.date === preset.date && draft.time === preset.time ? "1" : "0",
								disabled: saving,
								onClick: () => setDraft((prev) => ({ ...prev, date: preset.date, time: preset.time, repeat: "once" })),
							}, t(preset.labelKey)))) : null,
						React.createElement("div", { className: "dshdr-plan-grid" },
							React.createElement("span", { className: "dshdr-plan-field-label" }, t("schedPlanKindLabel")),
							React.createElement("div", { className: "dshdr-seg", role: "group", "aria-label": t("schedPlanKindLabel") },
								["restart", "shutdown"].map((k) => React.createElement("button", {
									type: "button",
									key: k,
									className: "dshdr-seg-btn",
									"data-kind": k,
									"aria-pressed": draft.kind === k ? "true" : "false",
									onClick: () => setDraft((prev) => ({ ...prev, kind: k })),
								}, k === "shutdown" ? t("schedKindShutdown") : t("schedKindRestart")))),
							React.createElement("span", { className: "dshdr-plan-field-label" }, t("schedPlanRepeatLabel")),
							React.createElement("div", { className: "dshdr-plan-inline" },
								React.createElement(RepeatSelect, {
									id: "dshdr-plan-repeat",
									value: draft.repeat,
									options: PLAN_REPEAT_OPTIONS,
									label: t("schedPlanRepeatLabel"),
									disabled: saving,
									onChange: (val) => setDraft((prev) => ({
										...prev,
										repeat: val,
										weekdays: (val === "weekly" || (val === "custom" && prev.unit === "week")) && (!prev.weekdays || prev.weekdays.length === 0) ? [planDowOf(prev.date)] : prev.weekdays,
									})),
								}),
								draft.repeat === "custom" ? React.createElement("span", { className: "dshdr-plan-custom-every" },
									React.createElement("span", { className: "dshdr-plan-field-label" }, t("schedPlanEveryLabel")),
									React.createElement("input", {
										id: "dshdr-plan-every",
										type: "number",
										min: 1,
										max: 365,
										step: 1,
										className: "dshdr-field-input dshdr-plan-num",
										value: String(draft.every),
										"aria-label": t("schedPlanEveryLabel"),
										onChange: (e) => setDraft((prev) => ({ ...prev, every: e.target.value })),
									}),
									React.createElement("div", { className: "dshdr-seg", role: "group" },
										PLAN_UNIT_OPTIONS.map(([val, key]) => React.createElement("button", {
											type: "button",
											key: val,
											className: "dshdr-seg-btn",
											"aria-pressed": draft.unit === val ? "true" : "false",
											onClick: () => setDraft((prev) => ({ ...prev, unit: val, weekdays: val === "week" && (!prev.weekdays || prev.weekdays.length === 0) ? [planDowOf(prev.date)] : prev.weekdays })),
										}, t(key))))) : null),
							React.createElement("span", { className: "dshdr-plan-field-label" }, t(dateLabelKey)),
							React.createElement("div", { className: "dshdr-plan-inline" },
								showDateInput ? React.createElement(DateField, {
									id: "dshdr-plan-date",
									value: draft.date,
									label: t(dateLabelKey),
									disabled: saving,
									onChange: (nextDate) => setDraft((prev) => ({
										...prev,
										date: nextDate,
										weekdays: (prev.repeat === "weekly" || (prev.repeat === "custom" && prev.unit === "week")) && (!prev.weekdays || prev.weekdays.length <= 1) ? [planDowOf(nextDate)] : prev.weekdays,
									})),
								}) : null,
								React.createElement(TimeField, {
									id: "dshdr-plan-time",
									value: draft.time,
									label: t("schedPlanTimeLabel"),
									disabled: saving,
									allowClear: false,
									onChange: (nextTime) => setDraft((prev) => ({ ...prev, time: nextTime })),
								})),
							showWeekdays ? React.createElement("span", { className: "dshdr-plan-field-label" }, t("schedPlanWeekdaysLabel")) : null,
							showWeekdays ? React.createElement("div", { className: "dshdr-weekdays", role: "group", "aria-label": t("schedPlanWeekdaysLabel") },
								[0, 1, 2, 3, 4, 5, 6].map((dow) => React.createElement("button", {
									type: "button",
									key: dow,
									className: "dshdr-weekday-chip",
									"aria-pressed": Array.isArray(draft.weekdays) && draft.weekdays.includes(dow) ? "true" : "false",
									onClick: () => toggleWeekday(dow),
								}, dowNames[dow] ?? String(dow)))) : null,
							React.createElement("span", { className: "dshdr-plan-field-label" }, t("schedPlanModeLabel")),
							React.createElement("div", { className: "dshdr-plan-inline" },
								React.createElement("div", { className: "dshdr-seg", role: "group", "aria-label": t("schedPlanModeLabel") },
									[
										[null, t("schedPlanModeFollow")],
										[false, t("schedPlanModeWait")],
										[true, t("schedPlanModeForce")],
									].map(([val, text]) => React.createElement("button", {
										type: "button",
										key: val === null ? "follow" : (val ? "force" : "wait"),
										className: "dshdr-seg-btn",
										"data-kind": val === true ? "shutdown" : undefined,
										"aria-pressed": (draft.force === undefined ? null : draft.force) === val ? "true" : "false",
										onClick: () => setDraft((prev) => ({ ...prev, force: val })),
									}, text))),
								(draft.force === null || draft.force === undefined)
									? React.createElement("span", { className: "dshdr-plan-follow-note" }, t("schedPlanModeFollowHint", { mode: behavior.force === true ? t("schedPlanModeForce") : t("schedPlanModeWait") }))
									: null),
							React.createElement("span", { className: "dshdr-plan-field-label" }, t("schedPlanLabelLabel")),
							React.createElement("input", {
								id: "dshdr-plan-label",
								type: "text",
								maxLength: 40,
								className: "dshdr-plan-text",
								placeholder: t("schedPlanLabelPlaceholder"),
								value: draft.label,
								"aria-label": t("schedPlanLabelLabel"),
								onChange: (e) => setDraft((prev) => ({ ...prev, label: e.target.value })),
							})),
						previewList.length > 0
							? React.createElement("div", { className: "dshdr-plan-preview", role: "status" },
								React.createElement("div", { className: "dshdr-plan-preview-head" },
									React.createElement("span", { className: "dshdr-plan-preview-label" }, t("schedPlanPreviewLabel")),
									React.createElement("span", { className: "dshdr-plan-dst-tag", title: t("schedPlanDstHint") }, t("schedPlanDstShort"))),
								React.createElement("span", { className: "dshdr-plan-preview-times" },
									previewList.map((item) => nextWhenOf(new Date(item.at).toISOString())).join(" · ")
									+ (draft.repeat === "once" ? t("schedPlanPreviewOnceSuffix") : "")))
							: React.createElement("div", { className: "dshdr-plan-preview", role: "alert" },
								React.createElement("span", { className: "dshdr-plan-preview-empty" }, draftError !== "" ? draftError : t("schedPlanPreviewEmpty"))),
						showMonthEndHint ? React.createElement("p", { className: "dshdr-field-hint" }, t("schedPlanMonthEndHint", { day: String(dateParts[2]) })) : null,
						showLeapHint ? React.createElement("p", { className: "dshdr-field-hint" }, t("schedPlanLeapHint")) : null,
						allWeekdaysSelected ? React.createElement("p", { className: "dshdr-field-hint", role: "status" }, t("schedPlanAllWeekdaysHint")) : null,
						conflictWarnings.length > 0 ? React.createElement("div", { className: "dshdr-plan-warns" },
							conflictWarnings.map((w, idx) => React.createElement("p", { key: idx, className: "dshdr-plan-warn", "data-tone": w.tone, role: "status" }, w.text))) : null,
						React.createElement("div", { className: "dshdr-plan-editor-foot" },
							React.createElement("div", { className: "dshdr-plan-editor-foot-left" },
								isExisting ? React.createElement("button", {
									type: "button",
									className: "dshdr-plan-delete",
									"data-confirm": confirmDeleteId === draft.id ? "1" : "0",
									disabled: saving,
									onClick: () => { void deletePlan(draft.id); },
								}, confirmDeleteId === draft.id ? t("schedPlanDeleteConfirm") : t("schedPlanDelete")) : null,
								isExisting ? React.createElement("button", {
									type: "button",
									className: "dshdr-plan-dup",
									disabled: saving || plans.length >= PLAN_MAX,
									onClick: duplicateDraft,
								}, t("schedPlanDuplicate")) : null),
							React.createElement("div", { className: "dshdr-plan-editor-foot-right" },
								React.createElement("button", { type: "button", className: "dshdr-plan-btn", disabled: saving, onClick: closeEditor }, t("schedPlanCancel")),
								React.createElement("button", { type: "button", className: "dshdr-plan-btn", "data-primary": "1", disabled: saving || draftError !== "", onClick: () => { void saveDraft(); } }, t("schedPlanSave")))));
					const modal = React.createElement("div", {
						className: "dshdr-plan-modal-backdrop",
						onMouseDown: (e) => { backdropDownRef.current = e.target === e.currentTarget; },
						onClick: (e) => {
							if (backdropDownRef.current && e.target === e.currentTarget && !saving) closeEditor();
							backdropDownRef.current = false;
						},
					}, React.createElement("div", { className: "dshdr-plan-modal" }, editorCard));
					if (ReactDOM !== null && typeof ReactDOM.createPortal === "function" && typeof document !== "undefined" && document.body) {
						return ReactDOM.createPortal(modal, document.body);
					}
					return modal;
				};

				const countText = plans.length === 0
					? (hoursEnabled ? t("schedPlansEmptyWithInterval") : t("schedPlansEmpty"))
					: hoursEnabled
						? (plans.length >= 10
							? t("schedPlansCountWithIntervalMax", { enabled: String(enabledCount), total: String(totalCount), plans: String(plans.length), max: String(PLAN_MAX) })
							: t("schedPlansCountWithInterval", { enabled: String(enabledCount), total: String(totalCount) }))
						: (plans.length >= 10
							? t("schedPlansCountUnifiedMax", { enabled: String(enabledCount), total: String(totalCount), plans: String(plans.length), max: String(PLAN_MAX) })
							: t("schedPlansCountUnified", { enabled: String(enabledCount), total: String(totalCount) }));

				return React.createElement("div", { className: "dshdr-plans" },
					error !== "" ? React.createElement("p", { className: "dshdr-field-hint dshdr-field-error", "data-tone": "error", role: "alert" }, error) : null,
					notice !== "" ? React.createElement("p", { className: "dshdr-field-hint dshdr-plan-notice", role: "status" }, notice) : null,
					plans.length > 0 ? React.createElement("div", { className: "dshdr-plans-list" },
						plans.map((plan) => {
							const nextRun = nextRuns.find((item) => item?.key === "plan:" + plan.id) ?? null;
							const isPastOnce = isPastOncePlan(plan);
							const hasLabel = typeof plan.label === "string" && plan.label.trim() !== "";
							const cadenceText = formatPlanCadence(plan);
							const fullRuleText = formatPlanRepeat(plan);
							const titleText = hasLabel ? plan.label.trim() : cadenceText;
							const planForced = typeof plan.force === "boolean" ? plan.force : behavior.force === true;
							const modeLabel = planForced ? t("schedPlanModeForce") : t("schedPlanModeWait");
							const switchLabel = t("scheduleEnable", { label: hasLabel ? plan.label.trim() : scheduleKindOf(plan.kind) + " · " + fullRuleText });
							const switchNode = OfficialSwitch
								? React.createElement(OfficialSwitch, { id: "dshdr-plan-sw-" + plan.id, checked: plan.enabled === true, disabled: saving, label: switchLabel, onChange: (next) => { void togglePlan(plan, next); } })
								: React.createElement("input", { id: "dshdr-plan-sw-" + plan.id, type: "checkbox", role: "switch", checked: plan.enabled === true, disabled: saving, "aria-label": switchLabel, onChange: (e) => { void togglePlan(plan, e.target.checked); } });
							return React.createElement("div", { key: plan.id, className: "dshdr-plan-row", "data-plan-id": plan.id },
								React.createElement("div", { className: "dshdr-plan-copy" },
									React.createElement("div", { className: "dshdr-plan-title-row" },
										React.createElement("span", { className: "dshdr-plan-kind", "data-kind": plan.kind, "data-paused": plan.enabled === true ? undefined : "1" }, scheduleKindOf(plan.kind)),
										React.createElement("span", { className: "dshdr-plan-label", "data-paused": plan.enabled === true ? undefined : "1" }, titleText),
										hasLabel ? React.createElement("span", { className: "dshdr-plan-cadence-inline" }, "· " + cadenceText) : null,
										isPastOnce ? React.createElement("span", { className: "dshdr-plan-badge" }, t("schedPlanEnded")) : null),
									plan.enabled === true && nextRun !== null && nextRun.at
										? React.createElement("span", { className: "dshdr-field-next dshdr-plan-next", "data-soon": scheduleIsImminent(nextRun, false) ? "1" : "0" },
											React.createElement("span", { className: "dshdr-plan-next-text" }, t("nextRunLine", { when: nextWhenOf(nextRun.at) + " · " + remainTextOf(nextRun.inMs) })),
											React.createElement("button", {
												type: "button",
												className: "dshdr-plan-mode-btn",
												"data-force": planForced ? "1" : "0",
												disabled: saving,
												title: t("schedPlanModeToggleTitle"),
												"aria-label": t("schedPlanModeToggleTitle") + "：" + modeLabel,
												onClick: () => { void togglePlanForce(plan, planForced); },
											}, modeLabel))
										: null),
								React.createElement("div", { className: "dshdr-plan-time-col" },
									React.createElement("span", {
										className: "dshdr-field-value dshdr-field-chip",
										"data-kind": plan.kind,
										"data-paused": plan.enabled === true ? undefined : "1",
									}, plan.time)),
								React.createElement("div", { className: "dshdr-plan-edit-col" },
									React.createElement("button", { type: "button", className: "dshdr-field-edit", disabled: saving, onClick: () => openEdit(plan) }, t("editAction"))),
								React.createElement("div", { className: "dshdr-plan-sw-col" }, switchNode));
						})) : null,
					draft !== null ? renderEditor() : null,
					draft === null && plans.length < PLAN_MAX ? React.createElement("div", { className: "dshdr-plans-quickbar" },
						React.createElement("span", { className: "dshdr-plans-quick-label" }, t("schedPlanQuickLabel")),
						...quickPresets.map((preset) => React.createElement("button", {
							type: "button",
							key: preset.id,
							className: "dshdr-plan-quick-chip",
							disabled: saving,
							onClick: () => openQuickPreset(preset),
						}, t(preset.labelKey)))) : null,
					React.createElement("div", { className: "dshdr-plans-foot", "data-quick": draft === null && plans.length < PLAN_MAX ? "1" : "0", "data-empty": plans.length === 0 && draft === null ? "1" : "0" },
						React.createElement("span", { className: "dshdr-plans-count" }, countText),
						React.createElement("div", { className: "dshdr-plans-foot-actions" },
							endedOnceCount > 0 ? React.createElement("button", {
								type: "button",
								className: "dshdr-plans-clear-ended",
								disabled: saving,
								onClick: () => { void clearEndedPlans(); },
							}, t("schedPlanClearEnded", { n: String(endedOnceCount) })) : null,
							React.createElement("button", {
								type: "button",
								className: "dshdr-plans-add",
								disabled: saving || (draft === null && plans.length >= PLAN_MAX),
								onClick: () => { setConfirmDeleteId(""); setError(""); setDraft(defaultPlanDraft()); },
							}, plans.length >= PLAN_MAX && draft === null ? t("schedPlansLimitReached", { max: String(PLAN_MAX) }) : "+ " + t("schedPlansAdd")))));
			}
			// ── §10.2e 附带开关与清理 ─────────────────────────────────────────
			function AuthCookieWarning({ health }) {
				return health?.warn === true && health.last?.sample?.estimatedBytes >= health.limitBytes * 0.8
					? React.createElement("p", { role: "alert", className: "dshdr-hint", "data-tone": "warn" }, t("cookieWarning")) : null;
			}

			function AuthCookieHealth() {
				const [health, setHealth] = React.useState(null);
				const [busy, setBusy] = React.useState(true);
				// 2026-11-17：默认只显示横条；开关决定是否展开详情。超限时强制展开（安全）。
				const [foldOpen, setFoldOpen] = React.useState(() => {
					try { return window.localStorage.getItem(COOKIE_DETAIL_KEY) === "1"; } catch { return false; }
				});
				const setFold = (next) => {
					const value = next === true;
					setFoldOpen(value);
					try { window.localStorage.setItem(COOKIE_DETAIL_KEY, value ? "1" : "0"); } catch { /* 缓存不可写：下次默认折叠 */ }
				};
				const [error, setError] = React.useState("");
				React.useEffect(() => {
					let mounted = true;
					fetchStatus().then(status => {
						if (!mounted) return;
						setHealth(status.authCookie ?? null);
						if (!status.authCookie) setError(status.statusAvailable ? t("cookieUnsupported") : status.statusError || t("statusUnavailable"));
						setBusy(false);
					});
					return () => { mounted = false; };
				}, []);
				const save = async (key, value) => {
					setBusy(true);
					try {
						const body = await savePreference(key + "=" + value);
						if (body.ok === false) throw new Error(body.error || t("localSaveFailed"));
						if (body.reconciled) {
							if (body.status.statusAvailable && body.status.authCookie) setHealth(body.status.authCookie);
							setError(body.error);
							return;
						}
						if (!body.authCookie) throw new Error(t("cookieUnsupported"));
						setHealth(body.authCookie); setError("");
					} catch (cause) { setError(t("localSaveFailed") + String(cause?.message ?? cause)); }
					finally { setBusy(false); }
				};
				const sample = health?.last?.sample;
				const status = health?.last?.status;
				const statusKey = status === "normal" ? "cookieNormal" : status === "near" ? "cookieNear" : status === "exceeded" ? "cookieExceeded" : "cookieUnavailable";
				const reason = health?.last?.reason;
				const reasonKey = reason === "check-timeout" ? "cookieReasonTimeout" : reason === "sqlite-unavailable" ? "cookieReasonSqlite" : reason === "old-instance-running" ? "cookieReasonRunning" : reason === "database-unavailable" || reason === "database-missing" ? "cookieReasonDatabase" : reason === "backup-failed" || reason === "backup-retention-failed" ? "cookieReasonBackup" : "cookieReasonOther";
				const ratio = sample ? (sample.estimatedBytes / health.limitBytes * 100).toFixed(1) : null;
				const optionRow = (key, label, hint, checked) => React.createElement("div", {className:"dshdr-cookie-option"},
					React.createElement("div", {className:"dshdr-cookie-option-text"},
						React.createElement("span", {className:"dshdr-cookie-option-label"}, label),
						hint ? React.createElement("span", {className:"dshdr-cookie-option-hint"}, hint) : null),
					OfficialSwitch
						? React.createElement(OfficialSwitch, {checked, disabled: busy || !health, label, onChange: value => save(key, value ? "1" : "0")})
						: React.createElement("label", null, React.createElement("input", {type:"checkbox", checked, disabled: busy || !health, "aria-label": label, onChange: event => save(key, event.target.checked ? "1" : "0")})));
				const usageLine = sample ? (sample.estimatedBytes / 1024).toFixed(2) + " KB (" + ratio + "%)" : t("cookieNoSample");
				const effectiveOpen = foldOpen || status === "exceeded";
				const forceExpanded = status === "exceeded";
				const toggleFold = () => {
					if (forceExpanded) return;
					setFold(!effectiveOpen);
				};
				return React.createElement("div", {className:"dshdr-health-fold"},
					React.createElement("button", {
						type: "button",
						className: "dshdr-health-head",
						"aria-expanded": effectiveOpen,
						"aria-controls": "dshdr-cookie-detail",
						"aria-label": t("cookieDetailToggle"),
						onClick: toggleFold,
					},
						React.createElement("span", {className:"dshdr-health-meta"},
							React.createElement("span", {className:"dshdr-health-title-row"},
								React.createElement("span", {className:"dshdr-health-title"}, t("cookieTitle")),
								sample ? React.createElement("span", {className:"dshdr-cookie-badge", "data-tone": status === "near" ? "warn" : status === "exceeded" ? "error" : "ok"}, t(statusKey)) : null),
							React.createElement("span", {className:"dshdr-set-hint"}, t("cookieHint"))),
						React.createElement("span", {className:"dshdr-health-tail"},
							!effectiveOpen && sample
								? React.createElement("progress", {
									className: "dshdr-health-mini",
									"data-tone": status === "near" ? "warn" : status === "exceeded" ? "error" : "ok",
									max: health.limitBytes,
									value: sample.estimatedBytes > 0
										? Math.max(Math.min(sample.estimatedBytes, health.limitBytes), health.limitBytes * 0.08)
										: 0,
									"aria-label": t("cookieUsed"),
								})
								: null,
							React.createElement("span", {className:"dshdr-health-summary"},
								sample ? (sample.estimatedBytes / 1024).toFixed(2) + " / 16 KB" : t("cookieNoSample")),
							React.createElement("span", {className:"dshdr-health-chevron", "aria-hidden":"true"}, ChevronGlyph(effectiveOpen, 14)))),
					effectiveOpen ? React.createElement("div", {id:"dshdr-cookie-detail", className:"dshdr-cookie-detail"},
						status === "exceeded" ? React.createElement("p", {role:"alert"}, t("cookieManual")) : null,
						React.createElement("div", {className:"dshdr-cookie-body"},
						// 第一层：一眼看到「用了多少、占几成」
						React.createElement("div", {className:"dshdr-cookie-headline"},
							React.createElement("span", {className:"dshdr-cookie-usage"}, t("cookieUsed") + ": " + usageLine),
							React.createElement("span", {className:"dshdr-cookie-limit"}, t("cookieLimit") + ": 16 KB (16384 bytes)")),
						sample ? React.createElement("progress", {max: health.limitBytes, value: Math.min(sample.estimatedBytes, health.limitBytes), "aria-label": t("cookieUsed")}) : null,
						// 第二层：三条关键事实并排，不再一行一条
						React.createElement("div", {className:"dshdr-cookie-facts"},
							React.createElement("span", {className:"dshdr-cookie-fact"}, React.createElement("span", {className:"dshdr-cookie-fact-label"}, t("cookieCount") + ":"), React.createElement("span", {className:"dshdr-cookie-fact-value"}, sample ? String(sample.authCount) : t("cookieUnavailable"))),
							React.createElement("span", {className:"dshdr-cookie-fact"}, React.createElement("span", {className:"dshdr-cookie-fact-label"}, t("cookieChecked") + ":"), React.createElement("span", {className:"dshdr-cookie-fact-value"}, localDateTimeOf(health?.last?.checkedAt) || t("cookieNever"))),
							React.createElement("span", {className:"dshdr-cookie-fact"}, React.createElement("span", {className:"dshdr-cookie-fact-label"}, t("cookieSnapshot") + ":"), React.createElement("span", {className:"dshdr-cookie-fact-value"}, t(statusKey))),
						sample && sample.checkedAt !== health?.last?.checkedAt ? React.createElement("p", {className:"dshdr-cookie-note"}, t("cookieSnapshot") + ": " + (localDateTimeOf(sample.checkedAt) || t("cookieNever"))) : null,
						status === "unavailable" ? React.createElement("p", {role:"status", className:"dshdr-cookie-note"}, t("cookieError") + t(reasonKey) + " (" + String(health.last.errorCode) + ")") : null,
						// 第三层：选项每行一个开关，副标题紧随其后
						React.createElement("div", {className:"dshdr-cookie-options"},
							optionRow("authCookieBackup", t("cookieBackup"), t("cookieRisk") + " " + t("cookieBenefit"), health?.backup === true),
							optionRow("authCookieWarn", t("cookieWarn"), t("cookieWarnHint"), health?.warn !== false),
							optionRow("authCookiePrune", t("cookiePrune"), t("cookiePruneHint"), health?.prune === true)),
						health?.last?.cleanup?.performed === true ? React.createElement("p", {className:"dshdr-set-result", "data-tone":"ok"}, t("cookiePruned",{n:String(health.last.cleanup.removed)})) : null,
						health?.last?.cleanup?.enabled === true && health?.last?.cleanup?.performed === false ? React.createElement("p", {className:"dshdr-set-result", "data-tone":"warn"}, t("cookiePruneFailed")) : null,
						React.createElement("div", {className:"dshdr-cookie-actions"},
							React.createElement(OfficialButton ?? "button", {type:"button", variant:"ghost", className: OfficialButton ? undefined : "dshdr-btn", "data-variant":"ghost", disabled: busy || !health, onClick: () => save("checkAuthCookie","1")}, t("cookieRecheck"))),
						health?.checkPending ? React.createElement("p", {role:"status", className:"dshdr-cookie-note"}, t("cookiePending")) : null,
						React.createElement(AuthCookieWarning, {health}),
						error ? React.createElement("p", {role:"alert", className:"dshdr-cookie-note"}, error) : null,
						// 长说明折叠：默认不占视线，需要时展开
						React.createElement("details", {className:"dshdr-cookie-notes-fold"},
							React.createElement("summary", null, t("cookieNotesTitle")),
							React.createElement("p", {className:"dshdr-cookie-note"}, t("cookieLocked")),
							React.createElement("p", {className:"dshdr-cookie-note"}, t("cookieEstimate")))))) : null);
			}

			/**
			 * 重启历史的三块公共零件（2026-11-27 第三轮：明细搬进面板）。
			 *
			 * 数据只有一个来源：`/status` 的 `historyStats` + `historyItems`。
			 * 面板那条 5 秒轮询已经是唯一的轮询，历史绝不能再单发一条请求 ——
			 * 那会破坏「面板/设置只有一条轮询」的约束（测试用 timerDelays() 守着）。
			 */

			/** 摘要句：近 N 次中位 X 秒 · 最快 · 最慢。没有样本时返回空串。 */
			function historySummaryOf(stats) {
				if (stats === null || typeof stats !== "object" || !Number.isFinite(stats.medianMs)) return "";
				const vars = {
					n: String(stats.n),
					med: (stats.medianMs / 1000).toFixed(1),
					avg: (stats.avgMs / 1000).toFixed(1),
					min: (stats.minMs / 1000).toFixed(1),
					max: (stats.maxMs / 1000).toFixed(1),
				};
				if (stats.metric === "window" || stats.metric === "readyWait") {
					const raw = t("historyStatMetric", {
						...vars,
						metric: t(stats.metric === "window" ? "historyMetricWindow" : "historyMetricReadyWait"),
					});
					return stats.n === 1 ? raw.replace(/\brestarts\b/u, "restart") : raw;
				}
				const raw = t("historyStat", vars);
				return stats.n === 1 ? raw.replace(/\brestarts\b/u, "restart") : raw;
			}
			/** 设置页窄列短摘要：不带「最快/最慢」，避免折出两字孤尾（2026-12-25）。 */
			function historyCompactSummaryOf(stats) {
				if (stats === null || typeof stats !== "object" || !Number.isFinite(stats.medianMs) || !Number.isFinite(stats.avgMs)) return "";
				const vars = { n: String(stats.n), med: (stats.medianMs / 1000).toFixed(1), avg: (stats.avgMs / 1000).toFixed(1) };
				if (stats.metric === "window" || stats.metric === "readyWait") {
					const raw = t("historyStatMetricCompact", { ...vars, metric: t(stats.metric === "window" ? "historyMetricWindow" : "historyMetricReadyWait") });
					return stats.n === 1 ? raw.replace(/\brestarts\b/u, "restart") : raw;
				}
				const raw = t("historyStatCompact", vars);
				return stats.n === 1 ? raw.replace(/\brestarts\b/u, "restart") : raw;
			}

			/**
			 * 顶部状态格里的「上次重启」：最新一条记录的等就绪时长（28 秒 → 「28.0 秒」）。
			 * 没记录、或最新一条没记到等就绪时给「—」，不编一个数出来。
			 * @param {object[]} items - /status 的 historyItems（已按时间倒序）。
			 * @returns {string} 展示用的时长文本。
			 */
			/**
			 * 最新一条**真的重启过**的记录。
			 *
			 * 定时关闭也会写一条 op（result=ok、reason=stopped-by-schedule），
			 * 它没有「等就绪」这一段。若直接取 items[0]，关闭之后顶部会显示「—」、
			 * 下面那行「本次」整行消失 —— 看起来像重启数据丢了。按有没有等就绪来筛。
			 * @param {object[]} items - /status 的 historyItems（已按时间倒序）。
			 * @returns {object|null} 最新一条带等就绪时长的记录。
			 */
			function latestRestartOf(items) {
				if (!Array.isArray(items)) return null;
				for (const row of items) {
					if (row === null || typeof row !== "object") continue;
					if (row.result !== "ok" || row.reason === "stopped-by-schedule") continue;
					const hasWindow = typeof row.windowMs === "number" && Number.isFinite(row.windowMs) && row.windowMs >= 0;
					const hasReadyWait = typeof row.readyWaitMs === "number" && Number.isFinite(row.readyWaitMs) && row.readyWaitMs >= 0;
					if (hasWindow || hasReadyWait) return row;
				}
				return null;
			}

			/**
			 * 一次重启的「用时」：窗口关闭到窗口重新出现（2026-11-30）。
			 *
			 * 这才是用户嘴里的「重启时间」——之前拿 readyWait（拉起→双回执）当它，
			 * 于是顶部 32.2 秒、回执「停机 21 秒」、明细 41.3 秒三个数互相打架。
			 * 老记录没有 windowMs，退回 readyWaitMs 并由调用方标「约」。
			 * @param {object} row - 一条历史记录 / op 摘要。
			 * @returns {number|null} 毫秒；两个字段都没有时 null。
			 */
			function restartDurationOf(row) {
				if (row === null || typeof row !== "object") return null;
				if (typeof row.windowMs === "number" && Number.isFinite(row.windowMs) && row.windowMs >= 0) return row.windowMs;
				if (typeof row.readyWaitMs === "number" && Number.isFinite(row.readyWaitMs) && row.readyWaitMs >= 0) return row.readyWaitMs;
				return null;
			}

			function metricDurationOf(row, metric) {
				if (row === null || typeof row !== "object") return null;
				if (metric === "window") {
					return typeof row.windowMs === "number" && Number.isFinite(row.windowMs) && row.windowMs >= 0 ? row.windowMs : null;
				}
				if (metric === "readyWait") {
					return typeof row.readyWaitMs === "number" && Number.isFinite(row.readyWaitMs) && row.readyWaitMs >= 0 ? row.readyWaitMs : null;
				}
				return restartDurationOf(row);
			}

			function lastRunReadyText(items) {
				const latest = latestRestartOf(items);
				const ms = restartDurationOf(latest);
				if (ms === null) return "—";
				return t("secondsValue", { sec: (ms / 1000).toFixed(1) });
			}

			/**
			 * 「本次 vs 中位」：仅按同一指标口径且最新成功重启具有该指标时才比较，避免 window 与 readyWait 跨指标比较。
			 */
			function historyThisRunOf(items, stats) {
				const latest = latestRestartOf(items);
				if (latest === null) return "";
				if (stats === null || typeof stats !== "object" || !Number.isFinite(stats.medianMs) || stats.n < 3) return "";
				const metric = stats.metric === "window" || stats.metric === "readyWait" ? stats.metric : null;
				const curRaw = metric !== null ? metricDurationOf(latest, metric) : restartDurationOf(latest);
				if (curRaw === null) return "";
				const curText = (curRaw / 1000).toFixed(1);
				const medText = (stats.medianMs / 1000).toFixed(1);
				const diffNum = Number(Math.abs(Number(curText) - Number(medText)).toFixed(1));
				if (diffNum === 0) return t("historyThisRun", { cur: curText }) + " · " + t("historySameAsMedian");
				return t("historyThisRun", { cur: curText }) + " · "
					+ (Number(curText) < Number(medText) ? t("historyFaster", { d: diffNum.toFixed(1) }) : t("historySlower", { d: diffNum.toFixed(1) }));
			}

			/**
			 * 耗时趋势（统一口径）：左→右由旧到新，柱高与摘要使用同一 `stats.metric` 且仅统计成功重启。
			 * 非 ok、定时关闭或缺失当前指标的条目保留空位（`ratio: null`），真数值 `0` 保留 6% 最小高度。
			 */
			function historyShortDeltaOf(row, stats) {
				if (row === null || row === undefined || typeof row !== "object") return null;
				if (row.reason === "stopped-by-schedule" || row.result !== "ok") return null;
				if (stats === null || typeof stats !== "object" || !Number.isFinite(stats.medianMs) || stats.n < 3) return null;
				const metric = stats.metric === "window" || stats.metric === "readyWait" ? stats.metric : null;
				const curRaw = metric !== null ? metricDurationOf(row, metric) : restartDurationOf(row);
				if (curRaw === null) return null;
				const curText = (curRaw / 1000).toFixed(1);
				const medText = (stats.medianMs / 1000).toFixed(1);
				const diff = Number((Number(curText) - Number(medText)).toFixed(1));
				if (Math.abs(diff) < 0.1) return { text: t("deltaSameShort"), tone: "same" };
				return diff < 0
					? { text: t("deltaFastShort", { d: Math.abs(diff).toFixed(1) }), tone: "fast" }
					: { text: t("deltaSlowShort", { d: diff.toFixed(1) }), tone: "slow" };
			}

			function historyRowKeyOf(row, index) {
				return (typeof row?.id === "string" && row.id !== "") ? row.id : (String(row?.at ?? "") + "-" + String(index));
			}

			function historyTrendOf(items, stats) {
				if (!Array.isArray(items) || items.length < 3) return null;
				if (stats === null || typeof stats !== "object" || !Number.isFinite(stats.maxMs) || stats.maxMs < 0) return null;
				const metric = stats.metric === "window" || stats.metric === "readyWait" ? stats.metric : null;
				if (Number.isFinite(stats.n) && stats.n < 3) return null;
				const entries = items.slice().reverse().map((row, index, all) => {
					const safe = row !== null && typeof row === "object" ? row : {};
					const sourceIndex = all.length - 1 - index;
					const isShutdown = safe.reason === "stopped-by-schedule";
					const isValidOk = safe.result === "ok" && !isShutdown;
					const ready = !isValidOk ? null : (metric !== null ? metricDurationOf(safe, metric) : restartDurationOf(safe));
					const tone = isShutdown ? "warn" : safe.result === "ok" ? "ok" : safe.result === "failed" ? "error" : "warn";
					const isSlow = isValidOk && ready !== null && Number.isFinite(stats.medianMs) && ready > stats.medianMs;
					return {
						at: typeof safe.at === "string" ? safe.at : "",
						ms: ready,
						tone,
						speed: isSlow ? "slow" : "fast",
						latest: index === all.length - 1,
						sourceIndex,
						rowKey: historyRowKeyOf(safe, sourceIndex),
					};
				});
				const validValues = entries.map((entry) => entry.ms).filter((value) => value !== null);
				if (validValues.length < 3) return null;
				const scaleMax = metric !== null ? stats.maxMs : Math.max(0, ...validValues);
				if (!Number.isFinite(scaleMax) || scaleMax < 0) return null;
				const bars = entries.map((entry) => ({
					...entry,
					// 最短也留 6%：真 0ms 样本不是缺失，缺样本的 null 才留空位；全 0ms 时避免除零与 NaN。
					ratio: entry.ms === null ? null : (scaleMax > 0 ? Math.max(0.06, Math.min(1, entry.ms / scaleMax)) : 0.06),
				}));
				const medianRatio = Number.isFinite(stats.medianMs) && scaleMax > 0
					? Math.max(0.06, Math.min(1, stats.medianMs / scaleMax))
					: null;
				return {bars, scaleMax, medianRatio};
			}

			/**
			 * 趋势柱列：带 Y 轴刻度、中位虚线标签与 X 轴起止时间；点击任意柱切换右侧拆解。
			 */
			function HistoryTrend({items, stats, activeRowKey, onSelectBar}) {
				const trend = historyTrendOf(items, stats);
				if (trend === null) return null;
				const trendLabelKey = stats?.metric === "window"
					? "historyTrendWindowLabel"
					: (stats?.metric === "readyWait" ? "historyTrendReadyLabel" : "historyTrendLabel");
				const rangeText = Number.isFinite(stats?.minMs) && Number.isFinite(stats?.maxMs)
					? t("historyTrendRange", { min: (stats.minMs / 1000).toFixed(1), max: (stats.maxMs / 1000).toFixed(1) })
					: "";
				const interactive = typeof onSelectBar === "function";
				const maxLabel = (trend.scaleMax / 1000).toFixed(1) + "s";
				const midLabel = (trend.scaleMax / 2000).toFixed(1) + "s";
				const oldestWhen = relativeDateTimeOf(trend.bars[0]?.at ?? "").replace(/:\d{2}$/u, "");
				const newestWhen = relativeDateTimeOf(trend.bars[trend.bars.length - 1]?.at ?? "").replace(/:\d{2}$/u, "");
				return React.createElement("div", {className:"dshdr-trend-pane"},
					React.createElement("div", {className:"dshdr-trend-head"},
						React.createElement("span", {className:"dshdr-trend-label-wrap"},
							React.createElement("span", {className:"dshdr-trend-label"}, t(trendLabelKey)),
							rangeText !== "" ? React.createElement("span", {className:"dshdr-trend-range"}, rangeText) : null),
						interactive ? React.createElement("span", {className:"dshdr-trend-tip"}, t("trendClickHint")) : null),
					React.createElement("div", {className:"dshdr-trend-chart"},
						React.createElement("div", {className:"dshdr-trend-yaxis", "aria-hidden":"true"},
							React.createElement("span", null, maxLabel),
							React.createElement("span", null, midLabel),
							React.createElement("span", null, "0s")),
						React.createElement("div", {className:"dshdr-trend-body"},
							React.createElement("div", {className:"dshdr-trend-wrap"},
								React.createElement("span", {className:"dshdr-trend-gridline", style:{top:"0%"}, "aria-hidden":"true"}),
								React.createElement("span", {className:"dshdr-trend-gridline", style:{top:"50%"}, "aria-hidden":"true"}),
								React.createElement("span", {className:"dshdr-trend-gridline", "data-pos":"bottom", style:{bottom:"0%"}, "aria-hidden":"true"}),
								trend.medianRatio !== null ? React.createElement("span", {
									className: "dshdr-trend-median",
									style: { bottom: `${Number((trend.medianRatio * 100).toFixed(2))}%` },
									title: t("historyMedianLine", { sec: (stats.medianMs / 1000).toFixed(1) }),
									"aria-hidden": "true",
								}, React.createElement("span", {className:"dshdr-trend-median-label"}, t("historyMedianLine", { sec: (stats.medianMs / 1000).toFixed(1) }))) : null,
								React.createElement("div", {className:"dshdr-trend"},
									trend.bars.map((bar, index) => {
										const when = localDateTimeOf(bar.at) || bar.at || "—";
										if (bar.ratio === null) {
											return React.createElement("span", {
												key: `gap-${index}`,
												className: "dshdr-trend-gap",
												title: t("historyTrendEmptyBar", {when}),
											});
										}
										const isActive = activeRowKey !== null && activeRowKey !== undefined && activeRowKey !== ""
											? bar.rowKey === activeRowKey
											: bar.latest;
										return React.createElement("span", {
											key: `bar-${index}`,
											className: "dshdr-trend-bar",
											"data-tone": bar.tone,
											"data-speed": bar.speed,
											"data-val": (bar.ms / 1000).toFixed(1),
											...(bar.latest ? {"data-latest": "1"} : {}),
											...(isActive ? {"data-active": "1"} : {}),
											...(interactive ? {
												role: "button",
												tabIndex: 0,
												"aria-pressed": isActive,
												"aria-label": t("historyTrendBar", {when, sec: (bar.ms / 1000).toFixed(1)}),
												onClick: () => onSelectBar(bar.rowKey),
												onKeyDown: (ev) => {
													if (ev.key === "Enter" || ev.key === " ") {
														ev.preventDefault();
														onSelectBar(bar.rowKey);
													}
												},
											} : {}),
											style: {height: `${Number((bar.ratio * 100).toFixed(2))}%`},
											title: t("historyTrendBar", {when, sec: (bar.ms / 1000).toFixed(1)}),
										});
									}))),
							React.createElement("div", {className:"dshdr-trend-xaxis", "aria-hidden":"true"},
								React.createElement("span", null, oldestWhen),
								React.createElement("span", null, newestWhen)))));
			}

			function historyResultLabelOf(row) {
				if (row?.reason === "stopped-by-schedule") return t("historyResultShutdown");
				if (row?.result === "ok") return t("historyResultOk");
				if (row?.result === "failed") return t("historyResultFailed");
				if (row?.result === "unknown") return t("historyResultUnknown");
				return String(row?.result ?? "");
			}

			/** 明细表：一行一次重启。点击任意行切换上方右侧阶段拆解，表格本身不撑开、不挤掉页脚。 */
			function HistoryRows(items, stats, activeKey, onSelectRow) {
				const metric = stats?.metric === "window" || stats?.metric === "readyWait" ? stats.metric : null;
				const colKey = metric === "window" ? "historyColWindow" : (metric === "readyWait" ? "historyColReadyCol" : "historyColDuration");
				const allItems = Array.isArray(items) ? items : [];
				const validMsList = allItems.map((r) => (r?.reason === "stopped-by-schedule" || r?.result !== "ok") ? null : (metric !== null ? metricDurationOf(r, metric) : restartDurationOf(r))).filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0);
				const scaleMax = (metric !== null && Number.isFinite(stats?.maxMs) && stats.maxMs > 0) ? stats.maxMs : Math.max(0, ...validMsList);
				const rows = allItems.map((row, index) => {
					const rowKey = historyRowKeyOf(row, index);
					const isActive = activeKey === rowKey;
					const isShutdown = row?.reason === "stopped-by-schedule";
					const tone = isShutdown ? "warn" : row?.result === "ok" ? "ok" : row?.result === "failed" ? "error" : "warn";
					const ms = isShutdown ? null : (metric !== null ? metricDurationOf(row, metric) : restartDurationOf(row));
					const isSlow = !isShutdown && row?.result === "ok" && ms !== null && Number.isFinite(stats?.medianMs) && ms > stats.medianMs;
					const reasonNote = (!isShutdown && (row?.result === "failed" || row?.result === "unknown") && typeof row?.reason === "string" && row.reason !== "")
						? row.reason : "";
					const fullWhen = localDateTimeOf(row.at) || String(row.at ?? "").slice(0, 16);
					const shortWhen = relativeDateTimeOf(row.at) || fullWhen;
					const durationText = (() => {
						if (ms === null) return "—";
						const approx = metric === null && !Number.isFinite(row?.windowMs) ? t("approxMark") : "";
						return approx + t("secondsValue", {sec: (ms / 1000).toFixed(1)});
					})();
					const barPct = ms !== null && scaleMax > 0 ? Math.max(6, Math.min(100, Math.round((ms / scaleMax) * 100))) : 0;
					const deltaShort = historyShortDeltaOf(row, stats);
					const cells = [
						React.createElement("span", {className:"dshdr-history-at", title: fullWhen},
							shortWhen,
							reasonNote !== "" ? React.createElement("span", {className:"dshdr-history-reason", title: reasonNote}, "· " + reasonNote) : null),
						React.createElement("span", {className:"dshdr-history-total"},
							ms !== null && scaleMax > 0 ? React.createElement("span", {className:"dshdr-hrow-mini", "aria-hidden":"true"},
								React.createElement("span", {className:"dshdr-hrow-mini-fill", "data-speed": isSlow ? "slow" : "fast", style:{width: `${barPct}%`}})) : null,
							React.createElement("span", null, durationText)),
						React.createElement("span", {className:"dshdr-history-delta", "data-delta": deltaShort ? deltaShort.tone : undefined}, deltaShort ? deltaShort.text : "—"),
						React.createElement("span", {className:"dshdr-history-result", "data-tone": tone, title: reasonNote !== "" ? reasonNote : undefined},
							React.createElement("span", {className:"dshdr-history-result-dot", "aria-hidden":"true"}),
							historyResultLabelOf(row)),
					];
					if (typeof onSelectRow !== "function") {
						return React.createElement("div", {
							className: "dshdr-history-row",
							"data-active": isActive ? "1" : undefined,
							key: rowKey,
						}, ...cells);
					}
					return React.createElement("button", {
						type: "button",
						className: "dshdr-history-row dshdr-history-row-btn",
						"data-active": isActive ? "1" : "0",
						"aria-pressed": isActive,
						key: rowKey,
						onClick: () => onSelectRow(rowKey),
					}, ...cells);
				});
				return React.createElement(React.Fragment, null,
					React.createElement("div", {className:"dshdr-history-row dshdr-history-head"},
						React.createElement("span", {className:"dshdr-history-at"}, t("historyColWhen")),
						React.createElement("span", {className:"dshdr-history-total"}, t(colKey)),
						React.createElement("span", {className:"dshdr-history-delta"}, t("historyColDelta")),
						React.createElement("span", {className:"dshdr-history-result"}, t("historyColResult"))),
					...rows);
			}

			function RestartHistoryCard({history, stageLine, diag, onCopyDiag}) {
				const [selectedKey, setSelectedKey] = React.useState(null);
				const stats = history?.stats ?? null;
				const items = Array.isArray(history?.items) ? history.items : [];
				if (stats === null && items.length === 0) return null;
				const summary = historySummaryOf(stats);
				const trendData = historyTrendOf(items, stats);
				const activeIndex = selectedKey !== null
					? Math.max(0, items.findIndex((r, i) => historyRowKeyOf(r, i) === selectedKey))
					: 0;
				const activeRow = items[activeIndex] ?? null;
				const activeKey = activeRow !== null ? historyRowKeyOf(activeRow, activeIndex) : null;
				const latestRow = items[0] ?? null;
				const metric = stats?.metric === "window" || stats?.metric === "readyWait" ? stats.metric : null;
				const activeMs = activeRow !== null && activeRow.result === "ok" && activeRow.reason !== "stopped-by-schedule"
					? (metric !== null ? metricDurationOf(activeRow, metric) : restartDurationOf(activeRow))
					: null;
				const latestMs = latestRow !== null && latestRow.result === "ok" && latestRow.reason !== "stopped-by-schedule"
					? (metric !== null ? metricDurationOf(latestRow, metric) : restartDurationOf(latestRow))
					: null;
				// 按界面一位小数展示值做差，避免出现「27.0s vs 23.5s 却写快 3.4s」的算术错位。
				const winDiffMs = activeIndex > 0 && activeMs !== null && latestMs !== null
					? Math.round((Number((activeMs / 1000).toFixed(1)) - Number((latestMs / 1000).toFixed(1))) * 1000)
					: null;
				const activeDelta = historyShortDeltaOf(activeRow, stats);
				const thisRun = activeIndex === 0 ? historyThisRunOf(items, stats) : "";
				const activeWhen = activeRow !== null ? (relativeDateTimeOf(activeRow.at) || localDateTimeOf(activeRow.at) || String(activeRow.at ?? "").slice(0, 16)) : "";
				const activeSub = thisRun !== ""
					? thisRun
					: (activeMs !== null
						? t("secondsValue", { sec: (activeMs / 1000).toFixed(1) }) + (activeDelta !== null ? " · " + activeDelta.text : "")
						: historyResultLabelOf(activeRow));
				const shortcutKeys = formatShortcut("Cmd+Shift+R", "Ctrl+Shift+R");
				const hasInsightStages = activeRow !== null && stageBreakdownOf(activeRow.stages) !== null;
				const showSingleInsight = trendData === null;
				return React.createElement("div", {className:"dshdr-panel-history-card"},
					React.createElement("div", {className:"dshdr-history-card-head"},
						React.createElement("h3", {className:"dshdr-history-card-title"}, t("historyTitle")),
						summary !== "" ? React.createElement("span", {className:"dshdr-history-card-summary"}, summary) : null),
					React.createElement("div", {className:"dshdr-history-insight", "data-single": showSingleInsight ? "1" : undefined},
						React.createElement(HistoryTrend, {items, stats, activeRowKey: activeKey, onSelectBar: setSelectedKey}),
						activeRow !== null ? React.createElement(StageBar, {
							stages: activeRow.stages,
							compareStages: activeIndex > 0 ? latestRow?.stages : null,
							latestRun: activeIndex === 0,
							winDiffMs,
							headerMeta: {
								when: activeWhen,
								badge: activeIndex === 0 ? t("historyRowLatest") : t("historyRowHistory"),
								sub: activeSub,
							},
							fallbackSummary: !hasInsightStages && activeIndex === 0 && stageLine ? stageLine : undefined,
						}) : null),
					React.createElement("div", {className:"dshdr-history-list"}, HistoryRows(items, stats, activeKey, setSelectedKey)),
					React.createElement("div", {className:"dshdr-history-footer"},
						React.createElement("div", {className:"dshdr-history-footer-copy"},
							React.createElement("p", {className:"dshdr-history-note"}, t("historyHint")),
							React.createElement("p", {className:"dshdr-history-note"}, t("panelShortcutHint", { keys: shortcutKeys }))),
						typeof onCopyDiag === "function" ? React.createElement("button", {
							type: "button",
							className: "dshdr-btn dshdr-panel-diag-btn",
							"data-variant": "outline",
							disabled: diag?.busy === true,
							onClick: onCopyDiag,
						}, diag?.busy === true ? t("diagBusy") : (diag?.message !== "" && diag?.message !== undefined ? diag.message : t("diagCopy"))) : null));
			}

			/**
			 * 设置页那一行（2026-11-27 第三轮）：摘要 + 「在重启面板显示历史」开关。
			 *
			 * 开关只管显示，不影响统计 —— 上一轮被理解成「统计开关」，所以提示里写明。
			 * 纯本地偏好，默认开；面板下一次轮询（≤5 秒）就会跟上。
			 * @returns {object} React 元素。
			 */
			function RestartHistory() {
				const onPair = React.useState(historyPanelVisible);
				const on = onPair[0];
				const setOn = onPair[1];
				const statsPair = React.useState(null);
				const stats = statsPair[0];
				const setStats = statsPair[1];
				const itemsPair = React.useState([]);
				const items = itemsPair[0];
				const setItems = itemsPair[1];
				const countPair = React.useState(0);
				const count = countPair[0];
				const setCount = countPair[1];
				React.useEffect(() => {
					let live = true;
					fetchStatus().then((status) => {
						if (!live) return;
						setStats(status.historyStats ?? null);
						const list = Array.isArray(status.historyItems) ? status.historyItems : [];
						setItems(list);
						setCount(typeof status.historyCount === "number" ? status.historyCount : list.length);
					});
					return () => { live = false; };
				}, []);
				const toggle = (next) => {
					const value = next === true;
					setOn(value);
					setHistoryPanelVisible(value);
				};
				const control = OfficialSwitch
					? React.createElement(OfficialSwitch, {checked: on, onChange: toggle, label: t("historyPanelLabel")})
					: React.createElement("input", {type:"checkbox", checked: on, "aria-label": t("historyPanelLabel"), onChange: event => toggle(event.target.checked)});
				const summary = historyCompactSummaryOf(stats);
				const emptySummary = count > 0 ? t("historyNoValidSamples", { n: count }) : t("historyEmpty");
				const previewItems = items.slice(0, 3);
				const metric = stats?.metric === "window" || stats?.metric === "readyWait" ? stats.metric : null;
				return React.createElement("div", {className:"dshdr-history-set-card"},
					React.createElement("div", {className:"dshdr-set-row"},
						React.createElement("span", {className:"dshdr-set-text"},
							React.createElement("span", {className:"dshdr-set-label"}, t("historyTitle")),
							React.createElement("span", {className:"dshdr-set-hint"}, summary === "" ? emptySummary : summary),
							React.createElement("span", {className:"dshdr-set-hint"}, t("historyPanelHint"))),
						React.createElement("span", {className:"dshdr-set-actions"},
							React.createElement("button", {
								type: "button",
								className: "dshdr-history-open-btn",
								onClick: () => { try { openPanelByLayout(); } catch { /* 面板入口不可用时忽略 */ } },
							}, t("historyOpenPanel")),
							control)),
					previewItems.length > 0 ? React.createElement("div", {className:"dshdr-history-preview"},
						React.createElement("p", {className:"dshdr-history-preview-title"}, t("historyRecentTitle")),
						...previewItems.map((row, idx) => {
							const isOk = row?.result === "ok" && row?.reason !== "stopped-by-schedule";
							const ms = isOk ? (metric !== null ? metricDurationOf(row, metric) : restartDurationOf(row)) : null;
							const when = relativeDateTimeOf(row?.at) || localDateTimeOf(row?.at) || String(row?.at ?? "").slice(0, 16) || "—";
							const delta = historyShortDeltaOf(row, stats);
							const tone = row?.result === "ok" ? "ok" : (row?.result === "failed" ? "error" : "warn");
							return React.createElement("div", {key: historyRowKeyOf(row, idx), className:"dshdr-history-preview-row"},
								React.createElement("span", {className:"dshdr-history-preview-at"}, when),
								React.createElement("span", {className:"dshdr-history-preview-dur"}, ms !== null ? t("secondsValue", { sec: (ms / 1000).toFixed(1) }) : "—"),
								delta !== null ? React.createElement("span", {className:"dshdr-fact-pill", "data-delta": delta.tone}, delta.text) : null,
								React.createElement("span", {className:"dshdr-history-preview-res"},
									React.createElement("span", {className:"dshdr-history-result-dot", "data-tone": tone, "aria-hidden":"true"}),
									historyResultLabelOf(row)));
						})) : null);
			}

			function HideContactRow() {
				const countPair = React.useState(0);
				const bump = countPair[1];
				// 2026-11-15 C1：宿主权威对齐时通知已挂载的反馈行重渲染（菜单由 hider 直接同步）。
				Prefs.setHideContactRowBump(() => bump((n) => n + 1));
				const [saveError, setSaveError] = React.useState("");
				const on = Prefs.isHideContactOn();
				/**
				 * 拨一下开关：官方 Switch 给布尔值，万一将来给别的形状，就按「切换」理解。
				 * @param {unknown} next - 座位传来的新值。
				 */
				const toggle = (next) => {
					Prefs.setHideContact(typeof next === "boolean" ? next : !on).then((result) => {
						if (result.current === false) return;
						if (result.ok) {
							setSaveError("");
							bump((n) => n + 1);
							return;
						}
						setSaveError(t("localSaveFailed") + result.error);
						bump((n) => n + 1);
						Prefs.reconcileHideContact(result.seq).then((reconciled) => {
							if (reconciled.applied) bump((n) => n + 1);
						}).catch(() => {});
					});
				};
				const label = t("hideContactLabel");
				const control = OfficialSwitch !== null
					? React.createElement(OfficialSwitch, {
						checked: on,
						onChange: toggle,
						label: label,
					})
					: React.createElement("input", {
						type: "checkbox",
						checked: on,
						"aria-label": label,
						onChange: (event) => { toggle(event.target.checked); },
					});
				return React.createElement("div", { className: "dshdr-set-row" },
					React.createElement("span", { className: "dshdr-set-text" },
						React.createElement("span", { className: "dshdr-set-label" }, label),
						React.createElement("span", { className: "dshdr-set-hint", "aria-live": "polite" },
							on ? t("hideContactOn") : t("hideContactOff")),
						saveError !== "" ? React.createElement("span", { className: "dshdr-set-hint", role: "alert" }, saveError) : null),
					React.createElement("span", { className: "dshdr-set-actions" }, control));
			}

			/**
			 * 2026-12-19：「隐藏右下角的 NodeJS 诊断按钮」那一行 —— 与 HideContactRow 同一套开关写法。
			 * @returns {object} React 元素。
			 */
			function HideInspectorRow() {
				const countPair = React.useState(0);
				const bump = countPair[1];
				Prefs.setHideInspectorRowBump(() => bump((n) => n + 1));
				const [saveError, setSaveError] = React.useState("");
				const on = Prefs.isHideInspectorOn();
				const toggle = (next) => {
					Prefs.setHideNodeInspector(typeof next === "boolean" ? next : !on).then((result) => {
						if (result.current === false) return;
						if (result.ok) {
							setSaveError("");
							bump((n) => n + 1);
							return;
						}
						setSaveError(t("localSaveFailed") + result.error);
						bump((n) => n + 1);
						Prefs.reconcileHideNodeInspector(result.seq).then((reconciled) => {
							if (reconciled.applied) bump((n) => n + 1);
						}).catch(() => {});
					});
				};
				const label = t("hideInspectorLabel");
				const control = OfficialSwitch !== null
					? React.createElement(OfficialSwitch, {
						checked: on,
						onChange: toggle,
						label: label,
					})
					: React.createElement("input", {
						type: "checkbox",
						checked: on,
						"aria-label": label,
						onChange: (event) => { toggle(event.target.checked); },
					});
				return React.createElement("div", { className: "dshdr-set-row" },
					React.createElement("span", { className: "dshdr-set-text" },
						React.createElement("span", { className: "dshdr-set-label" }, label),
						React.createElement("span", { className: "dshdr-set-hint", "aria-live": "polite" },
							on ? t("hideInspectorOn", { shortcut: formatShortcut("Cmd+Option+I", "Ctrl+Shift+I") }) : t("hideInspectorOff")),
						saveError !== "" ? React.createElement("span", { className: "dshdr-set-hint", role: "alert" }, saveError) : null),
					React.createElement("span", { className: "dshdr-set-actions" }, control));
			}

			/**
			 * 2026-12-25：「忽略后台隐藏子代理（如记忆整理）」开关 —— 存宿主设置文件，
			 * 与守卫、等空闲、定时、interrupted 清单共用同一开关。
			 * @returns {object} React 元素。
			 */
			function IgnoreSubagentsRow(props) {
				const hostValue = props?.hostValue;
				const lastHostRef = React.useRef(undefined);
				const [on, setOn] = React.useState(null);
				const [supported, setSupported] = React.useState(false);
				const [busy, setBusy] = React.useState(true);
				const [saveError, setSaveError] = React.useState("");
				const seqRef = React.useRef(0);
				React.useEffect(() => {
					let mounted = true;
					fetchStatus().then((status) => {
						if (!mounted) return;
						if (status.statusAvailable !== true || typeof status.ignoreSubagents !== "boolean") {
							setSupported(false);
							setSaveError(status.statusAvailable === true ? t("hostTooOld") : (status.statusError || t("statusUnavailable")));
							setBusy(false);
							return;
						}
						lastHostRef.current = status.ignoreSubagents;
						setOn(status.ignoreSubagents);
						setSupported(true);
						setSaveError("");
						setBusy(false);
					});
					return () => { mounted = false; };
				}, []);
				React.useEffect(() => {
					if (typeof hostValue !== "boolean" || busy) return;
					if (lastHostRef.current === hostValue) return;
					lastHostRef.current = hostValue;
					setOn(hostValue);
					setSupported(true);
					setSaveError("");
				}, [hostValue, busy]);
				const toggle = async (next) => {
					if (!supported || busy) return;
					const target = typeof next === "boolean" ? next : on !== true;
					const seq = ++seqRef.current;
					setBusy(true);
					setSaveError("");
					invalidateStatusCache();
					try {
						const body = await savePreference("ignoreSubagents=" + (target ? "1" : "0"));
						if (seq !== seqRef.current) return;
						if (body.ok === false) throw new Error(body.error || t("localSaveFailed"));
						if (body.reconciled) {
							if (body.status?.statusAvailable === true && typeof body.status.ignoreSubagents === "boolean") setOn(body.status.ignoreSubagents);
							setSaveError(body.error);
							return;
						}
						setOn(typeof body.ignoreSubagents === "boolean" ? body.ignoreSubagents : target);
					} catch (cause) {
						if (seq !== seqRef.current) return;
						setSaveError(t("localSaveFailed") + String(cause?.message ?? cause));
					} finally {
						if (seq === seqRef.current) setBusy(false);
					}
				};
				const label = t("ignoreSubagentsLabel");
				const checked = on === true;
				const hintText = on === null
					? (saveError !== "" ? "" : t("loading"))
					: (checked ? t("ignoreSubagentsOn") : t("ignoreSubagentsOff"));
				const control = OfficialSwitch !== null
					? React.createElement(OfficialSwitch, {
						checked,
						disabled: !supported || busy,
						onChange: toggle,
						label: label,
					})
					: React.createElement("input", {
						type: "checkbox",
						checked,
						disabled: !supported || busy,
						"aria-label": label,
						onChange: (event) => { void toggle(event.target.checked); },
					});
				return React.createElement("div", { className: "dshdr-set-row", "data-setting": "ignoreSubagents" },
					React.createElement("span", { className: "dshdr-set-text" },
						React.createElement("span", { className: "dshdr-set-label" }, label),
						hintText !== "" ? React.createElement("span", { className: "dshdr-set-hint", "aria-live": "polite" }, hintText) : null,
						saveError !== "" ? React.createElement("span", { className: "dshdr-set-hint", "data-tone": "error", role: "alert" }, saveError) : null),
					React.createElement("span", { className: "dshdr-set-actions" }, control));
			}

			/**
			 * 是否弹出重启状态与完成轻提示（默认开启，存宿主设置文件）。
			 * @param {{ hostValue?: boolean }} props - 可选的宿主同步值。
			 * @returns {object} React 元素。
			 */
			function ShowToastsRow(props) {
				const hostValue = props?.hostValue;
				const lastHostRef = React.useRef(undefined);
				const [on, setOn] = React.useState(null);
				const [supported, setSupported] = React.useState(false);
				const [busy, setBusy] = React.useState(true);
				const [saveError, setSaveError] = React.useState("");
				const seqRef = React.useRef(0);
				React.useEffect(() => {
					let mounted = true;
					fetchStatus().then((status) => {
						if (!mounted) return;
						if (status.statusAvailable !== true || typeof status.showToasts !== "boolean") {
							setSupported(false);
							setSaveError(status.statusAvailable === true ? t("hostTooOld") : (status.statusError || t("statusUnavailable")));
							setBusy(false);
							return;
						}
						lastHostRef.current = status.showToasts;
						restartStore.setShowToasts?.(status.showToasts);
						setOn(status.showToasts);
						setSupported(true);
						setSaveError("");
						setBusy(false);
					});
					return () => { mounted = false; };
				}, []);
				React.useEffect(() => {
					if (typeof hostValue !== "boolean" || busy) return;
					if (lastHostRef.current === hostValue) return;
					lastHostRef.current = hostValue;
					restartStore.setShowToasts?.(hostValue);
					setOn(hostValue);
					setSupported(true);
					setSaveError("");
				}, [hostValue, busy]);
				const toggle = async (next) => {
					if (!supported || busy) return;
					const target = typeof next === "boolean" ? next : on !== true;
					const seq = ++seqRef.current;
					setBusy(true);
					setSaveError("");
					invalidateStatusCache();
					try {
						const body = await savePreference("showToasts=" + (target ? "1" : "0"));
						if (seq !== seqRef.current) return;
						if (body.ok === false) throw new Error(body.error || t("localSaveFailed"));
						if (body.reconciled) {
							if (body.status?.statusAvailable === true && typeof body.status.showToasts === "boolean") {
								restartStore.setShowToasts?.(body.status.showToasts);
								setOn(body.status.showToasts);
							}
							setSaveError(body.error);
							return;
						}
						const resolved = typeof body.showToasts === "boolean" ? body.showToasts : target;
						lastHostRef.current = resolved;
						restartStore.setShowToasts?.(resolved);
						setOn(resolved);
					} catch (cause) {
						if (seq !== seqRef.current) return;
						setSaveError(t("localSaveFailed") + String(cause?.message ?? cause));
					} finally {
						if (seq === seqRef.current) setBusy(false);
					}
				};
				const label = t("showToastsLabel");
				const checked = on === true;
				const hintText = on === null
					? (saveError !== "" ? "" : t("loading"))
					: (checked ? t("showToastsOn") : t("showToastsOff"));
				const control = OfficialSwitch !== null
					? React.createElement(OfficialSwitch, {
						checked,
						disabled: !supported || busy,
						onChange: toggle,
						label: label,
					})
					: React.createElement("input", {
						type: "checkbox",
						checked,
						disabled: !supported || busy,
						"aria-label": label,
						onChange: (event) => { void toggle(event.target.checked); },
					});
				return React.createElement("div", { className: "dshdr-set-row", "data-setting": "showToasts" },
					React.createElement("span", { className: "dshdr-set-text" },
						React.createElement("span", { className: "dshdr-set-label" }, label),
						hintText !== "" ? React.createElement("span", { className: "dshdr-set-hint", "aria-live": "polite" }, hintText) : null,
						saveError !== "" ? React.createElement("span", { className: "dshdr-set-hint", "data-tone": "error", role: "alert" }, saveError) : null),
					React.createElement("span", { className: "dshdr-set-actions" }, control));
			}

			/**
			 * 「清理遗留的改动快照」那一行。
			 *
			 * 这一项与上面四个不同：它必须在客户端连上来之前就生效，所以开关存在**宿主**
			 * 那一侧（`~/.dsh/desktop-restart/settings.json`），这里只是读写它。
			 * 关掉之后宿主一个字节都不动；打开时会顺手立刻清一次，好让人当场看见结果。
			 * @returns {object} React 元素。
			 */
			const SweepCore = (() => {
				const CONFIRM_WINDOW_MS = 6000;

				function remainingCandidateStatsOf(item) {
					if (item === null || typeof item !== "object") return { list: [], count: 0, bytes: 0 };
					const rawList = Array.isArray(item.candidates) ? item.candidates : [];
					const removedN = Math.max(0, Number(item.removed || 0));
					const hasTotal = item.candidateCount !== undefined && item.candidateCount !== null && Number.isFinite(Number(item.candidateCount));
					const totalCandidates = hasTotal ? Math.max(0, Number(item.candidateCount)) : rawList.length;
					const count = Math.max(0, totalCandidates - removedN);
					const hasTotalBytes = item.candidateBytes !== undefined && item.candidateBytes !== null && Number.isFinite(Number(item.candidateBytes));
					const totalBytes = hasTotalBytes ? Math.max(0, Number(item.candidateBytes))
						: rawList.reduce((sum, entry) => sum + Math.max(0, Number(entry?.bytes || 0)), 0);
					const freedBytes = Math.max(0, Number(item.freedBytes ?? item.bytes ?? 0));
					const bytes = count === 0 ? 0 : (removedN > 0 ? Math.max(0, totalBytes - freedBytes) : totalBytes);
					if (count === 0 || (removedN > 0 && !item.removedNames?.length)) return { list: [], count, bytes };
					const removed = new Set(item.removedNames ?? []);
					return { list: rawList.filter((entry) => !removed.has(entry.name)), count, bytes };
				}

				function candidateSignatureOf(summary) {
					const list = Array.isArray(summary?.candidates) ? summary.candidates : [];
					return list.map((c) => `${String(c?.name ?? "")}:${Number(c?.bytes || 0)}:${Number(c?.files || 0)}`).join("|");
				}

				function isArmedBatchFresh(batch, candidateSig, { allowDelete, now, monoNow }) {
					if (batch === null || allowDelete !== true) return false;
					if (batch.candidateKey !== candidateSig) return false;
					const wallElapsed = now - batch.at;
					if (!Number.isFinite(wallElapsed) || wallElapsed < 0 || wallElapsed > CONFIRM_WINDOW_MS) return false;
					if (Number.isFinite(batch.monoAt) && Number.isFinite(monoNow)) {
						const monoElapsed = monoNow - batch.monoAt;
						if (!Number.isFinite(monoElapsed) || monoElapsed < 0 || monoElapsed > CONFIRM_WINDOW_MS) return false;
					}
					return true;
				}

				const clockOf = (iso) => {
					const time = localDateTimeOf(iso, false);
					return time ? " " + time : "";
				};

				function formatSize(bytes) {
					const n = Number(bytes || 0);
					if (n >= 1048576) return (n / 1048576).toFixed(1) + " MB";
					if (n >= 1024) return Math.round(n / 1024) + " KB";
					return n + " B";
				}

				const toneOf = (result) => {
					if (result.error) return "error";
					if (result.partial === true || Number(result.failed || 0) > 0
						|| ["not-previewed", "preview-expired", "cancelled", "changed-since-preview"].includes(result.skipReason)) return "warn";
					return "ok";
				};

				function skipTextOf(skipReason) {
					if (skipReason === "not-previewed") return t("sweepSkippedNotPreviewed");
					if (skipReason === "preview-expired") return t("sweepSkippedExpired");
					if (skipReason === "changed-since-preview") return t("sweepSkippedChanged");
					if (skipReason === "cancelled") return t("sweepSkippedCancelled");
					if (skipReason === "owner-unknown") return t("sweepSkippedOwner");
					if (skipReason === "active-hosts") return t("sweepSkippedActive");
					return null;
				}

				function describe(result, prefixKey, { allowDelete, deleteUnconfirmed }) {
					const head = t(prefixKey ?? "sweepLastPrefix") + clockOf(result.at);
					const errorCode = typeof result.error === "string" ? result.error
						: (typeof result.error?.code === "string" ? result.error.code : "scan-failed");
					const prefiltered = Number(result.prefiltered || 0);
					const prefilteredRaw = prefiltered > 0 ? t("sweepPrefiltered", { n: prefiltered }) : "";
					const prefilteredText = prefiltered === 1 ? prefilteredRaw.replace(/\bitems were\b/u, "item was") : prefilteredRaw;
					const candCount = Number(result.candidateCount || 0);
					const partialRaw = t("sweepPartialSummary", {
						scanned: Number(result.scanned || 0),
						count: candCount,
						mb: (Number(result.candidateBytes || 0) / 1048576).toFixed(1),
					});
					const partialSummary = candCount === 1 ? partialRaw.replace(/\bcandidates\b/u, "candidate") : partialRaw;
					if (result.error) return head + t("sweepErrorShort", { code: errorCode })
						+ (result.partial === true ? " " + t("sweepPartialShort") + " " + partialSummary : "")
						+ prefilteredText;
					const removedN = Number(result.removed || 0);
					const failedN = Number(result.failed || 0);
					if (removedN > 0) {
						const cleanHead = t(prefixKey ?? "sweepCleanLastPrefix") + clockOf(result.at);
						const sep = t("lineSep") === "；" ? "：" : ": ";
						const stats = remainingCandidateStatsOf(result);
						const keptN = Math.max(failedN, stats.count);
						const partialNote = (failedN > 0 || result.partial === true)
							? " " + (keptN > 0 ? t("sweepCleanPartialKept", { kept: String(keptN) }) : t("sweepSkippedCancelled"))
							: "";
						return cleanHead + sep + t("sweepCleanDone", { n: String(removedN), mb: (Number(result.freedBytes ?? result.bytes ?? 0) / 1048576).toFixed(1) }) + partialNote;
					}
					if (result.partial === true) return head + t("sweepPartialShort") + " " + partialSummary + prefilteredText;
					const reason = skipTextOf(result.skipReason);
					if (reason !== null) {
						const prevCount = Number(result.candidateCount || 0);
						const prevRaw = t("sweepPreview", {
							scanned: Number(result.scanned || 0),
							count: prevCount,
							mb: (Number(result.candidateBytes || 0) / 1048576).toFixed(1),
						});
						return head + (prevCount === 1 ? prevRaw.replace(/\bcandidates\b/u, "candidate") : prevRaw) + " " + reason;
					}
					const previewHead = t(prefixKey === "sweepJustNow" ? "sweepPreviewJustNow" : "sweepPreviewPrefix") + clockOf(result.at);
					if (Number(result.candidateCount || 0) > 0 || Number(result.skippedCount || 0) > 0) {
						return previewHead + t("sweepPreviewFound", {
							scanned: Number(result.scanned || 0),
							count: Number(result.candidateCount || 0),
							mb: (Number(result.candidateBytes || 0) / 1048576).toFixed(1),
						}) + " " + t(allowDelete && !deleteUnconfirmed ? "sweepPreviewArmedNote" : "sweepPreviewReadOnlyNote");
					}
					return previewHead + t("sweepPreviewFoundNone", { scanned: Number(result.scanned || 0) });
				}

				function summaryOf({ runningNow, sweep, readError, deleteUnconfirmed, last, cleanStats }) {
					const tone = readError !== "" ? "error" : (last?.error ? "warn" : undefined);
					const text = runningNow
						? t("sweepRunning")
						: readError !== ""
							? t(sweep === null ? "sweepReadErrorShort" : (deleteUnconfirmed ? "sweepUnconfirmedShort" : "sweepSaveErrorShort"))
							: last === null
								? t("sweepSummaryNone")
								: last.error ? t("sweepLastFailed")
									: (Number(last.removed || 0) > 0 && cleanStats.count === 0 && Number(last.failed || 0) === 0 && last.partial !== true
										? t("sweepSummaryCleaned", { n: String(Number(last.removed)) })
										: (() => {
											const raw = t("sweepSummary", { n: String(cleanStats.count), mb: (cleanStats.bytes / 1048576).toFixed(1) });
											return cleanStats.count === 1 ? raw.replace(/\bcandidates\b/u, "candidate") : raw;
										})());
					return { tone, text };
				}

				function formatDeleteOutcome(next) {
					const removedN = Number(next?.removed || 0);
					const failedN = Number(next?.failed || 0);
					if (next?.error) {
						return { tone: "error", text: t("sweepErrorShort", { code: String(next.error.code ?? next.error ?? "scan-failed") }) };
					}
					if (removedN === 0) {
						if (next?.partial === true && next?.skipReason !== "not-previewed" && next?.skipReason !== "preview-expired" && next?.skipReason !== "changed-since-preview") {
							return { tone: "warn", text: t("sweepSkippedCancelled") };
						}
						return { tone: "warn", text: skipTextOf(next?.skipReason) ?? t("sweepCleanZero") };
					}
					const nextStats = remainingCandidateStatsOf(next);
					const keptN = Math.max(failedN, nextStats.count);
					const partialClean = failedN > 0 || next?.partial === true;
					return {
						tone: partialClean ? "warn" : "ok",
						text: t("sweepCleanDone", { n: String(removedN), mb: (Number(next?.freedBytes ?? next?.bytes ?? 0) / 1048576).toFixed(1) })
							+ (partialClean ? " " + (keptN > 0 ? t("sweepCleanPartialKept", { kept: String(keptN) }) : t("sweepSkippedCancelled")) : ""),
					};
				}

				function renderRecoveryButton(label, handler, disabled = false) {
					return OfficialButton !== null
						? React.createElement(OfficialButton, { variant: "ghost", disabled, onClick: handler, "aria-label": label }, label)
						: React.createElement("button", { type: "button", className: "dshdr-btn", "data-variant": "ghost", disabled, onClick: handler, "aria-label": label }, label);
				}

				function renderCandidateList(last, cleanStats) {
					const shown = cleanStats.list.slice(0, 5);
					if (last === null || shown.length === 0) return null;
					const unlisted = Math.max(0, cleanStats.count - shown.length);
					return React.createElement("span", { className: "dshdr-sweep-list" },
						React.createElement("span", { className: "dshdr-set-hint" }, t("sweepCandidatesTitle")),
						...shown.map((entry) => React.createElement("span", { className: "dshdr-sweep-item", key: entry.name },
							React.createElement("span", { className: "dshdr-sweep-name", title: entry.name }, entry.name),
							React.createElement("span", { className: "dshdr-sweep-size" }, formatSize(entry.bytes)))),
						unlisted > 0 ? React.createElement("span", { className: "dshdr-set-hint" }, t("sweepCandidateMore", { n: String(unlisted) })) : null);
				}

				function renderDeleteRow({ allowDelete, busy, onToggle }) {
					return React.createElement("div", { className: "dshdr-set-row" },
						React.createElement("span", { className: "dshdr-set-text" },
							React.createElement("span", { className: "dshdr-set-label" }, t("sweepAllowDelete")),
							React.createElement("span", { className: "dshdr-set-hint" }, t("sweepAllowDeleteHint"))),
						React.createElement("span", { className: "dshdr-set-actions" },
							OfficialSwitch !== null
								? React.createElement(OfficialSwitch, { checked: allowDelete, disabled: busy, onChange: (next) => onToggle(typeof next === "boolean" ? next : !allowDelete), label: t("sweepAllowDelete") })
								: React.createElement("input", { type: "checkbox", checked: allowDelete, disabled: busy, "aria-label": t("sweepAllowDelete"), onChange: (event) => onToggle(event.target.checked) })));
				}

				function renderResultLine(shown, spinning) {
					if (shown === null) return null;
					return React.createElement("span", {
						className: "dshdr-set-result",
						"data-tone": shown.tone === "" ? undefined : shown.tone,
						"aria-live": "polite",
					}, React.createElement("span", { className: spinning ? "dshdr-spin" : undefined }, Glyph(16)),
						React.createElement("span", null, shown.text));
				}

				function renderCleanLine(clean) {
					if (clean === null) return null;
					return React.createElement("span", {
						className: "dshdr-set-result",
						"data-tone": clean.tone,
						"aria-live": "polite",
					}, React.createElement("span", null, clean.text));
				}

				return {
					CONFIRM_WINDOW_MS,
					remainingCandidateStatsOf,
					candidateSignatureOf,
					isArmedBatchFresh,
					toneOf,
					describe,
					summaryOf,
					formatDeleteOutcome,
					renderRecoveryButton,
					renderCandidateList,
					renderDeleteRow,
					renderResultLine,
					renderCleanLine,
				};
			})();

			function SweepRow() {
				const [sweep, setSweep] = React.useState(null);
				const [busy, setBusy] = React.useState(false);
				const [busyKind, setBusyKind] = React.useState(null);
				const [result, setResult] = React.useState(null);
				const [readError, setReadError] = React.useState("");
				const [retryQuery, setRetryQuery] = React.useState(null);
				const [allowDelete, setAllowDelete] = React.useState(false);
				const [deleteUnconfirmed, setDeleteUnconfirmed] = React.useState(false);
				const [arming, setArming] = React.useState(false);
				const [armedBatch, setArmedBatch] = React.useState(null);
				const armedBatchRef = React.useRef(null);
				const allowDeleteRef = React.useRef(allowDelete);
				const armingRef = React.useRef(arming);
				const busyRef = React.useRef(busy);
				const deleteToggleSeqRef = React.useRef(0);
				const sweepOpSeqRef = React.useRef(0);
				const activeArmingOpRef = React.useRef(0);
				const activeBusyOpRef = React.useRef(0);
				allowDeleteRef.current = allowDelete;
				armingRef.current = arming;
				busyRef.current = busy;
				const updateArmedBatch = (next) => {
					const resolved = typeof next === "function" ? next(armedBatchRef.current) : next;
					armedBatchRef.current = resolved;
					setArmedBatch(resolved);
				};
				const monotonicNow = () => (typeof window?.performance?.now === "function" ? window.performance.now() : null);
				const [clean, setClean] = React.useState(null);
				const [resultAt, setResultAt] = React.useState(null);
				const [foldOpen, setFoldOpen] = React.useState(() => {
					try { return window.localStorage.getItem(SWEEP_DETAIL_KEY) === "1"; } catch { return false; }
				});
				const setFold = (next) => {
					const value = next === true;
					setFoldOpen(value);
					try { window.localStorage.setItem(SWEEP_DETAIL_KEY, value ? "1" : "0"); } catch { /* 缓存不可写：下次默认折叠 */ }
				};

				React.useEffect(() => {
					let live = true;
					const mountSeq = sweepOpSeqRef.current;
					fetchStatus().then((status) => {
						if (!live || sweepOpSeqRef.current !== mountSeq) return;
						if (status.statusAvailable === true && status.sweep !== undefined) {
							setSweep(status.sweep);
							setReadError("");
							allowDeleteRef.current = status.sweepDelete === true;
							setAllowDelete(status.sweepDelete === true);
							setDeleteUnconfirmed(false);
						} else setReadError(status.statusError || t("sweepUnknown"));
					});
					return () => { live = false; };
				}, []);

				const beginBusyOp = (kind) => {
					const opSeq = ++sweepOpSeqRef.current;
					activeArmingOpRef.current = 0;
					armingRef.current = false;
					setArming(false);
					activeBusyOpRef.current = opSeq;
					busyRef.current = true;
					setBusy(true);
					setBusyKind(kind);
					return opSeq;
				};
				const endBusyOp = (opSeq) => {
					invalidateStatusCache();
					if (activeBusyOpRef.current === opSeq) {
						activeBusyOpRef.current = 0;
						busyRef.current = false;
						setBusy(false);
						setBusyKind(null);
					}
				};
				const applyAuthoritativeDelete = (enabledNext) => {
					const flag = enabledNext === true;
					allowDeleteRef.current = flag;
					setAllowDelete(flag);
					setDeleteUnconfirmed(false);
					if (!flag) {
						updateArmedBatch(null);
						setClean({ tone: "warn", text: t("sweepCleanDeleteDisabled") });
					} else {
						setClean(null);
					}
				};

				const describe = (item, prefixKey) => SweepCore.describe(item, prefixKey, { allowDelete: allowDeleteRef.current, deleteUnconfirmed });

				const call = (query, manual) => {
					const kind = query.includes("delete=1") ? "delete" : (query.includes("?run=1") || query.includes("?cancelSweep=1") ? "scan" : "save");
					const opSeq = beginBusyOp(kind);
					updateArmedBatch(null);
					setClean(null);
					invalidateStatusCache();
					if (manual === true) { setResult(null); setResultAt(null); }
					fetch((query === "?cancelSweep=1" ? PREFS_ROUTE : SWEEP_ROUTE) + query, { method: "POST" })
						.then(async (response) => ({ response, body: await response.json().catch(() => null) }))
						.then(({ response, body }) => {
							if (opSeq !== sweepOpSeqRef.current) return;
							if (response.ok && body && body.ok === true) {
								const next = body.last ?? null;
								currentLastRef.current = next;
								setSweep({ enabled: body.enabled === true, last: next });
								setRetryQuery(null);
								if (!deleteUnconfirmed) setReadError("");
								if (manual === true) {
									setResult(next === null
										? { tone: "ok", text: t("sweepJustNowDone") }
										: { tone: SweepCore.toneOf(next), text: SweepCore.describe(next, "sweepJustNow", { allowDelete: allowDeleteRef.current, deleteUnconfirmed }) });
									setResultAt(next?.at ?? null);
								}
							} else {
								const error = String((body && body.error) || ("HTTP " + response.status));
								setRetryQuery(query);
								if (manual === true) setResult({ tone: "error", text: t("sweepRecovery", { error }) });
								else setReadError(t("sweepRecovery", { error }));
							}
						}, (error) => {
							if (opSeq !== sweepOpSeqRef.current) return;
							setRetryQuery(query);
							const message = String((error && error.message) || error);
							if (manual === true) setResult({ tone: "error", text: t("sweepRecovery", { error: message }) });
							else setReadError(t("sweepRecovery", { error: message }));
						})
						.finally(() => { endBusyOp(opSeq); });
				};

				const saveAllowDelete = (next) => {
					const toggleSeq = ++deleteToggleSeqRef.current;
					const opSeq = beginBusyOp("save");
					updateArmedBatch(null);
					setResult(null);
					setResultAt(null);
					setClean(null);
					setRetryQuery(null);
					setReadError("");
					invalidateStatusCache();
					const reconcileFromStatus = async (errorText) => {
						const status = await fetchStatus(true);
						if (opSeq !== sweepOpSeqRef.current || toggleSeq !== deleteToggleSeqRef.current) return;
						if (status.statusAvailable && status.sweep && typeof status.sweepDelete === "boolean") {
							setSweep(status.sweep);
							applyAuthoritativeDelete(status.sweepDelete);
							setReadError(t("sweepSaveUncertainReconciled", { error: errorText }));
							return;
						}
						updateArmedBatch(null);
						setDeleteUnconfirmed(true);
						setClean(null);
						setReadError(t("sweepDeleteUnconfirmed", { error: errorText }));
					};
					fetch(PREFS_ROUTE + "?sweepDelete=" + (next ? "1" : "0"), { method: "POST" })
						.then(async (response) => ({ response, body: await response.json().catch(() => null) }))
						.then(async ({ response, body }) => {
							if (opSeq !== sweepOpSeqRef.current || toggleSeq !== deleteToggleSeqRef.current) return;
							if (response.ok && body && body.ok === true) {
								if (typeof body.sweepDelete !== "boolean") {
									await reconcileFromStatus(t("sweepBadResponse"));
									return;
								}
								const enabledNext = body.sweepDelete === true;
								applyAuthoritativeDelete(enabledNext);
								setReadError(next === false && enabledNext ? t("sweepRecovery", { error: t("sweepDeleteStillOn") }) : "");
								return;
							}
							const errMsg = String((body && body.error) || ("HTTP " + String(response.status)));
							updateArmedBatch(null);
							if (body && typeof body.sweepDelete === "boolean") applyAuthoritativeDelete(body.sweepDelete === true);
							else setClean(null);
							setReadError(t("sweepRecovery", { error: errMsg }));
						})
						.catch(async (error) => {
							if (opSeq !== sweepOpSeqRef.current || toggleSeq !== deleteToggleSeqRef.current) return;
							const errMsg = String((error && error.message) || error);
							updateArmedBatch(null);
							setClean(null);
							setDeleteUnconfirmed(true);
							await reconcileFromStatus(errMsg);
						})
						.finally(() => { endBusyOp(opSeq); });
				};

				const currentLast = sweep !== null && sweep.last ? sweep.last : null;
				const currentLastRef = React.useRef(null);
				currentLastRef.current = currentLast;
				const currentCandidateSig = SweepCore.candidateSignatureOf(currentLast);
				const cleanArmed = SweepCore.isArmedBatchFresh(armedBatch, currentCandidateSig, {
					allowDelete: allowDeleteRef.current,
					now: nowMs(),
					monoNow: monotonicNow(),
				}) && allowDelete === true && arming !== true && busy !== true;

				React.useEffect(() => {
					if (armedBatch !== null && (allowDelete !== true || armedBatch.candidateKey !== currentCandidateSig)) {
						updateArmedBatch(null);
						return undefined;
					}
					if (armedBatch === null || allowDelete !== true) return undefined;
					if (typeof window?.setTimeout !== "function") return undefined;
					const targetPreviewId = armedBatch.previewId;
					const timerId = window.setTimeout(() => {
						updateArmedBatch((prev) => (prev !== null && prev.previewId === targetPreviewId ? null : prev));
						setClean({ tone: "warn", text: t("sweepSkippedExpired") });
					}, SweepCore.CONFIRM_WINDOW_MS);
					return () => { window.clearTimeout?.(timerId); };
				}, [armedBatch, allowDelete, currentCandidateSig]);

				const armPreviewForDelete = () => {
					const startToggleSeq = deleteToggleSeqRef.current;
					const opSeq = ++sweepOpSeqRef.current;
					activeArmingOpRef.current = opSeq;
					armingRef.current = true;
					setArming(true);
					updateArmedBatch(null);
					setResult(null);
					setResultAt(null);
					setClean({ tone: "warn", text: t("sweepArming") });
					invalidateStatusCache();
					fetch(SWEEP_ROUTE + "?run=1", { method: "POST" })
						.then(async (response) => ({ response, body: await response.json().catch(() => null) }))
						.then(({ response, body }) => {
							if (opSeq !== sweepOpSeqRef.current || deleteToggleSeqRef.current !== startToggleSeq) return;
							if (!response.ok || !body || body.ok !== true || !body.last) {
								setClean({ tone: "error", text: t("sweepRecovery", { error: String(body?.error ?? ("HTTP " + String(response.status))) }) });
								return;
							}
							const next = body.last;
							currentLastRef.current = next;
							setSweep({ enabled: body.enabled === true, last: next });
							setReadError("");
							if (next.error) {
								setClean({ tone: "error", text: t("sweepErrorShort", { code: String(next.error.code ?? next.error ?? "scan-failed") }) });
								return;
							}
							if (next.partial === true) {
								setClean({ tone: "warn", text: t("sweepPartialShort") });
								return;
							}
							const token = typeof next.previewId === "string" && next.previewId !== "" ? next.previewId : null;
							if (token === null || Number(next.candidateCount || 0) <= 0 || allowDeleteRef.current !== true || deleteToggleSeqRef.current !== startToggleSeq) {
								setClean({
									tone: "warn",
									text: next.skipReason === "owner-unknown" ? t("sweepSkippedOwner")
										: (next.skipReason === "active-hosts" ? t("sweepSkippedActive") : t("sweepCleanZero")),
								});
								return;
							}
							updateArmedBatch({ previewId: token, at: nowMs(), monoAt: monotonicNow(), candidateKey: SweepCore.candidateSignatureOf(next) });
							setClean({
								tone: "warn",
								text: t("sweepCleanConfirm", {
									count: String(Number(next.candidateCount || 0)),
									mb: (Number(next.candidateBytes || 0) / 1048576).toFixed(1),
								}),
							});
						})
						.catch((error) => {
							if (opSeq !== sweepOpSeqRef.current || deleteToggleSeqRef.current !== startToggleSeq) return;
							updateArmedBatch(null);
							setClean({ tone: "error", text: t("sweepRecovery", { error: String(error?.message ?? error) }) });
						})
						.finally(() => {
							invalidateStatusCache();
							if (activeArmingOpRef.current === opSeq) {
								activeArmingOpRef.current = 0;
								armingRef.current = false;
								setArming(false);
							}
						});
				};

				const executeDeleteBatch = (batch) => {
					const opSeq = beginBusyOp("delete");
					updateArmedBatch(null);
					setClean(null);
					setResult(null);
					setResultAt(null);
					invalidateStatusCache();
					fetch(SWEEP_ROUTE + "?run=1&delete=1&previewId=" + encodeURIComponent(batch.previewId), { method: "POST" })
						.then(async (response) => ({ response, body: await response.json().catch(() => null) }))
						.then(({ response, body }) => {
							if (opSeq !== sweepOpSeqRef.current) return;
							if (response.ok && body && body.ok === true) {
								const next = body.last ?? null;
								currentLastRef.current = next;
								setSweep({ enabled: body.enabled === true, last: next });
								setResultAt(next?.at ?? null);
								setClean(SweepCore.formatDeleteOutcome(next));
							} else setClean({ tone: "error", text: t("sweepRecovery", { error: String(body?.error ?? ("HTTP " + String(response.status))) }) });
						})
						.catch((error) => { if (opSeq === sweepOpSeqRef.current) setClean({ tone: "error", text: t("sweepRecovery", { error: String(error?.message ?? error) }) }); })
						.finally(() => { endBusyOp(opSeq); });
				};

				const cleanNow = () => {
					if (allowDeleteRef.current !== true) { updateArmedBatch(null); setClean({ tone: "warn", text: t("sweepCleanRefused") }); return; }
					if (deleteUnconfirmed || armingRef.current || busyRef.current) return;
					const liveBatch = armedBatchRef.current;
					const liveCandidateSig = SweepCore.candidateSignatureOf(currentLastRef.current);
					if (liveBatch === null) { armPreviewForDelete(); return; }
					if (!SweepCore.isArmedBatchFresh(liveBatch, liveCandidateSig, { allowDelete: allowDeleteRef.current, now: nowMs(), monoNow: monotonicNow() })) {
						updateArmedBatch(null);
						setClean({ tone: "warn", text: t("sweepSkippedExpired") });
						return;
					}
					executeDeleteBatch(liveBatch);
				};

				const retryRead = () => {
					const toggleSeq = deleteToggleSeqRef.current;
					const opSeq = beginBusyOp("save");
					setReadError("");
					fetchStatus(true).then((status) => {
						if (opSeq !== sweepOpSeqRef.current || toggleSeq !== deleteToggleSeqRef.current) return;
						if (status.statusAvailable === true && status.sweep !== undefined) {
							setSweep(status.sweep);
							if (typeof status.sweepDelete === "boolean") {
								applyAuthoritativeDelete(status.sweepDelete);
							} else if (deleteUnconfirmed || allowDeleteRef.current) {
								setDeleteUnconfirmed(true);
								setReadError(t("sweepDeleteUnconfirmed", { error: t("sweepBadResponse") }));
								return;
							}
							setReadError("");
						} else setReadError(status.statusError || t("sweepUnknown"));
					}).catch((error) => {
						if (opSeq !== sweepOpSeqRef.current || toggleSeq !== deleteToggleSeqRef.current) return;
						setReadError(String((error && error.message) || error) || t("sweepUnknown"));
					}).finally(() => { endBusyOp(opSeq); });
				};

				const enabled = sweep !== null && sweep.enabled === true;
				const last = sweep !== null && sweep.last ? sweep.last : null;
				let hint;
				if (sweep === null) hint = t("sweepReading");
				else if (last !== null && !(resultAt !== null && last.at === resultAt)) hint = describe(last);
				else if (last !== null) hint = "";
				else if (enabled) hint = t("sweepOn");
				else hint = t("sweepOff");

				const recovery = retryQuery !== null
					? SweepCore.renderRecoveryButton(t("sweepRetryWrite"), () => call(retryQuery, retryQuery === "?run=1"), busy)
					: (readError !== "" ? SweepCore.renderRecoveryButton(t("sweepRetryRead"), retryRead, busy) : null);
				const toggle = (next) => { call((typeof next === "boolean" ? next : enabled !== true) ? "?enabled=1" : "?enabled=0", false); };
				const control = OfficialSwitch !== null
					? React.createElement(OfficialSwitch, { checked: enabled, disabled: sweep === null || busy, onChange: toggle, label: t("sweepAutoLabel") })
					: React.createElement("input", { type: "checkbox", checked: enabled, disabled: sweep === null || busy, "aria-label": t("sweepAutoLabel"), onChange: (event) => { toggle(event.target.checked); } });
				const scanning = busy && busyKind !== "save";
				const runLabel = scanning ? t("sweepRunning") : t("sweepRunLabel");
				const runNow = () => { call("?run=1", true); };
				const runIcon = scanning ? React.createElement("span", { className: "dshdr-spin" }, Glyph(16)) : null;
				const runButton = OfficialButton !== null
					? React.createElement(OfficialButton, { variant: "outline", disabled: busy, onClick: runNow, "aria-label": t("sweepAria") }, runIcon, runLabel)
					: React.createElement("button", { type: "button", className: "dshdr-btn", "data-variant": "outline", "data-busy": busy ? "1" : "0", disabled: busy, onClick: runNow, "aria-label": t("sweepAria") }, runIcon, runLabel);
				const shown = scanning ? { tone: "", text: t("sweepRunningLine") } : result;
				const cleanStats = SweepCore.remainingCandidateStatsOf(last);
				const cleanLabel = !cleanArmed ? t("sweepCleanLabel") : t("sweepCleanConfirmShort");
				const cleanVariant = !cleanArmed ? "outline" : "primary";
				const cleanDisabled = arming || busy || sweep?.running === true || deleteUnconfirmed;
				const cleanButton = allowDelete === true
					? (OfficialButton !== null
						? React.createElement(OfficialButton, { variant: cleanVariant, disabled: cleanDisabled, onClick: cleanNow, "aria-label": t("sweepCleanLabel") }, cleanLabel)
						: React.createElement("button", { type: "button", className: "dshdr-btn", "data-variant": cleanVariant, disabled: cleanDisabled, onClick: cleanNow, "aria-label": t("sweepCleanLabel") }, cleanLabel))
					: null;
				const canDeleteHint = allowDelete === true && !deleteUnconfirmed && last !== null && clean === null && result === null
					&& cleanStats.count > 0 && Number(last.removed || 0) === 0
					&& last.skipReason !== "not-previewed" && last.skipReason !== "changed-since-preview" && last.skipReason !== "preview-expired" && last.skipReason !== "cancelled"
					? t("sweepCanDeleteHint") : "";
				const summary = SweepCore.summaryOf({ runningNow: scanning || sweep?.running === true, sweep, readError, deleteUnconfirmed, last, cleanStats });
				return React.createElement("div", { className: "dshdr-health-fold" },
					React.createElement("button", {
						type: "button",
						className: "dshdr-health-head",
						"aria-expanded": foldOpen,
						"aria-controls": "dshdr-sweep-detail",
						"aria-label": t("sweepDetailToggle"),
						onClick: () => setFold(!foldOpen),
					},
						React.createElement("span", { className: "dshdr-health-meta" },
							React.createElement("span", { className: "dshdr-health-title-row" },
								React.createElement("span", { className: "dshdr-health-title" }, t("sweepLabel"))),
							React.createElement("span", { className: "dshdr-set-hint" }, t("sweepHint"))),
						React.createElement("span", { className: "dshdr-health-tail" },
							React.createElement("span", { className: "dshdr-health-summary", "data-tone": summary.tone }, summary.text),
							React.createElement("span", { className: "dshdr-health-chevron", "aria-hidden": "true" }, ChevronGlyph(foldOpen, 14)))),
					foldOpen ? React.createElement("div", { id: "dshdr-sweep-detail", className: "dshdr-sweep-body" },
						React.createElement("div", { className: "dshdr-set-row dshdr-sweep-row" },
							React.createElement("span", { className: "dshdr-set-text" },
								SweepCore.renderResultLine(shown, scanning),
								SweepCore.renderCleanLine(clean),
								readError !== "" && React.createElement("span", { className: "dshdr-set-hint", "data-tone": "error", "aria-live": "polite" }, readError),
								React.createElement("span", { className: "dshdr-set-hint" }, canDeleteHint !== "" ? canDeleteHint : hint),
								SweepCore.renderCandidateList(last, cleanStats),
								React.createElement("span", { className: "dshdr-set-hint" }, t("sweepDetailA") + t("sweepDetailB"))),
							React.createElement("span", { className: "dshdr-set-actions" }, runButton, cleanButton, (scanning || sweep?.running) ? SweepCore.renderRecoveryButton(t("sweepCancel"), () => call("?cancelSweep=1", true)) : null, recovery,
								React.createElement("span", { className: "dshdr-sweep-auto" }, React.createElement("span", { className: "dshdr-set-hint" }, t("sweepAutoShort")), control))),
						SweepCore.renderDeleteRow({ allowDelete, busy, onToggle: saveAllowDelete })) : null);
			}

			/**
			 * 插件自己的设置分区（`settings.section`，官方给插件留的座位）：
			 * 上面是四个客户端入口的开关（改完**立即生效**，选择存在本机浏览器）；
			 * 下面把两件**与重启无关**的顺手功能归进同一个「附带功能」分类。
			 * @returns {object} React 元素。
			 */
			// ── §10.2f 设置分区 ───────────────────────────────────────────────
			function SettingsTitleAction() {
				const action = useRestart(timer);
				const hintId = useHintId();
				const described = ariaDescriptionOf(action);
				return React.createElement(React.Fragment, null,
					React.createElement("button", {
						type:"button", className:"dshdr-btn" + mainDangerClass(action),
						"data-variant":"outline", "data-settings-restart":"1",
						"data-busy":action.phase === "restarting" ? "1" : "0",
						disabled:isDisabled(action), title:tooltipOf(action),
						"aria-label":ariaLabelOf(action), "aria-describedby":described ? hintId : undefined,
						onClick:action.press, onMouseEnter:action.refreshOnIntent, onFocus:action.refreshOnIntent,
					}, Glyph(16), labelOf(action)),
					described && React.createElement("span", {id:hintId,className:"dshdr-sr-only"}, described),
					RiskDialog(action));
			}

			const SettingsCore = (() => {
				function renderDiagnostics(diag, onCopy, key) {
					return React.createElement("div", { key, className: "dshdr-set-row dshdr-set-diagrow" },
						React.createElement("div", { className: "dshdr-set-diag" },
							React.createElement("span", { className: "dshdr-set-text" },
								React.createElement("span", { className: "dshdr-set-label" }, t("diagTitle")),
								React.createElement("span", { className: "dshdr-set-hint" }, t("diagHint"))),
							React.createElement("span", { className: "dshdr-set-actions" },
								React.createElement("button", {
									type: "button",
									className: "dshdr-btn dshdr-set-diagbtn",
									"data-variant": "outline",
									disabled: diag.busy === true,
									onClick: onCopy,
								}, diag.busy === true ? t("diagBusy") : t("diagCopy")))),
						diag.message === "" ? null : React.createElement("span", { className: "dshdr-set-linknote", role: "status" }, diag.message),
						diag.text === "" ? null : React.createElement("textarea", {
							className: "dshdr-set-diagtext",
							readOnly: true,
							rows: 8,
							value: diag.text,
							"aria-label": t("diagCopy"),
						}));
				}

				function renderOpenPanelButton(onOpen) {
					return React.createElement("button", {
						type: "button",
						className: "dshdr-btn dshdr-set-linkbtn",
						"data-variant": "outline",
						"data-off": EntryRegistry.switches.panel === true ? "0" : "1",
						"aria-label": t("openPanelLink"),
						onClick: onOpen,
					}, t("openPanelLink"));
				}

				function renderEntryRow({ key, saveError, onToggle, openPanelBtn, panelInline, panelHint }) {
					const copy = ENTRY_LABELS[key];
					const checked = EntryRegistry.switches[key] === true;
					const control = OfficialSwitch !== null
						? React.createElement(OfficialSwitch, { checked, onChange: onToggle, label: t(copy[0]) })
						: React.createElement("input", {
							type: "checkbox",
							checked,
							"aria-label": t(copy[0]),
							onChange: (event) => onToggle(event.target.checked),
						});
					const rowText = React.createElement("span", { className: "dshdr-set-text" },
						React.createElement("span", { className: "dshdr-set-label" }, t(copy[0])),
						React.createElement("span", { className: "dshdr-set-hint" }, t(copy[1])),
						key === "panel" && !checked ? React.createElement("span", { className: "dshdr-set-linknote", "data-tone": "warn" }, t("openPanelNoteOff")) : null,
						saveError ? React.createElement("span", { className: "dshdr-set-hint", "data-tone": "error", role: "alert" }, saveError) : null);
					const rowActions = React.createElement("span", { className: "dshdr-set-actions" },
						openPanelBtn,
						control);
					const hasExtra = openPanelBtn !== null && openPanelBtn !== undefined && (panelInline === true || (panelHint !== undefined && panelHint !== ""));
					if (!hasExtra) return React.createElement("div", { className: "dshdr-set-row", key }, rowText, rowActions);
					return React.createElement("div", { className: "dshdr-set-row dshdr-set-row-wrap", key },
						React.createElement("div", { className: "dshdr-set-row-main" }, rowText, rowActions),
						panelHint !== "" ? React.createElement("span", { className: "dshdr-set-linknote", role: "status" }, panelHint) : null,
						panelInline ? React.createElement("div", { className: "dshdr-set-inline-panel" }, React.createElement(RestartPanel)) : null);
				}

				function renderGroup(id, title, body, hint) {
					return React.createElement("section", { className: "dshdr-set-group", "data-group": id, "aria-labelledby": "dshdr-group-" + id },
						React.createElement("div", { className: "dshdr-set-group-head" },
							React.createElement("h3", { id: "dshdr-group-" + id, className: "dshdr-set-subtitle" }, title),
							hint ? React.createElement("span", { className: "dshdr-set-group-hint" }, hint) : null),
						React.createElement("div", { className: "dshdr-set-card" }, body));
				}

				function renderTabs(tabs, activeTab, onChange) {
					if (OfficialSegmentedTabs !== null) {
						return React.createElement(OfficialSegmentedTabs, {
							items: tabs.map((item) => ({
								value: item.value,
								id: "dshdr-tab-" + item.value,
								panelId: "dshdr-tabpanel-" + item.value,
								label: React.createElement("span", { className: "dshdr-tab-label" },
									React.createElement("span", null, item.label),
									item.dotTone ? React.createElement("span", { className: "dshdr-tab-dot", "data-tone": item.dotTone, title: t("tabScheduleActive"), "aria-hidden": "true" }) : null),
							})),
							value: activeTab,
							onChange,
							label: t("settingsTabsLabel"),
							size: "sm",
						});
					}
					const onKeyDown = (event, index) => {
						let next = -1;
						if (event.key === "ArrowLeft") next = (index + tabs.length - 1) % tabs.length;
						else if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
						else if (event.key === "Home") next = 0;
						else if (event.key === "End") next = tabs.length - 1;
						if (next < 0) return;
						event.preventDefault();
						const tablist = event.currentTarget?.parentElement;
						const buttons = tablist && typeof tablist.querySelectorAll === "function" ? tablist.querySelectorAll('[role="tab"]') : null;
						buttons?.[next]?.focus?.();
						onChange(tabs[next].value);
					};
					return React.createElement("div", {
						className: "dshdr-set-tabs",
						role: "tablist",
						"aria-label": t("settingsTabsLabel"),
					}, tabs.map((item, index) => React.createElement("button", {
						key: item.value,
						id: "dshdr-tab-" + item.value,
						type: "button",
						role: "tab",
						className: "dshdr-set-tab",
						"aria-selected": activeTab === item.value,
						"aria-controls": "dshdr-tabpanel-" + item.value,
						tabIndex: activeTab === item.value ? 0 : -1,
						onClick: () => onChange(item.value),
						onKeyDown: (event) => onKeyDown(event, index),
					},
						React.createElement("span", { className: "dshdr-tab-label" },
							React.createElement("span", null, item.label),
							item.dotTone ? React.createElement("span", { className: "dshdr-tab-dot", "data-tone": item.dotTone, title: t("tabScheduleActive"), "aria-hidden": "true" }) : null))));
				}

				return { renderDiagnostics, renderOpenPanelButton, renderEntryRow, renderGroup, renderTabs };
			})();

			function SettingsSection() {
				const versionState = useRestart(timer, false);
				const version = versionState.version ?? null;
				const [activeTab, setActiveTab] = React.useState("general");
				const [diag, setDiag] = React.useState({ busy: false, message: "", text: "" });
				const copyDiagnostics = () => {
					if (diag.busy === true) return;
					setDiag({ busy: true, message: "", text: "" });
					fetchJSON(DIAGNOSTICS_ROUTE, { method: "GET" })
						.then(async ({ response, body }) => {
							if (!response.ok || body?.ok !== true || typeof body.text !== "string") throw new Error("diag-failed");
							const copied = await copyText(body.text);
							setDiag({ busy: false, message: copied ? t("diagCopied") : t("diagManualCopy"), text: copied ? "" : body.text });
						})
						.catch(() => setDiag({ busy: false, message: t("diagFailed"), text: "" }));
				};
				const bumpPair = React.useState(0);
				const bump = bumpPair[1];
				const [saveErrors, setSaveErrors] = React.useState({});
				const [panelHint, setPanelHint] = React.useState("");
				const [panelInline, setPanelInline] = React.useState(false);
				const resolveLayout = () => {
					try {
						const layout = typeof ctx.get === "function" ? ctx.get("layout") : undefined;
						return layout !== undefined && layout !== null && typeof layout.selectPanel === "function" ? layout : null;
					} catch { return null; }
				};
				const reportPanelProbe = (detail) => {
					try {
						void fetch(PREFS_ROUTE + "?panelProbe=" + encodeURIComponent(detail), { method: "POST" }).catch(() => {});
					} catch { /* 诊断失败不影响功能 */ }
				};
				const openPanelFromSettings = () => {
					const layout = resolveLayout();
					if (layout !== null) {
						try {
							layout.selectPanel(PANEL_ID);
							setPanelHint("");
							setPanelInline(false);
							reportPanelProbe("jumped");
							return;
						} catch (cause) {
							reportPanelProbe("selectPanel-threw:" + String(cause?.message ?? cause).slice(0, 60));
						}
					} else {
						reportPanelProbe("no-layout-service");
					}
					setPanelInline(true);
					if (EntryRegistry.switches.panel !== true) {
						Prefs.writeStoredEntry("panel", true).then((result) => {
							if (result.ok && result.current !== false) {
								EntryRegistry.switches.panel = true;
								EntryRegistry.stored.panel = typeof result.entries?.panel === "boolean" ? result.entries.panel : true;
								EntryRegistry.applyEntries();
								bump((n) => n + 1);
							}
							setPanelHint(t("openPanelFallbackEnabled"));
						});
						return;
					}
					setPanelHint(t("openPanelFallbackSidebar"));
				};
				const toggleEntry = (key) => (next) => {
					Prefs.writeStoredEntry(key, next).then((result) => {
						if (result.current === false) return;
						if (result.ok) {
							const confirmed = typeof result.entries?.[key] === "boolean" ? result.entries[key] : (next === true);
							EntryRegistry.switches[key] = confirmed;
							EntryRegistry.stored[key] = confirmed;
							EntryRegistry.applyEntries();
							setSaveErrors((previous) => Object.assign({}, previous, { [key]: "" }));
							bump((n) => n + 1);
							return;
						}
						setSaveErrors((previous) => Object.assign({}, previous, { [key]: t("localSaveFailed") + result.error }));
						bump((n) => n + 1);
						Prefs.reconcileStoredEntry(key, result.seq).then((reconciled) => {
							if (!reconciled.applied) return;
							EntryRegistry.switches[key] = reconciled.value;
							EntryRegistry.stored[key] = reconciled.value;
							EntryRegistry.applyEntries();
							bump((n) => n + 1);
						}).catch(() => {});
					});
				};
				const rows = ENTRY_KEYS.map((key) => SettingsCore.renderEntryRow({
					key,
					saveError: saveErrors[key],
					onToggle: toggleEntry(key),
					openPanelBtn: key === "panel" ? SettingsCore.renderOpenPanelButton(openPanelFromSettings) : null,
					panelInline: key === "panel" ? panelInline : false,
					panelHint: key === "panel" ? panelHint : "",
				}));
				const schedOn = versionState.schedule?.on;
				const hasSchedule = (versionState.scheduleNext !== null && versionState.scheduleNext !== undefined)
					|| schedOn?.hours === true || schedOn?.restartAt === true || schedOn?.shutdownAt === true
					|| (Array.isArray(versionState.schedule?.plans) && versionState.schedule.plans.some((p) => p?.enabled === true));
				const forceOn = versionState.schedule?.force === true;
				const scheduleDotTone = hasSchedule ? (forceOn ? "warn" : "active") : null;
				const tabs = [
					{ value: "general", label: t("tabGeneral") },
					{ value: "schedule", label: t("tabSchedule"), dotTone: scheduleDotTone },
					{ value: "maintenance", label: t("tabMaintenance") },
				];
				return React.createElement("div", { className: "dshdr-set-page" },
					React.createElement("div", { className: "dshdr-set-head" },
						React.createElement("div", { className: "dshdr-set-heading" },
							React.createElement("div", { className: "dshdr-set-title-wrap" },
								React.createElement("h2", { className: "dshdr-set-title" }, t("setTitle")),
								React.createElement("span", { className: "dshdr-set-version" }, t("versionShort", { version: version === null ? "—" : version }))),
							React.createElement(SettingsTitleAction)),
						React.createElement("p", { className: "dshdr-set-desc" }, t("setDesc"))),
					SettingsCore.renderTabs(tabs, activeTab, setActiveTab),
					React.createElement("div", {
						id: "dshdr-tabpanel-general",
						role: "tabpanel",
						"aria-labelledby": "dshdr-tab-general",
						className: "dshdr-tab-panel",
						hidden: activeTab !== "general",
					},
						SettingsCore.renderGroup("entries", t("entriesGroup"), rows),
						SettingsCore.renderGroup("manual", t("manualGroup"), [
							React.createElement(BehaviorForm, { key: "behavior-manual", section: "manual" }),
							React.createElement(IgnoreSubagentsRow, { key: "ignore-subagents", hostValue: versionState.ignoreSubagents }),
							React.createElement(ShowToastsRow, { key: "show-toasts", hostValue: versionState.showToasts }),
						]),
						SettingsCore.renderGroup("history", t("historyGroup"), React.createElement(RestartHistory))),
					React.createElement("div", {
						id: "dshdr-tabpanel-schedule",
						role: "tabpanel",
						"aria-labelledby": "dshdr-tab-schedule",
						className: "dshdr-tab-panel",
						hidden: activeTab !== "schedule",
					},
						SettingsCore.renderGroup("schedule", t("scheduleGroup"), [
							React.createElement(BehaviorForm, { key: "behavior-schedule", section: "schedulePlans" }),
							React.createElement(CalendarPlansCard, { key: "calendar-plans", active: activeTab === "schedule" }),
						]),
						SettingsCore.renderGroup("schedule-behavior", t("scheduleBehaviorGroup"), React.createElement(BehaviorForm, { section: "scheduleBehavior" }))),
					React.createElement("div", {
						id: "dshdr-tabpanel-maintenance",
						role: "tabpanel",
						"aria-labelledby": "dshdr-tab-maintenance",
						className: "dshdr-tab-panel",
						hidden: activeTab !== "maintenance",
					},
						SettingsCore.renderGroup("diagnostics", t("diagnosticsGroup"), [
							React.createElement(AuthCookieHealth, { key: "cookie" }),
							React.createElement(SweepRow, { key: "sweep" }),
							SettingsCore.renderDiagnostics(diag, copyDiagnostics, "diag"),
						]),
						SettingsCore.renderGroup("declutter", t("declutterGroup"), [
							React.createElement(HideContactRow, { key: "hide-contact" }),
							React.createElement(HideInspectorRow, { key: "hide-inspector" }),
						], t("declutterHint"))));
			}

			const Views = {
				actions: { RefreshButton, StatusRetry, ClearOpButton, WaitButton },
				header: { HeaderRestartButton },
				footer: { SidebarRestartAction, PanelGlyph },
				panel: { RestartPanel, GuardSessionLinks, InterruptedNote },
				settings: { SettingsSection, SettingsSectionIcon, SettingsTitleAction, SettingsRestartRow, BehaviorForm, CalendarPlansCard, IgnoreSubagentsRow, ShowToastsRow, AuthCookieHealth, AuthCookieWarning, RestartHistory, RestartHistoryCard, HideContactRow, HideInspectorRow, SweepRow },
				overlay: { RestartToastOverlay },
			};
			// ── §10.3 账号菜单通用注入模块（AccountMenu，窄接口） ───────────────
			/** Best effort DOM boundary: never modify a host node or its handlers.
			 * Only a click on the verified account launcher arms a short-lived
			 * discovery observer (body childList, non-recursive, max 500ms).
			 * 2026-10-30 flicker fix: the menu item is injected synchronously in the
			 * MutationObserver callback that fires when the host adds the menu to
			 * body — React commits DOM synchronously and MO callbacks run before
			 * paint, so the user never sees a frame without our item (the old
			 * setTimeout(0)+two-frame stabilization injected after first paint,
			 * pushing official items down one row — the reported flicker).
			 * No polling, no network, no observer while the menu is closed.
			 */
			function createAccountMenu(deps) {
			let menuTraceEnabled = false;
			let menuTraceSequence = 0;
			function start() {
				if (typeof document === "undefined" || typeof document.addEventListener !== "function" || typeof MutationObserver !== "function" || typeof window.requestAnimationFrame !== "function" || typeof window.cancelAnimationFrame !== "function") { return () => {}; }
				// 注意：这里**不再**因为皮肤存在就整体退出。皮肤的「重绘账户区」是
				// 用户随时可开关的设置项，启动那一刻的状态不代表之后的状态。监听与
				// 观察器始终挂着，真正的取舍放在 probe() 里逐次判定 —— 菜单一打开
				// 就知道皮肤容器在不在，关掉重绘后下一次打开就自动恢复注入。
				const triggerSelector = 'button[aria-haspopup="menu"][data-signed-out][data-collapsed]';
				const menuSelector = '[role="menu"][data-menu-material]';
				const marker = "data-dshdr-account-inject";
				const DISCOVERY_WINDOW_MS = 500;
				let discovery = null;      // {observer, timeout} while waiting for the menu
				let frame = null;
				let cleanupOpen = () => {};
				let active = null;
                let traceSession = null;
                const traceEvent = (type, outcome) => {
                    if (traceSession === null) return;
                    const trigger = traceSession.trigger;
                    const menus = document.querySelectorAll(menuSelector);
                    const menu = menus.length === 1 ? menus[0] : null;
                    const item = menu?.querySelector('button[role="menuitem"]');
                    const viewport = menu ? viewportOf(menu) : null;
                    traceSession.events.push({at:Date.now(),type,outcome,
                        expanded:trigger.getAttribute("aria-expanded"),connected:trigger.isConnected,menus:menus.length,
                        menuitem:!!item,viewport:!!viewport && item?.closest('[role="presentation"]') === viewport,
                        bodyDeliveries:traceSession.bodyDeliveries,bodyRecords:traceSession.bodyRecords,
                        injected:active?.button.isConnected === true,first:active?.viewport.firstElementChild === active?.button && active !== null,
                        visibility:active?.button.style.visibility ?? null});
                    if (traceSession.events.length > 80) traceSession.events.pop();
                };
                const traceEnd = (endReason) => {
                    if (traceSession === null) return;
                    traceEvent("end",endReason);
                    const session = traceSession;
                    traceSession = null;
                    // Upload only after observation ends; never block probing or painting.
                    const send = async () => {
                        let chunk = [];
                        const payload = events => JSON.stringify({id:session.id,startedAt:session.startedAt,endReason,events});
                        const upload = async events => {
                            const {response} = await deps.fetchJSON(deps.prefsRoute + "?menuTrace=" + encodeURIComponent(payload(events)),{method:"POST",credentials:"same-origin",skipStatusInvalidation:true});
                            if (!response.ok) throw new Error("menu-trace-upload-failed");
                        };
                        for (const event of session.events) {
                            if (chunk.length && encodeURIComponent(payload([...chunk,event])).length > 1750) { await upload(chunk);chunk=[]; }
                            chunk.push(event);
                        }
                        if (chunk.length) await upload(chunk);
                    };
                    send().catch(() => { console.warn("menu trace upload failed; capture is incomplete"); });
                };
                const traceStart = trigger => {
                    if (!menuTraceEnabled) return;
                    traceEnd("next-click");
                    const startedAt=Date.now();
                    traceSession={id:String(startedAt)+"-"+String(++menuTraceSequence),startedAt,trigger,bodyDeliveries:0,bodyRecords:0,events:[]};
                    traceEvent("click","received");
                };
				// The first presentation child is the item viewport. Decorative material
				// layers may precede it; a later presentation child is an optional footer.
				const viewportOf = menu => Array.from(menu.children).find(child => child.getAttribute("role") === "presentation") ?? null;
				const cancelFrame = () => {
					if (frame !== null) window.cancelAnimationFrame(frame);
					frame = null;
				};
				const nextFrame = (run) => {
					cancelFrame();
					frame = window.requestAnimationFrame(() => { frame = null; run() });
				};
				const stopDiscovery = (reason = "rearmed") => {
					if (discovery === null) return;
                    traceEvent("discovery-stop",reason);
                    if (reason !== "injected" && reason !== "rearmed") traceEnd(reason);
					discovery.observer.disconnect();
					if (discovery.timeout !== null) window.clearTimeout(discovery.timeout);
					discovery = null;
				};
				/**
				 * 建一个「实时」的账号菜单重启项：原生菜单与主题适配层共用。
				 * 文字、禁用、颜色跟着 restartStore 的状态走（待确认时变红、显示「仍要重启？」等），
				 * 点击走同一个 action.press()，菜单保持打开，用户看得见确认状态。
				 * 通用工厂本身不感知任何主题；主题需要的包裹层/属性由可选的 `decorate` 组装。
				 * @param {string} baseClass - 宿主原生菜单项的类名（设置项），尺寸与悬停仍由宿主样式管。
				 * @param {(parts: { button: HTMLButtonElement, icon: HTMLSpanElement, label: HTMLSpanElement }) => object} [decorate] - 可选的 DOM 装饰/包裹回调，返回最终挂载的根节点。
				 * @returns {{ root: object, button: HTMLButtonElement, dispose: () => void }}
				 */
				function createAccountRestartItem(baseClass, decorate) {
					const button = document.createElement("button");
					button.type = "button";
					button.style.visibility = "hidden";
					button.setAttribute("role", "menuitem");
					button.setAttribute(marker, "1");
					button.className = baseClass;
					const icon = document.createElement("span");
					icon.setAttribute("aria-hidden", "true");
					// 2026-11-17：这个 span 是我们自己造的，拿不到官方图标容器的对齐规则 ——
					// 显式给 flex 居中 + svg 块级化，否则图标贴文字基线、视觉上偏高。
					icon.style.display = "inline-flex";
					icon.style.alignItems = "center";
					icon.style.justifyContent = "center";
					icon.style.flex = "0 0 auto";
					// Same fallback refresh glyph as Glyph(), with the host icon wrapper.
					const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
					svg.style.display = "block";
					// 2026-11-22：官方菜单图标视觉更小，16 会让我们的刷新环比「设置」齿轮大一圈。
					for (const [name, value] of Object.entries({width:"14",height:"14",viewBox:"0 0 16 16",fill:"none",stroke:"currentColor","stroke-width":"1","stroke-linecap":"round"})) svg.setAttribute(name, value);
					for (const d of deps.refreshPaths) {
						const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
						path.setAttribute("d", d); svg.appendChild(path);
					}
					icon.appendChild(svg);
					const label = document.createElement("span");
					button.appendChild(icon); button.appendChild(label);
					const root = typeof decorate === "function" ? (decorate({ button, icon, label }) ?? button) : button;
					const viewId = deps.restartStore.newViewId();
					const render = () => {
						const action = deps.restartStore.getSnapshot(viewId);
						const view = deps.entryAppearanceOf(action, "account");
						// 2026-12-23：可取消态（等待/倒计时/已暂停）账号菜单项显示「取消等待」且可点（不走旧的禁用「已锁定」）。
						const cancellable = isCancellable(action);
						label.textContent = view.label;
						button.disabled = cancellable ? false : view.disabled;
						button.className = baseClass;
						button.style.color = view.color;
						button.setAttribute("data-phase", view.phase);
						// 与标题栏/侧栏一致：可取消态只留短提示「点击取消这次重启等待」。
						button.title = cancellable ? t("headerCancelWaitHint") : view.title;
					};
					button.addEventListener("click", (event) => {
						event.stopPropagation();
						const snapshot = deps.restartStore.getSnapshot(viewId);
						if (isCancellable(snapshot)) { snapshot.cancelWait(); return; }
						snapshot.press();
					});
					deps.restartStore.bindTimer(deps.timer);
					render();
					const unsubscribe = deps.restartStore.subscribe(render, viewId, false);
					return {
						root,
						button,
						dispose: () => { try { unsubscribe?.(); } catch { /* already gone */ } try { root.remove(); } catch { /* already gone */ } },
					};
				}

				function probe(trigger, attempt = 0) {
                    traceEvent("probe","begin");
					if (active?.trigger === trigger && active.button.isConnected && (active.themed === true || active.viewport.firstElementChild === active.button)
						&& trigger.getAttribute("aria-expanded") === "true") { traceEvent("probe","already-active"); return; }
					cleanupOpen();
					cleanupOpen = () => {};
					let button = null;
					let observer = null;
					let unsubscribe = null;
					const cleanup = () => {
						cancelFrame();
						observer?.disconnect();
						unsubscribe?.();
						unsubscribe = null;
						button?.remove();
						if (active?.button === button) active = null;
					};
					try {
						if (!trigger.isConnected || trigger.getAttribute("aria-expanded") !== "true") { traceEvent("probe","trigger-not-open"); return; }
						if (document.querySelectorAll(triggerSelector).length !== 1) { traceEvent("probe","trigger-count"); return; }
						const menus = document.querySelectorAll(menuSelector);
						if (menus.length !== 1) { traceEvent("probe","menu-count"); return; }
						const menu = menus[0];
						// The current host portals the surface directly to body. A changed
						// portal layout is an unsupported structure, not a discovery task.
						if (menu.parentElement !== document.body) { traceEvent("probe","portal-parent"); return; }
						// 菜单已经挂上了，此刻能直接判断主题是否正在重绘它；
						// 判定放在打开时刻，用户关掉重绘设置后下次打开自动回到原生路径。
						if (deps.theme.ownsMenu(menu) === true) {
							cleanupOpen = deps.theme.probeMenu(trigger, menu, {
								createItem: createAccountRestartItem,
								setActive: (next) => { active = next; },
								clearActive: (target) => { if (active?.button === target) active = null; },
								nextFrame,
								cancelFrame,
								traceEvent,
							});
							return;
						}
						const seed = menu.querySelector('button[role="menuitem"]');
						if (!seed || menu.querySelector("[" + marker + "]")) { traceEvent("probe","menuitem-or-duplicate"); return; }
						const viewport = viewportOf(menu);
						if (!viewport || seed.closest('[role="presentation"]') !== viewport || viewport.parentElement !== menu) { traceEvent("probe","viewport-mismatch"); return; }
						// Reuse the ordinary Settings item's class so host sizing and hover
						// stay authoritative; never clone its id, children, or event handlers.
						const item = createAccountRestartItem(seed.className);
						button = item.button;
						unsubscribe = item.dispose;
						// Anchor to the container, independently of any particular official item.
						viewport.insertBefore(button, viewport.firstElementChild);
						active = {trigger, viewport, button};
                        traceEvent("probe","injected");
						const retry = () => {
							button.style.visibility = "hidden";
                            traceEvent("position","retry");
							cleanup();
							// 与旧实现同语义：锚点被破坏只重试一次（第二次失败彻底放弃，
							// 不无限循环）。
							if (attempt === 0) probe(trigger, 1);
						};
						observer = new MutationObserver(() => {
							if (!trigger.isConnected || trigger.getAttribute("aria-expanded") !== "true") { cleanup(); return }
							if (!menu.isConnected || !viewport.isConnected || viewportOf(menu) !== viewport
								|| viewport.firstElementChild !== button) retry();
						});
						observer.observe(document.body, { childList: true });
						observer.observe(menu, { childList: true, subtree: true });
						observer.observe(trigger, { attributes: true, attributeFilter: ["aria-expanded"] });
						cleanupOpen = cleanup;
						nextFrame(() => {
							if (!menu.isConnected || trigger.getAttribute("aria-expanded") !== "true") { cleanup(); return }
							if (viewportOf(menu) !== viewport || viewport.firstElementChild !== button) { retry(); return }
							button.style.visibility = "visible";
                            traceEvent("position","visible");traceEnd("visible");
						});
					} catch {
                        traceEvent("probe","dom-operation-failed");
						// DOM/observer APIs are an optional host boundary. Roll back only
						// our own node/subscription; leave the original menu untouched.
						cleanup();
					}
				}
				const armDiscovery = (trigger) => {
					stopDiscovery();
                    // Bound discovery for commits that occur after the document click.
                    // The click path also probes immediately: real rc.5 traces show the
                    // menu may already be committed, with no later body mutation at all.
					const observer = new MutationObserver((records) => {
                        if (traceSession !== null) { traceSession.bodyDeliveries++;traceSession.bodyRecords+=records.filter(record=>record.target===document.body).length; }
                        traceEvent("body","delivery");
						if (!trigger.isConnected || trigger.getAttribute("aria-expanded") !== "true") { stopDiscovery("trigger-not-open"); return; }
						// probe returns without side effects until the real menu
						// (with items and a valid viewport) is in place; on success
						// active is set — tear the discovery observer down then.
						probe(trigger);
						if (active !== null && active.trigger === trigger) stopDiscovery("injected");
					});
					try {
						observer.observe(document.body, { childList: true });
					} catch {
						observer.disconnect();
						return;
					}
					const timeout = window.setTimeout(() => { stopDiscovery("timeout"); }, DISCOVERY_WINDOW_MS);
					discovery = { observer, timeout };
				};
				const onClick = (event) => {
					const trigger = event.target.closest?.(triggerSelector);
					if (!trigger) return;
                    traceStart(trigger);
					if (active?.trigger === trigger && active.button.isConnected && (active.themed === true || active.viewport.firstElementChild === active.button)
						&& trigger.getAttribute("aria-expanded") === "true") { traceEnd("already-active"); return; }
					// 2026-10-30 flicker fix: arm a discovery observer on body right away.
					// The host portals the menu into body when it opens; the MO callback
					// runs before paint, so probe() injects synchronously in the same
					// commit — no setTimeout(0), no multi-frame stabilization.
					armDiscovery(trigger);
                    probe(trigger);
                    if (active !== null && active.trigger === trigger) stopDiscovery("injected");
				};
				document.addEventListener("click", onClick);
				// A menu may already be open when the plugin (re)loads.
				const openTrigger = document.querySelector(triggerSelector + '[aria-expanded="true"]');
				if (openTrigger) {
					if (document.querySelectorAll(menuSelector).length === 1) probe(openTrigger);
					else armDiscovery(openTrigger);
				}
				return () => {
					document.removeEventListener("click", onClick);
					stopDiscovery();
					cancelFrame();
					cleanupOpen();
                    traceEnd("disposed");
				};
			}
			return {
				start,
				setTraceEnabled(next) { menuTraceEnabled = next === true; },
			};
			}
			const AccountMenu = createAccountMenu({
				timer,
				theme: ClaudeTheme,
				entryAppearanceOf,
				refreshPaths: REFRESH_PATHS,
				restartStore,
				fetchJSON,
				prefsRoute: PREFS_ROUTE,
			});

			// ── §10.4 入口注册模块（EntryRegistry：开关 → 座位 / 权威对账 / 清理） ──
			function createEntryRegistry(deps) {
				// 2026-11-13：设置页那一行默认关闭 —— 已有侧栏底部、独立设置分区、账号菜单三个入口，
				// 通用设置里再放一行只是噪音，而且它只刷新状态、不重启（C 项一并修文案）。
				const defaults = { panel: true, footer: true, header: true, settingsRow: false, accountMenu: true, headerRefresh: false };
				const stored = deps.prefs.readStoredEntries();
				const switches = Object.assign({}, defaults, stored);
				const activeDisposers = Object.create(null);
				let accountMenuCleanup = () => {};
				let accountMenuActive = false;
				let entriesDisposed = false;
				// 2026-12-25：动态识别 sidebar.panellist 同槽撞号并自动避让（有上限防乒乓、只避不回跳）。
				const MAX_ORDER_ADJUSTS = 5;
				let panelOrder = null;
				let orderAdjustCount = 0;
				let reconcilingOrder = false;
				let panelWatchCleanup = () => {};
				let panelWatchActive = false;

				function takenPanelOrders() {
					const taken = new Set();
					if (typeof deps.slots.entriesOfSlot !== "function") return taken;
					let entries;
					try { entries = deps.slots.entriesOfSlot(PANEL_SLOT); } catch { return taken; }
					if (!Array.isArray(entries)) return taken;
					for (const entry of entries) {
						const opts = entry?.options;
						if (opts?.id === PANEL_ID) continue;
						const order = typeof opts?.order === "number" && Number.isFinite(opts.order) ? opts.order : 0;
						taken.add(order);
					}
					return taken;
				}

				function pickFreePanelOrder(taken, preferred = PANEL_ORDER) {
					let candidate = preferred;
					while (taken.has(candidate) && candidate < preferred + 100) candidate += 1;
					return candidate;
				}

				function mountPanelEntry(order) {
					panelOrder = order;
					return safeInject(PANEL_SLOT, () => deps.slots.register({
						name: PANEL_SLOT,
						id: PANEL_ID,
						order,
						label: () => deps.t("navLabel"),
					}, deps.views.footer.PanelGlyph));
				}

				function reconcilePanelOrder() {
					if (entriesDisposed || reconcilingOrder || switches.panel !== true) return;
					if (!Object.prototype.hasOwnProperty.call(activeDisposers, "panel")) return;
					if (orderAdjustCount >= MAX_ORDER_ADJUSTS) return;
					const taken = takenPanelOrders();
					if (panelOrder === null || !taken.has(panelOrder)) return;
					const nextOrder = pickFreePanelOrder(taken, Math.max(PANEL_ORDER, panelOrder + 1));
					if (nextOrder === panelOrder) return;
					reconcilingOrder = true;
					try {
						orderAdjustCount += 1;
						const oldDispose = activeDisposers.panel;
						delete activeDisposers.panel;
						try { oldDispose(); } catch { /* 已经撤掉了 */ }
						activeDisposers.panel = mountPanelEntry(nextOrder);
					} finally {
						reconcilingOrder = false;
					}
				}

				function stopPanelWatch() {
					if (!panelWatchActive) return;
					panelWatchActive = false;
					try { panelWatchCleanup(); } catch { /* 已经撤掉了 */ }
					panelWatchCleanup = () => {};
				}

				function ensurePanelWatch() {
					if (panelWatchActive || typeof deps.slots.subscribe !== "function") return;
					try {
						const unsubscribe = deps.slots.subscribe(PANEL_SLOT, reconcilePanelOrder);
						if (typeof unsubscribe === "function") {
							panelWatchCleanup = unsubscribe;
							panelWatchActive = true;
						}
					} catch { /* 宿主不支持订阅：退回静态 PANEL_ORDER */ }
				}

				/** 撤掉已经注册的入口。 */
				function clearEntries() {
					stopPanelWatch();
					accountMenuCleanup();
					accountMenuCleanup = () => {};
					accountMenuActive = false;
					for (const key of Object.keys(activeDisposers)) {
						try {
							activeDisposers[key]();
						} catch {
							/* 已经撤掉了 */
						}
						delete activeDisposers[key];
					}
					panelOrder = null;
				}

				/**
				 * 单个入口的注册（2026-12-13）。
				 * 宿主删掉/改名某个槽时，一个入口失败不该拖垮其余入口；失败返回空 disposer 并留日志。
				 */
				function safeInject(slotName, factory) {
					try {
						return deps.slots.inject(slotName, factory);
					} catch (error) {
						try { console.error("dsh-desktop-restart: slot " + slotName + " could not be registered", error); } catch { /* 控制台不可用 */ }
						return () => {};
					}
				}

				/** 按槽增量同步：未变化的入口绝不卸载重注册（避免同 order 时在侧栏末尾来回跳位）。 */
				function syncSlot(key, wanted, mount) {
					const mounted = Object.prototype.hasOwnProperty.call(activeDisposers, key);
					if (wanted && !mounted) {
						activeDisposers[key] = mount();
					} else if (!wanted && mounted) {
						const dispose = activeDisposers[key];
						delete activeDisposers[key];
						try {
							dispose();
						} catch {
							/* 已经撤掉了 */
						}
					}
				}

				function applyEntries() {
					const wantAccountMenu = switches.accountMenu === true;
					if (wantAccountMenu && !accountMenuActive) {
						accountMenuCleanup = deps.accountMenu.start();
						accountMenuActive = true;
					} else if (!wantAccountMenu && accountMenuActive) {
						accountMenuCleanup();
						accountMenuCleanup = () => {};
						accountMenuActive = false;
					}
					// 2026-12-18：官方 Toast 轻提示挂在外壳浮层上（只在 store 有提示时画东西，不占位置）。
					syncSlot("toast", true, () => safeInject(SHELL_OVERLAY_SLOT, () => deps.slots.register({
						name: SHELL_OVERLAY_SLOT,
						id: ID + ".toast",
					}, deps.views.overlay.RestartToastOverlay)));
					// 2026-12-08：主区面板页常驻注册 —— 侧栏入口关掉后仍可从设置页打开。
					syncSlot("main", true, () => safeInject(MAIN_SLOT, () => deps.slots.register({
						name: MAIN_SLOT,
						key: PANEL_ID,
					}, deps.views.panel.RestartPanel)));
					syncSlot("panel", switches.panel === true, () => {
						const taken = takenPanelOrders();
						const order = pickFreePanelOrder(taken, PANEL_ORDER);
						reconcilingOrder = true;
						try {
							return mountPanelEntry(order);
						} finally {
							reconcilingOrder = false;
						}
					});
					if (switches.panel === true) ensurePanelWatch();
					else stopPanelWatch();
					syncSlot("footer", switches.footer === true, () => safeInject(SIDEBAR_FOOTER_SLOT, () => deps.slots.register({
						name: SIDEBAR_FOOTER_SLOT,
						id: ID,
						order: 100,
						label: deps.t("navLabel"),
					}, deps.views.footer.SidebarRestartAction)));
					// order < 20：排在内置 jobs 插件「N 个后台任务」之前，避免按钮被往右顶。
					syncSlot("header", switches.header === true, () => safeInject(HEADER_SLOT, () => deps.slots.register({
						name: HEADER_SLOT,
						id: ID,
						order: 15,
					}, deps.views.header.HeaderRestartButton)));
					syncSlot("settingsRow", switches.settingsRow === true, () => safeInject(SETTINGS_SLOT, () => deps.slots.register({
						name: SETTINGS_SLOT,
						id: ID,
						order: 91,
					}, deps.views.settings.SettingsRestartRow)));
				}

				function runLegacyImport(legacy, legacyHide) {
					deps.prefs.importLegacyChoices(legacy, legacyHide).then((result) => {
						if (entriesDisposed) return;
						if (!result.ok) return; // 失败保留原迁移输入：下次启动按未存键重试
						Object.assign(stored, result.entries ?? {});
						for (const key of ENTRY_KEYS) if (typeof stored[key] === "boolean") switches[key] = stored[key];
						applyEntries();
						if (result.hideContactStored === true) {
							deps.prefs.applyHideContact(result.hideContact === true, false);
						}
					});
				}

				function reconcileStatus(status) {
					if (entriesDisposed) return;
					deps.accountMenu.setTraceEnabled(status.menuTraceEnabled === true);
					// 2026-11-15 B1/B2：三段权威策略（宿主已存键权威覆盖 / 未存键一次性迁移 / 旧宿主缓存优先）。
					if (typeof status.entriesSavedKeys === "object") {
						const savedKeys = status.entriesSavedKeys;
						let hostChanged = false;
						for (const key of ENTRY_KEYS) {
							if (typeof status.entries?.[key] !== "boolean") continue;
							if (!savedKeys.includes(key)) continue;
							if (switches[key] !== status.entries[key]) { switches[key] = status.entries[key]; hostChanged = true; }
							stored[key] = status.entries[key];
						}
						if (hostChanged) applyEntries();
						const pendingKeys = ENTRY_KEYS.filter((key) => !savedKeys.includes(key) && typeof deps.prefs.readStoredEntries()[key] === "boolean");
						const legacyHide = deps.prefs.readHideContactCacheValue();
						const needImport = pendingKeys.length > 0 || (typeof status.hideContactStored === "boolean" && status.hideContactStored === false && legacyHide !== null);
						if (needImport && !deps.prefs.hasLegacyImportStarted()) {
							deps.prefs.markLegacyImportStarted();
							const legacy = {};
							for (const key of pendingKeys) legacy[key] = deps.prefs.readStoredEntries()[key];
							runLegacyImport(legacy, legacyHide);
						}
						try {
							const cache = {};
							for (const key of ENTRY_KEYS) if (typeof switches[key] === "boolean") cache[key] = switches[key];
							window.localStorage.setItem(ENTRY_STORE_KEY, JSON.stringify(cache));
						} catch { /* 缓存不可写：宿主为权威，下次加载对账 */ }
					} else if (status.entriesStored === false && !deps.prefs.hasLegacyImportStarted()) {
						deps.prefs.markLegacyImportStarted();
						const legacy = deps.prefs.readStoredEntries();
						const legacyHide = deps.prefs.readHideContactCacheValue();
						if (Object.keys(legacy).length > 0 || legacyHide !== null) {
							runLegacyImport(legacy, legacyHide);
						}
					} else if (typeof status.entriesStored !== "boolean") {
						if (status.entries === undefined) return;
						let changed = false;
						for (const key of ENTRY_KEYS) {
							if (Object.prototype.hasOwnProperty.call(stored, key)) continue;
							if (typeof status.entries[key] !== "boolean") continue;
							if (switches[key] !== status.entries[key]) { switches[key] = status.entries[key]; changed = true; }
						}
						if (changed) applyEntries();
					}
					// 2026-11-15 C1：宿主已保存的反馈开关是权威。
					try {
						if (status.hideContactStored === true) {
							deps.prefs.applyHideContact(status.hideContact, true);
						}
					} catch { /* 缓存不可写或读取受限：下次加载对账 */ }
					// 2026-12-19：宿主已保存的「隐藏 NodeJS 诊断按钮」开关是权威。
					try {
						if (status.hideNodeInspectorStored === true) {
							deps.prefs.applyHideNodeInspector(status.hideNodeInspector === true, true);
						}
					} catch { /* 缓存不可写或读取受限：下次加载对账 */ }
				}

				function dispose() {
					entriesDisposed = true;
					clearEntries();
				}

				return { switches, stored, applyEntries, clearEntries, safeInject, reconcileStatus, dispose };
			}

			const EntryRegistry = createEntryRegistry({
				slots,
				views: Views,
				accountMenu: AccountMenu,
				prefs: Prefs,
				hostApi: HostApi,
				t,
			});
			EntryRegistry.applyEntries();
			ctx.effect(() => () => EntryRegistry.dispose());

			// 按用户保存的开关隐藏账号菜单反馈项（新用户默认关闭）。
			if (Prefs.isHideContactOn()) Prefs.startHider();
			ctx.effect(() => () => Prefs.stopHider());
			// 2026-12-19：同样按保存的开关隐藏右下角的 NodeJS 诊断悬浮按钮（默认不藏）。
			if (Prefs.isHideInspectorOn()) Prefs.startInspectorHider();
			ctx.effect(() => () => Prefs.stopInspectorHider());

			// 插件自己的设置分区（开关页）—— 它本身不受开关影响，否则关掉就回不来了。
			ctx.effect(() => EntryRegistry.safeInject(SETTINGS_SECTION_SLOT, () => slots.register({
				name: SETTINGS_SECTION_SLOT,
				id: ID,
				order: 90,
				label: () => t("pluginName"),
			}, Views.settings.SettingsSection)));
			// DSH 0.3.0+ 左侧设置导航专属图标（老宿主缺该插槽时由 safeInject 静默兜底）。
			ctx.effect(() => EntryRegistry.safeInject(SETTINGS_SECTION_ICON_SLOT, () => slots.register({
				name: SETTINGS_SECTION_ICON_SLOT,
				id: ID,
			}, Views.settings.SettingsSectionIcon)));

			// 问一次宿主，把 config 里的默认值合进来（本机选过的以本机为准）。
			HostApi.fetchStatus().then((status) => EntryRegistry.reconcileStatus(status), () => {});
		}

		// ── §11 导出（plain-Cordis 插件对象） ────────────────────────────────
		module.exports = { name: ID, inject: ["slots", "locale"], apply };
		return module.exports;
	}
});
