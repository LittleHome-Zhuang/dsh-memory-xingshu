/**
 * 对话自动记录（默认关闭，开启后走模型语义判断）。
 *
 * Claude / Mem0 风格，不用任何正则信号闸门：
 *   1. 只认真人输入，攒一轮，turn/end 交给模型；
 *   2. 模型按「未来是否有用」判断并输出四类事实 + ADD/UPDATE/NOOP 仲裁；
 *   3. 命中近重复的旧记忆时，把新旧一起交给模型裁决是更新还是新增；
 *   4. 低置信降级为 candidate 待复核（弱模型补偿）；
 *   5. 连续失败熔断，不设每日配额；来源溯源到原消息 id。
 */

import { inferDomain, sensitivityForDomain } from '../engine/domains.js'
import { canonicalFact } from '../engine/attribution.js'
import { normalizeForHash, parseTime, sha256 } from '../engine/util.js'

export const CAPTURE_SOURCE = 'capture'
export const CAPTURE_TAG = '自动记录'
export const CAPTURE_KINDS = ['user', 'feedback', 'project', 'reference']
const CAPTURE_KIND_TAG = (kind) => `记忆类:${kind}`

const CAPTURE_KIND_ZH = {
  user: '本人/偏好',
  feedback: '纠正/规矩',
  project: '工作/决策',
  reference: '出处/入口',
}

const CAPTURE_HOW = {
  user: '涉及本人身份、偏好、习惯时直接参考，不必重复询问。',
  feedback: '以后同类场景按这条执行，避免重复犯同样的错。',
  project: '当前工作/项目的口径或决策，后续相关任务直接沿用。',
  reference: '需要原文或出处时按这条去查，别凭记忆猜。',
}

const MAX_STORED_CHARS = 1000
const MAX_USER_CHARS = 600
const CONSECUTIVE_FAILURE_LIMIT = 3

function cut(text, max) {
  const chars = Array.from(String(text ?? ''))
  if (chars.length <= max) return chars.join('')
  return `${chars.slice(0, Math.max(0, max - 1)).join('')}…`
}

export function extractText(content) {
  if (!content) return ''
  if (typeof content === 'string') return content.trim()
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && (part.type === 'text' || typeof part.text === 'string'))
      .map((part) => String(part.text || ''))
      .join('\n')
      .trim()
  }
  if (typeof content.text === 'string') return content.text.trim()
  return ''
}

export function redactSecrets(text) {
  return String(text ?? '')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[已隐藏密钥]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[已隐藏令牌]')
    .replace(/((?:api[_-]?key|access[_-]?token|password|passwd|secret|token)\s*[:=]\s*)[^\s,;，；。]{6,}/gi, '$1[已隐藏]')
}

export function cleanCaptureFact(text) {
  let out = redactSecrets(text)
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
  for (let i = 0; i < 3; i += 1) {
    out = out.replace(/^(?:那个|然后|就是说|所以|嗯|好的|收到|记住|别忘了|记一下|要记得|请)?(?:[：:，,。！！\s]+)?/, '')
  }
  out = out
    .replace(/以后都/g, '以后')
    .replace(/以后就/g, '以后')
    .replace(/从现在起/g, '以后')
    .replace(/每次都要/g, '每次')
    .replace(/别再/g, '不要')
    .trim()
  return cut(canonicalFact(out, 'user'), MAX_USER_CHARS)
}

export function buildCapturePayload({ user, assistant = '', includeAssistant = false }) {
  const userText = cleanCaptureFact(user)
  const assistantText = includeAssistant ? cut(redactSecrets(assistant), 300) : ''
  const core = assistantText ? `${userText}（助手：${assistantText}）` : userText
  const firstLine = core.split(/[。！？!?\n]/).map((line) => line.trim()).find(Boolean) || core || '对话摘录'
  let title = `自动记录：${cut(firstLine, 48)}`
  if (Array.from(title).length > 200) title = cut(title, 200)
  return { title, content: cut(core, MAX_STORED_CHARS), domain: inferDomain(user) }
}

function factTokens(text) {
  const s = String(text ?? '').toLowerCase().replace(/[\s，。！？、；：,.!?;:『』「」“”"'()\[\]{}]/g, '')
  const out = new Set()
  const chars = Array.from(s)
  for (let i = 0; i < chars.length; i += 1) {
    const c = chars[i]
    if (/[a-z0-9_]/.test(c)) {
      let token = ''
      while (i < chars.length && /[a-z0-9_]/.test(chars[i])) token += chars[i++]
      if (token.length >= 2) out.add(token)
      i -= 1
    } else if (/[\u4e00-\u9fa5]/.test(c)) {
      if (i + 1 < chars.length && /[\u4e00-\u9fa5]/.test(chars[i + 1])) out.add(c + chars[i + 1])
      out.add(c)
    }
  }
  return out
}

function nearDuplicate(memory, text) {
  const a = factTokens(`${memory.title || ''} ${memory.content || ''}`)
  const b = factTokens(text)
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const t of b) if (a.has(t)) inter += 1
  const containment = inter / Math.min(a.size, b.size)
  const union = new Set([...a, ...b]).size
  const jaccard = inter / Math.max(1, union)
  return Math.max(containment, jaccard)
}

export function findNearDuplicate(service, { scope = '', text = '', threshold = 0.82 } = {}) {
  if (!text) return null
  const list = []
  for (const status of ['active', 'candidate']) {
    try { list.push(...service.listMemories({ scope: scope || undefined, status, limit: 800 })) } catch { /* ignore */ }
  }
  let best = null
  let bestScore = 0
  for (const m of list) {
    if (!m) continue
    const score = nearDuplicate(m, text)
    if (score > bestScore) { bestScore = score; best = m }
  }
  return bestScore >= threshold ? { memory: best, score: bestScore } : null
}

function contentHashOf(title, content) {
  return sha256(`${normalizeForHash(title)}\u0000${normalizeForHash(content)}`)
}

/**
 * 幂等键（§4.4）：用「稳定来源事件标识 + 抽取项」生成，绝不使用时间戳当唯一键。
 * 相同来源消息/同一天同一会话的同一抽取项，重复拾星或重放时得到同一个 key。
 * sourceKey 例子：capture 的 sourceMessageIds.join(',')；pick 的 `sourceSession|day`。
 */
export function makeIdempotencyKey(sourceType, sourceKey, kind, title, content) {
  const parts = [sourceType, sourceKey || '', kind || '', normalizeForHash(title || ''), normalizeForHash(content || '')]
  return sha256(parts.join('\u0000'))
}

/**
 * 查已落库的幂等键（§4.4），跨 active/candidate/archived 都算「已提取过」。
 * 命中返回已有记忆，避免重复拾星/重复导入造成同一来源多份证据。
 */
export function findByIdempotencyKey(service, { scope = '', key = '' } = {}) {
  if (!key) return null
  let list = []
  try {
    list = service.listMemories({ scope: scope || undefined, includeArchived: true, limit: 500 })
  } catch { return null }
  for (const m of list) {
    if (m?.meta?.idempotencyKey === key || m?.meta?.autoCapture?.idempotencyKey === key || m?.meta?.pick?.idempotencyKey === key || m?.meta?.document?.idempotencyKey === key) return m
  }
  return null
}

function findCooldownDuplicate(service, { scope = '', title = '', content = '', now = 0 } = {}) {
  const hash = contentHashOf(title, content)
  const text = `${title} ${content}`
  let list = []
  try {
    list = service.listMemories({ scope: scope || undefined, includeArchived: true, includeTombstoned: true, limit: 500 })
  } catch { return null }
  let best = null
  let bestScore = 0
  for (const m of list) {
    if (!m) continue
    const ts = Math.max(parseTime(m.createdAt), parseTime(m.updatedAt), parseTime(m.tombstonedAt))
    if (now && ts && now - ts > 24 * 60 * 60 * 1000) continue
    const sameHash = m.contentHash === hash
    const score = sameHash ? 1 : nearDuplicate(m, text)
    if (score < 0.9) continue
    if (score > bestScore) { bestScore = score; best = m }
    if (sameHash) break
  }
  return best ? { memory: best, score: bestScore } : null
}

/** 单点门槛：唯一决定是否交给模型的地方（短纠正也有极低门槛）。 */
export function shouldAttemptCapture(text, cfg) {
  const minChars = Math.max(1, Number(cfg.modelMinChars) || 8)
  const shortChars = Math.max(1, Number(cfg.shortCorrectionChars) || 2)
  const len = Array.from(String(text ?? '')).length
  const isCorrection = /(不是|并非|改成|改为|换成|不再|别再|不要|其实|记错|搞错|说反|纠正)/.test(String(text ?? ''))
  return len >= (isCorrection ? Math.min(minChars, shortChars) : minChars)
}

/** 连续失败熔断：取代每日配额；成功一次清零。 */
function circuitOpen(service, cfg, sid) {
  const limit = Math.max(1, Number(cfg.consecutiveFailureLimit) || CONSECUTIVE_FAILURE_LIMIT)
  const state = service.store.getSetting('autoCaptureCircuit', {}) || {}
  return Number(state[sid] || 0) >= limit
}
function recordOutcome(service, sid, ok) {
  const state = service.store.getSetting('autoCaptureCircuit', {}) || {}
  state[sid] = ok ? 0 : Number(state[sid] || 0) + 1
  service.store.setSetting('autoCaptureCircuit', state)
}

/** Mem0 式仲裁：新旧一起交给模型判 ADD / UPDATE / NOOP。 */
function buildArbitrationPrompt({ fact, type, existing }) {
  const existingBlock = existing
    ? `既有记忆（id=${existing.id}）：\n标题：${existing.title}\n内容：${existing.content}`
    : '（没有相近的既有记忆）'
  return [
    '你在维护一位用户的长期记忆。下面有一条新事实，以及一条可能相关的既有记忆。请判断如何处理。',
    '- 说的是同一件事、只是表述不同 → NOOP（重复，不要记）。',
    '- 新事实修正/替换了旧记忆（换工作、改偏好、否定旧说法）→ UPDATE，输出更新后的完整内容。',
    '- 新事实是补充、或完全不同的事 → ADD，作为新记忆。',
    '只输出一个 JSON：{"decision":"ADD|UPDATE|NOOP","content":"更新或新增后的完整事实正文（NOOP 可为空）"}',
    '不要解释、不要 Markdown 代码块。内容以「用户」为主语，脱离上下文仍成立。',
    `新事实（type=${type}）：${fact}`,
    existingBlock,
  ].join('\n')
}

/** 仲裁通道：失败 fail-closed 返回 null（调用方保守按 ADD）。 */
async function arbitrate({ judge, fact, type, existing }) {
  if (!existing || typeof judge !== 'function') return { decision: 'ADD' }
  try {
    const text = await judge({ arbitration: buildArbitrationPrompt({ fact, type, existing }) })
    if (typeof text !== 'string') return null
    const m = /\{[\s\S]*\}/.exec(text)
    if (!m) return null
    const parsed = JSON.parse(m[0])
    const decision = String(parsed.decision || '').toUpperCase()
    if (!['ADD', 'UPDATE', 'NOOP'].includes(decision)) return null
    return { decision, content: String(parsed.content || '').trim() }
  } catch { return null }
}

/**
 * 写一条记忆。capture 不叠信任门：显式 status（高置信 active / 低置信 candidate）。
 * UPDATE 时原地改写旧记忆（保留 id + 审计），不新增、不人审。
 */
async function applyFact({ service, config, sessionId, turn, user, assistant = '', existing, decision, overwriteContent, judgeMeta = null, messageIds = [] }) {
  const cfg = config?.capture
  const scope = config.defaultScope || 'workspace:default'
  const now = service.now()

  if (decision === 'NOOP') return { captured: false, skipped: 'noop' }

  if (decision === 'UPDATE' && existing) {
    const content = overwriteContent || user
    // 不叠人类专用 API：capture 内部写，直接走 store.revise 保留审计。
    const revised = service.store.revise(existing.id, {
      title: `自动记录：${cut(content, 48)}`,
      content: cut(content, MAX_STORED_CHARS),
      meta: {
        ...(existing.meta || {}),
        autoCapture: { updatedByCapture: true, sourceMessageIds: messageIds.slice(), decidedAt: new Date(now).toISOString() },
      },
    }, { actor: CAPTURE_SOURCE, now })
    recordOutcome(service, sessionId || '__default', true)
    return { captured: true, memory: service.store.getMemory(existing.id, { now }), status: service.store.getMemory(existing.id, { now }).status, action: 'update' }
  }

  const { title, content, domain } = buildCapturePayload({ user, assistant, includeAssistant: cfg.includeAssistant === true })
  if (!content.trim()) return { captured: false, skipped: 'empty' }

  const type = judgeMeta?.type && CAPTURE_KINDS.includes(judgeMeta.type) ? judgeMeta.type : 'project'
  const classified = { kind: type, kindZh: CAPTURE_KIND_ZH[type] || type, how: CAPTURE_HOW[type] || CAPTURE_HOW.project }

  const cooled = findCooldownDuplicate(service, { scope, title, content, now })
  if (cooled) return { captured: false, skipped: 'cooldown', memory: cooled.memory }

  // §4.4 幂等：稳定来源标识（本轮消息 id）+ 抽取项；重放同一批消息不重复落库。
  const idemKey = messageIds.length
    ? makeIdempotencyKey('capture', [...messageIds].sort().join(','), type, title, content)
    : ''
  if (idemKey && findByIdempotencyKey(service, { scope, key: idemKey })) {
    return { captured: false, skipped: 'idempotent' }
  }

  const minConfidence = Number(cfg.minConfidence || 0)
  const confidence = typeof judgeMeta?.confidence === 'number' ? judgeMeta.confidence : null
  const lowConfidence = minConfidence > 0 && confidence !== null && confidence < minConfidence
  const status = lowConfidence ? 'candidate' : 'active'

  try {
    const result = await service.remember({
      title, content, status, scope,
      tags: [CAPTURE_TAG, CAPTURE_KIND_TAG(type)], source: CAPTURE_SOURCE,
      meta: {
        domain, sensitivity: sensitivityForDomain(domain),
        autoCapture: {
          sessionId: sessionId || null, turn: turn || 0, kind: type, kindZh: classified.kindZh,
          how: classified.how, sourceKind: 'capture',
          ...(messageIds.length ? { sourceMessageIds: messageIds.slice() } : {}),
          ...(idemKey ? { idempotencyKey: idemKey } : {}),
          ...(judgeMeta && Object.keys(judgeMeta).length ? { judge: judgeMeta } : {}),
        },
      },
    }, {
      sessionId: sessionId || null,
      workspaceScope: String(scope).startsWith('workspace:') ? scope : 'workspace:default',
      source: CAPTURE_SOURCE,
      status, // 显式状态，绕过信任门分支
      skipEvidence: true,
    })
    recordOutcome(service, sessionId || '__default', true)
    return { captured: true, memory: result.memory, status: result.memory.status, action: 'add' }
  } catch (error) {
    return { captured: false, skipped: 'error', error: error?.message || String(error) }
  }
}

/**
 * 把一轮对话交给模型：抽取 → 近重复仲裁 → 写入。连续失败熔断，不设每日配额。
 */
export async function captureTurn({ service, config, sessionId, turn, user, assistant = '', why = '', judge = null, messageIds = [] }) {
  const cfg = config?.capture
  if (!cfg?.enabled) return { captured: false, skipped: 'disabled' }
  if (!shouldAttemptCapture(user, cfg)) return { captured: false, skipped: 'too-short' }
  const sid = sessionId || '__default'
  if (circuitOpen(service, cfg, sid)) return { captured: false, skipped: 'circuit-open' }

  if (typeof judge !== 'function') {
    recordOutcome(service, sid, false)
    return { captured: false, skipped: 'model-unavailable' }
  }

  let out
  try {
    out = await judge({ user: String(user ?? ''), assistant: String(assistant ?? ''), config })
  } catch {
    recordOutcome(service, sid, false)
    return { captured: false, skipped: 'model-error' }
  }
  if (!Array.isArray(out)) {
    recordOutcome(service, sid, false)
    return { captured: false, skipped: 'model-unavailable' }
  }

  const facts = out
    .map((item) => {
      if (typeof item === 'string') return { content: item, judgeMeta: null }
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const content = String(item.content ?? '').trim()
        if (!content) return null
        const judgeMeta = {}
        if (typeof item.type === 'string') judgeMeta.type = item.type
        if (typeof item.tier === 'string') judgeMeta.tier = item.tier
        if (typeof item.confidence === 'number' && Number.isFinite(item.confidence)) {
          judgeMeta.confidence = Math.min(1, Math.max(0, item.confidence))
        }
        if (typeof item.asOf === 'string') judgeMeta.asOf = item.asOf
        if (typeof item.scope === 'string') judgeMeta.scope = item.scope
        return { content, judgeMeta }
      }
      return null
    })
    .filter(Boolean)
    .slice(0, 5)
  if (!facts.length) {
    recordOutcome(service, sid, false)
    return { captured: false, skipped: 'no-fact' }
  }

  const scope = config.defaultScope || 'workspace:default'
  const results = []
  for (const fact of facts) {
    const near = findNearDuplicate(service, { scope, text: fact.content, threshold: 0.72 })
    const verdict = await arbitrate({ judge, fact: fact.content, type: fact.judgeMeta?.type || 'project', existing: near?.memory })
    if (!verdict) {
      results.push(await applyFact({ service, config, sessionId, turn, user: fact.content, assistant, existing: null, decision: 'ADD', judgeMeta: fact.judgeMeta, messageIds }))
    } else if (verdict.decision === 'UPDATE') {
      results.push(await applyFact({ service, config, sessionId, turn, user: fact.content, assistant, existing: near?.memory, overwriteContent: verdict.content, decision: 'UPDATE', judgeMeta: fact.judgeMeta, messageIds }))
    } else if (verdict.decision === 'ADD') {
      results.push(await applyFact({ service, config, sessionId, turn, user: verdict.content || fact.content, assistant, existing: null, decision: 'ADD', judgeMeta: fact.judgeMeta, messageIds }))
    } else {
      results.push({ captured: false, skipped: 'noop' })
    }
  }

  const captured = results.filter((r) => r.captured)
  return {
    captured: captured.length > 0,
    memory: captured[0]?.memory || null,
    memories: captured.map((r) => r.memory || null),
    status: captured[0]?.status,
    results,
    skipped: captured.length ? undefined : (results[0]?.skipped || 'no-fact'),
    mode: 'model',
  }
}
