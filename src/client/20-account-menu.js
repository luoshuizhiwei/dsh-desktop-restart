			// ── §10.3 账号菜单通用注入模块（AccountMenu，窄接口） ───────────────
			/** Best effort DOM boundary: never modify a host node or its handlers.
			 * Only a click on the verified account launcher arms a short-lived
			 * discovery observer (body childList, non-recursive, max 500ms).
			 * 2026-10-30 flicker fix: the menu item is injected synchronously in the
			 * MutationObserver callback that fires when the host adds the menu to
			 * body — React commits DOM synchronously and MO callbacks run before
			 * paint, so the user never sees a frame without our item (the old
			 * setTimeout(0)+two-frame stabilization injected after first paint,
			 * pushing official items down one row — the reported flicker).
			 * No polling, no network, no observer while the menu is closed.
			 */
			function createAccountMenu(deps) {
			let menuTraceEnabled = false;
			let menuTraceSequence = 0;
			function start() {
				if (typeof document === "undefined" || typeof document.addEventListener !== "function" || typeof MutationObserver !== "function" || typeof window.requestAnimationFrame !== "function" || typeof window.cancelAnimationFrame !== "function") { return () => {}; }
				// 注意：这里**不再**因为皮肤存在就整体退出。皮肤的「重绘账户区」是
				// 用户随时可开关的设置项，启动那一刻的状态不代表之后的状态。监听与
				// 观察器始终挂着，真正的取舍放在 probe() 里逐次判定 —— 菜单一打开
				// 就知道皮肤容器在不在，关掉重绘后下一次打开就自动恢复注入。
				const triggerSelector = 'button[aria-haspopup="menu"][data-signed-out][data-collapsed]';
				const menuSelector = '[role="menu"][data-menu-material]';
				const marker = "data-dshdr-account-inject";
				const DISCOVERY_WINDOW_MS = 500;
				let discovery = null;      // {observer, timeout} while waiting for the menu
				let frame = null;
				let cleanupOpen = () => {};
				let active = null;
                let traceSession = null;
                const traceEvent = (type, outcome) => {
                    if (traceSession === null) return;
                    const trigger = traceSession.trigger;
                    const menus = document.querySelectorAll(menuSelector);
                    const menu = menus.length === 1 ? menus[0] : null;
                    const item = menu?.querySelector('button[role="menuitem"]');
                    const viewport = menu ? viewportOf(menu) : null;
                    traceSession.events.push({at:Date.now(),type,outcome,
                        expanded:trigger.getAttribute("aria-expanded"),connected:trigger.isConnected,menus:menus.length,
                        menuitem:!!item,viewport:!!viewport && item?.closest('[role="presentation"]') === viewport,
                        bodyDeliveries:traceSession.bodyDeliveries,bodyRecords:traceSession.bodyRecords,
                        injected:active?.button.isConnected === true,first:active?.viewport.firstElementChild === active?.button && active !== null,
                        visibility:active?.button.style.visibility ?? null});
                    if (traceSession.events.length > 80) traceSession.events.pop();
                };
                const traceEnd = (endReason) => {
                    if (traceSession === null) return;
                    traceEvent("end",endReason);
                    const session = traceSession;
                    traceSession = null;
                    // Upload only after observation ends; never block probing or painting.
                    const send = async () => {
                        let chunk = [];
                        const payload = events => JSON.stringify({id:session.id,startedAt:session.startedAt,endReason,events});
                        const upload = async events => {
                            const {response} = await deps.fetchJSON(deps.prefsRoute + "?menuTrace=" + encodeURIComponent(payload(events)),{method:"POST",credentials:"same-origin",skipStatusInvalidation:true});
                            if (!response.ok) throw new Error("menu-trace-upload-failed");
                        };
                        for (const event of session.events) {
                            if (chunk.length && encodeURIComponent(payload([...chunk,event])).length > 1750) { await upload(chunk);chunk=[]; }
                            chunk.push(event);
                        }
                        if (chunk.length) await upload(chunk);
                    };
                    send().catch(() => { console.warn("menu trace upload failed; capture is incomplete"); });
                };
                const traceStart = trigger => {
                    if (!menuTraceEnabled) return;
                    traceEnd("next-click");
                    const startedAt=Date.now();
                    traceSession={id:String(startedAt)+"-"+String(++menuTraceSequence),startedAt,trigger,bodyDeliveries:0,bodyRecords:0,events:[]};
                    traceEvent("click","received");
                };
				// The first presentation child is the item viewport. Decorative material
				// layers may precede it; a later presentation child is an optional footer.
				const viewportOf = menu => Array.from(menu.children).find(child => child.getAttribute("role") === "presentation") ?? null;
				const cancelFrame = () => {
					if (frame !== null) window.cancelAnimationFrame(frame);
					frame = null;
				};
				const nextFrame = (run) => {
					cancelFrame();
					frame = window.requestAnimationFrame(() => { frame = null; run() });
				};
				const stopDiscovery = (reason = "rearmed") => {
					if (discovery === null) return;
                    traceEvent("discovery-stop",reason);
                    if (reason !== "injected" && reason !== "rearmed") traceEnd(reason);
					discovery.observer.disconnect();
					if (discovery.timeout !== null) window.clearTimeout(discovery.timeout);
					discovery = null;
				};
				/**
				 * 建一个「实时」的账号菜单重启项：原生菜单与主题适配层共用。
				 * 文字、禁用、颜色跟着 restartStore 的状态走（待确认时变红、显示「仍要重启？」等），
				 * 点击走同一个 action.press()，菜单保持打开，用户看得见确认状态。
				 * 通用工厂本身不感知任何主题；主题需要的包裹层/属性由可选的 `decorate` 组装。
				 * @param {string} baseClass - 宿主原生菜单项的类名（设置项），尺寸与悬停仍由宿主样式管。
				 * @param {(parts: { button: HTMLButtonElement, icon: HTMLSpanElement, label: HTMLSpanElement }) => object} [decorate] - 可选的 DOM 装饰/包裹回调，返回最终挂载的根节点。
				 * @returns {{ root: object, button: HTMLButtonElement, dispose: () => void }}
				 */
				function createAccountRestartItem(baseClass, decorate) {
					const button = document.createElement("button");
					button.type = "button";
					button.style.visibility = "hidden";
					button.setAttribute("role", "menuitem");
					button.setAttribute(marker, "1");
					button.className = baseClass;
					const icon = document.createElement("span");
					icon.setAttribute("aria-hidden", "true");
					// 2026-11-17：这个 span 是我们自己造的，拿不到官方图标容器的对齐规则 ——
					// 显式给 flex 居中 + svg 块级化，否则图标贴文字基线、视觉上偏高。
					icon.style.display = "inline-flex";
					icon.style.alignItems = "center";
					icon.style.justifyContent = "center";
					icon.style.flex = "0 0 auto";
					// Same fallback refresh glyph as Glyph(), with the host icon wrapper.
					const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
					svg.style.display = "block";
					// 2026-11-22：官方菜单图标视觉更小，16 会让我们的刷新环比「设置」齿轮大一圈。
					for (const [name, value] of Object.entries({width:"14",height:"14",viewBox:"0 0 16 16",fill:"none",stroke:"currentColor","stroke-width":"1","stroke-linecap":"round"})) svg.setAttribute(name, value);
					for (const d of deps.refreshPaths) {
						const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
						path.setAttribute("d", d); svg.appendChild(path);
					}
					icon.appendChild(svg);
					const label = document.createElement("span");
					button.appendChild(icon); button.appendChild(label);
					const root = typeof decorate === "function" ? (decorate({ button, icon, label }) ?? button) : button;
					const viewId = deps.restartStore.newViewId();
					const render = () => {
						const action = deps.restartStore.getSnapshot(viewId);
						const view = deps.entryAppearanceOf(action, "account");
						// 2026-12-23：可取消态（等待/倒计时/已暂停）账号菜单项显示「取消等待」且可点（不走旧的禁用「已锁定」）。
						const cancellable = isCancellable(action);
						label.textContent = view.label;
						button.disabled = cancellable ? false : view.disabled;
						button.className = baseClass;
						button.style.color = view.color;
						button.setAttribute("data-phase", view.phase);
						// 与标题栏/侧栏一致：可取消态只留短提示「点击取消这次重启等待」。
						button.title = cancellable ? t("headerCancelWaitHint") : view.title;
					};
					button.addEventListener("click", (event) => {
						event.stopPropagation();
						const snapshot = deps.restartStore.getSnapshot(viewId);
						if (isCancellable(snapshot)) { snapshot.cancelWait(); return; }
						snapshot.press();
					});
					deps.restartStore.bindTimer(deps.timer);
					render();
					const unsubscribe = deps.restartStore.subscribe(render, viewId, false);
					return {
						root,
						button,
						dispose: () => { try { unsubscribe?.(); } catch { /* already gone */ } try { root.remove(); } catch { /* already gone */ } },
					};
				}

				function probe(trigger, attempt = 0) {
                    traceEvent("probe","begin");
					if (active?.trigger === trigger && active.button.isConnected && (active.themed === true || active.viewport.firstElementChild === active.button)
						&& trigger.getAttribute("aria-expanded") === "true") { traceEvent("probe","already-active"); return; }
					cleanupOpen();
					cleanupOpen = () => {};
					let button = null;
					let observer = null;
					let unsubscribe = null;
					const cleanup = () => {
						cancelFrame();
						observer?.disconnect();
						unsubscribe?.();
						unsubscribe = null;
						button?.remove();
						if (active?.button === button) active = null;
					};
					try {
						if (!trigger.isConnected || trigger.getAttribute("aria-expanded") !== "true") { traceEvent("probe","trigger-not-open"); return; }
						if (document.querySelectorAll(triggerSelector).length !== 1) { traceEvent("probe","trigger-count"); return; }
						const menus = document.querySelectorAll(menuSelector);
						if (menus.length !== 1) { traceEvent("probe","menu-count"); return; }
						const menu = menus[0];
						// The current host portals the surface directly to body. A changed
						// portal layout is an unsupported structure, not a discovery task.
						if (menu.parentElement !== document.body) { traceEvent("probe","portal-parent"); return; }
						// 菜单已经挂上了，此刻能直接判断主题是否正在重绘它；
						// 判定放在打开时刻，用户关掉重绘设置后下次打开自动回到原生路径。
						if (deps.theme.ownsMenu(menu) === true) {
							cleanupOpen = deps.theme.probeMenu(trigger, menu, {
								createItem: createAccountRestartItem,
								setActive: (next) => { active = next; },
								clearActive: (target) => { if (active?.button === target) active = null; },
								nextFrame,
								cancelFrame,
								traceEvent,
							});
							return;
						}
						const seed = menu.querySelector('button[role="menuitem"]');
						if (!seed || menu.querySelector("[" + marker + "]")) { traceEvent("probe","menuitem-or-duplicate"); return; }
						const viewport = viewportOf(menu);
						if (!viewport || seed.closest('[role="presentation"]') !== viewport || viewport.parentElement !== menu) { traceEvent("probe","viewport-mismatch"); return; }
						// Reuse the ordinary Settings item's class so host sizing and hover
						// stay authoritative; never clone its id, children, or event handlers.
						const item = createAccountRestartItem(seed.className);
						button = item.button;
						unsubscribe = item.dispose;
						// Anchor to the container, independently of any particular official item.
						viewport.insertBefore(button, viewport.firstElementChild);
						active = {trigger, viewport, button};
                        traceEvent("probe","injected");
						const retry = () => {
							button.style.visibility = "hidden";
                            traceEvent("position","retry");
							cleanup();
							// 与旧实现同语义：锚点被破坏只重试一次（第二次失败彻底放弃，
							// 不无限循环）。
							if (attempt === 0) probe(trigger, 1);
						};
						observer = new MutationObserver(() => {
							if (!trigger.isConnected || trigger.getAttribute("aria-expanded") !== "true") { cleanup(); return }
							if (!menu.isConnected || !viewport.isConnected || viewportOf(menu) !== viewport
								|| viewport.firstElementChild !== button) retry();
						});
						observer.observe(document.body, { childList: true });
						observer.observe(menu, { childList: true, subtree: true });
						observer.observe(trigger, { attributes: true, attributeFilter: ["aria-expanded"] });
						cleanupOpen = cleanup;
						nextFrame(() => {
							if (!menu.isConnected || trigger.getAttribute("aria-expanded") !== "true") { cleanup(); return }
							if (viewportOf(menu) !== viewport || viewport.firstElementChild !== button) { retry(); return }
							button.style.visibility = "visible";
                            traceEvent("position","visible");traceEnd("visible");
						});
					} catch {
                        traceEvent("probe","dom-operation-failed");
						// DOM/observer APIs are an optional host boundary. Roll back only
						// our own node/subscription; leave the original menu untouched.
						cleanup();
					}
				}
				const armDiscovery = (trigger) => {
					stopDiscovery();
                    // Bound discovery for commits that occur after the document click.
                    // The click path also probes immediately: real rc.5 traces show the
                    // menu may already be committed, with no later body mutation at all.
					const observer = new MutationObserver((records) => {
                        if (traceSession !== null) { traceSession.bodyDeliveries++;traceSession.bodyRecords+=records.filter(record=>record.target===document.body).length; }
                        traceEvent("body","delivery");
						if (!trigger.isConnected || trigger.getAttribute("aria-expanded") !== "true") { stopDiscovery("trigger-not-open"); return; }
						// probe returns without side effects until the real menu
						// (with items and a valid viewport) is in place; on success
						// active is set — tear the discovery observer down then.
						probe(trigger);
						if (active !== null && active.trigger === trigger) stopDiscovery("injected");
					});
					try {
						observer.observe(document.body, { childList: true });
					} catch {
						observer.disconnect();
						return;
					}
					const timeout = window.setTimeout(() => { stopDiscovery("timeout"); }, DISCOVERY_WINDOW_MS);
					discovery = { observer, timeout };
				};
				const onClick = (event) => {
					const trigger = event.target.closest?.(triggerSelector);
					if (!trigger) return;
                    traceStart(trigger);
					if (active?.trigger === trigger && active.button.isConnected && (active.themed === true || active.viewport.firstElementChild === active.button)
						&& trigger.getAttribute("aria-expanded") === "true") { traceEnd("already-active"); return; }
					// 2026-10-30 flicker fix: arm a discovery observer on body right away.
					// The host portals the menu into body when it opens; the MO callback
					// runs before paint, so probe() injects synchronously in the same
					// commit — no setTimeout(0), no multi-frame stabilization.
					armDiscovery(trigger);
                    probe(trigger);
                    if (active !== null && active.trigger === trigger) stopDiscovery("injected");
				};
				document.addEventListener("click", onClick);
				// A menu may already be open when the plugin (re)loads.
				const openTrigger = document.querySelector(triggerSelector + '[aria-expanded="true"]');
				if (openTrigger) {
					if (document.querySelectorAll(menuSelector).length === 1) probe(openTrigger);
					else armDiscovery(openTrigger);
				}
				return () => {
					document.removeEventListener("click", onClick);
					stopDiscovery();
					cancelFrame();
					cleanupOpen();
                    traceEnd("disposed");
				};
			}
			return {
				start,
				setTraceEnabled(next) { menuTraceEnabled = next === true; },
			};
			}
			const AccountMenu = createAccountMenu({
				timer,
				theme: ClaudeTheme,
				entryAppearanceOf,
				refreshPaths: REFRESH_PATHS,
				restartStore,
				fetchJSON,
				prefsRoute: PREFS_ROUTE,
			});

