import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as zlib from 'node:zlib'
import { MemoryService } from '../src/engine/service.js'
import { MemoryVault } from '../src/engine/vault.js'
import { PickManager, parsePickResult, readSessionModel, buildPickPrompt } from '../src/plugin/pick.js'

function writeSessionLog(root, id, events) {
  const dir = join(root, 'sessions', '--test--', `session-${id}`)
  mkdirSync(dir, { recursive: true })
  const frames = events.map((e) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(e)}\n`)))
  const path = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(path, Buffer.concat(frames))
  return path
}

test('parsePickResult accepts fenced JSON and normalizes kinds', () => {
  const r = parsePickResult('```json\n{"diary":"今天","memories":[{"kind":"weird","title":"t","content":"c"}]}\n```')
  assert.equal(r.diary, '今天')
  assert.equal(r.memories.length, 1)
  assert.equal(r.memories[0].kind, 'project')
  assert.equal(r.memories[0].subject, 'user')
  assert.equal(parsePickResult('not json'), null)
  const withSubject = parsePickResult(JSON.stringify({
    diary: 'd',
    memories: [{ kind: 'user', subject: 'assistant', title: '偏好', content: '助手偏好简洁' }],
  }))
  assert.equal(withSubject.memories[0].subject, 'assistant')
})

test('pick prompt asks for strict JSON', () => {
  const p = buildPickPrompt({ day: '2026-01-02', transcript: '[10:00] 用户：记住这个', sourceTitle: 'S' })
  assert.ok(p.includes('只输出一个 JSON'))
  assert.ok(p.includes('不要调用任何工具'))
  assert.ok(p.includes('第三人称'))
})

test('readSessionModel reads provider/model from log frames', () => {
  const home = mkdtempSync(join(tmpdir(), 'xingshu-pick-home-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    writeSessionLog(home, 'model-test', [
      { type: 'session', id: 'session-model-test', cwd: '/tmp', createdAt: 1 },
      { type: 'request/header', time: 2, data: { header: { config: { provider: 'prov', model: 'm1' } } } },
    ])
    assert.deepEqual(readSessionModel('session-model-test'), { provider: 'prov', model: 'm1' })
  } finally {
    process.env.DSH_HOME = oldHome
    rmSync(home, { recursive: true, force: true })
  }
})

test('PickManager slices a day, runs a working agent, writes active memories + diary + raw + progress', async () => {
  const home = mkdtempSync(join(tmpdir(), 'xingshu-pick-home-'))
  const dataDir = mkdtempSync(join(tmpdir(), 'xingshu-pick-data-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const now = Date.now()
  const day = (() => { const d = new Date(now); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` })()
  writeSessionLog(home, 'source-1', [
    { type: 'session', id: 'session-source-1', cwd: '/tmp', createdAt: now - 1000 },
    { type: 'session/title', time: now - 900, data: { title: '源会话标题' } },
    { type: 'user/message', time: now - 800, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '记住：以后都先跑测试再提交。' }] } },
    { type: 'assistant/message', time: now - 700, data: { message: { content: [{ type: 'text', text: '好的。' }] } } },
  ])
  const createdSessions = []
  let response = { diary: '整理了一天', memories: [{ kind: 'feedback', title: '先测试再提交', content: '以后提交前先跑测试。', why: '避免回归', how: '每次提交前执行' }] }
  const messages = []
  let idleResolve = null
  let idlePromise = Promise.resolve()
  const agent = {
    session: {
      id: 'session-worker',
      deriveMessages: () => messages,
      flush: async () => {},
    },
    followup(msg) {
      messages.push({ role: 'user', content: msg.content })
      messages.push({ role: 'assistant', content: [{ type: 'text', text: JSON.stringify(response) }] })
    },
    whenIdle() { return idlePromise },
  }
  const ctx = {
    get(name) {
      if (name === 'agents') return { create: async (opts) => { createdSessions.push(opts); return { agent, dispose: () => {} } } }
      if (name === 'sessions') return { flush: async () => {} }
      if (name === 'sessionTitle') return { rename: () => {} }
      if (name === 'llm' || name === 'agentDefaultModel') return undefined
      return undefined
    },
  }
  const service = new MemoryService({
    dataDir,
    entryConfig: { defaultScope: 'workspace:test', ui: { enabled: false }, capture: { enabled: false }, vault: { enabled: true, dir: '' }, pick: { provider: 'test-prov', model: 'test-model' } },
    startTimer: false,
  })
  const vault = new MemoryVault({ service, getConfig: () => service.config })
  service.vault = vault
  try {
    const manager = new PickManager({ service, getConfig: () => service.config, ctx, logger: { warn: () => {}, info: () => {} } })
    await manager.start({ sessionId: 'session-source-1', mode: 'full' })
    const ok = await (async () => {
      for (let i = 0; i < 100; i += 1) {
        if (!manager.running) return true
        await new Promise((r) => setTimeout(r, 20))
      }
      return false
    })()
    assert.equal(ok, true)
    assert.equal(manager.task.state, 'done', JSON.stringify(manager.task))
    assert.equal(manager.task.captured, 1)
    assert.equal(createdSessions.length, 1)
    assert.equal(createdSessions[0].agentOptions.provider, 'test-prov')
    assert.equal(createdSessions[0].agentOptions.model, 'test-model')
    const memories = service.listMemories({ status: 'active', limit: 10 })
    assert.equal(memories.length, 1)
    assert.equal(memories[0].source, 'pick')
    assert.equal(memories[0].meta.evidence, undefined)
    assert.ok(memories[0].tags.includes('拾星'))
    assert.ok(memories[0].tags.includes('记忆类:feedback'))
    assert.equal(memories[0].meta.pick.sourceSession, 'session-source-1')
    assert.equal(memories[0].meta.pick.day, day)
    const root = vault.dir()
    assert.ok(existsSync(join(root, '日记', 'session-source-1', `${day}.md`)))
    assert.ok(existsSync(join(root, '原始对话', 'session-source-1', `${day}.txt`)))
    const progress = manager.readProgress()
    assert.equal(progress.sessions['session-source-1'].lastDay, day)
    assert.ok(progress.workers.length >= 1)
  } finally {
    vault.close()
    service.close()
    process.env.DSH_HOME = oldHome
    rmSync(home, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('mergeSessions combines two sessions into candidates and records a worker', async () => {
  const home = mkdtempSync(join(tmpdir(), 'xingshu-merge-home-'))
  const dataDir = mkdtempSync(join(tmpdir(), 'xingshu-merge-data-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const now = Date.now()
  writeSessionLog(home, 'merge-a', [
    { type: 'session', id: 'session-merge-a', cwd: '/tmp', createdAt: now - 2000 },
    { type: 'session/title', time: now - 1900, data: { title: '会话甲' } },
    { type: 'user/message', time: now - 1800, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '我喜欢短句。' }] } },
  ])
  writeSessionLog(home, 'merge-b', [
    { type: 'session', id: 'session-merge-b', cwd: '/tmp', createdAt: now - 1700 },
    { type: 'session/title', time: now - 1600, data: { title: '会话乙' } },
    { type: 'user/message', time: now - 1500, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '以后都先跑测试。' }] } },
  ])
  const messages = []
  const agent = {
    session: { id: 'session-merge-worker', deriveMessages: () => messages, flush: async () => {} },
    followup(msg) {
      messages.push({ role: 'user', content: msg.content })
      messages.push({ role: 'assistant', content: [{ type: 'text', text: JSON.stringify({
        diary: '合并了两个会话的规则。',
        memories: [{ kind: 'feedback', title: '先跑测试', content: '提交前先跑测试，避免回归。', why: '重复出现', how: '提交前执行', evidence: '以后都先跑测试。' }],
      }) }] })
    },
    whenIdle() { return Promise.resolve() },
  }
  const ctx = {
    get(name) {
      if (name === 'agents') return { create: async () => ({ agent, dispose: () => {} }) }
      if (name === 'sessions') return { flush: async () => {} }
      if (name === 'sessionTitle') return { rename: () => {} }
      return undefined
    },
  }
  const service = new MemoryService({
    dataDir,
    entryConfig: {
      defaultScope: 'workspace:test',
      ui: { enabled: false },
      capture: { enabled: false },
      vault: { enabled: true, dir: '' },
      pick: { provider: 'merge-prov', model: 'merge-model', schedule: { enabled: false, hour: 23, minute: 30, mode: 'today', maxSessions: 1 } },
    },
    startTimer: false,
  })
  const vault = new MemoryVault({ service, getConfig: () => service.config })
  service.vault = vault
  let manager = null
  try {
    manager = new PickManager({ service, getConfig: () => service.config, ctx, logger: { warn: () => {}, info: () => {} } })
    const result = await manager.mergeSessions({ sessionIds: 'session-merge-a,session-merge-b' })
    assert.equal(result.task.state, 'done')
    assert.equal(result.task.captured, 1)
    const workers = manager.listWorkers()
    assert.equal(workers[0].kind, 'merge')
    assert.equal(workers[0].status, 'done')
    const merged = service.listMemories({ query: '提交前先跑测试', limit: 10 })
    assert.equal(merged.length, 1)
    assert.ok(merged[0].tags.includes('合并整理'))
    const events = service.listEvents({ limit: 50 })
    assert.ok(events.some((e) => e.type === 'vault' && e.data?.action === 'pick-merge'))
  } finally {
    vault.close()
    try { manager?.close() } catch { /* ignore */ }
    service.close()
    process.env.DSH_HOME = oldHome
    rmSync(home, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('PickManager direct mode calls llm.stream without tools or a work session', async () => {
  const home = mkdtempSync(join(tmpdir(), 'xingshu-pick-direct-home-'))
  const dataDir = mkdtempSync(join(tmpdir(), 'xingshu-pick-direct-data-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const now = Date.now()
  writeSessionLog(home, 'direct-source', [
    { type: 'session', id: 'session-direct-source', cwd: '/tmp', createdAt: now - 1000 },
    { type: 'session/title', time: now - 900, data: { title: '直接调用测试' } },
    { type: 'user/message', time: now - 800, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '记住：我叫庄晓佳，1996年出生。' }] } },
  ])
  let captured = null
  let agentCreated = false
  const reply = JSON.stringify({
    diary: '测试日记',
    memories: [{ kind: 'user', subject: 'user', title: '用户身份', content: '用户的姓名是庄晓佳，出生于1996年。', domain: 'self', why: '测试', how: '测试', evidence: '记住：我叫庄晓佳，1996年出生。' }],
  })
  const llm = {
    async *stream(options) {
      captured = options
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const ctx = {
    get(name) {
      if (name === 'llm') return llm
      if (name === 'agents') return { create: async () => { agentCreated = true; throw new Error('不应创建工作会话') } }
      if (name === 'sessions') return { flush: async () => {} }
      if (name === 'sessionTitle') return { rename: () => {} }
      return undefined
    },
  }
  const service = new MemoryService({
    dataDir,
    entryConfig: {
      defaultScope: 'workspace:test', ui: { enabled: false }, capture: { enabled: false }, vault: { enabled: false, dir: '' },
      pick: { provider: 'local-qwen', model: 'test-model', direct: true, maxTranscriptChars: 500, schedule: { enabled: false, hour: 23, minute: 30, mode: 'today', maxSessions: 1 } },
    },
    startTimer: false,
  })
  let manager = null
  try {
    manager = new PickManager({ service, getConfig: () => service.config, ctx, logger: { warn: () => {}, info: () => {} } })
    const task = await manager.startAndWait({ sessionId: 'session-direct-source', mode: 'full' })
    assert.equal(task.state, 'done')
    assert.equal(agentCreated, false)
    assert.equal(captured.provider, 'local-qwen')
    assert.equal(captured.tools, undefined)
    assert.equal(captured.maxTokens, 2048)
    const list = service.listMemories({ query: '庄晓佳', limit: 10 })
    assert.ok(list.length >= 1)
    assert.equal(list[0].source, 'pick')
    assert.equal(list[0].subject, 'user')
  } finally {
    try { manager?.close() } catch { /* ignore */ }
    service.close()
    process.env.DSH_HOME = oldHome
    rmSync(home, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  }
})
