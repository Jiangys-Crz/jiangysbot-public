import crypto from 'node:crypto'
import path from 'node:path'
import { expandImageSchedule, suggestPeriodTimes } from './course-image-import.js'
import { occurrences, selectOccurrences, occurrenceChange } from './course-occurrences.js'
import { crawlSchedule } from './course-crawler.js'
import { DATA_DIR, readJson, shanghaiDate, weekdayLabel, writeJson } from './utils.js'

const EMPTY_DATA = { courses: [], exams: [], adjustments: [], updatedAt: null, semesterId: '', semesterName: '' }
const COURSE_FIELDS = ['course_unique_id', 'semester_id', 'semester_name', 'course_name', 'course_time', 'teacher_name', 'room_name', 'date', 'weekday_name', 'start_time', 'end_time', 'adjusted']
const EXAM_FIELDS = ['id', 'course_name', 'exam_time', 'room', 'seat_number', 'building', 'campus']

function cleanItem(item, fields) {
  return Object.fromEntries(fields.map((field) => [field, field === 'adjusted' ? Boolean(item?.[field]) : String(item?.[field] ?? '').trim()]))
}

function courseKey(item) { return [item.course_name, item.date, item.start_time, item.end_time].map((value) => String(value || '').trim()).join('\u0000') }
function examKey(item) { return [item.course_name, item.exam_time].map((value) => String(value || '').trim()).join('\u0000') }
function itemDate(item, kind) { return String(kind === 'course' ? item.date || item.course_time || '' : item.exam_time || '').match(/\d{4}-\d{2}-\d{2}/)?.[0] || '' }
function sameItem(a, b) { return JSON.stringify(a) === JSON.stringify(b) }

export function dedupeCourses(items) {
  const seen = new Set()
  return items.map((item) => cleanItem(item, COURSE_FIELDS)).filter((item) => { const key = courseKey(item); if (seen.has(key)) return false; seen.add(key); return true })
}

export function dedupeExams(items) {
  const seen = new Set()
  return items.map((item) => cleanItem(item, EXAM_FIELDS)).filter((item) => { const key = examKey(item); if (seen.has(key)) return false; seen.add(key); return true })
}

function examSlot(item) {
  const match = String(item.exam_time || '').match(/^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}:\d{2})\s*[~～-]\s*(\d{1,2}:\d{2})/)
  return match ? [match[1], match[2], match[3]] : ['', '', '']
}

function namesOverlap(a, b) {
  const left = String(a || '').trim(); const right = String(b || '').trim()
  return Boolean(left && right && (left.includes(right) || right.includes(left)))
}

export function removeCoursesCoveredByExams(courses, exams) {
  const slots = exams.map((exam) => ({ slot: examSlot(exam).join('|'), name: exam.course_name }))
  return courses.filter((course) => !slots.some((exam) => exam.slot === [course.date, course.start_time, course.end_time].join('|') && namesOverlap(course.course_name, exam.name)))
}

function mergeItems(current, incoming, keyOf, idField) {
  const result = [...current]; const keyIndex = new Map(); const idIndex = new Map()
  result.forEach((item, index) => { keyIndex.set(keyOf(item), index); if (item[idField]) idIndex.set(item[idField], index) })
  let created = 0; let updated = 0
  for (const item of incoming) {
    const index = keyIndex.get(keyOf(item)) ?? idIndex.get(item[idField])
    if (index === undefined) { result.push(item); keyIndex.set(keyOf(item), result.length - 1); if (item[idField]) idIndex.set(item[idField], result.length - 1); created += 1 }
    else if (!sameItem(result[index], item)) { result[index] = item; updated += 1 }
  }
  return { items: result, created, updated }
}

function icsEscape(value) { return String(value || '').replaceAll('\\', '\\\\').replaceAll(';', '\\;').replaceAll(',', '\\,').replaceAll('\n', '\\n') }
function icsDateTime(date, time) { return `${String(date || '').replaceAll('-', '')}T${String(time || '').replaceAll(':', '')}00` }
function icsUid(value) { return `${crypto.createHash('md5').update(String(value)).digest('hex')}@jiangysbot` }
function validDate(value) { return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value }

export class CourseStore {
  constructor(config, logger, options = {}) {
    this.config = config; this.logger = logger; this.file = options.file || path.join(DATA_DIR, 'course-data.json'); this.crawler = options.crawler || crawlSchedule; this.data = structuredClone(EMPTY_DATA); this.updating = false
    this.writes = Promise.resolve()
  }
  async init() {
    const raw = await readJson(this.file, EMPTY_DATA)
    const exams = dedupeExams(Array.isArray(raw.exams) ? raw.exams : [])
    this.data = { ...EMPTY_DATA, ...raw, courses: removeCoursesCoveredByExams(dedupeCourses(Array.isArray(raw.courses) ? raw.courses : []), exams), exams }
    this.logger.info('JiangysBot/Course', `local data loaded courses=${this.data.courses.length} exams=${this.data.exams.length}`)
    return this
  }
  status(courseCount = this.effectiveCourses().length) {
    return { courses: courseCount, exams: this.data.exams.length, updatedAt: this.data.updatedAt, semesterId: this.data.semesterId, semesterName: this.data.semesterName, updating: this.updating }
  }
  commit(change) {
    const work = this.writes.catch(() => {}).then(async () => {
      const {data,result} = change(this.data)
      if (data) {
        await writeJson(this.file,data)
        this.data = data
      }
      return result
    })
    this.writes = work
    return work
  }
  save() { return this.commit(data => ({data})) }
  imagePeriodTimes(startDate,lessons = []) {
    if (!validDate(startDate)) return []
    const saved = this.data.imagePeriodTimes?.[startDate] || []
    const confirmed = new Set(saved.map(row => row.periods))
    const suggested = suggestPeriodTimes(startDate,lessons,this.data.courses)
    return structuredClone([...saved,...suggested.filter(row => !confirmed.has(row.periods))])
  }
  async importImage(input) {
    const {startDate,semesterName,periodTimes,courses} = expandImageSchedule(input)
    const counts = await this.commit(data => {
      // Match by occurrence as well as source id. Official course identifiers
      // are also used by reminders and calendars; retain them on a collision.
      const incoming = removeCoursesCoveredByExams(courses,data.exams)
      const known = new Map(data.courses.map(row => [courseKey(row),row]))
      const byImageId = new Map(data.courses.filter(row => row.course_unique_id.startsWith('image:')).map(row => [row.course_unique_id,row]))
      const merged = mergeItems(data.courses,incoming.map(row => {
        const previous = known.get(courseKey(row)) || byImageId.get(row.course_unique_id)
        if (!previous) return row.semester_name && row.semester_name === data.semesterName
          ? {...row,semester_id:data.semesterId} : row
        if (previous.course_unique_id?.startsWith('image:')) {
          return {...row,semester_name:row.semester_name || previous.semester_name,semester_id:previous.semester_id,
            room_name:row.room_name || previous.room_name,teacher_name:row.teacher_name || previous.teacher_name}
        }
        return {...previous,room_name:previous.room_name || row.room_name,teacher_name:previous.teacher_name || row.teacher_name}
      }),courseKey,'course_unique_id')
      const usedPeriods = value => {
        const [first,last=first] = value.split('-').map(Number)
        return Array.from({length:last-first+1},(_,i)=>first+i)
      }
      const touched = new Set(periodTimes.flatMap(row => usedPeriods(row.periods)))
      const oldClocks = (data.imagePeriodTimes?.[startDate] || []).filter(row => usedPeriods(row.periods).every(n => !touched.has(n)))
      const imagePeriodTimes = {...data.imagePeriodTimes,[startDate]:[...oldClocks,...periodTimes]}
      const imageSemesters = {...data.imageSemesters,[startDate]:semesterName || data.imageSemesters?.[startDate] || ''}
      return {
        data:{...data,courses:dedupeCourses(merged.items),imagePeriodTimes,imageSemesters,semesterName:data.semesterId ? data.semesterName || semesterName : semesterName || data.semesterName,updatedAt:new Date().toISOString()},
        result:{courses_total:courses.length,courses_new:merged.created,courses_updated:merged.updated,
          courses_skipped:courses.length - merged.created - merged.updated},
      }
    })
    return {...counts,...this.status()}
  }
  effectiveCourses() { return occurrences(this.data) }
  findOccurrences(filter = {}) { return selectOccurrences(this.data,filter) }
  getOccurrence(id) { return id ? this.findOccurrences({occurrenceId:id})[0] || null : null }
  previewOccurrenceChange(id, revision, target) { return occurrenceChange(this.data,id,revision,target).result }
  changeOccurrence(id, revision, target) { return this.commit(data => occurrenceChange(data,id,revision,target)) }
  undoOccurrenceChange(id, revision) { return this.commit(data => occurrenceChange(data,id,revision,null,true)) }
  previewUndoOccurrenceChange(id, revision) { return occurrenceChange(this.data,id,revision,null,true).result }
  occurrenceChangesForDate(date) {
    return Object.entries(this.data.occurrenceChanges || {}).filter(([,entry]) => entry.dates.includes(date))
      .map(([id,entry]) => id + ':' + entry.sequence).sort().join(',')
  }
  async setAdjustment(date, sourceDate) {
    if (!validDate(date) || !validDate(sourceDate)) throw Object.assign(new Error('调休日期必须是有效的 YYYY-MM-DD 日期'), { status: 400 })
    if (date === sourceDate) throw Object.assign(new Error('调休日期与参照日期不能相同'), { status: 400 })
    const adjustment = { id: crypto.randomUUID(), date, sourceDate, updatedAt: new Date().toISOString() }
    return this.commit(data => ({data:{...data,adjustments:[...data.adjustments.filter(item => item.date !== date),adjustment]
      .sort((a,b) => a.date.localeCompare(b.date))},result:adjustment}))
  }
  async removeAdjustment(date) {
    return this.commit(data => {
      const found = data.adjustments.find(item => item.date === date)
      if (!found) return {result:null}
      return {data:{...data,adjustments:data.adjustments.filter(item => item.date !== date)},result:found}
    })
  }
  query(api, now = new Date()) {
    const today = shanghaiDate(now); const tomorrow = shanghaiDate(new Date(now.getTime() + 86400000)); const courseApi = api.endsWith('Course'); const date = api.startsWith('Today') ? today : api.startsWith('Tomorrow') ? tomorrow : null
    let items = courseApi ? this.effectiveCourses() : this.data.exams
    if (date) items = items.filter((item) => itemDate(item, courseApi ? 'course' : 'exam') === date)
    items = [...items].sort((a, b) => courseApi ? `${a.date}${a.start_time}`.localeCompare(`${b.date}${b.start_time}`) : a.exam_time.localeCompare(b.exam_time))
    return courseApi ? { courses: items, ...(!items.length && { message: `${api.startsWith('Tomorrow') ? '明日' : api.startsWith('Today') ? '今日' : ''}没有课程${date ? '' : '数据'}` }) } : { exams: items, ...(!items.length && { message: `${api.startsWith('Tomorrow') ? '明日' : api.startsWith('Today') ? '今日' : ''}没有考试${date ? '' : '信息'}` }) }
  }
  all() {
    const courses = this.effectiveCourses()
    return {...this.status(courses.length), courses, exams:[...this.data.exams], adjustments:structuredClone(this.data.adjustments || [])}
  }
  async update(mode, cookies) {
    if (this.updating) throw new Error('课表数据正在更新，请稍后再试')
    this.updating = true; const startedAt = Date.now()
    this.logger.info('JiangysBot/Course', `update started mode=${mode}`)
    try {
      const crawled = await this.crawler(mode, cookies, { timeoutMs: this.config.value.courses.updateTimeoutMs })
      const incomingExams = dedupeExams(crawled.exams || []); const incomingCourses = removeCoursesCoveredByExams(dedupeCourses(crawled.courses || []), incomingExams)
      const counts = await this.commit(data => {
        const courseMerge = mergeItems(data.courses,incomingCourses,courseKey,'course_unique_id')
        const examMerge = mergeItems(data.exams,incomingExams,examKey,'id')
        const exams = dedupeExams(examMerge.items).sort((a,b) => a.exam_time.localeCompare(b.exam_time))
        const courses = removeCoursesCoveredByExams(dedupeCourses(courseMerge.items),exams).sort((a,b) => `${a.date}${a.start_time}`.localeCompare(`${b.date}${b.start_time}`))
        return {data:{...data,courses,exams,updatedAt:new Date().toISOString(),semesterId:String(crawled.semesterId || data.semesterId || ''),
          semesterName:String(crawled.semesterName || data.semesterName || '')},
          result:{courses_total:incomingCourses.length,courses_new:courseMerge.created,courses_updated:courseMerge.updated,
            exams_total:incomingExams.length,exams_new:examMerge.created,exams_updated:examMerge.updated}}
      })
      const result = {status:'success',...counts,...this.status(),updating:false}
      this.logger.info('JiangysBot/Course', `update complete mode=${mode} courses=${incomingCourses.length} exams=${incomingExams.length} elapsed=${Date.now() - startedAt}ms`)
      return result
    } finally { this.updating = false }
  }
  ics() {
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//JiangysBot//Course Schedule//CN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:课程表', 'X-WR-TIMEZONE:Asia/Shanghai', 'BEGIN:VTIMEZONE', 'TZID:Asia/Shanghai', 'X-LIC-LOCATION:Asia/Shanghai', 'BEGIN:STANDARD', 'TZOFFSETFROM:+0800', 'TZOFFSETTO:+0800', 'TZNAME:CST', 'DTSTART:19700101T000000', 'END:STANDARD', 'END:VTIMEZONE']
    for (const item of this.effectiveCourses()) {
      if (!item.date || !item.start_time) continue
      lines.push('BEGIN:VEVENT', `DTSTART;TZID=Asia/Shanghai:${icsDateTime(item.date, item.start_time)}`, `DTEND;TZID=Asia/Shanghai:${icsDateTime(item.date, item.end_time || item.start_time)}`, `SUMMARY:${icsEscape(item.occurrenceChanged ? `[调课] ${item.course_name}` : item.sourceDate ? `[调休] ${item.course_name}` : item.course_name)}`, `DESCRIPTION:${icsEscape(`${item.course_name}${item.teacher_name ? `\n教师：${item.teacher_name}` : ''}${item.sourceDate ? `\n调休：上 ${item.sourceDate} 的课` : ''}${item.adjusted ? '\n(夏令时调整)' : ''}`)}`, `LOCATION:${icsEscape(item.room_name)}`, `UID:${icsUid(item.course_unique_id || item.occurrenceId)}`, ...(item.changeSequence ? [`SEQUENCE:${item.changeSequence}`] : []), 'BEGIN:VALARM', 'TRIGGER:-PT10M', 'ACTION:DISPLAY', `DESCRIPTION:课程提醒：${icsEscape(item.course_name)}`, 'END:VALARM', 'END:VEVENT')
    }
    for (const item of this.data.exams) {
      const [date, start, end] = examSlot(item); if (!date || !start) continue
      const location = [item.room, item.building, item.campus].filter(Boolean).join(' '); const description = `📝 考试：${item.course_name}${item.seat_number ? `\n座位号：${item.seat_number}` : ''}`
      lines.push('BEGIN:VEVENT', `DTSTART;TZID=Asia/Shanghai:${icsDateTime(date, start)}`, `DTEND;TZID=Asia/Shanghai:${icsDateTime(date, end || start)}`, `SUMMARY:${icsEscape(`📝 ${item.course_name}`)}`, `DESCRIPTION:${icsEscape(description)}`, `LOCATION:${icsEscape(location)}`, `UID:${icsUid(item.id)}`, 'BEGIN:VALARM', 'TRIGGER:-PT1440M', 'ACTION:DISPLAY', `DESCRIPTION:考试提醒：明天 ${icsEscape(item.course_name)}`, 'END:VALARM', 'END:VEVENT')
    }
    return `${lines.join('\r\n')}\r\n`
  }
}
