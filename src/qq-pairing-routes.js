import { Router } from 'express'
import qrcode from 'qrcode-generator'
import { qqCredentials } from './config.js'

// The enclosing management API authenticates the cookie and checks CSRF on writes.
// Only the image endpoint needs the official URL; keep it out of status responses.
function publicSession({url, ...status}) { return status }

export function qqPairingRoutes(pairing, config, qq) {
  const router = Router()
  const revisions = new WeakMap()
  router.use((_req, res, next) => {
    res.set({'Cache-Control':'private, no-store', 'Referrer-Policy':'no-referrer', 'X-Content-Type-Options':'nosniff'})
    next()
  })
  router.post('/', async (req,res) => {
    const revision = config.qqRevision
    const currentAppId = qqCredentials(config.value).appId
    const session = await pairing.start(req.auth)
    if (session.status === 'pending' || session.status === 'authorized') {
      revisions.set(req.auth,{id:session.id,revision})
    }
    res.status(201).json({...publicSession(session),currentAppId})
  })
  router.get('/:id', (req,res) => res.json(publicSession(pairing.status(req.auth,req.params.id))))
  router.get('/:id/qr', (req,res) => {
    const session = pairing.status(req.auth,req.params.id)
    if (!session.url || session.status !== 'pending') return res.status(410).json({error:'本次二维码已结束。'})
    const code = qrcode(0,'M')
    code.addData(session.url,'Byte')
    code.make()
    res.type('image/svg+xml').send(code.createSvgTag({cellSize:5,margin:20,scalable:true}))
  })
  router.post('/:id/confirm', async (req,res) => {
    const session = await pairing.confirm(req.auth,req.params.id,req.body?.appId,async credentials => {
      const start = revisions.get(req.auth)
      if (start?.id !== req.params.id || start.revision !== config.qqRevision) {
        throw Object.assign(new Error('QQ 连接设置已更改，请重新扫码。'),{status:409})
      }
      await qq.verifyCredentials(credentials)
      await config.bindQQ(credentials,start.revision)
    })
    res.json(publicSession(session))
  })
  router.delete('/:id', (req,res) => res.json(publicSession(pairing.cancel(req.auth,req.params.id))))
  return router
}
