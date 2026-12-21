import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/engine/service.js'
import { buildTools } from '../src/plugin/tools.js'

const mkTmp = () => join(tmpdir(), `xingshu-tools-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)

test('memory_read pages long content and counts the hit once', async () => {
  const dir = mkTmp()
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: { defaultScope: 'workspace:test', ui: { enabled: false }, capture: { enabled: false } },
    startTimer: false,
  })
  try {
    const content = '甲'.repeat(1200) + '乙'.repeat(800) + '丙'.repeat(200)
    const created = await service.remember({
      title: '分页测试',
      content,
      scope: 'workspace:test',
    }, { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' })
    const id = created.memory.id
    const tools = buildTools(service, () => service.config)
    const read = tools.find((t) => t.name === 'memory_read')
    const exec = { agent: { id: 's1' } }
    const first = await read.execute({ id }, exec)
    assert.equal(first.contentLength, 2200)
    assert.equal(first.memory.content.length, 2000)
    assert.equal(first.truncated, true)
    assert.equal(first.nextOffset, 2000)
    assert.equal(service.getMemory(id).hits, 1)

    const second = await read.execute({ id, offset: 2000 }, exec)
    assert.equal(second.memory.content.length, 200)
    assert.equal(second.truncated, false)
    assert.equal(second.nextOffset, undefined)
    assert.equal(service.getMemory(id).hits, 1)

    const beyond = await read.execute({ id, offset: 99999 }, exec)
    assert.equal(beyond.memory.content, '')
    assert.equal(beyond.truncated, false)
    assert.equal(service.getMemory(id).hits, 1)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('tool definitions stay compact', () => {
  const defs = buildTools({}, () => ({}))
  assert.equal(defs.length, 6)
  const chars = defs.reduce((n, d) => n + JSON.stringify({ name: d.name, description: d.description, parameters: d.parameters }).length, 0)
  assert.ok(chars <= 2600, `tool definitions grew to ${chars} chars`)
})

test('model tools never return evidence fields', async () => {
  const dir = mkTmp()
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: { defaultScope: 'workspace:test', ui: { enabled: false }, capture: { enabled: false } },
    startTimer: false,
  })
  try {
    await service.remember({
      title: '带证据的记忆',
      content: '这是一条带证据的记忆正文。',
      scope: 'workspace:test',
      source: 'user',
      meta: { evidence: '这是绝对不能返回给模型的证据原文。' },
    }, { source: 'user', workspaceScope: 'workspace:test' })
    const tools = buildTools(service, () => service.config)
    const search = tools.find((t) => t.name === 'memory_search')
    const read = tools.find((t) => t.name === 'memory_read')
    const exec = { agent: { id: 's1' } }
    const sr = await search.execute({ query: '带证据' }, exec)
    assert.equal(sr.results[0].hasEvidence, true)
    assert.equal(JSON.stringify(sr).includes('绝对不能返回'), false)

    const rd = await read.execute({ id: sr.results[0].id }, exec)
    assert.equal(JSON.stringify(rd).includes('绝对不能返回'), false)
    assert.equal(rd.memory.meta?.evidence, undefined)
    assert.equal(rd.memory.content.includes('带证据的记忆正文'), true)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
