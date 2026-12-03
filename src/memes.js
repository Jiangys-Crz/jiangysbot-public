import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { DATA_DIR, cosine, ensureDir, localEmbedding, readJson, writeJson } from './utils.js'

function invalid(message) { throw Object.assign(new Error(message), { status: 400 }) }

const MOOD_EMOJI = [
  [/庆祝|恭喜|好耶|撒花/, '🎉'], [/招呼|挥手|你好|再见/, '👋'],
  [/大哭|流泪|委屈|难过|伤心/, '😢'], [/愤怒|生气|恼火/, '😠'],
  [/疑惑|困惑|问号|思考/, '🤔'], [/震惊|惊讶|吃惊/, '😮'],
  [/无语|无奈|尴尬/, '😅'], [/困倦|睡觉|晚安/, '😴'], [/点赞|赞同|支持/, '👍'],
  [/爱心|喜欢|比心|亲亲/, '🥰'], [/开心|大笑|高兴|快乐/, '😄'],
]

export function memeEmoji(item) {
  const text = [item?.name, ...(item?.tags || []), item?.meaning].filter(Boolean).join(' ')
  const explicit = text.match(/\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})*(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})*)*/u)?.[0]
  return explicit || MOOD_EMOJI.find(([pattern]) => pattern.test(text))?.[1] || '🙂'
}

// 发图记录仅供内部使用；兼容旧记录被模型复述、换行或截断的情况。
export function stripMemeActions(value) {
  return String(value ?? '').replace(/[\[【［]\s*(?:已(?:经)?\s*)?(?:发送|发出)\s*(?:一(?:个|张)\s*)?表情包[^\]】］]*(?:[\]】］]|$)/gu, '').trim()
}

export function isMemeRequest(value) {
  const text = String(value || '').replace(/\s+/gu, '').replace(/小表情(?:包)?/gu, '表情包')
  if (!/(?:表情包|梗图|表情图)/u.test(text)) return false
  if (/(?:不用|不想看|不想要).{0,12}(?:表情包|梗图|表情图)/u.test(text)) return false
  if (/(?:不要|别|不用|不必|无需|禁止).{0,8}(?:发|来|丢|甩|用)/u.test(text)) return false
  if (/(?:怎么|如何|怎样|为什么|为啥).{0,8}(?:发|上传|设置|管理)/u.test(text)) return false
  return /(?:发(?:送)?|来|丢|甩|想看|想要|给我看看).{0,24}(?:表情包|梗图|表情图)/u.test(text)
    || /(?:用|拿).{0,12}(?:表情包|梗图|表情图).{0,6}(?:回(?:复)?|回应|表达)/u.test(text)
    || /(?:表情包|梗图|表情图).{0,8}(?:发(?:给我)?一[个张]|发来|发给我)/u.test(text)
}

export function decodeMemeImage(value) {
  const match = String(value || '').match(/^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/)
  if (!match) invalid('表情包仅支持 PNG、JPEG、GIF、WebP 图片文件')
  if (match[2].length > 7 * 1024 * 1024) invalid('每张表情包不能超过 5MB')
  const buffer = Buffer.from(match[2], 'base64')
  if (!buffer.length || buffer.length > 5 * 1024 * 1024) invalid('每张表情包不能超过 5MB，且不能为空')
  const type = match[1]
  const valid = type === 'png' ? buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    : type === 'jpeg' ? buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255
      : type === 'gif' ? /^GIF8[79]a/.test(buffer.subarray(0, 6).toString())
        : buffer.subarray(0, 4).toString() === 'RIFF' && buffer.subarray(8, 12).toString() === 'WEBP'
  if (!valid) invalid('表情包文件内容与图片类型不符')
  return { buffer, type, hash: crypto.createHash('sha256').update(buffer).digest('hex') }
}

function metadata(input) {
  const name = String(input.name || '').trim().slice(0, 100)
  const tags = Array.isArray(input.tags) ? input.tags : String(input.tags || '').split(/[,，、\s]+/)
  if (tags.length > 30) invalid('每个表情包最多设置 30 个标签')
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') invalid('表情包启用状态必须是布尔值')
  return { name, tags: [...new Set(tags.map((tag) => String(tag).trim().slice(0, 30)).filter(Boolean))], meaning: String(input.meaning || '').trim().slice(0, 1000), enabled: input.enabled !== false }
}

export class MemeStore {
  constructor(options = {}) {
    this.dir = options.dir || path.join(DATA_DIR, 'memes'); this.file = path.join(this.dir, 'index.json')
    this.data = { nextId: 1, items: [] }; this.queue = Promise.resolve()
  }
  async init() { await ensureDir(this.dir); this.data = await readJson(this.file, this.data); this.data.nextId = Math.max(this.data.nextId || 1, ...this.data.items.map((item) => item.id + 1)); return this }
  mutate(operation) { const pending = this.queue.catch(() => {}).then(operation); this.queue = pending; return pending }
  list() { return this.data.items.map(({ hash, type, ...item }) => ({ ...structuredClone(item), url: `/api/memes/${item.id}/image` })) }
  find(id) { return this.data.items.find((item) => item.id === Number(id)) }
  imagePath(item) { return path.join(this.dir, `${item.id}.${item.type}`) }
  async buffer(id) { const item = this.find(id); return item ? fs.readFile(this.imagePath(item)) : null }
  async save() { await writeJson(this.file, this.data) }
  async addBatch(inputs) {
    if (!Array.isArray(inputs) || !inputs.length || inputs.length > 30) invalid('每批请选择 1～30 张表情包')
    // 整批校验后才写入，避免一张格式有误造成半批导入。
    const parsed = inputs.map((input) => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('表情包条目必须包含图片文件')
      return { ...decodeMemeImage(input.image), meta: metadata(input) }
    })
    return this.mutate(async () => {
      const ids = []
      for (const image of parsed) {
        const existing = this.data.items.find((item) => item.hash === image.hash)
        if (existing) { ids.push(existing.id); continue }
        const id = this.data.nextId++
        const item = { id, ...image.meta, name: image.meta.name || `表情包 ${id}`, hash: image.hash, type: image.type, createdAt: new Date().toISOString() }
        await fs.writeFile(this.imagePath(item), image.buffer, { mode: 0o600 })
        this.data.items.push(item); ids.push(id)
      }
      await this.save()
      return ids.map((id) => this.list().find((item) => item.id === id))
    })
  }
  async update(id, patch) {
    return this.mutate(async () => {
      const item = this.find(id); if (!item) return null
      Object.assign(item, metadata({ ...item, ...patch })); await this.save()
      return this.list().find((entry) => entry.id === item.id)
    })
  }
  async remove(id) {
    return this.mutate(async () => {
      const item = this.find(id); if (!item) return null
      this.data.items = this.data.items.filter((entry) => entry.id !== item.id); await this.save()
      await fs.rm(this.imagePath(item), { force: true }); return item
    })
  }
  candidates(text, limit = 30) {
    const embedding = localEmbedding(text)
    return this.list().filter((item) => item.enabled && item.meaning && item.tags.length).map((item) => ({ ...item, score: cosine(embedding, localEmbedding(`${item.tags.join(' ')} ${item.meaning}`)) })).sort((a, b) => b.score - a.score || a.id - b.id).slice(0, limit)
  }
}
