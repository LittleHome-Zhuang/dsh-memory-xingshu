import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../src/engine/store.js'
import { normalizeConfig } from '../src/engine/config.js'
const dir = mkdtempSync(join(tmpdir(), 'xx-'))
const cfg = normalizeConfig({ dataDir: dir })
const store = new MemoryStore({ dataDir: dir, getConfig: () => cfg })
console.log('fts', store.ftsEnabled)
let t = Date.parse('2026-12-15T00:00:00Z')
const r1 = store.createMemory({ title: '数据库迁移注意', content: '生产禁止直连迁移，必须先备份并走审批', scope: 'workspace:default', tags: ['数据库','安全'], source: 'user' }, { now: t })
console.log('created', r1.memory.id, r1.memory.R)
console.log('search fts', store.search({ query: '数据库', context: { sessionId: 's1' }, now: t }).map(x => [x.title, x.score]))
console.log('search short', store.search({ query: '数据', context: { sessionId: 's1' }, now: t }).map(x => [x.title, x.score]))
const read = store.read(r1.memory.id, { context: { sessionId: 's1' }, now: t + 1000 })
console.log('hits', read.hits, read.verifiedCount)
const r2 = store.createMemory({ title: '数据库迁移注意', content: '生产禁止直连迁移，必须先备份并走审批', scope: 'workspace:default', source: 'user' }, { now: t })
console.log('dup', r2.duplicate)
const d = store.dream({ now: t + 20000 })
console.log('dream', d.created, d.counts)
store.close(); rmSync(dir, { recursive: true, force: true })
