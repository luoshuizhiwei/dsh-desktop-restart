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

