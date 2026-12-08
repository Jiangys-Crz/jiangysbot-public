import { execFile } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { interpretCourseOcr, parseCourseImageResult, recognizeCourseImage, validateCourseImage } from './course-image-recognition.js'

const macScript = fileURLToPath(new URL('./native/course-ocr.jxa',import.meta.url))
const windowsScript = fileURLToPath(new URL('./native/course-ocr.ps1',import.meta.url))
const normalized = text => text.normalize('NFKC').trim()
const weekdayHeader = /^(?:星期|周|礼拜)([一二三四五六日天])$/u
const courseCode = /^\d{5,}[.\-]\d{2,}$/u
const timetableSpec = /(\(\s*([\d,、，~～至\-–—\s单双周]+周(?:[单双])?)\s*\))\s*([1-7])\s*\(\s*([\d,、.\-~\s]+)\s*\)/u
// Correct only in numeric fields with explicit surrounding syntax.
const digitShapes = value => value.replace(/\]/gu,'1').replace(/(?<=\d)一(?=\d)/gu,'-')
const isCourseCode = text => {
  const token = normalized(text)
  return /^[\d\]]+[.-][\d\]]+$/u.test(token) && /\d{3}/u.test(token) && courseCode.test(digitShapes(token))
}

function scheduleMetadata(raw) {
  const original = normalized(raw)
  const weekPart = /\([\d\],、~至\-–—一\s单双周]+周(?:[单双])?\s*\)/u.exec(original)
  if (!weekPart) return null
  const prefix = original.slice(0,weekPart.index)
  const suffix = original.slice(weekPart.index)
  const text = prefix + digitShapes(suffix)
  return {text, original, prefix:prefix.trim(), corrected:text!==original, match:text.match(timetableSpec)}
}

// WinRT groups words into lines across the whole page. A large gap often marks
// another cell. Keep each word's true x coordinate for adjoining cells.
export function windowsOcrLines({width,height,lines}) {
  if (!(width > 0 && height > 0) || !Array.isArray(lines)) throw new Error('缺少 Windows OCR 布局')
  const records = []
  for (const words of lines) {
    let line
    for (const word of words) {
      if (!word.text || !(word.w > 0 && word.h > 0)) continue
      const gap = line ? word.x - line.right : 0
      if (!line || gap > Math.max(word.h,line.bottom-line.top)*1.6 || word.x < line.left) {
        line = {text:'',left:word.x,right:word.x,top:word.y,bottom:word.y,glyphs:[]}
        records.push(line)
      }
      if (gap > word.h*0.12 && /[A-Za-z]$/u.test(line.text) && /^[A-Za-z0-9]/u.test(word.text)) line.text += ' '
      line.glyphs.push([line.text.length,word.x/width])
      line.text += word.text
      line.right = Math.max(line.right,word.x+word.w)
      line.top = Math.min(line.top,word.y)
      line.bottom = Math.max(line.bottom,word.y+word.h)
    }
  }
  return records.map(line=>({text:line.text,x:line.left/width,y:line.top/height,
    w:(line.right-line.left)/width,h:(line.bottom-line.top)/height,glyphs:line.glyphs}))
}

function nativeLines(image) {
  const windows = process.platform === 'win32'
  const binary = windows ? path.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe') : '/usr/bin/osascript'
  const args = windows ? ['-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-File',windowsScript] : ['-l','JavaScript',macScript]
  return new Promise((resolve,reject) => {
    const child = execFile(binary, args,
      {timeout:45000,maxBuffer:1024*1024,windowsHide:true}, (error,output) => {
        if (windows && error?.code === 23) return reject(Object.assign(new Error('Windows 未安装可用的 OCR 语言，请添加中文文字识别或配置看图模型。'),{status:422}))
        if (error) return reject(Object.assign(new Error('本机文字识别失败，请使用清晰截图或配置看图模型。'),{status:422}))
        try {
          const data = JSON.parse(output)
          resolve(windows ? windowsOcrLines(data) : data)
        }
        catch { reject(Object.assign(new Error('没有取得可读的课表文字。'),{status:422})) }
      })
    // The upload is never written to disk or placed on the command line.
    child.stdin.on('error',() => {})
    child.stdin.end(Buffer.from(image.slice(image.indexOf(',')+1),'base64'))
  })
}

function gridColumns(lines) {
  const headers = lines.flatMap(line => {
    const match = normalized(line.text).match(weekdayHeader)
    return match ? [{...line, day:'一二三四五六日'.indexOf(match[1].replace('天','日'))+1,center:line.x+line.w/2}] : []
  }).sort((a,b)=>a.center-b.center)
  if (headers.length < 2 || headers.length > 7) return
  const steps = []
  for (let i=1; i<headers.length; i++) {
    const previous = headers[i-1], current = headers[i]
    if (current.day <= previous.day || Math.abs(current.y-previous.y) > Math.max(current.h,previous.h)) return
    steps.push((current.center-previous.center)/(current.day-previous.day))
  }
  const width = steps.sort((a,b)=>a-b)[Math.floor(steps.length/2)]
  if (steps.some(step=>Math.abs(step-width)>width*0.15)) return
  const columns = headers.map(header => ({...header,lines:[]}))
  const columnAt = x => columns.find(column=>x >= column.center-width/2 && x < column.center+width/2)
  for (const line of lines) {
    const column = columnAt(line.x)
    if (!column) {
      // An unlabelled occupied column must not disappear from a partial import.
      if (line.y > headers[0].y+headers[0].h && isCourseCode(line.text)) return
      continue
    }
    if (line.y < column.y+column.h) continue
    if (line.x+line.w < column.center+width*0.65) {
      column.lines.push(line)
      continue
    }
    if (!line.glyphs?.length) return
    const chunks = new Map()
    for (let i = 0; i < line.glyphs.length; i++) {
      const [offset,x] = line.glyphs[i]
      const owner = columnAt(x)
      if (!owner) return
      const text = line.text.slice(offset,line.glyphs[i+1]?.[0] ?? line.text.length)
      const chunk = chunks.get(owner) || {text:'', x}
      chunk.text += text
      const right = Math.min(line.glyphs[i+1]?.[1] ?? line.x+line.w, owner.center+width/2)
      chunk.w = right-chunk.x
      chunks.set(owner,chunk)
    }
    for (const [owner,chunk] of chunks) owner.lines.push({...line,...chunk})
  }
  for (const column of columns) column.lines.sort((a,b)=>a.y-b.y)
  return columns
}

// The academic portal prints a course number and a "(weeks) weekday (periods)"
// line in each card. Only use this layout if all visible cards agree with their columns.
export function readTimetableGrid(lines) {
  const columns = gridColumns(lines)
  if (!columns) return null
  const lessons = [], reviews = []
  function review(lessonIndex, field, reason, lines) {
    reviews.push({lessonIndex,field,reason,boxes:lines.map(({x,y,w,h}) => [x,y,w,h])})
  }
  for (const column of columns) {
    const groups = []
    for (const line of column.lines) {
      if (isCourseCode(line.text)) groups.push([])
      else if (groups.length) groups.at(-1).push(line)
      else if (line.text.trim()) return null
    }
    for (const group of groups) {
      const metadata = group.map((line,index)=>({spec:scheduleMetadata(line.text),index})).filter(row=>row.spec)
      if (metadata.length!==1 || metadata[0].index<1) return null
      const {spec,index} = metadata[0]
      const {match,prefix} = spec
      const courseName = group[0].text.trim()
      const sources = group.slice(1,index)
      const roomLines = sources.map(line => line.text.trim())
      const dayConflict = match && Number(match[3]) !== column.day
      if (dayConflict) review(lessons.length,'weekday',courseName+'的星期表头与格内星期不同，请核对。',[column,group[index]])
      if (!match || spec.corrected) {
        const reason = courseName+'的周次或节次需核对，图中文字识别为“'+spec.original+'”。'
        for (const field of ['weeks','periods']) review(lessons.length,field,reason,[group[index]])
      }
      if (prefix) {
        sources.push(group[index])
        if (/^\d+$/u.test(prefix)) {
          const last = roomLines.length-1
          if (last >= 0 && /(?:实验室|教室)$/u.test(roomLines[last])) roomLines[last] += prefix
          review(lessons.length,'room',courseName+'（周'+'一二三四五六日'[column.day-1]+'）的地点旁有换行数字“'+prefix+'”，请对照原图核对教室。',sources)
        } else roomLines.push(prefix)
      }
      // Unknown line layouts may contain a wrapped course name or a separate teacher.
      // Let the general OCR interpreter handle those instead of folding labels into the room.
      if (roomLines.length > 1 || roomLines.some(line=>/教师|老师|任课|授课/u.test(line))) return null
      const room = roomLines.join('')
      if (/\d\]/u.test(room)) review(lessons.length,'room',courseName+'的教室编号有模糊字符，请对照原图核对。',sources)
      lessons.push({courseName,weekday:dayConflict ? null : column.day,weeks:match ? match[2].replace(/周$/u,'') : '',
        periods:match ? match[4].replace(/[.、]/gu,',') : '',room,teacher:''})
    }
  }
  if (!lessons.length) return null
  const headerLines = lines.filter(line=>line.y < columns[0].y)
  const heading = headerLines.map(line=>normalized(line.text)).join(' ')
  const semester = heading.match(/\b20\d{2}\s*[-–—一]\s*20\d{2}\s*[-–—一]\s*[12\]](?![\d\]])/u)?.[0] || ''
  const semesterName = digitShapes(semester.replace(/\s/gu,''))
  const date = /全部周次/u.test(heading) ? heading.match(/起始日期\s*[:：]?\s*(\d{4}[-一]\d{2}[-一]\d{2})(?!\d)/u)?.[1] || '' : ''
  const startDate = digitShapes(date)
  if (semester.includes('一') || semester.includes(']')) {
    review(null,'semesterName','学期名称有模糊字符，请核对。',headerLines.filter(line=>normalized(line.text).includes(semester)))
  }
  if (!startDate || startDate!==date) {
    review(null,'startDate','请核对并填写学期第一周的起始日期。',headerLines.filter(line=>normalized(line.text).includes('起始日期')))
  }
  return parseCourseImageResult({semesterName,startDate,lessons,reviews}, {source:'ocr'})
}

export async function readCourseImage(ai,image) {
  validateCourseImage(image)
  if (!['darwin','win32'].includes(process.platform) || (ai.config.value.vision?.enabled && ai.config.value.vision?.model))
    return recognizeCourseImage(ai,image)
  const lines = await nativeLines(image)
  if (!lines.length) throw Object.assign(new Error('图片中没有识别到文字，请上传清晰的课表截图。'),{status:422})
  return readTimetableGrid(lines) || interpretCourseOcr(ai,lines)
}

export async function readNativeNoticeText(image) {
  validateCourseImage(image)
  if (!['darwin','win32'].includes(process.platform)) return ''
  const lines = await nativeLines(image)
  return lines.map(line=>line.text.trim()).filter(Boolean).join('\n').slice(0,5000)
}
