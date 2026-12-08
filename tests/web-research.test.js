import assert from 'node:assert/strict'
import test from 'node:test'
import { WebResearchService, sameVpContestTitle, vpContestUrlKey } from '../src/web-research.js'

test('从用户报告的链接补全双站赛事身份，只读取固定目录，离线可保留原链接',async()=>{
  const service = new WebResearchService({value:{}})
  const gym = {title:'The 2024 ICPC Asia Chengdu Regional Contest',url:'https://codeforces.com/gym/100001',platform:'codeforces',durationSeconds:18000}
  const qoj = {title:'2024 ICPC 成都',url:'https://qoj.ac/contest/999',platform:'qoj',durationSeconds:18000}
  const loads = []
  service.loadCatalog = async name => {
    loads.push(name)
    service.catalogCache.set(name,{items:name==='qoj'?[qoj]:[gym],expiresAt:Date.now()+1000})
  }
  const foreign = 'https://other.org/contest/123'
  assert.equal((await service.resolveVPContestURLs([foreign])).size,0)
  assert.deepEqual(loads,[])
  const mirror = 'https://contest.ucup.ac/contest/999'
  const result = await service.resolveVPContestURLs([mirror,mirror,foreign])
  assert.deepEqual(loads,['gym','qoj'])
  assert.deepEqual(new Set(result.get(mirror).aliasUrls),new Set([qoj.url,gym.url]))
  assert.equal(result.size,1)
  await service.resolveVPContestURLs([gym.url])
  assert.equal(loads.length,2)
  service.loadCatalog = async () => {throw Error('offline')}
  assert.equal((await service.resolveVPContestURLs(['https://qoj.ac/contest/88'])).size,0)
})

test('Brave search sends only its own credential and returns bounded public links', async () => {
  const config = { value: { webResearch: { braveApiKey: 'saved-key' }, qq: { appSecret: 'never-send' } } }
  const service = new WebResearchService(config, {
    env: { JIANGYSBOT_BRAVE_SEARCH_API_KEY: 'env-key' },
    fetchImpl: async (request, options) => {
      const url = new URL(request)
      assert.equal(url.origin + url.pathname, 'https://api.search.brave.com/res/v1/web/search')
      assert.equal(url.searchParams.get('q'), '算法 & C++')
      assert.equal(url.searchParams.get('text_decorations'), 'false')
      assert.equal(url.searchParams.get('safesearch'), 'strict')
      assert.deepEqual(options.headers, { Accept: 'application/json', 'X-Subscription-Token': 'env-key' })
      assert.equal(options.redirect, 'error')
      assert.ok(options.signal instanceof AbortSignal)
      return Response.json({ web: { results: [
        { title: '<strong>算法</strong>&nbsp;文档', url: 'https://example.org/algorithm#old', description: '&lt;b&gt;已更新&lt;/b&gt; &amp; 更多' },
        { title: '重复', url: 'https://example.org/algorithm' },
        { title: '内网', url: 'http://127.0.0.1/' },
        { title: '内网', url: 'http://server.internal/' },
        { title: '凭据', url: 'https://user:password@example.org/' },
        { title: '脚本', url: 'javascript:alert(1)' },
        { title: '题'.repeat(200), url: 'https://example.org/problems', description: '解'.repeat(400) },
        { title: '超过数量', url: 'https://example.org/extra' },
      ] } })
    },
  })
  assert.deepEqual(await service.search('算法 & C++', { limit: 2 }), [
    { title: '算法 文档', url: 'https://example.org/algorithm', snippet: '已更新 & 更多' },
    { title: '题'.repeat(140), url: 'https://example.org/problems', snippet: '解'.repeat(320) },
  ])
})

test('Brave search gives clear failures without provider secrets or content', async () => {
  const config = { value: { webResearch: { braveApiKey: '' } } }
  let called = 0
  const service = new WebResearchService(config, {
    env: {}, fetchImpl: async () => { called++; return new Response('sensitive upstream body', { status: 403 }) },
  })
  await assert.rejects(service.search(''), /关键词/)
  await assert.rejects(service.search('x'.repeat(301)), /300/)
  assert.equal(called, 0)
  await assert.rejects(service.search('动态规划'), error => /必应网页搜索请求失败/.test(error.message) && !/sensitive/.test(error.message))
  config.value.webResearch.braveApiKey = 'local-test-key'
  await assert.rejects(service.search('动态规划'), (error) => /鉴权失败/.test(error.message) && !/sensitive|local-test-key/.test(error.message))
  assert.equal(called, 7) // Brave plus the public providers, with no credentials copied between them.
})

test('免密钥网页检索使用公开搜索源，保留相关的公开原文链接', async () => {
  const service = new WebResearchService({ value: { qq: { appSecret: 'never-send' } } }, {
    env: {}, fetchImpl: async (request, options) => {
      const url = new URL(request)
      assert.equal(url.origin + url.pathname, 'https://cn.bing.com/search')
      assert.equal(url.searchParams.get('q'), 'ICPC 竞赛')
      assert.equal(url.searchParams.get('format'), 'rss')
      assert.deepEqual(options.headers, { Accept: 'application/rss+xml, application/xml, text/xml' })
      assert.equal(options.redirect, 'error')
      return new Response('<rss version="2.0"><channel>' + [
        ['示例', 'https://unrelated.example.org', '热门搜索'],
        ['ICPC', 'http://127.0.0.1/', '不能展示'],
        ['ICPC 网站', 'https://icpc.global/', '团队'],
        ['ICPC &amp; 竞赛', 'https://pku.edu.cn/?a=1&amp;b=2', '<![CDATA[<b>区域赛</b>]]>'],
        ['重复 ICPC', 'https://icpc.global/#details', '竞赛'],
      ].map(([title, link, description]) => '<item><title>' + title + '</title><link>' + link + '</link><description>' + description + '</description></item>').join('') + '</channel></rss>')
    },
  })
  assert.deepEqual(await service.search('ICPC 竞赛', { limit: 1 }), [
    { title: 'ICPC & 竞赛', url: 'https://pku.edu.cn/?a=1&b=2', snippet: '区域赛' },
  ])
})

test('公开网页检索区分无结果和不可用的来源', async () => {
  let body = '<rss><channel><item><title>体育</title><link>https://sports.example.org/</link></item></channel></rss>'
  const service = new WebResearchService({ value: {} }, { env: {}, fetchImpl: async () => new Response(body) })
  assert.deepEqual(await service.search('推荐算法'), [])
  body = '<html>暂时需要验证</html>'
  await assert.rejects(service.search('推荐算法'), /必应网页搜索返回的数据无法读取/)
})

test('公开检索遇到中文多词查询被泛化时按主题重查并保留原查询约束', async () => {
  const queries = []
  const service = new WebResearchService({ value: {} }, { env: {}, fetchImpl: async url => {
    const query = new URL(url).searchParams.get('q')
    queries.push(query)
    const [title, link] = query === '中国大学生程序设计竞赛' ? ['中国大学生程序设计竞赛 官网', 'https://ccpc.io/'] : ['中国门户', 'https://www.gov.cn/']
    return new Response('<rss><channel><item><title>' + title + '</title><link>' + link + '</link></item></channel></rss>')
  } })
  assert.deepEqual((await service.search('中国大学生程序设计竞赛 区域赛')).map(item => item.url), ['https://ccpc.io/'])
  assert.deepEqual(queries.slice(0,2), ['中国大学生程序设计竞赛 区域赛', '中国大学生程序设计竞赛'])
  assert.ok(queries.slice(2).every(query=>query==='中国大学生程序设计竞赛 区域赛'))
})

const MAY_1 = Date.UTC(2026, 4, 1)
const codeforcesContest = (id, name, age, phase = 'FINISHED') => ({ id, name, startTimeSeconds: MAY_1 / 1000 - age, durationSeconds: 7200, phase })

test('VP discovery uses only completed official rounds and honors filters and exclusions', async () => {
  let calls = 0
  const service = new WebResearchService({ value: {} }, {
    now: () => MAY_1,
    fetchImpl: async (request, options) => {
      if (String(request).startsWith('https://codeforces.com/contest/')) return new Response(null,{status:403})
      calls++
      assert.equal(String(request), 'https://codeforces.com/api/contest.list?gym=false')
      assert.deepEqual(options.headers, { Accept: 'application/json' })
      return Response.json({ status: 'OK', result: [
        codeforcesContest(19, 'Codeforces Round 18 (Div. 3)', 8000),
        codeforcesContest(20, 'Educational Codeforces Round 192 (Rated for Div. 2)', 10000),
        codeforcesContest(21, 'Codeforces Round 19 (Div. 2)', 9000),
        codeforcesContest(22, 'Codeforces Round 20 (Div. 2)', 1000),
        codeforcesContest(23, 'Codeforces Round 21 (Div. 2)', 20000, 'BEFORE'),
        codeforcesContest(24, 'Closed invitational (Div. 2)', 12000),
      ] })
    },
  })
  const [all, filtered] = await Promise.all([
    service.discoverContests('CF'),
    service.discoverContests('Codeforces Div. 2', { limit: 1, excludeUrls: ['https://codeforces.com/contest/21/virtual'] }),
  ])
  assert.equal(calls, 1)
  assert.deepEqual(all.map(({ url }) => url), [19, 21, 20].map((id) => `https://codeforces.com/contest/${id}`))
  assert.deepEqual(filtered, [{
    title: 'Educational Codeforces Round 192 (Rated for Div. 2)',
    url: 'https://codeforces.com/contest/20', virtualUrl: '',
    startedAt: new Date(MAY_1 - 10_000_000).toISOString(), durationSeconds: 7200,
    platform: 'codeforces', mode: 'virtual',
  }])
  assert.deepEqual(await service.discoverContests('AtCoder'), [])
  assert.equal(calls, 1)
})

test('VP discovery retries a failed real source without replacing it with fallback candidates', async () => {
  let calls = 0
  const service = new WebResearchService({ value: {} }, {
    now: () => MAY_1, fetchImpl: async () => {
      calls++
      if (calls === 1) throw new Error('internal network details')
      return Response.json({ status: 'OK', result: [] })
    },
  })
  await assert.rejects(service.discoverContests('CF'), (error) => /失败或超时/.test(error.message) && !/internal/.test(error.message))
  assert.deepEqual(await service.discoverContests('CF'), [])
  assert.equal(calls, 2)
})

const DECEMBER = Date.UTC(2026, 11, 1, 13, 30)

test('recent headlines queries Brave News with freshness and keeps publishers without inventing publication timestamps', async () => {
  const service = new WebResearchService({ value: { webResearch: { braveApiKey: 'news-key' }, qq: { appSecret: 'never-send' } } }, {
    now: () => DECEMBER, env: {}, fetchImpl: async (request, options) => {
      const url = new URL(request)
      assert.equal(url.origin + url.pathname, 'https://api.search.brave.com/res/v1/news/search')
      assert.equal(url.searchParams.get('q'), '科技')
      assert.equal(url.searchParams.get('freshness'), 'pw')
      assert.equal(url.searchParams.get('search_lang'), 'zh-hans')
      assert.deepEqual(options.headers, { Accept: 'application/json', 'X-Subscription-Token': 'news-key' })
      return Response.json({ results: [
        { title: '过期新闻', url: 'https://news.example.org/old', page_age: '2026-11-20T08:00:00Z' },
        { title: '新报道', url: 'https://news.example.org/recent', description: '<strong>摘要</strong>', page_age: '2026-11-30T08:00:00Z', profile: { long_name: '示例新闻社' } },
        { title: '最新消息', url: 'https://news.example.org/breaking', description: '实时新闻' },
      ] })
    },
  })
  assert.deepEqual(await service.recentHeadlines({ query: '科技', limit: 2 }), [
    { title: '新报道', url: 'https://news.example.org/recent', snippet: '摘要', source: '示例新闻社' },
    { title: '最新消息', url: 'https://news.example.org/breaking', snippet: '实时新闻', source: 'news.example.org' },
  ])
})

function rssResponse(items) {
  const entries = items.map(({ title, url, date, description = '简要消息' }) =>
    `<item><title><![CDATA[${title}]]></title><link>${url}</link><description>${description}</description><pubDate>${date}</pubDate></item>`)
  return new Response(`<rss version="2.0"><channel>${entries.join('')}</channel></rss>`)
}

test('recent headlines uses current first-party Chinese headlines without a key and skips stale or invalid entries', async () => {
  const service = new WebResearchService({ value: {} }, {
    now: () => DECEMBER, env: {}, fetchImpl: async (request, options) => {
      assert.equal(String(request), 'https://www.chinanews.com.cn/rss/importnews.xml')
      assert.deepEqual(options.headers, { Accept: 'application/rss+xml, application/xml, text/xml' })
      return rssResponse([
        { title: '历史报道', url: 'https://www.chinanews.com.cn/old', date: 'Wed, 11 Nov 2026 20:00:00 +0800' },
        { title: '其他站点', url: 'https://www.example.org/latest', date: 'Tue, 1 Dec 2026 21:00:00 +0800' },
        { title: '误标未来', url: 'https://www.chinanews.com.cn/future', date: 'Tue, 1 Dec 2026 22:00:00 +0800' },
        { title: '缺少时间', url: 'https://www.chinanews.com.cn/no-date', date: '' },
        { title: '稍早消息', url: 'https://www.chinanews.com.cn/earlier', date: 'Tue, 1 Dec 2026 20:20:00 +0800' },
        { title: '最新消息', url: 'https://www.chinanews.com.cn/recent', date: 'Tue, 1 Dec 2026 21:00:00 +0800' },
      ])
    },
  })
  assert.deepEqual(await service.recentHeadlines({ limit: 1 }), [
    { title: '最新消息', url: 'https://www.chinanews.com.cn/recent', snippet: '简要消息', source: '中国新闻网', publishedAt: '2026-12-01T13:00:00.000Z' },
  ])
})

test('recent headlines falls back to the matching official channel when Brave News is unavailable', async () => {
  const requests = []
  const service = new WebResearchService({ value: { webResearch: { braveApiKey: 'news-key' } } }, {
    now: () => DECEMBER, env: {}, fetchImpl: async (request) => {
      requests.push(String(request))
      if (new URL(request).hostname === 'api.search.brave.com') return new Response(null, { status: 400 })
      assert.equal(String(request), 'https://www.chinanews.com.cn/rss/world.xml')
      return rssResponse([{ title: '某国新消息', url: 'https://www.chinanews.com.cn/world/latest', date: 'Tue, 1 Dec 2026 21:00:00 +0800' }])
    },
  })
  assert.equal((await service.recentHeadlines({ query: '国际新闻' }))[0].title, '某国新消息')
  assert.equal(requests.length, 2)
})

test('recent headlines returns no stale or unrelated placeholders when both source feeds are readable', async () => {
  const requests = []
  const service = new WebResearchService({ value: {} }, {
    now: () => DECEMBER, env: {}, fetchImpl: async (request) => {
      requests.push(new URL(request).pathname)
      return rssResponse([{ title: '其他话题', url: 'https://www.chinanews.com.cn/latest', date: 'Tue, 1 Dec 2026 21:00:00 +0800' }])
    },
  })
  assert.deepEqual(await service.recentHeadlines({ query: '量子研究' }), [])
  assert.deepEqual(requests, ['/rss/importnews.xml', '/rss/scroll-news.xml'])
})

test('regional VP discovery isolates ICPC regionals and CCPC from preliminary and regular rounds', async () => {
  let calls = 0
  const service = new WebResearchService({ value: {} }, {
    now: () => MAY_1, fetchImpl: async request => {
      assert.equal(String(request), 'https://codeforces.com/api/contest.list?gym=true')
      calls++
      return Response.json({ status: 'OK', result: [
        codeforcesContest(106799, 'The 2026 ICPC Asia Chengdu Regional Contest', 9000),
        codeforcesContest(102055, 'China Collegiate Programming Contest Final', 9900),
        codeforcesContest(77, 'ICPC Asia Regional Online Preliminary Contest', 8700),
        codeforcesContest(78, 'ICPC Shenyang Regional Warm-up', 8400),
        {...codeforcesContest(105222, 'The 2024 Sichuan Provincial Collegiate Programming Contest', 19600), durationSeconds:18000},
        {...codeforcesContest(105930, 'The 15th Shandong CCPC Provincial Collegiate Programming Contest', 19700), durationSeconds:18000},
        {...codeforcesContest(99, 'Online CCPC Provincial Collegiate Programming Contest',19750), durationSeconds:18000},
        codeforcesContest(79, 'CCPC Finals', 2000, 'CODING'),
        { ...codeforcesContest(80, 'ICPC Iceland Regional Contest', 9900), startTimeSeconds: undefined },
      ] })
    },
  })
  const contests = await service.discoverContests('ICPC区域赛或者CCPC')
  assert.deepEqual(contests.map(item => item.family), ['ICPC', 'CCPC', 'ICPC'])
  assert.equal(contests[0].virtualUrl, '')
  assert.deepEqual((await service.discoverContests('ICPC Chengdu', { excludeUrls: [contests[0].url + '/virtual'] })), [])
  assert.equal((await service.discoverContests('CCPC'))[0].url, 'https://codeforces.com/gym/102055')
  const preferred = await service.discoverContests('省赛',{families:['PROVINCIAL'], durationMinutes:300, preferredUrls:['https://codeforces.com/gym/105222/virtual']})
  assert.deepEqual(preferred.map(c => c.url), ['https://codeforces.com/gym/105222','https://codeforces.com/gym/105930'])
  assert.equal((await service.discoverContests('省赛',{families:['PROVINCIAL'], durationMinutes:120})).length, 0)
  assert.equal(calls, 1)
})

test('practice discovery filters real problem records by source, rating, topic and previous links', async () => {
  let calls = 0
  const sample = { type: 'PROGRAMMING', name: 'Elimination of Players', index: 'G', rating: 2100, contestId: 2276, tags: ['dp', 'math'] }
  const service = new WebResearchService({ value: {} }, {
    fetchImpl: async request => {
      calls++
      assert.equal(String(request), 'https://codeforces.com/api/problemset.problems')
      return Response.json({ status: 'OK', result: { problems: [
        sample, { ...sample, index: 'A', rating: 800 }, { ...sample, index: 'B1', tags: ['math'] },
        { ...sample, index: 'C', tags: ['dp', '*special'] }, { ...sample, index: 'D', type: 'QUESTION' },
        { ...sample, index: '../' }, { ...sample, index: 'E', rating: null },
      ] } })
    },
  })
  const results = await service.discoverProblems({ tags: ['DP'], minRating: 1400, maxRating: 2200, seed: '2026-12-03' })
  assert.deepEqual(results, [{ title: sample.name, url: 'https://codeforces.com/problemset/problem/2276/G', rating: 2100, tags: ['dp', 'math'] }])
  assert.deepEqual(await service.discoverProblems({ tags: ['dp'], minRating: 1400, excludeUrls: [results[0].url] }), [])
  assert.equal((await service.discoverProblems({ limit: 30 })).length, 3)
  assert.equal(calls, 1)
})

test('付费源失效时免密钥来源使用原始页面地址，屏蔽搜索广告和跟踪跳转',async()=>{
  const service = new WebResearchService({value:{webResearch:{braveApiKey:'fixture-secret'}}},{env:{},fetchImpl:async(request,{headers})=>{
    const url = new URL(request)
    if (url.hostname === 'api.search.brave.com') return new Response(null,{status:429})
    assert.equal(headers['X-Subscription-Token'],undefined)
    if (url.hostname !== 'www.so.com') return new Response(null,{status:503})
    return new Response('<li class="res-list"><h3 class="res-title"><a href="https://www.so.com/link?m=test" data-mdurl="https://www.panda.org.cn/times">大熊猫开放时间</a></h3><p class="res-desc">熊猫基地开放时间</p></li><li class="res-list"><h3 class="res-title"><a href="https://www.so.com/link?test">点击广告</a></h3></li>')
  }})
  const rows = await service.search('大熊猫 开放时间')
  assert.deepEqual(rows.map(r=>r.url),['https://www.panda.org.cn/times'])
})

test('通过发布方目录找到用户指定的文档，验证目标标题并排除第三方包和其他标准', async () => {
  const indexUrl = 'https://specs.acme.org/'
  const target = 'https://vector.specs.acme.org/'
  const directory = '<a href="https://another.example.org/vector">Vector</a><a href="' + target + '">Vector</a>'
  const reads = []
  let destinationTitle = 'Vector Standard'
  const service = new WebResearchService({value:{}}, {
    env:{},fetchImpl:async ()=>rssResponse([
      {title:'HTML Standard — ACME',url:'https://html.acme.org/',description:'ACME standards'},
      {title:'Standards — ACME',url:indexUrl,description:'Official standards'},
      {title:'acme-vector polyfill',url:'https://packages.example.org/vector',description:'Standard compatibility'},
    ]),
    readPage:async (url, options)=>{
      reads.push(url)
      if (url===indexUrl) return {url,html:directory}
      if (url===target) {
        assert.ok(options.maxBytes <= 32768)
        return {url,html:'<title>' + destinationTitle + '</title>'}
      }
      return {url,html:'<title>HTML Standard</title>'}
    },
  })
  const verified = await service.search('ACME Vector Standard')
  assert.deepEqual(verified,[{title:'Vector Standard',url:target,snippet:''}])
  assert.ok(!reads.some(url=>url.includes('another.example.org')))
  destinationTitle='Unrelated'
  const related = await service.search('ACME Vector Standard')
  assert.ok(related.length)
  assert.ok(related.every(row=>row.matchNote))
})

test('仅检索到第三方站点时缩小搜索范围，通过目录中明确列出的链接区分只读到目录或已核实正文', async () => {
  const directory = 'https://guide.aurora.org/'
  const target = 'https://guide.aurora.org/vector'
  const searches = []
  const service = new WebResearchService({value:{}}, {
    env:{},fetchImpl:async url=>{
      const query = new URL(url).searchParams.get('q')
      searches.push(query)
      if (query === 'AURORA standard') return rssResponse([{title:'Standards — AURORA',url:directory}])
      return rssResponse([{title:'AURORA Vector Standard Polyfill',url:'https://packages.example.org/vector'}])
    },
    readPage:async url=>{
      if (url === directory) return {url,html:'<a href="/vector">Vector</a>'}
      throw Error('Slow document')
    },
  })
  const rows = await service.search('AURORA Vector Standard')
  assert.deepEqual(rows.map(row=>row.url),[target])
  assert.match(rows[0].snippet,/目录.*暂未读取/)
  assert.ok(searches.includes('AURORA standard'))
})

const gymApi = 'https://codeforces.com/api/contest.list?gym=true'
const qojIndex = 'https://qoj.ac/contests?tab=icpc'
const mirrorIndex = 'https://contest.ucup.ac/contests?tab=icpc'
const chengdu = 'The 2024 ICPC Asia Chengdu Regional Contest'
function qojRow(id, title, {alternate, duration = '5 hours', difficulty = '?', start = '-'} = {}) {
  const alias = alternate ? `<br><a href="/contest/${id}?v=1">${alternate}</a>` : ''
  return `<tr><td><a href="/contest/${id}">${title}</a>${alias}</td><td>${start}</td><td>${duration}</td><td>${difficulty}</td></tr>`
}
function qojIndexHtml(rows) {
  return `<h4>Current or upcoming contests</h4><table>${qojRow(700, 'The 2026 ICPC Asia Future Regional Contest')}</table>
    <h4>Ended contests</h4><table><thead><tr><th>Name</th><th>Start time</th><th>Duration</th><th>Difficulty</th></tr></thead><tbody>${rows.join('')}</tbody></table>`
}
const archiveRows = [
  qojRow(85, 'The 3rd Universal Cup. Stage 9: Chengdu', {alternate:chengdu,difficulty:'★★★★☆'}),
  qojRow(86, 'The 2024 ICPC Asia Shenyang Regional Contest'),
  qojRow(87, 'The 2025 ICPC Asia Chengdu Regional Contest', {duration:'4 hours 30 minutes'}),
  qojRow(88, 'The 2024 ICPC Asia Suzhou Regional Preliminary Contest'),
  qojRow(89, 'The 2024 ICPC Asia Kunming Regional Contest', {start:'<time datetime="2030-11-20T12:00:00+08:00">future</time>'}),
]
function qojDetails(id) {
  return `<a href="/contest/${id}/problem/1">Problem A</a><a href="/contest/${id}/problem/1">A</a>
    <a href="/contest/${id}/problem/2">Problem B</a><a href="/contest/700/problem/3">unrelated</a>
    <a href="https://example.org/download.php?type=attachments&amp;id=${id}&amp;r=0">Tutorial</a>
    <a href="/download.php?type=attachments&amp;id=999&amp;r=1">Tutorial</a>
    <a href="/download.php?type=attachments&amp;id=${id}&amp;r=2">Tutorial (zh)</a>`
}

test('generic VP discovery merges both providers, ranks material for review and excludes across site, language and title version', async () => {
  const seen = new Map()
  const fakeGym = (id,name,difficulty) => ({...codeforcesContest(id,name,30000+id),durationSeconds:18000,difficulty})
  const service = new WebResearchService({value:{}}, {now:()=>MAY_1, fetchImpl:async url => {
    seen.set(url, (seen.get(url)||0)+1)
    if (url === gymApi) return Response.json({status:'OK',result:[
      fakeGym(110, 'The 2025 ICPC Asia Beijing Regional Contest',5),
      fakeGym(111, chengdu + ' (The 3rd Universal Cup. Stage 9: Chengdu)',2),
    ]})
    if (url === qojIndex) return new Response(qojIndexHtml(archiveRows))
    if (url === 'https://qoj.ac/contest/85') return new Response(qojDetails(85))
    return new Response(null,{status:404})
  }})
  const items = await service.discoverContests('',{durationMinutes:300})
  assert.equal(items.length, 3)
  assert.equal(items[0].url, 'https://codeforces.com/gym/111')
  assert.deepEqual(items[0].platforms,['codeforces','qoj'])
  assert.equal(items[0].cfGymDifficulty,2)
  assert.equal(items[0].qojDifficulty,4.5)
  assert.equal(items[0].problemCount,2)
  assert.equal(items[0].editorialUrl, 'https://qoj.ac/download.php?type=attachments&id=85&r=2')
  assert.equal(items[0].virtualUrl,'')
  assert.ok(items[0].aliases.includes('The 3rd Universal Cup. Stage 9: Chengdu'))
  assert.ok(items.some(row => row.platform === 'qoj'))
  for (const exclusion of [
    {excludeUrls:['https://qoj.ac/contest/85?v=1']},
    {excludeUrls:['https://contest.ucup.ac/contest/85']},
    {excludeUrls:['https://codeforces.com/gym/111/virtual']},
    {excludeTitles:['2024 ICPC 成都站']},
    {excludeTitles:['The 3rd Universal Cup. Stage 9: Chengdu']},
  ]) {
    const rows = await service.discoverContests('ICPC',exclusion)
    assert.ok(rows.every(item=>item.url!==items[0].url && item.url!=='https://qoj.ac/contest/85'))
    assert.ok(rows.some(item=>item.title.includes('2025 ICPC Asia Chengdu')))
    assert.ok(rows.some(item=>item.title.includes('Shenyang')))
  }
  const preferred=await service.discoverContests('',{preferredUrls:['https://qoj.ac/contest/86']})
  assert.equal(preferred[0].url,'https://qoj.ac/contest/86')
  assert.equal(seen.get(gymApi),1)
  assert.equal(seen.get(qojIndex),1)
  assert.equal(seen.get('https://qoj.ac/contest/85'),1)
})

test('explicit QOJ uses its public official mirror after an unavailable index and retains the observed archive host', async () => {
  const requests = []
  const service = new WebResearchService({value:{}}, {now:()=>MAY_1,fetchImpl:async (url,{headers})=>{
    requests.push(url)
    assert.equal(headers['Accept-Language'],'en')
    if (url===qojIndex) return new Response('<html>Verification</html>')
    if (url===mirrorIndex) return new Response(qojIndexHtml(archiveRows))
    return new Response(qojDetails(85))
  }})
  const rows = await service.discoverContests('2024 ICPC 成都站',{platform:'qoj'})
  assert.equal(rows.length,1)
  assert.equal(rows[0].url,'https://contest.ucup.ac/contest/85')
  assert.equal(rows[0].virtualUrl,'')
  assert.equal(rows[0].durationSeconds,18000)
  assert.equal(rows[0].startedAt,'')
  assert.equal(rows[0].cfGymDifficulty,undefined)
  assert.deepEqual(requests,[qojIndex,mirrorIndex,rows[0].url])
  assert.equal((await service.discoverContests('Div. 2',{platform:'qoj'})).length,0)
  const cf = new WebResearchService({value:{}}, {fetchImpl:async url=>{
    assert.equal(url,gymApi)
    return Response.json({status:'OK',result:[]})
  }})
  assert.deepEqual(await cf.discoverContests('',{platform:'codeforces'}),[])
})

test('catalogues fail independently; blocked upstream never yields invented matches', async () => {
  let cfAvailable = false
  const service = new WebResearchService({value:{}}, {fetchImpl:async url=>{
    if (cfAvailable && url===gymApi) return Response.json({status:'OK',result:[]})
    return new Response(null,{status:403})
  }})
  await assert.rejects(service.discoverContests(''),/Codeforces.*失败/)
  cfAvailable=true
  assert.deepEqual(await service.discoverContests(''),[])
})

test('completion identity distinguishes event type, year, division and host from similarly named entries', () => {
  for (const shorthand of ['2024 ICPC 成都站','2024 ICPC 成都','2024ICPC成都','2024 年国际大学生程序设计竞赛亚洲成都区域赛']) {
    assert.ok(sameVpContestTitle(shorthand,chengdu),shorthand)
  }
  assert.ok(sameVpContestTitle('2025 ICPC 西安站', "The 2025 ICPC Asia Xi’an Regional Contest"))
  for (const name of ['The 2025 ICPC Asia Chengdu Regional Contest','2024 CCPC 成都站','2024 ICPC 成都站热身赛',
    'The 2024 ICPC Asia Chengdu Regional Contest (Women)','The 2024 ICPC Asia Chengdu Regional Preliminary Contest',
    'The 2024 ICPC Asia Chengdu Regional Contest Division B','The 2024 ICPC Asia Chengdu Regional Online Contest']) {
    assert.equal(sameVpContestTitle('2024 ICPC 成都站', name),false)
  }
  assert.equal(vpContestUrlKey('https://qoj.ac/contest/5?v=1'),vpContestUrlKey('https://contest.ucup.ac/contest/5'))
  assert.equal(vpContestUrlKey('https://codeforces.com/gym/5/virtual'),vpContestUrlKey('https://codeforces.com/contestRegistration/5/virtual'))
  for (const bad of ['https://example.org/contest/5','https://qoj.ac/contest/5/problem/2','https://name@qoj.ac/contest/5']) assert.equal(vpContestUrlKey(bad),'')
})

test('CF-only prioritizes a documented review resource, preserves explicit preferences and only exposes observed registration URLs', async () => {
  const service = new WebResearchService({value:{}},{now:()=>MAY_1,fetchImpl:async url=>{
    if (url===gymApi) return Response.json({status:'OK',result:[
      {...codeforcesContest(115, 'The 2024 ICPC Asia Wuhan Regional Contest',10000),difficulty:5},
      {...codeforcesContest(116, 'The 2024 ICPC Asia Nanjing Regional Contest',20000),difficulty:2},
    ]})
    if (url==='https://codeforces.com/gym/116') return new Response(
      '<a href="/gym/116/attachments/download/8/tutorial.pdf">Tutorial (zh)</a>' +
      '<form action="/contestRegistration/117/virtual"></form><form action="/contestRegistration/116/virtual"></form>')
    assert.equal(url,'https://codeforces.com/gym/115')
    return new Response('<a href="https://example.org/gym/115/virtual">Virtual contest</a>')
  }})
  const opts = {platform:'codeforces',families:['ICPC']}
  const rows = await service.discoverContests('',opts)
  assert.equal(rows[0].url,'https://codeforces.com/gym/116')
  assert.equal(rows[0].virtualUrl,'https://codeforces.com/contestRegistration/116/virtual')
  assert.equal(rows[1].virtualUrl,'')
  assert.equal(rows[0].editorialUrl,'https://codeforces.com/gym/116/attachments/download/8/tutorial.pdf')
  assert.deepEqual((await service.discoverContests('',{...opts,excludeTitles:['2024ICPC南京']})).map(x=>x.url),[rows[1].url])
  assert.equal((await service.discoverContests('',{...opts,preferredUrls:[rows[1].url]}))[0].url,rows[1].url)
})

test('定时专题新闻从公开网页核对发布日期并附发布者原文', async () => {
  const service = new WebResearchService({value:{}}, {
    env:{}, now:()=>DECEMBER, fetchImpl:async()=>rssResponse([]),
    readPage:async url => {
      const date = url.endsWith('/old') ? '2025-01-01' : '2026-12-01T04:00:00Z'
      const title = url.endsWith('/second') ? '天文台发布观测指南' : '天文台开放报名'
      const metadata = url.endsWith('/unknown') ? '<meta property="article:modified_time" content="'+date+'">' :
        url.endsWith('/second') ? '<script type="application/ld+json">'+JSON.stringify({'@graph':[{'@type':'NewsArticle',datePublished:date}]})+'</script>' :
        '<meta content="'+date+'" property="article:published_time">'
      return {url,html:'<title>'+title+'</title>'+metadata+'<article><p>本周天文台开放报名，可查看观测安排。</p></article>'}
    },
  })
  const reads = []
  service.search = async query => {
    reads.push(query)
    return ['one.org/latest','two.org/second','three.org/old','four.org/unknown','five.org/reprint'].map(path=>({url:'https://'+path}))
  }
  const rows = await service.recentHeadlines({query:'天文台',searchWeb:true})
  assert.deepEqual(reads,['天文台'])
  assert.deepEqual(rows.map(row=>row.source),['one.org','two.org'],'不同媒体的原文都可入选，同名转载合并')
  assert.equal(rows[0].publishedAt,'2026-12-01T04:00:00.000Z')
  assert.match(rows[0].excerpt,/开放报名/)
  assert.ok(!rows.some(row=>/old|unknown/.test(row.url)))
})
