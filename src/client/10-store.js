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

