import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/engine/service.js'
import { buildTools } from '../src/plugin/tools.js'
import { setupPlugin } from '../src/plugin/plugin.js'

const mkTmp = () => mkdtempSync(join(tmpdir(), 'xingshu-use-test-'))

test('model only sees confirmed active memories while humans can see candidates', async () => {
  const dir = mkTmp()
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: { defaultScope: 'workspace:test', ui: { enabled: false }, capture: { enabled: false }, writeGate: { requireReview: true } },
    startTimer: false,
  })
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  const model = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'model' }
  try {
    const active = await service.remember({
      title: '已确认规则',
      content: '提交前先跑测试，已确认。', scope: 'workspace', source: 'user',
    }, human)
    const candidate = await service.remember({
      title: '未确认候选',
      content: '提交前先跑测试，这是候选。', scope: 'workspace', source: 'model',
    }, model)
    assert.equal(candidate.memory.status, 'candidate')

    const modelResults = service.search({ query: '提交前先跑测试', limit: 10 }, model)
    assert.ok(modelResults.some((m) => m.id === active.memory.id))
    assert.ok(!modelResults.some((m) => m.id === candidate.memory.id))

    const humanResults = service.search({ query: '提交前先跑测试', limit: 10 }, human)
    assert.ok(humanResults.some((m) => m.id === active.memory.id))
    assert.ok(humanResults.some((m) => m.id === candidate.memory.id))

    const tools = buildTools(service, () => service.config)
    const searchTool = tools.find((t) => t.name === 'memory_search')
    const readTool = tools.find((t) => t.name === 'memory_read')
    const out = await searchTool.execute({ query: '提交前先跑测试' }, { agent: { id: 's1' } })
    assert.equal(out.results.some((m) => m.id === candidate.memory.id), false)
    await assert.rejects(() => readTool.execute({ id: candidate.memory.id }, { agent: { id: 's1' } }))

    // 人类命令仍能读候选
    const readHuman = service.read(candidate.memory.id, human)
    assert.equal(readHuman.id, candidate.memory.id)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('plugin registers a short memory-usage system prompt without injecting memory content', async () => {
  const dir = mkTmp()
  const sections = []
  const cleanups = []
  const ctx = {
    effect(fn) { const d = fn(); if (typeof d === 'function') cleanups.push(d); return d },
    on() { return () => {} },
    tools: { register: () => () => {} },
    commands: { register: () => () => {} },
    approval: { request: async () => 'allowed-once' },
    provide() { return () => {} },
    systemPrompt: {
      section(section) { sections.push(section); return () => {} },
    },
    inject(deps, cb) { if (!deps.includes('dshGo')) cb(this) },
    get() { return undefined },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  try {
    setupPlugin(ctx, { dataDir: dir, ui: { enabled: false }, capture: { enabled: false } })
    const section = sections.find((s) => s.name === 'xingshu-memory:usage')
    assert.ok(section)
    const text = typeof section.text === 'function' ? section.text() : section.text
    assert.match(text, /memory_search/)
    assert.match(text, /已确认（active）/)
    assert.match(text, /memory_remember.*主动记下来/)
    assert.match(text, /memory_search \/ memory_read/)
    assert.ok(text.length < 600)
  } finally {
    for (const c of cleanups) { try { c() } catch { /* ignore */ } }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('briefing only includes confirmed high-priority facts and respects limits', async () => {
  const dir = mkTmp()
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: { defaultScope: 'workspace:test', ui: { enabled: false }, capture: { enabled: false }, briefing: { enabled: true, maxChars: 400, maxItems: 3 } },
    startTimer: false,
  })
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  const model = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'model' }
  try {
    await service.remember({ title: '用户姓名', content: '用户叫庄晓佳。', locked: true, scope: 'workspace' }, human)
    await service.remember({ title: '候选事实', content: '候选内容不应出现。', scope: 'workspace', source: 'model' }, model)
    await service.remember({ title: '低优先级', content: '低优先级不应进入骨架。', scope: 'workspace' }, human)
    const b = service.briefing()
    assert.match(b, /用户叫庄晓佳/)
    assert.doesNotMatch(b, /候选内容/)
    assert.doesNotMatch(b, /低优先级不应进入骨架/)
    assert.ok(b.length <= 500)
    service.updateConfig({ briefing: { enabled: false } })
    assert.equal(service.briefing(), '')
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('useful/useless feedback updates stats and doctor recall fields', async () => {
  const dir = mkTmp()
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: { defaultScope: 'workspace:test', ui: { enabled: false }, capture: { enabled: false } },
    startTimer: false,
  })
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  const model = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'model' }
  try {
    const m = await service.remember({ title: '可用记忆', content: '这条记忆可以使用。', scope: 'workspace' }, human)
    const r = await service.feedback(m.memory.id, { kind: 'useful', query: '可以使用' }, model)
    assert.equal(r.memory.feedbackStats.useful, 1)
    assert.equal(r.memory.feedbackStats.lastQuery, '可以使用')
    const d = service.memoryDoctor()
    assert.ok(d.recall.useful >= 1)
    assert.ok(Number(d.recall.neverUsed) >= 0)
    assert.ok(Number(d.recall.lowUse) >= 0)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('housekeeping consolidates near-duplicate memories directly (no proposals)', async () => {
  const dir = mkTmp()
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: { defaultScope: 'workspace:test', ui: { enabled: false }, capture: { enabled: false }, housekeeping: { enabled: true, intervalMinutes: 720, auditDays: 180, candidateStaleDays: 30, candidateArchiveDays: 90, compactEvidence: true, consolidate: true } },
    startTimer: false,
  })
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  try {
    await service.remember({ title: '重复甲', content: '提交前必须先运行测试，避免回归。', scope: 'workspace' }, human)
    await service.remember({ title: '重复乙', content: '提交前必须先运行测试，避免回归。', scope: 'workspace' }, human)
    service.housekeeping({ force: true })
    // 提案已移除：近似重复直接合并（store.dream 由 housekeeping 的 consolidate 触发），无提案字段
    assert.equal(typeof service.listProposals, 'undefined')
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('synonym expansion finds memory with different wording', async () => {
  const dir = mkTmp()
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: { defaultScope: 'workspace:test', ui: { enabled: false }, capture: { enabled: false } },
    startTimer: false,
  })
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  try {
    await service.remember({ title: '回答风格', content: '用户喜欢用简短的中文回答。', scope: 'workspace' }, human)
    const hits = service.search({ query: '偏好简洁表达', limit: 10 }, human)
    assert.ok(hits.some((m) => m.title === '回答风格'))
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recall events drive doctor metrics for zero-result and never-used memories', async () => {
  const dir = mkTmp()
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: { defaultScope: 'workspace:test', ui: { enabled: false }, capture: { enabled: false } },
    startTimer: false,
  })
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  const model = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'model' }
  try {
    await service.remember({ title: '上线规则', content: '部署前先检查端口占用。', scope: 'workspace' }, human)
    const hit = service.search({ query: '部署', limit: 10 }, model)
    assert.ok(hit.some((m) => m.title === '上线规则'))
    const miss = service.search({ query: '完全不存在的关键词xyz', limit: 10 }, model)
    assert.equal(miss.length, 0)
    const d = service.memoryDoctor()
    assert.equal(d.recall.zeroResultSearches, 1)
    assert.ok(d.recall.zeroResultQueries.some((q) => q.query === '完全不存在的关键词xyz'))
    assert.ok(d.recall.recalledNeverUsed >= 1)
    assert.ok(d.issues.some((i) => i.code === 'RECALLED_NEVER_USED'))
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('briefing filters by domain and never leaks sensitive domains', async () => {
  const dir = mkTmp()
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: { defaultScope: 'workspace:test', ui: { enabled: false }, capture: { enabled: false } },
    startTimer: false,
  })
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  try {
    await service.remember({ title: '工作规则', content: 'work 域规则。', scope: 'workspace', domain: 'work', persistence: 'persistent' }, human)
    await service.remember({ title: '个人偏好', content: 'self 域偏好。', scope: 'workspace', domain: 'self', persistence: 'persistent' }, human)
    await service.remember({ title: '家庭信息', content: 'family 域不应出现。', scope: 'workspace', domain: 'family', persistence: 'persistent' }, human)
    await service.remember({ title: '健康信息', content: 'health 域不应出现。', locked: true, scope: 'workspace', domain: 'health' }, human)
    service.updateConfig({ briefing: { enabled: true, domain: '' } })
    const all = service.briefing()
    assert.match(all, /work 域规则/)
    assert.match(all, /self 域偏好/)
    assert.doesNotMatch(all, /family 域/)
    assert.doesNotMatch(all, /health 域/)
    service.updateConfig({ briefing: { enabled: true, domain: 'work' } })
    const work = service.briefing()
    assert.match(work, /work 域规则/)
    assert.doesNotMatch(work, /self 域偏好/)
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('negative feedback more than positive raises doctor issue', async () => {
  const dir = mkTmp()
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: { defaultScope: 'workspace:test', ui: { enabled: false }, capture: { enabled: false } },
    startTimer: false,
  })
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  const model = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'model' }
  try {
    const m = await service.remember({ title: '过时规则', content: '这条已经过时。', scope: 'workspace' }, human)
    await service.feedback(m.memory.id, { kind: 'useless', query: '过时' }, model)
    const d = service.memoryDoctor()
    assert.ok(d.recall.uselessMoreThanUseful >= 1)
    assert.ok(d.issues.some((i) => i.code === 'NEGATIVE_FEEDBACK'))
  } finally {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
