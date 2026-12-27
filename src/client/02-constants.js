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

