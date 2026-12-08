import { createHash } from 'node:crypto'
import { weekdayLabel } from './utils.js'

const DAY = 86400000
const MAX_WEEKS = 53
const MAX_PERIOD = 24
const invalid = message => Object.assign(new Error(message), {status:400})
const textField = (value, label, required = false) => {
  if (value == null && !required) return ''
  if (typeof value !== 'string' || value.length > 256 || (required && !value.trim())) throw invalid('请核对' + label + '。')
  return value.trim().replace(/\s+/gu,' ')
}

function monday(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(date)) throw invalid('请填写学期第一周周一的日期。')
  const ms = Date.parse(date + 'T00:00:00Z')
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0,10) !== date || new Date(ms).getUTCDay() !== 1)
    throw invalid('学期起始日必须是有效的星期一。')
  return ms
}

function numbers(value, weeks) {
  const label = weeks ? '周次' : '节次'
  if (typeof value !== 'string' || value.length > 300) throw invalid('请核对' + label + '。')
  let input = value.normalize('NFKC').trim().replace(/[～~至–—]/gu,'-')
  if (input.startsWith('(') && input.endsWith(')')) input = input.slice(1,-1)
  input = input.replace(/(\d)\s+(?=\d)/gu,'$1,').replace(/\s*([-,、;；])\s*/gu,'$1').replace(/\s+/gu,'')
  const result = new Set()
  for (const token of input.split(/[,、;；]/u)) {
    const match = weeks ? token.match(/^(?:第)?(\d+)(?:-(\d+))?周?(?:\(([单双])周?\)|([单双])周?)?$/u)
      : token.match(/^(?:第)?(\d+)(?:-(\d+))?节?$/u)
    if (!match) throw invalid('无法识别' + label + '「' + value + '」。')
    const first = Number(match[1]), last = Number(match[2] || match[1]), max = weeks ? MAX_WEEKS : MAX_PERIOD
    if (first < 1 || first > last || last > max) throw invalid(label + '范围无效（1 至 ' + max + '）。')
    const parity = match[3] || match[4]
    const selected = []
    for (let n=first; n<=last; n++) if (!parity || (n % 2 === (parity === '单' ? 1 : 0))) selected.push(n)
    if (!selected.length) throw invalid('所填' + label + '没有对应日期。')
    for (const n of selected) result.add(n)
  }
  return [...result].sort((a,b)=>a-b)
}

function blocks(periods) {
  const ranges = []
  for (const n of numbers(periods,false)) {
    const last = ranges.at(-1)
    if (last && last[1]+1 === n) last[1] = n
    else ranges.push([n,n])
  }
  return ranges
}
const labelOf = ([a,b]) => a === b ? String(a) : a + '-' + b
const weekdayNumber = value => typeof value === 'number' || typeof value === 'string' && /^[1-7]$/.test(value) ? Number(value) : NaN

function calendarLesson(input, base) {
  const weekday = weekdayNumber(input?.weekday)
  if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) throw invalid('请选择课程所在的星期。')
  const dates = numbers(input.weeks,true).map(w => new Date(base+((w-1)*7+weekday-1)*DAY).toISOString().slice(0,10))
  return {name:textField(input.courseName,'课程名称',true),teacher:textField(input.teacher,'教师'),room:textField(input.room,'教室'),
    dates,ranges:blocks(input.periods)}
}

function clock(value) {
  if (typeof value !== 'string' || !/^([01]?\d|2[0-3]):[0-5]\d$/.test(value)) throw invalid('请填写有效的北京时间，如 08:00。')
  return value.padStart(5,'0')
}

function timeTable(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > MAX_PERIOD * (MAX_PERIOD+1) / 2) throw invalid('请核对各节次的上下课时间。')
  const boundaries = new Map(), times = new Map()
  for (const row of rows) {
    const spans = blocks(typeof row?.periods === 'string' ? row.periods : String(row?.period || ''))
    if (spans.length !== 1) throw invalid('作息表的每个时段需要是连续节次。')
    const [first,last] = spans[0], start = clock(row.start), end = clock(row.end)
    if (start >= end) throw invalid('下课时间必须晚于上课时间。')
    for (const [key,time] of [[first*2,start],[last*2+1,end]]) {
      if (boundaries.has(key) && boundaries.get(key) !== time) throw invalid('同一节次的上下课时间有冲突。')
      boundaries.set(key,time)
    }
    const periods = labelOf(spans[0])
    times.set(periods,{periods,start,end})
  }
  const ordered = [...boundaries].sort(([a],[b]) => a-b)
  if (ordered.some(([key,time],i) => i && (time < ordered[i-1][1] || (time === ordered[i-1][1] && key%2 === 1))))
    throw invalid('节次时间有重叠，请按实际上课顺序填写。')
  return {boundaries,times:[...times.values()]}
}

export function expandImageSchedule(payload) {
  const base = monday(payload?.startDate)
  const semesterName = textField(payload.semesterName,'学期')
  const {boundaries,times} = timeTable(payload.periodTimes)
  if (!Array.isArray(payload.lessons) || !payload.lessons.length || payload.lessons.length > 200) throw invalid('请确认需要导入的课程（1 至 200 项）。')
  const records = new Map()
  for (const [index,input] of payload.lessons.entries()) {
    try {
      const lesson = calendarLesson(input,base)
      for (const range of lesson.ranges) {
        const periods = labelOf(range), start = boundaries.get(range[0]*2), end = boundaries.get(range[1]*2+1)
        if (!start || !end) throw invalid('缺少第 ' + periods + ' 节的上下课时间。')
        for (const date of lesson.dates) {
          const key = [lesson.name,date,periods].join('\u0000')
          const course = {course_unique_id:'image:'+createHash('sha256').update(key).digest('hex'),semester_id:'',semester_name:semesterName,
            course_name:lesson.name,course_time:date+' '+start+'-'+end,teacher_name:lesson.teacher,room_name:lesson.room,
            date,weekday_name:weekdayLabel(date),start_time:start,end_time:end,adjusted:false}
          const existing = records.get(key)
          if (existing && (existing.room_name !== course.room_name || existing.teacher_name !== course.teacher_name))
            throw invalid('同一门课的时间相同，但教室或教师不同，请核对。')
          records.set(key,course)
        }
      }
      if (records.size > 10000) throw invalid('本次课程数量超过一万次，请分次导入。')
    } catch (error) {
      if (error.status === 400) throw invalid('第 ' + (index+1) + ' 项课程：' + error.message)
      throw error
    }
  }
  return {startDate:payload.startDate,semesterName,periodTimes:times,courses:[...records.values()]}
}

// A screenshot carries period numbers, while the crawler stores actual clocks.
// An unambiguous match in the same semester can prefill a review field. Leave
// seasonal or otherwise inconsistent clocks for the user to verify.
export function suggestPeriodTimes(startDate,lessons,courses) {
  if (!Array.isArray(lessons) || !lessons.length || lessons.length > 200) return []
  let base
  try { base = monday(startDate) } catch { return [] }
  const byNameDate = new Map()
  for (const course of courses) {
    const key = course.course_name + '\u0000' + course.date
    if (!byNameDate.has(key)) byNameDate.set(key,[])
    byNameDate.get(key).push(course)
  }
  const used = new Map(), matches = new Map()
  for (const input of lessons) {
    let lesson
    try { lesson = calendarLesson(input,base) } catch { continue }
    for (const date of lesson.dates) {
      const key = lesson.name + '\u0000' + date
      used.set(key,[...(used.get(key) || []),...lesson.ranges.map(labelOf)])
    }
  }
  for (const [key,ranges] of used) {
    const rows = byNameDate.get(key)
    if (new Set(ranges).size !== 1 || rows?.length !== 1) continue
    const row = rows[0]
    if (!/^\d\d:\d\d$/.test(row.start_time) || !/^\d\d:\d\d$/.test(row.end_time)) continue
    const period = ranges[0]
    if (!matches.has(period)) matches.set(period,new Set())
    matches.get(period).add(row.start_time + '/' + row.end_time)
  }
  return [...matches].filter(([,times]) => times.size === 1).map(([periods,times]) => {
    const [start,end] = [...times][0].split('/')
    return {periods,start,end}
  })
}
