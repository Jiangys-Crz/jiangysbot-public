import { createCanvas, GlobalFonts } from '@napi-rs/canvas'
import { shanghaiDate } from './utils.js'

const DAY_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
const PALETTE = [
  { fill: '#DCEEFF', edge: '#2387D8', title: '#075C99' },
  { fill: '#E7F7EB', edge: '#32A852', title: '#177338' },
  { fill: '#FFF0D9', edge: '#E58A19', title: '#9A5200' },
  { fill: '#F5E8FF', edge: '#9856C9', title: '#65338D' },
  { fill: '#FFE5EA', edge: '#D74B68', title: '#9B2440' },
  { fill: '#E3F7F5', edge: '#249C95', title: '#12625D' },
]

const CJK_FAMILIES = [
  'Microsoft YaHei', 'Noto Sans CJK SC', 'Noto Sans SC', 'PingFang SC',
  'Hiragino Sans GB', 'Source Han Sans SC', 'WenQuanYi Micro Hei', 'DengXian', 'SimHei', 'SimSun',
]
let scheduleFamily

function scheduleFontFamily() {
  if (scheduleFamily) return scheduleFamily
  const installed = new Set(GlobalFonts.families.map(font => font.family))
  const candidates = CJK_FAMILIES.filter(family => installed.has(family)).map(family => `"${family}"`)
  const probe = createCanvas(48, 48).getContext('2d')
  function glyph(char) {
    probe.clearRect(0, 0, 48, 48)
    probe.fillText(char, 2, 36)
    return Buffer.from(probe.getImageData(0, 0, 48, 48).data)
  }
  // Native Canvas can accept an unknown font name and draw identical missing
  // glyphs for all Chinese text. Check the actual raster in both used weights.
  for (const family of [...candidates, 'sans-serif']) {
    const usable = ['normal', 'bold'].every(weight => {
      probe.font = `${weight} 32px ${family}`
      const missing = glyph('\u0378')
      const first = glyph('课')
      const last = glyph('表')
      return !first.equals(missing) && !last.equals(missing) && !first.equals(last)
    })
    if (usable) { scheduleFamily = family; return family }
  }
  throw new Error('无法生成课表图片：未找到支持中文的字体。')
}

function addDays(date, amount) {
  const [year, month, day] = String(date).split('-').map(Number)
  const value = new Date(Date.UTC(year, month - 1, day + amount))
  return value.toISOString().slice(0, 10)
}

function wrapText(context, text, maxWidth) {
  const lines = []
  let line = ''
  for (const char of String(text || '—')) {
    const next = line + char
    if (line && context.measureText(next).width > maxWidth) { lines.push(line); line = char }
    else line = next
  }
  if (line || !lines.length) lines.push(line || '—')
  return lines
}

function drawLines(context, lines, x, y, lineHeight, color) {
  context.fillStyle = color
  for (const [index, line] of lines.entries()) context.fillText(line, x, y + index * lineHeight)
}

function minutesOf(value) {
  const match = String(value || '').match(/^(\d{1,2}):(\d{2})$/)
  return match ? Number(match[1]) * 60 + Number(match[2]) : null
}

export function weekDates(start) { return Array.from({ length: 7 }, (_, index) => addDays(start, index)) }

// 返回日期所在自然周（周一起始）的第一天，用于把课程归入正确的周课表图片。
export function mondayOf(date) {
  const [year, month, day] = String(date).split('-').map(Number)
  if (!year || !month || !day) return ''
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  return addDays(date, -((weekday + 6) % 7))
}

// 确定课表图片实际渲染的天：周一至周五始终保留；
// 周六、周日只有当天有课时才显示，避免整列空白。
export function visibleScheduleDates(courses, start) {
  const allDates = weekDates(start || shanghaiDate())
  const courseDates = new Set((courses || []).map((course) => String(course?.date || '')))
  return allDates.filter((date, index) => index < 5 || courseDates.has(date))
}

// 课表按真实时间轴排版：每天从 07:30 到 22:30 连续分布，
// 课程按实际起止时间占位，没课的时段原样留白，不再压缩掉空档。
export function createWeeklyScheduleImage(courses, start, title = '本周课程表') {
  const dayStart = 7 * 60 + 30; const dayEnd = 22 * 60 + 30
  const pxPerMinute = 2
  const width = 2100; const padding = 40; const rulerWidth = 112; const titleHeight = 142; const headerHeight = 76
  const gridLeft = padding + rulerWidth; const gridRight = width - padding
  const allDates = weekDates(start || shanghaiDate())
  // 周六/周日没课时不显示这两列，工作日始终保留
  const dates = visibleScheduleDates(courses, start || shanghaiDate())
  const columnWidth = (gridRight - gridLeft) / dates.length
  const contentHeight = (dayEnd - dayStart) * pxPerMinute
  const contentTop = titleHeight + headerHeight + 4
  const height = contentTop + contentHeight + 16

  const byDate = new Map(dates.map((date) => [date, []]))
  for (const course of courses || []) if (byDate.has(course.date)) byDate.get(course.date).push(course)
  for (const list of byDate.values()) list.sort((left, right) => (minutesOf(left.start_time) ?? 0) - (minutesOf(right.start_time) ?? 0) || `${left.start_time}`.localeCompare(`${right.start_time}`))
  // 同名课程在一周内保持同色，不同课程按颜色轮换，便于一眼区分。
  const colorByCourse = new Map()
  for (const course of courses || []) {
    const key = String(course.course_name || '未提供课程名称')
    if (!colorByCourse.has(key)) colorByCourse.set(key, PALETTE[colorByCourse.size % PALETTE.length])
  }

  const family = scheduleFontFamily()
  const canvas = createCanvas(width, height)
  const ctx = canvas.getContext('2d'); ctx.fillStyle = '#F6F9FC'; ctx.fillRect(0, 0, width, height)
  ctx.fillStyle = '#123152'; ctx.font = `bold 46px ${family}`; ctx.fillText(String(title || '本周课程表'), padding, 65)
  ctx.font = `26px ${family}`; ctx.fillStyle = '#557087'; ctx.fillText(`${allDates[0]} 至 ${allDates.at(-1)}  ·  共 ${(courses || []).length} 节课程`, padding, 108)

  const yFor = (minutes) => contentTop + Math.max(0, Math.min(contentHeight, (minutes - dayStart) * pxPerMinute))

  // 表头：周几 + 日期（含最左“时间”刻度列）
  ctx.font = `bold 24px ${family}`; ctx.fillStyle = '#557087'; ctx.fillText('时间', padding + 8, titleHeight + 30)
  for (const date of dates) {
    const dayIndex = allDates.indexOf(date); const x = gridLeft + dates.indexOf(date) * columnWidth
    ctx.fillStyle = dayIndex >= 5 ? '#EEF3F8' : '#E5F1FC'; ctx.fillRect(x, titleHeight, columnWidth, headerHeight)
    ctx.fillStyle = '#1E405E'; ctx.font = `bold 25px ${family}`; ctx.fillText(DAY_NAMES[dayIndex], x + 16, titleHeight + 30)
    ctx.font = `21px ${family}`; ctx.fillStyle = '#557087'; ctx.fillText(date.slice(5).replace('-', '/'), x + 16, titleHeight + 60)
  }

  // 每日背景：工作日白色、周末浅灰；空档自然留白
  for (const date of dates) {
    const x = gridLeft + dates.indexOf(date) * columnWidth
    ctx.fillStyle = allDates.indexOf(date) >= 5 ? '#EEF3F8' : '#FFFFFF'
    ctx.fillRect(x, contentTop, columnWidth, contentHeight)
  }

  // 半小时间隔线 + 每小时时间刻度（07:30 起、22:30 止）
  for (let minutes = dayStart; minutes <= dayEnd; minutes += 30) {
    const y = yFor(minutes); const isHour = minutes % 60 === 0
    ctx.strokeStyle = isHour ? '#D3DDE6' : '#ECF1F6'; ctx.lineWidth = 1
    ctx.beginPath(); ctx.moveTo(gridLeft, y); ctx.lineTo(gridRight, y); ctx.stroke()
    const hour = Math.floor(minutes / 60); const mm = minutes % 60
    if (isHour || minutes === dayStart || minutes === dayEnd) {
      const label = `${String(hour).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
      ctx.textAlign = 'right'; ctx.font = `20px ${family}`; ctx.fillStyle = '#7C92A6'
      ctx.fillText(label, gridLeft - 14, y + 7)
      ctx.textAlign = 'left'
    }
  }
  ctx.strokeStyle = '#C9D6E2'; ctx.lineWidth = 2
  ctx.strokeRect(gridLeft + .5, contentTop + .5, gridRight - gridLeft - 1, contentHeight - 1)

  // 为每天布局并绘制课程块
  const cardGap = 6; const edgeWidth = 7
  for (const [index, date] of dates.entries()) {
    const columnX = gridLeft + index * columnWidth
    const items = (byDate.get(date) || []).map((item) => {
      const s = minutesOf(item.start_time); const e = minutesOf(item.end_time)
      return s != null && e != null && e > s && e > dayStart && s < dayEnd ? { ...item, start: Math.max(s, dayStart), end: Math.min(e, dayEnd) } : null
    }).filter(Boolean).sort((a, b) => a.start - b.start)
    if (!items.length) continue
    // 同一时段重叠课程左右分列，避免相互遮挡
    const laneEnds = []; let maxLanes = 1
    for (const item of items) {
      let lane = laneEnds.findIndex((end) => end <= item.start)
      if (lane < 0) { lane = laneEnds.length; laneEnds.push(item.end) } else laneEnds[lane] = item.end
      item.lane = lane; maxLanes = Math.max(maxLanes, laneEnds.length)
    }
    const laneWidth = columnWidth / maxLanes
    for (const item of items) {
      const top = yFor(item.start); const bottom = yFor(item.end)
      const x = columnX + item.lane * laneWidth + cardGap / 2; const y = top + 1
      const blockWidth = laneWidth - cardGap; const blockHeight = Math.max(0, bottom - top - 2)
      if (blockHeight < 8) continue
      const color = colorByCourse.get(String(item.course_name || '未提供课程名称')) || PALETTE[0]
      ctx.save(); ctx.beginPath(); ctx.rect(x, y, blockWidth, blockHeight); ctx.clip()
      ctx.fillStyle = color.fill; ctx.fillRect(x, y, blockWidth, blockHeight)
      ctx.fillStyle = color.edge; ctx.fillRect(x, y, edgeWidth, blockHeight)
      ctx.strokeStyle = color.edge; ctx.lineWidth = 1.5; ctx.strokeRect(x + .5, y + .5, blockWidth - 1, blockHeight - 1)
      const textX = x + edgeWidth + 9; const maxTextWidth = blockWidth - edgeWidth - 18
      let baseline = y + 27
      ctx.font = `bold 24px ${family}`
      const nameLines = wrapText(ctx, `${item.sourceDate ? '[调休] ' : ''}${item.course_name || '未提供课程名称'}`, maxTextWidth)
      for (const line of nameLines) { if (baseline > y + blockHeight - 4) break; ctx.fillStyle = color.title; ctx.fillText(line, textX, baseline); baseline += 26 }
      ctx.font = `21px ${family}`
      for (const detail of [`${item.start_time || '—'}-${item.end_time || '—'}`, `地点：${item.room_name || '—'}`, `教师：${item.teacher_name || '—'}`]) {
        for (const line of wrapText(ctx, detail, maxTextWidth)) {
          if (baseline > y + blockHeight - 4) break
          ctx.fillStyle = '#253B4D'; ctx.fillText(line, textX, baseline); baseline += 26
        }
      }
      ctx.restore()
    }
  }
  return canvas.toBuffer('image/png')
}
