// GitHub publishes Trending as an HTML list. The repository search API uses
// total stars and a creation window, so its results have a separate source.
const GITHUB = 'https://github.com'
const SEARCH = 'https://api.github.com/search/repositories'
const DAY = 86_400_000
const MAX_BYTES = 2 * 1024 * 1024
const periods = {
  daily: {board:'日榜', label:'today', gain:'今日', days:1, window:'近24小时'},
  weekly: {board:'周榜', label:'this week', gain:'本周', days:7, window:'近7天'},
  monthly: {board:'月榜', label:'this month', gain:'本月', days:30, window:'近30天'},
}
const languageAliases = new Map([
  ['js','JavaScript'], ['ts','TypeScript'], ['py','Python'], ['cpp','C++'], ['csharp','C#'],
  ['golang','Go'], ['jupyter-notebook','Jupyter Notebook'],
])

function languageFilter(input) {
  const name = String(input ?? '').trim()
  if (!name) return ''
  if (!/^[a-z\d][a-z\d.+# -]{0,39}$/i.test(name) || name.includes('..')) throw new Error('请指定单个 GitHub 编程语言名称。')
  return languageAliases.get(name.toLowerCase()) || name
}

function plain(html) {
  const entities = {amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' '}
  return String(html ?? '').replace(/<[^>]*>/g, ' ').replace(/&(?:#(\d+)|#x([\da-f]+)|([a-z]+));/gi,(raw,decimal,hex,named)=>{
    if (named) return entities[named.toLowerCase()] ?? raw
    const code = parseInt(decimal || hex, decimal ? 10 : 16)
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ' '
  }).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,' ').replace(/\s+/g,' ').trim().slice(0,500)
}

function validRepo(name) {
  return typeof name === 'string' && /^[a-z\d][a-z\d_-]{0,38}\/[a-z\d_.-]{1,100}$/i.test(name) && !/\/\.{1,2}$/.test(name)
}

async function requestText(fetchImpl, url, accept) {
  const response = await fetchImpl(url, {redirect:'error',signal:AbortSignal.timeout(8000),
    headers:{Accept:accept,'Accept-Language':'en','User-Agent':'JiangysBot-GitHub-Discovery'}})
  if (!response.ok) throw new Error('GitHub 暂时未返回可用数据。')
  if (Number(response.headers?.get('content-length')) > MAX_BYTES) throw new Error('GitHub 响应过大。')
  const chunks = []
  let bytes = 0
  for await (const chunk of response.body || []) {
    bytes += chunk.byteLength
    if (bytes > MAX_BYTES) throw new Error('GitHub 响应过大。')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function trendingRows(html, period, sourceUrl) {
  const {board,label,gain} = periods[period]
  const starsLabel = new RegExp('^([1-9]\\d{0,2}(?:,\\d{3})+|\\d+) stars? '+label+'$','i')
  const rows = []
  for (const [article] of html.matchAll(/<article\b[^>]*>[\s\S]*?<\/article\s*>/gi)) {
    const heading = article.match(/<h2\b[^>]*>([\s\S]*?)<\/h2>/i)?.[1]
    const title = heading?.match(/<a\b[^>]*?\shref\s*=\s*["']\/([^"'?#]+)["']/i)?.[1]
    if (!validRepo(title)) continue
    const description = plain(article.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1])
    const language = plain(article.match(/<span\b[^>]*\bitemprop=["']programmingLanguage["'][^>]*>([\s\S]*?)<\/span>/i)?.[1])
    // The repository description can itself contain phrases like "100 stars
    // today". Only use the period statistic shown separately by GitHub.
    const starsContainer = article.match(/<span\b[^>]*class=["'][^"']*\bfloat-(?:sm-)?right\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i)?.[1]
    const quotedStars = plain(starsContainer).match(starsLabel)?.[1]
    const gained = quotedStars === undefined ? undefined : Number(quotedStars.replace(/,/g,''))
    const starsGained = Number.isSafeInteger(gained) ? gained : undefined
    const metric = starsGained === undefined ? '' : (gain+'新增 ') + starsGained + ' stars'
    rows.push({title,url:GITHUB+'/'+title,description,language,period,method:'trending',
      source:'GitHub Trending '+board,sourceUrl,
      snippet:[description,language,metric].filter(Boolean).join(' · '), ...(metric && {starsGained})})
  }
  return rows
}

function selectRows(rows, language, limit) {
  const seen = new Set(), selected = []
  for (const row of rows) {
    const key = row.title.toLowerCase()
    if (seen.has(key) || language && row.language.toLowerCase() !== language.toLowerCase()) continue
    seen.add(key)
    selected.push(row)
    if (selected.length === limit) break
  }
  return selected
}

async function searchRecent({period,language,topic,limit,fetchImpl,now}) {
  const end = Number(typeof now === 'function' ? now() : now)
  const start = end - periods[period].days * DAY
  const window = new Date(start).toISOString().slice(0,19)+'Z..'+new Date(end).toISOString().slice(0,19)+'Z'
  const query = ['created:'+window,'stars:>0','archived:false','fork:false']
  if (topic) query.push('topic:'+topic)
  if (language) query.push('language:"'+language+'"')
  const url = new URL(SEARCH)
  url.search = new URLSearchParams({q:query.join(' '),sort:'stars',order:'desc',per_page:String(Math.min(50,2*limit)),page:'1'}).toString()
  const data = JSON.parse(await requestText(fetchImpl,url,'application/vnd.github+json'))
  if (!Array.isArray(data?.items)) throw new Error('GitHub 仓库搜索暂不可用。')
  const source = 'GitHub 仓库搜索（'+(topic ? '主题 '+topic+'，' : '')+periods[period].window+'新建，按总 stars 排序）'
  const rows = []
  for (const repo of data.items) {
    if (!validRepo(repo?.full_name) || repo.private || repo.fork || repo.archived) continue
    const created = Date.parse(repo.created_at)
    if (!Number.isFinite(created) || created < start || created > end || !Number.isSafeInteger(repo.stargazers_count) || repo.stargazers_count < 1) continue
    if (topic && !(Array.isArray(repo.topics) && repo.topics.includes(topic))) continue
    const title = repo.full_name, description = plain(repo.description), languageName = plain(repo.language)
    rows.push({title,url:GITHUB+'/'+title,description,language:languageName,period,source,sourceUrl:url.href,
      method:topic ? 'topic-search' : 'recent-search', ...(topic && {topic}), stars:repo.stargazers_count,
      snippet:[description,languageName,'累计 '+repo.stargazers_count+' stars'].filter(Boolean).join(' · ')})
  }
  return selectRows(rows,language,limit)
}

export async function discoverGithubProjects({period='daily',language='',topic='',limit=8,fetchImpl=fetch,now=Date.now}={}) {
  if (!Object.hasOwn(periods,period)) throw new Error('GitHub 热门项目支持日榜、周榜和月榜。')
  language = languageFilter(language)
  topic = String(topic ?? '').trim().toLowerCase()
  if (topic && !/^[a-z\d](?:[a-z\d-]{0,48}[a-z\d])?$/.test(topic)) throw new Error('GitHub 主题需为 1 至 50 位英数或连字符。')
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('GitHub 项目数量无效。')
  limit = Math.min(limit,25)
  if (!limit) return []
  if (!topic) {
    const slug = language ? '/'+encodeURIComponent(language.toLowerCase().replace(/ +/g,'-')) : ''
    const url = GITHUB+'/trending'+slug+'?since='+period
    try {
      const html = await requestText(fetchImpl,url,'text/html')
      const rows = selectRows(trendingRows(html,period,url),language,limit)
      if (rows.length) return rows
    } catch {
      // Search below is an independent public source with a different ranking.
    }
  }
  try {
    return await searchRecent({period,language,topic,limit,fetchImpl,now})
  } catch {
    throw new Error(topic ? 'GitHub 主题项目暂时无法取得。' : 'GitHub 榜单和备用搜索暂时无法取得。')
  }
}
