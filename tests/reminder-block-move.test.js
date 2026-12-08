import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ReminderService } from '../src/reminders.js'
import { TrainingPlanService } from '../src/training-plans.js'

const owner='AC'.repeat(16)
const wednesday='2096-12-05'
const nextWeek='2096-12-12'
const at=(date,time)=>Date.parse(date+'T'+time+':00+08:00')
const content='09:00–11:00 考研数学错题；14:00–16:00 考研英语阅读'
const course={date:wednesday,start_time:'14:00',end_time:'16:00'}

async function fixture(t,weekly,options={}) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'reminder-block-'))
  t.after(()=>fs.rm(dir,{recursive:true,force:true}))
  let time=at(wednesday,'07:00')
  const cfg={value:{bot:{enabled:true,privateEnabled:true,privateAllowUsers:[owner]},reminders:{enabled:true,maxPerUser:30,checkIntervalSeconds:60,retryIntervalSeconds:30},trainingPlans:{enabled:true},humanDelay:{enabled:false}}}
  const sent=[]
  const adapter={sendPrivate:async(_user,text)=>sent.push(text)}
  const logger={info(){},warn(){}}
  const make=()=>new ReminderService(cfg,adapter,logger,{file:path.join(dir,'reminders.json'),compose:async({content})=>content})
  let reminders=make()
  const plans=new TrainingPlanService(cfg,adapter,logger,{clock:()=>time,file:path.join(dir,'plans.json')})
  const agenda=()=>({courses:[course],exams:[],reminderService:reminders})
  const original=await reminders.add({user_id:owner},{
    dueAt:new Date(options.dueAt || at(wednesday,'08:00')),content:options.content || content,
    ...(weekly && {recurrence:{kind:'weekly',weekdays:[3],hour:8,minute:0}}),
  },{job:options.job})
  const rows=day=>plans.activitiesOn(owner,day,agenda())
  return {sent,plans,rows,agenda,original,reminders:()=>reminders,setTime(value){time=value},
    async reload(){reminders=make(); await reminders.init(); clearInterval(reminders.timer)},
    async moveAfternoon(){
      const conflict=await plans.courseConflicts(owner,{date:wednesday,start:'14:00',end:'16:00'},agenda)
      assert.equal(conflict.length,1)
      assert.match(conflict[0].title,/英语阅读/)
      assert.equal(conflict[0].noticeLeadMinutes,360)
      const chosen=plans.suggestActivityMoves(owner,conflict[0],agenda)[1]
      assert.ok(chosen && chosen.date!==wednesday)
      const moved=await plans.moveActivity(owner,conflict[0],chosen,agenda)
      const english=reminders.taskFor(owner,moved.scope.slice('reminder:'.length))
      const scheduled=at(chosen.date,chosen.start)-6*3600000
      assert.equal(Date.parse(english.dueAt),scheduled)
      assert.match(english.content,/英语阅读/)
      assert.doesNotMatch(english.content,/数学|14:00–16:00.*14:00–16:00/)
      await assert.rejects(plans.moveActivity(owner,conflict[0],chosen,agenda),/变化|空档/)
      return {chosen,scheduled}
    },
  }
}

for (const weekly of [false,true]) {
  test((weekly?'周期':'单次')+'提醒只移动选中的英语时段，数学保留在原提醒，重启后按两个时刻各送一次',async t=>{
    const f=await fixture(t,weekly)
    const {chosen,scheduled}=await f.moveAfternoon()
    await f.reload()
    const remaining=f.rows(wednesday)
    assert.equal(remaining.length,1)
    assert.deepEqual([remaining[0].start,remaining[0].end],['09:00','11:00'])
    assert.match(remaining[0].title,/数学错题/)
    assert.equal(remaining[0].originScope,'reminder:'+f.original.id)
    const moved=f.rows(chosen.date).find(r=>r.originDate===wednesday && r.blockId==='14:00/16:00')
    assert.ok(moved)
    assert.equal(moved.start,chosen.start)
    f.setTime(at(wednesday,'08:00'))
    await f.reminders().tick(at(wednesday,'08:00'))
    assert.equal(f.sent.length,1)
    assert.match(f.sent[0],/数学错题/)
    assert.doesNotMatch(f.sent[0],/英语阅读/)
    f.setTime(scheduled)
    await f.reminders().tick(scheduled)
    await f.reminders().tick(scheduled+1000)
    assert.equal(f.sent.length,2)
    assert.match(f.sent[1],/英语阅读/)
    assert.doesNotMatch(f.sent[1],/数学错题/)
    assert.equal(f.rows(nextWeek).length, weekly ? 2 : 0)
  })
}

test('晨间多段提醒已送达后移动下午英语：投递证据保留，上午数学不重发，新时刻提醒英语',async t=>{
  const f=await fixture(t,true)
  f.setTime(at(wednesday,'08:30'))
  await f.reminders().tick(at(wednesday,'08:00'))
  assert.equal(f.sent.length,1)
  assert.match(f.sent[0],/数学.*英语/)
  await f.reload()
  const {chosen,scheduled}=await f.moveAfternoon()
  await f.reload()
  const active=f.rows(wednesday)
  assert.equal(active.length,1)
  assert.equal(active[0].activityDelivered,true)
  assert.match(active[0].title,/数学错题/)
  const [history]=f.reminders().deliveryHistoryFor(owner,at(wednesday,'09:00'))
  assert.match(history.text,/数学.*英语/)
  await f.reminders().tick(at(wednesday,'10:00'))
  assert.equal(f.sent.length,1)
  const moved=f.rows(chosen.date).filter(r=>r.originDate===wednesday)
  assert.equal(moved.length,1)
  f.setTime(scheduled)
  await f.reminders().tick(scheduled)
  assert.equal(f.sent.length,2)
  assert.match(f.sent[1],/英语阅读/)
  assert.doesNotMatch(f.sent[1],/数学错题/)
  assert.equal(f.rows(nextWeek).length,2)
})

test('剩余段仍可改期，两个当次提醒各自有稳定身份、正文与送达时刻',async t=>{
  const f=await fixture(t,true)
  const first=await f.moveAfternoon()
  const [math]=f.rows(wednesday)
  const next=f.plans.suggestActivityMoves(owner,math,f.agenda)[0]
  assert.ok(next)
  await f.plans.moveActivity(owner,math,next,f.agenda)
  await f.reload()
  const scheduled=f.reminders().list(owner).filter(task=>task.originDate===wednesday)
  assert.equal(scheduled.length,2)
  assert.deepEqual(new Set(scheduled.map(task=>task.originScope)),new Set(['reminder:'+f.original.id]))
  assert.deepEqual(scheduled.map(t=>t.confirmedActivity.blockId).sort(),['09:00/11:00','14:00/16:00'])
  const movedMath=scheduled.find(row=>row.confirmedActivity.blockId==='09:00/11:00')
  assert.equal(Date.parse(movedMath.dueAt),at(next.date,next.start)-3600000)
  assert.match(movedMath.content,/数学/)
  assert.doesNotMatch(movedMath.content,/英语/)
  const movedEnglish=scheduled.find(row=>row.confirmedActivity.blockId==='14:00/16:00')
  assert.equal(Date.parse(movedEnglish.dueAt),first.scheduled)
})

test('同主题单次 AI 委托按改期段复核，不能复用当日旧的合并正文',async()=>{
  const {JiangysBot}=await import('../src/bot.js')
  const english='2096-12-06 16:00–18:00 英语阅读'
  const ai={complete:async messages=>{
    assert.equal(JSON.parse(messages.at(-1).content).saved,english)
    return 'send_saved_plan'
  }}
  const message=await JiangysBot.prototype.runReminderJob.call({
    ai,trainingPlans:{resolvePlan(){throw Error('复用了旧缓存')}},
  },{job:{mode:'general',datedPlan:true,planTopic:'考研',target:english,targetDate:'2096-12-06'},dueAt:new Date(at('2096-12-06','10:00')).toISOString(),
    originScope:'reminder:source',confirmedActivity:{start:'16:00',end:'18:00'},content:english,userId:owner},at('2096-12-06','10:00'))
  assert.equal(message,english)
})

test('当次个人委托与同主题的逐日查询共享已确认的分段变更，保留来源和每段说明',async t=>{
  const detailed='09:00–11:00 考研数学错题，重做数列例题；14:00–16:00 考研英语阅读，精读第四单元'
  const f=await fixture(t,false,{content:detailed,job:{mode:'general',datedPlan:true,planTopic:'考研',target:detailed}})
  const {chosen}=await f.moveAfternoon()
  await f.reload()
  const [overlay]=f.reminders().datedActivityMoves(owner)
  assert.equal(overlay.topic,'考研')
  assert.equal(overlay.sourceDate,wednesday)
  assert.deepEqual([overlay.date,overlay.start,overlay.end],[chosen.date,chosen.start,chosen.end])
  assert.equal(overlay.blockId,'14:00/16:00')
  assert.match(overlay.detail,/精读第四单元/)
  assert.match(overlay.sourceBlocks.find(b=>b.blockId==='09:00/11:00').detail,/数列例题/)
  assert.match(f.reminders().list(owner).find(t=>t.confirmedActivity.blockId==='09:00/11:00').content,/重做数列例题/)
  assert.deepEqual(f.reminders().datedActivityMoves('01'.repeat(16)),[])
})

test('提前多天发过的活动保留到结束，24条普通聊天回执不能挤掉仍待开始的英语',async t=>{
  const sentOn='2096-12-01'
  const originalDue=at(sentOn,'08:00')
  const f=await fixture(t,false,{dueAt:originalDue,content:wednesday+' 09:00–11:00 考研数学；14:00–16:00 考研英语'})
  f.setTime(originalDue)
  await f.reminders().tick(originalDue)
  const later=originalDue+3600000
  for (let i=0;i<25;i++) await f.reminders().add({user_id:owner},{dueAt:new Date(later),content:'带物品'+i})
  await f.reminders().tick(later)
  const now=at(wednesday,'07:00')
  f.setTime(now)
  assert.equal(f.reminders().deliveryHistoryFor(owner,now).length,0)
  await f.reload()
  const [math,english]=f.rows(wednesday)
  assert.match(math.title,/数学/)
  assert.match(english.title,/英语/)
  const choice=f.plans.suggestActivityMoves(owner,english,f.agenda)[0]
  assert.ok(choice)
  await f.plans.moveActivity(owner,english,choice,f.agenda)
  await f.reload()
  assert.deepEqual(f.rows(wednesday).map(r=>r.start),['09:00'])
  assert.equal(f.rows(choice.date).filter(r=>r.originDate===wednesday).length,1)
  f.setTime(at(wednesday,'12:00'))
  assert.equal(f.rows(wednesday).length,0)
  assert.equal(f.reminders().activityTasks(owner,at(wednesday,'12:00')).filter(r=>r.id===f.original.id).length,0)
})

test('发送原提醒的 API 调用进行中拒绝旧改期，收到回执后可重新选择，原文只投递一次',async t=>{
  const f=await fixture(t,true)
  let notifyStarted,finishSend
  const started=new Promise(resolve=>{notifyStarted=resolve})
  const sendFinished=new Promise(resolve=>{finishSend=resolve})
  f.reminders().onebot.sendPrivate=async(_user,message)=>{notifyStarted();await sendFinished;f.sent.push(message)}
  const [source]=await f.plans.courseConflicts(owner,{date:wednesday,start:'14:00',end:'16:00'},f.agenda)
  const choice=f.plans.suggestActivityMoves(owner,source,f.agenda)[1]
  const sending=f.reminders().tick(at(wednesday,'08:00'))
  await started
  try {
    await assert.rejects(f.plans.moveActivity(owner,source,choice,f.agenda),/变化|空档/)
    assert.equal(f.reminders().list(owner).length,1)
  } finally {finishSend();await sending}
  f.setTime(at(wednesday,'08:05'))
  const {scheduled}=await f.moveAfternoon()
  await f.reminders().tick(scheduled)
  assert.equal(f.sent.length,2)
  assert.doesNotMatch(f.sent[1],/数学/)
})

test('分段改期写入失败不会留下半个提醒，用户可用原选择重试',async t=>{
  const f=await fixture(t,true)
  const [source]=await f.plans.courseConflicts(owner,{date:wednesday,start:'14:00',end:'16:00'},f.agenda)
  const choice=f.plans.suggestActivityMoves(owner,source,f.agenda)[1]
  const service=f.reminders(),save=service.save.bind(service)
  service.save=async()=>{throw Error('保存失败')}
  await assert.rejects(f.plans.moveActivity(owner,source,choice,f.agenda),/保存失败/)
  assert.deepEqual(service.list(owner),[f.original])
  assert.deepEqual(service.datedActivityMoves(owner),[])
  service.save=save
  await f.reload()
  await f.plans.moveActivity(owner,source,choice,f.agenda)
  assert.equal(f.reminders().list(owner).length,3)
  assert.deepEqual(f.rows(wednesday).map(row=>row.start),['09:00'])
})

test('一次委托含两个无年份日期的同钟点活动，调整前一天下午只移动英语',async t=>{
  const detailed='12月5日14:00–16:00考研英语；12月6日14:00–16:00考研政治'
  const dueAt=at('2096-12-01','08:00')
  const f=await fixture(t,false,{dueAt,content:detailed,job:{target:detailed,mode:'general',datedPlan:true,planTopic:'考研',targetDate:'2096-12-06'}})
  f.setTime(dueAt-3600000)
  const [english]=f.rows(wednesday)
  const [politics]=f.rows('2096-12-06')
  assert.match(english.title,/英语/)
  assert.match(politics.title,/政治/)
  const choice=f.plans.suggestActivityMoves(owner,english,f.agenda)[1]
  await f.plans.moveActivity(owner,english,choice,f.agenda)
  await f.reload()
  const residual=f.rows('2096-12-06').find(r=>r.title.includes('政治'))
  assert.ok(residual)
  assert.equal(residual.start,'14:00')
  assert.equal(residual.originDate,'2096-12-06')
  assert.match(f.reminders().taskFor(owner,residual.scope.slice('reminder:'.length)).content,/2096-12-06 14:00–16:00 考研政治/)
  const [projection]=f.reminders().datedActivityMoves(owner)
  assert.deepEqual(projection.sourceBlocks.map(b=>b.title),['考研英语'])
  assert.deepEqual(f.rows('2097-12-05'),[])
})

test('旧回执以北京时间补全年份，跨年多日同钟点的段分别保留到结束',async t=>{
  const dueAt=at('2096-12-30','07:00')
  const detailed='1月3日14:00–16:00考研英语；1月4日14:00–16:00考研政治'
  const f=await fixture(t,false,{dueAt,content:detailed})
  f.setTime(dueAt)
  await f.reminders().tick(dueAt)
  const file=f.reminders().file
  const data=JSON.parse(await fs.readFile(file,'utf8'))
  const saved=data.deliveryHistory[owner][0]
  assert.equal(saved.activityUntil,at('2097-01-04','16:00'))
  // Older snapshots could contain a deadline calculated without the year.
  saved.activityUntil=dueAt
  delete saved.activityUntilVersion
  await fs.writeFile(file,JSON.stringify(data))
  const now=at('2097-01-03','07:00')
  f.setTime(now)
  await f.reload()
  assert.equal(f.reminders().deliveryHistoryFor(owner,now).length,0)
  const [english]=f.rows('2097-01-03')
  assert.match(english.title,/英语/)
  const choice=f.plans.suggestActivityMoves(owner,english,f.agenda)[0]
  await f.plans.moveActivity(owner,english,choice,f.agenda)
  await f.reload()
  const [politics]=f.rows('2097-01-04')
  assert.equal(politics.title,'考研政治')
  assert.equal(politics.activityDelivered,true)
  assert.deepEqual(f.rows('2097-01-03'),[])
  f.setTime(at('2097-01-04','16:01'))
  assert.equal(f.reminders().activityTasks(owner,at('2097-01-04','16:01')).some(task=>task.id===f.original.id),false)
})
