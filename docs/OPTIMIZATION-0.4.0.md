# 星枢 0.4.0 —— 优化方案执行报告

> 依据 `2.md`《星枢插件优化方案》实施：在原有「记忆存储 + 混合检索」之上补齐
> **关系图 / 路由层 / 反思器 / 主动引擎**四层认知能力（WP0–WP5）。
> 所有引擎零第三方依赖、规则驱动、默认可用且可按配置单独关闭，数据仍落在原有 SQLite 库中。

## 1. 工作包落地对照

| 工作包 | 内容 | 落地位置 | 状态 |
|---|---|---|---|
| WP0 数据基座 | `edges` 关系边表（语义边 + 血缘边）、`meta.kind`（goal/rule/experience/template…）、`proactive_items` 队列表、旧库血缘一次性物化为边 | `src/engine/store.js` | ✅ |
| WP1 路由层 | 确定性召回路由：FTS/同义词基础召回 → 规则加权（`router:relevance-boost`）→ 一跳实体扩展（只补不压）→ 合并截断；逐条可解释 `router:{baseScore,score,boost,rule,viaEntity}` 与诊断 trace | `src/engine/router.js`、`service.routerDiag` | ✅ |
| WP2 认知层 | 本地确定性实体/关系抽取（`RELATION_PREDICATES` + 词表 + `meta.relations`）、一跳实体扩展、语义层/血缘层图视图、认知画像聚合 | `src/engine/cognition.js`、`service.cognitionGraph / profile / edges` | ✅ |
| WP3 反思器 | 从弱信号（纠错/负反馈/遗漏）与反馈中确定性聚合出「经验」（step/pitfall/decision）；连续负反馈熔断，需人工 reset；**不自动晋升** | `src/engine/reflector.js`、`service.runReflect / experiences` | ✅ |
| WP4 经验→规则 | 人工把经验晋升为 `kind=rule`（`pause/resume/retire`，权重/关键词/标题可改）；规则回灌：`router:relevance-boost`、`briefing:prefer`（简报打分加成）、`capture:classify-hint`（抽取提示词分类偏好）；源经验撤回会级联暂停规则 | `store.search` 加权、`service.briefing`、`plugin.createCaptureJudge`、`service.promoteExperience / dropExperience / ruleAction` | ✅ |
| WP5 主动引擎 | 目标/触发（time/condition/event/idle）/待办/简报条目；tick 定时（`unref`）+ 会话事件触发 + 执行准入（主动级、静默时段、每日上限、冷却、TTL、熔断）；四通道（session/panel/native/facade）投递；回应闭环（done/acted/accepted/dismissed/useless/snooze）回写反馈 | `src/engine/proactive.js`、`service.proactiveTick / proactiveDeliver / proactiveAnswer / proactiveConfirm / proactiveStatus / sessionDigest` | ✅ |
| 接线 | 插件系统提示注入认知画像 header 与会话主动摘要；真人消息与 turn/end 触发 tick；facade 暴露 `router / cognition / reflect / proactive`；面板与命令入口 | `src/plugin/plugin.js`、`src/plugin/commands.js`、`src/panel/server.js` | ✅ |

## 2. 配置（`src/engine/config.js`，均为可编辑顶层键，默认关闭不受影响）

```yaml
router:     { enabled: true, oneHop: true, diagnostics: false }
cognition:  { enabled: true, relationModel: false, relationSimilarity: 0.6,
              profile: { enabled: true, maxItems: 12, maxChars: 1600, inject: header },
              recomputeOn: [supersede, tombstone, merge, withdraw, negative-feedback], sensitiveIsolation: true }
reflector:  { enabled: true, schedule: { mode: weekly, hour: 23, minute: 30 }, minIndependentEvidence: 2,
              autoPromote: false, ruleWeightBound: [0, 1], fuse: { negativeStreak: 3 },
              ledgers: { pitfalls: true, decisions: true } }
proactive:  { enabled: true, tickMinutes: 5, itemTtlHours: 24, maxPerDay: 6, cooldownHours: 12,
              quietHours: { start: '23:00', end: '07:00' }, defaultMaxInitiative: 4,
              channels: { session: true, panel: true, native: true, facade: true },
              allowlist: [], fuse: { dismissRate: 0.5, minDelivered: 6, errorLimit: 3 }, sessionDigest: true }
```

四引擎各自检查 `enabled`：关闭时 `cognitionGraph/routerDiag/runReflect/proactiveTick` 等降级透传（不写数据、不报错）。

## 3. 新增 / 变更文件

- 新增：`src/engine/router.js`、`src/engine/cognition.js`、`src/engine/reflector.js`、`src/engine/proactive.js`
- 新增测试：`test/engines.test.js`、`test/engines-panel.test.js`
- 修改：`src/engine/store.js`（表、索引、CRUD、迁移）、`src/engine/service.js`（引擎实例、对外方法、briefing 偏好加成）、
  `src/engine/config.js`（默认配置 + 校验）、`src/panel/server.js`（引擎 API）、`src/plugin/commands.js`（`/memory` 子命令）、
  `src/plugin/plugin.js`（提示词注入、tick 接线、facade、分类提示）、`package.json`（0.4.0）、`README.md`
- 未改动：模型工具仍为 6 个；新增能力对模型只读或走人类入口。

## 4. 面板 API（均返回 `{ ok, ... }` 扁平 JSON）

- `GET /api/engines`：引擎版本与开关状态
- `GET /api/router/diag?q=&scope=&limit=`：路由诊断（缺 `q` → 400）
- `GET /api/graph?layer=semantic|provenance&root=&scope=`：图视图
- `GET /api/profile?scope=&rebuild=1`：认知画像（派生、可重建）
- `GET /api/edges`、`POST /api/edges/confirm`、`POST /api/edges/drop`
- `GET /api/experiences`、`POST /api/experiences/promote`、`POST /api/experiences/drop`
- `GET /api/rules`、`POST /api/rules/action`
- `POST /api/reflect/run`
- `GET /api/proactive`、`POST /api/proactive/answer|confirm|pause|resume`

规则/经验的暂停、退休、晋升等变更只接受人类上下文；模型上下文调用抛出权限错误。

## 5. 命令

`/memory graph [root]`、`profile [--rebuild]`、`edges list|confirm|drop`、`reflect [--dry-run]`、
`experience [list|promote|drop]`、`rules [list|pause|resume|retire]`、
`proactive [status|list|pause|resume|confirm|answer]`、`router <查询>`。

## 6. 验证

- `node scripts/run-tests.mjs`：**95 tests / 94 pass / 1 fail**。唯一失败是既有环境相关用例
  `ensureLocalModel reports already-running when endpoint answers`（期望 `already-running`，本机无本地模型脚本返回 `no-script`），
  改动前的基线同样失败（87 tests / 86 pass / 1 fail），与本次改动无关。
- 新增 `test/engines.test.js`：关系图（语义/血缘边）、路由诊断与规则加权、认知图/画像、反思器经验聚合与熔断/晋升/撤回级联、
  主动引擎（触发→准入→投递→回应→暂停/熔断）、以及四引擎关闭时的透传，共 6 组全过。
- 新增 `test/engines-panel.test.js`：起真实本地面板，逐一打全部新端点并校验人类权限边界；`/memory` 引擎子命令 smoke。

## 7. 已知边界 / 后续可做

- 面板前端页面（HTML/JS）尚未为四引擎绘制专属页签或按钮；本次提供的是完整 API、命令与 prompt 回灌，UI 可后续接入。
- 原生 dsh-go 面板徽标与按钮未改动（原生协议能力有限）。
- `facade.proactive.subscribe` 目前是快照式占位订阅（推送 `{type:'snapshot',status}`），未做长连接事件流。
- 反思器 `autoPromote` 恒为 false：经验必须经人工晋升才会成为规则，符合「规则由人确认」的安全边界。
