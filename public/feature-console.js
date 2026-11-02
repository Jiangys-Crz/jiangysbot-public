export function installFeatureConsole({ $, $$, api, notice, escapeHtml, loadCourses }) {
  $('[data-path="bot.maxSentenceLength"]').max = '60'
  $('[data-path="bot.maxSentenceLength"]').parentElement.firstChild.textContent = '每句最大字数（默认 15 字）'
  $('[data-path="bot.maxSentenceLength"]').parentElement.insertAdjacentHTML('afterend', '<label>每次最多回复句数（1～3）<input type="number" min="1" max="3" data-path="bot.maxReplySentences"></label><p class="field-help">AI 聊天每次回复 1～3 句短消息；课表、天气定时推送等完整通知保持完整。</p>')
  $('[data-path="weather.timeoutMs"]').closest('.form-grid').insertAdjacentHTML('beforeend', `<label class="toggle"><input type="checkbox" data-path="weather.remindersEnabled"><span></span>每日天气推送</label><p>每天 08:00 发送当天的天气，21:30 发送第二天的天气，均按中国时间。城市留空时使用该 QQ 保存的位置。重启后在当前时段补发，成功发送后不会重复。</p><div class="list-editor weather-subscriptions" data-path="weather.subscriptions" data-list-editor data-entry="weather-subscription" role="group" aria-label="天气订阅 QQ 与城市"></div>`)
  $('#page-ai').insertAdjacentHTML('beforeend', `<article class="card form-card"><h3>图片与表情包识别</h3><p>填写支持图片输入的模型名称。地址和密钥留空时沿用主模型；纯文字模型无法看图。识别结果会参与聊天，也可为上传的表情包生成标签。</p><div class="form-grid"><label class="toggle full"><input type="checkbox" data-path="vision.enabled"><span></span>启用图片与表情包识别</label><label>看图模型 API 地址<input data-path="vision.baseUrl" placeholder="留空沿用主模型地址"></label><label>看图模型名称<input data-path="vision.model" placeholder="填写支持图片输入的模型"></label><label class="full">看图模型 API Key<input type="password" data-path="vision.apiKey" placeholder="留空沿用主模型 Key"></label><label>每条消息最多识别图片数<input type="number" min="1" max="5" data-path="vision.maxImages"></label><label>识别超时（毫秒）<input type="number" min="1000" max="120000" data-path="vision.timeoutMs"></label></div></article>`)
  $('#page-schedule .schedule-data').insertAdjacentHTML('beforebegin', `<article class="card form-card"><h3>课表调休</h3><p>指定某天上另一天的课，将替换该天原有课程。参照日自身不变；两天互换时分别添加两条。参照日没有课程时，调休日也无课，考试保持原安排。</p><form id="adjustmentForm"><div class="form-grid"><label>调休上课日期<input type="date" id="adjustmentDate" required></label><label>上哪一天的课<input type="date" id="adjustmentSource" required></label></div><div class="actions"><button type="submit" class="secondary">保存调休安排</button></div></form><p class="field-help">启用课程提醒后，会向课表白名单发送调休课表。调休通知、前晚汇总和课前提醒均明确标注“调休”。同一天再次保存会更新安排并重新通知。</p><div id="adjustmentList" class="table"></div></article>`)
  $('#nav [data-page="features"]').insertAdjacentHTML('beforebegin', '<button data-page="memes"><span>☺</span>表情包管理</button>')
  $('#page-features').insertAdjacentHTML('beforebegin', `<section class="page" id="page-memes"><div class="section-title"><p>批量上传、自动编号并编辑标签与含义；现有素材通过 NapCat 按 QQ 收藏表情样式发送。</p></div><div class="grid two"><article class="card form-card"><h3>表情包回复</h3><div class="form-grid single"><label class="toggle"><input type="checkbox" data-path="memes.enabled"><span></span>群聊与私聊回复均可发送表情包</label><label>表情包回复概率（%）<input type="number" min="0" max="100" step="any" data-path="memes.probability" data-percent></label><p>0% 不随机配图，100% 表示每次聊天回复都发送表情包；主动索要表情包时直接发送。发送时会选择最符合语境的一张，没有完全匹配的也选择最接近的。编号与标签保留，库中需有已启用且标签、含义完整的表情包。</p></div></article><article class="card form-card"><h3>批量上传</h3><div class="form-grid single"><label>选择表情包（PNG / JPEG / GIF / WebP）<input type="file" id="memeFiles" multiple accept="image/png,image/jpeg,image/gif,image/webp"></label><label class="toggle"><input type="checkbox" id="memeAutoAnalyze" checked><span></span>上传后自动生成标签和含义</label><p>每批最多 30 张，单张最多 5MB。自动标注需要先保存看图模型配置；也可手动编辑。重复图片沿用已有编号，删除后编号不复用。</p><button class="secondary" id="uploadMemes" type="button">上传表情包</button><p id="memeUploadStatus" role="status" aria-live="polite"></p></div></article></div><article class="card form-card"><div class="card-head"><div><h3>表情包库</h3><p id="memeCount">标签与含义均填写后，才会参与语境选择。</p></div><div class="actions"><input id="memeSearch" placeholder="搜索编号、标签或含义" aria-label="搜索表情包"><button class="ghost" id="refreshMemes">刷新</button></div></div><div id="memeList" class="meme-grid"></div></article></section>`)

  let memes = []
  function renderMemes() {
    const query = $('#memeSearch').value.trim().toLowerCase()
    const filtered = memes.filter((item) => `${item.id} ${item.name} ${item.tags.join(' ')} ${item.meaning}`.toLowerCase().includes(query))
    $('#memeCount').textContent = `共 ${memes.length} 张 · 标签与含义均填写后才会参与语境选择`
    $('#memeList').innerHTML = filtered.map((item) => `<form class="meme-card" data-id="${item.id}"><div class="meme-preview"><img src="${item.url}" alt="${escapeHtml(item.name)}" loading="lazy"><strong>#${item.id}</strong></div><label>名称<input name="name" maxlength="100" value="${escapeHtml(item.name)}"></label><label>标签（逗号分隔）<input name="tags" value="${escapeHtml(item.tags.join('，'))}" placeholder="开心，赞同，庆祝"></label><label>含义与适用语境<textarea name="meaning" maxlength="1000" rows="3" placeholder="描述画面、情绪及适合使用的场景">${escapeHtml(item.meaning)}</textarea></label><label class="toggle"><input name="enabled" type="checkbox" ${item.enabled ? 'checked' : ''}><span></span>启用</label><div class="actions"><button class="secondary" type="submit">保存</button><button class="ghost" type="button" data-action="analyze">自动标注</button><button class="ghost danger" type="button" data-action="delete">删除</button></div></form>`).join('') || '<div class="empty">暂无匹配的表情包</div>'
  }
  async function loadMemes() { try { memes = await api('/memes'); renderMemes() } catch (error) { notice(error.message, true) } }
  $('#memeSearch').oninput = renderMemes; $('#refreshMemes').onclick = loadMemes
  $('#memeList').onsubmit = async (event) => {
    event.preventDefault(); const form = event.target; const button = form.querySelector('[type="submit"]'); button.disabled = true
    try {
      const values = new FormData(form)
      const result = await api(`/memes/${form.dataset.id}`, { method: 'PUT', body: JSON.stringify({ name: values.get('name'), tags: values.get('tags'), meaning: values.get('meaning'), enabled: values.has('enabled') }) })
      memes = memes.map((item) => item.id === result.id ? result : item); notice('表情包已保存')
    } catch (error) { notice(error.message, true) } finally { button.disabled = false }
  }
  $('#memeList').onclick = async (event) => {
    const button = event.target.closest('button[data-action]'); if (!button) return
    const form = button.closest('form'); const deleting = button.dataset.action === 'delete'
    button.disabled = true
    try {
      await api(`/memes/${form.dataset.id}${deleting ? '' : '/analyze'}`, { method: deleting ? 'DELETE' : 'POST', ...(deleting ? {} : { body: '{}' }) })
      await loadMemes(); notice(deleting ? '表情包已删除' : '标签与含义已生成')
    } catch (error) { notice(error.message, true) } finally { button.disabled = false }
  }
  $('#uploadMemes').onclick = async () => {
    const files = [...$('#memeFiles').files]
    if (!files.length || files.length > 30) return notice('每批请选择 1～30 张表情包', true)
    if (files.some((file) => !/^image\/(png|jpeg|gif|webp)$/.test(file.type) || file.size > 5 * 1024 * 1024)) return notice('只支持 PNG/JPEG/GIF/WebP，且单张不能超过 5MB', true)
    const button = $('#uploadMemes'); button.disabled = true
    const auto = $('#memeAutoAnalyze').checked; let uploaded = 0; let untagged = 0; const failures = []
    try {
      for (const [index, file] of files.entries()) {
        $('#memeUploadStatus').textContent = `正在处理 ${index + 1}/${files.length}：${file.name}`
        try {
          const image = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = () => reject(new Error('图片读取失败')); reader.readAsDataURL(file) })
          const [item] = await api('/memes/batch', { method: 'POST', body: JSON.stringify({ items: [{ image, name: file.name.replace(/\.[^.]+$/, '') }] }) })
          uploaded += 1
          if (auto && (!item.tags.length || !item.meaning)) {
            try { await api(`/memes/${item.id}/analyze`, { method: 'POST', body: '{}' }) }
            catch (error) { untagged += 1; failures.push(`#${item.id} 标注失败：${error.message}`) }
          }
        } catch (error) { failures.push(`${file.name}：${error.message}`) }
      }
      $('#memeFiles').value = ''; await loadMemes()
      $('#memeUploadStatus').textContent = `已导入 ${uploaded}/${files.length} 张${untagged ? `，其中 ${untagged} 张需要手动填写标签和含义` : ''}。${failures.join('；')}`
      notice(`已导入 ${uploaded} 张表情包`, Boolean(failures.length))
    } finally { button.disabled = false }
  }
  $('#adjustmentForm').onsubmit = async (event) => {
    event.preventDefault(); const button = event.target.querySelector('button'); button.disabled = true
    try { await api(`/courses/adjustments/${$('#adjustmentDate').value}`, { method: 'PUT', body: JSON.stringify({ sourceDate: $('#adjustmentSource').value }) }); await loadCourses(); notice('调休安排已保存，将按提醒设置发送调休课表') }
    catch (error) { notice(error.message, true) } finally { button.disabled = false }
  }
  function renderAdjustments(data) {
    $('#adjustmentList').innerHTML = (data.adjustments || []).map((item) => `<div class="table-row"><strong>${escapeHtml(item.date)} 调休</strong><span>上 ${escapeHtml(item.sourceDate)} 的课</span><button type="button" class="ghost" data-date="${escapeHtml(item.date)}">恢复原课表</button></div>`).join('') || '<div class="empty">暂无调休安排</div>'
  }
  $('#adjustmentList').onclick = async (event) => {
    const button = event.target.closest('button[data-date]'); if (!button) return
    button.disabled = true
    try { await api(`/courses/adjustments/${button.dataset.date}`, { method: 'DELETE' }); await loadCourses(); notice('已恢复该日原课表') } catch (error) { notice(error.message, true); button.disabled = false }
  }
  return { loadMemes, renderAdjustments }
}
