const DAY = 86400000
const names = ['一','二','三','四','五','六','日']
const invalid = message => Object.assign(new Error(message), {status:400})
const isoDay = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value
const weekday = date => new Date(date + 'T00:00:00Z').getUTCDay() || 7

export function shiftCalendarDate(date, days) {
  return new Date(Date.parse(date + 'T00:00:00Z') + days * DAY).toISOString().slice(0,10)
}

export function normalizeCalendarRule(rule) {
  const kind = rule?.kind || (rule?.weekdays?.length ? 'weekly' : 'daily')
  if (kind === 'daily' || kind === 'workdays') return {kind}
  if (kind === 'dates') {
    if (!Array.isArray(rule.dates) || !rule.dates.length || !rule.dates.every(isoDay)) throw invalid('请选择有效的具体日期。')
    return {kind, dates:[...new Set(rule.dates)].sort()}
  }
  if (kind !== 'weekly' && kind !== 'monthly') throw invalid('循环周期不正确。')
  const weekly = kind === 'weekly'
  const key = weekly ? 'weekdays' : 'daysOfMonth'
  const values = rule[key] ?? (!weekly && rule.dayOfMonth != null ? [rule.dayOfMonth] : [])
  const max = weekly ? 7 : 31
  if (!Array.isArray(values) || !values.length || values.some(n =>
    !['string','number'].includes(typeof n) || !Number.isInteger(Number(n)) || Number(n) < 1 || Number(n) > max)) {
    throw invalid(weekly ? '请至少选择一个有效的星期（周一至周日）。' : '每月提醒日期需要是 1 到 31 日。')
  }
  return {kind, [key]:[...new Set(values.map(Number))].sort((a,b)=>a-b)}
}

export function calendarLabel(rule) {
  const {kind, weekdays, daysOfMonth, dates} = normalizeCalendarRule(rule)
  switch (kind) {
    case 'daily': return '每天'
    case 'workdays': return '工作日（周一至周五）'
    case 'weekly': return '每' + weekdays.map(d=>'周'+names[d-1]).join('、')
    case 'monthly': return '每月' + daysOfMonth.map(d=>d+'日').join('、')
    case 'dates': return dates.join('、')
  }
}

export function calendarMatches(rule, date) {
  switch (rule.kind) {
    case 'workdays': return weekday(date) <= 5
    case 'dates': return rule.dates.includes(date)
    case 'monthly': return (rule.daysOfMonth || [rule.dayOfMonth]).includes(Number(date.slice(8)))
    default: return !rule.weekdays || rule.weekdays.includes(weekday(date))
  }
}

// Inclusive. A weekday filter describes which notifications remain enabled,
// independently of a slot's configured monthly dates or explicit dates.
export function nextCalendarDate(rule, first, allowedDays) {
  if (allowedDays?.length === 0) return null
  const allowed = date => !allowedDays || allowedDays.includes(weekday(date))
  if (rule.kind === 'dates') return rule.dates.find(date => date >= first && allowed(date)) || null
  if (rule.kind === 'monthly') {
    const month = new Date(first+'T00:00:00Z')
    month.setUTCDate(1)
    // Gregorian weekday/month combinations repeat every 400 years.
    for (let i=0; i<4800; i++) {
      const prefix = month.toISOString().slice(0,8)
      for (const d of rule.daysOfMonth) {
        const date = prefix + String(d).padStart(2,'0')
        if (date >= first && isoDay(date) && allowed(date)) return date
      }
      month.setUTCMonth(month.getUTCMonth()+1)
    }
    return null
  }
  for (let i=0; i<7; i++) {
    const date = i ? shiftCalendarDate(first,i) : first
    if (calendarMatches(rule,date) && allowed(date)) return date
  }
  return null
}
