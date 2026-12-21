import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/engine/service.js'

const dir = join(tmpdir(), `xingshu-demo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
const service = new MemoryService({
  dataDir: dir,
  entryConfig: { defaultScope: 'workspace:demo' },
  approvalHandler: async () => 'denied',
  startTimer: false,
})
const human = { sessionId: 'demo-human', workspaceScope: 'workspace:demo', source: 'user', agent: 'demo' }
const model = { sessionId: 'demo-model', workspaceScope: 'workspace:demo', source: 'model', agent: 'demo' }

try {
  const t0 = await service.remember({ title: '红线', content: '演示：不可自动修改的事实', locked: true, scope: 'workspace' }, human)
  const t2 = await service.remember({ title: '经验', content: '演示：先复现再修复', scope: 'workspace', tags: ['demo'] }, model)
  console.log('红线人类写入：', t0.memory.status, 'locked=' + t0.memory.locked, 'R=' + t0.memory.R)
  console.log('普通模型写入：', t2.memory.status, t2.memory.scope)

  const found = service.search({ query: '复现', scope: 'workspace' }, human)
  console.log('检索命中：', found.map((m) => `${m.id}:${m.title}`).join(', ') || '（无）')

  const fb = await service.feedback(t2.memory.id, { kind: 'confirmed' }, human)
  console.log('人类确认候选：', fb.direct ? '直接生效' : '未确认', '->', fb.memory.status)

  const dream = await service.dream({ action: 'propose', scope: 'workspace' }, human)
  console.log('星梦整理：', dream.dream?.counts ? JSON.stringify(dream.dream.counts) : '无变更')
  const status = service.status({ workspaceScope: 'workspace:demo', source: 'user' })
  console.log('统计：total=' + status.stats.total + ' active=' + (status.stats.byStatus?.active || 0))
} finally {
  service.close()
  rmSync(dir, { recursive: true, force: true })
}

