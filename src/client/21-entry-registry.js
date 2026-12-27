			// ── §10.4 入口注册模块（EntryRegistry：开关 → 座位 / 权威对账 / 清理） ──
			function createEntryRegistry(deps) {
				// 2026-11-13：设置页那一行默认关闭 —— 已有侧栏底部、独立设置分区、账号菜单三个入口，
				// 通用设置里再放一行只是噪音，而且它只刷新状态、不重启（C 项一并修文案）。
				const defaults = { panel: true, footer: true, header: true, settingsRow: false, accountMenu: true, headerRefresh: false };
				const stored = deps.prefs.readStoredEntries();
				const switches = Object.assign({}, defaults, stored);
				const activeDisposers = Object.create(null);
				let accountMenuCleanup = () => {};
				let accountMenuActive = false;
				let entriesDisposed = false;
				// 2026-12-25：动态识别 sidebar.panellist 同槽撞号并自动避让（有上限防乒乓、只避不回跳）。
				const MAX_ORDER_ADJUSTS = 5;
				let panelOrder = null;
				let orderAdjustCount = 0;
				let reconcilingOrder = false;
				let panelWatchCleanup = () => {};
				let panelWatchActive = false;

				function takenPanelOrders() {
					const taken = new Set();
					if (typeof deps.slots.entriesOfSlot !== "function") return taken;
					let entries;
					try { entries = deps.slots.entriesOfSlot(PANEL_SLOT); } catch { return taken; }
					if (!Array.isArray(entries)) return taken;
					for (const entry of entries) {
						const opts = entry?.options;
						if (opts?.id === PANEL_ID) continue;
						const order = typeof opts?.order === "number" && Number.isFinite(opts.order) ? opts.order : 0;
						taken.add(order);
					}
					return taken;
				}

				function pickFreePanelOrder(taken, preferred = PANEL_ORDER) {
					let candidate = preferred;
					while (taken.has(candidate) && candidate < preferred + 100) candidate += 1;
					return candidate;
				}

				function mountPanelEntry(order) {
					panelOrder = order;
					return safeInject(PANEL_SLOT, () => deps.slots.register({
						name: PANEL_SLOT,
						id: PANEL_ID,
						order,
						label: () => deps.t("navLabel"),
					}, deps.views.footer.PanelGlyph));
				}

				function reconcilePanelOrder() {
					if (entriesDisposed || reconcilingOrder || switches.panel !== true) return;
					if (!Object.prototype.hasOwnProperty.call(activeDisposers, "panel")) return;
					if (orderAdjustCount >= MAX_ORDER_ADJUSTS) return;
					const taken = takenPanelOrders();
					if (panelOrder === null || !taken.has(panelOrder)) return;
					const nextOrder = pickFreePanelOrder(taken, Math.max(PANEL_ORDER, panelOrder + 1));
					if (nextOrder === panelOrder) return;
					reconcilingOrder = true;
					try {
						orderAdjustCount += 1;
						const oldDispose = activeDisposers.panel;
						delete activeDisposers.panel;
						try { oldDispose(); } catch { /* 已经撤掉了 */ }
						activeDisposers.panel = mountPanelEntry(nextOrder);
					} finally {
						reconcilingOrder = false;
					}
				}

				function stopPanelWatch() {
					if (!panelWatchActive) return;
					panelWatchActive = false;
					try { panelWatchCleanup(); } catch { /* 已经撤掉了 */ }
					panelWatchCleanup = () => {};
				}

				function ensurePanelWatch() {
					if (panelWatchActive || typeof deps.slots.subscribe !== "function") return;
					try {
						const unsubscribe = deps.slots.subscribe(PANEL_SLOT, reconcilePanelOrder);
						if (typeof unsubscribe === "function") {
							panelWatchCleanup = unsubscribe;
							panelWatchActive = true;
						}
					} catch { /* 宿主不支持订阅：退回静态 PANEL_ORDER */ }
				}

				/** 撤掉已经注册的入口。 */
				function clearEntries() {
					stopPanelWatch();
					accountMenuCleanup();
					accountMenuCleanup = () => {};
					accountMenuActive = false;
					for (const key of Object.keys(activeDisposers)) {
						try {
							activeDisposers[key]();
						} catch {
							/* 已经撤掉了 */
						}
						delete activeDisposers[key];
					}
					panelOrder = null;
				}

				/**
				 * 单个入口的注册（2026-12-13）。
				 * 宿主删掉/改名某个槽时，一个入口失败不该拖垮其余入口；失败返回空 disposer 并留日志。
				 */
				function safeInject(slotName, factory) {
					try {
						return deps.slots.inject(slotName, factory);
					} catch (error) {
						try { console.error("dsh-desktop-restart: slot " + slotName + " could not be registered", error); } catch { /* 控制台不可用 */ }
						return () => {};
					}
				}

				/** 按槽增量同步：未变化的入口绝不卸载重注册（避免同 order 时在侧栏末尾来回跳位）。 */
				function syncSlot(key, wanted, mount) {
					const mounted = Object.prototype.hasOwnProperty.call(activeDisposers, key);
					if (wanted && !mounted) {
						activeDisposers[key] = mount();
					} else if (!wanted && mounted) {
						const dispose = activeDisposers[key];
						delete activeDisposers[key];
						try {
							dispose();
						} catch {
							/* 已经撤掉了 */
						}
					}
				}

				function applyEntries() {
					const wantAccountMenu = switches.accountMenu === true;
					if (wantAccountMenu && !accountMenuActive) {
						accountMenuCleanup = deps.accountMenu.start();
						accountMenuActive = true;
					} else if (!wantAccountMenu && accountMenuActive) {
						accountMenuCleanup();
						accountMenuCleanup = () => {};
						accountMenuActive = false;
					}
					// 2026-12-18：官方 Toast 轻提示挂在外壳浮层上（只在 store 有提示时画东西，不占位置）。
					syncSlot("toast", true, () => safeInject(SHELL_OVERLAY_SLOT, () => deps.slots.register({
						name: SHELL_OVERLAY_SLOT,
						id: ID + ".toast",
					}, deps.views.overlay.RestartToastOverlay)));
					// 2026-12-08：主区面板页常驻注册 —— 侧栏入口关掉后仍可从设置页打开。
					syncSlot("main", true, () => safeInject(MAIN_SLOT, () => deps.slots.register({
						name: MAIN_SLOT,
						key: PANEL_ID,
					}, deps.views.panel.RestartPanel)));
					syncSlot("panel", switches.panel === true, () => {
						const taken = takenPanelOrders();
						const order = pickFreePanelOrder(taken, PANEL_ORDER);
						reconcilingOrder = true;
						try {
							return mountPanelEntry(order);
						} finally {
							reconcilingOrder = false;
						}
					});
					if (switches.panel === true) ensurePanelWatch();
					else stopPanelWatch();
					syncSlot("footer", switches.footer === true, () => safeInject(SIDEBAR_FOOTER_SLOT, () => deps.slots.register({
						name: SIDEBAR_FOOTER_SLOT,
						id: ID,
						order: 100,
						label: deps.t("navLabel"),
					}, deps.views.footer.SidebarRestartAction)));
					// order < 20：排在内置 jobs 插件「N 个后台任务」之前，避免按钮被往右顶。
					syncSlot("header", switches.header === true, () => safeInject(HEADER_SLOT, () => deps.slots.register({
						name: HEADER_SLOT,
						id: ID,
						order: 15,
					}, deps.views.header.HeaderRestartButton)));
					syncSlot("settingsRow", switches.settingsRow === true, () => safeInject(SETTINGS_SLOT, () => deps.slots.register({
						name: SETTINGS_SLOT,
						id: ID,
						order: 91,
					}, deps.views.settings.SettingsRestartRow)));
				}

				function runLegacyImport(legacy, legacyHide) {
					deps.prefs.importLegacyChoices(legacy, legacyHide).then((result) => {
						if (entriesDisposed) return;
						if (!result.ok) return; // 失败保留原迁移输入：下次启动按未存键重试
						Object.assign(stored, result.entries ?? {});
						for (const key of ENTRY_KEYS) if (typeof stored[key] === "boolean") switches[key] = stored[key];
						applyEntries();
						if (result.hideContactStored === true) {
							deps.prefs.applyHideContact(result.hideContact === true, false);
						}
					});
				}

				function reconcileStatus(status) {
					if (entriesDisposed) return;
					deps.accountMenu.setTraceEnabled(status.menuTraceEnabled === true);
					// 2026-11-15 B1/B2：三段权威策略（宿主已存键权威覆盖 / 未存键一次性迁移 / 旧宿主缓存优先）。
					if (typeof status.entriesSavedKeys === "object") {
						const savedKeys = status.entriesSavedKeys;
						let hostChanged = false;
						for (const key of ENTRY_KEYS) {
							if (typeof status.entries?.[key] !== "boolean") continue;
							if (!savedKeys.includes(key)) continue;
							if (switches[key] !== status.entries[key]) { switches[key] = status.entries[key]; hostChanged = true; }
							stored[key] = status.entries[key];
						}
						if (hostChanged) applyEntries();
						const pendingKeys = ENTRY_KEYS.filter((key) => !savedKeys.includes(key) && typeof deps.prefs.readStoredEntries()[key] === "boolean");
						const legacyHide = deps.prefs.readHideContactCacheValue();
						const needImport = pendingKeys.length > 0 || (typeof status.hideContactStored === "boolean" && status.hideContactStored === false && legacyHide !== null);
						if (needImport && !deps.prefs.hasLegacyImportStarted()) {
							deps.prefs.markLegacyImportStarted();
							const legacy = {};
							for (const key of pendingKeys) legacy[key] = deps.prefs.readStoredEntries()[key];
							runLegacyImport(legacy, legacyHide);
						}
						try {
							const cache = {};
							for (const key of ENTRY_KEYS) if (typeof switches[key] === "boolean") cache[key] = switches[key];
							window.localStorage.setItem(ENTRY_STORE_KEY, JSON.stringify(cache));
						} catch { /* 缓存不可写：宿主为权威，下次加载对账 */ }
					} else if (status.entriesStored === false && !deps.prefs.hasLegacyImportStarted()) {
						deps.prefs.markLegacyImportStarted();
						const legacy = deps.prefs.readStoredEntries();
						const legacyHide = deps.prefs.readHideContactCacheValue();
						if (Object.keys(legacy).length > 0 || legacyHide !== null) {
							runLegacyImport(legacy, legacyHide);
						}
					} else if (typeof status.entriesStored !== "boolean") {
						if (status.entries === undefined) return;
						let changed = false;
						for (const key of ENTRY_KEYS) {
							if (Object.prototype.hasOwnProperty.call(stored, key)) continue;
							if (typeof status.entries[key] !== "boolean") continue;
							if (switches[key] !== status.entries[key]) { switches[key] = status.entries[key]; changed = true; }
						}
						if (changed) applyEntries();
					}
					// 2026-11-15 C1：宿主已保存的反馈开关是权威。
					try {
						if (status.hideContactStored === true) {
							deps.prefs.applyHideContact(status.hideContact, true);
						}
					} catch { /* 缓存不可写或读取受限：下次加载对账 */ }
					// 2026-12-19：宿主已保存的「隐藏 NodeJS 诊断按钮」开关是权威。
					try {
						if (status.hideNodeInspectorStored === true) {
							deps.prefs.applyHideNodeInspector(status.hideNodeInspector === true, true);
						}
					} catch { /* 缓存不可写或读取受限：下次加载对账 */ }
				}

				function dispose() {
					entriesDisposed = true;
					clearEntries();
				}

				return { switches, stored, applyEntries, clearEntries, safeInject, reconcileStatus, dispose };
			}

			const EntryRegistry = createEntryRegistry({
				slots,
				views: Views,
				accountMenu: AccountMenu,
				prefs: Prefs,
				hostApi: HostApi,
				t,
			});
			EntryRegistry.applyEntries();
			ctx.effect(() => () => EntryRegistry.dispose());

			// 按用户保存的开关隐藏账号菜单反馈项（新用户默认关闭）。
			if (Prefs.isHideContactOn()) Prefs.startHider();
			ctx.effect(() => () => Prefs.stopHider());
			// 2026-12-19：同样按保存的开关隐藏右下角的 NodeJS 诊断悬浮按钮（默认不藏）。
			if (Prefs.isHideInspectorOn()) Prefs.startInspectorHider();
			ctx.effect(() => () => Prefs.stopInspectorHider());

			// 插件自己的设置分区（开关页）—— 它本身不受开关影响，否则关掉就回不来了。
			ctx.effect(() => EntryRegistry.safeInject(SETTINGS_SECTION_SLOT, () => slots.register({
				name: SETTINGS_SECTION_SLOT,
				id: ID,
				order: 90,
				label: () => t("pluginName"),
			}, Views.settings.SettingsSection)));
			// DSH 0.3.0+ 左侧设置导航专属图标（老宿主缺该插槽时由 safeInject 静默兜底）。
			ctx.effect(() => EntryRegistry.safeInject(SETTINGS_SECTION_ICON_SLOT, () => slots.register({
				name: SETTINGS_SECTION_ICON_SLOT,
				id: ID,
			}, Views.settings.SettingsSectionIcon)));

			// 问一次宿主，把 config 里的默认值合进来（本机选过的以本机为准）。
			HostApi.fetchStatus().then((status) => EntryRegistry.reconcileStatus(status), () => {});
		}

		// ── §11 导出（plain-Cordis 插件对象） ────────────────────────────────
		module.exports = { name: ID, inject: ["slots", "locale"], apply };
		return module.exports;
	}
});
