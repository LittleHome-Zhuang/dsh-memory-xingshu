import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * 本地 llama.cpp 服务的自启守卫：随插件加载（即 dsh-go 引擎启动）时调用。
 * 默认配置指向已有的 ~/local-llm 安装：若 8080 已有可用模型就不重复拉起，
 * 否则后台启动一次 start.sh，并等健康检查通过。
 */
export const DEFAULT_LOCAL_MODEL = Object.freeze({
  autoStart: true,
  dir: '',
  script: 'start.sh',
  host: '127.0.0.1',
  port: 8080,
  waitMs: 45000,
  pollMs: 500,
})

function expandDir(raw) {
  const s = String(raw || '').trim()
  if (!s) return join(homedir(), 'local-llm')
  if (s === '~') return homedir()
  if (s.startsWith('~/') || s.startsWith('~\\')) return join(homedir(), s.slice(2))
  return s
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function isReady(baseUrl) {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 1500)
    if (typeof timer.unref === 'function') timer.unref()
    const res = await fetch(`${baseUrl}/models`, { signal: controller.signal })
    clearTimeout(timer)
    if (!res.ok) return false
    const data = await res.json().catch(() => null)
    return Boolean(data && Array.isArray(data.data) && data.data.length > 0)
  } catch {
    return false
  }
}

export async function ensureLocalModel({ getConfig, logger = console } = {}) {
  const cfg = getConfig?.() || {}
  const local = { ...DEFAULT_LOCAL_MODEL, ...(cfg.localModel && typeof cfg.localModel === 'object' ? cfg.localModel : {}) }
  if (local.autoStart === false) return { status: 'disabled' }
  const baseUrl = `http://${local.host || '127.0.0.1'}:${Number(local.port) || 8080}/v1`
  if (await isReady(baseUrl)) return { status: 'already-running', baseUrl }
  const dir = expandDir(local.dir)
  const script = join(dir, local.script || 'start.sh')
  if (!existsSync(script)) {
    logger?.warn?.(`[local-model] 未找到启动脚本：${script}（跳过自启）`)
    return { status: 'no-script', script }
  }
  try {
    const logFile = join(dir, 'llama-server.log')
    const child = spawn('/bin/sh', [script], {
      cwd: dir,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, XINGSHU_LOCAL_MODEL_LOG: logFile },
    })
    child.unref()
  } catch (error) {
    logger?.warn?.(`[local-model] 启动失败：${error?.message ?? error}`)
    return { status: 'spawn-failed', error: error?.message ?? String(error) }
  }
  const deadline = Date.now() + Math.max(1000, Number(local.waitMs) || 45000)
  while (Date.now() < deadline) {
    if (await isReady(baseUrl)) return { status: 'started', baseUrl }
    await sleep(Math.max(100, Number(local.pollMs) || 500))
  }
  logger?.warn?.('[local-model] 启动超时，模型可能仍在加载')
  return { status: 'timeout', baseUrl }
}
