import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 每个测试文件运行在独立进程，用临时目录隔离 auth.json，避免写入真实 data/
const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-auth-'))
process.env.JIANGYSBOT_DATA_DIR = tempDir

const { AuthManager, formatToken, normalizeToken } = await import('../src/auth.js')

const silentLogger = { info() {}, warn() {} }
const authFile = path.join(tempDir, 'auth.json')

test.after(async () => {
  await fs.rm(tempDir, { recursive: true, force: true })
})

test('每次启动都会重新生成随机登录令牌并落盘', async () => {
  const first = new AuthManager(silentLogger)
  await first.init()
  assert.equal(first.configured(), true)
  assert.match(first.currentToken(), /^[a-f0-9]{24}$/)
  assert.match(formatToken(first.currentToken()), /^([a-f0-9]{6}-){3}[a-f0-9]{6}$/)

  const stored = JSON.parse(await fs.readFile(authFile, 'utf8'))
  assert.equal(stored.token, first.currentToken())
  assert.ok(stored.createdAt)

  // 模拟重启：新实例必须生成不同的令牌
  const second = new AuthManager(silentLogger)
  await second.init()
  assert.notEqual(second.currentToken(), first.currentToken())
  const next = JSON.parse(await fs.readFile(authFile, 'utf8'))
  assert.equal(next.token, second.currentToken())
})

test('令牌格式化与校验可忽略分隔符和大小写', () => {
  const token = 'a1b2c3d4e5f6a7b8c9d0e1f2'
  assert.equal(formatToken(token), 'a1b2c3-d4e5f6-a7b8c9-d0e1f2')
  assert.equal(normalizeToken('a1b2c3-d4e5f6-A7B8C9 d0e1f2  '), 'a1b2c3d4e5f6a7b8c9d0e1f2')
})

test('使用正确令牌可登录，错误令牌被拒绝', async () => {
  const manager = new AuthManager(silentLogger)
  await manager.init()
  const token = manager.currentToken()
  assert.equal(manager.verifyToken(token, 'ip-ok'), true)
  assert.equal(manager.verifyToken(formatToken(token).toUpperCase(), 'ip-ok-2'), true)
  assert.equal(manager.verifyToken('000000000000000000000000', 'ip-bad'), false)
  assert.equal(manager.verifyToken('', 'ip-empty'), false)
})

test('同一 IP 多次令牌错误后会被临时锁定', async () => {
  const manager = new AuthManager(silentLogger)
  await manager.init()
  for (let i = 0; i < 5; i += 1) assert.equal(manager.verifyToken('000000000000000000000000', 'ip-lock'), false)
  assert.throws(() => manager.verifyToken(manager.currentToken(), 'ip-lock'), /登录尝试过于频繁/)
})

test('会话创建、读取与删除', () => {
  const manager = new AuthManager(silentLogger)
  const session = manager.createSession()
  assert.ok(session.id)
  assert.ok(session.csrfToken)
  assert.ok(manager.session(session.id))
  const another = manager.createSession()
  assert.notEqual(another.id, session.id)
  manager.removeSession(session.id)
  assert.equal(manager.session(session.id), null)
})

test('服务器上执行 admin-token.js 可读取当前令牌', async () => {
  const manager = new AuthManager(silentLogger)
  await manager.init()
  const script = fileURLToPath(new URL('../src/admin-token.js', import.meta.url))
  const output = execFileSync(process.execPath, [script], { env: { ...process.env, JIANGYSBOT_DATA_DIR: tempDir }, encoding: 'utf8' })
  assert.ok(output.includes(formatToken(manager.currentToken())))
})
