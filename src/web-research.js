import { createHash } from 'node:crypto'
import { publicPageUrl, readPublicPage } from './public-page.js'
import { discoverGithubProjects } from './github-discovery.js'
import { codeforcesPracticeDetails, mergeVpEntries, parseQojCatalog, qojOrigins, qojPracticeDetails, vpContestUrlKey, vpTitleMatcher } from './qoj-contests.js'
export { sameVpContestTitle, vpContestUrlKey } from './qoj-contests.js'

const BRAVE_SEARCH_URL = 'https://api.search.brave.com/res/v1/web/search'
const BING_SEARCH_FEED = 'https://cn.bing.com/search'
const BRAVE_NEWS_URL = 'https://api.search.brave.com/res/v1/news/search'
const CHINA_NEWS_RSS = 'https://www.chinanews.com.cn/rss'
const CHINA_NEWS_CHANNELS = new Map([
  ['国内', 'china'], ['国际', 'world'], ['世界', 'world'], ['财经', 'finance'], ['社会', 'society'],
  ['体育', 'sports'], ['文娱', 'culture'], ['教育', 'edu'], ['健康', 'jk'], ['生活', 'life'],
])
const CODEFORCES = 'https://codeforces.com'
const CODEFORCES_CATALOG = {
  rounds: 'contest.list?gym=false',
  gym: 'contest.list?gym=true',
  problems: 'problemset.problems',
}
const REQUEST_TIMEOUT_MS = 8_000
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024
const CATALOG_CACHE_MS = 10 * 60 * 1000
const RESULT_LIMIT = 5
const MAX_CONTEST_LIMIT = 30
const HEADLINE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const HEADLINE_CLOCK_SKEW_MS = 5 * 60 * 1000

const HTML_ENTITIES = { amp: '&', apos: "'", gt: '>', lt: '<', nbsp: ' ', quot: '"' }

function plainText(value, limit) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/&(?:#(\d+)|#x([\da-f]+)|([a-z]+));/gi, (match, decimal, hex, named) => {
    if (named) return Object.hasOwn(HTML_ENTITIES, named.toLowerCase()) ? HTML_ENTITIES[named.toLowerCase()] : match
    const code = Number.parseInt(decimal || hex, decimal ? 10 : 16)
    return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ' '
  }).replace(/<\/?(?:em|b|strong|i)\b[^>]*>/gi,'').replace(/<[^<>]*>/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim()
  return Array.from(text.slice(0, limit * 2)).slice(0, limit).join('')
}

function resultLimit(value, maximum) {
  return Number.isInteger(value) ? Math.min(Math.max(1, value), maximum) : RESULT_LIMIT
}

async function readResponse(response) {
  if (!response.body || Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) throw new Error('Invalid response')
  let size = 0
  const chunks = []
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > MAX_RESPONSE_BYTES) throw new Error('Invalid response')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

async function requestData(fetchImpl, url, provider, headers = {}, parse = JSON.parse, timeout = REQUEST_TIMEOUT_MS) {
  let response
  try {
    response = await fetchImpl(url, {
      headers: { Accept: 'application/json', ...headers },
      redirect: 'error', signal: AbortSignal.timeout(timeout),
    })
  } catch {
    throw new Error(`${provider}连接失败或超时。`)
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    if (response.status === 429) throw new Error(`${provider}请求过于频繁，请稍后再试。`)
    if (Object.hasOwn(headers, 'X-Subscription-Token') && [401, 403].includes(response.status)) throw new Error(`${provider}鉴权失败，请检查 Brave Search API Key 和订阅权限。`)
    throw new Error(`${provider}请求失败，请稍后再试。`)
  }
  try {
    return parse(await readResponse(response))
  } catch {
    throw new Error(`${provider}返回的数据无法读取。`)
  }
}

function normalizeSources(items, max, normalize) {
  const seen = new Set()
  const sources = []
  for (const item of Array.isArray(items) ? items : []) {
    const url = publicPageUrl(item?.url)
    const title = plainText(item?.title, 140)
    if (!url || !title || seen.has(url)) continue
    const source = normalize(item, { title, url, snippet: plainText(item.description, 320) })
    if (!source) continue
    seen.add(url)
    sources.push(source)
    if (sources.length >= max) break
  }
  return sources
}

function inHeadlineWindow(timestamp, now) {
  return timestamp >= now - HEADLINE_MAX_AGE_MS && timestamp <= now + HEADLINE_CLOCK_SKEW_MS
}

function rssField(item, tag) {
  const match = item.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i'))
  return match?.[1]?.trim().replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1') || ''
}

async function publicWebFeed(fetchImpl, query, endpoint = BING_SEARCH_FEED) {
  const url = new URL(endpoint)
  url.search = new URLSearchParams({ q: query, format: 'rss' })
  const items = await requestData(fetchImpl, url, '必应网页搜索', { Accept: 'application/rss+xml, application/xml, text/xml' }, feed => {
    if (!/<rss(?:\s[^>]*)?>/i.test(feed) || !/<channel>/i.test(feed) || !/<\/rss>/i.test(feed)) throw new Error('Invalid RSS')
    return Array.from(feed.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi), ([, item]) => ({
      title: rssField(item, 'title'), url: rssField(item, 'link').replace(/&amp;/g, '&'), description: rssField(item, 'description'),
    }))
  })
  return normalizeSources(items, items.length, (_item, source) => source)
}

async function soSearch(fetchImpl, query) {
  const url = new URL('https://www.so.com/s')
  url.searchParams.set('q',query)
  return requestData(fetchImpl,url,'360 网页搜索',{Accept:'text/html'},html => {
    if (!html.includes('res-list') && !/没有找到|未找到相关/.test(html)) throw new Error('Invalid SERP')
    const items = []
    for (const card of html.split(/<li\b[^>]*class=["']res-list[^>]*>/i).slice(1)) {
      const heading = card.match(/<h3\b[^>]*class=["']res-title[^>]*>\s*<a\b([^>]+)>([\s\S]*?)<\/a>/i)
      if (!heading) continue
      const target = heading[1].match(/\bdata-mdurl="([^"]+)"/i)?.[1]
      const description = card.match(/<p\b[^>]*class=["']res-desc[^>]*>([\s\S]*?)<\/p>/i)?.[1]
      if (target) items.push({url:target.replace(/&amp;/g,'&'),title:heading[2],description})
    }
    return normalizeSources(items,items.length,(_item,source)=>source)
  },5000)
}

function searchWords(query) {
  const segments = new Intl.Segmenter('zh-CN', { granularity: 'word' }).segment(query.toLowerCase())
  const terms = [...new Set(Array.from(segments).filter(part => part.isWordLike).map(part => part.segment))]
  const keywords = terms.filter(term => term.length > 1)
  return keywords.length ? keywords : terms
}

function rankWebResults(query, results, max) {
  // Public feeds can substitute unrelated popular pages for an empty search.
  const words = searchWords(query)
  const labels = query.toLowerCase().split(/\s+/).filter(term => term.length > 2)
  return results.flatMap(result => {
    const title = result.title.toLowerCase()
    const content = [title, result.snippet, new URL(result.url).hostname].join(' ').toLowerCase()
    const hits = words.filter(word => content.includes(word)).length
    if (hits < Math.max(1, Math.ceil(words.length / 2))) return []
    const host = new URL(result.url).hostname.toLowerCase()
    const namedHost = words.some(word => word.length >= 3 && host.split('.').includes(word))
    const score = hits + labels.filter(label => title.includes(label)).length * 3 + (namedHost ? 0.5 : 0)
    return [{ result, score }]
  }).sort((a, b) => b.score - a.score).slice(0, max).map(({ result }) => result)
}

const documentTerms = new Set(['standard','standards','spec','specification','specifications','documentation','docs','manual','reference','标准','规范','手册','文档','指南','规则','目录'])
const webSuffixes = new Set(['www','com','org','net','gov','edu','co','ac','cn','uk','io','dev'])

async function rankPublicDocuments(query,pool,max,readPage,findDirectory) {
  const words = searchWords(query)
  const documentType = words.find(word=>documentTerms.has(word))
  if (!documentType) return rankWebResults(query,pool,max)
  const namedPublisher = query.match(/\b[A-Z][A-Z0-9-]{2,}\b/)?.[0]
  const hasPublisher = namedPublisher && pool.some(row=>new URL(row.url).hostname.split('.').includes(namedPublisher.toLowerCase()))
  if (findDirectory && namedPublisher && !hasPublisher && words.length > 2) {
    const directoryRows = await findDirectory(namedPublisher + ' ' + documentType).catch(()=>[])
    pool = [...new Map([...pool,...directoryRows].map(row=>[row.url,row])).values()]
  }
  const ranked = rankWebResults(query,pool,pool.length)
  // Identify an organization named by the user and evidenced in a result's
  // hostname. Only follow links inside that observed organization's own domain.
  const directories = []
  for (const row of ranked) {
    const host = new URL(row.url).hostname.split('.')
    const countrySuffix = host.at(-1).length === 2 && ['co','com','org','net','gov','edu','ac'].includes(host.at(-2))
    const i = host.length - (countrySuffix ? 3 : 2)
    const publisher = host[i]
    if (!publisher || publisher.length < 3 || !words.includes(publisher) || webSuffixes.has(publisher) || documentTerms.has(publisher)) continue
    if (namedPublisher && publisher !== namedPublisher.toLowerCase()) continue
    const terms = words.filter(w=>w!==publisher && !documentTerms.has(w))
    if (!terms.length) continue
    const domain = host.slice(i).join('.')
    const identity = row.title.toLowerCase()
    if (terms.every(w=>identity.includes(w)) && words.some(w=>documentTerms.has(w) && row.title.toLowerCase().includes(w))) {
      return [row]
    }
    directories.push({row,domain,terms})
  }
  const related = () => ranked.slice(0,max).map(row=>({...row,matchNote:'相关页面，尚未确认是所查询文档的原文'}))
  if (!directories.length) {
    // A named publisher plus a specific document is a navigational query.
    // Mirrors and libraries are only context until a matching source is found.
    return namedPublisher && words.filter(word=>!documentTerms.has(word)).length >= 2 ? related() : ranked.slice(0,max)
  }
  // A specification or manual often appears as a short named link in its
  // publisher's directory. Verify the destination title before promoting it.
  directories.sort((a,b)=>new URL(a.row.url).pathname.length-new URL(b.row.url).pathname.length)
  const candidates = (await Promise.all(directories.slice(0,2).map(async({row,domain,terms})=>{
    const page = await readPage(row.url,{maxBytes:96*1024}).catch(()=>null)
    if (!page) return []
    const host = new URL(page.url).hostname
    if (host !== domain && !host.endsWith('.' + domain)) return []
    const links = new Map()
    for (const match of page.html.matchAll(/<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]{1,500}?)<\/a>/gi)) {
      const href = (match[1] || match[2] || match[3] || '').replace(/&amp;/gi,'&')
      if (!href || href.startsWith('#') || !URL.canParse(href,page.url)) continue
      const link = publicPageUrl(new URL(href,page.url).href)
      if (!link || link===row.url || links.has(link)) continue
      const target = new URL(link)
      if (target.hostname!==domain && !target.hostname.endsWith('.'+domain)) continue
      const title = plainText(match[4],140)
      const label = title.toLowerCase()
      if (terms.every(t=>label.includes(t))) links.set(link,{url:link,title,terms,directory:row,score:Number(terms.join(' ')===label)*2 - label.length/200})
    }
    return [...links.values()].sort((a,b)=>b.score-a.score).slice(0,2)
  }))).flat().sort((a,b)=>b.score-a.score)
  const unique = [...new Map(candidates.map(c=>[c.url,c])).values()].slice(0,2)
  const verified = await Promise.all(unique.map(async candidate=>{
    const page = await readPage(candidate.url,{maxBytes:16*1024}).catch(()=>null)
    if (!page) {
      // The publisher's directory independently attests an exact link name
      // even when the document is large, slow or unavailable to our reader.
      if (candidate.title.toLowerCase() !== candidate.terms.join(' ')) return null
      return {url:candidate.url,title:candidate.title,snippet:'来源目录《' + candidate.directory.title + '》列有此链接，暂未读取到目标页正文。'}
    }
    const url = new URL(page.url), base = new URL(candidate.url)
    if (url.hostname!==base.hostname) return null
    const title = plainText(page.html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1],140)
    const name=title.toLowerCase()
    if (!candidate.terms.every(t=>name.includes(t)) || ![...documentTerms].some(t=>name.includes(t))) return null
    const snippet = plainText(page.html.match(/<meta\b[^>]*?name=["']description["'][^>]*?content=["']([^"']+)/i)?.[1],320)
    return {url:page.url,title,snippet}
  }))
  const direct = verified.filter(Boolean)
  if (direct.length) return direct.slice(0,max)
  return related()
}

async function searchPublicWeb(fetchImpl, query, max, readPage) {
  let firstError, available = false
  let results
  try {
    results = await publicWebFeed(fetchImpl,query)
    available = true
    const subject = query.match(/^(\p{Script=Han}{4,})\s/u)?.[1]
    if (subject && !results.some(r=>r.title.includes(subject))) {
      const extra = await publicWebFeed(fetchImpl,subject).catch(()=>[])
      const known = new Set(results.map(r=>r.url))
      results.push(...extra.filter(r=>!known.has(r.url)))
    }
    const ranked = rankWebResults(query,results,max)
    const terms = searchWords(query)
    const domains = new Set(ranked.map(row=>new URL(row.url).hostname))
    if ((max === 1 || domains.size > 1) && ranked.some(row => terms.every(term => (row.title + ' ' + row.url).toLowerCase().includes(term)))) return rankPublicDocuments(query, results,max,readPage, narrowed=>publicWebFeed(fetchImpl,narrowed))
  } catch(error) {firstError = error}
  const fallback = await Promise.allSettled([soSearch(fetchImpl,query),publicWebFeed(fetchImpl,query,'https://www.bing.com/search')])
  const unique = new Map((results || []).map(row=>[row.url,row]))
  for (const source of fallback) if (source.status === 'fulfilled') {
    available = true
    for (const row of source.value) if (!unique.has(row.url)) unique.set(row.url,row)
  }
  if (!available) throw firstError || new Error('网页搜索服务暂不可用')
  return rankPublicDocuments(query,[...unique.values()],max,readPage,narrowed=>publicWebFeed(fetchImpl,narrowed))
}

function datedFeedItems(feed) {
  if (!/<rss(?:\s[^>]*)?>/i.test(feed)) throw new Error('Invalid RSS')
  return Array.from(feed.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi), ([, item]) => ({
    title: rssField(item, 'title'), url: rssField(item, 'link').replace(/&amp;/g, '&'),
    description: rssField(item, 'description'), timestamp: Date.parse(rssField(item, 'pubDate')),
  })).filter(({ timestamp }) => Number.isFinite(timestamp)).sort((left, right) => right.timestamp - left.timestamp)
}

async function chinaNewsHeadlines(fetchImpl, query, max, now) {
  const topic = query.replace(/(?:新闻|要闻|热点|资讯|消息)$/, '').trim()
  const category = CHINA_NEWS_CHANNELS.get(topic)
  const feeds = [category || 'importnews', 'scroll-news']
  const terms = topic.toLowerCase().split(/\s+/).filter(Boolean)
  let anyAvailable = false
  for (const feed of feeds) {
    let items
    try {
      items = await requestData(fetchImpl, `${CHINA_NEWS_RSS}/${feed}.xml`, '中国新闻网', { Accept: 'application/rss+xml, application/xml, text/xml' }, datedFeedItems)
      anyAvailable = true
    } catch {
      continue
    }
    const results = normalizeSources(items, max, (item, result) => {
      const { hostname } = new URL(result.url)
      if (!/^(?:www\.)?chinanews\.com(?:\.cn)?$/.test(hostname) || !inHeadlineWindow(item.timestamp, now)) return null
      const content = `${result.title} ${result.snippet}`.toLowerCase()
      if (!(category && feed === category) && !terms.every((term) => content.includes(term))) return null
      return { ...result, snippet: plainText(result.snippet, 120), source: '中国新闻网', publishedAt: new Date(item.timestamp).toISOString() }
    })
    if (results.length) return results
  }
  if (!anyAvailable) throw new Error('暂时无法读取中国新闻网的要闻。')
  return []
}

// Search snippets can be older than their crawl date. For a periodic briefing,
// accept a web article only when its publisher provides a publication date.
function articlePublication(html) {
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
    const fields = Object.fromEntries(Array.from(tag.matchAll(/\b(property|name|itemprop|content)\s*=\s*(["'])(.*?)\2/gi),
      ([, key, , value]) => [key.toLowerCase(), value]))
    if (!/^(?:article:published_time|datePublished|publishdate|pubdate)$/i.test(fields.property || fields.name || fields.itemprop || '')) continue
    const date = Date.parse(fields.content)
    if (Number.isFinite(date)) return new Date(date).toISOString()
  }
  for (const [, block] of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const graph = JSON.parse(block)
      for (const object of [graph].flat().flatMap(node => node?.['@graph'] || node)) {
        if (![].concat(object?.['@type'] || []).some(type => /(?:Article|BlogPosting|ReportageNewsArticle)$/i.test(type))) continue
        const date = Date.parse(object.datePublished)
        if (Number.isFinite(date)) return new Date(date).toISOString()
      }
    } catch { /* An invalid metadata block does not invalidate the page. */ }
  }
  return ''
}

const aiTerms = /人工智能|大(?:语言)?模型|生成式\s*AI|\b(?:AI|OpenAI|ChatGPT|LLM|DeepSeek|Claude|Gemini|Grok)\b/i
const aiTopic = /^(?:AI|人工智能|大模型|大语言模型|artificial intelligence)(?:方面的?|领域的?|行业的?|科技|最新|近期|新闻|要闻|热点|动态|资讯|消息|进展|\s)*$/i
const aiFeeds = [
  {name:'量子位', url:'https://www.qbitai.com/feed'},
  {name:'Hugging Face', url:'https://huggingface.co/blog/feed.xml'},
]

async function aiPublisherNews(fetchImpl, publisher, max, now) {
  const items = await requestData(fetchImpl, publisher.url, publisher.name,
    {Accept:'application/rss+xml, application/xml, text/xml'}, datedFeedItems)
  return normalizeSources(items, max, (item, result) => {
    if (new URL(result.url).hostname !== new URL(publisher.url).hostname || !inHeadlineWindow(item.timestamp, now)) return null
    return {...result, source:publisher.name, publishedAt:new Date(item.timestamp).toISOString()}
  })
}

// These provincial editions have a public host or participating-university record of the on-site final.
const onsiteProvincials = new Map([
  [105222, 'https://rjgcxy.cuit.edu.cn/info/1038/3578.htm'],
  [105930, 'https://www.media.sdu.edu.cn/info/1002/37898.htm'],
  [106570, 'https://www.cuit.edu.cn/info/1003/16603.htm'],
])
function gymFamily(title, id) {
  if (/热身|选拔|网络|线上|预赛|校内|练习赛/.test(title)) return ''
  if (/\b(?:warm[ -]?up|qualif\w*|prelim\w*|training|practice|mock|selection|online|deprecated|subregional\w*)\b/i.test(title)) return ''
  if (/\b(?:province|provincial)\b|省赛/.test(title.toLowerCase())) {
    return onsiteProvincials.has(id) || /\bon[ -]?site\b|线下/i.test(title) ? 'PROVINCIAL' : ''
  }
  if (/\binvitational\b|邀请赛/i.test(title)) return ''
  if (/中国大学生程序设计竞赛|\bccpc\b|\bchin(?:a|ese) collegiate programming contest\b/i.test(title)) return 'CCPC'
  if (/\bicpc\b/i.test(title) && /\bregionals?\b|区域赛/i.test(title) && !/\bonline\b/i.test(title)) return 'ICPC'
  return ''
}

function parseContest(contest, now, gym) {
  const { id, name, phase, startTimeSeconds, durationSeconds } = contest || {}
  const title = plainText(name, 240)
  const family = gym ? gymFamily(title, id) : ''
  if (phase !== 'FINISHED' || (gym ? !family : !/\bcodeforces (?:global )?round \d+\b/i.test(title))) return null
  if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(durationSeconds) || durationSeconds <= 0) return null
  // Some finished public Gym archives have no listed start date.
  if (startTimeSeconds == null && !gym) return null
  if (startTimeSeconds != null && (!Number.isSafeInteger(startTimeSeconds) || startTimeSeconds <= 0 || (startTimeSeconds + durationSeconds) * 1000 > now)) return null
  const url = `${CODEFORCES}/${gym ? 'gym' : 'contest'}/${id}`
  return {
    title, url, virtualUrl: '', platform: 'codeforces', mode: 'virtual',
    startedAt: startTimeSeconds == null ? '' : new Date(startTimeSeconds * 1000).toISOString(), durationSeconds,
    ...(gym ? {
      family,
      ...(Number.isInteger(contest.difficulty) && contest.difficulty >= 1 && contest.difficulty <= 5 ? {cfGymDifficulty:contest.difficulty} : {}),
      ...(vpContestUrlKey(contest.websiteUrl).startsWith('qoj:') && /^https:\/\//i.test(contest.websiteUrl) ? {aliasUrls:[contest.websiteUrl]} : {}),
    } : {}), ...(onsiteProvincials.has(id) ? {onsiteSource: onsiteProvincials.get(id)} : {}),
  }
}

function parseProblem(problem) {
  const { contestId, index, name, type, rating, tags } = problem || {}
  if (type !== 'PROGRAMMING' || !Number.isSafeInteger(contestId) || contestId <= 0 || !/^[A-Z][A-Z0-9]{0,7}$/.test(index ?? '')) return null
  if (!Number.isSafeInteger(rating) || rating <= 0 || !Array.isArray(tags) || tags.includes('*special')) return null
  const title = plainText(name, 140)
  return title ? { title, url: `${CODEFORCES}/problemset/problem/${contestId}/${index}`, rating, tags: tags.filter(tag => typeof tag === 'string') } : null
}

function contestMatches(query, title) {
  const normalize = (value) => value.toLowerCase().replace(/\bdiv(?:ision)?\s*\.?\s*([1-4])\b/g, 'div$1')
  const keywords = normalize(query).replace(/\b(?:cf|codeforces|vp|virtual)\b/g, ' ').trim().split(/\s+/).filter(Boolean)
  const name = normalize(title)
  return keywords.every((keyword) => name.includes(keyword))
}

export function braveSearchApiKey(config, env = process.env) {
  return (env.JIANGYSBOT_BRAVE_SEARCH_API_KEY || '').trim() || String(config.webResearch?.braveApiKey || '').trim()
}

export class WebResearchService {
  constructor(config, { fetchImpl = fetch, now = Date.now, env = process.env, readPage = readPublicPage } = {}) {
    this.config = config
    this.fetch = fetchImpl
    this.readPage = readPage
    this.now = now
    this.env = env
    this.catalogCache = new Map()
    this.catalogRequests = new Map()
  }

  async search(query, { limit } = {}) {
    const text = String(query ?? '').trim()
    if (!text) throw new Error('请输入要搜索的关键词。')
    if (text.length > 300) throw new Error('搜索关键词不能超过 300 个字符。')
    const key = braveSearchApiKey(this.config.value, this.env)
    const max = resultLimit(limit, RESULT_LIMIT)
    if (!key) return searchPublicWeb(this.fetch, text, max, this.readPage)
    const url = new URL(BRAVE_SEARCH_URL)
    url.search = new URLSearchParams({ q: text, count: String(max * 2), result_filter: 'web', safesearch: 'strict', text_decorations: 'false', extra_snippets: 'false' })
    let failure
    try {
      const result = await requestData(this.fetch, url, '网页搜索', { 'X-Subscription-Token': key })
      const sources = normalizeSources(result?.web?.results, max * 2, (_item, source) => source)
      if (sources.length) {
        if (searchWords(text).some(word=>documentTerms.has(word))) return rankPublicDocuments(text,sources,max,this.readPage,narrowed=>publicWebFeed(this.fetch,narrowed))
        return sources.slice(0,max)
      }
    } catch (error) { failure = error }
    try { return await searchPublicWeb(this.fetch,text,max,this.readPage) }
    catch (error) { throw failure || error }
  }

  githubProjects(options = {}) {
    return discoverGithubProjects({...options, fetchImpl:this.fetch, now:this.now})
  }

  async pageEvidence(url, query = '') {
    const page = await this.readPage(url)
    const clean = page.html.replace(/<(script|style|nav|footer|header|noscript|svg)\b[^>]*>[\s\S]*?<\/\1>/gi,' ')
    const title = plainText(clean.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1],140)
    const main = clean.match(/<(article|main)\b[^>]*>([\s\S]*?)<\/\1>/i)?.[2] || clean
    const paragraphs = [...new Set(main.split(/<\/(?:p|div|li|section|tr|h[1-6])>|<br\s*\/?>|\n/ig)
      .map(p=>plainText(p,600)).filter(p=>p.length>=10))]
    const terms = Array.from(new Intl.Segmenter('zh-CN',{granularity:'word'}).segment(query.toLowerCase()))
      .filter(p=>p.isWordLike && p.segment.length>1).map(p=>p.segment)
    const best = paragraphs.map((line,i)=>({line,i,score:terms.filter(t=>line.toLowerCase().includes(t)).length}))
      .sort((a,b)=>b.score-a.score || a.i-b.i).slice(0,12).sort((a,b)=>a.i-b.i)
    const excerpt = best.map(p=>p.line).join('\n').slice(0,3000)
    if (!excerpt || /^(?:just a moment|access denied|403 forbidden|安全验证|访问验证|验证码|人机验证)/i.test(title)) throw new Error('网页没有可读取的正文')
    const publishedAt = articlePublication(page.html)
    return {url:page.url,title:title || new URL(page.url).hostname,excerpt,...(publishedAt && {publishedAt})}
  }

  async datedWebHeadlines(query, max, now) {
    const results = await this.search(query, {limit: RESULT_LIMIT})
    const reads = await Promise.allSettled(results.map(async result => {
      const page = await this.pageEvidence(result.url, query)
      const url = publicPageUrl(page.url)
      if (!url || !inHeadlineWindow(Date.parse(page.publishedAt), now)) return null
      const row = {title:page.title, url, snippet:plainText(page.excerpt,240), excerpt:page.excerpt,
        source:new URL(url).hostname, publishedAt:page.publishedAt}
      const topic = query.replace(/(?:最新|近期|新闻|要闻|热点|资讯|消息)+$/g,'').trim() || query
      const relevant = aiTopic.test(query) ? aiTerms.test(row.title) : rankWebResults(topic, [row], 1).length
      return relevant ? row : null
    }))
    if (reads.length && reads.every(result => result.status === 'rejected')) throw new Error('暂时无法读取新闻原文。')
    return reads.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : [])
      .sort((a,b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt)).slice(0,max)
  }

  async recentHeadlines({ query = '', limit, searchWeb = false } = {}) {
    const text = String(query ?? '').trim()
    if (text.length > 300 || text.split(/\s+/).length > 50) throw new Error('新闻关键词太长，请缩短后再试。')
    const max = resultLimit(limit, RESULT_LIMIT)
    const now = this.now()
    const key = braveSearchApiKey(this.config.value, this.env)
    let braveFailure
    if (key) {
      const url = new URL(BRAVE_NEWS_URL)
      const q = text || '今日要闻'
      const chinese = /\p{Script=Han}/u.test(q)
      url.search = new URLSearchParams({
        q, count: String(max * 2), freshness: 'pw', country: 'ALL', safesearch: 'strict', extra_snippets: 'false',
        ...(chinese ? { search_lang: 'zh-hans', ui_lang: 'zh-CN' } : {}),
      })
      try {
        const data = await requestData(this.fetch, url, '新闻搜索', { 'X-Subscription-Token': key })
        const results = normalizeSources(data?.results, max, (item, result) => {
          const pageDate = Date.parse(item.page_age)
          if ((searchWeb || Number.isFinite(pageDate)) && !inHeadlineWindow(pageDate, now)) return null
          const source = plainText(item.profile?.long_name || item.profile?.name, 60) || new URL(result.url).hostname
          return { ...result, source, ...(searchWeb && {publishedAt:new Date(pageDate).toISOString()}) }
        })
        if (results.length) return results
      } catch (error) {
        braveFailure = error
      }
    }
    if (searchWeb && text) {
      const isAi = aiTopic.test(text)
      const wires = chinaNewsHeadlines(this.fetch, text, max, now)
      const lookups = [isAi ? wires.then(rows => rows.filter(row => aiTerms.test(row.title))) : wires,
        this.datedWebHeadlines(text, max, now)]
      if (isAi) lookups.push(...aiFeeds.map(publisher => aiPublisherNews(this.fetch,publisher,max,now)))
      const settled = await Promise.allSettled(lookups)
      if (settled.every(result => result.status === 'rejected')) throw braveFailure || new Error('新闻来源暂时无法访问。')
      const seen = new Set()
      const rows = settled.flatMap(result => result.status === 'fulfilled' ? result.value : [])
        .sort((a,b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
        .filter(row => {
          if (seen.has(row.url) || seen.has(row.title)) return false
          seen.add(row.url)
          seen.add(row.title)
          return true
        })
      const outlets = new Set()
      const lead = rows.filter(row => {
        if (now - Date.parse(row.publishedAt) > 36 * 60 * 60 * 1000 || outlets.has(row.source)) return false
        outlets.add(row.source)
        return true
      })
      return [...new Set([...lead, ...rows])].slice(0,max)
    }
    try {
      const results = await chinaNewsHeadlines(this.fetch, text, max, now)
      if (results.length || !braveFailure) return results
    } catch (error) {
      throw braveFailure || error
    }
    throw braveFailure
  }

  async cachedCatalog(key, load) {
    const cached = this.catalogCache.get(key)
    if (cached?.expiresAt > this.now()) return cached.items
    if (!this.catalogRequests.has(key)) {
      const request = load().then(items => {
        // Detail requests share the catalogue TTL. Bound the cache for varied queries.
        for (const [key, value] of this.catalogCache) if (value.expiresAt <= this.now()) this.catalogCache.delete(key)
        if (this.catalogCache.size >= 200) this.catalogCache.delete(this.catalogCache.keys().next().value)
        this.catalogCache.set(key, { expiresAt:this.now() + CATALOG_CACHE_MS, items })
        return items
      }).finally(() => this.catalogRequests.delete(key))
      this.catalogRequests.set(key, request)
    }
    return this.catalogRequests.get(key)
  }

  async loadCatalog(catalog) {
    return this.cachedCatalog(catalog, async () => {
      if (catalog === 'qoj') {
        let failure
        for (const origin of qojOrigins) {
          try {
            return await requestData(this.fetch, origin + '/contests?tab=icpc', 'QOJ', {Accept:'text/html', 'Accept-Language':'en'},
              html => parseQojCatalog(html, origin, this.now(), plainText, gymFamily))
          } catch (error) { failure = error }
        }
        throw failure
      }
      const url = `${CODEFORCES}/api/${CODEFORCES_CATALOG[catalog]}`
      const data = await requestData(this.fetch, url, 'Codeforces', {}, JSON.parse, 18_000)
      const records = catalog === 'problems' ? data?.result?.problems : data?.result
      if (data?.status !== 'OK' || !Array.isArray(records)) throw new Error('Codeforces 训练数据暂时不可用。')
      const now = this.now()
      return catalog === 'problems' ? records.map(parseProblem).filter(Boolean)
        : records.map(contest => parseContest(contest, now, catalog === 'gym')).filter(Boolean).sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    })
  }

  // A user may report a contest by link without having asked for a recommendation.
  // Reuse already loaded public identities without delaying a personal history write.
  cachedVPContest(url) {
    const key = vpContestUrlKey(url)
    if (!key) return null
    const all = ['gym','qoj','rounds'].flatMap(name => this.catalogCache.get(name)?.items || [])
    const hasKey = row => [row.url, ...(row.aliasUrls || [])].some(link => vpContestUrlKey(link) === key)
    const seed = all.find(hasKey)
    if (!seed) return null
    const matchesTitle = vpTitleMatcher([seed.title,...(seed.aliases || [])])
    const aliases = all.filter(other => other !== seed && other.durationSeconds === seed.durationSeconds &&
      ([other.title,...(other.aliases || [])].some(matchesTitle) || hasKey(other)))
    return mergeVpEntries([seed,...aliases])[0]
  }

  async resolveVPContestURLs(urls) {
    const records = new Map(), catalogs = new Set()
    for (const url of new Set(urls)) {
      const key = vpContestUrlKey(url)
      if (!key) continue
      const item = this.cachedVPContest(url)
      if (item) records.set(url,item)
      else if (key.startsWith('cf:') && Number(key.slice(3)) < 100000) catalogs.add('rounds')
      else { catalogs.add('gym'); catalogs.add('qoj') }
    }
    // Only request our fixed public indexes. An unavailable index must never
    // prevent the user from saving the link they supplied.
    if (catalogs.size) {
      await Promise.allSettled([...catalogs].map(name => this.loadCatalog(name)))
      for (const url of new Set(urls)) {
        const item = this.cachedVPContest(url)
        if (item) records.set(url,item)
      }
    }
    return records
  }

  async discoverContests(query = '', { limit, excludeUrls = [], excludeTitles = [], preferredUrls = [], families: required, durationMinutes, platform } = {}) {
    const text = String(query ?? '').trim()
    if (text.length > 140) throw new Error('比赛关键词不能超过 140 个字符。')
    const known = ['ICPC','CCPC','PROVINCIAL']
    const families = required?.length ? required.filter(family => known.includes(family)) : known.filter(family => text.toUpperCase().includes(family) || (family === 'PROVINCIAL' && /省赛/.test(text)))
    if (required?.length && !families.length) return []
    if (platform && !['codeforces','qoj'].includes(platform)) return []
    const division = /\b(?:div(?:ision)?\.?\s*[1-4]|(?:global |educational )?round\s*(?:#?\d+)?)\b/i.test(text)
    const roundsOnly = !families.length && (division || /^(?:cf|codeforces)$/i.test(text))
    if ((roundsOnly && platform === 'qoj') || /\batcoder\b/i.test(text)) return []
    const keywords = text.replace(/XCPC|ICPC|CCPC|PROVINCIAL|区域赛|地区赛|线下赛?|国赛|省赛|虚拟赛|比赛|场次|QOJ|regionals?|\bor\b|或者?|以及|和|[+/、，,]/gi, ' ')
    const excluded = new Set(excludeUrls.map(vpContestUrlKey).filter(Boolean))
    const preferred = new Set(preferredUrls.map(vpContestUrlKey).filter(Boolean))
    const completedTitle = vpTitleMatcher(excludeTitles)
    const namedQuery = vpTitleMatcher([text])
    const catalogs = roundsOnly ? ['rounds'] : platform === 'codeforces' ? ['gym'] : platform === 'qoj' ? ['qoj'] : ['gym','qoj']
    const reads = await Promise.allSettled(catalogs.map(name => this.loadCatalog(name)))
    if (reads.every(read => read.status === 'rejected')) throw reads[0].reason
    const items = reads.flatMap(read => read.status === 'fulfilled' ? read.value : [])
    const matches = (roundsOnly ? items.map(item => ({...item})) : mergeVpEntries(items)).filter(contest => {
      const names = contest.aliases || [contest.title]
      const urls = contest.aliasUrls || [contest.url]
      return !urls.some(url => excluded.has(vpContestUrlKey(url))) && (!excludeTitles.length || !names.some(completedTitle)) &&
        (!families.length || families.includes(contest.family)) && (durationMinutes == null || contest.durationSeconds === durationMinutes * 60) &&
        names.some(name => contestMatches(keywords,name) || namedQuery(name))
    })
    const preference = item => Number((item.aliasUrls || [item.url]).some(url => preferred.has(vpContestUrlKey(url))))
    const rank = (a, b) => preference(b) - preference(a) ||
      Number(Boolean(b.editorialUrl)) - Number(Boolean(a.editorialUrl)) ||
      Number(Boolean(b.problemCount)) - Number(Boolean(a.problemCount)) ||
      (b.platforms?.length || 1) - (a.platforms?.length || 1) || b.startedAt.localeCompare(a.startedAt)
    matches.sort(rank)
    const count = resultLimit(limit, MAX_CONTEST_LIMIT)
    // Probe a small leading set from each source. Archives with a matching
    // editorial or an actual problem list have identifiable study value;
    // neither site's difficulty stars are a review or a personal rating.
    const detailTargets = new Map()
    for (const provider of catalogs.includes('qoj') ? ['qoj','codeforces'] : ['codeforces']) {
      if (platform && provider !== platform) continue
      const budget = Math.min(count + 2, catalogs.length > 1 ? 3 : 5)
      const candidates = matches.filter(item => (item.platforms || [item.platform]).includes(provider)).slice(0,budget)
      for (const item of candidates) {
        const url = provider === 'qoj' ? item.aliasUrls.find(value => vpContestUrlKey(value).startsWith('qoj:') &&
          qojOrigins.includes(new URL(value).origin) && !new URL(value).search) : item.url
        if (url) detailTargets.set(url, {item,provider})
      }
    }
    const evidence = await Promise.all([...detailTargets].map(async ([url,{item,provider}]) => {
      const parse = provider === 'qoj' ? qojPracticeDetails : codeforcesPracticeDetails
      const details = await this.cachedCatalog('detail:' + url, () => requestData(this.fetch, url, provider, {Accept:'text/html', 'Accept-Language':'en'},
        html => parse(html, url, plainText), 3500)).catch(() => null)
      return {item,details}
    }))
    for (const {item,details} of evidence) if (details) Object.assign(item,details)
    matches.sort(rank)
    return matches.slice(0, count).map(item => ({ ...item }))
  }

  async discoverProblems({ tags = [], minRating, maxRating, limit, excludeUrls = [], seed = '' } = {}) {
    if (!Array.isArray(tags) || !tags.every(tag => typeof tag === 'string')) throw new Error('请使用 Codeforces 题目标签。')
    const wanted = tags.map(tag => tag.trim().toLowerCase()).filter(Boolean)
    const excluded = new Set(excludeUrls)
    const items = (await this.loadCatalog('problems')).filter(problem =>
      !excluded.has(problem.url) && wanted.every(tag => problem.tags.includes(tag)) &&
      (minRating == null || problem.rating >= minRating) && (maxRating == null || problem.rating <= maxRating))
    if (!items.length) return []
    const offset = seed ? createHash('sha256').update(String(seed)).digest().readUInt32BE(0) % items.length : 0
    const count = Math.min(items.length, resultLimit(limit, MAX_CONTEST_LIMIT))
    return Array.from({ length: count }, (_, i) => {
      const problem = items[(offset + i) % items.length]
      return { ...problem, tags: [...problem.tags] }
    })
  }
}
