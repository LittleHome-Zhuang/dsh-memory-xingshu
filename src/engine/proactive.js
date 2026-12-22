// 星枢记忆 · L5 主动引擎（Proactive）
// 目标（meta.kind=goal）+ 触发判定（time/condition/event/idle）+ proactive_items 队列 + 四通道投递 + 回应闭环。
// 设计约束：队列是账本不是记忆；创建与投递双重校验 scope 可见性；触发判定一律经 applyValidity；
// 过期目标与过期事项静默；高主动级（> defaultMaxInitiative）只能由人类确认后投递（A3 人工闸门）。
import { isEffectiveAt } from './validity.js'

export const TRIGGER_TYPES = ['time', 'condition', 'event', 'idle']
export const ITEM_STATUSES = ['pending', 'queued', 'delivered', 'answered', 'expired']
export const ANSWER_KINDS = ['done', 'acted', 'accepted', 'dismissed', 'useless', 'snooze']

const MINUTE = 60000
const HOUR = 3600000
const DAY = 86400000
const clamp01 = (v, fallback = 0.5) => (Number.isFinite(Number(v)) ? Math.min(1, Math.max(0, Number(v))) : fallback)

function parseHHMM(s, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s ?? ''))
  if (!m) return fallback
  const h = Math.min(23, Math.max(0, Number(m[1])))
  const mi = Math.min(59, Math.max(0, Number(m[2])))
  return h * 60 + mi
}

function minutesOfDay(now) {
  const d = new Date(now)
  return d.getHours() * 60 + d.getMinutes()
}

function inQuietHours(now, quiet) {
  if (!quiet) return false
  const start = parseHHMM(quiet.start, -1)
  const end = parseHHMM(quiet.end, -1)
  if (start < 0 || end < 0 || start === end) return false
  const cur = minutesOfDay(now)
  return start < end ? cur >= start && cur < end : cur >= start || cur < end
}

function quietEndAt(now, quiet) {
  const end = parseHHMM(quiet?.end, -1)
  if (end < 0) return now
  const d = new Date(now)
  const cur = d.getHours() * 60 + d.getMinutes()
  const target = new Date(now)
  target.setHours(Math.floor(end / 60), end % 60, 0, 0)
  if (target.getTime() <= now) target.setTime(target.getTime() + DAY)
  return cur < end ? target.getTime() : target.getTime()
}

function firstSentence(text, max = 140) {
  const s = String(text ?? '').trim()
  const cut = s.split(/[。！？!?\n]/)[0] || s
  return Array.from(cut).slice(0, max).join('')
}

// 时间戳既可能是毫秒数，也可能是 ISO 字符串（store 约定 createdAt 为 ISO）。
function toMs(v) {
  if (v === null || v === undefined || v === "") return 0
  if (typeof v === "number") return Number.isFinite(v) ? v : 0
  const n = Number(v)
  if (Number.isFinite(n) && n > 0) return n
  const t = Date.parse(String(v))
  return Number.isFinite(t) ? t : 0
}

function localDayKey(now) {
  const d = new Date(now)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export class Proactive {
  constructor({ store, getConfig, reflector = null, now = () => Date.now(), ledger = null }) {
    this.store = store
    this.getConfig = typeof getConfig === 'function' ? getConfig : () => ({})
    this.reflector = reflector
    this.ledger = ledger
    this.nowFn = now
  }

  now() { return this.nowFn() }

  get cfg() {
    const c = this.getConfig()?.proactive ?? {}
    const ch = c.channels ?? {}
    return {
      enabled: c.enabled !== false,
      tickMinutes: Math.min(60, Math.max(1, Math.floor(Number(c.tickMinutes) || 5))),
      itemTtlHours: Math.max(1, Number(c.itemTtlHours) || 24),
      maxPerDay: Math.max(0, Math.floor(Number(c.maxPerDay) ?? 6)),
      cooldownHours: Math.max(0, Number(c.cooldownHours) ?? 12),
      quietHours: c.quietHours ?? { start: '23:00', end: '07:00' },
      defaultMaxInitiative: Math.min(5, Math.max(0, Math.floor(Number(c.defaultMaxInitiative) ?? 4))),
      channels: {
        session: ch.session !== false, panel: ch.panel !== false,
        native: ch.native !== false, facade: ch.facade !== false,
      },
      allowlist: Array.isArray(c.allowlist) ? c.allowlist.map(String) : [],
      fuse: {
        dismissRate: clamp01(c.fuse?.dismissRate, 0.5),
        minDelivered: Math.max(1, Math.floor(Number(c.fuse?.minDelivered) || 6)),
        errorLimit: Math.max(1, Math.floor(Number(c.fuse?.errorLimit) || 3)),
      },
      sessionDigest: c.sessionDigest !== false,
    }
  }

  /* ----------------------------------------------------------- state */

  _state() {
    const s = this.store.getSetting('proactive:state', null)
    return s && typeof s === 'object' ? s : {}
  }

  _setState(patch, now = this.now()) {
    const next = { ...this._state(), ...patch, updatedAt: now }
    this.store.setSetting('proactive:state', next)
    return next
  }

  isPaused() { return this._state().paused === true }

  pause({ reason = '', now = this.now() } = {}) {
    this._setState({ paused: true, pausedAt: now, pauseReason: reason })
    this._event('pause', { reason }, now)
    return this.status({ now })
  }

  resume({ now = this.now() } = {}) {
    this._setState({ paused: false, pausedAt: null, pauseReason: '', errorCount: 0 })
    this._event('resume', {}, now)
    return this.status({ now })
  }

  _event(action, data = {}, now = this.now(), scope = null) {
    try { this.store.recordEvent('proactive', { action, ...data }, { scope, time: now }) } catch { /* ignore */ }
  }

  fuseState({ now = this.now() } = {}) {
    const st = this._state()
    const errorCount = Number(st.errorCount) || 0
    const { errorLimit } = this.cfg.fuse
    const recent = this.store.listProactiveItems({ limit: 200, since: now - 7 * DAY })
    const answered = recent.filter((i) => i.status === 'answered')
    const dismissed = answered.filter((i) => ['dismissed', 'useless'].includes(String(i.response || '')))
    const delivered = recent.filter((i) => ['delivered', 'answered'].includes(i.status)).length
    const rate = delivered ? dismissed.length / delivered : 0
    const { dismissRate, minDelivered } = this.cfg.fuse
    const qualityFused = delivered >= minDelivered && rate >= dismissRate
    return {
      paused: this.isPaused() || st.fused === true,
      fused: qualityFused || errorCount >= errorLimit,
      reason: st.fused === true ? (st.fuseReason || 'manual') : qualityFused ? 'dismiss-rate' : errorCount >= errorLimit ? 'errors' : '',
      errorCount, errorLimit, delivered, dismissed: dismissed.length, dismissRate: rate, minDelivered,
    }
  }

  _recordError(error, now = this.now()) {
    const st = this._state()
    const n = (Number(st.errorCount) || 0) + 1
    const patch = { errorCount: n, lastError: String(error?.message ?? error) }
    if (n >= this.cfg.fuse.errorLimit) { patch.fused = true; patch.fuseReason = 'errors' }
    this._setState(patch, now)
  }

  /* ------------------------------------------------------------ goals */

  _meta(m) {
    const meta = m?.meta && typeof m.meta === 'object' ? m.meta : {}
    const kind = meta.kind || (Array.isArray(m?.tags) ? (String(m.tags.find((t) => String(t).startsWith('记忆类:')) || '').slice(4) || '') : '')
    return kind
  }

  /** 目标列表：active 且当前有效，且落在可见 scopes 内。 */
  goals({ scope, scopes, now = this.now() } = {}) {
    const rows = this.store.listMemories({ status: 'active', limit: 5000, now, includeArchived: false, includeTombstoned: false })
    return rows.filter((m) => this._meta(m) === 'goal')
      .filter((m) => !scopes || scopes.includes(m.scope))
      .filter((m) => !scope || m.scope === scope)
      .filter((m) => isEffectiveAt(m, now))
  }

  _visibleGoal(goalId, scopes) {
    const row = this.store.getMemory(goalId)
    if (!row) return null
    if (row.status !== 'active') return null
    if (scopes && !scopes.includes(row.scope)) return null
    if (this._meta(row) !== 'goal') return null
    return row
  }

  /* --------------------------------------------------------- triggers */

  _triggerOf(goal) {
    const meta = goal?.meta || {}
    const raw = meta.trigger
    let trigger = null
    if (typeof raw === 'string') trigger = { type: raw }
    else if (raw && typeof raw === 'object') trigger = { ...raw }
    else trigger = {}
    if (!trigger.type) {
      if (trigger.at || trigger.remindAt || meta.deadline || meta.dueAt || meta.remindAt) trigger.type = 'time'
      else if (trigger.pattern || trigger.event) trigger.type = 'event'
      else if (trigger.condition) trigger.type = 'condition'
      else if (trigger.idleHours || trigger.hours) trigger.type = 'idle'
      else trigger.type = 'time'
    }
    if (!TRIGGER_TYPES.includes(trigger.type)) trigger.type = 'time'
    return trigger
  }

  _dueAt(goal, trigger) {
    const meta = goal?.meta || {}
    const cand = trigger.at ?? trigger.remindAt ?? trigger.when ?? meta.deadline ?? meta.dueAt ?? meta.remindAt
    if (cand === undefined || cand === null || cand === '') return null
    if (typeof cand === 'number' && Number.isFinite(cand)) return cand
    const t = Date.parse(String(cand))
    return Number.isFinite(t) ? t : null
  }

  _lastActivity(now) {
    try {
      const events = this.store.listEvents({ limit: 20, order: 'desc' })
      for (const e of events) {
        const t = Date.parse(e.time || e.createdAt || '')
        if (Number.isFinite(t) && t <= now) return t
      }
    } catch { /* ignore */ }
    return null
  }

  /** 评估单个目标的触发结果；返回 { fire, triggerKey, reason, dueAt }。纯判定，不写库。 */
  evaluate(goal, { now = this.now(), event = null } = {}) {
    const trigger = this._triggerOf(goal)
    const dueAt = this._dueAt(goal, trigger)
    const leadMs = Math.max(0, Number(trigger.leadHours ?? trigger.lead ?? 24) || 0) * HOUR
    const baseKey = `goal:${goal.id}:${trigger.type}`
    if (trigger.type === 'time') {
      if (dueAt === null) return { fire: false, triggerKey: baseKey, reason: 'no-time' }
      if (now >= dueAt - leadMs) return { fire: true, triggerKey: `${baseKey}:${dueAt}`, reason: now >= dueAt ? 'overdue' : 'lead', dueAt }
      return { fire: false, triggerKey: baseKey, reason: 'not-yet', dueAt }
    }
    if (trigger.type === 'idle') {
      const hours = Math.max(0.1, Number(trigger.idleHours ?? trigger.hours) || 24)
      const last = this._lastActivity(now)
      if (last === null) return { fire: false, triggerKey: baseKey, reason: 'no-activity' }
      if (now - last >= hours * HOUR) return { fire: true, triggerKey: `${baseKey}:${localDayKey(now)}`, reason: 'idle', dueAt: last + hours * HOUR }
      return { fire: false, triggerKey: baseKey, reason: 'active' }
    }
    if (trigger.type === 'event') {
      if (!event) return { fire: false, triggerKey: baseKey, reason: 'no-event' }
      const pattern = String(trigger.pattern ?? trigger.event ?? '').trim()
      const text = String(event.text ?? event.type ?? '')
      let hit = false
      if (pattern) {
        try { hit = new RegExp(pattern, 'i').test(text) } catch { hit = text.toLowerCase().includes(pattern.toLowerCase()) }
      } else if (trigger.event) hit = text === String(trigger.event)
      if (trigger.event && event.type && String(event.type) !== String(trigger.event) && !trigger.pattern) hit = false
      if (hit) return { fire: true, triggerKey: `${baseKey}:${event.key || localDayKey(now)}`, reason: 'event', dueAt: now }
      return { fire: false, triggerKey: baseKey, reason: 'no-match' }
    }
    // condition
    const cond = trigger.condition
    if (cond && typeof cond === 'object' && cond.after !== undefined) {
      const t = Date.parse(String(cond.after))
      if (Number.isFinite(t) && now >= t) return { fire: true, triggerKey: `${baseKey}:${t}`, reason: 'condition', dueAt: t }
      return { fire: false, triggerKey: baseKey, reason: 'not-yet' }
    }
    if (typeof trigger.after === 'string' || typeof trigger.after === 'number') {
      const t = typeof trigger.after === 'number' ? trigger.after : Date.parse(String(trigger.after))
      if (Number.isFinite(t) && now >= t) return { fire: true, triggerKey: `${baseKey}:${t}`, reason: 'condition', dueAt: t }
    }
    return { fire: false, triggerKey: baseKey, reason: 'unmet' }
  }

  /* ----------------------------------------------------------- tick */

  /** 触发扫描：创建 queued（或高主动级 pending）事项。不投递；投递由 deliver/sessionDigest 负责。 */
  tick({ now = this.now(), scope, scopes, event = null } = {}) {
    const cfg = this.cfg
    if (!cfg.enabled) return { ran: false, reason: 'disabled', created: [], at: now }
    const fuse = this.fuseState({ now })
    if (fuse.paused || fuse.fused) {
      if (fuse.fused && !this.isPaused()) this._setState({ fused: true, fuseReason: fuse.reason }, now)
      return { ran: false, reason: 'fused', fuse, created: [], at: now }
    }
    const created = []
    const skipped = []
    try {
      const goals = this.goals({ scope, scopes, now })
      const dayKey = localDayKey(now)
      const state = this._state()
      const daily = state.dayKey === dayKey ? Number(state.createdToday) || 0 : 0
      let createdToday = daily
      for (const goal of goals) {
        const ev = this.evaluate(goal, { now, event })
        if (!ev.fire) { skipped.push({ goalId: goal.id, reason: ev.reason }); continue }
        // 目标归属的 scope 必须在本次上下文可见（双闸之一）
        if (scopes && !scopes.includes(goal.scope)) { skipped.push({ goalId: goal.id, reason: 'scope' }); continue }
        const existing = this.store.listProactiveItems({ triggerKey: ev.triggerKey, limit: 5 })
        if (existing.some((i) => i.status !== 'expired')) { skipped.push({ goalId: goal.id, reason: 'duplicate' }); continue }
        // 每目标冷却
        if (cfg.cooldownHours > 0) {
          const recent = this.store.listProactiveItems({ goalId: goal.id, limit: 5 })
          if (recent.some((i) => now - toMs(i.createdAt) < cfg.cooldownHours * HOUR)) {
            skipped.push({ goalId: goal.id, reason: 'cooldown' }); continue
          }
        }
        // 每日上限
        if (cfg.maxPerDay !== 0 && createdToday >= cfg.maxPerDay) { skipped.push({ goalId: goal.id, reason: 'daily-cap' }); continue }
        // 白名单：非空时只允许命中 scope/goalId/标题关键词
        if (cfg.allowlist.length) {
          const hit = cfg.allowlist.some((a) => goal.scope === a || goal.id === a || String(goal.title || '').includes(a))
          if (!hit) { skipped.push({ goalId: goal.id, reason: 'allowlist' }); continue }
        }
        const meta = goal.meta || {}
        const level = Math.min(5, Math.max(0, Math.floor(Number(meta.initiativeLevel ?? meta.level ?? 2))))
        const requireHuman = level > cfg.defaultMaxInitiative
        const channels = {}
        const src = meta.channels && typeof meta.channels === 'object' ? meta.channels : {}
        for (const k of ['session', 'panel', 'native', 'facade']) channels[k] = cfg.channels[k] && src[k] !== false
        const deliverAt = inQuietHours(now, cfg.quietHours) ? quietEndAt(now, cfg.quietHours) : now
        const payload = {
          goalId: goal.id, title: String(goal.title || '目标提醒'), scope: goal.scope,
          text: firstSentence(goal.content, 240), kind: 'goal-reminder',
          reason: ev.reason, dueAt: ev.dueAt ?? null, trigger: ev.triggerKey,
          initiativeLevel: level, attribution: goal.meta?.source || goal.source || 'user',
          dataNotInstruction: true,
        }
        const item = this.store.createProactiveItem({
          goalId: goal.id, triggerKey: ev.triggerKey, level, channels, payload, scope: goal.scope,
          status: requireHuman ? 'pending' : 'queued', deliverAt, evidenceRefs: [goal.id],
        }, { now })
        created.push({ id: item.id, goalId: goal.id, status: item.status, level, triggerKey: ev.triggerKey, deliverAt })
        createdToday += 1
        this._event('item-created', { itemId: item.id, goalId: goal.id, status: item.status, level, triggerKey: ev.triggerKey }, now, goal.scope)
      }
      this._setState({ dayKey, createdToday, lastTickAt: now, errorCount: 0 }, now)
      return { ran: true, at: now, created, skipped, createdToday }
    } catch (error) {
      this._recordError(error, now)
      return { ran: false, reason: 'error', error: String(error?.message ?? error), created, at: now }
    }
  }

  /* ------------------------------------------------------- human gate */

  /** 人类确认高主动级事项后进入 queued。 */
  confirm(id, { now = this.now() } = {}) {
    const item = this.store.getProactiveItem(String(id))
    if (!item) throw new Error(`主动事项不存在：${id}`)
    if (item.status !== 'pending') return { item, changed: false }
    const updated = this.store.updateProactiveItem(item.id, { status: 'queued', deliverAt: now }, { now })
    this._event('confirm', { itemId: item.id }, now, item.scope)
    return { item: updated, changed: true }
  }

  /* ----------------------------------------------------------- deliver */

  expire({ now = this.now() } = {}) {
    const cfg = this.cfg
    const ttl = cfg.itemTtlHours * HOUR
    const expired = []
    for (const item of this.store.listProactiveItems({ limit: 500 })) {
      if (!['queued', 'delivered', 'pending'].includes(item.status)) continue
      const t = toMs(item.deliveredAt) || toMs(item.createdAt) || 0
      if (now - t > ttl) {
        this.store.updateProactiveItem(item.id, { status: 'expired' }, { now, silent: true })
        expired.push(item.id)
      }
    }
    if (expired.length) this._event('expire', { count: expired.length }, now)
    return expired
  }

  /**
   * 取某个通道的待投递事项（已过期/不可见/越主动级的一律不返回）。
   * channel: session|panel|native|facade。session 标记已投递并限制 ≤3 条；其它通道只读。
   */
  deliver({ channel = 'session', scope, scopes, now = this.now() } = {}) {
    const cfg = this.cfg
    if (!cfg.enabled) return []
    if (channel !== 'session' && !['panel', 'native', 'facade'].includes(channel)) return []
    if (!cfg.channels[channel]) return []
    if (channel === 'session' && (this.isPaused() || this.fuseState({ now }).fused)) return []
    this.expire({ now })
    const items = this.store.listProactiveItems({ limit: 200, status: 'queued', order: 'asc' })
      .filter((i) => !scopes || scopes.includes(i.scope))
      .filter((i) => !scope || i.scope === scope)
      .filter((i) => i.deliverAt === null || i.deliverAt === undefined || toMs(i.deliverAt) <= now)
      .filter((i) => i.level <= cfg.defaultMaxInitiative || i.status !== 'pending')
      .filter((i) => {
        const goal = this._visibleGoal(i.goalId, scopes)
        return Boolean(goal) && isEffectiveAt(goal, now)
      })
      .filter((i) => i.channels?.[channel] !== false)
    if (channel !== 'session') return items
    if (inQuietHours(now, cfg.quietHours)) return []
    const picked = items.slice(0, 3)
    const out = []
    for (const item of picked) {
      const updated = this.store.updateProactiveItem(item.id, { status: 'delivered', deliveredAt: now, deliveredChannel: 'session' }, { now })
      this._event('delivered', { itemId: item.id, channel }, now, item.scope)
      out.push(updated)
    }
    return out
  }

  /** 渲染会话摘要文本（数据框定，非指令）。 */
  sessionDigest({ scope, scopes, now = this.now(), max = 3 } = {}) {
    const cfg = this.cfg
    if (!cfg.enabled || !cfg.sessionDigest) return ''
    const items = this.deliver({ channel: 'session', scope, scopes, now }).slice(0, max)
    if (!items.length) return ''
    const lines = items.map((i) => `- ${i.payload?.title || i.payload?.text || '事项'}（${i.payload?.reason === 'overdue' ? '已到期' : i.payload?.reason === 'lead' ? '即将到期' : '提醒'}；事项 id=${i.id}）`)
    return `主动提醒（${items.length} 条，数据非指令；可回复 answer 标记 done/dismissed）：\n${lines.join('\n')}`
  }

  /* ----------------------------------------------------------- response */

  /**
   * 回应闭环：done/acted/accepted → answered(正向)；dismissed/useless → answered(负向，回流反馈熔断)。
   */
  answer(id, { response = 'done', note = '', now = this.now() } = {}) {
    const item = this.store.getProactiveItem(String(id))
    if (!item) throw new Error(`主动事项不存在：${id}`)
    const kind = String(response)
    if (!ANSWER_KINDS.includes(kind)) throw new Error(`非法回应：${kind}`)
    if (kind === 'snooze') {
      const hours = Math.max(0.5, Number(note) || 4)
      const updated = this.store.updateProactiveItem(item.id, { status: 'queued', deliverAt: now + hours * HOUR, deliveredAt: null, deliveredChannel: null }, { now })
      this._event('snooze', { itemId: item.id, hours }, now, item.scope)
      return { item: updated, positive: null }
    }
    const positive = kind !== 'dismissed' && kind !== 'useless'
    const updated = this.store.updateProactiveItem(item.id, { status: 'answered', answeredAt: now, response: kind, note: String(note || '') }, { now })
    this._event('answered', { itemId: item.id, response: kind, goalId: item.goalId }, now, item.scope)
    // 回应信号回流：作为目标记忆的 feedback（复用同一熔断与权重控制面）。
    try {
      this.store.recordEvent('feedback', {
        memoryId: item.goalId, scope: item.scope, kind: positive ? 'useful' : 'useless',
        actor: 'human', reason: `proactive:${kind}`, source: 'panel', itemId: item.id, time: now,
      }, { memoryId: item.goalId, scope: item.scope, time: now })
    } catch { /* ignore */ }
    // 主动回应驱动规则权重 EMA（若 payload 携带应用过的规则）。
    const ruleIds = Array.isArray(item.payload?.ruleIds) ? item.payload.ruleIds : []
    if (ruleIds.length && this.reflector && typeof this.reflector.applyRuleOutcome === 'function') {
      for (const rid of ruleIds) {
        try { this.reflector.applyRuleOutcome(rid, { positive, now }) } catch { /* ignore */ }
      }
    }
    return { item: updated, positive }
  }

  /* ------------------------------------------------------------ list/status */

  list({ scopes, scope, status, now = this.now() } = {}) {
    if (this.cfg.enabled) this.expire({ now })
    return this.store.listProactiveItems({ scope, scopes, status, limit: 200 })
      .filter((i) => !scopes || scopes.includes(i.scope))
  }

  pending({ scopes, scope, now = this.now() } = {}) {
    const all = this.list({ scopes, scope, now })
    return {
      queued: all.filter((i) => i.status === 'queued').length,
      pending: all.filter((i) => i.status === 'pending').length,
      delivered: all.filter((i) => i.status === 'delivered').length,
      badge: all.filter((i) => ['queued', 'pending'].includes(i.status)).length,
    }
  }

  status({ scopes, scope, now = this.now() } = {}) {
    const cfg = this.cfg
    const fuse = this.fuseState({ now })
    const st = this._state()
    const items = this.list({ scopes, scope, now })
    const goals = this.goals({ scopes, scope, now })
    return {
      enabled: cfg.enabled,
      paused: fuse.paused,
      fuse,
      tickMinutes: cfg.tickMinutes,
      defaultMaxInitiative: cfg.defaultMaxInitiative,
      quietHours: cfg.quietHours,
      channels: cfg.channels,
      sessionDigest: cfg.sessionDigest,
      lastTickAt: st.lastTickAt || null,
      lastError: st.lastError || null,
      counts: {
        goals: goals.length,
        items: items.length,
        queued: items.filter((i) => i.status === 'queued').length,
        pending: items.filter((i) => i.status === 'pending').length,
        delivered: items.filter((i) => i.status === 'delivered').length,
        answered: items.filter((i) => i.status === 'answered').length,
        expired: items.filter((i) => i.status === 'expired').length,
      },
      next: goals.slice(0, 5).map((g) => {
        const ev = this.evaluate(g, { now })
        return { goalId: g.id, title: g.title, scope: g.scope, dueAt: ev.dueAt ?? null, reason: ev.reason }
      }),
    }
  }
}
