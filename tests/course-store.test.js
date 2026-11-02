import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { CourseStore, dedupeCourses, dedupeExams, removeCoursesCoveredByExams } from '../src/course-store.js'
import { addMinutes, needsSummerAdjustment } from '../src/course-crawler.js'

const logger = { info() {}, warn() {} }
const config = { value: { courses: { updateTimeoutMs: 1000 } } }
const course = { course_unique_id: '1_2026-09-01_08:00', semester_id: '1', semester_name: '2026 秋', course_name: '软件工程', course_time: '2026-09-01 08:00-09:40', teacher_name: '王老师', room_name: 'A101', date: '2026-09-01', weekday_name: '周二', start_time: '08:00', end_time: '09:40', adjusted: false }
const exam = { id: 'exam_1', course_name: '软件工程考试', exam_time: '2026-09-01 08:00~09:40', room: 'A101', seat_number: '12', building: '一教', campus: '校本部' }

test('课表和考试按业务字段去重，并由考试覆盖同时间课程', () => {
  assert.equal(dedupeCourses([course, { ...course, course_unique_id: 'duplicate' }]).length, 1)
  assert.equal(dedupeExams([exam, { ...exam, id: 'duplicate' }]).length, 1)
  assert.equal(removeCoursesCoveredByExams([course], [exam]).length, 0)
})

test('夏令时规则调整下午课程', () => {
  assert.equal(needsSummerAdjustment('2026-05-01', '13:00'), true)
  assert.equal(needsSummerAdjustment('2026-10-02', '13:00'), false)
  assert.equal(addMinutes('15:40', 30), '16:10')
})

test('本地课表可增量更新、持久化并生成日历', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-course-')); t.after(() => fs.rm(directory, { recursive: true, force: true }))
  let version = 1
  const crawler = async () => ({ courses: [{ ...course, room_name: version === 1 ? 'A101' : 'A102' }], exams: [], semesterId: '1', semesterName: '2026 秋' })
  const store = await new CourseStore(config, logger, { file: path.join(directory, 'course-data.json'), crawler }).init()
  const first = await store.update('direct', {}); assert.equal(first.courses_new, 1); assert.equal(first.courses_updated, 0)
  version = 2; const second = await store.update('direct', {}); assert.equal(second.courses_new, 0); assert.equal(second.courses_updated, 1)
  assert.equal(store.query('AllCourse').courses[0].room_name, 'A102')
  assert.match(store.ics(), /BEGIN:VCALENDAR/); assert.match(store.ics(), /SUMMARY:软件工程/)
  const reloaded = await new CourseStore(config, logger, { file: path.join(directory, 'course-data.json'), crawler }).init(); assert.equal(reloaded.all().courses[0].room_name, 'A102')
})

test('调休替换目标日且保持原始数据，查询日历同步，更新和重启后保留并支持恢复', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-adjustment-')); t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const other = { ...course, date: '2026-09-02', course_unique_id: '2', course_name: '计算机网络', course_time: '2026-09-02 08:00-09:40' }
  const crawler = async () => ({ courses: [course, other], exams: [{ ...exam, exam_time: '2026-09-03 08:00~09:40' }] })
  const file = path.join(directory, 'courses.json'); const store = await new CourseStore(config, logger, { file, crawler }).init()
  await store.update('direct', {})
  await store.setAdjustment('2026-09-01', '2026-09-02')
  const adjusted = store.query('TodayCourse', new Date('2026-09-01T00:00:00+08:00')).courses
  assert.equal(adjusted.length, 1); assert.equal(adjusted[0].course_name, '计算机网络'); assert.equal(adjusted[0].sourceDate, '2026-09-02')
  assert.equal(adjusted[0].date, '2026-09-01'); assert.equal(adjusted[0].weekday_name, '周二')
  assert.equal(store.data.courses[0].course_name, '软件工程')
  assert.match(store.ics(), /SUMMARY:\[调休\] 计算机网络/)
  assert.match(store.ics(), /DTSTART;TZID=Asia\/Shanghai:20260901T080000/)
  await store.setAdjustment('2026-09-02', '2026-09-01')
  assert.equal(store.all().courses.find((item) => item.date === '2026-09-02').course_name, '软件工程')
  await store.update('direct', {})
  const reloaded = await new CourseStore(config, logger, { file, crawler }).init()
  assert.equal(reloaded.all().adjustments.length, 2)
  assert.equal(reloaded.all().exams[0].exam_time, '2026-09-03 08:00~09:40')
  await reloaded.removeAdjustment('2026-09-01')
  assert.equal(reloaded.all().courses.find((item) => item.date === '2026-09-01').course_name, '软件工程')
  await assert.rejects(reloaded.setAdjustment('2026-02-30', '2026-09-01'), { status: 400 })
  await assert.rejects(reloaded.setAdjustment('2026-09-01', '2026-09-01'), { status: 400 })
})
