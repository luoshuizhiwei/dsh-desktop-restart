			// ── §10.2e 附带开关与清理 ─────────────────────────────────────────
			function AuthCookieWarning({ health }) {
				return health?.warn === true && health.last?.sample?.estimatedBytes >= health.limitBytes * 0.8
					? React.createElement("p", { role: "alert", className: "dshdr-hint", "data-tone": "warn" }, t("cookieWarning")) : null;
			}

			function AuthCookieHealth() {
				const [health, setHealth] = React.useState(null);
				const [busy, setBusy] = React.useState(true);
				// 2026-11-17：默认只显示横条；开关决定是否展开详情。超限时强制展开（安全）。
				const [foldOpen, setFoldOpen] = React.useState(() => {
					try { return window.localStorage.getItem(COOKIE_DETAIL_KEY) === "1"; } catch { return false; }
				});
				const setFold = (next) => {
					const value = next === true;
					setFoldOpen(value);
					try { window.localStorage.setItem(COOKIE_DETAIL_KEY, value ? "1" : "0"); } catch { /* 缓存不可写：下次默认折叠 */ }
				};
				const [error, setError] = React.useState("");
				React.useEffect(() => {
					let mounted = true;
					fetchStatus().then(status => {
						if (!mounted) return;
						setHealth(status.authCookie ?? null);
						if (!status.authCookie) setError(status.statusAvailable ? t("cookieUnsupported") : status.statusError || t("statusUnavailable"));
						setBusy(false);
					});
					return () => { mounted = false; };
				}, []);
				const save = async (key, value) => {
					setBusy(true);
					try {
						const body = await savePreference(key + "=" + value);
						if (body.ok === false) throw new Error(body.error || t("localSaveFailed"));
						if (body.reconciled) {
							if (body.status.statusAvailable && body.status.authCookie) setHealth(body.status.authCookie);
							setError(body.error);
							return;
						}
						if (!body.authCookie) throw new Error(t("cookieUnsupported"));
						setHealth(body.authCookie); setError("");
					} catch (cause) { setError(t("localSaveFailed") + String(cause?.message ?? cause)); }
					finally { setBusy(false); }
				};
				const sample = health?.last?.sample;
				const status = health?.last?.status;
				const statusKey = status === "normal" ? "cookieNormal" : status === "near" ? "cookieNear" : status === "exceeded" ? "cookieExceeded" : "cookieUnavailable";
				const reason = health?.last?.reason;
				const reasonKey = reason === "check-timeout" ? "cookieReasonTimeout" : reason === "sqlite-unavailable" ? "cookieReasonSqlite" : reason === "old-instance-running" ? "cookieReasonRunning" : reason === "database-unavailable" || reason === "database-missing" ? "cookieReasonDatabase" : reason === "backup-failed" || reason === "backup-retention-failed" ? "cookieReasonBackup" : "cookieReasonOther";
				const ratio = sample ? (sample.estimatedBytes / health.limitBytes * 100).toFixed(1) : null;
				const optionRow = (key, label, hint, checked) => React.createElement("div", {className:"dshdr-cookie-option"},
					React.createElement("div", {className:"dshdr-cookie-option-text"},
						React.createElement("span", {className:"dshdr-cookie-option-label"}, label),
						hint ? React.createElement("span", {className:"dshdr-cookie-option-hint"}, hint) : null),
					OfficialSwitch
						? React.createElement(OfficialSwitch, {checked, disabled: busy || !health, label, onChange: value => save(key, value ? "1" : "0")})
						: React.createElement("label", null, React.createElement("input", {type:"checkbox", checked, disabled: busy || !health, "aria-label": label, onChange: event => save(key, event.target.checked ? "1" : "0")})));
				const usageLine = sample ? (sample.estimatedBytes / 1024).toFixed(2) + " KB (" + ratio + "%)" : t("cookieNoSample");
				const effectiveOpen = foldOpen || status === "exceeded";
				const forceExpanded = status === "exceeded";
				const toggleFold = () => {
					if (forceExpanded) return;
					setFold(!effectiveOpen);
				};
				return React.createElement("div", {className:"dshdr-health-fold"},
					React.createElement("button", {
						type: "button",
						className: "dshdr-health-head",
						"aria-expanded": effectiveOpen,
						"aria-controls": "dshdr-cookie-detail",
						"aria-label": t("cookieDetailToggle"),
						onClick: toggleFold,
					},
						React.createElement("span", {className:"dshdr-health-meta"},
							React.createElement("span", {className:"dshdr-health-title-row"},
								React.createElement("span", {className:"dshdr-health-title"}, t("cookieTitle")),
								sample ? React.createElement("span", {className:"dshdr-cookie-badge", "data-tone": status === "near" ? "warn" : status === "exceeded" ? "error" : "ok"}, t(statusKey)) : null),
							React.createElement("span", {className:"dshdr-set-hint"}, t("cookieHint"))),
						React.createElement("span", {className:"dshdr-health-tail"},
							!effectiveOpen && sample
								? React.createElement("progress", {
									className: "dshdr-health-mini",
									"data-tone": status === "near" ? "warn" : status === "exceeded" ? "error" : "ok",
									max: health.limitBytes,
									value: sample.estimatedBytes > 0
										? Math.max(Math.min(sample.estimatedBytes, health.limitBytes), health.limitBytes * 0.08)
										: 0,
									"aria-label": t("cookieUsed"),
								})
								: null,
							React.createElement("span", {className:"dshdr-health-summary"},
								sample ? (sample.estimatedBytes / 1024).toFixed(2) + " / 16 KB" : t("cookieNoSample")),
							React.createElement("span", {className:"dshdr-health-chevron", "aria-hidden":"true"}, ChevronGlyph(effectiveOpen, 14)))),
					effectiveOpen ? React.createElement("div", {id:"dshdr-cookie-detail", className:"dshdr-cookie-detail"},
						status === "exceeded" ? React.createElement("p", {role:"alert"}, t("cookieManual")) : null,
						React.createElement("div", {className:"dshdr-cookie-body"},
						// 第一层：一眼看到「用了多少、占几成」
						React.createElement("div", {className:"dshdr-cookie-headline"},
							React.createElement("span", {className:"dshdr-cookie-usage"}, t("cookieUsed") + ": " + usageLine),
							React.createElement("span", {className:"dshdr-cookie-limit"}, t("cookieLimit") + ": 16 KB (16384 bytes)")),
						sample ? React.createElement("progress", {max: health.limitBytes, value: Math.min(sample.estimatedBytes, health.limitBytes), "aria-label": t("cookieUsed")}) : null,
						// 第二层：三条关键事实并排，不再一行一条
						React.createElement("div", {className:"dshdr-cookie-facts"},
							React.createElement("span", {className:"dshdr-cookie-fact"}, React.createElement("span", {className:"dshdr-cookie-fact-label"}, t("cookieCount") + ":"), React.createElement("span", {className:"dshdr-cookie-fact-value"}, sample ? String(sample.authCount) : t("cookieUnavailable"))),
							React.createElement("span", {className:"dshdr-cookie-fact"}, React.createElement("span", {className:"dshdr-cookie-fact-label"}, t("cookieChecked") + ":"), React.createElement("span", {className:"dshdr-cookie-fact-value"}, localDateTimeOf(health?.last?.checkedAt) || t("cookieNever"))),
							React.createElement("span", {className:"dshdr-cookie-fact"}, React.createElement("span", {className:"dshdr-cookie-fact-label"}, t("cookieSnapshot") + ":"), React.createElement("span", {className:"dshdr-cookie-fact-value"}, t(statusKey))),
						sample && sample.checkedAt !== health?.last?.checkedAt ? React.createElement("p", {className:"dshdr-cookie-note"}, t("cookieSnapshot") + ": " + (localDateTimeOf(sample.checkedAt) || t("cookieNever"))) : null,
						status === "unavailable" ? React.createElement("p", {role:"status", className:"dshdr-cookie-note"}, t("cookieError") + t(reasonKey) + " (" + String(health.last.errorCode) + ")") : null,
						// 第三层：选项每行一个开关，副标题紧随其后
						React.createElement("div", {className:"dshdr-cookie-options"},
							optionRow("authCookieBackup", t("cookieBackup"), t("cookieRisk") + " " + t("cookieBenefit"), health?.backup === true),
							optionRow("authCookieWarn", t("cookieWarn"), t("cookieWarnHint"), health?.warn !== false),
							optionRow("authCookiePrune", t("cookiePrune"), t("cookiePruneHint"), health?.prune === true)),
						health?.last?.cleanup?.performed === true ? React.createElement("p", {className:"dshdr-set-result", "data-tone":"ok"}, t("cookiePruned",{n:String(health.last.cleanup.removed)})) : null,
						health?.last?.cleanup?.enabled === true && health?.last?.cleanup?.performed === false ? React.createElement("p", {className:"dshdr-set-result", "data-tone":"warn"}, t("cookiePruneFailed")) : null,
						React.createElement("div", {className:"dshdr-cookie-actions"},
							React.createElement(OfficialButton ?? "button", {type:"button", variant:"ghost", className: OfficialButton ? undefined : "dshdr-btn", "data-variant":"ghost", disabled: busy || !health, onClick: () => save("checkAuthCookie","1")}, t("cookieRecheck"))),
						health?.checkPending ? React.createElement("p", {role:"status", className:"dshdr-cookie-note"}, t("cookiePending")) : null,
						React.createElement(AuthCookieWarning, {health}),
						error ? React.createElement("p", {role:"alert", className:"dshdr-cookie-note"}, error) : null,
						// 长说明折叠：默认不占视线，需要时展开
						React.createElement("details", {className:"dshdr-cookie-notes-fold"},
							React.createElement("summary", null, t("cookieNotesTitle")),
							React.createElement("p", {className:"dshdr-cookie-note"}, t("cookieLocked")),
							React.createElement("p", {className:"dshdr-cookie-note"}, t("cookieEstimate")))))) : null);
			}

			/**
			 * 重启历史的三块公共零件（2026-11-27 第三轮：明细搬进面板）。
			 *
			 * 数据只有一个来源：`/status` 的 `historyStats` + `historyItems`。
			 * 面板那条 5 秒轮询已经是唯一的轮询，历史绝不能再单发一条请求 ——
			 * 那会破坏「面板/设置只有一条轮询」的约束（测试用 timerDelays() 守着）。
			 */

			/** 摘要句：近 N 次中位 X 秒 · 最快 · 最慢。没有样本时返回空串。 */
			function historySummaryOf(stats) {
				if (stats === null || typeof stats !== "object" || !Number.isFinite(stats.medianMs)) return "";
				const vars = {
					n: String(stats.n),
					med: (stats.medianMs / 1000).toFixed(1),
					avg: (stats.avgMs / 1000).toFixed(1),
					min: (stats.minMs / 1000).toFixed(1),
					max: (stats.maxMs / 1000).toFixed(1),
				};
				if (stats.metric === "window" || stats.metric === "readyWait") {
					const raw = t("historyStatMetric", {
						...vars,
						metric: t(stats.metric === "window" ? "historyMetricWindow" : "historyMetricReadyWait"),
					});
					return stats.n === 1 ? raw.replace(/\brestarts\b/u, "restart") : raw;
				}
				const raw = t("historyStat", vars);
				return stats.n === 1 ? raw.replace(/\brestarts\b/u, "restart") : raw;
			}
			/** 设置页窄列短摘要：不带「最快/最慢」，避免折出两字孤尾（2026-12-25）。 */
			function historyCompactSummaryOf(stats) {
				if (stats === null || typeof stats !== "object" || !Number.isFinite(stats.medianMs) || !Number.isFinite(stats.avgMs)) return "";
				const vars = { n: String(stats.n), med: (stats.medianMs / 1000).toFixed(1), avg: (stats.avgMs / 1000).toFixed(1) };
				if (stats.metric === "window" || stats.metric === "readyWait") {
					const raw = t("historyStatMetricCompact", { ...vars, metric: t(stats.metric === "window" ? "historyMetricWindow" : "historyMetricReadyWait") });
					return stats.n === 1 ? raw.replace(/\brestarts\b/u, "restart") : raw;
				}
				const raw = t("historyStatCompact", vars);
				return stats.n === 1 ? raw.replace(/\brestarts\b/u, "restart") : raw;
			}

			/**
			 * 顶部状态格里的「上次重启」：最新一条记录的等就绪时长（28 秒 → 「28.0 秒」）。
			 * 没记录、或最新一条没记到等就绪时给「—」，不编一个数出来。
			 * @param {object[]} items - /status 的 historyItems（已按时间倒序）。
			 * @returns {string} 展示用的时长文本。
			 */
			/**
			 * 最新一条**真的重启过**的记录。
			 *
			 * 定时关闭也会写一条 op（result=ok、reason=stopped-by-schedule），
			 * 它没有「等就绪」这一段。若直接取 items[0]，关闭之后顶部会显示「—」、
			 * 下面那行「本次」整行消失 —— 看起来像重启数据丢了。按有没有等就绪来筛。
			 * @param {object[]} items - /status 的 historyItems（已按时间倒序）。
			 * @returns {object|null} 最新一条带等就绪时长的记录。
			 */
			function latestRestartOf(items) {
				if (!Array.isArray(items)) return null;
				for (const row of items) {
					if (row === null || typeof row !== "object") continue;
					if (row.result !== "ok" || row.reason === "stopped-by-schedule") continue;
					const hasWindow = typeof row.windowMs === "number" && Number.isFinite(row.windowMs) && row.windowMs >= 0;
					const hasReadyWait = typeof row.readyWaitMs === "number" && Number.isFinite(row.readyWaitMs) && row.readyWaitMs >= 0;
					if (hasWindow || hasReadyWait) return row;
				}
				return null;
			}

			/**
			 * 一次重启的「用时」：窗口关闭到窗口重新出现（2026-11-30）。
			 *
			 * 这才是用户嘴里的「重启时间」——之前拿 readyWait（拉起→双回执）当它，
			 * 于是顶部 32.2 秒、回执「停机 21 秒」、明细 41.3 秒三个数互相打架。
			 * 老记录没有 windowMs，退回 readyWaitMs 并由调用方标「约」。
			 * @param {object} row - 一条历史记录 / op 摘要。
			 * @returns {number|null} 毫秒；两个字段都没有时 null。
			 */
			function restartDurationOf(row) {
				if (row === null || typeof row !== "object") return null;
				if (typeof row.windowMs === "number" && Number.isFinite(row.windowMs) && row.windowMs >= 0) return row.windowMs;
				if (typeof row.readyWaitMs === "number" && Number.isFinite(row.readyWaitMs) && row.readyWaitMs >= 0) return row.readyWaitMs;
				return null;
			}

			function metricDurationOf(row, metric) {
				if (row === null || typeof row !== "object") return null;
				if (metric === "window") {
					return typeof row.windowMs === "number" && Number.isFinite(row.windowMs) && row.windowMs >= 0 ? row.windowMs : null;
				}
				if (metric === "readyWait") {
					return typeof row.readyWaitMs === "number" && Number.isFinite(row.readyWaitMs) && row.readyWaitMs >= 0 ? row.readyWaitMs : null;
				}
				return restartDurationOf(row);
			}

			function lastRunReadyText(items) {
				const latest = latestRestartOf(items);
				const ms = restartDurationOf(latest);
				if (ms === null) return "—";
				return t("secondsValue", { sec: (ms / 1000).toFixed(1) });
			}

			/**
			 * 「本次 vs 中位」：仅按同一指标口径且最新成功重启具有该指标时才比较，避免 window 与 readyWait 跨指标比较。
			 */
			function historyThisRunOf(items, stats) {
				const latest = latestRestartOf(items);
				if (latest === null) return "";
				if (stats === null || typeof stats !== "object" || !Number.isFinite(stats.medianMs) || stats.n < 3) return "";
				const metric = stats.metric === "window" || stats.metric === "readyWait" ? stats.metric : null;
				const curRaw = metric !== null ? metricDurationOf(latest, metric) : restartDurationOf(latest);
				if (curRaw === null) return "";
				const curText = (curRaw / 1000).toFixed(1);
				const medText = (stats.medianMs / 1000).toFixed(1);
				const diffNum = Number(Math.abs(Number(curText) - Number(medText)).toFixed(1));
				if (diffNum === 0) return t("historyThisRun", { cur: curText }) + " · " + t("historySameAsMedian");
				return t("historyThisRun", { cur: curText }) + " · "
					+ (Number(curText) < Number(medText) ? t("historyFaster", { d: diffNum.toFixed(1) }) : t("historySlower", { d: diffNum.toFixed(1) }));
			}

			/**
			 * 耗时趋势（统一口径）：左→右由旧到新，柱高与摘要使用同一 `stats.metric` 且仅统计成功重启。
			 * 非 ok、定时关闭或缺失当前指标的条目保留空位（`ratio: null`），真数值 `0` 保留 6% 最小高度。
			 */
			function historyShortDeltaOf(row, stats) {
				if (row === null || row === undefined || typeof row !== "object") return null;
				if (row.reason === "stopped-by-schedule" || row.result !== "ok") return null;
				if (stats === null || typeof stats !== "object" || !Number.isFinite(stats.medianMs) || stats.n < 3) return null;
				const metric = stats.metric === "window" || stats.metric === "readyWait" ? stats.metric : null;
				const curRaw = metric !== null ? metricDurationOf(row, metric) : restartDurationOf(row);
				if (curRaw === null) return null;
				const curText = (curRaw / 1000).toFixed(1);
				const medText = (stats.medianMs / 1000).toFixed(1);
				const diff = Number((Number(curText) - Number(medText)).toFixed(1));
				if (Math.abs(diff) < 0.1) return { text: t("deltaSameShort"), tone: "same" };
				return diff < 0
					? { text: t("deltaFastShort", { d: Math.abs(diff).toFixed(1) }), tone: "fast" }
					: { text: t("deltaSlowShort", { d: diff.toFixed(1) }), tone: "slow" };
			}

			function historyRowKeyOf(row, index) {
				return (typeof row?.id === "string" && row.id !== "") ? row.id : (String(row?.at ?? "") + "-" + String(index));
			}

			function historyTrendOf(items, stats) {
				if (!Array.isArray(items) || items.length < 3) return null;
				if (stats === null || typeof stats !== "object" || !Number.isFinite(stats.maxMs) || stats.maxMs < 0) return null;
				const metric = stats.metric === "window" || stats.metric === "readyWait" ? stats.metric : null;
				if (Number.isFinite(stats.n) && stats.n < 3) return null;
				const entries = items.slice().reverse().map((row, index, all) => {
					const safe = row !== null && typeof row === "object" ? row : {};
					const sourceIndex = all.length - 1 - index;
					const isShutdown = safe.reason === "stopped-by-schedule";
					const isValidOk = safe.result === "ok" && !isShutdown;
					const ready = !isValidOk ? null : (metric !== null ? metricDurationOf(safe, metric) : restartDurationOf(safe));
					const tone = isShutdown ? "warn" : safe.result === "ok" ? "ok" : safe.result === "failed" ? "error" : "warn";
					const isSlow = isValidOk && ready !== null && Number.isFinite(stats.medianMs) && ready > stats.medianMs;
					return {
						at: typeof safe.at === "string" ? safe.at : "",
						ms: ready,
						tone,
						speed: isSlow ? "slow" : "fast",
						latest: index === all.length - 1,
						sourceIndex,
						rowKey: historyRowKeyOf(safe, sourceIndex),
					};
				});
				const validValues = entries.map((entry) => entry.ms).filter((value) => value !== null);
				if (validValues.length < 3) return null;
				const scaleMax = metric !== null ? stats.maxMs : Math.max(0, ...validValues);
				if (!Number.isFinite(scaleMax) || scaleMax < 0) return null;
				const bars = entries.map((entry) => ({
					...entry,
					// 最短也留 6%：真 0ms 样本不是缺失，缺样本的 null 才留空位；全 0ms 时避免除零与 NaN。
					ratio: entry.ms === null ? null : (scaleMax > 0 ? Math.max(0.06, Math.min(1, entry.ms / scaleMax)) : 0.06),
				}));
				const medianRatio = Number.isFinite(stats.medianMs) && scaleMax > 0
					? Math.max(0.06, Math.min(1, stats.medianMs / scaleMax))
					: null;
				return {bars, scaleMax, medianRatio};
			}

			/**
			 * 趋势柱列：带 Y 轴刻度、中位虚线标签与 X 轴起止时间；点击任意柱切换右侧拆解。
			 */
			function HistoryTrend({items, stats, activeRowKey, onSelectBar}) {
				const trend = historyTrendOf(items, stats);
				if (trend === null) return null;
				const trendLabelKey = stats?.metric === "window"
					? "historyTrendWindowLabel"
					: (stats?.metric === "readyWait" ? "historyTrendReadyLabel" : "historyTrendLabel");
				const rangeText = Number.isFinite(stats?.minMs) && Number.isFinite(stats?.maxMs)
					? t("historyTrendRange", { min: (stats.minMs / 1000).toFixed(1), max: (stats.maxMs / 1000).toFixed(1) })
					: "";
				const interactive = typeof onSelectBar === "function";
				const maxLabel = (trend.scaleMax / 1000).toFixed(1) + "s";
				const midLabel = (trend.scaleMax / 2000).toFixed(1) + "s";
				const oldestWhen = relativeDateTimeOf(trend.bars[0]?.at ?? "").replace(/:\d{2}$/u, "");
				const newestWhen = relativeDateTimeOf(trend.bars[trend.bars.length - 1]?.at ?? "").replace(/:\d{2}$/u, "");
				return React.createElement("div", {className:"dshdr-trend-pane"},
					React.createElement("div", {className:"dshdr-trend-head"},
						React.createElement("span", {className:"dshdr-trend-label-wrap"},
							React.createElement("span", {className:"dshdr-trend-label"}, t(trendLabelKey)),
							rangeText !== "" ? React.createElement("span", {className:"dshdr-trend-range"}, rangeText) : null),
						interactive ? React.createElement("span", {className:"dshdr-trend-tip"}, t("trendClickHint")) : null),
					React.createElement("div", {className:"dshdr-trend-chart"},
						React.createElement("div", {className:"dshdr-trend-yaxis", "aria-hidden":"true"},
							React.createElement("span", null, maxLabel),
							React.createElement("span", null, midLabel),
							React.createElement("span", null, "0s")),
						React.createElement("div", {className:"dshdr-trend-body"},
							React.createElement("div", {className:"dshdr-trend-wrap"},
								React.createElement("span", {className:"dshdr-trend-gridline", style:{top:"0%"}, "aria-hidden":"true"}),
								React.createElement("span", {className:"dshdr-trend-gridline", style:{top:"50%"}, "aria-hidden":"true"}),
								React.createElement("span", {className:"dshdr-trend-gridline", "data-pos":"bottom", style:{bottom:"0%"}, "aria-hidden":"true"}),
								trend.medianRatio !== null ? React.createElement("span", {
									className: "dshdr-trend-median",
									style: { bottom: `${Number((trend.medianRatio * 100).toFixed(2))}%` },
									title: t("historyMedianLine", { sec: (stats.medianMs / 1000).toFixed(1) }),
									"aria-hidden": "true",
								}, React.createElement("span", {className:"dshdr-trend-median-label"}, t("historyMedianLine", { sec: (stats.medianMs / 1000).toFixed(1) }))) : null,
								React.createElement("div", {className:"dshdr-trend"},
									trend.bars.map((bar, index) => {
										const when = localDateTimeOf(bar.at) || bar.at || "—";
										if (bar.ratio === null) {
											return React.createElement("span", {
												key: `gap-${index}`,
												className: "dshdr-trend-gap",
												title: t("historyTrendEmptyBar", {when}),
											});
										}
										const isActive = activeRowKey !== null && activeRowKey !== undefined && activeRowKey !== ""
											? bar.rowKey === activeRowKey
											: bar.latest;
										return React.createElement("span", {
											key: `bar-${index}`,
											className: "dshdr-trend-bar",
											"data-tone": bar.tone,
											"data-speed": bar.speed,
											"data-val": (bar.ms / 1000).toFixed(1),
											...(bar.latest ? {"data-latest": "1"} : {}),
											...(isActive ? {"data-active": "1"} : {}),
											...(interactive ? {
												role: "button",
												tabIndex: 0,
												"aria-pressed": isActive,
												"aria-label": t("historyTrendBar", {when, sec: (bar.ms / 1000).toFixed(1)}),
												onClick: () => onSelectBar(bar.rowKey),
												onKeyDown: (ev) => {
													if (ev.key === "Enter" || ev.key === " ") {
														ev.preventDefault();
														onSelectBar(bar.rowKey);
													}
												},
											} : {}),
											style: {height: `${Number((bar.ratio * 100).toFixed(2))}%`},
											title: t("historyTrendBar", {when, sec: (bar.ms / 1000).toFixed(1)}),
										});
									}))),
							React.createElement("div", {className:"dshdr-trend-xaxis", "aria-hidden":"true"},
								React.createElement("span", null, oldestWhen),
								React.createElement("span", null, newestWhen)))));
			}

			function historyResultLabelOf(row) {
				if (row?.reason === "stopped-by-schedule") return t("historyResultShutdown");
				if (row?.result === "ok") return t("historyResultOk");
				if (row?.result === "failed") return t("historyResultFailed");
				if (row?.result === "unknown") return t("historyResultUnknown");
				return String(row?.result ?? "");
			}

			/** 明细表：一行一次重启。点击任意行切换上方右侧阶段拆解，表格本身不撑开、不挤掉页脚。 */
			function HistoryRows(items, stats, activeKey, onSelectRow) {
				const metric = stats?.metric === "window" || stats?.metric === "readyWait" ? stats.metric : null;
				const colKey = metric === "window" ? "historyColWindow" : (metric === "readyWait" ? "historyColReadyCol" : "historyColDuration");
				const allItems = Array.isArray(items) ? items : [];
				const validMsList = allItems.map((r) => (r?.reason === "stopped-by-schedule" || r?.result !== "ok") ? null : (metric !== null ? metricDurationOf(r, metric) : restartDurationOf(r))).filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0);
				const scaleMax = (metric !== null && Number.isFinite(stats?.maxMs) && stats.maxMs > 0) ? stats.maxMs : Math.max(0, ...validMsList);
				const rows = allItems.map((row, index) => {
					const rowKey = historyRowKeyOf(row, index);
					const isActive = activeKey === rowKey;
					const isShutdown = row?.reason === "stopped-by-schedule";
					const tone = isShutdown ? "warn" : row?.result === "ok" ? "ok" : row?.result === "failed" ? "error" : "warn";
					const ms = isShutdown ? null : (metric !== null ? metricDurationOf(row, metric) : restartDurationOf(row));
					const isSlow = !isShutdown && row?.result === "ok" && ms !== null && Number.isFinite(stats?.medianMs) && ms > stats.medianMs;
					const reasonNote = (!isShutdown && (row?.result === "failed" || row?.result === "unknown") && typeof row?.reason === "string" && row.reason !== "")
						? row.reason : "";
					const fullWhen = localDateTimeOf(row.at) || String(row.at ?? "").slice(0, 16);
					const shortWhen = relativeDateTimeOf(row.at) || fullWhen;
					const durationText = (() => {
						if (ms === null) return "—";
						const approx = metric === null && !Number.isFinite(row?.windowMs) ? t("approxMark") : "";
						return approx + t("secondsValue", {sec: (ms / 1000).toFixed(1)});
					})();
					const barPct = ms !== null && scaleMax > 0 ? Math.max(6, Math.min(100, Math.round((ms / scaleMax) * 100))) : 0;
					const deltaShort = historyShortDeltaOf(row, stats);
					const cells = [
						React.createElement("span", {className:"dshdr-history-at", title: fullWhen},
							shortWhen,
							reasonNote !== "" ? React.createElement("span", {className:"dshdr-history-reason", title: reasonNote}, "· " + reasonNote) : null),
						React.createElement("span", {className:"dshdr-history-total"},
							ms !== null && scaleMax > 0 ? React.createElement("span", {className:"dshdr-hrow-mini", "aria-hidden":"true"},
								React.createElement("span", {className:"dshdr-hrow-mini-fill", "data-speed": isSlow ? "slow" : "fast", style:{width: `${barPct}%`}})) : null,
							React.createElement("span", null, durationText)),
						React.createElement("span", {className:"dshdr-history-delta", "data-delta": deltaShort ? deltaShort.tone : undefined}, deltaShort ? deltaShort.text : "—"),
						React.createElement("span", {className:"dshdr-history-result", "data-tone": tone, title: reasonNote !== "" ? reasonNote : undefined},
							React.createElement("span", {className:"dshdr-history-result-dot", "aria-hidden":"true"}),
							historyResultLabelOf(row)),
					];
					if (typeof onSelectRow !== "function") {
						return React.createElement("div", {
							className: "dshdr-history-row",
							"data-active": isActive ? "1" : undefined,
							key: rowKey,
						}, ...cells);
					}
					return React.createElement("button", {
						type: "button",
						className: "dshdr-history-row dshdr-history-row-btn",
						"data-active": isActive ? "1" : "0",
						"aria-pressed": isActive,
						key: rowKey,
						onClick: () => onSelectRow(rowKey),
					}, ...cells);
				});
				return React.createElement(React.Fragment, null,
					React.createElement("div", {className:"dshdr-history-row dshdr-history-head"},
						React.createElement("span", {className:"dshdr-history-at"}, t("historyColWhen")),
						React.createElement("span", {className:"dshdr-history-total"}, t(colKey)),
						React.createElement("span", {className:"dshdr-history-delta"}, t("historyColDelta")),
						React.createElement("span", {className:"dshdr-history-result"}, t("historyColResult"))),
					...rows);
			}

			function RestartHistoryCard({history, stageLine, diag, onCopyDiag}) {
				const [selectedKey, setSelectedKey] = React.useState(null);
				const stats = history?.stats ?? null;
				const items = Array.isArray(history?.items) ? history.items : [];
				if (stats === null && items.length === 0) return null;
				const summary = historySummaryOf(stats);
				const trendData = historyTrendOf(items, stats);
				const activeIndex = selectedKey !== null
					? Math.max(0, items.findIndex((r, i) => historyRowKeyOf(r, i) === selectedKey))
					: 0;
				const activeRow = items[activeIndex] ?? null;
				const activeKey = activeRow !== null ? historyRowKeyOf(activeRow, activeIndex) : null;
				const latestRow = items[0] ?? null;
				const metric = stats?.metric === "window" || stats?.metric === "readyWait" ? stats.metric : null;
				const activeMs = activeRow !== null && activeRow.result === "ok" && activeRow.reason !== "stopped-by-schedule"
					? (metric !== null ? metricDurationOf(activeRow, metric) : restartDurationOf(activeRow))
					: null;
				const latestMs = latestRow !== null && latestRow.result === "ok" && latestRow.reason !== "stopped-by-schedule"
					? (metric !== null ? metricDurationOf(latestRow, metric) : restartDurationOf(latestRow))
					: null;
				// 按界面一位小数展示值做差，避免出现「27.0s vs 23.5s 却写快 3.4s」的算术错位。
				const winDiffMs = activeIndex > 0 && activeMs !== null && latestMs !== null
					? Math.round((Number((activeMs / 1000).toFixed(1)) - Number((latestMs / 1000).toFixed(1))) * 1000)
					: null;
				const activeDelta = historyShortDeltaOf(activeRow, stats);
				const thisRun = activeIndex === 0 ? historyThisRunOf(items, stats) : "";
				const activeWhen = activeRow !== null ? (relativeDateTimeOf(activeRow.at) || localDateTimeOf(activeRow.at) || String(activeRow.at ?? "").slice(0, 16)) : "";
				const activeSub = thisRun !== ""
					? thisRun
					: (activeMs !== null
						? t("secondsValue", { sec: (activeMs / 1000).toFixed(1) }) + (activeDelta !== null ? " · " + activeDelta.text : "")
						: historyResultLabelOf(activeRow));
				const shortcutKeys = formatShortcut("Cmd+Shift+R", "Ctrl+Shift+R");
				const hasInsightStages = activeRow !== null && stageBreakdownOf(activeRow.stages) !== null;
				const showSingleInsight = trendData === null;
				return React.createElement("div", {className:"dshdr-panel-history-card"},
					React.createElement("div", {className:"dshdr-history-card-head"},
						React.createElement("h3", {className:"dshdr-history-card-title"}, t("historyTitle")),
						summary !== "" ? React.createElement("span", {className:"dshdr-history-card-summary"}, summary) : null),
					React.createElement("div", {className:"dshdr-history-insight", "data-single": showSingleInsight ? "1" : undefined},
						React.createElement(HistoryTrend, {items, stats, activeRowKey: activeKey, onSelectBar: setSelectedKey}),
						activeRow !== null ? React.createElement(StageBar, {
							stages: activeRow.stages,
							compareStages: activeIndex > 0 ? latestRow?.stages : null,
							latestRun: activeIndex === 0,
							winDiffMs,
							headerMeta: {
								when: activeWhen,
								badge: activeIndex === 0 ? t("historyRowLatest") : t("historyRowHistory"),
								sub: activeSub,
							},
							fallbackSummary: !hasInsightStages && activeIndex === 0 && stageLine ? stageLine : undefined,
						}) : null),
					React.createElement("div", {className:"dshdr-history-list"}, HistoryRows(items, stats, activeKey, setSelectedKey)),
					React.createElement("div", {className:"dshdr-history-footer"},
						React.createElement("div", {className:"dshdr-history-footer-copy"},
							React.createElement("p", {className:"dshdr-history-note"}, t("historyHint")),
							React.createElement("p", {className:"dshdr-history-note"}, t("panelShortcutHint", { keys: shortcutKeys }))),
						typeof onCopyDiag === "function" ? React.createElement("button", {
							type: "button",
							className: "dshdr-btn dshdr-panel-diag-btn",
							"data-variant": "outline",
							disabled: diag?.busy === true,
							onClick: onCopyDiag,
						}, diag?.busy === true ? t("diagBusy") : (diag?.message !== "" && diag?.message !== undefined ? diag.message : t("diagCopy"))) : null));
			}

			/**
			 * 设置页那一行（2026-11-27 第三轮）：摘要 + 「在重启面板显示历史」开关。
			 *
			 * 开关只管显示，不影响统计 —— 上一轮被理解成「统计开关」，所以提示里写明。
			 * 纯本地偏好，默认开；面板下一次轮询（≤5 秒）就会跟上。
			 * @returns {object} React 元素。
			 */
			function RestartHistory() {
				const onPair = React.useState(historyPanelVisible);
				const on = onPair[0];
				const setOn = onPair[1];
				const statsPair = React.useState(null);
				const stats = statsPair[0];
				const setStats = statsPair[1];
				const itemsPair = React.useState([]);
				const items = itemsPair[0];
				const setItems = itemsPair[1];
				const countPair = React.useState(0);
				const count = countPair[0];
				const setCount = countPair[1];
				React.useEffect(() => {
					let live = true;
					fetchStatus().then((status) => {
						if (!live) return;
						setStats(status.historyStats ?? null);
						const list = Array.isArray(status.historyItems) ? status.historyItems : [];
						setItems(list);
						setCount(typeof status.historyCount === "number" ? status.historyCount : list.length);
					});
					return () => { live = false; };
				}, []);
				const toggle = (next) => {
					const value = next === true;
					setOn(value);
					setHistoryPanelVisible(value);
				};
				const control = OfficialSwitch
					? React.createElement(OfficialSwitch, {checked: on, onChange: toggle, label: t("historyPanelLabel")})
					: React.createElement("input", {type:"checkbox", checked: on, "aria-label": t("historyPanelLabel"), onChange: event => toggle(event.target.checked)});
				const summary = historyCompactSummaryOf(stats);
				const emptySummary = count > 0 ? t("historyNoValidSamples", { n: count }) : t("historyEmpty");
				const previewItems = items.slice(0, 3);
				const metric = stats?.metric === "window" || stats?.metric === "readyWait" ? stats.metric : null;
				return React.createElement("div", {className:"dshdr-history-set-card"},
					React.createElement("div", {className:"dshdr-set-row"},
						React.createElement("span", {className:"dshdr-set-text"},
							React.createElement("span", {className:"dshdr-set-label"}, t("historyTitle")),
							React.createElement("span", {className:"dshdr-set-hint"}, summary === "" ? emptySummary : summary),
							React.createElement("span", {className:"dshdr-set-hint"}, t("historyPanelHint"))),
						React.createElement("span", {className:"dshdr-set-actions"},
							React.createElement("button", {
								type: "button",
								className: "dshdr-history-open-btn",
								onClick: () => { try { openPanelByLayout(); } catch { /* 面板入口不可用时忽略 */ } },
							}, t("historyOpenPanel")),
							control)),
					previewItems.length > 0 ? React.createElement("div", {className:"dshdr-history-preview"},
						React.createElement("p", {className:"dshdr-history-preview-title"}, t("historyRecentTitle")),
						...previewItems.map((row, idx) => {
							const isOk = row?.result === "ok" && row?.reason !== "stopped-by-schedule";
							const ms = isOk ? (metric !== null ? metricDurationOf(row, metric) : restartDurationOf(row)) : null;
							const when = relativeDateTimeOf(row?.at) || localDateTimeOf(row?.at) || String(row?.at ?? "").slice(0, 16) || "—";
							const delta = historyShortDeltaOf(row, stats);
							const tone = row?.result === "ok" ? "ok" : (row?.result === "failed" ? "error" : "warn");
							return React.createElement("div", {key: historyRowKeyOf(row, idx), className:"dshdr-history-preview-row"},
								React.createElement("span", {className:"dshdr-history-preview-at"}, when),
								React.createElement("span", {className:"dshdr-history-preview-dur"}, ms !== null ? t("secondsValue", { sec: (ms / 1000).toFixed(1) }) : "—"),
								delta !== null ? React.createElement("span", {className:"dshdr-fact-pill", "data-delta": delta.tone}, delta.text) : null,
								React.createElement("span", {className:"dshdr-history-preview-res"},
									React.createElement("span", {className:"dshdr-history-result-dot", "data-tone": tone, "aria-hidden":"true"}),
									historyResultLabelOf(row)));
						})) : null);
			}

			function HideContactRow() {
				const countPair = React.useState(0);
				const bump = countPair[1];
				// 2026-11-15 C1：宿主权威对齐时通知已挂载的反馈行重渲染（菜单由 hider 直接同步）。
				Prefs.setHideContactRowBump(() => bump((n) => n + 1));
				const [saveError, setSaveError] = React.useState("");
				const on = Prefs.isHideContactOn();
				/**
				 * 拨一下开关：官方 Switch 给布尔值，万一将来给别的形状，就按「切换」理解。
				 * @param {unknown} next - 座位传来的新值。
				 */
				const toggle = (next) => {
					Prefs.setHideContact(typeof next === "boolean" ? next : !on).then((result) => {
						if (result.current === false) return;
						if (result.ok) {
							setSaveError("");
							bump((n) => n + 1);
							return;
						}
						setSaveError(t("localSaveFailed") + result.error);
						bump((n) => n + 1);
						Prefs.reconcileHideContact(result.seq).then((reconciled) => {
							if (reconciled.applied) bump((n) => n + 1);
						}).catch(() => {});
					});
				};
				const label = t("hideContactLabel");
				const control = OfficialSwitch !== null
					? React.createElement(OfficialSwitch, {
						checked: on,
						onChange: toggle,
						label: label,
					})
					: React.createElement("input", {
						type: "checkbox",
						checked: on,
						"aria-label": label,
						onChange: (event) => { toggle(event.target.checked); },
					});
				return React.createElement("div", { className: "dshdr-set-row" },
					React.createElement("span", { className: "dshdr-set-text" },
						React.createElement("span", { className: "dshdr-set-label" }, label),
						React.createElement("span", { className: "dshdr-set-hint", "aria-live": "polite" },
							on ? t("hideContactOn") : t("hideContactOff")),
						saveError !== "" ? React.createElement("span", { className: "dshdr-set-hint", role: "alert" }, saveError) : null),
					React.createElement("span", { className: "dshdr-set-actions" }, control));
			}

			/**
			 * 2026-12-19：「隐藏右下角的 NodeJS 诊断按钮」那一行 —— 与 HideContactRow 同一套开关写法。
			 * @returns {object} React 元素。
			 */
			function HideInspectorRow() {
				const countPair = React.useState(0);
				const bump = countPair[1];
				Prefs.setHideInspectorRowBump(() => bump((n) => n + 1));
				const [saveError, setSaveError] = React.useState("");
				const on = Prefs.isHideInspectorOn();
				const toggle = (next) => {
					Prefs.setHideNodeInspector(typeof next === "boolean" ? next : !on).then((result) => {
						if (result.current === false) return;
						if (result.ok) {
							setSaveError("");
							bump((n) => n + 1);
							return;
						}
						setSaveError(t("localSaveFailed") + result.error);
						bump((n) => n + 1);
						Prefs.reconcileHideNodeInspector(result.seq).then((reconciled) => {
							if (reconciled.applied) bump((n) => n + 1);
						}).catch(() => {});
					});
				};
				const label = t("hideInspectorLabel");
				const control = OfficialSwitch !== null
					? React.createElement(OfficialSwitch, {
						checked: on,
						onChange: toggle,
						label: label,
					})
					: React.createElement("input", {
						type: "checkbox",
						checked: on,
						"aria-label": label,
						onChange: (event) => { toggle(event.target.checked); },
					});
				return React.createElement("div", { className: "dshdr-set-row" },
					React.createElement("span", { className: "dshdr-set-text" },
						React.createElement("span", { className: "dshdr-set-label" }, label),
						React.createElement("span", { className: "dshdr-set-hint", "aria-live": "polite" },
							on ? t("hideInspectorOn", { shortcut: formatShortcut("Cmd+Option+I", "Ctrl+Shift+I") }) : t("hideInspectorOff")),
						saveError !== "" ? React.createElement("span", { className: "dshdr-set-hint", role: "alert" }, saveError) : null),
					React.createElement("span", { className: "dshdr-set-actions" }, control));
			}

			/**
			 * 2026-12-25：「忽略后台隐藏子代理（如记忆整理）」开关 —— 存宿主设置文件，
			 * 与守卫、等空闲、定时、interrupted 清单共用同一开关。
			 * @returns {object} React 元素。
			 */
			function IgnoreSubagentsRow(props) {
				const hostValue = props?.hostValue;
				const lastHostRef = React.useRef(undefined);
				const [on, setOn] = React.useState(null);
				const [supported, setSupported] = React.useState(false);
				const [busy, setBusy] = React.useState(true);
				const [saveError, setSaveError] = React.useState("");
				const seqRef = React.useRef(0);
				React.useEffect(() => {
					let mounted = true;
					fetchStatus().then((status) => {
						if (!mounted) return;
						if (status.statusAvailable !== true || typeof status.ignoreSubagents !== "boolean") {
							setSupported(false);
							setSaveError(status.statusAvailable === true ? t("hostTooOld") : (status.statusError || t("statusUnavailable")));
							setBusy(false);
							return;
						}
						lastHostRef.current = status.ignoreSubagents;
						setOn(status.ignoreSubagents);
						setSupported(true);
						setSaveError("");
						setBusy(false);
					});
					return () => { mounted = false; };
				}, []);
				React.useEffect(() => {
					if (typeof hostValue !== "boolean" || busy) return;
					if (lastHostRef.current === hostValue) return;
					lastHostRef.current = hostValue;
					setOn(hostValue);
					setSupported(true);
					setSaveError("");
				}, [hostValue, busy]);
				const toggle = async (next) => {
					if (!supported || busy) return;
					const target = typeof next === "boolean" ? next : on !== true;
					const seq = ++seqRef.current;
					setBusy(true);
					setSaveError("");
					invalidateStatusCache();
					try {
						const body = await savePreference("ignoreSubagents=" + (target ? "1" : "0"));
						if (seq !== seqRef.current) return;
						if (body.ok === false) throw new Error(body.error || t("localSaveFailed"));
						if (body.reconciled) {
							if (body.status?.statusAvailable === true && typeof body.status.ignoreSubagents === "boolean") setOn(body.status.ignoreSubagents);
							setSaveError(body.error);
							return;
						}
						setOn(typeof body.ignoreSubagents === "boolean" ? body.ignoreSubagents : target);
					} catch (cause) {
						if (seq !== seqRef.current) return;
						setSaveError(t("localSaveFailed") + String(cause?.message ?? cause));
					} finally {
						if (seq === seqRef.current) setBusy(false);
					}
				};
				const label = t("ignoreSubagentsLabel");
				const checked = on === true;
				const hintText = on === null
					? (saveError !== "" ? "" : t("loading"))
					: (checked ? t("ignoreSubagentsOn") : t("ignoreSubagentsOff"));
				const control = OfficialSwitch !== null
					? React.createElement(OfficialSwitch, {
						checked,
						disabled: !supported || busy,
						onChange: toggle,
						label: label,
					})
					: React.createElement("input", {
						type: "checkbox",
						checked,
						disabled: !supported || busy,
						"aria-label": label,
						onChange: (event) => { void toggle(event.target.checked); },
					});
				return React.createElement("div", { className: "dshdr-set-row", "data-setting": "ignoreSubagents" },
					React.createElement("span", { className: "dshdr-set-text" },
						React.createElement("span", { className: "dshdr-set-label" }, label),
						hintText !== "" ? React.createElement("span", { className: "dshdr-set-hint", "aria-live": "polite" }, hintText) : null,
						saveError !== "" ? React.createElement("span", { className: "dshdr-set-hint", "data-tone": "error", role: "alert" }, saveError) : null),
					React.createElement("span", { className: "dshdr-set-actions" }, control));
			}

			/**
			 * 是否弹出重启状态与完成轻提示（默认开启，存宿主设置文件）。
			 * @param {{ hostValue?: boolean }} props - 可选的宿主同步值。
			 * @returns {object} React 元素。
			 */
			function ShowToastsRow(props) {
				const hostValue = props?.hostValue;
				const lastHostRef = React.useRef(undefined);
				const [on, setOn] = React.useState(null);
				const [supported, setSupported] = React.useState(false);
				const [busy, setBusy] = React.useState(true);
				const [saveError, setSaveError] = React.useState("");
				const seqRef = React.useRef(0);
				React.useEffect(() => {
					let mounted = true;
					fetchStatus().then((status) => {
						if (!mounted) return;
						if (status.statusAvailable !== true || typeof status.showToasts !== "boolean") {
							setSupported(false);
							setSaveError(status.statusAvailable === true ? t("hostTooOld") : (status.statusError || t("statusUnavailable")));
							setBusy(false);
							return;
						}
						lastHostRef.current = status.showToasts;
						restartStore.setShowToasts?.(status.showToasts);
						setOn(status.showToasts);
						setSupported(true);
						setSaveError("");
						setBusy(false);
					});
					return () => { mounted = false; };
				}, []);
				React.useEffect(() => {
					if (typeof hostValue !== "boolean" || busy) return;
					if (lastHostRef.current === hostValue) return;
					lastHostRef.current = hostValue;
					restartStore.setShowToasts?.(hostValue);
					setOn(hostValue);
					setSupported(true);
					setSaveError("");
				}, [hostValue, busy]);
				const toggle = async (next) => {
					if (!supported || busy) return;
					const target = typeof next === "boolean" ? next : on !== true;
					const seq = ++seqRef.current;
					setBusy(true);
					setSaveError("");
					invalidateStatusCache();
					try {
						const body = await savePreference("showToasts=" + (target ? "1" : "0"));
						if (seq !== seqRef.current) return;
						if (body.ok === false) throw new Error(body.error || t("localSaveFailed"));
						if (body.reconciled) {
							if (body.status?.statusAvailable === true && typeof body.status.showToasts === "boolean") {
								restartStore.setShowToasts?.(body.status.showToasts);
								setOn(body.status.showToasts);
							}
							setSaveError(body.error);
							return;
						}
						const resolved = typeof body.showToasts === "boolean" ? body.showToasts : target;
						lastHostRef.current = resolved;
						restartStore.setShowToasts?.(resolved);
						setOn(resolved);
					} catch (cause) {
						if (seq !== seqRef.current) return;
						setSaveError(t("localSaveFailed") + String(cause?.message ?? cause));
					} finally {
						if (seq === seqRef.current) setBusy(false);
					}
				};
				const label = t("showToastsLabel");
				const checked = on === true;
				const hintText = on === null
					? (saveError !== "" ? "" : t("loading"))
					: (checked ? t("showToastsOn") : t("showToastsOff"));
				const control = OfficialSwitch !== null
					? React.createElement(OfficialSwitch, {
						checked,
						disabled: !supported || busy,
						onChange: toggle,
						label: label,
					})
					: React.createElement("input", {
						type: "checkbox",
						checked,
						disabled: !supported || busy,
						"aria-label": label,
						onChange: (event) => { void toggle(event.target.checked); },
					});
				return React.createElement("div", { className: "dshdr-set-row", "data-setting": "showToasts" },
					React.createElement("span", { className: "dshdr-set-text" },
						React.createElement("span", { className: "dshdr-set-label" }, label),
						hintText !== "" ? React.createElement("span", { className: "dshdr-set-hint", "aria-live": "polite" }, hintText) : null,
						saveError !== "" ? React.createElement("span", { className: "dshdr-set-hint", "data-tone": "error", role: "alert" }, saveError) : null),
					React.createElement("span", { className: "dshdr-set-actions" }, control));
			}

