import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService, rerankBriefingCandidates } from '../src/engine/service.js'

const mkTmp = () => join(tmpdir(), `xingshu-briefing-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)

test('rerankBriefingCandidates reorders by usefulness without mutating score', () => {
  const entries = [
    { m: { id: 'bad', feedbackStats: { lastKind: 'useless', useless: 2 } }, score: 9 },
    { m: { id: 'mid1', feedbackStats: {} }, score: 5 },
    { m: { id: 'good', feedbackStats: { lastKind: 'useful', useful: 1 } }, score: 1 },
    { m: { id: 'mid2', feedbackStats: {} }, score: 4 },
  ]
  const out = rerankBriefingCandidates(entries, { feedback: true })
  assert.deepEqual(out.map((e) => e.m.id), ['good', 'mid1', 'mid2', 'bad'])
  assert.equal(entries[0].score, 9)
  assert.equal(rerankBriefingCandidates(entries, { feedback: false }), entries)
})

test('briefing dedupes by session and resets on demand', async () => {
  const dir = mkTmp()
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: {
      defaultScope: 'workspace:test',
      briefing: { enabled: true, maxChars: 1200, maxItems: 6, domain: '' },
      capture: { enabled: false },
    },
    startTimer: false,
  })
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  try {
    const good = await service.remember({
      title: 'A 有用事实', content: '用户偏好短句。', persistence: 'persistent', domain: 'work', scope: 'workspace:test', source: 'user',
    }, human)
    const bad = await service.remember({
      title: 'B 没用事实', content: '用户不关心天气。', persistence: 'persistent', domain: 'work', scope: 'workspace:test', source: 'user',
    }, human)
    await service.feedback(good.memory.id, { kind: 'useful' }, human)
    await service.feedback(bad.memory.id, { kind: 'useless' }, human)

    const first = service.briefing({ sessionId: 's1' })
    assert.ok(first.indexOf('A 有用事实') < first.indexOf('B 没用事实'))
    assert.equal(service.briefing({ sessionId: 's1' }), '')
    assert.ok(service.briefing({ sessionId: 's2' }).includes('A 有用事实'))
    service.resetBriefingSeen('s1')
    assert.ok(service.briefing({ sessionId: 's1' }).includes('A 有用事实'))
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
