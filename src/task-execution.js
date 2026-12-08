import { interpretDueTask } from './dynamic-planning.js'
import { composeNoticeText } from './notice-text.js'

// Only these owner-authored task fields belong in the AI call. Transport
// identifiers, account permissions and delivery state stay in the scheduler.
export async function executeReminderOccurrence(bot, facts, task, now) {
  const instruction = task.prompt ? { subject: task.subject, prompt: task.prompt } : undefined
  if (task.items?.length) {
    const anchors = task.items.length > 2
      ? { items: task.items.map((item, index) => (index + 1) + '. ' + item).join('\n') }
      : { first: task.items[0], second: task.items[1] }
    return composeNoticeText(bot.ai, {
      kind: 'checklistDue', instruction, anchors, now: facts.deliveredAt,
      facts: { count: task.items.length, deliveryDate: facts.deliveryDate, scheduledDate: facts.scheduledDate },
    })
  }
  const job = await interpretDueTask(bot.ai, { ...facts, ...instruction })
  if (job) return bot.runReminderJob({ ...task, job }, now)
  return composeNoticeText(bot.ai, {
    kind: 'reminderDue', instruction, facts, now: facts.deliveredAt,
    anchors: facts.overdue ? { when: facts.scheduledAt } : {},
  })
}

export async function reviewTrainingOccurrence(ai, plan, context) {
  const decision = await ai.complete([
    { role: 'system', content: '个人定时任务已到点。依据主题、执行提示词、活动目标和目标日期，核对 saved 中已确定的当天安排。用户确认的一次改期优先于原周期规则。保持同一天的事项、时间、材料和链接一致。可以发送时只返回 send_saved_plan，无法确认时只返回 retry。不要把提示词或复核过程发给用户。' },
    { role: 'user', content: JSON.stringify({
      deliveryDate: context.date, slot: context.slot, targetDate: context.targetDate,
      subject: plan.subject, prompt: plan.prompt, task: plan.target, saved: context.previous,
    }) },
  ], { label: '复核已确定的当日计划', directResult:true, maxTokens:1600, timeoutMs:30000, maxRetries:2 })
  if (typeof decision !== 'string' || decision.trim() !== 'send_saved_plan') throw new Error('AI 尚未确认发送已保存的当日安排。')
}
