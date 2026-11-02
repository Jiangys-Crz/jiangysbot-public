import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Store } from '../src/store.js'
import { writeJson } from '../src/utils.js'

test('超过七天的聊天记录会由摘要替代，近期原文继续保留', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-conversation-'))
  const store = new Store({ value: { favorability: { initial: 30 }, memory: { conversationCompressionDays: 7 } } }, { info() {}, warn() {} })
  store.conversationLogDir = path.join(directory, 'conversation_logs')
  store.setConversationCompressor(async (entries, scope) => `${scope} 的历史摘要：${entries.map((item) => item.content).join('；')}`)
  const scope = 'group-100-200'; const activeFile = store.memoryFile('conversation_logs', scope)
  const old = { time: new Date(Date.now() - 8 * 86400000).toISOString(), role: 'user', userId: '200', content: '旧消息' }
  const recent = { time: new Date().toISOString(), role: 'assistant', userId: '200', content: '新消息' }
  await writeJson(activeFile, [old, recent]); await store.compressOldConversations()
  const result = JSON.parse(await fs.readFile(activeFile, 'utf8'))
  assert.equal(result.length, 2)
  assert.equal(result[0].compressed, true)
  assert.equal(result[0].sourceEntries, 1)
  assert.match(result[0].content, /旧消息/)
  assert.deepEqual(result[1], recent)
  await fs.rm(directory, { recursive: true, force: true })
})
