import test from 'node:test'
import assert from 'node:assert/strict'
import { activityMenuReply } from '../src/activity-menu.js'

const slots = [
  {date:'2026-12-10',start:'14:00',end:'16:00'},
  {date:'2026-12-11',start:'18:00',end:'20:00'},
  {date:'2026-12-17',start:'15:00',end:'17:00'},
]
const answer = (text, now='2026-12-09T10:00:00+08:00')=>activityMenuReply(text,slots,new Date(now))

test('按星期、完整时间范围或倒数序号指向原列表中的时段',()=>{
  for (const text of ['就选周四下午两点的那个','那就周四下午2:00到4:00吧','12月10日下午两点到下午四点','2026-12-10 14:00–16:00','明天下午两点']) {
    assert.equal(answer(text)?.slot,slots[0],text)
  }
  assert.equal(answer('那就第二个')?.slot,slots[1])
  assert.equal(answer('就用倒数第二个')?.slot,slots[1])
  assert.equal(answer('周五下午六点那个')?.slot,slots[1])
  assert.equal(answer('最后一个')?.slot,slots[2])
})

test('模糊日期问清楚，询问或重看选项只返回原编号',()=>{
  const two = answer('那就周四下午吧')
  assert.match(two.reply,/1\. 2026-12-10.*\n3\. 2026-12-17/)
  assert.equal(two.slot,undefined)
  for (const text of ['最后一个？','第三个是几点？','周四下午三点吗']) {
    const result=answer(text)
    assert.match(result.reply,/3\. 2026-12-17 15:00–17:00/)
    assert.equal(result.slot,undefined)
  }
  for (const text of ['再看一遍选项','第八条','周五14:00到16:00']) assert.ok(answer(text).reply.includes('1. 2026-12-10'),text)
  for (const text of ['不要第二个','如果选第二个','周四下午还有什么课','周四两点之前','21:00提醒我吃药']) assert.equal(answer(text),null,text)
})

test('北京凌晨只复述“今天”和“明天”的确切日期，等待用户选定',()=>{
  const midnight=answer('明天下午两点','2026-12-08T17:00:00Z')
  assert.match(midnight.reply,/12月09日.*周三.*01:00.*1\. 2026-12-10/s)
  assert.equal(midnight.slot,undefined)
  assert.equal(answer('那就第一个','2026-12-08T17:01:00Z').slot,slots[0])
})
