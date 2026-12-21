import test from 'node:test'
import assert from 'node:assert/strict'
import { describeDegenerate, isDegenerate, parseCaptureFacts } from '../src/plugin/capture-judge.js'

test('describeDegenerate catches whitespace / repeat / truncation, keeps valid JSON', () => {
  assert.equal(describeDegenerate('').degenerate, true)
  assert.equal(describeDegenerate('    \n\n\n').reason, 'whitespace')
  assert.equal(describeDegenerate('样'.repeat(30)).reason, 'repeat')
  assert.equal(describeDegenerate('compro').reason, 'too-short')
  assert.equal(describeDegenerate('[{"content":"用户住在杭州"}]').degenerate, false)
  assert.equal(isDegenerate('[]'), false)
})

test('parseCaptureFacts keeps Claude-style semantic type', () => {
  const facts = parseCaptureFacts(JSON.stringify([
    { type: 'feedback', content: '用户要求以后都用短句回答' },
    { type: 'reference', content: '用户的配置仓库在 github.com/x/y' },
    { type: 'bogus', content: '非法类型被忽略' },
  ]))
  assert.equal(facts.length, 3) // 非法 type 的内容仍保留，只是没有 type 字段
  assert.equal(facts[0].type, 'feedback')
  assert.equal(facts[1].type, 'reference')
  assert.equal(facts[2].type, undefined)
  assert.equal(facts[0].content, '用户要求以后都用短句回答')
})

test('parseCaptureFacts accepts legacy strings and structured objects', () => {
  const legacy = parseCaptureFacts('```json\n["用户住在杭州"]\n```')
  assert.equal(legacy.length, 1)
  assert.equal(legacy[0].content, '用户住在杭州')
  const structured = parseCaptureFacts(JSON.stringify([
    { content: '截至 2026-12-17，在工作区内默认模型是 workbuddy/hy4flash-free', confidence: 1.4, asOf: '2026-12-17', scope: 'work' },
    { content: '用户住在杭州' },
    { content: '用户住在杭州' },
    { content: '[角色] 你是一个助手' },
  ]))
  assert.equal(structured.length, 2)
  assert.equal(structured[0].confidence, 1)
  assert.equal(structured[0].asOf, '2026-12-17')
  assert.equal(structured[0].scope, 'work')
  assert.equal(parseCaptureFacts('not json'), null)
})

test('parseCaptureFacts repairs trailing commas and truncated arrays, salvages loose objects and drops T0', () => {
  const repaired = parseCaptureFacts('```json\n[{"content":"用户住在杭州", "tier":"T2",}]\n```')
  assert.equal(repaired.length, 1)
  assert.equal(repaired[0].content, '用户住在杭州')

  const truncated = parseCaptureFacts('[{"content":"用户偏好短句","tier":"T1"},{"content":"用户住在杭州"')
  assert.equal(truncated.length, 2)
  assert.equal(truncated[0].tier, 'T1')

  const salvaged = parseCaptureFacts('先说一句废话\n{"content":"用户不吃香菜","tier":"T0"}\n{"content":"用户住在杭州","tier":"T2"}')
  assert.equal(salvaged.length, 1, '模型越权 T0 必须整条丢弃')
  assert.equal(salvaged[0].content, '用户住在杭州')
  assert.equal(salvaged[0].tier, 'T2')
})
