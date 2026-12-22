import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MemoryError, ERROR_CODES } from './errors.js'
import {
  iso, parseTime, normalizeText, normalizeForHash, sha256, newId, safeJsonParse, truncate,
  textSimilarity, round, daysBetween, clamp,
} from './util.js'
import { domainVisible, memoryVisible } from './domains.js'
import { applyValidity } from './validity.js'

// 轻量中文同义词/近义扩展：不依赖模型或网络，只覆盖常见记忆查询词。
const SYNONYM_GROUPS = [
  ['偏好', '喜欢', '习惯', '倾向'],
  ['名字', '姓名', '叫什么', '称呼'],
  ['生日', '出生', '诞辰'],
  ['住址', '住处', '住在', '居住', '地址'],
  ['工作', '职业', '上班'],
  ['项目', '工程', '任务'],
  ['规矩', '规则', '约定', '要求', '口径'],
  ['修复', '解决', '处理'],
  ['错误', '问题', '故障', '报错'],
  ['部署', '上线', '发布'],
  ['测试', '验证', '检查'],
  ['删除', '清理', '移除'],
  ['记得', '记住', '记录'],
  ['之前', '以前', '过去', '上次'],
  ['简单', '简洁', '简短', '短'],
  ['家庭', '家人', '家里'],
  ['健康', '身体', '生病'],
  ['账单', '费用', '开销'],
]
function lexicalScore(memory, query, tokens) {
  const title = String(memory.title || '').toLowerCase()
  const content = String(memory.content || '').toLowerCase()
  const tags = (memory.tags || []).join(' ').toLowerCase()
  const q = String(query || '').toLowerCase()
  let score = 0
  if (title.includes(q)) score += 1.0
  else if (tokens.some((t) => title.includes(t))) score += 0.6
  if (content.includes(q)) score += 0.5
  else if (tokens.some((t) => content.includes(t))) score += 0.25
  if (tags.includes(q)) score += 0.4
  return score
}

function queryTerms(query) {
  const q = String(query ?? '').trim()
  const terms = [q]
  const lower = q.toLowerCase()
  for (const group of SYNONYM_GROUPS) {
    if (group.some((w) => lower.includes(w))) for (const w of group) if (!terms.includes(w)) terms.push(w)
  }
  return terms.slice(0, 12)
}
import { memorySubject } from './attribution.js'

// 记忆不再有 tier 分层。红线语义由 locked + meta.redline 承担；
// 稳定期由 stability_days 字段自身表达；历史 tier 值保留在 meta.tier 仅供追溯。
export const DEFAULT_STABILITY_DAYS = 120
export const REDLINE_STABILITY_DAYS = 365000
const STATUSES = ['candidate', 'active', 'stale', 'archived', 'tombstoned']
const HUMAN_SOURCES = new Set(['user', 'command', 'human', 'panel', 'user:approved', 'user:dream-accept'])
export const PROVENANCE_PREDICATES = Object.freeze(['derived', 'merged', 'supersedes'])
export const SEMANTIC_PREDICATES = Object.freeze(['uses', 'works_on', 'alias_of', 'part_of', 'prefers', 'related_to'])
export const EDGE_PREDICATES = Object.freeze([...PROVENANCE_PREDICATES, ...SEMANTIC_PREDICATES])
export const EDGE_STATUSES = Object.freeze(['active', 'candidate', 'stale', 'archived'])
export const MEMORY_KINDS = Object.freeze(['user', 'feedback', 'project', 'reference', 'goal', 'experience', 'rule'])
export const RULE_EFFECTS = Object.freeze(['router:relevance-boost', 'briefing:prefer', 'capture:classify-hint', 'proactive:initiative-cap'])
const PROVENANCE_SQL = PROVENANCE_PREDICATES.map((p) => `'${p}'`).join(',')
const SEMANTIC_SQL = SEMANTIC_PREDICATES.map((p) => `'${p}'`).join(',')

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  scope TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  confidence REAL NOT NULL DEFAULT 0.5,
  strength REAL NOT NULL DEFAULT 1,
  stability_days REAL NOT NULL,
  base_stability_days REAL NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  verified_count INTEGER NOT NULL DEFAULT 0,
  locked INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'user',
  meta TEXT NOT NULL DEFAULT '{}',
  content_hash TEXT NOT NULL,
  title_norm TEXT NOT NULL DEFAULT '',
  content_norm TEXT NOT NULL DEFAULT '',
  feedback_stats TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_verified_at TEXT NOT NULL,
  last_access_at TEXT,
  archived_at TEXT,
  tombstoned_at TEXT,
  recall_count INTEGER NOT NULL DEFAULT 0,
  last_recalled_at TEXT,
  use_count INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT,
  usage_bonus_days REAL NOT NULL DEFAULT 0,
  persistence TEXT NOT NULL DEFAULT 'temporal'
);
CREATE INDEX IF NOT EXISTS idx_memories_scope_status ON memories(scope, status);
CREATE INDEX IF NOT EXISTS idx_memories_hash ON memories(content_hash);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  time TEXT NOT NULL,
  type TEXT NOT NULL,
  memory_id TEXT,
  scope TEXT,
  data TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_events_type_time ON events(type, time);
CREATE INDEX IF NOT EXISTS idx_events_memory ON events(memory_id, seq);
CREATE TABLE IF NOT EXISTS evolution_changes (
  id TEXT PRIMARY KEY,
  time TEXT NOT NULL,
  type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'applied',
  scope TEXT,
  rule TEXT,
  trigger TEXT,
  memory_ids TEXT NOT NULL DEFAULT '[]',
  before_state TEXT NOT NULL DEFAULT '{}',
  after_state TEXT NOT NULL DEFAULT '{}',
  description TEXT NOT NULL DEFAULT '',
  rolled_back_at TEXT,
  rolled_back_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_evolution_time ON evolution_changes(time);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS edges (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  from_kind TEXT NOT NULL,
  from_id TEXT NOT NULL DEFAULT '',
  predicate TEXT NOT NULL,
  to_kind TEXT NOT NULL,
  to_id TEXT NOT NULL DEFAULT '',
  to_value TEXT NOT NULL DEFAULT '',
  confidence REAL NOT NULL DEFAULT 0.5,
  status TEXT NOT NULL DEFAULT 'candidate',
  source_refs TEXT NOT NULL DEFAULT '[]',
  valid_from TEXT,
  valid_until TEXT,
  exception_of TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_edges_from ON edges(scope, from_id, predicate, status);
CREATE INDEX IF NOT EXISTS idx_edges_to ON edges(scope, to_id, status);
CREATE INDEX IF NOT EXISTS idx_edges_pred ON edges(scope, predicate, status);
CREATE TABLE IF NOT EXISTS proactive_items (
  id TEXT PRIMARY KEY,
  goalId TEXT NOT NULL,
  triggerKey TEXT NOT NULL,
  level INTEGER NOT NULL DEFAULT 3,
  channels TEXT NOT NULL DEFAULT '[]',
  payload TEXT NOT NULL DEFAULT '{}',
  scope TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  createdAt TEXT NOT NULL,
  deliverAt TEXT,
  deliveredAt TEXT,
  deliveredChannel TEXT,
  answeredAt TEXT,
  response TEXT,
  note TEXT NOT NULL DEFAULT '',
  evidenceRefs TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_proactive_status ON proactive_items(status);
CREATE INDEX IF NOT EXISTS idx_proactive_goal_key ON proactive_items(goalId, triggerKey);
`

const COLUMN_MAP = {
  title: 'title', content: 'content', status: 'status', scope: 'scope',
  tags: 'tags', confidence: 'confidence', strength: 'strength', stabilityDays: 'stability_days',
  baseStabilityDays: 'base_stability_days', hits: 'hits', verifiedCount: 'verified_count',
  locked: 'locked', source: 'source', meta: 'meta', contentHash: 'content_hash',
  titleNorm: 'title_norm', contentNorm: 'content_norm', feedbackStats: 'feedback_stats',
  createdAt: 'created_at', updatedAt: 'updated_at', lastVerifiedAt: 'last_verified_at',
  lastAccessAt: 'last_access_at', archivedAt: 'archived_at', tombstonedAt: 'tombstoned_at',
  recallCount: 'recall_count', lastRecalledAt: 'last_recalled_at',
  useCount: 'use_count', lastUsedAt: 'last_used_at', usageBonusDays: 'usage_bonus_days',
  persistence: 'persistence',
}

// 老库补列：SCHEMA 用 CREATE TABLE IF NOT EXISTS，已存在的表不会长出新列。
const COLUMN_MIGRATIONS = [
  ['recall_count', 'ALTER TABLE memories ADD COLUMN recall_count INTEGER NOT NULL DEFAULT 0'],
  ['last_recalled_at', 'ALTER TABLE memories ADD COLUMN last_recalled_at TEXT'],
  ['use_count', 'ALTER TABLE memories ADD COLUMN use_count INTEGER NOT NULL DEFAULT 0'],
  ['last_used_at', 'ALTER TABLE memories ADD COLUMN last_used_at TEXT'],
  ['usage_bonus_days', 'ALTER TABLE memories ADD COLUMN usage_bonus_days REAL NOT NULL DEFAULT 0'],
  ['persistence', "ALTER TABLE memories ADD COLUMN persistence TEXT NOT NULL DEFAULT 'temporal'"],
]

function packField(key, value) {
  if (key === 'tags' || key === 'meta' || key === 'feedbackStats') return JSON.stringify(value ?? (key === 'tags' ? [] : {}))
  if (key === 'locked') return value ? 1 : 0
  return value ?? null
}

function isHumanSource(source) {
  return HUMAN_SOURCES.has(source)
}

function sanitizeTags(tags) {
  if (tags === undefined || tags === null) return []
  const list = Array.isArray(tags) ? tags : String(tags).split(/[,，]/)
  const out = []
  const seen = new Set()
  for (const raw of list) {
    const tag = String(raw ?? '').trim()
    if (!tag) continue
    if (seen.has(tag)) continue
    seen.add(tag)
    out.push(tag.length > 60 ? tag.slice(0, 60) : tag)
    if (out.length >= 12) break
  }
  return out
}

function validateTitleContent(title, content) {
  const t = String(title ?? '')
  const c = String(content ?? '')
  if (Array.from(t).length > 200) throw new MemoryError(ERROR_CODES.VALIDATION, '标题不能超过 200 个字符')
  if (!t.trim() && !c.trim()) throw new MemoryError(ERROR_CODES.VALIDATION, '标题与内容至少一项非空')
  return { title: t.trim(), content: c }
}

export class MemoryStore {
  constructor({ dataDir, getConfig, now = () => Date.now(), dbFile } = {}) {
    if (!dataDir) throw new MemoryError(ERROR_CODES.CONFIG_INVALID, 'dataDir 不能为空')
    if (typeof getConfig !== 'function') throw new MemoryError(ERROR_CODES.CONFIG_INVALID, 'getConfig 必须是函数')
    this.dataDir = dataDir
    this.getConfig = getConfig
    this.nowFn = now
    this.dbFile = dbFile || join(dataDir, 'memory.sqlite')
    mkdirSync(dataDir, { recursive: true })
    let db
    try {
      db = new DatabaseSync(this.dbFile)
    } catch (error) {
      throw new MemoryError(ERROR_CODES.DATABASE_UNAVAILABLE, `无法打开 SQLite 数据库（需要 Node >= 22.5 的 node:sqlite）：${error.message}`)
    }
    this.db = db
    this.closed = false
    this._txDepth = 0
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA synchronous = NORMAL')
    this.db.exec(SCHEMA)
    for (const [column, sql] of COLUMN_MIGRATIONS) {
      const columns = this.db.prepare('PRAGMA table_info(memories)').all().map((c) => c.name)
      if (!columns.includes(column)) this.db.exec(sql)
    }
    // tier 分层已废弃：把历史 tier 值存入 meta.tier 供追溯，然后删除 tier 列与索引。
    try {
      const columns = this.db.prepare('PRAGMA table_info(memories)').all().map((c) => c.name)
      if (columns.includes('tier')) {
        for (const r of this.db.prepare('SELECT id, tier, meta FROM memories').all()) {
          try {
            const meta = safeJsonParse(r.meta, {})
            if (meta.tier === undefined && r.tier) meta.tier = r.tier
            this.db.prepare('UPDATE memories SET meta = ? WHERE id = ?').run(JSON.stringify(meta), r.id)
          } catch { /* 保留原 meta */ }
        }
        this.db.exec('DROP INDEX IF EXISTS idx_memories_tier')
        this.db.exec('ALTER TABLE memories DROP COLUMN tier')
      }
    } catch { /* 迁移失败不阻断启动；旧列无害 */ }
    this.ftsEnabled = false
    try {
      this.db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(memory_id UNINDEXED, title, content, tags, tokenize = 'trigram')")
      this.ftsEnabled = true
    } catch {
      this.ftsEnabled = false
    }
    // WP0：把旧库 meta 中的血缘一次性物化到 edges（只读旧字段，不改既有 memories 行；可重复执行幂等）。
    try { this._migrateProvenanceEdges() } catch { /* 迁移失败不阻断启动，lineage() 会按 meta 兜底 */ }
  }

  _migrateProvenanceEdges() {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'edges.migrated.v1'").get()
    if (row) return { migrated: false }
    const rows = this.db.prepare('SELECT id FROM memories').all()
    this.tx(() => {
      for (const r of rows) this.syncProvenanceEdges(r.id, { silent: true, skipEvent: true })
      this.setSetting('edges.migrated.v1', true)
    })
    return { migrated: true, count: rows.length }
  }

  config() {
    return this.getConfig()
  }

  now() {
    return this.nowFn()
  }

  tx(fn) {
    if (this.closed) throw new MemoryError(ERROR_CODES.DATABASE_UNAVAILABLE, '数据库已关闭')
    if (this._txDepth > 0) {
      this._txDepth++
      try { return fn() } finally { this._txDepth-- }
    }
    this.db.exec('BEGIN IMMEDIATE')
    this._txDepth = 1
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    } finally {
      this._txDepth = 0
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    try { this.db.close() } catch { /* ignore */ }
  }

  /* ------------------------------------------------------------------ settings */

  getSetting(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key)
    if (!row) return fallback
    return safeJsonParse(row.value, fallback)
  }

  setSetting(key, value) {
    this.db.prepare(
      'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    ).run(key, JSON.stringify(value), iso(this.now()))
  }

  deleteSetting(key) {
    this.db.prepare('DELETE FROM settings WHERE key = ?').run(key)
  }

  listScopes() {
    const rows = this.db.prepare('SELECT DISTINCT scope FROM memories ORDER BY scope').all()
    return rows.map((r) => r.scope).filter(Boolean)
  }

  /* -------------------------------------------------------------------- events */

  recordEvent(type, data = {}, opts = {}) {
    const time = opts.time ?? iso(this.now())
    const result = this.db.prepare(
      'INSERT INTO events (time, type, memory_id, scope, data) VALUES (?, ?, ?, ?, ?)',
    ).run(time, String(type), opts.memoryId ?? null, opts.scope ?? null, JSON.stringify(data ?? {}))
    return Number(result.lastInsertRowid)
  }

  pruneEvents({ before, keepTypes = [], limitPerType = {} } = {}) {
    const keep = Array.isArray(keepTypes) ? keepTypes.map(String) : []
    const cutoff = before == null ? 0 : Number(before) || 0
    let deleted = 0
    const rows = this.db.prepare('SELECT seq, type, time FROM events').all()
    const eventTime = (value) => {
      const n = Number(value)
      return Number.isFinite(n) ? n : Date.parse(value)
    }
    for (const [type, max] of Object.entries(limitPerType || {})) {
      const n = Math.max(1, Number(max) || 0)
      if (!n) continue
      const old = rows
        .filter((r) => r.type === type && !keep.includes(type))
        .sort((a, b) => eventTime(b.time) - eventTime(a.time))
        .slice(n)
      for (const r of old) {
        this.db.prepare('DELETE FROM events WHERE seq = ?').run(r.seq)
        deleted += 1
      }
    }
    for (const r of rows) {
      if (keep.includes(r.type)) continue
      if (cutoff && eventTime(r.time) >= cutoff) continue
      const result = this.db.prepare('DELETE FROM events WHERE seq = ?').run(r.seq)
      deleted += Number(result.changes || 0)
    }
    return { deleted }
  }

  listEvents({ limit = 100, offset = 0, type, types, scope, memoryId, since, until, order = 'desc' } = {}) {
    const clauses = []
    const params = []
    if (type) { clauses.push('type = ?'); params.push(type) }
    if (Array.isArray(types) && types.length > 0) {
      clauses.push(`type IN (${types.map(() => '?').join(',')})`)
      params.push(...types)
    }
    if (scope) { clauses.push('scope = ?'); params.push(scope) }
    if (memoryId) { clauses.push('memory_id = ?'); params.push(memoryId) }
    if (since) { clauses.push('time >= ?'); params.push(typeof since === 'number' ? iso(since) : since) }
    if (until) { clauses.push('time <= ?'); params.push(typeof until === 'number' ? iso(until) : until) }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const dir = String(order).toLowerCase() === 'asc' ? 'ASC' : 'DESC'
    const safeLimit = Math.max(1, Math.min(100000, Number(limit) || 100))
    const safeOffset = Math.max(0, Number(offset) || 0)
    const rows = this.db.prepare(
      `SELECT * FROM events ${where} ORDER BY seq ${dir} LIMIT ? OFFSET ?`,
    ).all(...params, safeLimit, safeOffset)
    return rows.map((row) => ({
      seq: row.seq,
      time: row.time,
      type: row.type,
      memoryId: row.memory_id,
      scope: row.scope,
      data: safeJsonParse(row.data, {}),
    }))
  }

  countEvents({ type, since, until } = {}) {
    const clauses = []
    const params = []
    if (type) { clauses.push('type = ?'); params.push(type) }
    if (since) { clauses.push('time >= ?'); params.push(typeof since === 'number' ? iso(since) : since) }
    if (until) { clauses.push('time <= ?'); params.push(typeof until === 'number' ? iso(until) : until) }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM events ${where}`).get(...params)
    return Number(row?.n || 0)
  }

  /* ------------------------------------------------------------------- memory io */

  _row(id) {
    return this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id)
  }

  _requireRow(id) {
    const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id)
    if (!row) throw new MemoryError(ERROR_CODES.NOT_FOUND, `记忆不存在：${id}`)
    return row
  }

  static _field(g, row) {
    switch (g) {
      case 'tags': return safeJsonParse(row.tags, [])
      case 'meta': return safeJsonParse(row.meta, {})
      case 'feedbackStats': return safeJsonParse(row.feedback_stats, {})
      default: break
    }
    return undefined
  }

  toView(row, nowMs = this.now()) {
    if (!row) return null
    const tags = safeJsonParse(row.tags, [])
    const meta = safeJsonParse(row.meta, {})
    const feedbackStats = safeJsonParse(row.feedback_stats, {})
    const redline = Boolean(row.locked) || meta.redline === true
    const subject = memorySubject({ meta, tags })
    const stabilityDays = Number(row.stability_days)
    const persistence = row.persistence || 'temporal'
    const cfg = this.config()
    let R = 1
    // 锁定/红线记忆与 persistent 记忆永不衰减；其余按间隔重复曲线计算。
    if (!redline && persistence !== 'persistent') {
      // 遗忘曲线：spaced 模式下，显式「有用」复习会重置衰减起点（间隔重复）；
      // 仅曝光/读取不重置，避免把「看到」误当「记住」。legacy 始终以 lastVerifiedAt 为起点。
      let anchor = parseTime(row.last_verified_at)
      if (cfg.decay?.reviewMode === 'spaced' && row.status === 'active'
        && feedbackStats.lastKind === 'useful' && feedbackStats.lastAt) {
        anchor = Math.max(anchor, parseTime(feedbackStats.lastAt))
      }
      const deltaDays = Math.max(0, (nowMs - anchor) / 86400000)
      const floor = Math.max(0, Math.min(1, Number(cfg.decay?.minRetention ?? 0)))
      R = Math.max(floor, Math.exp(-deltaDays / Math.max(1e-9, stabilityDays)))
    }
    R = Math.round(R * 1e6) / 1e6
    return {
      id: row.id,
      title: row.title,
      content: row.content,
      status: row.status,
      scope: row.scope,
      tags,
      subject,
      confidence: Number(row.confidence),
      strength: Number(row.strength),
      stabilityDays,
      baseStabilityDays: Number(row.base_stability_days),
      hits: Number(row.hits),
      verifiedCount: Number(row.verified_count),
      recallCount: Number(row.recall_count ?? 0),
      lastRecalledAt: row.last_recalled_at ?? null,
      useCount: Number(row.use_count ?? 0),
      lastUsedAt: row.last_used_at ?? null,
      usageBonusDays: Number(row.usage_bonus_days ?? 0),
      persistence,
      locked: Boolean(row.locked),
      source: row.source,
      meta,
      contentHash: row.content_hash,
      feedbackStats,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastVerifiedAt: row.last_verified_at,
      lastAccessAt: row.last_access_at,
      archivedAt: row.archived_at,
      tombstonedAt: row.tombstoned_at,
      R,
    }
  }

  getMemory(id, { now } = {}) {
    return this.toView(this._requireRow(id), now ?? this.now())
  }

  getRawRow(id) {
    const row = this._row(id)
    return row ? { ...row } : null
  }

  allRawRows() {
    return this.db.prepare('SELECT * FROM memories ORDER BY updated_at DESC').all().map((r) => ({ ...r }))
  }

  _syncFts(row) {
    if (!this.ftsEnabled) return
    try {
      this.db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(row.id)
      if (row.status !== 'tombstoned') {
        const tags = safeJsonParse(row.tags, []).join(' ')
        this.db.prepare('INSERT INTO memories_fts (memory_id, title, content, tags) VALUES (?, ?, ?, ?)').run(
          row.id, row.title ?? '', row.content ?? '', tags,
        )
      }
    } catch {
      // FTS 同步失败时检索回退 LIKE，不让写入失败
      this.ftsEnabled = false
    }
  }

  reindexAll() {
    if (!this.ftsEnabled) return { indexed: 0 }
    const rows = this.db.prepare('SELECT * FROM memories').all()
    this.db.prepare('DELETE FROM memories_fts').run()
    let indexed = 0
    for (const row of rows) {
      if (row.status === 'tombstoned') continue
      const tags = safeJsonParse(row.tags, []).join(' ')
      this.db.prepare('INSERT INTO memories_fts (memory_id, title, content, tags) VALUES (?, ?, ?, ?)').run(
        row.id, row.title ?? '', row.content ?? '', tags,
      )
      indexed++
    }
    return { indexed }
  }

  _setFields(id, patch, { now, event, eventData, eventTime } = {}) {
    const row = this._requireRow(id)
    const sets = []
    const params = []
    for (const [key, value] of Object.entries(patch)) {
      const column = COLUMN_MAP[key]
      if (!column) throw new MemoryError(ERROR_CODES.INTERNAL, `未知字段：${key}`)
      sets.push(`${column} = ?`)
      params.push(packField(key, value))
    }
    if (!('updatedAt' in patch)) {
      sets.push('updated_at = ?')
      params.push(iso(eventTime ?? now ?? this.now()))
    }
    this.db.prepare(`UPDATE memories SET ${sets.join(', ')} WHERE id = ?`).run(...params, id)
    const updated = this._requireRow(id)
    this._syncFts(updated)
    if (event) {
      const scope = eventData?.scope ?? updated.scope
      const memoryId = eventData?.memoryId ?? id
      const { scope: _s, memoryId: _m, ...data } = eventData ?? {}
      this.recordEvent(event, data, { memoryId, scope, time: eventTime ?? now ?? this.now() })
    }
    try { this.syncProvenanceEdges(id, { now: eventTime ?? now }) } catch { /* edges 是派生物，失败不影响写入 */ }
    return updated
  }

  restoreMemoryRow(row, { event = 'rollback', actor = 'system', now } = {}) {
    if (!row || !row.id) throw new MemoryError(ERROR_CODES.INTERNAL, '无效的快照')
    const existing = this._row(row.id)
    if (!existing) {
      throw new MemoryError(ERROR_CODES.NOT_FOUND, `快照中的记忆已不存在：${row.id}`)
    }
    const fields = [
      'title', 'content', 'status', 'scope', 'tags', 'confidence', 'strength',
      'stability_days', 'base_stability_days', 'hits', 'verified_count', 'locked', 'source',
      'meta', 'content_hash', 'title_norm', 'content_norm', 'feedback_stats', 'created_at',
      'updated_at', 'last_verified_at', 'last_access_at', 'archived_at', 'tombstoned_at',
      'recall_count', 'last_recalled_at', 'use_count', 'last_used_at', 'usage_bonus_days',
      'persistence',
    ]
    const values = fields.map((f) => row[f] ?? null)
    this.db.prepare(`UPDATE memories SET ${fields.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`).run(...values, row.id)
    const updated = this._requireRow(row.id)
    this._syncFts(updated)
    if (event) {
      this.recordEvent(event, { actor, action: 'restore', id: row.id }, {
        memoryId: row.id, scope: updated.scope, time: now ?? this.now(),
      })
    }
    try { this.syncProvenanceEdges(row.id, { now }) } catch { /* ignore */ }
    return updated
  }

  findDuplicate(title, content, { excludeId, scope, subject } = {}) {
    const hash = sha256(`${normalizeForHash(title)}\u0000${normalizeForHash(content)}`)
    const rows = this.db.prepare(
      "SELECT * FROM memories WHERE content_hash = ? AND status NOT IN ('archived','tombstoned')",
    ).all(hash)
    for (const row of rows) {
      if (excludeId && row.id === excludeId) continue
      // 查重必须在同一作用域、同一主体内进行。不同项目（scope）或不同主体
      // （如“用户”与“项目 A”）即使标题正文完全相同，也不是同一条事实，
      // 不能共用一条记忆，否则会跨项目吞并或把用户事实错配给第三方。
      if (scope && row.scope !== scope) continue
      if (subject) {
        let rowSubject = ''
        try { rowSubject = JSON.parse(row.meta || '{}').subject || '' } catch { /* ignore */ }
        if (rowSubject && rowSubject !== subject) continue
      }
      return row
    }
    return null
  }

  createMemory(input, { now, skipDedup = false } = {}) {
    const { title, content } = validateTitleContent(input.title, input.content)
    const scope = String(input.scope ?? this.config().defaultScope).trim()
    if (!scope) throw new MemoryError(ERROR_CODES.VALIDATION, 'scope 不能为空')
    const tags = sanitizeTags(input.tags)
    const subject = String(input.meta?.subject ?? input.subject ?? '').trim()
    const existing = skipDedup ? null : this.findDuplicate(title, content, { scope, subject })
    if (existing) {
      return { duplicate: true, memory: this.toView(existing, now ?? this.now()) }
    }
    const ts = now ?? this.now()
    const time = iso(ts)
    const id = input.id ?? newId('m')
    const source = input.source ?? 'user'
    const status = input.status ?? 'active'
    if (!STATUSES.includes(status)) throw new MemoryError(ERROR_CODES.VALIDATION, `非法状态：${status}`)
    const redline = input.redline === true || input.locked === true
    const base = redline ? REDLINE_STABILITY_DAYS : DEFAULT_STABILITY_DAYS
    const locked = input.locked ?? redline
    const confidence = input.confidence ?? (redline ? 1 : 0.5)
    const strength = input.strength ?? 1
    const stabilityDays = input.stabilityDays ?? base
    const verifiedCount = input.verifiedCount ?? (redline || isHumanSource(source) ? 1 : 0)
    const titleNorm = normalizeText(title)
    const contentNorm = normalizeText(content)
    const hash = `${sha256(`${normalizeForHash(title)}\u0000${normalizeForHash(content)}`)}`
    const meta = { ...(input.meta ?? {}) }
    if (redline) meta.redline = true
    const lastVerifiedAt = input.lastVerifiedAt ?? time
    const persistence = input.persistence === undefined ? 'temporal' : String(input.persistence)
    if (!['temporal', 'persistent'].includes(persistence)) {
      throw new MemoryError(ERROR_CODES.VALIDATION, `非法 persistence：${persistence}（允许 temporal/persistent）`)
    }
    try {
      this.db.prepare(`
        INSERT INTO memories (
          id, title, content, status, scope, tags, confidence, strength,
          stability_days, base_stability_days, hits, verified_count, locked, source, meta,
          content_hash, title_norm, content_norm, feedback_stats, created_at, updated_at,
          last_verified_at, last_access_at, archived_at, tombstoned_at,
          recall_count, last_recalled_at, use_count, last_used_at, usage_bonus_days, persistence
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, title, content, status, scope, JSON.stringify(tags), confidence, strength,
        stabilityDays, base, Number(input.hits ?? 0), verifiedCount, locked ? 1 : 0, source,
        JSON.stringify(meta), hash, titleNorm, contentNorm, JSON.stringify(input.feedbackStats ?? {}),
        time, time, lastVerifiedAt, input.lastAccessAt ?? null,
        input.archivedAt ?? (status === 'archived' ? time : null),
        input.tombstonedAt ?? (status === 'tombstoned' ? time : null),
        Number(input.recallCount ?? 0), input.lastRecalledAt ?? null,
        Number(input.useCount ?? 0), input.lastUsedAt ?? null, Number(input.usageBonusDays ?? 0),
        persistence,
      )
    } catch (error) {
      throw new MemoryError(ERROR_CODES.INTERNAL, `写入记忆失败：${error.message}`)
    }
    const row = this._requireRow(id)
    this._syncFts(row)
    if (!input.silent) {
      this.recordEvent('created', {
        status, source, title: truncate(title, 120), tags, redline,
      }, { memoryId: id, scope, time: ts })
    }
    try { this.syncProvenanceEdges(id, { now: ts }) } catch { /* ignore */ }
    return { duplicate: false, memory: this.toView(row, ts) }
  }

  listMemories(options = {}) {
    const {
      scope, scopes, status, query, limit = 100, offset = 0,
      includeArchived = false, includeTombstoned = false,
    } = options
    const nowMs = options.now ?? this.now()
    const clauses = []
    const params = []
    if (scope) { clauses.push('scope = ?'); params.push(scope) }
    if (Array.isArray(scopes)) {
      if (scopes.length === 0) return []
      clauses.push(`scope IN (${scopes.map(() => '?').join(',')})`)
      params.push(...scopes)
    }
    if (status) { clauses.push('status = ?'); params.push(status) }
    else if (!includeTombstoned && !includeArchived) {
      clauses.push("status NOT IN ('archived','tombstoned')")
    } else if (!includeTombstoned) {
      clauses.push("status <> 'tombstoned'")
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db.prepare(`SELECT * FROM memories ${where} ORDER BY updated_at DESC`).all(...params)
    const tokens = query ? String(query).trim().toLowerCase().split(/\s+/).filter(Boolean) : []
    let views = rows.map((row) => this.toView(row, nowMs))
    if (tokens.length > 0) {
      views = views.filter((m) => {
        const hay = `${m.title}\n${m.content}\n${m.tags.join(' ')}`.toLowerCase()
        return tokens.every((token) => hay.includes(token))
      })
    }
    const safeLimit = Math.max(1, Math.min(5000, Number(limit) || 100))
    const safeOffset = Math.max(0, Number(offset) || 0)
    return views.slice(safeOffset, safeOffset + safeLimit)
  }

  visibleScopes(context = {}) {
    const cfg = this.config()
    const scopes = new Set(['global', cfg.defaultScope])
    if (context?.workspaceScope) scopes.add(context.workspaceScope)
    if (context?.sessionId) scopes.add(`session:${context.sessionId}`)
    if (context?.scope) scopes.add(context.scope)
    return [...scopes]
  }

  search({ query, scope, domain, includeSensitive = false, includeUnverified = false, limit = 8, context = {}, source = 'model', now, validAt } = {}) {
    if (typeof query !== 'string' || !query.trim()) {
      throw new MemoryError(ERROR_CODES.VALIDATION, '搜索关键词不能为空')
    }
    const q = query.trim()
    const terms = queryTerms(q)
    const cfg = this.config()
    // §4.5：敏感域解锁由访问者身份决定，includeSensitive 对模型不单独授权。
    const human = isHumanSource(source)
    const visible = this.visibleScopes(context)
    if (scope && !visible.includes(scope)) {
      throw new MemoryError(ERROR_CODES.SCOPE_FORBIDDEN, `当前上下文不可见 scope：${scope}`)
    }
    const scopes = scope ? [scope] : visible
    const lim = Math.max(1, Math.min(20, Number(limit) || 8))
    const ts = now ?? this.now()
    const scopeClause = `m.scope IN (${scopes.map(() => '?').join(',')})`
    // 模型使用时默认只信任 active；candidate/stale 只在人工检索（includeUnverified）时可见。
    const statuses = includeUnverified ? ['active', 'candidate', 'stale'] : ['active']
    const statusClause = `m.status IN (${statuses.map(() => '?').join(',')})`
    let results = []
    let mode = 'like'
    const qLower = q.toLowerCase()
    const tokens = qLower.split(/\s+/).filter(Boolean)
    const qChars = Array.from(q).length
    if (this.ftsEnabled && qChars >= 3) {
      try {
        const match = `"${q.replace(/"/g, '""')}"`
        const rows = this.db.prepare(`
          SELECT m.*, bm25(memories_fts, 0, 1.8, 1.0, 1.4) AS rank
          FROM memories_fts
          JOIN memories m ON m.id = memories_fts.memory_id
          WHERE memories_fts MATCH ?
            AND ${statusClause}
            AND ${scopeClause}
          ORDER BY rank ASC
          LIMIT ?
        `).all(match, ...statuses, ...scopes, lim * 4)
        mode = 'fts'
        results = rows.map((row) => {
          const m = this.toView(row, ts)
          const tierWeight = m.locked ? 1.2 : 1
          const vitality = 0.7 + 0.3 * Math.max(0, Math.min(1, Number(m.R) || 0))
          const confidence = 0.7 + 0.3 * Math.max(0, Math.min(1, Number(m.confidence) || 0))
          const relevance = Math.max(0.0001, -Number(row.rank || 0))
          // 混合检索：FTS 负责语义相近，词面命中再补一点分，避免同义改写压过精确标题。
          const lexical = lexicalScore(m, q, tokens)
          const score = relevance * tierWeight * vitality * confidence + 0.25 * lexical
          return { ...m, score: round(score, 6) }
        })
      } catch {
        mode = 'like'
        results = []
      }
      if (mode === 'fts') {
        results = results.filter((m) => memoryVisible(m, { domain, includeSensitive, human }))
        results.sort((a, b) => b.score - a.score || b.confidence - a.confidence || parseTime(b.updatedAt) - parseTime(a.updatedAt))
      }
    }
    if (mode === 'like' || results.length === 0) {
      if (mode !== 'like') mode = 'like'
      const rows = this.db.prepare(`
        SELECT m.* FROM memories m
        WHERE ${statusClause}
          AND ${scopeClause}
      `).all(...statuses, ...scopes)
      results = []
      for (const row of rows) {
        const m = this.toView(row, ts)
        const title = m.title.toLowerCase()
        const content = m.content.toLowerCase()
        const tags = m.tags.join(' ').toLowerCase()
        const hay = `${title}\n${content}\n${tags}`
        // 精确词匹配优先；若关键词未命中，用同义词组做一次扩展匹配。
        let matched = tokens.every((token) => hay.includes(token))
        if (!matched) {
          const expanded = terms.flatMap((term) => {
            const group = SYNONYM_GROUPS.find((g) => g.includes(term))
            return group || [term]
          })
          matched = expanded.some((term) => hay.includes(String(term).toLowerCase()))
        }
        if (!matched) continue
        let s = 0
        if (title.includes(qLower)) s += 1.8
        else if (tokens.some((t) => title.includes(t))) s += 1.2
        if (content.includes(qLower)) s += 1.0
        else if (tokens.some((t) => content.includes(t))) s += 0.6
        if (tags.includes(qLower)) s += 1.4
        else if (tokens.some((t) => tags.includes(t))) s += 0.8
        if (s <= 0) {
          // 同义扩展命中，给较低的信噪分，避免压过精确匹配。
          const expandedHits = terms.filter((term) => term !== q && hay.includes(String(term).toLowerCase())).length
          s = expandedHits ? 0.35 * expandedHits : 0.1
        }
        if (m.locked) s *= 1.2
        s += 0.5 * Math.max(0, Math.min(1, Number(m.R) || 0)) + 0.3 * Math.max(0, Math.min(1, Number(m.confidence) || 0))
        results.push({ ...m, score: round(s, 6) })
      }
      results = results.filter((m) => memoryVisible(m, { domain, includeSensitive, human }))
      results.sort((a, b) => b.score - a.score || b.confidence - a.confidence || parseTime(b.updatedAt) - parseTime(a.updatedAt))
    }
    // 有效期（§4.3）：默认按当前时刻，历史查询由 validAt 显式给出目标时刻。
    // 左闭右开，过期/未生效的记忆不进入结果；临时例外覆盖常态；R 只影响排位不改生效。
    const validAtMs = validAt !== undefined && validAt !== null && validAt !== ''
      ? parseTime(validAt) : ts
    if (Number.isFinite(validAtMs) && validAtMs > 0) {
      results = applyValidity(results, validAtMs)
    }
    results = results.slice(0, lim)
    this.recordEvent('search', {
      query: truncate(q, 200), mode, domain: domain || '', includeSensitive: includeSensitive === true,
      includeUnverified: includeUnverified === true, source: String(source || ''),
      resultCount: results.length, sessionId: context?.sessionId ?? null,
    }, { time: ts })
    // 召回记录：哪些记忆真的被检索带出来过，用于体检里的召回质量与「召回后从未使用」。
    if (results.length) {
      // 曝光：只记召回次数与时间，不改 R、不改 last_verified_at、不动 hits 和 updated_at。
      const recalledAt = iso(ts)
      const placeholders = results.map(() => '?').join(',')
      this.db.prepare(
        `UPDATE memories SET recall_count = recall_count + 1, last_recalled_at = ? WHERE id IN (${placeholders})`,
      ).run(recalledAt, ...results.map((m) => m.id))
      this.recordEvent('recall', {
        query: truncate(q, 200), mode, source: String(source || ''),
        memoryIds: results.map((m) => m.id),
        sessionId: context?.sessionId ?? null,
      }, { time: ts })
    }
    return results
  }

  read(id, { context = {}, now, actor = 'model', countHit = true } = {}) {
    const row = this._requireRow(id)
    const m = this.toView(row, now ?? this.now())
    if (actor === 'model') {
      // §4.5：按 ID 读与搜索共用同一可见性判断——敏感域不因「知道 id」而被模型读取。
      if (m.status !== 'active' || !memoryVisible(m, { human: false })) {
        throw new MemoryError(ERROR_CODES.NOT_FOUND, `记忆不存在：${id}`)
      }
      if (!this.visibleScopes(context).includes(m.scope)) {
        throw new MemoryError(ERROR_CODES.NOT_FOUND, `记忆不存在：${id}`)
      }
    }
    // 分页读取的后续页复用同一权限检查，但不重复累计命中/写 read 事件。
    if (countHit === false) return m
    const ts = now ?? this.now()
    const useCount = (Number(row.use_count) || 0) + 1
    const lastUsedAt = iso(ts)
    const bonus = this._usageBonusPatch(row, ts, { useCount, lastUsedAt })
    const updated = this._setFields(id, {
      hits: m.hits + 1, lastAccessAt: lastUsedAt, useCount, lastUsedAt, ...bonus,
    }, { now: ts })
    this.recordEvent('read', { sessionId: context?.sessionId ?? null, actor }, {
      memoryId: id, scope: m.scope, time: ts,
    })
    return this.toView(updated, ts)
  }

  /**
   * 使用奖励：窗口内真实使用（read / 同会话 useful）只延长稳定期，不改 last_verified_at。
   * 目标值覆盖而非累乘：stability = base * min(maxMult, 1 + 0.2*min(useCount, 5))，且不超过 base*8。
   * 锁定、候选不参与使用奖励或衰减；stale 待复核期间只撤奖励、不叠加奖励，
   * 避免使用窗口内的奖励把负反馈造成的稳定期惩罚顶回去，等人工确认恢复 active 后再按近期使用重算。
   */
  _usageBonusPatch(row, ts, { useCount = Number(row.use_count) || 0, lastUsedAt } = {}) {
    if (!row) return {}
    if (row.locked || row.status === 'candidate' || row.persistence === 'persistent') return {}
    const cfg = this.config()
    const rawBase = Number(row.base_stability_days)
    const base = rawBase > 0 ? rawBase : Number(row.stability_days)
    if (!Number.isFinite(base) || base <= 0) return {}
    const windowDays = Number(cfg.decay?.useBonusWindowDays ?? 14)
    const usedAt = lastUsedAt ?? row.last_used_at
    const usedTime = parseTime(usedAt)
    const active = row.status !== 'stale'
      && Number(useCount) > 0 && usedTime > 0 && (ts - usedTime) / 86400000 <= windowDays
    const currentBonus = Number(row.usage_bonus_days) || 0
    const currentStability = Number(row.stability_days)
    // stability = 已确认/基础稳定期 + 使用奖励。奖励按当前 useCount 目标值重算，不累乘：
    // 窗口过期或不再使用时只撤掉奖励，不抹掉人类确认带来的提升。
    const confirmedFloor = Math.max(base, round((Number.isFinite(currentStability) ? currentStability : base) - currentBonus, 4))
    let bonusDays = 0
    let stabilityDays = confirmedFloor
    if (active) {
      const maxMult = Math.max(1, Number(cfg.decay?.useBonusMaxMultiplier ?? 2))
      const mult = Math.min(maxMult, 1 + 0.2 * Math.min(Number(useCount) || 0, 5))
      const cap = base * 8
      const desired = Math.max(0, base * (mult - 1))
      const room = Math.max(0, cap - confirmedFloor)
      bonusDays = round(Math.max(0, Math.min(desired, room)), 4)
      stabilityDays = round(confirmedFloor + bonusDays, 4)
    }
    if (Math.abs(currentBonus - bonusDays) < 1e-6 && Math.abs(currentStability - stabilityDays) < 1e-6) return {}
    this.db.prepare('UPDATE memories SET stability_days = ?, usage_bonus_days = ? WHERE id = ?').run(
      stabilityDays, bonusDays, row.id,
    )
    return { stabilityDays, usageBonusDays: bonusDays }
  }

  /* ------------------------------------------------------------------ lifecycle */

  _blockedIfLocked(row) {
    if (row.locked) {
      if (row.locked) throw new MemoryError(ERROR_CODES.LOCKED, '锁定记忆：请先解锁（人类操作）')
      throw new MemoryError(ERROR_CODES.LOCKED, '该记忆已锁定：请先解锁（人类操作）')
    }
  }

  activate(id, { actor = 'human', now } = {}) {
    const row = this._requireRow(id)
    if (row.status === 'tombstoned') throw new MemoryError(ERROR_CODES.INVALID_STATE, '墓碑记忆不能激活')
    const ts = now ?? this.now()
    const from = row.status
    this._setFields(id, {
      status: 'active', archivedAt: null, lastVerifiedAt: iso(ts),
    }, {
      now: ts, event: 'state', eventData: { scope: row.scope, action: 'activate', from, to: 'active', actor },
    })
    return this.getMemory(id, { now: ts })
  }

  archive(id, { actor = 'human', now, reason = '' } = {}) {
    const row = this._requireRow(id)
    if (row.status === 'tombstoned') throw new MemoryError(ERROR_CODES.INVALID_STATE, '墓碑记忆不能归档')
    this._blockedIfLocked(row)
    const ts = now ?? this.now()
    const from = row.status
    this._setFields(id, { status: 'archived', archivedAt: iso(ts) }, {
      now: ts, event: 'state', eventData: { scope: row.scope, action: 'archive', from, to: 'archived', actor, reason },
    })
    return this.getMemory(id, { now: ts })
  }

  restore(id, { actor = 'human', now } = {}) {
    const row = this._requireRow(id)
    if (row.status !== 'archived') throw new MemoryError(ERROR_CODES.INVALID_STATE, `只有 archived 可以恢复，当前状态：${row.status}`)
    const ts = now ?? this.now()
    this._setFields(id, {
      status: 'active', archivedAt: null, lastVerifiedAt: iso(ts),
    }, {
      now: ts, event: 'state', eventData: { scope: row.scope, action: 'restore', from: 'archived', to: 'active', actor },
    })
    return this.getMemory(id, { now: ts })
  }

  setStale(id, { actor = 'human', now, reason = '' } = {}) {
    const row = this._requireRow(id)
    this._blockedIfLocked(row)
    if (row.locked) throw new MemoryError(ERROR_CODES.LOCKED, '锁定记忆不参与衰减')
    if (row.status === 'tombstoned') throw new MemoryError(ERROR_CODES.INVALID_STATE, '墓碑记忆不能置为待复核')
    const ts = now ?? this.now()
    const from = row.status
    this._setFields(id, { status: 'stale' }, {
      now: ts, event: 'state', eventData: { scope: row.scope, action: 'stale', from, to: 'stale', actor, reason },
    })
    return this.getMemory(id, { now: ts })
  }

  setLocked(id, locked, { actor = 'human', now } = {}) {
    const row = this._requireRow(id)
    const ts = now ?? this.now()
    if (locked) {
      const patch = { locked: true }
      if (safeJsonParse(row.meta, {}).redline === true) {
        patch.stabilityDays = REDLINE_STABILITY_DAYS
        patch.baseStabilityDays = REDLINE_STABILITY_DAYS
        patch.confidence = 1
      }
      this._setFields(id, patch, {
        now: ts, event: 'lock', eventData: { scope: row.scope, action: 'lock', actor },
      })
    } else {
      this._setFields(id, { locked: false }, {
        now: ts, event: 'unlock', eventData: { scope: row.scope, action: 'unlock', actor },
      })
    }
    return this.getMemory(id, { now: ts })
  }

  /**
   * 持久记忆：人类显式标记/取消「不参与衰减」轴（姓名、长期偏好等稳定事实）。
   * 持久化事实：不锁定、可编辑、可归档；只是时间不再让它变淡。
   */
  setPersistence(id, persistence, { actor = 'human', now } = {}) {
    const row = this._requireRow(id)
    if (row.status === 'tombstoned') throw new MemoryError(ERROR_CODES.INVALID_STATE, '墓碑记忆不能修改持久性')
    const value = String(persistence)
    if (!['temporal', 'persistent'].includes(value)) {
      throw new MemoryError(ERROR_CODES.VALIDATION, `非法 persistence：${value}（允许 temporal/persistent）`)
    }
    const ts = now ?? this.now()
    this._setFields(id, { persistence: value }, {
      now: ts,
      event: 'state',
      eventData: { scope: row.scope, action: 'persistence', from: row.persistence || 'temporal', to: value, actor },
    })
    return this.getMemory(id, { now: ts })
  }

  tombstone(id, { actor = 'human', now, reason = '', skipApprovalCheck = false, requireSnapshot = false } = {}) {
    const row = this._requireRow(id)
    if (row.status === 'tombstoned') return this.getMemory(id, { now: now ?? this.now() })
    this._blockedIfLocked(row)
    const ts = now ?? this.now()
    const from = row.status
    // 硬删除前先落一份快照（含内容哈希），物理清理或误删后仍可按快照回灌。
    // 若调用方要求“可恢复”（requireSnapshot），快照失败必须中止删除，
    // 否则会对外承诺“可恢复”但实际无法回灌。
    const snapshot = this._writeSnapshot(row, { actor, reason, now: ts, from })
    if (requireSnapshot && !snapshot) {
      throw new MemoryError(ERROR_CODES.INTERNAL, '快照保存失败，硬删除已中止（未写入任何数据）；请稍后重试，勿视为可恢复删除')
    }
    const updated = this._setFields(id, { status: 'tombstoned', tombstonedAt: iso(ts) }, {
      now: ts, event: 'state', eventData: { scope: row.scope, action: 'tombstone', from, to: 'tombstoned', actor, reason },
    })
    this._syncFts(updated)
    return this.getMemory(id, { now: ts })
  }

  /* ------------------------------------------------------------------ snapshots */

  _snapshotDir() {
    return join(this.dataDir, 'snapshots')
  }

  _snapshotRow(row) {
    const json = JSON.stringify(row)
    return { row, hash: sha256(json) }
  }

  _writeSnapshot(row, { actor = 'human', reason = '', now, from } = {}) {
    try {
      const dir = this._snapshotDir()
      mkdirSync(dir, { recursive: true })
      const ts = now ?? this.now()
      const snap = this._snapshotRow({ ...row })
      const name = `tombstone-${row.id}-${ts}.json`
      const payload = {
        version: 1,
        id: row.id,
        reason: reason || '',
        actor,
        from,
        createdAt: iso(ts),
        hash: snap.hash,
        row: snap.row,
      }
      const tmp = join(dir, `.${name}.tmp-${process.pid}`)
      writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8')
      renameSync(tmp, join(dir, name))
      return name
    } catch {
      return null // 快照失败不阻断原操作；审计里可发现缺口
    }
  }

  listSnapshots({ limit = 50 } = {}) {
    try {
      const dir = this._snapshotDir()
      if (!existsSync(dir)) return []
      const names = readdirSync(dir).filter((n) => n.endsWith('.json') && !n.startsWith('.')).sort().reverse()
      const out = []
      for (const name of names.slice(0, Math.max(1, Math.min(500, Number(limit) || 50)))) {
        try {
          const data = JSON.parse(readFileSync(join(dir, name), 'utf8'))
          const ok = sha256(JSON.stringify(data.row)) === data.hash
          out.push({
            name, id: data.id, hash: data.hash, valid: ok,
            reason: data.reason || '', actor: data.actor || '', from: data.from || '',
            createdAt: data.createdAt || '', title: data.row?.title || data.row?.content?.slice(0, 80) || '',
          })
        } catch { /* skip broken snapshot */ }
      }
      return out
    } catch {
      return []
    }
  }

  /**
   * 从快照回灌一条记忆。默认只做干跑报告；显式 dryRun=false 才写库。
   * 只接受 snapshots 目录下的文件名，不接受任意路径。
   */
  restoreSnapshot(name, { dryRun = true, actor = 'human', now, force = false } = {}) {
    const base = String(name || '')
    if (!/^[A-Za-z0-9._-]+\.json$/.test(base)) {
      throw new MemoryError(ERROR_CODES.VALIDATION, '快照名非法：只接受 snapshots 目录下的文件名')
    }
    const file = join(this._snapshotDir(), base)
    if (!existsSync(file)) throw new MemoryError(ERROR_CODES.NOT_FOUND, `快照不存在：${base}`)
    let payload
    try {
      payload = JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      throw new MemoryError(ERROR_CODES.INTERNAL, `快照读取失败：${error.message}`)
    }
    if (!payload?.row?.id) throw new MemoryError(ERROR_CODES.INTERNAL, '快照内容不完整')
    if (sha256(JSON.stringify(payload.row)) !== payload.hash) {
      throw new MemoryError(ERROR_CODES.INTERNAL, '快照内容哈希不一致，已中止且未写入任何数据')
    }
    const existing = this._row(payload.row.id)
    const ts = now ?? this.now()
    // 版本保护：快照生成于 tombstone 时刻（payload.createdAt）。若现有记录在该时刻
    // 之后被更新过（例如已恢复又被编辑），直接回灌会覆盖较新版本且无提示。
    // 干跑报告要暴露该冲突；实际回灌默认拒绝，只有显式 force 才覆盖。
    const snapTime = parseTime(payload.createdAt)
    const currentUpdated = parseTime(existing?.updated_at)
    const newerExists = Boolean(existing && snapTime && currentUpdated && currentUpdated > snapTime)
    const report = {
      name: base, id: payload.row.id, dryRun,
      exists: Boolean(existing),
      currentStatus: existing?.status ?? null,
      snapshotStatus: payload.row.status ?? null,
      title: payload.row.title || '',
      newerExists,
      snapshotCreatedAt: payload.createdAt || null,
      currentUpdatedAt: existing?.updated_at ?? null,
    }
    if (dryRun) return report
    if (newerExists && !force) {
      throw new MemoryError(ERROR_CODES.INVALID_STATE, '快照早于现有记录，回灌会覆盖较新版本；已中止。确认覆盖请显式传入 force')
    }
    if (existing) {
      // 保留现有行，恢复为快照状态（幂等 upsert）。
      this.restoreMemoryRow({
        ...existing,
        ...payload.row,
        updated_at: iso(ts),
      }, { event: 'state', actor, now: ts })
    } else {
      // 墓碑行仍在主表但被物理清理时不存在：按快照重新插入。
      this.db.prepare(`
        INSERT INTO memories (
          id, title, content, status, scope, tags, confidence, strength,
          stability_days, base_stability_days, hits, verified_count, locked, source, meta,
          content_hash, title_norm, content_norm, feedback_stats, created_at, updated_at,
          last_verified_at, last_access_at, archived_at, tombstoned_at,
          recall_count, last_recalled_at, use_count, last_used_at, usage_bonus_days, persistence
        ) VALUES (${Array.from({ length: 32 }, () => '?').join(', ')})
      `).run(
        payload.row.id, payload.row.title ?? '', payload.row.content ?? '',
        payload.row.status ?? 'active', payload.row.scope ?? 'workspace:default', payload.row.tags ?? '[]',
        payload.row.confidence ?? 0.5, payload.row.strength ?? 1, payload.row.stability_days ?? DEFAULT_STABILITY_DAYS,
        payload.row.base_stability_days ?? DEFAULT_STABILITY_DAYS, payload.row.hits ?? 0, payload.row.verified_count ?? 0,
        payload.row.locked ?? 0, payload.row.source ?? 'user', payload.row.meta ?? '{}',
        payload.row.content_hash ?? '', payload.row.title_norm ?? '', payload.row.content_norm ?? '',
        payload.row.feedback_stats ?? '{}', payload.row.created_at ?? iso(ts), iso(ts),
        payload.row.last_verified_at ?? iso(ts), payload.row.last_access_at ?? null,
        payload.row.archived_at ?? null, payload.row.tombstoned_at ?? null,
        payload.row.recall_count ?? 0, payload.row.last_recalled_at ?? null,
        payload.row.use_count ?? 0, payload.row.last_used_at ?? null,
        payload.row.usage_bonus_days ?? 0, payload.row.persistence ?? 'temporal',
      )
      this._syncFts(this._requireRow(payload.row.id))
      this.recordEvent('state', { action: 'snapshot-restore', actor }, {
        memoryId: payload.row.id, scope: payload.row.scope ?? null, time: ts,
      })
    }
    return { ...report, restored: true, memory: this.getMemory(payload.row.id, { now: ts }) }
  }

  revise(id, patch, { actor = 'human', now } = {}) {
    const row = this._requireRow(id)
    if (row.status === 'tombstoned') throw new MemoryError(ERROR_CODES.INVALID_STATE, '墓碑记忆不能修订')
    this._blockedIfLocked(row)
    const title = patch.title !== undefined ? patch.title : row.title
    const content = patch.content !== undefined ? patch.content : row.content
    const { title: t, content: c } = validateTitleContent(title, content)
    const tags = patch.tags !== undefined ? sanitizeTags(patch.tags) : safeJsonParse(row.tags, [])
    const ts = now ?? this.now()
    const titleNorm = normalizeText(t)
    const contentNorm = normalizeText(c)
    const hash = sha256(`${normalizeForHash(t)}\u0000${normalizeForHash(c)}`)
    const meta = safeJsonParse(row.meta, {})
    if (patch.meta && typeof patch.meta === 'object' && !Array.isArray(patch.meta)) Object.assign(meta, patch.meta)
    const revisions = Array.isArray(meta.revisions) ? meta.revisions : []
    revisions.push({
      at: iso(ts),
      actor,
      before: {
        title: String(row.title ?? ''),
        content: String(row.content ?? ''),
        tags: safeJsonParse(row.tags, []),
      },
    })
    meta.revisions = revisions.slice(-20)
    this._setFields(id, {
      title: t, content: c, tags, titleNorm, contentNorm, contentHash: hash,
      meta,
    }, {
      now: ts, event: 'updated', eventData: {
        scope: row.scope, action: 'revise', actor,
        title: truncate(t, 120),
      },
    })
    return this.getMemory(id, { now: ts })
  }

  confirm(id, { actor = 'human', now, source, sessionId = null, proposalId = null } = {}) {
    const row = this._requireRow(id)
    if (row.status === 'tombstoned') throw new MemoryError(ERROR_CODES.INVALID_STATE, '墓碑记忆不能确认')
    const ts = now ?? this.now()
    const stats = safeJsonParse(row.feedback_stats, {})
    stats.confirmed = (Number(stats.confirmed) || 0) + 1
    let stabilityDays = Number(row.stability_days)
    let baseStabilityDays = Number(row.base_stability_days)
    let confidence = Number(row.confidence)
    let strength = Number(row.strength)
    if (safeJsonParse(row.meta, {}).redline === true) {
      stabilityDays = REDLINE_STABILITY_DAYS
      baseStabilityDays = REDLINE_STABILITY_DAYS
      confidence = 1
    } else {
      const cap = baseStabilityDays * 8
      stabilityDays = Math.min(cap, stabilityDays * 1.5)
      confidence = Math.min(1, confidence + 0.1)
      strength = Math.min(2, strength * 1.2)
    }
    const status = ['candidate', 'stale'].includes(row.status) ? 'active' : row.status
    const verifiedCount = Number(row.verified_count) + 1
    this._setFields(id, {
      stabilityDays, baseStabilityDays, confidence, strength, verifiedCount,
      status, lastVerifiedAt: iso(ts), feedbackStats: stats,
    }, {
      now: ts, event: 'feedback', eventData: {
        scope: row.scope, kind: 'confirmed', actor, sessionId, source: source ?? actor,
        proposalId, statusFrom: row.status, statusTo: status,
        stabilityDays, confidence,
      },
    })
    if (proposalId) {
      this.recordEvent('updated', { action: 'verify-proposal-applied', proposalId, actor }, {
        memoryId: id, scope: row.scope, time: ts,
      })
    }
    return this.getMemory(id, { now: ts })
  }

  applyNegativeFeedback(id, { kind, actor = 'model', now, sessionId = null, reason = '', approved = false, source } = {}) {
    const row = this._requireRow(id)
    if (row.status === 'tombstoned') throw new MemoryError(ERROR_CODES.INVALID_STATE, '墓碑记忆不能反馈')
    if (row.locked && !approved) throw new MemoryError(ERROR_CODES.LOCKED, '记忆已锁定：请先解锁（人类操作）')
    const ts = now ?? this.now()
    const stats = safeJsonParse(row.feedback_stats, {})
    stats[kind] = (Number(stats[kind]) || 0) + 1
    const confidence = Math.max(0.05, Number(row.confidence) * 0.6)
    const strength = Math.max(0.1, Number(row.strength) * 0.7)
    // 负反馈加速衰减：active 记忆收到 wrong/outdated 时，先撤掉使用奖励，再把已确认稳定期
    // （stability - bonus）与基础稳定期减半（下限 1 天），让 R 更快下降；不改 last_verified_at。
    // 红线（含解锁后的历史红线）、候选与已待复核记忆不重复惩罚。
    const redline = Boolean(row.locked) || safeJsonParse(row.meta, {}).redline === true
    const penalize = !redline && row.status === 'active'
    const previousStabilityDays = Number(row.stability_days)
    const previousBaseDays = Number(row.base_stability_days)
    const previousBonusDays = Number(row.usage_bonus_days ?? 0)
    let stabilityDays = previousStabilityDays
    let baseStabilityDays = previousBaseDays
    let usageBonusDays = previousBonusDays
    if (penalize) {
      const confirmedDays = Math.max(0, previousStabilityDays - previousBonusDays)
      baseStabilityDays = Math.max(1, round(previousBaseDays * 0.5, 4))
      stabilityDays = Math.max(baseStabilityDays, Math.max(1, round(confirmedDays * 0.5, 4)))
      usageBonusDays = 0
    }
    const from = row.status
    this._setFields(id, {
      status: 'stale', confidence, strength, feedbackStats: stats,
      stabilityDays, baseStabilityDays, usageBonusDays,
    }, {
      now: ts, event: 'feedback', eventData: {
        scope: row.scope, kind, actor, sessionId, reason, source: source ?? actor,
        statusFrom: from, statusTo: 'stale', approved,
        confidence,
        stabilityFrom: previousStabilityDays, stabilityDays, baseStabilityDays,
      },
    })
    return this.getMemory(id, { now: ts })
  }

  rateUsefulness(id, { kind = 'useful', actor = 'human', reason = '', now, sessionId = null, query = '' } = {}) {
    if (!['useful', 'useless'].includes(kind)) throw new MemoryError(ERROR_CODES.VALIDATION, `非法有用性反馈：${kind}`)
    const row = this._requireRow(id)
    const ts = now ?? this.now()
    const stats = safeJsonParse(row.feedback_stats, {})
    const patch = { feedbackStats: stats }
    if (kind === 'useful') {
      stats.useful = (Number(stats.useful) || 0) + 1
      const sameSession = sessionId != null && stats.lastUseSession === sessionId
      const useCount = (Number(row.use_count) || 0) + (sameSession ? 0 : 1)
      const lastUsedAt = iso(ts)
      stats.lastUseSession = sessionId
      Object.assign(patch, this._usageBonusPatch(row, ts, { useCount, lastUsedAt }))
      patch.useCount = useCount
      patch.lastUsedAt = lastUsedAt
    } else {
      stats.useless = (Number(stats.useless) || 0) + 1
    }
    stats.lastAt = iso(ts)
    stats.lastKind = kind
    stats.lastQuery = truncate(String(query || ''), 120)
    const delta = kind === 'useful' ? 0.03 : -0.05
    const confidence = Math.max(0.05, Math.min(1, Number(row.confidence) + delta))
    const strength = Math.max(0.1, Number(row.strength) + (kind === 'useful' ? 0.05 : -0.08))
    patch.confidence = confidence
    patch.strength = strength
    this._setFields(id, patch, {
      now: ts,
      event: 'feedback',
      eventData: {
        scope: row.scope, kind, actor, reason: reason || '', sessionId,
        confidence, strength,
      },
    })
    return this.getMemory(id, { now: ts })
  }

  feedback(id, options = {}) {
    const kind = options.kind
    if (!['confirmed', 'wrong', 'outdated'].includes(kind)) {
      throw new MemoryError(ERROR_CODES.VALIDATION, `非法反馈类型：${kind}`)
    }
    const actor = options.actor ?? 'human'
    if (kind === 'confirmed') {
      // 直接确认（无提案、无人审）
      const memory = this.confirm(id, { ...options, actor })
      this.recordEvent('feedback', {
        scope: memory.scope, kind: 'confirmed', actor, sessionId: options.sessionId ?? null, direct: true,
      }, { memoryId: id, scope: memory.scope, time: options.now ?? this.now() })
      return { memory }
    }
    const memory = this.applyNegativeFeedback(id, {
      kind, actor, now: options.now, sessionId: options.sessionId,
      reason: options.reason, approved: options.approved ?? false, source: options.source,
    })
    return { memory }
  }

  /* ------------------------------------------------------------------- decay */

  decay({ now } = {}) {
    const ts = now ?? this.now()
    const cfg = this.config()
    const windowDays = Number(cfg.decay?.useBonusWindowDays ?? 14)
    const rows = this.db.prepare("SELECT * FROM memories WHERE locked = 0 AND status IN ('active','stale')").all()
    let stale = 0
    let archived = 0
    for (const row of rows) {
      // 持久记忆（姓名、长期偏好等）不参与衰减、归档与自动降级。
      if (row.persistence === 'persistent') continue
      const useCount = Number(row.use_count) || 0
      const bumped = this._usageBonusPatch(row, ts, { useCount, lastUsedAt: row.last_used_at })
      const current = Object.keys(bumped).length
        ? { ...row, stability_days: bumped.stabilityDays, usage_bonus_days: bumped.usageBonusDays }
        : row
      const m = this.toView(current, ts)
      if (m.status === 'archived' || m.status === 'tombstoned') continue
      // 遗忘降级：R 低只转 stale（降权/待复核），永不自动归档、不生成提案。
      // archived 只由显式操作（/memory archive、forget）产生。
      if (m.R < cfg.decay.staleR && m.status === 'active') {
        this._setFields(row.id, { status: 'stale' }, {
          now: ts, event: 'state', eventData: {
            scope: row.scope, action: 'decay-stale', from: row.status, to: 'stale',
            R: m.R, actor: 'system',
          },
        })
        stale++
      }
    }
    return { scanned: rows.length, stale, archived, at: iso(ts) }
  }

  /* ---------------------------------------------------------------- proposals */

  // 提案机制已移除：恒不创建。
  createProposal() { return { created: false, proposal: null } }

  _proposalRow() { throw new Error('提案机制已移除') }

  _proposalView() { return null }

  getProposal() { return null }

  listProposals() { return [] }

  dream({ scope, visibleScopes, now, kinds } = {}) {
    const ts = now ?? this.now()
    const cfg = this.config()
    const rows = this.db.prepare('SELECT * FROM memories ORDER BY created_at ASC').all()
    const scopes = scope ? [scope] : visibleScopes ? [...new Set(visibleScopes)] : [...new Set(rows.map((r) => r.scope))]
    let createdCount = 0
    const createdProposals = []
    const counts = { merge: 0, stale: 0, archive: 0 }
    const allowed = Array.isArray(kinds) && kinds.length ? new Set(kinds) : null
    const allow = (k) => !allowed || allowed.has(k)
    for (const sc of scopes) {
      const scopeRows = rows.filter((r) => r.scope === sc && r.status === 'active' && !r.locked && r.persistence !== 'persistent')
      // §4.2 保守合并：只有「确定性相同」（content_hash 一致且有效期窗口一致）才自动复用/合并。
      // 相似度仅用于找候选，不决定合并：A 像 B、B 像 C 不代表 A 等价 C，禁止连通分组整组吞并。
      // 有效期窗口不同（含临时例外/永久替代/矛盾）视为不同版本，绝不合并。
      const texts = new Map(scopeRows.map((r) => [r.id, `${r.title}\n${r.content}`]))
      const validityKey = (r) => {
        const meta = safeJsonParse(r.meta, {}) || {}
        return `${meta.validFrom ?? ''}\u0000${meta.validUntil ?? ''}\u0000${meta.exceptionOf ?? ''}`
      }
      const byHash = new Map()
      for (const r of scopeRows) {
        if (!r.content || !String(r.content).trim()) continue
        // 确定性相同以「正文」为准：标题可能只是不同标签，同义补证应可合并。
        const contentKey = sha256(normalizeForHash(String(r.content)))
        const key = `${contentKey}\u0000${validityKey(r)}`
        if (!byHash.has(key)) byHash.set(key, [])
        byHash.get(key).push(r)
      }
      const groups = [...byHash.values()].filter((g) => g.length >= 2)
      // 近重复候选只统计、不自动合并；留给人工查看，不伪造自动确认。
      let nearDuplicateCandidates = 0
      for (let i = 0; i < scopeRows.length; i++) {
        for (let j = i + 1; j < scopeRows.length; j++) {
          const a = scopeRows[i]; const b = scopeRows[j]
          if (a.content_hash === b.content_hash) continue
          if (textSimilarity(texts.get(a.id), texts.get(b.id)) >= cfg.dream.mergeSimilarity) nearDuplicateCandidates++
        }
      }
      counts.nearDuplicateCandidates = (counts.nearDuplicateCandidates || 0) + nearDuplicateCandidates
      const mergedIds = new Set()
      for (const group of groups) {
        if (!allow('merge')) continue
        const ids = group.map((r) => r.id).sort()
        for (const id of ids) mergedIds.add(id)
        // 直接合并（无提案、无人审）：复用 _approveMerge 的合并逻辑。
        try {
          const merged = this._approveMerge({ memoryIds: ids, payload: { preview: this._mergePreview(group) }, scope: sc, id: 'dream-direct' }, { actor: 'system:dream', now: ts })
          createdCount++; counts.merge++; createdProposals.push({ id: 'dream-direct', kind: 'merge', scope: sc, effect: merged })
        } catch { /* 合并失败则跳过该组 */ }
      }
       for (const row of scopeRows) {
         if (mergedIds.has(row.id)) continue
         const m = this.toView(row, ts)
         // 提案取消：低留存度直接降级为 stale，不生成提案、不自动归档。
         if (m.R < 0.5 && m.status === 'active' && m.verifiedCount === 0) {
           this._setFields(row.id, { status: 'stale' }, {
             now: ts, event: 'state', eventData: { scope: sc, action: 'dream-stale', from: row.status, to: 'stale' },
           })
           counts.stale++
         }
       }
    }
    this.recordEvent('dream', { created: createdCount, counts, scope: scope ?? null }, { scope: scope ?? null, time: ts })
    return { created: createdCount, counts, proposals: createdProposals }
  }

  _mergePreview(group) {
    const sorted = [...group].sort((a, b) => b.title.length - a.title.length)
    const title = truncate(sorted[0]?.title || sorted[0]?.content || '合并记忆', 200)
    const contents = []
    const seen = new Set()
    for (const r of group) {
      for (const c of String(r.content || '').split(/\n\s*\n/)) {
        const t = c.trim()
        if (!t) continue
        const k = normalizeText(t)
        if (seen.has(k)) continue
        seen.add(k)
        contents.push(t)
      }
    }
    const tags = []
    for (const r of group) {
      for (const tag of safeJsonParse(r.tags, [])) {
        if (!tags.includes(tag)) tags.push(tag)
      }
    }
    return { title, content: contents.join('\n\n'), tags: tags.slice(0, 12) }
  }

  approveProposal() { return { proposal: null, effect: null } }

  _approveMerge(proposal, { actor, now }) {
    const members = proposal.memoryIds.map((mid) => this._row(mid)).filter(Boolean)
    const valid = []
    for (const row of members) {
      if (row.locked || row.status === 'tombstoned') continue
      valid.push(row)
    }
    if (valid.length < 2) throw new MemoryError(ERROR_CODES.INVALID_STATE, '合并的有效记忆不足 2 条（锁定记忆已跳过）')
    const preview = proposal.payload?.preview ?? this._mergePreview(valid)
    const base = DEFAULT_STABILITY_DAYS
    const confidence = Math.max(0.5, ...valid.map((r) => Number(r.confidence)))
    const strength = Math.max(1, ...valid.map((r) => Number(r.strength)))
    const meta = {
      mergedFrom: valid.map((r) => r.id),
      mergedFromTitles: valid.map((r) => truncate(r.title || r.content, 80)),
      mergedBy: actor,
      generatedBy: 'dream',
    }
    // 自动整理（星梦/后台合并）不是人类确认：不得冒充 user:dream-accept，
    // 否则会被当成人类源并拿到 verifiedCount=1，从此躲过 stale 路径。
    // 用系统源、verifiedCount=0，真实反映“机器归纳、未经人工核实”。
    const created = this.createMemory({
      title: preview.title, content: preview.content, status: 'active', scope: proposal.scope,
      tags: preview.tags, confidence, strength, stabilityDays: base, baseStabilityDays: base,
      verifiedCount: 0, locked: false, source: actor && String(actor).startsWith('system:') ? String(actor) : 'system:dream', meta,
    }, { now, skipDedup: true })
    const newIdValue = created.memory.id
    for (const row of valid) {
      const metaOld = safeJsonParse(row.meta, {})
      metaOld.merged_into = newIdValue
      const from = row.status
      this._setFields(row.id, {
        status: 'tombstoned', tombstonedAt: iso(now), meta: metaOld,
      }, {
        now, event: 'state', eventData: {
          scope: row.scope, action: 'merge-source', from, to: 'tombstoned',
          actor, mergedInto: newIdValue, proposalId: proposal.id,
        },
      })
    }
    this.recordEvent('merge', {
      proposalId: proposal.id, mergedFrom: valid.map((r) => r.id), mergedInto: newIdValue, scope: proposal.scope,
    }, { memoryId: newIdValue, scope: proposal.scope, time: now })
    return { memory: this.getMemory(newIdValue, { now }), mergedFrom: valid.map((r) => r.id) }
  }

  _approveEvolutionProposal(proposal, { actor, now }) {
    const draft = proposal.payload?.draft
    if (!draft) throw new MemoryError(ERROR_CODES.VALIDATION, '进化提案缺少 draft')
    const meta = {
      ...(draft.meta ?? {}),
      approvedFromProposal: proposal.id,
      status: 'human-approved',
    }
    if (proposal.payload?.conflictWith) {
      meta.supersedes = [...new Set([...(meta.supersedes ?? []), proposal.payload.conflictWith])]
    }
    const cfg = this.config()
    const base = DEFAULT_STABILITY_DAYS
    const created = this.createMemory({
      title: draft.title, content: draft.content, status: 'active',
      scope: draft.scope ?? proposal.scope, tags: draft.tags ?? [],
      confidence: draft.confidence ?? 0.6, strength: draft.strength ?? 1,
      stabilityDays: base, baseStabilityDays: base, verifiedCount: 1,
      source: 'user:approved', meta,
    }, { now, skipDedup: true })
    return { memory: created.memory, draft }
  }

  rejectProposal() { return { proposal: null, effect: null } }

  /* -------------------------------------------------------------- evolution data */

  createEvolutionChange({ type, scope, rule, trigger, memoryIds = [], beforeState = {}, afterState = {}, description = '', now, status = 'applied' } = {}) {
    const ts = now ?? this.now()
    const id = newId('e')
    this.db.prepare(`
      INSERT INTO evolution_changes (id, time, type, status, scope, rule, trigger, memory_ids, before_state, after_state, description)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, iso(ts), type, status, scope ?? null, rule ?? null, trigger ?? null,
      JSON.stringify(memoryIds), JSON.stringify(beforeState ?? {}), JSON.stringify(afterState ?? {}), description || '',
    )
    return this.getEvolutionChange(id)
  }

  _evolutionView(row) {
    return {
      id: row.id,
      time: row.time,
      type: row.type,
      status: row.status,
      scope: row.scope,
      rule: row.rule,
      trigger: row.trigger,
      memoryIds: safeJsonParse(row.memory_ids, []),
      beforeState: safeJsonParse(row.before_state, {}),
      afterState: safeJsonParse(row.after_state, {}),
      description: row.description,
      rolledBackAt: row.rolled_back_at,
      rolledBackBy: row.rolled_back_by,
    }
  }

  getEvolutionChange(id) {
    const row = this.db.prepare('SELECT * FROM evolution_changes WHERE id = ?').get(id)
    if (!row) throw new MemoryError(ERROR_CODES.NOT_FOUND, `进化记录不存在：${id}`)
    return this._evolutionView(row)
  }

  listEvolutionChanges({ limit = 100, offset = 0, status, type, scope, order = 'desc' } = {}) {
    const clauses = []
    const params = []
    if (status) { clauses.push('status = ?'); params.push(status) }
    if (type) { clauses.push('type = ?'); params.push(type) }
    if (scope) { clauses.push('scope = ?'); params.push(scope) }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const dir = String(order).toLowerCase() === 'asc' ? 'ASC' : 'DESC'
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 100))
    const safeOffset = Math.max(0, Number(offset) || 0)
    return this.db.prepare(`SELECT * FROM evolution_changes ${where} ORDER BY time ${dir}, id ${dir} LIMIT ? OFFSET ?`)
      .all(...params, safeLimit, safeOffset).map((r) => this._evolutionView(r))
  }

  markEvolutionChange(id, { status, rolledBackAt = null, rolledBackBy = null }) {
    const sets = []
    const params = []
    if (status !== undefined) { sets.push('status = ?'); params.push(status) }
    if (rolledBackAt !== undefined) { sets.push('rolled_back_at = ?'); params.push(rolledBackAt) }
    if (rolledBackBy !== undefined) { sets.push('rolled_back_by = ?'); params.push(rolledBackBy) }
    this.db.prepare(`UPDATE evolution_changes SET ${sets.join(', ')} WHERE id = ?`).run(...params, id)
    return this.getEvolutionChange(id)
  }

  /* ------------------------------------------------------------------- stats */

  stats({ now } = {}) {
    const ts = now ?? this.now()
    const rows = this.db.prepare('SELECT * FROM memories').all()
    const byStatus = { candidate: 0, active: 0, stale: 0, archived: 0, tombstoned: 0 }
    const byScope = {}
    let total = 0
    let rSum = 0
    let rCount = 0
    let totalHits = 0
    let totalStrength = 0
    for (const row of rows) {
      if (byStatus[row.status] !== undefined) byStatus[row.status]++
      if (row.status === 'tombstoned') continue
      total++
      byScope[row.scope] = (byScope[row.scope] || 0) + 1
      totalHits += Number(row.hits) || 0
      totalStrength += Number(row.strength) || 0
      {
        const m = this.toView(row, ts)
        rSum += m.R
        rCount++
      }
    }
    const readCount = this.countEvents({ type: 'read' })
    const searchCount = this.countEvents({ type: 'search' })
    return {
      total,
      byStatus,
      byScope,
      avgR: rCount > 0 ? round(rSum / rCount, 4) : 1,
      avgStrength: total > 0 ? round(totalStrength / total, 4) : 0,
      totalHits,
      totalReads: readCount,
      totalSearches: searchCount,
    }
  }

  /* -------------------------------------------------------------------- edges */

  edgeId({ scope, fromKind, fromId, predicate, toKind, toId, toValue }) {
    return `e${sha256(JSON.stringify([scope, fromKind, fromId, predicate, toKind, toId, toValue])).slice(0, 20)}`
  }

  _edgeView(row) {
    if (!row) return null
    return {
      id: row.id, scope: row.scope,
      fromKind: row.from_kind, fromId: row.from_id,
      predicate: row.predicate,
      toKind: row.to_kind, toId: row.to_id, toValue: row.to_value,
      confidence: Number(row.confidence), status: row.status,
      sourceRefs: safeJsonParse(row.source_refs, []),
      validFrom: row.valid_from, validUntil: row.valid_until, exceptionOf: row.exception_of,
      createdAt: row.created_at, updatedAt: row.updated_at,
    }
  }

  upsertEdge(input = {}, { now, silent = false } = {}) {
    const scope = String(input.scope ?? this.config().defaultScope).trim()
    if (!scope) throw new MemoryError(ERROR_CODES.VALIDATION, '边 scope 不能为空')
    const predicate = String(input.predicate ?? '')
    if (!EDGE_PREDICATES.includes(predicate)) throw new MemoryError(ERROR_CODES.VALIDATION, `非法关系谓词：${predicate}`)
    const fromKind = String(input.fromKind ?? 'memory')
    const fromId = String(input.fromId ?? '')
    const toKind = String(input.toKind ?? 'entity')
    const toId = String(input.toId ?? '')
    const toValue = String(input.toValue ?? '')
    if (!fromId && !toValue) throw new MemoryError(ERROR_CODES.VALIDATION, '边端点不能为空')
    const status = String(input.status ?? 'candidate')
    if (!EDGE_STATUSES.includes(status)) throw new MemoryError(ERROR_CODES.VALIDATION, `非法边状态：${status}`)
    const ts = now ?? this.now()
    const time = iso(ts)
    const id = input.id ?? this.edgeId({ scope, fromKind, fromId, predicate, toKind, toId, toValue })
    const existing = this.db.prepare('SELECT * FROM edges WHERE id = ?').get(id)
    const confidence = clamp(Number(input.confidence ?? 0.7), 0, 1)
    const newRefs = Array.isArray(input.sourceRefs) ? input.sourceRefs.filter((r) => r !== undefined && r !== null && r !== '') : []
    const oldRefs = existing ? safeJsonParse(existing.source_refs, []) : []
    const refs = input.replaceRefs === true ? newRefs : [...new Set([...oldRefs, ...newRefs])]
    this.db.prepare(`
      INSERT INTO edges (id, scope, from_kind, from_id, predicate, to_kind, to_id, to_value, confidence, status, source_refs, valid_from, valid_until, exception_of, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        scope = excluded.scope, confidence = excluded.confidence, status = excluded.status,
        source_refs = excluded.source_refs, valid_from = excluded.valid_from, valid_until = excluded.valid_until,
        exception_of = excluded.exception_of, updated_at = excluded.updated_at
    `).run(
      id, scope, fromKind, fromId, predicate, toKind, toId, toValue, confidence, status, JSON.stringify(refs),
      input.validFrom ?? existing?.valid_from ?? null, input.validUntil ?? existing?.valid_until ?? null,
      input.exceptionOf ?? existing?.exception_of ?? null, existing?.created_at ?? time, time,
    )
    const view = this._edgeView(this.db.prepare('SELECT * FROM edges WHERE id = ?').get(id))
    if (!silent) {
      const changed = !existing || existing.status !== view.status || existing.predicate !== view.predicate
      this.recordEvent('cognition', {
        action: existing ? 'edge-updated' : 'edge-created', edgeId: id, predicate, fromKind, fromId,
        toKind, toId, toValue: truncate(toValue, 120), status, confidence, changed,
      }, { scope, time: ts })
    }
    return view
  }

  getEdge(id) {
    return this._edgeView(this.db.prepare('SELECT * FROM edges WHERE id = ?').get(String(id)))
  }

  listEdges({ scope, scopes, layer, predicate, fromKind, fromId, toKind, toId, toValue, status, limit = 500 } = {}) {
    const clauses = []
    const params = []
    const scopeList = Array.isArray(scopes) && scopes.length ? scopes : (scope ? [scope] : null)
    if (scopeList) {
      clauses.push(`scope IN (${scopeList.map(() => '?').join(',')})`)
      params.push(...scopeList)
    }
    if (layer === 'provenance') clauses.push(`predicate IN (${PROVENANCE_SQL})`)
    else if (layer === 'semantic') clauses.push(`predicate IN (${SEMANTIC_SQL})`)
    if (predicate) { clauses.push('predicate = ?'); params.push(predicate) }
    if (fromKind) { clauses.push('from_kind = ?'); params.push(fromKind) }
    if (fromId) { clauses.push('from_id = ?'); params.push(fromId) }
    if (toKind) { clauses.push('to_kind = ?'); params.push(toKind) }
    if (toId) { clauses.push('to_id = ?'); params.push(toId) }
    if (toValue) { clauses.push('to_value = ?'); params.push(toValue) }
    if (status) { clauses.push('status = ?'); params.push(status) }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const safeLimit = Math.max(1, Math.min(5000, Number(limit) || 500))
    return this.db.prepare(`SELECT * FROM edges ${where} ORDER BY updated_at DESC LIMIT ?`).all(...params, safeLimit).map((r) => this._edgeView(r))
  }

  setEdgeStatus(id, status, { now } = {}) {
    if (!EDGE_STATUSES.includes(status)) throw new MemoryError(ERROR_CODES.VALIDATION, `非法边状态：${status}`)
    const edge = this.getEdge(id)
    if (!edge) throw new MemoryError(ERROR_CODES.NOT_FOUND, `关系不存在：${id}`)
    const ts = now ?? this.now()
    this.db.prepare('UPDATE edges SET status = ?, updated_at = ? WHERE id = ?').run(status, iso(ts), String(id))
    this.recordEvent('cognition', { action: 'edge-status', edgeId: edge.id, from: edge.status, to: status, predicate: edge.predicate }, { scope: edge.scope, time: ts })
    return this.getEdge(id)
  }

  deleteEdge(id, { now } = {}) {
    const edge = this.getEdge(id)
    if (!edge) return { deleted: false }
    this.db.prepare('DELETE FROM edges WHERE id = ?').run(String(id))
    this.recordEvent('cognition', { action: 'edge-deleted', edgeId: edge.id, predicate: edge.predicate, fromId: edge.fromId, toValue: edge.toValue }, { scope: edge.scope, time: now ?? this.now() })
    return { deleted: true }
  }

  /**
   * 从 memories.meta 重建某条记忆的**血缘边**（derivedFrom / mergedFrom / merged_into / supersedes）。
   * 幂等：先删除由它声明或指向它的血缘边，再按 meta 重新物化。语义边不受影响。
   */
  syncProvenanceEdges(memoryId, { now, silent = true } = {}) {
    const row = this._row(memoryId)
    if (!row) return { synced: 0 }
    const meta = safeJsonParse(row.meta, {})
    const scope = row.scope
    const ts = now ?? parseTime(row.updated_at) ?? this.now()
    this.db.prepare(`DELETE FROM edges WHERE predicate IN (${PROVENANCE_SQL}) AND ((to_kind = 'memory' AND to_id = ?) OR (from_kind = 'memory' AND from_id = ?))`).run(memoryId, memoryId)
    let synced = 0
    const add = (fromId, toId, predicate) => {
      if (!fromId || !toId || fromId === toId) return
      if (!this._row(fromId) || !this._row(toId)) return
      this.upsertEdge({
        scope, fromKind: 'memory', fromId, predicate, toKind: 'memory', toId, toValue: '',
        confidence: 1, status: 'active', sourceRefs: [memoryId], replaceRefs: true,
      }, { now: ts, silent })
      synced += 1
    }
    for (const src of (Array.isArray(meta.derivedFrom) ? meta.derivedFrom : [])) add(String(src), memoryId, 'derived')
    for (const src of (Array.isArray(meta.mergedFrom) ? meta.mergedFrom : [])) add(String(src), memoryId, 'merged')
    if (meta.merged_into) add(memoryId, String(meta.merged_into), 'merged')
    for (const old of (Array.isArray(meta.supersedes) ? meta.supersedes : [])) add(String(old), memoryId, 'supersedes')
    return { synced }
  }

  /** 一跳语义扩展：索引查询 edges（scope,predicate,status 与 scope,to_id,status），不扫 memories 全表。 */
  oneHopExpand({ query = '', scopes = [], baseIds = [] } = {}) {
    const list = Array.isArray(scopes) ? scopes.filter(Boolean) : []
    if (!list.length) return { entities: [], via: [] }
    const ph = list.map(() => '?').join(',')
    const qNorm = String(query).normalize('NFKC').toLowerCase()
    const qTokens = qNorm.split(/[\s,，。.;；:：/\\|()（）【】\[\]{}"'“”‘’!?！？、]+/).filter((t) => t.length >= 2)
    const semantic = this.db.prepare(
      `SELECT * FROM edges WHERE scope IN (${ph}) AND predicate IN (${SEMANTIC_SQL}) AND status = 'active'`,
    ).all(...list).map((r) => this._edgeView(r))
    const qHas = (value) => {
      const v = String(value || '').normalize('NFKC').toLowerCase().trim()
      if (!v) return false
      return qNorm.includes(v) || qTokens.includes(v)
    }
    const entities = new Set()
    const via = []
    // 1) 查询命中的实体（to_value）：别名先归一，再收集
    const aliasEdges = semantic.filter((e) => e.predicate === 'alias_of')
    const canonicalOf = (token) => {
      const t = String(token || '').normalize('NFKC').toLowerCase().trim()
      const hit = aliasEdges.find((e) => (e.fromId || '').normalize('NFKC').toLowerCase() === t
        || (e.toValue || '').normalize('NFKC').toLowerCase() === t || e.toId === t)
      return hit ? String(hit.toValue || hit.toId || t).normalize('NFKC').toLowerCase().trim() : t
    }
    for (const e of semantic) {
      if (e.predicate === 'alias_of') {
        const fromTxt = String(e.fromId || '').normalize('NFKC').toLowerCase().trim()
        if (e.fromKind === 'entity' && fromTxt && qHas(fromTxt)) {
          const canonical = canonicalOf(fromTxt)
          if (canonical) { entities.add(canonical); via.push({ entity: canonical, reason: 'alias', edgeId: e.id, fromId: e.fromId, toValue: e.toValue }) }
        }
        continue
      }
      if (e.toKind === 'entity' && qHas(e.toValue)) {
        const canonical = canonicalOf(e.toValue)
        if (canonical) { entities.add(canonical); via.push({ entity: canonical, reason: 'query-entity', edgeId: e.id, fromId: e.fromId, toValue: e.toValue }) }
      }
    }
    // 2) 基础结果记忆关联的实体（作为查询实体继续扩展）
    if (Array.isArray(baseIds) && baseIds.length) {
      const set = new Set(baseIds.map(String))
      for (const e of semantic) {
        if (e.fromKind === 'memory' && set.has(e.fromId) && e.toKind === 'entity' && e.toValue) {
          const canonical = canonicalOf(e.toValue)
          if (canonical && !entities.has(canonical)) { entities.add(canonical); via.push({ entity: canonical, reason: 'base-entity', edgeId: e.id, fromId: e.fromId, toValue: e.toValue }) }
        }
      }
    }
    // 3) 实体 → 关联记忆（from_kind=memory 的语义边）
    const candidates = []
    const seen = new Set()
    for (const e of semantic) {
      if (!['uses', 'works_on', 'part_of', 'prefers', 'related_to', 'alias_of'].includes(e.predicate)) continue
      if (e.fromKind !== 'memory' || !e.fromId) continue
      const target = e.toKind === 'entity' ? canonicalOf(e.toValue) : e.toId
      if (!target || !entities.has(target)) continue
      if (seen.has(e.fromId)) continue
      seen.add(e.fromId)
      candidates.push({ memoryId: e.fromId, entity: target, predicate: e.predicate, edgeId: e.id, scope: e.scope })
    }
    return { entities: [...entities], via, candidates }
  }

  /* ------------------------------------------------------------------ proactive items */

  _proactiveView(row) {
    if (!row) return null
    return {
      id: row.id, goalId: row.goalId, triggerKey: row.triggerKey,
      level: Number(row.level), channels: safeJsonParse(row.channels, []),
      payload: safeJsonParse(row.payload, {}), scope: row.scope, status: row.status,
      createdAt: row.createdAt, deliverAt: row.deliverAt ?? null,
      deliveredAt: row.deliveredAt ?? null, deliveredChannel: row.deliveredChannel ?? null,
      answeredAt: row.answeredAt ?? null, response: row.response ?? null,
      note: row.note ?? '', evidenceRefs: safeJsonParse(row.evidenceRefs, []),
    }
  }

  createProactiveItem(input = {}, { now } = {}) {
    const ts = now ?? this.now()
    const id = input.id ?? newId('pi')
    const goalId = String(input.goalId ?? '')
    const triggerKey = String(input.triggerKey ?? '')
    if (!goalId || !triggerKey) throw new MemoryError(ERROR_CODES.VALIDATION, '主动事项缺少 goalId/triggerKey')
    this.db.prepare(`
      INSERT INTO proactive_items (id, goalId, triggerKey, level, channels, payload, scope, status, createdAt, deliverAt, deliveredAt, deliveredChannel, answeredAt, response, note, evidenceRefs)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, goalId, triggerKey, Number(input.level ?? 3), JSON.stringify(input.channels ?? []), JSON.stringify(input.payload ?? {}),
      String(input.scope ?? this.config().defaultScope), String(input.status ?? 'queued'), input.createdAt ?? iso(ts),
      input.deliverAt ?? null, input.deliveredAt ?? null, input.deliveredChannel ?? null,
      input.answeredAt ?? null, input.response ?? null, String(input.note ?? ''), JSON.stringify(input.evidenceRefs ?? []),
    )
    const view = this.getProactiveItem(id)
    this.recordEvent('proactive', { action: 'create', itemId: id, goalId, triggerKey, level: view.level, scope: view.scope }, { scope: view.scope, time: ts })
    return view
  }

  getProactiveItem(id) {
    return this._proactiveView(this.db.prepare('SELECT * FROM proactive_items WHERE id = ?').get(String(id)))
  }

  listProactiveItems({ scope, scopes, status, statuses, goalId, triggerKey, since, limit = 100, order = 'desc' } = {}) {
    const clauses = []
    const params = []
    const list = Array.isArray(scopes) && scopes.length ? scopes : (scope ? [scope] : null)
    if (list) { clauses.push(`scope IN (${list.map(() => '?').join(',')})`); params.push(...list) }
    if (status) { clauses.push('status = ?'); params.push(status) }
    if (Array.isArray(statuses) && statuses.length) { clauses.push(`status IN (${statuses.map(() => '?').join(',')})`); params.push(...statuses) }
    if (goalId) { clauses.push('goalId = ?'); params.push(goalId) }
    if (triggerKey) { clauses.push('triggerKey = ?'); params.push(triggerKey) }
    if (since) { clauses.push('createdAt >= ?'); params.push(typeof since === 'number' ? iso(since) : since) }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const dir = String(order).toLowerCase() === 'asc' ? 'ASC' : 'DESC'
    const safeLimit = Math.max(1, Math.min(5000, Number(limit) || 100))
    return this.db.prepare(`SELECT * FROM proactive_items ${where} ORDER BY createdAt ${dir}, id ${dir} LIMIT ?`).all(...params, safeLimit).map((r) => this._proactiveView(r))
  }

  updateProactiveItem(id, patch = {}, { now, silent = false } = {}) {
    const existing = this.getProactiveItem(id)
    if (!existing) throw new MemoryError(ERROR_CODES.NOT_FOUND, `主动事项不存在：${id}`)
    const allowed = ['status', 'level', 'channels', 'payload', 'deliverAt', 'deliveredAt', 'deliveredChannel', 'answeredAt', 'response', 'note', 'evidenceRefs']
    const sets = []
    const params = []
    for (const key of allowed) {
      if (!(key in patch)) continue
      sets.push(`${key} = ?`)
      const v = patch[key]
      params.push(['channels', 'payload', 'evidenceRefs'].includes(key) ? JSON.stringify(v ?? (key === 'payload' ? {} : [])) : (v ?? null))
    }
    if (!sets.length) return existing
    this.db.prepare(`UPDATE proactive_items SET ${sets.join(', ')} WHERE id = ?`).run(...params, String(id))
    if (!silent) this.recordEvent('proactive', { action: 'update', itemId: existing.id, status: patch.status ?? existing.status, response: patch.response ?? existing.response ?? null }, { scope: existing.scope, time: now ?? this.now() })
    return this.getProactiveItem(id)
  }

  /* ------------------------------------------------------------------ rules */

  activeRules({ scopes = null, now } = {}) {
    const clauses = ["status = 'active'", "json_extract(meta, '$.kind') = 'rule'"]
    const params = []
    if (Array.isArray(scopes) && scopes.length) { clauses.push(`scope IN (${scopes.map(() => '?').join(',')})`); params.push(...scopes) }
    const rows = this.db.prepare(`SELECT * FROM memories WHERE ${clauses.join(' AND ')}`).all(...params)
    const ts = now ?? this.now()
    let views = rows.map((r) => this.toView(r, ts)).filter((m) => {
      const meta = m.meta || {}
      if (meta.ruleStatus === 'paused' || meta.ruleStatus === 'retired') return false
      if (meta.kind !== 'rule') return false
      return true
    })
    try { views = applyValidity(views, ts) } catch { /* ignore */ }
    return views
  }

  /* ------------------------------------------------------------------ lineage */

  lineage({ root } = {}) {
    const rows = this.db.prepare('SELECT * FROM memories ORDER BY created_at ASC').all()
    const nodes = new Map()
    for (const row of rows) {
      const meta = safeJsonParse(row.meta, {})
      nodes.set(row.id, {
        id: row.id, title: row.title, status: row.status, scope: row.scope,
        createdAt: row.created_at, meta: {
          derivedFrom: meta.derivedFrom ?? null,
          mergedFrom: meta.mergedFrom ?? null,
          merged_into: meta.merged_into ?? null,
          supersedes: meta.supersedes ?? null,
          generatedBy: meta.generatedBy ?? null,
        },
      })
    }
    const edges = []
    const seen = new Set()
    const addEdge = (from, to, type) => {
      if (!from || !to || from === to) return
      const key = `${from}->${to}:${type}`
      if (seen.has(key)) return
      seen.add(key)
      edges.push({ from, to, type })
    }
    for (const row of rows) {
      const meta = safeJsonParse(row.meta, {})
      for (const src of meta.derivedFrom ?? []) addEdge(src, row.id, 'derived')
      for (const src of meta.mergedFrom ?? []) addEdge(src, row.id, 'merged')
      if (meta.merged_into) addEdge(row.id, meta.merged_into, 'merged')
      for (const old of meta.supersedes ?? []) addEdge(old, row.id, 'supersedes')
    }
    let relevant = new Set(nodes.keys())
    if (root) {
      const outgoing = new Map()
      const incoming = new Map()
      for (const e of edges) {
        if (!outgoing.has(e.from)) outgoing.set(e.from, [])
        outgoing.get(e.from).push(e.to)
        if (!incoming.has(e.to)) incoming.set(e.to, [])
        incoming.get(e.to).push(e.from)
      }
      relevant = new Set()
      const stack = [root]
      while (stack.length) {
        const cur = stack.pop()
        if (relevant.has(cur)) continue
        relevant.add(cur)
        for (const n of outgoing.get(cur) ?? []) stack.push(n)
        for (const n of incoming.get(cur) ?? []) stack.push(n)
      }
    }
    return {
      nodes: [...nodes.values()].filter((n) => relevant.has(n.id)),
      edges: edges.filter((e) => relevant.has(e.from) && relevant.has(e.to)),
    }
  }

  /* ---------------------------------------------------------------- helpers */

  searchEventsAndReads({ sinceMs, untilMs } = {}) {
    const since = sinceMs ?? 0
    const until = untilMs ?? this.now()
    const events = this.listEvents({ types: ['search', 'read'], since, until, limit: 100000, order: 'asc' })
    const searches = events.filter((e) => e.type === 'search').length
    const reads = events.filter((e) => e.type === 'read').length
    return { searches, reads }
  }

  feedbackEvents({ sinceMs, untilMs, memoryId } = {}) {
    return this.listEvents({
      type: 'feedback', memoryId, since: sinceMs, until: untilMs, limit: 100000, order: 'asc',
    })
  }

  hitsSince(memoryId, sinceMs) {
    const events = this.listEvents({ type: 'read', memoryId, since: sinceMs, limit: 100000, order: 'asc' })
    return events
  }
}

export { STATUSES, sanitizeTags, validateTitleContent }
