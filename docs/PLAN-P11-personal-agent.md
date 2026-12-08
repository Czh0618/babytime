# P11 Personal Agent / Bot（2026-11-29，设计稿与实施计划）

> 背景：P10 已完成应用内被动助手（`AgentHome.vue`、`runAgent`、`propose_edit`）与同步服务只读 MCP 端点（`server/mcp.ts`）。但 P10 仍局限于「页面打开才运行」「只读 4 类脱敏字段」「无长期个性化记忆」「无主动定时提醒」。
> 本阶段将 BabyTime 助手升级为具备 **Bot 交互 + Personal Agent 记忆与主动管家能力** 的家庭专属照护助手，同时坚守现有核心红线：**不新增 npm 运行时依赖、离线无缝降级、医疗内容只描述不诊断且不推荐用药剂量**。

## 目标与不做

做四件事（按 P11.1 ～ P11.4 顺序推进）：

1. **P11.1 服务端 Bot 内核与全档案读写闭环**：把 Agent 运行时落到 `babytime-sync` 服务端，支持应用内 PWA 云端对话（家庭密钥鉴权），支持全 8 类照护记录、疫苗、儿保与生长百分位查询，以及分级确认/直接写入 + 一键撤销，写入直接进 `sync.db` 并自动同步至全家设备。
2. **P11.2 结构化长期记忆系统**：支持宝宝与家庭双作用域的 4 类结构化记忆（照护偏好、辅食与过敏、作息规律、家庭分工），透明写入、可撤销、注入上下文，并在前端提供「记忆」管理面板。
3. **P11.3 主动管家与定时巡检**：服务端 Heartbeat 巡检，提供 7 类主动触达规则（照护日报、周报、月报、交接班摘要、疫苗/儿保到期提醒、进行中睡眠防忘关、喂奶参考窗口），带幂等去重与夜间免打扰窗口，在应用内助手流中推送卡片并支持继续追问与一键操作。
4. **P11.4 通道扩展预留、隐私与部署守门**：抽象通道适配器接口 `BotChannelAdapter`（首期实现 `in-app`，后续企微/钉钉/飞书/Telegram 零改内核接入）；同步更新 `docs/PRIVACY.md`、`scripts/sync-files.ts`、`scripts/deploy-remote.sh`、`README.md` 与全套测试。

不做：

- 医疗诊断、病情判断、用药剂量推荐、疫苗接种决策替代（继续严格拦截与守门）。
- 对外 `/sync/mcp` 放开写入或自由文本：`/sync/mcp` 继续使用独立只读令牌、仅限 4 类脱敏字段，与家庭 Bot 通道彻底隔离。
- 照片/视频上传与多模态图像识别进 Bot（维持「照片原片留在各自手机或同步媒体目录、AI 不看原片」原则）。
- 本阶段不直接实现具体外部 IM 平台（企微/钉钉/飞书/Telegram）Webhook 验签，只定义并固化 `server/bot/channel.ts` 接口。

## 核心架构决策

| # | 决策 | 选择 | 理由与取舍 |
|---|---|---|---|
| 1 | 运行位置与渠道 | 内核做在 `babytime-sync` 服务端；首期主渠道为应用内 PWA，预留 `BotChannelAdapter` | 复用 ECS + SQLite 与 `src/domain/*`，零新依赖，不依赖手机常驻即可运行定时巡检 |
| 2 | 鉴权与权限隔离 | `/sync/bot/*` 复用 `BABYTIME_SYNC_KEY`（家庭密钥）；`/sync/mcp` 仍用 `BABYTIME_MCP_TOKEN`（只读脱敏） | 家庭内部专属助手可读写全档案，对外第三方助手保持最小权限 |
| 3 | 写入风险分级 | 明确且低风险（`feeding`/`sleep`/`diaper`/`measurement`/`note`）直写同步库并带「撤销」；高敏感（`temperature`/`medicine`/`vaccination`）、时间含糊、历史修改、删除必须生成 `pending` 确认卡 | 兼顾手机单手记账顺滑度与高敏感/破坏性操作安全性；撤销删除使用新 ID 写入，不破坏墓碑规则 |
| 4 | 家庭助手模型 | 复用发起对话的浏览器里「我的 → AI 辅助整理」的模型设置 | 浏览器直连模型，同步服务负责工具查询和原子写入，后台定时任务使用规则模板 |
| 5 | 多成员对话视图 | 按宝宝 (`babyId`) 全家共享云端消息流 | 家人接力照护场景下，爸爸记完奶或收到日报，妈妈打开即见上下文与卡片 |
| 6 | 离线与未开同步降级 | 前端自动探测同步与 `/sync/bot/status`；不可用时无缝回退 P10 本机助手 | 保证纯本机用户和离线状态体验不退化 |
| 7 | 医疗安全红线 | 拦阻诊断/剂量推荐问法，但放行纯事实记录与历史查询（如「昨天最高体温」「发烧 38.5 喂美林 2.5ml」） | 避免误杀真实照护记录与事实回顾，同时严守不给医学建议红线 |

## 架构与数据模型

```text
BabyTime PWA (AgentHome.vue + BotMemoryDialog + BotRulesDialog)
  ├── 在线且已开同步 ──► /sync/bot/* (家庭密钥) ──► server/bot/runtime.ts + proactive.ts
  │   └── AI 已启用 ──► ai-service.ts 直连本机配置的模型，逐轮提交回复
  │                                                      │
  │                                                      ├── server/bot/tools.ts ──► src/domain/* + store.push()
  │                                                      ├── server/bot/memory.ts ──► SQLite bot_memories
  │                                                      └── server/bot/channel.ts (InAppChannel / 预留 IM)
  └── 离线 / 未开同步 ──► P10 本机模式 (askRecords + voice-parser + localStorage)

外部助手 ──► POST /sync/mcp (只读令牌) ──► server/mcp.ts (保持 4 类脱敏只读)
```

### SQLite 扩展表（`sync.db`）

- `bot_messages(id, baby_id, role, content, cards_json, action_id, source, meta_json, created_ms, read_ms)`
- `bot_actions(id, message_id, baby_id, status, action_kind, target_kind, target_id, before_json, after_json, summary, created_ms, resolved_ms)`
- `bot_memories(id, scope, baby_id, category, content, source_msg_id, updated_ms, deleted)`
- `bot_rules(id, baby_id, rule_kind, enabled, config_json, last_fired_key, updated_ms)`

### HTTP 接口（`/sync/bot/*`）

- `GET /sync/bot/status`：返回 `{ ok: true, clientModelSupported: true, unreadByBaby }`
- `GET /sync/bot/feed?babyId=&limit=`：返回按宝宝隔离的云端消息流（附带关联 `action` 状态）与未读数
- `POST /sync/bot/feed/read`：将指定宝宝未读消息标记为已读
- `POST /sync/bot/chat`：发送 `babyId`、`text` 和可选的 `requestId`，返回消息、批次动作及 `syncNow`。同一请求标识重试时返回已有回合，换内容复用标识返回 409。含待确认记录的新增批次整体等待确认。
  - 浏览器启用模型时发送 `useClientModel: true` 与 `requestId`。收到 `modelRequest` 后直连模型，再用同一 `requestId` 提交 `modelResponse: { id, reply }`；`reply: null` 取消本轮。服务端在整轮成功后统一提交。
- `POST /sync/bot/actions/:id/confirm` / `cancel` / `undo`：确认待确认草稿、取消草稿、撤销已执行写入
- `GET / POST /sync/bot/memories`、`PATCH / DELETE /sync/bot/memories/:id`：长期记忆增删改查
- `GET / PUT /sync/bot/rules`：按宝宝读取/更新 7 类主动规则与夜间免打扰窗口
- `POST /sync/bot/proactive/run`：手动触发一次当前宝宝或全部宝宝的规则巡检

### 长期记忆分类

| category | scope | 用途 |
|---|---|---|
| `preference` | `baby` | 常用奶粉、常规奶量、夜奶习惯等照护偏好 |
| `allergy_food` | `baby` | 已试辅食与不适/过敏反应 |
| `routine` | `baby` | 常见入睡、小睡与作息节律 |
| `family` | `family` | 照护成员称呼与时间段分工 |

### 主动管家规则

| ruleKind | 默认开关 | 默认触发条件 | 幂等键 |
|---|---|---|---|
| `daily_digest` | 开 | 每日 21:00 汇总当天喂奶/睡眠/尿布/体温 | `daily_digest:<YYYY-MM-DD>` |
| `weekly_digest` | 开 | 每周一 09:00 汇总上个完整自然周（周一至周日） | 按报告起止日期去重 |
| `monthly_digest` | 开 | 每月 1 日 09:00 汇总上个完整自然月 | 按报告起止日期去重 |
| `handoff_summary` | 开 | 每日 18:00 推送当日交接摘要 | `handoff_summary:<YYYY-MM-DD>` |
| `health_reminder` | 开 | 每日 09:00 检查 7 天内到期与逾期疫苗/儿保 | `health_reminder:<YYYY-MM-DD>` |
| `ongoing_sleep_guard` | 开 | 进行中睡眠超过 180 分钟 | `ongoing_sleep_guard:<entryId>` |
| `feeding_window_hint` | 关 | 超过 `nextFeedingReference` 30 分钟且当日有记录 | `feeding_window_hint:<lastFeedingAt>` |

夜间免打扰窗口默认 `22:00 – 07:00`，窗口期内跳过所有主动推送。

### 照护报告与分享（2026-12-01）

- 日报、周报、月报共用 `src/domain/care-report.ts` 的规则统计。手动生成本周期或上周期报告不调用模型；当前周期截止到生成时刻，不含未来记录。
- 展示记录覆盖天数与累计指标，不把缺失记录的日期当作完整零值，也不默认生成日均。吸出量单列，不计入已记奶量；睡眠按自然日切分，仅累计已结束区间，保留周期两侧记录完成配对。
- 报告快照随 `BotMessageMeta.report` 保存在消息中，刷新或后来修改原记录不会改写历史报告，无需新增表或数据库迁移。
- 助手顶部「报告」提供手动入口；消息下的「分享卡片」打开 PNG 预览，支持图片下载与设备系统文件分享。预览和导出使用同一图片，不引入第三方截图依赖。
- 图片仅在本机生成，含宝宝昵称与汇总，不含备注、原话或用药剂量。系统分享取消时不自动下载；不支持文件分享的设备仍可保存图片。

## 任务清单

- [x] **P11.0** 撰写计划文档 `docs/PLAN-P11-personal-agent.md`
- [x] **P11.1** 服务端基础设施与 Bot 内核
  - [x] `scripts/sync-files.ts` 支持多行 import 闭包收集，更新 `server/sync.ts` `botData()` 与 `db` 暴露
  - [x] `server/bot/types.ts`、`server/bot/channel.ts`、`server/bot/store.ts`
  - [x] `server/bot/tools.ts`（全 8 类查询、健康/生长/交接查询、分级写入与撤销、记忆工具）
  - [x] `server/bot/runtime.ts`（医疗红线判断、显式记忆指令、本机直答、LLM 工具循环、未配 LLM 规则降级）
  - [x] `server/sync.ts` 挂载 `/sync/bot/*` 路由，与 `/sync/mcp` 严格隔离
- [x] **P11.2** 结构化长期记忆系统
  - [x] `server/bot/memory.ts`（分类校验、数量上限、Prompt 注入格式化、显式记忆解析）
  - [x] 前端 `BotMemoryDialog.vue` 增删改查管理面板
- [x] **P11.3** 主动管家与定时巡检
  - [x] `server/bot/proactive.ts`（7 类规则、跨午夜免打扰、幂等键与规则模板）
  - [x] `server/sync.ts` 启动 5 分钟 Heartbeat 定时器
  - [x] 前端 `BotRulesDialog.vue` 规则与免打扰设置面板
- [x] **P11.4** 前端整合、隐私说明、部署与测试验证
  - [x] `src/lib/sync-service.ts` 新增通用 `syncApiRequest` 与 `src/lib/bot-service.ts` 封装
  - [x] `src/components/AgentHome.vue` 与 `src/App.vue` 接入云端 Personal Agent（含主动卡片、动作确认/撤销、记忆反馈、离线回退 P10）
  - [x] 更新 `docs/PRIVACY.md`、`scripts/deploy-remote.sh`、`README.md`
  - [x] 新增 `tests/bot-store.test.ts`、`tests/bot-runtime.test.ts`、`tests/bot-proactive.test.ts`、`tests/bot-server.test.ts` 并更新 `tests/sync-deploy.test.ts`
  - [x] 全量通过 `npm run check`、`npm run build`、`npm test`

## 风险与回滚

- **风险**：
  - 当前设备未启用模型时，规则支持记账、固定问答与显式记忆，界面提示可在「我的 → AI 辅助整理」启用模型。
  - Node 原生运行 `.ts` 对相对路径后缀与 `import type` 敏感：通过 `tests/sync-deploy.test.ts` 拷贝独立目录真实拉起服务进行验证。
  - 定时主动推送在服务重启后重复触达：通过 `bot_rules.last_fired_key` 持久化幂等键防止重复发送。
- **回滚**：
  - 前端若关闭同步开关，立即回到 P10 本机模式；
  - 服务端 `bot_*` 表完全独立于原有 `records / singletons / blobs` 表，不影响既有同步与备份格式；
  - 在当前设备暂停 AI 辅助整理，下次对话即切换到规则模式。

## 结果记录

- **2026-11-29**：完成 P11.0 ～ P11.4 全部设计与实现：
  - 服务端：`server/bot/`（`types.ts`、`channel.ts`、`store.ts`、`memory.ts`、`tools.ts`、`runtime.ts`、`proactive.ts`、`index.ts`），并在 `server/sync.ts` 挂载 `/sync/bot/*` 与 5 分钟后台 Heartbeat 定时器；`/sync/mcp` 继续维持只读令牌与 4 类脱敏字段隔离。
  - 前端：`src/lib/sync-service.ts` 新增 `syncApiRequest`、`src/lib/bot-service.ts`、`src/components/BotMemoryDialog.vue`、`src/components/BotRulesDialog.vue`，`src/components/AgentHome.vue` 与 `src/App.vue` 接入云端 Personal Agent 并保留离线/未开同步回退 P10 本机模式。
  - 工程与文档：`scripts/sync-files.ts` 支持多行 import/export 闭包收集、`scripts/deploy-remote.sh` 默认补写 `TZ=Asia/Shanghai`、同步更新 `docs/PRIVACY.md` 与 `README.md`。
  - 验证：`npm run check`、`npm run build` 均退出码 0；`bash -n scripts/deploy-remote.sh && bash -n scripts/deploy.sh` 通过；`npm test` 全部 394 项测试通过（0 失败、0 跳过，含新增 `tests/bot-store.test.ts`、`tests/bot-runtime.test.ts`、`tests/bot-proactive.test.ts`、`tests/bot-server.test.ts` 及更新后的 `tests/sync-deploy.test.ts`）。
- **P1 复核修复**：确认和撤销会检查记录快照。模型只准备写入，整轮完成后在同一事务内提交对话、记录与动作。新增记录可整批确认和撤销，接种沿用语音流程的剂次规划。同一请求在并发发送、服务重启或同一标签页刷新后重试时只保存一次。新增 12 项回归，`npm test` 共 406 项通过，类型检查与生产构建通过。
- **2026-11-30 家庭助手模型设置合并**：对话复用当前设备的 AI 服务配置，验证了浏览器直连模型、暂停后按规则发送、模型调用中途取消不落库以及刷新后重试不重复记账。`npm test` 418 项通过，`npm run build` 通过，模拟模型与实际同步服务的端到端测试通过。
- **2026-12-01 周报、月报与卡片分享**：完成自然周/月报告、周一及每月 1 日的自动推送、规则短句及顶部「报告」手动入口，日报也保存可分享的统计快照并保留最高体温。PNG 在本机生成，支持预览、保存及系统文件分享。`npm test` 450 项全部通过，生产构建和类型检查通过；Orca 浏览器结合真实本机同步服务验证了手动周报、自动周/月报、跨月睡眠、刷新后历史快照与分享、1080px PNG、320/375/768/1024px 布局、浅深色主题，以及注入系统分享接口后的成功、取消和失败分支。iPhone/Android 原生分享面板仍需真机验证。未部署、未提交。
- **2026-12-01 iPhone 主屏幕相册保存修复**：用户反馈原「保存图片」没有进入相册；复现确认按钮只调用文件下载，未调用系统分享。iOS 改为「保存到相册」，直接把预生成的 PNG File 交给系统菜单并提示选择「存储图像」或「添加到照片」；不可用或失败时显示长按引导，取消不自动下载。预览改为本机 PNG data URL 并保留原生长按菜单，其他设备明确显示「下载图片」。新增 4 项回归，454 项测试与生产构建全部通过；模拟 iPhone 主屏幕环境中检查系统调用保留用户激活、取消/失败/不可用不下载、320/393px 排版，电脑端下载回归通过。尚未在真实 iPhone 上验证相册写入，未部署。
