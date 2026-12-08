import { shanghaiDate, shanghaiTime, weekdayLabel } from './utils.js'

// Keep the calendar day explicit, especially when a short exchange crosses midnight.
export function briefReminderTime(value, now = Date.now(), {includeWeekday = false} = {}) {
  const clock = shanghaiTime(new Date(value))
  const today = shanghaiDate(new Date(now))
  const days = (Date.parse(clock.date+'T00:00:00Z') - Date.parse(today+'T00:00:00Z')) / 86400000
  const [year, month, day] = clock.date.split('-')
  const relative = ['今天','明天','后天'][days]
  const calendar = (year === today.slice(0,4) ? '' : year+'年') + Number(month)+'月'+Number(day)+'日'+weekdayLabel(clock.date)
  const relativeLabel = relative && includeWeekday ? relative+'（'+weekdayLabel(clock.date)+'）' : relative
  return (relativeLabel || calendar)+' '+clock.time
}

export async function renderReminderNotice(compose, notice) {
  if (!compose) throw new Error('到期任务缺少 AI 服务。')
  const text = await compose(notice)
  if (typeof text !== 'string' || !text.trim() || /\[CQ:|<think>|\[\[/i.test(text)) throw new Error('AI 尚未生成有效的提醒正文。')
  return text.trim()
}
