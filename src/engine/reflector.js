/**
 * 反思层（WP3）+ 经验/规则晋升（WP4）。
 * - Reflector 只做确定性聚合：绝不自动把经验晋升为规则（autoPromote 只读 false）。
 * - 负反馈熔断：连续 N 条负反馈（reflector.fuse.negativeStreak）后暂停自动反思，需人工 reset。
 * - 经验/规则都是 memories 行：kind=experience / kind=rule，沿用 scope/权限/衰减/账本。
 */
import { clamp, iso, parseTime, round, safeJsonParse, truncate } from './util.js'
import { RULE_EFFECTS } from './store.js'

const NEGATIVE_KINDS = new Set(['wrong', 'outdated', 'useless'])
const EXPERIENCE_TYPES = new Set(['step', 'pitfall', 'decision'])
const RULE_STATUSES = new Set(['active', 'paused', 'retired'])
const SUBJECT_TAG_RE = /^主体:/

export function memoryKind(m) {
  const meta = m?.meta || {}
  if (meta.kind) return meta.kind
  for (const t of (m?.tags || [])) if (String(t).startsWith('记忆类:')) return String(t).slice(4)
  return ''
}

export function experienceEvidence(m) {
  const raw = Array.isArray(m?.meta?.evidence) ? m.meta.evidence : []
  const seen = new Set()
  const out = []
  for (const item of raw) {
    if (item === null || item === undefined || item === '') continue
    const key = typeof item === 'object' ? String(item.sessionId ?? item.memoryId ?? item.id ?? item.turnId ?? JSON.stringify(item)) : String(item)
    if (!key || seen.has(key)) continue
    seen.add(key); out.push(item)
  }
  return out
}

export function evidenceCount(m) {
  return experienceEvidence(m).length
}

export class Reflector {
  constructor({ store, getConfig, now, ledger = null } = {}) {
    this.store = store
    this.getConfig = typeof getConfig === 'function' ? getConfig : () => ({})
    this.now = typeof now === 'function' ? now : () => Date.now()
    this.ledger = ledger
  }

  get cfg() {
    const c = this.getConfig() || {}
    const r = c.reflector || {}
    return {
      enabled: r.enabled !== false,
      schedule: { mode: 'weekly', hour: 23, minute: 30, ...(r.schedule || {}) },
      minIndependentEvidence: Math.max(2, Number(r.minIndependentEvidence ?? 2) || 2),
      autoPromote: false,
      ruleWeightBound: Array.isArray(r.ruleWeightBound) && r.ruleWeightBound.length === 2 ? r.ruleWeightBound : [0, 1],
      fuse: { negativeStreak: Math.max(1, Number(r.fuse?.negativeStreak ?? 3) || 3) },
      ledgers: { pitfalls: true, decisions: true, ...(r.ledgers || {}) },
    }
  }

  _scopes(scope, scopes) {
    if (Array.isArray(scopes) && scopes.length) return [...new Set(scopes)]
    if (typeof scope === 'string' && scope) return [scope]
    return this.store.listScopes()
  }

  /** 连续负反馈熔断状态。 */
  fuseState({ now } = {}) {
    const cfg = this.cfg
    const events = this.store.feedbackEvents({}).filter((e) => NEGATIVE_KINDS.has(e.data?.kind))
    let streak = 0
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (NEGATIVE_KINDS.has(events[i].data?.kind)) streak += 1
      else break
    }
    const fused = streak >= cfg.fuse.negativeStreak
    return { streak, limit: cfg.fuse.negativeStreak, fused, checkedAt: iso(now ?? this.now()) }
  }

  resetFuse({ now } = {}) {
    const ts = now ?? this.now()
    this.store.recordEvent('evolution', { action: 'reflect-fuse-reset', actor: 'human' }, { time: ts })
    return { fused: false, streak: 0, resetAt: iso(ts) }
  }

  experiences({ scope, scopes = null, includeInactive = true } = {}) {
    const out = []
    for (const s of this._scopes(scope, scopes)) {
      const rows = this.store.listMemories({ scope: s, limit: 5000, now: this.now(), includeArchived: false, includeTombstoned: false })
      for (const m of rows) {
        const meta = m.meta || {}
        if (meta.kind === 'experience' || meta.experienceType) {
          if (!includeInactive && m.status !== 'active') continue
          out.push(m)
        }
      }
    }
    return out
  }

  rules({ scope, scopes = null } = {}) {
    const out = []
    for (const s of this._scopes(scope, scopes)) {
      const rows = this.store.listMemories({ scope: s, limit: 5000, now: this.now(), includeArchived: false, includeTombstoned: false })
      for (const m of rows) if (m.meta?.kind === 'rule') out.push(m)
    }
    return out
  }

  /** 从 experience 记忆聚合规则候选（只返回，不落库）。 */
  candidateRules({ scope, scopes = null, now } = {}) {
    const cfg = this.cfg
    const [lo, hi] = cfg.ruleWeightBound
    const out = []
    for (const exp of this.experiences({ scope, scopes, includeInactive: false })) {
      if (exp.status !== 'active') continue
      const meta = exp.meta || {}
      const ev = experienceEvidence(exp)
      if (ev.length < cfg.minIndependentEvidence) continue
      if (meta.ruleId) continue
      const type = meta.experienceType || 'step'
      const suggested = RULE_EFFECTS.includes(meta.suggestedEffect) ? meta.suggestedEffect : (type === 'pitfall' ? 'briefing:prefer' : (type === 'step' ? 'proactive:initiative-cap' : 'router:relevance-boost'))
      const weight = round(clamp(Number(meta.weight ?? 0.5), lo, hi), 4)
      out.push({
        experienceId: exp.id, scope: exp.scope, experienceType: type,
        title: truncate(meta.ruleTitle || (type === 'pitfall' ? `避免：${exp.title}` : `规则：${exp.title}`), 120),
        content: exp.content, evidenceCount: ev.length, evidence: ev.slice(0, 6),
        effect: suggested, weight, keywords: Array.isArray(meta.keywords) ? meta.keywords : [],
        autoPromote: false,
      })
    }
    return out
  }

  /**
   * 执行一次反思（人工 / 周定时 / facade）。dryRun 不写库，仅返回候选。
   */
  run({ scope, scopes = null, since, dryRun = false, trigger = 'manual', now } = {}) {
    const cfg = this.cfg
    const ts = now ?? this.now()
    const time = iso(ts)
    if (!cfg.enabled) return { ran: false, reason: 'disabled', at: time }
    const fuse = this.fuseState({ now: ts })
    if (fuse.fused) return { ran: false, reason: 'fused', fused: true, streak: fuse.streak, limit: fuse.limit, at: time }
    const scopeList = this._scopes(scope, scopes)
    const lastRunRaw = this.store.getSetting('reflect:lastRunAt')
    const lastRunAt = parseTime(typeof lastRunRaw === 'string' ? lastRunRaw : lastRunRaw?.at) || 0
    const sinceMs = parseTime(since) || (since === undefined || since === null || since === '' ? Math.max(lastRunAt, ts - 14 * 86400000) : 0)
    const scopeClause = scopeList.length ? `AND scope IN (${scopeList.map(() => '?').join(',')})` : ''
    // 负反馈事件 → 踩坑候选
    const fbEvents = this.store.feedbackEvents({ sinceMs }).filter((e) => NEGATIVE_KINDS.has(e.data?.kind) && e.memoryId
      && (!scopeList.length || scopeList.includes(e.scope)))
    void scopeClause
    const groups = new Map()
    for (const e of fbEvents) {
      const key = e.memoryId
      if (!groups.has(key)) groups.set(key, { memoryId: key, scope: e.scope, kinds: new Set(), evidence: [], first: e.time, last: e.time })
      const g = groups.get(key)
      g.kinds.add(e.data.kind)
      g.evidence.push({ sessionId: e.data.sessionId || null, time: e.time, kind: e.data.kind, eventId: e.id ?? null, source: 'feedback' })
      g.last = e.time
    }
    const existingExp = this.experiences({ scopes: scopeList })
    const existingBySource = new Set(existingExp.map((m) => m.meta?.sourceMemory).filter(Boolean))
    const existingTitles = new Set(existingExp.map((m) => String(m.title || '').trim()))
    const pitfalls = []
    const created = []
    for (const g of groups.values()) {
      const sessions = new Set(g.evidence.map((ev) => ev.sessionId || `event:${ev.eventId ?? ev.time}`))
      if (sessions.size < cfg.minIndependentEvidence) continue
      const src = this.store.getMemory(g.memoryId, { now: ts })
      if (!src) continue
      if (existingBySource.has(g.memoryId)) continue
      const title = `避坑：${truncate(src.title, 60)}`
      if (existingTitles.has(title)) continue
      const content = `「${truncate(src.title, 60)}」被多次反馈为不可靠（${[...g.kinds].join('/')}，独立证据 ${sessions.size} 次）。再次引用前先核对原记忆：${truncate(src.content, 180)}`
      const candidate = {
        scope: g.scope, memoryId: src.id, title, content,
        evidenceCount: sessions.size, evidence: g.evidence.slice(0, 8), kinds: [...g.kinds], autoPromote: false,
      }
      pitfalls.push(candidate)
      if (!dryRun) {
        const res = this.store.createMemory({
          title, content, scope: g.scope, status: 'candidate', source: 'model',
          tags: ['反思', '避坑', '经验', '记忆类:experience'],
          confidence: 0.6,
          meta: {
            kind: 'experience', experienceType: 'pitfall', sourceMemory: src.id,
            evidence: g.evidence.slice(0, 8), generatedBy: 'reflector', generatedAt: time, suggestedEffect: 'briefing:prefer', weight: 0.5,
          },
        }, { now: ts })
        if (!res.duplicate) created.push({ id: res.memory.id, title, type: 'pitfall' })
        existingTitles.add(title)
      }
    }
    // 决策型经验汇总：active 的 decision 经验进入 decisions 账本（若开启）
    const decisions = existingExp.filter((m) => (m.meta?.experienceType === 'decision') && m.status === 'active')
    const ruleCandidates = this.candidateRules({ scopes: scopeList, now: ts })
    const summary = {
      ran: true, trigger, at: time, since: iso(sinceMs), dryRun: dryRun === true,
      scopes: scopeList, scannedFeedback: fbEvents.length,
      pitfalls, ruleCandidates, decisions: decisions.map((d) => ({ id: d.id, title: truncate(d.title, 80) })),
      created, fused: false,
    }
    if (!dryRun) {
      this.store.setSetting('reflect:lastRunAt', time)
      this.store.setSetting('reflect:lastSummary', {
        at: time, trigger, scopes: scopeList, pitfalls: pitfalls.length, ruleCandidates: ruleCandidates.length, created: created.length,
      })
      this.store.recordEvent('reflect', {
        action: 'run', trigger, scopes: scopeList, pitfalls: pitfalls.length, ruleCandidates: ruleCandidates.length, created: created.map((c) => c.id),
        dryRun: false,
      }, { time: ts })
      if (this.ledger) {
        try {
          if (cfg.ledgers.pitfalls && pitfalls.length) {
            this.ledger.append('pitfalls', pitfalls.map((p) => `- [${time.slice(0, 10)}] ${p.title}：${truncate(p.content, 200)}（证据 ${p.evidenceCount}）`).join('\n'), { now: ts, header: '# 避坑账本（星枢反思自动追加）' })
          }
          if (cfg.ledgers.decisions && decisions.length) {
            this.ledger.append('decisions', decisions.slice(-5).map((d) => `- [${time.slice(0, 10)}] ${truncate(d.title, 80)}：${truncate(d.content, 200)}`).join('\n'), { now: ts, header: '# 决策账本（星枢反思自动追加）' })
          }
        } catch { /* 账本写失败不阻断反思结果 */ }
      }
    }
    return summary
  }

  /**
   * 人工晋升：把有足够独立证据的 experience 变为 kind=rule 的 active 规则。
   * 只允许 human 调用（service 层校验 ctx.human）。autoPromote 永远 false。
   */
  promoteExperience(id, { effect, weight, keywords, title, content, actor = 'human', now } = {}) {
    const cfg = this.cfg
    const ts = now ?? this.now()
    const exp = this.store.getMemory(id, { now: ts })
    if (!exp) throw Object.assign(new Error(`经验不存在：${id}`), { code: 'NOT_FOUND' })
    if (!(exp.meta?.kind === 'experience' || exp.meta?.experienceType)) throw Object.assign(new Error('该记忆不是经验（kind=experience），不能晋升为规则'), { code: 'INVALID_STATE' })
    if (exp.status === 'tombstoned' || exp.status === 'archived') throw Object.assign(new Error('已归档/墓碑的经验不能晋升为规则'), { code: 'INVALID_STATE' })
    const ev = experienceEvidence(exp)
    if (ev.length < cfg.minIndependentEvidence) {
      throw Object.assign(new Error(`独立证据不足：${ev.length}/${cfg.minIndependentEvidence}，不能晋升为规则`), { code: 'EVIDENCE_INSUFFICIENT', details: { have: ev.length, need: cfg.minIndependentEvidence } })
    }
    if (exp.meta?.ruleId) {
      const existing = this.store.getMemory(exp.meta.ruleId, { now: ts })
      if (existing) return { rule: existing, experience: exp, duplicate: true }
    }
    const chosenEffect = effect ?? (RULE_EFFECTS.includes(exp.meta?.suggestedEffect) ? exp.meta.suggestedEffect : 'briefing:prefer')
    if (!RULE_EFFECTS.includes(chosenEffect)) throw Object.assign(new Error(`非法规则 effect：${chosenEffect}（允许 ${RULE_EFFECTS.join(' / ')}）`), { code: 'VALIDATION' })
    const [lo, hi] = cfg.ruleWeightBound
    const w = round(clamp(Number(weight ?? exp.meta?.weight ?? 0.5), Math.max(0, lo), Math.min(1, hi)), 4)
    const ruleTitle = truncate(title || exp.meta?.ruleTitle || `规则：${exp.title}`, 120)
    const ruleContent = truncate(content || exp.content, 2000)
    const res = this.store.createMemory({
      title: ruleTitle, content: ruleContent, scope: exp.scope, status: 'active', source: 'human',
      tags: ['规则', `规则效果:${chosenEffect}`, '记忆类:rule'], confidence: 0.9, locked: false, persistence: 'persistent',
      meta: {
        kind: 'rule', effect: chosenEffect, weight: w, ruleStatus: 'active', keywords: Array.isArray(keywords) ? keywords : (exp.meta?.keywords || []),
        evidence: ev.slice(0, 12), sourceExperience: exp.id, promotedBy: actor, promotedAt: iso(ts), autoPromote: false,
      },
    }, { now: ts, skipDedup: false })
    if (res.duplicate) {
      // 已存在同题规则：不重复建，直接标记经验指向
      return { rule: res.memory, experience: this._markPromoted(exp.id, res.memory.id, ts), duplicate: true }
    }
    const updatedExp = this._markPromoted(exp.id, res.memory.id, ts)
    this.store.recordEvent('reflect', { action: 'promote', experienceId: exp.id, ruleId: res.memory.id, effect: chosenEffect, weight: w, actor }, { scope: exp.scope, time: ts })
    return { rule: res.memory, experience: updatedExp, duplicate: false }
  }

  _markPromoted(expId, ruleId, ts) {
    const exp = this.store.getMemory(expId, { now: ts })
    if (!exp) return null
    const meta = { ...(exp.meta || {}), ruleId, promotedAt: iso(ts), ruleStatus: 'promoted' }
    try {
      const updated = this.store.revise(expId, { meta }, { actor: 'human', now: ts })
      return updated?.memory ?? updated ?? this.store.getMemory(expId, { now: ts })
    } catch {
      this.store._setFields(expId, { meta: JSON.stringify(meta) }, { now: ts, event: 'updated' })
      return this.store.getMemory(expId, { now: ts })
    }
  }

  /** 丢弃经验（归档，保留审计）。 */
  dropExperience(id, { reason = '', actor = 'human', now } = {}) {
    const ts = now ?? this.now()
    const exp = this.store.getMemory(id, { now: ts })
    if (!exp) throw Object.assign(new Error(`经验不存在：${id}`), { code: 'NOT_FOUND' })
    if (!(exp.meta?.kind === 'experience' || exp.meta?.experienceType)) throw Object.assign(new Error('该记忆不是经验'), { code: 'INVALID_STATE' })
    const updated = exp.status === 'archived' ? exp : this.store.archive(id, { actor, now: ts, reason: reason || 'experience-drop' })
    this.store.recordEvent('reflect', { action: 'drop-experience', experienceId: id, actor, reason: reason || '' }, { scope: exp.scope, time: ts })
    return { experience: updated }
  }

  setRuleStatus(id, status, { actor = 'human', now } = {}) {
    if (!RULE_STATUSES.has(status)) throw Object.assign(new Error(`非法规则状态：${status}（允许 ${[...RULE_STATUSES].join('/')}）`), { code: 'VALIDATION' })
    const ts = now ?? this.now()
    const rule = this.store.getMemory(id, { now: ts })
    if (!rule) throw Object.assign(new Error(`规则不存在：${id}`), { code: 'NOT_FOUND' })
    if (rule.meta?.kind !== 'rule') throw Object.assign(new Error('该记忆不是规则（kind=rule）'), { code: 'INVALID_STATE' })
    const meta = { ...(rule.meta || {}), ruleStatus: status, ruleStatusAt: iso(ts), ruleStatusBy: actor }
    let updated
    try { const r = this.store.revise(id, { meta }, { actor, now: ts }); updated = r?.memory ?? r }
    catch { this.store._setFields(id, { meta: JSON.stringify(meta) }, { now: ts, event: 'updated' }); updated = this.store.getMemory(id, { now: ts }) }
    this.store.recordEvent('reflect', { action: `rule-${status}`, ruleId: id, actor }, { scope: rule.scope, time: ts })
    return { rule: updated || this.store.getMemory(id, { now: ts }) }
  }

  suspendRule(id, opts) { return this.setRuleStatus(id, 'paused', opts) }
  resumeRule(id, opts) { return this.setRuleStatus(id, 'active', opts) }
  retireRule(id, opts) { return this.setRuleStatus(id, 'retired', opts) }

  /**
   * 规则权重自适应（有界 EMA）与连续负反馈熔断。
   * 正反馈把权重拉向 1、负反馈拉向 0，步长 alpha；越界则视为负向并累加连续负反馈计数，
   * 达到 reflector.fuse.negativeStreak 时自动 pause 并留痕（可人工 resume）。
   */
  applyRuleOutcome(id, { positive = true, alpha = 0.15, now } = {}) {
    const ts = now ?? this.now()
    const rule = this.store.getMemory(id, { now: ts })
    if (!rule || rule.meta?.kind !== 'rule') return null
    const [lo, hi] = this.cfg.ruleWeightBound
    const old = Math.min(hi, Math.max(lo, Number(rule.meta?.weight ?? 0.5)))
    const target = positive ? hi : lo
    const weight = Math.min(hi, Math.max(lo, Number((old + alpha * (target - old)).toFixed(4))))
    const streak = positive ? 0 : (Number(rule.meta?.negativeStreak) || 0) + 1
    const meta = { ...(rule.meta || {}), weight, negativeStreak: streak, lastOutcomeAt: iso(ts) }
    if (!positive && streak >= this.cfg.fuse.negativeStreak) {
      meta.ruleStatus = 'paused'
      meta.ruleStatusAt = iso(ts)
      meta.ruleStatusBy = 'reflector-fuse'
      meta.pausedReason = `连续 ${streak} 次负反馈`
    }
    try {
      const r = this.store.revise(id, { meta }, { actor: 'reflector', now: ts })
      const updated = r?.memory ?? r
      this.store.recordEvent('reflect', {
        action: !positive && meta.ruleStatus === 'paused' ? 'rule-fuse' : 'rule-weight',
        ruleId: id, weight, previousWeight: old, positive: Boolean(positive), streak, actor: 'reflector',
      }, { scope: rule.scope, time: ts, memoryId: id })
      if (!positive && meta.ruleStatus === 'paused') {
        try { this.store.recordEvent('fuse', { reason: 'rule-negative-streak', ruleId: id, streak }, { scope: rule.scope, time: ts, memoryId: id }) } catch { /* ignore */ }
      }
      return { rule: updated, weight, previousWeight: old, streak, paused: meta.ruleStatus === 'paused' }
    } catch (error) {
      this.store.recordEvent('reflect', { action: 'rule-weight-error', ruleId: id, error: String(error?.message ?? error) }, { scope: rule.scope, time: ts })
      return null
    }
  }

  /**
   * 来源撤回级联：经验被归档/墓碑化后，由它派生的 active rule 若独立证据不足则自动暂停。
   * 返回受影响规则列表；幂等。
   */
  cascadeFromSource(experienceId, { now } = {}) {
    const ts = now ?? this.now()
    const affected = []
    for (const rule of this.rules({})) {
      if (rule.meta?.ruleStatus !== 'active') continue
      if (rule.meta?.sourceExperience !== experienceId) continue
      const meta = { ...(rule.meta || {}), ruleStatus: 'paused', ruleStatusAt: iso(ts), ruleStatusBy: 'cascade', pausedReason: '来源经验已撤回' }
      try {
        const r = this.store.revise(rule.id, { meta }, { actor: 'reflector', now: ts })
        affected.push({ id: rule.id, rule: r?.memory ?? r })
        this.store.recordEvent('reflect', { action: 'rule-cascade-pause', ruleId: rule.id, sourceExperience: experienceId }, { scope: rule.scope, time: ts, memoryId: rule.id })
      } catch { /* ignore */ }
    }
    return affected
  }

  /** 统一变更钩子：由 service 在归档/墓碑/修订后调用。 */
  onMemoryChanged(memoryId, { reason = '', now } = {}) {
    const ts = now ?? this.now()
    try {
      const row = this.store.getRawRow(String(memoryId))
      if (!row) return { pausedRules: [] }
      const kind = memoryKind(row)
      const active = row.status === 'active' || row.status === 'candidate'
      if (kind === 'experience') {
        let m
        try { m = JSON.parse(row.meta || '{}') } catch { m = {} }
        if (!active || (m.validUntil && !(Date.parse(m.validUntil) > ts))) {
          return { pausedRules: this.cascadeFromSource(row.id, { now: ts }) }
        }
      }
    } catch { /* ignore */ }
    return { pausedRules: [] }
  }

  status({ now } = {}) {
    const cfg = this.cfg
    const ts = now ?? this.now()
    const lastRaw = this.store.getSetting('reflect:lastSummary')
    const last = lastRaw && typeof lastRaw === 'object' ? lastRaw : (typeof lastRaw === 'string' ? safeJsonParse(lastRaw, null) : null)
    const exps = this.experiences({})
    const rules = this.rules({})
    return {
      enabled: cfg.enabled, schedule: cfg.schedule, minIndependentEvidence: cfg.minIndependentEvidence, autoPromote: false,
      ledgers: cfg.ledgers, fuse: this.fuseState({ now: ts }),
      lastRun: last, lastRunAt: last?.at ?? null,
      counts: {
        experiences: exps.length, activeExperiences: exps.filter((e) => e.status === 'active').length,
        candidateExperiences: exps.filter((e) => e.status === 'candidate').length,
        rules: rules.length, activeRules: rules.filter((r) => r.meta?.ruleStatus === 'active').length,
        ruleCandidates: this.candidateRules({ now: ts }).length,
      },
    }
  }
}
