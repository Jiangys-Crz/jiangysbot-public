import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import net from 'node:net'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

test('管理接口完整验证：认证、CSRF、调休查询与日历、表情上传预览编辑删除和天气配置', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-management-api-'))
  const reservation = net.createServer(); await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve))
  const port = reservation.address().port; await new Promise((resolve) => reservation.close(resolve))
  const screenshot = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aW9kAAAAASUVORK5CYII='
  const imageRequests = []
  const imageDraft = {semesterName:'识别测试学期',startDate:'2026-09-07',lessons:[
    {courseName:'图论实验',weekday:3,weeks:'1,3',periods:'3-4',room:'',teacher:''},
  ],warnings:['教室文字不清晰，请在预览中核对。']}
  const model = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const input = JSON.parse(Buffer.concat(chunks))
    let response
    if (input.model === 'course-vision-fixture') {
      imageRequests.push(input.messages[1].content)
      response = imageDraft
    } else {
      const {content} = JSON.parse(input.messages[1].content)
      response = {subject:content,prompt:'根据当天训练目标安排练习，并告诉用户下一步。'}
    }
    res.writeHead(200, {'content-type':'application/json'})
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(response)}}]}))
  })
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => model.close(resolve)))
  const course = { course_unique_id: 'original', course_name: '软件工程', date: '2026-10-26', course_time: '2026-10-26 08:00-09:40', start_time: '08:00', end_time: '09:40', teacher_name: '王老师', room_name: 'A101' }
  const qqUserId = 'A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4'
  const qqGroupId = '17'.repeat(16)
  const otherGroupId = '18'.repeat(16)
  const memberId = '20'.repeat(16)
  const secondPlanId = '4cbcdc67-6cbe-4574-9b20-a45341070fb4'
  await fs.writeFile(path.join(dir, 'training-plans.json'), JSON.stringify({plans:[
    {userId:qqUserId,taskId:secondPlanId,mode:'training',time:'19:00',target:'图论专题',startDate:'2099-01-01'},
  ]}))
  await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify({ server: { host: '127.0.0.1', port }, ai: {baseUrl:'http://127.0.0.1:'+model.address().port,apiKey:'local-fixture'}, qq: { appId: '100001' }, bot: { enabled: false }, humanDelay: { enabled: false }, reminders: { enabled: false }, courses: { reminderEnabled: false }, scheduledTasks: { enabled: false }, webResearch: { enabled: false } }))
  await fs.writeFile(path.join(dir, 'qq-targets.json'), JSON.stringify({ 100001: {
    private: { [qqUserId]: { id: qqUserId, name:'测试用户' } },
    group: { [qqGroupId]: { id: qqGroupId, name:'' }, [otherGroupId]:{id:otherGroupId,name:'读书群'} },
    members: { [qqGroupId]:{[memberId]:{id:memberId,name:''}}, [otherGroupId]:{[memberId]:{id:memberId,name:'小鱼'}} },
  } }))
  await fs.mkdir(path.join(dir, 'rag_memories'))
  await fs.writeFile(path.join(dir, 'rag_memories', 'private-test.json'), JSON.stringify([{ content: '测试记忆' }]))
  await fs.writeFile(path.join(dir, 'rag_memories', 'group-test.json'), '[]')
  await fs.writeFile(path.join(dir, 'course-data.json'), JSON.stringify({ courses: [course], exams: [] }))
  await fs.writeFile(path.join(dir, 'users.json'),JSON.stringify({[qqUserId]:{userId:qqUserId,username:'测试用户',vpHistory:[{title:'2024 ICPC 南京'}]}}))
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.js', import.meta.url))], { env: { ...process.env, JIANGYSBOT_DATA_DIR: dir, JIANGYSBOT_QQ_APP_ID: '', JIANGYSBOT_QQ_APP_SECRET: '', JIANGYSBOT_BRAVE_SEARCH_API_KEY: '' }, stdio: ['ignore', 'pipe', 'pipe'] })
  let logs = ''; child.stdout.on('data', (chunk) => { logs = (logs + chunk).slice(-4000) }); child.stderr.on('data', (chunk) => { logs = (logs + chunk).slice(-4000) })
  t.after(async () => { child.kill('SIGTERM'); await Promise.race([new Promise((resolve) => child.once('exit', resolve)), delay(5000).then(() => { if (child.exitCode === null) child.kill('SIGKILL') })]); await fs.rm(dir, { recursive: true, force: true }) })
  const base = `http://127.0.0.1:${port}`
  let ready = false
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try { ready = (await fetch(`${base}/api/health`)).ok } catch {}
    if (ready) break
    if (child.exitCode !== null) throw new Error(`测试服务启动失败：${logs}`)
    await delay(50)
  }
  assert.ok(ready, logs)
  assert.equal((await fetch(`${base}/api/memes`)).status, 401)
  assert.equal((await fetch(`${base}/api/qq/targets`)).status, 401)
  assert.equal((await fetch(`${base}/api/qq/targets/group/${qqGroupId}/name`,{method:'PUT'})).status,401)
  assert.equal((await fetch(`${base}/api/data-catalog`)).status, 401)
  assert.equal((await fetch(`${base}/api/memes/1/image`)).status, 401)
  const { token } = JSON.parse(await fs.readFile(path.join(dir, 'auth.json'), 'utf8'))
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ token }) })
  assert.equal(login.status, 200)
  const { csrfToken } = await login.json(); const cookie = login.headers.get('set-cookie').split(';')[0]
  const request = (url, method = 'GET', body) => fetch(`${base}/api${url}`, { method, headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/json', 'x-csrf-token': csrfToken }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  await t.test('扫码接口沿用管理登录和写操作 CSRF 校验', async () => {
    for (const [suffix,method] of [['','POST'],['/example','GET'],['/example/qr','GET'],['/example/confirm','POST'],['/example','DELETE']]) {
      const target = base+'/api/qq/pairing'+suffix
      assert.equal((await fetch(target,{method})).status,401)
      if (method!=='GET') assert.equal((await fetch(target,{method,headers:{Cookie:cookie}})).status,403)
    }
    assert.equal((await request('/qq/pairing/example/qr')).status,404)
  })
  assert.equal((await request('/qq/reconnect', 'POST')).status, 200)
  const { qq } = await (await request('/status')).json()
  assert.equal(qq.connected, false)
  assert.match(qq.error, /AppID/)
  const directory = await (await request('/qq/targets')).json()
  assert.deepEqual(directory.private.map(({id,name})=>[id,name]),[[qqUserId,'测试用户']])
  assert.deepEqual(directory.group.map(({id,name})=>[id,name]),[[qqGroupId,''],[otherGroupId,'读书群']])
  const groupNamePath = `/qq/targets/group/${qqGroupId}/name`
  const deniedRename = await fetch(base+'/api'+groupNamePath,{method:'PUT',headers:{Cookie:cookie,'Content-Type':'application/json'},body:JSON.stringify({name:'不应保存'})})
  assert.equal(deniedRename.status,403)
  const alias = await request(groupNamePath,'PUT',{name:'训练讨论群'})
  assert.equal(alias.status,200)
  assert.equal((await alias.json()).name,'训练讨论群')
  assert.equal((await (await request('/qq/targets')).json()).group[0].alias,'训练讨论群')
  assert.equal((await (await request(`/qq/targets/private/${qqUserId}/name`,'PUT',{name:'手动昵称'})).json()).name,'测试用户')
  assert.equal((await (await request(groupNamePath,'PUT',{name:''})).json()).name,'')
  assert.equal((await request(groupNamePath,'PUT',{})).status,400)
  assert.equal((await request(`/qq/targets/group/${'11'.repeat(16)}/name`,'PUT',{name:'新目标'})).status,404)
  const memberPath = `/qq/targets/member/${memberId}/name`
  assert.equal((await request(memberPath,'PUT',{name:'无作用域'})).status,400)
  assert.equal((await request(memberPath,'PUT',{groupId:qqGroupId,name:'阿树'})).status,200)
  const updatedDirectory = await (await request('/qq/targets')).json()
  assert.equal(updatedDirectory.members.find(row=>row.id === memberId && row.groupId === qqGroupId).name,'阿树')
  assert.equal(updatedDirectory.members.find(row=>row.id === memberId && row.groupId === otherGroupId).name,'小鱼')
  assert.ok(!updatedDirectory.private.some(row=>row.id === memberId))
  const catalog = await (await request('/data-catalog')).json()
  assert.ok(catalog.sections[0].entries.some(({ memoryType, scope, count }) => memoryType === 'rag' && scope === 'private' && count === 1))
  assert.deepEqual(await (await request('/memories?type=rag&scope=private')).json(), [{ file: 'private-test.json', entries: 1, scope: 'private' }])
  assert.equal((await request('/research', 'POST', { query: '公开赛事' })).status, 503)
  assert.equal((await request('/training-plans/99999', 'PUT', { time: '20:30', target: '练习' })).status, 400)
  const plan = await (await request(`/training-plans/${qqUserId}`, 'PUT', { time: '20:30', platform: 'codeforces', target: '提高 DP 稳定性', difficulty: 'Div. 2' })).json()
  assert.equal(plan.time, '20:30')
  assert.deepEqual(plan.slots, [{time: '20:30', dayOffset: 0}])
  assert.equal(plan.target, '提高 DP 稳定性')
  assert.equal(plan.subject,'提高 DP 稳定性')
  assert.ok(plan.prompt.includes('当天训练'))
  assert.equal(plan.taskEmbedding, undefined)
  const plans = await (await request('/training-plans')).json()
  assert.equal(plans.length,2)
  assert.equal(plans.find(item=>!item.taskId).difficulty, 'Div. 2')
  const secondary = `/training-plans/${qqUserId}?mode=training&taskId=${secondPlanId}`
  assert.equal((await request(secondary, 'PUT', {mode:'training',time:'19:30',target:'图论专题'})).status,200)
  assert.equal((await (await request('/training-plans')).json()).find(item=>!item.taskId).time,'20:30')
  assert.equal((await request(secondary,'DELETE')).status,200)
  assert.equal((await (await request('/training-plans')).json()).length,1)
  assert.equal((await request(`/training-plans/${qqUserId}`, 'DELETE')).status, 200)
  assert.deepEqual(await (await request('/training-plans')).json(), [])
  const scheduled = await request('/scheduled-tasks', 'POST', { targetType: 'group', targetId: '123456', content: '测试', dueAt: '2099-10-31T09:00' })
  assert.equal(scheduled.status, 400)
  assert.match((await scheduled.json()).error, /OpenID/)
  const denied = await fetch(`${base}/api/memes/batch`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' }); assert.equal(denied.status, 403)
  assert.equal((await request('/courses/adjustments/2026-02-30', 'PUT', { sourceDate: '2026-10-26' })).status, 400)
  assert.equal((await request('/courses/adjustments/2026-10-31', 'PUT', { sourceDate: '2026-10-26' })).status, 200)
  const data = await (await request('/courses/data')).json()
  assert.equal(data.courses.find((item) => item.date === '2026-10-31').sourceDate, '2026-10-26')
  assert.match(await (await request('/schedule.ics')).text(), /SUMMARY:\[调休\] 软件工程/)
  assert.equal((await request('/courses/adjustments/2026-10-31', 'DELETE')).status, 200)
  const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aW9kAAAAASUVORK5CYII='
  const upload = await request('/memes/batch', 'POST', { items: [{ image, name: '测试', tags: ['开心'], meaning: '表达高兴' }] }); assert.equal(upload.status, 201)
  const [meme] = await upload.json(); assert.equal(meme.id, 1)
  const preview = await request('/memes/1/image'); assert.equal(preview.headers.get('content-type'), 'image/png'); assert.equal(preview.status, 200)
  assert.equal((await request('/memes/1', 'PUT', { meaning: '庆祝成功' })).status, 200)
  assert.equal((await request('/memes/1/analyze', 'POST', {})).status, 400) // 看图模型未配置时明确失败，保留手工标签。
  assert.equal((await (await request('/memes')).json())[0].meaning, '庆祝成功')
  assert.equal((await request('/memes/1', 'DELETE')).status, 200)
  assert.equal((await request('/memes/1/image')).status, 404)
  const settings = await request('/config', 'PUT', { weather: { subscriptions: [{ userId: '12345', city: '上海', enabled: true }] }, vision: { apiKey: 'test-secret' } })
  assert.equal(settings.status, 200); const value = await settings.json()
  assert.equal(value.vision.apiKey, '********'); assert.equal(value.weather.subscriptions[0].city, '上海')
  await t.test('课表图片识别需登录及 CSRF，预览不写库，确认后才导入实际课程', async () => {
    const recognize = '/courses/image/recognize', confirm = '/courses/image/import'
    for (const route of [recognize,confirm]) {
      const post = headers => fetch(base+'/api'+route,{method:'POST',headers:{'Content-Type':'application/json',Origin:base,...headers},body:'{}'})
      assert.equal((await post({})).status,401)
      assert.equal((await post({Cookie:cookie})).status,403)
    }
    assert.equal((await request('/config','PUT',{vision:{enabled:true,model:'course-vision-fixture'}})).status,200)
    assert.equal((await request(recognize,'POST',{image:'data:text/plain;base64,eA=='})).status,400)
    assert.equal(imageRequests.length,0)
    const savedFile = path.join(dir,'course-data.json')
    const previous = await fs.readFile(savedFile,'utf8')
    const response = await request(recognize,'POST',{image:screenshot})
    assert.equal(response.status,200)
    const draft = await response.json()
    assert.deepEqual(draft,{...imageDraft,periodTimes:[],reviews:[{lessonIndex:null,field:'overview',reason:imageDraft.warnings[0],boxes:[],source:'none'}]})
    assert.equal(imageRequests.length,1)
    assert.equal(imageRequests[0].find(part=>part.type==='image_url')?.image_url.url,screenshot)
    assert.equal(await fs.readFile(savedFile,'utf8'),previous)
    assert.equal((await request(confirm,'POST',draft)).status,400)
    assert.equal(await fs.readFile(savedFile,'utf8'),previous)

    const reviewed = {...draft,lessons:draft.lessons.map(row=>({...row,room:'核对后的实验室'})),
      periodTimes:[{periods:'3-4',start:'09:45',end:'11:20'}]}
    const submit = async () => {
      const result = await request(confirm,'POST',reviewed)
      assert.equal(result.status,200)
      return result.json()
    }
    assert.deepEqual(await submit(),{added:2,updated:0,skipped:0})
    assert.deepEqual(await submit(),{added:0,updated:0,skipped:2})
    assert.equal(imageRequests.length,1)
    const saved = await (await request('/courses/data')).json()
    const classes = saved.courses.filter(row => row.course_name === '图论实验')
    assert.deepEqual(classes.map(row => [row.date,row.start_time,row.end_time,row.room_name]),[
      ['2026-09-09','09:45','11:20','核对后的实验室'],['2026-09-23','09:45','11:20','核对后的实验室'],
    ])
    assert.ok(saved.courses.some(row => row.course_unique_id === 'original'))
  })
  assert.equal((await request('/users/'+qqUserId,'DELETE')).status,200)
  assert.deepEqual(await (await request('/users')).json(),[])
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir,'users.json'),'utf8')),{})
})
