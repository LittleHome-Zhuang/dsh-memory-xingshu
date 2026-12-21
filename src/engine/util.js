import { createHash, randomBytes } from 'node:crypto'

export function iso(ms) {
  return new Date(ms).toISOString()
}

export function parseTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const t = Date.parse(value)
  return Number.isFinite(t) ? t : 0
}

export function daysBetween(fromIso, toMs) {
  return (toMs - parseTime(fromIso)) / 86400000
}

export function normalizeText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
}

export function normalizeForHash(value) {
  return String(value ?? '').replace(/\r\n/g, '\n').trim()
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function newId(prefix) {
  return `${prefix}_${randomBytes(8).toString('hex')}`
}

export function safeJsonParse(value, fallback) {
  if (value === null || value === undefined) return fallback
  try {
    const parsed = JSON.parse(value)
    return parsed ?? fallback
  } catch {
    return fallback
  }
}

export function truncate(value, max) {
  const s = String(value ?? '')
  if (s.length <= max) return s
  return `${s.slice(0, Math.max(0, max - 1))}…`
}

/** 字符 bigram 集合（Unicode 码点）。 */
export function bigrams(text) {
  const chars = Array.from(normalizeText(text))
  const set = new Set()
  if (chars.length === 0) return set
  if (chars.length === 1) {
    set.add(chars[0])
    return set
  }
  for (let i = 0; i < chars.length - 1; i++) set.add(chars[i] + chars[i + 1])
  return set
}

export function jaccard(a, b) {
  if (a.size === 0 && b.size === 0) return 1
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const item of a) if (b.has(item)) inter++
  return inter / (a.size + b.size - inter)
}

export function textSimilarity(a, b) {
  return jaccard(bigrams(a), bigrams(b))
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

export function round(value, digits = 4) {
  const f = 10 ** digits
  return Math.round(value * f) / f
}

export function safeLedgerName(scope) {
  return String(scope ?? 'unknown').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120) || 'unknown'
}

export function deepClone(value) {
  if (value === undefined) return undefined
  return JSON.parse(JSON.stringify(value))
}

export function deepMerge(base, patch) {
  if (patch === undefined) return deepClone(base)
  if (base === undefined) return deepClone(patch)
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return deepClone(patch)
  if (base === null || typeof base !== 'object' || Array.isArray(base)) return deepClone(patch)
  const out = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    out[key] = deepMerge(base[key], value)
  }
  return out
}
