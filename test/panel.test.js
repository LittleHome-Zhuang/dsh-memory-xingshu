import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/engine/service.js'
import { startPanelServer } from '../src/panel/server.js'

const mkTmp = () => join(tmpdir(), `xingshu-panel-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)

async function setup() {
  const dir = mkTmp()
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: { defaultScope: 'workspace:test', ui: { enabled: true, host: '127.0.0.1', port: 0 }, writeGate: { requireReview: true } },
    startTimer: false,
  })
  const panel = await startPanelServer({ service, getConfig: () => service.config, host: '127.0.0.1', port: 0 })
  const base = panel.url
  const api = async (path, opts = {}) => {
    const res = await fetch(base + path, {
      ...opts,
      headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    })
    const ct = res.headers.get('content-type') || ''
    const data = ct.includes('json') ? await res.json() : await res.text()
    return { status: res.status, data }
  }
  return { dir, service, panel, base, api }
}

test('panel serves the UI shell with security headers', async () => {
  const { dir, service, panel, api } = await setup()
  try {
    const res = await fetch(panel.url + '/')
    assert.equal(res.status, 200)
    const html = await res.text()
    assert.match(html, /星枢/)
    const csp = res.headers.get('content-security-policy') || ''
    assert.match(csp, /default-src 'self'/)
    assert.match(csp, /form-action 'none'/)
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  } finally {
    await panel.close()
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('panel memory lifecycle and feedback flow', async () => {
  const { dir, service, panel, api } = await setup()
  try {
    const st = await api('/api/status')
    assert.equal(st.status, 200)
    assert.equal(st.data.ok, true)
    assert.ok(st.data.status.stats)

    // create a human memory through the HTTP API
    const created = await api('/api/memories', {
      method: 'POST',
      body: { title: '端口约定', content: '面板服务默认端口 4399，仅监听 127.0.0.1。', scope: 'workspace', tags: 'config,panel' },
    })
    assert.equal(created.status, 200)
    const mem = created.data.result.memory
    assert.equal(mem.status, 'active')
    assert.ok(mem.tags.includes('config'))
    assert.ok(mem.tags.includes('panel'))
    assert.ok(mem.tags.some((t) => String(t).startsWith('域:')))

    // list and detail
    const list = await api('/api/memories?query=4399&scope=workspace')
    assert.equal(list.status, 200)
    assert.ok(list.data.items.some((m) => m.id === mem.id))
    const detail = await api(`/api/memories/${mem.id}`)
    assert.equal(detail.status, 200)
    assert.equal(detail.data.memory.id, mem.id)

    // revise
    const revised = await api(`/api/memories/${mem.id}/action`, {
      method: 'POST',
      body: { action: 'revise', payload: { title: '端口约定（修订）', content: '面板默认端口 4399，绑定 127.0.0.1。' } },
    })
    assert.equal(revised.status, 200)
    assert.equal(revised.data.memory.title, '端口约定（修订）')

    // lock -> unlock
    const locked = await api(`/api/memories/${mem.id}/action`, { method: 'POST', body: { action: 'lock' } })
    assert.equal(locked.data.memory.locked, true)
    const unlocked = await api(`/api/memories/${mem.id}/action`, { method: 'POST', body: { action: 'unlock' } })
    assert.equal(unlocked.data.memory.locked, false)

    // archive and restore
    const archived = await api(`/api/memories/${mem.id}/action`, { method: 'POST', body: { action: 'archive' } })
    assert.equal(archived.data.memory.status, 'archived')
    const restored = await api(`/api/memories/${mem.id}/action`, { method: 'POST', body: { action: 'restore' } })
    assert.equal(restored.data.memory.status, 'active')

    // feedback wrong then confirm via proposal (model path creates proposal)
    const modelCtx = { sessionId: 's-http', workspaceScope: 'workspace:test', source: 'model', agent: 'tester' }
    const cand = await service.remember({ title: '候选经验', content: '先检查端口占用再启动服务。', scope: 'workspace' }, modelCtx)
    assert.equal(cand.memory.status, 'candidate')
    const fb = await service.feedback(cand.memory.id, { kind: 'confirmed' }, modelCtx)
    // 提案已移除：反馈直接确认，记忆生效
    assert.equal(fb.memory.status, 'active')
    assert.equal(fb.direct, true)
  } finally {
    await panel.close()
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('panel config, evolution and ledger endpoints', async () => {
  const { dir, service, panel, api } = await setup()
  try {
    const cfg = await api('/api/config')
    assert.equal(cfg.status, 200)
    assert.ok(cfg.data.config)

    // patch writeGate + decay
    const patched = await api('/api/config', {
      method: 'POST',
      body: { patch: { writeGate: { redlineRequiresTrust: true }, decay: { scanIntervalMinutes: 15 } } },
    })
    assert.equal(patched.status, 200)
    assert.equal(patched.data.config.decay.scanIntervalMinutes, 15)
    assert.equal(patched.data.config.writeGate.redlineRequiresTrust, true)

    // invalid config rejected with 400/422
    const bad = await api('/api/config', { method: 'POST', body: { patch: { decay: { staleR: 2 } } } })
    assert.notEqual(bad.status, 200)
    assert.equal(bad.data.ok, false)

    // trust dirs
    const added = await api('/api/config', { method: 'POST', body: { patch: { trustDirs: ['C:/xingshu-trust-test'] } } })
    assert.equal(added.status, 200)
    assert.ok(added.data.config.trustDirs.includes('C:/xingshu-trust-test'))

    // evolution state / pause / resume
    const evo = await api('/api/evolution')
    assert.equal(evo.status, 200)
    assert.ok(evo.data.state)
    const paused = await api('/api/evolution/pause', { method: 'POST', body: { reason: 'test' } })
    assert.equal(paused.status, 200)
    const resumed = await api('/api/evolution/resume', { method: 'POST', body: {} })
    assert.equal(resumed.status, 200)

    // ledger write + read
    const ledgers = await api('/api/ledgers')
    assert.equal(ledgers.status, 200)
    const append = await api('/api/ledgers/thematic/decisions', { method: 'POST', body: { text: '测试决策：提交走审批。' } })
    assert.equal(append.status, 200)
    const text = await api('/api/ledgers/thematic/decisions')
    assert.equal(text.status, 200)
    assert.match(text.data.content, /测试决策：提交走审批。/)

    // events stream
    const events = await api('/api/events?limit=20')
    assert.equal(events.status, 200)
    assert.ok(Array.isArray(events.data.items))
  } finally {
    await panel.close()
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('panel rejects invalid paths, payloads and foreign origins', async () => {
  const { dir, service, panel, base } = await setup()
  try {
    const h = await fetch(base + '/api/health')
    assert.equal(h.status, 200)

    // path traversal in scope ledger
    const trav = await fetch(base + '/api/ledgers/scope/..%2F..%2Fetc%2Fpasswd')
    assert.ok(trav.status >= 400 && trav.status < 500)

    // invalid action
    const r1 = await fetch(base + '/api/memories/nope/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'explode' }) })
    assert.equal(r1.status, 400)

    // invalid limit
    const r2 = await fetch(base + '/api/events?limit=abc')
    assert.equal(r2.status, 200)
    const j2 = await r2.json()
    assert.ok(j2.ok)

    // foreign origin on POST config
    const r3 = await fetch(base + '/api/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
      body: JSON.stringify({ patch: {} }),
    })
    assert.ok(r3.status >= 400 && r3.status < 500)

    // bad JSON body
    const r4 = await fetch(base + '/api/config', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' })
    assert.ok(r4.status >= 400 && r4.status < 500)
  } finally {
    await panel.close()
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('inline UI script parses and routes every tab to an API endpoint', () => {
  const html = readFileSync(new URL('../src/panel/ui/index.html', import.meta.url), 'utf8')
  const start = html.indexOf('<script>') + 8
  const end = html.lastIndexOf('</script>')
  assert.ok(start > 0 && end > start)
  const js = html.slice(start, end)
  assert.doesNotThrow(() => new Function(js))
  for (const tab of ['starmap', 'memories', 'review', 'almanac', 'audit', 'settings', 'import', 'guide']) {
    assert.match(js, new RegExp(`id: ?'${tab}'`))
  }
  assert.match(js, /function galaxyEdges\(list, positions, selectedId, width/)
  assert.ok(!js.includes('x.d / (W * 0.5)'), 'galaxyEdges must not reference outer W')
  assert.match(js, /galaxyEdges\(list, positions, selectedId, W\)/)
  assert.match(js, /data-star-action="delete"/)
  assert.match(js, /card\.addEventListener\('click'/)
  assert.match(js, /delete: 'tombstone'/)
  assert.match(js, /<select id="newScope">/)
  assert.match(js, /__custom__/)
  for (const ep of ['/api/status', '/api/memories', '/api/events', '/api/config', '/api/evolution', '/api/ledgers', '/api/import/status', '/api/import/start', '/api/import/stop']) {
    assert.ok(js.includes(ep), `missing endpoint ${ep}`)
  }
})

test('native form values accept flat, nested data and data.* key shapes', async () => {
  const { formValues } = await import('../src/plugin/native-panel.js')
  assert.deepEqual(formValues({ value: { title: 'a' } }), { title: 'a' })
  assert.deepEqual(formValues({ value: { title: 'a' } }).title, 'a')
  // 真实 App 可能把 bind 绑定的值放在 data 下
  const nested = formValues({ value: { data: { title: 'x', content: 'y' } } })
  assert.equal(nested.title, 'x')
  assert.equal(nested.content, 'y')
  const dotted = formValues({ value: { 'data.title': 'p', 'data.content': 'q' } })
  assert.equal(dotted.title, 'p')
  assert.equal(dotted.content, 'q')
})
