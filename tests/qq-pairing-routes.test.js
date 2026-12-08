import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import express from 'express'
import { ConfigManager } from '../src/config.js'
import { QQPairing } from '../src/qq-pairing.js'
import { qqPairingRoutes } from '../src/qq-pairing-routes.js'

test('扫码 HTTP 流程只在本人确认且腾讯验证成功后应用，响应不暴露凭据',async t=>{
  const auth={}, secondAdmin={}
  let callbacks
  const pairing=new QQPairing({connect:listener=>{
    callbacks=listener
    listener.onQrDisplayed('https://q.qq.com/qqbot/openclaw/connect.html?task_id=fixture')
    return ()=>{}
  }})
  t.after(()=>pairing.dispose())
  const manager=new ConfigManager()
  manager.save=async()=>{}
  const previous={appId:'11000',appSecret:'previous-fixture'}
  const scanned={appId:'22000',appSecret:'authorized-fixture'}
  await manager.update({qq:previous})
  let saves=0, verified=false, allowed=false
  manager.onChange(()=>{ saves++ })
  const qq={verifyCredentials:async candidate=>{
    assert.deepEqual(candidate,scanned)
    verified=true
    if (!allowed) throw Object.assign(Error('网络不可用'),{status:502})
  }}
  const app=express()
  app.use(express.json())
  app.use((req,_res,next)=>{ req.auth=req.get('x-other') ? secondAdmin : auth; next() })
  app.use('/binding',qqPairingRoutes(pairing,manager,qq))
  app.use((error,_req,res,_next)=>res.status(error.status || 500).json({error:error.message}))
  const server=app.listen(0,'127.0.0.1')
  t.after(()=>new Promise(resolve=>server.close(resolve)))
  await once(server,'listening')
  const root='http://127.0.0.1:'+server.address().port+'/binding'
  const post=(path='',body)=>fetch(root+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body || {})})
  const started=await post()
  assert.equal(started.status,201)
  const session=await started.json()
  assert.equal(session.status,'pending')
  assert.equal(session.url,undefined)
  const path='/'+session.id
  const image=await fetch(root+path+'/qr')
  assert.match(image.headers.get('content-type'),/image\/svg\+xml/)
  assert.match(image.headers.get('cache-control'),/no-store/)
  assert.match(await image.text(),/<svg.*viewBox=.*<path/s)
  for (const suffix of ['','/qr']) assert.equal((await fetch(root+path+suffix,{headers:{'x-other':'1'}})).status,404)
  callbacks.onSuccess([scanned])
  const result=await (await fetch(root+path)).json()
  assert.deepEqual(result.appIds,[scanned.appId])
  assert.equal(JSON.stringify(result).includes(scanned.appSecret),false)
  assert.equal((await post(path+'/confirm',{appId:'33000'})).status,409)
  assert.equal(verified,false)
  assert.equal((await post(path+'/confirm',{appId:scanned.appId})).status,502)
  assert.equal(verified,true)
  assert.deepEqual(manager.value.qq,previous)
  assert.equal(saves,0)
  allowed=true
  for (let i=0;i<2;i++){
    const applied=await post(path+'/confirm',{appId:scanned.appId})
    assert.equal(applied.status,200)
    const value=await applied.json()
    assert.equal(value.status,'bound')
    assert.equal(JSON.stringify(value).includes(scanned.appSecret),false)
  }
  assert.equal(saves,1)
  assert.equal(manager.value.qq.appId,scanned.appId)
  assert.equal(manager.publicValue().qq.appSecret,'********')
  assert.equal((await fetch(root+path+'/qr')).status,410)

  const next=await (await post()).json()
  callbacks.onSuccess([previous])
  await manager.update({qq:{appSecret:'changed-in-other-tab'}})
  assert.equal((await post('/'+next.id+'/confirm',{appId:previous.appId})).status,409)
  assert.equal(manager.value.qq.appSecret,'changed-in-other-tab')
})
