import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { explainReminderDelivery, isReminderDeliveryQuestion, retainEventClock, takeReminderDeliveryFollowup } from '../src/reminder-delivery.js'
import { ReminderService } from '../src/reminders.js'
import { composeNoticeText } from '../src/notice-text.js'

const due = Date.parse('2026-12-02T22:00:00+08:00')
const question = '为什么突然提醒我周六早上去画室上课 不应该是周五晚上提醒我嘛'
const event = {message_type:'private',user_id:'10001',receivedAt:due + 6*60000}
const config = {value:{reminders:{enabled:true,requirePrivatePermission:true,maxPerUser:30,checkIntervalSeconds:300,retryIntervalSeconds:5},
  bot:{privateAllowUsers:['10001','10002']},humanDelay:{enabled:false}}}
const log = {info(){},warn(){}}

test('重约刚核实的上课提醒可省略活动钟点，给出新时刻或换事项、日期和时段时沿用新要求', () => {
  const receipt = {content:'周六早上9:00去画室上课',dueAt:'2026-12-02T14:00:00Z'}
  const parsed = {dueAt:new Date('2026-12-04T14:00:00Z'),content:'12月5日（周六）早上去画室上课'}
  assert.equal(retainEventClock(parsed, receipt).content,'12月5日（周六）早上9:00去画室上课')
  for (const content of ['周六早上十点去画室上课','周日早上去画室上课','周六下午去画室上课','周六早上去图书馆']) {
    const changed = {...parsed,content}
    assert.equal(retainEventClock(changed, receipt),changed)
  }
})

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'delivery-history-'))
  t.after(() => fs.rm(dir,{recursive:true,force:true}))
  const file = path.join(dir,'reminders.json')
  const sender = {sendPrivate:async () => {}}
  const make = () => new ReminderService(config,sender,log,{file,compose:async ({content}) => '记得'+content+'。'})
  const service = make()
  const notices = [], replies = []
  const bot = {reminders:service,config,reply:async (_e,text) => replies.push(text),replyNotice:async (_e,n) => notices.push(n)}
  return {service,make,file,sender,bot,notices,replies}
}

test('解释已送达通知与明确设新任务、提问普通概念是不同的用户意图', () => {
  for (const text of [question,'刚才那条提醒是怎么回事','这条通知几点发的','不是说周五才提醒我嘛？']) assert.equal(isReminderDeliveryQuestion(text),true,text)
  for (const text of ['那你在周五晚上22:00提醒我周六早上去画室上课','周五17点提醒我问老师为什么作业退回','明早提醒我问问他们为什么会迟到','为什么课堂笔记推荐开启提醒功能？','为什么突然提醒我，改到周五晚上']) assert.equal(isReminderDeliveryQuestion(text),false,text)
})

test('同一用户多条通知与其他用户隔离，能核对实际发送的上课通知和计划时刻，重启也能查', async t => {
  const {service,make,bot,sender,notices,file} = await fixture(t)
  const school = '周六早上9:00去画室上课'
  await service.add(event,{content:school,dueAt:new Date(due)})
  await service.add(event,{content:'给队友发证书',dueAt:new Date(due+60000)})
  await service.add(event,{content:'制定训练计划',dueAt:new Date(due-60000),recurrence:{kind:'daily',hour:21,minute:59}})
  await service.add({...event,user_id:'10002'},{content:'另一人的事项',dueAt:new Date(due)})
  await service.tick(due+5*60000)
  const before = await fs.readFile(file,'utf8')
  sender.canSendActive = false
  const loaded = make()
  await loaded.init(); clearInterval(loaded.timer)
  bot.reminders = loaded
  const receipts = loaded.deliveryHistoryFor('10001',event.receivedAt)
  assert.equal(receipts.length,3)
  assert.equal(receipts.find(r=>r.content===school).text,'记得'+school+'。')
  assert.deepEqual(loaded.deliveryHistoryFor('10002',event.receivedAt).map(r=>r.content),['另一人的事项'])
  assert.equal(loaded.deliveryHistoryFor('10001',due+49*3600000).length,0)
  assert.equal(await explainReminderDelivery(bot,event,question),true)
  const [{kind,anchors,fallback}] = notices
  assert.equal(kind,'reminderTimingExplained')
  assert.equal(anchors.task,school); assert.match(anchors.when,/周三 22:00$/)
  assert.match(anchors.sent,/周三 22:05$/); assert.equal(anchors.expected,'周五晚上')
  assert.doesNotMatch(fallback,/证书|训练|已改/)
  assert.equal(await fs.readFile(file,'utf8'),before)
})

test('保存时的确认、发送失败及另一个用户均不能充当已发送证据', async t => {
  const {service,sender,bot,notices,replies} = await fixture(t)
  await service.add(event,{content:'去画室上课',dueAt:new Date(due)})
  sender.sendPrivate = async () => {throw Error('QQ unavailable')}
  await service.tick(due)
  assert.deepEqual(service.deliveryHistoryFor('10001',event.receivedAt),[])
  assert.equal(await explainReminderDelivery(bot,event,question),true)
  assert.match(replies[0],/查不到/)
  assert.equal(notices.length,0)
  assert.equal(await explainReminderDelivery(bot,{...event,user_id:'10003'},question),false)
  assert.equal(await explainReminderDelivery(bot,{...event,message_type:'group'},question),false)
  assert.equal(replies.length,1)
})

test('旧备份的单次送达可核实；已编辑的旧待办不会伪装成原始通知', async t => {
  const {service,bot,replies,notices} = await fixture(t)
  const recent={userId:'10001',id:'older',content:'周六画室上课',deliveredAt:due,dueAt:new Date(due).toISOString()}
  service.recentDeliveries.set('10001',recent)
  await explainReminderDelivery(bot,event,question)
  assert.equal(notices[0].anchors.task,'周六画室上课')
  assert.match(notices[0].anchors.unknownSendTime,/没有记录/)
  assert.equal(notices[0].anchors.sent,undefined)
  recent.updatedAt=new Date(due+1000).toISOString()
  await explainReminderDelivery(bot,event,question)
  assert.match(replies[0],/查不到/)
})

test('同一分钟不同主题的模糊追问，请用户指出通知；没有依据时不使用唯一的不相关通知', async t => {
  const {service,bot,replies,notices} = await fixture(t)
  for (const content of ['看望外婆','清点图书']) await service.add(event,{content,dueAt:new Date(due)})
  await service.tick(due)
  for (const text of ['刚才那条提醒是怎么回事',question]) await explainReminderDelivery(bot,event,text)
  assert.equal(notices.length,0); assert.equal(replies.length,2)
  assert.ok(replies.every(text => /哪条通知/.test(text)))
})

test('解释通知时允许 AI 组织措辞，拒绝虚构已改动提醒', async () => {
  const notice = {kind:'reminderTimingExplained',facts:{sameMinute:true},anchors:{when:'周三晚上',task:'去画室上课'}}
  const invalid = {complete:async () => '[[task]]原来设在[[when]]，已经帮你改好了。'}
  await assert.rejects(composeNoticeText(invalid,notice),/不承诺任何操作/)
  const ai = {complete:async () => '[[task]]的提醒当时存的是[[when]]，所以那会儿就发给你了。'}
  assert.equal(await composeNoticeText(ai,notice),'去画室上课的提醒当时存的是周三晚上，所以那会儿就发给你了。')
})

test('问清是哪条提醒后可直接给事项名称，新的独立指令与其他账号不会接错', async t => {
  const {service,bot,notices} = await fixture(t)
  for (const content of ['周六去画室上课','给队友发证书']) await service.add(event,{content,dueAt:new Date(due)})
  await service.tick(due)
  await explainReminderDelivery(bot,event,'为什么现在就提醒我？不是周五晚上提醒我吗？')
  assert.equal(takeReminderDeliveryFollowup(bot,{...event,user_id:'10002'},'画室上课'),null)
  const followup = takeReminderDeliveryFollowup(bot,event,'画室上课')
  assert.match(followup,/画室上课/)
  await explainReminderDelivery(bot,event,followup)
  assert.equal(notices[0].anchors.task,'周六去画室上课')
  assert.equal(notices[0].anchors.expected,'周五晚上')
  await explainReminderDelivery(bot,event,'刚才的提醒怎么回事？')
  assert.equal(takeReminderDeliveryFollowup(bot,event,'请在周五晚上提醒我去画室上课'),null)
  assert.equal(takeReminderDeliveryFollowup(bot,event,'画室上课'),null)
})
