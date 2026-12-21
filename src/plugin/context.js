/** 构造插件层的调用上下文；workspaceScope 始终是合法的 workspace:* scope。 */
export function workspaceScopeFor(cfg) {
  const d = cfg?.defaultScope
  return typeof d === 'string' && d.startsWith('workspace:') ? d : 'workspace:default'
}

export function toolContext(exec, cfg) {
  return {
    sessionId: exec?.agent?.id ? String(exec.agent.id) : null,
    workspaceScope: workspaceScopeFor(cfg),
    source: 'model',
    agent: exec?.agent ?? null,
    callId: exec?.callId ?? null,
    signal: exec?.signal ?? null,
  }
}

export function humanContext(invocation, cfg, source = 'user') {
  return {
    sessionId: invocation?.agent?.id ? String(invocation.agent.id) : null,
    workspaceScope: workspaceScopeFor(cfg),
    source,
    agent: invocation?.agent ?? null,
    callId: null,
    signal: invocation?.signal ?? null,
  }
}

export function panelContext(cfg, source = 'user') {
  return {
    sessionId: null,
    workspaceScope: workspaceScopeFor(cfg),
    source,
    agent: null,
    callId: null,
  }
}
