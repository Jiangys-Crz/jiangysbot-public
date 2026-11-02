// 在运行 JiangysBot 的服务器上执行本脚本，读取当前服务启动时生成的登录令牌：
//   npm run token
//   docker compose exec jiangysbot node src/admin-token.js
// 注意：服务每次重启都会重新生成令牌，旧令牌立即失效。
import path from 'node:path'
import { DATA_DIR, readJson } from './utils.js'
import { formatToken } from './auth.js'

const saved = await readJson(path.join(DATA_DIR, 'auth.json'), null)
if (!saved?.token) {
  console.error('尚未找到登录令牌：请先启动 JiangysBot（npm start 或 docker compose up -d）。')
  process.exit(1)
}
console.log(`本次服务启动生成的登录令牌：\n\n  ${formatToken(saved.token)}\n\n打开浏览器管理控制台并粘贴该令牌即可登录；服务重启后令牌会更换。`)
