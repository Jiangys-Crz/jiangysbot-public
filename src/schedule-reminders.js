import path from 'node:path'
import { SendPacer } from './human-delay.js'
import { renderReminderNotice } from './reminder-notice.js'
import { DATA_DIR, extractQQ, isQQOpenId, readJson, shanghaiDate, shanghaiDateTime, textToList, weekdayLabel, writeJson } from './utils.js'

const SHANGHAI_OFFSET = '+08:00'

function valueOrMissing(value) { const text = String(value ?? '').trim(); return text || '未提供' }
function timeAt(date, time) {
  const match = String(time || '').match(/^(\d{1,2}):(\d{2})$/)
  if (!date || !match) return null
  const result = new Date(`${date}T${match[1].padStart(2, '0')}:${match[2]}:00${SHANGHAI_OFFSET}`)
  return Number.isFinite(result.getTime()) ? result : null
}

export function examTimes(item) {
  const match = String(item.exam_time || '').match(/^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}:\d{2})\s*[-~～–—至到]\s*(\d{1,2}:\d{2})/)
  return match ? { date: match[1], start: match[2], end: match[3] } : null
}

function chineseDate(date) { const [year, month, day] = String(date).split('-'); const week = weekdayLabel(date); return `${year}年${month}月${day}日${week ? `（${week}）` : ''}` }

function fullTime(date, start, end) {
  const toChineseTime = (time) => `${String(time).replace(':', '时')}分`
  return `${chineseDate(date)} ${toChineseTime(start)}至${toChineseTime(end || start)}`
}

export function formatCourseReminder(item, label = '距离上课十五分钟') {
  return `📚 上课提醒（${label}）${item.sourceDate ? `\n调休：上 ${item.sourceDate} 的课` : ''}\n课程名称：${valueOrMissing(item.course_name)}\n上课时间：${fullTime(item.date, item.start_time, item.end_time)}\n上课地点：${valueOrMissing(item.room_name)}\n授课老师：${valueOrMissing(item.teacher_name)}`
}

export function formatExamReminder(item, label) {
  const times = examTimes(item)
  const location = [item.room, item.building, item.campus].filter((value) => String(value || '').trim()).join('，') || '未提供'
  return `📝 考试提醒（${label}）\n考试名称：${valueOrMissing(item.course_name)}\n考试时间：${times ? fullTime(times.date, times.start, times.end) : valueOrMissing(item.exam_time)}\n考试地点：${location}\n座位号：${valueOrMissing(item.seat_number)}`
}

export function formatTomorrowCoursesReminder(date, items) {
  const courses = [...items].sort((a, b) => String(a.start_time).localeCompare(String(b.start_time)))
  if (!courses.length) return `📚 明日课程提醒\n日期：${chineseDate(date)}\n明日没有课程安排。`
  const lines = courses.map((item, index) => `${index + 1}. 课程名称：${valueOrMissing(item.course_name)}${item.sourceDate ? `（调休：上 ${item.sourceDate} 的课）` : ''}\n   上课时间：${fullTime(item.date, item.start_time, item.end_time)}\n   上课地点：${valueOrMissing(item.room_name)}\n   授课老师：${valueOrMissing(item.teacher_name)}`)
  return `📚 明日课程提醒\n日期：${chineseDate(date)}\n明日共有${courses.length}节课程：\n\n${lines.join('\n\n')}`
}

function courseId(item) { return String(item.course_unique_id || `${item.course_name}|${item.date}|${item.start_time}|${item.end_time}`) }
function examId(item) { return String(item.id || `${item.course_name}|${item.exam_time}`) }

function courseFacts(item) {
  return { name: item.course_name, date: item.date, start: item.start_time, end: item.end_time, room: item.room_name, teacher: item.teacher_name, sourceDate: item.sourceDate,
    ...(item.occurrenceChanged && {singleOccurrenceChanged:true}) }
}

export class ScheduleReminderService {
  constructor(config, onebot, logger, courseStore, options = {}) {
    this.config = config; this.onebot = onebot; this.logger = logger; this.courseStore = courseStore
    this.composeNotice = options.composeNotice
    this.file = options.file || path.join(DATA_DIR, 'schedule-reminders.json'); this.delivered = {}; this.timer = null; this.ticking = false
    this.pacer = new SendPacer(config, logger, 'JiangysBot/ScheduleReminder')
  }
  async init() {
    const saved = await readJson(this.file, { delivered: {} })
    this.delivered = saved && typeof saved.delivered === 'object' ? saved.delivered : {}
    this.reschedule(); await this.tick()
  }
  reschedule() {
    clearInterval(this.timer)
    const seconds = Math.max(1, Number(this.config.value.courses.reminderCheckIntervalSeconds) || 10)
    this.timer = setInterval(() => this.tick(), seconds * 1000); this.timer.unref()
  }
  status() { return { delivered: Object.keys(this.delivered).length } }
  recipients() {
    const ids = textToList(this.config.value.courses.allowedUsers).map(extractQQ)
    if (!this.config.value.qq) return [...new Set(ids.filter(Boolean))]
    const privateIds = this.onebot.knownTargets?.().private.map((target) => target.id)
    return [...new Set(ids.filter((id) => isQQOpenId(id) && (!privateIds || privateIds.includes(id))))]
  }
  async save() { await writeJson(this.file, { delivered: this.delivered }) }
  isDelivered(key) { return Boolean(this.delivered[key]) }
  async deliverNotice(prefix, notice, stillCurrent = () => true) {
    const recipients = this.recipients().filter(userId => !this.isDelivered(prefix + ':' + userId))
    if (!recipients.length) return
    let message
    try {
      message = await renderReminderNotice(this.composeNotice, notice)
    } catch (error) {
      this.logger.warn('JiangysBot/ScheduleReminder', `compose status=retry kind=${notice.kind} error=${error.message}`)
      return
    }
    for (const userId of recipients) {
      const key = prefix + ':' + userId
      try {
        await this.pacer.run(async () => {
          if (!this.config.value.courses.reminderEnabled || this.onebot.canSendActive === false || !this.recipients().includes(userId) || !stillCurrent()) return
          await this.onebot.sendPrivate(userId, message)
          this.delivered[key] = new Date().toISOString()
          await this.save()
          this.logger.info('JiangysBot/ScheduleReminder', `deliver status=ok key=${key} user_id=${userId}`)
        })
      } catch (error) { this.logger.warn('JiangysBot/ScheduleReminder', `deliver status=retry key=${key} user_id=${userId} error=${error.message}`) }
    }
  }
  async notify(item, kind, offset, startAt, now) {
    if (now < startAt.getTime() - offset || now >= startAt.getTime()) return
    const course = kind === 'course'
    let eventId = course ? courseId(item) : examId(item)
    if (course && item.originalSlot && (item.date !== item.originalSlot.date || item.start_time !== item.originalSlot.start)) {
      // Previously delivered reminders follow the old clock even when the calendar UID is unchanged.
      eventId += '@' + item.date + 'T' + item.start_time
    }
    const facts = course ? courseFacts(item) : { name: item.course_name, ...examTimes(item), room: item.room, building: item.building, campus: item.campus, seat: item.seat_number }
    facts.minutesUntilStart = Math.ceil((startAt.getTime() - now) / 60000)
    const stillCurrent = () => !course || this.courseStore.all().courses.some(row => courseId(row) === courseId(item)
      && row.date === item.date && row.start_time === item.start_time && row.end_time === item.end_time
      && row.room_name === item.room_name && row.teacher_name === item.teacher_name)
    await this.deliverNotice(`${kind}:${eventId}:${offset}`, { kind, facts, now: shanghaiDateTime(now) }, stillCurrent)
  }
  async notifyTomorrowCourses(now) {
    const today = shanghaiDate(new Date(now)); const tonight = timeAt(today, '20:00'); const midnight = timeAt(shanghaiDate(new Date(now + 24 * 60 * 60 * 1000)), '00:00')
    if (!tonight || !midnight || now < tonight.getTime() || now >= midnight.getTime()) return
    const tomorrow = shanghaiDate(new Date(now + 24 * 60 * 60 * 1000)); const data = this.courseStore.all(); const courses = data.courses.filter((item) => item.date === tomorrow)
    const adjustment = data.adjustments?.find((item) => item.date === tomorrow)
    const changeVersion = () => this.courseStore.occurrenceChangesForDate?.(tomorrow) || ''
    const version = changeVersion()
    const dayKey = 'tomorrow-courses:' + tomorrow
    const prefix = dayKey + (version ? ':' + version : '')
    const revised = version && Object.keys(this.delivered).some(key => key.startsWith(dayKey+':') && !key.startsWith(prefix+':'))
    const facts = {date:tomorrow, courses:courses.map(courseFacts), sourceDate:adjustment?.sourceDate, ...(revised && {revisedSummary:true})}
    await this.deliverNotice(prefix, {kind:'tomorrowCourses', facts, now:shanghaiDateTime(now)}, () => version === changeVersion())
  }
  cleanup(now) {
    const cutoff = now - 48 * 60 * 60 * 1000
    const active = new Set((this.courseStore.all().adjustments || []).map((item) => item.id))
    for (const [key, deliveredAt] of Object.entries(this.delivered)) {
      if (key.startsWith('adjustment:') && active.has(key.split(':')[1])) continue
      if (new Date(deliveredAt).getTime() < cutoff) delete this.delivered[key]
    }
  }
  async notifyAdjustments(now) {
    const data = this.courseStore.all(); const today = shanghaiDate(new Date(now))
    for (const adjustment of data.adjustments || []) {
      if (adjustment.date < today) continue
      const courses = data.courses.filter((item) => item.date === adjustment.date)
      await this.deliverNotice(`adjustment:${adjustment.id}`, { kind: 'adjustment', facts: { date: adjustment.date, sourceDate: adjustment.sourceDate, courses: courses.map(courseFacts) }, now: shanghaiDateTime(now) })
    }
  }
  async tick(now = Date.now()) {
    if (this.ticking || !this.config.value.courses.reminderEnabled || this.onebot.canSendActive === false) return
    this.ticking = true
    try {
      await this.notifyAdjustments(now)
      await this.notifyTomorrowCourses(now)
      for (const item of this.courseStore.all().courses) {
        const startAt = timeAt(item.date, item.start_time)
        if (startAt) await this.notify(item, 'course', 15 * 60 * 1000, startAt, now)
      }
      for (const item of this.courseStore.all().exams) {
        const times = examTimes(item); const startAt = times && timeAt(times.date, times.start)
        if (!startAt) continue
        // After a late restart only the current notice is due.
        const hour = 60 * 60 * 1000
        const offset = startAt.getTime() - now > hour ? 24 * hour : hour
        await this.notify(item, 'exam', offset, startAt, now)
      }
      const before = Object.keys(this.delivered).length; this.cleanup(now)
      if (Object.keys(this.delivered).length !== before) await this.save()
    } finally { this.ticking = false }
  }
}
