import assert from 'node:assert/strict'
import test from 'node:test'
import { readTimetableGrid, windowsOcrLines } from '../src/course-image-reader.js'

const line = (text,x,y,w=0.10) => ({text,x,y,w,h:0.02})
const headers = [
  line('2026-2027-1',0.04,0.01),line('全部周次',0.25,0.01),line('起始日期 2026-09-07',0.73,0.01),
  line('星期一',0.28,0.08,0.04),line('星期二',0.48,0.08,0.04),
]
const leftRoom = '示例楼123'
const rightRoom = '实训楼实验室'
const room = {
  ...line(leftRoom+rightRoom,0.22,0.26,0.36),
  glyphs:[
    ...Array.from(leftRoom,(_,i)=>[i,0.22+i*0.018]),
    ...Array.from(rightRoom,(_,i)=>[leftRoom.length+i,0.42+i*0.021]),
  ],
}
const cards = [
  line('800001.001',0.22,0.16),line('色彩基础',0.22,0.21),
  line('800002.021',0.42,0.16),line('实验示例',0.42,0.21),room,
  line('(1~16周) 1 (3,4,5)',0.22,0.32),line('4 (3~14周) 2 (3,4,5)',0.42,0.32),
]

test('宽行里的两间教室按字形横坐标归列，换行的实验室编号只补到所属的课程', () => {
  const result = readTimetableGrid([...headers,...cards])
  assert.deepEqual(result.lessons.map(({courseName,weekday,room,weeks})=>({courseName,weekday,room,weeks})),[
    {courseName:'色彩基础',weekday:1,room:leftRoom,weeks:'1-16'},
    {courseName:'实验示例',weekday:2,room:rightRoom+'4',weeks:'3-14'},
  ])
  assert.match(result.warnings.join(' '),/实验示例（周二）.*换行数字“4”/)
  const review = result.reviews.find(item=>item.field==='room')
  assert.equal(review.lessonIndex,1)
  assert.equal(review.source,'ocr')
  assert.equal(review.boxes.length,2)
  assert.equal(review.boxes[0][0],.42)
  assert.ok(review.boxes[0][0]+review.boxes[0][2] <= .6)
  assert.deepEqual(review.boxes[1],[.42,.32,.10,.02])
  assert.equal(result.semesterName,'2026-2027-1')
  assert.equal(result.startDate,'2026-09-07')
})

test('保留跨列同名课程和分段周次，区分周次、星期及连排节次', () => {
  const rows = [...headers,
    line('800003.106',0.22,0.16),line('符号计算',0.22,0.2),line('（4～6、8～15周） 1 （3、4、5）',0.22,0.3),
    line('800003.106',0.42,0.16),line('符号计算',0.42,0.2),line('（2～12周） 2 （1,2）',0.42,0.3),
  ]
  const result = readTimetableGrid(rows)
  assert.deepEqual(result.lessons,[
    {courseName:'符号计算',weekday:1,weeks:'4-6,8-15',periods:'3,4,5',room:'',teacher:''},
    {courseName:'符号计算',weekday:2,weeks:'2-12',periods:'1,2',room:'',teacher:''},
  ])
  const selectedWeek = readTimetableGrid(rows.map(row=>row.text==='全部周次' ? {...row,text:'第八周'} : row))
  assert.equal(selectedWeek.startDate,'')
  assert.match(selectedWeek.warnings.join(' '),/起始日期/)
})

test('混列或缺周次时回退，星期冲突时保留原图位置请用户选择', () => {
  assert.equal(readTimetableGrid([line('这是公告',0.2,0.1)]),null)
  assert.equal(readTimetableGrid([...headers,...cards.map(row=>row===room ? {...room,glyphs:[]} : row)]),null)
  const conflict = readTimetableGrid([...headers,...cards.map(row=>row===cards.at(-1) ? {...row,text:'(1~16周) 1 (3,4,5)'} : row)])
  assert.equal(conflict.lessons[1].weekday,null)
  assert.deepEqual(conflict.reviews.find(item=>item.field==='weekday'), {
    lessonIndex:1,field:'weekday',reason:'实验示例的星期表头与格内星期不同，请核对。',
    boxes:[[.48,.08,.04,.02],[.42,.32,.10,.02]],source:'ocr',
  })
  assert.equal(readTimetableGrid([...headers,...cards.slice(0,-1)]),null)
})

test('Windows 词框保留列位置，中文、英文和节次能恢复为同一单元格', () => {
  const word = (text,x,y,w,h=20) => ({text,x,y,w,h})
  const lines = windowsOcrLines({width:1000,height:800,lines:[
    [word('星期',280,80,30),word('一',310,80,12),word('星期二',480,80,42)],
    [word('800004',225,160,60),word('.',285,160,5),word('001',290,160,30)],
    [word('RUBY',225,200,50),word('UI',280,200,28),word('课程',308,200,35)],
    [word('(1~16周)',225,250,63),word('1',296,250,10),word('(3,4,5)',310,250,52)],
  ]})
  assert.deepEqual(lines.slice(0,2).map(row=>row.text),['星期一','星期二'])
  assert.deepEqual(lines[0].glyphs,[[0,.28],[2,.31]])
  assert.equal(lines[0].y,.1)
  assert.equal(lines[0].h,.025)
  const [lesson] = readTimetableGrid(lines).lessons
  assert.deepEqual([lesson.courseName,lesson.weekday,lesson.weeks,lesson.periods],['RUBY UI课程',1,'1-16','3,4,5'])
})

test('Windows 数字形误读只在有约束的数值位置还原；损坏的节次留给人工核对', () => {
  const rows = [line('2026一2027一]',0.04,.01),line('全部周次',.25,.01),line('起始日期2026一09一07',.73,.01),
    ...headers.slice(-2),
    line('80005]]．00]',.22,.16),line('控制一班]',.22,.20),line('教学楼20]',.22,.24),line('(]一]6周) ] (],2)',.22,.3),
    line('800003.106',.42,.16),line('符号计算',.42,.20),line('(4一6，8、]5周）20，2）',.42,.3)]
  const draft = readTimetableGrid(rows)
  assert.equal(draft.semesterName,'2026-2027-1')
  assert.equal(draft.startDate,'2026-09-07')
  assert.deepEqual(draft.lessons.map(c=>[c.courseName,c.room,c.weekday,c.weeks,c.periods]),[
    ['控制一班]','教学楼20]',1,'1-16','1,2'],['符号计算','',2,'',''],
  ])
  assert.match(draft.warnings.join(' '),/模糊字符/)
  assert.match(draft.warnings.join(' '),/符号计算的周次或节次需核对/)
  assert.equal(readTimetableGrid([...rows,line('800006.001',.62,.16)]),null)
  assert.equal(readTimetableGrid(rows.filter(row=>!row.text.startsWith('星期'))),null)
})

test('Windows 仿真网格保留断周，缺失分隔符的开学日期留空', () => {
  const rows = [...headers.filter(row=>!row.text.includes('起始日期')),line('起始日期202697',.73,.01),
    line('8000007．002',.22,.16),line('操作系统',.22,.20),line('（2一6周）1（1，2）',.22,.3),
    line('8000007．002',.42,.16),line('离散数学',.42,.20),line('（4一6，8一15周）2（1，2）',.42,.3)]
  const draft = readTimetableGrid(rows)
  assert.equal(draft.startDate,'')
  assert.deepEqual(draft.lessons.map(c=>[c.weekday,c.weeks,c.periods]),[[1,'2-6','1,2'],[2,'4-6,8-15','1,2']])
})
