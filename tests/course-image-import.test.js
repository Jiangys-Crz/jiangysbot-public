import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { expandImageSchedule, suggestPeriodTimes } from '../src/course-image-import.js'
import { CourseStore } from '../src/course-store.js'

const payload = {
  semesterName:'2026秋',startDate:'2026-09-07',
  lessons:[
    {courseName:'统计',weekday:1,weeks:'1-3单周,5-6',periods:'第1、2节',room:'A楼'},
    {courseName:'统计',weekday:3,weeks:'1-3(双周)',periods:'1-2'},
    {courseName:'导论',weekday:7,weeks:'4-6,8-15',periods:'3,4,7'},
  ],
  periodTimes:[
    {period:1,start:'8:00',end:'08:45'}, {period:2,start:'08:55',end:'09:40'},
    {periods:'3-4',start:'09:50',end:'11:30'}, {period:7,start:'14:00',end:'14:45'},
  ],
}

test('按第一周周一展开不连续教学周、单双周、周末及跨日历年的学期', () => {
  const {courses} = expandImageSchedule(payload)
  assert.equal(courses.length,27)
  assert.deepEqual(courses.filter(c => c.course_name === '统计').map(c => c.date),
    ['2026-09-07','2026-09-21','2026-10-05','2026-10-12','2026-09-16'])
  assert.ok(courses.every(c => c.course_unique_id.startsWith('image:') && c.date && c.course_time))
  assert.equal(new Set(courses.map(c => c.course_unique_id)).size,courses.length)
  assert.deepEqual(courses.filter(c => c.date === '2026-10-04').map(c => [c.weekday_name,c.start_time,c.end_time]),
    [['周日','09:50','11:30'],['周日','14:00','14:45']])
  assert.ok(!courses.some(c => c.date === '2026-10-25'))
  const {courses:[january]} = expandImageSchedule({...payload,startDate:'2026-12-28',
    lessons:[{courseName:'年末',weekday:1,weeks:'2',periods:'1-2'}]})
  assert.equal(january.date,'2027-01-04')
})

test('无效起始日、节次、周次、校时和冲突行全部报错，避免猜测时间', () => {
  for (const startDate of ['2026-02-30','2026-09-08',undefined]) assert.throws(() => expandImageSchedule({...payload,startDate}),{status:400})
  for (const patch of [{weekday:0},{weeks:'0,1'},{periods:'2-1'},{weeks:'2-4?周'},{periods:'8'},{weekday:2.1}]) {
    assert.throws(() => expandImageSchedule({...payload,lessons:[{...payload.lessons[0],...patch}]}),{status:400})
  }
  for (const periodTimes of [[],[{periods:'1-2',start:'09:00',end:'08:59'}],
    [...payload.periodTimes,{periods:'1-2',start:'08:05',end:'09:40'}],
    [{period:1,start:'08:00',end:'09:00'},{period:2,start:'08:55',end:'09:40'}]]) {
    assert.throws(() => expandImageSchedule({...payload,periodTimes}),{status:400})
  }
  assert.throws(() => expandImageSchedule({...payload,lessons:[payload.lessons[0],{...payload.lessons[0],room:'B楼'}]}),{status:400})
})

test('仅在实际课程日期、课程名和节段唯一且时间一致时预填已有作息', () => {
  const {courses} = expandImageSchedule(payload)
  assert.deepEqual(suggestPeriodTimes(payload.startDate,payload.lessons,courses),[{periods:'1-2',start:'08:00',end:'09:40'}])
  const mismatch = courses.map(c => c.date==='2026-09-07' ? {...c,start_time:'08:30'} : c)
  assert.deepEqual(suggestPeriodTimes(payload.startDate,payload.lessons,mismatch),[])
})

test('确认导入合并现有课程，与教务抓取及调休串行保存，重复导入不改变课表和考试', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'course-image-import-'))
  t.after(() => fs.rm(dir,{recursive:true,force:true}))
  const file = path.join(dir,'courses.json')
  let finish
  const crawled = new Promise(resolve => {finish = resolve})
  const newStore = () => new CourseStore({value:{courses:{}}},{info(){}},{file,crawler:()=>crawled})
  const store = await newStore().init()
  const [official] = expandImageSchedule(payload).courses
  const exam = {id:'exam_1',course_name:'导论考试',exam_time:'2026-10-04 09:50~11:30',room:'考场'}
  const syncing = store.update('direct',{})
  const importing = store.importImage(payload)
  const adjusting = store.setAdjustment('2026-09-12','2026-09-07')
  finish({courses:[{...official,course_unique_id:'official',teacher_name:'任课教师',room_name:'教务教室'}],exams:[exam],semesterId:'1',semesterName:'教务当前学期'})
  await Promise.all([syncing,importing,adjusting])
  const repeat = await store.importImage(payload)
  assert.equal(repeat.courses_new,0)
  assert.equal(repeat.courses_updated,0)
  assert.equal(repeat.courses_skipped,27)
  const reloaded = await newStore().init()
  assert.equal(reloaded.status().semesterId,'1')
  assert.equal(reloaded.status().semesterName,'教务当前学期')
  const match = reloaded.query('TodayCourse',new Date('2026-09-07T10:00:00+08:00')).courses
  assert.deepEqual(match.map(c => [c.course_unique_id,c.teacher_name,c.room_name]),[['official','任课教师','教务教室']])
  assert.equal(reloaded.all().adjustments.length,1)
  assert.equal(reloaded.all().exams[0].id,'exam_1')
  assert.equal(reloaded.all().courses.filter(c=>c.date==='2026-10-04').length,1)
  assert.match(reloaded.ics(),/SUMMARY:\[调休\] 统计/)
  assert.deepEqual(reloaded.imagePeriodTimes(payload.startDate),expandImageSchedule(payload).periodTimes)
})

test('校正作息时更新原记录，保留前一次截图已识别的教室和教师',async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'course-clock-correction-'))
  t.after(()=>fs.rm(dir,{recursive:true,force:true}))
  const store = await new CourseStore({value:{courses:{}}},{info(){}},{file:path.join(dir,'courses.json')}).init()
  const lesson = {courseName:'统计',weekday:3,weeks:'2',periods:'1-2',room:'A102',teacher:'余老师'}
  await store.importImage({...payload,lessons:[lesson],periodTimes:[{periods:'1-2',start:'08:00',end:'09:35'}]})
  const {courses_updated} = await store.importImage({...payload,lessons:[{...lesson,room:'',teacher:''}],periodTimes:[{periods:'1-2',start:'08:10',end:'09:45'}]})
  assert.equal(courses_updated,1)
  assert.deepEqual(store.all().courses.map(c=>[c.start_time,c.room_name,c.teacher_name]),[['08:10','A102','余老师']])
})

test('保存失败不改变线上内存课表',async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'course-save-failure-'))
  t.after(()=>fs.rm(dir,{recursive:true,force:true}))
  const file = path.join(dir,'courses.json')
  const store = await new CourseStore({value:{courses:{}}},{info(){}},{file}).init()
  await fs.mkdir(file)
  await assert.rejects(store.importImage(payload))
  assert.equal(store.all().courses.length,0)
  assert.deepEqual(store.imagePeriodTimes(payload.startDate),[])
})
