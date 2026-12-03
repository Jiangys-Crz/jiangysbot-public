import fs from 'node:fs/promises'
import path from 'node:path'
import { DATA_DIR, readJson } from './utils.js'

const memoryFolders = { conversation: 'conversation_logs', rag: 'rag_memories' }
const counts = () => ({ private: 0, group: 0, other: 0 })

function memoryScope(file) {
  if (file.startsWith('private-')) return 'private'
  if (file.startsWith('group-')) return 'group'
  return 'other'
}

async function directoryEntries(directory) {
  try { return await fs.readdir(directory, { withFileTypes: true }) }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
}

async function memoryFiles(type, dataDir) {
  const directory = path.join(dataDir, memoryFolders[type])
  const files = (await directoryEntries(directory)).filter((entry) => entry.isFile() && entry.name.endsWith('.json')).map((entry) => entry.name)
  return { directory, files }
}

export async function listMemoryFiles(type, scope = '', dataDir = DATA_DIR) {
  const { directory, files } = await memoryFiles(type === 'conversation' ? 'conversation' : 'rag', dataDir)
  const selected = files.filter((file) => !scope || memoryScope(file) === scope)
  const result = []
  for (let index = 0; index < selected.length; index += 16) {
    const batch = await Promise.all(selected.slice(index, index + 16).map(async (file) => {
      const records = await readJson(path.join(directory, file), [])
      return { file, entries: Array.isArray(records) ? records.length : 0, scope: memoryScope(file) }
    }))
    result.push(...batch)
  }
  return result
}

function memoryCounts(files) {
  const result = counts()
  for (const file of files) result[memoryScope(file)] += 1
  return result
}

const knownDataNames = new Set([
  'auth.json', 'config.json', 'runtime.json', 'users.json', 'qq-targets.json',
  'knowledge-base.json', 'common_sense.txt', 'output_censor.txt', 'dialogues', 'event',
  'conversation_logs', 'rag_memories', 'logs', 'memes', 'emojis',
  'course-data.json', 'reminders.json', 'reminders', 'schedule-reminders.json',
  'scheduled-tasks.json', 'weather-reminders.json', 'training-plans.json',
])

export async function dataCatalog({ bot, store, courseStore, knowledgeBase, trainingPlans, qq, config, dataDir = DATA_DIR }) {
  const [chat, rag, root, logs, events, dialogues, emoji, legacyReminders] = await Promise.all([
    memoryFiles('conversation', dataDir), memoryFiles('rag', dataDir), directoryEntries(dataDir),
    ...['logs', 'event', 'dialogues', 'emojis', 'reminders'].map((folder) => directoryEntries(path.join(dataDir, folder))),
  ])
  const conversations = memoryCounts(chat.files)
  const memory = memoryCounts(rag.files)
  const sources = knowledgeBase.list()
  const courses = courseStore.status()
  const targets = qq.knownTargets()
  const rootNames = new Set(root.map((entry) => entry.name))
  const item = (label, count, page, description) => ({ label, count, ...(page ? { page } : {}), ...(description ? { description } : {}) })
  const memoryItem = (label, count, memoryType, scope) => ({ ...item(label, count, 'memory', '文件'), memoryType, scope })
  const category = (label, ...entries) => ({ label, entries })
  return {
    sections: [
      category('会话与记忆',
        memoryItem('私聊记录', conversations.private, 'conversation', 'private'),
        memoryItem('群聊记录', conversations.group, 'conversation', 'group'),
        memoryItem('私聊长期记忆', memory.private, 'rag', 'private'),
        memoryItem('群聊长期记忆', memory.group, 'rag', 'group'),
        memoryItem('其他历史会话', conversations.other, 'conversation', 'other'),
        memoryItem('其他历史记忆', memory.other, 'rag', 'other')),
      category('知识与资料',
        item('网页知识来源', sources.filter((source) => source.sourceUrl).length, 'knowledge'),
        item('本地知识来源', sources.filter((source) => !source.sourceUrl).length, 'knowledge'),
        item('资料片段', knowledgeBase.status().chunks, 'knowledge'),
        item('固定对话资料', dialogues.filter((entry) => entry.isFile()).length),
        item('机器人常识', Number(rootNames.has('common_sense.txt'))),
        item('输出屏蔽词表', Number(rootNames.has('output_censor.txt')))),
      category('课表与日程',
        item('课程', courses.courses, 'schedule'), item('考试', courses.exams, 'schedule'),
        item('天气订阅', (config.value.weather.subscriptions || []).length, 'features')),
      category('定时任务',
        item('个人提醒与单次委托', bot.reminders.list().length, 'features'),
        item('训练、资讯与周期委托', trainingPlans.list().length, 'research'),
        item('后台定时发送', bot.scheduledTasks.list().length, 'features')),
      category('用户与素材',
        item('用户资料', Object.keys(store.users).length, 'users'),
        item('已识别的官方单聊', targets.private.length, 'connection'),
        item('已识别的官方群聊', targets.group.length, 'connection'),
        item('表情包素材', bot.memes.list().length, 'memes'),
        item('历史表情资料', emoji.filter((entry) => entry.isFile()).length),
        item('互动事件', events.filter((entry) => entry.isFile()).length)),
      category('运行与迁移',
        item('历史运行日志', logs.filter((entry) => entry.isFile()).length, 'logs', '按日保存'),
        item('历史提醒资料', legacyReminders.filter((entry) => entry.isFile()).length),
        item('其他归档条目', root.filter((entry) => !entry.name.startsWith('.') && !knownDataNames.has(entry.name)).length)),
    ],
  }
}
