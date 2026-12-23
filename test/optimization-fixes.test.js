import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/engine/service.js'

const mkTmp = () => join(tmpdir(), `xingshu-optfix-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)

function makeService(dir, extra = {}) {
  return new MemoryService({
    dataDir: dir,
    entryConfig: {
      defaultScope: 'workspace:test',
      ui: { enabled: false },
      writeGate: { requireReview: true },
      capture: { enabled: false },
      vault: { enabled: false, dir: '' },
      pick: { provider: '', model: '', schedule: { enabled: false } },
      ...extra,
    },
    startTimer: false,
  })
}

test('查重按 scope 和 subject 隔离：不同项目/主体不共用同一条事实', async () => {
  const dir = mkTmp()
  const service = makeService(dir)
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  try {
    const a = await service.remember({
      title: '负责人', content: '负责人是张三。', scope: 'workspace:projA', meta: { subject: 'project' },
    }, human)
    assert.equal(a.duplicate, false)

    // 同一标题正文，但不同 scope —— 应作为新记忆，而非命中重复
    const b = await service.remember({
      title: '负责人', content: '负责人是张三。', scope: 'workspace:projB', meta: { subject: 'project' },
    }, human)
    assert.equal(b.duplicate, false, '不同项目不应判为重复')

    // 同一 scope，但不同 subject —— 也应作为新记忆
    const c = await service.remember({
      title: '负责人', content: '负责人是张三。', scope: 'workspace:projB', meta: { subject: 'user' },
    }, human)
    assert.equal(c.duplicate, false, '不同主体不应判为重复')

    // 完全一致的 scope + subject + 内容 —— 才是重复
    const d = await service.remember({
      title: '负责人', content: '负责人是张三。', scope: 'workspace:projB', meta: { subject: 'project' },
    }, human)
    assert.equal(d.duplicate, true, '相同范围与主体应判为重复')
  } finally {
    service.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('硬删除要求快照成功：拿不到快照目录时拒绝墓碑化且不改数据', async () => {
  const dir = mkTmp()
  const service = makeService(dir)
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  try {
    const m = await service.remember({ title: '要删除', content: '这是一条测试记忆。', scope: 'workspace' }, human)
    const id = m.memory.id
    // 让快照写入必定失败：把 snapshots 路径变成一个文件
    mkdirSync(dir, { recursive: true })
    const snapPath = join(dir, 'snapshots')
    rmSync(snapPath, { recursive: true, force: true })
    writeFileSync(snapPath, 'not a directory')
    await assert.rejects(
      service.forget(id, { hard: true }, human),
      /快照保存失败/,
      '快照失败应中止硬删除',
    )
    assert.equal(service.getMemory(id).status, 'active', '硬删除失败后记录应保持不变')
  } finally {
    service.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('快照回灌版本保护：较新记录不会被旧快照静默覆盖', async () => {
  const dir = mkTmp()
  const service = makeService(dir)
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  try {
    const m = await service.remember({ title: '版本测试', content: '原始内容。', scope: 'workspace' }, human)
    const id = m.memory.id
    // 生成 tombstone 快照
    service.store.tombstone(id, { actor: 'human', reason: '备份' })
    const snaps = service.listSnapshots()
    assert.ok(snaps.length >= 1, '应生成快照')
    // 恢复后又编辑，产生比快照更新的版本
    await service.restoreSnapshot(snaps[0].name, { dryRun: false }, human)
    await service.humanAction('revise', id, { content: '恢复后的新内容。' }, human)

    // 干跑报告应暴露冲突
    const report = service.restoreSnapshot(snaps[0].name, {}, human)
    assert.equal(report.newerExists, true, '干跑应报告存在较新版本')

    // 未授权旧快照回灌应被拒绝
    let rejected = false
    try {
      service.restoreSnapshot(snaps[0].name, { dryRun: false }, human)
    } catch (e) {
      rejected = /覆盖较新版本/.test(e.message)
    }
    assert.equal(rejected, true, '旧快照覆盖新版本应被拒绝')
    assert.equal(service.getMemory(id).content, '恢复后的新内容。', '拒绝后内容应保持不变')

    // 显式 force 才允许覆盖
    await service.restoreSnapshot(snaps[0].name, { dryRun: false, force: true }, human)
    assert.equal(service.getMemory(id).content, '原始内容。', 'force 后应恢复为快照内容')
  } finally {
    service.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('自动合并（星梦）不冒充人类确认：来源为 system、verifiedCount 为 0', async () => {
  const dir = mkTmp()
  const service = makeService(dir)
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  try {
    await service.remember({ title: '近重复甲', content: '团队每周一开例会。', scope: 'workspace' }, human)
    await service.remember({ title: '近重复乙', content: '团队每周一开例会。', scope: 'workspace' }, human)
    const result = service.store.dream({ scope: 'workspace:test', kinds: ['merge'] })
    assert.ok(result.counts?.merge >= 1, '应发生合并')
    const rows = service.store.listMemories({ scope: 'workspace:test', status: 'active', limit: 50 })
    const merged = rows.find((m) => m.meta?.generatedBy === 'dream')
    assert.ok(merged, '应存在星梦合并产生的记忆')
    assert.ok(String(merged.source).startsWith('system:'), '合并来源不应伪装成 user:dream-accept')
    assert.equal(merged.verifiedCount, 0, '自动合并不应获得人类确认次数')
  } finally {
    service.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

// §4.3 有效期：区分「现实生效区间」与「记录/热度时间」，左闭右开 [validFrom, validUntil)。
test('有效期：历史查询按目标时刻取当时成立的版本，临时例外在窗口内覆盖常态', async () => {
  const dir = mkTmp()
  const service = makeService(dir)
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user', now: Date.parse('2025-12-20T00:00:00Z') }
  try {
    // 常态：默认口径 15，自 12-10 起生效，无终点。
    const base = await service.remember({
      title: '默认口径', content: '当前数值是 15。', scope: 'workspace:test',
      validFrom: '2025-12-10',
    }, human)
    // 历史版本：12-01 起生效、12-10 失效，数值 14。
    await service.remember({
      title: '旧口径', content: '当前数值是 14。', scope: 'workspace:test',
      validFrom: '2025-12-01', validUntil: '2025-12-10',
    }, human)
    // 临时例外：仅 12-12 当天生效，覆盖常态口径，数值 14。
    await service.remember({
      title: '临时口径', content: '今天临时数值是 14。', scope: 'workspace:test',
      validFrom: '2025-12-12', validUntil: '2025-12-13',
      exceptionOf: base.memory.id,
    }, human)

    const at = (day) => service.search({ query: '数值', limit: 20, validAt: `2025-12-${day}` }, human)
    const texts = (rows) => rows.map((m) => m.content).sort()

    // 12-08：只有旧口径生效 → 14
    assert.deepEqual(texts(at('08')), ['当前数值是 14。'])
    // 12-10：旧口径失效、常态生效 → 15
    assert.deepEqual(texts(at('10')), ['当前数值是 15。'])
    // 12-12：临时例外覆盖常态 → 只返回临时 14（常态被 exceptionOf 抑制）
    assert.deepEqual(texts(at('12')), ['今天临时数值是 14。'])
    // 12-13：临时例外失效、常态恢复 → 15
    assert.deepEqual(texts(at('13')), ['当前数值是 15。'])
    // 12-15：常态持续生效 → 15
    assert.deepEqual(texts(at('15')), ['当前数值是 15。'])
  } finally {
    service.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('有效期：过期记忆再热也不作为当前约束；无有效期字段的记忆始终有效', async () => {
  const dir = mkTmp()
  const service = makeService(dir)
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  try {
    const expired = await service.remember({
      title: '过期安排', content: '过期安排数值是 99。', scope: 'workspace:test',
      validUntil: '2020-01-01',
    }, human)
    // 制造很高的热度（R 接近 1、hits 高），验证热度不决定有效期。
    for (let i = 0; i < 5; i += 1) service.store.read(expired.memory.id, { actor: 'human', countHit: true })
    await service.remember({
      title: '常驻事实', content: '常驻事实数值是 7。', scope: 'workspace:test',
    }, human)

    const nowRows = service.search({ query: '数值', limit: 20 }, human)
    const contents = nowRows.map((m) => m.content)
    assert.ok(contents.includes('常驻事实数值是 7。'), '无有效期字段的记忆应始终有效')
    assert.ok(!contents.includes('过期安排数值是 99。'), '已过期的记忆不应作为当前结果，即使热度高')
  } finally {
    service.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('有效期：非法日期与倒置区间被拒绝，不静默落库', async () => {
  const dir = mkTmp()
  const service = makeService(dir)
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  try {
    await assert.rejects(
      service.remember({ title: '倒置', content: '倒置区间。', validFrom: '2025-12-10', validUntil: '2025-12-01' }, human),
      /validUntil 必须晚于 validFrom/,
    )
    await assert.rejects(
      service.remember({ title: '非法', content: '非法日期。', validFrom: 'not-a-date' }, human),
      /有效期时间格式非法/,
    )
    assert.equal(service.store.listMemories({ scope: 'workspace:test' }).length, 0, '被拒绝的记忆不应落库')
  } finally {
    service.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

// §4.2 保守合并：相似度只找候选，A 像 B、B 像 C 不代表 A 等价 C，不得按连通分组整组吞并。
test('星梦不做连通吞并：正文不同的近重复链不合并为一条', async () => {
  const dir = mkTmp()
  const service = makeService(dir)
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  try {
    // A 与 B 正文相同（确定性重复，应合并为一条）；C 正文不同但与 B 高度相似（只作候选，不吞并）。
    await service.remember({ title: '甲', content: '团队周一上午十点开例会。', scope: 'workspace:test' }, human)
    await service.remember({ title: '乙', content: '团队周一上午十点开例会。', scope: 'workspace:test' }, human)
    await service.remember({ title: '丙', content: '团队周二下午三点开例会。', scope: 'workspace:test' }, human)

    const result = service.store.dream({ scope: 'workspace:test', kinds: ['merge'] })
    assert.equal(result.counts.merge, 1, '只有正文完全相同的甲乙应合并一次')
    assert.ok(result.counts.nearDuplicateCandidates >= 1, '正文不同的近重复应被统计为候选')

    const active = service.store.listMemories({ scope: 'workspace:test', status: 'active', limit: 50 })
    const contents = active.filter((m) => !m.meta?.generatedBy).map((m) => m.content)
    assert.ok(contents.some((c) => c.includes('周二')), '正文不同的丙不应被吞并消失')
    const merged = active.find((m) => m.meta?.generatedBy === 'dream')
    assert.ok(merged, '应存在确定性合并产生的记忆')
    assert.ok(!merged.meta?.mergedFromTitles?.some((t) => String(t).includes('丙')), '合并不应吞并正文不同的记录')
  } finally {
    service.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

// §4.1 自动写入护栏：候选/自动否定内容不冒充用户确认，也不让已确认旧记录降级。
test('候选冲突不降级已确认旧记录；自动否定内容退回候选', async () => {
  const dir = mkTmp()
  const service = makeService(dir)
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  try {
    // 已确认的旧记录
    const old = await service.remember({ title: '偏好', content: '用户喜欢喝咖啡。', scope: 'workspace:test' }, human)
    assert.equal(old.status, 'active')

    // 模型写入一条与之冲突的候选（模型默认 candidate），不应让旧记录降级
    const modelCtx = { sessionId: 's2', workspaceScope: 'workspace:test', source: 'model' }
    await service.remember({ title: '偏好更正', content: '用户不喜欢喝咖啡。', scope: 'workspace:test' }, modelCtx)
    assert.equal(service.getMemory(old.memory.id).status, 'active', '候选冲突不应让已确认旧记录降级')

    // 自动记录（capture）含否定信号，即便 high confidence 也应退回候选
    const autoCtx = { sessionId: 's3', workspaceScope: 'workspace:test', source: 'capture', autoAccept: true, skipEvidence: true }
    const neg = await service.remember({
      title: '纠正', content: '用户已经不住在原来的地址了。', status: 'active', scope: 'workspace:test',
    }, autoCtx)
    assert.equal(neg.status, 'candidate', '自动抽取的否定内容应退回候选')
    assert.equal(neg.memory.meta?.autoGuard?.reason, '含否定/纠正信号')
  } finally {
    service.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

// §4.4 幂等：稳定来源标识+抽取项，重复重放不产生第二份证据。
test('幂等键：同一来源抽取项重复写入只落库一份', async () => {
  const { makeIdempotencyKey, findByIdempotencyKey } = await import('../src/plugin/capture.js')
  const dir = mkTmp()
  const service = makeService(dir)
  const human = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  try {
    const key = makeIdempotencyKey('pick', 'session-A|2026-12-20', 'user', '住址', '用户住在北京。')
    // key 不含时间戳：换个"时间"仍得到同一个 key
    const key2 = makeIdempotencyKey('pick', 'session-A|2026-12-20', 'user', '住址', '用户住在北京。')
    assert.equal(key, key2, '幂等键不应含时间戳')
    assert.equal(findByIdempotencyKey(service, { scope: 'workspace:test', key }), null)

    await service.remember({
      title: '住址', content: '用户住在北京。', scope: 'workspace:test',
      meta: { pick: { idempotencyKey: key } },
    }, human)
    // 重放：命中幂等键 -> 跳过
    assert.ok(findByIdempotencyKey(service, { scope: 'workspace:test', key }), '第二次应命中已落库的幂等键')
    const list = service.listMemories({ scope: 'workspace:test', status: 'active' })
    assert.equal(list.length, 1, '重复重放只应落库一份')
  } finally {
    service.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

// §4.5 统一可见性：includeSensitive 对模型不授权；按 ID 读敏感域被拒；人类可读。
test('统一可见性：模型不能凭 includeSensitive 或知道 id 读敏感域，人类可以', async () => {
  const dir = mkTmp()
  const service = makeService(dir)
  const humanCtx = { sessionId: 's1', workspaceScope: 'workspace:test', source: 'user' }
  const modelCtx = { sessionId: 's2', workspaceScope: 'workspace:test', source: 'model' }
  try {
    const m = await service.remember({
      title: '健康', content: '用户有高血压病史。', scope: 'workspace:test', domain: 'health',
    }, humanCtx)
    const id = m.memory.id

    // 模型传 includeSensitive=true 仍读不到
    const modelSearch = service.search({ query: '高血压', includeSensitive: true, scope: 'workspace:test' }, modelCtx)
    assert.ok(!modelSearch.some((x) => x.id === id), '模型传 includeSensitive=true 不应读到敏感域')

    // 模型按 ID 读敏感域被拒
    assert.throws(() => service.read(id, modelCtx), /不存在/, '模型按 ID 读敏感域应被拒')

    // 人类可读（显式 domain + includeSensitive）
    const humanSearch = service.search({ query: '高血压', domain: 'health', scope: 'workspace:test' }, humanCtx)
    assert.ok(humanSearch.some((x) => x.id === id), '人类显式查敏感域应可读')
    assert.ok(service.read(id, humanCtx), '人类按 ID 读敏感域应可读')
  } finally {
    service.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
})
