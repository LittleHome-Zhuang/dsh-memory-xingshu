import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { parsePickResult } from './pick.js'
import { findNearDuplicate, makeIdempotencyKey, findByIdempotencyKey } from './capture.js'
import { inferDomain, sensitivityForDomain } from '../engine/domains.js'

const MAX_DOC_CHARS = 200000
const CLOUD_CHUNK_CHARS = 6000
const LOCAL_CHUNK_CHARS = 1500

function atomicWrite(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, file)
}

function safeName(value) {
  const base = basename(String(value || 'document.txt')).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
  return base.slice(-120) || 'document.txt'
}

function cleanDocumentText(text, filename = '') {
  let s = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (/\.(html?|xhtml)$/i.test(filename)) {
    s = s
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&amp;/gi, '&')
  }
  return s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

function splitChunks(text, maxChars) {
  const chars = Array.from(String(text))
  const max = Math.max(500, Number(maxChars) || 1500)
  const out = []
  let start = 0
  while (start < chars.length) {
    let end = Math.min(chars.length, start + max)
    if (end < chars.length) {
      const window = chars.slice(start, end)
      let breakAt = -1
      for (let i = window.length - 1; i >= Math.floor(window.length * 0.55); i -= 1) {
        if ('\n。！？.!?；;'.includes(window[i])) { breakAt = i; break }
      }
      if (breakAt > 0) end = start + breakAt + 1
    }
    const piece = chars.slice(start, end).join('').trim()
    if (piece) out.push(piece)
    start = end
  }
  return out
}

export function buildDocumentPrompt({ title = '', filename = '', chunk = '', index = 1, total = 1 }) {
  return [
    '你是文档记忆整理员。',
    title ? `文档标题：${title}` : '',
    filename ? `文件名：${filename}` : '',
    `以下是文档片段（第 ${index}/${total} 段）。`,
    '',
    '【值得记】用户身份/偏好、被纠正的事实、长期规矩、项目决策、重要外部出处。',
    '【不要记】目录/格式说明、寒暄、一次性操作、可从原文直接查到的琐碎内容、密钥和凭据。',
    '每条 memories 只写一个独立事实，不要把身份和规矩合并；最多 12 条。',
    '正文使用第三人称，必须以“用户”“助手”或“项目”开头且句式完整，不要写“我”或“你”。',
    '不要输出 evidence、原话或引文字段；正文本身必须能独立看懂。',
    '',
    '只输出一个 JSON，不要 markdown 代码块，不要解释：',
    '{"diary":"本段一句话摘要","memories":[{"kind":"user|feedback|project|reference","subject":"user|assistant|project|third_party|world|unknown","title":"短标题","content":"能独立看懂的事实正文","domain":"global|self|family|work|social|health|finance|reference|other","why":"为什么值得记","how":"以后怎么用"}]}',
    '没有值得记的就输出 {"diary":"","memories":[]}。不要调用任何工具，不要写文件。',
    '',
    '【文档片段】',
    chunk,
  ].filter(Boolean).join('\n')
}

export class DocumentImportManager {
  constructor({ service, getConfig, ctx, logger = console }) {
    this.service = service
    this.getConfig = getConfig
    this.ctx = ctx
    this.logger = logger
    this.running = false
    this.stopRequested = false
    this.job = null
    this.stateFile = join(service.dataDir, 'import-state.json')
    this.job = this.readState()
    if (this.job && this.job.state === 'running') {
      this.job.state = 'interrupted'
      this.job.errors = [...(this.job.errors || []), '上次导入被中断']
    }
  }

  get llm() {
    try { return typeof this.ctx?.get === 'function' ? this.ctx.get('llm') : undefined } catch { return undefined }
  }

  readState() {
    try {
      const data = JSON.parse(readFileSync(this.stateFile, 'utf8'))
      return data && typeof data === 'object' ? (data.job || null) : null
    } catch { return null }
  }

  saveState() {
    try {
      atomicWrite(this.stateFile, JSON.stringify({ job: this.job }, null, 2) + '\n')
    } catch { /* ignore */ }
  }

  status() {
    return { running: this.running, stopRequested: this.stopRequested, job: this.job || null }
  }

  stop() {
    if (this.running) this.stopRequested = true
    return { stopRequested: this.stopRequested, running: this.running }
  }

  close() {
    this.stop()
  }

  resolveModel(selection = {}) {
    const provider = String(selection.provider || '').trim()
    const model = String(selection.model || '').trim()
    if (provider && model) return { provider, model }
    const cfg = this.getConfig?.() || {}
    if (cfg.pick?.provider && cfg.pick?.model) return { provider: cfg.pick.provider, model: cfg.pick.model }
    try {
      const d = this.ctx?.get?.('agentDefaultModel')?.currentSelection?.()
      if (d?.provider && d?.model) return { provider: d.provider, model: d.model }
    } catch { /* ignore */ }
    return null
  }

  async chunkCharsFor(model) {
    const provider = String(model?.provider || '')
    let chars = CLOUD_CHUNK_CHARS
    try {
      const info = await this.llm?.resolveModelInfo?.(model.provider, model.model)
      const window = Number(info?.context?.contextWindow || info?.contextWindow || 0)
      if (window > 0) {
        chars = Math.max(500, Math.min(CLOUD_CHUNK_CHARS, Math.floor((window - 1800) * 0.65)))
      }
    } catch { /* use default */ }
    if (/^local/i.test(provider)) chars = Math.min(chars, LOCAL_CHUNK_CHARS)
    return chars
  }

  async callModel({ model, prompt, timeoutMs = 900000 }) {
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

  recordVaultEvent(action, data) {
    try {
      const cfg = this.getConfig?.() || {}
      this.service.store.recordEvent('import', { action, ...data }, {
        scope: cfg.defaultScope || 'workspace:default',
        time: this.service.now(),
      })
    } catch { /* ignore */ }
  }

  start({ filename = 'document.txt', title = '', text = '', provider = '', model = '' } = {}) {
    if (this.running) throw new Error('已有文档导入任务在运行')
    const name = safeName(filename)
    let content = cleanDocumentText(text, name)
    if (!content) throw new Error('文档内容为空')
    if (Array.from(content).length > MAX_DOC_CHARS) throw new Error(`文档过长（最多 ${MAX_DOC_CHARS} 字）`)
    const selected = this.resolveModel({ provider, model })
    if (!selected) throw new Error('取不到模型：请先在拾星模型里选择一个模型，或选择 agent 默认模型')
    if (!this.llm || typeof this.llm.stream !== 'function') throw new Error('当前宿主不支持直接调用模型')

    const jobId = `doc-${Date.now()}-${randomUUID().slice(0, 8)}`
    this.job = {
      id: jobId,
      state: 'running',
      filename: name,
      title: String(title || name.replace(/\.[^.]+$/, '') || name).slice(0, 200),
      model: `${selected.provider}/${selected.model}`,
      chars: Array.from(content).length,
      chunkChars: 0,
      totalChunks: 0,
      doneChunks: 0,
      currentChunk: 0,
      captured: 0,
      nearSkipped: 0,
      evidenceSkipped: 0,
      errors: [],
      documentPath: '',
      summaryPath: '',
      startedAt: new Date().toISOString(),
      finishedAt: null,
    }
    this.running = true
    this.stopRequested = false
    this.saveState()
    void this.run({ jobId, content, name, title: this.job.title, model: selected }).catch((error) => {
      if (this.job?.id !== jobId) return
      this.job.state = this.job.state === 'stopped' ? 'stopped' : 'failed'
      this.job.errors = [...(this.job.errors || []), error?.message || String(error)].slice(-30)
      this.job.finishedAt = new Date().toISOString()
      this.saveState()
    }).finally(() => {
      if (this.job?.id === jobId) this.running = false
      this.stopRequested = false
    })
    return this.status()
  }

  async run({ jobId, content, name, title, model }) {
    const cfg = this.getConfig?.() || {}
    const root = this.service.vault?.dir?.() || join(this.service.dataDir, 'vault')
    const docDir = join(root, '导入文档', jobId)
    const docPath = join(docDir, name)
    mkdirSync(docDir, { recursive: true })
    atomicWrite(docPath, `${content}\n`)
    this.job.documentPath = docPath
    this.recordVaultEvent('write-document', { jobId, filename: name, path: docPath })
    const chunkSize = await this.chunkCharsFor(model)
    const chunks = splitChunks(content, chunkSize)
    this.job.chunkChars = chunkSize
    this.job.totalChunks = chunks.length
    this.job.state = 'running'
    this.saveState()

    const summaries = []
    for (let i = 0; i < chunks.length; i += 1) {
      if (this.stopRequested) { this.job.state = 'stopped'; break }
      this.job.currentChunk = i + 1
      this.saveState()
      const prompt = buildDocumentPrompt({ title, filename: name, chunk: chunks[i], index: i + 1, total: chunks.length })
      let parsed = null
      try {
        const reply = await this.callModel({ model, prompt })
        parsed = parsePickResult(reply)
        if (!parsed) throw new Error('模型没有返回可解析的 JSON')
      } catch (error) {
        this.job.errors = [...(this.job.errors || []), `第 ${i + 1} 段：${error?.message || String(error)}`].slice(-30)
        this.job.doneChunks = i + 1
        this.saveState()
        continue
      }
      summaries.push(`## 第 ${i + 1} 段\n${parsed.diary || ''}`)
      let nearSkipped = 0
      for (const item of parsed.memories) {
        const memoryContent = item.content || item.title
        if (!String(memoryContent || '').trim()) continue
        const memoryTitle = (item.title || String(memoryContent).split(/\r?\n/)[0] || '文档摘录').slice(0, 200)
        const domain = item.domain || inferDomain(`${memoryTitle} ${memoryContent}`)
        // §4.4 幂等：稳定来源标识（文件名+标题）+ 抽取项；重复导入同一文档不产生第二份证据。
        const idemKey = makeIdempotencyKey('import', `${name}|${title}`, item.kind || '', memoryTitle, memoryContent)
        if (findByIdempotencyKey(this.service, { scope: cfg.defaultScope || 'workspace:default', key: idemKey })) {
          nearSkipped += 1
          continue
        }
        const near = findNearDuplicate(this.service, {
          scope: cfg.defaultScope || 'workspace:default',
          text: `${memoryTitle} ${memoryContent}`,
          threshold: 0.86,
        })
        if (near) { nearSkipped += 1; continue }
        const r = await this.service.remember({
          title: memoryTitle,
          content: memoryContent,
          domain,
          subject: item.subject || 'user',
          scope: cfg.defaultScope || 'workspace:default',
          tags: ['文档导入', `记忆类:${item.kind}`],
          source: 'import',
          meta: {
            document: {
              idempotencyKey: idemKey,
              jobId,
              filename: name,
              title,
              chunk: i + 1,
              totalChunks: chunks.length,
              model: `${model.provider}/${model.model}`,
            },
          },
        }, {
          source: 'import',
          sessionId: null,
          workspaceScope: String(cfg.defaultScope || '').startsWith('workspace:') ? cfg.defaultScope : 'workspace:default',
          autoAccept: true,
          skipEvidence: true,
        })
        if (!r.duplicate) this.job.captured += 1
      }
      this.job.nearSkipped += nearSkipped
      this.job.doneChunks = i + 1
      this.saveState()
    }

    const summaryPath = join(docDir, '提取摘要.md')
    atomicWrite(summaryPath, `# 文档导入：${title}\n\n文件：${name}\n\n${summaries.join('\n\n') || '（没有生成摘要）'}\n`)
    this.job.summaryPath = summaryPath
    this.recordVaultEvent('write-import-summary', { jobId, filename: name, path: summaryPath })
    if (this.job.state !== 'stopped') {
      this.job.state = (this.job.errors.length && this.job.captured === 0) ? 'failed' : 'done'
    }
    this.job.finishedAt = new Date().toISOString()
    this.saveState()
    try { await this.service.vault?.sync?.() } catch { /* ignore */ }
  }
}
