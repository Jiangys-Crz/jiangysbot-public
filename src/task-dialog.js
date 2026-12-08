import { chineseNumber, parseCalendarRule, reminderClock } from './reminders.js'
import { retrieveTaskRows } from './task-retrieval.js'
import { taskListQuery } from './task-list-query.js'
import { resolveReminderWhen } from './reminder-time.js'
import { menuOrdinal } from './activity-menu.js'
import { shanghaiDateTime, shanghaiTime } from './utils.js'

const TTL = 10 * 60000
const labels = {reminder:'普通提醒',training:'训练',general:'个人安排',research:'资料搜集',headlines:'资讯推送'}
const numeral = /^(?:第\s*)?([\d零一二两三四五六七八九十百]+)\s*(?:个|条|项|号)?(?:任务|提醒|计划)?$/
const recent = /刚才|刚刚|上一(?:个|条|项)|刚(?:建|加|设)/
const pointedTask = /^(?:它|[这那](?:个|项|条|份)(?:的)?(?:定时)?(?:任务|训练|计划|提醒|安排)?|[这那](?:项|条)?提醒)$/u
const yes = /^(?:是的?|对的?|没错|确定|确认|可以|好[的啊]?)[。！!\s]*$/u
const denied = /^(?:如果|假如|例如|比如|举例|引用|“|「)|(?:不要|不用|不想|别)(?:再|帮我)?(?:取消|删除|改|推迟|提前|停止|暂停|恢复)|(?:会怎样|会发生什么)/
const actions = {pause:/暂停|暂时.{0,6}停|先.{0,3}停|停一(?:下|阵|段)/,resume:/恢复|重启|继续|重新(?:开|启)|取消暂停/,edit:/改|调[整到成至为]|(?:移|挪|设)[到至为]|提前|推[迟后]|延[迟后]|挪|换|变[更成]|加上|比(?:原来|之前|刚才)(?:的时间)?[早晚]|[早晚](?:一?点儿?|一?些)(?=提醒|叫我|喊我|发|吧|[，。！!\s]|$)/, cancel:/取消|撤销|停止|停掉|停了|删[除去掉了]?|关掉|不(?:用|要)(?:再)?(?:定时|提醒|推送|发)|别(?:再)?(?:提醒|推送|发)/}

function daysIn(text) {
  if (/工作日/.test(text)) return [1,2,3,4,5]
  if (/周末/.test(text)) return [6,7]
  if (/每天|每日|天天/.test(text)) return [1,2,3,4,5,6,7]
  const day = ch => '一二三四五六日'.indexOf(ch.replace('天','日')) + 1
  const matches = text.matchAll(/(?:周|星期|礼拜)([一二三四五六日天])(?:\s*([至到~-])\s*(?:周|星期|礼拜)?([一二三四五六日天]))?((?:[、和及与，,]\s*(?:周|星期|礼拜)?[一二三四五六日天])*)/g)
  const out = new Set()
  for (const [,first,range,last,extra] of matches) {
    let current = day(first)
    out.add(current)
    if (range) while (current !== day(last)) { current = current % 7 + 1; out.add(current) }
    for (const ch of extra.match(/[一二三四五六日天]/g) || []) out.add(day(ch))
  }
  return [...out].sort((a,b)=>a-b)
}

const clockText = t => [t.hour,t.minute].map(n=>String(n).padStart(2,'0')).join(':')
const compactQuote = text => text.normalize('NFKC').replace(/\s/gu,'')
const normalizeRef = text => compactQuote(text).replace(/(带|拿|穿)上/g,'$1').toLowerCase()
const vpWord = /\bvp\b|虚拟赛|模拟参赛/iu
const vpSubject = /^(?:(?:我的|这|那|整)(?:个|份|项|条)?|每周)?(?:vp|虚拟赛|模拟参赛)(?:的)?(?:比赛|训练|安排|通知|定时|计划|任务|提醒)*$/iu
const practice = /刷题|做题|练题|算法题|专项练习/u
const otherDays = /其[余他它]|剩[下余]|非\s*(?:vp|虚拟赛)日/iu
const assignedDay = /(?:周|星期|礼拜)[一二三四五六日天]|工作日|周末/u
const delivery = /通知|提醒|推送|发送/u
export const isVpTrainingPlan = row => row.kind==='plan' && row.mode==='training' && vpWord.test([row.content,row.title].join('\n').normalize('NFKC'))
const weekdayNames = days => days.map(day=>'周'+'一二三四五六日'[day-1]).join('、')

function activityClauses(text) {
  return text.normalize('NFKC').replace(/(周|星期|礼拜)([一二三四五六日]{2,})/gu,(_,week,days)=>week+[...days].join('、'))
    .replace(/([一二三四五六日天])[ \t]*[,、和及与][ \t]*(?=(?:周|星期|礼拜)?[一二三四五六日天])/gu,'$1、')
    .split(/[,;。\n]|(?=其[余他它]|剩[下余])|(?<![一二三四五六日天])(?:、|和|及|与)(?=(?:每)?(?:周|星期|礼拜)[一二三四五六日天])/u)
}
function hasOtherTraining(text) {
  return practice.test(text) || otherDays.test(text) || vpWord.test(text.normalize('NFKC')) && activityClauses(text).some(clause=>
    !vpWord.test(clause) && assignedDay.test(clause) && !delivery.test(clause))
}

// These are activity days in the original goal. Alarm weekdays (including
// previous-evening notifications) describe delivery and cannot identify them.
function mixedVpDays(goal) {
  if (/如果|若是|轮流|交替|隔周|单周|双周|不一定|视情况|可能|有空|临时|本周|下周/u.test(goal)) return []
  const vp = new Set(), other = new Set()
  let separateDays = false
  for (const clause of activityClauses(goal)) {
    const vpActivity=vpWord.test(clause)
    if (otherDays.test(clause) && practice.test(clause)) {
      if (/不|没|别|取消|暂停|跳过/u.test(clause)) return []
      separateDays=true
      continue
    }
    if (!vpActivity && !practice.test(clause) && (!assignedDay.test(clause) || delivery.test(clause))) continue
    if (!assignedDay.test(clause) || delivery.test(clause) || /不|没|别|取消|暂停|跳过|除|每天|每日|或(?:者|是)?(?:周|星期|礼拜)?[一二三四五六日天]/u.test(clause) ||
      (vpActivity && practice.test(clause))) return []
    const days = daysIn(clause)
    for (const day of days) (vpActivity ? vp : other).add(day)
  }
  if ((!separateDays && !other.size) || [...other].some(day=>vp.has(day)) || vp.size===7) return []
  return [...vp].sort((a,b)=>a-b)
}
function hasQuote(words, value) {
  const quote = compactQuote(value)
  if (!quote) return false
  return words.split('\n').some(turn => {
    const original = compactQuote(turn)
    for (let at = original.indexOf(quote); at !== -1; at = original.indexOf(quote,at+1)) {
      // 8点 is not the user's quoted time if it only occurs inside 18点.
      if (/^\d/.test(quote) && /\d/.test(original[at-1] || '')) continue
      if (/\d$/.test(quote) && /\d/.test(original[at+quote.length] || '')) continue
      return true
    }
    return false
  })
}
const taskLabel = row => String(row.title || row.content).replace(/\s+/g,' ').trim()
function listTitle(row) {
  const title=taskLabel(row)
  // Older training plans can have the full original message in the title field.
  if (title.length<=48 || row.mode!=='training') return title
  if (isVpTrainingPlan(row)) return practice.test(row.content) ? '竞赛训练（VP 和刷题）' : 'VP 训练计划'
  return title.slice(0,45)+'…'
}
const formatRows = rows => rows.map((r,i)=>{
  const status=r.paused ? '（已暂停）' : r.displaySchedule && r.pausedVpWeekdays?.length ? '（'+weekdayNames(r.pausedVpWeekdays)+'的 VP 提醒已暂停）' : ''
  return `${i+1}. ${listTitle(r)}${status} · ${r.displaySchedule || r.schedule}`
}).join('\n')
const describes = (row,ref) => {
  if (!ref) return false
  const needle = ref.replace(/(?:这|那)?(?:一)?(?:条|项|个)?(?:定时)?(?:任务|计划|提醒)$/, '').trim() || ref
  const hay = normalizeRef([row.content, row.title, labels[row.mode]].filter(Boolean).join(' '))
  if (vpSubject.test(normalizeRef(ref))) {
    if (isVpTrainingPlan(row)) return true
    if (!vpWord.test([row.content,row.title].join('\n').normalize('NFKC'))) return false
  }
  if (hay.includes(normalizeRef(needle))) return true
  const day = needle.match(/(?:星期|周|礼拜)[一二三四五六日天]/)?.[0]
  const subject = day && needle.replace(day,'').replace(/的/g,'').trim()
  return Boolean(subject && hay.includes(normalizeRef(subject)) && (row.schedule?.includes(day) ||
    row.slots?.some(s=>!s.weekdays || s.weekdays.includes(daysIn(day)[0]))))
}

export class TaskDialog {
  constructor(bot) {
    this.bot = bot
    this.menus = new Map()
    this.pending = new Map()
    this.last = new Map()
  }

  valid(map, user) {
    const entry = map.get(user)
    if (entry && entry.expires > Date.now()) return entry
    map.delete(user)
  }

  remember(user, id) { this.last.set(String(user),{id,expires:Date.now()+TTL}) }

  rows(event) {
    if (event.message_type !== 'private' || !this.bot.privateAllowed(event.user_id)) return []
    return this.bot.personalTaskRows(String(event.user_id),event.receivedAt || Date.now())
  }

  context(event, query='') {
    const user = String(event.user_id)
    const rows = this.rows(event)
    // Invalidate displayed private data when a feature or access grant is revoked.
    const visible = row => row.kind==='plan' ? this.bot.config.value.trainingPlans?.enabled :
      this.bot.config.value.reminders.enabled && this.bot.reminders.allowed(user)
    for (const cache of [this.menus,this.pending]) {
      if (this.valid(cache,user)?.rows.some(row=>!visible(row))) cache.delete(user)
    }
    const menu = this.valid(this.menus,user)
    const pending = this.valid(this.pending,user)
    const displayed = menu?.rows || rows
    const retrievedTasks = query ? retrieveTaskRows(rows,query).map(row=>({
      title:taskLabel(row), schedule:row.schedule, content:row.content?.slice(0,450),
      prompt:row.prompt?.slice(0,450),planTopic:row.planTopic,
    })) : []
    return {rows,menu,pending,retrievedTasks, taskCatalog:displayed.map((r,i)=>({index:i+1,type:labels[r.mode],title:taskLabel(r),schedule:r.schedule,paused:r.paused || undefined,
      datedPlan:r.datedPlan,planTopic:r.planTopic,pausedVpWeekdays:r.pausedVpWeekdays?.length ? r.pausedVpWeekdays : undefined})),
      lastTaskIndex:displayed.findIndex(r=>r.id === this.valid(this.last,user)?.id)+1 || undefined,
      pendingTask:pending ? {request:pending.request,question:pending.question,operation:pending.call.operation}:undefined}
  }

  async show(event, filter='', window=null, detail=false) {
    if (event.message_type !== 'private' || !this.bot.privateAllowed(event.user_id)) return this.bot.reply(event,'请在有权限的私聊中查看和管理自己的定时任务。',false)
    const user = String(event.user_id)
    const visible = this.rows(event)
    const menu = this.valid(this.menus,user)
    const ordinal = filter.normalize('NFKC').match(numeral)
    const selection = ordinal && menu?.rows[chineseNumber(ordinal[1])-1]
    const exact = visible.filter(r=>ordinal ? r.id===selection?.id : !filter || describes(r,filter))
    const matches = !ordinal && !exact.length && filter ? retrieveTaskRows(visible,filter) : exact
    const rows = window ? this.bot.personalTasks.inWindow(user,matches,window.start,window.end) : matches
    this.pending.delete(user)
    this.menus.set(user,{rows,expires:Date.now()+TTL})
    if (rows.length===1) this.remember(user,rows[0].id)
    if (!rows.length) {
      await this.bot.reply(event, window ? `${window.label}没有${filter ? '与「'+filter+'」相关的' : ''}待执行的定时任务。` : filter ? '没有找到符合条件的定时任务。' : '你目前没有待执行的定时任务。',false,false)
      return
    }
    const list = detail ? rows.map((row,i)=>[formatRows([row]).replace(/^1\./,String(i+1)+'.'),row.prompt || row.content].join('\n')).join('\n\n') : formatRows(rows)
    await this.bot.replyNotice(event,{kind:'scheduledTaskList', facts:{count:rows.length,period:window?.label},anchors:{rows:list},fallback:(window?.label || '你')+'的定时任务（北京时间）\n'+list})
  }

  async ask(event, data, reason, choices=false) {
    const user = String(event.user_id)
    const selectingCancel = choices && data.call.operation==='cancel' && data.rows.length>0
    const question = selectingCancel ? (data.rows.length===1 ? '你指的是下面这项安排吗？可以回复“对的”或“1”。' : '你想取消哪一项？回复序号就行。') :
      data.confirmWhole ? reason : await this.bot.reminderQuestionText(data.request, reason, !!data.askedDay)
    // Present the same numbered rows the next response is allowed to address.
    const message=question + (choices && data.rows.length ? '\n'+formatRows(data.rows) : '')
    const entry={...data,question,message,selectingCancel,expires:Date.now()+TTL}
    await this.bot.reply(event,message,false,false)
    if (choices) this.menus.set(user,{rows:data.rows,expires:entry.expires})
    this.pending.set(user,entry)
  }

  async answerCancellation(event,text) {
    const user=String(event.user_id)
    const entry=this.valid(this.pending,user)
    if (entry?.call.operation!=='cancel' || (!entry.selectingCancel && !entry.confirmWhole)) return false
    // A number or "yes" is meaningful only for the last question actually shown.
    const lastReply=this.bot.store.getContext?.(event)?.findLast(turn=>turn.role==='assistant')
    if (lastReply && lastReply.content!==entry.message.slice(0,1500)) {
      this.pending.delete(user)
      return false
    }
    const words=text.normalize('NFKC').trim()
    if (event.imageDescription || event.visuals?.length || event.quotedText) {
      this.pending.delete(user)
      return false
    }
    if (/^(?:不|不对|不是|算了|先不(?:取消)?|不取消了?|不用了|保留原安排)[。！!]*$/u.test(words)) {
      this.pending.delete(user)
      await this.bot.reply(event,'好，保留原安排。',false,false)
      return true
    }
    const ordinal=entry.selectingCancel ? menuOrdinal(words,entry.rows.length) : null
    if (ordinal===null && !yes.test(words)) return false
    const context=this.context(event)
    if (context.pending!==entry) return false
    if (entry.selectingCancel) {
      const index=ordinal ?? (entry.rows.length===1 ? 1 : 0)
      const selected=entry.rows[index-1]
      if (!selected) {
        await this.bot.reply(event,entry.message,false,false)
        return true
      }
      context.selectedForCancel=selected
    }
    await this.handle(event,{operation:'cancel',continuation:true},words,context)
    return true
  }

  resolve(ref, rows, menu, previous, user, words) {
    if (!ref) {
      if (previous) return previous
      if (menu?.rows.length===1 && /^(?:那就?|那么|把它|将它)(?:请|帮我|把它|把这条)?(?:改|调|移|挪|换|暂停|恢复|取消)/u.test(words.trim())) {
        return menu.rows[0]
      }
      return null
    }
    if (!normalizeRef(words).includes(normalizeRef(ref))) return null
    const ordinal = ref.normalize('NFKC').match(numeral)
    if (ordinal) return menu && rows[chineseNumber(ordinal[1])-1]
    if (recent.test(ref)) return rows.find(r=>r.id===this.valid(this.last,user)?.id)
    if (pointedTask.test(ref.trim())) {
      if (previous) return previous
      const last = this.valid(this.last,user)
      if (menu) return menu.rows.length===1 && menu.rows[0].id===last?.id ? menu.rows[0] : null
      return rows.find(row=>row.id===last?.id)
    }
    const matches = rows.filter(row=>describes(row,ref))
    return matches.length===1 ? matches[0] : null
  }

  changes(call, row, words, data, now) {
    const patch = {...data.selection}
    for (const [key,value] of [['content',call.content],['when',call.when],['slot',call.slot]]) {
      if (value && !hasQuote(words,value)) return {question:'你想把这项任务改成什么内容或什么时间？'}
      if (key==='content' && value) patch.content=value
    }
    if (call.jobMode && call.content) patch.jobMode=call.jobMode
    const slot = call.slot?.normalize('NFKC') || (row.kind==='plan' && call.reference?.match(/(?:周|星期)[一二三四五六日天]/)?.[0]) || ''
    if (slot) {
      const days=daysIn(slot), t=reminderClock(slot)
      if (days.length>1) return {question:'要调整哪一个原有时段？请告诉我原来的星期和时间。'}
      if (days.length) patch.slotWeekday=days[0]
      if (t) patch.slotTime=clockText(t)
    }
    if (call.allSlots && /所有|全部|统一|都|一起|每个/.test(words)) {
      patch.applyAll=true
      delete patch.slotTime
      delete patch.slotWeekday
    }
    const when=call.when?.normalize('NFKC') || ''
    const shift=this.bot.reminderShift(when)
    if (shift!=null) patch.shiftMinutes=shift
    else if (when) {
      const weekdays = daysIn(when)
      const clock = reminderClock(when)
      let rule
      try { rule = parseCalendarRule(when,now,words.normalize('NFKC'))?.rule } catch (error) { return {question:error.message} }
      if (rule) {
        const {kind,...fields} = rule
        Object.assign(patch,fields,{cadence:kind})
      } else if (/周末/.test(when)) Object.assign(patch,{cadence:'weekly',weekdays:[6,7]})
      else if (row.kind==='reminder' && /单次|一次|只.{0,2}(?:今|明|后)天/.test(when)) patch.cadence='once'
      const isRecurring=row.kind==='plan' || (patch.cadence!=='once' && (patch.cadence || row.recurrence || /每|工作日|周末/.test(when)))
      if (isRecurring && weekdays.length && !patch.cadence) patch.weekdays=weekdays
      if (!rule && isRecurring && /(?:今天|明天|后天|\d{1,2}月\d|\d{4}-\d)/.test(when)) return {question:'这是循环任务。要改成哪些日期或星期、几点执行？'}
      const dated = /今|明|后天|星期|周|礼拜|月\d|\d[-/.]\d|分钟后|小时后/.test(when)
      if (!isRecurring && (dated || data.askedDay || data.times?.length)) {
        const times = [...(data.times || [])]
        if (times.at(-1)?.text!==when) times.push({text:when,at:+now,askedDay:!!data.askedDay})
        const t = clock || ((row.dueAt || row.scheduledAt) && shanghaiTime(new Date(row.dueAt || row.scheduledAt)))
        const source = (t ? clockText(t) : '')+' 办理事项'
        const steps = t && !times.some(turn=>reminderClock(turn.text)) ? [{text:clockText(t),at:+now},...times] : times
        const result=resolveReminderWhen(steps,source,now)
        if (result.question) return {question:result.question, times,askedDay:result.confirmDay}
        patch.dueAt=result.parsed.dueAt
      } else if (clock) patch.time=clockText(clock)
      else if (!patch.weekdays && !patch.cadence) return {question:'想改到什么时间？可以直接说新的钟点，或说推迟多久。'}
    }
    if (!patch.content && !patch.time && !patch.dueAt && !patch.shiftMinutes && !patch.weekdays && !patch.cadence) return {question:'这项定时任务要怎么改？可以告诉我新的时间或执行内容。'}
    return {patch}
  }

  async handle(event, call, text, context) {
    const user=String(event.user_id)
    if (event.message_type!=='private' || !this.bot.privateAllowed(user)) return this.show(event)
    if (call.operation==='list') {
      const query=taskListQuery(text,call,new Date(event.receivedAt || Date.now()))
      return this.show(event,query.reference,query.window,/提示词|到点.{0,5}(?:做什么|怎么做)|任务详情/u.test(text))
    }
    const pending=call.continuation && context.pending
    if (pending && this.valid(this.pending,user)!==pending) return
    if (pending && pending.call.operation!==call.operation) return this.show(event)
    if (!pending && call.continuation) return this.show(event)
    const words=pending ? pending.request+'\n'+text : text
    // An explicit temporary stop can always be resumed.
    if (call.operation==='cancel' && actions.pause.test(words)) call={...call,operation:'pause'}
    const requested = actions[call.operation].test(words) || (call.operation==='edit' && this.bot.reminderShift(words)!=null)
    if (!requested || denied.test(words.trim()) || denied.test(text.trim())) {
      await this.bot.reply(event,'需要我对哪项定时任务做什么？',false)
      return
    }
    let rows=pending?.rows || context.menu?.rows || context.rows
    const previous=pending?.row
    const edit={...pending?.call,...call}
    const ref=call.reference || (previous ? '' : pending?.call.reference)
    const scope = !pending && !numeral.test(ref || '') ? context.rows : rows
    const vpRequest = ['pause','resume'].includes(call.operation) && vpWord.test(words.normalize('NFKC'))
    const normalizedRef = normalizeRef(ref || '')
    const topicRef = normalizedRef.replace(/^(?:每)?(?:周|星期|礼拜)[一二三四五六日天](?:(?:[、及与和至到-])(?:周|星期|礼拜)?[一二三四五六日天])*(?:的)?/u,'')
    const vpSelector = !ref || vpSubject.test(topicRef) || /^(?:训练|训练计划|计划|提醒|任务)$/u.test(normalizedRef)
    const explicitWhole = /整(?:个|条|项|份)(?:(?:vp|虚拟赛)?训练)?(?:计划|任务|安排|周期)|所有时段|全部时段/iu.test(text.normalize('NFKC')) &&
      !/不(?:是|用|要|想|必)|别|仅|只是|只[停恢]/u.test(text)
    const confirmation = /^(?:是的?|对的?|确定|确认|可以|好[的啊]?|(?:就)?(?:暂停|恢复)?整[个份项条](?:一起)?(?:暂停|恢复)?)[。！!\s]*$/u.test(text.trim())
    const sameScope = vpSelector || /^整[个份项条](?:训练)?(?:任务|安排|计划)?$/u.test(normalizedRef)
    if (pending?.confirmWhole && call.operation==='cancel' && explicitWhole &&
        !/^(?:(?:好的?|是的?|对的?|确认|确定)[，,\s]*)?(?:那就|请|帮我)?(?:取消|删除|撤销|停掉)?(?:这)?(?:整[份项个条](?:训练)?(?:安排|计划|任务|提醒|周期)?|所有时段|全部时段)(?:吧)?[。！!\s]*$/u.test(text.trim())) {
      // A newly named plan starts its own request even if the model marked it
      // as confirmation of the earlier deletion.
      this.pending.delete(user)
      return this.handle(event,{...call,continuation:false},text,{...context,pending:null})
    }
    const confirmed = pending?.confirmWhole && (sameScope || call.operation==='cancel') && (explicitWhole || confirmation || yes.test(text.trim()))
    let row
    if (pending && context.selectedForCancel) row=context.selectedForCancel
    else if (confirmed) row=previous
    else if (vpRequest && vpSelector && !previous && (!ref || normalizeRef(words).includes(normalizedRef))) {
      rows=scope.filter(r=>isVpTrainingPlan(r) || (vpSubject.test(normalizedRef) && describes(r,ref)))
      row=rows.length===1 ? rows[0] : null
      if (!rows.length) return this.show(event,'VP训练')
    } else {
      row=this.resolve(ref,scope,context.menu,previous,user,words)
      if (!row && ref && hasQuote(words,ref) && !numeral.test(ref) && !recent.test(ref)) {
        const exact = scope.filter(item=>describes(item,ref))
        const candidates = exact.length ? exact : retrieveTaskRows(scope,ref)
        if (candidates.length) rows=candidates
      }
    }
    const data={request:words,rows,call:edit,row,selection:pending?.selection,...(pending?.times && {times:pending.times,askedDay:pending.askedDay})}
    if (!row) return this.ask(event,data,'你说的是哪一项定时任务？可以直接回复序号或具体事项。',true)
    const current = this.rows(event).find(r=>r.id===row.id)
    if (!current || current.version!==row.version) {
      await this.bot.reply(event,'这项任务刚发生了变化，请按最新清单重新选择。',false)
      return this.show(event)
    }
    const now=new Date(event.receivedAt || Date.now())
    let patch
    if (call.operation==='edit' || (call.operation==='resume' && edit.when)) {
      if (pending?.askedDay && (text.includes('今天') || text.includes('明天')) && call.when===pending.call.when) edit.when=text
      const changes=this.changes(edit,row,words,data,now)
      if (changes.question) return this.ask(event,{...data,...changes},changes.question)
      patch=changes.patch
      data.selection = Object.fromEntries(['slotWeekday','slotTime'].filter(k=>patch[k]!=null).map(k=>[k,patch[k]]))
    }
    const wholeTask=confirmed || (vpRequest || call.operation==='cancel' ? explicitWhole : /整(?:个|条|项|份)|整个周期|所有时段|全部时段/.test(text))
    const appliesToSlots=row.kind==='plan' || row.recurrence
    const slotText=(pending?.confirmWhole && call.operation==='cancel' ? text :
      edit.slot && hasQuote(words,edit.slot) ? edit.slot : words).normalize('NFKC')
    const daily=call.operation==='cancel' && /每天|每日|天天/u.test(slotText)
    const specifiedDays=daysIn(daily ? slotText.replace(/每天|每日|天天/gu,'') : slotText)
    const specifiedTime=reminderClock(slotText)
    if (appliesToSlots && call.operation==='cancel' && !wholeTask && !specifiedTime && !specifiedDays.length) {
      if (/只(?:想|需|要|取消|删)|不是整|上午|早[上晨]|中午|下午|晚[上下间]/u.test(slotText))
        return this.ask(event,data,'你想移除哪个时段？原定时段是'+row.schedule+'，可以直接告诉我具体钟点。')
      if (daily || pending?.confirmWhole) return this.ask(event,{...data,confirmWhole:true},
        '要取消「'+listTitle(row)+'」的整项定时安排吗？原定时段是'+row.schedule+'。')
    }
    const partial = appliesToSlots && !wholeTask && (specifiedDays.length || specifiedTime)
    let changedVpDays
    const savedVpDays=row.pausedVpWeekdays || []
    const mixedVp = isVpTrainingPlan(row) && (hasOtherTraining(row.content) || hasOtherTraining(row.title) || savedVpDays.length)
    if (vpRequest && !wholeTask && /[今明后]天|(?:本|这|下)(?:个)?(?:周|星期|礼拜|月)|(?:这|那|本)(?:一)?(?:场|次)|\d+月\d+|\d{4}[-/]\d/u.test(slotText))
      return this.ask(event,{...data,confirmWhole:true},'这次指的是单次训练。要对整份训练计划的所有提醒应用这个改动吗？')
    if (vpRequest && mixedVp && !wholeTask) {
      const pause=call.operation==='pause'
      const verb=pause ? '暂停' : '恢复'
      if (row.paused && pause || !pause && !row.paused && !savedVpDays.length) {
        this.pending.delete(user)
        return this.bot.reply(event,pause ? '这份训练计划已经整份暂停，VP 和其他训练提醒都已暂停。' : '这份计划的 VP 训练提醒已经开启。',false,false)
      }
      if (row.paused || patch || specifiedTime) return this.ask(event,{...data,confirmWhole:true},
        '这份计划还包含其他训练。要'+verb+'整份训练计划的所有提醒吗？')
      const days=pause ? mixedVpDays(row.content) : savedVpDays
      if (!days.length || specifiedDays.some(day=>!days.includes(day))) return this.ask(event,{...data,confirmWhole:true},
        '现有训练规则无法确定要'+verb+'的 VP 训练日。这份计划还包含其他训练，要'+verb+'整份计划吗？')
      changedVpDays=specifiedDays.length ? specifiedDays : days
      patch={pausedVpWeekdays:pause ? [...new Set([...savedVpDays,...changedVpDays])].sort((a,b)=>a-b) :
        savedVpDays.filter(day=>!changedVpDays.includes(day))}
    } else if (partial && call.operation==='cancel') {
      if (specifiedDays.length>1) return this.ask(event,data,'要移除哪个时段？可以说原先的星期和钟点，或明确取消整项任务。')
      patch={removeSlot:true}
      if (specifiedDays.length) patch.slotWeekday=specifiedDays[0]
      if (specifiedTime) patch.slotTime=clockText(specifiedTime)
    } else if (partial && call.operation==='pause' && (row.slots?.length>1 || row.slots?.some(s=>!s.weekdays || s.weekdays.length>1) || row.recurrence?.weekdays?.length>1)) {
      return this.ask(event,data,'暂停会暂停这项任务的全部时段。你想暂停整项任务，还是只调整指定时段？')
    }
    if (!changedVpDays && (call.operation==='pause' || call.operation==='resume')) {
      patch={...patch,paused:call.operation==='pause'}
      if (wholeTask && call.operation==='resume' && savedVpDays.length) patch.pausedVpWeekdays=[]
    }
    this.pending.delete(user)
    let result
    try {
      result = call.operation==='cancel' && !patch ? await this.bot.personalTasks.remove(user,row) : await this.bot.personalTasks.update(user,row,patch,+now,event)
    } catch (error) {
      if (error.status===400) return this.ask(event,data,error.message)
      if (error.status===404 || error.status===409) return this.show(event)
      throw error
    }
    if (call.operation!=='cancel') this.remember(user,result.id)
    // Keep previous numbering, including removed rows. A stale ordinal must not
    // select the task which happened to move into the deleted row's position.
    const menu=this.valid(this.menus,user)
    if (menu && (call.operation!=='cancel' || patch?.removeSlot)) menu.rows=menu.rows.map(r=>r.id===row.id ? result : r)
    if (changedVpDays) {
      const task=weekdayNames(changedVpDays)+'的 VP 训练提醒'
      const action=call.operation==='pause' ? '已暂停' : '已恢复'
      const other=practice.test(row.content) ? '刷题日的提醒仍按原计划执行' : '其他训练日的提醒仍按原计划执行'
      return this.bot.replyNotice(event,{kind:'scheduledTaskChanged',facts:{content:task,action,assistantJob:true},
        anchors:{task,other},fallback:task+action+'，'+other+'。'})
    }
    const title=taskLabel(result)
    const action=patch?.removeSlot ? '已移除指定时段' : {edit:'已修改',pause:'已暂停',resume:'已恢复',cancel:'已取消'}[call.operation]
    const schedule=call.operation==='cancel' && !patch?.removeSlot ? '' : result.schedule
    await this.bot.replyNotice(event,{kind:'scheduledTaskChanged',facts:{content:title,action,assistantJob:result.mode !== 'reminder'},anchors:{task:title,schedule},
      fallback:action+'定时任务「'+title+'」。'+(schedule ? '北京时间'+schedule+'。' : '')})
  }
}
