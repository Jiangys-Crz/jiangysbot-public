import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { KnowledgeBase } from '../src/knowledge-base.js'

test('JSON 知识库可导入、检索和删除', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-kb-'))
  const kb = new KnowledgeBase({ value: { knowledgeBase: { enabled: true, topN: 3, threshold: 0.01 } } }, { info() {}, warn() {} })
  kb.file = path.join(directory, 'knowledge-base.json')
  await kb.init()
  const imported = await kb.importJson(JSON.stringify({ documents: [{ title: '请假规则', content: '病假需要提交医院证明，并在三天内完成请假申请。' }] }), 'rules.json')
  assert.equal(imported.chunks, 1)
  assert.equal(kb.search('病假如何申请').length, 1)
  assert.equal(kb.list().length, 1)
  assert.equal(kb.list()[0].enabled, true)
  assert.equal(await kb.remove(imported.id), true)
  assert.equal(kb.list().length, 0)
  await fs.rm(directory, { recursive: true, force: true })
})

test('每个来源可单独启用/停用，停用后不参与检索并持久化', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-kb-'))
  const kb = new KnowledgeBase({ value: { knowledgeBase: { enabled: true, topN: 3, threshold: 0.01 } } }, { info() {}, warn() {} })
  kb.file = path.join(directory, 'knowledge-base.json')
  await kb.init()
  const leave = await kb.importJson(JSON.stringify({ title: '请假规则', content: '病假需要提交医院证明，并在三天内完成请假申请。' }), 'leave.json')
  await kb.importJson(JSON.stringify({ title: '算法协会', content: '算法协会每周六下午举办算法竞赛培训。' }), 'acm.json')
  assert.equal(kb.search('病假').length, 1)
  assert.equal(kb.status().activeSources, 2)
  assert.equal((await kb.setEnabled(leave.id, false)).enabled, false)
  assert.equal(kb.status().activeSources, 1)
  assert.equal(kb.list().find((source) => source.id === leave.id).enabled, false)
  assert.equal(kb.search('病假').length, 0)
  // 重启（重新 init）后停用状态仍保留
  await kb.init()
  assert.equal(kb.list().find((source) => source.id === leave.id).enabled, false)
  assert.equal(kb.status().activeSources, 1)
  assert.equal((await kb.setEnabled(leave.id, true)).enabled, true)
  assert.equal(kb.search('病假').length, 1)
  await fs.rm(directory, { recursive: true, force: true })
})
