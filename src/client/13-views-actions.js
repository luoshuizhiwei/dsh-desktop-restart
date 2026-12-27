			// ── §10.2 视图组件（Views 命名空间，按域分组 10.2a–10.2f） ───────────
			// ── §10.2a 动作按钮与提示 ─────────────────────────────────────────
			/** 状态路由失败时提供明确的重试动作。 */
			/** 常驻「刷新」：正常状态下重读一次宿主状态（出错时交给 StatusRetry）。 */
			function RefreshButton(action, flashed, onRefreshClick) {
				if (action.statusError !== "") return null;
				if (action.desktop === false) return null;
				const label = action.statusPending ? t("wait") : (flashed === true ? t("refreshed") : t("refreshStatus"));
				const handleClick = typeof onRefreshClick === "function" ? onRefreshClick : action.refreshStatus;
				const props = { variant: "outline", disabled: action.statusPending === true, onClick: handleClick, "aria-label": label, title: label };
				return OfficialButton !== null
					? React.createElement(OfficialButton, props, label)
					: React.createElement("button", Object.assign({ type: "button", className: "dshdr-btn", "data-variant": "outline" }, props), label);
			}

			function StatusRetry(action) {
				// 2026-10-30 修复重复按钮：只在状态读取**真的失败**时出现，
				// 标签恒为「重试状态」。此前 statusError==="" && opBusy===true
				// 时也渲染且标签与 RefreshButton 相同（refreshStatus）—— 执行
				// 期间面板出现两个「刷新状态」（0.4.5 就有的缺陷，真机报告）。
				// 执行期间的刷新由常驻 RefreshButton 独自承担，功能不缺失。
				if (action.statusError === "") return null;
				const label = t("retryStatus");
				const props = {
					variant: "ghost",
					disabled: action.statusPending,
					onClick: action.refreshStatus,
					"aria-label": label,
				};
				return OfficialButton !== null
					? React.createElement(OfficialButton, props, action.statusPending ? t("wait") : label)
					: React.createElement("button", Object.assign({ type: "button", className: "dshdr-btn", "data-variant": "ghost" }, props),
						action.statusPending ? t("wait") : label);
			}

			/**
			 * 人工清除出口（2026-11-03 r2 审查）：宿主的 clearOp 早已存在，但客户端
			 * 从来没有入口 —— 记录缺失时用户是唯一能核对现场的人，这条出口必须点得到。
			 *
			 * 只在宿主**可能接受**时出现：
			 *   · reason === "record-missing"：任何时候都可以试（宿主只在锁仍被活
			 *     进程持有时 409，面板会显示失败原因并保留按钮）；
			 *   · 其余情形必须是「终态且不忙」（宿主对 busy/currentOp 非 null 一律 409）。
			 * pending 中的操作（哪怕 needsManualCheck）不显示 —— 那不是清除能解决的。
			 * @param {object} action - 动作状态。
			 * @returns {object | null} 按钮元素，或 null。
			 */
			function ClearOpButton(action) {
				const op = action.op;
				if (op === null || action.desktop === false) return null;
				if (op.reason !== "record-missing" && !(op.result === "unknown" && action.opBusy !== true)) return null;
				const label = t("clearOpLabel");
				const props = { variant: "ghost", onClick: action.clearRestartOp, "aria-label": label, title: label };
				return OfficialButton !== null
					? React.createElement(OfficialButton, props, label)
					: React.createElement("button", Object.assign({ type: "button", className: "dshdr-btn", "data-variant": "ghost" }, props), label);
			}

			/**
			 * 「等空闲再重启」按钮（B 项）：只在守卫响着且非桌面版守卫之外的
			 * 场景出现；已挂起等待时变成「取消等待」。放在动作按钮旁边，
			 * 不参与两步确认 —— 等待本来就不打断任何东西。
			 * @param {object} action - 动作状态。
			 * @returns {object | null} 按钮元素，或 null（没有守卫时）。
			 */
			function WaitButton(action) {
				if (action.desktop === false) return null;
				if (action.guardHint === "" && action.waiting !== true) return null;
				const waiting = action.waiting === true;
				const onClick = waiting ? action.cancelWait : action.waitForIdle;
				const label = waiting ? t("cancelWaiting") : t("waitAndRestart");
				// 2026-10-28：等待期间主重启按钮已禁用（isDisabled 硬守卫），
				// 「取消等待」成了唯一常规出口 —— 视觉升为主操作（primary），
				// 「仍要立即重启」降为次级（ghost）。主次对调：此前取消是 ghost，
				// 与「它现在是主路径」不符，用户反馈「取消入口太弱」。
				// forceNowRestart 显式路径原样保留。
				const mainVariant = waiting ? "primary" : "ghost";
				const main = OfficialButton !== null
					? React.createElement(OfficialButton, {
						variant: mainVariant,
						onClick: onClick,
						onMouseEnter: action.refreshOnIntent,
						onFocus: action.refreshOnIntent,
						title: label,
					}, label)
					: React.createElement("button", {
						type: "button",
						className: "dshdr-btn",
						"data-variant": mainVariant,
						onClick: onClick,
						onMouseEnter: action.refreshOnIntent,
						onFocus: action.refreshOnIntent,
						title: label,
					}, label);
				// 2026-10-28 合并决策（用户选乙）：移除等待态的独立「仍要立即重启」
				// 按钮 —— 有任务时的打断确认已并入主按钮第二击（armInterruptConfirm），
				// 等待/暂停态保留的显式入口是暂停询问框的 forceNow（RiskDialog）。
				// 此处等待态只渲染「取消等待」（唯一常规出口）；非等待态保持原样
				// （「等空闲再重启」ghost）。forceNowRestart 函数与状态机保留，
				// 供暂停询问框与合并路径内部复用。
				// 2026-12-18 晚：还给出「这轮答完就重启」—— 只在确实有正在生成的轮次、且还没在等待时出现。
				// 排队消息多的时候它比「等空闲」更早放人；排队消息、后台任务不耽误这次重启。
				if (!waiting && action.guardHint !== "" && Number(action.tasksTurns) > 0 && typeof action.waitForTurn === "function") {
					const turnLabel = t("waitTurnAndRestart");
					const turnTitle = t("waitTurnTitle");
					const turnProps = { variant: "ghost", onClick: action.waitForTurn, onMouseEnter: action.refreshOnIntent, onFocus: action.refreshOnIntent, title: turnTitle };
					const turnButton = OfficialButton !== null
						? React.createElement(OfficialButton, turnProps, turnLabel)
						: React.createElement("button", Object.assign({ type: "button", className: "dshdr-btn", "data-variant": "ghost" }, turnProps), turnLabel);
					return React.createElement(React.Fragment, null, main, turnButton);
				}
				return main;
			}

