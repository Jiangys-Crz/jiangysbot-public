import { stripMemeActions } from './memes.js'

export const NO_GROUP_REPLY = '[NO_REPLY]'

export function priorGroupContext(entries, event, text) {
  if (event.message_id != null) return entries.filter((item) => item.role !== 'user' || String(item.messageId || '') !== String(event.message_id))
  const previous = [...entries]
  const current = new Set([String(text), event.imageDescription ? `图片内容：${event.imageDescription}` : ''])
  for (let count = 0; count < 2; count += 1) {
    const last = previous.at(-1)
    if (last?.role !== 'user' || String(last.userId || '') !== String(event.user_id) || !current.has(last.content)) break
    previous.pop()
  }
  return previous
}

export function quotedMessageId(message) {
  if (Array.isArray(message)) return message.find((item) => item?.type === 'reply')?.data?.id ?? null
  if (typeof message !== 'string') return null
  const params = message.match(/\[CQ:reply,([^\]]*)\]/u)?.[1]
  return params?.split(',').find((part) => part.startsWith('id='))?.slice(3) || null
}

export function groupHistory(entries, botId) {
  return entries.slice(-12).flatMap((item) => {
    const content = item.role === 'assistant' ? stripMemeActions(item.content) : String(item.content || '')
    if (!content) return []
    return [{
      speaker: item.role === 'assistant' ? '当前机器人' : '群成员',
      speakerId: String(item.role === 'assistant' ? botId || '' : item.userId || ''),
      name: item.role === 'assistant' ? '当前机器人' : String(item.name || item.username || ''),
      replyTo: item.role === 'assistant' ? String(item.userId || '') : (item.addressedTo || []),
      content: content.slice(0, 600), time: item.time || '',
    }]
  })
}

export function namesBotDirectly(text, names = []) {
  const value = String(text || '').trim()
  return names.some((name) => {
    if (!name || !value.startsWith(name)) return false
    const rest = value.slice(name.length)
    return /^[\s，,:：你您？?!！]/u.test(rest) || /^(?:在吗|帮我|请问|能不能|可以)/u.test(rest)
  })
}

export function unclearSecondPerson(text, names = []) {
  return /你(?!们)|您|咱俩|咱两/u.test(String(text)) && !namesBotDirectly(text, names)
}

export function parseGroupDecision(value) {
  try {
    const text = String(value || '')
    const result = JSON.parse(text.match(/\{[\s\S]*\}/u)?.[0] || text)
    if (!['bot', 'group', 'others', 'uncertain'].includes(result.target) || typeof result.should_reply !== 'boolean' || !Number.isFinite(result.confidence) || result.confidence < 0 || result.confidence > 1) return null
    return { target: result.target, shouldReply: result.should_reply, confidence: result.confidence, reason: String(result.reason || '').slice(0, 160) }
  } catch { return null }
}
