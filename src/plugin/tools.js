import { MemoryError } from '../engine/errors.js'
import { toolContext } from './context.js'
import { DOMAINS } from '../engine/domains.js'

const DOMAIN_ENUM = ['auto', ...DOMAINS]
const SCOPE_DESC = 'workspace（默认）/session/global/自定义；不可见会被拒绝。'

function text(value, limit = 16000) {
  let out
  if (typeof value === 'string') out = value
  else {
    try { out = JSON.stringify(value, null, 2) } catch { out = String(value) }
  }
  if (out.length > limit) out = `${out.slice(0, limit)}\n…（已截断，完整内容请用 memory_read 按 id 读取）`
  return out
}

// 模型工具统一清洗：证据只用于人工审核/审计，绝不返回给模型。
const EVIDENCE_KEYS = new Set(['evidence', 'evidenceText', 'sourceEvidence', 'evidenceKey', 'quote'])
function stripEvidence(value) {
  if (Array.isArray(value)) return value.map(stripEvidence)
  if (!value || typeof value !== 'object') return value
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (EVIDENCE_KEYS.has(key)) continue
    out[key] = stripEvidence(item)
  }
  return out
}

function fail(error) {
  if (error instanceof MemoryError) return new Error(`[${error.code}] ${error.message}`)
  return error instanceof Error ? error : new Error(String(error))
}

const output = Object.freeze({
  schema: { type: 'object', additionalProperties: true },
  render(_args, value) {
    return [{ type: 'text', text: text(value) }]
  },
})

function defineTool(service, getConfig, { name, description, parameters, execute }) {
  return {
    name,
    description,
    parameters,
    output,
    isConcurrencySafe: () => false,
    async execute(args = {}, exec) {
      const context = toolContext(exec, getConfig())
      try {
        return stripEvidence(await execute(args && typeof args === 'object' ? args : {}, context))
      } catch (error) {
        throw fail(error)
      }
    },
  }
}

export function buildTools(service, getConfig) {
  const cfg = () => getConfig()
  return [
    defineTool(service, cfg, {
      name: 'memory_search',
      description: '查已确认记忆，返回id/摘要；全文用memory_read。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', description: '词' },
          scope: { type: 'string', description: '范围' },
          domain: { type: 'string', enum: DOMAIN_ENUM, description: '省略=非敏感域' },
          includeSensitive: { type: 'boolean', description: '默认关' },
          limit: { type: 'integer', minimum: 1, maximum: 20, description: '8' },
          validAt: { type: 'string', description: '历史查询时刻(ISO/日期)；省略=当前' },
        },
        required: ['query'],
      },
      async execute(args, context) {
        const results = service.search({
          query: args.query,
          scope: args.scope,
          domain: args.domain && args.domain !== 'auto' ? args.domain : undefined,
          includeSensitive: args.includeSensitive === true,
          limit: args.limit ?? 8,
          validAt: args.validAt,
        }, context)
        return {
          count: results.length,
          results: results.map((m) => ({
            id: m.id, title: m.title, status: m.status, scope: m.scope,
            subject: m.subject || 'user', tags: m.tags, R: m.R, domain: m.meta?.domain || 'other', hasEvidence: Boolean(m.meta?.evidence),
            snippet: m.content.length > 200 ? `${m.content.slice(0, 200)}…` : m.content,
          })),
          hint: results.length
            ? '用记忆回答后，可调用 memory_feedback 标记 useful/useless（kind=useful|useless）；只有真正支撑回答的内容才标记。'
            : '没有命中已确认记忆；不要编造已有记忆内容。可换同义关键词、去掉域过滤或缩小范围重试。',
        }
      },
    }),

    defineTool(service, cfg, {
      name: 'memory_read',
      description: '读已确认记忆全文（分页；首读计命中，也算使用）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'id' },
          offset: { type: 'integer', minimum: 0, description: '0' },
          limit: { type: 'integer', minimum: 200, maximum: 4000, description: '2000' },
        },
        required: ['id'],
      },
      async execute(args, context) {
        const offset = Math.max(0, Math.floor(Number(args.offset) || 0))
        const rawLimit = Number(args.limit)
        const limit = Number.isFinite(rawLimit) && rawLimit > 0
          ? Math.max(200, Math.min(4000, Math.floor(rawLimit)))
          : 2000
        const m = service.read(String(args.id), context, { countHit: offset === 0 })
        const chars = Array.from(String(m.content || ''))
        const total = chars.length
        const page = chars.slice(offset, offset + limit).join('')
        const nextOffset = offset + limit
        const truncated = nextOffset < total
        return {
          memory: { ...m, content: page },
          contentLength: total,
          truncated,
          ...(offset > 0 ? { offset } : {}),
          ...(truncated ? { nextOffset } : {}),
        }
      },
    }),

    defineTool(service, cfg, {
      name: 'memory_remember',
      description: cfg()?.writeGate?.requireReview === true
        ? '写记忆：人类/可信直接生效，模型写进候选待复核；锁定仅人类。先查重。'
        : '写记忆：直接生效（复核已关闭）；锁定仅人类。先查重。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string', description: '≤200' },
          content: { type: 'string', description: '正文' },
          scope: { type: 'string', description: SCOPE_DESC },
          tags: { type: 'array', items: { type: 'string' } },
          domain: { type: 'string', enum: DOMAIN_ENUM, description: '域' },
          confidence: { type: 'number', minimum: 0, maximum: 1, description: '0–1' },
        },
        required: ['title', 'content'],
      },
      async execute(args, context) {
        const result = await service.remember({
          title: args.title ?? '',
          content: args.content ?? '',
          scope: args.scope,
          tags: Array.isArray(args.tags) ? args.tags : undefined,
          domain: args.domain && args.domain !== 'auto' ? args.domain : undefined,
          confidence: args.confidence,
          source: 'model',
        }, context)
        return result
      },
    }),

    defineTool(service, cfg, {
      name: 'memory_feedback',
      description: '反馈：confirmed 直接确认；wrong/outdated 标记 stale；useful/useless 记召回质量；锁定记忆不可负反馈。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'id' },
          kind: { type: 'string', enum: ['confirmed', 'wrong', 'outdated', 'useful', 'useless'] },
          reason: { type: 'string', description: '原因' },
        },
        required: ['id', 'kind'],
      },
      async execute(args, context) {
        return service.feedback(String(args.id), { kind: args.kind, reason: args.reason ?? '' }, context)
      },
    }),

    defineTool(service, cfg, {
      name: 'memory_forget',
      description: '遗忘：默认归档可恢复；hard 墓碑化（会先存快照，仅从受控库移除，不覆盖会话日志/外部备份）；锁定需先解锁。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'id' },
          hard: { type: 'boolean', description: 'true=墓碑化（非永久擦除，先存快照）' },
          reason: { type: 'string', description: '原因' },
        },
        required: ['id'],
      },
      async execute(args, context) {
        return service.forget(String(args.id), { hard: args.hard === true, reason: args.reason ?? '' }, context)
      },
    }),

    defineTool(service, cfg, {
      name: 'memory_dream',
      description: '星梦：直接合并近似重复、降级低价值记忆，留审计可回滚（无提案、无调参）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['propose', 'reflect', 'all'], description: 'propose' },
          scope: { type: 'string', description: '可省略' },
        },
      },
      async execute(args, context) {
        return service.dream({ action: args.action ?? 'propose', scope: args.scope }, context)
      },
    }),
  ]
}
