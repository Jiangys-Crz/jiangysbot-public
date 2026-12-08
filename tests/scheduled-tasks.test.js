import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { scheduledTaskInput, scheduledTaskMessage, ScheduledTaskService } from '../src/scheduled-tasks.js'

const logger = { info() {}, warn() {} }

const model = {
  async draftTask({content}) { return {subject:content,prompt:'请给收件人发一句关于'+content+'的消息。'} },
  async compose(task) { assert.ok(task.prompt); return '现在'+task.content+'。' },
}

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
