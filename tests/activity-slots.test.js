import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {activityRuleFor, activityRulesFor, campusBusy, minuteOf, overlaps, reminderActivity, reminderRules, slotChoices} from '../src/activity-slots.js'
import {ReminderService} from '../src/reminders.js'
import {TrainingPlanService} from '../src/training-plans.js'
import {JiangysBot} from '../src/bot.js'
import {defaults} from '../src/config.js'

const user='AA'.repeat(16), other='BB'.repeat(16)
const day='2026-12-09' // Wednesday, Beijing
const ms=(date,time)=>Date.parse(date+'T'+time+':00+08:00')
const changed={date:day,start:'15:00',end:'17:00'}
const course={date:day,start_time:'15:00',end_time:'17:00'}
async function fixture(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'activity-move-'))
  t.after(()=>fs.rm(dir,{recursive:true,force:true}))
  let now=ms('2026-12-07','07:00')
  const sent=[],reviews=[]
  const adapter={sendPrivate:async(id,text)=>sent.push({id,text})}
  const cfg={value:{bot:{privateAllowUsers:[user,other]},reminders:{enabled:true,maxPerUser:20},trainingPlans:{enabled:true},humanDelay:{enabled:false}}}
  const logger={info(){},warn(){}}
  const plans=()=>new TrainingPlanService(cfg,adapter,logger,{clock:()=>now,file:path.join(dir,'plans.json'),
    generate:async(plan,context)=>context.targetDate+' 下午 14:00–19:00，打场 VP。\nhttps://qoj.ac/contest/42',
    review:async(plan,context)=>reviews.push(context.previous)})
  const reminders=new ReminderService(cfg,adapter,logger,{file:path.join(dir,'reminders.json')})
  const courses=[course]
  return {plans,reminders,sent,reviews,courses,agenda:()=>({courses,exams:[],reminderService:reminders}),setTime:(d,h)=>{now=ms(d,h)}}
}

test('活动时段与通知时刻分开，考研和模拟考试各自保留明确时长',()=>{
  assert.equal(activityRuleFor('每天09:00提醒我考研数学两小时'),null)
  assert.equal(activityRuleFor('周三下午安排考研模拟'),null)
  for(const target of ['每周三下午两点到四点做考研数学，每天9点提醒我','每周三下午两点开始考研数学，持续两小时，上午9点提醒我']) {
    assert.deepEqual(activityRuleFor(target),{kind:'activity',weekdays:[3],start:'14:00',end:'16:00',durationMinutes:120})
  }
  assert.equal(activityRuleFor('每周三14:00开始打VP，9:00提醒我').durationMinutes,300)
  assert.equal(activityRuleFor('每周三14:00开始复习，9:00提醒我'),null)
  assert.equal(activityRuleFor('12月9日（周三）下午 14:00–19:00（北京时间），建议打 1 场 VP（5 小时）。').kind,'vp')
})

test('日期查询只占用当日明确时段，跨年日期和学习材料中出现的日期按上下文区分',async t=>{
  const f=await fixture(t),s=f.plans()
  const plan=await s.start(user,{mode:'general',datedPlan:true,target:'制定我的考研复习计划',slots:[{time:'08:00'}]})
  const source='2026年12月31日 09:00–11:00数学；1月1日 14:00–16:00英语'
  s.generate=async()=>source
  for(const date of ['2026-12-31','2027-01-01']) await s.resolvePlan(plan,{targetDate:date})
  assert.deepEqual(s.activitiesOn(user,'2026-12-31').map(row=>row.start),['09:00'])
  assert.deepEqual(s.activitiesOn(user,'2027-01-01').map(row=>row.start),['14:00'])
  const wrongDay={date:'2026-12-31',start:'14:10',end:'14:30'}
  assert.deepEqual(await s.courseConflicts(user,wrongDay,f.agenda),[])
  s.generate=async()=> '09:00–11:00复盘上周五和2026-12-01的错题；2027-01-03 14:00–16:00英语'
  await s.resolvePlan(plan,{targetDate:'2027-01-02'})
  assert.deepEqual(s.activitiesOn(user,'2027-01-02').map(row=>[row.start,row.title]),[['09:00','复盘上周五和2026-12-01的错题']])
})

test('下午数字钟点的课程冲突和五小时VP候选均使用北京时间，独立钟点不继承前段的下午',async t=>{
  const f=await fixture(t),s=f.plans()
  await s.start(user,{mode:'general',target:'每周三下午2:30到4:30考研数学；周三10:00–11:00阅读',slots:[{time:'08:00'}]})
  const blocks=s.activitiesOn(user,day)
  assert.deepEqual(blocks.map(r=>[r.start,r.end]),[['14:30','16:30'],['10:00','11:00']])
  assert.equal((await s.courseConflicts(user,changed,f.agenda)).length,1)
  assert.deepEqual(await s.courseConflicts(user,{date:day,start:'02:30',end:'04:00'},f.agenda),[])
  const crossesNoon=activityRuleFor('上午11:00—下午1:00复习')
  assert.deepEqual([crossesNoon.start,crossesNoon.end],['11:00','13:00'])
  await s.start(user,{target:'每周三下午1:00–6:00打VP',slots:[{time:'09:30'}]})
  const activity=s.activitiesOn(user,day).find(r=>r.kind==='vp')
  assert.equal(activity.start,'13:00')
  const choices=s.suggestActivityMoves(user,activity,f.agenda)
  assert.ok(choices.length)
  assert.ok(choices.every(r=>minuteOf(r.end)-minuteOf(r.start)===300 && !blocks.some(b=>overlaps(r,b))))
})

test('一次通知中连续两天同名同钟点的活动各自可查询，跳过某日只影响该段',()=>{
  const tomorrow='2026-12-10'
  const task={id:'same-hour',dueAt:new Date(ms(day,'08:00')).toISOString(),job:{
    targetDate:day,target:'12月9日09:00–11:00数学；12月10日09:00–11:00数学',
  }}
  const [first,second]=reminderRules(task)
  const row=reminderActivity(task,day,first)
  assert.equal(reminderActivity(task,tomorrow,second).blockId,row.blockId)
  assert.equal(reminderActivity(task,day,second),null)
  assert.equal(reminderActivity(task,tomorrow,first),null)
  const scoped={...task,activitySkipped:[day+'@'+row.blockId]}
  assert.equal(reminderActivity(scoped,day),null)
  assert.equal(reminderActivity(scoped,tomorrow,second).originDate,tomorrow)
  assert.equal(reminderActivity({...task,activitySkipped:[row.blockId]},day),null)
  assert.equal(reminderActivity({...task,originDate:day,confirmedActivity:{...second,blockId:row.blockId,originDate:tomorrow}},tomorrow).originDate,tomorrow)
  const fallback={...task,job:{targetDate:day,target:'09:00–11:00数学'}}
  assert.ok(reminderActivity(fallback,day))
  assert.equal(reminderActivity(fallback,tomorrow),null)
  const early={...task,dueAt:new Date(ms('2026-12-01','08:00')).toISOString(),
    job:{targetDate:'2027-01-01',target:'12月31日09:00–11:00数学；1月1日09:00–11:00数学'}}
  assert.deepEqual(reminderRules(early).map(r=>r.date),['2026-12-31','2027-01-01'])
})

test('只提供完整时段，保留精确到分钟的边界，不把碎片拼接成5小时',()=>{
  const event={...changed,start:'14:00',end:'19:00',durationMinutes:300,kind:'vp'}
  const blocked=d=>[{date:d,start:'08:00',end:'13:42'},{date:d,start:'18:42',end:'22:00'}]
  const [first]=slotChoices(event,blocked,ms('2026-12-07','08:00'))
  assert.deepEqual(first,{date:day,start:'13:42',end:'18:42'})
  assert.deepEqual(slotChoices(event,d=>[...blocked(d),{date:d,start:'15:00',end:'15:01'}],ms('2026-12-07','08:00')),[])
  assert.deepEqual(campusBusy({exams:[{exam_time:day+' 14:00~16:30'}]},day),[{date:day,start:'14:00',end:'16:30'}])
})

test('已确定的VP仅挪一次，推送与查询共用新时段和比赛，重启、异用户及过期选择',async t=>{
  const f=await fixture(t),service=f.plans()
  const plan=await service.start(user,{target:'每周三 14:00–19:00 打VP',slots:[{time:'09:00',weekdays:[3],dayOffset:0}]})
  await service.resolvePlan(plan,{date:'2026-12-07',targetDate:day})
  const [activity]=await service.courseConflicts(user,changed,f.agenda)
  assert.equal(activity.kind,'vp')
  assert.deepEqual(await service.courseConflicts(other,changed,f.agenda),[])
  const options=service.suggestActivityMoves(user,activity,f.agenda)
  for(const o of options){assert.equal(minuteOf(o.end)-minuteOf(o.start),300);assert.equal(overlaps(o,changed),false)}
  const choice=options.find(o=>o.date!==day)
  assert.ok(choice)
  f.courses.push({date:choice.date,start_time:choice.start,end_time:choice.end})
  await assert.rejects(service.moveActivity(user,activity,choice,f.agenda),/空档/)
  f.courses.pop()
  await service.moveActivity(user,activity,choice,f.agenda)
  await assert.rejects(service.moveActivity(user,activity,choice,f.agenda),/变化/)
  const restored=f.plans()
  await restored.init({start:false})
  assert.equal(restored.activitiesOn(user,day,f.agenda()).length,0)
  assert.match(await restored.resolvePlan(plan,{targetDate:day}),new RegExp('已改到 '+choice.date))
  const message=await restored.resolvePlan(plan,{targetDate:choice.date})
  for(const token of [choice.date,choice.start,choice.end,'https://qoj.ac/contest/42'])assert.ok(message.includes(token))
  f.setTime(day,'09:00');await restored.tick()
  assert.equal(f.sent.length,0)
  assert.equal(restored.nextDue(plan),new Date(ms(choice.date,'09:00')).toISOString())
  f.setTime(choice.date,'09:00');await restored.tick()
  assert.deepEqual(f.sent,[{id:user,text:message}])
  assert.ok(f.reviews.includes(message))
  assert.equal(restored.activitiesOn(user,'2026-12-16',f.agenda())[0].start,'14:00')
})

test('周期考研备考计划按自身两小时时长排期，不影响其他日程',async t=>{
  const f=await fixture(t),s=f.plans()
  const plan=await s.start(user,{mode:'general',target:'每周三下午两点到四点做考研数学，早晨8点提醒',planText:'考研数学',slots:[{time:'08:00',weekdays:[3]}]})
  const [activity]=await s.courseConflicts(user,changed,f.agenda)
  assert.equal(activity.durationMinutes,120)
  const [choice]=s.suggestActivityMoves(user,activity,f.agenda)
  await s.moveActivity(user,activity,choice,f.agenda)
  assert.match(await s.resolvePlan(plan,{targetDate:choice.date}),/考研数学/)
  const rows=s.activitiesOn(user,choice.date,f.agenda())
  assert.ok(rows.some(r=>r.start===choice.start&&r.end===choice.end))
  assert.equal(s.activitiesOn(user,'2026-12-16',f.agenda())[0].start,'14:00')
})

test('仅移动星期三英语，可同日改期再跨日；原日数学、新日英语各推一次，重启及下周正常',async t=>{
  const f=await fixture(t),s=f.plans()
  const target='每周三 09:00–11:00 数学；14:00–16:00 英语'
  const plan=await s.start(user,{mode:'general',target,slots:[{time:'08:00',weekdays:[3]}]})
  const initial=s.activitiesOn(user,day,f.agenda())
  assert.equal(new Set(initial.map(block=>block.blockId)).size,2)
  const [english]=await s.courseConflicts(user,changed,f.agenda)
  let choice=s.suggestActivityMoves(user,english,f.agenda).find(o=>o.date===day)
  assert.ok(choice)
  assert.ok(!overlaps(choice,initial[0]))
  await s.moveActivity(user,english,choice,f.agenda)
  const moved=s.activitiesOn(user,day,f.agenda()).find(row=>row.blockId===english.blockId)
  assert.equal(moved.start,choice.start)
  const local=await s.resolvePlan(plan,{targetDate:day})
  assert.ok(local.includes('数学') && local.includes('英语'))
  assert.ok(!local.includes('14:00–16:00'))
  await assert.rejects(s.moveActivity(user,english,choice,f.agenda),/变化|空档/)
  choice=s.suggestActivityMoves(user,moved,f.agenda).find(o=>o.date!==day)
  await s.moveActivity(user,moved,choice,f.agenda)
  assert.equal(s.activityMoves.length,1)
  assert.equal(s.activityMoves[0].blockId,english.blockId)
  const restored=f.plans()
  await restored.init({start:false})
  const original=await restored.resolvePlan(plan,{targetDate:day})
  const destination=await restored.resolvePlan(plan,{targetDate:choice.date})
  assert.match(original,/09:00–11:00 数学/)
  assert.doesNotMatch(original,/英语/)
  assert.match(destination,/英语/)
  for(const term of [choice.start,choice.end]) assert.ok(destination.includes(term))
  assert.equal(restored.nextDue(plan),new Date(ms(day,'08:00')).toISOString())
  f.setTime(day,'08:00');await restored.tick();await restored.tick()
  assert.equal(restored.nextDue(plan),new Date(ms(choice.date,'08:00')).toISOString())
  f.setTime(choice.date,'08:00');await restored.tick();await restored.tick()
  assert.deepEqual(f.sent,[{id:user,text:original},{id:user,text:destination}])
  assert.deepEqual(restored.activitiesOn(user,'2026-12-16').filter(r=>r.sourceDate==='2026-12-16').map(r=>r.start),['09:00','14:00'])
})

test('同日两个活动分别挪走才停原通知；跨日候选过期不能写入',async t=>{
  const f=await fixture(t),s=f.plans()
  const plan=await s.start(user,{mode:'general',slots:[{time:'07:30',weekdays:[3]}],
    target:'每周三 09:00–11:00 读书；14:00–16:00 游泳'})
  const original=s.activitiesOn(user,day,f.agenda())
  for(const row of original) {
    const choice=s.suggestActivityMoves(user,row,f.agenda).find(o=>o.date!==day)
    await s.moveActivity(user,row,choice,f.agenda)
  }
  assert.equal(s.activitiesOn(user,day).length,0)
  assert.equal(s.activityMoves.length,2)
  assert.equal(s.activityMoves.filter(m=>m.sourceBlocks).length,1)
  f.setTime(day,'07:30');await s.tick()
  assert.equal(f.sent.length,0)
  assert.notEqual(s.nextDue(plan),new Date(ms(day,'07:30')).toISOString())
  const next=s.activitiesOn(user,s.activityMoves[0].date,f.agenda())[0]
  const expired=s.suggestActivityMoves(user,next,f.agenda)[0]
  f.setTime(next.date,next.end)
  assert.deepEqual(s.suggestActivityMoves(user,next,f.agenda),[])
  await assert.rejects(s.moveActivity(user,next,expired,f.agenda),/变化|空档/)
})

test('两个同钟点但不同名称的活动有独立标识，旧版整日迁移仍抑制原时段',async t=>{
  const f=await fixture(t),s=f.plans()
  await s.start(user,{mode:'general',slots:[{time:'07:30',weekdays:[3]}],
    target:'每周三 09:00–11:00 法语；09:00–11:00 德语'})
  const blocks=s.activitiesOn(user,day)
  assert.equal(new Set(blocks.map(b=>b.blockId)).size,2)
  const dest=s.suggestActivityMoves(user,blocks[1],f.agenda).find(o=>o.date!==day)
  await s.moveActivity(user,blocks[1],dest,f.agenda)
  assert.deepEqual(s.activitiesOn(user,day).map(b=>b.title),['法语'])
  const data=JSON.parse(await fs.readFile(s.file,'utf8'))
  delete data.activityMoves[0].blockId
  delete data.activityMoves[0].sourceBlocks
  await fs.writeFile(s.file,JSON.stringify(data))
  const restored=f.plans()
  await restored.init({start:false})
  assert.deepEqual(restored.activitiesOn(user,day),[])
  assert.ok(restored.activitiesOn(user,dest.date).some(row=>row.blockId==='legacy'))
})

test('单次考研任务和同主题的已生成预览只占一个时段，选中后源日与新日从提醒的事务读取',async t=>{
  const f=await fixture(t),s=f.plans()
  s.reminderService=f.reminders
  const title='考研',target='09:00–11:00 数学，复习数列错题；14:00–16:00 英语，精读第四单元'
  const plan={userId:user,mode:'general',target,datedPlan:true,planTopic:title,previewTopic:title}
  s.generate=async()=>target
  await s.resolvePlan(plan,{targetDate:day})
  const job={mode:'general',target,datedPlan:true,planTopic:title,targetDate:day}
  await f.reminders.add({user_id:user},{dueAt:new Date(ms(day,'08:30')),content:target},{job})
  const [original,...duplicates]=await s.courseConflicts(user,changed,f.agenda)
  assert.equal(duplicates.length,0)
  assert.match(original.scope,/^reminder:/)
  const dest=s.suggestActivityMoves(user,original,f.agenda).find(o=>o.date!==day)
  await s.moveActivity(user,original,dest,f.agenda)
  assert.equal(s.activityMoves.length,0)
  assert.equal(s.activitiesOn(user,day).length,1)
  assert.equal(s.activitiesOn(user,dest.date).length,1)
  const sourceMessage=await s.resolvePlan(plan,{targetDate:day})
  assert.match(sourceMessage,/复习数列错题/)
  assert.doesNotMatch(sourceMessage,/精读第四单元/)
  const destination=await s.resolvePlan(plan,{targetDate:dest.date})
  assert.match(destination,/精读第四单元/)
  assert.ok(destination.includes(dest.start+'–'+dest.end))
  s.config.value.trainingPlans.enabled=false
  assert.deepEqual((await s.courseConflicts(user,{date:dest.date,start:dest.start,end:dest.end},f.agenda)).map(r=>r.scope.split(':')[0]),['reminder'])
})

test('只剩一天有空时提供同一天互不重叠的完整时段，忽略相差一分钟的重复选项',()=>{
  const activity={date:day,start:'14:00',end:'16:00',durationMinutes:120}
  const bounds=d=>d===day ? [{date:d,start:'10:00',end:'12:01'},{date:d,start:'14:02',end:'18:00'}] :
    [{date:d,start:'08:00',end:'22:00'}]
  const choices=slotChoices(activity,bounds,ms('2026-12-07','08:00'))
  assert.equal(choices.length,3)
  assert.ok(choices.every(o=>o.date===day && !bounds(day).some(b=>overlaps(b,o))))
  for(let i=0;i<3;i++) assert.ok(choices.slice(i+1).every(o=>!overlaps(o,choices[i])))
})

test('考研同日两段复习都占用时间，五小时VP避开两段，各段可分别选择',async t=>{
  const f=await fixture(t),s=f.plans()
  const dest='2026-12-10'
  const vp=await s.start(user,{target:'每周三 14:00–19:00 打VP',slots:[{time:'09:00'}]})
  const revision='09:00–11:00数学；14:00–16:00英语'
  for(const sep of ['；','，',' ']) {
    assert.deepEqual(activityRulesFor(revision.replace('；',sep)).map(r=>r.start),['09:00','14:00'])
  }
  assert.deepEqual(activityRulesFor('09:00–11:00数学 14:00开始复习英语两小时').map(r=>[r.start,r.end]),[['09:00','11:00'],['14:00','16:00']])
  s.generate=async (_plan,{targetDate})=>targetDate===day ? '14:00–19:00 打 VP https://qoj.ac/contest/42' : revision
  for(const targetDate of [day,dest]) await s.resolvePlan(vp,{targetDate})
  const [activity]=await s.courseConflicts(user,changed,f.agenda)
  const [afternoon]=await s.courseConflicts(user,{date:dest,start:'15:00',end:'15:30'},f.agenda)
  assert.equal(afternoon.multipleBlocks,true)
  assert.ok(s.suggestActivityMoves(user,afternoon,f.agenda).length)
  const blocked=s.activitiesOn(user,dest,f.agenda())
  assert.deepEqual(blocked.map(r=>[r.start,r.end]),[['09:00','11:00'],['14:00','16:00']])
  const choice=s.suggestActivityMoves(user,activity,f.agenda).find(row=>row.date===dest)
  assert.ok(choice)
  assert.equal(minuteOf(choice.end)-minuteOf(choice.start),300)
  assert.ok(blocked.every(b=>!overlaps(choice,b)))
  await s.moveActivity(user,activity,choice,f.agenda)
  assert.ok((await s.resolvePlan(vp,{targetDate:dest})).includes(revision))
  const after=s.activitiesOn(user,dest,f.agenda())
  assert.equal(after.length,3)
  assert.equal(after.filter(r=>r.multipleBlocks).length,2)
  await f.reminders.add({user_id:user},{dueAt:new Date(ms(dest,'07:00')),content:revision})
  const tasks=s.activitiesOn(user,dest,f.agenda()).filter(r=>r.scope.startsWith('reminder:'))
  assert.deepEqual(tasks.map(r=>r.start),['09:00','14:00'])
  assert.ok(tasks.every(r=>r.multipleBlocks))
})

test('同一订阅已保存的次日复习与迁入的VP各自保留，目标日只推送一条',async t=>{
  const f=await fixture(t),s=f.plans()
  const plan=await s.start(user,{target:'每周三 14:00–19:00 打VP，其余日期复习考研数学',slots:[{time:'09:00'}]})
  const dest='2026-12-10'
  s.generate=async (_plan,{targetDate})=>targetDate===day ? '14:00–19:00 打 VP https://qoj.ac/contest/42' : '09:30–10:30 复习考研数学错题'
  for(const targetDate of [day,dest]) await s.resolvePlan(plan,{targetDate})
  const [source]=await s.courseConflicts(user,changed,f.agenda)
  const choice=s.suggestActivityMoves(user,source,f.agenda).find(row=>row.date===dest)
  assert.ok(choice)
  await s.moveActivity(user,source,choice,f.agenda)
  const baseline=s.activitiesOn(user,dest,f.agenda()).find(row=>row.sourceDate===dest)
  assert.equal(baseline.kind,'activity')
  assert.equal(baseline.durationMinutes,60)
  const combined=await s.resolvePlan(plan,{targetDate:dest})
  for(const term of ['考研数学错题','VP','https://qoj.ac/contest/42']) assert.ok(combined.includes(term))
  f.setTime(dest,'09:00');await s.tick()
  assert.deepEqual(f.sent,[{id:user,text:combined}])
})

test('周期普通提醒移动一次，保留提前量，原规则跳过该次，下周照常',async t=>{
  const f=await fixture(t),s=f.plans()
  const task=await f.reminders.add({user_id:user},{dueAt:new Date(ms(day,'13:30')),content:'14:00–16:00 考研数学',
    recurrence:{kind:'weekly',weekdays:[3],hour:13,minute:30}})
  await f.reminders.add({user_id:user},{dueAt:new Date(ms(day,'15:00')),content:'带水杯'})
  const events=await s.courseConflicts(user,changed,f.agenda)
  assert.equal(events.length,1)
  assert.equal(events[0].noticeLeadMinutes,30)
  const choice=s.suggestActivityMoves(user,events[0],f.agenda).find(c=>c.date!==day)
  const changedOnce=await s.moveActivity(user,events[0],choice,f.agenda)
  const records=f.reminders.list(user)
  const single=records.find(r=>'reminder:'+r.id===changedOnce.scope)
  assert.equal(single.dueAt,new Date(ms(choice.date,choice.start)-30*60000).toISOString())
  assert.equal(records.find(r=>r.id===task.id).dueAt,new Date(ms('2026-12-16','13:30')).toISOString())
  assert.equal(s.activitiesOn(user,day,f.agenda()).length,0)
  assert.equal(s.activitiesOn(user,choice.date,f.agenda())[0].start,choice.start)
})

test('QQ 私聊连续两问考研读同一份安排，健身是另一份，实时天气每次重新查',async t=>{
  const f=await fixture(t),s=f.plans(),messages=[]
  const cfg={value:structuredClone(defaults)}
  cfg.value.bot.privateAllowUsers=[user]
  const bot=new JiangysBot(cfg,{}, {},{info(){},warn(){}},{},null,{trainingPlans:s})
  let topic='考研', calls=0
  bot.ai={async complete(_messages,options){
    if (options.tools) return [{function:{name:'plan',arguments:'{}'}}]
    if (options.label==='理解自主计划') return JSON.stringify({action:'preview',mode:'general',datedPlan:topic!=='天气',currentIndex:0,planTopic:topic,dayOffset:1})
    throw Error('未预期的 AI 调用 '+options.label)
  }}
  bot.reply=async (_event,text)=>messages.push(text)
  s.generate=async ()=>topic+'安排 '+(++calls)
  const send=text=>bot.runConversationTools({qqOfficial:true,user_id:user,message_type:'private',sender:{},receivedAt:ms('2026-12-07','10:00')},text)
  await send('明天怎么安排考研复习？')
  await send('再说一下明天的考研安排')
  assert.deepEqual(messages,['考研安排 1','考研安排 1'])
  topic='健身';await send('也看看明天的健身计划')
  assert.equal(messages.at(-1),'健身安排 2')
  topic='天气';await send('查明天的天气');await send('查明天的天气')
  assert.deepEqual(messages.slice(-2),['天气安排 3','天气安排 4'])
})

test('已保存考研计划次日预告与当天提醒共用正文，到点由 AI 复核',async t=>{
  const f=await fixture(t),s=f.plans()
  const plan=await s.start(user,{mode:'general',target:'制定每天的考研复习计划',slots:[{time:'09:00'}]})
  let generated=0
  s.generate=async()=> '09:30–11:00 复习数学，方案 '+(++generated)
  const saved=await s.resolvePlan(plan,{date:'2026-12-07',targetDate:'2026-12-08'})
  const restored=f.plans()
  await restored.init({start:false})
  f.setTime('2026-12-08','09:00')
  await restored.tick()
  assert.deepEqual(f.sent,[{id:user,text:saved}])
  assert.equal(generated,1)
  assert.ok(f.reviews.includes(saved))
})
