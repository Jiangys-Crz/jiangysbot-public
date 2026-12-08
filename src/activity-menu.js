import { userDate } from './reminder-time.js'
import { reminderClock, timeMatch } from './reminders.js'
import { shanghaiTime, weekdayLabel } from './utils.js'

const selectionLead = /^(?:(?:那我|我|那就)?(?:就选|就用|选用|选|用|是|要|按|换到|改到|定在|安排在)|那就|就)\s*/u
const dayPrefix = /^(?:20\d\d-\d{2}-\d{2}|(?:20\d\d年)?\d{1,2}月\d{1,2}[日号]|大后天|后天|明天|今天|(?:下下|下|本|这)?(?:周|星期|礼拜)[一二三四五六日天])/u
const periods = {凌晨:[0,6],早上:[6,12],上午:[6,12],中午:[11,14],下午:[12,18],傍晚:[17,20],晚上:[18,24]}
const replay = /^(?:请)?(?:把)?(?:刚才的?|上面的|这些)?(?:选项|候选(?:时段|时间)?|可选(?:时段|时间)|方案)(?:都有哪些|有哪些|再(?:发|看|说)(?:一下|一遍|一次))\??$|^(?:再看|重新发)(?:一下|一遍)?(?:选项|候选时段|方案)\??$/u

export function menuOrdinal(text, count) {
  const value = text.normalize('NFKC').trim().replace(selectionLead,'')
    .replace(/[。!]$/u,'').replace(/(?:吧|就行|来)$/u,'').trim()
  if (/^(?:最后|最末)(?:一个|一项|一条|那项|那个)$/u.test(value)) return count || null
  const match = /^(?:方案\s*)?(倒数)?第?\s*(\d{1,2}|[一二两三四五六七八九十])\s*(?:个方案|个|项|条|节|门|种|号)?$/u.exec(value)
  if (!match) return null
  const num = /^\d+$/.test(match[2]) ? Number(match[2]) : '零一二三四五六七八九十'.indexOf(match[2].replace('两','二'))
  if (!match[1]) return num
  return num>0 && num<=count ? count+1-num : 0
}

export function choiceLine(slot, index) {
  return (index+1)+'. '+slot.date+' '+slot.start+'–'+slot.end+'（'+weekdayLabel(slot.date)+'）'
}

// Only accept a complete clock token. “两点之前” asks for a different slot.
function clockFilter(text, inheritedPeriod) {
  const match = timeMatch(text)
  if (!match || match[0]!==text) return null
  const period = match[1] || inheritedPeriod
  const clock = reminderClock(!match[1] && period ? period+text : text)
  if (!clock || clock.dayOffset) return null
  const ambiguous = !period && !text.includes(':') && clock.hour>=1 && clock.hour<=12
  return value=>{
    const [hour, minute] = value.split(':').map(Number)
    return (ambiguous ? hour%12===clock.hour%12 : hour===clock.hour) && minute===clock.minute
  }
}

function timeFilter(text) {
  if (!text) return ()=>true
  const period = periods[text]
  if (Array.isArray(period)) return slot=>{
    const hour = Number(slot.start.slice(0,2))
    return hour>=period[0] && hour<period[1]
  }
  const range = text.split(/[到至~～–—-]/u)
  if (range.length>2) return null
  const start = clockFilter(range[0])
  if (!start) return null
  if (range.length===1) return slot=>start(slot.start)
  const end = clockFilter(range[1],timeMatch(range[0])?.[1])
  return end && (slot=>start(slot.start) && end(slot.end))
}

function dayFilter(day, now) {
  if (!day) return ()=>true
  const weekday = /^(?:星期|周|礼拜)([一二三四五六日天])$/u.exec(day)
  if (weekday) return date=>weekdayLabel(date)==='周'+weekday[1].replace('天','日')
  // The user is pointing to a visible date, even if the menu spans New Year.
  const monthDay = /^(\d{1,2})月(\d{1,2})[日号]$/u.exec(day)
  if (monthDay) return date=>date.slice(5)===monthDay[1].padStart(2,'0')+'-'+monthDay[2].padStart(2,'0')
  const date = userDate(day,now)?.date
  return value=>value===date
}

export function activityMenuReply(message, choices, now) {
  if (!choices.length || message.length>80) return null
  let text = message.normalize('NFKC').replace(/\s/gu,'').replace(/[。!]+$/u,'')
  const show = (rows=choices)=>rows.map(slot=>choiceLine(slot,choices.indexOf(slot))).join('\n')
  if (replay.test(text)) return {reply:'可选时段如下。\n'+show()}

  const inquiry = /\?|吗|呢|几点|哪天|什么时候|哪个时间/u.test(text)
  text = text.replace(/\?+$/u,'').replace(/(?:是|在|从)?(?:几点(?:开始|到几点)?|哪天|什么时候|哪个时间)(?:呀|啊)?$/u,'')
    .replace(/(?:可以吗|行吗|好吗|吗|呢)$/u,'')
  const number = menuOrdinal(text,choices.length)
  if (number!=null) {
    const slot = choices[number-1]
    if (!slot) return {reply:'请从这些时段里选一个。\n'+show()}
    return inquiry ? {reply:choiceLine(slot,number-1)+'。要用这个时段，可以回复“第'+number+'个”。'} : {slot}
  }

  text = text.replace(selectionLead,'').replace(/(?:吧|就行)$/u,'')
    .replace(/(?:的)?(?:那[个段项]|这[个段项]|那一段|这个时间|时段|开始的|的)$/u,'')
    .replace(/^([今明])晚/u,'$1天晚上').replace(/^([今明])早/u,'$1天早上')
  const day = text.match(dayPrefix)?.[0] || ''
  const matchTime = timeFilter(text.slice(day.length))
  if (!text || !matchTime) return null
  const matchDay = dayFilter(day,now)
  const matches = choices.filter(slot=>matchDay(slot.date) && matchTime(slot))
  if (!matches.length) return {reply:'刚才的候选里没有这个时段。\n'+show()}
  if (matches.length>1) return {reply:'有多个时段符合。请回复原列表中的序号。\n'+show(matches)}
  const local = /^(?:今天|明天)$/u.test(day) ? shanghaiTime(now) : null
  if (inquiry || local?.hour<6) {
    const lead = local?.hour<6 ? '现在是北京时间 '+local.text+'。你指的是这个时段吗？' : '对应的时段是'
    return {reply:lead+'\n'+show(matches)+'\n要选它，可以回复“第'+(choices.indexOf(matches[0])+1)+'个”。'}
  }
  return {slot:matches[0]}
}
