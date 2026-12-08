import assert from 'node:assert/strict'
import test from 'node:test'
import { AIService } from '../src/ai.js'
import { CourseService } from '../src/courses.js'
import { JiangysBot, canCreateReminderHere, courseQueryRendersImages, detectFavorabilityCommand, expandFollowUpQuery, formatFavorabilityRanking, formatReminderList, groupCoursesByWeek, hasKnowledgeTopic, isExplicitBotMention, isFavorabilityQuery, isHelpCommand, isKnowledgeQuestion, splitSentences, stripBotNickname } from '../src/bot.js'
import { defaults } from '../src/config.js'

test('识别全部常见好感度查询说法', () => {
  for (const text of ['好感度', '查看好感度', '查询好感度', '好感度查询', '我的好感度', '我的好感度是多少哇', '当前好感度是多少？', '/favor', 'sat.get_favorability']) {
    assert.equal(isFavorabilityQuery(text), true, text)
  }
})

test('识别群聊好感度排行命令', () => {
  for (const text of ['好感度排行', '本群好感度排行榜', '查看群内好感排名', '好感榜', '/rank', 'sat.favorability_rank']) assert.equal(detectFavorabilityCommand(text), 'ranking', text)
  assert.equal(detectFavorabilityCommand('有没有总的排名榜'), null)
})

test('按固定格式生成单条好感度 Top10 文本', () => {
  const text = formatFavorabilityRanking([
    { userId: '100000001', username: '小明', value: 36 },
    { userId: '100000002', username: '小红', value: 30 },
  ])
  assert.equal(text, '📊 好感度排行 Top10\n\n1. 小明(100000001)  36%  疏离\n2. 小红(100000002)  30%  疏离')
})

test('全局普通回复每条硬限制为最多 100 字', () => {
  const messages = splitSentences(`${'甲'.repeat(135)}。${'乙'.repeat(88)}！`, 100)
  assert.ok(messages.length > 1)
  assert.ok(messages.every((message) => message.length <= 100))
  assert.equal(messages.join('').length, 225)
})

test('普通聊天不会误识别为好感度查询', () => {
  assert.equal(isFavorabilityQuery('怎么提高好感度'), false)
  assert.equal(isFavorabilityQuery('你有好感度系统吗'), false)
})

test('群聊只有真正 @ 机器人才算明确点名，提到昵称不再触发', () => {
  const config = { nicknames: ['沐晚柠'], nicknameBlockWords: ['不要叫沐晚柠'] }
  assert.equal(isExplicitBotMention({ message: [{ type: 'at', data: { qq: '100000003' } }] }, '', config, '100000003'), true)
  assert.equal(isExplicitBotMention({ message: '沐晚柠，查下天气' }, '沐晚柠，查下天气', config, '100000003'), false)
  assert.equal(isExplicitBotMention({ message: '北京天气' }, '北京天气', config, '100000003'), false)
  assert.equal(isExplicitBotMention({ message: '不要叫沐晚柠' }, '不要叫沐晚柠', config, '100000003'), false)
  assert.equal(stripBotNickname('沐晚柠，北京明天天气怎么样？', config), '北京明天天气怎么样？')
  assert.equal(detectFavorabilityCommand(stripBotNickname('沐晚柠，我的好感度是多少哇', config)), 'self')
})

test('群聊回复触发只认 @：提到昵称不回复，知识库命中与随机为例外', () => {
  const config = { value: { bot: { nicknames: ['沐晚柠'], nicknameBlockWords: ['不要叫沐晚柠'], randomProbability: 0, randomMinLength: 1, randomIgnoreUsers: [], randomCooldownSeconds: 1 }, napcat: { selfId: '100000003' }, favorability: {}, ai: {} } }
  const bot = new JiangysBot(config, {}, { self: { user_id: '100000003' } }, { info() {}, warn() {} }, {})
  const nicknameEvent = { message_type: 'group', group_id: 100, user_id: 200, message: '沐晚柠，现在几点', sender: {} }
  assert.equal(bot.replyTrigger(nicknameEvent, '沐晚柠，现在几点'), null)
  const atEvent = { message_type: 'group', group_id: 100, user_id: 200, message: [{ type: 'at', data: { qq: '100000003' } }, { type: 'text', data: { text: '现在几点' } }], sender: {} }
  assert.equal(bot.replyTrigger(atEvent, '现在几点'), 'at')
  assert.equal(bot.replyTrigger(nicknameEvent, '算法协会怎么加入呀', true), 'knowledge_base')
  assert.equal(bot.replyTrigger(nicknameEvent, '今天天气不错'), null)
})

test('群聊创建提醒必须真正 @ 机器人', () => {
  assert.equal(canCreateReminderHere({ message_type: 'private', message: '提醒我喝水' }, '100000003'), true)
  assert.equal(canCreateReminderHere({ message_type: 'group', message: '沐晚柠提醒我喝水' }, '100000003'), false)
  assert.equal(canCreateReminderHere({ message_type: 'group', message: [{ type: 'at', data: { qq: '100000003' } }, { type: 'text', data: { text: '提醒我喝水' } }] }, '100000003'), true)
  assert.equal(canCreateReminderHere({ message_type: 'group', message: [{ type: 'at', data: { qq: '100000004' } }] }, '100000003'), false)
})

test('help 只接受独立命令，并在消息入口绕过 AI', async () => {
  assert.equal(isHelpCommand('help'), true)
  assert.equal(isHelpCommand('HELP'), true)
  assert.equal(isHelpCommand('/help'), true)
  for (const text of ['帮助', 'help 我想看功能', '请 help', 'help。']) assert.equal(isHelpCommand(text), false, text)
  const config = { value: { bot: { enabled: true, nicknames: [], nicknameBlockWords: [], securityRefusal: '' }, ai: {}, courses: {}, weather: {}, reminders: {}, napcat: { selfId: '100000003' }, knowledgeBase: {}, memory: {} } }
  const store = { increment: async () => {}, addContext() {}, appendConversation: async () => {} }
  const bot = new JiangysBot(config, store, { self: { user_id: '100000003' } }, { info() {}, warn() {} }, {})
  bot.ai = { classifyIntent: async () => { throw new Error('help 不应调用 AI') } }
  let calls = 0; bot.handleHelp = async () => { calls += 1 }
  await bot.handleEvent({ post_type: 'message', message_type: 'private', user_id: '1', message: 'help', sender: {} })
  await bot.handleEvent({ post_type: 'message', message_type: 'group', group_id: '2', user_id: '1', message: [{ type: 'at', data: { qq: '100000003' } }, { type: 'text', data: { text: 'help' } }], sender: {} })
  assert.equal(calls, 2)
})

test('help 仅列出启用且用户可用或可申请的功能，并强制单条发送', async () => {
  const config = { value: structuredClone(defaults) }
  config.value.weather.enabled = false; config.value.extras.gamesEnabled = false; config.value.extras.broadcastEnabled = true
  const bot = new JiangysBot(config, {}, {}, { info() {} }, {})
  bot.reminders = { allowed: () => false }; bot.courses = { allowed: () => false }
  let replyArgs; bot.reply = async (...args) => { replyArgs = args }
  await bot.handleHelp({ message_type: 'private', user_id: '1', sender: {} })
  assert.match(replyArgs[1], /找管理员开通私聊权限/)
  assert.match(replyArgs[1], /找管理员开通/)
  assert.doesNotMatch(replyArgs[1], /天气：/)
  assert.doesNotMatch(replyArgs[1], /广播|添加常识|系统管理员|AI/)
  assert.equal(replyArgs[3], false)
})

test('QQ 固定指令在私聊和 @ 群聊中按规则路由，未注册指令不进入 AI', async () => {
  const userId = 'DEADBEEF0123456789AABBCCDDEEFF00'
  const groupId = '0123456789ABCDEF0123456789ABCDEF'
  const config = { value: structuredClone(defaults) }
  config.value.bot.privateAllowUsers = ['12345:旧账号']
  config.value.courses.enabled = true
  const store = { increment: async () => {}, addContext() {}, appendConversation: async () => {} }
  const logger = { info() {}, warn() {}, error(error) { throw new Error(error) } }
  const bot = new JiangysBot(config, store, {}, logger, {})
  const calls = []
  bot.ai = { classifyIntent: async () => assert.fail('固定指令不应进入 AI 意图识别') }
  bot.reply = async (_event, message) => calls.push(message)
  bot.handleHelp = async () => calls.push('help')
  bot.handleCourse = async (_event, query) => { calls.push(query); return true }
  bot.handleWeather = async (_event, _text, _decision, query) => { calls.push([query.city, query.dayOffset, query.rangeDays]); return true }
  const event = { qqOfficial: true, post_type: 'message', message_type: 'private', user_id: userId, self_id: 'bot', sender: {} }
  await bot.handleEvent({ ...event, message: '/id' })
  await bot.handleEvent({ ...event, message: '/help' })
  await bot.handleEvent({ ...event, message: '/unknown' })
  await bot.handleEvent({ ...event, message: '/course 本周' })
  await bot.handleEvent({ ...event, message: '/weather 上海 明天' })
  await bot.handleEvent({ ...event, message: '/remindcancel' })
  const group = { ...event, message_type: 'group', group_id: groupId }
  await bot.handleEvent({ ...group, message: '/id' })
  await bot.handleEvent({ ...group, message: [{ type: 'at', data: { qq: 'bot' } }, { type: 'text', data: { text: '/id' } }] })
  assert.deepEqual(calls, [
    `你的昵称：暂未获取\n你的私聊用户 OpenID：${userId}`, 'help', '可用指令请查看 /help。', '本周课程', ['上海', 1, 1], '用法：/remindcancel 1',
    `群名：暂未获取\n群 OpenID：${groupId}\n你的群内昵称：暂未获取\n你的群成员 OpenID：${userId}`,
  ])
})

test('直接和自然语言查询身份使用同一展示，群名、群内名和私聊名按来源隔离', async () => {
  const person = 'A'.repeat(32), group = 'B'.repeat(32), otherGroup = 'C'.repeat(32), member = 'D'.repeat(32)
  const config = {value:structuredClone(defaults)}
  const replies = [], logs = [], lookups = []
  const names = new Map([
    ['private:'+person,'私聊小林'], ['group:'+group,'算法讨论'],
    ['member:'+group+':'+person,'群内小林'],
  ])
  const adapter = {
    targetName(type,id,groupId) { return names.get(type + ':' + (type === 'member' ? groupId + ':' : '') + id) || '' },
    async resolveTargetName(type,id,groupId) {
      lookups.push([type,id,groupId])
      if (type === 'group' && id === otherGroup) return '第二讨论组'
      throw new Error('QQ 未提供昵称')
    },
  }
  const store = {
    users:{[member]:{username:'私密备注',groupNicknames:{[otherGroup]:'另一群名字'}}},
    addContext(){}, async appendConversation(){}, async increment(){},
    groupFavorabilityRanking:()=>[{userId:member,username:'私密备注',value:60},{userId:person,username:'另一个名字',value:20}],
  }
  const bot = new JiangysBot(config,store,adapter,{info:(source,line)=>logs.push(line), warn(){}, error(_source,error){assert.fail(error)}},{})
  bot.ai = {complete:async (_messages,options)=>{
    assert.ok(options.tools.some(tool=>tool.function.name==='id'))
    return [{function:{name:'id',arguments:'{}'}}]
  }}
  bot.reply = async (_event,message)=>replies.push(message)
  const base = {post_type:'message',message_type:'private',qqOfficial:true,user_id:person,self_id:'bot',sender:{}}
  const groupEvent = (gid,msg) => ({...base,message_type:'group',group_id:gid,message:[{type:'at',data:{qq:'bot'}},{type:'text',data:{text:msg}}]})
  await bot.handleEvent({...base,message:'/id'})
  assert.match(replies.at(-1),new RegExp('你的昵称：私聊小林\\n你的私聊用户 OpenID：'+person))
  await bot.handleEvent(groupEvent(group,'我的群内昵称和这个群的 OpenID 是什么？'))
  assert.equal(replies.at(-1),`群名：算法讨论\n群 OpenID：${group}\n你的群内昵称：群内小林\n你的群成员 OpenID：${person}`)
  assert.ok(logs.some(line=>line.includes('群内小林') && line.includes('算法讨论')))
  assert.equal(bot.sessionLabel(groupEvent(group,'/id')),'group:'+group)
  assert.deepEqual(lookups,[])
  await bot.handleEvent({...groupEvent(otherGroup,'/id'),sender:{nickname:'未知用户'}})
  assert.match(replies.at(-1),/群名：第二讨论组/)
  assert.match(replies.at(-1),/群内昵称：暂未获取/)
  assert.deepEqual(lookups,[['member',person,otherGroup],['group',otherGroup,undefined]])
  await bot.handleEvent(groupEvent(group,'/rank'))
  assert.match(replies.at(-1),/群内小林/)
  assert.doesNotMatch(replies.at(-1),/私密备注|另一群名字|私聊小林/)
  await bot.handleEvent(groupEvent(otherGroup,'/rank'))
  assert.match(replies.at(-1),/另一群名字/)
  assert.doesNotMatch(replies.at(-1),/私密备注|群内小林/)
})

test('QQ 群内收到设置提醒的请求时引导私聊，私聊使用当前 OpenID 建提醒', async () => {
  const userId = 'DEADBEEF0123456789AABBCCDDEEFF00'
  const config = { value: structuredClone(defaults) }
  config.value.bot.privateAllowUsers = [`${userId}：备注包含 123456：2`]
  config.value.reminders.enabled = true
  config.value.reminders.requirePrivatePermission = true
  const bot = new JiangysBot(config, {}, { call: () => assert.fail('官方私聊无需查询好友列表') }, { info() {}, warn() {} }, {})
  const replies = []; const recipients = []
  bot.reply = async (_event, message) => replies.push(message)
  bot.reminders.add = async (event, task) => { recipients.push(event.user_id); return { ...task, dueAt: task.dueAt.toISOString() } }
  const event = { qqOfficial: true, message_type: 'private', user_id: userId, self_id: 'bot', sender: {} }
  assert.equal(bot.privateAllowed(userId), true)
  assert.equal(bot.privateAllowed(userId.toLowerCase()), false)
  assert.equal(bot.privateAllowed('123456'), false)
  assert.equal(bot.privateChatLimitFor(userId), 2)
  await bot.handleSlashCommand({ ...event, message_type: 'group', message: [{ type: 'at', data: { qq: 'bot' } }] }, '/remind 10分钟后喝水')
  await bot.handleSlashCommand(event, '/remind 10分钟后喝水')
  assert.deepEqual(recipients, [userId])
  assert.match(replies[0], /私聊.*\/remind/)
  assert.match(replies[1], /^设好了，(?:今天|明天) \d\d:\d\d 提醒你喝水。$/)
})

test('凌晨用 /remind 开始后可用自然对话分别补日期和时间，只保存一次', async t => {
  const at = Date.parse('2026-12-02T01:20:00+08:00')
  t.mock.method(Date,'now',()=>at)
  const userId = 'A'.repeat(32)
  const config = {value:structuredClone(defaults)}
  config.value.bot.privateAllowUsers = [userId]
  const bot = new JiangysBot(config, {}, {}, {info(){},warn(){}}, {}, null, {trainingPlans:{list:()=>[]}})
  const saved = [], replies = []
  bot.reply = async (_,message)=>replies.push(message)
  bot.ai = {async complete(_messages, options) {
    if (options.tools) return [{function:{name:'remind',arguments:JSON.stringify({args:'2026-12-03 08:00 带借书证',continuation:true})}}]
    if (options.label === '理解自主计划') return '{"action":"none"}'
    if (options.label === '澄清提醒条件') return '现在是北京时间凌晨 01:20，你说的是今天（12月3日周四）还是明天（12月2日周三）？'
    throw new Error('使用已保存的回执')
  }}
  bot.reminders.add = async (_,task)=>{saved.push(task); return {...task,id:'return'}}
  const event = {qqOfficial:true, message_type:'private', user_id:userId, sender:{}, receivedAt:at}
  await bot.handleSlashCommand({...event},'/remind 带借书证')
  assert.match(replies.at(-1),/今天（12月2日周三）还是明天（12月3日周四）/)
  assert.equal(saved.length,0)
  await bot.runConversationTools({...event},'今天')
  assert.equal(saved.length,0)
  await Promise.all([bot.runConversationTools({...event},'早上八点'), bot.runConversationTools({...event},'早上八点')])
  assert.equal(saved.length,1)
  assert.equal(saved[0].content,'带借书证')
  assert.equal(+saved[0].dueAt,Date.parse('2026-12-02T08:00:00+08:00'))
  assert.equal(bot.reminderQuestions.has(userId),false)
})

test('固定管理指令只接受管理员本人的 QQ 私聊 OpenID', async () => {
  const adminId = 'DEADBEEF0123456789AABBCCDDEEFF00'
  const targetId = '0123456789ABCDEF0123456789ABCDEF'
  const config = { value: structuredClone(defaults) }
  config.value.bot.superAdmin = adminId
  const bot = new JiangysBot(config, {}, {}, { info() {}, warn() {} }, {})
  const replies = []; const commands = []
  bot.reply = async (_event, message) => replies.push(message)
  bot.handleReminder = async (_event, message) => { commands.push(message); return true }
  const event = { qqOfficial: true, message_type: 'private', user_id: adminId }
  await bot.handleSlashCommand({ ...event, message_type: 'group' }, '/broadcast 内容')
  await bot.handleSlashCommand({ ...event, user_id: targetId }, '/addfact 内容')
  await bot.handleSlashCommand(event, `/remindfor ${targetId} 明天8点交作业`)
  assert.ok(replies.length === 2 && replies.every((reply) => reply.includes('系统管理员在私聊中使用')))
  assert.deepEqual(commands, [`提醒：${targetId}，明天8点交作业`])
})

test('代设回执并列接收人私聊名和 OpenID，在群中拒绝时不读取私聊名称', async () => {
  const admin = 'A'.repeat(32), target = 'B'.repeat(32), group = 'C'.repeat(32)
  const config = {value:structuredClone(defaults)}
  config.value.bot.superAdmin = admin
  config.value.bot.privateAllowUsers = [admin,target]
  const replies = [], lookedUp = []
  const adapter = {
    knownTargets:()=>({private:[{id:target}]}),
    targetName(type,id) {
      lookedUp.push([type,id])
      return type === 'private' && id === target ? '收件人小周' : ''
    },
  }
  const bot = new JiangysBot(config,{},adapter,{info(){},warn(){}},{})
  bot.reminders = {allowed:()=>true, add:async (_event,parsed)=>parsed}
  bot.ai = {complete:async ()=>{throw Error('测试无模型服务')}}
  bot.reply = async (_event,content)=>replies.push(content)
  const event = {qqOfficial:true,message_type:'private',user_id:admin,sender:{nickname:'管理员'}}
  await bot.handleSlashCommand(event,`/remindfor ${target} 1分钟后喝水`)
  assert.ok(replies.at(-1).includes('收件人小周（私聊 OpenID '+target+'）'))
  lookedUp.length=0
  await bot.handleReminder({...event,message_type:'group',group_id:group},`提醒：${target}，1分钟后喝水`)
  assert.doesNotMatch(replies.at(-1),/收件人小周/)
  assert.ok(lookedUp.every(([type])=>type!=='private'))
})

test('系统管理员只能为私聊白名单好友创建指定 QQ 的提醒', async () => {
  const replies = []; let added
  const config = { value: { bot: { superAdmin: '10001' }, reminders: { enabled: true }, napcat: { selfId: '100000003' } } }
  const onebot = { self: { user_id: '100000003' }, call: async () => [{ user_id: '20002' }] }
  const bot = new JiangysBot(config, {}, onebot, { info() {}, warn() {} }, {})
  bot.reminders = {
    allowed: (userId) => String(userId) === '20002',
    add: async (...args) => { added = args; return { dueAt: new Date(Date.now() + 60000).toISOString(), content: args[1].content } },
  }
  bot.reply = async (_event, content) => replies.push(content)
  const event = { message_type: 'private', user_id: '10001', sender: { nickname: '管理员' } }
  await bot.handleReminder(event, '提醒：20002，1分钟后喝水')
  assert.equal(added[2].userId, '20002')
  assert.equal(added[2].createdBy.userId, '10001')
  assert.match(replies[0], /设好了，(?:今天|明天) \d\d:\d\d 提醒 QQ 20002 喝水。/)

  added = undefined; replies.length = 0
  await bot.handleReminder(event, '提醒：30003，1分钟后喝水')
  assert.equal(added, undefined)
  assert.match(replies[0], /不在私聊白名单/)
})

test('好感度本地判定覆盖常见友善与冒犯表达', () => {
  const ai = new AIService({}, {}, {})
  assert.equal(ai.heuristicScore('谢谢你，晚安呀'), 3)
  assert.equal(ai.heuristicScore('你真可爱，贴贴'), 3)
  assert.equal(ai.heuristicScore('闭嘴，滚开'), -5)
  assert.equal(ai.heuristicScore('今天过得怎么样呀'), 1)
})

test('自动好感度判定只写入日志，不附加到聊天回复', async () => {
  const replies = []; const logs = []
  const config = { value: { bot: {}, favorability: { enabled: true, semanticEnabled: false }, ai: { auxiliaryEnabled: false } } }
  const store = {
    mutateUser: async (_id, _name, mutate) => mutate({ usage: 0, usageDate: '' }),
    adjustFavorability: async () => 33,
    getUser: async () => ({}),
    currentFavorability: () => 33,
  }
  const bot = new JiangysBot(config, store, {}, { info: (...args) => logs.push(args), warn() {} }, {})
  bot.ai = { chat: async () => '正常回复', heuristicScore: () => 3 }
  bot.reply = async (_event, content) => replies.push(content)
  await bot.chat({ message_type: 'private', user_id: '1', sender: { nickname: '测试用户' } }, '谢谢你')
  assert.deepEqual(replies, ['正常回复'])
  assert.ok(logs.some(([source, message]) => source === 'JiangysBot/Favorability' && /value=33\/100.*local_adjustment=\+3.*reply_visible=false/.test(message)))
})

test('群聊正在生成回复时静默跳过，不发送“思考中”提示', async () => {
  const replies = []
  const config = { value: { bot: {}, favorability: {}, ai: {} } }
  const bot = new JiangysBot(config, {}, {}, { info() {} }, {})
  bot.processing.add('g:100')
  bot.reply = async (...args) => replies.push(args)
  await bot.chat({ message_type: 'group', group_id: 100, user_id: 1, sender: {} }, '你好')
  assert.equal(replies.length, 0)
})

test('AI 判定为课表意图时调用课表处理器', async () => {
  const config = { value: { bot: { enabled: true }, ai: {}, courses: {}, weather: {}, reminders: {}, napcat: {}, knowledgeBase: {}, memory: {} } }
  const store = { increment: async () => {}, addContext() {}, appendConversation: async () => {} }
  const bot = new JiangysBot(config, store, {}, { info() {}, warn() {} }, {})
  let called = 0
  bot.ai = { classifyIntent: async () => 'course' }
  bot.handleCourse = async (_event, text) => { called += 1; return text === '给我本周课表' }
  await bot.handleEvent({ post_type: 'message', message_type: 'private', user_id: '1', message: '给我本周课表', sender: {} })
  assert.equal(called, 1)
})

test('AI 判为闲聊的课程问法仍会先走规则课程处理', async () => {
  const config = { value: { bot: { enabled: true }, ai: {}, courses: {}, weather: {}, reminders: {}, napcat: {}, knowledgeBase: {}, memory: {} } }
  const store = { increment: async () => {}, addContext() {}, appendConversation: async () => {} }
  const bot = new JiangysBot(config, store, {}, { info() {}, warn() {} }, {})
  let courseCalls = 0; let chatCalls = 0
  bot.ai = { classifyIntent: async () => 'chat' }
  bot.handleCourse = async (_event, text) => { courseCalls += 1; return text === '明天什么课' }
  bot.chat = async () => { chatCalls += 1 }
  await bot.handleEvent({ post_type: 'message', message_type: 'private', user_id: '1', message: '明天什么课', sender: {} })
  assert.equal(courseCalls, 1)
  assert.equal(chatCalls, 0)
})

test('省略式追问会按最近查询主题补全问法', () => {
  assert.deepEqual(expandFollowUpQuery('后天呢', { kind: 'course' }), { kind: 'course', text: '后天课程' })
  assert.deepEqual(expandFollowUpQuery('那大后天呢', { kind: 'exam' }), { kind: 'course', text: '大后天考试' })
  assert.deepEqual(expandFollowUpQuery('明天呢', { kind: 'weather', city: '北京' }), { kind: 'weather', text: '明天北京天气' })
  assert.deepEqual(expandFollowUpQuery('后天怎么样', { kind: 'weather', city: '' }), { kind: 'weather', text: '后天天气' })
  assert.equal(expandFollowUpQuery('今天心情不错', { kind: 'course' }), null)
  assert.equal(expandFollowUpQuery('大后天呢', { kind: 'weather' }), null)
})

test('追问“后天呢”在课表话题下重新路由到课程处理器', async () => {
  const config = { value: { bot: { enabled: true }, ai: {}, courses: {}, weather: {}, reminders: {}, napcat: {}, knowledgeBase: {}, memory: {} } }
  const store = { increment: async () => {}, addContext() {}, appendConversation: async () => {} }
  const bot = new JiangysBot(config, store, {}, { info() {}, warn() {} }, {})
  const calls = []; let chatCalls = 0
  bot.ai = { classifyIntent: async () => 'chat' }
  bot.handleCourse = async (_event, text) => { calls.push(text); return text === '后天课程' }
  bot.handleWeather = async () => false
  bot.chat = async () => { chatCalls += 1 }
  bot.rememberTopic({ message_type: 'private', user_id: '1' }, { kind: 'course' })
  await bot.handleEvent({ post_type: 'message', message_type: 'private', user_id: '1', message: '后天呢', sender: {} })
  assert.deepEqual(calls, ['后天呢', '后天课程'])
  assert.equal(chatCalls, 0)
})

test('追问“后天呢”在天气话题下沿用上次城市', async () => {
  const config = { value: { bot: { enabled: true }, ai: {}, courses: {}, weather: {}, reminders: {}, napcat: {}, knowledgeBase: {}, memory: {} } }
  const store = { increment: async () => {}, addContext() {}, appendConversation: async () => {} }
  const bot = new JiangysBot(config, store, {}, { info() {}, warn() {} }, {})
  const calls = []
  bot.ai = { classifyIntent: async () => 'chat' }
  bot.handleCourse = async () => false
  bot.handleWeather = async (_event, text) => { calls.push(text); return text === '后天北京天气' }
  bot.rememberTopic({ message_type: 'private', user_id: '1' }, { kind: 'weather', city: '北京' })
  await bot.handleEvent({ post_type: 'message', message_type: 'private', user_id: '1', message: '后天呢', sender: {} })
  assert.deepEqual(calls, ['后天呢', '后天北京天气'])
})

test('第一层意图判定会携带最近的用户提问作为判断依据', async () => {
  const config = { value: { bot: { enabled: true }, ai: {}, courses: {}, weather: {}, reminders: {}, napcat: {}, knowledgeBase: {}, memory: {} } }
  const context = [
    { role: 'user', content: '明天什么课' },
    { role: 'assistant', content: '📅 明日课程…' },
    { role: 'user', content: '后天呢' },
  ]
  const store = {
    increment: async () => {}, addContext() {}, appendConversation: async () => {}, remember: async () => {}, getContext: () => context,
  }
  const bot = new JiangysBot(config, store, {}, { info() {}, warn() {} }, {})
  const seen = []
  bot.ai = { classifyIntent: async (_text, options) => { seen.push(options.recent || []); return 'chat' } }
  bot.handleCourse = async () => false
  bot.handleWeather = async () => false
  bot.chat = async () => {}
  await bot.handleEvent({ post_type: 'message', message_type: 'private', user_id: '1', message: '后天呢', sender: {} })
  assert.deepEqual(seen[0], ['明天什么课'])
})

test('本周课表没有课程时不生成空图片，并提示更新数据', async () => {
  const config = { value: { courses: { enabled: true, keywords: [], onlyDirect: false }, bot: {}, reminders: {}, napcat: {}, knowledgeBase: {}, memory: {} } }
  const bot = new JiangysBot(config, {}, {}, { info() {}, warn() {} }, {})
  bot.courses = { allowed: () => true, query: async () => ({ _meta: { kind: 'course' }, courses: [] }) }
  let text = ''; let sentImage = false; bot.reply = async (_event, content) => { text = content }; bot.replyImage = async () => { sentImage = true }
  await bot.handleCourse({ message_type: 'private', user_id: '1', sender: {} }, '本周课表')
  assert.match(text, /0 节.*没有生成空课表图片/s)
  assert.equal(sentImage, false)
})

test('课程按所在自然周分组，并决定是否生成课表图片', () => {
  const items = [
    { course_name: '高数', date: '2026-09-07', start_time: '08:00', end_time: '09:40' },
    { course_name: '英语', date: '2026-09-10', start_time: '10:15', end_time: '11:55' },
    { course_name: '线代', date: '2026-09-14', start_time: '14:00', end_time: '15:40' },
    { course_name: '物理', date: '2026-09-20', start_time: '08:00', end_time: '09:40' },
  ]
  const weeks = groupCoursesByWeek(items)
  assert.deepEqual(weeks.map((week) => week.start), ['2026-09-07', '2026-09-14'])
  assert.equal(weeks[0].items.length, 2)
  assert.equal(weeks[1].items.length, 2)
  const day = { kind: 'course', api: 'TodayCourse', title: '今日课程' }
  const thisWeek = { kind: 'course', api: 'AllCourse', weeklySchedule: true, title: '本周课程' }
  const recent = { kind: 'course', api: 'AllCourse', range: { start: '2026-09-06', end: '2026-09-13' }, title: '最近课程' }
  const all = { kind: 'course', api: 'AllCourse', title: '全部课程' }
  const exam = { kind: 'exam', api: 'AllExams', range: { start: '2026-09-06', end: '2026-09-13' }, title: '考试安排' }
  assert.equal(courseQueryRendersImages(day), false)
  assert.equal(courseQueryRendersImages(thisWeek), true)
  assert.equal(courseQueryRendersImages(recent), true)
  assert.equal(courseQueryRendersImages(all), true)
  assert.equal(courseQueryRendersImages(exam), false)
})

test('跨多周的课程查询逐周各生成一张课表图片', async () => {
  const config = { value: { courses: { enabled: true, keywords: [], onlyDirect: false }, bot: {}, reminders: {}, napcat: {}, knowledgeBase: {}, memory: {} } }
  const bot = new JiangysBot(config, {}, {}, { info() {}, warn() {} }, {})
  bot.courses = {
    allowed: () => true,
    query: async () => ({ _meta: { kind: 'course', title: '最近课程', api: 'AllCourse', range: { start: '2026-09-06', end: '2026-09-13' } }, courses: [
      { course_name: '高数', date: '2026-09-07', start_time: '08:00', end_time: '09:40', room_name: 'A101', teacher_name: '张老师' },
      { course_name: '英语', date: '2026-09-09', start_time: '10:15', end_time: '11:55', room_name: 'B201', teacher_name: '李老师' },
      { course_name: '线代', date: '2026-09-14', start_time: '14:00', end_time: '15:40', room_name: 'C301', teacher_name: '王老师' },
    ] }),
  }
  const texts = []; const images = []
  bot.reply = async (_event, content) => { texts.push(content) }
  bot.replyImage = async (_event, buffer) => { images.push(buffer) }
  await bot.handleCourse({ message_type: 'private', user_id: '1', sender: {} }, '最近课程')
  assert.equal(images.length, 2)
  assert.match(texts.join('\n'), /跨 2 周/)
  for (const image of images) assert.equal(image.subarray(1, 4).toString(), 'PNG')
})

test('一周课表图片发送失败时给出这周的课程文字，其余周照常发图', async () => {
  const config = { value: { courses: { enabled: true, keywords: [], recentDays: 14 } } }
  const bot = new JiangysBot(config, {}, {}, {info(){},warn(){}}, {})
  const courses = ['2026-12-07','2026-12-14'].map((date,i)=>({
    date, course_name:['数据结构','离散数学'][i], start_time:'09:00', end_time:'10:30',
    room_name:'教学楼 A101', teacher_name:'陈老师',
  }))
  bot.courses = {
    allowed:()=>true, format:CourseService.prototype.format,
    query:async()=>({courses, _meta:{kind:'course',title:'最近课程',emoji:'📅',unit:'节',api:'AllCourse'}}),
  }
  let images=0
  bot.replyImage=async()=>{ if (++images===1) throw new Error('upload unavailable') }
  const texts=[]
  bot.reply=async(_event,text)=>{texts.push(text)}
  await bot.handleCourse({message_type:'private',user_id:'1',sender:{}},'最近课程')
  assert.equal(images,2)
  assert.equal(texts.length,2)
  assert.match(texts[0],/共 2 节，跨 2 周/)
  for (const detail of ['数据结构','2026-12-07','09:00-10:30','教学楼 A101','陈老师']) assert.ok(texts[1].includes(detail), detail)
  assert.doesNotMatch(texts.join('\n'),/离散数学|已发送课表图片|课程服务暂时不可用/)
})

test('固定模板回复保持完整，AI 回复最多三条短句且只记忆实际发出的内容', async () => {
  const sent = []
  const config = { value: { bot: { splitReply: true, maxSentenceLength: 20, sentenceIntervalMs: 0, nicknameBlockWords: [] }, napcat: { selfId: '100000003' }, memory: { selfMemory: false } } }
  const contexts = []; const store = { addContext(_event, _role, content) { contexts.push(content) }, increment: async () => {} }
  const onebot = { self: { user_id: '100000003' }, sendEvent: async (_event, message) => sent.push(message) }
  const bot = new JiangysBot(config, store, onebot, { info() {} }, {})
  const event = { message_type: 'private', user_id: '1', sender: {} }
  const long = '固'.repeat(120)
  await bot.reply(event, long, false)
  assert.equal(sent.length, 1)
  assert.equal(sent[0], long)
  sent.length = 0
  await bot.reply(event, '聊'.repeat(165), true)
  assert.ok(sent.length > 1)
  assert.ok(sent.every((message) => message.length <= 20))
  assert.ok(sent.length <= 3)
  assert.ok(sent.at(-1).endsWith('…'))
  assert.equal(contexts.at(-1), sent.join('\n'))
})

test('AI 判定为好感度意图时调用命令处理器', async () => {
  const config = { value: { bot: { enabled: true }, ai: {}, courses: {}, weather: {}, reminders: {}, napcat: {}, knowledgeBase: {}, memory: {} } }
  const store = { increment: async () => {}, addContext() {}, appendConversation: async () => {} }
  const bot = new JiangysBot(config, store, {}, { info() {}, warn() {} }, {})
  let called = 0
  bot.ai = { classifyIntent: async () => ({ intent: 'favorability', useMemory: false, useKnowledge: false }) }
  bot.handleCommand = async (_event, text) => { called += 1; return text === '我的好感度' }
  await bot.handleEvent({ post_type: 'message', message_type: 'private', user_id: '1', message: '我的好感度', sender: {} })
  assert.equal(called, 1)
})

test('知识库命中的群消息可不经 @ 触发，并 @ 回提问者', async () => {
  const sent = []
  const config = { value: { bot: { splitReply: false, nicknames: ['沐晚柠'], nicknameBlockWords: [], randomProbability: 0 }, napcat: { selfId: '100000003' }, memory: { selfMemory: false }, knowledgeBase: { enabled: true, groupAutoReply: true, groupAutoReplyThreshold: 0.24 }, favorability: {}, ai: {} } }
  const knowledgeBase = { status: () => ({ enabled: true, sources: 1, activeSources: 1 }), search: () => [{ score: 0.76, title: '算法协会介绍' }] }
  const store = { addContext() {}, increment: async () => {} }
  const onebot = { self: { user_id: '100000003' }, sendEvent: async (_event, message) => sent.push(message) }
  const bot = new JiangysBot(config, store, onebot, { info() {} }, {}, knowledgeBase)
  const event = { message_type: 'group', group_id: 100, user_id: 200, message: '算法协会是做什么的哇', sender: {} }
  assert.equal(bot.knowledgeTriggered(event, event.message), true)
  assert.equal(bot.shouldReply(event, event.message, true), true)
  await bot.reply(event, '请提交医院证明。', false, false, true)
  assert.equal(sent[0], '[CQ:at,qq=200] 请提交医院证明。')
})

test('普通群聊的低质量知识库伪命中不会自动回复', () => {
  assert.equal(isKnowledgeQuestion('呜，我这边信号不太好，稍后再试试～'), false)
  assert.equal(hasKnowledgeTopic('我不是把随机回复关了吗', [{ title: '协会介绍｜association' }]), false)
})

test('群聊 @ 机器人触发的回复会自动 @ 回用户', async () => {
  const sent = []
  const config = { value: { bot: { splitReply: false }, napcat: { selfId: '100000003' }, memory: { selfMemory: false } } }
  const store = { addContext() {}, increment: async () => {} }
  const onebot = { self: { user_id: '100000003' }, sendEvent: async (_event, message) => sent.push(message) }
  const bot = new JiangysBot(config, store, onebot, { info() {} }, {})
  await bot.reply({ message_type: 'group', group_id: 100, user_id: 200, message: '[CQ:at,qq=100000003]', sender: {} }, '我在。', false, false)
  assert.equal(sent[0], '[CQ:at,qq=200] 我在。')
})

test('群聊触发原因可区分真实 @ 与关闭的随机回复', () => {
  const config = { value: { bot: { nicknames: ['沐晚柠'], nicknameBlockWords: [], randomProbability: 0, randomMinLength: 1, randomIgnoreUsers: [], randomCooldownSeconds: 1 }, napcat: { selfId: '100000003' }, favorability: {}, ai: {} } }
  const bot = new JiangysBot(config, {}, { self: { user_id: '100000003' } }, { info() {} }, {})
  assert.equal(bot.replyTrigger({ message_type: 'group', group_id: 100, user_id: 200, message: '[CQ:at,qq=100000003]' }, '现在几点'), 'at')
  assert.equal(bot.replyTrigger({ message_type: 'group', group_id: 100, user_id: 200, message: '现在几点' }, '现在几点'), null)
})

test('私聊聊天达到每日上限后提醒且不再调用 AI', async () => {
  const user = { usage: 0, usageDate: '' }
  const config = { value: { bot: { dailyPrivateChatLimit: 1 }, favorability: {}, ai: {} } }
  const store = { mutateUser: async (_id, _name, mutate) => { mutate(user); return user }, getUser: async () => user }
  const bot = new JiangysBot(config, store, {}, { info() {}, warn() {} }, {})
  let aiCalls = 0
  bot.ai = { chat: async () => { aiCalls += 1; return '好的呀' } }
  const replies = []
  bot.reply = async (_event, content) => replies.push(content)
  const event = { message_type: 'private', user_id: '1', sender: {} }
  await bot.chat(event, '你好')
  await bot.chat(event, '再聊一句')
  assert.equal(aiCalls, 1)
  assert.deepEqual(replies, ['好的呀', '今日的聊天次数已经用完了嗷'])
  assert.equal(user.usage, 1)
})

test('群聊不受每人每日私聊聊天上限限制', async () => {
  const user = { usage: 0, usageDate: '' }
  const config = { value: { bot: { dailyPrivateChatLimit: 1 }, favorability: {}, ai: {} } }
  const store = { mutateUser: async (_id, _name, mutate) => { mutate(user); return user }, getUser: async () => user }
  const bot = new JiangysBot(config, store, {}, { info() {}, warn() {} }, {})
  let aiCalls = 0
  bot.ai = { chat: async () => { aiCalls += 1; return '好的呀' } }
  const replies = []
  bot.reply = async (_event, content) => replies.push(content)
  const event = { message_type: 'group', group_id: 100, user_id: '1', sender: {} }
  await bot.chat(event, '你好')
  await bot.chat(event, '再聊一句')
  assert.equal(aiCalls, 2)
  assert.deepEqual(replies, ['好的呀', '好的呀'])
})

test('查询次数按 已用/上限 格式回复', async () => {
  const config = { value: { bot: { dailyPrivateChatLimit: 30 }, reminders: {}, napcat: {}, ai: {} } }
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())
  const store = { getUser: async () => ({ usage: 12, usageDate: today }) }
  const bot = new JiangysBot(config, store, {}, { info() {}, warn() {} }, {})
  let text
  bot.reply = async (_event, content) => { text = content }
  await bot.handleCommand({ message_type: 'private', user_id: '1', sender: {} }, '查询次数')
  assert.equal(text, '今日已使用次数：12/30')
  bot.config.value.bot.dailyPrivateChatLimit = 0
  await bot.handleCommand({ message_type: 'private', user_id: '1', sender: {} }, '查询次数')
  assert.equal(text, '今日已使用次数：12（今日未设置上限）')
})

test('查询次数跨天后自动归零', async () => {
  const config = { value: { bot: { dailyPrivateChatLimit: 30 }, reminders: {}, napcat: {}, ai: {} } }
  const store = { getUser: async () => ({ usage: 12, usageDate: '2000-01-01' }) }
  const bot = new JiangysBot(config, store, {}, { info() {}, warn() {} }, {})
  let text
  bot.reply = async (_event, content) => { text = content }
  await bot.handleCommand({ message_type: 'private', user_id: '1', sender: {} }, 'sat.user_usage')
  assert.equal(text, '今日已使用次数：0/30')
})

test('私聊白名单内可按 QQ 单独设置上限，未设置的用户回退到全局默认', () => {
  const config = { value: { bot: { dailyPrivateChatLimit: 30, privateAllowUsers: ['100000005:5', '100000006:0', '100000007:测试用户:2', '999999999:无上限备注'] }, reminders: {}, napcat: {}, ai: {} } }
  const bot = new JiangysBot(config, {}, {}, { info() {}, warn() {} }, {})
  assert.equal(bot.privateChatLimitFor('100000005'), 5)
  assert.equal(bot.privateChatLimitFor('100000006'), 0)
  assert.equal(bot.privateChatLimitFor('100000007'), 2)
  assert.equal(bot.privateChatLimitFor('999999999'), 30)
  assert.equal(bot.privateChatLimitFor('888888888'), 30)
})

test('白名单里单独设置上限的用户按个人上限提醒，不再调用 AI', async () => {
  const user = { usage: 0, usageDate: '' }
  const config = { value: { bot: { dailyPrivateChatLimit: 30, privateAllowUsers: ['100001:1'] }, favorability: {}, ai: {} } }
  const store = { mutateUser: async (_id, _name, mutate) => { mutate(user); return user }, getUser: async () => user }
  const bot = new JiangysBot(config, store, {}, { info() {}, warn() {} }, {})
  let aiCalls = 0
  bot.ai = { chat: async () => { aiCalls += 1; return '好的呀' } }
  const replies = []
  bot.reply = async (_event, content) => replies.push(content)
  const event = { message_type: 'private', user_id: '100001', sender: {} }
  await bot.chat(event, '你好')
  await bot.chat(event, '再聊一句')
  assert.equal(aiCalls, 1)
  assert.deepEqual(replies, ['好的呀', '今日的聊天次数已经用完了嗷'])
})

test('群聊没有 @ 时课表、命令都不执行也不闲聊', async () => {
  const config = { value: { bot: { enabled: true, nicknames: ['沐晚柠'], nicknameBlockWords: [], privateEnabled: true, securityRefusal: '' }, ai: {}, courses: { enabled: true }, weather: { enabled: false }, reminders: { enabled: false }, napcat: { selfId: '100000003' }, knowledgeBase: { enabled: true, groupAutoReply: false }, memory: {}, extras: {} } }
  const store = { increment: async () => {}, addContext() {}, appendConversation: async () => {} }
  const bot = new JiangysBot(config, store, {}, { info() {}, warn() {} }, {})
  let courseCalls = 0; let commandCalls = 0; let weatherCalls = 0; let chatCalls = 0
  bot.ai = { classifyIntent: async () => { throw new Error('群聊未 @ 不应调用意图识别') } }
  bot.handleCourse = async () => { courseCalls += 1; return true }
  bot.handleCommand = async () => { commandCalls += 1; return true }
  bot.handleWeather = async () => { weatherCalls += 1; return true }
  bot.chat = async () => { chatCalls += 1 }
  const replies = []
  bot.reply = async (_event, content) => replies.push(content)
  const event = { post_type: 'message', message_type: 'group', group_id: 100, user_id: 200, message: '沐晚柠 明天什么课', sender: { nickname: '测试' } }
  await bot.handleEvent(event)
  assert.equal(courseCalls, 0)
  assert.equal(commandCalls, 0)
  assert.equal(weatherCalls, 0)
  assert.equal(chatCalls, 0)
  assert.deepEqual(replies, [])
})

test('群聊真正 @ 后普通课表问法照常执行', async () => {
  const config = { value: { bot: { enabled: true, nicknames: ['沐晚柠'], nicknameBlockWords: [], privateEnabled: true, securityRefusal: '' }, ai: {}, courses: { enabled: true }, weather: { enabled: false }, reminders: { enabled: false }, napcat: { selfId: '100000003' }, knowledgeBase: { enabled: true, groupAutoReply: false }, memory: {}, extras: {} } }
  const store = { increment: async () => {}, addContext() {}, appendConversation: async () => {} }
  const bot = new JiangysBot(config, store, {}, { info() {}, warn() {} }, {})
  const seen = []
  bot.ai = { classifyIntent: async () => 'course' }
  bot.handleCourse = async (_event, text) => { seen.push(text); return true }
  bot.handleCommand = async () => { throw new Error('不应走到命令') }
  await bot.handleEvent({ post_type: 'message', message_type: 'group', group_id: 100, user_id: 200, message: [{ type: 'at', data: { qq: '100000003' } }, { type: 'text', data: { text: '下节什么课' } }], sender: { nickname: '测试' } })
  assert.deepEqual(seen, ['下节什么课'])
})

test('AI 判为课程但规则未接住时用课表兜底而不是闲聊', async () => {
  const config = { value: { bot: { enabled: true, nicknames: [], nicknameBlockWords: [], privateEnabled: true, securityRefusal: '' }, ai: {}, courses: { enabled: true, allowedUsers: ['1'], onlyDirect: false, noPermissionText: '无权限', recentDays: 7, keywords: [] }, weather: { enabled: false }, reminders: { enabled: false }, napcat: {}, knowledgeBase: {}, memory: {}, extras: {} } }
  const store = { increment: async () => {}, addContext() {}, appendConversation: async () => {}, remember: async () => {} }
  const bot = new JiangysBot(config, store, {}, { info() {}, warn() {} }, {})
  let chatCalls = 0
  bot.ai = { classifyIntent: async () => ({ intent: 'course', useMemory: false, useKnowledge: false }) }
  bot.chat = async () => { chatCalls += 1 }
  bot.courses = {
    allowed: () => true,
    query: async () => ({ courses: [{ course_name: '高数', date: '2026-09-07', start_time: '14:00', end_time: '15:40', room_name: 'A101', teacher_name: '张老师' }], _meta: { kind: 'course', emoji: '📅', title: '今日剩余课程', unit: '节' } }),
    format: (payload) => `今日剩余课程：${payload.courses[0].course_name}`,
  }
  const replies = []
  bot.reply = async (_event, content) => replies.push(content)
  await bot.handleEvent({ post_type: 'message', message_type: 'private', user_id: '1', message: '下一门课是什么呀', sender: { nickname: '测试' } })
  assert.equal(chatCalls, 0)
  assert.deepEqual(replies, ['今日剩余课程：高数'])
})

test('提醒列表每条之间空一行，循环提醒带 🔁 标识', () => {
  const text = formatReminderList([
    { content: '交作业', dueAt: '2026-09-08T00:00:00.000Z' },
    { content: '早点休息', recurrence: { kind: 'daily', hour: 22, minute: 45 }, dueAt: '2026-09-08T14:45:00.000Z' },
  ])
  assert.match(text, /^你的提醒：\n\n1\. 交作业\n   下次：[\s\S]*?\n\n2\. 🔁 早点休息\n   下次：[\s\S]*?\n   循环：每天 22:45$/)
})

test('取消提醒后回复取消说明与整个剩余列表', async () => {
  const tasks = [
    { id: 'a', content: '交作业', dueAt: '2026-09-08T00:00:00.000Z' },
    { id: 'b', content: '开会', recurrence: { kind: 'weekly', weekdays: [1, 3], hour: 9, minute: 0 }, dueAt: '2026-09-08T01:00:00.000Z' },
    { id: 'c', content: '喝水', recurrence: { kind: 'daily', hour: 8, minute: 0 }, dueAt: '2026-09-09T00:00:00.000Z' },
  ]
  const config = { value: { bot: {}, reminders: { enabled: true }, napcat: {}, memory: {} } }
  const bot = new JiangysBot(config, {}, {}, { info() {}, warn() {} }, {})
  bot.reminders = {
    list: () => tasks,
    remove: async (_userId, index) => { const task = tasks[Number(index) - 1] || null; if (task) tasks.splice(tasks.indexOf(task), 1); return task },
  }
  const replies = []
  bot.reply = async (_event, content) => replies.push(content)
  await bot.handleReminder({ message_type: 'private', user_id: '1', sender: {} }, '取消提醒 2')
  assert.equal(replies.length, 1)
  assert.match(replies[0], /^已取消第 2 条：[\s\S]*｜开会[\s\S]*你的提醒：\n\n1\. 交作业\n   下次：[\s\S]*?\n\n2\. 🔁 喝水\n   下次：[\s\S]*?\n   循环：每天 08:00$/)
  assert.equal((replies[0].match(/开会/g) || []).length, 1)
})
