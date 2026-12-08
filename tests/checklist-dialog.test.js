import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { JiangysBot } from '../src/bot.js'
import { defaults } from '../src/config.js'

const owner='A'.repeat(32), guest='B'.repeat(32)
const clock=(time,day='04')=>Date.parse('2026-12-'+day+'T'+time+':00+08:00')
async function fixture(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'checklist-dialog-'))
  const config={value:structuredClone(defaults)}
  config.value.bot.privateAllowUsers=[owner,guest]
  config.value.reminders.enabled=true
  let route,modelContext
  const replies=[], sent=[]
  function boot() {
    const adapter={canSendActive:true,sendPrivate:async(user,text)=>sent.push({user,text})}
    const bot=new JiangysBot(config,{},adapter,{info(){},warn(){}},{})
    bot.reminders.file=path.join(dir,'reminders.json')
    bot.reminders.pacer.run=fn=>fn()
    bot.ai={async complete(messages,options) {
      const body=JSON.parse(messages[1].content)
      if (options.label === '编写定时任务提示词') return JSON.stringify({subject:body.content, prompt:'提醒用户处理'+body.content})
      if (options.tools) {
        modelContext=body
        return [{function:{name:'checklist',arguments:JSON.stringify(route)}}]
      }
      if (body.anchors?.first) return '记得处理[[first]]'+(body.anchors.second ? '和[[second]]' : '')+'。'
      if (body.anchors?.items) return '到点了，记得处理这些待办。\n[[items]]'
      throw Error('使用事实回执')
    }}
    bot.reply=async(_,s)=>replies.push(s)
    return bot
  }
  let bot=boot()
  t.after(async()=>{clearInterval(bot.reminders.timer);await fs.rm(dir,{recursive:true,force:true})})
  return {get bot(){return bot},get input(){return modelContext},sent,replies,
    async ask(text,call,at,user=owner) {
      route=call
      await bot.runConversationTools({message_type:'private',qqOfficial:true,user_id:user,receivedAt:at},text)
      return replies.at(-1)
    },
    async restart(){clearInterval(bot.reminders.timer);bot=boot();await bot.reminders.init();clearInterval(bot.reminders.timer)}
  }
}

test('同一分钟送达三项后，按名称把课程总结挪到13点，保留原事项和另外两项的回执',async t=>{
  const f=await fixture(t), at=clock('10:00')
  t.mock.method(Date,'now',()=>at)
  const reminders=f.bot.reminders
  reminders.compose=async facts=>facts.content
  const text=['总结画室课程并记录课时数','更新画室目录借阅提示','核对借阅量']
  for (const content of text) await reminders.add({user_id:owner},{content,dueAt:new Date(at)})
  await reminders.tick(at)
  assert.equal(f.sent.length,3)
  await f.restart()
  const reply=await f.ask('画室课程总结调整到13:00',{},at+40000)
  assert.match(reply,/13:00/)
  assert.match(reply,/课时数/)
  assert.doesNotMatch(reply,/上课日期|哪一节|借阅量/)
  const [only]=f.bot.reminders.list(owner)
  assert.equal(only.content,text[0])
  assert.equal(Date.parse(only.dueAt),clock('13:00'))
  assert.deepEqual(f.bot.reminders.deliveryHistoryFor(owner,at+42000).map(r=>r.content).sort(),[...text].sort())
  await f.ask('画室课程总结调整到13:00',{source:1,reference:'画室课程总结',when:'13:00'},at+43000)
  assert.equal(f.bot.reminders.list(owner).length,1)
  assert.equal(f.bot.reminders.list(owner)[0].id,only.id)
})

test('同名提醒先选择，周期提醒只加一次',async t=>{
  const f=await fixture(t), now=clock('10:00')
  t.mock.method(Date,'now',()=>now)
  const r=f.bot.reminders
  r.compose=async facts=>facts.content
  const recurring=await r.add({user_id:owner},{content:'核对课程总结',dueAt:new Date(now),recurrence:{kind:'daily',hour:10,minute:0}})
  const second=await r.add({user_id:owner},{content:'提交课程总结',dueAt:new Date(now)})
  await r.tick(now)
  const [series]=r.list(owner)
  assert.equal(series.id,recurring.id)
  const reply=await f.ask('课程总结改到13:00',{},now+20000)
  assert.match(reply,/1\. .*课程总结/)
  assert.equal(r.list(owner).length,1)
  const index=reply.split('\n').find(line=>line.includes('核对')).match(/^([12])/)[1]
  await f.ask('第'+index+'个',{},now+30000)
  const tasks=r.list(owner)
  assert.equal(tasks.length,2)
  assert.equal(tasks[0].content,recurring.content)
  assert.equal(tasks[0].recurrence,null)
  assert.equal(Date.parse(tasks[0].dueAt),clock('13:00'))
  assert.notEqual(tasks[0].id,recurring.id)
  assert.equal(tasks[1],series)
  assert.equal(Date.parse(series.dueAt),clock('10:00','05'))
  assert.ok(r.namedChecklistSources(owner,now+31000).some(row=>row.id===second.id))
})

test('已送达清单中只改统计学作业，13点单独提醒，保留读书会PPT的原记录',async t=>{
  const f=await fixture(t), now=clock('10:00'), r=f.bot.reminders
  t.mock.method(Date,'now',()=>now)
  r.compose=async facts=>facts.content
  const items=['统计学作业','读书会PPT']
  const original=await r.replaceChecklist({user_id:owner},null,items,new Date(now),now-1)
  await r.tick(now)
  const reply=await f.ask('统计学作业改到13:00',{},now+10000)
  assert.match(reply,/单独提醒哪一件/)
  assert.deepEqual(r.list(owner),[])
  await f.ask('第一项',{},now+20000)
  const [task]=r.list(owner)
  assert.notEqual(task.id,original.id)
  assert.deepEqual(task.items,['统计学作业'])
  assert.doesNotMatch(task.prompt,/读书会PPT/)
  assert.equal(Date.parse(task.dueAt),clock('13:00'))
  assert.deepEqual(r.namedChecklistSources(owner,now+30000).find(row=>row.id===original.id).items,items)
  await r.tick(clock('13:00'))
  assert.deepEqual(f.sent.map(msg=>msg.text),['统计学作业、读书会PPT','统计学作业'])
})

test('单条提醒和同主题的组合清单都已送达时，先分清来源',async t=>{
  const f=await fixture(t), now=clock('10:00'), r=f.bot.reminders
  t.mock.method(Date,'now',()=>now)
  r.compose=async facts=>facts.content
  await r.replaceChecklist({user_id:owner},null,['统计学作业','读书会PPT'],new Date(now),now-1)
  await r.add({user_id:owner},{content:'上交统计学作业',dueAt:new Date(now)})
  await r.tick(now)
  const reply=await f.ask('统计学作业改到13:00',{},now+10000)
  assert.match(reply,/有几条提醒都符合/)
  const combined=reply.split('\n').find(line=>line.includes('读书会PPT')).match(/^(\d+)/)[1]
  assert.match(await f.ask('第'+combined+'个',{},now+20000),/单独提醒哪一件/)
  assert.deepEqual(r.list(owner),[])
  await f.ask('统计学作业',{},now+30000)
  assert.deepEqual(r.list(owner).map(row=>row.items),[['统计学作业']])
})

test('旧回执也可明确选中，否定和询问不直接改时间，调课选项优先',async t=>{
  const f=await fixture(t), now=clock('10:00'), r=f.bot.reminders
  t.mock.method(Date,'now',()=>now)
  const receipt={id:'old',userId:owner,content:'总结画室课程并记录课时数',dueAt:new Date(now).toISOString(),deliveredAt:now,text:'记得记录课时数'}
  r.deliveryHistory.set(owner,[receipt])
  await f.ask('不想把画室课程总结改到13:00',{},now+10000)
  assert.deepEqual(r.list(owner),[])
  assert.match(await f.ask('能不能把画室课程总结改到13:00？',{},now+20000),/确定|确认/)
  assert.deepEqual(r.list(owner),[])
  // A response already handled by an active course dialog cannot authorize a later retime.
  const course=t.mock.method(f.bot.courseChanges,'handle',async (_event,text)=>text==='第二个')
  await f.ask('第二个',{},now+21000)
  await f.ask('确认',{source:0},now+22000)
  assert.deepEqual(r.list(owner),[])
  course.mock.restore()
  await f.ask('画室课程总结调整到13:00',{},now+23000)
  assert.equal(Date.parse(r.list(owner)[0].dueAt),clock('13:00'))
  await assert.rejects(r.replaceChecklist({user_id:owner},receipt,[receipt.content],new Date(clock('14:00')),now+30000),/已经变化/)
})

test('改期并追加两件事、移除已完成、重启后只给钟点续提醒，整轮不复活完成项',async t=>{
  const f=await fixture(t)
  t.mock.method(Date,'now',()=>clock('08:00'))
  const original=await f.bot.reminders.add({user_id:owner},{content:'改进照片保存',dueAt:new Date(clock('10:00'))})
  const moved=await f.ask('照片的提醒移到下午，然后提醒我写报告和准备海报',
    {source:1,reference:'照片',add:['写报告','准备海报'],when:'下午'},clock('08:00'))
  assert.match(moved,/15:00/)
  const [one]=f.bot.reminders.list(owner)
  assert.equal(one.id,original.id)
  assert.equal(Date.parse(one.dueAt),clock('15:00'))
  assert.deepEqual(one.items,['改进照片保存','写报告','准备海报'])
  await f.bot.reminders.tick(clock('10:00'))
  assert.equal(f.sent.length,0)
  await f.bot.reminders.tick(clock('15:00'))
  assert.equal(f.sent.length,1)
  const receipt=await f.ask('照片改进做完了，报告海报还没完，等一会儿提醒我',
    {source:1,reference:'照片、报告、海报',done:[{item:1,quote:'照片改进做完了'}],when:'等一会儿提醒我'},clock('17:43'))
  assert.match(receipt,/18:13/)
  await f.bot.reminders.tick(clock('18:13'))
  assert.match(f.sent[1].text,/写报告[\s\S]*准备海报/)
  assert.doesNotMatch(f.sent[1].text,/照片/)
  await f.restart()
  const answersBefore=f.replies.length
  const confirmed=await f.ask('21:00',{source:0,add:['模型猜测事项']},clock('18:14'))
  assert.equal(f.replies.length,answersBefore+1)
  assert.match(confirmed,/21:00/)
  assert.doesNotMatch(confirmed,/照片|猜测|[?？]/)
  const [later]=f.bot.reminders.list(owner)
  assert.deepEqual(later.items,['写报告','准备海报'])
  assert.equal(Date.parse(later.dueAt),clock('21:00'))
  assert.equal(f.bot.reminders.checklistSources(guest,clock('18:14')).length,0)
  await f.bot.reminders.tick(clock('21:00'))
  assert.equal(f.sent.length,3)
  assert.doesNotMatch(f.sent[2].text,/照片/)
})

test('凌晨接续已送达事项先确认日期；一组里的未完成项不能被误记为完成',async t=>{
  const f=await fixture(t)
  const r=f.bot.reminders
  const at=clock('23:48')
  const row=await r.replaceChecklist({user_id:owner},null,['写报告','画草图'],new Date(at),at-1000)
  await r.tick(at)
  await f.ask('08:00提醒我',{source:1,when:'08:00'},clock('00:05','05'))
  assert.match(f.replies.at(-1),/今天.*明天/)
  assert.deepEqual(r.list(owner),[])
  await f.ask('今天',{},clock('00:06','05'))
  assert.equal(Date.parse(r.list(owner)[0].dueAt),clock('08:00','05'))
  const current=r.list(owner)[0]
  await f.ask('写报告还没做完，下午提醒我',{source:1,reference:'报告',when:'下午',done:[{item:1,quote:'写报告还没做完'}]},clock('07:00','05'))
  assert.equal(r.list(owner)[0],current)
  await assert.rejects(r.replaceChecklist({user_id:guest},row,['画草图'],new Date(at+10000),at),/原提醒已经变化/)
})

test('并发调整同一清单只提交一个版本，写入失败不删除原提醒',async t=>{
  const f=await fixture(t), r=f.bot.reminders, user={user_id:owner}, due=new Date(clock('15:00'))
  const first=await r.add(user,{content:'买书',dueAt:due})
  const write=r.save.bind(r)
  r.save=async()=>{throw Error('写入失败')}
  await assert.rejects(r.replaceChecklist(user,first,['买书','买笔'],due,+due-1),/写入失败/)
  assert.deepEqual(r.list(owner),[first])
  r.save=write
  const changes=await Promise.allSettled([1,2].map(i=>r.replaceChecklist(user,first,['买书','物品'+i],due,+due-1)))
  assert.equal(changes.filter(x=>x.status==='fulfilled').length,1)
  assert.equal(r.list(owner).length,1)
})


test('给次日待办换到下午同时加事项，延用原预约日期',async t=>{
  const f=await fixture(t)
  await f.bot.reminders.add({user_id:owner},{content:'取包裹',dueAt:new Date(clock('10:00','05'))})
  await f.ask('取包裹挪到下午，再加上还书',{source:1,reference:'包裹',add:['还书'],when:'下午'},clock('08:00'))
  const [saved]=f.bot.reminders.list(owner)
  assert.equal(Date.parse(saved.dueAt),clock('15:00','05'))
  assert.deepEqual(saved.items,['取包裹','还书'])
})


test('同类待办不能只靠共同的“作业”被完成，近似同名要明确是哪项',async t=>{
  const f=await fixture(t), at=clock('08:00'), due=new Date(clock('10:00'))
  await f.bot.reminders.replaceChecklist({user_id:owner},null,['做高数作业','做统计学作业'],due,at)
  await f.ask('统计作业做完了，等会儿提醒我',{source:1,reference:'统计',done:[{item:1,quote:'统计作业做完了'}],when:'等会儿'},at)
  assert.deepEqual(f.bot.reminders.list(owner)[0].items,['做高数作业','做统计学作业'])
  assert.match(f.replies.at(-1),/哪件事/)
  await f.ask('作业做完了，等会儿提醒我',{source:1,reference:'作业',done:[{item:1,quote:'作业做完了'}],when:'等会儿'},at)
  assert.deepEqual(f.bot.reminders.list(owner)[0].items,['做高数作业','做统计学作业'])
  await f.ask('统计作业做完了，等会儿提醒我',{source:1,reference:'统计',done:[{item:2,quote:'统计作业做完了'}],when:'等会儿'},at)
  assert.deepEqual(f.bot.reminders.list(owner)[0].items,['做高数作业'])
})

test('简短时刻只承接最近这次通知，换话题或其他用户没有授权更改',async t=>{
  const f=await fixture(t), r=f.bot.reminders
  const at=clock('18:15')
  await r.replaceChecklist({user_id:owner},null,['写报告','准备海报'],new Date(at),at-1000)
  await r.tick(at)
  const context=(user,text,time)=>f.bot.checklistDialog.context({user_id:user,message_type:'private',receivedAt:time},text,true)
  assert.equal(!!context(guest,'21:00',at+1000).repeat,false)
  assert.equal(!!context(owner,'我们聊别的事',at+2000).repeat,false)
  assert.equal(!!context(owner,'21:00',at+3000).repeat,false)
  assert.equal(!!context(owner,'21:00',at+3600000).repeat,false)
})

test('新建多项待办和明确向原清单追加都能承接刚确认的时间',async t=>{
  const f=await fixture(t)
  const now=clock('16:30'), due=clock('19:20')
  const event={message_type:'private',user_id:owner,receivedAt:now}
  const old=await f.bot.reminders.add(event,{content:'去展厅整理展板',dueAt:new Date(due)})
  const first=await f.ask('另外提醒我做Ruby实验和还书，晚上差不多也是这个时候，一起提醒',
    {source:0,add:['做Ruby实验','还书'],when:'晚上'},now+60000)
  assert.match(first,/19:20/)
  assert.equal(f.bot.reminders.taskFor(owner,old.id).content,'去展厅整理展板')
  const list=f.bot.reminders.list(owner).find(task=>task.items)
  assert.deepEqual(list.items,['做Ruby实验','还书'])
  const index=f.bot.reminders.checklistSources(owner,now+120000).findIndex(task=>task.id===list.id)+1
  const next=await f.ask('把笔记也加到还书的清单，跟上一条一个时间',
    {source:index,reference:'还书',add:['笔记'],when:'跟上一条一个时间'},now+120000)
  assert.match(next,/19:20/)
  assert.deepEqual(f.bot.reminders.taskFor(owner,list.id).items,['做Ruby实验','还书','笔记'])
  assert.equal(f.bot.reminders.list(owner).length,2)
})

test('新清单缺时点时可单独回答同一时间，其他人的确认无法借用',async t=>{
  const f=await fixture(t), now=clock('16:30')
  await f.bot.reminders.add({message_type:'private',user_id:owner,receivedAt:now},{content:'去展厅',dueAt:new Date(clock('19:20'))})
  for (const id of [owner,guest]) {
    await f.ask('提醒我做实验和还书，一起提醒',{source:0,add:['做实验','还书']},now+30000,id)
    const reply=await f.ask('跟刚才差不多',{},now+60000,id)
    if (id===owner) {
      assert.match(reply,/19:20/)
      assert.deepEqual(f.bot.reminders.list(owner).find(task=>task.items)?.items,['做实验','还书'])
    } else {
      assert.match(reply,/几点|时间/)
      assert.deepEqual(f.bot.reminders.list(guest),[])
    }
  }
})

test('模型只截取了肯定短语时，完整的否定、假设或问题不会标记完成',async t=>{
  const f=await fixture(t), at=clock('08:00'), due=new Date(clock('10:00'))
  const reminder=await f.bot.reminders.add({user_id:owner},{content:'做Ruby实验',dueAt:due})
  for(const text of ['Ruby实验已经做完了吗？','如果Ruby实验已经做完了怎么办','没说Ruby实验已经做完了','听说Ruby实验已经做完了']) {
    await f.ask(text,{source:1,reference:'Ruby实验',done:[{item:1,quote:'Ruby实验已经做完了'}]},at)
    assert.equal(f.bot.reminders.list(owner)[0]?.id,reminder.id,text)
  }
})
