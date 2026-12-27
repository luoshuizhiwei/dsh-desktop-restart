		// ── §5.5 主题适配模块（Claude 风格主题 dsh-claude-style，独立边界） ──
		/**
		 * Claude 风格主题（dsh-claude-style）的隔离适配层。
		 *
		 * 宿主只加载单个 `./client` bundle（无打包器、不支持相对 require），
		 * 因此以文件内独立 IIFE 边界收拢全部主题专属常量、选择器、CSS、接管判定、
		 * 镜像兜底与账号弹层注入；通用逻辑只通过窄接口调用，不直接感知主题细节。
		 *
		 * 对外接口：
		 * - `styleRules()`：返回两条仅在主题接管属性存在时命中的页脚恢复 CSS。
		 * - `isActive()`：主题是否正在接管页脚。
		 * - `footerClickFromMirror()`：页脚点击是否来自主题账号弹层里的静态镜像副本。
		 * - `ownsMenu(menu)`：打开的账号菜单是否正被该主题重绘。
		 * - `probeMenu(trigger, menu, hooks)`：在主题容器内注入通用工厂建的实时项，
		 *   隐藏主题静态镜像与 sr-only 占位块，并返回关闭清理函数。
		 */
		const ClaudeTheme = (() => {
			const TAKEOVER_ATTR = "data-dsh-claude-footer-takeover";
			const STYLE_SCOPE = "html body[data-dsh-claude-style][data-dsh-claude-footer-takeover] ";
			const PART_ATTR = "data-dsh-claude-part";
			const ACCOUNT_INJECT_SELECTOR = ".dsh-claude-account-inject";
			const ACCOUNT_HEADER_SELECTOR = ".dsh-claude-account-popover-header";
			const MIRROR_BUTTON_SELECTOR = "button[data-action-index]";
			const EMBED_SELECTOR = ".dsh-claude-popover-embed";
			const FOOTER_ROOT_SELECTOR = ".dshdr-foot";
			const SR_ONLY_SELECTOR = ".dshdr-sr-only";
			const ICON_PART_SELECTOR = '[data-dsh-claude-part~="menu-item-icon"]';
			const LABEL_PART_SELECTOR = '[data-dsh-claude-part~="menu-item-label"]';

			// 主题接管页脚时会给 footer-actions 整块设成 0×0、字号 0，并给我们的 .dshdr-foot 打上
			// data-dsh-claude-footer-hidden（display:none !important），只把一份静态副本放进账号弹层。
			// 2026-12-20 用户反馈「进账号菜单太麻烦」：这里只在主题接管时把 footer-actions 恢复成
			// 普通横排容器，并让带主题 hidden 标记的 .dshdr-foot 仍然显示 —— 位置、宽度、细轨图标态
			// 都还是我们原来的那套（点两次确认）。默认主题没有这两个属性，以下规则完全不生效。
			// 选择器前加 html 是为了在同为 !important 时压过主题规则的特异度；主题若不发这些
			// 标记（升级改了机制），规则自然失效，退回「账号弹层副本点一下开面板」的兜底。
			const STYLE_RULES = [
				STYLE_SCOPE + '[data-dsh-claude-part~="foot-area"]>[data-dsh-claude-part~="footer-actions"]{display:flex;align-items:center;flex-wrap:wrap;gap:4px;position:static;width:auto;height:auto;margin:0;padding:0;font-size:14px;line-height:normal;overflow:visible}',
				STYLE_SCOPE + '.dshdr-foot[data-dsh-claude-footer-hidden]{display:flex !important}',
			];

			function styleRules() {
				return STYLE_RULES.slice();
			}

			function isActive() {
				try {
					if (typeof document === "undefined" || document === null || !document.body) return false;
					return typeof document.body.hasAttribute === "function" && document.body.hasAttribute(TAKEOVER_ATTR);
				} catch {
					return false;
				}
			}

			/**
			 * 主题接管页脚时，点击发生时若账号弹层正开着，就视为来自主题静态镜像副本，
			 * 改由调用方打开重启面板（不在菜单里做看不见的两步确认）。
			 * 默认主题、或弹层没开时的点击，一律返回 false 走原 action.press。
			 * @returns {boolean} 是否来自主题账号弹层的静态副本。
			 */
			function footerClickFromMirror() {
				try {
					if (!isActive()) return false;
					if (typeof document.querySelector !== "function") return false;
					return document.querySelector(ACCOUNT_INJECT_SELECTOR) !== null;
				} catch {
					return false;
				}
			}

			/**
			 * 菜单是否正被该主题重绘（2026-11-03 issue #3）。
			 *
			 * 判定必须落在菜单出现的时刻，而不是插件启动时：「重绘账户区」是用户随时
			 * 可开关的设置项；关掉后皮肤不再插入该容器，下一次打开菜单自动回到原生路径。
			 * @param {object} menu - 已挂到 body 的菜单根节点。
			 * @returns {boolean} 主题正在重绘该菜单时返回 true。
			 */
			function ownsMenu(menu) {
				try {
					return menu !== null && typeof menu.querySelector === "function"
						&& menu.querySelector(ACCOUNT_INJECT_SELECTOR) !== null;
				} catch {
					return false;
				}
			}

			/**
			 * 2026-12-21：从原生菜单项（seed）提取主题要求的包裹层与图标/文字类名和 part，
			 * 返回给通用工厂的装饰函数 —— 让通用工厂本身完全不感知主题结构。
			 * @param {object | null} seed - 原生设置菜单项按钮。
			 * @returns {(parts: { button: HTMLButtonElement, icon: HTMLSpanElement, label: HTMLSpanElement }) => HTMLDivElement}
			 */
			function buildItemDecorator(seed) {
				const seedWrap = seed !== null && seed.parentElement !== null ? seed.parentElement : null;
				const iconSeed = seed !== null ? seed.querySelector(ICON_PART_SELECTOR) : null;
				const labelSeed = seed !== null ? seed.querySelector(LABEL_PART_SELECTOR) : null;
				const partOf = (el) => el !== null && el !== undefined && typeof el.getAttribute === "function" ? el.getAttribute(PART_ATTR) : null;
				const wrapClass = seedWrap ? seedWrap.className : "";
				const wrapPart = partOf(seedWrap);
				const iconClass = iconSeed ? iconSeed.className : "";
				const iconPart = partOf(iconSeed);
				const labelClass = labelSeed ? labelSeed.className : "";
				const labelPart = partOf(labelSeed);
				return ({ button, icon, label }) => {
					const wrap = document.createElement("div");
					wrap.className = wrapClass;
					if (wrapPart) wrap.setAttribute(PART_ATTR, wrapPart);
					if (iconClass) icon.className = iconClass;
					if (iconPart) icon.setAttribute(PART_ATTR, iconPart);
					if (labelClass) label.className = labelClass;
					if (labelPart) label.setAttribute(PART_ATTR, labelPart);
					wrap.appendChild(button);
					return wrap;
				};
			}

			/**
			 * Claude 主题重绘的账号弹层分支（2026-12-20 晚）。
			 *
			 * 把主题静态镜像和两段 sr-only 占位块藏起来，注入通用工厂建的实时菜单项；
			 * 菜单关闭或节点失效时清理订阅/observer 并恢复被隐藏的节点。
			 * @param {object} trigger - 账号菜单触发按钮。
			 * @param {object} menu - 菜单根节点。
			 * @param {{ createItem: Function, setActive: Function, clearActive: Function, nextFrame: Function, cancelFrame: Function, traceEvent: Function }} hooks
			 * @returns {() => void} 当前打开菜单的清理函数。
			 */
			function probeMenu(trigger, menu, hooks) {
				hooks.traceEvent("probe", "claude-menu-begin");
				let observer = null;
				let item = null;
				let hidden = [];
				const cleanup = () => {
					hooks.cancelFrame();
					observer?.disconnect();
					observer = null;
					if (item !== null) {
						hooks.clearActive(item.button);
						item.dispose();
						item = null;
					}
					for (const el of hidden) {
						try { el.style.display = ""; el.removeAttribute("aria-hidden"); } catch { /* node already gone */ }
					}
					hidden = [];
				};
				try {
					const inject = menu.querySelector(ACCOUNT_INJECT_SELECTOR);
					if (inject === null || typeof inject.insertBefore !== "function") {
						hooks.traceEvent("probe", "claude-no-container");
						return cleanup;
					}
					const seed = menu.querySelector('button[role="menuitem"]');
					item = hooks.createItem(seed ? seed.className : "", buildItemDecorator(seed));
					// 藏起主题从我们页脚入口镜像出来的静态副本：它的 __dshActivator 指向 .dshdr-foot 里的按钮。
					for (const candidate of inject.querySelectorAll(MIRROR_BUTTON_SELECTOR)) {
						const activator = candidate.__dshActivator;
						if (activator && typeof activator.closest === "function" && activator.closest(FOOTER_ROOT_SELECTOR) !== null) {
							candidate.style.display = "none";
							candidate.setAttribute("aria-hidden", "true");
							hidden.push(candidate);
						}
					}
					// 2026-12-21：主题还会把我们页脚里的两段隐藏文字（sr-only）镜像成
					// .dsh-claude-popover-embed 占位块，夹在「重启应用」和「设置」之间多出约 12px 空隙。
					// 原文仍在页脚里，这里把这两个只含我们 sr-only 文字的占位块也藏掉（关闭时恢复）。
					const hideEmbeds = () => {
						for (const embed of inject.querySelectorAll(EMBED_SELECTOR)) {
							if (embed.querySelector(SR_ONLY_SELECTOR) === null) continue;
							if (embed.style.display === "none") continue;
							embed.style.display = "none";
							embed.setAttribute("aria-hidden", "true");
							hidden.push(embed);
						}
					};
					hideEmbeds();
					// 放在账号名下面（主题头部之后），和原来镜像项的位置一致。
					const header = inject.querySelector(ACCOUNT_HEADER_SELECTOR);
					if (header !== null && header.parentElement === inject) inject.insertBefore(item.root, header.nextSibling);
					else inject.insertBefore(item.root, inject.firstElementChild);
					hooks.setActive({ trigger, viewport: inject, button: item.button, themed: true });
					hooks.traceEvent("probe", "claude-menu-injected");
					observer = new MutationObserver(() => {
						if (item === null) return;
						hideEmbeds();
						if (!trigger.isConnected || trigger.getAttribute("aria-expanded") !== "true") { cleanup(); return; }
						if (!menu.isConnected || !inject.isConnected || !item.root.isConnected) { cleanup(); }
					});
					observer.observe(document.body, { childList: true });
					observer.observe(inject, { childList: true, subtree: true });
					observer.observe(trigger, { attributes: true, attributeFilter: ["aria-expanded"] });
					hooks.nextFrame(() => {
						if (item === null || !menu.isConnected || trigger.getAttribute("aria-expanded") !== "true") { cleanup(); return; }
						item.button.style.visibility = "visible";
					});
					return cleanup;
				} catch {
					hooks.traceEvent("probe", "claude-menu-failed");
					cleanup();
					return () => {};
				}
			}

			return {
				styleRules,
				isActive,
				footerClickFromMirror,
				ownsMenu,
				probeMenu,
			};
		})();

