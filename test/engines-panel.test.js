import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/engine/service.js'
import { startPanelServer } from '../src/panel/server.js'
import { buildCommands } from '../src/plugin/commands.js'

const mkTmp = () => join(tmpdir(), `xingshu-engines-panel-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)

async function setup() {
  const dir = mkTmp()
  const nowRef = { value: Date.parse('2026-12-22T02:00:00Z') }
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: { defaultScope: 'workspace:test', ui: { enabled: true, host: '127.0.0.1', port: 0 }, capture: { enabled: false } },
    now: () => nowRef.value,
    startTimer: false,
  })
  const panel = await startPanelServer({ service, getConfig: () => service.config, host: '127.0.0.1', port: 0 })
  const api = async (path, opts = {}) => {
    const res = await fetch(panel.url + path, {
      ...opts,
      headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    })
    return { status: res.status, data: await res.json() }
  }
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  const cleanup = async () => {
    await panel.close()
    try { service.close() } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true })
  }
  return { dir, service, panel, api, human, nowRef, cleanup }
}

test('panel exposes 0.4.0 engine endpoints and human-only rule actions', async () => {
  const { service, api, human, nowRef, cleanup } = await setup()
  try {
    const due = new Date(nowRef.value + 3600000).toISOString()
    await service.remember({ title: '诺亚回归设备是 RMX5200', content: '诺亚回归使用设备 RMX5200', scope: 'workspace', meta: { kind: 'project', relations: [{ predicate: 'uses', entity: 'device:RMX5200' }] } }, human)
    await service.remember({ title: '周五交诺亚报告', content: '周五前提交诺亚回归报告', scope: 'workspace', meta: { kind: 'goal', trigger: { type: 'time', at: due, leadHours: 4 } } }, human)

    let r = await api('/api/health')
    assert.equal(r.status, 200)
    assert.equal(r.data.version, '0.4.0')

    r = await api('/api/engines')
    assert.equal(r.status, 200)
    assert.ok(r.data.engines.proactive)
    assert.ok(r.data.engines.router)

    r = await api('/api/graph?layer=semantic')
    assert.equal(r.status, 200)
    assert.ok(r.data.graph.nodes.length >= 1)
    assert.ok(r.data.graph.edges.length >= 1, 'semantic edge visible via panel')

    r = await api('/api/graph?layer=provenance')
    assert.equal(r.status, 200)
    assert.equal(r.data.graph.layer, 'provenance')

    r = await api('/api/profile?rebuild=1')
    assert.equal(r.status, 200)
    assert.ok(r.data.profile)

    r = await api('/api/router/diag?q=' + encodeURIComponent('诺亚回归'))
    assert.equal(r.status, 200)
    assert.ok(Array.isArray(r.data.diag.results))
    assert.ok(r.data.diag.results.length >= 1)

    r = await api('/api/edges')
    assert.equal(r.status, 200)
    const edge = r.data.edges[0]
    assert.ok(edge)
    r = await api('/api/edges/confirm', { method: 'POST', body: { id: edge.id } })
    assert.equal(r.status, 200)
    assert.equal(r.data.edge.status, 'active')
    r = await api('/api/edges/drop', { method: 'POST', body: { id: edge.id } })
    assert.equal(r.status, 200)

    r = await api('/api/proactive')
    assert.equal(r.status, 200)
    const tick = service.proactiveTick({}, human)
    assert.ok(tick.created.length >= 1, 'time trigger created an item')
    r = await api('/api/proactive')
    assert.ok(r.data.status.counts.items >= 1)
    const item = r.data.items[0]
    assert.ok(item)
    r = await api('/api/proactive/answer', { method: 'POST', body: { id: item.id, response: 'done', note: '已完成' } })
    assert.equal(r.status, 200)
    assert.equal(r.data.result.item.status, 'answered')

    r = await api('/api/proactive/pause', { method: 'POST', body: {} })
    assert.equal(r.data.status.paused, true)
    r = await api('/api/proactive/resume', { method: 'POST', body: {} })
    assert.equal(r.data.status.paused, false)

    r = await api('/api/reflect/run', { method: 'POST', body: { dryRun: true } })
    assert.equal(r.status, 200)
    assert.equal(r.data.result.ran, true)

    r = await api('/api/rules')
    assert.equal(r.status, 200)
    assert.ok(Array.isArray(r.data.rules))

    r = await api('/api/experiences')
    assert.equal(r.status, 200)
    assert.ok(Array.isArray(r.data.experiences))

    r = await api('/api/router/diag')
    assert.equal(r.status, 400)

    // human-only enforcement at the service layer (model context rejected)
    const modelCtx = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'model' }
    assert.throws(() => service.ruleAction('x', 'pause', {}, modelCtx))
    assert.throws(() => service.promoteExperience('x', {}, modelCtx))
  } finally { await cleanup() }
})

test('commands: /memory subcommands for engines render without throwing', async () => {
  const { service, human, nowRef, cleanup } = await setup()
  try {
    const due = new Date(nowRef.value + 3600000).toISOString()
    await service.remember({ title: '诺亚回归设备是 RMX5200', content: '诺亚回归使用设备 RMX5200', scope: 'workspace', meta: { kind: 'project', relations: [{ predicate: 'uses', entity: 'device:RMX5200' }] } }, human)
    await service.remember({ title: '周五交诺亚报告', content: '周五前提交诺亚回归报告', scope: 'workspace', meta: { kind: 'goal', trigger: { type: 'time', at: due, leadHours: 4 } } }, human)
    const cmds = buildCommands(service, () => service.config, () => '')
    assert.ok(service.proactiveTick({}, human).created.length >= 1)
    const memory = cmds.find((c) => c.name === 'memory')
    const run = async (rawInput) => {
      const res = await memory.handler({ rawInput, agent: { id: 'cmd-s1' } })
      assert.equal(res.kind, 'success', `expected success for /memory ${rawInput}, got: ${res.text}`)
      return res.text
    }
    assert.match(await run('help'), /graph/)
    assert.match(await run('graph'), /星图/)
    assert.match(await run('profile'), /认知画像|派生/)
    assert.match(await run('edges list'), /\[\w+\]/)
    assert.match(await run('router 诺亚回归'), /路由诊断/)
    assert.match(await run('reflect --dry-run'), /反思/)
    assert.match(await run('proactive status'), /主动引擎/)
    assert.match(await run('proactive'), /主动引擎/)
    assert.match(await run('rules'), /规则/)
    assert.match(await run('experience'), /经验/)
  } finally { await cleanup() }
})
