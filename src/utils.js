import fs from 'node:fs/promises'
import path from 'node:path'

export const ROOT = path.resolve(import.meta.dirname, '..')
// JIANGYSBOT_DATA_DIR 允许测试或特殊部署把运行数据放到其它目录
export const DATA_DIR = process.env.JIANGYSBOT_DATA_DIR ? path.resolve(process.env.JIANGYSBOT_DATA_DIR) : path.join(ROOT, 'data')

export async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true })
}

export async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(`读取 JSON 失败 ${file}:`, error.message)
    return structuredClone(fallback)
  }
}

export async function writeJson(file, value) {
  await ensureDir(path.dirname(file))
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  await fs.rename(temp, file)
}

export function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return structuredClone(patch)
  const result = structuredClone(base || {})
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) result[key] = deepMerge(result[key], value)
    else result[key] = structuredClone(value)
  }
  return result
}

export function isQQOpenId(value) { return typeof value === 'string' && /^[\da-f]{32}$/i.test(value) }

export function extractQQ(value) {
  const id = String(value ?? '').split(/[:：]/, 1)[0].trim()
  return isQQOpenId(id) || /^\d+$/.test(id) ? id : ''
}

export function listToText(value) {
  return Array.isArray(value) ? value.join('\n') : String(value ?? '')
}

export function textToList(value) {
  return Array.isArray(value) ? value.map(String).map((s) => s.trim()).filter(Boolean) : String(value ?? '').split(/[\n,，]+/).map((s) => s.trim()).filter(Boolean)
}

export function clamp(value, min, max) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : min
}

export function shanghaiDate(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
}

// 由 YYYY-MM-DD 日期字符串直接推算“周几”（周一…周日），不依赖服务器时区。
export function weekdayLabel(date) {
  const match = String(date ?? '').match(/\d{4}-\d{2}-\d{2}/)
  if (!match) return ''
  const [year, month, day] = match[0].split('-').map(Number)
  return `周${'日一二三四五六'[new Date(Date.UTC(year, month - 1, day)).getUTCDay()]}`
}

// 所有面向用户的相对时间判断统一使用中国标准时间，避免服务器时区影响结果。
export function shanghaiTime(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]))
  const hour = Number(parts.hour); const minute = Number(parts.minute)
  const period = hour < 5 ? '凌晨' : hour < 12 ? '上午' : hour < 14 ? '中午' : hour < 18 ? '下午' : '晚上'
  const weekday = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', weekday: 'short' }).format(date)
  const dateText = `${parts.year}年${parts.month}月${parts.day}日`
  const time = `${parts.hour}:${parts.minute}`
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time, hour, minute, weekday, period, text: `${dateText} ${weekday} ${period}${time}` }
}

export function shanghaiDateTime(value) {
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(value))
}

export function plainMessage(message) {
  if (typeof message === 'string') return message.replace(/\[CQ:[^\]]+]/g, '').trim()
  if (!Array.isArray(message)) return String(message ?? '').trim()
  return message.filter((segment) => segment?.type === 'text').map((segment) => segment.data?.text || '').join('').trim()
}

export function atTargets(message) {
  if (Array.isArray(message)) return message.filter((segment) => segment?.type === 'at' && segment.data?.qq != null).map((segment) => String(segment.data.qq)).filter(Boolean)
  if (typeof message !== 'string') return []
  return [...message.matchAll(/\[CQ:at,([^\]]*)\]/gu)].map((match) => match[1].split(',').find((part) => part.startsWith('qq='))?.slice(3)).filter(Boolean)
}

export function isAt(message, selfId) { return selfId != null && atTargets(message).includes(String(selfId)) }

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return 0
  let dot = 0; let aa = 0; let bb = 0
  const length = Math.min(a.length, b.length)
  for (let i = 0; i < length; i += 1) { dot += a[i] * b[i]; aa += a[i] ** 2; bb += b[i] ** 2 }
  return aa && bb ? dot / Math.sqrt(aa * bb) : 0
}

export function localEmbedding(text, size = 256) {
  const vector = Array(size).fill(0)
  const normalized = String(text ?? '').toLowerCase().replace(/\s+/g, '')
  for (let i = 0; i < normalized.length; i += 1) {
    const token = normalized.slice(i, i + 2)
    let hash = 2166136261
    for (const char of token) { hash ^= char.codePointAt(0); hash = Math.imul(hash, 16777619) }
    vector[Math.abs(hash) % size] += 1
  }
  const norm = Math.sqrt(vector.reduce((sum, n) => sum + n * n, 0)) || 1
  return vector.map((n) => n / norm)
}
