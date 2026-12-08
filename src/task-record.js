import { indexTaskRecord } from './task-retrieval.js'

export function taskInstructionFields(input) {
  const {subject,prompt} = input || {}
  if (subject == null && prompt == null) return {}
  if (typeof subject !== 'string' || typeof prompt !== 'string' ||
      !subject.trim() || !prompt.trim() || subject.length > 120 || prompt.length > 2000 ||
      /[\r\n]/u.test(subject) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]|\[CQ:/iu.test(subject+prompt)) {
    throw new Error('定时任务需要有效的主题和提示词。')
  }
  return {subject:subject.trim(),prompt:prompt.trim()}
}

function intent(record) {
  const plan = record.job || record
  return {
    mode:record.job?.mode || record.mode || 'reminder',
    content:record.job?.target || record.target || record.content,
    ...(plan.mode === 'general' && plan.datedPlan && {datedPlan:true,planTopic:plan.planTopic}),
    ...(record.job && {reminderContent:record.content}),
    ...(record.items?.length && {items:record.items}),
    ...(record.platform && {platform:record.platform}),
    ...(record.difficulty && {difficulty:record.difficulty}),
  }
}

// A time-only edit keeps the existing instructions. Legacy records without
// instructions are hydrated on first delivery or an edit of the task content.
export async function prepareTaskRecord(record, previous, draftTask, {hydrate=false} = {}) {
  const fields = taskInstructionFields(record)
  const details = intent(record)
  const changed = !previous || JSON.stringify(details) !== JSON.stringify(intent(previous))
  const supplied = fields.prompt && (fields.prompt !== previous?.prompt || fields.subject !== previous?.subject)
  if (draftTask && !supplied && (changed || hydrate && !fields.prompt)) {
    const generated = await draftTask({...details, previous:previous && {
      subject:previous.subject,prompt:previous.prompt,content:intent(previous).content,
    }, schedule:record.slots || {dueAt:record.dueAt,recurrence:record.recurrence}})
    const validated = taskInstructionFields(generated)
    if (!validated.prompt) throw new Error('定时任务暂未生成提示词。')
    return indexTaskRecord({...record,...validated})
  }
  return indexTaskRecord(record)
}
