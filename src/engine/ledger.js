import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MemoryError, ERROR_CODES } from './errors.js'
import { iso, truncate } from './util.js'

export const LEDGERS = ['decisions', 'pitfalls', 'facts', 'glossary']
const LEDGER_TITLES = {
  decisions: '决策记录', pitfalls: '踩坑记录', facts: '事实记录', glossary: '术语表',
}

/**
 * 可选 Markdown 账本：决策 / 踩坑 / 事实 / 术语。
 * 每条记录一行 `- [YYYY-MM-DD] 内容`，便于确定性解析与压缩。
 */
export class MemoryLedger {
  constructor({ dataDir, maxFileBytes = 512 * 1024, maxEntries = 120 } = {}) {
    this.dir = join(dataDir, 'ledger')
    this.maxFileBytes = maxFileBytes
    this.maxEntries = maxEntries
    mkdirSync(this.dir, { recursive: true })
  }

  _name(name) {
    if (!LEDGERS.includes(name)) throw new MemoryError(ERROR_CODES.VALIDATION, `未知账本：${name}`)
    return name
  }

  filePath(name) {
    return join(this.dir, `${this._name(name)}.md`)
  }

  exists(name) {
    return existsSync(this.filePath(name))
  }

  read(name) {
    const path = this.filePath(name)
    return existsSync(path) ? readFileSync(path, 'utf8') : ''
  }

  list() {
    return LEDGERS.map((name) => {
      const path = this.filePath(name)
      const content = existsSync(path) ? readFileSync(path, 'utf8') : ''
      return {
        name,
        title: LEDGER_TITLES[name],
        exists: existsSync(path),
        bytes: existsSync(path) ? statSync(path).size : 0,
        entries: parseEntries(content).length,
      }
    })
  }

  append(name, text, { now, header } = {}) {
    this._name(name)
    const clean = String(text ?? '').replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean).join(' · ')
    if (!clean) throw new MemoryError(ERROR_CODES.VALIDATION, '账本内容不能为空')
    const ts = now ?? Date.now()
    const line = `- [${iso(ts).slice(0, 10)}] ${truncate(clean, 2000)}\n`
    const path = this.filePath(name)
    if (existsSync(path)) {
      const size = statSync(path).size
      if (size + Buffer.byteLength(line, 'utf8') > this.maxFileBytes) {
        const backup = `${path}.${ts}.bak`
        renameSync(path, backup)
        writeFileSync(path, `# ${LEDGER_TITLES[name]}\n\n`, 'utf8')
      }
    } else {
      writeFileSync(path, `# ${LEDGER_TITLES[name]}\n\n`, 'utf8')
    }
    appendFileSync(path, line, 'utf8')
    return { ledger: name, path, line: line.trim(), bytes: statSync(path).size }
  }

  needsCompaction(name) {
    const content = this.read(name)
    if (!content) return null
    const entries = parseEntries(content)
    if (entries.length <= this.maxEntries) return null
    return this.compactionDraft(name, content)
  }

  compactionDraft(name, content = this.read(name)) {
    this._name(name)
    const entries = parseEntries(content)
    if (entries.length <= 20) return null
    const keepRecent = 20
    const older = entries.slice(0, entries.length - keepRecent)
    const recent = entries.slice(entries.length - keepRecent)
    const byMonth = new Map()
    for (const e of older) {
      const month = (e.date || 'unknown').slice(0, 7)
      if (!byMonth.has(month)) byMonth.set(month, [])
      byMonth.get(month).push(e)
    }
    const lines = [`# ${LEDGER_TITLES[name]}（压缩于 ${iso(Date.now()).slice(0, 10)}）`, '']
    for (const [month, list] of [...byMonth.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const merged = list.map((e) => e.text).join('；')
      lines.push(`- [${month}] ${truncate(`（${list.length} 条已压缩）${merged}`, 600)}`)
    }
    lines.push('')
    for (const e of recent) lines.push(`- [${e.date || iso(Date.now()).slice(0, 10)}] ${e.text}`)
    lines.push('')
    const compacted = lines.join('\n')
    return {
      ledger: name,
      beforeEntries: entries.length,
      afterEntries: parseEntries(compacted).length,
      beforeBytes: Buffer.byteLength(content, 'utf8'),
      afterBytes: Buffer.byteLength(compacted, 'utf8'),
      currentContent: content,
      compactedContent: compacted,
    }
  }

  applyCompaction(draft, { now } = {}) {
    this._name(draft.ledger)
    const ts = now ?? Date.now()
    const path = this.filePath(draft.ledger)
    if (existsSync(path)) {
      const backup = `${path}.before-compact-${iso(ts).replace(/[:.]/g, '-')}.bak`
      writeFileSync(backup, readFileSync(path, 'utf8'), 'utf8')
      writeFileSync(path, draft.compactedContent, 'utf8')
      return { ledger: draft.ledger, backup, bytes: statSync(path).size }
    }
    return { ledger: draft.ledger, backup: null, bytes: 0 }
  }
}

export function parseEntries(content) {
  const out = []
  for (const raw of String(content ?? '').split(/\r?\n/)) {
    const m = /^- \[([^\]]+)\]\s*(.*)$/.exec(raw.trim())
    if (!m) continue
    const date = m[1].trim()
    const text = m[2].trim()
    if (!text) continue
    out.push({ date, text })
  }
  return out
}
