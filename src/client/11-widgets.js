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

