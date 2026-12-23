import { MemoryError } from '../engine/errors.js'
import { humanContext } from './context.js'

function tokenize(input) {
  const tokens = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let match
  while ((match = re.exec(String(input ?? ''))) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3])
  }
  return tokens
}

function parse(input) {
  const tokens = tokenize(input)
  const flags = {}
  const positionals = []
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token.startsWith('--') && token.length > 2) {
      const body = token.slice(2)
      const eq = body.indexOf('=')
      if (eq > 0) {
        flags[body.slice(0, eq)] = body.slice(eq + 1)
      } else if (i + 1 < tokens.length && !tokens[i + 1].startsWith('--')) {
        flags[body] = tokens[++i]
      } else {
        flags[body] = true
      }
    } else {
      positionals.push(token)
    }
  }
  return { flags, positionals, tokens }
}

function truncate(value, max = 80) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim()
  return Array.from(s).length > max ? `${Array.from(s).slice(0, max).join('')}…` : s
}

function memoryLine(m) {
  const flags = [m.scope, `R=${m.R}`, m.locked ? '锁定' : null].filter(Boolean).join('，')
  const title = truncate(m.title || '未命名', 60)
  const snippet = m.title && m.content ? ` — ${truncate(m.content, 50)}` : ''
  return `[${m.id}] ${title}（${flags}）${snippet}`
}

function proposalLine(p) {
  const ids = Array.isArray(p.memoryIds) && p.memoryIds.length ? ` · ${p.memoryIds.join(',')}` : ''
  return `[${p.id}] ${p.kind} · ${p.scope} · ${truncate(p.reason, 100)}${ids}`
}

function evolutionLine(ev, suggestions) {
  if (!ev) return ''
  if (ev.skipped) return `反思跳过：${ev.skipped}${suggestions ? `（${suggestions.note ?? '仅有建议'}）` : ''}`
  const applied = Array.isArray(ev.appliedChanges) ? ev.appliedChanges.length : 0
  const proposals = Array.isArray(ev.proposals) ? ev.proposals.length : 0
  return `反思完成：自动变更 ${applied}`
}

function errorText(error) {
  if (error instanceof MemoryError) return `[${error.code}] ${error.message}`
  return error instanceof Error ? error.message : String(error)
}

const MEMORY_HELP = [
  '用法：/memory [子命令]',
  '  status                                  查看状态、计数与面板地址',
  '  list [--status active] [--scope <scope>] [--limit 20] [--offset 0]',
  '  search <关键词...> [--domain work] [--include-sensitive] [--limit 8]',
  '  read <id>                               查看全文',
  '  remember <正文...> [--title 标题] [--domain work] [--scope <scope>] [--tags a,b] [--locked]',
  '  revise <id> [--title 标题] [--content 正文] [--tags a,b]',
  '  confirm|activate|archive|restore|stale|lock|unlock|tombstone|persistent|temporal <id>',
  '  snapshots [--limit 20]                   列出硬删除快照',
  '  snapshot-restore <快照名> [--apply]      从快照回灌（默认干跑）',
  '  pause|resume [--scope <scope>]           兼容控制（自动进化已停用）',
  '  changes [--limit 20]                     查看历史变更（可回滚）',
  '  rollback <变更id> [变更id...]            回滚变更（可批量）',
  '  trust list | add <目录> | remove <目录>  管理可信来源目录（仅人类）',
  '  budget                                   说明星枢的记忆预算（拉模式，无固定预算）',
  '  doctor                                   记忆体检：证据、孤星、冲突、召回质量',
  '  housekeeping                             立即清理维护（压缩证据/老化候选/裁剪审计）',
  '  guide                                    快速使用说明（完整版在面板「指南」页）',
  '  capture on|off|status                    自动记录对话（候选，默认关闭）',
  '  graph [--layer semantic|provenance] [--root <记忆/实体id>] [--scope <scope>]  认知图谱（节点/边/统计）',
  '  profile [--scope <scope>] [--rebuild]    认知画像（偏好/目标/规则/节奏的派生视图）',
  '  edges [list|confirm|drop] [--layer semantic] [--id <边id>]  关系边查看/人工确认/删除',
  '  reflect [--dry-run] [--scope <scope>]    立即运行反思（产出候选经验，不直接生效）',
  '  experience [list|promote <id> [--effect briefing:prefer|router:relevance-boost]|drop <id>]  经验库（人类审核晋升为规则）',
  '  rules [list|pause|resume|retire <规则id>]  规则库（权重 EMA、熔断、暂停/恢复/退役）',
  '  proactive [status|list|pause|resume|confirm <id>|answer <id> <done|dismissed|accepted|acted|useless|snooze>]  主动引擎',
  '  router <查询词>                          检索路由诊断（规则/一跳/候选打分轨迹）',
  '  pick [start|today|stop|status|workers|merge] [--session id] [--sessions a,b] 拾星：整理/合并历史会话',
  '  recap                                   给出记忆卡/日记路径（不直接灌正文）',
  '  help                                     本帮助',
  '注意：锁定红线仅人类可写；复核默认关闭，写入直接生效（/memory config writeGate.requireReview true 可重新开启）。',
].join('\n')

export function buildCommands(service, getConfig, panelUrl) {
  const ctxOf = (invocation, source = 'user') => humanContext(invocation, getConfig(), source)

  async function handleMemory(invocation, rawInput) {
    const { flags, positionals } = parse(rawInput)
    const sub = String(positionals.shift() ?? '').toLowerCase()
    const ctx = ctxOf(invocation)
    const cfg = getConfig()
    const id = positionals[0]

    const needId = () => {
      if (!id) throw new MemoryError('VALIDATION', `缺少记忆 id。用法：/memory ${sub || 'read'} <id>`)
      return String(id)
    }
    switch (sub) {
      case '':
      case 'status': {
        const s = service.status(ctx)
        const st = s.stats
        const ev = s.evolution
        const statuses = Object.entries(st.byStatus ?? {}).map(([k, v]) => `${k} ${v}`).join(' / ') || '无'
        const evLine = `整理引擎：星梦直接裁决（无自动进化/提案）`
        return {
          kind: 'success',
          text: [
            `星枢记忆 · 共 ${st.total} 条`,
            `状态：${statuses}`,
            `作用域：${s.visibleScopes.join(', ')} · 默认 ${s.defaultScope} · FTS=${s.ftsEnabled ? '开' : '关'}`,
            `自动记录：${cfg.capture?.enabled ? `开 · 模型语义判断 · ${cfg.capture.provider || '会话主模型'}` : '关'}`,
            evLine,
            `面板：${panelUrl() || '（未启用）'}`,
            `数据：${s.dataDir}`,
          ].join('\n'),
        }
      }
      case 'help':
      case '?':
        return { kind: 'success', text: MEMORY_HELP }
      case 'guide':
        return {
          kind: 'success',
          text: [
            '星枢记忆快速说明：',
            '- 星图：看记忆星海和时间轴；星册：逐条管理记忆',
            '- 候选：确认自动记录/拾星产生的候选记忆',
            '- 星历：看事件；审计：看自动变更和回滚；星坊：配置、拾星、体检',
            '- 自动记录默认只记强信号，候选待人确认；拾星按天整理历史会话',
            '- 证据只在面板审核可见，模型工具绝不返回证据',
            '- 完整说明：面板「指南」页 或 docs/USAGE.md',
          ].join('\n'),
        }
      case 'housekeeping': {
        const r = service.housekeeping({ force: true })
        return {
          kind: 'success',
          text: [
            `清理维护完成：证据压缩 ${r.evidenceCompacted} · 候选 stale ${r.candidatesStaled} · 候选归档 ${r.candidatesArchived} · 审计裁剪 ${r.auditDeleted}`,
            `影响作用域：${(r.scopes || []).join(', ') || '无'}`,
          ].join('\n'),
        }
      }
      case 'doctor': {
        const d = service.memoryDoctor()
        const issues = d.issues.length
          ? d.issues.map((i) => `- ${i.message}：${i.count}`).join('\n')
          : '- 暂未发现明显问题'
        const leak = d.personaLeak
        return {
          kind: 'success',
          text: [
            `记忆体检 · 共 ${d.total} 条 · 状态 ${JSON.stringify(d.byStatus)}`,
            `证据链缺失 ${d.noEvidence} · 孤星 ${d.orphan} · stale ${d.stale} · 低衰减 ${d.lowR} · 低置信 ${d.lowConfidence}`,
            `近 7 天检索 ${d.recall.searches7d} 次 · 零结果 ${d.recall.zeroResultSearches} · useful/useless ${d.recall.useful}/${d.recall.useless} · 召回未使用 ${d.recall.recalledNeverUsed} · 负反馈多 ${d.recall.uselessMoreThanUseful}`,
            `已曝光 ${d.recall.exposedCount} · 近 7 天使用 ${d.recall.usedRecently} · 使用奖励生效 ${d.recall.bonusActive}（搜到≠用了）`,
            `人格泄漏审计：${leak ? `命中 ${leak.hits}/${leak.scanned} 条（只报告，不自动删除）` : '已关闭'}`,
            `问题：`,
            issues,
          ].join('\n'),
        }
      }
      case 'budget':
        return {
          kind: 'success',
          text: [
            '星枢采用方案 A（拉模式），不向系统提示注入记忆内容，也没有固定 token 预算：',
            '- 常驻开销只有 6 个记忆工具的简短定义；',
            '- 记忆由模型在需要时通过 memory_search 检索、memory_read 按 id 读全文（默认最多 8 条，单次读取只计命中不重复灌上下文）；',
            '- 系统提示只注入持久/锁定记忆骨架，普通记忆按需召回；',
            '- 面板/账本是给人看的索引与可视化，不是模型上下文的一部分。',
          ].join('\n'),
        }
      case 'list': {
        const { listForContext } = service
        const options = {}
        if (flags.status) options.status = String(flags.status)
        if (flags.scope) options.scope = String(flags.scope)
        if (flags.domain) options.domain = String(flags.domain)
        if (flags.includeSensitive) options.includeSensitive = true
        if (flags.limit) options.limit = Number(flags.limit)
        if (flags.offset) options.offset = Number(flags.offset)
        if (flags.all) { options.includeArchived = true; options.includeTombstoned = true }
        const out = service.listForContext(ctx, options)
        if (!out.length) return { kind: 'success', text: '没有符合条件的记忆。' }
        return { kind: 'success', text: out.map(memoryLine).join('\n') }
      }
      case 'search': {
        const query = flags.query ?? positionals.join(' ')
        if (!query) throw new MemoryError('VALIDATION', '缺少检索词。用法：/memory search <关键词...>')
        const results = service.search({
          query,
          scope: flags.scope ? String(flags.scope) : undefined,
          domain: flags.domain ? String(flags.domain) : undefined,
          includeSensitive: flags.includeSensitive === true,
          limit: flags.limit ? Number(flags.limit) : 8,
        }, ctx)
        if (!results.length) return { kind: 'success', text: `没有找到与「${query}」相关的记忆。` }
        return { kind: 'success', text: results.map(memoryLine).join('\n') }
      }
      case 'read': {
        const m = service.read(needId(), ctx)
        return { kind: 'success', text: `[${m.id}] ${m.title}\n${m.status} · ${m.scope} · R=${m.R} · 置信=${m.confidence} · 命中=${m.hits}${m.locked ? ' · 锁定' : ''}\n${m.content}` }
      }
      case 'remember': {
        const content = flags.content !== undefined ? String(flags.content) : positionals.join(' ')
        const title = flags.title !== undefined ? String(flags.title) : truncate(content, 80)
        if (!String(title).trim() && !String(content).trim()) throw new MemoryError('VALIDATION', '缺少正文。用法：/memory remember <正文...>')
        const tags = flags.tags ? String(flags.tags).split(/[,，]/).map((t) => t.trim()).filter(Boolean) : undefined
        const confidence = flags.confidence !== undefined ? Number(flags.confidence) : undefined
        const result = await service.remember({
          title, content,
          locked: flags.locked === true,
          scope: flags.scope ? String(flags.scope) : undefined,
          tags, confidence, domain: flags.domain ? String(flags.domain) : undefined, source: ctx.source,
        }, ctx)
        const m = result.memory
        if (result.duplicate) return { kind: 'success', text: `已存在相同记忆，未重复写入：[${m.id}] ${m.title || m.content}` }
        return { kind: 'success', text: `已写入 [${m.id}] ${m.status}（${m.scope}）${m.locked ? ' · 已锁定' : ''}` }
      }
      case 'revise': {
        const memoryId = needId()
        const payload = {}
        if (flags.title !== undefined) payload.title = String(flags.title)
        if (flags.content !== undefined) payload.content = String(flags.content)
        else if (positionals.length > 1) payload.content = positionals.slice(1).join(' ')
        if (flags.tags !== undefined) payload.tags = String(flags.tags).split(/[,，]/).map((t) => t.trim()).filter(Boolean)
        if (!Object.keys(payload).length) throw new MemoryError('VALIDATION', '没有要修改的字段（--title/--content/--tags）。')
        const m = service.humanAction('revise', memoryId, payload, ctx)
        return { kind: 'success', text: `已修订 [${m.id}] ${m.title || m.content}` }
      }
      case 'confirm': case 'activate': case 'archive': case 'restore': case 'stale': case 'lock': case 'unlock': case 'tombstone': {
        const memoryId = needId()
        const payload = {}
        if (flags.reason !== undefined) payload.reason = String(flags.reason)
        const m = service.humanAction(sub, memoryId, payload, ctx)
        return { kind: 'success', text: `已执行 ${sub}：[${m?.id ?? memoryId}] ${m?.title ?? ''}${m?.status ? `（${m.status}）` : ''}` }
      }
      case 'persistent': case 'temporal': {
        const memoryId = needId()
        const m = service.humanAction(sub, memoryId, {}, ctx)
        return { kind: 'success', text: `已设为 ${sub === 'persistent' ? '持久（不衰减）' : '随时间衰减'}：[${m.id}] ${m.title ?? ''}` }
      }
      case 'snapshots': {
        const items = service.listSnapshots({ limit: flags.limit ? Number(flags.limit) : 20 })
        if (!items.length) return { kind: 'success', text: '暂无硬删除快照。' }
        return {
          kind: 'success',
          text: items.map((s) => `[${s.valid ? '有效' : '损坏'}] ${s.name} · ${s.title} · ${s.createdAt}${s.reason ? ` · ${truncate(s.reason, 40)}` : ''}`).join('\n'),
        }
      }
      case 'snapshot-restore': {
        const name = positionals[0] ?? flags.name
        if (!name) throw new MemoryError('VALIDATION', '用法：/memory snapshot-restore <快照名> [--apply]')
        const apply = flags.apply === true || flags.apply === 'true'
        const result = service.restoreSnapshot(String(name), { dryRun: !apply }, ctx)
        if (!apply) {
          return {
            kind: 'success',
            text: `干跑：将恢复 [${result.id}]「${result.title}」→ ${result.snapshotStatus}（当前：${result.currentStatus ?? '已物理清理'}）。确认无误后加 --apply 执行。`,
          }
        }
        return { kind: 'success', text: `已恢复 [${result.id}]「${result.title}」→ ${result.memory?.status ?? ''}` }
      }
      case 'pause': {
        const reason = flags.reason ?? positionals.join(' ')
        const state = service.pauseEvolution({ scope: flags.scope ?? null, reason: reason || '人工暂停' }, ctx)
        return { kind: 'success', text: `已暂停进化${flags.scope ? `（scope=${flags.scope}）` : ''}：${state.pauseReason ?? ''}` }
      }
      case 'resume': {
        const state = service.resumeEvolution({ scope: flags.scope ?? null }, ctx)
        return { kind: 'success', text: `已恢复进化${flags.scope ? `（scope=${flags.scope}）` : ''}（paused=${state.paused}）` }
      }
      case 'changes': {
        const changes = service.listEvolutionChanges({ limit: flags.limit ? Number(flags.limit) : 20, order: 'desc' })
        if (!changes.length) return { kind: 'success', text: '暂无进化变更记录。' }
        return { kind: 'success', text: changes.map((c) => `[${c.id}] ${c.type} · ${c.scope ?? '-'} · ${c.status} · ${c.time ?? ''} · ${truncate(c.description || c.rule || '', 60)}`).join('\n') }
      }
      case 'rollback': {
        const ids = [...positionals, ...(flags.id ? [String(flags.id)] : [])].filter(Boolean)
        if (!ids.length) throw new MemoryError('VALIDATION', '用法：/memory rollback <变更id> [变更id...]')
        const result = service.rollbackChanges(ids, { actor: 'human' })
        return { kind: 'success', text: `回滚完成：成功 ${result.succeeded}，失败 ${result.failed}。` }
      }
      case 'capture': {
        const action = String(positionals[0] ?? 'status').toLowerCase()
        const current = getConfig().capture || {}
        if (action === 'status') {
          return {
            kind: 'success',
            text: [
              `自动记录：${current.enabled ? '开' : '关'} · 模型语义判断（无正则规则）· ${current.provider ? `${current.provider}/${current.model}` : '会话默认主模型'}`,
              `门槛：至少 ${current.modelMinChars ?? 8} 字；短纠正低至 ${current.shortCorrectionChars ?? 2} 字`,
              `写入：高置信 active / 低置信 candidate（minConfidence=${current.minConfidence ?? 0}）· 连续失败 ${current.consecutiveFailureLimit ?? 3} 次熔断 · 助手回复${current.includeAssistant === true ? '一起摘录' : '不摘录'}`,
              `近重复交给模型仲裁 ADD/UPDATE/NOOP；无每日配额`,
              '开启：/memory capture on   关闭：/memory capture off',
            ].join('\n'),
          }
        }
        if (action === 'on' || action === 'off') {
          const enabled = action === 'on'
          service.updateConfig({ capture: { ...current, enabled } })
          return {
            kind: 'success',
            text: enabled
              ? '已开启自动记录：以后每轮语义摘录成候选，不会直接生效；在面板「候选 / 星册」里确认。'
              : '已关闭自动记录。',
          }
        }
        throw new MemoryError('VALIDATION', '用法：/memory capture on | off | status')
      }
      case 'recap': {
        if (!service.vault) throw new MemoryError('VALIDATION', '文件层未启用')
        const vs = service.vault.status()
        if (!vs?.dir) return { kind: 'success', text: '文件层未启用或尚未同步。' }
        const lines = [
          '记忆档案已放在本机，需要时再读（不要直接把整篇塞进上下文）：',
          `- 记忆卡：${vs.cardPath || `${vs.dir}/记忆卡.md`}`,
          `- 单条记忆（可编辑）：${vs.dir}/<scope>/memories/*.md`,
          vs.lastSyncAt ? `- 最近同步：${vs.lastSyncAt}` : '- 尚未同步',
          '使用 /memory search 或 /memory read <id> 可按需查看内容。',
        ]
        return { kind: 'success', text: lines.join('\n') }
      }
      case 'pick': {
        if (!service.pick) throw new MemoryError('VALIDATION', '拾星服务未启用')
        const action = String(positionals[0] ?? 'start').toLowerCase()
        if (action === 'status') {
          const st = service.pick.status()
          const t = st.task || {}
          return {
            kind: 'success',
            text: [
              `拾星：${st.running ? '运行中' : '空闲'}（${st.task?.state || 'idle'}）`,
              `任务：${t.sourceTitle || t.sourceSessionId || '无'} · ${t.currentDay || '-'} · ${t.doneDays || 0}/${t.totalDays || 0} 天 · 候选 ${t.captured || 0}`,
              `模型：${st.modelSelected?.provider ? `${st.modelSelected.provider}/${st.modelSelected.model}` : '自动（源会话/默认）'}`,
              `定时：${st.schedule?.enabled ? `每天 ${String(st.schedule.hour).padStart(2, '0')}:${String(st.schedule.minute).padStart(2, '0')} · ${st.schedule.mode} · 最多 ${st.schedule.maxSessions} 个会话` : '关闭'}`,
              `工作会话：累计 ${st.workerCount || 0} 个，可用 /memory pick workers 查看`,
              `可用：${st.available ? '支持新建工作会话' : '当前宿主不支持新建会话'}`,
            ].join('\n'),
          }
        }
        if (action === 'stop') {
          const r = service.pick.stop()
          return { kind: 'success', text: r.stopRequested ? '已请求停止拾星；当前批次完成后停下。' : '拾星当前没有运行。' }
        }
        if (action === 'workers') {
          const workers = service.pick.listWorkers().slice(0, 20)
          if (!workers.length) return { kind: 'success', text: '还没有拾星工作会话记录。' }
          return {
            kind: 'success',
            text: workers.map((w) => `[${w.status || '?'}] ${w.id} · ${w.kind || 'day'} · ${w.title || w.sourceTitle || ''} · ${w.day || ''} · 候选 ${w.captured || 0}`).join('\n'),
          }
        }
        if (action === 'merge') {
          const res = await service.pick.mergeSessions({ sessionIds: flags.sessions ?? positionals.slice(1).join(',') })
          const t = res.task || {}
          return { kind: 'success', text: `跨会话合并已开始：${t.sourceTitle || ''} · 候选 ${t.captured || 0}，可在候选/星册查看。` }
        }
        if (action === 'start' || action === 'today') {
          const mode = action === 'today' ? 'today' : 'full'
          const res = flags.session
            ? await service.pick.start({ sessionId: String(flags.session), mode })
            : await service.pick.startLatest({ mode })
          const t = res.task || {}
          return {
            kind: 'success',
            text: `拾星已开始：${t.sourceTitle || t.sourceSessionId || ''} · ${mode === 'today' ? '补今天' : '全部'} · 模型 ${t.usedModel ? `${t.usedModel.provider}/${t.usedModel.model}` : '—'}。结果会进入候选记忆，可在 /memory list --status candidate 或面板查看。`,
          }
        }
        throw new MemoryError('VALIDATION', '用法：/memory pick [start|today|stop|status|workers|merge] [--session id] [--sessions a,b]')
      }
      case 'trust': {
        const action = String(positionals[0] ?? 'list').toLowerCase()
        if (action === 'list') {
          const dirs = service.listTrustDirs()
          return { kind: 'success', text: dirs.length ? `可信来源目录：\n${dirs.map((d) => `- ${d}`).join('\n')}` : '可信来源目录为空（仅人类面板/命令写入视为可信）。' }
        }
        if (action === 'add' || action === 'remove') {
          const dir = flags.dir ?? positionals.slice(1).join(' ')
          if (!dir) throw new MemoryError('VALIDATION', `用法：/memory trust ${action} <目录>`)
          const result = action === 'add' ? service.addTrustDir(dir, ctx) : service.removeTrustDir(dir, ctx)
          return { kind: 'success', text: `${action === 'add' ? (result.added ? '已添加' : '已存在') : (result.removed ? '已移除' : '未找到')} 可信来源目录。当前：\n${(result.trustDirs ?? []).map((d) => `- ${d}`).join('\n') || '（空）'}` }
        }
        throw new MemoryError('VALIDATION', '用法：/memory trust list | add <目录> | remove <目录>')
      }
      case 'graph': {
        const g = service.cognitionGraph({ root: flags.root ? String(flags.root) : '', layer: flags.layer === 'provenance' ? 'provenance' : 'semantic', scope: flags.scope ? String(flags.scope) : undefined }, ctx)
        const st = g.stats || {}
        return {
          kind: 'success',
          text: [
            `星图（${g.layer}）：记忆节点 ${st.memoryNodes ?? 0} · 实体节点 ${st.entityNodes ?? 0} · 边 ${st.edges ?? 0}（active ${st.active ?? 0} / candidate ${st.candidates ?? 0}）`,
            ...g.nodes.slice(0, 12).map((n) => `- [${n.kind}] ${n.id} ${truncate(n.label || '', 50)}`),
            g.nodes.length > 12 ? `… 其余 ${g.nodes.length - 12} 个节点请在面板查看` : '',
          ].filter(Boolean).join('\n'),
        }
      }
      case 'profile': {
        const p = service.profile({ scope: flags.scope ? String(flags.scope) : undefined, rebuild: flags.rebuild === true || flags.rebuild === 'true' }, ctx)
        if (!p) return { kind: 'success', text: '认知画像未启用或无内容。' }
        return { kind: 'success', text: `${p.text || '（画像暂无文本，可能还没有足够的 active 记忆）'}\n（派生视图 scope=${p.scope || flags.scope || '-'}，items=${Array.isArray(p.items) ? p.items.length : 0}；可在面板重建，撤回来源记忆即零残留）` }
      }
      case 'edges': {
        const action = String(positionals[0] ?? 'list').toLowerCase()
        const edgeId = positionals[1] || flags.id
        if (action === 'list') {
          const rows = service.edges({ op: 'list', layer: flags.layer ? String(flags.layer) : undefined, limit: Number(flags.limit) || 30 }, ctx)
          return { kind: 'success', text: rows.length ? rows.map((e) => `[${e.id}] ${e.layer || '-'} ${e.predicate} ${e.fromKind}:${e.fromId} → ${e.toKind}:${e.toValue || e.toId}（${e.status}，conf=${e.confidence}）`).join('\n') : '暂无关系边。' }
        }
        if (action === 'confirm') {
          if (!edgeId) throw new MemoryError('VALIDATION', '用法：/memory edges confirm <边id>')
          const e = service.edges({ op: 'confirm', id: String(edgeId) }, ctx)
          return { kind: 'success', text: `已确认关系边 [${e.id}] ${e.predicate}（${e.status}）` }
        }
        if (action === 'drop') {
          if (!edgeId) throw new MemoryError('VALIDATION', '用法：/memory edges drop <边id>')
          const e = service.edges({ op: 'drop', id: String(edgeId) }, ctx)
          return { kind: 'success', text: `已删除关系边 [${edgeId}]` }
        }
        throw new MemoryError('VALIDATION', '用法：/memory edges [list|confirm|drop] ...')
      }
      case 'reflect': {
        const r = service.runReflect({ scope: flags.scope ? String(flags.scope) : undefined, dryRun: flags['dry-run'] === true || flags['dry-run'] === 'true', trigger: 'command' }, ctx)
        if (r?.ran === false) return { kind: 'success', text: `反思未运行：${r.reason || '已禁用或熔断'}` }
        const created = r?.created ?? r?.experiences ?? []
        return {
          kind: 'success',
          text: [
            `反思完成${flags['dry-run'] ? '（干跑，不落库）' : ''}：新经验 ${created.length ?? 0} 条`,
            ...(Array.isArray(created) ? created.slice(0, 8).map((e) => `- ${typeof e === 'string' ? e : `${e.title || e.id}（${e.experienceType || e.kind || 'experience'}）`}`) : []),
            '经验默认进入 candidate，需人类 /memory experience promote <id> 晋升为规则后才生效。',
          ].filter(Boolean).join('\n'),
        }
      }
      case 'experience': {
        const action = String(positionals[0] ?? 'list').toLowerCase()
        const expId = positionals[1] || flags.id
        if (action === 'list') {
          const rows = service.experiences({}, ctx)
          return { kind: 'success', text: rows.length ? rows.map((e) => `[${e.id}] ${e.title || ''} · ${e.status} · ${e.meta?.experienceType || '-'} · 证据 ${(e.meta?.evidence || []).length}`).join('\n') : '暂无经验。' }
        }
        if (action === 'promote') {
          if (!expId) throw new MemoryError('VALIDATION', '用法：/memory experience promote <id> [--effect briefing:prefer]')
          const r = service.promoteExperience(String(expId), { effect: flags.effect ? String(flags.effect) : undefined }, ctx)
          return { kind: 'success', text: `已晋升为规则 [${r.rule.id}] ${r.rule.title} · effect=${r.rule.meta?.effect || '-'} · weight=${r.rule.meta?.weight}` }
        }
        if (action === 'drop') {
          if (!expId) throw new MemoryError('VALIDATION', '用法：/memory experience drop <id>')
          const r = service.dropExperience(String(expId), {}, ctx)
          return { kind: 'success', text: `已撤回经验 [${expId}]，级联暂停规则 ${(r.pausedRules || r.rules || []).length} 条` }
        }
        throw new MemoryError('VALIDATION', '用法：/memory experience [list|promote <id>|drop <id>]')
      }
      case 'rules': {
        const action = String(positionals[0] ?? 'list').toLowerCase()
        const ruleId = positionals[1] || flags.id
        if (action === 'list') {
          const rows = service.rules({}, ctx)
          return { kind: 'success', text: rows.length ? rows.map((r) => `[${r.id}] ${truncate(r.title || '', 40)} · ${r.meta?.ruleStatus || r.meta?.status || 'active'} · weight=${r.meta?.weight ?? '-'} · effect=${r.meta?.effect || '-'} · ${r.meta?.ruleStatusBy || ''}`).join('\n') : '暂无规则。' }
        }
        if (['pause', 'resume', 'retire', 'suspend'].includes(action)) {
          if (!ruleId) throw new MemoryError('VALIDATION', `用法：/memory rules ${action} <规则id>`)
          const r = service.ruleAction(String(ruleId), action, {}, ctx)
          return { kind: 'success', text: `规则 [${ruleId}] 已 ${action} → ${r.rule?.meta?.ruleStatus || r.rule?.status || '已更新'}` }
        }
        throw new MemoryError('VALIDATION', '用法：/memory rules [list|pause|resume|retire <id>]')
      }
      case 'proactive': {
        const action = String(positionals[0] ?? 'status').toLowerCase()
        const itemId = positionals[1] || flags.id
        if (action === 'status') {
          const st = service.proactiveStatus({}, ctx)
          return {
            kind: 'success',
            text: [
              `主动引擎：${st.enabled ? '开' : '关'} · ${st.paused ? `已暂停（${st.fuse?.reason || '人工/熔断'}）` : '运行中'}`,
              `事项：待确认 ${st.counts?.pending ?? 0} · 排队 ${st.counts?.queued ?? 0} · 已投递 ${st.counts?.delivered ?? 0} · 已回答 ${st.counts?.answered ?? 0} · 过期 ${st.counts?.expired ?? 0}`,
              `目标 ${st.counts?.goals ?? 0} 个 · 默认最高主动级 A${st.defaultMaxInitiative ?? 2} · 静默时段 ${st.quietHours && st.quietHours.start ? `${st.quietHours.start}-${st.quietHours.end}` : '无'}`,
              ...(st.next || []).slice(0, 5).map((n) => `- [${n.dueAt ? new Date(n.dueAt).toISOString() : '-'}] ${n.title || n.goalId}`),
            ].join('\n'),
          }
        }
        if (action === 'list') {
          const rows = service.proactiveList({ status: flags.status ? String(flags.status) : undefined }, ctx)
          return { kind: 'success', text: rows.length ? rows.map((i) => `[${i.id}] ${i.payload?.title || i.goalId} · ${i.status} · A${i.level} · ${i.createdAt}`).join('\n') : '暂无主动事项。' }
        }
        if (action === 'pause' || action === 'resume') {
          const st = action === 'pause' ? service.proactive.pause({ reason: 'command' }) : service.proactive.resume({})
          return { kind: 'success', text: `主动引擎已${action === 'pause' ? '暂停' : '恢复'}（paused=${st.paused}）` }
        }
        if (action === 'confirm') {
          if (!itemId) throw new MemoryError('VALIDATION', '用法：/memory proactive confirm <事项id>')
          const r = service.proactiveConfirm(String(itemId), ctx)
          return { kind: 'success', text: `已确认主动事项 [${itemId}] → ${r.item?.status}` }
        }
        if (action === 'answer') {
          if (!itemId) throw new MemoryError('VALIDATION', '用法：/memory proactive answer <事项id> <done|dismissed|accepted|acted|useless|snooze>')
          const response = String(positionals[2] || flags.response || 'done')
          const r = service.proactiveAnswer(String(itemId), { response, note: flags.note ? String(flags.note) : '' }, ctx)
          return { kind: 'success', text: `已记录回应 ${response} → 事项 [${itemId}] ${r.item?.status}${r.positive === true ? '（正向）' : r.positive === false ? '（负向，已回流反馈与规则权重）' : '（稍后提醒）'}` }
        }
        throw new MemoryError('VALIDATION', '用法：/memory proactive [status|list|pause|resume|confirm <id>|answer <id> <回应>]')
      }
      case 'router': {
        const query = positionals.join(' ').trim()
        if (!query) throw new MemoryError('VALIDATION', '用法：/memory router <查询词>')
        const d = service.routerDiag(query, { scope: flags.scope ? String(flags.scope) : undefined, limit: Number(flags.limit) || 8 }, ctx)
        const trace = d.trace || {}
        const results = d.results || []
        return {
          kind: 'success',
          text: [
            `路由诊断：「${query}」· 结果 ${results.length} 条 · 规则加权 ${trace.ruleBoost ?? trace.boosts?.length ?? 0} · 一跳扩展 ${trace.expanded ?? 0}`,
            ...(d.rules || trace.rules || []).slice(0, 5).map((r) => `- 规则 ${r.id} ${truncate(r.title || '', 40)} hit=${r.hit || '-'} boost=${r.boost ?? '-'}`),
            ...results.slice(0, 8).map((m) => `  [${m.id}] ${truncate(m.title || '', 52)} · score=${m.router?.score ?? m.score ?? '-'}${m.router?.via ? ` · via=${m.router.via}` : ''}`),
          ].join('\n'),
        }
      }
      default:
        throw new MemoryError('VALIDATION', `未知子命令：${sub}。输入 /memory help 查看用法。`)
    }
  }

  async function handleDream(invocation, rawInput) {
    const { flags, positionals } = parse(rawInput)
    let action = 'propose'
    let scope = flags.scope ? String(flags.scope) : undefined
    const first = String(positionals[0] ?? '').toLowerCase()
    if (['propose', 'reflect', 'all'].includes(first)) {
      action = first
      positionals.shift()
    }
    if (!scope && positionals.length) scope = positionals.join(' ')
    const ctx = ctxOf(invocation)
    const result = service.dream({ action, scope }, ctx)
    const d = result.dream ?? { created: 0, proposals: [], counts: {} }
    const lines = [
      `星梦 ${result.action} 完成${scope ? `（scope=${scope}）` : ''}`,
      `直接整理：合并 ${d.counts?.merge ?? 0} · 降级 ${d.counts?.stale ?? 0}`,
    ]
    if (result.evolution) lines.push(evolutionLine(result.evolution, result.suggestions))
    if (result.evolution?.appliedChanges?.length) {
      lines.push('自动应用的低风险变更：')
      for (const c of result.evolution.appliedChanges) lines.push(`  [${c.id}] ${c.type} · ${c.scope ?? '-'} · ${truncate(c.description || c.rule || '', 80)}`)
    }
    lines.push('说明：星梦直接整理并留审计，锁定记忆不参与星梦；回滚见 /memory changes 与 rollback。')
    return { kind: 'success', text: lines.join('\n') }
  }

  return [
    {
      name: 'memory',
      description: '星枢记忆：状态、检索、写入、复核、遗忘与进化控制。输入 help 查看用法。',
      input: { hint: 'status | list | search <词> | remember <正文> | ...' },
      handler: async (invocation) => {
        try {
          return await handleMemory(invocation, invocation.rawInput)
        } catch (error) {
          return { kind: 'error', text: errorText(error) }
        }
      },
    },
    {
      name: 'dream',
      description: '星梦与反思：直接合并近似重复、降级低价值记忆；锁定记忆不参与。',
      input: { hint: '[propose|reflect|all] [--scope <scope>]' },
      handler: async (invocation) => {
        try {
          return await handleDream(invocation, invocation.rawInput)
        } catch (error) {
          return { kind: 'error', text: errorText(error) }
        }
      },
    },
    {
      name: 'forget',
      description: '遗忘记忆：默认软归档；--hard 永久墓碑（不可恢复）。用法：/forget <id> [--hard] [--reason 原因]',
      input: { hint: '<id> [--hard] [--reason 原因]' },
      handler: async (invocation) => {
        try {
          const { flags, positionals } = parse(invocation.rawInput)
          const id = positionals[0] ?? flags.id
          if (!id) throw new MemoryError('VALIDATION', '用法：/forget <id> [--hard] [--reason 原因]')
          const result = await service.forget(String(id), {
            hard: flags.hard === true || flags.hard === 'true', reason: flags.reason ?? '',
          }, ctxOf(invocation))
          return { kind: 'success', text: `${result.hard ? '已永久墓碑化' : '已归档'} [${result.memory.id}] ${result.memory.title ?? ''}（${result.memory.status}）` }
        } catch (error) {
          return { kind: 'error', text: errorText(error) }
        }
      },
    },
    {
      name: 'trust',
      description: '管理可信来源目录（红线/免审批来源白名单）。仅人类可修改。用法：/trust list | add <目录> | remove <目录>',
      input: { hint: 'list | add <目录> | remove <目录>' },
      handler: async (invocation) => {
        try {
          const { flags, positionals } = parse(invocation.rawInput)
          const ctx = ctxOf(invocation)
          const action = String(positionals[0] ?? 'list').toLowerCase()
          if (action === 'list') {
            const dirs = service.listTrustDirs()
            return { kind: 'success', text: dirs.length ? dirs.map((d) => `- ${d}`).join('\n') : '可信来源目录为空。' }
          }
          if (action === 'add' || action === 'remove') {
            const dir = flags.dir ?? positionals.slice(1).join(' ')
            if (!dir) throw new MemoryError('VALIDATION', `用法：/trust ${action} <目录>`)
            const result = action === 'add' ? service.addTrustDir(dir, ctx) : service.removeTrustDir(dir, ctx)
            return {
              kind: 'success',
              text: `${action === 'add' ? (result.added ? '已添加' : '已存在') : (result.removed ? '已移除' : '未找到')}。当前：\n${(result.trustDirs ?? []).map((d) => `- ${d}`).join('\n') || '（空）'}`,
            }
          }
          throw new MemoryError('VALIDATION', '用法：/trust list | add <目录> | remove <目录>')
        } catch (error) {
          return { kind: 'error', text: errorText(error) }
        }
      },
    },
  ]
}
