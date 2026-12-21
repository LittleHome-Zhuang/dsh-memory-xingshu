import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/engine/service.js'
import { buildTools } from '../src/plugin/tools.js'
import { inferDomain, memoryDomain } from '../src/engine/domains.js'

const mkTmp = () => join(tmpdir(), `xingshu-domain-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)

test('domain inference separates family, work and finance', () => {
  assert.equal(inferDomain('妈妈周末来家里吃饭'), 'family')
  assert.equal(inferDomain('项目周五上线，记得跑测试'), 'work')
  assert.equal(inferDomain('信用卡账单这个月要还'), 'finance')
  // Regression: 「检查」在技术语境里很常见，不能因为一个词就误判成健康敏感域。
  assert.equal(inferDomain('部署前先检查端口占用'), 'work')
  assert.equal(inferDomain('提交前先跑测试检查一下'), 'work')
  assert.equal(inferDomain('明天去医院做体检'), 'health')
})

test('search isolates sensitive domains by default and supports explicit domain', async () => {
  const dir = mkTmp()
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: { defaultScope: 'workspace:test', ui: { enabled: false }, capture: { enabled: false } },
    startTimer: false,
  })
  const ctx = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'model' }
  try {
    await service.remember({ title: '工作项目安排', content: '项目安排：周五上线。', scope: 'workspace', source: 'user' }, { ...ctx, source: 'user' })
    await service.remember({ title: '家庭聚会安排', content: '家庭聚会安排：妈妈周六来家里。', scope: 'workspace', source: 'user' }, { ...ctx, source: 'user' })

    const all = service.listMemories({ limit: 10 })
    assert.ok(all.some((m) => memoryDomain(m) === 'work'))
    assert.ok(all.some((m) => memoryDomain(m) === 'family'))

    const normal = service.search({ query: '安排', limit: 10 }, ctx)
    assert.ok(normal.some((m) => memoryDomain(m) === 'work'))
    assert.ok(!normal.some((m) => memoryDomain(m) === 'family'))

    const family = service.search({ query: '安排', domain: 'family', limit: 10 }, ctx)
    assert.ok(family.length >= 1)
    assert.ok(family.every((m) => memoryDomain(m) === 'family' || memoryDomain(m) === 'global'))

    const tools = buildTools(service, () => service.config)
    const searchTool = tools.find((t) => t.name === 'memory_search')
    const out = await searchTool.execute({ query: '安排', domain: 'family' }, { agent: { id: 's1' } })
    assert.ok(out.count >= 1)
    assert.ok(out.results.every((r) => r.domain === 'family' || r.domain === 'global'))
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
