		// ── §7 宿主路由访问模块（HostApi：fetch / status / restart / prefs / ack） ──
		const HostApi = (() => {
		/** Bound both transport and JSON-body reading; a timeout is not proof of rejection. */
		let statusEpoch = 0;
		let inFlightStatus = null;
		let inFlightStatusEpoch = -1;
		function invalidateStatusCache() {
			statusEpoch += 1;
			inFlightStatus = null;
		}
		async function fetchJSON(url, options) {
			const shouldInvalidate = String(options?.method ?? "GET").toUpperCase() !== "GET"
				&& options?.skipStatusInvalidation !== true;
			if (shouldInvalidate) invalidateStatusCache();
			const fetchOptions = options ? Object.assign({}, options) : undefined;
			if (fetchOptions) delete fetchOptions.skipStatusInvalidation;
			const controller = typeof AbortController === "function" ? new AbortController() : null;
			let timeout;
			try {
				return await Promise.race([
					(async () => {
						const response = await fetch(url, Object.assign({}, fetchOptions, controller ? {signal:controller.signal} : {}));
						const body = await response.json();
						return {response, body};
					})(),
					new Promise((_, reject) => { timeout = window.setTimeout(() => {
						controller?.abort();
						reject(new Error(t("requestTimedOut")));
					}, REQUEST_TIMEOUT_MS); }),
				]);
			} finally {
				window.clearTimeout(timeout);
				if (shouldInvalidate) invalidateStatusCache();
			}
		}

		async function savePreference(query) {
			try {
				const {response, body} = await fetchJSON(PREFS_ROUTE + "?" + query, {method:"POST",credentials:"same-origin"});
				// 明确拒绝（HTTP 非 2xx 或 ok:false）不是「响应丢失」：不能把读回旧值包装成成功。
				if (!response.ok || !body?.ok) return { ok: false, error: body?.error || t("statusUnavailable") };
				// 2026-12-02：任何设置写入成功后都刷新共享状态 —— 入口角标、标题栏染色、
				// 下次定时、临期提醒全读这份状态。放在这里而不是逐个调用点补 if：
				// 此前漏了「入口标记」，小圆点要等 15 秒才消失；以后新增设置项自动生效。
				try { restartStore.getSnapshot(null).refresh(); } catch { /* 状态服务未就绪时忽略 */ }
				return body;
			} catch (cause) {
				// A lost response cannot prove the write failed. Read back before showing a value.
				const status = await fetchStatus();
				return {reconciled:true,status,error:t("settingSaveUncertain") + String(cause?.message ?? cause)};
			}
		}

		const recoveryAcks = new Set();
		let recoveryAckError = "";
		// DR-RESTART-PERF-20261122：启动时先问一次「本次 recoveryId」，别等全量 /status。
		// 全量那一路在 pending 时会同步跑 CIM（guard + restartState + 诊断），
		// 回执却要等它完事才能发出。这里并行一个轻量查询，全量照常进行，互不阻塞。
		// 非重启启动：查询很快返回 null，不新增固定等待，也不改变原有加载顺序。
		(async () => {
			const started = Date.now();
			try {
				const {response, body} = await fetchJSON(STATUS_ROUTE + "?recoveryOnly=1", { method: "GET" });
				if (response.ok && body?.ok === true && typeof body.recoveryId === "string") {
					acknowledgeRecovery(body.recoveryId, Date.now() - started);
				}
			} catch { /* 轻量通道不可用：全量 /status 里的 acknowledgeRecovery 仍会兜底 */ }
		})();
		function acknowledgeRecovery(id, elapsedMs) {
			if (typeof id !== "string") { recoveryAckError = ""; return; }
			if (recoveryAcks.has(id)) return;
			recoveryAcks.add(id);
			// Acknowledge only after a renderer frame, not merely after finding a socket.
			window.requestAnimationFrame(() => {
				const queryMs = typeof elapsedMs === "number" && Number.isFinite(elapsedMs) ? Math.max(0, Math.round(elapsedMs)) : null;
				const suffix = queryMs !== null ? "&queryMs=" + String(queryMs) : "";
				fetchJSON(PREFS_ROUTE + "?clientReady=" + encodeURIComponent(id) + suffix, {method:"POST"})
					.then(({response,body}) => {
						if (!response.ok || body?.ok !== true) throw new Error("client-recovery-not-saved");
						recoveryAckError = "";
						reportClientTiming(id);
						try { restartStore.getSnapshot(null).refresh(); } catch { /* 尚未初始化 */ }
						// 2026-12-18：回执成功 → 弹一次「重启完成」轻提示（等状态带回耗时）。
						try { restartStore.noteRecovery(id); } catch { /* 提示失败不影响回执 */ }
					}).catch(() => {
						recoveryAcks.delete(id);
						recoveryAckError = t("recoveryAckFailed");
					});
			});
		}
		/**
		 * 复制文本到剪贴板（2026-12-11）。
		 *
		 * 拿不到 clipboard API 时返回 false，由调用方降级成「显示文本让用户手动复制」——
		 * 不能因为复制失败就把诊断内容吞掉。
		 * @param {string} text - 要复制的文本。
		 * @returns {Promise<boolean>} 是否复制成功。
		 */
		async function copyText(text) {
			try {
				const clip = typeof navigator === "object" && navigator !== null ? navigator.clipboard : undefined;
				if (clip !== undefined && clip !== null && typeof clip.writeText === "function") {
					await clip.writeText(text);
					return true;
				}
			} catch { /* 落到手动复制 */ }
			return false;
		}

		/**
		 * 把界面这边的耗时节点报给宿主（2026-12-11）。
		 *
		 * 回执偶尔拖到 50 秒以上，光看 hostReadyAt→clientReadyAt 分不清是「页面加载慢」
		 * 还是「插件挂载慢」。这里只报 performance 的几个节点，宿主写一行日志，不参与判定。
		 * @param {string} id - 本次重启的 nonce。
		 */
		function reportClientTiming(id) {
			try {
				const perf = typeof window === "object" && window !== null && typeof window.performance === "object" && window.performance !== null ? window.performance : null;
				const nav = perf !== null && typeof perf.getEntriesByType === "function" ? perf.getEntriesByType("navigation")[0] : null;
				const pageMs = perf !== null && typeof perf.now === "function" ? Math.round(perf.now()) : null;
				const domMs = nav !== null && Number.isFinite(nav.domContentLoadedEventEnd) ? Math.round(nav.domContentLoadedEventEnd) : null;
				const loadMs = nav !== null && Number.isFinite(nav.loadEventEnd) && nav.loadEventEnd > 0 ? Math.round(nav.loadEventEnd) : null;
				const ackMs = Math.round(Date.now() - CLIENT_MOUNT_AT);
				const ready = typeof document === "object" && document !== null ? String(document.readyState ?? "") : "";
				const parts = ["?clientTiming=" + encodeURIComponent(id), "ackMs=" + String(ackMs), "ready=" + encodeURIComponent(ready)];
				if (pageMs !== null) parts.push("pageMs=" + String(pageMs));
				if (domMs !== null) parts.push("domMs=" + String(domMs));
				if (loadMs !== null) parts.push("loadMs=" + String(loadMs));
				void fetchJSON(PREFS_ROUTE + parts.join("&"), { method: "POST", skipStatusInvalidation: true }).catch(() => {});
			} catch { /* 诊断失败不影响回执 */ }
		}

		/**
		 * 问一次宿主：这是不是 Electron 桌面版、现在有多少活在跑、有没有挂起的等待。
		 *
		 * `blocked` 表示宿主的**硬拦**已经生效（插件正在安装/更新，且记录里的
		 * 进程还活着）—— 那种情况下不能再说「仍可重启」。`waiting` 表示宿主
		 * 已挂起「等空闲再重启」，界面据此把等待按钮变成「取消等待」。
		 * @returns {Promise<{ statusAvailable: boolean, statusError: string, desktop: boolean | null, guardHint: string, blocked: boolean, waiting: boolean }>} 状态。
		 */
		// 返回浅拷贝快照，嵌套字段（restartOp/schedule/historyStats 等）在各组件间共享，调用方必须只读。
		async function fetchStatus(fresh = false) {
			if (!fresh && inFlightStatus !== null && inFlightStatusEpoch === statusEpoch) {
				const sharedEpoch = inFlightStatusEpoch;
				const shared = await inFlightStatus;
				if (statusEpoch === sharedEpoch) return { ...shared };
				return fetchStatus(true);
			}
			const requestEpoch = statusEpoch;
			const pending = fetchStatusUncached();
			if (!fresh) {
				inFlightStatus = pending;
				inFlightStatusEpoch = requestEpoch;
			}
			try {
				const snapshot = await pending;
				if (!fresh && statusEpoch !== requestEpoch) return fetchStatus(true);
				return { ...snapshot };
			} finally {
				if (inFlightStatus === pending) inFlightStatus = null;
			}
		}
		async function fetchStatusUncached() {
			try {
				const {response, body} = await fetchJSON(STATUS_ROUTE, { method: "GET" });
				if (response.ok && body !== null && typeof body === "object" && typeof body.desktop === "boolean") {
					acknowledgeRecovery(body.recoveryId);
					return {
						serverNow: body.serverNow,
						menuTraceEnabled: body.menuTraceEnabled === true,
						requestExpiry: body.requestExpiry === true,
						countdownSeconds: body.countdownSeconds,
							// 2026-11-27：宿主侧算好的历史摘要 + 明细（带缓存）。
						// 明细也走这里：面板只允许一条 5 秒轮询，不能再单发 /api/history。
						historyCount: typeof body.historyCount === "number"
							? body.historyCount
							: (Array.isArray(body.historyItems) ? body.historyItems.length : 0),
						historyStats: body.historyStats ?? null,
						historyItems: Array.isArray(body.historyItems) ? body.historyItems : [],
						schedule: body.schedule ?? null,
						// 2026-12-01：下一次定时（逐项 + 最早一条），界面据此常显与临期提醒。
						scheduleNext: body.scheduleNext ?? null,
						scheduleNextAll: Array.isArray(body.scheduleNextAll) ? body.scheduleNextAll : [],
						// 2026-12-28：间隔重启被「取消本次」顺延后的时刻（ISO），界面据此显示「恢复原计划」。
						scheduleIntervalDeferred: typeof body.scheduleIntervalDeferred === "string" ? body.scheduleIntervalDeferred : null,
						// 2026-12-03 自查：这里把 /status 的字段逐个挑出来重建，
						// 新加的字段不写进来就会被静默丢掉 —— 「已推迟到 …」因此不显示。
						schedulePostponed: body.schedulePostponed ?? null,
						// 2026-12-11：最近一次错过的定时（到点时应用没开 / 窗口过了）。
						scheduleMissed: body.scheduleMissed ?? null,
						scheduleUnavailable: body.scheduleUnavailable === true,
						scheduleRollbackFailed: body.scheduleRollbackFailed === true,
						// 2026-12-11：最近一次定时执行的计划/实际时刻（偏差）。
						scheduleLastFire: body.scheduleLastFire ?? null,
						// 2026-12-11：版本号与宿主可用性（此前宿主发了、界面没显示）。
						// 注意：这里逐字段重建，enabled / platformAuth 不写进来就永远是 undefined。
						enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
						platformAuth: body.platformAuth !== null && typeof body.platformAuth === "object" ? body.platformAuth : null,
						version: typeof body.version === "string" ? body.version : null,
						hostEnabled: hostStateOf(body).enabled,
						hostDisabledReason: hostStateOf(body).reason,
						statusAvailable: true,
						statusError: recoveryAckError,
						desktop: body.desktop === true,
						guardHint: guardHintOf(body),
						tasksKnown: typeof body.guard?.tasks?.known === "boolean" ? body.guard.tasks.known : null,
						// 2026-11-27 真机反馈：面板一边写「无任务在跑」，一边又警告「有任务在跑」。
						// known 只表示「核得出来」，active 才是「真的有任务」——两个都带出去。
						tasksActive: typeof body.guard?.tasks?.active === "boolean" ? body.guard.tasks.active : null,
						tasksTurns: Number.isFinite(body.guard?.tasks?.turns) ? Number(body.guard.tasks.turns) : null,
						tasksQueued: Number.isFinite(body.guard?.tasks?.queued) ? Number(body.guard.tasks.queued) : null,
						tasksJobs: Number.isFinite(body.guard?.tasks?.jobs) ? Number(body.guard.tasks.jobs) : null,
						// 2026-12-18 晚：正在跑的会话（带 id，可点击跳转）与后台任务名；等待时显示「在等谁」也用它。
						guardSessions: guardSessionsOf(body),
						guardJobs: guardJobsOf(body),
						blocked: body.guard !== null && typeof body.guard === "object" && body.guard.blocked === true,
						waiting: body.waiting !== null && typeof body.waiting === "object",
				// 批 2：等待时长要能显示，所以保留 since / maxMs（之前只压成布尔，时间信息丢了）
				waitingSince: body.waiting !== null && typeof body.waiting === "object" && typeof body.waiting.since === "string" ? body.waiting.since : null,
				waitingMaxMs: body.waiting !== null && typeof body.waiting === "object" && typeof body.waiting.maxMs === "number" ? body.waiting.maxMs : null,
						// 本次启动是不是由一次重启而来（有就给回执，界面显示一句「已于…重启」）
						lastRestart: body.lastRestart !== null && typeof body.lastRestart === "object"
							? {
								at: String(body.lastRestart.at ?? ""),
								hostReadyAt: String(body.lastRestart.hostReadyAt ?? body.lastRestart.at ?? ""),
								downtimeMs: Number(body.lastRestart.downtimeMs) || 0,
							}
							: null,
						// 重启操作阶段（宿主 restartState()；busy=正在执行）；续跑模式已整体移除
						// F1 返修：之前这里漏了 restartOp，导致界面永远看不到排程后的进展。
						restartOp: body.restartOp !== null && typeof body.restartOp === "object" ? body.restartOp : null,
						restartBusy: typeof body.restartBusy === "boolean"
							? body.restartBusy
							: (body.restartOp !== null && typeof body.restartOp === "object" && typeof body.restartOp.busy === "boolean"
								? body.restartOp.busy
								: undefined),
						notifications: body.notifications ?? { items: [], error: null },
						restartRequest: body.restartRequest ?? null,
						// 2026-10-29：警告态有效秒数（老宿主无此字段 → undefined，
						// 客户端退默认 15 并禁用保存）。
						warnExpireSeconds: body.warnExpireSeconds,
						authCookie: body.authCookie,
						// 每个入口的默认开关（config 里配的）
						entries: body.entries !== null && typeof body.entries === "object" ? body.entries : undefined,
						// 2026-11-14 迁移缺口 + 隐藏反馈迁移：这两个宿主字段必须透传，否则客户端永远看不到。
						// 三态透传：缺失 ≠ false —— 强转成布尔会把「宿主没发」误判成「宿主确认没有」，
						// 触发不该发生的自迁移（R07 同一类教训）。
						entriesStored: typeof body.entriesStored === "boolean" ? body.entriesStored : undefined,
						entriesSavedKeys: Array.isArray(body.entriesSavedKeys) ? body.entriesSavedKeys : undefined,
						hideContact: typeof body.hideContact === "boolean" ? body.hideContact : undefined,
						hideContactStored: typeof body.hideContactStored === "boolean" ? body.hideContactStored : undefined,
						// 2026-12-19：隐藏右下角 NodeJS 诊断悬浮按钮的开关与「宿主是否已存」。
						hideNodeInspector: typeof body.hideNodeInspector === "boolean" ? body.hideNodeInspector : undefined,
						hideNodeInspectorStored: typeof body.hideNodeInspectorStored === "boolean" ? body.hideNodeInspectorStored : undefined,
						// 2026-12-25：是否忽略 origin === "subagent" 的后台隐藏子代理（默认开，存宿主设置文件）。
						ignoreSubagents: typeof body.ignoreSubagents === "boolean" ? body.ignoreSubagents : undefined,
						ignoreSubagentsStored: typeof body.ignoreSubagentsStored === "boolean" ? body.ignoreSubagentsStored : undefined,
						// 2026-12-28：是否弹出重启状态与完成轻提示（默认开，存宿主设置文件）。
						showToasts: typeof body.showToasts === "boolean" ? body.showToasts : undefined,
						showToastsStored: typeof body.showToastsStored === "boolean" ? body.showToastsStored : undefined,
						platform: typeof body.platform === "string" ? body.platform : undefined,
						// 孤儿快照清理的开关与上次结果（宿主半给的）
						sweep: body.sweep !== null && typeof body.sweep === "object" ? body.sweep : undefined,
						// 2026-11-13：删除候选项是独立开关（默认关闭），必须带出来，否则界面永远看不到按钮。
						sweepDelete: typeof body.sweepDelete === "boolean" ? body.sweepDelete : undefined,
					};
				}
				const detail = body !== null && typeof body === "object" && typeof body.error === "string"
					? body.error
					: "HTTP " + String(response.status);
				return {
					statusAvailable: false,
					statusError: t("statusUnavailable") + " " + detail,
					desktop: null,
					guardHint: "",
					guardSessions: [],
					guardJobs: [],
					blocked: false,
					waiting: false,
				waitingSince: null,
				waitingMaxMs: null,
					lastRestart: null,
					restartOp: undefined,
					restartBusy: true,
					entries: undefined,
					sweep: undefined,
				};
			} catch (error) {
				return {
					statusAvailable: false,
					statusError: t("statusUnavailable") + " " + String((error && error.message) || error),
					desktop: null,
					guardHint: "",
					guardSessions: [],
					guardJobs: [],
					blocked: false,
					waiting: false,
					lastRestart: null,
					restartOp: undefined,
					restartBusy: true,
					entries: undefined,
					sweep: undefined,
				};
			}
		}

		/**
		 * 请宿主排程一次重启。
		 *
		 * `force` / `wait` / `cancelWait` 都走查询参数而不是请求体：桌面壳转发
		 * 页面 fetch 时只保证 URL 与头部到达，少一种失败形态就少一类「点了没反应」。
		 * @param {{ force?: boolean, wait?: boolean, cancelWait?: boolean }} options - 动作。
		 * @returns {Promise<{ ok: boolean, text: string, guard?: boolean, blocked?: boolean, waiting?: boolean, cancelled?: boolean }>} 要显示的结果。
		 */
		async function requestRestart(options = {}) {
			const params = [];
			if (options.choice) params.push("choice=" + encodeURIComponent(options.choice));
			if (options.ask) params.push("ask=" + encodeURIComponent(options.ask));
			// 默认等空闲（服务端默认）；只有用户在风险确认里选择「仍要立即重启」
			// 时才显式带 now=1 跳过等待。2026-10-26 缺陷 1 修复：force 与 now
			// 是两个独立标志 —— 立即执行要求两者同时出现；只带 force 的请求
			// （warn 态二击）在宿主侧被当作普通等待请求处理。
			if (options.force === true) params.push("force=1");
if (typeof options.request === "string" && options.request !== "") params.push("request=" + encodeURIComponent(options.request));
			if (options.now === true) params.push("now=1");
			if (options.wait === true) params.push("wait=1");
			if (options.turnOnly === true) params.push("waitTurn=1");
			if (options.cancelWait === true) params.push("cancelWait=1");
			const expiresAt = nowMs() + REQUEST_TIMEOUT_MS;
			params.push("expiresAt=" + String(expiresAt));
			const query = params.length > 0 ? "?" + params.join("&") : "";
			let response;
			let body;
			try {
				({response, body} = await fetchJSON(RESTART_ROUTE + query, { method: "POST" }));
			} catch (error) {
				return { ok: false, uncertain: true, expiresAt, text: t("submissionUnknown") };
			}
			if (response.ok && (!body || typeof body.ok !== "boolean")) return {ok:false,uncertain:true,expiresAt,text:t("submissionUnknown")};
			if (response.ok && body && body.ok === true) {
				if (body.waiting === true) return { ok: true, waiting: true, since: body.since, request: body.restartRequest, text: t(options.turnOnly === true ? "waitingTurnScheduled" : "waitingScheduled") };
				if (body.cancelled !== undefined) {
					// F2：宿主如实返回 cancelled:false 时不能显示“已取消”
					const really = body.cancelled === true;
					return { ok: true, cancelled: really, request: body.restartRequest, text: really ? t("waitingCancelled") : t("nothingToCancel") };
				}
				return {
					ok: true,
					text: t("scheduledRestart"),
				};
			}
			if (body && body.blocked === true) {
				// 插件正在安装/更新：宿主半**硬拦**，带 force 也过不去。所以这里
				// 绝不能弹「确认继续」—— 那只会让人勾一遍再撞一次墙，直接说清楚。
				const structured = guardHintOf(body);
				return {
					ok: false,
					blocked: true,
					text: structured !== "" ? structured + t("blockedSuffix") : hostMessage(body.error, "blockedFallback"),
				};
			}
			if (body && body.guard && body.guard.active === true) {
				const structured = guardHintOf(body);
				return {
					ok: false,
					guard: true,
					text: structured !== "" ? structured + t("guardAsk") : hostMessage(body.error, "guardFallback"),
				};
			}
			return { ok: false, text: String((body && body.error) || ("HTTP " + response.status)) };
		}
		return {
			invalidateStatusCache,
			fetchJSON,
			savePreference,
			copyText,
			fetchStatus,
			requestRestart,
		};
		})();
		const { invalidateStatusCache, fetchJSON, savePreference, copyText, fetchStatus, requestRestart } = HostApi;
