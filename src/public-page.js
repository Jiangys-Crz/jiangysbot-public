import { lookup } from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import { BlockList, isIP } from 'node:net'

const blocked = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],
  ['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],
  ['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4],
]) blocked.addSubnet(address,prefix,'ipv4')
for (const [address,prefix] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]]) blocked.addSubnet(address,prefix,'ipv6')

export function publicAddress(address) {
  if (isIP(address) === 4) return !blocked.check(address,'ipv4')
  return isIP(address) === 6 && /^[23]/i.test(address) && !blocked.check(address,'ipv6')
}

export function publicPageUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /\s/.test(value) || !URL.canParse(value)) return ''
  const url = new URL(value)
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return ''
  const host = url.hostname.replace(/\.$/, '')
  if (!host.includes('.') || isIP(host) || host.includes(':') || /\.(?:localhost|local|internal|home|test|invalid|onion)$/i.test(host)) return ''
  url.hash = ''
  return url.href
}

// Check the addresses used by the socket itself, including every redirect.
function publicLookup(hostname, options, callback) {
  lookup(hostname,{all:true},(error,records)=>{
    if (error || !records?.length || records.some(r=>!publicAddress(r.address))) return callback(new Error('链接未解析到公网地址'))
    const candidates = records.filter(r=>!options.family || r.family === options.family)
    if (!candidates.length) return callback(new Error('地址类型不可用'))
    if (options.all) return callback(null,candidates)
    callback(null,candidates[0].address,candidates[0].family)
  })
}

function getPage(url,signal,accept='text/html,application/xhtml+xml,text/plain') {
  return new Promise((resolve,reject)=>{
    const transport = url.protocol === 'https:' ? https : http
    const req = transport.get(url,{agent:false,lookup:publicLookup,signal,
      headers:{Accept:accept, 'Accept-Encoding':'identity','User-Agent':'JiangysBot/2.2 (public search preview)'}},resolve)
    req.once('error',reject)
  })
}

// Downloads for local OCR use the same DNS and redirect checks as web previews.
const IMAGE_BYTE_LIMIT = 5 * 1024 * 1024

export async function readPublicImage(source, maxBytes = IMAGE_BYTE_LIMIT, request=getPage) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error('图片大小限制无效')
  const limit = Math.min(maxBytes, IMAGE_BYTE_LIMIT)
  const signal=AbortSignal.timeout(12000)
  let address=source
  for (let i=0;i<4;i++) {
    const safe=publicPageUrl(address)
    if (!safe) throw new Error('图片地址不可读取')
    const res=await request(new URL(safe),signal,'image/png,image/jpeg,image/webp')
    try {
      if ([301,302,303,307,308].includes(res.statusCode) && res.headers.location) {
        address=new URL(res.headers.location,safe).href
        continue
      }
      if (res.statusCode!==200 || Number(res.headers['content-length'])>limit) throw new Error('图片不可读取或超过大小限制')
      const chunks=[]
      let size=0
      for await (const chunk of res) {
        const part = Buffer.from(chunk)
        size += part.length
        if (size>limit) throw new Error('图片超过大小限制')
        chunks.push(part)
      }
      const bytes=Buffer.concat(chunks)
      const type=bytes.length>=24 && bytes.subarray(0,8).toString('hex')==='89504e470d0a1a0a' && bytes.toString('ascii',12,16)==='IHDR'?'png':
        bytes.length>=4 && bytes.subarray(0,3).toString('hex')==='ffd8ff'?'jpeg':
        bytes.length>=16 && bytes.toString('ascii',0,4)==='RIFF' && bytes.toString('ascii',8,12)==='WEBP'?'webp':''
      if (!type) throw new Error('请转发 PNG、JPEG 或 WebP 截图')
      return 'data:image/'+type+';base64,'+bytes.toString('base64')
    } finally {res.destroy()}
  }
  throw new Error('图片跳转过多')
}

export async function readPublicPage(input,{request=getPage, maxBytes=768*1024} = {}) {
  let address = input
  const limit = Math.min(Math.max(1, maxBytes), 768*1024)
  const signal = AbortSignal.timeout(5000)
  for (let step=0; step<4; step++) {
    const publicUrl = publicPageUrl(address)
    if (!publicUrl) throw new Error('只支持公开网页地址')
    const url = new URL(publicUrl)
    const res = await request(url,signal)
    try {
      if ([301,302,303,307,308].includes(res.statusCode) && res.headers.location) {
        address = new URL(res.headers.location,url).href
        continue
      }
      const type = res.headers['content-type'] || ''
      if (res.statusCode !== 200 || !/^(?:text\/(?:plain|html)|application\/xhtml\+xml)(?:;|$)/i.test(type)) throw new Error('网页正文暂时不可读')
      const chunks = []
      let size = 0
      try {
        for await (const chunk of res) {
          const b = Buffer.from(chunk)
          const remaining = limit - size
          chunks.push(b.subarray(0,remaining))
          size += b.length
          if (size >= limit) break
        }
      } catch (error) {
        // A slow, multi-megabyte standard may already have supplied plenty
        // of plain text by our deadline. Keep only the prefix actually read.
        if (!signal.aborted || size < 4096) throw error
      }
      const body = Buffer.concat(chunks)
      const charset = type.match(/charset=["']?([\w-]+)/i)?.[1] || body.subarray(0,4096).toString('latin1').match(/<meta[^>]*charset=["']?([\w-]+)/i)?.[1] || 'utf-8'
      let html
      try {html = new TextDecoder(charset).decode(body)} catch {html = body.toString('utf8')}
      return {url:publicUrl,html}
    } finally {res.destroy()}
  }
  throw new Error('网页重定向过多')
}
