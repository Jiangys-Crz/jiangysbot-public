import assert from 'node:assert/strict'
import test from 'node:test'
import { createWeeklyScheduleImage, mondayOf, visibleScheduleDates, weekDates } from '../src/schedule-image.js'

test('本周课表图片覆盖七天并生成有效 PNG', () => {
  assert.deepEqual(weekDates('2026-09-07'), ['2026-09-07', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11', '2026-09-12', '2026-09-13'])
  const image = createWeeklyScheduleImage([
    { course_name: '软件工程', date: '2026-09-07', start_time: '08:00', end_time: '09:40', room_name: '第一教学楼 A101', teacher_name: '王老师' },
    { course_name: '计算机网络', date: '2026-09-09', start_time: '14:00', end_time: '15:40', room_name: '第二教学楼 B201', teacher_name: '李老师' },
  ], '2026-09-07')
  assert.equal(image.subarray(1, 4).toString(), 'PNG')
  assert.ok(image.length > 1000)
})

test('任意日期都能归到周一起始的自然周', () => {
  assert.equal(mondayOf('2026-09-07'), '2026-09-07')
  assert.equal(mondayOf('2026-09-13'), '2026-09-07')
  assert.equal(mondayOf('2026-08-31'), '2026-08-31')
  assert.equal(mondayOf('2026-09-06'), '2026-08-31')
  assert.equal(mondayOf('bad-date'), '')
})

test('周课表图片标题可自定义', () => {
  const image = createWeeklyScheduleImage([{ course_name: '高数', date: '2026-09-07', start_time: '08:00', end_time: '09:40', room_name: 'A', teacher_name: '张' }], '2026-09-07', '下周课程表（1/2）')
  assert.equal(image.subarray(1, 4).toString(), 'PNG')
})

test('课表图片按 07:30-22:30 真实时间轴渲染并留白空档', () => {
  const image = createWeeklyScheduleImage([
    { course_name: '早课', date: '2026-09-07', start_time: '08:00', end_time: '09:30', room_name: 'A', teacher_name: '甲' },
    { course_name: '晚课', date: '2026-09-07', start_time: '21:00', end_time: '22:00', room_name: 'B', teacher_name: '乙' },
  ], '2026-09-07', '下周课程表')
  assert.equal(image.readUInt32BE(16), 2100)
  // 固定 07:30-22:30 时间轴（每分钟 2px）后图片比紧凑排版高得多
  assert.ok(image.readUInt32BE(20) > 2000)
  assert.equal(image.subarray(1, 4).toString(), 'PNG')
})

test('周六周日没课时不显示对应列，有课才显示', () => {
  const week = weekDates('2026-09-07')
  assert.equal(visibleScheduleDates([{ date: week[0] }, { date: week[2] }], week[0]).length, 5)
  const withSaturday = visibleScheduleDates([{ date: week[5] }], week[0])
  assert.deepEqual(withSaturday, week.slice(0, 5).concat(week[5]))
  const withSundayOnly = visibleScheduleDates([{ date: week[6] }], week[0])
  assert.deepEqual(withSundayOnly, week.slice(0, 5).concat(week[6]))
  const withBoth = visibleScheduleDates([{ date: week[5] }, { date: week[6] }], week[0])
  assert.deepEqual(withBoth, week)
})
