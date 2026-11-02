const state = { config: null, status: null, logs: [], users: [], selectedUsers: new Set(), courses: null, knowledgeBase: null, reminders: [], scheduledTasks: [], editingReminderId: null, editingScheduledTaskId: null, level: 'all' }
import { installFeatureConsole } from './feature-console.js'
const LOG_IDLE_RETURN_MS = 15000
let logReturnTimer = null
let csrfToken = ''
let eventsSource = null
const AUTH_PATHS = new Set(['/auth/status', '/auth/login', '/auth/logout'])
const $ = (selector) => document.querySelector(selector)
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)]
const titles = { overview: '运行概览', connection: '连接设置', persona: '人格设置', chat: '聊天设置', ai: 'AI 模型', memory: '记忆与好感度', knowledge: '知识库', memes: '表情包管理', features: '扩展功能', schedule: '课表设置', users: '用户数据', logs: '实时日志' }

async function api(path, options = {}) {
  const method = (options.method || 'GET').toUpperCase()
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) }
  if (csrfToken) headers['x-csrf-token'] = csrfToken
  const response = await fetch(`/api${path}`, { ...options, method, headers })
  const data = await response.json().catch(() => ({}))
  if (response.status === 401 && !AUTH_PATHS.has(path)) { showLoginScreen('登录状态已过期，请重新登录'); throw new Error(data.error || '请先登录管理后台') }
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`)
  return data
}
function showScreen(which) { $('#authScreen').hidden = which !== 'auth'; $('#consoleShell').hidden = which !== 'console' }
function authError(message) { const box = $('#authError'); box.textContent = message || ''; box.hidden = !message }
function showLoginScreen(message) {
  stopEvents(); csrfToken = ''
  $('#authTitle').textContent = '登录管理后台'; $('#authDescription').textContent = '输入本次服务启动生成的登录令牌。'; $('#authSubmit').textContent = '登录'
  $('#authToken').value = ''
  showScreen('auth'); authError(message || '')
  if (!message) setTimeout(() => $('#authToken').focus(), 0)
}
function enterConsole() {
  showScreen('console'); authError('')
  startEvents(); load(); go('overview')
}
function startEvents() {
  if (eventsSource) return
  eventsSource = new EventSource('/api/events')
  eventsSource.addEventListener('status', (event) => { state.status = JSON.parse(event.data); renderStatus() })
  eventsSource.addEventListener('log', (event) => { state.logs.push(JSON.parse(event.data)); state.logs = state.logs.slice(-500); renderLogs(); scheduleLogReturn() })
}
function stopEvents() { if (eventsSource) { eventsSource.close(); eventsSource = null } }
function get(object, path) { return path.split('.').reduce((value, key) => value?.[key], object) }
function set(object, path, value) { const parts = path.split('.'); let target = object; for (const key of parts.slice(0, -1)) target = target[key] ??= {}; target[parts.at(-1)] = value }
function notice(message, error = false) { const box = $('#notice'); box.textContent = message; box.className = `notice${error ? ' error' : ''}`; box.hidden = false; clearTimeout(notice.timer); notice.timer = setTimeout(() => { box.hidden = true }, 3200) }
function valueOf(input) { if (input.type === 'checkbox') return input.checked; if (input.type === 'number') return Number(input.value) / (input.hasAttribute('data-percent') ? 100 : 1); return input.value }
function parseQqRemark(value) {
  const text = String(value ?? '').trim(); const match = text.match(/^(\d{5,})(?:\s*[:：]\s*(.*))?$/)
  return match ? { qq: match[1], remark: String(match[2] || '').trim() } : { qq: text, remark: '' }
}
// 白名单条目格式：QQ号[:备注][:每日上限]
function parseQqAllow(value) {
  const text = String(value ?? '').trim().replace(/[：]/g, ':')
  const match = text.match(/^(\d{5,})(?::(.*))?$/)
  if (!match) return { qq: text, remark: '', limit: '' }
  let rest = String(match[2] || '').trim(); let limit = ''
  if (/^\d+$/.test(rest)) { limit = rest; rest = '' }
  else {
    const last = rest.lastIndexOf(':'); const tail = last >= 0 ? rest.slice(last + 1) : ''
    if (last >= 0 && /^\d+$/.test(tail)) { limit = tail; rest = rest.slice(0, last).trim() }
  }
  return { qq: match[1], remark: rest, limit }
}
function appendListEditorRow(editor, value = '') {
  const row = document.createElement('div'); row.className = 'list-editor-row'
  let input
  if (editor.dataset.entry === 'qq-allow') {
    const entry = parseQqAllow(value)
    input = document.createElement('input'); input.type = 'text'; input.className = 'list-editor-input list-editor-qq'; input.value = entry.qq; input.placeholder = 'QQ 号'; input.inputMode = 'numeric'; input.autocomplete = 'off'
    const remark = document.createElement('input'); remark.type = 'text'; remark.className = 'list-editor-input list-editor-remark'; remark.value = entry.remark; remark.placeholder = '备注（可选）'; remark.autocomplete = 'off'
    const limit = document.createElement('input'); limit.type = 'number'; limit.min = '0'; limit.step = '1'; limit.className = 'list-editor-input list-editor-limit'; limit.value = entry.limit; limit.placeholder = '上限（空=全局）'; limit.autocomplete = 'off'
    row.append(input, remark, limit)
  } else if (editor.dataset.entry === 'qq-remark') {
    const entry = parseQqRemark(value)
    input = document.createElement('input'); input.type = 'text'; input.className = 'list-editor-input list-editor-qq'; input.value = entry.qq; input.placeholder = 'QQ 号'; input.inputMode = 'numeric'; input.autocomplete = 'off'
    const remark = document.createElement('input'); remark.type = 'text'; remark.className = 'list-editor-input list-editor-remark'; remark.value = entry.remark; remark.placeholder = '备注（可选）'; remark.autocomplete = 'off'
    row.append(input, remark)
  } else if (editor.dataset.entry === 'weather-subscription') {
    const entry = value && typeof value === 'object' ? value : { userId: '', city: '', enabled: true }
    const qqLabel = document.createElement('label'); qqLabel.textContent = '接收 QQ'
    input = document.createElement('input'); input.className = 'weather-qq'; input.value = entry.userId || ''; input.placeholder = 'QQ 号'; input.inputMode = 'numeric'; input.required = true; input.pattern = '[1-9][0-9]{4,}'
    const cityLabel = document.createElement('label'); cityLabel.textContent = '城市'
    const city = document.createElement('input'); city.className = 'weather-city'; city.value = entry.city || ''; city.placeholder = '留空使用用户位置'; city.maxLength = 60
    const enabledLabel = document.createElement('label'); enabledLabel.className = 'weather-enabled-label'
    const enabled = document.createElement('input'); enabled.type = 'checkbox'; enabled.className = 'weather-enabled'; enabled.checked = entry.enabled !== false
    qqLabel.append(input); cityLabel.append(city); enabledLabel.append(enabled, '启用'); row.append(qqLabel, cityLabel, enabledLabel)
  } else if (editor.dataset.entry === 'random-reply-group') {
    const entry = value && typeof value === 'object' ? value : { groupId: '', probability: 0.1 }
    const groupLabel = document.createElement('label'); groupLabel.textContent = '群号'
    input = document.createElement('input'); input.type = 'text'; input.className = 'list-editor-input list-editor-group-id'; input.value = String(entry.groupId ?? ''); input.placeholder = '输入群号'; input.inputMode = 'numeric'; input.autocomplete = 'off'; input.required = true; input.pattern = '[1-9][0-9]*'
    const probabilityLabel = document.createElement('label'); probabilityLabel.textContent = '回复概率（%）'
    const probability = document.createElement('input'); probability.type = 'number'; probability.className = 'list-editor-input list-editor-probability'; probability.min = '0'; probability.max = '100'; probability.step = 'any'; probability.required = true; probability.value = typeof entry.probability === 'number' && Number.isFinite(entry.probability) ? Number((entry.probability * 100).toPrecision(15)) : ''; probability.placeholder = '0~100'
    groupLabel.append(input); probabilityLabel.append(probability); row.append(groupLabel, probabilityLabel)
  } else {
    input = document.createElement('input'); input.type = 'text'; input.className = 'list-editor-input'; input.value = String(value); input.placeholder = editor.dataset.placeholder || '输入内容'; input.autocomplete = 'off'
    row.append(input)
  }
  const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'ghost list-editor-remove'; remove.textContent = '删除'; remove.setAttribute('aria-label', '删除此项')
  remove.onclick = () => row.remove()
  row.append(remove); editor.querySelector('.list-editor-add').before(row)
  return input
}
function renderListEditor(editor, values) {
  editor.replaceChildren()
  const add = document.createElement('button'); add.type = 'button'; add.className = 'ghost list-editor-add'; add.textContent = editor.dataset.entry === 'random-reply-group' ? '添加群聊' : '添加'
  add.onclick = () => appendListEditorRow(editor).focus()
  editor.append(add)
  const items = Array.isArray(values) ? values : []
  items.forEach((value) => appendListEditorRow(editor, value))
}
function listEditorValues(editor) {
  if (editor.dataset.entry === 'weather-subscription') return $$('.list-editor-row', editor).map((row) => ({ userId: row.querySelector('.weather-qq').value.trim(), city: row.querySelector('.weather-city').value.trim(), enabled: row.querySelector('.weather-enabled').checked }))
  if (editor.dataset.entry === 'random-reply-group') {
    const seen = new Set()
    return $$('.list-editor-row', editor).map((row, index) => {
      const groupInput = row.querySelector('.list-editor-group-id'); const probabilityInput = row.querySelector('.list-editor-probability')
      const groupId = groupInput.value.trim(); const percentText = probabilityInput.value.trim(); const percent = Number(percentText)
      const invalid = (input, message) => { input.focus(); throw new Error(`随机回复第 ${index + 1} 行：${message}`) }
      if (!/^[1-9]\d*$/.test(groupId)) invalid(groupInput, '请填写有效群号（不含空格、字母或前导零）')
      if (seen.has(groupId)) invalid(groupInput, `群号 ${groupId} 已重复，请只保留一项`)
      if (percentText === '' || !Number.isFinite(percent) || percent < 0 || percent > 100) invalid(probabilityInput, '回复概率必须填写 0 到 100 之间的数字')
      seen.add(groupId)
      return { groupId, probability: percent / 100 }
    })
  }
  if (editor.dataset.entry === 'qq-allow') return $$('.list-editor-row', editor).map((row) => {
    const qq = row.querySelector('.list-editor-qq').value.trim(); const remark = row.querySelector('.list-editor-remark').value.trim(); const limit = row.querySelector('.list-editor-limit').value.trim()
    return qq ? `${qq}${remark ? `:${remark}` : ''}${limit !== '' ? `:${limit}` : ''}` : ''
  }).filter(Boolean)
  if (editor.dataset.entry === 'qq-remark') return $$('.list-editor-row', editor).map((row) => {
    const qq = row.querySelector('.list-editor-qq').value.trim(); const remark = row.querySelector('.list-editor-remark').value.trim()
    return qq ? (remark ? `${qq}:${remark}` : qq) : ''
  }).filter(Boolean)
  return $$('.list-editor-input', editor).map((input) => input.value.trim()).filter(Boolean)
}
function fillConfig() {
  $$('[data-path]:not([data-list-editor])').forEach((input) => { const value = get(state.config, input.dataset.path); if (input.type === 'checkbox') input.checked = Boolean(value); else input.value = value == null ? '' : input.hasAttribute('data-percent') ? Number((value * 100).toPrecision(12)) : value })
  $$('[data-list-editor]').forEach((editor) => renderListEditor(editor, get(state.config, editor.dataset.path)))
}
function collectConfig() { const result = {}; $$('[data-path]:not([data-list-editor])').forEach((input) => set(result, input.dataset.path, valueOf(input))); $$('[data-list-editor]').forEach((editor) => set(result, editor.dataset.path, listEditorValues(editor))); return result }

async function load() {
  try { const [config, status, logs] = await Promise.all([api('/config'), api('/status'), api('/logs?limit=500')]); state.config = config; state.status = status; state.logs = logs; fillConfig(); renderStatus(); renderLogs() } catch (error) { notice(error.message, true) }
}
function renderStatus() {
  const s = state.status; if (!s) return; const online = s.napcat.connected
  const identity = online ? s.napcat.self || {} : {}; const botName = identity.nickname || (online ? '等待账号信息' : 'NapCat 未连接'); const botId = identity.user_id ? String(identity.user_id) : '等待账号信息'
  $('#sideDot').className = online ? 'online' : 'offline'; $('#sideStatus').textContent = online ? '已连接' : '未连接'
  $('#overviewName').textContent = botName; $('#overviewId').textContent = botId; renderNapCatAvatar(identity, online); $('#overviewDot').className = online ? 'online' : 'offline'
  $('#systemNapCat').textContent = online ? '已连接' : '未连接'; $('#systemNapCat').className = online ? 'good' : 'bad'; $('#systemVersion').textContent = s.version || '—'; $('#systemNode').textContent = s.system?.node || '—'; $('#systemPlatform').textContent = s.system ? `${s.system.platform} ${s.system.arch}\n${s.system.release}` : '—'; $('#systemUptime').textContent = formatDuration(s.system?.uptime)
  $('#cpuModel').textContent = s.system?.cpuModel || 'unknown'; $('#cpuCores').textContent = s.system?.cpuCores ?? '—'; $('#cpuUsageText').textContent = formatPercent(s.system?.cpuUsage)
  $('#memoryTotal').textContent = formatBytes(s.system?.memoryTotal); $('#memoryUsed').textContent = formatBytes(s.system?.memoryUsed); $('#processMemory').textContent = formatBytes(s.system?.processMemory)
  setGauge('#cpuGauge', '#cpuGaugeValue', s.system?.cpuUsage); setGauge('#memoryGauge', '#memoryGaugeValue', s.system?.memoryPercent)
  $('#statConnection').textContent = online ? 1 : 0; $('#statMessages').textContent = s.runtime.messages || 0; $('#statReplies').textContent = s.runtime.replies || 0; $('#statContexts').textContent = s.service.contexts || 0; $('#statReminders').textContent = s.service.reminders || 0
}
function renderNapCatAvatar(identity, online) {
  const avatar = $('#overviewAvatar'); const fallback = $('#overviewAvatarFallback'); const userId = identity?.user_id
  const avatarUrl = identity?.avatar || identity?.avatar_url || identity?.avatarUrl || (userId ? `https://q1.qlogo.cn/g?b=qq&nk=${encodeURIComponent(userId)}&s=100` : '')
  fallback.textContent = online && identity?.nickname ? identity.nickname.slice(0, 1).toUpperCase() : '?'
  const failed = avatar.dataset.failedUrl === avatarUrl
  avatar.hidden = !avatarUrl || failed; fallback.hidden = Boolean(avatarUrl) && !failed
  avatar.onload = () => { delete avatar.dataset.failedUrl; avatar.hidden = false; fallback.hidden = true }
  avatar.onerror = () => { avatar.dataset.failedUrl = avatarUrl; avatar.hidden = true; fallback.hidden = false }
  if (avatarUrl && avatar.src !== avatarUrl) { delete avatar.dataset.failedUrl; avatar.src = avatarUrl }
}
function formatBytes(value) { const bytes = Number(value); if (!Number.isFinite(bytes)) return '—'; const units = ['B', 'KB', 'MB', 'GB', 'TB']; let size = bytes; let unit = 0; while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1 } return `${size.toFixed(unit > 1 ? 2 : 0)} ${units[unit]}` }
function formatPercent(value) { return Math.max(0, Math.min(100, Number(value) || 0)).toFixed(2) }
function formatDuration(value) { const seconds = Math.max(0, Math.floor(Number(value) || 0)); const days = Math.floor(seconds / 86400); const hours = Math.floor(seconds % 86400 / 3600); const minutes = Math.floor(seconds % 3600 / 60); return `${days ? `${days}天 ` : ''}${hours}时 ${minutes}分` }
function setGauge(gaugeSelector, valueSelector, value) { const rounded = Math.round(Math.max(0, Math.min(100, Number(value) || 0))); $(gaugeSelector).style.setProperty('--progress', `${rounded}%`); $(valueSelector).textContent = rounded }
function logTime(value) { return new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(value)) }
function sourceColor(source) { const colors = ['#2676a8', '#2b7f64', '#7558a6', '#9a6b18']; let hash = 0; for (const char of String(source)) hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0; return colors[Math.abs(hash) % colors.length] }
function renderLogMessage(value) {
  const message = String(value ?? ''); const pattern = /"(?:\\.|[^"\\])*"|(?:route|command)=[^\s]+|status=(?:ok|retry|failed|timeout)|\b(?:success|complete|listening|failed|deny|block)\b/gi
  let result = ''; let lastIndex = 0
  for (const match of message.matchAll(pattern)) {
    result += escapeHtml(message.slice(lastIndex, match.index))
    const token = match[0]; let className = 'log-good'
    if (token.startsWith('"')) className = 'log-text'
    else if (/^(?:route|command)=/i.test(token)) className = 'log-key'
    else if (/(?:failed|timeout)/i.test(token)) className = 'log-bad'
    else if (/(?:retry|deny|block)/i.test(token)) className = 'log-warn'
    result += `<span class="${className}">${escapeHtml(token)}</span>`; lastIndex = match.index + token.length
  }
  return result + escapeHtml(message.slice(lastIndex))
}
function renderLogs() {
  const selected = state.logs
  const logList = $('#logList')
  const wasNearBottom = logList.scrollHeight - logList.scrollTop - logList.clientHeight < 80
  logList.innerHTML = selected.map((item) => `<div class="log-line ${item.level}"><time>${logTime(item.time)}</time><span class="level">[${item.level === 'error' ? 'E' : item.level === 'warn' ? 'W' : 'I'}]</span><span class="source" style="--source-color:${sourceColor(item.source)}">${escapeHtml(item.source)}</span><span class="message">${renderLogMessage(item.message)}</span></div>`).join('') || '<div class="empty">暂无日志</div>'
  if (wasNearBottom || selected.length < 20) logList.scrollTop = logList.scrollHeight
}
function scheduleLogReturn() {
  clearTimeout(logReturnTimer)
  const logList = $('#logList'); const awayFromBottom = logList.scrollHeight - logList.scrollTop - logList.clientHeight >= 80
  if (!awayFromBottom) return
  logReturnTimer = setTimeout(() => { logList.scrollTo({ top: logList.scrollHeight, behavior: 'smooth' }) }, LOG_IDLE_RETURN_MS)
}
function escapeHtml(value) { const div = document.createElement('div'); div.textContent = String(value ?? ''); return div.innerHTML.replaceAll('"', '&quot;').replaceAll("'", '&#39;') }
function go(page) { document.body.dataset.page = page; $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.page === page)); $$('.page').forEach((p) => p.classList.toggle('active', p.id === `page-${page}`)); $('#pageTitle').textContent = titles[page]; $('#save').style.display = ['overview', 'users', 'logs'].includes(page) ? 'none' : ''; if (page === 'users') loadUsers(); if (page === 'features') { loadReminders(); loadScheduledTasks() } if (page === 'memory') loadMemories(); if (page === 'knowledge') loadKnowledgeBase(); if (page === 'memes') featureConsole.loadMemes(); if (page === 'schedule') loadCourses(); if (page === 'logs') requestAnimationFrame(() => { $('#logList').scrollTop = $('#logList').scrollHeight }) }

async function loadUsers() { try { state.users = await api('/users'); renderUsers() } catch (error) { notice(error.message, true) } }
function groupFavorabilityEntries(user) { return Object.entries(user.groupFavorability || {}).filter(([groupId, value]) => groupId && Number.isFinite(Number(value))).sort(([left], [right]) => left.localeCompare(right, 'zh-CN')) }
function populateGroupFilter() {
  const select = $('#userGroupFilter'); const selected = select.value || 'all'; const groupIds = [...new Set(state.users.flatMap((user) => groupFavorabilityEntries(user).map(([groupId]) => groupId)))].sort((left, right) => left.localeCompare(right, 'zh-CN'))
  select.innerHTML = `<option value="all">全部好感度</option><option value="private">私聊好感度</option>${groupIds.length ? `<optgroup label="群聊好感度">${groupIds.map((groupId) => `<option value="group:${escapeHtml(groupId)}">群 ${escapeHtml(groupId)}</option>`).join('')}</optgroup>` : ''}`
  select.value = [...select.options].some((option) => option.value === selected) ? selected : 'all'
}
function selectedFavorability() { return $('#userGroupFilter').value || 'all' }
function userMatchesFavorability(user, filter) { return !filter.startsWith('group:') || groupFavorabilityEntries(user).some(([groupId]) => groupId === filter.slice('group:'.length)) }
function favorabilityHtml(user, filter) {
  const privateValue = Number.isFinite(Number(user.privateFavorability)) ? Number(user.privateFavorability) : '—'
  if (filter === 'private') return `私聊好感 ${privateValue}/100`
  if (filter.startsWith('group:')) { const groupId = filter.slice('group:'.length); const value = groupFavorabilityEntries(user).find(([id]) => id === groupId)?.[1]; return `群 ${escapeHtml(groupId)} 好感 ${Number(value)}/100` }
  const groups = groupFavorabilityEntries(user); return `私聊好感 ${privateValue}/100<br>${groups.length ? `群聊好感：${groups.map(([groupId, value]) => `群 ${escapeHtml(groupId)} ${Number(value)}/100`).join(' · ')}` : '群聊好感：暂无记录'}`
}
function visibleUsers() { const q = $('#userSearch').value.trim().toLowerCase(); const filter = selectedFavorability(); return state.users.filter((user) => userMatchesFavorability(user, filter) && (!q || `${user.userId}${user.username}${Object.keys(user.groupFavorability || {}).join('')}`.toLowerCase().includes(q))) }
function syncUserSelectionControls(users = visibleUsers()) {
  const ids = users.map((user) => String(user.userId)); const selected = ids.filter((id) => state.selectedUsers.has(id)); const select = $('#selectVisibleUsers'); const remove = $('#deleteSelectedUsers')
  select.textContent = ids.length && selected.length === ids.length ? '取消全选当前结果' : '全选当前结果'; select.disabled = !ids.length
  remove.textContent = `批量删除（${state.selectedUsers.size}）`; remove.disabled = !state.selectedUsers.size
}
function renderUsers() {
  populateGroupFilter(); const users = visibleUsers(); const currentIds = new Set(state.users.map((user) => String(user.userId))); state.selectedUsers = new Set([...state.selectedUsers].filter((id) => currentIds.has(id)))
  $('#userCount').textContent = `${users.length} / ${state.users.length} 位用户`; const filter = selectedFavorability()
  $('#userList').innerHTML = users.map((user) => { const id = String(user.userId); return `<div class="table-row user-row"><strong><label class="user-select"><input type="checkbox" class="user-checkbox" data-id="${escapeHtml(id)}" ${state.selectedUsers.has(id) ? 'checked' : ''}>${escapeHtml(user.username || '未记录')}</label><br><span>${escapeHtml(id)}</span></strong><span class="user-favorability">${favorabilityHtml(user, filter)}</span><span>${escapeHtml(user.location || '未设置位置')} · ${user.p || 0} p</span><button class="ghost delete-user" data-id="${escapeHtml(id)}">删除</button></div>` }).join('') || '<div class="empty">没有匹配用户</div>'
  $$('.user-checkbox').forEach((input) => { input.onchange = () => { if (input.checked) state.selectedUsers.add(input.dataset.id); else state.selectedUsers.delete(input.dataset.id); syncUserSelectionControls(users) } }); $$('.delete-user').forEach((button) => button.onclick = () => deleteUser(button.dataset.id)); syncUserSelectionControls(users)
}
async function deleteUser(id) { if (!confirm(`确定删除用户 ${id} 的资料吗？`)) return; try { await api(`/users/${id}`, { method: 'DELETE' }); await loadUsers(); notice('用户已删除') } catch (error) { notice(error.message, true) } }
async function deleteSelectedUsers() { const ids = [...state.selectedUsers]; if (!ids.length || !confirm(`确定批量删除选中的 ${ids.length} 位用户吗？此操作不可撤销。`)) return; try { const result = await api('/users', { method: 'DELETE', body: JSON.stringify({ userIds: ids }) }); state.selectedUsers.clear(); await loadUsers(); notice(`已删除 ${result.removed} 位用户`) } catch (error) { notice(error.message, true) } }
function shanghaiInputDate(value, includeTime = true) {
  const values = {}; new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', ...(includeTime ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } : {}) }).formatToParts(new Date(value)).forEach((part) => { if (part.type !== 'literal') values[part.type] = part.value })
  return `${values.year}-${values.month}-${values.day}${includeTime ? `T${values.hour}:${values.minute}` : ''}`
}
function reminderScheduleLabel(task) {
  const recurrence = task.recurrence; if (!recurrence?.kind) return '单次提醒'
  const time = `${String(recurrence.hour).padStart(2, '0')}:${String(recurrence.minute).padStart(2, '0')}`
  let label
  if (recurrence.kind === 'daily') label = `每天 ${time}`
  else if (recurrence.kind === 'weekly') label = `每周 ${(recurrence.weekdays || []).map((day) => `周${'一二三四五六日'[Number(day) - 1]}`).join('、')} ${time}`
  else {
    const days = (recurrence.daysOfMonth || (recurrence.dayOfMonth ? [recurrence.dayOfMonth] : []))
    label = `每月 ${days.map((day) => `${day}日`).join('、')} ${time}`
  }
  return `${label}${recurrence.until ? ` · 截止 ${shanghaiInputDate(recurrence.until, false)}` : ''}`
}
function reminderMonthDays(recurrence) { return [...new Set((recurrence.daysOfMonth || (recurrence.dayOfMonth ? [recurrence.dayOfMonth] : [])).map(Number))].filter((day) => Number.isInteger(day) && day >= 1 && day <= 31).sort((a, b) => a - b) }
function toggleReminderCycleFields() {
  const cycle = $('#reminderCycle').value; $('#reminderWeekdays').hidden = cycle !== 'weekly'; $('#reminderMonthDayLabel').hidden = cycle !== 'monthly'; $('#reminderUntilLabel').hidden = !cycle
  $('#reminderMonthDay').required = cycle === 'monthly'
}
function openReminderEditor(task) {
  state.editingReminderId = task.id; $('#reminderContent').value = task.content || ''; $('#reminderDueAt').value = shanghaiInputDate(task.dueAt)
  const recurrence = task.recurrence || {}; $('#reminderCycle').value = recurrence.kind || ''; $$('#reminderWeekdays input').forEach((input) => { input.checked = (recurrence.weekdays || []).map(Number).includes(Number(input.value)) }); $('#reminderMonthDay').value = recurrence.kind === 'monthly' ? reminderMonthDays(recurrence).join(', ') : ''; $('#reminderUntil').value = recurrence.until ? shanghaiInputDate(recurrence.until, false) : ''; toggleReminderCycleFields(); $('#reminderEditor').hidden = false; $('#reminderEditor').scrollIntoView({ behavior: 'smooth', block: 'nearest' })
}
function closeReminderEditor() { state.editingReminderId = null; $('#reminderForm').reset(); $('#reminderEditor').hidden = true; toggleReminderCycleFields() }
async function loadReminders() {
  try {
    state.reminders = await api('/reminders'); const items = state.reminders
    $('#reminderList').innerHTML = items.map((t) => `<div class="table-row reminder-row"><strong>${escapeHtml(t.username || t.userId)}<br><span>${escapeHtml(t.userId)}</span></strong><span>${escapeHtml(reminderScheduleLabel(t))}<br><small>下次：${escapeHtml(new Date(t.dueAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }))}</small></span><span>${escapeHtml(t.content)}</span><div class="table-actions"><button class="ghost edit-reminder" data-id="${escapeHtml(t.id)}">编辑</button><button class="ghost delete-reminder" data-id="${escapeHtml(t.id)}">取消</button></div></div>`).join('') || '<div class="empty">没有待发提醒</div>'
    $$('.edit-reminder').forEach((button) => { button.onclick = () => { const task = state.reminders.find((item) => item.id === button.dataset.id); if (task) openReminderEditor(task) } })
    $$('.delete-reminder').forEach((button) => { button.onclick = async () => { if (!confirm('确定取消这条提醒吗？')) return; try { await api(`/reminders/${button.dataset.id}`, { method: 'DELETE' }); if (state.editingReminderId === button.dataset.id) closeReminderEditor(); await loadReminders(); notice('提醒已取消') } catch (error) { notice(error.message, true) } } })
  } catch (error) { notice(error.message, true) }
}
function installScheduledTaskConsole() {
  const page = $('#page-features')
  page.insertAdjacentHTML('beforeend', `<div class="grid two scheduled-task-grid"><article class="card form-card"><div class="card-head"><div><h3>定时发送任务</h3><p>管理后台可向指定 QQ 或群聊定时发送文字和图片。</p></div></div><form id="scheduledTaskForm"><div class="form-grid"><label>发送对象<select id="scheduledTaskTargetType"><option value="private">指定 QQ</option><option value="group">指定群聊</option></select></label><label id="scheduledTaskTargetLabel">目标 QQ 号<input id="scheduledTaskTargetId" inputmode="numeric" pattern="[0-9]{5,}" required></label><label class="full">消息内容（可留空）<textarea id="scheduledTaskContent" rows="3" placeholder="至少填写消息内容或添加一张图片"></textarea></label><label class="full">图片链接（每行一张，可留空）<textarea id="scheduledTaskImages" rows="3" placeholder="https://example.com/image.png"></textarea></label><label>或从本机选择图片<input id="scheduledTaskFiles" type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple></label><label>下次发送时间<input id="scheduledTaskDueAt" type="datetime-local" required></label><label>循环周期<select id="scheduledTaskCycle"><option value="">仅一次</option><option value="daily">每天</option><option value="weekly">每周</option><option value="monthly">每月</option></select></label><fieldset class="full reminder-weekdays" id="scheduledTaskWeekdays" hidden><legend>每周发送日</legend><label><input type="checkbox" value="1">周一</label><label><input type="checkbox" value="2">周二</label><label><input type="checkbox" value="3">周三</label><label><input type="checkbox" value="4">周四</label><label><input type="checkbox" value="5">周五</label><label><input type="checkbox" value="6">周六</label><label><input type="checkbox" value="7">周日</label></fieldset><label id="scheduledTaskMonthDayLabel" hidden>每月几日（1~31，多个用逗号分隔）<input id="scheduledTaskMonthDay" type="text" placeholder="如 1,15" inputmode="numeric"></label><label id="scheduledTaskUntilLabel" hidden>循环截止日期（包含当日）<input id="scheduledTaskUntil" type="date"></label></div><div class="actions"><button class="primary" type="submit" id="scheduledTaskSubmit">创建定时任务</button><button class="ghost" type="button" id="cancelScheduledTaskEdit" hidden>取消编辑</button></div></form></article><article class="card"><div class="card-head"><div><h3>待发送定时任务</h3><p>到点通过 NapCat 发送；失败会按当前设置重试。</p></div><button class="ghost" id="loadScheduledTasks">刷新</button></div><div id="scheduledTaskList" class="table"></div></article></div>`)
}
function toggleScheduledTaskCycleFields() {
  const cycle = $('#scheduledTaskCycle').value
  $('#scheduledTaskWeekdays').hidden = cycle !== 'weekly'; $('#scheduledTaskMonthDayLabel').hidden = cycle !== 'monthly'; $('#scheduledTaskUntilLabel').hidden = !cycle
  $('#scheduledTaskMonthDay').required = cycle === 'monthly'
}
function scheduledTaskTargetLabel() { $('#scheduledTaskTargetLabel').firstChild.textContent = $('#scheduledTaskTargetType').value === 'group' ? '目标群号' : '目标 QQ 号' }
function taskImages(task) { return (task.images || []).join('\n') }
function openScheduledTaskEditor(task) {
  state.editingScheduledTaskId = task.id; $('#scheduledTaskTargetType').value = task.target?.type || 'private'; scheduledTaskTargetLabel(); $('#scheduledTaskTargetId').value = task.target?.id || ''; $('#scheduledTaskContent').value = task.content || ''; $('#scheduledTaskImages').value = taskImages(task); $('#scheduledTaskFiles').value = ''; $('#scheduledTaskDueAt').value = shanghaiInputDate(task.dueAt)
  const recurrence = task.recurrence || {}; $('#scheduledTaskCycle').value = recurrence.kind || ''; $$('#scheduledTaskWeekdays input').forEach((input) => { input.checked = (recurrence.weekdays || []).map(Number).includes(Number(input.value)) }); $('#scheduledTaskMonthDay').value = recurrence.kind === 'monthly' ? reminderMonthDays(recurrence).join(', ') : ''; $('#scheduledTaskUntil').value = recurrence.until ? shanghaiInputDate(recurrence.until, false) : ''; toggleScheduledTaskCycleFields(); $('#scheduledTaskSubmit').textContent = '保存修改'; $('#cancelScheduledTaskEdit').hidden = false; $('#scheduledTaskForm').scrollIntoView({ behavior: 'smooth', block: 'nearest' })
}
function closeScheduledTaskEditor() {
  state.editingScheduledTaskId = null; $('#scheduledTaskForm').reset(); $('#scheduledTaskSubmit').textContent = '创建定时任务'; $('#cancelScheduledTaskEdit').hidden = true; scheduledTaskTargetLabel(); toggleScheduledTaskCycleFields()
}
function scheduledTaskScheduleLabel(task) { return `${task.target?.type === 'group' ? '群聊' : 'QQ'} ${task.target?.id || '—'} · ${reminderScheduleLabel(task)}` }
async function loadScheduledTasks() {
  try {
    state.scheduledTasks = await api('/scheduled-tasks')
    $('#scheduledTaskList').innerHTML = state.scheduledTasks.map((task) => `<div class="table-row scheduled-task-row"><strong>${escapeHtml(scheduledTaskScheduleLabel(task))}<br><small>下次：${escapeHtml(new Date(task.dueAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }))}</small></strong><span>${escapeHtml(task.content || '（仅图片）')}${task.images?.length ? `<br><small>含 ${task.images.length} 张图片</small>` : ''}</span><div class="table-actions"><button class="ghost edit-scheduled-task" data-id="${escapeHtml(task.id)}">编辑</button><button class="ghost delete-scheduled-task" data-id="${escapeHtml(task.id)}">删除</button></div></div>`).join('') || '<div class="empty">没有待发送定时任务</div>'
    $$('.edit-scheduled-task').forEach((button) => { button.onclick = () => { const task = state.scheduledTasks.find((item) => item.id === button.dataset.id); if (task) openScheduledTaskEditor(task) } })
    $$('.delete-scheduled-task').forEach((button) => { button.onclick = async () => { if (!confirm('确定删除这条定时任务吗？')) return; try { await api(`/scheduled-tasks/${button.dataset.id}`, { method: 'DELETE' }); if (state.editingScheduledTaskId === button.dataset.id) closeScheduledTaskEditor(); await loadScheduledTasks(); notice('定时任务已删除') } catch (error) { notice(error.message, true) } } })
  } catch (error) { notice(error.message, true) }
}
function readTaskImage(file) {
  if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) return Promise.reject(new Error('仅支持 PNG、JPEG、GIF、WebP 图片。'))
  if (file.size > 1024 * 1024) return Promise.reject(new Error('单张本机图片不能超过 1MB。'))
  return new Promise((resolve, reject) => { const reader = new FileReader(); reader.onerror = () => reject(new Error('读取图片失败。')); reader.onload = () => resolve(reader.result); reader.readAsDataURL(file) })
}
async function scheduledTaskPayload() {
  const kind = $('#scheduledTaskCycle').value; const recurrence = kind ? { kind, until: $('#scheduledTaskUntil').value } : null
  if (kind === 'weekly') recurrence.weekdays = $$('#scheduledTaskWeekdays input:checked').map((input) => Number(input.value))
  if (kind === 'monthly') recurrence.daysOfMonth = $('#scheduledTaskMonthDay').value.split(/[,，、\s]+/).map((value) => Number(value.trim())).filter((day) => Number.isInteger(day) && day >= 1 && day <= 31)
  const urls = $('#scheduledTaskImages').value.split(/\r?\n/).map((value) => value.trim()).filter(Boolean); const files = [...$('#scheduledTaskFiles').files]
  if (files.length > 10 || urls.length + files.length > 10) throw new Error('每个定时任务最多包含 10 张图片。')
  const localImages = await Promise.all(files.map(readTaskImage))
  return { targetType: $('#scheduledTaskTargetType').value, targetId: $('#scheduledTaskTargetId').value.trim(), content: $('#scheduledTaskContent').value, images: [...urls, ...localImages], dueAt: $('#scheduledTaskDueAt').value, recurrence }
}
async function loadMemories() { try { const items = await api('/memories'); $('#memoryList').innerHTML = items.sort((a, b) => b.entries - a.entries).map((item) => `<div class="table-row"><strong>${escapeHtml(item.file)}</strong><span>${item.entries} 条记忆</span><span>本地 RAG</span><button class="ghost delete-memory" data-file="${encodeURIComponent(item.file)}">删除</button></div>`).join('') || '<div class="empty">暂无 RAG 记忆</div>'; $$('.delete-memory').forEach((b) => b.onclick = async () => { if (!confirm('确定删除这个记忆文件吗？')) return; await api(`/memories/rag/${b.dataset.file}`, { method: 'DELETE' }); loadMemories() }) } catch (error) { notice(error.message, true) } }

async function loadKnowledgeBase() {
  try {
    state.knowledgeBase = await api('/knowledge-base'); const data = state.knowledgeBase
    const active = data.activeSources ?? data.sources.length
    $('#knowledgeStats').textContent = `${data.sources.length} 个来源 · 启用 ${active} 个 · ${data.chunks} 个检索片段${data.enabled ? '' : ' · 总开关已停用'}`
    $('#knowledgeList').innerHTML = data.sources.map((item) => { const enabled = item.enabled !== false; return `<div class="table-row"><strong>${escapeHtml(item.title)}<br><span>${escapeHtml(item.sourceUrl || 'JSON 文件导入')}</span></strong><span>${item.chunks} 个片段</span><span>${new Date(item.importedAt).toLocaleString('zh-CN', { hour12: false })}</span><div class="table-actions"><label class="toggle" title="是否参与检索"><input type="checkbox" class="knowledge-enabled" data-id="${encodeURIComponent(item.id)}" ${enabled ? 'checked' : ''}><span></span>启用</label><button class="ghost delete-knowledge" data-id="${encodeURIComponent(item.id)}">删除</button></div></div>` }).join('') || '<div class="empty">还没有知识库内容。可导入网页链接或 JSON 文件。</div>'
    $$('.knowledge-enabled').forEach((input) => { input.onchange = async () => { try { const result = await api(`/knowledge-base/${input.dataset.id}`, { method: 'PUT', body: JSON.stringify({ enabled: input.checked }) }); await loadKnowledgeBase(); notice(result.enabled ? '已启用该来源参与检索' : '已停用该来源参与检索') } catch (error) { notice(error.message, true); await loadKnowledgeBase() } } })
    $$('.delete-knowledge').forEach((button) => button.onclick = async () => { if (!confirm('确定删除这个知识库来源吗？')) return; try { await api(`/knowledge-base/${button.dataset.id}`, { method: 'DELETE' }); await loadKnowledgeBase(); notice('知识库来源已删除') } catch (error) { notice(error.message, true) } })
  } catch (error) { notice(error.message, true) }
}
async function importKnowledgeUrl() {
  const url = $('#knowledgeUrl').value.trim(); if (!url) return notice('请填写要导入的链接', true)
  const button = $('#importKnowledgeUrl'); button.disabled = true; const previous = button.textContent; button.textContent = '正在导入…'
  try { const result = await api('/knowledge-base/import/url', { method: 'POST', body: JSON.stringify({ url }) }); $('#knowledgeUrl').value = ''; await loadKnowledgeBase(); notice(`导入完成：${result.title}（${result.chunks} 个片段）`) } catch (error) { notice(error.message, true) } finally { button.disabled = false; button.textContent = previous }
}
async function importKnowledgeFile() {
  const input = $('#knowledgeFile'); const file = input.files?.[0]; if (!file) return notice('请选择 JSON 文件', true)
  const button = $('#importKnowledgeFile'); button.disabled = true; const previous = button.textContent; button.textContent = '正在导入…'
  try { const content = await file.text(); const result = await api('/knowledge-base/import/json', { method: 'POST', body: JSON.stringify({ fileName: file.name, content }) }); input.value = ''; await loadKnowledgeBase(); notice(`导入完成：${result.title}（${result.chunks} 个片段）`) } catch (error) { notice(error.message, true) } finally { button.disabled = false; button.textContent = previous }
}

async function loadCourses() {
  try { state.courses = await api('/courses/data'); renderCourses() } catch (error) { notice(error.message, true) }
}
function renderCourses() {
  const data = state.courses; if (!data) return
  featureConsole.renderAdjustments(data)
  $('#courseTotal').textContent = data.courses?.length || 0; $('#examTotal').textContent = data.exams?.length || 0; $('#semesterName').textContent = data.semesterName || (data.semesterId ? `学期 ${data.semesterId}` : '—'); $('#courseUpdatedAt').textContent = data.updatedAt ? new Date(data.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '尚未更新'
  $('#courseList').innerHTML = (data.courses || []).map((item) => `<div class="table-row"><strong>${escapeHtml(item.course_name || '未命名课程')}<span>${escapeHtml(item.teacher_name || '教师未记录')}${item.sourceDate ? ` · 调休：上 ${escapeHtml(item.sourceDate)} 的课` : ''}</span></strong><span>${escapeHtml(item.date || '日期未知')} ${escapeHtml(item.start_time || '—')}-${escapeHtml(item.end_time || '—')}</span><span>${escapeHtml(item.room_name || '教室未记录')}</span></div>`).join('') || '<div class="empty">暂无课程数据，请先从教务系统更新。</div>'
  $('#examList').innerHTML = (data.exams || []).map((item) => `<div class="table-row"><strong>${escapeHtml(item.course_name || '未命名考试')}<span>座位 ${escapeHtml(item.seat_number || '—')}</span></strong><span>${escapeHtml(item.exam_time || '时间未记录')}</span><span>${escapeHtml([item.room, item.building, item.campus].filter(Boolean).join(' · ') || '考场未记录')}</span></div>`).join('') || '<div class="empty">暂无考试数据。</div>'
}
function switchCourseAuth() { const mode = $('#courseAuthMode').value; $$('[data-auth]').forEach((box) => { box.hidden = box.dataset.auth !== mode }) }
async function updateCourses() {
  const button = $('#updateCourses'); const mode = $('#courseAuthMode').value
  const cookies = mode === 'direct' ? { pstsid: $('#coursePstsid').value.trim(), session: $('#courseSession').value.trim() } : { route: $('#courseRoute').value.trim(), wengine_vpn_ticketwebvpn_cwnu_edu_cn: $('#courseVpnTicket').value.trim() }
  button.disabled = true; const previous = button.textContent; button.textContent = '正在更新…'
  try {
    const result = await api('/courses/update', { method: 'POST', body: JSON.stringify({ mode, cookies }) }); ['#coursePstsid', '#courseSession', '#courseRoute', '#courseVpnTicket'].forEach((selector) => { $(selector).value = '' }); await loadCourses(); notice(`更新完成：课程 ${result.courses_total} 条，考试 ${result.exams_total} 条`)
  } catch (error) { notice(error.message, true) } finally { button.disabled = false; button.textContent = previous }
}

const featureConsole = installFeatureConsole({ $, $$, api, notice, escapeHtml, loadCourses })
installScheduledTaskConsole()
$('#nav').onclick = (event) => { const button = event.target.closest('button[data-page]'); if (button) go(button.dataset.page) }
$('#save').onclick = async () => { try { state.config = await api('/config', { method: 'PUT', body: JSON.stringify(collectConfig()) }); fillConfig(); notice('设置已保存，相关服务会自动应用') } catch (error) { notice(error.message, true) } }
$('#refresh').onclick = async () => { await load(); if (document.body.dataset.page === 'schedule') await loadCourses() }
$('#reconnect').onclick = async () => { try { await api('/napcat/reconnect', { method: 'POST' }); notice('正在重新连接 NapCat') } catch (error) { notice(error.message, true) } }
$('#testAi').onclick = async () => { try { const result = await api('/test-ai', { method: 'POST', body: JSON.stringify({}) }); notice(`AI 返回：${result.content}`) } catch (error) { notice(error.message, true) } }
$('#loadReminders').onclick = loadReminders; $('#loadMemories').onclick = loadMemories; $('#loadKnowledgeBase').onclick = loadKnowledgeBase; $('#importKnowledgeUrl').onclick = importKnowledgeUrl; $('#importKnowledgeFile').onclick = importKnowledgeFile; $('#userSearch').oninput = renderUsers; $('#userGroupFilter').onchange = () => { state.selectedUsers.clear(); renderUsers() }; $('#selectVisibleUsers').onclick = () => { const users = visibleUsers(); const ids = users.map((user) => String(user.userId)); const allSelected = ids.length && ids.every((id) => state.selectedUsers.has(id)); for (const id of ids) { if (allSelected) state.selectedUsers.delete(id); else state.selectedUsers.add(id) } renderUsers() }; $('#deleteSelectedUsers').onclick = deleteSelectedUsers
$('#reminderCycle').onchange = toggleReminderCycleFields; $('#cancelReminderEdit').onclick = closeReminderEditor
$('#reminderForm').onsubmit = async (event) => {
  event.preventDefault(); if (!state.editingReminderId) return
  const kind = $('#reminderCycle').value; const recurrence = kind ? { kind, until: $('#reminderUntil').value } : null
  if (kind === 'weekly') recurrence.weekdays = $$('#reminderWeekdays input:checked').map((input) => Number(input.value))
  if (kind === 'monthly') recurrence.daysOfMonth = $('#reminderMonthDay').value.split(/[,，、\s]+/).map((value) => Number(value.trim())).filter((day) => Number.isInteger(day) && day >= 1 && day <= 31)
  const button = $('#reminderForm button[type="submit"]'); button.disabled = true
  try { await api(`/reminders/${state.editingReminderId}`, { method: 'PUT', body: JSON.stringify({ content: $('#reminderContent').value, dueAt: $('#reminderDueAt').value, recurrence }) }); closeReminderEditor(); await loadReminders(); notice('提醒已修改') } catch (error) { notice(error.message, true) } finally { button.disabled = false }
}
$('#loadScheduledTasks').onclick = loadScheduledTasks; $('#scheduledTaskCycle').onchange = toggleScheduledTaskCycleFields; $('#scheduledTaskTargetType').onchange = scheduledTaskTargetLabel; $('#cancelScheduledTaskEdit').onclick = closeScheduledTaskEditor
$('#scheduledTaskForm').onsubmit = async (event) => {
  event.preventDefault(); const button = $('#scheduledTaskSubmit'); button.disabled = true
  try {
    const payload = await scheduledTaskPayload(); const path = state.editingScheduledTaskId ? `/scheduled-tasks/${state.editingScheduledTaskId}` : '/scheduled-tasks'; const method = state.editingScheduledTaskId ? 'PUT' : 'POST'
    await api(path, { method, body: JSON.stringify(payload) }); closeScheduledTaskEditor(); await loadScheduledTasks(); notice(method === 'POST' ? '定时任务已创建' : '定时任务已修改')
  } catch (error) { notice(error.message, true) } finally { button.disabled = false }
}
$('#courseAuthMode').onchange = switchCourseAuth; $('#updateCourses').onclick = updateCourses; switchCourseAuth()

const quotes = [
  ['“月落无声，消息有回；我一直在线。”', '—— 沐晚柠'],
  ['“风会记住每一次认真说过的话。”', '—— 沐晚柠'],
  ['“今日也要轻装上阵，把烦恼留给昨天。”', '—— 沐晚柠'],
  ['“有消息就回应，有约定就抵达。”', '—— JiangysBot'],
]
let quoteIndex = 0
function showQuote(index) { quoteIndex = (index + quotes.length) % quotes.length; $('#dailyQuote').textContent = quotes[quoteIndex][0]; $('#quoteAuthor').textContent = quotes[quoteIndex][1]; $('.quote-card').classList.remove('quote-change'); requestAnimationFrame(() => $('.quote-card').classList.add('quote-change')) }
$('#quoteRefresh').onclick = () => showQuote(quoteIndex + 1)
$('#quoteCopy').onclick = async () => { try { await navigator.clipboard.writeText(`${quotes[quoteIndex][0]}\n${quotes[quoteIndex][1]}`); notice('语录已复制') } catch { notice('复制失败，请手动复制', true) } }

$('#logList').addEventListener('scroll', scheduleLogReturn, { passive: true })

// ---- 登录 / 会话 ----
$('#logout').onclick = async () => {
  try { await api('/auth/logout', { method: 'POST' }) } catch { /* 会话已失效也照常回到登录页 */ }
  showLoginScreen('已安全退出登录')
}
$('#authForm').onsubmit = async (event) => {
  event.preventDefault()
  const token = $('#authToken').value.trim()
  if (!token) return authError('请输入登录令牌')
  authError(''); const button = $('#authSubmit'); button.disabled = true; button.textContent = '正在登录…'
  try {
    const result = await api('/auth/login', { method: 'POST', body: JSON.stringify({ token }) })
    csrfToken = result.csrfToken || ''
    enterConsole()
  } catch (error) { authError(error.message); button.disabled = false; button.textContent = '登录' }
}
async function bootstrap() {
  try {
    const status = await api('/auth/status')
    if (status.authenticated) {
      csrfToken = status.csrfToken || ''
      enterConsole()
    } else if (!status.configured) {
      showLoginScreen()
      $('#authDescription').textContent = '服务器尚未生成登录令牌，请稍候刷新页面或检查服务日志。'
    } else {
      showLoginScreen()
    }
  } catch (error) {
    showLoginScreen(); authError(`无法连接服务器：${error.message}`)
  }
}
bootstrap()
