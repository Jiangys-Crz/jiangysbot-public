import assert from 'node:assert/strict'
import test from 'node:test'
import {discoverGithubProjects} from '../src/github-discovery.js'

const now = Date.parse('2026-06-16T12:00:00Z')
const repo = {full_name:'example/demo',html_url:'https://elsewhere.invalid/',
  language:'Python',description:'A test &amp; example.',created_at:'2026-06-15T13:00:00Z',stargazers_count:37,topics:['machine-learning']}
const article = (name,language,metric,description='An &amp; B') => `<article class="Box-row">
 <a href="/login?return_to=x">Star</a><h2 class="h3"><a data-test="x" href="/${name}">heading</a></h2>
 <p class="col-9">${description}</p><span itemprop="programmingLanguage">${language}</span>
 <a href="/${name}/stargazers">71,000</a>
 <span class="d-inline-block float-sm-right"><svg><path d="m0 0"/></svg> ${metric} </span></article>`
const ok = body => new Response(typeof body === 'string' ? body : JSON.stringify(body))
const sequence = (...responses) => {
  const urls = []
  return {urls, async fetchImpl(url,options) {
    urls.push(new URL(url))
    assert.equal(options.redirect,'error')
    assert.equal('Authorization' in options.headers,false)
    assert.ok(responses.length,'unexpected request')
    const next = responses.shift()
    if (next instanceof Error) throw next
    return next
  }}
}

test('按官方榜单顺序验证仓库路径、语言和时间段，星数缺失时不套用累计 stars',async()=>{
  for (const [period,label,unit] of [['daily','today','今日'],['weekly','this week','本周'],['monthly','this month','本月']]) {
    const html = article('example/one','Python','1,234 stars '+label)
      + article('EXAMPLE/One','Python','99 stars '+label)
      + article('example/two','Python','15 stars last year','30 stars '+label)
      + article('example/three','Go','7 stars '+label)
      + article('../forged','Python','11 stars '+label)
      + article('user/repo/forks','Python','100 stars '+label)
    const mock = sequence(ok(html))
    const rows = await discoverGithubProjects({period,language:'py',fetchImpl:mock.fetchImpl})
    assert.equal(mock.urls.length,1)
    assert.equal(mock.urls[0].href,'https://github.com/trending/python?since='+period)
    assert.deepEqual(rows.map(r=>r.title),['example/one','example/two'])
    assert.equal(rows[0].url,'https://github.com/example/one')
    assert.equal(rows[0].method,'trending')
    assert.equal(rows[0].starsGained,1234)
    assert.equal(rows[0].snippet,'An & B · Python · '+unit+'新增 1234 stars')
    assert.equal(rows[1].starsGained,undefined)
    assert.doesNotMatch(rows[1].snippet,/71000|新增/u)
  }
})

test('官方榜单无有效结果或暂不可用时，备用查询只接受窗口内正星公开仓库，标注累计 stars',async()=>{
  for (const response of [ok('<html>No trending repositories</html>'),new Response(null,{status:503})]) {
    const mock = sequence(response,ok({items:[{...repo,created_at:'2020-01-01T00:00:00Z'}, {...repo,private:true},
      {...repo,language:'Java'}, {...repo,stargazers_count:0}, repo, {...repo,full_name:'Example/Demo'}]}))
    const rows=await discoverGithubProjects({period:'daily',language:'Python',limit:8,now,fetchImpl:mock.fetchImpl})
    assert.equal(rows.length,1)
    assert.equal(rows[0].url,'https://github.com/example/demo')
    assert.equal(rows[0].method,'recent-search')
    assert.equal(rows[0].starsGained,undefined)
    assert.equal(rows[0].stars,37)
    assert.match(rows[0].snippet,/累计 37 stars/u)
    assert.doesNotMatch(rows[0].source,/Trending/u)
    assert.match(rows[0].source,/近24小时新建/u)
    const api=mock.urls[1]
    assert.equal(api.origin,'https://api.github.com')
    assert.equal(api.searchParams.get('page'),'1')
    assert.match(api.searchParams.get('q'),/created:2026-06-15T12:00:00Z\.\.2026-06-16T12:00:00Z/u)
    assert.match(api.searchParams.get('q'),/language:"Python"/u)
  }
})

test('主题搜索直接限定 topic 与公开时间窗口，空主题结果不混入不相关项目',async()=>{
  const mock=sequence(ok({items:[{...repo,topics:['games']},repo]}))
  const results=await discoverGithubProjects({period:'monthly',topic:'machine-learning',language:'Python',now,fetchImpl:mock.fetchImpl})
  assert.equal(mock.urls.length,1)
  assert.equal(mock.urls[0].origin,'https://api.github.com')
  const query=mock.urls[0].searchParams.get('q')
  assert.match(query,/topic:machine-learning/u)
  assert.match(query,/created:2026-05-17T12:00:00Z/u)
  assert.equal(results[0].method,'topic-search')
  assert.match(results[0].source,/主题 machine-learning，近30天新建/u)
  const empty=sequence(ok({items:[]}))
  assert.deepEqual(await discoverGithubProjects({topic:'machine-learning',fetchImpl:empty.fetchImpl}),[])
  assert.equal(empty.urls.length,1)
})

test('拒绝注入查询条件、无效榜期；无结果和上游失败分别返回',async()=>{
  const never=sequence()
  for (const options of [{period:'yearly'},{topic:'llm OR private:true'},{topic:'../llm'},{language:'Python repo:a/b'},{language:'../../admin'}]) {
    await assert.rejects(discoverGithubProjects({...options,fetchImpl:never.fetchImpl}))
  }
  assert.equal(never.urls.length,0)
  const empty=sequence(ok(''),ok({items:[]}))
  assert.deepEqual(await discoverGithubProjects({fetchImpl:empty.fetchImpl}),[])
  const failed=sequence(new Error('network detail'),new Response(null,{status:403}))
  await assert.rejects(discoverGithubProjects({fetchImpl:failed.fetchImpl}),{message:'GitHub 榜单和备用搜索暂时无法取得。'})
  assert.equal(failed.urls.length,2)
})
