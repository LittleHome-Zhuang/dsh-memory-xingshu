import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setupPlugin } from '../src/plugin/plugin.js'

const waitFor = async (fn, timeoutMs = 1500) => {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return false
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'xingshu-proactive-subscribe-'))
  const cleanups = []
  let facade = null
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
    on() { return () => {} },
    tools: { register: () => () => {} },
    commands: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    webServer: { register: () => () => {} },
    approval: { request: async () => 'allowed-once' },
    provide(name, value) { if (name === 'xingshuMemory') facade = value; return () => {} },
    inject(deps, cb) { if (!deps.includes('dshGo')) cb(this) },
    get(name) {
      if (name === 'llm') return { stream: async function* () {} }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'mock', model: 'mock' }) }
      return undefined
    },
    logger: { info() {}, warn() {}, error() {} },
  }
  setupPlugin(ctx, { dataDir: dir, ui: { enabled: false }, capture: { enabled: false }, proactive: { enabled: false } })
  const close = () => {
    for (const dispose of cleanups.reverse()) { try { dispose() } catch { /* ignore */ } }
    rmSync(dir, { recursive: true, force: true })
  }
  return { get facade() { return facade }, close }
}

test('facade.proactive.subscribe 首帧 snapshot + 增量推事件 + cancel 停止', async () => {
  const { facade, close } = setup()
  try {
    const frames = []
    const cancel = facade.proactive.subscribe((f) => frames.push(f), { pollMs: 250 })
    assert.equal(frames.length, 1)
    assert.equal(frames[0].type, 'snapshot')
    assert.ok(frames[0].status && typeof frames[0].status === 'object')

    // 写一条 proactive 事件（pause 走 _event -> recordEvent('proactive', ...)）
    facade.service.proactive.pause()
    const got = await waitFor(() => frames.some((f) => f.type === 'event' && f.action === 'pause'))
    assert.equal(got, true, '订阅者收到 pause 事件')
    const pauseFrame = frames.find((f) => f.type === 'event' && f.action === 'pause')
    assert.equal(pauseFrame.seq > 0, true)
    assert.ok(pauseFrame.data && typeof pauseFrame.data === 'object')

    // cancel 后不再推送
    const before = frames.length
    cancel()
    facade.service.proactive.resume()
    await new Promise((r) => setTimeout(r, 600))
    assert.equal(frames.length, before, 'cancel 后不再收到新事件')
  } finally {
    close()
  }
})

test('facade.proactive.subscribe 按 scope 过滤事件', async () => {
  const { facade, close } = setup()
  try {
    const frames = []
    const cancel = facade.proactive.subscribe((f) => frames.push(f), { pollMs: 250, scopes: ['workspace:a'] })
    assert.equal(frames[0].type, 'snapshot')

    // 只写 workspace:a 可见的 proactive 事件
    facade.service.store.recordEvent('proactive', { action: 'custom', marker: 'a' }, { scope: 'workspace:a' })
    const gotA = await waitFor(() => frames.some((f) => f.type === 'event' && f.data?.marker === 'a'))
    assert.equal(gotA, true, '收到可见 scope 的事件')

    cancel()
  } finally {
    close()
  }
})
