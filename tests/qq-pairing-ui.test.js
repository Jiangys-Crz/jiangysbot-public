import test from 'node:test'
import assert from 'node:assert/strict'
import { installQQPairing, manualQQPatch } from '../public/qq-pairing.js'

class Element {
  value = ''
  attrs = new Map()
  options = []
  add(option) { this.options.push(option) }
  replaceChildren() { this.options = []; this.value = '' }
  getAttribute(key) { return this.attrs.get(key) }
  setAttribute(key,value) { this.attrs.set(key,value) }
  removeAttribute(key) { this.attrs.delete(key) }
}
function fixture(t, request) {
  let tick
  t.mock.method(globalThis,'setTimeout',cb=>{tick=cb;return 1})
  t.mock.method(globalThis,'clearTimeout',()=>{tick=null})
  globalThis.Option = class {constructor(text,value) {this.text=text;this.value=value}}
  t.after(()=>{delete globalThis.Option})
  const nodes = Object.fromEntries(['Code','Message','Start','Confirm','Cancel','Apps','App'].map(id=>[id,new Element()]))
  const calls=[], saved=[]
  const ui=installQQPairing({$:id=>nodes[id.slice('#qqPairing'.length)],currentAppId:()=>'12345',onBound:id=>saved.push(id),
    api:async(path,opts={})=>{calls.push([path,opts.method || 'GET',opts.body]);return request(path,opts)}})
  return {nodes,calls,saved,ui,poll:()=>tick()}
}

test('同源二维码与多应用选择：在确认之前不提交，明确指出将替换的机器人',async t=>{
  const expiry=Date.now()+60000
  const f=fixture(t,(path,opts)=>{
    if (path==='/qq/pairing') return {id:'ticket',status:'pending',url:'https://q.qq.com/example',expiresAt:expiry}
    return opts.method ? {status:'bound',appId:'22222'} : {status:'authorized',appIds:['11111','22222']}
  })
  await f.nodes.Start.onclick()
  assert.equal(f.nodes.Code.getAttribute('src'),'/api/qq/pairing/ticket/qr')
  await f.poll()
  assert.equal(f.nodes.Code.hidden,true)
  assert.equal(f.nodes.Apps.hidden,false)
  assert.equal(f.nodes.Confirm.disabled,true)
  await f.nodes.Confirm.onclick()
  assert.equal(f.calls.length,2)
  f.nodes.App.value='22222'
  f.nodes.App.onchange()
  assert.match(f.nodes.Message.textContent,/12345.*切换为 AppID 22222/)
  await f.nodes.Confirm.onclick()
  await f.nodes.Confirm.onclick()
  assert.deepEqual(f.calls.at(-1),['/qq/pairing/ticket/confirm','POST','{"appId":"22222"}'])
  assert.equal(f.calls.length,3)
  assert.deepEqual(f.saved,['22222'])
})

test('过期码和迟到的授权不恢复确认按钮，换码先作废旧会话',async t=>{
  let seq=0, release
  const f=fixture(t,(path,opts)=>{
    if (path==='/qq/pairing') return {id:'t'+(++seq),status:'pending',expiresAt:Date.now()+60000}
    if (opts.method==='DELETE') return {status:'cancelled'}
    if (path==='/qq/pairing/t2') return {status:'expired'}
    return new Promise(resolve=>{release=resolve})
  })
  await f.nodes.Start.onclick()
  const old=f.poll()
  await f.nodes.Start.onclick()
  assert.equal(f.nodes.Code.getAttribute('src'),'/api/qq/pairing/t2/qr')
  assert.deepEqual(f.calls.map(c=>c[1]),['POST','GET','DELETE','POST'])
  release({status:'authorized',appIds:['11111']})
  await old
  assert.equal(f.nodes.Confirm.hidden,true)
  await f.poll()
  assert.match(f.nodes.Message.textContent,/过期/)
  assert.equal(f.nodes.Code.getAttribute('src'),undefined)
  await f.nodes.Start.onclick()
  await f.nodes.Cancel.onclick()
  assert.equal(f.nodes.Cancel.hidden,true)
  await f.nodes.Confirm.onclick()
  assert.deepEqual(f.saved,[])
})

test('授权只含一个 AppID 时预选，退出登录后过往请求不再更新界面',async t=>{
  const f=fixture(t,()=>({id:'t',status:'authorized',appIds:['12345'],expiresAt:Date.now()+60000}))
  await f.nodes.Start.onclick()
  assert.equal(f.nodes.App.value,'12345')
  assert.equal(f.nodes.Confirm.disabled,false)
  assert.match(f.nodes.Message.textContent,/请确认绑定/)
  f.ui.discard()
  assert.equal(f.nodes.Confirm.hidden,true)
  await f.nodes.Confirm.onclick()
  assert.deepEqual(f.saved,[])
})

test('普通设置保存忽略未修改的 QQ 凭据，仍允许主动修改 AppID 或密钥',()=>{
  assert.equal(manualQQPatch({appId:'11111',appSecret:''},'11111'),null)
  assert.deepEqual(manualQQPatch({appId:'22222',appSecret:''},'11111'),{appId:'22222'})
  assert.deepEqual(manualQQPatch({appId:'11111',appSecret:'fixture'},'11111'),{appId:'11111',appSecret:'fixture'})
})

test('切换提示采用授权时的服务器账号，即使后台标签页保留旧 AppID',async t=>{
  const f=fixture(t,()=>({id:'t',status:'authorized',currentAppId:'54321',appIds:['33333'],expiresAt:Date.now()+60000}))
  await f.nodes.Start.onclick()
  assert.match(f.nodes.Message.textContent,/54321.*切换为 AppID 33333/)
  assert.doesNotMatch(f.nodes.Message.textContent,/12345/)
})

test('扫码服务已终止任务时清除二维码，并允许立即发起新的绑定',async t=>{
  let n=0
  const f=fixture(t,(path,opts)=>{
    if (opts.method==='POST') return {id:'s'+(++n),status:'pending',expiresAt:Date.now()+60000}
    throw Object.assign(Error('任务已结束'),{status:502})
  })
  await f.nodes.Start.onclick()
  await f.poll()
  assert.equal(f.nodes.Code.hidden,true)
  assert.match(f.nodes.Message.textContent,/重新生成/)
  await f.nodes.Start.onclick()
  assert.equal(f.nodes.Code.getAttribute('src'),'/api/qq/pairing/s2/qr')
})
