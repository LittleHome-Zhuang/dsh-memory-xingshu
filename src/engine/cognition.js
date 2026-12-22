/**
 * 认知层（WP2）：实体/关系抽取（本地确定性，relationModel 预留为模型辅助开关）、
 * 一跳实体扩展、关系图谱（语义层/血缘层）与认知画像。
 *
 * 约束：
 * - 不调用模型、不联网；完全由 memory 的文本、标签、meta 推导，可重算、可重建。
 * - 敏感域（health/finance/family/social）不参与画像聚合（sensitiveIsolation），
 *   除非调用方显式 includeSensitive 或域本身是敏感域查询。
 * - 语义边与血缘边分层存储（edges.layer 概念由 predicate 区分），互不覆盖。
 */
import { clamp, iso, parseTime, round, safeJsonParse, sha256, truncate } from './util.js'
import { DOMAINS, memoryDomain, memorySensitivity, memoryVisible } from './domains.js'
import { PROVENANCE_PREDICATES, SEMANTIC_PREDICATES } from './store.js'

export const RELATION_PREDICATES = Object.freeze(['uses', 'works_on', 'part_of', 'prefers', 'related_to', 'alias_of'])
const HUMAN_SOURCES = new Set(['user', 'command', 'human', 'panel', 'user:approved', 'user:dream-accept'])
const EDGE_ZH = { uses: '使用', works_on: '在做', part_of: '属于', prefers: '偏好', related_to: '关联', alias_of: '别名' }

/** 本地实体词表：抓住记忆正文里出现的中英术语/概念；不依赖模型。 */
export const ENTITY_LEXICON = [
  '星枢', '星枢记忆', '记忆', '长期记忆', '认知画像', '画像', '知识图谱', '实体', '关系', '路由', '检索', '召回',
  '反思', '经验', '规则', '主动', '主动服务', '面板', '账本', '词库', '技能', '模型', '提示词', '捕获', '遗忘',
  '衰减', '反馈', '合并', '审计', '同步', '插件', '定时任务', '通道', '隔离', '敏感域', '隐私', '用户', '团队',
  '项目', '目标', '习惯', '偏好', '决策', '踩坑', '教训', '收件箱', '简报', '快照', '回滚', '澄清', '提问',
  'DeepSeek Harness', 'DSH', 'Cordis', 'Node.js', 'Node', 'pnpm', 'TypeScript', 'JavaScript', 'React', 'Vue', 'Vite',
  'SQLite', 'Windows', 'macOS', 'Linux', 'PowerShell', 'Git', 'GitHub', 'Docker', 'Python', 'Rust', 'Go', 'Java',
  'Markdown', 'JSON', 'YAML', 'API', 'MCP', 'HTML', 'CSS', 'Codex', 'Hermes', 'Kimi', 'Grok', 'Claude', 'DeepSeek',
  'Feishu', '飞书', '企业微信', '微信', '钉钉', '腾讯会议', 'Notion', 'Linear', 'Obsidian', 'VS Code', 'Chrome',
]
const ASCII_STOP = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'not', 'but', 'you', 'your', 'have',
  'has', 'had', 'will', 'would', 'can', 'could', 'should', 'into', 'than', 'then', 'them', 'they', 'its', 'our',
  'http', 'https', 'www', 'com', 'org', 'net', 'md', 'js', 'json', 'txt', 'true', 'false', 'null', 'undefined',
  'const', 'let', 'var', 'function', 'return', 'import', 'export', 'default', 'async', 'await', 'new', 'class',
])
const CUE_PATTERNS = [
  { predicate: 'uses', re: /(?:使用|采用|基于|依赖|用到|借助|用的是)\s*([A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9_.+#\-\u4e00-\u9fff]{1,23})/g, confidence: 0.9 },
  { predicate: 'works_on', re: /(?:负责|正在做|在做|开发|维护|推进|重写|重构|优化|实现|改进|研究)\s*([A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9_.+#\-\u4e00-\u9fff]{1,23})/g, confidence: 0.88 },
  { predicate: 'part_of', re: /(?:属于|并入|归档到|集成到|接入|位于|隶属于)\s*([A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9_.+#\-\u4e00-\u9fff]{1,23})/g, confidence: 0.88 },
  { predicate: 'prefers', re: /(?:喜欢|偏好|习惯|倾向于?|爱用|常用|不喜欢|讨厌|反感)\s*([A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9_.+#\-\u4e00-\u9fff]{1,23})/g, confidence: 0.85 },
  { predicate: 'alias_of', re: /(?:别名|又称|也叫|简称|全称|原名|即)\s*(?:是|为|叫)?\s*([A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9_.+#\-\u4e00-\u9fff]{1,23})/g, confidence: 0.9 },
]

export function normalizeEntity(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/^[#@:：\s"'“”‘’]+|[。.,，;；!！?？"'“”‘’]+$/g, '').trim()
}

function cleanTag(tag) {
  const t = String(tag ?? '').trim()
  if (!t) return ''
  for (const prefix of ['域:', '主体:', '记忆类:', '自动记录:', 'domain:', 'subject:']) if (t.startsWith(prefix)) return ''
  return t
}

/** 从一条记忆抽取实体：显式 meta.entities、ASCII 术语、词表术语、标签、项目名。 */
export function extractEntities(memory, meta = memory?.meta ?? {}) {
  const map = new Map()
  const add = (raw, confidence = 0.7, label = '') => {
    const key = normalizeEntity(raw)
    if (!key || key.length < 2) return
    if (Array.from(key).length > 30) return
    const prev = map.get(key)
    if (!prev || confidence > prev.confidence) map.set(key, { key, label: label || String(raw).trim(), confidence })
  }
  for (const item of (Array.isArray(meta.entities) ? meta.entities : [])) {
    if (typeof item === 'string') add(item, 0.95)
    else if (item && typeof item === 'object' && item.name) add(item.name, Number(item.confidence ?? 0.95), String(item.label ?? item.name))
  }
  if (meta.kind === 'project' && memory?.title) add(memory.title, 0.9)
  const text = `${memory?.title ?? ''}\n${memory?.content ?? ''}`
  for (const tag of (Array.isArray(memory?.tags) ? memory.tags : [])) { const t = cleanTag(tag); if (t) add(t, 0.65) }
  for (const term of ENTITY_LEXICON) {
    const re = /^[A-Za-z]/.test(term) ? new RegExp(`(^|[^A-Za-z0-9_])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_]|$)`, 'i') : null
    if (re ? re.test(text) : text.toLowerCase().includes(term.toLowerCase())) add(term, 0.8)
  }
  for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9_+#-]{2,23}/g)) {
    const tok = m[0]
    const low = tok.toLowerCase()
    if (ASCII_STOP.has(low)) continue
    if (/^\d+$/.test(low)) continue
    if (/(?:id|key|token|secret|password)$/i.test(low)) continue
    add(tok, 0.72)
  }
  return [...map.values()]
}

function findEntityForKey(entities, candidate) {
  const c = normalizeEntity(candidate)
  if (!c) return null
  let best = null
  for (const e of entities) {
    if (e.key === c) return e
    if (c.includes(e.key) || e.key.includes(c)) {
      if (!best || e.key.length > best.key.length) best = e
    }
  }
  return best
}

/** 确定性关系抽取：显式 meta.relations + meta.aliases + 文本线索。返回 [{predicate, entity, confidence, status?}] */
export function extractRelations(memory, meta = memory?.meta ?? {}, entities = extractEntities(memory, meta)) {
  const out = new Map()
  const put = (predicate, entity, confidence, explicit = false) => {
    const key = normalizeEntity(entity)
    if (!key || !RELATION_PREDICATES.includes(predicate)) return
    const id = `${predicate}\u0000${key}`
    const prev = out.get(id)
    if (!prev || confidence > prev.confidence) out.set(id, { predicate, entity: key, label: String(entity).trim(), confidence: clamp(confidence, 0, 1), explicit })
  }
  for (const r of (Array.isArray(meta.relations) ? meta.relations : [])) {
    if (!r || typeof r !== 'object') continue
    const predicate = String(r.predicate ?? r.type ?? '').trim()
    const entity = String(r.entity ?? r.to ?? r.name ?? r.value ?? '').trim()
    if (predicate && entity) put(predicate, entity, Number(r.confidence ?? 0.95), true)
  }
  if (meta.aliases && typeof meta.aliases === 'object' && !Array.isArray(meta.aliases)) {
    for (const [alias, canonical] of Object.entries(meta.aliases)) if (alias && canonical) put('alias_of', `${normalizeEntity(alias)}->${normalizeEntity(canonical)}`, 0.95, true)
  }
  // 显式 entities 作为 related_to（weak link），供实体共现扩展
  for (const e of entities) if (Array.isArray(meta.entities) && (meta.entities.includes(e.label) || meta.entities.some((x) => x && typeof x === 'object' && x.name === e.label))) put('related_to', e.key, 0.9, true)

  const text = `${memory?.title ?? ''}\n${memory?.content ?? ''}`
  const byKey = new Map(entities.map((e) => [e.key, e]))
  for (const { predicate, re, confidence } of CUE_PATTERNS) {
    re.lastIndex = 0
    let match
    while ((match = re.exec(text)) !== null) {
      const hit = byKey.get(normalizeEntity(match[1])) || findEntityForKey(entities, match[1])
      if (!hit) continue
      if (predicate === 'alias_of') {
        // 别名：标题/别名 → 实体；关系存为实体级别，由 indexMemory 处理
        const titleEnt = findEntityForKey(entities, String(memory?.title ?? ''))
        if (titleEnt && titleEnt.key !== hit.key) put('alias_of', `${titleEnt.key}->${hit.key}`, confidence, false)
        continue
      }
      if (predicate === 'prefers') {
        const neg = /(?:不喜欢|讨厌|反感)\s*$/.test(match[0])
        put(predicate, hit.key, neg ? confidence - 0.1 : confidence, false)
        continue
      }
      put(predicate, hit.key, confidence, false)
    }
  }
  return [...out.values()]
}

export function edgeStatusFor(memory, relation, { relationSimilarity = 0.6 } = {}) {
  if (memory?.status !== 'active') return 'candidate'
  const conf = Number(relation.confidence ?? 0.7)
  if (relation.explicit) return conf >= 0.5 ? 'active' : 'candidate'
  const human = HUMAN_SOURCES.has(memory.source)
  if (human) return conf >= 0.7 ? 'active' : 'candidate'
  if (conf >= 0.88 && ['uses', 'works_on', 'part_of'].includes(relation.predicate)) return 'active'
  return conf >= relationSimilarity ? 'candidate' : 'candidate'
}

/**
 * 认知引擎。构造参数：{ store, getConfig, now }。可选 llmJudge 明确禁用（relationModel 仅预留）。
 */
export class Cognition {
  constructor({ store, getConfig, now } = {}) {
    this.store = store
    this.getConfig = typeof getConfig === 'function' ? getConfig : () => ({})
    this.now = typeof now === 'function' ? now : () => Date.now()
    this.events = []
    this.recomputeCount = 0
  }

  get cfg() {
    const c = this.getConfig() || {}
    const d = c.cognition || {}
    return {
      enabled: d.enabled !== false,
      relationModel: d.relationModel === true,
      relationSimilarity: Number(d.relationSimilarity ?? 0.6),
      profile: { enabled: true, maxItems: 12, maxChars: 1600, inject: 'header', ...(d.profile || {}) },
      recomputeOn: Array.isArray(d.recomputeOn) ? d.recomputeOn : ['supersede', 'tombstone', 'merge', 'withdraw', 'negative-feedback'],
      sensitiveIsolation: d.sensitiveIsolation !== false,
    }
  }

  _log(entry) {
    this.events.push({ ...entry, time: iso(this.now()) })
    if (this.events.length > 500) this.events.splice(0, this.events.length - 500)
  }

  /** 建立/刷新单条记忆的语义边（幂等）。返回创建的边视图数组。 */
  indexMemory(memoryId, { now } = {}) {
    const cfg = this.cfg
    if (!cfg.enabled) return []
    const memory = this.store.getMemory(memoryId, { now })
    if (!memory) return []
    const ts = now ?? this.now()
    const meta = memory.meta || {}
    // 先移除该记忆声明的语义边（可重算），血缘边不动
    for (const e of this.store.listEdges({ scope: memory.scope, fromKind: 'memory', fromId: memory.id, layer: 'semantic', limit: 500 })) this.store.deleteEdge(e.id, { now: ts })
    if (memory.status !== 'active' && memory.status !== 'candidate') return []
    if (cfg.sensitiveIsolation && memorySensitivity(memory) !== 'normal' && !meta.allowSensitiveEdges) return []
    const entities = extractEntities(memory, meta)
    const relations = extractRelations(memory, meta, entities)
    const edges = []
    // 实体别名（meta.aliases）
    if (meta.aliases && typeof meta.aliases === 'object' && !Array.isArray(meta.aliases)) {
      for (const [alias, canonical] of Object.entries(meta.aliases)) {
        if (!alias || !canonical) continue
        const a = normalizeEntity(alias)
        const c = normalizeEntity(canonical)
        if (!a || !c || a === c) continue
        edges.push(this.store.upsertEdge({
          scope: memory.scope, fromKind: 'entity', fromId: a, predicate: 'alias_of', toKind: 'entity', toId: c, toValue: c,
          confidence: 0.95, status: memory.status === 'active' ? 'active' : 'candidate', sourceRefs: [memory.id],
        }, { now: ts, silent: true }))
      }
    }
    for (const relation of relations) {
      if (relation.predicate === 'alias_of' && relation.entity.includes('->')) {
        const [alias, canonical] = relation.entity.split('->')
        if (alias && canonical && alias !== canonical) {
          edges.push(this.store.upsertEdge({
            scope: memory.scope, fromKind: 'entity', fromId: alias, predicate: 'alias_of', toKind: 'entity', toId: canonical, toValue: canonical,
            confidence: relation.confidence, status: edgeStatusFor(memory, relation, cfg), sourceRefs: [memory.id],
          }, { now: ts, silent: true }))
        }
        continue
      }
      edges.push(this.store.upsertEdge({
        scope: memory.scope, fromKind: 'memory', fromId: memory.id, predicate: relation.predicate, toKind: 'entity', toId: '', toValue: relation.entity,
        confidence: relation.confidence, status: edgeStatusFor(memory, relation, cfg), sourceRefs: [memory.id],
      }, { now: ts, silent: true }))
    }
    // 共现实体弱关联：记忆提到多个实体时，任意两个实体间建立 related_to 候选边（供一跳扩展发现）
    const entityOnly = entities.map((e) => e.key)
    if (entityOnly.length >= 2) {
      const pairs = []
      for (let i = 0; i < entityOnly.length && pairs.length < 60; i += 1) {
        for (let j = i + 1; j < entityOnly.length && pairs.length < 60; j += 1) pairs.push([entityOnly[i], entityOnly[j]])
      }
      for (const [a, b] of pairs) {
        if (a === b) continue
        edges.push(this.store.upsertEdge({
          scope: memory.scope, fromKind: 'entity', fromId: a, predicate: 'related_to', toKind: 'entity', toId: b, toValue: b,
          confidence: 0.55, status: memory.status === 'active' ? 'candidate' : 'candidate', sourceRefs: [memory.id],
        }, { now: ts, silent: true }))
      }
    }
    this._log({ action: 'index', memoryId: memory.id, entities: entityOnly.length, relations: relations.length, edges: edges.length })
    return edges
  }

  /** 记忆变更后的统一入口：重建语义边；命中 recomputeOn 时刷新画像。 */
  onMemoryChanged(memoryId, { reason = 'update', now } = {}) {
    const cfg = this.cfg
    if (!cfg.enabled) return { indexed: false, profile: false }
    const memory = this.store.getMemory(memoryId, { now })
    let edges = []
    if (memory && (memory.status === 'tombstoned' || memory.status === 'archived')) {
      for (const e of this.store.listEdges({ scope: memory.scope, fromKind: 'memory', fromId: memory.id, layer: 'semantic', limit: 500 })) this.store.deleteEdge(e.id, { now: now ?? this.now() })
    } else if (memory) {
      edges = this.indexMemory(memoryId, { now })
    }
    let profile = null
    if (memory && cfg.recomputeOn.includes(reason)) profile = this.recomputeProfile(memory.scope, { reason, now })
    return { indexed: true, edges: edges.length, profile: Boolean(profile) }
  }

  /** 全量重建所有可见记忆的语义边（真源是 memories，edges 可全量重算）。 */
  rebuild({ now } = {}) {
    const ts = now ?? this.now()
    const scopes = this.store.listScopes()
    let edges = 0
    for (const scope of scopes) {
      const rules = this.store.listEdges({ scope, layer: 'semantic', limit: 5000 })
      for (const e of rules) this.store.deleteEdge(e.id, { now: ts })
      const rows = this.store.listMemories({ scope, limit: 5000, includeArchived: false, includeTombstoned: false, now: ts })
      for (const m of rows) if (m.status === 'active' || m.status === 'candidate') edges += this.indexMemory(m.id, { now: ts }).length
      this.recomputeProfile(scope, { reason: 'rebuild', now: ts })
    }
    this._log({ action: 'rebuild', scopes: scopes.length, edges })
    return { scopes: scopes.length, edges }
  }

  /** 一跳扩展：基于 active 语义边，返回候选记忆 id 列表与经由实体（供 Router 重排/补充）。 */
  oneHop(query, { scopes = [], baseIds = [], now } = {}) {
    const cfg = this.cfg
    if (!cfg.enabled) return { entities: [], via: [], candidates: [], hits: [] }
    const res = this.store.oneHopExpand({ query, scopes, baseIds })
    const visible = []
    const ts = now ?? this.now()
    const baseSet = new Set(baseIds.map(String))
    for (const c of res.candidates) {
      if (baseSet.has(c.memoryId)) continue
      const m = this.store.getMemory(c.memoryId, { now: ts })
      if (!m) continue
      if (m.status !== 'active') continue
      if (!scopes.includes(m.scope)) continue
      if (cfg.sensitiveIsolation && memorySensitivity(m) !== 'normal') continue
      visible.push({ memoryId: m.id, entity: c.entity, predicate: c.predicate, edgeId: c.edgeId, scope: m.scope })
    }
    const max = 8
    return { entities: res.entities, via: res.via, candidates: visible.slice(0, max), hits: visible.slice(0, max).map((c) => c.memoryId) }
  }

  /** 语义/血缘图谱。root 缺省时返回可见域内全部记忆节点与边。 */
  graph({ root = '', layer = 'semantic', scopes = null, now } = {}) {
    const ts = now ?? this.now()
    const lay = layer === 'provenance' ? 'provenance' : 'semantic'
    const allEdges = this.store.listEdges({ layer: lay, scopes: scopes || undefined, limit: 5000 })
    const edgeIds = new Set()
    const memNodes = new Map()
    const entNodes = new Map()
    const addMemory = (m) => {
      if (!m) return
      if (!memNodes.has(m.id)) memNodes.set(m.id, {
        id: m.id, kind: 'memory', label: truncate(m.title, 60), summary: truncate(m.content, 120),
        status: m.status, scope: m.scope, memoryKind: m.meta?.kind || 'user', confidence: m.confidence,
      })
    }
    if (root) {
      const rootMem = this.store.getMemory(root, { now: ts })
      if (rootMem) addMemory(rootMem)
      else {
        // root 也可以是实体
        const rk = normalizeEntity(root)
        for (const e of allEdges) if ((e.fromKind === 'entity' && e.fromId === rk) || (e.toKind === 'entity' && (e.toId === rk || e.toValue === rk))) { edgeIds.add(e.id) }
      }
      // BFS 收集与 root 相连的边（无向）
      const frontier = new Set([root])
      for (let depth = 0; depth < 3; depth += 1) {
        let grew = false
        for (const e of allEdges) {
          if (edgeIds.has(e.id)) continue
          const fromKey = `${e.fromKind}:${e.fromId && memNodes.has(e.fromId) || e.fromKind === 'entity' ? (e.fromKind === 'memory' ? e.fromId : e.fromId) : e.fromId}`
          const toKey = `${e.toKind}:${e.toKind === 'memory' ? e.toId : (e.toId || e.toValue)}`
          const touch = frontier.has(e.fromId) || frontier.has(e.toId) || frontier.has(e.toValue) || frontier.has(`${e.fromKind}:${e.fromId}`) || frontier.has(`${e.toKind}:${e.toId}`)
          if (!touch) continue
          edgeIds.add(e.id); grew = true
          if (e.fromKind === 'memory' && e.fromId) frontier.add(e.fromId)
          if (e.toKind === 'memory' && e.toId) frontier.add(e.toId)
          if (e.toKind === 'entity') frontier.add(e.toValue || e.toId)
          if (e.fromKind === 'entity') frontier.add(e.fromId)
          void fromKey; void toKey
        }
        if (!grew) break
      }
    } else if (lay === 'semantic') {
      // 无 root：返回全部 active 记忆及其边，实体节点只保留有边者
      for (const scope of (scopes || this.store.listScopes())) {
        for (const m of this.store.listMemories({ scope, limit: 2000, includeArchived: false, includeTombstoned: false, now: ts })) addMemory(m)
      }
      for (const e of allEdges) if (memNodes.has(e.fromId) || e.fromKind === 'entity') edgeIds.add(e.id)
    } else {
      for (const scope of (scopes || this.store.listScopes())) {
        for (const m of this.store.listMemories({ scope, limit: 2000, includeArchived: false, includeTombstoned: false, now: ts })) addMemory(m)
      }
      for (const e of allEdges) edgeIds.add(e.id)
    }
    const chosen = allEdges.filter((e) => edgeIds.has(e.id))
    for (const e of chosen) {
      if (e.fromKind === 'memory' && e.fromId) addMemory(this.store.getMemory(e.fromId, { now: ts }))
      if (e.toKind === 'memory' && e.toId) addMemory(this.store.getMemory(e.toId, { now: ts }))
      if (e.fromKind === 'entity' && e.fromId) {
        const k = e.fromId
        if (!entNodes.has(k)) entNodes.set(k, { id: `entity:${k}`, kind: 'entity', label: k, summary: '', status: 'active', scope: e.scope })
      }
      if (e.toKind === 'entity' && (e.toValue || e.toId)) {
        const k = e.toValue || e.toId
        if (!entNodes.has(k)) entNodes.set(k, { id: `entity:${k}`, kind: 'entity', label: k, summary: '', status: 'active', scope: e.scope })
      }
    }
    const nodes = [...memNodes.values(), ...entNodes.values()]
    const edges = chosen.map((e) => ({
      id: e.id, predicate: e.predicate, status: e.status, confidence: e.confidence, layer: PROVENANCE_PREDICATES.includes(e.predicate) ? 'provenance' : 'semantic',
      from: e.fromKind === 'memory' ? e.fromId : `entity:${e.fromId}`, to: e.toKind === 'memory' ? e.toId : `entity:${e.toValue || e.toId}`,
      fromKind: e.fromKind, fromId: e.fromId, toKind: e.toKind, toId: e.toId, toValue: e.toValue,
    }))
    return {
      layer: lay, root: root || null,
      nodes, edges,
      stats: {
        memoryNodes: memNodes.size, entityNodes: entNodes.size, edges: edges.length,
        active: edges.filter((e) => e.status === 'active').length, candidates: edges.filter((e) => e.status === 'candidate').length,
        predicates: edges.reduce((acc, e) => { acc[e.predicate] = (acc[e.predicate] || 0) + 1; return acc }, {}),
      },
    }
  }

  /* ------------------------------------------------------------------ profile */

  profileKey(scope) { return `profile:${scope}` }

  getProfile(scope, { now } = {}) {
    const raw = this.store.getSetting(this.profileKey(scope))
    if (!raw) return null
    const p = typeof raw === 'string' ? safeJsonParse(raw, null) : raw
    return p && typeof p === 'object' ? p : null
  }

  /** 重算并持久化某 scope 的认知画像（确定性聚合：目标/偏好/避免/决策/规则/偏好节奏）。 */
  recomputeProfile(scope, { reason = 'manual', now, includeSensitive = false } = {}) {
    const cfg = this.cfg
    if (!cfg.enabled || !cfg.profile.enabled) return null
    const ts = now ?? this.now()
    const time = iso(ts)
    const sens = awaitFreeSensitivity(cfg.sensitiveIsolation, includeSensitive, scope)
    const memories = this.store.listMemories({ scope, limit: 5000, includeArchived: false, includeTombstoned: false, now: ts })
      .filter((m) => memVisibleForProfile(m, cfg, includeSensitive))
    const active = memories.filter((m) => m.status === 'active')
    const goals = []
    const experiences = []
    const prefs = []
    const rules = []
    const hot = []
    const kindOf = (m) => m.meta?.kind || (m.tags || []).map((t) => t.startsWith('记忆类:') ? t.slice(4) : '').find(Boolean) || ''
    for (const m of active) {
      const k = kindOf(m)
      const meta = m.meta || {}
      if (k === 'rule' && meta.kind === 'rule' && meta.ruleStatus !== 'paused' && meta.ruleStatus !== 'retired') {
        rules.push({ id: m.id, text: truncate(m.content, 120), title: truncate(m.title, 40), effect: meta.effect || '', weight: clamp(Number(meta.weight ?? 0.5), 0, 1), ruleStatus: meta.ruleStatus || 'active' })
        continue
      }
      if (k === 'goal' || meta.goalId) {
        goals.push({
          id: m.id, memoryId: m.id, title: truncate(m.title, 60), content: truncate(m.content, 160),
          progress: truncate(String(meta.progress ?? ''), 80), nextStep: truncate(String(meta.nextStep ?? ''), 80),
          deadline: meta.deadline || null, lastReportedAt: meta.lastReportedAt || null, note: truncate(String(meta.note ?? ''), 80),
          updatedAt: m.updatedAt, status: m.status,
        })
        continue
      }
      if (k === 'experience' || meta.experienceType) {
        experiences.push({
          id: m.id, memoryId: m.id, type: meta.experienceType || 'step', title: truncate(m.title, 80), content: truncate(m.content, 200),
          scope: m.scope, weight: Number(meta.weight ?? 0.5), evidenceCount: Array.isArray(meta.evidence) ? meta.evidence.length : 0,
          evidence: Array.isArray(meta.evidence) ? meta.evidence.slice(0, 6) : [], updatedAt: m.updatedAt,
        })
        continue
      }
      if (k === 'user' || k === 'reference' || k === 'feedback') {
        const text = `${m.title} ${m.content}`
        const cue = /(喜欢|偏好|习惯|倾向|爱用|常用|不喜欢|讨厌|反感|总是|通常|一般|规矩|要求|约定|口径|规则|必须|不要|禁止)/.test(text)
        if (cue && !(m.meta?.kind === 'rule')) prefs.push({ id: m.id, memoryId: m.id, text: truncate(text, 140), kind: k, updatedAt: m.updatedAt })
      }
    }
    const recentCut = ts - 14 * 86400000
    for (const m of active) {
      if ((m.meta?.kind || '') === 'rule' || (m.meta?.kind || '') === 'goal') continue
      if (parseTime(m.updatedAt) >= recentCut && (Number(m.hits) > 0 || parseTime(m.lastAccessAt) >= recentCut || parseTime(m.updatedAt) >= ts - 3 * 86400000)) {
        hot.push({ id: m.id, title: truncate(m.title, 60), hits: Number(m.hits || 0) })
      }
    }
    hot.sort((a, b) => b.hits - a.hits)
    const pitfalls = experiences.filter((e) => e.type === 'pitfall')
    const decisions = experiences.filter((e) => e.type === 'decision')
    const items = {
      goals: goals.slice(0, 6),
      preferences: prefs.slice(0, 8),
      avoid: pitfalls.slice(0, 6),
      decisions: decisions.slice(0, 6),
      rules: rules.slice(0, 10),
      hot: hot.slice(0, 6),
      experiences: experiences.slice(0, 12),
    }
    const lines = []
    const push = (label, text) => { if (text) lines.push(`${label}：${truncate(String(text).replace(/\s+/g, ' ').trim(), 160)}`) }
    for (const g of items.goals.slice(0, 4)) push('目标', `${g.title}${g.progress ? `（进度：${g.progress}）` : ''}${g.nextStep ? ` 下一步：${g.nextStep}` : ''}`)
    for (const p of items.preferences.slice(0, 5)) push('偏好', p.text)
    for (const a of items.avoid.slice(0, 4)) push('避免', `${a.title}：${a.content}`)
    for (const d of items.decisions.slice(0, 4)) push('决策', `${d.title}：${d.content}`)
    for (const r of items.rules.slice(0, 6)) push('规则', r.title || r.text)
    for (const h of items.hot.slice(0, 4)) push('近期关注', h.title)
    const maxItems = Math.max(1, Number(cfg.profile.maxItems) || 12)
    const maxChars = Math.max(120, Number(cfg.profile.maxChars) || 1600)
    let body = lines.slice(0, maxItems).join('\n')
    let truncated = lines.length > maxItems
    if (Array.from(body).length > maxChars) { body = Array.from(body).slice(0, maxChars - 1).join('') + '…'; truncated = true }
    const profile = {
      scope, generatedAt: time, updatedAt: time, source: 'local', reason,
      domainsSensitiveExcluded: cfg.sensitiveIsolation && !includeSensitive,
      items, text: body, truncated, counts: { goals: goals.length, preferences: prefs.length, rules: rules.length, experiences: experiences.length, pitfalls: pitfalls.length, decisions: decisions.length },
    }
    const prevRaw = this.store.getSetting(this.profileKey(scope))
    const prev = prevRaw ? (typeof prevRaw === 'string' ? safeJsonParse(prevRaw, null) : prevRaw) : null
    const changed = !prev || prev.text !== profile.text || JSON.stringify(prev.counts) !== JSON.stringify(profile.counts)
    if (changed) {
      this.store.setSetting(this.profileKey(scope), profile)
      this.store.recordEvent('cognition', { action: 'profile-recompute', scope, reason, counts: profile.counts, items: body ? lines.slice(0, maxItems).length : 0 }, { scope, time: ts })
    }
    this.recomputeCount += 1
    this._log({ action: 'profile', scope, reason, changed })
    return profile
  }

  /** 把画像压缩成可注入系统提示的 header 文本。 */
  renderProfile({ scope, maxChars, now } = {}) {
    const cfg = this.cfg
    if (!cfg.enabled || !cfg.profile.enabled) return ''
    if (!scope) return ''
    let profile = this.getProfile(scope)
    if (!profile) profile = this.recomputeProfile(scope, { reason: 'render', now })
    if (!profile || !profile.text) return ''
    const limit = Math.max(80, Math.min(Number(maxChars) || cfg.profile.maxChars, cfg.profile.maxChars))
    const head = `【认知画像 · ${scope}】以下为本地自动整理，可能过时；与当前对话或用户明确要求冲突时以当前为准。\n`
    const body = Array.from(profile.text).length > limit ? Array.from(profile.text).slice(0, Math.max(0, limit - 1)).join('') + '…' : profile.text
    return head + body
  }

  stats() {
    const cfg = this.cfg
    const edges = this.store.listEdges({ layer: 'semantic', limit: 5000 })
    const byStatus = edges.reduce((acc, e) => { acc[e.status] = (acc[e.status] || 0) + 1; return acc }, {})
    const scopes = this.store.listScopes()
    return {
      enabled: cfg.enabled, relationModel: cfg.relationModel, relationSimilarity: cfg.relationSimilarity,
      profile: { ...cfg.profile },
      edges: { total: edges.length, ...byStatus, byPredicate: edges.reduce((acc, e) => { acc[e.predicate] = (acc[e.predicate] || 0) + 1; return acc }, {}) },
      profiles: scopes.map((s) => { const p = this.getProfile(s); return p ? { scope: s, generatedAt: p.generatedAt, counts: p.counts, chars: Array.from(p.text || '').length } : { scope: s, generatedAt: null } }),
      recomputeCount: this.recomputeCount,
    }
  }
}

function memVisibleForProfile(memory, cfg, includeSensitive) {
  if (!cfg.sensitiveIsolation || includeSensitive) return true
  return memorySensitivity(memory) === 'normal'
}

// 敏感域 scope 的画像需要在该域内聚合；显式排除敏感域的作用域判断留给调用方
function awaitFreeSensitivity(sensitiveIsolation, includeSensitive, scope) {
  if (!sensitiveIsolation || includeSensitive) return true
  const dom = String(scope || '').split(':')[0]
  return !dom || !['health', 'finance', 'family', 'social'].includes(dom)
}

export function profileHash(profile) {
  return sha256(JSON.stringify(profile?.items ?? {})).slice(0, 16)
}
