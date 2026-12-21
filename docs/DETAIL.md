# 星枢记忆（dsh-memory-xingshu）· 逻辑总览

> 本文件描述**当前代码**的实际行为。早期版本中的 tier 分层、提案审批、自进化、自动调参均已移除；
> 数据库里的 `tier` 列仅为兼容旧数据保留，代码不再使用（新库已 DROP 该列）。

DSH 长期记忆插件。默认**推拉混合**：系统提示后追加极少量高优先级记忆（锁定红线与持久记忆，
最多 6 条、约 1200 字符）作为常驻骨架；长尾细节由模型调用 `memory_search` / `memory_read` 按需检索。
`briefing.enabled=false` 回到纯拉模式。骨架在 score 排序后叠一层纯函数重排（useful 上浮 / useless 下沉，
不改 score、不删记忆），并按会话记住已注入 id；压缩或新会话时清空。

## 0. 全链路总览

```
工具/命令/面板/capture/pick/import/vault
        │
        ▼
service.remember  →  信任门（红线仅人类、模型写候选）→ 去重(contentHash) → 冲突 supersede
        │
        ▼
store.search（曝光，只加 recallCount）  →  store.read（首页计 hits + 使用奖励）
        │
        ▼
feedback（confirmed 直接确认；wrong/outdated 原地纠错并 stale）
        │
        ▼
scan → store.decay（只降级为 stale，不自动归档、不改 lastVerifiedAt）
        │
        ▼
dream（直接合并近重复 / 低 R 降级 stale）  →  housekeeping（候选老化、账本、审计裁剪）
        │
        ▼
hard forget → 快照落盘 → 可人类回灌（restoreSnapshot）
```

已移除的子系统（保留兼容入口，恒返回禁用）：
- **自进化**：`runEvolution` 恒返回 `{ skipped:'evolution-removed', appliedChanges:[], proposals:[] }`；
  仅 `rollback()` 还能回滚历史变更。
- **自动调参**：`runTuning` 返回 `{ skipped:'tuning-removed', enabled:false }`。
- **提案审批**：无 `approveProposal` / `listProposals`；纠错走原地 supersede，无需审批。

## 1. 写入信任门（`service.remember`）

```
source = input.source ?? ctx.source ?? 'model'
  human   = user/command/human/panel/user:approved/user:dream-accept
  model   = 'model' | 'model:*'
  trusted = human 或 originPath/path/cwd 命中 trustDirs
locked = Boolean(input.locked)   // 红线标记；persistence 仅人类可写 persistent
  ▼
locked 红线？
  ├─ 是 → 仅 human / trusted 可写 active+locked；模型写红线抛 T0_LOCKED
  └─ 否 → human / trusted → active
           model / 其它 → candidate（待人类复核）
  ▼
persistence = input.persistence 或 input.meta.persistence
  ├─ 'persistent' → 仅人类可写；模型写抛 VALIDATION（持久记忆不参与衰减，模型不能借此绕过遗忘曲线）
  └─ 其它 → 'temporal'（默认）
  ▼
标题 ≤200；canonicalFact 第一人称改第三人称（改写且无证据补 meta.evidence=原文 600）
scope 解析：模型写不可见 scope → SCOPE_FORBIDDEN
  ▼
createMemory → findDuplicate(contentHash) → 命中 duplicate:true 直接返回
  ▼
落库 + _safeRewrite(scope) + 冲突检测（否定/纠正信号 + token 重叠 ≥0.18 → 旧记忆 supersede）
```

去重按 `contentHash`，重复写入不新建、不重写账本。冲突纠错是**原地 supersede**：旧记忆标 stale，
新记忆 `meta.supersedes` 追加旧 id，不生成待审批提案。

**其它写入来源**：
- **自动记录（capture）**：只认真人消息；模型语义判断「未来是否还有用」，四类
  `user/feedback/project/reference`；严格 JSON → 修复 → 打捞三级容错；红线越权丢弃；
  24 小时冷却去重、近重复交模型仲裁 ADD/UPDATE/NOOP；来源 `capture`，通过 `autoAccept` 直接 active，
  不保存 evidence。语义模式无正则闸门。
- **拾星（pick）**：独立工作会话整理历史会话为结构化 JSON，逐条直接写 active，标签 `拾星` + `记忆类:<kind>`。
- **文档导入**：按约 1500 字分段交给模型提取，结果直接写 active，带「文档导入」标签。
- **vault 人工编辑**：4 秒轮询，按人类修订写回 SQLite；无 id/未知 id 的 md 作为人类新建导入。

## 2. 记忆模型

### 2.1 两个正交维度

不再有 T0–T3 分层。用两个正交维度表达"重要且持久"：

| 维度 | 取值 | 含义 |
|---|---|---|
| `locked`（红线） | true / false | 红线：仅人类可写、永不衰减、R 恒为 1、召回加权 |
| `persistence` | `temporal` / `persistent` | 持久记忆：不随时间衰减、不参与使用奖励、不参与星梦合并/衰减；仍可编辑、可归档 |

`persistent` 与红线的区别：持久记忆不锁定、可编辑、可归档，只是时间不再让它变淡；
红线则连模型写入都被禁止。两者都只允许人类显式写入 `persistent` / `locked`。

### 2.2 状态

`active`（可作事实使用）、`candidate`（待复核）、`stale`（待复核的旧记忆）、
`archived`（归档）、`tombstoned`（墓碑）。模型只看 `active`；人类可看候选/待复核/归档。

- `candidate` 老化由 housekeeping 管（30 天 → stale，90 天 → archived），**不是衰减**。
- `decay` 只处理 `active`/`stale`，永不自动归档。

### 2.3 留存度 R

- `locked` 红线 与 `persistence=persistent`：`R = 1`（不衰减）。
- 其余：`R = exp(-deltaDays / stabilityDays)`，`deltaDays = max(0, (now - lastVerifiedAt)/86400000)`，
  保留 6 位小数；`minRetention`（默认 0.02）作为地板，纯时间流逝不会把 R 压到 0。
- `reviewMode`:
  - `spaced`（默认）：仅当 `feedbackStats.lastKind === 'useful'` 且有 `lastAt` 时，把衰减起点重置到该时点；
    **曝光/读取不重置**——避免把"看到"误当"记住"。
  - `legacy`：始终以 `lastVerifiedAt` 为起点。
- `stabilityDays = 基础稳定期 + 使用奖励`；`lastVerifiedAt` 只在确认/激活时更新，使用与召回都不改它。

### 2.4 关键字段

`tier`（兼容旧数据，代码不用）、`status / scope / tags / subject / confidence / strength /
stabilityDays / baseStabilityDays / hits / verifiedCount / recallCount / lastRecalledAt /
useCount / lastUsedAt / usageBonusDays / locked / persistence / source / meta / contentHash /
feedbackStats / R`。

- `hits`：被 `memory_read` 首页读取次数；`verifiedCount`：被确认次数。
- `recallCount / lastRecalledAt`：被搜索命中的曝光。
- `useCount / lastUsedAt`：真实使用（读取或 useful）。
- `feedbackStats`：`confirmed / wrong / outdated / useful / useless / lastKind / lastAt …`。

## 3. 召回与读取

### 3.1 搜索（`store.search`）

- FTS5 全文检索 + 关键词回退（FTS 命中被过滤空时自动回退）。
- 词面加权：标题 > 标签 > 正文；同义词组扩展（偏好/喜欢/习惯、名字/姓名、住址/地址 等）。
- 综合分：`相关度 × 红线加权 × 存活度(R) × 置信度 + 0.25 × 词面分`。
- 域隔离：默认过滤敏感域（family/social/health/finance），`includeSensitive=true` 才纳入。
- 状态：模型只看 `active`；人类可看候选/待复核。

**曝光 ≠ 使用**：命中后批量 `recall_count + 1`、更新 `last_recalled_at`、写 `recall` 事件，
**不改 R、hits、lastVerifiedAt、updated_at**。

### 3.2 读取（`store.read`）

- 模型只能读 `active` 且可见 scope 的记忆，否则 `NOT_FOUND`（不泄露存在性）。
- 仅首页（`offset===0`）计数：`hits+1`、`useCount+1`、`lastAccessAt/lastUsedAt`、应用使用奖励、写 `read` 事件；
  后续分页不重复计数。
- 分页由工具层切分（`limit` 200–4000，默认 2000）。

## 4. 反馈

`memory_feedback` 支持 `confirmed / wrong / outdated / useful / useless`。

- `confirmed`：直接确认（无提案）。`candidate/stale → active`，`verifiedCount+1`，更新 `lastVerifiedAt`；
  稳定期 `min(base×8, stability×1.5)`、`confidence+0.1`、`strength×1.2`；红线保持 R=1。
- `wrong / outdated`：一律 `confidence×0.6`、`strength×0.7`、`status='stale'`；
  非红线 active 还会撤掉使用奖励、把已确认稳定期与基础稳定期各减半（下限 1 天），不改 `lastVerifiedAt`。
  红线需先解锁；模型对锁定记忆反馈被拒。
- `useful`：`stats.useful+1`；同会话不重复加 `useCount`；更新 `lastUsedAt` 并应用使用奖励；
  `confidence+0.03`、`strength+0.05`。在 `spaced` 模式下这是唯一重置衰减起点的反馈。
- `useless`：`stats.useless+1`；不动稳定期与使用奖励；`confidence-0.05`、`strength-0.08`。

## 5. 使用奖励与衰减

### 5.1 使用奖励（`_usageBonusPatch`）

- 跳过红线、锁定、`candidate`、`persistence=persistent`。
- `base = baseStabilityDays > 0 ? 其值 : stabilityDays`。
- 生效：`status !== 'stale' && useCount > 0 && 最近使用在 useBonusWindowDays(14) 内`。
- 生效时：`mult = min(maxMultiplier(2), 1 + 0.2×min(useCount,5))`、`cap = base×8`、
  `bonus = clamp(base×(mult-1), 0, cap - 已确认稳定期)`，`stability = 已确认稳定期 + bonus`（覆盖，不累乘）。
- 失效时回落到已确认稳定期（只撤奖励）；奖励只延长稳定期，不改 `lastVerifiedAt`。

### 5.2 衰减扫描（`store.decay`，`scan` 每次调用）

扫描范围：`locked=0 AND persistence!='persistent' AND status IN ('active','stale')`。

1. 先按最新 `useCount / lastUsedAt` 重算使用奖励。
2. `R < staleR(0.5)` 且当前 `active` → `stale`。
3. **不自动归档**：低 R 只降级、降排序，归档只由显式操作产生。

返回 `{scanned, stale, archived, at}`；`scan()` 后重写所有非墓碑 scope 的账本。

## 6. 星梦（`store.dream` / `service.dream`）

`memory_dream({action})`：`propose` → `store.dream()`；`reflect` → `runEvolution()`（恒禁用）；`all` → 两者。

`store.dream` 直接裁决、**无提案、无人审**：
- `merge`：同 scope、active、未锁、非 persistent，按 `contentHash` 相同或相似度 ≥ `mergeSimilarity(0.6)`
  并查集聚类；组内 ≥2 条直接合并为一条 active（取最高置信/强度，来源 `system:dream`），旧成员墓碑化并记
  `meta.merged_into`。
- `stale`：`R < 0.5 && verifiedCount === 0` 的 active 直接降级 stale，不归档。
- 返回 `{ created, counts:{merge,stale,archive}, proposals:[] }`（`proposals` 恒空，保留字段兼容）。
- 若 evolution 被禁用，`service.dream` 会附 `suggestions`（供人类参考，不自动执行）。

## 7. 硬删除与快照回灌

- `forget(id, {hard:false})`：软归档（active → archived）。
- `forget(id, {hard:true})`：墓碑化（tombstoned，终态）。仅限人类；模型需审批。
- **快照**：`store.tombstone()` 在写墓碑前把整行写到 `<dataDir>/snapshots/tombstone-<id>-<ts>.json`，
  含 `sha256` 内容哈希。写快照失败不阻断原操作。
- `listSnapshots()`：列目录内快照，逐一校验哈希，返回 `name/id/hash/valid/reason/actor/from/createdAt/title`。
- `restoreSnapshot(name, {dryRun})`：仅人类；哈希不一致则中止且零写入；默认干跑只返回报告；
  真实恢复按原行重建（含 persistence）并写 `state` 事件、`snapshot-restore` 动作。
- 入口：命令 `/memory snapshot-restore <name>`、面板 API、service 方法 `listSnapshots/restoreSnapshot`。

## 8. 维护、账本、vault 与骨架

### 8.1 housekeeping

- `enabled=false` 且非 force 时跳过；默认每 720 分钟。
- 补全 `meta.domain` / `meta.subject`；把 `meta.autoCapture.evidence` / `meta.pick.evidence` 提升为顶层。
- `compactEvidence!==false` 时，超 320 字的 evidence 保留前 2 句、最长约 300 字。
- 候选老化：`candidate` 超 90 天 → archived，超 30 天 → stale（跳过红线/锁定）。
- 审计裁剪：删除早于 `auditDays(180)` 的普通事件，保留 `state/created/updated/feedback` 等关键事件。
- 高频事件限额：`search 500 / read 1000 / vault 500 / housekeeping 200 / recall 500`。
- `consolidate!==false` 时每 scope 跑一次 `dream({kinds:['merge']})`（直接合并，无提案）。

### 8.2 账本

`rewriteScopeLedger` 写 `<dataDir>/ledger/<safeScope>.md`：列出该 scope 全部记忆（含 archived，排除 tombstoned，
最多 5000），按 locked/persistent/普通分组，每条含 id/标题/正文/状态/R/置信/强化/锁定标记/tags。
tmp+rename 原子写；文件头注明 SQLite 是唯一事实源。

### 8.3 vault

- SQLite 唯一事实源；每条记忆同步为 `vault/<scope>/memories/<id>.md`，
  frontmatter `id/title/persistence/status/scope/tags/updated`（旧 tier 文件兼容读取）。
- 4 秒轮询，按 `.sync-state.json` 哈希基线判断人工编辑，以人类修订写回 SQLite（保留持久性/状态/衰减）。
- 覆盖前备份到 `vault/.backups/`；`persistence/status/scope/updated` 属引擎字段，手改会被覆盖。
- 删除 md 不会删除库中记忆（会重新导出）。

### 8.4 骨架（briefing）

- 始终注册固定提示：何时先检索、只把 active 当事实、证据不返回给模型、可用 `memory_remember` 主动记下。
- `briefing.enabled`（默认 true）追加骨架：仅 locked 红线 或 `persistence=persistent` 或高置信 active，
  仅 `global`/`defaultScope`，排除敏感域，只含标题 + 正文首句，受 `maxChars(1200)/maxItems(6)` 限制。
- 按会话去重已注入 id；`session/compact` / `session/reset` / `turn/compact` 时清空。

## 9. 体检、面板、配置与验证

### 9.1 记忆体检（`memoryDoctor`）

统计近 5000 条记忆与最近 20000 条事件（7 天窗口）。问题码：`NO_EVIDENCE` / `ORPHAN` /
`CONFLICT` / `LOW_R` / `LOW_R_USED_RECENTLY` / `ZERO_RESULT_SEARCH` / `RECALLED_NEVER_USED` /
`NEGATIVE_FEEDBACK` / `PERSONA_LEAK`（助手人设/自称泄漏，确定性关键词扫描，只报告不删除）。
另含 `byStatus / byKind / bySubject / volume / housekeeping` 与召回指标。

### 9.2 面板与 API

- 网页面板页签：星图、星册、待审、星历、审计、星坊；窄屏 ≤720px 切底部导航。
- 只绑 `127.0.0.1`，无鉴权，依赖本机回环。
- 扁平 JSON：`{ok:true,...}` / `{ok:false,error:{code,message}}`。
- 主要路由：`/api/health`、`/api/status`、`/api/config`、`/api/memories`、`/api/events`、
  `/api/evolution`、`/api/lineage`、`/api/dream`、`/api/scan`、`/api/pick/*`、`/api/import/*`、
  `/api/housekeeping/run`、`/api/doctor`、`/api/vault(+sync)`、`/api/ledgers`、`/api/docs/usage`。
- `/api/docs/usage` 直接读 `docs/USAGE.md`，改文档后指南页即时更新。

### 9.3 配置

- 默认值见 `src/engine/config.js` 的 `DEFAULT_CONFIG`；`<dataDir>/memory-config.json` 覆盖入口配置，
  读取失败备份为 `.broken-<ts>`，写入用 tmp+rename 原子替换。
- `dataDir` 不可热改；其余顶层键可热改。废弃键（含 `capture.tier`、旧 rule 键、旧 writeGate 项）自动剥离。
- `decay`：`staleR(0.5)`、`scanIntervalMinutes(30)`、`useBonusWindowDays(14)`、`useBonusMaxMultiplier(2)`、
  `reviewMode('spaced'|'legacy')`、`minRetention(0.02)`。
- `dream.mergeSimilarity(0.6)`、`briefing`、`capture`、`housekeeping`、`vault`、`pick`、`writeGate.redlineRequiresTrust`。

### 9.4 测试与验证状态

- `node scripts/run-tests.mjs` → **76 项通过、0 失败**（Node 引擎 + 面板 HTTP）。
- `scripts/smoke-service.mjs` → `SMOKE OK`；`scripts/demo.mjs`、`scripts/_sanity.mjs` 可运行。
- 待验证：真实 dsh-go 运行时、手机 WebView、原生面板真机交互。

### 9.5 错误码

`VALIDATION_ERROR / NOT_FOUND / SCOPE_FORBIDDEN / T0_LOCKED / T0_REQUIRES_TRUST /
T0_REQUIRES_APPROVAL / TOMBSTONE_REQUIRES_APPROVAL / TOMBSTONE_HUMAN_ONLY / DREAM_REQUIRES_APPROVAL /
LOCKED / APPROVAL_UNAVAILABLE / APPROVAL_REJECTED / APPROVAL_CANCELLED / INVALID_STATE /
PROPOSAL_NOT_FOUND / PROPOSAL_ALREADY_DECIDED / EVOLUTION_DISABLED / TUNING_REJECTED /
CONFIG_INVALID / DATABASE_UNAVAILABLE / INTERNAL`。

> 注：部分错误码（如 `T0_*`、`PROPOSAL_*`、`DREAM_REQUIRES_APPROVAL`）为历史兼容保留，
> 对应机制已移除，正常路径不会再抛出。审批遵循 fail-closed：审批服务缺失/异常时操作不执行。
