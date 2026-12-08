import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { JiangysBot } from '../src/bot.js'
import { defaults } from '../src/config.js'
import { TrainingPlanService } from '../src/training-plans.js'
const user='A'.repeat(32), other='B'.repeat(32)
const at=Date.parse('2026-12-02T07:30:00+08:00')
const tool=(operation,more={})=>({function:{name:'tasks',arguments:JSON.stringify({operation,...more})}})

async function fixture(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'tasks-dialog-'))
  const config={value:structuredClone(defaults)}
  config.value.bot.privateAllowUsers=[user]
  config.value.trainingPlans.enabled=true
  const logger={info(){},warn(){}}
  const plans=new TrainingPlanService(config,{},logger,{file:path.join(dir,'plans.json'),clock:()=>at})
  const bot=new JiangysBot(config,{}, {}, logger,{},null,{trainingPlans:plans})
  bot.reminders.file=path.join(dir,'alarms.json')
  t.after(async()=>{ clearInterval(plans.timer);clearInterval(bot.reminders.timer); await fs.rm(dir,{recursive:true,force:true}) })
  const messages=[], inputs=[]
  let route
  bot.reply=async(_,m)=>messages.push(m)
  bot.ai={async complete(msg,o){
    if (o.tools) { inputs.push(JSON.parse(msg[1].content));return [route] }
    if (o.label==='编写定时任务提示词') {
      const {content}=JSON.parse(msg[1].content)
      return JSON.stringify({subject:content,prompt:'请用一句话提醒本人'+content+'。'})
    }
    throw new Error('源数据回执')
  }}
  const event={message_type:'private',qqOfficial:true,user_id:user,receivedAt:at}
  const ask=async(text,choice,evt=event)=>{route=choice; await bot.runConversationTools({...evt},text);return messages.at(-1)}
  const add=(content,clock='08:00',owner=user)=>bot.reminders.add({...event,user_id:owner},{content,dueAt:new Date('2026-12-02T'+clock+':00+08:00')})
  await add('带借书证')
  await add('私人物品','10:00',other)
  const plan=await bot.personalTasks.addPlan(user,{mode:'training',target:'模拟区域赛',planText:'区域赛训练',slots:[{time:'13:30',dayOffset:0,weekdays:[1,3]}]})
  return {bot,plans,plan,event,ask,add,inputs,messages}
}

test('私聊续答新闻推送钟点，同类新闻与天气可分别查询和改期',async t=>{
  const {bot,plans,event,ask}=await fixture(t)
  const fallback=bot.ai.complete.bind(bot.ai)
  let interpretation
  bot.ai.complete=async (messages,options)=>options.label==='理解自主计划'
    ? JSON.stringify(interpretation) : fallback(messages,options)
  const immediateNews={function:{name:'headlines',arguments:'{}'}}
  const save=(summary,time,evidence,extra={})=>({
    action:'save',mode:'headlines',summary,cadence:'daily',
    slots:[{time,evidence,dayOffset:0,calendarEvidence:'每天'}],...extra,
  })
  const subscriptions=()=>plans.list().filter(row=>row.mode!=='training')
  interpretation=save('AI新闻','09:00','每天')
  assert.match(await ask('每天给我推送一些AI新闻',immediateNews),/几点/)
  assert.equal(subscriptions().length,0)
  interpretation=save('AI新闻','08:00','八点')
  await ask('早上八点',immediateNews)
  const [first]=subscriptions()
  assert.equal(first.slots[0].time,'08:00')
  assert.match(first.target,/AI新闻/)
  interpretation=save('天文新闻','09:00','09:00',{revise:true})
  await ask('每天09:00给我推送天文新闻',immediateNews)
  interpretation=save('成都天气','09:00','09:00',{mode:'general',datedPlan:false,weatherCity:'成都'})
  await ask('每天09:00给我推送成都天气预报',immediateNews)
  const rows=subscriptions()
  assert.equal(rows.length,3)
  const astronomy=rows.find(row=>row.target.includes('天文新闻'))
  const weather=rows.find(row=>row.target.includes('成都天气'))
  assert.ok(astronomy);assert.ok(weather)
  assert.doesNotMatch(astronomy.target,/AI新闻/)
  const listed=await ask('我的天文新闻订阅几点发？',tool('list',{reference:'天文新闻'}))
  assert.match(listed,/天文新闻/);assert.doesNotMatch(listed,/AI新闻|成都天气/)
  await ask('把AI新闻推送改到20:00',tool('edit',{reference:'AI新闻',when:'20:00'}))
  const stored=plans.list().filter(row=>row.userId===event.user_id)
  assert.equal(stored.find(row=>row.taskId===first.taskId && row.mode==='headlines').slots[0].time,'20:00')
  assert.equal(stored.find(row=>row.taskId===astronomy.taskId && row.mode==='headlines').slots[0].time,'09:00')
  assert.equal(stored.find(row=>row.taskId===weather.taskId && row.mode==='general').slots[0].time,'09:00')
})

test('统一列表后按显示序号管理，按指定星期调整训练并保留其他日期',async t=>{
  const {bot,plans,ask,inputs}=await fixture(t)
  const list=await ask('列出我所有的定时任务',tool('list'))
  assert.match(list,/带借书证/);assert.match(list,/区域赛训练/)
  assert.doesNotMatch(list,/私人物品/)
  await ask('把周三训练推迟半小时',tool('edit',{reference:'训练',when:'推迟半小时',slot:'周三'}))
  const slots=plans.list()[0].slots
  assert.deepEqual(slots.map(s=>[s.weekdays,s.time]),[[[1],'13:30'],[[3],'14:00']])
  assert.equal(inputs[1].tasks.length,2)
  const updated=await ask('取消第一个',tool('cancel',{reference:'第一个'}))
  assert.match(updated,/已取消.*带借书证/)
  assert.equal(bot.reminders.list(user).length,0)
})

test('同名任务问清后直接答序号，列表过期或并发删除不会误操作新位置',async t=>{
  const {bot,ask,add}=await fixture(t)
  await add('带借书证去快递站','09:30')
  const prompt=await ask('取消带借书证的任务',tool('cancel',{reference:'带借书证'}))
  assert.match(prompt,/哪一项/)
  const answer=await ask('第二个',tool('cancel',{reference:'第二个',continuation:true}))
  assert.match(answer,/快递站/)
  await add('新任务','09:25')
  await ask('再取消第二个',tool('cancel',{reference:'第二个'}))
  assert.ok(bot.reminders.list(user).some(r=>r.content==='新任务'))
})

test('改内容必须来自用户原话，凌晨调整一次性日期须保留事项并追问',async t=>{
  const {bot,ask,event}=await fixture(t)
  const e={...event,receivedAt:Date.parse('2026-12-02T01:30:00+08:00')}
  const question=await ask('帮我把带借书证改到明天九点',tool('edit',{reference:'带借书证',when:'明天九点'}),e)
  assert.match(question,/今天.*明天/)
  assert.equal(bot.reminders.list(user)[0].dueAt,'2026-12-02T00:00:00.000Z')
  await ask('今天',tool('edit',{continuation:true,when:'今天'}),e)
  assert.equal(bot.reminders.list(user)[0].dueAt,'2026-12-02T01:00:00.000Z')
  await ask('把带借书证改成取包裹',tool('edit',{reference:'带借书证',content:'付货款'}))
  assert.equal(bot.reminders.list(user)[0].content,'带借书证')
})

test('自然对话给任务改月日期、工作日与多选日期，查询实际保存的执行提示词',async t=>{
  const {bot,ask,plans} = await fixture(t)
  const alarm = bot.reminders.list(user)[0]
  for (const [when,expected] of [
    ['每月1日和15日的08:20',{kind:'monthly',daysOfMonth:[1,15]}],
    ['工作日的08:20',{kind:'workdays'}],
    ['12月7日、9日和15日的08:20',{kind:'dates',dates:['2026-12-07','2026-12-09','2026-12-15']}],
  ]) {
    await ask('把带借书证改到'+when,tool('edit',{reference:'带借书证',when}))
    const current=bot.reminders.taskFor(user,alarm.id)
    assert.deepEqual(current.recurrence,{...expected,hour:8,minute:20,until:null})
    assert.equal(current.prompt,alarm.prompt)
    await ask('把区域赛训练改到'+when,tool('edit',{reference:'区域赛训练',when}))
    assert.deepEqual(plans.list()[0].slots,[{...expected,time:'08:20',dayOffset:0}])
  }
  assert.match(await ask('带借书证的执行提示词是什么',tool('list',{reference:'带借书证'})),/请用一句话提醒本人带借书证/)
})

test('检索匹配到执行提示词时先列候选，用户确认才可以变更',async t=>{
  const {bot,event,ask,inputs} = await fixture(t)
  const alarm=await bot.reminders.add(event,{
    content:'到点核对库存',dueAt:new Date(at+3600000),subject:'核对物资',prompt:'查看防汛应急清单，确认雨衣和沙袋是否齐全。',
  })
  const question=await ask('把雨衣和沙袋那条任务改到18:00',tool('edit',{reference:'雨衣和沙袋',when:'18:00'}))
  assert.match(question,/核对物资/)
  assert.match(question,/哪一项/)
  assert.equal(bot.reminders.taskFor(user,alarm.id).dueAt,alarm.dueAt)
  assert.ok(inputs.at(-1).retrievedTasks.some(row=>row.title==='核对物资'))
  assert.doesNotMatch(JSON.stringify(inputs.at(-1)),/taskEmbedding|私人物品/)
  await ask('第一个',tool('edit',{reference:'第一个',continuation:true}))
  assert.equal(bot.reminders.taskFor(user,alarm.id).dueAt,'2026-12-02T10:00:00.000Z')
})

test('查询某项提醒后可用“它”改时间，多个结果仍需澄清',async t=>{
  const {bot,ask}=await fixture(t)
  const id=bot.reminders.list(user)[0].id
  await ask('带借书证什么时候提醒',tool('list',{reference:'带借书证'}))
  await ask('把它调到下午四点',tool('edit',{reference:'它',when:'下午四点'}))
  assert.equal(bot.reminders.taskFor(user,id).dueAt,'2026-12-02T08:00:00.000Z')
  await ask('我的所有定时任务',tool('list'))
  assert.match(await ask('把它改到晚上八点',tool('edit',{reference:'它',when:'晚上八点'})),/哪一项/)
  assert.equal(bot.reminders.taskFor(user,id).dueAt,'2026-12-02T08:00:00.000Z')
})

test('早上或晚上只是时段，误选编辑工具不能改写旧任务；明确早晚多久仍可改期',async t=>{
  const {bot,ask}=await fixture(t)
  const task=bot.reminders.list(user)[0]
  for(const period of ['晚上','早上']) {
    await ask('提醒我'+period+'九点去展厅',tool('edit',{reference:'带借书证',when:period+'九点'}))
    assert.equal(bot.reminders.list(user)[0].dueAt,task.dueAt)
    assert.equal(bot.taskDialog.pending.size,0)
  }
  await ask('带借书证那个提醒晚半小时',tool('edit',{reference:'带借书证',when:'晚半小时'}))
  assert.equal(bot.reminders.list(user)[0].dueAt,'2026-12-02T00:30:00.000Z')
  await ask('带借书证比原来早十五分钟',tool('edit',{reference:'带借书证',when:'早十五分钟'}))
  assert.equal(bot.reminders.list(user)[0].dueAt,'2026-12-02T00:15:00.000Z')
})

test('Ruby 与展厅的提醒同一时间，带空格和全角数字的改期只影响点名的 Ruby',async t=>{
  const {bot,ask,add}=await fixture(t)
  const room=await add('去展厅','19:20')
  const ruby=await add('做 Ruby 实验','19:20')
  await ask('把 Ｒｕｂｙ 实验改到今晚 ２０：１０',tool('edit',{reference:'Ruby实验',when:'今晚20:10'}))
  const due=id=>bot.reminders.list(user).find(r=>r.id===id).dueAt
  assert.equal(due(ruby.id),'2026-12-02T12:10:00.000Z')
  assert.equal(due(room.id),'2026-12-02T11:20:00.000Z')
  await ask('把 Ruby 实验改到今晚 21:30',tool('edit',{reference:'Ruby实验',when:'1:30'}))
  assert.equal(due(ruby.id),'2026-12-02T12:10:00.000Z')
  assert.equal(due(room.id),'2026-12-02T11:20:00.000Z')
})

test('暂停和恢复通过统一任务目录管理，群聊没有个人任务工具',async t=>{
  const {bot,ask,inputs,event}=await fixture(t)
  await ask('先暂停带借书证',tool('pause',{reference:'带借书证'}))
  assert.equal(bot.reminders.list(user)[0].paused,true)
  assert.match(await ask('给我看看有哪些定时任务',tool('list')),/已暂停/)
  await ask('恢复带借书证',tool('resume',{reference:'带借书证'}))
  assert.ok(!bot.reminders.list(user)[0].paused)
  await ask('有哪些定时任务',{function:{name:'conversation',arguments:'{}'}},{...event,message_type:'group',group_id:'g'})
  assert.equal(inputs.at(-1).tasks,undefined)
})

const vpSlots=[{time:'09:00',dayOffset:0},{time:'21:00',dayOffset:1}]

test('官方私聊取消每日训练：选序号后确认整份，保留独立任务',async t=>{
  const {bot,plans,event,messages}=await fixture(t)
  const selected=await bot.personalTasks.addPlan(user,{mode:'training',target:'每周二、四下午 VP，其余日练算法题',planText:'蓝队每日算法训练',slots:vpSlots})
  const snapshot=()=>plans.list().map(p=>p.taskId)
  const before=snapshot()
  let routeCalls=0
  const history=[]
  Object.assign(bot.store,{increment:async()=>{},appendConversation:async()=>{},getContext:()=>history,
    addContext:(_event,role,content)=>history.push({role,content,userId:user})})
  bot.reply=async(e,content)=>{messages.push(content);bot.store.addContext(e,'assistant',content)}
  bot.ai.complete=async(_,opts)=>{
    if (opts.tools) { routeCalls++;return [tool('cancel',{reference:'每日训练安排'})] }
    throw Error('使用事实回执')
  }
  const send=message=>bot.handleEvent({...event,post_type:'message',self_id:'bot',message,sender:{}})
  await send('取消现在的每日训练安排')
  assert.match(messages.at(-1),/1\..*蓝队每日算法训练/u)
  assert.deepEqual(snapshot(),before)
  await send('1')
  assert.match(messages.at(-1),/取消.*整项.*09:00.*21:00/u)
  assert.deepEqual(snapshot(),before)
  await send('对的')
  assert.match(messages.at(-1),/已取消.*蓝队每日算法训练/u)
  assert.deepEqual(snapshot(),before.filter(id=>id!==selected.taskId))
  assert.equal(routeCalls,1)
})

test('取消确认要与最新问题、任务版本一致，指定晚间时段只改对应时间',async t=>{
  const {bot,event,ask,add}=await fixture(t)
  const plan=await bot.personalTasks.addPlan(user,{mode:'training',target:'基础训练',planText:'基础训练',slots:vpSlots})
  const current=()=>bot.personalTasks.list(user,at).find(row=>row.id.endsWith(plan.taskId))
  const askToCancel=()=>ask('取消每天的基础训练',tool('cancel',{reference:'基础训练'}))
  await askToCancel()
  assert.match(await ask('不是整份，只取消21:00的提醒',tool('cancel',{continuation:true,slot:'21:00'})),/调整|更新|改好|移除|已改/u)
  assert.deepEqual(current().slots,[vpSlots[0]])
  await askToCancel()
  await ask('不取消了',tool('cancel',{continuation:true}))
  assert.ok(current())
  await askToCancel()
  await bot.personalTasks.update(user,current(),{content:'训练目标已改'},at,event)
  await ask('对的',tool('cancel',{continuation:true}))
  assert.equal(current().content,'训练目标已改')
  const task=await add('登记器材')
  await askToCancel()
  bot.store.getContext=()=>[{role:'assistant',content:'现在要查考试吗？'}]
  await ask('对的',tool('cancel',{continuation:true}))
  assert.ok(current())
  assert.ok(bot.reminders.taskFor(user,task.id))
  delete bot.store.getContext
  await askToCancel()
  await ask('取消考研英语的整份计划',tool('cancel',{continuation:true,reference:'考研英语'}))
  assert.ok(current())
})
function vpFixture(bot,event,messages) {
  return {
    add:(target,planText='我的竞赛训练')=>bot.personalTasks.addPlan(user,{mode:'training',target,planText,slots:vpSlots}),
    change:async(text,operation,more={})=>{
      await bot.taskDialog.handle(event,{operation,...more},text,bot.taskDialog.context(event))
      return messages.at(-1)
    },
    find:plan=>bot.personalTasks.list(user,at).find(r=>r.id.endsWith(plan.taskId)),
  }
}

test('混合训练按目标日暂停和恢复 VP，保留刷题、跨日通知时段及原任务编号',async t=>{
  const {bot,event,messages}=await fixture(t)
  const vp=vpFixture(bot,event,messages)
  const plan=await vp.add('每周一 和周三参加 VP，其余日算法刷题。每天上午 9:00 和前一晚 21:00 提醒。')
  const before=bot.personalTasks.list(user,at)
  const reply=await vp.change('先暂停我的 ＶＰ 训练提醒','pause',{reference:'训练'})
  assert.match(reply,/周一、周三的 VP 训练提醒已暂停/)
  assert.match(reply,/刷题/)
  assert.deepEqual(vp.find(plan).pausedVpWeekdays,[1,3])
  assert.equal(vp.find(plan).paused,false)
  assert.deepEqual(vp.find(plan).slots,vpSlots)
  const list=await vp.change('查看定时任务','list')
  assert.equal(list.match(/已暂停周一、周三的 VP 提醒/g)?.length,1)
  assert.match(await vp.change('先恢复周一的 VP 训练','resume',{reference:'周一的 VP 训练'}),/周一的 VP 训练提醒已恢复/)
  assert.deepEqual(vp.find(plan).pausedVpWeekdays,[3])
  assert.match(await vp.change('恢复 VP 训练计划','resume',{reference:'VP 训练计划'}),/周三的 VP 训练提醒已恢复/)
  assert.deepEqual(vp.find(plan).pausedVpWeekdays,[])
  const after=bot.personalTasks.list(user,at)
  assert.deepEqual(after.map(r=>r.id).sort(),before.map(r=>r.id).sort())
  assert.deepEqual(after.filter(r=>r.id!==vp.find(plan).id),before.filter(r=>r.id!==vp.find(plan).id))
})

test('VP 专项训练直接整项暂停并恢复；其他训练及名字带 VPN 的提醒不受影响',async t=>{
  const {bot,event,messages,add}=await fixture(t)
  const vp=vpFixture(bot,event,messages)
  const vpn=await add('VPN 到期续费')
  const plan=await vp.add('每周三参加 ICPC 虚拟赛')
  assert.match(await vp.change('暂停VP训练','pause',{reference:'VP'}),/已暂停/)
  assert.equal(vp.find(plan).paused,true)
  assert.deepEqual(vp.find(plan).pausedVpWeekdays,[])
  assert.match(await vp.change('恢复 VP 训练','resume',{reference:'VP 训练'}),/已恢复/)
  assert.equal(vp.find(plan).paused,false)
  assert.ok(!bot.reminders.list(user).find(r=>r.id===vpn.id).paused)
  assert.ok(!bot.personalTasks.list(user,at).find(r=>r.title==='区域赛训练').paused)
})

test('混合目标没有可靠的 VP 活动日时须确认整份范围，通知星期和模型摘要都不能替代原目标',async t=>{
  const {bot,event,messages}=await fixture(t)
  const vp=vpFixture(bot,event,messages)
  const plan=await vp.add('每周一通知我训练计划，VP 和算法刷题按照进度灵活安排。','周一、三下午 VP，其余日刷题')
  const prompt=await vp.change('暂停 VP 训练计划','pause',{reference:'VP 训练计划'})
  assert.match(prompt,/整份计划吗/)
  assert.equal(vp.find(plan).paused,false)
  assert.deepEqual(vp.find(plan).pausedVpWeekdays,[])
  await vp.change('不是整份，只停 VP','pause',{continuation:true})
  assert.equal(vp.find(plan).paused,false)
  await vp.change('确定，暂停整份训练计划','pause',{continuation:true,reference:'整份训练计划'})
  assert.equal(vp.find(plan).paused,true)
  assert.match(await vp.change('恢复 VP 训练','resume',{reference:'VP'}),/整份训练计划/)
  await vp.change('是的','resume',{continuation:true})
  assert.equal(vp.find(plan).paused,false)
  assert.deepEqual(vp.find(plan).pausedVpWeekdays,[])
})

test('有多个 VP 计划时只展示 VP 候选，按展示序号选择后才暂停',async t=>{
  const {bot,event,messages}=await fixture(t)
  const vp=vpFixture(bot,event,messages)
  const first=await vp.add('周六打一场 VP','蓝队训练')
  const second=await vp.add('周日打一场 VP','红队训练')
  const prompt=await vp.change('暂停VP训练计划','pause',{reference:'训练计划'})
  assert.match(prompt,/蓝队训练/);assert.match(prompt,/红队训练/)
  assert.doesNotMatch(prompt,/带借书证|区域赛训练/)
  const selected=prompt.match(/2\. (红队训练|蓝队训练)/)[1]==='红队训练' ? second : first
  await vp.change('第二项','pause',{continuation:true,reference:'第二项'})
  assert.equal(vp.find(selected).paused,true)
  assert.equal(vp.find(selected===first?second:first).paused,false)
})

test('非刷题活动也受范围保护，同一天还有其他活动时需确认整份',async t=>{
  const {bot,event,messages}=await fixture(t)
  const vp=vpFixture(bot,event,messages)
  const plan=await vp.add('周一三 VP，周二英语听力')
  const reply=await vp.change('暂停VP训练','pause',{reference:'VP训练'})
  assert.match(reply,/周一、周三的 VP 训练提醒已暂停/)
  assert.doesNotMatch(reply,/刷题/)
  assert.equal(vp.find(plan).paused,false)
  const row=vp.find(plan)
  await bot.personalTasks.update(user,row,{content:'周一 VP，周一复习高数，其余日刷题',pausedVpWeekdays:[]},at,event)
  assert.match(await vp.change('暂停VP训练','pause',{reference:'VP训练'}),/整份计划吗/)
  assert.equal(vp.find(plan).paused,false)
  assert.deepEqual(vp.find(plan).pausedVpWeekdays,[])
})

test('取消周三训练只移除周三时段，周一的同一项训练继续',async t=>{
  const {bot,plans,ask}=await fixture(t)
  await ask('取消周三训练',tool('cancel',{reference:'周三训练',slot:'周三'}))
  assert.equal(bot.personalTasks.list(user).filter(r=>r.kind==='plan').length,1)
  assert.deepEqual(plans.list()[0].slots.map(s=>[s.time,s.weekdays]),[['13:30',[1]]])
})

test('原有单次事项可通过对话改为每天或每周，保留任务身份',async t=>{
  const {ask,bot}=await fixture(t)
  const before=bot.reminders.list(user)[0]
  await ask('带借书证，改成每天早晨八点',tool('edit',{reference:'带借书证',when:'每天早晨八点'}))
  assert.equal(bot.reminders.list(user)[0].recurrence.kind,'daily')
  await ask('带借书证改到每周一、三早上九点',tool('edit',{reference:'带借书证',when:'每周一、三早上九点'}))
  const current=bot.reminders.list(user)[0]
  assert.equal(current.id,before.id)
  assert.deepEqual(current.recurrence.weekdays,[1,3])
  assert.equal(current.recurrence.hour,9)
})

test('时间范围和事项关键词独立，今天的概览不继承旧话题或旧序号',async t=>{
  const {ask,bot,event,add}=await fixture(t)
  await add('去展厅整理展板','19:20')
  await bot.reminders.add(event,{content:'去展厅检查机器',dueAt:new Date('2026-12-03T18:00:00+08:00')})
  const named=await ask('展厅整理展板呢？',tool('list',{reference:'展厅整理展板'}))
  assert.match(named,/去展厅整理展板/);assert.doesNotMatch(named,/带借书证/)
  for(const extra of [{reference:'今天'},{reference:'任务'},{reference:'展厅整理展板'},{}]) {
    const all=await ask('今天还有什么任务',tool('list',extra))
    assert.match(all,/去展厅整理展板/);assert.match(all,/带借书证/)
    assert.doesNotMatch(all,/去展厅检查机器|私人物品/)
  }
  const namedTomorrow=await ask('明天和展厅相关的任务有哪些？',tool('list',{reference:'展厅',dateScope:'明天'}))
  assert.match(namedTomorrow,/去展厅检查机器/)
  assert.doesNotMatch(namedTomorrow,/去展厅整理展板|带借书证/)
  const tonight=await ask('今晚还有哪些提醒？',tool('list',{dateScope:'今晚'}))
  assert.match(tonight,/去展厅整理展板/)
  assert.doesNotMatch(tonight,/去展厅检查机器|带借书证/)
  const following=await ask('后天的任务呢',tool('list',{dateScope:'今天'}))
  assert.match(following,/后天没有/)
})

test('旧竞赛计划查询只显示简短主题，详细查询仍能读到原安排',async t=>{
  const {bot,event,messages}=await fixture(t)
  const original='请为我安排每周一和周三的区域赛 VP，当天做整场训练。其余日子安排算法题练习，并在当天上午九点和前一天晚上九点分别提醒我接下来的刷题计划。'
  const vp=vpFixture(bot,event,messages)
  await vp.add(original,original)
  const filter='区域赛'
  await bot.taskDialog.show(event,filter)
  assert.match(messages.at(-1),/竞赛训练（VP 和刷题）/)
  assert.ok(!messages.at(-1).includes(original))
  await bot.taskDialog.show(event,filter,null,true)
  assert.ok(messages.at(-1).includes(original))
})
