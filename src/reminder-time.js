import { chineseNumber, nextOccurrence, parseCalendarRule, parseRecurrenceEnd, parseReminder, reminderClock, timeMatch } from './reminders.js'
import { normalizeLegacyReminderContent } from './reminder-content.js'
import { shanghaiDate, shanghaiTime, weekdayLabel } from './utils.js'

const DAY = 86400000
const relativeDay = /大后天|后天|明天|明日|明早|明晨|明晚|明夜|今天|今日|今早|今晨|今晚|今夜/
const monthDay = /(?:(20\d\d)[-/.年])?(\d{1,2})月(\d{1,2})[日号]/
const fullDate = /(20\d\d)[-/.](\d{1,2})[-/.](\d{1,2})/
const namedWeekday = /(本|这|下下|下)?(?:周|星期|礼拜)([一二三四五六日天])/
const namedDates = new RegExp([monthDay,fullDate,namedWeekday,relativeDay].map(pattern=>pattern.source).join('|'),'gu')
const referencedDay = /当天|当日|那一天|那天|同一天|第二天|次日|翌日|前一天|当晚|那晚/u
const referenceOffset = word => /第二天|次日|翌日/u.test(word) ? 1 : word === '前一天' ? -1 : 0
const offset = {大后天:3, 后天:2, 明天:1, 明日:1, 明早:1, 明晨:1, 明晚:1, 明夜:1}
const duration = /(?:半|[\d零〇一二两三四五六七八九十]+)\s*(?:个?小时|分钟|天)\s*(?:以?后|之后)|(?:过|再过)\s*(?:半|[\d零〇一二两三四五六七八九十]+)\s*(?:个?小时|分钟|天)/
const cadence = /工作日|每(?:个|到|逢)?周末|每(?:个)?双休日|每(?:天|日|周|个?月|个?星期|个?礼拜)|天天/
const vague = /一会儿?|等会儿?|稍后/
const sameTime = /(?:(?:差不多|大概)?也(?:是|在|按)?|差不多(?:是|在)?|就(?:是|在))(?:这|那)(?:个)?(?:时候|时间(?:点)?|时刻|点儿?)|(?:跟|和)(?:刚才|刚刚|那会儿?|上(?:一)?(?:条|个))(?:的)?(?:提醒)?(?:的)?(?:时间|时候|点)?(?:一样|相同|差不多|一个(?:时间|点))|(?:按|照|沿用)(?:刚才|刚刚|上(?:一)?(?:条|个))(?:的)?(?:提醒)?的?(?:时间|钟点|时刻)|(?:同一(?:个)?|同样的?|相同的?)(?:时间(?:点)?|时刻|钟点)/u
const timingEnd = new RegExp('(?:[，,；;。\\s]*)(?:(?:今天|明天|后天|今晚|明晚|晚上|下午|上午|早上)\\s*)?' + '(?:' + sameTime.source + ')(?:左右|就好|就行|吧|啊)?(?:[，,\\s]*一起提醒(?:我)?)?[。！!\\s]*$','u')
const periodStart = /^(?:凌晨|早上|上午|中午|下午|傍晚|晚上|夜里)/

export function sameTimeAnswer(text) {
  return sameTime.test(text) && !text.replace(timingEnd,'').trim()
}
export function reminderTimeAnswer(text) {
  return /^(?:(?:就|那就|选|选在|是|改成|改在|请在|在|定在|定于|大概|大约|差不多)?[今明后大早晚深夜零周星期礼拜天日号年月午上下凌晨一二三四五六七八九十两点时分半刻钟个小时以后的第\d:.：/\s-]+)(?:吧|就好|就行|左右|的样子)?[。！!]?$/u.test(text.trim()) || sameTimeAnswer(text.trim())
}
// Identify the leading scheduling words only. The date and clock themselves are
// validated below against the actual turn time and Beijing calendar.
const leadingTokens = [
  sameTime,
  referencedDay,
  /[（(]\s*(?:星期|礼拜|周)[一二三四五六日天]\s*[）)]/,
  /\s|北京时间|改在|改到|改成|定在|从|在|于|开始|起|截止(?:到|至)?/,
  /大后天|后天|[今明](?:天|日|晨|早上?|晚上?|夜)/,
  /(?:这|本|下下|下)个?月|今年|明年|后年|(?:每(?:一个|个)?|所有)?工作日|每(?:个|到|逢)?周末|每(?:个)?双休日|每日|每天|天天|每(?:个?月|个?星期|个?礼拜|周)|(?:下下|下|本|这)?(?:星期|礼拜|周)/,
  /凌晨|午夜|清晨|早晨|早上?|上午|中午|正午|午间|下午|傍晚|晚上?|夜里|夜间/,
  /再过|过|等会儿?|一会儿?|稍后|个?小时|分钟|以后|之后/,
  /(?:和|及|到|至|[～~—，,])(?=\s*(?:周|星期|礼拜|[一二三四五六日天\d]))/,
  /[年月日天号钟点时分刻半后\d零〇一二两三四五六七八九十:：./、-]/,
]
const leadingSchedule = new RegExp('^(?:' + leadingTokens.map(token => token.source).join('|') + ')+','u')
export function timingLead(text) {
  const lead = (text.match(leadingSchedule)?.[0] || '').trimEnd().replace(/(?:改在|定在|改到|改成|从|在|于)$/u,'')
  const hasTime = reminderClock(lead) || duration.test(lead) || relativeDay.test(lead) || referencedDay.test(lead) || vague.test(lead) || cadence.test(lead) || /(?:这|本|下下|下)个?月\d/u.test(lead) || sameTime.test(lead) ||
    /(?:周|星期|礼拜)[一二三四五六日天]|\d(?:月\d|[-/.]\d)/u.test(lead)
  return hasTime ? lead : ''
}
function leadingClause(text) {
  let when = timingLead(text)
  // The permissive date grammar also accepts “一”, “起” and digits. Once a
  // full clock is known, keep words like “一起吃饭” and “3D 打印” in the task.
  const clock = timeMatch(when)
  const time = clock || when.match(duration)
  if (time) {
    let end = time.index + time[0].trimEnd().length
    const minutes = clock?.[3]
    if (minutes && /[点时]\s*[一\d]+$/u.test(time[0].trimEnd()) &&
        (text.slice(end-minutes.length).startsWith('一起') || /^\d+[A-Za-z]/u.test(text.slice(end-minutes.length)))) end -= minutes.length
    const tail = when.slice(end)
    if (!tail.match(namedDates) && !referencedDay.test(tail) && !cadence.test(tail)) when = when.slice(0,end)
  }
  // A date without a clock can run into the beginning of an item such as
  // “明天3D打印” or “明天一起整理资料”. Keep the number or verb with the item.
  if (!time && !cadence.test(when)) {
    const lastDate = [...when.matchAll(namedDates)].at(-1)
    if (lastDate) {
      const end = lastDate.index + lastDate[0].length
      if (/^\s*(?:\d+[A-Za-z]|一起|起床|开始)/u.test(text.slice(end)) && !when.startsWith('从')) when = when.slice(0,end)
    }
  }
  const subject = text.slice(when.length).replace(/^[：:，,\s]+/u,'').trim()
  return {when,subject,explicitSubject:Boolean(reminderClock(when) || duration.test(when))}
}
// A reference without an item name still needs context from the conversation.
export function unnamedReminderSubject(value) {
  return /^(?:一下|一声|一次|吧|就好|就行|(?:继续|处理|继续做)?(?:它|这|那|刚才|上次|之前)(?:[一二两三四五六七八九十几\d]+)?(?:个|件|项|条|些|组)?(?:事[情项]?|任务|提醒|待办)?)(?:吧|就行)?[。！!\s]*$/u.test(value.trim())
}

// In “明天同样的时间，交报告也要提醒我” the task comes before
// the reminder verb. Keep its wording apart from both the date and the clock.
export function directSameTimeReminder(text) {
  if (cadence.test(text) || /[?？“”「」]|如果|假如|举例|还是|或者|要不要|能否|能不能|是否|不想|不必|不要|不用|不需要|无需|别.{0,5}提醒|取消|撤销|改(?:到|为|成)|合并|一起提醒|帮我(?:查|搜|生成|推送)|发给我/u.test(text)) return null
  const middle = /(?:也要|也请|也|还要|再)?(?:提醒(?:一下)?我|喊我|叫我)(?:一下)?/u.exec(text)
  if (!middle) return null
  const prefix = text.slice(0,middle.index).trim().replace(/^(?:另外|还有|顺便)[，,、\s]*/u,'').replace(/[，,\s]+$/u,'')
  const after = text.slice(middle.index+middle[0].length).trim().replace(/[。！!]+$/u,'')
  if (/(?:提醒(?:一下)?我|喊我|叫我)|[；;]/u.test(after)) return null
  if (sameTime.test(prefix) && timingLead(prefix)===prefix && /[\p{L}\p{N}]/u.test(after) && !timingLead(after) && !unnamedReminderSubject(after))
    return {when:prefix,subject:after,explicitSubject:true}
  const ending = /(?:也(?:要|需要|请)?|还(?:要|需要)|需要|请|记得)?(?:进行)?(?:提醒(?:一下)?我|喊我|叫我)(?:一下|一声)?(?:吧)?[。！!\s]*$/u.exec(text)
  if (!ending) return null
  const front = text.slice(0,ending.index).trim().replace(/[，,、\s]+$/u,'').replace(/^(?:另外|还有|顺便)[，,、\s]*/u,'')
  const {when,subject} = leadingClause(front)
  if (!sameTime.test(when) || !subject || !/[\p{L}\p{N}]/u.test(subject) || unnamedReminderSubject(subject)) return null
  return {when,subject,explicitSubject:true}
}

function scheduleClause(text) {
  const sameTimeTask = directSameTimeReminder(text)
  if (sameTimeTask) return sameTimeTask
  const marker = /提醒(?:一下)?我(?:一下)?|喊我(?:一声)?|叫我(?:一声)?/.exec(text)
  if (!marker) {
    const clause = leadingClause(text)
    return !clause.when || /还是|或者|或是/.test(text) ? {when:text} : clause
  }
  const front = text.slice(0, marker.index).trim().replace(/[，,。！？；\s]+$/u,'')
  const before = front.split(/[。！？；;]|[，,](?!\s*(?:(?:周|星期|礼拜)?[一二三四五六日天1-7]|\d{1,4}[-/.年月日号]))/u).at(-1) || ''
  const after = text.slice(marker.index + marker[0].length).replace(/^[：:，,\s]+/u,'')
  // A clock reference may follow the new item without punctuation, e.g.
  // “提醒我晚上做 Ruby 实验差不多也是这个时候”. Only peel a scheduling suffix.
  const ref = after.match(timingEnd)
  if (ref && !/[《「“"'叫]\s*$/u.test(after.slice(0,ref.index))) {
    const body = after.slice(0,ref.index).trim().replace(/[，,。；;\s]+$/u,'')
    const base = scheduleClause(text.slice(0,marker.index + marker[0].length) + body)
    const period = base.subject?.match(periodStart)?.[0] || ''
    return {when:[base.when,period,ref[0]].join(' '),subject:base.subject?.slice(period.length).trim()}
  }
  if (reminderClock(before) || duration.test(before) || vague.test(before) || sameTime.test(before)) return {when:before,subject:after,explicitSubject:true}
  const trailing = after.match(/[，,；;。]\s*([^，,；;。]+?)[。！？!]?$/u)
  if (trailing) {
    const suffix = timingLead(trailing[1])
    const rest = trailing[1].slice(suffix.length).trim()
    if (suffix && /^(?:吧|左右|就好|就行|整)?$/u.test(rest)) {
      const body = after.slice(0,trailing.index)
      const lead = timingLead(body)
      return {when:[before,lead,suffix].join(' ').trim(),subject:body.slice(lead.length).trim()}
    }
  }
  const clause = leadingClause(after)
  return {...clause, when:[before,clause.when].join(' ').trim()}
}
const clockText = ({hour,minute}) => [hour,minute].map(n => String(n).padStart(2,'0')).join(':')
function shiftDate(date, days) {
  const start = Date.parse(date + 'T00:00:00Z')
  // Preserve an invalid input for the caller's date validation.
  if (!Number.isFinite(start) || new Date(start).toISOString().slice(0,10) !== date) return date
  return new Date(start + days * DAY).toISOString().slice(0,10)
}

// “周五晚提醒我第二天早上上课” has two dates. Resolve the second against
// the actual notification date, so the stored task is clear when read later.
const eventDay = new RegExp('^(?:' + referencedDay.source + '|' + namedWeekday.source + ')(?=\\s*(?:早|上午|下午|中午|傍晚|晚|凌晨|夜|清晨|\\d|[一二两三四五六七八九十]+点))','u')
function eventContent(content, date, spokenAt) {
  return content.replace(eventDay, word => {
    const weekday = word.match(namedWeekday)
    const target = weekday ? userDate(word, weekday[1] ? spokenAt : new Date(date + 'T00:00:00+08:00')).date :
      shiftDate(date,referenceOffset(word))
    return Number(target.slice(5,7)) + '月' + Number(target.slice(8)) + '日（' + weekdayLabel(target) + '）' + (word.endsWith('晚') ? '晚上' : '')
  })
}

export function referencedReminderWhen(text) {
  const when = /提醒(?:一下)?我|喊我|叫我/.test(text) ? scheduleClause(text).when :
    timingLead(text) || text.match(timingEnd)?.[0] || ''
  return sameTime.test(when) ? when.trim() : ''
}

export function userDate(text, at) {
  const local = shanghaiDate(at)
  const full = text.match(monthDay) || text.match(fullDate)
  if (full) {
    let year = full[1] || local.slice(0,4)
    const md = full[2].padStart(2,'0') + '-' + full[3].padStart(2,'0')
    if (!full[1] && md < local.slice(5)) year = Number(year) + 1
    return {date: year + '-' + md, absolute: true}
  }
  const correction = text.match(/(?:不是|不要)(?:今天|明天)[，,\s]*(?:而?是|改(?:成|到|为))(今天|明天)/)
  const relative = correction?.[1] || text.match(relativeDay)?.[0]
  if (relative) return {date: shiftDate(local, offset[relative] || 0)}
  const weekday = text.match(namedWeekday)
  if (weekday) {
    const days = '一二三四五六日'
    const delta = days.indexOf(weekday[2].replace('天','日')) - days.indexOf(weekdayLabel(local).slice(-1))
    const weeks = weekday[1] === '下下' ? 2 : weekday[1] === '下' ? 1 : 0
    return {date: shiftDate(local, weekday[1] ? delta + weeks*7 : (delta+7)%7), absolute: true}
  }
}

// A model may phrase a clarification, but it cannot introduce calendar facts.
export function groundedReminderQuestion(question, ...facts) {
  const tokens = /(?:[0-9〇零一二三四五六七八九十]{4}年)?[0-9一二三四五六七八九十]{1,3}月[0-9一二三四五六七八九十]{1,3}(?:日|号)?|(?:\d{4}[-/.])?\d{1,2}[-/.]\d{1,2}|(?:大后天|后天|明天|今天|昨天)|(?:下下|下|本|这)?(?:周|星期|礼拜)[一二三四五六日天]|(?:凌晨|早上|上午|中午|下午|晚上|傍晚)?(?:\d{1,2}:\d{2}|[\d零〇一二两三四五六七八九十]{1,3}[点时](?:半|一刻|三刻|[\d零〇一二三四五六七八九十]{1,3}分)?)/gu
  const collect = text => String(text || '').normalize('NFKC').replace(/\s/gu,'').match(tokens) || []
  const known = new Set(facts.flatMap(collect))
  return collect(question).every(value=>known.has(value))
}

export function reminderDayQuestion(now, clock) {
  const local = shanghaiTime(now)
  const label = date => Number(date.slice(5,7)) + '月' + Number(date.slice(8)) + '日' + weekdayLabel(date)
  const tomorrow = label(shiftDate(local.date,1))
  const choice = '今天（' + label(local.date) + '）还是明天（' + tomorrow + '）'
  const clockLabel = clock && (clock.dayOffset ? '晚上十二点' + (clock.minute ? clock.minute + '分' : '') : clockText(clock))
  return '现在是北京时间' + label(local.date) + '凌晨 ' + local.time + '。' +
    (clock ? '你说的 ' + clockLabel + '，是指' + choice + '？' : '你想' + choice + '收到提醒？几点合适？')
}

// A relative day belongs to the user turn that supplied it. A later clock-only
// answer can cross midnight while the original calendar day stays fixed.
export function resolveReminderWhen(turns, args, now = new Date(), reference) {
  const local = shanghaiTime(now)
  const early = local.hour < 6
  let day, clock, relative, dayConfirmed = false, earlierDay = '', recurring = false, originalRule, subject, refersToTime = false
  let unresolvedDay = '', conflictQuestion = '', explicitSubject = false
  const timing = []
  for (const [index, turn] of turns.entries()) {
    const text = turn.text.trim()
    const clause = scheduleClause(text)
    const when = clause.when
    if (sameTime.test(when)) refersToTime = true
    timing.push(when)
    if (index === 0) {
      subject = clause.subject
      explicitSubject = clause.explicitSubject || (turns.length > 1 && /(?:提醒(?:一下)?我|喊我|叫我)/u.test(text) &&
        turns.slice(1).every(reply => reminderTimeAnswer(reply.text)))
    }
    const at = new Date(turn.at ?? now)
    if (!Number.isFinite(at.getTime())) return {question:'你想在哪一天、几点收到提醒？'}
    let calendar
    try { calendar = parseCalendarRule(when,at) } catch (error) {
      if (error.message !== '这些日期是几月份的？') return {question:error.message}
      const answer = turns.slice(index+1).find(reply =>
        /^(?:(?:20\d\d年)?\d{1,2}|这(?:个)?|本|下下?个?)月份?[吧。！]?$/u.test(reply.text.trim()))
      if (!answer) return {question:error.message}
      const prefix = answer.text.trim().replace(/份?[吧。！]?$/u,'')
      try { calendar = parseCalendarRule(prefix+when,new Date(answer.at ?? now)) }
      catch (invalid) { return {question:invalid.message} }
    }
    const frequency = cadence.exec(when) || (calendar && {index:when.indexOf(calendar.phrase)})
    if (frequency) {
      recurring = true
      const end = parseRecurrenceEnd(text)
      if (end.error) return {question:end.error}
      originalRule = parseReminder(text,at)?.recurrence || (calendar ? {...calendar.rule,until:end.until} : originalRule)
    }
    // A weekday inside “每周三” describes the recurrence, not its start date.
    const start = when.match(/从(.+?)(?:开始|起)/u)?.[1] ?? (frequency ? when.slice(0,frequency.index) : when)
    let namedDay = userDate(start, at)
    // The two names in “明天（周四）” must describe the same day. Treat
    // the weekday as an annotation, so a midnight rollover cannot split it.
    const paired = start.match(/(大后天|后天|明天|明日|今天|今日)\s*[（(]?\s*((?:星期|礼拜|周)[一二三四五六日天])/u)
    if (paired) {
      const relativeDate = userDate(paired[1],at).date
      const namedWeek = userDate(paired[2],at).date
      if (weekdayLabel(relativeDate) !== weekdayLabel(namedWeek)) {
        conflictQuestion = '你说的“'+paired[1]+'”是'+relativeDate+'（'+weekdayLabel(relativeDate)+'），'+
          paired[2]+'是'+namedWeek+'。你想哪天收到提醒？'
        namedDay = undefined
      } else namedDay = {date:relativeDate,absolute:true}
    }
    const dayRef = start.match(referencedDay)
    if (dayRef) {
      const prefix = text.slice(0,text.indexOf(dayRef[0]))
      const candidates = new Set(Array.from(prefix.matchAll(namedDates),m => userDate(m[0],at).date))
      if (candidates.size > 1) {
        namedDay = undefined
        unresolvedDay = dayRef[0]
      } else if (candidates.size) {
        namedDay = {date:shiftDate([...candidates][0],referenceOffset(dayRef[0])),absolute:true}
      } else if (!namedDay) {
        const timestamp = Date.parse(reference?.dueAt)
        if (Number.isFinite(timestamp) && (!reference.confirmedAt || Date.parse(reference.confirmedAt) <= +at)) {
          namedDay = {date:shiftDate(shanghaiDate(timestamp),referenceOffset(dayRef[0])),absolute:true}
        } else unresolvedDay = dayRef[0]
      }
    }
    if (!namedDay && turn.askedDay) {
      const answer = text.match(/^(\d{1,2})[日号](?:吧)?[。！]?$/)
      const choices = [shanghaiDate(at),shiftDate(shanghaiDate(at),1)]
      let date = answer && choices.find(d => Number(d.slice(8)) === Number(answer[1]))
      if (answer && !date && (unresolvedDay || conflictQuestion)) {
        const md = String(Number(answer[1])).padStart(2,'0')
        const thisMonth = shanghaiDate(at).slice(0,8)
        const nextMonth = shiftDate(thisMonth + '01',31).slice(0,8)
        if (Number(md) >= 1 && Number(md) <= 31) date = (thisMonth + md < choices[0] ? nextMonth : thisMonth) + md
      }
      if (date) namedDay = {date,absolute:true}
    }
    if (namedDay) {
      conflictQuestion = ''
      unresolvedDay = ''
      day = namedDay
      relative = undefined
      dayConfirmed = namedDay.absolute || (turn.askedDay && /今天|明天|今日|明日|后天/.test(when) && !/还是|或|也许/.test(when))
      earlierDay = shanghaiDate(at) !== local.date ? namedDay.date : ''
    }
    const wait = when.match(duration)?.[0] || (index > 0 && when.match(/^(半|[\d零〇一二两三四五六七八九十]+)\s*(?:个?小时|分钟)(?=吧?$)/u)?.[0])
    if (wait) {
      const phrase = /后|过/.test(wait) ? wait : '过' + wait
      relative = parseReminder(phrase + '提醒我办理事项',at)?.dueAt
      conflictQuestion = ''
      unresolvedDay = ''
      clock = undefined
      day = undefined
      dayConfirmed = false
      continue
    }
    const timed = reminderClock(when)
    const bare = index > 0 && when.match(/^([零〇一二两三四五六七八九十\d]+)(?:吧|就行|就好)?[。！]?$/)
    const hour = bare ? chineseNumber(bare[1]) : -1
    if (timed || (hour >= 0 && hour <= 23)) {
      clock = timed || {hour, minute:0}
      relative = undefined
    } else if (sameTime.test(when)) {
      const timestamp = Date.parse(reference?.dueAt)
      if (!Number.isFinite(timestamp) || (reference.confirmedAt && !(Date.parse(reference.confirmedAt)<=+at))) continue
      const saved = shanghaiTime(timestamp)
      const period = when.match(/凌晨|早上|上午|中午|下午|傍晚|晚上|夜里|今晚|明晚/)?.[0]
      const compatible = !period || (/晚|夜/.test(period) ? saved.hour >= 17 || saved.hour < 2 :
        period === '下午' ? saved.hour >= 12 && saved.hour < 19 : period === '中午' ? saved.hour >= 11 && saved.hour < 15 :
        period === '凌晨' ? saved.hour < 6 : saved.hour < 12)
      if (!compatible) continue
      clock = {hour:saved.hour, minute:saved.minute}
      relative = undefined
      if (!day && !recurring) day = {date:saved.date}
    }
  }
  if (conflictQuestion) return {question:conflictQuestion,confirmDay:true}
  if (unresolvedDay) return {question:'你说的“' + unresolvedDay + '”是几月几日或周几？',confirmDay:true}
  if (!clock && !relative) return early && !dayConfirmed && (!recurring || day) ?
    {question:reminderDayQuestion(now),confirmDay:true} : {question:'几点提醒你合适？直接告诉我时间就行。'}
  const source = String(args || '').trim()
  let parsed = parseReminder(source.includes('提醒我') ? source : '提醒我' + source, now, {allowPast:true})
  if (subject && unnamedReminderSubject(subject)) {
    // Only a later user turn can name the missing items on this route. A
    // checklist tool can instead select a real group from the user's records.
    const item = parsed?.content?.trim()
    if (!item || unnamedReminderSubject(item) || !turns.slice(1).some(turn=>turn.text.includes(item)))
      return {question:'要提醒你的是哪些具体事项？'}
    subject = item
  }
  if (subject && (!parsed?.content || refersToTime || (explicitSubject && !recurring) || eventDay.test(subject) ||
      /^(?:(?:下下|下|本|这)?(?:周|星期|礼拜)[一二三四五六日天]|\d{1,2}月\d{1,2}[日号])/u.test(subject))) {
    parsed = {...parsed, content:subject}
  }
  if (!relative && early && !dayConfirmed && (!recurring || day)) {
    const prior = earlierDay ? `你前一条消息里说的日期是 ${earlierDay}。` : ''
    return {question:prior + reminderDayQuestion(now,clock), confirmDay:true}
  }
  if (!parsed?.content) return {question:parsed?.error || '要我在这个时间提醒你做什么？'}
  if (recurring) {
    const actual = parseReminder(timing.join(' ') + '提醒我办理事项',now)
    const rule = originalRule || actual?.recurrence || parsed.recurrence
    if (!rule || !clock) return {question:'你希望按什么周期、几点提醒？'}
    const recurrence = {...rule,hour:clock.hour,minute:clock.minute}
    if (clock.dayOffset) recurrence.dayOffset = clock.dayOffset
    else delete recurrence.dayOffset
    const startAt = day ? Date.parse(day.date + 'T00:00:00+08:00') : +now
    if (!Number.isFinite(startAt) || (day && shanghaiDate(new Date(startAt)) !== day.date)) return {question:'这个起始日期无效，想从哪天开始？'}
    const threshold = day ? startAt + (clock.dayOffset || 0) * DAY - 1 : +now
    const dueAt = nextOccurrence(recurrence,new Date(Math.max(+now,threshold)))
    if (!dueAt) return {question:'这个周期里没有将来的提醒时间，想改到哪天？'}
    return {parsed:{content:parsed.content,recurrence,dueAt},args:source}
  }
  if (parsed.recurrence) return {question:'你希望单次收到提醒，还是按某个周期重复？'}
  function savedContent(date,dueAt) {
    const authored = new Date(turns[0].at ?? now)
    if (subject && eventDay.test(subject)) return eventContent(subject,date,authored)
    return normalizeLegacyReminderContent({content:parsed.content,createdAt:authored,dueAt})
  }
  if (!clock && relative) {
    if (relative <= now) return {question:'原先说的时间已经过去了，想改到几点？'}
    const when = shanghaiTime(relative)
    const content = savedContent(when.date,relative)
    return {parsed:{content, dueAt:relative}, args:when.date + ' ' + when.time + ' ' + content}
  }
  const date = day?.date || local.date
  const midnight = Date.parse(date + 'T00:00:00Z')
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0,10) !== date) return {question:'这个日期无效，能告诉我正确的月、日吗？'}
  const dateAt = shiftDate(date,clock.dayOffset || 0)
  const time = clockText(clock)
  const dueAt = new Date(dateAt + 'T' + time + ':00+08:00')
  if (dueAt <= now) return day ? {question:`北京时间 ${dateAt} ${time} 已经过了，想改到哪天、几点？`} :
    {question:`今天的 ${time} 已经过了。要改到明天的 ${time}，还是另选日期和时间？`,confirmDay:true}
  const content = savedContent(dateAt,dueAt)
  return {parsed:{content,dueAt},args:dateAt + ' ' + time + ' ' + content}
}
