import { referencedReminderWhen, resolveReminderWhen, sameTimeAnswer } from './reminder-time.js'
import { briefReminderTime } from './reminder-notice.js'
import { reminderClock } from './reminders.js'
import { menuOrdinal } from './activity-menu.js'
import { shanghaiDate, shanghaiDateTime, shanghaiTime } from './utils.js'

export const checklistDefinition = {
  type:'object',additionalProperties:false,properties:{
    source:{type:'integer',minimum:0,description:'checklists 中要更新或续提醒的编号。全新清单填0；承接最近通知选其编号。'},
    reference:{type:'string',description:'用户原话中指向旧清单的事项关键词或代词。仅给时间并要求继续提醒可省略。'},
    add:{type:'array',items:{type:'string'},description:'逐字摘录用户要求新增的每项待办。保留原有待办，不要重复添加或在此写已完成事项。'},
    done:{type:'array',items:{type:'object',additionalProperties:false,properties:{item:{type:'integer',minimum:1},quote:{type:'string'}},required:['item','quote']},description:'每个明确完成的事项，给出原清单中序号和本条用户说明完成它的原文短句。未完成的保持原样。'},
    when:{type:'string',description:'用户原文的提醒时间，尽量同时包括日、时刻或相对时长。'},
  },required:['source'],
}
const normalize = s => String(s).toLowerCase().replace(/[\s，。！；：、,.!?]/g,'')
const hasText = (text, section) => typeof section==='string' && section.trim() && normalize(text).includes(normalize(section))
const itemsOf = source => source?.items || (source ? [source.content] : [])
const subjectKey = value => normalize(value).replace(/^(?:继续|记得|记着)?(?:做|弄|处理一下)?/u,'')
const progress = /(?:做完|弄完|写完|办完|改完|提交|交|做好|写好|处理好|优化好|完成|搞定)(?:了|啦)|已(?:经)?(?:完成|做完|弄完|写完|提交|办妥|搞定)|\bfinished\b/i
const entireGroup = /^(?:我|刚才提醒的|这几件事|这几项|这些(?:事情|待办|任务)?|剩余待办|剩下的事|\s)*(?:全部|全都|都|统统)(?:已经|已)?(?:完成|做完|写完|弄完|搞定|做好)了?[。！!\s]*$/u
const negative = /没|未|还差|差点|没有|还得|快要|快做完|还没|未完|如果|一旦|要是/
const hypothetical = /^(?:比如|例如|举例|如果|假设|假如|引用|示例|“|「)|(?:会怎样|会发生什么)/
const nonDirectiveRetime = /[?？“”「」"『』]|(?:要是|如果|假设|假如|举例|比如|例如|能否|可否|是不是|要不要|能不能|可不可以|是否|考虑|打算|听说|据说|不想|不要|不用|先不|暂不|别)|(?:吗|么)[。！!]?$/u
const uncertainProgress = /[?？“”「」"『』]|是不是|有没有|是否|假如|假设|据说|听说|以为|可能|大概|好像|应该|(?:吗|么|嘛|吧)[。！!\s]*$/u
const affirmative = text => progress.test(text) && !negative.test(text) && !hypothetical.test(text.trim()) && !uncertainProgress.test(text)

export function namedChecklistCompletion(text, groups) {
  if (!groups?.length || text.length>256 || !affirmative(text)) return null
  // Only an unambiguous, single first-person progress report can narrow the tool
  // selection. Use the complete saved subject; common words such as 实验 do not suffice.
  const statement = text.normalize('NFKC').trim().replace(/[。！!]+$/u,'')
  const body = statement.replace(/^(?:(?:今天|今日|刚才|刚刚)的?|我把|我)+/u,'')
  const verb = /(?:已经|刚刚|已)?(?:做完|弄完|写完|办完|做好|写好|完成|搞定|提交)(?:了|啦)?/u
  const match = body.match(verb)
  if (!match || (match.index>0 && match.index+match[0].length!==body.length)) return null
  const quoted = (body.slice(0,match.index)+body.slice(match.index+match[0].length)).trim()
  const subject = subjectKey(quoted)
  if (subject.length<2) return null
  const matches = groups.flatMap(group => group.items.flatMap((item,index) =>
    subjectKey(item)===subject ? [{source:group.source,item:index+1,reference:quoted}] : []))
  return matches.length===1 ? matches[0] : null
}
const partOfDay = {早上:'09:00',上午:'09:00',中午:'12:00',下午:'15:00',傍晚:'18:00',晚上:'20:00'}
const nextPrompt = '你想在哪一天、几点收到这几件事的提醒？'
const briefTiming = /^(?:(?:那就|就|改到|放在|请在|在)?[今明后早晚天日年月号周星期礼拜上下中午凌晨晨一二三四五六七八九十零两点时半分刻\d:/：.\s-]+)(?:吧|就好|就行)?[。！!]?$/u
const reminderOnly = /^(?:请|麻烦|到|那就|那)?[今明早晚天日号月年月周星期礼拜上下中午凌晨一二三四五六七八九十零两点时半分刻\d:/：.\s-]+(?:再)?(?:提醒|叫|喊)(?:一下)?我(?:一下|一声)?[吧啊。！!]?$/u
const shares = (a,b) => {
  const text=normalize(a), target=normalize(b)
  return text.length>1 && (target.includes(text) || [...text].slice(1).some((_,i)=>target.includes(text.slice(i,i+2))))
}

// Match what was completed, not shared category names such as two different 作业.
function completedItem(statement, old) {
  const subject=subjectKey(statement.replace(progress,'').replace(/^(?:我把|我已|我|那个|这个)/u,''))
  if (!subject) return null
  const distinct=s=>s.replace(/作业|任务|待办|事项|准备|制作|处理/g,'')
  const key=distinct(subject)
  const scores=old.map(item=>{
    const title=subjectKey(item)
    const words=distinct(title)
    if (!key || !words) return title.includes(subject) ? 1 : 0
    if (title===subject) return 10000
    if (key===words || subject.includes(title) || title.includes(subject)) return 5000+Math.min(key.length,words.length)
    const grams=new Set()
    for (let i=1; i<key.length; i++) {
      const pair=key.slice(i-1,i+1)
      if (words.includes(pair)) grams.add(pair)
    }
    return grams.size
  })
  const best=Math.max(0,...scores)
  return best && scores.indexOf(best)===scores.lastIndexOf(best) ? old[scores.indexOf(best)] : null
}

function resolveTime(times, now, reference) {
  let assumption = ''
  const normalized = times.map(turn=>{
    let text=turn.text
    if (referencedReminderWhen(text)) return turn
    if (/(?:等(?:一)?会[儿兒]?|过(?:一)?会[儿兒]?|稍后|晚点|一会[儿兒]?)/u.test(text) && !reminderClock(text) && !/[零一二两三四五六七八九十半\d]+\s*个?(?:小时|分钟)/u.test(text)) {
      text='30分钟后'; assumption='“等会儿”按 30 分钟计算'
    } else if (!reminderClock(text)) {
      const period = Object.keys(partOfDay).find(p=>text.includes(p))
      if (period) { text=text.slice(0,text.indexOf(period)+period.length)+' '+partOfDay[period]; assumption='“'+period+'”按北京时间 '+partOfDay[period]+' 安排' }
    }
    return {...turn,text}
  })
  const result=resolveReminderWhen(normalized,'08:00 办理事项',new Date(now),reference)
  return {...result,assumption}
}

export class ChecklistDialog {
  constructor(bot) { this.bot=bot; this.questions=new Map(); this.lastRequest=new Map() }

  async retimeReceipt(event,source,reference,when,words) {
    const items=itemsOf(source)
    if (items.length===1) return this.handle(event,{source:1,reference,when},words,{sources:[source],current:source,repeat:true})
    const user=String(event.user_id), now=event.receivedAt || Date.now()
    this.questions.set(user,{selectSources:[source],scopeItems:items,when,until:now+600000})
    await this.bot.reply(event,'这条提醒里有几件事，'+when+'要单独提醒哪一件？\n'+items.map((item,i)=>(i+1)+'. '+item).join('\n'),false,false)
  }

  async retimeNamed(event, text) {
    const user=String(event.user_id), now=event.receivedAt || Date.now()
    const choice=this.questions.get(user)
    if (choice?.selectSources) {
      this.questions.delete(user)
      if (choice.until>=now && !event.imageDescription && !event.quotedText && !event.visuals?.length) {
        if (choice.scopeItems) {
          const index=menuOrdinal(text,choice.scopeItems.length)
          const item=index==null ? choice.scopeItems.find(value=>value===text.trim()) : choice.scopeItems[index-1]
          if (item) {
            if (!this.bot.reminders.namedChecklistSources(user,now).includes(choice.selectSources[0])) {
              await this.bot.reply(event,'原提醒已经变化，请再说一次要调整的事项。',false,false)
              return true
            }
            // A new single-item reminder gets its own instructions. Keep the original
            // receipt available for later questions about the other items.
            await this.handle(event,{source:0,add:[item],when:choice.when},choice.when+'提醒我'+item,{sources:[]})
            return true
          }
          if (index!==null) {
            this.questions.set(user,choice)
            await this.bot.reply(event,'请选择上面的一件待办。',false,false)
            return true
          }
          return false
        }
        const confirmed=choice.confirm && /^(?:确认|确定|对|是的?|好的?|改吧)(?:吧|呀)?[。！!]?$/u.test(text.trim())
        const index=confirmed ? 1 : menuOrdinal(text,choice.selectSources.length)
        const named=choice.selectSources.filter(row=>row.content===text.trim() || row.subject===text.trim())
        if (index!=null && (index<1 || index>choice.selectSources.length)) {
          this.questions.set(user,choice)
          await this.bot.reply(event,'请选上面列出的一条提醒。',false,false)
          return true
        }
        const source=index==null ? (named.length===1 ? named[0] : null) : choice.selectSources[index-1]
        if (source) {
          await this.retimeReceipt(event,source,choice.reference,choice.when,choice.words)
          return true
        }
      }
    }
    if (event.imageDescription || event.quotedText || event.visuals?.length) return false
    const tentative=nonDirectiveRetime.test(text)
    const request=tentative ? text.trim().replace(/^(?:(?:我|你)?(?:能不能|能否|可不可以|可否|是否可以|不想|不要|不用|别|暂不|先不)|如果|假设|假如)\s*/u,'').replace(/(?:吗|么)?[?？。！!]*$/u,'') : text.trim()
    const match=request.match(/^(?:请|麻烦)?(?:帮我)?(?:把|将)?([^，,。；;\n]{2,60}?)(?:的提醒|提醒)?\s*(?:调整到|调到|改到|改为|挪到|推迟到|移到|换到)\s*(.+?)(?:吧|就好|就行)?[。！!]?$/u)
    if (!match || !briefTiming.test(match[2]) || !reminderClock(match[2])) return false
    const [,reference,when]=match
    const key=subjectKey(reference)
    if (key.length<2 || /这条|那个|上一个|刚刚|上一条|之前的|所有|全部|每[周天日月]/u.test(key)) return false
    const matchesSubject=value=>{
      const title=subjectKey(value)
      if (title.includes(key)) return true
      // 改期时常把动词和宾语调换，如“展板整理”对应“整理展板”。
      for (let split=2; split<=key.length-2; split++) {
        if (title.includes(key.slice(split)+key.slice(0,split))) return true
      }
      return false
    }
    const candidates=this.bot.reminders.namedChecklistSources(user,now).filter(row=>
      [row.subject,...itemsOf(row)].some(value=>value && matchesSubject(value)))
    // Pending edits already have their own tool with validation of model-supplied
    // times and task versions. A receipt must never supersede that flow.
    if (candidates.some(row=>!row.deliveredAt)) return false
    const sources=candidates
    if (!sources.length) return false
    if (tentative && /不想|不要|不用|暂不|先不|别/u.test(text)) {
      await this.bot.reply(event,'好，保留原安排。',false,false)
      return true
    }
    if (sources.length>1 || tentative) {
      const selectSources=sources.slice(0,5)
      this.questions.set(user,{selectSources,reference,when,words:request,confirm:sources.length===1,until:now+600000})
      const names=selectSources.map((row,i)=>(i+1)+'. '+row.content+'（'+briefReminderTime(new Date(row.dueAt),now)+'）')
      const question=sources.length===1 ? '可以。确定把“'+sources[0].content+'”改到'+when+'吗？' : '有几条提醒都符合。你想把哪条改到'+when+'？\n'+names.join('\n')
      await this.bot.reply(event,question,false,false)
      return true
    }
    this.lastRequest.set(user,now)
    await this.retimeReceipt(event,sources[0],reference,when,text)
    return true
  }

  context(event,text,allowed) {
    if (!allowed) return {}
    const user=String(event.user_id), now=event.receivedAt || Date.now()
    const sources=this.bot.reminders.checklistSources(user,now)
    const pending=this.questions.get(user)
    const answer=pending && pending.until>=now && (briefTiming.test(text.trim()) || sameTimeAnswer(text.trim()) || /^(?:等|过|一)(?:一)?会儿?$|^(?:半|[一二三四五六七八九十两\d]+)个?(?:小时|分钟)后$/.test(text.trim()))
    if (pending && !answer) this.questions.delete(user)
    const groups=sources.map((s,i)=>({source:i+1,items:itemsOf(s),sent:!!s.deliveredAt,when:shanghaiDateTime(s.dueAt)}))
    const touchedAt = s => Math.max(Number(s.deliveredAt)||0, Date.parse(s.updatedAt)||0)
    const current=sources.filter(s=>s.deliveredAt || s.items).sort((a,b)=>touchedAt(b)-touchedAt(a))[0]
    // A bare clock can refer to the most recent notice or a checklist just
    // edited by this user. Do not turn an unrelated conversation into a write.
    const touched = current && touchedAt(current)
    const previous = this.lastRequest.get(user)
    const bareClock = current && now>=touched && now-touched<=10*60000 && (!previous || previous<=touched) &&
      briefTiming.test(text.trim()) && !!reminderClock(text)
    const repeat=!!current && (reminderOnly.test(text.trim()) || bareClock)
    if (!current) this.lastRequest.delete(user)
    else if (!answer) this.lastRequest.set(user,now)

    return {sources,groups,current,repeat,pending:answer ? pending : null}
  }

  async handle(event, input, text, context) {
    const user=String(event.user_id), now=event.receivedAt || Date.now()
    const draft=context.pending
    const call=draft?.call || input
    const source=draft?.source || (call.source ? context.sources[call.source-1] : undefined)
    const words=draft?.words || text
    const ask=async reason=>this.bot.reply(event,reason,false,false)
    if (hypothetical.test(words.trim()) || !this.bot.privateAllowed(user) || !this.bot.reminders.allowed(user) ||
        !this.bot.config.value.reminders.enabled) return ask('请在有权限的私聊里直接告诉我要调整哪些待办。')
    if (call.source && !source) return ask('你指的是哪条提醒？可以告诉我事项名称。')
    const old=itemsOf(source)
    let additions=call.add || []
    const done=call.done || []
    if (!Array.isArray(additions) || !Array.isArray(done) || additions.length>24 || done.length>24 ||
        additions.some(s=>typeof s!=='string' || !s.trim() || s.length>500)) return ask('要加进提醒的具体事项有哪些？')
    additions=additions.map(s=>hasText(words,s) ? s : s.replace(/^(?:继续)?(?:做|弄|处理一下)/u,''))
    if (additions.some(s=>!hasText(words,s))) return ask('要加进提醒的具体事项有哪些？')
    // Models sometimes quote several actual subjects separated by punctuation.
    // Every fragment must come from the user and describe the same stored list.
    const ref = call.reference || (done[0]?.quote && hasText(words,done[0].quote) ? done[0].quote : words)
    let refs = hasText(words,ref) ? [ref] : ref.split(/[、，,;；]/u).map(s=>s.trim()).filter(Boolean)
    if (refs.some(s=>!hasText(words,s)) && done.length) refs=done.map(entry=>entry?.quote)
    if (!refs.length || refs.some(s=>!hasText(words,s))) return ask('你想调整哪条提醒？')
    if (source && !draft && !(context.repeat && source===context.current)) {
      const matches=context.sources.filter(s=>refs.every(fragment=>itemsOf(s).some(item=>shares(fragment,item))))
      const exact=context.sources.filter(s=>refs.every(fragment=>itemsOf(s).some(item=>normalize(item).includes(normalize(fragment)))))
      const selected=exact.length ? exact : matches
      const referringBack=source===context.current && (/刚才|刚刚|这几件|这两件|这些|剩下|剩余|上一条|刚提/.test(ref) || entireGroup.test(words))
      if (!referringBack && (selected.length!==1 || selected[0]!==source)) return ask('你指哪一组待办？请告诉我其中一件事的名称。')
    }
    const statements = words.split(/[，,。；;！!\n]|(?<=了)\s+/u)
    const confirmations = statements.filter(affirmative)
    const allDone = entireGroup.test(words) && !negative.test(words)
    const finished = new Set(allDone ? old : [])
    for (const entry of done) {
      const subject=entry && old[entry.item-1]
      if (!subject || !Number.isInteger(entry.item) || !confirmations.some(clause=>hasText(clause,entry.quote)) || !progress.test(entry.quote) ||
          negative.test(entry.quote) || (!allDone && completedItem(entry.quote,old)!==subject)) return ask('哪件事已经做完了？可以直接说事项名称和完成情况。')
      finished.add(subject)
    }
    // A model can extract the new time while overlooking one completion.
    // Check explicit, affirmative status clauses before keeping any finished item.
    if (!allDone) {
      for (const statement of confirmations) {
        const match=completedItem(statement,old)
        if (match) finished.add(match)
        else if (!done.some(entry=>statement.includes(entry.quote))) return ask('哪一件已经完成了？请告诉我具体事项。')
      }
    }
    const items=old.filter(s=>!finished.has(s))
    for (const subject of additions) {
      if (![...items,...finished].some(item=>subjectKey(item)===subjectKey(subject))) items.push(subject.trim())
    }
    if (!old.length && !items.length) return ask('到时要提醒你做哪几件事？')
    let dueAt, assumption=''
    const vagueTime = text.match(/(?:等|过)一?会儿?|稍后|一会儿?/u)?.[0]
    let when=draft ? text.trim() : (call.when || (/提醒|通知/.test(text) ? vagueTime : '') || '').trim()
    const referenceWhen = referencedReminderWhen(text)
    if (!hasText(text,when)) {
      const quoted=when.split(/[（(]/,1)[0].trim()
      if (quoted && hasText(text,quoted)) when=quoted
      else if (vagueTime && !reminderClock(text)) when=vagueTime
    }
    if (referenceWhen && (!hasText(text,when) || !reminderClock(when))) when=referenceWhen
    if (when && when!==referenceWhen && !hasText(text,when)) return ask('想改到什么时候？')
    if (when || draft || (items.length && !source)) {
      const times=[...(draft?.times || [])]
      // Moving a future appointment within its day keeps its original calendar date.
      // During early hours the usual explicit day confirmation still applies.
      if (!draft && source && !source.deliveredAt && shanghaiTime(now).hour>=6 &&
          (reminderClock(when) || Object.hasOwn(partOfDay,when)) &&
          !/今|明|后天|星期|周|礼拜|月|日|号|\d[-/.]\d/.test(when)) {
        times.push({text:shanghaiDate(new Date(source.dueAt)),at:now})
      }
      times.push({text:when,at:now,askedDay:!!draft?.confirmDay})
      const referenceTurn=times.findLast(t=>referencedReminderWhen(t.text))
      const resolved=resolveTime(times,now,this.bot.recentReminderTime(event,referenceTurn?.at || now,referenceTurn?.text))
      if (!resolved.parsed) {
        this.questions.set(user,{call,source,words,times,confirmDay:resolved.confirmDay,until:now+600000})
        return ask(resolved.question || nextPrompt)
      }
      dueAt=resolved.parsed.dueAt; assumption=resolved.assumption
    } else if (items.length && source && !source.deliveredAt) dueAt=new Date(source.dueAt)
    if (!finished.size && !additions.length && !when) return ask('你要给哪几件事改时间，或标记哪些事项完成？')
    const answeringTime = (context.repeat || draft) && source && !done.length && !additions.length && !!when
    if ((!answeringTime && !/提醒|通知|喊我|叫我|改到|移到|移动|挪到|再加|加[上到进入]|完成|做完|弄完|搞定|写完/.test(words)) ||
        /(?:不要|不用|别)(?:给我|再|帮我)?(?:创建|设置|提醒|改到|加[上到进入])/.test(words)) return ask('你希望我怎样调整这组提醒？')
    try {
      const task=await this.bot.reminders.replaceChecklist(event,source,items,items.length ? dueAt : null,now)
      this.questions.delete(user)
      if (task && dueAt) this.bot.taskDialog.remember(user,'reminder:'+task.id)
    } catch (error) {
      if (!/已经变化|达到上限|这个时间|一次提醒/.test(error.message)) throw error
      return ask(error.message)
    }
    const whenLabel = items.length && dueAt ? briefReminderTime(dueAt,now) : ''
    const remaining = items.length > 2 ? items.map((item,i)=>(i+1)+'. '+item).join('\n') : items.join('、')
    const anchors={when:whenLabel,finished:[...finished].join('、'),remaining}
    const doneLabel = anchors.finished && (anchors.finished+'已完成。')
    const pendingLabel = remaining && ((whenLabel ? whenLabel+'提醒你' : '剩下')+(items.length>2 ? '：\n' : '')+remaining+(items.length>2 ? '' : '。'))
    // The selected clock already communicates what “下午” means.
    const fallback=(doneLabel || '')+(pendingLabel || '')
    await this.bot.replyNotice(event,{kind:'checklistChanged',facts:{assumption,scheduled:!!whenLabel,count:items.length},anchors,fallback})
  }
}
