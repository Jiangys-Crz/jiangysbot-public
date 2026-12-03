import test from 'node:test'
import assert from 'node:assert/strict'
import {Readable} from 'node:stream'
import {readPublicPage,publicAddress,publicPageUrl} from '../src/public-page.js'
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
