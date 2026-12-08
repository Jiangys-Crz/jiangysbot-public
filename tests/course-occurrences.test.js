import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { CourseStore } from '../src/course-store.js'
import { ScheduleReminderService } from '../src/schedule-reminders.js'

const term = '2026-09-07', wed = '2026-10-28', thu = '2026-10-29'
const teaching = {courseName:'交互设计基础',weekday:3,periods:'3-5',weeks:'4-6,8-15',room:'教室 A102'}
const input = {startDate:term,semesterName:'2026秋',periodTimes:[
  {periods:'3-5',start:'09:45',end:'12:05'}, {periods:'6-7',start:'14:00',end:'15:35'}],lessons:[teaching,
    {courseName:'算法实验',weekday:4,periods:'6-7',weeks:'8',room:'教室 A201'}]}
const logger = {info(){},warn(){}}
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'bot-course-notice-'))
  t.after(()=>fs.rm(dir,{recursive:true,force:true}))
  const file = path.join(dir,'course-data.json')
  const cfg = {value:{courses:{reminderEnabled:true,allowedUsers:['12345']}}}
  const store = await new CourseStore(cfg,logger,{file}).init()
  await store.importImage(input)
  return {store,dir,file,cfg}
}

test('教学周、节次和课堂名称交叉匹配，单次变更可预览、恢复，日历保持原事件 UID',async t=>{
  const {store,file,cfg} = await fixture(t)
  assert.equal(store.findOccurrences({courseName:'交互设计',weekday:3,week:7}).length,0)
  const [selected] = store.findOccurrences({courseName:'交互设计基础',weekday:3,week:8,periods:'3~5'})
  assert.equal(selected.date,wed)
  const originalEvent = store.ics().split('BEGIN:VEVENT').find(ev=>ev.includes('DTSTART;TZID=Asia/Shanghai:20261028T094500'))
  const uid = originalEvent.match(/UID:(.+)/)[1]
  const target = {week:8,weekday:4,start:'09:00',room:'新实验室'}
  const preview = store.previewOccurrenceChange(selected.occurrenceId,selected.revision,target)
  assert.deepEqual([preview.after.date,preview.after.start_time,preview.after.end_time],[thu,'09:00','11:20'])
  assert.equal(store.findOccurrences({date:wed}).length,1)
  const {after} = await store.changeOccurrence(selected.occurrenceId,selected.revision,target)
  assert.equal(store.query('TodayCourse',new Date(wed+'T08:00:00+08:00')).courses.length,0)
  const nextWeek=store.findOccurrences({courseName:'交互设计',week:9})
  assert.deepEqual(nextWeek.map(r=>[r.date,r.start_time,r.room_name]),[['2026-11-04','09:45','教室 A102']])
  assert.equal(store.getOccurrence(after.occurrenceId).revision,after.revision)
  assert.equal(store.findOccurrences({changedOnly:true,date:wed}).length,0)
  assert.equal(store.findOccurrences({changedOnly:true,includeOriginal:true,date:wed})[0].revision,after.revision)
  const event = store.ics().split('BEGIN:VEVENT').find(ev=>ev.includes('DTSTART;TZID=Asia/Shanghai:20261029T090000'))
  assert.ok(event.includes('UID:'+uid)); assert.match(event,/SEQUENCE:1/)
  assert.equal(store.ics().includes('20261028T094500'),false)
  const reloaded = await new CourseStore(cfg,logger,{file}).init()
  const reverted=await reloaded.undoOccurrenceChange(after.occurrenceId,after.revision)
  assert.equal(reverted.after.date,wed)
  assert.equal(reloaded.findOccurrences({changedOnly:true}).length,0)
  assert.equal((await reloaded.undoOccurrenceChange(after.occurrenceId,after.revision)).after.revision,reverted.after.revision)
  assert.ok(reloaded.ics().includes('SEQUENCE:2'))
})

test('重复、并发确认与过期预览不会覆盖新改动，保留合法相邻时段且校验考试冲突',async t=>{
  const {store}=await fixture(t)
  const [row]=store.findOccurrences({courseName:'交互设计',date:wed})
  assert.throws(()=>store.previewOccurrenceChange(row.occurrenceId,row.revision,{date:thu,start:'15:00'}),/算法实验/)
  store.data.exams.push({exam_time:thu+' 09:40~11:30',course_name:'大学英语'})
  assert.throws(()=>store.previewOccurrenceChange(row.occurrenceId,row.revision,{date:thu,start:'09:40'}),/大学英语/)
  const target = {date:thu,start:'11:40',end:'14:00'}
  const [a,b,stale]=await Promise.allSettled([
    store.changeOccurrence(row.occurrenceId,row.revision,target),
    store.changeOccurrence(row.occurrenceId,row.revision,target),
    store.changeOccurrence(row.occurrenceId,row.revision,{room:'冲突操作'}),
  ])
  assert.equal(a.status,'fulfilled');assert.equal(b.status,'fulfilled');assert.equal(stale.reason.status,409)
  assert.equal(a.value.after.revision,b.value.after.revision)
  const change=await store.changeOccurrence(row.occurrenceId,a.value.after.revision,{room:'新教室'})
  assert.equal(change.after.date,thu)
  assert.equal(change.after.start_time,'11:40')
  assert.throws(()=>store.previewOccurrenceChange(row.occurrenceId,a.value.after.revision,{room:'过期'}),/重新核对/)
  assert.deepEqual((await store.undoOccurrenceChange(row.occurrenceId,change.after.revision)).after.room_name,row.room_name)
})

test('遇到历史课表缺少学期起点或节次时追问，提供实际日期或明确的学期锚点后继续',async t=>{
  const {store}=await fixture(t)
  delete store.data.imagePeriodTimes
  assert.throws(()=>store.findOccurrences({courseName:'交互设计',week:8}),{status:422})
  const [row]=store.findOccurrences({termStart:term,week:8,courseName:'交互设计'})
  assert.equal(row.date,wed)
  assert.throws(()=>store.previewOccurrenceChange(row.occurrenceId,row.revision,{periods:'6-7'}),{status:422})
  assert.equal(store.previewOccurrenceChange(row.occurrenceId,row.revision,{start:'14:05'}).after.date,wed)
})

test('课前提醒生成期间改课会撤销旧发送，并在新时段只推送一次（包括已发过原提醒的课）',async t=>{
  const {store,dir,cfg}=await fixture(t)
  const sent=[]
  let moveWhileComposing=true
  const [row]=store.findOccurrences({date:wed,courseName:'交互设计'})
  const scheduler = new ScheduleReminderService(cfg,{sendPrivate:async(_,msg)=>sent.push(JSON.parse(msg))},logger,store,{
    file:path.join(dir,'reminders.json'),
    composeNotice:async({facts})=>{
      if(moveWhileComposing) {
        moveWhileComposing=false
        await store.changeOccurrence(row.occurrenceId,row.revision,{start:'13:00'})
      }
      return JSON.stringify(facts)
    }
  })
  const tick=time=>scheduler.tick(Date.parse(wed+'T'+time+':00+08:00'))
  await tick('09:30')
  assert.deepEqual(sent,[])
  await tick('12:45'); await tick('12:46')
  await store.changeOccurrence(row.occurrenceId,store.getOccurrence(row.occurrenceId).revision,{start:'16:00'})
  await tick('15:45'); await tick('15:46')
  assert.deepEqual(sent.map(msg=>msg.start),['13:00','16:00'])
})

test('整日调休复制与单次变更独立，对复制出来的那一课调时只影响目标日',async t=>{
  const {store}=await fixture(t)
  await store.setAdjustment('2026-10-31',wed)
  const [copy]=store.findOccurrences({courseName:'交互设计',date:'2026-10-31'})
  assert.equal(copy.sourceDate,wed)
  const target={start:'13:30',end:'14:40'}
  await store.changeOccurrence(copy.occurrenceId,copy.revision,target)
  assert.equal(store.findOccurrences({date:wed})[0].start_time,'09:45')
  assert.equal(store.findOccurrences({date:'2026-10-31'})[0].start_time,'13:30')
  assert.equal(store.all().adjustments.length,1)
})

test('前晚汇总发送后课程发生更改，更新后的提醒只补发一次',async t=>{
  const {store,dir,cfg}=await fixture(t)
  const sent=[]
  const scheduler=new ScheduleReminderService(cfg,{sendPrivate:async(_,message)=>sent.push(JSON.parse(message))},logger,store,
    {file:path.join(dir,'summary.json'),composeNotice:async notice=>JSON.stringify(notice.facts)})
  const now=Date.parse('2026-10-27T20:05:00+08:00')
  await scheduler.tick(now)
  const [row]=store.findOccurrences({date:wed,courseName:'交互设计'})
  await store.changeOccurrence(row.occurrenceId,row.revision,{date:thu,start:'08:00'})
  await scheduler.tick(now+15000)
  await scheduler.tick(now+30000)
  assert.deepEqual(sent.map(facts=>facts.courses.map(c=>c.name)),[['交互设计基础'],[]])
  assert.equal(sent[1].revisedSummary,true)
})

test('教务更新替换截图记录标识后，原调课及日历订阅 UID 都保留',async t=>{
  const {store}=await fixture(t)
  const [row]=store.findOccurrences({date:wed,courseName:'交互设计'})
  const target={date:thu,start:'08:00'}
  const moved=await store.changeOccurrence(row.occurrenceId,row.revision,target)
  const original = store.data.courses.find(c=>c.course_unique_id===row.course_unique_id)
  store.crawler=async()=>({courses:[{...original,course_unique_id:'official-course-1',teacher_name:'李老师'}],exams:[]})
  await store.update('direct',{})
  const current=store.getOccurrence(row.occurrenceId)
  assert.equal(current.date,thu)
  assert.equal(current.course_unique_id,row.course_unique_id)
  assert.equal(current.teacher_name,'李老师')
  assert.notEqual(current.revision,moved.after.revision)
})
