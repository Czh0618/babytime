# BabyTime 自动监控与记录实施计划

> 2026-12-13 已验收 21 / 33 项。[验证记录与试点登记](../../VALIDATION.md)包含自动化、浏览器和真机待验范围。系统通知的接入代码已完成，P14.3 等真机送达后再勾选。P16.1、P16.4 和依赖试点的 P17–P19 尚待完成。

**目标**　家长可以放心重试、核对夜间事件，最终只为有依据且授权的事件开启自动入账。

**架构**　沿用本机快记、家庭同步和 Bot 事务。设备事件先落独立观察表，候选只引用观察和已有记录，确认后才更新正式照护记录。提醒投递和数据写入分别重试。

**技术栈**　Vue 3、TypeScript、Vite、IndexedDB、Node.js、SQLite、`node:test`。

**需求依据**　先读 [P13–P19 阶段计划与验收场景](../../PLAN-P13-P19-automatic-recording.md)，再按本清单实施。编号表示阶段和任务，依赖列给出技术前置，任务顺序体现建议优先级。

## 全局约束

- 每项先添加下列反例并确认失败，完成实现后用同一命令确认通过。涉及设备的任务先用固定时间与合成事件回放，再按指定场景真机验证，分别记录结果。
- 每项代码变更按 [项目约定](../../ROADMAP.md) 跑 `npm test`、`npm run check`、`npm run build`、`git diff --check`，全部通过后在 `docs/VALIDATION.md` 写下任务编号、结果及未测范围，再勾选该项。
- 不新增 npm 运行时依赖。新增服务端文件核对 `scripts/sync-files.ts` 和 `tests/sync-deploy.test.ts`。新增联网出口同步更新 `docs/PRIVACY.md` 与 `tests/productize.test.ts`。
- 持久化字段向后兼容，覆盖旧库升级、旧备份导入与新备份往返。新增照护字段同步核对 `src/domain/care-types.ts`、`src/domain/voice-parser.ts`、`src/domain/ai.ts` 和 `src/domain/workspace-schema.ts`。
- 界面验证 320px、375px、浅深主题，触控区至少 44px。运行中断、存储失败、未授权时保留人工操作。验证只使用合成数据或专用测试档案。

## 复核重点

| 失败场景 | 必须保持的行为 | 对应任务 |
| --- | --- | --- |
| 服务端提交后响应丢失，刷新再试 | 不产生第二条记录，同文新操作仍可记录 | P13.6、P13.7 |
| 问句、计划、剩余奶量、头围或模型误调用 | 不捏造照护事实，混合批次不部分入账 | P13.1–P13.3 |
| 昨晚补录、切换宝宝或删除档案后确认 | 发生时间与宝宝均可核实，旧操作不得串档 | P13.4、P13.5、P15.4 |
| 夜间断线、重叠睡眠、迟到或重复信号 | 未知时段留白，不重复计算时长或夜醒 | P13.8、P15.5、P17.2 |
| 提醒发送失败、另一位家长已处理或报告生成后补录 | 可重试、可停止、保留原始快照 | P14.2、P14.4、P14.5 |

## P13　先确保每条记录可信

第一批优先并行 **P13.1、P13.4、P13.6**，分别负责中文语义、服务端归属和客户端请求。P13.2 接在 P13.1 后以避免同时改解析器。P13.8、P13.9 可由另一组独立准备。共享 `runtime.ts`、`AgentHome.vue` 的改动依次合入，合入后运行关联回归。

### 语义与写入

- [x] **P13.1 明确区分已经发生的事**　依赖：无
  - `tests/voice-parser.test.ts`、`tests/voice-direct.test.ts` 新增“换了衣服”“奶瓶里还有 90 毫升”“冲了 120 毫升奶”“待会喂奶，稍后换尿布”“宝宝睡着了吗”均不得直存。正例“刚刚喂奶九十毫升”仍可直存。
  - 在 `src/domain/voice-parser.ts` 保留分句意图，避免多个计划合并后重新分类。`src/domain/voice-direct.ts` 与 `src/domain/agent.ts` 共用新 `src/domain/care-intent.ts` 的 `careIntent(text: string): "event" | "question" | "uncertain" | "other"`。保留原始问句标点供分流。
  - `node --test tests/voice-parser.test.ts tests/voice-direct.test.ts tests/agent.test.ts`。核对 `src/components/VoiceEntryDialog.vue` 的“说完并保存”和本机助手行为一致。

- [x] **P13.2 修复测量字段串值**　依赖：P13.1
  - `tests/voice-parser.test.ts` 断言“头围 40 厘米”仅有 `headCm=40`，“身高 65 厘米，头围 40 厘米”保留两个正确值。体重和身长单位不明确时保留待确认。
  - 在 `src/domain/voice-parser.ts` 的 `parseMeasurement` 按指标和邻近数值配对，一段数值最多归一个指标。保留 `CareFields` 现有接口。
  - `node --test tests/voice-parser.test.ts tests/care-fields.test.ts`。复核单指标、混合指标、错误单位与旧口述样例。

- [x] **P13.3 统一前后端写入判断**　依赖：P13.2
  - `tests/bot-runtime.test.ts` 注入错误模型调用。对“宝宝一顿喝 90 毫升算多吗”断言 `syncNow === null`，记录数不变。对“喂奶 90 毫升，头围 40 厘米”断言整批 `pending`，确认前零新增。
  - 在 `src/domain/care-intent.ts` 增加 `writeDecision(text: string, kind: CareKind, needsTimeConfirmation: boolean): "reject" | "review" | "save"`。在 `src/domain/voice-direct.ts`、`server/bot/runtime.ts`、`server/bot/tools.ts` 用原始输入逐项核对意图与字段依据，模型自报的文字不能替代原文。问句和计划拒绝写入，推测或缺证据交给家长。
  - 提议将 P11 的测量直存改为与体温、用药、接种一样需确认，保留明确的日常快记和显式手动备注。`node --test tests/voice-direct.test.ts tests/bot-runtime.test.ts tests/bot-server.test.ts`。

### 归属与补录

- [x] **P13.4 拦截错误宝宝归属**　依赖：无
  - `tests/bot-server.test.ts` 覆盖未知 ID、跨档案确认、提交前删档和旧版单宝宝未传 ID。前 3 种不得写入，旧单宝宝仍可用。
  - `server/bot/routes.ts`、`server/bot/runtime.ts`、`server/bot/actions.ts` 校验请求及事务提交时的目标档案。明确但无效的 ID 返回 404，原档案已失效的待办返回 409。多宝宝且无法判断目标时要求选择，读取旧无归属记录沿用原规则。
  - `node --test tests/bot-server.test.ts tests/bot-runtime.test.ts tests/sync-profiles.test.ts`。在 `src/components/AgentHome.vue` 验证请求期间切换档案不会把离线回退写到新宝宝。

- [x] **P13.5 让家长补正模糊时间**　依赖：P13.3、P13.4
  - 固定本地时间 `2026-12-12T16:30`。`tests/bot-runtime.test.ts` 中“昨晚喂奶 90 毫升”初始待核对，未填时间禁止确认，填 `2026-12-11T22:15` 后只记到 11 日。
  - `server/bot/types.ts` 在待确认动作中保留每个未定时刻的子项 ID 和原时间提示。`src/components/AgentHome.vue`、`src/lib/bot-service.ts` 向确认接口提交 `times?: Record<string, string>`。`server/bot/tools.ts`、`server/bot/routes.ts`、`server/bot/actions.ts` 校验子项、日期和范围后统一提交，缺项时整批留待确认。旧确定时间动作保持原调用。
  - `node --test tests/bot-runtime.test.ts tests/bot-server.test.ts tests/bot-client.test.ts`。手机视口复查跨日选择、取消、刷新和再次确认。

### 请求重试

- [x] **P13.6 保留同一操作的请求号**　依赖：无
  - 在 `tests/bot-client.test.ts` 覆盖首次发出、超时、刷新、重试和主动再记一次，断言前三次网络提交的 ID 关系为 `A、A、B`。不同宝宝的同文不得共用 ID。
  - 在 `src/lib/bot-service.ts`、`src/lib/sync-service.ts` 区分 `not_sent`、`unknown`、`rejected`。发送前绑定宝宝、请求号与内容摘要，未知结果保留原请求号，显式新操作分配新号。沿用只暂存摘要与标识的隐私约束。超时、丢响应和 5xx 不视作确定未提交。
  - `node --test tests/bot-client.test.ts tests/bot-server.test.ts tests/bot-message-management.test.ts`。覆盖旧回合删除后的 409 和相同请求并发重放。

- [x] **P13.7 消除云端与离线双写**　依赖：P13.4、P13.6
  - 新增 `tests/bot-recovery.test.ts`，串联 `sendBotChat`、内存 SQLite、`handleBotChat`、`runSync` 和 `aggregateByDay`。丢弃一次成功响应再重连，断言 `feedingCount === 1` 且 `intakeMl === 90`。主动再记相同一顿应为 2 次、180 ml。
  - `src/components/AgentHome.vue` 将未发出与结果未知分开处理。确定未发出才允许原本机快记回退。结果未知显示“待核实”，以原请求号重试并拉取正式记录，切换到离线模式后仍保留待核实状态。`src/lib/workspace.ts` 沿用本机批次去重，禁止为同次未知操作再造本机批次。
  - `node --test tests/bot-recovery.test.ts tests/bot-client.test.ts tests/sync.test.ts`。验证服务重启、已删回合、确定离线时可记，以及两条混合记录响应丢失后无额外副本。

### 统计与提醒口径

- [x] **P13.8 睡眠去重与跨日分摊**　依赖：无
  - `tests/sleep.test.ts`、`tests/stats.test.ts`、`tests/care-report.test.ts` 验证 01:00 和 01:05 起各 60 分钟的重叠段统计为 65 分钟，时长结束与独立醒来同刻只计一次夜醒。22:10 至次日 02:13 拆为 110、133 分钟。
  - 在 `src/domain/sleep.ts` 的 `deriveSleepSegments` 输出与统计之间增加 `mergeSleepIntervals(segments: SleepSegment[]): SleepSegment[]`，按宝宝隔离，保留原始记录，重叠区间只统计一次。`src/domain/stats.ts` 统一结束时刻去重。保留旧人工连续“睡着”取后一条的行为，设备重复信号在 P17 进入正式记录前处理。
  - `node --test tests/sleep.test.ts tests/stats.test.ts tests/night.test.ts tests/care-report.test.ts`。核对进行中不累计、独立小睡不误合并。

- [x] **P13.9 统一喂奶参考筛选**　依赖：无
  - `tests/feeding-reference.test.ts`、`tests/bot-proactive.test.ts` 使用 06:00、09:00、12:00、15:00 四笔瓶喂，加入 16:00 辅食、吸奶和未来记录后仍以 15:00 为上次喂奶，参考仍为 18:00。
  - 在 `src/domain/feeding.ts` 提供 `milkFeeds(entries: GrowthEntry[], now: Date): GrowthEntry[]`，按时间升序返回有效喂奶，供 `src/domain/agent-local.ts`、`server/bot/proactive.ts` 和参考计算共用。保留报告“全部喂养”的原有统计定义。
  - `node --test tests/feeding-reference.test.ts tests/bot-proactive.test.ts tests/agent.test.ts tests/care-report.test.ts`。

## P14　提醒与交接

以下任务以功能和验收场景为单位。各节末尾列出该阶段的专项验证，实施时将对应反例加入列出的测试文件。真机对照单独记录设备、系统版本和时间，模拟通过不可勾选真机任务。

- [x] **P14.1 提示未结束计时**　依赖：P13.8、P13.9
  - `src/lib/timer.ts`、`src/components/TodayCareSummary.vue`、`server/bot/proactive.ts` 区分本机亲喂、云端睡眠和过期同步。亲喂只提示本机计时，过期数据提示先同步。点击核对才结束计时，不能因超时自动补写。
- [x] **P14.2 让通知失败后可重试**　依赖：无
  - 在 `server/bot/store.ts`、`server/bot/proactive.ts` 和新 `server/bot/delivery.ts` 将提醒与待发任务同事务保存。以消息、订阅和通道为唯一键，失败独立重试，已处理、过期或撤销订阅时终止。注入一次通道失败并重启，站内消息仍为一条，失败通道可补发。
- [ ] **P14.3 接入可选系统通知**　依赖：P14.2
  - 新 `public/push-sw.js`、`src/lib/push.ts` 与 `server/bot/channel.ts` 实现用户主动订阅、关闭及点击回到对应待办。锁屏仅显示通用文案。先验证可用的推送服务与项目依赖约束，无法满足时保留应用内通道并记录未通过项。真机覆盖授权、拒绝、锁屏、失效订阅和点击唤起。
- [x] **P14.4 让家人看见处理进度**　依赖：P14.2
  - `src/components/AgentHome.vue`、`src/lib/bot-service.ts`、`server/bot/routes.ts`、`server/bot/store.ts` 回前台补拉，区分“已读”和“已处理”。两台设备同时处理只生效一次，晚到响应不能覆盖新宝宝或新筛选页。处理后停止待发任务。
- [x] **P14.5 标出补录后的旧报告**　依赖：P13.8、P13.9
  - `src/domain/care-report.ts`、`server/bot/proactive.ts`、`src/components/AgentHome.vue` 展示统计截止时间和重新生成入口。21:01 报告为 90 ml，21:06 补入 20:30 的 80 ml，旧快照仍为 90 ml，新版为 170 ml。仅相关宝宝和周期出现变更提示。

专项验证用 `node --test tests/timer.test.ts tests/bot-proactive.test.ts tests/bot-server.test.ts tests/care-report.test.ts tests/bot-delivery.test.ts`。最后一项为新测试，覆盖免打扰、通道隔离、重启重试和并发处理。

## P15　设备与观察

建议新增 `server/observations/` 处理设备上报。管理动作沿用家庭鉴权，采集端仅持有单设备上报凭证。第一版只接低频结构化摘要。

- [x] **P15.1 配对、绑定和停用设备**　依赖：P13.4
  - 新 `server/observations/devices.ts` 与 `src/views/FamilyView.vue` 管理设备、宝宝或房间、绑定版本和有效状态。家庭凭证完成配对，设备凭证只能上报。暂停、撤销和换绑后旧凭证或旧绑定不得给新宝宝记账。
- [x] **P15.2 接收可重放的设备观察**　依赖：P15.1
  - 新 `server/observations/routes.ts`、`server/observations/store.ts` 在 `server/sync.ts` 挂载 `POST /sync/observations`。凭证确定设备，正文含 `eventId`、`bindingVersion`、`kind`、`occurredAt`、`timeZone` 和受限字段，服务端补 `receivedAt`。首次持久化返回 201，同设备同事件同内容重放返回 200 和原 ID，同键异内容返回 409。拒绝非法单位、超限请求和原始媒体。
- [x] **P15.3 建立独立待核对列表**　依赖：P15.2
  - 新 `server/observations/candidates.ts`、`src/components/ObservationInbox.vue` 支持按宝宝查候选和查看证据，房间内归属不明的候选单列。刷新、归档消息和删除气泡后候选仍存在，待确认数据不进入时间线、问答统计、日报或喂奶参考。
- [x] **P15.4 确认、合并、忽略与撤销**　依赖：P15.3、P13.3、P13.5、P13.7
  - 在 `server/observations/candidates.ts` 提供 `POST /sync/observations/candidates/:id/resolve`，请求带 `version`、`operationId`、`decision` 和校正字段。复用 `server/bot/actions.ts` 的冲突校验思路，独立于消息生命周期。事务内校验目标、版本和原记录后关联或写入。相同操作重放返回原结果，不同操作竞争返回 409。人工修正后禁止旧撤销覆盖。
- [x] **P15.5 展示覆盖缺口和补传进度**　依赖：P15.2
  - `server/observations/devices.ts`、`src/views/FamilyView.vue` 按设备能力展示心跳、最后事件、时钟偏差和缺失区间。对支持持久队列的采集器，断网保留事件号，重连按原号补传，收到持久化回执才清队列。无心跳来源保持“覆盖未知”。用模拟设备验证乱序、断电、网络恢复和重复回执。
- [x] **P15.6 验证数据清理与回退**　依赖：P15.4、P15.5
  - `server/observations/store.ts`、`src/lib/backup.ts`、`docs/SYNC.md`、`docs/PRIVACY.md` 明确观察保留期和清理入口。设备凭证不进备份，旧备份恢复不触发再次入账。验证删档解除绑定、清理证据后保留最小去重凭证、关闭模块后正式记录仍可使用。

专项验证用 `node --test tests/observation-server.test.ts tests/observation-candidates.test.ts tests/backup.test.ts tests/mcp-server.test.ts tests/sync-deploy.test.ts`。前两项为新测试，需使用内存数据库和重开临时数据库两种方式。

## P16　首个真实来源与次晨核对

- [ ] **P16.1 验证一种真实声音来源**　依赖：P15.2、P15.5
  - 在 `docs/VALIDATION.md` 建立设备试验记录。优先验证已有 iPhone 的声音识别与快捷指令上报，记录锁屏、重触发、断网、权限撤销和时间误差。缺少稳定事件号或补传时明确标注局限。若现有设备无法触发，改测家庭已有的事件接口或 Android 本地采集端，只需打通一种。
- [x] **P16.2 把连续信号合并成一段**　依赖：P15.3
  - 新 `src/domain/sound-events.ts` 按来源、绑定版本、事件类型和发生时间分组。用可配置间隔回放同一串事件，在阈值内、阈值外及乱序时验证分组。重复上报只挂一次证据，不跨宝宝或覆盖缺口合并。
- [x] **P16.3 交付次晨核对卡**　依赖：P16.2、P15.4、P14.4、P13.8
  - `src/components/ObservationInbox.vue` 与 `src/components/AgentHome.vue` 展示原始时刻、关联手记和覆盖缺口。按阶段计划的 22:10、02:13、02:16、02:20 场景走一遍。确认后睡眠合计 243 分钟、奶量仅 90 ml。忽略、改时间或改归属均有独立结果。
- [ ] **P16.4 完成夜间人工对照**　依赖：P16.1、P16.3、P15.6
  - 在 `docs/VALIDATION.md` 记录试点前约定的时间匹配规则和质量目标，建议观察 7–14 晚。独立标注整晚，按来源统计正确、误报、漏报、缺口、时间偏差和操作数。无对照的时段单列。结果不足以判断时保留核对模式。

专项验证用 `node --test tests/sound-events.test.ts tests/observation-candidates.test.ts tests/care-report.test.ts`，新增第一项。真机试点与合成回放各留一份记录。

## P17　睡眠辅助

- [ ] **P17.1 用多条证据形成睡眠候选**　依赖：P16.4
  - 新 `src/domain/sleep-evidence.ts` 定义未知、疑似入睡、已睡、疑似醒来、已醒。单次动静只形成观察，人工确认可以确定边界，设备失联只标记缺口。缺少第二类信号仍可人工核对。
- [ ] **P17.2 校正迟到事件和冲突**　依赖：P17.1、P13.8
  - `server/observations/candidates.ts` 按宝宝和发生时刻重算受影响区间，复用 `src/domain/sleep.ts` 分摊。对相同证据换序重放，核定时长和夜醒次数一致。手工修正优先，自动处理不跨缺口补齐睡眠。
- [ ] **P17.3 验证分来源自动写入开关**　依赖：P17.2
  - `src/views/FamilyView.vue` 与 `server/observations/candidates.ts` 默认仅核对。仅对达到试点约定阈值、来源可靠且家长明确开启的低风险事件允许自动写入。验证关闭、来源断线、归属冲突和人工撤销后均不会再次自动提交。

专项验证用 `node --test tests/sleep-evidence.test.ts tests/sleep.test.ts tests/night.test.ts tests/stats.test.ts`，新增第一项，包含跨日、同刻、重复和断线回放。

## P18　按已有硬件选做，三个方向可并行

- [ ] **P18.1 接入家庭摄像头活动摘要**　依赖：P16.4
  - 扩展 `server/observations/routes.ts` 的活动类型。只接收本地识别产生的活动时段，验证遮挡、家人经过、多人同房和断流时不自动认定醒来。检查请求和日志不含媒体原片。
- [ ] **P18.2 接入喂养与换尿布事件**　依赖：P16.4、P13.9
  - `src/domain/care-intent.ts`、`src/components/ObservationInbox.vue` 区分按键指令、奶瓶读数和湿度变化。冲调、剩余、洒漏、吸出量分开，单条读数不能生成摄入量，亲喂时长不能推算毫升。湿度变化不自动记为已换尿布。
- [ ] **P18.3 接入测量读数或照片预填**　依赖：P16.4、P13.3
  - `src/components/ObservationInbox.vue`、`src/components/EntryEditor.vue` 显示仪器来源、时间、数值、单位和测量项目，家长校正后保存。验证摄氏与华氏、身高与头围、错宝宝以及同次重复读取，所有测量均需确认。

各来源在新 `tests/observation-sources.test.ts` 追加固定样例，用 `node --test tests/observation-sources.test.ts tests/care-fields.test.ts` 验证。每个选做方向还要核对真实设备输入与停用后的行为。

## P19　家庭偏好、交接和效果复核

- [ ] **P19.1 按宝宝设置提醒偏好**　依赖：P14.4、P16.4
  - `src/components/BotRulesDialog.vue`、`server/bot/proactive.ts` 支持按宝宝和来源静音、调整时段与恢复默认。只用已核定历史生成可选建议，样本不足不推断习惯，家长采纳后才变更配置。
- [ ] **P19.2 让交接摘要显示数据缺口**　依赖：P14.5、P16.4
  - `src/domain/handoff.ts`、`src/components/HandoffCard.vue` 分开展示已核定、待核对和覆盖缺口。验证同一时段的手记与候选不重复累计，缺失时段不会被描述为没有活动。
- [ ] **P19.3 按来源复核收益和退出条件**　依赖：P19.1、P19.2
  - 在 `docs/VALIDATION.md` 对比试点和人工基线。按已接入来源给出保留候选、启用低风险自动写入、降级或停用的判断，列出样本量与误差。模拟一次停用并确认历史记录、手动快记及家庭同步继续可用。

专项验证用 `node --test tests/bot-proactive.test.ts tests/summary.test.ts tests/care-report.test.ts tests/handoff-coverage.test.ts`，新增最后一项。P19 不依赖购买硬件或完成全部 P18 方向。
