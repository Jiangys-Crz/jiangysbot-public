import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { JiangysBot } from '../src/bot.js'
import { defaults } from '../src/config.js'
import { chooseConversationTools } from '../src/conversation-tools.js'
import { TrainingPlanService } from '../src/training-plans.js'

const owner = 'A'.repeat(32)
const other = 'B'.repeat(32)
const sample = (id,content,dueAt) => ({id,userId:owner,content,dueAt,recurrence:null})
const replyTool = (name,input) => [{function:{name,arguments:JSON.stringify(input)}}]

test('追加单独事项可引用刚才确认的时刻，只有明确改期或合并时才给旧提醒的写工具',async()=>{
  const last = {time:'19:20',date:'2026-12-02',dueAt:'2026-12-02T11:20:00Z'}
  const ctx = {privateChat:true,lastConfirmedReminder:last,lastTaskIndex:1,
    taskCatalog:[{index:1,title:'去展厅',schedule:'19:20'}],checklists:[{source:1,items:['去展厅']}]}
  const cases = [
    ['还有提醒我晚上做ruby实验差不多也是这个时候','remind'],
    ['另外，同一时间也提醒我还书','remind'],
    ['再提醒我检查一下实验报告，跟那会儿差不多','remind'],
    ['另外，把刚才那个提醒改到晚上八点','tasks'],
    ['把展厅的提醒挪到晚上，另外提醒我检查实验报告，一起发','checklist'],
    ['还有提醒我把实验加进刚才的清单','checklist'],
    ['还有提醒我做实验和还书，一起提醒','checklist'],
  ]
  for (const [message, expected] of cases) {
    const ai = {async complete(messages,options) {
      assert.deepEqual(JSON.parse(messages[1].content).lastConfirmedReminder,last)
      const names=options.tools.map(tool=>tool.function.name)
      assert.ok(names.includes(expected),message)
      if (expected==='remind') {
        assert.ok(!names.includes('tasks'),message)
        assert.ok(!names.includes('checklist'),message)
      }
      return replyTool(expected,expected==='remind'?{args:message}:expected==='tasks'?{operation:'edit'}:{source:1})
    }}
    assert.equal((await chooseConversationTools(ai,message,ctx))[0].name,expected)
  }
})

function setup(turns, tasks = [], clock = () => Date.parse('2026-12-01T12:00:00+08:00')) {
  const config = {value:structuredClone(defaults)}
  config.value.bot.privateAllowUsers = [owner, other]
  const bot = new JiangysBot(config,{}, {}, {info(){}, warn(){}}, {}, null,{trainingPlans:{list:()=>[]}})
  const calls = [], commands = [], replies = [], originals = []
  bot.reminders.tasks = tasks
  bot.reminders.publish=async next=>{bot.reminders.tasks=next}
  bot.ai = { async complete(messages,options) {
    const data = JSON.parse(messages[1].content)
    if (options.tools) { calls.push({data,tools:options.tools.map(t=>t.function.name)}); return turns.shift() }
    if (data.results) return data.results.join('；')
    return '你指的是哪一条提醒？'
  }}
  bot.reply = async (_,text) => replies.push(text)
  bot.runPlanningRequest = async (_,text) => { originals.push(text); return false }
  bot.handleSlashCommand = async (event,command) => {
    commands.push({target:event.reminderTargetId,command,original:event.naturalRequest,parsed:event.naturalReminderParsed})
    if (command.startsWith('/remind ')) { event.reminderSavedId='new-task'; bot.taskDialog.remember(owner,'reminder:new-task') }
  }
  return {bot,calls,commands,originals,replies,
    send:(text,id=owner,type='private')=>bot.runConversationTools({qqOfficial:true,user_id:id,message_type:type,sender:{},receivedAt:clock()},text)}
}

test('普通提醒追问保留原事项和日期，仅本次私聊回答能承接',async()=>{
  const dialog=setup([
    replyTool('clarify',{topic:'remind',args:'明天几点提醒你带伞？'}),
    replyTool('conversation',{}),
    replyTool('remind',{continuation:true,args:'明天早上8点带雨伞'}),
  ])
  await dialog.send('明天提醒我带雨伞')
  await dialog.send('早上八点',other)
  await dialog.send('早上八点')
  assert.equal(dialog.calls[1].data.pendingReminder,undefined)
  assert.equal(dialog.calls[2].data.pendingReminder.request,'明天提醒我带雨伞')
  assert.deepEqual(dialog.originals,['明天提醒我带雨伞\n早上八点'])
  assert.equal(dialog.commands[0].parsed.content,'带雨伞')
  assert.equal(dialog.commands[0].parsed.dueAt.getUTCHours(),0)
  assert.equal(dialog.bot.reminderQuestions.has(owner),false)
})

test('次日提醒补答钟点时，保存的是用户原事项',async()=>{
  const at=Date.parse('2026-12-07T21:51:00+08:00')
  const dialog=setup([
    replyTool('clarify',{topic:'remind',args:'几点提醒你？'}),
    replyTool('remind',{continuation:true,args:'2026-12-08 10:00 明天（周二）给 Demo View 更新展示'}),
  ],[],()=>at)
  await dialog.send('提醒我明天给DemoView加封面预览（双页）')
  assert.equal(dialog.commands.length,0)
  await dialog.send('10:00')
  assert.equal(dialog.commands.length,1)
  assert.equal(dialog.commands[0].parsed.content,'给DemoView加封面预览（双页）')
  assert.equal(dialog.commands[0].parsed.dueAt.toISOString(),'2026-12-08T02:00:00.000Z')
})

test('午夜前的明天绑定原发言日期，午夜后的最新日期修正绑定回答日期',async t=>{
  let now=Date.parse('2026-12-01T23:58:00+08:00')
  t.mock.method(Date,'now',()=>now)
  const dialog=setup([
    replyTool('clarify',{topic:'remind',args:'明天几点提醒你？'}),
    replyTool('remind',{args:'2026-12-03 08:00 带借书证'}),
    replyTool('remind',{args:'2026-12-03 08:00 带借书证'}),
    replyTool('clarify',{topic:'remind',args:'明天几点寄快递？'}),
    replyTool('remind',{args:'2026-12-02 09:00 寄快递',continuation:true}),
    replyTool('remind',{args:'2026-12-03 09:00 寄快递',continuation:true}),
  ],[],()=>now)
  await dialog.send('明天提醒我带借书证')
  now=Date.parse('2026-12-02T00:02:00+08:00')
  await dialog.send('早上八点')
  assert.match(dialog.calls[1].data.pendingReminder.history[0].beijingTime,/12\/01/)
  assert.deepEqual(dialog.calls[1].tools,['remind'])
  assert.equal(dialog.commands.length,0)
  assert.match(dialog.replies.at(-1),/今天[^。？]*明天/)
  await dialog.send('今天')
  assert.equal(dialog.commands[0].parsed.dueAt.getTime(),Date.parse('2026-12-02T08:00:00+08:00'))
  now=Date.parse('2026-12-02T23:58:00+08:00')
  await dialog.send('明天提醒我寄快递')
  now=Date.parse('2026-12-03T00:02:00+08:00')
  await dialog.send('改在明天早上九点')
  assert.equal(dialog.commands.length,1)
  assert.match(dialog.replies.at(-1),/(?:周|星期)四/)
  await dialog.send('明天')
  assert.equal(dialog.commands[1].parsed.dueAt.getTime(),Date.parse('2026-12-04T09:00:00+08:00'))
})

test('缺时间即使模型猜八点也只追问，凌晨明确日期的简短回答可直接续办',async t=>{
  const now=Date.parse('2026-12-02T01:00:00+08:00')
  t.mock.method(Date,'now',()=>now)
  const dialog=setup([
    replyTool('remind',{args:'2026-12-02 08:00 带借书证'}),
    replyTool('remind',{args:'2026-12-03 08:00 带借书证',continuation:true}),
    replyTool('remind',{args:'2026-12-03 08:00 带借书证'}),
  ],[],()=>now)
  await dialog.send('提醒我带借书证')
  assert.equal(dialog.commands.length,0)
  await dialog.send('明早八点')
  assert.equal(dialog.commands.length,0)
  await dialog.send('今天')
  assert.equal(dialog.commands[0].parsed.dueAt.getTime(),Date.parse('2026-12-02T08:00:00+08:00'))
  assert.equal(dialog.commands[0].parsed.content,'带借书证')
})

test('凌晨首句走 AI 追问也必须给出当前日期星期，分别回复今天和几点能补全同一条提醒',async t=>{
  const now=Date.parse('2026-12-02T01:00:00+08:00')
  t.mock.method(Date,'now',()=>now)
  const dialog=setup([
    replyTool('clarify',{topic:'remind',args:'几点提醒？'}),
    replyTool('remind',{args:'2026-12-03 08:00 带借书证'}),
    replyTool('remind',{args:'2026-12-03 08:00 带借书证'}),
  ],[],()=>now)
  await dialog.send('提醒我带借书证')
  assert.match(dialog.replies[0],/12(?:月|[-/.])0?2/)
  assert.match(dialog.replies[0],/(?:星期|周)三/)
  assert.match(dialog.replies[0],/今天[^。？]*明天/)
  await dialog.send('今天')
  assert.equal(dialog.commands.length,0)
  await dialog.send('早上八点')
  assert.equal(dialog.commands.length,1)
  assert.equal(dialog.commands[0].parsed.dueAt.getTime(),Date.parse('2026-12-02T08:00:00+08:00'))
  assert.equal(dialog.commands[0].parsed.content,'带借书证')
})

test('提醒可按事项查询和取消，延期从原到期时间计算并使用稳定 ID',async()=>{
  const due='2099-05-03T16:50:00.000Z' // 北京时间次日 00:50
  const tasks=[sample('new-task','寄快递',due),sample('study','复习课文','2099-05-05T07:00:00.000Z'),
    {...sample('other','私人物品',due),userId:other}]
  const dialog=setup([
    replyTool('remind',{args:'明天8点寄快递'}),
    replyTool('tasks',{operation:'edit',reference:'刚才那个提醒',when:'推迟半小时'}),
    replyTool('tasks',{operation:'list',reference:'寄快递'}),
    replyTool('tasks',{operation:'cancel',reference:'寄快递'}),
  ],tasks)
  await dialog.send('明早八点提醒我寄快递')
  await dialog.send('把刚才那个提醒推迟半小时')
  await dialog.send('帮我看看寄快递的提醒')
  await dialog.send('取消寄快递那个提醒')
  assert.equal(dialog.calls[1].data.lastTaskIndex,1)
  assert.equal(dialog.calls[2].data.tasks.find(r=>r.title==='寄快递').schedule.endsWith('01:20'),true)
  assert.deepEqual(dialog.bot.reminders.list(owner).map(row=>row.id),['study'])
  assert.match(dialog.replies[1],/寄快递/)
  assert.doesNotMatch(dialog.replies[1],/复习课文|私人物品/)
  assert.ok(dialog.calls.every(c=>JSON.stringify(c.data).includes('私人物品')===false))
})

test('有歧义、仅引用历史或群聊不能执行隐私提醒的修改',async()=>{
  const tasks=[sample('a','寄快递到成都','2099-05-04T10:00:00Z'),sample('b','寄快递到北京','2099-05-05T10:00:00Z')]
  const dialog=setup([
    replyTool('tasks',{operation:'cancel',index:2,reference:'寄快递'}),
    replyTool('tasks',{operation:'cancel',index:2,reference:'寄快递到北京'}),
    replyTool('conversation',{}),
    replyTool('remind',{args:'明天八点寄快递到北京'}),
  ],tasks)
  await dialog.send('取消寄快递')
  await dialog.send('如果取消寄快递到北京会发生什么')
  await dialog.send('刚才那条',owner,'group')
  assert.equal(dialog.calls[2].data.reminders,undefined)
  assert.equal(dialog.calls[2].data.pendingReminder,undefined)
  assert.ok(!dialog.calls[2].tools.includes('remindedit'))
  await dialog.send('早上八点')
  assert.deepEqual(dialog.commands,[])
})

function delegatedDialog(replies, clock, choose = () => replyTool('plan',{})) {
  const config={value:structuredClone(defaults)}
  config.value.bot.privateAllowUsers=[owner]
  const bot=new JiangysBot(config,{}, {}, {info(){},warn(){}}, {}, null,{trainingPlans:{list:()=>[]}})
  const jobs=[],messages=[],routes=[]
  bot.ai={async complete(input, options){
    if (options.tools) {routes.push(options.tools.map(t=>t.function.name));return choose(JSON.parse(input[1].content))}
    if (options.label==='编写定时任务提示词') return JSON.stringify({subject:'画室上课',prompt:'提醒用户准备去画室上课。'})
    if (options.label==='理解自主计划') {assert.ok(replies.length);return JSON.stringify(replies.shift())}
    if (options.label==='澄清提醒条件') return JSON.parse(input[1].content).reason
    throw new Error('unexpected model request')
  }}
  bot.reply=async (_,text)=>messages.push(text)
  bot.replySavedReminder=async (event,task)=>{event.reminderSavedId=task.id;messages.push(task.content)}
  bot.reminders.add=async (_,parsed,{job})=>{const task={...parsed,id:'job'+jobs.length,job};jobs.push(task);return task}
  return {jobs,messages,routes,send:text=>bot.runConversationTools({
    qqOfficial:true,user_id:owner,message_type:'private',sender:{},receivedAt:clock(),
  },text)}
}

test('一次性考研安排从 QQ 对话保存主题，与同日预览和详细追问共用计划', async t => {
  const dir = await mkdtemp(path.join(tmpdir(),'jiangys-general-once-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const now = Date.parse('2026-12-06T07:00:00+08:00')
  const config = {value:structuredClone(defaults)}
  config.value.bot.privateAllowUsers = [owner]
  const logger = {info(){},warn(){}}
  const generated = [], reviewed = [], saved = [], replies = [], routes = []
  const plans = new TrainingPlanService(config,{},logger,{file:path.join(dir,'plans.json'),clock:()=>now,
    generate:async (plan,context)=>{
      generated.push([plan,context.targetDate])
      return '2026-12-06 周日，下午复习统计学，做一套模拟卷。'
    },review:async (plan,context)=>reviewed.push([plan,context.previous]),
  })
  const bot = new JiangysBot(config,{}, {},logger,{},null,{trainingPlans:plans})
  bot.reminders.file = path.join(dir,'reminders.json')
  bot.replySavedReminder = async (_,row)=>saved.push(row)
  bot.reply = async (_,text)=>replies.push(text)
  const requests = [
    {action:'once',whenEvidence:['今天上午十点'],summary:'准备当天的考研计划'},
    {action:'preview',dayOffset:0,currentIndex:0},
  ]
  bot.ai = {async complete(messages,options){
    const input = JSON.parse(messages[1].content)
    if (options.tools) {routes.push(input);return replyTool('plan',{})}
    if (options.label === '编写定时任务提示词') {
      assert.equal(input.planTopic,'考研')
      return JSON.stringify({subject:'考研日计划',prompt:'根据目标日期为用户安排考研复习。'})
    }
    assert.equal(options.label,'理解自主计划')
    assert.ok(requests.length,'展开已存安排时应直接读取')
    return JSON.stringify({...requests.shift(),mode:'general',datedPlan:true,planTopic:'考研'})
  }}
  const send = text=>bot.runConversationTools({message_type:'private',qqOfficial:true,user_id:owner,sender:{},receivedAt:now},text)
  await send('今天上午十点发我当天的考研计划')
  assert.equal(saved.length,1)
  const persisted = JSON.parse(await readFile(bot.reminders.file,'utf8')).tasks[0]
  assert.equal(persisted.job.planTopic,'考研')
  assert.equal(persisted.job.datedPlan,true)
  await send('今天的考研怎么安排？')
  assert.equal(routes[1].tasks[0].planTopic,'考研')
  const notification = await bot.runReminderJob(persisted,Date.parse(persisted.dueAt))
  await send('详细一点')
  assert.equal(routes[2].lastQuery.kind,'generalPlan')
  assert.equal(generated.length,1)
  assert.equal(generated[0][0].previewTopic,'考研')
  assert.equal(generated[0][1],'2026-12-06')
  assert.equal(reviewed.length,1)
  assert.equal(reviewed[0][0].prompt,persisted.prompt)
  assert.deepEqual(replies,[notification,notification])
})

test('凌晨一次性 AI 委托通过两句确定日期并只创建一项，保留原任务和内容日期',async()=>{
  const day=Date.parse('2026-12-02T01:00:00+08:00')
  const d=delegatedDialog([{action:'once',mode:'general',summary:'查天气',whenEvidence:['明早七点']}],()=>day)
  const text='明早七点帮我看看成都天气，告诉我要不要带伞'
  await d.send(text)
  assert.equal(d.jobs.length,0)
  assert.match(d.messages[0],/12月2日周三/)
  assert.match(d.messages[0],/12月3日周四/)
  await Promise.all([d.send('今天'),d.send('今天')])
  assert.deepEqual(d.routes[1],['plan'])
  assert.equal(d.jobs.length,1)
  assert.equal(d.jobs[0].dueAt.getTime(),Date.parse('2026-12-02T07:00:00+08:00'))
  assert.deepEqual(d.jobs[0].job,{mode:'general',target:text,dayOffset:0})
})

test('QQ 保存的周期考研计划把原提示和目标日课表提供给预览模型',async t=>{
  const dir = await mkdtemp(path.join(tmpdir(),'jiangys-general-recurring-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const now = Date.parse('2026-12-06T07:00:00+08:00')
  const config = {value:structuredClone(defaults)}, logger={info(){},warn(){}}
  config.value.bot.privateAllowUsers=[owner]
  config.value.courses.allowedUsers=[owner]
  config.value.courses.enabled=true
  const plans = new TrainingPlanService(config,{},logger,{file:path.join(dir,'plans.json'),clock:()=>now,
    generate:(plan,context)=>bot.generatePlan(plan,context),
    draftTask:async input=>{
      assert.equal(input.planTopic,'考研')
      return {subject:'考研数学',prompt:'按课表留出上课时间，安排统计学复习。'}
    }})
  const store={users:{[owner]:{assistantPreferences:{vp:'五小时竞赛'}}}}
  const bot = new JiangysBot(config,store,{},logger,{},null,{trainingPlans:plans})
  const requests=[
    {action:'save',cadence:'daily',summary:'考研数学',slots:[{time:'10:00',evidence:'上午十点',dayOffset:0}]},
    {action:'preview',dayOffset:1,currentIndex:1},
  ]
  const replies=[],dates=[]
  bot.replyNotice=async()=>{}
  bot.reply=async (_,text)=>replies.push(text)
  bot.courses.query=async ({api,date})=>{dates.push(date);return api==='AllCourse'?'英语课 09:00–10:00':'无考试'}
  bot.courses.format=String
  bot.ai={async complete(messages,options){
    const input=JSON.parse(messages[1].content)
    if(options.tools){
      if(input.message.includes('明天')) assert.deepEqual([input.currentPlans[0].datedPlan,input.currentPlans[0].planTopic],[true,'考研'])
      return replyTool('plan',{})
    }
    if(options.label==='理解自主计划') return JSON.stringify({...requests.shift(),mode:'general',datedPlan:true,planTopic:'考研'})
    assert.equal(input.prompt,'按课表留出上课时间，安排统计学复习。')
    assert.equal(input.planTopic,'考研')
    assert.equal(input.targetDate,'2026-12-07')
    assert.ok(!('vpPreference' in input))
    if(options.label==='规划本次任务与资料检索') return JSON.stringify({focus:'避开英语课，安排考研复习',tools:[{type:'schedule'}]})
    assert.equal(options.label,'生成本次个人计划')
    assert.match(input.personalFacts[0].data,/英语课/)
    return JSON.stringify({message:'下午 14:00–15:00 复习统计学，整理一页错题。',sources:[]})
  }}
  const send=text=>bot.runConversationTools({message_type:'private',qqOfficial:true,user_id:owner,sender:{},receivedAt:now},text)
  await send('每天上午十点给我发考研数学计划，根据课表安排')
  await send('明天的考研复习做什么？')
  assert.deepEqual(dates,['2026-12-07','2026-12-07'])
  assert.equal(plans.get(owner,'general').planTopic,'考研')
  assert.match(replies[0],/统计学/)
})

test('凌晨动态委托的绝对日期和经过时长可直接保存，查询内容中的明天不干扰通知时间',async()=>{
  const now=Date.parse('2026-12-02T01:11:05+08:00')
  const d=delegatedDialog([
    {action:'once',mode:'headlines',whenEvidence:['七点']},
    {action:'once',mode:'general',whenEvidence:['半小时后'],dayOffset:1,targetEvidence:'明天'},
  ],()=>now)
  await d.send('12月3日早上七点推送财经新闻')
  await d.send('半小时后查查明天的成都天气给我')
  assert.equal(d.jobs.length,2)
  assert.equal(d.jobs[0].dueAt.getTime(),Date.parse('2026-12-03T07:00:00+08:00'))
  assert.equal(d.jobs[1].dueAt.getTime(),now+30*60000)
  assert.equal(d.jobs[1].job.dayOffset,1)
})

test('跨午夜的动态委托确认带上原日期，单独答明天能保存确认日的任务',async()=>{
  let now=Date.parse('2026-12-01T23:58:00+08:00')
  const d=delegatedDialog([
    {action:'clarify',question:'明天你想几点收到这份新闻？'},
    {action:'once',mode:'headlines',whenEvidence:['明天','早上八点']},
  ],()=>now)
  await d.send('明天查好科研新闻发给我')
  now=Date.parse('2026-12-02T00:02:00+08:00')
  await d.send('早上八点')
  assert.equal(d.jobs.length,0)
  assert.match(d.messages[1],/2026-12-02/)
  await d.send('明天')
  assert.equal(d.jobs.length,1)
  assert.equal(d.jobs[0].dueAt.getTime(),Date.parse('2026-12-03T08:00:00+08:00'))
  assert.match(d.jobs[0].job.target,/科研新闻/)
})

test('用户确认今天通知，委托中明确说的明天天气仍针对明天',async()=>{
  const now=Date.parse('2026-12-02T01:10:00+08:00')
  const d=delegatedDialog([{action:'once',mode:'general',whenEvidence:['明早七点'],dayOffset:0,targetEvidence:'明天'}],()=>now)
  const original='明早七点帮我查明天的成都天气'
  await d.send(original)
  await d.send('今天')
  assert.equal(d.jobs.length,1)
  assert.equal(d.jobs[0].dueAt.getTime(),Date.parse('2026-12-02T07:00:00+08:00'))
  assert.equal(d.jobs[0].job.targetDate,'2026-12-03')
  assert.equal(d.jobs[0].job.target,original)
})

test('带口语解释的日期答复承接动态委托，换话题时清除旧草稿',async()=>{
  const start=Date.parse('2026-12-02T01:12:00+08:00')
  const jobs=[
    {action:'once',mode:'general',summary:'成都天气',whenEvidence:['明早七点']},
    {action:'once',mode:'headlines',summary:'新闻',whenEvidence:['明早九点']},
  ]
  const d=delegatedDialog(jobs,()=>start,ctx=>{
    if (ctx.message.includes('没睡')) {
      assert.match(ctx.pendingOnce.task,/天气/)
      return replyTool('plan',{continuation:true})
    }
    if (ctx.message==='我们聊点别的' || ctx.message==='今天') {
      if (ctx.message==='今天') assert.equal(ctx.pendingOnce,undefined)
      return replyTool('conversation',{})
    }
    return replyTool('plan',{})
  })
  await d.send('明早七点查成都天气')
  await d.send('就今天吧，我还没睡')
  assert.equal(d.jobs.length,1)
  assert.equal(d.jobs[0].dueAt.getTime(),Date.parse('2026-12-02T07:00:00+08:00'))
  await d.send('明早九点把新闻整理给我')
  await d.send('我们聊点别的')
  await d.send('今天')
  assert.equal(d.jobs.length,1)
})

test('完成 Ruby 后，“今天还有什么任务”列出本人当晚剩余事项，单独追问展厅仍可按时送达', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'task-agenda-conversation-'))
  t.after(() => rm(dir, {recursive:true, force:true}))
  const at = hhmm => Date.parse('2026-12-02T' + hhmm + ':00+08:00')
  let now = at('19:18')
  t.mock.method(Date, 'now', () => now)
  const config = {value:structuredClone(defaults)}
  config.value.bot.privateAllowUsers = [owner, other]
  config.value.reminders.enabled = true
  const deliveries = [], replies = []
  let modelListReference = '今天'
  const qq = {canSendActive:true, sendPrivate:async (user,text) => deliveries.push({user,text})}
  const bot = new JiangysBot(config, {}, qq, {info(){},warn(){}}, {})
  bot.reminders.file = path.join(dir, 'reminders.json')
  bot.reminders.pacer.run = fn => fn()
  bot.reply = async (_,text) => replies.push(text)
  bot.ai = { async complete(messages, options) {
    const body = JSON.parse(messages[1].content)
    if (options.label === '编写定时任务提示词') return JSON.stringify({subject:body.content,prompt:'用一句话提醒用户'+body.content})
    if (options.label === '唤醒个人定时任务') return JSON.stringify({mode:'notify'})
    if (body.anchors?.rows) return '[[rows]]'
    if (body.anchors?.finished) return '[[finished]]已经完成了。'
    if (body.facts?.content) return '到点了，记得' + body.facts.content + '。'
    if (body.message === '今天的ruby实验已经做完了') {
      if (options.tools.some(tool => tool.function.name === 'tasks')) {
        return replyTool('tasks', {operation:'list', reference:'ruby实验'})
      }
      const source = body.checklists.find(group => group.items.includes('做Ruby实验'))
      return replyTool('checklist', {source:source.source, reference:'ruby实验',
        done:[{item:1, quote:'今天的ruby实验已经做完了'}]})
    }
    return replyTool('tasks', {operation:'list', reference:body.message.includes('展厅') ? '展厅整理展板' : modelListReference})
  }}
  const add = (user,content,due) => bot.reminders.add({user_id:user}, {content,dueAt:new Date(due)})
  const send = async text => {
    const before = replies.length
    await bot.runConversationTools({qqOfficial:true, user_id:owner, message_type:'private',receivedAt:now},text)
    assert.ok(replies.length > before)
    return replies.slice(before).join('\n')
  }
  await add(owner, '去展厅整理展板', at('19:20'))
  await add(owner, '做Ruby实验', at('19:20'))
  await add(owner, '提醒周六去画室上课', at('22:00'))
  await add(owner, '归还校园卡', Date.parse('2026-12-03T00:05:00+08:00'))
  await add(other, '领取档案袋', at('23:00'))
  const done = await send('今天的ruby实验已经做完了')
  assert.match(done,/ruby实验/i)
  assert.equal(bot.reminders.list(owner).length,3)
  // A router might copy a date, keep the previous subject, or omit the filter.
  for (const reference of ['今天', 'ruby实验', '']) {
    modelListReference = reference
    const agenda = await send('今天还有什么任务')
    assert.match(agenda,/展厅整理展板/)
    assert.match(agenda,/19:20/)
    assert.match(agenda,/画室上课/)
    assert.match(agenda,/22:00/)
    assert.doesNotMatch(agenda,/ruby|校园卡|档案袋/i)
  }
  const specific = await send('展厅整理展板呢')
  assert.match(specific,/展厅整理展板/)
  assert.doesNotMatch(specific,/画室上课|校园卡|档案袋|ruby/i)
  now = at('19:20')
  await bot.reminders.tick(now)
  assert.equal(deliveries.length,1)
  assert.equal(deliveries[0].user,owner)
  assert.match(deliveries[0].text,/展厅整理展板/)
  assert.equal(bot.reminders.list(owner).length,2)
})

test('任务概览只向模型提供只读列表，点名事项及生成训练计划仍由模型判断',async()=>{
  const ctx={privateChat:true,checklists:[],taskCatalog:[],recent:['今天的 Ruby 实验已经做完了']}
  const choices=[]
  const ai={async complete(_messages,options){
    const names=options.tools.map(t=>t.function.name)
    choices.push(names)
    if(names.length===1) assert.deepEqual(options.tools[0].function.parameters.properties.operation.enum,['list'])
    return replyTool('tasks',{operation:'list'})
  }}
  for(const text of ['今天还有什么任务','明天剩余的待办有哪些？','这周还有几项定时任务']) {
    await chooseConversationTools(ai,text,ctx)
    assert.deepEqual(choices.at(-1),['tasks'],text)
  }
  for(const text of ['今天我的算法训练任务有哪些','明天干什么','提醒我今天有个任务要做','展厅整理展板呢？']) {
    await chooseConversationTools(ai,text,ctx)
    assert.ok(choices.at(-1).includes('plan'),text)
  }
})

test('兼容模型返回未开放的工具时，明确进度只更新本人已匹配事项，概览仍只读',async()=>{
  const ctx={privateChat:true,checklists:[{source:1,items:['做 Ruby 实验']}],taskCatalog:[]}
  const ai={async complete(_messages,opts) {
    assert.deepEqual(opts.tools.map(t=>t.function.name),[opts.toolChoice])
    return replyTool('tasks',{operation:'cancel',reference:'展厅同步'})
  }}
  const [completion]=await chooseConversationTools(ai,'今天的ruby实验已经做完了',ctx)
  assert.equal(completion.name,'checklist')
  assert.deepEqual(completion.done,[{item:1,quote:'今天的ruby实验已经做完了'}])
  assert.deepEqual(await chooseConversationTools(ai,'今天还有什么任务',ctx),[{name:'tasks',operation:'list',args:''}])
})

test('官方私聊连续约定周五的两个提醒，追问早发原因只核对送达，重复约定不再创建',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'qq-reminder-follow-up-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const at=hhmm=>Date.parse('2026-12-02T'+hhmm+':00+08:00')
  let now=at('17:39')
  t.mock.method(Date,'now',()=>now)
  const config={value:structuredClone(defaults)}
  config.value.bot.privateAllowUsers=[owner]
  const memory=[],replies=[]
  const store={increment(){},appendConversation(){},addContext(_event,role,content){memory.push({role,content})},getContext(){return memory}}
  const bot=new JiangysBot(config,store,{}, {info(){},warn(){},error(_,message){throw Error(message)}},{})
  bot.reminders.file=path.join(dir,'reminders.json')
  bot.reply=async (_,text)=>replies.push(text)
  bot.ai={async complete(messages,options){
    if (options.tools) {
      // Reproduce a provider that tried to ask which checklist the user meant.
      assert.deepEqual(options.tools.map(tool=>tool.function.name),['remind'])
      return replyTool('checklist',{source:1})
    }
    if (options.label==='编写定时任务提示词') return JSON.stringify({subject:'画室上课',prompt:'提醒用户准备去画室上课。'})
    if (options.label==='理解自主计划') return '{"action":"none"}'
    const {anchors}=JSON.parse(messages[1].content)
    return Object.keys(anchors || {}).map(key=>'[['+key+']]').join(' ')
  }}
  const send=text=>bot.handleEvent({qqOfficial:true,message_type:'private',post_type:'message',user_id:owner,sender:{},message:text})
  await send('周五17:00提醒我去画室上课')
  now=at('17:40')
  await send('当天晚上22:00也要提醒我第二天早上9:00去画室上课')
  const expected=bot.reminders.list(owner)
  assert.deepEqual(expected.map(row=>row.dueAt),['2026-12-04T09:00:00.000Z','2026-12-04T14:00:00.000Z'])
  assert.match(expected[1].content,/周六.+9:00去画室上课/u)
  now=at('22:02')
  bot.reminders.rememberDelivery({id:'old',userId:owner,content:'周六早上9:00去画室上课',text:'记得周六早上9:00去画室上课。',
    dueAt:new Date(at('22:00')).toISOString(),deliveredAt:at('22:00')})
  await send('为什么突然提醒我周六早上去画室上课 不应该是周五晚上提醒我嘛')
  assert.deepEqual(bot.reminders.list(owner),expected)
  assert.match(replies.at(-1),/周三.*22:00/u)
  assert.doesNotMatch(replies.at(-1),/训练|待办/)
  await send('那你在周五晚上22:00提醒我周六早上去画室上课')
  assert.deepEqual(bot.reminders.list(owner),expected)
  assert.doesNotMatch(replies.at(-1),/哪一组|哪一条/)
})

test('引用、改期和只有时刻的续提醒交由各自的对话工具处理',async()=>{
  const ai={async complete(_messages,{tools}){
    const names=tools.map(tool=>tool.function.name)
    assert.ok(names.includes('tasks') && names.includes('checklist'))
    return replyTool('conversation',{})
  }}
  for (const text of ['如果周五17:00提醒我上课，会怎么样？','改到周五17:00提醒我上课','周五17:00提醒我','周五17:00提醒我这件事','周五17:00提醒我把两件事一起提醒']) {
    await chooseConversationTools(ai,text,{privateChat:true,checklists:[]})
  }
})

test('省略“提醒”的追问允许 AI 查看本人送达记录，群聊和其他人的同一句不暴露记录',async()=>{
  const at=Date.parse('2026-12-02T22:01:00+08:00')
  const dialog=setup([replyTool('delivery_explanation',{}),replyTool('conversation',{}),replyTool('conversation',{})],[],()=>at)
  dialog.bot.reminders.rememberDelivery({id:'last',userId:owner,content:'去画室上课',
    dueAt:new Date(at-60000).toISOString(),deliveredAt:at-60000,text:'记得去画室上课。'})
  await dialog.send('上课这条怎么这么早就来了')
  assert.match(dialog.replies.at(-1),/画室上课/)
  assert.ok(dialog.calls[0].tools.includes('delivery_explanation'))
  assert.deepEqual(dialog.commands,[])
  await dialog.send('上课这条怎么这么早就来了',other)
  await dialog.send('上课这条怎么这么早就来了',owner,'group')
  for (const call of dialog.calls.slice(1)) {
    assert.ok(!call.tools.includes('delivery_explanation'))
    assert.ok(!call.data.hasRecentDelivery)
  }
})

test('隔45分钟沿用私聊已保存的10:00，新事项独立落盘且忽略模型虚构的5月8日',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'reminder-same-clock-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  let now=Date.parse('2026-12-06T23:08:00+08:00')
  t.mock.method(Date,'now',()=>now)
  const config={value:structuredClone(defaults)}
  config.value.bot.privateAllowUsers=[owner,other]
  const bot=new JiangysBot(config,{}, {}, {info(){},warn(){}},{})
  bot.reminders.file=path.join(dir,'reminders.json')
  bot.reply=async()=>{}
  let receivedReference
  bot.ai={async complete(messages,options){
    const data=JSON.parse(messages[1].content)
    if (options.tools) {
      receivedReference=data.lastConfirmedReminder
      assert.deepEqual(options.tools.map(tool=>tool.function.name),['remind'])
      return replyTool('clarify',{topic:'remind',args:'你想在2026年5月8日的几点收到提醒？'})
    }
    if (options.label==='编写定时任务提示词') return JSON.stringify({subject:data.content,prompt:'提醒用户'+data.content})
    if (options.label==='理解自主计划') return '{"action":"none"}'
    return '[[when]]'
  }}
  const send=text=>bot.runConversationTools({message_type:'private',qqOfficial:true,user_id:owner,sender:{},receivedAt:now},text)
  const original='调整图书馆书目检索提示'
  const expected=new Date('2026-12-07T10:00:00+08:00').toISOString()
  await bot.reminders.add({message_type:'private',user_id:owner,receivedAt:now},{content:original,dueAt:new Date(expected)})
  now+=30*60000
  await bot.reminders.add({message_type:'private',user_id:other,receivedAt:now},{content:'其他人的安排',dueAt:new Date('2026-12-07T15:00:00+08:00')})
  now+=15*60000
  await send('明天同样的时间读书会的借阅量更新也需要进行提醒我')
  assert.equal(receivedReference.dueAt,expected)
  const rows=JSON.parse(await readFile(bot.reminders.file,'utf8')).tasks.filter(row=>row.userId===owner)
  assert.deepEqual(rows.map(row=>[row.content,row.dueAt]),[[original,expected],['读书会的借阅量更新',expected]])
  assert.equal(bot.reminderQuestions.has(owner),false)
})

test('没有可承接的实际时刻，只追问需要补充的时间，模型不能编造日期',async()=>{
  const now=Date.parse('2026-12-06T23:53:00+08:00')
  const dialog=setup([replyTool('clarify',{topic:'remind',args:'你想在2026年5月8日的几点收到提醒？'})],[],()=>now)
  await dialog.send('明天提醒我带伞')
  assert.equal(dialog.commands.length,0)
  assert.doesNotMatch(dialog.replies.at(-1),/5月|05-08/)
  assert.match(dialog.replies.at(-1),/几点/)
  dialog.bot.ai={complete:async()=>'那你在2026年5月8日的几点方便？'}
  assert.equal(await dialog.bot.reminderQuestionText('明天提醒我带伞','几点提醒你合适？'),'几点提醒你合适？')
})

test('指代两件事时保留清单工具；模型误选普通提醒也不能把指代词或猜测事项落盘',async()=>{
  const at=Date.parse('2026-12-06T23:53:00+08:00')
  const d=setup([replyTool('remind',{args:'2026-12-07 10:00 还伞'}),replyTool('remind',{args:'10:00 还书和取快递',continuation:true})],
    [sample('anchor','交作业','2026-12-07T02:00:00.000Z')],()=>at)
  d.bot.reminders.confirmedTimes.set(owner,{id:'anchor',dueAt:'2026-12-07T02:00:00.000Z',at:at-45*60000})
  await d.send('明天同样的时间提醒我这两件事')
  assert.ok(d.calls[0].tools.includes('checklist'))
  assert.equal(d.commands.length,0)
  assert.match(d.bot.reminderQuestions.get(owner).question,/哪些|哪一/)
  await d.send('还书和取快递')
  assert.equal(d.commands[0].parsed.content,'还书和取快递')
  assert.equal(d.commands[0].parsed.dueAt.toISOString(),'2026-12-07T02:00:00.000Z')
})

test('要求到点搜好新闻发链接时沿用本人上次确认的钟点，独立保存并执行 AI 委托',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'reminder-linked-news-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  let now=Date.parse('2026-12-06T23:08:00+08:00')
  t.mock.method(Date,'now',()=>now)
  const config={value:structuredClone(defaults)}
  config.value.bot.privateAllowUsers=[owner]
  const sent=[],generated=[]
  const bot=new JiangysBot(config,{}, {canSendActive:true,sendPrivate:async(_user,text)=>sent.push(text)}, {info(){},warn(){}},{})
  bot.reminders.file=path.join(dir,'reminders.json')
  bot.reminders.pacer.run=fn=>fn()
  bot.reply=async()=>{}
  bot.replySavedReminder=async()=>{}
  const original='明天同样的时间提醒我整理最新AI新闻，搜好了给我链接'
  const ten='2026-12-07T02:00:00.000Z'
  bot.ai={async complete(messages,options){
    const input=JSON.parse(messages[1].content)
    if(options.tools) return replyTool('remind',{args:original})
    if(options.label==='理解自主计划'){
      assert.equal(input.confirmedTime.dueAt,ten)
      return JSON.stringify({action:'once',mode:'headlines',summary:'整理最新AI新闻并附来源链接',whenEvidence:['明天','同样的时间']})
    }
    if(options.label==='编写定时任务提示词') return JSON.stringify({subject:input.content,prompt:'按事项要求准备适当的信息，向用户给出结果。'})
    if(options.label==='唤醒个人定时任务') return '{"mode":"job"}'
    return '[[when]]'
  }}
  await bot.reminders.add({message_type:'private',user_id:owner,receivedAt:now},{content:'交作业',dueAt:new Date(ten)})
  now+=45*60000
  await bot.runConversationTools({message_type:'private',qqOfficial:true,user_id:owner,sender:{},receivedAt:now},original)
  const rows=JSON.parse(await readFile(bot.reminders.file,'utf8')).tasks
  assert.equal(rows.length,2)
  assert.deepEqual(rows[1].job,{mode:'headlines',target:original,dayOffset:0})
  assert.equal(rows[1].dueAt,ten)
  bot.generatePlan=async(plan,{targetDate})=>{
    generated.push([plan.mode,plan.target,targetDate])
    return '新闻摘要与来源 https://example.org/report'
  }
  now=Date.parse(ten)
  await bot.reminders.tick(now)
  assert.deepEqual(generated,[['headlines',original,'2026-12-07']])
  assert.ok(sent.includes('新闻摘要与来源 https://example.org/report'))
})
