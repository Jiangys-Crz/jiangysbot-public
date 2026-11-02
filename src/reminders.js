import path from 'node:path'
import { SendPacer } from './human-delay.js'
import { DATA_DIR, extractQQ, readJson, shanghaiDateTime, writeJson } from './utils.js'

const OFFSET = 8 * 3600000
const DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
const NUMBER_CHARS = '零〇一二两三四五六七八九十'
const WEEKDAY_NAMES = ['一', '二', '三', '四', '五', '六', '日']

export function chineseNumber(value) {
  const text = String(value).trim(); if (/^\d+$/.test(text)) return Number(text); if (text === '十') return 10
  if (text.includes('十')) { const [a, b] = text.split('十'); return (a ? DIGITS[a] : 1) * 10 + (b ? DIGITS[b] : 0) }
  return [...text].every((c) => c in DIGITS) ? Number([...text].map((c) => DIGITS[c]).join('')) : Number.NaN
}

function parts(date) {
  const result = {}; for (const p of new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date)) if (p.type !== 'literal') result[p.type] = Number(p.value)
  return result
}
function fromParts(year, month, day, hour, minute) { return new Date(Date.UTC(year, month - 1, day, hour, minute) - OFFSET) }
function addDays(current, days) { const date = new Date(Date.UTC(current.year, current.month - 1, current.day + days, 12)); return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() } }
function daysInMonth(year, month) { return new Date(Date.UTC(year, month, 0)).getUTCDate() }
function weekday(year, month, day) { const value = new Date(Date.UTC(year, month - 1, day)).getUTCDay(); return value || 7 }
function clean(text) { return String(text).replace(/^\s*(?:在|于)?\s*(?:的?时候|时)?\s*(?:要|记得)?\s*(?:提醒(?:我|他|她|对方)?)?\s*[：:,，]?\s*/, '').replace(/[。.!！,，、]\s*$/, '').trim() }
function parseTime(match) {
  let hour = chineseNumber(match[2]); const minute = match[3] === '半' ? 30 : match[3] === '一刻' ? 15 : match[3] === '三刻' ? 45 : match[3] ? chineseNumber(match[3]) : 0
  if (['下午', '傍晚', '晚上', '今晚'].includes(match[1]) && hour < 12) hour += 12; if (match[1] === '凌晨' && hour === 12) hour = 0
  return Number.isInteger(hour) && Number.isInteger(minute) && hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 ? { hour, minute } : null
}
function timeMatch(text) { return text.match(new RegExp(`(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|今晚)?\\s*(\\d{1,2}|[${NUMBER_CHARS}]+)\\s*(?:[:：点时])\\s*(?:(\\d{1,2}|半|一刻|三刻|[${NUMBER_CHARS}]+)\\s*分?)?\\s*钟?`)) }
function parseUntil(text) {
  const match = text.match(/(?:截止(?:日期)?(?:为|于|到|至)?|截至|循环(?:到|至)|直到)\s*(20\d{2})\s*[-年\/.]\s*(\d{1,2})\s*[-月\/.]\s*(\d{1,2})\s*[日号]?/)
  if (!match) return { rest: text, until: null }
  const date = fromParts(+match[1], +match[2], +match[3], 23, 59)
  const local = parts(date); if (local.year !== +match[1] || local.month !== +match[2] || local.day !== +match[3]) return { error: '循环截止日期不正确。' }
  return { rest: text.replace(match[0], ' '), until: date.toISOString() }
}
function normalizeWeekdays(values) { return [...new Set((values || []).map(Number).filter((value) => Number.isInteger(value) && value >= 1 && value <= 7))].sort((a, b) => a - b) }
// 每月循环可配置多个固定日期（新数据存 daysOfMonth；兼容旧的单个 dayOfMonth）。
function validMonthDays(values) {
  return [...new Set((Array.isArray(values) ? values : [values]).filter((value) => value !== '' && value != null).map(Number).filter((value) => Number.isInteger(value) && value >= 1 && value <= 31))].sort((a, b) => a - b)
}
function monthDays(recurrence) {
  const days = Array.isArray(recurrence?.daysOfMonth) ? recurrence.daysOfMonth : recurrence?.dayOfMonth != null && recurrence.dayOfMonth !== '' ? [recurrence.dayOfMonth] : []
  return validMonthDays(days)
}

export function nextOccurrence(recurrence, after = new Date()) {
  if (!recurrence?.kind) return null
  const current = parts(after); let candidate = null
  if (recurrence.kind === 'daily') {
    for (let offset = 0; offset <= 2; offset += 1) {
      const date = addDays(current, offset)
      const due = fromParts(date.year, date.month, date.day, recurrence.hour, recurrence.minute); if (due > after) { candidate = due; break }
    }
  } else if (recurrence.kind === 'weekly') {
    const weekdays = normalizeWeekdays(recurrence.weekdays)
    for (let offset = 0; offset <= 14; offset += 1) {
      const date = addDays(current, offset); if (!weekdays.includes(weekday(date.year, date.month, date.day))) continue
      const due = fromParts(date.year, date.month, date.day, recurrence.hour, recurrence.minute); if (due > after) { candidate = due; break }
    }
  } else if (recurrence.kind === 'monthly') {
    const days = monthDays(recurrence)
    for (let offset = 0; offset <= 36; offset += 1) {
      const date = new Date(Date.UTC(current.year, current.month - 1 + offset, 1)); const year = date.getUTCFullYear(); const month = date.getUTCMonth() + 1
      for (const day of days) {
        if (day > daysInMonth(year, month)) continue
        const due = fromParts(year, month, day, recurrence.hour, recurrence.minute); if (due > after) { candidate = due; break }
      }
      if (candidate) break
    }
  }
  if (!candidate || (recurrence.until && candidate > new Date(recurrence.until))) return null
  return candidate
}

export function recurrenceLabel(recurrence) {
  if (!recurrence?.kind) return '单次提醒'
  const clock = `${String(recurrence.hour).padStart(2, '0')}:${String(recurrence.minute).padStart(2, '0')}`
  const pattern = recurrence.kind === 'daily' ? `每天 ${clock}`
    : recurrence.kind === 'weekly' ? `每周${normalizeWeekdays(recurrence.weekdays).map((day) => `周${WEEKDAY_NAMES[day - 1]}`).join('、')} ${clock}`
      : `每月${monthDays(recurrence).map((day) => `${day}日`).join('、')} ${clock}`
  return `${pattern}${recurrence.until ? `，截止 ${shanghaiDateTime(recurrence.until).replace(/\s.*$/, '')}` : ''}`
}

export function parseReminder(text, now = new Date()) {
  const original = String(text).trim(); if (!/提醒我/.test(original)) return null
  let rest = original.replace(/(?:请|麻烦)?\s*提醒我\s*[：:,，]?\s*/, ' '); const current = parts(now)
  const untilResult = parseUntil(rest); if (untilResult.error) return { error: untilResult.error }; rest = untilResult.rest
  const weekly = rest.match(/每周\s*(?:周|星期|礼拜)?\s*([一二三四五六日天1-7](?:\s*[、，,和及/]\s*(?:周|星期|礼拜)?\s*[一二三四五六日天1-7])*)/)
  const monthly = !weekly && rest.match(/每月\s*(?:的)?\s*((?:\d{1,2}|[零〇一二两三四五六七八九十]+)\s*(?:日|号)(?:\s*[、，,和及/&]\s*(?:\d{1,2}|[零〇一二两三四五六七八九十]+)\s*(?:日|号))*)/)
  const daily = !weekly && !monthly && rest.match(/(每天|每日|天天)/)
  const time = timeMatch(rest)
  if (weekly || monthly || daily) {
    if (!time) return { error: '循环提醒需要固定时间，例如：每天22:45提醒我早点休息。' }
    const clock = parseTime(time); if (!clock) return { error: '提醒时间不正确。' }
    let recurrence
    if (weekly) {
      const tokens = weekly[1].match(/[一二三四五六日天1-7]/g) || []; const weekdays = normalizeWeekdays(tokens.map((token) => token === '天' || token === '日' ? 7 : '一二三四五六'.indexOf(token) + 1 || Number(token)))
      if (!weekdays.length) return { error: '请写明每周哪几天提醒，例如：周一、周三。' }
      recurrence = { kind: 'weekly', weekdays, ...clock, until: untilResult.until }
    } else if (daily) {
      recurrence = { kind: 'daily', ...clock, until: untilResult.until }
    } else {
      const tokens = monthly[1].match(/\d{1,2}|[零〇一二两三四五六七八九十]+/g) || []
      const daysOfMonth = validMonthDays(tokens.map((token) => chineseNumber(token)))
      if (!daysOfMonth.length) return { error: '每月提醒日期需要是 1 到 31 日。' }
      recurrence = { kind: 'monthly', daysOfMonth, ...clock, until: untilResult.until }
    }
    const dueAt = nextOccurrence(recurrence, now); if (!dueAt) return { error: recurrence.until ? '截止日期之后没有可执行的提醒时间。' : '无法计算下一次提醒时间。' }
    rest = rest.replace(weekly?.[0] || monthly?.[0] || daily?.[0] || '', ' ').replace(time[0], ' '); const content = clean(rest)
    return content ? { dueAt, content, recurrence } : { error: '还缺少要提醒的事情。' }
  }
  const relative = rest.match(new RegExp(`(\\d+|[${NUMBER_CHARS}]+)\\s*(分钟|小时|天)后`))
  if (relative) {
    const amount = chineseNumber(relative[1]); if (!Number.isFinite(amount) || amount <= 0) return { error: '时间长度需要是大于 0 的数字。' }
    const dueAt = new Date(now.getTime() + amount * ({ 分钟: 60000, 小时: 3600000, 天: 86400000 }[relative[2]])); rest = rest.replace(relative[0], ' '); const content = clean(rest)
    return content ? { dueAt, content } : { error: '还缺少要提醒的事情。' }
  }
  let target = { year: current.year, month: current.month, day: current.day }; let hasDate = false
  // “下周六 / 下下周周六 / 本周五”这类按周的星期几精确落日期，避免误判成今天或下周整周。
  const weekdayPhrase = rest.match(/(下下|下|这|本)(?:周|星期|礼拜)?(?:的)?(?:周|星期|礼拜)?([一二三四五六日天])/)
  const full = !weekdayPhrase && rest.match(/(20\d{2})\s*[-年\/.]\s*(\d{1,2})\s*[-月\/.]\s*(\d{1,2})\s*日?号?/); const md = !weekdayPhrase && !full && rest.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/); const day = !weekdayPhrase && !full && !md && rest.match(/大后天|后天|明天|明日|今天|今日/)
  if (weekdayPhrase) {
    const offset = weekdayPhrase[1] === '下下' ? 2 : weekdayPhrase[1] === '下' ? 1 : 0
    const weekdayNumber = '一二三四五六日天'.indexOf(weekdayPhrase[2]) + 1
    // 当前自然周的周一 = 今天 - (今天星期几 - 1)，再推到 offset 周的同一天
    const monday = addDays(current, -(weekday(current.year, current.month, current.day) - 1))
    target = addDays(monday, offset * 7 + weekdayNumber - 1)
    rest = rest.replace(weekdayPhrase[0], ' '); hasDate = true
  }
  if (full) { target = { year: +full[1], month: +full[2], day: +full[3] }; rest = rest.replace(full[0], ' '); hasDate = true }
  else if (md) { target = { year: current.year, month: +md[1], day: +md[2] }; if (fromParts(target.year, target.month, target.day, 23, 59) <= now) target.year += 1; rest = rest.replace(md[0], ' '); hasDate = true }
  else if (day) { target = addDays(current, { 今天: 0, 今日: 0, 明天: 1, 明日: 1, 后天: 2, 大后天: 3 }[day[0]]); rest = rest.replace(day[0], ' '); hasDate = true }
  const oneTime = timeMatch(rest); if (!oneTime) return { error: '请写清提醒时间，例如：提醒我明天上午八点交作业。' }
  const clock = parseTime(oneTime); if (!clock) return { error: '提醒时间不正确。' }
  const dueAt = fromParts(target.year, target.month, target.day, clock.hour, clock.minute); if (dueAt <= now) return { error: hasDate ? '这个时间已经过去了。' : '今天的这个时间已经过去了，请补充“明天”。' }
  rest = rest.replace(oneTime[0], ' '); const content = clean(rest); return content ? { dueAt, content } : { error: '还缺少要提醒的事情。' }
}

export function parseAdminReminder(text, now = new Date()) {
  const match = String(text ?? '').trim().match(/^提醒\s*[：:]\s*(\d{5,})\s*[，,]\s*(.+)$/s)
  if (!match) return null
  const instruction = match[2].trim()
  return { userId: match[1], parsed: parseReminder(/提醒我/.test(instruction) ? instruction : `提醒我${instruction}`, now) }
}

function parseShanghaiInput(value) {
  const match = String(value || '').trim().match(/^(20\d{2})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/)
  if (!match) return null
  const date = fromParts(+match[1], +match[2], +match[3], +match[4], +match[5]); const local = parts(date); return local.year === +match[1] && local.month === +match[2] && local.day === +match[3] && local.hour === +match[4] && local.minute === +match[5] ? date : null
}
export function reminderUpdateFromInput(input, now = new Date()) {
  const content = String(input?.content || '').trim(); if (!content) throw new Error('提醒内容不能为空。')
  const dueAt = parseShanghaiInput(input?.dueAt); if (!dueAt || dueAt <= now) throw new Error('提醒时间必须是将来的有效时间。')
  const type = String(input?.recurrence?.kind || '')
  if (!type) return { content, dueAt, recurrence: null }
  const clock = parts(dueAt); let recurrence
  if (type === 'daily') {
    recurrence = { kind: 'daily', hour: clock.hour, minute: clock.minute }
  } else if (type === 'weekly') {
    const weekdays = normalizeWeekdays(input.recurrence.weekdays); if (!weekdays.length) throw new Error('请至少选择一个每周提醒日。')
    recurrence = { kind: 'weekly', weekdays, hour: clock.hour, minute: clock.minute }
  } else if (type === 'monthly') {
    const days = validMonthDays(input.recurrence.daysOfMonth ?? [input.recurrence.dayOfMonth].filter((value) => value !== '' && value != null))
    if (!days.length) throw new Error('每月提醒日期需要是 1 到 31 日。')
    recurrence = { kind: 'monthly', daysOfMonth: days, hour: clock.hour, minute: clock.minute }
  } else throw new Error('循环周期不正确。')
  if (input.recurrence.until) {
    const until = String(input.recurrence.until).match(/^(20\d{2})-(\d{2})-(\d{2})$/); if (!until) throw new Error('循环截止日期不正确。')
    recurrence.until = fromParts(+until[1], +until[2], +until[3], 23, 59).toISOString()
    if (dueAt > new Date(recurrence.until)) throw new Error('提醒时间不能晚于循环截止日期。')
  }
  const next = nextOccurrence(recurrence, now); if (!next) throw new Error('截止日期之后没有可执行的提醒时间。')
  return { content, dueAt: next, recurrence }
}

export class ReminderService {
  constructor(config, onebot, logger) { this.config = config; this.onebot = onebot; this.logger = logger; this.file = path.join(DATA_DIR, 'reminders.json'); this.tasks = []; this.timer = null; this.ticking = false; this.pacer = new SendPacer(config, logger, 'JiangysBot/Reminder') }
  async init() { this.tasks = await readJson(this.file, []); this.reschedule(); await this.tick() }
  reschedule() { clearInterval(this.timer); this.timer = setInterval(() => this.tick(), Math.max(1, this.config.value.reminders.checkIntervalSeconds) * 1000); this.timer.unref() }
  async save() { await writeJson(this.file, this.tasks) }
  list(userId) { return this.tasks.filter((t) => !userId || String(t.userId) === String(userId)).sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt)) }
  taskFor(userId, indexOrId) { const list = this.list(userId); return /^\d+$/.test(String(indexOrId)) ? list[Number(indexOrId) - 1] : list.find((t) => t.id === indexOrId) }
  async add(event, parsed, options = {}) {
    const userId = String(options.userId ?? event.user_id); const userTasks = this.list(userId); if (userTasks.length >= this.config.value.reminders.maxPerUser) throw new Error(`最多只能保留 ${this.config.value.reminders.maxPerUser} 个提醒。`)
    const task = { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, userId, username: options.username ?? event.sender?.card ?? event.sender?.nickname ?? '', content: parsed.content, dueAt: parsed.dueAt.toISOString(), recurrence: parsed.recurrence || null, createdAt: new Date().toISOString(), attempts: 0, retryAt: null }
    if (options.createdBy) task.createdBy = { userId: String(options.createdBy.userId), username: options.createdBy.username || '' }
    this.tasks.push(task); await this.save(); this.logger.info('JiangysBot/Reminder', `create task_id=${task.id} user_id=${task.userId} due_at=${task.dueAt} recurrence=${task.recurrence?.kind || 'none'} content=${JSON.stringify(task.content)}`); return task
  }
  async update(userId, indexOrId, parsed) {
    const task = this.taskFor(userId, indexOrId); if (!task) return null
    task.content = parsed.content; task.dueAt = parsed.dueAt.toISOString(); task.recurrence = parsed.recurrence || null; task.retryAt = null; task.attempts = 0; delete task.lastError; task.updatedAt = new Date().toISOString()
    await this.save(); this.logger.info('JiangysBot/Reminder', `update task_id=${task.id} user_id=${task.userId} due_at=${task.dueAt} recurrence=${task.recurrence?.kind || 'none'} content=${JSON.stringify(task.content)}`); return task
  }
  async remove(userId, indexOrId) {
    const task = this.taskFor(userId, indexOrId); if (!task) return null
    this.tasks = this.tasks.filter((t) => t.id !== task.id); await this.save(); this.logger.info('JiangysBot/Reminder', `remove task_id=${task.id} user_id=${task.userId}`); return task
  }
  async tick() {
    if (this.ticking || !this.config.value.reminders.enabled) return; this.ticking = true
    try {
      const now = Date.now()
      for (const task of [...this.tasks]) {
        if (new Date(task.dueAt).getTime() > now || (task.retryAt && new Date(task.retryAt).getTime() > now)) continue
        try {
          // 同一时刻到点的多条提醒由节拍器依次发出，每人之间隔 2~3 秒，
          // 不再在同一瞬间向所有人群发；排队本身增加的时间不算作送达异常。
          const overdue = now - new Date(task.dueAt).getTime() > 300000
          await this.pacer.run(() => this.onebot.sendPrivate(task.userId, `⏰ 提醒：${task.content}\n原定时间：${shanghaiDateTime(task.dueAt)}${overdue ? '\n（因断网或服务重启延迟送达）' : ''}`))
          const next = nextOccurrence(task.recurrence, new Date(now)); if (next) { task.dueAt = next.toISOString(); task.retryAt = null; task.attempts = 0; delete task.lastError; this.logger.info('JiangysBot/Reminder', `deliver status=ok task_id=${task.id} user_id=${task.userId} next_due_at=${task.dueAt}`) } else { this.tasks = this.tasks.filter((t) => t.id !== task.id); this.logger.info('JiangysBot/Reminder', `deliver status=ok task_id=${task.id} user_id=${task.userId} completed=true`) }
        } catch (error) { task.attempts += 1; task.lastError = error.message; task.retryAt = new Date(Date.now() + this.config.value.reminders.retryIntervalSeconds * 1000).toISOString(); this.logger.warn('JiangysBot/Reminder', `deliver status=retry task_id=${task.id} user_id=${task.userId} attempts=${task.attempts} error=${error.message}`) }
      }
      await this.save()
    } finally { this.ticking = false }
  }
  allowed(userId) { return !this.config.value.reminders.requirePrivatePermission || this.config.value.bot.privateAllowUsers.map(extractQQ).includes(String(userId)) }
}
