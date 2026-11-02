import crypto from 'node:crypto'

const WEEKDAY_NAMES = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日']
const VPN_BASE = 'https://webvpn.cwnu.edu.cn'
const VPN_PREFIX = 'https/513935263772404239354537256e68376b74a107323f47a0837f7923ef8ac463'
const DIRECT_BASE = 'https://jwxt.cwnu.edu.cn'
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json, */*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
}

function fmtTime(value) {
  const text = String(value ?? '').trim()
  if (text.length === 3) return `0${text[0]}:${text.slice(1)}`
  if (text.length === 4 && /^\d{4}$/.test(text)) return `${text.slice(0, 2)}:${text.slice(2)}`
  return text
}

export function needsSummerAdjustment(date, startTime) {
  const match = String(date).match(/^\d{4}-(\d{2})-(\d{2})$/); if (!match) return false
  const month = Number(match[1]); const day = Number(match[2]); const inSummer = (month > 5 && month < 10) || (month === 5 && day >= 1) || (month === 10 && day <= 1)
  const hour = Number(String(startTime).split(':')[0]); return inSummer && Number.isFinite(hour) && hour >= 13
}

export function addMinutes(value, minutes) {
  const match = String(value).match(/^(\d{1,2}):(\d{2})$/); if (!match) return String(value || '')
  const total = Number(match[1]) * 60 + Number(match[2]) + minutes
  return `${String(Math.floor(total / 60) % 24).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}

function decodeHtml(value) {
  return String(value || '').replace(/<!--.*?-->/gs, '').replace(/<[^>]+>/g, '').replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/\s+/g, ' ').trim()
}

class HttpSession {
  constructor(cookies, timeoutMs, fetchImpl = fetch) { this.cookies = new Map(Object.entries(cookies)); this.timeoutMs = timeoutMs; this.fetchImpl = fetchImpl }
  cookieHeader() { return [...this.cookies.entries()].map(([key, value]) => `${key}=${value}`).join('; ') }
  captureCookies(headers) {
    const values = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [headers.get('set-cookie')].filter(Boolean)
    for (const value of values) { const pair = String(value).split(';', 1)[0]; const index = pair.indexOf('='); if (index > 0) this.cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim()) }
  }
  async request(url, options = {}, redirects = 0) {
    if (redirects > 6) throw new Error('教务系统重定向次数过多')
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const response = await this.fetchImpl(url, { ...options, redirect: 'manual', signal: controller.signal, headers: { ...HEADERS, ...(options.headers || {}), Cookie: this.cookieHeader() } })
      this.captureCookies(response.headers)
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location'); if (!location) return response
        const nextOptions = { ...options }; if ([301, 302, 303].includes(response.status) && options.method === 'POST') { nextOptions.method = 'GET'; delete nextOptions.body }
        return this.request(new URL(location, url).toString(), nextOptions, redirects + 1)
      }
      return response
    } finally { clearTimeout(timer) }
  }
  async text(url, options) { const response = await this.request(url, options); if (!response.ok) throw new Error(`教务系统请求失败（HTTP ${response.status}）`); return response.text() }
  async json(url, options) { const response = await this.request(url, options); if (!response.ok) throw new Error(`教务系统请求失败（HTTP ${response.status}）`); try { return await response.json() } catch { throw new Error('教务系统返回了无法解析的数据') } }
}

function buildSession(mode, cookies, timeoutMs, fetchImpl) {
  if (mode === 'direct') return { session: new HttpSession({ __pstsid__: cookies.pstsid || cookies.__pstsid__ || '', SESSION: cookies.session || cookies.SESSION || '' }, timeoutMs, fetchImpl), baseUrl: DIRECT_BASE }
  if (mode === 'vpn') return { session: new HttpSession({ heartbeat: cookies.heartbeat || '1', refresh: cookies.refresh || '0', route: cookies.route || '', show_faq: cookies.show_faq || '1', show_fast: cookies.show_fast || '0', show_vpn: cookies.show_vpn || '0', wengine_vpn_ticketwebvpn_cwnu_edu_cn: cookies.wengine_vpn_ticketwebvpn_cwnu_edu_cn || '' }, timeoutMs, fetchImpl), baseUrl: `${VPN_BASE}/${VPN_PREFIX}` }
  throw new Error('认证方式必须是 direct 或 vpn')
}

function parseSemesterInfo(html) {
  const personId = html.match(/stdPersonId.*?=\s*(\d+)/s)?.[1]
  const semesterId = html.match(/currentSemester\s*=\s*\{.*?['"]id['"]\s*:\s*(\d+)\s*,\s*['"]includeMonths/s)?.[1] || '241'
  let names = {}
  const encoded = html.match(/semesters\s*=\s*JSON\.parse\(\s*'(.+?)'\s*\)/s)?.[1]
  if (encoded) { try { const semesters = JSON.parse(encoded.replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\\\/g, '\\')); names = Object.fromEntries(semesters.map((item) => [String(item.id), item.nameZh || item.name || ''])) } catch {} }
  return { personId, semesterId, semesterName: names[semesterId] || '' }
}

async function fetchCourses(session, baseUrl, semesterId, semesterName, personId) {
  const query = new URLSearchParams({ bizTypeId: '2', semesterId })
  const first = await session.json(`${baseUrl}/student/for-std/course-table/get-data?${query}`, { headers: { Referer: `${baseUrl}/student/for-std/course-table`, 'X-Requested-With': 'XMLHttpRequest' } })
  const lessonIds = Object.keys(first.lessonId2SeatNum || {}); if (!lessonIds.length) return []
  const datum = await session.json(`${baseUrl}/student/ws/schedule-table/datum`, { method: 'POST', body: JSON.stringify({ lessonIds: lessonIds.map(Number), stdPersonId: Number(personId), studentId: '', weekIndex: '' }), headers: { 'Content-Type': 'application/json', Referer: `${baseUrl}/student/for-std/course-table`, Origin: baseUrl.includes('webvpn') ? VPN_BASE : DIRECT_BASE, 'X-Requested-With': 'XMLHttpRequest' } })
  const result = datum.result || datum; const schedules = new Map()
  for (const item of result.scheduleList || []) {
    const lessonId = String(item.lessonId || ''); const date = String(item.date || ''); const startTime = fmtTime(item.startTime); const key = `${lessonId}|${date}|${startTime}`
    if (schedules.has(key)) continue
    const room = item.room || {}; const list = schedules.get(lessonId) || []
    list.push({ lessonId, date, weekdayName: WEEKDAY_NAMES[Number(item.weekday) || 0] || '', startTime, endTime: fmtTime(item.endTime), roomName: room.nameZh || '', teacherName: item.personName || '' }); schedules.set(lessonId, list); schedules.set(key, true)
  }
  const entries = []
  for (const lesson of result.lessonList || []) {
    const lessonId = String(lesson.id || ''); const fallbackTeacher = lesson.teacherAssignmentList?.[0]?.name || ''
    for (const item of (schedules.get(lessonId) || []).sort((a, b) => `${a.date}${a.startTime}`.localeCompare(`${b.date}${b.startTime}`))) {
      let startTime = item.startTime; let endTime = item.endTime; const adjusted = needsSummerAdjustment(item.date, startTime)
      if (adjusted) { startTime = addMinutes(startTime, 30); endTime = addMinutes(endTime, 30) }
      entries.push({ course_unique_id: `${lessonId}_${item.date}_${startTime}`, semester_id: semesterId, semester_name: semesterName, course_name: lesson.courseName || '', course_time: item.date ? `${item.date} ${startTime}-${endTime}` : '', teacher_name: item.teacherName || fallbackTeacher, room_name: item.roomName, date: item.date, weekday_name: item.weekdayName, start_time: startTime, end_time: endTime, adjusted })
    }
  }
  return entries
}

function parseExams(html) {
  const seatMap = new Map(); const source = html.match(/var\s+studentExamList\s*=\s*(\[.*?\]);/s)?.[1] || ''
  for (const object of source.match(/\{.*?\}/gs) || []) { const id = object.match(/["']id["']\s*:\s*(\d+)/)?.[1]; const seat = object.match(/["']seatNo["']\s*:\s*["']?([^,"'}]+)["']?/)?.[1]?.trim(); if (id && seat != null) seatMap.set(id, seat) }
  const table = html.match(/<table[^>]*id=["']exams["'][^>]*>(.*?)<\/table>/s)?.[1]; if (!table) return []
  const result = []; const seen = new Set()
  for (const row of (table.match(/<tr\b[^>]*>.*?<\/tr>/gs) || []).slice(1)) {
    const cells = [...row.matchAll(/<td[^>]*>(.*?)<\/td>/gs)].map((match) => decodeHtml(match[1])); if (cells.length < 6) continue
    const room = cells[2]; const groupId = row.match(/id=["']seat-(\d+)["']/)?.[1]; const item = { course_name: cells[0], exam_time: cells[1], room, seat_number: groupId && room ? seatMap.get(groupId) || '' : '', building: cells[4], campus: cells[5] }
    const key = `${item.course_name}|${item.exam_time}|${item.room}`; if (seen.has(key)) continue; seen.add(key)
    item.id = `exam_${crypto.createHash('md5').update(key).digest('hex').slice(0, 12)}`; result.push(item)
  }
  return result
}

export async function crawlSchedule(mode, cookies, options = {}) {
  const required = mode === 'direct' ? [['pstsid', '__pstsid__'], ['session', 'SESSION']] : [['route', 'route'], ['wengine_vpn_ticketwebvpn_cwnu_edu_cn', 'wengine_vpn_ticketwebvpn_cwnu_edu_cn']]
  for (const [key, label] of required) if (!String(cookies?.[key] || cookies?.[label] || '').trim()) throw new Error(`请填写 ${label}`)
  const { session, baseUrl } = buildSession(mode, cookies, Number(options.timeoutMs) || 30000, options.fetchImpl)
  const html = await session.text(`${baseUrl}/student/for-std/course-table`); const { personId, semesterId, semesterName } = parseSemesterInfo(html)
  if (!personId) throw new Error(`Cookie 无效或已过期（${mode === 'direct' ? '内网直连' : 'VPN 外网'}），请重新获取`)
  const [courses, examHtml] = await Promise.all([fetchCourses(session, baseUrl, semesterId, semesterName, personId), session.text(`${baseUrl}/student/for-std/exam-arrange`, { headers: { Referer: `${baseUrl}/student/home` } })])
  return { courses, exams: parseExams(examHtml), semesterId, semesterName }
}
