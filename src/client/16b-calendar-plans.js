			// 日历定时计划 UI（issue #11）：时间/日期/重复选择器、编辑弹窗、预览与冲突预警、计划列表卡片。
			// 2026-12-28 从 16-views-behavior.js 拆出；仍处于同一个工厂闭包内。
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
			function TimeField({id, value, label, disabled, onChange, allowClear = true}) {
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
				const [text, setText] = React.useState(empty ? "" : hh + ":" + mm);
				const [textErr, setTextErr] = React.useState(false);
				React.useEffect(() => {
					setText(empty ? "" : hh + ":" + mm);
					setTextErr(false);
				}, [open, hh, mm, empty]);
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
					 * ↑↓ 在当前列上下改值、Enter 收起。焦点在文本框内时放行方向键以移动光标。
					 * @param {object} event - 键盘事件。
					 */
					const onKey = (event) => {
						const target = event?.target;
						const inTextInput = target !== null && target !== undefined && String(target.tagName ?? "").toUpperCase() === "INPUT";
						if (event.key === "Escape") {
							if (typeof event.preventDefault === "function") event.preventDefault();
							if (typeof event.stopPropagation === "function") event.stopPropagation();
							event.stopImmediatePropagation?.();
							closeAndFocusTrigger();
							return;
						}
						if (inTextInput) return;
						if (event.key === "Enter") {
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
					const keyHost = typeof window !== "undefined" && typeof window.addEventListener === "function" ? window : document;
					document.addEventListener("mousedown", onDown, true);
					keyHost.addEventListener("keydown", onKey, true);
					if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
						window.addEventListener("scroll", onScroll, true);
						window.addEventListener("resize", onScroll);
					}
					return () => {
						document.removeEventListener("mousedown", onDown, true);
						keyHost.removeEventListener("keydown", onKey, true);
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
						React.createElement("div", { className: "dshdr-time-input-row" },
							React.createElement("input", {
								type: "text",
								className: "dshdr-time-input",
								maxLength: 5,
								inputMode: "numeric",
								placeholder: t("schedPlanTimePlaceholder"),
								value: text,
								"aria-label": label + " (" + t("schedPlanTimePlaceholder") + ")",
								"aria-invalid": textErr ? "true" : undefined,
								onChange: (e) => {
									const raw = String(e.target.value ?? "").replace(/[^\d:]/g, "").slice(0, 5);
									setText(raw);
									if (/^([01]\d|2[0-3]):[0-5]\d$/.test(raw)) {
										setTextErr(false);
										onChange(raw);
									} else {
										setTextErr(raw.length === 5);
									}
								},
								onKeyDown: (e) => {
									if (e.key !== "Enter") return;
									e.preventDefault();
									e.stopPropagation();
									const trimmed = String(text ?? "").trim();
									if (/^([01]\d|2[0-3]):[0-5]\d$/.test(trimmed)) {
										onChange(trimmed);
										closeAndFocusTrigger();
									} else if (trimmed === "" && allowClear) {
										onChange("");
										closeAndFocusTrigger();
									} else {
										setTextErr(true);
									}
								},
							})),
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
							allowClear ? React.createElement("button", { type: "button", className: "dshdr-time-clear", onClick: () => { onChange(""); closeAndFocusTrigger(); } }, t("schedClearTime")) : null,
							React.createElement("button", { type: "button", className: "dshdr-time-done", onClick: closeAndFocusTrigger }, t("schedTimeDone")))) : null);
			}

			/** 本地 YYYY-MM-DD 日期串。 */
			function calendarDateOf(ms) {
				const d = new Date(ms);
				return String(d.getFullYear()) + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
			}

			/** 某月天数（month 为 1–12，自动处理闰年）。 */
			function calendarDaysInMonth(year, month) {
				return new Date(Date.UTC(year, month, 0)).getUTCDate();
			}

			/** 生成日历弹窗的 42 格（6 周 × 7 天）网格数据。 */
			function calendarCellsOf(year, month) {
				const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
				const total = calendarDaysInMonth(year, month);
				const prevMonth = month === 1 ? 12 : month - 1;
				const prevYear = month === 1 ? year - 1 : year;
				const prevTotal = calendarDaysInMonth(prevYear, prevMonth);
				const nextMonth = month === 12 ? 1 : month + 1;
				const nextYear = month === 12 ? year + 1 : year;
				const pad = (n) => String(n).padStart(2, "0");
				const cells = [];
				for (let i = firstDow - 1; i >= 0; i--) {
					const day = prevTotal - i;
					cells.push({ date: prevYear + "-" + pad(prevMonth) + "-" + pad(day), day, outside: true });
				}
				for (let day = 1; day <= total; day++) {
					cells.push({ date: year + "-" + pad(month) + "-" + pad(day), day, outside: false });
				}
				let nextDay = 1;
				while (cells.length < 42) {
					cells.push({ date: nextYear + "-" + pad(nextMonth) + "-" + pad(nextDay), day: nextDay, outside: true });
					nextDay += 1;
				}
				return cells;
			}

			/** 校验公历本地日期字符串（单参数 Date.UTC，免疫夏令时与单参数时钟桩）。 */
			function isValidCalendarDateStr(dateStr) {
				if (typeof dateStr !== "string") return false;
				const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
				if (m === null) return false;
				const y = Number(m[1]);
				const mo = Number(m[2]);
				const d = Number(m[3]);
				if (y < 1970 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return false;
				const dt = new Date(Date.UTC(y, mo - 1, d));
				return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
			}

			/** 自绘深色日期选择器（支持直接键入 YYYY-MM-DD 与跨年/跨月跳转）。 */
			function DateField({ id, value, label, disabled, onChange }) {
				const todayStr = calendarDateOf(Date.now());
				const parts = isValidCalendarDateStr(value) ? String(value).split("-").map(Number) : todayStr.split("-").map(Number);
				const [open, setOpen] = React.useState(false);
				const [pos, setPos] = React.useState(null);
				const [view, setView] = React.useState({ year: parts[0], month: parts[1] });
				const [text, setText] = React.useState(value || todayStr);
				const [textErr, setTextErr] = React.useState(false);
				const triggerRef = React.useRef(null);
				const panelRef = React.useRef(null);
				React.useEffect(() => {
					setText(value || todayStr);
					setTextErr(false);
				}, [open, value, todayStr]);
				const closeAndFocusTrigger = () => {
					setOpen(false);
					const trigger = triggerRef.current;
					if (trigger !== null && typeof trigger.focus === "function") {
						try { trigger.focus({ preventScroll: true }); } catch { try { trigger.focus(); } catch { /* 忽略 */ } }
					}
				};
				React.useEffect(() => {
					if (!open || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
					const onDown = (event) => {
						if (triggerRef.current && triggerRef.current.contains(event.target)) return;
						if (panelRef.current && panelRef.current.contains(event.target)) return;
						setOpen(false);
					};
					const onKey = (event) => {
						if (event.key === "Escape") {
							if (typeof event.preventDefault === "function") event.preventDefault();
							if (typeof event.stopPropagation === "function") event.stopPropagation();
							event.stopImmediatePropagation?.();
							closeAndFocusTrigger();
						}
					};
					const onScroll = (event) => {
						const target = event?.target;
						if (panelRef.current !== null && target !== null && typeof target?.nodeType === "number"
							&& panelRef.current.contains(target)) return;
						setOpen(false);
					};
					const keyHost = typeof window !== "undefined" && typeof window.addEventListener === "function" ? window : document;
					document.addEventListener("mousedown", onDown, true);
					keyHost.addEventListener("keydown", onKey, true);
					if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
						window.addEventListener("scroll", onScroll, true);
						window.addEventListener("resize", onScroll);
					}
					return () => {
						document.removeEventListener("mousedown", onDown, true);
						keyHost.removeEventListener("keydown", onKey, true);
						if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
							window.removeEventListener("scroll", onScroll, true);
							window.removeEventListener("resize", onScroll);
						}
					};
				}, [open]);
				const useIsoLayoutEffect = typeof React.useLayoutEffect === "function" ? React.useLayoutEffect : React.useEffect;
				useIsoLayoutEffect(() => {
					if (!open || panelRef.current === null || triggerRef.current === null) return;
					if (typeof triggerRef.current.getBoundingClientRect !== "function") return;
					const panelH = Number(panelRef.current.offsetHeight) > 0 ? Number(panelRef.current.offsetHeight) : 340;
					const panelW = Number(panelRef.current.offsetWidth) > 0 ? Number(panelRef.current.offsetWidth) : 256;
					const rect = triggerRef.current.getBoundingClientRect();
					const viewportH = typeof window !== "undefined" && Number.isFinite(window.innerHeight) ? window.innerHeight : 800;
					const viewportW = typeof window !== "undefined" && Number.isFinite(window.innerWidth) ? window.innerWidth : 1280;
					const below = rect.bottom + 6;
					const nextTop = below + panelH <= viewportH - 8 ? below
						: rect.top - panelH - 6 >= 8 ? rect.top - panelH - 6
							: Math.max(8, Math.min(below, viewportH - panelH - 8));
					const nextLeft = Math.max(8, Math.min(rect.left, viewportW - panelW - 8));
					const rounded = { left: Math.round(nextLeft), top: Math.round(nextTop) };
					setPos((prev) => (prev !== null && prev.left === rounded.left && prev.top === rounded.top ? prev : rounded));
				}, [open]);
				const toggle = () => {
					if (disabled) return;
					if (open) { setOpen(false); return; }
					setView({ year: parts[0], month: parts[1] });
					const rect = triggerRef.current && typeof triggerRef.current.getBoundingClientRect === "function"
						? triggerRef.current.getBoundingClientRect() : null;
					if (rect !== null) {
						const viewportH = typeof window !== "undefined" && Number.isFinite(window.innerHeight) ? window.innerHeight : 800;
						const viewportW = typeof window !== "undefined" && Number.isFinite(window.innerWidth) ? window.innerWidth : 1280;
						const below = rect.bottom + 6;
						const top = below + 340 <= viewportH - 8 ? below : Math.max(8, rect.top - 346);
						const left = Math.max(8, Math.min(rect.left, viewportW - 264));
						setPos({ left: Math.round(left), top: Math.round(top) });
					} else setPos(null);
					setOpen(true);
				};
				const shiftMonth = (delta) => {
					setView((prev) => {
						const total = prev.year * 12 + (prev.month - 1) + delta;
						const nextYear = Math.max(1970, Math.min(2100, Math.floor(total / 12)));
						const nextMonth = ((total % 12) + 12) % 12 + 1;
						return { year: nextYear, month: nextMonth };
					});
				};
				const shiftYear = (delta) => {
					setView((prev) => ({ year: Math.max(1970, Math.min(2100, prev.year + delta)), month: prev.month }));
				};
				const pickDate = (dateStr) => {
					onChange(dateStr);
					closeAndFocusTrigger();
				};
				const handleDateInput = (raw) => {
					const cleaned = String(raw ?? "").replace(/[^\d-]/g, "").slice(0, 10);
					setText(cleaned);
					if (isValidCalendarDateStr(cleaned)) {
						setTextErr(false);
						const [y, m] = cleaned.split("-").map(Number);
						setView({ year: y, month: m });
						onChange(cleaned);
					} else {
						setTextErr(cleaned.length === 10);
					}
				};
				const dowNames = String(t("schedPlanWeekdayNames")).split(",");
				const tomorrowStr = calendarDateOf(Date.now() + 86_400_000);
				const nextWeekStr = calendarDateOf(Date.now() + 7 * 86_400_000);
				const cells = calendarCellsOf(view.year, view.month);
				return React.createElement(React.Fragment, null,
					React.createElement("button", {
						id,
						type: "button",
						ref: triggerRef,
						className: "dshdr-date-trigger",
						disabled,
						"aria-label": label,
						"aria-haspopup": "dialog",
						"aria-expanded": open ? "true" : "false",
						onClick: toggle,
					},
						React.createElement("span", null, value || todayStr),
						React.createElement("span", { className: "dshdr-time-caret", "aria-hidden": "true" }, "▾")),
					open ? React.createElement("div", {
						ref: panelRef,
						className: "dshdr-date-panel",
						role: "dialog",
						"aria-label": label,
						style: pos === null ? undefined : { left: pos.left + "px", top: pos.top + "px" },
					},
						React.createElement("div", { className: "dshdr-date-input-row" },
							React.createElement("input", {
								type: "text",
								className: "dshdr-date-input",
								maxLength: 10,
								placeholder: t("schedPlanDatePlaceholder"),
								value: text,
								"aria-label": label + " (" + t("schedPlanDatePlaceholder") + ")",
								"aria-invalid": textErr ? "true" : undefined,
								onChange: (e) => handleDateInput(e.target.value),
								onKeyDown: (e) => {
									if (e.key === "Enter") {
										e.preventDefault();
										e.stopPropagation();
										if (isValidCalendarDateStr(text)) { pickDate(text); }
										else setTextErr(true);
									}
								},
							}),
							textErr ? React.createElement("span", { className: "dshdr-date-input-err", role: "alert" }, t("schedPlanDateInvalid")) : null),
						React.createElement("div", { className: "dshdr-date-head" },
							React.createElement("div", { className: "dshdr-date-nav-group" },
								React.createElement("button", { type: "button", className: "dshdr-date-nav", "aria-label": t("schedPlanPrevYear"), onClick: () => shiftYear(-1) }, "«"),
								React.createElement("button", { type: "button", className: "dshdr-date-nav", "aria-label": t("schedPlanPrevMonth"), onClick: () => shiftMonth(-1) }, "‹")),
							React.createElement("span", { className: "dshdr-date-title" }, t("schedPlanYearMonth", { year: String(view.year), month: String(view.month) })),
							React.createElement("div", { className: "dshdr-date-nav-group" },
								React.createElement("button", { type: "button", className: "dshdr-date-nav", "aria-label": t("schedPlanNextMonth"), onClick: () => shiftMonth(1) }, "›"),
								React.createElement("button", { type: "button", className: "dshdr-date-nav", "aria-label": t("schedPlanNextYear"), onClick: () => shiftYear(1) }, "»"))),
						React.createElement("div", { className: "dshdr-date-grid", role: "grid" },
							...dowNames.map((name, i) => React.createElement("span", { key: "dow-" + i, className: "dshdr-date-dow" }, name)),
							...cells.map((cell) => React.createElement("button", {
								type: "button",
								key: cell.date,
								className: "dshdr-date-day",
								"data-outside": cell.outside ? "1" : "0",
								"data-today": cell.date === todayStr ? "1" : "0",
								"data-selected": cell.date === value ? "1" : "0",
								"aria-label": cell.date,
								"aria-pressed": cell.date === value ? "true" : "false",
								onClick: () => pickDate(cell.date),
							}, String(cell.day)))),
						React.createElement("div", { className: "dshdr-date-foot" },
							React.createElement("button", { type: "button", className: "dshdr-date-quick", onClick: () => pickDate(todayStr) }, t("schedPlanDateToday")),
							React.createElement("button", { type: "button", className: "dshdr-date-quick", onClick: () => pickDate(tomorrowStr) }, t("schedPlanDateTomorrow")),
							React.createElement("button", { type: "button", className: "dshdr-date-quick", onClick: () => pickDate(nextWeekStr) }, t("schedPlanDateNextWeek")))) : null);
			}

			/** 自绘深色下拉选择（重复模式），避免原生 select 在深色主题下弹出系统白底列表。 */
			function RepeatSelect({ id, value, options, label, disabled, onChange }) {
				const [open, setOpen] = React.useState(false);
				const [pos, setPos] = React.useState(null);
				const triggerRef = React.useRef(null);
				const panelRef = React.useRef(null);
				const closeAndFocusTrigger = () => {
					setOpen(false);
					const trigger = triggerRef.current;
					if (trigger !== null && typeof trigger.focus === "function") {
						try { trigger.focus({ preventScroll: true }); } catch { try { trigger.focus(); } catch { /* 忽略 */ } }
					}
				};
				React.useEffect(() => {
					if (!open || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
					const onDown = (event) => {
						if (triggerRef.current && triggerRef.current.contains(event.target)) return;
						if (panelRef.current && panelRef.current.contains(event.target)) return;
						setOpen(false);
					};
					const onKey = (event) => {
						if (event.key === "Escape") {
							if (typeof event.preventDefault === "function") event.preventDefault();
							if (typeof event.stopPropagation === "function") event.stopPropagation();
							event.stopImmediatePropagation?.();
							closeAndFocusTrigger();
							return;
						}
						if (event.key === "ArrowDown" || event.key === "ArrowUp") {
							if (typeof event.preventDefault === "function") event.preventDefault();
							const idx = options.findIndex(([val]) => val === value);
							const delta = event.key === "ArrowDown" ? 1 : -1;
							const next = Math.max(0, Math.min(options.length - 1, (idx < 0 ? 0 : idx) + delta));
							onChange(options[next][0]);
						} else if (event.key === "Enter") {
							if (typeof event.preventDefault === "function") event.preventDefault();
							if (typeof event.stopPropagation === "function") event.stopPropagation();
							closeAndFocusTrigger();
						}
					};
					const onScroll = (event) => {
						const target = event?.target;
						if (panelRef.current !== null && target !== null && typeof target?.nodeType === "number"
							&& panelRef.current.contains(target)) return;
						setOpen(false);
					};
					const keyHost = typeof window !== "undefined" && typeof window.addEventListener === "function" ? window : document;
					document.addEventListener("mousedown", onDown, true);
					keyHost.addEventListener("keydown", onKey, true);
					if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
						window.addEventListener("scroll", onScroll, true);
						window.addEventListener("resize", onScroll);
					}
					return () => {
						document.removeEventListener("mousedown", onDown, true);
						keyHost.removeEventListener("keydown", onKey, true);
						if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
							window.removeEventListener("scroll", onScroll, true);
							window.removeEventListener("resize", onScroll);
						}
					};
				}, [open, value, options]);
				const toggle = () => {
					if (disabled) return;
					if (open) { setOpen(false); return; }
					const rect = triggerRef.current && typeof triggerRef.current.getBoundingClientRect === "function"
						? triggerRef.current.getBoundingClientRect() : null;
					if (rect !== null) {
						const viewportH = typeof window !== "undefined" && Number.isFinite(window.innerHeight) ? window.innerHeight : 800;
						const viewportW = typeof window !== "undefined" && Number.isFinite(window.innerWidth) ? window.innerWidth : 1280;
						const estH = options.length * 32 + 16;
						const below = rect.bottom + 6;
						const top = below + estH <= viewportH - 8 ? below : Math.max(8, rect.top - estH - 6);
						const left = Math.max(8, Math.min(rect.left, viewportW - Math.max(144, rect.width) - 8));
						setPos({ left: Math.round(left), top: Math.round(top), minWidth: Math.round(Math.max(132, rect.width)) });
					} else setPos(null);
					setOpen(true);
				};
				const activeOpt = options.find(([val]) => val === value) ?? options[0];
				return React.createElement(React.Fragment, null,
					React.createElement("button", {
						id,
						type: "button",
						ref: triggerRef,
						className: "dshdr-repeat-trigger",
						disabled,
						"aria-label": label,
						"aria-haspopup": "listbox",
						"aria-expanded": open ? "true" : "false",
						onClick: toggle,
					},
						React.createElement("span", null, activeOpt ? t(activeOpt[1]) : value),
						React.createElement("span", { className: "dshdr-time-caret", "aria-hidden": "true" }, "▾")),
					open ? React.createElement("div", {
						ref: panelRef,
						className: "dshdr-repeat-panel",
						role: "listbox",
						"aria-label": label,
						style: pos === null ? undefined : { left: pos.left + "px", top: pos.top + "px", minWidth: pos.minWidth + "px" },
					}, options.map(([val, key]) => React.createElement("button", {
						type: "button",
						key: val,
						className: "dshdr-repeat-opt",
						role: "option",
						"aria-selected": val === value ? "true" : "false",
						"data-selected": val === value ? "1" : "0",
						onClick: () => { onChange(val); closeAndFocusTrigger(); },
					}, t(key)))) : null);
			}

			const PLAN_MAX = 12;
			const PLAN_REPEAT_OPTIONS = [
				["once", "schedPlanRepeatOnce"],
				["daily", "schedPlanRepeatDaily"],
				["weekly", "schedPlanRepeatWeekly"],
				["monthly", "schedPlanRepeatMonthly"],
				["yearly", "schedPlanRepeatYearly"],
				["custom", "schedPlanRepeatCustom"],
			];
			const PLAN_UNIT_OPTIONS = [
				["day", "schedPlanUnitDay"],
				["week", "schedPlanUnitWeek"],
				["month", "schedPlanUnitMonth"],
				["year", "schedPlanUnitYear"],
			];

			function defaultPlanDraft() {
				const soon = new Date(Date.now() + 3600_000);
				const date = calendarDateOf(soon.getTime());
				const time = String(soon.getHours()).padStart(2, "0") + ":00";
				return { id: "", enabled: true, kind: "restart", date, time, repeat: "once", every: 2, unit: "day", weekdays: [soon.getDay()], label: "" };
			}

			const PLAN_DAY_MS = 86_400_000;
			function planUtcDayNum(dateStr) {
				const [y, m, d] = dateStr.split("-").map(Number);
				return Math.floor(Date.UTC(y, m - 1, d) / PLAN_DAY_MS);
			}
			function planDateFromUtcDay(dayNum) {
				const dt = new Date(dayNum * PLAN_DAY_MS);
				return String(dt.getUTCFullYear()).padStart(4, "0")
					+ "-" + String(dt.getUTCMonth() + 1).padStart(2, "0")
					+ "-" + String(dt.getUTCDate()).padStart(2, "0");
			}
			function planLocalMs(dateStr, hhmm) {
				if (!isValidCalendarDateStr(dateStr) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(hhmm ?? ""))) return Number.NaN;
				return new Date(dateStr + "T" + hhmm + ":00").getTime();
			}
			function planDowOf(dateStr) {
				if (!isValidCalendarDateStr(dateStr)) return new Date().getDay();
				const [y, m, d] = dateStr.split("-").map(Number);
				return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
			}

			/**
			 * 纯函数：与宿主 schedule-core.js 同套公历锚定规则，实时预览接下来 count 次触发时刻。
			 */
			function previewPlanOccurrences(plan, nowMs, count = 3) {
				if (!plan || !isValidCalendarDateStr(plan.date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(plan.time ?? ""))) return [];
				const out = [];
				const pushIfFuture = (dateStr) => {
					const at = planLocalMs(dateStr, plan.time);
					if (!Number.isFinite(at) || at + 120_000 < nowMs) return false;
					if (out.length > 0 && out[out.length - 1].at === at) return false;
					out.push({ date: dateStr, time: plan.time, at });
					return out.length >= count;
				};
				if (plan.repeat === "once") {
					pushIfFuture(plan.date);
					return out;
				}
				const today = calendarDateOf(nowMs);
				const todayDay = planUtcDayNum(today);
				const anchorDay = planUtcDayNum(plan.date);
				if (plan.repeat === "daily" || (plan.repeat === "custom" && plan.unit === "day")) {
					const step = plan.repeat === "daily" ? 1 : Number(plan.every);
					if (!Number.isInteger(step) || step < 1 || step > 365) return [];
					let k = todayDay <= anchorDay ? 0 : Math.floor((todayDay - anchorDay) / step);
					for (let i = 0; i < 60 && out.length < count; i++, k++) {
						if (pushIfFuture(planDateFromUtcDay(anchorDay + k * step))) break;
					}
					return out;
				}
				if (plan.repeat === "weekly" || (plan.repeat === "custom" && plan.unit === "week")) {
					const step = plan.repeat === "weekly" ? 1 : Number(plan.every);
					if (!Number.isInteger(step) || step < 1 || step > 365) return [];
					const days = Array.isArray(plan.weekdays) && plan.weekdays.length > 0
						? [...new Set(plan.weekdays)].sort((a, b) => a - b)
						: [];
					if (days.length === 0) return [];
					const anchorWeekStart = anchorDay - planDowOf(plan.date);
					let w = todayDay <= anchorWeekStart ? 0 : Math.floor((todayDay - anchorWeekStart) / (7 * step));
					for (let i = 0; i < 60 && out.length < count; i++, w++) {
						const weekStart = anchorWeekStart + w * 7 * step;
						for (const dow of days) {
							const dNum = weekStart + dow;
							if (dNum < anchorDay || dNum < todayDay) continue;
							if (pushIfFuture(planDateFromUtcDay(dNum))) return out;
						}
					}
					return out;
				}
				const [ay, am, ad] = plan.date.split("-").map(Number);
				const [ty, tm] = today.split("-").map(Number);
				if (plan.repeat === "monthly" || (plan.repeat === "custom" && plan.unit === "month")) {
					const step = plan.repeat === "monthly" ? 1 : Number(plan.every);
					if (!Number.isInteger(step) || step < 1 || step > 365) return [];
					const monthDiff = (ty - ay) * 12 + (tm - am);
					let k = monthDiff <= 0 ? 0 : Math.floor(monthDiff / step);
					for (let i = 0; i < 60 && out.length < count; i++, k++) {
						const total = (am - 1) + k * step;
						const y = ay + Math.floor(total / 12);
						const m = (total % 12) + 1;
						if (y > 2100) break;
						const dateStr = String(y).padStart(4, "0") + "-" + String(m).padStart(2, "0") + "-" + String(Math.min(ad, calendarDaysInMonth(y, m))).padStart(2, "0");
						if (dateStr < today) continue;
						if (pushIfFuture(dateStr)) break;
					}
					return out;
				}
				if (plan.repeat === "yearly" || (plan.repeat === "custom" && plan.unit === "year")) {
					const step = plan.repeat === "yearly" ? 1 : Number(plan.every);
					if (!Number.isInteger(step) || step < 1 || step > 365) return [];
					const yearDiff = ty - ay;
					let k = yearDiff <= 0 ? 0 : Math.floor(yearDiff / step);
					for (let i = 0; i < 60 && out.length < count; i++, k++) {
						const y = ay + k * step;
						if (y > 2100) break;
						const dateStr = String(y).padStart(4, "0") + "-" + String(am).padStart(2, "0") + "-" + String(Math.min(ad, calendarDaysInMonth(y, am))).padStart(2, "0");
						if (dateStr < today) continue;
						if (pushIfFuture(dateStr)) break;
					}
					return out;
				}
				return out;
			}

			/** 构建相对时间/高频一键快捷预设（每项保证严格晚于当前时刻）。 */
			function buildQuickPresets(nowMs) {
				const pad = (n) => String(n).padStart(2, "0");
				const fromMs = (ms) => {
					const d = new Date(ms);
					d.setSeconds(0, 0);
					return { date: calendarDateOf(d.getTime()), time: pad(d.getHours()) + ":" + pad(d.getMinutes()) };
				};
				const roundedNow = Math.ceil(nowMs / 60_000) * 60_000;
				const todayStr = calendarDateOf(nowMs);
				const tomorrowStr = calendarDateOf(nowMs + PLAN_DAY_MS);
				const t23 = planLocalMs(todayStr, "23:00");
				const useTomorrow23 = !Number.isFinite(t23) || t23 <= nowMs + 5 * 60_000;
				const t04 = planLocalMs(todayStr, "04:00");
				const useTomorrow04 = !Number.isFinite(t04) || t04 <= nowMs + 5 * 60_000;
				return [
					{ id: "30m", labelKey: "schedPlanQuick30m", ...fromMs(roundedNow + 30 * 60_000) },
					{ id: "1h", labelKey: "schedPlanQuick1h", ...fromMs(roundedNow + 60 * 60_000) },
					{ id: "2h", labelKey: "schedPlanQuick2h", ...fromMs(roundedNow + 120 * 60_000) },
					{ id: "2300", labelKey: useTomorrow23 ? "schedPlanQuickTomorrow23" : "schedPlanQuickTonight23", date: useTomorrow23 ? tomorrowStr : todayStr, time: "23:00" },
					{ id: "0400", labelKey: useTomorrow04 ? "schedPlanQuickTomorrow04" : "schedPlanQuickToday04", date: useTomorrow04 ? tomorrowStr : todayStr, time: "04:00" },
				];
			}

			/** 分析编辑器草稿与已有启用规则间的重叠/熔断风险。 */
			function analyzePlanConflicts(draft, saved, nextRuns, previewList, nowMs) {
				if (!draft || draft.enabled !== true || previewList.length === 0) return [];
				const warnings = [];
				// 2026-12-28：已有完全相同的计划时先提示（同时到点只会执行一条，另一条会记「错过」）。
				const dup = (Array.isArray(saved?.plans) ? saved.plans : []).find((p) => p && p.enabled === true && p.id !== draft.id && planRuleKeyOf(p) === planRuleKeyOf(draft));
				if (dup !== undefined) {
					warnings.push({ tone: "warn", text: t("schedPlanWarnDuplicate", { name: planDisplayName(dup, dup.kind) }) });
					return warnings;
				}
				const first = previewList[0];
				const draftKey = draft.id ? "plan:" + draft.id : "";
				const otherEntries = [];
				for (const item of Array.isArray(nextRuns) ? nextRuns : []) {
					if (!item || (draftKey !== "" && item.key === draftKey)) continue;
					const atMs = Date.parse(item.at);
					if (!Number.isFinite(atMs) || atMs + 120_000 < nowMs) continue;
					let name = scheduleKindOf(item.kind);
					if (item.key === "hours") name = t("schedRestartHours");
					else if (item.key === "restartAt") name = t("schedRestartAt");
					else if (item.key === "shutdownAt") name = t("schedShutdownAt");
					else if (typeof item.key === "string" && item.key.startsWith("plan:")) {
						const p = Array.isArray(saved?.plans) ? saved.plans.find((x) => "plan:" + x.id === item.key) : null;
						name = planDisplayName(p ?? item, item.kind);
					}
					otherEntries.push({ key: item.key, kind: item.kind, at: atMs, name });
				}
				const seenKeys = new Set(otherEntries.map((e) => e.key));
				for (const plan of Array.isArray(saved?.plans) ? saved.plans : []) {
					if (!plan || plan.enabled !== true || (draft.id && plan.id === draft.id)) continue;
					const key = "plan:" + plan.id;
					if (seenKeys.has(key)) continue;
					const hits = previewPlanOccurrences(plan, nowMs, 1);
					if (hits.length === 0) continue;
					otherEntries.push({ key, kind: plan.kind, at: hits[0].at, name: planDisplayName(plan, plan.kind) });
				}
				const breaker = saved?.breaker && typeof saved.breaker === "object"
					? saved.breaker : { enabled: true, max: 2, windowMin: 60 };
				const breakerWindowMs = (Number(breaker.windowMin) || 60) * 60_000;
				const searchMs = Math.max(3_600_000, breakerWindowMs);
				let closest = null;
				for (const other of otherEntries) {
					const diffMs = Math.abs(other.at - first.at);
					if (diffMs <= searchMs && (closest === null || diffMs < closest.diffMs)) {
						closest = { ...other, diffMs };
					}
				}
				if (closest !== null) {
					if (closest.diffMs === 0) {
						warnings.push({ tone: "warn", text: t("schedPlanWarnOverlap", { name: closest.name, at: nextWhenOf(new Date(first.at).toISOString()) }) });
					} else if (closest.diffMs < 60_000) {
						warnings.push({ tone: "warn", text: t("schedPlanWarnNearTie", { name: closest.name }) });
					} else {
						const gapMins = closest.diffMs / 60_000;
						const gap = gapMins < 2 ? String(Math.max(1, Math.round(gapMins * 10) / 10)) : String(Math.round(gapMins));
						const bothRestart = draft.kind === "restart" && closest.kind === "restart";
						if (bothRestart && closest.diffMs <= breakerWindowMs) {
							warnings.push({
								tone: "warn",
								text: t(breaker.enabled !== false ? "schedPlanWarnBreaker" : "schedPlanWarnBreakerOff", {
									name: closest.name,
									gap,
									max: String(breaker.max),
									window: BehaviorFormCore.formatBreakerWindow(breaker.windowMin),
								}),
							});
						} else if (!bothRestart && closest.diffMs <= 3_600_000) {
							warnings.push({ tone: "warn", text: t("schedPlanWarnMixed", { name: closest.name, gap }) });
						}
					}
				}
				const effectiveForce = typeof draft.force === "boolean" ? draft.force : saved?.force === true;
				if (effectiveForce) {
					warnings.push({ tone: "info", text: t("schedPlanWarnForceNote") });
				}
				return warnings;
			}

			// 模块级并发防重锁，避免严格模式双挂载或快速切页重复发起 schedMigrateLegacy=1。
			let legacyMigrateInFlight = null;

			/** 把计划的「规则」压成一个可比较的键：操作、时间、重复方式与真正影响触发日的锚点。 */
			function planRuleKeyOf(plan) {
				if (!plan || typeof plan !== "object") return "";
				const parts = String(plan.date ?? "").split("-");
				const month = Number(parts[1]) || 0;
				const day = Number(parts[2]) || 0;
				const unit = plan.repeat === "custom" ? String(plan.unit ?? "") : "";
				const every = plan.repeat === "custom" ? (plan.every ?? 1) : 1;
				const usesWeekdays = plan.repeat === "weekly" || (plan.repeat === "custom" && unit === "week");
				const weekdays = usesWeekdays && Array.isArray(plan.weekdays) ? [...plan.weekdays].sort((a, b) => a - b).join(",") : "";
				let anchor = "";
				if (plan.repeat === "once") anchor = String(plan.date ?? "");
				else if (plan.repeat === "monthly" || (plan.repeat === "custom" && unit === "month")) anchor = String(day);
				else if (plan.repeat === "yearly" || (plan.repeat === "custom" && unit === "year")) anchor = month + "-" + day;
				return [plan.kind, plan.time, plan.repeat, every, unit, weekdays, anchor].join("|");
			}

			/**
			 * 日历定时计划卡片（issue #11 体验重设计）：
			 * 就地编辑、动态显隐、快捷相对创建、实时预览/冲突预警、删除收进编辑器、一键清理已结束。
			 */
			function CalendarPlansCard(props) {
				const isActive = props?.active !== false;
				const [behavior, setBehavior] = React.useState(BehaviorFormCore.INITIAL_VALUES);
				const [nextRuns, setNextRuns] = React.useState([]);
				const [supported, setSupported] = React.useState(false);
				const [busy, setBusy] = React.useState(true);
				const [saving, setSaving] = React.useState(false);
				const [error, setError] = React.useState("");
				const [notice, setNotice] = React.useState("");
				const [draft, setDraft] = React.useState(null);
				const [confirmDeleteId, setConfirmDeleteId] = React.useState("");
				const [legacyPending, setLegacyPending] = React.useState(false);
				const syncRef = React.useRef(null);
				const editorRef = React.useRef(null);
				const backdropDownRef = React.useRef(false);
				const plans = Array.isArray(behavior.plans) ? behavior.plans : [];

				React.useEffect(() => {
					let mounted = true;
					const onSync = (value, nextAll) => {
						if (!mounted) return;
						setBehavior(value);
						setNextRuns(Array.isArray(nextAll) ? nextAll : []);
						if (value?.legacyMigrated === true) setLegacyPending(false);
						setSupported(true);
						setBusy(false);
					};
					syncRef.current = onSync;
					behaviorSyncListeners.add(onSync);
					fetchStatus().then((status) => {
						if (!mounted) return;
						if (!status.statusAvailable || !status.schedule || typeof status.schedule !== "object") {
							setError(status.statusAvailable ? t("hostTooOld") : (status.statusError || t("statusUnavailable")));
							setBusy(false);
							return;
						}
						setBehavior(readBehaviorStatus(status));
						setNextRuns(Array.isArray(status.scheduleNextAll) ? status.scheduleNextAll : []);
						setLegacyPending(status.schedule.legacyMigrated === false);
						setSupported(true);
						setBusy(false);
					});
					return () => {
						mounted = false;
						behaviorSyncListeners.delete(onSync);
						if (syncRef.current === onSync) syncRef.current = null;
					};
				}, []);

				React.useEffect(() => {
					if (notice === "" || typeof window === "undefined" || typeof window.setTimeout !== "function") return;
					const timer = window.setTimeout(() => setNotice(""), 3200);
					return () => { window.clearTimeout?.(timer); };
				}, [notice]);

				// 仅在真正切到「定时」页签时触发旧每日定时迁移，并加并发防重锁。
				React.useEffect(() => {
					if (!isActive || !supported || !legacyPending) return;
					let mounted = true;
					const run = legacyMigrateInFlight ?? (legacyMigrateInFlight = savePreference("schedMigrateLegacy=1").finally(() => { legacyMigrateInFlight = null; }));
					run.then(async (body) => {
						if (!mounted) return;
						if (body && body.ok !== false && body.deferred !== true) {
							setLegacyPending(false);
							const next = await fetchStatus();
							if (!mounted) return;
							if (next.statusAvailable && next.schedule && typeof next.schedule === "object") {
								setBehavior(readBehaviorStatus(next));
								setNextRuns(Array.isArray(next.scheduleNextAll) ? next.scheduleNextAll : []);
								broadcastBehaviorStatus(syncRef.current, next);
							}
						}
					}).catch(() => { /* 迁移失败保留旧行，不阻塞手动操作 */ });
					return () => { mounted = false; };
				}, [isActive, supported, legacyPending]);

				const validateDraft = (d) => {
					if (!isValidCalendarDateStr(d.date)) return t("schedPlanDateInvalid");
					if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(d.time ?? ""))) return t("schedPlanTimeError");
					if (d.repeat === "custom") {
						const n = Number(d.every);
						if (!Number.isInteger(n) || n < 1 || n > 365) return t("schedPlanEveryError");
					}
					if ((d.repeat === "weekly" || (d.repeat === "custom" && d.unit === "week")) && (!Array.isArray(d.weekdays) || d.weekdays.length === 0)) {
						return t("schedPlanWeekdayError");
					}
					if (d.enabled === true && d.repeat === "once") {
						const at = planLocalMs(d.date, d.time);
						if (!Number.isFinite(at) || at + 120_000 < Date.now()) return t("schedPlanPastError");
					}
					return "";
				};

				const refreshAndBroadcast = async () => {
					const status = await fetchStatus();
					if (status.statusAvailable && status.schedule && typeof status.schedule === "object") {
						setBehavior(readBehaviorStatus(status));
						setNextRuns(Array.isArray(status.scheduleNextAll) ? status.scheduleNextAll : []);
						broadcastBehaviorStatus(syncRef.current, status);
					}
					return status;
				};

				const closeEditor = () => {
					setDraft(null);
					setConfirmDeleteId("");
					setError("");
				};

				// 弹窗打开时在 window 捕获阶段拦截 Esc，避免宿主设置弹窗直接被关闭；子选择器展开时让子选择器先收起。
				const draftKey = draft === null ? "" : (draft.id || "new");
				React.useEffect(() => {
					if (draftKey === "") return undefined;
					const target = editorRef.current;
					if (target !== null && typeof target.focus === "function") {
						try { target.focus({ preventScroll: true }); } catch { /* 焦点失败不影响编辑 */ }
					}
					const keyHost = typeof window !== "undefined" && typeof window.addEventListener === "function"
						? window
						: (typeof document !== "undefined" && typeof document.addEventListener === "function" ? document : null);
					if (keyHost === null) return undefined;
					const onEditorKey = (event) => {
						if (event?.key !== "Escape") return;
						if (typeof document !== "undefined" && typeof document.querySelector === "function"
							&& document.querySelector(".dshdr-time-panel, .dshdr-date-panel, .dshdr-repeat-panel") !== null) {
							return;
						}
						if (typeof event.preventDefault === "function") event.preventDefault();
						if (typeof event.stopPropagation === "function") event.stopPropagation();
						if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();
						setDraft(null);
						setConfirmDeleteId("");
						setError("");
					};
					keyHost.addEventListener("keydown", onEditorKey, true);
					return () => { keyHost.removeEventListener("keydown", onEditorKey, true); };
				}, [draftKey]);

				const saveDraft = async () => {
					if (!draft || saving) return;
					const msg = validateDraft(draft);
					if (msg !== "") { setError(msg); return; }
					setSaving(true);
					setError("");
					const equivalentDaily = (draft.repeat === "weekly" || (draft.repeat === "custom" && draft.unit === "week" && Number(draft.every) === 1))
						&& isEveryDayWeekdays(draft.weekdays);
					const payload = {
						...(draft.id ? { id: draft.id } : {}),
						enabled: draft.enabled === true,
						kind: draft.kind,
						date: draft.date,
						time: draft.time,
						repeat: equivalentDaily ? "daily" : draft.repeat,
						...(!equivalentDaily && draft.repeat === "custom" ? { every: Number(draft.every), unit: draft.unit } : {}),
						...(!equivalentDaily && (draft.repeat === "weekly" || (draft.repeat === "custom" && draft.unit === "week")) ? { weekdays: draft.weekdays } : {}),
						...(draft.label.trim() !== "" ? { label: draft.label.trim() } : {}),
						...(typeof draft.force === "boolean" ? { force: draft.force } : {}),
					};
					try {
						const body = await savePreference("schedPlanSave=" + encodeURIComponent(JSON.stringify(payload)));
						if (body.ok === false) throw new Error(body.error || t("localSaveFailed"));
						await refreshAndBroadcast();
						closeEditor();
						setSaving(false);
					} catch (cause) {
						setError(String((cause && cause.message) || cause));
						setSaving(false);
					}
				};

				const togglePlan = async (plan, nextEnabled) => {
					if (saving) return;
					setSaving(true);
					setError("");
					try {
						const body = await savePreference("schedPlanToggle=" + encodeURIComponent(plan.id) + "&schedPlanEnabled=" + (nextEnabled ? "1" : "0"));
						if (body.ok === false) throw new Error(body.error || t("localSaveFailed"));
						await refreshAndBroadcast();
						setSaving(false);
					} catch (cause) {
						setError(String((cause && cause.message) || cause));
						setSaving(false);
					}
				};

				const togglePlanForce = async (plan, currentlyForced) => {
					if (saving) return;
					setSaving(true);
					setError("");
					const nextForceVal = currentlyForced ? "0" : "1";
					try {
						const body = await savePreference("schedPlanForce=" + encodeURIComponent(plan.id) + "&schedPlanForceValue=" + nextForceVal);
						if (body.ok === false) throw new Error(body.error || t("localSaveFailed"));
						await refreshAndBroadcast();
						setSaving(false);
					} catch (cause) {
						setError(String((cause && cause.message) || cause));
						setSaving(false);
					}
				};

				const deletePlan = async (planId) => {
					if (saving || !planId) return;
					if (confirmDeleteId !== planId) { setConfirmDeleteId(planId); return; }
					setSaving(true);
					setError("");
					try {
						const body = await savePreference("schedPlanDelete=" + encodeURIComponent(planId));
						if (body.ok === false) throw new Error(body.error || t("localSaveFailed"));
						closeEditor();
						await refreshAndBroadcast();
						setSaving(false);
					} catch (cause) {
						setError(String((cause && cause.message) || cause));
						setSaving(false);
					}
				};

				const duplicateDraft = () => {
					if (!draft || plans.length >= PLAN_MAX) return;
					setConfirmDeleteId("");
					setError("");
					const now = Date.now();
					let nextDate = draft.date;
					if (draft.repeat === "once") {
						const at = planLocalMs(draft.date, draft.time);
						if (!Number.isFinite(at) || at + 120_000 < now) nextDate = calendarDateOf(now + PLAN_DAY_MS);
					}
					const rawLabel = draft.label.trim();
					const suffix = t("schedPlanCopySuffix");
					const nextLabel = rawLabel !== "" ? (rawLabel + suffix).slice(0, 40) : "";
					setDraft({ ...draft, id: "", enabled: true, date: nextDate, label: nextLabel });
				};

				const clearEndedPlans = async () => {
					if (saving) return;
					setSaving(true);
					setError("");
					try {
						const body = await savePreference("schedPlansClearEnded=1");
						if (body.ok === false) throw new Error(body.error || t("localSaveFailed"));
						const removed = Number(body.removed) || 0;
						if (removed > 0) {
							setNotice(removed === 1 ? t("schedPlanClearedEndedOne") : t("schedPlanClearedEnded", { n: String(removed) }));
						}
						await refreshAndBroadcast();
						setSaving(false);
					} catch (cause) {
						setError(String((cause && cause.message) || cause));
						setSaving(false);
					}
				};

				const openQuickPreset = (preset) => {
					if (saving || plans.length >= PLAN_MAX) return;
					setConfirmDeleteId("");
					setError("");
					if (draft !== null && !draft.id) {
						setDraft((prev) => ({ ...prev, date: preset.date, time: preset.time, repeat: "once" }));
						return;
					}
					setDraft({
						id: "",
						enabled: true,
						kind: "shutdown",
						date: preset.date,
						time: preset.time,
						repeat: "once",
						every: 1,
						unit: "day",
						weekdays: [planDowOf(preset.date)],
						label: "",
						force: null,
					});
				};

				const openEdit = (plan) => {
					setConfirmDeleteId("");
					setError("");
					setDraft({
						id: plan.id,
						enabled: plan.enabled === true,
						kind: plan.kind,
						date: plan.date,
						time: plan.time,
						repeat: plan.repeat,
						every: Number(plan.every) || 1,
						unit: plan.unit || "day",
						weekdays: Array.isArray(plan.weekdays) && plan.weekdays.length > 0 ? [...plan.weekdays] : [planDowOf(plan.date)],
						label: String(plan.label ?? ""),
						force: typeof plan.force === "boolean" ? plan.force : null,
					});
				};

				const toggleWeekday = (dow) => {
					setDraft((prev) => {
						if (!prev) return prev;
						const set = new Set(Array.isArray(prev.weekdays) ? prev.weekdays : []);
						if (set.has(dow)) set.delete(dow);
						else set.add(dow);
						return { ...prev, weekdays: [...set].sort((a, b) => a - b) };
					});
				};

				if (busy) return React.createElement("p", { className: "dshdr-set-hint", role: "status" }, t("loading"));
				if (!supported) return React.createElement("p", { className: "dshdr-set-hint", "data-tone": "error", role: "alert" }, error);

				const nowMs = Date.now();
				const isPastOncePlan = (p) => p.repeat === "once" && p.enabled !== true && planLocalMs(p.date, p.time) + 120_000 < nowMs;
				const endedOnceCount = plans.filter(isPastOncePlan).length;
				const hoursConfigured = Number(behavior.hours) > 0;
				const hoursEnabled = behavior.on?.hours === true;
				const legacyRestartActive = behavior.legacyMigrated !== true && behavior.on?.restartAt === true;
				const legacyShutdownActive = behavior.legacyMigrated !== true && behavior.on?.shutdownAt === true;
				const legacyCount = behavior.legacyMigrated !== true ? ((behavior.restartAt ? 1 : 0) + (behavior.shutdownAt ? 1 : 0)) : 0;
				const enabledCount = plans.filter((p) => p.enabled === true).length + (hoursEnabled ? 1 : 0) + (legacyRestartActive ? 1 : 0) + (legacyShutdownActive ? 1 : 0);
				const totalCount = plans.length + (hoursConfigured ? 1 : 0) + legacyCount;
				const quickPresets = buildQuickPresets(nowMs);
				const dowNames = String(t("schedPlanWeekdayNames")).split(",");
				const dateParts = draft && isValidCalendarDateStr(draft.date) ? draft.date.split("-").map(Number) : [0, 0, 0];
				const showDateInput = draft !== null && draft.repeat !== "daily";
				const showWeekdays = draft !== null && (draft.repeat === "weekly" || (draft.repeat === "custom" && draft.unit === "week"));
				const allWeekdaysSelected = showWeekdays && (draft.repeat === "weekly" || (draft.repeat === "custom" && draft.unit === "week" && Number(draft.every) === 1)) && isEveryDayWeekdays(draft.weekdays);
				const showMonthEndHint = draft !== null && (draft.repeat === "monthly" || (draft.repeat === "custom" && draft.unit === "month")) && dateParts[2] >= 29;
				const showLeapHint = draft !== null && (draft.repeat === "yearly" || (draft.repeat === "custom" && draft.unit === "year")) && dateParts[1] === 2 && dateParts[2] === 29;
				const draftError = draft !== null ? validateDraft(draft) : "";
				const previewList = draft !== null ? previewPlanOccurrences(draft, nowMs, 3) : [];
				const conflictWarnings = draft !== null ? analyzePlanConflicts(draft, behavior, nextRuns, previewList, nowMs) : [];

				const renderEditor = () => {
					if (draft === null) return null;
					const isExisting = draft.id !== "";
					const dateLabelKey = draft.repeat === "daily" ? "schedPlanTimeOnlyLabel" : draft.repeat === "once" ? "schedPlanDateLabel" : "schedPlanStartDateLabel";
					const editorCard = React.createElement("div", {
						ref: editorRef,
						tabIndex: -1,
						className: "dshdr-plan-editor",
						role: "dialog",
						"aria-modal": "true",
						"aria-labelledby": "dshdr-plan-editor-title",
						"data-editing-id": isExisting ? draft.id : "new",
						onKeyDown: (e) => {
							if (e.key === "Escape") {
								if (typeof e.preventDefault === "function") e.preventDefault();
								if (typeof e.stopPropagation === "function") e.stopPropagation();
								if (typeof e.nativeEvent?.stopImmediatePropagation === "function") e.nativeEvent.stopImmediatePropagation();
								closeEditor();
							}
						},
					},
						React.createElement("div", { className: "dshdr-plan-editor-head" },
							React.createElement("span", { id: "dshdr-plan-editor-title", className: "dshdr-plan-editor-title" }, t(isExisting ? "schedPlanEditorEdit" : "schedPlanEditorNew")),
							React.createElement("span", { className: "dshdr-plan-editor-head-actions" },
								React.createElement("span", { className: "dshdr-plan-editor-esc" }, t("schedPlanSaveHint")),
								React.createElement("button", {
									type: "button",
									className: "dshdr-plan-modal-close",
									"aria-label": t("schedPlanCloseAria"),
									disabled: saving,
									onClick: closeEditor,
								}, "×"))),
						!isExisting ? React.createElement("div", { className: "dshdr-plan-editor-quick" },
							React.createElement("span", { className: "dshdr-plans-quick-label" }, t("schedPlanQuickLabel")),
							...quickPresets.map((preset) => React.createElement("button", {
								type: "button",
								key: preset.id,
								className: "dshdr-plan-quick-chip",
								"data-selected": draft.repeat === "once" && draft.date === preset.date && draft.time === preset.time ? "1" : "0",
								disabled: saving,
								onClick: () => setDraft((prev) => ({ ...prev, date: preset.date, time: preset.time, repeat: "once" })),
							}, t(preset.labelKey)))) : null,
						React.createElement("div", { className: "dshdr-plan-grid" },
							React.createElement("span", { className: "dshdr-plan-field-label" }, t("schedPlanKindLabel")),
							React.createElement("div", { className: "dshdr-seg", role: "group", "aria-label": t("schedPlanKindLabel") },
								["restart", "shutdown"].map((k) => React.createElement("button", {
									type: "button",
									key: k,
									className: "dshdr-seg-btn",
									"data-kind": k,
									"aria-pressed": draft.kind === k ? "true" : "false",
									onClick: () => setDraft((prev) => ({ ...prev, kind: k })),
								}, k === "shutdown" ? t("schedKindShutdown") : t("schedKindRestart")))),
							React.createElement("span", { className: "dshdr-plan-field-label" }, t("schedPlanRepeatLabel")),
							React.createElement("div", { className: "dshdr-plan-inline" },
								React.createElement(RepeatSelect, {
									id: "dshdr-plan-repeat",
									value: draft.repeat,
									options: PLAN_REPEAT_OPTIONS,
									label: t("schedPlanRepeatLabel"),
									disabled: saving,
									onChange: (val) => setDraft((prev) => ({
										...prev,
										repeat: val,
										weekdays: (val === "weekly" || (val === "custom" && prev.unit === "week")) && (!prev.weekdays || prev.weekdays.length === 0) ? [planDowOf(prev.date)] : prev.weekdays,
									})),
								}),
								draft.repeat === "custom" ? React.createElement("span", { className: "dshdr-plan-custom-every" },
									React.createElement("span", { className: "dshdr-plan-field-label" }, t("schedPlanEveryLabel")),
									React.createElement("input", {
										id: "dshdr-plan-every",
										type: "number",
										min: 1,
										max: 365,
										step: 1,
										className: "dshdr-field-input dshdr-plan-num",
										value: String(draft.every),
										"aria-label": t("schedPlanEveryLabel"),
										onChange: (e) => setDraft((prev) => ({ ...prev, every: e.target.value })),
									}),
									React.createElement("div", { className: "dshdr-seg", role: "group" },
										PLAN_UNIT_OPTIONS.map(([val, key]) => React.createElement("button", {
											type: "button",
											key: val,
											className: "dshdr-seg-btn",
											"aria-pressed": draft.unit === val ? "true" : "false",
											onClick: () => setDraft((prev) => ({ ...prev, unit: val, weekdays: val === "week" && (!prev.weekdays || prev.weekdays.length === 0) ? [planDowOf(prev.date)] : prev.weekdays })),
										}, t(key))))) : null),
							React.createElement("span", { className: "dshdr-plan-field-label" }, t(dateLabelKey)),
							React.createElement("div", { className: "dshdr-plan-inline" },
								showDateInput ? React.createElement(DateField, {
									id: "dshdr-plan-date",
									value: draft.date,
									label: t(dateLabelKey),
									disabled: saving,
									onChange: (nextDate) => setDraft((prev) => ({
										...prev,
										date: nextDate,
										weekdays: (prev.repeat === "weekly" || (prev.repeat === "custom" && prev.unit === "week")) && (!prev.weekdays || prev.weekdays.length <= 1) ? [planDowOf(nextDate)] : prev.weekdays,
									})),
								}) : null,
								React.createElement(TimeField, {
									id: "dshdr-plan-time",
									value: draft.time,
									label: t("schedPlanTimeLabel"),
									disabled: saving,
									allowClear: false,
									onChange: (nextTime) => setDraft((prev) => ({ ...prev, time: nextTime })),
								})),
							showWeekdays ? React.createElement("span", { className: "dshdr-plan-field-label" }, t("schedPlanWeekdaysLabel")) : null,
							showWeekdays ? React.createElement("div", { className: "dshdr-weekdays", role: "group", "aria-label": t("schedPlanWeekdaysLabel") },
								[0, 1, 2, 3, 4, 5, 6].map((dow) => React.createElement("button", {
									type: "button",
									key: dow,
									className: "dshdr-weekday-chip",
									"aria-pressed": Array.isArray(draft.weekdays) && draft.weekdays.includes(dow) ? "true" : "false",
									onClick: () => toggleWeekday(dow),
								}, dowNames[dow] ?? String(dow)))) : null,
							React.createElement("span", { className: "dshdr-plan-field-label" }, t("schedPlanModeLabel")),
							React.createElement("div", { className: "dshdr-plan-inline" },
								React.createElement("div", { className: "dshdr-seg", role: "group", "aria-label": t("schedPlanModeLabel") },
									[
										[null, t("schedPlanModeFollow")],
										[false, t("schedPlanModeWait")],
										[true, t("schedPlanModeForce")],
									].map(([val, text]) => React.createElement("button", {
										type: "button",
										key: val === null ? "follow" : (val ? "force" : "wait"),
										className: "dshdr-seg-btn",
										"data-kind": val === true ? "shutdown" : undefined,
										"aria-pressed": (draft.force === undefined ? null : draft.force) === val ? "true" : "false",
										onClick: () => setDraft((prev) => ({ ...prev, force: val })),
									}, text))),
								(draft.force === null || draft.force === undefined)
									? React.createElement("span", { className: "dshdr-plan-follow-note" }, t("schedPlanModeFollowHint", { mode: behavior.force === true ? t("schedPlanModeForce") : t("schedPlanModeWait") }))
									: null),
							React.createElement("span", { className: "dshdr-plan-field-label" }, t("schedPlanLabelLabel")),
							React.createElement("input", {
								id: "dshdr-plan-label",
								type: "text",
								maxLength: 40,
								className: "dshdr-plan-text",
								placeholder: t("schedPlanLabelPlaceholder"),
								value: draft.label,
								"aria-label": t("schedPlanLabelLabel"),
								onChange: (e) => setDraft((prev) => ({ ...prev, label: e.target.value })),
							})),
						previewList.length > 0
							? React.createElement("div", { className: "dshdr-plan-preview", role: "status" },
								React.createElement("div", { className: "dshdr-plan-preview-head" },
									React.createElement("span", { className: "dshdr-plan-preview-label" }, t("schedPlanPreviewLabel")),
									React.createElement("span", { className: "dshdr-plan-dst-tag", title: t("schedPlanDstHint") }, t("schedPlanDstShort"))),
								React.createElement("span", { className: "dshdr-plan-preview-times" },
									previewList.map((item) => nextWhenOf(new Date(item.at).toISOString())).join(" · ")
									+ (draft.repeat === "once" ? t("schedPlanPreviewOnceSuffix") : "")))
							: React.createElement("div", { className: "dshdr-plan-preview", role: "alert" },
								React.createElement("span", { className: "dshdr-plan-preview-empty" }, draftError !== "" ? draftError : t("schedPlanPreviewEmpty"))),
						showMonthEndHint ? React.createElement("p", { className: "dshdr-field-hint" }, t("schedPlanMonthEndHint", { day: String(dateParts[2]) })) : null,
						showLeapHint ? React.createElement("p", { className: "dshdr-field-hint" }, t("schedPlanLeapHint")) : null,
						allWeekdaysSelected ? React.createElement("p", { className: "dshdr-field-hint", role: "status" }, t("schedPlanAllWeekdaysHint")) : null,
						conflictWarnings.length > 0 ? React.createElement("div", { className: "dshdr-plan-warns" },
							conflictWarnings.map((w, idx) => React.createElement("p", { key: idx, className: "dshdr-plan-warn", "data-tone": w.tone, role: "status" }, w.text))) : null,
						React.createElement("div", { className: "dshdr-plan-editor-foot" },
							React.createElement("div", { className: "dshdr-plan-editor-foot-left" },
								isExisting ? React.createElement("button", {
									type: "button",
									className: "dshdr-plan-delete",
									"data-confirm": confirmDeleteId === draft.id ? "1" : "0",
									disabled: saving,
									onClick: () => { void deletePlan(draft.id); },
								}, confirmDeleteId === draft.id ? t("schedPlanDeleteConfirm") : t("schedPlanDelete")) : null,
								isExisting ? React.createElement("button", {
									type: "button",
									className: "dshdr-plan-dup",
									disabled: saving || plans.length >= PLAN_MAX,
									onClick: duplicateDraft,
								}, t("schedPlanDuplicate")) : null),
							React.createElement("div", { className: "dshdr-plan-editor-foot-right" },
								React.createElement("button", { type: "button", className: "dshdr-plan-btn", disabled: saving, onClick: closeEditor }, t("schedPlanCancel")),
								React.createElement("button", { type: "button", className: "dshdr-plan-btn", "data-primary": "1", disabled: saving || draftError !== "", onClick: () => { void saveDraft(); } }, t("schedPlanSave")))));
					const modal = React.createElement("div", {
						className: "dshdr-plan-modal-backdrop",
						onMouseDown: (e) => { backdropDownRef.current = e.target === e.currentTarget; },
						onClick: (e) => {
							if (backdropDownRef.current && e.target === e.currentTarget && !saving) closeEditor();
							backdropDownRef.current = false;
						},
					}, React.createElement("div", { className: "dshdr-plan-modal" }, editorCard));
					if (ReactDOM !== null && typeof ReactDOM.createPortal === "function" && typeof document !== "undefined" && document.body) {
						return ReactDOM.createPortal(modal, document.body);
					}
					return modal;
				};

				const countText = plans.length === 0
					? (hoursEnabled ? t("schedPlansEmptyWithInterval") : t("schedPlansEmpty"))
					: hoursEnabled
						? (plans.length >= 10
							? t("schedPlansCountWithIntervalMax", { enabled: String(enabledCount), total: String(totalCount), plans: String(plans.length), max: String(PLAN_MAX) })
							: t("schedPlansCountWithInterval", { enabled: String(enabledCount), total: String(totalCount) }))
						: (plans.length >= 10
							? t("schedPlansCountUnifiedMax", { enabled: String(enabledCount), total: String(totalCount), plans: String(plans.length), max: String(PLAN_MAX) })
							: t("schedPlansCountUnified", { enabled: String(enabledCount), total: String(totalCount) }));

				return React.createElement("div", { className: "dshdr-plans" },
					error !== "" ? React.createElement("p", { className: "dshdr-field-hint dshdr-field-error", "data-tone": "error", role: "alert" }, error) : null,
					notice !== "" ? React.createElement("p", { className: "dshdr-field-hint dshdr-plan-notice", role: "status" }, notice) : null,
					plans.length > 0 ? React.createElement("div", { className: "dshdr-plans-list" },
						plans.map((plan) => {
							const nextRun = nextRuns.find((item) => item?.key === "plan:" + plan.id) ?? null;
							const isPastOnce = isPastOncePlan(plan);
							const hasLabel = typeof plan.label === "string" && plan.label.trim() !== "";
							const cadenceText = formatPlanCadence(plan);
							const fullRuleText = formatPlanRepeat(plan);
							const titleText = hasLabel ? plan.label.trim() : cadenceText;
							const planForced = typeof plan.force === "boolean" ? plan.force : behavior.force === true;
							const modeLabel = planForced ? t("schedPlanModeForce") : t("schedPlanModeWait");
							const switchLabel = t("scheduleEnable", { label: hasLabel ? plan.label.trim() : scheduleKindOf(plan.kind) + " · " + fullRuleText });
							const switchNode = OfficialSwitch
								? React.createElement(OfficialSwitch, { id: "dshdr-plan-sw-" + plan.id, checked: plan.enabled === true, disabled: saving, label: switchLabel, onChange: (next) => { void togglePlan(plan, next); } })
								: React.createElement("input", { id: "dshdr-plan-sw-" + plan.id, type: "checkbox", role: "switch", checked: plan.enabled === true, disabled: saving, "aria-label": switchLabel, onChange: (e) => { void togglePlan(plan, e.target.checked); } });
							return React.createElement("div", { key: plan.id, className: "dshdr-plan-row", "data-plan-id": plan.id },
								React.createElement("div", { className: "dshdr-plan-copy" },
									React.createElement("div", { className: "dshdr-plan-title-row" },
										React.createElement("span", { className: "dshdr-plan-kind", "data-kind": plan.kind, "data-paused": plan.enabled === true ? undefined : "1" }, scheduleKindOf(plan.kind)),
										React.createElement("span", { className: "dshdr-plan-label", "data-paused": plan.enabled === true ? undefined : "1" }, titleText),
										hasLabel ? React.createElement("span", { className: "dshdr-plan-cadence-inline" }, "· " + cadenceText) : null,
										isPastOnce ? React.createElement("span", { className: "dshdr-plan-badge" }, t("schedPlanEnded")) : null),
									plan.enabled === true && nextRun !== null && nextRun.at
										? React.createElement("span", { className: "dshdr-field-next dshdr-plan-next", "data-soon": scheduleIsImminent(nextRun, false) ? "1" : "0" },
											React.createElement("span", { className: "dshdr-plan-next-text" }, t("nextRunLine", { when: nextWhenOf(nextRun.at) + " · " + remainTextOf(nextRun.inMs) })),
											React.createElement("button", {
												type: "button",
												className: "dshdr-plan-mode-btn",
												"data-force": planForced ? "1" : "0",
												disabled: saving,
												title: t("schedPlanModeToggleTitle"),
												"aria-label": t("schedPlanModeToggleTitle") + "：" + modeLabel,
												onClick: () => { void togglePlanForce(plan, planForced); },
											}, modeLabel))
										: null),
								React.createElement("div", { className: "dshdr-plan-time-col" },
									React.createElement("span", {
										className: "dshdr-field-value dshdr-field-chip",
										"data-kind": plan.kind,
										"data-paused": plan.enabled === true ? undefined : "1",
									}, plan.time)),
								React.createElement("div", { className: "dshdr-plan-edit-col" },
									React.createElement("button", { type: "button", className: "dshdr-field-edit", disabled: saving, onClick: () => openEdit(plan) }, t("editAction"))),
								React.createElement("div", { className: "dshdr-plan-sw-col" }, switchNode));
						})) : null,
					draft !== null ? renderEditor() : null,
					draft === null && plans.length < PLAN_MAX ? React.createElement("div", { className: "dshdr-plans-quickbar" },
						React.createElement("span", { className: "dshdr-plans-quick-label" }, t("schedPlanQuickLabel")),
						...quickPresets.map((preset) => React.createElement("button", {
							type: "button",
							key: preset.id,
							className: "dshdr-plan-quick-chip",
							disabled: saving,
							onClick: () => openQuickPreset(preset),
						}, t(preset.labelKey)))) : null,
					React.createElement("div", { className: "dshdr-plans-foot", "data-quick": draft === null && plans.length < PLAN_MAX ? "1" : "0", "data-empty": plans.length === 0 && draft === null ? "1" : "0" },
						React.createElement("span", { className: "dshdr-plans-count" }, countText),
						React.createElement("div", { className: "dshdr-plans-foot-actions" },
							endedOnceCount > 0 ? React.createElement("button", {
								type: "button",
								className: "dshdr-plans-clear-ended",
								disabled: saving,
								onClick: () => { void clearEndedPlans(); },
							}, t("schedPlanClearEnded", { n: String(endedOnceCount) })) : null,
							React.createElement("button", {
								type: "button",
								className: "dshdr-plans-add",
								disabled: saving || (draft === null && plans.length >= PLAN_MAX),
								onClick: () => { setConfirmDeleteId(""); setError(""); setDraft(defaultPlanDraft()); },
							}, plans.length >= PLAN_MAX && draft === null ? t("schedPlansLimitReached", { max: String(PLAN_MAX) }) : "+ " + t("schedPlansAdd")))));
			}
