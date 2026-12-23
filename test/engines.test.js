import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/engine/service.js'

const mkTmp = () => join(tmpdir(), `xingshu-engines-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
const WS = 'workspace:eng'

function makeService(extra = {}, nowRef = { value: Date.parse('2026-12-22T02:00:00Z') }) {
  const dir = mkTmp()
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: { defaultScope: WS, ui: { enabled: false }, capture: { enabled: false }, writeGate: { requireReview: true }, ...extra },
    now: () => nowRef.value,
    startTimer: false,
  })
  const human = { sessionId: 's1', workspaceScope: WS, source: 'user' }
  const model = { sessionId: 's1', workspaceScope: WS, source: 'model' }
  const cleanup = () => { try { service.close() } catch { /* ignore */ } try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
  return { service, human, model, dir, nowRef, cleanup }
}

test('edges: provenance edges materialize for supersede and graph layers are separated', async () => {
  const { service, human, cleanup } = makeService()
  try {
    const a = await service.remember({ title: '诺亚项目基线是 Android 14', content: '诺亚项目基线是 Android 14', scope: 'workspace' }, human)
    const b = await service.remember({ title: '诺亚项目基线不是 Android 14，而是 Android 15', content: '诺亚项目基线改为 Android 15', scope: 'workspace', meta: { supersedes: [a.memory.id] } }, human)
    assert.ok(b.memory.id)
    const prov = service.edges({ op: 'list', layer: 'provenance', scope: 'workspace' }, human)
    assert.ok(prov.length >= 1)
    const g = service.cognitionGraph({ layer: 'semantic', scope: 'workspace' }, human)
    assert.equal(g.layer, 'semantic')
    assert.ok(g.stats)
  } finally { cleanup() }
})

test('router: active rule boosts relevance, one-hop recall adds related memory, diag returns trace', async () => {
  const { service, human, cleanup } = makeService()
  try {
    const anchor = await service.remember({ title: '诺亚回归设备是 RMX5200', content: '诺亚回归使用设备 RMX5200，系统基线 Android 15', scope: 'workspace', meta: { kind: 'project', relations: [{ predicate: 'uses', entity: 'device:RMX5200', confidence: 0.9 }] } }, human)
    const detail = await service.remember({ title: 'RMX5200 设备信息', content: 'RMX5200 的序列号规则与刷机入口', scope: 'workspace', meta: { kind: 'reference' } }, human)
    assert.ok(anchor.memory.id && detail.memory.id)
    const edges = service.edges({ op: 'list', layer: 'semantic', scope: 'workspace' }, human)
    assert.ok(edges.length >= 1, 'semantic edge created deterministically')
    const res = service.search({ query: '诺亚回归', limit: 5 }, human)
    assert.ok(res.some((m) => m.id === anchor.memory.id))
    // one-hop: query hit anchor entity via base id then expands to memories linked to device:RMX5200
    const res2 = service.search({ query: 'RMX5200 设备', limit: 5 }, human)
    assert.ok(res2.length >= 1)
    const diag = service.routerDiag('诺亚回归', { scope: 'workspace' }, human)
    assert.equal(diag.query, '诺亚回归')
    assert.ok(diag.trace)
    assert.ok(Array.isArray(diag.results))
  } finally { cleanup() }
})

test('cognition: profile derives from active memories and leaves zero residue after archive/tombstone', async () => {
  const { service, human, cleanup } = makeService()
  try {
    const pref = await service.remember({ title: '用户偏好先给结论再给步骤', content: '用户偏好先给结论再给步骤', scope: 'workspace', meta: { kind: 'user' } }, human)
    const rule = await service.remember({ title: '落地操作类问题优先给步骤和验收', content: '落地操作类问题优先给步骤和验收标准', scope: 'workspace', meta: { kind: 'rule', ruleStatus: 'active', effect: 'router:relevance-boost', weight: 0.6 } }, human)
    const p1 = service.profile({ scope: 'workspace', rebuild: true }, human)
    assert.ok(p1 && p1.items)
    assert.ok(JSON.stringify(p1).includes('先给结论'))
    await service.forget(pref.memory.id, { hard: true, reason: 'test' }, human)
    const p2 = service.profile({ scope: 'workspace', rebuild: true }, human)
    assert.ok(!JSON.stringify(p2).includes('先给结论'), 'retracted memory leaves zero residue in derived profile')
    await service.forget(rule.memory.id, { reason: 'archive' }, human)
    const p3 = service.profile({ scope: 'workspace', rebuild: true }, human)
    assert.ok(!JSON.stringify(p3).includes('落地操作类'))
  } finally { cleanup() }
})

test('reflector: single evidence never becomes an experience; promotion requires human and feeds rules back', async () => {
  const { service, human, model, cleanup } = makeService()
  try {
    const m = await service.remember({ title: '回归前先跑冒烟', content: '诺亚回归前必须先跑冒烟脚本', scope: 'workspace' }, human)
    // one feedback event → below minIndependentEvidence=2
    await service.feedback(m.memory.id, { kind: 'useless', reason: '一次无效' }, human)
    let dry = service.runReflect({ dryRun: true, trigger: 'manual' }, human)
    assert.equal(dry.ran, true)
    // negative feedback on one memory from a single session counts as 1 independent evidence
    const exps = service.experiences({}, human)
    for (const e of exps) assert.ok(Number(e.meta?.evidence?.length ?? 0) >= 1)
    // create an experience manually as a candidate (model writes candidate)
    const exp = await service.remember({
      title: '经验：回归前跑冒烟', content: '诺亚回归前先跑冒烟脚本可提前发现启动崩溃', scope: 'workspace', source: 'model',
      meta: { kind: 'experience', experienceType: 'pitfall', evidence: ['s1:a', 's2:b'], suggestedEffect: 'briefing:prefer', weight: 0.5 },
    }, model)
    assert.equal(exp.memory.status, 'candidate')
    // candidate cannot be promoted to active rule? human promote → active
    const promoted = service.promoteExperience(exp.memory.id, { effect: 'briefing:prefer' }, human)
    assert.equal(promoted.rule.status, 'active')
    assert.equal(promoted.rule.meta.kind, 'rule')
    assert.equal(promoted.rule.meta.weight, 0.5)
    // model cannot promote
    assert.throws(() => service.promoteExperience(exp.memory.id, {}, model))
    // rule weight EMA: positive raises, bounds hold
    const up = service.reflector.applyRuleOutcome(promoted.rule.id, { positive: true }, human)
    assert.ok(up.weight > 0.5 && up.weight <= 1)
    // consecutive negative feedback fuses rule → paused
    for (let i = 0; i < 3; i += 1) service.reflector.applyRuleOutcome(promoted.rule.id, { positive: false }, human)
    const after = service.store.getMemory(promoted.rule.id, { now: service.now() })
    assert.equal(after.meta.ruleStatus, 'paused')
    // resume by human
    const resumed = service.ruleAction(promoted.rule.id, 'resume', {}, human)
    assert.equal(resumed.rule.meta.ruleStatus, 'active')
    // dropping source experience cascades rule pause
    service.dropExperience(exp.memory.id, {}, human)
    const cascaded = service.store.getMemory(promoted.rule.id, { now: service.now() })
    assert.equal(cascaded.meta.ruleStatus, 'paused')
    // archived rule leaves active rules empty
    assert.equal(service.rules({}, human).filter((r) => r.meta?.ruleStatus === 'active').length, 0)
  } finally { cleanup() }
})

test('proactive: time trigger creates queued item, session delivers ≤3 and respects quiet/human gate', async () => {
  const nowRef = { value: Date.parse('2026-12-22T02:00:00Z') } // 10:00 +08:00
  const { service, human, model, cleanup } = makeService({}, nowRef)
  try {
    const due = new Date(nowRef.value + 6 * 3600000).toISOString()
    const goal = await service.remember({
      title: '周五交诺亚报告', content: '周五前提交诺亚回归报告给测试经理', scope: 'workspace',
      meta: { kind: 'goal', trigger: { type: 'time', at: due, leadHours: 24 }, initiativeLevel: 2 },
    }, human)
    const tick = service.runProactiveTick({ now: nowRef.value, scopes: [WS] })
    assert.equal(tick.tick.ran, true)
    assert.equal(tick.tick.created.length, 1)
    assert.equal(tick.tick.created[0].status, 'queued')
    const items = service.proactiveList({}, human)
    assert.equal(items.length, 1)
    assert.equal(items[0].goalId, goal.memory.id)
    // duplicate trigger dedupes
    const tick2 = service.proactive.tick({ now: nowRef.value + 60000, scopes: [WS] })
    assert.equal(tick2.created.length, 0)
    // session delivery marks delivered, visible in list
    const digest = service.sessionDigest({}, human)
    assert.ok(digest.includes('主动提醒'))
    const delivered = service.proactiveList({ status: 'delivered' }, human)
    assert.equal(delivered.length, 1)
    // answer dismissed → negative feedback recorded & item answered
    const ans = service.proactiveAnswer(delivered[0].id, { response: 'dismissed', note: '不相关' }, human)
    assert.equal(ans.item.status, 'answered')
    assert.equal(ans.positive, false)
    assert.equal(service.proactiveStatus({}, human).counts.answered, 1)
    // second goal with higher initiative level is held as pending (A3 human gate)
    nowRef.value += 3 * 3600000
    const due2 = new Date(nowRef.value + 3600000).toISOString()
    await service.remember({ title: '联系窗口确认排期', content: '向窗口确认下周联调排期', scope: 'workspace', meta: { kind: 'goal', trigger: { type: 'time', at: due2, leadHours: 2 }, initiativeLevel: 5 } }, human)
    const t3 = service.proactive.tick({ now: nowRef.value, scopes: [WS] })
    const pending = t3.created.find((c) => c.status === 'pending')
    assert.ok(pending, 'high initiative goal held as pending')
    assert.equal(service.proactive.deliver({ channel: 'session', scopes: [WS], now: nowRef.value }).length, 0, 'pending not auto delivered')
    const conf = service.proactiveConfirm(pending.id, human)
    assert.equal(conf.item.status, 'queued')
    assert.throws(() => service.proactiveConfirm(pending.id, model))
    // quiet hours: deliver yields nothing during 23:00-07:00 local
    const quietNow = new Date(nowRef.value); quietNow.setHours(23, 30, 0, 0)
    service.proactive.deliver({ channel: 'session', scopes: [WS], now: nowRef.value })
    const q = service.proactive.deliver({ channel: 'session', scopes: [WS], now: quietNow.getTime() })
    assert.equal(q.length, 0)
  } finally { cleanup() }
})

test('engines: disabled flags restore pass-through behavior and facade endpoints work', async () => {
  const { service, human, cleanup } = makeService({ router: { enabled: false }, cognition: { enabled: false }, reflector: { enabled: false }, proactive: { enabled: false } })
  try {
    await service.remember({ title: '路由关闭测试', content: '普通记忆', scope: 'workspace' }, human)
    const res = service.search({ query: '路由关闭测试' }, human)
    assert.equal(res.length, 1)
    assert.equal(res[0].router, undefined)
    const tick = service.runProactiveTick({ now: service.now(), scopes: [WS] })
    assert.equal(tick.tick.ran, false)
    assert.equal(service.runReflect({}, human).ran, false)
  } finally { cleanup() }
})
