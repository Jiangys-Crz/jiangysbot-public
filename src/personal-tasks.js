import { createHash } from 'node:crypto'
import { describeSlots } from './conversation-tools.js'
import { nextOccurrence, recurrenceLabel } from './reminders.js'
import { normalizeCalendarRule } from './task-recurrence.js'
import { shanghaiDate, shanghaiDateTime, shanghaiTime } from './utils.js'

const WEEK = [1,2,3,4,5,6,7]
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const MODES = ['reminder','general','headlines','research','training']
const invalid = message => Object.assign(new Error(message),{status:400})
const stale = () => Object.assign(new Error('这项定时任务已发生变化，请重新查看。'),{status:409})
const version = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')
export const personalPlanId = plan => 'plan:' + plan.mode + (plan.taskId ? ':' + plan.taskId : '')

function reminderRow(task) {
  const {id,content,dueAt,recurrence,job,createdAt,updatedAt} = task
  return {id:'reminder:' + id,kind:'reminder',mode:job?.mode || 'reminder',title:task.subject || job?.planTopic || content,content:job?.target || content,
    ...(job?.datedPlan && {datedPlan:true,planTopic:job.planTopic}),
    subject:task.subject,prompt:task.prompt,taskEmbedding:task.taskEmbedding,
    dueAt:task.paused ? null : dueAt,scheduledAt:dueAt,paused:Boolean(task.paused),recurrence:recurrence || null,
    schedule:recurrence ? recurrenceLabel(recurrence) : shanghaiDateTime(dueAt),
    version:version([task.userId,id,content,dueAt,recurrence,job,createdAt,updatedAt,task.paused,task.subject,task.prompt])}
}
function planRow(plan, dueAt) {
  return {id:personalPlanId(plan),kind:'plan',mode:plan.mode,title:plan.subject || plan.planTopic || plan.planText || plan.target,content:plan.target,
    ...(plan.mode === 'general' && {datedPlan:plan.datedPlan,planTopic:plan.planTopic}),
    subject:plan.subject,prompt:plan.prompt,taskEmbedding:plan.taskEmbedding,
    ...(plan.mode === 'training' && {pausedVpWeekdays:[...(plan.pausedVpWeekdays || [])]}),
    dueAt,paused:Boolean(plan.paused),slots:structuredClone(plan.slots || [{time:plan.time,dayOffset:0}]),schedule:describeSlots(plan),version:version(plan)}
}

function reminderTimes(row, start, end) {
  const times = []
  let due = new Date(row.dueAt)
  if (due < start && row.recurrence) due = nextOccurrence(row.recurrence, new Date(start - 1))
  while (due && +due >= start && +due < end) {
    times.push(+due)
    due = nextOccurrence(row.recurrence, due)
  }
  return times
}
function readDays(days) {
  if (!Array.isArray(days) || !days.length || days.some(d => !WEEK.includes(d))) throw invalid('请说明周一到周日的哪些天执行。')
  return [...new Set(days)].sort((a,b)=>a-b)
}
function checkedPatch(patch) {
  if (!patch || !['time','content','dueAt','weekdays','shiftMinutes','jobMode','paused','pausedVpWeekdays','removeSlot','cadence'].some(k=>Object.hasOwn(patch,k))) throw invalid('想修改任务的哪部分？')
  if (patch.cadence && patch.cadence !== 'once') normalizeCalendarRule({...patch,kind:patch.cadence})
  if (patch.removeSlot && !patch.slotWeekday && !patch.slotTime) throw invalid('请指定要移除哪个时段。')
  if (patch.paused != null && typeof patch.paused !== 'boolean') throw invalid('请说明要暂停还是恢复任务。')
  if (patch.time != null && !CLOCK.test(patch.time)) throw invalid('请提供准确的北京时间，例如 08:30。')
  if (patch.content != null && (typeof patch.content !== 'string' || !patch.content.trim() || patch.content.length > 2000)) throw invalid('请提供 1 至 2000 字的任务内容。')
  if (patch.shiftMinutes != null && (!Number.isSafeInteger(patch.shiftMinutes) || !patch.shiftMinutes || Math.abs(patch.shiftMinutes) > 525600)) throw invalid('调整的时长无效。')
  if (patch.slotTime != null && !CLOCK.test(patch.slotTime)) throw invalid('请指定要调整的原时刻。')
  if (patch.slotWeekday != null && !WEEK.includes(patch.slotWeekday)) throw invalid('请指定要调整的原星期。')
  if (patch.jobMode != null && !MODES.includes(patch.jobMode)) throw invalid('无效的任务类别。')
  if (patch.weekdays != null) readDays(patch.weekdays)
  if (patch.cadence === 'daily' && patch.weekdays && readDays(patch.weekdays).length !== 7) throw invalid('你想每天执行，还是只在指定星期执行？')
  if ([patch.time,patch.dueAt,patch.shiftMinutes].filter(x=>x!=null).length > 1) throw invalid('请指定一个新的执行时间。')
  return patch
}
function shiftClock(time, shift) {
  const [h,m] = time.split(':').map(Number)
  const total = 60*h + m + shift
  const day = Math.floor(total/1440)
  const minutes = total - 1440*day
  return {time:[Math.floor(minutes/60),minutes%60].map(n=>String(n).padStart(2,'0')).join(':'),day}
}
function newSlots(slots, patch) {
  const weekDaysOf = slot => slot.kind === 'workdays' ? [1,2,3,4,5] :
    ['monthly','dates'].includes(slot.kind) ? [] : slot.weekdays || WEEK
  const selected = slots.filter(s => (!patch.slotTime || patch.slotTime === s.time) &&
    (!patch.slotWeekday || weekDaysOf(s).includes(patch.slotWeekday)))
  if (!selected.length || (selected.length > 1 && !patch.applyAll)) throw invalid('这项任务有多个或不匹配的时段，请指定原来的星期和时刻，或说明调整全部时段。')
  const result = [], moved = []
  for (const slot of slots) {
    if (!selected.includes(slot)) { result.push(slot); continue }
    const oldDays = weekDaysOf(slot)
    let days = oldDays
    if (patch.slotWeekday) {
      const keep = oldDays.filter(d=>d!==patch.slotWeekday)
      if (keep.length) result.push({time:slot.time,dayOffset:slot.dayOffset,weekdays:keep})
      days = [patch.slotWeekday]
    }
    if (patch.removeSlot) continue
    const shifted = shiftClock(slot.time, patch.shiftMinutes || 0)
    const dayOffset = slot.dayOffset - shifted.day
    if (![0,1].includes(dayOffset)) throw invalid('调整会改变计划对应的日期，请明确新的执行日期和时刻。')
    const changed = {time:patch.time || shifted.time,dayOffset}
    const original = normalizeCalendarRule(slot)
    let rule = original
    if (patch.cadence || patch.weekdays) rule = normalizeCalendarRule({...patch,kind:patch.cadence || 'weekly'})
    else if (patch.slotWeekday || shifted.day) {
      if (!days.length) throw invalid('调整会跨过原定日期，请直接指定新的执行日期和时刻。')
      rule = {kind:'weekly',weekdays:days.map(d=>(d-1+(shifted.day%7)+7)%7+1).sort((a,b)=>a-b)}
    }
    if (rule.kind === 'weekly') changed.weekdays = rule.weekdays
    else if (rule.kind !== 'daily') Object.assign(changed,rule)
    moved.push([patch.slotWeekday ? {time:slot.time,dayOffset:slot.dayOffset,weekdays:days} : slot,changed])
    result.push(changed)
  }
  if (!result.length) throw invalid('这是最后一个执行时段，请明确是否取消整项定时任务。')
  // Adjacent multi-weekday slots with the same time and target date describe the same alarm.
  const combined = new Map()
  for (const slot of result) {
    const key = slot.time + '/' + slot.dayOffset
    if (slot.kind && !['weekly','daily'].includes(slot.kind)) {
      combined.set(key+'/'+JSON.stringify(normalizeCalendarRule(slot)),slot)
      continue
    }
    if (!combined.has(key)) combined.set(key,{...slot,weekdays:[]})
    const saved = combined.get(key)
    saved.weekdays = [...new Set([...saved.weekdays,...(slot.weekdays || WEEK)])].sort((a,b)=>a-b)
  }
  return {slots:[...combined.values()],moved}
}

function updatedReminder(task, patch, now) {
  let recurrence = task.recurrence ? structuredClone(task.recurrence) : null
  let dueAt = new Date(task.dueAt)
  const cadence = patch.cadence || (patch.weekdays && !recurrence ? 'weekly' : null)
  if (cadence === 'once') {
    if (patch.weekdays) throw invalid('单次执行需要一个具体日期。')
    recurrence = null
  } else if (cadence) {
    if (patch.dueAt) throw invalid('循环任务请指定固定的星期和时刻。')
    const old = shanghaiTime(dueAt)
    const rule = normalizeCalendarRule({...patch,kind:cadence})
    recurrence = {...rule,hour:recurrence?.hour ?? old.hour,minute:recurrence?.minute ?? old.minute,until:recurrence?.until || null}
  }
  if (patch.slotTime && patch.slotTime !== shanghaiDateTime(dueAt).slice(-5)) throw invalid('指定的原时刻与这项任务不一致。')
  if (patch.removeSlot) {
    if (!recurrence || !patch.slotWeekday || !['daily','weekly','workdays'].includes(recurrence.kind))
      throw invalid('请说明要从每周的哪些执行日中移除哪一天，或明确取消整项定时任务。')
    const days = recurrence.kind === 'daily' ? WEEK : recurrence.kind === 'workdays' ? [1,2,3,4,5] : recurrence.weekdays
    if (!days.includes(patch.slotWeekday)) throw invalid('这个时段没有安排在所说的星期。')
    const keep = days.filter(d=>d!==patch.slotWeekday)
    if (!keep.length) throw invalid('这是最后一个执行时段，请明确是否取消整项定时任务。')
    recurrence = {...recurrence,kind:'weekly',weekdays:keep}
    dueAt = nextOccurrence(recurrence,new Date(now))
  } else if (recurrence) {
    if (patch.dueAt) throw invalid('这是循环任务，请指定新的周期、星期或时刻。')
    if (patch.slotWeekday && (recurrence.kind !== 'weekly' || recurrence.weekdays?.length !== 1 || recurrence.weekdays[0] !== patch.slotWeekday))
      throw invalid('这条循环提醒共用一个时段，请说明是否修改整个周期。')
    if (cadence || patch.time || patch.shiftMinutes || patch.weekdays || (task.paused && patch.paused === false)) {
      const time = [recurrence.hour,recurrence.minute].map(n=>String(n).padStart(2,'0')).join(':')
      const shifted = shiftClock(time,patch.shiftMinutes || 0)
      const [hour,minute] = (patch.time || shifted.time).split(':').map(Number)
      Object.assign(recurrence,{hour,minute})
      if (patch.weekdays && !cadence) {
        recurrence = {kind:'weekly',hour:recurrence.hour,minute:recurrence.minute,weekdays:readDays(patch.weekdays),until:recurrence.until}
      } else if (shifted.day) {
        const carry = (recurrence.dayOffset || 0) + shifted.day
        if (recurrence.kind === 'weekly' || recurrence.kind==='workdays') {
          const days = recurrence.kind === 'workdays' ? [1,2,3,4,5] : recurrence.weekdays
          recurrence.kind = 'weekly'
          recurrence.weekdays = readDays(days.map(d=>(d-1+carry%7+7)%7+1))
          delete recurrence.dayOffset
        } else if (['monthly','dates'].includes(recurrence.kind)) {
          if (![0,1].includes(carry)) throw invalid('该时长跨越月循环日，请重新指定执行日期。')
          recurrence.dayOffset = carry
        } else delete recurrence.dayOffset
      }
      dueAt = nextOccurrence(recurrence,new Date(now))
    }
  } else {
    if (patch.weekdays || patch.slotWeekday) throw invalid('单次任务请指定具体的执行日期和时刻。')
    if (patch.time) dueAt = new Date(shanghaiDate(dueAt) + 'T' + patch.time + ':00+08:00')
    else if (patch.shiftMinutes) dueAt = new Date(+dueAt + patch.shiftMinutes*60000)
    else if (patch.dueAt != null) dueAt = new Date(patch.dueAt)
  }
  if (!dueAt || !Number.isFinite(+dueAt) || (+dueAt <= +now && !(patch.paused ?? task.paused))) throw invalid('这个时间已经过去或超出循环截止日期，想改到哪天几点？')
  return {content:patch.content?.trim() || task.content,dueAt,recurrence}
}

export class PersonalTaskService {
  constructor(reminders, trainingPlans) { this.reminders = reminders; this.trainingPlans = trainingPlans }

  list(userId,now = Date.now()) {
    if (!userId) return []
    const alarms = this.reminders?.list(userId) || []
    const plans = this.trainingPlans?.list().filter(p=>p.userId===userId) || []
    return [...alarms.map(reminderRow),...plans.map(p=>planRow(p,this.trainingPlans.nextDue?.(p,now) || null))]
      .sort((a,b)=>(a.dueAt || 'z').localeCompare(b.dueAt || 'z') || a.id.localeCompare(b.id))
  }

  // Rows come from the current permission-filtered catalog. Keep each task's
  // identity and version so a numbered follow-up still selects the real task.
  inWindow(userId, rows, start, end) {
    start = +start
    end = +end
    if (!userId || !Number.isFinite(start) || !Number.isFinite(end) || start >= end) return []
    const lastDate = shanghaiDate(new Date(end - 1))
    const plans = new Map((this.trainingPlans?.list() || []).filter(plan => plan.userId === userId)
      .map(plan => [personalPlanId(plan), plan]))
    const matches = []
    for (const row of rows) {
      if (row.paused || !row.dueAt || Date.parse(row.dueAt) >= end) continue
      let times
      if (row.kind === 'reminder') {
        times = reminderTimes(row, start, end)
      } else {
        const plan = plans.get(row.id)
        if (!plan) continue
        const lower = Math.max(start, Date.parse(row.dueAt))
        const firstDate = shanghaiDate(new Date(lower))
        const slots = this.trainingPlans.pendingTimes(plan, firstDate, lastDate)
        times = [...new Set(Array.from(slots, value => Date.parse(value)))].filter(time => time >= lower && time < end)
      }
      if (times.length) matches.push({row, times})
    }
    return matches.sort((a,b) => a.times[0] - b.times[0] || a.row.id.localeCompare(b.row.id))
      .map(({row,times}) => ({...row, displaySchedule:times.map(time=>{
        const when=shanghaiDateTime(time)
        if (row.kind!=='plan') return when
        const clock=shanghaiTime(new Date(time)).time
        const slots=row.slots.filter(slot=>slot.time===clock)
        return slots.length && slots.every(slot=>slot.dayOffset===1) ? when+'（次日计划）' : when
      }).join('、')}))
  }

  addPlan(userId,input) { return this.trainingPlans.start(userId,input,{append:true}) }

  source(userId,row) {
    if (!userId || !row?.id || !row.version) throw stale()
    if (row.kind === 'reminder') {
      const task = this.reminders.list(userId).find(t=>'reminder:' + t.id === row.id)
      const matches = t=>reminderRow(t).version === row.version
      if (!task || !matches(task)) throw stale()
      return {task,matches}
    }
    const plan = this.trainingPlans?.list().find(p=>p.userId===userId && personalPlanId(p)===row.id)
    const matches = p=>version(p)===row.version
    if (!plan || !matches(plan)) throw stale()
    return {plan,matches}
  }

  async update(userId,row,changes,now=Date.now(),event) {
    const patch = checkedPatch(changes)
    const {task,plan,matches} = this.source(userId,row)
    if (Object.hasOwn(patch,'pausedVpWeekdays') && plan?.mode !== 'training') throw invalid('只有周期训练计划可以按 VP 活动日暂停提醒。')
    if (task) {
      const parsed = updatedReminder(task,patch,now)
      const mode = patch.jobMode || task.job?.mode || 'reminder'
      const job = mode === 'reminder' ? null : {...task.job,mode,target:patch.content?.trim() || task.job?.target || parsed.content}
      const result = await this.reminders.update(userId,task.id,parsed,{matches,job,paused:patch.paused,byId:true,event})
      if (!result) throw stale()
      return reminderRow(result)
    }
    if (patch.dueAt || patch.cadence === 'once' || (patch.jobMode && patch.jobMode !== plan.mode)) throw invalid('这项周期任务可调整执行时段和安排，请指定新的星期、时刻或内容。')
    if (patch.cadence === 'weekly' && !patch.weekdays) throw invalid('每周哪些天执行这项任务？')
    const edit = {...plan}
    let moved
    if (patch.time || patch.shiftMinutes || patch.weekdays || patch.removeSlot || patch.cadence) {
      const change = newSlots(plan.slots,patch)
      edit.slots = change.slots
      moved = change.moved
    }
    if (patch.content) edit.target = edit.planText = patch.content.trim()
    const saved = await this.trainingPlans.edit(userId,plan.mode,plan.taskId,edit,{matches,moved,paused:patch.paused,pausedVpWeekdays:patch.pausedVpWeekdays})
    return planRow(saved,this.trainingPlans.nextDue(saved,now))
  }

  async remove(userId,row) {
    const {task,plan,matches} = this.source(userId,row)
    const result = task ? await this.reminders.remove(userId,task.id,{matches,byId:true}) :
      await this.trainingPlans.stop(userId,plan.mode,plan.taskId,{matches})
    if (!result) throw stale()
    return row
  }
}
