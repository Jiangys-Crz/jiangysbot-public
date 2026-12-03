import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Store } from '../src/store.js'

test('按当前群独立生成好感度排行', () => {
  const store = new Store({ value: { favorability: { initial: 30 } } }, { info() {} })
  store.users = {
    '1': { userId: '1', username: '甲', groupFavorability: { '100': 35, '200': 90 }, groupNicknames: { '100': '群名甲' } },
    '2': { userId: '2', username: '乙', groupFavorability: { '100': 50 }, groupNicknames: {} },
    '3': { userId: '3', username: '丙', groupFavorability: {}, groupNicknames: { '100': '群名丙' } },
    '4': { userId: '4', username: '其他群', groupFavorability: { '200': 100 }, groupNicknames: {} },
  }
  assert.deepEqual(store.groupFavorabilityRanking('100'), [
    { userId: '2', username: '乙', value: 50 },
    { userId: '1', username: '群名甲', value: 35 },
    { userId: '3', username: '群名丙', value: 30 },
  ])
})

test('批量删除用户只移除已存在的用户，并只保存一次', async () => {
  const store = new Store({ value: { favorability: { initial: 30 } } }, { info() {} })
  store.users = { '1': { userId: '1' }, '2': { userId: '2' } }
  let saves = 0; store.saveUsers = async () => { saves += 1 }
  assert.deepEqual(await store.removeUsers(['1', '1', '不存在']), ['1'])
  assert.deepEqual(Object.keys(store.users), ['2'])
  assert.equal(saves, 1)
})

test('后续群消息缺少昵称时保留该群最近实际给出的昵称', async () => {
  const store = new Store({value:{favorability:{initial:30}}},{info(){}})
  store.saveUsers = async () => {}
  const event = {message_type:'group',group_id:'100',user_id:'200',sender:{nickname:'树影'}}
  await store.adjustFavorability(event,1)
  await store.adjustFavorability({...event,sender:{}},1)
  assert.equal(store.users['200'].groupNicknames['100'],'树影')
  await store.adjustFavorability({...event,sender:{nickname:'新昵称'}},1)
  assert.equal(store.users['200'].groupNicknames['100'],'新昵称')
})

test('不同用户并发写入与删除后，磁盘和内存都只保留未删除用户的最新数据',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'jb-user-commits-'))
  t.after(()=>fs.rm(dir,{recursive:true,force:true}))
  const store=new Store({value:{favorability:{initial:30}}},{info(){}})
  store.usersFile=path.join(dir,'profiles.json')
  await store.mutateUser('甲','',u=>{u.location='成都'})
  const writes=[
    store.mutateUser('甲','',u=>{u.vpHistory=[{title:'2024 ICPC 成都'}]}),
    store.mutateUser('乙','',u=>{u.vpHistory=[{title:'2023 CCPC 桂林'}]}),
    store.removeUsers(['甲']),
    store.mutateUser('乙','小乙',u=>{u.location='南昌'}),
  ]
  const results=await Promise.all(writes)
  assert.deepEqual(results[2],['甲'])
  const saved=JSON.parse(await fs.readFile(store.usersFile,'utf8'))
  assert.deepEqual(saved,store.users)
  assert.deepEqual(Object.keys(saved),['乙'])
  assert.deepEqual(saved['乙'].vpHistory,[{title:'2023 CCPC 桂林'}])
  assert.equal(saved['乙'].location,'南昌')
  assert.equal(saved['乙'].username,'小乙')
})
