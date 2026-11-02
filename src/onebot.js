import WebSocket from 'ws'

export class OneBotClient {
  constructor(config, logger) {
    this.config = config; this.logger = logger; this.ws = null; this.connected = false; this.self = null
    this.pending = new Map(); this.listeners = new Set(); this.reconnectTimer = null; this.manualClose = false; this.connectedAt = null
  }
  status() { return { connected: this.connected, connectedAt: this.connectedAt, self: this.self, endpoint: this.config.value.napcat.endpoint, pendingRequests: this.pending.size } }
  start() { this.manualClose = false; this.connect() }
  stop() { this.manualClose = true; clearTimeout(this.reconnectTimer); this.ws?.close(); this.ws = null }
  restart() { this.stop(); this.manualClose = false; setTimeout(() => this.connect(), 100) }
  connect() {
    if (this.ws && [WebSocket.CONNECTING, WebSocket.OPEN].includes(this.ws.readyState)) return
    const cfg = this.config.value.napcat; const headers = {}
    if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`
    this.logger.info('adapter/napcat', `connect endpoint=${cfg.endpoint}`)
    try { this.ws = new WebSocket(cfg.endpoint, { headers }) } catch (error) { this.scheduleReconnect(error.message); return }
    this.ws.on('open', async () => {
      this.connected = true; this.connectedAt = new Date().toISOString(); this.logger.info('adapter/napcat', 'connect success protocol=OneBot11 WebSocket')
      try {
        const login = await this.call('get_login_info'); let profile = {}
        if (login.user_id) {
          try { profile = await this.call('get_stranger_info', { user_id: Number(login.user_id), no_cache: true }) || {} } catch {}
        }
        this.self = {
          user_id: login.user_id || profile.user_id,
          nickname: login.nickname || profile.nickname || profile.nick || '',
          avatar: profile.avatar || profile.avatar_url || profile.avatarUrl || '',
        }
        this.logger.info('adapter/napcat', `login nickname=${this.self.nickname || ''} self_id=${this.self.user_id || ''}`)
      } catch (error) { this.logger.warn('adapter/napcat', `get_login_info failed error=${error.message}`) }
    })
    this.ws.on('message', (raw) => this.handle(raw))
    this.ws.on('error', (error) => this.logger.warn('adapter/napcat', `socket error=${error.message}`))
    this.ws.on('close', (code, reason) => {
      this.connected = false; this.self = null; this.ws = null
      for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(new Error('NapCat 连接已断开')) }
      this.pending.clear(); this.logger.warn('adapter/napcat', `disconnect code=${code} reason=${String(reason || '') || 'none'}`); if (!this.manualClose) this.scheduleReconnect()
    })
  }
  scheduleReconnect(reason = '') {
    if (this.manualClose) return
    clearTimeout(this.reconnectTimer); const delay = Math.max(1, this.config.value.napcat.reconnectSeconds) * 1000
    if (reason) this.logger.warn('adapter/napcat', `connect failed error=${reason}`)
    this.reconnectTimer = setTimeout(() => this.connect(), delay)
  }
  handle(raw) {
    let value
    try { value = JSON.parse(raw.toString()) } catch { return }
    if (value.echo && this.pending.has(String(value.echo))) {
      const pending = this.pending.get(String(value.echo)); clearTimeout(pending.timer); this.pending.delete(String(value.echo)); const elapsed = Date.now() - pending.startedAt
      if (value.status === 'failed' || Number(value.retcode) !== 0) { this.logger.warn('adapter/napcat', `response action=${pending.action} status=failed retcode=${value.retcode} elapsed=${elapsed}ms`); pending.reject(new Error(value.message || value.wording || `OneBot 错误 ${value.retcode}`)) }
      else { this.logger.info('adapter/napcat', `response action=${pending.action} status=ok elapsed=${elapsed}ms`); pending.resolve(value.data) }
      return
    }
    if (value.post_type) {
      this.logger.info('adapter/napcat', `event post_type=${value.post_type} message_type=${value.message_type || '-'} notice_type=${value.notice_type || '-'} user_id=${value.user_id || '-'} group_id=${value.group_id || '-'}`)
      for (const listener of this.listeners) Promise.resolve(listener(value)).catch((error) => this.logger.error('JiangysBot/Runtime', error.stack || error.message))
    }
  }
  call(action, params = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('NapCat 尚未连接'))
    const echo = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`; const timeout = this.config.value.napcat.responseTimeout; const target = params.user_id ? `user_id=${params.user_id}` : params.group_id ? `group_id=${params.group_id}` : 'target=-'; const size = params.message == null ? '' : ` message=${JSON.stringify(params.message).length}chars`
    this.logger.info('adapter/napcat', `request action=${action} ${target}${size}`)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(echo); this.logger.warn('adapter/napcat', `response action=${action} status=timeout elapsed=${timeout}ms`); reject(new Error(`OneBot 请求超时：${action}`)) }, timeout)
      this.pending.set(echo, { resolve, reject, timer, action, startedAt: Date.now() }); this.ws.send(JSON.stringify({ action, params, echo }))
    })
  }
  async sendPrivate(userId, message) { return this.call('send_private_msg', { user_id: Number(userId), message }) }
  async sendGroup(groupId, message) { return this.call('send_group_msg', { group_id: Number(groupId), message }) }
  async sendEvent(event, message) { return event.message_type === 'private' ? this.sendPrivate(event.user_id, message) : this.sendGroup(event.group_id, message) }
  onEvent(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener) }
}
