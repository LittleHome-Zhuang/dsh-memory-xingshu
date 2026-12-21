/**
 * 模型抽取的纯函数护栏：借鉴 dsh-prime-memory 的蒸馏纪律，零依赖、不发网络请求。
 *
 * 只负责两件事：
 * 1. 识别模型跑偏的输出（满屏换行 / 短周期重复 / 截断），让调用点决定是否降级重试；
 * 2. 把模型输出解析成结构化事实：严格 JSON → 修复 JSON → 逐个打捞 JSON 对象三级容错；
 * 3. 兼容旧版「字符串数组」判定器，并强制丢弃模型越权给出的 T0。
 */

export const DEGENERATE_REPEAT_PERIOD_MAX = 8
export const DEGENERATE_REPEAT_MIN_COVERED = 24
export const DEGENERATE_MIN_NON_WHITESPACE_RATIO = 0.3
export const DEGENERATE_MIN_EFFECTIVE_CHARS = 8

function isJsonText(text) {
  const t = String(text ?? '').trim()
  if (t.length < 2) return false
  const head = t[0]
  if (head !== '{' && head !== '[' && head !== '"') return false
  try {
    JSON.parse(t)
    return true
  } catch {
    return false
  }
}

/** 返回退化判据与实测数值；三条判据任一命中即视为输出坍缩。 */
export function describeDegenerate(text) {
  const s = String(text ?? '')
  const total = s.length
  if (total === 0) return { degenerate: true, reason: 'too-short', detail: '输出 0 字符' }
  let nonWs = 0
  for (let i = 0; i < total; i += 1) {
    const c = s.charCodeAt(i)
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 11 && c !== 12) nonWs += 1
  }
  const ratio = nonWs / total
  if (ratio < DEGENERATE_MIN_NON_WHITESPACE_RATIO) {
    return {
      degenerate: true,
      reason: 'whitespace',
      detail: `非空白占比 ${Math.round(ratio * 1000) / 10}%（阈值 30%）`,
    }
  }
  let worst = { period: 0, covered: 0 }
  const maxPeriod = Math.min(DEGENERATE_REPEAT_PERIOD_MAX, Math.floor(total / 2))
  for (let p = 1; p <= maxPeriod; p += 1) {
    let run = 0
    for (let i = p; i < total; i += 1) {
      if (s.charCodeAt(i) === s.charCodeAt(i - p)) {
        run += 1
        if (run + p >= DEGENERATE_REPEAT_MIN_COVERED && run + p > worst.covered) {
          if (/[\p{L}\p{N}]/u.test(s.slice(i - p + 1, i + 1))) worst = { period: p, covered: run + p }
        }
      } else {
        run = 0
      }
    }
  }
  if (worst.covered > 0) {
    return {
      degenerate: true,
      reason: 'repeat',
      detail: `周期 ${worst.period} 连续重复覆盖 ${worst.covered} 字符（阈值 ${DEGENERATE_REPEAT_MIN_COVERED}）`,
    }
  }
  if (nonWs < DEGENERATE_MIN_EFFECTIVE_CHARS && !isJsonText(s)) {
    return { degenerate: true, reason: 'too-short', detail: `有效字符 ${nonWs}（阈值 ${DEGENERATE_MIN_EFFECTIVE_CHARS}）` }
  }
  return { degenerate: false, reason: '', detail: '' }
}

export function isDegenerate(text) {
  return describeDegenerate(text).degenerate
}

function normalizeKey(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s，。！？、；：,.!?;:『』「」“”"'()\[\]{}]/g, '')
}

function stripFence(text) {
  return String(text ?? '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()
}

function tryParse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function collect(value, out) {
  if (Array.isArray(value)) {
    for (const item of value) collect(item, out)
  } else if (value && typeof value === 'object') {
    out.push(value)
  } else if (typeof value === 'string' && value.trim()) {
    out.push({ content: value })
  }
}

/** 修复常见格式抖动：尾逗号、缺右括号、包着对象的数组被截断。 */
function repairJson(text) {
  let s = stripFence(text)
  const arrStart = s.indexOf('[')
  const arrEnd = s.lastIndexOf(']')
  if (arrStart >= 0) s = arrEnd > arrStart ? s.slice(arrStart, arrEnd + 1) : s.slice(arrStart)
  else {
    const objStart = s.indexOf('{')
    const objEnd = s.lastIndexOf('}')
    if (objStart < 0 || objEnd <= objStart) return s
    s = `[${s.slice(objStart, objEnd + 1)}]`
  }
  s = s.replace(/,\s*([}\]])/g, '$1')
  const stack = []
  let inStr = false
  let escaped = false
  for (const ch of s) {
    if (inStr) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '[' || ch === '{') stack.push(ch)
    else if (ch === ']' || ch === '}') {
      const expected = ch === ']' ? '[' : '{'
      if (stack[stack.length - 1] === expected) stack.pop()
    }
  }
  if (inStr) s += '"'
  while (stack.length) s += stack.pop() === '{' ? '}' : ']'
  return s
}

/** 严格与修复都失败时，逐个打捞完整的 {...} 对象。 */
function salvageObjects(text) {
  const s = stripFence(text)
  const out = []
  let start = -1
  let depth = 0
  let inStr = false
  let escaped = false
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    if (inStr) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '{') {
      if (depth === 0) start = i
      depth += 1
    } else if (ch === '}' && depth > 0) {
      depth -= 1
      if (depth === 0 && start >= 0) {
        const value = tryParse(s.slice(start, i + 1))
        if (value && typeof value === 'object' && !Array.isArray(value)) out.push(value)
        start = -1
      }
    }
  }
  return out
}

function clampConfidence(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.min(1, Math.max(0, value))
}

/**
 * 解析模型输出。兼容两种形态：
 * - 旧版：["用户喜欢短句", ...]
 * - 新版：[{content, type?, tier?, confidence?, asOf?, scope?}, ...]
 * 无有效事实时返回 null，让上层静默回落规则层。
 */
export function parseCaptureFacts(text) {
  const raw = stripFence(text)
  if (!raw) return null
  const rawParsed = tryParse(raw)
  const repairedParsed = rawParsed === undefined ? tryParse(repairJson(raw)) : undefined
  const candidates = []
  if (rawParsed !== undefined) collect(rawParsed, candidates)
  else if (repairedParsed !== undefined) collect(repairedParsed, candidates)
  else collect(salvageObjects(raw), candidates)
  if (!candidates.length) return null
  const out = []
  const seen = new Set()
  for (const item of candidates) {
    if (out.length >= 5) break
    let fact
    if (typeof item === 'string') {
      fact = { content: item }
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const raw = item.content ?? item.text ?? item.fact
      if (typeof raw !== 'string') continue
      fact = { content: raw }
      // Claude 风格四类语义分类（user/feedback/project/reference）
      if (['user', 'feedback', 'project', 'reference'].includes(item.type)) fact.type = item.type
      const tier = String(item.tier ?? '').toUpperCase()
      if (tier === 'T0') continue // 锁定红线只能由人类显式写入，模型越权整条丢弃
      if (['T1', 'T2', 'T3'].includes(tier)) fact.tier = tier
      const confidence = clampConfidence(item.confidence)
      if (confidence !== undefined) fact.confidence = confidence
      if (typeof item.asOf === 'string') fact.asOf = item.asOf
      if (typeof item.scope === 'string') fact.scope = item.scope
    } else {
      continue
    }
    const content = String(fact.content).trim()
    if (!content) continue
    // 插件注入的人设/自称行不是用户事实（与 prime-memory 的抽取禁令一致）。
    if (/^\[(?:角色|自称|语气|persona)|^本鱼|^我(?:是|就是)(?:本鱼|AI|助手)/i.test(content)) continue
    const key = normalizeKey(content)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ ...fact, content })
  }
  return out.length ? out : null
}
