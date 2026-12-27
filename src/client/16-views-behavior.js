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
				const INITIAL_VALUES = { countdown: 0, warnExpire: 15, hours: 0, restartAt: "", shutdownAt: "", force: false, warn: true, badge: true, on: { hours: false, restartAt: false, shutdownAt: false } };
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
					const { key, id, label, hint, extraClass = "", saved, draft, editing, fields, nextRuns, onDraftChange, onBeginEdit, onDiscardEdit, onSaveField, onToggleForce, onToggleWarn, onToggleBadge, onToggleSchedule } = ctx;
					const state = fields[key] ?? {};
					const isEditing = editing === key;
					const isDirty = String(draft[key]) !== String(saved[key]);
					const enabledFlag = saved.on?.[key] === true;
					const toggleOnly = isToggle(key);
					let control = null;
					let nextLine = null;
					if (!toggleOnly) {
						if (!isEditing) {
							const paused = isSchedule(key) && !enabledFlag;
							const text = valueText(saved, key);
							const hasValue = paused ? text !== t("notSet") : true;
							const nextRun = isSchedule(key) && !paused ? nextRuns.find((item) => item?.key === key) ?? null : null;
							nextLine = nextRun !== null && nextRun.at
								? React.createElement("span", { className: "dshdr-field-next", "data-soon": scheduleIsImminent(nextRun, saved.warn === false) ? "1" : "0" },
									t("nextRunLine", { when: nextWhenOf(nextRun.at) + " · " + remainTextOf(nextRun.inMs) }))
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
					const hasActivePlan = saved.on?.hours === true || saved.on?.restartAt === true || saved.on?.shutdownAt === true;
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
						state.error ? React.createElement("p", { className: "dshdr-field-hint dshdr-field-error", "data-tone": "error", role: "alert" }, state.error) : null);
				}
				const planLabelOf = (key) => (key === "hours" ? t("schedRestartHours") : key === "restartAt" ? t("schedRestartAt") : t("schedShutdownAt"));
				const planRank = (key) => (key === "shutdownAt" ? 0 : key === "restartAt" ? 1 : 2);
				function summarizeSchedules(nextRuns, saved) {
					const list = Array.isArray(nextRuns) ? nextRuns : [];
					const postponed = list.find((item) => item?.source === "postponed" && Number.isFinite(Date.parse(item?.at)));
					if (postponed) {
						const when = nextWhenOf(postponed.at) + (Number.isFinite(postponed.inMs) ? " · " + remainTextOf(postponed.inMs) : "");
						return { tone: "info", text: t("schedSummaryPostponed", { kind: scheduleKindOf(postponed.kind), when }) };
					}
					const active = list
						.filter((item) => isSchedule(item?.key) && saved?.on?.[item.key] === true && Number.isFinite(Date.parse(item?.at)))
						.map((item) => ({ ...item, ms: Date.parse(item.at) }))
						.sort((a, b) => a.ms - b.ms || planRank(a.key) - planRank(b.key));
					if (active.length < 2) return null;
					const [first, second] = active;
					const firstLabel = planLabelOf(first.key);
					const secondLabel = planLabelOf(second.key);
					const firstAt = nextWhenOf(first.at);
					const firstWhen = firstAt + (Number.isFinite(first.inMs) ? " · " + remainTextOf(first.inMs) : "");
					const diffMs = Math.max(0, second.ms - first.ms);
					if (diffMs === 0) {
						return { tone: "warn", text: t("schedSummaryOverlap", { n: String(active.length), first: firstLabel, second: secondLabel, at: firstAt }) };
					}
					if (diffMs < 60_000) {
						return { tone: "warn", text: t("schedSummaryNearTie", { n: String(active.length), first: firstLabel, second: secondLabel, when: firstWhen }) };
					}
					if (diffMs <= 3_600_000) {
						const gapMins = diffMs / 60_000;
						// 1–2 分钟区间保留一位小数（61–89s 不再笼统显示「1 分钟」）；其余仍按整数分钟。
						const gap = gapMins < 2
							? String(Math.max(1, Math.round(gapMins * 10) / 10))
							: String(Math.round(gapMins));
						const key = first.kind === "restart" && second.kind === "restart"
							? "schedSummaryCloseRestart"
							: first.kind === "shutdown" ? "schedSummaryCloseMixed" : "schedSummaryCloseMixedRestartFirst";
						return { tone: "warn", text: t(key, { n: String(active.length), first: firstLabel, second: secondLabel, when: firstWhen, gap }) };
					}
					return { tone: "info", text: t("schedSummaryMulti", { n: String(active.length), first: firstLabel, when: firstWhen }) };
				}
				return { INITIAL_VALUES, isSchedule, isValid, queryOf, flagQueryOf, renderField, summarizeSchedules };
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
				};
				const field = (key, id, label, hint, extraClass = "") => BehaviorFormCore.renderField({ ...fieldProps, key, id, label, hint, extraClass });
				const manualRows = [
					field("countdown", "dshdr-countdown", t("countdownSetting"), t("countdownHint")),
					field("warnExpire", "dshdr-warn-expire", t("warnExpireSetting"), t("warnExpireHint")),
				];
				const schedulePlanRows = [
					field("hours", "dshdr-sched-hours", t("schedRestartHours"), t("schedHoursHint")),
					field("restartAt", "dshdr-sched-restart", t("schedRestartAt"), t("schedRestartHint")),
					field("shutdownAt", "dshdr-sched-shutdown", t("schedShutdownAt"), t("schedShutdownHint")),
				];
				const scheduleBehaviorRows = [
					field("force", "dshdr-sched-force", t("schedForceTitle"), t("schedForceHint")),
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
					on: {
						hours: typeof status.schedule.on?.hours === "boolean" ? status.schedule.on.hours === true : Number(status.schedule.restartHours) > 0,
						restartAt: typeof status.schedule.on?.restartAt === "boolean" ? status.schedule.on.restartAt === true : String(status.schedule.restartAt ?? "") !== "",
						shutdownAt: typeof status.schedule.on?.shutdownAt === "boolean" ? status.schedule.on.shutdownAt === true : String(status.schedule.shutdownAt ?? "") !== "",
					},
				};
			}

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
			function TimeField({id, value, label, disabled, onChange}) {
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
					 * ↑↓ 在当前列上下改值、Enter 收起。箭头改值时面板**不关** ——
					 * 让人能连着调，Enter 才算定稿。
					 * @param {object} event - 键盘事件。
					 */
					const onKey = (event) => {
						if (event.key === "Escape") {
							if (typeof event.preventDefault === "function") event.preventDefault();
							if (typeof event.stopPropagation === "function") event.stopPropagation();
							closeAndFocusTrigger();
							return;
						}
						if (event.key === "Enter") {
							const target = event?.target;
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
					document.addEventListener("mousedown", onDown, true);
					document.addEventListener("keydown", onKey, true);
					if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
						window.addEventListener("scroll", onScroll, true);
						window.addEventListener("resize", onScroll);
					}
					return () => {
						document.removeEventListener("mousedown", onDown, true);
						document.removeEventListener("keydown", onKey, true);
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
							React.createElement("button", { type: "button", className: "dshdr-time-clear", onClick: () => { onChange(""); closeAndFocusTrigger(); } }, t("schedClearTime")),
							React.createElement("button", { type: "button", className: "dshdr-time-done", onClick: closeAndFocusTrigger }, t("schedTimeDone")))) : null);
			}

