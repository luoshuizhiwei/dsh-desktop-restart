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

