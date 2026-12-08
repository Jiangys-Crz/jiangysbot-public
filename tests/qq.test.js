import assert from 'node:assert/strict'
import { createCanvas } from '@napi-rs/canvas'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { QQBotClient, qqDisplayName } from '../src/qq.js'
import { atTargets, plainMessage } from '../src/utils.js'

const user = 'A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4'
const group = 'B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5'
const botId = '6158788878435714165'
const logger = { info() {}, warn() {}, error() {} }

class FakeSocket extends EventEmitter {
  sent = []
  readyState = 1
  send(raw) { this.sent.push(JSON.parse(raw)); this.emit('client-message') }
  server(payload) { this.emit('message', Buffer.from(JSON.stringify(payload))) }
  terminate() { this.readyState = 3; this.emit('close', 1006) }
}

test('QQ 官方网关鉴权、心跳、重连恢复、收发消息和保存目标', { timeout: 6000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-qq-'))
  const targetsFile = path.join(dir, 'targets.json')
  const config = { value: { qq: { appId: '123456', appSecret: 'testing' }, bot: { name: '测试机器人' } } }
  const sockets = []
  const notifications = new EventEmitter()
  const requests = []
  const client = new QQBotClient(config, logger, {
    targetsFile,
    openSocket(url) {
      assert.equal(url, 'wss://api.bot.qq.com/websocket/')
      const socket = new FakeSocket()
      sockets.push(socket)
      notifications.emit('socket')
      return socket
    },
    async fetchImpl(url, options) {
      const route = new URL(url).pathname
      const body = options.body ? JSON.parse(options.body) : undefined
      requests.push({ route, body, authorization: options.headers.Authorization })
      if (route === '/app/getAppAccessToken') return Response.json({ access_token: 'test-access-token', expires_in: '7200' })
      if (route === '/gateway') return Response.json({ url: 'wss://api.bot.qq.com/websocket/' })
      if (route === '/v2/users/' + user + '/info') return Response.json({ username:'私聊昵称' })
      if (route === '/v2/groups/' + group + '/info') return Response.json({ group_openid:group, group_name:'读书分享会' })
      if (route.endsWith('/files')) return Response.json({ file_info: 'test-image' })
      if (route.endsWith('/messages')) return Response.json({ id: 'sent', ext_info: { ref_idx: 'bot-reference' } })
      throw new Error('unexpected request')
    },
  })
  t.after(async () => {
    client.stop()
    await client.flushTargets()
    await fs.rm(dir, { recursive: true, force: true })
  })
  const events = []
  client.onEvent((event) => events.push(event))
  await client.init()
  const opened = once(notifications, 'socket')
  client.start()
  await opened
  const socket = sockets[0]
  assert.equal(client.status().connected, false)
  socket.server({ op: 10, d: { heartbeat_interval: 100 } })
  assert.deepEqual(socket.sent[0], { op: 2, d: { token: 'QQBot test-access-token', intents: 1 << 25, shard: [0, 1], properties: {} } })
  socket.server({ op: 0, s: 1, t: 'READY', d: { session_id: 'session', user: { id: botId, username: '沐晚柠' } } })
  assert.equal(client.status().connected, true)
  assert.equal(client.status().self.user_id, botId)
  await once(socket, 'client-message')
  assert.deepEqual(socket.sent[1], { op: 1, d: 1 })
  socket.server({ op: 11 })

  const privateEvent = { op: 0, s: 2, t: 'C2C_MESSAGE_CREATE', d: { id: 'private-id', author: { user_openid: user }, content: ' /help ' } }
  socket.server(privateEvent)
  socket.server({ ...privateEvent, s: 3 })
  const groupEvent = { op: 0, s: 4, t: 'GROUP_AT_MESSAGE_CREATE', d: {
    id: 'group-id', author: { member_openid: user, member_nickname: '小明' }, group_openid: group,
    content: ' /weather 上海 ', attachments: [{ content_type: 'image/jpeg', url: '//multimedia.nt.qq.com.cn/image' }],
    message_scene: { ext: ['msg_idx=group-reference'] },
  } }
  socket.server(groupEvent)
  await delay(0)
  assert.equal(events.length, 2)
  assert.equal(plainMessage(events[0].message), '/help')
  assert.equal(plainMessage(events[1].message), '/weather 上海')
  assert.deepEqual(atTargets(events[1].message), [botId])
  assert.equal(events[1].message.at(-1).data.url, 'https://multimedia.nt.qq.com.cn/image')

  await client.sendEvent(events[0], '第一句')
  await client.sendEvent(events[0], '第二句')
  await client.sendEvent(events[1], `[CQ:at,qq=${user}] 群聊回复`)
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aW9kAAAAASUVORK5CYII='
  await client.sendGroup(group, [{ type: 'image', data: { file: `base64://${image}` } }])
  await assert.rejects(client.sendPrivate('12345', '旧账号'), /OpenID/)
  const messageRequests = requests.filter(row => !row.route.endsWith('/info'))
  assert.deepEqual(messageRequests.map(({ route }) => route), [
    '/app/getAppAccessToken', '/gateway',
    `/v2/users/${user}/messages`, `/v2/users/${user}/messages`,
    `/v2/groups/${group}/messages`, `/v2/groups/${group}/files`, `/v2/groups/${group}/messages`,
  ])
  assert.deepEqual(requests[0].body, { appId: '123456', clientSecret: 'testing' })
  assert.ok(requests.slice(1).every((request) => request.authorization === 'QQBot test-access-token'))
  assert.deepEqual(messageRequests.slice(2, 6).map(({ body }) => body), [
    { msg_type: 0, content: '第一句', msg_id: 'private-id', msg_seq: 1 },
    { msg_type: 0, content: '第二句', msg_id: 'private-id', msg_seq: 2 },
    { msg_type: 0, content: '群聊回复', message_reference: { message_id: 'group-reference' }, msg_id: 'group-id', msg_seq: 1 },
    { file_type: 1, srv_send_msg: false, file_name: 'image.png', file_data: image },
  ])
  assert.deepEqual(requests.at(-1).body, { msg_type: 7, media: { file_info: 'test-image' } })

  const reconnected = once(notifications, 'socket')
  socket.server({ op: 7 })
  await reconnected
  sockets[1].server({ op: 10, d: { heartbeat_interval: 100 } })
  assert.deepEqual(sockets[1].sent[0], { op: 6, d: { token: 'QQBot test-access-token', session_id: 'session', seq: 4 } })
  sockets[1].server({ op: 0, s: 5, t: 'RESUMED' })
  assert.equal(client.status().connected, true)
  sockets[1].server({ ...groupEvent, s: 6, t: 'GROUP_MESSAGE_CREATE', d: {
    ...groupEvent.d, id: 'full-id', content: '<@ABABABABABABABABABABABABABABABAB> /help', mentions: [{ is_you: true, member_openid: 'ABABABABABABABABABABABABABABABAB' }], attachments: [],
  } })
  await delay(0)
  assert.deepEqual(atTargets(events[2].message), [botId])
  assert.equal(plainMessage(events[2].message), '/help')

  await client.flushTargets()
  const reloaded = new QQBotClient(config, logger, { targetsFile })
  await reloaded.init()
  assert.deepEqual(reloaded.knownTargets(), {private:[{id:user,name:'私聊昵称'}], group:[{id:group,name:'读书分享会'}], members:[{id:user,groupId:group,name:'小明'}]})
  assert.equal(requests.filter(row=>row.route.endsWith('/info')).length, 2)
})

test('QQ 接口处理 HTTP 200 业务失败并在 HTTP 401 续签访问凭证', async () => {
  const authorizations = []
  let tokenNumber = 0
  const client = new QQBotClient({ value: { qq: { appId: '123456', appSecret: 'testing' } } }, logger, {
    async fetchImpl(url, options) {
      if (url.endsWith('/app/getAppAccessToken')) return Response.json({ access_token: `token-${++tokenNumber}`, expires_in: 7200 })
      if (url.endsWith('/gateway')) return Response.json({ code: 100001 })
      authorizations.push(options.headers.Authorization)
      if (authorizations.length === 1) return Response.json({}, { status: 401 })
      return Response.json({ err_code: 40034005, trace_id: 'test-trace' })
    },
  })
  client.start()
  try {
    await assert.rejects(client.sendPrivate(user, '主动消息'), /错误码 40034005，trace test-trace/)
    assert.deepEqual(authorizations, ['QQBot token-1', 'QQBot token-2'])
    assert.equal(tokenNumber, 2)
    assert.match(client.status().error, /错误码 100001/)
  } finally {
    client.stop()
  }
})

test('私聊与群聊单独发送表情原图，素材上传和发送明确失败时降级', async () => {
  const gif = 'R0lGODlhAgACAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAgACAAAIBgABCAQQEAAh+QQBCgABACwAAAAAAgACAIEAAP8AAAAAAAAAAAAIBgABCAQQEAA7'
  const webp = 'UklGRoQAAABXRUJQVlA4WAoAAAACAAAAAQAAAQAAQU5JTQYAAAAAAAAAAABBTk1GKAAAAAAAAAAAAAEAAAEAAGQAAAJWUDhMDwAAAC8BQAAABxD9j/4HIqL/AQBBTk1GKAAAAAAAAAAAAAEAAAEAAGQAAABWUDhMDwAAAC8BQAAABxDR//4HIqL/AQA='
  const canvas = createCanvas(2,2)
  const originals = {gif, webp, png:canvas.toBuffer('image/png').toString('base64'), jpg:canvas.toBuffer('image/jpeg').toString('base64')}
  const meme = file => [{type:'smallMeme',data:{file:'base64://'+file,emoji:'👋'}}]
  const segment = meme(gif)
  const messages = [], uploads = []
  const rich = base => ({msg_type:7,media:{file_info:base+'/file-info'}})
  const privateBase = '/v2/users/'+user, groupBase = '/v2/groups/'+group
  let rejection = 0, rejectUpload = false, rejectGif = false, rejectActiveGroup = false
  const qq = new QQBotClient({value:{}}, logger, {async fetchImpl(address,options) {
    const url = new URL(address)
    assert.equal(url.origin, 'https://api.bot.qq.com')
    assert.equal(options.headers.Authorization, 'QQBot test-token')
    const body = JSON.parse(options.body)
    if (url.pathname.endsWith('/files')) {
      uploads.push({path:url.pathname,body})
      if (rejectGif && body.file_name==='meme.gif') return Response.json({code:850019},{status:400})
      return rejectUpload ? Response.json({code:304080},{status:400}) : Response.json({file_info:url.pathname.slice(0,-6)+'/file-info'})
    }
    assert.ok(url.pathname.endsWith('/messages'))
    messages.push({path:url.pathname,body})
    if (rejectActiveGroup && url.pathname===groupBase+'/messages' && !body.msg_id)
      return Response.json({code:40034105},{status:403})
    return rejection && body.msg_type === 7 ? Response.json({code:304080},{status:rejection}) : Response.json({id:'sent'})
  }})
  qq.connection = {appId:'fixture',controller:new AbortController(),references:new Map(),token:'test-token',tokenRefreshAt:Date.now()+60000}
  for (const [ext, file_data] of Object.entries(originals)) {
    await Promise.all([qq.sendPrivate(user,meme(file_data)), qq.sendGroup(group,meme(file_data))])
    for (const base of [privateBase,groupBase]) {
      assert.deepEqual(uploads.slice(-2).find(row=>row.path===base+'/files').body,{file_type:1,srv_send_msg:false,file_name:'meme.'+ext,file_data})
      assert.deepEqual(messages.slice(-2).find(row=>row.path===base+'/messages').body,rich(base))
    }
  }
  rejectGif = true
  await qq.sendPrivate(user,segment)
  assert.deepEqual(uploads.slice(-2).map(u => u.body.file_name),['meme.gif','image.png'])
  assert.ok(uploads.at(-1).body.file_data.startsWith('iVBOR'))
  assert.deepEqual(messages.at(-1).body,rich(privateBase))
  rejectGif = false
  rejectUpload = true
  const beforeUploadError = messages.length
  await qq.sendPrivate(user,segment)
  assert.equal(messages.length,beforeUploadError+1)
  assert.deepEqual(messages.at(-1).body,{msg_type:0,content:'👋'})
  rejectUpload = false
  const state = {sequence:0,messageTime:Date.now()}
  const context = {message_type:'group', group_id:group, user_id:user, message_id:'incoming', qqReference:'REFIDX_a', qqReply:{appId:'fixture',state}}
  const quiet = {unlinkedGroup:true}
  rejectActiveGroup = true
  await qq.sendEvent(context, `[CQ:at,qq=${user}] 第一条`)
  assert.deepEqual(messages.at(-1).body, {msg_type:0,content:'第一条',msg_id:'incoming',msg_seq:1,message_reference:{message_id:'REFIDX_a'}})
  await qq.sendEvent(context, '第二条', quiet)
  assert.deepEqual(messages.at(-1), {path:`/v2/groups/${group}/messages`,body:{msg_type:0,content:'第二条',msg_id:'incoming',msg_seq:2}})
  await qq.sendEvent(context, segment, quiet)
  assert.deepEqual(messages.at(-1).body,{...rich(groupBase),msg_id:'incoming',msg_seq:3})
  rejection = 403
  await qq.sendEvent(context, segment, quiet)
  assert.deepEqual(messages.slice(-2).map(m => m.body),[{...rich(groupBase),msg_id:'incoming',msg_seq:4},{msg_type:0,content:'👋',msg_id:'incoming',msg_seq:4}])
  assert.equal(state.sequence,4)
  await qq.sendEvent({...context, message_type:'private'},'私聊', quiet)
  assert.deepEqual(messages.at(-1),{path:`/v2/users/${user}/messages`,body:{msg_type:0,content:'私聊',msg_id:'incoming',msg_seq:5}})
  await assert.rejects(qq.sendEvent({...context, qqReply:{appId:'old',state}},'过期',quiet),/AppID 已变更/)
  const beforeDenied = messages.length
  await assert.rejects(qq.sendGroup(group,segment),/40034105/)
  assert.equal(messages.length,beforeDenied+1)
  assert.equal(messages.at(-1).body.msg_id,undefined)
  rejectActiveGroup = false
  rejection = 500
  const previous = messages.length
  await assert.rejects(qq.sendGroup(group, segment), /HTTP 500/)
  assert.equal(messages.length, previous + 1)
})

test('官方名与补录名各自持久化，群成员目录按群和 AppID 隔离', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'jiangys-qq-directory-'))
  t.after(()=>fs.rm(dir,{force:true,recursive:true}))
  const targetsFile = path.join(dir,'targets.json')
  const config = {value:{qq:{appId:'123456'}}}
  const qq = new QQBotClient(config,logger,{targetsFile})
  await fs.writeFile(targetsFile,JSON.stringify({'123456':{private:{[user]:{id:user,name:'旧昵称'}},group:{[group]:{id:group,name:''}}}}))
  await qq.init()
  const conn = {appId:'123456'}
  const group2 = 'C'.repeat(32)
  const member = 'D'.repeat(32)
  const observe = (groupId, person, extra={}) => qq.observeTarget(conn,{t:'GROUP_MESSAGE_CREATE',d:{group_openid:groupId,author:person,...extra}},{message_type:'group'})
  observe(group,{member_openid:user,member_nickname:'一群名片',username:'QQ昵称'},{
    mentions:[{member_openid:member,username:'被@成员'}, {member_openid:'E'.repeat(32),is_you:true}]
  })
  observe(group2,{member_openid:user},{group_name:'另一群'})
  const first = await qq.setTargetAlias('member',user,'管理员补录',group)
  assert.deepEqual(first,{id:user,groupId:group,name:'一群名片',officialName:'一群名片',alias:'管理员补录'})
  assert.equal((await qq.setTargetAlias('member',user,'二群名片',group2)).name,'二群名片')
  await qq.setTargetAlias('private',user,'私聊备注')
  await qq.setTargetAlias('group',group,'群备注')
  observe(group,{member_openid:user,username:'QQ 改昵称'})
  observe(group,{member_openid:user})
  assert.equal(qq.targetName('member',user,group),'一群名片')
  assert.equal(qq.targetName('member',user,group2),'二群名片')
  assert.equal(qq.targetName('private',member),'')
  assert.equal(qq.targetName('group',group),'群备注')
  assert.equal(qq.targetName('private',user),'旧昵称')
  observe(group,{member_openid:user,member_nickname:'新名片'},{group_name:'新群名'})
  assert.equal(qq.targetName('group',group),'新群名')
  await qq.flushTargets()
  const next = new QQBotClient(config,logger,{targetsFile})
  await next.init()
  assert.equal(next.targetName('member',user,group),'新名片')
  assert.equal(next.targetName('member',member,group),'被@成员')
  assert.equal(next.targetName('member',member,group2),'')
  assert.equal(next.knownTargets().private.length,1)
  await next.setTargetAlias('member',user,'',group2)
  assert.equal(next.targetName('member',user,group2),'')
  assert.equal((await next.setTargetAlias('private',user,'')).name,'旧昵称')
  await assert.rejects(next.setTargetAlias('member',member,'外群',group2),{status:404})
  await assert.rejects(next.setTargetAlias('private',member,'陌生人'),{status:404})
  await assert.rejects(next.setTargetAlias('member',member,'错群'),{status:400})
  await assert.rejects(next.setTargetAlias('group',group,'过'.repeat(101)),{status:400})
  config.value.qq.appId='987654'
  assert.equal(next.targetName('member',user,group),'')
  config.value.qq.appId='123456'
  next.observeTarget(conn,{t:'GROUP_DEL_ROBOT',d:{group_openid:group}})
  assert.equal(next.targetName('member',user,group),'')
  assert.equal(next.knownTargets().members.length,1)
  await next.flushTargets()
  assert.equal(qqDisplayName(user),'')
})

test('资料回读合并并发、优先较新网关名称；缺权限不反复请求；旧目录可自动补全', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'jiangys-qq-profiles-'))
  t.after(()=>fs.rm(dir,{force:true,recursive:true}))
  const targetsFile=path.join(dir,'targets.json')
  const config={value:{qq:{appId:'123456'}}}
  const qq=new QQBotClient(config,logger,{targetsFile})
  const conn=qq.connection={appId:'123456'}
  await qq.init()
  let reply, privateReads=0, groupReads=0
  qq.openApi=async (_conn,route)=>{
    if (route==='/v2/users/'+user+'/info') {
      privateReads++
      return new Promise(resolve=>{reply=resolve})
    }
    groupReads++
    throw Object.assign(new Error('无权限'),{qqCode:'11253'})
  }
  qq.observeTarget(conn,{t:'FRIEND_ADD',d:{openid:user}})
  const pending=qq.resolveTargetName('private',user)
  qq.observeTarget(conn,{t:'C2C_MESSAGE_CREATE',d:{author:{user_openid:user,username:'新的昵称'}}},{message_type:'private',user_id:user})
  reply({username:'先前资料'})
  assert.equal(await pending,'新的昵称')
  assert.equal(privateReads,1)
  qq.observeTarget(conn,{t:'GROUP_ADD_ROBOT',d:{group_openid:group}})
  assert.equal(await qq.resolveTargetName('group',group),'')
  qq.observeTarget(conn,{t:'GROUP_ADD_ROBOT',d:{group_openid:'A'.repeat(32)}})
  assert.equal(groupReads,1)
  await qq.flushTargets()
  const next=new QQBotClient(config,logger,{targetsFile})
  await next.init()
  next.connection={appId:'123456'}
  next.openApi=async (_conn,route)=>route.includes('/groups/')?{group_name:'资料群名'}:{username:'新的昵称'}
  const result=await next.refreshTargetNames()
  assert.ok(result.group.every(row=>row.name==='资料群名'))
})

test('补录写入失败不发布失败的修改，恢复之后可以写入并与网关更新共存', async t => {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'jiangys-qq-failure-'))
  t.after(()=>fs.rm(dir,{force:true,recursive:true}))
  const targetsFile=path.join(dir,'targets.json')
  const config={value:{qq:{appId:'123456'}}}
  const qq=new QQBotClient(config,logger,{targetsFile})
  const conn={appId:'123456'}
  qq.observeTarget(conn,{t:'FRIEND_ADD',d:{openid:user}})
  await qq.flushTargets()
  await fs.rename(targetsFile,targetsFile+'.backup')
  await fs.mkdir(targetsFile)
  await assert.rejects(qq.setTargetAlias('private',user,'不能落盘'))
  assert.equal(qq.targetName('private',user),'')
  await fs.rmdir(targetsFile)
  const first=qq.setTargetAlias('private',user,'可落盘')
  qq.observeTarget(conn,{t:'C2C_MESSAGE_CREATE',d:{author:{username:'正式名称'}}},{message_type:'private',user_id:user})
  await first
  await qq.flushTargets()
  const saved=JSON.parse(await fs.readFile(targetsFile,'utf8'))['123456'].private[user]
  assert.deepEqual(saved,{id:user,name:'正式名称',alias:'可落盘'})
})

test('批量补资料遵守群资料接口频率限制，未知目标不会触发官方请求', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangys-qq-profile-quota-'))
  t.after(() => fs.rm(dir, {force:true,recursive:true}))
  const config = {value:{qq:{appId:'123456'}}}
  const qq = new QQBotClient(config, logger, {targetsFile:path.join(dir,'targets.json')})
  const records = {}
  const ids = Array.from({length:35}, (_, index) => index.toString(16).padStart(32,'0'))
  for (const id of ids) records[id] = {id, name:''}
  qq.targets = {'123456':{group:records}}
  qq.connection = {appId:'123456'}
  let reads = 0
  qq.openApi = async () => { reads++; return {group_name:'资料名'} }
  await Promise.all(ids.map(id=>qq.resolveTargetName('group',id)))
  assert.equal(reads,30)
  assert.equal(await qq.resolveTargetName('private',ids[0]),'')
  assert.equal(await qq.resolveTargetName('member',ids[0],ids[1]),'')
  assert.equal(reads,30)
  await qq.flushTargets()
})

test('扫码校验先使用候选凭据访问腾讯网关，不占用当前机器人连接',async()=>{
  const requests=[]
  const client=new QQBotClient({value:{}},logger,{
    fetchImpl:async(address,options)=>{
      requests.push({address,auth:options.headers.Authorization,body:options.body})
      return Response.json(address.endsWith('/gateway') ? {url:'wss://gateway.qq.com/connect'} : {access_token:'candidate-token',expires_in:3600})
    },
    openSocket:()=>assert.fail('验证阶段不应开启连接'),
  })
  const active={appId:'10001',appSecret:'old-test'}
  client.connection=active
  await client.verifyCredentials({appId:'10002',appSecret:'scan-test'})
  assert.equal(JSON.parse(requests[0].body).appId,'10002')
  assert.equal(requests[1].auth,'QQBot candidate-token')
  assert.equal(client.connection,active)
  assert.equal(active.token,undefined)
  client.fetch=async()=>Response.json({code:10004,message:'sensitive sample'})
  await assert.rejects(client.verifyCredentials({appId:'10002',appSecret:'scan-test'}),e=>e.status===502 && !/sensitive|scan-test/.test(e.message))
  assert.equal(client.connection,active)
})
