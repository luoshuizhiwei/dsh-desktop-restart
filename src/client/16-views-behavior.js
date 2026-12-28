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

