import { userDate } from './reminder-time.js'
import { shanghaiDate } from './utils.js'

const dayMs = 86400000
const week = /^(本|这|下下|下)(?:个)?(?:周|星期|礼拜)$/
const calendar = /(?:20\d\d年)?\d{1,2}月\d{1,2}[日号]|20\d\d[-/.]\d{1,2}[-/.]\d{1,2}|(?:下下|下|本|这)?(?:周|星期|礼拜)[一二三四五六日天]|(?:下下|下|本|这)(?:个)?(?:周|星期|礼拜)|大后天|后天|[今明][天日早晨晚夜]/u
const period = /凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里|夜间|[今明][早晨晚夜]/u
const normalize = text => String(text || '').normalize('NFKC').replace(/\s/gu,'').toLowerCase()
const genericToken = /(?:请问|请|麻烦|帮我|给我|让我|你|我|自己|的|那|看看|看下|看一下|查看|查询|查下|查一下|列一下|列出|说下|说说|告诉我|一下|都|总共|一共|所有|全部|还剩下|剩余|剩下|还剩|还有没有|有没有|还有|有|哪些|哪几项|哪几个|哪几条|几项|几条|什么|啥|其他|其它|别的|待执行|未完成|没完成|要做|要办|要处理|需要做|定时|任务|待办|事项|提醒|清单|吗|么|呢|呀|啊|吧|[，,。？！?!])/uy

// Only a whole question about the user's reminders qualifies. Leave named topics,
// task creation and requests to generate a training plan to the normal AI router.
export function asksForTaskOverview(message) {
  if (message.length>256) return false
  const text = normalize(message).replace(calendar,'').replace(period,'')
  if (/提醒(?:一下)?我/u.test(text) || !/任务|待办|提醒|事项/u.test(text) ||
      !/[?？]|吗|呢|哪些|几[项条个]|什么|啥|(?:还|没)有|查|看|列|告诉我|说下|说说/u.test(text)) return false
  // Consume one token at a time: overlapping phrases must never cause backtracking
  // over a long pasted message ending in an unrelated word.
  genericToken.lastIndex=0
  while (genericToken.lastIndex<text.length) if (!genericToken.test(text)) return false
  return true
}

function listWindow(evidence, now) {
  const day = evidence.match(calendar)?.[0]
  const timeOfDay = evidence.match(period)?.[0]
  if (!day && !timeOfDay) return null
  const today = shanghaiDate(now)
  const weekMatch = day?.match(week)
  if (weekMatch) {
    const midnight = Date.parse(today + 'T00:00:00+08:00')
    const weekday = (new Date(today + 'T00:00:00Z').getUTCDay() + 6) % 7
    const weeksAhead = {本:0,这:0,下:1,下下:2}[weekMatch[1]]
    const start = midnight + (7 * weeksAhead - weekday) * dayMs
    return {start,end:start + 7 * dayMs,label:day}
  }
  const date = day ? userDate(day,now)?.date : today
  const midnight = Date.parse(date + 'T00:00:00+08:00')
  if (!Number.isFinite(midnight) || shanghaiDate(new Date(midnight)) !== date) return null
  let hours = [0,24]
  if (timeOfDay) {
    if (timeOfDay === '凌晨') hours=[0,6]
    else if (/早|晨|上午/u.test(timeOfDay)) hours=[6,12]
    else if (timeOfDay === '中午') hours=[11,14]
    else if (timeOfDay === '下午') hours=[12,18]
    else if (timeOfDay === '傍晚') hours=[17,20]
    else hours=[18,24]
  }
  return {start:midnight + hours[0]*3600000, end:midnight + hours[1]*3600000,
    label:[day,timeOfDay!==day && timeOfDay].filter(Boolean).join('') || date}
}

export function taskListQuery(message, call, now) {
  const text = normalize(message)
  const overview = asksForTaskOverview(text)
  let reference = normalize(call.reference)
  if (overview || !text.includes(reference)) reference=''
  // A date can be part of a named task ("准备明天的课程"). Look for the
  // requested notification day outside the quoted subject first.
  const explicit = normalize(call.dateScope)
  const outside = reference ? text.replace(reference,'') : text
  const pureScope = reference && !reference.replace(calendar,'').replace(period,'').replace(/的|定时|任务|提醒|安排|待办|事项/gu,'')
  const explicitInText = explicit && text.includes(explicit) && (calendar.test(explicit) || period.test(explicit))
  const evidence = overview || pureScope ? text : explicitInText ? explicit : outside
  const window = listWindow(evidence, now)
  if (pureScope) reference=''
  if (reference && window) {
    const date = evidence.match(calendar)?.[0]
    const part = evidence.match(period)?.[0]
    for (const scope of [date,part]) if (scope && reference.startsWith(scope)) reference=reference.slice(scope.length).replace(/^的/u,'')
  }
  return {reference,window}
}
