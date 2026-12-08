import fs from 'node:fs/promises'
import path from 'node:path'
import { AIService, unsafePrompt } from './ai.js'
import { qqDisplayName } from './qq.js'
import { CourseService, courseDetailQuery, detectCourseQuery } from './courses.js'
import { CourseChangeDialog, isCourseworkRetime, looksLikeCourseNotice } from './course-change-dialog.js'
import { courseNoticeImage, isNoticeImageCaption } from './course-notice-image.js'
import { CONFIRMED_REMINDER_AGE, ReminderService, chineseNumber, parseAdminReminder, parseReminder, recurrenceLabel } from './reminders.js'
import { groundedReminderQuestion, referencedReminderWhen, resolveReminderWhen, reminderTimeAnswer } from './reminder-time.js'
import { ScheduleReminderService } from './schedule-reminders.js'
import { ScheduledTaskService, composeScheduledBroadcast } from './scheduled-tasks.js'
import { SendPacer, humanDelayOptions, segmentDelayMs } from './human-delay.js'
import { createWeeklyScheduleImage, mondayOf } from './schedule-image.js'
import { WeatherService, detectWeatherQuery, scheduledForecast } from './weather.js'
import { WeatherReminderService } from './weather-reminders.js'
import { MemeStore, isMemeRequest, memeEmoji, stripMemeActions } from './memes.js'
import { imageSources, visualSegments } from './message-images.js'
import { namesBotDirectly, quotedMessageId, unclearSecondPerson } from './group-chat.js'
import { DATA_DIR, atTargets, extractQQ, isAt, isQQOpenId, plainMessage, shanghaiDate, shanghaiDateTime, shanghaiTime, sleep, textToList } from './utils.js'
import { assistantError, collectRecentHeadlines, collectWebInformation, groundedWebQuery, publicSourcesText, vpDifficulty } from './assistant-tasks.js'

import { chooseConversationTools, composeToolReply, describeSlots, standaloneSocialTurn } from './conversation-tools.js'
import { generateDailyPlan, interpretPlan, vpConstraints } from './dynamic-planning.js'
import { composeNoticeText } from './notice-text.js'
import { briefReminderTime } from './reminder-notice.js'
import { explainReminderDelivery, isReminderDeliveryQuestion, retainEventClock, takeReminderDeliveryFollowup } from './reminder-delivery.js'
import { trainingMessageForDate } from './training-plans.js'
import { usesDatedPlan } from './activity-slots.js'
import { PersonalTaskService, personalPlanId } from './personal-tasks.js'
import { VPHistoryDialog, readVPHistory } from './vp-history.js'
import { ChecklistDialog } from './checklist-dialog.js'
import { draftTaskInstructions } from './task-instructions.js'
import { executeReminderOccurrence, reviewTrainingOccurrence } from './task-execution.js'
import { retrieveTaskRows } from './task-retrieval.js'
import { TaskDialog, isVpTrainingPlan } from './task-dialog.js'

const noArgs = (text) => (args) => args ? null : text
const toolOutput = Symbol('toolOutput')
const groupReplies = new WeakMap()
function sendReplyPart(adapter, event, body, mention = false) {
  if (event.message_type !== 'group') return adapter.sendEvent(event, body)
  const origin = event.qqReply?.state || event
  const previous = groupReplies.get(origin)
  const addressSender = !previous && mention
  const send = () => adapter.sendEvent(event, addressSender ? `[CQ:at,qq=${event.user_id}] ${body}` : body, {unlinkedGroup: !addressSender})
  const sending = (previous || Promise.resolve()).then(send, send)
  groupReplies.set(origin, sending)
  return sending
}
// Ignore emoji modifiers, joiners, flag components and keycaps when deciding
// whether a message is solely an expression, including the text fallback for a sticker.
const emojiOnly = /^(?:[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\uFE0E\uFE0F\u200D\u{E0020}-\u{E007F}\s]|[0-9#*]\uFE0F?\u20E3)+$/u
const factualTools = new Set(['course', 'exam', 'weather', 'vp', 'reminders', 'usage', 'favor', 'rank', 'mood'])
const withArgs = (prefix) => (args) => args ? `${prefix}${args}` : null
const COURSE_PERIOD = /^(?:今天|今日|明天|明日|本周|这周|下周|下下周|后天|大后天|最近|全部|(?:本|这|下|下下)?周[一二三四五六日天])?$/
function validCoursePeriod(args) {
  if (COURSE_PERIOD.test(args)) return true
  if (!/^\d{4}-\d{2}-\d{2}$/.test(args)) return false
  const date = new Date(args + 'T00:00:00Z')
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === args
}
const INTENT_COURSE_PERIOD = { today: '今天', tomorrow: '明天', day_after: '后天', this_week: '本周', next_week: '下周', recent: '最近', all: '全部' }
const SLASH_COMMANDS = new Map([
  ['clear', { handler: 'handleCommand', text: noArgs('清空会话') }],
  ['usage', { handler: 'handleCommand', text: noArgs('查询次数') }],
  ['location', { handler: 'handleCommand', text: withArgs('更新位置 '), usage: ' 上海' }],
  ['course', { handler: 'handleCourse', setting: 'courses', usage: ' [今天/明天/本周/下周/下节]', text: (args) => {
    if (/^下{1,3}一?节$/.test(args)) return args
    return validCoursePeriod(args) ? `${args || '今天'}课程` : null
  } }],
  ['exam', { handler: 'handleCourse', setting: 'courses', usage: ' [今天/明天/本周/下周/待考/历史/全部]', text: (args) => {
    if (args === '待考') return '考试安排'
    if (args === '历史') return '历史考试'
    const range = /^(\d{4}-\d{2}-\d{2})至(\d{4}-\d{2}-\d{2})$/u.exec(args)
    if (range && validCoursePeriod(range[1]) && validCoursePeriod(range[2]) && range[1]<=range[2]) return args+'考试'
    return validCoursePeriod(args) ? `${args || '今天'}考试` : null
  } }],
  ['coursehelp', { handler: 'handleCourse', setting: 'courses', text: noArgs('课程帮助') }],
  ['remind', { handler: 'handleReminder', usage: ' 明天8点交作业', text: (args) => args.includes('提醒我') ? args : args ? `提醒我${args}` : null }],
  ['reminders', { handler: 'handleReminder', text: noArgs('我的提醒') }],
  ['remindedit', { handler: 'handleReminder', usage: ' 1 明天9点交作业', text: (args) => {
    const match = args.match(/^([1-9]\d*)\s+([\s\S]+)$/)
    return match ? `修改提醒 ${match[1]}：${match[2]}` : null
  } }],
  ['remindcancel', { handler: 'handleReminder', usage: ' 1', text: (args) => /^[1-9]\d*$/.test(args) ? `取消提醒 ${args}` : null }],
  ['favor', { handler: 'handleCommand', setting: 'favorability', text: (args) => /^rank$/i.test(args) ? '好感度排行' : args ? null : '我的好感度' }],
  ['favorability', { handler: 'handleCommand', setting: 'favorability', text: noArgs('我的好感度') }],
  ['rank', { handler: 'handleCommand', setting: 'favorability', text: noArgs('好感度排行') }],
  ['mood', { handler: 'handleCommand', text: noArgs('查看心情') }],
  ['money', { handler: 'handleCommand', text: noArgs('要零花钱') }],
  ['game', { handler: 'handleCommand', text: noArgs('开始游戏') }],
  ['guess', { handler: 'handleCommand', usage: ' 42', missing: '请先用 /game 开始猜数字。', text: (args) => /^(?:[1-9]\d?|100)$/.test(args) ? args : null }],
  ['date', { handler: 'handleCommand', text: (args) => args ? `约会 ${args}` : '约会' }],
  ['choice', { handler: 'handleCommand', usage: ' 1', text: (args) => /^[1-9]\d*$/.test(args) ? `选项 ${args}` : null }],
  ['remindfor', { handler: 'handleReminder', admin: true, usage: ' 私聊OpenID 明天8点交作业', text: (args) => {
    const match = args.match(/^([\da-f]{32})\s+([\s\S]+)$/i)
    return match ? `提醒：${match[1]}，${match[2]}` : null
  } }],
  ['broadcast', { handler: 'handleCommand', admin: true, usage: ' 内容', text: withArgs('广播 ') }],
  ['addfact', { handler: 'handleCommand', admin: true, usage: ' 内容', text: withArgs('添加常识 ') }],
  ['addfilter', { handler: 'handleCommand', admin: true, usage: ' 词语', text: withArgs('添加输出屏蔽词 ') }],
])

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
  constructor(config, store, onebot, logger, courseStore, knowledgeBase = null, { webResearch, trainingPlans } = {}) {
    this.config = config; this.store = store; this.onebot = onebot; this.logger = logger
    this.ai = new AIService(config, store, logger, knowledgeBase)
    const composeNotice = notice => composeNoticeText(this.ai, notice)
    this.courses = new CourseService(config, logger, courseStore)
    this.courseChanges = new CourseChangeDialog(this, courseStore)
    this.reminders = new ReminderService(config, onebot, logger, {
      draftTask: input => draftTaskInstructions(this.ai, input),
      compose: (facts, task, now) => executeReminderOccurrence(this, facts, task, now),
      runJob: (task, now) => this.runReminderJob(task, now),
    })
    this.scheduleReminders = new ScheduleReminderService(config, onebot, logger, courseStore, {composeNotice})
    this.scheduledTasks = new ScheduledTaskService(config, onebot, logger, {
      draftTask: input => draftTaskInstructions(this.ai, input),
      compose: (task, now) => composeScheduledBroadcast(this.ai, task, now, {
        research: (query, question = task.content) => this.searchInformation(query, {limit:3, question}),
        headlines: (query, question = task.content) => collectRecentHeadlines(this.config, this.ai, this.webResearch, query, {searchWeb:true, question}),
        weather: async (city, targetDate) => {
          if (!this.config.value.weather.enabled) throw new Error('天气查询未启用。')
          const data = await this.weatherService.query(city)
          const forecast = scheduledForecast(data, city, targetDate)
          if (!forecast.available) return `${city} ${targetDate} 的预报暂时没有可核实的数据。`
          return composeNoticeText(this.ai, {kind:'weather', now:shanghaiDateTime(now),
            facts:{city,targetDate,forecast:forecast.forecast}, instruction:{subject:task.subject,prompt:task.prompt}})
        },
      }),
    })
    this.weatherService = new WeatherService(config, logger)
    this.weatherReminders = new WeatherReminderService(config, onebot, logger, store, this.weatherService, {composeNotice}); this.memes = new MemeStore()
    this.webResearch = webResearch
    this.trainingPlans = trainingPlans
    if (trainingPlans) trainingPlans.reminderService=this.reminders
    this.personalTasks = new PersonalTaskService(this.reminders, trainingPlans)
    this.taskDialog = new TaskDialog(this)
    this.vpHistoryDialog = new VPHistoryDialog(this)
    this.checklistDialog = new ChecklistDialog(this)
    this.trainingChanges = new Set()
    this.trainingQuestions = new Map()
    this.reminderQuestions = new Map()
    this.processing = new Set(); this.randomLastAt = new Map(); this.games = new Map(); this.galgames = new Map(); this.lastTopic = new Map(); this.lastSendAt = new Map(); this.pacer = new SendPacer(config, logger, 'JiangysBot/Broadcast'); this.started = false
  }
  async init() { await this.memes.init(); await this.reminders.init(); await this.scheduleReminders.init(); await this.scheduledTasks.init(); await this.weatherReminders.init(); this.onebot.onEvent((event) => this.handleEvent(event)); this.started = true }
  status() { return { started: this.started, processing: this.processing.size, reminders: this.reminders.tasks.length, personalTasks: this.reminders.tasks.length + (this.trainingPlans?.list().length || 0), scheduleReminders: this.scheduleReminders.status().delivered, scheduledTasks: this.scheduledTasks.tasks.length, contexts: this.store.contexts.size } }
  senderName(event, userId = event.user_id) {
    const id = String(userId)
    const group = event.message_type === 'group'
    if (id === String(event.user_id)) {
      const observed = (group && qqDisplayName(event.sender?.card)) || qqDisplayName(event.sender?.nickname)
      if (observed && observed !== id) return observed
    }
    const recorded = this.onebot.targetName?.(group ? 'member' : 'private', id, group ? event.group_id : undefined)
    const names = [recorded, group ? this.store.users?.[id]?.groupNicknames?.[event.group_id] : '']
    return names.map(qqDisplayName).find(name => name && name !== id) || ''
  }
  groupName(event) {
    const name = qqDisplayName(event.group_name) || qqDisplayName(this.onebot.targetName?.('group', event.group_id))
    return name === event.group_id ? '' : name
  }
  userLabel(event) {
    const name = this.senderName(event)
    return name ? `${name} (${event.user_id})` : String(event.user_id)
  }
  sessionDisplay(event) {
    const name = event.message_type === 'group' && this.groupName(event)
    return name ? `${this.sessionLabel(event)} (${name})` : this.sessionLabel(event)
  }
  sessionLabel(event) { return event.message_type === 'private' ? `private:${event.user_id}` : `group:${event.group_id}` }
  botIdentity(event) {
    const id = event.qqOfficial ? event.self_id || this.onebot.self?.user_id : this.config.value.napcat?.selfId || this.onebot.self?.user_id || event.self_id
    return { id: String(id || ''), names: [...new Set([...(this.config.value.bot.nicknames || []), ...(this.config.value.bot.aliases || []), this.onebot.self?.nickname].filter(Boolean))] }
  }
  directedToOthers(event) {
    if (event.message_type !== 'group') return false
    const targets = atTargets(event.message ?? event.raw_message)
    const selfId = this.botIdentity(event).id
    return targets.length > 0 && !targets.includes(String(selfId))
  }
  async resolveGroupReply(event) {
    if (event.qqOfficial) return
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
      this.logger.info('JiangysBot/Group', `participation user=${this.userLabel(event)} target=${decision?.target || 'uncertain'} confidence=${decision?.confidence || 0} reply=${allowed}`)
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
  logCommand(event, command, detail = '') { this.logger.info('JiangysBot/Command', `execute command=${command} user=${this.userLabel(event)} session=${this.sessionDisplay(event)}${detail ? ` ${detail}` : ''}`) }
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
  // 用户私聊每日上限可在私聊白名单中按 OpenID:备注:上限 单独设置。
  // 未单独设置的用户回退到全局默认 dailyPrivateChatLimit，0 表示不限制。
  privateChatLimitFor(userId) {
    const cfg = this.config.value.bot || {}
    const id = String(userId)
    for (const raw of textToList(cfg.privateAllowUsers)) {
      if (extractQQ(raw) !== id) continue
      const [, ...details] = raw.split(/[:：]/)
      const limit = details.at(-1)?.trim()
      if (/^\d+$/.test(limit || '') && Number.isFinite(Number(limit))) return Number(limit)
    }
    const global = Number(cfg.dailyPrivateChatLimit || 0)
    return Number.isFinite(global) ? Math.max(0, Math.trunc(global)) : 0
  }
  async handleEvent(event) {
    if (event.post_type !== 'message' || !this.config.value.bot.enabled || String(event.user_id) === this.botIdentity(event).id) return
    if (event.qqOfficial && event.message_type === 'private' && !this.config.value.bot.privateEnabled) return
    // 记录收到消息的时刻，作为拟人化“回复延时”的基准：回复不能秒回，
    // 生成耗时已经计入等待，避免回复本身很慢时再叠加一整段延时。
    event.receivedAt = Date.now()
    const visuals = visualSegments(event.message ?? event.raw_message)
    const inputText = plainMessage(event.message ?? event.raw_message)
    const text = inputText || (visuals.length ? '[图片或表情包]' : event.quotedText ? '[引用消息]' : ''); if (!text) return
    event.visuals = visuals
    await this.store.increment('messages')
    // 明确 @ 其他人的话不参与自动回复，也不作为对机器人的发言写入上下文。
    if (this.directedToOthers(event)) { this.logger.info('JiangysBot/Router', `ignore user=${this.userLabel(event)} session=${this.sessionDisplay(event)} reason=at_others`); return }
    await this.resolveGroupReply(event)
    const identity = this.botIdentity(event)
    const explicitlyAtBot = isAt(event.message ?? event.raw_message, identity.id)
    const addressedDirectly = event.message_type !== 'group' || explicitlyAtBot || event.groupReply?.senderId === identity.id
    if (event.groupReply && !explicitlyAtBot && event.groupReply.senderId !== identity.id) { this.logger.info('JiangysBot/Group', `ignore user=${this.userLabel(event)} reason=quote_to_others_or_unknown`); return }
    // 图片只有识别成功后才进入上下文，识别失败的整条消息直接忽略。
    if (!visuals.length) { this.store.addContext(event, 'user', text); await this.store.appendConversation(event, 'user', text) }
    this.logger.info('JiangysBot/Recv', `message user=${this.userLabel(event)} session=${this.sessionDisplay(event)} content=${JSON.stringify(text)}`)
    try {
      // 提示词注入在第一层意图路由之前拦截，避免不可信文本影响任何能力调用。
      if (unsafePrompt(text)) { this.logger.warn('JiangysBot/Security', `block prompt_injection user=${this.userLabel(event)} session=${this.sessionDisplay(event)}`); if (addressedDirectly) await this.reply(event, this.config.value.bot.securityRefusal, false); return }
      if (inputText.startsWith('/')) {
        if (event.message_type === 'private' && this.trainingQuestions.get(String(event.user_id))?.vpSubject) this.trainingQuestions.delete(String(event.user_id))
        if (addressedDirectly) await this.handleSlashCommand(event, inputText)
        return
      }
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
          const sources=images.length ? await imageSources(images,this.onebot,this.config.value.vision?.maxImages || 3) : []
          let description=''
          if (sources.length && event.qqOfficial && this.courseChanges.authorized(event)) {
            description=await courseNoticeImage(this.ai,sources,inputText,this.courseChanges.names()).catch(()=>'')
          }
          if (images.length && !description) {
            description=await this.ai.describeImages(sources,inputText)
            if (event.qqOfficial && this.courseChanges.authorized(event) && this.config.value.vision?.model &&
                looksLikeCourseNotice(description,this.courseChanges.names()))
              description=await courseNoticeImage(this.ai,sources,'调课通知',[]).catch(()=>description)
          }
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
          this.logger.warn('JiangysBot/Vision', `recognition failed action=ignore user=${this.userLabel(event)} error=${error.message}`)
          if (this.courseChanges.authorized(event) && isNoticeImageCaption(inputText,this.courseChanges.names()))
            await this.reply(event,'这张通知没有读清楚。可以转发原文，或发包含课程名和新旧时间的清晰截图。',false,false)
          return
        }
      }
      const commandText = event.message_type === 'group' ? stripBotNickname(text, this.config.value.bot) : text
      const selfId = identity.id
      const isGroup = event.message_type === 'group'
      const atBot = isGroup && (explicitlyAtBot || event.groupReply?.senderId === selfId)
      if (!event.qqOfficial && isHelpCommand(commandText) && (!isGroup || atBot)) { await this.handleHelp(event); return }
      // 群聊主动命中知识库（受“知识库主动回复”开关控制）是除 @、随机之外的群聊例外。
      const knowledgeMatch = !visuals.length && this.knowledgeTriggered(event, text)
      let decision = null; let intent = null
      if (event.qqOfficial && (!isGroup || atBot)) {
        if (!isGroup && /^(?:\[|【)?(?:合并转发(?:的消息)?|聊天记录)(?:\]|】)?$/u.test(commandText) && this.courseChanges.authorized(event)) {
          await this.reply(event,'这条转发里没有可读正文。请单独转发要处理的那条通知，或发通知截图。',false,false)
          return
        }
        if (await this.runConversationTools(event, commandText)) return
      } else if (!isGroup || atBot) {
        try { decision = await this.ai.classifyIntent(text, { recent: this.recentUserQuestions(event, text) }) }
        catch (error) { this.logger.warn('JiangysBot/Intent', `classification failed fallback=rules error=${error.message}`) }
        intent = typeof decision === 'string' ? decision : decision?.intent
        if (intent) this.logger.info('JiangysBot/Router', `route=intent user=${this.userLabel(event)} session=${this.sessionDisplay(event)} intent=${intent}`)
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
        if (!knowledgeMatch && intent === 'course' && await this.handleCourseFallback(event, text, decision)) {
          await this.runFavorabilityLayer(event, text)
          return
        }
      }
      // 群聊没有 @ 时（且非知识库主动命中）只有随机触发可能回复；私聊照常回复。
      const trigger = this.replyTrigger(event, text, knowledgeMatch); if (!trigger) { this.logger.info('JiangysBot/Router', `ignore user=${this.userLabel(event)} session=${this.sessionDisplay(event)} reason=no_trigger`); return }
      let participation
      if (isGroup && !atBot) {
        participation = await this.groupParticipation(event, text)
        if (!participation) { this.releaseRandomTrigger(event); this.logger.info('JiangysBot/Group', `ignore user=${this.userLabel(event)} reason=not_addressed_or_not_suitable`); return }
      }
      this.logger.info('JiangysBot/Router', `route=${knowledgeMatch ? 'knowledge_base' : 'chat'} user=${this.userLabel(event)} session=${this.sessionDisplay(event)} trigger=${trigger}`)
      if (event.message_type === 'private' && !this.privateAllowed(event.user_id)) { this.logger.warn('JiangysBot/Permission', `deny feature=private_chat user=${this.userLabel(event)}`); await this.reply(event, this.config.value.bot.privateNoPermissionText, false); return }
      await this.store.remember(event, 'user', text)
      await this.chat(event, text, undefined, { socialTurn:event.socialTurn, useMemory:event.socialTurn ? false : decision?.useMemory, useKnowledge:event.socialTurn ? false : decision?.useKnowledge, imageDescription: event.imageDescription, groupParticipation: participation, deferFavorability: true, label: '第二层回复组织' }, knowledgeMatch)
      await this.runFavorabilityLayer(event, text)
    } catch (error) { this.releaseRandomTrigger(event); this.logger.error('JiangysBot/Runtime', error.stack || error.message); if (addressedDirectly) await this.reply(event, this.config.value.ai.errorReply, false).catch(() => {}) }
  }
  privateAllowed(userId) {
    const list = this.config.value.bot.privateAllowUsers
    if (list == null || list === '' || (Array.isArray(list) && list.length === 0)) return true
    return textToList(list).map(extractQQ).includes(String(userId))
  }
  knowledgeTriggered(event, text) {
    if (event.message_type !== 'group') return false
    const cfg = this.config.value.knowledgeBase || {}; const knowledgeBase = this.ai.knowledgeBase
    if (!cfg.enabled || !cfg.groupAutoReply || !knowledgeBase?.status().activeSources) return false
    const matches = knowledgeBase.search(text); const threshold = Number(cfg.groupAutoReplyThreshold ?? Math.max(0.24, Number(cfg.threshold || 0)))
    const matched = isKnowledgeQuestion(text) && matches.some((item) => item.score >= threshold) && hasKnowledgeTopic(text, matches)
    if (matched) this.logger.info('JiangysBot/KnowledgeBase', `group trigger user=${this.userLabel(event)} session=${this.sessionDisplay(event)} score=${matches[0].score.toFixed(3)} matches=${matches.length} threshold=${threshold}`)
    else if (matches.length) this.logger.info('JiangysBot/KnowledgeBase', `group skip user=${this.userLabel(event)} reason=${isKnowledgeQuestion(text) ? 'topic_or_score' : 'not_question'} score=${matches[0].score.toFixed(3)} threshold=${threshold}`)
    return matched
  }
  replyTrigger(event, text, knowledgeMatch = false) {
    const cfg = this.config.value.bot
    if (event.message_type === 'private') return cfg.privateEnabled ? 'private' : null
    if (this.directedToOthers(event)) return null
    const selfId = this.botIdentity(event).id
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
    if ((!event.visuals?.length && text.length < cfg.randomMinLength) || textToList(cfg.randomIgnoreUsers).map(extractQQ).includes(String(event.user_id))) return null
    const last = this.randomLastAt.get(groupId) || 0; if (Date.now() - last < cfg.randomCooldownSeconds * 1000) return null
    if (Math.random() < probability) { const at = Date.now(); event.randomTrigger = { groupId, at, previous: last }; this.randomLastAt.set(groupId, at); return 'random' }
    return null
  }
  shouldReply(event, text, knowledgeMatch = false) { return Boolean(this.replyTrigger(event, text, knowledgeMatch)) }
  async chat(event, text, overridePrompt, aiOptions = {}, mention = false) {
    const wantsMeme = aiOptions.memeRequest || isMemeRequest(text)
    let key = event.message_type === 'private' ? `p:${event.user_id}` : `g:${event.group_id}`
    if (event.message_type === 'group' && wantsMeme && event.message_id) {
      const self = this.botIdentity(event).id
      if (isAt(event.message ?? event.raw_message, self) || event.groupReply?.senderId === self) {
        // An explicit sticker request replies to its own incoming QQ message.
        // Another member's conversation or image upload must not consume it.
        key += ':meme:' + event.message_id
      }
    }
    // 群消息可能在上一条回复尚未生成时连续到达；不在群里发送占位提示，
    // 否则会显得像是无故插话。下一次明确提及机器人时仍会正常处理。
    if (this.processing.has(key)) {
      this.logger.info('JiangysBot/Router', `ignore user=${this.userLabel(event)} session=${this.sessionDisplay(event)} reason=chat_in_progress`)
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
          this.logger.info('JiangysBot/Limit', `private chat quota reached user=${this.userLabel(event)} limit=${limit}`)
          await this.reply(event, '今日的聊天次数已经用完了嗷', false)
          return
        }
      }
      // 主动索要表情包直接执行发图，不让文字模型用动作占位符代替图片。
      if (wantsMeme) {
        const sent = await this.maybeReplyMeme(event, text, '', { force: true })
        if (!sent) await this.reply(event, !this.config.value.memes?.enabled ? '表情包功能还没开启。' : '暂时没能发出表情包。', false)
        if (!aiOptions.deferFavorability) await this.runFavorabilityLayer(event, text)
        return
      }
      const startedAt = Date.now()
      const content = await this.ai.chat(event, overridePrompt || text, { ...aiOptions, botIdentity: this.botIdentity(event) }); if (!content) { this.releaseRandomTrigger(event); return }
      this.logger.info('JiangysBot/AI', `pipeline stage=generate complete elapsed=${Date.now() - startedAt}ms user=${this.userLabel(event)}`)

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
    this.logger.info('JiangysBot/Favorability', `decision user=${this.userLabel(event)} scope=${this.sessionDisplay(event)} value=${currentValue}/100 local_adjustment=${localChange >= 0 ? '+' : ''}${localChange} reply_visible=false`)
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
    if (delay > 0) { this.logger.info('JiangysBot/Send', `human-like delay wait=${delay}ms session=${this.sessionDisplay(event)} chars=${[...String(text ?? '')].length}`); await sleep(delay) }
    return delay
  }
  async reply(event, content, remember = true, splitOverride, mention = false) {
    if (event[toolOutput]) {
      if (content) event[toolOutput].push(String(content))
      return String(content || '')
    }
    const cfg = this.config.value.bot
    // 固定模板回复（remember=false）无论多长都整条一次发出，不再按句拆成多条；
    // 只有 AI 生成内容（remember=true）按最大分句长度拆分。
    const shouldSplit = splitOverride ?? (remember && cfg.splitReply)
    const isGroup = event.message_type === 'group'
    const plain = stripMemeActions(content)
    const cleanContent = isGroup ? plain.replace(/\[CQ:at(?:,[^\]]*)?\]|<@!?[\w-]+>|<qqbot-at-[^>]*>/gi, '').trim() : plain
    if (!cleanContent) return ''
    const parts = remember ? chatReplyParts(cleanContent, cfg) : [cleanContent]
    if (!parts.length) return ''
    const messages = shouldSplit ? parts : [parts.join('\n')]
    const sentContent = parts.join('\n')
    const selfId = this.botIdentity(event).id
    const shouldMention = isGroup && (mention || isAt(event.message ?? event.raw_message, selfId) || event.groupReply?.senderId === selfId)
    const key = this.sessionLabel(event); let waited = 0
    for (const [index, message] of messages.entries()) {
      waited += await this.waitBeforeSend(event, key, message, index > 0 ? cfg.sentenceIntervalMs : 0)
      await sendReplyPart(this.onebot, event, message, shouldMention && !emojiOnly.test(message))
      this.lastSendAt.set(key, Date.now())
    }
    this.store.addContext(event, 'assistant', sentContent); if (remember && this.config.value.memory.selfMemory) { await this.store.appendConversation(event, 'assistant', sentContent); await this.store.remember(event, 'assistant', sentContent) }
    await this.store.increment('replies'); this.logger.info('JiangysBot/Send', `message user=${this.userLabel(event)} session=${this.sessionDisplay(event)} segments=${messages.length} delay=${waited}ms content=${JSON.stringify(sentContent)}`)
    return sentContent
  }
  async maybeReplyMeme(event, text, reply, options = {}) {
    const cfg = this.config.value.memes || {}
    if (!cfg.enabled || (!options.force && (!Number.isFinite(cfg.probability) || Math.random() >= cfg.probability))) return false
    try {
      const recent = this.store.getContext?.(event) || []
      const message = [text, event.imageDescription].filter(Boolean).join('\n')
      const candidates = this.memes.candidates(`${message}\n${reply}`)
      if (!candidates.length) {
        if (!event.qqOfficial || !options.force) return false
        await this.reply(event, memeEmoji({meaning: text}), false, false)
        return true
      }
      let selectedId
      try { selectedId = await this.ai.selectMeme(candidates, message, reply, recent) }
      catch (error) { this.logger.warn('JiangysBot/Memes', `selection fallback=closest error=${error.message}`) }
      const available = candidates.filter((item) => this.memes.find(item.id)?.enabled)
      const id = (available.find((item) => item.id === selectedId) || available[0])?.id
      if (!id) return false
      const meme = this.memes.find(id)
      let buffer
      try { buffer = await this.memes.buffer(id) }
      catch (error) { this.logger.warn('JiangysBot/Memes', `无法读取表情素材 id=${id} error=${error.message}`) }
      if (!buffer) {
        if (!event.qqOfficial) return false
        await this.reply(event, memeEmoji(meme), false, false)
        return true
      }
      await this.replyImage(event, buffer, { sticker: true, emoji: memeEmoji(meme), summary: meme?.name || '表情包' })
      const description = `[发送表情包 #${id}：${this.memes.find(id)?.meaning || ''}]`
      this.store.addContext(event, 'assistant', description)
      await this.store.appendConversation(event, 'assistant', description)
      return true
    } catch (error) { this.logger.warn('JiangysBot/Memes', `reply skipped error=${error.message}`); return false }
  }
  async replyImage(event, buffer, options = {}) {
    const key = this.sessionLabel(event)
    await this.waitBeforeSend(event, key, '', 0)
    const legacySticker = options.sticker && !event.qqOfficial ? { sub_type: 1, summary: `[${String(options.summary || '表情包').slice(0, 80)}]` } : {}
    const smallMeme = options.sticker && event.qqOfficial
    const message = [{ type: smallMeme ? 'smallMeme' : 'image', data: { file: `base64://${buffer.toString('base64')}`, ...(smallMeme ? {emoji: options.emoji} : legacySticker) } }]
    await sendReplyPart(this.onebot, event, message)
    this.lastSendAt.set(key, Date.now())
    this.logger.info('JiangysBot/Send', `${options.sticker ? 'sticker' : 'image'} user=${this.userLabel(event)} session=${this.sessionDisplay(event)} bytes=${buffer.length}`)
  }
  async replyNotice(event, notice) {
    let message = notice.fallback
    if (event.qqOfficial) {
      try {
        const {kind, facts, anchors} = notice
        message = await composeNoticeText(this.ai, {kind, facts, anchors, now: shanghaiDateTime(Date.now())})
        if (notice.recipientLabel) message += '\n接收人：' + notice.recipientLabel
      }
      catch { this.logger.warn?.('JiangysBot/Reminder', '本次回执使用已确认的操作结果') }
    }
    await this.reply(event, message, false, false)
  }
  async replySavedReminder(event, task, {edited = false, delegated = false, targetLabel = ''} = {}) {
    if (!delegated && task.id) {
      event.reminderSavedId = task.id
      this.taskDialog.remember(String(event.user_id), 'reminder:' + task.id)
    }
    const mentionsEventDay = /^(?:\d{1,2}月\d{1,2}日|(?:周|星期)[一二三四五六日天]|第二天|次日)/u.test(task.content)
    const when = briefReminderTime(task.dueAt, Date.now(), {includeWeekday:mentionsEventDay})
    const cycle = task.recurrence ? recurrenceLabel(task.recurrence) : ''
    const recipient = delegated ? ' ' + targetLabel + ' ' : '你'
    const facts = {content: task.content, assistantJob: Boolean(task.job), delivery: task.job ? '到点时由助手完成委托并发送结果' : '到点时私聊提醒', delegated}
    const targetDate = task.job?.targetDate
    const fallback = task.job ? `我会在${when}为${recipient}完成「${task.content}」并发来结果。${targetDate ? '安排的是 ' + targetDate + '。' : ''}` :
      `${edited ? '改好了' : '设好了'}，${when} 提醒${recipient}${task.content}。${cycle ? '之后按' + cycle + '提醒。' : ''}`
    await this.replyNotice(event, {kind: edited ? 'reminderEdited' : 'reminderSaved', facts,
      anchors: {when, cycle, targetDate}, fallback, recipientLabel: delegated ? targetLabel : undefined})
  }
  recentReminderTime(event, now = event.receivedAt || Date.now(), referenceText = '') {
    const user = String(event.user_id)
    if (!user || event.message_type !== 'private' || !this.privateAllowed(user) ||
        !this.config.value.reminders.enabled || !this.reminders.allowed(user)) return
    const saved = this.reminders.confirmedTimes.get(user)
    // A deliberate “同样的时间” can refer back across a conversation break.
    // Keep the short window when the user has not pointed to a previous clock.
    const maxAge = referencedReminderWhen(referenceText) ? CONFIRMED_REMINDER_AGE : 10 * 60000
    if (!saved || !Number.isFinite(saved.at) || +now < saved.at || +now - saved.at > maxAge) return
    const row = this.reminders.list(user).find(task => task.id === saved.id) || this.reminders.recentDeliveries.get(user)
    if (!row || row.id !== saved.id || String(row.userId) !== user || row.createdBy || row.job ||
        row.paused || row.dueAt !== saved.dueAt || !Number.isFinite(Date.parse(saved.dueAt))) return
    const {date,time} = shanghaiTime(new Date(row.dueAt))
    return {date,time,dueAt:row.dueAt,confirmedAt:new Date(saved.at).toISOString()}
  }
  async runReminderJob(task, now) {
    const {dayOffset = 0} = task.job
    const targetDate = task.job.targetDate || shanghaiDate(new Date(new Date(task.dueAt).getTime() + dayOffset * 86400000))
    const context = {date: shanghaiDate(new Date(now)), targetDate, requestedDate: shanghaiDate(new Date(task.createdAt || task.dueAt)),
      scheduledDate: shanghaiDate(new Date(task.dueAt)), excludeUrls: []}
    const plan = {...task.job, userId: task.userId, subject:task.subject, prompt:task.prompt}
    if (plan.mode === 'general' && plan.datedPlan === true && plan.planTopic) {
      if (task.originScope && (task.confirmedActivity || task.confirmedActivities?.length)) {
        await reviewTrainingOccurrence(this.ai,plan,{...context,previous:task.content})
        return task.content
      }
      const message = await this.trainingPlans.resolvePlan({...plan,previewTopic:plan.planTopic}, context, {onTrigger:true})
      return trainingMessageForDate(message,targetDate,context.date)
    }
    return this.generatePlan(plan, context)
  }
  async handleReminder(event, text) {
    const cfg = this.config.value.reminders; if (!cfg.enabled) return false
    const isList = /^(我的提醒|查看提醒|提醒列表)[。.!！]?$/.test(text); const cancel = text.match(/^(?:取消|删除)提醒\s*(\d+)[。.!！]?$/); const edit = text.match(/^修改提醒\s*(\d+)\s*[：:,，]\s*(.+)$/s)
    const delegated = parseAdminReminder(text)
    const parsed = edit ? parseReminder(/提醒我/.test(edit[2]) ? edit[2] : `提醒我${edit[2]}`) :
      delegated?.parsed || event.naturalReminderParsed || parseReminder(text)
    if (!isList && !cancel && !edit && !parsed) return false
    this.logger.info('JiangysBot/Router', `route=reminder user=${this.userLabel(event)} session=${this.sessionDisplay(event)}`)
    if (event.message_type !== 'private' && (isList || cancel || edit)) { await this.reply(event, '请在私聊用 /reminders 查看、/remindedit 修改或 /remindcancel 取消提醒。', false); return true }
    if (delegated && !this.isAdmin(event)) { this.logger.warn('JiangysBot/Reminder', `deny delegated_create requester=${this.userLabel(event)} target=${delegated.userId} reason=not_admin`); await this.reply(event, '只有系统管理员可以为其他用户设置提醒。', false); return true }
    if (parsed && !edit) {
      const selfId = this.botIdentity(event).id
      if (!canCreateReminderHere(event, selfId)) { this.logger.info('JiangysBot/Router', `ignore user=${this.userLabel(event)} session=${this.sessionDisplay(event)} reason=reminder_requires_at`); return true }
      if (event.qqOfficial && event.message_type === 'group') { await this.reply(event, '请在和机器人的私聊里用 /remind 设置提醒。', false); return true }
    }
    const targetUserId = delegated?.userId || String(event.user_id)
    const recipient = delegated && event.qqOfficial && event.message_type === 'private' && this.senderName(event, targetUserId)
    const targetLabel = recipient ? `${recipient}（私聊 OpenID ${targetUserId}）` : `${event.qqOfficial ? '私聊 OpenID' : 'QQ'} ${targetUserId}`
    if (delegated && !this.reminders.allowed(targetUserId)) { this.logger.warn('JiangysBot/Reminder', `deny delegated_create requester=${this.userLabel(event)} target=${targetLabel} reason=target_not_allowlisted`); await this.reply(event, `${targetLabel} 不在私聊白名单中，未创建提醒。`, false); return true }
    if (parsed && !delegated && !this.reminders.allowed(event.user_id)) { await this.reply(event, '你目前没有私聊权限，不能创建提醒。', false); return true }
    if (isList) {
      const list = formatReminderList(this.reminders.list(event.user_id))
      await this.reply(event, list ? `${list}\n\n用 /remindedit 1 明天9点交作业 修改第 1 条提醒，或用 /remindcancel 1 取消。` : '你现在没有待发送的提醒。', false)
      return true
    }
    if ((cancel || edit) && event.reminderTarget) {
      const expected = event.reminderTarget
      const current = this.reminders.taskFor(targetUserId, event.reminderTargetId)
      if (!current || current.id !== expected.id || current.content !== expected.content || current.dueAt !== expected.dueAt ||
          current.updatedAt !== expected.updatedAt || JSON.stringify(current.recurrence || null) !== JSON.stringify(expected.recurrence || null)) {
        await this.reply(event, '这条提醒刚发生了变化，请重新查看后再告诉我要调整哪一条。', false)
        return true
      }
    }
    if (cancel) {
      const removed = await this.reminders.remove(event.user_id, event.reminderTargetId || cancel[1])
      if (!removed) { await this.reply(event, '没有找到这个序号的提醒。', false); return true }
      const removedLine = `已取消第 ${cancel[1]} 条：${shanghaiDateTime(removed.dueAt)}｜${removed.content}${removed.recurrence ? `（${recurrenceLabel(removed.recurrence)}）` : ''}`
      const remaining = this.reminders.list(event.user_id); const text = formatReminderList(remaining)
      await this.replyNotice(event, {kind: 'reminderCanceled', facts: {content: removed.content, remaining: remaining.length},
        fallback: text ? `${removedLine}\n\n${text}` : `${removedLine}\n\n你现在没有其他待发送的提醒了。`})
      return true
    }
    if (!parsed || parsed.error) { await this.reply(event, parsed?.error || '要把这条提醒改到什么时候？', false); return true }
    if (edit) {
      const task = await this.reminders.update(event.user_id, event.reminderTargetId || edit[1], parsed, {event})
      if (task) await this.replySavedReminder(event, task, {edited: true})
      else await this.reply(event, '没有找到这个序号的提醒。', false)
      return true
    }
    if (event.qqOfficial) {
      if (!isQQOpenId(targetUserId) || (delegated && !this.onebot.knownTargets().private.some((target) => target.id === targetUserId))) {
        await this.reply(event, '请让接收者先私聊机器人并发送 /id，再用该私聊 OpenID 设置提醒。', false); return true
      }
    } else {
      try {
        const friends = await this.onebot.call('get_friend_list'); if (!friends?.some((friend) => String(friend.user_id) === targetUserId)) { await this.reply(event, delegated ? `${targetLabel} 还不是机器人好友，未创建提醒。` : '请先添加机器人好友，再创建提醒。', false); return true }
      } catch (error) { this.logger.warn('JiangysBot/Reminder', `friend_check failed user_id=${targetUserId} error=${error.message}`); await this.reply(event, '暂时无法确认好友关系，提醒没有创建。', false); return true }
    }
    const task = await this.reminders.add(event, parsed, delegated ? { userId: targetUserId, createdBy: { userId: event.user_id, username: event.sender?.card || event.sender?.nickname || '' } } : undefined)
    await this.replySavedReminder(event, task, {delegated: Boolean(delegated), targetLabel})
    return true
  }
  async handleCourse(event, text, detailQuery = null) {
    const cfg = this.config.value.courses; if (!cfg.enabled) return false
    let meta = detailQuery || detectCourseQuery(text, cfg.recentDays); if (!meta && cfg.keywords.some((word) => text.includes(word))) meta = { api: 'TodayCourse', strict: true }
    if (!meta) return false
    this.logger.info('JiangysBot/Router', `route=course user=${this.userLabel(event)} session=${this.sessionDisplay(event)} api=${meta.api || 'help'}`)
    if (event.message_type === 'group' && !this.shouldReply(event, text)) return false
    if (!this.courses.allowed(event.user_id) || (cfg.onlyDirect && event.message_type !== 'private')) { await this.reply(event, cfg.noPermissionText, false); return true }
    if (meta.help) { await this.reply(event, this.courses.help(), false); return true }
    try {
      const payload = await this.courses.query(meta); const items = payload._meta.kind === 'course' ? payload.courses : payload.exams
      const detail = meta.detail && this.courses.detail(payload)
      const courseNames = detail ? detail.names : [...new Set(items.map(item=>item.course_name).filter(Boolean))]
      const courseScope = payload._meta.queryDate ? {api:'AllCourse',date:payload._meta.queryDate} : {api:meta.api,...(meta.range && {range:meta.range})}
      this.rememberTopic(event, payload._meta.kind === 'course' ? {kind:'course',courseNames,courseScope, ...(detail?.pendingDetail && {pendingDetail:detail.pendingDetail})} : {kind:'exam'})
      if (detail) {
        await this.reply(event, detail.text, false)
        return true
      }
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
        const span = weeks.length > 1 ? `，跨 ${weeks.length} 周` : ''
        await this.reply(event, `${meta.title}共 ${items.length} 节${span}。`, false, false)
        for (const [index, week] of weeks.entries()) {
          const title = scheduleImageTitle(payload._meta, index + 1, weeks.length)
          try {
            const image = createWeeklyScheduleImage(week.items, week.start, title)
            await this.replyImage(event, image)
          } catch (error) {
            this.logger.warn('JiangysBot/Course', `weekly image unavailable week=${week.start} error=${error.message}`)
            await this.reply(event, this.courses.format({...payload, _meta:{...payload._meta,title}, courses:week.items}), false, false)
          }
        }
      } else await this.reply(event, this.courses.format(payload), false)
    }
    catch (error) { this.logger.warn('JiangysBot/Course', `query failed api=${meta.api || 'help'} error=${error.message}`); await this.reply(event, '课程服务暂时不可用，请稍后再试。', false) }
    return true
  }
  async handleCourseFallback(event, text, decision) {
    const cfg = this.config.value.courses; if (!cfg.enabled) return false
    this.logger.info('JiangysBot/Router', `route=course_ai_fallback user=${this.userLabel(event)} session=${this.sessionDisplay(event)}`)
    if (!this.courses.allowed(event.user_id) || (cfg.onlyDirect && event.message_type !== 'private')) { await this.reply(event, cfg.noPermissionText, false); return true }
    const period = decision?.period
    const exam = decision?.courseType === 'exam' || /考试|考什么|有考/.test(text)
    if (Object.hasOwn(INTENT_COURSE_PERIOD, period)) return this.handleCourse(event, `${INTENT_COURSE_PERIOD[period]}${exam ? '考试' : '课程'}`)
    if (period === 'next' && !exam) return this.handleCourse(event, '下节课')
    if (exam) return this.handleCourse(event,'考试安排')
    this.rememberTopic(event, { kind: 'course' })
    try {
      const payload = await this.courses.query({ api: 'TodayCourse', remaining: true, title: '今日剩余课程' })
      if (!payload.courses?.length) { await this.reply(event, '今天暂时没有还没结束的课程了，可以问问明天或本周的课表～', false); return true }
      await this.reply(event, this.courses.format(payload), false)
    } catch (error) { this.logger.warn('JiangysBot/Course', `ai_fallback query failed error=${error.message}`); await this.reply(event, '课程服务暂时不可用，请稍后再试。', false) }
    return true
  }
  async handleWeather(event, text, decision = null, fixedQuery = null) {
    const botCfg = this.config.value.bot
    const weatherText = event.message_type === 'group' ? stripBotNickname(text, botCfg) : text
    const query = fixedQuery || detectWeatherQuery(weatherText); const cfg = this.config.value.weather
    if (!query || !cfg.enabled) return false
    if (event.message_type === 'group') {
      const selfId = this.botIdentity(event).id
      if (!isExplicitBotMention(event, text, botCfg, selfId)) {
        this.logger.info('JiangysBot/Router', `ignore user=${this.userLabel(event)} session=${this.sessionDisplay(event)} reason=weather_requires_mention`)
        return true
      }
    }
    const user = await this.store.getUser(event.user_id, event.sender?.card || event.sender?.nickname)
    const city = query.city || user.location
    this.logger.info('JiangysBot/Router', `route=weather user=${this.userLabel(event)} session=${this.sessionDisplay(event)} city=${city || '-'} day_offset=${query.dayOffset}`)
    if (!city) { await this.reply(event, '用 /weather 北京 明天 查询，或用 /location 上海 设置默认城市。', false); return true }
    this.rememberTopic(event, { kind: 'weather', city })
    try {
      const data = await this.weatherService.query(city); const reply = this.weatherService.buildReply(data, { ...query, city })
      if (fixedQuery) { await this.reply(event, reply.fallback, false); return true }
      try { await this.chat(event, text, reply.prompt, { maxInputChars: 1800, label: '第二层天气回复组织', short: false, useMemory: decision?.useMemory ?? false, useKnowledge: decision?.useKnowledge ?? false, deferFavorability: true }) }
      catch (error) { this.logger.warn('JiangysBot/Weather', `ai reply failed fallback=direct error=${error.message}`); await this.reply(event, reply.fallback, false) }
    } catch (error) {
      this.logger.warn('JiangysBot/Weather', `query failed city=${city} error=${error.message}`)
      await this.reply(event, `没查到“${city}”的天气，可能是城市名不对，等会儿再试试。`, false)
    }
    return true
  }
  isAdmin(event) {
    const adminId = String(this.config.value.bot.superAdmin || '').trim()
    if (event.qqOfficial && (event.message_type !== 'private' || !isQQOpenId(adminId))) return false
    return Boolean(adminId) && String(event.user_id) === adminId
  }
  searchInformation(query, options) {
    return collectWebInformation(this.config, this.ai, this.webResearch, query, options)
  }
  personalTaskRows(userId, now = Date.now()) {
    if (!this.privateAllowed(userId)) return []
    const canReadReminders = this.config.value.reminders?.enabled && this.reminders.allowed(userId)
    return this.personalTasks.list(userId, now).filter(row => row.kind === 'reminder' ? canReadReminders : this.config.value.trainingPlans?.enabled)
  }
  async startTrainingPlan(userId, input, {append = false, revise = false, taskId} = {}) {
    if (!this.config.value.trainingPlans?.enabled) throw assistantError('AI 定时计划功能尚未开启。')
    if (!isQQOpenId(userId)) throw assistantError('请使用 QQ 官方单聊 OpenID。')
    if (this.trainingChanges.has(userId)) throw assistantError('这项定时计划正在处理中，请稍后再试。', 409)
    this.trainingChanges.add(userId)
    try {
      if (append) return await this.personalTasks.addPlan(userId, input)
      if (taskId || revise) return await this.trainingPlans.edit(userId, input.mode, taskId, input)
      return await this.trainingPlans.start(userId, input)
    } finally { this.trainingChanges.delete(userId) }
  }
  stopTrainingPlan(userId, mode, taskId) {
    if (this.trainingChanges.has(userId)) throw assistantError('这项定时计划正在处理中，请稍后再试。', 409)
    return this.trainingPlans.stop(userId, mode, taskId)
  }
  async replyWithTrainingPlan(event, input, options) {
    let plan
    try { plan = await this.startTrainingPlan(String(event.user_id), input, options) }
    catch (error) { await this.reply(event, error.status ? error.message : '暂时无法保存这项定时任务。', false); return }
    if (!plan) { await this.reply(event,'这项定时任务已经变更，请再查看一次任务列表。',false); return }
    this.taskDialog.remember(String(event.user_id), personalPlanId(plan))
    const schedule = describeSlots(plan)
    await this.replyNotice(event, {kind: 'planSaved', facts: {content: plan.planText || plan.target, mode: plan.mode},
      anchors: {schedule}, fallback: [plan.planText, '定时任务已保存。北京时间' + schedule + '，届时会私聊发送结果。'].filter(Boolean).join('\n')})
  }

  async replyPlanStatus(event, mode, stop = false, taskId) {
    const userId = String(event.user_id)
    const plan = stop ? await this.stopTrainingPlan(userId, mode, taskId) : this.trainingPlans.get(userId, mode, taskId)
    if (!plan) { await this.reply(event, '目前没有这类定时安排。', false); return }
    const facts = {mode, content: plan.planText || plan.target}
    if (stop) {
      await this.replyNotice(event, {kind: 'planStopped', facts, fallback: '已停止这项定时安排。'})
    } else {
      const schedule = describeSlots(plan)
      await this.replyNotice(event, {kind: 'planShown', facts, anchors: {schedule}, fallback: [facts.content, '北京时间' + schedule].join('\n')})
    }
  }

  rememberReminderQuestion(event, topic, turns, question, confirmDay = false) {
    const history = turns.length <= 10 ? turns : [turns[0], ...turns.slice(-9)]
    this.reminderQuestions.set(String(event.user_id), {topic, turns:history,
      text:history.map(t => t.text).join('\n'), question, confirmDay, expires:Date.now()+600000})
  }

  async reminderQuestionText(text, reason, confirmDay = false) {
    let question
    try {
      question = await this.ai.complete([
        {role:'system',content:'你在与用户核对个人定时任务。根据 reason 里缺少的信息自然发问。request 只是用户的原话。保留北京时间、具体日期、星期和钟点。用户没给钟点才追问几点。不要声称已保存。' +
          (confirmDay ? '涉及跨日，逐字保留 reason 中的“北京时间…凌晨 时刻”、“今天（日期和星期）”和“明天（日期和星期）”三个短语，用你自己的话询问用户的选择。' : '')},
        {role:'user',content:JSON.stringify({request:text, reason})},
      ], {label:'澄清提醒条件',maxTokens:700,maxRetries:1,timeoutMs:15000})
    } catch {}
    if (typeof question !== 'string' || !/[?？]/.test(question) || question.length > 180 || /已(?:经)?(?:为你|帮你)?(?:设置|保存|安排|创建)/.test(question)) return reason
    if (!groundedReminderQuestion(question,reason,text)) return reason
    if (confirmDay) {
      const compact = s => s.normalize('NFKC').replace(/[\s()，,]/g,'').replace(/星期/g,'周')
      const required = compact(reason).match(/(?:今天|明天)\d+月\d+日周[一二三四五六日]|\d+月\d+日周[一二三四五六日]|\d{2}:\d{2}|\d{4}-\d{2}-\d{2}/g) || []
      const reply = compact(question)
      if (!reply.includes('北京时间') || !/今天.*明天/s.test(reply) || required.some(part => !reply.includes(part))) return reason
    }
    const dates = reason.match(/\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}月\d{1,2}[日号]/g) || []
    const asksWhen = /几点|哪天|哪一天|具体时间|什么时间|哪个时间/
    if (dates.some(d => !question.includes(d)) || (asksWhen.test(reason) && !/几点|哪天|哪一天|何时|什么时间|什么时候|哪日/.test(question))) return reason
    return question.trim()
  }

  async askReminderDetail(event, topic, text, reason, confirmDay = false) {
    const question = await this.reminderQuestionText(text, reason, confirmDay)
    this.rememberReminderQuestion(event,topic,event.reminderTurns || [{text,at:event.receivedAt || Date.now()}],question,confirmDay)
    await this.reply(event,question,false)
  }

  reminderShift(text) {
    const change = text.match(/(提前|推迟|延迟|延后|推后|往后挪|往前挪|晚|早)\s*([\d一二两三四五六七八九十]+(?:个?半)?|半)\s*个?\s*(?:钟头|小时|分钟|天)/)
    if (!change) return null
    const unit = /小时|钟头/.test(change[0]) ? 60 : change[0].endsWith('天') ? 1440 : 1
    const whole = change[2].replace(/个?半$/, '')
    const amount = (whole ? chineseNumber(whole) : 0) + (change[2].endsWith('半') ? 0.5 : 0)
    const minutes = amount * unit * (/提前|往前挪|早/.test(change[1]) ? -1 : 1)
    return Number.isSafeInteger(minutes) && minutes !== 0 ? minutes : null
  }

  async resolveVpReminderIntent(event, text, pending) {
    const user = String(event.user_id)
    const words = text.normalize('NFKC').trim().replace(/[。！!，,\s]+$/u, '')
    const answer = /^(?:(?:对|是的?|嗯)[，,\s]*)?(?:我(?:是说|想|要))?(?:先)?(?:暂停|停一下)(?:提醒)?(?:吧|一下)?$|^(?:是|是的|对|对的|确认|确定|好|好的|没错)$/u
    if (pending?.vpSubject && answer.test(words)) {
      this.trainingQuestions.delete(user)
      const context = this.taskDialog.context(event)
      const matches = context.rows.filter(isVpTrainingPlan)
      if (matches.length !== pending.vpRows.length || matches.some(row => !pending.vpRows.some(r => r.id === row.id && r.version === row.version))) {
        await this.reply(event, '训练任务刚有变动，你想暂停哪项提醒？', false)
        return true
      }
      await this.taskDialog.handle(event, {operation:'pause',reference:pending.vpSubject}, '暂停' + pending.vpSubject, context)
      return true
    }
    if (pending?.vpSubject && /^(?:不|不是|不用|不要|算了|不用暂停|不要暂停|别停)(?:了|啦|吧)?$/u.test(words)) {
      this.trainingQuestions.delete(user)
      await this.reply(event, '好，原来的提醒照常。', false)
      return true
    }
    const match = words.match(/^(?:请|帮我|麻烦)?(?:先)?(暂定|暂停|恢复)\s*(?:一下\s*)?(?:我的\s*)?(VP)(?:\s*(?:的|训练|计划|安排|提醒))*$/iu)
    if (!match) {
      // A yes to a later, unrelated question cannot authorize pausing this task.
      if (pending?.vpSubject && !/拟|草案|制定|初步安排/u.test(words)) this.trainingQuestions.delete(user)
      return false
    }
    const [,verb,subject] = match
    const context = this.taskDialog.context(event)
    const matches = context.rows.filter(isVpTrainingPlan)
    if (!matches.length) return false
    if (verb !== '暂定') {
      this.trainingQuestions.delete(user)
      await this.taskDialog.handle(event, {operation:verb === '暂停' ? 'pause' : 'resume',reference:subject}, text, context)
      return true
    }
    const fallback = '你是想先暂停 VP 训练提醒吗？'
    const suggested = await this.reminderQuestionText(text, fallback)
    const question = /VP/i.test(suggested) && /暂停|先停/.test(suggested) && /^[^?？]+[?？]$/u.test(suggested) &&
      !/不|别|取消|删除|还是|或者|几点|哪天|今天|每周|定在|日期|另外|再安排|全部|整[份项个]/u.test(suggested) && suggested.length < 45 ? suggested : fallback
    const at = event.receivedAt || Date.now()
    this.trainingQuestions.set(user, {text,question,turns:[{text,at}],vpSubject:subject,
      vpRows:matches.map(({id,version})=>({id,version})),expires:Date.now()+600000})
    await this.reply(event, question, false)
    return true
  }

  async runConversationTools(event, text) {
    const userId = String(event.user_id)
    if (await this.courseChanges.handle(event,text)) {
      if (this.checklistDialog.questions.get(userId)?.selectSources) this.checklistDialog.questions.delete(userId)
      return true
    }
    const recent = this.recentUserQuestions(event, text)
    let pending = this.trainingQuestions.get(userId)
    if (pending && pending.expires <= Date.now()) {
      this.trainingQuestions.delete(userId)
      pending = null
    }
    const privateChat = event.message_type === 'private'
    const authorizedPrivate = privateChat && this.privateAllowed(userId)
    if (authorizedPrivate && this.config.value.trainingPlans?.enabled) {
      if (await this.resolveVpReminderIntent(event, text, pending)) return true
      if (pending?.vpSubject && !this.trainingQuestions.has(userId)) pending = null
    }
    const canManage = authorizedPrivate && this.config.value.reminders?.enabled && this.reminders.allowed(userId)
    if (canManage) {
      if (await this.checklistDialog.retimeNamed(event,text)) {
        this.courseChanges.pending.delete(userId)
        return true
      }
      const followup = takeReminderDeliveryFollowup(this,event,text)
      if (followup || isReminderDeliveryQuestion(text)) return explainReminderDelivery(this,event,followup || text,text)
    }
    if (authorizedPrivate && await this.taskDialog.answerCancellation(event,text)) return true
    const socialTurn = !event.taskOnly && !event.imageDescription && !event.visuals?.length && standaloneSocialTurn(text)
    // “好的” can answer an outstanding planning question. A standalone thank-you
    // or acknowledgement of delivery does not authorize another action.
    const answeringAction = socialTurn==='acknowledgement' && authorizedPrivate &&
      /^(?:好(?:的|嘞|呀|哒)?|ok(?:ay)?)[！!。~～\s]*$/iu.test(text.trim()) &&
      (pending || this.taskDialog.valid(this.taskDialog.pending,userId))
    if (socialTurn && !answeringAction) {
      event.socialTurn = socialTurn
      if (socialTurn!=='acknowledgement') {
        this.courseChanges.pending.delete(userId)
        // Mark a topic change before a later bare clock can repeat a delivered notice.
        this.checklistDialog.context(event,text,canManage)
      }
      return false
    }
    let reminderQuestion = canManage && this.reminderQuestions.get(userId)
    if (reminderQuestion?.expires <= Date.now()) {
      this.reminderQuestions.delete(userId)
      reminderQuestion = null
    }
    const turn = {text, at:event.receivedAt || Date.now()}
    const onlyTime = reminderTimeAnswer(text)
    const answeringReminderTime = canManage && reminderQuestion?.topic === 'remind' && onlyTime
    const referenceText = answeringReminderTime ? [reminderQuestion.text,text].join('\n') : text
    const lastConfirmedReminder = canManage ? this.recentReminderTime(event,turn.at,referenceText) : undefined
    const answeringPlanTime = authorizedPrivate && !answeringReminderTime && Boolean(pending) && onlyTime
    const preferences = authorizedPrivate ? this.store.users?.[userId]?.assistantPreferences || {} : undefined
    const currentPlans = authorizedPrivate && this.config.value.trainingPlans?.enabled ? this.trainingPlans?.list().filter(p => p.userId === userId).map(p => ({
      mode:p.mode, goal:(p.planText || p.target).slice(0,400), slots:p.slots,
      ...(p.mode === 'general' && {datedPlan:usesDatedPlan(p),planTopic:p.planTopic}),
    })) : undefined
    const taskContext = authorizedPrivate ? this.taskDialog.context(event, text) : {}
    const hasRecentDelivery = canManage && this.reminders.deliveryHistoryFor(userId,turn.at).length > 0
    const checklist = this.checklistDialog.context(event,text,canManage)
    if (checklist.pending && !answeringReminderTime && !answeringPlanTime) {
      await this.checklistDialog.handle(event,checklist.pending.call,text,checklist)
      return true
    }
    const continuingList = checklist.repeat && !reminderQuestion && !pending && !taskContext.pending
    const compound = canManage && !reminderQuestion && !pending && !taskContext.pending && checklist.groups.length &&
      (/(?:移到|移动到|挪到|改到|换到).{0,20}(?:然后|再加|再提醒|还[有要])/s.test(text) ||
       /(?:完了|好了|搞定|已完成).{0,120}(?:还没|没做|没弄|没写|剩下|剩余).{0,100}(?:提醒|喊我)/s.test(text))
    const calls = await chooseConversationTools(this.ai, text, {
      checklists:checklist.groups, latestChecklist:continuingList ? checklist.sources.indexOf(checklist.current)+1 : undefined, checklistOnly:Boolean(compound || continuingList), taskCatalog:taskContext.taskCatalog, retrievedTasks:taskContext.retrievedTasks, pendingTask:taskContext.pendingTask, lastTaskIndex:taskContext.lastTaskIndex, taskOnly: event.taskOnly,
      privateChat, admin: this.isAdmin(event), courseChangeAllowed:this.courseChanges.authorized(event) && !isCourseworkRetime(text),activityMovesAllowed:this.courseChanges.personalAllowed(event),
      courseChangeStage:this.courseChanges.state(userId)?.stage, recent, lastQuery: this.followUpTopic(event),
      pendingVP:authorizedPrivate ? this.vpHistoryDialog.pending(userId)?.question : undefined,
      preferences, currentPlans, hasRecentDelivery, imageDescription: event.imageDescription,
      pendingPlan:authorizedPrivate && pending && !pending.once ? {request:pending.text, question:pending.question} : undefined,
      now:turn.at, answeringReminderTime, answeringPlanTime, lastConfirmedReminder,
      pendingOnce:authorizedPrivate && pending?.once ? {task:pending.once.summary || pending.once.target, question:pending.question} : undefined,
      pendingReminder: reminderQuestion ? {topic: reminderQuestion.topic, request:reminderQuestion.text, question:reminderQuestion.question,
        history:(reminderQuestion.turns || []).map(t => ({text:t.text,beijingTime:shanghaiDateTime(t.at)}))} : undefined,
    })
    const lastCourse = this.followUpTopic(event)
    if (lastCourse?.pendingDetail && !calls.some(call=>call.name==='course')) delete lastCourse.pendingDetail
    if (calls.some(call=>call.name==='course_change')) return this.courseChanges.handle(event,text,{routed:true})
    const activityCall=calls.find(call=>call.name==='activity_options')
    if (activityCall) return this.courseChanges.personalOptions(event,activityCall)
    if (privateChat) this.courseChanges.pending.delete(userId)
    const declaredPlanAnswer = calls.some(call => call.name === 'plan' && call.continuation) &&
      !/^(?:如果|假如|举例|引用|“|「)|(?:会怎样|会发生什么|还是|或者)/.test(text.trim())
    event.answeringPlanTime = answeringPlanTime || Boolean(pending?.once && declaredPlanAnswer)
    if (authorizedPrivate && pending && !answeringPlanTime && !declaredPlanAnswer) {
      if (this.trainingQuestions.get(userId) === pending) this.trainingQuestions.delete(userId)
      pending = null
    }
    if (canManage && calls.some(call=>call.name==='delivery_explanation')) return explainReminderDelivery(this,event,text)
    const vpFeedback = calls.find(c => c.name === 'vp_history')
    if (vpFeedback) return this.vpHistoryDialog.handle(event,text,vpFeedback.continuation === true)
    if (authorizedPrivate) this.vpHistoryDialog.questions.delete(userId)
    const checklistCall = calls.find(call=>call.name==='checklist')
    if (checklistCall) {
      if (continuingList) {
        // A clock-only continuation can change the time but never the saved items.
        Object.assign(checklistCall,{source:checklist.sources.indexOf(checklist.current)+1,reference:'',done:[],add:[],when:text.replace(/(?:再)?(?:提醒|叫|喊)(?:一下)?我(?:一下|一声)?[吧啊。！!]?$/,'').trim()})
      }
      await this.checklistDialog.handle(event,checklistCall,text,checklist)
      return true
    }
    const taskCall = calls.find(call=>call.name==='tasks')
    if (taskCall) {
      await this.taskDialog.handle(event,taskCall,text,taskContext)
      return true
    }
    if (authorizedPrivate && taskContext.pending) this.taskDialog.pending.delete(userId)
    if (authorizedPrivate && reminderQuestion && !answeringReminderTime && !calls.some(c => c.continuation || c.name === 'clarify')) this.reminderQuestions.delete(userId)
    if (calls.length === 1 && calls[0].name === 'conversation') return false
    const results = []
    const sendResults = async () => {
      if (!results.length) return
      const facts = results.splice(0)
      const last = this.followUpTopic(event)
      // A subsequent ordinal must select the same course the user saw.
      const menu = last?.pendingDetail && facts.some(fact=>fact.includes(last.courseNames.join('、')))
      await this.reply(event, menu ? facts.join('\n\n') : await composeToolReply(this.ai, text, facts), false, false)
    }
    for (const call of calls) {
      const name = call.name
      if (name === 'research' || name === 'headlines') {
        await sendResults()
        const previous = this.followUpTopic(event)
        const prior = previous?.kind === 'research' ? previous : null
        const query = name === 'headlines' && !call.args ? '' : groundedWebQuery(call.args,text,prior?.query)
        const multipleSearches = calls.filter(item => ['research','headlines'].includes(item.name)).length > 1
        await this.handleAssistantCommand({...event,searchQuestion:multipleSearches ? query : text,searchSource:prior?.sources?.[call.sourceIndex-1]}, name, query)
        continue
      }
      const args = ['remind','remindedit'].includes(name) ? call.args.replace(/(20\d{2}[-/.]\d{1,2}[-/.]\d{1,2})\s*[（(]?\s*(?:周|星期)[一二三四五六日天]\s*[）)]?\s*/g,'$1 ') : call.args
      let command = '/' + name + (args ? ' ' + args : '')
      const continuing = (call.continuation === true || answeringReminderTime) && reminderQuestion?.topic === (name === 'clarify' ? call.topic : name)
      const turns = continuing ? [...(reminderQuestion.turns || []), {...turn, askedDay:reminderQuestion.confirmDay === true}] : [turn]
      const referent=continuing && turns.findLast(t=>referencedReminderWhen(t.text))
      const reminderReference=referent ? this.recentReminderTime(event,referent.at,referent.text) : lastConfirmedReminder
      event.reminderTurns = turns
      const request = turns.map(t=>t.text).join('\n')
      if (name !== 'plan' && call.continuation === true && !continuing) {
        await this.reply(event, '请再告诉我需要设置或修改的提醒和具体时间。', false)
        return true
      }
      event.naturalRequest = request
      if (name === 'remind' && !continuing && onlyTime) {
        await this.askReminderDetail(event,name,text,'你想在这个时间提醒自己做什么？')
        return true
      }
      if (name === 'remind' && /^(?:如果|假如|举例|例如|比如|示例|引用|“|「)/.test(request.trim())) return false
      if (name === 'vp' && authorizedPrivate && currentPlans?.some(p => p.mode === 'training')) {
        if (await this.runPlanningRequest(event, text, recent, pending)) return true
      }
      if (factualTools.has(name)) {
        if (name === 'course' && (call.detail || calls.length === 1)) {
          const detail = courseDetailQuery(text,call,this.followUpTopic(event))
          if (detail) {
            const handled = await this.handleCourse({...event,[toolOutput]:results},text,detail)
            if (!handled) results.push('当前课表查询未开启。')
            continue
          }
        }
        if (name === 'exam') {
          const query = detectCourseQuery(text,this.config.value.courses.recentDays)
          // Each tool call can cover a different date in a compound question.
          const calendar = calls.length===1 && (query?.date || (query?.range && query.api==='AllExams' && query.range.start+'至'+query.range.end) ||
            {TodayExams:'今天',TomorrowExams:'明天'}[query?.api])
          const fallback = args === '全部' && !/全部|所有|都列|都给我看/u.test(text) ? '待考' : args || '待考'
          const period = calendar || (calls.length===1 && {upcoming:'待考',past:'历史',all:'全部'}[query?.examScope]) || fallback
          command = '/exam ' + period
        }
        await this.handleSlashCommand({...event, [toolOutput]: results}, command)
        continue
      }
      await sendResults()
      if (name === 'preference') {
        if (!authorizedPrivate) { await this.reply(event, this.config.value.bot.privateNoPermissionText, false); return true }
        await this.handlePreference(event, call)
        continue
      }
      if (name === 'clarify') {
        let question = args || '你希望我具体做什么？'
        if (canManage && call.topic==='remind') {
          const timing = resolveReminderWhen(turns, '', new Date(turn.at), reminderReference)
          if (timing.confirmDay && timing.question) {
            await this.askReminderDetail(event,call.topic,request,timing.question,true)
            return true
          }
          if (!groundedReminderQuestion(question,request,timing.question)) question = timing.question || '你想怎么安排这条提醒？'
          this.rememberReminderQuestion(event,call.topic,turns,question)
        } else if (authorizedPrivate && call.topic === 'plan') {
          // The planner owns both genuine requests and their clarifications.
          // An explicit 'none' from it means the original words belong in chat.
          return this.runPlanningRequest(event,text,recent,pending)
        }
        await this.reply(event, question, false)
        return true
      }
      // A simple reminder and a delegated job can share the same notification syntax.
      // The interpreter sees the original message before either tool can persist a job.
      if (name === 'plan' || name === 'remind') {
        if (!privateChat || !this.privateAllowed(userId)) {
          await this.reply(event, this.config.value.bot.privateNoPermissionText, false)
          return true
        }
        if (await this.runPlanningRequest(event, request, recent, pending)) {
          this.reminderQuestions.delete(userId)
          return true
        }
        if (name === 'remind' && canManage) {
          const resolved = resolveReminderWhen(turns, args, new Date(turn.at), reminderReference)
          if (resolved.question) {
            await this.askReminderDetail(event, name, request, resolved.question, resolved.confirmDay)
            return true
          }
          command = '/remind ' + resolved.args
          const topic = this.followUpTopic(event)
          const receipt = topic?.kind === 'reminderDelivery' && topic.question === recent.at(-1)
            ? this.reminders.deliveryHistoryFor(userId,turn.at).find(row => row.id === topic.receiptId && row.dueAt === topic.dueAt)
            : null
          event.naturalReminderParsed = retainEventClock(resolved.parsed, receipt)
        }
        if (name === 'plan') return false
      }
      // The model can select only registered commands. The existing handler checks permissions again.
      if (name === 'broadcast' && (!args || !text.includes(args))) {
        await this.reply(event, '请给出要广播的完整原文。', false)
        return true
      }
      // Two short answers may arrive while both model calls are in flight.
      // Claim the same clarification once, immediately before creating its reminder.
      const claim = name === 'remind' && canManage && continuing
      if (claim) {
        if (this.reminderQuestions.get(userId) !== reminderQuestion) return true
        this.reminderQuestions.delete(userId)
      }
      try {
        await this.handleSlashCommand(event, command)
      } catch (error) {
        if (claim && !event.reminderSavedId && !this.reminderQuestions.has(userId)) this.reminderQuestions.set(userId,reminderQuestion)
        throw error
      }
      if (canManage && name === 'remind') {
        this.reminderQuestions.delete(userId)
      }
    }
    await sendResults()
    return true
  }

  async handlePreference(event, {topic, operation, value}) {
    const userId = String(event.user_id)
    if (operation === 'show') {
      const saved = this.store.users?.[userId]?.assistantPreferences?.[topic]
      await this.reply(event, saved || '当前没有保存这项偏好。', false)
      return
    }
    const previous = this.store.users?.[userId]?.assistantPreferences?.[topic]
    await this.store.mutateUser(userId, event.sender?.nickname, user => {
      const settings = {...user.assistantPreferences}
      if (operation === 'forget') delete settings[topic]
      else {
        if (!Object.hasOwn(settings, topic) && Object.keys(settings).length >= 60) throw new Error('偏好数量达到上限')
        settings[topic] = value
      }
      user.assistantPreferences = settings
    })
    if (topic === 'vp' && (operation === 'forget' ? previous !== undefined : previous !== value)) await this.trainingPlans?.invalidate(userId, 'training')
    await this.reply(event, operation === 'forget' ? '已清除这项偏好。' : '已保存你的偏好：' + value, false, false)
  }

  generatePlan(plan, context) {
    const { userId } = plan
    const { targetDate } = context
    if (!this.privateAllowed(userId)) throw new Error('缺少私聊权限')
    const personalTools = {
      memory: async (query) => {
        const event = {message_type: 'private', user_id: userId}
        const entries = await this.store.searchMemories(event, query)
        return entries.slice(0, 6).map(({role, content}) => ({role, content}))
      },
      knowledge: async (query) => (this.ai.knowledgeBase?.search(query) || [])
        .slice(0, 6).map(({title, content}) => ({title, content})),
      schedule: async () => {
        if (!this.config.value.courses.enabled || !this.courses.allowed(userId)) throw new Error('缺少课表权限')
        const [courses, exams] = await Promise.all(['AllCourse', 'AllExams'].map(api => this.courses.query({ api, date: targetDate })))
        return [this.courses.format(courses), this.courses.format(exams)].join('\n')
      },
      reminders: async (query) => {
        const rows = this.personalTaskRows(userId)
        return (query ? retrieveTaskRows(rows, query) : rows.slice(0, 30)).map(item => ({
          next: item.dueAt ? shanghaiDateTime(item.dueAt) : null, repeat: item.schedule, content: item.content,
        }))
      },
      weather: async (city) => {
        if (!this.config.value.weather.enabled) throw new Error('天气查询未启用')
        const location = String(city || (await this.store.getUser(userId)).location || '').trim().slice(0, 60)
        if (!location) throw new Error('尚未设置城市')
        const data = await this.weatherService.query(location)
        return scheduledForecast(data, location, targetDate)
      },
    }
    const preferences = this.store.users?.[userId]?.assistantPreferences || {}
    const research = (query, options) => this.searchInformation(query, options)
    return generateDailyPlan(this.ai, this.webResearch, plan, {
      ...context, personalTools, research, vpPreference: !plan.mode || plan.mode === 'training' ? preferences.vp : undefined,
      vpHistory: !plan.mode || plan.mode === 'training' ? readVPHistory(this.store,userId) : [],
    })
  }

  async reviewPlan(plan, context) {
    return reviewTrainingOccurrence(this.ai, plan, context)
  }

  async runPlanningRequest(event, text, recent, pending) {
    const userId = String(event.user_id)
    const at = event.receivedAt || Date.now()
    const now = new Date(at)
    const turn = {text, at}
    const turns = [...(pending?.turns || []), ...(event.reminderTurns || [turn])]
    const previous = this.followUpTopic(event)
    if (['training','generalPlan'].includes(previous?.kind) && (!recent.length || recent.at(-1) === previous.question) &&
        /^(?:请|可以|能否|能不能|那)?(?:把)?(?:刚才的?|这个|这份|那个|上面那份)?(?:训练)?(?:计划|安排)?(?:说|发|讲)?(?:得)?(?:详细|展开|完整版|原文)(?:版|点|一点|些|说说|讲讲|发我|给我|讲一下|说一下|一下|看看|给我看看|一点儿|吗|呢|吧|[？?。！!\s])*$/u.test(text.trim())) {
      const scope = previous.kind === 'training' ? {mode:'training'} :
        {mode:'general',datedPlan:true,planTopic:previous.planTopic,previewTopic:previous.previewTopic}
      const full = await this.trainingPlans.resolvePlan({userId,...scope,taskId:previous.taskId},
        {targetDate:previous.targetDate,date:shanghaiDate(now)}, {detailed:true,existingOnly:true})
      await this.reply(event, full ? trainingMessageForDate(full,previous.targetDate,shanghaiDate(now)) : '刚才那份计划已经变更了。你想看哪一天的新安排？', false, false)
      return true
    }
    const followup = event.answeringPlanTime && pending?.once
    // A concurrently delivered answer can claim this draft only once.
    if (followup && this.trainingQuestions.get(userId) !== pending) return true
    const currentPlans = this.trainingPlans?.list().filter(plan => plan.userId === userId) || []
    const referent=turns.findLast(t=>referencedReminderWhen(t.text))
    const confirmedTime=referent && this.recentReminderTime(event,referent.at,referent.text)
    const request = followup ? pending.once : await interpretPlan(this.ai, text, {recent, pending, currentPlans, now,
      verifyReminderTime:true, turns, confirmedTime, hasWeatherLocation:Boolean(this.store.users?.[userId]?.location?.trim()),
      vpPreference: this.store.users?.[userId]?.assistantPreferences?.vp})
    if (pending && this.trainingQuestions.get(userId) !== pending) return true
    if (!request) return false
    if (request.action === 'clarify') {
      this.trainingQuestions.set(userId, {text: turns.map(t=>t.text).join('\n').slice(-2000), question:request.question,
        turns, expires:Date.now()+600000})
      await this.reply(event, request.question, false)
      return true
    }
    this.trainingQuestions.delete(userId)
    if (request.action === 'once') {
      if (!this.config.value.reminders.enabled || !this.reminders.allowed(userId) || !isQQOpenId(userId)) {
        await this.reply(event, '当前私聊不能创建到点提醒。', false)
        return true
      }
      // Content dates (e.g. "明天的天气") belong to the job and must not set the notification date.
      const timingTurns = followup ? [...pending.timingTurns, {...turn,askedDay:pending.confirmDay}] :
        turns.map(t=>({...t,text:request.whenEvidence.filter(part=>t.text.includes(part)).join(' ')})).filter(t=>t.text)
      const originalTime = new Date(request.dueAt + 8 * 3600000).toISOString().slice(0,16).replace('T',' ')
      const timing = resolveReminderWhen(timingTurns, originalTime + ' 执行委托', now, confirmedTime)
      if (timing.question) {
        const draft = {once:request,text:request.target,turns,timingTurns,confirmDay:timing.confirmDay === true,expires:Date.now()+600000}
        draft.question = timing.question
        this.trainingQuestions.set(userId,draft)
        const question = await this.reminderQuestionText(request.target,timing.question,draft.confirmDay)
        draft.question = question
        await this.reply(event,question,false)
        return true
      }
      const job = {mode: request.mode, target: request.target, dayOffset: request.dayOffset || 0}
      if (request.mode === 'general' && request.datedPlan) Object.assign(job,{datedPlan:true,planTopic:request.planTopic})
      if (request.targetDate) job.targetDate = request.targetDate
      const summary = request.summary || {headlines: '整理最新资讯', research: '查找并整理资料', general: '准备个人安排', training: '制定当天训练安排'}[job.mode]
      let task
      try { task = await this.reminders.add(event, {dueAt:timing.parsed.dueAt, content:summary}, {job}) }
      catch (error) {
        if (followup && !this.trainingQuestions.has(userId)) this.trainingQuestions.set(userId,pending)
        throw error
      }
      await this.replySavedReminder(event, task)
    }
    if (request.action === 'save') await this.replyWithTrainingPlan(event, {...request, planText: request.summary}, {append: !request.revise, revise: request.revise, taskId: request.taskId})
    if (request.action === 'show') await this.replyPlanStatus(event, request.mode, false, request.taskId)
    if (request.action === 'stop') {
      // The planner understands the intent. Resolve a destructive operation against
      // the same user's displayed tasks, including a temporary pause or a single slot.
      const context = this.taskDialog.context(event)
      const [call] = await chooseConversationTools(this.ai, text, {privateChat:true,manageExistingOnly:true,
        taskCatalog:context.taskCatalog,pendingTask:context.pendingTask,lastTaskIndex:context.lastTaskIndex,now:at})
      await this.taskDialog.handle(event,call,text,context)
    }
    if (request.action === 'preview') {
      const targetDate = shanghaiDate(new Date(at + request.dayOffset * 86400000))
      const detailRequest = /详细|展开|原文|完整(?:版|计划|步骤|安排)|具体步骤/.test(text) &&
        !/(?:不用|不必|无需|不要|别)(?:那么|太|再|给我)?(?:详细|展开|完整)/.test(text)
      const subscription = request.mode === 'general' && request.datedPlan && !request.previewTopic
        ? currentPlans.find(p => p.mode === 'general' && p.taskId === request.taskId)
        : null
      const plan = {...request, userId, ...(subscription && {subject:subscription.subject,prompt:subscription.prompt})}
      const context = {targetDate, date: shanghaiDate(now), excludeUrls: []}
      const refresh = request.refresh === true
      let message, failure = ''
      try {
        message = await this.trainingPlans.resolvePlan(plan, context, {refresh, detailed: detailRequest})
      } catch (error) {
        this.logger.warn('JiangysBot/Plan', `preview failed target=${targetDate} mode=${request.mode} error=${error.message}`)
        const day = Number(targetDate.slice(5, 7)) + '月' + Number(targetDate.slice(8)) + '日'
        if (/相对日期尚未核对|未能根据资料组织正确日期/.test(error.message)) {
          failure = `这次生成的安排和 ${day} 的日期对不上。`
        } else if (/无法读取计划所需的资料|未经核实的资料|资料引用无效|未引用所查到的可用资料/.test(error.message)) {
          failure = `${day} 的安排需要的资料暂时没核实好。`
        } else {
          failure = `暂时没能准备好 ${day} 的安排。`
        }
        // A failed replacement never authorizes a fresh selection. Look up only
        // the plan for the original user, task and day.
        if (refresh && usesDatedPlan(plan)) {
          message = await this.trainingPlans.resolvePlan(plan, context, {existingOnly: true, detailed: detailRequest})
            .catch(readError => { this.logger.warn('JiangysBot/Plan', `saved preview unavailable target=${targetDate} error=${readError.message}`); return null })
        }
        if (!message) {
          await this.reply(event, failure + '稍后可以再问我。', false, false)
          return true
        }
      }
      const dated = usesDatedPlan(plan)
      const content = dated ? trainingMessageForDate(message, targetDate, context.date) : message
      await this.reply(event, failure ? failure + '这是已保存的版本。\n\n' + content : content, false, false)
      if (dated) this.rememberTopic(event,{
        kind:request.mode === 'training' ? 'training' : 'generalPlan',targetDate,taskId:request.taskId,
        ...(request.mode === 'general' && {planTopic:request.planTopic,previewTopic:request.previewTopic}),
        question:text.trim().slice(0,120),
      })
    }
    return true
  }
  async replyPublicSources(event, found, empty) {
    await this.reply(event, publicSourcesText(found, empty), false, found.results.length ? false : undefined)
  }
  async handleAssistantCommand(event, command, args) {
    const publicSearch = command === 'research' || command === 'headlines'
    if (!['research', 'headlines', 'vp', 'vpplan'].includes(command) || !this.webResearch || (!publicSearch && !this.trainingPlans)) return false
    if (!event.qqOfficial || (event.message_type !== 'private' && !(publicSearch && event.message_type === 'group'))) {
      await this.reply(event, '这个指令请在 QQ 机器人私聊中使用。', false)
      return true
    }
    const userId = String(event.user_id)
    try {
      if (command === 'vpplan' && /^(?:stop|停止|取消)$/i.test(args)) {
        this.trainingQuestions.delete(userId)
        await this.replyPlanStatus(event, 'training', true)
      } else if (command === 'vpplan' && /^(?:show|查看)$/i.test(args)) {
        await this.replyPlanStatus(event, 'training')
      } else if (event.message_type === 'private' && !this.privateAllowed(userId)) {
        await this.reply(event, this.config.value.bot.privateNoPermissionText, false)
      } else if (publicSearch) {
        const found = command === 'research' ? await this.searchInformation(args, {limit:3,question:event.searchQuestion,sourceUrl:event.searchSource?.url,previousSource:event.searchSource}) :
          await collectRecentHeadlines(this.config,this.ai,this.webResearch,args,{question:event.searchQuestion})
        if (found.results.length) this.rememberTopic(event,{kind:'research',query:found.query,sources:found.results.map(({title,url,snippet})=>({title,url,snippet}))})
        await this.replyPublicSources(event, found, command === 'headlines' ? '暂时没有找到符合条件的近期新闻。' : '没有搜到符合条件的公开网页。')
      } else if (command === 'vp') {
        if (!this.config.value.trainingPlans?.enabled) throw assistantError('VP 训练功能尚未开启。')
        const preference = this.store.users?.[userId]?.assistantPreferences?.vp
        const constraints = vpConstraints(preference, args)
        const explicitFamilies = vpConstraints('', args).families
        const usePreference = Boolean(preference && !vpDifficulty(args) && constraints.families?.length)
        const families = explicitFamilies.length ? explicitFamilies : constraints.families
        const history = readVPHistory(this.store,userId)
        const qoj = /qoj/i.test(args), codeforces = /codeforces|\bcf\b/i.test(args)
        const platform = qoj === codeforces ? undefined : qoj ? 'qoj' : 'codeforces'
        const contests = await this.webResearch.discoverContests(args, {
          limit: 3, platform,
          ...(usePreference ? {families, durationMinutes: constraints.durationMinutes} : {}),
          excludeUrls: history.flatMap(c => [c.url,...(c.aliasUrls || [])]).filter(Boolean),
          excludeTitles: history.flatMap(c => [c.title,...(c.aliases || [])]),
        })
        const lines = contests.map(({title,url,virtualUrl,durationSeconds,editorialUrl,problemCount}) => {
          const details = [Math.round(durationSeconds / 60) + ' 分钟', problemCount && problemCount + ' 题', editorialUrl && '附官方题解'].filter(Boolean)
          return title + '（' + details.join('，') + '）\n' + (virtualUrl || url)
        })
        await this.reply(event, lines.join('\n\n') || '暂时没找到符合条件且未记为做过的场次。', false, false)
        if (contests.length) await this.vpHistoryDialog.rememberLookup(event,args,contests)
      } else {
        const requested = args.match(/^(\d{1,2}[:：]\d{2})\s+([\s\S]+)$/)
        if (!requested) await this.reply(event, '用法：/vpplan 20:30 练习 Div. 2，或用 /vpplan show 查看、/vpplan stop 停止。', false)
        else await this.replyWithTrainingPlan(event, { time: requested[1].replace('：', ':'), target: requested[2], difficulty: vpDifficulty(requested[2]) })
      }
    } catch (error) {
      await this.reply(event, error.status ? error.message : '暂时无法完成查询，请稍后重试。', false)
    }
    return true
  }
  async handleSlashCommand(event, text) {
    const match = text.match(/^\/([a-z][a-z\d_-]*)(?:\s+([\s\S]*))?$/i)
    const command = match?.[1].toLowerCase()
    const args = match?.[2]?.trim() || ''
    if (command === 'tasks') {
      if (!event.qqOfficial || event.message_type !== 'private') { await this.reply(event, '请在机器人私聊中管理自己的定时任务。', false); return }
      if (!this.privateAllowed(event.user_id)) { await this.reply(event, this.config.value.bot.privateNoPermissionText, false); return }
      if (!args) await this.taskDialog.show(event)
      else if (!await this.runConversationTools({...event, taskOnly:true}, args)) await this.reply(event, '你想创建、查看、调整还是取消哪项定时任务？', false)
      return
    }
    if (await this.handleAssistantCommand(event, command, args)) return
    if (command === 'help' || command === 'id') {
      if (args) { await this.reply(event, `用法：/${command}`, false); return }
      if (command === 'help') { await this.handleHelp(event); return }
      const group = event.message_type === 'group'
      const [nickname, groupName] = await Promise.allSettled([
        this.senderName(event) || this.onebot.resolveTargetName?.(group ? 'member' : 'private', event.user_id, group ? event.group_id : undefined),
        group && (this.groupName(event) || this.onebot.resolveTargetName?.('group', event.group_id)),
      ])
      const id = group
        ? `群名：${groupName.value || '暂未获取'}\n群 OpenID：${event.group_id}\n你的群内昵称：${nickname.value || '暂未获取'}\n你的群成员 OpenID：${event.user_id}`
        : `你的昵称：${nickname.value || '暂未获取'}\n你的私聊用户 OpenID：${event.user_id}`
      await this.reply(event, id, false); return
    }
    if (command === 'weather') {
      const date = args.match(/^(?:(.+?)\s*)?(今天|明天|后天|未来(?:三|3)天)$/u)
      const query = {
        city: date ? (date[1] || '').trim() : args,
        dayOffset: date?.[2] === '后天' ? 2 : date?.[2] === '明天' ? 1 : 0,
        rangeDays: date?.[2].startsWith('未来') ? 3 : 1,
        original: text,
      }
      if (!await this.handleWeather(event, text, null, query)) await this.reply(event, '天气功能还没开启。', false)
      return
    }
    if (command === 'meme') {
      if (args) { await this.reply(event, '用法：/meme', false); return }
      if (event.message_type === 'private' && !this.privateAllowed(event.user_id)) await this.reply(event, this.config.value.bot.privateNoPermissionText, false)
      else await this.chat(event, event.naturalRequest || '给我发一张表情包', undefined, {memeRequest:true})
      return
    }
    const entry = SLASH_COMMANDS.get(command)
    if (!entry) { await this.reply(event, '可用指令请查看 /help。', false); return }
    if (entry.admin && !this.isAdmin(event)) { await this.reply(event, '该指令仅限系统管理员在私聊中使用。', false); return }
    const expanded = entry.text(args)
    if (!expanded) { await this.reply(event, `用法：/${command}${entry.usage || ''}`, false); return }
    if (command === 'remind' && event.qqOfficial && event.message_type === 'private' && !event.naturalReminderParsed &&
        this.config.value.reminders.enabled && this.privateAllowed(event.user_id) && this.reminders.allowed(event.user_id)) {
      const at = event.receivedAt || Date.now()
      event.reminderTurns = [{text: expanded, at}]
      const timing = resolveReminderWhen(event.reminderTurns, args, new Date(at), this.recentReminderTime(event,at,expanded))
      if (timing.question) {
        await this.askReminderDetail(event, command, expanded, timing.question, timing.confirmDay)
        return
      }
      event.naturalReminderParsed = timing.parsed
    }
    if ((entry.setting && !this.config.value[entry.setting]?.enabled) || !await this[entry.handler](event, expanded)) await this.reply(event, entry.missing || '当前功能还没开启。', false)
    if (command === 'remind' && event.reminderSavedId) {
      const userId = String(event.user_id)
      this.reminderQuestions.delete(userId)
    }
  }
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
    block('【常用指令】', '• /id —— 查看当前会话的 OpenID', '• /clear（清空会话）', '• /usage（查询次数）', '• /location 上海 —— 设置默认天气城市')
    if (event.qqOfficial && (cfg.reminders.enabled || cfg.trainingPlans?.enabled)) {
      if (event.message_type === 'group') block('【个人定时任务】', '在私聊里发“我有哪些定时任务”即可查看。')
      else if (privateAllowed) block('【个人定时任务】', '• /tasks 或“我有哪些定时任务”', '• “明早八点提醒我带借书证”', '• “每周三下午给我安排一场 VP”', '• “把周三训练推迟半小时”', '• “取消带借书证那条”')
    } else if (cfg.reminders.enabled) {
      if (event.qqOfficial && event.message_type === 'group') block('【提醒】', '请在私聊中用 /remind 设置提醒，或用 /reminders 查看已有提醒。')
      else if (!reminderAllowed) block('【提醒】', '暂时还不能用，想设置提醒可以找管理员开通私聊权限。')
      else block('【提醒】', '• /remind 明天8点交作业 —— 创建提醒', '• /remind 每周一、周三晚上8点开会 —— 循环提醒', '• /reminders —— 查看提醒列表', '• /remindedit 1 明天9点交作业 —— 修改提醒', '• /remindcancel 1 —— 删除提醒', event.qqOfficial ? '请在私聊中设置和管理提醒。' : '查看、修改和取消请私聊我操作。')
    }
    if (cfg.courses.enabled) {
      if (!courseAllowed) block('【课表和考试】', '暂时还没有查询权限，需要的话可以找管理员开通。')
      else if (cfg.courses.onlyDirect && event.message_type !== 'private') block('【课表和考试】', '在私聊中可用 /course 或 /exam 查询。')
      else block('【课表和考试】', '• /course —— 查今天课程，也可以指定“明天”“本周”“下周”或“下节”', '• /exam —— 查今天考试，也可以指定“明天”“本周”或“下周”', '• /coursehelp —— 查看课表查询用法')
    }
    if (cfg.weather.enabled) block('【天气】', '• /weather 北京 明天 —— 查指定城市和日期', '• /weather —— 查默认城市的今天天气')
    if (event.qqOfficial && event.message_type === 'private' && privateAllowed && this.webResearch) {
      if (cfg.webResearch?.enabled) block('【网页资料】', '• 给我推送最近的信息热点', '• 帮我联网查一下……')
      if (cfg.trainingPlans?.enabled) block('【VP 训练】', '• /vp —— 查找 Codeforces 或 QOJ 的 VP', '• /vpplan 20:30 训练目标 —— 制定计划及每日提醒', '• /vpplan show —— 查看计划，/vpplan stop —— 停止提醒')
    }
    if (cfg.favorability.enabled) block('【好感度】', '• /favor（我的好感度）', event.message_type === 'group' ? '• /rank（好感度排行）' : '')
    if (cfg.mood.enabled) block('【心情】', '• /mood（查看心情）', cfg.mood.pocketMoneyEnabled ? '• /money（要零花钱）' : '')
    if (cfg.extras.gamesEnabled) block('【猜数字】', '• /game —— 开始游戏', '• /guess 42 —— 提交一个 1 到 100 的数字')
    if (cfg.extras.galgameEnabled) block('【约会】', '• /date —— 开始约会，用 /choice 1 选择选项')
    if (cfg.memes?.enabled) block('【表情包】', '• /meme —— 发一张表情包')
    if (this.isAdmin(event)) block('【管理】',
      cfg.reminders.enabled ? '• /remindfor 私聊OpenID 时间和事项 —— 代设提醒' : '',
      cfg.extras.broadcastEnabled ? '• /broadcast 内容 —— 向已识别的群广播' : '',
      '• /addfact 内容 —— 添加常识', '• /addfilter 词语 —— 添加输出屏蔽词')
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
      const rows = this.store.groupFavorabilityRanking(event.group_id)
      const ranking = event.qqOfficial ? rows.map(row => ({
        ...row, username: this.senderName(event, row.userId) || '昵称未获取',
      })).sort((a,b) => b.value - a.value || a.username.localeCompare(b.username,'zh-CN') || a.userId.localeCompare(b.userId)) : rows
      if (!ranking.length) { await this.reply(event, '这个群暂时还没有好感度记录。', false); return true }
      const requesterIndex = ranking.findIndex((item) => item.userId === String(event.user_id)); const content = formatFavorabilityRanking(ranking)
      this.logger.info('JiangysBot/Favorability', `ranking session=${this.sessionDisplay(event)} entries=${ranking.length} requester_rank=${requesterIndex + 1 || '-'}`)
      await this.reply(event, content, false, false); return true
    }
    if (favorabilityCommand === 'self') {
      this.logCommand(event, 'favorability_query')
      const user = await this.store.getUser(event.user_id, event.sender?.card || event.sender?.nickname)
      const value = this.store.currentFavorability(event, user)
      const groupName = event.message_type === 'group' && this.groupName(event)
      const scope = event.message_type === 'group' ? (groupName ? `群「${groupName}」（${event.group_id}）` : `群 ${event.group_id}`) : '私聊'
      this.logger.info('JiangysBot/Favorability', `query user=${this.userLabel(event)} scope=${this.sessionDisplay(event)} value=${value}`)
      await this.reply(event, `当前${scope}好感度：${value}/100`, false); return true
    }
    const location = normalized.match(/^(?:更新位置|sat\.update_location)\s+(.+)$/); if (location) { this.logCommand(event, 'update_location', `location=${location[1].trim()}`); await this.store.mutateUser(event.user_id, event.sender?.card || event.sender?.nickname, (u) => { u.location = location[1].trim() }); await this.reply(event, `位置已更新为：${location[1].trim()}`, false); return true }
    if (/^(查看心情|sat\.get_mood)$/.test(normalized) && this.config.value.mood.enabled) { this.logCommand(event, 'mood_query'); const user = await this.store.getUser(event.user_id); await this.reply(event, `当前心情：${user.mood}/${this.config.value.mood.max}`, false); return true }
    if (/^(要零花钱|sat\.pocket_money)$/.test(normalized) && this.config.value.mood.enabled && this.config.value.mood.pocketMoneyEnabled) { this.logCommand(event, 'pocket_money'); const result = await this.pocketMoney(event); await this.reply(event, result, false); return true }
    if (/^(开始游戏|sat\.game)/.test(normalized) && this.config.value.extras.gamesEnabled) { this.logCommand(event, 'game_start'); this.games.set(String(event.user_id), { answer: Math.floor(Math.random() * 100) + 1 }); await this.reply(event, '猜数字开始：我想了一个 1～100 的整数。可以用 /guess 42 这种格式来猜。', false); return true }
    if (this.games.has(String(event.user_id)) && /^\d{1,3}$/.test(normalized)) { this.logCommand(event, 'game_guess', `value=${normalized}`); const game = this.games.get(String(event.user_id)); const value = +normalized; if (value === game.answer) { this.games.delete(String(event.user_id)); await this.reply(event, '猜对啦！', false) } else await this.reply(event, value < game.answer ? '小了。' : '大了。', false); return true }
    const dateStart = normalized.match(/^(?:约会|sat\.galgame_start)(?:\s+(.+))?$/); if (dateStart && this.config.value.extras.galgameEnabled) { this.logCommand(event, 'galgame_start', `event=${dateStart[1] || 'default'}`); await this.startGalgame(event, dateStart[1]); return true }
    const dateOption = normalized.match(/^(?:选项|sat\.galgame_option)\s*(\d+)$/); if (dateOption && this.config.value.extras.galgameEnabled) { this.logCommand(event, 'galgame_option', `option=${dateOption[1]}`); await this.chooseGalgame(event, Number(dateOption[1])); return true }
    if (!admin) return false
    const sense = normalized.match(/^(?:添加常识|sat\.common_sense)\s+(.+)$/s); if (sense) { this.logCommand(event, 'common_sense_add', `length=${sense[1].trim().length}`); await fs.appendFile(path.join(DATA_DIR, 'common_sense.txt'), `${sense[1].trim()}\n`); await this.reply(event, `我知道了，${sense[1].trim()}`, false); return true }
    const censor = normalized.match(/^(?:添加输出屏蔽词|sat\.add_output_censor)\s+(.+)$/); if (censor) { this.logCommand(event, 'output_censor_add'); await fs.appendFile(path.join(DATA_DIR, 'output_censor.txt'), `${censor[1].trim()}\n`); await this.reply(event, '已添加输出屏蔽词。', false); return true }
    const broadcast = normalized.match(/^(?:广播|sat\.broadcast)\s+(.+)$/s)
    if (broadcast && this.config.value.extras.broadcastEnabled) {
      this.logCommand(event, 'broadcast', `length=${broadcast[1].length}`)
      const groupIds = event.qqOfficial ? this.onebot.knownTargets().group.map((target) => target.id) : (await this.onebot.call('get_group_list')).map((group) => group.group_id)
      // 逐群发送并由节拍器拉开间隔，避免同一时刻向所有群秒群发。
      let delivered = 0
      for (const groupId of groupIds) {
        try { await this.pacer.run(() => this.onebot.sendGroup(groupId, broadcast[1])); delivered += 1 }
        catch (error) { this.logger.warn('JiangysBot/Broadcast', `send failed session=${this.sessionDisplay({message_type:'group', group_id:groupId})} error=${error.message}`) }
      }
      await this.reply(event, `广播完成：${delivered}/${groupIds.length}${event.qqOfficial ? '（已识别的群）' : ''}`, false); return true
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
    const game = this.galgames.get(String(event.user_id)); if (!game) { await this.reply(event, '请先用 /date 开始约会事件。', false); return }
    const node = game.story.story.find((item) => item.id === game.currentId); const option = node?.options?.[optionNumber - 1]
    if (!option) { await this.reply(event, '没有这个选项。请用 /choice 加上显示的序号，例如 /choice 1。', false); return }
    game.currentId = option.targetId; await this.showGalgameNode(event)
  }
  async showGalgameNode(event) {
    const game = this.galgames.get(String(event.user_id)); const node = game?.story.story.find((item) => item.id === game.currentId)
    if (!node) { this.galgames.delete(String(event.user_id)); await this.reply(event, '事件数据不完整，约会结束了。', false); return }
    const username = this.senderName(event); let text = String(node.text || '').replaceAll('_USERNAME_', username || '你')
    if (node.options?.length) text += `\n\n${node.options.map((option, index) => `${index + 1}. ${option.text}`).join('\n')}\n用 /choice 1 这样的指令继续。`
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
      this.showGalgameNode(event).catch((error) => this.logger.warn('JiangysBot/Galgame', `auto_advance failed user=${this.userLabel(event)} error=${error.message}`))
    }, 3000).unref()
  }
}
