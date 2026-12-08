const base = '/qq/pairing'
const instructions = '生成二维码，用手机 QQ 扫码授权，再在此确认要连接的机器人。'

// An unrelated settings save from another open tab must not restore its old bot.
export function manualQQPatch(fields, savedId = '') {
  const appId = fields.appId.trim(), appSecret = fields.appSecret.trim()
  if (!appSecret && appId===savedId) return null
  return appSecret ? {appId,appSecret} : {appId}
}

export function installQQPairing({ $, api, currentAppId, onBound }) {
  const code = $('#qqPairingCode'), message = $('#qqPairingMessage')
  const apps = $('#qqPairingApps'), select = $('#qqPairingApp')
  const start = $('#qqPairingStart'), confirm = $('#qqPairingConfirm'), cancel = $('#qqPairingCancel')
  let session = null, timer, busy = false, revision = 0
  const path = () => base + '/' + encodeURIComponent(session.id)
  const expired = () => session && Date.now() >= session.expiresAt

  function render(note) {
    const pending = session?.status === 'pending'
    const authorized = session?.status === 'authorized'
    start.disabled = busy
    start.hidden = authorized
    start.textContent = pending ? '换一张二维码' : '生成绑定二维码'
    cancel.hidden = !session
    cancel.disabled = busy
    confirm.hidden = !authorized
    confirm.disabled = busy || !select.value
    apps.hidden = !authorized || session.appIds.length < 2
    select.disabled = busy
    if (pending) {
      const imagePath = '/api' + path() + '/qr'
      if (code.getAttribute('src') !== imagePath) code.setAttribute('src',imagePath)
    } else code.removeAttribute('src')
    code.hidden = !pending

    let text = instructions
    if (pending) text = '用手机 QQ 扫码并完成授权。此码将于 ' +
      new Date(session.expiresAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false,timeZone:'Asia/Shanghai'}) + '（北京时间）失效。'
    if (authorized) {
      const id = select.value, current = session.previousAppId
      if (!id) text = '已授权多个机器人，请选择要绑定的 AppID。'
      else if (current && current !== id) text = '确认后，当前机器人（AppID '+current+'）将切换为 AppID '+id+'。'
      else text = '已授权机器人 AppID '+id+'。请确认绑定。'
    }
    message.textContent = note || text
  }

  function discard(note) {
    revision++
    clearTimeout(timer)
    session = null
    busy = false
    select.replaceChildren()
    render(note)
  }

  function schedule() {
    clearTimeout(timer)
    if (!session) return
    const wait = Math.max(0,session.expiresAt-Date.now())
    timer = setTimeout(() => {
      if (expired()) discard('本次授权已过期，请重新生成二维码。')
      else return poll()
    },session.status === 'authorized' ? wait : Math.min(wait,2500))
  }

  function readStatus(result) {
    if (result.status === 'expired' || expired()) return discard('二维码已过期，请重新生成。')
    if (result.status === 'cancelled') return discard('本次授权已取消。')
    if (result.status === 'authorized') {
      const ids = [...new Set((result.appIds || [result.appId]).map(String).filter(id=>/^\d+$/.test(id)))]
      if (!ids.length) return discard('本次授权没有可绑定的机器人，请重新扫码。')
      session.status = 'authorized'
      session.appIds = ids
      select.replaceChildren()
      if (ids.length>1) select.add(new Option('请选择 AppID',''))
      for (const id of ids) select.add(new Option('AppID '+id,id))
      select.value = ids.length === 1 ? ids[0] : ''
    } else if (result.status !== 'pending') return discard('本次授权已结束，请重新生成二维码。')
    return true
  }

  async function poll() {
    const version = revision
    try {
      const result = await api(path(),{cache:'no-store'})
      if (version !== revision) return
      if (!readStatus(result)) return
      render()
    } catch (error) {
      if (version !== revision) return
      if ([404,410,502].includes(error.status)) return discard('本次授权已结束，请重新生成二维码。')
      render('暂时无法检查扫码结果，正在重试。')
    }
    schedule()
  }

  async function generate() {
    if (busy) return
    const version = ++revision
    clearTimeout(timer)
    busy = true
    render('正在准备二维码…')
    try {
      if (session) {
        await api(path(),{method:'DELETE'}).catch(error=>{
          if (![404,410].includes(error.status)) throw error
        })
        if (version !== revision) return
        session = null
        render('正在准备二维码…')
      }
      const result = await api(base,{method:'POST'})
      if (version !== revision) return
      const expiresAt = typeof result.expiresAt === 'number' ? result.expiresAt : Date.parse(result.expiresAt)
      if (!result.id || !Number.isFinite(expiresAt))
        return discard('未取得有效二维码，请重新生成。')
      session = {id:result.id,status:'pending',expiresAt,previousAppId:result.currentAppId ?? currentAppId()}
      if (!readStatus(result)) return
      busy = false
      render()
      schedule()
    } catch (error) {
      if (version !== revision) return
      busy = false
      render(error.message || '生成二维码失败，请重试。')
      schedule()
    }
  }

  async function cancelPairing() {
    if (busy || !session) return
    const version = ++revision
    clearTimeout(timer)
    busy = true
    render('正在取消本次授权…')
    try {
      await api(path(),{method:'DELETE'})
      if (version === revision) discard('已取消绑定。')
    } catch (error) {
      if (version !== revision) return
      if ([404,410].includes(error.status)) return discard('本次授权已结束。')
      busy = false
      render('取消失败，请重试。')
      schedule()
    }
  }

  async function apply() {
    const appId = select.value
    if (busy || session?.status !== 'authorized' || !session.appIds.includes(appId)) return
    if (expired()) return discard('本次授权已过期，请重新生成二维码。')
    const version = ++revision
    clearTimeout(timer)
    busy = true
    render('正在绑定机器人…')
    try {
      const result = await api(path()+'/confirm',{method:'POST',body:JSON.stringify({appId})})
      if (version !== revision) return
      const previousAppId = session.previousAppId
      discard('已绑定机器人 AppID '+appId+'。网关连接状态见上方。')
      onBound(String(result.appId || appId),previousAppId)
    } catch (error) {
      if (version !== revision) return
      if ([404,410].includes(error.status)) return discard('本次授权已结束，请检查连接状态。')
      busy = false
      render(error.message || '绑定失败，请重试。')
      schedule()
    }
  }

  code.onerror = () => {
    if (session?.status === 'pending') render('二维码未加载成功，请换一张。')
  }
  start.onclick = generate
  cancel.onclick = cancelPairing
  confirm.onclick = apply
  select.onchange = () => render()
  render()
  return {discard}
}
