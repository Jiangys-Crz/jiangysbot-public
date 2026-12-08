import assert from 'node:assert/strict'
import test from 'node:test'
import { CourseService, courseDetailQuery, detectCourseQuery } from '../src/courses.js'
import { CourseStore } from '../src/course-store.js'

test('识别中英文课程命令', () => {
  assert.equal(detectCourseQuery('今天有什么课').api, 'TodayCourse')
  assert.equal(detectCourseQuery('TomorrowExams').api, 'TomorrowExams')
  assert.equal(detectCourseQuery('所有考试').api, 'AllExams')
  assert.equal(detectCourseQuery('下周呢').title, '下周课程')
  const weekly = detectCourseQuery('给我本周课表')
  assert.equal(weekly.weeklySchedule, true)
  assert.equal(weekly.range.end >= weekly.range.start, true)
  const remaining = detectCourseQuery('接下来还有哪些课')
  assert.equal(remaining.api, 'TodayCourse')
  assert.equal(remaining.remaining, true)
  assert.equal(remaining.title, '今日剩余课程')
})

test('识别口语化的课程问法', () => {
  for (const text of ['明天什么课', '明天上什么课', '明天啥课', '明天有课吗', '明天有没有课', '明天没课吗', '明天几节课', '麻烦看看明天上哪门课', '明儿上啥课呀', '明天还有哪些课没上', '明天还剩什么课']) {
    assert.equal(detectCourseQuery(text).api, 'TomorrowCourse', text)
  }
  for (const text of ['今天什么课', '今天啥课', '今天有没有课']) assert.equal(detectCourseQuery(text).api, 'TodayCourse', text)
  assert.equal(detectCourseQuery('后天什么课').title, '后天课程')
})

test('口语化的考试查询使用对应日期和考试数据', () => {
  for (const text of ['明天有考试吗', '明天有测验吗', '明天考什么', '明儿考几门？', '明天有考吗', '帮我查查明天考哪门']) {
    assert.equal(detectCourseQuery(text).api, 'TomorrowExams', text)
  }
  assert.equal(detectCourseQuery('今儿考啥').api, 'TodayExams')
  assert.equal(detectCourseQuery('后天有考试吗').title, '后天考试')
})

test('按北京时间查询次日课表和考试，缺少记录时明确回答查询日期和数据范围', async () => {
  const config = { value: { courses: { allowedUsers: [] } } }
  const logger = { info() {} }
  const store = new CourseStore(config, logger)
  store.data.courses = [{ course_name: '已有课程', date: '2026-12-02', start_time: '08:00' }]
  store.data.exams = [{ course_name: '已有考试', exam_time: '2026-12-02 08:00~09:40' }]
  const service = new CourseService(config, logger, store)
  const now = new Date('2026-12-01T16:05:00.000Z') // 北京时间 12 月 2 日 00:05
  const courses = await service.query(detectCourseQuery('明天上什么课'), now)
  const exams = await service.query(detectCourseQuery('明天有考试吗'), now)
  assert.deepEqual(courses.courses, [])
  assert.deepEqual(exams.exams, [])
  assert.match(service.format(courses), /明日课程 · 2026-12-03（周四）\n当前课表中暂未查到课程安排/)
  assert.match(service.format(exams), /明日考试 · 2026-12-03（周四）\n当前课表中暂未查到考试安排/)
})

test('泛问我的考试信息只返回尚未结束的已排期考试，仍可单独查历史或指定日期', async () => {
  const config={value:{courses:{allowedUsers:[]}}}, logger={info(){}}
  const store=new CourseStore(config,logger)
  store.data.exams=[
    {course_name:'过去',exam_time:'2026-12-01 16:10~17:40'},
    {course_name:'刚结束',exam_time:'2026-12-07 08:00–09:00'},
    {course_name:'进行中',exam_time:'2026-12-07 08:30~10:00'},
    {course_name:'仅定日期',exam_time:'2026-12-07'},
    {course_name:'下月',exam_time:'2027-01-08 13:30~15:00'},
  ]
  const service=new CourseService(config,logger,store)
  const now=new Date('2026-12-07T01:00:00Z')
  const query=text=>service.query(detectCourseQuery(text),now)
  const names=async text=>(await query(text)).exams.map(exam=>exam.course_name)
  assert.deepEqual(await names('我的考试信息'),['仅定日期','进行中','下月'])
  assert.deepEqual(await names('给我讲讲我的考试安排吧'),['仅定日期','进行中','下月'])
  assert.deepEqual(await names('查看历史考试'),['过去','刚结束'])
  assert.deepEqual(await names('全部考试'),['过去','仅定日期','刚结束','进行中','下月'])
  assert.deepEqual(await names('2026-12-01考试'),['过去'])
  assert.deepEqual(await names('查一下2026年12月1日的全部考试'),['过去'])
  assert.deepEqual(await names('2026年12月8日有历史考试吗'),[])
  assert.deepEqual(await names('2026-12-01至2026-12-06考试'),['过去'])
  store.data.exams.splice(1)
  assert.match(service.format(await query('我的考试信息')),/没有查到已排期且尚未结束的考试/)
})

test('下周六/下下周周六按周几定位日期，下下周不误判成下周', () => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())
  const [year, month, day] = today.split('-').map(Number)
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay() // 0=周日
  const mondayDaysAgo = (weekday + 6) % 7
  const weekStart = new Date(Date.UTC(year, month - 1, day - mondayDaysAgo)).toISOString().slice(0, 10)
  const addDays = (date, days) => { const [y, m, d] = date.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10) }
  const nextSaturday = detectCourseQuery('下周六有什么课')
  assert.equal(detectCourseQuery('2026-12-03考试').date, '2026-12-03')
  assert.equal(detectCourseQuery('周天课程').date, addDays(weekStart, 6))
  assert.equal(nextSaturday.date, addDays(weekStart, 7 + 5))
  assert.equal(nextSaturday.title, '下周六课程')
  const nextNextSaturday = detectCourseQuery('下下周周六有什么课')
  assert.equal(nextNextSaturday.date, addDays(weekStart, 14 + 5))
  assert.deepEqual(nextNextSaturday.range, undefined)
  const weekAfter = detectCourseQuery('下下周课程')
  assert.equal(weekAfter.title, '下下周课程')
  assert.equal(weekAfter.weeklySchedule, true)
  assert.deepEqual(weekAfter.range, { start: addDays(weekStart, 14), end: addDays(weekStart, 20) })
  const pure = detectCourseQuery('下下周呢')
  assert.equal(pure.title, '下下周课程')
  assert.equal(pure.range.start, addDays(weekStart, 14))
  const nextWeek = detectCourseQuery('下周课程')
  assert.equal(nextWeek.title, '下周课程')
  assert.equal(nextWeek.range.start, addDays(weekStart, 7))
})

test('课程格式会完整保留每一节课程', () => {
  const service = new CourseService({ value: { courses: { allowedUsers: [] } } }, { info() {} }, {})
  const text = service.format({
    courses: [
      { course_name: '第一节', date: '2026-09-07', start_time: '08:00', end_time: '09:40', room_name: 'A101', teacher_name: '张老师' },
      { course_name: '第二节', date: '2026-09-08', start_time: '10:15', end_time: '11:55', room_name: 'B201', teacher_name: '李老师' },
    ],
    _meta: { kind: 'course', emoji: '📅', title: '明日课程', unit: '节' },
  })
  assert.match(text, /第一节/)
  assert.match(text, /第二节/)
  assert.match(text, /张老师/)
  assert.match(text, /李老师/)
  assert.match(text, /日期：2026-09-07（周一）\n   时间：08:00-09:40\n   教室：A101\n   老师：张老师/)
})

test('普通聊天不误触发课程查询', () => {
  assert.equal(detectCourseQuery('今天心情不错'), null)
})

test('剩余课程按当前时分排除已结束课程，并标记进行中课程', async () => {
  const store = {
    query() {
      return { courses: [
        { course_name: '已结束', start_time: '08:00', end_time: '09:40' },
        { course_name: '正在上', start_time: '10:15', end_time: '11:55' },
        { course_name: '下午课', start_time: '14:00', end_time: '15:40' },
      ] }
    },
  }
  const service = new CourseService({ value: { courses: { allowedUsers: [] } } }, { info() {} }, store)
  const payload = await service.query(detectCourseQuery('接下来还有哪些课'), new Date('2026-09-06T10:30:00+08:00'))
  assert.deepEqual(payload.courses.map((item) => item.course_name), ['正在上', '下午课'])
  assert.deepEqual(payload.courses.map((item) => item.status), ['正在进行', '未开始'])
  assert.match(payload._meta.currentTime, /上午10:30/)
})

test('识别下节/下下节/下下下节课程问法', () => {
  const next = (text) => detectCourseQuery(text)
  assert.deepEqual({ api: next('下节什么课').api, nextClass: next('下节什么课').nextClass, title: next('下节什么课').title }, { api: 'AllCourse', nextClass: 1, title: '下节课' })
  assert.equal(next('下节课').nextClass, 1)
  assert.equal(next('下节课').strict, true)
  assert.equal(next('下一节课是什么').nextClass, 1)
  assert.equal(next('那下节课呢').nextClass, 1)
  assert.equal(next('下节有课吗').nextClass, 1)
  assert.equal(next('下下节什么课').nextClass, 2)
  assert.equal(next('下下节课').nextClass, 2)
  assert.equal(next('下下节课呢').nextClass, 2)
  assert.equal(next('下下下节课').nextClass, 3)
  assert.equal(next('明天什么课').api, 'TomorrowCourse')
  assert.equal(next('晚自习下节课换教室'), null)
  assert.equal(next('下节课不想上了'), null)
})

test('下节/下下节按未开始课程取第 1、2 节，今天没课顺延到明天', async () => {
  const store = {
    query() {
      return { courses: [
        { course_name: '早八高数', date: '2026-09-07', start_time: '08:00', end_time: '09:40' },
        { course_name: '正在进行英语', date: '2026-09-07', start_time: '10:15', end_time: '11:55' },
        { course_name: '下午线代', date: '2026-09-07', start_time: '14:00', end_time: '15:40' },
        { course_name: '明天物理', date: '2026-09-08', start_time: '08:00', end_time: '09:40' },
        { course_name: '明天化学', date: '2026-09-08', start_time: '10:15', end_time: '11:55' },
      ] }
    },
  }
  const service = new CourseService({ value: { courses: { allowedUsers: [] } } }, { info() {} }, store)
  // 2026-09-07 12:30（周一）：早八已结束、英语正进行，都不算“还没开始”的课。
  const now = new Date('2026-09-07T04:30:00.000Z')
  const nextClass = await service.query(detectCourseQuery('下节什么课'), now)
  assert.deepEqual(nextClass.courses.map((item) => item.course_name), ['下午线代'])
  assert.equal(nextClass._meta.upcomingTotal, 3)
  const nextNext = await service.query(detectCourseQuery('下下节什么课'), now)
  assert.deepEqual(nextNext.courses.map((item) => item.course_name), ['明天物理'])
  assert.equal(nextNext._meta.upcomingTotal, 3)
  // 晚上课程结束后问“下节”，跨天顺延到明天第一节。
  const evening = new Date('2026-09-07T12:00:00.000Z') // 20:00
  const late = await service.query(detectCourseQuery('下节什么课'), evening)
  assert.deepEqual(late.courses.map((item) => item.course_name), ['明天物理'])
  assert.equal(late._meta.upcomingTotal, 2)
})


test('按课程简称查任课教师和教室，识别重名、空字段与有日期的查询', async () => {
  const courses = [
    {course_name:'概率论基础', date:'2026-12-09', teacher_name:'李老师', room_name:'A101'},
    {course_name:'概率论基础', date:'2026-12-16', teacher_name:'李老师', room_name:'B201'},
    {course_name:'概率论实验', date:'2026-12-10', teacher_name:'', room_name:'实验室'},
  ]
  const service = new CourseService({}, {info(){}}, {query:()=>({courses})})
  async function ask(text, call = {}, prior = null) {
    const meta=courseDetailQuery(text,call,prior)
    return service.detail(await service.query(meta))
  }
  assert.match((await ask('概率论老师是谁',{courseName:'概率论',detail:'teacher'})).text,/匹配到几门课/)
  assert.deepEqual(await ask('概率论基础老师是谁',{args:'概率论基础'}), {text:'概率论基础的任课教师：李老师。',names:['概率论基础']})
  assert.match((await ask('概率论实验老师是谁')).text,/未填写/)
  assert.match((await ask('概率论基础2026-12-09在哪上')).text,/A101/)
  assert.doesNotMatch((await ask('概率论基础2026-12-09在哪上')).text,/B201|实验室/)
  assert.match((await ask('2026-12-16哪门课在哪里上',{detail:'room'})).text,/B201/)
  const previous={kind:'course',courseNames:['概率论基础'],courseScope:{api:'AllCourse',date:'2026-12-09'}}
  assert.equal((await ask('那这门课在哪里上？',{detail:'room'},previous)).text,'概率论基础的上课地点：A101。')
  assert.match((await ask('这门课的老师是谁？',{detail:'teacher'})).text,/哪门课/)
  assert.match((await ask('天文课老师是谁',{courseName:'概率论基础',detail:'teacher'},previous)).text,/没找到/)
})
