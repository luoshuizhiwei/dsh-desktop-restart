		// ── §6 样式模块（Styles：标签标识 / CSS 表 / 幂等注入） ──────────────
		const Styles = (() => {
		/** 注入样式的标签标识；与包名分开，避免和别的插件撞车。 */
		const CSS_TAG_ID = ID + "/Client.module.css";

		/**
		 * 自己的样式：只在拿不到官方组件时兜底，数值逐字照抄官方。
		 *
		 * - `.dshdr-trigger`：照抄 `ui-jobs/JobListAction.module.css` 的 `.trigger`
		 *   （官方标题栏动作按钮的真实数值）；
		 * - `.dshdr-btn`：照抄组件库 `Button.module.css` 的 md + ghost / outline / primary；
		 * - 焦点环、按下态、状态色全部用官方 token（`--dsw-focus-ring-*`、
		 *   `--dsw-alias-interactive-bg-active`、`--dsw-alias-state-warn-primary` …）。
		 */
		const CSS = [
			// ── 会话标题栏动作（官方 JobListAction.trigger 的数值）──────────────
			".dshdr-trigger{display:inline-flex;align-items:center;gap:4px;box-sizing:border-box;min-height:28px;padding:3px 2px;border:0;border-radius:var(--dsw-radius-sm,8px);background:0 0;color:var(--dsw-alias-label-tertiary,inherit);cursor:pointer;font:inherit;font-size:12px;font-weight:400;line-height:18px;white-space:nowrap;transition:color .18s ease,background .18s ease,transform .1s ease}",
			".dshdr-trigger:hover:not(:disabled),.dshdr-trigger:focus-visible{color:var(--dsw-alias-label-secondary,inherit)}",
			// 2026-12-02 真机：鼠标移上去变回灰色，把「有定时」的提示抹掉了。
			// hover 规则与 [data-schedule] 同权重且在后，必须显式再声明一次。
			".dshdr-trigger[data-schedule=active]:hover:not(:disabled),.dshdr-trigger[data-schedule=active]:focus-visible{color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe))}",
			".dshdr-trigger[data-schedule=soon]:hover:not(:disabled),.dshdr-trigger[data-schedule=soon]:focus-visible{color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-trigger:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,rgba(127,127,127,.18));transform:scale(.97)}",
			".dshdr-trigger:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,rgba(77,107,254,.75)));outline-offset:2px}",
			".dshdr-trigger:disabled{cursor:not-allowed;opacity:.4}",
			// 2026-11-03 issue #3：confirm 态原本与 idle 同色（label-primary），
			// 用户余光看不出「点了之后词变了」，于是报「重启按钮无响应」。改成
			// 危险色：文字变化之外再给一个颜色信号，与 warn 态共用同一语义色。
			// 状态推进（idle → confirm → warn → error → done）用渐变换色，不再硬闪。
			// 这些状态选择器优先级高于基础类，必须把 transform 过渡一并带上，
			// 否则 :active 的缩放会被覆盖成瞬间跳变，反而更「硬」。
			".dshdr-trigger[data-phase],.dshdr-trigger[data-header-main],.dshdr-foot-badge[data-phase],.dshdr-header-state[data-tone],.dshdr-hint[data-tone],.dshdr-btn[data-tone],.dshdr-panel-status[data-tone],.dshdr-set-result[data-tone]{transition:color .18s ease,background .18s ease,opacity .18s ease,transform .1s ease}",
			".dshdr-trigger[data-phase=confirm]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-trigger[data-phase=warn]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-trigger[data-phase=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-trigger[data-phase=done]{color:var(--dsw-alias-state-success-primary,#3fb950)}",
			// 2026-12-02：有定时挂起时标题栏按钮染色（侧栏收起也能看到）；临期转红并呼吸。
			// 2026-12-02：改用主题 token（皮肤/主题插件会重定义它们），并整体调低强度 ——
// 「有定时」用应用强调色而不是警示橙，「临期」才用警示色，避免整排按钮都在喊。
			".dshdr-trigger[data-schedule=active]{color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe))}",
			".dshdr-trigger[data-schedule=soon]{color:var(--dsw-alias-state-warn-primary,#d29922);animation:dshdr-sched-breathe 2s ease-in-out infinite}",
			"@keyframes dshdr-sched-breathe{0%,100%{opacity:1}50%{opacity:.7}}",
				".dshdr-trigger svg,.dshdr-btn svg,.dshdr-foot-badge svg{display:block;flex:none;transition:transform .12s}",
			".dshdr-trigger[data-busy=\"1\"] svg,.dshdr-foot-badge[data-busy=\"1\"] svg,.dshdr-btn[data-busy=\"1\"] svg{transform-origin:center;animation:dshdr-spin .9s cubic-bezier(.45,.05,.55,.95) infinite}",
			"@keyframes dshdr-spin{to{transform:rotate(360deg)}}",
			// 减少动效：spin 规则必须留在块内第一个规则（回归断言按此匹配），其余过渡一并停。
			"@media (prefers-reduced-motion:reduce){.dshdr-trigger[data-busy=\"1\"] svg,.dshdr-foot-badge[data-busy=\"1\"] svg,.dshdr-btn[data-busy=\"1\"] svg,.dshdr-spin{animation:none}.dshdr-trigger,.dshdr-trigger[data-phase],.dshdr-trigger[data-header-main],.dshdr-foot-badge[data-phase],.dshdr-header-state[data-tone],.dshdr-hint[data-tone],.dshdr-btn[data-tone],.dshdr-panel-status[data-tone],.dshdr-set-result[data-tone],.dshdr-btn,.dshdr-panel-warn,.dshdr-panel-note,.dshdr-panel-history,.dshdr-set-result{transition:none}.dshdr-panel-warn,.dshdr-panel-note,.dshdr-panel-history{animation:none}.dshdr-trigger:active:not(:disabled),.dshdr-btn:active:not(:disabled),.dshdr-foot-badge:active:not(:disabled){transform:none}}",			"@container (width<=540px){.dshdr-label{display:none}.dshdr-trigger--label{padding:0 6px;height:26px;border-radius:var(--dsw-radius-sm,8px);gap:4px;width:auto}.dshdr-trigger--label .dshdr-label{display:inline;font-size:12px;line-height:18px;white-space:nowrap}}",
			// ── 标题栏状态文字与就地取消（2026-10-27 缺陷 1/2；2026-10-28 修重复）──
			// State is inside the header main button: visible at every width, bounded and truncated.
			".dshdr-header-state{display:inline;font-size:12px;line-height:18px;white-space:nowrap;color:inherit;max-width:120px;overflow:hidden;text-overflow:ellipsis}",
			// 2026-11-23：标题栏不设 min-width —— 用户要求宽度随文案自然变化，别留空白。
			// 2026-12-02 真机：标题栏按钮要和旁边官方「标准模式」那颗对齐 —— 同高 26px、
			// 左右内边距 6px、图标与文字 4px（此前是 28px 高 + 7px + 8px，明显更胖）。
			".dshdr-trigger[data-header-main]{flex-shrink:0;gap:4px;height:26px;min-height:26px;padding:0 6px;box-sizing:border-box}.dshdr-trigger[data-header-main] svg{flex-shrink:0}",
			".dshdr-header-name{display:inline;white-space:nowrap}",
			".dshdr-set-page>.dshdr-set-heading{display:grid;grid-template-columns:minmax(0,1fr) max-content;align-items:center;column-gap:12px}.dshdr-set-page>.dshdr-set-heading>.dshdr-set-title{width:auto;min-width:0}.dshdr-set-heading>[data-settings-restart]{grid-column:2;grid-row:1;justify-self:end;width:auto}",
			".dshdr-trigger[data-header-main][data-phase=confirm],.dshdr-trigger[data-header-main][data-phase=warn]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-trigger[data-header-main][data-request-state=waiting],.dshdr-trigger[data-header-main][data-request-state=countdown],.dshdr-trigger[data-header-main][data-request-state=paused]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
				// 2026-11-17：标题栏按钮进入 warn/confirm 时整体应为危险红（按钮那条规则
				// 已这么定），但里面的状态词 span 有自己的 [data-tone=warn] 橙色，把整块
				// 染成了琥珀色 —— 真机看到的「橙色仍要重启?」就是它。让状态词继承按钮颜色。
				".dshdr-trigger[data-header-main] .dshdr-header-state,.dshdr-trigger[data-header-main] .dshdr-header-name{color:inherit}",
			".dshdr-header-state[data-tone=warn]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-header-state[data-tone=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-header-state[data-tone=ok]{color:var(--dsw-alias-state-success-primary,#3fb950)}",
			// Narrow containers keep the tighter state-text width limit.
			"@container (width<=540px){.dshdr-header-state{display:inline;max-width:84px}}",
			// 2026-12-02：临期文案（「42秒后关闭」）比状态词长，单独放宽，否则又被省略成「42秒后关…」。
			".dshdr-header-state.dshdr-header-imminent{max-width:96px}",
			"@container (width<=540px){.dshdr-header-state.dshdr-header-imminent{max-width:84px}}",
			// 2026-12-22 用户定稿：「悬停变取消」。可取消态（等待/倒计时/已暂停）标题栏只有一个按钮：
			// 平时显示状态（重启等待中 / 5s / 已暂停）；鼠标悬停或键盘聚焦后原地换成「✕ 取消等待」，点击即取消等待。
			// 两套内容叠在同一个格子里（按钮宽度取两者较宽者），悬停时不会缩宽导致指针掉出、来回闪。
			".dshdr-trigger[data-cancel-on-hover=\"1\"]{display:inline-grid;grid-template-columns:auto auto;align-items:center;justify-content:center;column-gap:4px;cursor:pointer}",
			".dshdr-trigger[data-cancel-on-hover=\"1\"]>svg{grid-row:1;grid-column:1}",
			".dshdr-trigger[data-cancel-on-hover=\"1\"]>.dshdr-header-state{grid-row:1;grid-column:2}",
			".dshdr-trigger[data-cancel-on-hover=\"1\"]>svg,.dshdr-trigger[data-cancel-on-hover=\"1\"]>.dshdr-header-state{transition:opacity .12s ease}",
			".dshdr-trigger[data-cancel-on-hover=\"1\"]>.dshdr-hc-cancel{grid-row:1;grid-column:1/span 2;justify-self:center;display:inline-flex;align-items:center;gap:4px;opacity:0;pointer-events:none;white-space:nowrap;transition:opacity .12s ease}",
			// 悬停 / 键盘聚焦：先等 90ms（鼠标只是路过时不会闪一下），再用 120ms 淡入淡出换到「取消等待」；底色 10% 琥珀。
			".dshdr-trigger[data-cancel-on-hover=\"1\"]:hover>svg,.dshdr-trigger[data-cancel-on-hover=\"1\"]:hover>.dshdr-header-state,.dshdr-trigger[data-cancel-on-hover=\"1\"]:focus-visible>svg,.dshdr-trigger[data-cancel-on-hover=\"1\"]:focus-visible>.dshdr-header-state{opacity:0;transition-delay:.09s}",
			".dshdr-trigger[data-cancel-on-hover=\"1\"]:hover>.dshdr-hc-cancel,.dshdr-trigger[data-cancel-on-hover=\"1\"]:focus-visible>.dshdr-hc-cancel{opacity:1;transition-delay:.09s}",
			".dshdr-trigger[data-cancel-on-hover=\"1\"]:hover,.dshdr-trigger[data-cancel-on-hover=\"1\"]:focus-visible{color:var(--dsw-alias-state-warn-primary,#d29922);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 10%,transparent);transition:color .14s ease .09s,background .14s ease .09s}",
			// 首次进入可取消态时的提示：组件挂 data-cancel-peek="1" 约 1.4 秒，先亮「✕ 取消等待」并带底色，再淡回状态词。
			".dshdr-trigger[data-cancel-peek=\"1\"]{color:var(--dsw-alias-state-warn-primary,#d29922);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 10%,transparent)}",
			".dshdr-trigger[data-cancel-peek=\"1\"]>svg,.dshdr-trigger[data-cancel-peek=\"1\"]>.dshdr-header-state{opacity:0}",
			".dshdr-trigger[data-cancel-peek=\"1\"]>.dshdr-hc-cancel{opacity:1}",
			// 取消层文字的字号/行高跟随所在入口按钮继承：标题栏按钮 12px/18px、侧栏底部按钮 14px/22px，
			// 这样「取消等待」和各自入口平时的文字（重启等待中 / 重启应用）一样大，不会在侧栏底部显小。
			".dshdr-hc-cancel-label{font-size:inherit;line-height:inherit;white-space:nowrap}",
			// 取消成功后的 1.5 秒：「✓ 已取消」绿色反馈（store cancelFlash=true；期间按钮不挂 onClick = 防误触冷却）。
			".dshdr-trigger[data-cancel-flash=\"1\"],.dshdr-trigger[data-cancel-flash=\"1\"]:hover{color:var(--dsw-alias-state-success-primary,#3fb950);background:0 0;cursor:default}",
			// 侧栏底部入口同样「悬停变取消」：可取消态显示「重启等待中」，悬停/聚焦换成「✕ 取消等待」。
			".dshdr-foot-badge[data-cancel-on-hover=\"1\"]{color:var(--dsw-alias-state-warn-primary,#d29922);cursor:pointer}",
			".dshdr-foot-badge[data-cancel-on-hover=\"1\"]>.dshdr-hc-cancel{display:none;align-items:center;gap:8px;min-width:0;white-space:nowrap}",
			".dshdr-foot-badge[data-cancel-on-hover=\"1\"]:hover>.dshdr-glyph-wrap,.dshdr-foot-badge[data-cancel-on-hover=\"1\"]:hover>.dshdr-foot-label,.dshdr-foot-badge[data-cancel-on-hover=\"1\"]:focus-visible>.dshdr-glyph-wrap,.dshdr-foot-badge[data-cancel-on-hover=\"1\"]:focus-visible>.dshdr-foot-label{display:none}",
			".dshdr-foot-badge[data-cancel-on-hover=\"1\"]:hover>.dshdr-hc-cancel,.dshdr-foot-badge[data-cancel-on-hover=\"1\"]:focus-visible>.dshdr-hc-cancel{display:inline-flex}",
			".dshdr-foot-badge[data-cancel-on-hover=\"1\"]:hover:not(:disabled),.dshdr-foot-badge[data-cancel-on-hover=\"1\"]:focus-visible{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 10%,transparent);color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-foot[data-rail=\"1\"] .dshdr-foot-badge[data-cancel-on-hover=\"1\"]>.dshdr-hc-cancel .dshdr-hc-cancel-label{display:none}",
			".dshdr-foot-badge[data-cancel-flash=\"1\"],.dshdr-foot-badge[data-cancel-flash=\"1\"]:hover{color:var(--dsw-alias-state-success-primary,#3fb950);background:0 0;cursor:default}",
			// 触屏 / 无 hover 设备：常显「✕ 取消等待」（点一下就是取消）。
			"@media (hover:none){.dshdr-trigger[data-cancel-on-hover=\"1\"]>svg,.dshdr-trigger[data-cancel-on-hover=\"1\"]>.dshdr-header-state{opacity:0}.dshdr-trigger[data-cancel-on-hover=\"1\"]>.dshdr-hc-cancel{opacity:1}}",
			// 减少动效偏好：关掉新加的过渡/延迟（peek 仍然会亮，只是瞬间切换）。
			"@media (prefers-reduced-motion:reduce){.dshdr-trigger[data-cancel-on-hover=\"1\"],.dshdr-trigger[data-cancel-on-hover=\"1\"]>svg,.dshdr-trigger[data-cancel-on-hover=\"1\"]>.dshdr-header-state,.dshdr-trigger[data-cancel-on-hover=\"1\"]>.dshdr-hc-cancel,.dshdr-hc-cancel{transition:none}}",
			// ── 设置页那一行 ─────────────────────────────────────────────────
			".dshdr-row{display:flex;align-items:center;gap:8px;padding:16px 0;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-row-actions{display:flex;align-items:center;gap:8px;flex:none}",
				".dshdr-row-text{display:flex;flex-direction:column;flex:1;gap:4px;min-width:0}",
			".dshdr-row-label{color:var(--dsw-alias-label-primary,inherit);font-size:14px;font-weight:400;line-height:22px}",
				// 2026-11-17（Vibe 提示词要点 C）：段落做排版保护，避免末尾单字孤行。
				".dshdr-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,rgba(140,140,150,1));text-wrap:pretty}",
				".dshdr-row-label,.dshdr-set-label,.dshdr-set-hint{text-wrap:pretty}",
			".dshdr-hint[data-tone=warn]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-hint[data-tone=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-hint[data-tone=ok]{color:var(--dsw-alias-state-success-primary,#3fb950)}",
			// ── 兜底按钮：官方 Button.module.css 的 md + 三种变体 ───────────────
			".dshdr-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:36px;padding:0 14px;border:none;border-radius:var(--dsw-radius-md,12px);cursor:pointer;font:inherit;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary,inherit);background:transparent;transition:color .18s ease,background .18s ease,transform .1s ease}",
			".dshdr-btn:disabled{cursor:not-allowed;opacity:.4}",
			".dshdr-btn:active:not(:disabled){transform:scale(.97)}",
			".dshdr-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,rgba(77,107,254,.75)));outline-offset:2px}",
			".dshdr-btn[data-variant=ghost]:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}",
			".dshdr-btn[data-variant=ghost]:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,rgba(127,127,127,.22))}",
			".dshdr-btn[data-variant=outline]{border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));background:transparent}",
			".dshdr-btn[data-variant=outline]:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}",
			".dshdr-btn[data-variant=primary]{background:var(--dsw-alias-button-primary-fill,rgba(77,107,254,1));color:var(--dsw-alias-label-primary-foreground,#fff)}",
			".dshdr-btn[data-variant=primary]:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,rgba(77,107,254,.85))}",
			".dshdr-btn[data-tone=warn]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-btn[data-tone=done]{color:var(--dsw-alias-state-success-primary,#3fb950)}",
			".dshdr-btn[data-tone=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			// ── 危险操作警示色（2026-10-28，DSH 官方范式）────────────────────
			// 照抄 app.asar 插件卸载确认框的 dangerButton：保留 variant=primary 的
			// 全部尺寸/圆角/内边距，只覆盖两个 CSS 变量让底色变 DSH 标准危险红。
			// 变量随深浅主题自动切换，不硬编码十六进制。
			".dshdr-danger{--dsw-alias-button-primary-fill:var(--dsw-alias-state-error-primary,#ec1313);--dsw-alias-button-primary-hover:var(--dsw-alias-state-error-primary,#ec1313)}",
				// 2026-11-18：outline 变体不吃 primary-fill 变量，确认态要显式标红（真机看到的是灰的）。
				".dshdr-btn[data-variant=outline].dshdr-danger{color:var(--dsw-alias-state-error-primary,#ec1313);border-color:currentColor;box-shadow:none}",
				".dshdr-btn[data-variant=outline].dshdr-danger:hover:not(:disabled){background:rgba(236,19,19,.08)}",
			// ── 左侧边栏底部的动作行 ──
			// 逐字照抄**同一个座位里另外两个占用者**（它们完全一致）：
			//   - 官方插件面板 CordisPanel.module.css 的 .layer / .badge / .rail
			//   - 第三方 dsh-diff-approval 的 PendingPanel.module.css 的 .layer / .badge / .rail
			// 上一轮我改成了「侧栏设置行」的数值 —— 那是**另一个座位**（应用自带的
			// settingsArea，single，插件进不去）的规矩，所以越改越不像同座位的邻居。
			// 这个座位的规矩是：42px 全宽行、radius 12px、padding 0 10px 0 8px、
			// 14px/22px、hover 加 interactive-bg-hover、收起成 rail 时 36×36 圆形。
			".dshdr-foot{box-sizing:border-box;flex:none;align-items:center;width:calc(100% + 4px);height:42px;margin:4px -2px;display:flex;position:relative}",
			".dshdr-foot-badge{position:relative;box-sizing:border-box;width:100%;height:42px;color:var(--dsw-alias-label-primary,inherit);cursor:pointer;background:0 0;border:none;border-radius:12px;align-items:center;gap:8px;padding:0 10px 0 8px;font-family:inherit;font-size:14px;line-height:22px;display:flex;overflow:hidden;transition:color .18s ease,background .18s ease,transform .1s ease}",
			".dshdr-foot-badge:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}",
			".dshdr-foot-badge:active:not(:disabled){transform:scale(.985)}",
			".dshdr-foot-badge:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,rgba(77,107,254,.75)));outline-offset:2px}",
			".dshdr-foot-badge:disabled{color:var(--dsw-alias-label-tertiary,inherit);cursor:default;background:0 0}",
			".dshdr-foot-label{text-overflow:ellipsis;white-space:nowrap;min-width:0;overflow:hidden}",
			// 只给读屏软件的隐藏文本（aria-describedby 的目标）：不能被看见，
			// 否则又变成「提示混进按钮文字」那个 bug 的另一种形态。
			".dshdr-sr-only{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}",
				// 2026-11-18：确认态统一用危险红（与标题栏一致）；橙色只留给「等待/倒计时」这类非危险态。
				".dshdr-foot-badge[data-phase=warn]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			// 2026-11-03 issue #3：侧栏底部的 confirm 态同样补上扬色信号。皮肤把
			// 这一行克隆进账号菜单时，克隆节点带着 data-phase，颜色一并跟过去。
			".dshdr-foot-badge[data-phase=confirm]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-foot-badge[data-phase=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-foot-badge[data-phase=done]{color:var(--dsw-alias-state-success-primary,#3fb950)}",
			".dshdr-foot[data-rail=\"1\"]{width:36px;height:36px;margin:8px 0 10px}",
			".dshdr-foot[data-rail=\"1\"] .dshdr-foot-badge{border-radius:50%;justify-content:center;gap:0;width:36px;height:36px;padding:0}",
			".dshdr-foot[data-rail=\"1\"] .dshdr-foot-label{display:none}",
			// 这个座位（sidebar.footer.action）的容器是 flex 横排，但同座位的条目**都假设
			// 自己独占整行**（`width:calc(100% + 4px)` + `flex:none` —— 官方插件面板和
			// dsh-diff-approval 都是这样）。两个插件同时占用时，后一个会被挤出容器、只露出
			// 一角（2026-10-09 实测：被「待处理改动」挤到右侧且大部分被遮挡）。
			// 让容器允许换行：整行条目各占一行，将来若出现紧凑条目也仍能并排。
			//
			// 但这是**改别人的容器**，所以必须收窄：`:has(.dshdr-foot)` 让它只命中
			// 「真的装着本插件这一行」的那个容器 —— 页面别处若有同名类不会受牵连，
			// 本插件的底部入口关掉时这条规则也自然失效（没有 .dshdr-foot 可匹配）。
			// 万一浏览器不支持 :has()，整条规则会被丢弃，退回「条目挤在一起」，
			// 而不是弄坏别处的布局。
			"[class*=\"footerActions\"]:has(.dshdr-foot){flex-wrap:wrap !important}",
			// ── 主区里的重启面板（点左上角那一条切过来）──
			// 版式照**同座位**的任务看板（[data-dsh-taskboard-view]）：根容器铺满
			// 高度并自带 bg-base，内边距 14/16，标题 16px/700 与右侧状态同一行，
			// 块间距 12，结果用卡片而不是一行灰字。2026-10-20 之前是「32/24 内边距
			// + 560px 窄栏居中 + 无背景」—— 在满高的主区里像一段文字飘在空白中。
			// 2026-12-24：版式对齐 DSH 官方主区页面（插件管理页实测）：顶部 28px + macOS 清障
			// `--dsh-frame-top-clearance`（官方文档：主面板入口页顶部按它下沉，macOS 48px，避免顶进红绿灯）、
			// 左右 `clamp(24px, 4vw, 48px)`、底部 48px；整页滚动在根上。
			// 2026-12-26：Windows 框架已通过 titlebar 推开内容区，而 `--dsh-frame-top-clearance`
			// 在 Windows/部分皮肤下同样非零，无条件叠加会形成双重留白；对齐 dsh-providers-hub，
			// 默认仅留 28px，只在 `[data-platform="darwin"]` 上叠加 macOS 红绿灯清障高度。
			".dshdr-panel{box-sizing:border-box;display:flex;flex-direction:column;gap:12px;width:100%;height:100%;min-height:0;padding:28px clamp(24px,4vw,48px) 48px;background:var(--dsw-alias-bg-base,transparent);color:var(--dsw-alias-label-primary,inherit);font-family:var(--dsw-font-family,inherit);overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch}",
			"[data-platform=\"darwin\"] .dshdr-panel{padding-top:calc(28px + var(--dsh-frame-top-clearance,0px))}",
			// 2026-12-23 issue #9：标题行 + 内容区包成一个整体，宽屏下同为限宽列并水平居中。
			// 2026-12-24：限宽 720 → 960，与 DSH 官方插件管理页的内容列同宽（.V7pFBG_pageBody > * max-width:960px）。
			// 2026-12-24：**不垂直居中** —— 用户反馈「在中间」和 DSH 整体不符；DSH 自己的插件页/设置页都是
			// 顶部对齐、内容不足一屏时下方留白。这里回到 margin:0 auto（只水平居中，纵向从顶部排）。
			".dshdr-panel-inner{box-sizing:border-box;display:flex;flex-direction:column;gap:12px;width:100%;max-width:960px;margin:0 auto;min-width:0}",
			// 滚动条：macOS 的覆盖式滚动条在悬停时才出现，这里给出统一、克制的样式（不占用布局空间，
			// 颜色走官方 token），Windows/Linux 同样显式定义，避免不同平台观感差异。
			".dshdr-panel::-webkit-scrollbar{width:8px;height:8px}",
			".dshdr-panel::-webkit-scrollbar-thumb{background:var(--dsw-alias-border-l3,rgba(127,127,127,.4));border-radius:8px}",
			".dshdr-panel::-webkit-scrollbar-track{background:transparent}",
			// 2026-12-18：宽屏下内容区不再只贴左侧 —— 标题行与内容区同为 720px 上限并居中，与设置页一致。
			".dshdr-panel-header{display:flex;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;gap:12px;flex:none;min-width:0;width:100%;max-width:960px;margin:0 auto;box-sizing:border-box}",
			".dshdr-panel-heading-copy{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1 1 260px}",
			".dshdr-panel-title-row{display:flex;align-items:center;flex-wrap:wrap;gap:10px;min-width:0}",
			".dshdr-panel-top-actions{display:flex;align-items:center;gap:8px;flex:none}",
			".dshdr-panel-title{color:var(--dsw-alias-label-primary,inherit);margin:0;font-size:16px;font-weight:700;line-height:24px;white-space:nowrap}",
			".dshdr-panel-status{display:inline-flex;align-items:center;gap:6px;flex:none;padding:2px 9px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 8%,transparent);color:var(--dsw-alias-label-secondary,inherit);font-size:12px;font-weight:500;line-height:18px}",
			".dshdr-status-dot{display:inline-block;width:6px;height:6px;border-radius:50%;flex:none;background:var(--dsw-alias-label-tertiary,#71717a)}",
			".dshdr-panel-status[data-tone=warn] .dshdr-status-dot{background:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-panel-status[data-tone=ok] .dshdr-status-dot{background:var(--dsw-alias-state-success-primary,#3fb950)}",
			".dshdr-panel-status[data-tone=error] .dshdr-status-dot{background:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-panel-status[data-tone=warn]{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 15%,transparent);color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-panel-status[data-tone=ok]{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#3fb950) 13%,transparent);color:var(--dsw-alias-state-success-primary,#3fb950)}",
			// 2026-12-18：出错时标题旁的状态词要和标题栏一致用错误红（toneOf 对 error 返回 "error"）。
			".dshdr-panel-status[data-tone=error]{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ec1313) 14%,transparent);color:var(--dsw-alias-state-error-primary,#ec1313)}",
			// 2026-12-01：定时临期横幅（面板）与小钟表角标（入口）。
			// 2026-12-02：常驻「待执行」条 —— 平时中性，最后 60 秒变红；按钮右侧排一行。
			".dshdr-pending{display:flex;flex-direction:column;gap:8px;margin:0;padding:12px 14px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));border-left:3px solid var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe));border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,transparent))}",
			".dshdr-pending-main{display:flex;align-items:center;justify-content:space-between;gap:10px 12px;flex-wrap:wrap;width:100%}",
			".dshdr-pending-mode{display:inline-flex;align-items:center;margin-left:8px;padding:0 6px;border-radius:999px;font-size:11px;font-weight:500;line-height:17px;vertical-align:middle;background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 10%,transparent);color:var(--dsw-alias-label-secondary,inherit)}",
			".dshdr-pending-mode[data-force=\"1\"]{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 16%,transparent);color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-pending-more{display:flex;flex-direction:column;gap:6px;padding-top:8px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18))}",
			".dshdr-pending-more-toggle{align-self:flex-start;flex:none;appearance:none;padding:2px 4px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary,inherit);font:inherit;font-size:12px;line-height:18px;cursor:pointer}",
			".dshdr-pending-more-toggle:hover{color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}",
			".dshdr-pending-more-toggle:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-pending-more-list{display:flex;flex-direction:column;gap:4px}",
			".dshdr-pending-more-row{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;font-size:12px;line-height:18px}",
			".dshdr-pending-more-name{color:var(--dsw-alias-label-primary,inherit);font-weight:500;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".dshdr-pending-more-cadence{color:var(--dsw-alias-label-tertiary,inherit);font-size:11px;font-weight:400;flex:none}",
			".dshdr-pending-more-when{margin-left:auto;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums}",
			".dshdr-pending-more-foot{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px 12px}",
			".dshdr-pending-more-hint{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-pending-btns{display:flex;align-items:center;flex-wrap:wrap;gap:6px;flex:none}",
			".dshdr-btn.dshdr-pending-chip{height:28px;min-height:28px;padding:0 8px;font-size:12px;line-height:18px;border-radius:var(--dsw-radius-sm,8px);color:var(--dsw-alias-label-secondary,inherit)}",
			".dshdr-btn.dshdr-pending-chip:hover:not(:disabled){color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-sched-missed{display:flex;align-items:center;gap:6px;margin:0;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));border-left:3px solid var(--dsw-alias-state-warn-primary,#d29922);border-radius:var(--dsw-radius-md,12px);background:transparent;color:var(--dsw-alias-label-secondary,inherit);font-size:12px;line-height:18px}",
			".dshdr-sched-last{margin:0;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
			".dshdr-pending-now{border-left-color:var(--dsw-alias-state-warn-primary,#d29922);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 10%,transparent)}",
			".dshdr-pending-text{display:flex;flex-direction:column;gap:1px;flex:1 1 auto;min-width:0}",
			".dshdr-pending-title{font-size:14px;line-height:20px;color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-pending-now .dshdr-pending-title{color:var(--dsw-alias-state-warn-primary,#d29922);font-weight:600;font-size:14px;font-variant-numeric:tabular-nums}",
			".dshdr-pending-note{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-pending-postpone,.dshdr-pending-cancel{flex:0 0 auto}",
			".dshdr-header-imminent{color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-glyph-wrap{position:relative;display:inline-flex;align-items:center;justify-content:center;flex:none}",
			".dshdr-sched-dot{position:absolute;top:-1px;right:-3px;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe));box-shadow:0 0 0 1.5px var(--dsw-alias-bg-layer-2,#2b3a52);pointer-events:none;opacity:.9}",
			".dshdr-sched-dot[data-soon=\"1\"]{background:var(--dsw-alias-state-warn-primary,#d29922);animation:dshdr-sched-pulse 1.6s ease-in-out infinite}",
			"@keyframes dshdr-sched-pulse{0%,100%{opacity:1}50%{opacity:.45}}",
			"@media (prefers-reduced-motion:reduce){.dshdr-sched-dot[data-soon=\"1\"],.dshdr-trigger[data-schedule=soon]{animation:none}}",
			// 2026-12-18：面板内容区可滚动 —— 宿主主区是固定高度的 overflow:hidden 容器，此前面板 body 没有 overflow，
			// 同时出现待执行条 + 诊断 + 历史卡片时下半截会被直接裁掉。滚动放在 body 上，标题行保持不动。
			".dshdr-panel-body{display:flex;flex-direction:column;gap:12px;min-width:0;min-height:0;width:100%;box-sizing:border-box}",
			".dshdr-panel-stages{margin:0;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}",
			".dshdr-panel-desc{color:var(--dsw-alias-label-secondary,inherit);margin:0;font-size:14px;line-height:22px}",
			".dshdr-panel-warn{box-sizing:border-box;margin:0;padding:12px 14px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));border-left:3px solid var(--dsw-alias-state-warn-primary,#d29922);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,transparent));color:var(--dsw-alias-state-warn-primary,#d29922);font-size:12px;line-height:18px}",
			".dshdr-panel-warn-bar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px 12px}",
			".dshdr-panel-warn-copy{display:flex;flex-direction:column;gap:6px;flex:1 1 240px;min-width:0}",
			".dshdr-panel-warn-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px;flex:none}",
			// 已读诊断：只有边框与次级文字，不给告警色 —— 它是证据，不是待办。
			".dshdr-panel-history{box-sizing:border-box;margin:0;padding:12px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));border-radius:var(--dsw-radius-md,12px);background:transparent;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px;opacity:.9}",
			".dshdr-panel-history strong{font-weight:400}",
				".dshdr-notice-latest{color:var(--dsw-alias-label-tertiary,inherit);font-weight:400}",
				// 2026-11-20：标题行用 flex 让按钮靠右，原生 marker 在 flex 下不显示，所以自己画三角。
				".dshdr-notice-summary{display:flex;align-items:center;gap:12px;cursor:pointer;list-style:none}",
				".dshdr-notice-summary::-webkit-details-marker{display:none}",
				".dshdr-notice-summary::before{content:'\\25B6';font-size:9px;line-height:1;flex:none;transition:transform .15s}",
				"details[open]>.dshdr-notice-summary::before{transform:rotate(90deg)}",
				".dshdr-notice-clear{margin-left:auto;height:26px;padding:0 10px;font-size:12px;flex:none}",
				".dshdr-notice-summary>.dshdr-notice-latest{margin-left:4px}",
				// 未读卡片：结论与「标记已读」同一行，说明用小字，详情可折叠。
				".dshdr-notice-head{display:flex;align-items:center;gap:8px}",
				".dshdr-notice-title{flex:1;min-width:0;font-weight:400}",
				".dshdr-notice-act{height:24px;padding:0 9px;font-size:12px;flex:none}",
				".dshdr-notice-note{margin:4px 0 2px;font-size:12px;line-height:18px;opacity:.85}",
				".dshdr-notice-detail>summary{cursor:pointer;font-size:12px;line-height:18px}",
				// 未读区总说明：一次说清，避免每条卡片重复同一句。
				".dshdr-notice-lead{margin:0 0 6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit)}",
				// 已读折叠标题里的摘要过长，截断，别把清空按钮挤走。
				".dshdr-notice-count{flex:none;white-space:nowrap}",
				".dshdr-notice-latest{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}",
				"details[open]>.dshdr-notice-detail>p.dshdr-notice-note:first-of-type{margin-top:6px}",
			".dshdr-panel-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
				// 主按钮尺寸（2026-11-27 第三轮定稿，方案 C）：
				// 固定 100px、两态同宽 —— 点一下不会把旁边的「刷新状态」推走。
				// 148 → 124 → 去掉最小宽度（会跳）→ 100。
				// 2026-11-29 改口：当时靠把文案缩成「确认？」来凑 100px，用户要求两处同字，
				// 于是改由收内边距 + 间隙腾地方，文案本身不再缩。
			// 100px 里要装下「图标 16 + 间隙 + 确认重启？(4 汉字 + 全角问号 = 70)」。官方按钮
			// 字号 14px、默认 gap 4px、默认内边距 0 14px：14 的内边距直接吃掉 28px，必然挤。
			// 内边距收到 4、间隙收到 2 → 可用 92px、内容 88px，留 4px 余量。
			// 2026-12-25：主按钮放宽至 112px / 5px 间距 —— 日常态「↻ 重启」舒展，确认态「确认重启？」同宽不跳。
			".dshdr-main-btn{box-sizing:border-box;width:112px;padding-left:10px;padding-right:10px;gap:5px;justify-content:center;white-space:nowrap}",
			".dshdr-panel-note{box-sizing:border-box;margin:0;padding:12px 14px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,transparent));color:var(--dsw-alias-label-secondary,inherit);font-size:12px;line-height:18px}",
			".dshdr-panel-note-bar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 12px}",
			".dshdr-panel-note-copy{display:flex;flex-direction:column;gap:4px;flex:1 1 240px;min-width:0}",
			// 2026-12-18 晚：守卫提示里可点击的会话名 / 重启后的「被打断清单」。
			".dshdr-session-links{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-session-link{appearance:none;border:0;background:transparent;padding:0;margin:0;font:inherit;color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe));cursor:pointer;text-decoration:underline;text-underline-offset:2px}",
			".dshdr-session-link:hover{text-decoration-thickness:2px}",
			".dshdr-session-link:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,rgba(77,107,254,.75)));outline-offset:2px;border-radius:2px}",
			".dshdr-interrupted{box-sizing:border-box;display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin:0;padding:12px 14px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));border-left:3px solid var(--dsw-alias-state-warn-primary,#d29922);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,transparent));color:var(--dsw-alias-label-secondary,inherit);font-size:12px;line-height:18px}",
			".dshdr-interrupted-body{display:flex;flex-direction:column;gap:6px;flex:1 1 auto;min-width:0}",
			".dshdr-interrupted p{margin:0}",
			".dshdr-interrupted-names{display:flex;flex-wrap:wrap;gap:4px 10px;align-items:baseline}",
			".dshdr-interrupted-note{opacity:.85}",
			".dshdr-btn.dshdr-interrupted-dismiss{height:26px;min-height:26px;padding:0 10px;font-size:12px;line-height:18px;border-radius:var(--dsw-radius-sm,8px);color:var(--dsw-alias-label-secondary,inherit);flex:none}",
			// ── 插件自己的设置分区（开关页）──
			".dshdr-set-page{box-sizing:border-box;display:flex;flex-direction:column;gap:20px;width:100%;max-width:720px;margin:0 auto;padding:8px 0}",
			"[class*=\"options\"]:not([class*=\"dshdr-\"]):has(.dshdr-set-page){scrollbar-gutter:stable}",
			".dshdr-set-head{display:flex;flex-direction:column;gap:6px}",
			".dshdr-set-title-wrap{display:flex;align-items:baseline;flex-wrap:wrap;gap:8px;min-width:0}",
			".dshdr-set-title{color:var(--dsw-alias-label-primary,inherit);margin:0;font-size:18px;font-weight:500;line-height:28px}",
			".dshdr-set-heading{display:grid;grid-template-columns:minmax(0,1fr) max-content;align-items:center;column-gap:12px;margin:0}.dshdr-set-heading .dshdr-set-title{margin:0}.dshdr-set-heading .dshdr-btn{height:28px;min-height:28px;padding:0 10px;gap:5px;font-size:12px;line-height:18px;border-radius:var(--dsw-radius-sm,8px)}",
			".dshdr-set-tabs{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));padding:2px;border-radius:calc(var(--dsw-radius-md,12px) + 2px);background:var(--dsw-alias-bg-module-platform,rgba(127,127,127,.12))}",
			".dshdr-set-tab{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:30px;padding:0 12px;border:.5px solid transparent;border-radius:var(--dsw-radius-md,10px);background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:14px;line-height:20px;cursor:pointer;white-space:nowrap;transition:color .14s ease,background .14s ease}",
			".dshdr-set-tab:hover{color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-set-tab[aria-selected=\"true\"]{background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-base,transparent));border-color:var(--dsw-alias-border-l3,rgba(127,127,127,.3));color:var(--dsw-alias-label-primary,inherit);font-weight:500}",
			".dshdr-set-tab:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:-2px}",
			".dshdr-tab-label{position:relative;display:inline-flex;align-items:center;line-height:20px}",
			".dshdr-tab-dot{position:absolute;left:calc(100% + 6px);top:50%;transform:translateY(-50%);width:6px;height:6px;border-radius:50%;pointer-events:none;background:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe))}",
			".dshdr-tab-dot[data-tone=\"warn\"]{background:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-tab-panel{display:flex;flex-direction:column;gap:24px;min-width:0}",
			".dshdr-tab-panel[hidden]{display:none}",
			".dshdr-set-group{display:flex;flex-direction:column;gap:8px;min-width:0}",
			".dshdr-set-group-head{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:4px 12px;min-width:0}",
			".dshdr-set-group-hint{margin:0;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
			".dshdr-set-card{display:flex;flex-direction:column;min-width:0;padding:0 16px;border:.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2,rgba(127,127,127,.2)));border-radius:var(--dsw-radius-xl,16px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-3,transparent))}",
			".dshdr-set-card>.dshdr-set-row:last-child,.dshdr-set-card>.dshdr-health-fold:last-child,.dshdr-set-card>.dshdr-form:last-child>.dshdr-field:last-child{border-bottom:0}",
			".dshdr-set-card>.dshdr-form:not(:last-child){border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-health-fold{border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));padding:12px 0}.dshdr-health-summary{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}.dshdr-health-summary[data-tone=warn]{color:var(--dsw-alias-state-warn-primary,#d29922)}.dshdr-health-summary[data-tone=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}.dshdr-health-fold .dshdr-set-text{gap:4px}.dshdr-health-fold .dshdr-set-subtitle{margin:0}",
			".dshdr-set-diag{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:16px;width:100%}",
			".dshdr-set-diagtext{width:100%;box-sizing:border-box;margin:0;padding:8px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));border-radius:var(--dsw-radius-sm,8px);background:transparent;color:inherit;font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Consolas,monospace);font-size:12px;line-height:18px;resize:vertical}",
			".dshdr-set-version{margin:0;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}",
			".dshdr-set-desc{color:var(--dsw-alias-label-tertiary,inherit);margin:0;font-size:12px;line-height:18px;text-wrap:pretty}",
			".dshdr-set-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 0;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-set-row.dshdr-set-diagrow{flex-direction:column;align-items:stretch;gap:10px}",
			".dshdr-set-row.dshdr-set-row-wrap{flex-direction:column;align-items:stretch;gap:10px}",
			".dshdr-set-row-main{display:flex;align-items:center;justify-content:space-between;gap:16px;min-width:0}",
			// 2026-12-08：「重启面板（侧栏顶部）」行内小按钮（关掉入口后的面板入口），与开关同行右侧对齐。
			".dshdr-btn.dshdr-set-linkbtn{height:28px;min-height:28px;padding:0 10px;font-size:12px;line-height:18px;border-radius:var(--dsw-radius-sm,8px);color:var(--dsw-alias-label-secondary,inherit);white-space:nowrap}",
			".dshdr-btn.dshdr-set-linkbtn:hover{color:var(--dsw-alias-label-primary,inherit);border-color:var(--dsw-alias-border-l3,rgba(127,127,127,.45))}",
			".dshdr-btn.dshdr-set-linkbtn[data-off=\"1\"]{color:var(--dsw-alias-state-warn-primary,#d29922);border-color:var(--dsw-alias-state-warn-primary,rgba(210,153,34,.55))}",
			".dshdr-btn.dshdr-set-diagbtn{height:28px;min-height:28px;padding:0 10px;font-size:12px;line-height:18px;border-radius:var(--dsw-radius-sm,8px);color:var(--dsw-alias-label-secondary,inherit);white-space:nowrap}",
			".dshdr-btn.dshdr-set-diagbtn:hover{color:var(--dsw-alias-label-primary,inherit);border-color:var(--dsw-alias-border-l3,rgba(127,127,127,.45))}",
			".dshdr-set-linknote{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
			".dshdr-set-linknote[data-tone=warn]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
			// 2026-12-08：跳不过去时就地展开的面板容器（与卡片同宽）。
			".dshdr-set-inline-panel{margin:0;padding:12px 14px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.04))}",
			".dshdr-set-text{display:flex;flex-direction:column;flex:1;gap:4px;min-width:0}",
			".dshdr-set-label{color:var(--dsw-alias-label-primary,inherit);font-size:14px;font-weight:400;line-height:22px}",
			".dshdr-set-hint{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
			".dshdr-set-hint[data-tone=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-set-subtitle{color:var(--dsw-alias-label-secondary,inherit);margin:0;font-size:12px;font-weight:600;line-height:18px}",
			".dshdr-set-actions{display:flex;align-items:center;gap:8px;flex:none}",
			// ── 2026-12-25：方向 C 表单行 —— 含值行对齐固定列；纯开关行撑满剩余宽度 ──
			".dshdr-form{display:flex;flex-direction:column}",
			".dshdr-field{display:grid;grid-template-columns:minmax(0,1fr) 120px 60px 36px;align-items:center;column-gap:10px;min-height:50px;padding:12px 0;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-field-nosw{grid-template-columns:minmax(0,1fr) 120px 60px}",
			".dshdr-field-toggle{display:flex;align-items:center;justify-content:space-between;gap:16px}",
			".dshdr-field:last-child{border-bottom:0}",
			".dshdr-field-copy{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1 1 auto}",
			".dshdr-field-label{display:block;min-width:0;color:var(--dsw-alias-label-primary,inherit);font-size:14px;font-weight:400;line-height:22px;white-space:nowrap}",
			".dshdr-field-control{display:flex;align-items:center;justify-content:flex-end;gap:8px;min-width:0}",
			".dshdr-field-value-col{display:flex;flex-direction:column;align-items:flex-end;gap:2px;min-width:0}",
			".dshdr-field-value-wrap{display:flex;align-items:center;justify-content:flex-end;gap:8px;min-width:0}",
			".dshdr-field-next{grid-column:1/-1;margin:4px 0 0;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
			// 2026-12-28：间隔重启被顺延后的说明 + 「恢复原计划」按钮。
			".dshdr-interval-deferred{display:flex;align-items:center;flex-wrap:wrap;gap:6px;color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-interval-reset{border:0;padding:0;background:transparent;color:var(--dsw-alias-brand-primary,#4d6bfe);font:inherit;font-size:12px;line-height:18px;cursor:pointer;text-decoration:underline;text-underline-offset:2px}",
			".dshdr-interval-reset:disabled{opacity:.45;cursor:not-allowed}",
			".dshdr-interval-reset:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-field-next[data-soon=\"1\"]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-field-warn{grid-column:1/-1;margin:2px 0 0;color:var(--dsw-alias-state-warn-primary,#d29922);font-size:12px;line-height:18px}",
			".dshdr-field-value{min-width:0;color:var(--dsw-alias-label-primary,inherit);font-size:14px;font-weight:500;line-height:22px;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
			".dshdr-field-chip{display:inline-flex;align-items:center;box-sizing:border-box;min-height:28px;padding:2px 10px;border-radius:var(--dsw-radius-sm,8px);background:rgba(77,107,254,.14);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 14%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe);font-size:14px;font-weight:600;line-height:20px;letter-spacing:.01em}",
			".dshdr-field-chip[data-kind=shutdown]{background:rgba(210,153,34,.14);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 15%,transparent);color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-field-chip[data-paused=\"1\"]{background:transparent;border:0;padding:0;color:var(--dsw-alias-label-tertiary,inherit);font-weight:500}",
			".dshdr-field-value[data-paused=\"1\"]{color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-field-actions{display:flex;align-items:center;justify-content:flex-end;min-width:0}",
			".dshdr-field-switch{display:flex;align-items:center;justify-content:flex-end;min-width:0;flex:none}",
			".dshdr-field-edit{min-height:28px;padding:2px 6px;border:0;background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap}",
			".dshdr-field-edit:hover{color:var(--dsw-alias-brand-primary,#4d6bfe);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));border-radius:var(--dsw-radius-sm,8px)}",
			".dshdr-field-edit:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-field-edit-actions{display:flex;align-items:center;gap:4px}",
			".dshdr-field-icon{box-sizing:border-box;width:28px;height:30px;padding:0;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:15px;line-height:1;cursor:pointer;transition:background-color .14s ease,border-color .14s ease,color .14s ease}",
			".dshdr-field-icon[data-action=save]:not(:disabled){color:var(--dsw-alias-brand-primary,#4d6bfe);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 45%,transparent);font-weight:600}",
			".dshdr-field-icon[data-action=save]:disabled{color:var(--dsw-alias-label-tertiary,inherit);opacity:.45}",
			".dshdr-field-icon:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}",
			".dshdr-field-icon:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4d6bfe));outline-offset:2px}",
			".dshdr-field-icon:disabled{opacity:.45;cursor:not-allowed}",
			".dshdr-field-saved{color:var(--dsw-alias-state-success-primary,#3fb950);font-size:12px;white-space:nowrap}",
			".dshdr-field-error{grid-column:1/-1;margin:6px 0 0}",
			".dshdr-field-input{box-sizing:border-box;width:100%;max-width:120px;height:30px;padding:0 10px;font:inherit;font-size:14px;line-height:1.5;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-bg-layer-3,transparent);border:.5px solid var(--dsw-alias-border-l4,rgba(127,127,127,.55));border-radius:var(--dsw-radius-md,8px);-moz-appearance:textfield;appearance:textfield}",
			".dshdr-field-input::-webkit-inner-spin-button,.dshdr-field-input::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}",
			".dshdr-field-input:hover:not(:disabled){border-color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-field-input:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#4d6bfe);box-shadow:0 0 0 2.5px color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 22%,transparent)}",
			".dshdr-field-input:disabled{opacity:.55;cursor:not-allowed}",
			".dshdr-field-inline{position:relative;display:flex;align-items:center;width:120px;max-width:120px;min-width:0}",
			".dshdr-field-inline .dshdr-field-input{width:100%;max-width:none;padding:0 28px 0 10px}",
			".dshdr-field-inline[data-unit=\"hours\"] .dshdr-field-input{padding-right:48px}",
			".dshdr-field-inline[data-unit=\"hours\"] input{text-align:center}",
			".dshdr-field-unit{position:absolute;right:10px;pointer-events:none;user-select:none;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:1}",
			".dshdr-sched-summary{margin:12px 0 2px;padding:8px 12px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));border-radius:var(--dsw-radius-md,10px);background:color-mix(in srgb,var(--dsw-alias-label-primary,#fff) 5%,transparent);color:var(--dsw-alias-label-secondary,inherit);font-size:12px;line-height:18px;text-wrap:pretty}",
			".dshdr-sched-summary[data-tone=\"warn\"]{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 28%,transparent);border-left:3px solid var(--dsw-alias-state-warn-primary,#d29922);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 10%,transparent);color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-field-hint{margin:0;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px;text-wrap:pretty}",
			".dshdr-field-hint[data-tone=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-form .dshdr-time-trigger,.dshdr-plan-editor .dshdr-time-trigger{height:30px;min-height:30px;width:120px;max-width:120px;padding:0 10px;background:transparent;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));border-radius:var(--dsw-radius-md,8px)}",
			".dshdr-form .dshdr-time-trigger:hover:not(:disabled),.dshdr-plan-editor .dshdr-time-trigger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));border-color:var(--dsw-alias-label-tertiary,inherit)}",
						
			// 2026-12-01：定时那几行里的动作控件（包括「允许强制执行」的开关）统一进第三列并右对齐，
			// 与「保存」按钮同一条右缘 —— 第二列是 max-content，按列宽对齐会每行都不同。
						".dshdr-set-row>label{display:flex;align-items:center;flex-wrap:wrap;gap:12px;flex:1;font-size:14px;line-height:22px}",
			// ── 重启行为两行（2026-11-09 样式微调）：卡片底、加大留白、数字加重、按钮实心 ──
			// 只改外观，不动结构：仍是「标签 + 数字框 + 保存」一行。
			// 2026-11-13 统一：所有设置项都走同一种行骨架（左文本 / 右控件 / 细分隔线），
// 不再给「重启行为」单独做卡片 —— 那正是看着不统一的原因。
// 2026-11-22：这两行的 label 长短不同，flex 下输入框会各自起步、看起来没对齐。
			// 改成网格：label 占剩余、输入框固定 88、按钮贴右，三列严格对齐。
			// 2026-11-27 真机反馈：「定时重启：每隔」那一行的「小时」被挤成两行（第二列写死 88px，
			// 88 的输入框 + 6 的间距 + 「小时」放不下）。列宽改 max-content，三行仍共用一个模板，
			// 左边缘照旧对齐，输入框自身宽度不变。
																					// 2026-11-27：定时那三行。时间框比数字框宽（HH:MM 要五个字符），
			// 「数字 + 小时」作为一组占同一列，保证三行的控件左边缘对齐。
			// 2026-11-27：时间改成两个原生 select（时/分），沿用数字框外观。
			// 只去掉浏览器给 select 的默认渲染（箭头自己画），尺寸与数字输入框一致。
			// 2026-11-30 第三轮：时间选择改成「一个触发器 + 一块自绘面板」。
			// 触发器沿用数字输入框的尺寸/边框（36px 高、8px 圆角），面板用插件卡片那套
			// token（layer-2 底 + border-l2 + radius-md + 阴影），所以看起来是应用自己的一部分，
			// 而不是系统弹出的白底长列表。
			".dshdr-time-trigger{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:space-between;gap:6px;width:104px;min-height:36px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-base,transparent);color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:14px;font-variant-numeric:tabular-nums;cursor:pointer}",
			".dshdr-time-trigger:hover:not(:disabled){border-color:var(--dsw-alias-border-l4,rgba(127,127,127,.55))}",
			".dshdr-time-trigger:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-time-trigger:disabled{cursor:not-allowed;opacity:.55}",
			".dshdr-time-trigger[aria-expanded=\"true\"]{border-color:var(--dsw-alias-brand-primary,#4d6bfe);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 20%,transparent)}",
			".dshdr-time-value{min-width:46px;text-align:left}",
			".dshdr-time-caret{color:var(--dsw-alias-label-tertiary,inherit);font-size:10px;line-height:1}",
			// 面板用 fixed 挂到触发器下方：设置弹窗本身可滚动，absolute 会被它的边缘裁掉。
			// 2026-12-01 真机：面板是半透明的，能透过它看到下面的「定时关闭」「允许强制执行」文字。
			// `--dsw-alias-bg-layer-2` 是**半透明叠层**（官方用它时下面还垫了一层不透明的 bg-base，
			// 见 MenuSurface 的 backing + material 两层结构）。这里照同样的做法：bg-base 铺底，
			// 再把 layer-2 叠上去 —— 无论 layer-2 是纯色还是 rgba，结果都是不透明的。
			"@keyframes dshdr-pop-in{0%{opacity:0;transform:translateY(-4px) scale(.96)}100%{opacity:1;transform:translateY(0) scale(1)}}",
			".dshdr-time-panel{position:fixed;z-index:1080;display:flex;flex-direction:column;gap:0;width:180px;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;box-sizing:border-box;padding:8px;border:.5px solid color-mix(in srgb,var(--dsw-alias-label-primary,#fff) 16%,transparent);border-radius:var(--dsw-radius-md,14px);background-color:var(--dsw-alias-bg-base,#14161b);background-image:linear-gradient(var(--dsw-alias-bg-layer-2,rgba(255,255,255,.05)),var(--dsw-alias-bg-layer-2,rgba(255,255,255,.05)));backdrop-filter:blur(20px) saturate(140%);-webkit-backdrop-filter:blur(20px) saturate(140%);box-shadow:inset 0 1px 0 rgba(255,255,255,.08),0 14px 36px -10px rgba(0,0,0,.36),0 3px 10px rgba(0,0,0,.18);transform-origin:top center;animation:dshdr-pop-in .18s cubic-bezier(.22,1.15,.36,1) both}",
			// 两列等分面板宽度；分隔线画在第二列左边（gap 归零，用内边距留白）。
			".dshdr-time-columns{display:flex;gap:0}",
			".dshdr-time-col{display:flex;flex-direction:column;gap:4px;flex:1 1 0;min-width:0;padding:0 4px}",
			".dshdr-time-col+.dshdr-time-col{border-left:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-time-col-title{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px;text-align:center}",
			// 两列各自滚动、最高 180px —— 24 小时 / 60 分钟都不会把面板撑出弹窗。
			// 2026-12-01 真机：两列的选中块不在同一条水平线上（分钟 00 贴顶、小时 12 居中，差 135px）。
			// 原因：各列都把选中项滚到中间，但 00 是第 0 项，滚到中间需要负值被 clamp 成 0。
			// 上下各留 (180-行高)/2 = 76px 后，任意项都能居中，两列的选中项永远对齐。
			".dshdr-time-col-list{box-sizing:border-box;display:flex;flex-direction:column;gap:2px;height:180px;max-height:180px;overflow-y:auto;overscroll-behavior:contain;padding:4px 2px;scrollbar-width:thin;scrollbar-color:transparent transparent}",
			".dshdr-time-col-list[data-has-selection=\"1\"]{padding:75px 2px}",
			".dshdr-time-col-list:hover{scrollbar-color:var(--dsw-alias-border-l3,rgba(127,127,127,.4)) transparent}",
			// 默认滚动条压着数字，改成细条、只在悬停时明显。
			".dshdr-time-col-list::-webkit-scrollbar{width:4px}",
			".dshdr-time-col-list::-webkit-scrollbar-thumb{background:transparent;border-radius:2px}",
			".dshdr-time-col-list:hover::-webkit-scrollbar-thumb{background:var(--dsw-alias-border-l3,rgba(127,127,127,.4))}",
			".dshdr-time-col-list::-webkit-scrollbar-track{background:transparent}",
			".dshdr-time-opt{box-sizing:border-box;width:100%;min-height:30px;padding:2px 8px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:14px;font-variant-numeric:tabular-nums;text-align:center;cursor:pointer}",
			".dshdr-time-opt:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}",
			// 注意引号：`[data-selected=\"1\"]` 里的 1 不是合法标识符，整条会被丢弃（同 11-29 那次）。
			// 2026-12-01 用户选 A（照 antd）：选中不再整块实心品牌蓝，改浅品牌底 + 品牌字 + 600。
			// 实心蓝在 25 行里只有 2 行被选中，对比过重，也是「看着不对劲」的一部分。
			// 品牌色的浅底没有现成 token，用 color-mix 兑 14% 透明度；老内核走上一行 rgba 兜底。
			".dshdr-time-opt[data-selected=\"1\"]{background:rgba(77,107,254,.14);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 14%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe);font-weight:600}",
			".dshdr-time-input-row{padding:0 0 5px;margin-bottom:5px;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-time-input,.dshdr-date-input{box-sizing:border-box;width:100%;height:28px;padding:0 8px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px;font-variant-numeric:tabular-nums;text-align:center}",
			".dshdr-time-input:focus,.dshdr-date-input:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#4d6bfe);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 22%,transparent)}",
			".dshdr-time-input[aria-invalid=\"true\"],.dshdr-date-input[aria-invalid=\"true\"]{border-color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-time-presets{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:3px;padding:0 0 5px;margin-bottom:4px;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-time-preset{box-sizing:border-box;min-height:24px;padding:2px 6px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.22));border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:12px;line-height:16px;font-variant-numeric:tabular-nums;cursor:pointer}",
			".dshdr-time-preset:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-time-preset[data-selected=\"1\"]{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 14%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 40%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe);font-weight:600}",
			".dshdr-time-footer{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:6px;padding-top:6px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-time-clear,.dshdr-time-done{box-sizing:border-box;min-height:28px;padding:4px 8px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap}",
			".dshdr-time-clear{flex:none;color:var(--dsw-alias-label-secondary,inherit)}",
			".dshdr-time-clear:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-time-done{flex:1 1 0;color:var(--dsw-alias-brand-primary,#4d6bfe);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 12%,transparent);font-weight:600}",
			".dshdr-time-done:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 20%,transparent)}",
			// ── 认证 Cookie 健康：一屏三层（用量 / 事实 / 选项），2026-11-10 重排 ──
			".dshdr-health-title{font-size:14px;font-weight:400;line-height:22px;color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-health-head{appearance:none;width:100%;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:0;border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;border-radius:var(--dsw-radius-sm,8px)}",
			".dshdr-health-head:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:2px}",
			".dshdr-health-meta{display:flex;flex-direction:column;gap:4px;flex:1 1 auto;min-width:0}",
			".dshdr-health-title-row{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0}",
			".dshdr-health-tail{margin-left:auto;display:inline-flex;align-items:center;gap:8px;flex:none}",
			".dshdr-health-tail .dshdr-health-summary{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}",
			".dshdr-health-chevron{display:inline-flex;align-items:center;justify-content:flex-end;width:12px;height:16px;margin-right:-2px;color:var(--dsw-alias-label-tertiary,inherit);flex:none;transition:color .14s ease}",
			".dshdr-health-head:hover .dshdr-health-chevron{color:var(--dsw-alias-label-primary,inherit)}",
				// 2026-11-27：重启历史明细。四列网格对齐，数字用等宽字形避免跳动。
				// 2026-11-27 第三轮：历史卡片搬进面板（面板下半屏本来是空的）。
				// 与面板里别的块同一套卡片语言：细边框 + layer-2 底 + 12 圆角。
				".dshdr-panel-history-card{box-sizing:border-box;display:flex;flex-direction:column;gap:0;min-height:0;margin-top:0;padding:0;border:.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2,rgba(127,127,127,.2)));border-radius:var(--dsw-radius-xl,16px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,transparent));overflow:hidden}",
				".dshdr-history-card-head{display:flex;align-items:baseline;justify-content:space-between;gap:6px 12px;flex-wrap:wrap;min-width:0;padding:14px 20px;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18))}",
				".dshdr-history-card-title{color:var(--dsw-alias-label-primary,inherit);margin:0;font-size:14px;font-weight:600;line-height:22px}",
				".dshdr-history-card-summary{margin-left:auto;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}",
				".dshdr-history-open-btn{appearance:none;box-sizing:border-box;min-height:26px;padding:0 9px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.3));border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap;flex:none}",
				".dshdr-history-open-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));color:var(--dsw-alias-label-primary,inherit)}",
				".dshdr-history-open-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
				".dshdr-history-set-card{display:flex;flex-direction:column;gap:0}",
				".dshdr-history-preview{display:flex;flex-direction:column;gap:4px;margin-top:8px;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18));border-radius:var(--dsw-radius-md,10px);background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 4%,transparent)}",
				".dshdr-history-preview-title{margin:0 0 2px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,inherit)}",
				".dshdr-history-preview-row{display:flex;align-items:center;gap:8px;font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}",
				".dshdr-history-preview-at{color:var(--dsw-alias-label-primary,inherit);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
				".dshdr-history-preview-dur{margin-left:auto;color:var(--dsw-alias-label-secondary,inherit);flex:none}",
				".dshdr-history-preview-res{color:var(--dsw-alias-label-tertiary,inherit);flex:none;display:inline-flex;align-items:center;gap:4px}",
				".dshdr-history-insight{display:grid;grid-template-columns:minmax(0,7fr) minmax(0,5fr);border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18))}",
				".dshdr-history-insight[data-single=\"1\"]{grid-template-columns:minmax(0,1fr)}",
				".dshdr-history-insight>*+*{border-left:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18))}",
				".dshdr-detail-pane{display:flex;flex-direction:column;justify-content:space-between;gap:12px;padding:16px 20px;min-width:0}",
				".dshdr-detail-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}",
				".dshdr-detail-meta{display:flex;flex-direction:column;gap:2px;min-width:0}",
				".dshdr-detail-when-row{display:flex;align-items:center;gap:6px;min-width:0}",
				".dshdr-detail-when{font-size:12px;font-weight:600;line-height:18px;color:var(--dsw-alias-label-primary,inherit);font-variant-numeric:tabular-nums}",
				".dshdr-detail-badge{display:inline-flex;align-items:center;padding:0 6px;border-radius:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,inherit);background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 7%,transparent);border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
				".dshdr-detail-sub{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums}",
				".dshdr-detail-empty{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit)}",
				".dshdr-detail-note{margin:0;padding:8px 10px;border-radius:8px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,inherit);background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 5%,transparent)}",
				".dshdr-detail-minor{white-space:nowrap}",
				".dshdr-history-note{margin:0;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
				".dshdr-history-footer{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 12px;padding:12px 20px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18));background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 3%,transparent)}",
				".dshdr-history-footer-copy{display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;flex:1 1 240px;min-width:0}",
				".dshdr-stage-head{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:4px 12px}",
				".dshdr-stage-bottleneck{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,inherit);font-variant-numeric:tabular-nums}",
				".dshdr-stage-total{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums;cursor:help;white-space:nowrap;flex:none}",
				".dshdr-stage-bar{display:flex;width:100%;height:10px;border-radius:999px;overflow:hidden;gap:2px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 10%,transparent)}",
				".dshdr-stage-seg{display:block;height:100%;transition:flex-grow .24s ease}",
				".dshdr-stage-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}",
				".dshdr-stage-tile{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:7px 10px;border-radius:9px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 4%,transparent);border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.16));font-size:12px;line-height:18px;font-variant-numeric:tabular-nums;min-width:0}",
				".dshdr-stage-tile-name{display:inline-flex;align-items:center;gap:6px;color:var(--dsw-alias-label-secondary,inherit);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
				".dshdr-stage-tile-val{display:inline-flex;align-items:baseline;gap:4px;color:var(--dsw-alias-label-primary,inherit);font-weight:600;flex:none}",
				".dshdr-stage-tile-pct{color:var(--dsw-alias-label-tertiary,inherit);font-weight:400}",
				".dshdr-stage-dot{display:inline-block;width:7px;height:7px;border-radius:50%;flex:none}",
				".dshdr-trend-pane{display:flex;flex-direction:column;justify-content:space-between;gap:12px;padding:16px 20px;min-width:0}",
				".dshdr-trend-head{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:4px 10px}",
				".dshdr-trend-label-wrap{display:inline-flex;align-items:baseline;gap:8px;flex:none}",
				".dshdr-trend-label{flex:none;color:var(--dsw-alias-label-primary,inherit);font-size:12px;font-weight:600;line-height:18px}",
				".dshdr-trend-range{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}",
				".dshdr-trend-tip{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
				".dshdr-trend-chart{display:grid;grid-template-columns:40px minmax(0,1fr);gap:8px;align-items:stretch;padding-top:20px}",
				".dshdr-trend-yaxis{position:relative;height:132px;text-align:right;font-size:12px;line-height:14px;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums}",
				".dshdr-trend-yaxis>span{position:absolute;right:0;white-space:nowrap}",
				".dshdr-trend-yaxis>span:nth-child(1){top:0;transform:translateY(-50%)}",
				".dshdr-trend-yaxis>span:nth-child(2){top:50%;transform:translateY(-50%)}",
				".dshdr-trend-yaxis>span:nth-child(3){bottom:0;transform:translateY(50%)}",
				".dshdr-trend-body{display:flex;flex-direction:column;min-width:0}",
				".dshdr-trend-wrap{position:relative;flex:1 1 auto;min-width:0;height:132px}",
				".dshdr-trend-gridline{position:absolute;left:0;right:0;border-top:.5px solid color-mix(in srgb,var(--dsw-alias-label-primary,#888) 8%,transparent);pointer-events:none;z-index:1}",
				".dshdr-trend-gridline[data-pos=\"bottom\"]{border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.26))}",
				".dshdr-trend-median{position:absolute;left:0;right:0;height:0;border-top:1px dashed color-mix(in srgb,var(--dsw-alias-label-primary,#888) 32%,transparent);pointer-events:none;z-index:2}",
				".dshdr-trend-median-label{position:absolute;right:0;top:0;padding:0 4px 0 6px;border-radius:4px;font-size:12px;line-height:16px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary,inherit);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,#1d1d1f));transform:translateY(-50%)}",
				".dshdr-trend{position:relative;z-index:3;display:flex;align-items:flex-end;justify-content:flex-end;gap:8px;height:132px;width:100%;min-width:0;padding:0 82px 0 2px;box-sizing:border-box}",
				".dshdr-trend-bar{position:relative;flex:1 1 0;max-width:28px;min-width:8px;height:100%;border-radius:5px 5px 2px 2px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 18%,transparent);opacity:1;transition:height .2s ease,background-color .14s ease,transform .14s ease}",
				".dshdr-trend-bar[role=button]{cursor:pointer}",
				".dshdr-trend-bar[role=button]:hover{transform:translateY(-2px);background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 30%,transparent)}",
				".dshdr-trend-bar[role=button]:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:2px}",
				".dshdr-trend-bar[data-active=\"1\"]{background:var(--dsw-alias-state-success-primary,#3fb950)}",
				".dshdr-trend-bar[data-active=\"1\"][data-speed=slow]{background:var(--dsw-alias-state-warn-primary,#d29922)}",
				".dshdr-trend-bar[data-active=\"1\"]::before{content:attr(data-val);position:absolute;left:50%;bottom:calc(100% + 4px);transform:translateX(-50%);font-size:12px;line-height:14px;font-weight:600;white-space:nowrap;font-variant-numeric:tabular-nums;color:var(--dsw-alias-state-success-primary,#3fb950);pointer-events:none}",
				".dshdr-trend-bar[data-active=\"1\"][data-speed=slow]::before{color:var(--dsw-alias-state-warn-primary,#d29922)}",
				".dshdr-trend-bar[data-tone=error]{background:var(--dsw-alias-state-error-primary,#ec1313)}",
				".dshdr-trend-bar[data-latest=\"1\"]{opacity:1}",
				".dshdr-trend-gap{flex:1 1 0;max-width:28px;min-width:8px;height:100%;position:relative}",
				".dshdr-trend-gap::after{content:'';position:absolute;left:0;right:0;bottom:0;border-bottom:1px dashed var(--dsw-alias-border-l2,rgba(127,127,127,.45))}",
				".dshdr-trend-xaxis{display:flex;align-items:center;justify-content:space-between;padding:10px 82px 0 2px;font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums}",
				".dshdr-history-list{display:flex;flex-direction:column}",
				".dshdr-history-row{box-sizing:border-box;display:grid;grid-template-columns:minmax(0,1fr) 172px 84px 72px;gap:12px;align-items:center;font-size:12px;line-height:18px;padding:9px 20px;font-variant-numeric:tabular-nums;border-left:2px solid transparent;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.14))}",
				".dshdr-history-row-btn{appearance:none;width:100%;border-right:0;border-bottom:0;background:transparent;color:inherit;font:inherit;font-size:12px;line-height:18px;text-align:left;cursor:pointer;transition:background-color .14s ease,border-color .14s ease}",
				".dshdr-history-row-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.07))}",
				".dshdr-history-row-btn[data-active=\"1\"]{background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 7%,transparent);border-left-color:var(--dsw-alias-label-primary,currentColor)}",
				".dshdr-history-row-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:-2px}",
				".dshdr-history-head{color:var(--dsw-alias-label-tertiary,inherit);padding:8px 20px;border-top:0}",
				".dshdr-history-at{display:inline-flex;align-items:center;gap:6px;color:var(--dsw-alias-label-secondary,inherit);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
				".dshdr-history-row[data-active=\"1\"] .dshdr-history-at{color:var(--dsw-alias-label-primary,inherit);font-weight:600}",
				".dshdr-history-reason{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
				".dshdr-history-total{display:flex;align-items:center;justify-content:flex-end;gap:10px;text-align:right;color:var(--dsw-alias-label-primary,inherit)}",
				".dshdr-hrow-mini{display:block;width:76px;height:5px;border-radius:999px;overflow:hidden;background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 9%,transparent);flex:none}",
				".dshdr-hrow-mini-fill{display:block;height:100%;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 24%,transparent)}",
				".dshdr-history-row[data-active=\"1\"] .dshdr-hrow-mini-fill{background:var(--dsw-alias-state-success-primary,#3fb950)}",
				".dshdr-history-row[data-active=\"1\"] .dshdr-hrow-mini-fill[data-speed=slow]{background:var(--dsw-alias-state-warn-primary,#d29922)}",
				".dshdr-history-delta{text-align:right;color:var(--dsw-alias-label-tertiary,inherit)}",
				".dshdr-history-delta[data-delta=fast]{color:var(--dsw-alias-state-success-primary,#3fb950)}",
				".dshdr-history-delta[data-delta=slow]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
				".dshdr-history-result{display:inline-flex;align-items:center;justify-content:flex-end;gap:6px;text-align:right;color:var(--dsw-alias-label-tertiary,inherit);font-weight:500}",
				".dshdr-history-result-dot{display:inline-block;width:6px;height:6px;border-radius:50%;flex:none;background:var(--dsw-alias-state-success-primary,#3fb950);opacity:.8}",
				".dshdr-history-result[data-tone=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
				".dshdr-history-result[data-tone=error] .dshdr-history-result-dot{background:var(--dsw-alias-state-error-primary,#ec1313);opacity:1}",
				".dshdr-history-result[data-tone=warn]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
				".dshdr-history-result[data-tone=warn] .dshdr-history-result-dot{background:var(--dsw-alias-state-warn-primary,#d29922);opacity:1}",
				"@media (max-width:720px){.dshdr-history-insight{grid-template-columns:minmax(0,1fr)}.dshdr-history-insight>*+*{border-left:0;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18))}}",
				"@media (max-width:560px){.dshdr-history-row{grid-template-columns:minmax(0,1fr) 88px 68px}.dshdr-history-delta,.dshdr-hrow-mini{display:none}}",
				".dshdr-btn.dshdr-panel-diag-btn{height:28px;min-height:28px;padding:0 10px;font-size:12px;line-height:18px;border-radius:var(--dsw-radius-sm,8px);color:var(--dsw-alias-label-secondary,inherit);white-space:nowrap;flex:none}",
				".dshdr-btn.dshdr-panel-diag-btn:hover:not(:disabled){color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-cookie-detail{display:flex;flex-direction:column;gap:8px;margin-top:12px;padding-top:12px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-health-mini{-webkit-appearance:none;appearance:none;display:block;width:52px;height:4px;margin:0;flex:none;border:0;border-radius:999px;overflow:hidden;background:rgba(127,127,127,.18);background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 12%,transparent)}",
			".dshdr-health-mini::-webkit-progress-bar{background:rgba(127,127,127,.18);background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 12%,transparent);border-radius:999px}",
			".dshdr-health-mini[data-tone=ok]::-webkit-progress-value{background:var(--dsw-alias-state-success-primary,#3fb950);border-radius:999px}",
			".dshdr-health-mini[data-tone=warn]::-webkit-progress-value{background:var(--dsw-alias-state-warn-primary,#d29922);border-radius:999px}",
			".dshdr-health-mini[data-tone=error]::-webkit-progress-value{background:var(--dsw-alias-state-error-primary,#ec1313);border-radius:999px}",
			".dshdr-cookie-badge{margin-left:0;padding:0 8px;border-radius:999px;background:color-mix(in srgb,currentColor 14%,transparent);font-size:12px;font-weight:500;line-height:18px}",
			".dshdr-cookie-badge[data-tone=ok]{color:var(--dsw-alias-state-success-primary,#3fb950)}",
			".dshdr-cookie-badge[data-tone=warn]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-cookie-badge[data-tone=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-cookie-body{display:flex;flex-direction:column;gap:12px;padding:0}",
".dshdr-cookie-body progress{-webkit-appearance:none;appearance:none;display:block;width:100%;height:6px;border:0;border-radius:999px;overflow:hidden;background:rgba(127,127,127,.18);background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 12%,transparent);accent-color:var(--dsw-alias-brand-primary,#4d6bfe)}",
			".dshdr-cookie-headline{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 12px}",
			".dshdr-cookie-usage{font-size:20px;font-weight:700;line-height:28px;font-variant-numeric:tabular-nums}",
			".dshdr-cookie-limit{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
			".dshdr-cookie-facts{display:flex;flex-wrap:wrap;gap:8px 24px;margin:0}",
			".dshdr-cookie-fact{display:flex;gap:4px;font-size:12px;line-height:18px;min-width:0}",
			".dshdr-cookie-fact-label{color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-cookie-fact-value{color:var(--dsw-alias-label-primary,inherit);font-weight:500}",
			".dshdr-cookie-options{display:flex;flex-direction:column;margin-top:2px}",
			".dshdr-cookie-option{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 0;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-cookie-option:last-of-type{border-bottom:0}",
			".dshdr-cookie-option-text{display:flex;flex-direction:column;gap:4px;min-width:0}",
			".dshdr-cookie-option-label{font-size:14px;font-weight:400;line-height:22px}",
			".dshdr-cookie-option-hint{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
			".dshdr-cookie-actions{display:flex;justify-content:flex-start}",
			".dshdr-cookie-note{color:var(--dsw-alias-label-tertiary,inherit);margin:0;font-size:12px;line-height:18px}",
			".dshdr-cookie-notes-fold{border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.14));padding-top:8px}",
			".dshdr-cookie-notes-fold>summary{cursor:pointer;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px}",
			// ── 遗留快照候选列表（2026-11-13）：等宽名字 + 右侧大小，超出省略 ──
".dshdr-sweep-list{display:flex;flex-direction:column;gap:4px;margin:2px 0}",
".dshdr-sweep-item{display:flex;align-items:baseline;gap:12px;font-size:12px;line-height:18px;min-width:0}",
".dshdr-sweep-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary,inherit);font-family:var(--ds-font-family-code,ui-monospace,monospace)}",
".dshdr-sweep-size{flex:none;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums}",
			// 2026-11-13：这一行改成上下排列 —— 右侧挤三个控件会把名字压成一截省略号。
			".dshdr-sweep-row{flex-direction:column;align-items:stretch;gap:12px;padding:0 0 14px}",
			".dshdr-sweep-body{display:flex;flex-direction:column;margin-top:12px;padding-top:12px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-sweep-body>.dshdr-set-row:last-child{border-bottom:0;padding-bottom:0}",
			".dshdr-sweep-row .dshdr-set-text{padding-right:0;gap:8px}",
			".dshdr-sweep-row .dshdr-set-actions{justify-content:flex-start;flex-wrap:wrap;gap:8px}",
			".dshdr-sweep-row .dshdr-set-actions{align-items:center;row-gap:12px}",
			".dshdr-sweep-auto{display:inline-flex;align-items:center;gap:8px;margin-left:4px}",
			// ── 2026-11-10 审查 R10：新增卡片/开关元素自身的动效也要能被「减少动效」关掉；
			// 这一段刻意放在样式表末尾，覆盖前面同名的 transition/transform。 ──
			"@media (prefers-reduced-motion:reduce){.dshdr-cookie-body,.dshdr-cookie-option,.dshdr-set-tab,.dshdr-health-chevron,.dshdr-trend-bar{transition:none}.dshdr-time-panel{animation:none}}",
			
			".dshdr-panel-facts{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));margin:0;border:.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2,rgba(127,127,127,.2)));border-radius:var(--dsw-radius-xl,16px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,transparent));overflow:hidden}",
			".dshdr-panel-facts>div{display:flex;flex-direction:column;gap:4px;padding:12px 16px;min-width:0}",
			".dshdr-panel-facts>div+div{border-left:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-panel-facts dt{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-panel-facts dd{margin:0;display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 8px;font-size:14px;font-weight:600;line-height:22px;color:var(--dsw-alias-label-primary,inherit);font-variant-numeric:tabular-nums}",
			".dshdr-fact-main{display:inline-flex;align-items:center;gap:6px}",
			".dshdr-fact-sub{font-size:12px;font-weight:400;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-fact-pill{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:12px;line-height:16px;font-weight:500;font-variant-numeric:tabular-nums;background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 8%,transparent);color:var(--dsw-alias-label-secondary,inherit)}",
			".dshdr-fact-pill[data-delta=fast]{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#3fb950) 14%,transparent);color:var(--dsw-alias-state-success-primary,#3fb950)}",
			".dshdr-fact-pill[data-delta=slow]{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 15%,transparent);color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-fact-dot{display:inline-block;width:6px;height:6px;border-radius:50%;flex:none;background:var(--dsw-alias-label-tertiary,#71717a)}",
			".dshdr-fact-dot[data-tone=ok]{background:var(--dsw-alias-state-success-primary,#3fb950)}",
			".dshdr-fact-dot[data-tone=warn]{background:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-fact-dot[data-tone=error]{background:var(--dsw-alias-state-error-primary,#ec1313)}",
			"@media (max-width:560px){.dshdr-panel-facts{grid-template-columns:1fr}.dshdr-panel-facts>div+div{border-left:0;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}}",
			// ── 清理结果那一行（2026-10-10 第二轮）────────────────────────────
			// 上一轮把回执写进了 `.dshdr-set-hint` —— 那是 12px 的三级灰字，读完
			// 还是「好像没发生什么」。结果行独立、13px、按结果上色（成功绿 / 失败红 /
			// 有没删掉的是警告黄），并排在说明上方，扫一眼就知道成没成。
			".dshdr-set-result{color:var(--dsw-alias-label-secondary,inherit);display:flex;align-items:center;gap:8px;font-size:12px;line-height:18px}",
			".dshdr-set-result[data-tone=ok]{color:var(--dsw-alias-state-success-primary,#3fb950)}",
			".dshdr-set-result[data-tone=warn]{color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-set-result[data-tone=error]{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			// ── 流畅度（2026-11-06）：只加过渡与入场动画，不改状态机与渲染 ─────
			// 卡片「柔柔出现」：淡入 + 轻微上移；不做退场，清除时立即消失才利落。
			// 只作用于三类结果块，不碰整面板，避免状态刷新时主区持续闪烁。
			"@keyframes dshdr-enter{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}",
			".dshdr-panel-warn,.dshdr-panel-note,.dshdr-panel-history{animation:dshdr-enter .16s ease-out both}",
			// 转圈：官方 Button 不接受 data-busy，所以图标自己带一个可复用的类。
			".dshdr-spin{display:inline-flex;transform-origin:center;animation:dshdr-spin .9s cubic-bezier(.45,.05,.55,.95) infinite}",
			// ── 2026-12-24：重启回执轻提示（插件自己的卡片，替代官方 Toast 的灰胶囊）──────────
			// 版式：[✓] 重启完成 ····· 查看详情 › / 窗口恢复耗时 29.0 秒；底部 2px 倒计时细线。
			// 视觉沿用面板卡片：bg-layer-2 底、1px border-l2 边、圆角 14、lv3 阴影；颜色全走 --dsw-* token。
			// 顶部居中固定（与 DSH 自己的 Toast 同一落点）；z-index 1100，与官方 Toast 同层。
			// ── 2026-12-26：重启轻提示（雕塑胶囊 + 弹性入场/退场 + 柔和呼吸光晕与流光） ──
			// 高度约 54–56px、圆角 999px、左侧 36px 圆图标配 10px 左边距实现同心圆角；
			// 「正在重启…」去掉底部切边条，改用图标呼吸光环 + 极淡流光；「重启完成」保留居中内缩 30px 的细进度线。
			".dshdr-toast{position:fixed;top:22px;left:50%;z-index:1100;box-sizing:border-box;width:min(392px,calc(100vw - 32px));overflow:hidden;border:.5px solid color-mix(in srgb,var(--dsw-alias-label-primary,#fff) 16%,transparent);border-radius:999px;background-color:color-mix(in srgb,var(--dsw-alias-bg-base,#1c1c1e) 92%,transparent);background-image:linear-gradient(180deg,color-mix(in srgb,var(--dsw-alias-label-primary,#fff) 5%,transparent) 0%,transparent 100%);backdrop-filter:blur(20px) saturate(140%);-webkit-backdrop-filter:blur(20px) saturate(140%);color:var(--dsw-alias-label-primary,inherit);box-shadow:inset 0 1px 0 rgba(255,255,255,.1),0 14px 36px -10px rgba(0,0,0,.36),0 3px 10px rgba(0,0,0,.18);font-family:var(--dsw-font-family,inherit);pointer-events:auto;transform:translateX(-50%);transition:border-color .18s ease,box-shadow .18s ease;animation:dshdr-toast-in .38s cubic-bezier(.22,1.15,.36,1) both,dshdr-toast-out .28s cubic-bezier(.4,0,1,1) var(--dshdr-toast-hold,6000ms) forwards}",
			".dshdr-toast[data-tone=info]{width:auto;min-width:264px;max-width:min(392px,calc(100vw - 32px))}",
			".dshdr-toast[data-tone=info]::after{content:'';position:absolute;inset:0;pointer-events:none;background:linear-gradient(108deg,transparent 28%,color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe)) 9%,transparent) 48%,transparent 68%);transform:translateX(-110%);animation:dshdr-toast-sheen 2.6s ease-in-out .25s infinite}",
			".dshdr-toast-hit{position:relative;z-index:1;box-sizing:border-box;display:flex;align-items:center;gap:12px;width:100%;margin:0;padding:9px 20px 9px 10px;border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;appearance:none;-webkit-appearance:none}",
			"div.dshdr-toast-hit{cursor:default}",
			".dshdr-toast-hit:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,rgba(77,107,254,.75)));outline-offset:-2px;border-radius:999px}",
			".dshdr-toast-icon{position:relative;flex:none;display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;border-radius:50%;background:rgba(63,185,80,.14);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#3fb950) 15%,transparent);color:var(--dsw-alias-state-success-primary,#3fb950)}",
			".dshdr-toast[data-tone=success] .dshdr-toast-icon svg{animation:dshdr-toast-pop .38s cubic-bezier(.22,1.25,.36,1) .08s both}",
			".dshdr-toast[data-tone=info] .dshdr-toast-icon{background:rgba(77,107,254,.14);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe)) 15%,transparent);color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe))}",
			".dshdr-toast[data-tone=info] .dshdr-toast-icon::before{content:'';position:absolute;inset:0;border-radius:50%;border:1.5px solid currentColor;opacity:0;pointer-events:none;animation:dshdr-toast-halo 1.8s cubic-bezier(.2,.6,.3,1) infinite}",
			".dshdr-toast-spin{box-sizing:border-box;width:16px;height:16px;border-radius:50%;border:1.8px solid color-mix(in srgb,currentColor 22%,transparent);border-top-color:currentColor;animation:dshdr-spin .9s cubic-bezier(.45,.05,.55,.95) infinite}",
			".dshdr-toast-text{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1 1 auto}",
			".dshdr-toast-title{font-size:14px;line-height:19px;font-weight:600;letter-spacing:.01em;color:var(--dsw-alias-label-primary,inherit);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
			".dshdr-toast-meta{font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary,inherit);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}",
			".dshdr-toast-action{flex:none;display:inline-flex;align-items:center;gap:1px;margin-left:6px;padding:4px 8px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe)) 12%,transparent);font-size:12px;line-height:16px;font-weight:500;color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe));white-space:nowrap;transition:background-color .16s ease}",
			".dshdr-toast-progress{position:absolute;left:30px;right:30px;bottom:0;height:1.5px;border-radius:999px;transform-origin:left center;background:var(--dsw-alias-state-success-primary,#3fb950);opacity:.72;animation:dshdr-toast-progress var(--dshdr-toast-hold,6000ms) linear forwards}",
			".dshdr-toast[data-tone=info] .dshdr-toast-progress{display:none}",
			"@media (hover:hover){.dshdr-toast:has(.dshdr-toast-hit:hover){border-color:color-mix(in srgb,var(--dsw-alias-label-primary,#fff) 26%,transparent);box-shadow:inset 0 1px 0 rgba(255,255,255,.14),0 18px 42px -10px rgba(0,0,0,.42),0 5px 12px rgba(0,0,0,.22)}.dshdr-toast-hit:hover .dshdr-toast-action{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe)) 20%,transparent)}}",
			"@keyframes dshdr-toast-in{0%{opacity:0;transform:translate(-50%,-18px) scale(.91);filter:blur(4px)}65%{opacity:1}100%{opacity:1;transform:translate(-50%,0) scale(1);filter:blur(0)}}",
			"@keyframes dshdr-toast-out{0%{opacity:1;transform:translate(-50%,0) scale(1);filter:blur(0)}100%{opacity:0;transform:translate(-50%,-10px) scale(.95);filter:blur(2px)}}",
			"@keyframes dshdr-toast-progress{from{transform:scaleX(1)}to{transform:scaleX(0)}}",
			"@keyframes dshdr-toast-halo{0%{opacity:.48;transform:scale(.95)}100%{opacity:0;transform:scale(1.28)}}",
			"@keyframes dshdr-toast-sheen{0%{transform:translateX(-110%)}55%,100%{transform:translateX(120%)}}",
			"@keyframes dshdr-toast-pop{0%{opacity:0;transform:scale(.62)}65%{opacity:1;transform:scale(1.08)}100%{opacity:1;transform:scale(1)}}",
			"@media (prefers-reduced-motion:reduce){.dshdr-toast{animation:dshdr-toast-out .28s ease var(--dshdr-toast-hold,6000ms) forwards}.dshdr-toast-progress,.dshdr-toast-spin,.dshdr-toast[data-tone=info]::after,.dshdr-toast[data-tone=info] .dshdr-toast-icon::before,.dshdr-toast[data-tone=success] .dshdr-toast-icon svg{animation:none}.dshdr-toast,.dshdr-toast-action,.dshdr-field-icon{transition:none}}",
			// ── 日历定时计划与自绘日期/重复选择器（issue #11 体验重设计）──
			".dshdr-plans{display:flex;flex-direction:column;gap:0;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-plan-notice{padding:8px 0 0;color:var(--dsw-alias-state-success-primary,#3fb950)}",
			".dshdr-plans-quickbar{display:flex;align-items:center;flex-wrap:wrap;gap:6px;padding:12px 0 6px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.16))}",
			".dshdr-plans-quick-label{font-size:11px;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit);margin-right:2px;flex:none}",
			".dshdr-plan-quick-chip{box-sizing:border-box;min-height:24px;padding:0 8px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:11px;line-height:16px;font-variant-numeric:tabular-nums;cursor:pointer;white-space:nowrap}",
			".dshdr-plan-quick-chip:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary,#4d6bfe);color:var(--dsw-alias-brand-primary,#4d6bfe);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 10%,transparent)}",
			".dshdr-plan-quick-chip[data-selected=\"1\"]{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 45%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 14%,transparent);font-weight:600}",
			".dshdr-plan-quick-chip:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-plan-quick-chip:disabled{opacity:.45;cursor:not-allowed}",
			".dshdr-plans-foot{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 12px;padding:10px 0 12px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.16))}",
			".dshdr-plans-foot[data-quick=\"1\"]{padding-top:6px;border-top:0}",
			".dshdr-plans-foot[data-empty=\"1\"]{border-top:0}",
			".dshdr-plans-foot-actions{display:flex;align-items:center;gap:8px;flex:none}",
			".dshdr-plans-count{color:var(--dsw-alias-label-tertiary,inherit);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}",
			".dshdr-plans-clear-ended{box-sizing:border-box;min-height:28px;padding:0 10px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-tertiary,inherit);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap}",
			".dshdr-plans-clear-ended:hover:not(:disabled){color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}",
			".dshdr-plans-clear-ended:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-plans-add{box-sizing:border-box;display:inline-flex;align-items:center;gap:4px;min-height:28px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap;flex:none}",
			".dshdr-plans-add:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));border-color:var(--dsw-alias-brand-primary,#4d6bfe);color:var(--dsw-alias-brand-primary,#4d6bfe)}",
			".dshdr-plans-add:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-plans-add:disabled{opacity:.45;cursor:not-allowed}",
			".dshdr-plans-list{display:flex;flex-direction:column}",
			".dshdr-plan-slot{border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));padding:4px 0}",
			".dshdr-plan-slot:last-child{border-bottom:0}",
			// 与上方 .dshdr-field 共用固定 4 列网格（内容 / 时刻芯片 / 编辑 / 开关），删除收进编辑器。
			".dshdr-plan-row{display:grid;grid-template-columns:minmax(0,1fr) 120px 60px 36px;align-items:center;column-gap:10px;min-height:50px;padding:12px 0;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-plan-row:last-child{border-bottom:0}",
			".dshdr-plan-copy{display:flex;flex-direction:column;gap:3px;min-width:0}",
			".dshdr-plan-title-row{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}",
			".dshdr-plan-kind{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:600;line-height:16px;background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 14%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe);flex:none}",
			".dshdr-plan-kind[data-kind=shutdown]{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 15%,transparent);color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-plan-kind[data-paused=\"1\"]{background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 10%,transparent);color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-plan-label{font-size:14px;font-weight:500;line-height:20px;color:var(--dsw-alias-label-primary,inherit);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums}",
			".dshdr-plan-label[data-paused=\"1\"]{color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-plan-cadence-inline{font-size:12px;font-weight:400;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit);white-space:nowrap}",
			".dshdr-plan-summary{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,inherit);font-variant-numeric:tabular-nums}",
			".dshdr-plan-summary[data-paused=\"1\"]{color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-plan-badge{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,inherit);padding:0 6px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25))}",
			".dshdr-plan-mode{color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-plan-mode[data-force=\"1\"]{color:var(--dsw-alias-state-warn-primary,#d29922);font-weight:500}",
			".dshdr-plan-mode-btn{appearance:none;display:inline-flex;align-items:center;margin-left:6px;padding:0 6px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.28));border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:11px;line-height:16px;cursor:pointer;vertical-align:middle;white-space:nowrap;transition:background-color .14s ease,border-color .14s ease,color .14s ease}",
			".dshdr-plan-mode-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));border-color:var(--dsw-alias-border-l3,rgba(127,127,127,.45));color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-plan-mode-btn[data-force=\"1\"]{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 12%,transparent);color:var(--dsw-alias-state-warn-primary,#d29922);font-weight:500}",
			".dshdr-plan-mode-btn[data-force=\"1\"]:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 20%,transparent)}",
			".dshdr-plan-mode-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-plan-mode-btn:disabled{opacity:.5;cursor:not-allowed}",
			".dshdr-plan-follow-note{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-plan-time-col,.dshdr-plan-edit-col,.dshdr-plan-sw-col{display:flex;align-items:center;justify-content:flex-end;min-width:0}",
			".dshdr-plan-delete{min-height:28px;padding:2px 8px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-tertiary,inherit);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap}",
			".dshdr-plan-delete:hover:not(:disabled){color:var(--dsw-alias-state-error-primary,#ec1313);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ec1313) 10%,transparent)}",
			".dshdr-plan-delete[data-confirm=\"1\"]{color:var(--dsw-alias-state-error-primary,#ec1313);font-weight:600;background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ec1313) 12%,transparent)}",
			".dshdr-plan-delete:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-plan-dup{min-height:28px;padding:2px 8px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap}",
			".dshdr-plan-dup:hover:not(:disabled){color:var(--dsw-alias-brand-primary,#4d6bfe);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}",
			".dshdr-plan-dup:disabled{opacity:.45;cursor:not-allowed}",
			".dshdr-plan-dup:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-plan-next{display:flex;align-items:center;gap:6px;min-width:0;white-space:nowrap}",
			".dshdr-plan-next-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".dshdr-plan-next .dshdr-plan-mode-btn{margin-left:0;flex:none;white-space:nowrap}",
			"@keyframes dshdr-modal-fade{0%{opacity:0}100%{opacity:1}}",
			".dshdr-plan-modal-backdrop{position:fixed;inset:0;z-index:1040;display:flex;align-items:center;justify-content:center;padding:20px;box-sizing:border-box;background:rgba(0,0,0,.48);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);animation:dshdr-modal-fade .14s ease-out}",
			".dshdr-plan-modal{width:min(520px,calc(100vw - 32px));max-height:calc(100vh - 40px);overflow-y:auto;overscroll-behavior:contain;box-sizing:border-box}",
			".dshdr-plan-editor{display:flex;flex-direction:column;gap:12px;margin:0;padding:16px 18px;border:.5px solid color-mix(in srgb,var(--dsw-alias-label-primary,#fff) 16%,transparent);border-radius:14px;background-color:var(--dsw-alias-bg-base,#1b1b1d);background-image:linear-gradient(var(--dsw-alias-bg-layer-2,rgba(255,255,255,.04)),var(--dsw-alias-bg-layer-2,rgba(255,255,255,.04)));box-shadow:inset 0 1px 0 rgba(255,255,255,.06),0 24px 60px -12px rgba(0,0,0,.55);outline:none}",
			".dshdr-plan-editor-head{display:flex;align-items:center;justify-content:space-between;gap:8px}",
			".dshdr-plan-editor-head-actions{display:inline-flex;align-items:center;gap:8px;flex:none}",
			".dshdr-plan-editor-title{font-size:14px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-plan-editor-esc{padding:1px 6px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.26));border-radius:5px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-plan-modal-close{appearance:none;display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary,inherit);font:inherit;font-size:18px;line-height:1;cursor:pointer}",
			".dshdr-plan-modal-close:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-plan-modal-close:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-plan-editor-quick{display:flex;align-items:center;flex-wrap:wrap;gap:6px;padding-bottom:8px;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.16))}",
			".dshdr-plan-grid{display:grid;grid-template-columns:76px minmax(0,1fr);align-items:center;gap:10px 12px}",
			".dshdr-plan-field-label{color:var(--dsw-alias-label-secondary,inherit);font-size:12px;line-height:18px}",
			".dshdr-plan-inline{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0}",
			".dshdr-plan-custom-every{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px}",
			".dshdr-plan-preview{display:flex;flex-direction:column;gap:4px;padding:8px 10px;border-radius:var(--dsw-radius-sm,8px);background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 6%,transparent);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums}",
			".dshdr-plan-preview-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}",
			".dshdr-plan-preview-label{color:var(--dsw-alias-label-tertiary,inherit);flex:none}",
			".dshdr-plan-preview-times{color:var(--dsw-alias-label-primary,inherit);font-weight:500}",
			".dshdr-plan-preview-empty{color:var(--dsw-alias-state-error-primary,#ec1313)}",
			".dshdr-plan-dst-tag{font-size:11px;color:var(--dsw-alias-label-tertiary,inherit);cursor:help;white-space:nowrap;flex:none}",
			".dshdr-plan-warns{display:flex;flex-direction:column;gap:6px}",
			".dshdr-plan-warn{margin:0;padding:7px 10px;border-radius:var(--dsw-radius-sm,8px);font-size:12px;line-height:18px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 6%,transparent);color:var(--dsw-alias-label-secondary,inherit)}",
			".dshdr-plan-warn[data-tone=warn]{border-left:3px solid var(--dsw-alias-state-warn-primary,#d29922);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 11%,transparent);color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-seg{display:inline-flex;flex-wrap:wrap;gap:4px;min-width:0}",
			".dshdr-seg-btn{box-sizing:border-box;min-height:28px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.3));border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap}",
			".dshdr-seg-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-seg-btn[aria-pressed=\"true\"]{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 14%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 45%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe);font-weight:600}",
			".dshdr-seg-btn[data-kind=shutdown][aria-pressed=\"true\"]{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 15%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d29922) 45%,transparent);color:var(--dsw-alias-state-warn-primary,#d29922)}",
			".dshdr-seg-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-weekdays{display:flex;flex-wrap:wrap;gap:6px}",
			".dshdr-weekday-chip{box-sizing:border-box;min-width:30px;height:28px;padding:0 8px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.3));border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:12px;line-height:18px;cursor:pointer}",
			".dshdr-weekday-chip:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}",
			".dshdr-weekday-chip[aria-pressed=\"true\"]{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 16%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 48%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe);font-weight:600}",
			".dshdr-weekday-chip:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-plan-text{box-sizing:border-box;width:100%;max-width:260px;height:30px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));border-radius:var(--dsw-radius-md,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px}",
			".dshdr-plan-text:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#4d6bfe);box-shadow:0 0 0 2.5px color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 22%,transparent)}",
			".dshdr-plan-num{width:68px;max-width:68px}",
			".dshdr-plan-editor-foot{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding-top:8px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-plan-editor-foot-left,.dshdr-plan-editor-foot-right{display:flex;align-items:center;gap:6px}",
			".dshdr-plan-btn{box-sizing:border-box;min-height:30px;padding:0 12px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap}",
			".dshdr-plan-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}",
			".dshdr-plan-btn[data-primary=\"1\"]{background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary,#4d6bfe));border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff);font-weight:500}",
			".dshdr-plan-btn[data-primary=\"1\"]:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,rgba(77,107,254,.85))}",
			".dshdr-plan-btn:disabled{opacity:.45;cursor:not-allowed}",
			".dshdr-plan-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-repeat-trigger{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:space-between;gap:8px;min-width:120px;height:30px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));border-radius:var(--dsw-radius-md,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}",
			".dshdr-repeat-trigger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));border-color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-repeat-trigger[aria-expanded=\"true\"]{border-color:var(--dsw-alias-brand-primary,#4d6bfe);box-shadow:0 0 0 2.5px color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 22%,transparent)}",
			".dshdr-repeat-trigger:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-repeat-panel{position:fixed;z-index:1084;display:flex;flex-direction:column;gap:2px;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);overflow-y:auto;box-sizing:border-box;padding:6px;border:.5px solid color-mix(in srgb,var(--dsw-alias-label-primary,#fff) 16%,transparent);border-radius:var(--dsw-radius-md,12px);background-color:var(--dsw-alias-bg-base,#14161b);background-image:linear-gradient(var(--dsw-alias-bg-layer-2,rgba(255,255,255,.05)),var(--dsw-alias-bg-layer-2,rgba(255,255,255,.05)));backdrop-filter:blur(20px) saturate(140%);-webkit-backdrop-filter:blur(20px) saturate(140%);box-shadow:inset 0 1px 0 rgba(255,255,255,.08),0 14px 36px -10px rgba(0,0,0,.36),0 3px 10px rgba(0,0,0,.18);transform-origin:top center;animation:dshdr-pop-in .18s cubic-bezier(.22,1.15,.36,1) both}",
			".dshdr-repeat-opt{box-sizing:border-box;width:100%;min-height:28px;padding:4px 10px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px;text-align:left;cursor:pointer;white-space:nowrap}",
			".dshdr-repeat-opt:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}",
			".dshdr-repeat-opt[data-selected=\"1\"]{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 14%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe);font-weight:600}",
			".dshdr-date-trigger{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:space-between;gap:8px;min-width:136px;height:30px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));border-radius:var(--dsw-radius-md,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px;font-variant-numeric:tabular-nums;cursor:pointer}",
			".dshdr-date-trigger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));border-color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-date-trigger[aria-expanded=\"true\"]{border-color:var(--dsw-alias-brand-primary,#4d6bfe);box-shadow:0 0 0 2.5px color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 22%,transparent)}",
			".dshdr-date-trigger:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#4d6bfe);outline-offset:2px}",
			".dshdr-date-panel{position:fixed;z-index:1082;display:flex;flex-direction:column;gap:8px;width:256px;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);overflow-y:auto;box-sizing:border-box;padding:10px;border:.5px solid color-mix(in srgb,var(--dsw-alias-label-primary,#fff) 16%,transparent);border-radius:var(--dsw-radius-md,14px);background-color:var(--dsw-alias-bg-base,#14161b);background-image:linear-gradient(var(--dsw-alias-bg-layer-2,rgba(255,255,255,.05)),var(--dsw-alias-bg-layer-2,rgba(255,255,255,.05)));backdrop-filter:blur(20px) saturate(140%);-webkit-backdrop-filter:blur(20px) saturate(140%);box-shadow:inset 0 1px 0 rgba(255,255,255,.08),0 14px 36px -10px rgba(0,0,0,.36),0 3px 10px rgba(0,0,0,.18);transform-origin:top center;animation:dshdr-pop-in .18s cubic-bezier(.22,1.15,.36,1) both}",
			".dshdr-date-input-row{display:flex;flex-direction:column;gap:4px}",
			".dshdr-date-input-err{font-size:11px;line-height:14px;color:var(--dsw-alias-state-error-primary,#ec1313);text-align:center}",
			".dshdr-date-head{display:flex;align-items:center;justify-content:space-between;gap:4px}",
			".dshdr-date-nav-group{display:inline-flex;align-items:center;gap:2px}",
			".dshdr-date-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,inherit);font-variant-numeric:tabular-nums}",
			".dshdr-date-nav{box-sizing:border-box;width:24px;height:26px;padding:0;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:14px;cursor:pointer}",
			".dshdr-date-nav:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,inherit)}",
			".dshdr-date-grid{display:grid;grid-template-columns:repeat(7,1fr);gap:2px;text-align:center}",
			".dshdr-date-dow{font-size:11px;line-height:20px;color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-date-day{box-sizing:border-box;height:28px;padding:0;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;font-variant-numeric:tabular-nums;cursor:pointer}",
			".dshdr-date-day:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16))}",
			".dshdr-date-day[data-outside=\"1\"]{color:var(--dsw-alias-label-tertiary,inherit);opacity:.45}",
			".dshdr-date-day[data-today=\"1\"]{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 45%,transparent)}",
			".dshdr-date-day[data-selected=\"1\"]{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 18%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe);font-weight:600}",
			".dshdr-date-foot{display:flex;align-items:center;gap:6px;padding-top:6px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2))}",
			".dshdr-date-quick{flex:1 1 0;min-height:26px;padding:0 6px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.24));border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:12px;cursor:pointer}",
			".dshdr-date-quick:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,inherit)}",
			"@media (prefers-reduced-motion:reduce){.dshdr-date-panel,.dshdr-repeat-panel,.dshdr-plan-modal-backdrop{animation:none}}",
			".dshdr-breaker-inline{display:inline-flex;align-items:center;gap:4px}",
			".dshdr-breaker-editor{grid-column:1/-1;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 12px;margin-top:8px;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.22));border-radius:var(--dsw-radius-md,10px);background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 5%,transparent)}",
			".dshdr-breaker-fields{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;font-size:12px;color:var(--dsw-alias-label-secondary,inherit)}",
			".dshdr-breaker-sep{color:var(--dsw-alias-label-tertiary,inherit)}",
			".dshdr-breaker-actions{display:flex;align-items:center;gap:6px;margin-left:auto}",
			".dshdr-breaker-num{box-sizing:border-box;width:50px;height:30px;padding:0 6px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));border-radius:var(--dsw-radius-md,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px;text-align:center;font-variant-numeric:tabular-nums;-moz-appearance:textfield;appearance:textfield}",
			".dshdr-breaker-num::-webkit-inner-spin-button,.dshdr-breaker-num::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}",
			".dshdr-breaker-num:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#4d6bfe);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 22%,transparent)}",
			".dshdr-breaker-unit{font-size:12px;color:var(--dsw-alias-label-tertiary,inherit);white-space:nowrap}",
			"@media (max-width:520px){.dshdr-plan-row{grid-template-columns:minmax(0,1fr) auto 36px}.dshdr-plan-time-col{display:none}.dshdr-plan-grid{grid-template-columns:minmax(0,1fr);gap:6px}}",
			...ClaudeTheme.styleRules(),
		].join("");

		// 样式必须跟随本次工厂执行更新。旧实现「同名标签存在就跳过」会在 HMR/插件重载后
		// 留下旧 CSS：新 JS 已渲染行内编辑，旧 .dshdr-field 仍按列排列（2026-12-01 真机）。
		// 标签只创建一个，但每次都用本次 CSS 覆盖其内容。
		function inject() {
			if (typeof document !== "undefined") {
				let tag = document.querySelector("style[data-plugin-css=" + JSON.stringify(CSS_TAG_ID) + "]");
				if (tag === null) {
					tag = document.createElement("style");
					tag.dataset.pluginCss = CSS_TAG_ID;
					document.head.appendChild(tag);
				}
				tag.dataset.plugin = ID;
				tag.textContent = CSS;
			}
		}
		return { tagId: CSS_TAG_ID, css: CSS, inject };
		})();
		Styles.inject();
