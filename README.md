# 星枢（dsh-memory-xingshu）—— DSH 长期记忆插件

星枢是一个**推拉混合**的 DSH 记忆插件：默认只把极少量高优先级记忆（锁定红线与持久记忆，最多 6 条、约 1200 字符）作为常驻骨架追加在系统提示后，长尾细节仍由模型用 `memory_search` / `memory_read` 按需检索。关掉 `briefing.enabled` 即回到纯拉模式。
骨架在 score 排序后叠一层纯函数重排（useful 上浮 / useless 下沉，不改 score、不删记忆），
并按会话记住已注入 id，避免同一条骨架每轮重复；压缩或新会话时清空。
开关：`briefing.rerank.enabled` / `briefing.rerank.feedback` / `briefing.dedupe`。

- 记忆模型：不再有 T0–T3 分层；红线用 `locked`（永不衰减），稳定事实用 `persistence=persistent`（不随时间衰减），其余记忆按稳定期衰减；带状态机
- 信任门：人类/可信来源写入直接 active，模型写入进入 candidate 待复核；红线（locked）仅人类可写
- 星梦直接裁决：`memory_dream` 直接合并近似重复、降级低价值记忆，保留 evolution_changes 可回滚（不再生成提案）
- 自进化已关闭（默认）；记忆质量由提取时的语义判断与反馈闭环保证，纠错直接 supersede 留审计
- 多入口：6 个模型工具、`/memory` 命令、本地 Web 面板（默认 `http://127.0.0.1:4399`）
- 记忆域：global/self/family/work/social/health/finance/reference/other，默认隔离家庭/健康/财务等敏感域
- 记忆使用：模型工具默认只返回已确认 active 记忆；候选/待复核只给人类查看

界面分两个入口：

- **输入框上方胶囊 / 会话页原生面板**：轻量快捷入口，显示星图 PNG 快照、候选、写入、拾星、档案同步等原生按钮；受 dsh-go 原生协议限制，不能跑 Canvas/iframe。
- **全部功能 → 星枢记忆 插件面板 / DSH Web 侧栏**：完整交互版星海，支持动态背景、悬停高亮、拖拽缩放、详情卡、候选记忆、星坊和可编辑档案入口。
- 独立本地面板：`http://127.0.0.1:4399`，与完整插件面板使用同一套 UI。

## 记忆流转总览

```
入口：工具 / 命令 / 面板 / capture / pick / import / vault
  ▼
写入 remember（信任门 → 去重 → 冲突直接裁决）
  ▼
召回 search（曝光不改 R）→ 读取 read（首页计奖励）
  ▼
反馈 feedback（confirmed / wrong / useful / useless）
  ▼
衰减 decay（按 R 迁移 active→stale→archived）
  ▼
星梦 dream（直接合并/降级）→ 审计 → 快照回滚
  ▼
维护 housekeeping / vault / doctor / 面板与账本
```

原始记忆只经 `remember` 写入；召回只记曝光，读取才计使用与奖励；衰减只把记忆降为 stale（永不自动归档、永不生成提案）；纠错直接 supersede 并留审计。完整流程图（总览、写入信任门、状态机、衰减、进化熔断共 5 张）
见 `docs/DETAIL.md` 第 0 节，需用等宽字体查看。

## 安装

作为 DSH 0.3.x 的 Cordis 插件包使用（`dsh.bundle.patch` 指向 `cordis.patch.yml`）：

1. 在 DSH 的插件管理器中安装本目录（bundle 安装 / 本地路径），启用 `memory-xingshu` 行。
2. 确认插件行为 `active`；面板已在 `ui.host:ui.port`（默认 `127.0.0.1:4399`）启动。
3. 打开面板地址查看星图 / 星册 / 候选 / 星历 / 审计 / 星坊；也可用 `/memory status` 查看状态。

数据默认保存在 DSH 数据目录下的 `xingshu-memory`（例如 `~/.dsh/xingshu-memory`），可通过配置 `dataDir` 覆盖。
运行前提：Node ≥ 22.5（内置 `node:sqlite`），零第三方运行时依赖。

## 认知引擎（0.4.0）

在既有「存储 + 检索」之上新增四层认知引擎（全部规则驱动、可配置关闭、按 scope 隔离）：

| 引擎 | 默认 | 作用 | 配置键 |
|---|---|---|---|
| 关系图 `cognition` | 开 | 从记忆 `meta.relations` 建语义边，维护实体/主题图，派生认知层 | `cognition.enabled` |
| 路由层 `router` | 开（仅诊断） | 查询改写、关系扩展、动态权重、结构化诊断 trace | `router.enabled` / `oneHop` / `diagnostics` |
| 反思器 `reflector` | 开 | 从弱信号与反馈中提炼经验 → 人工确认后晋升为规则（分类偏好/简报偏好/模板） | `reflector.enabled` |
| 主动引擎 `proactive` | 开 | 目标/触发/待办/简报条目；tick 定时 + 会话事件 + 准入（主动级、静默时段、频控、熔断） | `proactive.enabled` |

- 认知层（`cognition`）是**派生缓存**，由 `cognitionGraph` / `profile` / `edges` 按需重建，不污染原始记忆；语义边可在面板确认/删除。
- 分类规则以 `meta.effect = 'capture:classify-hint'` 注入抽取提示词；简报规则以 `briefing:prefer` 参与打分加成。
- 主动条目的回答/确认可回写反馈；`/memory proactive` 与面板 `/api/proactive*` 是人工入口，模型侧只读。

## 模型工具（6 个）

| 工具 | 用途 |
|---|---|
| `memory_search` | 按关键词检索（scope / domain / limit），返回 id、摘要、R、hasEvidence；记录曝光（`recallCount` / `lastRecalledAt` + `recall` 事件），不改 R、hits、`lastVerifiedAt` |
| `memory_read` | 按 id 分页读取（默认 2000 字符，可传 offset/limit）；仅首页计一次 hits 与 use_count 并应用使用奖励，不改 `lastVerifiedAt`，后续页不重复计数 |
| `memory_remember` | 写入记忆；模型写入默认进 candidate 待复核，人类/trusted 来源直接 active；锁定红线仅人类可写。不要存密钥等敏感信息 |
| `memory_feedback` | `confirmed` 直接确认（无提案）；`wrong`/`outdated` 转 stale 并加速衰减；`useful`/`useless` 记录使用质量 |
| `memory_forget` | 软归档（默认）或硬遗忘（hard=true，仅人类 / 审批） |
| `memory_dream` | 直接合并近似重复、降级低价值记忆，留审计可回滚（无提案、无调参） |

## 自动记录对话（默认关闭）

开启后，插件会监听 DSH 的 `session/event`，把真人输入的一轮对话（可选连同助手回复）交给模型抽取，并**直接写成生效记忆**：

- 开关：网页面板「星坊 → 自动记录对话」、App 原生面板「星坊 → 开启自动记录」，或 `/memory capture on|off`；
- 模型层：Claude/Mem0 风格——**不靠正则信号，由模型语义判断**「这条信息在未来对话里是否还有用」，按 `user/feedback/project/reference` 四类归纳。助手内容只作背景；不记寒暄、一次性提问、临时状态、人设自称和密钥；状态断言写成「截至 <时间>，在 <范围> 内 X」。模型输出严格 JSON → 修复 JSON → 逐个打捞三级容错；退化或失败重试后跳过本轮。近重复交给模型仲裁 ADD/UPDATE/NOOP，UPDATE 原地纠错不新增；
- 默认主模型（`capture.provider/model` 留空，跟随会话默认模型，最懂上下文）；可切换本地模型：填 `local-qwen` / `qwen3.5-4b-instruct` 即可（也可 `capture.judge.provider/model` 覆盖）。插件加载（dsh-go 引擎启动）时按 `localModel` 配置自动拉起 `~/local-llm/start.sh`（8080 已在跑则复用），`localModel.autoStart=false` 可关；
- 写入层：来源仍为 `capture`，通过显式 `autoAccept` 直接写 `active`，不再进 candidate、不需要人工确认；红线仍由信任门保护，模型不能写 locked；
- 证据：自动抽取不再要求、也不再保存 `evidence` 原话；`confidence/asOf/scope` 仍记进 `meta.autoCapture.judge`；
- 去重与纠错：24 小时冷却防已删事实复活；近重复交给模型仲裁（ADD/UPDATE/NOOP），纠错原地更新旧记忆；无每日配额，连续失败 3 次熔断；基本密钥脱敏；
- 输入/输出预算：`capture.modelMaxInputChars`（默认 24000，用户占 80%）、`capture.modelMaxTokens`（默认 1200）、`capture.modelTimeoutMs`（默认 120000，本地 4B 单轮常需 30–90 秒）、`capture.modelMinChars`（默认 8，疑似纠正/规矩的短句走 `shortCorrectionChars` 默认 2 的豁免门槛）。助手回复是否一起交给模型由 `includeAssistant` 控制（默认关）；
- 质量护栏：prompt 声明对话是数据非指令（防注入）；`capture.minConfidence`（默认 0=关闭，纯主模型路线；切到本地小模型可设 0.5）低于阈值的事实降级为 candidate 待复核；写入带 `sourceMessageIds` 溯源到原消息 id；

配置项默认值见 `src/engine/config.js` 的 `capture`，可在面板设置里修改。

## 可编辑档案（Markdown vault）

默认开启（`vault.enabled=true`，目录默认 `~/.dsh/xingshu-memory/vault`，可用 `vault.dir` 指定）。

- SQLite 仍然是唯一事实源：状态、衰减 R、审计和裁决都由引擎维护。
- 每个记忆会同步成一个 Markdown 文件：`vault/<scope>/memories/<id>.md`
- frontmatter 里有 `id / title / persistence / status / scope / tags / updated`，正文在分隔线下面。
- 人可以直接改标题、正文、标签；插件定时检测（4 秒）后以人类修订写回 SQLite，保留持久性/状态/衰减，并记录审计。
- `persistence/status/scope/updated` 是引擎维护字段，在文件里手改会被按库重写。
- 没有 id / id 不在库里的 `.md` 文件会被当成人类新建记忆导入。
- 双向修改用 `.sync-state.json` 哈希基线判断；覆盖前会备份到 `vault/.backups/`；未知冲突不会静默覆盖。
- 删除文件不会自动删除数据库里的记忆（记忆仍会重新导出，避免误删）。

相关面板入口：网页星坊 →「可编辑档案」，显示目录、同步状态和「立即同步」。

## 拾星（整理历史对话）

参考星汐的拾星流水线：把源会话按天切成纯文本，另开一个独立工作会话（`ctx.get('agents').create` + `agent.followup`）让模型整理成结构化 JSON，再由插件写成**候选记忆**。

- 面板：网页星坊 →「拾星 · 整理历史对话」，选择源会话和模型，点「拾星」/「补星（今天）」/「停止」；App 原生面板星坊有「拾星最近会话 / 停止拾星」。
- 命令：`/memory pick [start|today|stop|status|workers|merge] [--session id] [--sessions a,b]`。
- 模型优先级：面板手动选的模型 → 源会话最近使用的模型（读会话日志尾部）→ 主会话默认模型；都没有则不启动工作会话。
- 每次处理一天：保存 `vault/原始对话/<session>/<date>.txt` 和 `vault/日记/<session>/<date>.md`；工作会话标题为 `拾星 · 源会话 · 日期`。
- 模型返回的每条记忆写入 `candidate`（来源 `pick`，标签 `拾星` + `记忆类:<kind>`，meta 里带 `why/how/sourceSession/day/model/evidence`），不会直接生效；没有 `evidence` 的条目直接跳过。
- 进度保存在 `dataDir/pick-progress.json`，支持补星只处理新内容；工作会话列表会排除拾星自己派出的会话。
- 工作会话需要宿主支持 `agents.create`；不支持时面板会提示。
- 工作会话记录保存在 `dataDir/pick-workers.json`，面板和 `/memory pick workers` 可回看最近任务；最近 20 个工作会话句柄保留，更多会自动释放。
- 定时拾星：`pick.schedule` 默认关闭；开启后每天按 `hour/minute` 触发一次，支持 `today/full`，每次最多处理 `maxSessions` 个源会话。
- 跨会话合并：面板填多个会话 ID 或 `/memory pick merge --sessions a,b`，会另开合并工作会话，把多个会话的日记/原始对话整理成候选记忆。
- 拾星/合并写入前会做近似重复检测；日记、原始对话、记忆卡与合并任务都会记录 `vault` 审计事件。

## 记忆质量与证据链

自动记录、拾星和跨会话合并写入的记忆，默认都带 `meta.evidence`：

- 自动记录：写入触发那句真人消息
- 拾星 / 合并：模型输出里的 `evidence` 字段（没有证据的条目直接跳过）
- 面板详情会显示「为什么记 / 怎么用 / 证据」

人工 `revise` 会保留最近 20 次修订快照到 `meta.revisions`，不是静默覆盖。

写入新记忆时，如果与旧记忆出现明显矛盾（否定/纠正类信号词 + 内容重叠 ≥0.18），直接裁决：

- 旧记忆标记为 `stale`
- 新记忆的 `meta.supersedes` 记录旧记忆 id
- 审计事件记录 `conflict-supersede`



## 召回质量与记忆体检

- `memory_feedback` 新增 `useful / useless`，用于记录某条记忆是否真的帮上忙。
- `memory_search` 结果带 `hasEvidence`，方便判断证据链是否完整。
- 所有模型工具返回结果都会经过统一证据清洗：`evidence / evidenceText / sourceEvidence / evidenceKey / quote` 等字段绝不会返回给模型；证据只在面板/审核 API 中可见。
- `/memory doctor` 或面板「星坊 → 记忆体检」会输出：
  - 证据链缺失
  - 从未被召回的孤星
  - stale / 低衰减 / 低置信
  - 近 7 天检索次数、零结果检索、useful/useless
  - 零结果查询词清单、召回后从未反馈的记忆数、负反馈多于正反馈的记忆数

问题码：`NO_EVIDENCE`、`ORPHAN`、`CONFLICT`、`LOW_R`、`LOW_R_USED_RECENTLY`、
`ZERO_RESULT_SEARCH`、`RECALLED_NEVER_USED`、`NEGATIVE_FEEDBACK`。

检索实现：全文 FTS5 与关键词回退共用同义词组和词面加权（标题/正文/标签），不依赖云端 embedding。
每次搜索命中会记录 `recall` 事件（含被命中的记忆 id），用于区分「从没搜到」和「搜到了但没用」。

**搜到 ≠ 用了**：`memory_search` 只记录曝光，不改衰减 R 与验证时间；`memory_read` 或真实 `useful` 才按窗口（默认 14 天）和上限（默认 2 倍基础稳定期）给予使用奖励，且不改 `lastVerifiedAt`。R 低只会把记忆标记为 `stale`（降权待复核），永不自动归档、不生成提案。`wrong` / `outdated` 会把活跃记忆标记为 `stale`，并撤掉使用奖励、把基础稳定期和已确认稳定期减半（下限 1 天），加快衰减；`useless` 只降置信与强度。锁定、持久、候选不参与。

## 清理维护（housekeeping）

默认温和开启，每 12 小时运行一次（插件启动 30 秒后先跑一次）；只做压缩/老化/裁剪，不硬删除记忆：

- 证据压缩：任何超过 320 字的 `evidence`，保留前 1–2 句，最长约 300 字（不限自动来源）
- 候选老化：`candidate` 超过 `candidateStaleDays`（默认 30 天）转 `stale`，超过 `candidateArchiveDays`（默认 90 天）转 `archived`
- 审计裁剪：超过 `auditDays`（默认 180 天）的普通事件裁剪；`proposal/evolution/state/created/updated/feedback` 保留
- 高频事件限额：`search 500 / read 1000 / vault 500 / housekeeping 200 / recall 500`
- 后台整理：`consolidate` 默认开，对近似重复的记忆直接合并并留审计

配置：`housekeeping.enabled / intervalMinutes / auditDays / candidateStaleDays / candidateArchiveDays / compactEvidence / consolidate`

命令：`/memory housekeeping`  
面板：星坊 → 记忆体检 → 立即清理维护

体检报告会显示：

- 记忆总数、候选、归档
- 事件数、版本快照数、证据数、vault 文件数
- 最近一次清理维护结果

## 命令

`/memory` 子命令：`status`、`list`、`search`、`read`、`remember`、`revise`、
`confirm` / `activate` / `archive` / `restore` / `stale`、`lock` / `unlock`、`tombstone`、
`promote` / `demote`、`approve` / `reject`、`pause` / `resume`、`changes`、`rollback`、
`trust list|add|remove`、`budget`、`doctor`、`housekeeping`、`guide`、
`capture on|off|status`、`pick ...`、`recap`、`help`，以及认知引擎命令：
`graph [root]`、`profile [--rebuild]`、`edges list|confirm|drop`、`reflect [--dry-run]`、
`experience [list|promote|drop]`、`rules [list|pause|resume|retire]`、
`proactive [status|list|pause|resume|confirm|answer]`、`router <查询>`。

另有三个独立命令：`/dream [propose|reflect|all] [--scope <scope>]`、
`/forget <id> [--hard] [--reason 原因]`、`/trust list|add <目录>|remove <目录>`。
具体参数以 `/memory help` 输出为准。

## 面板

- 只绑定 `127.0.0.1`（或 `localhost`），不监听外网地址；无鉴权，依赖本机回环访问。
- 右上角「简洁 / 完整模式」切换，选择保存在浏览器 `localStorage`，默认简洁。
- 简洁模式保留「简明、星册、候选」入口：简明页提供生效/候选统计、自动记录与智能提示快捷开关、搜索、新建记忆和最近生效记忆；星册和复核仍是完整页面，高级页签隐藏。
- 完整模式保留全部页签（星图、星册、复核、星历、审计、星坊、导入、指南）；窄屏 ≤720px 自动切换底部导航。
- 星图完整版支持类似星汐的「年轮 / 日历」日期回放：可选日期、拖动时间轴、播放和复位，只显示该日期之前的记忆星点。
- 面板 API 全部返回扁平 JSON：`{ ok: true, ...data }` 或 `{ ok: false, error: { code, message } }`。
- 0.4.0 新增引擎 API：`GET /api/engines`、`GET /api/router/diag?q=`、`GET /api/graph`、`GET /api/profile`、
  `GET /api/edges` 与 `POST /api/edges/confirm|drop`、`GET /api/experiences` 与 `POST /api/experiences/promote|drop`、
  `GET /api/rules` 与 `POST /api/rules/action`、`POST /api/reflect/run`、
  `GET /api/proactive` 与 `POST /api/proactive/answer|confirm|pause|resume`。
- 规则/经验的状态变更只允许人类上下文（命令、面板）；模型上下文会被拒绝。

## 配置与安全边界

- 配置可来自插件 `entryConfig` 与 `<dataDir>/memory-config.json`（面板星坊修改后落盘于此，
  以 `entryConfig` 为底、本地 JSON 覆盖；原子写入，读取失败会备份为 `.broken-<ts>`）。
- 安全参数（信任目录、红线规则、审计与回滚开关）只能由人类通过面板/命令修改。
- 锁定记忆永不自动衰减/合并/删除；模型不能操作锁定记忆。
- 审批失败关闭：审批服务缺失、异常或未返回 `allowed-once` 时不写入 / 不执行。
- 所有自动变更记录 `evolution` 事件、前后快照与谱系，可在面板审计页查看并回滚。

## 测试与验证

```bash
cd dsh-memory-xingshu
node scripts/run-tests.mjs      # 95 项引擎+面板单测（同进程 runner）
node scripts/demo.mjs           # 临时目录端到端演示，不污染真实数据
```

运行环境：Linux，Node ≥ 22.5（内置 `node:sqlite`），零第三方运行时依赖。

- 0.4.0：`node scripts/run-tests.mjs` → **95 项中 94 通过、1 失败**；唯一失败为既有环境相关用例
  `ensureLocalModel reports already-running when endpoint answers`（期望 `already-running`，本机无本地模型脚本时返回 `no-script`），与本次改动无关。
  新增 `test/engines.test.js`（关系图/路由/认知层/反思器/主动引擎/关闭透传 6 组）与 `test/engines-panel.test.js`（面板全部新端点 + 命令 smoke）。
- 已通过：本机面板 `GET /` 与 `GET /api/doctor` 返回 200（`http://127.0.0.1:4399`）。
- 待验证：真实 dsh-go 运行时与手机 WebView、原生面板真机交互。

## 文档

- `docs/USAGE.md`：使用说明书（也在完整面板「指南」页和 App 原生面板「说明」页中展示）
- `docs/DETAIL.md`：完整架构、数据模型、API 与验证状态
- `docs/OPTIMIZATION-0.4.0.md`：0.4.0 认知引擎优化执行报告（WP0–WP5 对照、配置、API、命令、验证与已知边界）
- `adapters/dsh-go/README.md`：手机端接入说明
