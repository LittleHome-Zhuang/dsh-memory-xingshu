// 有效期（§4.3）：区分「现实生效区间」与「记录/热度时间」。
// 首版把低频可选字段放在 meta 中验证（方案 §3.1），不新建数据库列。
// 统一使用左闭右开区间 [validFrom, validUntil)：validAt 落在区间内才算「此刻成立」。
// 时间未知不补造；只有日期时保留 YYYY-MM-DD 的日期精度。

import { parseTime } from './util.js'

/** 解析单个有效期边界：接受 ISO 时间或 YYYY-MM-DD 日期；失败返回 null（不抛错，交由调用方决定）。 */
export function parseBoundary(value) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null
  const s = value.trim()
  if (!s) return null
  const t = parseTime(s)
  return Number.isFinite(t) && t > 0 ? t : null
}

/**
 * 从一段 meta 中抽取并规范化有效期字段。
 * 返回 { validFrom, validUntil, exceptionOf, statusReason, validFromMs, validUntilMs, error }。
 * 字段缺失时对应值为 null；非法日期写入 error；validUntil <= validFrom 写入 error。
 */
export function normalizeValidity(meta = {}) {
  const validFrom = meta.validFrom ?? null
  const validUntil = meta.validUntil ?? null
  const exceptionOf = meta.exceptionOf ?? null
  const statusReason = meta.statusReason ?? null
  const validFromMs = parseBoundary(validFrom)
  const validUntilMs = parseBoundary(validUntil)
  let error = null
  if ((validFrom != null && validFromMs === null) || (validUntil != null && validUntilMs === null)) {
    error = '有效期时间格式非法（应为 ISO 时间或 YYYY-MM-DD 日期）'
  } else if (validFromMs !== null && validUntilMs !== null && validUntilMs <= validFromMs) {
    error = 'validUntil 必须晚于 validFrom（左闭右开区间）'
  }
  return {
    validFrom,
    validUntil,
    exceptionOf,
    statusReason,
    validFromMs,
    validUntilMs,
    error,
  }
}

/**
 * 判断一条记忆在目标时刻 validAtMs 是否「现实生效」。
 * 没有有效期字段的记忆视为一直有效（不强制所有记忆都有日期）。
 * 左闭右开：[validFrom, validUntil)。
 */
export function isEffectiveAt(memory, validAtMs) {
  const meta = memory?.meta || {}
  const v = normalizeValidity(meta)
  if (v.error) return false
  if (v.validFromMs !== null && validAtMs < v.validFromMs) return false
  if (v.validUntilMs !== null && validAtMs >= v.validUntilMs) return false
  return true
}

/** 是否已过期（validUntil 早于等于目标时刻）；用于「已到期不作为当前约束」。 */
export function isExpiredAt(memory, validAtMs) {
  const meta = memory?.meta || {}
  const v = normalizeValidity(meta)
  return v.validUntilMs !== null && validAtMs >= v.validUntilMs
}

export const VALIDITY_META_KEYS = ['validFrom', 'validUntil', 'exceptionOf', 'statusReason']

/**
 * 对一组已排序的记忆应用有效期可见性（§4.3）。
 * 1) 只保留在 validAtMs 现实生效的记忆（左闭右开）。
 * 2) 处理「临时例外」：若某条生效记忆的 exceptionOf 指向结果集中另一条的 id，
 *    则被指向的基线记忆让位（临时安排覆盖常态），保证「12-12 显示临时 14、13 日回到 15」。
 * 热度 R 只用于排位，绝不在这里改变生效判断。
 */
export function applyValidity(results, validAtMs) {
  const effective = (results || []).filter((m) => isEffectiveAt(m, validAtMs))
  const overridden = new Set()
  for (const m of effective) {
    const ref = m.meta?.exceptionOf
    if (ref) overridden.add(String(ref))
  }
  if (!overridden.size) return effective
  return effective.filter((m) => !overridden.has(String(m.id)))
}
