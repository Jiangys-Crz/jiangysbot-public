import test from 'node:test'
import assert from 'node:assert/strict'
import {Readable} from 'node:stream'
import {readPublicImage,readPublicPage,publicAddress,publicPageUrl} from '../src/public-page.js'
import {WebResearchService} from '../src/web-research.js'

test('网页读取校验原始地址、解析地址与每次跳转，只处理公开正文', async()=>{
  for (const input of ['http://localhost/','http://10.0.0.6/x','http://[::1]','https://user:pass@example.com','https://a.example.net:8080/']) {
    assert.equal(publicPageUrl(input),'')
  }
  for (const address of ['0.0.0.0','127.2.4.3','100.64.1.2','169.254.169.254','198.18.0.1','::ffff:127.0.0.1','::1','2002:a00:1::1','ff02::1','64:ff9b::a00:1']) assert.equal(publicAddress(address),false)
  assert.equal(publicAddress('8.8.8.8'),true)
  assert.equal(publicAddress('2606:4700:4700::1111'),true)
  const calls=[]
  await assert.rejects(readPublicPage('https://www.example.com/start',{request:async u=>{
    calls.push(u.href)
    return Object.assign(Readable.from([]),{statusCode:302,headers:{location:'http://localhost/secrets'}})
  }}), /公开/)
  assert.deepEqual(calls,['https://www.example.com/start'])
})

test('网页摘要从正文中选取相关段落，排除导航和脚本', async()=>{
  const service=new WebResearchService({value:{}},{readPage:async url=>({url,html:'<title>开放时间</title><nav>无关导航和菜单</nav><main><p>冬季园区下午五点结束入园。</p><script>some sensitive script</script></main>'})})
  const page=await service.pageEvidence('https://www.example.com/day','结束入园')
  assert.equal(page.title,'开放时间')
  assert.equal(page.excerpt,'冬季园区下午五点结束入园。')
})

test('公开图片只接收 PNG、JPEG、RIFF WebP，并限制实际字节数',async()=>{
  const url='https://cdn.example.com/image'
  const response=(body,headers={})=>Object.assign(Readable.from(body),{statusCode:200,headers})
  const png=Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001','hex')
  const jpeg=Buffer.from('ffd8ffe0','hex')
  const webp=Buffer.from('524946460c0000005745425056503820','hex')
  for (const [kind,bytes] of [['png',png],['jpeg',jpeg],['webp',webp]]) {
    const data=await readPublicImage(url,bytes.length,async(link,signal,accept)=>{
      assert.equal(link.href,url)
      assert.match(accept,/image\/webp/)
      return response([bytes.subarray(0,2),bytes.subarray(2)])
    })
    assert.equal(data,'data:image/'+kind+';base64,'+bytes.toString('base64'))
  }
  for (const bytes of [Buffer.from('GIF89a'),Buffer.from('FAKE0000WEBPVP8 '),png.subarray(0,8)]) {
    const stream=response([bytes],{'content-type':'image/webp'})
    await assert.rejects(readPublicImage(url,256,async()=>stream),/PNG、JPEG 或 WebP/)
    assert.ok(stream.destroyed)
  }
  const declared=response([],{'content-length':'1024'})
  await assert.rejects(readPublicImage(url,10,async()=>declared),/大小/)
  assert.ok(declared.destroyed)
  const chunked=response([jpeg,Buffer.alloc(7)])
  await assert.rejects(readPublicImage(url,10,async()=>chunked),/大小/)
  assert.ok(chunked.destroyed)
})

test('图片逐跳复核公开地址，允许相对跳转并终止重定向循环',async()=>{
  const source='https://cdn.example.com/item'
  const redirect=location=>Object.assign(Readable.from([]),{statusCode:302,headers:{location}})
  const forbidden=redirect('http://127.0.0.1/not-public')
  let calls=0
  await assert.rejects(readPublicImage(source,100,async()=>{calls++;return forbidden}),/地址不可读取/)
  assert.equal(calls,1)
  assert.ok(forbidden.destroyed)
  const visited=[]
  const jpeg=Buffer.from('ffd8ffee','hex')
  assert.equal(await readPublicImage(source,100,async url=>{
    visited.push(url.href)
    return visited.length===1 ? redirect('/asset') : Object.assign(Readable.from([jpeg]),{statusCode:200,headers:{}})
  }),'data:image/jpeg;base64,'+jpeg.toString('base64'))
  assert.deepEqual(visited,[source,'https://cdn.example.com/asset'])
  const streams=[]
  await assert.rejects(readPublicImage(source,100,async()=>{
    const stream=redirect(source)
    streams.push(stream)
    return stream
  }),/跳转过多/)
  assert.equal(streams.length,4)
  assert.ok(streams.every(stream=>stream.destroyed))
})
