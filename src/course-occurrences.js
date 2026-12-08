import { createHash } from 'node:crypto'
import { weekdayLabel } from './utils.js'

const DAY = 86400000
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32)
const fail = (message, status = 400) => { throw Object.assign(new Error(message), {status}) }
const normalizedName = value => String(value || '').normalize('NFKC').replace(/\s+/gu, '').toLowerCase()
const slotKey = row => [row.date, row.course_name, row.start_time, row.end_time, row.sourceDate || '']
const slot = row => ({date:row.date, start:row.start_time, end:row.end_time, room:row.room_name})
const has = value => value !== undefined && value !== null && value !== ''

function validDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
  const timestamp = Date.parse(date + 'T00:00:00Z')
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === date
}

function minute(clock) {
  if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(clock)) fail('请补充有效的上课和下课时间。')
  const [h, m] = clock.split(':').map(Number)
  return h * 60 + m
}

function time(minutes) {
  if (minutes < 0 || minutes >= 1440) fail('课程时间跨越了午夜，请核对通知中的日期和时间。')
  return String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0')
}

function periodRange(value) {
  const text = String(value).normalize('NFKC').replace(/[第节\s]/gu,'').replace(/[、]/gu,',').replace(/[~～–—至]/gu,'-')
  const nums = new Set()
  for (const part of text.split(',')) {
    const m = /^(\d{1,2})(?:-(\d{1,2}))?$/.exec(part)
    if (!m) fail('请补充连续的上课节次，例如第 3–5 节。')
    const a = Number(m[1]), b = Number(m[2] ?? m[1])
    if (a < 1 || b < a || b > 24) fail('请核对通知中的节次。')
    for (let n=a; n<=b; n++) nums.add(n)
  }
  const first = Math.min(...nums), last = Math.max(...nums)
  if (nums.size !== last-first+1) fail('一条调课记录只能变更一段连续的课程。')
  return [first,last]
}

function clocksFor(data, termStart, periods) {
  if (!termStart) fail('还没有确认这学期的节次作息，请告诉我具体钟点。', 422)
  const [first,last] = periodRange(periods)
  const starts = new Set(), ends = new Set()
  for (const row of data.imagePeriodTimes?.[termStart] || []) {
    const [a,b] = periodRange(row.periods)
    if (a === first) starts.add(row.start)
    if (b === last) ends.add(row.end)
  }
  if (starts.size !== 1 || ends.size !== 1) fail('课表中缺少这些节次的准确作息，请告诉我具体钟点。', 422)
  return {start:[...starts][0],end:[...ends][0]}
}

function termFor(data, row, provided, referenceDate) {
  if (has(provided)) {
    if (!validDate(provided) || new Date(provided+'T00:00:00Z').getUTCDay() !== 1) fail('请给出第一教学周的周一日期。')
    return provided
  }
  const date = referenceDate || row.date
  const eligible = Object.keys(data.imagePeriodTimes || {}).filter(key => {
    if (!validDate(key) || key > date) return false
    const term = data.imageSemesters?.[key]
    if (term && row.semester_name && term !== row.semester_name) return false
    return (Date.parse(date) - Date.parse(key)) / DAY < (term ? 371 : 182)
  })
  return eligible.length === 1 ? eligible[0] : null
}

function baseCourses(data) {
  const adjustments = data.adjustments || []
  const targets = new Set(adjustments.map(item => item.date))
  const courses = data.courses.filter(item => !targets.has(item.date))
  for (const {date,sourceDate} of adjustments) {
    for (const item of data.courses.filter(course => course.date === sourceDate)) {
      courses.push({...item, date, weekday_name:weekdayLabel(date), sourceDate,
        course_time:String(item.course_time).replaceAll(sourceDate,date),
        course_unique_id:'adjustment:'+date+':'+(item.course_unique_id || [item.course_name,item.date,item.start_time,item.end_time].join('\0'))})
    }
  }
  return courses
}

function withSlot(row, target) {
  return {...row, date:target.date, weekday_name:weekdayLabel(target.date), start_time:target.start,
    end_time:target.end, room_name:target.room, course_time:target.date+' '+target.start+'-'+target.end}
}

export function occurrences(data) {
  const changes = data.occurrenceChanges || {}
  // A crawler can replace an image id with an official id for the same occurrence.
  const bySlot = new Map(Object.entries(changes).map(([id,entry]) => [entry.baseSlot,id]))
  return baseCourses(data).map(row => {
    const baseSlot = hash(slotKey(row))
    const sourceId = hash([row.date,row.course_unique_id || baseSlot])
    const occurrenceId = Object.hasOwn(changes,sourceId) ? sourceId : bySlot.get(baseSlot) || sourceId
    const entry = changes[occurrenceId]
    const value = entry?.history.at(-1)
    const revision = hash([occurrenceId,slot(row),row.teacher_name,entry?.sequence || 0])
    const current = value ? withSlot(row,value) : row
    return {...current,occurrenceId,revision,...(entry && {
      course_unique_id:entry.calendarId || row.course_unique_id,
      changeSequence:entry.sequence,
      originalSlot:slot(row),
      ...(value && {occurrenceChanged:true}),
    })}
  }).sort((a,b) => a.date.localeCompare(b.date) || a.start_time.localeCompare(b.start_time))
}

export function selectOccurrences(data, query = {}) {
  const name = normalizedName(query.courseName)
  for (const field of ['date','fromDate','toDate']) if (has(query[field]) && !validDate(query[field])) fail('请核对要查的课程日期。')
  const weekday = Number(query.weekday), week = Number(query.week)
  if (has(query.weekday) && (!Number.isInteger(weekday) || weekday < 1 || weekday > 7)) fail('请选择周一至周日。')
  if (has(query.week) && (!Number.isInteger(week) || week < 1 || week > 53)) fail('请给出有效教学周。')
  const start = has(query.start) ? time(minute(query.start)) : null
  return occurrences(data).filter(row => {
    if (query.occurrenceId && row.occurrenceId !== query.occurrenceId) return false
    if (query.changedOnly && !row.occurrenceChanged) return false
    if (name && !normalizedName(row.course_name).includes(name)) return false
    const slots = [slot(row)]
    if (query.includeOriginal && row.occurrenceChanged) slots.push(row.originalSlot)
    return slots.some(candidate => {
      const {date} = candidate
      if ((query.date && date !== query.date) || (query.fromDate && date < query.fromDate) || (query.toDate && date > query.toDate)) return false
      if (weekday && (new Date(date+'T00:00:00Z').getUTCDay() || 7) !== weekday) return false
      if (start && candidate.start !== start) return false
      if (week || has(query.periods)) {
        const term = termFor(data,row,query.termStart,row.originalSlot?.date || date)
        if (week && !term) fail('尚未确认这门课的学期起始日，请给出具体上课日期或第一教学周的周一。',422)
        if (week && Math.floor((Date.parse(date)-Date.parse(term))/(7*DAY))+1 !== week) return false
        if (has(query.periods)) {
          const clock = clocksFor(data,term,query.periods)
          if (clock.start !== candidate.start || clock.end !== candidate.end) return false
        }
      }
      return true
    })
  })
}

function targetSlot(data, row, target) {
  if (!target || !['date','start','end','room','periods','week','weekday'].some(k => has(target[k]))) fail('请补充这次调课的新日期、时间或教室。')
  const old = slot(row)
  let date = target.date || old.date
  if (has(target.week) || has(target.weekday)) {
    const weekday = has(target.weekday) ? Number(target.weekday) : (new Date(date+'T00:00:00Z').getUTCDay() || 7)
    if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) fail('请核对新的上课星期。')
    if (has(target.week)) {
      const week = Number(target.week)
      if (!Number.isInteger(week) || week < 1 || week > 53) fail('请核对新的教学周。')
      const term = termFor(data,row,target.termStart,row.originalSlot?.date)
      if (!term) fail('请给出新日期或学期第一周的周一，以确定调课日期。',422)
      const calculated = new Date(Date.parse(term)+((week-1)*7+weekday-1)*DAY).toISOString().slice(0,10)
      if (target.date && target.date !== calculated) fail('通知中的日期与教学周、星期不一致，请核对。')
      date = calculated
    } else if (!target.date) {
      const originalDay = new Date(old.date+'T00:00:00Z').getUTCDay() || 7
      date = new Date(Date.parse(old.date)+(weekday-originalDay)*DAY).toISOString().slice(0,10)
    } else if ((new Date(date+'T00:00:00Z').getUTCDay() || 7) !== weekday) fail('通知中的目标日期和星期不一致，请核对。')
  }
  if (!validDate(date)) fail('请核对新的上课日期。')
  let start = has(target.start) ? time(minute(target.start)) : old.start
  let end = has(target.end) ? time(minute(target.end)) : old.end
  if (has(target.periods)) {
    const clock = clocksFor(data,termFor(data,row,target.termStart,row.originalSlot?.date),target.periods)
    if ((has(target.start) && start !== clock.start) || (has(target.end) && end !== clock.end)) fail('给出的节次和钟点不一致，请核对。')
    start = clock.start
    end = clock.end
  } else if (has(target.start) && !has(target.end)) end = time(minute(start)+minute(old.end)-minute(old.start))
  if (end <= start) fail('下课时间应晚于上课时间。')
  if (has(target.room) && (typeof target.room !== 'string' || target.room.trim().length > 256)) fail('请核对新教室。')
  return {date,start,end,room:target.room?.trim() || old.room}
}

function checkAvailability(data, rows, id, {date,start,end}) {
  const conflict = rows.find(r => r.occurrenceId !== id && r.date === date && r.start_time < end && start < r.end_time)
  if (conflict) fail('这个时段与「'+conflict.course_name+'」（'+conflict.start_time+'–'+conflict.end_time+'）重叠。',409)
  for (const exam of data.exams || []) {
    const m = /^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}:\d{2})\s*[~～-]\s*(\d{1,2}:\d{2})/.exec(exam.exam_time)
    if (m && m[1] === date && m[2].padStart(5,'0') < end && start < m[3].padStart(5,'0')) fail('这个时段与「'+exam.course_name+'」考试重叠。',409)
  }
}

// Every preview and commit runs through the same validation. Only the returned
// data is written, under CourseStore's serialized write transaction.
export function occurrenceChange(data, id, revision, target, undo = false) {
  const rows = occurrences(data), before = rows.find(r => r.occurrenceId === id)
  if (!before) fail('原来的这次课已找不到，请重新核对通知。',404)
  const changes = data.occurrenceChanges || {}, prior = changes[id]
  const request = hash([revision,undo,...['date','start','end','room','periods','termStart','week','weekday'].map(k=>target?.[k] ?? null)])
  if (prior?.lastRequest === request && prior.lastRevision === before.revision) return {result:{before:prior.before,after:before}}
  if (!revision || revision !== before.revision) fail('课表在确认前已更新，请重新核对这次调课。',409)
  if (undo && !prior?.history.length) fail('这次课没有可撤销的调课。',409)
  const original = before.originalSlot || slot(before)
  const updated = undo ? prior.history.at(-2) || original : targetSlot(data,before,target)
  if (!undo && hash(updated) === hash(slot(before))) return {result:{before,after:before}}
  checkAvailability(data,rows,id,updated)
  const history = undo ? prior.history.slice(0,-1) : [...(prior?.history || []),updated]
  const sequence = (prior?.sequence || 0)+1
  const entry = {baseSlot:prior?.baseSlot || hash(slotKey(before)),calendarId:prior?.calendarId || before.course_unique_id,
    sequence,history,lastRequest:request,before,
    dates:[...new Set([...(prior?.dates || []),before.date,updated.date])]}
  const next = {...data,occurrenceChanges:{...changes,[id]:entry},updatedAt:new Date().toISOString()}
  const after = occurrences(next).find(r=>r.occurrenceId === id)
  entry.lastRevision = after.revision
  return {data:next,result:{before,after}}
}
