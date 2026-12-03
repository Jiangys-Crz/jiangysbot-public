import { shanghaiDate } from './utils.js'
import { sameVpContestTitle, vpContestUrlKey } from './web-research.js'
import { userDate } from './reminder-time.js'
import { trainingMessageForDate } from './training-plans.js'

function contestURL(value) {
  let url
  try { url = new URL(value) } catch { return '' }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return ''
  const host = url.hostname.replace(/^www\./, '')
  const qoj = host === 'qoj.ac' || host === 'contest.ucup.ac'
  const route = qoj ? /^\/contest\/(\d+)(?:\/(?:dashboard|standings))?\/?$/ :
    host === 'codeforces.com' ? /^\/(gym|contest|contestRegistration)\/(\d+)(?:\/virtual)?\/?$/ : null
  const match = route?.exec(url.pathname)
  if (!match) return ''
  if (qoj) return 'https://' + host + '/contest/' + match[1]
  return 'https://codeforces.com/' + (match[1] === 'gym' || match[1] === 'contestRegistration' && Number(match[2]) >= 100000 ? 'gym' : 'contest') + '/' + match[2]
}

function contestRecord(value) {
  if (typeof value?.title !== 'string') return null
  const title = value.title.trim().slice(0, 220)
  if (!title) return null
  const url = contestURL(value.url)
  const aliases = (Array.isArray(value.aliases) ? value.aliases : []).filter(s => typeof s === 'string' && s.trim()).map(s => s.trim().slice(0, 220))
  const aliasUrls = (Array.isArray(value.aliasUrls) ? value.aliasUrls : []).map(contestURL).filter(Boolean)
  return {title, ...(url && {url}), ...(aliases.length && {aliases:[...new Set(aliases)]}), ...(aliasUrls.length && {aliasUrls:[...new Set(aliasUrls)]})}
}

export function normalizeVPHistory(list) {
  return (Array.isArray(list) ? list : []).map(contestRecord).filter(Boolean)
}

export function readVPHistory(store, id) {
  return normalizeVPHistory(store.users?.[id]?.vpHistory)
}

function sameContest(a,b) {
  const urls = x => [x.url, ...(x.aliasUrls || [])].map(vpContestUrlKey).filter(Boolean)
  const names = x => [x.title, ...(x.aliases || [])]
  return urls(a).some(key => urls(b).includes(key)) ||
    names(a).some(left => names(b).some(right => sameVpContestTitle(left,right)))
}

function mergeContest(old, contest) {
  if (!old) return contestRecord(contest)
  const url = old.url || contest.url
  const title = contestURL(old.title) && !contestURL(contest.title) ? contest.title : old.title
  const aliases = [old.title, contest.title, ...(old.aliases || []), ...(contest.aliases || [])].filter(name => name !== title && !contestURL(name))
  const aliasUrls = [contest.url, ...(old.aliasUrls || []), ...(contest.aliasUrls || [])].filter(link => link && link !== url)
  return contestRecord({title,url,aliases,aliasUrls})
}

export function extractVPChoices(text) {
  const lines = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  const choices = []
  for (let i = 1; i < lines.length; i++) {
    const url = contestURL(lines[i])
    if (!url || choices.some(c => c.url === url) || contestURL(lines[i-1])) continue
    const title = lines[i-1].replace(/^\[\d+\]\s*|^(?:主选|备选)(?:（[^）]*）)?[：:]\s*/u,'').trim()
    if (title && title.length <= 220) choices.push({title,url})
  }
  return choices
}

const editor = {
  type: 'function', function: {
    name: 'vp_feedback', description: '仅整理当前用户确认的整场 VP 完成记录或询问，题目完成与比赛完成不同。',
    parameters: {type:'object', additionalProperties:false, properties:{
      action:{type:'string',enum:['edit','list','clarify','none']},
      items:{type:'array',items:{type:'object',additionalProperties:false,properties:{
        change:{type:'string',enum:['record','forget']},
        index:{type:'integer',minimum:1,description:'目录中已明确指认的场次序号。'},
        quote:{type:'string',description:'用户逐字说出的具体比赛名称或比赛入口；目录中没有时使用。'},
      },required:['change']}},
      replace:{type:'boolean',description:'当前推荐被反馈之前已经打过，或用户明确要求换推荐。刚完成时不换。'},
      dateEvidence:{type:'string',description:'用户明确指的是已推荐计划的哪一天时，逐字摘录该日期（如明天或周五）。报告完成日期时不要填。'},
      question:{type:'string',description:'仅用于简要澄清具体场次。'},
    },required:['action']},
  },
}

const instructions = '你帮助用户管理自己的算法竞赛整场虚拟赛记录。调用 vp_feedback。catalog 是可信的候选和历史。识别每个独立场次，只记录用户肯定做过或完成的整场；仅看过、未完成、单题通过、计划将来打、他人做过均不记。用户纠正误记可同时 forget 旧项和 record 新项。用户未更正时，“备选没做过”不应写入。“我刚打完”只记完成。“这场我以前已经打过了”指向正在谈的推荐时需 replace。若当前有明确主选，省略式“这场”指主选。说主选和备选都做过时分别记录。直接推荐多个并列场而未指明哪个，或有多个日期/同名年份、子比赛且无法区分时用 clarify。用户询问做过哪些比赛时 list。用户明确给出新场次名称或链接才允许使用 quote，必须逐字摘录。除非是对明确追问的回答，仅以最新用户发言作为本次操作授权。日期按北京时间解释。'

export class VPHistoryDialog {
  constructor(bot) {
    this.bot = bot
    this.questions = new Map()
  }
  pending(userId) {
    const draft = this.questions.get(userId)
    if (draft && draft.expires > Date.now()) return draft
    this.questions.delete(userId)
    return null
  }
  async rememberLookup(event, query, contests) {
    if (event.message_type !== 'private') return
    const topic = {kind:'vp', query, at:Date.now(), contests:normalizeVPHistory(contests)}
    this.bot.rememberTopic(event, topic)
    if (this.bot.store.mutateUser) {
      try {
        await this.bot.store.mutateUser(event.user_id, event.sender?.nickname, user => { user.lastVPLookup = topic })
      } catch (error) {
        this.bot.logger.warn('JiangysBot/Plan', '暂时无法保存最近推荐场次 error=' + error.message)
      }
    }
  }
  catalog(event) {
    const id = String(event.user_id)
    const lookup = this.bot.store.users?.[id]?.lastVPLookup
    const lastTopic = this.bot.followUpTopic(event)
    const recentLookup = !lastTopic && lookup?.kind === 'vp' && Date.now() - lookup.at < 30*60000 ? lookup : null
    const today = shanghaiDate(new Date(event.receivedAt || Date.now()))
    const saved = this.bot.trainingPlans?.savedVPPlans?.(id) || []
    const latestDelivery = Math.max(0, ...saved.map(p => Number(p.lastDeliveredAt) || 0))
    const latestTopic = lastTopic || recentLookup
    const topic = latestTopic && latestTopic.at >= latestDelivery ? latestTopic : null
    const direct = topic?.kind === 'vp'  ? (topic.contests || []).map((c,i) => ({...contestRecord(c),origin:'vp',query:topic.query,rank:i+1,current:true})) : []
    const plans = saved.flatMap(p => extractVPChoices(p.text).map((c,i) => ({
      ...c, origin:'training',date:p.targetDate,taskId:p.taskId,rank:i+1,
      current: topic?.kind === 'training' ? topic.targetDate === p.targetDate && topic.taskId === p.taskId : !topic && (latestDelivery ? p.lastDeliveredAt === latestDelivery : p.targetDate === today),
    })))
    return [...direct,...plans,...readVPHistory(this.bot.store,id).map(c => ({...c,origin:'history'}))]
  }
  async handle(event, text, continuation = false) {
    const bot = this.bot, id = String(event.user_id)
    if (event.message_type !== 'private' || !bot.privateAllowed(id)) {
      await bot.reply(event, bot.config.value.bot.privateNoPermissionText, false)
      return true
    }
    const draft = continuation ? this.pending(id) : null
    const catalog = draft?.catalog || this.catalog(event)
    const today = shanghaiDate(new Date(event.receivedAt || Date.now()))
    const payload = {today,previousQuestion:draft?.question,previousRequest:draft?.request,message:text,
      catalog:catalog.map(({title,url,origin,date,rank,current},i) => ({index:i+1,title,url,origin,date,rank,current}))}
    const raw = await bot.ai.complete([{role:'system',content:instructions},{role:'user',content:JSON.stringify(payload)}],
      {label:'理解 VP 完成反馈',tools:[editor],maxTokens:2600,timeoutMs:35000,maxRetries:2})
    const feedback = raw?.find?.(c => c.function?.name === 'vp_feedback')
    const answer = JSON.parse(feedback?.function?.arguments || '{}')
    const ask = async question => {
      this.questions.set(id,{request:draft?.request || text,at:draft?.at || event.receivedAt || Date.now(),question,catalog,expires:Date.now()+600000})
      await bot.reply(event,question,false)
    }
    if (answer.action === 'none') { this.questions.delete(id); return false }
    if (answer.action === 'list') {
      this.questions.delete(id)
      const records = readVPHistory(bot.store,id)
      await bot.reply(event, records.length ? '你记下的 VP 有这些。\n' + records.map((c,i) => (i+1) + '. ' + c.title).join('\n') : '你还没记过打完的 VP。', false)
      return true
    }
    if (answer.action === 'clarify' && typeof answer.question === 'string' && answer.question.trim() && answer.question.length <= 220) {
      await ask(answer.question); return true
    }
    const input = [draft?.request,text].filter(Boolean).join('\n')
    const dateQuote = typeof answer.dateEvidence === 'string' ? answer.dateEvidence.trim() : ''
    const dateAt = text.includes(dateQuote) ? event.receivedAt : draft?.at
    const requestedDate = dateQuote && input.includes(dateQuote) ? userDate(dateQuote,new Date(dateAt || Date.now()))?.date : null
    const edits = []
    if (answer.action === 'edit' && Array.isArray(answer.items) && answer.items.length <= 30) {
      const links = answer.items.filter(item => item?.index == null && typeof item?.quote === 'string' && input.includes(item.quote.trim()))
        .map(item => contestURL(item.quote.trim())).filter(Boolean)
      const publicRecords = links.length ? await bot.webResearch?.resolveVPContestURLs?.(links) : null
      for (const item of answer.items) {
        let contest = Number.isInteger(item.index) ? catalog[item.index-1] : null
        if (!contest && item.index == null && typeof item.quote === 'string') {
          const quote = item.quote.trim()
          const url = contestURL(quote)
          const named = /(?:20\d{2}|第[一二三四五六七八九十\d]+届|round\s*#?\d+|(?:abc|arc|agc)\s*\d+)/iu.test(quote) && /[a-z\u4e00-\u9fff]/iu.test(quote)
          if (quote && quote.length <= 220 && input.includes(quote) && (url || named)) {
            const reported = publicRecords?.get(url) || {title:quote,...(url && {url})}
            const shared = catalog.filter(c => sameContest(c,reported))
            const listed = (requestedDate && shared.find(c => c.date === requestedDate)) ||
              shared.find(c => c.current) || shared.find(c => c.origin === 'history') || shared[0]
            contest = listed ? {...listed,...mergeContest(listed,reported)} : reported
          }
        }
        if (!contest || !['record','forget'].includes(item.change)) { edits.length=0; break }
        edits.push({contest,change:item.change})
      }
    }
    if (!edits.length) {
      await ask('你说的是哪一场 VP？发场次名称和年份，或者比赛链接就行。')
      return true
    }
    const parallel = catalog.filter(c => c.origin === 'vp' && c.current)
    const unclearChoice = /^(?:你(?:刚才?|刚刚)?推荐的)?(?:其中)?(?:这|那|有一)(?:个|场)(?:比赛|vp)?(?:我)?(?:之前|早就|已经|以前)?(?:打过|做过|打完|完成)(?:了)?[呀啊吧。！!\s]*$/iu.test(text.trim()) ||
      /^我(?:之前|早就|已经|以前)?(?:打过|做过|打完|完成)(?:了)?(?:这(?:些|几)(?:场|个)(?:比赛)?(?:里|中)?(?:的)?)?(?:其中|里面)(?:的)?一[场个](?:比赛|vp)?[呀啊吧。！!\s]*$/iu.test(text.trim())
    if (parallel.length > 1 && edits.length === 1 && edits[0].contest.origin === 'vp' && unclearChoice) {
      await ask('你指哪一场？' + parallel.slice(0,3).map(c => c.rank + '. ' + c.title).join('，'))
      return true
    }
    this.questions.delete(id)
    const updated = await bot.store.mutateUser(id,event.sender?.nickname,user => {
      let history = normalizeVPHistory(user.vpHistory)
      const changed = [], removed = [], missing = []
      for (const {contest,change} of edits) {
        if (change === 'record') {
          const index = history.findIndex(c => sameContest(c,contest))
          if (index === -1) history.push(contestRecord(contest))
          else history[index] = mergeContest(history[index],contest)
          changed.push(contest.title)
        } else {
          const found = history.some(c => sameContest(c,contest))
          history = history.filter(c => !sameContest(c,contest))
          if (found) removed.push(contest.title)
          else missing.push(contest.title)
        }
      }
      user.vpHistory=history
      return {changed,removed,missing}
    })
    const receipt = [updated.changed.length && '记下了，你打过' + [...new Set(updated.changed)].join('、') + '。',
      updated.removed.length && '已经从记录里移除' + [...new Set(updated.removed)].join('、') + '。',
      updated.missing.length && '记录里没有' + [...new Set(updated.missing)].join('、') + '。'].filter(Boolean).join('')
    const replacements = edits.filter(e => e.change === 'record' &&
      (requestedDate ? e.contest.origin === 'training' && requestedDate === e.contest.date && requestedDate >= today : e.contest.current)).map(e => e.contest)
    const justFinished = /(?:刚刚?|刚才|终于).{0,8}(?:做完|打完|完成|结束)/u.test(input) && !/换|再(?:来|选|推荐|找)/u.test(input)
    if (answer.replace !== true || !replacements.length || justFinished) {
      await bot.reply(event,receipt,false,false)
      return true
    }
    const pick = replacements[0]
    if (replacements.some(c => c.origin !== pick.origin || c.date !== pick.date || c.taskId !== pick.taskId)) {
      await bot.reply(event,'这些比赛已记下。你想换哪一天的 VP？',false)
      return true
    }
    if (pick.origin === 'vp') {
      await bot.reply(event,receipt,false,false)
      if (this.catalog(event).some(c => c.origin === 'vp' && c.current && sameContest(c,pick))) {
        await bot.handleAssistantCommand(event,'vp',pick.query || '')
      }
    } else {
      const current = bot.trainingPlans?.savedVPPlans?.(id).find(p => p.targetDate === pick.date && p.taskId === pick.taskId)
      if (!current || !extractVPChoices(current.text).some(c => replacements.some(r => sameContest(c,r)))) {
        await bot.reply(event,receipt + '\n\n' + (current?.text || '这项训练已经变更了。'),false,false)
        return true
      }
      const plan = bot.trainingPlans?.get(id,'training',pick.taskId) || (!pick.taskId && {
        userId:id, mode:'training', action:'preview', target:'沿用这一天已保存的 VP 安排和比赛条件。'
      })
      if (!plan) { await bot.reply(event,receipt + '这项训练已经变更了。',false,false); return true }
      let message
      try {
        message = await bot.trainingPlans.resolvePlan({...plan,refresh:true,requestText:'给这个日期换一场尚未完成的 VP。'},
          {targetDate:pick.date,date:today,excludeUrls:replacements.map(c => c.url).filter(Boolean)},{refresh:true})
      } catch (error) {
        bot.logger.warn('JiangysBot/Plan','替换已做 VP 失败 target='+pick.date+' error='+error.message)
        await bot.reply(event,receipt + '暂时没找到合适的新场次。',false,false)
        return true
      }
      bot.rememberTopic(event,{kind:'training',targetDate:pick.date,taskId:pick.taskId,question:text.trim().slice(0,120)})
      await bot.reply(event,receipt + '\n\n' + trainingMessageForDate(message,pick.date,today),false,false)
    }
    return true
  }
}
