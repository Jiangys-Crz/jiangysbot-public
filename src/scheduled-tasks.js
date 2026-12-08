import path from 'node:path'
import { SendPacer } from './human-delay.js'
import { DATA_DIR, isQQOpenId, readJson, shanghaiDateTime, writeJson } from './utils.js'
import { nextOccurrence, reminderUpdateFromInput } from './reminders.js'
import { taskInstructionFields } from './task-record.js'
import { indexTaskRecord } from './task-retrieval.js'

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

export async function composeScheduledBroadcast(ai, task, now) {
  const imageOnly = !task.content && task.images?.length > 0
  const result = await ai.complete([
    {role:'system',content:'执行管理员保存的定时消息提示词。用简短自然的中文写给收件人，只输出可以直接发送的正文。保留原始事项中的专名、数字和链接。图片由程序发送；如果只要求发图，确认发送时返回 SEND_IMAGES。不猜测图片内容，不声称完成未执行的外部操作。'},
    {role:'user',content:JSON.stringify({subject:task.subject,prompt:task.prompt,request:task.content,
      scheduledAt:shanghaiDateTime(task.dueAt),now:shanghaiDateTime(now),attachedImages:task.images?.length || 0})},
  ], {label:'生成定时发送正文',maxTokens:1000,maxRetries:1,timeoutMs:30000})
  if (typeof result !== 'string' || !result.trim() ||
      (imageOnly && result.trim() !== 'SEND_IMAGES') || (!imageOnly && result.trim() === 'SEND_IMAGES'))
    throw new Error('AI 尚未生成定时消息。')
  return imageOnly ? '' : result.trim()
}

export class ScheduledTaskService {
  constructor(config, onebot, logger, options = {}) {
    this.config = config; this.onebot = onebot; this.logger = logger
    this.file = options.file || path.join(DATA_DIR, 'scheduled-tasks.json')
    this.draftTask = options.draftTask
    this.compose = options.compose
    this.sentParts = new WeakMap()
    this.tasks = []; this.timer = null; this.ticking = false; this.pendingSave = Promise.resolve()
    this.pacer = new SendPacer(config, logger, 'JiangysBot/ScheduledTask')
  }
  async init() {
    const saved = await readJson(this.file, [])
    this.tasks = saved.map(indexTaskRecord)
    if (this.tasks.some((task,i) => task !== saved[i])) await this.save()
    this.reschedule(); await this.tick()
  }
  reschedule() { clearInterval(this.timer); this.timer = setInterval(() => this.tick().catch(error => this.logger.warn('JiangysBot/ScheduledTask', error.message)), Math.max(1, this.config.value.scheduledTasks.checkIntervalSeconds) * 1000); this.timer.unref() }
  save(tasks = this.tasks) { return writeJson(this.file, tasks) }
  commit(change) {
    this.pendingSave = this.pendingSave.catch(() => {}).then(async () => {
      const tasks = change(this.tasks)
      if (!tasks) return false
      await this.save(tasks)
      this.tasks = tasks
      return true
    })
    return this.pendingSave
  }
  // A user edit gets a new target object. Generated content and send progress
  // keep that identity until the occurrence advances, including across retries.
  changeOccurrence(task, change) {
    return this.commit(rows => {
      const current = rows.find(row => row.id === task.id)
      if (!current || current.target !== task.target || current.dueAt !== task.dueAt) return null
      const next = change(current)
      return next ? rows.map(row => row === current ? next : row) : rows.filter(row => row !== current)
    })
  }
  list() { return [...this.tasks].sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt)) }
  find(taskId) { return this.tasks.find((task) => task.id === taskId) }
  async instructions(input) {
    if (!this.draftTask) throw new Error('定时任务尚未配置 AI。')
    const fields = taskInstructionFields(await this.draftTask({mode:'broadcast', content:input.content || '按时发送所附图片', attachmentCount:input.images?.length || 0}))
    if (!fields.prompt) throw new Error('定时任务尚未生成执行提示词。')
    return fields
  }
  async add(input) {
    const parsed = scheduledTaskInput(input, new Date(), Boolean(this.config.value.qq))
    const instructions = await this.instructions(parsed)
    const task = indexTaskRecord({ id: id(), target: parsed.target, content: parsed.content, images: parsed.images, ...instructions, dueAt: parsed.dueAt.toISOString(), recurrence: parsed.recurrence || null, createdAt: new Date().toISOString(), attempts: 0, retryAt: null })
    await this.commit(rows => [...rows,task])
    this.logger.info('JiangysBot/ScheduledTask', `create task_id=${task.id} target=${task.target.type}:${task.target.id} due_at=${task.dueAt} recurrence=${task.recurrence?.kind || 'none'} images=${task.images.length}`)
    return task
  }
  async update(taskId, input) {
    const task = this.find(taskId); if (!task) return null
    const parsed = scheduledTaskInput(input, new Date(), Boolean(this.config.value.qq))
    const instructions = task.prompt && task.content === parsed.content && (task.images || []).length === parsed.images.length
      ? {subject:task.subject,prompt:task.prompt} : await this.instructions(parsed)
    const updated = indexTaskRecord({...task,...parsed,...instructions,dueAt:parsed.dueAt.toISOString(),recurrence:parsed.recurrence || null,
      attempts:0,retryAt:null,updatedAt:new Date().toISOString()})
    delete updated.lastError; delete updated.prepared; delete updated.deliveredParts
    if (!await this.changeOccurrence(task, () => updated)) throw Object.assign(new Error('定时任务已变更，请刷新。'), {status:409})
    this.logger.info('JiangysBot/ScheduledTask', `update task_id=${task.id} due_at=${updated.dueAt}`)
    return updated
  }
  async remove(taskId) {
    const task = this.find(taskId)
    if (!task || !await this.changeOccurrence(task, () => null)) return null
    this.logger.info('JiangysBot/ScheduledTask', `remove task_id=${task.id}`)
    return task
  }
  async deliver(task, now) {
    const {target,dueAt} = task
    const current = () => {
      const saved = this.find(task.id)
      return saved?.target === target && saved.dueAt === dueAt
    }
    if (!current()) return
    if (task.prepared?.dueAt !== dueAt && !task.deliveredParts) {
      if (!task.prompt) {
        const instructions = await this.instructions(task)
        task = indexTaskRecord({...task,...instructions})
        if (!await this.changeOccurrence(task, () => task)) return
      }
      if (!this.compose) throw new Error('定时任务尚未配置 AI。')
      const text = await this.compose(task, now)
      if (!current()) return
      if (typeof text !== 'string' || (!text.trim() && task.content) || text.length > 4000 || /\[CQ:/i.test(text)) throw new Error('AI 未生成有效的定时消息。')
      task = {...task,prepared:{dueAt,text:text.trim()}}
      if (!await this.changeOccurrence(task, () => task)) return
    }
    const message = scheduledTaskMessage({...task,content:task.prepared?.text ?? task.content})
    const send = target.type === 'group' ? this.onebot.sendGroup.bind(this.onebot) : this.onebot.sendPrivate.bind(this.onebot)
    const batches = this.config.value.qq ? message.map(segment => [segment]) : [message]
    const receipt = this.sentParts.get(target)
    const start = Math.max(task.deliveredParts || 0, receipt?.dueAt === dueAt ? receipt.count : 0)
    for (let index = start; index < batches.length; index++) {
      await this.pendingSave.catch(() => {})
      if (!current()) return
      await send(target.id,batches[index])
      this.sentParts.set(target,{dueAt,count:index+1})
      if (!await this.changeOccurrence(task, row => ({...row,deliveredParts:index+1}))) return
    }
  }
  async tick(nowValue = Date.now()) {
    if (this.ticking || !this.config.value.scheduledTasks.enabled || this.onebot.canSendActive === false) return
    this.ticking = true
    try {
      const now = Number(nowValue)
      for (const task of [...this.tasks]) {
        if ((this.config.value.qq && !isQQOpenId(task.target.id)) || new Date(task.dueAt).getTime() > now || (task.retryAt && new Date(task.retryAt).getTime() > now)) continue
        try {
          await this.pacer.run(() => this.deliver(task, now))
          const next = nextOccurrence(task.recurrence, new Date(now))
          const finished = await this.changeOccurrence(task, row => {
            if (!next) return null
            const upcoming = {...row,dueAt:next.toISOString(),attempts:0,retryAt:null}
            delete upcoming.lastError; delete upcoming.deliveredParts; delete upcoming.prepared
            return upcoming
          })
          if (finished) this.logger.info('JiangysBot/ScheduledTask', `deliver status=ok task_id=${task.id} scheduled_at=${shanghaiDateTime(task.dueAt)}`)
        } catch (error) {
          const retryAt = new Date(now + this.config.value.scheduledTasks.retryIntervalSeconds * 1000).toISOString()
          await this.changeOccurrence(task, row => ({...row,attempts:Number(row.attempts || 0)+1,lastError:error.message,retryAt}))
          this.logger.warn('JiangysBot/ScheduledTask', `deliver status=retry task_id=${task.id} error=${error.message}`)
        }
      }
    } finally { this.ticking = false }
  }
}
