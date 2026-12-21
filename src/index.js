import { setupPlugin } from './plugin/plugin.js'

/**
 * 星枢记忆（dsh-memory-xingshu）Cordis 插件入口。
 * 仅使用文档公开的注册接口：ctx.inject + ctx.approval/tools/commands + ctx.effect + ctx.provide。
 * 不修改系统提示、不挂 session 钩子，记忆完全由模型主动拉取。
 */
export function apply(ctx, config) {
  ctx.inject(['approval', 'tools', 'commands'], (inner) => {
    setupPlugin(inner, config && typeof config === 'object' ? config : {})
  })
}

export { setupPlugin }
