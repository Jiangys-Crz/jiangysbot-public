import assert from 'node:assert/strict'
import test from 'node:test'
import { executeReminderOccurrence, reviewTrainingOccurrence } from '../src/task-execution.js'

const facts = {content:'归还借来的投影仪',deliveryDate:'2026-12-06',scheduledDate:'2026-12-06'}
const task = {userId:'owner-only-test', subject:'还投影仪', prompt:'用轻松的语气提醒本人把投影仪还回去。'}

test('到点执行保存的主题和提示词，只有实际事项作为通知事实', async () => {
  const inputs = []
  const bot = {ai:{complete:async (messages,{label}) => {
    const input = JSON.parse(messages[1].content)
    inputs.push(input)
    if (label === '唤醒个人定时任务') return '{"mode":"notify"}'
    if (inputs.length === 2) return task.prompt
    return '投影仪用完了，记得还回去。'
  }}}
  assert.equal(await executeReminderOccurrence(bot,facts,task,0),'投影仪用完了，记得还回去。')
  assert.equal(inputs.length,3)
  assert.equal(inputs[0].prompt,task.prompt)
  assert.deepEqual(inputs[1].instruction,{subject:task.subject,prompt:task.prompt})
  assert.equal(inputs[1].facts.content,facts.content)
  assert.ok(!JSON.stringify(inputs).includes(task.userId))
})

test('到点分类为需要检索时以原任务提示词调用委托执行器', async () => {
  const bot = {ai:{complete:async () => '{"mode":"research","dayOffset":1}'}, runReminderJob:async (job,now) => {
    assert.equal(now,123)
    assert.equal(job.prompt,'从学校网站查询次日图书馆开放时段并附公告链接。')
    assert.equal(job.job.mode,'research')
    assert.equal(job.job.dayOffset,1)
    return '图书馆明天上午开放。'
  }}
  const result = await executeReminderOccurrence(bot,{...facts,content:'图书馆消息'},
    {...task,prompt:'从学校网站查询次日图书馆开放时段并附公告链接。'},123)
  assert.equal(result,'图书馆明天上午开放。')
})

test('已有当天训练安排时同样向 AI 提交任务提示词，复核未通过时留待重试', async () => {
  let ready = false
  const ai = {complete:async messages => {
    const input = JSON.parse(messages[1].content)
    assert.equal(input.prompt,'今天有补题就沿用已选的那一题。')
    assert.equal(input.targetDate,'2026-12-07')
    assert.equal(input.saved,'做上次没过的树形 DP。')
    return ready ? 'send_saved_plan' : 'retry'
  }}
  const plan = {subject:'赛后补题',target:'赛后补题',prompt:'今天有补题就沿用已选的那一题。'}
  const context = {date:'2026-12-06',targetDate:'2026-12-07',previous:'做上次没过的树形 DP。'}
  await assert.rejects(reviewTrainingOccurrence(ai,plan,context),/尚未确认/)
  ready = true
  await reviewTrainingOccurrence(ai,plan,context)
})
