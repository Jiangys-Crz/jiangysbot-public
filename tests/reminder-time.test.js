import assert from 'node:assert/strict'
import test from 'node:test'
import { directSameTimeReminder, resolveReminderWhen } from '../src/reminder-time.js'
import { normalizeLegacyReminderContent } from '../src/reminder-content.js'

const evening = '2026-12-01T23:57:00+08:00'
const night = '2026-12-02T00:03:00+08:00'
const item = (text, at = night, askedDay = false) => ({text,at,askedDay})
const resolve = (turns, args) => resolveReminderWhen(turns,args,new Date(turns.at(-1).at))

test('明天的时刻只决定触发时间，即使模型把调度说明重复放进事项', () => {
  const at = '2026-12-02T21:28:00+08:00'
  const content = '更改图书目录搜索书目为书名 书号搜索'
  const model = '2026-12-03 14:00 明天（周四） 提醒更改图书目录搜索书目，改为书名+书号搜索'
  for (const prefix of ['提醒我明天14:00','明天（周四）14:00提醒我','提醒我明天（周四）下午两点，','明天周四14:00，']) {
    const task = resolve([item(prefix + content,at)],model).parsed
    assert.equal(task.content,content)
    assert.equal(task.dueAt.toISOString(),'2026-12-03T06:00:00.000Z')
  }
  for (const content of ['一起整理资料','3D 打印','开始在本机测试']) {
    const task = resolve([item('提醒我明天下午两点 '+content,at)],model).parsed
    assert.equal(task.content,content)
    assert.equal(task.dueAt.toISOString(),'2026-12-03T06:00:00.000Z')
  }
  const turns = [item('提醒我明天周五14:00去上课',at)]
  assert.match(resolve(turns,model).question,/明天.*12-03.*周四.*周五.*12-04/)
  for (const answer of ['周五','4号']) {
    const task = resolve([...turns,item(answer,at,true)],model).parsed
    assert.equal(task.content,'去上课')
    assert.equal(task.dueAt.toISOString(),'2026-12-04T06:00:00.000Z')
  }
})

test('旧库同日调度前缀可以去掉，真实活动时间按原话或实际改写时定锚', () => {
  const task = {createdAt:'2026-12-02T13:28:00Z',dueAt:'2026-12-03T06:00:00Z',
    content:'明天（周四） 提醒更改图书目录搜索书目，改为书名+书号搜索'}
  const action = '更改图书目录搜索书目，改为书名+书号搜索'
  assert.equal(normalizeLegacyReminderContent(task),action)
  assert.equal(normalizeLegacyReminderContent({...task,updatedAt:task.dueAt}),action)
  const apply = (content,extra={}) => normalizeLegacyReminderContent({...task,content,...extra})
  assert.equal(apply('明天（周四）提醒同学交作业'),'12月3日（周四）提醒同学交作业')
  assert.equal(apply('明早九点参加会议'),'12月3日（周四）早上九点参加会议')
  assert.equal(apply('明早九点参加会议',{contentUpdatedAt:'2026-12-03T12:00:00Z'}),'12月4日（周五）早上九点参加会议')
  assert.equal(apply('第二天上午上课',{dueAt:'2026-12-31T13:00:00Z',recurrence:{kind:'weekly'}}),'1月1日（周五）上午上课')
  for (const content of ['看《明天会更好》','明日方舟签到','整理明天的课件']) assert.equal(apply(content),content)
  assert.equal(apply('明天（周四） 提醒更改资料',{createdAt:null}),'明天（周四） 提醒更改资料')
  assert.equal(apply(task.content,{job:{type:'ai'}}),task.content)
  assert.equal(apply(task.content,{items:[{text:'交作业'}]}),task.content)
})

test('只补钟点时保留用户原本的事项、技术名词与括号', () => {
  const at='2026-12-07T21:51:00+08:00'
  for (const content of ['给DemoView加封面预览（双页）','3D打印展品','一起整理周五展览的资料']) {
    const request=item('提醒我明天'+content,at)
    const model='2026-12-08 10:00 明天（ ） 给项目加展示'
    assert.match(resolve([request],model).question,/几点/)
    const result=resolve([request,item('10:00',at)],model).parsed
    assert.equal(result.dueAt.toISOString(),'2026-12-08T02:00:00.000Z')
    assert.equal(result.content,content)
  }
})

test('白天缺少时间要追问，已有事项可以单独补一个时间', () => {
  const start = item('提醒我带借书证','2026-12-01T06:15:00+08:00')
  assert.match(resolve([start],'08:00带借书证').question,/几点/)
  const {parsed} = resolve([start,item('早上八点','2026-12-01T06:16:00+08:00')],'08:00')
  assert.equal(parsed.content,'带借书证')
  assert.equal(parsed.dueAt.toISOString(),'2026-12-01T00:00:00.000Z')
})

test('凌晨只答今天或明天即可定同一事项和时刻，两者相差一天', () => {
  const turns = [item('提醒我带借书证'),item('早上八点')]
  const first = resolve(turns,'08:00带借书证')
  assert.ok(first.confirmDay)
  assert.match(first.question,/12月2日周三.*00:03.*08:00.*今天.*明天.*12月3日周四/)
  for (const [choice,iso] of [['今天','2026-12-02T00:00:00.000Z'],['明天','2026-12-03T00:00:00.000Z']]) {
    const {parsed} = resolve([...turns,item(choice,night,true)],'明天08:00带借书证')
    assert.equal(parsed.dueAt.toISOString(),iso)
    assert.equal(parsed.content,'带借书证')
  }
})

test('零点前的相对日期保留发言日期，深夜明确选的日期不再次顺延', () => {
  const first = item('明天提醒我带借书证',evening)
  const second = item('早上八点',night)
  assert.ok(resolve([first,second],'明天08:00带借书证').confirmDay)
  assert.equal(resolve([first,second,item('今天',night,true)],'明天08:00带借书证').parsed.dueAt.toISOString(),'2026-12-02T00:00:00.000Z')
  const absolute = item('12月2日早上八点提醒我带借书证')
  assert.equal(resolve([absolute],'明天八点带借书证').parsed.dueAt.toISOString(),'2026-12-02T00:00:00.000Z')
})

test('相对时长可跨日；明确选了已过时间只提示重新选择', () => {
  assert.equal(resolve([item('十五分钟后提醒我收快递',evening)],'15分钟后收快递').parsed.dueAt.toISOString(),'2026-12-01T16:12:00.000Z')
  const past = resolve([item('凌晨零点提醒我带借书证'),item('今天',night,true)],'明天零点带借书证')
  assert.match(past.question,/已经过/)
})

test('事项里的日期、时刻和周期不改变预约，可将一会儿补成实际时长', () => {
  const morning = '2026-12-02T06:10:00+08:00'
  const later = '2026-12-02T06:11:00+08:00'
  for (const text of ['八点提醒我准备明天八点的课件','提醒我八点准备明天八点的课件']) {
    const {parsed} = resolve([item(text,morning)],'明早8点准备明天八点的课件')
    assert.equal(parsed.content,'准备明天八点的课件')
    assert.equal(parsed.dueAt.toISOString(),'2026-12-02T00:00:00.000Z')
  }
  const vague = item('一会儿提醒我准备明早八点的材料',morning)
  assert.match(resolve([vague],'明早8点准备材料').question,/几点/)
  const wait = resolve([vague,item('十五分钟',later)],'过十五分钟准备明早八点的材料')
  assert.equal(wait.parsed.dueAt.toISOString(),'2026-12-01T22:26:00.000Z')
  assert.equal(wait.parsed.content,'准备明早八点的材料')
  const subjectOnly = item('提醒我准备明早八点的材料',morning)
  assert.match(resolve([subjectOnly],'明早8点准备材料').question,/几点/)
  const cadenceInSubject = item('八点提醒我检查每周五的排班',morning)
  assert.equal(resolve([cadenceInSubject],'明天8点检查每周五的排班').parsed.recurrence,undefined)
})

test('相对时长、绝对日期、跨日晚上十二点各按用户约定校验', () => {
  const start = item('过十五分钟提醒我查明天晚上八点的场次',evening)
  assert.equal(resolve([start],'明天八点查场次').parsed.dueAt.toISOString(),'2026-12-01T16:12:00.000Z')
  const updated = [item('今晚8点提醒我发消息',night),item('改成十五分钟后',night)]
  assert.equal(resolve(updated,'今天晚上8点发消息').parsed.dueAt.toISOString(),'2026-12-01T16:18:00.000Z')
  const absolute = item('2026年12月4日晚上十二点半提醒我买票')
  assert.equal(resolve([absolute],'明天中午12点买票').parsed.dueAt.toISOString(),'2026-12-04T16:30:00.000Z')
  assert.match(resolve([item('2027年2月29日八点提醒我出门')],'明天八点出门').question,/日期无效/)
})

test('循环提醒核对原话中的时刻，指定从明天开始须确认首日，截止日仍有效', () => {
  const everyday = item('每天早上八点提醒我给花浇水')
  const direct = resolve([everyday],'每天9点给花浇水')
  assert.equal(direct.parsed.recurrence.hour,8)
  assert.equal(direct.parsed.dueAt.toISOString(),'2026-12-02T00:00:00.000Z')
  const afterTomorrow = item('从明天开始每天晚上十二点提醒我抄表，截止到2026年12月5日')
  assert.ok(resolve([afterTomorrow],'每天12点抄表').confirmDay)
  const next = resolve([afterTomorrow,item('明天',night,true)],'每天12点抄表')
  assert.equal(next.parsed.dueAt.toISOString(),'2026-12-03T16:00:00.000Z')
  assert.equal(next.parsed.recurrence.until,'2026-12-05T15:59:00.000Z')
  const weekly = resolve([item('每周五八点提醒我带饭')],'每周一9点带饭')
  assert.deepEqual(weekly.parsed.recurrence.weekdays,[5])
  const missingTime = resolve([item('每周三提醒我买菜')],'每周三8点买菜')
  assert.match(missingTime.question,/几点/)
  assert.equal(missingTime.confirmDay,undefined)
})

test('省略日期且时刻已过时可单独回答明天，明确今天已过仍需改约', () => {
  const afternoon = '2026-12-02T14:00:00+08:00'
  const earlierClock = item('八点提醒我带钥匙',afternoon)
  const pending = resolve([earlierClock],'明天八点带钥匙')
  assert.ok(pending.confirmDay)
  assert.match(pending.question,/今天.*已经过.*明天/)
  assert.equal(resolve([earlierClock,item('明天',afternoon,true)],'明天八点带钥匙').parsed.dueAt.toISOString(),'2026-12-03T00:00:00.000Z')
  assert.match(resolve([earlierClock,item('今天',afternoon,true)],'明天八点带钥匙').question,/已经过/)
})

test('提醒事项后单独补的预约能识别，带有宾语的附注继续作为事项', () => {
  const morning = '2026-12-02T06:10:00+08:00'
  for (const text of ['提醒我带借书证，明天早上八点','提醒我带借书证，定在明天八点','提醒我明天带借书证，早上八点']) {
    const {parsed} = resolve([item(text,morning)],'今天八点带借书证')
    assert.equal(parsed.dueAt.toISOString(),'2026-12-03T00:00:00.000Z')
    assert.equal(parsed.content,'带借书证')
  }
  for (const text of ['提醒我带借书证','提醒我清点资料，明天八点的课件也要带','提醒我准备明天八点的课件']) {
    const result = resolve([item(text,morning)],'明天8点准备资料')
    assert.equal(result.parsed,undefined)
    assert.match(result.question,/几点/)
  }
  const compound = item('提醒我每周一和周三八点买菜',morning)
  assert.deepEqual(resolve([compound],'每周四8点买菜').parsed.recurrence.weekdays,[1,3])
})

test('新增事项沿用刚确认的北京时间，原话追加的日期、时刻和时长优先', () => {
  const at = '2026-12-02T16:42:00+08:00'
  const reference = {dueAt:'2026-12-02T11:20:00.000Z'}
  const check = (text, args = '明早八点去展厅整理展板') =>
    resolveReminderWhen([{text,at}],args,new Date(at),reference)
  const newRequest='还有提醒我晚上做ruby实验差不多也是这个时候'
  const result=check(newRequest)
  assert.equal(result.parsed.content,'做ruby实验')
  assert.equal(result.parsed.dueAt.toISOString(),reference.dueAt)
  for (const phrase of ['和刚才差不多','跟上一条一个时间','跟那会儿差不多','同一个时间']) {
    assert.equal(check('提醒我交报告，'+phrase).parsed.dueAt.toISOString(),reference.dueAt)
  }
  assert.equal(check('提醒我带伞，明天也是这个时候').parsed.dueAt.toISOString(),'2026-12-03T11:20:00.000Z')
  for (const words of ['今晚八点提醒我做实验，也是这个时候','提醒我做实验，今晚20:00也是这个时候']) {
    assert.equal(check(words).parsed.dueAt.toISOString(),'2026-12-02T12:00:00.000Z')
    assert.equal(check(words).parsed.content,'做实验')
  }
  assert.equal(check('半小时后提醒我做实验，也是这个时候').parsed.dueAt.toISOString(),'2026-12-02T09:12:00.000Z')
  assert.ok(resolveReminderWhen([{text:newRequest,at}],'19:20 做实验',new Date(at)).question)
  assert.ok(check('提醒我上午做实验，也是这个时候').question)
  assert.ok(check('提醒我看《也是这个时候》').question)
})

test('承接已过时点或跨午夜时保留事项和时刻，单独回答日期即可', () => {
  const at = '2026-12-02T00:03:00+08:00'
  const reference = {dueAt:'2026-12-02T11:20:00.000Z'}
  const words = '提醒我做Ruby实验，跟刚才一样'
  const args = '明天8点做Ruby实验'
  const ask = turns=>resolveReminderWhen(turns,args,new Date(at),reference)
  assert.match(ask([item(words,at)]).question,/12月2日周三.*19:20.*今天.*明天/)
  assert.equal(ask([item(words,at),item('明天',at,true)]).parsed.dueAt.toISOString(),'2026-12-03T11:20:00.000Z')
  const after = '2026-12-02T19:21:00+08:00'
  assert.match(resolveReminderWhen([item(words,after)],args,new Date(after),reference).question,/已经过/)
})

test('当天承接刚确认的周五，第二天早课属于事项；用户明确的周五和周六优先于模型参数', () => {
  const at = '2026-12-02T17:41:00+08:00'
  const reference = {dueAt:'2026-12-04T09:00:00.000Z',confirmedAt:'2026-12-02T09:40:00Z'}
  const check = text => resolveReminderWhen([item(text,at)],'今天22:00 周三早上八点去画室上课',new Date(at),reference).parsed
  for (const prefix of ['当天晚上22:00也要','那天晚上十点再','当晚十点也','那晚十点']) {
    const task = check(prefix + '提醒我第二天早上9:00去画室上课')
    assert.equal(task.dueAt.toISOString(),'2026-12-04T14:00:00.000Z')
    assert.equal(task.content,'12月5日（周六）早上9:00去画室上课')
  }
  const explicit = check('那你在周五晚上22:00提醒我周六早上去画室上课')
  assert.equal(explicit.dueAt.toISOString(),'2026-12-04T14:00:00.000Z')
  assert.equal(explicit.content,'12月5日（周六）早上去画室上课')
  assert.equal(check('周五22:00提醒我周六早上9:00去画室上课').content,check('当天22:00也要提醒我第二天早上9:00去画室上课').content)
  assert.equal(check('周五17:00提醒我去画室上课').content,'去画室上课')
  const other = check('周四22:00提醒我第二天早上9:00去画室上课')
  assert.equal(other.content,'12月4日（周五）早上9:00去画室上课')
  assert.equal(other.dueAt.toISOString(),'2026-12-03T14:00:00.000Z')
  assert.equal(check('周四有考试，当天晚上22:00提醒我去画室上课').dueAt.toISOString(),'2026-12-03T14:00:00.000Z')
  assert.equal(check('周四和周日都有考试，当天晚上22:00提醒我去画室上课'),undefined)
})

test('指代不明时追问日期，可只回复周几、月日或几号，不使用模型猜的今天', () => {
  const at = '2026-12-02T17:41:00+08:00'
  const turns = [item('当天晚上十点提醒我次日早上9:00去画室上课',at)]
  const args = '今天22:00 去画室上课'
  const ask = resolve(turns,args)
  assert.ok(ask.confirmDay)
  assert.match(ask.question,/当天.*周几/)
  const later = {dueAt:'2026-12-03T09:00:00Z',confirmedAt:'2026-12-02T09:42:00Z'}
  assert.ok(resolveReminderWhen(turns,args,new Date(at),later).question)
  for (const date of ['周五','12月4日','4号']) {
    const result = resolve([...turns,item(date,at,true)],args).parsed
    assert.equal(result.dueAt.toISOString(),'2026-12-04T14:00:00.000Z')
    assert.equal(result.content,'12月5日（周六）早上9:00去画室上课')
  }
})

test('同日追加提醒使用北京时间，跨年后次日课程日期与循环提醒的相对事项均正确', () => {
  const at = '2026-12-29T15:00:00+08:00'
  const reference = {dueAt:'2026-12-31T09:00:00Z'}
  const task = resolveReminderWhen([item('同一天晚上九点提醒我第二天上午九点上课',at)],'晚上九点上课',new Date(at),reference).parsed
  assert.equal(task.content,'1月1日（周五）上午九点上课')
  assert.equal(task.dueAt.toISOString(),'2026-12-31T13:00:00.000Z')
  const weekly = resolve([item('每周五晚上十点提醒我第二天上午九点上课',at)],'每周五晚10点提醒我第二天上午九点上课').parsed
  assert.equal(weekly.content,'第二天上午九点上课')
  assert.deepEqual(weekly.recurrence.weekdays,[5])
})

test('自然对话识别工作日、多个月日和具体日期，补充时间时保留整组选日', () => {
  const at = '2026-12-06T14:00:00+08:00'
  for (const [when, rule, due] of [
    ['每个工作日',{kind:'workdays'},'2026-12-07'],
    ['每月1、15、31日',{kind:'monthly',daysOfMonth:[1,15,31]},'2026-12-15'],
    ['12月8日、9日和1月4日',{kind:'dates',dates:['2026-12-08','2026-12-09','2027-01-04']},'2026-12-08'],
  ]) {
    const instruction = when+'提醒我查展厅日志'
    assert.match(resolve([item(instruction,at)],instruction).question,/几点/)
    const result = resolve([item(instruction,at),item('上午9点',at)],when+'9点查展厅日志').parsed
    assert.ok(result,when)
    assert.deepEqual(result.recurrence,{...rule,hour:9,minute:0,until:null})
    assert.equal(result.content,'查展厅日志')
    assert.equal(result.dueAt.toISOString(),due+'T01:00:00.000Z')
  }
})

test('自选日从本人说的月份展开，跨年省略年份时保留下一次执行', () => {
  const at = '2026-12-06T11:00:00+08:00'
  for (const [when,dates,time] of [
    ['这个月8号、20号晚上8点',['2026-12-08','2026-12-20'],'12:00'],
    ['2026年12月28日、1月2日早上9点',['2026-12-28','2027-01-02'],'01:00'],
    ['下个月8号、10号8点',['2027-01-08','2027-01-10'],'00:00'],
    ['明天、后天9点',['2026-12-07','2026-12-08'],'01:00'],
  ]) {
    const result = resolve([item(when+'提醒我带包',at)],when+'带包').parsed
    assert.deepEqual(result.recurrence.dates,dates)
    assert.equal(result.content,'带包')
    assert.equal(result.dueAt.toISOString(),dates[0]+'T'+time+':00.000Z')
  }
  for (const [phrase,rule] of [
    ['每个工作日9点',{kind:'workdays'}],
    ['每个周末9点',{kind:'weekly',weekdays:[6,7]}],
    ['每周一三五九点',{kind:'weekly',weekdays:[1,3,5]}],
  ]) {
    const request = '提醒我'+phrase+'带包'
    const result = resolve([item(request,at)],request)
    assert.deepEqual(result.parsed?.recurrence,{...rule,hour:9,minute:0,until:null})
  }
  const missingMonth = item('8号、20号8点提醒我带包',at)
  assert.match(resolve([missingMonth],'8号、20号8点带包').question,/月份/)
  assert.deepEqual(resolve([missingMonth,item('12月',at)],'12月8号、20号8点带包').parsed.recurrence.dates,['2026-12-08','2026-12-20'])
})

test('同样的时间属于提醒钟点，明确的日历日期属于发言当天，凌晨先确认',()=>{
  for (const text of ['明天同样的时间交报告不需要提醒我','明天同样的时间提醒我交报告；后天提醒我做实验','如果明天同样的时间交报告也提醒我',
    '明天同样的时间提醒我那件事','明天同样的时间那件事也要提醒我','明天同样的时间提醒我每天打卡']) {
    assert.equal(directSameTimeReminder(text),null)
  }
  const old='2026-12-06T23:53:00+08:00'
  const next='2026-12-07T00:05:00+08:00'
  const ref={dueAt:'2026-12-07T10:00:00+08:00',confirmedAt:'2026-12-06T23:08:00+08:00'}
  const check=turns=>resolveReminderWhen(turns,'2026年5月8日 准备资料',new Date(turns.at(-1).at),ref)
  assert.equal(check([item('明天同样的时间也提醒我借书',old)]).parsed.content,'借书')
  assert.equal(check([item('后天相同时间也提醒我借书',old)]).parsed.dueAt.toISOString(),'2026-12-08T02:00:00.000Z')
  const task=item('明天同样的时间，交报告也要提醒我',next)
  assert.match(check([task]).question,/12月7日周一.*10:00.*今天.*明天/)
  assert.equal(check([task,item('今天',next,true)]).parsed.dueAt.toISOString(),'2026-12-07T02:00:00.000Z')
  assert.equal(check([task,item('明天',next,true)]).parsed.dueAt.toISOString(),'2026-12-08T02:00:00.000Z')
  assert.equal(check([task,item('明天',next,true)]).parsed.content,'交报告')
})
