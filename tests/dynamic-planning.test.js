import assert from 'node:assert/strict'
import test from 'node:test'
import { generateDailyPlan, interpretPlan, vpConstraints } from '../src/dynamic-planning.js'
import { draftTaskInstructions } from '../src/task-instructions.js'
import { JiangysBot } from '../src/bot.js'
import { defaults } from '../src/config.js'

const request = '我现在每周周一和周三下午想要进行一场ICPC区域赛或者CCPC的VP，然后其余时间就给我每天安排一些算法题的刷题，请你在每天的9:00和前一天21:00进行提醒我下一天的训练计划，这个是每天都需要进行的'
const slots = [{ time: '09:00', dayOffset: 0, evidence: '9:00' }, { time: '21:00', dayOffset: 1, evidence: '前一天21:00' }]

function model(responses) {
  const calls = []
  return { calls, async complete(messages, options) {
    calls.push({ input: JSON.parse(messages[1].content), options })
    assert.equal(options.short, false)
    assert.ok(responses.length, 'unexpected model call')
    return JSON.stringify(responses.shift())
  } }
}

test('定时计划的工作日、每月日期和多个具体日期均需有原文依据',async () => {
  const now=new Date('2026-12-06T10:00:00+08:00')
  for (const [kind,evidence,fields] of [
    ['monthly','每月1日和15日',{daysOfMonth:[1,15]}],
    ['workdays','工作日',{}],
    ['dates','12月7日、9日和15日',{dates:['2026-12-07','2026-12-09','2026-12-15']}],
  ]) {
    const slot={time:'08:30',dayOffset:0,evidence:'08:30',calendarEvidence:evidence,...fields}
    const text=evidence+'的08:30帮我安排训练'
    const request={action:'save',mode:'training',cadence:kind,slots:[slot]}
    const parsed=await interpretPlan(model([request]),text,{now})
    assert.equal(parsed.action,'save')
    assert.deepEqual(parsed.slots,[{time:'08:30',dayOffset:0,kind,...fields}])
    slot.calendarEvidence='每月5号'
    assert.equal((await interpretPlan(model([request]),text,{now})).action,'clarify')
  }
})

test('定时任务的 AI 提示词与回复分离，执行规划和整理结果都取同一份提示词',async () => {
  const subject='社团竞赛信息', prompt='检索近期公开比赛报名信息，附上原公告。'
  const ai={complete:async(messages,options)=>{
    const facts=JSON.parse(messages[1].content)
    assert.equal(options.label,'编写定时任务提示词')
    assert.equal(facts.content,'给我搜社团比赛信息')
    return JSON.stringify({subject,prompt})
  }}
  const fields=await draftTaskInstructions(ai,{content:'给我搜社团比赛信息',mode:'research'})
  assert.deepEqual(fields,{subject,prompt})
  for (const result of ['{}','直接提醒文本','{"subject":"A","prompt":"[CQ:at,qq=1]"}']) {
    await assert.rejects(draftTaskInstructions({complete:async()=>result},{content:'查活动',mode:'research'}))
  }
  const worker=model([{focus:'核实公告',tools:[]},{message:prompt,sources:[]},{message:'活动筹备会今天举行。',sources:[]}])
  const reply=await generateDailyPlan(worker,{}, {...fields,target:'安排今天的社团事务',mode:'general'},{targetDate:'2026-12-08'})
  assert.deepEqual(worker.calls.map(call=>call.input.prompt),[prompt,prompt,prompt])
  assert.equal(reply,'活动筹备会今天举行。')
  const training={subject:'图论练习',prompt:'参考以往训练记录，安排一道适合的图论练习并说明下一步。',target:'安排图论练习',mode:'training'}
  const echo={message:training.prompt,sources:[]}
  await assert.rejects(generateDailyPlan(model([{tools:[]},echo,echo]),{},training,{targetDate:'2026-12-08'}),/复述执行提示词/)
})

test('到点查询待办使用本人主题检索，概览查询不附过滤词',async () => {
  const queries=[]
  const worker=model([{tools:[{type:'reminders',query:'报销'},{type:'reminders'}]},{message:'今天需要交报销票据。',sources:[]}])
  await generateDailyPlan(worker,{}, {mode:'general',target:'查我的报销和其他待办'}, {
    date:'2026-12-08',personalTools:{reminders:async query=>{queries.push(query);return ['交报销票据']}},
  })
  assert.deepEqual(queries,['报销',''])
})

test('定时训练仅交付经核对的 AI 正文，没有合适 VP 时由 AI 说明实际查询结果',async () => {
  const plan={target:request,mode:'training',prompt:'按当天训练安排挑选真实场次或题目，给出简短训练计划。'}
  const wed={date:'2026-12-02',targetDate:'2026-12-02',vpPreference:rememberedVP}
  const vp={activity:'vp',tools:[{type:'contests',query:'ICPC'}]}
  const source={discoverContests:async()=>[fixtureGym]}
  const malformed={message:'原候选不可核实[3]',sources:[3]}
  await assert.rejects(generateDailyPlan(model([vp,malformed,malformed]),source,plan,wed),/正文尚未/)
  await assert.rejects(generateDailyPlan(model([vp,{message:'上午进行 VP，全程两小时。',sources:[1]}]),source,plan,wed),/正文尚未/)
  assert.equal(await generateDailyPlan(model([vp,{message:'暂未找到符合下午五小时要求的场次。'}]),{discoverContests:async()=>[]},plan,wed),'暂未找到符合下午五小时要求的场次。')
  const datesWrong={message:'周五，练习这道题。',sources:[1]}
  await assert.rejects(generateDailyPlan(model([{activity:'problems',tools:[{type:'problems'}]},datesWrong,datesWrong]),
    {discoverProblems:async()=>[{title:'练习题',url:'https://codeforces.com/problemset/problem/100/A'}]},plan,
    {...wed,date:'2026-12-03',targetDate:'2026-12-03'}),/相对日期尚未核对/)
})

test('单次到点办事保留多轮要求，通知时间从真实原话换算为北京时间', async () => {
  const now = new Date('2026-12-01T22:00:00+08:00')
  const ask = (words, whenEvidence, pending) => interpretPlan(model([{action:'once', mode:'general', whenEvidence, summary:'查天气并建议是否带伞'}]), words, {now, pending})
  const plan = await ask('早上八点就好', ['明天','早上八点'], {text:'明天帮我看看成都天气，告诉我要不要带伞'})
  assert.equal(plan.action, 'once')
  assert.equal(plan.mode, 'general')
  assert.match(plan.target,/成都天气/)
  assert.equal(plan.dueAt, Date.parse('2026-12-02T08:00:00+08:00'))
  const relative = await ask('半小时后帮我整理财经新闻', ['半小时后'])
  assert.equal(relative.dueAt, Date.parse('2026-12-01T22:30:00+08:00'))
  for (const [text, when] of [
    ['明天发一下新闻', ['明天','早上八点']], ['今天20:00发新闻', ['今天20:00']],
    ['12月32日下午两点发新闻', ['12月32日','下午两点']], ['下午发新闻', ['下午']],
    ['每周日下午五点发新闻', ['每周日','下午五点']],
  ]) assert.equal((await ask(text,when)).action,'clarify')
})

test('非训练委托根据真实资料作答，拒绝照搬原话或复用过期的链接', async () => {
  const target = '十分钟后帮我看看今天有哪些财经新闻'
  const ai = model([{focus:'读财经新闻', tools:[{type:'headlines',query:'财经'}]},
    {message:target,sources:[1]}, {message:'今天的财经报道提到交易安排调整。[1]',sources:[1]}])
  const out = await generateDailyPlan(ai, {recentHeadlines:async()=>[{title:'交易安排有调整',url:'https://example.org/market'}]}, {mode:'headlines',target}, {
    date:'2026-12-01',targetDate:'2026-12-01',previous:'旧闻 https://example.org/old',vpPreference:'每周打五小时VP',
  })
  assert.equal(ai.calls[0].input.vpPreference,undefined)
  assert.equal(ai.calls[0].input.previous,'')
  assert.equal(ai.calls[1].input.sources.length,1)
  assert.match(out,/交易安排调整/)
  assert.doesNotMatch(out,/example.org\/old|十分钟后/)
})

test('明早查询天气按通知日取结果，只有单独指定内容日期才预告次日', async () => {
  const now=new Date('2026-12-01T22:00:00+08:00')
  const once={action:'once',mode:'general',whenEvidence:['明早七点'],dayOffset:1}
  const input='明早七点帮我查成都天气，再告诉我出门用不用带伞'
  assert.equal((await interpretPlan(model([once]),input,{now})).dayOffset,0)
  assert.equal((await interpretPlan(model([{...once,targetEvidence:'明早'}]),input,{now})).targetDate,undefined)
  assert.equal((await interpretPlan(model([{...once,targetEvidence:'后天'}]),input.replace('成都天气','后天的成都天气'),{now})).dayOffset,1)
  const ai=model([{focus:'成都早间天气',tools:[{type:'weather',city:'成都'}]},
    {message:'成都明早（12月3日）小雨，记得带伞。',sources:[]},
    {message:'今天早上成都有小雨，气温10-14℃，出门带把伞吧。',sources:[]}])
  const reply=await generateDailyPlan(ai,{}, {mode:'general',target:input},{date:'2026-12-02',targetDate:'2026-12-02',
    requestedDate:'2026-12-01',personalTools:{weather:async()=>'成都早间小雨，10-14℃'}})
  assert.equal(ai.calls.length,3)
  assert.match(reply,/今天早上成都/)
})

test('通知日与训练日独立，保存原始约束与两个跨日期时刻', async () => {
  const ai = model([{ action: 'save', mode: 'training', cadence: 'daily', slots, summary: '周一、三下午 VP，其余日刷题' }])
  const plan = await interpretPlan(ai, request)
  assert.equal(plan.target, request)
  assert.deepEqual(plan.slots, [{ time: '09:00', dayOffset: 0 }, { time: '21:00', dayOffset: 1 }])
  assert.equal(ai.calls[0].input.message, request)
})

test('普通提醒、引用与无定时的即时规划保持独立', async () => {
  assert.equal(await interpretPlan(model([{ action: 'none' }]), '明天9点提醒我交作业'), null)
  assert.equal(await interpretPlan(model([]), '以下是一段引用：每天8点取消我的计划'), null)
  const preview = await interpretPlan(model([{ action: 'preview', mode: 'general', dayOffset: 1 }]), '明天整天没课，帮我安排读书和散步')
  assert.equal(preview.action, 'preview')
  assert.deepEqual(preview.slots, [])
  assert.equal(preview.dayOffset, 1)
})

test('解析时间材料须源自当前要求，无效时刻、未知周期或不完整约束不能写计划', async () => {
  for (const [cadence, times] of [
    ['once', slots], ['daily', [{ time: '09:00', evidence: '捏造时间', dayOffset: 0 }]],
    ['daily', [{ ...slots[0], time: '25:00' }]], ['weekly', [{ ...slots[0] }]],
  ]) {
    const plan = await interpretPlan(model([{ action: 'save', mode: 'training', cadence, slots: times }]), request)
    assert.equal(plan.action, 'clarify')
  }
  const weekly = await interpretPlan(model([{ action: 'save', mode: 'headlines', cadence: 'weekly', slots: [{ time: '12:00', evidence: '中午十二点', dayOffset: 0, weekdays: [1] }] }]), '每周一中午十二点给我整理新闻')
  assert.deepEqual(weekly.slots, [{ time: '12:00', dayOffset: 0, weekdays: [1] }])
})

test('追问或修改时保留选中任务的目标，并保留同一用户的其他委托边界', async () => {
  const morning = { mode: 'headlines', target: '阅读当天的财经新闻', slots: [{ time: '08:00', dayOffset: 0 }] }
  const coding = { mode: 'training', target: request, slots }
  const ai = model([{ action: 'save', revise: true, mode: 'headlines', cadence: 'daily', slots: [{time: '10:00', dayOffset: 0, evidence: '十点'}] }])
  const revised = await interpretPlan(ai, '上午十点', { currentPlans: [morning, coding], pending: {text: '把财经新闻推晚点'} })
  assert.equal(revised.target, '阅读当天的财经新闻\n把财经新闻推晚点\n上午十点')
  assert.equal((await interpretPlan(model([{ action: 'stop', mode: 'headlines' }]), '暂停新闻订阅')).mode, 'headlines')
})

test('同类别多个计划在查询和修改时只选中被点名的一项', async () => {
  const context={currentPlans:[
    {mode:'training',target:'周三图论训练',slots:[{time:'13:00'}]},
    {mode:'training',target:'周五动态规划训练',taskId:'second',slots:[{time:'18:00'}]},
  ]}
  const ambiguous=await interpretPlan(model([{action:'stop',mode:'training'}]),'取消训练任务',context)
  assert.equal(ambiguous.action,'clarify')
  assert.match(ambiguous.question,/图论.*动态规划/)
  const result=await interpretPlan(model([{action:'preview',mode:'training',taskEvidence:'动态规划'}]),'我明天的动态规划训练安排是什么',context)
  assert.equal(result.taskId,'second')
  assert.match(result.target,/周五动态规划训练/)
  assert.doesNotMatch(result.target,/图论/)
})

test('订阅需要用户给出的钟点和匹配的目标，补充时刻也能只修改点名的新闻',async()=>{
  const existing=[
    {mode:'headlines',target:'天文新闻',taskId:'astronomy',slots:[{time:'07:00',dayOffset:0}]},
    {mode:'headlines',target:'科技新闻',taskId:'science',slots:[{time:'08:00',dayOffset:0}]},
  ]
  const answer={action:'save',revise:true,mode:'headlines',cadence:'daily',taskEvidence:'天文新闻',
    slots:[{time:'20:00',evidence:'八点',dayOffset:0}]}
  const edit=await interpretPlan(model([answer]),'晚上八点',{pending:{text:'把天文新闻推迟'},currentPlans:existing})
  assert.equal(edit.taskId,'astronomy');assert.doesNotMatch(edit.target,/科技新闻/)
  const mismatch=await interpretPlan(model([answer]),'把天文新闻改到晚上八点',{currentPlans:[existing[1]]})
  assert.equal(mismatch.action,'clarify')
  const badClock=await interpretPlan(model([{...answer,slots:[{time:'08:00',evidence:'八点',dayOffset:0}]}]),
    '每天晚上八点给我推送天文新闻')
  assert.equal(badClock.action,'clarify')
})

test('两次触发独立判断目标日期，从已核实场次或题目中选择并提供真实链接', async () => {
  const contest = {title: 'ICPC Asia Regional', family:'ICPC', url: 'https://codeforces.com/gym/123456', virtualUrl: 'https://codeforces.com/gym/123456/virtual', durationSeconds: 18000}
  const problem = {title: 'Grid Walk', url: 'https://codeforces.com/problemset/problem/1000/A', rating: 1500}
  const used = []
  const web = {
    async discoverContests(q) { used.push(q); return [contest] },
    async discoverProblems(options) { used.push(options); return [problem] },
  }
  const ai = model([
    {focus: '周三下午VP', tools: [{type:'contests', query:'ICPC CCPC'}]},
    {message:'周三下午安排五小时完整 VP，最后半小时留给调试。[1]', sources:[1]},
    {focus: '周四练习动态规划', tools:[{type:'problems',tags:['dp'],minRating:1400,maxRating:1600}]},
    {message:'周四先用十五分钟定义状态，再尝试完成 Grid Walk。[1]',sources:[1]},
  ])
  const plan = {target:request,mode:'training'}
  const wed = await generateDailyPlan(ai, web, plan, { date:'2026-12-01',targetDate:'2026-12-02',slot:{time:'21:00',dayOffset:1} })
  const thu = await generateDailyPlan(ai, web, plan, { date:'2026-12-03',targetDate:'2026-12-03',slot:{time:'09:00',dayOffset:0} })
  assert.equal(ai.calls.length, 4)
  assert.equal(ai.calls[0].input.weekday,'周三')
  assert.equal(ai.calls[2].input.weekday,'周四')
  assert.deepEqual([used[0],used[1].seed],['ICPC CCPC','2026-12-03'])
  assert.ok(wed.split('\n').includes(contest.url))
  assert.doesNotMatch(wed,/\[\d+\]|\/virtual/)
  assert.ok(thu.includes(problem.url))
})

test('同一目标日期的早间通知可沿用前一晚核实的资源，并再次调用模型', async () => {
  const url = 'https://codeforces.com/gym/123456'
  const prior = '周三下午参加 VP\n' + url
  let excluded
  const ai = model([{focus:'细化昨天晚上的比赛',tools:[{type:'contests',query:'ICPC'}]}, {message:'上午先熟悉比赛平台，下午按计划参赛。[1]',sources:[1]}])
  const text = await generateDailyPlan(ai, {async discoverContests(q, options){excluded=options.excludeUrls;assert.deepEqual(options.preferredUrls,[url]);return [{title:'ICPC Regional',family:'ICPC',url,virtualUrl:url+'/virtual',durationSeconds:18000}]}}, {mode:'training',target:request}, {targetDate:'2026-12-02',previous:prior,excludeUrls:[url,'https://codeforces.com/gym/654321']})
  assert.deepEqual(excluded,['https://codeforces.com/gym/654321'])
  assert.equal(ai.calls[1].input.sources[0].previouslySelected,true)
  assert.ok(text.includes(url))
})

test('资讯按委托调用资讯工具；未经核实的引用和模型自己给的链接会拒绝发送', async () => {
  const web = {async recentHeadlines(){return [{title:'财经要闻',url:'https://news.example.org/story'}]}}
  for (const invalid of [{message:'读这个 https://unverified.example/x',sources:[1]}, {message:'[2]',sources:[2]}]) {
    const ai = model([{focus:'财经简报',tools:[{type:'headlines',query:'财经'}]},invalid])
    await assert.rejects(generateDailyPlan(ai,web,{mode:'headlines',target:'每日财经简报'},{targetDate:'2026-12-02'}), /无效|核实/)
  }
  const ai = model([{focus:'财经简报',tools:[{type:'headlines',query:'财经'}]}, {message:'当天的财经头条可参阅报道 [1]。',sources:[1]}])
  assert.match(await generateDailyPlan(ai,web,{mode:'headlines',target:'每日财经简报'},{targetDate:'2026-12-02'}), /news.example.org/)
})

test('结合课表、本人提醒及天气时只调用请求的已授权工具', async () => {
  const personalTools = {
    async schedule() { return [{ title: '算法课', time: '10:00' }] },
    async reminders() { return [{ title: '交作业', time: '15:00' }] },
    async weather(city) { assert.equal(city, '成都'); return {city, forecast: '阵雨'} },
  }
  const ai = model([{focus:'依据上课和已有日程安排学习，考虑天气', tools:[{type:'schedule'},{type:'reminders'},{type:'weather',city:'成都'}]},
    {message:'10 点上算法课，午后整理作业，预留 15 点提交；阵雨时在室内自习。',sources:[]}])
  const output = await generateDailyPlan(ai, {}, {mode:'general',target:'结合明天的课、个人提醒和成都天气安排自习'}, {targetDate:'2026-12-02',personalTools})
  assert.match(output,/15 点提交/)
  assert.equal(ai.calls[1].input.personalFacts.length,3)
  assert.deepEqual(ai.calls[1].input.sources,[])
  await assert.rejects(generateDailyPlan(model([{tools:[{type:'reminders'}]}]),{}, {target:'工作安排'}, {}), /没有可执行/)
})

test('临时性检索故障可由调度器重试；永久配置限制可以当次说明', async () => {
  const lookup = {focus:'今日公开资料',tools:[{type:'research',query:'算法竞赛'}]}
  const plan = {mode:'research',target:'检索算法竞赛资讯'}
  await assert.rejects(generateDailyPlan(model([lookup]),{async search(){throw new Error('网络超时')}},plan), /重新尝试/)
  const ai = model([lookup,{message:'当前缺少网页检索所需的密钥。',sources:[]}])
  const result = await generateDailyPlan(ai,{async search(){throw new Error('网页搜索尚未配置 Brave Search API Key。')}},plan)
  assert.match(result,/缺少/)
})

test('本人记忆与本地知识只进入生成提示，公开检索使用独立的主题词', async () => {
  const received = []
  const personalTools = {
    async memory(query) { assert.equal(query,'算法训练经验'); return '我上次树形 DP 难在状态转移。' },
    async knowledge(query) { assert.equal(query,'队内训练讲义'); return '内部讲义建议先明确根节点。' },
  }
  const web = { async search(query) { received.push(query); return [{title:'DP practice',url:'https://example.org/practice'}] } }
  const ai = model([{focus:'结合以前的卡点和训练资料，补充公开练习',tools:[{type:'memory',query:'算法训练经验'},{type:'knowledge',query:'队内训练讲义'},{type:'research',query:'树形 DP 练习'}]},
    {message:'先按讲义画出根节点，写清子树状态转移，再做练习 [1]。',sources:[1]}])
  const result = await generateDailyPlan(ai,web,{mode:'training',target:'按我的过往卡点和队内训练讲义，搭配公开练习题'},{personalTools,targetDate:'2026-12-02'})
  assert.match(result,/根节点/)
  assert.deepEqual(received,['树形 DP 练习'])
  assert.equal(ai.calls[1].input.personalFacts.length,2)
  assert.deepEqual(ai.calls[1].input.sources.map(item => item.title),['DP practice'])

  for (const query of ['学号 1122334455 的获奖记录','我的课表周三算法课，检索获奖名单']) {
    const redacted = model([{focus:'检索个人资料',tools:[{type:'research',query}]}, {message:'请提供要查的公开主题。',sources:[]}])
    await generateDailyPlan(redacted,web,{mode:'research',target:'整理近期公开获奖消息'},{personalTools,research: async words => {received.push(words);return {results:[]}}})
  }
  assert.deepEqual(received,['树形 DP 练习'])
})

test('到点调研从原文补查，在最终回复中保留跨工具的来源编号，公开检索不携带个人资料', async () => {
  const userId = 'AC0FAC0FAC0FAC0FAC0FAC0FAC0FAC0F'
  const config = {value: structuredClone(defaults)}
  config.value.bot.privateAllowUsers = [userId]
  config.value.webResearch.enabled = true
  config.value.ai.apiKey = 'test-key'
  const privateFact = '内部复习安排在周三晚'
  const target = '结合我私下记下的复习安排，查 HTTP 缓存标准的具体要求。'
  const keywords = ['HTTP 缓存标准','RFC 9111 缓存 age']
  const rows = [
    {title:'协议索引',url:'https://example.org/index',snippet:'协议目录'},
    {title:'缓存规范',url:'https://example.org/cache',snippet:'缓存章节'},
  ]
  const excerpts = ['原始索引将缓存规范列为单独文档。','本测试原文明确列出缓存年龄的计算条件。']
  const searches = []
  const reads = []
  const webResearch = {
    async search(query) { searches.push(query); return [rows[keywords.indexOf(query)]] },
    async recentHeadlines({query}) { assert.equal(query,'HTTP'); return [rows[0]] },
    async pageEvidence(url, query) {
      reads.push([url,query]); return {excerpt: excerpts[rows.findIndex(r => r.url === url)]}
    },
  }
  const store = {async searchMemories() {return [{role:'user',content:privateFact}]}}
  const bot = new JiangysBot(config, store, {}, {}, {}, null, {webResearch})
  let reviews = 0
  bot.ai = {async complete(messages, {label}) {
    const input = JSON.parse(messages[1].content)
    if (label === '规划本次任务与资料检索') return JSON.stringify({focus:'查询标准',tools:[
      {type:'memory',query:'复习安排'}, {type:'headlines',query:'HTTP'}, {type:'research',query:keywords[0]},
    ]})
    if (label === '判断是否补充联网检索') {
      assert.equal(input.topic,keywords[0])
      assert.ok(!messages[1].content.includes(privateFact) && !messages[1].content.includes(target))
      reviews++
      return JSON.stringify(reviews === 1 ? {sources:[1],search:keywords[1]} : {sources:[2,1]})
    }
    assert.equal(label, '生成本次个人计划')
    assert.equal(input.personalFacts[0].data[0].content, privateFact)
    assert.deepEqual(input.sources.map(({id,excerpt})=>[id,excerpt]),[[1,excerpts[0]],[2,excerpts[1]]])
    return JSON.stringify({message:'文档给出了缓存年龄的计算条件。[2]',sources:[2]})
  }}
  const now = Date.parse('2026-12-02T08:00:00+08:00')
  const reply = await bot.runReminderJob({userId,dueAt:now,job:{mode:'research',target}}, now)
  assert.deepEqual(searches,keywords)
  assert.deepEqual(reads,rows.map((r,i) => [r.url, keywords[i]]))
  assert.equal(reviews,2)
  assert.match(reply,/计算条件。\[2\][\s\S]+\[2\] 缓存规范\nhttps:\/\/example\.org\/cache/)
  assert.ok(!reply.includes(rows[0].url))
})

const rememberedVP = '记住我以后所说的vp是指ICPC区域赛VP和CCPC国赛VP或者其余省赛线下赛的vp一次vp5h都在下午'
const fixtureGym = {title:'2024 Provincial Collegiate Programming Contest',family:'PROVINCIAL',durationSeconds:18000,url:'https://codeforces.com/gym/105830',virtualUrl:'https://codeforces.com/gym/105830/virtual'}

test('主场和备选只使用核实的不同场次', async () => {
  const second={...fixtureGym,title:'第二场省赛',url:'https://codeforces.com/gym/100002',virtualUrl:'https://codeforces.com/gym/100002/virtual'}
  const web={discoverContests:async()=>[fixtureGym,second]}
  const run=backupSource=>generateDailyPlan(model([{activity:'vp',tools:[{type:'contests'}]},
    {message:'先读题并商量分工。[1]',vpStart:'14:00',sources:[1],backupSource}]),web,
    {mode:'training',target:'周三下午打五小时 VP，给我一个备选。'},{targetDate:'2026-12-02',vpPreference:rememberedVP})
  const two = await run(2)
  assert.match(two,/14:00–19:00[\s\S]*如果[\s\S]*第二场省赛/)
  assert.deepEqual(two.split('\n').filter(line => line.startsWith('https:')),[fixtureGym.url,second.url])
  assert.doesNotMatch(two,/\[\d+\]|\/virtual/)
  assert.doesNotMatch(await run(5),/100002/)
  const corrected = model([{activity:'vp',tools:[{type:'contests'}]},
    {message:'先从两场中选择。',sources:[2,1],backupSource:1},
    {message:'先读题并商量分工。[2]',vpStart:'14:00',sources:[2]}])
  const reply = await generateDailyPlan(corrected,web,{mode:'training',target:'周三下午打五小时 VP，给我一个备选。'},
    {targetDate:'2026-12-02',vpPreference:rememberedVP})
  assert.deepEqual(corrected.calls[2].input.sources.map(item => item.id),[2])
  assert.match(reply,/第二场省赛[\s\S]*如果[\s\S]*2024 Provincial/)
})
const wrongRound = {title:'Codeforces Round 999 (Div. 2)',durationSeconds:7200,url:'https://codeforces.com/contest/999',virtualUrl:'https://codeforces.com/contest/999/virtual'}

test('明天周三不是VP吗继承同类计划和记忆；选错工具仍按已保存的赛制查找真实五小时比赛', async () => {
  const question = '明天周三不是vp吗'
  const ai = model([
    {action:'preview',mode:'training',dayOffset:0},
    {activity:'problems',focus:'做练习并参加Div.2',tools:[{type:'problems',tags:['dp']},{type:'research',query:'Div. 2'}]},
    {message:'先读题建立题目清单，标出可以独立推进的两道题。[1]',vpStart:'13:30',sources:[1]},
  ])
  const context = {vpPreference:rememberedVP,now:'2026-12-01T21:58:00+08:00',currentPlans:[
    {mode:'headlines',target:'最新财经消息'}, {mode:'training',target:request,platform:'codeforces',difficulty:'赛制内适中'},
  ]}
  const plan = await interpretPlan(ai,question,context)
  assert.equal(plan.dayOffset,1)
  assert.equal(plan.target,request+'\n'+question)
  assert.equal(plan.platform,'codeforces')
  assert.equal(ai.calls[0].input.vpPreference,rememberedVP)
  const web = {async discoverContests(query, filter) {
    assert.deepEqual(filter.families,['ICPC','CCPC','PROVINCIAL'])
    assert.equal(filter.durationMinutes,300)
    assert.ok(!query.includes('Div'))
    return [wrongRound,{...fixtureGym,durationSeconds:14400},fixtureGym]
  }}
  const result = await generateDailyPlan(ai,web,plan,{vpPreference:rememberedVP,targetDate:'2026-12-02',previous:'2h Div. 2 '+wrongRound.url})
  assert.match(result,/周三.*下午 13:30–18:30.*5 小时/)
  assert.ok(result.split('\n').includes(fixtureGym.url))
  assert.doesNotMatch(result,/Div\.|999/)
  assert.equal(ai.calls[1].input.vpPreference,rememberedVP)
  assert.equal(ai.calls[2].input.vpPreference,rememberedVP)
  assert.deepEqual(ai.calls[2].input.sources.map(s=>s.title),[fixtureGym.title])
})

test('再次提醒也应用最新偏好，无法核实的旧场次、过短或非目标赛制都不得作为替代', async () => {
  const incoming = {targetDate:'2026-12-02',vpPreference:rememberedVP,previous:'当晚先安排两小时 Div. 2 '+wrongRound.url,slot:{time:'09:00',dayOffset:0}}
  let queries=0
  const result = await generateDailyPlan(model([{activity:'vp',tools:[{type:'contests',query:'Div. 2'}]}]), {async discoverContests(q,options) {
    queries++;assert.equal(options.durationMinutes,300);return [wrongRound,{...fixtureGym,family:'CCPC',durationSeconds:17999},{...fixtureGym,family:'other'}]
  }}, {mode:'training',target:request}, incoming)
  assert.equal(queries,1)
  assert.match(result,/周三）下午.*未查到/)
  assert.doesNotMatch(result,/https?:|Div\./)
  const badDraft=model([{activity:'vp',tools:[{type:'contests',query:'Div. 2'}]}, {message:'上午开赛，尝试 Codeforces Round 999 (Div. 2)，整场2小时。[1]',vpStart:'09:00',sources:[1]}])
  const corrected = await generateDailyPlan(badDraft,{async discoverContests(){return [fixtureGym]}},{mode:'training',target:request},incoming)
  assert.match(corrected,/下午.*5 小时/)
  assert.doesNotMatch(corrected,/Div\.|09:00|2小时/)
  assert.ok(corrected.split('\n').includes(fixtureGym.url))
  assert.deepEqual(vpConstraints(rememberedVP),{families:['ICPC','CCPC','PROVINCIAL'],durationMinutes:300,afternoon:true})
})

test('刷题日继续做题；无明确通知时刻的单次日期追问不改变定时计划', async () => {
  const ai = model([{action:'preview',mode:'training'}, {activity:'problems',tools:[{type:'problems'}]}, {message:'今天练习树上动态规划 [1]。',sources:[1]}])
  const current = {mode:'training',target:request,slots}
  const plan=await interpretPlan(ai,'那周四呢？',{now:'2026-12-01T21:58:00+08:00',currentPlans:[current],vpPreference:rememberedVP})
  assert.equal(plan.dayOffset,2)
  const result=await generateDailyPlan(ai,{async discoverProblems(){return [{title:'Tree',url:'https://codeforces.com/problemset/problem/1000/A'}]}},plan,{targetDate:'2026-12-03',vpPreference:rememberedVP})
  assert.match(result,/树上动态规划/)
  assert.deepEqual(current,{mode:'training',target:request,slots})
})

test('单日计划只在用户明确要求替换时刷新', async () => {
  const preview=async (message, evidence) => (await interpretPlan(model([{action:'preview',mode:'training',refresh:true,refreshEvidence:evidence}]),message)).refresh
  assert.equal(await preview('换一场明天下午的 VP','换一场'),true)
  assert.equal(await preview('明天周三不是vp吗','换一场'),false)
  assert.equal(await preview('不用更换，明天下午是之前那场吗？','更换'),false)
  assert.equal(await preview('再发我明天的计划','再发'),false)
})
test('生成时引用错号或网址时会用单个核实场次重写正文', async () => {
  const ai=model([{activity:'vp',tools:[]},
    {message:'使用 [5] 的未知安排 https://invalid.example/contest',sources:[5]},
    {message:'先分工通读题目，留下时间验证边界情况 [1]。',sources:[1],vpStart:'14:00'}])
  const out=await generateDailyPlan(ai,{async discoverContests(){return [fixtureGym]}},{mode:'training',target:request},{targetDate:'2026-12-02',vpPreference:rememberedVP})
  assert.match(out,/14:00–19:00.*5 小时/)
  assert.match(out,/验证边界情况/)
  assert.doesNotMatch(out,/invalid.example/)
  assert.equal(ai.calls.length,3)
  assert.deepEqual(ai.calls[2].input.sources.map(o=>o.id),[1])
})

test('明确换一场排除上次比赛；仅调整作息会保留原场次作为优先候选', async () => {
  const next={...fixtureGym,title:'Second verified provincial contest',url:'https://codeforces.com/gym/106111',virtualUrl:'https://codeforces.com/gym/106111/virtual'}
  for (const [requestText,replace] of [['帮我换一场明天下午的比赛',true],['调整一下明天下午作息，不用换比赛',false]]) {
    const ai=model([{activity:'vp',tools:[]},{message:'分工读题并核对边界 [1]。',sources:[1],vpStart:'13:00'}])
    const out=await generateDailyPlan(ai,{async discoverContests(q,filter) {
      assert.equal(filter.excludeUrls.includes(fixtureGym.url),replace)
      assert.equal(filter.preferredUrls.includes(fixtureGym.url),!replace)
      return [fixtureGym,next]
    }},{action:'preview',mode:'training',target:request,requestText,refresh:true},{vpPreference:rememberedVP,targetDate:'2026-12-02',previous:fixtureGym.url})
    assert.equal(out.includes(fixtureGym.url),!replace)
    assert.equal(out.includes(next.url),replace)
  }
})
test('长期规则中明确其余日刷题，即使模型错选VP也使用当天算法题', async () => {
  const ai=model([{activity:'vp',tools:[{type:'contests',query:'Div.2'}]}, {message:'练习数组边界与样例推演 [1]。',sources:[1]}])
  const out=await generateDailyPlan(ai,{async discoverProblems(){return [{title:'Array',url:'https://codeforces.com/problemset/problem/101/A'}]}},{mode:'training',target:request},{targetDate:'2026-12-03',vpPreference:rememberedVP,previous:wrongRound.url})
  assert.match(out,/problemset\/problem\/101\/A/)
  assert.doesNotMatch(out,/contest\/999/)
})

test('手机训练回复只显示可点击的题面链接，跨日补题兼容新旧题目行', async () => {
  const url = 'https://codeforces.com/problemset/problem/1000/A'
  const backup = {title:'另一道题',url:'https://codeforces.com/problemset/problem/1000/B'}
  for (const title of ['树上路径','[4] 树上路径']) {
    const ai = model([{activity:'problems',tools:[{type:'problems'}]},
      {message:'留 60 分钟继续树上路径。先把上次卡住的转移写出来。[2]',sources:[2],backupSource:1}])
    const text = await generateDailyPlan(ai,{discoverProblems:async()=>[backup]}, {mode:'training',target:'如果上次没做完就继续补题'}, {
      targetDate:'2026-12-03',previousTraining:{date:'2026-12-02',text:title+'\n'+url},
    })
    assert.deepEqual(text.split('\n').filter(line=>line.startsWith('https:')), [url,backup.url])
    assert.match(text,/^12月3日（周四），留 60 分钟/)
    assert.match(text,/如果主选已经练过，可以换这题。\n另一道题/)
    assert.doesNotMatch(text,/\[\d+\]/)
    assert.equal(ai.calls[1].input.sources[1].title,'树上路径')
  }
})

test('未指定赛长的普通 VP 仍给实际比赛时段和唯一入口，可只问场次', async () => {
  const ai = model([{activity:'vp',tools:[{type:'contests',query:'Div. 2'}]}, {message:'',sources:[1],vpStart:'15:00'}])
  const text = await generateDailyPlan(ai,{discoverContests:async()=>[wrongRound]}, {mode:'training',target:'安排一场 Div. 2 VP，只告诉我时间和场次'}, {targetDate:'2026-12-03'})
  assert.match(text,/15:00–17:00/)
  assert.deepEqual(text.split('\n').filter(line => line.startsWith('https:')), [wrongRound.url])
  assert.doesNotMatch(text,/\[\d+\]|复盘/)
})

test('明确要求详细安排和两道题，保留完整步骤及两条题面链接', async () => {
  const rows = ['A','B'].map(index=>({title:'练习 '+index,url:'https://codeforces.com/problemset/problem/1000/'+index}))
  const details = '先用三组样例列出转移边界，并记录状态变化。'.repeat(10) + '最后对照复杂度。'
  const target = '请给我两道题，详细写出每一步。'
  const ai = model([{activity:'problems',tools:[{type:'problems'}]}, {message:details,sources:[1,2]}])
  const text = await generateDailyPlan(ai,{discoverProblems:async()=>rows},{mode:'training',target},{targetDate:'2026-12-03'})
  assert.ok(text.includes(details))
  assert.deepEqual(text.split('\n').filter(line=>line.startsWith('https:')),rows.map(row=>row.url))
  assert.equal(ai.calls.length,2)
})

test('训练时段采用用户明确的开赛时间，通知时间和模型建议不覆盖活动约定', async () => {
  const ai = model([{activity:'vp',tools:[{type:'contests'}]}, {message:'',sources:[1],vpStart:'14:00'}])
  const text = await generateDailyPlan(ai,{discoverContests:async()=>[fixtureGym]},
    {mode:'training',target:'周三 13:30 打五小时省赛 VP，前一晚 21:00 推送计划。'},{targetDate:'2026-12-02'})
  assert.match(text,/13:30–18:30（北京时间）/)
  assert.doesNotMatch(text,/14:00|21:00/)
})

test('预览中的相对日期按北京时间固定，可在次日复用同一正文', async () => {
  const source = {title:'明日方舟',url:'https://example.org/problem'}
  const web = {discoverProblems:async()=>[source]}
  const plan = {mode:'training',target:'安排当天的算法题',requestText:'明天干什么'}
  const ai = model([{activity:'problems',tools:[{type:'problems'}]},
    {message:'明早先做明日方舟。如果今天的旧题没补完，先把它做完。',sources:[1]}])
  const text = await generateDailyPlan(ai,web,plan,{targetDate:'2027-01-01',date:'2026-12-31'})
  assert.match(text,/1月1日（周五），当天早上先做明日方舟。如果12月31日的旧题没补完/)
  assert.ok(text.endsWith(source.url))
  assert.equal(ai.calls.length,2)

  const morning = model([{activity:'problems',tools:[{type:'problems'}]},
    {message:'今天练习画状态图。优先补昨天卡住的那道。',sources:[1]}])
  assert.match(await generateDailyPlan(morning,web,plan,{targetDate:'2027-01-01',date:'2027-01-01'}),/当天练习画状态图。优先补12月31日卡住/)
})

test('日期与星期冲突时保留核实的题目，未核实的链接不能替代计划', async () => {
  const source = {title:'Tree',url:'https://example.org/tree'}
  const run = sources => generateDailyPlan(model([{activity:'problems',tools:[{type:'problems'}]},
    {message:'明天（周五）先做这道题。',sources:[1]},
    {message:'12月4日（周五）再来做这道题。',sources}]),
    {discoverProblems:async()=>[source]}, {mode:'training',target:'明天干什么'},
    {date:'2026-12-02',targetDate:'2026-12-03'})
  const reply = await run([1])
  assert.match(reply,/12月3日（周四）/)
  assert.ok(reply.endsWith('Tree\n'+source.url))
  assert.doesNotMatch(reply,/12月4日|周五/)
  await assert.rejects(run([0]),/日期尚未核对|未经核实/)
})

test('首次拟稿过长触发复核，第二次回答合理使用明天仍然交付', async () => {
  const ai = model([{activity:'problems',tools:[]},
    {message:'请先读清楚题目的输入和输出，再手算边界情况。'.repeat(10),sources:[]},
    {message:'明天用 45 分钟练习区间合并，先手算两组边界。',sources:[]}])
  const result = await generateDailyPlan(ai,{}, {mode:'training',target:'安排训练'}, {date:'2026-12-02',targetDate:'2026-12-03'})
  assert.match(result,/12月3日（周四），当天用 45 分钟练习区间合并/)
  assert.equal(ai.calls.length,3)
})

test('定时推送和主动查询按本人的参赛记录同时剔除跨站同名、别名与镜像入口', async () => {
  const contest = (title,url) => ({title,url,family:'ICPC',durationSeconds:18000})
  const nanjing = contest('2024 ICPC Asia Nanjing Regional Contest','https://qoj.ac/contest/201')
  const chengdu = contest('2025 ICPC Asia Chengdu Regional Contest','https://codeforces.com/gym/900002')
  const kunming = contest('The 2024 ICPC Asia Kunming Regional Contest','https://contest.ucup.ac/contest/203')
  const wuhan = contest('2024 ICPC Asia Wuhan Regional Contest','https://qoj.ac/contest/204')
  const other = contest('2025 ICPC Asia Wuhan Regional Contest','https://codeforces.com/gym/900005')
  const history = [{title:'2024 ICPC 南京站'}, {title:'成都第五场',aliases:['2025 ICPC 成都站']},
    {title:'云大历史比赛',aliasUrls:['https://qoj.ac/contest/203?v=1']}]
  for (const extra of [{slot:{time:'09:00',dayOffset:0}},{}, {slot:{time:'21:00',dayOffset:1}}]) {
    const ai = model([{activity:'vp',tools:[]}, {message:'',sources:[1],vpStart:'14:00'}])
    const result = await generateDailyPlan(ai, {async discoverContests(_query, filter) {
      assert.equal(filter.platform,undefined)
      assert.ok(filter.excludeTitles.includes('2025 ICPC 成都站'))
      assert.ok(filter.excludeTitles.includes('2024 ICPC 武汉站'))
      assert.ok(filter.excludeUrls.includes('https://qoj.ac/contest/203?v=1'))
      // Exercise the plan validator independently of the real service's filter.
      const kunmingMirror = {...kunming,url:'https://codeforces.com/gym/900203'}
      return [nanjing, chengdu, kunmingMirror, kunming, wuhan, other]
    }}, {mode:'training',target:'周三下午打 ICPC VP',platform:'codeforces'},
    {targetDate:'2026-12-02',date:'2026-12-02',vpHistory:history,...extra,
      previousTraining:{text:'2024 ICPC 武汉站\nhttps://codeforces.com/gym/900004'}, excludeUrls:['https://codeforces.com/gym/900004']})
    assert.deepEqual(ai.calls[1].input.sources.map(s=>s.title),[other.title])
    assert.deepEqual(result.split('\n').filter(line=>line.startsWith('https:')),[other.url])
  }
})

test('同场不同档案合并学术依据；主备直接链接可用，已核实的不同年份仍是不同比赛', async () => {
  const main = {title:'2024 ICPC 南京站',url:'https://qoj.ac/contest/301',family:'ICPC',durationSeconds:18000,
    qojDifficulty:3.5, problemCount:13,editorialUrl:'https://qoj.ac/download.php?type=attachments&id=301'}
  const mirror = {title:'2024 ICPC Asia Nanjing Regional Contest',url:'https://codeforces.com/gym/900301',family:'ICPC',
    durationSeconds:18000,cfGymDifficulty:4,rating:2600}
  const other = {...mirror,title:'2025 ICPC Asia Nanjing Regional Contest',url:'https://codeforces.com/gym/900302'}
  const ai = model([{activity:'vp',tools:[]},{message:'赛后可以对照公开题解补题。',sources:[1],backupSource:2,vpStart:'14:00'}])
  const result = await generateDailyPlan(ai,{discoverContests:async()=>[main,mirror,other]},
    {mode:'training',target:'周三下午安排 ICPC VP 和一场备选。'}, {targetDate:'2026-12-02'})
  const [chosen, backup] = ai.calls[1].input.sources
  assert.equal(chosen.cfGymDifficulty,4)
  assert.equal(chosen.qojDifficulty,3.5)
  assert.equal(chosen.problemCount,13)
  assert.equal(chosen.editorialUrl,main.editorialUrl)
  assert.equal(chosen.rating,undefined)
  assert.equal(backup.title,other.title)
  assert.deepEqual(result.split('\n').filter(line=>line.startsWith('https:')),[main.url,other.url])
  assert.doesNotMatch(result,/\/virtual|900301/)
})

test('指定单一平台只返回该平台直接入口；换场排除旧推荐在另一平台的同场副本', async () => {
  const previous = '2024 ICPC 南京站\nhttps://qoj.ac/contest/333'
  const title = '2024 ICPC Asia Nanjing Regional Contest'
  const contest = (name,url) => ({title:name,url,family:'ICPC',durationSeconds:18000})
  const qoj = contest('2025 ICPC Asia Chengdu Regional Contest','https://contest.ucup.ac/contest/444')
  const gym = contest('2025 ICPC Asia Wuhan Regional Contest','https://codeforces.com/gym/900445')
  const all = [contest(title,'https://codeforces.com/gym/900333'),contest(title,'https://contest.ucup.ac/contest/333'),
    contest('2025 ICPC Asia Qingdao Regional Contest','https://qoj.ac.example.com/contest/999'),qoj,gym]
  for (const [platform,expected,entry] of [['qoj','qoj',qoj],['codeforces-only','codeforces',gym],['codeforces',undefined,qoj]]) {
    const ai = model([{activity:'vp',tools:[]},{message:'',sources:[1],vpStart:'14:00'}])
    const out = await generateDailyPlan(ai,{async discoverContests(_query,filter){
      assert.equal(filter.platform,expected)
      assert.deepEqual(filter.preferredUrls,[])
      assert.ok(filter.excludeTitles.includes('2024 ICPC 南京站'))
      return all
    }},{mode:'training',target:'周三打 ICPC VP',requestText:'帮我换一场比赛',platform,refresh:true},
    {targetDate:'2026-12-02',previous})
    assert.deepEqual(out.split('\n').filter(line=>line.startsWith('https:')),[entry.url])
    assert.doesNotMatch(out,/900333|\/333|999|\/virtual/)
  }
})

test('非训练委托查比赛资料可回答已参加的场次，参赛记录不用于公开调研过滤', async () => {
  const item = {title:'地方比赛',url:'https://example.org/contest'}
  const ai = model([{tools:[{type:'contests',query:'地方比赛'}]},{message:'已找到该场的公开资料。[1]',sources:[1]}])
  const out = await generateDailyPlan(ai,{async discoverContests(_q, filter){
    assert.equal(filter.excludeTitles,undefined)
    assert.deepEqual(filter.excludeUrls,[])
    return [item]
  }},{mode:'general',target:'给我查下那场比赛的资料'},{targetDate:'2026-12-02',vpHistory:[item]})
  assert.ok(out.includes(item.url))
})

test('同一资讯订阅再次执行时重新搜索，缺少已核实报道时说明检索结果', async () => {
  const serviceCalls = []
  const web = {async recentHeadlines(args) {
    serviceCalls.push(args)
    return serviceCalls.length === 1 ? [{title:'新模型发布',url:'https://science.example.org/model'}] : []
  }}
  const plan = {mode:'headlines',target:'每天推送三条人工智能新闻'}
  const lookup = {tools:[{type:'headlines',query:'人工智能'}]}
  const first = await generateDailyPlan(model([lookup,{message:'研究团队发布了新模型。[1]',sources:[1]}]),web,plan)
  const next = await generateDailyPlan(model([lookup]),web,plan,{previous:first})
  assert.match(first,/science\.example\.org/)
  assert.match(next,/这次没查到/)
  assert.doesNotMatch(next,/新模型|https:/)
  assert.deepEqual(serviceCalls,[1,2].map(()=>({query:'人工智能',limit:4,searchWeb:true})))
})

test('定时简报由 AI 分别选择 GitHub 榜单与新闻，交付两个主题的原始链接',async () => {
  const lookup={tools:[{type:'github',period:'weekly',language:'Python'},{type:'headlines',query:'人工智能'}]}
  const calls=[]
  const web={
    githubProjects:async options=>{
      calls.push(options)
      return [{title:'example/inspector',url:'https://github.com/example/inspector',source:'GitHub Trending 周榜',snippet:'用于分析日志，本周新增 80 stars'}]
    },
    recentHeadlines:async options=>{
      calls.push(options)
      return [{title:'模型公开评测发布',url:'https://news.example.org/report',snippet:'已发布模型公开评测。'}]
    },
  }
  const plan={mode:'headlines',target:'每周五给我 GitHub 热门 Python 项目和 AI 新闻'}
  const reply=await generateDailyPlan(model([lookup,{message:'inspector 能分析日志 [1]。这周也发布了一项模型公开评测 [2]。',sources:[1,2]}]),web,plan)
  assert.equal(calls[0].period,'weekly')
  assert.equal(calls[0].language,'Python')
  assert.deepEqual(calls[1],{query:'人工智能',limit:4,searchWeb:true})
  assert.match(reply,/github\.com\/example\/inspector/)
  assert.match(reply,/news\.example\.org\/report/)
  await assert.rejects(generateDailyPlan(model([lookup,{message:'有新评测。[2]',sources:[2]}]),web,plan),/缺少本次委托所查的来源/)
})

test('模型在正文再次附仓库网址时只展示一次已核实链接，未选仓库仍被拒绝', async () => {
  const row={title:'sample/Tools',url:'https://github.com/sample/Tools',method:'trending',source:'GitHub Trending 周榜'}
  const web={githubProjects:async()=>[row,{...row,title:'other/T',url:'https://github.com/other/T'}]}
  const plan={mode:'research',target:'挑一个 GitHub 本周热门项目，附仓库链接'}
  const run=message=>generateDailyPlan(model([{tools:[{type:'github',period:'weekly'}]},{message,sources:[1]}]),web,plan)
  for (const body of ['可以用它检查日志。\nhttps://github.com/sample/Tools','可以用 [Tools](https://github.com/sample/tools) 检查日志。','工具仓库见 github.com/sample/Tools。']) {
    const text=await run(body)
    assert.equal((text.match(/https:\/\/github\.com/gi)||[]).length,1)
    assert.match(text,/GitHub Trending 周榜\nhttps:\/\/github\.com\/sample\/Tools/)
  }
  for (const url of ['https://github.com/other/T','https://github.com/sample/Tools/issues','https://somewhere.example/Tools']) {
    await assert.rejects(run('推荐 '+url), /无效/)
  }
})
