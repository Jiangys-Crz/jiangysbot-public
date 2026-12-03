import assert from 'node:assert/strict'
import test from 'node:test'
import { composeNoticeText } from '../src/notice-text.js'

function replies(...variants) {
  const calls = []
  return { calls, async complete(messages, options) {
    calls.push({ messages:structuredClone(messages), options })
    return variants.shift()
  } }
}

test('提醒发出时可使用通知日期，不能凭通知钟点推断活动开始时间',async()=>{
  const ai=replies('现在去画室上今天17:00的课。','记得去画室上课。')
  const facts={content:'去画室上课',scheduledAt:'2026/12/04周五 17:00',deliveredAt:'2026/12/04周五 17:00',recurrence:'每周五 17:00'}
  assert.equal(await composeNoticeText(ai,{kind:'reminderDue',facts}),'记得去画室上课。')
  assert.equal(ai.calls.length,2)
  const input=ai.calls[0].messages[1].content
  assert.match(input,/12\/04周五/u)
  assert.doesNotMatch(input,/17:00/u)
})

test('保存提醒用模型组织句子，严格插入系统确认的时间和周期', async () => {
  const ai = replies('我会提醒你去还书。','我会在[[when]]提醒你去还书，之后按[[cycle]]继续提醒。')
  const msg = await composeNoticeText(ai,{kind:'reminderSaved', facts:{content:'去还书'},anchors:{when:'2026/12/02 周三 09:00',cycle:'每周三 09:00'}})
  assert.equal(msg,'我会在2026/12/02 周三 09:00提醒你去还书，之后按每周三 09:00继续提醒。')
  assert.equal(ai.calls.length,2)
  assert.match(ai.calls[1].messages.at(-1).content,/键名/)
})

test('提醒到点使用接收者口吻，拒绝回显、改变服用量、替用户完成事项或新增网址', async () => {
  const notice = {kind:'reminderDue',facts:{content:'服用 1 片药',scheduledAt:'09:00'}}
  for (const unsafe of ['服用 1 片药','现在服用 2 片药。','记得吃药。','我已经替你服用了 1 片药，链接是 https://x.example.org','我已经替你提交作业，记得服用 1 片药。']) {
    const ai = replies(unsafe, '到服药时间了，记得服用 1 片药。')
    assert.equal(await composeNoticeText(ai,notice),'到服药时间了，记得服用 1 片药。')
    assert.equal(ai.calls.length,2)
  }
  await assert.rejects(composeNoticeText(replies('请服用 2 片药。','请服用 3 片药。'), notice))
})

test('代查天气的回执区分发送时间、预报日期和执行人', async () => {
  const ai = replies('[[when]]我会提醒你查一下成都[[targetDate]]的天气。','我会在[[when]]查好成都[[targetDate]]的天气，告诉你出门要不要带伞。')
  const message = await composeNoticeText(ai,{kind:'reminderSaved',facts:{content:'查成都天气',assistantJob:true},
    anchors:{when:'12月5日 07:00',targetDate:'2026-12-06'}})
  assert.equal(message,'我会在12月5日 07:00查好成都2026-12-06的天气，告诉你出门要不要带伞。')
  assert.equal(ai.calls.length,2)
})

test('训练任务管理回执准确说明操作，保留由助手制定计划的职责', async () => {
  const notice={kind:'scheduledTaskChanged',facts:{content:'制定训练计划',action:'已修改',assistantJob:true},
    anchors:{task:'制定训练计划',schedule:'周三 13:30'}}
  const expected='「[[task]]」[[action]]，我会在[[schedule]]准备好计划发给你。'
  for (const unsuitable of ['「[[task]]」[[action]]，[[schedule]]到点提醒，计划还得你自己动手定。',
    '「[[task]]」我已经帮你[[action]]，时间是[[schedule]]。']) {
    const ai = replies(unsuitable,expected)
    assert.equal(await composeNoticeText(ai,notice),'「制定训练计划」已修改，我会在周三 13:30准备好计划发给你。')
    assert.equal(ai.calls.length,2)
  }
})

test('课程与天气的客观值由源数据渲染，模型可自由安排语序', async () => {
  const facts = {date:'2026-12-02',name:'算法设计',room:'教学楼402',teacher:'李老师',start:'09:00',end:'10:30'}
  const course = await composeNoticeText(replies('[[date]]的[[name]]由[[teacher]]在[[room]]上课，[[start]]开始，[[end]]结束。'),{kind:'course',facts})
  assert.equal(course,'2026-12-02的算法设计由李老师在教学楼402上课，09:00开始，10:30结束。')
  const weather = {city:'南充',targetDate:'2026-12-03',forecast:'多云',low:3,high:13}
  assert.equal(await composeNoticeText(replies('[[date]][[city]]多云，气温[[low]]到[[high]]。'),{kind:'weather',facts:weather}),
    '2026-12-03南充多云，气温3℃到13℃。')
})

test('不得只在长指令外加开场、遗漏地点编号或改写链接', async () => {
  const task = '把图书馆的借阅单送到 A203，原件在 https://docs.example.org/loan'
  const expected = '图书馆借阅单该送去 A203 了，原件在这里：https://docs.example.org/loan'
  for (const unsuitable of ['到点了，' + task, expected.replace('A203', 'B203'), expected.replace('/loan','')]) {
    const ai = replies(unsuitable,expected)
    assert.equal(await composeNoticeText(ai,{kind:'reminderDue',facts:{content:task}}),expected)
    assert.equal(ai.calls.length,2)
  }
})

test('清单确认只说一次时间与剩余事项，允许单独列出任务', async () => {
  const notice={kind:'checklistChanged',facts:{count:2},anchors:{when:'今天 21:00',remaining:'写报告、准备海报'}}
  const compact='[[when]]提醒你[[remaining]]。'
  for (const wordy of ['[[when]]提醒你[[remaining]]。要再次确认吗？','[[when]]提醒你[[remaining]]。我已经记下是21:00。','[[when]]提醒你[[remaining]]，[[when]]见。']) {
    const ai=replies(wordy,compact)
    assert.equal(await composeNoticeText(ai,notice),'今天 21:00提醒你写报告、准备海报。')
    assert.equal(ai.calls.length,2)
  }
  const rows='1. 交作业 · 21:00\n2. 训练 · 每周三 13:00'
  assert.equal(await composeNoticeText(replies('[[rows]]'),{kind:'scheduledTaskList',facts:{count:2},anchors:{rows}}),rows)
})

test('普通提醒确认要点明事项，不能只报时间再让本人确认',async()=>{
  const ai=replies('好的，[[when]]会提醒你。','[[when]]提醒你带上借书证。')
  assert.equal(await composeNoticeText(ai,{kind:'reminderSaved',facts:{content:'带借书证'},anchors:{when:'明天 08:00'}}),
    '明天 08:00提醒你带上借书证。')
  assert.equal(ai.calls.length,2)
})

test('到点校验日期和星期，拒绝把周四待办推到明天；连续两次错日仍能当日提醒',async()=>{
  const facts={content:'更改图书目录搜索书目，改为书名+书号搜索',scheduledDate:'2026-12-03',deliveryDate:'2026-12-03'}
  const correct='现在可以把图书目录的书目搜索改成按书名和书号查询了。'
  for (const wrong of ['明天周四是时候改图书目录的搜索了。','明天改图书目录的搜索。','今天（星期五）去改图书目录搜索。','12月30日再改图书目录搜索。']) {
    const ai = replies(wrong,correct)
    assert.equal(await composeNoticeText(ai,{kind:'reminderDue',facts}),correct)
    assert.equal(ai.calls.length,2)
  }
  const ai = replies('明天改图书目录搜索。','后天改图书目录搜索。')
  const text = await composeNoticeText(ai,{kind:'reminderDue',facts})
  assert.match(text,/图书目录.*书名\+书号/u)
  assert.doesNotMatch(text,/明天|后天/u)
})

test('提前提醒允许确实在次日的活动，活动日、周几相互匹配，保留活动钟点',async()=>{
  const facts={content:'12月5日（周六）早上9:00去画室上课',scheduledDate:'2026-12-04',deliveryDate:'2026-12-04'}
  const good='明天（周六）早上9:00记得去画室上课。'
  for (const bad of ['今天周六早上9:00去画室上课。','明天周五早上9:00去画室上课。','今天早上9:00去画室上课。','明天记得去画室上课。']) {
    const ai=replies(bad,good)
    assert.equal(await composeNoticeText(ai,{kind:'reminderDue',facts}),good)
    assert.equal(ai.calls.length,2)
  }
})

test('跨年延迟补发以实际投递日表述活动，保留原定提醒时间',async()=>{
  const facts={content:'次日早上9:00去画室上课',overdue:true,scheduledDate:'2026-12-31',deliveryDate:'2027-01-01'}
  const anchors={when:'2026/12/31周四 23:59'}
  const ai=replies('原定[[when]]的提醒补发：明天周五早上9:00去画室上课。','原定[[when]]的提醒补发：今天周五早上9:00记得去画室上课。')
  const text=await composeNoticeText(ai,{kind:'reminderDue',facts,anchors})
  assert.equal(text,'原定2026/12/31周四 23:59的提醒补发：今天周五早上9:00记得去画室上课。')
  assert.equal(ai.calls.length,2)
})

test('清单到点检查开场的相对日期，同时保留原事项中明确提供的活动日期',async()=>{
  const facts={count:2,deliveryDate:'2026-12-03',scheduledDate:'2026-12-03'}
  const anchors={first:'准备周五会议的材料',second:'检查图书目录搜索'}
  const ai=replies('明天周四该[[first]]，再[[second]]。','记得[[first]]，再[[second]]。')
  assert.equal(await composeNoticeText(ai,{kind:'checklistDue',facts,anchors}),'记得准备周五会议的材料，再检查图书目录搜索。')
  assert.equal(ai.calls.length,2)
})
