import { installCourseEvidence } from './course-evidence.js'

const imageTypes = ['image/png', 'image/jpeg', 'image/webp']
const weekdays = ['一', '二', '三', '四', '五', '六', '日']

function readImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(new Error('图片读取失败，请重新选择文件。'))
    reader.readAsDataURL(file)
  })
}

// Keep non-consecutive periods separate. Each block needs its own real start and end.
function periodBlocks(value) {
  const text = String(value || '').normalize('NFKC').trim().replace(/[第节()]/g, '')
    .replace(/\s*(?:至|到|[~～—–-])\s*/g, '-')
  const numbers = new Set()
  for (const part of text.split(/[,，、;；\s]+/)) {
    const match = /^(\d{1,2})(?:-(\d{1,2}))?$/.exec(part)
    if (!match) return []
    const first = Number(match[1]), last = Number(match[2] || match[1])
    if (first < 1 || last < first || last > 24) return []
    for (let n = first; n <= last; n++) numbers.add(n)
  }
  const blocks = []
  for (const n of [...numbers].sort((a, b) => a - b)) {
    const previous = blocks.at(-1)
    if (previous && previous[1] === n - 1) previous[1] = n
    else blocks.push([n, n])
  }
  return blocks
}

function periodLabel(first, last) { return first === last ? String(first) : first + '-' + last }

function addLesson(tbody, lesson) {
  const row = tbody.insertRow()
  const fields = [
    ['courseName','课程名称'], ['weekday','星期'], ['weeks','周次'], ['periods','节次'],
    ['room','上课地点'], ['teacher','教师'],
  ]
  for (const [key, label] of fields) {
    const cell = row.insertCell()
    cell.dataset.label = label
    const input = document.createElement(key === 'weekday' ? 'select' : 'input')
    input.name = key
    input.setAttribute('aria-label', label)
    input.required = !['room','teacher'].includes(key)
    if (key === 'weekday') {
      input.add(new Option('请选择',''))
      weekdays.forEach((day, i) => input.add(new Option('周'+day,String(i+1))))
    }
    input.value = lesson[key] ?? ''
    cell.append(input)
  }
  const remove = document.createElement('button')
  remove.type = 'button'
  remove.className = 'ghost'
  remove.dataset.removeLesson = ''
  remove.textContent = '移除'
  row.insertCell().append(remove)
  return row
}

export function installCourseImageImport({api, loadCourses}) {
  const $ = id => document.getElementById(id)
  const fileInput = $('courseImageFile')
  const recognize = $('recognizeCourseImage')
  const form = $('courseImageForm')
  const tbody = $('courseImageLessons')
  const times = $('courseImageTimes')
  const status = $('courseImageFeedback')
  const evidence = installCourseEvidence(form,tbody,controls)
  let file = null, previewUrl = '', busy = false, revision = 0
  // Preserve the operator's changes when another lesson using the same block is edited.
  const clocks = new Map()

  function controls() {
    $('courseImageSource').disabled = $('courseImageFields').disabled = busy
    recognize.disabled = !file || busy || !form.hidden
    $('confirmCourseImage').disabled = busy || !tbody.rows.length || evidence.pending
  }
  function clearPreview() {
    revision++
    busy = false
    file = null
    if (previewUrl) URL.revokeObjectURL(previewUrl)
    previewUrl = ''
    $('courseImagePreview').removeAttribute('src')
    $('courseImageOriginal').hidden = true
    $('courseImageOriginal').open = false
    evidence.clear()
    tbody.replaceChildren()
    times.replaceChildren()
    clocks.clear()
    form.reset()
    form.elements.startDate.setCustomValidity('')
    form.hidden = true
    status.textContent = ''
    controls()
  }
  function discard() {
    clearPreview()
    fileInput.value = ''
  }
  fileInput.onchange = () => {
    clearPreview()
    const selected = fileInput.files[0]
    if (!selected) return
    if (!imageTypes.includes(selected.type) || !selected.size || selected.size > 5 * 1024 * 1024) {
      status.textContent = '请选择 5 MB 以内的 PNG、JPG 或 WebP 图片。'
      return
    }
    file = selected
    previewUrl = URL.createObjectURL(file)
    $('courseImagePreview').src = previewUrl
    $('courseImageOriginal').hidden = false
    controls()
  }

  function findBoundary(period, field) {
    const values = new Set()
    for (const [key, clock] of clocks) {
      const [first, last = first] = key.split('-').map(Number)
      if ((field === 'start' ? first : last) === period && clock[field]) values.add(clock[field])
    }
    return values.size === 1 ? [...values][0] : ''
  }
  function rememberTimes() {
    for (const row of times.children) {
      clocks.set(row.dataset.periods, {start:row.querySelector('[name="start"]').value, end:row.querySelector('[name="end"]').value})
    }
  }
  function refreshTimes() {
    rememberTimes()
    const blocks = new Map()
    for (const input of tbody.querySelectorAll('[name="periods"]')) {
      const parsed = periodBlocks(input.value)
      input.setCustomValidity(input.value && !parsed.length ? '请填写节次，例如 1-2 或 3,4,5。' : '')
      for (const [first, last] of parsed) blocks.set(periodLabel(first,last), [first,last])
    }
    times.replaceChildren()
    for (const [key, [first,last]] of [...blocks].sort((a,b) => a[1][0]-b[1][0] || a[1][1]-b[1][1])) {
      const row = document.createElement('div')
      row.className = 'course-image-clock'
      row.dataset.periods = key
      const heading = document.createElement('strong')
      heading.textContent = '第 '+key+' 节'
      row.append(heading)
      for (const field of ['start','end']) {
        const label = document.createElement('label')
        label.textContent = field === 'start' ? '开始' : '结束'
        const input = document.createElement('input')
        input.type = 'time'
        input.name = field
        input.required = true
        input.setAttribute('aria-label', heading.textContent + label.textContent + '时间')
        input.value = clocks.get(key)?.[field] ?? findBoundary(field === 'start' ? first : last, field)
        label.append(input)
        row.append(label)
      }
      times.append(row)
    }
    controls()
  }

  recognize.onclick = async () => {
    if (busy || !file || !form.hidden) return
    const version = revision
    busy = true
    controls()
    status.textContent = '正在识别课表…'
    try {
      const image = await readImage(file)
      if (version !== revision) return
      const draft = await api('/courses/image/recognize', {method:'POST',body:JSON.stringify({image})})
      if (version !== revision) return
      form.elements.semesterName.value = draft.semesterName || ''
      form.elements.startDate.value = draft.startDate || ''
      for (const entry of draft.periodTimes || []) {
        const [block] = periodBlocks(entry.periods ?? entry.period)
        if (block) clocks.set(periodLabel(...block), {start:entry.start,end:entry.end})
      }
      for (const lesson of draft.lessons) addLesson(tbody,lesson)
      evidence.load(draft,previewUrl)
      refreshTimes()
      status.textContent = '已识别 '+draft.lessons.length+' 条课程安排，请对照原图核对。'
      form.hidden = false
    } catch (error) {
      if (version === revision) status.textContent = error.message
    } finally {
      if (version === revision) { busy = false; controls() }
    }
  }

  $('addCourseImageLesson').onclick = () => {
    addLesson(tbody,{}).querySelector('input').focus()
    controls()
  }
  tbody.onclick = event => {
    if (!event.target.closest('[data-remove-lesson]')) return
    const row = event.target.closest('tr')
    row.remove()
    evidence.remove(row)
    refreshTimes()
  }
  tbody.onchange = event => { if (event.target.name === 'periods') refreshTimes() }
  $('discardCourseImage').onclick = discard
  form.oninput = event => {
    event.target.setCustomValidity?.('')
    evidence.changed(event.target)
    const clock = event.target.closest('.course-image-clock')
    if (clock) clock.querySelector('[name="end"]').setCustomValidity('')
  }
  form.onsubmit = async event => {
    event.preventDefault()
    if (busy || form.hidden || !tbody.rows.length || evidence.pending) return
    refreshTimes()
    const startDate = form.elements.startDate
    if (startDate.value && new Date(startDate.value+'T00:00:00Z').getUTCDay() !== 1) startDate.setCustomValidity('请选择第一教学周的周一。')
    const periodTimes = [...times.children].map(row => {
      const start = row.querySelector('[name="start"]'), end = row.querySelector('[name="end"]')
      end.setCustomValidity(start.value && end.value && start.value >= end.value ? '下课时间应晚于上课时间。' : '')
      return {periods:row.dataset.periods, start:start.value, end:end.value}
    })
    if (!form.reportValidity()) return
    const lessons = [...tbody.rows].map(row => {
      const lesson = Object.fromEntries([...row.querySelectorAll('input,select')].map(el => [el.name, el.value.trim()]))
      lesson.weekday = Number(lesson.weekday)
      lesson.periods = periodBlocks(lesson.periods).map(block => periodLabel(...block)).join(',')
      return lesson
    })
    const payload = {semesterName:form.elements.semesterName.value.trim(),startDate:startDate.value,lessons,periodTimes}
    const version = revision
    busy = true
    controls()
    status.textContent = '正在导入课表…'
    try {
      const result = await api('/courses/image/import',{method:'POST',body:JSON.stringify(payload)})
      if (version !== revision) return
      discard()
      status.textContent = `导入完成，新增 ${result.added} 条、更新 ${result.updated} 条、跳过 ${result.skipped} 条上课记录。`
      await loadCourses()
    } catch (error) {
      if (version === revision) status.textContent = error.message
    } finally {
      if (version === revision) { busy = false; controls() }
    }
  }
  return {discard}
}
