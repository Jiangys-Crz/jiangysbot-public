// Date wording belongs to the day the notification is read. The calendar days
// here are already Beijing dates; UTC arithmetic is only used to count days.
const dayMs = 86400000
const relativeDays = {大前天:-3,前天:-2,昨天:-1,昨日:-1,昨晚:-1,今天:0,今日:0,今早:0,今晚:0,明天:1,明日:1,明早:1,明晚:1,次日:1,第二天:1,后天:2,大后天:3}
const calendarWords = new RegExp(Object.keys(relativeDays).sort((a,b)=>b.length-a.length).join('|') +
  '|(?:20\\d{2}年)?\\d{1,2}月\\d{1,2}[日号]|20\\d{2}[-/]\\d{1,2}[-/]\\d{1,2}|(?:下下|下|本|这|上)?(?:周|星期|礼拜)[一二三四五六日天]','gu')

function localDay(value) {
  const m = String(value || '').match(/^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})/u)
  return m && Date.UTC(+m[1],+m[2]-1,+m[3]) / dayMs
}

function wordFacts(word, base) {
  if (Object.hasOwn(relativeDays,word)) return {kind:'relative', day:base + relativeDays[word]}
  const wd = word.match(/^(下下|下|本|这|上)?(?:周|星期|礼拜)([一二三四五六日天])$/u)
  if (wd) {
    const weekday = '日一二三四五六'.indexOf(wd[2].replace('天','日'))
    const current = new Date(base*dayMs).getUTCDay()
    const weeks = {下下:2,下:1,本:0,这:0,上:-1}
    const delta = wd[1] ? (weekday+6)%7 - (current+6)%7 + 7*weeks[wd[1]] : (weekday-current+7)%7
    return {kind:'weekday', weekday, day:wd[1] ? base+delta : undefined, next:base+delta}
  }
  const digits = word.match(/\d+/g).map(Number)
  const [month,date] = digits.slice(-2)
  const year = digits.length===3 ? digits[0] : new Date(base*dayMs).getUTCFullYear()
  let day = Date.UTC(year,month-1,date)/dayMs
  // A December preview can refer to January; a delayed January notice can
  // still mention December. Resolve a yearless label to its nearest instance.
  if (digits.length===2 && Math.abs(day-base)>183) day = Date.UTC(year+Math.sign(base-day),month-1,date)/dayMs
  return {kind:'absolute',day:new Date(day*dayMs).getUTCDate()===date ? day : NaN}
}

function phrases(text,base) {
  const result = []
  let group = [], end = 0
  const line = String(text || '').normalize('NFKC').replace(/https?:\/\/[^\s，。；]+/gu,' ')
  for (const match of line.matchAll(calendarWords)) {
    const part = wordFacts(match[0],base)
    // Bind adjacent labels such as “明天（12月5日，周六）” to the same
    // calendar day. Independent clauses (“今天准备，周六上课”) stay separate.
    if (!group.length || group.some(p=>p.kind===part.kind) || !/^(?:\s|[()、，,]|也就是|就是|即|是)*$/u.test(line.slice(end,match.index))) {
      group = []
      result.push(group)
    }
    group.push(part)
    end = match.index + match[0].length
  }
  return result
}

function agrees(parts,day) {
  const weekday = new Date(day*dayMs).getUTCDay()
  return parts.every(p=>(p.day===undefined || p.day===day) && (p.weekday===undefined || p.weekday===weekday))
}

export class ReminderCalendarError extends Error {}

// Validate the task text already normalized by the scheduler. A mention
// of the dispatch day alone cannot move a future appointment to today.
export function checkReminderCalendar(text, facts) {
  const delivery = localDay(facts.deliveryDate || facts.deliveredAt)
  if (!Number.isFinite(delivery)) return
  const scheduled = localDay(facts.scheduledDate || facts.scheduledAt) ?? delivery
  const known = new Set([delivery])
  const subjects = []
  for (const parts of phrases(facts.content,scheduled)) {
    const day = parts.find(p=>p.day!==undefined)?.day ?? parts[0].next
    if (!agrees(parts,day)) continue
    known.add(day)
    if (day!==delivery) subjects.push(day)
  }
  const written = phrases(text,delivery)
  if (written.some(parts=>![...known].some(day=>agrees(parts,day))) ||
      subjects.some(day=>!written.some(parts=>agrees(parts,day)))) {
    throw new ReminderCalendarError('按北京时间核对日期。今天、明天、月日和星期必须对应。只用已有事实中的日期；有单独活动日须保留，普通待办可省略日期。')
  }
  return true
}

// Equivalent dates may be written relatively ("明天") or in full. Other
// numbers such as a classroom or a meeting time must still be preserved.
export const withoutCalendarWords = text => text.replace(calendarWords,' ')

export function reminderCalendarFallback(facts, when) {
  const content = String(facts.content || '').trim().replace(/[。！!]+$/u,'')
  if (!content || /\[CQ:|<think>|\[\[/iu.test(content) || content.length>2000) throw new ReminderCalendarError('提醒事项无法核对')
  const scheduled = localDay(facts.scheduledDate || facts.scheduledAt)
  const delivery = localDay(facts.deliveryDate || facts.deliveredAt)
  let task = content
  if (Number.isFinite(scheduled) && Number.isFinite(delivery) && scheduled!==delivery) {
    task = content.replace(calendarWords,word=>{
      if (!Object.hasOwn(relativeDays,word)) return word
      const date = new Date((scheduled+relativeDays[word])*dayMs)
      const period = word.endsWith('早') ? '早上' : word.endsWith('晚') ? '晚上' : ''
      return (date.getUTCMonth()+1)+'月'+date.getUTCDate()+'日'+period
    })
  }
  checkReminderCalendar(task,facts)
  return facts.overdue && when ? '原定'+when+'的提醒补发给你了。记得'+task+'。' : '记得'+task+'。'
}
