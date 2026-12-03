import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { SendPacer } from './human-delay.js'
import { normalizeLegacyReminderContent } from './reminder-content.js'
import { DATA_DIR, extractQQ, isQQOpenId, readJson, shanghaiDate, shanghaiDateTime, textToList, writeJson } from './utils.js'

const OFFSET = 8 * 3600000
const DELIVERY_HISTORY_AGE = 48 * 3600000
const DELIVERY_HISTORY_LIMIT = 24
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
  if (/[:：]/.test(match[0]) && !match[3]) return null
  if (/\d$/.test(match[0]) && /^\d/.test(match.input.slice(match.index + match[0].length))) return null
  let period = (match[1] || '').replace(/^[今明](?:天)?/, '')
  if (period === '晚' || period === '夜') period = '晚上'
  let hour = chineseNumber(match[2])
  const minute = match[3] === '半' ? 30 : match[3] === '一刻' ? 15 : match[3] === '三刻' ? 45 : match[3] ? chineseNumber(match[3]) : 0
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) return null
  if (['晚上', '夜里', '夜间'].includes(period) && (hour === 12 || hour === 0)) return { hour: 0, minute, dayOffset: 1 }
  if (['凌晨', '午夜'].includes(period) && hour === 12) hour = 0
  if (['下午', '傍晚', '晚上', '夜里', '夜间'].includes(period) && hour > 0 && hour < 12) hour += 12
  if (['中午', '正午', '午间'].includes(period) && hour >= 1 && hour <= 3) hour += 12
  return { hour, minute }
}
const PERIOD = '[今明](?:天)?(?:早上?|晨|晚上?|夜)|凌晨|午夜|清晨|早晨|上午|中午|正午|午间|下午|傍晚|早上?|晚上?|夜里|夜间|晨'
const CLOCK_PATTERN = new RegExp(`(?<!\\d)(${PERIOD})?\\s*(\\d{1,2}|[${NUMBER_CHARS}]+)\\s*(?:[:：点时])\\s*(?:(\\d{1,2}|半|一刻|三刻|[${NUMBER_CHARS}]+)\\s*分?)?\\s*钟?`)
const BARE_CLOCK_PATTERN = new RegExp(`(${PERIOD})\\s*(\\d{1,2}|[${NUMBER_CHARS}]+)(?=\\s|$|提醒我|[，,。])`)
const DURATION = `(\\d+|半|[${NUMBER_CHARS}]+)\\s*(?:个\\s*)?(分钟|小时|天)`
const AFTER_DURATION = new RegExp(`(?:再?过\\s*)?${DURATION}\\s*(?:以|之)?后`)
const IN_DURATION = new RegExp(`再?过\\s*${DURATION}`)
function relativeMatch(text) {
  const after = text.match(AFTER_DURATION)
  const within = text.match(IN_DURATION)
  return within && (!after || within.index < after.index) ? within : after
}
export function timeMatch(text) {
  // In “周五八点”, 五 identifies the weekday and 八 is the hour.
  const value = String(text ?? '').replace(
    /(?:周|星期|礼拜)[一二三四五六日天1-7](?:\s*[、，,和及/]\s*(?:周|星期|礼拜)?[一二三四五六日天1-7])*(?=[零〇一二两三四五六七八九十\d]+\s*[:：点时])/gu,
    weekday => '#'.repeat(weekday.length),
  )
  const clock = value.match(CLOCK_PATTERN)
  const bare = value.match(BARE_CLOCK_PATTERN)
  return bare && (!clock || bare.index < clock.index) ? bare : clock
}
export function reminderClock(text) {
  const match = timeMatch(text)
  return match && parseTime(match)
}
function parseUntil(text) {
  const match = text.match(/(?:截止(?:日期)?(?:为|于|到|至)?|截至|循环(?:到|至)|直到)\s*(20\d{2})\s*[-年\/.]\s*(\d{1,2})\s*[-月\/.]\s*(\d{1,2})\s*[日号]?/)
  if (!match) return { until: null }
  const date = fromParts(+match[1], +match[2], +match[3], 23, 59)
  const local = parts(date); if (local.year !== +match[1] || local.month !== +match[2] || local.day !== +match[3]) return { error: '循环截止日期不正确。' }
  return { phrase: match[0], until: date.toISOString() }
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
  // “周一晚上十二点”以周一为循环日，实际在周二零点触发。
  const carry = recurrence.dayOffset === 1 ? 1 : 0
  const current = addDays(parts(after), -carry); let candidate = null
  if (recurrence.kind === 'daily') {
    for (let offset = 0; offset <= 2; offset += 1) {
      const date = addDays(current, offset)
      const due = fromParts(date.year, date.month, date.day + carry, recurrence.hour, recurrence.minute); if (due > after) { candidate = due; break }
    }
  } else if (recurrence.kind === 'weekly') {
    const weekdays = normalizeWeekdays(recurrence.weekdays)
    for (let offset = 0; offset <= 14; offset += 1) {
      const date = addDays(current, offset); if (!weekdays.includes(weekday(date.year, date.month, date.day))) continue
      const due = fromParts(date.year, date.month, date.day + carry, recurrence.hour, recurrence.minute); if (due > after) { candidate = due; break }
    }
  } else if (recurrence.kind === 'monthly') {
    const days = monthDays(recurrence)
    for (let offset = 0; offset <= 36; offset += 1) {
      const date = new Date(Date.UTC(current.year, current.month - 1 + offset, 1)); const year = date.getUTCFullYear(); const month = date.getUTCMonth() + 1
      for (const day of days) {
        if (day > daysInMonth(year, month)) continue
        const due = fromParts(year, month, day + carry, recurrence.hour, recurrence.minute); if (due > after) { candidate = due; break }
      }
      if (candidate) break
    }
  }
  if (!candidate || (recurrence.until && candidate > new Date(recurrence.until))) return null
  return candidate
}

export function recurrenceLabel(recurrence) {
  if (!recurrence?.kind) return '单次提醒'
  const clock = `${recurrence.dayOffset === 1 ? '次日 ' : ''}${String(recurrence.hour).padStart(2, '0')}:${String(recurrence.minute).padStart(2, '0')}`
  const pattern = recurrence.kind === 'daily' ? `每天 ${clock}`
    : recurrence.kind === 'weekly' ? `每周${normalizeWeekdays(recurrence.weekdays).map((day) => `周${WEEKDAY_NAMES[day - 1]}`).join('、')} ${clock}`
      : `每月${monthDays(recurrence).map((day) => `${day}日`).join('、')} ${clock}`
  return `${pattern}${recurrence.until ? `，截止 ${shanghaiDateTime(recurrence.until).replace(/\s.*$/, '')}` : ''}`
}

export function parseReminder(text, now = new Date(), {allowPast = false} = {}) {
  const original = String(text).trim(); if (!/提醒我/.test(original)) return null
  const current = parts(now)
  const marker = /(?:请|麻烦)?\s*提醒我\s*[：:,，]?\s*/.exec(original)
  const before = original.slice(0, marker.index)
  let after = original.slice(marker.index + marker[0].length)
  const timedPrefix = Boolean(timeMatch(before) || relativeMatch(before))
  const vague = /一会儿?|等会儿?|稍后/
  if (!timedPrefix && (vague.test(before) || /^(?:再?过)?(?:一会儿?|等会儿?|稍后)/.test(after) && !relativeMatch(after))) return {error:'你想过几分钟，或在几点收到提醒？'}
  let rest = timedPrefix ? before : [before, after].join(' ')
  const remainingContent = value => clean(timedPrefix ? [clean(value).replace(/^(?:请|麻烦)?\s*(?:在|于)?$/,''), after].join(' ') : value)
  const time = timeMatch(rest)
  const dateScope = time && !timedPrefix ? rest.slice(0, time.index + time[0].length) : rest
  const weekly = dateScope.match(/每周\s*(?:周|星期|礼拜)?\s*([一二三四五六日天1-7](?:\s*[、，,和及/]\s*(?:周|星期|礼拜)?\s*[一二三四五六日天1-7])*)/)
  const monthly = !weekly && dateScope.match(/每月\s*(?:的)?\s*((?:\d{1,2}|[零〇一二两三四五六七八九十]+)\s*(?:日|号)(?:\s*[、，,和及/&]\s*(?:\d{1,2}|[零〇一二两三四五六七八九十]+)\s*(?:日|号))*)/)
  const daily = !weekly && !monthly && dateScope.match(/(每天|每日|天天)/)
  if (weekly || monthly || daily) {
    const untilResult = parseUntil(original)
    if (untilResult.error) return { error: untilResult.error }
    if (untilResult.phrase) {
      rest = rest.replace(untilResult.phrase, ' ')
      after = after.replace(untilResult.phrase, ' ')
    }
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
    rest = rest.replace(weekly?.[0] || monthly?.[0] || daily?.[0] || '', ' ').replace(time[0], ' '); const content = remainingContent(rest)
    return content ? { dueAt, content, recurrence } : { error: '还缺少要提醒的事情。' }
  }
  const relative = relativeMatch(dateScope)
  if (relative) {
    const amount = relative[1] === '半' ? 0.5 : chineseNumber(relative[1]); if (!Number.isFinite(amount) || amount <= 0) return { error: '时间长度需要是大于 0 的数字。' }
    const dueAt = new Date(now.getTime() + amount * ({ 分钟: 60000, 小时: 3600000, 天: 86400000 }[relative[2]])); rest = rest.replace(relative[0], ' '); const content = remainingContent(rest)
    return content ? { dueAt, content } : { error: '还缺少要提醒的事情。' }
  }
  let target = { year: current.year, month: current.month, day: current.day }; let hasDate = false
  // “下周六 / 下下周周六 / 本周五”这类按周的星期几精确落日期，避免误判成今天或下周整周。
  const weekdayPhrase = dateScope.match(/(下下|下|这|本)(?:周|星期|礼拜)(?:的)?(?:周|星期|礼拜)?([一二三四五六日天])/)
  const full = !weekdayPhrase && dateScope.match(/(20\d{2})\s*[-年\/.]\s*(\d{1,2})\s*[-月\/.]\s*(\d{1,2})\s*日?号?/); const md = !weekdayPhrase && !full && dateScope.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/)
  const day = !weekdayPhrase && !full && !md && dateScope.match(new RegExp(`大后天|后天|明天|明日|今天|今日|[今明](?=(?:早上?|晨|晚上?|夜)\\s*[\\d${NUMBER_CHARS}]+(?:[:：点时]|\\s|$|[，,。]))`))
  if (weekdayPhrase) {
    const offset = weekdayPhrase[1] === '下下' ? 2 : weekdayPhrase[1] === '下' ? 1 : 0
    const weekdayNumber = '一二三四五六日'.indexOf(weekdayPhrase[2].replace('天', '日')) + 1
    // 当前自然周的周一 = 今天 - (今天星期几 - 1)，再推到 offset 周的同一天
    const monday = addDays(current, -(weekday(current.year, current.month, current.day) - 1))
    target = addDays(monday, offset * 7 + weekdayNumber - 1)
    rest = rest.replace(weekdayPhrase[0], ' '); hasDate = true
  }
  if (full) { target = { year: +full[1], month: +full[2], day: +full[3] }; rest = rest.replace(full[0], ' '); hasDate = true }
  else if (md) { target = { year: current.year, month: +md[1], day: +md[2] }; if (target.month < current.month || target.month === current.month && target.day < current.day) target.year += 1; rest = rest.replace(md[0], ' '); hasDate = true }
  else if (day) { target = addDays(current, { 今: 0, 今天: 0, 今日: 0, 明: 1, 明天: 1, 明日: 1, 后天: 2, 大后天: 3 }[day[0]]); rest = rest.replace(day[0], ' '); hasDate = true }
  const oneTime = timeMatch(rest)
  if (!oneTime) return { error: /一会儿?|等会儿?|稍后/.test(rest) ? '你想过几分钟，或在几点收到提醒？' : '请写清提醒时间，例如：提醒我明天上午八点交作业。' }
  const clock = parseTime(oneTime); if (!clock) return { error: '提醒时间不正确。' }
  if (target.month < 1 || target.month > 12 || target.day < 1 || target.day > daysInMonth(target.year, target.month)) return {error:'提醒日期不正确。'}
  const dueAt = fromParts(target.year, target.month, target.day + (clock.dayOffset || 0), clock.hour, clock.minute)
  if (dueAt <= now && !allowPast) return { error: hasDate ? '这个时间已经过去了。' : '今天的这个时间已经过去了，请补充“明天”。' }
  rest = rest.replace(oneTime[0], ' '); const content = remainingContent(rest); return content ? { dueAt, content } : { error: '还缺少要提醒的事情。' }
}

export function parseAdminReminder(text, now = new Date()) {
  const match = String(text ?? '').trim().match(/^提醒\s*[：:]\s*(\d{5,}|[\da-f]{32})\s*[，,]\s*(.+)$/is)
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

function reminderJob(input) {
  if (!['training', 'research', 'headlines', 'general'].includes(input?.mode) ||
      typeof input.target !== 'string' || !input.target.trim() || input.target.length > 2000 ||
      ![0, 1].includes(input.dayOffset ?? 0)) throw new Error('提醒任务的类别、要求或目标日期无效。')
  const job = {mode:input.mode, target:input.target.trim(), dayOffset:input.dayOffset ?? 0}
  if (input.targetDate != null) {
    const date = input.targetDate
    const timestamp = Date.parse(date)
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(timestamp) ||
      new Date(timestamp).toISOString().slice(0,10) !== date) throw new Error('无效的委托内容日期。')
    job.targetDate = date
  }
  return job
}

export class ReminderService {
  constructor(config, onebot, logger, { compose, runJob, file } = {}) {
    this.config = config; this.onebot = onebot; this.logger = logger
    this.compose = compose; this.runJob = runJob; this.file = file || path.join(DATA_DIR, 'reminders.json')
    this.recentDeliveries = new Map()
    this.deliveryHistory = new Map()
    this.confirmedTimes = new Map()
    this.tasks = []; this.timer = null; this.ticking = false
    this.pendingSave = Promise.resolve(); this.needsSave = false
    this.pacer = new SendPacer(config, logger, 'JiangysBot/Reminder')
  }
  async init() {
    const data = await readJson(this.file, [])
    this.tasks = Array.isArray(data) ? data : data.tasks
    if (!Array.isArray(this.tasks)) throw new Error('提醒文件格式无效')
    this.recentDeliveries = new Map(Object.entries(data.recentDeliveries || {}))
    this.deliveryHistory = new Map(Object.entries(data.deliveryHistory || {}))
    this.confirmedTimes = new Map(Object.entries(data.confirmedTimes || {}))
    this.reschedule()
    await this.tick()
  }
  reschedule() {
    clearInterval(this.timer)
    this.timer = setInterval(() => this.tick().catch(error => this.logger.warn('JiangysBot/Reminder', error.message)), Math.max(1, this.config.value.reminders.checkIntervalSeconds) * 1000)
    this.timer.unref()
  }
  serialize(change) {
    const result = this.pendingSave.then(change, change)
    this.pendingSave = result
    return result
  }
  save(tasks = this.tasks, recent = this.recentDeliveries, confirmed = this.confirmedTimes) {
    return writeJson(this.file, recent.size || this.deliveryHistory.size || confirmed.size ? {tasks,recentDeliveries:Object.fromEntries(recent),
      ...(this.deliveryHistory.size && {deliveryHistory:Object.fromEntries(this.deliveryHistory)}),
      ...(confirmed.size && {confirmedTimes:Object.fromEntries(confirmed)})} : tasks)
  }
  async publish(tasks, recent = this.recentDeliveries, confirmation) {
    let confirmed = this.confirmedTimes
    if (confirmation) {
      const {userId,id,dueAt,at} = confirmation
      confirmed = new Map([...confirmed].filter(([,entry]) => at-entry.at <= 10*60000))
      confirmed.set(userId,{id,dueAt,at})
    }
    await this.save(tasks,recent,confirmed)
    this.confirmedTimes = confirmed
    this.recentDeliveries = recent
    this.tasks = tasks
    this.needsSave = false
  }
  async saveDeliveryState() {
    // QQ may already have accepted the message. Keep that delivery in memory
    // even if writing fails, and retry the snapshot before the next dispatch.
    this.needsSave = true
    await this.publish(this.tasks)
  }
  deliveryHistoryFor(userId, now = Date.now()) {
    const user = String(userId)
    const saved = this.deliveryHistory.get(user)
    const rows = Array.isArray(saved) ? saved.slice() : []
    // Older backups kept only one delivery per recipient. Checklist edits can
    // change that copy, so use it as evidence only while it is unmodified.
    const legacy = this.recentDeliveries.get(user)
    if (legacy && String(legacy.userId) === user && !legacy.updatedAt && !rows.some(row => row.id === legacy.id && row.dueAt === legacy.dueAt)) {
      rows.push({id:legacy.id,userId:user,content:legacy.content,dueAt:legacy.dueAt,deliveredAt:legacy.deliveredAt,text:''})
    }
    return rows.filter(row => row.userId === user && typeof row.content === 'string' && Number.isFinite(Date.parse(row.dueAt)) &&
      Number.isFinite(row.deliveredAt) && row.deliveredAt <= now && now - row.deliveredAt <= DELIVERY_HISTORY_AGE)
      .sort((a,b) => b.deliveredAt-a.deliveredAt).slice(0, DELIVERY_HISTORY_LIMIT).map(row => ({...row}))
  }
  rememberDelivery(receipt) {
    for (const [user,rows] of this.deliveryHistory) {
      if (!Array.isArray(rows) || !rows.some(row => receipt.deliveredAt-row.deliveredAt <= DELIVERY_HISTORY_AGE)) this.deliveryHistory.delete(user)
    }
    const previous = this.deliveryHistoryFor(receipt.userId, receipt.deliveredAt)
      .filter(row => row.id !== receipt.id || row.dueAt !== receipt.dueAt)
    this.deliveryHistory.set(receipt.userId, [receipt,...previous].slice(0, DELIVERY_HISTORY_LIMIT))
  }
  list(userId) { return this.tasks.filter((t) => !userId || String(t.userId) === String(userId)).sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt)) }
  taskFor(userId, indexOrId) { const list = this.list(userId); return /^\d+$/.test(String(indexOrId)) ? list[Number(indexOrId) - 1] : list.find((t) => t.id === indexOrId) }
  privateConfirmation(event, task) {
    if (!task || event?.message_type !== 'private' || String(event.user_id) !== task.userId || task.createdBy) return
    return {userId:task.userId,id:task.id,dueAt:task.dueAt,at:event.receivedAt || Date.now()}
  }
  async add(event, parsed, options = {}) {
    const userId = String(options.userId ?? event.user_id)
    const task = { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, userId, username: options.username ?? event.sender?.card ?? event.sender?.nickname ?? '', content: parsed.content, dueAt: parsed.dueAt.toISOString(), recurrence: parsed.recurrence || null, createdAt: new Date().toISOString(), attempts: 0, retryAt: null }
    if (options.createdBy) task.createdBy = { userId: String(options.createdBy.userId), username: options.createdBy.username || '' }
    if (options.job) task.job = reminderJob(options.job)
    return this.serialize(async () => {
      const confirmation = this.privateConfirmation(event,task)
      if (confirmation && !task.job && !task.recurrence) {
        // Older snapshots have no origin field; a saved private confirmation
        // can still identify the last such reminder without adopting a group task.
        const confirmedId = this.confirmedTimes.get(userId)?.id
        const existing = this.tasks.find(row => row.userId === userId && !row.createdBy && !row.job && !row.recurrence &&
          !row.items && !row.paused && (row.origin === 'private' || row.id === confirmedId) &&
          row.dueAt === task.dueAt && row.content === task.content)
        if (existing) {
          await this.publish(this.tasks,this.recentDeliveries,{...confirmation,id:existing.id})
          return existing
        }
        task.origin = 'private'
      }
      if (this.list(userId).length >= this.config.value.reminders.maxPerUser) throw new Error(`最多只能保留 ${this.config.value.reminders.maxPerUser} 个提醒。`)
      await this.publish([...this.tasks, task], this.recentDeliveries, confirmation)
      this.logger.info('JiangysBot/Reminder', `create task_id=${task.id} user_id=${task.userId} due_at=${task.dueAt} recurrence=${task.recurrence?.kind || 'none'} content=${JSON.stringify(task.content)}`)
      return task
    })
  }
  async update(userId, indexOrId, parsed, options = {}) {
    const id = options.byId ? indexOrId : this.taskFor(userId, indexOrId)?.id
    if (!id) return null
    return this.serialize(async () => {
      const previous = this.tasks.find(item => item.id === id && String(item.userId) === String(userId))
      if (!previous) return null
      if (options.matches && !options.matches(previous)) throw Object.assign(new Error('这项定时任务已发生变化，请重新查看。'),{status:409})
      const task = { ...previous, content: parsed.content, dueAt: parsed.dueAt.toISOString(), recurrence: parsed.recurrence || null, retryAt: null, attempts: 0, updatedAt: new Date().toISOString() }
      if (task.content !== previous.content) task.contentUpdatedAt = task.updatedAt
      if (typeof options.paused === 'boolean') task.paused = options.paused
      delete task.lastError
      if (parsed.content !== previous.content || options.job || parsed.recurrence) delete task.items
      delete task.prepared
      if (options.job) task.job = reminderJob(options.job)
      else if (Object.hasOwn(options, 'job') || task.content !== previous.content) delete task.job
      await this.publish(this.tasks.map(item => item === previous ? task : item), this.recentDeliveries, this.privateConfirmation(options.event,task))
      this.logger.info('JiangysBot/Reminder', `update task_id=${task.id} user_id=${task.userId} due_at=${task.dueAt} recurrence=${task.recurrence?.kind || 'none'} content=${JSON.stringify(task.content)}`)
      return task
    })
  }
  async remove(userId, indexOrId, {matches,byId} = {}) {
    const id = byId ? indexOrId : this.taskFor(userId, indexOrId)?.id
    if (!id) return null
    return this.serialize(async () => {
      const current = this.tasks.find(item => item.id === id && String(item.userId) === String(userId))
      if (!current) return null
      if (matches && !matches(current)) throw Object.assign(new Error('这项定时任务已发生变化，请重新查看。'),{status:409})
      await this.publish(this.tasks.filter(item => item !== current))
      this.logger.info('JiangysBot/Reminder', `remove task_id=${current.id} user_id=${current.userId}`)
      return current
    })
  }
  checklistSources(user, now) {
    const present = this.list(user).filter(row => !row.recurrence && !row.job && !row.createdBy && !row.paused)
    const delivered = this.recentDeliveries.get(user)
    if (delivered && now >= delivered.deliveredAt && now - delivered.deliveredAt <= 48*3600000 &&
        !present.some(row => row.id === delivered.id)) present.push(delivered)
    return present
  }

  async replaceChecklist(event, source, items, dueAt, now) {
    const user = String(event.user_id)
    return this.serialize(async () => {
      if (!this.allowed(user) || !this.config.value.reminders.enabled) throw new Error('当前没有私聊提醒权限。')
      const active = this.list(user)
      const previous = source && active.find(row => row.id === source.id)
      const recent = new Map(this.recentDeliveries)
      const stored = previous || recent.get(user)
      if (source && (stored !== source || !this.checklistSources(user,now).includes(source))) throw new Error('原提醒已经变化，请查看最新待办后再调整。')
      if (!previous && items.length && active.length >= this.config.value.reminders.maxPerUser) throw new Error('待发提醒已达到上限。')
      if (dueAt && (!Number.isFinite(+dueAt) || +dueAt <= now)) throw new Error('这个时间已经过去，想改到什么时候？')
      const tasks = this.tasks.filter(item => item !== previous)
      if (source && recent.get(user)?.id === source.id) recent.delete(user)
      let task
      if (items.length) {
        const content = items.join('、')
        if (items.length > 24 || content.length > 2000) throw new Error('一次提醒请保留不超过 24 件事和 2000 字。')
        task = {id:source?.id || randomUUID(),userId:user,username:previous?.username || event.sender?.nickname || '',
          items,content,recurrence:null,createdAt:source?.createdAt || new Date(now).toISOString(),
          updatedAt:new Date(now).toISOString(),dueAt:dueAt?.toISOString() || source?.dueAt,attempts:0,retryAt:null}
        if (dueAt) tasks.push(task)
        else recent.set(user,{...task,deliveredAt:source.deliveredAt})
      }
      await this.publish(tasks,recent,dueAt && this.privateConfirmation(event,task))
      return task
    })
  }
  canDeliver(task) {
    return !task.paused && this.tasks.includes(task) && this.config.value.reminders.enabled &&
      this.config.value.bot?.enabled !== false && this.config.value.bot?.privateEnabled !== false &&
      this.onebot.canSendActive !== false && (!this.config.value.qq || isQQOpenId(task.userId)) && this.allowed(task.userId)
  }
  async deliveryText(task, now) {
    const scheduledAt = shanghaiDateTime(task.dueAt)
    const overdue = now - Date.parse(task.dueAt) > 300000
    if (!this.compose) throw new Error('定时任务尚未配置 AI。')
    const occurrence = structuredClone(task)
    if (occurrence.items?.length) {
      occurrence.items = occurrence.items.map(content => normalizeLegacyReminderContent({...task, items: undefined, content}))
      occurrence.content = occurrence.items.join('、')
    } else {
      occurrence.content = normalizeLegacyReminderContent(task)
    }
    return this.compose({
      content: occurrence.content, scheduledAt, deliveredAt: shanghaiDateTime(now),
      scheduledDate: shanghaiDate(new Date(task.dueAt)), deliveryDate: shanghaiDate(new Date(now)),
      recurrence: recurrenceLabel(task.recurrence), overdue, delegated: Boolean(task.createdBy),
    }, occurrence, Number(now))
  }
  async prepareOccurrence(task, now) {
    const deliveryDate = shanghaiDate(new Date(now))
    if (task.prepared?.dueAt === task.dueAt && task.prepared.text &&
        (task.job || task.prepared.deliveryDate === deliveryDate)) return task.prepared.text
    if (task.job && !this.runJob) throw new Error('未配置到期任务处理器。')
    const result = task.job ? await this.runJob(structuredClone(task), Number(now)) : await this.deliveryText(task, now)
    if (typeof result !== 'string' || !result.trim() || result.length > 16000 || /\[CQ:/i.test(result)) throw new Error('到期任务未能生成有效内容。')
    return this.serialize(async () => {
      if (!this.canDeliver(task)) return ''
      task.prepared = { dueAt: task.dueAt, text: result.trim() }
      if (!task.job) task.prepared.deliveryDate = deliveryDate
      await this.saveDeliveryState()
      return task.prepared.text
    })
  }
  async tick(now = Date.now()) {
    if (this.ticking || !this.config.value.reminders.enabled || this.onebot.canSendActive === false) return
    this.ticking = true
    const startedAt = Date.now()
    const deliveryTime = () => Number(now) + Math.max(0, Date.now() - startedAt)
    try {
      await this.serialize(() => this.needsSave ? this.saveDeliveryState() : undefined)
      for (const task of [...this.tasks]) {
        if (!this.canDeliver(task) || Date.parse(task.dueAt) > now || (task.retryAt && Date.parse(task.retryAt) > now)) continue
        let failure, receipt
        try {
          const text = await this.prepareOccurrence(task, deliveryTime())
          const sent = await this.pacer.run(async () => {
            await this.pendingSave.catch(() => {})
            if (!text || !this.canDeliver(task)) return false
            if (!task.job && task.prepared?.deliveryDate !== shanghaiDate(new Date(deliveryTime()))) return false
            await this.onebot.sendPrivate(task.userId, text)
            receipt = {id:task.id, userId:String(task.userId), content:task.content, dueAt:task.dueAt,
              deliveredAt:deliveryTime(), text:text.slice(0,600)}
            return true
          })
          if (!sent) continue
        } catch (error) { failure = error }
        await this.serialize(async () => {
          if (receipt) this.rememberDelivery(receipt)
          if (!this.tasks.includes(task)) {
            if (receipt) await this.saveDeliveryState()
            return
          }
          const next = failure ? null : nextOccurrence(task.recurrence, new Date(now))
          if (failure) {
            task.attempts = Number(task.attempts || 0) + 1; task.lastError = failure.message
            task.retryAt = new Date(Number(now) + this.config.value.reminders.retryIntervalSeconds * 1000).toISOString()
            this.logger.warn('JiangysBot/Reminder', `deliver status=retry task_id=${task.id} user_id=${task.userId} attempts=${task.attempts} error=${failure.message}`)
          } else if (next) {
            task.dueAt = next.toISOString(); task.retryAt = null; task.attempts = 0
            delete task.prepared; delete task.lastError
            this.logger.info('JiangysBot/Reminder', `deliver status=ok task_id=${task.id} user_id=${task.userId} next_due_at=${task.dueAt}`)
          } else {
            if (!task.job && !task.createdBy && !task.recurrence) {
              for (const [user,entry] of this.recentDeliveries) if (now-entry.deliveredAt > 48*3600000) this.recentDeliveries.delete(user)
              this.recentDeliveries.set(String(task.userId),{id:task.id,userId:String(task.userId),items:task.items || [task.content],
                content:task.content,dueAt:task.dueAt,createdAt:task.createdAt,deliveredAt:Number(now)})
            }
            this.tasks = this.tasks.filter(item => item !== task)
            this.logger.info('JiangysBot/Reminder', `deliver status=ok task_id=${task.id} user_id=${task.userId} completed=true`)
          }
          await this.saveDeliveryState()
        })
      }
    } finally { this.ticking = false }
  }
  allowed(userId) { return !this.config.value.reminders.requirePrivatePermission || textToList(this.config.value.bot.privateAllowUsers).map(extractQQ).includes(String(userId)) }
}
