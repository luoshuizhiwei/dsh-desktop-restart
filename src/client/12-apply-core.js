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

