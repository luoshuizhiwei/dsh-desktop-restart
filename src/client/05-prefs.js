		// ── §5 本机存储与 DOM 隐藏模块（Prefs：入口开关 / 隐藏反馈 / 隐藏诊断按钮） ──
		const Prefs = (() => {
		/** 读本机保存的开关；读不到或被禁用时回空对象（于是全部走默认值）。 */
		function readStoredEntries() {
			try {
				const raw = window.localStorage.getItem(ENTRY_STORE_KEY);
				if (typeof raw !== "string" || raw === "") return {};
				const parsed = JSON.parse(raw);
				if (parsed === null || typeof parsed !== "object") return {};
				const out = {};
				for (const key of ENTRY_KEYS) if (typeof parsed[key] === "boolean") out[key] = parsed[key];
				return out;
			} catch {
				return {};
			}
		}

		/**
		 * 保存一个开关。
		 * @param {string} key - 入口名。
		 * @param {boolean} value - 新的值。
		 */
		/**
		 * 把开关写入宿主设置文件（entry-<key>=1|0）。返回宿主合并后的权威开关表；
		 * 同时刷新 localStorage 缓存，让本页立即生效。2026-11-14 ADR：事实来源改为
		 * settings.entries（强杀不丢），localStorage 只作「写后立即生效」的缓存层。
		 * @param {string} key - 入口名。
		 * @param {boolean} value - 新的值。
		 */
		const entryWriteSeqByKey = Object.create(null);
		// 2026-11-15 B2/C1：一次性迁移与反馈行刷新的模块级状态。
		let legacyImportStarted = false;
		let hideContactRowBump = null;
		const notifyHideContactRow = () => { try { hideContactRowBump?.(); } catch { /* 行已卸载等情况忽略 */ } };
		const readHideContactCacheValue = () => {
			try { const raw = window.localStorage.getItem(HIDE_CONTACT_STORE_KEY); return raw === "1" ? true : raw === "0" ? false : null; } catch { return null; }
		};
		/** 一次性迁移导入：一次校验、一次落盘（宿主只填尚未保存的键，重复导入安全）。 */
		async function importLegacyChoices(legacy, legacyHide) {
			invalidateStatusCache();
			try {
				// 手拼 query 而不用 URLSearchParams：本文件会在受限沙箱（vm context）里跑，
				// Node 全局在那里不存在；encodeURIComponent 是 JS 内建，处处可用。
				const query = "entriesImport=" + encodeURIComponent(JSON.stringify(legacy))
					+ (legacyHide !== null ? "&hideContactImport=" + (legacyHide ? "1" : "0") : "");
				const response = await fetch(PREFS_ROUTE + "?" + query, { method: "POST" });
				const body = await response.json().catch(() => null);
				if (!response.ok || body === null || body.ok !== true) return { ok: false, error: String(body?.error ?? ("HTTP " + String(response.status))) };
				return { ok: true, entries: body.entries ?? {}, hideContact: body.hideContact, hideContactStored: body.hideContactStored };
			} catch (error) { return { ok: false, error: String(error?.message ?? error) }; }
			finally { invalidateStatusCache(); }
		}
		async function writeStoredEntry(key, value) {
			const seq = (entryWriteSeqByKey[key] ?? 0) + 1;
			entryWriteSeqByKey[key] = seq;
			invalidateStatusCache();
			try {
				const response = await fetch(PREFS_ROUTE + "?entry-" + key + "=" + (value === true ? "1" : "0"), { method: "POST" });
				const body = await response.json().catch(() => null);
				if (!response.ok || body === null || body.ok !== true || body.entries === null || typeof body.entries !== "object") {
					return { ok: false, error: String(body?.error ?? ("HTTP " + String(response.status))), current: seq === entryWriteSeqByKey[key], seq };
				}
				const current = seq === entryWriteSeqByKey[key];
				if (current) {
					// 2026-11-15 B3：同一入口的迟到响应不得覆盖更新；按单键读写缓存，不整包覆盖其它入口。
					try {
						const cache = readStoredEntries();
						cache[key] = value === true;
						window.localStorage.setItem(ENTRY_STORE_KEY, JSON.stringify(cache));
					} catch { /* 缓存不可写：宿主已提交，读回对账 */ }
				}
				return { ok: true, entries: body.entries, current, seq };
			} catch (error) {
				return { ok: false, error: String(error?.message ?? error), current: seq === entryWriteSeqByKey[key], seq };
			} finally {
				invalidateStatusCache();
			}
		}
		async function reconcileStoredEntry(key, failedSeq) {
			if (failedSeq !== entryWriteSeqByKey[key]) return { applied: false };
			const status = await fetchStatus(true);
			if (failedSeq !== entryWriteSeqByKey[key]) return { applied: false };
			if (status?.statusAvailable !== true || status.entriesStored !== true) return { applied: false };
			if (Array.isArray(status.entriesSavedKeys) && !status.entriesSavedKeys.includes(key)) return { applied: false };
			if (typeof status.entries?.[key] !== "boolean") return { applied: false };
			const authoritative = status.entries[key];
			try {
				const cache = readStoredEntries();
				cache[key] = authoritative;
				window.localStorage.setItem(ENTRY_STORE_KEY, JSON.stringify(cache));
			} catch { /* ignore */ }
			return { applied: true, value: authoritative };
		}

		/**
		 * 「隐藏账号菜单里的『意见反馈』」。
		 *
		 * 那一项**不是本插件的**：它是 DSH 内置账号界面渲染的，位置正好紧挨在
		 * 账号菜单的「设置」下面，点错就跳外部网页。官方没给它 id、也没给 data 属性
		 * （dom 里就是一个光秃秃的 `button[role=menuitem]`），纯 CSS 认不出来，
		 * 所以只能按**文字**认人，等菜单挂进 DOM 之后再把它藏掉。
		 *
		 * 默认不藏；只有用户保存开启后才隐藏。关掉开关的瞬间，被藏起来的
		 * 节点会原样恢复，不用刷新页面。认不出文字时什么都不做 —— 宁可留着，也不误伤。
		 */
		const HIDE_CONTACT_STORE_KEY = "dsh-desktop-restart.hide-contact";
		/** 那一项的文字（中 / 英）。 */
		const CONTACT_LABELS = ["意见反馈", "Feedback"];
		/** 藏起来时打的标记，用来原样恢复。 */
		const HIDER_ATTR = "data-dshdr-hidden";
		/** 账号菜单是点开才挂上 DOM 的，所以是观察器而不是启动时扫一次。 */
		let hiderObserver = null;
		/** 当前是不是藏着（启动时读一次本机保存的值）。 */
		let hideContactOn = readHideContact();

		/**
		 * 读这个开关；没存过时默认**不藏**。
		 *
		 * 2026-10-20 用户定：附带功能对**新用户**一律默认关闭 —— 装上插件不该
		 * 悄悄改掉账号菜单的样子，想藏的人自己在设置里打开。用户明确点过的值
		 * 悄悄改掉账号菜单的样子，想藏的人自己在设置里打开。2026-11-14 ADR：与入口
		 * 开关同批迁移——事实来源改为宿主设置文件（settings.hideContact，强杀不丢），
		 * localStorage 只作缓存；没写过的用户以 status.hideContact 为准。
		 */
		function readHideContact() {
			try {
				const raw = window.localStorage.getItem(HIDE_CONTACT_STORE_KEY);
				return raw === "1";
			} catch {
				return false;
			}
		}

		/**
		 * 存这个开关。
		 * @param {boolean} value - 是否隐藏。
		 */
		let hideContactWriteSeq = 0;
		async function writeHideContact(value) {
			const seq = ++hideContactWriteSeq;
			invalidateStatusCache();
			try {
				const response = await fetch(PREFS_ROUTE + "?hideContact=" + (value === true ? "1" : "0"), { method: "POST" });
				const body = await response.json().catch(() => null);
				if (!response.ok || body === null || body.ok !== true) {
					return { ok: false, error: String(body?.error ?? ("HTTP " + String(response.status))), current: seq === hideContactWriteSeq, seq };
				}
				const current = seq === hideContactWriteSeq;
				if (current) {
					// 2026-11-15 B3：迟到响应不覆盖新状态；缓存失败不吞宿主成功（3b）。
					try { window.localStorage.setItem(HIDE_CONTACT_STORE_KEY, value === true ? "1" : "0"); } catch { /* 缓存不可写：下次加载对账 */ }
				}
				return { ok: true, hideContact: typeof body.hideContact === "boolean" ? body.hideContact : (value === true), current, seq };
			} catch (error) {
				return { ok: false, error: String(error?.message ?? error), current: seq === hideContactWriteSeq, seq };
			} finally {
				invalidateStatusCache();
			}
		}
		async function reconcileHideContact(failedSeq) {
			if (failedSeq !== hideContactWriteSeq) return { applied: false };
			const status = await fetchStatus(true);
			if (failedSeq !== hideContactWriteSeq) return { applied: false };
			if (status?.statusAvailable !== true || status.hideContactStored !== true || typeof status.hideContact !== "boolean") return { applied: false };
			hideContactOn = status.hideContact === true;
			try { window.localStorage.setItem(HIDE_CONTACT_STORE_KEY, hideContactOn ? "1" : "0"); } catch { /* ignore */ }
			if (hideContactOn) startHider();
			else stopHider();
			return { applied: true, value: hideContactOn };
		}

		/**
		 * 把 root 里（含 root 自己）那一项藏起来。
		 * @param {Element} root - 新增的节点，或 document.body。
		 */
		function hideContactIn(root) {
			if (root === null || root === undefined || typeof root.querySelectorAll !== "function") return;
			const found = [];
			if (typeof root.matches === "function" && root.matches("button[role=\"menuitem\"]")) found.push(root);
			for (const item of root.querySelectorAll("button[role=\"menuitem\"]")) found.push(item);
			for (const item of found) {
				const text = (item.textContent || "").trim();
				if (CONTACT_LABELS.indexOf(text) < 0) continue;
				// 官方把每一项包在一个容器里（可能还带一条分隔线）。容器里只有这一项时
				// 连容器一起藏，否则会留下一条孤立的分隔线。
				const parent = item.parentElement;
				const wrapper = parent !== null && parent !== undefined
					&& (parent.textContent || "").trim() === text
					&& parent.querySelectorAll("button[role=\"menuitem\"]").length === 1
					? parent
					: item;
				wrapper.style.display = "none";
				wrapper.setAttribute(HIDER_ATTR, "1");
			}
		}

		/** 开始藏着：先扫一遍现有的，再盯着以后加进来的。 */
		function startHider() {
			if (typeof document === "undefined" || hiderObserver !== null) return;
			hideContactIn(document.body);
			if (typeof MutationObserver !== "function") return;
			hiderObserver = new MutationObserver((records) => {
				for (const record of records) {
					for (const node of record.addedNodes) {
						if (node.nodeType === 1) hideContactIn(node);
					}
				}
				// Portal surfaces are body children; only open menus need subtree work.
				hiderObserver.disconnect();
				hiderObserver.observe(document.body, { childList: true });
				for (const menu of document.querySelectorAll('[role="menu"]')) hiderObserver.observe(menu, {childList:true,subtree:true});
			});
			hiderObserver.observe(document.body, { childList: true });
			for (const menu of document.querySelectorAll('[role="menu"]')) hiderObserver.observe(menu, {childList:true,subtree:true});
		}

		/** 不藏了：断开观察器，并把已经藏起来的节点原样放开。 */
		function stopHider() {
			if (hiderObserver !== null) {
				hiderObserver.disconnect();
				hiderObserver = null;
			}
			if (typeof document === "undefined") return;
			for (const node of document.querySelectorAll("[" + HIDER_ATTR + "=\"1\"]")) {
				node.style.display = "";
				node.removeAttribute(HIDER_ATTR);
			}
		}

		/**
		 * 拨开关：存下来，并立刻起停（不刷新页面）。
		 * @param {boolean} value - 新的值。
		 */
		async function setHideContact(value) {
			const result = await writeHideContact(value);
			if (!result.ok || result.current === false) return result;
			hideContactOn = result.hideContact === true;
			if (hideContactOn) startHider();
			else stopHider();
			return result;
		}

		/**
		 * 2026-12-19：隐藏右下角的「NodeJS 诊断」悬浮按钮 —— 和隐藏账号菜单「意见反馈」一样的开关。
		 *
		 * 那个圆形仪表盘按钮来自内置的 @deepseek-ai/dsh-experimental-inspector（它的 locale 标题就是
		 * 「NodeJS 诊断」），是挂在 shell.overlay 上的一个 `button[aria-haspopup=menu]`；它不是本插件的，
		 * 官方没给稳定 id，class 又是 CSS Modules 哈希（如 HYtwua_launcher）。所以按 aria-label
		 * （内置 8 种语言文案；有未读采样时末尾会追加「，N 条未查看」之类的后缀）或「哈希_launcher +
		 * aria-haspopup=menu」认人。只把自己 display:none，不改它的功能；键盘快捷键照常可用。
		 */
		const HIDE_INSPECTOR_STORE_KEY = "dsh-desktop-restart.hide-node-inspector";
		/** 内置 NodeJS 诊断启动按钮在 8 种语言里的 aria-label 前缀（有未读数时后面还有附加文字）。 */
		const INSPECTOR_LABELS = [
			"NodeJS 诊断与 Host CPU 采样",
			"NodeJS inspector and Host CPU captures",
			"NodeJS インスペクターと Host CPU キャプチャ",
			"Inspector NodeJS y capturas de CPU del Host",
			"Inspecteur NodeJS et captures CPU du Host",
			"NodeJS-Inspektor und Host-CPU-Aufzeichnungen",
			"Инспектор NodeJS и записи CPU Host",
			"Inspetor NodeJS e capturas de CPU do Host",
		];
		/** 藏起来时打的标记（与反馈项的 HIDER_ATTR 分开，两个开关各自恢复自己藏的节点）。 */
		const INSPECTOR_HIDER_ATTR = "data-dshdr-hidden-inspector";
		let inspectorHiderObserver = null;
		let hideInspectorRowBump = null;
		const notifyHideInspectorRow = () => { try { hideInspectorRowBump?.(); } catch { /* 行已卸载等情况忽略 */ } };
		/** 启动时读一次本机保存的值；没存过 → 不藏（新功能默认关闭）。 */
		let hideNodeInspectorOn = readHideNodeInspector();

		function readHideNodeInspector() {
			try {
				return window.localStorage.getItem(HIDE_INSPECTOR_STORE_KEY) === "1";
			} catch {
				return false;
			}
		}

		/**
		 * 这个节点是不是 NodeJS 诊断的悬浮启动按钮。
		 * @param {object} item - 候选元素。
		 * @returns {boolean} 是就返回 true。
		 */
		function isInspectorLauncher(item) {
			if (item === null || item === undefined || typeof item !== "object") return false;
			try {
				if (typeof item.tagName === "string" && item.tagName.toUpperCase() !== "BUTTON") return false;
				const attr = (name) => (typeof item.getAttribute === "function" ? item.getAttribute(name) : null);
				const label = String(attr("aria-label") ?? "").trim();
				if (label !== "") {
					for (const prefix of INSPECTOR_LABELS) {
						if (label === prefix || label.startsWith(prefix)) return true;
					}
				}
				// 文案万一被改动：哈希类名（*_launcher）+ menu 触发器是它的稳定结构特征。
				const cls = String(attr("class") ?? (typeof item.className === "string" ? item.className : "")).trim();
				return /(?:^|\s)[\w-]+_launcher(?:\s|$)/u.test(cls) && String(attr("aria-haspopup") ?? "") === "menu";
			} catch {
				return false;
			}
		}

		/**
		 * 把 root 里（含 root 自己）的 NodeJS 诊断启动按钮藏掉；别的一律不动。
		 * @param {Element} root - 新加的节点，或 document.body。
		 */
		function hideInspectorIn(root) {
			if (root === null || root === undefined || typeof root !== "object") return;
			const found = [];
			try {
				if (typeof root.matches === "function" && root.matches("button")) found.push(root);
			} catch { /* 形状不认识就算了 */ }
			try {
				if (typeof root.querySelectorAll === "function") {
					for (const item of root.querySelectorAll("button")) found.push(item);
				}
			} catch { /* 同上 */ }
			for (const item of found) {
				if (!isInspectorLauncher(item)) continue;
				try {
					item.style.display = "none";
					if (typeof item.setAttribute === "function") item.setAttribute(INSPECTOR_HIDER_ATTR, "1");
				} catch { /* 单个节点失败不影响别的 */ }
			}
		}

		/** 开始藏着：先扫一遍现有的，再盯着以后挂上来的（按钮在 shell.overlay 里，可能比我们晚挂载）。 */
		function startInspectorHider() {
			if (typeof document === "undefined" || document === null || inspectorHiderObserver !== null) return;
			const root = document.body ?? document.documentElement ?? null;
			if (root === null) return;
			hideInspectorIn(root);
			if (typeof MutationObserver !== "function") return;
			inspectorHiderObserver = new MutationObserver((records) => {
				for (const record of records) {
					for (const node of record.addedNodes ?? []) {
						if (node !== null && typeof node === "object" && node.nodeType === 1) hideInspectorIn(node);
					}
				}
			});
			try {
				inspectorHiderObserver.observe(root, { childList: true, subtree: true });
			} catch {
				inspectorHiderObserver = null;
			}
		}

		/** 不藏了：断开观察器，把带我们标记的按钮原样放开。 */
		function stopInspectorHider() {
			if (inspectorHiderObserver !== null) {
				try { inspectorHiderObserver.disconnect(); } catch { /* 已断开 */ }
				inspectorHiderObserver = null;
			}
			if (typeof document === "undefined" || document === null || typeof document.querySelectorAll !== "function") return;
			for (const node of document.querySelectorAll("[" + INSPECTOR_HIDER_ATTR + "=\"1\"]")) {
				// 自检标记：别把选择器不认识的测试桩 / 别人的节点当成我们藏过的东西。
				if (node === null || typeof node !== "object" || typeof node.getAttribute !== "function" || node.getAttribute(INSPECTOR_HIDER_ATTR) !== "1") continue;
				node.style.display = "";
				node.removeAttribute(INSPECTOR_HIDER_ATTR);
			}
		}

		let hideNodeInspectorWriteSeq = 0;
		async function writeHideNodeInspector(value) {
			const seq = ++hideNodeInspectorWriteSeq;
			invalidateStatusCache();
			try {
				const response = await fetch(PREFS_ROUTE + "?hideNodeInspector=" + (value === true ? "1" : "0"), { method: "POST" });
				const body = await response.json().catch(() => null);
				if (!response.ok || body === null || body.ok !== true) {
					return { ok: false, error: String(body?.error ?? ("HTTP " + String(response.status))), current: seq === hideNodeInspectorWriteSeq, seq };
				}
				const current = seq === hideNodeInspectorWriteSeq;
				if (current) {
					try { window.localStorage.setItem(HIDE_INSPECTOR_STORE_KEY, value === true ? "1" : "0"); } catch { /* 缓存不可写：下次加载对账 */ }
				}
				return { ok: true, hideNodeInspector: typeof body.hideNodeInspector === "boolean" ? body.hideNodeInspector : (value === true), current, seq };
			} catch (error) {
				return { ok: false, error: String(error?.message ?? error), current: seq === hideNodeInspectorWriteSeq, seq };
			} finally {
				invalidateStatusCache();
			}
		}
		async function reconcileHideNodeInspector(failedSeq) {
			if (failedSeq !== hideNodeInspectorWriteSeq) return { applied: false };
			const status = await fetchStatus(true);
			if (failedSeq !== hideNodeInspectorWriteSeq) return { applied: false };
			if (status?.statusAvailable !== true || status.hideNodeInspectorStored !== true || typeof status.hideNodeInspector !== "boolean") return { applied: false };
			hideNodeInspectorOn = status.hideNodeInspector === true;
			try { window.localStorage.setItem(HIDE_INSPECTOR_STORE_KEY, hideNodeInspectorOn ? "1" : "0"); } catch { /* ignore */ }
			if (hideNodeInspectorOn) startInspectorHider();
			else stopInspectorHider();
			return { applied: true, value: hideNodeInspectorOn };
		}
		async function setHideNodeInspector(value) {
			const result = await writeHideNodeInspector(value);
			if (!result.ok || result.current === false) return result;
			hideNodeInspectorOn = result.hideNodeInspector === true;
			if (hideNodeInspectorOn) startInspectorHider();
			else stopInspectorHider();
			return result;
		}
		function applyHideContact(value, onlyIfChanged = false) {
			if (onlyIfChanged && hideContactOn === value) return false;
			hideContactOn = value;
			if (hideContactOn) startHider();
			else stopHider();
			try { window.localStorage.setItem(HIDE_CONTACT_STORE_KEY, hideContactOn ? "1" : "0"); } catch { /* 缓存不可写：下次加载对账 */ }
			notifyHideContactRow();
			return true;
		}
		function applyHideNodeInspector(value, onlyIfChanged = false) {
			if (onlyIfChanged && hideNodeInspectorOn === value) return false;
			hideNodeInspectorOn = value;
			if (hideNodeInspectorOn) startInspectorHider();
			else stopInspectorHider();
			try { window.localStorage.setItem(HIDE_INSPECTOR_STORE_KEY, hideNodeInspectorOn ? "1" : "0"); } catch { /* 缓存不可写：下次加载对账 */ }
			notifyHideInspectorRow();
			return true;
		}
		return {
			readStoredEntries,
			importLegacyChoices,
			writeStoredEntry,
			reconcileStoredEntry,
			hasLegacyImportStarted: () => legacyImportStarted === true,
			markLegacyImportStarted: () => { legacyImportStarted = true; },
			readHideContactCacheValue,
			isHideContactOn: () => hideContactOn === true,
			setHideContactRowBump: (fn) => { hideContactRowBump = fn; },
			startHider,
			stopHider,
			setHideContact,
			reconcileHideContact,
			applyHideContact,
			isHideInspectorOn: () => hideNodeInspectorOn === true,
			setHideInspectorRowBump: (fn) => { hideInspectorRowBump = fn; },
			startInspectorHider,
			stopInspectorHider,
			setHideNodeInspector,
			reconcileHideNodeInspector,
			applyHideNodeInspector,
		};
		})();

