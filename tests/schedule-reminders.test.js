import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ScheduleReminderService, formatCourseReminder, formatExamReminder } from '../src/schedule-reminders.js'

test('QQ 课表提醒只选择查询白名单中已有单聊记录的用户', () => {
  const privateId = '0123456789ABCDEF0123456789ABCDEF'
  const memberId = 'DEADBEEF0123456789AABBCCDDEEFF00'
  const config = { value: { qq: {}, courses: { allowedUsers: [`${privateId}:备注`, memberId, '123456'] } } }
  const adapter = { knownTargets: () => ({ private: [{ id: privateId }], group: [{ id: memberId }] }) }
  const service = new ScheduleReminderService(config, adapter, {}, {})
  assert.deepEqual(service.recipients(), [privateId])
})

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

test('课程、考试与调休在触发时按真实课表组织文案，同一通知只组织一次', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'schedule-notice-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const config = {value: {courses: {allowedUsers: ['10001', '10002'], reminderEnabled: true}}}
  const data = {courses:[course,tomorrowCourse], exams:[exam], adjustments:[{id:'move',date:'2026-09-05',sourceDate:'2026-09-03'}]}
  const requested = [], sent = []
  const adapter = {sendPrivate: async (id, message) => sent.push({id,message})}
  const service = new ScheduleReminderService(config, adapter, logger, {all: () => data}, {
    file: path.join(directory,'notices.json'), composeNotice: async notice => {
      requested.push(notice)
      if (notice.kind === 'course') {
        assert.equal(notice.facts.minutesUntilStart, 14)
        return `还有14分钟上${notice.facts.name}，记得去${notice.facts.room}。`
      }
      if (notice.kind === 'exam') return `明天在${notice.facts.building}的${notice.facts.room}考试，你的座号是${notice.facts.seat}。`
      return `${notice.facts.date}上${notice.facts.sourceDate}的课，记得带好计算机网络教材。`
    },
  })
  await service.tick(Date.parse('2026-09-04T10:01:00+08:00'))
  await service.tick(Date.parse('2026-09-04T20:00:00+08:00'))
  await service.tick(Date.parse('2026-09-04T20:00:04+08:00'))
  assert.deepEqual(requested.map(n => n.kind), ['adjustment','course','exam','tomorrowCourses'])
  assert.ok(requested.every(n => n.now && !JSON.stringify(n.facts).includes('10001')))
  assert.equal(sent.length,8)
  assert.equal(sent.filter(s => s.message === '还有14分钟上软件工程，记得去第一教学楼 A101。').length,2)
  assert.equal(sent.filter(s => s.message.includes('你的座号是12')).length,2)
})

test('课程通知成文期间撤销权限后不会发给原收件人', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'schedule-cancel-'))
  t.after(() => fs.rm(directory, { recursive:true,force:true }))
  const config = {value:{courses:{allowedUsers:['10001'],reminderEnabled:true}}}
  const sent=[]
  const service = new ScheduleReminderService(config, {sendPrivate:async (...args)=>sent.push(args)}, logger,
    {all:()=>({courses:[course],exams:[]})}, {file:path.join(directory,'push.json'),composeNotice:async () => {
      config.value.courses.allowedUsers=[]
      return '准备上课。'
    }})
  await service.tick(Date.parse('2026-09-04T10:00:00+08:00'))
  assert.deepEqual(sent,[])
  assert.deepEqual(service.delivered,{})
})

test('在考前一小时内启动时只发送当前提醒，避免重复生成已过期的一天前通知', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'schedule-catchup-'))
  t.after(() => fs.rm(directory, {recursive: true, force: true}))
  const sent = []
  const config = {value:{courses:{allowedUsers:['10001'],reminderEnabled:true}}}
  const service = new ScheduleReminderService(config, {sendPrivate: async (_,text) => sent.push(text)}, logger,
    {all: () => ({courses:[],exams:[exam]})}, {file:path.join(directory,'push.json')})
  await service.tick(Date.parse('2026-09-05T09:15:00+08:00'))
  assert.equal(sent.length,1)
  assert.match(sent[0],/45 分钟/)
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
