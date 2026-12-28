		// ── §4 纯文案 / 判定 helper（按域分组：4.1–4.5） ─────────────────────
		// ── §4.0 跨平台客户端识别与快捷键文案统一入口 ────────────────────────
		/** 识别当前操作端系统（键盘所在端），用于快捷键提示等本地 UI 差异。 */
		function clientPlatform() {
			const hint = typeof navigator !== "undefined" && navigator !== null
				? String(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || "")
				: "";
			if (/mac|darwin/i.test(hint)) return "darwin";
			if (/win/i.test(hint)) return "win32";
			return "other";
		}

		function isMacClient() {
			return clientPlatform() === "darwin";
		}

		function formatShortcut(macText, winText) {
			return isMacClient() ? macText : winText;
		}

		// ── §4.1 守卫解析与宿主消息 ─────────────────────────────────────────
		/**
		 * 把宿主给的中文错误消息换成当前语言的译文（有键可译时）。
		 * 宿主半没有 locale 服务，错误消息只写中文；英文界面下直接显示它
		 * 会很突兀。做法：错误响应里带 `code`（blocked / guard / …）时用
		 * 客户端字典重说一遍；纯文本（无 code）就原样显示 —— 宁可中文原文，
		 * 也不编一句宿主没说过的话。
		 * @param {string} hostText - 宿主返回的 message。
		 * @param {string} fallbackKey - 拿不到可译信息时用的字典键。
		 * @returns {string} 给界面显示的文本。
		 */
		function hostMessage(hostText, fallbackKey) {
			const text = String(hostText ?? "");
			if (text === "") return t(fallbackKey);
			return text;
		}

		/**
		 * 由结构化计数组一句守卫提示（2026-10-20 E 项）。
		 *
		 * 宿主的 `reasons` 是拼好的中文整句（斜杠命令直接用）；英文界面下原样
		 * 显示会夹一段中文。宿主同时给出 `guard.tasks` / `guard.installs` 的
		 * **计数** —— 有计数时按界面语言自己组句，没有时退回宿主原句（宁可
		 * 中文原文，也不编一句宿主没说过的话）。
		 * @param {object | null} body - 宿主的响应体。
		 * @returns {string} 一句话；没有守卫时为空串。
		 */
		function guardHintOf(body) {
			const guard = body !== null && typeof body === "object" && body.guard !== null && typeof body.guard === "object"
				? body.guard
				: {};
			const tasks = guard.tasks !== null && typeof guard.tasks === "object" ? guard.tasks : null;
			const installs = guard.installs !== null && typeof guard.installs === "object" ? guard.installs : null;
			const lines = [];
			if (tasks?.known === false) lines.push(t("guardUnknown"));
			if (tasks !== null && tasks.active === true) {
				const turns = Number(tasks.turns) > 0 ? Number(tasks.turns) : 0;
				const queued = Number(tasks.queued) > 0 ? Number(tasks.queued) : 0;
				const jobs = Number(tasks.jobs) > 0 ? Number(tasks.jobs) : 0;
				const runningParts = [];
				if (turns > 0) {
					const tText = t("guardTurns", { n: turns });
					runningParts.push(turns === 1 ? tText.replace(/\bagents\b/u, "agent") : tText);
				}
				if (jobs > 0) {
					const jText = t("guardJobs", { n: jobs });
					runningParts.push(jobs === 1 ? jText.replace(/\bjobs\b/u, "job") : jText);
				}
				// 2026-12-18：守卫明细 —— 在跑的是哪些会话 / 后台任务（宿主可选项，没有就不列）。
				// /status 里是 guard.details；/restart 的 409 里是 guard.tasks.runningNames / jobNames，两处都认。
				const detailSource = guard.details !== null && typeof guard.details === "object" ? guard.details : {};
				const detailTurns = Array.isArray(detailSource.turns) ? detailSource.turns : (Array.isArray(tasks.runningNames) ? tasks.runningNames : []);
				const detailJobs = Array.isArray(detailSource.jobs) ? detailSource.jobs : (Array.isArray(tasks.jobNames) ? tasks.jobNames : []);
				const detailNames = [];
				for (const name of detailTurns) {
					if (typeof name === "string" && name.trim() !== "") detailNames.push(t("guardSessionName", { name: shortGuardName(name) }));
				}
				for (const name of detailJobs) {
					if (typeof name === "string" && name.trim() !== "") detailNames.push(t("guardJobName", { name: shortGuardName(name) }));
				}
				const runningText = runningParts.join(t("listSep"))
					+ (detailNames.length > 0 ? t("guardNamesInline", { names: detailNames.join(t("listSep")) }) : "");
				if (runningParts.length > 0 && queued > 0) {
					const mText = t("guardMixedLine", { running: runningText, q: queued });
					lines.push(queued === 1 ? mText.replace(/session\(s\)/u, "session") : mText);
				} else if (runningParts.length > 0) {
					lines.push(t("guardTasksLine", { parts: runningText }));
				} else if (queued > 0) {
					const qText = t("guardQueuedOnlyLine", { q: queued });
					lines.push(queued === 1 ? qText.replace(/session\(s\)/u, "session") : qText);
				} else if (Array.isArray(guard.reasons) && guard.reasons.length > 0) {
					lines.push(guard.reasons.join("；"));
				} else {
					lines.push(t("taskBusy"));
				}
			}
			if (installs !== null && installs.running === true) lines.push(t("guardInstalling"));
			if (lines.length > 0) return lines.join(t("lineSep"));
			return Array.isArray(guard.reasons) ? guard.reasons.join("；") : "";
		}

		/**
		 * 会话名 / 任务名太长时只留前 20 个字，免得一条提示把面板撑成三行。
		 * @param {string} name - 原始名字。
		 * @returns {string} 收口后的名字。
		 */
		function shortGuardName(name) {
			const text = String(name).trim();
			return text.length > 20 ? text.slice(0, 20) + "…" : text;
		}

		/**
		 * 从 /status 的 guard.details 里取「正在跑的会话」（id + 标题），给点击跳转用（2026-12-18 晚）。
		 * 宿主不发、形状不对、标题为空都跳过；最多 5 个，与宿主的上限一致。
		 * @param {unknown} body - /status 响应体。
		 * @returns {{id: string, title: string}[]} 会话清单。
		 */
		function guardSessionsOf(body) {
			const raw = body?.guard?.details?.sessions;
			if (!Array.isArray(raw)) return [];
			const out = [];
			for (const item of raw) {
				if (out.length >= 5) break;
				if (item === null || typeof item !== "object" || typeof item.id !== "string" || item.id === "") continue;
				if (typeof item.title !== "string" || item.title.trim() === "") continue;
				out.push({ id: item.id, title: item.title.trim() });
			}
			return out;
		}

		/**
		 * 从 /status 的 guard.details 里取「正在跑的后台任务名」（只能显示，不能点击）。
		 * @param {unknown} body - /status 响应体。
		 * @returns {string[]} 任务名清单。
		 */
		function guardJobsOf(body) {
			const raw = body?.guard?.details?.jobs;
			if (!Array.isArray(raw)) return [];
			const out = [];
			for (const item of raw) {
				if (out.length >= 5) break;
				if (typeof item !== "string" || item.trim() === "") continue;
				out.push(item.trim());
			}
			return out;
		}

		function taskClassificationOf(action) {
			if (action === null || typeof action !== "object" || action.tasksKnown !== true) return "unknown";
			const hasCounts = action.tasksTurns !== null || action.tasksQueued !== null || action.tasksJobs !== null;
			const running = Number(action.tasksTurns) > 0 || Number(action.tasksJobs) > 0;
			const queued = Number(action.tasksQueued) > 0;
			if (action.tasksActive !== true && !running && !queued) return "idle";
			if (hasCounts && !running && queued) return "queued";
			return "running";
		}

		/**
		 * warn 态的确认行文案（2026-10-29）：「再点一次确认强制重启（N 秒内有效）」。
		 * N = ceil((warnAt + warnExpireMs - nowMs()) / 1000) —— nowMs 与测试假时钟
		 * （window.__dshdrNow）兼容，可快进；warnAt/warnExpireMs 由共享 store 的
		 * snapshot 暴露。渲染层每秒重算（显示时钟驱动），秒数随时间递减。
		 * @param {object} action - 动作状态。
		 * @returns {string} 文案；非 warn 态为空串。
		 */
		// ── §4.2 状态与交互文案 ─────────────────────────────────────────────
		function warnConfirmLineOf(action) {
			if (action.phase !== "warn" || !(action.warnAt > 0)) return "";
			const window_ = Number(action.warnExpireMs) > 0 ? Number(action.warnExpireMs) : 15000;
			const left = Math.ceil((action.warnAt + window_ - nowMs()) / 1000);
			// 守卫说明（armWarnState 存进 message 的那句）+ 确认行一起渲染：
			// warn 态下 guardWarn 段落已禁用（同一件事只出现一次），这里是
			// 守卫句的唯一出口 —— 直达 warn 时 message=guardHint+forceTwoClickSuffix，
			// 409 路径 message=宿主 result.text，两者都含守卫信息。
			const guard = action.message !== "" ? action.message + " " : "";
			return guard + t("warnConfirmLine", { sec: String(Math.max(0, left)) });
		}

		/**
		 * 倒计时剩余整秒（向上取整，至少 0）：与 {@link waitingLine} 同一取数规则 ——
		 * countdownUntil 优先，读不出再退 countdownRemainingMs。
		 * 2026-10-26 缺陷 2：入口的按钮文字 / aria-label 都用它拼「Ns」。
		 * @param {object} action - 动作状态。
		 * @returns {number} 剩余秒数；不在倒计时态时为 NaN。
		 */
		function requestCountdownSeconds(action) {
			if (action.request?.state !== "countdown") return Number.NaN;
			const until = Date.parse(action.request.countdownUntil);
			const remaining = Number.isFinite(until) ? until - nowMs() : Number(action.request.countdownRemainingMs);
			return Number.isFinite(remaining) ? Math.ceil(Math.max(0, remaining) / 1000) : Number.NaN;
		}

		/**
		 * 按钮上的字。
		 * 2026-10-26 缺陷 2：countdown / paused / waiting 三态必须出现在按钮
		 * 文字里 —— 标题栏与侧栏不渲染主面板的等待行，用户点击的那个入口
		 * 自己就得能看出「正在倒计时（还剩几秒）/ 已暂停 / 等待中」。
		 * @param {{ phase: string, armed: boolean, request?: object, waiting?: boolean }} action - 动作状态。
		 * @returns {string} 文案。
		 */
		/**
		 * 侧栏底部入口的文字：空闲态用完整名「重启应用」。
		 *
		 * 2026-12-02 用户反馈：这里只显示「重启」两个字，和侧栏其它入口不一致。
		 * 状态词仍交给 labelOf，避免把「等待中」「确认重启？」换成四字长词。
		 * @param {object} action - 动作状态。
		 * @returns {string} 按钮文字。
		 */
			/**
			 * 侧栏底部入口的文字。
			 *
			 * 2026-12-02 真机：这里会变成「确认重启？」「等待中」等状态词，看着像另一个入口。
			 * 侧栏底部是导航式入口，名字固定；状态用颜色（data-phase）与悬停提示表达。
			 *
			 * 2026-12-20 用户反馈：二次确认时只变颜色不够，看不出还要再点一下 ——
			 * 确认相关的瞬时态把文字也切过去（稍等… → 仍要重启？ / 确认重启？ / 重启中…）；
			 * 空闲、等待/倒计时/暂停与终态仍固定显示入口名「重启应用」。
			 *
			 * 2026-12-21 用户澄清：这个设计一开始就是要对默认主题生效的（不是主题特例），
			 * 所以这里**不判断主题**，默认主题与 Claude 主题同样切文字。
			 * @param {object} action - 动作状态。
			 * @returns {string} 按钮文字。
			 */
			/** 2026-12-22：当前是否处于可取消态（等待 / 倒计时 / 已暂停）。标题栏与侧栏底部入口共用。 */
			function isCancellable(action) {
				return action !== null && action !== undefined && action.request !== null && action.request !== undefined
					&& ["waiting", "countdown", "paused"].includes(action.request.state);
			}

			function footerLabelOf(action) {
				if (action !== undefined && action !== null) {
					if (action.phase === "warn") return action.armed ? t("stillRestart") : t("wait");
					if (action.phase === "confirm") return t("confirmRestart");
					if (action.phase === "restarting") return t("restarting");
				}
				return t("navLabel");
			}

		function labelOf(action) {
			// 2026-10-28 等待态主按钮锁定：主按钮文字必须是禁用语义（已锁定），
			// 不能再显示状态词 —— 「等待中」看起来像个可点的状态标签，用户点了
			// 却毫无反应（缺陷反馈原文）。状态词仍由 headerStateOf（标题栏可见
			// 状态文字）与 statusOf（面板右上角）承担，二者不受影响。
			if (action.request?.state === "countdown") return t("labelLocked");
			if (action.request?.state === "paused") return t("labelLocked");
			if (action.waiting === true) return t("labelLocked");
			if (action.request?.state === "executing") return t("restarting");
			// 2026-11-03 issue #6：**进行中的交互**优先于上一次的结论。
			//
			// 原顺序把 `op.result` 整体排在 phase 前面，于是上次成功留下的 ok 会
			// 短路后面所有相位：点击进入「确认重启？」/「仍要重启？」时文字仍显示
			// 「重启」，但颜色已变红 —— 真机表现就是「变红了但文字对不上」。
			//
			// 只让 transient 相位（warn/confirm/restarting/error）优先；`done` 这类
			// 相位保留在终态结论之后，否则「重启已排程」会盖掉真正的失败/未知结论
			//（旧用例 terminal UI must not retain a scheduled conclusion 守的就是这个）。
			if (action.phase === "warn") return action.armed ? t("stillRestart") : t("wait");
			if (action.phase === "confirm") return t("confirmRestart");
			if (action.phase === "restarting") return t("restarting");
			if (action.phase === "error") return t("retry");
			// 上一次操作的终态是权威结论。
			if (action.op?.result === "unknown") return t("ariaUnknown");
			if (action.op?.result === "failed") return t("retry");
			if (action.op?.result === "ok") return t("restart");
			if (action.phase === "done") return t("scheduled");
			return t("restart");
		}

		/**
		 * 标题栏的可见状态短词（2026-10-27 缺陷 1）。
		 *
		 * 与 {@link labelOf} 的分工：labelOf 喂按钮内部那个 .dshdr-label（在窄
		 * 容器下不可见、且 idle 时是「重启」这种常态词）；本函数喂**独立于容器
		 * 查询**的 .dshdr-header-state —— idle 一律 null（不渲染节点、不占
		 * 宽度），非 idle 给出肉眼可辨的短词：
		 *   confirm →「确认重启？」；countdown →「5s」；waiting →「等待中」；
		 *   paused →「已暂停」；executing →「重启中…」；warn/done/error →
		 *   复用既有按钮词（仍要可见）。倒计时秒数与 labelOf 同一取数规则。
		 * @param {object} action - 动作状态。
		 * @returns {string | null} 状态短词；idle 时为 null。
		 */
		function headerStateOf(action) {
			// A direct action result (including cancelled:false) is immediate feedback.
			// Warning messages contain long guard details, so their short action wins.
			if (action.message !== "" && action.phase !== "warn") return action.message;
			if (action.request?.state === "countdown") {
				const sec = requestCountdownSeconds(action);
				return Number.isFinite(sec) ? t("labelCountdown", {sec:String(sec)}) : t("labelWaiting");
			}
			if (action.request?.state === "paused") return t("labelPaused");
			if (action.request?.state === "executing") return t("restarting");
			if (action.waiting === true) return t("labelWaiting");
			if (action.phase === "warn") return action.armed ? t("stillRestart") : t("wait");
			// 刚发生的操作结果优先（如「当前没有等待中的请求」「已取消等待」）：
			// 这是用户在标题栏点完取消后唯一的即时反馈；超长由 CSS 的
			// max-width+ellipsis 收口，完整句子仍在主面板。等待/倒计时一旦由
			// 轮询确认（restartRequest 到位），applyStatus 会清掉 message，
			// 不会长期盖住「等待中 / 5s」这类常态词。
			if (action.phase === "confirm") return t("confirmRestart");
			if (action.phase === "done") return t("scheduled");
			if (action.phase === "restarting") return t("restarting");
			if (action.phase === "error") return t("retry");
			return null;
		}

		/**
		 * 给读屏软件的一句话：**只描述动作与状态，绝不放详细提示**。
		 *
		 * 2026-10-20（用户上报并实证）：第三方皮肤 dsh-claude-style 接管侧栏底部
		 * 时，把它读到的 `aria-label` 当**可见行标题**画出来 —— 源码是
		 * `B.getAttribute("aria-label") || (B.textContent||"").trim()`。我们曾把
		 * 「有任务在跑（2 项正在生成或运行工具）；点两次仍可重启」整句塞进
		 * aria-label（为了读屏把状态说全），于是那句话被画成了按钮文字。
		 *
		 * 现在：这里只有短状态词；详细提示交给 aria-describedby（见
		 * {@link ariaDescriptionOf}），读屏照样念得到，但不会变成可见文字。
		 * @param {{ phase: string, armed: boolean, desktop: boolean | null }} action - 动作状态。
		 * @returns {string} 无障碍标签（短）。
		 */
		// ── §4.3 无障碍与阶段播报 ───────────────────────────────────────────
		function ariaLabelOf(action) {
			if (action.desktop === false) return t("ariaIdle");
			// 2026-10-26 缺陷 2：倒计时的剩余秒数进 aria-label（短词「倒计时 5s」，
			// 与按钮文字同形）；动态详情仍走 aria-describedby。
			if (action.request?.state === "countdown") {
				const sec = requestCountdownSeconds(action);
				return Number.isFinite(sec)
					? t("ariaCountdown") + " " + t("labelCountdown", { sec: String(sec) })
					: t("ariaCountdown");
			}
			if (action.request?.state === "paused") return t("ariaPaused");
			if (action.waiting === true) return t("ariaWaiting");
			if (action.op?.result === "unknown") return t("ariaUnknown");
			if (action.op?.result === "failed") return t("ariaError");
			if (action.op?.result === "ok") return t("ariaIdle");
			if (action.phase === "restarting") return t("ariaRestarting");
			if (action.phase === "done") return t("ariaScheduled");
			if (action.phase === "warn") return action.armed ? t("ariaWarnArmed") : t("ariaWarnWait");
			if (action.phase === "confirm") return t("ariaConfirm");
			if (action.phase === "error") return t("ariaError");
			return t("ariaIdle");
		}

		/**
		 * 详细状态提示：**只给 aria-describedby 用**（读屏在标签后补念），
		 * 不进 aria-label —— 理由见 {@link ariaLabelOf}。
		 * @param {object} action - 动作状态。
		 * @returns {string} 详细提示；没有守卫时为空串。
		 */
		function ariaDescriptionOf(action) {
			if (action.statusError !== "") return action.statusError;
			// 2026-10-26 缺陷 2：countdown / paused 时守卫多半安静（guardHint 为空），
			// 此前直接返回空串 —— 读屏在倒计时期间没有任何提示。现在复用
			// waitingLine(action)：它自带倒计时秒数、最晚取消时刻与暂停说明。
			if (action.request?.state === "countdown" || action.request?.state === "paused") {
				const line = waitingLine(action);
				if (line !== "") return line;
			}
			if (action.guardHint === "") return "";
			if (action.blocked === true) return action.guardHint + t("blockedSuffix");
			if (action.waiting === true) return action.guardHint + t("waitingSuffix");
			return action.guardHint + t("clickTwiceSuffix");
		}

		/**
		 * 给 `aria-describedby` 用的稳定 id：每个挂载实例一个，卸载即弃。
		 * 不用 `useId` —— 本包要兼容 React 16.8+（useRef 就够了）。
		 * @returns {string} 形如 `dshdr-hint-3`。
		 */
		let hintSeq = 0;
		function useHintId() {
			const ref = React.useRef(null);
			if (ref.current === null) {
				hintSeq += 1;
				ref.current = "dshdr-hint-" + String(hintSeq);
			}
			return ref.current;
		}

		/**
		 * 面板右上角的状态词：与标题同一行，所以只放一个短词。
		 * @param {object} action - 动作状态。
		 * @returns {string} 状态词。
		 */
		/**
		 * 等待中那句「已等 N 秒」。
		 * 批 2：之前只显示「在等待当前的任务结束」，用户无法判断是卡住还是在正常等。
		 * @param {{ waiting: boolean, waitingSince?: string | null, waitingMaxMs?: number | null }} action - 动作状态。
		 * @returns {string} 文案；不处于等待时为空串。
		 */
		function requestDeadlineLine(action) {
			const at = Date.parse(action.request?.deadlineAt ?? "");
			return Number.isFinite(at) ? " · " + t("requestDeadline", {at:new Date(at).toTimeString().slice(0,5)}) : "";
		}

		function PhaseAnnouncement(action) {
			const stage = action.request?.state;
			const text = stage === "countdown" ? t("announceCountdown")
				: stage === "paused" ? t("labelPaused")
				: action.phase === "warn" ? t("stillRestart")
				: statusOf(action);
			return React.createElement("span", {className:"dshdr-sr-only", "data-phase-announcement":"1", "aria-live":"polite", "aria-atomic":"true"}, text);
		}

		// ── §4.4 时间、定时与操作动作 ───────────────────────────────────────
		function localDateTimeOf(iso, includeDate = true) {
			if (typeof iso !== "string" || iso === "") return "";
			const at = new Date(iso);
			if (Number.isNaN(at.getTime())) return "";
			const two = value => String(value).padStart(2, "0");
			const time = [at.getHours(), at.getMinutes(), at.getSeconds()].map(two).join(":");
			return includeDate ? String(at.getFullYear()).padStart(4,"0") + "-" + two(at.getMonth()+1) + "-" + two(at.getDate()) + " " + time : time;
		}

		function relativeDateTimeOf(iso) {
			const full = localDateTimeOf(iso);
			if (full === "") return "";
			const at = new Date(iso);
			const now = new Date(nowMs());
			const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
			const startOfAt = new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
			const dayDiff = Math.round((startOfToday - startOfAt) / 86400000);
			const clock = localDateTimeOf(iso, false);
			if (dayDiff === 0) return t("dateToday", { time: clock });
			if (dayDiff === 1) return t("dateYesterday", { time: clock });
			return full;
		}

		/**
		 * 下一次定时的人话时间：「今天 08:00」/「明天 08:00」/「12月3日 08:00」。
		 * @param {string} iso - 宿主给的下一次时刻。
		 * @returns {string} 文案；读不出来回空串。
		 */
		function nextWhenOf(iso) {
			if (typeof iso !== "string" || iso === "") return "";
			const at = new Date(iso);
			if (Number.isNaN(at.getTime())) return "";
			const two = (value) => String(value).padStart(2, "0");
			const clock = two(at.getHours()) + ":" + two(at.getMinutes());
			const today = new Date();
			const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
			const dayDiff = Math.round((new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime() - startOfToday) / 86400000);
			if (dayDiff === 0) return t("nextRunToday", { at: clock });
			if (dayDiff === 1) return t("nextRunTomorrow", { at: clock });
			if (at.getFullYear() !== today.getFullYear()) {
				return t("nextRunYearDay", { year: String(at.getFullYear()), month: String(at.getMonth() + 1), day: String(at.getDate()), at: clock });
			}
			return t("nextRunDay", { month: String(at.getMonth() + 1), day: String(at.getDate()), at: clock });
		}

		/** 星期索引列表（0=周日..6=周六）转为本地短文案。 */
		function formatPlanWeekdays(weekdays) {
			const names = String(t("schedPlanWeekdayNames")).split(",");
			const prefix = t("schedPlanWeekdayPrefix");
			const sep = t("schedPlanDayJoin");
			const list = Array.isArray(weekdays) ? weekdays : [];
			return list.map((d) => prefix + (names[d] ?? String(d))).join(sep);
		}

		function isEveryDayWeekdays(weekdays) {
			if (!Array.isArray(weekdays) || weekdays.length < 7) return false;
			const set = new Set();
			for (const d of weekdays) {
				if (Number.isInteger(d) && d >= 0 && d <= 6) set.add(d);
			}
			return set.size === 7;
		}

		/** 单条日历定时计划的人话规则摘要（含时刻）。 */
		function formatPlanRepeat(plan) {
			if (!plan || typeof plan !== "object") return "";
			const parts = String(plan.date ?? "").split("-");
			const month = parts.length === 3 ? String(Number(parts[1])) : "";
			const day = parts.length === 3 ? String(Number(parts[2])) : "";
			const time = String(plan.time ?? "");
			const days = formatPlanWeekdays(plan.weekdays);
			const n = String(plan.every ?? 1);
			if (plan.repeat === "once") return t("schedPlanSumOnce", { date: String(plan.date ?? ""), time });
			if (plan.repeat === "daily" || (plan.unit === "day" && Number(plan.every) === 1)) return t("schedPlanSumDaily", { time });
			if (plan.repeat === "weekly" || (plan.unit === "week" && Number(plan.every) === 1)) {
				return isEveryDayWeekdays(plan.weekdays) ? t("schedPlanSumDaily", { time }) : t("schedPlanSumWeekly", { days, time });
			}
			if (plan.repeat === "monthly" || (plan.unit === "month" && Number(plan.every) === 1)) return t("schedPlanSumMonthly", { day, time });
			if (plan.repeat === "yearly" || (plan.unit === "year" && Number(plan.every) === 1)) return t("schedPlanSumYearly", { month, day, time });
			if (plan.unit === "week") return t("schedPlanSumCustomWeek", { n, days, time });
			if (plan.unit === "month") return t("schedPlanSumCustomMonth", { n, day, time });
			if (plan.unit === "year") return t("schedPlanSumCustomYear", { n, month, day, time });
			return t("schedPlanSumCustomDay", { n, time });
		}

		/** 单条日历定时计划的人话周期摘要（不含时刻，配合右侧对齐时刻芯片展示）。 */
		function formatPlanCadence(plan) {
			if (!plan || typeof plan !== "object") return "";
			const parts = String(plan.date ?? "").split("-");
			const month = parts.length === 3 ? String(Number(parts[1])) : "";
			const day = parts.length === 3 ? String(Number(parts[2])) : "";
			const days = formatPlanWeekdays(plan.weekdays);
			const n = String(plan.every ?? 1);
			if (plan.repeat === "once") return t("schedPlanNoTimeOnce", { date: String(plan.date ?? "") });
			if (plan.repeat === "daily" || (plan.unit === "day" && Number(plan.every) === 1)) return t("schedPlanNoTimeDaily");
			if (plan.repeat === "weekly" || (plan.unit === "week" && Number(plan.every) === 1)) {
				return isEveryDayWeekdays(plan.weekdays) ? t("schedPlanNoTimeDaily") : t("schedPlanNoTimeWeekly", { days });
			}
			if (plan.repeat === "monthly" || (plan.unit === "month" && Number(plan.every) === 1)) return t("schedPlanNoTimeMonthly", { day });
			if (plan.repeat === "yearly" || (plan.unit === "year" && Number(plan.every) === 1)) return t("schedPlanNoTimeYearly", { month, day });
			if (plan.unit === "week") return t("schedPlanNoTimeCustomWeek", { n, days });
			if (plan.unit === "month") return t("schedPlanNoTimeCustomMonth", { n, day });
			if (plan.unit === "year") return t("schedPlanNoTimeCustomYear", { n, month, day });
			return t("schedPlanNoTimeCustomDay", { n });
		}

		/** 识别定时项是否重复及对应的人话周期标签（覆盖间隔、旧每日与日历计划）。 */
		function scheduleCadenceOf(item, schedule) {
			if (!item || typeof item !== "object") return { label: "", repeating: false };
			if (item.key === "hours" || item.source === "every") {
				const hrs = Number(schedule?.restartHours);
				return {
					label: Number.isFinite(hrs) && hrs > 0 ? t("schedHoursValue", { n: String(hrs) }) : t("schedRestartHours"),
					repeating: true,
				};
			}
			if (item.key === "restartAt" || item.key === "shutdownAt" || item.source === "daily") {
				return { label: t("schedPlanNoTimeDaily"), repeating: true };
			}
			if (item.source === "plan" && item.repeat) {
				if (item.repeat === "once") return { label: t("schedPlanRepeatOnce"), repeating: false };
				return { label: formatPlanCadence(item), repeating: true };
			}
			return { label: "", repeating: false };
		}

		/** 待执行横幅与后续定时列表共用的规则名称兜底。 */
		function pendingRuleName(item) {
			const label = typeof item?.label === "string" && item.label.trim() !== "" ? item.label.trim() : "";
			if (label !== "") return label;
			if (item?.key === "hours") return t("schedRestartHours");
			if (item?.key === "restartAt") return t("schedRestartAt");
			if (item?.key === "shutdownAt") return t("schedShutdownAt");
			if (item?.source === "plan" && item?.repeat) return formatPlanCadence(item);
			if (typeof item?.time === "string" && item.time !== "") return item.time;
			return scheduleKindOf(item?.kind);
		}

		/** 计划在提示条/汇总里的显示名称（无备注时带上时刻以便区分多条同类计划）。 */
		function planDisplayName(plan, fallbackKind) {
			if (plan && typeof plan.label === "string" && plan.label.trim() !== "") return plan.label.trim();
			const kindText = scheduleKindOf(plan?.kind ?? fallbackKind);
			return plan && typeof plan.time === "string" && plan.time !== "" ? kindText + " " + plan.time : kindText;
		}

		/**
		 * 剩余时长：不足一分钟按秒说，其余按分/小时。
		 * @param {number} ms - 剩余毫秒。
		 * @returns {string} 文案。
		 */
		function remainTextOf(ms) {
			const safe = Math.max(0, Number(ms) || 0);
			if (safe < 60000) return t("remainSec", { s: String(Math.ceil(safe / 1000)) });
			const minutes = Math.floor(safe / 60000);
			if (minutes < 60) return t("remainMin", { m: String(minutes) });
			return t("remainHoursMin", { h: String(Math.floor(minutes / 60)), m: String(minutes % 60) });
		}

		/** 定时类型的人话。 */
		/**
		 * 宿主是否允许重启，以及不允许的原因（2026-12-11）。
		 *
		 * 宿主 /status 早就给了 enabled 与 platformAuth，但客户端此前从不读 —— 缺平台鉴权
		 * 的宿主上面板看着一切正常，点了才 503。这里把结论翻译成一句人话。
		 * @param {object|null} status - /status 的响应体。
		 * @returns {{enabled: boolean|null, reason: string}} enabled 为 null 表示老宿主没给这个字段。
		 */
		function hostStateOf(status) {
			if (status === null || status === undefined || typeof status !== "object") return { enabled: null, reason: "" };
			if (status.enabled === undefined) return { enabled: null, reason: "" };
			if (status.enabled === true) return { enabled: true, reason: "" };
			const auth = status.platformAuth !== null && typeof status.platformAuth === "object" ? status.platformAuth : null;
			if (auth !== null && auth.available === false) return { enabled: false, reason: t("hostAuthUnavailable") };
			const error = auth !== null && typeof auth.error === "string" ? auth.error : "";
			return { enabled: false, reason: error !== "" ? error : t("hostDisabledByConfig") };
		}

		function scheduleKindOf(kind) {
			return kind === "shutdown" ? t("schedKindShutdown") : t("schedKindRestart");
		}

		/**
		 * 最近一次「错过的定时」的一句话（2026-12-11）。
		 *
		 * 只解释 36 小时内的：再早的挂着只会变成噪音（历史仍留在 schedule-state 里）。
		 * @param {object} action - 动作状态（含 scheduleMissed）。
		 * @returns {string | null} 文案；不该显示时 null。
		 */
		/**
		 * 「上次重启各阶段耗时」的一句话（2026-12-11）。
		 *
		 * 数据一直在 op 记录里（verify/stop/portWait/launch/readyWait/ready），但界面从没展示，
		 * 于是「这次为什么慢」只能翻文件。取最近一次已完成的重启，按顺序拼出来。
		 * @param {object[]} historyItems - 历史明细（宿主已按时间倒序）。
		 * @returns {string | null} 文案；没有阶段数据时 null。
		 */
		function stageBreakdownOf(stages) {
			if (stages === null || stages === undefined || typeof stages !== "object") return null;
			const spec = [
				["verify", "stageVerify", "var(--dsw-alias-state-business-primary,#4d6bfe)"],
				["stop", "stageStop", "var(--dsw-alias-state-warn-primary,#d29922)"],
				["portWait", "stagePortWait", "color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 45%,var(--dsw-alias-state-success-primary,#3fb950))"],
				["launch", "stageLaunch", "color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 35%,#8b5cf6)"],
				["readyWait", "stageReadyWait", "var(--dsw-alias-state-success-primary,#3fb950)"],
				["ready", "stageReady", "var(--dsw-alias-label-tertiary,#71717a)"],
			];
			const parts = [];
			let totalMs = 0;
			for (const [key, labelKey, color] of spec) {
				const ms = Number(stages[key]);
				if (!Number.isFinite(ms) || ms < 0) continue;
				totalMs += ms;
				parts.push({ key, label: t(labelKey), ms, color });
			}
			if (parts.length < 2) return null;
			let top = null;
			for (const part of parts) {
				part.pct = totalMs > 0 ? Math.round((part.ms / totalMs) * 100) : 0;
				part.text = part.ms >= 1000 ? (part.ms / 1000).toFixed(1) + "s" : String(Math.round(part.ms)) + "ms";
				if (top === null || part.ms > top.ms) top = part;
			}
			return { totalMs, parts, top };
		}

		function formatStageDeltaMs(diffMs) {
			const sign = diffMs > 0 ? "+" : "-";
			const abs = Math.abs(diffMs);
			return sign + (abs >= 1000 ? (abs / 1000).toFixed(1) + "s" : String(Math.round(abs)) + "ms");
		}

		function StageBar({ stages, headerMeta, compareStages, latestRun, winDiffMs, fallbackSummary }) {
			const data = stageBreakdownOf(stages);
			const metaWhen = headerMeta?.when ?? "";
			const metaBadge = headerMeta?.badge ?? "";
			const metaSub = headerMeta?.sub ?? "";
			const headTop = metaWhen !== ""
				? React.createElement("div", { className: "dshdr-detail-head" },
					React.createElement("div", { className: "dshdr-detail-meta" },
						React.createElement("div", { className: "dshdr-detail-when-row" },
							React.createElement("span", { className: "dshdr-detail-when" }, metaWhen),
							metaBadge !== "" ? React.createElement("span", { className: "dshdr-detail-badge" }, metaBadge) : null),
						metaSub !== "" ? React.createElement("span", { className: "dshdr-detail-sub" }, metaSub) : null),
					data !== null && data.totalMs > 0
						? React.createElement("span", { className: "dshdr-stage-total", title: t("historyStageTotalTip") },
							t("historyStageTotal", { total: (data.totalMs / 1000).toFixed(1) }))
						: null)
				: null;
			if (data === null) {
				return React.createElement("div", { className: "dshdr-detail-pane" },
					headTop,
					React.createElement("p", { className: "dshdr-detail-empty" }, fallbackSummary || t("detailNoStages")));
			}
			const tileOrder = ["readyWait", "launch", "verify", "stop"];
			const byKey = new Map();
			for (const part of data.parts) byKey.set(part.key, part);
			const mainTiles = [];
			for (const k of tileOrder) { if (byKey.has(k)) mainTiles.push(byKey.get(k)); }
			const extraParts = data.parts.filter((p) => !tileOrder.includes(p.key));
			while (mainTiles.length < 4 && extraParts.length > 0) mainTiles.push(extraParts.shift());
			const minorText = extraParts.length > 0
				? extraParts.map((p) => p.label + " " + p.text).join(" · ")
				: "";
			const compareData = compareStages ? stageBreakdownOf(compareStages) : null;
			let noteText = "";
			if (latestRun !== true && compareData !== null) {
				const hasWinDiff = typeof winDiffMs === "number" && Number.isFinite(winDiffMs);
				if (hasWinDiff) {
					let topDiff = null;
					const cmpMap = new Map();
					for (const cp of compareData.parts) cmpMap.set(cp.key, cp.ms);
					for (const p of data.parts) {
						if (!cmpMap.has(p.key)) continue;
						const d = p.ms - cmpMap.get(p.key);
						if (topDiff === null || Math.abs(d) > Math.abs(topDiff.diff)) topDiff = { label: p.label, diff: d };
					}
					const absWin = Math.abs(winDiffMs / 1000).toFixed(1);
					const base = Number(absWin) === 0
						? t("detailCmpSame")
						: (winDiffMs > 0 ? t("detailCmpSlower", { d: absWin }) : t("detailCmpFaster", { d: absWin }));
					const main = topDiff !== null && Math.abs(topDiff.diff) >= 300
						? t("detailCmpMain", { label: topDiff.label, d: formatStageDeltaMs(topDiff.diff) })
						: "";
					noteText = minorText !== ""
						? React.createElement(React.Fragment, null, base + main, React.createElement("span", { className: "dshdr-detail-minor" }, "（" + minorText + "）"), "。")
						: base + main + "。";
				} else if (data.top !== null && data.totalMs > 0) {
					noteText = t("detailNoteLatest", {
						minor: minorText !== "" ? minorText + " · " : "",
						label: data.top.label,
						pct: String(data.top.pct),
					});
				}
			} else if (data.top !== null && data.totalMs > 0) {
				noteText = t("detailNoteLatest", {
					minor: minorText !== "" ? minorText + " · " : "",
					label: data.top.label,
					pct: String(data.top.pct),
				});
			}
			return React.createElement("div", { className: "dshdr-detail-pane" },
				headTop,
				headTop === null && data.top !== null && data.totalMs > 0
					? React.createElement("div", { className: "dshdr-stage-head" },
						React.createElement("span", { className: "dshdr-stage-bottleneck" },
							t("historyStageBottleneck", { label: data.top.label, pct: String(data.top.pct) })),
						React.createElement("span", { className: "dshdr-stage-total", title: t("historyStageTotalTip") },
							t("historyStageTotal", { total: (data.totalMs / 1000).toFixed(1) })))
					: null,
				React.createElement("div", {
					className: "dshdr-stage-bar",
					role: "img",
					"aria-label": t("stageLine", { total: (data.totalMs / 1000).toFixed(1), parts: data.parts.map((p) => p.label + " " + p.text).join(" · ") }),
				}, data.parts.filter((part) => data.totalMs <= 0 || part.ms > 0).map((part) => {
					const weight = data.totalMs > 0 ? Math.max(part.ms, 0) : 1;
					return React.createElement("span", {
						key: part.key,
						className: "dshdr-stage-seg",
						style: {
							flex: `${String(weight)} 1 0%`,
							minWidth: part.ms > 0 ? "3px" : "0px",
							background: part.color,
						},
						title: part.label + " " + part.text + " (" + String(part.pct) + "%)",
					});
				})),
				React.createElement("div", { className: "dshdr-stage-grid" },
					mainTiles.map((part) => React.createElement("div", { key: part.key, className: "dshdr-stage-tile" },
						React.createElement("span", { className: "dshdr-stage-tile-name" },
							React.createElement("span", { className: "dshdr-stage-dot", style: { background: part.color }, "aria-hidden": "true" }),
							part.label),
						React.createElement("span", { className: "dshdr-stage-tile-val" },
							part.text,
							React.createElement("span", { className: "dshdr-stage-tile-pct" }, String(part.pct) + "%"))))),
				noteText !== "" ? React.createElement("p", { className: "dshdr-detail-note" }, noteText) : null);
		}

		function stageLineOf(historyItems) {
			const first = Array.isArray(historyItems) && historyItems.length > 0 ? historyItems[0] : null;
			const stages = first !== null && first !== undefined && typeof first === "object" ? first.stages : null;
			if (stages === null || stages === undefined || typeof stages !== "object") return null;
			const order = [["verify", "stageVerify"], ["stop", "stageStop"], ["portWait", "stagePortWait"], ["launch", "stageLaunch"], ["readyWait", "stageReadyWait"], ["ready", "stageReady"]];
			const parts = [];
			let totalMs = 0;
			for (const [key, label] of order) {
				const ms = Number(stages[key]);
				if (!Number.isFinite(ms) || ms < 0) continue;
				totalMs += ms;
				parts.push(t(label) + " " + (ms >= 1000 ? (ms / 1000).toFixed(1) + "s" : String(Math.round(ms)) + "ms"));
			}
			if (parts.length < 2) return null;
			return t("stageLine", { total: (totalMs / 1000).toFixed(1), parts: parts.join(" · ") });
		}

		/**
		 * 最近一次定时执行的偏差（2026-12-11）：计划时刻 vs 实际触发时刻。
		 *
		 * 只在 36 小时内显示；偏差小于 2 秒按「准时」讲，不拿毫秒数烦人。
		 * @param {object} action - 动作状态（含 scheduleLastFire）。
		 * @returns {string | null} 文案；不该显示时 null。
		 */
		function lastFireText(action) {
			const fire = action.scheduleLastFire;
			if (fire === null || fire === undefined || typeof fire !== "object") return null;
			const planned = Date.parse(String(fire.plannedAt ?? ""));
			const actual = Date.parse(String(fire.actualAt ?? ""));
			if (!Number.isFinite(planned) || !Number.isFinite(actual)) return null;
			if (Date.now() - actual > 36 * 3600 * 1000) return null;
			const when = nextWhenOf(String(fire.plannedAt));
			if (when === "") return null;
			const driftMs = Number(fire.driftMs);
			if (!Number.isFinite(driftMs) || Math.abs(driftMs) < 2000) return t("schedLastFireOnTime", { when });
			const at = new Date(actual);
			const clock = [at.getHours(), at.getMinutes(), at.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
			const signed = (driftMs > 0 ? "+" : "-") + String(Math.round(Math.abs(driftMs) / 1000));
			return t("schedLastFire", { when, clock, drift: t("secondsValue", { sec: signed }) });
		}

		function missedScheduleText(action) {
			const missed = action.scheduleMissed;
			if (missed === null || missed === undefined || typeof missed !== "object") return null;
			const at = Date.parse(String(missed.at ?? ""));
			if (!Number.isFinite(at)) return null;
			if (Date.now() - at > 36 * 3600 * 1000) return null;
			const when = nextWhenOf(String(missed.at));
			if (when === "") return null;
			const reasonKey = {
				"app-not-running": "schedMissedNotRunning",
				"idle-timeout": "schedMissedIdleTimeout",
				blocked: "schedMissedBlocked",
				failed: "schedMissedFailed",
				"rule-changed": "schedMissedRuleChanged",
				"expired-while-closed": "schedMissedExpiredWhileClosed",
				"host-restarted": "schedMissedHostRestarted",
				"rollback-failed": "schedMissedRollbackFailed",
			}[missed.reason] ?? "schedMissedWindow";
			return t(reasonKey, {
				when,
				kind: scheduleKindOf(missed.kind),
			});
		}

		/**
		 * 是否已进入「临期」窗口。
		 *
		 * 2026-12-02 真机：只信宿主标记会失效 —— 共享状态空闲时根本不轮询
		 * （syncPoll 只在等待/执行/未读诊断时挂定时器），到点前 60 秒这个标记
		 * 永远传不过来。所以这里按本地时钟自己算，宿主标记只作兜底。
		 * @param {object|null} item - scheduleNext / scheduleNextAll 的一项。
		 * @param {number} [leadMs] - 提前量，默认 60 秒。
		 * @returns {boolean} 是否临期。
		 */
		function scheduleIsImminent(item, remindersOff = false, leadMs = 60000) {
			if (item === null || item === undefined) return false;
			// 用户关掉「执行前提醒」时，这里必须安静：本地判断不能绕过那个开关。
			if (remindersOff === true) return false;
			if (item.imminent === true) return true;
			// 2026-12-02 真机：到点后（remain ≤ 0）如果还挂在 scheduleNext 里，说明宿主正在
			// 等空闲、这一轮还没执行 —— 那时掉回「只是有定时」的橙色会让人以为已跳过。
			return scheduleRemainMsOf(item) <= leadMs;
		}

		/** 这条定时是否已经到点但还没执行（在等空闲）。 */
		function scheduleIsOverdue(item) {
			return item !== null && item !== undefined && scheduleRemainMsOf(item) <= 0;
		}

		/**
		 * 悬停提示里那句定时备注。
		 *
		 * 临期时给「还有 N 秒」，平时只给时间点（用户此前嫌提示太长删过剩余时长，
		 * 但临期必须能看到还剩几秒，否则等于没提醒）。
		 * @param {object} action - 动作状态。
		 * @returns {string} 备注；没有定时或关掉标记时给空串。
		 */
		function scheduleNoteOf(action) {
			const next = action.scheduleNext;
			if (next === null || next === undefined) return "";
			if (action.badgesOff === true) return "";
			if (action.phase !== "idle") return "";
			if (scheduleIsImminent(next, action.remindersOff === true)) {
				return t("scheduleBadgeSoon", { kind: scheduleKindOf(next.kind), remain: remainTextOf(scheduleRemainMsOf(next)) });
			}
			return t("scheduleBadgeShort", { kind: scheduleKindOf(next.kind), when: nextWhenOf(next.at) });
		}

		/**
		 * 给宿主返回的定时项打上取回时刻。
		 * @param {object|null} item - scheduleNext / scheduleNextAll 的一项。
		 * @returns {object|null} 带 fetchedAt 的副本。
		 */
		function stampSchedule(item) {
			if (item === null || item === undefined || typeof item !== "object") return null;
			return { ...item, fetchedAt: nowMs() };
		}

		/** 某条定时离现在还有多久（用共享时钟，秒级刷新）。 */
		function scheduleRemainMsOf(item) {
			if (item === null || item === undefined) return 0;
			// 宿主给了整秒 + 取回时刻：本地递减，下次轮询再校正。这样即使本机时钟和宿主
			// 有偏差、或中间漏掉一轮轮询，倒计时也不会错位。
			if (Number.isFinite(item.remainSec) && Number.isFinite(item.fetchedAt)) {
				return item.remainSec * 1000 - (nowMs() - item.fetchedAt);
			}
			const at = typeof item.at === "string" ? Date.parse(item.at) : Number.NaN;
			return Number.isFinite(at) ? at - nowMs() : 0;
		}

		/** 对渲染时绑定的单条计划执行取消或推迟，并刷新宿主状态。 */
		async function changeScheduledRun(action, item, minutes = 30) {
			const store = restartStore.getSnapshot(null);
			if (store.scheduleAction?.busy === true || store.scheduleAction?.hold === true) return;
			const setResult = (busy, text, tone = "", hold = false) => store.setScheduleAction({ busy, text, tone, hold });
			setResult(true, t("scheduleActionWorking"), "info");
			const occurrence = item !== null && typeof item === "object" && typeof item.occurrence === "string" && item.occurrence.length > 0
				? item.occurrence : null;
			if (occurrence === null) {
				const status = await store.refresh();
				setResult(false, status?.statusAvailable === true ? t("scheduleOccurrenceMissing") : t("scheduleOccurrenceRefreshFailed"), "warning");
				return;
			}
			const query = action === "postpone"
				? "action=postpone&minutes=" + encodeURIComponent(String(minutes)) + "&occurrence=" + encodeURIComponent(occurrence)
				: "action=skip&occurrence=" + encodeURIComponent(occurrence);
			let outcome = "unknown";
			try {
				const {response, body} = await fetchJSON(SCHEDULE_ROUTE + "?" + query, { method: "POST", credentials: "same-origin" });
				if (response.status === 409) outcome = "conflict";
				else if (response.status >= 500 || !response.ok || body?.ok !== true) outcome = "failed";
				else outcome = action === "skip" && body?.alreadyEnded === true ? "alreadyEnded" : "success";
			} catch { outcome = "unknown"; }
			const status = await store.refresh();
			if (outcome === "success" || outcome === "alreadyEnded") {
				let text = "";
				if (outcome === "alreadyEnded") {
					text = t(status?.statusAvailable === true ? "scheduleAlreadyEnded" : "scheduleAlreadyEndedRefreshFailed");
				} else if (status?.statusAvailable !== true) {
					text = t("scheduleActionRefreshFailed");
				} else if (action === "skip") {
					const cad = scheduleCadenceOf(item, status?.schedule ?? store.schedule);
					if (cad.repeating) {
						const rawName = pendingRuleName(item);
						const name = rawName === cad.label ? scheduleKindOf(item.kind) : rawName;
						text = t("scheduleActionSuccessSkipRepeat", {
							kind: scheduleKindOf(item.kind), name, cadence: cad.label, when: nextWhenOf(item.at),
						});
						if (typeof status?.scheduleNext?.at === "string" && status.scheduleNext.at !== "") {
							text += t("scheduleActionSuccessSkipNext", { when: nextWhenOf(status.scheduleNext.at) });
						}
					} else {
						text = t("scheduleActionSuccessSkip", { kind: scheduleKindOf(item.kind), when: nextWhenOf(item.at) });
					}
				} else {
					text = t("scheduleActionSuccessPostpone", { kind: scheduleKindOf(item.kind), when: nextWhenOf(item.at) });
				}
				setResult(false, text, status?.statusAvailable === true ? "success" : "warning");
			} else {
				const key = outcome === "conflict" ? "scheduleActionConflict" : outcome === "failed" ? "scheduleActionFailed" : "scheduleActionUnknown";
				setResult(false, t(key), outcome === "failed" ? "error" : "warning", outcome === "unknown");
			}
		}

		/** 推迟渲染时绑定的计划项。 */
		async function postponeSchedule(item, minutes = 30) {
			return changeScheduledRun("postpone", item, minutes);
		}

		/**
		 * 跳过**这一次**定时；定时规则原样保留（明天照常）。
		 * @returns {Promise<void>} 完成即刷新。
		 */
		async function skipScheduledRun(item) {
			return changeScheduledRun("skip", item);
		}

		// ── §4.5 等待、状态与操作结果文案 ───────────────────────────────────
		function waitingLine(action) {
			if (action.request?.state === "countdown") return t("requestCountdown", { sec: String(Math.ceil(Math.max(0, Number.isFinite(Date.parse(action.request.countdownUntil)) ? Date.parse(action.request.countdownUntil) - nowMs() : action.request.countdownRemainingMs) / 1000)) }) + requestDeadlineLine(action);
			if (action.request?.state === "paused") return t("requestPaused") + requestDeadlineLine(action);
			if (action.waiting !== true) return "";
			const since = typeof action.waitingSince === "string" ? Date.parse(action.waitingSince) : Number.NaN;
			const maxMs = Number.isFinite(action.waitingMaxMs) ? action.waitingMaxMs : 30 * 60 * 1000;
			const elapsed = Number.isFinite(since) ? Math.max(0, Math.floor((nowMs() - since) / 1000)) : null;
			const at = Number.isFinite(since) ? new Date(since).toTimeString().slice(0, 8) : "--:--:--";
			// 2026-12-18 晚：「只等这一轮」用另一句说明；普通「等空闲」在排队消息卡住时仍给提示。
			const turnMode = action.request?.waitMode === "turn";
			const queuedNote = !turnMode && taskClassificationOf(action) === "queued" && action.blocked !== true ? " " + t("waitingQueuedHint") : "";
			// 2026-12-18 晚：等的是谁 —— 把当前在跑的会话 / 后台任务名列出来（宿主给明细才有）。
			const names = waitingNamesText(action);
			const namesNote = names === "" ? "" : " " + t("waitingForNames", { names });
			return t(turnMode ? "waitingTurnLine" : "waitingLine", { at, elapsed: elapsed === null ? "?" : String(elapsed), max: String(Math.round(maxMs / 60000)) }) + queuedNote + namesNote + requestDeadlineLine(action);
		}

		/**
		 * 把当前在跑的会话 / 后台任务名拼成一段（等待说明、被断清单共用），每个名字最多 20 字。
		 * @param {{ guardSessions?: {title: string}[], guardJobs?: string[] }} action - 快照。
		 * @returns {string} 形如「会话「A」、后台任务「B」」；没有就空串。
		 */
		function waitingNamesText(action) {
			const parts = [];
			for (const item of Array.isArray(action.guardSessions) ? action.guardSessions : []) {
				if (item !== null && typeof item === "object" && typeof item.title === "string" && item.title.trim() !== "") parts.push(t("guardSessionName", { name: shortGuardName(item.title) }));
			}
			for (const name of Array.isArray(action.guardJobs) ? action.guardJobs : []) {
				if (typeof name === "string" && name.trim() !== "") parts.push(t("guardJobName", { name: shortGuardName(name) }));
			}
			return parts.join(t("listSep"));
		}

		/**
		 * 「上次同类重启停机约 N 秒」——给等待/进行中的用户一个心理预期。
		 * @param {{ restart?: { downtimeMs?: number } | null }} action - 动作状态。
		 * @returns {string} 文案；没有历史回执时为空串。
		 */
		function expectedRestartLine(action) {
			const ms = action.restart !== null && typeof action.restart === "object" ? Number(action.restart.downtimeMs) : Number.NaN;
			if (!Number.isFinite(ms) || ms <= 0) return "";
			return t("expectedRestart", { sec: String(Math.max(1, Math.round(ms / 1000))) });
		}

		function statusOf(action) {
			if (action.desktop === false) return t("statusDesktopOnly");
			if (action.statusError !== "") return t("statusUnavailable");
			if (action.request?.state === "executing") return t("restarting");
			if (action.request?.state === "countdown" || action.request?.state === "paused") return waitingLine(action);
			// 2026-11-03 issue #6：与 labelOf 同因 —— `op.result` 原本排在相位之前，
			// 上一次成功留下的 ok 会把「有任务在跑」永久盖成「就绪」。相位先判，
			// 未知/失败仍优先于守卫提示（那是用户更该看到的结论）。
			if (action.phase === "restarting") return t("restarting");
			if (action.phase === "error") return t("statusError");
			// 终态结论优先于 `done`（避免「已排程」盖掉失败/未知），但让位给上面的
			// 进行中相位 —— 与 labelOf 同一套顺序（2026-11-03 issue #6）。
			if (action.op?.result === "unknown") return t("statusUnknown");
			if (action.op?.result === "failed") return t("statusError");
			if (action.phase === "done") return t("scheduled");
			if (action.waiting === true) return t("statusWaiting");
			if (action.guardHint !== "") return t(taskClassificationOf(action) === "queued" && action.blocked !== true ? "statusQueued" : "statusBusy");
			return t("statusReady");
		}

		/**
		 * 把宿主的操作状态翻成一句当前语言的话（第 1 项）。
		 * @param {object | null} op - 宿主给的操作摘要。
		 * @returns {string} 文案；没有操作时为 ""。
		 */
		/**
		 * 原因码 → 人话（批 3）。查不到词条时退回原始码，绝不吞掉信息。
		 * @param {unknown} code - 服务端给的原因码。
		 * @returns {string} 可读说明。
		 */
		function reasonTextOf(code) {
			if (typeof code !== "string" || code === "") return t("opReason");
			const key = "reason_" + code;
			const text = t(key);
			// 人话在前、原码在后：便于用户看懂，也便于排查时对码。
			return text === key ? code : `${text}（${code}）`;
		}

		function opTextOf(op) {
			if (op === null || typeof op !== "object") return "";
			const phaseKey = { scheduled: "opScheduled", verify: "opVerify", stop: "opStop", "port-wait": "opPortWait", launch: "opLaunch", ready: "opReady" };
			if (op.result === "ok") return op.reason === "ready-host-only" ? t("opOkHostOnly") : t("opOk");
			// r2 审查 E5：读不出开始时间的 pending 不许伪装成「正在核验…」——
			// 它永远不会自己前进，主行必须直接说出实情。
			if (op.result === "pending" && op.needsManualCheck === true) return t("manualCheckPending");
			if (op.result === "failed") return t("opFailed", { reason: reasonTextOf(op.reason) });
			if (op.result === "unknown") return t("opUnknown", { reason: reasonTextOf(op.reason) });
			return t(phaseKey[op.phase] ?? "opScheduled");
		}

		/**
		 * 重启完成回执的一句话（2026-10-21）。
		 * @param {{ at?: string, downtimeMs?: number }} restart - 宿主给的回执。
		 * @returns {string} 「已于 HH:MM:SS 完成重启（停机 N 秒）」。
		 */
		function restartReceiptText(restart) {
			const at = new Date(String(restart?.hostReadyAt ?? restart?.at ?? ""));
			const time = Number.isNaN(at.getTime())
				? "—"
				: [at.getHours(), at.getMinutes(), at.getSeconds()]
					.map((n) => String(n).padStart(2, "0"))
					.join(":");
			const sec = Math.max(0, Math.round((Number(restart?.downtimeMs) || 0) / 1000));
			return t("restartReceipt", { time, sec });
		}

		/**
		 * 按「宿主就绪 + 窗口出现」提前结案时的补充说明（2026-12-08）。
		 *
		 * 成功结论不产生诊断卡，所以这句提示必须挂在结论后面；界面回执到达后宿主会把
		 * reason 改回 ready-without-port，这句话自动消失。
		 * @param {object|null} op - 操作摘要。
		 * @returns {string} 需要时返回带分号的补充句，否则空串。
		 */
		function hostOnlyHint(op) {
			return op !== null && typeof op === "object" && op.reason === "ready-host-only" ? t("hostOnlySuffix") : "";
		}

		/**
		 * 重启成功的一句话结论（2026-11-20）。
		 *
		 * 以前「操作成功」与「宿主回执」各渲染一条，说的是同一次重启的两个侧面，
		 * 并排看着像说了两遍。这里按实际拿到的信息合成一句：有回执就带上停机时长
		 * 与恢复时刻；没有回执（老宿主 / 回执丢失）就说已连通。
		 * 只有 op.result === "ok" 才合并 —— pending / failed / unknown 必须继续走
		 * 各自的原文案，不能把失败包装成重启完成。
		 * @param {{op: object|null, restart: object|null}} action - 动作状态。
		 * @returns {string|null} 合成文案；null 表示不适用（调用方照旧渲染）。
		 */
		function restartConclusionOf(action) {
			if (action.op === null || action.op.result !== "ok") return null;
			// 2026-11-27：定时关闭的记录也是 result=ok（它确实成功完成了），但**不是重启** ——
			// 说成「重启完成 · 停机 N 秒」会让人以为应用自己回来了。按 reason 分开表述。
			if (String(action.op.reason ?? "") === "stopped-by-schedule") {
				const closedAt = new Date(String(action.op.updatedAt ?? action.op.at ?? ""));
				if (Number.isNaN(closedAt.getTime())) return t("shutdownConclusionPlain");
				const hhmmss = [closedAt.getHours(), closedAt.getMinutes(), closedAt.getSeconds()]
					.map((n) => String(n).padStart(2, "0")).join(":");
				return t("shutdownConclusion", { time: hhmmss });
			}
			if (action.restart === null) return t("restartConclusionPlain") + hostOnlyHint(action.op);
			const at = new Date(String(action.restart?.hostReadyAt ?? action.restart?.at ?? ""));
			const time = Number.isNaN(at.getTime())
				? "—"
				: [at.getHours(), at.getMinutes(), at.getSeconds()]
					.map((n) => String(n).padStart(2, "0"))
					.join(":");
			// 2026-11-30：结论文案只讲一个数 —— 窗口关闭到窗口出现（op.windowMs）。
			// 老宿主/探测失败时退回 downtimeMs（点击→宿主就绪），并标「约」，不假装精确。
			const rawWindowMs = action.op?.windowMs;
			const precise = typeof rawWindowMs === "number" && Number.isFinite(rawWindowMs) && rawWindowMs >= 0;
			if (precise) {
				return t("restartConclusionWithReceipt", { time, sec: (rawWindowMs / 1000).toFixed(1) }) + hostOnlyHint(action.op);
			}
			const fallbackSec = Math.max(0, Math.round((Number(action.restart?.downtimeMs) || 0) / 1000));
			return t("restartConclusionHostFallback", { time, sec: String(fallbackSec) }) + hostOnlyHint(action.op);
		}

		/**
		 * 提示文字的语气。
		 * @param {{ phase: string }} action - 动作状态。
		 * @returns {"plain" | "warn" | "ok" | "error"} 语气。
		 */
		function toneOf(action) {
			if (action.phase === "error") return "error";
			if (action.phase === "done") return "ok";
			if (action.phase === "warn") return "warn";
			return "plain";
		}

