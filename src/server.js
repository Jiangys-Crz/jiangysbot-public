import express from 'express'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ConfigManager } from './config.js'
import { Logger } from './logger.js'
import { QQBotClient } from './qq.js'
import { QQPairing } from './qq-pairing.js'
import { qqPairingRoutes } from './qq-pairing-routes.js'
import { Store } from './store.js'
import { JiangysBot } from './bot.js'
import { CourseStore } from './course-store.js'
import { readCourseImage } from './course-image-reader.js'
import { KnowledgeBase } from './knowledge-base.js'
import { DATA_DIR, ROOT, isQQOpenId, shanghaiDate } from './utils.js'
import { AuthManager, isSameOrigin } from './auth.js'
import { reminderUpdateFromInput } from './reminders.js'
import { dataCatalog, listMemoryFiles } from './data-catalog.js'
import { WebResearchService } from './web-research.js'
import { draftTaskInstructions } from './task-instructions.js'
import { TrainingPlanService, compactSavedTraining } from './training-plans.js'

const config = new ConfigManager(); await config.load()
const logger = new Logger(); await logger.init()
const store = new Store(config, logger); await store.init()
const courseStore = new CourseStore(config, logger); await courseStore.init()
const knowledgeBase = new KnowledgeBase(config, logger); await knowledgeBase.init()
const auth = new AuthManager(logger); await auth.init()
const qq = new QQBotClient(config, logger); await qq.init()
const pairing = new QQPairing()
const webResearch = new WebResearchService(config)
const trainingPlans = new TrainingPlanService(config, qq, logger, {
  draftTask: input => draftTaskInstructions(bot.ai, input),
  generate: (plan, context) => bot.generatePlan(plan, context),
  review: (plan, context) => bot.reviewPlan(plan, context),
  compact: (text, day) => compactSavedTraining(bot.ai, text, day),
})
const bot = new JiangysBot(config, store, qq, logger, courseStore, knowledgeBase, { webResearch, trainingPlans })
// A due reminder may consult the user's saved training plan during startup.
await trainingPlans.init({start: false})
await bot.init()
trainingPlans.reschedule()
await trainingPlans.tick()
store.maybeCompressConversations(true).catch((error) => logger.warn('JiangysBot/Memory', `conversation compression startup failed error=${error.message}`))
let previousCpu = process.cpuUsage(); let previousCpuAt = process.hrtime.bigint()

function systemStatus() {
  const now = process.hrtime.bigint(); const cpu = process.cpuUsage(); const elapsedMicros = Number(now - previousCpuAt) / 1000
  const cpuMicros = cpu.user + cpu.system - previousCpu.user - previousCpu.system; previousCpu = cpu; previousCpuAt = now
  const memory = process.memoryUsage(); const totalMemory = os.totalmem(); const usedMemory = totalMemory - os.freemem()
  return {
    platform: os.platform(), arch: os.arch(), release: os.release(), node: process.version, uptime: process.uptime(),
    cpuModel: os.cpus()[0]?.model || 'unknown', cpuCores: os.cpus().length, cpuUsage: Math.max(0, Math.min(100, elapsedMicros ? cpuMicros / elapsedMicros * 100 : 0)),
    memoryTotal: totalMemory, memoryUsed: usedMemory, memoryPercent: totalMemory ? usedMemory / totalMemory * 100 : 0, processMemory: memory.rss,
  }
}
function statusPayload() { return { service: bot.status(), qq: qq.status(), runtime: store.runtime, courses: courseStore.status(), knowledgeBase: knowledgeBase.status(), system: systemStatus(), version: '2.2.0' } }

const app = express(); app.disable('x-powered-by'); app.set('trust proxy', 1)
// Vectors are an internal retrieval index, not part of the editable API.
app.set('json replacer', (key,value) => key === 'taskEmbedding' || key === 'taskIndexKey' ? undefined : value)
const jsonParser = express.json({ limit: '3mb' })
const uploadRoutes = new Set(['/api/memes/batch','/api/courses/image/recognize'])
app.use((request, response, next) => uploadRoutes.has(request.path) ? next() : jsonParser(request, response, next))
app.use((request, response, next) => {
  const startedAt = Date.now(); const requestId = Math.random().toString(36).slice(2, 8)
  logger.info('web/http', `request id=${requestId} method=${request.method} path=${request.path}`)
  response.on('finish', () => logger.info('web/http', `response id=${requestId} method=${request.method} path=${request.path} status=${response.statusCode} elapsed=${Date.now() - startedAt}ms`))
  response.on('close', () => { if (!response.writableEnded) logger.warn('web/http', `closed id=${requestId} method=${request.method} path=${request.path} elapsed=${Date.now() - startedAt}ms`) })
  next()
})
app.use((request, response, next) => {
  const publicApi = new Set(['/api/health', '/api/auth/status', '/api/auth/login'])
  if (!request.path.startsWith('/api/') || publicApi.has(request.path)) return next()
  const session = auth.session(auth.cookieId(request))
  if (!session) return response.status(401).json({ error: '请先登录管理后台' })
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) {
    if (!isSameOrigin(request) || request.get('x-csrf-token') !== session.csrfToken) return response.status(403).json({ error: '请求安全校验失败，请刷新页面后重试' })
  }
  request.auth = session
  next()
})

app.get('/api/health', (_request, response) => response.json({ ok: true, service: 'JiangysBot', time: new Date().toISOString() }))
app.get('/api/auth/status', (request, response) => {
  const session = auth.session(auth.cookieId(request))
  response.json({ configured: auth.configured(), authenticated: Boolean(session), csrfToken: session?.csrfToken || null })
})
app.post('/api/auth/login', async (request, response, next) => {
  try {
    if (!await auth.verifyToken(String(request.body?.token || ''), request.ip)) { logger.warn('web/auth', `login denied ip=${request.ip}`); return response.status(401).json({ error: '令牌不正确' }) }
    const session = auth.createSession(); response.setHeader('Set-Cookie', auth.cookie(session.id, request))
    logger.info('web/auth', `login with startup token ip=${request.ip}`)
    response.json({ ok: true, csrfToken: session.csrfToken })
  } catch (error) {
    if (/登录尝试过于频繁/.test(error.message)) return response.status(429).json({ error: error.message, retryAfterSeconds: 15 * 60 })
    next(error)
  }
})
app.post('/api/auth/logout', (request, response) => { pairing.logout(request.auth); auth.removeSession(auth.cookieId(request)); response.setHeader('Set-Cookie', auth.clearCookie(request)); response.json({ ok: true }) })
app.get('/api/status', (_request, response) => response.json(statusPayload()))
app.get('/api/config', (_request, response) => response.json(config.publicValue()))
app.put('/api/config', async (request, response, next) => { try { logger.info('web/config', `update sections=${Object.keys(request.body || {}).join(',')}`); response.json(await config.update(request.body)) } catch (error) { if (error.status === 400) return response.status(400).json({ error: error.message }); next(error) } })
app.get('/api/courses/status', (_request, response) => response.json(courseStore.status()))
app.get('/api/courses/data', (_request, response) => response.json(courseStore.all()))
app.post('/api/courses/image/recognize', express.json({limit:'7mb'}), async (request,response) => {
  const draft = await readCourseImage(bot.ai,request.body?.image)
  response.json({...draft,periodTimes:courseStore.imagePeriodTimes(draft.startDate,draft.lessons)})
})
app.post('/api/courses/image/import', async (request,response) => {
  const result = await courseStore.importImage(request.body)
  response.json({added:result.courses_new,updated:result.courses_updated,skipped:result.courses_skipped})
})
app.put('/api/courses/adjustments/:date', async (request, response, next) => {
  try { response.json(await courseStore.setAdjustment(request.params.date, String(request.body?.sourceDate || ''))) } catch (error) { next(error) }
})
app.delete('/api/courses/adjustments/:date', async (request, response, next) => {
  try { const removed = await courseStore.removeAdjustment(request.params.date); if (!removed) return response.status(404).json({ error: '调休安排不存在' }); response.json({ ok: true }) } catch (error) { next(error) }
})
app.get('/api/memes', (_request, response) => response.json(bot.memes.list()))
app.post('/api/memes/batch', express.json({ limit: '32mb' }), async (request, response, next) => {
  try { response.status(201).json(await bot.memes.addBatch(request.body?.items)) } catch (error) { next(error) }
})
app.get('/api/memes/:id/image', async (request, response, next) => {
  try {
    const item = bot.memes.find(request.params.id); if (!item) return response.status(404).json({ error: '表情包不存在' })
    response.setHeader('Cache-Control', 'private, no-store'); response.type(`image/${item.type}`).send(await bot.memes.buffer(item.id))
  } catch (error) { next(error) }
})
app.put('/api/memes/:id', async (request, response, next) => {
  try { const item = await bot.memes.update(request.params.id, request.body || {}); if (!item) return response.status(404).json({ error: '表情包不存在' }); response.json(item) } catch (error) { next(error) }
})
app.post('/api/memes/:id/analyze', async (request, response, next) => {
  try {
    const item = bot.memes.find(request.params.id); if (!item) return response.status(404).json({ error: '表情包不存在' })
    const source = `data:image/${item.type};base64,${(await bot.memes.buffer(item.id)).toString('base64')}`
    const result = await bot.ai.analyzeMeme(source)
    const updated = await bot.memes.update(item.id, result)
    if (!updated) return response.status(404).json({ error: '表情包已删除' })
    response.json(updated)
  } catch (error) { next(error) }
})
app.delete('/api/memes/:id', async (request, response, next) => {
  try { const removed = await bot.memes.remove(request.params.id); if (!removed) return response.status(404).json({ error: '表情包不存在' }); response.json({ ok: true }) } catch (error) { next(error) }
})
for (const endpoint of ['TodayCourse', 'TomorrowCourse', 'AllCourse', 'AllExams', 'TodayExams', 'TomorrowExams']) app.get(`/api/${endpoint}`, (_request, response) => response.json(courseStore.query(endpoint)))
app.get('/api/schedule.ics', (_request, response) => { response.setHeader('Content-Type', 'text/calendar; charset=utf-8'); response.setHeader('Content-Disposition', 'inline; filename="schedule.ics"'); response.setHeader('Cache-Control', 'no-cache'); response.send(courseStore.ics()) })
async function updateCourses(request, response, next) {
  try {
    const mode = String(request.body?.mode || ''); if (!['direct', 'vpn'].includes(mode)) return response.status(400).json({ error: '认证方式必须是 direct 或 vpn' })
    response.json(await courseStore.update(mode, request.body?.cookies || {}))
  } catch (error) {
    if (/请填写|Cookie 无效|认证方式/.test(error.message)) return response.status(400).json({ error: error.message })
    next(error)
  }
}
app.post('/api/courses/update', updateCourses)
app.post('/api/update', updateCourses)
app.use('/api/qq/pairing', qqPairingRoutes(pairing,config,qq))
app.get('/api/qq/targets', async (_request, response) => response.json(await qq.refreshTargetNames()))
app.put('/api/qq/targets/:type/:id/name', async (request, response) => {
  const { type, id } = request.params
  response.json(await qq.setTargetAlias(type, id, request.body?.name, request.body?.groupId))
})
app.post('/api/qq/reconnect', (_request, response) => { logger.info('web/operation', 'QQ reconnect requested'); qq.restart(); response.json({ ok: true }) })
app.post('/api/test-ai', async (request, response, next) => { try { logger.info('web/operation', 'test_ai requested'); response.json({ ok: true, content: await bot.ai.complete([{ role: 'user', content: request.body.message || '请回复“连接正常”' }], { label: '网页 AI 测试' }) }) } catch (error) { next(error) } })
app.post('/api/research', async (request, response) => response.json(await bot.searchInformation(request.body?.query)))
app.get('/api/data-catalog', async (_request, response) => response.json(await dataCatalog({ bot, store, courseStore, knowledgeBase, trainingPlans, qq, config })))
app.get('/api/training-plans', (_request, response) => response.json(trainingPlans.list()))
app.post('/api/training-plans/:userId/preview', async (request, response) => {
  const { userId } = request.params
  const plan = trainingPlans.get(userId, 'training', request.query.taskId)
  if (!plan || !qq.knownTargets().private.some(target => target.id === userId)) return response.status(404).json({error: '未找到该用户的训练计划'})
  if (!bot.privateAllowed(userId) || !config.value.trainingPlans.enabled) return response.status(403).json({error: '未开启该用户的训练计划查询'})
  const targetDate = request.body?.targetDate
  const text = await trainingPlans.resolvePlan(plan, {targetDate, date: shanghaiDate()})
  response.json({targetDate, text})
})
app.put('/api/training-plans/:userId', async (request, response) => {
  const userId = request.params.userId
  if (!isQQOpenId(userId) || !qq.knownTargets().private.some(({ id }) => id === userId)) {
    return response.status(400).json({ error: '请让接收者先私聊机器人，再选择已识别的私聊 OpenID。' })
  }
  const taskId = request.query.taskId
  if (taskId && !trainingPlans.get(userId, request.body?.mode, taskId)) return response.status(404).json({error:'定时任务不存在。'})
  const {mode,time,slots,target,platform,difficulty,planText} = request.body
  const saved = await bot.startTrainingPlan(userId, {mode,time,slots,target,platform,difficulty,planText}, {taskId})
  if (!saved) return response.status(404).json({error:'定时任务不存在。'})
  response.json(saved)
})
app.delete('/api/training-plans/:userId', async (request, response) => {
  if (!isQQOpenId(request.params.userId)) return response.status(400).json({ error: '无效的私聊 OpenID。' })
  if (!await bot.stopTrainingPlan(request.params.userId, request.query.mode, request.query.taskId)) return response.status(404).json({ error: '定时任务不存在。' })
  response.json({ ok: true })
})
app.get('/api/knowledge-base', (_request, response) => response.json({ ...knowledgeBase.status(), sources: knowledgeBase.list() }))
app.post('/api/knowledge-base/import/url', async (request, response, next) => { try { const url = String(request.body?.url || '').trim(); if (!url) return response.status(400).json({ error: '请填写知识库链接' }); logger.info('web/knowledge-base', `import url=${url}`); response.json(await knowledgeBase.importUrl(url)) } catch (error) { if (/链接|URL|http|内网|超时|HTTP|超过/.test(error.message)) return response.status(400).json({ error: error.message }); next(error) } })
app.post('/api/knowledge-base/import/json', async (request, response, next) => { try { const fileName = path.basename(String(request.body?.fileName || 'knowledge-base.json')); const content = request.body?.content; if (typeof content !== 'string' && (!content || typeof content !== 'object')) return response.status(400).json({ error: '请选择 JSON 文件' }); logger.info('web/knowledge-base', `import json file=${fileName}`); response.json(await knowledgeBase.importJson(content, fileName)) } catch (error) { if (/JSON|有效文本/.test(error.message)) return response.status(400).json({ error: error.message }); next(error) } })
app.put('/api/knowledge-base/:id', async (request, response, next) => { try { const updated = await knowledgeBase.setEnabled(request.params.id, request.body?.enabled); if (!updated) return response.status(404).json({ error: '知识库来源不存在' }); response.json(updated) } catch (error) { next(error) } })
app.delete('/api/knowledge-base/:id', async (request, response, next) => { try { const removed = await knowledgeBase.remove(request.params.id); if (!removed) return response.status(404).json({ error: '知识库来源不存在' }); response.json({ ok: true }) } catch (error) { next(error) } })
app.get('/api/users', (_request, response) => response.json(store.listUsers()))
app.put('/api/users/:id', async (request, response, next) => { try { logger.info('web/users', `update user_id=${request.params.id} fields=${Object.keys(request.body || {}).join(',')}`); const user = await store.mutateUser(request.params.id, request.body.username, (current) => Object.assign(current, request.body, { userId: String(request.params.id) })); response.json(user) } catch (error) { next(error) } })
app.delete('/api/users', async (request, response, next) => { try { const removed = await store.removeUsers(request.body?.userIds); logger.warn('web/users', `batch_delete requested=${Array.isArray(request.body?.userIds) ? request.body.userIds.length : 0} removed=${removed.length}`); response.json({ ok: true, removed: removed.length }) } catch (error) { next(error) } })
app.delete('/api/users/:id', async (request, response, next) => { try { logger.warn('web/users', `delete user_id=${request.params.id}`); await store.removeUsers([request.params.id]); response.json({ ok: true }) } catch (error) { next(error) } })
app.get('/api/reminders', (_request, response) => response.json(bot.reminders.list()))
app.put('/api/reminders/:id', async (request, response, next) => { try { const task = bot.reminders.tasks.find((item) => item.id === request.params.id); if (!task) return response.status(404).json({ error: '提醒不存在' }); const {content, dueAt, recurrence} = request.body; const parsed = reminderUpdateFromInput({content, dueAt, recurrence}); const updated = await bot.reminders.update(task.userId, task.id, parsed); logger.info('web/reminders', `update task_id=${task.id} user_id=${task.userId} recurrence=${updated.recurrence?.kind || 'none'}`); response.json(updated) } catch (error) { if (/提醒|循环|每周|每月|截止/.test(error.message)) return response.status(400).json({ error: error.message }); next(error) } })
app.delete('/api/reminders/:id', async (request, response, next) => { try { const task = bot.reminders.tasks.find((item) => item.id === request.params.id); if (!task) return response.status(404).json({ error: '提醒不存在' }); logger.warn('web/reminders', `delete task_id=${task.id} user_id=${task.userId}`); await bot.reminders.remove(task.userId, task.id); response.json({ ok: true }) } catch (error) { next(error) } })
app.get('/api/scheduled-tasks', (_request, response) => response.json(bot.scheduledTasks.list()))
app.post('/api/scheduled-tasks', async (request, response, next) => { try { const task = await bot.scheduledTasks.add(request.body); response.status(201).json(task) } catch (error) { if (/消息|图片|发送对象|OpenID|时间|循环|每周|每月|截止/.test(error.message)) return response.status(400).json({ error: error.message }); next(error) } })
app.put('/api/scheduled-tasks/:id', async (request, response, next) => { try { const task = await bot.scheduledTasks.update(request.params.id, request.body); if (!task) return response.status(404).json({ error: '定时任务不存在' }); response.json(task) } catch (error) { if (/消息|图片|发送对象|OpenID|时间|循环|每周|每月|截止/.test(error.message)) return response.status(400).json({ error: error.message }); next(error) } })
app.delete('/api/scheduled-tasks/:id', async (request, response, next) => { try { const task = await bot.scheduledTasks.remove(request.params.id); if (!task) return response.status(404).json({ error: '定时任务不存在' }); response.json({ ok: true }) } catch (error) { next(error) } })
app.get('/api/memories', async (request, response) => response.json(await listMemoryFiles(request.query.type, request.query.scope)))
app.delete('/api/memories/:type/:file', async (request, response, next) => { try { const folder = request.params.type === 'conversation' ? 'conversation_logs' : 'rag_memories'; const safe = path.basename(request.params.file); logger.warn('web/memories', `delete type=${folder} file=${safe}`); await fs.rm(path.join(DATA_DIR, folder, safe), { force: true }); response.json({ ok: true }) } catch (error) { next(error) } })
app.get('/api/logs', (request, response) => response.json(logger.recent(request.query.limit)))
app.get('/api/events', (request, response) => {
  response.setHeader('Content-Type', 'text/event-stream'); response.setHeader('Cache-Control', 'no-cache'); response.setHeader('Connection', 'keep-alive'); response.flushHeaders()
  const send = (event, value) => response.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`); send('status', statusPayload())
  const dispose = logger.onItem((item) => send('log', item)); const timer = setInterval(() => send('status', statusPayload()), 5000)
  request.on('close', () => { dispose(); clearInterval(timer) })
})
app.use(express.static(path.join(ROOT, 'public'), { extensions: ['html'] }))
app.use((error, request, response, _next) => { logger.error('web/http', `error method=${request.method} path=${request.path} ${error.stack || error.message}`); response.status(error.status || 500).json({ error: error.message || '服务器错误' }) })

let server
async function startServer() {
  const { host, port } = config.value.server
  server = app.listen(port, host, () => { logger.info('server', `listening url=http://${host}:${port} service=JiangysBot`); qq.start() })
}
config.onChange(async () => { logger.info('JiangysBot/Config', 'configuration applied; reminder schedulers rescheduled'); bot.reminders.reschedule(); bot.scheduleReminders.reschedule(); bot.scheduledTasks.reschedule(); bot.weatherReminders.reschedule(); trainingPlans.reschedule(); qq.reconfigure() })
await startServer()

async function shutdown(signal) { logger.info('server', `shutdown signal=${signal}`); pairing.dispose(); qq.stop(); clearInterval(bot.reminders.timer); clearInterval(bot.scheduleReminders.timer); clearInterval(bot.scheduledTasks.timer); clearInterval(bot.weatherReminders.timer); clearInterval(trainingPlans.timer); server?.close(async () => { await qq.flushTargets(); process.exit(0) }); setTimeout(() => process.exit(1), 5000).unref() }
process.on('SIGTERM', () => shutdown('SIGTERM')); process.on('SIGINT', () => shutdown('SIGINT'))
