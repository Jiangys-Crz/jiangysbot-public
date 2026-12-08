import { createHash } from 'node:crypto'
import { cosine, localEmbedding } from './utils.js'

// Keep the retrieval document in the same commit as its task. A delete,
// reschedule or restore therefore needs no separate vector-store transaction.
function documentText(record) {
  const fields = [record.subject, record.title, record.content, record.job?.target,
    typeof record.target === 'string' && record.target, ...(record.items || []), record.prompt]
  return [...new Set(fields.filter(value => typeof value === 'string' && value.trim()))].join('\n').normalize('NFKC')
}

export function indexTaskRecord(record) {
  const document = documentText(record)
  const key = createHash('sha256').update(document).digest('hex')
  if (record.taskIndexKey === key && record.taskEmbedding?.length === 256) return record
  return {...record, taskIndexKey:key, taskEmbedding:localEmbedding(document)}
}

function terms(text) {
  const tokens = new Set()
  for (const word of text.toLowerCase().match(/[a-z0-9]+|\p{Script=Han}+/gu) || []) {
    if (word.length < 2 || !/\p{Script=Han}/u.test(word)) tokens.add(word)
    else for (let i = 1; i < word.length; i++) tokens.add(word.slice(i - 1, i + 1))
  }
  return tokens
}

// Callers supply the current user's authorized live rows. Scores determine
// which records the model can consult, never permission to change a record.
export function retrieveTaskRows(rows, query, limit = 6) {
  const text = String(query || '').normalize('NFKC').trim().toLowerCase()
  if (!text || !rows.length) return []
  const needles = terms(text)
  const vector = localEmbedding(text)
  return rows.map(row => {
    const document = documentText(row).toLowerCase()
    const matches = [...needles].filter(term => document.includes(term)).length
    const similarity = cosine(vector, row.taskEmbedding || localEmbedding(document))
    const score = matches ? similarity + matches / needles.size : 0
    return {row,score}
  }).filter(hit => hit.score >= 0.23).sort((a,b) => b.score - a.score)
    .slice(0, limit).map(hit => hit.row)
}
