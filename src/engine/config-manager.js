import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MemoryError, ERROR_CODES } from './errors.js'
import {
  normalizeConfig, validateConfig, applyConfigPatch, DEFAULT_CONFIG,
} from './config.js'
import { deepMerge, deepClone } from './util.js'

/**
 * 配置管理：插件入口配置（cordis.patch.yml）为底，独立持久化文件覆盖。
 * 调参只允许修改 TUNABLE_PARAMS 白名单内的参数。
 */
export class ConfigManager {
  constructor({ dataDir, entryConfig = {}, configFile, onChange, now = () => Date.now() } = {}) {
    if (!dataDir) throw new MemoryError(ERROR_CODES.CONFIG_INVALID, 'dataDir 不能为空')
    this.dataDir = dataDir
    this.configFile = configFile || join(dataDir, 'memory-config.json')
    this.entryConfig = deepClone(entryConfig ?? {})
    this.onChange = typeof onChange === 'function' ? onChange : () => {}
    this.now = now
    mkdirSync(dataDir, { recursive: true })
    this.persisted = this._readPersisted()
    this.current = this._compose(this.entryConfig, this.persisted)
    this._validate(this.current)
    this.warnings = []
  }

  _readPersisted() {
    if (!existsSync(this.configFile)) return {}
    try {
      const raw = JSON.parse(readFileSync(this.configFile, 'utf8'))
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('配置文件必须是 JSON 对象')
      return raw
    } catch (error) {
      const backup = `${this.configFile}.broken-${this.now()}`
      try { renameSync(this.configFile, backup) } catch { /* ignore */ }
      this.warnings.push(`memory-config.json 读取失败，已备份到 ${backup}：${error.message}`)
      return {}
    }
  }

  _compose(entry, persisted) {
    // 持久化文件优先于入口声明；trustDirs 等数组以后者为准
    return normalizeConfig(deepMerge(deepClone(entry), deepClone(persisted)))
  }

  _validate(config) {
    const problems = validateConfig(config)
    if (problems.length > 0) {
      throw new MemoryError(ERROR_CODES.CONFIG_INVALID, `配置非法：${problems.join('；')}`)
    }
  }

  get() {
    return this.current
  }

  raw() {
    return deepClone(this.current)
  }

  persistedPatch() {
    return deepClone(this.persisted)
  }

  patch(rawPatch) {
    const cleaned = applyConfigPatch(this.current, rawPatch)
    if (Object.keys(cleaned).length === 0) {
      throw new MemoryError(ERROR_CODES.VALIDATION, '没有可修改的配置项（或包含不可编辑键）')
    }
    const nextPersisted = deepMerge(deepClone(this.persisted), deepClone(cleaned))
    const next = this._compose(this.entryConfig, nextPersisted)
    this._validate(next)
    this._writePersisted(nextPersisted)
    this.persisted = nextPersisted
    this.current = next
    this.onChange(next, cleaned)
    return deepClone(next)
  }

  replace(source = 'panel') {
    // 重新从磁盘读取（外部编辑 memory-config.json 后）
    const persisted = this._readPersisted()
    const next = this._compose(this.entryConfig, persisted)
    this._validate(next)
    this.persisted = persisted
    this.current = next
    this.onChange(next, { source })
    return deepClone(next)
  }

  _writePersisted(persisted) {
    const tmp = `${this.configFile}.tmp-${process.pid}`
    writeFileSync(tmp, `${JSON.stringify(persisted, null, 2)}\n`, 'utf8')
    renameSync(tmp, this.configFile)
  }

  /** 调参后的白名单键值写入（仅用于 tuning / 回滚） */
  setTunable(key, value) {
    const patch = {}
    const parts = key.split('.')
    let cur = patch
    for (let i = 0; i < parts.length - 1; i++) {
      cur[parts[i]] = {}
      cur = cur[parts[i]]
    }
    cur[parts[parts.length - 1]] = value
    return this.patch(patch)
  }

  defaults() {
    return deepClone(DEFAULT_CONFIG)
  }
}
