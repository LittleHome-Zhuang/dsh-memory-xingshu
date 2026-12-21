import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/engine/service.js'

const mkTmp = () => join(tmpdir(), `xingshu-quality-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)

test('evidence, direct conflict resolution, revision chain and usefulness feedback', async () => {
  const dir = mkTmp()
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: {
      defaultScope: 'workspace:test',
      ui: { enabled: false },
      capture: { enabled: false },
      vault: { enabled: false, dir: '' },
      pick: { provider: '', model: '', schedule: { enabled: false, hour: 23, minute: 30, mode: 'today', maxSessions: 1 } },
    },
    startTimer: false,
  })
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  try {
    const old = await service.remember({
      title: '住处',
      content: '她住在白鹭区，离学校很近。',
      scope: 'workspace',
      source: 'user',
      meta: { evidence: '她住在白鹭区，离学校很近。' },
    }, human)

    const next = await service.remember({
      title: '住处纠正',
      content: '其实她不住白鹭区，住在青山。',
      scope: 'workspace',
      source: 'user',
      meta: { evidence: '其实她不住白鹭区，住在青山。' },
    }, human)

    // 冲突直接裁决：无提案，旧记忆自动 stale，新记忆记 supersedes + supersededAt
    assert.equal(service.getMemory(old.memory.id).status, 'stale')
    const meta = service.getMemory(next.memory.id).meta || {}
    assert.ok((meta.supersedes || []).includes(old.memory.id))
    assert.ok(meta.supersededAt)

    await service.humanAction('revise', next.memory.id, { content: '她住在青山，离公司更近。' }, human)
    const revised = service.getMemory(next.memory.id)
    assert.ok((revised.meta?.revisions || []).length >= 1)
    assert.equal(revised.meta.revisions[0].before.content, '其实她不住白鹭区，住在青山。')

    const useful = await service.feedback(next.memory.id, { kind: 'useful', reason: '回答里用到了' }, human)
    assert.equal(useful.memory.feedbackStats.useful, 1)

    service.search({ query: '青山', limit: 5 }, human)
    const doctor = service.memoryDoctor()
    assert.ok(doctor.recall.searches7d >= 1)
    assert.ok(doctor.total >= 2)
    assert.ok(Array.isArray(doctor.issues))
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
