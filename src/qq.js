import path from 'node:path'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import WebSocket from 'ws'
import { qqCredentials } from './config.js'
import { memeEmoji } from './memes.js'
import { safeImageSource } from './message-images.js'
import { DATA_DIR, isQQOpenId, readJson, writeJson } from './utils.js'

const API = 'https://api.bot.qq.com'
const INTENTS = 1 << 25
const REQUEST_TIMEOUT = 15000
const REPLY_TTL = 60 * 60 * 1000
const MAX_LOCAL_IMAGE_BYTES = 5 * 1024 * 1024
const LOG = 'adapter/qq'

export function qqDisplayName(value) {
  if (typeof value !== 'string') return ''
  const name = value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, ' ').replace(/\s+/gu, ' ').trim()
  if (!name || isQQOpenId(name) || /^(?:未知(?:用户|群聊|群成员)?|未命名(?:用户|群聊|群成员)?|undefined|null)$/i.test(name)) return ''
  return [...name].slice(0,100).join('')
}

function targetRecord(directory, type, id, groupId) {
  if (!isQQOpenId(id) || (type === 'member' && !isQQOpenId(groupId))) return undefined
  if (type === 'member') return directory?.members?.[groupId]?.[id]
  if (type === 'private' || type === 'group') return directory?.[type]?.[id]
}

function profileCache(connection) {
  return connection.profiles ??= {pending:new Map(), retryAfter:new WeakMap(), disabled:{}, recent:{}}
}

function displayTarget(record, groupId) {
  if (!record) return undefined
  const officialName = qqDisplayName(record.name)
  const alias = qqDisplayName(record.alias)
  return {id:record.id, ...(groupId ? {groupId} : {}), name:officialName || alias, ...(alias ? {officialName, alias} : {})}
}

function mentionTarget(value, selfId) {
  if (value?.is_you === true) return selfId
  if (value?.scope === 'all') return 'all'
  return value?.member_openid || value?.id || ''
}

function contentSegments(content, mentions) {
  const text = String(content || '').replace(/<@!?([a-zA-Z0-9]+)>/g, (tag, id) => {
    if (mentions.has(id)) return ''
    return tag
  }).trim()
  return [
    ...[...new Set(mentions.values())].map((qq) => ({ type: 'at', data: { qq } })),
    { type: 'text', data: { text } },
  ]
}

function attachmentSegments(attachments) {
  return (Array.isArray(attachments) ? attachments : []).flatMap((attachment) => {
    const url = String(attachment?.url || '')
    const source = /^\/\//.test(url) ? `https:${url}` : url
    return /^image\//i.test(attachment?.content_type || '') && /^https?:\/\//.test(source) && safeImageSource(source)
      ? [{ type: 'image', data: { url: source } }] : []
  })
}

function sceneValue(data, key) {
  const fields = data.message_scene?.ext
  const prefix = `${key}=`
  return Array.isArray(fields) ? fields.find((value) => typeof value === 'string' && value.startsWith(prefix))?.slice(prefix.length) || '' : ''
}

export function normalizeQQMessage(payload, selfId) {
  const group = ['GROUP_AT_MESSAGE_CREATE', 'GROUP_MESSAGE_CREATE'].includes(payload.t)
  if (!group && payload.t !== 'C2C_MESSAGE_CREATE') return null
  const data = payload.d || {}
  const author = data.author || {}
  const id = group ? author.member_openid || author.id : author.user_openid || author.id
  if (author.bot || !isQQOpenId(id) || (group && !isQQOpenId(data.group_openid)) || typeof data.id !== 'string' || !data.id) return null
  const name = (group && qqDisplayName(author.member_nickname)) || qqDisplayName(author.username)
  const mentions = new Map()
  if (group) {
    for (const mention of Array.isArray(data.mentions) ? data.mentions : []) {
      const id = mentionTarget(mention, selfId)
      if (id) mentions.set(mention.member_openid || mention.id || id, id)
    }
    if (payload.t === 'GROUP_AT_MESSAGE_CREATE' && selfId) mentions.set(selfId, selfId)
  }
  const message = [
    ...contentSegments(data.content, mentions),
    ...attachmentSegments(data.attachments),
  ]
  const referencedId = !group && sceneValue(data,'ref_msg_idx')
  const referenced = referencedId && Array.isArray(data.msg_elements) &&
    data.msg_elements.find(item=>item?.msg_idx===referencedId && typeof item.content==='string')
  return {
    qqOfficial: true, post_type: 'message', message_type: group ? 'group' : 'private',
    self_id: selfId, user_id: id, ...(group ? { group_id: data.group_openid } : {}),
    message_id: data.id, sender: { user_id: id, nickname: name, ...(group ? { card: name } : {}) },
    message, raw_message: String(data.content || ''),
    ...(referenced && {quotedText:referenced.content.slice(0,5000)}),
    qqReference: sceneValue(data, 'msg_idx'),
  }
}

function apiError(action, status, data, traceHeader) {
  const code = String(data?.err_code ?? data?.code ?? '').replace(/[^0-9-]/g, '')
  const trace = String(data?.trace_id || traceHeader || '')
  const details = [`HTTP ${status}`, code && `错误码 ${code}`, /^[a-z0-9-]{1,96}$/i.test(trace) && `trace ${trace}`].filter(Boolean)
  const credentialsInvalid = ['100007', '100016', '10004'].includes(code)
  const hint = action === '获取访问凭证' && credentialsInvalid ? '，请核对 AppID 和 AppSecret' : ''
  return Object.assign(new Error(`QQ 官方接口${action}失败（${details.join('，')}）${hint}`), { status, qqCode: code })
}

function parseMessage(message, type, event) {
  if (typeof message === 'string') {
    const mention = /^\[CQ:at,qq=([0-9A-Fa-f]{32})\]\s*/.exec(message)
    if (mention && type === 'group' && mention[1] === event?.user_id) {
      return [textBody(message.slice(mention[0].length), event.qqReference)]
    }
    return [textBody(message)]
  }
  if (!Array.isArray(message)) throw new Error('QQ 消息内容无效')
  return message.map((segment) => {
    if (segment?.type === 'text') return textBody(String(segment.data?.text || ''))
    if (segment?.type === 'image') return { image: segment.data?.file || segment.data?.url }
    if (segment?.type === 'smallMeme') return { image: segment.data?.file, emoji: memeEmoji({ name: segment.data?.emoji }) }
    throw new Error('QQ 消息包含暂不支持的消息类型')
  })
}

function textBody(content, reference) {
  return {
    msg_type: 0, content,
    ...(reference ? { message_reference: { message_id: reference } } : {}),
  }
}

async function imageBody(value) {
  const source = safeImageSource(value)
  if (!source) throw new Error('QQ 图片需要有效的 HTTP(S) 链接或本地图片数据')
  if (!source.startsWith('data:')) return { url: source }
  let bytes = Buffer.from(source.slice(source.indexOf(',') + 1), 'base64')
  if (!bytes.length || bytes.length > MAX_LOCAL_IMAGE_BYTES) throw new Error('QQ 本地图片必须小于 5 MB')
  let fileName = 'image.png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8) fileName = 'image.jpg'
  else if (!bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    const image = await loadImage(bytes)
    if (image.width * image.height > 16000000) throw new Error('QQ 图片尺寸过大')
    const canvas = createCanvas(image.width, image.height)
    canvas.getContext('2d').drawImage(image, 0, 0)
    bytes = canvas.toBuffer('image/png')
    if (bytes.length > MAX_LOCAL_IMAGE_BYTES) throw new Error('QQ 图片转换后超过 5 MB')
  }
  return { file_name: fileName, file_data: bytes.toString('base64') }
}

function memeImageBody(value) {
  const source = safeImageSource(value)
  if (!source?.startsWith('data:')) throw new Error('QQ 小表情需要本地图片')
  const bytes = Buffer.from(source.slice(source.indexOf(',') + 1), 'base64')
  if (!bytes.length || bytes.length > MAX_LOCAL_IMAGE_BYTES) throw new Error('QQ 小表情大小无效')
  let type
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) type = 'png'
  else if (bytes[0] === 0xff && bytes[1] === 0xd8) type = 'jpeg'
  else if (/^GIF8[79]a/.test(bytes.subarray(0, 6).toString())) type = 'gif'
  else if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') type = 'webp'
  if (!type) throw new Error('QQ 小表情格式无效')
  return { file_name: `meme.${type === 'jpeg' ? 'jpg' : type}`, file_data: source.slice(source.indexOf(',') + 1) }
}

export class QQBotClient {
  constructor(config, logger, { fetchImpl = fetch, openSocket = (url) => new WebSocket(url, { handshakeTimeout: REQUEST_TIMEOUT, maxPayload: 4 * 1024 * 1024 }), targetsFile = path.join(DATA_DIR, 'qq-targets.json') } = {}) {
    this.config = config
    this.logger = logger
    this.fetch = fetchImpl
    this.openSocket = openSocket
    this.targetsFile = targetsFile
    this.targets = {}
    this.targetsSave = Promise.resolve()
    this.listeners = new Set()
    this.connection = null
    this.connectedAt = null
    this.error = ''
  }
  async init() {
    this.targets = (await readJson(this.targetsFile, {})) || {}
  }
  async flushTargets() {
    await Promise.all(this.connection?.profiles?.pending.values() || [])
    await this.targetsSave
  }
  get self() { return this.connection?.self || null }
  get connected() { return Boolean(this.connectedAt) }
  get canSendActive() { return Boolean(this.connection) }
  status() {
    return {
      connected: this.connected, connectedAt: this.connectedAt, self: this.connected ? this.self : null,
      endpoint: this.connection?.endpoint || API, error: this.error,
    }
  }
  onEvent(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  start() {
    if (this.connection) return
    const { appId, appSecret } = qqCredentials(this.config.value)
    if (!/^\d+$/.test(appId) || !appSecret) {
      this.error = '请在连接设置中扫码绑定 QQ 机器人，或填写有效的 AppID 和 AppSecret'
      return
    }
    const connection = {
      appId, appSecret, controller: new AbortController(), attempts: 0,
      socket: null, seq: null, sessionId: '', self: null,
      messages: new Map(), references: new Map(),
    }
    this.error = ''
    this.connection = connection
    void this.connect(connection)
  }
  stop() {
    const connection = this.connection
    this.connection = null
    this.connectedAt = null
    if (!connection) return
    connection.controller.abort()
    clearTimeout(connection.retryTimer)
    clearTimeout(connection.handshakeTimer)
    clearInterval(connection.heartbeatTimer)
    connection.socket?.terminate()
  }
  restart() { this.stop(); this.start() }
  reconfigure() {
    const { appId, appSecret } = qqCredentials(this.config.value)
    if (appId !== this.connection?.appId || appSecret !== this.connection?.appSecret) this.restart()
  }
  async request(connection, route, body, token = '') {
    const signal = AbortSignal.any([connection.controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT)])
    try {
      const response = await this.fetch(API + route, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(token ? { Authorization: `QQBot ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error', signal,
      })
      const data = await response.json().catch(() => null)
      return { status: response.status, ok: response.ok, data, trace: response.headers.get('x-tps-trace-id') }
    } catch {
      throw new Error('请求 QQ 官方接口失败，请检查网络连接')
    }
  }
  async getToken(connection) {
    if (connection.token && Date.now() < connection.tokenRefreshAt) return connection.token
    if (!connection.tokenRequest) {
      connection.tokenRequest = (async () => {
        const { ok, status, data, trace } = await this.request(connection, '/app/getAppAccessToken', { appId: connection.appId, clientSecret: connection.appSecret })
        const expires = Number(data?.expires_in)
        if (!ok || Number(data?.code || data?.err_code || 0) !== 0 || typeof data?.access_token !== 'string' || !data.access_token || !Number.isFinite(expires) || expires <= 0) {
          throw apiError('获取访问凭证', status, data, trace)
        }
        connection.token = data.access_token
        connection.tokenRefreshAt = Date.now() + Math.max(expires - 55, expires / 2) * 1000
        return connection.token
      })().finally(() => { connection.tokenRequest = null })
    }
    return connection.tokenRequest
  }
  async openApi(connection, route, body, action) {
    let token = await this.getToken(connection)
    let result = await this.request(connection, route, body, token)
    if (result.status === 401) {
      if (connection.token === token) connection.token = null
      token = await this.getToken(connection)
      result = await this.request(connection, route, body, token)
    }
    if (!result.ok || Number(result.data?.err_code || result.data?.code || 0) !== 0) {
      throw apiError(action, result.status, result.data, result.trace)
    }
    return result.data
  }
  async gatewayUrl(connection) {
    const gateway = await this.openApi(connection, '/gateway', undefined, '获取网关')
    const url = new URL(gateway?.url)
    if (url.protocol !== 'wss:' || !url.hostname.endsWith('.qq.com') || url.username || url.password) throw new Error('QQ 官方网关地址无效')
    return url
  }
  async verifyCredentials({appId, appSecret}) {
    // Check the proposed bot without touching the running gateway or its cached token.
    try { await this.gatewayUrl({appId, appSecret, controller:new AbortController()}) }
    catch { throw Object.assign(new Error('腾讯网关暂未验证通过。请核对手机上授权的机器人、WebSocket 设置和网络后重试。'),{status:502}) }
  }
  async connect(connection) {
    if (this.connection !== connection) return
    try {
      const url = await this.gatewayUrl(connection)
      const token = await this.getToken(connection)
      if (this.connection !== connection) return
      const socket = this.openSocket(url.href)
      connection.endpoint = url.origin + url.pathname
      connection.socket = socket
      connection.hello = false
      connection.reconnectNow = false
      connection.handshakeTimer = setTimeout(() => {
        this.error = 'QQ 官方网关握手超时'
        socket.terminate()
      }, REQUEST_TIMEOUT)
      socket.on('message', (raw) => {
        if (this.connection !== connection || connection.socket !== socket) return
        let payload
        try { payload = JSON.parse(raw.toString()) } catch { return }
        if (payload && typeof payload === 'object') this.handleGateway(connection, socket, payload, token)
      })
      socket.on('error', () => {
        if (this.connection === connection) this.error = 'QQ 官方网关连接异常'
      })
      socket.on('close', (code) => {
        if (this.connection !== connection || connection.socket !== socket) return
        clearTimeout(connection.handshakeTimer)
        clearInterval(connection.heartbeatTimer)
        connection.socket = null
        this.connectedAt = null
        const invalidSession = [4004, 4006, 4007, 4009, 4013, 4014, 4914, 4915].includes(code)
        if (invalidSession) this.clearSession(connection)
        if (code === 4004 && connection.token === token) connection.token = null
        if ([4013, 4014, 4914, 4915].includes(code)) this.error = `QQ 网关拒绝连接（${code}），请检查 WebSocket 模式和群聊/单聊事件权限`
        else this.error ||= `QQ 官方网关连接断开（${code}）`
        this.retry(connection, connection.reconnectNow)
      })
    } catch (error) {
      if (this.connection !== connection) return
      this.error = error instanceof TypeError ? 'QQ 官方网关地址无效' : error.message
      this.retry(connection)
    }
  }
  retry(connection, immediate = false) {
    const delay = immediate ? 0 : Math.min(60000, 2000 * 2 ** Math.min(connection.attempts++, 5))
    this.logger.warn(LOG, `${this.error}，${delay / 1000} 秒后重连`)
    connection.retryTimer = setTimeout(() => this.connect(connection), delay)
    connection.retryTimer.unref()
  }
  clearSession(connection) {
    connection.sessionId = ''
    connection.seq = null
  }
  handleGateway(connection, socket, payload, token) {
    const send = (op, d) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ op, d }))
    }
    const heartbeat = () => {
      connection.waitingForAck = true
      send(1, connection.seq)
    }
    switch (payload.op) {
      case 10: {
        if (connection.hello) break
        const interval = Number(payload.d?.heartbeat_interval)
        if (!Number.isFinite(interval) || interval < 100 || interval > 300000) { socket.terminate(); break }
        connection.hello = true
        const auth = `QQBot ${token}`
        if (connection.sessionId && connection.seq != null) {
          send(6, { token: auth, session_id: connection.sessionId, seq: connection.seq })
        } else {
          send(2, { token: auth, intents: INTENTS, shard: [0, 1], properties: {} })
        }
        connection.waitingForAck = false
        connection.heartbeatTimer = setInterval(() => {
          if (connection.waitingForAck) {
            this.error = 'QQ 官方网关心跳超时'
            socket.terminate()
          } else heartbeat()
        }, interval)
        break
      }
      case 1: heartbeat(); break
      case 7:
        this.error = 'QQ 官方网关要求重连'
        connection.reconnectNow = true
        socket.terminate()
        break
      case 9:
        if (payload.d !== true) this.clearSession(connection)
        this.error = 'QQ 官方网关鉴权未通过，请检查凭证和事件订阅'
        socket.terminate()
        break
      case 11: connection.waitingForAck = false; break
      case 0: this.dispatch(connection, payload); break
      default: break
    }
  }
  dispatch(connection, payload) {
    if (Number.isInteger(payload.s)) connection.seq = payload.s
    if (payload.t === 'READY' || payload.t === 'RESUMED') {
      if (payload.t === 'READY') {
        const sessionId = payload.d?.session_id
        const user = payload.d?.user
        if (typeof sessionId !== 'string' || !sessionId) return
        connection.sessionId = sessionId
        connection.self = {
          user_id: String(user?.id || connection.appId), nickname: String(user?.username || this.config.value.bot.name),
          avatar: /^https:\/\//.test(user?.avatar || '') ? user.avatar : '',
        }
      }
      clearTimeout(connection.handshakeTimer)
      connection.attempts = 0
      this.connectedAt = new Date().toISOString()
      this.error = ''
      this.logger.info(LOG, `QQ 官方 WebSocket 已连接，事件 ${payload.t}`)
      return
    }
    if (!connection.sessionId || !connection.self) return
    const event = normalizeQQMessage(payload, connection.self.user_id)
    if (!event) {
      this.observeTarget(connection, payload)
      return
    }
    const now = Date.now()
    const existing = connection.messages.get(event.message_id)
    if (existing && existing.seenAt + REPLY_TTL > now) return
    for (const [id, entry] of connection.messages) {
      if (entry.seenAt + REPLY_TTL > now && connection.messages.size < 10000) break
      connection.messages.delete(id)
    }
    this.observeTarget(connection, payload, event)
    if (event.message_type === 'group') {
      event.group_name = this.targetName('group', event.group_id)
      event.sender.card = this.targetName('member', event.user_id, event.group_id)
      event.sender.nickname ||= event.sender.card
    } else {
      event.sender.nickname ||= this.targetName('private', event.user_id)
    }
    const timestamp = Date.parse(payload.d.timestamp)
    const sent = { seenAt: now, messageTime: Number.isFinite(timestamp) ? Math.min(now, timestamp) : now, sequence: 0 }
    connection.messages.set(event.message_id, sent)
    event.qqReply = { appId: connection.appId, state: sent }
    const reference = sceneValue(payload.d, 'ref_msg_idx')
    if (reference && event.group_id) {
      const fromBot = connection.references.get(reference) === event.group_id
      const content = Array.isArray(payload.d.msg_elements) ? payload.d.msg_elements.find((element) => element?.msg_idx === reference)?.content : ''
      event.groupReply = { messageId: reference, senderId: fromBot ? event.self_id : '', content: String(content || '').slice(0, 600) }
    }
    for (const listener of this.listeners) {
      Promise.resolve().then(() => listener(event)).catch((error) => this.logger.error(LOG, error.message))
    }
  }
  queueTargetWrite(work) {
    const saved = this.targetsSave.then(work)
    this.targetsSave = saved.catch(error => {
      this.logger.warn(LOG, '无法保存 QQ 名称目录：' + (error.code || '写入失败'))
    })
    return saved
  }
  saveObservedTargets() {
    if (this.targetWriteQueued) return
    this.targetWriteQueued = true
    void this.queueTargetWrite(async () => {
      this.targetWriteQueued = false
      try {
        await writeJson(this.targetsFile, this.targets)
        this.targetWriteFailed = false
      } catch (error) {
        this.targetWriteFailed = true
        throw error
      }
    })
  }
  observeTarget(connection, payload, event) {
    const data = payload.d || {}
    const groupEvent = ['GROUP_ADD_ROBOT', 'GROUP_DEL_ROBOT', 'GROUP_MEMBER_ADD', 'GROUP_MEMBER_REMOVE'].includes(payload.t)
    const friendEvent = ['FRIEND_ADD', 'FRIEND_DEL'].includes(payload.t)
    if (!event && !groupEvent && !friendEvent) return
    const type = event?.message_type || (groupEvent ? 'group' : 'private')
    const id = type === 'group' ? data.group_openid : event?.user_id || data.openid || data.user_openid
    if (!isQQOpenId(id)) return
    const directory = this.targets[connection.appId] ??= {}
    const list = directory[type] ??= {}
    const members = directory.members ??= {}
    if (payload.t === 'GROUP_DEL_ROBOT' || payload.t === 'FRIEND_DEL') {
      delete list[id]
      if (type === 'group') delete members[id]
      this.saveObservedTargets()
      return
    }
    const update = (records, targetType, targetId, officialName, card = false) => {
      if (!isQQOpenId(targetId)) return
      const old = records[targetId]
      const record = records[targetId] ??= {id:targetId, name:''}
      let changed = !old
      if (officialName && (card || !record.card)) {
        changed ||= record.name !== officialName || (card && !record.card)
        record.name = officialName
        profileCache(connection).retryAfter.set(record, Date.now() + 24*60*60000)
        if (card) record.card = true
      }
      if (changed || this.targetWriteFailed) this.saveObservedTargets()
      if (!officialName && !record.card) void this.refreshTargetName(targetType, targetId, targetType === 'member' ? id : undefined)
    }
    const name = qqDisplayName(type === 'group' ? data.group_name : data.author?.username)
    update(list, type, id, name)
    if (type === 'group') {
      const groupMembers = members[id] ??= {}
      if (payload.t === 'GROUP_MEMBER_REMOVE') {
        if (isQQOpenId(data.member_openid) && groupMembers[data.member_openid]) {
          delete groupMembers[data.member_openid]
          this.saveObservedTargets()
        }
        return
      }
      const addMember = person => {
        if (!person || person.bot || person.is_you || person.scope === 'all') return
        const memberId = person.member_openid || person.id
        const card = qqDisplayName(person.member_nickname)
        update(groupMembers, 'member', memberId, card || qqDisplayName(person.username), Boolean(card))
      }
      addMember(data.author)
      if (Array.isArray(data.mentions)) data.mentions.forEach(addMember)
      if (payload.t === 'GROUP_ADD_ROBOT') addMember({member_openid:data.op_member_openid})
      if (payload.t === 'GROUP_MEMBER_ADD') addMember(data)
    }
  }
  targetName(type, id, groupId) {
    return displayTarget(targetRecord(this.targets[qqCredentials(this.config.value).appId], type, id, groupId))?.name || ''
  }
  async setTargetAlias(type, id, name, groupId) {
    if (!['private','group','member'].includes(type) || !isQQOpenId(id) || (type === 'member' && !isQQOpenId(groupId))) {
      throw Object.assign(new Error('QQ 目标类型或 OpenID 无效'), {status:400})
    }
    if (typeof name !== 'string' || [...name.trim()].length > 100 || (name.trim() && !qqDisplayName(name))) {
      throw Object.assign(new Error('显示名需要有效的文字，最多 100 个字符'), {status:400})
    }
    const alias = qqDisplayName(name)
    const appId = qqCredentials(this.config.value).appId
    const expected = targetRecord(this.targets[appId], type, id, groupId)
    const missing = () => Object.assign(new Error('未找到已识别的 QQ 目标'), {status:404})
    if (!expected) throw missing()
    return this.queueTargetWrite(async () => {
      if (targetRecord(this.targets[appId], type, id, groupId) !== expected) throw missing()
      const next = structuredClone(this.targets)
      const changed = targetRecord(next[appId], type, id, groupId)
      if (alias) changed.alias = alias
      else delete changed.alias
      await writeJson(this.targetsFile, next)
      if (targetRecord(this.targets[appId], type, id, groupId) !== expected) throw missing()
      if (alias) expected.alias = alias
      else delete expected.alias
      return displayTarget(expected, type === 'member' ? groupId : undefined)
    })
  }
  knownTargets() {
    const targets = this.targets[qqCredentials(this.config.value).appId] || {}
    return {
      private:Object.values(targets.private || {}).map(record => displayTarget(record)),
      group:Object.values(targets.group || {}).map(record => displayTarget(record)),
      members:Object.entries(targets.members || {}).flatMap(([groupId, members]) =>
        Object.values(members).map(record => displayTarget(record, groupId))),
    }
  }
  async resolveTargetName(type, id, groupId) {
    const record = targetRecord(this.targets[qqCredentials(this.config.value).appId], type, id, groupId)
    return qqDisplayName(record?.name) || await this.refreshTargetName(type, id, groupId)
  }
  async refreshTargetNames() {
    const connection = this.connection
    const directory = this.targets[qqCredentials(this.config.value).appId]
    if (!connection || !directory) return this.knownTargets()
    connection.directoryRefresh ??= this.refreshDirectoryBatch(connection, directory)
      .finally(() => { connection.directoryRefresh = null })
    // Serve the existing directory promptly on a slow connection. The batch
    // continues independently and the next read includes any resolved names.
    let timer
    try {
      await Promise.race([connection.directoryRefresh, new Promise(resolve => { timer = setTimeout(resolve, 1500) })])
    } finally { clearTimeout(timer) }
    return this.knownTargets()
  }
  async refreshDirectoryBatch(connection, directory) {
    const candidates = {
      private:Object.values(directory.private || {}).map(record=>({record})),
      group:Object.values(directory.group || {}).map(record=>({record})),
      member:Object.entries(directory.members || {}).flatMap(([groupId, members])=>
        Object.values(members).map(record=>({record, groupId}))),
    }
    // Keep the directory usable on large installations. Each opening samples
    // eligible records, prioritizing those which haven't supplied a name yet.
    await Promise.all(Object.entries(candidates).map(async ([type, entries]) => {
      const now = Date.now()
      const cache = connection.profiles
      if (cache?.disabled[type] > now) return
      const eligible = entries.filter(({record}) => !record.card && !cache?.pending.has(record) && !(cache?.retryAfter.get(record) > now))
      eligible.sort((a,b)=> Number(Boolean(qqDisplayName(a.record.name))) - Number(Boolean(qqDisplayName(b.record.name))))
      for (const {record,groupId} of eligible.slice(0,3)) {
        if (this.connection !== connection) break
        await this.refreshTargetName(type, record.id, groupId)
      }
    }))
    await this.targetsSave
  }
  async refreshTargetName(type, id, groupId) {
    const connection = this.connection
    const known = () => this.targetName(type, id, groupId)
    if (!connection || connection.appId !== qqCredentials(this.config.value).appId) return known()
    const directory = this.targets[connection.appId]
    const record = targetRecord(directory, type, id, groupId)
    if (!record || !isQQOpenId(id) || (type === 'member' && !isQQOpenId(groupId))) return known()
    const cache = profileCache(connection)
    if (cache.pending.has(record)) return cache.pending.get(record)
    const now = Date.now()
    if ((cache.retryAfter.get(record) || 0) > now || cache.disabled[type] > now) return known()
    // QQ publishes limits of 10 QPS for private profiles and 30 QPM each
    // for group info and group member info. Deduplicate concurrent lookups.
    const windowMs = type === 'private' ? 1000 : 60000
    const recent = cache.recent[type] = (cache.recent[type] || []).filter(time => time > now - windowMs)
    if (recent.length >= (type === 'private' ? 10 : 30)) return known()
    recent.push(now)
    cache.retryAfter.set(record, now + 10*60000)
    const route = type === 'private' ? '/v2/users/' + id + '/info'
      : type === 'group' ? '/v2/groups/' + id + '/info' : '/v2/groups/' + groupId + '/members/' + id
    const before = record.name
    const request = this.openApi(connection, route, undefined, '获取显示名').then(data => {
      const current = targetRecord(directory, type, id, groupId)
      const returnedId = type === 'group' ? data?.group_openid : type === 'member' ? data?.member_openid : data?.user_openid
      if (this.connection !== connection || record !== current || (returnedId && returnedId !== id)) return known()
      const name = qqDisplayName(type === 'group' ? data?.group_name : data?.username)
      if (name && record.name === before && !record.card) {
        if (record.name !== name) {
          record.name = name
          this.saveObservedTargets()
        }
        cache.retryAfter.set(record, Date.now() + 24*60*60000)
      }
      return known()
    }).catch(error => {
      if (error.qqCode === '11253') cache.disabled[type] = Date.now() + 6*60*60000
      return known()
    }).finally(() => cache.pending.delete(record))
    cache.pending.set(record, request)
    return request
  }
  async uploadImage(connection, base, part) {
    const image = part.emoji ? memeImageBody(part.image) : await imageBody(part.image)
    const upload = body => this.openApi(connection, `${base}/files`, { file_type: 1, srv_send_msg: false, ...body }, '上传图片')
    let file
    try {
      file = await upload(image)
    } catch (error) {
      // Some endpoints accept only PNG/JPEG. Retry a rejected animation as
      // a still image before sending any chat message.
      if (error.qqCode !== '850019' || !/\.(gif|webp)$/.test(image.file_name || '')) throw error
      file = await upload(await imageBody(part.image))
    }
    if (typeof file?.file_info !== 'string' || !file.file_info) throw new Error('QQ 未返回有效的图片 file_info')
    return { msg_type: 7, media: { file_info: file.file_info }, emoji: part.emoji }
  }
  async send(type, id, message, event = null, {unlinkedGroup = false} = {}) {
    if (!isQQOpenId(id)) throw new Error('QQ 官方接口需要目标 OpenID，请在管理后台更新旧 QQ 号或群号')
    const connection = this.connection
    if (!connection) throw new Error('QQ 官方接口尚未配置')
    const origin = event?.qqReply
    if (origin && origin.appId !== connection.appId) throw new Error('QQ 机器人 AppID 已变更，无法回复旧消息')
    const base = `/v2/${type === 'private' ? 'users' : 'groups'}/${id}`
    const parts = parseMessage(message, type, event).filter((part) => part.msg_type !== 0 || part.content.trim())
    // msg_id authorizes a reply. message_reference separately requests a visible quote.
    if (type === 'group' && unlinkedGroup) for (const part of parts) delete part.message_reference
    if (!parts.length) throw new Error('QQ 消息内容不能为空')
    if (origin && Date.now() - origin.state.messageTime > REPLY_TTL) throw new Error('QQ 被动回复已超过有效期')
    // 先完成上传。媒体上传失败时避免已经发出前面的文字。
    const bodies = []
    for (const part of parts) {
      if (!Object.hasOwn(part, 'image')) {
        bodies.push(part)
        continue
      }
      try {
        bodies.push(await this.uploadImage(connection, base, part))
      } catch (error) {
        if (connection.controller.signal.aborted || !part.emoji) throw error
        this.logger.warn(LOG, '表情素材上传失败，改发对应 Emoji')
        bodies.push(textBody(part.emoji))
      }
    }
    let result
    for (const { emoji, ...body } of bodies) {
      const responseLink = origin ? { msg_id: event.message_id, msg_seq: ++origin.state.sequence } : {}
      try {
        result = await this.openApi(connection, `${base}/messages`, { ...body, ...responseLink }, '发送消息')
      } catch (error) {
        // An active-message permission denial applies to both images and plain emoji.
        if (error.qqCode === '40034105') throw error
        if (!emoji || !((error.status >= 400 && error.status < 500 && error.status !== 429) || (error.status === 200 && error.qqCode))) throw error
        // Only a definite rejection can fall back without duplicating a delivered reply.
        this.logger.warn(LOG, '表情图片被拒绝，改发对应 Emoji')
        result = await this.openApi(connection, `${base}/messages`, { ...textBody(emoji), ...responseLink }, '发送小表情')
      }
      if (typeof result?.id !== 'string' || !result.id) throw new Error('QQ 未返回有效的消息 ID')
      const reference = result.ext_info?.ref_idx
      if (type === 'group' && typeof reference === 'string' && reference) {
        connection.references.set(reference, id)
        if (connection.references.size > 1000) connection.references.delete(connection.references.keys().next().value)
      }
    }
    return result
  }
  sendPrivate(userId, message) { return this.send('private', userId, message) }
  sendGroup(groupId, message) { return this.send('group', groupId, message) }
  sendEvent(event, message, options) {
    if (!event.qqReply) throw new Error('QQ 被动回复缺少消息上下文')
    return this.send(event.message_type, event.message_type === 'private' ? event.user_id : event.group_id, message, event, options)
  }
}
