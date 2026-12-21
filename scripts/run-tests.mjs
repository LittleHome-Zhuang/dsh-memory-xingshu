/**
 * 顺序加载全部测试文件（同进程运行）。
 * 这样在限制子进程 spawn 的沙箱里也能跑测试，避免 `node --test` 的 runner 子进程 EPERM。
 */
import { readdirSync } from 'node:fs'

const dir = new URL('../test/', import.meta.url)
const files = readdirSync(dir).filter((f) => f.endsWith('.test.js')).sort()
for (const f of files) {
  await import(new URL(f, dir).href)
}
