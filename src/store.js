import fs from 'node:fs/promises'
import path from 'node:path'
import { DATA_DIR, atTargets, cosine, ensureDir, localEmbedding, readJson, shanghaiDate, writeJson } from './utils.js'

import { normalizeVPHistory } from './vp-history.js'

const MAX_COMPRESSION_CHARS = 12000

export class Store {
  constructor(config, logger) {
    this.config = config; this.logger = logger
    this.usersFile = path.join(DATA_DIR, 'users.json')
    this.runtimeFile = path.join(DATA_DIR, 'runtime.json')
    this.conversationLogDir = path.join(DATA_DIR, 'conversation_logs')
    this.users = {}; this.runtime = { startCount: 0, messages: 0, replies: 0, startedAt: null }
    this.contexts = new Map(); this.userSaves = Promise.resolve(); this.lastConversationCompressionDay = ''; this.conversationCompressor = null
  }
  async init() {
    await ensureDir(DATA_DIR)
    const rawUsers = await readJson(this.usersFile, {})
    this.users = Array.isArray(rawUsers) ? Object.fromEntries(rawUsers.map((u) => [String(u.userid), this.normalizeUser(u)])) : Object.fromEntries(Object.entries(rawUsers).map(([id, u]) => [id, this.normalizeUser(u)]))
    this.runtime = { ...this.runtime, ...(await readJson(this.runtimeFile, {})), startCount: Number((await readJson(this.runtimeFile, {})).startCount || 0) + 1, startedAt: new Date().toISOString() }
    await Promise.all([this.saveUsers(), this.saveRuntime()])
    this.logger.info('JiangysBot/Database', `load users=${Object.keys(this.users).length} start_count=${this.runtime.startCount}`)
  }
  normalizeUser(user = {}) {
    const parseObject = (value) => { try { return typeof value === 'string' ? JSON.parse(value || '{}') : (value || {}) } catch { return {} } }
    return {
      userId: String(user.userId || user.userid || ''), username: user.username || user.usersname || '', p: Number(user.p || 0), usage: Number(user.usage || 0),
      location: user.location || '', items: parseObject(user.items), portrait: user.portrait || '', mood: Number(user.mood || 0),
      ...(user.lastVPLookup?.kind === 'vp' && Number.isFinite(user.lastVPLookup.at) && {
        lastVPLookup:{kind:'vp',at:user.lastVPLookup.at,query:String(user.lastVPLookup.query || '').slice(0,180),contests:normalizeVPHistory(user.lastVPLookup.contests)}
      }),
      ...(Array.isArray(user.vpHistory) && {vpHistory: normalizeVPHistory(user.vpHistory)}),
      assistantPreferences: Object.fromEntries(Object.entries(user.assistantPreferences || {}).filter(([key, text]) =>
        /^[\p{L}\p{N} _-]{1,30}$/u.test(key) && !['__proto__', 'constructor', 'prototype'].includes(key) && typeof text === 'string' && text.length <= 1500)),
      privateFavorability: Number(user.privateFavorability ?? user.favorability ?? this.config.value.favorability.initial),
      groupFavorability: parseObject(user.groupFavorability), groupNicknames: parseObject(user.groupNicknames),
      favorabilityDates: { private: user.privateFavorabilityDate || '', ...parseObject(user.groupFavorabilityDates) }, usageDate: user.usageDate || '',
    }
  }
  async saveUsers(users = this.users) { await writeJson(this.usersFile, users) }
  // All profiles share one file. Serialize commits across users and publish a
  // new snapshot only after its atomic write succeeds.
  commitUsers(change) {
    const next = this.userSaves.then(async () => {
      const users = {...this.users}
      const result = await change(users)
      await this.saveUsers(users)
      this.users = users
      return result
    })
    this.userSaves = next.catch(() => {})
    return next
  }
  async removeUsers(ids) {
    return this.commitUsers(users => {
      const removed = [...new Set(Array.isArray(ids) ? ids.map(String) : [])].filter(id => Object.hasOwn(users, id))
      for (const id of removed) delete users[id]
      return removed
    })
  }
  async saveRuntime() { await writeJson(this.runtimeFile, this.runtime) }
  async mutateUser(id, username, mutate) {
    return this.commitUsers(async users => {
      const key = String(id)
      const user = users[key] ? structuredClone(users[key]) : this.normalizeUser({userId:key,username})
      if (username) user.username = username
      users[key] = user
      return await mutate(user) ?? user
    })
  }
  async getUser(id, username = '') {
    const key = String(id)
    if (!this.users[key]) await this.mutateUser(key, username, () => {})
    return this.users[key]
  }
  scope(event) { return event.message_type === 'private' ? `private-${event.user_id}` : `group-${event.group_id}-${event.user_id}` }
  channelScope(event) { return event.message_type === 'private' ? `private-${event.user_id}` : `group-${event.group_id}` }
  addContext(event, role, content) {
    const key = this.channelScope(event); const list = this.contexts.get(key) || []
    list.push({ role, name: role === 'assistant' ? '回复' : (event.sender?.card || event.sender?.nickname || String(event.user_id)), userId: String(event.user_id), messageId: role === 'user' ? String(event.message_id || '') : '', addressedTo: role === 'assistant' ? [String(event.user_id)] : atTargets(event.message ?? event.raw_message), content: String(content).slice(0, 1500), time: new Date().toISOString() })
    this.contexts.set(key, list.slice(-Math.max(4, this.config.value.memory.contextLength * 2)))
  }
  getContext(event) { return (this.contexts.get(this.channelScope(event)) || []).slice(-this.config.value.memory.contextLength) }
  memoryFile(folder, scope) { return path.join(folder === 'conversation_logs' ? this.conversationLogDir : path.join(DATA_DIR, folder), `${encodeURIComponent(scope)}.json`) }
  setConversationCompressor(compressor) { this.conversationCompressor = compressor }
  async maybeCompressConversations(force = false) {
    const cfg = this.config.value.memory; const today = shanghaiDate(); if (!cfg.conversationCompressionEnabled || !this.conversationCompressor || (!force && this.lastConversationCompressionDay === today)) return
    await this.compressOldConversations(); this.lastConversationCompressionDay = today
  }
  async compressOldConversations(now = Date.now()) {
    const days = Math.max(1, Number(this.config.value.memory.conversationCompressionDays || 7)); const cutoff = now - days * 24 * 60 * 60 * 1000
    const files = (await fs.readdir(this.conversationLogDir).catch(() => [])).filter((file) => file.endsWith('.json')); let compacted = 0; let changed = 0
    for (const file of files) {
      const fullPath = path.join(this.conversationLogDir, file); const entries = await readJson(fullPath, []); if (!Array.isArray(entries)) continue
      const expired = entries.filter((item) => { const time = Date.parse(item.time); return !item.compressed && Number.isFinite(time) && time < cutoff }); if (!expired.length) continue
      let scope; try { scope = decodeURIComponent(file.slice(0, -'.json'.length)) } catch { scope = file.slice(0, -'.json'.length) }
      const batches = []; let batch = []; let chars = 0
      for (const entry of expired) {
        const size = String(entry.content || '').length + 80
        if (batch.length && (chars + size > MAX_COMPRESSION_CHARS || batch.length >= 80)) { batches.push(batch); batch = []; chars = 0 }
        batch.push(entry); chars += size
      }
      if (batch.length) batches.push(batch)
      const summaries = []
      for (const items of batches) {
        const content = String(await this.conversationCompressor(items, scope) || '').trim(); if (!content) throw new Error(`AI 未返回会话摘要 scope=${scope}`)
        summaries.push({ time: items.at(-1).time, role: 'summary', compressed: true, rangeStart: items[0].time, rangeEnd: items.at(-1).time, sourceEntries: items.length, content: content.slice(0, 6000) })
      }
      await writeJson(fullPath, [...entries.filter((item) => !expired.includes(item)), ...summaries].sort((a, b) => String(a.time).localeCompare(String(b.time))))
      compacted += expired.length; changed += 1
    }
    if (compacted) this.logger.info('JiangysBot/Memory', `conversation compressed files=${changed} entries=${compacted} retention_days=${days}`)
  }
  async appendConversation(event, role, content) {
    await this.maybeCompressConversations()
    const file = this.memoryFile('conversation_logs', this.scope(event)); const list = await readJson(file, [])
    list.push({ time: new Date().toISOString(), role, userId: String(event.user_id), username: event.sender?.card || event.sender?.nickname || '', content: String(content).slice(0, 2000) })
    await writeJson(file, list.slice(-1000))
    this.logger.info('JiangysBot/Memory', `conversation write scope=${this.scope(event)} role=${role} length=${String(content).length} total=${Math.min(list.length, 1000)}`)
  }
  async remember(event, role, content) {
    const cfg = this.config.value.memory; const text = String(content || '').trim()
    if (!cfg.ragEnabled) { this.logger.info('JiangysBot/Memory', `rag skip reason=disabled role=${role}`); return }
    if (text.length < cfg.ragMinLength) { this.logger.info('JiangysBot/Memory', `rag skip reason=too_short role=${role} length=${text.length}`); return }
    if (cfg.blockedWords.some((word) => text.includes(word))) { this.logger.info('JiangysBot/Memory', `rag skip reason=blocked_word role=${role}`); return }
    const scopes = event.message_type === 'private' ? [this.scope(event)] : [this.channelScope(event), this.scope(event)]
    await Promise.all(scopes.map(async (scope) => {
      const file = this.memoryFile('rag_memories', scope); const list = await readJson(file, [])
      list.push({ time: new Date().toISOString(), scope, userId: String(event.user_id), username: event.sender?.card || event.sender?.nickname || '', role, content: text.slice(0, 1000), embedding: localEmbedding(text) })
      await writeJson(file, list.slice(-cfg.ragMaxEntries))
    }))
    this.logger.info('JiangysBot/Memory', `rag write scopes=${scopes.join(',')} role=${role} length=${text.length}`)
  }
  async searchMemories(event, query) {
    const cfg = this.config.value.memory; if (!cfg.ragEnabled) return []
    const vector = localEmbedding(query); const scopes = event.message_type === 'private' ? [this.scope(event)] : [this.channelScope(event), this.scope(event)]
    const entries = (await Promise.all(scopes.map((scope) => readJson(this.memoryFile('rag_memories', scope), [])))).flat()
    const matches = entries.map((entry) => ({ ...entry, score: cosine(vector, entry.embedding) })).filter((entry) => entry.score >= cfg.ragThreshold).sort((a, b) => b.score - a.score).slice(0, cfg.ragTopN)
    this.logger.info('JiangysBot/Memory', `rag search scopes=${scopes.join(',')} candidates=${entries.length} matches=${matches.length} threshold=${cfg.ragThreshold}`)
    return matches
  }
  async clearScope(event) {
    this.contexts.delete(this.channelScope(event))
    for (const folder of ['conversation_logs', 'rag_memories']) await fs.rm(this.memoryFile(folder, this.scope(event)), { force: true })
    this.logger.info('JiangysBot/Memory', `clear scope=${this.scope(event)} channel=${this.channelScope(event)}`)
  }
  async increment(metric) { this.runtime[metric] = Number(this.runtime[metric] || 0) + 1; await this.saveRuntime() }
  async adjustFavorability(event, amount) {
    const cfg = this.config.value.favorability; const today = shanghaiDate(); const group = event.message_type === 'group' ? String(event.group_id) : null
    let previousValue = null
    const updated = await this.mutateUser(event.user_id, event.sender?.card || event.sender?.nickname, (user) => {
      const dateKey = group || 'private'; let value = group ? Number(user.groupFavorability[group] ?? cfg.initial) : Number(user.privateFavorability ?? cfg.initial)
      previousValue = value
      const previousDate = user.favorabilityDates[dateKey]
      if (cfg.decayEnabled && previousDate && previousDate < today) {
        const days = Math.max(0, Math.floor((new Date(`${today}T00:00:00+08:00`) - new Date(`${previousDate}T00:00:00+08:00`)) / 86400000))
        value = Math.max(cfg.decayFloor, value - days * cfg.decayPerDay)
      }
      value = Math.max(0, Math.min(100, Math.round(value + amount)))
      if (group) {
        user.groupFavorability[group] = value
        const nickname = event.sender?.card || event.sender?.nickname
        if (nickname) user.groupNicknames[group] = nickname
      } else user.privateFavorability = value
      user.favorabilityDates[dateKey] = today
      return value
    })
    this.logger.info('JiangysBot/Favorability', `update user_id=${event.user_id} scope=${group ? `group:${group}` : 'private'} value=${previousValue}->${updated} adjustment=${amount >= 0 ? '+' : ''}${amount}`)
    return updated
  }
  currentFavorability(event, user) { return event.message_type === 'group' ? Number(user.groupFavorability[String(event.group_id)] ?? this.config.value.favorability.initial) : Number(user.privateFavorability ?? this.config.value.favorability.initial) }
  groupFavorabilityRanking(groupId) {
    const group = String(groupId); const initial = Number(this.config.value.favorability.initial)
    return Object.values(this.users).flatMap((user) => {
      if (user.groupFavorability?.[group] === undefined && !user.groupNicknames?.[group]) return []
      return [{ userId: String(user.userId), username: user.groupNicknames?.[group] || user.username || String(user.userId), value: Number(user.groupFavorability?.[group] ?? initial) }]
    }).sort((a, b) => b.value - a.value || a.username.localeCompare(b.username, 'zh-CN'))
  }
  listUsers() { return Object.values(this.users).sort((a, b) => String(a.username).localeCompare(String(b.username), 'zh-CN')) }
}
