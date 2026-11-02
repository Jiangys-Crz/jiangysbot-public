import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { scheduledTaskInput, scheduledTaskMessage, ScheduledTaskService } from '../src/scheduled-tasks.js'

const logger = { info() {}, warn() {} }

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
  const service = new ScheduledTaskService(config, onebot, logger, { file: path.join(directory, 'scheduled-tasks.json') })
  service.tasks = [{ id: 'task-1', target: { type: 'group', id: '123456' }, content: '打卡', images: ['data:image/png;base64,aGVsbG8='], dueAt: '2026-09-08T00:00:00.000Z', recurrence: { kind: 'daily', hour: 8, minute: 0 }, attempts: 0, retryAt: null }]
  await service.tick(Date.parse('2026-09-08T00:00:00.000Z'))
  assert.equal(sent.length, 1)
  assert.equal(sent[0].groupId, '123456')
  assert.deepEqual(sent[0].message, [{ type: 'text', data: { text: '打卡' } }, { type: 'image', data: { file: 'base64://aGVsbG8=' } }])
  assert.equal(service.tasks[0].dueAt, '2026-09-09T00:00:00.000Z')
})

test('定时任务发送失败后按配置保留并等待重试', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-scheduled-task-')); t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const onebot = { async sendPrivate() { throw new Error('连接断开') }, async sendGroup() { throw new Error('连接断开') } }
  const config = { value: { scheduledTasks: { enabled: true, checkIntervalSeconds: 10, retryIntervalSeconds: 60 } } }
  const service = new ScheduledTaskService(config, onebot, logger, { file: path.join(directory, 'scheduled-tasks.json') })
  service.tasks = [{ id: 'task-2', target: { type: 'private', id: '10001' }, content: '测试', images: [], dueAt: '2026-09-08T00:00:00.000Z', recurrence: null, attempts: 0, retryAt: null }]
  await service.tick(Date.parse('2026-09-08T00:00:00.000Z'))
  assert.equal(service.tasks.length, 1)
  assert.equal(service.tasks[0].attempts, 1)
  assert.equal(service.tasks[0].retryAt, '2026-09-08T00:01:00.000Z')
})
