import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/engine/service.js'

const mkTmp = () => join(tmpdir(), `xingshu-housekeeping-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)

test('housekeeping compacts evidence, ages candidates and prunes old audit events', async () => {
  const dir = mkTmp()
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: {
      defaultScope: 'workspace:test',
      ui: { enabled: false },
      writeGate: { requireReview: true },
      capture: { enabled: false },
      vault: { enabled: false, dir: '' },
      pick: { provider: '', model: '', schedule: { enabled: false, hour: 23, minute: 30, mode: 'today', maxSessions: 1 } },
      housekeeping: { enabled: true, intervalMinutes: 30, auditDays: 30, candidateStaleDays: 7, candidateArchiveDays: 60, compactEvidence: true },
    },
    startTimer: false,
  })
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  const model = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'model' }
  try {
    const evidence = `${'这是很长的证据句。'.repeat(50)}最后一句。`
    const created = await service.remember({
      title: '旧候选',
      content: '一条很久以前的候选记忆。',
      scope: 'workspace',
      source: 'model',
      meta: { evidence },
    }, model)
    const id = created.memory.id
    service.store._setFields(id, { createdAt: new Date(Date.now() - 80 * 86400000).toISOString(), updatedAt: new Date(Date.now() - 80 * 86400000).toISOString() }, { now: Date.now() })
    service.store.recordEvent('search', { query: 'old', resultCount: 0 }, { time: Date.now() - 100 * 86400000 })
    service.store.recordEvent('search', { query: 'new', resultCount: 1 }, { time: Date.now() })

    const r = service.housekeeping({ force: true })
    assert.ok(r.evidenceCompacted >= 1)
    assert.ok(r.candidatesArchived >= 1)
    assert.equal(service.getMemory(id).status, 'archived')
    assert.ok(String(service.getMemory(id).meta.evidence).length < String(evidence).length)

    const events = service.listEvents({ limit: 100 })
    assert.ok(events.some((e) => e.data?.query === 'new'))
    assert.ok(!events.some((e) => e.data?.query === 'old'))

    const doctor = service.memoryDoctor()
    assert.ok(doctor.volume.events >= 1)
    assert.ok(doctor.housekeeping)
    assert.ok(doctor.housekeeping.auditDeleted >= 1)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
