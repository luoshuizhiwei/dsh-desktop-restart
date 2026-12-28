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
