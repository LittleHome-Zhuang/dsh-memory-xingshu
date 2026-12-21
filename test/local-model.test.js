import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ensureLocalModel } from '../src/engine/local-model.js'

test('ensureLocalModel is disabled when autoStart=false', async () => {
  const r = await ensureLocalModel({ getConfig: () => ({ localModel: { autoStart: false } }) })
  assert.equal(r.status, 'disabled')
})

test('ensureLocalModel reports already-running when endpoint answers', async () => {
  const r = await ensureLocalModel({
    getConfig: () => ({ localModel: { host: '127.0.0.1', port: 8080, waitMs: 2000 } }),
  })
  assert.equal(r.status, 'already-running')
})

test('ensureLocalModel skips when start script is missing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xingshu-local-model-'))
  try {
    const r = await ensureLocalModel({
      getConfig: () => ({ localModel: { host: '127.0.0.1', port: 9, dir, script: 'nope.sh', waitMs: 1000 } }),
    })
    assert.equal(r.status, 'no-script')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
