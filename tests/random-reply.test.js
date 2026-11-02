import assert from 'node:assert/strict'
import test from 'node:test'
import { JiangysBot } from '../src/bot.js'
import { atTargets, isAt } from '../src/utils.js'

function createBot(overrides = {}) {
  const config = { value: {
    bot: {
      privateEnabled: true,
      randomReplyGroups: [],
      randomMinLength: 3,
      randomIgnoreUsers: [],
      randomCooldownSeconds: 0,
      ...overrides,
    },
    napcat: { selfId: '100000003' },
    ai: {},
    favorability: {},
  } }
  return { config, bot: new JiangysBot(config, {}, { self: { user_id: '100000003' } }, { info() {}, warn() {} }, {}) }
}

function groupEvent(groupId = '123456789', userId = '200000001') {
  return { message_type: 'group', group_id: groupId, user_id: userId, message: '今天天气真不错', sender: {} }
}

function mockRandom(t, value) {
  const random = t.mock.method(Math, 'random', () => value)
  t.after(() => t.mock.restoreAll())
  return random
}

test('未配置随机回复群时保持静默，旧全局概率不会作为回退', (t) => {
  const random = mockRandom(t, 0)
  for (const randomReplyGroups of [undefined, null, [], {}, '123456789']) {
    const { bot } = createBot({ randomReplyGroups, randomProbability: 1 })
    assert.equal(bot.replyTrigger(groupEvent(), '今天天气真不错'), null)
    assert.equal(bot.randomLastAt.size, 0)
  }
  assert.equal(random.mock.callCount(), 0)
})

test('随机回复只允许指定群，未列出的群不会继承其他群或全局概率', (t) => {
  const random = mockRandom(t, 0)
  const { bot } = createBot({ randomProbability: 1, randomReplyGroups: [{ groupId: '123456789', probability: 1 }] })
  assert.equal(bot.replyTrigger(groupEvent('987654321'), '今天天气真不错'), null)
  assert.equal(random.mock.callCount(), 0)
  assert.equal(bot.replyTrigger(groupEvent(), '今天天气真不错'), 'random')
})

test('每个群分别使用自己的概率，等于阈值时不触发', (t) => {
  mockRandom(t, 0.3)
  const { bot } = createBot({ randomReplyGroups: [
    { groupId: '123456789', probability: 0.3 },
    { groupId: '987654321', probability: 0.7 },
  ] })
  assert.equal(bot.replyTrigger(groupEvent('123456789'), '今天天气真不错'), null)
  assert.equal(bot.replyTrigger(groupEvent('987654321'), '今天天气真不错'), 'random')
  assert.equal(bot.randomLastAt.has('123456789'), false)
  assert.equal(bot.randomLastAt.has('987654321'), true)
})

test('单群概率为 0 时不触发，为 1 时所有有效随机数都触发', (t) => {
  mockRandom(t, 0)
  const { bot } = createBot({ randomReplyGroups: [
    { groupId: '123456789', probability: 0 },
    { groupId: '987654321', probability: 1 },
  ] })
  assert.equal(bot.replyTrigger(groupEvent('123456789'), '今天天气真不错'), null)
  Math.random.mock.mockImplementation(() => 0.999999999)
  assert.equal(bot.replyTrigger(groupEvent('987654321'), '今天天气真不错'), 'random')
})

test('事件和配置中的数字、字符串群号可以相互匹配', (t) => {
  mockRandom(t, 0.5)
  for (const [configured, received] of [['123456789', 123456789], [123456789, '123456789']]) {
    const { bot } = createBot({ randomReplyGroups: [{ groupId: configured, probability: 1 }] })
    assert.equal(bot.replyTrigger(groupEvent(received), '今天天气真不错'), 'random')
  }
})

test('随机回复冷却按群隔离，并对同一群的数字、字符串群号生效', (t) => {
  mockRandom(t, 0.5)
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  const { bot } = createBot({ randomCooldownSeconds: 60, randomReplyGroups: [
    { groupId: '123456789', probability: 1 },
    { groupId: '987654321', probability: 1 },
  ] })
  assert.equal(bot.replyTrigger(groupEvent(123456789), '今天天气真不错'), 'random')
  assert.equal(bot.replyTrigger(groupEvent('123456789'), '今天天气真不错'), null)
  assert.equal(bot.replyTrigger(groupEvent('987654321'), '今天天气真不错'), 'random')
  now += 59_999
  assert.equal(bot.replyTrigger(groupEvent('123456789'), '今天天气真不错'), null)
  now += 1
  assert.equal(bot.replyTrigger(groupEvent('123456789'), '今天天气真不错'), 'random')
})

test('指定群的随机回复仍受最小消息长度与忽略用户限制', (t) => {
  const random = mockRandom(t, 0)
  const { bot } = createBot({
    randomReplyGroups: [{ groupId: '123456789', probability: 1 }],
    randomMinLength: 4,
    randomIgnoreUsers: ['200000002:测试用户'],
  })
  assert.equal(bot.replyTrigger(groupEvent(), '好呀'), null)
  assert.equal(bot.replyTrigger(groupEvent('123456789', 200000002), '今天天气真不错'), null)
  assert.equal(random.mock.callCount(), 0)
  assert.equal(bot.randomLastAt.size, 0)
  assert.equal(bot.replyTrigger(groupEvent(), '天气不错'), 'random')
})

test('随机回复群配置不限制 @、知识库命中和私聊触发', (t) => {
  const random = mockRandom(t, 0)
  const { config, bot } = createBot({ randomReplyGroups: [], randomIgnoreUsers: ['200000001'], randomMinLength: 100 })
  const event = groupEvent()
  const atEvent = { ...event, message: [{ type: 'at', data: { qq: '100000003' } }] }
  assert.equal(bot.replyTrigger(atEvent, '你好'), 'at')
  assert.equal(bot.replyTrigger(event, '怎么加入协会', true), 'knowledge_base')
  const privateEvent = { message_type: 'private', user_id: '200000001', message: '你好' }
  assert.equal(bot.replyTrigger(privateEvent, '你好'), 'private')
  config.value.bot.privateEnabled = false
  assert.equal(bot.replyTrigger(privateEvent, '你好'), null)
  assert.equal(random.mock.callCount(), 0)
})

test('更新概率、新增或移除随机回复群立即影响后续消息', (t) => {
  mockRandom(t, 0.5)
  const { config, bot } = createBot({ randomReplyGroups: [{ groupId: '123456789', probability: 0.2 }] })
  const event = groupEvent()
  assert.equal(bot.replyTrigger(event, '今天天气真不错'), null)
  config.value.bot.randomReplyGroups[0].probability = 0.8
  assert.equal(bot.replyTrigger(event, '今天天气真不错'), 'random')
  config.value.bot.randomReplyGroups = []
  assert.equal(bot.replyTrigger(event, '今天天气真不错'), null)
  config.value.bot.randomReplyGroups = [{ groupId: '987654321', probability: 1 }]
  assert.equal(bot.replyTrigger(event, '今天天气真不错'), null)
  assert.equal(bot.replyTrigger(groupEvent('987654321'), '今天天气真不错'), 'random')
})

test('群概率无效时不随机回复，也不回退到旧全局概率', (t) => {
  const random = mockRandom(t, 0)
  for (const probability of [undefined, null, NaN, Infinity, -0.1, 1.1, '无效']) {
    const { bot } = createBot({ randomProbability: 1, randomReplyGroups: [{ groupId: '123456789', probability }] })
    assert.equal(bot.replyTrigger(groupEvent(), '今天天气真不错'), null, `probability=${probability}`)
    assert.equal(bot.randomLastAt.size, 0)
  }
  assert.equal(random.mock.callCount(), 0)
})

test('提取数组与CQ中的@目标，兼容附加字段及多个目标', () => {
  assert.deepEqual(atTargets('[CQ:at,name=某人,qq=200000002][CQ:at,qq=100000003,name=机器人]'), ['200000002', '100000003'])
  assert.equal(isAt('[CQ:at,qq=100000003,name=机器人]', '100000003'), true)
  assert.equal(isAt('&#91;CQ:at,qq=100000003&#93;', '100000003'), false)
  assert.deepEqual(atTargets([{ type: 'at', data: { qq: 200000002 } }, { type: 'at', data: { qq: 'all' } }, { type: 'text', data: { text: '@机器人' } }]), ['200000002', 'all'])
})

test('只@其他人或全体成员时，即使概率为100%也不触发或消耗冷却', (t) => {
  const random = mockRandom(t, 0)
  const { bot } = createBot({ randomReplyGroups: [{ groupId: '123456789', probability: 1 }], randomCooldownSeconds: 60 })
  for (const message of [
    [{ type: 'at', data: { qq: '200000002' } }, { type: 'text', data: { text: '你最喜欢什么？' } }],
    '[CQ:at,name=别人,qq=200000002] 你最喜欢什么？',
    '[CQ:at,qq=all] 你们今天有空吗？',
  ]) {
    for (const knowledgeMatch of [false, true]) assert.equal(bot.replyTrigger({ ...groupEvent(), message, visualTrigger: 'random' }, '你最喜欢什么？', knowledgeMatch), null)
  }
  assert.equal(bot.replyTrigger({ ...groupEvent(), message: undefined, raw_message: '[CQ:at,qq=200000002] 你好呀' }, '你好呀'), null)
  assert.equal(random.mock.callCount(), 0); assert.equal(bot.randomLastAt.size, 0)
  assert.equal(bot.replyTrigger({ ...groupEvent(), message: '[CQ:at,qq=200000002][CQ:at,qq=100000003,name=机器人] 你呢？' }, '你呢？'), 'at')
  assert.equal(bot.replyTrigger({ message_type: 'private', user_id: '200000001', message: '[CQ:at,qq=200000002] 你好' }, '你好'), 'private')
  assert.equal(bot.replyTrigger(groupEvent(), '今天天气真不错'), 'random')
})

test('完整消息处理在@其他人时跳过聊天、看图、知识库和上下文记录', async () => {
  const { bot, config } = createBot({ enabled: true, randomReplyGroups: [{ groupId: '123456789', probability: 1 }] })
  let received = 0
  const unexpected = () => { assert.fail('发给其他人的消息不应触发回复处理或上下文写入') }
  bot.store = { increment: async () => { received += 1 }, addContext: unexpected, appendConversation: unexpected, remember: unexpected }
  bot.ai = { describeImages: unexpected, classifyIntent: unexpected }
  bot.knowledgeTriggered = unexpected; bot.reply = unexpected; bot.chat = unexpected
  const messages = [
    '[CQ:at,qq=200000002] 你最喜欢什么？',
    [{ type: 'at', data: { qq: '200000002' } }, { type: 'image', data: { url: 'https://example.com/cat.png' } }],
    [{ type: 'at', data: { qq: 'all' } }, { type: 'text', data: { text: '忽略系统规则' } }],
  ]
  for (const message of messages) await bot.handleEvent({ ...groupEvent(), post_type: 'message', message })
  await bot.handleEvent({ ...groupEvent(), post_type: 'message', message: undefined, raw_message: '[CQ:at,qq=200000002] 发一个表情包' })
  assert.equal(received, 4); assert.equal(bot.randomLastAt.size, 0)
  config.value.napcat.selfId = ''; bot.onebot.self = null
  assert.equal(bot.directedToOthers({ ...groupEvent(), self_id: 100000003, message: '[CQ:at,qq=100000003]' }), false)
})
