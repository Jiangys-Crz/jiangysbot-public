import { extractQQ, shanghaiDate, shanghaiTime, textToList, weekdayLabel } from './utils.js'
import { examTimes } from './schedule-reminders.js'

function dateAt(offset = 0) { return shanghaiDate(new Date(Date.now() + offset * 86400000)) }
function dayAfter(date, days) { const [y, m, d] = String(date).split('-').map(Number); const value = new Date(Date.UTC(y, m - 1, d + days)); return value.toISOString().slice(0, 10) }
function normalize(text) { return String(text || '').toLowerCase().replace(/\s+/g, '') }
function weekRange(offset) { const dow = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'].indexOf(shanghaiTime().weekday); return { start: dateAt(-(dow < 0 ? 0 : dow) + offset * 7), end: dateAt(-(dow < 0 ? 0 : dow) + offset * 7 + 6) } }
// offset 周后星期几（1=周一…7=周日）的具体日期：以当前自然周的周一为基准推算。
function weekdayDate(offset, weekdayNumber) {
  const dow = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'].indexOf(shanghaiTime().weekday)
  const start = dateAt(-(dow < 0 ? 0 : dow))
  return dayAfter(start, offset * 7 + weekdayNumber - 1)
}
function clockMinutes(value) { const match = String(value || '').match(/^(\d{1,2}):(\d{2})$/); return match && Number(match[1]) * 60 + Number(match[2]) }
function examDateInText(text) {
  const token = /(?:(\d{4}|去年|今年|明年)(?:年|[-/.])?)?(\d{1,2})(?:月|[-/.])(\d{1,2})(?:日|号)?/gu
  const matches = [...text.matchAll(token)]
  if (!matches.length || matches.length > 2) return null
  const year = Number(dateAt().slice(0,4))
  function calendarDate(match, defaultYear) {
    const [, y, m, d] = match
    const yyyy = {去年:year-1,今年:year,明年:year+1}[y] || Number(y) || defaultYear
    const date = [yyyy,m.padStart(2,'0'),d.padStart(2,'0')].join('-')
    return dayAfter(date,0) === date ? date : null
  }
  const [first, second] = matches
  const start = calendarDate(first,year)
  if (!start) return null
  const afterFirst = first.index + first[0].length
  const tail = text.slice(afterFirst)
  const shortEnd = tail.match(/^(?:至|到|[～~—–-])(\d{1,2})[日号]/u)
  if (!second && !shortEnd) return {date:start,title:start+'考试'}
  if (second && !/^(?:至|到|[～~—–-])$/u.test(text.slice(afterFirst,second.index))) return null
  const endMatch = second || [null,null,first[2],shortEnd[1]]
  const endYear = Number(start.slice(0,4)) + (Number(endMatch[2]) < Number(first[2]) ? 1 : 0)
  const end = calendarDate(endMatch,endYear)
  if (!end || end < start) return null
  return {range:{start,end},title:start+' 至 '+end+' 考试'}
}
const TABLE = {
  TodayCourse: { title: '今日课程', kind: 'course', emoji: '📅', unit: '节' }, TomorrowCourse: { title: '明日课程', kind: 'course', emoji: '📅', unit: '节' }, AllCourse: { title: '全部课程', kind: 'course', emoji: '📅', unit: '节' },
  TodayExams: { title: '今日考试', kind: 'exam', emoji: '📝', unit: '场' }, TomorrowExams: { title: '明日考试', kind: 'exam', emoji: '📝', unit: '场' }, AllExams: { title: '考试安排', kind: 'exam', emoji: '📝', unit: '场' },
}
export function detectCourseQuery(text, recentDays = 7) {
  const t = normalize(text)
  const exam = /考试|测验|考表|考(?:的?是)?(?:什么|啥|几门|哪(?:一|几)?门)|(?:有没有|要不要|有|要)考(?:[吗么呢不]|[？?。！!]|$)/.test(t)
  const course = /课程|课表|上课|(?:什么|啥|哪些|哪一?门|哪一?节|几门|几节)课|有没有课|有课[吗么呢不嘛]|没课/.test(t)
  if (/课程帮助|怎么查课|查询帮助/.test(t)) return { help: true, strict: true }
  const exact = t.match(/^(\d{4}-\d{2}-\d{2})(课程|考试)$/)
  if (exact) return { api: exam ? 'AllExams' : 'AllCourse', date: exact[1], title: exact[0], strict: true }
  const calendar = exam && examDateInText(t)
  if (calendar) return {api:'AllExams',...calendar,strict:true}
  for (const [word, offset] of [['大后天', 3], ['后天', 2]]) if (t.includes(word) && (exam || course)) return { api: exam ? 'AllExams' : 'AllCourse', date: dateAt(offset), title: `${word}${exam ? '考试' : '课程'}`, strict: true }
  if (/明日|明天|明儿/.test(t) && (exam || course)) return { api: exam ? 'TomorrowExams' : 'TomorrowCourse', strict: true }
  if (!exam && /(?:接下来|之后|后面|剩下|剩余|还剩|待上).{0,8}(?:课程|课)|(?:课程|课).{0,8}(?:接下来|之后|后面|剩下|剩余|还剩|待上)/.test(t)) return { api: 'TodayCourse', title: '今日剩余课程', remaining: true, strict: true }
  // “下节/下下节/下下下节（什么课）”：按“还没开始上课”的顺序取第 1/2/3 节；
  // 今天的课上完后会跨天顺延到之后有课的日子。
  if (!exam) {
    const nextClass = t.match(/^(?:(?:那|那么|再|还有)?)(下{1,3}一?节)(?:课|的课)?[。？！!?？呢啊呀吧]*$/)
      || t.match(/^(?:(?:那|那么|再|还有)?)(下{1,3}一?节)(?:课|的课)?(?:是|上|上的是|有)?(?:什么课|什么|啥课|啥|哪些课|哪些|有没有课|有课吗|课吗|没课吗|没课|几节课)[。？！!?？呢啊呀吧]*$/)
    if (nextClass) { const count = (nextClass[1].match(/下/g) || []).length; return { api: 'AllCourse', nextClass: count, title: `${'下'.repeat(count)}节课`, strict: true } }
  }
  // 支持“这周有什么课”之后的“下周呢”这类纯时间追问。
  if (/^(?:下下(?:周|星期|礼拜))(?:呢|有吗|怎么样)?$/.test(t)) return { api: 'AllCourse', range: weekRange(2), title: '下下周课程', weeklySchedule: true, strict: true }
  if (/^(?:下周|下星期|下个星期|下礼拜)(?:呢|有吗|怎么样)?$/.test(t)) return { api: 'AllCourse', range: weekRange(1), title: '下周课程', weeklySchedule: true, strict: true }
  if (/^(?:这周|本周|这星期|这个星期)(?:呢|有吗|怎么样)?$/.test(t)) { const range = weekRange(0); if (range.start < dateAt()) range.start = dateAt(); return { api: 'AllCourse', range, title: '本周课程', weeklySchedule: true, strict: true } }
  if (/今日|今天|今儿/.test(t) && (exam || course)) return { api: exam ? 'TodayExams' : 'TodayCourse', strict: true }
  if (/最近|近期|这几天/.test(t) && (exam || course)) return { api: exam ? 'AllExams' : 'AllCourse', range: { start: dateAt(), end: dateAt(recentDays) }, title: `最近${exam ? '考试' : '课程'}`, strict: true }
  // 先精确处理“下周六 / 下下周周六 / 这周五”这类按周几的日子，再退回整周判定，
  // 避免“下下周课程”被“下周”子串误判成下周。
  const weekDayPhrase = t.match(/(下下|下|这|本)?(?:周|星期|礼拜)(?:的)?(?:周|星期|礼拜)?([一二三四五六日天])/)
  if (weekDayPhrase && (exam || course)) {
    const offset = weekDayPhrase[1] === '下下' ? 2 : weekDayPhrase[1] === '下' ? 1 : 0
    const weekdayNumber = '一二三四五六日'.indexOf(weekDayPhrase[2].replace('天', '日')) + 1
    return { api: exam ? 'AllExams' : 'AllCourse', date: weekdayDate(offset, weekdayNumber), title: `${weekDayPhrase[0]}${exam ? '考试' : '课程'}`, strict: true }
  }
  if (/(?:下下(?:周|星期|礼拜))/.test(t) && (exam || course)) return { api: exam ? 'AllExams' : 'AllCourse', range: weekRange(2), title: `下下${exam ? '周考试' : '周课程'}`, weeklySchedule: !exam, strict: true }
  if (/这周|本周|这星期|这个星期/.test(t) && (exam || course)) { const range = weekRange(0); return { api: exam ? 'AllExams' : 'AllCourse', range, title: `本周${exam ? '考试' : '课程'}`, weeklySchedule: !exam, strict: true } }
  if (/下周|下星期|下个星期|下礼拜/.test(t) && (exam || course)) return { api: exam ? 'AllExams' : 'AllCourse', range: weekRange(1), title: `下周${exam ? '考试' : '课程'}`, weeklySchedule: !exam, strict: true }
  const commands = ['TodayCourse', 'TomorrowCourse', 'AllCourse', 'AllExams', 'TodayExams', 'TomorrowExams']; const command = commands.find((c) => t.includes(c.toLowerCase())); if (command) return { api: command, strict: true }
  if (exam && /历史考试|之前的考试|过去的考试|考过的|已结束的?考试|考试历史/.test(t)) return { api:'AllExams', examScope:'past', title:'历史考试', strict:true }
  if (/所有|全部/.test(t) && exam) return { api:'AllExams', examScope:'all', title:'全部考试', strict:true }
  if (/所有|全部/.test(t) && course) return { api:'AllCourse', strict:true }
  if (/课表|有什么课|课程安排/.test(t)) return { api: 'TodayCourse', strict: true }
  if (/考试安排|考表/.test(t) || /^(?:请|麻烦)?(?:帮我)?(?:查(?:一下|查|看|询)?|看(?:一下|看)?|列出)?(?:我的?|接下来)?(?:还有|有)?(?:哪些|什么)?考试(?:信息|时间)?(?:吗|呢)?[？?。！!]*$/u.test(t)) {
    return { api:'AllExams', examScope:'upcoming', title:'待考安排', strict:true }
  }
  return null
}
function itemDate(item, kind) { return String(kind === 'course' ? item.date || item.course_time || '' : item.exam_time || '').match(/\d{4}-\d{2}-\d{2}/)?.[0] }

// A teacher/room belongs to an actual course. A date narrows the search
// when supplied, but isn't required to look up a named subject.
export function courseDetailQuery(text, call, last) {
  const detail = call.detail || (/老师|任课教师|谁(?:来)?教/.test(text) ? 'teacher' :
    /教室|在哪(?:儿|里)?上|上课地点/.test(text) ? 'room' : '')
  if (!detail) return null
  const period = text.match(/\d{4}-\d{2}-\d{2}|大后天|后天|今天|今日|明天|明日|下{1,3}(?:一)?节|(?:(?:这|本|下下?)个?)?(?:周|星期|礼拜)[一二三四五六日天]|本周|这周|下下周|下周/)?.[0]
  const scope = period && detectCourseQuery(period.startsWith('下') && period.endsWith('节') ? period : period+'课程')
  const quote = normalize(text)
  let name = [call.courseName,call.args].find(value => typeof value === 'string' && value.trim() && value !== period &&
    value !== '全部' && quote.includes(normalize(value)) && !/老师|教师|谁教|教室|上课地点|哪|[？?]/.test(value))?.trim()
  if (!name) {
    const phrase = (period ? text.replace(period,'') : text).replace(/^(?:请问|请|那|我想知道|帮我查一下|查一下|我(?:的)?|课表里(?:的)?)+/u,'').trim()
    name = phrase.match(/^(.{1,65}?)(?:这门课|这节课|课)?(?:的)?(?:老师|任课教师|是谁教|谁教|在哪(?:儿|里)?上|在哪(?:个)?教室|的?上课地点)/u)?.[1]?.trim()
  }
  if (/^(?:(?:这|那|哪)(?:些|门|节)?|的)?(?:上课|课表|课程|课)?(?:分别|都|各自)?的?$|^是$|[，,？！?]/u.test(name || '')) name=''
  const prior = last?.kind === 'course' ? last : null
  if (call.selectedCourse && prior?.pendingDetail === detail && prior.courseNames?.includes(call.selectedCourse)) name=call.selectedCourse
  const meta = scope || ((!name || call.selectedCourse) && prior?.courseScope) || {api:'AllCourse'}
  return {...meta, detail, courseName:name || '', previousNames:!name && !scope ? prior?.courseNames || [] : [],
    allMatches:/分别|各自|每门|这些课|都在哪/.test(text)}
}

function courseDetailText(payload) {
  const {detail, courseName, previousNames = [], queryDate, range} = payload._meta
  let rows = payload.courses
  if (courseName) {
    const name = normalize(courseName)
    const exact = rows.filter(row => normalize(row.course_name) === name)
    rows = exact.length ? exact : rows.filter(row => normalize(row.course_name).includes(name))
  } else if (previousNames.length) {
    rows = rows.filter(row => previousNames.includes(row.course_name))
  } else if (!queryDate && !range && !payload._meta.nextClass) {
    return {text:'你想问哪门课？告诉我课名或简称就行。', names:[]}
  }
  const names = [...new Set(rows.map(row=>row.course_name).filter(Boolean))]
  if (!names.length) return {text:`课表里没找到${queryDate ? queryDate+'的' : ''}${courseName ? '「'+courseName+'」' : '这门课'}的记录。`, names}
  if (names.length > 1 && (courseName || previousNames.length) && !payload._meta.allMatches) {
    return {text:'匹配到几门课：'+names.join('、')+'。你想问哪一门？', names, pendingDetail:detail}
  }
  const field = detail === 'teacher' ? 'teacher_name' : 'room_name'
  const label = detail === 'teacher' ? '任课教师' : '上课地点'
  const facts = names.map(name => {
    const values = [...new Set(rows.filter(row=>row.course_name===name).map(row=>String(row[field] || '').trim()).filter(Boolean))]
    return name+'的'+label+(values.length ? '：'+values.join('、') : '在课表中未填写')+'。'
  })
  return {text:facts.join('\n'), names}
}
function examHasEnded(item, current) {
  const date = itemDate(item,'exam')
  if (!date) return null
  if (date !== current.date) return date < current.date
  const times = examTimes(item)
  // A date-only exam stays visible for the entire day.
  return Boolean(times && clockMinutes(times.end) <= current.hour * 60 + current.minute)
}
function dash(value) { return value == null || String(value).trim() === '' ? '—' : String(value).trim() }
// 日期文案统一带上周几：2026-09-07（周一）。无日期时原样返回占位符。
function dateWithWeekday(value) {
  const date = dash(value); const week = weekdayLabel(value)
  return week ? `${date}（${week}）` : date
}
// 考试时间文本里的首个日期追加周几，其余内容原样保留。
function timeWithWeekday(value) {
  return dash(value).replace(/(\d{4}-\d{2}-\d{2})/, (date) => `${date}（${weekdayLabel(date)}）`)
}

export class CourseService {
  constructor(config, logger, store) { this.config = config; this.logger = logger; this.store = store }
  allowed(userId) { return textToList(this.config.value.courses.allowedUsers).map(extractQQ).includes(String(userId)) }
  help() {
    const scope = this.config.value.courses.onlyDirect ? '（仅限私聊）' : ''
    return `📚 课程查询说明${scope}\n\n/course —— 今日课程\n/course 本周 —— 本周课表\n/course 下节 —— 下一节课\n/exam —— 今日考试\n/exam 下周 —— 下周考试\n\n也可以直接问“后天有什么课”“这周有什么考试”。周课表会按周返回图片，单日查询以文字列出。`
  }
  async query(meta, now = new Date()) {
    const startedAt = Date.now(); const payload = this.store.query(meta.api, now); const base = TABLE[meta.api]; const key = base.kind === 'course' ? 'courses' : 'exams'; let list = Array.isArray(payload[key]) ? payload[key] : []
    if (meta.date) list = list.filter((item) => itemDate(item, base.kind) === meta.date)
    if (meta.range) list = list.filter((item) => { const date = itemDate(item, base.kind); return date && date >= meta.range.start && date <= meta.range.end })
    const currentTime = shanghaiTime(now)
    if (meta.examScope === 'upcoming' || meta.examScope === 'past') {
      list = list.filter(item => examHasEnded(item,currentTime) === (meta.examScope === 'past'))
    }
    const queryDate = meta.date || (meta.api.startsWith('Today') ? currentTime.date : meta.api.startsWith('Tomorrow') ? dayAfter(currentTime.date, 1) : undefined)
    if (meta.remaining && base.kind === 'course') {
      const nowMinutes = currentTime.hour * 60 + currentTime.minute
      list = list.filter((item) => {
        const end = clockMinutes(item.end_time || item.start_time)
        return end != null && end > nowMinutes
      }).map((item) => {
        const start = clockMinutes(item.start_time); const end = clockMinutes(item.end_time)
        return { ...item, status: start != null && start <= nowMinutes && (end == null || end > nowMinutes) ? '正在进行' : '未开始' }
      })
    }
    // 下节/下下节/下下下节：只统计“还没开始上课”的课（已开始或已结束的不算），
    // 今天的课上完后顺延到之后有课的日子，按 时间+开始时刻 排序取第 N 节。
    if (meta.nextClass && base.kind === 'course') {
      const nowMinutes = currentTime.hour * 60 + currentTime.minute
      const upcoming = list.filter((item) => {
        const date = itemDate(item, 'course'); const start = clockMinutes(item.start_time)
        if (!date || start == null) return false
        if (date < currentTime.date) return false
        if (date === currentTime.date && start <= nowMinutes) return false
        return true
      })
      meta = { ...meta, upcomingTotal: upcoming.length }
      const picked = upcoming[Math.max(0, Number(meta.nextClass) - 1)]
      list = picked ? [picked] : []
    }
    this.logger.info('JiangysBot/Course', `local query api=${meta.api} items=${list.length} elapsed=${Date.now() - startedAt}ms`)
    return { ...payload, [key]: list, _meta: { ...base, ...meta, queryDate, currentTime: currentTime.text } }
  }
  format(payload) {
    const meta = payload._meta
    const list = meta.kind === 'course' ? payload.courses || [] : payload.exams || []
    if (!list.length) {
      if (meta.examScope === 'upcoming') return '目前没有查到已排期且尚未结束的考试。'
      if (meta.examScope === 'past') return '目前没有查到已结束的考试记录。'
      const date = meta.queryDate ? ` · ${dateWithWeekday(meta.queryDate)}` : ''
      const subject = meta.kind === 'exam' ? '考试安排' : meta.remaining ? '尚未结束的课程' : '课程安排'
      return `${meta.emoji} ${meta.title || '暂无安排'}${date}\n当前课表中暂未查到${subject}。`
    }
    const lines = list.map((item, i) => meta.kind === 'course' ? [
      `${i + 1}. ${dash(item.course_name)}`,
      `   日期：${dateWithWeekday(item.date)}`,
      `   时间：${dash(item.start_time)}-${dash(item.end_time)}`,
      `   教室：${dash(item.room_name)}`,
      `   老师：${dash(item.teacher_name)}`,
      item.sourceDate ? `   调休：上 ${item.sourceDate} 的课` : null,
      item.status ? `   状态：${item.status}` : null,
    ].filter(Boolean).join('\n') : [
      `${i + 1}. ${dash(item.course_name)}`,
      `   时间：${timeWithWeekday(item.exam_time)}`,
      `   教室：${dash(item.room)}`,
      `   座位：${dash(item.seat_number)}`,
      `   校区：${dash(item.campus)}`,
    ].join('\n'))
    return `${meta.emoji} ${meta.title}（${list.length} ${meta.unit}）\n\n${lines.join('\n\n')}`
  }
  detail(payload) { return courseDetailText(payload) }
  aiPrompt(payload) { return `用户询问${payload._meta.title}。当前系统时间为${payload._meta.currentTime}。数据如下：${JSON.stringify(payload)}\n请用日常说话风格完整列出每条信息。课程列名称、时间、教室、老师；考试列名称、时间、教室、座位、校区。若数据带有“状态”，请如实说明正在进行或未开始；“今日剩余课程”数据已按当前时间过滤，不能补充已结束课程。不要提接口或 JSON。` }
}
