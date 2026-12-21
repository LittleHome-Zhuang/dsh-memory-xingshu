import { randomUUID } from 'node:crypto'
import {
  existsSync, mkdirSync, openSync, readFileSync, readSync, closeSync, readdirSync, renameSync, statSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import * as zlib from 'node:zlib'
import { extractText, findNearDuplicate, makeIdempotencyKey, findByIdempotencyKey } from './capture.js'
import { inferDomain, normalizeDomain, sensitivityForDomain } from '../engine/domains.js'
import { normalizeSubject } from '../engine/attribution.js'

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd]
const PICK_SOURCE = 'pick'
const MAX_TRANSCRIPT_CHARS = 120000
const MAX_LIVE_WORKERS = 20
const MAX_MERGE_DAYS = 60

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function sessionsRoot() {
  return join(dshHome(), 'sessions')
}

function localDay(ms) {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function frameOffsets(buf) {
  const out = []
  for (let i = 0; i + 4 <= buf.length; i += 1) {
    if (buf[i] === ZSTD_MAGIC[0] && buf[i + 1] === ZSTD_MAGIC[1] && buf[i + 2] === ZSTD_MAGIC[2] && buf[i + 3] === ZSTD_MAGIC[3]) out.push(i)
  }
  return out
}

function decompressAll(buf) {
  const frames = frameOffsets(buf)
  if (!frames.length) {
    try { return zlib.zstdDecompressSync(buf).toString('utf8') } catch { return '' }
  }
  const parts = []
  for (let k = 0; k < frames.length; k += 1) {
    const start = frames[k]
    const end = k + 1 < frames.length ? frames[k + 1] : buf.length
    try { parts.push(zlib.zstdDecompressSync(buf.subarray(start, end)).toString('utf8')) } catch { /* skip corrupt frame */ }
  }
  return parts.join('')
}

function readHeadMeta(path) {
  try {
    const st = statSync(path)
    const n = Math.min(st.size, 512 * 1024)
    const fd = openSync(path, 'r')
    const buf = Buffer.alloc(n)
    readSync(fd, buf, 0, n, 0)
    closeSync(fd)
    for (const line of decompressAll(buf).split('\n')) {
      if (!line.trim()) continue
      try {
        const e = JSON.parse(line)
        if (e && e.type === 'session') return e
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return null
}

function readTailMeta(path) {
  const out = { title: '', model: null }
  try {
    const st = statSync(path)
    const n = Math.min(st.size, 1024 * 1024)
    const fd = openSync(path, 'r')
    const buf = Buffer.alloc(n)
    readSync(fd, buf, 0, n, st.size - n)
    closeSync(fd)
    const text = decompressAll(buf)
    const titleMatches = [...text.matchAll(/"type"\s*:\s*"session\/title"[\s\S]{0,500}?"title"\s*:\s*"((?:\\.|[^"\\])*)"/g)]
    if (titleMatches.length) {
      try { out.title = JSON.parse(`"${titleMatches[titleMatches.length - 1][1]}"`) } catch { out.title = titleMatches[titleMatches.length - 1][1] }
    }
    const modelMatches = [...text.matchAll(/"provider"\s*:\s*"([^"]+)"\s*,\s*"model"\s*:\s*"([^"]+)"/g)]
    if (modelMatches.length) out.model = { provider: modelMatches[modelMatches.length - 1][1], model: modelMatches[modelMatches.length - 1][2] }
  } catch { /* ignore */ }
  return out
}

export function findSessionLogs() {
  const root = sessionsRoot()
  const out = []
  let tops = []
  try { tops = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()) } catch { return out }
  for (const top of tops) {
    const direct = join(root, top.name, 'session.v4.jsonl.zstd')
    if (existsSync(direct)) {
      try {
        const st = statSync(direct)
        out.push({ id: top.name, path: direct, mtime: st.mtimeMs, size: st.size })
      } catch { /* ignore */ }
      continue
    }
    let children = []
    try { children = readdirSync(join(root, top.name), { withFileTypes: true }).filter((d) => d.isDirectory()) } catch { continue }
    for (const child of children) {
      const p = join(root, top.name, child.name, 'session.v4.jsonl.zstd')
      if (!existsSync(p)) continue
      try {
        const st = statSync(p)
        out.push({ id: child.name, path: p, mtime: st.mtimeMs, size: st.size })
      } catch { /* ignore */ }
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}

export function readSessionEvents(sessionId) {
  const log = findSessionLogs().find((x) => x.id === sessionId || x.id === `session-${sessionId}` || x.id === sessionId.replace(/^session-/, ''))
  if (!log) return { events: [], error: '找不到这个会话的日志' }
  try {
    const text = decompressAll(readFileSync(log.path))
    const events = []
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let e
      try { e = JSON.parse(line) } catch { continue }
      if (!e || !e.type) continue
      const sourceKind = e.data?.source?.kind || ''
      if (e.type === 'user/message') {
        if (sourceKind !== 'user') continue
        const t = extractText(e.data?.content)
        if (!t) continue
        const ms = Number(e.time) || 0
        events.push({ time: ms, day: localDay(ms), role: 'USER', text: t })
      } else if (e.type === 'assistant/message') {
        const t = extractText(e.data?.message?.content)
        if (!t) continue
        const ms = Number(e.time) || 0
        events.push({ time: ms, day: localDay(ms), role: 'ASSISTANT', text: t })
      }
    }
    return { events, error: '' }
  } catch (e) {
    return { events: [], error: `读取失败：${e?.message || e}` }
  }
}

export function readSessionModel(sessionId) {
  const log = findSessionLogs().find((x) => x.id === sessionId || x.id === `session-${sessionId}` || x.id === sessionId.replace(/^session-/, ''))
  if (!log) return null
  return readTailMeta(log.path).model
}

export function listPickSessions({ limit = 40, workers = [] } = {}) {
  const workerSet = new Set(workers || [])
  return findSessionLogs()
    .filter((x) => !workerSet.has(x.id))
    .slice(0, limit)
    .map((x) => {
      const head = readHeadMeta(x.path) || {}
      const tail = readTailMeta(x.path)
      return {
        id: x.id,
        title: tail.title || x.id,
        cwd: head.cwd || '',
        createdAt: head.createdAt || x.mtime,
        updatedAt: x.mtime,
        model: tail.model || null,
      }
    })
}

export function sessionInfo(sessionId) {
  const sid = String(sessionId || '').trim()
  const log = findSessionLogs().find((x) => x.id === sid || x.id === `session-${sid}` || x.id === sid.replace(/^session-/, ''))
  if (!log) return null
  const head = readHeadMeta(log.path) || {}
  const tail = readTailMeta(log.path)
  return { id: log.id, title: tail.title || log.id, cwd: head.cwd || '', createdAt: head.createdAt || log.mtime, updatedAt: log.mtime, model: tail.model || null }
}

export function buildPickPrompt({ day, transcript, sourceTitle = '' }) {
  return [
    '你是记忆整理员。这是一个真实会话某一天的对话记录，请把其中值得长期记住的内容整理成一条条事实。',
    sourceTitle ? `来源会话：${sourceTitle}` : '',
    `日期：${day}`,
    '',
    '【值得记】用户偏好/身份、被纠正的事实、定下的规矩、项目决策、重要的外部出处。',
    '【不要记】寒暄、一次性操作、能从代码/文件查到的内容、已经明显重复的内容、敏感凭据。',
    '不要把原话整段照抄；每条 memories 只写一个事实，不要把身份和规矩合并。正文使用第三人称，必须以“用户”“助手”或“项目”开头且句式完整，例如“用户的姓名是庄晓佳。”；不要写“我…”，以免被误读为助手身份。',
    '',
    '只输出一个 JSON，不要 markdown 代码块，不要解释：',
    '{"diary":"这一天的一句话短记","memories":[{"kind":"user|feedback|project|reference","subject":"user|assistant|project|third_party|world|unknown","title":"短标题","content":"能独立看懂的事实正文","domain":"global|self|family|work|social|health|finance|reference|other","why":"为什么值得记","how":"以后怎么用"}]}',
    '没有值得记的就输出 {"diary":"","memories":[]}。不要调用任何工具，不要写文件。',
    '',
    '【对话记录】',
    transcript,
  ].filter((x) => x !== '').join('\n')
}

export function buildMergePrompt({ sessions, material }) {
  return [
    '你是记忆整理员。下面是多个会话整理后的日记/档案片段，请把其中跨会话仍然成立、值得长期保留的事实合并成一组记忆。',
    '不要照抄全文；每条 memories 只写一个事实；不同会话里重复的内容只保留一条；矛盾内容不要替人裁决，直接不写。正文使用第三人称，必须以“用户”“助手”或“项目”开头且句式完整，不要写“我…”。',
    '',
    '只输出一个 JSON，不要 markdown 代码块，不要解释：',
    '{"diary":"这次跨会话合并的一句话说明","memories":[{"kind":"user|feedback|project|reference","subject":"user|assistant|project|third_party|world|unknown","title":"短标题","content":"能独立看懂的事实正文","domain":"global|self|family|work|social|health|finance|reference|other","why":"为什么值得记","how":"以后怎么用"}]}',
    '没有值得保留的就输出 {"diary":"","memories":[]}。不要调用任何工具，不要写文件。',
    '',
    '【会话范围】',
    sessions.map((s) => `- ${s.id} ${s.title || ''}`).join('\n'),
    '',
    '【材料】',
    material,
  ].join('\n')
}

export function parsePickResult(text) {
  let s = String(text || '').trim()
  if (!s) return null
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s)
  if (fence) s = fence[1].trim()
  const first = s.indexOf('{')
  const last = s.lastIndexOf('}')
  if (first >= 0 && last > first) s = s.slice(first, last + 1)
  let parsed
  try { parsed = JSON.parse(s) } catch { return null }
  if (!parsed || typeof parsed !== 'object') return null
  const memories = Array.isArray(parsed.memories) ? parsed.memories : []
  return {
    diary: typeof parsed.diary === 'string' ? parsed.diary.trim().slice(0, 2000) : '',
    memories: memories.filter((m) => m && typeof m === 'object').slice(0, 50).map((m) => ({
      kind: ['user', 'feedback', 'project', 'reference'].includes(String(m.kind)) ? String(m.kind) : 'project',
      title: String(m.title ?? '').trim().slice(0, 200),
      content: String(m.content ?? '').trim().slice(0, 4000),
      why: String(m.why ?? '').trim().slice(0, 500),
      how: String(m.how ?? '').trim().slice(0, 500),
      domain: normalizeDomain(m.domain, inferDomain(`${m.title || ''} ${m.content || ''}`)),
      subject: normalizeSubject(m.subject, 'user'),
    })).filter((m) => m.title || m.content),
  }
}

function transcriptOf(events, { maxAssistant } = {}) {
  return events.map((e) => {
    const d = new Date(e.time)
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    let text = String(e.text ?? '')
    // 本地小模型上下文有限：保留用户的完整原话，助手回复只留摘要上下文。
    if (e.role !== 'USER' && Number.isFinite(maxAssistant)) {
      const chars = Array.from(text)
      if (chars.length > maxAssistant) text = `${chars.slice(0, maxAssistant).join('')}…`
    }
    return `[${hh}:${mm}] ${e.role === 'USER' ? '用户' : '助手'}：${text}`
  }).join('\n')
}

// 构造喂给模型的 transcript，同时返回“模型实际看到”的最后一条事件时间戳。
// maxChars 截断掉的消息不能被进度标记成已处理，否则下一轮会跳过它们、静默丢数据。
function transcriptWithProgress(events, { maxAssistant, maxChars } = {}) {
  const parts = []
  let total = 0
  let lastTs = 0
  let boundary = null // 被截断的第一条事件时间，进度应停在它之前
  for (const e of events) {
    const d = new Date(e.time)
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    let text = String(e.text ?? '')
    if (e.role !== 'USER' && Number.isFinite(maxAssistant)) {
      const chars = Array.from(text)
      if (chars.length > maxAssistant) text = `${chars.slice(0, maxAssistant).join('')}…`
    }
    const line = `[${hh}:${mm}] ${e.role === 'USER' ? '用户' : '助手'}：${text}`
    const segment = parts.length ? `\n${line}` : line
    if (maxChars && total + segment.length > maxChars) {
      boundary = Number(e.time) || 0
      break
    }
    parts.push(segment)
    total += segment.length
    lastTs = Math.max(lastTs, Number(e.time) || 0)
  }
  // 有截断时，进度停在“第一条被截断消息之前”，下轮从那里重拾。
  const effectiveTs = boundary && boundary > 0 ? Math.max(0, boundary - 1) : lastTs
  return { text: parts.join(''), lastTs: effectiveTs }
}

function atomicWrite(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, file)
}

function lastAssistantText(agent) {
  try {
    const messages = agent?.session?.deriveMessages?.() || []
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]
      if (!m || m.role !== 'assistant') continue
      const text = extractText(m.content)
      if (text.trim()) return text
    }
  } catch { /* ignore */ }
  return ''
}

function waitForIdle(agent, timeoutMs = 300000) {
  const idle = typeof agent?.whenIdle === 'function' ? agent.whenIdle() : Promise.resolve()
  return new Promise((resolve, reject) => {
    let done = false
    const timer = setTimeout(() => { if (!done) { done = true; reject(new Error(`等待工作会话超时（${Math.round(timeoutMs / 1000)} 秒）`)) } }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    Promise.resolve(idle).then(() => { if (!done) { done = true; clearTimeout(timer); resolve() } }, (e) => { if (!done) { done = true; clearTimeout(timer); reject(e) } })
  })
}

export class PickManager {
  constructor({ service, getConfig, ctx, logger = console }) {
    this.service = service
    this.getConfig = getConfig
    this.ctx = ctx
    this.logger = logger
    this.running = false
    this.stopRequested = false
    this.task = { state: 'idle', sessionId: '', mode: '', currentDay: '', totalDays: 0, doneDays: 0, captured: 0, errors: [], usedModel: null, startedAt: null, finishedAt: null }
    this.modelCache = null
    this.workDir = join(service.dataDir, 'pick-workspace')
    this.progressFile = join(service.dataDir, 'pick-progress.json')
    this.stateFile = join(service.dataDir, 'pick-state.json')
    this.workersFile = join(service.dataDir, 'pick-workers.json')
    this.scheduleTimer = null
    this.scheduleRunning = false
    this.workerHandles = new Map()
    this.closed = false
  }

  startScheduler() {
    if (this.scheduleTimer || this.closed) return
    this.scheduleTimer = setInterval(() => {
      try { this.scheduleTick() } catch { /* ignore */ }
    }, 60 * 1000)
    if (typeof this.scheduleTimer.unref === 'function') this.scheduleTimer.unref()
  }

  close() {
    this.closed = true
    if (this.scheduleTimer) clearInterval(this.scheduleTimer)
    this.scheduleTimer = null
    this.stop()
    // 不主动 dispose 工作会话句柄：保留会话供回看；句柄数量由 rememberWorkerHandle 有界清理。
  }

  readWorkers() {
    try {
      const v = JSON.parse(readFileSync(this.workersFile, 'utf8'))
      return Array.isArray(v) ? v : []
    } catch { return [] }
  }

  writeWorkers(list) {
    try { atomicWrite(this.workersFile, JSON.stringify(list.slice(-200), null, 2) + '\n') } catch { /* ignore */ }
  }

  registerWorker(record) {
    const list = this.readWorkers()
    const row = { status: 'running', startedAt: new Date().toISOString(), ...record }
    const at = list.findIndex((x) => x && x.id === row.id)
    if (at >= 0) list[at] = { ...list[at], ...row }
    else list.push(row)
    this.writeWorkers(list)
    return row
  }

  updateWorker(id, patch) {
    const list = this.readWorkers()
    const at = list.findIndex((x) => x && x.id === id)
    if (at < 0) return null
    list[at] = { ...list[at], ...patch, finishedAt: patch.finishedAt || new Date().toISOString() }
    this.writeWorkers(list)
    return list[at]
  }

  listWorkers() {
    return this.readWorkers().slice().reverse()
  }

  rememberWorkerHandle(id, handle) {
    if (!handle) return
    this.workerHandles.set(id, handle)
    while (this.workerHandles.size > MAX_LIVE_WORKERS) {
      const oldId = this.workerHandles.keys().next().value
      const old = this.workerHandles.get(oldId)
      try { old?.dispose?.() } catch { /* ignore */ }
      this.workerHandles.delete(oldId)
    }
  }

  recordVaultEvent(action, data) {
    try {
      const cfg = this.getConfig?.() || {}
      this.service.store.recordEvent('vault', { action, ...data }, {
        scope: cfg.defaultScope || 'workspace:default',
        time: this.service.now(),
      })
    } catch { /* ignore audit failures */ }
  }

  get agents() {
    try { return typeof this.ctx?.get === 'function' ? this.ctx.get('agents') : undefined } catch { return undefined }
  }

  get llm() {
    try { return typeof this.ctx?.get === 'function' ? this.ctx.get('llm') : undefined } catch { return undefined }
  }

  get defaultModel() {
    try {
      const svc = typeof this.ctx?.get === 'function' ? this.ctx.get('agentDefaultModel') : undefined
      return svc && typeof svc.currentSelection === 'function' ? svc.currentSelection() : null
    } catch { return null }
  }

  readProgress() {
    try { return JSON.parse(readFileSync(this.progressFile, 'utf8')) || { sessions: {}, workers: [] } } catch { return { sessions: {}, workers: [] } }
  }

  writeProgress(p) {
    try { atomicWrite(this.progressFile, JSON.stringify(p, null, 2) + '\n') } catch { /* ignore */ }
  }

  readState() {
    try { return JSON.parse(readFileSync(this.stateFile, 'utf8')) || { workers: [] } } catch { return { workers: [] } }
  }

  writeState(s) {
    try { atomicWrite(this.stateFile, JSON.stringify(s, null, 2) + '\n') } catch { /* ignore */ }
  }

  status() {
    return {
      running: this.running,
      stopRequested: this.stopRequested,
      task: this.task,
      available: typeof this.agents?.create === 'function',
      modelSelected: { provider: this.getConfig().pick?.provider || '', model: this.getConfig().pick?.model || '' },
      schedule: this.getConfig().pick?.schedule || null,
      workerCount: this.readWorkers().length,
      progress: this.readProgress().sessions || {},
    }
  }

  async listSessions(limit = 40) {
    const workers = [...new Set([...(this.readProgress().workers || []), ...(this.readState().workers || [])])]
    return listPickSessions({ limit, workers })
  }

  async listModels() {
    const out = { providers: [], selected: { provider: this.getConfig().pick?.provider || '', model: this.getConfig().pick?.model || '' }, default: this.defaultModel }
    try {
      const llm = this.llm
      const providers = llm && typeof llm.listProviders === 'function' ? (llm.listProviders() || []) : []
      for (const p of providers) {
        const item = { id: p.id, name: p.name || p.id, models: [] }
        try {
          const models = await llm.listModels(p.id)
          item.models = (models || []).map((m) => ({ id: m.id, name: m.name || m.id }))
        } catch { /* ignore provider errors */ }
        out.providers.push(item)
      }
    } catch (e) {
      out.error = e?.message || String(e)
    }
    this.modelCache = out
    return out
  }

  async setModel({ provider, model }) {
    const p = String(provider || '').trim()
    const m = String(model || '').trim()
    if ((p && !m) || (!p && m)) throw new Error('请同时选择 provider 和 model')
    this.service.updateConfig({ pick: { provider: p, model: m } })
    return { provider: p, model: m }
  }

  resolveModel(sessionId) {
    const cfg = this.getConfig()
    const chosen = cfg.pick || {}
    if (chosen.provider && chosen.model) return { provider: chosen.provider, model: chosen.model, source: '手动选择' }
    const src = readSessionModel(sessionId)
    if (src?.provider && src?.model) return { provider: src.provider, model: src.model, source: '源会话' }
    const d = this.defaultModel
    if (d?.provider && d?.model) return { provider: d.provider, model: d.model, source: '默认模型' }
    return null
  }

  async start({ sessionId, mode = 'full' }) {
    if (this.running) throw new Error('拾星已经在运行')
    const sid = String(sessionId || '').trim()
    if (!sid) throw new Error('请选择源会话')
    const log = findSessionLogs().find((x) => x.id === sid || x.id === `session-${sid}` || x.id === sid.replace(/^session-/, ''))
    if (!log) throw new Error('找不到这个会话的日志')
    const model = this.resolveModel(sid)
    if (!model) throw new Error('取不到模型：请先选择模型，或源会话/主会话有默认模型')
    if (typeof this.agents?.create !== 'function') throw new Error('这台 DSH 不支持新建会话')
    const info = sessionInfo(sid) || { id: log.id, title: log.id }
    const sourceId = info.id
    this.running = true
    this.stopRequested = false
    this.task = {
      state: 'running',
      sourceSessionId: sourceId,
      sourceTitle: info.title,
      mode: mode === 'today' ? 'today' : 'full',
      currentDay: '',
      totalDays: 0,
      doneDays: 0,
      captured: 0,
      errors: [],
      usedModel: model,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    }
    void this.run({ sourceId, sourceTitle: info.title, mode: this.task.mode, model }).catch((e) => {
      this.task.errors.push(e?.message || String(e))
      this.logger?.warn?.(`[xingshu-memory] 拾星失败：${e?.message || e}`)
    }).finally(() => {
      this.running = false
      this.stopRequested = false
      this.task.state = this.task.state === 'stopped' ? 'stopped' : (this.task.errors.length ? 'failed' : 'done')
      this.task.finishedAt = new Date().toISOString()
    })
    return { started: true, task: this.task }
  }

  stop() {
    if (this.running) this.stopRequested = true
    return { stopRequested: this.stopRequested, running: this.running }
  }

  async startLatest({ mode = 'full' } = {}) {
    const workers = new Set([...(this.readProgress().workers || []), ...(this.readState().workers || [])])
    const log = findSessionLogs().find((x) => !workers.has(x.id))
    if (!log) throw new Error('没有可拾星的会话')
    return this.start({ sessionId: log.id, mode })
  }

  async startAndWait({ sessionId, mode }) {
    await this.start({ sessionId, mode })
    const startAt = Date.now()
    while (this.running && Date.now() - startAt < 6 * 60 * 60 * 1000) {
      if (this.closed || this.stopRequested) break
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    return this.task
  }

  scheduleTick() {
    const cfg = this.getConfig?.() || {}
    const sched = cfg.pick?.schedule || {}
    if (this.closed || !sched.enabled || this.running || this.scheduleRunning) return
    const now = new Date()
    if (now.getHours() !== Number(sched.hour) || now.getMinutes() !== Number(sched.minute)) return
    const today = localDay(now.getTime())
    const progress = this.readProgress()
    progress.schedule = progress.schedule || {}
    if (progress.schedule.lastDay === today) return
    progress.schedule = { lastDay: today, at: new Date().toISOString(), mode: sched.mode || 'today' }
    this.writeProgress(progress)
    void this.runScheduleBatch(sched, today).catch((e) => {
      this.logger?.warn?.(`[xingshu-memory] 定时拾星失败：${e?.message || e}`)
    })
  }

  async runScheduleBatch(sched, day) {
    this.scheduleRunning = true
    try {
      const sessions = await this.listSessions(100)
      const max = Math.max(1, Math.min(20, Number(sched.maxSessions) || 1))
      const mode = sched.mode === 'full' ? 'full' : 'today'
      const targets = sessions.slice(0, max)
      for (const s of targets) {
        if (this.closed || this.stopRequested) break
        await this.startAndWait({ sessionId: s.id, mode })
      }
      this.recordVaultEvent('pick-schedule', { day, mode, sessions: targets.map((x) => x.id) })
    } finally {
      this.scheduleRunning = false
    }
  }

  async run({ sourceId, sourceTitle, mode, model }) {
    const { events, error } = readSessionEvents(sourceId)
    if (error) throw new Error(error)
    const progress = this.readProgress()
    progress.sessions = progress.sessions || {}
    progress.workers = progress.workers || []
    const prog = progress.sessions[sourceId] || { lastDay: '', lastTs: 0 }
    const today = localDay(Date.now())
    const groups = new Map()
    for (const ev of events) {
      if (mode === 'today' && ev.day !== today) continue
      if (prog.lastDay && ev.day < prog.lastDay) continue
      if (prog.lastDay && ev.day === prog.lastDay && ev.time <= Number(prog.lastTs || 0)) continue
      if (!groups.has(ev.day)) groups.set(ev.day, [])
      groups.get(ev.day).push(ev)
    }
    const days = [...groups.keys()].sort()
    this.task.totalDays = days.length
    for (const day of days) {
      if (this.stopRequested) { this.task.state = 'stopped'; break }
      this.task.currentDay = day
      const dayEvents = groups.get(day)
      await this.processDay({ sourceId, sourceTitle, day, events: dayEvents, model, progress })
      this.task.doneDays += 1
    }
    if (!days.length && this.task.state === 'running') this.task.state = 'noop'
  }

  async callDirectModel({ model, prompt, timeoutMs = 900000 }) {
    const llm = this.llm
    if (!llm || typeof llm.stream !== 'function') throw new Error('当前宿主不支持直接调用模型')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    let text = ''
    try {
      for await (const chunk of llm.stream({
        provider: model.provider,
        model: model.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        temperature: 0.2,
        maxTokens: 2048,
        signal: controller.signal,
      })) {
        if (chunk && chunk.type === 'text-delta') text += chunk.text || ''
      }
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`本地模型超时（${Math.round(timeoutMs / 1000)} 秒）`)
      throw error
    } finally {
      clearTimeout(timer)
    }
    return text
  }

  async processDay({ sourceId, sourceTitle, day, events, model, progress }) {
    const cfg = this.getConfig()
    const direct = cfg.pick?.direct === true && this.llm && typeof this.llm.stream === 'function'
    const transcript = transcriptOf(events)
    const maxChars = Math.max(500, Math.min(MAX_TRANSCRIPT_CHARS, Number(cfg.pick?.maxTranscriptChars) || MAX_TRANSCRIPT_CHARS))
    // 用带进度信息的版本：进度只推进到模型实际看到的最后一条消息，
    // 被 maxChars 截断的消息下一轮重新处理，避免静默漏数据。
    const promptInput = transcriptWithProgress(events, {
      maxAssistant: direct ? 300 : undefined,
      maxChars,
    })
    const prompt = buildPickPrompt({ day, transcript: promptInput.text, sourceTitle })
    let handle = null
    let agent = null
    let newId = `direct-${randomUUID()}`
    if (!direct) {
      const agents = this.agents
      if (!agents || typeof agents.create !== 'function') throw new Error('这台 DSH 不支持新建会话')
      mkdirSync(this.workDir, { recursive: true })
      newId = `session-${randomUUID()}`
      handle = await agents.create({
        sessionId: newId,
        meta: { cwd: this.workDir, agentPreset: 'standard' },
        agentOptions: { provider: model.provider, model: model.model },
      })
      agent = handle?.agent
      if (!agent || typeof agent.followup !== 'function') {
        try { handle?.dispose?.() } catch { /* ignore */ }
        throw new Error('新会话没起来')
      }
      const state = this.readState()
      state.workers = [...new Set([...(state.workers || []), newId])].slice(-200)
      this.writeState(state)
      if (!this.readProgress().workers?.includes(newId)) {
        progress.workers = [...new Set([...(progress.workers || []), newId])].slice(-200)
      }
      this.rememberWorkerHandle(newId, handle)
    }
    this.registerWorker({
      id: newId,
      kind: direct ? 'direct' : 'day',
      sourceSession: sourceId,
      sourceTitle,
      day,
      model: `${model.provider}/${model.model}`,
      title: `拾星 · ${String(sourceTitle || sourceId).slice(0, 30)} · ${day}`,
    })
    let completed = false
    try {
      let reply = ''
      if (direct) {
        reply = await this.callDirectModel({ model, prompt })
      } else {
        try {
          const titleSvc = typeof this.ctx?.get === 'function' ? this.ctx.get('sessionTitle') : undefined
          if (titleSvc && typeof titleSvc.rename === 'function' && agent.session) {
            titleSvc.rename(agent.session, `拾星 · ${String(sourceTitle || sourceId).slice(0, 30)} · ${day}`)
          }
        } catch { /* ignore title */ }
        agent.followup({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: prompt }],
          source: { kind: 'plugin:xingshu-pick' },
        })
        await waitForIdle(agent, 300000)
        reply = lastAssistantText(agent)
      }
      if (this.stopRequested) { this.task.state = 'stopped'; return }
      const parsed = parsePickResult(reply)
      if (!parsed) throw new Error('模型没有返回可解析的记忆 JSON')
      const root = this.service.vault?.dir?.() || join(this.service.dataDir, 'vault')
      const safeId = String(sourceId).replace(/[^A-Za-z0-9_.-]/g, '_')
      const rawPath = join(root, '原始对话', safeId, `${day}.txt`)
      const diaryPath = join(root, '日记', safeId, `${day}.md`)
      atomicWrite(rawPath, `${transcript}\n`)
      atomicWrite(diaryPath, `# ${day}\n\n${parsed.diary || '（这一天没有写日记）'}\n`)
      this.recordVaultEvent('write-diary', { sourceSession: sourceId, day, path: diaryPath })
      this.recordVaultEvent('write-transcript', { sourceSession: sourceId, day, path: rawPath })
      let nearSkipped = 0
      for (const item of parsed.memories) {
        const content = item.content || item.title
        if (!content.trim()) continue
        const title = (item.title || content.split(/\r?\n/)[0] || '拾星摘录').slice(0, 200)
        // §4.4 幂等：稳定来源标识（会话+日期）+ 抽取项，不含时间戳；重复拾星不产生第二份证据。
        const idemKey = makeIdempotencyKey('pick', `${sourceId}|${day}`, item.kind || '', title, content)
        if (findByIdempotencyKey(this.service, { scope: cfg.defaultScope || 'workspace:default', key: idemKey })) {
          nearSkipped += 1
          continue
        }
        const near = findNearDuplicate(this.service, {
          scope: cfg.defaultScope || 'workspace:default',
          text: `${title} ${content}`,
          threshold: 0.86,
        })
        if (near) { nearSkipped += 1; continue }
        const r = await this.service.remember({
          title,
          content,
          domain: item.domain || inferDomain(`${title} ${content}`),
          subject: item.subject || 'user',
          scope: cfg.defaultScope || 'workspace:default',
          tags: ['拾星', `记忆类:${item.kind}`],
          source: PICK_SOURCE,
          meta: {
            pick: {
              sourceSession: sourceId,
              day,
              idempotencyKey: idemKey,
              kind: item.kind,
              why: item.why || '',
              how: item.how || '',
              sourceKind: 'pick',
              subject: item.subject || 'user',
              domain: item.domain || inferDomain(`${title} ${content}`),
              sensitivity: sensitivityForDomain(item.domain || inferDomain(`${title} ${content}`)),
              model: `${model.provider}/${model.model}`,
            },
          },
        }, {
          source: PICK_SOURCE,
          sessionId: null,
          workspaceScope: String(cfg.defaultScope || '').startsWith('workspace:') ? cfg.defaultScope : 'workspace:default',
          autoAccept: true,
          skipEvidence: true,
        })
        if (!r.duplicate) this.task.captured += 1
      }
      this.task.nearSkipped = (Number(this.task.nearSkipped) || 0) + nearSkipped
      // 进度只推进到模型实际看到的那条消息的时间戳；被截断的消息下一轮重拾。
      const maxTs = promptInput.lastTs
      progress.sessions = progress.sessions || {}
      progress.sessions[sourceId] = { lastDay: day, lastTs: maxTs, at: new Date().toISOString() }
      this.writeProgress(progress)
      completed = true
      this.updateWorker(newId, {
        status: 'done',
        captured: this.task.captured,
        diaryPath,
        rawPath,
      })
      try { await this.service.vault?.sync?.() } catch { /* ignore vault sync */ }
    } finally {
      if (agent) try { await this.ctx?.get?.('sessions')?.flush?.(agent.session) } catch { /* ignore */ }
      if (!completed) this.updateWorker(newId, { status: 'failed' })
      // 保留工作会话供侧栏回看；句柄保留最近 20 个，更多时释放最早的句柄。
    }
  }

  async mergeSessions({ sessionIds } = {}) {
    if (this.running) throw new Error('拾星已经在运行')
    let ids = []
    if (Array.isArray(sessionIds)) ids = sessionIds
    else if (typeof sessionIds === 'string') ids = sessionIds.split(/[,，\s]+/).filter(Boolean)
    ids = [...new Set(ids.map((x) => String(x).trim()).filter(Boolean))]
    if (ids.length < 2) throw new Error('合并整理至少需要两个会话 id')
    const model = this.resolveModel(ids[0])
    if (!model) throw new Error('取不到模型：请先选择模型，或源会话/主会话有默认模型')
    if (typeof this.agents?.create !== 'function') throw new Error('这台 DSH 不支持新建会话')

    const cfg = this.getConfig()
    const root = this.service.vault?.dir?.() || join(this.service.dataDir, 'vault')
    const infos = ids.map((id) => {
      const info = sessionInfo(id) || { id, title: id }
      return { id: info.id, title: info.title || id }
    })
    const material = []
    for (const info of infos) {
      const safe = String(info.id).replace(/[^A-Za-z0-9_.-]/g, '_')
      const diaryDir = join(root, '日记', safe)
      const rawDir = join(root, '原始对话', safe)
      const files = []
      for (const [dir, ext, label] of [[diaryDir, '.md', '日记'], [rawDir, '.txt', '原始对话']]) {
        try {
          for (const name of readdirSync(dir).filter((x) => x.endsWith(ext)).sort().slice(-MAX_MERGE_DAYS)) {
            files.push({ dir, name, label, text: readFileSync(join(dir, name), 'utf8') })
          }
        } catch { /* ignore */ }
      }
      if (files.length) {
        material.push(`【${info.title}｜${info.id}】`)
        for (const f of files) material.push(`--- ${f.label} ${f.name} ---\n${f.text}`)
      } else {
        const { events } = readSessionEvents(info.id)
        const text = transcriptOf(events).slice(-20000)
        material.push(`【${info.title}｜${info.id}】\n${text}`)
      }
    }

    const day = localDay(Date.now())
    const direct = cfg.pick?.direct === true && this.llm && typeof this.llm.stream === 'function'
    const maxChars = Math.max(500, Math.min(MAX_TRANSCRIPT_CHARS, Number(cfg.pick?.maxTranscriptChars) || MAX_TRANSCRIPT_CHARS))
    const newId = direct ? `direct-${randomUUID()}` : `session-${randomUUID()}`
    let handle = null
    this.running = true
    this.stopRequested = false
    this.task = {
      state: 'running',
      mode: 'merge',
      sourceSessionId: '',
      sourceTitle: `${infos.length} 个会话合并`,
      currentDay: day,
      totalDays: 1,
      doneDays: 0,
      captured: 0,
      nearSkipped: 0,
      evidenceSkipped: 0,
      errors: [],
      usedModel: model,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    }
    try {
      const prompt = buildMergePrompt({ sessions: infos, material: material.join('\n\n').slice(0, direct ? maxChars : MAX_TRANSCRIPT_CHARS) })
      let parsed
      if (direct) {
        this.registerWorker({
          id: newId,
          kind: 'merge-direct',
          sourceSessions: ids,
          sourceTitle: this.task.sourceTitle,
          day,
          model: `${model.provider}/${model.model}`,
          title: `拾星合并 · ${infos.length} 个会话 · ${day}`,
        })
        const reply = await this.callDirectModel({ model, prompt })
        if (this.stopRequested) { this.task.state = 'stopped'; return { task: this.task } }
        parsed = parsePickResult(reply)
      } else {
        handle = await this.agents.create({
          sessionId: newId,
          meta: { cwd: this.workDir, agentPreset: 'standard' },
          agentOptions: { provider: model.provider, model: model.model },
        })
        const agent = handle?.agent
        if (!agent || typeof agent.followup !== 'function') throw new Error('新会话没起来')
        this.registerWorker({
          id: newId,
          kind: 'merge',
          sourceSessions: ids,
          sourceTitle: this.task.sourceTitle,
          day,
          model: `${model.provider}/${model.model}`,
          title: `拾星合并 · ${infos.length} 个会话 · ${day}`,
        })
        this.rememberWorkerHandle(newId, handle)
        try {
          const titleSvc = typeof this.ctx?.get === 'function' ? this.ctx.get('sessionTitle') : undefined
          if (titleSvc && typeof titleSvc.rename === 'function' && agent.session) {
            titleSvc.rename(agent.session, `拾星合并 · ${infos.length} 个会话 · ${day}`)
          }
        } catch { /* ignore title */ }
        agent.followup({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: prompt }],
          source: { kind: 'plugin:xingshu-merge' },
        })
        await waitForIdle(agent, 300000)
        if (this.stopRequested) { this.task.state = 'stopped'; return { task: this.task } }
        parsed = parsePickResult(lastAssistantText(agent))
      }
      if (!parsed) throw new Error('模型没有返回可解析的合并 JSON')
      const mergedDir = join(root, '日记', '_合并')
      const diaryPath = join(mergedDir, `${day}.md`)
      atomicWrite(diaryPath, `# ${day} · 跨会话合并\n\n${parsed.diary || '（这一次没有生成合并日记）'}\n`)
      this.recordVaultEvent('write-diary', { merge: true, sourceSessions: ids, day, path: diaryPath })
      for (const item of parsed.memories) {
        const content = item.content || item.title
        if (!content.trim()) continue
        const title = (item.title || content.split(/\r?\n/)[0] || '合并摘录').slice(0, 200)
        // §4.4 幂等：合并来源标识（会话集合+日期），合并日记不当新佐证。
        const idemKey = makeIdempotencyKey('pick-merge', `${[...ids].sort().join(',')}|${day}`, item.kind || '', title, content)
        if (findByIdempotencyKey(this.service, { scope: cfg.defaultScope || 'workspace:default', key: idemKey })) {
          this.task.nearSkipped += 1
          continue
        }
        const near = findNearDuplicate(this.service, {
          scope: cfg.defaultScope || 'workspace:default',
          text: `${title} ${content}`,
          threshold: 0.86,
        })
        if (near) { this.task.nearSkipped += 1; continue }
        const r = await this.service.remember({
          title,
          content,
          domain: item.domain || inferDomain(`${title} ${content}`),
          subject: item.subject || 'user',
          scope: cfg.defaultScope || 'workspace:default',
          tags: ['拾星', '合并整理', `记忆类:${item.kind}`],
          source: PICK_SOURCE,
          meta: {
            pick: {
              sourceSessions: ids,
              day,
              idempotencyKey: idemKey,
              kind: item.kind,
              why: item.why || '',
              how: item.how || '',
              sourceKind: 'merge',
              subject: item.subject || 'user',
              domain: item.domain || inferDomain(`${title} ${content}`),
              sensitivity: sensitivityForDomain(item.domain || inferDomain(`${title} ${content}`)),
              model: `${model.provider}/${model.model}`,
              merge: true,
            },
          },
        }, {
          source: PICK_SOURCE,
          sessionId: null,
          workspaceScope: String(cfg.defaultScope || '').startsWith('workspace:') ? cfg.defaultScope : 'workspace:default',
          autoAccept: true,
          skipEvidence: true,
        })
        if (!r.duplicate) this.task.captured += 1
      }
      this.recordVaultEvent('pick-merge', { day, sessions: ids, captured: this.task.captured })
      this.task.doneDays = 1
      this.updateWorker(newId, { status: 'done', captured: this.task.captured, diaryPath })
      try { await this.service.vault?.sync?.() } catch { /* ignore vault sync */ }
      return { task: this.task }
    } catch (e) {
      this.task.errors.push(e?.message || String(e))
      if (newId) this.updateWorker(newId, { status: 'failed' })
      throw e
    } finally {
      this.running = false
      this.stopRequested = false
      this.task.state = this.task.state === 'stopped' ? 'stopped' : (this.task.errors.length ? 'failed' : 'done')
      this.task.finishedAt = new Date().toISOString()
    }
  }
}

export { PICK_SOURCE }
