/**
 * 路由层（WP1）：确定性召回路由。
 * base（FTS/同义词检索）→ 规则加权（router:relevance-boost）→ 一跳实体扩展（仅补不压）→ 合并截断。
 * 所有决策都可解释：每条结果带 router:{baseScore, score, boost, rule, viaEntity}，诊断为逐条轨迹。
 */
import { clamp, iso, round, truncate } from './util.js'

export function queryTokens(query) {
  const q = String(query ?? '').normalize('NFKC').toLowerCase()
  const parts = q.split(/[\s,，。.;；:：/\\|()（）【】\[\]{}"'“”‘’!?！？、]+/).filter(Boolean)
  const out = new Set(parts)
  for (const p of parts) {
    if (/[\u4e00-\u9fff]/.test(p) && p.length >= 3) {
      for (let i = 0; i + 2 <= p.length; i += 1) out.add(p.slice(i, i + 2))
    }
  }
  return [...out].filter((t) => t.length >= 2)
}

function tokenOverlap(tokens, text) {
  if (!tokens.length) return 0
  const hay = String(text ?? '').toLowerCase()
  let hit = 0
  for (const t of tokens) if (hay.includes(t)) hit += 1
  return hit / Math.min(tokens.length, 6)
}

export class Router {
  constructor({ store, cognition = null, getConfig, now } = {}) {
    this.store = store
    this.cognition = cognition
    this.getConfig = typeof getConfig === 'function' ? getConfig : () => ({})
    this.now = typeof now === 'function' ? now : () => Date.now()
    this.events = []
  }

  get cfg() {
    const c = this.getConfig() || {}
    const r = c.router || {}
    const cog = c.cognition || {}
    return {
      enabled: r.enabled !== false,
      oneHop: r.oneHop !== false,
      diagnostics: r.diagnostics === true,
      cognitionEnabled: cog.enabled !== false,
    }
  }

  _log(entry) {
    this.events.push({ ...entry, time: iso(this.now()) })
    if (this.events.length > 300) this.events.splice(0, this.events.length - 300)
  }

  /** 规则匹配：router:relevance-boost 规则按 query 关键词命中；返回 {boost, rules:[...]} */
  matchRules(query, { scopes = [], now } = {}) {
    const q = String(query ?? '').normalize('NFKC').toLowerCase()
    const tokens = queryTokens(query)
    let rules = []
    try { rules = this.store.activeRules({ scopes, now }) } catch { rules = [] }
    const matched = []
    for (const rule of rules) {
      const meta = rule.meta || {}
      if (meta.effect !== 'router:relevance-boost') continue
      if (meta.ruleStatus === 'paused' || meta.ruleStatus === 'retired') continue
      const weight = clamp(Number(meta.weight ?? 0.5), 0, 1)
      if (weight <= 0) continue
      const keywords = Array.isArray(meta.keywords) ? meta.keywords.map((k) => String(k).toLowerCase()).filter(Boolean) : []
      let hit = ''
      if (keywords.length) hit = keywords.find((k) => q.includes(k)) || ''
      else {
        const probe = `${rule.title} ${rule.content}`.toLowerCase()
        hit = tokens.find((t) => probe.includes(t)) || ''
      }
      if (!hit) continue
      matched.push({ id: rule.id, title: truncate(rule.title, 60), weight, effect: meta.effect, hit, boost: round(weight * 0.6, 6) })
    }
    matched.sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id))
    const top = matched.slice(0, 3)
    const boost = round(Math.min(0.6, top.reduce((s, r) => s + r.boost, 0)), 6)
    return { boost, rules: top }
  }

  /**
   * 路由检索。入参同 store.search，外加 { context, source, scope, domain, includeSensitive, includeUnverified, limit, validAt }。
   * 返回 { results, trace }；results 为记忆视图数组（每项多 router 字段）。
   */
  search({ query = '', scope, domain, includeSensitive = false, includeUnverified = false, limit = 8, context = {}, source = 'model', now, validAt } = {}) {
    const cfg = this.cfg
    const q = String(query ?? '').trim()
    const lim = Math.max(1, Math.min(20, Number(limit) || 8))
    const ts = now ?? this.now()
    const scopes = Array.isArray(scope) ? scope : (scope ? [scope] : this.store.visibleScopes(context || {}))
    const trace = { enabled: cfg.enabled, query: truncate(q, 200), mode: 'direct', baseCount: 0, oneHop: { enabled: false, entities: [], added: 0 }, rules: [], results: [] }
    if (!q) return { results: [], trace }
    // 直接检索（保留上游全部过滤/有效期/事件语义）
    let base = []
    try {
      base = this.store.search({ query: q, scope, domain, includeSensitive, includeUnverified, limit: Math.min(20, lim * 2), context, source, now: ts, validAt })
    } catch { base = [] }
    base = Array.isArray(base) ? base : []
    trace.baseCount = base.length
    trace.mode = base.length ? 'base' : 'empty'
    // 规则加权
    let ruleInfo = { boost: 0, rules: [] }
    if (cfg.enabled) {
      try { ruleInfo = this.matchRules(q, { scopes, now: ts }) } catch { ruleInfo = { boost: 0, rules: [] } }
    }
    trace.rules = ruleInfo.rules
    const byId = new Map()
    const tokenList = queryTokens(q)
    for (const m of base) {
      const baseScore = Number(m.score) || 0
      const boost = cfg.enabled ? round(ruleInfo.boost * 1, 6) : 0
      const score = round(baseScore + boost, 6)
      const item = { ...m, score, router: { baseScore, score, boost, rule: ruleInfo.rules[0] || null, viaEntity: null, origin: 'base' } }
      byId.set(m.id, item)
      trace.results.push({ id: m.id, title: truncate(m.title, 40), baseScore, boost, score, origin: 'base', rule: ruleInfo.rules[0]?.id || null })
    }
    // 一跳实体扩展：仅在开启且 base 有可解释命中（或 query 命中实体）时补充；绝不下压 base
    let hop = { enabled: false, entities: [], via: [], added: 0 }
    if (cfg.enabled && cfg.oneHop && cfg.cognitionEnabled && this.cognition) {
      const baseIds = base.map((m) => m.id)
      let res = { entities: [], via: [], candidates: [] }
      try { res = this.cognition.oneHop(q, { scopes, baseIds, now: ts }) } catch { res = { entities: [], via: [], candidates: [] } }
      hop.enabled = true
      hop.entities = res.entities || []
      hop.via = (res.via || []).slice(0, 8)
      const space = Math.max(0, lim - byId.size)
      const additions = []
      for (const c of (res.candidates || [])) {
        if (byId.has(c.memoryId)) continue
        if (domain && includeSensitive !== true) {
          // 交由 store.search 统一过滤敏感域；此处只查该记忆是否可见（用单条精确检索成本高，改用 store.read 后的可见性）
        }
        const m = this.store.getMemory(c.memoryId, { now: ts })
        if (!m) continue
        if (m.status !== 'active') continue
        if (domain && m.meta?.domain && m.meta.domain !== domain && m.meta.domain !== 'global') continue
        const sens = m.meta?.sensitivity || 'normal'
        if (sens !== 'normal' && includeSensitive !== true) continue
        const overlap = tokenOverlap(tokenList, `${m.title}\n${m.content}`)
        const baseScore = round(0.25 + 0.5 * overlap, 6)
        const item = {
          ...m, score: baseScore,
          router: { baseScore, score: baseScore, boost: 0, rule: null, viaEntity: c.entity, origin: 'one-hop', predicate: c.predicate },
        }
        additions.push({ item, c })
      }
      additions.sort((a, b) => b.item.score - a.item.score || a.item.id.localeCompare(b.item.id))
      const chosen = additions.slice(0, Math.min(3, Math.max(1, space)))
      for (const { item, c } of chosen) {
        byId.set(item.id, item)
        hop.added += 1
        trace.results.push({ id: item.id, title: truncate(item.title, 40), baseScore: item.score, boost: 0, score: item.score, origin: 'one-hop', viaEntity: c.entity, predicate: c.predicate })
      }
    } else if (!cfg.enabled) {
      trace.mode = 'direct'
    }
    trace.oneHop = { enabled: hop.enabled, entities: hop.entities, via: hop.via, added: hop.added }
    const results = [...byId.values()].sort((a, b) => b.score - a.score || Number(b.confidence || 0) - Number(a.confidence || 0) || String(a.id).localeCompare(String(b.id))).slice(0, lim)
    trace.returned = results.length
    trace.results.sort((a, b) => b.score - a.score)
    this._log({ action: 'search', query: truncate(q, 120), base: trace.baseCount, oneHopAdded: hop.added, returned: results.length, rules: ruleInfo.rules.map((r) => r.id) })
    if (cfg.diagnostics) {
      try {
        this.store.recordEvent('router', {
          query: truncate(q, 200), baseCount: trace.baseCount, oneHopEnabled: hop.enabled, oneHopAdded: hop.added,
          entities: hop.entities.slice(0, 8), rules: ruleInfo.rules.map((r) => ({ id: r.id, hit: r.hit, boost: r.boost })), returned: results.length,
        }, { time: ts })
      } catch { /* diagnostics 记录失败不影响检索 */ }
    }
    return { results, trace }
  }

  /** 诊断一次查询的路由轨迹（不写 search 事件以外的状态；用于 `router diag` / facade.router.diagnose）。 */
  diagnose(query, opts = {}) {
    const { results, trace } = this.search({ ...opts, query, now: opts.now ?? this.now() })
    return {
      query: String(query ?? ''),
      trace,
      results: results.map((m) => ({
        id: m.id, title: truncate(m.title, 60), score: m.score, router: m.router,
      })),
      oneHop: trace.oneHop,
    }
  }

  stats() {
    const cfg = this.cfg
    const rules = (() => { try { return this.store.activeRules({}) } catch { return [] } })().filter((r) => r.meta?.effect === 'router:relevance-boost')
    return {
      enabled: cfg.enabled, oneHop: cfg.oneHop, diagnostics: cfg.diagnostics,
      activeRules: rules.length, rules: rules.map((r) => ({ id: r.id, title: truncate(r.title, 60), weight: Number(r.meta?.weight ?? 0.5), keywords: r.meta?.keywords || [] })),
      recentQueries: this.events.slice(-20).reverse(),
    }
  }
}
