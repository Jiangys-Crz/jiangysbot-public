import path from 'node:path'
import { SendPacer } from './human-delay.js'
import { DATA_DIR, isQQOpenId, readJson, shanghaiDateTime, writeJson } from './utils.js'
import { nextOccurrence, reminderUpdateFromInput } from './reminders.js'

const MAX_IMAGES = 10
const MAX_IMAGE_SOURCE_LENGTH = 2 * 1024 * 1024

function id() { return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}` }

function imagesFrom(value) {
  const values = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/\r?\n/) : []
  const images = [...new Set(values.map((item) => String(item || '').trim()).filter(Boolean))]
  if (images.length > MAX_IMAGES) throw new Error(`每个定时任务最多包含 ${MAX_IMAGES} 张图片。`)
  if (images.reduce((total, image) => total + image.length, 0) > 2.5 * 1024 * 1024) throw new Error('图片数据总量过大，请将本机上传图片总大小控制在 2MB 以内。')
  for (const image of images) {
    if (image.length > MAX_IMAGE_SOURCE_LENGTH) throw new Error('单张图片数据过大，请控制在 2MB 以内。')
    if (!/^https?:\/\//i.test(image) && !/^data:image\/(?:png|jpe?g|gif|webp);base64,/i.test(image) && !/^base64:\/\//i.test(image)) throw new Error('图片仅支持 http(s) 链接或 PNG/JPEG/GIF/WebP 图片文件。')
  }
  return images
}

function targetFrom(input, requireOpenId) {
  const type = String(input?.targetType || '').trim()
  const targetId = String(input?.targetId || '').trim()
  if (!['private', 'group'].includes(type)) throw new Error('请选择发送对象类型。')
  if (!isQQOpenId(targetId) && (requireOpenId || !/^\d{5,}$/.test(targetId))) throw new Error(type === 'group' ? '请填写 32 位群 OpenID。' : '请填写 32 位私聊用户 OpenID。')
  return { type, id: targetId }
}

export function scheduledTaskInput(input, now = new Date(), requireOpenId = false) {
  const content = String(input?.content || '').trim()
  const images = imagesFrom(input?.images)
  if (!content && !images.length) throw new Error('请填写消息内容或至少添加一张图片。')
  // 复用提醒的北京时间、循环与截止日期校验；图片消息用占位文本完成时间校验，实际内容保持为空。
  const timing = reminderUpdateFromInput({ ...input, content: content || '图片消息' }, now)
  return { target: targetFrom(input, requireOpenId), content, images, dueAt: timing.dueAt, recurrence: timing.recurrence }
}

export function scheduledTaskMessage(task) {
  const segments = []
  if (task.content) segments.push({ type: 'text', data: { text: task.content } })
  for (const source of task.images || []) {
    const file = source.startsWith('data:') ? `base64://${source.slice(source.indexOf(',') + 1)}` : source
    segments.push({ type: 'image', data: { file } })
  }
  return segments
}

export class ScheduledTaskService {
  constructor(config, onebot, logger, options = {}) {
    this.config = config; this.onebot = onebot; this.logger = logger
    this.file = options.file || path.join(DATA_DIR, 'scheduled-tasks.json')
    this.tasks = []; this.timer = null; this.ticking = false; this.pendingSave = Promise.resolve()
    this.pacer = new SendPacer(config, logger, 'JiangysBot/ScheduledTask')
  }
  async init() { this.tasks = await readJson(this.file, []); this.reschedule(); await this.tick() }
  reschedule() { clearInterval(this.timer); this.timer = setInterval(() => this.tick(), Math.max(1, this.config.value.scheduledTasks.checkIntervalSeconds) * 1000); this.timer.unref() }
  save() {
    this.pendingSave = this.pendingSave.catch(() => {}).then(() => writeJson(this.file, this.tasks))
    return this.pendingSave
  }
  list() { return [...this.tasks].sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt)) }
  find(taskId) { return this.tasks.find((task) => task.id === taskId) }
  async add(input) {
    const parsed = scheduledTaskInput(input, new Date(), Boolean(this.config.value.qq))
    const task = { id: id(), target: parsed.target, content: parsed.content, images: parsed.images, dueAt: parsed.dueAt.toISOString(), recurrence: parsed.recurrence || null, createdAt: new Date().toISOString(), attempts: 0, retryAt: null }
    this.tasks.push(task); await this.save()
    this.logger.info('JiangysBot/ScheduledTask', `create task_id=${task.id} target=${task.target.type}:${task.target.id} due_at=${task.dueAt} recurrence=${task.recurrence?.kind || 'none'} images=${task.images.length}`)
    return task
  }
  async update(taskId, input) {
    const task = this.find(taskId); if (!task) return null
    const parsed = scheduledTaskInput(input, new Date(), Boolean(this.config.value.qq))
    Object.assign(task, { target: parsed.target, content: parsed.content, images: parsed.images, dueAt: parsed.dueAt.toISOString(), recurrence: parsed.recurrence || null, attempts: 0, retryAt: null, updatedAt: new Date().toISOString() })
    delete task.lastError; delete task.deliveredParts; await this.save()
    this.logger.info('JiangysBot/ScheduledTask', `update task_id=${task.id} target=${task.target.type}:${task.target.id} due_at=${task.dueAt} recurrence=${task.recurrence?.kind || 'none'} images=${task.images.length}`)
    return task
  }
  async remove(taskId) {
    const task = this.find(taskId); if (!task) return null
    this.tasks = this.tasks.filter((item) => item.id !== task.id); await this.save()
    this.logger.info('JiangysBot/ScheduledTask', `remove task_id=${task.id} target=${task.target.type}:${task.target.id}`)
    return task
  }
  async deliver(task) {
    const target = task.target
    const message = scheduledTaskMessage(task)
    const send = target.type === 'group' ? this.onebot.sendGroup.bind(this.onebot) : this.onebot.sendPrivate.bind(this.onebot)
    if (!this.config.value.qq) return send(target.id, message)
    for (let index = task.deliveredParts || 0; index < message.length; index += 1) {
      if (task.target !== target || !this.tasks.includes(task)) return
      await send(target.id, [message[index]])
      if (task.target !== target || !this.tasks.includes(task)) return
      task.deliveredParts = index + 1
      await this.save()
    }
  }
  async tick(nowValue = Date.now()) {
    if (this.ticking || !this.config.value.scheduledTasks.enabled || this.onebot.canSendActive === false) return
    this.ticking = true
    try {
      const now = Number(nowValue)
      for (const task of [...this.tasks]) {
        if ((this.config.value.qq && !isQQOpenId(task.target.id)) || new Date(task.dueAt).getTime() > now || (task.retryAt && new Date(task.retryAt).getTime() > now)) continue
        const target = task.target
        try {
          // 多个任务同一时刻到点时按 2~3 秒间隔依次发出，避免秒群发。
          await this.pacer.run(() => task.target === target && this.tasks.includes(task) && this.deliver(task))
          if (task.target !== target || !this.tasks.includes(task)) continue
          const next = nextOccurrence(task.recurrence, new Date(now))
          if (next) {
            task.dueAt = next.toISOString(); task.retryAt = null; task.attempts = 0; delete task.lastError; delete task.deliveredParts
            this.logger.info('JiangysBot/ScheduledTask', `deliver status=ok task_id=${task.id} target=${task.target.type}:${task.target.id} next_due_at=${task.dueAt}`)
          } else {
            this.tasks = this.tasks.filter((item) => item.id !== task.id)
            this.logger.info('JiangysBot/ScheduledTask', `deliver status=ok task_id=${task.id} target=${task.target.type}:${task.target.id} completed=true scheduled_at=${shanghaiDateTime(task.dueAt)}`)
          }
        } catch (error) {
          if (task.target !== target || !this.tasks.includes(task)) continue
          task.attempts = Number(task.attempts || 0) + 1; task.lastError = error.message
          task.retryAt = new Date(now + this.config.value.scheduledTasks.retryIntervalSeconds * 1000).toISOString()
          this.logger.warn('JiangysBot/ScheduledTask', `deliver status=retry task_id=${task.id} target=${task.target.type}:${task.target.id} attempts=${task.attempts} error=${error.message}`)
        }
      }
      await this.save()
    } finally { this.ticking = false }
  }
}
