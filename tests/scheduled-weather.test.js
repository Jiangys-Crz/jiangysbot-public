import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {JiangysBot} from '../src/bot.js'
import {defaults} from '../src/config.js'
import {generateDailyPlan,interpretPlan} from '../src/dynamic-planning.js'
import {TrainingPlanService} from '../src/training-plans.js'
import {usesDatedPlan} from '../src/activity-slots.js'
import {scheduledForecast} from '../src/weather.js'

const owner = 'A'.repeat(32)
const date = '2026-12-08'
const slot = {time:'08:00',dayOffset:0,evidence:'08:00',calendarEvidence:'每天'}
const save = {action:'save',mode:'general',datedPlan:true,cadence:'daily',slots:[slot],summary:'播报天气'}
const model = response => ({complete:async()=>JSON.stringify(response)})

test('私聊天气订阅可以依次补时间和城市，每次到点使用真实的对应日预报',async t=>{
  const dir = await mkdtemp(path.join(tmpdir(),'scheduled-weather-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  let now = Date.parse(date+'T07:05:00+08:00')
  const config = {value:structuredClone(defaults)}
  config.value.bot.privateAllowUsers = [owner]
  config.value.weather.enabled = true
  const logger = {info(){}, warn(){}}
  const sent = [], replies = [], queries = []
  const adapter = {sendPrivate:async(id,text)=>{assert.equal(id,owner);sent.push(text)}}
  const plans = new TrainingPlanService(config,adapter,logger,{file:path.join(dir,'tasks.json'),clock:()=>now,
    draftTask:async()=>({subject:'每日天气',prompt:'查当前目标日的天气资料，简短告诉用户。'}),
    generate:(plan,ctx)=>bot.generatePlan(plan,ctx)})
  const bot = new JiangysBot(config,{users:{[owner]:{}}},adapter,logger,{},null,{trainingPlans:plans})
  bot.reply=async (_,text)=>replies.push(text)
  bot.replyNotice=async()=>{}
  let currentDate = date
  bot.weatherService.query=async city=>{
    queries.push(city)
    return {city:'成都市',forecast:[{date:currentDate,weather_day:'小雨'}]}
  }
  bot.ai={async complete(messages,opts){
    const input=JSON.parse(messages[1].content)
    if(opts.tools) return [{function:{name:'plan',arguments:JSON.stringify(input.pendingPlan?{continuation:true}:{})}}]
    if(opts.label==='理解自主计划') return JSON.stringify({...save,weatherCity:input.message==='成都'?'成都':'',slots:input.message.includes('每天')?[]:[slot]})
    if(opts.label==='规划本次任务与资料检索') return JSON.stringify({tools:[],focus:'天气'})
    assert.equal(opts.label,'生成本次个人计划')
    assert.equal(input.previous,'')
    assert.match(input.personalFacts[0].data.forecast,/小雨/u)
    assert.equal(input.personalFacts[0].data.date,currentDate)
    return JSON.stringify({message:'成都有小雨，出门记得带伞。',sources:[]})
  }}
  const send=text=>bot.runConversationTools({message_type:'private',qqOfficial:true,user_id:owner,sender:{},receivedAt:now},text)
  await send('每天发天气给我')
  assert.match(replies.at(-1),/几点/u)
  await send('08:00')
  assert.match(replies.at(-1),/哪个城市/u)
  assert.equal(plans.list().length,0)
  await send('成都')
  assert.equal(plans.list().length,1)
  const plan = plans.list()[0]
  assert.deepEqual([plan.mode,plan.datedPlan,plan.weatherCity,plan.slots[0].time],['general',false,'成都','08:00'])
  for (currentDate of [date,'2026-12-09']) {
    now=Date.parse(currentDate+'T08:00:01+08:00')
    await plans.tick(new Date(now))
  }
  assert.deepEqual(queries,['成都','成都'])
  assert.equal(sent.length,2)
  assert.match(sent[0],/小雨/u)
})

test('默认位置属于本人，规划模型无法引入用户未指定的城市；天气服务必须核对地点和日期',async()=>{
  const request='每天08:00告诉我天气'
  const plan=await interpretPlan(model({...save,weatherCity:'南京'}),request,{hasWeatherLocation:true})
  assert.equal(plan.action,'save')
  assert.equal(plan.weatherCity,undefined)
  assert.equal(usesDatedPlan({...plan,datedPlan:true}),false)
  assert.equal(usesDatedPlan({...plan,target:'根据天气安排跑步训练',datedPlan:true}),true)
  const config={value:structuredClone(defaults)}
  config.value.bot.privateAllowUsers=[owner]
  config.value.weather.enabled=true
  const store={users:{[owner]:{location:'杭州'}},async getUser(id){assert.equal(id,owner);return this.users[id]}}
  const bot=new JiangysBot(config,store,{}, {info(){},warn(){}}, {},null,{})
  let calls=0
  bot.ai={async complete(messages,opts){
    assert.equal(opts.label,'规划本次任务与资料检索')
    calls++
    return JSON.stringify({tools:[{type:'weather',city:'南京'}]})
  }}
  for(const bad of [
    {city:'杭州市',weather:'晴',forecast:[{date:'2026-12-07',weather_day:'暴雨'}]},
    {city:'南京市',forecast:[{date,weather_day:'大雪'}]},
    {city:'杭州',forecast:[{date}]},
  ]){
    bot.weatherService.query=async city=>{assert.equal(city,'杭州');return bad}
    const text=await bot.generatePlan({...plan,userId:owner},{date,targetDate:date})
    assert.match(text,/没能取得/u)
    assert.doesNotMatch(text,/暴雨|大雪|晴|南京/u)
  }
  assert.equal(calls,3)
  assert.equal(scheduledForecast({city:'杭州市',forecast:[{date,temp_min:0}]},'杭州',date).available,true)
  assert.match(await generateDailyPlan(model({tools:[]}),{},plan,{date,targetDate:date}),/暂不可用/u)
})
