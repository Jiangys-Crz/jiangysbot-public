import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { WeatherReminderService } from '../src/weather-reminders.js'
import { WeatherService } from '../src/weather.js'

const logger = { info() {}, warn() {} }
const at = (time) => Date.parse(`2026-10-26T${time}:00+08:00`)
async function fixture(t, composeNotice = async notice => notice.facts.targetDate + '：' + notice.facts.forecast) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-weather-reminders-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const config = { value: { bot: { enabled: true }, weather: { enabled: true, remindersEnabled: true, subscriptions: [{ userId: '12345', city: '上海', enabled: true }, { userId: '23456', city: '', enabled: true }, { userId: '34567', city: '北京', enabled: false }] } } }
  const calls = []; const sent = []
  const weather = new WeatherService(config, logger)
  weather.query = async (city) => { calls.push(city); return { city, temperature: 20, weather: '晴', forecast: [{ date: '2026-10-25', weather_day: '大雨' }, { date: '2026-10-26', weather_day: '晴', temp_min: 15, temp_max: 25 }, { date: '2026-10-27', weather_day: '多云', temp_min: 16, temp_max: 24 }] } }
  const store = { getUser: async () => ({ location: '南充' }) }
  const onebot = { sendPrivate: async (userId, message) => sent.push({ userId, message }) }
  const service = new WeatherReminderService(config, onebot, logger, store, weather, { file: path.join(dir, 'weather.json'), composeNotice })
  return { service, config, weather, store, onebot, calls, sent }
}

test('天气每天中国时间08:00发送当天、21:30发送明天，各QQ独立城市且不重复', async (t) => {
  const { service, sent, calls } = await fixture(t)
  await service.tick(at('07:59')); assert.equal(sent.length, 0)
  await service.tick(at('08:00')); assert.equal(sent.length, 2)
  assert.deepEqual(calls, ['上海', '南充'])
  assert.ok(sent[0].message.startsWith('2026-10-26：'))
  assert.match(sent[0].message, /2026-10-26.*晴/)
  assert.doesNotMatch(sent[0].message, /2026-10-27|大雨/)
  await service.tick(at('21:29')); assert.equal(sent.length, 2)
  await service.tick(at('21:30')); assert.equal(sent.length, 4)
  assert.ok(sent[2].message.startsWith('2026-10-27：'))
  assert.match(sent[2].message, /2026-10-27.*多云/)
  assert.doesNotMatch(sent[2].message, /当前：|2026-10-26.*晴/)
  await service.tick(at('21:31')); assert.equal(sent.length, 4)
})

test('订阅天气用目标城市及日期的实况组织提醒，模型恢复后只给失败的城市补发', async t => {
  const calls=[]
  const {service,sent} = await fixture(t, async notice => {
    calls.push(notice)
    if (notice.facts.city === '南充') {
      if (calls.length === 2) throw new Error('model offline')
      return '南充明天多云。'
    }
    return '上海明天多云，出门可以带件薄外套。'
  })
  await service.tick(at('21:30'))
  assert.deepEqual(sent.map(item => item.userId),['12345'])
  await service.tick(at('21:31'))
  assert.equal(calls.length,3)
  assert.ok(calls.every(n => n.kind === 'weather' && n.facts.targetDate === '2026-10-27'))
  assert.match(calls[0].facts.forecast,/多云/)
  assert.doesNotMatch(calls[0].facts.forecast,/大雨|2026-10-25/)
  assert.equal(sent[0].message,'上海明天多云，出门可以带件薄外套。')
  assert.match(sent[1].message,/南充[\s\S]*多云/)
})

test('天气发送失败一分钟后重试，重启读取状态不会重复发送', async (t) => {
  const { service, sent, config, weather, store, onebot } = await fixture(t)
  config.value.weather.subscriptions = [config.value.weather.subscriptions[0]]
  let attempts = 0
  onebot.sendPrivate = async (userId, message) => { attempts += 1; if (attempts === 1) throw new Error('离线'); sent.push({ userId, message }) }
  await service.tick(at('08:00')); assert.equal(attempts, 1)
  await service.tick(at('08:00') + 30000); assert.equal(attempts, 1)
  await service.tick(at('08:01')); assert.equal(attempts, 2)
  const reloaded = new WeatherReminderService(config, onebot, logger, store, weather, { file: service.file })
  reloaded.state = JSON.parse(await fs.readFile(service.file, 'utf8'))
  await reloaded.tick(at('09:00')); assert.equal(sent.length, 1)
  config.value.weather.remindersEnabled = false
  await reloaded.tick(at('21:30')); assert.equal(sent.length, 1)
})

test('明天的预报缺失时不把后天或今天误当成明天发送，跨天不补昨天', async (t) => {
  const { service, weather, sent, config } = await fixture(t)
  config.value.weather.subscriptions = [config.value.weather.subscriptions[0]]
  weather.query = async () => ({ city: '上海', forecast: [{ date: '2026-10-26' }, { date: '2026-10-28' }] })
  await service.tick(at('21:30')); assert.equal(sent.length, 0)
  await service.tick(Date.parse('2026-10-27T00:01:00+08:00')); assert.equal(sent.length, 0)
  assert.equal(Object.keys(service.state.retries).length, 1)
})
