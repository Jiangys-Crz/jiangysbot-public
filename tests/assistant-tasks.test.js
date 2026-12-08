import assert from 'node:assert/strict'
import test from 'node:test'
import { collectRecentHeadlines, collectWebInformation } from '../src/assistant-tasks.js'
import { JiangysBot } from '../src/bot.js'
import { chooseConversationTools, composeToolReply } from '../src/conversation-tools.js'
import { defaults } from '../src/config.js'
import { Store } from '../src/store.js'

const userId = 'AC0FAC0FAC0FAC0FAC0FAC0FAC0FAC0F'
const request = '我现在每周周一和周三下午想要进行一场ICPC区域赛或者CCPC的VP，其余时间每天安排算法刷题，请你在每天的9:00和前一天21:00提醒我的训练计划，每天都要。'
const toolCall = (name, args = {}) => ({ function: { name, arguments: JSON.stringify(args) } })

function fixture(route, interpretation) {
  const config = { value: structuredClone(defaults) }
  config.value.bot.privateAllowUsers = [userId]
  const store = { increment: async () => {}, addContext() {}, appendConversation: async () => {} }
  const saved = []
  const messages = []
  const slashCommands = []
  const seen = []
  const service = { list: () => [], async start(id, input) { saved.push({ id, input }); return { ...input } } }
  const bot = new JiangysBot(config, store, {}, { info(){}, warn(){}, error(){} }, {}, null, { webResearch: {}, trainingPlans: service })
  bot.ai = { async complete(modelMessages, options) {
    const payload = JSON.parse(modelMessages[1].content)
    seen.push(payload)
    if (options.tools) return route
    if (options.label === '理解自主计划') return JSON.stringify(interpretation)
    if (Array.isArray(payload.results)) return payload.results.join('\n')
    throw new Error('unexpected model request')
  } }
  bot.reply = async (event, text) => { messages.push(text) }
  bot.handleSlashCommand = async (event, text) => { slashCommands.push(text) }
  async function send(message, sender = userId) {
    await bot.handleEvent({ post_type: 'message', message_type: 'private', user_id: sender, qqOfficial: true, self_id: 'app', sender: {}, message })
  }
  return { send, saved, messages, slashCommands, seen, config, bot }
}

test('私聊泛问考试时使用待考范围，明确的全部、历史和日期仍然可查',async()=>{
  const f=fixture([toolCall('exam',{args:'全部'})])
  await f.send('我的考试信息')
  await f.send('学校给我排了哪几门考试来着？')
  await f.send('我的全部考试')
  await f.send('查看历史考试')
  assert.deepEqual(f.slashCommands,['/exam 待考','/exam 待考','/exam 全部','/exam 历史'])
  const dated=fixture([toolCall('exam',{args:'2026-12-01'})])
  await dated.send('2026年12月1日有什么考试')
  assert.deepEqual(dated.slashCommands,['/exam 2026-12-01'])
  const year = new Intl.DateTimeFormat('en',{year:'numeric',timeZone:'Asia/Shanghai'}).format(new Date())
  await f.send('查一下12月1日的全部考试')
  await f.send('12月8日有历史考试吗？')
  await f.send('12月1日至3日的全部考试')
  assert.deepEqual(f.slashCommands.slice(-3),['/exam '+year+'-12-01','/exam '+year+'-12-08','/exam '+year+'-12-01至'+year+'-12-03'])
})

test('已有 VP 时，“暂定”只确认暂停意愿，短答只作用于刚确认的任务', async () => {
  const {bot, messages} = fixture([toolCall('conversation')])
  const row = {id:'plan:training',kind:'plan',mode:'training',content:'周一、三 VP，其余日刷题',version:'1'}
  bot.personalTaskRows = () => [row]
  const calls = []
  bot.taskDialog.handle = async (event,call) => calls.push([event.user_id,call.operation,call.reference])
  const ask = text => bot.runConversationTools({message_type:'private',qqOfficial:true,user_id:userId},text)
  await ask('暂定vp训练计划')
  assert.match(messages.at(-1),/暂停.*VP/i)
  assert.doesNotMatch(messages.at(-1),/几点|哪天|哪套/)
  assert.deepEqual(calls, [])
  await ask('是的')
  assert.deepEqual(calls, [[userId,'pause','vp']])
  await ask('暂定VP训练计划')
  await ask('下午好')
  await ask('对')
  assert.equal(calls.length,1)
  await ask('暂定VP训练计划')
  row.version = '2'
  await ask('确认')
  assert.match(messages.at(-1),/变动/)
  assert.equal(calls.length,1)
  await ask('恢复 VP 提醒')
  assert.deepEqual(calls.at(-1),[userId,'resume','VP'])
})

test('私聊直接查 VP 按自己的完成记录筛选，保留查询上下文，只发核实的入口', async () => {
  const {bot,messages} = fixture([])
  const prior = {title:'2024 ICPC 南京', url:'https://qoj.ac/contest/40', aliasUrls:['https://codeforces.com/gym/100040']}
  bot.store.users = {[userId]:{vpHistory:[prior]}}
  const suggestion = {title:'ICPC 成都',url:'https://qoj.ac/contest/41',durationSeconds:18000,problemCount:13,editorialUrl:'https://qoj.ac/download.php?type=attachments&id=41'}
  let filter, query
  bot.webResearch.discoverContests = async (term,options) => { query=term; filter=options; return [suggestion] }
  const event = {message_type:'private',qqOfficial:true,user_id:userId,sender:{}}
  assert.equal(await bot.handleAssistantCommand(event,'vp','QOJ ICPC'),true)
  assert.equal(query,'QOJ ICPC')
  assert.equal(filter.platform,'qoj')
  assert.deepEqual(filter.excludeUrls,[prior.url,...prior.aliasUrls])
  assert.deepEqual(filter.excludeTitles,[prior.title])
  assert.match(messages[0],/300 分钟，13 题，附官方题解/)
  assert.ok(messages[0].endsWith(suggestion.url))
  assert.equal(bot.followUpTopic(event).contests[0].url,suggestion.url)
  assert.deepEqual(bot.store.users[userId].vpHistory,[prior])
})

test('询问明天安排时报告计划校验失败；重排失败只回到本任务同一天的旧版', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-02T10:00:00+08:00'))
  const interpretation = { action: 'preview', mode: 'training', dayOffset: 1 }
  const { bot, send, messages } = fixture([toolCall('plan')], interpretation)
  const taskId = '26b2f6d3-1901-4340-9ed7-350ebe66eb4c'
  bot.trainingPlans.list = () => [{ userId, mode: 'training', target: '平时刷题', taskId, time: '09:00' }]
  const attempts = []
  let saved = null, failure = '训练安排的相对日期尚未核对'
  bot.trainingPlans.resolvePlan = async (plan, context, options) => {
    assert.equal(plan.userId, userId)
    assert.equal(plan.taskId, taskId)
    assert.equal(context.targetDate, '2026-12-03')
    attempts.push(options)
    if (options.existingOnly) return saved
    throw Error(failure)
  }
  await send('明天干什么')
  assert.deepEqual(attempts, [{refresh: false, detailed: false}])
  assert.match(messages[0], /12月3日.*日期/)
  assert.doesNotMatch(messages[0], /网络|已保存/)
  Object.assign(interpretation, { refresh: true, refreshEvidence: '重新安排' })
  saved = '2026-12-03 周四，做昨天存下的树形 DP 题。'
  failure = '当前无法读取计划所需的资料，稍后将重新尝试。'
  await send('帮我重新安排明天的训练')
  assert.deepEqual(attempts.slice(1), [{refresh: true, detailed: false}, {existingOnly: true, detailed: false}])
  assert.match(messages[1], /资料.*已保存.*明天（12月3日，周四）.*树形 DP/s)
  saved = null
  await send('帮我重新安排明天的训练')
  assert.match(messages[2], /12月3日.*资料/)
  assert.doesNotMatch(messages[2], /已保存|树形 DP|网络/)
})

test('官方 QQ 收到包含提醒的复杂训练委托时，完整交给计划系统并只保存一次', async () => {
  // A model can rightfully see a reminder verb first. Its normalized reminder
  // arguments lose context, so the planner must be given the original message.
  const {send, saved, slashCommands, seen, messages} = fixture([toolCall('remind', { args: '每周一、三9点训练' })], {
    action:'save', mode:'training', cadence:'daily', summary:'周一、三下午参加区域赛，其他日刷题',
    slots:[{time:'09:00',dayOffset:0,evidence:'9:00'}, {time:'21:00',dayOffset:1,evidence:'前一天21:00'}],
  })
  await send(request)
  assert.equal(seen[1].message, request)
  assert.equal(saved.length, 1)
  assert.equal(saved[0].id, userId)
  assert.equal(saved[0].input.target, request)
  assert.deepEqual(saved[0].input.slots, [{time:'09:00',dayOffset:0}, {time:'21:00',dayOffset:1}])
  assert.deepEqual(slashCommands, [])
  assert.match(messages.join('\n'), /09:00/)
  assert.match(messages.join('\n'), /21:00/)
})

test('普通提醒继续使用原处理器，未授权的个人计划不能保存', async t => {
  t.mock.method(Date,'now',()=>Date.parse('2026-12-01T10:00:00+08:00'))
  const reminder = fixture([toolCall('remind', {args:'明天9点交作业'})], {action:'none'})
  await reminder.send('请在明天早上九点提醒我交作业')
  assert.deepEqual(reminder.saved, [])
  assert.equal(reminder.slashCommands.length, 1)
  assert.match(reminder.slashCommands[0], /^\/remind \d{4}-\d{2}-\d{2} 09:00 交作业$/)

  const blocked = fixture([toolCall('plan')], {})
  await blocked.send(request, 'ABABABABABABABABABABABABABABABAB')
  assert.deepEqual(blocked.saved, [])
  assert.deepEqual(blocked.slashCommands, [])
  assert.ok(blocked.messages.includes(blocked.config.value.bot.privateNoPermissionText))
})

test('工具和参数受到群聊、管理员及已注册操作约束，澄清不触发写入', async () => {
  const context = { privateChat:true, admin:false }
  assert.deepEqual(await chooseConversationTools({complete: async () => [toolCall('plan', {args: '模型自己的转述'})]}, request, context), [{name: 'plan', args: ''}])
  for (const [choice, scope] of [
    [toolCall('broadcast',{args:'这是广播'}),context],
    [toolCall('plan'),{privateChat:false,admin:false}],
    [toolCall('exec', {args:'whoami'}),context],
    [toolCall('clear', {args:'other user'}),context],
    [toolCall('remind',{args:99}),context],
  ]) {
    await assert.rejects(chooseConversationTools({complete:async()=>[choice]},request,scope), /无效/)
  }
  const question = await chooseConversationTools({complete:async()=>[toolCall('remind',{args:'明天办事'}),toolCall('clarify',{args:'几点提醒？'})]},request,context)
  assert.deepEqual(question,[{name:'clarify',args:'几点提醒？'}])
})

test('工具回复采用模型整理，并且只带回工具核实的链接', async () => {
  const source = 'https://codeforces.com/gym/106799'
  const original = ['推荐成都区域赛\n' + source]
  const summarized = await composeToolReply({complete:async()=>'可以尝试成都区域赛。'}, '找一场 VP',original)
  assert.equal(summarized, '可以尝试成都区域赛。\n' + source)
  const invented = await composeToolReply({complete:async()=>'假链接 https://fake.example/foo'}, '找一场 VP', original)
  assert.equal(invented, original[0])
})

test('规划正在等确认时，收到只是应答，好的可以承接上一问',async()=>{
  const question='你想让我先排报告大纲吗？'
  const route=[toolCall('plan')]
  const interpretation={action:'clarify',question}
  const {bot,send,seen}=fixture(route,interpretation)
  bot.chat=async()=>{}
  const previews=[]
  bot.trainingPlans.resolvePlan=async plan=>{previews.push(plan.target);return '先写报告大纲。'}
  await send('帮我规划一下课程报告')
  const count=seen.length
  await send('收到，谢谢')
  assert.equal(seen.length,count)
  assert.equal(bot.trainingQuestions.get(userId).question,question)
  route[0]=toolCall('plan',{continuation:true})
  Object.assign(interpretation,{action:'preview',mode:'general'})
  await send('好的')
  assert.deepEqual(previews,['帮我规划一下课程报告\n好的'])
})

test('规划追问把实际问句交给路由和解释器，承接短答，新计划独立处理', async () => {
  const initial = '帮我规划一下课程报告'
  const question = '你想先安排报告结构，还是写作时间？'
  const route = [toolCall('plan')]
  const interpretation = {action:'clarify',question}
  const {bot,send,seen,messages} = fixture(route,interpretation)
  const previews = []
  bot.trainingPlans.resolvePlan = async plan => {previews.push(plan.target); return '先写报告大纲。'}

  await send(initial)
  assert.equal(messages.at(-1),question)
  route[0] = toolCall('plan',{continuation:true})
  Object.assign(interpretation,{action:'preview',mode:'general'})
  await send('前者')
  const [routing,planning] = seen.slice(-2)
  assert.deepEqual(routing.pendingPlan,{request:initial,question})
  assert.equal(planning.pending,initial)
  assert.equal(planning.pendingQuestion,question)
  assert.deepEqual(previews,[initial+'\n前者'])
  assert.equal(bot.trainingQuestions.size,0)

  route[0] = toolCall('plan')
  interpretation.action = 'clarify'
  await send(initial)
  interpretation.action = 'preview'
  const next = '另一个事情，帮我安排明天的跑步'
  await send(next)
  assert.equal(seen.at(-1).pendingQuestion,undefined)
  assert.equal(seen.at(-1).pending,'')
  assert.equal(previews.at(-1),next)
  assert.equal(bot.trainingQuestions.size,0)
})

test('私聊保存 VP 偏好后可在用户资料中重新加载，并使未来训练快照失效', async () => {
  const value = 'VP 是下午的五小时 ICPC 区域赛、CCPC 国赛或线下省赛。'
  const config = {value: structuredClone(defaults)}
  const store = new Store(config, {info(){}})
  store.saveUsers = async () => {}
  const invalidated = []
  const bot = new JiangysBot(config, store, {}, {info(){}}, {}, null, {
    trainingPlans:{invalidate:async (...args) => invalidated.push(args)},
  })
  const replies = []
  bot.reply = async (_, text) => replies.push(text)
  const [call] = await chooseConversationTools({complete: async () => [toolCall('preference',{operation:'save',topic:'VP',value})]}, value, {privateChat:true})
  await bot.handlePreference({message_type:'private',user_id:userId,sender:{}}, call)
  assert.deepEqual(invalidated,[[userId, 'training']])
  assert.equal(store.normalizeUser(store.users[userId]).assistantPreferences.vp,value)
  assert.ok(replies[0].includes(value))
  assert.deepEqual(store.normalizeUser({userId}).assistantPreferences,{})
  await assert.rejects(chooseConversationTools({complete: async () => [toolCall('preference',{operation:'save',topic:'__proto__',value})]},value,{privateChat:true}),/无效/)
})

test('按主题取新闻，联网检索遵守服务设置，资料摘要保留来源序号', async () => {
  const config = { value: structuredClone(defaults) }
  config.value.ai.apiKey = 'mock'
  const results = [{title:'比赛报道',url:'https://news.example/story',source:'新闻源',snippet:'比赛结束。'}]
  let topic
  const web = { async recentHeadlines({query}) {topic=query; return results} }
  const response = await collectRecentHeadlines(config,{complete:async()=>'比赛刚结束 [1]。 [9]'},web,'国际')
  assert.equal(topic,'国际')
  assert.equal(response.summary,'比赛刚结束 [1]。 ')
  assert.deepEqual(response.results,results)
  config.value.webResearch.enabled = false
  await assert.rejects(collectWebInformation(config,{},web,'资料'), /尚未开启/)
})

test('自然对话分别取得 GitHub 热门项目和专题新闻，仓库用法仍查普通网页', async () => {
  const {bot, config, send, messages} = fixture([])
  config.value.ai.apiKey = 'mock'
  let calls
  const topics = [], news = [], pages = []
  const repo = {title:'sample/tools',url:'https://github.com/sample/tools',snippet:'开源开发工具',method:'trending',sourceUrl:'https://github.com/trending?since=daily'}
  bot.webResearch = {
    async githubProjects(options) { topics.push(options); return [repo] },
    async recentHeadlines({query}) { news.push(query); return [{title:'AI 报道',url:'https://news.example.org/ai',snippet:'新一期报道'}] },
    async search(query) { pages.push(query); return [{title:'使用文档',url:'https://docs.example.org/guide',snippet:'安装办法'}] },
  }
  bot.ai.complete = async (messages, options) => {
    if (options.tools) return calls
    const input = JSON.parse(messages[1].content)
    if (options.label === '判断是否补充联网检索') return '{"sources":[1]}'
    assert.equal(options.label, '整理网页搜索结果')
    return input.sources[0].snippet + ' [1]'
  }
  calls = [toolCall('headlines', {args:''})]
  await send('GitHub热门')
  assert.equal(topics[0].period, 'daily')
  assert.ok(!topics[0].language)
  assert.ok(messages.at(-1).includes(repo.url))
  assert.ok(messages.at(-1).includes(repo.sourceUrl))
  calls = [toolCall('headlines', {args:'AI 新闻'}),toolCall('research', {args:'本周 GitHub 热门 Python 项目'})]
  await send('想看 AI 新闻，还有本周 GitHub 热门 Python 项目')
  assert.equal(topics.length, 2)
  assert.equal(topics.at(-1).period, 'weekly')
  assert.equal(topics.at(-1).language, 'python')
  assert.deepEqual(news, ['AI 新闻'])
  assert.ok(messages.at(-2).includes('https://news.example.org/ai'))
  assert.ok(messages.at(-1).includes(repo.url))
  calls = [toolCall('research', {args:'GitHub sample/tools 安装'})]
  await send('GitHub 上的 sample/tools 怎么安装？')
  assert.equal(topics.length, 2)
  assert.equal(pages.length, 1)
  assert.ok(messages.at(-1).includes('https://docs.example.org/guide'))
})

test('Agent 根据缺少的事实自行换词补查，读原文后按实际给用户的来源重新编号', async () => {
  const config = {value:structuredClone(defaults)}
  config.value.ai.apiKey = 'test'
  const school = {title:'访客指南',url:'https://library.example.org/visit',snippet:'见分馆公告'}
  const hours = {title:'东馆开放公告',url:'https://library.example.org/east',snippet:'本学期安排'}
  const queries = [], reads = []
  const question = '周六我下午四点下课，东馆还开门吗？'
  const web = {
    async search(q) {
      queries.push(q)
      return queries.length === 1 ? [school] : [school,hours]
    },
    async pageEvidence(url) {
      reads.push(url)
      return {excerpt:url === hours.url ? '东馆周六开放至18:00。' : '各分馆自行公布周末时段。'}
    },
  }
  const ai = {async complete(messages,options) {
    const input = JSON.parse(messages[1].content)
    if (options.label === '判断是否补充联网检索') {
      assert.doesNotMatch(messages[1].content,/下课/)
      return JSON.stringify(input.sources.length === 1 ? {search:'东馆 周六 分馆开放公告'} : {sources:[2]})
    }
    assert.equal(input.question,question)
    assert.deepEqual(input.sources.map(s => [s.index,s.title,s.excerpt]),[[1,'东馆开放公告','东馆周六开放至18:00。']])
    return '下午四点下课还能去，周六开到 18:00。[1]'
  }}
  const answer = await collectWebInformation(config,ai,web,'东馆 周六几点闭馆',{question,limit:2})
  assert.deepEqual(queries,['东馆 周六几点闭馆','东馆 周六 分馆开放公告'])
  assert.deepEqual(reads,[school.url,hours.url])
  assert.deepEqual(answer.results,[hours])
  assert.match(answer.summary,/18:00。\[1\]/)
})

test('首次没有结果仍可补查，重复检索词不会循环', async () => {
  const config = {value:structuredClone(defaults)}
  config.value.ai.apiKey = 'test'
  const hits = [], wanted = [{title:'展馆通告',url:'https://museum.example.org/news'}]
  const ai = {async complete(_,options) {
    return options.label === '判断是否补充联网检索' ? '{"search":"展览通告 周末","sources":[1]}' : '本周末安排见通告。[1]'
  }}
  const result = await collectWebInformation(config,ai,{async search(q) {
    hits.push(q)
    return hits.length === 1 ? [] : wanted
  }},'新展周末还开放吗')
  assert.deepEqual(hits,['新展周末还开放吗','展览通告 周末'])
  assert.deepEqual(result.results,wanted)
})

test('公开搜索只能外发本句和本会话已有的公开关键词，私有任务不会被路由器带出',async()=>{
  const {groundedWebQuery}=await import('../src/assistant-tasks.js')
  assert.equal(groundedWebQuery('今日学校新闻 私人课表 账号','搜今日学校新闻'),'搜今日学校新闻')
  assert.equal(groundedWebQuery('熊猫基地 开放时间','开放时间呢','熊猫基地'),'熊猫基地 开放时间')
  const ai={complete:async () => [toolCall('research',{args:'详述第一篇文章',sourceIndex:1})]}
  const lastQuery={kind:'research',sources:[{title:'第一篇文章',url:'https://public.example.org/first'}]}
  assert.equal((await chooseConversationTools(ai,'第一篇具体怎么说？',{privateChat:false,lastQuery}))[0].sourceIndex,1)
  await assert.rejects(chooseConversationTools(ai,'第一篇具体怎么说？',{privateChat:false}),/来源序号无效/)
})

test('展开用户指名的来源，以本会话列出的编号为准，超出列表先追问', async () => {
  const sources = ['周一公告','周二公告','周三公告'].map((title, index) => ({title, url:'https://example.org/' + index}))
  const context = {privateChat:true, lastQuery:{kind:'research',query:'开放安排',sources}}
  for (const suggested of [{}, {sourceIndex:1}]) {
    const ai = {complete: async () => [toolCall('research',{args:'开放安排',...suggested})]}
    const [actual] = await chooseConversationTools(ai,'第二个出处的原文怎么说？',context)
    assert.equal(actual.sourceIndex,2)
    const [missing] = await chooseConversationTools(ai,'第4个来源说的是什么？',context)
    assert.equal(missing.name,'clarify')
    assert.match(missing.args,/3 个来源/)
  }
  // A citation number in user-provided material is not an earlier list in a new chat.
  const current = await chooseConversationTools({complete:async()=>[toolCall('research',{args:'材料的第二个出处'})]},
    '材料的第二个出处是什么？',{privateChat:true})
  assert.equal(current[0].sourceIndex,undefined)
})

test('读取原文用于回答，来源屏蔽访问时明确标记并保留先前链接',async()=>{
  const config={value:structuredClone(defaults)}
  config.value.ai.apiKey='test'
  const rows=[{title:'页面',url:'https://www.example.org/open',snippet:'原有摘要'}]
  const web={search:async()=>rows,pageEvidence:async()=>({excerpt:'学校图书馆将在星期五开放。'})}
  const ai={complete:async messages=>{
    assert.match(messages[1].content,/学校图书馆将在星期五开放/)
    return '图书馆星期五开放。[1]'
  }}
  const answer=await collectWebInformation(config,ai,web,'学校图书馆开放时间')
  assert.match(answer.summary,/星期五/)
  web.pageEvidence=async()=>{throw new Error('upstream failed')}
  const again=await collectWebInformation(config,ai,web,'第二篇说了什么？',{sourceUrl:rows[0].url,previousSource:rows[0]})
  assert.deepEqual(again.results,rows)
  assert.match(again.summary,/无法读取.*原有摘要/)
})

test('一个问题引用两个原文时分别读取，出处与摘录按用户给的顺序保留',async()=>{
  const config = {value:structuredClone(defaults)}
  const urls = ['https://library.example.org/east','https://library.example.org/west']
  const web = {async pageEvidence(url) {
    return {url,title:'开放安排',excerpt:url === urls[0] ? '东馆周一闭馆。' : '西馆周三闭馆。'}
  }}
  const output = await collectWebInformation(config,{},web,'这两个馆的闭馆日有什么区别？'+urls.join('、'),{includeExcerpts:true})
  assert.deepEqual(output.results.map(row => [row.url,row.excerpt]),[[urls[0],'东馆周一闭馆。'],[urls[1],'西馆周三闭馆。']])
})

test('官方 QQ 普通问候和困惑回到聊天，带实际要求仍调用工具；计划解释器拒绝后不产生定时追问',async()=>{
  const config={value:structuredClone(defaults)}
  config.value.bot.privateAllowUsers=[userId]
  const history=[{role:'assistant',content:'你希望我现在给出安排，还是在指定时间重新准备并发送？'}]
  const store={increment:async()=>{},getContext:()=>history,addContext(){},appendConversation:async()=>{},remember:async()=>{}}
  const plan={userId,mode:'training',target:'周三训练',time:'09:00',slots:[{time:'09:00',dayOffset:0}]}
  const bot=new JiangysBot(config,store,{}, {info(){},warn(){},error(e){throw Error(e)}},{},null,{trainingPlans:{list:()=>[plan]}})
  const chat=[],commands=[],receipts=[],model=[]
  let choice
  bot.ai={async complete(messages,options){
    model.push(options.label)
    if (options.tools) return [toolCall(choice,choice==='course'?{args:'明天'}:choice==='clarify'?{topic:'plan',args:'你想定时吗？'}:{})]
    if (options.label==='理解自主计划') return '{"action":"none"}'
    throw Error('unexpected '+options.label)
  }}
  bot.runFavorabilityLayer=async()=>{}
  bot.chat=async(_,message,_over,options)=>chat.push([message,options.socialTurn])
  bot.reply=async(_,text)=>receipts.push(text)
  bot.handleSlashCommand=async(_,command)=>commands.push(command)
  const send=message=>bot.handleEvent({post_type:'message',qqOfficial:true,message_type:'private',user_id:userId,self_id:'app',sender:{},message})
  choice='plan' // Even an over-eager router cannot schedule an isolated greeting.
  await send('下午好')
  await send('什么？')
  await send('好的')
  await send('收到，谢谢')
  assert.deepEqual(model,[])
  assert.deepEqual(chat,[['下午好','greeting'],['什么？','reaction'],['好的','acknowledgement'],['收到，谢谢','acknowledgement']])
  await send('我今天刚吃完饭，心情好多了')
  assert.deepEqual(model,['自然对话工具选择','理解自主计划'])
  assert.equal(chat.at(-1)[0],'我今天刚吃完饭，心情好多了')
  assert.deepEqual(receipts,[])
  assert.equal(bot.trainingQuestions.size,0)
  choice='clarify'
  await send('这里风有点大，跟你聊两句')
  assert.equal(chat.at(-1)[0],'这里风有点大，跟你聊两句')
  assert.equal(bot.trainingQuestions.size,0)
  assert.deepEqual(receipts,[])
  choice='course'
  await send('下午好，帮我看下明天上什么课')
  assert.deepEqual(commands,['/course 明天'])
})

test('问候不消费真实待补的提醒，下一条早上八点仍承接原对话',async t=>{
  t.mock.method(Date,'now',()=>Date.parse('2026-12-03T08:30:00+08:00'))
  const config={value:structuredClone(defaults)}
  config.value.bot.privateAllowUsers=[userId]
  const bot=new JiangysBot(config,{}, {},{info(){},warn(){}},{},null,{trainingPlans:{list:()=>[]}})
  const id={message_type:'private',qqOfficial:true,user_id:userId,sender:{}}
  const original={topic:'remind',text:'明天提醒我带借书证',turns:[{text:'明天提醒我带借书证',at:Date.now()}],expires:Date.now()+600000}
  bot.reminderQuestions.set(userId,original)
  assert.equal(await bot.runConversationTools({...id},'早上好'),false)
  assert.equal(bot.reminderQuestions.get(userId),original)
  let saved
  bot.ai={async complete(_,opts){
    if (opts.tools) return [toolCall('remind',{args:'明天08:00带借书证',continuation:true})]
    return '{"action":"none"}'
  }}
  bot.handleSlashCommand=async(event)=>{saved=event.naturalReminderParsed}
  await bot.runConversationTools({...id},'早上八点')
  assert.equal(saved.content,'带借书证')
  assert.equal(+saved.dueAt,Date.parse('2026-12-04T08:00:00+08:00'))
})

test('私聊直接问任课老师走有效课表，后续教室承接同一门课并重新核对权限', async () => {
  const f=fixture([])
  delete f.bot.reply
  f.config.value.courses.enabled=true
  f.config.value.courses.allowedUsers=[userId]
  f.config.value.humanDelay.enabled=false
  f.bot.onebot.sendEvent=async (_event,body) => f.messages.push(body)
  let count=0
  f.bot.courses.store={query(api) {
    assert.equal(api,'AllCourse')
    count++
    return {courses:[{course_name:'概率论与数理统计',date:'2026-12-09',teacher_name:'李老师',room_name:'B302'}]}
  }}
  f.bot.ai.complete=async(messages,options)=>{
    const data=JSON.parse(messages[1].content)
    if (!options.tools) return data.results.join('\n')
    const detail=data.message.includes('老师') ? 'teacher' : 'room'
    return [toolCall('course',detail==='teacher' ? {detail,courseName:'概率论'} : {detail})]
  }
  await f.send('概率论老师是谁')
  await f.send('那这门课在哪里上？')
  assert.deepEqual(f.messages,['概率论与数理统计的任课教师：李老师。','概率论与数理统计的上课地点：B302。'])
  assert.equal(count,2)
  f.config.value.courses.allowedUsers=[]
  await f.send('那这门课在哪里上？')
  assert.equal(count,2)
  assert.equal(f.messages.at(-1),f.config.value.courses.noPermissionText)
})


test('教师查询有两个匹配时可直接回课名；另问明天的课表走日期查询', async () => {
  const f=fixture([])
  delete f.bot.reply
  f.config.value.courses.enabled=true
  f.config.value.courses.allowedUsers=[userId]
  f.config.value.humanDelay.enabled=false
  f.bot.onebot.sendEvent=async (_event,body) => f.messages.push(body)
  f.bot.courses.store={query:()=>({courses:[
    {course_name:'设计原理',date:'2026-12-09',teacher_name:'王老师'},
    {course_name:'设计实验',date:'2026-12-10',teacher_name:'赵老师'},
  ]})}
  f.bot.ai.complete=async(messages,options)=>{
    const data=JSON.parse(messages[1].content)
    if (!options.tools) return data.results.join('\n')
    if (data.message==='明天什么课') return [toolCall('course',{args:'明天'})]
    return data.message.includes('老师') ? [toolCall('course',{courseName:'设计',detail:'teacher'})] : [toolCall('conversation')]
  }
  await f.send('设计老师是谁')
  assert.match(f.messages.at(-1),/设计原理、设计实验/)
  await f.send('设计实验')
  assert.equal(f.messages.at(-1),'设计实验的任课教师：赵老师。')
  await f.send('设计老师是谁')
  await f.send('第一个')
  assert.equal(f.messages.at(-1),'设计原理的任课教师：王老师。')
  await f.send('设计老师是谁')
  await f.send('明天什么课')
  assert.deepEqual(f.slashCommands,['/course 明天'])
})
