// 记忆域：把家庭、工作、健康等生活场景分开，避免互相污染召回。
export const DOMAINS = Object.freeze([
  'global', 'self', 'family', 'work', 'social', 'health', 'finance', 'reference', 'other',
])

export const DOMAIN_ZH = Object.freeze({
  global: '通用',
  self: '自我',
  family: '家庭',
  work: '工作',
  social: '社交',
  health: '健康',
  finance: '财务',
  reference: '资料',
  other: '未分类',
})

export const SENSITIVE_DOMAINS = Object.freeze(['health', 'finance', 'family', 'social'])

export const DOMAIN_TAG = (domain) => `域:${domain}`

export function normalizeDomain(value, fallback = 'other') {
  const d = String(value ?? '').trim().toLowerCase()
  return DOMAINS.includes(d) ? d : fallback
}

export function normalizeSensitivity(value, fallback = 'normal') {
  const s = String(value ?? '').trim().toLowerCase()
  return ['normal', 'private', 'sensitive'].includes(s) ? s : fallback
}

export function sensitivityForDomain(domain, sensitivity) {
  if (['normal', 'private', 'sensitive'].includes(String(sensitivity || ''))) return sensitivity
  return SENSITIVE_DOMAINS.includes(domain) ? 'sensitive' : 'normal'
}

export function memoryDomain(memory) {
  const meta = memory?.meta || {}
  if (meta.domain) return normalizeDomain(meta.domain, 'other')
  const tag = (memory?.tags || []).map(String).find((t) => t.startsWith('域:'))
  return tag ? normalizeDomain(tag.slice(2), 'other') : 'other'
}

export function memorySensitivity(memory) {
  const meta = memory?.meta || {}
  if (meta.sensitivity) return normalizeSensitivity(meta.sensitivity)
  return sensitivityForDomain(memoryDomain(memory))
}

const RULES = [
  { domain: 'health', re: /医生|看病|吃药|服药|用药|体检|检查报告|检查结果|做检查|复查|疼|痛|睡眠|失眠|身体|症状|康复|腰|膝盖|血压|血糖|心率/ },
  { domain: 'finance', re: /工资|收入|账单|账户|余额|转账|支付|银行卡|信用卡|基金|股票|房租|水电费|报销/ },
  { domain: 'family', re: /妈妈|爸爸|母亲|父亲|家里|家人|孩子|儿子|女儿|老婆|老公|妻子|丈夫|亲戚|外公|外婆|爷爷|奶奶|她住|家庭/ },
  { domain: 'work', re: /项目|任务|会议|上线|部署|代码|提交|测试|需求|评审|客户|团队|同事|工作|bug|产品|设计稿|排期/ },
  { domain: 'social', re: /朋友|同学|同事聚会|微信|聊天群|群聊|约饭|社交/ },
  { domain: 'reference', re: /https?:\/\/|www\.|\.md\b|\.json\b|\.yaml\b|路径|文档|链接|仓库|文件在/ },
  { domain: 'self', re: /我叫|我是|我喜欢|我讨厌|我习惯|我的偏好|我擅长|我一般/ },
]

export function inferDomain(text) {
  const s = String(text || '')
  for (const rule of RULES) if (rule.re.test(s)) return rule.domain
  return 'other'
}

export function domainVisible(memory, { domain, includeSensitive = false } = {}) {
  const d = memoryDomain(memory)
  if (domain) {
    const requested = normalizeDomain(domain, 'other')
    if (requested === 'global') return d === 'global'
    // 显式指定某域时，即使用户标记该域敏感，也允许检索该域；这是人的明确选择。
    return d === requested || d === 'global'
  }
  if (!includeSensitive && SENSITIVE_DOMAINS.includes(d) && d !== 'global') return false
  return true
}

/**
 * 统一可见性判断（§4.5 / T09）：把「能不能访问」放在「是否相关」之前。
 * 搜索、按 ID 读、骨架、动态注入、列表共用此判断。
 * includeSensitive 仅表达查询意图，不单独授权——只有人类上下文（human=true）凭它解锁敏感域；
 * 模型传 includeSensitive=true 不能读到敏感域。显式 domain 查询视为用户明确意图，予以保留。
 */
export function memoryVisible(memory, { domain, includeSensitive = false, human = false } = {}) {
  return domainVisible(memory, { domain, includeSensitive: human === true && includeSensitive === true })
}
