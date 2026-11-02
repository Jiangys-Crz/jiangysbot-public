function unescapeCQ(value) { return String(value).replaceAll('&#44;', ',').replaceAll('&#91;', '[').replaceAll('&#93;', ']').replaceAll('&amp;', '&') }

export function visualSegments(message) {
  const segments = Array.isArray(message) ? message : [...String(message || '').matchAll(/\[CQ:(image|mface|face),([^\]]*)\]/g)].map((match) => ({
    type: match[1], data: Object.fromEntries(match[2].split(',').map((part) => { const index = part.indexOf('='); return [part.slice(0, index), unescapeCQ(part.slice(index + 1))] })),
  }))
  return segments.filter((item) => ['image', 'mface', 'face'].includes(item?.type))
}

export function safeImageSource(value) {
  const source = String(value || '').trim()
  if (/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(source) && source.length <= 7 * 1024 * 1024) return source
  if (/^base64:\/\/[A-Za-z0-9+/]+={0,2}$/.test(source) && source.length <= 7 * 1024 * 1024) return `data:image/jpeg;base64,${source.slice(9)}`
  try { const url = new URL(source); if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href } catch {}
  return null
}

export async function imageSources(segments, onebot, limit = 3) {
  const sources = []
  for (const segment of segments.filter((item) => item.type !== 'face').slice(0, limit)) {
    let source = safeImageSource(segment.data?.url) || safeImageSource(segment.data?.file)
    if (!source && segment.data?.file) {
      const image = await onebot.call('get_image', { file: segment.data.file })
      source = safeImageSource(image?.url) || safeImageSource(image?.file)
    }
    if (source) sources.push(source)
  }
  return sources
}
