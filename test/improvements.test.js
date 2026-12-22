import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/engine/service.js'
import { scanPersonaLeak } from '../src/engine/audit.js'

const DAY = 86400000
const BASE = Date.UTC(2026, 0, 1)
const mkTmp = () => mkdtempSync(join(tmpdir(), 'xingshu-improvements-test-'))

function setup(overrides = {}) {
  const dir = mkTmp()
  let clock = BASE
  const service = new MemoryService({
    dataDir: dir,
    now: () => clock,
    entryConfig: {
      defaultScope: 'workspace:test',
      ui: { enabled: false },
      capture: { enabled: false },
      vault: { enabled: false, dir: '' },
      ...overrides,
    },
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

test('persistent memories skip decay and R stays 1; only human can set them', async () => {
  const { service, human, model, advance, close } = setup()
  try {
    const m = await service.remember({
      title: '用户姓名', content: '用户叫庄晓佳。', scope: 'workspace',
    }, human)
    const marked = service.humanAction('persistent', m.memory.id, {}, human)
    assert.equal(marked.persistence, 'persistent')
    advance(365 * DAY)
    service.store.decay({ now: BASE + 365 * DAY })
    const after = service.getMemory(m.memory.id)
    assert.equal(after.status, 'active')
    assert.equal(after.R, 1)

    // 模型不能直接写 persistent
    await assert.rejects(() => service.remember({
      title: '模型持久', content: '模型不能绕开衰减。', scope: 'workspace', persistence: 'persistent',
    }, model), /persistent/)
  } finally {
    close()
  }
})

test('spaced review resets decay anchor only after explicit useful feedback', async () => {
  const { service, human, model, advance, close } = setup({ decay: { reviewMode: 'spaced' } })
  try {
    const m = await service.remember({
      title: '部署规则', content: '发布前先跑全量测试。', scope: 'workspace',
    }, human)
    const id = m.memory.id
    advance(70 * DAY)
    const beforeFeedback = service.getMemory(id)
    assert.ok(beforeFeedback.R < 0.6)

    await service.feedback(id, { kind: 'useful', query: '发布' }, model)
    const afterFeedback = service.getMemory(id)
    // useful 后衰减起点被重置到当前时间，R 回升接近 1
    assert.ok(afterFeedback.R > beforeFeedback.R)
    assert.ok(afterFeedback.R > 0.9)
  } finally {
    close()
  }
})

test('legacy review mode keeps lastVerifiedAt as decay anchor', async () => {
  const { service, human, model, advance, close } = setup({ decay: { reviewMode: 'legacy' } })
  try {
    const m = await service.remember({
      title: '部署规则', content: '发布前先跑全量测试。', scope: 'workspace',
    }, human)
    const id = m.memory.id
    advance(70 * DAY)
    const before = service.getMemory(id)
    await service.feedback(id, { kind: 'useful', query: '发布' }, model)
    const after = service.getMemory(id)
    // 起点仍是 lastVerifiedAt，没有重置；R 只因使用奖励延长稳定期而变化
    assert.equal(after.lastVerifiedAt, before.lastVerifiedAt)
    assert.ok(after.R < 0.7)
    assert.ok(Math.abs(after.R - Math.exp(-70 / after.stabilityDays)) < 1e-4)
  } finally {
    close()
  }
})

test('tombstone writes a hash-checked snapshot; restoreSnapshot dry-runs then restores', async () => {
  const { dir, service, human, close } = setup()
  try {
    const m = await service.remember({
      title: '要删除的记忆', content: '删除前应自动留快照。', scope: 'workspace',
    }, human)
    const id = m.memory.id
    const forgotten = await service.forget(id, { hard: true, reason: '测试' }, human)
    assert.equal(forgotten.memory.status, 'tombstoned')
    assert.ok(existsSync(join(dir, 'snapshots')))

    const snaps = service.listSnapshots()
    assert.equal(snaps.length, 1)
    assert.equal(snaps[0].valid, true)
    assert.equal(snaps[0].id, id)

    const dry = service.restoreSnapshot(snaps[0].name, { dryRun: true }, human)
    assert.equal(dry.dryRun, true)
    assert.equal(service.getMemory(id).status, 'tombstoned')

    const applied = service.restoreSnapshot(snaps[0].name, { dryRun: false }, human)
    assert.equal(applied.restored, true)
    assert.equal(service.getMemory(id).status, 'active')
  } finally {
    close()
  }
})

test('persona leak audit flags role lines without deleting and reports in doctor', async () => {
  const { service, human, close } = setup()
  try {
    await service.remember({
      title: '[角色] 助手', content: '本鱼是你的助手，始终用可爱语气回答。', scope: 'workspace',
    }, human)
    await service.remember({
      title: '正常事实', content: '用户偏好短句。', scope: 'workspace',
    }, human)
    const leaks = scanPersonaLeak({ title: '[角色] 助手', content: '本鱼是你的助手' })
    assert.ok(leaks.length >= 1)
    const doctor = service.memoryDoctor()
    assert.equal(doctor.personaLeak.hits, 1)
    assert.ok(doctor.issues.some((i) => i.code === 'PERSONA_LEAK'))
    // 只报告：记忆仍然在库里
    assert.equal(service.listMemories({ includeArchived: true }).length, 2)
  } finally {
    close()
  }
})
