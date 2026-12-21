// 记忆主体：记忆是我的，但每条记忆必须说清楚“这条是关于谁的”。
// 避免把用户的原话「我叫庄晓佳」误当成助手自己的身份。
export const SUBJECTS = Object.freeze(['user', 'assistant', 'project', 'third_party', 'world', 'unknown'])

export const SUBJECT_ZH = Object.freeze({
  user: '用户',
  assistant: '助手',
  project: '项目',
  third_party: '第三方',
  world: '世界',
  unknown: '未标注',
})

export const SUBJECT_TAG = (subject) => `关于:${subject}`

export function normalizeSubject(value, fallback = 'user') {
  const s = String(value ?? '').trim().toLowerCase()
  return SUBJECTS.includes(s) ? s : fallback
}

export function memorySubject(memory) {
  const meta = memory?.meta || {}
  if (meta.subject) return normalizeSubject(meta.subject, 'user')
  const tag = (memory?.tags || []).map(String).find((t) => t.startsWith('关于:'))
  if (tag) return normalizeSubject(tag.slice(3), 'user')
  return 'user'
}

/**
 * 把第一人称事实改写成第三人称。
 * 仅用于“用户/助手”主体；证据仍保留原话，不改写。
 * 注意不要改写“我们”“自我”这类词。
 */
export function canonicalFact(text, subject = 'user') {
  const s = String(text ?? '')
  if (subject === 'user') return s.replace(/(?<![自忘])我(?!们)/g, '用户')
  if (subject === 'assistant') return s.replace(/(?<![自忘])我(?!们)/g, '助手')
  return s
}
