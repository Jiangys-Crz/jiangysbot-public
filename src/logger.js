import fs from 'node:fs/promises'
import path from 'node:path'
import { DATA_DIR, ensureDir } from './utils.js'

export class Logger {
  constructor(limit = 500) { this.items = []; this.limit = limit; this.listeners = new Set(); this.logDir = path.join(DATA_DIR, 'logs') }
  async init() { await ensureDir(this.logDir) }
  push(level, source, message, data) {
    const item = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, time: new Date().toISOString(), level, source, message: String(message), ...(data === undefined ? {} : { data }) }
    const line = `${item.time} [${level.toUpperCase()}] ${source} ${item.message}${data === undefined ? '' : ` ${JSON.stringify(data)}`}\n`
    fs.appendFile(path.join(this.logDir, `${item.time.slice(0, 10)}.log`), line).catch(() => {})
    if (this.visible(item)) {
      this.items.push(item)
      if (this.items.length > this.limit) this.items.splice(0, this.items.length - this.limit)
      for (const listener of this.listeners) listener(item)
      const method = level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log'
      console[method](`[${source}] ${item.message}`)
    }
    return item
  }
  info(source, message, data) { return this.push('info', source, message, data) }
  warn(source, message, data) { return this.push('warn', source, message, data) }
  error(source, message, data) { return this.push('error', source, message, data) }
  visible(item) { const source = String(item.source || ''); return source !== 'web/http' && source !== 'adapter' && !source.startsWith('adapter/') }
  recent(limit = 200) { return this.items.filter((item) => this.visible(item)).slice(-Math.max(1, Math.min(1000, Number(limit) || 200))) }
  onItem(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener) }
}
