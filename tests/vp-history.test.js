import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Store } from '../src/store.js'
import { VPHistoryDialog, extractVPChoices, readVPHistory } from '../src/vp-history.js'
import { chooseConversationTools } from '../src/conversation-tools.js'
import { defaults } from '../src/config.js'

const id='A'.repeat(32), other='B'.repeat(32)
const primary={title:'2024 ICPC 成都',url:'https://codeforces.com/gym/100001'}
const alternate={title:'2025 CCPC 南昌',url:'https://qoj.ac/contest/999'}
const today='2026-12-02'
const event={user_id:id,message_type:'private',receivedAt:Date.parse(today+'T11:00:00+08:00')}
const plan={targetDate:today,taskId:'one',text:[primary.title,primary.url,'',alternate.title,alternate.url].join('\n')}
const choose = (changes,replace=false) => ({action:'edit',items:changes,replace})
const from = (index,change='record') => ({index,change})
function harness(t) {
  const config={value:structuredClone(defaults)}, store=new Store(config,{info(){}})
  const messages=[], reads=[],lookups=[]
  const bot={store,config,logger:{warn(){}},privateAllowed:uid=>uid===id || uid===other,reply:async(_,text)=>messages.push(text),
    ai:{complete:async(msg,opt)=>{
      assert.equal(opt.tools[0].function.name,'vp_feedback')
      const payload=JSON.parse(msg[1].content)
      reads.push(payload)
      return [{function:{name:'vp_feedback',arguments:JSON.stringify(over.response(payload))}}]
    }},trainingPlans:{savedVPPlans:uid=>uid===id?[plan]:[],get:()=>({userId:id,mode:'training',taskId:'one',target:'周三打 VP'}),
      resolvePlan:async(p,context,opts)=>{lookups.push({p,context,opts});return '替换场次'}},
    followUpTopic(){return over.topic},rememberTopic(_,topic){over.topic={...topic,at:Date.now()}},
    handleAssistantCommand:async(_,command,query)=>lookups.push({command,query})}
  const over={response:()=>({action:'list'})}
  const dialog = new VPHistoryDialog(bot)
  return {over,dialog,bot,store,messages,reads,lookups}
}

test('多个 VP 本人逐项记入、去重纠正、重启读取；群聊和其他账号隔离',async t=>{
  const {over,dialog,store,messages,reads}=harness(t)
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'jb-vp-history-'))
  t.after(()=>fs.rm(dir,{recursive:true,force:true}))
  store.usersFile=path.join(dir,'profiles.json')
  over.response=()=>choose([{quote:'2023 ICPC 南京',change:'record'},{quote:'2024 CCPC 郑州',change:'record'}])
  await dialog.handle(event,'我之前打过2023 ICPC 南京和2024 CCPC 郑州')
  await dialog.handle(event,'我之前打过2023 ICPC 南京和2024 CCPC 郑州')
  assert.deepEqual(readVPHistory(store,id).map(c=>c.title),['2023 ICPC 南京','2024 CCPC 郑州'])
  over.response = p=>choose([from(p.catalog.find(c=>c.title==='2024 CCPC 郑州').index,'forget'),{quote:'2025 CCPC 郑州',change:'record'}])
  await dialog.handle(event,'记错了，我做的是2025 CCPC 郑州，不是2024 CCPC 郑州')
  const onDisk=JSON.parse(await fs.readFile(store.usersFile,'utf8'))
  store.users={[id]:store.normalizeUser(onDisk[id])}
  assert.deepEqual(readVPHistory(store,id).map(c=>c.title),['2023 ICPC 南京','2025 CCPC 郑州'])
  over.response=()=>({action:'list'})
  await dialog.handle({...event,user_id:other},'我打过哪些 VP')
  assert.deepEqual(reads.at(-1).catalog,[])
  assert.doesNotMatch(messages.at(-1),/南京|郑州/)
  const count=reads.length
  await dialog.handle({...event,message_type:'group'},'我打过什么')
  assert.equal(count,reads.length)
})

test('已打过主选会替换对应日期和任务，刚刚完成的反馈只记一场',async t=>{
  const {over,dialog,store,messages,lookups} = harness(t)
  store.saveUsers=async()=>{}
  const lines=extractVPChoices(plan.text)
  assert.deepEqual(lines,[primary,alternate])
  over.response=()=>choose([from(1)],true)
  await dialog.handle(event,'主选以前打过了，备选没打过')
  assert.deepEqual(readVPHistory(store,id),[primary])
  assert.deepEqual(lookups[0].context,{date:today,targetDate:today,excludeUrls:[primary.url]})
  assert.deepEqual(lookups[0].opts,{refresh:true})
  assert.equal(lookups[0].p.taskId,'one')
  assert.match(messages.at(-1),/替换场次/)
  over.response=()=>choose([from(2)],true)
  await dialog.handle(event,'我刚打完备选 VP')
  assert.deepEqual(readVPHistory(store,id),[primary,alternate])
  assert.equal(lookups.length,1)
})

test('直接推荐的指代支持追问并跨重启复用，不改变定时计划；存盘失败不确认完成',async t=>{
  const {over,dialog,store,messages,lookups} = harness(t)
  store.saveUsers=async()=>{}
  await dialog.rememberLookup(event,'ICPC',[primary,alternate])
  over.topic=null
  store.users[id]=store.normalizeUser(store.users[id])
  over.response=()=>({action:'clarify',question:'你说的是成都还是南昌那场？'})
  await dialog.handle(event,'有一个我以前做过')
  assert.match(messages.at(-1),/成都还是南昌/)
  assert.deepEqual(readVPHistory(store,id),[])
  over.response=p=>{
    assert.match(p.previousQuestion,/成都还是南昌/)
    assert.equal(p.catalog[1].origin,'vp')
    return choose([from(2)],true)
  }
  await dialog.handle(event,'南昌那场',true)
  assert.deepEqual(readVPHistory(store,id),[alternate])
  assert.deepEqual(lookups,[{command:'vp',query:'ICPC'}])
  const before=messages.length
  store.saveUsers=async()=>{throw Error('disk offline')}
  over.response=()=>choose([from(1)])
  await assert.rejects(dialog.handle(event,'成都也做完了'),/disk offline/)
  assert.deepEqual(readVPHistory(store,id),[alternate])
  assert.equal(messages.length,before)
})

test('官方路由仅在私聊提供 VP 完成反馈工具',async()=>{
  const mock = {async complete(_msg,opts){
    const allowed=opts.tools.some(t=>t.function.name==='vp_history')
    return [{function:{name:allowed?'vp_history':'conversation',arguments:'{}'}}]
  }}
  assert.equal((await chooseConversationTools(mock,'两场都打完了',{privateChat:true}))[0].name,'vp_history')
  assert.equal((await chooseConversationTools(mock,'两场都打完了',{privateChat:false}))[0].name,'conversation')
})

test('多场并列时两种省略说法都要追问，只有用户指明后才能登记并换场',async t=>{
  const {over,dialog,store,lookups,messages}=harness(t)
  store.saveUsers=async()=>{}
  await dialog.rememberLookup(event,'区域赛',[primary,alternate])
  over.response=()=>choose([from(1)],true)
  for (const message of ['这场我打过了','我以前打过其中一场']) {
    await dialog.handle(event,message)
    assert.ok(dialog.pending(id),message)
    assert.deepEqual(readVPHistory(store,id),[],message)
    assert.deepEqual(lookups,[],message)
    assert.match(messages.at(-1),/成都/)
    assert.match(messages.at(-1),/南昌/)
  }
  over.response=()=>choose([from(2)],true)
  await dialog.handle(event,'是南昌那场',true)
  assert.deepEqual(readVPHistory(store,id),[alternate])
  assert.deepEqual(lookups,[{command:'vp',query:'区域赛'}])
})

test('场次追问之后的独立完成报告只处理本句',async t=>{
  const {over,dialog,store,reads,lookups}=harness(t)
  store.saveUsers=async()=>{}
  over.response=()=>({action:'clarify',question:'你指的是哪一场？'})
  await dialog.handle(event,'我以前就打过其中一个，给我换一场')
  assert.ok(dialog.pending(id))
  const title='2023 ICPC 南京'
  over.response=()=>choose([{quote:title,change:'record'}])
  await dialog.handle(event,'我刚打完'+title)
  assert.equal(reads.at(-1).previousRequest,undefined)
  assert.equal(reads.at(-1).previousQuestion,undefined)
  assert.equal(dialog.pending(id),null)
  assert.deepEqual(readVPHistory(store,id),[{title}])
  assert.deepEqual(lookups,[])
})

test('点名明天的主选时只换该任务明天的快照',async t=>{
  const {over,dialog,bot,store,lookups}=harness(t)
  store.saveUsers=async()=>{}
  const tomorrow='2026-12-03'
  const next={title:'2024 ICPC 南京',url:'https://qoj.ac/contest/1200'}
  const nextPlan={targetDate:tomorrow,taskId:'two',text:next.title+'\n'+next.url}
  bot.trainingPlans.savedVPPlans=()=>[plan,nextPlan]
  bot.trainingPlans.get=(user,mode,taskId)=>({userId:user,mode,taskId,target:'下午训练'})
  bot.rememberTopic(event,{kind:'training',targetDate:today,taskId:'one'})
  over.response=({catalog})=>{
    const row=catalog.find(c=>c.date===tomorrow)
    assert.equal(row.current,false)
    return {...choose([from(row.index)],true),dateEvidence:'明天'}
  }
  await dialog.handle(event,'明天安排的主选我早就打过了')
  assert.deepEqual(readVPHistory(store,id),[next])
  assert.equal(lookups.length,1)
  assert.equal(lookups[0].p.taskId,'two')
  assert.equal(lookups[0].p.refresh,true)
  assert.deepEqual(lookups[0].context,{date:today,targetDate:tomorrow,excludeUrls:[next.url]})
})

test('中文自报名与官方英文赛名跨平台合并，镜像入口可单独撤销且保留同年热身赛',async t=>{
  const {over,dialog,store,bot}=harness(t)
  store.saveUsers=async()=>{}
  bot.trainingPlans.savedVPPlans=()=>[]
  const title='2024 ICPC 成都'
  const warmup='2024 ICPC 成都热身赛'
  over.response=()=>choose([title,warmup].map(quote=>({quote,change:'record'})))
  await dialog.handle(event,'我打过'+title+'，也打过'+warmup)
  const english='The 2024 ICPC Asia Chengdu Regional Contest'
  const qoj='https://qoj.ac/contest/1200'
  const counterpart={title:english,url:primary.url,aliasUrls:[qoj]}
  await dialog.rememberLookup(event,'成都区域赛',[counterpart])
  over.response=()=>choose([from(1)])
  await dialog.handle(event,'成都区域赛我完成了')
  const records=readVPHistory(store,id)
  assert.equal(records.length,2)
  const main=records.find(c=>c.title===title)
  assert.equal(main.url,primary.url)
  assert.ok(main.aliases.includes(english))
  assert.ok(main.aliasUrls.includes(qoj))
  const mirror='https://contest.ucup.ac/contest/1200'
  over.response=()=>choose([{quote:mirror,change:'forget'}])
  await dialog.handle(event,'记错了，我还没打过 '+mirror)
  assert.deepEqual(readVPHistory(store,id),[{title:warmup}])
})
