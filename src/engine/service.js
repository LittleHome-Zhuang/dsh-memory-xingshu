import { existsSync, mkdirSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { MemoryError, ERROR_CODES } from './errors.js'
import { normalizeConfig, resolveDataDir } from './config.js'
import { ConfigManager } from './config-manager.js'
import { MemoryStore } from './store.js'
import { MemoryLedger } from './ledger.js'
import { Evolution } from './evolution.js'
import { iso, parseTime, safeLedgerName, truncate } from './util.js'
import { normalizeDomain, normalizeSensitivity, sensitivityForDomain, inferDomain, domainVisible, memoryVisible, DOMAIN_TAG } from './domains.js'
import { normalizeSubject, memorySubject, canonicalFact, SUBJECT_TAG } from './attribution.js'
import { auditPersonaLeak, writeAuditReport } from './audit.js'
import { normalizeValidity, VALIDITY_META_KEYS } from './validity.js'
import { Cognition } from './cognition.js'
import { Router } from './router.js'
import { Reflector } from './reflector.js'
import { Proactive } from './proactive.js'

const DEFAULT_CONTROL = Object.freeze({
  paused: false, fused: false, pausedScopes: [], reason: '', fusedReason: '', pausedAt: null, consecutiveErrors: 0,
})
const HUMAN_SOURCES = new Set(['user', 'command', 'human', 'panel', 'user:approved', 'user:dream-accept'])
const SCOPE_RE = /^(global|workspace:[^:]+|session:[^:]+|[A-Za-z0-9._-]+)(:[^:]+)?$/
const DAY_MS = 86400000
const PANEL_HOST = '127.0.0.1'
const MAX_CHANGES_PER_CYCLE = 50
const THEMATIC_LEDGERS = new Set(['decisions', 'pitfalls', 'facts', 'glossary'])

function isHumanSource(source) {
  return HUMAN_SOURCES.has(String(source ?? ''))
}

function isModelSource(source) {
  const s = String(source ?? '')
  return s === 'model' || s.startsWith('model:')
}

/**
 * 骨架纯函数重排：借鉴 prime 的「人工打分参与排序」——只换顺序，不写 score、
 * 不删记忆、不调模型。useful 上浮、useless 下沉，同档保持进入顺序（fail-open）。
 */
export function rerankBriefingCandidates(candidates, { feedback = true } = {}) {
  if (!Array.isArray(candidates) || candidates.length < 2 || feedback === false) return candidates
  const bucket = (entry) => {
    const stats = entry?.m?.feedbackStats || {}
    const useful = Number(stats.useful) || 0
    const useless = Number(stats.useless) || 0
    const last = String(stats.lastKind || '')
    if (last === 'useless' || useless > useful) return 2
    if (last === 'useful' || useful > 0) return 0
    return 1
  }
  return candidates.slice().sort((a, b) => bucket(a) - bucket(b))
}

function memoryTokens(text) {
  const s = String(text ?? '').toLowerCase().replace(/[\s，。！？、；：,.!?;:『』「」“”"'()\[\]{}]/g, '')
  const out = new Set()
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    if (/[a-z0-9_]/.test(ch)) {
      let token = ''
      while (i < s.length && /[a-z0-9_]/.test(s[i])) token += s[i++]
      if (token.length >= 2) out.add(token)
      i -= 1
    } else if (ch.charCodeAt(0) >= 0x4e00 && ch.charCodeAt(0) <= 0x9fa5) {
      out.add(ch)
      if (i + 1 < s.length && s.charCodeAt(i + 1) >= 0x4e00 && s.charCodeAt(i + 1) <= 0x9fa5) out.add(ch + s[i + 1])
    }
  }
  return out
}

function contradictionSignals(text) {
  return /(不是|并非|其实|错了|搞错|记错|说反了|改成|改为|换成|不再|不要|别再|取消|停用|已经不)/.test(String(text || ''))
}

function looksLikeConflict(a, b) {
  const ta = memoryTokens(`${a.title || ''} ${a.content || ''}`)
  const tb = memoryTokens(`${b.title || ''} ${b.content || ''}`)
  if (!ta.size || !tb.size) return false
  let inter = 0
  for (const t of tb) if (ta.has(t)) inter += 1
  const overlap = inter / Math.max(1, Math.min(ta.size, tb.size))
  const neg = contradictionSignals(b.content) || contradictionSignals(b.title)
    || contradictionSignals(a.content) || contradictionSignals(a.title)
  return neg && overlap >= 0.18
}

function normPath(p) {
  const abs = resolve(String(p))
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

/**
 * 星枢记忆引擎服务：把存储、信任门、审批、星梦、进化、调参和有界账本组合成可被
 * DSH 工具/命令、本地面板以及 dsh-go WebView 共用的唯一后端门面。
 * 引擎层不依赖 DSH 运行时；approvalHandler 由插件层注入（缺失时一律 fail-closed）。
 */
export class MemoryService {
  constructor({ entryConfig = {}, dataDir, now = () => Date.now(), approvalHandler = null, startTimer = true } = {}) {
    const normalized = normalizeConfig(entryConfig ?? {})
    this.dataDir = dataDir || resolveDataDir({ dataDir: entryConfig?.dataDir ?? normalized.dataDir ?? '' })
    this.nowFn = now
    this.approvalHandler = typeof approvalHandler === 'function' ? approvalHandler : null
    this.warnings = []
    this.briefingSeen = new Map()
    this.timer = null
    this.started = false

    this.configManager = new ConfigManager({
      dataDir: this.dataDir,
      entryConfig: normalized,
      now,
      onChange: () => { this.warnings = [...this.warnings, ...(this.configManager.warnings ?? [])]; },
    })
    this.warnings = [...(this.configManager.warnings ?? [])]
    this.store = new MemoryStore({
      dataDir: this.dataDir,
      getConfig: () => this.configManager.get(),
      now,
    })
    this.ledger = new MemoryLedger({ dataDir: this.dataDir })
    this.evolution = new Evolution({
      store: this.store,
      getConfig: () => this.configManager.get(),
      ledger: this.ledger,
      now,
    })
    // 统一引擎层（0.4.0 四引擎）：共享同一 store / 可见性 / 有效期 / 熔断 / 回滚 / 事件留痕。
    this.cognition = new Cognition({ store: this.store, getConfig: () => this.configManager.get(), now })
    this.router = new Router({ store: this.store, cognition: this.cognition, getConfig: () => this.configManager.get(), now })
    this.reflector = new Reflector({ store: this.store, getConfig: () => this.configManager.get(), ledger: this.ledger, now })
    this.proactive = new Proactive({ store: this.store, getConfig: () => this.configManager.get(), reflector: this.reflector, ledger: this.ledger, now })
    this.proactiveTimer = null
    if (startTimer) this.start()
  }

  get config() {
    return this.configManager.get()
  }

  now() {
    return this.nowFn()
  }

  setApprovalHandler(handler) {
    this.approvalHandler = typeof handler === 'function' ? handler : null
  }

  /* -------------------------------------------------------------- lifecycle */

  start() {
    if (this.started) return
    this.started = true
    try {
      this.scan({ trigger: 'startup', now: this.now() })
    } catch (error) {
      this._warn(`启动衰减扫描失败：${error?.message ?? error}`)
    }
    this._rescheduleTimer()
  }

  _rescheduleTimer() {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.proactiveTimer) {
      clearInterval(this.proactiveTimer)
      this.proactiveTimer = null
    }
    if (!this.started || this.store.closed) return
    const minutes = Math.max(1, Number(this.config.decay?.scanIntervalMinutes) || 30)
    this.timer = setInterval(() => {
      try {
        this.scan({ trigger: 'scan', now: this.now() })
      } catch (error) {
        this._warn(`定期衰减扫描失败：${error?.message ?? error}`)
      }
    }, minutes * 60000)
    if (typeof this.timer.unref === 'function') this.timer.unref()
    try {
      if (this.config.proactive?.enabled !== false) {
        const tickMinutes = Math.min(60, Math.max(1, Number(this.config.proactive?.tickMinutes) || 5))
        this.proactiveTimer = setInterval(() => {
          try {
            this.runProactiveTick({ now: this.now() })
          } catch (error) {
            this._warn(`主动引擎周期扫描失败：${error?.message ?? error}`)
          }
        }, tickMinutes * 60000)
        if (typeof this.proactiveTimer.unref === 'function') this.proactiveTimer.unref()
      }
    } catch (error) {
      this._warn(`主动引擎定时器启动失败：${error?.message ?? error}`)
    }
  }

  close() {
    this.started = false
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.proactiveTimer) {
      clearInterval(this.proactiveTimer)
      this.proactiveTimer = null
    }
    try { this.store.close() } catch { /* ignore */ }
  }

  dispose() {
    this.close()
  }

  _warn(message) {
    if (this.warnings.length > 200) this.warnings.shift()
    this.warnings.push(isHumanSource('x') ? String(message) : `${iso(this.now())} ${message}`)
  }

  /* ---------------------------------------------------------------- context */

  _context(context = {}) {
    const cfg = this.config
    const sessionId = context.sessionId ?? context.session?.id ?? null
    const workspaceScope = context.workspaceScope
      || (String(cfg.defaultScope).startsWith('workspace:') ? cfg.defaultScope : 'workspace:default')
    const source = String(context.source ?? context.actor ?? 'model')
    return {
      sessionId: sessionId ? String(sessionId) : null,
      workspaceScope,
      source,
      human: isHumanSource(source),
      model: isModelSource(source),
      agent: context.agent ?? null,
      callId: context.callId ?? null,
      signal: context.signal ?? null,
      originPath: context.originPath ?? context.path ?? context.cwd ?? null,
      now: context.now ?? this.now(),
      quiet: Boolean(context.quiet),
      // 内部抽取器可显式申请「抽完即生效」与「不留存证据」；普通模型工具不会带这两个标记。
      autoAccept: Boolean(context.autoAccept),
      skipEvidence: Boolean(context.skipEvidence),
    }
  }

  _visibleScopes(ctx) {
    return this.store.visibleScopes({ sessionId: ctx.sessionId, workspaceScope: ctx.workspaceScope })
  }

  _isPathTrusted(p) {
    if (!p) return false
    const target = normPath(p)
    const dirs = Array.isArray(this.config.trustDirs) ? this.config.trustDirs : []
    for (const dir of dirs) {
      if (typeof dir !== 'string' || !dir.trim()) continue
      const base = normPath(dir)
      if (target === base || target.startsWith(base.endsWith(sep) ? base : base + sep)) return true
    }
    return false
  }

  _isTrusted(ctx, input = {}) {
    if (ctx.human) return true
    return this._isPathTrusted(input.originPath ?? input.path ?? ctx.originPath)
  }

  _resolveScope(raw, ctx) {
    const value = raw === undefined || raw === null || raw === '' ? 'workspace' : String(raw).trim()
    if (value === 'workspace' || value === 'current') return ctx.workspaceScope
    if (value === 'session') {
      if (!ctx.sessionId) throw new MemoryError(ERROR_CODES.VALIDATION, '缺少会话上下文，无法写入 session scope')
      return `session:${ctx.sessionId}`
    }
    if (value === 'global') return 'global'
    if (!SCOPE_RE.test(value)) throw new MemoryError(ERROR_CODES.VALIDATION, `非法 scope：${value}`)
    return value
  }

  _assertVisibleScope(scope, ctx) {
    if (!this._visibleScopes(ctx).includes(scope)) {
      throw new MemoryError(ERROR_CODES.SCOPE_FORBIDDEN, `当前上下文不可见 scope：${scope}`)
    }
    return scope
  }

  /* ---------------------------------------------------------------- approval */

  async _requestApproval(ctx, { toolName, reason, displayReason }) {
    if (typeof this.approvalHandler !== 'function') {
      throw new MemoryError(ERROR_CODES.APPROVAL_UNAVAILABLE, '审批服务不可用，操作未执行（fail-closed）')
    }
    if (!ctx.agent) {
      throw new MemoryError(ERROR_CODES.APPROVAL_UNAVAILABLE, '缺少可审批的会话上下文，操作未执行')
    }
    let outcome
    try {
      outcome = await this.approvalHandler({
        agent: ctx.agent,
        toolName: toolName || 'xingshu-memory',
        reason: reason || '',
        displayReason: displayReason || undefined,
        signal: ctx.signal ?? undefined,
        callId: ctx.callId ?? undefined,
      })
    } catch (error) {
      throw new MemoryError(ERROR_CODES.APPROVAL_UNAVAILABLE, `审批调用失败：${error?.message ?? error}`)
    }
    if (outcome === 'allowed-once') return { allowed: true, outcome }
    if (outcome === 'rejected') throw new MemoryError(ERROR_CODES.APPROVAL_REJECTED, '审批被拒绝，操作未执行')
    if (outcome === 'cancelled') throw new MemoryError(ERROR_CODES.APPROVAL_CANCELLED, '审批被取消，操作未执行')
    throw new MemoryError(ERROR_CODES.APPROVAL_UNAVAILABLE, `审批不可用（${outcome ?? 'no-result'}），操作未执行`)
  }

  /* --------------------------------------------------------- search / read */

  search({ query, scope, domain, includeSensitive = false, limit = 8, validAt } = {}, context = {}) {
    const ctx = this._context(context)
    const resolvedScope = scope === undefined || scope === null || scope === '' || scope === '*' ? undefined : this._resolveScope(scope, ctx)
    if (resolvedScope) this._assertVisibleScope(resolvedScope, ctx)
    const options = {
      query, scope: resolvedScope, domain, includeSensitive, limit,
      // 人类可以通过命令检索候选/待复核；模型只能把 active 记忆当事实使用。
      includeUnverified: ctx.human,
      source: ctx.source,
      context: { sessionId: ctx.sessionId, workspaceScope: ctx.workspaceScope },
      now: ctx.now,
      // 有效期历史查询：显式目标时刻；只改变生效过滤，不改变 status 可见性（stale 仍不对模型开放）。
      validAt,
    }
    // L2 Router（0.4.0）：FTS/短词检索 → 语义边一跳扩展 → active 规则 router 加权。
    // router.enabled=false 时与 0.3.0 行为完全一致（直通 store.search）。
    try {
      if (this.config.router?.enabled !== false) {
        const scopes = resolvedScope ? [resolvedScope] : this._visibleScopes(ctx)
        const out = this.router.search({ ...options, scopes, source: ctx.source })
        return out.results
      }
    } catch (error) {
      this._warn(`Router 检索失败，已回退直通检索：${error?.message ?? error}`)
    }
    return this.store.search(options)
  }

  read(id, context = {}, options = {}) {
    const ctx = this._context(context)
    // 人类命令可以查看候选/待复核；模型工具只能读取已确认的 active 记忆。
    const actor = ctx.human ? 'human' : 'model'
    return this.store.read(String(id), {
      context: { sessionId: ctx.sessionId, workspaceScope: ctx.workspaceScope },
      actor,
      now: ctx.now,
      countHit: options?.countHit !== false,
    })
  }

  /* -------------------------------------------------------- list (context) */

  listForContext(context = {}, options = {}) {
    const ctx = this._context(context)
    const visible = this._visibleScopes(ctx)
    let scope
    if (options.scope !== undefined && options.scope !== null && options.scope !== '') {
      scope = this._assertVisibleScope(this._resolveScope(options.scope, ctx), ctx)
    }
    const scopes = scope ? undefined : visible
    const rows = this.store.listMemories({ ...options, scope, scopes, now: ctx.now })
    if (options.domain || options.includeSensitive === false) {
      return rows.filter((m) => memoryVisible(m, { domain: options.domain, includeSensitive: options.includeSensitive === true, human: ctx.human }))
    }
    return rows
  }

  listMemories(options = {}) {
    return this.store.listMemories(options)
  }

  getMemory(id) {
    return this.store.getMemory(String(id))
  }

  /* ---------------------------------------------------------------- remember */

  async remember(input = {}, context = {}) {
    const ctx = this._context(context)
    const cfg = this.config
    const source = String(input.source ?? ctx.source ?? 'model')
    const human = isHumanSource(source)
    const model = isModelSource(source)
    const trusted = human || this._isPathTrusted(input.originPath ?? input.path ?? ctx.originPath)

    const redline = input.redline === true || input.locked === true
    const rawTitle = String(input.title ?? '')
    const rawContent = String(input.content ?? '')
    if (Array.from(rawTitle).length > 200) throw new MemoryError(ERROR_CODES.VALIDATION, '标题不能超过 200 个字符')
    if (!rawTitle.trim() && !rawContent.trim()) throw new MemoryError(ERROR_CODES.VALIDATION, '标题与内容至少一项非空')
    const subject = normalizeSubject(input.subject ?? input.meta?.subject ?? 'user', 'user')
    let title = canonicalFact(rawTitle, subject)
    let content = canonicalFact(rawContent, subject)
    if (Array.from(title).length > 200) title = Array.from(title).slice(0, 200).join('')
    const canonicalChanged = title !== rawTitle || content !== rawContent

    const scope = this._resolveScope(input.scope, ctx)
    const visible = this._visibleScopes(ctx)
    if (!visible.includes(scope) && !human) {
      throw new MemoryError(ERROR_CODES.SCOPE_FORBIDDEN, `模型不能写入当前上下文不可见的 scope：${scope}`)
    }

    let finalSource = source
    let approvedByHuman = false

    // 无层级：默认关闭复核（writeGate.requireReview=false），写入直接生效；
    // 仅当显式开启 requireReview 时，模型写入才进候选待复核。
    // 红线记忆（locked/redline）仅人类或可信目录可写。
    if (redline && !human && !trusted) {
      throw new MemoryError(ERROR_CODES.T0_REQUIRES_TRUST, '锁定/红线记忆仅允许人类或可信目录来源写入')
    }
    const requireReview = cfg.writeGate?.requireReview === true
    let status
    if (human || trusted || !requireReview) status = 'active'
    else status = 'candidate'
    const locked = redline
    if (requireReview) {
      // 自动抽取器（capture/pick/import）显式要求直接生效时，跳过 candidate 中间态。
      if (ctx.autoAccept === true && status === 'candidate') status = 'active'
      // capture 不叠信任门：显式指定 status 时直接采用（高置信 active / 低置信 candidate）。
      if (source === 'capture' && ['active', 'candidate'].includes(input.status)) status = input.status
    }

    const domain = normalizeDomain(input.domain ?? input.meta?.domain ?? inferDomain(`${title} ${content}`), 'other')
    const sensitivity = normalizeSensitivity(input.sensitivity ?? input.meta?.sensitivity, sensitivityForDomain(domain))
    // §4.1 自动写入护栏：autoAccept/模型置信度/来源名都不能单独代表用户确认。
    // 自动抽取来源（capture/pick/import）即便申请了 active，遇到否定/冲突、敏感域、主体不清时
    // 也必须退回 candidate，展示最小差异等人工复核；不会让旧记录降级（见下方冲突裁决）。
    let autoGuardReason = ''
    if (requireReview && status === 'active' && !human && (ctx.autoAccept || source === 'capture' || source === 'pick' || source === 'import')) {
      if (contradictionSignals(`${title} ${content}`)) autoGuardReason = '含否定/纠正信号'
      else if (sensitivity === 'sensitive') autoGuardReason = '敏感域'
      else if (subject === 'unknown' || subject === 'assistant') autoGuardReason = '主体不清'
      if (autoGuardReason) status = 'candidate'
    }
    const requestedPersistence = input.persistence ?? input.meta?.persistence
    const persistence = requestedPersistence === 'persistent' ? 'persistent' : 'temporal'
    // 持久记忆不参与衰减/归档：只允许人类显式写入，模型不能借此绕过遗忘曲线。
    if (persistence === 'persistent' && !human) {
      throw new MemoryError(ERROR_CODES.VALIDATION, 'persistent 记忆仅允许人类（面板/命令）写入')
    }
    const meta = {
      ...(input.meta && typeof input.meta === 'object' ? input.meta : {}),
      domain,
      sensitivity,
      subject,
      ...(autoGuardReason ? { autoGuard: { reason: autoGuardReason, demotedTo: 'candidate' } } : {}),
      ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
      ...(approvedByHuman ? { approvedByHuman: true } : {}),
    }
    // 有效期（§4.3）：支持顶层或 meta 传入；非法日期/区间直接拒绝，不静默吞掉。
    const validityInput = { ...meta }
    for (const key of VALIDITY_META_KEYS) if (input[key] !== undefined) validityInput[key] = input[key]
    const validity = normalizeValidity(validityInput)
    if (validity.error) throw new MemoryError(ERROR_CODES.VALIDATION, validity.error)
    for (const key of VALIDITY_META_KEYS) {
      if (validity[key] !== null && validity[key] !== undefined) meta[key] = validity[key]
    }
    // 统一证据入口：自动记录/拾星把 evidence 放在 autoCapture/pick 里，顶层也要有一份。
    // skipEvidence 来自抽取器上下文：用户要求自动提取不再保留证据时，连规范化改写产生的原文也不留。
    if (!ctx.skipEvidence) {
      const nestedEvidence = meta.autoCapture?.evidence ?? meta.pick?.evidence
      if (meta.evidence == null && nestedEvidence != null) meta.evidence = nestedEvidence
      if (canonicalChanged && meta.evidence == null) {
        meta.evidence = truncate(`${rawTitle}\n${rawContent}`, 600)
      }
    }
    const payload = {
      title,
      content,
      redline,
      scope,
      tags: [...new Set([...(Array.isArray(input.tags) ? input.tags : []), DOMAIN_TAG(domain), SUBJECT_TAG(subject)])],
      confidence: input.confidence,
      source: finalSource,
      status,
      locked,
      persistence,
      meta,
    }
    let result
    try {
      result = this.store.createMemory(payload, { now: ctx.now })
    } catch (error) {
      throw error
    }
    // 冲突裁决（无提案）：只有「已生效的新记忆」才能让旧记忆降级。
    // §4.1：candidate 是待复核的提议，不能因为一条未确认的候选就让已确认的旧记录降级。
    if (!result.duplicate) {
      try {
        if (status === 'candidate') {
          // 候选冲突只做标记留痕，旧记忆保持原状态，等人工复核后再裁决。
          const meta = result.memory.meta || {}
          const conflictsWith = [...(Array.isArray(meta.conflictsWith) ? meta.conflictsWith : [])]
          const existing = this.store.listMemories({ scope, limit: 500, now: ctx.now })
            .find((m) => m.id !== result.memory.id && m.status !== 'tombstoned' && !m.locked && looksLikeConflict(m, result.memory))
          if (existing && !conflictsWith.includes(existing.id)) {
            conflictsWith.push(existing.id)
            this.store.revise(result.memory.id, { meta: { conflictsWith } }, { actor: finalSource, now: ctx.now })
          }
        } else {
        const existing = this.store.listMemories({ scope, limit: 500, now: ctx.now })
          .find((m) => m.id !== result.memory.id && m.status !== 'tombstoned' && !m.locked && looksLikeConflict(m, result.memory))
        if (existing) {
          this.store.setStale(existing.id, { actor: finalSource, now: ctx.now, reason: 'superseded by new memory' })
          const meta = result.memory.meta || {}
          const supersedes = Array.isArray(meta.supersedes) ? meta.supersedes : []
          if (!supersedes.includes(existing.id)) supersedes.push(existing.id)
          meta.supersedes = supersedes
          meta.supersededAt = new Date(ctx.now).toISOString()
          this.store.revise(result.memory.id, { meta }, { actor: finalSource, now: ctx.now })
        }
        }
      } catch (error) {
        this._warn(`冲突裁决失败：${error?.message || error}`)
      }
    }
    if (!result.duplicate) {
      this._safeRewrite(scope, { now: ctx.now })
      this._onMemoryChanged(result.memory.id, { reason: 'remember', now: ctx.now })
      if (!ctx.quiet && (model || source === 'model:tool')) {
        this.runEvolution({ trigger: 'tool-write', scope, now: ctx.now })
      }
    }
    return {
      duplicate: result.duplicate,
      memory: result.memory,
      source: finalSource,
      status,
      locked,
      approvedByHuman,
    }
  }

  /* ---------------------------------------------------------------- feedback */

  async feedback(id, { kind, reason = '', query = '' } = {}, context = {}) {
    const ctx = this._context(context)
    const source = ctx.source
    const human = isHumanSource(source)
    const memoryId = String(id)
    if (!['confirmed', 'wrong', 'outdated', 'useful', 'useless'].includes(kind)) {
      throw new MemoryError(ERROR_CODES.VALIDATION, `非法反馈类型：${kind}（允许 confirmed/wrong/outdated/useful/useless）`)
    }
    const row = this.store.getRawRow(memoryId)
    if (!row) throw new MemoryError(ERROR_CODES.NOT_FOUND, `记忆不存在：${memoryId}`)
    if (!human && !this._visibleScopes(ctx).includes(row.scope)) {
      throw new MemoryError(ERROR_CODES.NOT_FOUND, `记忆不存在：${memoryId}`)
    }

    let result
    if (kind === 'confirmed') {
      // 直接确认（无提案、无人审）
      result = { memory: this.store.confirm(memoryId, { actor: human ? 'human' : source, source, sessionId: ctx.sessionId, now: ctx.now }), direct: true }
    } else if (kind === 'useful' || kind === 'useless') {
      result = { memory: this.store.rateUsefulness(memoryId, { kind, actor: human ? 'human' : source, reason, sessionId: ctx.sessionId, query, now: ctx.now }), direct: true }
    } else if (row.locked) {
      // 锁定/红线记忆：人类可负反馈，模型直接拒绝（红线保护）。
      if (!human) throw new MemoryError(ERROR_CODES.LOCKED, '锁定记忆：模型不能负反馈，请先由人类操作')
      result = { memory: this.store.applyNegativeFeedback(memoryId, { kind, actor: 'human', reason, sessionId: ctx.sessionId, source, now: ctx.now, approved: true }), direct: true }
    } else {
      result = { memory: this.store.applyNegativeFeedback(memoryId, { kind, actor: human ? 'human' : source, reason, sessionId: ctx.sessionId, source, now: ctx.now, approved: false }), direct: true }
    }
    this._safeRewrite(row.scope, { now: ctx.now })
    // L4：规则权重自适应（人工确认/useful 正向；wrong/outdated/useless 负向）；负反馈触发画像重算。
    try {
      if (row.kind === 'rule' || this._kindOf(row) === 'rule') {
        this.reflector.applyRuleOutcome(memoryId, { positive: kind === 'confirmed' || kind === 'useful', now: ctx.now })
      }
      if (['wrong', 'outdated', 'useless'].includes(kind) && this.config.cognition?.recomputeOn?.includes('negative-feedback') !== false) {
        this.cognition.recomputeProfile(row.scope, { reason: 'negative-feedback', now: ctx.now })
      }
    } catch (error) {
      this._warn(`反馈后重算失败：${error?.message ?? error}`)
    }
    if (human) this.runEvolution({ trigger: 'human-feedback', scope: row.scope, now: ctx.now })
    return result
  }

  async forget(id, { hard = false, reason = '' } = {}, context = {}) {
    const ctx = this._context(context)
    const human = ctx.human
    const memoryId = String(id)
    const row = this.store.getRawRow(memoryId)
    if (!row) throw new MemoryError(ERROR_CODES.NOT_FOUND, `记忆不存在：${memoryId}`)
    if (!human && !this._visibleScopes(ctx).includes(row.scope)) {
      throw new MemoryError(ERROR_CODES.NOT_FOUND, `记忆不存在：${memoryId}`)
    }
    if (hard) {
      // 硬遗忘（墓碑化）仅人类可执行
      if (!human) throw new MemoryError(ERROR_CODES.TOMBSTONE_HUMAN_ONLY, '硬遗忘（墓碑化）仅人类可执行')
      const memory = this.store.tombstone(memoryId, { actor: 'human', reason: reason || '', now: ctx.now, requireSnapshot: true })
      this._safeRewrite(row.scope, { now: ctx.now })
      this._onMemoryChanged(memoryId, { reason: 'tombstone', now: ctx.now })
      return { memory, hard: true }
    }
    const memory = this.store.archive(memoryId, { actor: human ? 'human' : ctx.model ? 'model' : ctx.source, reason: reason || '', now: ctx.now })
    this._safeRewrite(row.scope, { now: ctx.now })
    this._onMemoryChanged(memoryId, { reason: 'archive', now: ctx.now })
    return { memory, hard: false }
  }

  humanAction(action, id, payload = {}, context = {}) {
    const ctx = this._context(context)
    if (!ctx.human) throw new MemoryError(ERROR_CODES.VALIDATION, '该操作仅人类（面板/命令）可执行')
    const memoryId = String(id)
    const row = this.store.getRawRow(memoryId)
    if (!row) throw new MemoryError(ERROR_CODES.NOT_FOUND, `记忆不存在：${memoryId}`)
    const actor = 'human'
    const now = ctx.now
    let memory
    switch (action) {
      case 'revise': {
        const current = this.store.getMemory(memoryId)
        const revise = { ...payload }
        const subject = normalizeSubject(revise.subject ?? revise.meta?.subject ?? memorySubject(current), 'user')
        if (revise.title !== undefined) revise.title = canonicalFact(String(revise.title), subject)
        if (revise.content !== undefined) revise.content = canonicalFact(String(revise.content), subject)
        revise.meta = { ...(revise.meta && typeof revise.meta === 'object' ? revise.meta : {}), subject }
        memory = this.store.revise(memoryId, revise, { actor, now })
        break
      }
      case 'confirm': {
        memory = this.store.confirm(memoryId, { actor, source: ctx.source, sessionId: ctx.sessionId, now })
        this._safeRewrite(row.scope, { now })
        this._onMemoryChanged(memoryId, { reason: 'confirm', now })
        return memory
      }
      case 'activate': memory = this.store.activate(memoryId, { actor, now }); break
      case 'archive': memory = this.store.archive(memoryId, { actor, now, reason: payload.reason ?? '' }); break
      case 'restore': memory = this.store.restore(memoryId, { actor, now }); break
      case 'stale': memory = this.store.setStale(memoryId, { actor, now, reason: payload.reason ?? '' }); break
      case 'lock': memory = this.store.setLocked(memoryId, true, { actor, now }); break
      case 'unlock': memory = this.store.setLocked(memoryId, false, { actor, now }); break
      case 'tombstone': memory = this.store.tombstone(memoryId, { actor, now, reason: payload.reason ?? '' }); break
      case 'persistent': memory = this.store.setPersistence(memoryId, 'persistent', { actor, now }); break
      case 'temporal': memory = this.store.setPersistence(memoryId, 'temporal', { actor, now }); break
      case 'snapshot-restore': {
        const r = this.store.restoreSnapshot(String(payload.name ?? ''), {
          dryRun: payload.dryRun !== false, actor, now, force: payload.force === true,
        })
        if (r.restored && r.memory?.scope) this._safeRewrite(r.memory.scope, { now })
        return r
      }
      default: throw new MemoryError(ERROR_CODES.VALIDATION, `未知记忆操作：${action}`)
    }
    this._safeRewrite(memory?.scope ?? row.scope, { now })
    if (['revise', 'activate', 'archive', 'restore', 'stale', 'tombstone'].includes(action)) {
      this._onMemoryChanged(memoryId, { reason: action, now })
    }
    return memory
  }

  dream({ scope, action = 'propose', now } = {}, context = {}) {
    const ctx = this._context(context)
    const ts = now ?? ctx.now
    const act = action === undefined || action === null || action === '' ? 'propose' : String(action).toLowerCase()
    if (!['propose', 'reflect', 'all'].includes(act)) {
      throw new MemoryError(ERROR_CODES.VALIDATION, `非法星梦动作：${action}`)
    }
    let resolvedScope
    if (scope !== undefined && scope !== null && scope !== '' && scope !== '*') {
      resolvedScope = this._resolveScope(scope, ctx)
      this._assertVisibleScope(resolvedScope, ctx)
    }
    const visible = this._visibleScopes(ctx)
    let dreamResult = { created: 0, counts: { merge: 0, stale: 0, archive: 0 }, proposals: [] }
    if (act === 'propose' || act === 'all') {
      dreamResult = this.store.dream({ scope: resolvedScope, visibleScopes: visible, now: ts })
    }
    let evolution = null
    if (act === 'reflect' || act === 'all') {
      evolution = this.runEvolution({ trigger: act === 'all' ? 'dream' : 'reflect', scope: resolvedScope, now: ts })
    }
    if (evolution && (evolution.skipped === 'evolution-disabled' || evolution.skipped === 'evolution-paused' || evolution.skipped === 'scope-paused')) {
      evolution.suggestions = this._suggestEvolution(resolvedScope)
    }
    return {
      action: act,
      dream: dreamResult,
      evolution,
      ...(evolution?.suggestions ? { suggestions: evolution.suggestions } : {}),
    }
  }

  _suggestEvolution(scope) {
    const rows = this.store.allRawRows().filter((r) => !scope || r.scope === scope)
    const byStatus = {}
    for (const row of rows) {
      byStatus[row.status] = (byStatus[row.status] || 0) + 1
    }
    return {
      note: '进化已关闭：记忆质量由提取语义判断与反馈闭环保证',
      scope: scope ?? null,
      byStatus,
    }
  }

  /* -------------------------------------------------------------- evolution */

  _controlState() {
    return { ...DEFAULT_CONTROL, ...(this.store.getSetting('evolutionControl', null) ?? {}) }
  }

  _setControl(patch) {
    const next = { ...this._controlState(), ...patch }
    this.store.setSetting('evolutionControl', next)
    return next
  }

  evolutionState() {
    const cfg = this.config
    const control = this._controlState()
    const ev = cfg.evolution ?? {}
    const tuningState = this.store.getSetting('tuningState', null) ?? {}
    return {
      enabled: ev.enabled === true,
      paused: control.paused === true || control.fused === true,
      fused: control.fused === true,
      fusedReason: control.fusedReason || null,
      pausedByUser: control.paused === true,
      pauseReason: control.reason || control.fusedReason || null,
      pausedScopes: Array.isArray(control.pausedScopes) ? [...control.pausedScopes] : [],
      pausedAt: control.pausedAt || null,
      consecutiveErrors: Number(control.consecutiveErrors) || 0,
      tuningEnabled: ev.tuning?.enabled === true,
      tuningPaused: tuningState.paused === true,
      tuningPauseReason: tuningState.pauseReason || null,
      lastTuningRunAt: tuningState.lastRunAt || null,
    }
  }

  pauseEvolution({ scope = null, reason = '' } = {}, context = {}) {
    const ctx = this._context(context)
    const control = this._controlState()
    const now = ctx.now
    if (scope) {
      const sc = String(scope)
      if (!control.pausedScopes.includes(sc)) control.pausedScopes.push(sc)
      this._setControl({ pausedScopes: control.pausedScopes, reason: reason || control.reason, pausedAt: iso(now) })
    } else {
      this._setControl({ paused: true, reason: reason || '人工暂停', pausedAt: iso(now) })
    }
    this.store.recordEvent('evolution', { action: 'pause', scope: scope || null, reason: reason || '' }, { scope: scope || null, time: now })
    return this.evolutionState()
  }

  resumeEvolution({ scope = null } = {}, context = {}) {
    const ctx = this._context(context)
    const control = this._controlState()
    const now = ctx.now
    if (scope) {
      const nextScopes = control.pausedScopes.filter((s) => s !== String(scope))
      this._setControl({ pausedScopes: nextScopes })
    } else {
      this._setControl({
        paused: false, fused: false, fusedReason: '', reason: '', pausedAt: null, consecutiveErrors: 0,
      })
    }
    this.store.recordEvent('evolution', { action: 'resume', scope: scope || null }, { scope: scope || null, time: now })
    return this.evolutionState()
  }

  _recordFuse(reason, now, extra = {}) {
    const control = this._setControl({ fused: true, fusedReason: reason, pausedAt: iso(now) })
    try {
      this.store.recordEvent('evolution', { action: 'fuse', reason, ...extra }, { scope: null, time: now })
    } catch { /* ignore */ }
    return control
  }

  _enforceEvolutionGuard(result, now) {
    const cfg = this.config
    const threshold = Number(cfg.evolution?.tuning?.rollbackRatePause)
    if (result.appliedChanges.length > MAX_CHANGES_PER_CYCLE) {
      this._recordFuse(`单轮自动变更 ${result.appliedChanges.length} 条，超过上限 ${MAX_CHANGES_PER_CYCLE}，已熔断`, now)
      return true
    }
    const windowStart = now - 7 * DAY_MS
    let changes
    try {
      changes = this.store.listEvolutionChanges({ limit: 1000, order: 'desc' })
    } catch { return false }
    const windowChanges = changes.filter((c) => {
      const t = parseTime(c.time)
      return t >= windowStart && t <= now && !['tuning-pause'].includes(c.type)
    })
    const total = windowChanges.length
    const rolled = windowChanges.filter((c) => c.status === 'rolled_back').length
    if (total >= 2 && Number.isFinite(threshold) && rolled / total > threshold) {
      this._recordFuse(`近 7 天自动变更回滚率 ${(rolled / total * 100).toFixed(1)}% 超过阈值 ${(threshold * 100).toFixed(1)}%，已熔断`, now, {
        total, rolled, rate: rolled / total,
      })
      return true
    }
    return false
  }

  // 自动调参已废弃：保留方法签名兼容旧调用，恒返回禁用状态。
  runTuning({ trigger = 'manual' } = {}) {
    return { enabled: false, skipped: 'tuning-removed', applied: [], skippedAdjustments: [], metrics: null, trigger }
  }

  runEvolution({ trigger = 'scan', scope, now, force = false } = {}) {
    const ts = now ?? this.now()
    const cfg = this.config
    const base = { appliedChanges: [], proposals: [], tuning: null, skipped: null, trigger }
    if (cfg.evolution?.enabled !== true) {
      return { ...base, skipped: 'evolution-disabled' }
    }
    const control = this._controlState()
    if (control.paused || control.fused) {
      return { ...base, skipped: 'evolution-paused', control: this.evolutionState() }
    }
    if (scope && Array.isArray(control.pausedScopes) && control.pausedScopes.includes(scope)) {
      return { ...base, skipped: 'scope-paused', control: this.evolutionState() }
    }

    let evoResult
    try {
      const pausedScopes = Array.isArray(control.pausedScopes) ? control.pausedScopes : []
      if (pausedScopes.length > 0 && !scope) {
        const allScopes = [...new Set(this.store.allRawRows().map((r) => r.scope))]
        const runnable = allScopes.filter((s) => !pausedScopes.includes(s))
        if (runnable.length === 0) {
          return { ...base, skipped: 'evolution-paused', control: this.evolutionState() }
        }
        evoResult = { appliedChanges: [], proposals: [], skipped: null }
        for (const sc of runnable) {
          const one = this.evolution.run({ trigger, scope: sc, now: ts })
          evoResult.appliedChanges.push(...one.appliedChanges)
          evoResult.proposals.push(...one.proposals)
          if (one.skipped) evoResult.skipped = one.skipped
        }
      } else {
        evoResult = this.evolution.run({ trigger, scope, now: ts })
      }
    } catch (error) {
      const nextErrors = (Number(control.consecutiveErrors) || 0) + 1
      this._setControl({ consecutiveErrors: nextErrors })
      if (nextErrors >= 3) {
        this._recordFuse(`连续 ${nextErrors} 次进化执行异常：${error?.message ?? error}`, ts, { error: error?.message ?? String(error) })
      }
      try {
        this.store.recordEvent('evolution', { action: 'error', trigger, error: error?.message ?? String(error), consecutiveErrors: nextErrors }, { scope: scope ?? null, time: ts })
      } catch { /* ignore */ }
      return { ...base, skipped: 'error', error: error?.message ?? String(error), control: this.evolutionState() }
    }

    if (Number(control.consecutiveErrors) > 0) this._setControl({ consecutiveErrors: 0 })

    const result = {
      trigger,
      skipped: evoResult.skipped ?? null,
      appliedChanges: evoResult.appliedChanges ?? [],
      proposals: evoResult.proposals ?? [],
      tuning: null,
    }
    const fused = this._enforceEvolutionGuard(result, ts)
    if (fused) result.fused = true
    result.control = this.evolutionState()

    const affected = new Set()
    if (scope) affected.add(scope)
    for (const change of result.appliedChanges) if (change.scope) affected.add(change.scope)
    for (const proposal of result.proposals) if (proposal.scope) affected.add(proposal.scope)
    for (const sc of affected) this._safeRewrite(sc, { now: ts })
    this._reconcileEvolution(result, ts)
    return result
  }

  rollbackChange(changeId, { actor = 'human', now } = {}) {
    const ts = now ?? this.now()
    const change = this.store.getEvolutionChange(String(changeId))
    let result
    if (change.type === 'tuning') {
      throw new MemoryError(ERROR_CODES.INVALID_STATE, '调参已废弃，无对应回滚')
    } else {
      result = this.evolution.rollback(change.id, { actor, now: ts })
    }
    if (change.scope) this._safeRewrite(change.scope, { now: ts })
    // 回滚是 L4 的失败信号之一：重算画像/规则权重。
    try {
      if (change.scope && this.config.cognition?.profile?.enabled !== false) {
        this.cognition.recomputeProfile(change.scope, { reason: 'rollback', now: ts })
      }
      const rollbackId = result?.memory?.id || result?.restored?.id || change.memoryId || null
      if (rollbackId) this._onMemoryChanged(rollbackId, { reason: 'rollback', now: ts })
    } catch (error) { this._warn(`回滚后重算失败：${error?.message ?? error}`) }
    return result
  }

  rollbackChanges(ids = [], { actor = 'human', now } = {}) {
    const results = []
    for (const id of Array.isArray(ids) ? ids : [ids]) {
      try {
        results.push({ id, ok: true, change: this.rollbackChange(id, { actor, now }) })
      } catch (error) {
        results.push({ id, ok: false, error: error?.message ?? String(error), code: error?.code ?? null })
      }
    }
    return {
      total: results.length,
      succeeded: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
    }
  }

  listEvolutionChanges(options = {}) {
    return this.store.listEvolutionChanges(options)
  }

  lineage(options = {}) {
    return this.store.lineage(options)
  }

  /* ------------------------------------------------------- unified engines */

  _rawMeta(row) {
    if (!row) return {}
    if (row.meta && typeof row.meta === 'object') return row.meta
    try { return JSON.parse(row.meta || '{}') || {} } catch { return {} }
  }

  _kindOf(row) {
    const meta = this._rawMeta(row)
    if (meta.kind) return meta.kind
    const m = /记忆类:([a-z]+)/.exec(String(row.tags || ''))
    return m ? m[1] : ''
  }

  /**
   * 统一变更钩子（L3 重算引擎）：记忆被创建/修订/撤回后，增量更新语义边，
   * 重算受影响 scope 的画像，并触发 L4 的来源撤回级联。幂等；失败只告警不影响主流程。
   */
  _onMemoryChanged(memoryId, { reason = 'updated', now } = {}) {
    try {
      if (!this.store || this.store.closed) return
      const ts = now ?? this.now()
      const row = this.store.getRawRow(String(memoryId))
      if (!row) return
      const sc = row.scope
      const removed = ['tombstone', 'archive', 'tombstoned', 'archived'].includes(String(row.status)) || ['tombstone', 'archive'].includes(reason)
      if (this.config.cognition?.enabled !== false) {
        try {
          if (removed) this.cognition.onMemoryChanged(String(memoryId), { reason: 'archived', now: ts })
          else { this.cognition.indexMemory(String(memoryId), { now: ts }); this.cognition.onMemoryChanged(String(memoryId), { reason, now: ts }) }
        } catch (error) { this._warn(`认知重算失败：${error?.message ?? error}`) }
        const recomputeOn = this.config.cognition?.recomputeOn
        const shouldProfile = removed || !Array.isArray(recomputeOn) || recomputeOn.length === 0
          || reason === 'archive' || reason === 'tombstone' || reason === 'remember' || reason === 'revise'
          || reason === 'restore' || recomputeOn.includes(reason)
          || ['merge', 'withdraw', 'negative-feedback', 'supersede'].includes(reason)
        if (shouldProfile && this.config.cognition?.profile?.enabled !== false) {
          try { this.cognition.recomputeProfile(sc, { reason, now: ts }) } catch (error) { this._warn(`画像重算失败：${error?.message ?? error}`) }
        }
      }
      try { this.reflector.onMemoryChanged(String(memoryId), { reason, now: ts }) } catch (error) { this._warn(`反思级联失败：${error?.message ?? error}`) }
    } catch (error) {
      this._warn(`统一变更钩子失败：${error?.message ?? error}`)
    }
  }

  _reconcileEvolution(result, ts) {
    try {
      if (!result || !Array.isArray(result.appliedChanges) || !result.appliedChanges.length) return
      const scopes = new Set()
      for (const change of result.appliedChanges) {
        if (change?.scope) scopes.add(change.scope)
        const type = String(change?.type || '')
        if (type === 'merge' || type === 'archive' || type === 'stale' || type === 'supersede') {
          for (const id of change.affectedIds || change.memoryIds || change.removedIds || []) this._onMemoryChanged(id, { reason: type, now: ts })
          if (change.memoryId) this._onMemoryChanged(change.memoryId, { reason: type, now: ts })
        }
      }
      for (const sc of scopes) {
        try { this.cognition.recomputeProfile(sc, { reason: 'merge', now: ts }) } catch { /* ignore */ }
      }
    } catch (error) {
      this._warn(`进化后重算失败：${error?.message ?? error}`)
    }
  }

  /* -------------------------------------------------- L2/L3/L4/L5 facade */

  routerDiag(query, options = {}, context = {}) {
    const ctx = this._context(context)
    const scope = options.scope ? this._resolveScope(options.scope, ctx) : undefined
    if (scope) this._assertVisibleScope(scope, ctx)
    return this.router.diagnose(query, {
      scope, domain: options.domain, includeSensitive: options.includeSensitive === true,
      includeUnverified: ctx.human, context: { sessionId: ctx.sessionId, workspaceScope: ctx.workspaceScope },
      source: ctx.source, now: ctx.now, limit: options.limit ?? 8,
    })
  }

  cognitionGraph({ root, layer = 'semantic', scope } = {}, context = {}) {
    const ctx = this._context(context)
    const scopes = scope ? [this._assertVisibleScope(this._resolveScope(scope, ctx), ctx)] : this._visibleScopes(ctx)
    return this.cognition.graph({ root, layer, scopes, now: ctx.now })
  }

  profile({ scope, rebuild = false } = {}, context = {}) {
    const ctx = this._context(context)
    const sc = scope ? this._resolveScope(scope, ctx) : ctx.workspaceScope
    this._assertVisibleScope(sc, ctx)
    const cached = !rebuild ? this.cognition.getProfile(sc) : null
    if (cached) return cached
    return this.cognition.recomputeProfile(sc, { reason: rebuild ? 'manual-rebuild' : 'read', now: ctx.now })
  }

  edges({ op = 'list', ...options } = {}, context = {}) {
    const ctx = this._context(context)
    const scopes = options.scope ? [this._assertVisibleScope(this._resolveScope(options.scope, ctx), ctx)] : this._visibleScopes(ctx)
    if (op === 'list') return this.store.listEdges({ ...options, scopes, layer: options.layer, scope: undefined })
    if (op === 'confirm') {
      if (!ctx.human) throw new MemoryError(ERROR_CODES.VALIDATION, '关系确认仅人类（面板/命令）可执行')
      const edge = this.store.getEdge(String(options.id))
      if (!edge) throw new MemoryError(ERROR_CODES.NOT_FOUND, `关系不存在：${options.id}`)
      if (!scopes.includes(edge.scope)) throw new MemoryError(ERROR_CODES.SCOPE_FORBIDDEN, `当前上下文不可见 scope：${edge.scope}`)
      const updated = this.store.upsertEdge({ id: edge.id, scope: edge.scope, fromKind: edge.fromKind, fromId: edge.fromId, predicate: edge.predicate, toKind: edge.toKind, toId: edge.toId, toValue: edge.toValue, confidence: Math.max(Number(edge.confidence) || 0.6, 0.9), status: 'active', sourceRefs: edge.sourceRefs, validFrom: edge.validFrom, validUntil: edge.validUntil, exceptionOf: edge.exceptionOf }, { now: ctx.now })
      this.store.recordEvent('cognition', { action: 'edge-confirmed', edgeId: edge.id, actor: 'human' }, { scope: edge.scope, time: ctx.now })
      return updated
    }
    if (op === 'drop') {
      if (!ctx.human) throw new MemoryError(ERROR_CODES.VALIDATION, '关系删除仅人类（面板/命令）可执行')
      const edge = this.store.getEdge(String(options.id))
      if (!edge) throw new MemoryError(ERROR_CODES.NOT_FOUND, `关系不存在：${options.id}`)
      if (!scopes.includes(edge.scope)) throw new MemoryError(ERROR_CODES.SCOPE_FORBIDDEN, `当前上下文不可见 scope：${edge.scope}`)
      const r = this.store.deleteEdge(edge.id, { now: ctx.now })
      this.store.recordEvent('cognition', { action: 'edge-dropped', edgeId: edge.id, actor: 'human' }, { scope: edge.scope, time: ctx.now })
      return r
    }
    throw new MemoryError(ERROR_CODES.VALIDATION, `未知关系操作：${op}`)
  }

  runReflect({ scope, since, dryRun = false, trigger = 'manual', now, scopes } = {}, context = {}) {
    const ctx = this._context(context)
    const ts = now ?? ctx.now
    let resolvedScope = scope
    let resolvedScopes = scopes
    if (scope) resolvedScope = this._assertVisibleScope(this._resolveScope(scope, ctx), ctx)
    if (!resolvedScopes) resolvedScopes = resolvedScope ? [resolvedScope] : this._visibleScopes(ctx)
    if (trigger === 'manual' && !ctx.human && !dryRun) {
      // 模型可触发（只产 candidate），不直接生效；与自动调度同一证据门。
    }
    const result = this.reflector.run({ scope: resolvedScope, scopes: resolvedScopes, since, dryRun, trigger, now: ts })
    return result
  }

  experiences(options = {}, context = {}) {
    const ctx = this._context(context)
    const scopes = options.scope ? [this._resolveScope(options.scope, ctx)] : this._visibleScopes(ctx)
    return this.reflector.experiences({ scope: options.scope, scopes, includeInactive: options.includeInactive !== false })
  }

  promoteExperience(id, options = {}, context = {}) {
    const ctx = this._context(context)
    if (!ctx.human) throw new MemoryError(ERROR_CODES.VALIDATION, '经验晋升仅人类（面板/命令）可执行')
    const exp = this.store.getMemory(String(id))
    if (!exp) throw new MemoryError(ERROR_CODES.NOT_FOUND, `经验不存在：${id}`)
    if (!this._visibleScopes(ctx).includes(exp.scope)) throw new MemoryError(ERROR_CODES.SCOPE_FORBIDDEN, `当前上下文不可见 scope：${exp.scope}`)
    const result = this.reflector.promoteExperience(String(id), { ...options, actor: 'human', now: ctx.now })
    if (result?.rule?.id) this._onMemoryChanged(result.rule.id, { reason: 'rule-promoted', now: ctx.now })
    return result
  }

  dropExperience(id, options = {}, context = {}) {
    const ctx = this._context(context)
    if (!ctx.human) throw new MemoryError(ERROR_CODES.VALIDATION, '丢弃经验仅人类（面板/命令）可执行')
    const result = this.reflector.dropExperience(String(id), { reason: options.reason || '', actor: 'human', now: ctx.now })
    this.reflector.cascadeFromSource(String(id), { now: ctx.now })
    return result
  }

  rules(options = {}, context = {}) {
    const ctx = this._context(context)
    const scopes = options.scope ? [this._resolveScope(options.scope, ctx)] : this._visibleScopes(ctx)
    return this.reflector.rules({ scope: options.scope, scopes })
  }

  ruleAction(id, action, payload = {}, context = {}) {
    const ctx = this._context(context)
    if (!ctx.human) throw new MemoryError(ERROR_CODES.VALIDATION, '规则启停仅人类（面板/命令）可执行')
    const rule = this.store.getMemory(String(id))
    if (!rule) throw new MemoryError(ERROR_CODES.NOT_FOUND, `规则不存在：${id}`)
    if (!this._visibleScopes(ctx).includes(rule.scope)) throw new MemoryError(ERROR_CODES.SCOPE_FORBIDDEN, `当前上下文不可见 scope：${rule.scope}`)
    const map = { pause: 'suspendRule', resume: 'resumeRule', retire: 'retireRule' }
    if (!map[action]) throw new MemoryError(ERROR_CODES.VALIDATION, `未知规则动作：${action}`)
    return this.reflector[map[action]](String(id), { actor: 'human', now: ctx.now })
  }

  proactiveTick(options = {}, context = {}) {
    const ctx = this._context(context)
    const ts = options.now ?? ctx.now
    const scopes = options.scopes || this._visibleScopes(ctx)
    return this.proactive.tick({ now: ts, scope: options.scope, scopes, event: options.event || null })
  }

  runProactiveTick({ now, scope, scopes, event } = {}) {
    const ts = now ?? this.now()
    let reflect = null
    try { reflect = this.maybeRunScheduledReflect(ts) } catch (error) { this._warn(`定时反思失败：${error?.message ?? error}`) }
    const allScopes = scopes || this.store.listScopes()
    let tick = null
    try { tick = this.proactive.tick({ now: ts, scope, scopes: allScopes, event: event || null }) } catch (error) { this._warn(`主动引擎扫描失败：${error?.message ?? error}`) }
    return { tick, reflect }
  }

  maybeRunScheduledReflect(ts = this.now()) {
    const cfg = this.config.reflector
    if (!cfg || cfg.enabled === false) return null
    if (this.reflector.fuseState({ now: ts }).fused || this.reflector.fuseState({ now: ts }).paused) return null
    const st = this.store.getSetting('reflect:lastRunAt', 0)
    const last = Number(st) || 0
    const sched = cfg.schedule || {}
    const hour = Math.max(0, Math.min(23, Number(sched.hour) || 0))
    const minute = Math.max(0, Math.min(59, Number(sched.minute) || 0))
    const d = new Date(ts)
    const due = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour, minute, 0, 0).getTime()
    if (due > ts) return null
    if (last >= due) return null
    return this.runReflect({ trigger: 'schedule', now: ts, scopes: this.store.listScopes() })
  }

  proactiveStatus(options = {}, context = {}) {
    const ctx = this._context(context)
    const scopes = options.scope ? [this._resolveScope(options.scope, ctx)] : this._visibleScopes(ctx)
    return this.proactive.status({ scopes, now: ctx.now })
  }

  proactiveList(options = {}, context = {}) {
    const ctx = this._context(context)
    const scopes = options.scope ? [this._resolveScope(options.scope, ctx)] : this._visibleScopes(ctx)
    return this.proactive.list({ scopes, status: options.status, now: ctx.now })
  }

  proactiveDeliver(options = {}, context = {}) {
    const ctx = this._context(context)
    const scopes = options.scope ? [this._resolveScope(options.scope, ctx)] : this._visibleScopes(ctx)
    return this.proactive.deliver({ channel: options.channel || 'facade', scopes, sessionId: ctx.sessionId, now: options.now ?? ctx.now })
  }

  proactiveAnswer(id, payload = {}, context = {}) {
    const ctx = this._context(context)
    const item = this.store.getProactiveItem(String(id))
    if (!item) throw new MemoryError(ERROR_CODES.NOT_FOUND, `主动事项不存在：${id}`)
    if (!this._visibleScopes(ctx).includes(item.scope)) throw new MemoryError(ERROR_CODES.NOT_FOUND, `主动事项不存在：${id}`)
    return this.proactive.answer(String(id), { ...payload, now: ctx.now })
  }

  proactiveConfirm(id, context = {}) {
    const ctx = this._context(context)
    if (!ctx.human) throw new MemoryError(ERROR_CODES.VALIDATION, '主动事项确认仅人类可执行')
    const item = this.store.getProactiveItem(String(id))
    if (!item) throw new MemoryError(ERROR_CODES.NOT_FOUND, `主动事项不存在：${id}`)
    if (!this._visibleScopes(ctx).includes(item.scope)) throw new MemoryError(ERROR_CODES.SCOPE_FORBIDDEN, '不可见 scope')
    return this.proactive.confirm(String(id), { now: ctx.now })
  }

  sessionDigest({ scope, max = 3, now } = {}, context = {}) {
    const ctx = this._context(context)
    const scopes = scope ? [this._resolveScope(scope, ctx)] : this._visibleScopes(ctx)
    return this.proactive.sessionDigest({ scopes, now: now ?? ctx.now, max })
  }

  enginesStatus() {
    return {
      router: { enabled: this.config.router?.enabled !== false, oneHop: this.config.router?.oneHop !== false },
      cognition: this.cognition.stats(),
      reflector: this.reflector.status({ now: this.now() }),
      proactive: this.proactive.status({ now: this.now() }),
    }
  }

  /* ------------------------------------------------------------------- scan */

  scan({ trigger = 'scan', now } = {}) {
    const ts = now ?? this.now()
    let decay
    try {
      decay = this.store.decay({ now: ts })
    } catch (error) {
      this._warn(`衰减扫描失败：${error?.message ?? error}`)
      decay = { error: error?.message ?? String(error) }
    }
    let evolution = null
    try {
      evolution = this.runEvolution({ trigger, now: ts })
    } catch (error) {
      this._warn(`衰减扫描中的进化失败：${error?.message ?? error}`)
      evolution = { skipped: 'error', error: error?.message ?? String(error), appliedChanges: [], proposals: [] }
    }
    const scopes = new Set(this.store.allRawRows().filter((r) => r.status !== 'tombstoned').map((r) => r.scope))
    for (const sc of scopes) this._safeRewrite(sc, { now: ts })
    return { decay, evolution, at: iso(ts), trigger }
  }

  /* ----------------------------------------------------------------- status */

  status(context = {}) {
    const cfg = this.config
    const stats = this.store.stats({ now: this.now() })
    return {
      name: '星枢记忆',
      dataDir: this.dataDir,
      defaultScope: cfg.defaultScope,
      visibleScopes: this._visibleScopes(this._context(context)),
      stats,
      evolution: this.evolutionState(),
      tuning: this.store.getSetting('tuningState', null) ?? {},
      ftsEnabled: this.store.ftsEnabled === true,
      ledger: this.listScopeLedgers(),
      warnings: this.warnings.slice(-10),
      engines: (() => { try { return this.enginesStatus() } catch (error) { return { error: error?.message ?? String(error) } } })(),
    }
  }

  stats(options = {}) {
    return this.store.stats(options)
  }

  listEvents(options = {}) {
    return this.store.listEvents(options)
  }

  listSnapshots(options = {}) {
    return this.store.listSnapshots(options)
  }

  /**
   * 从墓碑快照回灌记忆：默认干跑，只报告将恢复的条目；显式 dryRun=false 才写库。
   * 仅人类（命令/面板）可执行，避免模型自行绕过「删除需人类确认」的约束。
   */
  restoreSnapshot(name, { dryRun = true, force = false } = {}, context = {}) {
    const ctx = this._context(context)
    if (!ctx.human) throw new MemoryError(ERROR_CODES.VALIDATION, '快照回灌仅人类（面板/命令）可执行')
    const result = this.store.restoreSnapshot(String(name), {
      dryRun: dryRun !== false, actor: 'human', now: ctx.now, force: force === true,
    })
    if (result.restored && result.memory?.scope) this._safeRewrite(result.memory.scope, { now: ctx.now })
    return result
  }

  /* ---------------------------------------------------------------- doctor */

  memoryDoctor({ limit = 5000 } = {}) {
    const memories = this.store.listMemories({ includeArchived: true, limit })
    const byStatus = {}
    const byKind = {}
    const bySubject = {}
    let noEvidence = 0
    let orphan = 0
    let stale = 0
    let lowR = 0
    let lowConfidence = 0
    for (const m of memories) {
      const st = m.status || 'unknown'
      byStatus[st] = (byStatus[st] || 0) + 1
      const kind = m.meta?.pick?.kind || m.meta?.autoCapture?.kind
        || (m.tags || []).map(String).find((t) => t.startsWith('记忆类:'))?.slice(4)
        || 'other'
      byKind[kind] = (byKind[kind] || 0) + 1
      const subject = m.subject || memorySubject(m)
      bySubject[subject] = (bySubject[subject] || 0) + 1
      const auto = ['capture', 'pick'].includes(m.source)
      if (auto && !m.meta?.evidence) noEvidence += 1
      if (!Number(m.hits) && st === 'active') orphan += 1
      if (st === 'stale') stale += 1
      if (Number(m.R) < 0.5 && st === 'active') lowR += 1
      if (Number(m.confidence) < 0.4 && st !== 'tombstoned') lowConfidence += 1
    }
    const events = this.store.listEvents({ limit: 20000, order: 'desc' })
    const cutoff = Date.now() - 7 * 86400000
    const eventTime = (value) => {
      const n = Number(value)
      return Number.isFinite(n) ? n : Date.parse(value)
    }
    const recent = events.filter((e) => eventTime(e.time) >= cutoff)
    const searchEvents = recent.filter((e) => e.type === 'search')
    const zeroResultSearches = searchEvents.filter((e) => Number(e.data?.resultCount) === 0).length
    const queryCounts = {}
    for (const e of searchEvents) {
      const q = String(e.data?.query ?? '').trim()
      if (!q) continue
      queryCounts[q] = (queryCounts[q] || 0) + 1
    }
    const topQueries = Object.entries(queryCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([query, count]) => ({ query, count }))
    const useful = events.filter((e) => e.type === 'feedback' && e.data?.kind === 'useful').length
    const useless = events.filter((e) => e.type === 'feedback' && e.data?.kind === 'useless').length
    // 零结果查询：过去 7 天搜了但没命中的词，是最直接的记忆缺口。
    const zeroResultQueries = Object.entries(
      searchEvents.filter((e) => Number(e.data?.resultCount) === 0).reduce((acc, e) => {
        const q = String(e.data?.query ?? '').trim()
        if (q) acc[q] = (acc[q] || 0) + 1
        return acc
      }, {}),
    ).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([query, count]) => ({ query, count }))
    // 召回过但从未产生有效反馈的记忆：可能被搜到但没用上，需要复核质量。
    const recalledIds = new Set()
    for (const e of recent.filter((e) => e.type === 'recall')) {
      for (const id of e.data?.memoryIds || []) recalledIds.add(String(id))
    }
    const recalledNeverUsed = memories.filter((m) => {
      if (m.status !== 'active' || !recalledIds.has(m.id)) return false
      const r = m.feedbackStats || {}
      return (Number(r.useful) || 0) === 0 && (Number(r.useless) || 0) === 0
    }).length
    const uselessMoreThanUseful = memories.filter((m) => {
      const r = m.feedbackStats || {}
      return (Number(r.useless) || 0) > (Number(r.useful) || 0)
    }).length
    const neverUsed = memories.filter((m) => {
      const r = m.feedbackStats || {}
      return m.status === 'active' && (Number(r.useful) || 0) === 0 && (Number(r.useless) || 0) === 0
    }).length
    const lowUse = memories.filter((m) => {
      const r = m.feedbackStats || {}
      return (Number(r.useless) || 0) >= 2 && (Number(r.useless) || 0) > (Number(r.useful) || 0)
    }).length
    const exposedCount = memories.filter((m) => m.status === 'active' && (Number(m.recallCount) || 0) > 0).length
    const usedRecently = memories.filter((m) => {
      if (m.status !== 'active' || !(Number(m.useCount) || 0)) return false
      const t = eventTime(m.lastUsedAt)
      return Number.isFinite(t) && t >= cutoff
    }).length
    const bonusActive = memories.filter((m) => {
      if (m.status !== 'active') return false
      const t = eventTime(m.lastUsedAt)
      return (Number(m.useCount) || 0) > 0 && Number.isFinite(t) && t >= cutoff && (Number(m.usageBonusDays) || 0) > 0
    }).length
    const issues = []
    if (noEvidence) issues.push({ code: 'NO_EVIDENCE', count: noEvidence, message: '自动来源记忆缺少证据链' })
    if (orphan) issues.push({ code: 'ORPHAN', count: orphan, message: '活跃记忆从未被召回' })
    if (lowR) issues.push({ code: 'LOW_R', count: lowR, message: '活跃但衰减很低的记忆' })
    if (usedRecently && lowR) {
      const lowRUsed = memories.filter((m) => {
        if (m.status !== 'active' || Number(m.R) >= 0.5) return false
        const t = eventTime(m.lastUsedAt)
        return (Number(m.useCount) || 0) > 0 && Number.isFinite(t) && t >= cutoff
      }).length
      if (lowRUsed) issues.push({ code: 'LOW_R_USED_RECENTLY', count: lowRUsed, message: '衰减很低但近期仍被使用的记忆（待人工复核）' })
    }
    if (zeroResultSearches) issues.push({ code: 'ZERO_RESULT_SEARCH', count: zeroResultSearches, message: '近 7 天零结果检索' })
    if (recalledNeverUsed) issues.push({ code: 'RECALLED_NEVER_USED', count: recalledNeverUsed, message: '近 7 天被召回但从未标记有用/没用的记忆' })
    if (uselessMoreThanUseful) issues.push({ code: 'NEGATIVE_FEEDBACK', count: uselessMoreThanUseful, message: '负反馈多于正反馈的记忆' })
    return {
      total: memories.length,
      byStatus,
      byKind,
      bySubject,
      noEvidence,
      orphan,
      stale,
      lowR,
      lowConfidence,
      recall: {
        searches7d: searchEvents.length,
        zeroResultSearches,
        zeroResultQueries,
        topQueries,
        useful,
        useless,
        neverUsed,
        lowUse,
        recalledNeverUsed,
        uselessMoreThanUseful,
        exposedCount,
        usedRecently,
        bonusActive,
      },
      issues,
      personaLeak: (() => {
        if (this.config.audit?.enabled === false) return null
        try {
          const report = auditPersonaLeak(memories)
          const leakCount = report.hits
          if (leakCount > 0) issues.push({ code: 'PERSONA_LEAK', count: leakCount, message: '疑似混入助手人格/角色设定（只报告，不自动删除）' })
          writeAuditReport(this.dataDir, report)
          return report
        } catch {
          return null
        }
      })(),
      volume: {
        memories: memories.length,
        events: events.length,
        candidate: byStatus.candidate || 0,
        archived: byStatus.archived || 0,
        revisions: memories.reduce((n, m) => n + ((m.meta?.revisions || []).length || 0), 0),
        evidence: memories.filter((m) => m.meta?.evidence).length,
        vaultFiles: (() => {
          try { return this.vault ? this.vault.status().files || 0 : 0 } catch { return 0 }
        })(),
      },
      housekeeping: this.store.getSetting('housekeepingLast', null),
      at: new Date().toISOString(),
    }
  }

  /* --------------------------------------------------------------- briefing */

  _briefingSeenFor(sessionId) {
    const key = String(sessionId || 'default')
    let seen = this.briefingSeen.get(key)
    if (!seen) {
      seen = new Set()
      if (this.briefingSeen.size >= 200) {
        const oldest = this.briefingSeen.keys().next().value
        if (oldest !== undefined) this.briefingSeen.delete(oldest)
      }
      this.briefingSeen.set(key, seen)
    }
    return seen
  }

  /** 压缩/新会话时调用：只清「已注入」状态，不动记忆本身。 */
  resetBriefingSeen(sessionId) {
    if (sessionId == null || sessionId === '') this.briefingSeen.clear()
    else this.briefingSeen.delete(String(sessionId))
  }

  /**
   * 极简常驻骨架：只返回少量最高优先级的已确认事实（标题 + 正文首句）。
   * 不包含证据、候选、待复核或归档记忆。
   */
  briefing({ maxChars = 1200, maxItems = 6, domain, sessionId = '' } = {}) {
    const cfg = this.config.briefing || {}
    if (cfg.enabled === false) return ''
    const limitChars = Math.max(200, Math.min(4000, Number(maxChars ?? cfg.maxChars ?? 1200) || 1200))
    const limitItems = Math.max(1, Math.min(20, Number(maxItems ?? cfg.maxItems ?? 6) || 6))
    // 可选按域聚焦：比如进入工作会话时只看 work，但不暴露敏感域默认值。
    // 显式入参优先；未传时沿用配置 briefing.domain，保证直接调用与系统提示一致。
    const requestedDomain = domain !== undefined ? domain : cfg.domain
    const onlyDomain = requestedDomain && requestedDomain !== 'auto' ? String(requestedDomain) : null
    let memories = []
    try {
      memories = this.store.listMemories({ status: 'active', limit: 5000 })
    } catch { return '' }
    const defaultScope = this.config.defaultScope || 'workspace:default'
    const SENSITIVE = new Set(['family', 'social', 'health', 'finance'])
    const domainOf = (m) => m.meta?.domain || 'other'
    // Reflector 晋升的 "briefing:prefer" 规则：确定性加权，仅改排序不改分数语义（不新增/不删除记忆）。
    let preferRules = []
    try {
      preferRules = this.store.activeRules({ now: this.now() })
        .filter((r) => r.meta?.effect === 'briefing:prefer' && r.meta?.ruleStatus !== 'paused' && r.meta?.ruleStatus !== 'retired' && r.meta?.ruleStatus !== 'suspended')
        .map((r) => {
          const weight = Math.max(0, Math.min(1, Number(r.meta?.weight ?? 0.5) || 0))
          const keywords = Array.isArray(r.meta?.keywords) ? r.meta.keywords.map((k) => String(k).toLowerCase()).filter(Boolean) : []
          return { id: r.id, weight, keywords, probe: `${r.title || ''} ${r.content || ''}`.toLowerCase() }
        })
        .filter((r) => r.weight > 0)
        .sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id))
        .slice(0, 3)
    } catch { preferRules = [] }
    const preferBoost = (m) => {
      if (!preferRules.length) return 0
      const probe = `${m.title || ''} ${m.content || ''}`.toLowerCase()
      let boost = 0
      for (const r of preferRules) {
        const hit = r.keywords.length ? r.keywords.some((k) => probe.includes(k)) : r.probe.split(/\s+/).filter((t) => t.length >= 2).some((t) => probe.includes(t))
        if (hit) boost += r.weight * 0.8
      }
      return Math.min(2.4, boost)
    }
    const candidates = memories
      .filter((m) => m.locked || m.persistence === 'persistent')
      .filter((m) => m.status === 'active')
      .filter((m) => !onlyDomain || domainOf(m) === onlyDomain)
      .filter((m) => m.scope === 'global' || m.scope === defaultScope)
      .filter((m) => !SENSITIVE.has(domainOf(m)))
      .filter((m) => ['user', 'assistant', 'project'].includes(m.subject || 'user'))
      .map((m) => ({ m, score: (m.locked ? 3 : 1) + (Number(m.R) || 0) + Math.min(3, (Number(m.hits) || 0) * 0.2) + (Number(m.verifiedCount) || 0) * 0.5 + preferBoost(m), preferred: preferBoost(m) > 0 }))
      .sort((a, b) => b.score - a.score || String(b.m.updatedAt || '').localeCompare(String(a.m.updatedAt || '')))
    const rr = cfg.rerank || {}
    const ranked = rr.enabled === false
      ? candidates
      : rerankBriefingCandidates(candidates, { feedback: rr.feedback !== false })
    const seen = cfg.dedupe !== false && sessionId ? this._briefingSeenFor(sessionId) : null
    const fresh = seen ? ranked.filter((entry) => !seen.has(entry.m.id)) : ranked
    for (const entry of fresh) seen?.add(entry.m.id)
    const picked = fresh.slice(0, limitItems)
    const lines = []
    let used = 0
    for (const { m } of picked) {
      const first = String(m.content || '').split(/[。！？!?\n]/).map((x) => x.trim()).find(Boolean) || ''
      const line = `- ${String(m.title || '（无标题）').slice(0, 80)}${first ? `：${first.slice(0, 120)}` : ''}`
      if (used + line.length > limitChars) break
      lines.push(line)
      used += line.length + 1
    }
    return lines.length ? `已确认记忆骨架（${lines.length} 条，仅用于了解用户与长期约定）：\n${lines.join('\n')}` : ''
  }

  /* ------------------------------------------------------------ housekeeping */

  housekeeping({ force = false } = {}) {
    const cfg = this.config.housekeeping || {}
    if (cfg.enabled === false && !force) {
      return { enabled: false, skipped: 'disabled', at: new Date().toISOString() }
    }
    const now = this.now()
    const result = {
      enabled: true,
      at: new Date(now).toISOString(),
      evidenceCompacted: 0,
      domainsInferred: 0,
      subjectsInferred: 0,
      evidencePromoted: 0,
      candidatesStaled: 0,
      candidatesArchived: 0,
      auditDeleted: 0,
      scopes: new Set(),
    }
    const compactEvidence = (value) => {
      const text = String(value || '').trim()
      const chars = Array.from(text)
      if (chars.length <= 320) return text
      const sentences = text.split(/(?<=[。！？!?\n])/)
      const keep = sentences.slice(0, 2).join('').trim()
      const out = Array.from(keep || text).slice(0, 300).join('')
      return out.length < keep.length ? `${out}…` : out
    }
    const allMemories = this.store.listMemories({ includeArchived: true, limit: 5000, now })
    for (const m of allMemories) {
      const meta = { ...(m.meta || {}) }
      const tags = new Set(m.tags || [])
      const actions = []
      if (!meta.domain) {
        const domain = inferDomain(`${m.title || ''} ${m.content || ''}`)
        meta.domain = domain
        meta.sensitivity = sensitivityForDomain(domain)
        tags.add(DOMAIN_TAG(domain))
        actions.push('infer-domain')
        result.domainsInferred += 1
      }
      if (!meta.subject) {
        const subject = memorySubject(m)
        meta.subject = subject
        tags.add(SUBJECT_TAG(subject))
        actions.push('infer-subject')
        result.subjectsInferred += 1
      }
      if (meta.evidence == null) {
        const nested = meta.autoCapture?.evidence ?? meta.pick?.evidence
        if (nested != null) {
          meta.evidence = nested
          actions.push('promote-evidence')
          result.evidencePromoted += 1
        }
      }
      if (!actions.length) continue
      try {
        this.store._setFields(m.id, { meta, tags: [...tags] }, { now, event: 'housekeeping', eventData: { action: actions.join(','), scope: m.scope } })
      } catch { /* ignore */ }
    }
    if (cfg.compactEvidence !== false) {
      const memories = allMemories
      for (const m of memories) {
        const evidence = m.meta?.evidence
        if (!evidence) continue
        const next = compactEvidence(evidence)
        if (next === evidence) continue
        const meta = { ...(m.meta || {}), evidence: next }
        try {
          this.store._setFields(m.id, { meta }, { now, event: 'housekeeping', eventData: { action: 'compact-evidence', scope: m.scope } })
          result.evidenceCompacted += 1
          result.scopes.add(m.scope)
        } catch { /* ignore single-memory cleanup failure */ }
      }
    }
    const candidates = this.store.listMemories({ status: 'candidate', limit: 5000, now })
    const staleDays = Math.max(1, Number(cfg.candidateStaleDays) || 30) * 86400000
    const archiveDays = Math.max(2, Number(cfg.candidateArchiveDays) || 90) * 86400000
    for (const m of candidates) {
      if (m.locked || m.status !== 'candidate') continue
      const created = Date.parse(m.createdAt || '') || 0
      const updated = Date.parse(m.updatedAt || '') || 0
      const age = now - (created || updated || now)
      if (age >= archiveDays) {
        this.store._setFields(m.id, { status: 'archived', archivedAt: iso(now) }, {
          now, event: 'housekeeping', eventData: { action: 'candidate-archive', scope: m.scope, ageDays: Math.floor(age / 86400000) },
        })
        result.candidatesArchived += 1
        result.scopes.add(m.scope)
      } else if (age >= staleDays) {
        this.store._setFields(m.id, { status: 'stale' }, {
          now, event: 'housekeeping', eventData: { action: 'candidate-stale', scope: m.scope, ageDays: Math.floor(age / 86400000) },
        })
        result.candidatesStaled += 1
        result.scopes.add(m.scope)
      }
    }
    const auditDays = Math.max(30, Number(cfg.auditDays) || 180)
    const cutoff = now - auditDays * 86400000
    const pruned = this.store.pruneEvents({
      before: cutoff,
      keepTypes: ['proposal', 'evolution', 'state', 'created', 'updated', 'feedback'],
      limitPerType: { search: 500, read: 1000, vault: 500, housekeeping: 200, recall: 500 },
    })
    result.auditDeleted = pruned.deleted
    // 后台整理合并：只生成 merge 提案，交由人类确认，不自动合并记忆。
    if (cfg.consolidate !== false) {
      try {
        const scopes = [...new Set(allMemories.map((m) => m.scope))]
        for (const sc of scopes) {
          try {
            const d = this.store.dream({ scope: sc, visibleScopes: [sc], now, kinds: ['merge'] })
          } catch { /* ignore single-scope consolidation failure */ }
        }
        result.scopes = [...new Set([...result.scopes, ...scopes])]
      } catch (error) {
        this._warn(`后台整理合并失败：${error?.message || error}`)
      }
    }
    result.scopes = [...result.scopes]
    this.store.setSetting('housekeepingLast', result)
    return result
  }

  /* ----------------------------------------------------------------- ledger */

  _safeRewrite(scope, { now } = {}) {
    try {
      return this.rewriteScopeLedger(scope, { now })
    } catch (error) {
      this._warn(`账本重写失败（${scope}）：${error?.message ?? error}`)
      return { ok: false, scope, error: error?.message ?? String(error) }
    }
  }

  rewriteScopeLedger(scope, { now } = {}) {
    const sc = String(scope)
    if (!sc) return { ok: false, scope: sc, error: 'scope 为空' }
    const ts = now ?? this.now()
    const dir = this.ledger.dir
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${safeLedgerName(sc)}.md`)
    const memories = this.store.listMemories({
      scope: sc, includeArchived: true, limit: 5000, now: ts,
    }).filter((m) => m.status !== 'tombstoned')
    const lines = []
    lines.push(`# 星枢记忆 · ${sc}`)
    lines.push('')
    lines.push(`> 由 SQLite 自动重写（${iso(ts)}）；SQLite 是唯一事实源。共 ${memories.length} 条。`)
    lines.push('')
    {
      const list = memories
      lines.push(`## 记忆（${list.length}）`)
      lines.push('')
      for (const m of list) {
        const title = truncate(String(m.title || m.content || '未命名').replace(/\s+/g, ' '), 120)
        const body = truncate(String(m.content || '').replace(/\s+/g, ' '), 400)
        const flags = [m.status, `R=${m.R}`, `置信=${m.confidence}`, `强化=${m.verifiedCount}`, m.locked ? '锁定' : ''].filter(Boolean).join('，')
        const tags = m.tags?.length ? ` [${m.tags.join(', ')}]` : ''
        lines.push(`- [${m.id}] ${title} — ${body}（${flags}）${tags}`)
      }
      lines.push('')
    }
    if (memories.length === 0) {
      lines.push('（暂无记忆）')
      lines.push('')
    }
    const content = lines.join('\n')
    const tmp = `${file}.tmp-${process.pid}`
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, file)
    return {
      ok: true, scope: sc, path: file, bytes: statSync(file).size, entries: memories.length, at: iso(ts),
    }
  }

  listScopeLedgers() {
    const dir = this.ledger.dir
    if (!existsSync(dir)) return []
    const out = []
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.md')) continue
      const base = name.slice(0, -3)
      if (THEMATIC_LEDGERS.has(base)) continue
      const path = join(dir, name)
      const st = statSync(path)
      if (!st.isFile()) continue
      out.push({ name, path, bytes: st.size, updatedAt: iso(st.mtimeMs) })
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  rewriteAllLedgers({ now } = {}) {
    const scopes = [...new Set(this.store.allRawRows().map((r) => r.scope))]
    const results = []
    for (const sc of scopes) results.push(this._safeRewrite(sc, { now }))
    return results
  }

  /* ---------------------------------------------------------------- config */

  updateConfig(patch) {
    const next = this.configManager.patch(patch)
    this._rescheduleTimer()
    return next
  }

  reloadConfig() {
    const next = this.configManager.replace('reload')
    this._rescheduleTimer()
    return next
  }

  listTrustDirs() {
    return [...(this.config.trustDirs ?? [])]
  }

  addTrustDir(dir, context = {}) {
    const ctx = this._context(context)
    if (!ctx.human) throw new MemoryError(ERROR_CODES.VALIDATION, 'trustDirs 仅人类可修改')
    if (typeof dir !== 'string' || !dir.trim()) throw new MemoryError(ERROR_CODES.VALIDATION, '目录路径不能为空')
    const abs = isAbsolute(dir) ? dir : resolve(dir)
    const current = this.listTrustDirs()
    if (current.some((d) => normPath(d) === normPath(abs))) return { added: false, trustDirs: current }
    const next = [...current, abs]
    this.updateConfig({ trustDirs: next })
    return { added: true, trustDirs: next }
  }

  removeTrustDir(dir, context = {}) {
    const ctx = this._context(context)
    if (!ctx.human) throw new MemoryError(ERROR_CODES.VALIDATION, 'trustDirs 仅人类可修改')
    const current = this.listTrustDirs()
    const target = normPath(dir)
    const next = current.filter((d) => normPath(d) !== target && d !== dir)
    if (next.length === current.length) return { removed: false, trustDirs: current }
    this.updateConfig({ trustDirs: next })
    return { removed: true, trustDirs: next }
  }
}

export { PANEL_HOST, humanActionAllowed, isHumanSource }

function humanActionAllowed(source) {
  return isHumanSource(source)
}
