import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/engine/service.js'

const DAY = 86400000
const BASE = Date.UTC(2026, 0, 1)
const mkTmp = () => mkdtempSync(join(tmpdir(), 'xingshu-recall-decay-test-'))

function setup() {
  const dir = mkTmp()
  let clock = BASE
  const service = new MemoryService({
    dataDir: dir,
    now: () => clock,
    entryConfig: { defaultScope: 'workspace:test', ui: { enabled: false }, capture: { enabled: false }, writeGate: { requireReview: true } },
    startTimer: false,
  })
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  const model = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'model' }
  const advance = (ms) => { clock += ms }
  const close = () => {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return { dir, service, human, model, advance, close }
}

test('search exposure increments recall count without changing R, hits or lastVerifiedAt', async () => {
  const { service, human, model, advance, close } = setup()
  try {
    const m = await service.remember({
      title: '上线检查', content: '部署前先检查端口占用。', scope: 'workspace',
    }, human)
    const id = m.memory.id
    advance(5 * DAY)
    const before = service.getMemory(id)
    assert.equal(before.recallCount, 0)
    assert.equal(before.hits, 0)

    const hits = service.search({ query: '端口占用', limit: 10 }, model)
    assert.ok(hits.some((x) => x.id === id))
    const after = service.getMemory(id)
    assert.equal(after.recallCount, 1)
    assert.equal(after.lastRecalledAt, new Date(BASE + 5 * DAY).toISOString())
    assert.equal(after.R, before.R)
    assert.equal(after.lastVerifiedAt, before.lastVerifiedAt)
    assert.equal(after.hits, before.hits)
    assert.equal(after.stabilityDays, before.stabilityDays)
  } finally {
    close()
  }
})

test('read and same-session useful extend stability, dedupe session useful, cap at double base', async () => {
  const { service, human, model, close } = setup()
  try {
    const m = await service.remember({
      title: '提交约定', content: '提交前先跑全量测试。', scope: 'workspace',
    }, human)
    const id = m.memory.id
    const created = service.getMemory(id)
    assert.equal(created.stabilityDays, 120)
    assert.equal(created.lastVerifiedAt, created.createdAt)

    const afterRead = service.read(id, model)
    assert.equal(afterRead.useCount, 1)
    assert.equal(afterRead.usageBonusDays, 24)
    assert.equal(afterRead.stabilityDays, 144)
    assert.equal(afterRead.lastVerifiedAt, created.lastVerifiedAt)

    const f1 = await service.feedback(id, { kind: 'useful', query: '提交' }, model)
    assert.equal(f1.memory.useCount, 2)
    assert.equal(f1.memory.stabilityDays, 168)
    assert.equal(f1.memory.lastVerifiedAt, created.lastVerifiedAt)

    const f2 = await service.feedback(id, { kind: 'useful', query: '提交' }, model)
    assert.equal(f2.memory.useCount, 2)
    assert.equal(f2.memory.stabilityDays, 168)
    assert.equal(f2.memory.lastVerifiedAt, created.lastVerifiedAt)

    for (let i = 0; i < 4; i += 1) service.read(id, model)
    const capped = service.getMemory(id)
    assert.equal(capped.useCount, 6)
    assert.equal(capped.usageBonusDays, 120)
    assert.equal(capped.stabilityDays, 240)
    assert.ok(capped.stabilityDays <= created.baseStabilityDays * 2 + 1e-9)
    assert.equal(capped.lastVerifiedAt, created.lastVerifiedAt)
  } finally {
    close()
  }
})

test('expired use bonus drops back but keeps human confirmation lift', async () => {
  const { service, human, model, advance, close } = setup()
  try {
    const m = await service.remember({
      title: '复核规则', content: '发布后观察一小时再收尾。', scope: 'workspace',
    }, human)
    const id = m.memory.id
    service.read(id, model)
    const used = service.getMemory(id)
    assert.equal(used.stabilityDays, 144)
    assert.equal(used.usageBonusDays, 24)

    const confirmed = service.humanAction('confirm', id, {}, human)
    assert.equal(confirmed.stabilityDays, 216)
    assert.equal(confirmed.usageBonusDays, 24)
    assert.equal(confirmed.lastVerifiedAt, used.lastVerifiedAt)

    advance(15 * DAY)
    service.store.decay({ now: BASE + 15 * DAY })
    const after = service.getMemory(id)
    assert.equal(after.status, 'active')
    assert.equal(after.usageBonusDays, 0)
    assert.equal(after.stabilityDays, 192)
    assert.equal(after.lastVerifiedAt, confirmed.lastVerifiedAt)
  } finally {
    close()
  }
})

test('decay only downgrades to stale; never archives, never creates proposals', async () => {
  const { service, human, model, advance, close } = setup()
  try {
    const m = await service.remember({
      title: '临时排查', content: '先看日志再重启服务。', scope: 'workspace',
    }, human)
    const id = m.memory.id
    advance(100 * DAY)
    const result = service.store.decay({ now: BASE + 100 * DAY })
    assert.equal(result.archived, 0)
    assert.equal(service.getMemory(id).status, 'stale')
  } finally {
    close()
  }
})
test('long-unused memory is downgraded to stale, never archived', async () => {
  const { service, human, advance, close } = setup()
  try {
    const m = await service.remember({
      title: '长期不用', content: '这条规则已经没人再查。', scope: 'workspace',
    }, human)
    const id = m.memory.id
    advance(100 * DAY)
    const result = service.store.decay({ now: BASE + 100 * DAY })
    assert.equal(result.archived, 0)
    assert.equal(service.getMemory(id).status, 'stale')
  } finally {
    close()
  }
})
test('T0, locked and candidate memories skip usage bonus and decay', async () => {
  const { service, human, model, advance, close } = setup()
  try {
    const t0 = await service.remember({
      title: '红线', content: '未经允许不得删除数据。', locked: true, scope: 'workspace',
    }, human)
    const locked = await service.remember({
      title: '锁定经验', content: '锁定条目不应被衰减。', scope: 'workspace',
    }, human)
    service.humanAction('lock', locked.memory.id, {}, human)
    const candidate = await service.remember({
      title: '候选经验', content: '候选条目不参与奖励。', scope: 'workspace',
    }, model)
    assert.equal(candidate.memory.status, 'candidate')

    service.read(t0.memory.id, model)
    service.read(locked.memory.id, model)
    service.read(candidate.memory.id, human)
    for (const id of [t0.memory.id, locked.memory.id, candidate.memory.id]) {
      const m = service.getMemory(id)
      assert.equal(m.usageBonusDays, 0)
    }
    assert.equal(service.getMemory(locked.memory.id).stabilityDays, 120)
    assert.equal(service.getMemory(candidate.memory.id).stabilityDays, 120)

    advance(100 * DAY)
    service.store.decay({ now: BASE + 100 * DAY })
    assert.equal(service.getMemory(t0.memory.id).status, 'active')
    assert.equal(service.getMemory(t0.memory.id).R, 1)
    assert.equal(service.getMemory(locked.memory.id).status, 'active')
    assert.equal(service.getMemory(locked.memory.id).stabilityDays, 120)
    assert.equal(service.getMemory(candidate.memory.id).status, 'candidate')
  } finally {
    close()
  }
})

test('wrong/outdated halves confirmed stability, clears use bonus and speeds up R', async () => {
  const { service, human, model, advance, close } = setup()
  try {
    const m = await service.remember({
      title: '部署步骤', content: '先备份再发布。', scope: 'workspace',
    }, human)
    const id = m.memory.id
    const control = await service.remember({
      title: '对照条目', content: '先备份再发布（对照）。', scope: 'workspace',
    }, human)
    const controlId = control.memory.id

    service.read(id, model)
    const used = service.getMemory(id)
    assert.equal(used.stabilityDays, 144)
    assert.equal(used.usageBonusDays, 24)
    const verifiedAt = used.lastVerifiedAt

    const wrong = await service.feedback(id, { kind: 'wrong', reason: '已经改了' }, model)
    assert.equal(wrong.memory.status, 'stale')
    assert.equal(wrong.memory.stabilityDays, 60)
    assert.equal(wrong.memory.baseStabilityDays, 60)
    assert.equal(wrong.memory.usageBonusDays, 0)
    assert.equal(wrong.memory.lastVerifiedAt, verifiedAt)

    // 衰减扫描和读取都不会把惩罚顶回去；stale 期间只撤奖励、不叠加奖励
    advance(5 * DAY)
    service.store.decay({ now: BASE + 5 * DAY })
    const afterDecay = service.getMemory(id)
    assert.equal(afterDecay.stabilityDays, 60)
    assert.equal(afterDecay.usageBonusDays, 0)
    service.read(id, human)
    const afterHumanRead = service.getMemory(id)
    assert.equal(afterHumanRead.stabilityDays, 60)
    assert.equal(afterHumanRead.usageBonusDays, 0)

    // 第 100 天：惩罚后的条目 R 已低于归档阈值，对照组只是待复核，证明衰减确实加速
    advance(95 * DAY)
    service.store.decay({ now: BASE + 100 * DAY })
    assert.equal(service.getMemory(id).status, 'stale')
    const controlNow = service.getMemory(controlId)
    assert.equal(controlNow.status, 'stale')
    assert.ok(controlNow.R > 0.25)
  } finally {
    close()
  }
})

test('human confirm restores active after penalty and allows recent use bonus again', async () => {
  const { service, human, model, close } = setup()
  try {
    const m = await service.remember({
      title: '提交约定', content: '提交前先跑全量测试。', scope: 'workspace',
    }, human)
    const id = m.memory.id
    service.read(id, model)
    const wrong = await service.feedback(id, { kind: 'wrong', reason: '口径变了' }, model)
    assert.equal(wrong.memory.stabilityDays, 60)
    assert.equal(wrong.memory.baseStabilityDays, 60)

    const confirmed = service.humanAction('confirm', id, {}, human)
    assert.equal(confirmed.status, 'active')
    assert.equal(confirmed.stabilityDays, 90)
    assert.equal(confirmed.baseStabilityDays, 60)
    assert.equal(confirmed.usageBonusDays, 0)

    service.read(id, model)
    const usedAgain = service.getMemory(id)
    assert.equal(usedAgain.status, 'active')
    assert.equal(usedAgain.useCount, 2)
    assert.equal(usedAgain.usageBonusDays, 24)
    assert.equal(usedAgain.stabilityDays, 114)
  } finally {
    close()
  }
})

test('outdated on active penalizes once; repeated negative feedback on stale does not halve again', async () => {
  const { service, human, model, close } = setup()
  try {
    const m = await service.remember({
      title: '旧版接口', content: '接口地址使用 v1。', scope: 'workspace',
    }, human)
    const id = m.memory.id
    const first = await service.feedback(id, { kind: 'outdated', reason: '已升级 v2' }, model)
    assert.equal(first.memory.status, 'stale')
    assert.equal(first.memory.stabilityDays, 60)
    assert.equal(first.memory.baseStabilityDays, 60)

    const second = await service.feedback(id, { kind: 'wrong', reason: '再次否定' }, model)
    assert.equal(second.memory.status, 'stale')
    assert.equal(second.memory.stabilityDays, 60)
    assert.equal(second.memory.baseStabilityDays, 60)
    assert.equal(second.memory.feedbackStats.wrong, 1)
    assert.equal(second.memory.feedbackStats.outdated, 1)
  } finally {
    close()
  }
})

test('useless only lowers confidence and strength; other negative feedback respects T0, locked, candidate', async () => {
  const { service, human, model, close } = setup()
  try {
    const active = await service.remember({
      title: '可用条目', content: '这条仍然有效。', scope: 'workspace',
    }, human)
    service.read(active.memory.id, model)
    const before = service.getMemory(active.memory.id)
    const useless = await service.feedback(active.memory.id, { kind: 'useless', query: '无关' }, model)
    assert.equal(useless.memory.status, 'active')
    assert.equal(useless.memory.stabilityDays, before.stabilityDays)
    assert.equal(useless.memory.baseStabilityDays, before.baseStabilityDays)
    assert.equal(useless.memory.usageBonusDays, before.usageBonusDays)
    assert.ok(useless.memory.confidence < before.confidence)
    assert.ok(useless.memory.strength < before.strength)

    const t0 = await service.remember({
      title: '红线', content: '未经允许不得删除数据。', locked: true, scope: 'workspace',
    }, human)
    let t0Err = null
    try {
      await service.feedback(t0.memory.id, { kind: 'wrong', reason: '想改' }, model)
    } catch (e) {
      t0Err = e
    }
    assert.ok(t0Err)
    assert.equal(service.getMemory(t0.memory.id).status, 'active')
    assert.equal(service.getMemory(t0.memory.id).stabilityDays, 365000)
    service.humanAction('unlock', t0.memory.id, {}, human)
    const t0Stale = await service.feedback(t0.memory.id, { kind: 'wrong', reason: '人类解锁后指出错误' }, human)
    assert.equal(t0Stale.memory.status, 'stale')
    assert.equal(t0Stale.memory.stabilityDays, 365000)
    assert.equal(t0Stale.memory.baseStabilityDays, 365000)
    assert.equal(t0Stale.memory.usageBonusDays, 0)

    const locked = await service.remember({
      title: '锁定经验', content: '锁定条目不变。', scope: 'workspace',
    }, human)
    service.humanAction('lock', locked.memory.id, {}, human)
    let lockErr = null
    try {
      await service.feedback(locked.memory.id, { kind: 'wrong', reason: '不准确' }, model)
    } catch (e) {
      lockErr = e
    }
    assert.ok(lockErr)
    assert.equal(service.getMemory(locked.memory.id).status, 'active')
    assert.equal(service.getMemory(locked.memory.id).stabilityDays, 120)

    const candidate = await service.remember({
      title: '候选经验', content: '候选条目不参与负反馈稳定期惩罚。', scope: 'workspace',
    }, model)
    assert.equal(candidate.memory.status, 'candidate')
    const candidateStale = await service.feedback(candidate.memory.id, { kind: 'wrong', reason: '不准确' }, model)
    assert.equal(candidateStale.memory.status, 'stale')
    assert.equal(candidateStale.memory.stabilityDays, 120)
    assert.equal(candidateStale.memory.baseStabilityDays, 120)
    assert.equal(candidateStale.memory.usageBonusDays, 0)
  } finally {
    close()
  }
})
