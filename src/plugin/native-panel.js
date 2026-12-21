import { fileURLToPath } from 'node:url'
import { panelContext, workspaceScopeFor } from './context.js'
import { ensureStarmapAsset } from '../panel/starmap-image.js'

const ASSETS_DIR = fileURLToPath(new URL('../../assets/', import.meta.url))

const STATUS_TEXT = {
  active: '活跃',
  candidate: '候选',
  stale: '过时',
  archived: '已归档',
  tombstoned: '已删除',
}
const DOMAIN_ZH_NATIVE = {
  global: '通用', self: '自我', family: '家庭', work: '工作', social: '社交',
  health: '健康', finance: '财务', reference: '资料', other: '未分类',
}
function nativeDomain(m) {
  return (m && m.meta && m.meta.domain) || (m && (m.tags || []).map(String).find((t) => t.startsWith('域:')) || '').slice(2) || 'other'
}
const SUBJECT_ZH_NATIVE = {
  user: '用户', assistant: '助手', project: '项目', third_party: '第三方', world: '世界', unknown: '未标注',
}
function nativeSubject(m) {
  return (m && (m.subject || (m.meta && m.meta.subject))) || (m && (m.tags || []).map(String).find((t) => t.startsWith('关于:')) || '').slice(3) || 'user'
}
function subjectChoices() {
  return ['user', 'assistant', 'project', 'third_party', 'world', 'unknown'].map((x) => ({ label: SUBJECT_ZH_NATIVE[x] || x, value: x }))
}

const EVENT_TEXT = {
  created: '新建记忆',
  updated: '更新记忆',
  state: '状态变化',
  search: '检索',
  read: '读取',
  feedback: '反馈',
  evolution: '进化',
  config: '配置',
  dream: '星梦',
}

const ui = {
  tab: 'home',
  page: 0,
  query: '',
  status: '',
  scope: '',
  openId: '',
  changeId: '',
  confirm: '',
  notice: '',
  mapSelected: '',
  mergeIds: '',
}

function cut(value, max) {
  const chars = Array.from(String(value ?? ''))
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('')
}

function errorText(error) {
  return cut(error?.message || error || '操作失败', 38)
}

function parseTags(raw) {
  if (Array.isArray(raw)) return raw.map((t) => String(t).trim()).filter(Boolean)
  return String(raw ?? '').split(/[,，、\s]+/).map((t) => t.trim()).filter(Boolean)
}

function fmtTime(value) {
  if (!value) return '—'
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return String(value)
  return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function go(patch) {
  ui.confirm = ''
  ui.notice = ''
  Object.assign(ui, patch)
  return { refresh: true }
}

function navRow(active) {
  const item = (label, tab) => ({
    label: active === tab ? `· ${label}` : label,
    action: { id: 'nav', args: { tab } },
  })
  return {
    type: 'actions',
    items: [
      item('星图', 'home'), item('星册', 'memories'),
      item('候选', 'proposals'), item('星坊', 'workshop'), item('说明', 'guide'),
    ],
  }
}

function actionsRow(items) {
  const list = items.filter(Boolean)
  if (list.length === 0) return null
  return { type: 'actions', items: list }
}

function listItem(title, subtitle, action, extra = {}) {
  return {
    title: cut(title || '（无标题）', 28),
    subtitle: cut(subtitle || '', 60),
    ...(action ? { action } : {}),
    ...extra,
  }
}

// form 的 bind 是 data.xxx；宿主可能把绑定值放在 event.value.data 里，也可能平铺在 event.value。
// 两种都认，避免“明明填了内容却提示为空”。
export function formValues(event) {
  const raw = event && event.value && typeof event.value === 'object' ? event.value : {}
  let src = raw
  if (raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)) src = raw.data
  else if (raw.value && typeof raw.value === 'object' && !Array.isArray(raw.value) && Object.keys(raw).length === 1) src = raw.value
  const out = {}
  for (const [key, value] of Object.entries(src || {})) out[key.replace(/^data\./, '')] = value
  return out
}

export function installNativePanel(ctx, service, getConfig) {
  const humanCtx = () => panelContext(getConfig(), 'user')

  const loadMemory = (id) => {
    try { return service.getMemory(String(id || '')) } catch { return null }
  }

  const memoryItems = (items) => items.map((m) => listItem(
    m.title || m.content,
    `${SUBJECT_ZH_NATIVE[nativeSubject(m)] || nativeSubject(m)} · ${DOMAIN_ZH_NATIVE[nativeDomain(m)] || nativeDomain(m)} · ${STATUS_TEXT[m.status] || m.status} · R ${Number(m.R || 0).toFixed(2)}${m.locked ? ' · 锁定' : ''}`,
    { id: 'open-memory', args: { id: m.id } },
    { trailing: m.scope },
  ))

  /* ------------------------------------------------------------ views */

  function homeView() {
    const st = service.status(humanCtx())
    const stats = st.stats || {}
    const statusCount = stats.byStatus || {}
    const pending = Number(stats.pendingProposals || 0)
    let stars = []
    try {
      stars = service.listForContext(humanCtx(), { limit: 2000, includeArchived: true })
    } catch { stars = [] }
    let map = null
    let mapError = ''
    try {
      map = ensureStarmapAsset({ assetsDir: ASSETS_DIR, memories: stars, preferredId: ui.mapSelected })
      if (map.featuredId) ui.mapSelected = map.featuredId
    } catch (e) {
      mapError = errorText(e)
    }
    const featured = map?.featuredId ? (stars.find((m) => m.id === map.featuredId) || null) : null
    const starItems = [...stars]
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
      .slice(0, 10)
      .map((m) => listItem(
        `${m.id === featured?.id ? '★ ' : ''}${m.title || m.content}`,
        `${STATUS_TEXT[m.status] || m.status} · R ${Number(m.R || 0).toFixed(2)}`,
        { id: 'select-star', args: { id: m.id } },
      ))
    return {
      v: 2,
      type: 'stack',
      title: '星枢记忆 · 快捷',
      children: [
        navRow('home'),
        {
          type: 'callout',
          text: '这是输入框上方的轻量入口：星图是快照，适合快速看重力和待办。完整星海、拖拽缩放与交互详情，请从「全部功能 → 星枢记忆 插件面板」打开。',
          tone: 'info',
        },
        map ? {
          type: 'image',
          src: map.asset,
          aspect: 480 / 720,
          alt: `记忆星图，共 ${stars.length} 颗星`,
        } : null,
        mapError ? { type: 'callout', text: `星图暂时画不出来：${mapError}`, tone: 'warn' } : null,
        stars.length === 0 ? { type: 'callout', text: '星海还空着。点「写入记忆」种下第一颗星。', tone: 'info' } : null,
        ...(featured
          ? [
              { type: 'text', text: featured.title || '（无标题）' },
              ...(featured.content ? [{ type: 'text', text: cut(featured.content, 90), tone: 'muted' }] : []),
              {
                type: 'keyValue',
                items: [
                  ['当前状态', STATUS_TEXT[featured.status] || featured.status],
                  ['衰减 R', Number(featured.R || 0).toFixed(2)],
                  ['更新', fmtTime(featured.updatedAt)],
                ],
              },
            ]
          : []),
        actionsRow([
          { label: '候选记忆', action: 'open-proposals', icon: 'todo' },
          ...(featured ? [{ label: '看这条', action: { id: 'open-memory', args: { id: featured.id } }, icon: 'book' }] : []),
          { label: '换一颗', action: 'next-star', icon: 'sparkle' },
          { label: '写入记忆', action: 'open-write', icon: 'add' },
          { label: '星坊/拾星', action: 'open-workshop', icon: 'sparkle' },
        ]),
        ...(stars.length > 1
          ? [
              { type: 'text', text: '点亮的星点（点一下让它在图中高亮）：', tone: 'muted' },
              { type: 'list', items: starItems },
            ]
          : []),
        ...(ui.notice ? [{ type: 'callout', text: cut(ui.notice, 200), tone: 'info' }] : []),
        {
          type: 'row',
          children: [
            { type: 'metric', label: '记忆总数', value: String(stats.total ?? 0) },
            { type: 'metric', label: '活跃', value: String(statusCount.active ?? 0), tone: 'good' },
            
          ],
        },
        {
          type: 'keyValue',
          items: [
            ['候选', String(statusCount.candidate ?? 0)],
            ['过时', String(statusCount.stale ?? 0)],
            ['已归档', String(statusCount.archived ?? 0)],
            ['默认作用域', st.defaultScope || '—'],
          ],
        },
        {
          type: 'callout',
          text: '模型写入会先进候选，需要人类确认；锁定红线写入即生效。',
          tone: 'info',
        },
      ].filter(Boolean),
    }
  }

  function memoriesView() {
    let items = []
    let error = ''
    try {
      items = service.listForContext(humanCtx(), {
        query: ui.query || undefined,
        status: ui.status || undefined,
        scope: ui.scope || undefined,
        limit: 2000,
        includeArchived: true,
      })
    } catch (e) {
      error = errorText(e)
    }
    const pageSize = 20
    const total = items.length
    const pages = Math.max(1, Math.ceil(total / pageSize))
    const page = Math.min(ui.page, pages - 1)
    const shown = items.slice(page * pageSize, (page + 1) * pageSize)
    const currentScope = workspaceScopeFor(getConfig())
    const activeFilter = ui.query || ui.status || ui.scope
    return {
      v: 2,
      type: 'stack',
      title: '星册',
      children: [
        navRow('memories'),
        {
          type: 'form',
          submit: 'search',
          submitLabel: '搜索 / 筛选',
          children: [
            {
              type: 'textField',
              label: '关键词',
              bind: 'data.query',
              value: ui.query,
              placeholder: '标题、内容或标签',
            },
            {
              type: 'select',
              label: '状态',
              bind: 'data.status',
              value: ui.status || 'all',
              options: [
                { label: '全部', value: 'all' },
                { label: '活跃', value: 'active' },
                { label: '候选', value: 'candidate' },
                { label: '过时', value: 'stale' },
                { label: '已归档', value: 'archived' },
              ],
            },
            {
              type: 'select',
              label: '作用域',
              bind: 'data.scope',
              value: ui.scope || 'all',
              options: [
                { label: '全部可见', value: 'all' },
                { label: '全局', value: 'global' },
                { label: '当前工作区', value: currentScope },
              ],
            },
          ],
        },
        actionsRow([
          { label: '写一条', action: 'open-write', icon: 'add' },
          page > 0 ? { label: '上一页', action: 'page-prev' } : null,
          page < pages - 1 ? { label: '下一页', action: 'page-next' } : null,
          { label: '回星图', action: 'back-home' },
        ]),
        error
          ? { type: 'callout', text: `读取失败：${error}`, tone: 'bad' }
          : total === 0
            ? { type: 'callout', text: activeFilter ? '没有符合条件的记忆。换个筛选再试。' : '还没有记忆。点「写一条」开始记录。', tone: 'info' }
            : {
                type: 'text',
                text: `共 ${total} 条 · 第 ${page + 1}/${pages} 页${activeFilter ? ' · 已筛选' : ''}`,
                tone: 'muted',
              },
        ...(shown.length ? [{ type: 'list', items: memoryItems(shown) }] : []),
      ].filter(Boolean),
    }
  }

  function writeView() {
    const currentScope = workspaceScopeFor(getConfig())
    return {
      v: 2,
      type: 'stack',
      title: '写入记忆',
      children: [
        {
          type: 'callout',
          text: '人类写入直接生效。锁定红线不参与自动衰减和星梦。',
          tone: 'info',
        },
        {
          type: 'form',
          submit: 'save-memory',
          submitLabel: '写入星册',
          children: [
            { type: 'textField', label: '标题', bind: 'data.title', value: '', placeholder: '一句话概括' },
            { type: 'textField', label: '内容', bind: 'data.content', value: '', multiline: true, maxLength: 2000 },
            {
              type: 'select',
              label: '作用域',
              bind: 'data.scope',
              value: currentScope,
              options: [
                { label: '当前工作区', value: currentScope },
                { label: '全局', value: 'global' },
              ],
            },
            {
              type: 'select',
              label: '记忆主体',
              bind: 'data.subject',
              value: 'user',
              options: subjectChoices(),
            },
            { type: 'textField', label: '标签', bind: 'data.tags', value: '', placeholder: '用逗号隔开' },
          ],
        },
        actionsRow([{ label: '返回', action: 'back-home' }]),
      ].filter(Boolean),
    }
  }

  function memoryView() {
    const m = loadMemory(ui.openId)
    if (!m) {
      return {
        v: 2,
        type: 'stack',
        title: '记忆详情',
        children: [
          { type: 'callout', text: '这条记忆找不到了，可能已被墓碑化（可从快照恢复）。', tone: 'warn' },
          actionsRow([{ label: '返回星册', action: 'back-memories' }]),
        ].filter(Boolean),
      }
    }
    const canEdit = !m.locked && m.status !== 'archived' && m.status !== 'tombstoned'
    const content = cut(m.content || '', 1200)
    const cap = m.meta?.autoCapture
    const pickMeta = m.meta?.pick
    const stateActions = []
    if (m.status === 'candidate' || m.status === 'stale') {
      stateActions.push({ label: '确认有效', action: 'confirm-memory', icon: 'check' })
    } else if (m.status === 'active') {
      stateActions.push({ label: '确认有效', action: 'confirm-memory', icon: 'check' })
      stateActions.push({ label: '标记过时', action: 'stale-memory', icon: 'warning' })
    } else if (m.status === 'archived') {
      stateActions.push({ label: '恢复', action: 'restore-memory', icon: 'refresh' })
    }
    if (m.status === 'candidate' || m.status === 'active' || m.status === 'stale') {
      stateActions.push({ label: '归档', action: 'archive-memory', icon: 'archive' })
    }
    if (canEdit) stateActions.push({ label: '修改', action: 'edit-memory', icon: 'edit' })

    const lockActions = []
    if (m.status !== 'tombstoned') {
      if (m.locked) lockActions.push({ label: '解锁', action: 'unlock-memory', icon: 'pin' })
      else lockActions.push({ label: '锁定', action: 'lock-memory', icon: 'pin' })
    }
    if (m.status !== 'tombstoned') {
      const armed = ui.confirm === `tombstone:${m.id}`
      lockActions.push({
        label: armed ? '再点一次，墓碑化' : '墓碑化',
        action: 'tombstone-memory',
        icon: 'delete',
      })
    }

    return {
      v: 2,
      type: 'stack',
      title: '记忆详情',
      children: [
        navRow('memories'),
        ...(ui.notice ? [{ type: 'callout', text: cut(ui.notice, 200), tone: 'good' }] : []),
        { type: 'text', text: m.title || '（无标题）' },
        ...(content ? [{ type: 'text', text: content }] : []),
        {
          type: 'keyValue',
          items: [
            ['记忆主体', SUBJECT_ZH_NATIVE[nativeSubject(m)] || nativeSubject(m)],
            ['记忆域', DOMAIN_ZH_NATIVE[nativeDomain(m)] || nativeDomain(m)],
            ['状态', STATUS_TEXT[m.status] || m.status],
            ['作用域', m.scope],
            ['置信', String(m.confidence)],
            ['强化次数', String(m.verifiedCount)],
            ['被参考', `${m.hits} 次`],
            ['衰减 R', String(m.R)],
            ['锁定', m.locked ? '是' : '否'],
            ['标签', (m.tags || []).join(' / ') || '无'],
            ['来源', m.source || '—'],
            ['更新', fmtTime(m.updatedAt)],
          ],
        },
        ...(cap
          ? [{
              type: 'callout',
              text: `自动记录 · ${cap.kindZh || cap.kind || '分类'}｜为什么记：${cap.why || '—'}｜怎么用：${cap.how || '—'}｜证据：${Array.isArray(cap.evidence) ? cap.evidence.join(' / ') : (cap.evidence || '—')}${cap.sessionId ? `（会话 ${cap.sessionId} · 第 ${cap.turn || 0} 轮）` : ''}`,
              tone: 'info',
            }]
          : []),
        ...(pickMeta
          ? [{
              type: 'callout',
              text: `拾星 · ${pickMeta.kind || '分类'}｜为什么记：${pickMeta.why || '—'}｜怎么用：${pickMeta.how || '—'}｜证据：${Array.isArray(pickMeta.evidence) ? pickMeta.evidence.join(' / ') : (pickMeta.evidence || '—')}｜来源 ${pickMeta.sourceSession || (Array.isArray(pickMeta.sourceSessions) ? pickMeta.sourceSessions.join(',') : '—')} · ${pickMeta.day || '—'}`,
              tone: 'info',
            }]
          : []),
        ...(ui.confirm === `tombstone:${m.id}`
          ? [{ type: 'callout', text: '再点一次将墓碑化（先存快照，可从快照恢复；仅从受控库移除，不覆盖会话日志/外部备份）。先归档则随时可恢复。', tone: 'warn' }]
          : []),
        actionsRow(stateActions),
        actionsRow(lockActions),
        actionsRow([{ label: '返回星册', action: 'back-memories' }, { label: '回星图', action: 'back-home' }]),
      ].filter(Boolean),
    }
  }

  function editView() {
    const m = loadMemory(ui.openId)
    if (!m) {
      return {
        v: 2,
        type: 'stack',
        title: '修改记忆',
        children: [
          { type: 'callout', text: '这条记忆找不到了。', tone: 'warn' },
          actionsRow([{ label: '返回星册', action: 'back-memories' }]),
        ].filter(Boolean),
      }
    }
    return {
      v: 2,
      type: 'stack',
      title: '修改记忆',
      children: [
        {
          type: 'form',
          submit: 'save-edit',
          submitLabel: '保存修改',
          children: [
            { type: 'textField', label: '标题', bind: 'data.title', value: m.title || '', maxLength: 200 },
            { type: 'textField', label: '内容', bind: 'data.content', value: m.content || '', multiline: true, maxLength: 2000 },
            {
              type: 'select',
              label: '记忆主体',
              bind: 'data.subject',
              value: nativeSubject(m),
              options: subjectChoices(),
            },
            { type: 'textField', label: '标签', bind: 'data.tags', value: (m.tags || []).join(', '), placeholder: '用逗号隔开' },
          ],
        },
        actionsRow([
          { label: '不修改', action: 'cancel-edit' },
          { label: '返回星册', action: 'back-memories' },
        ]),
      ].filter(Boolean),
    }
  }

  function proposalsView() {
    // 提案机制已移除：这里只显示候选记忆
    const items = service.listMemories({ status: 'candidate', limit: 40 })
    const rows = items.length
      ? items.map((m) => [textCard(m)]).flat()
      : [callout('没有待确认的候选记忆。', 'good')]
    return {
      title: '候选记忆',
      sections: [
        navRow('候选'),
        { type: 'text', text: '提案机制已移除；冲突裁决、合并与降级由引擎直接完成并留审计。', tone: 'muted' },
        ...rows,
      ],
    }
  }


  function workshopView() {
    const st = service.status(humanCtx())
    const cap = getConfig().capture || {}
    let vaultInfo = null
    try { vaultInfo = service.vault?.status?.() || null } catch { vaultInfo = null }
    let pickInfo = null
    try { pickInfo = service.pick?.status?.() || null } catch { pickInfo = null }
    return {
      v: 2,
      type: 'stack',
      title: '星坊',
      children: [
        navRow('workshop'),
        ...(ui.notice ? [{ type: 'callout', text: cut(ui.notice, 260), tone: 'info' }] : []),
        {
          type: 'keyValue',
          items: [
            ['整理引擎', '星梦直接整理 · 无提案/审批/自进化'],
            ['自动记录', cap.enabled ? `开（${cap.provider || '会话主模型'} · 语义判断）` : '关'],
            ['档案同步', vaultInfo?.enabled ? cut(vaultInfo.dir || '—', 30) : '关'],
            ['拾星', pickInfo?.running ? `运行中 · ${cut(pickInfo.task?.currentDay || '', 12)}` : '空闲'],
          ],
        },
        {
          type: 'callout',
          text: '星梦直接合并近似重复、降级低价值记忆，并留审计可回滚；无提案、无人审。',
          tone: 'info',
        },
        actionsRow([
          { label: '直接整理', action: 'dream-propose', icon: 'sparkle' },
          { label: '回星图', action: 'back-home' },
        ]),
        actionsRow([
          { label: cap.enabled ? '关闭自动记录' : '开启自动记录', action: 'toggle-capture', icon: 'write' },
          { label: '刷新', action: 'refresh' },
          { label: '审计记录', action: 'open-audit', icon: 'history' },
          { label: '星历', action: 'open-events', icon: 'clock' },
        ]),
        actionsRow([
          { label: '拾星最近会话', action: 'pick-latest', icon: 'sparkle' },
          { label: '停止拾星', action: 'pick-stop', icon: 'stop' },
          { label: '同步档案', action: 'sync-vault', icon: 'refresh' },
          { label: '拾星记录', action: 'open-pick-workers', icon: 'history' },
          { label: '合并整理', action: 'open-pick-merge', icon: 'link' },
          { label: '记忆体检', action: 'doctor', icon: 'check' },
          { label: '清理维护', action: 'housekeeping', icon: 'refresh' },
        ]),
        {
          type: 'callout',
          text: '自动记录由模型语义判断值得记的内容：高置信直接生效，低置信进候选；无每日配额，连续失败会熔断。',
          tone: 'info',
        },
      ].filter(Boolean),
    }
  }

  function eventsView() {
    const st = service.status(humanCtx())
    const visible = st.visibleScopes || []
    const events = service.listEvents({ limit: 200, order: 'desc' })
      .filter((e) => !e.scope || !visible.length || visible.includes(e.scope))
      .slice(0, 30)
    return {
      v: 2,
      type: 'stack',
      title: '星历',
      children: [
        ...(events.length
          ? [{
              type: 'list',
              items: events.map((e) => {
                const mem = e.memoryId ? loadMemory(e.memoryId) : null
                const title = `${EVENT_TEXT[e.type] || e.type}${mem ? ` · ${mem.title || mem.content}` : ''}`
                const sub = `${fmtTime(e.time)} · ${e.scope || '全局'}`
                return listItem(
                  title,
                  sub,
                  e.memoryId && mem ? { id: 'open-memory', args: { id: e.memoryId } } : null,
                )
              }),
            }]
          : [{ type: 'callout', text: '还没有事件记录。', tone: 'info' }]),
        actionsRow([
          { label: '刷新', action: 'refresh' },
          { label: '返回星坊', action: 'open-workshop' },
        ]),
      ].filter(Boolean),
    }
  }

  function auditView() {
    let changes = []
    let error = ''
    try {
      changes = service.listEvolutionChanges({ limit: 30, order: 'desc' })
    } catch (e) {
      error = errorText(e)
    }
    return {
      v: 2,
      type: 'stack',
      title: '审计记录',
      children: [
        error
          ? { type: 'callout', text: `读取失败：${error}`, tone: 'bad' }
          : changes.length === 0
            ? { type: 'callout', text: '还没有自动变更记录。', tone: 'info' }
            : {
                type: 'list',
                items: changes.map((c) => listItem(
                  c.description || c.rule || c.type,
                  `${fmtTime(c.time)} · ${c.type} · ${c.status}${c.rolledBackAt ? ' · 已回滚' : ''}`,
                  { id: 'open-change', args: { id: c.id } },
                )),
              },
        actionsRow([
          { label: '刷新', action: 'refresh' },
          { label: '返回星坊', action: 'open-workshop' },
        ]),
      ].filter(Boolean),
    }
  }

  function changeView() {
    let change = null
    try {
      change = service.listEvolutionChanges({ limit: 1000, order: 'desc' }).find((c) => c.id === ui.changeId) || null
    } catch { change = null }
    if (!change) {
      return {
        v: 2,
        type: 'stack',
        title: '变更详情',
        children: [
          { type: 'callout', text: '这条变更记录找不到了。', tone: 'warn' },
          actionsRow([{ label: '返回审计', action: 'open-audit' }]),
        ].filter(Boolean),
      }
    }
    const rolledBack = Boolean(change.rolledBackAt) || change.status === 'rolled-back'
    const armed = ui.confirm === `rollback:${change.id}`
    return {
      v: 2,
      type: 'stack',
      title: '变更详情',
      children: [
        ...(rolledBack
          ? [{ type: 'callout', text: `这条变更已回滚（${fmtTime(change.rolledBackAt)}）。`, tone: 'good' }]
          : []),
        { type: 'text', text: change.description || change.rule || change.type },
        {
          type: 'keyValue',
          items: [
            ['类型', change.type],
            ['状态', rolledBack ? '已回滚' : change.status],
            ['规则', change.rule || '—'],
            ['作用域', change.scope || '—'],
            ['时间', fmtTime(change.time)],
            ['涉及记忆', String(change.memoryIds?.length || 0)],
          ],
        },
        ...(change.beforeState && Object.keys(change.beforeState).length
          ? [{ type: 'text', text: `变更前：${cut(JSON.stringify(change.beforeState), 400)}`, tone: 'muted' }]
          : []),
        ...(change.afterState && Object.keys(change.afterState).length
          ? [{ type: 'text', text: `变更后：${cut(JSON.stringify(change.afterState), 400)}`, tone: 'muted' }]
          : []),
        ...(armed ? [{ type: 'callout', text: '再点一次将回滚这条自动变更。', tone: 'warn' }] : []),
        actionsRow([
          ...(rolledBack ? [] : [{ label: armed ? '再点一次，回滚' : '回滚这条变更', action: 'rollback-change', icon: 'refresh' }]),
          { label: '返回审计', action: 'open-audit' },
        ]),
      ].filter(Boolean),
    }
  }

  function pickWorkersView() {
    let workers = []
    try { workers = service.pick?.listWorkers?.() || [] } catch { workers = [] }
    return {
      v: 2,
      type: 'stack',
      title: '拾星记录',
      children: [
        navRow('workshop'),
        ...(workers.length
          ? [{
              type: 'list',
              items: workers.slice(0, 30).map((w) => listItem(
                w.title || w.id,
                `${w.status || 'running'} · ${w.kind || 'day'} · ${w.day || ''} · 候选 ${w.captured || 0} · ${w.model || ''}`,
              )),
            }]
          : [{ type: 'callout', text: '还没有拾星工作会话记录。', tone: 'info' }]),
        actionsRow([
          { label: '合并整理', action: 'open-pick-merge', icon: 'link' },
          { label: '返回星坊', action: 'open-workshop' },
        ]),
      ].filter(Boolean),
    }
  }

  function pickMergeView() {
    return {
      v: 2,
      type: 'stack',
      title: '跨会话合并',
      children: [
        navRow('workshop'),
        {
          type: 'callout',
          text: '填写至少两个会话 ID，用逗号隔开。插件会另开工作会话，把已有日记/档案整理成候选记忆。',
          tone: 'info',
        },
        {
          type: 'form',
          submit: 'do-pick-merge',
          submitLabel: '开始合并',
          children: [
            {
              type: 'textField',
              label: '会话 ID',
              bind: 'data.mergeIds',
              value: ui.mergeIds,
              placeholder: 'session-a,session-b',
            },
          ],
        },
        actionsRow([{ label: '返回星坊', action: 'open-workshop' }]),
      ].filter(Boolean),
    }
  }

  function guideView() {
    return {
      v: 2,
      type: 'stack',
      title: '使用说明',
      children: [
        navRow('guide'),
        {
          type: 'callout',
          text: '这里是 App 原生快捷面板：适合快速处理。完整的交互星海、时间轴、审计和全部配置，请到「全部功能 → 星枢记忆 插件面板 → 指南」。',
          tone: 'info',
        },
        {
          type: 'list',
          items: [
            listItem('星图', '星图 PNG 快照；换一颗切换高亮星；看这条打开选中记忆'),
            listItem('星册', '搜索、写入、确认、归档、锁定、升降级每条记忆'),
            listItem('候选', '自动记录和拾星产生的候选记忆'),
            listItem('星坊', '自动记录、拾星最近会话、合并整理、档案同步、体检、清理'),
          ],
        },
        {
          type: 'callout',
          text: '证据只在面板审核时可见；模型工具读取记忆时绝不会返回证据。自动来源没有证据会被跳过或提示。',
          tone: 'warn',
        },
        {
          type: 'callout',
          text: '自动记录默认只记强信号（记住/纠正/规矩/决定/事实），不记普通聊天、不记助手回复；写入的是候选，不直接生效。',
          tone: 'info',
        },
        {
          type: 'callout',
          text: '拾星会另开工作会话，把某天历史对话整理成候选记忆；模型优先用星坊选择的，其次是源会话最近用的，最后是默认模型。',
          tone: 'info',
        },
        actionsRow([
          { label: '回星图', action: 'back-home' },
          { label: '去星坊', action: 'open-workshop' },
        ]),
      ].filter(Boolean),
    }
  }

  function route() {
    switch (ui.tab) {
      case 'guide': return guideView()
      case 'memories': return memoriesView()
      case 'write': return writeView()
      case 'memory': return memoryView()
      case 'edit': return editView()
      case 'proposals': return proposalsView()
      case 'workshop': return workshopView()
      case 'pickworkers': return pickWorkersView()
      case 'pickmerge': return pickMergeView()
      case 'events': return eventsView()
      case 'audit': return auditView()
      case 'change': return changeView()
      default: return homeView()
    }
  }

  /* ------------------------------------------------------------ actions */

  const memoryAction = (action, event, toastText, payload = {}) => {
    const id = String(event?.value?.id || ui.openId || '')
    if (!id) return { toast: '记忆 id 丢失，请返回重试' }
    try {
      service.humanAction(action, id, payload, humanCtx())
      return { toast: toastText, refresh: true }
    } catch (e) {
      return { toast: errorText(e) }
    }
  }

  const panel = {
    view: () => {
      try {
        return route()
      } catch (e) {
        return {
          v: 2,
          type: 'stack',
          title: '星枢记忆',
          children: [
            { type: 'callout', text: `这一页画不出来：${errorText(e)}`, tone: 'bad' },
            actionsRow([{ label: '回星图', action: 'back-home' }]),
          ].filter(Boolean),
        }
      }
    },
    actions: {
      'nav': (scope, event) => go({
        tab: String(event?.value?.tab || 'home'),
        page: 0,
        openId: '',
              changeId: '',
      }),
      'back-home': () => go({ tab: 'home', openId: '' }),
      'back-memories': () => go({ tab: 'memories', openId: '' }),
      'open-memories': () => go({ tab: 'memories', openId: '' }),
      'open-write': () => go({ tab: 'write', openId: '' }),
      'open-proposals': () => go({ tab: 'proposals' }),
      'open-workshop': () => go({ tab: 'workshop' }),
      'open-events': () => go({ tab: 'events' }),
      'open-audit': () => go({ tab: 'audit' }),
      'refresh': () => ({ refresh: true }),
      'search': (scope, event) => {
        const v = formValues(event)
        const status = String(v.status ?? 'all')
        const scopeValue = String(v.scope ?? 'all')
        ui.query = String(v.query ?? '').trim()
        ui.status = ['active', 'candidate', 'stale', 'archived'].includes(status) ? status : ''
        ui.scope = scopeValue === 'all' ? '' : scopeValue
        ui.page = 0
        return { refresh: true }
      },
      'page-prev': () => {
        ui.page = Math.max(0, ui.page - 1)
        return { refresh: true }
      },
      'page-next': () => {
        ui.page += 1
        return { refresh: true }
      },
      'select-star': (scope, event) => {
        ui.mapSelected = String(event?.value?.id || '')
        ui.notice = ''
        return { refresh: true }
      },
      'next-star': () => {
        try {
          const list = service.listForContext(humanCtx(), { limit: 2000, includeArchived: true })
          const sorted = [...list].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
          if (sorted.length === 0) return { toast: '还没有可换的星点' }
          const at = sorted.findIndex((m) => m.id === ui.mapSelected)
          ui.mapSelected = sorted[(at + 1 + sorted.length) % sorted.length].id
          return { refresh: true }
        } catch (e) {
          return { toast: errorText(e) }
        }
      },
      'open-memory': (scope, event) => go({
        tab: 'memory',
        openId: String(event?.value?.id || ''),
      }),
      'save-memory': async (scope, event) => {
        const v = formValues(event)
        const title = String(v.title ?? '').trim()
        const content = String(v.content ?? '').trim()
        if (!title && !content) return { toast: '标题和内容至少写一项' }
        try {
          const result = await service.remember({
            title,
            content,
            scope: String(v.scope || workspaceScopeFor(getConfig())),
            tags: parseTags(v.tags),
            subject: v.subject || 'user',
            source: 'user',
          }, humanCtx())
          if (result.duplicate) return { toast: '已有相同记忆，没有重复写入' }
          return { toast: '已写入星册', ...go({ tab: 'memory', openId: result.memory.id }) }
        } catch (e) {
          return { toast: errorText(e) }
        }
      },
      'confirm-memory': (scope, event) => memoryAction('confirm', event, '已确认有效'),
      'activate-memory': (scope, event) => memoryAction('activate', event, '已恢复活跃'),
      'archive-memory': (scope, event) => memoryAction('archive', event, '已归档，可随时恢复', { reason: '面板归档' }),
      'restore-memory': (scope, event) => memoryAction('restore', event, '已恢复'),
      'stale-memory': (scope, event) => memoryAction('stale', event, '已标记过时', { reason: '面板标记过时' }),
      'lock-memory': (scope, event) => memoryAction('lock', event, '已锁定'),
      'unlock-memory': (scope, event) => memoryAction('unlock', event, '已解锁'),
      'edit-memory': () => go({ tab: 'edit', confirm: '' }),
      'cancel-edit': () => go({ tab: 'memory' }),
      'save-edit': async (scope, event) => {
        const v = formValues(event)
        const title = String(v.title ?? '').trim()
        const content = String(v.content ?? '').trim()
        if (!title && !content) return { toast: '标题和内容至少写一项' }
        try {
          service.humanAction('revise', ui.openId, {
            title,
            content,
            tags: parseTags(v.tags),
            subject: v.subject || 'user',
          }, humanCtx())
          return { toast: '已保存修改', ...go({ tab: 'memory' }) }
        } catch (e) {
          return { toast: errorText(e) }
        }
      },
      'tombstone-memory': () => {
        const id = ui.openId
        if (!id) return { toast: '记忆 id 丢失，请返回重试' }
        if (ui.confirm !== `tombstone:${id}`) {
          ui.confirm = `tombstone:${id}`
          return { refresh: true }
        }
        try {
          service.humanAction('tombstone', id, { reason: '面板墓碑化' }, humanCtx())
          return { toast: '已墓碑化（可从快照恢复）', ...go({ tab: 'memories', openId: '' }) }
        } catch (e) {
          ui.confirm = ''
          return { toast: errorText(e), refresh: true }
        }
      },
      'dream-propose': () => {
        try {
          const result = service.dream({ action: 'propose' }, humanCtx())
          const created = Number(result?.dream?.created || 0)
          ui.notice = `星梦直接整理 ${created} 项。`
          return { toast: created ? `整理 ${created} 项` : '没有需要处理的重复或过期项', refresh: true }
        } catch (e) {
          return { toast: errorText(e) }
        }
      },
      'housekeeping': () => {
        try {
          const r = service.housekeeping({ force: true })
          ui.notice = `清理完成：证据压缩 ${r.evidenceCompacted || 0} · 候选 stale ${r.candidatesStaled || 0} · 归档 ${r.candidatesArchived || 0} · 审计裁剪 ${r.auditDeleted || 0}`
          return { toast: '清理维护完成', refresh: true }
        } catch (e) {
          return { toast: errorText(e) }
        }
      },
      'doctor': () => {
        try {
          const d = service.memoryDoctor()
          const issues = (d.issues || []).slice(0, 3).map((i) => `${i.message} ${i.count}`).join('；') || '暂未发现明显问题'
          ui.notice = `体检：共 ${d.total} 条 · 事件 ${d.volume?.events || 0} · 证据缺失 ${d.noEvidence || 0} · 孤星 ${d.orphan || 0} · 冲突 ${d.conflicts || 0} · 召回未使用 ${d.recall?.recalledNeverUsed || 0} · 曝光/近 7 天使用/奖励生效 ${d.recall?.exposedCount || 0}/${d.recall?.usedRecently || 0}/${d.recall?.bonusActive || 0}；${issues}`
          return { toast: '记忆体检完成', refresh: true }
        } catch (e) {
          return { toast: errorText(e) }
        }
      },
      'open-pick-workers': () => go({ tab: 'pickworkers' }),
      'open-pick-merge': () => go({ tab: 'pickmerge' }),
      'do-pick-merge': async (scope, event) => {
        const ids = String(formValues(event).mergeIds || '').trim()
        if (!ids) return { toast: '请填写至少两个会话 ID' }
        try {
          if (!service.pick) return { toast: '拾星服务不可用' }
          await service.pick.mergeSessions({ sessionIds: ids })
          ui.notice = '跨会话合并已开始，结果会进入候选记忆。'
          return { toast: '合并已开始', ...go({ tab: 'pickworkers' }) }
        } catch (e) {
          return { toast: errorText(e) }
        }
      },
      'pick-latest': async () => {
        try {
          if (!service.pick) return { toast: '拾星服务不可用' }
          await service.pick.startLatest({ mode: 'full' })
          ui.notice = '拾星已开始：会另开工作会话按天整理，结果进入候选记忆。'
          return { toast: '拾星已开始', refresh: true }
        } catch (e) {
          return { toast: errorText(e) }
        }
      },
      'pick-stop': () => {
        try {
          service.pick?.stop?.()
          ui.notice = '已请求停止拾星；当前这一批结束后停止。'
          return { toast: '已请求停止拾星', refresh: true }
        } catch (e) {
          return { toast: errorText(e) }
        }
      },
      'sync-vault': async () => {
        try {
          if (!service.vault) return { toast: '档案同步不可用' }
          const r = await service.vault.sync()
          ui.notice = r?.lastError ? `同步完成但有错误：${r.lastError}` : '档案已同步。'
          return { toast: r?.lastError ? '同步有错误' : '档案已同步', refresh: true }
        } catch (e) {
          return { toast: errorText(e) }
        }
      },
      'toggle-capture': () => {
        try {
          const current = getConfig().capture || {}
          const enabled = !current.enabled
          service.updateConfig({ capture: { ...current, enabled } })
          ui.notice = enabled
            ? '自动记录已开启：由模型语义判断，高置信直接生效；可在星坊随时关闭。'
            : '自动记录已关闭。'
          return { toast: enabled ? '已开启自动记录' : '已关闭自动记录', refresh: true }
        } catch (e) {
          return { toast: errorText(e) }
        }
      },
      'open-change': (scope, event) => go({
        tab: 'change',
        changeId: String(event?.value?.id || ''),
      }),
      'rollback-change': () => {
        const id = ui.changeId
        if (!id) return { toast: '变更 id 丢失，请返回重试' }
        if (ui.confirm !== `rollback:${id}`) {
          ui.confirm = `rollback:${id}`
          return { refresh: true }
        }
        try {
          service.rollbackChange(id, { actor: 'human' })
          return { toast: '已回滚这条变更', ...go({ tab: 'audit' }) }
        } catch (e) {
          ui.confirm = ''
          return { toast: errorText(e), refresh: true }
        }
      },
    },
  }

  return ctx.dshGo.panel('xingshu', panel)
}
