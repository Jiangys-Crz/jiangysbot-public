import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ReminderService, chineseNumber, nextOccurrence, parseAdminReminder, parseCalendarRule, parseReminder, reminderClock, reminderUpdateFromInput } from '../src/reminders.js'
import { JiangysBot } from '../src/bot.js'
import { composeNoticeText } from '../src/notice-text.js'

const now = new Date('2026-08-29T04:00:00.000Z')

async function dueService(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-reminders-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const owner = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
  const event = { user_id: owner }
  const config = { value: { qq: {}, reminders: { enabled: true, checkIntervalSeconds: 60, requirePrivatePermission: true, maxPerUser: 20, retryIntervalSeconds: 5 },
    bot: {privateAllowUsers: [owner]}, humanDelay: {enabled: false} } }
  const messages = []
  const logger = {info(){}, warn(){}}
  const sender = {async sendPrivate(user, text){ messages.push({user, text}) }}
  const opts = {compose: async facts => '现在可以处理' + facts.content + '了。', ...options, file: path.join(dir, 'reminders.json')}
  const create = () => new ReminderService(config, sender, logger, opts)
  return {event, owner, messages, sender, service: create(), create, config}
}

test('单次、循环及代建提醒将北京时间和真实事项交给生成器，期间重复检查仅发送一次', async t => {
  const facts = []
  const {service, messages, owner, event} = await dueService(t, {compose: async input => {
    facts.push(input)
    return input.delegated ? '和小组的电话约好了，现在可以拨过去。' : '差不多该动身去图书馆了。'
  }})
  const date = new Date('2026-12-01T06:00:00Z')
  const toLibrary = {content:'去图书馆', dueAt:date, recurrence:{kind:'daily',hour:14,minute:0}}
  await service.add(event, toLibrary)
  await service.add(event, {content:'打小组电话', dueAt:date}, {userId:owner, createdBy:{userId:'另一个身份',username:'管理员'}})
  await Promise.all([service.tick(+date + 360000), service.tick(+date + 360000)])
  assert.equal(facts.length, 2)
  assert.equal(facts[0].content, '去图书馆')
  assert.equal(facts[0].recurrence, '每天 14:00')
  assert.match(facts[0].scheduledAt, /14:00/); assert.match(facts[0].deliveredAt, /14:06/)
  assert.equal(facts[0].overdue, true); assert.equal(facts[1].delegated, true)
  assert.ok(facts.every(input => !JSON.stringify(input).includes(owner)))
  assert.deepEqual(messages.map(item => item.text), ['差不多该动身去图书馆了。', '和小组的电话约好了，现在可以拨过去。'])
  assert.deepEqual(service.list().map(item => item.dueAt), ['2026-12-02T06:00:00.000Z'])
})

test('旧提醒在发送时校正空日期括号，模型说成明天时重写后才发出', async t => {
  const dueAt='2026-12-08T02:00:00.000Z'
  const content='明天（ ） 给DemoView加封面预览（双页）'
  const drafts=['明天记得给DemoView加上双页封面预览。','今天记得给DemoView加上双页封面预览。']
  const ai={complete:async()=>drafts.shift()}
  const {service,messages,owner}=await dueService(t,{compose:facts=>{
    assert.equal(facts.content,'12月8日（周二）给DemoView加封面预览（双页）')
    return composeNoticeText(ai,{kind:'reminderDue',facts})
  }})
  const legacy={userId:owner,id:'legacy',dueAt,createdAt:'2026-12-07T13:51:00.000Z',content,
    prepared:{dueAt,deliveryDate:'2026-12-08',text:'明天给DemoView加封面预览。'}}
  service.tasks=[legacy]
  await service.tick(Date.parse(dueAt))
  assert.deepEqual(messages,[{user:owner,text:'今天记得给DemoView加上双页封面预览。'}])
  assert.equal(legacy.content,content)
})

test('正在唤醒 AI 时取消、暂停、修改或撤销权限会阻止旧任务送达', async t => {
  for (const change of ['cancel', 'pause', 'edit', 'revoke']) {
    let reached, release
    const started = new Promise(resolve => { reached = resolve })
    const pause = new Promise(resolve => { release = resolve })
    const {service, event, owner, messages, config} = await dueService(t, {compose: async () => { reached(); await pause; return '准备出发吧。' }})
    const saved = await service.add(event, {content: '散步',dueAt:now})
    const sending = service.tick(+now)
    await started
    if (change === 'cancel') await service.remove(owner,saved.id)
    if (change === 'pause') saved.paused = true
    if (change === 'edit') await service.update(owner,saved.id,{content:'看书',dueAt:new Date(+now+3600000)})
    if (change === 'revoke') config.value.bot.privateAllowUsers = []
    release()
    await sending
    assert.equal(messages.length,0)
    if (change === 'pause') assert.equal(saved.prepared,undefined)
    if (change === 'edit') assert.equal(service.list()[0].content,'看书')
  }
})

test('信息检索任务失败时重试，QQ 重发或重启沿用本次已生成的资料', async t => {
  const job = {mode:'headlines',target:'查当天的科技新闻',dayOffset:1}
  let calls = 0
  const {service, event, sender, messages, create} = await dueService(t, {
    async runJob(task, due) {
      calls++
      assert.deepEqual(task.job, job); assert.ok(due >= +now)
      if (calls === 1) throw new Error('临时检索失败')
      return '今日找到的科技新闻及来源。'
    },
  })
  const saved = await service.add(event,{content:'科技新闻简报',dueAt:now},{job})
  await service.tick(+now)
  assert.equal(saved.attempts,1); assert.equal(messages.length,0)
  const deliver = sender.sendPrivate
  sender.sendPrivate = async () => { throw new Error('QQ 暂时不可用') }
  await service.tick(+now+5000)
  assert.equal(saved.attempts,2); assert.equal(calls,2)
  const restarted = create()
  sender.canSendActive = false
  await restarted.init(); clearInterval(restarted.timer)
  sender.sendPrivate = deliver; sender.canSendActive = true
  await restarted.tick(+now+10000); await restarted.tick(+now+10000)
  assert.deepEqual(messages.map(item => item.text),['今日找到的科技新闻及来源。'])
  assert.equal(calls,2); assert.equal(restarted.list().length, 0)
})

test('只调整时刻保留委托，改成新事项后用 AI 生成；模型故障等待重试', async t => {
  let calls = 0
  const {service, event, messages, owner} = await dueService(t, {compose: async () => {
    if (++calls === 1) throw new Error('AI 暂不可用')
    return '打印机等着补纸，现在去加上吧。'
  }})
  const job = {mode:'research',target:'整理最近的奖项公告',dayOffset:0}
  const task = await service.add(event, {content:'奖项简报',dueAt:now},{job})
  const later = new Date(+now+3600000)
  const rescheduled = await service.update(owner,task.id,{content:'奖项简报',dueAt:later})
  assert.deepEqual(rescheduled.job,job)
  assert.equal(rescheduled.contentUpdatedAt,task.contentUpdatedAt)
  const renamed = await service.update(owner,task.id,{content:'给打印机加纸',dueAt:later})
  assert.equal(renamed.job,undefined)
  assert.equal(renamed.contentUpdatedAt,renamed.updatedAt)
  await service.tick(+later)
  assert.deepEqual(messages,[])
  assert.equal(service.list()[0].attempts,1)
  await service.tick(+later + 5000)
  assert.deepEqual(messages.map(m=>m.text),['打印机等着补纸，现在去加上吧。'])
  assert.equal(service.list().length,0)
})

test('写盘失败的新增、修改与取消不改变在用队列，后续提交及到期检查不会带入失败修改', async t => {
  const { service, event, owner, messages } = await dueService(t)
  const keep = await service.add(event, {content:'原事项', dueAt:now})
  const originalFile = service.file
  service.file = path.join(originalFile, 'invalid-directory', 'reminders.json')
  const failed = await Promise.allSettled([
    service.add(event, {content:'新增失败的事项',dueAt:now}),
    service.update(owner,keep.id,{content:'修改失败的事项',dueAt:now}),
    service.remove(owner,keep.id),
  ])
  assert.ok(failed.every(attempt => attempt.status === 'rejected'))
  assert.deepEqual(service.list(),[keep])
  assert.equal(keep.content,'原事项')
  assert.equal(service.needsSave,false)
  service.file = originalFile
  const future = await service.add(event,{content:'另外成功保存的提醒',dueAt:new Date(+now+3600000)})
  await service.tick(+now)
  assert.deepEqual(messages.map(m => m.text),['现在可以处理原事项了。'])
  assert.deepEqual(JSON.parse(await fs.readFile(originalFile,'utf8')).tasks, [future])
})

test('旧纯文本任务按内容执行，同一天的独立训练委托不会读取主训练任务的缓存', async t => {
  const {service,event,config,sender,messages} = await dueService(t)
  const generated = [], classified = []
  const plans = {resolvePlan:async () => '主训练任务今天的赛后补题计划'}
  const bot = new JiangysBot(config, {}, sender, {info(){},warn(){}}, {}, null, {trainingPlans:plans})
  bot.ai = {async complete(messages,{label}) {
    const facts = JSON.parse(messages[1].content)
    if (label === '组织通知措辞') return '准备出门时记得带上借书证。'
    assert.equal(label,'唤醒个人定时任务')
    classified.push(facts.content)
    return JSON.stringify({mode:facts.content.includes('天气') ? 'general' : 'notify'})
  }}
  bot.generatePlan = async (plan,ctx) => {
    generated.push({plan,ctx})
    if (plan.mode === 'training') return plan.target.includes('图论') ? '上午练习最短路径。' : '下午练习区间 DP。'
    return '今天可能有雨，出门带伞。'
  }
  service.compose = bot.reminders.compose
  service.runJob = bot.reminders.runJob
  await service.add(event,{content:'带借书证',dueAt:now})
  await service.add(event,{content:'帮我查成都天气，告诉我要不要带伞',dueAt:now})
  await service.add(event,{content:'图论专题',dueAt:now},{job:{mode:'training',target:'上午的图论练习'}})
  await service.add(event,{content:'动态规划专题',dueAt:now},{job:{mode:'training',target:'下午的 DP 练习'}})
  await service.tick(+now)
  assert.deepEqual(classified,['带借书证','帮我查成都天气，告诉我要不要带伞'])
  assert.equal(generated[0].plan.userId,event.user_id)
  assert.equal(generated[0].plan.target,classified[1])
  assert.equal(generated[0].ctx.scheduledDate,'2026-08-29')
  assert.deepEqual(messages.map(m=>m.text),['准备出门时记得带上借书证。','今天可能有雨，出门带伞。','上午练习最短路径。','下午练习区间 DP。'])
  assert.equal(service.list().length,0)
})

test('普通循环任务每个到点各唤醒 AI 一次，QQ 发送失败后重启也复用本次文案',async t => {
  let calls = 0
  const {service,create,sender,messages,event} = await dueService(t,{compose:async ()=> '出门前别忘看时间，今天第' + (++calls) + '次。'})
  const first = new Date('2026-12-01T06:00:00Z')
  await service.add(event,{content:'出门',dueAt:first,recurrence:{kind:'daily',hour:14,minute:0}})
  const send = sender.sendPrivate
  sender.sendPrivate = async ()=>{throw new Error('offline')}
  await service.tick(+first)
  sender.canSendActive = false
  const restarted = create()
  await restarted.init(); clearInterval(restarted.timer)
  sender.canSendActive = true
  sender.sendPrivate = send
  await restarted.tick(+first + 5000)
  assert.equal(calls,1)
  await restarted.tick(+first + 86400000)
  assert.equal(calls,2)
  assert.deepEqual(messages.map(row=>row.text),['出门前别忘看时间，今天第1次。','出门前别忘看时间，今天第2次。'])
})

test('周三设置的旧提醒在周四按清理后的事项生成，忽略旧版缓存，并保留原始记录', async t => {
  const generated = []
  const {service,event,messages} = await dueService(t,{compose:async (facts,task)=>{
    generated.push({facts,content:task.content})
    return '记得把图书目录的书目搜索改成按书名和书号搜索。'
  }})
  const content = '明天（周四） 提醒更改图书目录搜索书目，改为书名+书号搜索'
  const dueAt = new Date('2026-12-03T06:00:00Z')
  const row = await service.add(event,{content,dueAt})
  row.createdAt = '2026-12-02T13:28:07Z'
  row.prepared = {dueAt:row.dueAt,text:'明天周四是时候改搜索了。'}
  await service.tick(+dueAt)
  assert.equal(generated.length,1)
  const [{facts,content:subject}] = generated
  assert.equal(subject,'更改图书目录搜索书目，改为书名+书号搜索')
  assert.equal(facts.content,subject)
  assert.equal(facts.deliveryDate,'2026-12-03')
  assert.equal(facts.scheduledDate,'2026-12-03')
  assert.match(messages[0].text,/书名和书号/)
  const [receipt] = service.deliveryHistoryFor(event.user_id,+dueAt+60000)
  assert.equal(receipt.content,content)
  assert.equal(receipt.text,messages[0].text)
})

test('生成文案时跨过北京零点只发送新日期的文案', async t => {
  const dueAt = new Date('2026-12-03T15:59:59Z')
  let clock = +dueAt
  t.mock.method(Date,'now',()=>clock)
  const days = []
  const {service,event,messages} = await dueService(t,{compose:async facts=>{
    days.push(facts.deliveryDate)
    clock += 2000
    return facts.deliveryDate + '，记得提交作业。'
  }})
  await service.add(event,{content:'提交作业',dueAt})
  await service.tick()
  assert.equal(messages.length,0)
  await service.tick()
  assert.deepEqual(days,['2026-12-03','2026-12-04'])
  assert.deepEqual(messages.map(row=>row.text),['2026-12-04，记得提交作业。'])
})

test('写入过程中的候选提醒不可见，并发成功写入以最后已提交状态为基础', async t => {
  const { service, event, messages } = await dueService(t)
  const write = service.save.bind(service)
  let started, release
  const writing = new Promise(resolve => { started = resolve })
  const resume = new Promise(resolve => { release = resolve })
  service.save = async tasks => {
    if (tasks.some(task => task.content === '失败的提醒')) {
      started(); await resume; throw new Error('模拟磁盘写满')
    }
    return write(tasks)
  }
  const failed = service.add(event,{content:'失败的提醒',dueAt:now})
  const rejected = assert.rejects(failed,/磁盘写满/)
  await writing
  assert.deepEqual(service.list(),[])
  const ok = service.add(event,{content:'成功的提醒',dueAt:now})
  const dispatch = service.tick(+now)
  release()
  await Promise.all([rejected, ok, dispatch])
  assert.deepEqual(messages.map(m => m.text),['现在可以处理成功的提醒了。'])
  assert.deepEqual(JSON.parse(await fs.readFile(service.file,'utf8')).tasks, [])
})

test('提醒已送达后写入失败，同进程重试和其他用户侧写入不会复活已送达提醒', async t => {
  const { service, event, messages } = await dueService(t)
  await service.add(event,{content:'已经发送的事项',dueAt:now})
  const write = service.save.bind(service)
  service.save = async tasks => {
    if (messages.length) throw new Error('磁盘临时只读')
    return write(tasks)
  }
  await assert.rejects(service.tick(+now),/临时只读/)
  assert.deepEqual(service.list(),[])
  assert.equal(service.needsSave,true)
  await assert.rejects(service.add(event,{content:'失败的新事项',dueAt:now}),/临时只读/)
  service.save = write
  const future = await service.add(event,{content:'恢复后的事项',dueAt:new Date(+now+3600000)})
  await service.tick(+now)
  assert.equal(messages.length,1)
  assert.deepEqual(JSON.parse(await fs.readFile(service.file,'utf8')).tasks, [future])
})

test('解析中文数字', () => {
  assert.equal(chineseNumber('三十'), 30)
  assert.equal(chineseNumber('十五'), 15)
  assert.equal(chineseNumber('8'), 8)
})

test('解析明天中文时间和事项', () => {
  const result = parseReminder('提醒我明天上午八点交作业', now)
  assert.equal(result.dueAt.toISOString(), '2026-08-30T00:00:00.000Z')
  assert.equal(result.content, '交作业')
})

test('北京时间刚过元旦零点，今天、明天和省略日期的八点各自落到正确日期', () => {
  const afterMidnight = new Date('2026-12-31T16:10:00Z')
  for (const when of ['今早八点','今天8点','上午八点','8点']) {
    const result = parseReminder(when + '提醒我提交表格', afterMidnight)
    assert.equal(result.dueAt.toISOString(), '2027-01-01T00:00:00.000Z', when)
    assert.equal(result.content, '提交表格')
  }
  for (const when of ['明早八点','明晨8点','明天早上8点']) {
    const result = parseReminder('提醒我' + when + '提交表格', afterMidnight)
    assert.equal(result.dueAt.toISOString(), '2027-01-02T00:00:00.000Z', when)
    assert.equal(result.content, '提交表格')
  }
  assert.equal(parseReminder('明晚八点提醒我填表', afterMidnight).dueAt.toISOString(), '2027-01-02T12:00:00.000Z')
})

test('今天已过的时刻以及省略日期的过去时刻须重新确认，内部提取可保留过去的原日期', () => {
  const at = new Date('2026-12-31T16:10:00Z')
  const text = '今天凌晨十二点提醒我给同学发资料'
  assert.match(parseReminder(text, at).error, /已经过去/)
  assert.match(parseReminder('00:01提醒我交资料', at).error, /明天/)
  const result = parseReminder(text, at, {allowPast:true})
  assert.equal(result.dueAt.toISOString(), '2026-12-31T16:00:00.000Z')
  assert.equal(result.content, '给同学发资料')
  assert.match(parseReminder('1月1号23:00提醒我休息', new Date('2027-01-01T15:59:30Z')).error, /已经过去/)
  assert.match(parseReminder('2027年2月31日八点提醒我起床', at, {allowPast:true}).error, /日期不正确/)
})

test('北京时间中午、凌晨与晚上十二点准确区分并保留跨日', () => {
  for (const [text, expected] of [
    ['正午12', {hour:12,minute:0}], ['中午一点半', {hour:13,minute:30}],
    ['凌晨十二点三刻', {hour:0,minute:45}], ['午夜十二', {hour:0,minute:0}],
    ['今晚十二点半', {hour:0,minute:30,dayOffset:1}], ['明晚八点一刻', {hour:20,minute:15}],
    ['08：05', {hour:8,minute:5}], ['24:00',null], ['8:61',null], ['08:',null], ['08:000',null], ['一会儿',null],
  ]) assert.deepEqual(reminderClock(text), expected, text)
  const yearEnd = new Date('2026-12-31T13:00:00Z')
  assert.equal(parseReminder('今晚十二点半提醒我看消息',yearEnd).dueAt.toISOString(),'2026-12-31T16:30:00.000Z')
  assert.equal(parseReminder('明天凌晨十二点提醒我看消息',yearEnd).dueAt.toISOString(),'2026-12-31T16:00:00.000Z')
  assert.equal(parseReminder('明天正午12提醒我吃饭',yearEnd).dueAt.toISOString(),'2027-01-01T04:00:00.000Z')
})

test('与提醒事项有关的日期和时刻不会悄悄改变实际预约', () => {
  const at = new Date('2026-12-01T16:10:00Z')
  for (const text of ['一会儿提醒我准备明早八点上课的材料','提醒我一会儿检查明早八点的资料','等会儿提醒我关灯']) {
    assert.match(parseReminder(text,at).error,/过几分钟/,text)
  }
  for (const text of ['八点提醒我准备明天八点的课件','提醒我八点准备明天八点的课件']) {
    const result = parseReminder(text,at)
    assert.equal(result.dueAt.toISOString(),'2026-12-02T00:00:00.000Z')
    assert.equal(result.content,'准备明天八点的课件')
  }
  const relative = parseReminder('过半个小时以后提醒我检查明天八点的课件',at)
  assert.equal(relative.dueAt.toISOString(), '2026-12-01T16:40:00.000Z')
  assert.equal(relative.content, '检查明天八点的课件')
  const shortWait = parseReminder('再过十五分钟提醒我填写表格',at)
  assert.equal(shortWait.dueAt.toISOString(), '2026-12-01T16:25:00.000Z')
  assert.equal(shortWait.content, '填写表格')
  for (const content of ['提交三天后的材料', '核对每周五的轮班记录','处理截止到2026年12月8日的申请']) {
    const result = parseReminder('提醒我明早八点' + content,at)
    assert.equal(result.dueAt.toISOString(),'2026-12-03T00:00:00.000Z')
    assert.equal(result.content,content)
  }
  const sunday = parseReminder('本星期天晚上八点提醒我检查下一场的资料',at)
  assert.equal(sunday.dueAt.toISOString(),'2026-12-06T12:00:00.000Z')
  assert.equal(sunday.content,'检查下一场的资料')
})

test('每周、每月晚上十二点以原循环日为基准，跨月与跨年仍按时执行', () => {
  const afterMidnight = new Date('2026-12-01T16:10:00Z')
  const week = parseReminder('每周二晚上十二点半提醒我记录进度',afterMidnight)
  assert.deepEqual(week.recurrence.weekdays,[2])
  assert.equal(week.dueAt.toISOString(),'2026-12-01T16:30:00.000Z')
  assert.equal(nextOccurrence(week.recurrence,week.dueAt).toISOString(),'2026-12-08T16:30:00.000Z')
  const month = parseReminder('每月31号晚上十二点半提醒我存档',new Date('2026-12-31T16:10:00Z'))
  assert.equal(month.dueAt.toISOString(),'2026-12-31T16:30:00.000Z')
  assert.equal(nextOccurrence(month.recurrence,month.dueAt).toISOString(),'2027-01-31T16:30:00.000Z')
})

test('解析下周六/下下周周六/本周X 按周几精确落日期', () => {
  const monday = new Date('2026-08-31T04:00:00.000Z')
  const nextSaturday = parseReminder('提醒我下周六早上8点交作业', monday)
  assert.equal(nextSaturday.content, '交作业')
  assert.equal(nextSaturday.dueAt.toISOString(), '2026-09-12T00:00:00.000Z')
  const weekAfter = parseReminder('提醒我下下周周六早上8点交作业', monday)
  assert.equal(weekAfter.dueAt.toISOString(), '2026-09-19T00:00:00.000Z')
  const thisFriday = parseReminder('提醒我本周五晚上10点开组会', monday)
  assert.equal(thisFriday.content, '开组会')
  assert.equal(thisFriday.dueAt.toISOString(), '2026-09-04T14:00:00.000Z')
})

test('解析相对时间和时间前置', () => {
  const normal = parseReminder('提醒我三十分钟后关火', now)
  const front = parseReminder('2分钟后提醒我喝水', now)
  assert.equal(normal.dueAt.toISOString(), '2026-08-29T04:30:00.000Z')
  assert.equal(front.dueAt.toISOString(), '2026-08-29T04:02:00.000Z')
  assert.equal(front.content, '喝水')
})

test('解析管理员为指定 QQ 创建的提醒', () => {
  const result = parseAdminReminder('提醒：12345678，明天上午八点交作业', now)
  assert.equal(result.userId, '12345678')
  assert.equal(result.parsed.dueAt.toISOString(), '2026-08-30T00:00:00.000Z')
  assert.equal(result.parsed.content, '交作业')
  assert.equal(parseAdminReminder('提醒我明天八点交作业', now), null)
})

test('拒绝过去时间和缺失事项', () => {
  assert.match(parseReminder('提醒我今天上午八点吃饭', now).error, /已经过去/)
  assert.match(parseReminder('提醒我明天八点', now).error, /缺少/)
})

test('解析每天固定时间提醒', () => {
  const result = parseReminder('每天22:45提醒我早点休息哦~', new Date('2026-09-06T12:00:00.000Z'))
  assert.equal(result.content, '早点休息哦~')
  assert.equal(result.recurrence.kind, 'daily')
  assert.equal(result.recurrence.hour, 22)
  assert.equal(result.recurrence.minute, 45)
  assert.equal(result.dueAt.toISOString(), '2026-09-06T14:45:00.000Z')
  assert.equal(nextOccurrence(result.recurrence, result.dueAt).toISOString(), '2026-09-07T14:45:00.000Z')
})

test('解析每周多天固定时间和截止日期', () => {
  const result = parseReminder('每周一、周二、周三早上8:00提醒我提交日报，截止到2026年9月2日', now)
  assert.equal(result.content, '提交日报')
  assert.equal(result.recurrence.kind, 'weekly')
  assert.deepEqual(result.recurrence.weekdays, [1, 2, 3])
  assert.equal(result.recurrence.hour, 8)
  assert.equal(result.recurrence.minute, 0)
  assert.equal(result.dueAt.toISOString(), '2026-08-31T00:00:00.000Z')
  assert.equal(result.recurrence.until, '2026-09-02T15:59:00.000Z')
})

test('解析每月多个固定日期提醒', () => {
  const result = parseReminder('每月1号、15号早上8:00提醒我缴费', new Date('2026-02-10T04:00:00.000Z'))
  assert.equal(result.content, '缴费')
  assert.equal(result.recurrence.kind, 'monthly')
  assert.deepEqual(result.recurrence.daysOfMonth, [1, 15])
  assert.equal(result.dueAt.toISOString(), '2026-02-15T00:00:00.000Z')
  assert.equal(nextOccurrence(result.recurrence, result.dueAt).toISOString(), '2026-03-01T00:00:00.000Z')
})

test('解析每月固定提醒并跳过不存在的日期', () => {
  const result = parseReminder('每月31号晚上8点提醒我缴费', new Date('2026-02-10T04:00:00.000Z'))
  assert.equal(result.content, '缴费')
  assert.equal(result.recurrence.kind, 'monthly')
  assert.deepEqual(result.recurrence.daysOfMonth, [31])
  assert.equal(result.dueAt.toISOString(), '2026-03-31T12:00:00.000Z')
  assert.equal(nextOccurrence(result.recurrence, new Date('2026-03-31T12:00:00.000Z')).toISOString(), '2026-05-31T12:00:00.000Z')
})

test('后台编辑输入会以中国标准时间验证并计算下一次循环', () => {
  const result = reminderUpdateFromInput({ content: '晨会', dueAt: '2026-08-30T08:00', recurrence: { kind: 'weekly', weekdays: [1, 3], until: '2026-09-02' } }, now)
  assert.equal(result.dueAt.toISOString(), '2026-08-31T00:00:00.000Z')
  assert.deepEqual(result.recurrence.weekdays, [1, 3])
  assert.throws(() => reminderUpdateFromInput({ content: '晨会', dueAt: '2026-08-30T08:00', recurrence: { kind: 'weekly', weekdays: [], until: '' } }, now), /至少选择/)
})

test('后台编辑支持每天与每月多日期循环', () => {
  const daily = reminderUpdateFromInput({ content: '早点休息', dueAt: '2026-08-30T22:45', recurrence: { kind: 'daily' } }, now)
  assert.equal(daily.recurrence.kind, 'daily')
  assert.equal(daily.dueAt.toISOString(), '2026-08-30T14:45:00.000Z')
  const monthly = reminderUpdateFromInput({ content: '缴费', dueAt: '2026-08-30T08:00', recurrence: { kind: 'monthly', daysOfMonth: [1, 15] } }, now)
  assert.deepEqual(monthly.recurrence.daysOfMonth, [1, 15])
  assert.equal(monthly.dueAt.toISOString(), '2026-09-01T00:00:00.000Z')
  assert.throws(() => reminderUpdateFromInput({ content: '缴费', dueAt: '2026-08-30T08:00', recurrence: { kind: 'monthly', daysOfMonth: [0] } }, now), /1 到 31/)
})

test('同一私聊重发完全相同的单次提醒只保存一次；原时段和其他来源独立', async t => {
  const {service,owner} = await dueService(t)
  const event = {message_type:'private',user_id:owner,receivedAt:Date.parse('2026-12-02T17:40:00+08:00')}
  const prior = {content:'去画室上课',dueAt:new Date('2026-12-04T17:00:00+08:00')}
  const evening = {content:'12月5日（周六）早上9:00去画室上课',dueAt:new Date('2026-12-04T22:00:00+08:00')}
  const first = await service.add(event,prior)
  const group = await service.add({...event,message_type:'group'},evening)
  const shared = await service.add(event,evening,{createdBy:{userId:'admin'}})
  const repeated = await Promise.all([service.add(event,evening),service.add(event,evening)])
  assert.equal(repeated[0].id,repeated[1].id)
  assert.equal(new Set([first.id,group.id,shared.id,repeated[0].id]).size,4)
  assert.equal(service.list(owner).length,4)
  delete repeated[0].origin
  assert.equal((await service.add(event,evening)).id,repeated[0].id)
  await service.update(owner,repeated[0].id,evening,{paused:true})
  const replacement = await service.add(event,evening)
  assert.notEqual(replacement.id,repeated[0].id)
  const other = await service.add({...event,user_id:'B'.repeat(32)},evening)
  assert.notEqual(other.id,replacement.id)
})

test('只承接本次私聊成功保存的实际提醒时点，跨重启隔离用户、过期、撤销和后台变更', async t => {
  const {service,create,owner,sender,config} = await dueService(t)
  const base = Date.parse('2026-12-02T17:05:00+08:00')
  const evening = new Date('2026-12-02T19:20:00+08:00')
  const privateEvent = {message_type:'private',user_id:owner,receivedAt:base}
  const later = new Date(+evening+3600000)
  const find = (reminders, event=privateEvent, now=base+6000, text='') => JiangysBot.prototype.recentReminderTime.call(
    {config,reminders,privateAllowed:id=>config.value.bot.privateAllowUsers.includes(id)},event,now,text)
  const first = await service.add(privateEvent,{content:'去展厅整理展板',dueAt:evening})
  await service.add({user_id:owner}, {content:'后台任务',dueAt:later})
  assert.equal(find(service).time,'19:20')
  assert.equal(find(service,{...privateEvent,message_type:'group'}),undefined)
  assert.equal(find(service,{...privateEvent,user_id:'B'.repeat(32)}),undefined)
  assert.equal(find(service,privateEvent,base+11*60000),undefined)
  const explicit = '明天同样的时间提醒我交报告'
  assert.equal(find(service,privateEvent,base+45*60000,explicit).time,'19:20')
  assert.equal(find(service,privateEvent,base+25*3600000,explicit),undefined)
  sender.canSendActive=false
  const restarted=create()
  await restarted.init()
  clearInterval(restarted.timer)
  assert.equal(find(restarted).time,'19:20')
  const write = restarted.save.bind(restarted)
  restarted.save = async()=>{throw Error('写入失败')}
  await assert.rejects(restarted.add({...privateEvent,receivedAt:base+1000},{content:'未保存事项',dueAt:later}),/写入失败/)
  assert.equal(find(restarted).time,'19:20')
  restarted.save=write
  const second=await restarted.add({...privateEvent,receivedAt:base+2000},{content:'做Ruby实验',dueAt:evening})
  await restarted.remove(owner,second.id)
  assert.equal(find(restarted),undefined)
  await restarted.update(owner,first.id,{content:first.content,dueAt:evening},{event:{...privateEvent,receivedAt:base+3000}})
  assert.equal(find(restarted).time,'19:20')
  await restarted.update(owner,first.id,{content:first.content,dueAt:later})
  assert.equal(find(restarted),undefined)
  await restarted.add({...privateEvent,receivedAt:base+4000},{content:'资讯',dueAt:later},{job:{mode:'headlines',target:'查新闻'}})
  assert.equal(find(restarted),undefined)
})

test('工作日排期跨周末，指定多日期在末次送达后结束，月份缺失的日号不会溢出', () => {
  const after = new Date('2026-12-04T17:30:00+08:00')
  const workdays = parseReminder('每个工作日17:30提醒我记工时',after)
  assert.equal(workdays.content,'记工时')
  assert.equal(workdays.dueAt.toISOString(),'2026-12-07T09:30:00.000Z')
  const selected = parseReminder('2026-12-09、2027-03-01 17:30提醒我记工时',after)
  assert.deepEqual(selected.recurrence.dates,['2026-12-09','2027-03-01'])
  const last = nextOccurrence(selected.recurrence,selected.dueAt)
  assert.equal(last.toISOString(),'2027-03-01T09:30:00.000Z')
  assert.equal(nextOccurrence(selected.recurrence,last),null)
  assert.match(parseReminder('2027年2月29日和3月1日9点提醒我缴费',after).error,/日期/)
  const monthly = parseReminder('每月29、31日9点提醒我缴费',new Date('2027-01-31T09:00:00+08:00'))
  assert.equal(monthly.content,'缴费')
  assert.equal(monthly.dueAt.toISOString(),'2027-03-29T01:00:00.000Z')
})

test('主题、提示词和索引一起保存，改时保留原提示词，改目标重新生成后才生效',async t => {
  const drafts = []
  const {service,event,owner,create,sender,messages} = await dueService(t,{
    async draftTask(input) {
      drafts.push(input)
      if (input.content==='失败') throw Error('模型暂不可用')
      return {subject:input.content,prompt:'到点后为本人处理'+input.content}
    },
    async compose(_facts,task) { return '收到指令。'+task.prompt },
  })
  const saved = await service.add(event,{content:'实验签到',dueAt:now})
  const later = new Date(+now+3600000)
  assert.equal(saved.subject,'实验签到')
  assert.equal(saved.taskEmbedding.length,256)
  const moved = await service.update(owner,saved.id,{content:saved.content,dueAt:later})
  assert.equal(moved.prompt,saved.prompt)
  assert.equal(drafts.length,1)
  await assert.rejects(service.update(owner,saved.id,{content:'失败',dueAt:later}),/模型暂不可用/)
  assert.equal(service.list()[0],moved)
  const edited = await service.update(owner,saved.id,{content:'新实验报告',dueAt:later})
  assert.equal(drafts.at(-1).previous.subject,saved.subject)
  assert.notEqual(edited.taskIndexKey,saved.taskIndexKey)
  sender.canSendActive = false
  const reopened = create()
  await reopened.init()
  clearInterval(reopened.timer)
  assert.equal(reopened.list()[0].prompt,edited.prompt)
  sender.canSendActive = true
  await reopened.tick(+later)
  assert.deepEqual(messages.map(m=>m.text),['收到指令。到点后为本人处理新实验报告'])
})

test('旧提醒初次唤醒补写提示词；模型失败时不发送旧文案，恢复后根据新提示词执行',async t => {
  let fail=true, executions=0
  const {service,event,create,sender,messages} = await dueService(t,{
    async draftTask({content}) {
      if (fail) throw Error('模型暂不可用')
      return {subject:content,prompt:'请提醒本人'+content}
    },
    async compose(_facts,task){ executions++; return task.prompt+'。' },
  })
  const old={id:'legacy',userId:event.user_id,content:'去展厅',dueAt:now.toISOString(),attempts:0,
    prepared:{text:'旧版待发消息',dueAt:now.toISOString(),deliveryDate:'2026-08-29'}}
  await fs.writeFile(service.file,JSON.stringify([old]))
  sender.canSendActive=false
  const reopened=create()
  await reopened.init()
  clearInterval(reopened.timer)
  assert.equal(reopened.list()[0].taskEmbedding.length,256)
  assert.equal(reopened.list()[0].prompt,undefined)
  sender.canSendActive=true
  await reopened.tick(+now)
  assert.equal(executions,0)
  assert.deepEqual(messages,[])
  fail=false
  await reopened.tick(+now+5000)
  assert.deepEqual(messages.map(m=>m.text),['请提醒本人去展厅。'])
  assert.equal(executions,1)
})

test('模型部分摘录时保留完整的多日期列表，星期范围可与独立日期组合', () => {
  const full = '请把任务改成每月1号、15号和31号9点提醒'
  const calendar = parseCalendarRule('每月1号',now,full)
  assert.deepEqual(calendar.rule,{kind:'monthly',daysOfMonth:[1,15,31]})
  assert.equal(calendar.phrase,'每月1号、15号和31号')
  const weekly = parseReminder('每周一、周三到周五9点提醒我做实验',now)
  assert.deepEqual(weekly.recurrence.weekdays,[1,3,4,5])
  assert.equal(weekly.content,'做实验')
  assert.deepEqual(parseCalendarRule('每周五到周一',now).rule.weekdays,[1,5,6,7])
  assert.deepEqual(parseCalendarRule('每周一三点',now).rule.weekdays,[1])
})

test('后台编辑指定的下次执行日期为下界，跳过该日前的工作日及自选日', () => {
  const now = new Date('2026-12-06T11:00:00+08:00')
  const at = recurrence => reminderUpdateFromInput({content:'开工',dueAt:'2027-01-01T09:00',recurrence},now).dueAt.toISOString()
  assert.equal(at({kind:'workdays'}),'2027-01-01T01:00:00.000Z')
  assert.equal(at({kind:'weekly',weekdays:[1]}),'2027-01-04T01:00:00.000Z')
  assert.equal(at({kind:'dates',dates:['2026-12-07','2027-01-03']}),'2027-01-03T01:00:00.000Z')
})
