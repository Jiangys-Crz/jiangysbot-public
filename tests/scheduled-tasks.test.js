import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { composeScheduledBroadcast, scheduledTaskInput, scheduledTaskMessage, ScheduledTaskService } from '../src/scheduled-tasks.js'
import { JiangysBot } from '../src/bot.js'
import { defaults } from '../src/config.js'

const logger = { info() {}, warn() {} }

const model = {
  async draftTask({content}) { return {subject:content,prompt:'请给收件人发一句关于'+content+'的消息。'} },
  async compose(task) { assert.ok(task.prompt); return '现在'+task.content+'。' },
}

test('后台定时群发在每次到点时搜索并注明新闻来源，重启重试只补发漏掉的图片', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scheduled-web-'))
  t.after(() => fs.rm(dir, {recursive:true, force:true}))
  const file = path.join(dir, 'tasks.json')
  const config = {value:structuredClone(defaults)}
  config.value.ai.apiKey = 'mock'
  config.value.scheduledTasks.enabled = true
  config.value.scheduledTasks.retryIntervalSeconds = 60
  const target = {type:'group', id:'B'.repeat(32)}
  let issue = 0, imageFails = true
  const sent = []
  const adapter = {async sendGroup(id, [segment]) {
    assert.equal(id, target.id)
    if (segment.type === 'image' && imageFails) throw Error('图片发送失败')
    sent.push(segment)
  }}
  const web = {async recentHeadlines(options) {
    assert.deepEqual(options, {query:'航天', limit:3, searchWeb:true})
    return [{title:'航天新闻', url:'https://news.example.org/space/' + ++issue, snippet:'发射窗口已公布'}]
  }}
  const request = '在群里告诉大家最新航天新闻，附一句摘要'
  const ai = {async complete(messages, {label}) {
    const input = JSON.parse(messages[1].content)
    if (label === '生成定时发送正文') {
      assert.equal(input.request, request)
      assert.ok(!messages[1].content.includes(target.id))
      return JSON.stringify({action:'headlines', query:'航天', text:'未经查证的消息'})
    }
    assert.equal(label, '整理网页搜索结果')
    assert.equal(input.question, request)
    return '发射窗口已公布 [1]。'
  }}
  function makeService() {
    const bot = new JiangysBot(config, {}, adapter, logger, {}, null, {webResearch:web})
    bot.ai = ai
    bot.scheduledTasks.file = file
    return bot.scheduledTasks
  }
  const now = Date.parse('2026-12-08T00:00:00Z')
  let service = makeService()
  service.tasks = [{id:'task',target,subject:'航天新闻',prompt:'查近期消息，发给群友。',content:request,
    images:['https://example.org/space.png'], dueAt:new Date(now).toISOString(), recurrence:{kind:'daily',hour:8,minute:0}}]
  await service.tick(now)
  assert.match(sent[0].data.text, /发射窗口已公布.*\[1\]/)
  assert.ok(sent[0].data.text.includes('https://news.example.org/space/1'))
  assert.ok(!sent[0].data.text.includes('未经查证'))
  service = makeService()
  service.tasks = JSON.parse(await fs.readFile(file, 'utf8'))
  imageFails = false
  await service.tick(now + 60000)
  assert.equal(issue, 1)
  await service.tick(now + 86400000)
  assert.deepEqual(sent.map(segment => segment.type), ['text','image','text','image'])
  assert.ok(sent[2].data.text.includes('https://news.example.org/space/2'))
})

test('后台私聊查询只提交公开主题，私人通知与纯图片不需要搜索', async () => {
  const now = Date.parse('2026-12-08T00:00:00Z')
  const task = {target:{type:'private',id:'user'},content:'收集明天成都的天气，告诉我通勤是否带伞',dueAt:now,images:[]}
  const lookups = []
  const lookup = {async research(...args) {
    lookups.push(args)
    return {results:[], summary:'未经核实的预报'}
  }}
  const answer = (action, input = task) => composeScheduledBroadcast({complete:async () => JSON.stringify(action)}, input, now, lookup)
  assert.match(await answer({action:'research', query:'成都 12月9日 降水预报'}), /没有查到能核实/)
  await assert.rejects(answer({action:'research', query:'提醒我 成都 私聊天气'}), /私人信息/)
  await assert.rejects(answer({action:'headlines', query:''}), /公开主题/)
  await assert.rejects(answer({action:'send', text:'今天有雨 https://made-up.example.org/weather'}), /未经核实的链接/)
  assert.equal(await answer({action:'send',text:'出门前记得查天气。'}, {...task,content:'提醒我查天气'}), '出门前记得查天气。')
  assert.equal(await answer({action:'send',text:''}, {...task,content:'',images:['https://example.org/photo.png']}), '')
  assert.deepEqual(lookups, [['成都 12月9日 降水预报']])
})

test('后台预报只查委托中的城市与目标日，再让 AI 用核实数据写提醒', async () => {
  const config = {value:structuredClone(defaults)}
  const bot = new JiangysBot(config, {}, {}, logger, {})
  const at = Date.parse('2026-12-08T13:00:00Z')
  const task = {content:'根据成都次日天气告诉大家要不要带伞', subject:'通勤预报',prompt:'根据预报回答是否带伞。',dueAt:at}
  let city = '成都', returnedCity = '成都', writes = 0, lookups = 0
  bot.weatherService.query = async location => {
    lookups++
    assert.equal(location, '成都')
    return {city:returnedCity, forecast:[{date:'2026-12-08',weather_day:'晴'},{date:'2026-12-09',weather_day:'小雨'}]}
  }
  bot.ai = {async complete(messages, {label}) {
    if (label === '生成定时发送正文') return JSON.stringify({action:'weather',city,day:'次日'})
    assert.equal(label, '组织通知措辞')
    assert.match(JSON.parse(messages[1].content).facts.forecast, /小雨/)
    writes++
    return '[[city]][[date]]预报有小雨，出门记得带伞。'
  }}
  assert.equal(await bot.scheduledTasks.compose(task, at), '成都2026-12-09预报有小雨，出门记得带伞。')
  returnedCity = '太原'
  assert.match(await bot.scheduledTasks.compose(task, at), /成都 2026-12-09 的预报暂时没有可核实的数据/)
  city = '太原'
  await assert.rejects(bot.scheduledTasks.compose(task, at), /城市或日期/)
  assert.equal(lookups, 2)
  assert.equal(writes, 1)
})

test('后台混合简报独立查新闻与 GitHub 项目，项目为空仍如实送达', async () => {
  const config = {value:structuredClone(defaults)}
  const lookups = []
  const web = {
    async githubProjects(options) { lookups.push(options); return [] },
    async recentHeadlines({query}) { assert.equal(query,'AI'); return [{title:'AI 新闻',url:'https://news.example.org/ai'}] },
  }
  const bot = new JiangysBot(config, {}, {}, logger, {}, null, {webResearch:web})
  const now = Date.parse('2026-12-08T13:00:00Z')
  bot.ai = {complete:async () => JSON.stringify({action:'briefing',lookups:[{action:'headlines',query:'AI'},{action:'research',query:'本周 GitHub 热门项目'}]})}
  const message = await bot.scheduledTasks.compose({content:'给群友准备 AI 新闻，还有本周 GitHub 热门项目',dueAt:now},now)
  assert.equal(lookups.length,1)
  assert.equal(lookups[0].period,'weekly')
  assert.ok(!lookups[0].language)
  assert.ok(message.includes('https://news.example.org/ai'))
  assert.match(message,/没有查到符合条件的 GitHub 热门项目/)
})

test('定时任务后台输入复用循环提醒规则，并支持图片消息', () => {
  const parsed = scheduledTaskInput({ targetType: 'group', targetId: '123456', content: '早安', images: ['https://example.com/good-morning.png'], dueAt: '2026-09-09T08:00', recurrence: { kind: 'weekly', weekdays: [1, 3], until: '2026-09-30' } }, new Date('2026-09-08T01:00:00.000Z'))
  assert.deepEqual(parsed.target, { type: 'group', id: '123456' })
  assert.equal(parsed.recurrence.kind, 'weekly')
  assert.equal(parsed.dueAt.toISOString(), '2026-09-09T00:00:00.000Z')
  assert.deepEqual(scheduledTaskMessage({ content: parsed.content, images: parsed.images }), [{ type: 'text', data: { text: '早安' } }, { type: 'image', data: { file: 'https://example.com/good-morning.png' } }])
  assert.throws(() => scheduledTaskInput({ targetType: 'private', targetId: '10001', content: '', images: [], dueAt: '2026-09-09T08:00' }, new Date('2026-09-08T01:00:00.000Z')), /消息内容/)
})

test('定时任务向群聊发送图片，并在每日循环后推进下次时间', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-scheduled-task-')); t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const sent = []; const onebot = { async sendGroup(groupId, message) { sent.push({ groupId, message }) }, async sendPrivate() { throw new Error('不应发送私聊') } }
  const config = { value: { scheduledTasks: { enabled: true, checkIntervalSeconds: 10, retryIntervalSeconds: 60 } } }
  const service = new ScheduledTaskService(config, onebot, logger, { ...model, file: path.join(directory, 'scheduled-tasks.json') })
  service.tasks = [{ id: 'task-1', target: { type: 'group', id: '123456' }, content: '打卡', images: ['data:image/png;base64,aGVsbG8='], dueAt: '2026-09-08T00:00:00.000Z', recurrence: { kind: 'daily', hour: 8, minute: 0 }, attempts: 0, retryAt: null }]
  await service.tick(Date.parse('2026-09-08T00:00:00.000Z'))
  assert.equal(sent.length, 1)
  assert.equal(sent[0].groupId, '123456')
  assert.deepEqual(sent[0].message, [{ type: 'text', data: { text: '现在打卡。' } }, { type: 'image', data: { file: 'base64://aGVsbG8=' } }])
  assert.equal(service.tasks[0].dueAt, '2026-09-09T00:00:00.000Z')
})

test('定时任务发送失败后按配置保留并等待重试', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-scheduled-task-')); t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const onebot = { async sendPrivate() { throw new Error('连接断开') }, async sendGroup() { throw new Error('连接断开') } }
  const config = { value: { scheduledTasks: { enabled: true, checkIntervalSeconds: 10, retryIntervalSeconds: 60 } } }
  const service = new ScheduledTaskService(config, onebot, logger, { ...model, file: path.join(directory, 'scheduled-tasks.json') })
  service.tasks = [{ id: 'task-2', target: { type: 'private', id: '10001' }, content: '测试', images: [], dueAt: '2026-09-08T00:00:00.000Z', recurrence: null, attempts: 0, retryAt: null }]
  await service.tick(Date.parse('2026-09-08T00:00:00.000Z'))
  assert.equal(service.tasks.length, 1)
  assert.equal(service.tasks[0].attempts, 1)
  assert.equal(service.tasks[0].retryAt, '2026-09-08T00:01:00.000Z')
})

test('QQ 多段定时任务保存逐段进度，恢复后只重发失败的图片', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-scheduled-task-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const file = path.join(directory, 'scheduled-tasks.json')
  const targetId = '0123456789ABCDEF0123456789ABCDEF'
  const config = { value: { qq: {}, scheduledTasks: { enabled: true, retryIntervalSeconds: 60 } } }
  const sent = []
  let imageFails = true
  const adapter = { async sendGroup(id, message) {
    assert.equal(id, targetId)
    assert.equal(message.length, 1)
    const { type } = message[0]
    if (type === 'image' && imageFails) throw new Error('临时发送失败')
    sent.push(type)
  } }
  const service = new ScheduledTaskService(config, adapter, logger, { ...model, file })
  const now = Date.parse('2026-09-09T00:00:00.000Z')
  const input = { targetType: 'group', targetId, content: '早安', images: ['https://example.com/morning.png'], dueAt: '2026-09-09T08:00' }
  assert.equal(scheduledTaskInput(input, new Date(now - 3600000), true).target.id, targetId)
  assert.throws(() => scheduledTaskInput({ ...input, targetId: '12345' }, new Date(now - 3600000), true), /群 OpenID/)
  service.tasks = [{ id: 'task', target: { type: 'group', id: targetId }, content: input.content, images: input.images, dueAt: new Date(now).toISOString() }]
  await service.tick(now)
  assert.deepEqual(sent, ['text'])
  const saved = JSON.parse(await fs.readFile(file, 'utf8'))
  assert.equal(saved[0].deliveredParts, 1)
  const restarted = new ScheduledTaskService(config, adapter, logger, { ...model, file })
  restarted.tasks = saved
  imageFails = false
  await restarted.tick(now + 60000)
  assert.deepEqual(sent, ['text', 'image'])
  assert.deepEqual(restarted.tasks, [])
})

test('后台保存失败时创建、修改和删除都不会改变可执行任务', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'scheduled-atomic-'))
  t.after(() => fs.rm(dir,{recursive:true,force:true}))
  const service = new ScheduledTaskService({value:{}},{},logger,{...model,file:path.join(dir,'tasks.json')})
  const input = {targetType:'group',targetId:'123456',content:'请交作业',dueAt:'2099-05-01T09:00'}
  const save = service.save.bind(service)
  service.save = async () => { throw Error('写入失败') }
  await assert.rejects(service.add(input),/写入失败/)
  assert.deepEqual(service.list(),[])
  service.save = save
  const saved = await service.add(input)
  service.save = async () => { throw Error('写入失败') }
  await assert.rejects(service.update(saved.id,{...input,content:'交还设备'}),/写入失败/)
  await assert.rejects(service.remove(saved.id),/写入失败/)
  assert.deepEqual(service.list(),[saved])
})

test('AI 故障只记重试，恢复后每次发送本次生成的正文',async t=>{
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'scheduled-ai-retry-'))
  t.after(() => fs.rm(dir,{recursive:true,force:true}))
  const sent = []
  let available = false, generations = 0
  const service = new ScheduledTaskService({value:{scheduledTasks:{enabled:true,retryIntervalSeconds:60}}},
    {sendGroup:async (_,segments)=>sent.push(segments[0].data.text)},logger,{
      ...model,file:path.join(dir,'tasks.json'),async compose(task) {
        assert.match(task.prompt,/准备晨会/)
        if (!available) throw Error('暂时无法生成')
        return '第'+(++generations)+'天的晨会开始了。'
      }})
  const task = await service.add({targetType:'group',targetId:'123456',content:'准备晨会',
    dueAt:'2099-05-01T09:00',recurrence:{kind:'daily'}})
  const at = Date.parse(task.dueAt)
  await service.tick(at)
  assert.deepEqual(sent,[])
  assert.equal(service.list()[0].attempts,1)
  available = true
  await service.tick(at+60000)
  await service.tick(at+86400000)
  assert.deepEqual(sent,['第1天的晨会开始了。','第2天的晨会开始了。'])
})
