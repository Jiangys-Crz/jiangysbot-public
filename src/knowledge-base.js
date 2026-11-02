import dns from 'node:dns/promises'
import net from 'node:net'
import path from 'node:path'
import { DATA_DIR, cosine, localEmbedding, readJson, writeJson } from './utils.js'

const MAX_TEXT_LENGTH = 1_000_000
const CHUNK_LENGTH = 800
const CHUNK_OVERLAP = 120

function cleanText(value) {
  return String(value || '').replace(/\r/g, '').replace(/\u00a0/g, ' ').replace(/\s+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim()
}

function htmlToText(html) {
  return cleanText(String(html)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|tr|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"'))
}

function jsonDocuments(value, fallbackTitle = 'JSON 知识库') {
  if (typeof value === 'string') return [{ title: fallbackTitle, content: value }]
  if (Array.isArray(value)) return value.flatMap((item, index) => jsonDocuments(item, `${fallbackTitle} #${index + 1}`))
  if (!value || typeof value !== 'object') return []
  const content = value.content ?? value.text ?? value.body ?? value.markdown ?? value.answer ?? value.description
  if (typeof content === 'string') return [{ title: String(value.title ?? value.name ?? fallbackTitle), content }]
  const commonList = value.documents ?? value.items ?? value.data ?? value.entries ?? value.knowledge ?? value.chunks
  if (Array.isArray(commonList)) return commonList.flatMap((item, index) => jsonDocuments(item, `${value.title ?? value.name ?? fallbackTitle} #${index + 1}`))
  return Object.entries(value).flatMap(([key, item]) => jsonDocuments(item, `${fallbackTitle} · ${key}`))
}

function chunkText(text) {
  const clean = cleanText(text).slice(0, MAX_TEXT_LENGTH); const chunks = []; let start = 0
  while (start < clean.length) {
    let end = Math.min(clean.length, start + CHUNK_LENGTH)
    if (end < clean.length) { const natural = Math.max(clean.lastIndexOf('\n', end), clean.lastIndexOf('。', end), clean.lastIndexOf('！', end), clean.lastIndexOf('？', end)); if (natural > start + 250) end = natural + 1 }
    const content = clean.slice(start, end).trim(); if (content) chunks.push(content)
    if (end >= clean.length) break
    start = Math.max(start + 1, end - CHUNK_OVERLAP)
  }
  return chunks
}

function forbiddenIp(ip) {
  if (net.isIP(ip) === 4) return /^(0\.|10\.|127\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(ip)
  const normalized = ip.toLowerCase(); return normalized === '::1' || normalized.startsWith('fc') || normalized.startsWith('fd') || normalized.startsWith('fe80:')
}

async function assertPublicUrl(value) {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('知识库链接仅支持 http 或 https')
  if (url.username || url.password || ['localhost', 'localhost.localdomain'].includes(url.hostname.toLowerCase())) throw new Error('不允许导入本机或内网链接')
  const records = net.isIP(url.hostname) ? [{ address: url.hostname }] : await dns.lookup(url.hostname, { all: true })
  if (!records.length || records.some((record) => forbiddenIp(record.address))) throw new Error('不允许导入本机或内网链接')
  return url
}

export class KnowledgeBase {
  constructor(config, logger) { this.config = config; this.logger = logger; this.file = path.join(DATA_DIR, 'knowledge-base.json'); this.data = { version: 1, sources: [] } }
  async init() {
    const saved = await readJson(this.file, this.data)
    this.data = { version: 1, sources: Array.isArray(saved.sources) ? saved.sources : [] }
    this.logger.info('JiangysBot/KnowledgeBase', `load sources=${this.data.sources.length} chunks=${this.chunkCount()}`)
  }
  async save() { await writeJson(this.file, this.data) }
  chunkCount() { return this.data.sources.reduce((total, source) => total + (source.chunks?.length || 0), 0) }
  activeSources() { return this.data.sources.filter((source) => source.enabled !== false) }
  status() { return { enabled: Boolean(this.config.value.knowledgeBase?.enabled), sources: this.data.sources.length, activeSources: this.activeSources().length, chunks: this.chunkCount() } }
  list() { return this.data.sources.map(({ id, title, sourceUrl, importedAt, chunks, enabled }) => ({ id, title, sourceUrl, importedAt, chunks: chunks?.length || 0, enabled: enabled !== false })) }
  async setEnabled(id, enabled) {
    const source = this.data.sources.find((item) => item.id === id); if (!source) return null
    source.enabled = Boolean(enabled); await this.save()
    this.logger.info('JiangysBot/KnowledgeBase', `source enabled=${Boolean(enabled)} id=${id} title=${JSON.stringify(source.title)}`)
    return { id: source.id, title: source.title, enabled: source.enabled }
  }
  async importDocuments(documents, metadata = {}) {
    const sourceChunks = documents.flatMap((document) => chunkText(document.content).map((content, index) => ({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${index}`, title: cleanText(document.title || metadata.title || '未命名知识'), content, embedding: localEmbedding(content) })))
    if (!sourceChunks.length) throw new Error('没有可导入的有效文本内容')
    const source = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, title: cleanText(metadata.title || documents[0]?.title || '未命名知识库').slice(0, 120), sourceUrl: metadata.sourceUrl || '', importedAt: new Date().toISOString(), enabled: true, chunks: sourceChunks }
    this.data.sources.unshift(source); await this.save()
    this.logger.info('JiangysBot/KnowledgeBase', `import source=${source.id} title=${JSON.stringify(source.title)} chunks=${sourceChunks.length}`)
    return { id: source.id, title: source.title, chunks: sourceChunks.length }
  }
  async importJson(content, fileName = 'knowledge-base.json') {
    let parsed; try { parsed = typeof content === 'string' ? JSON.parse(content) : content } catch { throw new Error('JSON 文件格式无效') }
    return this.importDocuments(jsonDocuments(parsed, path.basename(fileName, path.extname(fileName))), { title: path.basename(fileName, path.extname(fileName)) })
  }
  async importUrl(value) {
    const url = await assertPublicUrl(value); const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 15_000)
    try {
      const response = await fetch(url, { signal: controller.signal, redirect: 'error', headers: { Accept: 'text/html,application/json,text/plain;q=0.9', 'User-Agent': 'JiangysBot-KnowledgeBase/1.0' } })
      if (!response.ok) throw new Error(`链接请求失败：HTTP ${response.status}`)
      const length = Number(response.headers.get('content-length') || 0); if (length > 2_000_000) throw new Error('链接内容超过 2MB 限制')
      const body = (await response.text()).slice(0, 2_000_000); const type = response.headers.get('content-type') || ''
      if (type.includes('json') || url.pathname.toLowerCase().endsWith('.json')) return this.importJson(body, path.basename(url.pathname) || 'knowledge-base.json')
      const text = htmlToText(body); return this.importDocuments([{ title: url.hostname, content: text }], { title: url.hostname, sourceUrl: url.toString() })
    } catch (error) { if (error.name === 'AbortError') throw new Error('链接请求超时') ; throw error } finally { clearTimeout(timer) }
  }
  async remove(id) {
    const index = this.data.sources.findIndex((source) => source.id === id); if (index < 0) return false
    const [source] = this.data.sources.splice(index, 1); await this.save(); this.logger.warn('JiangysBot/KnowledgeBase', `delete source=${source.id} chunks=${source.chunks?.length || 0}`); return true
  }
  search(query) {
    const cfg = this.config.value.knowledgeBase || {}; if (!cfg.enabled) return []
    const vector = localEmbedding(query); const entries = this.activeSources().flatMap((source) => (source.chunks || []).map((chunk) => ({ ...chunk, sourceId: source.id, sourceTitle: source.title, sourceUrl: source.sourceUrl })))
    const threshold = Number(cfg.threshold ?? 0.18); const topN = Math.max(1, Number(cfg.topN ?? 4))
    const matches = entries.map((entry) => ({ ...entry, score: cosine(vector, entry.embedding) })).filter((entry) => entry.score >= threshold).sort((a, b) => b.score - a.score).slice(0, topN)
    this.logger.info('JiangysBot/KnowledgeBase', `search candidates=${entries.length} matches=${matches.length} threshold=${threshold}`); return matches
  }
}
