import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/engine/service.js'
import { canonicalFact } from '../src/engine/attribution.js'

const mkTmp = () => join(tmpdir(), `xingshu-attribution-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)

test('canonicalFact rewrites user first person but leaves 我们/自我 intact', () => {
  assert.equal(canonicalFact('我叫庄晓佳，1996年出生', 'user'), '用户叫庄晓佳，1996年出生')
  assert.equal(canonicalFact('我的偏好是短句', 'user'), '用户的偏好是短句')
  assert.equal(canonicalFact('我们周末去爬山', 'user'), '我们周末去爬山')
  assert.equal(canonicalFact('自我认知', 'user'), '自我认知')
})

test('user facts are normalized to third person with subject and raw evidence', async () => {
  const dir = mkTmp()
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: { defaultScope: 'workspace:test', ui: { enabled: false }, capture: { enabled: false } },
    startTimer: false,
  })
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  try {
    const r = await service.remember({
      title: '我叫庄晓佳',
      content: '我叫庄晓佳，我的生日是1996年6月3日。',
      scope: 'workspace',
      source: 'user',
    }, human)
    const m = r.memory
    assert.equal(m.subject, 'user')
    assert.equal(m.meta.subject, 'user')
    assert.ok(m.tags.includes('关于:user'))
    assert.equal(m.title, '用户叫庄晓佳')
    assert.equal(m.content, '用户叫庄晓佳，用户的生日是1996年6月3日。')
    assert.ok(String(m.meta.evidence).includes('我叫庄晓佳'))

    const toolResults = service.search({ query: '庄晓佳', limit: 10 }, human)
    assert.ok(toolResults.length >= 1)
    assert.equal(toolResults[0].subject, 'user')
    assert.ok(String(toolResults[0].content).startsWith('用户'))

    const revised = service.humanAction('revise', m.id, {
      content: '我住在白鹭区。',
    }, human)
    assert.equal(revised.content, '用户住在白鹭区。')
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
