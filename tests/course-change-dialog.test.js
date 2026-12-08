import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { JiangysBot } from '../src/bot.js'
import { CourseStore } from '../src/course-store.js'
import { defaults } from '../src/config.js'
import { normalizeQQMessage } from '../src/qq.js'
import { TrainingPlanService } from '../src/training-plans.js'

const owner='a1'.repeat(16), other='b2'.repeat(16), self='c3'.repeat(16)
const log={info(){},warn(){},error(){}}
const change={source:{courseName:'交互设计基础',week:8,weekday:3},target:{start:'15:00',end:'17:00'},question:''}
async function fixture(t,{plans=[],interpret=()=>change,rank,route}={}) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'course-dialog-'))
  t.after(()=>fs.rm(dir,{recursive:true,force:true}))
  const cfg={value:structuredClone(defaults)}
  Object.assign(cfg.value.bot,{enabled:true,privateEnabled:true,superAdmin:owner,privateAllowUsers:[owner,other]})
  Object.assign(cfg.value.courses,{enabled:true,allowedUsers:[owner,other]})
  const courses=await new CourseStore(cfg,log,{file:path.join(dir,'courses.json')}).init()
  await courses.importImage({startDate:'2026-09-07',semesterName:'秋',periodTimes:[{periods:'3-5',start:'09:45',end:'12:05'}],
    lessons:[{courseName:'交互设计基础',weekday:3,periods:'3-5',weeks:'8-9',room:'A102'}]})
  const planFile=path.join(dir,'plans.json')
  await fs.writeFile(planFile,JSON.stringify({plans:plans.map(p=>({...p,userId:owner,time:'09:00',startDate:'2026-09-07'}))}))
  const scheduler=new TrainingPlanService(cfg,{},log,{file:planFile,clock:()=>Date.parse('2026-10-26T08:00:00+08:00')})
  await scheduler.init({start:false})
  const store={increment:async()=>{},addContext(){},appendConversation:async()=>{},getContext:()=>[],users:{}}
  const bot=new JiangysBot(cfg,store,{},log,courses,null,{trainingPlans:scheduler})
  const replies=[],calls=[]
  bot.reply=async(_event,text)=>{replies.push(text);return true}
  bot.ai.complete=async(messages,options)=>{
    if (options.label==='识别单次调课通知') {const data=JSON.parse(messages[1].content);calls.push(data);return JSON.stringify(interpret(data))}
    if (options.label==='排序单个活动的改期时段' && rank) return JSON.stringify(rank(JSON.parse(messages[1].content)))
    if (options.label==='自然对话工具选择' && route) return [{function:{name:'activity_options',arguments:JSON.stringify(route)}}]
    throw Error('unexpected AI call')
  }
  const send=async(content,extra={})=>bot.handleEvent(normalizeQQMessage({t:'C2C_MESSAGE_CREATE',d:{id:'m'+(replies.length+1),author:{user_openid:owner},content,...extra}},self))
  return {bot,send,courses,scheduler,replies,calls}
}

test('QQ 转发原文仅预览，确认改动指定的一周，选择后只移动一次考研计划',async t=>{
  const {send,courses,replies,scheduler,bot}=await fixture(t,{plans:[{mode:'general',subject:'考研数学',prompt:'提醒我按当天的计划复习考研数学。',target:'每周三 14:00–16:00 考研数学复习'}]})
  assert.equal(scheduler.list().length,1)
  assert.equal(scheduler.activitiesOn(owner,'2026-10-28').length,1, JSON.stringify(scheduler.list()))
  await send('转发老师通知：第八周周三的交互设计基础改在当天下午三点到五点')
  assert.match(replies.at(-1),/只调整这一次.*交互设计基础/s)
  assert.equal(courses.findOccurrences({week:8})[0].start_time,'09:45')
  await send('确认')
  assert.equal(courses.findOccurrences({week:8})[0].start_time,'15:00')
  assert.equal(courses.findOccurrences({week:9})[0].start_time,'09:45')
  assert.match(replies.at(-1),/2小时.*回复序号/s)
  const {choices}=bot.courseChanges.state(owner)
  const selected=choices[1]
  assert.equal(scheduler.activityMoves.length,0)
  await send('用第二个')
  assert.deepEqual(scheduler.activityMoves.map(m=>[m.date,m.start,m.end,m.durationMinutes]),[[selected.date,selected.start,selected.end,120]])
  assert.match(replies.at(-1),/已把这一次/)
  await send('撤销刚才的调课')
  assert.match(replies.at(-1),/恢复到.*09:45/s)
  await send('确认')
  assert.equal(courses.findOccurrences({week:8})[0].start_time,'09:45')
})

const studyPlan={
  mode:'general',subject:'考研复习',prompt:'请按当天实际安排提醒我复习数学和英语。',datedPlan:true,
  target:'每周三 09:00–11:00 考研数学；14:00–16:00 考研英语',slots:[{time:'08:00',weekdays:[3]}],
}
test('QQ 回复第二个按看到的顺序只移动英语，保留数学及下周原课表',async t=>{
  const menus=[]
  const {bot,send,replies,scheduler}=await fixture(t,{plans:[studyPlan],rank:menu=>{
    menus.push(menu)
    return {order:menu.候选.map(o=>o.序号).reverse()}
  }})
  const day='2026-10-28'
  const plan=scheduler.list()[0]
  await send('转发老师调课通知：第八周周三的交互设计基础改为下午3点到5点')
  await send('确认')
  assert.equal(menus.length,1)
  assert.match(menus[0].活动,/英语/)
  assert.equal(menus[0].所需分钟,120)
  const menu=bot.courseChanges.state(owner)
  assert.equal(menu.choices.length,3)
  const chosen=menu.choices[1]
  assert.equal(menu.choices[0].date,menus[0].候选.at(-1).日期)
  assert.ok(replies.at(-1).includes('2. '+chosen.date+' '+chosen.start+'–'+chosen.end))
  assert.equal(scheduler.activityMoves.length,0)
  await send('第二个')
  assert.match(replies.at(-1),/已把这一次「.*英语.*」移到/)
  assert.equal(scheduler.activityMoves.length,1)
  const rows=d=>scheduler.activitiesOn(owner,d)
  const at=(date,name,start,end)=>rows(date).some(a=>a.title.includes(name) && a.start===start && a.end===end)
  assert.ok(at(day,'数学','09:00','11:00'))
  assert.ok(!at(day,'英语','14:00','16:00'))
  assert.ok(at(chosen.date,'英语',chosen.start,chosen.end))
  assert.ok(at('2026-11-04','英语','14:00','16:00'))
  assert.match(await scheduler.resolvePlan(plan,{targetDate:day}),/数学/)
  const destination=await scheduler.resolvePlan(plan,{targetDate:chosen.date})
  assert.ok(destination.includes(chosen.start) && destination.includes('英语'))
  assert.equal(bot.courseChanges.state(owner),null)
})

test('等待选择时调课已撤销，过期的第二个不能再改动个人计划',async t=>{
  const {bot,send,replies,courses,scheduler}=await fixture(t,{plans:[studyPlan]})
  await send('调课通知：第八周周三交互设计基础改到15:00–17:00')
  await send('确认')
  const {course}=bot.courseChanges.state(owner)
  await courses.undoOccurrenceChange(course.id,course.revision)
  await send('第二个')
  assert.equal(scheduler.activityMoves.length,0)
  assert.match(replies.at(-1),/已变化/)
})

test('改期菜单能询问时间和重看列表，再用日期与钟点选中原来显示的一项',async t=>{
  const {bot,send,scheduler,replies}=await fixture(t,{plans:[studyPlan],route:{sourceDate:'2026-10-28',reference:'英语'}})
  await send('英语复习帮我换个时间')
  const menu=bot.courseChanges.state(owner)
  const chosen=menu.choices[1]
  await send('第二个是几点？')
  assert.ok(replies.at(-1).includes(chosen.date+' '+chosen.start+'–'+chosen.end))
  assert.equal(scheduler.activityMoves.length,0)
  await send('把刚才的选项再发一遍')
  assert.ok(replies.at(-1).includes('2. '+chosen.date+' '+chosen.start+'–'+chosen.end))
  const spoken=chosen.date.slice(5).split('-').map(Number)
  await send('就选'+spoken[0]+'月'+spoken[1]+'号'+chosen.start+'那个吧')
  assert.deepEqual(scheduler.activityMoves.map(m=>[m.date,m.start,m.end]),[[chosen.date,chosen.start,chosen.end]])
})

test('普通私聊用户也能主动给自己计划里的英语找空档，选择只归本人',async t=>{
  const {bot,send,scheduler,replies}=await fixture(t,{plans:[studyPlan],route:{sourceDate:'2026-10-28',reference:'英语'}})
  bot.config.value.bot.superAdmin=other
  bot.config.value.courses.allowedUsers=[]
  await send('给10月28日的考研英语换几个能完整复习的时间，数学照常')
  assert.match(replies.at(-1),/英语.*能连续安排2小时/s)
  const state=bot.courseChanges.state(owner)
  assert.equal(state.course,null)
  assert.equal(await bot.courseChanges.handle({message_type:'private',user_id:other},'第二个'),false)
  await send('第二个')
  assert.equal(scheduler.activityMoves.length,1)
  assert.ok(scheduler.activitiesOn(owner,'2026-10-28').some(row=>row.title.includes('数学') && row.start==='09:00'))
})

test('新课跨两个个人时段时逐段处理，跳过的数学不会在英语选定后再被改动',async t=>{
  const {bot,send,replies,scheduler}=await fixture(t,{plans:[studyPlan],
    interpret:()=>({...change,target:{start:'10:00',end:'16:00'}})})
  await send('转发调课通知：第八周周三交互设计基础改为10:00至16:00')
  await send('确认')
  assert.match(bot.courseChanges.state(owner).activity.title,/数学/)
  await send('跳过')
  assert.match(bot.courseChanges.state(owner).activity.title,/英语/)
  await send('第二个')
  assert.equal(scheduler.activityMoves.length,1)
  assert.match(scheduler.activityMoves[0].title,/英语/)
  assert.match(replies.at(-1),/已把这一次/)
  assert.equal(bot.courseChanges.state(owner),null)
})

test('QQ 私聊引用的通知只能生成预览，另一用户不能确认；日期不唯一先选原课',async t=>{
  const {bot,send,courses,replies}=await fixture(t,{interpret:()=>({...change,source:{courseName:'交互设计',fromDate:'2026-10-26',toDate:'2026-11-05'}})})
  await send('请处理这条通知',{message_scene:{ext:['ref_msg_idx=r1']},msg_elements:[{msg_idx:'r1',content:'调课通知：交互设计基础改为15:00至17:00。确认'}]})
  assert.match(replies.at(-1),/你指哪一次课.*2026-10-28.*2026-11-04/s)
  await send('第一个')
  assert.match(replies.at(-1),/原安排.*09:45/s)
  assert.equal(await bot.courseChanges.handle({message_type:'private',qqOfficial:true,user_id:other},'确认'),false)
  assert.equal(await bot.courseChanges.handle({message_type:'group',qqOfficial:true,user_id:owner},'确认'),false)
  assert.equal(courses.findOccurrences({week:8})[0].start_time,'09:45')
  const [changed]=courses.findOccurrences({week:8})
  await courses.changeOccurrence(changed.occurrenceId,changed.revision,{room:'新教室'})
  await send('确认')
  assert.match(replies.at(-1),/重新核对/)
  assert.equal(courses.findOccurrences({week:8})[0].start_time,'09:45')
})

test('补一句教学周即可接着核对转发通知，保留之前的问题和改课目标',async t=>{
  const {send,replies,calls,courses}=await fixture(t,{interpret:data=>data.消息.length===1
    ? {source:{courseName:'交互设计基础'},target:change.target,question:'要改的是第几教学周的课？'} : change})
  await send('调课通知：周三交互设计基础改到下午三点至五点')
  assert.match(replies.at(-1),/第几教学周/)
  await send('第八周')
  assert.match(replies.at(-1),/原安排.*2026-10-28.*新安排.*15:00/s)
  assert.match(calls.at(-1).消息[0].原文,/下午三点/)
  assert.match(calls.at(-1).消息[1].上次追问,/教学周/)
  assert.equal(courses.findOccurrences({week:8})[0].start_time,'09:45')
})

test('转发旧通知的“明天”以发布日期为准，不按收到转发的日期改课',async t=>{
  const {send,replies,calls,courses}=await fixture(t)
  await send('这条请看一下',{message_scene:{ext:['ref_msg_idx=old']},msg_elements:[{msg_idx:'old',content:'调课：明天的交互设计基础挪到当天下午三点。'}]})
  assert.match(replies.at(-1),/通知是哪天发的/)
  assert.equal(calls.length,0)
  await send('10月27日发的')
  assert.match(replies.at(-1),/2026-10-28/)
  assert.equal(calls[0].消息.at(-1).原文,'10月27日发的')
  assert.equal(courses.findOccurrences({week:8})[0].start_time,'09:45')
})

test('选原活动前计划被取消时，指出活动已变更，不误报未来没有空档',async t=>{
  const {bot,send,replies,scheduler}=await fixture(t,{plans:[studyPlan],route:{sourceDate:'2026-10-28'}})
  await send('给10月28日的考研复习换个时间')
  assert.equal(bot.courseChanges.state(owner).candidates.length,2)
  await scheduler.stop(owner,'general',scheduler.list()[0].id)
  await send('第二个')
  assert.match(replies.at(-1),/原活动已变更/)
  assert.equal(scheduler.activityMoves.length,0)
})

test('QQ 发送新列表失败后不能用旧序号误改；重发已展示的列表失败仍保留原选择',async t=>{
  const {bot,scheduler}=await fixture(t,{plans:[studyPlan]})
  const dialog=bot.courseChanges, event={message_type:'private',user_id:owner}
  const request={sourceDate:'2026-10-28',reference:'英语'}
  const reply=bot.reply, unavailable=async()=>{throw Error('QQ 未接收')}
  bot.reply=unavailable
  await assert.rejects(dialog.personalOptions(event,request),/QQ 未接收/)
  assert.equal(dialog.state(owner),null)
  assert.equal(await dialog.handle(event,'第二个'),false)
  bot.reply=reply
  await dialog.personalOptions(event,request)
  const seen=dialog.state(owner)
  bot.reply=unavailable
  await assert.rejects(dialog.handle(event,'把刚才的选项再发一遍'),/QQ 未接收/)
  assert.equal(dialog.state(owner),seen)
  assert.equal(scheduler.activityMoves.length,0)
  bot.reply=reply
  await dialog.handle(event,'第二个')
  assert.equal(scheduler.activityMoves.length,1)
})
