import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/engine/service.js'
import { MemoryVault } from '../src/engine/vault.js'

const mkTmp = () => mkdtempSync(join(tmpdir(), 'xingshu-vault-test-'))

function setup() {
  const dir = mkTmp()
  const service = new MemoryService({
    dataDir: dir,
    entryConfig: { defaultScope: 'workspace:test', ui: { enabled: false }, capture: { enabled: false }, vault: { enabled: true, dir: '' } },
    startTimer: false,
  })
  const vault = new MemoryVault({ service, getConfig: () => service.config })
  return { dir, service, vault }
}

test('vault exports memories, imports human edits and keeps engine-owned state', async () => {
  const { dir, service, vault } = setup()
  try {
    const created = await service.remember({
      title: '原始标题',
      content: '原始正文',
      scope: 'workspace:test',
      tags: ['测试'],
    }, { source: 'user' })
    const id = created.memory.id
    await vault.sync()
    const file = vault.filePath(created.memory)
    assert.equal(existsSync(file), true)
    let text = readFileSync(file, 'utf8')
    assert.ok(text.includes('title: "原始标题"'))
    assert.ok(text.includes('status: "active"'))

    // 人工改标题/正文/标签，并把状态改成 active（应被忽略）
    text = text
      .replace('原始标题', '人工标题')
      .replace('原始正文', '人工正文')
      .replace('"测试"', '"人工标签"')
      .replace('status: "active"', 'status: "candidate"')
    writeFileSync(file, text, 'utf8')
    await vault.sync()
    const fresh = service.getMemory(id)
    assert.equal(fresh.title, '人工标题')
    assert.equal(fresh.content, '人工正文')
    assert.ok(fresh.tags.includes('人工标签'))
    assert.ok(fresh.tags.some((t) => String(t).startsWith('域:')))
    assert.equal(fresh.status, 'active')
    // 文件里的状态被重新写回 active
    assert.ok(readFileSync(file, 'utf8').includes('status: "active"'))

    // 新文件导入为一条新记忆
    const root = vault.dir()
    const dirName = readdirSync(root, { withFileTypes: true }).find((e) => e.isDirectory()).name
    const memDir = join(root, dirName, 'memories')
    const newFile = join(memDir, 'new-human-note.md')
    writeFileSync(newFile, '---\ntitle: "文件新建"\ntags: ["手工"]\n---\n从编辑器写的记忆\n', 'utf8')
    await vault.sync()
    const found = service.listMemories({ query: '从编辑器写的记忆', limit: 10 })
    assert.equal(found.length >= 1, true)
    assert.equal(existsSync(newFile), false)
  } finally {
    vault.close()
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('tombstoned memories are not re-imported from leftover vault files', async () => {
  const { dir, service, vault } = setup()
  try {
    const created = await service.remember({
      title: '会被删除的记忆',
      content: '这段内容删除后不应该再出现。',
      scope: 'workspace:test',
    }, { source: 'user' })
    const id = created.memory.id
    await vault.sync()
    const file = vault.filePath(created.memory)
    assert.equal(existsSync(file), true)

    service.humanAction('tombstone', id, { reason: '测试删除' }, { source: 'user' })
    await vault.sync()
    assert.equal(existsSync(file), false, '墓碑记忆的 vault 文件应被移走')
    const found = service.listMemories({ query: '这段内容删除后不应该再出现', includeTombstoned: true, limit: 20 })
    assert.equal(found.filter((m) => m.status !== 'tombstoned').length, 0, '不应被重新导入成新记忆')
  } finally {
    vault.close()
    service.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
