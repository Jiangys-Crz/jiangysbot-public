import path from 'node:path'
import { SendPacer } from './human-delay.js'
import { DATA_DIR, extractQQ, readJson, shanghaiDate, weekdayLabel, writeJson } from './utils.js'

const SHANGHAI_OFFSET = '+08:00'

function valueOrMissing(value) { const text = String(value ?? '').trim(); return text || '未提供' }
function timeAt(date, time) {
  const match = String(time || '').match(/^(\d{1,2}):(\d{2})$/)
  if (!date || !match) return null
  const result = new Date(`${date}T${match[1].padStart(2, '0')}:${match[2]}:00${SHANGHAI_OFFSET}`)
  return Number.isFinite(result.getTime()) ? result : null
}

export function examTimes(item) {
  const match = String(item.exam_time || '').match(/^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}:\d{2})\s*[~～-]\s*(\d{1,2}:\d{2})/)
  return match ? { date: match[1], start: match[2], end: match[3] } : null
}

function chineseDate(date) { const [year, month, day] = String(date).split('-'); const week = weekdayLabel(date); return `${year}年${month}月${day}日${week ? `（${week}）` : ''}` }

function fullTime(date, start, end) {
  const toChineseTime = (time) => `${String(time).replace(':', '时')}分`
  return `${chineseDate(date)} ${toChineseTime(start)}至${toChineseTime(end || start)}`
}

export function formatCourseReminder(item) {
  return `📚 上课提醒（距离上课十五分钟）${item.sourceDate ? `\n调休：上 ${item.sourceDate} 的课` : ''}\n课程名称：${valueOrMissing(item.course_name)}\n上课时间：${fullTime(item.date, item.start_time, item.end_time)}\n上课地点：${valueOrMissing(item.room_name)}\n授课老师：${valueOrMissing(item.teacher_name)}`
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

export class ScheduleReminderService {
  constructor(config, onebot, logger, courseStore, options = {}) {
    this.config = config; this.onebot = onebot; this.logger = logger; this.courseStore = courseStore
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
  recipients() { return [...new Set((this.config.value.courses.allowedUsers || []).map(extractQQ).filter(Boolean))] }
  async save() { await writeJson(this.file, { delivered: this.delivered }) }
  isDelivered(key) { return Boolean(this.delivered[key]) }
  async send(key, userId, message) {
    if (this.isDelivered(key)) return
    // 课程与考试提醒通常要发给白名单里的所有人：逐个发送并保持 2~3 秒间隔，
    // 避免同一时刻向所有人秒群发。
    await this.pacer.run(() => this.onebot.sendPrivate(userId, message))
    this.delivered[key] = new Date().toISOString(); await this.save()
    this.logger.info('JiangysBot/ScheduleReminder', `deliver status=ok key=${key} user_id=${userId}`)
  }
  async notify(item, kind, offset, label, message, startAt, now) {
    if (now < startAt.getTime() - offset || now >= startAt.getTime()) return
    const eventId = kind === 'course' ? courseId(item) : examId(item)
    for (const userId of this.recipients()) {
      const key = `${kind}:${eventId}:${offset}:${userId}`
      if (this.isDelivered(key)) continue
      try { await this.send(key, userId, message) }
      catch (error) { this.logger.warn('JiangysBot/ScheduleReminder', `deliver status=retry key=${key} user_id=${userId} error=${error.message}`) }
    }
  }
  async notifyTomorrowCourses(now) {
    const today = shanghaiDate(new Date(now)); const tonight = timeAt(today, '20:00'); const midnight = timeAt(shanghaiDate(new Date(now + 24 * 60 * 60 * 1000)), '00:00')
    if (!tonight || !midnight || now < tonight.getTime() || now >= midnight.getTime()) return
    const tomorrow = shanghaiDate(new Date(now + 24 * 60 * 60 * 1000)); const data = this.courseStore.all(); const courses = data.courses.filter((item) => item.date === tomorrow)
    const adjustment = data.adjustments?.find((item) => item.date === tomorrow)
    const message = formatTomorrowCoursesReminder(tomorrow, courses) + (adjustment ? `\n\n调休：${tomorrow} 上 ${adjustment.sourceDate} 的课。` : '')
    for (const userId of this.recipients()) {
      const key = `tomorrow-courses:${tomorrow}:${userId}`
      if (this.isDelivered(key)) continue
      try { await this.send(key, userId, message) }
      catch (error) { this.logger.warn('JiangysBot/ScheduleReminder', `deliver status=retry key=${key} user_id=${userId} error=${error.message}`) }
    }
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
      const details = formatTomorrowCoursesReminder(adjustment.date, courses).replace('📚 明日课程提醒', '📚 调休课表通知').replaceAll('明日', '当日')
      const message = `${details}\n\n调休安排：${adjustment.date} 上 ${adjustment.sourceDate} 的课。`
      for (const userId of this.recipients()) {
        const key = `adjustment:${adjustment.id}:${userId}`
        try { await this.send(key, userId, message) }
        catch (error) { this.logger.warn('JiangysBot/ScheduleReminder', `adjustment delivery failed user_id=${userId} error=${error.message}`) }
      }
    }
  }
  async tick(now = Date.now()) {
    if (this.ticking || !this.config.value.courses.reminderEnabled) return
    this.ticking = true
    try {
      await this.notifyAdjustments(now)
      await this.notifyTomorrowCourses(now)
      for (const item of this.courseStore.all().courses) {
        const startAt = timeAt(item.date, item.start_time)
        if (startAt) await this.notify(item, 'course', 15 * 60 * 1000, '距离上课十五分钟', formatCourseReminder(item), startAt, now)
      }
      for (const item of this.courseStore.all().exams) {
        const times = examTimes(item); const startAt = times && timeAt(times.date, times.start)
        if (!startAt) continue
        await this.notify(item, 'exam', 24 * 60 * 60 * 1000, '考试将在一天后开始', formatExamReminder(item, '考试将在一天后开始'), startAt, now)
        await this.notify(item, 'exam', 60 * 60 * 1000, '考试将在一小时后开始', formatExamReminder(item, '考试将在一小时后开始'), startAt, now)
      }
      const before = Object.keys(this.delivered).length; this.cleanup(now)
      if (Object.keys(this.delivered).length !== before) await this.save()
    } finally { this.ticking = false }
  }
}
