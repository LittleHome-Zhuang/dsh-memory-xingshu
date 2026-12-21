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

test('session/event: user/message + assistant/message + turn/end writes an active capture', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xingshu-capture-events-'))
  const listeners = new Map()
  const cleanups = []
  let facade = null
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
    on(name, fn) {
      listeners.set(name, fn)
      return () => listeners.delete(name)
    },
    tools: { register: () => () => {} },
    commands: { register: () => () => {} },
    approval: { request: async () => 'allowed-once' },
    provide(name, value) {
      if (name === 'xingshuMemory') facade = value
      return () => {}
    },
    inject(deps, cb) {
      if (!deps.includes('dshGo')) cb(this)
    },
    get(name) {
      if (name === 'llm') {
        return {
          stream: async function* (opts) {
            const prompt = opts.messages?.[0]?.content?.[0]?.text || ''
            // 仲裁提示词 -> NOOP；抽取提示词 -> 一条结构化事实
            const text = /仲裁|decision.*ADD.*UPDATE/.test(prompt)
              ? JSON.stringify({ decision: 'NOOP' })
              : JSON.stringify([{ type: 'feedback', content: '用户要求以后都先跑测试再提交', confidence: 0.9 }])
            yield { type: 'text-delta', text }
          },
        }
      }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'mock', model: 'mock' }) }
      return undefined
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  try {
    setupPlugin(ctx, {
      dataDir: dir,
      ui: { enabled: false },
      capture: { enabled: true, includeAssistant: true },
    })
    const emit = listeners.get('session/event')
    assert.equal(typeof emit, 'function')
    const session = { id: 'capture-e2e', header: { id: 'capture-e2e' } }
    emit(session, {
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '记住：以后都先跑测试再提交。' }] },
    })
    emit(session, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '好的，我会按这个规矩来。' }] } },
    })
    emit(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'stop' } } })

    const ok = await waitFor(() => facade?.service.listMemories({ status: 'active', limit: 10 }).length > 0)
    assert.equal(ok, true)
    const m = facade.service.listMemories({ status: 'active', limit: 10 })[0]
    assert.equal(m.source, 'capture')
    assert.equal(m.meta.evidence, undefined)
    assert.ok((m.tags || []).includes('自动记录'))
    assert.ok((m.tags || []).some((t) => t.startsWith('记忆类:')))
    assert.ok(m.meta?.autoCapture?.kind)
    assert.ok(m.content.includes('助手：'))
  } finally {
    for (const dispose of cleanups.reverse()) {
      try { dispose() } catch { /* ignore */ }
    }
    rmSync(dir, { recursive: true, force: true })
  }
})
