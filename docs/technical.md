# dsh-desktop-restart 技术参考

> 面向开发者与维护者（也供 AI 助手查阅）：行为规则、实现原理、状态契约、接口、安全模型、平台差异、测试与验收边界。
> 面向用户的简明说明见 [README](../README.md)。

## 第一部分：行为规则与细节

### 它拦得住什么

「能重启」不等于「该重启」。应用自己的退出流程会先问宿主「现在停掉会打断什么」，
有就弹窗问用户；而本插件走的是直接结束主进程，绕过了那道检查。于是补上等价的两道守卫：

| 守卫 | 判据 | 挡住谁 | 出路 |
| --- | --- | --- | --- |
| 有任务在跑，或无法核实 | `agents` + `jobs` 两个服务 | 各会话、工具调用、排队消息、后台任务 | 正常请求转为等待；倒计时中出现新工作会暂停并询问；额外确认后可立即执行 |
| 插件正在安装/更新 | `<profile>/.plugin-manager/run.json` 里的进程**此刻还活着** | 内置插件管理、插件市场、任何 `dsh plugin` 操作 | **硬拦**，带 `?force=1` 也不放行 |

两个细节值得单独说：

- **判据是「进程还活着」，不是「记录文件在不在」。** `run.json` 在应用被硬杀后会残留，
  拿「文件在不在」硬拦会把重启按钮永久锁死。
- **任务变化由宿主判定。** 等待时每 5 秒复查，倒计时中最多每秒复查。发现新工作只创建一个
  询问标识，询问给三个选项：继续等待 / 立即重启 / 取消。继续等待会重新计算完整倒计时，
  但不延长原总期限。

---

### 已知限制

先说它不会做什么：

写清楚边界，比堆功能更能说明一个插件靠不靠谱：

- **不替你恢复被打断的工作。** 不续跑对话、不重放工具调用、不向会话投递消息。
- **不冒充「界面停机时间」。** 面板给的是「交接耗时」，不是逐帧量出来的窗口黑屏时长。
- **不在无法核验时盲杀。** 身份对不上、进程表读不全、权限不够 —— 一律中止并记录原因，
  而不是「大概是它，杀掉试试」。
- **不删除任何快照文件**（除非你在设置里显式打开删除候选，且二次确认）。
- **不提高请求头上限**，也不改应用的鉴权策略。
- **不在重启期间监控任务时挂在宿主进程里**等它自己重启 —— 那会把监控一起收掉。
  这是设计选择，也是踩过的坑。

---

### 出问题了怎么办

重启偶尔会没能顺利收尾：旧实例没退出、新实例没来得及确认、或中间记录被磁盘清理工具/杀软动过。
这时面板会给一句人话说明原因，并留一份**脱敏诊断**（不含进程路径、命令行或凭据）。

| 你看到 | 什么意思 | 怎么办 |
| --- | --- | --- |
| 结果未知 | 回执没拿到，应用可能已经起来了 | 先看窗口；正常就点「标记已读」 |
| 操作状态记录缺失 | 中间记录读不出来了 | 确认窗口正常后点「我已核对，清除重启状态」 |
| 记录读不出开始时间 | 状态可能已过期 | 核对窗口是否恢复，必要时手动重开 |
| 旧实例未能关闭 | 主进程没退出，重启已中止 | 手动结束该进程后再试（原因会写清是「仍在运行」还是「无法探测」） |
| 身份无法核验 | 杀软拦截了进程查询 | 放行后重试，或手动重启 |

两条省心的规则：

- **重启成功后，之前留下的「结果未知」会自动结案**，收进折叠的「已读诊断」——
  成功本身就是对之前疑问的回答，不该用告警色一直挂着。
- **诊断记录本身永不自动删除**，只回收「已读」且超出保留数量的最旧记录。
  删掉对应「已读」标记即可恢复原状。
- **「已读诊断」可以一键清空**：展开后右侧有「清空已读诊断」。它只删已读，
  未读记录一条都不动 —— 未读是你还没看见的告警，清掉等于把它们藏起来。

---

### 附带的三件小工具

和重启没有直接关系，只是搭这趟车一起发。**都能单独关掉。**

#### 登录数据体检

DSH 每启动一次会存一份登录凭据，这些不自动清理；攒多了可能让应用**启动失败**。

设置里显示上次检查的结果：占了多少、上限多少（16 KiB）、几条。**默认只在通过本插件重启时检查**
（那时数据库没被占用）。

> 检查与备份一律**只读**打开数据库。**只有你开启「清理旧登录令牌」时才会写库**——
> 那一步会先备份，再把多余的 `dsh-auth-*` 收到最新 3 条；备份失败这一轮就不删。

#### 遗留临时文件预览

DSH 做改动对比时会在系统临时目录留下快照副本，异常退出可能残留。

**默认只扫描预览，不会自动删除** —— 因为无法可靠判断哪个副本还在被别的实例使用。开启「允许删除候选项」并二次确认后才会真正删除；预览与清理结果只展示本次一致结论，已删除候选会立即从待清理列表中移除，绝不同时显示「已删除」与「当前仅提供预览」。

#### 定时重启与定时关闭

长时间挂着之后重启一次，能清掉累积的内存和上下文；晚上收工则想让它自己关。
两种都能设，默认都关闭。

**设过的时间会一直留着。** 关掉开关只是让它暂时不生效，时间不会消失，下次打开还在 ——
不用每回都重新填一遍。

- **定时重启**：每隔 N 小时，或每天固定时间，两种可同时开。有任务在跑时会等空闲
  （最多 30 分钟），等不到才跳过这一次。
- **定时关闭**：只能设每天固定时间。有任务在跑时**同样先等空闲**（最多 30 分钟），
  等不到才跳过 —— 不会一有活就放弃。关闭后不会自动重开，第二天需要你手动打开。
- **定时计划（`schedPlans`，issue #11；2026-12-28 合并为一张卡片）**：设置页只有一张「定时计划」卡片 ——
  顶部保留「每隔 N 小时重启」一行（`schedRestartHours`，按运行时长算，不是日历时间），下面是最多 12 条日历计划，
  可自选操作（重启 / 关闭）、具体年月日与时间（自绘深色 `DateField` + `TimeField`）以及重复方式：
  - `once`（仅一次）：到点只执行一次；执行、错过、超时或跳过后自动记入 `fired`（`plan:<id>@YYYY-MM-DD HH:MM`）并自动停用（`enabled: false`）。等待空闲或推迟期间保持启用，不提前取消。
  - `daily`（每天）、`weekly`（每周多选星期，默认锚点星期）、`monthly`（每月）、`yearly`（每年）、`custom`（每 1–365 天/周/月/年，周模式支持多选星期）。
  - **日历边界规则**：
    - 月末锚定：`plan.date` 的日作为锚点，小月自动取当月最后一天、大月恢复（例：`2026-01-31` 每月 → `02-28` → `03-31` → `04-30` → `05-31`）。
    - 闰年 2 月 29 日：`2024-02-29` 每年 → `2025/2026/2027-02-28` → `2028-02-29`。
    - 跨年：按本地公历连续计算；界面显示跨年时刻时自动带年份。
    - 时区 / 夏令时：均按本机本地时间触发；日/周步进基于 UTC 整数日序号计算，避免跨 DST 漂移；秋季拨慢重复时刻依赖 `fired` 键最多触发一次；春季拨快不存在的时刻随 JS `Date#setHours` 顺延。
  - **与现有安全边界一致**：等空闲 30 分钟、提前 60 秒提醒、推迟/取消本次、120 秒执行窗口错过不补跑并记录 `missed`、同刻冲突关闭优先、安装/更新硬拦、平台鉴权；自动重启熔断（默认 1 小时内 2 次，可在「执行与提醒」里改次数/窗口或关闭）触发时，除停用 `hours` 与 `restartAt` 外，也会停用所有 `kind === 'restart'` 的日历计划（`shutdown` 计划仍保留）。
  - **写入接口与升级兼容**：通过 `POST /dsh-desktop-restart/api/prefs` 的 `schedPlanSave` / `schedPlanToggle`+`schedPlanEnabled` / `schedPlanForce`+`schedPlanForceValue`（`0|1|auto`）/ `schedPlanDelete` / `schedPlansClearEnded=1` 原子操作计划（`schedPlansClearEnded=1` 仅清理已过期且已停用的一次性计划，无匹配不写盘），严格校验公历日期、时间、间隔、星期与过期 `once`；每条日历计划支持可选 `force` 布尔值覆盖全局 `schedForce`（缺省跟随全局）。「执行与提醒」提供可配「自动重启熔断」（`schedBreakerOn` 默认开、`schedBreakerWindowMin` 15–240 默认 60、`schedBreakerMax` 1–10 默认 2）；旧 `sched*` 设置与 `schedule-state-<profile>.json` 无缝兼容，损坏的单个 `schedPlans` 条目会在解析时安全跳过，不影响其它计划。
  - **旧「每日定时」并入（`schedMigrateLegacy=1`）**：升级后首次切到「设置 → 定时」页签时客户端自动调用（带并发防重锁；未切到定时页签时不静默触发），宿主把 `schedRestartAt` / `schedShutdownAt`（连同开关状态）转成 `repeat: 'daily'` 的日历计划（id 为 `legacy-restartAt` / `legacy-shutdownAt`，日期锚点为迁移当天），并清空旧字段。迁移**先**将当天已触发的旧 `fired` 键（`YYYY-MM-DD HH:MM`）持久化为新计划 `fired` 键（失败则不清空旧字段，防止同日重复触发），**再**原子写设置文件清空旧值。若存在进行中的定时等待 / 推迟 / 重启请求、`scheduleUnavailable`、`scheduleRollbackFailed`，或现有计划数 + 待迁有效旧规则数超过 12 条（整批不半迁移），迁移返回 `deferred: true`（附 `reason`）且不写盘、旧字段原样保留；设置文件不可读返回 `503`。`/status` 的 `schedule.legacyMigrated` 为 `true`（旧字段无有效 `HH:MM` 值）时界面不再显示旧的两行。
  - **卡片交互与展示**：与上方「间隔重启」共用 4 列固定网格（内容 / 对齐时刻芯片 / 编辑 / 开关），「删除」（两击确认）与「复制」收进编辑弹窗底部左侧；点某条计划的「编辑」会打开**居中编辑弹窗**（`ReactDOM.createPortal`，原列表行不动），支持 `Esc` 关闭（子选择器弹窗打开时优先关闭子弹窗）。重复方式使用自绘深色下拉 `RepeatSelect`；选「每天」时隐藏「开始日期」；`DateField` 支持 `YYYY-MM-DD` 直接输入、年/月跳转与「今天 / 明天 / 下周」快捷项，`TimeField` 弹窗顶部支持 `HH:MM` 直接输入。编辑器实时预览接下来 3 次触发时刻，并在保存前提示重叠、相隔 <1 分钟、1 小时内可能触发熔断，以及「已有完全相同的计划」的风险。列表支持快捷相对时间创建（30 分钟后 / 1 小时后 / 2 小时后 / 今晚 23:00 / 明天 04:00）、行内「等空闲 / 直接执行」标签、统一计数（含间隔重启）及「清理已结束」按钮。重启面板的待执行条在存在多条后续定时时提供可折叠的「还有 N 条后续定时」列表。
- **间隔重启顺延的恢复（2026-12-28）**：反复点「取消本次」会把间隔重启的 `intervalAfter` 越推越远。`/status` 的 `scheduleIntervalDeferred` 给出当前顺延时刻时，「间隔重启」行下会显示「已顺延到 … · 恢复原计划」；点它调用 `POST /dsh-desktop-restart/api/prefs?schedResetInterval=1`（只能单独传、值必须为 1）清掉 `intervalAfter`，下一次间隔按「启动满 N 小时 / 上次自动重启 + 4 小时」重算。
- **允许强制执行**（默认关）：上面「等空闲」是指定时间到了、但有任务在跑时的默认做法。
  打开后，定时重启和关闭都可能打断正在生成的内容。插件正在安装或更新时，仍会阻止关停。
- **执行前提醒**（默认开）：到点前 60 秒，面板上会出现「42 秒后关闭」并逐秒倒数，
  标题栏和侧栏入口同时变色。关掉它就彻底安静 —— 但也就没有倒计时了。
- **入口标记**（默认开，挂在「执行前提醒」下面）：侧栏和面板入口的小圆点、标题栏的着色。
  只嫌那些颜色碍眼、又不想丢掉提醒，就单独关这一项。

**到点前想反悔，有两种拦法，别混：**

| 你想的 | 点这个 | 效果 |
| --- | --- | --- |
| 手上这点活还差一会儿 | **推迟 30 分钟** | 只把这一次往后挪，定时规则不动 |
| 这次不想让它跑 | **取消本次** | 每日定点跳过本次。间隔重启从原计划和当前时间中较晚的那个时刻起，再等一个完整间隔 |
| 以后都不想要了 | 设置页那个开关 | 彻底停用，时间仍然留着 |

面板上那条「定时关闭 · 明天 08:00 / 不操作将按时执行」是一直挂着的，不用等到最后一分钟
才看得见；两个按钮就在旁边。**什么都不做，就按原时间执行** —— 不理它不会让它跳过。

推迟期间，其他自动关停会让位。停用或改动对应规则后，旧推迟失效。取消只针对面板上显示的那一次。
等待空闲时重载宿主，仍按原来的 30 分钟期限继续等待。已超时或规则已变的任务不会补跑。

间隔重启要求宿主已运行至少 10 分钟，且距上次自动重启至少 4 小时。**每日定点不受最小间隔限制**。
一小时内自动重启满 2 次后，两种自动重启规则都会停用，定时关闭仍保留。

**定时准不准也记下来了（2026-12-11 起）。** 每次定点执行后，计划时刻与实际触发时刻都会落进
`schedule-state-<profile>.json` 的 `lastFire`，面板显示「上次定时：今天 08:00 · 实际 08:00:03
（+3 秒）」；偏差小于 2 秒按「准时」讲，不拿毫秒数烦人。间隔型定时没有固定计划时刻，不记偏差。

**错过的定时会说明原因（2026-12-11 起）。** 到点时应用没开、或者应用在跑但错过了
120 秒执行窗口，这一次就不会补跑 —— 但也不再静默：面板上会出现一行
「重启未执行：今天 08:00（到点时应用未运行）」（若是用户修改规则导致原定计划取消，则明确提示「原定 … 的重启/关闭已取消（定时规则已更改）」），记录落在 `schedule-state-<profile>.json`
的 `missed` 里（只留最近 20 条，界面只解释 36 小时内的）。以前这两种情况都是悄悄跳过，
事后完全分不清「跑过了」「没开机」「根本没配」。

#### 重启历史

面板顶部多一格「上次窗口恢复」（老记录无 `windowMs` 时按实标为「上次等就绪」）：最近一次恢复花了多久，保留 1 位小数并与下方结论/历史统一口径，一眼知道这次大概要多久 —— 它和
倒计时并排，所以只讲最近一次，不放 10 次平均（那会把「过去多慢」读成「预计还要等多久」）。
界面上「重启用了多久」只有一个口径：**窗口关闭到窗口重新出现**（`windowMs`），
也就是你眼睛看到界面消失、再看到它回来的这段时间。它不含关前那几秒的身份核验与
优雅关闭，也不含窗口回来之后页面加载、握手的那十几秒。

**各阶段耗时也列出来了（2026-12-11 起）**：最近一次重启下面会显示**各阶段累计耗时**及分步明细（如「各阶段累计耗时：12.9 秒（核验 2.7s · 关停 2.1s · 等端口 306ms · 拉起 2.5s · 等就绪 5.2s · 收尾 3ms）」）。「这次为什么慢」不用再翻记录文件 ——
一眼能看出是卡在关停、拉起还是等页面就绪。老记录没有这些字段时这一行不显示。

下方的历史卡片按**当前 `profileId`** 统计并展示近期记录（兼容缺少 `profileId` 的合法旧记录，排除明确属于其它 `profileId` 的记录）：标题行按实际统计口径写明（`窗口恢复耗时` 或 `等待就绪耗时`）及近 10 次有效样本的**中位、平均、最快、最慢**，
接着是本次成功重启与中位的同口径 1 位小数对比（持平时明确显示「与中位数持平」，不显示「比中位快/慢 0.0 秒」），以及每次一行明细（时间、按同一口径显示的耗时、结果；同口径缺失的条目显示 `—`，不偷偷代入另一口径）。明细里的「约」
表示那是一条未选定单一指标的 0.4.15 之前老记录，退回用「拉起→回执」近似。

排查单次重启时，请对照同一编号的 `op-<id>.json`（执行阶段和结果）与 `ack-<id>.json`（宿主就绪和页面回执）。旧版记录可能把回执保存在 `op` 中。公开诊断摘要只检查最近 3 条记录，并标明其中的有效样本数。

明细上方还有一行**耗时趋势**：左→右由旧到新，柱高与标题摘要、本次对比严格使用同一个成功口径
（优先统一比较 `windowMs`；仅当样本均无 `windowMs` 时才统一使用 `stages.readyWait`，绝不混比）。
仅成功重启（`ok`）绘制绿色柱状条（最新一条加深）；定时关闭（`stopped-by-schedule`）、失败（`failed`）、结果未知
以及缺少该口径耗时的条目不参与中位数统计，并在趋势中留一根虚线空位（`null`），不按 0 或满高柱画 ——
0 高度会被读成「这次很快」，而真实测得的 `0ms` 成功样本会按基线高度如实保留。有效成功样本少于 3 次时不绘制趋势。

只统计**插件发起**的操作 —— 手动退出重开不会记录，所以叫「插件重启历史」。
「近 10 次」按**记录条数**算，失败（红）、「结果未知」和定时关闭（黄）仍会保留在下方明细列表里（定时关闭、失败及
「结果未知」不参与成功耗时统计与「上次成功重启」代表值），所以 10 条里有效耗时样本可能少于 10。
**记录一直在跑**，不受任何开关影响；设置页那一行的开关只决定面板上显不显示这张卡片。

#### 隐藏账号菜单里的「意见反馈」

账号菜单里「设置」下面紧挨着「意见反馈」，点它会跳外部网页，容易误点。

打开这个开关可以藏起来（**默认不藏**）。认不出菜单项时什么都不做 ——
宁可留着，也不误伤别的项。

#### 隐藏右下角的「NodeJS 诊断」按钮

右下角那个圆形仪表盘按钮是内置的 `@deepseek-ai/dsh-experimental-inspector` 挂在 `shell.overlay` 上的悬浮启动器
（`button[aria-haspopup="menu"]`，中文 `aria-label` 是「NodeJS 诊断与 Host CPU 采样」，有未读 CPU 采样时会带条数）。
它不是本插件的节点，也没有稳定 id：按内置 8 种语言的 `aria-label`（前缀匹配），或「CSS Modules 哈希 `*_launcher` +
`aria-haspopup="menu"`」识别，设成 `display:none` 并打 `data-dshdr-hidden-inspector` 标记。
开关默认关闭（设置项 `hideNodeInspector`，`POST /api/prefs?hideNodeInspector=1|0`，`/status` 回 `hideNodeInspector` /
`hideNodeInspectorStored`）；打开时先扫一遍现有节点，再用 MutationObserver 盯后续挂载（按钮可能比插件晚出现），
关闭时只恢复带我们标记的节点。**只隐藏这个悬浮按钮**，不改它的功能，`Ctrl+Shift+.` 仍可打开开发者工具。

#### 与 Claude 风格主题（dsh-claude-style）共存（2026-12-20）

Claude 风格主题（本机 0.23.4）的「页脚接管」（`body[data-dsh-claude-footer-takeover]`）会重新排侧栏底部：
`.wtg9ga_footArea > .wtg9ga_footerActions` 被设成 `0×0`、字号 0；`sidebar.footer.action` 里的入口被主题的 JS 打上
`data-dsh-claude-footer-entry` + `data-dsh-claude-footer-hidden`（`display:none !important`），再 clone 一份静态副本
放进左下角账号弹层（`.dsh-claude-account-inject` → `button.dsh-claude-popover-item`）。

**最终做法（用户 2026-12-20 傍晚「进账号菜单太麻烦」、随后「账号菜单的点击不要进面板，想用账号菜单重启按钮的人也要能用」后定稿）：**

1. 侧栏底部的入口留在原地（CSS 恢复显示，和默认主题一样点两次确认）。
2. 账号弹层里不再用主题那份静态镜像，换成我们自己的**实时**重启项（同样两步确认、文字跟着状态变）。

- **底部入口恢复显示**（`lib/client.js` 的 `CSS` 数组末尾两条，均以 `html body[data-dsh-claude-style][data-dsh-claude-footer-takeover]` 开头，
  默认主题不可能命中；选择器前加 `html` 是为了在同为 `!important` 时压过主题规则的特异度）：
  - `… [data-dsh-claude-part~="foot-area"]>[data-dsh-claude-part~="footer-actions"]{display:flex;align-items:center;flex-wrap:wrap;gap:4px;position:static;width:auto;height:auto;margin:0;padding:0;font-size:14px;line-height:normal;overflow:visible}`
    把主题清零的 footer-actions 恢复成普通横排容器（用的是主题自己写在节点上的 part 标记，不依赖宿主 CSS Modules 散列类名）。
  - `… .dshdr-foot[data-dsh-claude-footer-hidden]{display:flex !important}` 让带主题 hidden 标记的 `.dshdr-foot` 仍然显示（属性保留）。
    细轨（`data-rail="1"`）下照旧是 36×36 圆形图标、隐藏文字。
  - 主题若升级改了这套标记/机制：规则不命中 → 回到主题隐藏的状态，此时下面的账号弹层兜底仍有效。
- **账号弹层里的实时重启项**（`probeClaudeMenu(trigger, menu)`；`probe()` 里 `skinRedrawsMenu(menu)` 为真时走它）：
  主题的静态镜像 `button.dsh-claude-popover-item[data-action-index]` 的 `__dshActivator` 指向 `.dshdr-foot` 里的按钮 →
  用这个引用认出它并 `display:none` + `aria-hidden`。然后在 `.dsh-claude-account-inject` 的账号名头部
  `.dsh-claude-account-popover-header` 之后插入 `createAccountRestartItem(seed.className)`（与默认主题账号菜单同一个工厂：
  `role=menuitem`、沿用宿主「设置」项的 class、订阅 `restartStore`、点击 `press()`）。idle「重启应用」→ 第一次点 `phase=warn`
  「稍等…」900ms（`WARN_ARM_MS`）→「仍要重启？」红色可点 → 超时回 idle；无任务时 `confirm`「确认重启？」。
  菜单不关（我们自己的按钮 `stopPropagation`，不经过主题那个「先 close 再 click」的监听）。
  菜单关闭（aria-expanded=false / 节点被移走）时 `cleanup`：取消订阅、移除节点、恢复镜像的 `display` 并 `disconnect` observer。
  注入失败/中途失效时镜像仍在（可见）→ 它的点击走兜底 `footerClickFromClaudeMirror()`（主题接管且
  `.dsh-claude-account-inject` 在 DOM 里 → `openPanelByLayout()` 开重启面板，总比看不见的两步确认强）。
- 底部按钮直接点（弹层没开）→ `action.press()`：第一次变红（`--dsw-alias-state-error-primary`，Claude 主题下是 #f25a5a），再点才执行。
- 其它外观不用特例：主色、警告色、成功色、卡片底色、字号都走官方 token（Claude 主题把主色改成 #d97757，我们自动跟随）。
  设置页文案不变（入口还在底部，「点两次直接重启」仍准确）。

#### 解耦重构：ClaudeTheme 逻辑模块 + 共用外观函数（2026-12-21 晚）

单文件约束：宿主只下发一个 client.js，没有构建步骤，boot-regression.mjs 断言 lib/ 只有 client.js / helper.cjs / index.js / sweep.js 四个文件，smoke.mjs 断言 client.js 只注册 1 个 factory —— 所以主题适配不能做成独立文件，而是做成**同一文件内的逻辑模块**。

- **第一刀**（lib/client.js §5.5，ClaudeTheme IIFE）：私有常量（TAKEOVER_ATTR / STYLE_SCOPE / PART_ATTR / 各主题选择器 / 两条 STYLE_RULES）、buildItemDecorator(seed)（从原生项提取包裹层、图标、文字的类名与 part，返回装饰回调）；对外窄接口 { styleRules, isActive, footerClickFromMirror, ownsMenu, probeMenu }。通用代码只通过接口调用：CSS 数组 ...ClaudeTheme.styleRules()、SidebarRestartAction.onClick 调 ClaudeTheme.footerClickFromMirror()、probe() 调 ClaudeTheme.ownsMenu(menu) / ClaudeTheme.probeMenu(trigger, menu, hooks)；active.claude 改为通用字段 active.themed。createAccountRestartItem(baseClass, decorate) 不再感知主题（去掉 themeOptions 与 data-dsh-claude-part 硬编码），Claude 的包裹层/类名由 decorate 回调组装；默认主题不传 decorate 时 DOM 与返回值不变。ClaudeTheme 之外的运行时代码没有 Claude 专属选择器或名字（仅保留历史说明注释）。
- **第二刀**（共用外观）：DANGER_COLOR、entryLabelOf(action, entry)、entryAppearanceOf(action, entry) 返回 {label, phase, disabled, busy, danger, color, title}（entry ∈ account / footer / header）；HeaderRestartButton、SidebarRestartAction、createAccountRestartItem 三个入口都改用这个纯函数，只负责挂位置与绑点击。footer 的 label 仍走 footerLabelOf(action)（默认主题与 Claude 主题同样切字）。
- 测试接缝：client-harness.mjs 暴露 entryAppearanceOf（window.__testEntryAppearanceOf）；issue3-regression.mjs A2 从源码文本 grep 改为行为断言（account/footer/header 的 confirm/warn danger=true、color 匹配 state-error-primary、idle 不染；并真实点击账号菜单注入项验证染色）。
- 验证：lint 0 错；npm test 全过（客户端 307、issue3 5、label-order 2 等）；无头 Chrome 真机冒烟：底部入口与账号菜单注入项的外观/点击/两步确认与解耦前一致（注入项包裹层、菜单行等距 32、点击后「稍等…」→「仍要重启？」）。

#### 全量结构重构（2026-12-21 深夜，Antigravity He）

目标：继续把通用逻辑按「逻辑模块 + 窄接口」抽离，降低后续开发维护成本；**不改对外行为**。仍受单文件限制：客户端只能同文件内 IIFE 模块；宿主 index.js（ESM）与 helper.cjs（CJS）是真文件。

**客户端 lib/client.js（8130 行）**：
- §3 `I18n` IIFE（L196–1213）：冻结的 zh/en 字典 + `t()`；文案逐字未改。
- §4 纯文案/判定 helper 按域分组 4.1–4.5（守卫解析 / 状态与交互 / 无障碍与播报 / 时间与定时 / 等待与结果），只归位。
- §5 `Prefs` IIFE（L2023–2468）：入口开关缓存/一次迁移 + `hideContact`、`hideInspector` 两套 DOM hider。
- §5.5 `ClaudeTheme`（保留原样）。
- §6 `Styles` IIFE（L2681–3179）：`CSS_TAG_ID`、CSS 表（含 `...ClaudeTheme.styleRules()` 拼接）、幂等注入。
- §7 `HostApi` IIFE（L3180–3553）：fetch / status / prefs / restart / ack 等请求层。
- §8 `createRestartStore` 状态机核心保持原样（按其自述：风险最高，不动）。
- §10：`Views` 命名空间（actions / header / footer / panel / settings / overlay）；`createAccountMenu(deps)`（L7640 起，通用账号菜单模块，含原生注入 + 主题分支衔接，返回 `{start, setTraceEnabled}`）；`createEntryRegistry(deps)`（L7933 起，入口注册/开关/对账/清理，返回 `{switches, stored, applyEntries, clearEntries, safeInject, reconcileStatus, dispose}`）；claude 之外的 `footerLabelOf` / `entryAppearanceOf` 仍通用。

**宿主 lib/index.js（4923 → 4004 行）**：新增 `lib/host/` 四个 ESM 子模块（`boot-regression` 白名单精确列出这 4 个文件）：
- `lib/host/schedule-core.js`（250 行）：SCHED_* / WAIT_MAX_MS、localDateOf / localTimeOf / scheduleConfigOf / scheduleDecision / schedulePlan / nextSchedule* / waitingDecision 等定时与等待纯函数。
- `lib/host/platform.js`（239 行）：pickCookieDatabasePath / platformUnsupported / trustRequest / admitFence / rejectionFence / createPlatformFence / describeFenceRefusal / describeProcess / describeFileError / lockAgeMs / staleLockDecision 等平台与安全栅栏。
- `lib/host/records.js`（150 行）：RESTART_RECEIPT_WINDOW_MS / OP_SCHEMA / OP_STAGES、restartReceipt / writeJsonAtomic / isRecoveryEligible / interruptedSummaryOf / opSummary / sweepSummaryOf / appendCappedLog。
- `lib/host/settings.js`（51 行）：ENTRY_KEYS / readEntries / persistedEntriesOf / readSettingsFromFile / writeSettingsCheckedToFile。
- `lib/index.js` 保留全部导出：`__test`、`apply`、`inject`（`__test` 58 个键不变）；`apply()` 内部的闭包状态机（waiting/countdown/paused/executing、定时轮询、sweep 控制等）**没有**工厂化，仍是一个闭包（约 2707 行）——这是刻意保留的风险边界。

**lib/helper.cjs**：只加了 8 行分区注释（G1–G8：常量与平台约定 / 监听端口解析 / 进程身份与树 / 窗口探测与系统通知 / 认证 Cookie / 操作记录校验 / 脱敏与确认 / 启动主流程），逻辑未动。**lib/sweep.js** 原样未动。

**测试/守卫改动**：`scripts/boot-regression.mjs` 白名单放宽为 `lib/` = `client.js, helper.cjs, host, index.js, sweep.js` 且 `lib/host/` 必须恰好是那 4 个文件（仍是严格白名单）；`scripts/host-regression.mjs` 与 `scripts/wallclock-countdown.mjs` 的 VM 加载器加 `loadHostSubmodule` 真实加载 `./host/*.js`（不是桩）；其余测试文件未改（client-regression / issue3 / label-order / opt02 / account-menu-dom / client-harness 保持）。

**验收（主会话独立执行）**：`node --check` 全部文件 OK；`npm run lint` 0 错；`npm test` 退出码 0（smoke 142、client 307 含 ok 305/306/307、issue3 5、label-order 2、boot 6、opt02 7、withinBudget true；日志 `%TEMP%/dshdr-npm-test-20261221-full-refactor.log`）；`node --input-type=module -e "import('./lib/index.js')"` 在真实 Node 解析成功（exports: __test, apply, inject；__test 58 键）。无头 Chrome 真机冒烟（GUI 56277，Claude 主题）：底部入口 268×42 idle「重启应用」→ 点一次「稍等…」→「仍要重启？」红色；重载后账号菜单注入项 wrapper `i9XceG_itemWrap` / `menu-item`、h32、pad 2px 7px、radius 6、图标 i9XceG_itemIcon 灰色、文字 i9XceG_itemLabel，三行 top 993/1025/1057 等距 32；点注入项菜单保持打开「稍等…」→「仍要重启？」。已重载恢复 idle。
- 仍未提交、版本 0.6.4、未发版；无头 Chrome 已关闭。

#### 第二阶段结构重构：宿主 apply() 工厂化 + helper 拆模块（2026-12-21 深夜，Antigravity He）

目标：把上一轮保留的两块硬骨头做掉——宿主 lib/index.js 的 apply() 大闭包、lib/helper.cjs 拆成真实模块；**不改对外行为**。

**宿主 `lib/index.js`（4004 → 1916 行）**，apply() 从 2707 行缩到约 614 行，新增 5 个 `lib/host/` 子模块（`boot-regression` 白名单新增并精确列出）：
- `lib/host/diagnostics.js`（190 行）：`createDiagnosticsService(deps)` → `{diagnosticsText}`。
- `lib/host/sweep-service.js`（291 行）：`createSweepService(deps)` → `{sweepDeleteEnabled, sweepEnabled, runSweep, runDeleteSweep, getLast, isRunning, cancelActive, onDeleteToggle, clearBatch, startStartupScan, dispose}`（sweep 状态：sweepLast、sweeping、sweepingKind、sweepControl、sweepActiveBatch、sweepDeleteEpoch）。
- `lib/host/restart-service.js`（597 行）：`createRestartService(deps)` → `{getRequest, setRequest, getPriority, enterPriority, leavePriority, isRestartPreempting, probePid, restartLockPid, restartLockState, lockReclaimable, syncEffectiveOpState, restartState, restartBusy, preparing, hasActiveRequest, clearWaiting, finishRequest, requestSnapshot, armRequest, pauseRequest, waitingRestart, captureInterrupted, scheduleOnce, cancelRequest}`；持有 `restartRequest` / `requestTimer` / `restartPriority` 等状态，重置回调由 index.js 传入。
- `lib/host/schedule-service.js`（417 行）：`createScheduleService(deps)` → `{getState, isUnavailable, isRollbackFailed, getOfferedOccurrences, schedLog, readScheduleSettings, saveSchedState, postponeMatches, scheduleClockContext, rememberOfferedOccurrences, occurrenceOf, scheduleNextView, scheduleRecord, scheduleOutcome, reconcilePendingSchedule, scheduleTick, syncScheduleTimer, restorePendingWait, dispose}`（sched_* 状态与 schedule 定时器）。
- `lib/host/routes.js`（832 行）：`createHostRoutes(deps)` → `{admitSettingsWrite, registerRoutes, registerCommands}`；含 `diagnosticsHandler` / `statusHandler` / `settingsHandler` / `scheduleHandler` / `historyHandler` / `restartHandler` / 更新/重启等处理函数与 7 组 `ctx.webServer.register`、命令注册。
- `lib/index.js` 保留：常量、`export const inject`、`apply()`（创建服务并接线、注册路由、返回清理）与 `__test`（58 键，导出名与含义不变）。
- 刻意保留在 index.js 原处的：`authCookieHealth`（`prune: settings.authCookiePrune === true`）、`executionRefusal`、`scheduleExecution`（`options.force === true` 与 `pruneState` 语义与 authCookieHealth.prune 耦合）、以及 pendingCountdown 等少量共享状态（`syncScheduleTimer`、`restartReceipt` 捕获、`ctx.effect` dispose 收尾等）。

**`lib/helper.cjs`（3069 → 1316 行）+ `lib/helper/`（5 个 CJS 子模块）**：主流程 `performRestart`、`start`、`module.exports`（41 个导出，与拆分前逐字一致）保留在 helper.cjs；子模块：
- `relaunch.cjs`：normalizePath / tokenizeCommandLine / tokenizePosix / parseProxyServer / parseScutilProxy / readSystemProxy / readSystemProxyDarwin / applyProxyPolicy / launchEnvFrom / relaunchArgs*。
  - **系统代理策略（2026-12-26 issue #10）**：Windows `ProxyServer` 与 macOS `scutil --proxy` 统一解析为 `{ http, https, socks }` 后再由 `applyProxyPolicy` 写入（兼容旧 `{ enabled, server }` 入参）。支持单一 `host:port`、已带 `scheme://` 前缀（大小写不敏感、不再双重拼接）、分号分隔分协议及「裸默认 + 分协议」混写、IPv6 `[::1]:port` 与 `user:pass@host:port`。`https=`/`HTTPSProxy` 缺协议时默认补 `http://`（WinINet/本地代理端口为明文 HTTP CONNECT；显式 `https://` 原样保留）；`socks=`/`socks5=`/`SOCKSProxy` 补 `socks5://`、`socks4=` 补 `socks4://` 并仅写入 `ALL_PROXY`/`all_proxy`，绝不写入 `HTTP(S)_PROXY`；`ftp=` 与未知键忽略。解析不出合法条目时原样保留旧环境并记脱敏说明；清理旧变量时按大小写不敏感匹配；所有日志不输出地址、端口或凭据。暂不做 `ProxyOverride → NO_PROXY` 与 PAC（`AutoConfigURL`）。
- `process.cjs`（480 行）：parseNetstatListeners / parseLsofListeners / processStartMs / descendantProcesses / sameProcessIdentity / missingProcessIdentityFields / processIdentityComplete / parseIntOrNaN / collectIncompleteStats / processIdentityState / identityConflictsOf / inspectSingleTargetProcess / processOf / hostTreeOf / queryApplicationProcesses(Detailed) / verifyTargetProcessForShutdown / queryProcessesPosix(Detailed)。
- `window.cjs`（480 行）：waitForWindowShown* / probeRelaunchWindow* / NOTICE_REASONS / toastScript / sendWindowsNotice / sendMacNotice / platformNoticeSender / createNoticeStore。
- `cookies.cjs`（223 行）：AUTH_COOKIE_KEEP / PRUNE_RETRY_MS / authCookieSample / pruneStaleAuthCookies / checkAuthCookies / writeAuthCookieResult / checkAuthCookiesInWindow / pickCookieDatabasePath。其中 checkAuthCookiesInWindow 的 Worker 入口从 `__filename` 改为 `path.join(path.dirname(__filename), '..', 'helper.cjs')`，确保仍走 `lib/helper.cjs`（那里的 workerData.authCookieCheck 分支在 helper.cjs 主入口里）。
- `records.cjs`（418 行）：TERMINAL_OP_RESULTS / validateOpRecord / parseOpRecordRaw / validateAckRecord / parseAckRecord / validIsoMs / mergeOpUpdate / buildHostAckRecord / projectOpWithAck / redactHandoffFile。
- helper 子模块之间依赖方向：process ← relaunch ← window；cookies → records（无循环）。清理了已迁出的 3 个未使用变量。

**测试/守卫**：`scripts/boot-regression.mjs` 白名单更新为 `lib/` = `client.js, helper, helper.cjs, host, index.js, sweep.js` 且 `lib/host/` = 9 个文件、`lib/helper/` = 5 个文件（仍严格）；`scripts/engine-regression.mjs` 增加 `makeLocalCjsLoader`，fakeRequire 遇到 `./helper/*.cjs` 在 VM 沙箱内解析真实文件；`scripts/host-regression.mjs` 增加 `submoduleOverrides` 以便用例仍能把「复制 schedule 参数」的夹具注入 `lib/host/restart-service.js`，并把 3 个纯函数用例改为对抽取后模块做等价断言；`scripts/wallclock-countdown.mjs` 加载器上一轮已支持 `./host/*.js`。`lib/client.js`、`lib/sweep.js`、`lib/host/{platform,records,schedule-core,settings}.js` 本轮未动。

**主会话独立验收（2026-12-21 23:56–）**：全部改动源文件 `node --check` OK；`npm run lint` 0；`npm test` 退出码 0（日志 `%TEMP%/dshdr-npm-test-20261222-phase2.log`：smoke 142、client 307 含 ok 305/306/307、issue3 5、label-order 2、boot 6、opt02 7、withinBudget true）；真实 Node：`import('./lib/index.js')` → exports `__test,apply,inject`，`__test` 58 键；`require('./lib/helper.cjs')` 导出 41 键，与 HEAD 原版逐项相同（无 missing/added）。`lib/client.js` 本轮未改（无头真机冒烟沿用上一轮结果：本轮不重复）。

#### 第三阶段结构重构（收尾）+ 标题栏等待/取消 UI 修复（2026-12-22 凌晨）

**第三阶段重构（Antigravity He，主会话独立验收通过）**：
- 客户端 `lib/client.js`（8130 → 7970 行）：§8 拆为 §8.1 `RestartStateCore`（纯状态形状/迁移/轮询判定，无 DOM/网络/定时器）与 §8.2 `createRestartStore`（副作用层：轮询、定时器、请求、toast、恢复回执），store 对外 API/字段不变。§10 组件拆出 `RestartPanelCore` / `BehaviorFormCore` / `SweepCore` / `SettingsCore` 等纯逻辑 Core 模块 + 薄视图组件；`Views` 导出名不变。
- 宿主：`lib/index.js` 1916 → 1741 行；`lib/host/routes.js` 832 → 431 行；新增 `lib/host/settings-write.js`（`createSettingsWriter(deps)`，接走 `admitSettingsWrite`）与 `lib/host/execution-service.js`（`createExecutionService(deps)` + `adoptLegacySettings` / `recordStartupHostAck`，接走 apply() 残留的 `executionRefusal` / `scheduleExecution` / authCookieHealth 等）。`lib/host/` 当时 11 个文件；`lib/helper/` 新增 `flow.cjs`（1026 行，`performRestartCore` 按阶段拆分），`lib/helper.cjs` 1316 → 187 行（薄壳 + 41 个导出不变）。
- `scripts/boot-regression.mjs` 白名单更新：`lib/host/` 11 个文件、`lib/helper/` 6 个文件（仍严格精确）。其它测试脚本本轮未改。
- 验证：node --check 全部通过；lint 0；npm test 退出 0（smoke 142、client 281、issue3 5、label-order 2、boot 6、opt02 7、withinBudget true）；真实 Node import：exports `__test,apply,inject`、`__test` 58 键；`require('./lib/helper.cjs')` 41 键。

**标题栏等待态「取消」UI 修复（2026-12-22 01:0x，主会话直接修改）**：
- 用户反馈：标题栏里一个孤立的「×」和「等待中」看不出关联，不知道 × 是取消这次重启等待。
- `lib/client.js` `HeaderRestartButton`：可取消态（waiting/countdown/paused）把主状态按钮与取消按钮包进同一个 `div.dshdr-header-wait` 药丸（`data-waiting="1"`，1px 内边距、9px 圆角、warn 色 14% 混合底），顺序改为「状态在前、取消在后」；取消按钮不再纯图标，显示 `CancelGlyph(12)` + 可见文字「取消」/「Cancel」（新 i18n 键 `cancelWaitingShort`；`title`/`aria-label` 仍为「取消等待」/「Cancel waiting」，点击语义不变）；等待态可见文案 `labelWaiting` 改为「重启等待中」/「Waiting to restart」（`ariaWaiting` 仍保持「等待中」/「Waiting」4 字以内，避免被皮肤当行标题拉长——smoke 4 字约束）。
- CSS：`.dshdr-header-wait` 药丸规则、`.dshdr-header-wait>.dshdr-trigger--cancel` 文字按钮规则、`.dshdr-cancel-label`；`.dshdr-header-state` max-width 由 72px 放宽到 120px（窄容器 48→84px）以容纳「Waiting to restart」，仍保持有界截断（H6 断言同步更新）。
- `scripts/client-regression.mjs`：更新 H6 宽度断言；新增 H7（等待态主按钮与取消按钮同处 `.dshdr-header-wait` 分组、取消带可见文字、等待文案点明重启；中英文各验一遍；idle 无分组）。客户端回归 280 → 281 条。
- 真机验证（新宿主 pid 19844 + 新客户端，无头 Chrome 连 GUI 61560）：等待态标题栏药丸为琥珀色胶囊「↻ 重启等待中 | ✕ 取消」（主按钮 88×24、取消按钮 53×24、组内间距 1px、同色 rgb(245,158,11)）；真实点击「取消」→ 宿主返回 `waiting:false, state:terminal, reason:cancelled, executed:false`，标题栏恢复 idle「重启」。

#### 标题栏等待态定稿：「悬停变取消」（2026-12-22 上午，主会话直接修改；取代同日的药丸方案）

- 用户反馈与选型：先说「× 与 等待中 没关联」，药丸方案被评「有些违和」；对比候选后用户提出——就在原来那个按钮的基础上，鼠标移上去变成「取消」。
- `lib/client.js` `HeaderRestartButton`：可取消态（waiting / countdown / paused）标题栏只渲染**一个**按钮（原来的主状态按钮，`data-header-main="1"`），并带 `data-cancel-on-hover="1"`。平时显示状态词（`重启等待中` / `5s` / `已暂停`，英文 `Waiting to restart`）；鼠标悬停或键盘聚焦（`:focus-visible`）时原地换成「✕ 取消」（英文 `✕ Cancel`）并出现淡琥珀底。`disabled` 在可取消态改为 false；`onClick` 指向 `action.cancelWait`（paused 带 ask 时走既有 `choice=cancel` 语义）；`aria-label` = 取消等待；`title` = 原详细提示 + ` · 点击取消这次重启等待`（新 i18n 键 `headerCancelWaitHint`）。执行中/不可撤回态仍 disabled，普通态仍走 `action.press` 两步确认。面板与侧栏底部主按钮的锁定语义不变。
- CSS：`.dshdr-trigger[data-cancel-on-hover="1"]` 用 `display:inline-grid` 把「图标+状态」与「✕ 取消」两层叠在同一个格子里（取消层 `grid-column:1 / span 2`），按钮宽度取两者较宽者——悬停时宽度不变（实测 88→88px），不会缩宽导致指针掉出而闪跳。悬停/聚焦时状态层 `visibility:hidden;opacity:0`、取消层显示；`color`/`background` 保持琥珀色。`.dshdr-hc-cancel-label` 是可见文字。旧的 `.dshdr-header-wait` / `.dshdr-trigger--cancel` / `.dshdr-cancel-label` 药丸规则已删除。`ariaWaiting` 仍「等待中」四字以内（smoke 约束）；`labelWaiting` = 重启等待中 / Waiting to restart；`cancelWaitingShort` = 取消 / Cancel。
- 测试（`scripts/client-regression.mjs`）：H1 锁定态断言改为 `data-cancel-on-hover === "1"` 且 enabled；H7 重写为：等待态标题栏只有一个 `.dshdr-trigger`、是原主按钮、带悬停标记且可点、aria-label 是取消语义、内层有可见取消文字、点击只发一次 `cancelWait=1`、空闲态无该标记无取消层；W1/W4 改断言标题栏按钮可点且发取消（paused 带 ask 走 `choice=cancel`），面板/侧栏仍 disabled；W3 改为点标题栏等待按钮发一次取消请求且不进入 confirm。H4/H5 仍通过（headerCancelButton 通过 aria-label 命中主按钮）。
- 验证：node --check OK；`npm run lint` 0；`npm test` 退出 0（日志 `%TEMP%/dshdr-npm-test-20261222-hover.log`：smoke 142、client 281 等）。真机（GUI 54326，Claude 主题，无头 Chrome）：常态按钮 88×26 琥珀色文字「↻ 重启等待中」；真实 mouseMoved 悬停后：状态层 visibility hidden / opacity 0，取消层显示为「✕ 取消」+ 淡琥珀底（12%），按钮仍 88×26（无位移、无闪跳），aria-label「取消等待」；真实点击 → 宿主 `waiting:false, state:terminal, reason:cancelled, executed:false`，按钮回 idle（52×26、灰色「重启」）。截图：`E:\AgentWork\dsh-desktop-restart\claude-skin-20261220\crop\hover-normal-crop.png`（常态）/ `hover-hover-crop.png`（悬停）；选型示意 `header-options.png`。

#### 取消等待体验二轮打磨（2026-12-22 上午，用户选定「全部都可以试试」）

在「悬停变取消」基础上一次做完：取消反馈 + 防误触冷却 + 淡入淡出动效 + 首现提示 + 文案/无障碍补全 + 侧栏底部入口一致化 + 触屏兜底。

- **取消成功后的短暂反馈与冷却**（store 层）：`RestartStateCore.INITIAL_STATE.cancelFlash=false`；`reduceSendResult` 在 `cancelled === true` 时 patch `cancelFlash:true` 并返回 `cancelFlash:true` → `createRestartStore().send()` 调 `startCancelFlash()`：置 `cancelFlash=true` 并用 `window.setTimeout` 在 `CANCEL_FLASH_MS`（1500ms）后复位（`stop()` 清理计时器；`send()` 起始与 `cancelled:false` 均复位为 false）。`getSnapshot()` 暴露 `cancelFlash`。标题栏与侧栏底部在 `cancelFlash===true` 时渲染「✓ 已取消」（`CheckGlyph` + `headerCancelled` 文案，绿色 `state-success-primary`，`data-cancel-flash="1"`，`aria-label=已取消`、`aria-disabled="true"`），不挂 `onClick` → 1.5 秒内连点无效（防误触：避免刚取消、鼠标还在原处又点成重启确认）。
- **悬停文案 / 无障碍**：悬停层由「取消」改为「取消等待 / Cancel waiting」（复用 `cancelWaiting`，删掉不再用的 `cancelWaitingShort`）；可取消态 `aria-label = 取消等待 · <状态>`（如「取消等待 · 等待中」「取消等待 · 倒计时 5s」「Cancel waiting · Paused」），原来只剩动作、听不到状态的问题补上；`title` 仍为详细提示末尾追加「· 点击取消这次重启等待」（`headerCancelWaitHint`）。
- **动效**：状态层/取消层由 visibility 硬切改为 opacity 淡入淡出（.12s），悬停/聚焦时加 90ms 延迟（鼠标路过不闪），悬停底色由 12% 降到 10% 琥珀并带 90ms 延迟 + .14s 淡入；按钮宽度仍用 inline-grid 叠层取较宽者（实测 88→88px 不抖）。`prefers-reduced-motion:reduce` 下新过渡全部关掉。
- **首现提示（可发现性）**：`HeaderRestartButton` 用 `React.useState/useEffect` 监听 `cancellable` 由 false→true：挂 `data-cancel-peek="1"` 约 `HEADER_PEEK_MS`（1400ms），期间 CSS 显示「✕ 取消等待」+ 10% 琥珀底并淡出状态词；到点移除属性后淡回「重启等待中」。空闲/非可取消态无 peek。
- **侧栏底部入口一致化**：`SidebarRestartAction` 在可取消态不再 disabled（`data-cancel-on-hover="1"`）；`entryLabelOf("footer")` 在可取消态返回 `labelWaiting`（「重启等待中 / Waiting to restart」）——与标题栏一致；悬停/聚焦时 CSS 隐藏 `.dshdr-glyph-wrap`+`.dshdr-foot-label` 显示「✕ 取消等待」层（宽版带文字；细轨模式 `[data-rail="1"]` 隐藏文字只留图标）；点击走 `action.cancelWait`（paused 带 ask → `choice=cancel`，既有语义）；取消后同样显示「✓ 已取消」（1.5s 冷却）；`aria-label`/`title` 同样带上动作+状态与提示。新增纯函数 `isCancellable(action)` 供标题栏/侧栏/`entryLabelOf` 共用。
- **触屏兜底 / 减淡背景**：`@media (hover:none)` 下可取消态标题栏常显取消层（opacity:1、状态层 opacity:0）；悬停底色 12%→10%。
- **测试**：`scripts/client-regression.mjs` — `visibleStatusTexts` 跳过 `.dshdr-hc-cancel` 动作层（不再被当成状态词重复计数）；H7 仍验悬停变取消；新增 H8 验 peek 属性 1.4s 后消失、点击取消后 `data-cancel-flash` +「已取消」+ `onClick===undefined`（冷却）+ aria 宣布已取消 + 1.5s 后恢复可点、并验 aria-label 含动作与状态、侧栏底部入口 `data-cancel-on-hover`/文案/点击发取消。R5/W1/W4 跟随侧栏底部新行为更新（不再断言其 disabled；W1 增点侧栏底栏发 `cancelWait=1`）。客户端回归 281→282 条。
- **验证**：`node --check`/`npm run lint` 0；`npm test` 退出 0（日志 `%TEMP%/dshdr-npm-test-20261222-opt.log`：smoke 142、client 282、issue3 5、label-order 2、boot 6、opt02 7、withinBudget true）。真机（GUI 54326，Claude 主题，无头 Chrome；真实 API 造等待态）：(1) 进入等待态 ~58ms 时 `data-cancel-peek=1`，取消层 opacity→1、底色淡入到 10% 琥珀；~1417ms 后 peek 移除并淡回状态词；(2) 悬停：60ms 时无变化（延迟生效），360ms 时状态层 opacity 0 / 取消层 opacity 1、底色 10%、宽仍 88px、aria-label「取消等待 · 等待中」；(3) 侧栏底部入口等待态文字「重启等待中」琥珀色，悬停后取消层显示带 10% 底；(4) 真实点击 → 180ms 内显示绿色「✓ 已取消」（`data-cancel-flash=1`、aria-label 已取消、aria-disabled true），冷却期内第二次真实点击无效；~1.5s 后回普通「重启」（52×26 灰）。宿主状态：`waiting:false, state:terminal, reason:cancelled, executed:false`，无遗留等待。截图：`crop/opt-normal.png`、`opt-hover-crop.png`、`opt-flash-crop.png`、`opt-footer-normal.png`、`opt-footer-hover-crop.png`、`opt-after.png`。

#### 字号修正：取消层文字跟随各自入口（2026-12-22 中午，用户反馈）

用户反馈「取消等待」的字号不一致，尤其是侧栏底部入口。根因：`.dshdr-hc-cancel-label{font-size:12px;line-height:18px}` 全局写死 12px —— 标题栏按钮本来就是 12px/18px 没问题，但侧栏底部按钮是 14px/22px，悬停后的「取消等待」小了 2px。
修法：改为 `.dshdr-hc-cancel-label{font-size:inherit;line-height:inherit;white-space:nowrap}`，字号/行高跟随所在入口按钮（标题栏 12px/18px、侧栏底部 14px/22px）。H8 增加 CSS 断言防止回退（不再硬编码 font-size）。真机复测（GUI 54326）：header state 12px/18px、header cancel label 12px/18px；footer label 14px/22px、footer cancel label 14px/22px（悬停实测文字尺寸 56×22、按钮仍 268 宽）。npm test 全过（client 282）。截图：crop/font-footer-hover-crop.png、font-header-hover-crop.png。

#### 悬停提示精简（2026-12-23 上午，用户反馈「提示文字有点长」）

- 现象：可取消态（等待/倒计时/已暂停）标题栏/侧栏底部按钮的 title（原生 tooltip）是「等待中：自 … 已等 N 秒（最长 30 分钟…） 正在等：… · 最晚 … 自动取消（30 分钟总期限） · 点击取消这次重启等待」，三行太长。
- 修法：`HeaderRestartButton` 与 `SidebarRestartAction` 在可取消态的 `title` 只留一句 `t("headerCancelWaitHint")`（「点击取消这次重启等待」/「Click to cancel this restart wait」，中文 10 字）；不再拼等待详情/在等谁/最晚取消。等待详情仍在面板里（waitingLine），读屏仍可通过 aria-label（「取消等待 · 状态」）与 aria-describedby 拿到状态与守卫信息；非可取消态的 title 不变。
- 测试：H1 锁定态 title 断言改为「可取消态短提示（英文 33 字符以内）」；R5 countdown/paused 的 title 断言改为短提示，倒计时秒数/暂停状态改由 aria-label 断言（仍保留在 aria-label）；其它不动。客户端回归 282 条全过；npm test 退出 0（日志 `%TEMP%/dshdr-npm-test-20261223-tooltip.log`）。真机（无头 Chrome，等待态）：footerBadge title=「点击取消这次重启等待」10 字，aria-label=「取消等待 · 等待中」。

#### 账号菜单等待态也改为「取消等待」（2026-12-23 上午，用户反馈「为什么这里是锁定的？」）

- 根因：账号菜单注入项走 `entryAppearanceOf(action,"account")` → `entryLabelOf` 的 account 分支仍用旧 `labelOf(action)`（等待/倒计时/暂停态返回 `labelLocked`「已锁定」），且 `createAccountRestartItem` 里 `button.disabled = view.disabled`（`isDisabled` 在可取消态为 true）、点击固定 `press()` → 显示为禁用的「已锁定」。
- 修法：`entryLabelOf` 的 account 分支在 `isCancellable(action)` 时返回 `t("cancelWaiting")`（「取消等待 / Cancel waiting」）；`createAccountRestartItem` 的 `render()` 中 `button.disabled = cancellable ? false : view.disabled`、`button.title = cancellable ? t("headerCancelWaitHint") : view.title`；click 监听里 `isCancellable(snapshot)` → `snapshot.cancelWait()`，否则 `press()`。账号菜单是动作列表（不是常驻入口），所以直接显示动作「取消等待」而不是悬停变取消；面板主按钮仍是「已锁定」+ 独立取消按钮，标题栏/侧栏底部仍是悬停变取消。
- 测试：新增 H9（accountMenuDOM 夹具：等待态注入项文字为「取消等待」、disabled 不为 true、title 为短提示、点击只发一次 `cancelWait=1`）。client 回归 282→283；`npm run lint` 0；`npm test` 退出 0（日志 %TEMP%/dshdr-npm-test-20261223-account.log：smoke 142、client 283 等）。
- 真机（GUI 64377，Claude 主题，无头 Chrome）：打开账号菜单，注入项显示「↻ 取消等待」白色可点（h32、cursor pointer、title「点击取消这次重启等待」）；真实点击 → 宿主 `waiting:false, state:terminal, reason:cancelled, executed:false`，菜单保持打开、项回到「重启应用」。截图：crop/account-cancel-crop.png。

#### 修复：取消后立刻点重启，标题栏显示成「重启 已取消」（2026-12-23 上午，用户截图）

- 现象：取消等待的绿色「✓ 已取消」闪示结束后，按钮回「重启」；这时点一下进入确认态（红），标题栏却显示「重启 已取消」两个词并排（截图），悬停提示仍是「确认重启：5 秒内再点一次立即生效」。
- 根因（两处叠加，旧代码就有的状态残留，被新的取消流程暴露）：① 取消成功后 store 的 `message` 保留为「已取消请求；没有执行重启。」；`press()` 进入 confirm 只写 `{phase:"confirm", confirmAt}`，没清 `message`。② `RestartStateCore.reduceStatus` 每次状态轮询都会把宿主报的上一轮终态 `request.message` 写回 `message`（`if (request?.state==="terminal" && request.executed===false) message = request.message`），确认态期间照样覆盖。③ `entryLabelOf("header")` 在 `action.message !== "" && action.phase !== "warn"` 时把 message 当结果词（「已取消」），且 `HeaderRestartButton` 在该条件下同时渲染 header-name「重启」→ 两个词并排。
- 修法：`press()` 进入 confirm 时 `update({ phase: "confirm", confirmAt, message: "" })`；`reduceStatus` 的终态 message 回填加上条件 `!["confirm","warn","restarting"].includes(phase)` —— 本轮交互（确认/警告/重启中）期间不用上一轮的终态 message 覆盖。空闲/结果态行为不变（取消后仍显示「已取消」闪示，面板仍显示终态说明）。
- 测试：新增 H10（离线夹具：等待 → 取消 → 闪示结束回「重启」→ 首击进入 confirm 显示「确认重启？」→ 触发一次 `refresh()`（宿主仍报 terminal/cancelled + 旧 message）→ 标题栏仍是「确认重启？」，不含「已取消」，store message 为空，title 为确认提示）。client 回归 283→284；lint 0；npm test 退出 0（日志 `%TEMP%/dshdr-npm-test-20261223-stale.log`）。
- 真机（无头 Chrome，GUI 64377，等待态）：悬停点取消 → 「已取消」闪示 → 1.5s 后回「重启」→ 再点一下（有任务在跑，走 warn 分支）→「稍等…」→「仍要重启？」；期间 `window focus` 刷新 + 自然轮询回来，标题栏都保持「仍要重启？」，不再出现「重启 已取消」；warn 过期后自动回 idle「重启」，宿主 `waiting:false, state:terminal, reason:cancelled, executed:false`。无任务的 confirm 分支由 H10 覆盖。截图：crop/stale-1-cancelled.png、stale-2-confirm.png、stale-3-after-refresh.png。

#### 状态残留同类问题全面扫描与修复（2026-12-23 下午）

由「取消后点重启 → 重启 已取消」扩散排查 `RestartStateCore` 与各入口文案逻辑，找出并修复 4 个同类点（均在 `lib/client.js` `reduceStatus` / `entryLabelOf`）：

1. **error 态被旧终态 message 覆盖**：send 失败（500/409 等）后 phase=error、message=本次错误文案；若宿主此时仍报上一轮 `restartRequest` 为 terminal/cancelled，`reduceStatus` 的终态 message 回填会把「已取消请求；没有执行重启。」写回 message（错误信息丢失）。修：回填排除列表加入 `"error"`（`!["confirm","warn","restarting","error"].includes(phase)`）。另：`entryLabelOf("header")` 的短词「已取消」只認 `message === t("waitingCancelled")`（或空闲态的过期取消请求），不再因旧 `request.reason === "cancelled"` 把本轮错误消息标成「已取消」（错误时显示「操作结果」，tooltip 是真实错误文案）。
2. **warn 态守卫文案被轮询清掉**：第一击进入 warn 时 message=守卫说明（「有任务正在运行…连点两次即强制执行…」）；轮询若带上一轮 terminal op（如上次重启的 result=ok 长期留在 status.restartOp），`if (TERMINAL_OP_RESULTS.includes(op.result)) message = ""` 会清空 message，面板 `warnConfirmLineOf` 的守卫原因随之消失；`state.request terminal→idle` 那条也会清 message。修：reduceStatus 开头判 `interactivePhase = ["confirm","warn","restarting"].includes(phase)`，上述清 message 条件加 `!interactivePhase`。
3. **取消闪示盖住新等待**：取消成功后的 1.5s「✓ 已取消」闪示（`cancelFlash`）期间，若宿主侧又来了新的等待请求（定时到点 / 另一窗口发起），按钮仍显示「已取消」且 onClick 被冷却屏蔽。修：`reduceStatus` patch 带 `cancelFlash`：`available && (preExecution || status.waiting === true)` 时清假；否则保持 `state.cancelFlash`。计时器照旧。
4. **宿主侧等待出现时本地 confirm/warn/done 相位残留**：本地已武装「确认重启？」(5s) 或「仍要重启？」(15s) 期间，宿主出现 waiting/countdown/paused/executing 请求（定时开始 / 另一窗口），phase 仍为 confirm/warn（红色 danger），标题栏会红着显示「重启等待中」；done 相位也会保留绿色。修：`reduceStatus` 里 `resetWarn = available && phase === "warn" && (!guardStillActive || preExecution)`，并新增 `resetConfirm = available && (phase === "confirm" || phase === "done") && preExecution`；`resetWarn || resetConfirm` 时 phase→idle、message→""（同时 patch `armed:false, warnAt:0`，resetConfirm 时 `confirmAt:0`）。

排查过、确认无同类问题的：`armed/warnAt/confirmAt` 生命周期、`pauseOwner/forceOwner` 的 patch 归零、账号菜单（isCancellable → 取消等待/可点）、面板 `labelOf` 的 transient 相位优先、`submissionUncertain` 的过期回收、定时/历史/Cookie/清理等其它模块无此状态耦合。

测试：新增 S1–S4 四条回归（`DSHDR_STALE_CASE`）覆盖上述 4 点（错误文案保留 / warn 文案保留 / 新等待撤下闪示 / 等待撤销 confirm+warn 相位）。client 回归 284→288；`npm run lint` 0；`npm test` 退出 0（日志 `%TEMP%/dshdr-npm-test-20261223-scan2.log`：smoke 142、client 288 等）。真机冒烟（无头 Chrome，GUI 64377）：API 造等待态 → 标题栏「重启等待中」+ 悬停可取消、aria-label「取消等待 · 等待中」、title「点击取消这次重启等待」；点取消 → 闪示「已取消」、宿主 terminal/cancelled/executed:false；测完无挂起。

#### 重启历史默认全部展开（去掉 176px 限高，2026-12-24）

- 用户选项②：「让内容自己长高、把留白吃掉」——仍是官方式顶部对齐，但历史列表默认展开更多行。
- 改动：`.dshdr-history-list` 去掉 `max-height:176px;overflow-y:auto;padding-right:4px;overscroll-behavior:contain` → 仅 `display:flex;flex-direction:column;gap:2px`。最多 10 条（宿主 `HISTORY_LIMIT=10`）全部展开、不再内滚；内容超高时由面板根 `.dshdr-panel` 滚动（已有）。
- 背景：176px 限高是 2026-11-27 为设置页定的（当时明细挂在设置页里会把它撑长）；明细已搬进面板，面板根自己是滚动容器，限高已无必要，还造成「只露 6 行还要内滚 + 下方留白多」。
- 测试：H10 断言从「必须 max-height:176px / overflow-y:auto」改为「不得 max-height / 不得 overflow-y:auto」。lint 0；`npm test` 全过（`%TEMP%/dshdr-npm-test-20261224-opencount.log`）。
- 真机（无头 Chrome，1378×902）：历史列表 10 行全可见，列表高 176→265、scrollH==clientH（无内滚）；innerH 641→740，bottomGap **233→134px**。1002×1000：bottomGap 210px（0.6.4 实测 267px）；1002×820：bottomGap 30px、panelScroll=true（面板根滚动，不裁切）。截图 `crop/panel-history-expanded.png`。

#### 公开截图脱敏（2026-12-24，隐私事故修复）

- `docs/images/panel.png`（README 顶图）2026-12-18 起带左侧栏，泄露工作区名与会话标题。已换成只截主面板区域（1098×902）的脱敏图：截图前在 DOM 中隐藏 `.dshdr-panel-warn` 守卫警告（含会话/任务名）与 `.dshdr-session-links`（打开会话链接）。新图同时呈现 0.6.7 新版式。
- `scripts/fixtures/account-menu-dom.mjs` 的模拟账号名（原为本机账号名）已改为中性的 "测试账号"。
- 提交 dbc673c 已 push；master 的 blob sha c217be5f 已核对；CI 51507274125 success。旧图仍在 git 历史（78bb989 起）留待用户决定是否改写历史；npm 包不含 docs/scripts。
- 以后公开截图必须先脱敏：不显示侧栏/账号/会话名/任务名，并检查 README 引用的所有图片。

#### 面板版式切换开关已移除（2026-12-24 晚，用户「不需要开关了」）

- 用户确认：不需要「顶部对齐 / 垂直居中」切换开关。
- 已移除：`.dshdr-align-switch` / `.dshdr-align-opt` 样式、`panelAlignCenter` / `panelAlignListeners` / `setPanelAlignCenter` / `PANEL_ALIGN_STORE_KEY`、`data-align`、`panelAlignLabel/Top/Center` 文案（zh+en）、`ALIGN20261224` 回归、`UI20261218` 的 opt-in 断言、hover-flicker 的 `.dshdr-align-opt` 排除逻辑（恢复原样）。
- 保留：顶部对齐（960 列、官方 padding、macOS 清障）+ 历史列表 10 行全展开（`.dshdr-history-list` 无 max-height/内滚）+ 重启回执轻提示卡。
- 真机复核（无头 Chrome，1378×902）：无 `.dshdr-align-switch`、`data-align` 为 null、`innerTop=28`、`innerW=960`、历史 rows=10、list scrollH==clientH；lint 0、`npm test` 全过（`%TEMP%/dshdr-npm-test-20261224-notoggle.log`）。

#### 面板版式可切换：顶部对齐 / 垂直居中（2026-12-24，用户要求「让用户自己选择」）——已移除

> 2026-12-24 晚：用户「不需要开关了」，已移除。见上方小节。

- 背景：issue #9 要「垂直居中」，DSH 官方页面是「顶部对齐」——两者冲突。用户拍板做成可切换，让用户自己选。
- 控件：重启面板标题行右侧两段式小胶囊（`.dshdr-align-switch`，`role=group aria-label=面板版式`），两个 `button.dshdr-align-opt`：**顶部对齐**（默认，`aria-pressed=true`）/ **垂直居中**；选中段 `data-active="1"`（bg-layer-3 + 一级字色 + 500），另一段三级灰；`:focus-visible` 走官方焦点环。文案键 `panelAlignLabel/panelAlignTop/panelAlignCenter`（zh+en）。
- 状态：`lib/client.js` 模块级 `panelAlignCenter`（初始 `readPanelAlignCenter()`）+ `panelAlignListeners` 订阅；`setPanelAlignCenter(bool)` 写 `localStorage["dsh-desktop-restart.panel-align"]`（`"center"` / `"top"`）并通知面板重绘。未设过/读不到 → 顶部对齐。
- 渲染：`RestartPanel` 用 `useState` + `useEffect` 订阅 `panelAlignListeners`；根元素 `data-align="center"|"top"`；CSS `.dshdr-panel[data-align=center] .dshdr-panel-inner{margin:auto}` 才垂直居中（内容超高时 auto 边距退化为 0、不裁切）。默认规则仍 `margin:0 auto`。
- 测试：新增 `ALIGN20261224` 三条（默认 top + 两个选项 aria-pressed + 点击切换 + localStorage + 重载读取 + 英文文案；CSS opt-in 规则存在）；`UI20261218` 断言改为「默认规则必须 margin:0 auto、仅 data-align=center 才 margin:auto」；`hover-flicker-regression.mjs` 的 `actionNodes` 排除 `.dshdr-align-opt`（它们是设置控件，不是动作按钮，旧断言「4 个动作按钮」不变）。
- 真机（无头 Chrome，1378×902）：默认 top（innerTop 28）；点「垂直居中」→ data-align=center、innerTop 116、localStorage=center；刷新页面后仍 center；点回「顶部对齐」→ top、innerTop 28、stored=top；再刷新仍 top。截图 `crop/panel-align-switch-top.png`、`crop/panel-align-switch-center.png`。
- 全量：lint 0；`npm test` 退出 0（`%TEMP%/dshdr-npm-test-20261224-align.log`：smoke 142、client 288 等）。

#### 面板版式对齐 DSH 官方主区页面（2026-12-24 补充实测）

用户要求「看 DSH 官方怎么弄、看其他插件怎么弄」。实测（无头 Chrome，1378×902，DSH 0.3.0-rc.4）：

| 页面 | 顶对齐 | 内容列 | 顶部 | 左右 | 滚动 |
| --- | --- | --- | --- | --- | --- |
| DSH 官方「插件」页 (V7pFBG_page) | 顶部对齐、不垂直居中 | 960px 居中（`pageBody > * {max-width:960px}`，`align-items:center`） | 28px（macOS `+ var(--dsh-frame-top-clearance)`=76） | `clamp(24px,4vw,48px)`（此宽 48） | `pageBody` overflow auto |
| DSH 官方「自动化任务」页 | 顶部 | 1056px 居中（`margin:0 16.5px`） | 28px | 48px | pageScroll overflow auto |
| DSH 官方「上下文洞察」页 | 顶部、近左缘 x=290 | — | ~29 | — | — |
| 插件 dsh-free-search（`main` 槽） | 顶部 | 全宽（无 max-width） | 16px | 150/24 不对称 | `.dshfs-page` 高 100% overflow auto |
| 插件 dsh-providers-hub（`main` 槽） | 顶部 | 全宽 | 28px + macOS `--dsh-frame-top-clearance` | 24px（底 24） | 子组件内滚动 |
| 本插件重启面板（12-24 首改后） | 顶部 | 720px 居中 | 14px | 16px | 根滚动 |

结论：**没有一个把内容垂直居中**；官方主区页面都是顶部对齐 + 限宽列水平居中（960/1056）+ 较大 padding；DSH 文档明确要求「主面板入口页（plugin manager 之类）顶部按 `--dsh-frame-top-clearance` 下沉」（macOS 48px、Windows 标题栏高），否则会顶到红绿灯/窗口控件。两插件同样顶部对齐，providers-hub 也吃这个变量。

因此本轮（对齐官方「插件」页参数）：
- `.dshdr-panel` padding：`14px 16px 16px` → `28px clamp(24px,4vw,48px) 48px`；2026-12-26 修订为仅 `[data-platform="darwin"]` 叠加 `--dsh-frame-top-clearance`，避免 Windows 标题栏与清障变量双重留白（与 `dsh-providers-hub` 一致）。
- `.dshdr-panel-inner` / `.dshdr-panel-header` max-width：720 → 960（同官方插件页内容列）。
- 仍顶部对齐（inner `margin:0 auto`，不断言垂直居中），根滚动 + macOS 覆盖式滚动条保留。
- 测试：UI20261218 断言改为 max-width:960 + 默认 `28px` padding + 独立的 `[data-platform="darwin"]` 叠加 `--dsh-frame-top-clearance` 规则；smoke T035（原「与任务看板一致 14/16」）同步改为官方主区页面参数，source-text-checks.json 条目同步。
- 真机实测（1378×902）：innerTop=28、innerLeft=349、innerW=960、padTop=28、padLeft=48、padBottom=48 —— 与官方插件页标题 x=349 y=28 完全对齐；把 `html[data-platform]` 设为 darwin 后 paddingTop 自动变 76px（var 48px 生效）。lint 0；`npm test` 全过（`%TEMP%/dshdr-npm-test-20261224-layout2.log`：smoke 142、client 288 等）。截图 `crop/panel-official-layout.png`。

#### 重做「重启回执」轻提示 + 面板回到顶部对齐（2026-12-24，用户反馈）

用户两点反馈：① 重启完成的轻提示「不合、不适配重启插件」，要「美观、好看、简洁、合适」；② 上一轮 issue #9 的「面板内容在中间」与 DSH 整体不符。

**① 轻提示改版（`RestartToastOverlay`，lib/client.js）**
- 不再借用官方 `UI.Toast`（灰色胶囊 + 内联蓝字链接，观感像宿主报错/系统提示）；改为插件自己的「重启回执」卡片：
  `[✓] 重启完成　查看详情 ›` / `窗口恢复耗时 29.0 秒`，底部 2px 倒计时细线（`transform:scaleX` 走完即淡出）。
- 结构：`.dshdr-toast[data-tone=success|info]` → `button.dshdr-toast-hit`（整卡可点、可键盘聚焦；info 调的「正在重启…」用 div 不可点）→ `.dshdr-toast-icon`（成功=官方 `IconCheckCircleOutlineRegular` in 14% 绿底圆；info=转圈）+ `.dshdr-toast-text`（`.dshdr-toast-title` 14px/600 + `.dshdr-toast-meta` 12px 三级灰 tabular-nums）+ `.dshdr-toast-action`（品牌色「查看详情」+ 官方 `IconChevronRightOutlineRegular`）。
- 颜色全部走 `--dsw-*` token（bg-layer-2 底、border-l2 边、radius 14、shadow-lv3、success-primary / state-business-primary），默认主题与 Claude 主题都成立；`:has()` 悬停时换 bg-layer-3 + border-l3；`prefers-reduced-motion` 下只保留淡出。
- 停留时长：完成卡 `TOAST_DETAILS_HOLD_MS=6000` + `TOAST_EXIT_MS=300` 后自动 dismiss（页面内 `setTimeout`，卸载清理）；「正在重启…」`TOAST_PLAIN_HOLD_MS=3000` + 300。
- 数据：`RestartStateCore.buildToastEntry(seq,text,tone,action,detail)` 新增 `windowMs`；`pushToast(text,tone,action,detail)` 透传；`toastRecovery` 带 `{windowMs}`。文案键新增 `toastDoneTitle` / `toastDoneMeta` / `toastDoneMetaPlain`（zh+en），原 `toastRestartDoneSec` 仍作 `text` 供无障碍与旧断言。
- 挂载：`require("react-dom")` → `createPortal(card, document.body)`（绕开 shell.overlay 的 z-index:20 上下文；与官方 Toast 同层 z-index:1100、top:24 居中）；拿不到 react-dom 时原位渲染。图标拿不到时内联 SVG 兜底。**不再依赖 `UI.Toast`**（已移除 OfficialToast 引用）。
- 测试：重写/toast 相关 3 组断言（卡片结构、整卡点击→面板、6.3s 自动收起、无 windowMs 回退、无官方组件仍渲染、info 调无按钮+3s），client 回归通过（`OPT20261218` / `FLOW20261218`）。

#### 跨界面视觉与动效统一（2026-12-26）

- **轻提示（`.dshdr-toast`）**：升级为 `999px` 全圆角雕塑胶囊（`36px` 圆图标 + `10px` 左边距同心圆角、`color-mix(bg-base 92%, transparent)` + `label-primary 5%` 顶部微渐变、`blur(20px) saturate(140%)`、`.5px` 亮边与内高光）；入场改弹性下落 + 微缩放散焦，退场轻盈上浮；`info` 态补安抚副文案 `toastStartingMeta`、去掉切边底条并增加图标呼吸光环与品牌色斜向流光；`success` 态对勾弹出、底部 `1.5px` 倒计时细线左右内缩 `30px` 对齐平直段、`查看详情 ›` 改胶囊按钮。
- **跨组件同步**：`.dshdr-time-panel` 同步 `.5px` 亮边、磨砂、内高光与 `dshdr-pop-in` 轻弹入（保留 `bg-base` 不透明铺底与 `180px` 宽）；`.dshdr-cookie-badge` 去掉彩色细描边，与 `.dshdr-panel-status` / `.dshdr-fact-pill` 统一为无框软底胶囊；删除 `.dshdr-btn[data-busy="1"] svg` 的 `1s linear` 覆盖，统一全插件 `dshdr-spin .9s cubic-bezier(.45,.05,.55,.95)`；新增规范均接入 `prefers-reduced-motion: reduce` 并同步记入 `docs/settings-ui-standard.md`。

**② 面板回到顶部对齐**
- `.dshdr-panel-inner` 的 `margin:auto` 改回 `margin:0 auto`：只保留 720px 限宽与水平居中，纵向从顶部排。DSH 自己的插件页/设置页都是顶部对齐（已截图核对），中间悬浮与整体不符。
- **撤销 issue #9 的垂直居中**；滚动仍由 `.dshdr-panel` 根承担（overflow-y:auto、overscroll-behavior:contain、webkit 覆盖式滚动条），长内容不裁切。
- `UI20261218` 断言同步：inner 必须 `margin:0 auto`，且不得含 `margin:auto`（禁止垂直居中回归）。

**验证**：lint 0；`npm test` 全过（日志 `%TEMP%/dshdr-npm-test-20261224-toast-final.log`：smoke 142、client 288、opt02 7、boot 6、issue3 5、label-order 2）。真机（无头 Chrome，GUI 50808，0.6.6 界面加载新客户端）：面板 innerTop=14px、bottomGap=225px（顶部对齐）；新 Toast 渲染于 BODY：rect 360×65 @top=24 居中，bg rgb(40,40,40)、radius 14px；「正在重启…」info 卡 144×58、无按钮；等待 6s+ 自动消失；点击卡片后 toast 消失且面板打开（layout 切到 dsh-desktop-restart）。截图 `crop/panel-topaligned.png`、`crop/toast-new-real-crop.png`、`crop/toast-new-info-crop.png`。验证用临时调试钩子已还原（最终文件无 `__dshdrDebugToast`），还原后重跑 lint+test 全过。

#### 面板内容垂直居中（issue #9，2026-12-23 晚，适配 macOS）——已撤销

> 2026-12-24：用户反馈垂直居中与 DSH 整体不符，已改回顶部对齐（见上方 12-24 小节）。滚动容器与 macOS 滚动条样式保留。

- 问题：重启面板内容贴顶排列，内容短于视口时底部大片留白（作者在 0.6.4 + macOS arm64 上报）。
- 修法：新增 `.dshdr-panel-inner`（`max-width:720px; margin:auto`）包住标题行与内容区，整块在面板高度内垂直居中；滚动容器从 `.dshdr-panel-body` 移到 `.dshdr-panel` 根（`overflow-y:auto; overscroll-behavior:contain; -webkit-overflow-scrolling:touch`），`.dshdr-panel-body` 恢复自然高度。**用 `margin:auto` 而非 `justify-content:center`**：内容短则居中，内容超高时自动边距退化为 0，整块从顶部开始滚动，顶部不裁切。
- macOS 适配：`.dshdr-panel` 加 `::-webkit-scrollbar` 8px、thumb 走官方 `--dsw-alias-border-l3`、track 透明，悬停才显、不占布局（macOS 覆盖式滚动条观感），并保留 `-webkit-overflow-scrolling:touch` 支持触控板惯性滚动；不依赖 Windows 滚动条占位。
- 测试：UI20261218 三条布局断言更新为新布局；client 回归 288 条全过，lint 0，`npm test` 退出 0（日志 `%TEMP%/dshdr-npm-test-20261223-issue9.log`）。真机（无头 Chrome，GUI 64377）：1002×900 时内层顶部留白 90px / 底部 92px（对称，留白消除）；1002×500 内容超出时 inner 从顶部 14px 起、`scrollHeight 749 > clientHeight 500`、scrollTop 可滚动、首块可见。截图：`crop/issue9-centered-crop.png`。

#### macOS 全量适配审计（2026-12-23 晚，用户要求全功能照顾 macOS）

用户要求**全部代码与功能都照顾 macOS**（而本人不使用 macOS，无法真机）。本次为**静态审计 + 单元/离线验证**，未在 macOS 真机运行；结论以代码逻辑、DSH 官方文档、既有 macOS 真机样本为准。

- **已正确、无需改动的**：helper 侧 macOS 分支齐全且经真机验证（`ps` 进程查询、`kill -9` 主进程、`lsof` 端口、`scutil --proxy` 系统代理、`ls`/`ps` 启动参数还原、`waitForWindowShown` 用渲染进程判据、`probeRelaunchWindow` 不抢前台、通知 `toast-unavailable` 诚实降级、Cookie 双布局探测、`relaunchArgsFromPosix` 处理 macOS 空格路径）；客户端快捷键用 `"primary"` 修饰键（macOS=Cmd、Windows=Ctrl，测试已覆盖 `desktop:macos`/`web:macos`）；剪贴板用 `navigator.clipboard`（跨平台）；通知文案按 `toast-unavailable` 区分「本平台不支持」；面板滚动条用 webkit 覆盖式样式（macOS 观感）；字体走官方 `--dsw-font-family` token（macOS 继承系统字体）。
- **本次修正的 3 处**：
  1. `hideInspectorOn` 文案写死「Ctrl+Shift+.」；按 DSH 官方文档改为**平台中立**「Ctrl/Cmd+Shift+.」（zh+en）。
  2. README「任务管理器」是 Windows 专属词 → 改为「系统自带的进程管理工具（Windows 任务管理器、macOS 活动监视器）」（zh+en）。
  3. 快捷键测试注释「默认 Ctrl+Shift+R」→ 改为准确表述「primary+Shift+R（primary 在 Windows 是 Ctrl、macOS 是 Cmd）」。
- **验证**：lint 0；npm test 退出 0（日志 `%TEMP%/dshdr-npm-test-20261223-mac.log`：smoke 142、client 288、opt02 7、boot 6、issue3 5、label-order 2、withinBudget true）。字典扫描确认用户可见文案已无 Windows 专属词（唯一命中是修正后的「Ctrl/Cmd+Shift+.」，为有意的平台中立表述）。
- **未做（需 macOS 真机才能确认）**：macOS 真机上的滚动条渲染、窗口抢前台行为、通知实际弹窗、触控板惯性滚动等视觉/交互表现。代码逻辑已按 macOS 处理，但**未在 macOS 上真机跑过**，此为明确的验证缺口。

#### 账号菜单注入项与 Claude 主题原生菜单项对齐（2026-12-21）

用户 2026-12-21 截图（红框圈出账号弹层三条「重启应用 / 设置 / 退出登录」）指出还是没弄好。实测差异（无头 Chrome 量 DOM）：
Claude 主题只给它认得的原生菜单结构套样式 —— `body[data-dsh-claude-style] :is([data-dsh-claude-account-menu],…) .i9XceG_itemWrap:where(…) > [role="menuitem"]`
（min-height 32px、padding 2px 7px、gap 8px、border-radius 6px、font-size 13px/20px）以及带类名 `i9XceG_itemIcon`（16×16、颜色 `--dsw-alias-label-secondary`=rgb(190,182,184)）、
`i9XceG_itemLabel` 的子元素。我们上一版把 `button.i9XceG_item` 直接插在 `.dsh-claude-account-inject` 里：没有 `.i9XceG_itemWrap` 包裹层、图标/文字也没有类名 →
吃的是宿主旧规则（行高 34px、padding 6px 8px、gap 6px、border-radius 12px、图标 14×14 白色 rgb(253,253,253)），看起来比「设置」「退出登录」高一截、图标偏亮偏小、圆角也大。
另外主题把我们页脚里的两段 sr-only 文字（`PhaseAnnouncement` 的 aria-live 和 `aria-describedby` 的 hint）也镜像成了两个 `.dsh-claude-popover-embed` 占位块（各约 4px 高 + 4px margin），
夹在「重启应用」和「设置」之间，多出约 12px 的空隙 —— 截图里「重启应用」与「设置」间距明显大于「设置」与「退出登录」。

修法（`lib/client.js`）：

- `createAccountRestartItem(baseClass, options)` 加可选第二参数：`{wrap:true, wrapClass, wrapPart, iconClass, iconPart, labelClass, labelPart}`。
  传了就建一个 `div` 包裹层（`wrap.className = wrapClass`、`data-dsh-claude-part = wrapPart`），把 `button` 放进去，图标/文字分别加 `iconClass`/`labelClass` 与对应 part；返回 `{root, button, dispose}`（`root` 是包裹层或裸按钮）。
  **默认主题不传 options → 结构、类名、返回值与原来逐字节一致**（仍是裸 `button.i9XceG_item` 直接进 viewport）。
- `probeClaudeMenu`：从原生菜单项 `seed`（设置）取 `seed.className`、`seed.parentElement.className`（`i9XceG_itemWrap`）及其 `data-dsh-claude-part`（`menu-item`），
  从 `seed` 里取图标/文字节点的类名与 part（`i9XceG_itemIcon`/`menu-item-icon`、`i9XceG_itemLabel`/`menu-item-label`），传给工厂；
  注入的是 `item.root`（包裹层），位置仍在 header 之后。
- 主题镜像的两个 sr-only embed：`probeClaudeMenu` 里 `hideEmbeds()` 把「内部含 `.dshdr-sr-only`」的 `.dsh-claude-popover-embed` 设 `display:none` + `aria-hidden=true`（记进 `hidden`，关闭时恢复）；
  observer 除了 body 还观察 `inject`（childList, subtree），主题若重新生成 embed 也会被重新隐藏。我们自己的 sr-only 原文仍在页脚按钮旁（aria-live / aria-describedby 的 id 都在原节点上），读屏不受影响。
- 没有改主题插件；没有动默认主题的菜单结构。

验证（无头 Chrome + 真实 Claude Style 0.23.4，1920×1240 视口 / 截图 1898×1142）：

- 修复前：`ours {h:34, pad:"6px 8px", gap:"6px", radius:"12px", icon:"14×14 rgb(253,253,253)"}`；`settings {h:32, pad:"2px 7px", gap:"8px", radius:"6px", icon:"16×16 rgb(190,182,184)"}`；
  rows top：重启应用 971→1005、设置 1025→1057、退出登录 1057→1089（中间两个 embed 在 1007 和 1017）。放大截图 `crop/live-bottom-left-2x.png`（与用户截图同区域）。
- 修复后：`ours {h:32, pad:"2px 7px", gap:"8px", radius:"6px", icon:"16×16 rgb(190,182,184)", label:"13px/20px rgb(253,253,253)"}` 与 settings 完全一致；
  rows top：993→1025、1025→1057、1057→1089（三条等距 32px，embeds display:none）。截图 `crop/fixed-bottom-left-2x.png`（idle，三条对齐）、`crop/fixed-menu-warn-2x.png`（点一次后「仍要重启？」红色、有 hover 底、行高仍 32、菜单未关）。
  真实鼠标点注入项一次 → `稍等…`（disabled）→ 约 0.9s 后 `仍要重启？` 红色可点；随后已重载清掉待确认状态（底部 idle）。
- 回归：`CLAUDEMENU20261220` 断言新结构（root 在 header 之后、`wrapClass === seed.parentElement.className`、`data-dsh-claude-part="menu-item"`、图标/文字类名与 part、两个 embed 被隐藏、点击后 warn→仍要重启？、关闭后恢复镜像与 embed 且 observer/订阅清理）。
  `issue3-regression.mjs` B1 改为断言包裹层挂在皮肤容器里且类名为宿主菜单包裹层类名。夹具 `account-menu-dom.mjs` 的 claude 场景补上原生项的主题类名/part 与带 sr-only 的 embed；`matches` 支持 `~=` 属性选择器。
  `npm run lint` 0 错；`npm test` 退出码 0（2026-12-21 19:0x：冒烟 142、客户端 307、boot 6、issue3 5、label-order 2、十条链全过；日志 `%TEMP%/dshdr-npm-test-20261221.log`）。
- 仍未提交、版本仍 0.6.4、未发版。

#### 与 Claude 主题相关改动的边界（2026-12-21 用户问「退出主题会有什么影响」）

| 改动 | 作用域 | 退出 Claude 主题后 |
| --- | --- | --- |
| CSS 末尾两条恢复页脚显示（footer-actions 恢复 flex、.dshdr-foot 去掉 hidden 效果） | 仅 `html body[data-dsh-claude-style][data-dsh-claude-footer-takeover]` 下命中 | 规则不再匹配，零影响 |
| `probeClaudeMenu`（账号弹层注入实时重启项、隐藏主题镜像与 sr-only embed） | 仅当菜单里存在 `.dsh-claude-account-inject`（主题重绘时才有） | 不触发；原生菜单走原 `probe()`，账号菜单回归用例覆盖 |
| `createAccountRestartItem` 的 wrap/icon/label 选项 | 只有 Claude 分支传 options；默认不传 → 结构与改动前一致 | 无影响 |
| `footerClickFromClaudeMirror` 兜底（弹层开着时点底部按钮→开面板） | 需 takeover 属性 + `.dsh-claude-account-inject` 存在 | 不触发，仍 `action.press` |
| `footerLabelOf` 确认态改字 | **两种主题都生效**（入口自身的通用行为；用户 2026-12-21 澄清「一开始设计就是这样」） | 照样改字（默认主题与 Claude 主题一致） |
| `account-menu-dom.mjs` / `client-harness.mjs` / `issue3-regression.mjs` | 仅测试夹具与用例 | 不影响运行 |

结论：所有主题专属逻辑都以「Claude 主题的 DOM 标记存在」为前提；退出主题后我们的代码路径与 0.6.4 相同（只多一个无害的判空检查）。

#### 会话标题栏「后台任务 N」按钮（2026-12-21 排查，不是重启插件）

用户截图问「这块地方有后台任务时会把左边的东西往右挤、过渡不够流畅，是哪个插件带来的」。查证：

- **来源：DSH 宿主自带**（`@deepseek-ai/dsh-client-ui-session-panel`，源码 `SessionPanelToggle.tsx` + `.module.css`，类名散列 `bHt3XG_*`）。
  `button.bHt3XG_trigger[data-session-panel-toggle]` 是「会话面板」开关；`data-running` 时显示流光描边；面板收起时把各活动源的
  `island`（图标 + 标题 + 计数）展开显示 —— 其中 `data-plugin="@deepseek-ai/dsh-client-ui-jobs"` 那一段就是「后台任务 2」。
  宿主包不在 profile node_modules（内嵌在 app.asar 的 dsh/node_modules/@deepseek-ai/ 下），也不是任何第三方插件注入的。
- Claude 主题（dsh-claude-style 0.23.4）确实接管了这排视图标签：`[data-dsh-view-tabs-taken="inline"] [data-dsh-view-tabs]`
  被设成 `position:absolute; right: var(--dsh-view-tabs-inline-right)`，变量由主题 JS 在每次 `schedule` 测量后写成内联样式
  （`--dsh-view-tabs-inline-right / top / space`），没有 CSS transition。宿主按钮自己的宽度动画是 `grid-template-columns 0fr→1fr`
  `--motion: 400ms cubic-bezier(.2,0,0,1)`（`.bHt3XG_collapse`），所以按钮本身平滑变宽；但主题的视图标签是绝对定位靠 JS 重算 right，
  两步不是同一帧：实测点击后 0~80ms 标签不动（x=1438/1511 视阶段），~120ms 主题把 right 从 203px 改成 130px 时标签整组瞬移
  （1511→1438 或反向），按钮 28→101px 却在 100~250ms 平滑展开。这就是「左边的东西被往右挤、过渡不流畅」的观感。
- 对照：临时摘掉主题 body 标记（模拟默认主题）后，视图标签是普通流式布局，按钮变宽时标签在同一 flex 行里跟随，没有绝对定位跳变；
  所以这个观感是 Claude 主题的 view-tabs 定位方式造成，不是重启插件、也不是宿主按钮。
- 建议：这是主题（dsh-claude-style）的领域，我们不改主题插件；可反馈主题作者让 `--dsh-view-tabs-inline-right` 带过渡或改用流式布局。
  重启插件与本次改动无关。

#### 侧栏底部入口的二次确认文案（2026-12-20 晚）

用户反馈：底部入口在二次确认时「只是变颜色而已」。**2026-12-21 用户澄清：这个改字「本来就是要在默认下的啊，我一开始设计的时候就是这样」**
—— 这是入口自身的通用行为，不是 Claude 主题特例。`footerLabelOf(action)` **不判断主题**，默认主题与 Claude 主题同样切文字：
确认相关的瞬时态：`warn` → `armed ? 仍要重启？ : 稍等…`，`confirm` → `确认重启？`，`restarting` → `重启中…`；
空闲、等待/倒计时/暂停与终态（done/error/unknown…）仍固定「重启应用」。英文同源（Confirm? / Anyway? / Hold on… / Restarting…）。
`FOOTLABEL20261220` 回归（ok 307）对**两种主题**（默认 / Claude 页脚接管）各断言一遍：idle 名不变、空闲首击 `confirm` 显示「确认重启？」、
忙碌首击 `warn` 先「稍等…」再「仍要重启？」、英文 `Confirm?`。

验证：`CLAUDE20261220`（ok 305）断言两条 CSS 规则只在 Claude 接管作用域内、底部按钮在主题下仍 `action.press`（`confirm`）、默认主题不变；
`CLAUDEMENU20261220`（ok 306，夹具 `accountMenuDOM('claude')` 复刻主题弹层结构：header + embed + 带 `__dshActivator` 的镜像 + 原生菜单项）
断言：注入 1 项且在 header 之后、主题镜像 `display:none`+`aria-hidden`、class 与设置项一致、点击后 `warn` 且共享冷却、
900ms 后「仍要重启？」、关闭后节点/observer/订阅清理且镜像 `display` 恢复。无头 Chrome（9333，真实 Web GUI + Claude Style 0.23.4，1698×1102）实测：
重载后未做任何注入，`.dshdr-foot` 即 `display:flex` 268×42；CDP 真实鼠标点底部按钮 → `phase=warn`、颜色 rgb(242,90,90)、不弹面板；
打开账号菜单 → 主题静态镜像 `display:none`，我们的实时项「重启应用」在账号名下方（`claude-menu-live-idle.png`）；
点它 → 菜单保持打开、项变红「稍等…」→ 约 900ms 后「仍要重启？」（`claude-menu-live-armed.png`）→ 超时回 idle；Esc 关闭后再开仍注入一次、无残留；
收起侧栏 → 36×36 圆形图标。证据：`E:\AgentWork\dsh-desktop-restart\claude-skin-20261220\fixed-footer-real.png`、`fixed-footer-warn.png`、`fixed-footer-rail.png`、`claude-menu-live-idle.png`、`claude-menu-live-armed.png`。
（更早一版只把副本点击改成开面板、设置页加「收进账号菜单」说明——已被取代；默认主题自始至终未改。）
旧契约 `scripts/issue3-regression.mjs` 的 B1 原为「皮肤正在重绘菜单时不得注入按钮」，2026-12-20 晚改为「实时项注入皮肤容器内部、不抢 viewport 首位、仍 role=menuitem」；B1b（皮肤在但没重绘→照常注入原生菜单）与 B2（无皮肤）不变。

#### 「A 方案」第一、二期分层解耦（2026-12-27，独立验证通过）

目标：把宿主 `lib/index.js` 中剩余的状态路径、守卫与操作记录闭包抽成独立模块，并把 helper 的共用纯函数抽到 `utils.cjs`，消除模块间反向依赖；**对外行为、导出与路由契约不变**。

**当前结构（2026-12-27）：**
- `lib/index.js` 872 行（原 1741 行），保留装配、薄包装与 `export const inject = ['webServer']` / `apply` / `__test`（59 个键，与 `67a6ee5` 基线逐键一致）。
- `lib/host/` 共 14 个 ESM 子模块，彼此零横向 import（统一经 `lib/index.js` 注入）：
  - 新增 `lib/host/state-paths.js`（84 行）：`desktopUserDataDir` / `profileIdentity` / `validProfileDir` / `resolveProfileDir(dshHome)` / `desktopTarget`。`lib/index.js` 保留同名包装 `resolveProfileDir()`（仍读 `DSH_HOME`）。
  - 新增 `lib/host/guard-service.js`（194 行）：`probeProcess` / `runAlive` / `installInProgress` / `taskSnapshot` / `guardReasons` / `guardSnapshot`。
  - 新增 `lib/host/op-store.js`（522 行）：`createOpStore(deps)` 返回 `pruneState`、`opFileOf`、`ackFileOf`、`readOp`、`readAck`、`readEffectiveOp`、`readOpWithRaw`、`readAckWithRaw`、`mergeOpUpdate`、`writeAckAtomic`、`patchOp`、`restartHistory`、`restartHistoryCached`、`markerExpired`、`releaseRestartLock`、`acquireRestartLock`。
  - `lib/host/platform.js` 删除与 `lib/helper/cookies.cjs` 重复的 `pickCookieDatabasePath` 及未用的 `join` import（239 → 231 行）；`lib/index.js` 改为从 `./helper.cjs` 引用。`lib/helper/cookies.cjs` 的跨平台实现（`win32` 用 `path.win32.join` 固定 `Network\Cookies`，其余平台 `path.posix.join` 先探测 `Network/Cookies` 再回退根 `Cookies`）成为唯一实现。
- `lib/helper/` 共 7 个 CJS 子模块。
  - 新增 `lib/helper/utils.cjs`（93 行）：从 `relaunch.cjs` 原样迁出 `normalizePath` / `tokenizeCommandLine` / `tokenizePosix`。
  - `lib/helper/relaunch.cjs` 改为从 `utils.cjs` 导入后再导出（382 行）；`lib/helper/flow.cjs`（1033 行）与 `lib/helper/process.cjs`（480 行）只依赖 `utils.cjs` 取 `normalizePath`，`process.cjs` 不再反向依赖 `relaunch.cjs`。
  - `lib/helper.cjs` 仍 187 行，41 个导出键不变。

**测试/守卫**：`scripts/boot-regression.mjs` 白名单更新为 `lib/host/` 14 个文件、`lib/helper/` 7 个文件（仍精确逐名）；`scripts/host-regression.mjs` 与 `scripts/wallclock-countdown.mjs` 的 `./helper.cjs` 模拟桩补上 `pickCookieDatabasePath`；`scripts/smoke.mjs` 的 Cookie 路径测试改用 win32 / posix 原生分隔符的期望串，仍覆盖 Windows 固定 `Network\Cookies`、macOS 双布局优先、缺省回退根 `Cookies` 与 `EACCES` 容错。`lib/client.js` 本轮未动。

**验证（2026-12-27，只读独立验证）**：
- `npm run lint` 退出 0；`npm test` 退出 0（约 31.7s）：smoke 143、host-regression JSON 75/75、lock-stale 12/12、client-regression 计数到 321（含 `all 288 client regression checks passed`）、opt02 7、boot 7 个注册全部渲染、issue3 5、label-order 2、wallclock `withinBudget=true`。
- 依赖图 25 个模块无环（`CYCLES: []`）；`lib/host/` 14 个模块的本地依赖全为空 `[]`，`lib/helper/` 7 个；`lib/helper.cjs` 41 个导出、`lib/index.js` 的 `inject` / `apply` / `__test`（`__test` 59 键）与 `67a6ee5` 基线逐一相同。
- 逐函数对照基线：`utils.cjs` 3 个函数源码逐字节一致；`guard-service.js` 6 个函数、`op-store.js` 16 个函数除 1 处空白排版外等价；`state-paths.js` 仅 `resolveProfileDir` 多了 `dshHome` 参数（`index.js` 保留原签名包装）。
- **真实宿主重载补验（2026-12-27 23:50 重启后）**：桌面主进程于 23:50:12 重启，host 子进程 `49700` 于 23:50:13 启动（当前界面端口 `55345`）；profile 的 `@luoshuizhiwei/dsh-desktop-restart` 通过 `link:` 指向本仓库。DSH 插件管理器列出 `include:dsh-desktop-restart` 为 `enabled: true`、`fiberPhase: "active"`；对 `/dsh-desktop-restart/api/status` 的无凭证请求返回 `401`（路由已注册，按设计需要平台鉴权）。未在界面点一次真实「重启」（会中断当前会话）。
- 这批改动已提交为 `50c5077`（2026-12-27）；独立验证报告在 `E:\AgentWork\dsh-desktop-restart\verify-20261227\report-phase-a.md`。

#### 第三期：客户端源码分片化（2026-12-28，Antigravity）

目标：把单文件 `lib/client.js`（9530 行 / 583,211 字节）按原有分区（§1–§11）拆成可读的源码分片，**不改变运行时产物字节，也不改任何行为**。

- 新增 `src/client/` 下 21 个有序 JS 分片（`01-shell.js` … `21-entry-registry.js`）与 `src/client/README.md`（维护约定）。2026-12-28 起又从 `16-views-behavior.js` 拆出 `16b-calendar-plans.js`（日历定时计划 UI），当前共 22 个分片。
- 新增 `scripts/build-client.mjs`（零依赖）：按 `CLIENT_PARTS` 固定顺序把分片逐字节拼成 `lib/client.js`，并校验分片文件集合与清单完全一致（缺/多都报错）。
  - `npm run build:client`：重新拼装 `lib/client.js`；
  - `node scripts/build-client.mjs --check` / `npm run check:client`：把拼装结果与 `lib/client.js` 逐字节比对，输出 parts / bytes / sha256 摘要。
- `package.json` 的 `npm test` 首步执行 `build-client.mjs --check`，确保源码分片与产物一致；`files` 发布清单不包含 `src/`，发布包内容不变。
- `eslint.config.mjs` 忽略 `src/client/**`（分片属于同一个 `window.__ModuleLoader__.load` 工厂闭包，不是独立模块）；`lib/client.js` 仍按原规则 lint，`scripts/client-regression.mjs` 等回归测试继续针对 `lib/client.js`。
- 本轮 `lib/client.js` 未改（git diff 为空，字节与 HEAD 相同）。
- **验证（2026-12-28）**：`node scripts/build-client.mjs --check` → `client build check passed: 21 parts, 583211 bytes, sha256=df6933871828`；`npm run lint` 退出 0；`npm test` 退出 0（日志 `E:\AgentWork\dsh-desktop-restart\verify-20261227\logs\npm-test-phase3-20261228.log`）：smoke 143、client 288（`ok` 最高 321）、opt02 7、boot 7、issue3 5、label-order 2、wallclock `withinBudget=true`。
- 维护约定：以后只改 `src/client/*.js`，改完运行 `npm run build:client`，再跑 `npm run lint` 与 `npm test`；不要直接手改 `lib/client.js`。

---

### 常见问题

**重启会不会丢数据？**
正常关闭会保存会话。插件只结束 Electron 主进程，让宿主自己优雅退出、把会话日志落盘。
但正在生成的那一轮会被打断，不会自动恢复。

**为什么不能直接用「重启 dsh web」那类插件？**
桌面版的进程结构和终端里的 `dsh web` 完全不同，那些插件在桌面版里跑不起来。原因见技术细节第一节。

**按钮显示「已锁定」点不动？**
说明有等待或倒计时在进行。用旁边的「取消等待」退出。

**面板顶部说「此宿主缺少平台鉴权服务」/ 按钮一直是灰的？**
说明这个 DSH 组合没有提供平台鉴权服务（插件靠它确认请求来自本机页面），插件按设计停用重启。
不是安装坏了：升级 DSH 或换回带鉴权服务的组合后会自动恢复。

**红色的「仍要重启？」一直挂着？**
它 15 秒后自动消失。若一直不消失，说明状态读取出了问题，点「刷新状态」重试。

**装好插件后应用启动失败？**
很可能是登录数据攒太多了。完全退出应用，删除
`%APPDATA%\@deepseek-ai\dsh-desktop\Network\Cookies` 后重开
（该文件会自动重建，需要重新登录）。

**换了台机器，开关怎么不一样了？**
开关保存随 profile 走（存在插件设置文件里），不随浏览器走。
这正是为了避免「改完开关立刻重启、开关弹回去」这个老问题。

---

## 第二部分：实现细节

以下面向想了解实现或参与开发的人。日常使用不需要读。

### 为什么要单独写一个插件

桌面版的进程模型与终端里的 `dsh web` 完全不同：

```
DeepSeek Harness.exe            ← Electron 主进程：窗口、托盘、自动更新
  └── DeepSeek Harness.exe      ← host 子进程（同一个 exe + ELECTRON_RUN_AS_NODE=1）
        └── 本插件               跑 dsh-desktop-host，监听 127.0.0.1
```

于是两件事同时成立：

1. **host 自己退出 ≠ 重启应用。** 主进程把子进程退出当故障，弹「启动失败」恢复框
   （默认按钮是「重启应用」）—— 能用，但每次都要人点一下。
2. **主进程没给插件留重启通道。** 完整 IPC 只有 `shutdown` / `quit-inspection` /
   `update-tasks`（主→host）与 `ready` / `fatal` / `shutdown-complete` /
   `platform-session`（host→主）；渲染进程侧的 `DESKTOP_IPC` 表里也没有 restart。
   内置的「重启应用与 Host」菜单项只在 development 构建里加入菜单。

所以一键重启只能由**宿主之外**的进程完成。

### 一次重启的九个步骤

1. 入口向本插件自己的宿主路由发一个**同源 POST**。
2. 宿主先过安装硬守卫，再持有「等待 / 倒计时 / 暂停询问 / 执行中」状态机；
   正常请求等到已核实空闲，显式立即执行仍要过安装与身份守卫。
3. 校验通过后写下交接描述，用 `process.execPath`（就是桌面应用本身）+
   `ELECTRON_RUN_AS_NODE=1` 拉起一个**分离的 helper**，立刻回 `202`。
   helper 不依赖系统 Node，也不依赖 `dsh` 在 PATH 里。
4. helper 等 1.5 秒让响应先送达浏览器，趁主进程还活着问一次它的**命令行与可执行文件路径**
   （重启要带原参数；兜底强杀也要按路径认人）。
5. helper 结束 **Electron 主进程**，**故意不带 `/T`**（见前面「一定等会话写完才关」）。
6. helper 等主进程消失，再等监听端口释放 —— 用**连接**探测而不是**绑定**：
   试探性绑定恰恰会占住替代进程要用的那个端口。
7. 端口迟迟不放时，只处理能由父子关系、路径、启动时间**三重证明**属于本实例的残留。
   不按映像名扩大范围，不凭同路径结束另一个实例；证明不了就中止并记录原因。
8. helper 用**干净环境**拉起新实例 —— 必须去掉 `ELECTRON_RUN_AS_NODE`，
   否则新「应用」会以 Node 模式启动，变成一个没有窗口的进程。
   新实例立刻退出就重试（默认 3 次），试完还不行才认输并弹窗请人手动打开。
9. 交接目录保留最近 20 组 handoff/log；已完成操作记录（`op-<id>.json` 及配对的 `ack-<id>.json`）按 profile 保留最近 20 份，超时孤儿 `ack-*.json` 超过 7 天清理；
   pending、unknown 及未读诊断引用的记录受保护。
10. 损坏 JSON、类型错误或 `restartId` / `profileId` 不匹配的既有操作/回执记录一律 fail-closed：保留原始字节不自动覆写或重建，并在操作进程前拒绝继续执行。

### 三道身份校验：它凭什么敢结束那个进程

按 PID 结束进程最怕两件事：**杀错进程**（PID 被系统复用）和**杀不明白**（进程表读不全）。
这一版的判据是收紧的：

1. **杀前必重查一次完整进程表。** 早先的快照只用来确定「目标是谁」，
   **从不构成执行授权**。真正动手前，用新的进程表比对 **PID、父 PID、可执行文件路径、创建时间**，
   四项全同才允许 `taskkill`。
2. **只有 `ESRCH` 才算「已退出」。** 信号 0 探测的三态化：
   - `ESRCH`（进程不存在）→ 确认已退出，跳过结束、继续流程
   - `EPERM` / `EACCES`（权限不够）→ **无法核验，拒绝**，绝不当作「已消失」
   - 进程表返回空、目标行缺失但 PID 仍在 → **疑似复用，拒绝**
3. **杀软拦截进程查询时明确拒绝，不降级。** 进程身份核对依赖系统 CIM 查询。
   如果杀软拦掉「隐藏执行 PowerShell」导致进程表读不全，重启会**中止并说明原因**，
   而不是「看不清就不核验地杀」。宁可这一下不动，也不盲杀。

结束之后还有一道：等主进程**确实消失**（同样只认 `ESRCH`），超时则判
`stop-failed` 并**不拉起新实例** —— 半死不活的状态下再起一个只会更糟。

### 回执与操作记录单写者契约

操作执行记录与恢复回执采用职责分离与校验合并：

- **执行记录 `op-<id>.json`**：由辅助进程 `helper` 在重启执行期独占推进（宿主仅在拉起前写初值及 `helper` 启动前失败时写失败结果）。
- **恢复回执 `ack-<id>.json`**：由新宿主启动时与客户端页面就绪路由单向写入（`hostReadyAt`、`readyHostPid`、`readyHostPort`、`clientReadyAt`、`clientReadyQueryMs`），避免与 `helper` 异步写盘相互覆盖。
- **跨版本兼容与读时投影**：宿主、`helper` 与历史读取共享同一组纯校验与单调投影函数，将同身份（且具备有效 `readyHostPid` 与单调合法时间戳）的 `op` + `ack` 投影为有效状态，同时兼容仅含内嵌回执的老版本记录；新协议下不凭缺字段、倒退时间或空端口猜选端口；已确认失败（`failed`）永不被后续回执升级成成功。

回执绑定到**当前 profile、安装实例和本次重启的唯一标识**；helper 只把这个标识传给这次拉起的
新应用，新宿主在短期窗口内认领并**消费一次**。排程失败会让本次记录失效。

公开诊断摘要（`GET /dsh-desktop-restart/api/diagnostics` 及设置页「复制诊断」）采用**严格枚举/字段白名单**输出：仅包含版本、平台、启用状态、固定安全分类、已知重启/定时枚举（非已知枚举统一归为 `other` / `unknown` / `schedule`，定时关闭回执标为「不适用」，仅具备实证双回执标为「已确认」）、阶段数字耗时与数值计数；**绝不拼接**原始日志尾行、任意错误原文、任意非白名单标识、本机路径、用户名、可执行文件名、PID（含 `readyHostPid`）、Cookie 或 `restartId` / `profileId` 等标识。完整日志仍只保留在本机状态目录。

回执分「发起时间」与「Host 恢复时间」。它证明新宿主已加载插件，不代表整个界面、
所有插件或后台任务都已完成恢复。面板展示的 `downtimeMs` 称为**「交接耗时」**，
不称精确界面停机时间。

**回执可以晚到，而且会被等到底。** 实测新建实例加载本插件可能需要十几秒，
所以除了主等待窗口，还有 20 秒宽限轮询；再之后、在判定「结果未知」**之前**还会做一次
最终复读。这个复查不是理论洁癖 —— 它已经在真机拦下过一次误报：回执恰好在
「主窗口刚关、探窗还没开始」的那个间隙落盘，旧逻辑会把一次成功判成「结果未知」。
判定成立的条件是 nonce 自证（id / profile / `hostReadyAt` / `clientReadyAt` 的先后关系），
不依赖端口，也不依赖进程表。

**2026-12-04 补正：迟到的回执会把结论改回成功。** 真机上出现过一次回执比「35 秒窗口 +
20 秒宽限」还晚 5 秒的情况：helper 先按超时写了 `unknown / ready-unconfirmed`，回执随后才落盘，
于是「明明重启成功」一直显示成「结果未知」，还得人工点「我已核对」才清得掉。现在客户端回执
落盘时做一次补正：只有 `unknown / ready-unconfirmed` 且证据齐全（helper 已验证、新实例存活、
`hostReadyAt` 已写、`clientReadyAt` 不早于它）才改成 `ok`（`reason=late-receipt`）；`failed`
和其它原因一律不动，避免把真失败洗成成功。

**2026-12-08 起结论不再死等界面回执。** 两次真机误判（回执 65 秒、53 秒）都长成同一个样子：
新宿主十几秒就写好了 `hostReadyAt`、窗口半分钟内就出现，只有页面挂载慢（大会话恢复时更慢）。
拿「界面回执」当成功门槛，等于让用户替页面加载速度买单。新判据：**宿主已就绪 + 进程存活 +
窗口已出现**即结案成功（`reason=ready-host-only`），面板结论后面会如实带一句「界面回执未到，
可到应用窗口核对」；回执随后到达时补记 `clientReadyAt`、原因改回 `ready-without-port`，那句
提示自动消失。反例不变：进程已退出、没有窗口、窗口探测不可用、宿主没就绪 —— 仍是「结果未知」。

**2026-12-17 起：提前结案，不再等满回执窗口。** `ready-host-only` 的三条判据（宿主已就绪 + 新实例存活 + 窗口已出现）原先只在等满 35 秒回执窗口、进入超时兜底后才生效。现在 helper 的 `watchWindowShown` 拿到窗口出现时刻后记入内存 `windowShown = { pid, shownAt }`；回执等待循环在「界面回执还没到」的分支里、首次端口表探测之后检查：窗口属于本次 `childPid`、`probePidState(childPid) === 'present'`、`readHostReadyOnly()` 命中且 `readReceiptLite()` 仍为空 → 立刻调用 `concludeHostOnlyEarly()` 按 `ready-host-only` 结案（写 `relaunchAlive/relaunchWindow` 与 `summaryOverride`，记 `readyWait/ready` 阶段，日志含 `concluding success without the client receipt (early`）。界面回执已到的正常路径不变（仍先核对进程树与端口）；回执迟到仍由 ack 投影把 `ready-host-only` 升为 `ready-without-port` 并清掉提示。代价：窗口比回执先到时 helper 已退出，不再补做端口核对，`readyPort` 可能为空（回执里仍有宿主写的 `readyHostPort`，界面不显示该字段）。真机 2026-12-17：窗口出现后约 0.8 秒结案，比页面回执早 2.9 秒。

### 互斥：两个实例同时想重启怎么办

跨进程用 `desktop-restart/restart.lock`（原子创建 + 陈旧锁接管）。

接管一个陈旧锁是有讲究的：先用 `restart.lock.recovery` 标记表达「我正在检查」，
再核对旧锁里的 PID。信号 0 探测只有三种结论：

| 探测结果 | 含义 | 处理 |
| --- | --- | --- |
| `ESRCH` | 该 PID 上没有任何进程 | 立刻接管 |
| 探测成功 | 有进程，可能还活着 | 拒绝 |
| `EPERM` 等 | 存在但无权探测（系统进程、管理员进程、别的账户） | 没有进行中的重启、且锁龄 ≥ 4 分钟才接管，否则拒绝 |

2026-12-04（issue #5）之前「探不到」一律算拒绝，而拦截发生在 `executionRefusal`
里、接管逻辑排在它后面 —— 于是一把被系统进程复用了 PID 的残留锁就能让重启永久
不可用（界面只剩「跨实例重启锁进程状态无法核实」，删不掉也绕不过）。现在拦截与
接管共用同一份判定：残留锁自动回收，拒绝时的报错带 PID、探测结论、锁龄和删锁路径。

**错误码说人话（2026-12-11）。** 拒绝时不再只丢一个 `EPERM`：`EPERM` 显示为
「进程存在但当前账户无权访问（EPERM）」，`ESRCH` 显示为「进程已退出」，`EACCES`
显示为「权限不足」；原始错误码仍留在括号里，方便对照日志。

**恢复标记本身归属它的写入者**：写入者已死（崩在「建标记」与「清理」之间）时，
用 `rename` **原子抢占** —— Windows 上改名到已存在的目标会失败，于是两个竞争者只有一个能拿到，
杜绝「B 拿着旧证据删掉 A 的新标记和新锁」这种交错。标记的正常寿命是毫秒级，
所以超过交接预算（4 分钟）的残留标记同样允许抢占。

### 阶段计时

一次重启的耗时被拆成可核对的几段，写进操作记录（面板和诊断都能查）：

| 阶段 | 覆盖范围 |
| --- | --- |
| `verify` | 交接确认、身份核验、参数恢复 |
| `stop` | 结束主进程直到确认退出 |
| `portWait` | 等端口释放（含残留清理） |
| `launch` | 拉起尝试与存活观察 |
| `readyWait` | 等回执与宽限轮询 |
| `ready` | 结案处理（探窗、最终复读、结论落盘） |

拆开的好处是「慢在哪儿」一目了然。以前 `launch` 把整个等待回执都算进去，
看着像「拉起花了 24 秒」，实际拉起只用 2.6 秒，剩下是**新实例自己加载插件的时间** ——
那部分插件管不到，也不该算在它头上。

### 界面规范

界面直接用**官方标准件**，不是照着画的：

- 左上角那一条挂在官方面板座位（`sidebar.panellist`）上：插件只登记 `id / order / 文案`
  和一个图标组件，整行由侧栏自己绘制 —— 所以它不可能不像官方。
- 主区面板按同座位（任务看板）的页面版式：铺满高度、官方底色、16px/700 标题与右上角状态词同行。
  内容区（`.dshdr-panel-body`）自身上限 720px 并水平居中、`overflow-y:auto` 可滚动（宿主主区是固定高度的
  `overflow:hidden` 容器，内容多时由内容区滚动，标题行保持不动）；标题行同宽居中，与内容区对齐。
- 侧栏底部入口挂在 `sidebar.footer.action`，照抄同座位占用者的 42px 动作行规格；
  侧栏收成 rail 时变 36×36 圆形。
- 标题栏按钮照抄同座位里官方那个真实按钮。
- 颜色语义用官方 token：确认与警告用危险红，等待/倒计时用次要警示色，失败用错误色；
  系统开了「减少动效」就不转圈。
- **确认态跨入口同步**：任一处点第一下，标题栏、侧栏底部、面板会**同时**进入确认态；
  5 秒内在任一处再点一次即可执行，超时各处一起退回（不会只有一个入口知道）。
- 面板顶部把两件事摊开说：**任务检查**（有任务在跑 / 无任务在跑）与
  **空闲后等待**（0 显示为「不等待 / No wait」，不写成「0 秒」以免误读成马上自动重启）。
- 说明文字按状态伸缩：空闲、无守卫、无进行中操作时只说一句「重启整个 DeepSeek Harness 桌面应用。」；
  有任务、确认态、等待或执行中才展开完整提醒（会打断工作、强制结束的代价）。
- 标题旁状态词出错时用错误红（`.dshdr-panel-status[data-tone=error]`），与标题栏一致。
- 官方组件在 `dsh.client.inject` 里声明后由加载器先注册再执行本插件；
  万一上游改名或挪包导致 require 失败，会退回自己那份**逐字照抄官方数值**的样式。

完整对照（含官方逐字 CSS 与源码路径）见 `docs/official-ui-standard.md`。

### 入口开关与配置

**重启入口共五个**：左上角的面板入口（打开面板，由面板主按钮重启）、侧栏底部入口、会话标题栏按钮、账号菜单入口、斜杠命令 `/restart-desktop`。设置 → 通用的只读状态行与标题栏的刷新按钮是辅助项，不触发重启，**不计入重启入口**（两者默认关闭）。

界面入口开关**默认全开**（通用设置行与标题栏刷新按钮默认关闭；菜单项仍须通过结构检查）。
斜杠命令 `/restart-desktop` 不受这些开关影响，由 config 的 `command` 控制，也不接受设置页写入。

开关存在**插件设置文件** `~/.dsh/desktop-restart/settings-<profile>.json`。
为什么不放浏览器 localStorage：插件重启是**强杀**，Chromium 还没落盘的 localStorage
写入会随之丢失 —— 表现就是「改完开关立刻重启，开关弹回原样」。
设置文件扛得住强杀；localStorage 只作本页的即时缓存。

**默认值**来自插件 config，在 `~/.dsh/profiles/<profile>/cordis.patch.yml` 里本插件那一行写：

```yaml
config: { panel: false, footer: false, header: false, settingsRow: false, accountMenu: false, command: false, enabled: false }
```

| 开关 | 关掉之后 |
| --- | --- |
| 左上角的面板入口 | 侧栏顶部那一条消失（连带主区那个面板） |
| 侧栏底部的入口 | 侧栏底部那一条消失 |
| 会话标题栏按钮 | 会话页抬头右侧那个按钮消失 |
| 标题栏的刷新按钮 | 抬头右侧的「刷新」消失（默认关闭） |
| 设置 → 通用 那一行 | 通用设置页里的只读状态行消失 |
| 账号菜单入口 | 账号菜单里的重启项消失 |

### 认证 Cookie 健康检查

设置页显示上次停机检查的估算值、16 KiB 默认上限、认证 Cookie 条数与检查时间。
它是**停机窗口期在独立工作线程中异步采样的结果（旧实例退出后执行），不是实时监控**；没有样本时显示「尚无停机检查结果」，
普通手工启动/退出不会更新采样。

「重启时备份 Cookie 数据库」默认关闭，「80% 提前警告」默认开启。
采样与备份那条连接**始终只读**；可选一致性备份保留最近 3 份。

「重启时清理旧登录令牌」默认关闭。开启后，每次通过本插件重启（旧实例已完全退出）时，
会在重启停机/拉起窗口期的异步工作线程中把 `127.0.0.1` 上多余的 `dsh-auth-*` 删到只剩最新 3 条 —— 这是**唯一会写数据库**的动作：
开启后自动先备份一次，备份成功才删，失败则这一轮不删（若在超时预算内中止，数据库操作也可能停留在安全中止状态）。留 3 条是安全余量：
宿主是否只认一条令牌，无法由插件证明。

检查在独立线程里跑，8 秒预算后终止并等线程退出，避免数据库卡住时拖住重启。
备份先写 `.partial` 再 `rename`，只有完整文件参与保留。
新实例的原始 stdout/stderr 默认**不**写进诊断（其中含 token 等私密串），
仅在排查时用环境变量 `DSH_DESKTOP_RESTART_CAPTURE=1` 显式开启。

> 上游 DSH 0.2.2 已修掉「鉴权信息累积导致启动失败」的根因，实测 Cookie 库已回落到基线。
> 这个功能因此更像一个**哨兵**：平时没事，一旦上游回归它会先亮黄灯。

### 临时快照候选预览

DSH 的改动对比快照位于系统 Temp 的 `dsh-workspace-changes-*` 目录；崩溃可能留下副本，
但**年龄并不能证明它是孤儿**。

候选必须满足：指定前缀的真实目录、创建于本宿主启动之前、至少 24 小时、
且整棵树没有启动之后的写入。符号链接、junction、读取失败或无法完整检查的树，保守跳过。

结果显示扫描数量、候选数量、估算大小与未删除的原因，**不把候选大小说成已释放空间**。
删除候选是单独的开关（默认关闭），并强制绑定**手动预览批次（一次性 `previewId`、客户端 6 秒确认窗口、服务端 15 秒短期有效期）与二次确认**；
启动自动扫描只做只读展示，不签发删除授权；关闭允许删除开关、确认超时或预览/授权失效时授权立即作废并中止未执行的扫描或清理；
真正执行 `rm` 前会再次校验目录身份（可用的 `dev`/`ino`）、文件数、字节数、修改时间与无符号链接状态，预览路径永不删除。

### 接口

`GET /dsh-desktop-restart/api/status` 返回 `restartRequest`，含 `state`
（idle / waiting / countdown / paused / executing / terminal）、`countdownRemainingMs`、
`countdownUntil`、`deadlineAt`、`pausedReason` 与 `ask`；`waitMode` 为 `turn`（只等当前这一轮答完）或 `all`（等全部空闲，默认）。

`POST /api/restart?wait=1&waitTurn=1`（2026-12-18 晚）是「这轮答完就重启」：发起时记下正在生成的会话 id 与它们当前轮的
起始序号（`agents.turnBoundaryOf(session).openTurnStartSeq`；没有这个接口的老宿主退回到「还在 running 列表里就算在等」），
之后只看这些轮次结束没有 —— 会话消失或序号变了就算结束；排队消息、其它后台任务不耽误，发起后新开的轮次也不算。
`waitTurn=1` 与 `now=1` 同时出现返回 400。`/status` 的 `guard.details.sessions` 给 `{id, title}`（最多 5 个，供界面点名字时
用 `uiWorkspace.openSession(id)` 跳转）；`restartOp.interrupted` 是动手那一刻的被打断清单
`{turns, queued, jobs, sessions:[{id, title}], jobNames:[]}`（只在确实有工作时记录，且只记重启、不记定时关闭）。

`POST /dsh-desktop-restart/api/restart?choice=wait|now|cancel` 仅在 paused 有效；
新客户端同时携带 `ask` 与 `request`（原请求 ID）。**取消和立即执行都绑定原请求**：
活动请求存在而 ID 缺失或不符时返回 409 —— 这样另一个窗口里迟到的取消/确认，
不会误伤你刚排的新一次重启。`terminal` 是历史记录，不算活动请求，对其取消是幂等空操作。

`POST /dsh-desktop-restart/api/prefs?countdown=<整数>` 保存下次倒计时（0–60），
越界或非整数返回 400 且不改变原值。

`POST /dsh-desktop-restart/api/prefs?clearOp=1` 清除一条已结束的重启状态
（界面上的「我已核对，清除重启状态」）。仅接受终态或记录缺失；
`restart.lock` 仍被活进程持有时返回 409。

客户端只镜像宿主状态：等待/倒计时/重启中每 2 秒轮询一次；有定时挂起或未读诊断时每 5 秒；
**守卫响着**（有任务在跑、有排队消息、插件正在安装）时面板开着 4 秒一档、面板没开（只有标题栏 / 侧栏入口挂着）10 秒一档；
窗口不可见（`visibilitychange`）时暂停轮询与秒级时钟，切回来立刻刷新一次。任务跑完后面板自己回到空闲
（守卫消失就停表；`tasks.known=false` 这种「尚未核实」不会轮询）。守卫期间进入的「仍要重启？」
警告态若轮询发现守卫已消失，也会退回空闲，避免残留过时的强制确认。
倒计时显示用宿主 `countdownUntil` 加本地每秒时钟推算，**不能决定执行**。

### 安全模型

`POST /api/restart` 在动手之前完成全部校验：

| 检查 | 拒绝方式 |
| --- | --- |
| 方法不是 POST | `405`，带 `Allow: POST` |
| TCP 对端不是回环地址 | `403` |
| `Host` 不是回环名字 | `403` |
| 带 `forwarded` / `x-forwarded-for` / `x-real-ip` | `403` |
| 没有浏览器会话凭据 | `401` |

平台鉴权服务不可用时，写路由返回 `503` 而不是放行。

这一道门跟着 DSH 的接口换过名字，两个都认、新的优先：0.2.1–0.2.2 是
`connection.requestRejection(request) -> 401 | 403 | undefined`，0.2.3 起改成
`connection.admit(request) -> { peer } | { rejection: 401 | 403 | 503 }`（旧名已删）。
只认旧名的实现在 0.2.3 上会把整条写路由关成 `503`，界面上就是「本组合缺少平台
鉴权服务」+ 重启按钮变灰。`admit` 拿到的 401 / 403 照旧透传，`503` 记成「平台鉴权
暂时不可用」（可重试），与「组合里根本没有这个服务」（要改配置）分开报；返回的形状
既不是 `{ peer }` 也不是已知的 `rejection` 时**拒绝执行**（`admit` 是写路由唯一的
凭据门，认不出来就不能当成放行）。

0.2.3 的 `admit` 还必须从**注入过** `connection.authentication` 的上下文发起：Cordis
只放行声明过该依赖的 fiber，没声明就抛
`cannot get property "connection.authentication" without inject`，写路由照样 `503`
（2026-11-28 在 alpha.2 与 alpha.3 真机上各复现一次）。这个服务在 0.2.0 / 0.2.1 里
不存在。插件为每个实例**可选注入** `connection` 和 `connection.authentication`，两者
都就绪后再切换鉴权上下文，这样冷启动时先加载哪一项都能生效。旧宿主沿用原有准入接口。
另外从 0.2.3 起，宿主自己也给插件路由
加了默认「需要鉴权」的策略：不带会话凭据的请求在进入插件处理器之前就被挡下（`401`），
本插件这道门在新宿主上成了第二道保险。

设置写入同样要求同源 POST，且一次只接受一个键：未知入口、`command`、
多键混合、重复键、坏 JSON 一律 `400`。

### 诊断与设置存储

宿主设置用 `desktop-restart/settings-<profileId>.json`，按 profile 目录身份隔离。
新文件不存在而旧 `settings.json` 存在时，排他创建新文件并复制一次，保留旧文件原内容。

失败与结果未确认按「操作 ID + 结果类别」各创建一次**脱敏**诊断记录，并尝试 Windows toast。
无权限或发送状态未确认时，插件仍显示未读提醒，直到明确点「标记已读」。
诊断内容不含进程路径、命令行或凭据。

一次重启被新实例**确认恢复**后，宿主会把此前创建、仍未读的诊断自动写成已读
（标记带 `auto` 与结案它的重启 ID），归入「已读诊断」折叠区；记录本身保留，
删掉已读标记即可恢复。

**设置页有「复制诊断摘要」按钮（2026-12-11 起）。** 一键把脱敏摘要复制到剪贴板：版本、宿主能力、
最近 3 次重启（结果/原因/总耗时/等就绪/窗口）、定时状态（下次/上次执行偏差/最近错过）、
两份日志的最后一条。不含绝对路径、可执行文件名、PID 与 cookie —— 可以直接粘到公开的 issue 里。
拿不到剪贴板权限时，它会把摘要显示成一段可选文本，让你手动复制。

两个诊断日志都是**追加式、按 64KB 截断**（保留最近内容，不会无限长大）：
`panel-probe.log` 记设置页那颗「打开重启面板」每次点击走了哪条分支；
`client-timing.log` 记界面回执的耗时节点（`pageMs` / `domMs` / `loadMs` / `ackMs`），
用来区分「页面加载慢」和「插件挂载慢」—— 排查回执偶尔拖到 50 秒以上时看这个。

### 支持的平台

#### 平台支持

| 平台 | 状态 | 重启用到的命令 |
| --- | --- | --- |
| Windows | 真机验证（0.2.2-rc.5 与 0.3.0-rc.1 都验过） | PowerShell/CIM、`taskkill /PID /F`、`netstat -ano`、`reg`、Windows toast |
| **macOS** | **真机验证**（贡献者；DSH 0.3.0-rc.1 + 本插件 0.6.0，整条链 `result=ok`） | `ps`、`kill -9`（SIGKILL 主进程）、`lsof -nP -iTCP -sTCP:LISTEN`、`scutil --proxy`、窗口用渲染进程判定 |
| 其它 | 在入口直接拒绝 | —（`platformUnsupported()` 返回 409，说明当前平台不支持） |

#### DSH 官方桌面版的分发情况

2026-12-14 核对官方更新源：

| 平台 | 通道 | 版本 |
| --- | --- | --- |
| Windows x64 | stable / nightly | 0.3.0-rc.1 |
| macOS Apple Silicon | stable | 0.3.0-rc.1 |
| macOS Intel | 仅 nightly，且停在 0.2.1-rc.4（2026-10-27） | 旧 |

**Apple Silicon 的 Mac 用户现在就能装到与 Windows 同版本的 DSH**，本插件的 macOS 支持对他们直接可用；
Intel Mac 上 DSH 本身已落后很多版本，插件能不能用取决于那个旧宿主，不在验证范围内。

#### macOS 移植说明（2026-12-13）

- 结束的是 **Electron 主进程**（只对主进程发 `SIGKILL`，不杀进程组），宿主能收到 IPC 断开、
  优雅关闭、会话照常落盘；随后用干净环境重新拉起应用。
- 启动参数从 `ps` 的 `command` 还原；macOS 路径常含空格（`…/DeepSeek Harness.app/…`），
  按「命令行以可执行文件路径原样开头」切分，避免误判成 `args-uncertain`。
- 「窗口出现」的判据是主窗口渲染进程（`DeepSeek Harness Helper (Renderer)`）出现 ——
  这是无需「辅助功能」权限的可观测事实；相应地**不会把窗口强行带到前台**（那需要授权，
  会弹自动化权限框），诊断文案会提示用程序坞找回窗口。
- 系统横幅通知在 macOS 上**诚实降级**（`toast-unavailable`）：失败/未知诊断仍写进面板未读列表与
  脱敏 HTML，但不会谎称弹过系统通知（后台 helper 弹横幅需要自动化/通知权限且归属可疑）。
- **Cookie 库在 userData 根下，不在 `Network/` 子目录**：
  `~/Library/Application Support/@deepseek-ai/dsh-desktop/Cookies`（本机实测结论）。
  Windows 是 `<userData>/Network/Cookies`。这是两个平台真实的布局差异，不要按 Chromium 的
  一般规律硬套；代码对两种布局都做探测（优先 `Network/Cookies`，回退根 `Cookies`）。
  该库在 macOS 上为空（0 行），所以「认证 Cookie 健康」显示正常但信息量为零 —— 已知限制，不影响重启。
- **渲染进程名匹配**：`DeepSeek Harness Helper (Renderer)`，正则 `/Helper \(Renderer\)/` 命中。
  别的应用也有 `X Helper (Renderer)`（QQ 等），判据只遍历「新主进程 pid 的子进程」，不会误判。

#### macOS 真机样本

一次干净样本（2026-12-13，贡献者真机；宿主、helper、新实例全部是 v0.6.0）：

| 项 | 值 |
| --- | --- |
| 宿主 | DSH 0.3.0-rc.1 / Electron 44.11.5 / Chromium 152 |
| 结果 | `result=ok`、`helperVerified=true`、`argsPreserved=true` |
| 窗口 | `windowMs=1334`（关闭→出现） |
| 回执 | `hostReadyAt` 17:18:28.299Z / `clientReadyAt` 17:18:32.755Z（双回执齐备） |
| 阶段 | verify 1612 / stop 302 / portWait 7 / launch 1393 / readyWait 6067 ms（合计 9381） |
| 进程 | 旧 main 39040 → 新 main 40337，`readyHostPid=40521` |

对照 Windows 同版本（0.3.0-rc.1）的三次样本：窗口 17.0–28.1 秒、`readyWait` 18.9–31.0 秒。
macOS 这次明显更快（窗口 1.3 秒、`readyWait` 6.1 秒），但两边硬件、会话体量与启动参数都不同，
**不构成「Windows 更慢」的结论**；只记事实，等同条件样本再比。

### 与 DSH 版本的兼容性

本插件按 DSH 的插件接口（客户端 slot、宿主路由与平台鉴权）接入，不做版本嗅探。

| DSH 版本 | 状态 |
| --- | --- |
| 0.2.0-rc.1 ~ 0.2.2-alpha.3 | 开发期验证 |
| 0.2.2-rc.5 | 真机验证（0.2.2 系列最后一个 rc） |
| 0.2.3-alpha.1 ~ alpha.4、0.3.0-alpha.1 | 已按官方升级指南对表，未真机运行 |
| **0.3.0-rc.1** | **真机验证**（2026-12-13 起）：Windows 与 macOS 两侧都跑通整条链，设置分区与入口正常 |
| **0.3.0-rc.2** | **真机验证**（Windows）：针对 #8 三次冷启动后按钮均可用，两次从面板重启均收到页面回执 |
| **0.3.0-rc.3** | **真机验证**（2026-12-16，Windows）：插件 0.6.2 重启 `result=ok`；rc.3 的 4 条变更均为 CUA/聊天预设，不碰插件接口 |
| **0.3.0-rc.4** | **接口已核对**（2026-12-18）：逐文件比对 rc.3→rc.4 只有 Bash 工具参数兼容与终端卡片两处，不碰插件接口；5 个槽位、官方组件导出、24 个设计 token 均在。本机 rc.4 上已看到 0.6.3 的界面改动（宽屏居中、空闲后等待/不等待、设置页新说明） |

已对齐的官方变更（0.2.3 系列，2026-12-12 核对）：

- **React 19**（alpha.2）：客户端不打包 React，只从宿主共享模块表 `require("react")`；
  不使用 `ReactDOM.render`、`findDOMNode`、字符串 ref、函数组件 `defaultProps` 等已移除 API。
  `npm test` 里有源码守卫。
- **通用设置分组 slot**（alpha.2）：本插件是**新增一行**（`settings.general.item`），
  不是替换内置行，因此不受内置行迁移到分组 slot 的影响。
- **会话面板角标 slot 移除**（alpha.3）：未使用。
- **会话数据 / 状态 / 活动服务重构**（alpha.4）：未使用。本插件只读 `agents` / `jobs` 的花名册，
  读不到时按「任务未知」处理，不会崩。
- **WebServer 路由默认要求鉴权**（rc.2）：本插件 7 条路由各自带第二道门
  （`trustedRequest` + `connection.admit`），并在缺服务时明确报「缺少平台鉴权服务」。
- **Node 24.22.3 起**（alpha.1）：插件 `engines.node` 仍是 `>=20`，实际运行在宿主自带运行时里。

0.3.0 的加固（2026-12-13，插件侧，不依赖宿主版本）：

- **挂载失败不再拖垮界面**：客户端 `apply` 外层加守卫，任一步抛错只留一条带原始错误的日志，
  其余入口照常注册 —— 插件与宿主是两个独立发布物，不能因为宿主升级把用户锁在 DSH 外面。
- **每个入口独立注册**：单个槽失效（被删/改名）只让那一个入口消失，不影响面板、设置行等其它入口。
- **`client.inject` 补齐 `dsh-client-ui-settings-general`**：0.3.0 起设置页两个槽由它声明；
  该包在 0.2.2-rc.5 也存在，所以两个宿主版本都能拿到槽位。
- **插件路由默认受平台鉴权**：0.3.0 起 `webServer.register` 的 `auth` 默认 `required`，
  本机进程裸调 `/api/status` 会拿到 401（0.2.2 时是 200）。页面带 cookie 的请求不受影响；
  插件自己的第二道门保留为双保险。
- 0.3.0 唯一的破坏性变更（移除实验性 `client-ui-rewind`）本插件未使用。

### 与其它插件的关系

#### 实验性插件「会话续跑」（`@deepseek-ai/dsh-session-auto-resume`）

DSH 附带这个实验性 bundle（默认关闭，可在「插件 → 更多 → 实验性插件」里打开）。两者**互补**：
本插件负责让会话在重启前落盘，它负责让被中断的回合在重启后接着跑。

机制与实测（2026-12-14，本机真机）：

- 它在回合开始时给会话打标记；`turn/end` 只有在「Agent 被释放」时才保留标记 —— 而重启正是这种情形。
- 下次宿主启动时按 `policy`（默认 `resume`）恢复：关闭被中断的回合、为未完成的工具调用写入错误结果，
  然后发一条「Harness 重启了，请继续」的消息，**每个会话新开一个回合**（会产生模型调用）。
- 实测时间线：重启 17:32:04.9 → 宿主就绪 17:32:22.3 → **续跑开始 17:32:27.4** → 页面回执 17:32:37.7。
  它的存储里出现 `runs` 记录、状态 `resumed`，本会话确实被续上。
- `settleMs` 默认 60 秒：宿主启动后 60 秒内又退出，它会改用 `unsettledPolicy`（默认 `ask`，弹卡片询问）。
  本插件的间隔重启有 10 分钟启动保护。每日定点或恢复的等待可能落在上述 60 秒内。

打开它之后要知道的两件事：

1. **定时重启可能「到点没重启」**：续跑后会话立刻处于运行状态，本插件的「有任务在跑」判据会亮，
   定时重启会进入「等空闲（最多 30 分钟）」，超时就放弃这一次。
2. **成本**：每次重启都会给被中断的会话新开一轮（带全部历史，另有约 80 token 的继续消息）。

本插件自身不受它影响：`op` 记录、双回执、`helperVerified` / `argsPreserved` 在开启续跑后仍然完整。

### 测试与验收边界

- 包版本 `0.6.4`（2026-12-20 发布）。
- **Windows 真机复测**（DSH Desktop 0.3.0-rc.2）：针对 [#8](https://github.com/luoshuizhiwei/dsh-desktop-restart/issues/8)，3 次冷启动后面板的重启按钮均可用，2 次从面板重启后均收到页面回执。设置开关的写入与读回正常。
- **Windows 真机重启**（DSH Desktop 0.3.0-rc.3，插件 0.6.2，2026-12-16）：`result=ok`、`helperVerified=true`、`argsPreserved=true`，新宿主就绪与窗口出现均已确认，旧主进程已退出。
- **Windows 真机重启**（DSH Desktop 0.3.0-rc.3，插件 0.6.2 + 本地提前结案改动，2026-12-17）：窗口出现即提前结案生效（`ready-host-only`），`result=ok`，迟到回执随后补齐，旧进程已退出。
- **0.6.3 界面改动**（rc.4 上人工截图核对，2026-12-18）：宽屏居中、空闲后等待/不等待、设置页新说明、账号菜单入口已确认；「任务跑完自动回到空闲」「空闲短描述」随后由外部独立进程在真机抓到空闲态面板截图（`panel-idle-after-turn.png`）证实生效；内容滚动、错误态红色只有离线用例覆盖。
- **0.6.4 的优化（一）**（rc.4，2026-12-18 实现，0.6.4 收录）：守卫明细（面板提示里列出正在跑的会话标题与后台任务名，超 20 字截断，老宿主没有该字段就不列）、省轮询（窗口不可见时暂停状态轮询与秒级时钟、切回立刻刷新；守卫忙碌时面板开着 4 秒一档、面板没开 10 秒一档）、官方 Toast 轻提示（重启完成弹一次并带窗口恢复耗时；等待/倒计时结束、真正开始执行时弹一次「正在重启…」；拿不到官方 Toast 组件就不弹）、可选快捷键（默认 `Ctrl+Shift+R`，只打开重启面板、不直接触发重启；`shortcuts` 服务缺失或默认键被别的插件占用时静默跳过）。**Toast、快捷键、守卫明细名字、10 秒背景轮询在发布时都还没有真机复核**，需完整退出重开 DSH 后在真机确认。
- **0.6.4 的优化（二）**（rc.4，2026-12-18 晚实现，0.6.4 收录）：① **被打断清单** —— 重启真正执行的那一刻把正在生成的会话标题 / id、后台任务名与计数写进 op 的 `interrupted`，重启回来后（面板）显示「这次重启时被打断的工作：…」，并说明不会自动恢复；会话名可点回原会话。② **等空闲更明白** —— 等待行列出正在等的会话 / 后台任务名；新增「这轮答完就重启」按钮（只等发起时正在生成的轮次结束，不等排队消息和后台任务；对应 `waitTurn=1`）。③ **轻提示加「查看详情」** —— 重启完成的轻提示带按钮，点一下收起并切到重启面板，停留 6 秒（原来 3 秒）。④ **守卫提示里的会话名可点** —— 经官方 `uiWorkspace.openSession` 跳回该会话。顺带修正：任务快照按 job id 去重（`jobs.list(caller)` 会把未归属任务同时列在全局与各会话列表里，以前会重复计数）。**这些新界面与新等待模式都还没有真机验证**。
- **0.6.4 的第三批**（2026-12-19~20，rc.4）：设置 → 重启桌面应用 → 附带功能 新增「隐藏右下角的『NodeJS 诊断』按钮」开关（`hideNodeInspector`，默认关；按内置 inspector 的 8 种语言 aria-label 或 `*_launcher` 类名识别 `shell.overlay` 里的圆形悬浮按钮并隐藏，只藏按钮、`Ctrl+Shift+.` 仍可打开开发者工具；MutationObserver 跟踪晚挂载节点）。2026-12-20 用户真机截图已看到该开关显示「已隐藏」。另按用户要求把「插件重启历史」一行从「附带功能」组挪到「重启行为」组末尾（纯显示顺序）。其余新开关行为只有离线用例。
- **此前的 Windows 候选版本**已验证倒计时取消、任务结束后只重启一次、定时推迟与规则变更提示、21 项快照预览和清理、历史趋势与诊断摘要。macOS 的完整重启链路在早期版本上验证过。
- **离线冒烟测试（143 项，其中 5 项仅 Windows）**：与宿主、客户端、helper（进程/快照行为）等十条回归测试链一起覆盖 `helper` 探活三态（含 `EPERM`/`EACCES` 保锁防双启动）、关停前目标身份局部复核（明确身份冲突优先拒绝且不重查、无关行缺字段不连坐、纯缺字段单次瞬态 `unknown` 重试、其余查询维持严格整表）、无回执期间监听表失败有界退避探测、`op`/`ack` 单写者与严格时间/身份校验、新协议防误选 `9230`、一次性 `previewId` 与 6 秒确认/撤销闭环、真白名单枚举诊断、取消与绑定、失败回滚、重试、多语言（含运行中与仅排队消息区分及排队等待引导、快照预览/删除无矛盾与撤权失败不误报、并发预览/扫描防卡死、超 20 项候选精确剩余计数、`windowMs`/`readyWaitMs`/阶段累计与诊断 3 条抽样口径统一、趋势仅绘制有效成功样本及全 `0ms` 最低可见高度、`rule-changed` 取消与持平中位数表达）、跨实例隔离、锁接管与预览保护；2026-12-18 新增守卫明细名字用例（会话标题 / 后台任务名、重复 label 去重、`sessionTitle` 缺失或抛错不拖垮计数）与「这一轮」判据 / 被打断清单收口用例（`turnWaitPending`、`interruptedSummaryOf`、`runningSessions` 的 id 与 `turnSeq`）。客户端回归 307 条（脚本逐条输出 `ok 1` 到 `ok 307`；中间那句 `all 280 client regression checks passed` 是脚本里早先的里程碑打印，不是总数）另覆盖：面板开/关的守卫轮询档位、窗口隐藏暂停与切回恢复、`/status` 与 409 两种来源的名字展示与中英文案、Toast 只弹一次 / 缺组件不崩、执行态不重复弹「正在重启…」、快捷键默认键位 / 只开面板 / 缺 layout 时 blocked / 注册冲突不拖垮挂载；以及第二批的会话名点击跳转（中英、无 id 不出死链接、缺服务不抛）、被打断清单的中英文案与点击回会话、等待行名单 / 「这轮答完」专用文案、只等这一轮的按钮出现条件与请求参数、轻提示「查看详情」按钮 / 6 秒停留 / 「正在重启…」不带按钮；2026-12-19 的「隐藏 NodeJS 诊断按钮」四条（默认不藏 / 写失败不隐藏 / 成功后隐藏并跟踪后来挂载的节点 / 关掉恢复 / 无关按钮不碰、缓存启动即生效、宿主权威覆盖、内置 8 种语言 aria-label 与中英文开关文案）；2026-12-20 `LAYOUT20261220`（「插件重启历史」已移到「重启行为」组末尾，仍在「附带功能」下的只有 Cookie 健康、遗留快照预览和两个隐藏开关）；同日 `CLAUDE20261220`（Claude 风格主题页脚接管时，用只在该主题生效的 CSS 把侧栏底部入口恢复显示、仍走 `action.press` 两步确认；账号弹层里主题镜像的副本点一下改为打开重启面板、`phase` 不被静默武装；默认主题不受影响、设置页文案不变）；`CLAUDEMENU20261220`（Claude 账号弹层里注入实时重启项、藏起主题静态镜像、关闭时清理并恢复）；`FOOTLABEL20261220`（底部入口二次确认时文字跟着切换：确认重启？/稍等…→仍要重启？，空闲与终态仍为「重启应用」）。宿主回归新增 `QUICKWAIT-20261218` 三条（只等捕获的轮次、排队消息与后台任务不耽误；倒计时期间新开的轮次不打断；`waitTurn` 与 `now` 互斥 400）与 `/status guard.details.sessions`、`restartOp.interrupted` 的落盘/透传断言，以及 `hideNodeInspector` / `ignoreSubagents` 的保存 / 回读 / 非法值 `400` / 混写 `400`（含与 `countdown`/`warnExpire`/`enabled` 混写防静默丢参）与诊断摘要输出断言。CI 在 Ubuntu Node 20/22/24 与 Windows Node 24 上跑这些检查。
- **本轮未充分验证**的场景包括 macOS 真机、仅有排队消息时的提示、部分候选删除失败、读屏软件、逐帧视觉稳定性、菜单键盘导航和各主题的窄屏布局。离线测试与桌面端实测分开统计。
- 核心重启要求 Node.js ≥ 20；Cookie 健康检查要求 Node.js ≥ 22.16（`node:sqlite`），
  低版本自动跳过该功能。
- 开发用命令：`npm test`（十条链）、`npm run lint`。
