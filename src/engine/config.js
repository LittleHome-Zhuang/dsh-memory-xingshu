import { homedir } from 'node:os'
import { resolve, join } from 'node:path'
import { MemoryError, ERROR_CODES } from './errors.js'
import { deepMerge, deepClone } from './util.js'

/**
 * 星枢配置默认值（简化版）。
 * - 无 tier 分层：层级字段仅在数据库保留兼容旧数据，代码不再使用。
 * - 无自动归档：decay 只做遗忘降级(stale)+排序，归档只由显式操作产生。
 * - 无提案/调参/自动进化：星梦直接裁决；纠错原地 supersede。
 * - T0 由 redline（锁定 + 仅人类 + 召回加权）表达。
 */
export const DEFAULT_CONFIG = {
  dataDir: '',
  defaultScope: 'workspace:default',
  decay: {
    staleR: 0.5,
    scanIntervalMinutes: 30,
    useBonusWindowDays: 14,
    useBonusMaxMultiplier: 2,
    // spaced：明确 useful 才重置衰减起点；legacy：始终以 lastVerifiedAt 为起点。
    reviewMode: 'spaced',
    // 留存度地板：纯时间流逝不会把 R 压到 0（永不归零，只降排序）。
    minRetention: 0.02,
  },
  dream: {
    // 近重复判定阈值（直接合并/纠错用），不再生成提案。
    mergeSimilarity: 0.6,
  },
  // 对话自动记录：Claude/Mem0 风格语义判断，主模型默认，可切本地模型。
  capture: {
    enabled: false,
    provider: '',
    model: '',
    modelMinChars: 8,
    shortCorrectionChars: 2,
    minConfidence: 0,
    consecutiveFailureLimit: 3,
    modelTimeoutMs: 120000,
    modelMaxTokens: 1200,
    modelMaxInputChars: 24000,
    includeAssistant: false,
  },
  housekeeping: {
    enabled: true,
    intervalMinutes: 720,
    auditDays: 180,
    candidateStaleDays: 30,
    candidateArchiveDays: 90,
    compactEvidence: true,
  },
  // 常驻骨架：锁定的红线记忆 + persistent + 高置信 active，默认开启。
  briefing: {
    enabled: true,
    maxChars: 1200,
    maxItems: 6,
    domain: '',
    rerank: { enabled: true, feedback: true },
    dedupe: true,
  },
  vault: { enabled: true, dir: '' },
  pick: {
    provider: '',
    model: '',
    direct: false,
    maxTranscriptChars: 120000,
    schedule: { enabled: false, hour: 23, minute: 30, mode: 'today', maxSessions: 1 },
  },
  // 写入门禁：红线来源约束 + 模型写入复核开关（默认关闭，直接生效）。
  writeGate: {
    redlineRequiresTrust: true,
    requireReview: false,
  },
  ui: { enabled: true, host: '127.0.0.1', port: 4399 },
  trustDirs: [],
  localModel: {
    autoStart: true,
    dir: '',
    script: 'start.sh',
    host: '127.0.0.1',
    port: 8080,
    waitMs: 45000,
    pollMs: 500,
  },
  audit: { enabled: true },
  router: { enabled: true, oneHop: true, diagnostics: false },
  cognition: {
    enabled: true,
    relationModel: false,
    relationSimilarity: 0.6,
    profile: { enabled: true, maxItems: 12, maxChars: 1600, inject: 'header' },
    recomputeOn: ['supersede', 'tombstone', 'merge', 'withdraw', 'negative-feedback'],
    sensitiveIsolation: true,
  },
  reflector: {
    enabled: true,
    schedule: { mode: 'weekly', hour: 23, minute: 30 },
    minIndependentEvidence: 2,
    autoPromote: false,
    ruleWeightBound: [0, 1],
    fuse: { negativeStreak: 3 },
    ledgers: { pitfalls: true, decisions: true },
  },
  proactive: {
    enabled: true,
    tickMinutes: 5,
    itemTtlHours: 24,
    maxPerDay: 6,
    cooldownHours: 12,
    quietHours: { start: '23:00', end: '07:00' },
    defaultMaxInitiative: 4,
    channels: { session: true, panel: true, native: true, facade: true },
    allowlist: [],
    fuse: { dismissRate: 0.5, minDelivered: 6, errorLimit: 3 },
    sessionDigest: true,
  },
}

/** 面板/运行时允许修改的顶层配置键。 */
export const EDITABLE_TOP_KEYS = Object.freeze([
  'defaultScope', 'decay', 'dream', 'capture', 'housekeeping', 'briefing',
  'vault', 'pick', 'writeGate', 'ui', 'trustDirs', 'localModel', 'audit',
  'router', 'cognition', 'reflector', 'proactive',
])

export function getPath(obj, path) {
  return String(path).split('.').reduce((acc, key) => (acc === undefined || acc === null ? undefined : acc[key]), obj)
}

export function setPath(obj, path, value) {
  const keys = String(path).split('.')
  let cursor = obj
  for (let i = 0; i < keys.length - 1; i += 1) {
    const key = keys[i]
    if (cursor[key] === null || typeof cursor[key] !== 'object') cursor[key] = {}
    cursor = cursor[key]
  }
  cursor[keys[keys.length - 1]] = value
  return obj
}

export function resolveDataDir(config) {
  const raw = config?.dataDir || ''
  if (!raw) return join(homedir(), '.dsh', 'xingshu-memory')
  if (raw === '~') return homedir()
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return resolve(homedir(), raw.slice(2))
  return resolve(raw)
}

function fail(message) {
  throw new MemoryError(ERROR_CODES.CONFIG_INVALID, message)
}

function assertBoolean(value, name) {
  if (typeof value !== 'boolean') fail(`${name} 必须是布尔值`)
}

function assertNumber(value, name, { min, max, exclusiveMin = false, exclusiveMax = false, integer = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${name} 必须是有限数字`)
  if (integer && !Number.isInteger(value)) fail(`${name} 必须是整数`)
  if (min !== undefined) {
    if (exclusiveMin ? value <= min : value < min) fail(`${name} 必须${exclusiveMin ? '大于' : '不小于'} ${min}`)
  }
  if (max !== undefined) {
    if (exclusiveMax ? value >= max : value > max) fail(`${name} 必须${exclusiveMax ? '小于' : '不大于'} ${max}`)
  }
}

export function validateConfig(config) {
  if (!config || typeof config !== 'object') fail('配置必须是对象')
  if (typeof config.dataDir !== 'string') fail('dataDir 必须是字符串')
  if (typeof config.defaultScope !== 'string' || !config.defaultScope.trim()) fail('defaultScope 不能为空')
  const scope = config.defaultScope.trim()
  if (!/^(global|workspace:[^:]+|session:[^:]+|[A-Za-z0-9._-]+)(:[^:]+)?$/.test(scope)) fail('defaultScope 格式非法')

  const { decay, dream, writeGate, ui, capture } = config
  assertNumber(decay.staleR, 'decay.staleR', { min: 0, max: 1, exclusiveMin: true, exclusiveMax: true })
  assertNumber(decay.scanIntervalMinutes, 'decay.scanIntervalMinutes', { min: 1 })
  assertNumber(decay.useBonusWindowDays, 'decay.useBonusWindowDays', { min: 1 })
  assertNumber(decay.useBonusMaxMultiplier, 'decay.useBonusMaxMultiplier', { min: 1 })
  if (!['legacy', 'spaced'].includes(decay.reviewMode)) fail('decay.reviewMode 只允许 legacy / spaced')
  assertNumber(decay.minRetention, 'decay.minRetention', { min: 0, max: 1 })
  assertNumber(dream.mergeSimilarity, 'dream.mergeSimilarity', { min: 0, max: 1, exclusiveMin: true, exclusiveMax: true })

  for (const key of Object.keys(DEFAULT_CONFIG.writeGate)) assertBoolean(writeGate[key], `writeGate.${key}`)

  const { vault, pick, housekeeping } = config
  if (!housekeeping || typeof housekeeping !== 'object' || Array.isArray(housekeeping)) fail('housekeeping 必须是对象')
  assertBoolean(housekeeping.enabled, 'housekeeping.enabled')
  assertNumber(housekeeping.intervalMinutes, 'housekeeping.intervalMinutes', { min: 30, max: 10080, integer: true })
  assertNumber(housekeeping.auditDays, 'housekeeping.auditDays', { min: 30, max: 3650, integer: true })
  assertNumber(housekeeping.candidateStaleDays, 'housekeeping.candidateStaleDays', { min: 1, max: 365, integer: true })
  assertNumber(housekeeping.candidateArchiveDays, 'housekeeping.candidateArchiveDays', { min: 2, max: 730, integer: true })
  if (housekeeping.candidateArchiveDays <= housekeeping.candidateStaleDays) fail('candidateArchiveDays 必须大于 candidateStaleDays')
  assertBoolean(housekeeping.compactEvidence, 'housekeeping.compactEvidence')

  if (!config.briefing || typeof config.briefing !== 'object' || Array.isArray(config.briefing)) fail('briefing 必须是对象')
  const briefing = config.briefing
  assertBoolean(briefing.enabled, 'briefing.enabled')
  assertNumber(briefing.maxChars, 'briefing.maxChars', { min: 200, max: 4000, integer: true })
  assertNumber(briefing.maxItems, 'briefing.maxItems', { min: 1, max: 20, integer: true })
  if (typeof briefing.domain !== 'string') fail('briefing.domain 必须是字符串')
  if (briefing.domain && !['global', 'self', 'family', 'work', 'social', 'health', 'finance', 'reference', 'other'].includes(briefing.domain)) fail('briefing.domain 非法')
  if (!briefing.rerank || typeof briefing.rerank !== 'object' || Array.isArray(briefing.rerank)) fail('briefing.rerank 必须是对象')
  assertBoolean(briefing.rerank.enabled, 'briefing.rerank.enabled')
  assertBoolean(briefing.rerank.feedback, 'briefing.rerank.feedback')
  assertBoolean(briefing.dedupe, 'briefing.dedupe')

  if (!vault || typeof vault !== 'object' || Array.isArray(vault)) fail('vault 必须是对象')
  assertBoolean(vault.enabled, 'vault.enabled')
  if (typeof vault.dir !== 'string') fail('vault.dir 必须是字符串')
  if (!pick || typeof pick !== 'object' || Array.isArray(pick)) fail('pick 必须是对象')
  if (typeof pick.provider !== 'string' || typeof pick.model !== 'string') fail('pick.provider/model 必须是字符串')
  assertBoolean(pick.direct, 'pick.direct')
  assertNumber(pick.maxTranscriptChars, 'pick.maxTranscriptChars', { min: 500, max: 120000, integer: true })
  const schedule = pick.schedule || {}
  assertBoolean(schedule.enabled, 'pick.schedule.enabled')
  assertNumber(schedule.hour, 'pick.schedule.hour', { min: 0, max: 23, integer: true })
  assertNumber(schedule.minute, 'pick.schedule.minute', { min: 0, max: 59, integer: true })
  if (!['today', 'full'].includes(schedule.mode)) fail('pick.schedule.mode 只允许 today / full')
  assertNumber(schedule.maxSessions, 'pick.schedule.maxSessions', { min: 1, max: 20, integer: true })

  if (!capture || typeof capture !== 'object' || Array.isArray(capture)) fail('capture 必须是对象')
  assertBoolean(capture.enabled, 'capture.enabled')
  if (typeof capture.provider !== 'string' || typeof capture.model !== 'string') fail('capture.provider/model 必须是字符串')
  assertNumber(capture.modelMinChars, 'capture.modelMinChars', { min: 1, max: 500, integer: true })
  assertNumber(capture.shortCorrectionChars, 'capture.shortCorrectionChars', { min: 1, max: 500, integer: true })
  assertNumber(capture.minConfidence, 'capture.minConfidence', { min: 0, max: 1 })
  assertNumber(capture.consecutiveFailureLimit, 'capture.consecutiveFailureLimit', { min: 1, max: 100, integer: true })
  assertNumber(capture.modelTimeoutMs, 'capture.modelTimeoutMs', { min: 1000, max: 600000, integer: true })
  assertNumber(capture.modelMaxTokens, 'capture.modelMaxTokens', { min: 100, max: 32000, integer: true })
  assertNumber(capture.modelMaxInputChars, 'capture.modelMaxInputChars', { min: 1000, max: 200000, integer: true })
  assertBoolean(capture.includeAssistant, 'capture.includeAssistant')

  assertBoolean(ui.enabled, 'ui.enabled')
  if (typeof ui.host !== 'string') fail('ui.host 必须是字符串')
  if (ui.host !== '127.0.0.1') fail('ui.host 只允许 127.0.0.1')
  assertNumber(ui.port, 'ui.port', { min: 0, max: 65535, integer: true })

  if (!Array.isArray(config.trustDirs)) fail('trustDirs 必须是字符串数组')
  for (const dir of config.trustDirs) if (typeof dir !== 'string' || !dir.trim()) fail('trustDirs 每一项必须是非空字符串')

  if (!config.localModel || typeof config.localModel !== 'object' || Array.isArray(config.localModel)) fail('localModel 必须是对象')
  assertBoolean(config.localModel.autoStart, 'localModel.autoStart')
  if (typeof config.localModel.dir !== 'string') fail('localModel.dir 必须是字符串')
  if (typeof config.localModel.script !== 'string') fail('localModel.script 必须是字符串')
  if (typeof config.localModel.host !== 'string') fail('localModel.host 必须是字符串')
  assertNumber(config.localModel.port, 'localModel.port', { min: 1, max: 65535, integer: true })
  assertNumber(config.localModel.waitMs, 'localModel.waitMs', { min: 1000, max: 600000, integer: true })
  assertNumber(config.localModel.pollMs, 'localModel.pollMs', { min: 100, max: 5000, integer: true })

  if (!config.audit || typeof config.audit !== 'object' || Array.isArray(config.audit)) fail('audit 必须是对象')
  assertBoolean(config.audit.enabled, 'audit.enabled')

  validateCognitionConfig(config)
  return config
}

const CLOCK_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
const PROFILE_INJECTS = ['header', 'system', 'both', 'none']

function validateCognitionConfig(config) {
  const { router, cognition, reflector, proactive } = config
  if (!router || typeof router !== 'object' || Array.isArray(router)) fail('router 必须是对象')
  assertBoolean(router.enabled, 'router.enabled')
  assertBoolean(router.oneHop, 'router.oneHop')
  assertBoolean(router.diagnostics, 'router.diagnostics')

  if (!cognition || typeof cognition !== 'object' || Array.isArray(cognition)) fail('cognition 必须是对象')
  assertBoolean(cognition.enabled, 'cognition.enabled')
  assertBoolean(cognition.relationModel, 'cognition.relationModel')
  assertNumber(cognition.relationSimilarity, 'cognition.relationSimilarity', { min: 0, max: 1 })
  assertBoolean(cognition.sensitiveIsolation, 'cognition.sensitiveIsolation')
  if (!Array.isArray(cognition.recomputeOn) || cognition.recomputeOn.some((x) => typeof x !== 'string')) fail('cognition.recomputeOn 必须是字符串数组')
  if (!cognition.profile || typeof cognition.profile !== 'object' || Array.isArray(cognition.profile)) fail('cognition.profile 必须是对象')
  const profile = cognition.profile
  assertBoolean(profile.enabled, 'cognition.profile.enabled')
  assertNumber(profile.maxItems, 'cognition.profile.maxItems', { min: 1, max: 60, integer: true })
  assertNumber(profile.maxChars, 'cognition.profile.maxChars', { min: 200, max: 4000, integer: true })
  if (!PROFILE_INJECTS.includes(profile.inject)) fail('cognition.profile.inject 只允许 header/system/both/none')

  if (!reflector || typeof reflector !== 'object' || Array.isArray(reflector)) fail('reflector 必须是对象')
  assertBoolean(reflector.enabled, 'reflector.enabled')
  assertNumber(reflector.minIndependentEvidence, 'reflector.minIndependentEvidence', { min: 2, max: 20, integer: true })
  if (reflector.autoPromote !== false) fail('reflector.autoPromote 只允许 false（自动晋升永不开启）')
  if (!Array.isArray(reflector.ruleWeightBound) || reflector.ruleWeightBound.length !== 2) fail('reflector.ruleWeightBound 必须是 [min,max]')
  assertNumber(reflector.ruleWeightBound[0], 'reflector.ruleWeightBound[0]', { min: 0, max: 1 })
  assertNumber(reflector.ruleWeightBound[1], 'reflector.ruleWeightBound[1]', { min: 0, max: 1 })
  if (reflector.ruleWeightBound[0] > reflector.ruleWeightBound[1]) fail('reflector.ruleWeightBound 下限不能大于上限')
  if (!reflector.schedule || typeof reflector.schedule !== 'object') fail('reflector.schedule 必须是对象')
  if (reflector.schedule.mode !== 'weekly') fail('reflector.schedule.mode 只允许 weekly')
  assertNumber(reflector.schedule.hour, 'reflector.schedule.hour', { min: 0, max: 23, integer: true })
  assertNumber(reflector.schedule.minute, 'reflector.schedule.minute', { min: 0, max: 59, integer: true })
  if (!reflector.fuse || typeof reflector.fuse !== 'object') fail('reflector.fuse 必须是对象')
  assertNumber(reflector.fuse.negativeStreak, 'reflector.fuse.negativeStreak', { min: 1, max: 50, integer: true })
  if (!reflector.ledgers || typeof reflector.ledgers !== 'object') fail('reflector.ledgers 必须是对象')
  assertBoolean(reflector.ledgers.pitfalls, 'reflector.ledgers.pitfalls')
  assertBoolean(reflector.ledgers.decisions, 'reflector.ledgers.decisions')

  if (!proactive || typeof proactive !== 'object' || Array.isArray(proactive)) fail('proactive 必须是对象')
  assertBoolean(proactive.enabled, 'proactive.enabled')
  assertNumber(proactive.tickMinutes, 'proactive.tickMinutes', { min: 1, max: 60, integer: true })
  assertNumber(proactive.itemTtlHours, 'proactive.itemTtlHours', { min: 1, max: 720 })
  assertNumber(proactive.maxPerDay, 'proactive.maxPerDay', { min: 1, max: 100, integer: true })
  assertNumber(proactive.cooldownHours, 'proactive.cooldownHours', { min: 0, max: 240 })
  assertNumber(proactive.defaultMaxInitiative, 'proactive.defaultMaxInitiative', { min: 0, max: 5, integer: true })
  assertBoolean(proactive.sessionDigest, 'proactive.sessionDigest')
  if (!proactive.quietHours || typeof proactive.quietHours !== 'object') fail('proactive.quietHours 必须是对象')
  if (!CLOCK_RE.test(String(proactive.quietHours.start)) || !CLOCK_RE.test(String(proactive.quietHours.end))) fail('proactive.quietHours 必须是 HH:MM')
  if (!proactive.channels || typeof proactive.channels !== 'object') fail('proactive.channels 必须是对象')
  for (const ch of ['session', 'panel', 'native', 'facade']) assertBoolean(proactive.channels[ch], `proactive.channels.${ch}`)
  if (!Array.isArray(proactive.allowlist)) fail('proactive.allowlist 必须是数组')
  if (!proactive.fuse || typeof proactive.fuse !== 'object') fail('proactive.fuse 必须是对象')
  assertNumber(proactive.fuse.dismissRate, 'proactive.fuse.dismissRate', { min: 0, max: 1 })
  assertNumber(proactive.fuse.minDelivered, 'proactive.fuse.minDelivered', { min: 1, max: 500, integer: true })
  assertNumber(proactive.fuse.errorLimit, 'proactive.fuse.errorLimit', { min: 1, max: 100, integer: true })
}

export function normalizeConfig(raw = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) fail('配置必须是对象')
  const merged = deepMerge(DEFAULT_CONFIG, raw)
  merged.trustDirs = Array.isArray(raw.trustDirs) ? [...raw.trustDirs] : []
  merged.defaultScope = String(merged.defaultScope || 'workspace:default').trim()
  merged.ui.host = merged.ui.host === 'localhost' ? '127.0.0.1' : merged.ui.host
  // 剥离已废弃配置键（tier 分层 / 提案 / 调参 / decay 归档阈值 / 旧 writeGate 项）。
  if (merged.capture && typeof merged.capture === 'object') delete merged.capture.tier
  if (merged.decay && typeof merged.decay === 'object') {
    // 只保留 DEFAULT_CONFIG.decay 中声明的键，剥离所有已删/未知子键（含旧 tuning 对象）。
    for (const key of Object.keys(merged.decay)) {
      if (!(key in DEFAULT_CONFIG.decay)) delete merged.decay[key]
    }
  }
  if (merged.writeGate && typeof merged.writeGate === 'object') {
    for (const dead of ['candidateForModel', 'candidateForUntrusted', 't0RequiresTrust', 't0RequiresApproval', 'tombstoneRequiresApproval', 'dreamRequiresApproval', 'conflictProposal']) delete merged.writeGate[dead]
  }
  delete merged.evolution
  if (merged.pick && typeof merged.pick === 'object') {
    merged.pick.schedule = {
      ...(DEFAULT_CONFIG.pick.schedule || {}),
      ...(merged.pick.schedule && typeof merged.pick.schedule === 'object' ? merged.pick.schedule : {}),
    }
  }
  return validateConfig(merged)
}

export function applyConfigPatch(current, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) fail('配置补丁必须是对象')
  for (const key of Object.keys(patch)) if (!EDITABLE_TOP_KEYS.includes(key)) fail(`配置项 ${key} 不允许在运行时修改`)
  const cleaned = {}
  for (const key of EDITABLE_TOP_KEYS) if (patch[key] !== undefined) cleaned[key] = patch[key]
  return cleaned
}

export function cloneDefaultConfig() {
  return deepClone(DEFAULT_CONFIG)
}
