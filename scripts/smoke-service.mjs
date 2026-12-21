import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { MemoryService } from '../src/engine/service.js'

const tmp = join(process.env.TEMP || process.cwd(), `xingshu-smoke-${Date.now()}`)
const approvals = []
const svc = new MemoryService({
  dataDir: tmp,
  entryConfig: { defaultScope: 'workspace:test' },
  approvalHandler: async (req) => { approvals.push(req); return 'allowed-once' },
  startTimer: false,
})
const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user', agent: 'agent-1' }
const model = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'model', agent: 'agent-1' }
const modelPath = (p) => ({ ...model, originPath: p })

try {
  // human 红线
  const t0 = await svc.remember({ title: '红线', content: '不可改', locked: true, scope: 'workspace' }, human)
  assert.equal(t0.memory.status, 'active'); assert.equal(t0.memory.locked, true)
  // model 红线 rejected
  await assert.rejects(() => svc.remember({ title: 'x', content: 'y', locked: true, scope: 'workspace' }, model), /锁定|红线|TRUST/)
  // model candidate
  const m2 = await svc.remember({ title: '踩坑经验', content: '需要先检查端口', tags: ['debug'], scope: 'workspace' }, model)
  assert.equal(m2.memory.status, 'candidate')
  // human session scope active
  const m3 = await svc.remember({ title: '临时笔记', content: '当前会话记录', tags: ['tmp'], scope: 'session' }, human)
  assert.equal(m3.memory.status, 'active'); assert.ok(m3.memory.scope.startsWith('session:'))
  // human confirmed -> direct confirm
  const fb = await svc.feedback(m2.memory.id, { kind: 'confirmed' }, human)
  assert.equal(fb.direct, true)
  assert.equal(fb.memory.status, 'active')
  // model wrong direct stale
  const m2b = await svc.remember({ title: '另一个经验', content: '需要复盘日志', scope: 'workspace' }, model)
  const wrong = await svc.feedback(m2b.memory.id, { kind: 'wrong', reason: '不准确' }, model)
  assert.equal(wrong.memory.status, 'stale')
  // dream propose (no auto-apply proposals anymore)
  await svc.remember({ title: '近似经验A', content: '重复的内容示例甲', scope: 'workspace' }, human)
  const dream = svc.dream({ action: 'propose', scope: 'workspace' }, human)
  assert.ok(dream.action === 'propose')
  // hard forget model rejected
  await assert.rejects(() => svc.forget(m2.memory.id, { hard: true }, model), /仅人类|node/)
  // soft forget model ok for non-locked active
  const soft = await svc.forget(m2.memory.id, {}, model)
  assert.equal(soft.memory.status, 'archived')
  // search
  const res = svc.search({ query: '端口', scope: 'workspace' }, model)
  assert.ok(Array.isArray(res))
  // read increments
  const rd = svc.read(m3.memory.id, model)
  assert.ok(rd.id === m3.memory.id)
  // status
  const st = svc.status(model)
  assert.equal(st.stats.total > 0, true)
  // evolution scan
  const scan = svc.scan({ trigger: 'manual' })
  assert.ok(scan.decay)
  // ledger exists
  const led = svc.listScopeLedgers()
  assert.ok(led.length >= 1)
  console.log('SMOKE OK', JSON.stringify({ stats: st.stats.total, ledgers: led.length, approvals: approvals.length, dream: dream.action }))
} finally {
  svc.close()
  try { rmSync(tmp, { recursive: true, force: true }) } catch {}
}
