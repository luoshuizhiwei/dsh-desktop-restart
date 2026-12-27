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

