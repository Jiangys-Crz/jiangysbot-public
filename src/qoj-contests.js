// Both public archives use the QOJ contest identifiers. The Universal Cup portal
// has its own, smaller catalogue; relative links must retain their actual host.
export const qojOrigins = ['https://qoj.ac', 'https://contest.ucup.ac']

export function vpContestUrlKey(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return ''
  const url = new URL(value)
  if (!['https:', 'http:'].includes(url.protocol) || url.port || url.username || url.password) return ''
  const path = url.pathname.replace(/\/$/, '')
  if (['qoj.ac','contest.ucup.ac'].includes(url.hostname)) {
    const id = path.match(/^\/contest\/(\d+)$/)?.[1]
    return id ? 'qoj:' + id : ''
  }
  if (url.hostname !== 'codeforces.com' && url.hostname !== 'www.codeforces.com') return ''
  const match = path.match(/^\/(gym|contest|contestRegistration)\/(\d+)(?:\/virtual)?$/)
  // Codeforces registration pages share the corresponding contest identifier.
  return match ? 'cf:' + match[2] : ''
}

const places = {
  beijing:'北京', shanghai:'上海', shenyang:'沈阳', nanjing:'南京', nanchang:'南昌', chengdu:'成都',
  hangzhou:'杭州', harbin:'哈尔滨', qingdao:'青岛', jinan:'济南', xian:'西安', kunming:'昆明',
  wuhan:'武汉', chongqing:'重庆', changchun:'长春', guilin:'桂林', weihai:'威海', jinhua:'金华',
  hefei:'合肥', xiamen:'厦门', guangzhou:'广州', shenzhen:'深圳', zhengzhou:'郑州', suzhou:'苏州',
  ningbo:'宁波', jiangsu:'江苏', heilongjiang:'黑龙江', tianjin:'天津', qinhuangdao:'秦皇岛',
  sichuan:'四川', shandong:'山东', zhejiang:'浙江', guangdong:'广东', hongkong:'香港',
  hubei:'湖北', jiangxi:'江西', guangxi:'广西', jilin:'吉林', hunan:'湖南', fujian:'福建',
}
function titleKeys(value) {
  const title = String(value || '').normalize('NFKC').toLowerCase().replace(/[’']/g,'').replace(/hong kong/g, 'hongkong')
    .replace(/((?:19|20)\d{2})(?=icpc|ccpc)/g, '$1 ').replace(/(icpc|ccpc)(?=(?:19|20)\d{2})/g,'$1 ')
  const compact = value => value.replace(/[^a-z\d\p{Script=Han}]/gu, '')
  const raw = compact(title)
  if (!raw) return []
  const keys = ['title:' + raw]
  const primary = title.replace(/\s*\((?:the )?\d+(?:st|nd|rd|th) universal cup\b.*\)\s*$/i, '')
  if (primary !== title) keys.push('title:' + compact(primary))
  const years = [...new Set(primary.match(/(?:19|20)\d{2}/g))]
  const family = /\bccpc\b|chin(?:a|ese) collegiate programming contest|中国大学生程序设计竞赛/i.test(primary) ? 'ccpc'
    : /\bicpc\b|国际大学生程序设计(?:竞赛|大赛)/i.test(primary) ? 'icpc' : ''
  if (!family || years.length !== 1) return keys
  // A short city alias only identifies the main event. Side contests and
  // multi-division, preliminary or invitation events need an exact name.
  if (/qualif|prelim|warm.?up|online|invitational|province|provincial|female|women|youth|junior|final|selection|mock|practice|training|playoffs?|\bday\s*\d|repechage|championship|division|div\s*\.|subregional|网络|线上|热身|邀请|省赛|女子|选拔|总决赛|预赛|外卡|高职|职教|新生|分组/.test(primary)) return keys
  const venues = Object.entries(places).filter(([name, chinese]) => primary.includes(chinese) || new RegExp('\\b' + name + '\\b').test(primary))
  if (venues.length !== 1) return keys
  const [english, chinese] = venues[0]
  const remainder = compact(primary).replace(years[0],'').replace(english,'').replace(chinese,'')
    .replace(/国际大学生程序设计竞赛|国际大学生程序设计大赛|中国大学生程序设计竞赛|icpc|ccpc|年|亚洲|asia|acm/g, '')
  if (!remainder || /regionals?|区域|站|\bsite\b|中国大学生程序设计竞赛|\bccpc\b/i.test(primary)) {
    keys.push('regional:' + years[0] + ':' + family + ':' + venues[0][0])
  }
  return keys
}

export function vpTitleMatcher(titles) {
  const keys = new Set(titles.flatMap(titleKeys))
  return title => titleKeys(title).some(key => keys.has(key))
}

export function sameVpContestTitle(left, right) {
  return vpTitleMatcher([left])(right)
}

export function mergeVpEntries(items) {
  const contests = [], byIdentity = new Map()
  for (const item of items) {
    const urls = [item.url, ...(item.aliasUrls || [])]
    const titles = [item.title, ...(item.aliases || [])]
    const keys = [...urls.map(vpContestUrlKey).filter(Boolean), ...titles.flatMap(titleKeys)]
    const old = keys.map(key => byIdentity.get(key)).find(existing => existing && existing.durationSeconds === item.durationSeconds)
    if (old) {
      old.aliasUrls = [...new Set([...old.aliasUrls,...urls])]
      old.aliases = [...new Set([...old.aliases,...titles])]
      old.platforms = [...new Set([...old.platforms,item.platform])]
      if (item.qojDifficulty != null) old.qojDifficulty = item.qojDifficulty
      if (item.cfGymDifficulty != null) old.cfGymDifficulty = item.cfGymDifficulty
      if (item.onsiteSource && !old.onsiteSource) old.onsiteSource = item.onsiteSource
      for (const key of keys) byIdentity.set(key,old)
    } else {
      const record = {...item, aliasUrls:[...new Set(urls)], aliases:[...new Set(titles)], platforms:[item.platform]}
      contests.push(record)
      for (const key of keys) byIdentity.set(key,record)
    }
  }
  return contests
}

function linksIn(html, origin, cleanText) {
  const links = []
  for (const link of html.matchAll(/<a\b[^>]*?\shref\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = (link[1] || link[2]).replace(/&amp;/gi,'&')
    if (!URL.canParse(href,origin)) continue
    const url = new URL(href,origin)
    const label = cleanText(link[3], 240)
    if (url.origin === origin && !url.password && !url.username && label) links.push({url,title:label})
  }
  return links
}

export function parseQojCatalog(html, origin, now, cleanText, getFamily) {
  const ended = html.match(/<h4\b[^>]*>\s*Ended contests\s*<\/h4>[\s\S]*?<table\b[^>]*>([\s\S]*?)<\/table>/i)?.[1]
  if (!ended || !/<th\b[^>]*>\s*Duration\s*<\/th>/i.test(ended) || !/<th\b[^>]*>\s*Difficulty\s*<\/th>/i.test(ended)) throw Error('Unrecognized contest index')
  const results = []
  for (const row of ended.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = Array.from(row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi), m=>m[1])
    if (cells.length !== 4) continue
    const anchors = linksIn(cells[0], origin, cleanText).filter(({url})=>/^\/contest\/\d+$/.test(url.pathname))
    const primary = anchors.find(({url})=>!url.search)
    if (!primary) continue
    const aliases = anchors.filter(({url})=>url.pathname===primary.url.pathname && (!url.search || /^\?v=\d+$/.test(url.search)))
    const named = aliases.find(({title})=>getFamily(title))
    if (!named) continue
    const duration = cleanText(cells[2],60).match(/^(?:(\d+)\s*hours?\s*)?(?:(\d+)\s*minutes?)?$/i)
    if (!duration) continue
    const durationSeconds = (Number(duration[1] || 0)*60 + Number(duration[2] || 0))*60
    if (!Number.isSafeInteger(durationSeconds) || durationSeconds < 60) continue
    const iso = cells[1].match(/\bdatetime=["']([^"']+)["']/i)?.[1]
    const time = iso && /(?:Z|[+-]\d\d:\d\d)$/.test(iso) ? Date.parse(iso) : NaN
    if (Number.isFinite(time) && time + durationSeconds*1000 > now) continue
    const stars = cleanText(cells[3],20).match(/^(★+)(☆?)$/)
    results.push({
      title:named.title, url:primary.url.href, aliases:aliases.map(link=>link.title), aliasUrls:aliases.map(link=>link.url.href),
      virtualUrl:'', platform:'qoj', mode:'virtual', family:getFamily(named.title), durationSeconds,
      startedAt:Number.isFinite(time) ? new Date(time).toISOString() : '',
      ...(stars ? {qojDifficulty:stars[1].length + (stars[2] ? 0.5 : 0)} : {}),
    })
  }
  return results
}

export function qojPracticeDetails(html, contestUrl, cleanText) {
  const parsed = new URL(contestUrl)
  const contestId = parsed.pathname.split('/').at(-1)
  const links = linksIn(html, parsed.origin, cleanText)
  const problems = links.filter(({url}) => new RegExp('^/contest/' + contestId + '/problem/\\d+$').test(url.pathname))
  const tutorial = links.find(({url,title}) => /^(?:(?:tutorial|editorial|solution)s?\b|题解)/i.test(title) && url.pathname === '/download.php' &&
    url.searchParams.get('type') === 'attachments' && url.searchParams.get('id') === contestId)
  return {
    ...(problems.length ? {problemCount:new Set(problems.map(link=>link.url.pathname)).size} : {}),
    ...(tutorial ? {editorialUrl:tutorial.url.href} : {}),
  }
}

export function codeforcesPracticeDetails(html, contestUrl, cleanText) {
  const parsed = new URL(contestUrl)
  const id = parsed.pathname.split('/').at(-1)
  const links = linksIn(html, parsed.origin, cleanText)
  const problems = links.filter(({url}) => url.pathname.startsWith(parsed.pathname + '/problem/'))
  const tutorial = links.find(({url,title}) => /\b(?:tutorial|editorial|solutions?)\b|题解/i.test(title) &&
    (url.pathname.startsWith(parsed.pathname + '/attachments/download/') || /^\/blog\/entry\/\d+$/.test(url.pathname)))
  // A dashboard can expose registration as a link or a form. Only retain an
  // observed per-contest URL; gated dashboards still have a public landing.
  const registration = (url) => url.origin === parsed.origin &&
    [parsed.pathname + '/virtual', '/contestRegistration/' + id + '/virtual'].includes(url.pathname)
  let virtualUrl = links.find(({url}) => registration(url))?.url.href
  if (!virtualUrl) {
    for (const form of html.matchAll(/<form\b[^>]*?\saction=["']([^"']+)["'][^>]*>/gi)) {
      if (!URL.canParse(form[1], contestUrl)) continue
      const url = new URL(form[1],contestUrl)
      if (registration(url)) { virtualUrl = url.href; break }
    }
  }
  return {
    ...(problems.length ? {problemCount:new Set(problems.map(link=>link.url.pathname)).size} : {}),
    ...(tutorial ? {editorialUrl:tutorial.url.href} : {}),
    ...(virtualUrl ? {virtualUrl} : {}),
  }
}
