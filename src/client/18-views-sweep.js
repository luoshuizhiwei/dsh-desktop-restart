			/**
			 * 「清理遗留的改动快照」那一行。
			 *
			 * 这一项与上面四个不同：它必须在客户端连上来之前就生效，所以开关存在**宿主**
			 * 那一侧（`~/.dsh/desktop-restart/settings.json`），这里只是读写它。
			 * 关掉之后宿主一个字节都不动；打开时会顺手立刻清一次，好让人当场看见结果。
			 * @returns {object} React 元素。
			 */
			const SweepCore = (() => {
				const CONFIRM_WINDOW_MS = 6000;

				function remainingCandidateStatsOf(item) {
					if (item === null || typeof item !== "object") return { list: [], count: 0, bytes: 0 };
					const rawList = Array.isArray(item.candidates) ? item.candidates : [];
					const removedN = Math.max(0, Number(item.removed || 0));
					const hasTotal = item.candidateCount !== undefined && item.candidateCount !== null && Number.isFinite(Number(item.candidateCount));
					const totalCandidates = hasTotal ? Math.max(0, Number(item.candidateCount)) : rawList.length;
					const count = Math.max(0, totalCandidates - removedN);
					const hasTotalBytes = item.candidateBytes !== undefined && item.candidateBytes !== null && Number.isFinite(Number(item.candidateBytes));
					const totalBytes = hasTotalBytes ? Math.max(0, Number(item.candidateBytes))
						: rawList.reduce((sum, entry) => sum + Math.max(0, Number(entry?.bytes || 0)), 0);
					const freedBytes = Math.max(0, Number(item.freedBytes ?? item.bytes ?? 0));
					const bytes = count === 0 ? 0 : (removedN > 0 ? Math.max(0, totalBytes - freedBytes) : totalBytes);
					if (count === 0 || (removedN > 0 && !item.removedNames?.length)) return { list: [], count, bytes };
					const removed = new Set(item.removedNames ?? []);
					return { list: rawList.filter((entry) => !removed.has(entry.name)), count, bytes };
				}

				function candidateSignatureOf(summary) {
					const list = Array.isArray(summary?.candidates) ? summary.candidates : [];
					return list.map((c) => `${String(c?.name ?? "")}:${Number(c?.bytes || 0)}:${Number(c?.files || 0)}`).join("|");
				}

				function isArmedBatchFresh(batch, candidateSig, { allowDelete, now, monoNow }) {
					if (batch === null || allowDelete !== true) return false;
					if (batch.candidateKey !== candidateSig) return false;
					const wallElapsed = now - batch.at;
					if (!Number.isFinite(wallElapsed) || wallElapsed < 0 || wallElapsed > CONFIRM_WINDOW_MS) return false;
					if (Number.isFinite(batch.monoAt) && Number.isFinite(monoNow)) {
						const monoElapsed = monoNow - batch.monoAt;
						if (!Number.isFinite(monoElapsed) || monoElapsed < 0 || monoElapsed > CONFIRM_WINDOW_MS) return false;
					}
					return true;
				}

				const clockOf = (iso) => {
					const time = localDateTimeOf(iso, false);
					return time ? " " + time : "";
				};

				function formatSize(bytes) {
					const n = Number(bytes || 0);
					if (n >= 1048576) return (n / 1048576).toFixed(1) + " MB";
					if (n >= 1024) return Math.round(n / 1024) + " KB";
					return n + " B";
				}

				const toneOf = (result) => {
					if (result.error) return "error";
					if (result.partial === true || Number(result.failed || 0) > 0
						|| ["not-previewed", "preview-expired", "cancelled", "changed-since-preview"].includes(result.skipReason)) return "warn";
					return "ok";
				};

				function skipTextOf(skipReason) {
					if (skipReason === "not-previewed") return t("sweepSkippedNotPreviewed");
					if (skipReason === "preview-expired") return t("sweepSkippedExpired");
					if (skipReason === "changed-since-preview") return t("sweepSkippedChanged");
					if (skipReason === "cancelled") return t("sweepSkippedCancelled");
					if (skipReason === "owner-unknown") return t("sweepSkippedOwner");
					if (skipReason === "active-hosts") return t("sweepSkippedActive");
					return null;
				}

				function describe(result, prefixKey, { allowDelete, deleteUnconfirmed }) {
					const head = t(prefixKey ?? "sweepLastPrefix") + clockOf(result.at);
					const errorCode = typeof result.error === "string" ? result.error
						: (typeof result.error?.code === "string" ? result.error.code : "scan-failed");
					const prefiltered = Number(result.prefiltered || 0);
					const prefilteredRaw = prefiltered > 0 ? t("sweepPrefiltered", { n: prefiltered }) : "";
					const prefilteredText = prefiltered === 1 ? prefilteredRaw.replace(/\bitems were\b/u, "item was") : prefilteredRaw;
					const candCount = Number(result.candidateCount || 0);
					const partialRaw = t("sweepPartialSummary", {
						scanned: Number(result.scanned || 0),
						count: candCount,
						mb: (Number(result.candidateBytes || 0) / 1048576).toFixed(1),
					});
					const partialSummary = candCount === 1 ? partialRaw.replace(/\bcandidates\b/u, "candidate") : partialRaw;
					if (result.error) return head + t("sweepErrorShort", { code: errorCode })
						+ (result.partial === true ? " " + t("sweepPartialShort") + " " + partialSummary : "")
						+ prefilteredText;
					const removedN = Number(result.removed || 0);
					const failedN = Number(result.failed || 0);
					if (removedN > 0) {
						const cleanHead = t(prefixKey ?? "sweepCleanLastPrefix") + clockOf(result.at);
						const sep = t("lineSep") === "；" ? "：" : ": ";
						const stats = remainingCandidateStatsOf(result);
						const keptN = Math.max(failedN, stats.count);
						const partialNote = (failedN > 0 || result.partial === true)
							? " " + (keptN > 0 ? t("sweepCleanPartialKept", { kept: String(keptN) }) : t("sweepSkippedCancelled"))
							: "";
						return cleanHead + sep + t("sweepCleanDone", { n: String(removedN), mb: (Number(result.freedBytes ?? result.bytes ?? 0) / 1048576).toFixed(1) }) + partialNote;
					}
					if (result.partial === true) return head + t("sweepPartialShort") + " " + partialSummary + prefilteredText;
					const reason = skipTextOf(result.skipReason);
					if (reason !== null) {
						const prevCount = Number(result.candidateCount || 0);
						const prevRaw = t("sweepPreview", {
							scanned: Number(result.scanned || 0),
							count: prevCount,
							mb: (Number(result.candidateBytes || 0) / 1048576).toFixed(1),
						});
						return head + (prevCount === 1 ? prevRaw.replace(/\bcandidates\b/u, "candidate") : prevRaw) + " " + reason;
					}
					const previewHead = t(prefixKey === "sweepJustNow" ? "sweepPreviewJustNow" : "sweepPreviewPrefix") + clockOf(result.at);
					if (Number(result.candidateCount || 0) > 0 || Number(result.skippedCount || 0) > 0) {
						return previewHead + t("sweepPreviewFound", {
							scanned: Number(result.scanned || 0),
							count: Number(result.candidateCount || 0),
							mb: (Number(result.candidateBytes || 0) / 1048576).toFixed(1),
						}) + " " + t(allowDelete && !deleteUnconfirmed ? "sweepPreviewArmedNote" : "sweepPreviewReadOnlyNote");
					}
					return previewHead + t("sweepPreviewFoundNone", { scanned: Number(result.scanned || 0) });
				}

				function summaryOf({ runningNow, sweep, readError, deleteUnconfirmed, last, cleanStats }) {
					const tone = readError !== "" ? "error" : (last?.error ? "warn" : undefined);
					const text = runningNow
						? t("sweepRunning")
						: readError !== ""
							? t(sweep === null ? "sweepReadErrorShort" : (deleteUnconfirmed ? "sweepUnconfirmedShort" : "sweepSaveErrorShort"))
							: last === null
								? t("sweepSummaryNone")
								: last.error ? t("sweepLastFailed")
									: (Number(last.removed || 0) > 0 && cleanStats.count === 0 && Number(last.failed || 0) === 0 && last.partial !== true
										? t("sweepSummaryCleaned", { n: String(Number(last.removed)) })
										: (() => {
											const raw = t("sweepSummary", { n: String(cleanStats.count), mb: (cleanStats.bytes / 1048576).toFixed(1) });
											return cleanStats.count === 1 ? raw.replace(/\bcandidates\b/u, "candidate") : raw;
										})());
					return { tone, text };
				}

				function formatDeleteOutcome(next) {
					const removedN = Number(next?.removed || 0);
					const failedN = Number(next?.failed || 0);
					if (next?.error) {
						return { tone: "error", text: t("sweepErrorShort", { code: String(next.error.code ?? next.error ?? "scan-failed") }) };
					}
					if (removedN === 0) {
						if (next?.partial === true && next?.skipReason !== "not-previewed" && next?.skipReason !== "preview-expired" && next?.skipReason !== "changed-since-preview") {
							return { tone: "warn", text: t("sweepSkippedCancelled") };
						}
						return { tone: "warn", text: skipTextOf(next?.skipReason) ?? t("sweepCleanZero") };
					}
					const nextStats = remainingCandidateStatsOf(next);
					const keptN = Math.max(failedN, nextStats.count);
					const partialClean = failedN > 0 || next?.partial === true;
					return {
						tone: partialClean ? "warn" : "ok",
						text: t("sweepCleanDone", { n: String(removedN), mb: (Number(next?.freedBytes ?? next?.bytes ?? 0) / 1048576).toFixed(1) })
							+ (partialClean ? " " + (keptN > 0 ? t("sweepCleanPartialKept", { kept: String(keptN) }) : t("sweepSkippedCancelled")) : ""),
					};
				}

				function renderRecoveryButton(label, handler, disabled = false) {
					return OfficialButton !== null
						? React.createElement(OfficialButton, { variant: "ghost", disabled, onClick: handler, "aria-label": label }, label)
						: React.createElement("button", { type: "button", className: "dshdr-btn", "data-variant": "ghost", disabled, onClick: handler, "aria-label": label }, label);
				}

				function renderCandidateList(last, cleanStats) {
					const shown = cleanStats.list.slice(0, 5);
					if (last === null || shown.length === 0) return null;
					const unlisted = Math.max(0, cleanStats.count - shown.length);
					return React.createElement("span", { className: "dshdr-sweep-list" },
						React.createElement("span", { className: "dshdr-set-hint" }, t("sweepCandidatesTitle")),
						...shown.map((entry) => React.createElement("span", { className: "dshdr-sweep-item", key: entry.name },
							React.createElement("span", { className: "dshdr-sweep-name", title: entry.name }, entry.name),
							React.createElement("span", { className: "dshdr-sweep-size" }, formatSize(entry.bytes)))),
						unlisted > 0 ? React.createElement("span", { className: "dshdr-set-hint" }, t("sweepCandidateMore", { n: String(unlisted) })) : null);
				}

				function renderDeleteRow({ allowDelete, busy, onToggle }) {
					return React.createElement("div", { className: "dshdr-set-row" },
						React.createElement("span", { className: "dshdr-set-text" },
							React.createElement("span", { className: "dshdr-set-label" }, t("sweepAllowDelete")),
							React.createElement("span", { className: "dshdr-set-hint" }, t("sweepAllowDeleteHint"))),
						React.createElement("span", { className: "dshdr-set-actions" },
							OfficialSwitch !== null
								? React.createElement(OfficialSwitch, { checked: allowDelete, disabled: busy, onChange: (next) => onToggle(typeof next === "boolean" ? next : !allowDelete), label: t("sweepAllowDelete") })
								: React.createElement("input", { type: "checkbox", checked: allowDelete, disabled: busy, "aria-label": t("sweepAllowDelete"), onChange: (event) => onToggle(event.target.checked) })));
				}

				function renderResultLine(shown, spinning) {
					if (shown === null) return null;
					return React.createElement("span", {
						className: "dshdr-set-result",
						"data-tone": shown.tone === "" ? undefined : shown.tone,
						"aria-live": "polite",
					}, React.createElement("span", { className: spinning ? "dshdr-spin" : undefined }, Glyph(16)),
						React.createElement("span", null, shown.text));
				}

				function renderCleanLine(clean) {
					if (clean === null) return null;
					return React.createElement("span", {
						className: "dshdr-set-result",
						"data-tone": clean.tone,
						"aria-live": "polite",
					}, React.createElement("span", null, clean.text));
				}

				return {
					CONFIRM_WINDOW_MS,
					remainingCandidateStatsOf,
					candidateSignatureOf,
					isArmedBatchFresh,
					toneOf,
					describe,
					summaryOf,
					formatDeleteOutcome,
					renderRecoveryButton,
					renderCandidateList,
					renderDeleteRow,
					renderResultLine,
					renderCleanLine,
				};
			})();

			function SweepRow() {
				const [sweep, setSweep] = React.useState(null);
				const [busy, setBusy] = React.useState(false);
				const [busyKind, setBusyKind] = React.useState(null);
				const [result, setResult] = React.useState(null);
				const [readError, setReadError] = React.useState("");
				const [retryQuery, setRetryQuery] = React.useState(null);
				const [allowDelete, setAllowDelete] = React.useState(false);
				const [deleteUnconfirmed, setDeleteUnconfirmed] = React.useState(false);
				const [arming, setArming] = React.useState(false);
				const [armedBatch, setArmedBatch] = React.useState(null);
				const armedBatchRef = React.useRef(null);
				const allowDeleteRef = React.useRef(allowDelete);
				const armingRef = React.useRef(arming);
				const busyRef = React.useRef(busy);
				const deleteToggleSeqRef = React.useRef(0);
				const sweepOpSeqRef = React.useRef(0);
				const activeArmingOpRef = React.useRef(0);
				const activeBusyOpRef = React.useRef(0);
				allowDeleteRef.current = allowDelete;
				armingRef.current = arming;
				busyRef.current = busy;
				const updateArmedBatch = (next) => {
					const resolved = typeof next === "function" ? next(armedBatchRef.current) : next;
					armedBatchRef.current = resolved;
					setArmedBatch(resolved);
				};
				const monotonicNow = () => (typeof window?.performance?.now === "function" ? window.performance.now() : null);
				const [clean, setClean] = React.useState(null);
				const [resultAt, setResultAt] = React.useState(null);
				const [foldOpen, setFoldOpen] = React.useState(() => {
					try { return window.localStorage.getItem(SWEEP_DETAIL_KEY) === "1"; } catch { return false; }
				});
				const setFold = (next) => {
					const value = next === true;
					setFoldOpen(value);
					try { window.localStorage.setItem(SWEEP_DETAIL_KEY, value ? "1" : "0"); } catch { /* 缓存不可写：下次默认折叠 */ }
				};

				React.useEffect(() => {
					let live = true;
					const mountSeq = sweepOpSeqRef.current;
					fetchStatus().then((status) => {
						if (!live || sweepOpSeqRef.current !== mountSeq) return;
						if (status.statusAvailable === true && status.sweep !== undefined) {
							setSweep(status.sweep);
							setReadError("");
							allowDeleteRef.current = status.sweepDelete === true;
							setAllowDelete(status.sweepDelete === true);
							setDeleteUnconfirmed(false);
						} else setReadError(status.statusError || t("sweepUnknown"));
					});
					return () => { live = false; };
				}, []);

				const beginBusyOp = (kind) => {
					const opSeq = ++sweepOpSeqRef.current;
					activeArmingOpRef.current = 0;
					armingRef.current = false;
					setArming(false);
					activeBusyOpRef.current = opSeq;
					busyRef.current = true;
					setBusy(true);
					setBusyKind(kind);
					return opSeq;
				};
				const endBusyOp = (opSeq) => {
					invalidateStatusCache();
					if (activeBusyOpRef.current === opSeq) {
						activeBusyOpRef.current = 0;
						busyRef.current = false;
						setBusy(false);
						setBusyKind(null);
					}
				};
				const applyAuthoritativeDelete = (enabledNext) => {
					const flag = enabledNext === true;
					allowDeleteRef.current = flag;
					setAllowDelete(flag);
					setDeleteUnconfirmed(false);
					if (!flag) {
						updateArmedBatch(null);
						setClean({ tone: "warn", text: t("sweepCleanDeleteDisabled") });
					} else {
						setClean(null);
					}
				};

				const describe = (item, prefixKey) => SweepCore.describe(item, prefixKey, { allowDelete: allowDeleteRef.current, deleteUnconfirmed });

				const call = (query, manual) => {
					const kind = query.includes("delete=1") ? "delete" : (query.includes("?run=1") || query.includes("?cancelSweep=1") ? "scan" : "save");
					const opSeq = beginBusyOp(kind);
					updateArmedBatch(null);
					setClean(null);
					invalidateStatusCache();
					if (manual === true) { setResult(null); setResultAt(null); }
					fetch((query === "?cancelSweep=1" ? PREFS_ROUTE : SWEEP_ROUTE) + query, { method: "POST" })
						.then(async (response) => ({ response, body: await response.json().catch(() => null) }))
						.then(({ response, body }) => {
							if (opSeq !== sweepOpSeqRef.current) return;
							if (response.ok && body && body.ok === true) {
								const next = body.last ?? null;
								currentLastRef.current = next;
								setSweep({ enabled: body.enabled === true, last: next });
								setRetryQuery(null);
								if (!deleteUnconfirmed) setReadError("");
								if (manual === true) {
									setResult(next === null
										? { tone: "ok", text: t("sweepJustNowDone") }
										: { tone: SweepCore.toneOf(next), text: SweepCore.describe(next, "sweepJustNow", { allowDelete: allowDeleteRef.current, deleteUnconfirmed }) });
									setResultAt(next?.at ?? null);
								}
							} else {
								const error = String((body && body.error) || ("HTTP " + response.status));
								setRetryQuery(query);
								if (manual === true) setResult({ tone: "error", text: t("sweepRecovery", { error }) });
								else setReadError(t("sweepRecovery", { error }));
							}
						}, (error) => {
							if (opSeq !== sweepOpSeqRef.current) return;
							setRetryQuery(query);
							const message = String((error && error.message) || error);
							if (manual === true) setResult({ tone: "error", text: t("sweepRecovery", { error: message }) });
							else setReadError(t("sweepRecovery", { error: message }));
						})
						.finally(() => { endBusyOp(opSeq); });
				};

				const saveAllowDelete = (next) => {
					const toggleSeq = ++deleteToggleSeqRef.current;
					const opSeq = beginBusyOp("save");
					updateArmedBatch(null);
					setResult(null);
					setResultAt(null);
					setClean(null);
					setRetryQuery(null);
					setReadError("");
					invalidateStatusCache();
					const reconcileFromStatus = async (errorText) => {
						const status = await fetchStatus(true);
						if (opSeq !== sweepOpSeqRef.current || toggleSeq !== deleteToggleSeqRef.current) return;
						if (status.statusAvailable && status.sweep && typeof status.sweepDelete === "boolean") {
							setSweep(status.sweep);
							applyAuthoritativeDelete(status.sweepDelete);
							setReadError(t("sweepSaveUncertainReconciled", { error: errorText }));
							return;
						}
						updateArmedBatch(null);
						setDeleteUnconfirmed(true);
						setClean(null);
						setReadError(t("sweepDeleteUnconfirmed", { error: errorText }));
					};
					fetch(PREFS_ROUTE + "?sweepDelete=" + (next ? "1" : "0"), { method: "POST" })
						.then(async (response) => ({ response, body: await response.json().catch(() => null) }))
						.then(async ({ response, body }) => {
							if (opSeq !== sweepOpSeqRef.current || toggleSeq !== deleteToggleSeqRef.current) return;
							if (response.ok && body && body.ok === true) {
								if (typeof body.sweepDelete !== "boolean") {
									await reconcileFromStatus(t("sweepBadResponse"));
									return;
								}
								const enabledNext = body.sweepDelete === true;
								applyAuthoritativeDelete(enabledNext);
								setReadError(next === false && enabledNext ? t("sweepRecovery", { error: t("sweepDeleteStillOn") }) : "");
								return;
							}
							const errMsg = String((body && body.error) || ("HTTP " + String(response.status)));
							updateArmedBatch(null);
							if (body && typeof body.sweepDelete === "boolean") applyAuthoritativeDelete(body.sweepDelete === true);
							else setClean(null);
							setReadError(t("sweepRecovery", { error: errMsg }));
						})
						.catch(async (error) => {
							if (opSeq !== sweepOpSeqRef.current || toggleSeq !== deleteToggleSeqRef.current) return;
							const errMsg = String((error && error.message) || error);
							updateArmedBatch(null);
							setClean(null);
							setDeleteUnconfirmed(true);
							await reconcileFromStatus(errMsg);
						})
						.finally(() => { endBusyOp(opSeq); });
				};

				const currentLast = sweep !== null && sweep.last ? sweep.last : null;
				const currentLastRef = React.useRef(null);
				currentLastRef.current = currentLast;
				const currentCandidateSig = SweepCore.candidateSignatureOf(currentLast);
				const cleanArmed = SweepCore.isArmedBatchFresh(armedBatch, currentCandidateSig, {
					allowDelete: allowDeleteRef.current,
					now: nowMs(),
					monoNow: monotonicNow(),
				}) && allowDelete === true && arming !== true && busy !== true;

				React.useEffect(() => {
					if (armedBatch !== null && (allowDelete !== true || armedBatch.candidateKey !== currentCandidateSig)) {
						updateArmedBatch(null);
						return undefined;
					}
					if (armedBatch === null || allowDelete !== true) return undefined;
					if (typeof window?.setTimeout !== "function") return undefined;
					const targetPreviewId = armedBatch.previewId;
					const timerId = window.setTimeout(() => {
						updateArmedBatch((prev) => (prev !== null && prev.previewId === targetPreviewId ? null : prev));
						setClean({ tone: "warn", text: t("sweepSkippedExpired") });
					}, SweepCore.CONFIRM_WINDOW_MS);
					return () => { window.clearTimeout?.(timerId); };
				}, [armedBatch, allowDelete, currentCandidateSig]);

				const armPreviewForDelete = () => {
					const startToggleSeq = deleteToggleSeqRef.current;
					const opSeq = ++sweepOpSeqRef.current;
					activeArmingOpRef.current = opSeq;
					armingRef.current = true;
					setArming(true);
					updateArmedBatch(null);
					setResult(null);
					setResultAt(null);
					setClean({ tone: "warn", text: t("sweepArming") });
					invalidateStatusCache();
					fetch(SWEEP_ROUTE + "?run=1", { method: "POST" })
						.then(async (response) => ({ response, body: await response.json().catch(() => null) }))
						.then(({ response, body }) => {
							if (opSeq !== sweepOpSeqRef.current || deleteToggleSeqRef.current !== startToggleSeq) return;
							if (!response.ok || !body || body.ok !== true || !body.last) {
								setClean({ tone: "error", text: t("sweepRecovery", { error: String(body?.error ?? ("HTTP " + String(response.status))) }) });
								return;
							}
							const next = body.last;
							currentLastRef.current = next;
							setSweep({ enabled: body.enabled === true, last: next });
							setReadError("");
							if (next.error) {
								setClean({ tone: "error", text: t("sweepErrorShort", { code: String(next.error.code ?? next.error ?? "scan-failed") }) });
								return;
							}
							if (next.partial === true) {
								setClean({ tone: "warn", text: t("sweepPartialShort") });
								return;
							}
							const token = typeof next.previewId === "string" && next.previewId !== "" ? next.previewId : null;
							if (token === null || Number(next.candidateCount || 0) <= 0 || allowDeleteRef.current !== true || deleteToggleSeqRef.current !== startToggleSeq) {
								setClean({
									tone: "warn",
									text: next.skipReason === "owner-unknown" ? t("sweepSkippedOwner")
										: (next.skipReason === "active-hosts" ? t("sweepSkippedActive") : t("sweepCleanZero")),
								});
								return;
							}
							updateArmedBatch({ previewId: token, at: nowMs(), monoAt: monotonicNow(), candidateKey: SweepCore.candidateSignatureOf(next) });
							setClean({
								tone: "warn",
								text: t("sweepCleanConfirm", {
									count: String(Number(next.candidateCount || 0)),
									mb: (Number(next.candidateBytes || 0) / 1048576).toFixed(1),
								}),
							});
						})
						.catch((error) => {
							if (opSeq !== sweepOpSeqRef.current || deleteToggleSeqRef.current !== startToggleSeq) return;
							updateArmedBatch(null);
							setClean({ tone: "error", text: t("sweepRecovery", { error: String(error?.message ?? error) }) });
						})
						.finally(() => {
							invalidateStatusCache();
							if (activeArmingOpRef.current === opSeq) {
								activeArmingOpRef.current = 0;
								armingRef.current = false;
								setArming(false);
							}
						});
				};

				const executeDeleteBatch = (batch) => {
					const opSeq = beginBusyOp("delete");
					updateArmedBatch(null);
					setClean(null);
					setResult(null);
					setResultAt(null);
					invalidateStatusCache();
					fetch(SWEEP_ROUTE + "?run=1&delete=1&previewId=" + encodeURIComponent(batch.previewId), { method: "POST" })
						.then(async (response) => ({ response, body: await response.json().catch(() => null) }))
						.then(({ response, body }) => {
							if (opSeq !== sweepOpSeqRef.current) return;
							if (response.ok && body && body.ok === true) {
								const next = body.last ?? null;
								currentLastRef.current = next;
								setSweep({ enabled: body.enabled === true, last: next });
								setResultAt(next?.at ?? null);
								setClean(SweepCore.formatDeleteOutcome(next));
							} else setClean({ tone: "error", text: t("sweepRecovery", { error: String(body?.error ?? ("HTTP " + String(response.status))) }) });
						})
						.catch((error) => { if (opSeq === sweepOpSeqRef.current) setClean({ tone: "error", text: t("sweepRecovery", { error: String(error?.message ?? error) }) }); })
						.finally(() => { endBusyOp(opSeq); });
				};

				const cleanNow = () => {
					if (allowDeleteRef.current !== true) { updateArmedBatch(null); setClean({ tone: "warn", text: t("sweepCleanRefused") }); return; }
					if (deleteUnconfirmed || armingRef.current || busyRef.current) return;
					const liveBatch = armedBatchRef.current;
					const liveCandidateSig = SweepCore.candidateSignatureOf(currentLastRef.current);
					if (liveBatch === null) { armPreviewForDelete(); return; }
					if (!SweepCore.isArmedBatchFresh(liveBatch, liveCandidateSig, { allowDelete: allowDeleteRef.current, now: nowMs(), monoNow: monotonicNow() })) {
						updateArmedBatch(null);
						setClean({ tone: "warn", text: t("sweepSkippedExpired") });
						return;
					}
					executeDeleteBatch(liveBatch);
				};

				const retryRead = () => {
					const toggleSeq = deleteToggleSeqRef.current;
					const opSeq = beginBusyOp("save");
					setReadError("");
					fetchStatus(true).then((status) => {
						if (opSeq !== sweepOpSeqRef.current || toggleSeq !== deleteToggleSeqRef.current) return;
						if (status.statusAvailable === true && status.sweep !== undefined) {
							setSweep(status.sweep);
							if (typeof status.sweepDelete === "boolean") {
								applyAuthoritativeDelete(status.sweepDelete);
							} else if (deleteUnconfirmed || allowDeleteRef.current) {
								setDeleteUnconfirmed(true);
								setReadError(t("sweepDeleteUnconfirmed", { error: t("sweepBadResponse") }));
								return;
							}
							setReadError("");
						} else setReadError(status.statusError || t("sweepUnknown"));
					}).catch((error) => {
						if (opSeq !== sweepOpSeqRef.current || toggleSeq !== deleteToggleSeqRef.current) return;
						setReadError(String((error && error.message) || error) || t("sweepUnknown"));
					}).finally(() => { endBusyOp(opSeq); });
				};

				const enabled = sweep !== null && sweep.enabled === true;
				const last = sweep !== null && sweep.last ? sweep.last : null;
				let hint;
				if (sweep === null) hint = t("sweepReading");
				else if (last !== null && !(resultAt !== null && last.at === resultAt)) hint = describe(last);
				else if (last !== null) hint = "";
				else if (enabled) hint = t("sweepOn");
				else hint = t("sweepOff");

				const recovery = retryQuery !== null
					? SweepCore.renderRecoveryButton(t("sweepRetryWrite"), () => call(retryQuery, retryQuery === "?run=1"), busy)
					: (readError !== "" ? SweepCore.renderRecoveryButton(t("sweepRetryRead"), retryRead, busy) : null);
				const toggle = (next) => { call((typeof next === "boolean" ? next : enabled !== true) ? "?enabled=1" : "?enabled=0", false); };
				const control = OfficialSwitch !== null
					? React.createElement(OfficialSwitch, { checked: enabled, disabled: sweep === null || busy, onChange: toggle, label: t("sweepAutoLabel") })
					: React.createElement("input", { type: "checkbox", checked: enabled, disabled: sweep === null || busy, "aria-label": t("sweepAutoLabel"), onChange: (event) => { toggle(event.target.checked); } });
				const scanning = busy && busyKind !== "save";
				const runLabel = scanning ? t("sweepRunning") : t("sweepRunLabel");
				const runNow = () => { call("?run=1", true); };
				const runIcon = scanning ? React.createElement("span", { className: "dshdr-spin" }, Glyph(16)) : null;
				const runButton = OfficialButton !== null
					? React.createElement(OfficialButton, { variant: "outline", disabled: busy, onClick: runNow, "aria-label": t("sweepAria") }, runIcon, runLabel)
					: React.createElement("button", { type: "button", className: "dshdr-btn", "data-variant": "outline", "data-busy": busy ? "1" : "0", disabled: busy, onClick: runNow, "aria-label": t("sweepAria") }, runIcon, runLabel);
				const shown = scanning ? { tone: "", text: t("sweepRunningLine") } : result;
				const cleanStats = SweepCore.remainingCandidateStatsOf(last);
				const cleanLabel = !cleanArmed ? t("sweepCleanLabel") : t("sweepCleanConfirmShort");
				const cleanVariant = !cleanArmed ? "outline" : "primary";
				const cleanDisabled = arming || busy || sweep?.running === true || deleteUnconfirmed;
				const cleanButton = allowDelete === true
					? (OfficialButton !== null
						? React.createElement(OfficialButton, { variant: cleanVariant, disabled: cleanDisabled, onClick: cleanNow, "aria-label": t("sweepCleanLabel") }, cleanLabel)
						: React.createElement("button", { type: "button", className: "dshdr-btn", "data-variant": cleanVariant, disabled: cleanDisabled, onClick: cleanNow, "aria-label": t("sweepCleanLabel") }, cleanLabel))
					: null;
				const canDeleteHint = allowDelete === true && !deleteUnconfirmed && last !== null && clean === null && result === null
					&& cleanStats.count > 0 && Number(last.removed || 0) === 0
					&& last.skipReason !== "not-previewed" && last.skipReason !== "changed-since-preview" && last.skipReason !== "preview-expired" && last.skipReason !== "cancelled"
					? t("sweepCanDeleteHint") : "";
				const summary = SweepCore.summaryOf({ runningNow: scanning || sweep?.running === true, sweep, readError, deleteUnconfirmed, last, cleanStats });
				return React.createElement("div", { className: "dshdr-health-fold" },
					React.createElement("button", {
						type: "button",
						className: "dshdr-health-head",
						"aria-expanded": foldOpen,
						"aria-controls": "dshdr-sweep-detail",
						"aria-label": t("sweepDetailToggle"),
						onClick: () => setFold(!foldOpen),
					},
						React.createElement("span", { className: "dshdr-health-meta" },
							React.createElement("span", { className: "dshdr-health-title-row" },
								React.createElement("span", { className: "dshdr-health-title" }, t("sweepLabel"))),
							React.createElement("span", { className: "dshdr-set-hint" }, t("sweepHint"))),
						React.createElement("span", { className: "dshdr-health-tail" },
							React.createElement("span", { className: "dshdr-health-summary", "data-tone": summary.tone }, summary.text),
							React.createElement("span", { className: "dshdr-health-chevron", "aria-hidden": "true" }, ChevronGlyph(foldOpen, 14)))),
					foldOpen ? React.createElement("div", { id: "dshdr-sweep-detail", className: "dshdr-sweep-body" },
						React.createElement("div", { className: "dshdr-set-row dshdr-sweep-row" },
							React.createElement("span", { className: "dshdr-set-text" },
								SweepCore.renderResultLine(shown, scanning),
								SweepCore.renderCleanLine(clean),
								readError !== "" && React.createElement("span", { className: "dshdr-set-hint", "data-tone": "error", "aria-live": "polite" }, readError),
								React.createElement("span", { className: "dshdr-set-hint" }, canDeleteHint !== "" ? canDeleteHint : hint),
								SweepCore.renderCandidateList(last, cleanStats),
								React.createElement("span", { className: "dshdr-set-hint" }, t("sweepDetailA") + t("sweepDetailB"))),
							React.createElement("span", { className: "dshdr-set-actions" }, runButton, cleanButton, (scanning || sweep?.running) ? SweepCore.renderRecoveryButton(t("sweepCancel"), () => call("?cancelSweep=1", true)) : null, recovery,
								React.createElement("span", { className: "dshdr-sweep-auto" }, React.createElement("span", { className: "dshdr-set-hint" }, t("sweepAutoShort")), control))),
						SweepCore.renderDeleteRow({ allowDelete, busy, onToggle: saveAllowDelete })) : null);
			}

