import test from 'node:test'
import assert from 'node:assert/strict'
import { QQPairing } from '../src/qq-pairing.js'

const owner = 'admin-session-A', other = 'admin-session-B'
const page = 'https://q.qq.com/qqbot/openclaw/connect.html?task_id=official-task&source=jiangysbot&_wv=2'
const bot = {appId:'1234567', appSecret:'example-secret', userOpenid:'private-user'}
function fixture(t, { display=true, ttlMs=5000 } = {}) {
  const runs = []
  let now = 1000
  const pairing = new QQPairing({
    now:()=>now, ttlMs,
    connect(callbacks, options) {
      const run = { callbacks, stopped:false, options }
      runs.push(run)
      if (display) callbacks.onQrDisplayed(page)
      return ()=>{
        run.stopped = true
        // The connector may invoke this callback even if it has been aborted.
        callbacks.onFailure(Error('provider request metadata'))
      }
    },
  })
  t.after(()=>pairing.dispose())
  return { pairing, runs, advance:ms=>{ now+=ms } }
}

test('QR task and authorized bot list belong to the initiating administrator session; only the confirmed ID is saved', async t=>{
  const {pairing,runs}=fixture(t)
  const session=await pairing.start(owner)
  assert.equal(session.status,'pending')
  assert.equal(session.url,page)
  assert.equal(runs[0].options.displayQrCodeToConsole,false)
  for (const action of [()=>pairing.status(other,session.id), ()=>pairing.cancel(other,session.id)])
    assert.throws(action,{status:404})
  await assert.rejects(pairing.start(other),{status:409})
  await assert.rejects(pairing.confirm(other,session.id,bot.appId,()=>assert.fail()),{status:404})
  runs[0].callbacks.onSuccess([bot,{appId:'555',appSecret:'another-secret'}])
  assert.deepEqual(pairing.status(owner,session.id),{
    id:session.id,status:'authorized',expiresAt:session.expiresAt,appIds:['1234567','555'],
  })
  assert.ok(runs[0].stopped)
  await assert.rejects(pairing.confirm(owner,session.id,'something-else',()=>assert.fail()),{status:409})
  await assert.rejects(pairing.confirm(owner,session.id,undefined,()=>assert.fail()),{status:409})
  const confirmed=await pairing.confirm(owner,session.id,'555',data=>assert.deepEqual(data,{appId:'555',appSecret:'another-secret'}))
  assert.deepEqual(confirmed,{id:session.id,status:'bound',expiresAt:session.expiresAt,appId:'555'})
  assert.deepEqual(await pairing.confirm(owner,session.id,'555',()=>assert.fail()),confirmed)
})

test('refresh, cancel and expiry discard late results and settle an outstanding start',async t=>{
  const {pairing,runs,advance}=fixture(t,{display:false,ttlMs:50})
  const first=pairing.start(owner)
  const second=pairing.start(owner)
  const stale=await first
  assert.equal(stale.status,'cancelled')
  assert.ok(runs[0].stopped)
  runs[0].callbacks.onSuccess([bot])
  runs[1].callbacks.onQrDisplayed(page)
  const pending=await second
  assert.equal(pending.status,'pending')
  assert.throws(()=>pairing.status(owner,stale.id),{status:404})
  assert.equal(pairing.cancel(owner,pending.id).status,'cancelled')
  runs[1].callbacks.onSuccess([bot])
  assert.equal(pairing.status(owner,pending.id).status,'cancelled')
  await assert.rejects(pairing.confirm(owner,pending.id,bot.appId,()=>assert.fail()),{status:410})

  const third=pairing.start(owner)
  runs[2].callbacks.onQrExpired()
  assert.equal((await third).status,'expired')
  assert.ok(runs[2].stopped)
  const fourth=pairing.start(owner)
  runs[3].callbacks.onQrDisplayed(page)
  const session=await fourth
  runs[3].callbacks.onSuccess([bot])
  advance(51)
  await assert.rejects(pairing.confirm(owner,session.id,bot.appId,()=>assert.fail()),{status:410})
  assert.deepEqual(pairing.status(owner,session.id),{id:session.id,status:'expired',expiresAt:session.expiresAt})
})

test('only official scan URL parameters are rendered; provider errors and credentials stay on the server',async t=>{
  const {pairing,runs}=fixture(t,{display:false})
  let start=pairing.start(owner)
  runs[0].callbacks.onQrDisplayed(page+'&private=accident')
  assert.equal((await start).url,page)
  start=pairing.start(owner)
  runs[1].callbacks.onQrDisplayed('https://example.invalid/scan')
  await assert.rejects(start,{status:502})
  start=pairing.start(owner)
  runs[2].callbacks.onFailure(Error('sensitive provider data'))
  await assert.rejects(start,err=>err.status===502 && !err.message.includes('sensitive'))
  start=pairing.start(owner)
  runs[3].callbacks.onSuccess([{...bot, appSecret:''}])
  await assert.rejects(start,{status:502})
})

test('confirmation serializes writes; a failed save can be retried before expiry',async t=>{
  const {pairing,runs}=fixture(t)
  const {id}=await pairing.start(owner)
  runs[0].callbacks.onSuccess([bot])
  let rejectSave
  const saving=pairing.confirm(owner,id,bot.appId,()=>new Promise((_,reject)=>{rejectSave=reject}))
  await assert.rejects(pairing.confirm(owner,id,bot.appId,()=>assert.fail()),{status:409})
  assert.throws(()=>pairing.cancel(owner,id),{status:409})
  await assert.rejects(pairing.start(owner),{status:409})
  rejectSave(Error('save failed'))
  await assert.rejects(saving,/save failed/)
  assert.equal(pairing.status(owner,id).status,'authorized')
  assert.equal((await pairing.confirm(owner,id,bot.appId,()=>{})).status,'bound')
})

test('logging out releases only that session’s QR and does not interrupt an ongoing save',async t=>{
  const {pairing,runs}=fixture(t)
  const first=await pairing.start(owner)
  pairing.logout(other)
  assert.equal(pairing.status(owner,first.id).status,'pending')
  runs[0].callbacks.onSuccess([bot])
  pairing.logout(owner)
  assert.equal(pairing.status(owner,first.id).status,'cancelled')

  const second=await pairing.start(other)
  runs[1].callbacks.onSuccess([bot])
  let finish
  const saving=pairing.confirm(other,second.id,bot.appId,()=>new Promise(resolve=>{finish=resolve}))
  pairing.logout(other)
  await assert.rejects(pairing.start(owner),{status:409})
  finish()
  assert.equal((await saving).status,'bound')
  assert.equal((await pairing.start(owner)).status,'pending')
})
