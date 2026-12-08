import { shanghaiDate, weekdayLabel } from './utils.js'

// Resolve the speaker's relative day while we still know when the words were
// written. A calendar date survives delays and reads made on another day.
const relativePrefix = /^(大后天|后天|明天|明日|明早|明晨|明晚|今天|今日|今早|今晨|今晚|第二天|次日|翌日|当天|当日)(?:\s*[（(]?\s*(?:星期|礼拜|周)([一二三四五六日天])\s*[）)]?)?/u
const dayTimeOrAction = /^(?:\s|[，,：:]|早|晚|上午|中午|正午|下午|傍晚|凌晨|夜|清晨|\d|[一二两三四五六七八九十]+点|的|有|去|来|要|请|记得|提醒|把|开会|上课|交|提交|领取|参加|出发)/u
const amount = {大后天:3,后天:2,明天:1,明日:1,明早:1,明晨:1,明晚:1,第二天:1,次日:1,翌日:1}
function beijingDay(value) {
  if (value == null || !Number.isFinite(+new Date(value))) return ''
  return shanghaiDate(new Date(value))
}
function offsetDate(day, days) {
  return new Date(Date.parse(day+'T00:00:00Z')+days*86400000).toISOString().slice(0,10)
}

export function normalizeLegacyReminderContent(task) {
  const text = task.content
  if (typeof text !== 'string' || task.job || task.items?.length) return text
  const prefix = text.match(relativePrefix)
  if (!prefix) return text
  const [,word,weekday] = prefix
  let rest = text.slice(prefix[0].length)
  // An older parser removed the weekday but left its empty parentheses.
  // Only unwrap that leading annotation; brackets inside the actual item belong to the user.
  const emptyAnnotation = rest.match(/^\s*(?:（\s*）|\(\s*\))\s*/u)
  if (emptyAnnotation) rest = rest.slice(emptyAnnotation[0].length)
  if (!rest.trim() || (!emptyAnnotation && !weekday && !dayTimeOrAction.test(rest))) return text
  const scheduled = beijingDay(task.dueAt)
  const dates = task.recurrence || /^(?:当|第|次|翌)/u.test(word) ? [scheduled] :
    task.contentUpdatedAt ? [beijingDay(task.contentUpdatedAt)] : [beijingDay(task.createdAt),beijingDay(task.updatedAt)]
  const candidates = new Set(dates.filter(Boolean).map(day=>offsetDate(day,amount[word] || 0))
    .filter(day=>!weekday || weekdayLabel(day)==='周'+weekday.replace('天','日')))
  if (candidates.size !== 1) return text
  const [date] = candidates
  const label = Number(date.slice(5,7))+'月'+Number(date.slice(8))+'日（'+weekdayLabel(date)+'）'
  const period = /早|晨/u.test(word) ? '早上' : /晚/u.test(word) ? '晚上' : ''
  // Some old one-off items start with the generated scheduling instruction,
  // e.g. “明天（周四） 提醒更改…”. Only drop it when the dates corroborate it.
  // “提醒同学…” is itself an errand with a recipient and must survive.
  const action = rest.match(/^\s*[，,：:]?\s*提醒(?:我|自己|(?=更改|修改|处理|办理|检查|完成|提交|领取|把|去|做))\s*[，,：:]?\s*(\S[\s\S]*)$/u)
  if (weekday && !period && date === scheduled && action) return action[1]
  return label + period + rest
}
