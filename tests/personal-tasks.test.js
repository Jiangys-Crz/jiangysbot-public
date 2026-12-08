import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { PersonalTaskService, personalPlanId } from '../src/personal-tasks.js'
import { ReminderService } from '../src/reminders.js'
import { TrainingPlanService } from '../src/training-plans.js'

const owner='A'.repeat(32), other='B'.repeat(32)
const now=Date.parse('2026-12-02T07:00:00+08:00')
async function fixture(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'personal-tasks-'))
  t.after(()=>fs.rm(dir,{recursive:true,force:true}))
  const logger={info(){},warn(){}}
  const config={value:{reminders:{enabled:true,checkIntervalSeconds:3600,maxPerUser:20},bot:{},trainingPlans:{enabled:true}}}
  const adapter={canSendActive:false}
  const training=()=>new TrainingPlanService(config,adapter,logger,{clock:()=>now,file:path.join(dir,'plans.json'),
    generate:async p=>'当日计划 '+p.target})
  const plans=training()
  const reminders=new ReminderService(config,adapter,logger,{file:path.join(dir,'reminders.json')})
  return {reminders,plans,training,service:new PersonalTaskService(reminders,plans)}
}

test('同类周期任务各自保存当日计划和进度，重启后可分别管理',async t=>{
  const {reminders,plans,training,service}=await fixture(t)
  const legacy=await plans.start(owner,{time:'09:00',target:'旧区域赛训练'})
  const morning=await service.addPlan(owner,{time:'08:00',target:'进阶图论专题'})
  const second=await service.addPlan(owner,{time:'16:00',target:'省赛补题'})
  await service.addPlan(other,{time:'11:00',target:'另一用户的私有安排'})
  const rows=service.list(owner,now)
  assert.deepEqual(rows.map(r=>r.id),[personalPlanId(morning),'plan:training',personalPlanId(second)])
  const context={targetDate:'2026-12-02',date:'2026-12-02'}
  for (const plan of [legacy,morning,second]) assert.equal(await plans.resolvePlan(plan,context),'当日计划 '+plan.target)
  const restarted=training()
  await restarted.init()
  t.after(()=>clearInterval(restarted.timer))
  const manager=new PersonalTaskService(reminders,restarted)
  const saved=manager.list(owner,now).find(r=>r.id===personalPlanId(morning))
  assert.equal(restarted.get(owner,'training',morning.taskId).target,morning.target)
  await manager.update(owner,saved,{shiftMinutes:90},now)
  assert.equal(restarted.get(owner,'training',morning.taskId).time,'09:30')
  restarted.generate=()=>assert.fail('只改时间应保留按日期存档')
  for (const p of [legacy,morning,second]) assert.equal(await restarted.resolvePlan(p,context),'当日计划 '+p.target)
  const updated=manager.list(owner,now).find(r=>r.id===personalPlanId(morning))
  await assert.rejects(manager.remove(other,updated),e=>e.status===409)
  await manager.remove(owner,updated)
  assert.equal(restarted.get(owner,'training',morning.taskId),null)
  assert.equal(manager.list(owner,now).length,2)
  assert.equal(manager.list(other,now).length,1)
})
test('指定周三推迟仅移动该时段，同一快照的并发修改只能成功一次',async t=>{
  const {plans,service}=await fixture(t)
  const old=await service.addPlan(owner,{mode:'headlines',target:'资讯',slots:[{time:'08:00',weekdays:[1,3]},{time:'21:00',dayOffset:1}]})
  const [row]=service.list(owner,now)
  await assert.rejects(service.update(owner,row,{shiftMinutes:30},now),e=>e.status===400)
  await assert.rejects(service.update(owner,row,{slotWeekday:3,shiftMinutes:30},now),e=>e.status===400)
  const tries=await Promise.allSettled([30,60].map(n=>service.update(owner,row,{slotWeekday:3,slotTime:'08:00',shiftMinutes:n},now)))
  assert.equal(tries.filter(r=>r.status==='fulfilled').length,1)
  assert.equal(tries.find(r=>r.status==='rejected').reason.status,409)
  assert.deepEqual(plans.get(owner,'headlines').slots,[
    {time:'08:00',dayOffset:0,weekdays:[1]},{time:'08:30',dayOffset:0,weekdays:[3]},{time:'21:00',dayOffset:1}])
  assert.equal(plans.get(owner,'headlines').createdAt,old.createdAt)
})
test('一次、循环及 AI 委托列在一起，修改保留接收者、委托和截止信息',async t=>{
  const {reminders,service}=await fixture(t)
  const date=new Date('2026-12-02T08:00:00+08:00')
  await reminders.add({user_id:owner},{content:'带借书证',dueAt:date})
  const task=await reminders.add({user_id:owner},{content:'研究比赛',dueAt:date},
    {job:{mode:'research',target:'研究成都近期竞赛',targetDate:'2026-12-05'}})
  const weekly=await reminders.add({user_id:owner},{dueAt:date,content:'取快递',
    recurrence:{kind:'weekly',weekdays:[1,3],hour:8,minute:0,until:'2026-12-20T15:59:00.000Z'}})
  await service.addPlan(owner,{mode:'training',time:'18:00',target:'训练'})
  const all=service.list(owner,now)
  assert.equal(all.length,4)
  const research=all.find(r=>r.mode==='research')
  const revised=await service.update(owner,research,{shiftMinutes:30,content:'研究成都区域赛'},now)
  assert.equal(revised.dueAt,'2026-12-02T00:30:00.000Z')
  assert.deepEqual(reminders.taskFor(owner,task.id).job,{mode:'research',target:'研究成都区域赛',targetDate:'2026-12-05',dayOffset:0})
  await assert.rejects(service.remove(owner,research),e=>e.status===409)
  await service.update(owner,all.find(r=>r.id==='reminder:'+weekly.id),{time:'09:00'},now)
  assert.deepEqual(reminders.taskFor(owner,weekly.id).recurrence,{...weekly.recurrence,hour:9})
  await service.remove(owner,revised)
  assert.equal(service.list(owner,now).length,3)
})

test('可恢复的暂停持久化，循环跳过暂停期间的时段，过期单次需要指定新时间',async t=>{
  const {reminders,plans,training,service}=await fixture(t)
  const date=new Date('2026-12-02T08:00:00+08:00')
  await reminders.add({user_id:owner},{content:'带借书证',dueAt:date})
  await reminders.add({user_id:owner},{content:'晨报',dueAt:date,recurrence:{kind:'daily',hour:8,minute:0}})
  await service.addPlan(owner,{mode:'training',slots:[{time:'08:00'},{time:'21:00',dayOffset:1}],target:'区域赛'})
  for (const row of service.list(owner,now)) assert.equal((await service.update(owner,row,{paused:true},now)).dueAt,null)
  const end=Date.parse('2026-12-02T10:00:00+08:00')
  const restarted=training()
  await restarted.init()
  t.after(()=>clearInterval(restarted.timer))
  assert.equal(restarted.get(owner).paused,true)
  assert.ok(JSON.parse(await fs.readFile(reminders.file,'utf8')).every(r=>r.paused))
  plans.clock=()=>end
  const rows=service.list(owner,end)
  const once=rows.find(r=>r.title==='带借书证')
  await assert.rejects(service.update(owner,once,{paused:false},end),e=>e.status===400)
  assert.ok(service.list(owner,end).find(r=>r.id===once.id).paused)
  const future=await service.update(owner,once,{paused:false,dueAt:'2026-12-02T12:00:00+08:00'},end)
  assert.equal(future.dueAt,'2026-12-02T04:00:00.000Z')
  const news=await service.update(owner,rows.find(r=>r.title==='晨报'),{paused:false},end)
  assert.equal(news.dueAt,'2026-12-03T00:00:00.000Z')
  const plan=await service.update(owner,rows.find(r=>r.mode==='training'),{paused:false},end)
  assert.equal(plan.dueAt,'2026-12-02T13:00:00.000Z')
})

test('可移除周期任务中的周三，剩余星期继续执行，最后时段不会误删整项',async t=>{
  const {service,reminders}=await fixture(t)
  await service.addPlan(owner,{mode:'training',target:'区域赛',slots:[{time:'13:30',weekdays:[1,3]}]})
  await reminders.add({user_id:owner},{content:'休息',dueAt:new Date('2026-12-02T11:00:00+08:00'),
    recurrence:{kind:'daily',hour:11,minute:0}})
  const rows=service.list(owner,now)
  const plan=await service.update(owner,rows.find(r=>r.kind==='plan'),{slotWeekday:3,removeSlot:true},now)
  assert.deepEqual(plan.slots,[{time:'13:30',dayOffset:0,weekdays:[1]}])
  await assert.rejects(service.update(owner,plan,{slotWeekday:1,removeSlot:true},now),e=>e.status===400)
  const reminder=await service.update(owner,rows.find(r=>r.kind==='reminder'),{slotWeekday:3,removeSlot:true},now)
  assert.deepEqual(reminder.recurrence.weekdays,[1,2,4,5,6,7])
  assert.equal(reminder.dueAt,'2026-12-03T03:00:00.000Z')
  assert.equal(service.list(owner,now).length,2)
})

test('个人任务按 VP 活动日暂停后保留时段、正文和缓存，日期清单只显示仍会发送的提醒', async t => {
  const {plans,training,service,reminders} = await fixture(t)
  const input = {target:'周一和周三打 VP，其余日练习',planText:'区域赛训练计划',platform:'qoj',difficulty:'中等',
    slots:[{time:'09:00'},{time:'21:00',dayOffset:1}]}
  const plan = await service.addPlan(owner,input)
  const context = {targetDate:'2026-12-07'}
  await plans.resolvePlan(plan,context)
  const [row] = service.list(owner,now)
  assert.deepEqual(row.pausedVpWeekdays,[])
  for (const invalid of [[0],[8],['1'],null,3]) {
    await assert.rejects(service.update(owner,row,{pausedVpWeekdays:invalid},now),e => e.status === 400)
  }
  const muted = await service.update(owner,row,{pausedVpWeekdays:[3,1,3]},now)
  assert.equal(muted.id,row.id)
  assert.equal(muted.paused,false)
  assert.equal(muted.dueAt,'2026-12-02T13:00:00.000Z') // Wednesday evening previews Thursday.
  assert.deepEqual(muted.pausedVpWeekdays,[1,3])
  assert.deepEqual(muted.slots,row.slots)
  const restarted = training()
  await restarted.init({start:false})
  const manager = new PersonalTaskService(reminders,restarted)
  const rows = manager.list(owner,now)
  assert.deepEqual(rows,[muted])
  const saved = restarted.get(owner)
  for (const key of ['target','planText','platform','difficulty','slots','startDate','createdAt']) assert.deepEqual(saved[key],plan[key])
  restarted.generate = () => assert.fail('仅修改提醒日期应保留已保存的内容')
  assert.equal(await restarted.resolvePlan(saved,context),'当日计划 '+input.target)
  const day = n => Date.parse('2026-12-0'+n+'T00:00:00+08:00')
  const times = (a,b) => manager.inWindow(owner,rows,day(a),day(b))[0]?.displaySchedule || ''
  assert.match(times(6,7),/09:00/)
  assert.doesNotMatch(times(6,7),/21:00/)
  assert.match(times(7,8),/21:00（次日计划）/)
  assert.doesNotMatch(times(7,8),/09:00/)
  const restored = await manager.update(owner,muted,{paused:false,pausedVpWeekdays:[]},now)
  assert.equal(restored.dueAt,'2026-12-02T01:00:00.000Z')
  assert.deepEqual(restored.pausedVpWeekdays,[])
  assert.deepEqual(restored.slots,row.slots)
})

test('原有单次任务可改为每天、每周，改回一次也保留原任务及执行内容',async t=>{
  const {reminders,service}=await fixture(t)
  await reminders.add({user_id:owner},{content:'查天气',dueAt:new Date('2026-12-04T12:10:00+08:00')},
    {job:{mode:'general',target:'查询成都天气'}})
  const [once]=service.list(owner,now)
  const daily=await service.update(owner,once,{cadence:'daily',time:'08:30'},now)
  assert.equal(daily.recurrence.kind,'daily')
  assert.equal(daily.dueAt,'2026-12-02T00:30:00.000Z')
  const weekly=await service.update(owner,daily,{weekdays:[1,5]},now)
  assert.equal(weekly.dueAt,'2026-12-04T00:30:00.000Z')
  const last=await service.update(owner,weekly,{cadence:'once',dueAt:new Date('2026-12-09T09:00:00+08:00')},now)
  assert.equal(last.recurrence,null)
  assert.equal(last.dueAt,'2026-12-09T01:00:00.000Z')
  assert.equal(last.id,once.id)
  assert.equal(last.content,'查询成都天气')
  assert.equal(last.mode,'general')
})

test('今日待执行按实际触发时间汇总，完成同刻的 Ruby 实验不影响展厅和晚间提醒', async t => {
  const {reminders, service} = await fixture(t)
  const instant = (day, clock) => new Date(day + 'T' + clock + ':00+08:00')
  const at = instant('2026-12-02', '19:18')
  const add = (title, time, user = owner) => reminders.add({user_id:user}, {content:title, dueAt:time})
  const same = instant('2026-12-02', '19:20')
  await add('展厅整理展板', same)
  const ruby = await add('Ruby 实验', same)
  await add('周六早上去画室上课', instant('2026-12-02', '22:00'))
  await add('明天交作业', instant('2026-12-03', '00:00'))
  await add('其他用户的事项', same, other)
  await reminders.replaceChecklist({user_id:owner}, ruby, [], null, +at)
  const rows = service.list(owner, +at)
  const today = service.inWindow(owner, rows, instant('2026-12-02','00:00'), instant('2026-12-03','00:00'))
  assert.deepEqual(today.map(r => r.content), ['展厅整理展板', '周六早上去画室上课'])
  assert.match(today[0].displaySchedule, /19:20/)
  assert.match(today[1].displaySchedule, /22:00/)
  const [midnight] = service.inWindow(owner, rows, instant('2026-12-03','00:00'), instant('2026-12-03','01:00'))
  assert.equal(midnight.content, '明天交作业')
  assert.equal((await service.remove(owner,today[0])).id, today[0].id)
})

test('日期清单按提醒发送日投影后续循环和多个计划时段，跳过已经送达和暂停的时段', async t => {
  const {reminders, plans, service} = await fixture(t)
  const live = await plans.start(owner, {target:'区域赛训练', slots:[
    {time:'09:00'}, {time:'21:00', dayOffset:1}
  ]})
  await reminders.add({user_id:owner},{content:'每日整理',dueAt:new Date('2026-12-02T10:00:00+08:00'),
    recurrence:{kind:'daily',hour:10,minute:0,until:'2026-12-03T15:59:00Z'}})
  await service.addPlan(owner, {target:'已暂停', mode:'general', time:'20:00'})
  const paused = service.list(owner,now).find(r => r.content === '已暂停')
  await service.update(owner,paused,{paused:true},now)
  plans.deliveries.set(owner, {date:'2026-12-02', slots:['09:00/0'], urls:[]})
  const rows = service.list(owner,now)
  const day = offset => Date.parse('2026-12-02T00:00:00+08:00') + offset * 86400000
  const same = service.inWindow(owner, rows, day(0), day(1))
  assert.deepEqual(same.map(r => r.content), ['每日整理','区域赛训练'])
  assert.match(same[1].displaySchedule,/21:00/)
  assert.doesNotMatch(same[1].displaySchedule,/09:00/)
  const tomorrow = service.inWindow(owner, rows, day(1), day(2))
  assert.equal(tomorrow[0].id, personalPlanId(live))
  assert.match(tomorrow[0].displaySchedule,/09:00.*21:00/)
  assert.match(tomorrow[1].displaySchedule,/10:00/)
  assert.deepEqual(service.inWindow(owner, rows, day(2), day(3)).map(r => r.id), [personalPlanId(live)])
})
