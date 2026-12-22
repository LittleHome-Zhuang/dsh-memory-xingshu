import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { MemoryError, ERROR_CODES } from '../engine/errors.js'
import { EDITABLE_TOP_KEYS } from '../engine/config.js'
import { panelContext } from '../plugin/context.js'
import { domainVisible } from '../engine/domains.js'

const UI_FILE = join(dirname(fileURLToPath(import.meta.url)), 'ui', 'index.html')
const USAGE_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'USAGE.md')
const VERSION = '0.4.0'
const HOSTS = new Set(['127.0.0.1', 'localhost'])
const MAX_BODY = 1024 * 1024
const ACTIONS = new Set(['revise', 'confirm', 'activate', 'archive', 'restore', 'stale', 'lock', 'unlock', 'tombstone', 'promote', 'demote'])

const STATUS_BY_CODE = {
  VALIDATION: 400,
  NOT_FOUND: 404,
  PROPOSAL_NOT_FOUND: 404,
  SCOPE_FORBIDDEN: 403,
  T0_REQUIRES_TRUST: 403,
  T0_LOCKED: 403,
  LOCKED: 403,
  TOMBSTONE_HUMAN_ONLY: 403,
  DREAM_REQUIRES_APPROVAL: 403,
  APPROVAL_REJECTED: 403,
  APPROVAL_CANCELLED: 403,
  APPROVAL_UNAVAILABLE: 503,
  INVALID_STATE: 409,
  PROPOSAL_ALREADY_DECIDED: 409,
}
function statusFor(error) {
  if (error instanceof MemoryError) return STATUS_BY_CODE[error.code] ?? 400
  const code = String(error?.code ?? '')
  if (code && STATUS_BY_CODE[code]) return STATUS_BY_CODE[code]
  return 500
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

function sendHtml(res, html) {
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'",
  })
  res.end(html)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new MemoryError(ERROR_CODES.VALIDATION, '请求体过大（上限 1MB）'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!size) return resolve({})
      const raw = Buffer.concat(chunks).toString('utf8')
      try {
        const parsed = JSON.parse(raw)
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {})
      } catch {
        reject(new MemoryError(ERROR_CODES.VALIDATION, '请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

function numParam(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}

function clampInt(value, fallback, max) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(1, Math.min(max, Math.trunc(n))) : fallback
}

export function createPanelServer({ service, getConfig, hostCtx = null }) {
  const ctx = () => panelContext(getConfig(), 'user')

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', `http://${req.headers.host || '127.0.0.1'}`)
    const pathname = url.pathname

    // 仅本机访问：校验 Host/Origin，避免 DNS 重绑定与跨站请求
    const hostname = url.hostname
    if (!HOSTS.has(hostname)) {
      return sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN_HOST', message: '仅允许本机 127.0.0.1/localhost 访问' } })
    }
    const origin = req.headers.origin
    if (origin) {
      try {
        const o = new URL(origin)
        if (!HOSTS.has(o.hostname)) {
          return sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN_ORIGIN', message: '跨来源请求被拒绝' } })
        }
      } catch {
        return sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN_ORIGIN', message: '非法 Origin' } })
      }
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      return sendHtml(res, readFileSync(UI_FILE, 'utf8'))
    }
    if (req.method === 'GET' && pathname === '/favicon.ico') {
      res.writeHead(204)
      return res.end()
    }
    if (!pathname.startsWith('/api/')) {
      return sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '路径不存在' } })
    }

    let body = {}
    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
      body = await readBody(req)
    }

    const method = req.method ?? 'GET'
    const ok = (data) => sendJson(res, 200, { ok: true, ...data })
    let match

    if (method === 'GET' && pathname === '/api/health') {
      return ok({ name: '星枢记忆', version: VERSION, at: new Date().toISOString(), panel: true })
    }
    if (method === 'GET' && pathname === '/api/docs/usage') {
      return ok({ content: readFileSync(USAGE_FILE, 'utf8') })
    }
    if (method === 'GET' && pathname === '/api/local-model/status') {
      const llm = hostCtx && typeof hostCtx.get === 'function' ? hostCtx.get('llm') : null
      const editor = hostCtx && typeof hostCtx.get === 'function' ? hostCtx.get('configEditor') : null
      let providers = []
      try {
        providers = llm && typeof llm.listProviders === 'function' ? (llm.listProviders() || []) : []
      } catch (error) {
        providers = [{ id: 'error', error: error?.message || String(error) }]
      }
      let activeConfig = null
      try {
        const entry = editor?.entries?.().find((item) => item.options?.name === '@deepseek-ai/dsh-llm-pi-ai')
        const row = entry ? editor.configuration().find((item) => item.entry === entry) : null
        const eff = entry?.fiber?.effectiveConfig?.providers
        const effProviders = eff && typeof eff.get === 'function' ? eff.get() : eff
        activeConfig = row ? {
          inherited: row.inherited,
          override: row.override,
          liveConfig: entry.options?.config,
          effectiveProviders: effProviders ? Object.keys(effProviders) : [],
        } : null
      } catch (error) {
        activeConfig = { error: error?.message || String(error) }
      }
      return ok({ providers, activeConfig })
    }
    if (method === 'POST' && pathname === '/api/local-model/connect') {
      const editor = hostCtx && typeof hostCtx.get === 'function' ? hostCtx.get('configEditor') : null
      const hmr = hostCtx && typeof hostCtx.get === 'function' ? hostCtx.get('hmr') : null
      const llm = hostCtx && typeof hostCtx.get === 'function' ? hostCtx.get('llm') : null
      if (!editor || typeof editor.entries !== 'function') {
        throw new MemoryError(ERROR_CODES.NOT_FOUND, '当前宿主不支持本地模型配置；请重启引擎后使用已保存的路由')
      }
      const entry = editor.entries().find((item) => item.options?.name === '@deepseek-ai/dsh-llm-pi-ai')
      if (!entry) throw new MemoryError(ERROR_CODES.NOT_FOUND, '找不到 llm-pi-ai 配置条目')
      const providerId = String(body.provider || 'local-qwen')
      const modelId = String(body.model || 'qwen3.5-4b-instruct')
      const provider = {
        displayName: String(body.displayName || 'Local Qwen3.5 4B'),
        api: 'openai-completions',
        baseURL: String(body.baseURL || 'http://127.0.0.1:8080/v1'),
        headers: { Authorization: `Bearer ${String(body.apiKey || 'local')}` },
        models: [{
          id: modelId,
          name: String(body.modelName || 'Qwen3.5 4B Instruct'),
          contextWindow: Number(body.contextWindow || 8192),
          maxTokens: Number(body.maxTokens || 2048),
          reasoningEfforts: false,
        }],
      }
      const run = async () => {
        // 先移除再添加，确保 volatile 配置收到可见变化并刷新 llm.listProviders()。
        await editor.edit(entry, (current) => {
          const providers = { ...(current.providers || {}) }
          delete providers[providerId]
          return { ...current, providers }
        })
        await editor.edit(entry, (current) => ({
          ...current,
          providers: { ...(current.providers || {}), [providerId]: provider },
        }))
      }
      try {
        // 面板 server 在 HMR 事务里创建，清除继承的 HMR 上下文后再调用配置编辑器。
        if (hmr && hmr.executing && typeof hmr.executing.run === 'function') {
          await hmr.executing.run(undefined, run)
        } else {
          await run()
        }
      } catch (error) {
        throw new MemoryError(ERROR_CODES.VALIDATION, `本地模型配置热更新失败：${error?.message || String(error)}`)
      }
      if (body.setPick !== false) {
        service.updateConfig({
          pick: {
            ...(service.config.pick || {}),
            provider: providerId,
            model: modelId,
            direct: true,
            maxTranscriptChars: 2000,
          },
        })
      }
      const providerIds = llm && typeof llm.listProviders === 'function'
        ? (llm.listProviders() || []).map((item) => item.id)
        : []
      return ok({ provider: providerId, model: modelId, providerIds })
    }
    if (method === 'GET' && pathname === '/api/status') {
      return ok({ status: service.status(ctx()) })
    }

    if (method === 'GET' && pathname === '/api/config') {
      const cfg = getConfig()
      return ok({ config: cfg, editableTopKeys: EDITABLE_TOP_KEYS })
    }

    if (method === 'POST' && pathname === '/api/config') {
      if (!body.patch || typeof body.patch !== 'object' || Array.isArray(body.patch)) {
        throw new MemoryError(ERROR_CODES.VALIDATION, '缺少 patch 对象')
      }
      const keys = Object.keys(body.patch)
      const forbidden = keys.filter((k) => !EDITABLE_TOP_KEYS.includes(k))
      if (forbidden.length) {
        throw new MemoryError(ERROR_CODES.VALIDATION, `这些配置项不允许在面板修改：${forbidden.join(', ')}`)
      }
      const config = service.updateConfig(body.patch)
      return ok({ config })
    }

    /* ---------------------------------------------------------- memories */
    if (method === 'GET' && pathname === '/api/memories') {
      const q = Object.fromEntries(url.searchParams.entries())
      const limit = clampInt(q.limit, 100, 1000)
      const offset = numParam(q.offset, 0, 0, 1e9)
      const includeArchived = q.includeArchived !== '0'
      const includeTombstoned = q.includeTombstoned === '1' || q.status === 'tombstoned'
      let scopeFilter = q.scope ? String(q.scope).trim() : undefined
      if (scopeFilter === 'workspace' || scopeFilter === 'current') scopeFilter = ctx().workspaceScope
      else if (scopeFilter === 'global') scopeFilter = 'global'
      else if (scopeFilter === 'session') scopeFilter = undefined
      const options = {
        query: q.query || q.q || undefined,
        status: q.status || undefined,
        scope: scopeFilter,
        limit: 1000,
        offset: 0,
        includeArchived,
        includeTombstoned,
      }
      if (q.scope && scopeFilter) options.scope = String(scopeFilter)
      let items = service.listMemories(options)
      if (q.tag) {
        const tag = String(q.tag).toLowerCase()
        items = items.filter((m) => (m.tags ?? []).some((t) => String(t).toLowerCase() === tag || String(t).toLowerCase().includes(tag)))
      }
      if (q.domain) items = items.filter((m) => domainVisible(m, { domain: q.domain, includeSensitive: true }))
      const total = items.length
      items = items.slice(offset, offset + limit)
      return ok({ total, items })
    }

    if (method === 'POST' && pathname === '/api/memories') {
      const input = {
        title: body.title ?? '',
        content: body.content ?? '',
        locked: body.locked === true,
        scope: body.scope,
        tags: Array.isArray(body.tags) ? body.tags : (typeof body.tags === 'string' ? body.tags.split(/[,，]/).map((s) => s.trim()).filter(Boolean) : undefined),
        confidence: body.confidence,
        domain: body.domain || undefined,
        subject: body.subject || undefined,
        meta: body.meta && typeof body.meta === 'object' ? body.meta : undefined,
        source: 'user',
      }
      const result = await service.remember(input, ctx())
      return ok({ result })
    }

    if ((match = /^\/api\/memories\/([^/]+)$/.exec(pathname)) && method === 'GET') {
      const id = decodeURIComponent(match[1])
      const memory = service.getMemory(id)
      if (!memory) throw new MemoryError(ERROR_CODES.NOT_FOUND, `记忆不存在：${id}`)
      const lineage = service.lineage ? service.lineage({ root: id }) : null
      return ok({ memory, lineage })
    }

    if ((match = /^\/api\/memories\/([^/]+)\/events$/.exec(pathname)) && method === 'GET') {
      const id = decodeURIComponent(match[1])
      const limit = clampInt(url.searchParams.get('limit'), 100, 1000)
      return ok({ items: service.listEvents({ memoryId: id, limit, order: 'desc' }) })
    }

    if ((match = /^\/api\/memories\/([^/]+)\/action$/.exec(pathname)) && method === 'POST') {
      const id = decodeURIComponent(match[1])
      const action = String(body.action ?? '')
      if (!ACTIONS.has(action)) throw new MemoryError(ERROR_CODES.VALIDATION, `未知记忆操作：${action}`)
      const payload = body.payload && typeof body.payload === 'object' ? body.payload : {}
      for (const key of ['title', 'content', 'tags', 'reason', 'targetTier', 'subject', 'evidence', 'meta']) {
        if (body[key] !== undefined && payload[key] === undefined) payload[key] = body[key]
      }
      if (typeof payload.tags === 'string') payload.tags = payload.tags.split(/[,，]/).map((s) => s.trim()).filter(Boolean)
      const memory = service.humanAction(action, id, payload, ctx())
      return ok({ memory })
    }

    if ((match = /^\/api\/memories\/([^/]+)\/feedback$/.exec(pathname)) && method === 'POST') {
      const id = decodeURIComponent(match[1])
      const result = await service.feedback(id, { kind: String(body.kind ?? ''), reason: body.reason ?? '' }, ctx())
      return ok({ result })
    }

    /* ------------------------------------------------------------ events */
    if (method === 'GET' && pathname === '/api/events') {
      const limit = clampInt(url.searchParams.get('limit'), 100, 1000)
      const offset = numParam(url.searchParams.get('offset'), 0, 0, 1e9)
      const type = url.searchParams.get('type') || undefined
      const scope = url.searchParams.get('scope') || undefined
      const memoryId = url.searchParams.get('memoryId') || undefined
      const order = url.searchParams.get('order') === 'asc' ? 'asc' : 'desc'
      const items = service.listEvents({ limit, offset, type, scope, memoryId, order })
      return ok({ items })
    }

    /* --------------------------------------------------------- evolution */
    if (method === 'GET' && pathname === '/api/evolution') {
      const limit = clampInt(url.searchParams.get('limit'), 100, 1000)
      const status = url.searchParams.get('status') || undefined
      const type = url.searchParams.get('type') || undefined
      const scope = url.searchParams.get('scope') || undefined
      const changes = service.listEvolutionChanges({ limit, status, type, scope, order: 'desc' })
      return ok({ state: service.evolutionState(), changes })
    }

    if (method === 'POST' && pathname === '/api/evolution/pause') {
      const state = service.pauseEvolution({ scope: body.scope ?? null, reason: body.reason ?? '面板人工暂停' }, ctx())
      return ok({ state })
    }

    if (method === 'POST' && pathname === '/api/evolution/resume') {
      const state = service.resumeEvolution({ scope: body.scope ?? null }, ctx())
      return ok({ state })
    }

    if (method === 'POST' && pathname === '/api/evolution/reflect') {
      const result = service.runEvolution({ trigger: 'panel-manual', scope: body.scope || undefined })
      return ok({ result })
    }

    if (method === 'POST' && pathname === '/api/evolution/rollback') {
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : (body.id ? [String(body.id)] : [])
      if (!ids.length) throw new MemoryError(ERROR_CODES.VALIDATION, '缺少要回滚的变更 id')
      const result = service.rollbackChanges(ids, { actor: 'human' })
      return ok({ result })
    }

    if ((match = /^\/api\/evolution\/changes\/([^/]+)\/rollback$/.exec(pathname)) && method === 'POST') {
      const id = decodeURIComponent(match[1])
      const result = service.rollbackChange(id, { actor: 'human' })
      return ok({ result })
    }

    if (method === 'GET' && pathname === '/api/lineage') {
      const root = url.searchParams.get('root') || undefined
      return ok({ lineage: service.lineage({ root }) })
    }

    /* ------------------------------------------------------------ dream */
    if (method === 'POST' && pathname === '/api/dream') {
      const action = ['propose', 'reflect', 'all'].includes(body.action) ? body.action : 'propose'
      const result = service.dream({ action, scope: body.scope || undefined }, ctx())
      return ok({ result })
    }

    if (method === 'POST' && pathname === '/api/scan') {
      const result = service.scan({ trigger: 'panel' })
      return ok({ result })
    }

    /* ---------------------------------------------------------- pick */
    if (method === 'GET' && pathname === '/api/pick/status') {
      return ok({ pick: service.pick ? service.pick.status() : null })
    }
    if (method === 'GET' && pathname === '/api/pick/sessions') {
      if (!service.pick) throw new MemoryError(ERROR_CODES.NOT_FOUND, '拾星未启用')
      const items = await service.pick.listSessions()
      return ok({ items })
    }
    if (method === 'GET' && pathname === '/api/pick/workers') {
      if (!service.pick) throw new MemoryError(ERROR_CODES.NOT_FOUND, '拾星未启用')
      return ok({ items: service.pick.listWorkers() })
    }
    if (method === 'GET' && pathname === '/api/pick/models') {
      if (!service.pick) throw new MemoryError(ERROR_CODES.NOT_FOUND, '拾星未启用')
      const models = await service.pick.listModels()
      return ok({ models })
    }
    if (method === 'POST' && pathname === '/api/pick/model') {
      if (!service.pick) throw new MemoryError(ERROR_CODES.NOT_FOUND, '拾星未启用')
      const selected = await service.pick.setModel({ provider: body.provider, model: body.model })
      return ok({ selected })
    }
    if (method === 'POST' && pathname === '/api/pick/start') {
      if (!service.pick) throw new MemoryError(ERROR_CODES.NOT_FOUND, '拾星未启用')
      const task = await service.pick.start({ sessionId: body.sessionId, mode: body.mode })
      return ok({ task })
    }
    if (method === 'POST' && pathname === '/api/pick/stop') {
      if (!service.pick) throw new MemoryError(ERROR_CODES.NOT_FOUND, '拾星未启用')
      return ok({ pick: service.pick.stop() })
    }
    if (method === 'POST' && pathname === '/api/pick/merge') {
      if (!service.pick) throw new MemoryError(ERROR_CODES.NOT_FOUND, '拾星未启用')
      const result = await service.pick.mergeSessions({ sessionIds: body.sessionIds })
      return ok(result)
    }

    /* -------------------------------------------------------- import */
    if (method === 'GET' && pathname === '/api/import/status') {
      return ok({ import: service.documentImporter ? service.documentImporter.status() : null })
    }
    if (method === 'POST' && pathname === '/api/import/start') {
      if (!service.documentImporter) throw new MemoryError(ERROR_CODES.NOT_FOUND, '文档导入服务未启用')
      try {
        const result = service.documentImporter.start({
          filename: body.filename,
          title: body.title,
          text: body.text,
          provider: body.provider,
          model: body.model,
        })
        return ok({ import: result })
      } catch (error) {
        throw new MemoryError(ERROR_CODES.VALIDATION, error?.message || String(error))
      }
    }
    if (method === 'POST' && pathname === '/api/import/stop') {
      if (!service.documentImporter) throw new MemoryError(ERROR_CODES.NOT_FOUND, '文档导入服务未启用')
      return ok({ import: service.documentImporter.stop() })
    }

    /* --------------------------------------------------------- vault */
    if (method === 'POST' && pathname === '/api/housekeeping/run') {
      return ok({ housekeeping: service.housekeeping({ force: true }) })
    }
    if (method === 'GET' && pathname === '/api/doctor') {
      return ok({ doctor: service.memoryDoctor() })
    }
    if (method === 'GET' && pathname === '/api/vault') {
      return ok({ vault: service.vault ? service.vault.status() : null })
    }
    if (method === 'POST' && pathname === '/api/vault/sync') {
      if (!service.vault) throw new MemoryError(ERROR_CODES.NOT_FOUND, '文件层未启用')
      const result = await service.vault.sync()
      return ok({ vault: result })
    }

    /* ------------------------------------------------- 0.4.0 认知/路由/反思/主动 */
    if (method === 'GET' && pathname === '/api/engines') {
      return ok({ engines: service.enginesStatus() })
    }
    if (method === 'GET' && pathname === '/api/router/diag') {
      const q = url.searchParams.get('q') || url.searchParams.get('query') || ''
      if (!q) throw new MemoryError(ERROR_CODES.VALIDATION, '缺少查询词 q')
      return ok({ diag: service.routerDiag(q, { scope: url.searchParams.get('scope') || undefined, limit: clampInt(url.searchParams.get('limit'), 8, 50) }, ctx()) })
    }
    if (method === 'GET' && pathname === '/api/graph') {
      const layer = url.searchParams.get('layer') === 'provenance' ? 'provenance' : 'semantic'
      return ok({ graph: service.cognitionGraph({ root: url.searchParams.get('root') || '', layer, scope: url.searchParams.get('scope') || undefined }, ctx()) })
    }
    if (method === 'GET' && pathname === '/api/profile') {
      return ok({ profile: service.profile({ scope: url.searchParams.get('scope') || undefined, rebuild: url.searchParams.get('rebuild') === '1' }, ctx()) })
    }
    if (method === 'GET' && pathname === '/api/edges') {
      return ok({ edges: service.edges({ op: 'list', layer: url.searchParams.get('layer') || undefined, scope: url.searchParams.get('scope') || undefined, limit: clampInt(url.searchParams.get('limit'), 100, 2000) }, ctx()) })
    }
    if (method === 'POST' && pathname === '/api/edges/confirm') {
      return ok({ edge: service.edges({ op: 'confirm', id: String(body.id || '') }, ctx()) })
    }
    if (method === 'POST' && pathname === '/api/edges/drop') {
      return ok({ edge: service.edges({ op: 'drop', id: String(body.id || '') }, ctx()) })
    }
    if (method === 'GET' && pathname === '/api/experiences') {
      return ok({ experiences: service.experiences({ scope: url.searchParams.get('scope') || undefined }, ctx()) })
    }
    if (method === 'POST' && pathname === '/api/experiences/promote') {
      if (!body.id) throw new MemoryError(ERROR_CODES.VALIDATION, '缺少经验 id')
      const keywords = Array.isArray(body.keywords) ? body.keywords : (typeof body.keywords === 'string' && body.keywords.trim() ? body.keywords.split(/[,，\s]+/).filter(Boolean) : undefined)
      return ok({ result: service.promoteExperience(String(body.id), { effect: body.effect || undefined, weight: body.weight, keywords, title: body.title, content: body.content }, ctx()) })
    }
    if (method === 'POST' && pathname === '/api/experiences/drop') {
      if (!body.id) throw new MemoryError(ERROR_CODES.VALIDATION, '缺少经验 id')
      return ok({ result: service.dropExperience(String(body.id), { reason: body.reason || '' }, ctx()) })
    }
    if (method === 'GET' && pathname === '/api/rules') {
      const rules = service.rules({ scope: url.searchParams.get('scope') || undefined }, ctx())
      const reflect = service.reflector?.status ? service.reflector.status({ now: service.now() }) : null
      return ok({ rules, reflector: reflect })
    }
    if (method === 'POST' && pathname === '/api/rules/action') {
      if (!body.id) throw new MemoryError(ERROR_CODES.VALIDATION, '缺少规则 id')
      const action = String(body.action || 'pause')
      return ok({ result: service.ruleAction(String(body.id), action, {}, ctx()) })
    }
    if (method === 'POST' && pathname === '/api/reflect/run') {
      return ok({ result: service.runReflect({ scope: body.scope || undefined, dryRun: body.dryRun === true, trigger: 'panel', since: body.since }, ctx()) })
    }
    if (method === 'GET' && pathname === '/api/proactive') {
      return ok({
        status: service.proactiveStatus({}, ctx()),
        items: service.proactiveList({ status: url.searchParams.get('status') || undefined }, ctx()),
      })
    }
    if (method === 'POST' && pathname === '/api/proactive/answer') {
      if (!body.id) throw new MemoryError(ERROR_CODES.VALIDATION, '缺少事项 id')
      return ok({ result: service.proactiveAnswer(String(body.id), { response: body.response || 'done', note: body.note || '' }, ctx()) })
    }
    if (method === 'POST' && pathname === '/api/proactive/confirm') {
      if (!body.id) throw new MemoryError(ERROR_CODES.VALIDATION, '缺少事项 id')
      return ok({ result: service.proactiveConfirm(String(body.id), ctx()) })
    }
    if (method === 'POST' && pathname === '/api/proactive/pause') {
      return ok({ status: service.proactive.pause({ reason: String(body.reason || '面板暂停') }) })
    }
    if (method === 'POST' && pathname === '/api/proactive/resume') {
      return ok({ status: service.proactive.resume({}) })
    }

    /* ----------------------------------------------------------- ledgers */
    if (method === 'GET' && pathname === '/api/ledgers') {
      return ok({
        dir: service.ledger.dir,
        items: service.listScopeLedgers(),
        thematic: service.ledger.list(),
      })
    }

    if ((match = /^\/api\/ledgers\/thematic\/([^/]+)$/.exec(pathname))) {
      const name = decodeURIComponent(match[1])
      if (method === 'GET') {
        const content = service.ledger.read(name)
        return ok({ name, content })
      }
      if (method === 'POST') {
        const result = service.ledger.append(name, body.text ?? '', { now: service.now() })
        return ok({ result })
      }
    }

    if ((match = /^\/api\/ledgers\/scope\/([^/]+)$/.exec(pathname)) && method === 'GET') {
      const name = decodeURIComponent(match[1])
      if (!/^[A-Za-z0-9._-]+\.md$/.test(name)) throw new MemoryError(ERROR_CODES.VALIDATION, '非法账本文件名')
      const item = service.listScopeLedgers().find((x) => x.name === name)
      if (!item) throw new MemoryError(ERROR_CODES.NOT_FOUND, `账本不存在：${name}`)
      return ok({ name, content: readFileSync(item.path, 'utf8') })
    }

    throw new MemoryError(ERROR_CODES.NOT_FOUND, `接口不存在：${method} ${pathname}`)
  }

  return createServer((req, res) => {
    res.setHeader('x-xingshu-panel', '1')
    Promise.resolve()
      .then(() => handle(req, res))
      .catch((error) => {
        if (res.headersSent) { try { res.end() } catch { /* ignore */ } return }
        try { console.error('[xingshu-memory] 面板错误：', error) } catch { /* ignore */ }
        const status = statusFor(error)
        const code = error instanceof MemoryError ? error.code : (error?.code ?? 'PANEL_ERROR')
        const message = status === 500 ? '面板内部错误，请查看 DSH 日志' : (error?.message ?? String(error))
        sendJson(res, status, { ok: false, error: { code, message } })
      })
  })
}

export async function startPanelServer({ service, getConfig, hostCtx = null, host = '127.0.0.1', port = 4399 }) {
  if (!HOSTS.has(host)) {
    throw new MemoryError(ERROR_CODES.VALIDATION, `面板仅允许绑定 127.0.0.1/localhost，收到：${host}`)
  }
  const server = createPanelServer({ service, getConfig, hostCtx })
  await new Promise((resolve, reject) => {
    const onError = (error) => { server.off('listening', onListen); reject(error) }
    const onListen = () => { server.off('error', onError); resolve() }
    server.once('error', onError)
    server.once('listening', onListen)
    const listenPort = port === undefined || port === null || port === '' ? 4399 : Number(port)
  if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
    throw new MemoryError(ERROR_CODES.VALIDATION, `面板端口非法：${port}`)
  }
  server.listen(listenPort, host)
  })
  const address = server.address()
  const actualPort = typeof address === 'object' && address ? address.port : port
  const url = `http://${host}:${actualPort}`
  const close = () => new Promise((resolve) => {
    try { server.close(() => resolve()) } catch { resolve() }
  })
  return { server, url, port: actualPort, close }
}
