import {
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { inferDomain, normalizeDomain, normalizeSensitivity, sensitivityForDomain } from './domains.js'
import { memorySubject, normalizeSubject } from './attribution.js'


function expandDir(raw, fallback) {
  const s = String(raw || '').trim()
  if (!s) return fallback
  if (s === '~') return homedir()
  if (s.startsWith('~/') || s.startsWith('~\\')) return resolve(homedir(), s.slice(2))
  return resolve(s)
}

function safePart(value) {
  return String(value || 'x').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^_+|_+$/g, '') || 'x'
}

function sha1(text) {
  return createHash('sha1').update(String(text)).digest('hex')
}

function scopeDirName(scope) {
  const s = String(scope || 'global')
  return `${safePart(s).slice(0, 48)}-${createHash('sha1').update(s).digest('hex').slice(0, 8)}`
}

function atomicWrite(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, file)
}

function parseFrontMatter(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!src.startsWith('---\n')) return { fields: {}, body: src }
  const end = src.indexOf('\n---\n', 4)
  if (end < 0) return { fields: {}, body: src }
  const head = src.slice(4, end)
  const fields = {}
  for (const line of head.split('\n')) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    const raw = line.slice(idx + 1).trim()
    let value = raw
    try { value = JSON.parse(raw) } catch { /* plain value */ }
    fields[key] = value
  }
  return { fields, body: src.slice(end + 5) }
}

function parseMemoryFile(text) {
  const { fields, body } = parseFrontMatter(text)
  const tags = Array.isArray(fields.tags)
    ? fields.tags.map((x) => String(x).trim()).filter(Boolean)
    : (typeof fields.tags === 'string' ? fields.tags.split(/[,，]/).map((x) => x.trim()).filter(Boolean) : [])
  let content = body
  if (content.endsWith('\n')) content = content.slice(0, -1)
  return {
    id: fields.id != null ? String(fields.id) : '',
    title: fields.title != null ? String(fields.title) : '',
    persistence: fields.persistence != null ? String(fields.persistence) : 'temporal',
    status: fields.status != null ? String(fields.status) : '',
    scope: fields.scope != null ? String(fields.scope) : '',
    tags,
    subject: fields.subject != null ? String(fields.subject) : '',
    domain: fields.domain != null ? String(fields.domain) : '',
    sensitivity: fields.sensitivity != null ? String(fields.sensitivity) : '',
    updated: fields.updated != null ? String(fields.updated) : '',
    content,
  }
}

function renderMemoryFile(m) {
  const tags = JSON.stringify(Array.isArray(m.tags) ? m.tags : [])
  return [
    '---',
    `id: ${JSON.stringify(String(m.id))}`,
    `title: ${JSON.stringify(String(m.title ?? ''))}`,
    `persistence: ${JSON.stringify(String(m.persistence || 'temporal'))}`,
    `status: ${JSON.stringify(String(m.status))}`,
    `scope: ${JSON.stringify(String(m.scope))}`,
    `tags: ${tags}`,
    `subject: ${JSON.stringify(memorySubject(m))}`,
    `domain: ${JSON.stringify(String(m.meta?.domain || 'other'))}`,
    `sensitivity: ${JSON.stringify(String(m.meta?.sensitivity || 'normal'))}`,
    `updated: ${JSON.stringify(String(m.updatedAt || ''))}`,
    '---',
    `${String(m.content ?? '')}`,
    '',
  ].join('\n')
}

/**
 * Markdown 可编辑文件层。
 * SQLite 仍是唯一事实源；文件只是内容投影，人改标题/正文/标签后同步回数据库。
 * persistence/status/scope/updated 等状态字段由引擎维护，文件里手改无效（会按库重写）。
 */
export class MemoryVault {
  constructor({ service, getConfig }) {
    this.service = service
    this.getConfig = getConfig
    this.timer = null
    this.closed = false
    this.syncing = false
    this.statusInfo = {
      enabled: true,
      dir: '',
      files: 0,
      cardPath: '',
      lastSyncAt: null,
      lastError: '',
      errors: [],
    }
  }

  cfg() {
    const c = this.getConfig?.() || {}
    return c.vault && typeof c.vault === 'object' ? c.vault : { enabled: true, dir: '' }
  }

  dir() {
    const cfg = this.cfg()
    if (cfg.enabled === false) return ''
    return expandDir(cfg.dir, join(this.service.dataDir, 'vault'))
  }

  filePath(memory, root = this.dir()) {
    return join(root, scopeDirName(memory.scope), 'memories', `${safePart(memory.id)}.md`)
  }

  start() {
    if (this.timer) return
    void this.sync().catch(() => {})
    this.timer = setInterval(() => {
      if (this.closed) return
      void this.sync().catch(() => {})
    }, 4000)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  close() {
    this.closed = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  status() {
    return { ...this.statusInfo, errors: [...this.statusInfo.errors] }
  }

  backup(file) {
    try {
      if (!existsSync(file)) return
      const dir = join(this.dir(), '.backups')
      mkdirSync(dir, { recursive: true })
      const base = file.split(/[\\/]/).pop()
      copyFileSync(file, join(dir, `${base.replace(/\.md$/, '')}-${Date.now()}.md`))
    } catch { /* ignore backup failures */ }
  }

  async createFromFile(parsed, file) {
    if (!parsed.title.trim() && !parsed.content.trim()) return { ok: false, reason: '空文件' }
    const cfg = this.getConfig?.() || {}
    const scope = parsed.scope || cfg.defaultScope || 'workspace:default'
    const result = await this.service.remember({
      title: parsed.title,
      content: parsed.content,
      persistence: parsed.persistence === 'persistent' ? 'persistent' : 'temporal',
      subject: normalizeSubject(parsed.subject, 'user'),
      domain: normalizeDomain(parsed.domain || inferDomain(`${parsed.title} ${parsed.content}`), 'other'),
      sensitivity: normalizeSensitivity(parsed.sensitivity || '', 'normal'),
      scope,
      tags: parsed.tags,
      source: 'user',
    }, { source: 'user', workspaceScope: String(cfg.defaultScope || '').startsWith('workspace:') ? cfg.defaultScope : 'workspace:default' })
    if (result.duplicate) return { ok: false, reason: '内容已存在', memory: result.memory }
    const target = this.filePath(result.memory, this.dir())
    if (target !== file) {
      try {
        mkdirSync(dirname(target), { recursive: true })
        atomicWrite(target, renderMemoryFile(result.memory))
        this.backup(file)
        unlinkSync(file)
      } catch { /* keep original if cleanup fails */ }
    }
    return { ok: true, memory: result.memory }
  }

  async sync() {
    const root = this.dir()
    if (!root) {
      this.statusInfo = { enabled: false, dir: '', files: 0, lastSyncAt: new Date().toISOString(), lastError: '', errors: [] }
      return this.status()
    }
    if (this.syncing) return this.status()
    this.syncing = true
    const errors = []
    try {
      mkdirSync(root, { recursive: true })
      const stateFile = join(root, '.sync-state.json')
      let syncState = {}
      try { syncState = JSON.parse(readFileSync(stateFile, 'utf8')) || {} } catch { syncState = {} }
      const saveState = () => { try { atomicWrite(stateFile, JSON.stringify(syncState, null, 2) + '\n') } catch { /* ignore */ } }
      const rememberBaseline = (memory) => {
        syncState[memory.id] = { fileHash: sha1(renderMemoryFile(memory)), dbUpdatedAt: String(memory.updatedAt || '') }
      }
      const allMemories = this.service.listMemories({ includeArchived: true, includeTombstoned: true, limit: 5000 })
      const byId = new Map(allMemories.map((m) => [m.id, m]))
      // 墓碑记忆不参与导出和记忆卡，但仍加入 byId：否则其旧文件会被当成“未知文件”重新导入。
      const memories = allMemories.filter((m) => m.status !== 'tombstoned')
      for (const memory of allMemories) {
        if (memory.status !== 'tombstoned') continue
        const file = this.filePath(memory, root)
        if (!existsSync(file)) continue
        try {
          this.backup(file)
          unlinkSync(file)
        } catch { /* keep file if cleanup fails */ }
      }
      const existingFiles = new Map()
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const memDir = join(root, entry.name, 'memories')
        if (!existsSync(memDir)) continue
        for (const name of readdirSync(memDir)) {
          if (!name.endsWith('.md')) continue
          existingFiles.set(name, join(memDir, name))
        }
      }

      for (const memory of memories) {
        const file = this.filePath(memory, root)
        if (!existsSync(file)) {
          const text = renderMemoryFile(memory)
          atomicWrite(file, text)
          syncState[memory.id] = { fileHash: sha1(text), dbUpdatedAt: String(memory.updatedAt || '') }
          continue
        }
        let text = ''
        let parsed = null
        try {
          text = readFileSync(file, 'utf8')
          parsed = parseMemoryFile(text)
        } catch (e) {
          errors.push(`${memory.id}: 读文件失败 ${e?.message || e}`)
          continue
        }
        const parsedSubject = parsed.subject ? normalizeSubject(parsed.subject, memorySubject(memory)) : memorySubject(memory)
        const editableDiff = parsed.title !== String(memory.title ?? '')
          || parsed.content !== String(memory.content ?? '')
          || JSON.stringify(parsed.tags) !== JSON.stringify(memory.tags || [])
          || parsedSubject !== memorySubject(memory)
        const metaDiff = parsed.id !== String(memory.id) || parsed.persistence !== String(memory.persistence || 'temporal')
          || parsed.status !== String(memory.status) || parsed.scope !== String(memory.scope)
          || parsed.updated !== String(memory.updatedAt || '')
        const entry = syncState[memory.id]
        let fileChanged = false
        if (entry) {
          fileChanged = entry.fileHash !== sha1(text)
        } else if (editableDiff) {
          let fileMtime = 0
          try { fileMtime = statSync(file).mtimeMs } catch { /* ignore */ }
          const dbMtime = Date.parse(memory.updatedAt || '') || 0
          fileChanged = fileMtime >= dbMtime
        }
        if (editableDiff && fileChanged) {
          try {
            this.service.humanAction('revise', memory.id, {
              title: parsed.title,
              content: parsed.content,
              tags: parsed.tags,
              subject: parsedSubject,
            }, { source: 'user' })
            const fresh = this.service.getMemory(memory.id)
            const freshText = renderMemoryFile(fresh)
            atomicWrite(file, freshText)
            rememberBaseline(fresh)
          } catch (e) {
            errors.push(`${memory.id}: 同步人工修改失败 ${e?.message || e}`)
            this.backup(file)
            const dbText = renderMemoryFile(memory)
            atomicWrite(file, dbText)
            rememberBaseline(memory)
          }
        } else if (editableDiff || metaDiff) {
          // 数据库更新了（或用户只改了元数据）→ 以数据库为准重写文件
          if (fileChanged) this.backup(file)
          const dbText = renderMemoryFile(memory)
          atomicWrite(file, dbText)
          rememberBaseline(memory)
        } else if (!entry) {
          rememberBaseline(memory)
        }
      }

      // 文件里新增/未知的记忆：没有 id 或 id 不在库里 → 当作人类新建记忆导入
      for (const [name, file] of existingFiles) {
        let parsed = null
        try { parsed = parseMemoryFile(readFileSync(file, 'utf8')) } catch { continue }
        if (parsed.id && byId.has(parsed.id)) continue
        try {
          const r = await this.createFromFile(parsed, file)
          if (r.ok && r.memory) {
            const text = renderMemoryFile(r.memory)
            if (existsSync(this.filePath(r.memory, root))) atomicWrite(this.filePath(r.memory, root), text)
            syncState[r.memory.id] = { fileHash: sha1(text), dbUpdatedAt: String(r.memory.updatedAt || '') }
          } else if (!r.ok && r.reason && r.reason !== '空文件') {
            errors.push(`${name}: ${r.reason}`)
          }
        } catch (e) {
          errors.push(`${name}: 导入失败 ${e?.message || e}`)
        }
      }

      saveState()
      // 只读的总览卡：给人快速浏览全部记忆；详细编辑请改 memories 下的单条文件。
      const kindGroups = { user: [], feedback: [], project: [], reference: [], other: [] }
      for (const m of memories) {
        const kind = m.meta?.pick?.kind || m.meta?.autoCapture?.kind
          || (m.tags || []).map(String).find((t) => t.startsWith('记忆类:'))?.slice(4)
          || 'other'
        const key = Object.prototype.hasOwnProperty.call(kindGroups, kind) ? kind : 'other'
        kindGroups[key].push(m)
      }
      const labels = { user: 'user · 本人/偏好', feedback: 'feedback · 纠正/规矩', project: 'project · 工作/决策', reference: 'reference · 出处/入口', other: 'other · 未分类' }
      const cardLines = ['# 星枢记忆卡', '', `> 由 SQLite 自动生成（${new Date().toISOString()}）；共 ${memories.length} 条。要编辑内容请改 memories/ 下的单条文件，此文件每轮同步会重写。`, '']
      for (const key of ['user', 'feedback', 'project', 'reference', 'other']) {
        const group = kindGroups[key].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
        if (!group.length) continue
        cardLines.push(`## ${labels[key]}（${group.length}）`, '')
        for (const m of group) {
          const snippet = String(m.content || '').replace(/\s+/g, ' ').slice(0, 120)
          cardLines.push(`- [${m.persistence || 'temporal'}/${m.status}] **${String(m.title || '（无标题）').replace(/\s+/g, ' ').slice(0, 80)}** — ${snippet} (${m.id})`)
        }
        cardLines.push('')
      }
      const cardPath = join(root, '记忆卡.md')
      const cardSignature = sha1(JSON.stringify(memories.map((m) => [m.id, m.title, m.status, m.persistence, m.updatedAt])))
      if (syncState.cardSignature !== cardSignature) {
        try {
          atomicWrite(cardPath, cardLines.join('\n'))
          syncState.cardSignature = cardSignature
          try {
            const cfg = this.getConfig?.() || {}
            this.service.store.recordEvent('vault', {
              action: 'write-memory-card',
              path: cardPath,
              entries: memories.length,
            }, { scope: cfg.defaultScope || 'workspace:default', time: this.service.now() })
          } catch { /* ignore audit failures */ }
        } catch { /* ignore */ }
      }
      this.statusInfo = {
        enabled: true,
        dir: root,
        files: memories.length,
        cardPath,
        lastSyncAt: new Date().toISOString(),
        lastError: errors[0] || '',
        errors: errors.slice(0, 20),
      }
    } catch (e) {
      this.statusInfo = {
        ...this.statusInfo,
        enabled: true,
        dir: root,
        lastSyncAt: new Date().toISOString(),
        lastError: e?.message || String(e),
      }
    } finally {
      this.syncing = false
    }
    return this.status()
  }

}
