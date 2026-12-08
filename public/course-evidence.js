const fieldLabels = {
  semesterName:'学期名称', startDate:'第一周周一', courseName:'课程名称', weekday:'星期',
  weeks:'教学周次', periods:'上课节次', room:'教室', teacher:'教师', overview:'整张课表',
}

function drawExcerpts(photo, boxes, container) {
  container.replaceChildren()
  if (!photo.complete || !photo.naturalWidth) return
  for (const [x,y,w,h] of boxes) {
    // Keep adjacent text as context and mark the original bounds inside the crop.
    const iw = photo.naturalWidth, ih = photo.naturalHeight
    const left = Math.max(0,x*iw-10), top = Math.max(0,y*ih-8)
    const width = Math.min(iw,(x+w)*iw+10)-left, height = Math.min(ih,(y+h)*ih+8)-top
    const scale = Math.min(2,1000/width,210/height)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1,Math.round(width*scale))
    canvas.height = Math.max(1,Math.round(height*scale))
    canvas.setAttribute('aria-label','疑问字段的原图局部')
    const ctx = canvas.getContext('2d')
    if (!ctx) continue
    ctx.drawImage(photo,left,top,width,height,0,0,canvas.width,canvas.height)
    ctx.strokeStyle = '#b45005'
    ctx.lineWidth = 2
    ctx.strokeRect((x*iw-left)*scale,(y*ih-top)*scale,w*iw*scale,h*ih*scale)
    container.append(canvas)
  }
}

export function installCourseEvidence(form, tbody, onUpdate) {
  const $ = id => document.getElementById(id)
  const list = $('courseImageWarnings'), dialog = $('courseEvidenceDialog')
  const photo = $('courseEvidencePhoto'), editor = $('courseEvidenceField')
  const outline = $('courseEvidenceBoxes'), crops = $('courseEvidenceCrops')
  let items = [], active = null

  function caption(item) {
    if (!item.row) return fieldLabels[item.field] || '课表'
    const name = item.row.querySelector('[name="courseName"]').value || '课程'
    return '第 '+(item.row.sectionRowIndex+1)+' 项 · '+name+' · '+fieldLabels[item.field]
  }

  function render() {
    list.replaceChildren()
    for (const item of items) {
      const line = document.createElement('li')
      const label = document.createElement('span')
      label.textContent = caption(item)+'　'+item.reason
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'ghost'
      button.textContent = item.checked ? '已确认 · 查看' : '对照原图'
      button.setAttribute('aria-label',button.textContent+'，'+caption(item))
      button.onclick = () => show(item)
      line.append(label,button)
      list.append(line)
    }
    list.hidden = !items.length
    onUpdate()
  }

  function show(item) {
    active = item
    $('courseEvidenceTitle').textContent = caption(item)
    $('courseEvidenceReason').textContent = item.reason
    $('courseEvidenceLocation').textContent = !item.boxes.length ? '缺少可靠的位置，请查看整张课表。' :
      item.source === 'model' ? '高亮框为看图模型估计的位置，请核对原文。' :
      item.source === 'ocr-blocks' ? '高亮框是模型选出的文字块，请核对是否对应这门课程。' : '高亮框为原图中对应的文字区域。'
    $('courseEvidenceOverview').open = !item.boxes.length
    outline.replaceChildren()
    for (const [x,y,w,h] of item.boxes) {
      const mark = document.createElement('span')
      Object.assign(mark.style,{left:x*100+'%',top:y*100+'%',width:w*100+'%',height:h*100+'%'})
      outline.append(mark)
    }
    drawExcerpts(photo,item.boxes,crops)
    editor.replaceChildren()
    if (item.input) {
      const input = item.input.cloneNode(true)
      input.removeAttribute('id')
      input.value = item.input.value
      editor.append(fieldLabels[item.field],input)
    }
    editor.hidden = !item.input
    dialog.showModal()
  }

  photo.onload = () => { if (active) drawExcerpts(photo,active.boxes,crops) }
  $('closeCourseEvidence').onclick = () => dialog.close()
  $('confirmCourseEvidence').onclick = () => {
    if (!active) return
    const item = active
    if (item.input) {
      const input = editor.querySelector('input,select')
      if (item.field === 'startDate') {
        const weekday = new Date(input.value+'T00:00:00Z').getUTCDay()
        input.setCustomValidity(input.value && weekday !== 1 ? '请选择第一教学周的周一。' : '')
      }
      if (!input.reportValidity()) return
      if (input.value !== item.input.value) {
        item.input.value = input.value
        item.input.dispatchEvent(new Event('input',{bubbles:true}))
        item.input.dispatchEvent(new Event('change',{bubbles:true}))
      }
    }
    item.checked = true
    dialog.close()
    render()
    list.querySelectorAll('button')[items.indexOf(item)]?.focus()
  }
  dialog.onclose = () => { if (!dialog.open) active = null }

  return {
    get pending() { return items.some(item=>!item.checked) },
    load(draft,url) {
      photo.src = url
      // Keep row references so removing a preceding row cannot shift another review.
      const reviews = draft.reviews || (draft.warnings || []).map(reason=>({reason,field:'overview'}))
      items = reviews.map(review=>{
        const row = Number.isInteger(review.lessonIndex) ? tbody.rows[review.lessonIndex] : null
        const input = row ? row.querySelector('[name="'+review.field+'"]') : form.elements.namedItem(review.field)
        return {...review,row,input,boxes:review.boxes || [],checked:false}
      })
      render()
    },
    changed(input) {
      let changed = false
      for (const item of items) {
        if (item.input === input && item.checked) { item.checked = false; changed = true }
      }
      if (changed) render()
    },
    remove(row) { items = items.filter(item=>item.row!==row); render() },
    clear() {
      if (dialog.open) dialog.close()
      active = null
      items = []
      photo.removeAttribute('src')
      crops.replaceChildren()
      outline.replaceChildren()
      editor.replaceChildren()
      list.replaceChildren()
      list.hidden = true
    },
  }
}
