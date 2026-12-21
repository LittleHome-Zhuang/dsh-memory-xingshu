import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/engine/service.js'
import { DocumentImportManager } from '../src/plugin/import.js'

const mkTmp = () => mkdtempSync(join(tmpdir(), 'xingshu-import-test-'))

test('document import chunks text, calls llm directly and writes active memories + archive files', async () => {
  const dir = mkTmp()
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: { defaultScope: 'workspace:test', ui: { enabled: false }, capture: { enabled: false }, vault: { enabled: false, dir: '' } },
    startTimer: false,
  })
  const calls = []
  const llm = {
    async *stream(options) {
      calls.push(options)
      const prompt = options.messages[0].content[0].text
      const first = calls.length === 1
      const reply = JSON.stringify({
        diary: first ? '第一段摘要' : '第二段摘要',
        memories: [{
          kind: 'user',
          subject: 'user',
          title: first ? '用户偏好' : '项目规则',
          content: first ? '用户偏好使用短句。' : '项目要求提交前先运行测试。',
          domain: first ? 'self' : 'work',
          why: '文档提取',
          how: '以后参考',
        }],
      })
      assert.ok(prompt.includes('文档片段'))
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const ctx = { get(name) { return name === 'llm' ? llm : undefined } }
  let manager = null
  try {
    manager = new DocumentImportManager({ service, getConfig: () => service.config, ctx, logger: { warn: () => {}, info: () => {} } })
    const body = '用户喜欢短句。\n'.repeat(220) + '提交前必须先跑测试。\n'
    const started = manager.start({ filename: '测试文档.md', title: '测试文档', text: body, provider: 'local-test', model: 'test-model' })
    assert.equal(started.running, true)
    while (manager.running) await new Promise((r) => setTimeout(r, 5))
    const st = manager.status()
    assert.equal(st.job.state, 'done')
    assert.ok(st.job.totalChunks >= 2)
    assert.equal(st.job.captured, st.job.totalChunks)
    assert.equal(calls.length, st.job.totalChunks)
    assert.equal(calls[0].tools, undefined)
    assert.equal(calls[0].messages[0].content[0].type, 'text')
    const list = service.listMemories({ query: '用户偏好使用短句', limit: 10 })
    assert.equal(list.length, 1)
    assert.equal(list[0].source, 'import')
    assert.equal(list[0].status, 'active')
    assert.equal(list[0].meta.evidence, undefined)
    assert.equal(list[0].subject, 'user')
    assert.ok(list[0].tags.includes('文档导入'))
    assert.ok((list[0].meta?.document?.jobId || '').startsWith('doc-'))
    assert.equal(existsSync(st.job.documentPath), true)
    assert.equal(existsSync(st.job.summaryPath), true)
  } finally {
    manager?.close()
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
