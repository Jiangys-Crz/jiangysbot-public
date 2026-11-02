import { clamp, sleep } from './utils.js'

// 拟人化发送节奏：真人不会秒回，也不会在同一时刻向所有人同时群发。
// 延时由两部分组成：
// 1) 基础延时（默认在 2~3 秒之间随机），保证任何一条消息都不会瞬间发出；
// 2) 按字数计算的“打字时间”，增长速度是次线性的（默认指数 0.7），
//    所以字数越多延时越长，但不会随字数线性膨胀到不可用。
export const humanDelayDefaults = {
  enabled: true,
  minDelayMs: 2000,
  minDelayJitterMs: 1000,
  perCharMs: 160,
  lengthExponent: 0.7,
  freeChars: 4,
  jitterRatio: 0.35,
  maxDelayMs: 30000,
  broadcastGapMinMs: 2000,
  broadcastGapMaxMs: 3000,
}

// 没有 humanDelay 段（老配置或只关心其它逻辑的单元测试）时视为关闭；
// 正常运行由 ConfigManager 合并 defaults 后提供该配置段。
export function humanDelayOptions(config) {
  const raw = config?.value?.humanDelay
  if (!raw) return { ...humanDelayDefaults, enabled: false }
  return { ...humanDelayDefaults, ...raw }
}

export function randomBetween(min, max, random = Math.random) {
  const low = Math.max(0, Number(min) || 0); const high = Math.max(low, Number(max) || 0)
  return low + random() * (high - low)
}

// 按消息字数随机出拟人延时：至少 minDelayMs（默认 2~3 秒随机），
// 字数越多延时越长，但使用次线性增长并叠加随机抖动，避免“字数一多就等太久”。
export function messageDelayMs(text, options = {}) {
  const cfg = { ...humanDelayDefaults, ...options }
  if (!cfg.enabled) return 0
  const length = [...String(text ?? '')].length
  const base = randomBetween(cfg.minDelayMs, cfg.minDelayMs + Math.max(0, Number(cfg.minDelayJitterMs) || 0))
  const exponent = clamp(cfg.lengthExponent, 0.1, 2)
  const effective = Math.max(0, length - Math.max(0, Number(cfg.freeChars) || 0))
  const growth = (Number(cfg.perCharMs) || 0) * Math.max(0, effective) ** exponent * randomBetween(1 - (Number(cfg.jitterRatio) || 0), 1 + (Number(cfg.jitterRatio) || 0))
  return Math.round(clamp(base + growth, cfg.minDelayMs, Math.max(Number(cfg.minDelayMs) || 0, Number(cfg.maxDelayMs) || 0)))
}

// 距离“基准时刻”还需要等待多久：已经过去的生成、网络耗时会被扣掉，
// 避免回复本身已经等了很久时还额外多等一轮。
export function remainingDelayMs(text, elapsedMs, options = {}) {
  return Math.max(0, messageDelayMs(text, options) - Math.max(0, Number(elapsedMs) || 0))
}

// 单条消息的等待时间：以 base（本会话上一次发送或收到消息的时刻）为基准，
// 并用 minimumMs 兜底分句之间的最小间隔。
export function segmentDelayMs(text, { base = Date.now(), minimumMs = 0, options = {}, now = Date.now() } = {}) {
  return Math.max(remainingDelayMs(text, Number(now) - Number(base), options), Math.max(0, Number(minimumMs) || 0))
}

// 群发间隔：提醒、广播这类一次要发给很多人的消息，每人之间随机隔 2~3 秒。
export function broadcastGapMs(options = {}) {
  const cfg = { ...humanDelayDefaults, ...options }
  if (!cfg.enabled) return 0
  const min = Math.max(0, Number(cfg.broadcastGapMinMs) || 0)
  const max = Math.max(min, Number(cfg.broadcastGapMaxMs) || 0)
  return Math.round(randomBetween(min, max))
}

// 串行发送节拍器：保证同一批消息里任意两次发送之间至少隔一段拟人化的随机时间。
// 只在按顺序 await 的批量发送循环里使用（提醒、课表提醒、定时任务、广播）。
export class SendPacer {
  constructor(config, logger = null, label = 'JiangysBot/HumanDelay') {
    this.config = config; this.logger = logger; this.label = label; this.lastSentAt = 0
  }
  async waitGap() {
    const gap = broadcastGapMs(humanDelayOptions(this.config))
    if (!gap) return 0
    const wait = this.lastSentAt + gap - Date.now()
    if (wait <= 0) return 0
    this.logger?.info?.(this.label, `batch spacing wait=${Math.round(wait)}ms gap=${gap}ms`)
    await sleep(wait)
    return wait
  }
  async run(send) {
    await this.waitGap()
    try { return await send() } finally { this.lastSentAt = Date.now() }
  }
}
