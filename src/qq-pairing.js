import { randomUUID } from 'node:crypto'
import { startQrConnect } from '@tencent-connect/qqbot-connector'

const ttl = 5 * 60 * 1000

function failure(status, message) {
  return Object.assign(new Error(message), { status })
}

function scanPage(value) {
  try {
    const url = new URL(value)
    if (url.origin !== 'https://q.qq.com' || url.pathname !== '/qqbot/openclaw/connect.html' ||
        url.username || url.password || url.hash || !url.searchParams.get('task_id')) return null
    // The SDK keeps the random AES key on the server. Only the public task id
    // and the official page's display parameters belong in the QR code.
    const page = new URL(url.pathname, url.origin)
    for (const key of ['task_id', 'source', '_wv']) {
      if (url.searchParams.has(key)) page.searchParams.set(key, url.searchParams.get(key))
    }
    return page.href
  } catch { return null }
}

function view(session) {
  const { id, status, expiresAt } = session
  if (status === 'failed') throw failure(502, '暂时无法完成 QQ 扫码授权，请重新获取二维码。')
  return {
    id, status, expiresAt,
    ...(status === 'pending' && session.url && { url:session.url }),
    ...(status === 'authorized' && { appIds:[...session.credentials.keys()] }),
    ...(status === 'bound' && { appId:session.appId }),
  }
}

// There is one configured bot for this installation. A browser can refresh its
// own QR, while another logged-in browser cannot displace it or read its result.
export class QQPairing {
  constructor({ connect = startQrConnect, now = Date.now, ttlMs = ttl } = {}) {
    this.connect = connect
    this.now = now
    this.ttlMs = ttlMs
    this.current = null
  }

  end(session, status) {
    session.status = status
    session.credentials.clear()
    delete session.url
    clearTimeout(session.timer)
    this.stopConnector(session)
    session.wake()
  }

  stopConnector(session) {
    const stop = session.stop
    session.stop = null
    stop?.()
  }

  checkDeadline(session) {
    if (session && !session.saving && ['pending','authorized'].includes(session.status) && this.now() >= session.expiresAt)
      this.end(session, 'expired')
  }

  lookup(owner, id) {
    const session = this.current
    if (!owner || !session || session.owner !== owner || session.id !== id) throw failure(404, '没有找到本次扫码绑定。')
    this.checkDeadline(session)
    return session
  }

  async start(owner) {
    if (!owner) throw failure(403, '请先登录管理后台。')
    const previous = this.current
    this.checkDeadline(previous)
    if (previous?.saving) throw failure(409, '正在保存已确认的绑定。')
    if (previous && ['pending','authorized'].includes(previous.status)) {
      if (previous.owner !== owner) throw failure(409, '另一个管理会话正在绑定机器人，请稍后重试。')
      this.end(previous, 'cancelled')
    }

    let wake
    const displayed = new Promise(resolve=>{ wake = resolve })
    const session = { id:randomUUID(), owner, status:'pending', expiresAt:this.now()+this.ttlMs, wake, credentials:new Map() }
    this.current = session
    session.timer = setTimeout(()=>this.checkDeadline(session), this.ttlMs).unref()
    const waiting = () => {
      this.checkDeadline(session)
      return this.current === session && session.status === 'pending'
    }
    try {
      const stop = this.connect({
        onQrDisplayed:url=>{
          if (!waiting()) return
          session.url = scanPage(url)
          if (!session.url) this.end(session,'failed')
          else wake()
        },
        onQrExpired:()=>{ if (waiting()) this.end(session,'expired') },
        onFailure:()=>{ if (waiting()) this.end(session,'failed') },
        onSuccess:rows=>{
          if (!waiting()) return
          if (!Array.isArray(rows) || !rows.length || rows.some(row=>!row || !/^\d{1,20}$/.test(row.appId) ||
              typeof row.appSecret !== 'string' || !row.appSecret.trim())) {
            this.end(session,'failed')
            return
          }
          for (const row of rows) session.credentials.set(String(row.appId), row.appSecret)
          session.status = 'authorized'
          delete session.url
          this.stopConnector(session)
          wake()
        },
      }, { displayQrCodeToConsole:false, source:'jiangysbot' })
      session.stop = stop
      if (session.status !== 'pending') this.stopConnector(session)
    } catch { this.end(session, 'failed') }
    await displayed
    this.checkDeadline(session)
    return view(session)
  }

  status(owner, id) { return view(this.lookup(owner, id)) }

  cancel(owner, id) {
    const session = this.lookup(owner, id)
    if (session.saving) throw failure(409, '正在保存已确认的绑定。')
    if (session.status === 'pending' || session.status === 'authorized') this.end(session,'cancelled')
    return view(session)
  }

  async confirm(owner, id, appId, save) {
    const session = this.lookup(owner, id)
    if (session.status === 'bound' && session.appId === appId) return view(session)
    if (session.status === 'expired' || session.status === 'cancelled') throw failure(410, '本次扫码已结束，请重新获取二维码。')
    if (session.status !== 'authorized' || !session.credentials.has(appId)) throw failure(409, '请在手机 QQ 授权后选择对应的机器人。')
    if (session.saving) throw failure(409, '正在保存已确认的绑定。')
    session.saving = true
    try {
      await save({ appId, appSecret:session.credentials.get(appId) })
      session.appId = appId
      this.end(session,'bound')
      return view(session)
    } finally {
      session.saving = false
      this.checkDeadline(session)
    }
  }

  logout(owner) {
    const session = this.current
    if (session && session.owner === owner && !session.saving && ['pending','authorized'].includes(session.status))
      this.end(session,'cancelled')
  }

  dispose() {
    if (this.current) this.end(this.current,'cancelled')
    this.current = null
  }
}
