import fs from 'node:fs/promises'
import path from 'node:path'
import { AIService, unsafePrompt } from './ai.js'
import { CourseService, detectCourseQuery } from './courses.js'
import { ReminderService, parseAdminReminder, parseReminder, recurrenceLabel } from './reminders.js'
import { ScheduleReminderService } from './schedule-reminders.js'
import { ScheduledTaskService } from './scheduled-tasks.js'
import { SendPacer, humanDelayOptions, segmentDelayMs } from './human-delay.js'
import { createWeeklyScheduleImage, mondayOf } from './schedule-image.js'
import { WeatherService, detectWeatherQuery } from './weather.js'
import { WeatherReminderService } from './weather-reminders.js'
import { MemeStore, isMemeRequest, stripMemeActions } from './memes.js'
import { imageSources, visualSegments } from './message-images.js'
import { namesBotDirectly, quotedMessageId, unclearSecondPerson } from './group-chat.js'
import { DATA_DIR, atTargets, extractQQ, isAt, plainMessage, shanghaiDateTime, sleep, textToList } from './utils.js'

export function splitSentences(text, maxLength) {
  if (text.length <= maxLength) return [text]
  const parts = text.match(/[^。！？!?…\n]+[。！？!?…\n]*/g) || [text]; const result = []; let current = ''
  for (const part of parts) {
    if (part.length > maxLength) {
      if (current.trim()) { result.push(current.trim()); current = '' }
      for (let index = 0; index < part.length; index += maxLength) { const chunk = part.slice(index, index + maxLength).trim(); if (chunk) result.push(chunk) }
      continue
    }
    if (current && current.length + part.length > maxLength) { result.push(current.trim()); current = '' }
    current += part
  }
  if (current.trim()) result.push(current.trim()); return result
}

export function chatReplyParts(text, config = {}) {
  const length = Math.max(1, Math.min(60, Number(config.maxSentenceLength) || 15))
  const count = Math.max(1, Math.min(3, Number(config.maxReplySentences) || 3))
  const sentences = String(text).trim().match(/[^。！？!?\n]+[。！？!?]*/gu) || []
  const parts = []
  for (const sentence of sentences) {
    const chars = [...sentence.trim()]
    for (let index = 0; index < chars.length; index += length) {
      const part = chars.slice(index, index + length).join('').trim()
      if (part && /[^\p{P}\p{Z}]/u.test(part)) parts.push(part)
    }
  }
  if (parts.length > count) parts[count - 1] = [...parts[count - 1]].slice(0, length - 1).join('') + '…'
  return parts.slice(0, count)
}

function dateDaySpan(start, end) {
  const [ys, ms, ds] = String(start).split('-').map(Number); const [ye, me, de] = String(end).split('-').map(Number)
  return Math.round((Date.UTC(ye, me - 1, de) - Date.UTC(ys, ms - 1, ds)) / 86400000)
}

// 提醒列表排版：每条提醒占多行，条与条之间空一行；
// 循环提醒用 🔁 标识并单独列出循环周期。用于“我的提醒”和取消后的剩余列表。
export function formatReminderList(tasks, title = '你的提醒') {
  if (!tasks?.length) return null
  const rows = tasks.map((task, index) => {
    const mark = task.recurrence ? '🔁 ' : ''
    const loop = task.recurrence ? `\n   循环：${recurrenceLabel(task.recurrence)}` : ''
    return `${index + 1}. ${mark}${task.content}\n   下次：${shanghaiDateTime(task.dueAt)}${loop}`
  })
  return `${title}：\n\n${rows.join('\n\n')}`
}

// 按周查询（本周/下周等）或查询范围达到、超过一周的课程列表，逐周生成课表图片，
// 避免把多日课程拼成长文本发送；单日查询（今日/明日/后天等）仍返回文本。
export function courseQueryRendersImages(meta) {
  if (!meta || meta.kind !== 'course') return false
  if (meta.nextClass) return false
  if (meta.weeklySchedule) return true
  if (meta.remaining || meta.date) return false
  if (meta.api === 'TodayCourse' || meta.api === 'TomorrowCourse') return false
  if (!meta.range) return true
  return dateDaySpan(meta.range.start, meta.range.end) >= 7
}

// 把课程按所在自然周（周一起始）分组，返回 [{ start: 周一日期, items }]。
export function groupCoursesByWeek(items) {
  const weeks = new Map()
  for (const item of items || []) {
    const date = String(item.date || '').match(/\d{4}-\d{2}-\d{2}/)?.[0]; if (!date) continue
    const start = mondayOf(date); let week = weeks.get(start)
    if (!week) { week = { start, items: [] }; weeks.set(start, week) }
    week.items.push(item)
  }
  return [...weeks.values()].sort((left, right) => left.start.localeCompare(right.start))
}

function scheduleImageTitle(meta, index, total) {
  const base = String(meta.title || '本周课程')
  const title = base.includes('课表') ? base : base.includes('课程') ? `${base}表` : `${base}课表`
  return total > 1 ? `${title}（${index}/${total}）` : title
}

// 省略式追问（如“后天呢”“那明天呢”）按最近一次查询主题补全成可识别的问法。
// topic 形如 { kind: 'course'|'exam'|'weather', city }，由会话内最近一次命中记录。
export function expandFollowUpQuery(text, topic) {
  const t = String(text || '').trim().replace(/\s+/g, '')
  const match = t.match(/^(?:那(?:么)?)?(今天|明天|后天|大后天|这周|本周|下周|下星期|下礼拜)(?:呢|呀|啊|吧|嘛|怎么样|咋样|怎么安排|的安排)?$/)
  if (!match || !topic) return null
  const time = match[1]
  if (topic.kind === 'weather') {
    if (!['今天', '明天', '后天'].includes(time)) return null
    return { kind: 'weather', text: topic.city ? `${time}${topic.city}天气` : `${time}天气` }
  }
  if (topic.kind === 'course' || topic.kind === 'exam') return { kind: 'course', text: `${time}${topic.kind === 'exam' ? '考试' : '课程'}` }
  return null
}

export function detectFavorabilityCommand(text) {
  const value = String(text || '').trim()
  if (/^(?:(?:查看|查询)(?:一下)?\s*)?(?:(?:本群|群内|群聊)\s*)?好感(?:度)?(?:排行榜|排行|排名|榜)[。.!！?？]?$|^\/(?:rank|favor\s+rank)$|^sat\.favorability_rank$/i.test(value)) return 'ranking'
  if (/^(?:(?:查看|查询)(?:一下)?\s*)?(?:(?:我的|当前|本群)\s*)?好感度(?:查询|情况|是多少(?:呀|啊|哇|呢)?|多少(?:呀|啊|哇|呢)?|怎么样)?[。.!！?？]?$|^\/(?:favor|favorability)$|^sat\.get_favorability$/i.test(value)) return 'self'
  return null
}

export function isFavorabilityQuery(text) { return detectFavorabilityCommand(text) === 'self' }

export function favorabilityLabel(value) {
  const score = Number(value)
  return score < 20 ? '厌恶' : score < 50 ? '疏离' : score < 80 ? '友好' : score < 95 ? '亲近' : '挚爱'
}

export function formatFavorabilityRanking(ranking, limit = 10) {
  const rows = ranking.slice(0, limit)
  return `📊 好感度排行 Top${limit}\n\n${rows.map((item, index) => `${index + 1}. ${item.username}(${item.userId})  ${item.value}%  ${favorabilityLabel(item.value)}`).join('\n')}`
}

export function canCreateReminderHere(event, selfId) { return event.message_type !== 'group' || isAt(event.message ?? event.raw_message, selfId) || event.groupReply?.senderId === String(selfId) }
// 帮助清单只接受独立的 help 或 /help，避免普通聊天或其他命令被误触发。
export function isHelpCommand(text) { return /^(?:help|\/help)$/i.test(String(text || '').trim()) }

// 群聊现在只把“真正 @ 机器人”视为明确点名；提到昵称不再算触发，
// 天气等群聊功能也必须真正 @ 才会回复。
export function isExplicitBotMention(event, text, botConfig, selfId) {
  return isAt(event.message ?? event.raw_message, selfId) || event.groupReply?.senderId === String(selfId)
}

export function stripBotNickname(text, botConfig) {
  let result = String(text || '')
  for (const name of botConfig.nicknames || []) if (name) result = result.split(name).join('')
  return result.replace(/^[\s,，:：、]+/, '').trim()
}

const KNOWLEDGE_STOP_TERMS = new Set(['什么', '怎么', '如何', '哪些', '有吗', '一下', '问题', '介绍', '相关', '可以', '是否', '为什', '时候', '一个'])
export function isKnowledgeQuestion(text) { return /[?？]|(什么|为何|为什么|如何|怎么|怎样|多少|哪些|几(?:个|天|点|次|年)|是否|能否|可以吗|吗$|呢$)/.test(String(text).trim()) }
export function hasKnowledgeTopic(text, matches) {
  const query = String(text).replace(/\s+/g, '')
  return matches.some((match) => {
    const title = String(match.title || match.sourceTitle || '').replace(/\s+/g, '')
    for (let index = 0; index < title.length - 1; index += 1) {
      const term = title.slice(index, index + 2)
      if (!KNOWLEDGE_STOP_TERMS.has(term) && /[\u4e00-\u9fffA-Za-z0-9]/.test(term) && query.includes(term)) return true
    }
    return false
  })
}

export class JiangysBot {
  constructor(config, store, onebot, logger, courseStore, knowledgeBase = null) {
    this.config = config; this.store = store; this.onebot = onebot; this.logger = logger
    this.ai = new AIService(config, store, logger, knowledgeBase); this.courses = new CourseService(config, logger, courseStore); this.reminders = new ReminderService(config, onebot, logger); this.scheduleReminders = new ScheduleReminderService(config, onebot, logger, courseStore); this.scheduledTasks = new ScheduledTaskService(config, onebot, logger); this.weatherService = new WeatherService(config, logger)
    this.weatherReminders = new WeatherReminderService(config, onebot, logger, store, this.weatherService); this.memes = new MemeStore()
    this.processing = new Set(); this.randomLastAt = new Map(); this.games = new Map(); this.galgames = new Map(); this.lastTopic = new Map(); this.lastSendAt = new Map(); this.pacer = new SendPacer(config, logger, 'JiangysBot/Broadcast'); this.started = false
  }
  async init() { await this.memes.init(); await this.reminders.init(); await this.scheduleReminders.init(); await this.scheduledTasks.init(); await this.weatherReminders.init(); this.onebot.onEvent((event) => this.handleEvent(event)); this.started = true }
  status() { return { started: this.started, processing: this.processing.size, reminders: this.reminders.tasks.length, scheduleReminders: this.scheduleReminders.status().delivered, scheduledTasks: this.scheduledTasks.tasks.length, contexts: this.store.contexts.size } }
  userLabel(event) { return `${event.sender?.card || event.sender?.nickname || '未知'} (${event.user_id})` }
  sessionLabel(event) { return event.message_type === 'private' ? `private:${event.user_id}` : `group:${event.group_id}` }
  botIdentity(event) {
    return { id: String(this.config.value.napcat?.selfId || this.onebot.self?.user_id || event.self_id || ''), names: [...new Set([...(this.config.value.bot.nicknames || []), ...(this.config.value.bot.aliases || []), this.onebot.self?.nickname].filter(Boolean))] }
  }
  directedToOthers(event) {
    if (event.message_type !== 'group') return false
    const targets = atTargets(event.message ?? event.raw_message)
    const selfId = this.botIdentity(event).id
    return targets.length > 0 && !targets.includes(String(selfId))
  }
  async resolveGroupReply(event) {
    const messageId = quotedMessageId(event.message ?? event.raw_message)
    if (event.message_type !== 'group' || messageId == null) return
    try {
      const source = await this.onebot.call('get_msg', { message_id: messageId })
      const senderId = source?.sender?.user_id ?? source?.user_id
      if (!senderId || String(source.group_id) !== String(event.group_id)) throw new Error('引用消息的群或发送者不明确')
      event.groupReply = { messageId: String(messageId), senderId: String(senderId), name: String(source.sender?.card || source.sender?.nickname || ''), content: plainMessage(source.message ?? source.raw_message).slice(0, 600) }
    } catch (error) {
      event.groupReply = { messageId: String(messageId), senderId: '', content: '' }
      this.logger.warn('JiangysBot/Group', `quote unresolved action=ignore_unmentioned error=${error.message}`)
    }
  }
  async groupParticipation(event, text) {
    const identity = this.botIdentity(event)
    // 没有 @ 或引用机器人的凭据时，不能仅凭“你”把对话对象认定为机器人。
    if (unclearSecondPerson(text, identity.names)) return null
    try {
      const decision = await this.ai.classifyGroupParticipation(event, text, { identity, recent: this.config.value.memory?.channelContext === false ? [] : this.store.getContext?.(event) || [] })
      const allowed = decision?.shouldReply === true && decision.confidence >= 0.85 && (decision.target === 'group' || (decision.target === 'bot' && namesBotDirectly(text, identity.names)))
      this.logger.info('JiangysBot/Group', `participation user_id=${event.user_id} target=${decision?.target || 'uncertain'} confidence=${decision?.confidence || 0} reply=${allowed}`)
      return allowed ? decision : null
    } catch (error) { this.logger.warn('JiangysBot/Group', `participation failed action=ignore error=${error.message}`); return null }
  }
  releaseRandomTrigger(event) {
    const reserved = event.randomTrigger
    if (!reserved || this.randomLastAt.get(reserved.groupId) !== reserved.at) return
    if (reserved.previous) this.randomLastAt.set(reserved.groupId, reserved.previous)
    else this.randomLastAt.delete(reserved.groupId)
    delete event.randomTrigger
  }
  logCommand(event, command, detail = '') { this.logger.info('JiangysBot/Command', `execute command=${command} user=${this.userLabel(event)} session=${this.sessionLabel(event)}${detail ? ` ${detail}` : ''}`) }
  // 记住当前会话最近一次命中的查询主题（课程/考试/天气），供省略式追问复用。
  rememberTopic(event, topic) { this.lastTopic.set(`${this.sessionLabel(event)}:${event.user_id}`, { ...topic, at: Date.now() }) }
  followUpTopic(event) {
    const topic = this.lastTopic.get(`${this.sessionLabel(event)}:${event.user_id}`)
    return topic && Date.now() - topic.at < 30 * 60 * 1000 ? topic : null
  }
  // 只取上下文里最近几条“用户”提问，喂给第一层意图路由器作为判断依据。
  recentUserQuestions(event, current) {
    try {
      const list = this.store.getContext?.(event) || []
      const questions = list.filter((item) => item.role === 'user' && (item.userId == null || String(item.userId) === String(event.user_id)) && item.content && String(item.content).trim() && String(item.content).trim() !== String(current || '').trim()).map((item) => String(item.content).trim().slice(0, 120))
      return questions.slice(-2)
    } catch { return [] }
  }
  // 统计用户“今天”的已用次数（跨天后自动归零）。
  usageOfToday(user) {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())
    return String(user?.usageDate) === today ? Number(user?.usage || 0) : 0
  }
  // 用户私聊每日上限：可在“私聊白名单”中按 QQ号:备注:上限 单独设置，
  // 未单独设置的用户回退到全局默认 dailyPrivateChatLimit，0 表示不限制。
  privateChatLimitFor(userId) {
    const cfg = this.config.value.bot || {}
    const id = String(userId)
    for (const raw of Array.isArray(cfg.privateAllowUsers) ? cfg.privateAllowUsers : []) {
      const text = String(raw).trim().replace(/[：]/g, ':'); const match = text.match(/^(\d{5,})(?::(.*))?$/)
      if (!match || extractQQ(match[1]) !== id) continue
      let rest = String(match[2] || '').trim(); let limit = null
      if (/^\d+$/.test(rest)) limit = Number(rest)
      else {
        const last = rest.lastIndexOf(':'); const tail = last >= 0 ? rest.slice(last + 1) : ''
        if (last >= 0 && /^\d+$/.test(tail)) { rest = rest.slice(0, last); limit = Number(tail) }
      }
      if (limit != null) return Math.max(0, Math.trunc(limit))
    }
    const global = Number(cfg.dailyPrivateChatLimit || 0)
    return Number.isFinite(global) ? Math.max(0, Math.trunc(global)) : 0
  }
  async handleEvent(event) {
    if (event.post_type !== 'message' || !this.config.value.bot.enabled || String(event.user_id) === String(this.config.value.napcat.selfId || this.onebot.self?.user_id)) return
    // 记录收到消息的时刻，作为拟人化“回复延时”的基准：回复不能秒回，
    // 生成耗时已经计入等待，避免回复本身很慢时再叠加一整段延时。
    event.receivedAt = Date.now()
    const visuals = visualSegments(event.message ?? event.raw_message)
    const inputText = plainMessage(event.message ?? event.raw_message)
    const text = inputText || (visuals.length ? '[图片或表情包]' : ''); if (!text) return
    event.visuals = visuals
    await this.store.increment('messages')
    // 明确 @ 其他人的话不参与自动回复，也不作为对机器人的发言写入上下文。
    if (this.directedToOthers(event)) { this.logger.info('JiangysBot/Router', `ignore user_id=${event.user_id} session=${this.sessionLabel(event)} reason=at_others`); return }
    await this.resolveGroupReply(event)
    const identity = this.botIdentity(event)
    const explicitlyAtBot = isAt(event.message ?? event.raw_message, identity.id)
    const addressedDirectly = event.message_type !== 'group' || explicitlyAtBot || event.groupReply?.senderId === identity.id
    if (event.groupReply && !explicitlyAtBot && event.groupReply.senderId !== identity.id) { this.logger.info('JiangysBot/Group', `ignore user_id=${event.user_id} reason=quote_to_others_or_unknown`); return }
    // 图片只有识别成功后才进入上下文，识别失败的整条消息直接忽略。
    if (!visuals.length) { this.store.addContext(event, 'user', text); await this.store.appendConversation(event, 'user', text) }
    this.logger.info('JiangysBot/Recv', `message user=${this.userLabel(event)} session=${this.sessionLabel(event)} content=${JSON.stringify(text)}`)
    try {
      // 提示词注入在第一层意图路由之前拦截，避免不可信文本影响任何能力调用。
      if (unsafePrompt(text)) { this.logger.warn('JiangysBot/Security', `block prompt_injection user_id=${event.user_id} session=${this.sessionLabel(event)}`); if (addressedDirectly) await this.reply(event, this.config.value.bot.securityRefusal, false); return }
      if (visuals.length) {
        // 先校验触发与权限，避免未点名的群图片或无权限私聊调用看图接口。
        if (event.message_type === 'private' && !this.config.value.bot.privateEnabled) return
        if (event.message_type === 'private' && !this.privateAllowed(event.user_id)) { await this.reply(event, this.config.value.bot.privateNoPermissionText, false); return }
        event.visualTrigger = this.replyTrigger(event, text)
        if (!event.visualTrigger) return
        const quota = event.message_type === 'private' ? this.privateChatLimitFor(event.user_id) : 0
        if (quota && this.usageOfToday(await this.store.getUser(event.user_id)) >= quota) { await this.reply(event, '今日的聊天次数已经用完了嗷', false); return }
        try {
          const faces = visuals.filter((item) => item.type === 'face').map((item) => `QQ 内置表情，编号 ${String(item.data?.id || '')}（具体含义未知）`)
          const images = visuals.filter((item) => item.type !== 'face')
          const description = images.length ? await this.ai.describeImages(await imageSources(images, this.onebot, this.config.value.vision?.maxImages || 3), inputText) : ''
          if (images.length && (!String(description || '').trim() || String(description).includes('[IMAGE_UNRECOGNIZED]'))) throw new Error('图片内容未能识别')
          event.imageDescription = [...faces, description].filter(Boolean).join('\n')
          if (unsafePrompt(event.imageDescription)) { this.releaseRandomTrigger(event); if (addressedDirectly) await this.reply(event, this.config.value.bot.securityRefusal, false); return }
          // 只保存识别文本，不持久化临时图片链接或大段图片编码。
          this.store.addContext(event, 'user', text)
          await this.store.appendConversation(event, 'user', text)
          this.store.addContext(event, 'user', `图片内容：${event.imageDescription}`)
          await this.store.appendConversation(event, 'user', `图片内容：${event.imageDescription}`)
        } catch (error) {
          this.releaseRandomTrigger(event)
          this.logger.warn('JiangysBot/Vision', `recognition failed action=ignore user_id=${event.user_id} error=${error.message}`)
          return
        }
      }
      const commandText = event.message_type === 'group' ? stripBotNickname(text, this.config.value.bot) : text
      // help 是完全由规则拼装的说明，不进入意图识别、AI 回复或好感度评估。
      const selfId = identity.id
      const isGroup = event.message_type === 'group'
      const atBot = isGroup && (explicitlyAtBot || event.groupReply?.senderId === selfId)
      if (isHelpCommand(commandText) && (!isGroup || atBot)) { await this.handleHelp(event); return }
      // 群聊主动命中知识库（受“知识库主动回复”开关控制）是除 @、随机之外的群聊例外。
      const knowledgeMatch = !visuals.length && this.knowledgeTriggered(event, text)
      let decision = null; let intent = null
      if (!isGroup || atBot) {
        try { decision = await this.ai.classifyIntent(text, { recent: this.recentUserQuestions(event, text) }) }
        catch (error) { this.logger.warn('JiangysBot/Intent', `classification failed fallback=rules error=${error.message}`) }
        intent = typeof decision === 'string' ? decision : decision?.intent
        if (intent) this.logger.info('JiangysBot/Router', `route=intent user_id=${event.user_id} session=${this.sessionLabel(event)} intent=${intent}`)
        // 规则处理器始终按顺序兜底：AI 第一层只决定先尝试哪个功能，判成 chat 或失败时
        // 也不会漏掉“明天什么课”这类能由规则确定的功能问法，避免落入纯闲聊回复。
        const featureHandlers = [
          () => this.handleReminder(event, text),
          () => !knowledgeMatch && this.handleCourse(event, text),
          () => !knowledgeMatch && this.handleWeather(event, text, decision),
          () => this.handleCommand(event, text),
        ]
        const intentRank = { reminder: 0, course: 1, weather: 2, favorability: 3, command: 3 }
        const rank = intent && Object.hasOwn(intentRank, intent) ? intentRank[intent] : null
        const handlers = rank == null ? featureHandlers : [...featureHandlers.slice(rank), ...featureHandlers.slice(0, rank)]
        for (const handle of handlers) {
          if (await handle()) { await this.runFavorabilityLayer(event, text); return }
        }
        // 省略式追问（“后天呢”等）结合本会话最近查询主题补全后再次路由，无 AI 也能工作。
        const followUp = expandFollowUpQuery(text, this.followUpTopic(event))
        if (followUp) {
          const claimed = followUp.kind === 'weather' ? await this.handleWeather(event, followUp.text) : await this.handleCourse(event, followUp.text)
          if (claimed) { await this.runFavorabilityLayer(event, text); return }
        }
      }
      // 群聊没有 @ 时（且非知识库主动命中）只有随机触发可能回复；私聊照常回复。
      const trigger = this.replyTrigger(event, text, knowledgeMatch); if (!trigger) { this.logger.info('JiangysBot/Router', `ignore user_id=${event.user_id} session=${this.sessionLabel(event)} reason=no_trigger`); return }
      let participation
      if (isGroup && !atBot) {
        participation = await this.groupParticipation(event, text)
        if (!participation) { this.releaseRandomTrigger(event); this.logger.info('JiangysBot/Group', `ignore user_id=${event.user_id} reason=not_addressed_or_not_suitable`); return }
      }
      this.logger.info('JiangysBot/Router', `route=${knowledgeMatch ? 'knowledge_base' : 'chat'} user_id=${event.user_id} session=${this.sessionLabel(event)} trigger=${trigger}`)
      if (event.message_type === 'private' && !this.privateAllowed(event.user_id)) { this.logger.warn('JiangysBot/Permission', `deny feature=private_chat user_id=${event.user_id}`); await this.reply(event, this.config.value.bot.privateNoPermissionText, false); return }
      // 第一层 AI 已判定为课程意图、但规则没有接住问法时，用课表数据兜底，
      // 避免“下节什么课”这类表达落入日常闲聊；知识库与随机触发的消息不经过这里。
      if (!knowledgeMatch && intent === 'course' && (trigger === 'at' || trigger === 'reply' || trigger === 'private')) {
        if (await this.handleCourseFallback(event, text)) { await this.runFavorabilityLayer(event, text); return }
      }
      await this.store.remember(event, 'user', text)
      await this.chat(event, text, undefined, { useMemory: decision?.useMemory, useKnowledge: decision?.useKnowledge, imageDescription: event.imageDescription, groupParticipation: participation, deferFavorability: true, label: '第二层回复组织' }, knowledgeMatch)
      await this.runFavorabilityLayer(event, text)
    } catch (error) { this.releaseRandomTrigger(event); this.logger.error('JiangysBot/Runtime', error.stack || error.message); if (addressedDirectly) await this.reply(event, this.config.value.ai.errorReply, false).catch(() => {}) }
  }
  privateAllowed(userId) { const allowed = (this.config.value.bot.privateAllowUsers || []).map(extractQQ); return !allowed.length || allowed.includes(String(userId)) }
  knowledgeTriggered(event, text) {
    if (event.message_type !== 'group') return false
    const cfg = this.config.value.knowledgeBase || {}; const knowledgeBase = this.ai.knowledgeBase
    if (!cfg.enabled || !cfg.groupAutoReply || !knowledgeBase?.status().activeSources) return false
    const matches = knowledgeBase.search(text); const threshold = Number(cfg.groupAutoReplyThreshold ?? Math.max(0.24, Number(cfg.threshold || 0)))
    const matched = isKnowledgeQuestion(text) && matches.some((item) => item.score >= threshold) && hasKnowledgeTopic(text, matches)
    if (matched) this.logger.info('JiangysBot/KnowledgeBase', `group trigger user_id=${event.user_id} group_id=${event.group_id} score=${matches[0].score.toFixed(3)} matches=${matches.length} threshold=${threshold}`)
    else if (matches.length) this.logger.info('JiangysBot/KnowledgeBase', `group skip user_id=${event.user_id} reason=${isKnowledgeQuestion(text) ? 'topic_or_score' : 'not_question'} score=${matches[0].score.toFixed(3)} threshold=${threshold}`)
    return matched
  }
  replyTrigger(event, text, knowledgeMatch = false) {
    const cfg = this.config.value.bot
    if (event.message_type === 'private') return cfg.privateEnabled ? 'private' : null
    if (this.directedToOthers(event)) return null
    const selfId = this.config.value.napcat.selfId || this.onebot.self?.user_id || event.self_id
    if (isAt(event.message ?? event.raw_message, selfId)) return 'at'
    if (event.groupReply) return event.groupReply.senderId === String(selfId) ? 'reply' : null
    if (event.visualTrigger) return event.visualTrigger
    // 群聊只接受真正 @ 的互动；提到昵称不再触发任何回复。
    // 例外只有知识库主动命中（knowledge_base，受开关控制）与随机触发（random）。
    if (knowledgeMatch) return 'knowledge_base'
    const groupId = String(event.group_id)
    const groups = Array.isArray(cfg.randomReplyGroups) ? cfg.randomReplyGroups : []
    const probability = groups.find((group) => group && String(group.groupId) === groupId)?.probability
    if (!Number.isFinite(probability) || probability <= 0 || probability > 1) return null
    if ((!event.visuals?.length && text.length < cfg.randomMinLength) || (cfg.randomIgnoreUsers || []).map(extractQQ).includes(String(event.user_id))) return null
    const last = this.randomLastAt.get(groupId) || 0; if (Date.now() - last < cfg.randomCooldownSeconds * 1000) return null
    if (Math.random() < probability) { const at = Date.now(); event.randomTrigger = { groupId, at, previous: last }; this.randomLastAt.set(groupId, at); return 'random' }
    return null
  }
  shouldReply(event, text, knowledgeMatch = false) { return Boolean(this.replyTrigger(event, text, knowledgeMatch)) }
  async chat(event, text, overridePrompt, aiOptions = {}, mention = false) {
    const key = event.message_type === 'private' ? `p:${event.user_id}` : `g:${event.group_id}`
    // 群消息可能在上一条回复尚未生成时连续到达；不在群里发送占位提示，
    // 否则会显得像是无故插话。下一次明确提及机器人时仍会正常处理。
    if (this.processing.has(key)) {
      this.logger.info('JiangysBot/Router', `ignore user_id=${event.user_id} session=${this.sessionLabel(event)} reason=chat_in_progress`)
      return
    }
    this.processing.add(key)
    try {
      // 私聊每日聊天上限：0 表示不限制；每成功生成一次 AI 回复计一次，
      // 到达上限后不再生成，只提醒“今日的聊天次数已经用完了嗷”。
      if (event.message_type === 'private') {
        const limit = this.privateChatLimitFor(event.user_id)
        let blocked = false
        await this.store.mutateUser(event.user_id, event.sender?.card || event.sender?.nickname, (user) => {
          const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())
          if (user.usageDate !== today) { user.usageDate = today; user.usage = 0 }
          if (limit > 0 && user.usage >= limit) { blocked = true; return }
          user.usage += 1
        })
        if (blocked) {
          this.logger.info('JiangysBot/Limit', `private chat quota reached user_id=${event.user_id} limit=${limit}`)
          await this.reply(event, '今日的聊天次数已经用完了嗷', false)
          return
        }
      }
      // 主动索要表情包直接执行发图，不让文字模型用动作占位符代替图片。
      if (isMemeRequest(text)) {
        const sent = await this.maybeReplyMeme(event, text, '', { force: true })
        if (!sent) await this.reply(event, !this.config.value.memes?.enabled ? '表情包功能还没开启。' : '暂时没能发出表情包。', false)
        if (!aiOptions.deferFavorability) await this.runFavorabilityLayer(event, text)
        return
      }
      const startedAt = Date.now()
      const content = await this.ai.chat(event, overridePrompt || text, { ...aiOptions, botIdentity: this.botIdentity(event) }); if (!content) { this.releaseRandomTrigger(event); return }
      this.logger.info('JiangysBot/AI', `pipeline stage=generate complete elapsed=${Date.now() - startedAt}ms user_id=${event.user_id}`)

      const sentContent = await this.reply(event, content, true, undefined, mention)
      await this.maybeReplyMeme(event, text, sentContent || content)
      if (!aiOptions.deferFavorability) await this.runFavorabilityLayer(event, text)
    } finally { this.processing.delete(key) }
  }
  async runFavorabilityLayer(event, text) {
    // 第三层：回复完成后再评估好感度，保证功能回复和状态写入相互独立。
    if (!this.config.value.favorability?.enabled) return
    const localChange = this.ai.heuristicScore(text)
    const currentValue = localChange
      ? await this.store.adjustFavorability(event, localChange)
      : this.store.currentFavorability(event, await this.store.getUser(event.user_id, event.sender?.card || event.sender?.nickname))
    this.logger.info('JiangysBot/Favorability', `decision user_id=${event.user_id} scope=${this.sessionLabel(event)} value=${currentValue}/100 local_adjustment=${localChange >= 0 ? '+' : ''}${localChange} reply_visible=false`)
    if (this.config.value.ai.auxiliaryEnabled && this.config.value.favorability.semanticEnabled) this.updateFavorabilityInBackground(event, text, localChange)
  }
  updateFavorabilityInBackground(event, text, localChange = 0) {
    const startedAt = Date.now()
    this.ai.scoreFavorability(text).then(async (change) => {
      // 本地已记录明确的正负面表达；远端只补足二者的差额，避免重复计分。
      const adjustment = localChange && (!change || Math.sign(change) !== Math.sign(localChange)) ? 0 : change - localChange
      if (adjustment) await this.store.adjustFavorability(event, adjustment)
      const currentValue = this.store.currentFavorability(event, await this.store.getUser(event.user_id, event.sender?.card || event.sender?.nickname))
      this.logger.info('JiangysBot/Favorability', `background complete elapsed=${Date.now() - startedAt}ms value=${currentValue}/100 local=${localChange >= 0 ? '+' : ''}${localChange} remote=${change >= 0 ? '+' : ''}${change} adjustment=${adjustment >= 0 ? '+' : ''}${adjustment} reply_visible=false`)
    }).catch((error) => this.logger.warn('JiangysBot/Favorability', `background failed error=${error.message}`))
  }
  // 拟人化延时的基准时刻：取“本会话上一条消息的发送时间”和“收到这条消息的时刻”里更近的那个。
  // 两个都不能缺：前者保证连续多条消息之间不会挤在一起，后者保证长时间没人说话后
  // 新的一条回复仍然是重新计时，而不是沿用很久以前的发送时间直接秒发。
  sendBaseAt(event, key) {
    return Math.max(this.lastSendAt.get(key) || 0, Number(event?.receivedAt) || 0) || Date.now()
  }
  async waitBeforeSend(event, key, text, minimumMs = 0) {
    const delay = segmentDelayMs(text, { base: this.sendBaseAt(event, key), minimumMs, options: humanDelayOptions(this.config) })
    if (delay > 0) { this.logger.info('JiangysBot/Send', `human-like delay wait=${delay}ms session=${key} chars=${[...String(text ?? '')].length}`); await sleep(delay) }
    return delay
  }
  async reply(event, content, remember = true, splitOverride, mention = false) {
    const cfg = this.config.value.bot
    // 固定模板回复（remember=false）无论多长都整条一次发出，不再按句拆成多条；
    // 只有 AI 生成内容（remember=true）按最大分句长度拆分。
    const shouldSplit = splitOverride ?? (remember && cfg.splitReply)
    const cleanContent = stripMemeActions(content)
    if (!cleanContent) return ''
    const parts = remember ? chatReplyParts(cleanContent, cfg) : [cleanContent]
    if (!parts.length) return ''
    const messages = shouldSplit ? parts : [parts.join('\n')]
    const sentContent = parts.join('\n')
    const selfId = this.botIdentity(event).id
    const shouldMention = event.message_type === 'group' && (mention || isAt(event.message ?? event.raw_message, selfId) || event.groupReply?.senderId === selfId)
    const key = this.sessionLabel(event); let waited = 0
    for (const [index, message] of messages.entries()) {
      // 群聊和私聊一视同仁：每条消息都按字数随机延时后再发，字数越多等得越久；
      // 分句之间至少保留 sentenceIntervalMs，避免多条消息挤在同一时刻。
      waited += await this.waitBeforeSend(event, key, message, index > 0 ? cfg.sentenceIntervalMs : 0)
      await this.onebot.sendEvent(event, shouldMention && index === 0 ? `[CQ:at,qq=${event.user_id}] ${message}` : message)
      this.lastSendAt.set(key, Date.now())
    }
    this.store.addContext(event, 'assistant', sentContent); if (remember && this.config.value.memory.selfMemory) { await this.store.appendConversation(event, 'assistant', sentContent); await this.store.remember(event, 'assistant', sentContent) }
    await this.store.increment('replies'); this.logger.info('JiangysBot/Send', `message user=${this.userLabel(event)} session=${this.sessionLabel(event)} segments=${messages.length} delay=${waited}ms content=${JSON.stringify(sentContent)}`)
    return sentContent
  }
  async maybeReplyMeme(event, text, reply, options = {}) {
    const cfg = this.config.value.memes || {}
    if (!cfg.enabled || (!options.force && (!Number.isFinite(cfg.probability) || Math.random() >= cfg.probability))) return false
    try {
      const recent = this.store.getContext?.(event) || []
      const message = [text, event.imageDescription].filter(Boolean).join('\n')
      const candidates = this.memes.candidates(`${message}\n${reply}`)
      if (!candidates.length) return false
      let selectedId
      try { selectedId = await this.ai.selectMeme(candidates, message, reply, recent) }
      catch (error) { this.logger.warn('JiangysBot/Memes', `selection fallback=closest error=${error.message}`) }
      const available = candidates.filter((item) => this.memes.find(item.id)?.enabled)
      const id = (available.find((item) => item.id === selectedId) || available[0])?.id
      if (!id) return false
      const buffer = await this.memes.buffer(id); if (!buffer) return false
      await this.replyImage(event, buffer, { sticker: true, summary: this.memes.find(id)?.name || '表情包' })
      const description = `[发送表情包 #${id}：${this.memes.find(id)?.meaning || ''}]`
      this.store.addContext(event, 'assistant', description)
      await this.store.appendConversation(event, 'assistant', description)
      return true
    } catch (error) { this.logger.warn('JiangysBot/Memes', `reply skipped error=${error.message}`); return false }
  }
  async replyImage(event, buffer, options = {}) {
    const key = this.sessionLabel(event)
    await this.waitBeforeSend(event, key, '', 0)
    // NapCat 的收藏表情使用 image 段的 sub_type=1；课表等图片不带这个子类型。
    const message = [{ type: 'image', data: { file: `base64://${buffer.toString('base64')}`, ...(options.sticker ? { sub_type: 1, summary: `[${String(options.summary || '表情包').slice(0, 80)}]` } : {}) } }]
    await this.onebot.sendEvent(event, message)
    this.lastSendAt.set(key, Date.now())
    this.logger.info('JiangysBot/Send', `${options.sticker ? 'sticker' : 'image'} user=${this.userLabel(event)} session=${key} bytes=${buffer.length}`)
  }
  async handleReminder(event, text) {
    const cfg = this.config.value.reminders; if (!cfg.enabled) return false
    const isList = /^(我的提醒|查看提醒|提醒列表)[。.!！]?$/.test(text); const cancel = text.match(/^(?:取消|删除)提醒\s*(\d+)[。.!！]?$/); const edit = text.match(/^修改提醒\s*(\d+)\s*[：:,，]\s*(.+)$/s); const delegated = parseAdminReminder(text); const parsed = edit ? parseReminder(/提醒我/.test(edit[2]) ? edit[2] : `提醒我${edit[2]}`) : delegated?.parsed || parseReminder(text)
    if (!isList && !cancel && !edit && !parsed) return false
    this.logger.info('JiangysBot/Router', `route=reminder user_id=${event.user_id} session=${this.sessionLabel(event)}`)
    if (event.message_type !== 'private' && (isList || cancel || edit)) { await this.reply(event, '群聊不支持查询、修改或取消提醒，请私聊我操作。', false); return true }
    if (delegated && !this.isAdmin(event)) { this.logger.warn('JiangysBot/Reminder', `deny delegated_create requester=${event.user_id} target=${delegated.userId} reason=not_admin`); await this.reply(event, '只有系统管理员可以为其他用户设置提醒。', false); return true }
    if (parsed && !edit) {
      const selfId = this.config.value.napcat.selfId || this.onebot.self?.user_id
      if (!canCreateReminderHere(event, selfId)) { this.logger.info('JiangysBot/Router', `ignore user_id=${event.user_id} session=${this.sessionLabel(event)} reason=reminder_requires_at`); return true }
    }
    const targetUserId = delegated?.userId || String(event.user_id)
    if (delegated && !this.reminders.allowed(targetUserId)) { this.logger.warn('JiangysBot/Reminder', `deny delegated_create requester=${event.user_id} target=${targetUserId} reason=target_not_allowlisted`); await this.reply(event, `QQ ${targetUserId} 不在私聊白名单中，未创建提醒。`, false); return true }
    if (parsed && !delegated && !this.reminders.allowed(event.user_id)) { await this.reply(event, '你目前没有私聊权限，不能创建提醒。', false); return true }
    if (isList) { const list = this.reminders.list(event.user_id); const text = formatReminderList(list); await this.reply(event, text ? `${text}\n\n发送“修改提醒 序号：新的时间和事项”可以修改，或发送“取消提醒 序号”删除。` : '你现在没有待发送的提醒。', false); return true }
    if (cancel) {
      const removed = await this.reminders.remove(event.user_id, cancel[1])
      if (!removed) { await this.reply(event, '没有找到这个序号的提醒。', false); return true }
      const removedLine = `已取消第 ${cancel[1]} 条：${shanghaiDateTime(removed.dueAt)}｜${removed.content}${removed.recurrence ? `（${recurrenceLabel(removed.recurrence)}）` : ''}`
      const remaining = this.reminders.list(event.user_id); const text = formatReminderList(remaining)
      await this.reply(event, text ? `${removedLine}\n\n${text}` : `${removedLine}\n\n你现在没有其他待发送的提醒了。`, false)
      return true
    }
    if (parsed.error) { await this.reply(event, parsed.error, false); return true }
    if (edit) {
      const task = await this.reminders.update(event.user_id, edit[1], parsed)
      await this.reply(event, task ? `已修改提醒。\n下次时间：${shanghaiDateTime(task.dueAt)}\n${recurrenceLabel(task.recurrence)}\n事项：${task.content}` : '没有找到这个序号的提醒。', false); return true
    }
    try {
      const friends = await this.onebot.call('get_friend_list'); if (!friends?.some((friend) => String(friend.user_id) === targetUserId)) { await this.reply(event, delegated ? `QQ ${targetUserId} 还不是机器人好友，未创建提醒。` : '请先添加机器人好友，再创建提醒。', false); return true }
    } catch (error) { this.logger.warn('JiangysBot/Reminder', `friend_check failed user_id=${targetUserId} error=${error.message}`); await this.reply(event, '暂时无法确认好友关系，提醒没有创建。', false); return true }
    const task = await this.reminders.add(event, parsed, delegated ? { userId: targetUserId, createdBy: { userId: event.user_id, username: event.sender?.card || event.sender?.nickname || '' } } : undefined)
    const cycle = task.recurrence ? `\n循环：${recurrenceLabel(task.recurrence)}` : ''
    await this.reply(event, delegated ? `已为 QQ ${targetUserId} 设置提醒，到点会私聊通知对方。\n下次时间：${shanghaiDateTime(task.dueAt)}${cycle}\n事项：${task.content}` : `好，到点私聊提醒你。\n下次时间：${shanghaiDateTime(task.dueAt)}${cycle}\n事项：${task.content}`, false); return true
  }
  async handleCourse(event, text) {
    const cfg = this.config.value.courses; if (!cfg.enabled) return false
    let meta = detectCourseQuery(text, cfg.recentDays); if (!meta && cfg.keywords.some((word) => text.includes(word))) meta = { api: 'TodayCourse', strict: true }
    if (!meta) return false
    this.logger.info('JiangysBot/Router', `route=course user_id=${event.user_id} session=${this.sessionLabel(event)} api=${meta.api || 'help'}`)
    if (event.message_type === 'group' && !this.shouldReply(event, text)) return false
    if (!this.courses.allowed(event.user_id) || (cfg.onlyDirect && event.message_type !== 'private')) { await this.reply(event, cfg.noPermissionText, false); return true }
    if (meta.help) { await this.reply(event, this.courses.help(), false); return true }
    this.rememberTopic(event, { kind: String(meta.api).includes('Exam') ? 'exam' : 'course' })
    try {
      const payload = await this.courses.query(meta); const items = payload._meta.kind === 'course' ? payload.courses : payload.exams
      if (meta.nextClass) {
        // 下节/下下节/下下下节：只回复被问到的那一节；取不到时说明剩余未上课节数不够。
        if (!items.length) {
          const label = meta.title || '这节课'; const remaining = Number(payload._meta.upcomingTotal || 0)
          await this.reply(event, remaining ? `课表里没有“${label}”了：从现在起一共还剩 ${remaining} 节没上。` : '课表数据里暂时没有还没开始的课程了，可以查查明天或本周的课表～', false)
          return true
        }
        await this.reply(event, this.courses.format(payload), false)
        return true
      }
      if (courseQueryRendersImages(payload._meta)) {
        if (!items.length) {
          const range = meta.range ? `${meta.range.start} 至 ${meta.range.end}` : meta.title || '本周'
          await this.reply(event, `📅 ${meta.title}（0 节）\n${range} 暂时没有课程数据，所以没有生成空课表图片。请到 JiangysBot 控制台的“课表设置”重新更新课程数据；如果更新后仍为 0，说明这个时间段确实没有课程。`, false, false)
          return true
        }
        const weeks = groupCoursesByWeek(items)
        if (!weeks.length) { await this.reply(event, this.courses.format(payload), false); return true }
        if (weeks.length === 1) await this.reply(event, `📅 ${meta.title}（${items.length} 节）\n课程名称、时间、地点和教师均已完整列在课表图片中。`, false, false)
        else await this.reply(event, `📅 ${meta.title}（${items.length} 节，跨 ${weeks.length} 周）\n已按周生成课表图片，课程名称、时间、地点和教师均已完整列在图中。`, false, false)
        for (const [index, week] of weeks.entries()) {
          const image = createWeeklyScheduleImage(week.items, week.start, scheduleImageTitle(payload._meta, index + 1, weeks.length))
          await this.replyImage(event, image)
        }
      } else await this.reply(event, this.courses.format(payload), false)
    }
    catch (error) { this.logger.warn('JiangysBot/Course', `query failed api=${meta.api || 'help'} error=${error.message}`); await this.reply(event, '课程服务暂时不可用，请稍后再试。', false) }
    return true
  }
  // 第一层 AI 判定为课程、但规则没接住具体问法时的兜底：回复今天还没结束的课程列表，
  // 避免“下节/下下节什么课”这类表达因缺少规则匹配而落入日常闲聊。
  async handleCourseFallback(event, text) {
    const cfg = this.config.value.courses; if (!cfg.enabled) return false
    this.logger.info('JiangysBot/Router', `route=course_ai_fallback user_id=${event.user_id} session=${this.sessionLabel(event)}`)
    if (!this.courses.allowed(event.user_id) || (cfg.onlyDirect && event.message_type !== 'private')) { await this.reply(event, cfg.noPermissionText, false); return true }
    this.rememberTopic(event, { kind: 'course' })
    try {
      const payload = await this.courses.query({ api: 'TodayCourse', remaining: true, title: '今日剩余课程' })
      if (!payload.courses?.length) { await this.reply(event, '今天暂时没有还没结束的课程了，可以问问明天或本周的课表～', false); return true }
      await this.reply(event, this.courses.format(payload), false)
    } catch (error) { this.logger.warn('JiangysBot/Course', `ai_fallback query failed error=${error.message}`); await this.reply(event, '课程服务暂时不可用，请稍后再试。', false) }
    return true
  }
  async handleWeather(event, text, decision = null) {
    const botCfg = this.config.value.bot
    const weatherText = event.message_type === 'group' ? stripBotNickname(text, botCfg) : text
    const query = detectWeatherQuery(weatherText); const cfg = this.config.value.weather
    if (!query || !cfg.enabled) return false
    if (event.message_type === 'group') {
      const selfId = this.config.value.napcat.selfId || this.onebot.self?.user_id
      if (!isExplicitBotMention(event, text, botCfg, selfId)) {
        this.logger.info('JiangysBot/Router', `ignore user_id=${event.user_id} session=${this.sessionLabel(event)} reason=weather_requires_mention`)
        return true
      }
    }
    const user = await this.store.getUser(event.user_id, event.sender?.card || event.sender?.nickname)
    const city = query.city || user.location
    this.logger.info('JiangysBot/Router', `route=weather user_id=${event.user_id} session=${this.sessionLabel(event)} city=${city || '-'} day_offset=${query.dayOffset}`)
    if (!city) { await this.reply(event, '先告诉我城市吧，比如“北京明天天气”或“更新位置 上海”。', false); return true }
    this.rememberTopic(event, { kind: 'weather', city })
    try {
      const data = await this.weatherService.query(city); const reply = this.weatherService.buildReply(data, { ...query, city })
      try { await this.chat(event, text, reply.prompt, { maxInputChars: 1800, label: '第二层天气回复组织', short: false, useMemory: decision?.useMemory ?? false, useKnowledge: decision?.useKnowledge ?? false, deferFavorability: true }) }
      catch (error) { this.logger.warn('JiangysBot/Weather', `ai reply failed fallback=direct error=${error.message}`); await this.reply(event, reply.fallback, false) }
    } catch (error) {
      this.logger.warn('JiangysBot/Weather', `query failed city=${city} error=${error.message}`)
      await this.reply(event, `没查到“${city}”的天气，可能是城市名不对，等会儿再试试。`, false)
    }
    return true
  }
  isAdmin(event) { return String(event.user_id) === String(this.config.value.bot.superAdmin) }
  async handleHelp(event) {
    const cfg = this.config.value; const privateAllowed = this.privateAllowed(event.user_id); const reminderAllowed = this.reminders.allowed(event.user_id); const courseAllowed = this.courses.allowed(event.user_id)
    const lines = ['想让我帮忙的话，可以这样说：']
    const block = (title, ...rows) => {
      if (!rows.some(Boolean)) return
      if (lines.length > 1) lines.push('')
      if (title) lines.push(title)
      for (const row of rows) if (row) lines.push(row)
    }
    if (cfg.bot.privateEnabled) block('【聊天】', privateAllowed ? '直接像平时一样发消息给我就好～' : '私聊权限还没开，可以找管理员帮你开一下。')
    block('【常用指令】', '• 清空会话 —— 重新开始聊', '• 查询次数 —— 看今天用了几次', '• 更新位置 上海 —— 以后查天气默认用上海')
    if (cfg.reminders.enabled) {
      if (!reminderAllowed) block('【提醒】', '暂时还不能用，想设置提醒可以找管理员开通私聊权限。')
      else block('【提醒】', '• 提醒我明天早上8点交作业 —— 一次性提醒', '• 每天22:45提醒我早点休息 —— 每天循环', '• 每周一、周三晚上8:00提醒我开会 —— 每周固定几天', '• 每月1号、15号早上8:00提醒我缴费 —— 每月固定几天', '• 我的提醒 —— 查看提醒列表', '• 修改提醒 1：明天9点交作业 —— 修改第 1 条提醒', '• 取消提醒 1 —— 删除第 1 条提醒', '查看、修改和取消请私聊我操作。')
    }
    if (cfg.courses.enabled) {
      if (!courseAllowed) block('【课表和考试】', '暂时还没有查询权限，需要的话可以找管理员开通。')
      else if (cfg.courses.onlyDirect && event.message_type !== 'private') block('【课表和考试】', '你已有权限，私聊我发“下节什么课”“今日课程”“今日考试”或“这周课表”就能查。')
      else block('【课表和考试】', '• 今日课程 / 今日考试 —— 查今天', '• 明日课程 / 明日考试 —— 查明天', '• 下节什么课 / 下下节什么课 —— 从下一节算起，今天没课会顺延到之后', '• 这周课表 / 下周课程 —— 按周返回课表图片', '• 接下来有什么课 —— 只看还没上的课', '每节课会分开列出日期、时间、教室和老师；本周没课时会提醒你更新数据。')
    }
    if (cfg.weather.enabled) block('【天气】', '• 北京明天天气怎么样 —— 查具体城市', '• 未来三天天气 / 今天要带伞吗 —— 没写城市时用你保存的位置', event.message_type === 'group' ? '群里问我天气记得先 @ 我。' : '')
    if (cfg.favorability.enabled) block('【好感度】', event.message_type === 'group' ? '• 我的好感度 —— 看当前群的数值' : '• 我的好感度 —— 看私聊里的数值', event.message_type === 'group' ? '• 好感度排行 —— 看本群排行' : '• 好感度排行 —— 想看排行请在群里发送')
    if (cfg.mood.enabled) block('【心情】', `• 查看心情 —— 看看当前心情${cfg.mood.pocketMoneyEnabled ? '\n• 要零花钱 —— 心情好会给你 p 点零花钱' : ''}`)
    if (cfg.extras.gamesEnabled) block('【猜数字】', '• 开始游戏 —— 然后直接发一个 1 到 100 的数字')
    if (cfg.extras.galgameEnabled) block('【约会】', '• 发“约会”开始，看到选项后发“选项 1”')
    lines.push('', '忘了怎么用时，发 help 或 /help 就行。')
    this.logCommand(event, 'help', `private_allowed=${privateAllowed} reminder_allowed=${reminderAllowed} course_allowed=${courseAllowed}`)
    await this.reply(event, lines.join('\n'), false, false)
  }
  async handleCommand(event, text) {
    const normalized = (event.message_type === 'group' ? stripBotNickname(text, this.config.value.bot) : text).trim(); const admin = this.isAdmin(event)
    if (isHelpCommand(normalized)) { await this.handleHelp(event); return true }
    if (/^(清空会话|sat\.clear)$/.test(normalized)) { this.logCommand(event, 'clear'); await this.store.clearScope(event); await this.reply(event, '已清空当前会话。', false); return true }
    if (/^(查询次数|sat\.user_usage)$/.test(normalized)) {
      this.logCommand(event, 'user_usage')
      const user = await this.store.getUser(event.user_id); const usage = this.usageOfToday(user); const limit = this.privateChatLimitFor(event.user_id)
      await this.reply(event, limit > 0 ? `今日已使用次数：${usage}/${limit}` : `今日已使用次数：${usage}（今日未设置上限）`, false); return true
    }
    const favorabilityCommand = detectFavorabilityCommand(normalized)
    if (favorabilityCommand === 'ranking') {
      this.logCommand(event, 'favorability_ranking')
      if (event.message_type !== 'group') { await this.reply(event, '好感度排行要在群聊里看哦。', false); return true }
      const ranking = this.store.groupFavorabilityRanking(event.group_id)
      if (!ranking.length) { await this.reply(event, '这个群暂时还没有好感度记录。', false); return true }
      const requesterIndex = ranking.findIndex((item) => item.userId === String(event.user_id)); const content = formatFavorabilityRanking(ranking)
      this.logger.info('JiangysBot/Favorability', `ranking group_id=${event.group_id} entries=${ranking.length} requester_rank=${requesterIndex + 1 || '-'}`)
      await this.reply(event, content, false, false); return true
    }
    if (favorabilityCommand === 'self') {
      this.logCommand(event, 'favorability_query')
      const user = await this.store.getUser(event.user_id, event.sender?.card || event.sender?.nickname)
      const value = this.store.currentFavorability(event, user); const scope = event.message_type === 'group' ? `群 ${event.group_id}` : '私聊'
      this.logger.info('JiangysBot/Favorability', `query user_id=${event.user_id} scope=${this.sessionLabel(event)} value=${value}`)
      await this.reply(event, `当前${scope}好感度：${value}/100`, false); return true
    }
    const location = normalized.match(/^(?:更新位置|sat\.update_location)\s+(.+)$/); if (location) { this.logCommand(event, 'update_location', `location=${location[1].trim()}`); await this.store.mutateUser(event.user_id, event.sender?.card || event.sender?.nickname, (u) => { u.location = location[1].trim() }); await this.reply(event, `位置已更新为：${location[1].trim()}`, false); return true }
    if (/^(查看心情|sat\.get_mood)$/.test(normalized) && this.config.value.mood.enabled) { this.logCommand(event, 'mood_query'); const user = await this.store.getUser(event.user_id); await this.reply(event, `当前心情：${user.mood}/${this.config.value.mood.max}`, false); return true }
    if (/^(要零花钱|sat\.pocket_money)$/.test(normalized) && this.config.value.mood.enabled && this.config.value.mood.pocketMoneyEnabled) { this.logCommand(event, 'pocket_money'); const result = await this.pocketMoney(event); await this.reply(event, result, false); return true }
    if (/^(开始游戏|sat\.game)/.test(normalized) && this.config.value.extras.gamesEnabled) { this.logCommand(event, 'game_start'); this.games.set(String(event.user_id), { answer: Math.floor(Math.random() * 100) + 1 }); await this.reply(event, '猜数字开始：我想了一个 1～100 的整数，直接发数字来猜。', false); return true }
    if (this.games.has(String(event.user_id)) && /^\d{1,3}$/.test(normalized)) { this.logCommand(event, 'game_guess', `value=${normalized}`); const game = this.games.get(String(event.user_id)); const value = +normalized; if (value === game.answer) { this.games.delete(String(event.user_id)); await this.reply(event, '猜对啦！', false) } else await this.reply(event, value < game.answer ? '小了。' : '大了。', false); return true }
    const dateStart = normalized.match(/^(?:约会|sat\.galgame_start)(?:\s+(.+))?$/); if (dateStart && this.config.value.extras.galgameEnabled) { this.logCommand(event, 'galgame_start', `event=${dateStart[1] || 'default'}`); await this.startGalgame(event, dateStart[1]); return true }
    const dateOption = normalized.match(/^(?:选项|sat\.galgame_option)\s*(\d+)$/); if (dateOption && this.config.value.extras.galgameEnabled) { this.logCommand(event, 'galgame_option', `option=${dateOption[1]}`); await this.chooseGalgame(event, Number(dateOption[1])); return true }
    if (!admin) return false
    const sense = normalized.match(/^(?:添加常识|sat\.common_sense)\s+(.+)$/s); if (sense) { this.logCommand(event, 'common_sense_add', `length=${sense[1].trim().length}`); await fs.appendFile(path.join(DATA_DIR, 'common_sense.txt'), `${sense[1].trim()}\n`); await this.reply(event, `我知道了，${sense[1].trim()}`, false); return true }
    const censor = normalized.match(/^(?:添加输出屏蔽词|sat\.add_output_censor)\s+(.+)$/); if (censor) { this.logCommand(event, 'output_censor_add'); await fs.appendFile(path.join(DATA_DIR, 'output_censor.txt'), `${censor[1].trim()}\n`); await this.reply(event, '已添加输出屏蔽词。', false); return true }
    const broadcast = normalized.match(/^(?:广播|sat\.broadcast)\s+(.+)$/s)
    if (broadcast && this.config.value.extras.broadcastEnabled) {
      this.logCommand(event, 'broadcast', `length=${broadcast[1].length}`)
      const groups = await this.onebot.call('get_group_list')
      // 逐群发送并由节拍器拉开间隔，避免同一时刻向所有群秒群发。
      let delivered = 0
      for (const group of groups) {
        try { await this.pacer.run(() => this.onebot.sendGroup(group.group_id, broadcast[1])); delivered += 1 }
        catch (error) { this.logger.warn('JiangysBot/Broadcast', `send failed group_id=${group.group_id} error=${error.message}`) }
      }
      await this.reply(event, `广播完成：${delivered}/${groups.length}`, false); return true
    }
    return false
  }
  async pocketMoney(event) {
    const cfg = this.config.value.mood; let message
    await this.store.mutateUser(event.user_id, event.sender?.card || event.sender?.nickname, (user) => { if (user.mood < cfg.pocketMoneyCost) { message = '现在心情不太好，不给。'; return } const amount = Math.floor(Math.random() * (cfg.pocketMoneyMax - cfg.pocketMoneyMin + 1)) + cfg.pocketMoneyMin; user.mood -= cfg.pocketMoneyCost; user.p += amount; message = `心情不错，给你 ${amount} p 点。` })
    return message
  }
  async startGalgame(event, requestedName) {
    const directory = path.join(DATA_DIR, 'event'); const files = (await fs.readdir(directory).catch(() => [])).filter((file) => file.endsWith('.json'))
    const file = requestedName ? files.find((name) => name.replace(/\.json$/, '') === requestedName.trim()) : files[0]
    if (!file) { await this.reply(event, '暂时没有可用的约会事件。', false); return }
    const story = JSON.parse(await fs.readFile(path.join(directory, file), 'utf8')); const user = await this.store.getUser(event.user_id)
    if (this.store.currentFavorability(event, user) < Number(story.favorabilityThreshold || 0)) { await this.reply(event, '好感度还不够，暂时不能解锁这个事件。', false); return }
    this.galgames.set(String(event.user_id), { story, currentId: story.story?.[0]?.id }); await this.showGalgameNode(event)
  }
  async chooseGalgame(event, optionNumber) {
    const game = this.galgames.get(String(event.user_id)); if (!game) { await this.reply(event, '还没有开始约会事件，先发送“约会”。', false); return }
    const node = game.story.story.find((item) => item.id === game.currentId); const option = node?.options?.[optionNumber - 1]
    if (!option) { await this.reply(event, '没有这个选项，请按显示的序号选择。', false); return }
    game.currentId = option.targetId; await this.showGalgameNode(event)
  }
  async showGalgameNode(event) {
    const game = this.galgames.get(String(event.user_id)); const node = game?.story.story.find((item) => item.id === game.currentId)
    if (!node) { this.galgames.delete(String(event.user_id)); await this.reply(event, '事件数据不完整，约会结束了。', false); return }
    const username = event.sender?.card || event.sender?.nickname || String(event.user_id); let text = String(node.text || '').replaceAll('_USERNAME_', username)
    if (node.options?.length) text += `\n\n${node.options.map((option, index) => `${index + 1}. ${option.text}`).join('\n')}\n发送“选项 序号”继续。`
    let autoNext = null
    if (node.isEnding) {
      const ending = game.story.endings?.find((item) => item.id === node.id); if (ending?.text) text += `\n\n${ending.text}`
      if (ending) await this.store.mutateUser(event.user_id, username, (user) => { user.p += Number(ending.pReward || 0); for (const [item, count] of Object.entries(ending.itemRewards || {})) user.items[item] = Number(user.items[item] || 0) + Number(count) })
      if (ending?.favorabilityReward) await this.store.adjustFavorability(event, Number(ending.favorabilityReward)); this.galgames.delete(String(event.user_id))
    } else if (!node.options?.length) {
      const currentIndex = game.story.story.findIndex((item) => item.id === node.id); const next = game.story.story[currentIndex + 1]; if (next) game.currentId = next.id
      autoNext = next?.id || null
    }
    await this.reply(event, text, false)
    if (autoNext) setTimeout(() => {
      const latest = this.galgames.get(String(event.user_id)); if (!latest || latest.currentId !== autoNext) return
      this.showGalgameNode(event).catch((error) => this.logger.warn('JiangysBot/Galgame', `auto_advance failed user_id=${event.user_id} error=${error.message}`))
    }, 3000).unref()
  }
}
