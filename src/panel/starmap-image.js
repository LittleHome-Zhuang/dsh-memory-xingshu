import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 把当前记忆库画成一张星海图（PNG）。
 *
 * 原生面板的视图组件不能运行 Canvas，所以这里在 Node 侧生成一张真正的位图：
 * 星云 / 银河尘埃 / 背景星点 / 记忆星点 / 星座连线。星点的位置由记忆 id 哈希决定，
 * 因此新增记忆不会让旧星点乱跑；亮度由红线/持久性、状态和衰减值 R 共同决定——快被遗忘的
 * 记忆会自然变暗、变小，重要且活跃的记忆更亮。
 */

const STARMAP_VERSION = 'starmap-3'
const WIDTH = 480
const HEIGHT = 720
const ASSET_RE = /^starmap-[0-9a-f]{16}\.png$/
const MAX_DRAWN_STARS = 400

// 视觉四档：红线 / 持久 / 高留存 / 普通，与已废弃的 tier 分层无关。
const MEM_STYLE = {
  redline:    { color: [255, 186, 80], size: 4.2, glow: 1.25, rank: 4 },
  persistent: { color: [162, 122, 255], size: 3.6, glow: 1.12, rank: 3 },
  highR:      { color: [78, 196, 255], size: 2.9, glow: 1, rank: 2 },
  normal:     { color: [104, 255, 186], size: 2.3, glow: 0.85, rank: 1 },
}
// 无层级后，星星视觉档位由 locked/persistence/R 映射，保留四档配色。
function styleFor(m) {
  if (!m) return MEM_STYLE.normal
  if (m.locked || m.meta?.redline) return MEM_STYLE.redline
  if (m.persistence === 'persistent') return MEM_STYLE.persistent
  const r = clamp01(Number(m.R))
  if (r > 0.6) return MEM_STYLE.highR
  return MEM_STYLE.normal
}

const STATUS_FACTOR = {
  active: 1,
  candidate: 0.66,
  stale: 0.48,
  archived: 0.22,
  tombstoned: 0.05,
}

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x)
const mix = (a, b, t) => a + (b - a) * t

function hash32(str, salt = 0) {
  let h = 2166136261 ^ salt
  const s = String(str)
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function hash01(str, salt = 0) {
  return hash32(str, salt) / 4294967296
}

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function importance(m) {
  const style = styleFor(m)
  const sf = STATUS_FACTOR[m.status] ?? 0.4
  const r = clamp01(Number(m.R))
  return style.rank * sf * (0.2 + 0.8 * r) * (0.8 + 0.2 * clamp01(Number(m.confidence) || 0))
}

export function pickStarmapFeatured(memories, preferredId) {
  const list = Array.isArray(memories) ? memories.filter((m) => m && m.id) : []
  if (!list.length) return null
  if (preferredId) {
    const found = list.find((m) => m.id === preferredId)
    if (found) return found
  }
  return [...list].sort((a, b) => importance(b) - importance(a) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0]
}

function starPosition(m, width, height) {
  const h1 = hash01(m.id, 1)
  const h2 = hash01(m.id, 2)
  const h3 = hash01(m.id, 3)
  const angle = h1 * Math.PI * 2
  const radius = Math.pow(h2, 1.42)
  const dx = Math.cos(angle) * radius * width * 0.43 + (h3 - 0.5) * width * 0.03
  const dy = Math.sin(angle) * radius * height * 0.27 + (h1 - 0.5) * height * 0.03
  // 与银河带同方向略微倾斜，整片星系才像同一个盘面
  const tilt = -0.26
  const ct = Math.cos(tilt)
  const st = Math.sin(tilt)
  const x = width * 0.5 + dx * ct - dy * st
  const y = height * 0.51 + dx * st + dy * ct
  return {
    x: Math.max(width * 0.06, Math.min(width * 0.94, x)),
    y: Math.max(height * 0.1, Math.min(height * 0.9, y)),
    radius,
  }
}

function addGlow(acc, width, height, cx, cy, sigma, rgb, intensity) {
  if (intensity <= 0 || sigma <= 0) return
  const s2 = sigma * sigma
  const reach = Math.ceil(sigma * 3.2)
  const x0 = Math.max(0, Math.floor(cx) - reach)
  const x1 = Math.min(width - 1, Math.ceil(cx) + reach)
  const y0 = Math.max(0, Math.floor(cy) - reach)
  const y1 = Math.min(height - 1, Math.ceil(cy) + reach)
  const c0 = rgb[0] * intensity
  const c1 = rgb[1] * intensity
  const c2 = rgb[2] * intensity
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const dx = x - cx
      const dy = y - cy
      const w = Math.exp(-(dx * dx + dy * dy) / (2 * s2))
      if (w < 0.004) continue
      const i = (y * width + x) * 3
      acc[i] += c0 * w
      acc[i + 1] += c1 * w
      acc[i + 2] += c2 * w
    }
  }
}

function addLine(acc, width, height, x1, y1, x2, y2, rgb, intensity, sigma = 0.8) {
  const dx = x2 - x1
  const dy = y2 - y1
  const length = Math.hypot(dx, dy)
  if (length < 1) return
  const steps = Math.max(2, Math.ceil(length / 1.4))
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps
    addGlow(acc, width, height, x1 + dx * t, y1 + dy * t, sigma, rgb, intensity * (0.72 + 0.28 * Math.sin(t * Math.PI)))
  }
}

function addRing(acc, width, height, cx, cy, radius, rgb, intensity, steps = 180) {
  for (let i = 0; i < steps; i += 1) {
    const a = (i / steps) * Math.PI * 2
    addGlow(acc, width, height, cx + Math.cos(a) * radius, cy + Math.sin(a) * radius, 0.7, rgb, intensity)
  }
}

function paintBackground(acc, width, height) {
  // 深空底色
  for (let y = 0; y < height; y += 1) {
    const v = y / height
    const fade = 1 - Math.max(0, v - 0.55) * 0.35
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 3
      acc[i] = 5 + 3 * fade
      acc[i + 1] = 8 + 3 * fade
      acc[i + 2] = 18 + 5 * fade
    }
  }
  // 斜向银河带：一条低对比的蓝紫光带，把散落的星点托在盘面上
  {
    const tilt = -0.26
    const ct = Math.cos(tilt)
    const st = Math.sin(tilt)
    const cx = width * 0.5
    const cy = height * 0.5
    const sigma = height * 0.115
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const dx = x - cx
        const dy = y - cy
        const along = dx * ct + dy * st
        const across = -dx * st + dy * ct
        const fade = Math.max(0, 1 - (along / (width * 0.58)) ** 2)
        if (fade <= 0) continue
        const w = Math.exp(-(across * across) / (2 * sigma * sigma)) * fade
        if (w < 0.01) continue
        const i = (y * width + x) * 3
        acc[i] += 62 * w * 0.15
        acc[i + 1] += 84 * w * 0.15
        acc[i + 2] += 160 * w * 0.15
      }
    }
  }
  // 星云团：冷紫 / 青蓝 / 暖金核心
  const nebula = [
    { x: 0.47, y: 0.53, rx: 0.46, ry: 0.29, c: [78, 62, 190], a: 22 },
    { x: 0.64, y: 0.59, rx: 0.30, ry: 0.19, c: [50, 150, 225], a: 16 },
    { x: 0.35, y: 0.42, rx: 0.28, ry: 0.18, c: [170, 75, 205], a: 13 },
    { x: 0.53, y: 0.52, rx: 0.20, ry: 0.12, c: [255, 205, 150], a: 20 },
    { x: 0.53, y: 0.78, rx: 0.34, ry: 0.18, c: [28, 92, 152], a: 10 },
  ]
  for (const n of nebula) {
    const cx = n.x * width
    const cy = n.y * height
    const rx = n.rx * width
    const ry = n.ry * height
    const x0 = Math.max(0, Math.floor(cx - rx * 2.4))
    const x1 = Math.min(width - 1, Math.ceil(cx + rx * 2.4))
    const y0 = Math.max(0, Math.floor(cy - ry * 2.4))
    const y1 = Math.min(height - 1, Math.ceil(cy + ry * 2.4))
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const dx = (x - cx) / rx
        const dy = (y - cy) / ry
        const d = dx * dx + dy * dy
        if (d > 6) continue
        const w = Math.exp(-d * 1.25)
        if (w < 0.012) continue
        const i = (y * width + x) * 3
        acc[i] += n.c[0] * n.a * w * 0.012
        acc[i + 1] += n.c[1] * n.a * w * 0.012
        acc[i + 2] += n.c[2] * n.a * w * 0.012
      }
    }
  }

  // 背景星海：大部分暗星，少量亮星
  const rand = mulberry32(0x58a17c3)
  const count = Math.round((width * height) / 330)
  for (let i = 0; i < count; i += 1) {
    const cluster = rand() < 0.62
    let x
    let y
    if (cluster) {
      const a = rand() * Math.PI * 2
      const r = Math.pow(rand(), 1.65) * 0.98
      x = width * 0.5 + Math.cos(a) * r * width * 0.47
      y = height * 0.53 + Math.sin(a) * r * height * 0.34
    } else {
      x = rand() * width
      y = rand() * height
    }
    const b = Math.pow(rand(), 2.4)
    const tintPick = rand()
    const rgb = tintPick < 0.55 ? [214, 226, 255] : tintPick < 0.78 ? [180, 205, 255] : tintPick < 0.92 ? [255, 232, 198] : [202, 180, 255]
    const intensity = 0.035 + b * 0.5
    addGlow(acc, width, height, x, y, 0.4 + b * 0.55, rgb, intensity)
    if (b > 0.76) addGlow(acc, width, height, x, y, 1.8 + b * 0.8, rgb, 0.12 + b * 0.18)
  }
  // 银河带尘埃：沿 -15° 斜带分布，增加银盘质感
  const bandTan = Math.tan((-15 * Math.PI) / 180)
  const dustBandCount = Math.round((width * height) / 3200)
  for (let i = 0; i < dustBandCount; i += 1) {
    const u = rand() * 2 - 1
    const gauss = (rand() + rand() + rand() - 1.5) * 28
    const x = width * 0.5 + u * width * 0.40
    const y = height * 0.5 + u * width * 0.40 * bandTan + gauss
    if (x < 0 || x > width || y < 0 || y > height) continue
    const b = rand()
    const rgb = b < 0.6 ? [180, 200, 255] : b < 0.85 ? [255, 222, 190] : [168, 150, 255]
    addGlow(acc, width, height, x, y, 0.34 + b * 0.4, rgb, 0.03 + b * 0.18)
  }
  // 星系核心的星尘：更密、更暗，只负责营造银心与旋臂的颗粒感
  const dust = Math.round((width * height) / 560)
  for (let i = 0; i < dust; i += 1) {
    const a = rand() * Math.PI * 2
    const r = Math.pow(rand(), 2.3) * 0.66
    const x = width * 0.5 + Math.cos(a) * r * width * 0.45
    const y = height * 0.53 + Math.sin(a) * r * height * 0.38
    const b = rand()
    const rgb = b < 0.6 ? [190, 210, 255] : b < 0.82 ? [255, 225, 190] : [170, 155, 255]
    addGlow(acc, width, height, x, y, 0.3 + b * 0.35, rgb, 0.025 + b * 0.16)
  }
}

function paintMemoryStar(acc, width, height, m, pos, featured) {
  const style = styleFor(m)
  const sf = STATUS_FACTOR[m.status] ?? 0.35
  const r = clamp01(Number(m.R))
  const vitality = clamp01(0.28 + 0.72 * r) * sf
  const base = style.size * (0.82 + 0.26 * Math.sqrt(vitality)) * (featured ? 1.08 : 1)
  const alpha = clamp01(0.22 + 0.78 * vitality) * style.glow
  const color = style.color
  // 外层星晕
  addGlow(acc, width, height, pos.x, pos.y, base * 4.4, color, 0.028 * alpha)
  addGlow(acc, width, height, pos.x, pos.y, base * 2.1, color, 0.14 * alpha)
  // 星芯
  addGlow(acc, width, height, pos.x, pos.y, base * 0.78, color, 0.55 * alpha)
  addGlow(acc, width, height, pos.x, pos.y, Math.max(0.7, base * 0.26), [255, 244, 224], 0.13 * alpha)
  // 高亮记忆加一层十字星芒
  if (featured || m.locked || (m.persistence === 'persistent' && r > 0.8)) {
    const ray = base * (featured ? 3.8 : 2.3)
    addLine(acc, width, height, pos.x - ray, pos.y, pos.x + ray, pos.y, color, 0.055 * alpha, 0.55)
    addLine(acc, width, height, pos.x, pos.y - ray, pos.x, pos.y + ray, color, 0.055 * alpha, 0.55)
  }
  if (featured) {
    addRing(acc, width, height, pos.x, pos.y, base * 2.6, [236, 244, 255], 0.12, 150)
    addRing(acc, width, height, pos.x, pos.y, base * 3.6, color, 0.06, 170)
  }
}

function paintConstellations(acc, width, height, items, positions, featuredId) {
  const index = new Map(items.map((m) => [m.id, m]))
  const edges = new Map()
  const addEdge = (a, b, strength = 1) => {
    if (!a || !b || a === b) return
    const key = a < b ? `${a}|${b}` : `${b}|${a}`
    const prev = edges.get(key)
    if (!prev || prev.strength < strength) edges.set(key, { a, b, strength })
  }
  for (const m of items) {
    const meta = m.meta || {}
    for (const field of ['mergedFrom', 'derivedFrom', 'supersedes', 'merged_into', 'supersededBy']) {
      const value = meta[field]
      if (Array.isArray(value)) for (const id of value) addEdge(m.id, id, 0.85)
      else if (typeof value === 'string') addEdge(m.id, value, 0.85)
    }
  }
  // 选中星点连向最近的几颗星，形成一条星座
  if (featuredId && positions.has(featuredId)) {
    const from = positions.get(featuredId)
    const near = items
      .filter((m) => m.id !== featuredId)
      .map((m) => ({ m, p: positions.get(m.id) }))
      .filter((x) => x.p)
      .map((x) => ({ ...x, d: Math.hypot(x.p.x - from.x, x.p.y - from.y) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, 4)
    for (const x of near) addEdge(featuredId, x.m.id, 0.55 + Math.max(0, 0.35 - x.d / (width * 0.5)))
    // 再把最近的邻居串成一点延伸
    for (let i = 0; i < near.length - 1; i += 1) addEdge(near[i].m.id, near[i + 1].m.id, 0.35)
  }
  for (const edge of edges.values()) {
    const pa = positions.get(edge.a)
    const pb = positions.get(edge.b)
    if (!pa || !pb) continue
    const ma = index.get(edge.a)
    const style = styleFor(ma)
    addLine(acc, width, height, pa.x, pa.y, pb.x, pb.y, style.color, 0.05 * edge.strength, 0.8)
  }
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const name = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])), 0)
  return Buffer.concat([len, name, data, crc])
}

function encodePng(width, height, acc) {
  const rowBytes = width * 3 + 1
  const raw = Buffer.allocUnsafe(rowBytes * height)
  for (let y = 0; y < height; y += 1) {
    const row = y * rowBytes
    raw[row] = 0
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 3
      // 柔和的高光压缩，避免星芯过曝成一团白
      const tone = (v) => Math.max(0, Math.min(255, Math.round(255 * (1 - Math.exp(-v / 148)))))
      raw[row + 1 + x * 3] = tone(acc[i])
      raw[row + 2 + x * 3] = tone(acc[i + 1])
      raw[row + 3 + x * 3] = tone(acc[i + 2])
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 7 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function signatureOf(items, featuredId, width, height) {
  const parts = items.map((m) => [
    m.id,
    m.locked ? 'L' : (m.persistence === 'persistent' ? 'P' : 'N'),
    m.status,
    Math.round(clamp01(Number(m.R)) * 40),
  ])
  parts.sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  const text = JSON.stringify({ v: STARMAP_VERSION, w: width, h: height, f: featuredId, parts })
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

function pruneOldAssets(assetsDir, keepName) {
  try {
    const old = readdirSync(assetsDir)
      .filter((name) => ASSET_RE.test(name) && name !== keepName)
      .map((name) => {
        const path = join(assetsDir, name)
        let mtime = 0
        try { mtime = statSync(path).mtimeMs } catch { /* ignore */ }
        return { name, path, mtime }
      })
      .sort((a, b) => b.mtime - a.mtime)
    // 保留当前图和最近 2 张，避免别的客户端/旧视图引用的图片立即 404。
    for (const item of old.slice(2)) {
      try { unlinkSync(item.path) } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

/**
 * 生成（或复用）当前星图资源。
 * @returns {{ file: string, asset: string, featuredId: string | null }}
 */
export function ensureStarmapAsset({ assetsDir, memories, preferredId, width = WIDTH, height = HEIGHT }) {
  const items = (Array.isArray(memories) ? memories : []).filter((m) => m && m.id && m.status !== 'tombstoned')
  const featured = pickStarmapFeatured(items, preferredId)
  const featuredId = featured ? featured.id : null
  let drawn = [...items]
  if (drawn.length > MAX_DRAWN_STARS) {
    drawn.sort((a, b) => importance(b) - importance(a))
    drawn = drawn.slice(0, MAX_DRAWN_STARS)
    if (featured && !drawn.some((m) => m.id === featuredId)) drawn.push(featured)
  }
  mkdirSync(assetsDir, { recursive: true })
  const sig = signatureOf(drawn, featuredId, width, height)
  const name = `starmap-${sig}.png`
  const file = join(assetsDir, name)
  if (!existsSync(file)) {
    const acc = new Float32Array(width * height * 3)
    paintBackground(acc, width, height)
    const positions = new Map()
    for (const m of drawn) {
      const pos = starPosition(m, width, height)
      positions.set(m.id, pos)
      paintMemoryStar(acc, width, height, m, pos, m.id === featuredId)
    }
    paintConstellations(acc, width, height, drawn, positions, featuredId)
    const bytes = encodePng(width, height, acc)
    writeFileSync(file, bytes)
  }
  pruneOldAssets(assetsDir, name)
  return {
    file,
    asset: `asset:${name}`,
    featuredId,
    drawn: drawn.length,
    total: items.length,
  }
}

