import path from 'node:path'
import { SendPacer } from './human-delay.js'
import { DATA_DIR, readJson, shanghaiDate, shanghaiTime, writeJson } from './utils.js'

export class WeatherReminderService {
  constructor(config, onebot, logger, store, weather, options = {}) {
    this.config = config; this.onebot = onebot; this.logger = logger; this.store = store; this.weather = weather
    this.file = options.file || path.join(DATA_DIR, 'weather-reminders.json')
    this.state = { delivered: {}, retries: {} }; this.timer = null; this.ticking = false
    this.pacer = new SendPacer(config, logger, 'JiangysBot/WeatherReminder')
  }
  async init() { this.state = await readJson(this.file, this.state); this.reschedule(); await this.tick() }
  reschedule() {
    clearInterval(this.timer)
    this.timer = setInterval(() => this.tick().catch((error) => this.logger.warn('JiangysBot/WeatherReminder', error.message)), 10000)
    this.timer.unref()
  }
  async save() { await writeJson(this.file, this.state) }
  async tick(now = Date.now()) {
    const cfg = this.config.value.weather
    if (this.ticking || !cfg.enabled || !cfg.remindersEnabled || this.config.value.bot?.enabled === false) return
    this.ticking = true
    try {
      const current = shanghaiTime(new Date(now)); const minutes = current.hour * 60 + current.minute
      // 在当前发送时段内补发；不把昨晚或昨天的天气带到下一天。
      if (minutes < 480) return
      const evening = minutes >= 1290; const offset = evening ? 1 : 0
      const targetDate = shanghaiDate(new Date(now + offset * 86400000))
      let changed = false
      for (const subscription of cfg.subscriptions || []) {
        if (subscription.enabled === false) continue
        const key = `${current.date}:${evening ? 'evening' : 'morning'}:${subscription.userId}`
        if (this.state.delivered[key] || this.state.retries[key]?.at > now) continue
        try {
          const city = subscription.city || (await this.store.getUser(subscription.userId)).location
          if (!city) throw new Error('未设置订阅城市或用户常用位置')
          const data = await this.weather.query(city)
          if (!data.forecast?.some((day) => day.date === targetDate)) throw new Error(`天气接口未提供 ${targetDate} 的预报，等待重试`)
          const query = { city, dayOffset: offset, rangeDays: 1, original: `${evening ? '明天' : '今天'}天气和出行建议` }
          const reply = this.weather.buildReply(data, query, new Date(now))
          await this.pacer.run(() => this.onebot.sendPrivate(subscription.userId, `🌤 ${evening ? '明日' : '今日'}天气提醒（${targetDate}）\n${reply.fallback}`))
          this.state.delivered[key] = new Date(now).toISOString(); delete this.state.retries[key]
          // 每个收件人发送后立即保存，后续收件人失败不会导致前面的重复收到。
          await this.save()
        } catch (error) {
          this.state.retries[key] = { at: now + 60000, error: error.message }
          this.logger.warn('JiangysBot/WeatherReminder', `retry user_id=${subscription.userId} error=${error.message}`)
        }
        changed = true
      }
      const cutoff = shanghaiDate(new Date(now - 7 * 86400000))
      for (const collection of [this.state.delivered, this.state.retries]) for (const key of Object.keys(collection)) {
        if (key.slice(0, 10) < cutoff) { delete collection[key]; changed = true }
      }
      if (changed) await this.save()
    } finally { this.ticking = false }
  }
}
