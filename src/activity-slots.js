import { isWeatherReportTask } from './weather.js'
import {createHash} from 'node:crypto'
import {calendarMatches, shiftCalendarDate} from './task-recurrence.js'
import {shanghaiDate, shanghaiTime} from './utils.js'

const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const clockText = '(?:[01]?\\d|2[0-3])[:：][0-5]\\d'
const rangeRe = new RegExp('('+clockText+')\\s*(?:[-–—~～至到])\\s*('+clockText+')','u')
const weekday = date => new Date(date+'T00:00:00Z').getUTCDay() || 7
const number = s=>/^\d+(?:\.\d+)?$/.test(s) ? Number(s) : ({一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,十:10,半:.5})[s]
export const minuteOf = s => clock.test(s) ? +s.slice(0,2)*60+(+s.slice(3)) : NaN
const atMinute = n=>String(Math.floor(n/60)).padStart(2,'0')+':'+String(n%60).padStart(2,'0')
const normClock = s=>s.replace('：',':').padStart(5,'0')
const VP = /\bVP\b|虚拟赛/iu
const noVp = /(?:不打|不补打|暂停|不安排|取消|跳过)\s*(?:本场|这次)?\s*(?:VP|虚拟赛)/iu
export const activityVersion = (...fields)=>createHash('sha256').update(JSON.stringify(fields)).digest('hex')
export const activityBlockId = rule => rule.blockId || rule.start+'/'+rule.end
export const topicPreviewScope = (userId, topic) => userId+':general:preview-'+activityVersion(topic.trim().toLowerCase()).slice(0,24)
export function reminderPlanMoves(reminders,userId) {
  if (!reminders || reminders.config?.value.reminders?.enabled===false || reminders.allowed?.(userId)===false) return []
  return (reminders.datedActivityMoves?.(userId) || []).filter(m=>m.userId===userId && m.topic)
    .map(move=>({...move,scope:topicPreviewScope(userId,move.topic),reminderProjection:true}))
}
export function sameActivity(a,b) {
  return a.scope===b.scope && a.sourceDate===b.sourceDate && a.blockId===b.blockId
}
export const staleActivity = ()=>Object.assign(new Error('活动或空档已经变化，请重新查看可选时间。'),{status:409})
export const overlaps = (a,b)=>a.date===b.date && a.start<b.end && a.end>b.start

// Older records predate the planner's datedPlan field. Only personal activities
// have a stable day-by-day decision. Information that changes stays live.
export function usesDatedPlan(plan) {
  if (!plan?.mode || plan.mode==='training') return true
  if (plan.mode!=='general') return false
  if (isWeatherReportTask(plan.target)) return false
  if (typeof plan.datedPlan==='boolean') return plan.datedPlan
  const target=String(plan.target || '')
  if (/天气|气温|热点|新闻|资讯|汇率|最新|搜索|课表|有什么课|什么课/.test(target) &&
      !/(?:安排|制定|调整).{0,15}(?:复习|学习|健身|运动|跑步|备考|考研|训练)|(?:复习|学习|运动|考研|健身|跑步|训练)计划/u.test(target)) return false
  return Boolean(plan.activityRule || activityRuleFor(target)) || /制定.{0,16}计划|考研|学习安排|练习计划|复习|备考|健身|跑步|锻炼|模拟考试|自习/u.test(target)
}

export function unsavedPlanTopic(text) {
  return String(text || '').match(/考研|健身|跑步|瑜伽|力量训练|英语|备考|复习|读书|编程|自习/u)?.[0] || '个人安排'
}
export function validActivityDay(day) {
  if (typeof day!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false
  const ms=Date.parse(day+'T00:00:00Z')
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0,10)===day
}

export function explicitActivityDays(text) {
  const word=String(text).match(/(?:每(?:个)?)?(?:星期|周)([一二三四五六日天](?:(?:\s*(?:和|及|与|、|至|到|[-~～])\s*)(?:周|星期)?[一二三四五六日天])*)/u)
  if (!word) return /工作日/.test(text) ? [1,2,3,4,5] : null
  const days=[...word[1].matchAll(/[一二三四五六日天]/gu)].map(([d])=>'一二三四五六日'.indexOf(d==='天'?'日':d)+1)
  return /至|到|[-~～]/u.test(word[1]) && days.length===2 && days[1]>days[0]
    ? Array.from({length:days[1]-days[0]+1},(_,i)=>days[0]+i) : [...new Set(days)]
}

function chineseClockText(text) {
  let period=''
  let lastEnd=-1
  return text.replace(/(?:(凌晨|早上|上午|中午|下午|晚上|傍晚)\s*)?([零〇一二两三四五六七八九十0-9]{1,3})(?:[:：]([0-5]\d)(?!\d)|(?:点|时(?!间|段|长|候))(?:(半|一刻|三刻)|([零〇一二三四五六七八九十0-9]{1,3})分)?)/gu,
    (original,p,h,colonMinutes,f,m,offset)=>{
      const n=s=>{if(s==null)return 0;if(/^\d+$/.test(s))return Number(s);const [a,b]=s.split('十')
        return s.includes('十')?(a?number(a):1)*10+(b?number(b):0):(s==='零'||s==='〇'?0:number(s))}
      let hour=n(h)
      const minute=colonMinutes == null ? (({半:30,一刻:15,三刻:45})[f] ?? n(m)) : Number(colonMinutes)
      // In “下午2:30到4:30” both ends belong to the afternoon. An independent
      // clock in the next sentence must not inherit that qualification.
      const continuation=lastEnd>=0 && /^\s*[-–—~～至到]\s*$/u.test(text.slice(lastEnd,offset))
      period=p || (continuation ? period : '')
      lastEnd=offset+original.length
      if(['下午','晚上','傍晚'].includes(period) && hour>=1 && hour<12 || period==='中午' && hour>=1 && hour<7)hour+=12
      if(['凌晨','晚上'].includes(period) && hour===12)hour=0
      if(!Number.isInteger(hour) || hour>=24 || !Number.isInteger(minute) || minute>=60) return original
      return (p || '')+atMinute(hour*60+minute)
    })
}

// Extract activity clocks only from the activity clause. A notification clock alone
// carries no information about the length or actual start of the event.
export function activityRuleFor(text, options) {
  return activityRulesFor(text,options)[0] || null
}

function writtenCalendarDay(heading,reference) {
  const iso=heading.match(/\b(20\d\d-\d\d-\d\d)\b/u)
  if (iso) return {date:iso[1]}
  const named=heading.match(/(?:(20\d{2})年)?(\d{1,2})月(\d{1,2})[日号]/u)
  if (!named) return null
  const monthDay=named[2].padStart(2,'0')+'-'+named[3].padStart(2,'0')
  if (named[1]) return {date:named[1]+'-'+monthDay}
  const anchor=validActivityDay(reference) ? reference : Number.isFinite(Date.parse(reference)) ? shanghaiDate(new Date(reference)) : null
  if (!anchor) return {monthDay}
  const year=Number(anchor.slice(0,4))+(monthDay<anchor.slice(5) ? 1 : 0)
  return {date:year+'-'+monthDay}
}

export function activityRulesFor(text, {vpDefault = true,labels = false,referenceDate} = {}) {
  const clauses=String(text || '').split(/[。！？；;\n]/u)
  const rules=new Map()
  let previous
  let calendar={}
  for (const clause of clauses) {
    if (/^\s*(?:如果|备选|否则)/u.test(clause)) continue
    for (const fragment of clause.split(/[，,]/u)) {
      const refs=fragment.match(/https?:\/\/[^\s<>"'）)，。、\])]+/giu) || []
      const segment=fragment.replace(/https?:\/\/\S+/gu,'').trim()
      // Delivery clocks and conditional alternatives are not activity intervals.
      if (noVp.test(segment) || /如果|备选|否则/u.test(segment)) continue
      const body=chineseClockText(segment.split(/提醒(?:我|你)?|推送|通知(?:我|你)?/u).at(-1))
        .replace(/([-–—~～到至])\s*(?:下午|上午|早上|晚上|凌晨|傍晚|中午)(?=\d{2}:)/gu,'$1')
      const ranges=[...body.matchAll(new RegExp(rangeRe.source,'gu'))]
      if (!ranges.length && /提醒|推送|通知/u.test(segment) && !body.match(new RegExp(clockText))) continue
      const heading=body.split(new RegExp(clockText,'u'),1)[0]
      const days=explicitActivityDays(heading) || (/每(?:个)?(?:周|星期)|每个工作日/u.test(body) ? explicitActivityDays(body) : null)
      const month=body.match(/每(?:个)?月\s*(\d{1,2})(?:日|号)/u)
      const statedDay=writtenCalendarDay(heading,referenceDate)
      if (days || month || statedDay || /每天|每日/u.test(body)) {
        calendar={...(days && {weekdays:days}),...(month && {daysOfMonth:[+month[1]]}),...statedDay}
      }
      const startPatterns=[
        new RegExp('('+clockText+')\\s*(?:开始|开赛|打|做|练|学习|进行|上课|考研|复习|模拟|参加|考试|开会|培训|读书|运动|训练|备考|自习)','giu'),
        new RegExp('(?:开始|开赛|从|定在)\\s*('+clockText+')','gu'),
      ]
      const intervals=[...ranges]
      for(const pattern of startPatterns) for(const match of body.matchAll(pattern)) {
        const index=match.index+match[0].indexOf(match[1])
        if (!intervals.some(old=>index>=old.index && index<old.index+old[0].length)) intervals.push(match)
      }
      intervals.sort((a,b)=>a.index-b.index)
      if(labels && previous && !intervals.length && !/提醒|推送|通知|(?:不打|暂停|休息日)|^每(?:天|周|月)/u.test(segment)) {
        if(segment && !previous.detail?.includes(segment)) previous.detail=[previous.detail || previous.label,segment].filter(Boolean).join('，').slice(0,2000)
        if(refs.length) previous.references=[...new Set([...(previous.references || []),...refs])]
      }
      for (const [index,match] of intervals.entries()) {
        const start=normClock(match[1]), from=minuteOf(start)
        const description=body.slice(match.index,intervals[index+1]?.index ?? body.length)
        const suffix=clause.slice(clause.indexOf(fragment)+fragment.length).match(/^[，,]\s*(?:持续|共|时长|预计|用时)[^，,]+/u)?.[0] || ''
        const duration=(description+suffix).match(/(\d+(?:\.\d+)?|[一二两三四五六七八九十半])\s*(?:个)?\s*(小时|分钟|h\b)/iu)
        const isVp=VP.test(intervals.length===1 ? body : description) ||
          intervals.length===1 && !/复盘|补题|休息|数学|英语|复习/u.test(body) &&
          /^[，,]\s*(?:建议|安排|进行)?\s*打.{0,8}VP/iu.test(clause.slice(clause.indexOf(fragment)+fragment.length))
        const minutes=match[2] ? minuteOf(normClock(match[2]))-from :
          duration ? number(duration[1])*(duration[2]==='分钟'?1:60) : isVp && vpDefault ? 300 : null
        if (!Number.isInteger(minutes) || minutes<=0 || from+minutes>=1440) continue
        const rule={start,end:atMinute(from+minutes),durationMinutes:minutes,kind:isVp?'vp':'activity',...calendar}
        if (labels) {
          const detail=activityLabel(intervals.length===1 ? body : description,rule).slice(0,2000)
          const label=detail.slice(0,100)
          previous={...rule,...(label && {label}),...(detail.length>label.length && {detail})}
          if(refs.length && index===intervals.length-1) previous.references=refs
          rules.set(JSON.stringify([rule,label]),previous)
        } else rules.set(JSON.stringify(rule),rule)
      }
    }
  }
  const result=[...rules.values()]
  if (labels) {
    const namesByRange=new Map()
    for (const rule of result) {
      const key=activityBlockId(rule)
      if (!namesByRange.has(key)) namesByRange.set(key,new Set())
      namesByRange.get(key).add(rule.label || rule.kind)
    }
    for(const rule of result) {
      const key=activityBlockId(rule)
      if(namesByRange.get(key).size>1) rule.blockId=key+'#'+activityVersion(rule.label || rule.kind).slice(0,12)
    }
  }
  return result
}

export function planRuleApplies(plan,rule,date) {
  if (plan.paused || (plan.startDate && date<plan.startDate)) return false
  if (rule.kind==='vp' && plan.pausedVpWeekdays?.includes(weekday(date))) return false
  if (rule.date || rule.monthDay || rule.weekdays || rule.daysOfMonth) return activityCalendarMatches(rule,date)
  return plan.slots?.some(s=>calendarMatches(s,shiftCalendarDate(date,-(s.dayOffset || 0))))
}

function activityCalendarMatches(rule,date) {
  return (!rule.date || date===rule.date) && (!rule.monthDay || date.slice(5)===rule.monthDay) &&
    (!rule.weekdays || rule.weekdays.includes(weekday(date))) && (!rule.daysOfMonth || rule.daysOfMonth.includes(+date.slice(8)))
}

function earliestStart(activity,date,now,local) {
  const lead=activity.noticeLeadMinutes || 0
  const beforeNotice=lead>0 ? Math.floor((now+lead*60000-Date.parse(date+'T00:00:00+08:00'))/60000)+1 : 0
  return Math.max(8*60,date===local.date ? minuteOf(local.time)+1 : 0,beforeNotice)
}

export function slotStillFree(activity,choice,occupied,now,days=14) {
  if (!validActivityDay(choice?.date)) return false
  const local=shanghaiTime(new Date(now))
  const first=activity.date>local.date ? activity.date : local.date
  const start=minuteOf(choice.start),end=minuteOf(choice.end)
  return choice.date>=first && choice.date<shiftCalendarDate(first,days) &&
    start>=earliestStart(activity,choice.date,now,local) && end<=22*60 && end-start===activity.durationMinutes &&
    !(choice.date===activity.date && choice.start===activity.start) && !occupied(choice.date).some(other=>overlaps(choice,other))
}

export function slotChoices(activity, occupied, now, days=14) {
  const local=shanghaiTime(new Date(now))
  const first=activity.date>local.date ? activity.date : local.date
  const length=activity.durationMinutes, original=minuteOf(activity.start)
  const earliest=8*60, latest=22*60
  const slots=[]
  for(let day=0;day<days;day++) {
    const date=shiftCalendarDate(first,day)
    const bounds=occupied(date)
    // Test exact starts/ends at occupied boundaries, preserving 5h windows such as 13:42–18:42.
    const from=earliestStart(activity,date,now,local)
    const candidates=new Set([from,original,...bounds.map(b=>minuteOf(b.end)),...bounds.map(b=>minuteOf(b.start)-length)])
    for(let min=earliest;min<=latest-length;min+=30) candidates.add(min)
    const starts=[...candidates].filter(n=>Number.isInteger(n) && n>=from && n+length<=latest).sort((a,b)=>Math.abs(a-original)-Math.abs(b-original) || a-b)
    const options=starts.map(n=>({date,start:atMinute(n),end:atMinute(n+length)}))
    const available=options.filter(row=>!(row.date===activity.date && row.start===activity.start) && !bounds.some(b=>overlaps(row,b)))
    if(available.length) slots.push(available)
  }
  const score=s=> (s.date===activity.date?0:1) + (activity.weekdays?.length && !activity.weekdays.includes(weekday(s.date)) ? 2:0)
    + (activity.kind==='vp' && (s.start<'12:00' || s.start>='18:00') ? 1:0)
  slots.sort((a,b)=>score(a[0])-score(b[0]) || a[0].date.localeCompare(b[0].date))
  const chosen=slots.slice(0,3).map(options=>options[0])
  while(chosen.length<3) {
    const alternatives=slots.flat().map(option=>{
      const sameDay=chosen.filter(item=>item.date===option.date)
      const distance=Math.min(...sameDay.map(item=>Math.abs(minuteOf(item.start)-minuteOf(option.start))))
      return {option,distance}
    }).filter(({distance})=>distance>=Math.min(60,Math.max(30,length)))
    if (!alternatives.length) break
    alternatives.sort((a,b)=>b.distance-a.distance || score(a.option)-score(b.option))
    chosen.push(alternatives[0].option)
  }
  return chosen
}

export function campusBusy(agenda,date) {
  const events=[]
  for(const course of agenda.courses || []) {
    if(course.date!==date) continue
    const range=String(course.course_time || '').match(rangeRe)
    const start=clock.test(course.start_time)?course.start_time:range && normClock(range[1])
    const end=clock.test(course.end_time)?course.end_time:range && normClock(range[2])
    events.push(start && end && start<end ? {date,start,end} : {date,start:'00:00',end:'23:59'})
  }
  for(const exam of agenda.exams || []) {
    if(!String(exam.exam_time).startsWith(date)) continue
    const r=exam.exam_time.match(rangeRe)
    // With a date but no exam clock the day cannot be certified clear.
    events.push(r ? {date,start:normClock(r[1]),end:normClock(r[2])} : {date,start:'00:00',end:'23:59'})
  }
  return events
}

export function reminderRules(task) {
  if (task.confirmedActivities) return task.confirmedActivities
  if (task.confirmedActivity) return [task.confirmedActivity]
  // A notice can cover several dates before its default target. Resolve an
  // omitted year from the earlier anchor so the earlier block stays this year.
  const targetDay=task.job?.targetDate
  const beforeTarget=validActivityDay(targetDay) && Date.parse(task.dueAt)<Date.parse(targetDay+'T00:00:00+08:00')
  const referenceDate=beforeTarget ? task.dueAt : targetDay || task.dueAt
  return activityRulesFor(task.job?.target || task.content,{labels:true,referenceDate})
}

export function reminderActivity(task, date, rule=reminderRules(task)[0]) {
  if (task.paused || !task.dueAt) return null
  if (!rule) return null
  const first=shanghaiTime(new Date(task.dueAt))
  let nextDay=task.job?.dayOffset || 0
  const activityDate=rule.date || task.job?.targetDate
  if (!task.recurrence && validActivityDay(activityDate)) nextDay=(Date.parse(activityDate)-Date.parse(first.date))/86400000
  else if (!nextDay && rule.weekdays?.length===1 && !task.recurrence) nextDay=(rule.weekdays[0]-weekday(first.date)+7)%7
  const dueDate=shiftCalendarDate(date,-nextDay)
  if(!activityCalendarMatches(rule,date)) return null
  if(dueDate<first.date || !task.recurrence && dueDate!==first.date) return null
  if(task.recurrence && !calendarMatches(task.recurrence,shiftCalendarDate(dueDate,-(task.recurrence.dayOffset || 0)))) return null
  const recurrence=task.recurrence
  const dueTime = dueDate===first.date || !Number.isInteger(recurrence?.hour) ? first.time : atMinute(recurrence.hour*60+recurrence.minute)
  const dueAt=dueDate===first.date ? task.dueAt : new Date(dueDate+'T'+dueTime+':00+08:00').toISOString()
  if(task.recurrence?.until && Date.parse(dueAt)>Date.parse(task.recurrence.until) || task.recurrence?.excludedOccurrences?.includes(dueAt)) return null
  const blockId=rule.blockId || activityBlockId(rule)
  const title=rule.label || activityLabel(task.subject || task.content) || '定时活动'
  if (task.activitySkipped?.includes(date+'@'+blockId) || task.activitySkipped?.includes(blockId)) return null
  const scope='reminder:'+task.id
  return {...rule,blockId,date,title,scope,sourceDate:date,dueAt,
    originScope:rule.originScope || task.originScope || scope,originDate:rule.originDate || task.originDate || date,
    ...(task.activityDelivered && {activityDelivered:true}),
    noticeLeadMinutes:(Date.parse(date+'T'+rule.start+':00+08:00')-Date.parse(dueAt))/60000,
    version:activityVersion(task.id,task.userId,task.content,task.job,task.updatedAt,task.recurrence,rule,date,task.activityDelivered,task.activitySkipped)}
}

export function applicablePlanMoves(moves,scope,date) {
  return moves.filter(m=>m.scope===scope && (m.sourceDate===date || m.date===date))
}

export function activityLabel(text, original) {
  const segment=chineseClockText(String(text || ''))
  const period='(?:凌晨|早上|上午|中午|下午|晚上|傍晚)?\\s*'
  const span=new RegExp(period+clockText+'(?:\\s*[-–—~～至到]\\s*'+period+clockText+')?', 'gu')
  const removeClock = value => {
    if (!original) return ''
    const clock=value.match(new RegExp(clockText,'u'))[0]
    return normClock(clock)===original.start ? '' : value
  }
  // Remove calendar headings, but retain dates in a subject such as “复盘上周五的比赛”.
  return segment.replace(span,removeClock).replace(/^(?:[\s（()）、，,：:]*(?:在|于)?(?:20\d{2}-\d{2}-\d{2}|(?:20\d{2}年)?\d{1,2}月\d{1,2}[日号]|今天|明天|后天|每天|每个工作日|(?:每(?:个)?)?(?:周|星期)[一二三四五六日天](?:(?:和|及|与|、|至|到|[-~～])(?:周|星期)?[一二三四五六日天])*))+/u,'')
    .replace(/^[\s，,：:；;。（）()]+|[\s，,：:；;。（）()]+$/gu,'').replace(/^(?:开始|提醒我)\s*/u,'').trim()
}

export function moveSummary(move) {
  return move.date+' '+move.start+'–'+move.end+'（北京时间）'+(move.detail || move.title)+
    (move.references?.length?'\n'+move.references.join('\n'):'')
}

function protectMultiBlock(rows) {
  if(rows.length<2) return rows
  return rows.map(row=>({...row,multipleBlocks:true}))
}

export function activitiesInPlan(plan, dated, date) {
  const scheduled=activityRulesFor(plan?.target,{labels:true,referenceDate:plan?.startDate}).filter(rule=>planRuleApplies(plan,rule,date))
  const generated=activityRulesFor(dated?.text,{labels:true,referenceDate:date}).filter(rule=>activityCalendarMatches(rule,date))
  const cancelled=dated && /休息日|取消当天安排|今天休息/u.test(dated.text)
  const fallback=cancelled ? [] : scheduled.filter(r=>r.kind!=='vp' || !noVp.test(dated?.text || ''))
  // A complete saved summary supersedes the recurring rule. When it repeats
  // only one of several explicit blocks, the omitted blocks still occupy time.
  const includeFallback=!generated.length || fallback.length>1
  const intervals=new Map()
  for(const rule of [...(includeFallback ? fallback:[]),...generated]) {
    if (rule.kind==='vp' && plan?.pausedVpWeekdays?.includes(weekday(date))) continue
    intervals.set(activityBlockId(rule),rule)
  }
  return [...intervals.values()]
}

/** Capture the original date once, so an AI refresh cannot resurrect a moved block. */
export function originalPlanBlocks(plan,record,date,moves) {
  const source=moves.filter(move=>move.sourceDate===date && Array.isArray(move.sourceBlocks))
  const saved=source.find(move=>!move.reminderProjection)
  const rules=saved?.sourceBlocks || activitiesInPlan(plan,record,date)
  const originals=rules.map(rule=>{
    const title=rule.kind==='vp'?'VP 训练':rule.label || record?.planTopic || plan?.planTopic || activityLabel(plan?.subject || plan?.planText || plan?.target) || '学习计划'
    const references=rule.references?.length ? rule.references : (rules.length===1 || rule.kind==='vp') ? record?.urls || [] : []
    return {...rule,blockId:activityBlockId(rule),title:rule.title || title,references}
  })
  for(const move of source.filter(m=>m.reminderProjection)) for(const block of move.sourceBlocks) {
    if(!originals.some(item=>item.blockId===block.blockId)) originals.push({...block,title:block.title || block.label || move.topic})
  }
  return originals
}

// Older stores moved a whole date and therefore have no original block id.
export function remainingPlanBlocks(original,departures) {
  if(departures.some(m=>!m.blockId || m.blockId==='legacy')) return []
  const moved=new Set(departures.map(m=>m.blockId))
  return original.filter(block=>!moved.has(block.blockId))
}

export function planActivityRows(service,userId,date,agenda) {
  const rows=[]
  const scopes=new Set()
  const projections=reminderPlanMoves(agenda.reminderService,userId)
  for(const [scope,plan] of service.plans) if(plan.userId===userId && ['training','general'].includes(plan.mode)) scopes.add(scope)
  for(const key of service.dated.keys()) {
    const [scope,day]=key.split('/')
    if(day===date && scope.split(':')[0]===userId && ['training','general'].includes(scope.split(':')[1] || 'training')) scopes.add(scope)
  }
  for(const move of service.activityMoves) if(move.userId===userId && (move.date===date || move.sourceDate===date)) scopes.add(move.scope)
  for(const scope of scopes) {
    if(service.config.value.trainingPlans?.enabled===false) break
    const plan=service.plans.get(scope)
    if(plan?.paused) continue
    const moves=applicablePlanMoves([...service.activityMoves,...projections],scope,date)
    for(const move of moves.filter(m=>m.date===date && !m.reminderProjection)) {
      if (move.kind==='vp' && plan?.pausedVpWeekdays?.includes(weekday(move.sourceDate))) continue
      const {sourceBlocks,...block}=move
      rows.push({...block,blockId:block.blockId || 'legacy',version:activityVersion(move)})
    }
    const dated=service.dated.get(scope+'/'+date)
    const original=originalPlanBlocks(plan,dated,date,moves)
    const remaining=remainingPlanBlocks(original,moves.filter(m=>m.sourceDate===date))
    const activities=remaining.filter(block=>block.kind!=='vp' || !plan?.pausedVpWeekdays?.includes(weekday(date))).map(active=>{
      const weekdays=plan?.activityRule?.weekdays || active.weekdays
      return {...active,userId,date,scope,sourceDate:date,...(weekdays && {weekdays}),
        version:activityVersion(scope,plan?.target,plan?.slots,plan?.updatedAt,dated?.text,date,active)}
    })
    rows.push(...protectMultiBlock(activities))
  }
  if(service.config.value.reminders?.enabled===false || agenda.reminderService?.allowed?.(userId)===false) return rows
  const reminderTasks=agenda.reminderService?.activityTasks?.(userId,service.clock()) || agenda.reminderService?.list(userId) || agenda.reminders || []
  const backedByReminder=new Set()
  for(const task of reminderTasks) {
    if(String(task.userId)!==String(userId)) continue
    const rules=reminderRules(task)
    const occurrences=protectMultiBlock(rules.map(rule=>reminderActivity(task,date,rule)).filter(Boolean))
    if (task.job?.datedPlan && task.job.planTopic) {
      const preview=topicPreviewScope(userId,task.job.planTopic)
      for(const row of occurrences) backedByReminder.add(preview+'/'+row.blockId+'/'+row.start+'/'+row.end)
    }
    rows.push(...occurrences)
  }
  return rows.filter(row=>!backedByReminder.has(row.scope+'/'+row.blockId+'/'+row.start+'/'+row.end))
}
