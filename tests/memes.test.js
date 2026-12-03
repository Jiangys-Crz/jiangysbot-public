import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createCanvas } from '@napi-rs/canvas'
import { MemeStore, decodeMemeImage, isMemeRequest, memeEmoji, stripMemeActions } from '../src/memes.js'
import { JiangysBot } from '../src/bot.js'
import { AIService } from '../src/ai.js'
import { defaults } from '../src/config.js'
import { normalizeQQMessage } from '../src/qq.js'

function image(color) { const canvas = createCanvas(2, 2); const ctx = canvas.getContext('2d'); ctx.fillStyle = color; ctx.fillRect(0, 0, 2, 2); return `data:image/png;base64,${canvas.toBuffer('image/png').toString('base64')}` }
test('批量表情包编号、去重、标签修改、并发保存和删除后不复用编号', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-memes-')); t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const store = await new MemeStore({ dir }).init()
  const red = { image: image('red'), name: '开心', tags: ['开心', '祝贺'], meaning: '高兴时庆祝' }; const blue = { image: image('blue'), name: '安慰', tags: '安慰，支持', meaning: '认真安慰难过的人' }
  const result = await store.addBatch([red, blue, red]); assert.deepEqual(result.map((item) => item.id), [1, 2, 1])
  assert.equal(store.list().length, 2)
  assert.ok((await store.buffer(1)).subarray(1, 4).equals(Buffer.from('PNG')))
  assert.equal(store.candidates('开心庆祝')[0].id, 1)
  await store.update(1, { enabled: false }); assert.deepEqual(store.candidates('开心').map((item) => item.id), [2])
  await store.remove(1)
  const reloaded = await new MemeStore({ dir }).init()
  const [a, b] = await Promise.all([reloaded.addBatch([red]), reloaded.addBatch([{ image: image('green') }])])
  assert.deepEqual([a[0].id, b[0].id], [3, 4])
  assert.equal(reloaded.candidates('随便').some((item) => item.id === 4), false)
  const saved = await new MemeStore({ dir }).init(); assert.equal(saved.list().length, 3)
  await assert.rejects(saved.addBatch([blue, { image: 'data:image/png;base64,aGVsbG8=' }]), { status: 400 })
  assert.equal(saved.list().length, 3)
  assert.throws(() => decodeMemeImage('data:image/svg+xml;base64,PHN2Zz4='), { status: 400 })
})

test('表情概率为0不触发，触发后模型未选中或失败也发送最接近的一张', async () => {
  const config = { value: { memes: { enabled: true, probability: 0 }, bot: {} } }
  const sent = []; const bot = new JiangysBot(config, { getContext: () => [], addContext() {}, appendConversation: async () => {} }, {}, { warn() {} }, {})
  let choices = 0
  bot.ai = { selectMeme: async () => { choices += 1; return 1 } }
  bot.memes = { candidates: () => [{ id: 1 }], find: () => ({ enabled: true, meaning: '庆祝' }), buffer: async () => Buffer.from('meme') }
  bot.replyImage = async (_event, buffer) => sent.push(buffer.toString())
  await bot.maybeReplyMeme({}, '好耶', '恭喜'); assert.equal(choices, 0)
  config.value.memes.probability = 1
  await bot.maybeReplyMeme({}, '好耶', '恭喜'); assert.deepEqual(sent, ['meme'])
  bot.ai.selectMeme = async () => null
  await bot.maybeReplyMeme({}, '没有完全匹配的', '选最接近的'); assert.equal(sent.length, 2)
  bot.ai.selectMeme = async () => { throw new Error('模型离线') }
  await bot.maybeReplyMeme({}, '你好', '你好呀'); assert.equal(sent.length, 3)
  bot.memes.candidates = () => []
  await bot.maybeReplyMeme({}, '你好', '你好呀'); assert.equal(sent.length, 3)
  bot.memes.candidates = () => [{ id: 1 }]; bot.memes.find = () => ({ enabled: false })
  await bot.maybeReplyMeme({}, '你好', '你好呀'); assert.equal(sent.length, 3)
})

test('群聊与私聊共用表情开关及概率，图片分别发送到当前群或当前QQ', async () => {
  const config = { value: { memes: { enabled: true, probability: 1 }, bot: {}, napcat: {} } }
  const sent = []; const onebot = {
    sendPrivate: async (userId, message) => sent.push({ type: 'private', target: userId, message }),
    sendGroup: async (groupId, message) => sent.push({ type: 'group', target: groupId, message }),
    sendEvent(event, message) { return event.message_type === 'group' ? this.sendGroup(event.group_id, message) : this.sendPrivate(event.user_id, message) },
  }
  const bot = new JiangysBot(config, { getContext: () => [], addContext() {}, appendConversation: async () => {} }, onebot, { info() {}, warn() {} }, {})
  bot.ai = { selectMeme: async () => null }
  bot.memes = { candidates: () => [{ id: 1 }], find: () => ({ enabled: true, meaning: '打招呼' }), buffer: async () => Buffer.from('meme') }
  const events = [{ message_type: 'private', user_id: '12345' }, { message_type: 'group', user_id: '12345', group_id: '67890' }]
  for (const event of events) await bot.maybeReplyMeme(event, '你好', '你好呀')
  assert.deepEqual(sent.map(({ type, target }) => ({ type, target })), [{ type: 'private', target: '12345' }, { type: 'group', target: '67890' }])
  assert.ok(sent.every(({ message }) => message[0].type === 'image' && message[0].data.file === 'base64://bWVtZQ=='))
  assert.ok(sent.every(({ message }) => message[0].data.sub_type === 1 && message[0].data.summary === '[表情包]'))
  config.value.memes.enabled = false
  for (const event of events) await bot.maybeReplyMeme(event, '你好', '你好呀')
  config.value.memes.enabled = true; config.value.memes.probability = 0
  for (const event of events) await bot.maybeReplyMeme(event, '你好', '你好呀')
  assert.equal(sent.length, 2)
})

test('识别主动索要表情包，排除禁止发图和询问操作方法', () => {
  assert.equal(isMemeRequest('给我发个小表情'), true)
  assert.equal(isMemeRequest('别发小表情'), false)
  assert.equal(memeEmoji({ name: '打招呼', tags: ['开心'], meaning: '挥手' }), '👋')
  assert.equal(memeEmoji({ name: '开发者👩🏽‍💻' }), '👩🏽‍💻')
  assert.equal(memeEmoji({ name: '素材 23' }), '🙂')
  for (const text of ['发一个你最喜欢的表情包', '给我发个表情包', '来张开心的表情包', '能不能发一个表情包呀', '用表情包回复我', '你最喜欢的表情包发给我看看']) assert.equal(isMemeRequest(text), true, text)
  for (const text of ['不要发表情包', '别再发一个表情包了', '不用表情包回复', '怎么发送表情包', '如何上传表情包', '我喜欢收藏表情包', '你好']) assert.equal(isMemeRequest(text), false, text)
})

function requestFixture() {
  const config = { value: structuredClone(defaults) }
  config.value.bot.privateAllowUsers = ['12345']; config.value.napcat = { selfId: '99999' }
  config.value.favorability.enabled = false; config.value.reminders.enabled = false; config.value.courses.enabled = false; config.value.weather.enabled = false
  config.value.memes = { enabled: true, probability: 0 }
  const sent = []; const contexts = []
  const store = {
    getContext: () => [], addContext(_event, role, content) { contexts.push({ role, content }) }, appendConversation: async () => {}, remember: async () => {}, increment: async () => {},
    getUser: async () => ({ usage: 0 }), mutateUser: async (_id, _name, change) => change({ usage: 0 }),
  }
  const onebot = {
    sendPrivate: async (target, message) => sent.push({ type: 'private', target, message }),
    sendGroup: async (target, message) => sent.push({ type: 'group', target, message }),
    sendEvent(event, message) { return event.message_type === 'group' ? this.sendGroup(event.group_id, message) : this.sendPrivate(event.user_id, message) },
  }
  const bot = new JiangysBot(config, store, onebot, { info() {}, warn() {}, error(error) { throw new Error(error) } }, {})
  bot.waitBeforeSend = async () => 0
  bot.ai = { classifyIntent: async () => null, chat: async () => { throw new Error('主动发图不应生成文字占位符') }, selectMeme: async () => 12 }
  bot.memes = { candidates: () => [{ id: 12 }], find: () => ({ enabled: true, meaning: '卡通角色开心挥手' }), buffer: async () => Buffer.from('actual-meme') }
  return { bot, config, sent, contexts }
}

test('私聊与群聊@主动索要最喜欢的表情包，概率为0也各发送一张真实图片', async () => {
  const { bot, sent } = requestFixture()
  const event = { post_type: 'message', user_id: '12345', sender: {}, message: '发一个你最喜欢的表情包' }
  await bot.handleEvent({ ...event, message_type: 'private' })
  await bot.handleEvent({ ...event, message_type: 'group', group_id: '67890', message: [{ type: 'at', data: { qq: '99999' } }, { type: 'text', data: { text: event.message } }] })
  assert.deepEqual(sent.map(({ type, target }) => ({ type, target })), [{ type: 'private', target: '12345' }, { type: 'group', target: '67890' }])
  assert.ok(sent.every(({ message }) => Array.isArray(message) && message.length === 1 && message[0].type === 'image' && message[0].data.file === `base64://${Buffer.from('actual-meme').toString('base64')}`))
  assert.ok(sent.every(({ message }) => message[0].data.sub_type === 1))
  await bot.handleEvent({ ...event, message_type: 'group', group_id: '67890' })
  await bot.handleEvent({ ...event, message_type: 'private', user_id: '54321' })
  assert.equal(sent.filter(({ message }) => Array.isArray(message)).length, 2)
})

test('主动发图仍遵守总开关，空库或发图失败时给出真实结果', async () => {
  const { bot, config, sent } = requestFixture()
  const event = { message_type: 'private', user_id: '12345', sender: {} }
  config.value.memes.enabled = false
  await bot.chat(event, '发一个你最喜欢的表情包')
  assert.equal(sent.at(-1).message, '表情包功能还没开启。')
  config.value.memes.enabled = true; bot.memes.candidates = () => []
  await bot.chat(event, '来张开心的表情包')
  assert.equal(sent.at(-1).message, '暂时没能发出表情包。')
  bot.memes.candidates = () => [{ id: 12 }]; bot.memes.buffer = async () => { throw new Error('图片文件丢失') }
  await bot.chat(event, '用表情包回复我')
  assert.equal(sent.at(-1).message, '暂时没能发出表情包。')
  assert.equal(sent.length, 3)
})

test('官方群连续 @ /meme 和来一张表情包时，两条入站消息各自得到一张图', async () => {
  const { bot } = requestFixture()
  const event = (id, content) => normalizeQQMessage({t:'GROUP_AT_MESSAGE_CREATE', d:{
    id, content, group_openid:'A'.repeat(32), author:{member_openid:'B'.repeat(32)},
  }},'1900000000')
  const sent = []
  bot.onebot.sendEvent = async (source, message, options) => {
    sent.push({id:source.message_id, type:message[0].type, quiet:options.unlinkedGroup})
  }
  bot.ai.complete = async () => [{function:{name:'meme',arguments:'{}'}}]
  let releaseFirst, enteredFirst
  const waiting = new Promise(resolve => { releaseFirst = resolve })
  const entered = new Promise(resolve => { enteredFirst = resolve })
  const requests = []
  bot.ai.selectMeme = async (_items, message) => {
    requests.push(message)
    if (requests.length === 1) { enteredFirst(); await waiting }
    return 12
  }
  const first = bot.handleEvent(event('slash','/meme'))
  await entered
  try { await bot.handleEvent(event('natural','来一张表情包')) }
  finally { releaseFirst(); await first }
  assert.deepEqual(sent, [
    {id:'natural',type:'smallMeme',quiet:true},
    {id:'slash',type:'smallMeme',quiet:true},
  ])
  assert.equal(requests[1],'来一张表情包')
})

test('发图占位符及被换行截断的版本在分句前移除，保留实际对话文字', async () => {
  assert.equal(stripMemeActions('[发送表情包 #12：卡通角色]'), '')
  assert.equal(stripMemeActions('[发送表情包 #12：卡通角色'), '')
  assert.equal(stripMemeActions('好耶！\n[发送表情包\n#12：卡通角色]\n一起开心。'), '好耶！\n\n一起开心。')
  const { bot, sent } = requestFixture(); const event = { message_type: 'private', user_id: '12345' }
  assert.equal(await bot.reply(event, '[发送表情包 #12：卡通角色'), '')
  assert.equal(sent.length, 0)
  await bot.reply(event, '好耶！[发送表情包 #12：卡通角色]')
  assert.equal(sent.length, 1); assert.equal(sent[0].message, '好耶！')
})

test('聊天上下文跳过历史发图动作记录，模型复述的占位符也不会成为回复', async () => {
  const config = { value: structuredClone(defaults) }
  const store = { getUser: async () => ({}), searchMemories: async () => [], currentFavorability: () => 50, channelScope: () => 'test', getContext: () => [
    { role: 'assistant', content: '[发送表情包 #12：卡通角色]' },
    { role: 'assistant', content: '[发送表情包 #12：卡通角色' },
    { role: 'assistant', content: '好呀。[发送表情包 #12：卡通角色]' },
  ] }
  const ai = new AIService(config, store, { info() {}, warn() {} })
  const { messages } = await ai.buildMessages({ user_id: '12345' }, '你好', { useKnowledge: false })
  assert.deepEqual(messages.filter(({ role }) => role === 'assistant').map(({ content }) => content), ['好呀。'])
  ai.complete = async () => '[发送表情包 #12：卡通角色'
  assert.equal(await ai.chat({ user_id: '12345' }, '你好', { useKnowledge: false }), '')
  ai.complete = async () => '好呀。[发送表情包 #12：卡通角色]'
  assert.equal(await ai.chat({ user_id: '12345' }, '你好', { useKnowledge: false }), '好呀。')
})

test('收藏表情使用NapCat子类型和名称摘要，GIF原始内容保留，普通图片不加子类型', async () => {
  const { bot, sent } = requestFixture()
  const event = { message_type: 'private', user_id: '12345' }
  const gif = Buffer.from('GIF89a-original-animation')
  await bot.replyImage(event, gif, { sticker: true, summary: '开心猫猫' })
  assert.deepEqual(sent[0].message, [{ type: 'image', data: { file: `base64://${gif.toString('base64')}`, sub_type: 1, summary: '[开心猫猫]' } }])
  await bot.replyImage(event, Buffer.from('course-image'))
  assert.deepEqual(sent[1].message, [{ type: 'image', data: { file: `base64://${Buffer.from('course-image').toString('base64')}` } }])
})

test('官方 QQ 从已选素材发小表情，普通课表图片走原有图片路径', async () => {
  const { bot, sent } = requestFixture()
  for (const event of [{ message_type: 'private', user_id: '12345' }, { message_type: 'group', group_id: '67890', user_id: '12345' }]) {
    event.qqOfficial = true
    assert.equal(await bot.maybeReplyMeme(event, '给我一个挥手的小表情', '', { force: true }), true)
    assert.deepEqual(sent.at(-1).message, [{ type: 'smallMeme', data: { file: 'base64://' + Buffer.from('actual-meme').toString('base64'), emoji: '👋' } }])
    await bot.replyImage(event, Buffer.from('course'))
    assert.deepEqual(sent.at(-1).message, [{ type: 'image', data: { file: 'base64://' + Buffer.from('course').toString('base64') } }])
  }
})

test('同一入站消息只允许第一条文字提及用户，跨回复调用、分句和并发均共享状态', async () => {
  const {bot, config} = requestFixture()
  const group = state => ({
    message_type:'group', user_id:'12345', group_id:'67890', self_id:'99999', qqOfficial:true,
    message:[{type:'at',data:{qq:'99999'}}], qqReply:{state}, sender:{},
  })
  const messages = []
  const first = group({})
  let release
  const waiting = new Promise(resolve => { release = resolve })
  bot.onebot.sendEvent = async (event, text, options) => {
    messages.push({text, options})
    if (text.endsWith('第一条。')) await waiting
  }
  const single = bot.reply(first, '第一条。', false)
  const later = bot.reply({...first}, '[CQ:at,qq=all]第二条。', false)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(messages.map(m => m.text),['[CQ:at,qq=12345] 第一条。'])
  release(); await Promise.all([single,later])
  assert.deepEqual(messages.at(-1), {text:'第二条。',options:{unlinkedGroup:true}})
  config.value.bot.splitReply = true
  await bot.reply(group({}),'新一轮。第二句。')
  assert.deepEqual(messages.slice(-2).map(m => [m.text,m.options.unlinkedGroup]),[['[CQ:at,qq=12345] 新一轮。',false],['第二句。',true]])
})

test('表情或图片为本轮首条时，所有表情和接下来的文字均不提及用户', async () => {
  for (const scenario of ['sticker', 'empty', 'missing', 'image', 'emoji']) {
    const {bot} = requestFixture()
    const event = {message_type:'group',user_id:'12345',group_id:'67890',self_id:'99999',qqOfficial:true,message:[{type:'at',data:{qq:'99999'}}]}
    const messages = []
    bot.onebot.sendEvent = async (_,content,options) => { messages.push({content,options}) }
    if (scenario === 'empty') bot.memes.candidates = () => []
    if (scenario === 'missing') bot.memes.buffer = async () => { throw new Error('missing file') }
    if (scenario === 'image') await bot.replyImage(event,Buffer.from('course'))
    else if (scenario === 'emoji') await bot.reply(event,'👩🏻‍💻🇨🇳1️⃣',false)
    else assert.equal(await bot.maybeReplyMeme(event,'发表情包','',{force:true}),true)
    await bot.reply(event,'还有一件事。',false)
    assert.equal(messages.length,2)
    assert.ok(messages.every(m => m.options.unlinkedGroup === true && !JSON.stringify(m.content).includes('CQ:at')))
  }
})
