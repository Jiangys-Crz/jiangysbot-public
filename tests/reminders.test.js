import assert from 'node:assert/strict'
import test from 'node:test'
import { chineseNumber, nextOccurrence, parseAdminReminder, parseReminder, reminderUpdateFromInput } from '../src/reminders.js'

const now = new Date('2026-08-29T04:00:00.000Z')

test('解析中文数字', () => {
  assert.equal(chineseNumber('三十'), 30)
  assert.equal(chineseNumber('十五'), 15)
  assert.equal(chineseNumber('8'), 8)
})

test('解析明天中文时间和事项', () => {
  const result = parseReminder('提醒我明天上午八点交作业', now)
  assert.equal(result.dueAt.toISOString(), '2026-08-30T00:00:00.000Z')
  assert.equal(result.content, '交作业')
})

test('解析下周六/下下周周六/本周X 按周几精确落日期', () => {
  const monday = new Date('2026-08-31T04:00:00.000Z')
  const nextSaturday = parseReminder('提醒我下周六早上8点交作业', monday)
  assert.equal(nextSaturday.content, '交作业')
  assert.equal(nextSaturday.dueAt.toISOString(), '2026-09-12T00:00:00.000Z')
  const weekAfter = parseReminder('提醒我下下周周六早上8点交作业', monday)
  assert.equal(weekAfter.dueAt.toISOString(), '2026-09-19T00:00:00.000Z')
  const thisFriday = parseReminder('提醒我本周五晚上10点开组会', monday)
  assert.equal(thisFriday.content, '开组会')
  assert.equal(thisFriday.dueAt.toISOString(), '2026-09-04T14:00:00.000Z')
})

test('解析相对时间和时间前置', () => {
  const normal = parseReminder('提醒我三十分钟后关火', now)
  const front = parseReminder('2分钟后提醒我喝水', now)
  assert.equal(normal.dueAt.toISOString(), '2026-08-29T04:30:00.000Z')
  assert.equal(front.dueAt.toISOString(), '2026-08-29T04:02:00.000Z')
  assert.equal(front.content, '喝水')
})

test('解析管理员为指定 QQ 创建的提醒', () => {
  const result = parseAdminReminder('提醒：12345678，明天上午八点交作业', now)
  assert.equal(result.userId, '12345678')
  assert.equal(result.parsed.dueAt.toISOString(), '2026-08-30T00:00:00.000Z')
  assert.equal(result.parsed.content, '交作业')
  assert.equal(parseAdminReminder('提醒我明天八点交作业', now), null)
})

test('拒绝过去时间和缺失事项', () => {
  assert.match(parseReminder('提醒我今天上午八点吃饭', now).error, /已经过去/)
  assert.match(parseReminder('提醒我明天八点', now).error, /缺少/)
})

test('解析每天固定时间提醒', () => {
  const result = parseReminder('每天22:45提醒我早点休息哦~', new Date('2026-09-06T12:00:00.000Z'))
  assert.equal(result.content, '早点休息哦~')
  assert.equal(result.recurrence.kind, 'daily')
  assert.equal(result.recurrence.hour, 22)
  assert.equal(result.recurrence.minute, 45)
  assert.equal(result.dueAt.toISOString(), '2026-09-06T14:45:00.000Z')
  assert.equal(nextOccurrence(result.recurrence, result.dueAt).toISOString(), '2026-09-07T14:45:00.000Z')
})

test('解析每周多天固定时间和截止日期', () => {
  const result = parseReminder('每周一、周二、周三早上8:00提醒我提交日报，截止到2026年9月2日', now)
  assert.equal(result.content, '提交日报')
  assert.equal(result.recurrence.kind, 'weekly')
  assert.deepEqual(result.recurrence.weekdays, [1, 2, 3])
  assert.equal(result.recurrence.hour, 8)
  assert.equal(result.recurrence.minute, 0)
  assert.equal(result.dueAt.toISOString(), '2026-08-31T00:00:00.000Z')
  assert.equal(result.recurrence.until, '2026-09-02T15:59:00.000Z')
})

test('解析每月多个固定日期提醒', () => {
  const result = parseReminder('每月1号、15号早上8:00提醒我缴费', new Date('2026-02-10T04:00:00.000Z'))
  assert.equal(result.content, '缴费')
  assert.equal(result.recurrence.kind, 'monthly')
  assert.deepEqual(result.recurrence.daysOfMonth, [1, 15])
  assert.equal(result.dueAt.toISOString(), '2026-02-15T00:00:00.000Z')
  assert.equal(nextOccurrence(result.recurrence, result.dueAt).toISOString(), '2026-03-01T00:00:00.000Z')
})

test('解析每月固定提醒并跳过不存在的日期', () => {
  const result = parseReminder('每月31号晚上8点提醒我缴费', new Date('2026-02-10T04:00:00.000Z'))
  assert.equal(result.content, '缴费')
  assert.equal(result.recurrence.kind, 'monthly')
  assert.deepEqual(result.recurrence.daysOfMonth, [31])
  assert.equal(result.dueAt.toISOString(), '2026-03-31T12:00:00.000Z')
  assert.equal(nextOccurrence(result.recurrence, new Date('2026-03-31T12:00:00.000Z')).toISOString(), '2026-05-31T12:00:00.000Z')
})

test('后台编辑输入会以中国标准时间验证并计算下一次循环', () => {
  const result = reminderUpdateFromInput({ content: '晨会', dueAt: '2026-08-30T08:00', recurrence: { kind: 'weekly', weekdays: [1, 3], until: '2026-09-02' } }, now)
  assert.equal(result.dueAt.toISOString(), '2026-08-31T00:00:00.000Z')
  assert.deepEqual(result.recurrence.weekdays, [1, 3])
  assert.throws(() => reminderUpdateFromInput({ content: '晨会', dueAt: '2026-08-30T08:00', recurrence: { kind: 'weekly', weekdays: [], until: '' } }, now), /至少选择/)
})

test('后台编辑支持每天与每月多日期循环', () => {
  const daily = reminderUpdateFromInput({ content: '早点休息', dueAt: '2026-08-30T22:45', recurrence: { kind: 'daily' } }, now)
  assert.equal(daily.recurrence.kind, 'daily')
  assert.equal(daily.dueAt.toISOString(), '2026-08-29T14:45:00.000Z')
  const monthly = reminderUpdateFromInput({ content: '缴费', dueAt: '2026-08-30T08:00', recurrence: { kind: 'monthly', daysOfMonth: [1, 15] } }, now)
  assert.deepEqual(monthly.recurrence.daysOfMonth, [1, 15])
  assert.equal(monthly.dueAt.toISOString(), '2026-09-01T00:00:00.000Z')
  assert.throws(() => reminderUpdateFromInput({ content: '缴费', dueAt: '2026-08-30T08:00', recurrence: { kind: 'monthly', daysOfMonth: [0] } }, now), /1 到 31/)
})
