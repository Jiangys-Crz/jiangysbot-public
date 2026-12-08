import { shanghaiDate } from './utils.js'

const WEATHER_WORDS = /(天气|气温|温度|冷不冷|热不热|下雨|降雨|带伞|雨伞|穿什么|穿衣|洗车|晾晒|防晒|户外|出门|运动|钓鱼)/
const WEATHER_QUESTION = /(请问|查看|查询|查一下|看看|看下|怎么样|如何|多少|几度|适合|需要|要不要|会不会|有没有|能不能|可以|[?？])/
const ACTIVITY_QUESTION = /(?:今天|明天|后天|这几天|未来(?:三|3)天).{0,8}适合(?:做|干|去)?什么/
const DIRECT_WEATHER_QUERY = /^(?:(?:今天|明天|后天|这几天|未来(?:三|3)天)|(?:[\p{Script=Han}]{2,10})(?:市)?(?:今天|明天|后天)?)(?:的)?(?:天气|气温|温度)[?？。.!！]?$/u

function cleanCity(value) {
  const city = String(value || '').trim().replace(/[市县区]$/, '')
  return /^(今天|明天|后天|未来|未来(?:三|3)天|这几天)$/.test(city) ? '' : city
}

function extractCity(text) {
  const cleaned = String(text).trim()
    .replace(/^(?:请问|(?:请|麻烦)?(?:帮我)?(?:查(?:一下)?|查询(?:一下)?|看(?:一下|看|下)?|告诉我))\s*/, '')
  const beforeTime = cleaned.match(/^([\p{Script=Han}]{2,12}?)(?:市)?(?:今天|明天|后天|未来(?:三|3)天|这几天)(?:的)?(?:天气|气温|温度|适合)/u)
  if (beforeTime) return cleanCity(beforeTime[1])
  const afterTime = cleaned.match(/^(?:今天|明天|后天)\s*([\p{Script=Han}]{2,12}?)(?:市)?(?:的)?(?:天气|气温|温度|适合)/u)
  if (afterTime) return cleanCity(afterTime[1])
  const beforeWeather = cleaned.match(/^([\p{Script=Han}]{2,12}?)(?:市)?(?:的)?(?:天气|气温|温度)/u)
  if (beforeWeather) return cleanCity(beforeWeather[1])
  if (!/^(?:我|今天|明天|后天)/.test(cleaned)) {
    const beforeTopic = cleaned.match(/^([\p{Script=Han}]{2,12}?)(?:市)?(?:今天|明天|后天)?(?:会不会|会|要不要|要|需要|适合|可以)?(?:下雨|降雨|带伞|穿什么|洗车|晾晒|防晒|运动|钓鱼|出门)/u)
    if (beforeTopic) return cleanCity(beforeTopic[1])
  }
  return ''
}

export function detectWeatherQuery(text) {
  const value = String(text || '').trim()
  if (!value) return null
  const command = /^(?:查看天气|查询天气|天气查询|sat\.get_weather)[。.!！?？]?$/i.test(value)
  const questionEnding = /[吗嘛么呢][?？。.!！]?$/.test(value)
  if (!command && !DIRECT_WEATHER_QUERY.test(value) && !ACTIVITY_QUESTION.test(value) && !(WEATHER_WORDS.test(value) && (WEATHER_QUESTION.test(value) || questionEnding))) return null
  const dayOffset = value.includes('后天') ? 2 : value.includes('明天') ? 1 : 0
  const rangeDays = /(?:这几天|未来(?:三|3)天)/.test(value) ? 3 : 1
  return { city: extractCity(value), dayOffset, rangeDays, original: value }
}

// Weather reports are live lookups. A workout that uses the weather remains a
// dated activity whose booked time should survive a later weather change.
export function isWeatherReportTask(text) {
  const value = String(text || '')
  return /天气|气温|降雨预报|降水预报|气象预警/u.test(value) &&
    !/课表|考试|考研|复习|(?:学习|训练|运动|项目)计划|新闻|热点|文献|编写|开发|部署|接口|(?:安排|规划|制定|调整).{0,18}(?:跑步|散步|健身|运动|训练|出游|行程|活动|学习|自习)/u.test(value)
}

export function groundedWeatherCity(city, request) {
  const name = typeof city === 'string' ? city.trim() : ''
  return name && name.length <= 60 && String(request || '').includes(name) &&
    !/^(?:本地|当地|所在地|默认(?:城市)?|我[这那]边|我所在的城市|今天|明天|每天|天气)$/u.test(name) ? name : ''
}

const INDEX_NAMES = {
  clothing: '穿衣', umbrella: '雨伞', exercise: '运动', travel: '出行', fishing: '钓鱼',
  car_wash: '洗车', drying: '晾晒', sunscreen: '防晒', uv: '紫外线', allergy: '过敏',
  comfort: '舒适度', traffic: '交通', mood: '心情', cold_risk: '感冒', pollen: '花粉',
}

function value(value, suffix = '') { return value === undefined || value === null || value === '' ? '—' : `${value}${suffix}` }

function weatherText(day) {
  const condition = [...new Set([day.weather_day,day.weather_night].filter(Boolean))].join('转')
  return `${day.date} ${day.week || ''} ${condition || '—'} ${value(day.temp_min, '℃')}～${value(day.temp_max, '℃')} 降水概率${value(day.pop, '%')} ${day.wind_dir_day || ''}${day.wind_scale_day || ''}`.replace(/\s+/g, ' ').trim()
}

export function scheduledForecast(data, city, date) {
  // Some providers silently return a default city for an invalid search.
  const normalize = s => String(s || '').trim().toLowerCase().replace(/[\s、,，/]+/gu, '')
  const [province, town, district] = [data?.province, data?.city, data?.district].map(normalize)
  const names = [[town], [district], [province,town], [town,district], [province,town,district]]
  const matches = names.some(parts => parts.every(Boolean) && (
    parts.join('') === normalize(city) || parts.map(s => s.replace(/[省市区县]$/u,'')).join('') === normalize(city)))
  const day = Array.isArray(data?.forecast) && data.forecast.find(item => item?.date === date)
  const hasForecast = day && [day.weather_day,day.weather_night,day.temp_min,day.temp_max,day.pop].some(v => v != null && v !== '' && v !== '—')
  if (!matches || !hasForecast) return {city, date, available:false}
  return {city, date, available:true, forecast:weatherText(day)}
}

function selectIndices(indices, question) {
  if (!indices || typeof indices !== 'object') return []
  const requested = []
  const mappings = [
    [/穿|冷|热/, 'clothing'], [/雨|伞/, 'umbrella'], [/运动|户外/, 'exercise'], [/出门|出行|玩|干什么|做什么/, 'travel'],
    [/钓鱼/, 'fishing'], [/洗车/, 'car_wash'], [/晒|晾/, 'drying'], [/防晒|紫外线/, 'sunscreen'], [/过敏|花粉/, 'allergy'],
  ]
  for (const [pattern, key] of mappings) if (pattern.test(question)) requested.push(key)
  for (const key of ['clothing', 'umbrella', 'exercise', 'travel']) if (!requested.includes(key)) requested.push(key)
  return requested.slice(0, 6).flatMap((key) => {
    const item = indices[key]
    return item ? [`${INDEX_NAMES[key] || key}：${item.level || item.brief || '—'}，${item.advice || item.brief || '—'}`] : []
  })
}

export class WeatherService {
  constructor(config, logger) { this.config = config; this.logger = logger; this.cache = new Map() }

  async query(city) {
    const cfg = this.config.value.weather
    const cacheKey = String(city).trim().toLowerCase(); const cached = this.cache.get(cacheKey)
    const maxAge = Math.max(0, Number(cfg.cacheMinutes || 0)) * 60_000
    if (cached && Date.now() - cached.time < maxAge) {
      this.logger.info('JiangysBot/Weather', `cache hit city=${city}`)
      return cached.data
    }
    const url = new URL(cfg.apiUrl); url.searchParams.set(cfg.locationParam || 'city', city)
    url.searchParams.set('extended', 'true'); url.searchParams.set('forecast', 'true'); url.searchParams.set('indices', 'true')
    const controller = new AbortController(); const timeoutMs = Math.max(1000, Number(cfg.timeoutMs || 10000))
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const startedAt = Date.now(); this.logger.info('JiangysBot/Weather', `request city=${city}`)
    try {
      const response = await fetch(url, { signal: controller.signal })
      if (!response.ok) throw new Error(`天气 HTTP ${response.status}: ${(await response.text()).slice(0, 160)}`)
      const data = await response.json()
      if (!data || data.success === false || data.error) throw new Error(data?.error || '天气接口返回异常')
      this.cache.set(cacheKey, { time: Date.now(), data })
      this.logger.info('JiangysBot/Weather', `response city=${city} elapsed=${Date.now() - startedAt}ms forecast=${data.forecast?.length || 0}`)
      return data
    } catch (error) {
      if (error.name === 'AbortError') throw new Error(`天气请求超时（${timeoutMs}ms）`)
      throw error
    } finally { clearTimeout(timer) }
  }

  buildReply(data, query, now = new Date()) {
    const location = [data.province, data.city, data.district].filter(Boolean).filter((item, index, list) => index === 0 || !(String(item).includes(String(list[index - 1])) || String(list[index - 1]).includes(String(item)))).join(' ')
    const forecast = Array.isArray(data.forecast) ? data.forecast : []
    const date = shanghaiDate(new Date(now.getTime() + query.dayOffset * 86400000))
    const end = shanghaiDate(new Date(now.getTime() + (query.dayOffset + query.rangeDays - 1) * 86400000))
    const selected = forecast.filter((item) => item.date >= date && item.date <= end).sort((a, b) => a.date.localeCompare(b.date))
    const lines = [`地点：${location || query.city}`]
    if (query.dayOffset === 0 && query.rangeDays === 1) {
      lines.push(`当前：${data.weather || '—'}，${value(data.temperature, '℃')}，体感${value(data.feels_like, '℃')}，湿度${value(data.humidity, '%')}，${data.wind_direction || ''}${data.wind_power || ''}`)
      if (data.aqi !== undefined) lines.push(`空气：AQI ${data.aqi}（${data.aqi_category || '—'}）`)
    }
    if (selected.length) lines.push(`预报：${selected.map(weatherText).join('；')}`)
    const indexLines = query.dayOffset === 0 ? selectIndices(data.life_indices, query.original) : []
    if (indexLines.length) lines.push(`生活指数：${indexLines.join('；')}`)
    if (data.alerts?.length) lines.push(`气象预警：${data.alerts.slice(0, 2).map((item) => `${item.title || `${item.type || ''}${item.level || ''}`}${item.guidance?.[0] ? `（${item.guidance[0]}）` : ''}`).join('；')}`)
    const facts = lines.join('\n')
    const prompt = `用户问：${query.original}\n以下是可信天气资料，只能依据这些资料回答，不要编造数值；若问适合做什么，请结合天气和生活指数给2～4个实用建议。用你原有的人格和口吻，中文简短自然地回复。\n${facts}`
    return { facts, prompt, fallback: `📍${location || query.city}\n${lines.slice(1).join('\n')}` }
  }
}
