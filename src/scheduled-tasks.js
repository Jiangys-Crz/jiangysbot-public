import path from 'node:path'
import { SendPacer } from './human-delay.js'
import { DATA_DIR, isQQOpenId, readJson, shanghaiDate, shanghaiDateTime, writeJson } from './utils.js'
import { userDate } from './reminder-time.js'
import { groundedWeatherCity } from './weather.js'
import { nextOccurrence, reminderUpdateFromInput } from './reminders.js'
import { taskInstructionFields } from './task-record.js'
import { indexTaskRecord } from './task-retrieval.js'
import { guardPublicQuery } from './dynamic-planning.js'
import { publicSourcesText } from './assistant-tasks.js'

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

export async function composeScheduledBroadcast(ai, task, now, lookup) {
  const imageOnly = !task.content && task.images?.length > 0
  const result = await ai.complete([
    {role:'system',content:'现在执行管理员的定时消息。根据原始委托判断是谁做事、收件人需要得到什么。只返回一个 JSON 对象。' +
      '普通通知、问候或提示收件人亲自办理事项，输出 {"action":"send","text":"给收件人的简短正文"}，保留事项、专名、数字和原有链接。只发图时 text 为空串。' +
      '需要你给出外界事实时必须先检索，不能凭记忆直接发送。近期新闻热点输出 {"action":"headlines","query":"公开主题词"}，仅当委托明确要综合新闻时让 query 为空串并注明 generalNews:true。' +
      '受托推荐 GitHub 当前热门项目时用 research，保留 GitHub、热榜时段和指定的语言。' +
      '要同时收到不同来源的内容时，输出 {"action":"briefing","lookups":[{"action":"headlines","query":"新闻主题"},{"action":"research","query":"另一主题"}]}，每项仅包含自己需要的公开信息。' +
      '查明确城市某一天的天气或依预报给出建议时输出 {"action":"weather","city":"原文地名","day":"原文中预报日期词或空串"}，日期默认本次通知当天。多地对比、气象资讯或一般公开资料、赛事、产品信息、官网公告和办事规定选 {"action":"research","query":"能查到该事实的公开关键词"}。问题本身就可能需要最新资料，无需要求对方说“搜”。' +
      '检索词只含必要的公开实体、条件和日期，不发送私聊原话、用户标识、私人日程或凭据。不猜测附件内容。'},
    {role:'user',content:JSON.stringify({subject:task.subject,prompt:task.prompt,request:task.content,
      scheduledAt:shanghaiDateTime(task.dueAt),now:shanghaiDateTime(now),attachedImages:task.images?.length || 0})},
  ], {label:'生成定时发送正文',directResult:true,jsonObject:true,maxTokens:1000,maxRetries:1,timeoutMs:30000})
  const decision = JSON.parse(String(result).trim().replace(/^```(?:json)?\s*|\s*```$/gi,''))
  if (decision?.action === 'send') {
    if (typeof decision.text !== 'string' || imageOnly !== !decision.text.trim()) throw new Error('AI 尚未生成定时消息。')
    const links = decision.text.match(/https?:\/\/[^\s<>"'，。！？）、]+/gi) || []
    if (links.some(link => !task.content?.includes(link))) throw new Error('定时消息包含未经核实的链接。')
    return decision.text.trim()
  }
  if (!imageOnly && decision?.action === 'weather') {
    const city = groundedWeatherCity(decision.city, task.content)
    const day = typeof decision.day === 'string' ? decision.day.trim() : null
    if (!city || day === null || !task.content.includes(day)) throw new Error('尚未确认预报的城市或日期。')
    guardPublicQuery(city)
    const delivery = new Date(task.dueAt)
    const dateText = (day || task.content).replace(/次日|第二天/gu,'明天').replace(/当天|当日/gu,'今天')
    const targetDate = userDate(dateText, delivery)?.date || (!day && shanghaiDate(delivery))
    if (!targetDate || !lookup?.weather) throw new Error('尚未确认预报的日期或天气服务。')
    return lookup.weather(city, targetDate)
  }
  const topics = decision?.action === 'briefing' ? decision.lookups : [decision]
  if (imageOnly || !Array.isArray(topics) || !topics.length || topics.length > 4) throw new Error('AI 没有给出有效的定时任务操作。')
  const searches = topics.map(item => {
    if (!['research','headlines'].includes(item?.action) || typeof item.query !== 'string') throw new Error('AI 没有给出有效的检索主题。')
    const query = item.query.trim()
    guardPublicQuery(query)
    if (!query && !(item.action === 'headlines' && item.generalNews === true)) throw new Error('尚未确认要查询的公开主题。')
    if (!lookup?.[item.action]) throw new Error('定时任务尚未配置网页检索。')
    return {action:item.action, query}
  })
  const sections = await Promise.all(searches.map(async ({action, query}) => {
    const single = searches.length === 1
    const found = single ? await lookup[action](query) : await lookup[action](query, query)
    const text = publicSourcesText(found, action === 'headlines' ? '暂时没有查到符合条件的近期新闻。' : '本次没有查到能核实这件事的公开资料。')
    return single ? text : (query || '综合新闻') + '\n' + text
  }))
  return sections.join('\n\n')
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
