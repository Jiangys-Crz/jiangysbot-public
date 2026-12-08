import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { JiangysBot } from '../src/bot.js'
import { defaults } from '../src/config.js'
import { ReminderService } from '../src/reminders.js'
import { ScheduleReminderService } from '../src/schedule-reminders.js'
import { ScheduledTaskService } from '../src/scheduled-tasks.js'
import { SendPacer, broadcastGapMs, humanDelayOptions, messageDelayMs, remainingDelayMs, segmentDelayMs } from '../src/human-delay.js'
import { sleep } from '../src/utils.js'

const logger = { info() {}, warn() {}, error() {} }
// 关掉抖动后延时变成确定值，方便断言“字数越多延时越长”。
const fixed = { enabled: true, minDelayMs: 2000, minDelayJitterMs: 0, perCharMs: 160, lengthExponent: 0.7, freeChars: 4, jitterRatio: 0, maxDelayMs: 30000, broadcastGapMinMs: 2000, broadcastGapMaxMs: 3000 }
// 单元测试里把延时压到几十毫秒，既能验证间隔真实存在，又不拖慢测试套件。
const fast = { ...fixed, minDelayMs: 40, maxDelayMs: 400, broadcastGapMinMs: 40, broadcastGapMaxMs: 40, perCharMs: 0 }

function gapOf(times, index) { return times[index + 1] - times[index] }
function assertSpaced(times, gap, label) {
  for (let index = 0; index < times.length - 1; index += 1) assert.ok(gapOf(times, index) >= gap - 5, `${label} 第 ${index + 1} 次与第 ${index + 2} 次发送间隔 ${gapOf(times, index)}ms，应不小于 ${gap}ms`)
}

test('回复延时至少是配置的基础延时，字数越多延时越长但不是线性增长', () => {
  const short = messageDelayMs('好', fixed)
  const medium = messageDelayMs('好'.repeat(20), fixed)
  const long = messageDelayMs('好'.repeat(40), fixed)
  const huge = messageDelayMs('好'.repeat(400), fixed)
  assert.ok(short >= fixed.minDelayMs)
  assert.ok(medium > short && long > medium && huge > long)
  // 次线性：字数翻倍，增加的延时不到翻倍，避免长消息等到不可用。
  const growth = (value) => value - fixed.minDelayMs
  assert.ok(growth(medium) > 0)
  assert.ok(growth(long) < growth(medium) * 2)
  // 字数增长 20 倍时，延时增长应明显低于 20 倍（线性增长才会正好是 20 倍）。
  assert.ok(growth(huge) < growth(medium) * 20)
})

test('延时上限受 maxDelayMs 约束，关闭时不延时', () => {
  assert.equal(messageDelayMs('字'.repeat(100000), { ...fixed, maxDelayMs: 8000 }), 8000)
  assert.equal(messageDelayMs('很长的一段回复', { ...fixed, enabled: false }), 0)
  assert.equal(broadcastGapMs({ ...fixed, enabled: false }), 0)
  assert.deepEqual(humanDelayOptions({ value: {} }).enabled, false)
  assert.equal(humanDelayOptions({ value: { humanDelay: { enabled: true } } }).minDelayMs, 2000)
})

test('显式启用拟人模式时使用随机基础延时', () => {
  const values = Array.from({ length: 60 }, () => messageDelayMs('测试一条普通长度的回复内容', humanDelayOptions({ value: { humanDelay: { enabled: true } } })))
  for (const value of values) { assert.ok(value >= 2000, `延时 ${value} 不应小于 2 秒`); assert.ok(value <= 30000) }
  assert.ok(new Set(values).size > 1, '延时应该带随机抖动而不是固定值')
  const gaps = Array.from({ length: 20 }, () => broadcastGapMs(humanDelayOptions({ value: { humanDelay: { enabled: true } } })))
  for (const gap of gaps) { assert.ok(gap >= 2000 && gap <= 3000, `群发间隔 ${gap} 应落在 2~3 秒`) }
})

test('已经等待过的时间会被扣除，分句间隔有下限兜底', () => {
  const options = { ...fixed, minDelayMs: 1000 }
  assert.equal(remainingDelayMs('短消息', 0, options), 1000)
  assert.equal(remainingDelayMs('短消息', 400, options), 600)
  assert.equal(remainingDelayMs('短消息', 5000, options), 0)
  const now = 100000
  assert.equal(segmentDelayMs('短消息', { base: now - 300, options, now }), 700)
  assert.equal(segmentDelayMs('短消息', { base: now - 9000, options, now, minimumMs: 800 }), 800)
  assert.equal(segmentDelayMs('短消息', { base: now - 9000, options: { ...options, enabled: false }, now, minimumMs: 800 }), 0)
})

test('批量发送节拍器保证相邻两次发送之间留有间隔', async () => {
  const pacer = new SendPacer({ value: { humanDelay: fast } }, logger, 'test')
  const times = []
  for (let index = 0; index < 3; index += 1) await pacer.run(async () => { times.push(Date.now()) })
  assert.equal(times.length, 3)
  assertSpaced(times, fast.broadcastGapMinMs, '节拍器')
  const free = new SendPacer({ value: { humanDelay: { ...fast, enabled: false } } }, logger, 'test')
  const instant = []
  for (let index = 0; index < 3; index += 1) await free.run(async () => { instant.push(Date.now()) })
  assert.ok(instant.at(-1) - instant[0] < fast.broadcastGapMinMs, '关闭后不应再排队等待')
})

test('群聊和私聊的回复都按字数延时后再发送', async () => {
  const config = { value: { bot: { splitReply: true, maxSentenceLength: 10, sentenceIntervalMs: 0 }, napcat: { selfId: '100000003' }, memory: { selfMemory: false }, humanDelay: fast } }
  const store = { addContext() {}, increment: async () => {} }
  const sent = []; const onebot = { self: { user_id: '100000003' }, sendEvent: async (_event, message) => sent.push({ message, at: Date.now() }) }
  const bot = new JiangysBot(config, store, onebot, logger, {})
  for (const messageType of ['private', 'group']) {
    sent.length = 0
    const event = { message_type: messageType, user_id: '1', group_id: 100, sender: {} }
    await bot.reply(event, '聊'.repeat(25), true)
    assert.equal(sent.length, 3)
    assertSpaced(sent.map((item) => item.at), fast.minDelayMs, `${messageType} 分句`)
  }
})

test('生成耗时较久时不会在延时之外再叠加等待', async () => {
  const config = { value: { bot: { splitReply: false }, napcat: { selfId: '1' }, memory: { selfMemory: false }, humanDelay: { ...fast, minDelayMs: 2000, maxDelayMs: 20000 } } }
  const store = { addContext() {}, increment: async () => {} }
  const sent = []; const onebot = { self: { user_id: '1' }, sendEvent: async () => { sent.push(Date.now()) } }
  const bot = new JiangysBot(config, store, onebot, logger, {})
  const startedAt = Date.now()
  await bot.reply({ message_type: 'private', user_id: '1', sender: {}, receivedAt: startedAt - 5000 }, '已经把等待时间用掉了的回复', false)
  assert.equal(sent.length, 1)
  assert.ok(Date.now() - startedAt < 1900, '已经过去 5 秒时不应再等满 2 秒')
})

test('长时间没有消息后新的一条回复仍然是重新计时而不是秒发', async () => {
  const config = { value: { bot: { splitReply: false }, napcat: { selfId: '1' }, memory: { selfMemory: false }, humanDelay: { ...fast, minDelayMs: 120, maxDelayMs: 4000 } } }
  const store = { addContext() {}, increment: async () => {} }
  const sent = []; const onebot = { self: { user_id: '1' }, sendEvent: async (_event, message) => sent.push({ message, at: Date.now() }) }
  const bot = new JiangysBot(config, store, onebot, logger, {})
  await bot.reply({ message_type: 'private', user_id: '1', sender: {}, receivedAt: Date.now() }, '先回一条', false)
  await sleep(400)
  const startedAt = Date.now()
  await bot.reply({ message_type: 'private', user_id: '1', sender: {}, receivedAt: Date.now() }, '好的', false)
  assert.equal(sent.length, 2)
  assert.ok(Date.now() - startedAt >= 110, `静默超过延时后仍应重新等待，实际只等了 ${Date.now() - startedAt}ms`)
})

test('同一时刻到点的多条提醒按间隔依次发送而不是秒群发', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-reminder-')); t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const config = { value: { reminders: { enabled: true, checkIntervalSeconds: 10, retryIntervalSeconds: 60, maxPerUser: 50, requirePrivatePermission: false }, humanDelay: fast } }
  const sent = []; const onebot = { async sendPrivate(userId) { sent.push({ userId, at: Date.now() }) } }
  const service = new ReminderService(config, onebot, logger, {compose:async () => '准备去上课吧。'})
  service.file = path.join(directory, 'reminders.json'); service.save = async () => {}
  service.tasks = ['10001', '10002', '10003'].map((userId, index) => ({ id: `task-${index}`, userId, content: '上课', dueAt: new Date(Date.now() - 1000).toISOString(), recurrence: null, attempts: 0, retryAt: null }))
  await service.tick()
  assert.equal(sent.length, 3)
  assertSpaced(sent.map((item) => item.at), fast.broadcastGapMinMs, '提醒')
  assert.deepEqual(service.tasks, [], '一次性提醒送达后应被移除')
})

test('课表提醒发给多个用户时同样按间隔依次发送', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-schedule-')); t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const course = { course_unique_id: 'course-1', course_name: '软件工程', date: '2026-09-04', start_time: '10:15', end_time: '11:55', room_name: 'A101', teacher_name: '王老师' }
  const config = { value: { courses: { allowedUsers: ['10001:甲', '10002:乙', '10003:丙'], reminderEnabled: true, reminderCheckIntervalSeconds: 10 }, humanDelay: fast } }
  const sent = []; const onebot = { async sendPrivate(userId) { sent.push({ userId, at: Date.now() }) } }
  const courseStore = { all: () => ({ courses: [course], exams: [] }) }
  const service = new ScheduleReminderService(config, onebot, logger, courseStore, {
    file: path.join(directory, 'schedule-reminders.json'), composeNotice: async ({facts}) => facts.name + '快上课了。',
  })
  await service.tick(Date.parse('2026-09-04T02:00:00Z'))
  assert.equal(sent.length, 3)
  assertSpaced(sent.map((item) => item.at), fast.broadcastGapMinMs, '课表提醒')
})

test('多个定时任务同一时刻到点时按间隔依次发送', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-scheduled-')); t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const config = { value: { scheduledTasks: { enabled: true, checkIntervalSeconds: 10, retryIntervalSeconds: 60 }, humanDelay: fast } }
  const sent = []; const onebot = { async sendGroup(groupId) { sent.push({ groupId, at: Date.now() }) }, async sendPrivate(userId) { sent.push({ userId, at: Date.now() }) } }
  const service = new ScheduledTaskService(config, onebot, logger, { file: path.join(directory, 'scheduled-tasks.json'), draftTask:async ({content}) => ({subject:content,prompt:'提醒用户打卡。'}), compose:async () => '该打卡了。' })
  service.tasks = ['1', '2', '3'].map((id, index) => ({ id: `task-${id}`, target: { type: index === 2 ? 'private' : 'group', id: index === 2 ? '10001' : `10000${id}` }, content: '打卡', images: [], dueAt: new Date(Date.now() - 1000).toISOString(), recurrence: null, attempts: 0, retryAt: null }))
  await service.tick(Date.now())
  assert.equal(sent.length, 3)
  assertSpaced(sent.map((item) => item.at), fast.broadcastGapMinMs, '定时任务')
  assert.deepEqual(service.tasks, [], '一次性任务送达后应被移除')
})

test('广播命令面向多个群时按间隔逐个发送', async () => {
  const config = { value: { bot: { superAdmin: '200', splitReply: false }, napcat: { selfId: '1' }, memory: { selfMemory: false }, extras: { broadcastEnabled: true }, humanDelay: fast } }
  const store = { addContext() {}, increment: async () => {} }
  const sent = []; const replies = []
  const onebot = {
    call: async () => [{ group_id: 1 }, { group_id: 2 }, { group_id: 3 }],
    sendGroup: async (groupId) => { sent.push({ groupId, at: Date.now() }) },
    sendEvent: async (_event, message) => { replies.push(message) },
  }
  const bot = new JiangysBot(config, store, onebot, logger, {})
  await bot.handleCommand({ message_type: 'private', user_id: '200', sender: {} }, '广播 大家好')
  assert.equal(sent.length, 3)
  assertSpaced(sent.map((item) => item.at), fast.broadcastGapMinMs, '广播')
  assert.equal(replies.at(-1), '广播完成：3/3')
})

test('默认直接发送，旧配置中的分句间隔也不会让文字、图片和后续通知等待', async t => {
  const config = { value: structuredClone(defaults) }
  assert.equal(config.value.humanDelay.enabled, false)
  assert.equal(config.value.bot.sentenceIntervalMs, 0)
  config.value.bot.sentenceIntervalMs = 800
  config.value.memory.selfMemory = false
  t.mock.method(globalThis, 'setTimeout', () => assert.fail('直接回复不应创建延时定时器'))
  const store = { addContext() {}, increment: async () => {} }
  const sent = []; const onebot = { self: { user_id: '1' }, sendEvent: async (_event, message) => sent.push(message) }
  const bot = new JiangysBot(config, store, onebot, logger, {})
  for (const messageType of ['private','group']) {
    const event = { message_type: messageType, user_id: '2', group_id: '3', sender: {} }
    sent.length = 0
    const text = '聊'.repeat(30)
    await bot.reply(event, text, true)
    assert.ok(sent.length > 1)
    assert.equal(sent.join(''), text)
    await bot.replyImage(event,Buffer.from('image'))
    assert.equal(sent.at(-1)[0].type, 'image')
  }
  const notices = []
  for (const id of [1,2]) await bot.reminders.pacer.run(() => notices.push(id))
  assert.deepEqual(notices,[1,2])
})
