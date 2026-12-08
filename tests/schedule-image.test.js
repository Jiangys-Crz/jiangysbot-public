import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { createCanvas, loadImage } from '@napi-rs/canvas'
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

test('不同汉字在标题、课程名和地点生成不同的字形', async () => {
  async function sample(char) {
    const course = { date: '2026-09-07', course_name: char, room_name: char, start_time: '08:00', end_time: '09:40' }
    const png = createWeeklyScheduleImage([course], course.date, char)
    const ctx = createCanvas(530, 430).getContext('2d')
    ctx.drawImage(await loadImage(png), 0, 0)
    // The Monday 08:00 course begins at y=283, with 26px between baselines.
    return [[40, 17, 120, 50], [174, 284, 200, 30], [174, 337, 200, 27]].map(rect =>
      Buffer.from(ctx.getImageData(...rect).data))
  }
  const [first, second] = await Promise.all(['课', '表'].map(sample))
  for (let i = 0; i < first.length; i++) assert.ok(!first[i].equals(second[i]))
})

test('无可用中文字形时向调用方报告渲染失败', () => {
  const moduleUrl = new URL('../src/schedule-image.js', import.meta.url).href
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { createWeeklyScheduleImage } from ${JSON.stringify(moduleUrl)}
    assert.throws(() => createWeeklyScheduleImage([], '2026-09-07'), /未找到支持中文的字体/)
  `], { env: { ...process.env, DISABLE_SYSTEM_FONTS_LOAD: '1' } })
})
