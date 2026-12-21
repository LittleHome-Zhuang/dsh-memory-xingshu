import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { truncate } from './util.js'

/**
 * 确定性人格泄漏审计（纯关键词、零模型、只报告不删）。
 * 词表从可选的 ~/.dsh/spirit/persona.md 只读推导，缺省用内置规则；
 * 目标是把「助手人格自称 / 系统注入的角色行」从用户事实库里找出来，交人工处理。
 */
const HIGH_PATTERNS = [
  { re: /^\[(?:角色|自称|语气|persona)\]/i, label: 'persona-line' },
  { re: /本鱼/, label: 'self-claim' },
  { re: /^我(?:是|就是)(?:一个)?(?:AI|助手|人工智能|语言模型|DEEPSEEK)/i, label: 'self-claim' },
  { re: /^\s*(?:system|assistant)\s*[:：]/i, label: 'role-prefix' },
]
const MEDIUM_PATTERNS = [
  { re: /作为(?:一个)?(?:AI|助手|人工智能|语言模型)/i, label: 'assistant-voice' },
  { re: /我的(?:人设|角色设定|system\s*prompt)/i, label: 'persona-meta' },
]

function personaWordList() {
  try {
    const file = process.env.DSH_HOME
      ? join(process.env.DSH_HOME, 'spirit', 'persona.md')
      : join(homedir(), '.dsh', 'spirit', 'persona.md')
    if (!existsSync(file)) return []
    return readFileSync(file, 'utf8')
      .split(/[\n,，、;；]/)
      .map((s) => s.replace(/^[-*#\s]+/, '').trim())
      .filter((s) => s.length >= 2 && s.length <= 20)
      .slice(0, 50)
  } catch {
    return []
  }
}

export function scanPersonaLeak(memory, { personaWords = [] } = {}) {
  const text = `${memory.title || ''}\n${memory.content || ''}`
  const hits = []
  for (const { re, label } of HIGH_PATTERNS) {
    const m = re.exec(text)
    if (m) hits.push({ level: 'high', label, term: m[0] })
  }
  for (const word of personaWords) {
    if (text.includes(word)) hits.push({ level: 'high', label: 'persona-word', term: word })
  }
  for (const { re, label } of MEDIUM_PATTERNS) {
    const m = re.exec(text)
    if (m) hits.push({ level: 'medium', label, term: m[0] })
  }
  return hits
}

export function auditPersonaLeak(memories, { personaWords = personaWordList() } = {}) {
  const items = []
  for (const m of memories) {
    if (m.status === 'tombstoned') continue
    const hits = scanPersonaLeak(m, { personaWords })
    if (!hits.length) continue
    items.push({
      id: m.id,
      title: truncate(m.title || m.content || '', 80),
      status: m.status,
      locked: Boolean(m.locked),
      persistence: m.persistence || 'temporal',
      source: m.source,
      hits,
    })
  }
  return {
    scanned: memories.filter((m) => m.status !== 'tombstoned').length,
    hits: items.length,
    items,
    at: new Date().toISOString(),
  }
}

export function writeAuditReport(dataDir, report) {
  try {
    const dir = join(dataDir, 'audit')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'persona-leak.json')
    writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    return file
  } catch {
    return ''
  }
}
