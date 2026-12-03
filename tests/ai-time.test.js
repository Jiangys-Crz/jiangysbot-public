import assert from 'node:assert/strict'
import test from 'node:test'
import { AIService, parseIntent, parseIntentDecision } from '../src/ai.js'
import { shanghaiTime } from '../src/utils.js'

test('系统时间包含日期、星期、具体时分和时段', () => {
  const now = shanghaiTime(new Date('2026-09-06T14:05:00+08:00'))
  assert.deepEqual(now, { date: '2026-09-06', time: '14:05', hour: 14, minute: 5, weekday: '周日', period: '下午', text: '2026年09月06日 周日 下午14:05' })
})

test('AI 意图识别仅接受预定义路由', () => {
  assert.equal(parseIntent('{"intent":"course"}'), 'course')
  assert.equal(parseIntent('```json\n{"intent":"weather"}\n```'), 'weather')
  assert.equal(parseIntent('{"intent":"delete_everything"}'), null)
  assert.equal(parseIntent('天气'), null)
  assert.deepEqual(parseIntentDecision('{"intent":"chat","use_memory":true,"use_knowledge":false}'), { intent: 'chat', useMemory: true, useKnowledge: false })
  assert.deepEqual(parseIntentDecision('{"intent":"course","course_type":"exam","period":"tomorrow","action":"delete"}'), { intent: 'course', useMemory: false, useKnowledge: false, courseType: 'exam', period: 'tomorrow' })
  assert.deepEqual(parseIntentDecision('{"intent":"headlines","query":" 算法竞赛 " }'), { intent: 'headlines', useMemory: false, useKnowledge: false, query: '算法竞赛' })
})

test('第一层意图路由 token 预算要足够推理模型输出完整 JSON', async () => {
  const config = { value: { ai: { apiKey: 'test', intentRouterEnabled: true }, bot: {}, favorability: {}, memory: {} } }
  const ai = new AIService(config, {}, { info() {} })
  let options = null
  ai.complete = async (_messages, opts) => { options = opts; return '{"intent":"course","use_memory":false,"use_knowledge":false}' }
  const decision = await ai.classifyIntent('下节什么课')
  assert.deepEqual(decision, { intent: 'course', useMemory: false, useKnowledge: false })
  assert.ok(options.maxTokens >= 128, `maxTokens=${options.maxTokens}`)
  assert.ok(options.maxRetries >= 2, `maxRetries=${options.maxRetries}`)
})

test('每次 AI 对话的系统提示均携带当前系统时间', async () => {
  const config = { value: {
    bot: { prompt: '测试人格' }, ai: { maxInputChars: 300 }, memory: { channelContext: false },
    favorability: { levels: [20, 50, 80, 95], levelPrompts: [] },
  } }
  const store = {
    getUser: async () => ({}), searchMemories: async () => [], currentFavorability: () => 30, channelScope: () => 'test',
  }
  const ai = new AIService(config, store, { info() {} })
  const { messages } = await ai.buildMessages({ user_id: '1', sender: {} }, '现在几点', { knowledge: false })
  assert.match(messages[0].content, /【当前系统时间】.*（Asia\/Shanghai，中国标准时间）/)
  assert.match(messages[0].content, /上午|中午|下午|晚上|凌晨/)
})

test('关闭长期记忆检索时仍保留近期语境，并遵循上下文开关', async () => {
  const config = { value: {
    bot: { prompt: '测试人格' }, ai: { maxInputChars: 300 }, memory: { channelContext: true },
    favorability: { levels: [20, 50, 80, 95], levelPrompts: [] },
  } }
  let searches = 0
  let contextReads = 0
  const store = {
    getUser: async () => ({}), currentFavorability: () => 30, channelScope: () => 'test',
    searchMemories: async () => { searches += 1; return [] },
    getContext: () => { contextReads += 1; return [
      { role: 'user', name: '小明', content: '刚才说的活动周六开始' },
      { role: 'assistant', content: '那就是这周六了。' },
    ] },
  }
  const ai = new AIService(config, store, { info() {} })
  const event = { user_id: '1', sender: {} }
  const options = { useMemory: false, useKnowledge: false }
  const { messages } = await ai.buildMessages(event, '几点开始？', options)
  assert.equal(searches, 0)
  assert.equal(contextReads, 1)
  assert.deepEqual(messages.slice(1), [
    { role: 'user', content: '小明：刚才说的活动周六开始' },
    { role: 'assistant', content: '那就是这周六了。' },
    { role: 'user', content: '几点开始？' },
  ])
  config.value.memory.channelContext = false
  const disabled = await ai.buildMessages(event, '几点开始？', options)
  assert.equal(contextReads, 1)
  assert.equal(disabled.messages.length, 2)
})
