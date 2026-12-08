import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { groundedWeatherCity } from './weather.js'
import { activityRuleFor, activityRulesFor, applicablePlanMoves, campusBusy, explicitActivityDays, minuteOf, moveSummary, originalPlanBlocks, overlaps, planActivityRows, remainingPlanBlocks, reminderPlanMoves, sameActivity, slotChoices, slotStillFree, staleActivity, topicPreviewScope, usesDatedPlan } from './activity-slots.js'
import { calendarMatches, nextCalendarDate, normalizeCalendarRule } from './task-recurrence.js'
import { prepareTaskRecord, taskInstructionFields } from './task-record.js'
import { indexTaskRecord } from './task-retrieval.js'
import { SendPacer } from './human-delay.js'
import { chineseNumber } from './reminders.js'
import { DATA_DIR, extractQQ, isQQOpenId, readJson, shanghaiDate, shanghaiTime, textToList, weekdayLabel, writeJson } from './utils.js'

const HISTORY_SIZE = 30
const TOPIC = 'JiangysBot/Training'
const DAY_MS = 86_400_000
const PLAN_HISTORY_DAYS = 30
const PLAN_HORIZON_DAYS = 365
const MAX_PLAN_LENGTH = 16_000
const MODES = new Set(['training', 'headlines', 'research', 'general'])

function cleanText(value, maxLength) {
  return typeof value === 'string' ? [...value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').trim()].slice(0, maxLength).join('') : ''
}

function invalid(message) { return Object.assign(new Error(message), { status: 400 }) }

function normalizeSlot(slot) {
  const match = (typeof slot?.time === 'string' ? slot.time.trim() : '').match(/^([01]?\d|2[0-3]):([0-5]\d)$/)
  if (!match) throw invalid('请填写提醒的北京时间，例如 20:30。')
  const dayOffset = slot.dayOffset ?? 0
  if (dayOffset !== 0 && dayOffset !== 1) throw invalid('请选择当天或次日作为计划日期。')
  if (slot.weekdays != null && (!Array.isArray(slot.weekdays) || slot.weekdays.some(day => !Number.isInteger(day) || day < 1 || day > 7))) {
    throw invalid('提醒星期需为周一至周日。')
  }
  const time = `${match[1].padStart(2, '0')}:${match[2]}`
  const rule = normalizeCalendarRule(slot)
  if (rule.kind === 'weekly') return rule.weekdays.length < 7 ? {time, dayOffset, weekdays:rule.weekdays} : {time, dayOffset}
  return rule.kind === 'daily' ? {time,dayOffset} : {time,dayOffset,...rule}
}

export function trainingPlanInput(input) {
  const rawSlots = input?.slots ?? [{ time: input?.time }]
  if (!Array.isArray(rawSlots) || !rawSlots.length || rawSlots.length > 24) throw invalid('请提供 1 至 24 个提醒时段。')
  const slots = rawSlots.map(normalizeSlot).sort((a, b) => a.time.localeCompare(b.time))
  const target = cleanText(input?.target, 2000)
  if (!target) throw invalid('请填写计划目标。')
  const mode = input.mode ?? 'training'
  if (!MODES.has(mode)) throw invalid('无效的计划类型。')
  const platform = String(input.platform || 'auto').trim().toLowerCase()
  if (!['codeforces', 'cf', 'codeforces-only', 'qoj', 'icpc', 'ccpc', 'auto'].includes(platform)) throw invalid('请选择 Codeforces、QOJ 或已有的赛事筛选。')
  const activityRule = ['training','general'].includes(mode) ? activityRuleFor(target) : null
  const weatherCity = mode === 'general' && groundedWeatherCity(input.weatherCity, target)
  return {
    ...(weatherCity && {weatherCity}),
    ...(mode==='general' && {datedPlan:usesDatedPlan({...input,mode,target,activityRule}),
      ...(input.planTopic && {planTopic:cleanText(input.planTopic,60)})}),
    ...(activityRule && {activityRule}), ...taskInstructionFields(input), time: slots[0].time, slots, mode, target,
    platform: platform === 'cf' ? 'codeforces' : platform,
    difficulty: cleanText(input.difficulty, 40).replace(/\s+/g, ' '),
    planText: cleanText(input.planText, 800).replace(/(?:https?:\/\/|www\.)[^\s<>]+/gi, '').trim(),
  }
}

const validTaskId = id => typeof id === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)
function planKey(userId, mode, taskId) {
  if (!taskId) return mode === 'training' ? userId : `${userId}:${mode}`
  if (!validTaskId(taskId)) throw invalid('无效的定时任务标识。')
  return `${userId}:${mode}:${taskId}`
}
function datedScope(plan) {
  const scope=planKey(plan.userId,plan.mode || 'training',plan.taskId)
  if (plan.mode==='general' && plan.previewTopic && !plan.taskId) {
    return topicPreviewScope(plan.userId,plan.previewTopic)
  }
  return scope
}
function slotKey(slot) { return `${slot.time}/${slot.dayOffset}` }

function slotHandled(delivery, date, stamp) {
  if (delivery?.date !== date) return false
  return delivery.slots.includes(stamp) || delivery.slots.includes('*') || Boolean(delivery.skippedSlots?.includes(stamp))
}

function offsetDate(date, days) {
  return new Date(Date.parse(date + 'T00:00:00Z') + days * DAY_MS).toISOString().slice(0, 10)
}

// The dated body is shared by the evening preview and the morning notification.
// Only the heading depends on when the reader actually receives it.
export function trainingMessageForDate(text, target, delivery) {
  const heading = target + ' ' + weekdayLabel(target)
  if (!text?.startsWith(heading)) return text
  const relative = target === delivery ? '今天' : target === offsetDate(delivery, 1) ? '明天' : ''
  const calendar = Number(target.slice(5,7)) + '月' + Number(target.slice(8)) + '日，' + weekdayLabel(target)
  return (relative ? relative + '（' + calendar + '）' : heading) + text.slice(heading.length)
}

function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value + 'T00:00:00Z')) && offsetDate(value, 0) === value
}

function planResult(output) {
  const text = (typeof output === 'string' ? output : output?.text)?.trim()
  if (!text || text.length > MAX_PLAN_LENGTH) throw new Error('生成的计划为空或超出长度限制')
  const urls = [...new Set([...linkedUrls(text), ...(Array.isArray(output?.urls) ? output.urls : [])])]
    .filter(url => typeof url === 'string' && /^https?:\/\//i.test(url) && url.length <= 2048 && URL.canParse(url)).slice(0, HISTORY_SIZE)
  const brief = output?.briefVersion === 2 && typeof output?.brief === 'string' && output.brief.trim() && output.brief.length <= MAX_PLAN_LENGTH &&
    linkedUrls(output.brief).every(url=>urls.includes(url)) ? output.brief : ''
  const planTopic=cleanText(output?.planTopic,60)
  return { text, urls, ...(brief && {brief,briefVersion:2}),...(planTopic && {planTopic}) }
}

const weekday = date => new Date(date + 'T00:00:00Z').getUTCDay() || 7

function vpPauseDays(value) {
  if (!Array.isArray(value) || value.some(day => !Number.isInteger(day) || day < 1 || day > 7)) throw invalid('VP 活动日需为周一至周日。')
  return [...new Set(value)].sort((a,b) => a-b)
}

function slotPaused(plan, slot, date) {
  if (plan.paused) return true
  if (!plan.pausedVpWeekdays?.length) return false
  return plan.pausedVpWeekdays.includes(weekday(offsetDate(date,slot.dayOffset)))
}

// Edits limited to VP notification days retain the slots array so other
// deliveries and retries that already started can finish on their own schedule.
function slotRuns(plan, slot, date, moves) {
  if (!plan || plan.paused) return false
  const target = offsetDate(date,slot.dayOffset)
  const overrides = applicablePlanMoves(moves,planKey(plan.userId,plan.mode,plan.taskId),target)
  const movedHere = overrides.filter(move => move.date===target && calendarMatches(slot,offsetDate(move.sourceDate,-slot.dayOffset)))
  if (movedHere.some(move => move.kind!=='vp' || !plan.pausedVpWeekdays?.includes(weekday(move.sourceDate)))) return true
  const departures=overrides.filter(move=>move.sourceDate===target)
  if (departures.length) {
    const original=departures.find(move=>Array.isArray(move.sourceBlocks))?.sourceBlocks || []
    const remaining=remainingPlanBlocks(original,departures).filter(b=>b.kind!=='vp' || !plan.pausedVpWeekdays?.includes(weekday(target)))
    return remaining.length>0 && calendarMatches(slot,date)
  }
  return calendarMatches(slot,date) && !slotPaused(plan,slot,date)
}

function currentSlot(current, original, slot, date, moves) {
  return current?.slots === original.slots && slotRuns(current,slot,date,moves)
}

function firstDeliveryDate(slots, now) {
  const dates = slots.map(slot=>nextCalendarDate(slot,slot.time < now.time ? offsetDate(now.date,1) : now.date)).filter(Boolean)
  if (dates.length) return dates.sort()[0]
  throw invalid('没有可用的提醒日期。')
}

function linkedUrls(text) {
  return (text.match(/https?:\/\/[^\s<>"'）)，。！？、\])]+/gi) || []).filter(url => URL.canParse(url))
}

// Stable local translations for competition names. Unknown places retain
// their official spelling rather than trusting a guessed translation.
const contestCities = Object.entries({
  Beijing:'北京',Shanghai:'上海',Shenyang:'沈阳',Nanjing:'南京',Nanchang:'南昌',Chengdu:'成都',
  Hangzhou:'杭州',Harbin:'哈尔滨',Qingdao:'青岛',Jinan:'济南',Xian:'西安',"Xi'an":'西安',
  Kunming:'昆明',Wuhan:'武汉',Chongqing:'重庆',Changchun:'长春',Guilin:'桂林',Weihai:'威海',
  Jinhua:'金华',Hefei:'合肥',Xiamen:'厦门',Guangzhou:'广州',Shenzhen:'深圳',Zhengzhou:'郑州',
  Suzhou:'苏州',Ningbo:'宁波',Jiangsu:'江苏',Heilongjiang:'黑龙江',Tianjin:'天津',Qinhuangdao:'秦皇岛',
})
function compactTitle(title) {
  const family=title.match(/\b(ICPC|CCPC)\b/i)?.[1].toUpperCase()
  const city=contestCities.find(([en,zh])=>title.toLowerCase().includes(en.toLowerCase()) || title.includes(zh))?.[1]
  const kind=/invitational|邀请赛/i.test(title) ? '邀请赛' : /regional|区域赛/i.test(title) ? '区域赛' : ''
  if(family && city && kind) return [title.match(/\b20\d{2}\b/)?.[0],city,family,kind].filter(Boolean).join(' ')
  return title.replace(/\s*\((?:The )?\d+(?:st|nd|rd|th) Universal Cup[^)]*\)/i,'').trim()
}

const clockRange = /(?:[01]?\d|2[0-3])[:：][0-5]\d\s*[-–—~～到至]\s*(?:[01]?\d|2[0-3])[:：][0-5]\d/u
const duration = /(?:\d+(?:\s*[-–—~～到至]\s*\d+)?|半|[一两二三四五六七八九十]+)\s*(?:小时|分钟)/u
const noticeOrNextDay = /推送|提醒|通知|次日.{0,10}计划|明天.{0,10}计划|候选|不编造|标题明确|完成标准/u
const onlyUrl = s=>typeof s==='string' && /^https?:\/\/[^\s]+$/i.test(s) && URL.canParse(s)

function savedPresentation(text, day) {
  const links = [], prose=[]
  const lines=text.split(/\r?\n/).map(line=>line.trim()).filter(Boolean)
  let numbered=false
  for(let i=0;i<lines.length;i++){
    const line=lines[i], label=line.match(/^\[(\d+)\]\s*(.+)$/u)
    const titled=label || (line.length<=200 && !/[。！？]/u.test(line) && !onlyUrl(line))
    if((titled && onlyUrl(lines[i+1])) || onlyUrl(line)){
      const title=onlyUrl(line) ? '' : label?.[2] || line
      const urls=onlyUrl(line) ? [line] : []
      while(onlyUrl(lines[i+1])) urls.push(lines[++i])
      const url=urls.find(item=>!new URL(item).pathname.endsWith('/virtual')) || urls[0]
      const lead=prose.at(-1) || ''
      const backup=/^(?:备选|备用|如果|若|要是).{0,60}(?:[：:]|这场[。.]|这题[。.])$/u.test(lead)
      if(backup) prose.pop()
      if(label) numbered=true
      links.push({title:title || new URL(url).hostname,url,id:label?.[1],backup,condition:backup?lead:''})
      continue
    }
    const plain=line.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gu,(original,title,url)=>{
      if(!URL.canParse(url)) return original
      links.push({title,url})
      return title
    })
    prose.push(plain)
  }
  const body=prose.join('\n')
  // Newly generated mobile plans already have dated headings and clean link
  // blocks. Their long English source labels do not count as prose.
  if(!numbered && body.replace(/https?:\/\/\S+/g,'').length<=240) return null
  const sourceText=body.replace(/https?:\/\/[^\s<>]+/g,'').trim()
  const clauses=sourceText.split(/[。！？；;\n]/u).map(s=>s.trim()).filter(Boolean)
  const active=clauses.filter(s=>!noticeOrNextDay.test(s))
  const chosen=links.filter((item,i)=>links.findIndex(x=>x.url===item.url)===i)
  const backup=chosen.find(item=>item.backup || (item.id && new RegExp('(?:备选|备用)\\s*\\['+item.id+'\\]').test(body)))
  const primary=chosen.find(item=>item.id && new RegExp('(?:主选|首选)\\s*\\['+item.id+'\\]').test(body))
  const practiceOnly=/不(?:打|补打|安排|做|跑)\s*VP|(?:没有|不排)\s*VP/i.test(active[0] || '')
  const vp=!practiceOnly && (chosen.some(s=>/\/gym\/\d+\/?$/.test(new URL(s.url).pathname)) ||
    active.some(s=>/(?:进行|打|完成|安排|模拟|做满|固定安排走).{0,10}VP|VP\s*日/i.test(s)))
  const main=primary || chosen.find(s=>s!==backup) || chosen[0]
  const alternate=(backup!==main && backup) || chosen.find(s=>s!==main)
  const sources=vp ? [main,alternate].filter(Boolean) : chosen
  const conditionText=sourceText+' '+(alternate?.condition || '')
  const backupCondition=/主(?:场|选).{0,8}(?:进不去|无法进入|无法参赛|打不开|不能进入)/u.test(conditionText) ? '主场进不去时' :
    /(?:如果|若|如|要是).{0,18}(?:看过|练过|做过)|(?:已经|已)(?:看过|练过)主(?:场|选)/u.test(conditionText) ? '主场已练过时' : ''
  const ranges=active.filter(s=>clockRange.test(s))
  const core=ranges.find(s=>vp && /VP|虚拟赛|模拟赛/i.test(s) && !/若|如果|无法|不能|备用|备选/.test(s)) ||
    ranges.find(s=>!/若|如果|无法|不能|休息|汇总|备选/.test(s))
  const time=core?.match(clockRange)?.[0] || (!vp && active.find(s=>duration.test(s) && /补题|复盘|练习|训练/.test(s))?.match(duration)?.[0]) || ''
  const calendar=Number(day.slice(5,7))+'月'+Number(day.slice(8))+'日（'+weekdayLabel(day)+'）'
  const heading=calendar+(time?' '+time:'')+(vp?'，打场 VP。':'，'+(/补题/.test(sourceText)?'补题。':'训练安排。'))
  return {heading,sources,sourceText,active,vp,backupCondition}
}

function validTrainingSummary(message,evidence,page) {
  if(typeof message!=='string' || !message.trim() || [...message].length>105 ||
    /https?:|\[\d+\]|\d[:：]\d|推送|提醒|通知|今天|今日|今早|今晚|昨天|昨日|明天|明日|次日|后天|候选|来源|操作流程|开场白|主选|备选|主场|换场|[\r\n]/i.test(message)) return false
  if(!Array.isArray(evidence) || !evidence.length || evidence.length>12 ||
    evidence.some(s=>typeof s!=='string' || !s.trim() || !page.sourceText.includes(s))) return false
  const numeric=s=>s.replace(/[零一两二三四五六七八九十]+(?=\s*(?:道|题|个|分|时|场))/gu,x=>String(chineseNumber(x)))
  if (page.vp && /(?:\d|[两二三四五六七八九十])\s*(?:小时|分钟|道|条|场)|断点|首次提交时间/.test(message)) return false
  const numbers=new Set(numeric(evidence.join(' ')).match(/\d+/g)||[])
  if((numeric(message).match(/\d+/g)||[]).some(n=>!numbers.has(n))) return false
  return page.vp ? !/不(?:打|做|排)\s*VP|换一场新|改打/i.test(message) : true
}

// The editor sees the stored plan only. Date, primary time and source links
// always come from the record. Secondary timings stay in the full version.
export async function compactSavedTraining(ai,text,day){
  const page=savedPresentation(text,day)
  if(!page) return text
  let message=''
  try{
    const secondary=/若.*投入|如果.*连续|硬凑|断点|补足|未过题不足|至少补过|首次提交时间|几道题|条可复用|次日/u
    const facts=page.active.flatMap(line=>line.split(/[，,]/u)).map(s=>s.trim())
      .filter(s=>s && s.length<=140 && !(page.vp && secondary.test(s)) && !/\[\d+\]|标题明确|候选|不编造|\d{4}\s*(?:ICPC|CCPC)/i.test(s)).slice(0,32)
    const tool={type:'function',function:{name:'training_summary',description:'保存对原训练安排的简短自然表述',parameters:{
      type:'object',additionalProperties:false,properties:{message:{type:'string'},evidence:{type:'array',items:{type:'integer',minimum:1}}},required:['message','evidence'],
    }}}
    const raw=await ai.complete([
      {role:'system',content:'你是用户的 QQ 训练助理。用 training_summary 工具写一段今天的训练建议，约45至80个汉字，像平时说话。根据原计划简短地交代怎么打或怎么练、做完后关注什么。不改安排。标题、日期、时间、主备选、条件和来源已有专门的栏位，正文不要再写。只给一个本场重点和一句赛后重点。不写逐步流程、计时统计、保底题数或临时缩短赛程，不写明日提醒。evidence 填支持此回复的原文片段序号，从1开始。'},
      {role:'user',content:JSON.stringify({heading:page.heading,facts:facts.map((s,i)=>[i+1,s])})},
    ],{label:'整理已保存的训练短版',tools:[tool],maxTokens:3200,timeoutMs:30000,maxRetries:1})
    const value=Array.isArray(raw) ? raw.find(c=>c.function?.name==='training_summary')?.function?.arguments : raw
    const result=JSON.parse(value.trim().replace(/^```(?:json)?\s*|\s*```$/gi,''))
    const evidence=result.evidence?.map(item=>Number.isInteger(item)?facts[item-1]:item)
    if(validTrainingSummary(result.message,evidence,page)) message=result.message.trim()
  }catch{}
  if(!message){
    // The fallback contains only actual actions from this plan. Never append
    // rejected secondary time ranges or the next day's notification.
    const clauses=page.active.flatMap(line=>line.replace(/^.*?具体安排[：:]/u,'').split(/[，,]/u))
      .map(s=>s.trim()).filter(s=>s && s.length<=72 && !clockRange.test(s) && !/\[\d+\]|\d[:：]\d/.test(s))
    if(page.vp){
      const rules=clauses.find(s=>/按正式赛规则|不看题解|先(?:通读|读完|浏览)/u.test(s))
      const opening=clauses.find(s=>/先(?:通读|读完|浏览)/u.test(s))
      const review=/补题|补过/u.test(page.sourceText) && /复盘/u.test(page.sourceText) ? '赛后把没做出来的题补一补，复盘时记下卡在哪里' :
        clauses.find(s=>/赛后|整理.{0,6}卡点|记录.{0,5}(?:错|失误)/u.test(s))
      message=[...new Set([rules,opening,review].filter(Boolean))].join('。')
    }else{
      const conditional=page.active.find(s=>/^(?:如果|若|要是).{1,70}$/u.test(s))
      const alternative=page.active.find(s=>/^否则.{1,65}$/u.test(s))
      message=conditional ? [conditional,alternative].filter(Boolean).join('；') :
        clauses.find(s=>/补题|复盘|练习|整理|完成|继续/.test(s)) || ''
    }
    if(message) message+='。'
  }
  const labels=page.sources.map((source,i)=>{
    const role=page.vp && page.sources.length>1 ? (i===0?'主选':'备选'+(page.backupCondition?'（'+page.backupCondition+'）':'')) : ''
    return (role?role+'：':'')+compactTitle(source.title)+'\n'+source.url
  })
  return [page.heading,message,...labels].filter(Boolean).join('\n\n')
}

export class TrainingPlanService {
  constructor(config, adapter, logger, options = {}) {
    this.config = config
    this.adapter = adapter
    this.logger = logger
    this.file = options.file || path.join(DATA_DIR, 'training-plans.json')
    this.clock = options.clock || Date.now
    this.generate = options.generate
    this.review = options.review
    this.draftTask = options.draftTask
    this.compact = options.compact
    this.presenting = new WeakMap()
    this.plans = new Map()
    this.deliveries = new Map()
    this.dated = new Map()
    this.activityMoves = []
    this.selectingActivity = Promise.resolve()
    this.inFlight = new Map()
    this.generating = 0
    this.retries = new Map()
    this.pendingSave = Promise.resolve()
    this.timer = null
    this.ticking = false
    this.pacer = new SendPacer(config, logger, TOPIC)
  }

  async init({start = true} = {}) {
    const saved = await readJson(this.file, {})
    const indexedRecords = new Map()
    for (const plan of Array.isArray(saved?.plans) ? saved.plans : []) {
      if (!isQQOpenId(plan?.userId)) continue
      try {
        const settings = trainingPlanInput(plan)
        const indexed = indexTaskRecord(plan)
        if (indexed !== plan) indexedRecords.set(plan,indexed)
        this.plans.set(planKey(plan.userId, settings.mode, plan.taskId), { ...indexed, ...settings,
          ...(settings.mode === 'training' && {pausedVpWeekdays:vpPauseDays(plan.pausedVpWeekdays ?? [])}) })
      } catch { this.logger.warn(TOPIC, '已跳过无法读取的计划') }
    }
    for (const [key, delivery] of Object.entries(saved?.deliveries || {})) {
      if (!isQQOpenId(key.split(':')[0]) || typeof delivery?.date !== 'string' || !Array.isArray(delivery.urls)) continue
      const plan = this.plans.get(key)
      // Older records had one daily dispatch. Carry its slot forward on upgrade.
      const slots = delivery.slots ?? (plan ? [slotKey(plan.slots[0])] : ['*'])
      const { briefs, ...rest } = delivery
      if (!usesDatedPlan(plan || {mode:key.split(':')[1] || 'training'})) {
        this.deliveries.set(key, { ...delivery, slots })
        continue
      }
      this.deliveries.set(key, { ...rest, slots })
      for (const [day, text] of Object.entries(briefs || {})) {
        if (validDate(day) && typeof text === 'string' && text.trim() && text.length <= MAX_PLAN_LENGTH) this.dated.set(key + '/' + day, planResult(text))
      }
    }
    for (const [key, record] of Object.entries(saved?.dated || {})) {
      const [scope, day] = key.split('/')
      const [id, mode = 'training'] = scope.split(':')
      if (isQQOpenId(id) && MODES.has(mode) && validDate(day) && typeof record?.text === 'string' && record.text.trim() && record.text.length <= MAX_PLAN_LENGTH) this.dated.set(key, planResult(record))
    }
    this.activityMoves = (Array.isArray(saved?.activityMoves) ? saved.activityMoves : []).filter(move =>
      isQQOpenId(move?.userId) && typeof move.scope==='string' && move.scope.split(':')[0]===move.userId &&
      validDate(move.sourceDate) && validDate(move.date) && Number.isFinite(minuteOf(move.start)) &&
      minuteOf(move.end)-minuteOf(move.start)===move.durationMinutes && move.durationMinutes>0)
    for (const entry of Array.isArray(saved?.retries) ? saved.retries : []) {
      const plan = this.plans.get(entry?.key)
      if (!validDate(entry?.date)) continue
      const slot = plan?.slots.find(s => slotKey(s) === entry.stamp && slotRuns(plan,s,entry.date,this.activityMoves))
      if (!slot || !Number.isFinite(entry.at)) continue
      this.retries.set(`${entry.key}/${entry.date}/${entry.stamp}`, {...entry, plan, slot})
    }
    this.prune(this.dated,this.activityMoves)
    if (indexedRecords.size) {
      // Preserve all older records and delivery receipts when adding retrieval metadata.
      await writeJson(this.file,{...saved,plans:saved.plans.map(plan=>indexedRecords.get(plan) || plan)})
    }
    if (start) {
      this.reschedule()
      await this.tick()
    }
  }

  reschedule() {
    clearInterval(this.timer)
    const seconds = Math.max(1, Number(this.config.value.trainingPlans?.checkIntervalSeconds) || 15)
    this.timer = setInterval(() => this.tick().catch(() => this.logger.warn(TOPIC, '检查定时计划失败')), seconds * 1000)
    this.timer.unref()
  }

  get(userId, mode = 'training', taskId) { return structuredClone(this.plans.get(planKey(userId, mode, taskId)) ?? null) }
  list() { return structuredClone([...this.plans.values()]) }
  savedVPPlans(userId) {
    if (!isQQOpenId(userId)) return []
    const results = []
    for (const [key, record] of this.dated) {
      const [scope, targetDate] = key.split('/')
      const [owner, mode = 'training', taskId] = scope.split(':')
      if (owner === userId && mode === 'training' && linkedUrls(record.text).some(url =>
        /^https?:\/\/(?:www\.)?(?:codeforces\.com\/(?:gym|contest)\/\d+|(?:qoj\.ac|contest\.ucup\.ac)\/contest\/\d+)\/?(?:virtual\/?)?$/i.test(url))) {
        const delivery = this.deliveries.get(scope)
        const move=this.activityMoves.find(item=>item.kind==='vp' && item.scope===scope && item.sourceDate===targetDate)
        const actualDate=move?.date || targetDate
        let lastDeliveredAt = 0
        if (delivery?.lastDeliveredTargetDate) {
          if (delivery.lastDeliveredTargetDate === actualDate || delivery.lastDeliveredTargetDate === targetDate) lastDeliveredAt = delivery.lastDeliveredAt
        } else if (validDate(delivery?.date)) {
          for (const stamp of delivery.slots) {
            const match = /^([01]\d:[0-5]\d|2[0-3]:[0-5]\d)\/([01])$/.exec(stamp)
            if (match && [actualDate,targetDate].includes(offsetDate(delivery.date, Number(match[2])))) {
              lastDeliveredAt = Math.max(lastDeliveredAt, Date.parse(delivery.date + 'T' + match[1] + ':00+08:00'))
            }
          }
        }
        results.push({targetDate:actualDate, ...(taskId && {taskId}), text:move ? moveSummary({...move,references:move.references?.length?move.references:record.urls}) : record.brief || record.text, ...(lastDeliveredAt && {lastDeliveredAt})})
      }
    }
    return results.sort((a,b) => b.targetDate.localeCompare(a.targetDate))
  }
  activitiesOn(userId, date, agenda = {}) {
    if (!isQQOpenId(userId) || !validDate(date) || !this.privateAllowed(userId)) return []
    if (!Object.hasOwn(agenda,'reminderService') && !Object.hasOwn(agenda,'reminders') &&
      this.config.value.reminders?.enabled && this.reminderService?.allowed(userId)) agenda={...agenda,reminderService:this.reminderService}
    return planActivityRows(this,userId,date,agenda)
  }

  async courseConflicts(userId, changed, agenda = {}) {
    if (!isQQOpenId(userId) || !validDate(changed?.date) || !this.privateAllowed(userId)) return []
    const load = () => typeof agenda==='function' ? agenda() : agenda
    // A saved weekly activity may have an afternoon preference but no fixed start.
    // Resolve that day's real plan before treating it as an occupied interval.
    for (const [scope,plan] of this.plans) {
      if(this.config.value.trainingPlans?.enabled===false || plan.userId!==userId || plan.mode!=='training' || plan.paused || plan.startDate>changed.date ||
         plan.pausedVpWeekdays?.includes(weekday(changed.date)) || plan.activityRule || this.dated.has(scope+'/'+changed.date) ||
         applicablePlanMoves(this.activityMoves,scope,changed.date).length) continue
      const activity = plan.target.split(/[，,。；;\n]/u).find(clause=>/vp|虚拟赛/i.test(clause) && !/提醒|推送|不打|暂停/u.test(clause))
      if(!activity || !explicitActivityDays(activity)?.includes(weekday(changed.date))) continue
      // If the source cannot be verified, let the caller distinguish unknown availability.
      await this.resolvePlan(plan,{targetDate:changed.date,date:shanghaiDate(new Date(this.clock()))},{detailed:true})
    }
    return this.activitiesOn(userId,changed.date,load()).filter(a=>overlaps(a,changed))
  }

  unspecifiedBusy(userId,date) {
    const busy=[]
    if (this.config.value.trainingPlans?.enabled===false) return busy
    for(const [scope,plan] of this.plans) {
      if(plan.userId!==userId || plan.paused || !['training','general'].includes(plan.mode) || plan.startDate>date ||
        this.dated.has(scope+'/'+date) || plan.activityRule || applicablePlanMoves(this.activityMoves,scope,date).length) continue
      for(const clause of plan.target.split(/[，,。；;\n]/u)) {
        if(/提醒|通知|推送|不打|取消/u.test(clause) || !explicitActivityDays(clause)?.includes(weekday(date))) continue
        if(/vp|虚拟赛/i.test(clause) && plan.pausedVpWeekdays?.includes(weekday(date))) continue
        const band=clause.match(/上午|早上|下午|晚上|傍晚/u)?.[0]
        if(band) busy.push({date,start:band==='下午'?'12:00':/晚上|傍晚/.test(band)?'18:00':'00:00',
          end:band==='下午'?'18:00':/晚上|傍晚/.test(band)?'23:59':'12:00'})
      }
    }
    return busy
  }

  suggestActivityMoves(userId, activity, agenda = {}) {
    if (!validDate(activity?.date) || !Number.isInteger(activity.durationMinutes)) return []
    if (typeof agenda==='function') agenda=agenda()
    const source=this.activitiesOn(userId,activity.date,agenda).find(a=>sameActivity(a,activity))
    if (!source || source.version!==activity.version || Date.parse(source.date+'T'+source.end+':00+08:00')<=this.clock()) return []
    return slotChoices(source,date=>this.occupiedDuringMove(userId,source,date,agenda),this.clock())
  }

  occupiedDuringMove(userId,source,date,agenda) {
    return [
      ...campusBusy(agenda,date),
      ...this.unspecifiedBusy(userId,date),
      ...this.activitiesOn(userId,date,agenda).filter(a=>!sameActivity(a,source))
        .map(a=>a.kind==='vp' && source.kind==='vp' ? {date,start:'00:00',end:'23:59'} : a),
    ]
  }

  moveActivity(userId, activity, choice, agenda) {
    const save=()=>this.confirmActivityMove(userId,activity,choice,agenda)
    const pending=this.selectingActivity.then(save,save)
    this.selectingActivity=pending
    return pending
  }

  async confirmActivityMove(userId, activity, choice, agenda) {
    if (!isQQOpenId(userId) || !this.privateAllowed(userId) || typeof agenda!=='function') throw staleActivity()
    const validate = () => {
      const current=agenda()
      const source=this.activitiesOn(userId,activity.date,current).find(a=>sameActivity(a,activity))
      const now=this.clock()
      if (!source || source.version!==activity.version || Date.parse(source.date+'T'+source.end+':00+08:00')<=now ||
        !slotStillFree(source,choice,date=>this.occupiedDuringMove(userId,source,date,current),now)) throw staleActivity()
      return source
    }
    if(activity.scope.startsWith('reminder:')){
      const reminders=agenda().reminderService
      if (!reminders || reminders.allowed?.(userId)===false) throw staleActivity()
      return reminders.moveActivityOccurrence(userId,choice,validate,this.clock())
    }
    return this.commit((plans,_deliveries,dated,moves)=>{
      const original=validate()
      const index=moves.findIndex(m=>m.scope===original.scope && m.sourceDate===original.sourceDate && (m.blockId || 'legacy')===original.blockId)
      const siblings=moves.filter(m=>m.scope===original.scope && m.sourceDate===original.sourceDate)
      // Keep one immutable snapshot per source day, including across a second move.
      const snapshot=siblings.find(m=>m.sourceBlocks)
      const sourceBlocks=original.blockId!=='legacy' && (!snapshot || snapshot===moves[index]) ?
        originalPlanBlocks(plans.get(original.scope),dated.get(original.scope+'/'+original.sourceDate),original.sourceDate,siblings) : null
      const move = {userId,scope:original.scope,sourceDate:original.sourceDate,blockId:original.blockId,
        date:choice.date,start:choice.start,end:choice.end,kind:original.kind,title:original.title,...(original.detail && {detail:original.detail}),
        durationMinutes:original.durationMinutes,weekdays:original.weekdays || [],references:original.references || [],...(sourceBlocks && {sourceBlocks})}
      if(index===-1) moves.push(move)
      else moves[index]=move
      return structuredClone(move)
    })
  }

  *pendingTimes(plan, firstDate, lastDate) {
    if (plan.paused) return
    const key = planKey(plan.userId, plan.mode, plan.taskId)
    const last = this.deliveries.get(key)
    const created = Number.isFinite(Date.parse(plan.createdAt)) ? shanghaiTime(new Date(plan.createdAt)) : null
    const first = plan.startDate > firstDate ? plan.startDate : firstDate
    for (let date = first; date <= lastDate; date = offsetDate(date, 1)) {
      for (const slot of plan.slots) {
        if (!slotRuns(plan,slot,date,this.activityMoves) || (created?.date === date && slot.time < created.time)) continue
        if (slotHandled(last,date,slotKey(slot))) continue
        yield new Date(date + 'T' + slot.time + ':00+08:00').toISOString()
      }
    }
  }
  nextDue(plan, now = this.clock()) {
    const today = shanghaiDate(new Date(now))
    const first = plan.startDate > today ? plan.startDate : today
    if (plan.paused) return null
    const last = this.deliveries.get(planKey(plan.userId,plan.mode,plan.taskId))
    const created = shanghaiTime(new Date(plan.createdAt || now))
    const times = []
    for (const slot of plan.slots) {
      const allowed = plan.pausedVpWeekdays?.length ? [1,2,3,4,5,6,7].filter(d=>
        !plan.pausedVpWeekdays.includes((d-1+slot.dayOffset)%7+1)) : undefined
      const skipFirst = slotHandled(last,first,slotKey(slot)) || (created.date === first && slot.time < created.time)
      const earliest = skipFirst ? offsetDate(first,1) : first
      const scope = planKey(plan.userId,plan.mode,plan.taskId)
      for(const move of this.activityMoves) if(move.scope===scope) {
        const movedDate = offsetDate(move.date,-slot.dayOffset)
        if(movedDate>=earliest && slotRuns(plan,slot,movedDate,this.activityMoves)) times.push(new Date(movedDate+'T'+slot.time+':00+08:00').toISOString())
      }
      let date = nextCalendarDate(slot,earliest,allowed)
      while(date && !slotRuns(plan,slot,date,this.activityMoves)) date = nextCalendarDate(slot,offsetDate(date,1),allowed)
      if (date) times.push(new Date(date+'T'+slot.time+':00+08:00').toISOString())
    }
    return times.sort()[0] || null
  }

  commit(change) {
    const pending = this.pendingSave.catch(() => {}).then(async () => {
      const plans = new Map(this.plans)
      const deliveries = new Map(this.deliveries)
      const dated = new Map(this.dated)
      const moves = [...this.activityMoves]
      const result = change(plans, deliveries, dated, moves)
      if (!result) return null
      this.prune(dated,moves)
      const retries = [...this.retries.values()].filter(r => currentSlot(plans.get(r.key),r.plan,r.slot,r.date,moves) && Number.isFinite(r.at))
        .map(({key,stamp,date,at}) => ({key,stamp,date,at}))
      await writeJson(this.file, { plans: [...plans.values()], deliveries: Object.fromEntries(deliveries), dated: Object.fromEntries(dated), activityMoves:moves, retries })
      this.plans = plans
      this.deliveries = deliveries
      this.dated = dated
      this.activityMoves = moves
      for (const [id, retry] of this.retries) {
        const current = plans.get(retry.key)
        if (!currentSlot(current,retry.plan,retry.slot,retry.date,moves)) this.retries.delete(id)
        else retry.plan = current
      }
      return result
    })
    this.pendingSave = pending
    return pending
  }

  prune(dated,moves) {
    const today = shanghaiDate(new Date(this.clock()))
    const earliest = offsetDate(today, -PLAN_HISTORY_DAYS)
    const latest = offsetDate(today, PLAN_HORIZON_DAYS)
    for (const key of dated.keys()) {
      const day = key.split('/')[1]
      if (day < earliest || day > latest) dated.delete(key)
    }
    for (let i=moves.length-1;i>=0;i--) {
      if (moves[i].sourceDate<earliest && moves[i].date<earliest) moves.splice(i,1)
    }
  }

  clearFuture(dated, scope) {
    const today = shanghaiDate(new Date(this.clock()))
    for (const records of [dated, this.inFlight]) {
      for (const key of records.keys()) if (key.startsWith(scope + '/') && key.split('/')[1] >= today) records.delete(key)
    }
  }

  async invalidate(userId, mode = 'training') {
    if (!isQQOpenId(userId) || !MODES.has(mode)) throw invalid('无效的计划身份或类别。')
    return this.commit((plans, _deliveries, dated) => {
      this.clearFuture(dated, planKey(userId, mode))
      for (const [key, plan] of plans) if (plan.taskId && plan.userId === userId && plan.mode === mode) this.clearFuture(dated, key)
      return true
    })
  }

  movedText(scope, date) {
    const reminderMoves=scope.includes(':general:preview-') ? reminderPlanMoves(this.reminderService,scope.split(':')[0]) : []
    const moves = applicablePlanMoves([...this.activityMoves,...reminderMoves],scope,date)
    if (!moves.length) return null
    const departures=moves.filter(m=>m.sourceDate===date)
    const plan=this.plans.get(scope)
    const today = moves.filter(m=>m.date===date && (m.kind!=='vp' || !plan?.pausedVpWeekdays?.includes(weekday(m.sourceDate))))
    const messages = today.map(move=>{
      const original=this.dated.get(scope+'/'+move.sourceDate)
      return moveSummary({...move,references:move.references?.length ? move.references : move.kind==='vp' ? original?.urls : []})
    })
    const record=this.dated.get(scope+'/'+date)
    const original=originalPlanBlocks(plan,record,date,moves)
    const remaining=remainingPlanBlocks(original,departures)
      .filter(block=>block.kind!=='vp' || !plan?.pausedVpWeekdays?.includes(weekday(date)))
    // Keep the full untouched destination body. On a partially edited date only
    // the remaining blocks belong to its original schedule.
    let retained=departures.length ? '' : record?.brief || record?.text || ''
    const shown=activityRulesFor(retained)
    for(const block of remaining.filter(b=>!shown.some(c=>c.start===b.start && c.end===b.end))) {
      const entry=[block.start+'–'+block.end+' '+(block.detail || block.title),...(block.references || [])].join('\n')
      retained+=(retained?'\n':'')+entry
    }
    if (retained) messages.push('原有安排：'+retained)
    if (!messages.length) for (const move of departures.filter(m=>m.date!==date)) {
      messages.push(move.title+'已改到 '+move.date+' '+move.start+'–'+move.end+'。')
    }
    return messages.join('\n\n') || null
  }

  async resolvePlan(plan, context, options = {}) {
    await this.pendingSave.catch(()=>{})
    const scope=datedScope(plan)
    const booked=usesDatedPlan(plan) && this.movedText(scope,context.targetDate)
    if(booked && this.privateAllowed(plan.userId)) {
      const move=this.activityMoves.find(m=>m.scope===scope && m.date===context.targetDate && m.kind==='vp')
      if (move && !options.existingOnly && !move.references?.length && !this.dated.get(scope+'/'+move.sourceDate) && this.generate) {
        const original=this.plans.get(scope) || plan
        await this.resolveFullPlan(original,{...context,targetDate:move.sourceDate},{})
      }
      const message=this.movedText(scope,context.targetDate)
      if (!message) throw staleActivity()
      if(options.onTrigger) await this.reviewCached(plan,context,message)
      return message
    }
    const full = await this.resolveFullPlan(plan, context, options)
    const changed=usesDatedPlan(plan) && this.movedText(scope,context.targetDate)
    if (changed) return changed
    if (full === null || options.detailed || (plan.mode && plan.mode !== 'training')) return full
    const key = planKey(plan.userId, 'training', plan.taskId) + '/' + context.targetDate
    const saved = this.dated.get(key)
    if (saved?.text !== full) throw new Error('当日计划已变更，请重新查看。')
    return this.displayPlan(key,saved,context.targetDate)
  }

  async displayPlan(key, record, day) {
    if (record.brief || !this.compact || !savedPresentation(record.text,day)) return record.brief || record.text
    const existing = this.presenting.get(record)
    if (existing) return existing
    const pending=Promise.resolve().then(async ()=>{
      const brief=await this.compact(record.text,day)
      if (!brief || typeof brief!=='string' || brief.length>MAX_PLAN_LENGTH || linkedUrls(brief).some(url=>!record.urls.includes(url))) throw new Error('训练短版与原计划不一致')
      await this.commit((_plans,_deliveries,dated)=>{
        if (dated.get(key)!==record) throw new Error('当日计划已变更，请重新查看。')
        dated.set(key,{...record,brief,briefVersion:2})
        return true
      })
      return brief
    }).finally(()=>this.presenting.delete(record))
    this.presenting.set(record,pending)
    return pending
  }

  async resolveFullPlan(plan, context, { refresh = false, onTrigger = false, existingOnly = false } = {}) {
    const { userId, mode = 'training' } = plan
    const { targetDate } = context
    const today = shanghaiDate(new Date(this.clock()))
    if (!isQQOpenId(userId) || !MODES.has(mode) || !validDate(targetDate) ||
        targetDate < offsetDate(today, -PLAN_HISTORY_DAYS) || targetDate > offsetDate(today, PLAN_HORIZON_DAYS)) throw invalid('无效的计划身份、类别或目标日期。')
    if (!this.privateAllowed(userId)) throw new Error('缺少私聊权限')
    if (!usesDatedPlan(plan)) return existingOnly ? null : planResult(await this.generate(plan, context)).text
    const scope = datedScope(plan)
    const key = scope + '/' + targetDate
    await this.pendingSave.catch(() => {})
    const snapshot = this.dated.get(key)
    const last = this.deliveries.get(scope)
    const ownUrls = new Set(snapshot?.urls || [])
    const previousDate = offsetDate(targetDate,-1)
    const previousTraining = this.dated.get(scope + '/' + previousDate)
    const run = {
      ...context, previous: snapshot?.text || '',
      ...(previousTraining && {previousTraining:{date:previousDate, text:previousTraining.text.slice(0,1800)}}),
      excludeUrls: [...new Set([...(last?.urls || []), ...(context.excludeUrls || [])])].filter(url => !ownUrls.has(url)),
    }
    const running = this.inFlight.get(key)
    if (running) {
      if (refresh && !running.refresh && !running.replacement) {
        running.replacement = running.promise.then(() => this.resolveFullPlan(plan, context, { refresh: true }))
      }
      const text = await (running.replacement || running.promise)
      if (onTrigger) await this.reviewCached(plan, run, text)
      return text
    }
    if (snapshot && !refresh) {
      this.logger.info(TOPIC, `沿用已保存的训练计划 target=${targetDate}`)
      if (onTrigger) await this.reviewCached(plan, run, snapshot.text)
      return snapshot.text
    }
    if (existingOnly) return null
    if (this.generating >= 32) throw new Error('正在制定的计划较多，请稍后再试。')
    const task = { refresh }
    this.generating++
    task.promise = Promise.resolve().then(async () => {
      const result = planResult(await this.generate(structuredClone(plan), run))
      if (mode==='general' && (plan.planTopic || plan.previewTopic)) result.planTopic=cleanText(plan.planTopic || plan.previewTopic,60)
      await this.commit((_plans, _deliveries, dated) => {
        if (!this.privateAllowed(userId)) throw new Error('缺少私聊权限')
        if (this.inFlight.get(key) !== task) throw new Error('计划规则已变更，请重新查询。')
        dated.set(key, result)
        return true
      })
      this.logger.info(TOPIC, `${refresh ? '已重新安排' : '已首次保存'}训练计划 target=${targetDate}`)
      return result.text
    }).finally(() => {
      this.generating--
      if (this.inFlight.get(key) === task) this.inFlight.delete(key)
    })
    this.inFlight.set(key, task)
    return task.promise
  }

  async reviewCached(plan, context, text) {
    if (!this.review) throw new Error('定时任务尚未配置 AI 复核。')
    await this.review(structuredClone(plan), { ...context, previous: text })
  }

  async start(userId, input, { append = false, taskId } = {}) {
    if (!isQQOpenId(userId)) throw invalid('请在 QQ 官方机器人私聊中设置计划。')
    if (this.config.value.trainingPlans?.enabled === false) throw invalid('定时计划功能尚未开启。')
    const settings = trainingPlanInput(input)
    const now = new Date(this.clock())
    if (taskId) return this.edit(userId, settings.mode, taskId, settings)
    const baseKey = planKey(userId,settings.mode)
    const previous = append ? null : this.plans.get(baseKey)
    const plan = await prepareTaskRecord({ ...taskInstructionFields(previous), userId, ...settings, ...(settings.mode === 'training' && {pausedVpWeekdays:[]}),
      createdAt: now.toISOString(), startDate: firstDeliveryDate(settings.slots, shanghaiTime(now)) }, previous,this.draftTask)
    const saved = await this.commit((plans, deliveries, dated) => {
      let key = planKey(userId, settings.mode)
      if (append && plans.has(key)) {
        plan.taskId = randomUUID()
        key = planKey(userId, settings.mode, plan.taskId)
      }
      if (!append && plans.get(key) !== previous) throw Object.assign(new Error('这项定时任务已发生变化，请重新查看。'),{status:409})
      if (plans.has(key)) return this.applyEdit(plans, deliveries, dated, key, trainingPlanInput(plan))
      this.clearFuture(dated, key)
      plans.set(key, plan)
      const last = deliveries.get(key)
      if (last?.briefs) deliveries.set(key, { ...last, briefs: {} })
      return plan
    })
    return structuredClone(saved)
  }

  async edit(userId, mode = 'training', taskId, input, {matches, moved = [], paused, pausedVpWeekdays} = {}) {
    const key = planKey(userId, mode, taskId)
    const previous = this.plans.get(key)
    if (!previous || (matches && !matches(previous))) throw Object.assign(new Error('这项定时任务已发生变化，请重新查看。'),{status:409})
    const sameTarget=input.target===previous.target
    const previousFields=sameTarget && mode==='general' ? {datedPlan:previous.datedPlan,planTopic:previous.planTopic,weatherCity:previous.weatherCity} : {}
    const candidate = trainingPlanInput({...taskInstructionFields(previous),...previousFields,...input,mode})
    const settings = trainingPlanInput(await prepareTaskRecord(candidate,previous,this.draftTask))
    if (pausedVpWeekdays !== undefined && mode !== 'training') throw invalid('只有周期训练计划可以按 VP 活动日暂停提醒。')
    const newVpDays = pausedVpWeekdays === undefined ? undefined : vpPauseDays(pausedVpWeekdays)
    const saved = await this.commit((plans, deliveries, dated) =>
      this.applyEdit(plans, deliveries, dated, key, settings, {matches:current=>current===previous && (!matches || matches(current)), moved, paused, newVpDays}))
    return structuredClone(saved)
  }

  applyEdit(plans, deliveries, dated, key, settings, {matches, moved = [], paused, newVpDays} = {}) {
    const previous = plans.get(key)
    if (!previous || (matches && !matches(previous))) throw Object.assign(new Error('这项定时任务已发生变化，请重新查看。'),{status:409})
    const nextPaused = paused ?? Boolean(previous.paused)
    const sameSchedule = nextPaused === Boolean(previous.paused) && JSON.stringify(trainingPlanInput(previous)) === JSON.stringify(settings)
    if (sameSchedule && (newVpDays === undefined || JSON.stringify(newVpDays) === JSON.stringify(previous.pausedVpWeekdays || []))) return previous
    const clock = shanghaiTime(new Date(this.clock()))
    const plan = indexTaskRecord({...previous,...settings,updatedAt:new Date(this.clock()).toISOString()})
    if (!settings.activityRule) delete plan.activityRule
    if (!settings.planTopic) delete plan.planTopic
    if (!settings.weatherCity) delete plan.weatherCity
    if (sameSchedule) plan.slots = previous.slots
    if (paused != null) plan.paused = paused
    if (newVpDays !== undefined) plan.pausedVpWeekdays = newVpDays
    const last = deliveries.get(key)
    const sameDay = last?.date === clock.date
    const skipped = new Set(sameDay ? last.skippedSlots : [])
    const oldSlots = new Set(previous.slots.filter(s=>calendarMatches(s,clock.date)).map(slotKey))
    for (const slot of settings.slots) {
      if (slot.time >= clock.time || !calendarMatches(slot,clock.date) || slotPaused(plan,slot,clock.date)) continue
      const stamp = slotKey(slot)
      if (slotHandled(last,clock.date,stamp)) continue
      if (slotPaused(previous,slot,clock.date) || !oldSlots.has(stamp)) skipped.add(stamp)
    }
    for (const [oldSlot,newSlot] of moved) {
      if (slotHandled(last,clock.date,slotKey(oldSlot)) && calendarMatches(oldSlot,clock.date) && calendarMatches(newSlot,clock.date)) skipped.add(slotKey(newSlot))
    }
    if (previous.target !== settings.target || previous.platform !== settings.platform || previous.difficulty !== settings.difficulty || previous.prompt !== settings.prompt) {
      this.clearFuture(dated,key)
      if (last?.briefs) deliveries.set(key,{...last,briefs:{}})
    }
    if (skipped.size) deliveries.set(key,{...deliveries.get(key),date:clock.date,slots:sameDay ? last.slots : [],skippedSlots:[...skipped],urls:last?.urls || []})
    if (!sameSchedule && previous.startDate > clock.date) plan.startDate = firstDeliveryDate(settings.slots,clock)
    plans.set(key,plan)
    return plan
  }

  async stop(userId, mode = 'training', taskId, {matches} = {}) {
    const key = planKey(userId, mode, taskId)
    return this.commit((plans, deliveries, dated, moves) => {
      const plan = plans.get(key)
      if (!plan) return null
      if (matches && !matches(plan)) throw Object.assign(new Error('这项定时任务已发生变化，请重新查看。'),{status:409})
      this.clearFuture(dated, key)
      plans.delete(key)
      for(let i=moves.length-1;i>=0;i--) if(moves[i].scope===key) moves.splice(i,1)
      const last = deliveries.get(key)
      if (last?.date === shanghaiDate(new Date(this.clock()))) deliveries.set(key, { date: last.date, slots: last.slots, skippedSlots:last.skippedSlots, urls: [] })
      else deliveries.delete(key)
      return structuredClone(plan)
    })
  }

  privateAllowed(userId) {
    const bot = this.config.value.bot || {}
    const allowList = textToList(bot.privateAllowUsers)
    return bot.enabled !== false && bot.privateEnabled !== false && (!allowList.length || allowList.some(entry => extractQQ(entry) === userId))
  }

  canSend(userId) {
    if (!this.privateAllowed(userId) || this.config.value.trainingPlans?.enabled === false || this.adapter.canSendActive === false) return false
    const targets = this.adapter.knownTargets?.().private
    return !targets || targets.some(({ id }) => id === userId)
  }

  async dispatch(key, plan, slot, date, clock) {
    if (!currentSlot(this.plans.get(key),plan,slot,date,this.activityMoves)) return
    const last = this.deliveries.get(key)
    const stamp = slotKey(slot)
    if (slotHandled(last,date,stamp)) return
    const retryKey = `${key}/${date}/${stamp}`
    const retry = this.retries.get(retryKey)
    if (retry?.plan === plan && retry.at > clock()) return
    const targetDate = offsetDate(date, slot.dayOffset)
    const previous = last?.briefs?.[targetDate] ?? ''
    const previousUrls = new Set(linkedUrls(previous))
    const excludeUrls = (last?.urls || []).filter(url => !previousUrls.has(url))
    let sent = false
    let stage = '编写任务提示词'
    try {
      if (this.draftTask && !plan.prompt) {
        const indexed = await prepareTaskRecord(plan,plan,this.draftTask,{hydrate:true})
        const saved = await this.commit(plans=>{
          if (!currentSlot(plans.get(key),plan,slot,date,this.activityMoves)) return null
          const current = {...plans.get(key),...taskInstructionFields(indexed),taskIndexKey:indexed.taskIndexKey,taskEmbedding:indexed.taskEmbedding}
          plans.set(key,current)
          return current
        })
        if (!saved) return
        plan = saved
      }
      stage = '准备当日计划'
      const deliveryDate = shanghaiDate(new Date(clock()))
      const context = { slot: structuredClone(slot), date: deliveryDate, scheduledDate:date, targetDate, previous, excludeUrls }
      const fixed = usesDatedPlan(plan) || Boolean(this.movedText(key,targetDate))
      const datedKey = key + '/' + targetDate
      const generated = fixed ? null : planResult(await this.generate(structuredClone(plan), context))
      let text = fixed ? await this.resolvePlan(plan, context, { onTrigger: true }) : generated.text
      await this.pacer.run(async () => {
        if (fixed) {
          await this.pendingSave.catch(() => {})
          const pending = this.inFlight.get(datedKey)
          if (pending) await pending.promise
          const current = this.dated.get(datedKey)
          text = this.movedText(key,targetDate) || (current && (plan.mode==='training' ? await this.displayPlan(datedKey,current,targetDate) : current.text))
          if (!slotRuns(this.plans.get(key),slot,date,this.activityMoves)) return
        }
        text = this.movedText(key,targetDate) || text
        if (!text) throw new Error('当日计划已失效')
        if (!currentSlot(this.plans.get(key),plan,slot,date,this.activityMoves) || slotHandled(this.deliveries.get(key),date,stamp) || !this.canSend(plan.userId)) return
        if (shanghaiDate(new Date(clock())) !== deliveryDate) throw new Error('生成期间已跨日，重新核对送达日期。')
        stage = '发送 QQ 私聊'
        await this.adapter.sendPrivate(plan.userId, fixed ? trainingMessageForDate(text,targetDate,deliveryDate) : text)
        sent = true
      })
      if (!sent) return
      this.retries.delete(retryKey)
      await this.commit((plans, deliveries) => {
        const current = deliveries.get(key)
        if (current?.date > date) return true // Late retries preserve all newer delivered slots.
        const slots = current?.date === date ? current.slots : []
        const record = { date, slots: [...new Set([...slots, stamp])], urls: [] }
        if (current?.date === date && current.skippedSlots) record.skippedSlots = current.skippedSlots
        if (plans.get(key)?.slots === plan.slots) {
          const urls = fixed ? this.dated.get(datedKey)?.urls || linkedUrls(text) : generated.urls
          record.urls = [...new Set([...(current?.urls || []), ...urls])].slice(-HISTORY_SIZE)
          if (fixed) {
            record.lastDeliveredTargetDate = targetDate
            record.lastDeliveredAt = clock()
          } else {
            record.briefs = Object.fromEntries(Object.entries(current?.briefs || {}).filter(([day]) => day >= date))
            record.briefs[targetDate] = text
          }
        }
        deliveries.set(key, record)
        return true
      })
      this.logger.info(TOPIC, `计划已发送 mode=${plan.mode} date=${date} time=${slot.time} target=${targetDate}`)
    } catch {
      const seconds = Math.max(60, Number(this.config.value.trainingPlans?.retryIntervalSeconds) || 300)
      const current = this.plans.get(key)
      if (!currentSlot(current,plan,slot,date,this.activityMoves)) return
      this.retries.set(retryKey, { key, plan:current, slot, stamp, date, at: sent ? Infinity : clock() + seconds * 1000 })
      if (!sent) await this.commit(() => true)
      this.logger.warn(TOPIC, sent ? '消息已发送，保存送达状态失败' : `${stage}失败，${seconds} 秒后重试 date=${date} time=${slot.time}`)
    }
  }

  async tick(nowValue) {
    if (this.ticking) return
    this.ticking = true
    const clock = nowValue === undefined ? this.clock : () => Number(nowValue)
    try {
      const today = shanghaiTime(new Date(clock()))
      for (const [id, retry] of [...this.retries]) {
        if (this.plans.get(retry.key) !== retry.plan || (retry.date < today.date && !Number.isFinite(retry.at))) this.retries.delete(id)
        else if (retry.date < today.date && retry.at <= clock() && this.canSend(retry.plan.userId)) {
          await this.dispatch(retry.key, retry.plan, retry.slot, retry.date, clock)
        }
      }
      for (const [key, plan] of [...this.plans]) {
        if (plan.paused || today.date < plan.startDate || !this.canSend(plan.userId)) continue
        const created = plan.createdAt && shanghaiTime(new Date(plan.createdAt))
        for (const slot of plan.slots) {
          if (this.plans.get(key) !== plan) break
          const latest = shanghaiTime(new Date(clock()))
          if (latest.date !== today.date) break
          if (latest.time < slot.time || !slotRuns(plan,slot,today.date,this.activityMoves)) continue
          if (created?.date === today.date && created.time > slot.time) continue
          await this.dispatch(key, plan, slot, today.date, clock)
        }
      }
      if ([...this.deliveries].some(([key, delivery]) => !this.plans.has(key) && delivery.date < today.date)) {
        await this.commit((plans, deliveries) => {
          for (const [key, delivery] of deliveries) if (!plans.has(key) && delivery.date < today.date) deliveries.delete(key)
          return true
        })
      }
    } finally { this.ticking = false }
  }
}
