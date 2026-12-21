import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setupPlugin } from '../src/plugin/plugin.js'

const mkTmp = () => mkdtempSync(join(tmpdir(), 'xingshu-spctx-test-'))

// 模拟 Cordis 的 inject 上下文：只有声明过的服务可读，读其它属性会抛错。
// 真实报错即由此而来：cannot get property "agent" without inject。
function strictInjectCtx(target, allowed) {
  return new Proxy(target, {
    get(t, prop) {
      if (allowed.has(prop)) return Reflect.get(t, prop)
      throw new Error(`cannot get property "${String(prop)}" without inject`)
    },
  })
}

test('systemPrompt usage section reads agent from callback context, not un-injected ctx', () => {
  const dir = mkTmp()
  const sections = []
  const cleanups = []

  // systemPrompt 的 inject 回调只拿到 systemPrompt 一个服务；agent 未 inject。
  const spCtx = strictInjectCtx(
    { systemPrompt: { section(s) { sections.push(s); return () => {} } } },
    new Set(['systemPrompt']),
  )

  const ctx = {
    effect(fn) { const d = fn(); if (typeof d === 'function') cleanups.push(d); return d },
    on() { return () => {} },
    tools: { register: () => () => {} },
    commands: { register: () => () => {} },
    approval: { request: async () => 'allowed-once' },
    provide() { return () => {} },
    inject(deps, cb) { if (deps.includes('systemPrompt')) cb(spCtx) },
    get() { return undefined },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }

  try {
    setupPlugin(ctx, { dataDir: dir, ui: { enabled: false }, capture: { enabled: false } })
    const section = sections.find((s) => s.name === 'xingshu-memory:usage')
    assert.ok(section, '应注册 xingshu-memory:usage 段')
    assert.equal(typeof section.text, 'function')

    // 真实契约：systemPrompt 插值时把当前会话上下文作为第一个参数传给 text()。
    // 旧代码在闭包里读 spCtx.agent → 严格 Proxy 抛错；新代码读参数 context → 不抛。
    const context = { agent: { id: 'agent-1', session: { id: 'session-1' } } }
    const text = section.text(context)
    assert.match(text, /memory_search/)
    assert.match(text, /memory_remember.*主动记下来/)

    // 即使没有 agent 上下文，也不能抛错（回退到 default）。
    assert.doesNotThrow(() => section.text({}))
    assert.doesNotThrow(() => section.text())
  } finally {
    for (const c of cleanups) { try { c() } catch { /* ignore */ } }
    rmSync(dir, { recursive: true, force: true })
  }
})
