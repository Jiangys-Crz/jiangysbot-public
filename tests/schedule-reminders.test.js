import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ScheduleReminderService, formatCourseReminder, formatExamReminder } from '../src/schedule-reminders.js'

const logger = { info() {}, warn() {} }
const course = { course_unique_id: 'course-1', course_name: '软件工程', date: '2026-09-04', start_time: '10:15', end_time: '11:55', room_name: '第一教学楼 A101', teacher_name: '王老师' }
const tomorrowCourse = { course_unique_id: 'course-2', course_name: '计算机网络', date: '2026-09-05', start_time: '08:00', end_time: '09:40', room_name: '第二教学楼 B201', teacher_name: '李老师' }
const exam = { id: 'exam-1', course_name: '软件工程', exam_time: '2026-09-05 10:00~11:40', room: 'A101', building: '第一教学楼', campus: '校本部', seat_number: '12' }

test('课表提醒在课程前十五分钟、考试前一天和一小时发送完整信息且不重复', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-schedule-reminder-')); t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const sent = []; const onebot = { async sendPrivate(userId, message) { sent.push({ userId, message }) } }
  const config = { value: { courses: { allowedUsers: ['10001:测试'], reminderEnabled: true, reminderCheckIntervalSeconds: 10 } } }
  const courseStore = { all: () => ({ courses: [course, tomorrowCourse], exams: [exam] }) }
  const service = new ScheduleReminderService(config, onebot, logger, courseStore, { file: path.join(directory, 'schedule-reminders.json') })

  await service.tick(Date.parse('2026-09-04T02:00:00Z'))
  await service.tick(Date.parse('2026-09-04T02:00:05Z'))
  await service.tick(Date.parse('2026-09-05T01:00:00Z'))
  await service.tick(Date.parse('2026-09-04T12:00:00Z'))
  await service.tick(Date.parse('2026-09-04T12:00:05Z'))

  assert.equal(sent.length, 4)
  assert.match(sent[0].message, /课程名称：软件工程/)
  assert.match(sent[0].message, /上课时间：2026年09月04日（周五） 10时15分至11时55分/)
  assert.match(sent[0].message, /上课地点：第一教学楼 A101/)
  assert.match(sent[0].message, /授课老师：王老师/)
  assert.match(sent[1].message, /考试将在一天后开始/)
  assert.match(sent[2].message, /考试将在一小时后开始/)
  assert.match(sent[2].message, /考试地点：A101，第一教学楼，校本部/)
  assert.match(sent[2].message, /座位号：12/)
  assert.match(sent[3].message, /明日课程提醒/)
  assert.match(sent[3].message, /课程名称：计算机网络/)
  assert.match(sent[3].message, /上课时间：2026年09月05日（周六） 08时00分至09时40分/)
  assert.match(sent[3].message, /上课地点：第二教学楼 B201/)
  assert.match(sent[3].message, /授课老师：李老师/)
})

test('提醒消息字段完整且缺失字段明确标记', () => {
  assert.match(formatCourseReminder({ date: '2026-09-05', start_time: '08:00', end_time: '09:40' }), /课程名称：未提供/)
  assert.match(formatExamReminder({ course_name: '考试', exam_time: '无效时间' }, '考试将在一小时后开始'), /考试时间：无效时间/)
})

test('调休通知、前晚汇总与课前提醒均标注调休，未来通知不会两天后再次推送', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-adjustment-push-')); t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const sent = []; const adjusted = { ...tomorrowCourse, sourceDate: '2026-09-04' }
  const data = { courses: [adjusted], exams: [], adjustments: [{ id: 'adjustment-1', date: adjusted.date, sourceDate: adjusted.sourceDate }] }
  const service = new ScheduleReminderService({ value: { courses: { allowedUsers: ['12345'], reminderEnabled: true } } }, { sendPrivate: async (_id, message) => sent.push(message) }, logger, { all: () => data }, { file: path.join(directory, 'push.json') })
  await service.tick(Date.parse('2026-09-01T08:00:00+08:00')); assert.equal(sent.length, 1); assert.match(sent[0], /调休课表通知/)
  await service.tick(Date.parse('2026-09-04T08:00:00+08:00')); assert.equal(sent.length, 1)
  await service.tick(Date.parse('2026-09-04T20:00:00+08:00')); assert.equal(sent.length, 2)
  await service.tick(Date.parse('2026-09-05T07:45:00+08:00')); assert.equal(sent.length, 3)
  for (const message of sent) { assert.match(message, /调休/); assert.match(message, /2026-09-04/); assert.match(message, /计算机网络/) }
  await service.tick(Date.parse('2026-09-05T07:46:00+08:00')); assert.equal(sent.length, 3)
})

test('调休日无课时，调休通知和明日推送仍明确说明参照日期', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-adjustment-empty-')); t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const sent = []; const data = { courses: [], exams: [], adjustments: [{ id: 'empty', date: '2026-09-05', sourceDate: '2026-09-06' }] }
  const service = new ScheduleReminderService({ value: { courses: { allowedUsers: ['12345'], reminderEnabled: true } } }, { sendPrivate: async (_id, message) => sent.push(message) }, logger, { all: () => data }, { file: path.join(directory, 'push.json') })
  await service.tick(Date.parse('2026-09-04T20:00:00+08:00'))
  assert.equal(sent.length, 2)
  for (const message of sent) { assert.match(message, /调休/); assert.match(message, /上 2026-09-06 的课/); assert.match(message, /没有课程安排/) }
})
