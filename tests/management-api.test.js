import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

test('管理接口完整验证：认证、CSRF、调休查询与日历、表情上传预览编辑删除和天气配置', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-management-api-'))
  const reservation = net.createServer(); await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve))
  const port = reservation.address().port; await new Promise((resolve) => reservation.close(resolve))
  const course = { course_unique_id: 'original', course_name: '软件工程', date: '2026-10-26', course_time: '2026-10-26 08:00-09:40', start_time: '08:00', end_time: '09:40', teacher_name: '王老师', room_name: 'A101' }
  await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify({ server: { host: '127.0.0.1', port }, napcat: { endpoint: 'ws://127.0.0.1:1' }, bot: { enabled: false }, humanDelay: { enabled: false }, reminders: { enabled: false }, courses: { reminderEnabled: false }, scheduledTasks: { enabled: false } }))
  await fs.writeFile(path.join(dir, 'course-data.json'), JSON.stringify({ courses: [course], exams: [] }))
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.js', import.meta.url))], { env: { ...process.env, JIANGYSBOT_DATA_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] })
  let logs = ''; child.stdout.on('data', (chunk) => { logs = (logs + chunk).slice(-4000) }); child.stderr.on('data', (chunk) => { logs = (logs + chunk).slice(-4000) })
  t.after(async () => { child.kill('SIGTERM'); await Promise.race([new Promise((resolve) => child.once('exit', resolve)), delay(5000).then(() => { if (child.exitCode === null) child.kill('SIGKILL') })]); await fs.rm(dir, { recursive: true, force: true }) })
  const base = `http://127.0.0.1:${port}`
  let ready = false
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try { ready = (await fetch(`${base}/api/health`)).ok } catch {}
    if (ready) break
    if (child.exitCode !== null) throw new Error(`测试服务启动失败：${logs}`)
    await delay(50)
  }
  assert.ok(ready, logs)
  assert.equal((await fetch(`${base}/api/memes`)).status, 401)
  assert.equal((await fetch(`${base}/api/memes/1/image`)).status, 401)
  const { token } = JSON.parse(await fs.readFile(path.join(dir, 'auth.json'), 'utf8'))
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ token }) })
  assert.equal(login.status, 200)
  const { csrfToken } = await login.json(); const cookie = login.headers.get('set-cookie').split(';')[0]
  const request = (url, method = 'GET', body) => fetch(`${base}/api${url}`, { method, headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/json', 'x-csrf-token': csrfToken }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const denied = await fetch(`${base}/api/memes/batch`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' }); assert.equal(denied.status, 403)
  assert.equal((await request('/courses/adjustments/2026-02-30', 'PUT', { sourceDate: '2026-10-26' })).status, 400)
  assert.equal((await request('/courses/adjustments/2026-10-31', 'PUT', { sourceDate: '2026-10-26' })).status, 200)
  const data = await (await request('/courses/data')).json()
  assert.equal(data.courses.find((item) => item.date === '2026-10-31').sourceDate, '2026-10-26')
  assert.match(await (await request('/schedule.ics')).text(), /SUMMARY:\[调休\] 软件工程/)
  assert.equal((await request('/courses/adjustments/2026-10-31', 'DELETE')).status, 200)
  const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aW9kAAAAASUVORK5CYII='
  const upload = await request('/memes/batch', 'POST', { items: [{ image, name: '测试', tags: ['开心'], meaning: '表达高兴' }] }); assert.equal(upload.status, 201)
  const [meme] = await upload.json(); assert.equal(meme.id, 1)
  const preview = await request('/memes/1/image'); assert.equal(preview.headers.get('content-type'), 'image/png'); assert.equal(preview.status, 200)
  assert.equal((await request('/memes/1', 'PUT', { meaning: '庆祝成功' })).status, 200)
  assert.equal((await request('/memes/1/analyze', 'POST', {})).status, 400) // 看图模型未配置时明确失败，保留手工标签。
  assert.equal((await (await request('/memes')).json())[0].meaning, '庆祝成功')
  assert.equal((await request('/memes/1', 'DELETE')).status, 200)
  assert.equal((await request('/memes/1/image')).status, 404)
  const settings = await request('/config', 'PUT', { weather: { subscriptions: [{ userId: '12345', city: '上海', enabled: true }] }, vision: { apiKey: 'test-secret' } })
  assert.equal(settings.status, 200); const value = await settings.json()
  assert.equal(value.vision.apiKey, '********'); assert.equal(value.weather.subscriptions[0].city, '上海')
})
