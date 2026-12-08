import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { TrainingPlanService, trainingPlanInput, trainingMessageForDate, compactSavedTraining } from '../src/training-plans.js'

const userId = '0123456789ABCDEF0123456789ABCDEF'
const logger = { info() {}, warn() {} }
const formatTime = (day, time) => Date.parse(`2026-12-${day}T${time}:00+08:00`)
const slots = [{ time: '09:00', dayOffset: 0 }, { time: '21:00', dayOffset: 1 }]
const target = '周一和周三下午打 ICPC 或 CCPC，其余日子安排算法练习，每天早上九点和前一晚九点发计划'
const practiceUrl = 'https://codeforces.com/problemset/problem/2120/B'

async function fixture(t, initialTime = formatTime('01', '08:55')) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-training-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'training.json')
  let now = initialTime
  const services = []
  const config = { value: { trainingPlans: { enabled: true, retryIntervalSeconds: 60 } } }
  t.after(() => services.forEach((service) => clearInterval(service.timer)))
  return {
    file, config,
    setTime: (time) => { now = time },
    make: (adapter, generate, review = async () => {}) => {
      const service = new TrainingPlanService(config, adapter, logger, { file, clock: () => now, generate, review })
      services.push(service)
      return service
    },
  }
}

test('定时计划验证时间和目标日偏移，兼容单时间输入', () => {
  const input = trainingPlanInput({ time: '9:30', target: '练习动态规划', platform: 'CF', difficulty: 'Div. 2', planText: '先做赛题 https://unverified.example/round\n再复盘' })
  assert.equal(input.mode, 'training')
  assert.equal(input.time, '09:30')
  assert.deepEqual(input.slots, [{ time: '09:30', dayOffset: 0 }])
  assert.equal(input.platform, 'codeforces')
  assert.equal(input.difficulty, 'Div. 2')
  assert.equal(input.planText, '先做赛题 \n再复盘')
  assert.throws(() => trainingPlanInput({ time: '24:00', target }), /北京时间/)
  assert.throws(() => trainingPlanInput({ time: '09:00', target, platform: 'other' }), /Codeforces/)
  assert.throws(() => trainingPlanInput({ slots: [{ time: '01:00', weekdays: [8] }], target }), /星期/)
  assert.throws(() => trainingPlanInput({ slots: [{ time: '01:00', dayOffset: 2 }], target }), /计划日期/)
})

test('训练送达日只改变日期称呼，前晚和当天的正文与链接相同', () => {
  const body=' · 训练安排\n\n上一轮没补完就继续。\nhttps://codeforces.com/problemset/problem/1000/A'
  const text='2026-12-02 周三'+body
  assert.equal(trainingMessageForDate(text,'2026-12-02','2026-12-01'),'明天（12月2日，周三）'+body)
  assert.equal(trainingMessageForDate(text,'2026-12-02','2026-12-02'),'今天（12月2日，周三）'+body)
})

test('晚间生成次日计划，次日早间复核并原样发送，重启与主动查询共用同一份正文', async t => {
  const { make, setTime } = await fixture(t)
  const requests = [], reviews = [], sent = []
  const adapter = { sendPrivate: async (id, text) => { assert.equal(id, userId); sent.push(text) } }
  const generate = async (plan, context) => {
    requests.push(context)
    assert.equal(plan.target, target)
    return `${context.targetDate} 本次的训练安排 ${requests.length}\n${practiceUrl}`
  }
  const service = make(adapter, generate)
  await service.start(userId, { target, slots })
  await service.tick()
  assert.equal(sent.length, 0)
  setTime(formatTime('01', '09:00'))
  await Promise.all([service.tick(), service.tick()])
  assert.equal(sent.length, 1)
  assert.equal(requests[0].targetDate, '2026-12-01')
  setTime(formatTime('01', '21:00'))
  await service.tick()
  assert.deepEqual(requests[1].excludeUrls, [practiceUrl])
  assert.equal(requests[1].slot.dayOffset, 1)
  assert.equal(requests[1].targetDate, '2026-12-02')
  assert.equal(requests[1].previousTraining.text,sent[0])
  assert.equal(requests[1].previous, '')
  clearInterval(service.timer)
  const restarted = make(adapter, generate, async (plan, context) => { reviews.push(context); return '模型建议替换正文' })
  await restarted.init()
  assert.equal(sent.length, 2)
  setTime(formatTime('02', '09:00'))
  await restarted.tick()
  assert.equal(reviews[0].targetDate, '2026-12-02')
  assert.equal(reviews[0].previous, sent[1])
  assert.deepEqual(reviews[0].excludeUrls, [])
  assert.equal(sent[2], sent[1])
  assert.equal(await restarted.resolvePlan(restarted.get(userId), { targetDate: '2026-12-02' }), sent[1])
  assert.equal(requests.length, 2)
})

test('只查已保存的简版时，目标日没有计划就返回空', async t => {
  const { make } = await fixture(t)
  const service = make({}, () => assert.fail('只读查询不应生成计划'))
  const result = await service.resolvePlan({ userId }, { targetDate: '2026-12-02' }, { existingOnly: true })
  assert.equal(result, null)
  assert.equal(service.dated.size, 0)
})

test('已推送 VP 的时间经重启保留，未发送的预览和其他用户的计划不会冒充当前推荐', async t => {
  const {file,make,setTime} = await fixture(t)
  const generate = async (_plan,context) => context.targetDate + ' ICPC 成都\nhttps://qoj.ac/contest/41'
  const service = make({sendPrivate:async()=>{}},generate)
  const other = 'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF'
  const plan = await service.start(userId,{target,slots})
  await service.resolvePlan({userId:other},{targetDate:'2026-12-02'})
  await service.resolvePlan(plan,{targetDate:'2026-12-03'})
  setTime(formatTime('01','21:00'))
  await service.tick()
  const reopened = make({},generate)
  await reopened.init({start:false})
  const saved = reopened.savedVPPlans(userId)
  assert.equal(saved.find(x=>x.targetDate==='2026-12-02').lastDeliveredAt,formatTime('01','21:00'))
  assert.equal(saved.find(x=>x.targetDate==='2026-12-03').lastDeliveredAt,undefined)
  assert.equal(reopened.savedVPPlans(other).length,1)
  assert.equal(reopened.savedVPPlans(other)[0].lastDeliveredAt,undefined)
  const legacy = JSON.parse(await fs.readFile(file,'utf8'))
  for (const receipt of Object.values(legacy.deliveries)) {
    delete receipt.lastDeliveredAt
    delete receipt.lastDeliveredTargetDate
  }
  await fs.writeFile(file,JSON.stringify(legacy))
  const migrated = make({},generate)
  await migrated.init({start:false})
  assert.equal(migrated.savedVPPlans(userId).find(x=>x.targetDate==='2026-12-02').lastDeliveredAt,formatTime('01','21:00'))
})

test('旧版计划升级后沿用已发记录，下次到点重新生成', async t => {
  const { file, make, setTime } = await fixture(t, formatTime('01', '20:15'))
  const sent = []
  await fs.writeFile(file, JSON.stringify({
    plans: [{ userId, time: '20:00', createdAt: '2026-11-30T02:00:00Z', startDate: '2026-11-30', target, difficulty: 'Div. 2', planText: '旧版草稿' }],
    deliveries: { [userId]: { date: '2026-12-01', urls: [practiceUrl] } },
  }))
  const service = make({ sendPrivate: async (id, text) => sent.push(text) }, async (plan, run) => {
    assert.equal(plan.mode, 'training')
    assert.deepEqual(run.excludeUrls, [practiceUrl])
    assert.equal(run.previous, '')
    return { text: '今天新生成的内容', urls: [] }
  })
  await service.init()
  assert.deepEqual(service.get(userId).pausedVpWeekdays,[])
  assert.equal(sent.length, 0)
  setTime(formatTime('02', '20:00'))
  await service.tick()
  assert.deepEqual(sent, ['今天新生成的内容'])
})

test('从下一个有效时段开始，训练与资讯分别管理，按星期触发', async t => {
  const { make, setTime } = await fixture(t, formatTime('01', '18:00'))
  const events = []
  const service = make({ sendPrivate: async () => {} }, async (plan, run) => {
    events.push([plan.mode, run.date, run.slot.time])
    return '本次内容'
  })
  await assert.rejects(service.start('12345', { target, slots }), /官方机器人私聊/)
  await service.start(userId, { target, slots })
  const news = await service.start(userId, { mode: 'headlines', target: '时事', slots: [{ time: '08:00', weekdays: [1, 3] }] })
  assert.equal(news.startDate, '2026-12-02') // Wednesday
  assert.equal(service.list().length, 2)
  assert.equal(service.get(userId, 'headlines').target, '时事')
  await service.tick()
  assert.equal(events.length, 0)
  setTime(formatTime('01', '21:30'))
  await service.tick()
  await service.stop(userId)
  assert.equal(service.get(userId), null)
  assert.equal(service.list().length, 1)
  setTime(formatTime('02', '08:00'))
  await service.tick()
  setTime(formatTime('03', '08:00'))
  await service.tick()
  assert.deepEqual(events, [['training', '2026-12-01', '21:00'], ['headlines', '2026-12-02', '08:00']])
})

test('生成失败会重试，旧文案不会误发，发送失败不会占用时段', async t => {
  const { make, setTime } = await fixture(t)
  let aiCalls = 0, qqAttempts = 0
  const delivered = []
  const service = make({ sendPrivate: async (id, text) => {
    if (++qqAttempts === 1) throw new Error('send unavailable')
    delivered.push(text)
  } }, async () => {
    if (++aiCalls === 1) throw new Error('model unavailable')
    return '新生成的内容'
  })
  await service.start(userId, { target, time: '09:00', planText: '旧版固定草稿' })
  setTime(formatTime('01', '09:00'))
  await service.tick()
  await service.tick()
  assert.equal(aiCalls, 1)
  assert.equal(qqAttempts, 0)
  setTime(formatTime('01', '09:01'))
  await service.tick()
  await service.tick()
  assert.equal(qqAttempts, 1)
  assert.equal(delivered.length, 0)
  setTime(formatTime('01', '09:02'))
  await service.tick()
  await service.tick()
  assert.deepEqual(delivered, ['新生成的内容'])
})

test('生成过程中取消订阅或撤销私聊权限会阻止发送', async t => {
  const { make, setTime, config } = await fixture(t)
  let started, resume
  const active = new Promise(resolve => { started = resolve })
  const waiting = new Promise(resolve => { resume = resolve })
  const sent = []
  const service = make({ sendPrivate: async (id, text) => sent.push(text) }, async () => { started(); await waiting; return '生成后的内容' })
  await service.start(userId, { target, slots })
  setTime(formatTime('01', '09:00'))
  const run = service.tick()
  await active
  await service.stop(userId)
  resume()
  await run
  assert.deepEqual(sent, [])
  const next = make({ sendPrivate: async (id, text) => sent.push(text) }, async () => {
    config.value.bot = { privateAllowUsers: ['00000000000000000000000000000000:其他用户'] }
    return '权限更改前生成的内容'
  })
  await next.start(userId, { target, time: '09:00' })
  await next.tick()
  assert.deepEqual(sent, [])
})

test('并发的预览、定时提醒复用同一生成，重排仅更改所选用户的目标日', async t => {
  const { make, setTime, config } = await fixture(t)
  const sent = [], reviews = []
  let calls = 0
  const service = make({ sendPrivate: async (_, text) => sent.push(text) }, async (plan, context) => {
    const call = ++calls
    return [plan.userId, context.targetDate, call].join(' / ')
  }, async (_, context) => {
    reviews.push(context.previous)
    if (reviews.length === 1) throw new Error('review offline')
  })
  const plan = await service.start(userId, { time: '09:00', target })
  const today = { targetDate: '2026-12-01' }
  const tomorrow = { targetDate: '2026-12-02' }
  const other = { ...plan, userId: 'ABCDEF0123456789ABCDEF0123456789' }
  setTime(formatTime('01', '09:00'))
  const [a, b] = await Promise.all([service.resolvePlan(plan, today), service.resolvePlan(plan, today), service.tick()])
  assert.equal(a, b)
  assert.deepEqual(sent, [])
  assert.deepEqual(reviews, [a])
  setTime(formatTime('01','09:01'))
  await service.tick()
  assert.deepEqual(sent,[a])
  assert.deepEqual(reviews,[a,a])
  assert.equal(calls, 1)
  const nextDay = await service.resolvePlan(plan, tomorrow)
  const otherPlan = await service.resolvePlan(other, today)
  const [c, d, e] = await Promise.all([
    service.resolvePlan(plan, today, { refresh: true }), service.resolvePlan(plan, today, { refresh: true }), service.resolvePlan(plan, today),
  ])
  assert.notEqual(c, a)
  assert.deepEqual([d, e], [c, c])
  assert.equal(await service.resolvePlan(plan, tomorrow), nextDay)
  assert.equal(await service.resolvePlan(other, today), otherPlan)
  const news = { ...plan, mode: 'headlines' }
  assert.notEqual(await service.resolvePlan(news, today), await service.resolvePlan(news, today))
  const beforeInvalid = calls
  await assert.rejects(service.resolvePlan(plan, { targetDate: '2026-02-31' }), /目标日期/)
  config.value.bot = { privateAllowUsers: [other.userId] }
  await assert.rejects(service.resolvePlan(plan, today), /权限/)
  assert.equal(calls, beforeInvalid)
})

test('暂停的训练时段不唤醒 AI，生成期间暂停也不发送', async t => {
  const {make,setTime}=await fixture(t)
  let release, started, calls=0
  const working=new Promise(resolve=>{started=resolve})
  const resume=new Promise(resolve=>{release=resolve})
  const sent=[]
  const service=make({sendPrivate:async(_,text)=>sent.push(text)}, async()=>{
    calls++; started(); await resume
    return '安排已生成'
  })
  await service.start(userId,{time:'09:00',target})
  setTime(formatTime('01','09:00'))
  const plan=service.plans.get(userId)
  plan.paused=true
  await service.tick()
  assert.equal(calls,0)
  plan.paused=false
  const run=service.tick()
  await working
  plan.paused=true
  release()
  await run
  assert.deepEqual(sent,[])
})

test('按 VP 活动日同时跳过前晚和当天提醒，普通日照发，恢复只从后续时段开始', async t => {
  const {make,setTime} = await fixture(t,formatTime('06','20:55')) // Sunday
  const sent = [], generated = []
  const adapter = {sendPrivate:async (_,text) => sent.push(text)}
  const generate = async (_,context) => { generated.push(context.targetDate); return context.targetDate }
  const original = make(adapter,generate)
  const plan = await original.start(userId,{target,slots})
  await original.edit(userId,'training',undefined,plan,{pausedVpWeekdays:[1,3]})
  const service = make(adapter,generate)
  await service.init({start:false})
  assert.deepEqual(service.get(userId).pausedVpWeekdays,[1,3])
  const at = async (day,time) => { setTime(formatTime(day,time)); await service.tick() }
  await at('06','21:00')
  await at('07','09:00')
  assert.deepEqual(generated,[])
  assert.equal(Date.parse(service.nextDue(service.get(userId))),formatTime('07','21:00'))
  await at('07','21:00')
  await at('08','09:00')
  await at('08','21:00')
  await at('09','09:00')
  assert.deepEqual(sent,['2026-12-08','2026-12-08'])
  assert.deepEqual(generated,['2026-12-08'])
  await at('09','10:00')
  await service.edit(userId,'training',undefined,service.get(userId),{pausedVpWeekdays:[]})
  const restored = make(adapter,generate)
  await restored.init()
  assert.deepEqual(restored.get(userId).pausedVpWeekdays,[])
  assert.equal(sent.length,2)
  setTime(formatTime('13','09:00'))
  await restored.tick()
  setTime(formatTime('13','21:00'))
  await restored.tick()
  assert.deepEqual(sent.slice(2),['2026-12-13','2026-12-14'])
})

test('生成期间修改 VP 暂停日期只拦截对应活动日', async t => {
  for (const [pausedDays,expected] of [[[1,3],[]], [[1],['2026-12-02']]]) {
    const {make,setTime} = await fixture(t,formatTime('01','20:55'))
    let started, release
    const running = new Promise(resolve => { started = resolve })
    const hold = new Promise(resolve => { release = resolve })
    const sent = []
    const service = make({sendPrivate:async (_,text) => sent.push(text)},async (_,ctx) => {
      started(); await hold; return ctx.targetDate
    })
    const plan = await service.start(userId,{target,slots})
    setTime(formatTime('01','21:00'))
    const tick = service.tick()
    await running
    await service.edit(userId,'training',undefined,plan,{pausedVpWeekdays:pausedDays})
    release()
    await tick
    assert.deepEqual(sent,expected)
  }
})

test('后台保存主训练的新时刻沿用 VP 和整项暂停状态以及已生成的计划', async t => {
  const {make,setTime} = await fixture(t)
  const service = make({},async () => '已保存的原计划')
  const plan = await service.start(userId,{target,slots})
  const context = {targetDate:'2026-12-02'}
  await service.resolvePlan(plan,context)
  await service.edit(userId,'training',undefined,plan,{pausedVpWeekdays:[1,3]})
  setTime(formatTime('01','15:00'))
  const edited = await service.start(userId,{target,slots:[{time:'09:30'},slots[1]]})
  assert.deepEqual(edited.pausedVpWeekdays,[1,3])
  assert.equal(edited.createdAt,plan.createdAt)
  assert.equal(Date.parse(service.nextDue(edited)),formatTime('02','21:00'))
  await service.edit(userId,'training',undefined,edited,{paused:true})
  const paused = await service.start(userId,{target,time:'08:00'})
  assert.equal(paused.paused,true)
  assert.deepEqual(paused.pausedVpWeekdays,[1,3])
  assert.equal(service.nextDue(paused),null)
  service.generate = () => assert.fail('仅修改时刻应保留原计划')
  assert.equal(await service.resolvePlan(paused,context),'已保存的原计划')
})

test('暂停 VP 活动日后重启保留其他活动日的跨日重试', async t => {
  const {make,setTime} = await fixture(t,formatTime('01','23:58'))
  const service = make({},async () => { throw new Error('暂时离线') })
  const plan = await service.start(userId,{target,slots:[{time:'23:59',dayOffset:1}]})
  setTime(formatTime('01','23:59'))
  await service.tick()
  await service.edit(userId,'training',undefined,plan,{pausedVpWeekdays:[1]})
  setTime(formatTime('02','00:01'))
  const sent = []
  const restarted = make({sendPrivate:async (_,text) => sent.push(text)},async (_,ctx) => ctx.targetDate)
  await restarted.init()
  assert.deepEqual(sent,['2026-12-02'])
})

test('子夜前唤醒失败可在重启后重试相同时段，回复引用正确的目标日', async t => {
  const {make,setTime}=await fixture(t,formatTime('01','23:58'))
  const sent=[], contexts=[]
  const adapter={sendPrivate:async(_,text)=>sent.push(text)}
  const first=make(adapter,async()=>{throw new Error('AI offline')})
  await first.start(userId,{target,slots:[{time:'23:59',dayOffset:1}]})
  setTime(formatTime('01','23:59'))
  await first.tick()
  assert.deepEqual(sent,[])
  setTime(formatTime('02','00:01'))
  const restarted=make(adapter,async (_,ctx)=>{
    contexts.push(ctx)
    return '12月2日按安排复盘。'
  })
  await restarted.init()
  await restarted.tick()
  assert.equal(contexts.length,1)
  assert.equal(contexts[0].scheduledDate,'2026-12-01')
  assert.equal(contexts[0].targetDate,'2026-12-02')
  assert.equal(contexts[0].date,'2026-12-02')
  assert.deepEqual(sent,['12月2日按安排复盘。'])
  const again=make(adapter,async()=>{throw new Error('同一时段不应再次生成')})
  await again.init()
  assert.equal(sent.length,1)
})

test('变更偏好或规则撤销未完成的生成，保留过去正文，升级沿用已送达的日期计划', async t => {
  const { file, make, setTime } = await fixture(t)
  const old = '已发送的训练计划\n' + practiceUrl
  await fs.writeFile(file, JSON.stringify({ plans: [{ userId, target, time: '22:00', startDate: '2026-12-01' }],
    deliveries: { [userId]: { date: '2026-11-30', urls: [], briefs: { '2026-12-01': old } } } }))
  let resume, announce
  const deferred = new Promise(resolve => { resume = resolve })
  const started = new Promise(resolve => { announce = resolve })
  let count = 0
  const service = make({ sendPrivate: async () => {} }, async () => {
    if (++count === 1) { announce(); await deferred; return '应丢弃的旧方案' }
    return '新方案 ' + count
  })
  await service.init()
  const plan = service.get(userId)
  const context = { targetDate: '2026-12-02' }
  assert.equal(await service.resolvePlan(plan, {targetDate: '2026-12-01'}), old)
  const pending = service.resolvePlan(plan, context)
  await started
  setTime(formatTime('02', '08:00'))
  await service.invalidate(userId)
  const fresh = await service.resolvePlan(plan, context)
  resume()
  await assert.rejects(pending, /变更/)
  assert.equal(await service.resolvePlan(plan, context), fresh)
  const changed = await service.start(userId, { time: '22:00', target: '新规则' })
  assert.notEqual(await service.resolvePlan(changed, context), fresh)
  assert.equal(await service.resolvePlan(changed, { targetDate: '2026-12-01' }), old)
  await service.stop(userId)
  const restarted = make({ sendPrivate: async () => {} }, async () => '重新订阅后制定')
  await restarted.init()
  assert.equal(await restarted.resolvePlan(changed, { targetDate: '2026-12-01' }), old)
  assert.equal(await restarted.resolvePlan(changed, context), '重新订阅后制定')
})


test('已有的长训练计划只整理一次；并发预览、到点推送及重启沿用相同短版，原文随时可查', async t => {
  const {file,make,setTime} = await fixture(t,formatTime('01','20:55'))
  const day = '2026-12-02', dateKey = userId+'/'+day
  const heading = day+' 周三，下午 14:00–19:00 进行完整 VP（5 小时）。'
  const action = '先练快速读题，赛后用 20 分钟复盘。'
  const full = [heading,action+'逐条记录每道题的读题历程，记录每次提交的时间。'.repeat(12),
    '[2] ICPC 成都站\nhttps://codeforces.com/gym/106799\nhttps://codeforces.com/gym/106799/virtual',
    '如果主场的题目已经看过，可以换这场：\n[4] CCPC 沈阳站\nhttps://codeforces.com/gym/106252\nhttps://codeforces.com/gym/106252/virtual'].join('\n\n')
  await fs.writeFile(file,JSON.stringify({plans:[{userId,target,slots:[{time:'21:00',dayOffset:1}],startDate:'2026-12-01'}],dated:{[dateKey]:{text:full,brief:'旧短版会把所有时间再抄一遍'}}}))
  const sent=[], adapter={sendPrivate:async(_,s)=>sent.push(s)}
  const rejectGeneration=()=>assert.fail('已有安排，不可重新选赛或改时间')
  const service=make(adapter,rejectGeneration)
  let edits=0
  service.compact=(text,date)=>compactSavedTraining({complete:async()=>{
    edits++
    await new Promise(resolve=>setImmediate(resolve))
    return JSON.stringify({message:'先读完题目再开题，赛后把卡住的题复盘一遍。',evidence:[action]})
  }},text,date)
  await service.init({start:false})
  const plan=service.get(userId), context={targetDate:day}
  setTime(formatTime('01','21:00'))
  const [brief,other]=await Promise.all([service.resolvePlan(plan,context),service.resolvePlan(plan,context),service.tick()])
  assert.equal(edits,1)
  assert.equal(brief,other)
  assert.equal(sent[0],trainingMessageForDate(brief,day,'2026-12-01'))
  assert.ok(brief.length<full.length*0.8)
  for(const fixed of ['12月2日','周三','14:00–19:00','复盘','ICPC 成都站','CCPC 沈阳站','已','https://codeforces.com/gym/106799','https://codeforces.com/gym/106252']) assert.ok(brief.includes(fixed),fixed)
  assert.doesNotMatch(brief,/\[2\]|\[4\]|\/virtual|每次提交/)
  assert.equal(await service.resolvePlan(plan,context,{detailed:true}),full)
  const stored=JSON.parse(await fs.readFile(file))
  assert.equal(stored.dated[dateKey].text,full)
  assert.equal(stored.dated[dateKey].brief,brief)
  const fresh=make(adapter,rejectGeneration)
  fresh.compact=()=>assert.fail('已持久化的短版不应再次请求模型')
  await fresh.init({start:false})
  assert.equal(await fresh.resolvePlan(fresh.get(userId),context),brief)
  assert.equal(await fresh.resolvePlan(fresh.get(userId),context,{detailed:true}),full)
})


test('旧补题计划保留条件、时间和分支；模型摘错内容时退回已确认的训练句', async () => {
  const day='2026-12-03',title=day+' 周四 · 训练安排'
  const condition='如果旧题还没完成，就继续补这题；'
  const text=[title,condition+'否则用 45 分钟复盘已经做过的一题。'+ '检查推导和手算，再整理一遍。'.repeat(20),
    '[1] 南京 F\nhttps://codeforces.com/gym/123456/problem/F'].join('\n\n')
  const grounded=await compactSavedTraining({complete:async()=>JSON.stringify({message:'如果旧题还没完成，就继续补这题；否则用 45 分钟复盘。',evidence:[condition,'否则用 45 分钟复盘已经做过的一题。']})},text,day)
  assert.match(grounded,/如果旧题还没完成，就继续补这题/)
  assert.match(grounded,/否则用 45 分钟复盘/)
  const guarded=await compactSavedTraining({complete:async()=>JSON.stringify({message:'明天 18:00 再打一场新比赛',evidence:['不存在的训练安排']})},text,day)
  assert.doesNotMatch(guarded,/18:00|明天|新比赛/)
  assert.match(guarded,/南京 F\nhttps:\/\/codeforces.com\/gym\/123456\/problem\/F/)
})


test('有完整 VP、缩短备选、赛后分段和次日通知时只显示核心时段，主备赛址与更换条件固定',async()=>{
  const original=[
    '12月2日（周三）按安排打 VP。主选 [2] 成都区域赛；备选 [9] 南昌邀请赛，仅当主选无法进入时替换。',
    '13:00—18:00 进行五小时 VP，按正式赛规则单人、断网、不看题解，先通读全部题目再开题。若时间不足，改为13:00—15:00 做同场前两小时。18:00—18:30 休息。18:30—20:00 补题与复盘。20:00—20:20 汇总。今晚21:00的提醒提供明天的计划。',
    '[2] The 2026 ICPC Asia Chengdu Regional Contest (The 5th Universal Cup. Stage 5: Grand Prix of Chengdu)\nhttps://codeforces.com/gym/106799\nhttps://codeforces.com/gym/106799/virtual',
    '[9] 2026 CCPC National Invitational (Nanchang) and Jiangxi Provincial Collegiate Programming Contest\nhttps://codeforces.com/gym/106696\nhttps://codeforces.com/gym/106696/virtual',
  ].join('\n\n')
  const ai={complete:async()=>{throw Error('资料重写失败')}}
  const text=await compactSavedTraining(ai,original,'2026-12-02')
  assert.match(text,/12月2日（周三） 13:00—18:00/)
  assert.match(text,/主选：2026 成都 ICPC 区域赛\nhttps:\/\/codeforces.com\/gym\/106799/)
  assert.match(text,/备选（主场进不去时）：2026 南昌 CCPC 邀请赛\nhttps:\/\/codeforces.com\/gym\/106696/)
  assert.match(text,/断网|先通读/)
  assert.equal(text.match(/https:\/\//g).length,2)
  assert.doesNotMatch(text,/13:00—15:00|18:30|20:20|21:00|次日|提醒|\/virtual|\[\d+\]/)
  assert.ok(text.length<240)
  const compact=await compactSavedTraining({complete:()=>assert.fail('已经精简的计划不需再编辑')},text,'2026-12-02')
  assert.equal(compact,text)
})

test('长期稀疏训练排期按实际日期查询及触发，重启保留题目和执行指令',async t => {
  const {make,setTime} = await fixture(t)
  const sent=[], drafts=[], generations=[]
  const service = make({sendPrivate:async(_id,text)=>sent.push(text)},async(plan,ctx)=>{
    generations.push({prompt:plan.prompt,targetDate:ctx.targetDate})
    return '今天按新规则做练习。'
  })
  service.draftTask = async ({content,previous}) => {
    drafts.push(previous?.subject)
    return {subject:content,prompt:'根据当日情况安排'+content}
  }
  const old = await service.start(userId,{target:'图论训练',slots:[{time:'09:00',kind:'dates',dates:['2027-04-16','2027-12-01']}]})
  assert.equal(old.taskEmbedding.length,256)
  assert.equal(old.startDate,'2027-04-16')
  assert.equal(service.nextDue(old),'2027-04-16T01:00:00.000Z')
  const edited = await service.edit(userId,'training',null,{...old,target:'图论补题',slots:[{time:'11:00',kind:'monthly',daysOfMonth:[29,31]}]})
  assert.deepEqual(drafts,[undefined,'图论训练'])
  assert.notEqual(old.taskIndexKey,edited.taskIndexKey)
  assert.equal(edited.prompt,'根据当日情况安排图论补题')
  const reopened=make({sendPrivate:async(_id,text)=>sent.push(text)},service.generate)
  reopened.draftTask=service.draftTask
  await reopened.init({start:false})
  setTime(formatTime('08','12:00'))
  await reopened.tick()
  assert.deepEqual(sent,[])
  setTime(formatTime('29','11:00'))
  await reopened.tick()
  assert.deepEqual(generations,[{prompt:edited.prompt,targetDate:'2026-12-29'}])
  assert.equal(reopened.nextDue(reopened.get(userId)),'2026-12-31T03:00:00.000Z')
})
