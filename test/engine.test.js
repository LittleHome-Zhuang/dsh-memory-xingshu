import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/engine/service.js'

const mkTmp = () => join(tmpdir(), `xingshu-engine-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)

function setup(overrides = {}) {
  const dir = mkTmp()
  const approvals = []
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: { defaultScope: 'workspace:test', writeGate: { requireReview: true }, ...overrides },
    approvalHandler: async (req) => { approvals.push(req); return 'allowed-once' },
    startTimer: false,
  })
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user', agent: 'agent-1' }
  const model = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'model', agent: 'agent-1' }
  return { dir, service, approvals, human, model }
}

test('trust gates: human T0 active locked, model T0 rejected, model T2 candidate', async () => {
  const { dir, service, human, model } = setup()
  try {
    const t0 = await service.remember({ title: '红线', content: '不可改', locked: true, scope: 'workspace' }, human)
    assert.equal(t0.memory.status, 'active')
    assert.equal(t0.memory.locked, true)

    await assert.rejects(() => service.remember({ title: 'x', content: 'y', locked: true, scope: 'workspace' }, model), /锁定|红线|TRUST/)

    const t2 = await service.remember({ title: '踩坑经验', content: '需要先检查端口占用', tags: ['debug'], scope: 'workspace' }, model)
    assert.equal(t2.memory.status, 'candidate')

    const t3 = await service.remember({ title: '临时笔记', content: '当前会话记录', scope: 'session' }, human)
    assert.equal(t3.memory.status, 'active')
    assert.ok(t3.memory.scope.startsWith('session:'))
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('feedback: confirmed direct, wrong marks stale, locked T0 protected', async () => {
  const { dir, service, human, model } = setup()
  try {
    const t2 = await service.remember({ title: '真实经验', content: '关闭端口占用后再启动', scope: 'workspace' }, model)
    const fb = await service.feedback(t2.memory.id, { kind: 'confirmed' }, model)
    assert.equal(fb.memory.status, 'active')
    assert.equal(fb.direct, true)

    const t2b = await service.remember({ title: '另一条经验', content: '复盘日志后再提交', scope: 'workspace' }, model)
    const wrong = await service.feedback(t2b.memory.id, { kind: 'wrong', reason: '不准确' }, model)
    assert.equal(wrong.memory.status, 'stale')

    const t0 = await service.remember({ title: '红线', content: '不可改', locked: true, scope: 'workspace' }, human)
    let lockErr = null
    try { await service.feedback(t0.memory.id, { kind: 'wrong', reason: '想改' }, model) } catch (e) { lockErr = e }
    assert.equal(service.getMemory(t0.memory.id).status, 'active')
    assert.equal(service.getMemory(t0.memory.id).locked, true)
    if (lockErr) assert.match(String(lockErr.message), /锁定|LOCK/)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
test('soft forget archives, hard forget requires human, search/read/status/ledgers work', async () => {
  const { dir, service, human, model } = setup()
  try {
    const m1 = await service.remember({ title: '端口约定', content: '服务默认面板端口是 4399', scope: 'workspace' }, human)
    await service.remember({ title: '日志规范', content: '日志要保留 trace id', scope: 'workspace' }, human)

    const soft = await service.forget(m1.memory.id, {}, model)
    assert.equal(soft.memory.status, 'archived')

    const m2 = await service.remember({ title: '临时事项', content: '会话结束就丢弃', scope: 'session' }, human)
    await assert.rejects(() => service.forget(m2.memory.id, { hard: true }, model), /仅人类|node|approval|permission/i)

    const hits = service.search({ query: '端口', scope: 'workspace' }, human)
    assert.ok(Array.isArray(hits))

    const read = service.read(m2.memory.id, model)
    assert.equal(read.id, m2.memory.id)

    const st = service.status(human)
    assert.ok(st.stats.total >= 2)
    assert.ok(service.listScopeLedgers().length >= 1)

    const scan = service.scan({ trigger: 'manual' })
    assert.ok(scan.decay)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dream directly merges near-duplicate memories (no proposal)', async () => {
  const { dir, service, human, model } = setup()
  try {
    const a = await service.remember({ title: '近似经验A', content: '重复的内容示例甲', scope: 'workspace' }, human)
    const b = await service.remember({ title: '近似经验B', content: '重复的内容示例甲', scope: 'workspace' }, human)
    const dream = service.dream({ scope: 'workspace' }, model)
    assert.ok(dream.dream.created >= 1)
    // 无提案：服务层不再有 listProposals
    assert.equal(typeof service.listProposals, 'undefined')
    assert.ok(a.memory.id && b.memory.id)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
test('locked memories never decay; normal memories retain via stability', async () => {
  const dir = mkTmp()
  const base = Date.now()
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: { defaultScope: 'workspace:test' },
    startTimer: false,
  })
  const humanAt = (now) => ({ sessionId: 's1', workspaceScope: 'workspace:test', source: 'user', now })
  try {
    const locked = await service.remember({ title: '锁定', content: '锁定记忆内容', scope: 'workspace', locked: true }, humanAt(base))
    const normal = await service.remember({ title: '普通', content: '普通记忆内容', scope: 'workspace' }, humanAt(base))
    const later = base + 100 * 86400000
    service.store.decay({ now: later })
    assert.equal(service.store.getMemory(locked.memory.id, { now: later }).status, 'active')
    // 锁定记忆即红线，永不衰减，R 恒为 1
    assert.equal(service.store.getMemory(locked.memory.id, { now: later }).R, 1)
    // 普通记忆只降级为 stale，永不自动归档
    const n = service.store.getMemory(normal.memory.id, { now: later })
    assert.ok(['active', 'stale'].includes(n.status))
    assert.notEqual(n.status, 'archived')
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
test('locking a memory keeps it active and prevents stale', async () => {
  const { dir, service, human } = setup()
  try {
    const mem = await service.remember({ title: '重要原则', content: '重要原则内容', scope: 'workspace' }, human)
    const locked = service.humanAction('lock', mem.memory.id, {}, human)
    assert.equal(locked.status, 'active')
    assert.equal(locked.locked, true)
    assert.equal(locked.R, 1)
    assert.throws(() => service.humanAction('stale', mem.memory.id, {}, human), /锁定|LOCKED/)
    service.humanAction('unlock', mem.memory.id, {}, human)
    assert.equal(service.getMemory(mem.memory.id).locked, false)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('review off by default: model writes go active, redline still requires human', async () => {
  const { dir, service, human, model } = setup({ writeGate: { requireReview: false } })
  try {
    const mem = await service.remember({ title: '默认直写', content: '模型写入直接生效', scope: 'workspace' }, model)
    assert.equal(mem.memory.status, 'active')
    await assert.rejects(() => service.remember({ title: '红线', content: '不可改', locked: true, scope: 'workspace' }, model), /锁定|红线|TRUST/)
    const t0 = await service.remember({ title: '红线', content: '不可改', locked: true, scope: 'workspace' }, human)
    assert.equal(t0.memory.status, 'active')
    assert.equal(t0.memory.locked, true)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
