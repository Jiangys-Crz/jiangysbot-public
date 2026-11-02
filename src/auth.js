import crypto from 'node:crypto'
import path from 'node:path'
import { DATA_DIR, readJson, writeJson } from './utils.js'

const AUTH_FILE = path.join(DATA_DIR, 'auth.json')
const COOKIE_NAME = 'jiangysbot_session'
const SESSION_TTL_MS = 12 * 60 * 60 * 1000
const LOGIN_LIMIT = 5
const LOGIN_WINDOW_MS = 15 * 60 * 1000
const TOKEN_BYTES = 12 // 96-bit 随机性，hex 显示 24 位

// 令牌 = 24 位 hex，按 6 位一组展示，方便抄写与粘贴（比较时忽略分隔符）
export function formatToken(raw) {
  const hex = String(raw || '').replace(/[^a-f0-9]/gi, '').toLowerCase()
  return hex.replace(/(.{6})/g, '$1-').replace(/-$/, '')
}
export function normalizeToken(value) {
  return String(value ?? '').replace(/[^a-f0-9]/gi, '').toLowerCase()
}
export function generateToken() {
  return crypto.randomBytes(TOKEN_BYTES).toString('hex')
}

export class AuthManager {
  constructor(logger) {
    this.logger = logger
    this.token = null
    this.tokenCreatedAt = null
    this.sessions = new Map()
    this.attempts = new Map()
    this.cleanupTimer = setInterval(() => this.cleanup(), 30 * 60 * 1000).unref()
  }

  // 每次服务启动都会生成全新登录令牌，并落盘供 admin-token.js 读取
  async init() {
    this.token = generateToken()
    this.tokenCreatedAt = new Date().toISOString()
    await writeJson(AUTH_FILE, { token: this.token, createdAt: this.tokenCreatedAt })
    this.logger.info('web/auth', `new login token generated; retrieve it with \`npm run token\` (docker: docker compose exec jiangysbot node src/admin-token.js)`)
  }

  configured() { return Boolean(this.token) }
  currentToken() { return this.token }
  checkAttempt(ip) {
    const item = this.attempts.get(ip)
    if (!item || item.expiresAt <= Date.now()) { this.attempts.delete(ip); return }
    if (item.count >= LOGIN_LIMIT) throw new Error('登录尝试过于频繁，请 15 分钟后再试')
  }
  failAttempt(ip) {
    const item = this.attempts.get(ip)
    const current = item && item.expiresAt > Date.now() ? item : { count: 0, expiresAt: Date.now() + LOGIN_WINDOW_MS }
    current.count += 1; this.attempts.set(ip, current)
  }
  verifyToken(token, ip) {
    this.checkAttempt(ip)
    const supplied = Buffer.from(normalizeToken(token))
    const saved = Buffer.from(normalizeToken(this.token))
    const valid = Boolean(this.token && supplied.length === saved.length && supplied.length > 0 && crypto.timingSafeEqual(supplied, saved))
    if (!valid) { this.failAttempt(ip); return false }
    this.attempts.delete(ip); return true
  }
  createSession() {
    const id = crypto.randomBytes(32).toString('base64url')
    const csrfToken = crypto.randomBytes(32).toString('base64url')
    const expiresAt = Date.now() + SESSION_TTL_MS
    this.sessions.set(id, { csrfToken, expiresAt })
    return { id, csrfToken, expiresAt }
  }
  session(id) {
    const item = this.sessions.get(id)
    if (!item || item.expiresAt <= Date.now()) { this.sessions.delete(id); return null }
    return item
  }
  removeSession(id) { if (id) this.sessions.delete(id) }
  cleanup() {
    const now = Date.now()
    for (const [id, item] of this.sessions) if (item.expiresAt <= now) this.sessions.delete(id)
    for (const [ip, item] of this.attempts) if (item.expiresAt <= now) this.attempts.delete(ip)
  }
  cookie(id, request) {
    const secure = request.secure || request.get('x-forwarded-proto') === 'https'
    return `${COOKIE_NAME}=${encodeURIComponent(id)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}${secure ? '; Secure' : ''}`
  }
  clearCookie(request) {
    const secure = request.secure || request.get('x-forwarded-proto') === 'https'
    return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`
  }
  cookieId(request) {
    const match = String(request.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=([^;]+)`))
    try { return match ? decodeURIComponent(match[1]) : '' } catch { return '' }
  }
}

export function isSameOrigin(request) {
  const origin = request.get('origin')
  if (!origin) return true
  const protocol = request.secure || request.get('x-forwarded-proto') === 'https' ? 'https' : 'http'
  return origin === `${protocol}://${request.get('host')}`
}
