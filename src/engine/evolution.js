import { MemoryError, ERROR_CODES } from './errors.js'

// 自动进化已移除：本模块仅保留 run() 兼容入口与 rollback() 回滚能力。

/**
 * 进化引擎已停用（低价值派生/晋升/提案由语义提取与反馈闭环取代）。
 * 仅保留 run() 兼容入口（恒返回禁用）与 rollback() 历史变更回滚能力。
 */
export class Evolution {
  constructor({ store, getConfig, ledger = null, now = () => Date.now() } = {}) {
    this.store = store
    this.getConfig = getConfig
    this.ledger = ledger
    this.nowFn = now
  }

  now() { return this.nowFn() }

  // 自动进化已移除：恒返回禁用状态。保留方法签名兼容旧调用；rollback 仍可用。
  run({ trigger = 'scan' } = {}) {
    return { appliedChanges: [], proposals: [], skipped: 'evolution-removed', trigger }
  }

  rollback(changeId, { actor = 'human', now } = {}) {
    const ts = now ?? this.now()
    return this.store.tx(() => {
      const change = this.store.getEvolutionChange(changeId)
      if (change.status === 'rolled_back') {
        throw new MemoryError(ERROR_CODES.INVALID_STATE, `该变更已回滚：${changeId}`)
      }
      if (change.type === 'tuning') {
        throw new MemoryError(ERROR_CODES.INVALID_STATE, '调参回滚由 Service 处理（需要写配置）')
      }
      const rows = change.beforeState?.rows ?? []
      for (const row of rows) {
        if (!row || !row.id) continue
        const exists = this.store.getRawRow(row.id)
        if (!exists) continue
        this.store.restoreMemoryRow(row, { event: 'rollback', actor, now: ts })
      }
      // 派生/合并产生的新记忆：回滚时置 tombstone（而不是删除，保留历史）
      const createdIds = change.afterState?.rows?.map((r) => r.id) ?? []
      for (const id of createdIds) {
        if (rows.some((r) => r.id === id)) continue
        const row = this.store.getRawRow(id)
        if (!row) continue
        if (row.status === 'tombstoned') continue
        this.store.tombstone(id, { actor, reason: `回滚 ${changeId}`, now: ts, skipApprovalCheck: true })
      }
      this.store.markEvolutionChange(changeId, {
        status: 'rolled_back', rolledBackAt: new Date(ts).toISOString(), rolledBackBy: actor,
      })
      this.store.recordEvent('rollback', {
        changeId, type: change.type, rule: change.rule, actor, restored: rows.map((r) => r.id),
      }, { scope: change.scope, time: ts })
      return this.store.getEvolutionChange(changeId)
    })
  }
}

