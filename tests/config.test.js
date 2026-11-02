import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { ConfigManager, applyDeploymentDefaults, defaults, normalizeRandomReplyGroups, normalizeWeatherSubscriptions } from '../src/config.js'

test('云端部署仅迁移本机默认的监听和 NapCat 地址', () => {
  const env = { JIANGYSBOT_SERVER_HOST: '0.0.0.0', JIANGYSBOT_NAPCAT_ENDPOINT: 'ws://napcat:6628' }
  const migrated = applyDeploymentDefaults(structuredClone(defaults), { server: { host: '127.0.0.1' }, napcat: { endpoint: 'ws://127.0.0.1:6628' } }, env)
  assert.equal(migrated.server.host, '0.0.0.0')
  assert.equal(migrated.napcat.endpoint, 'ws://napcat:6628')
})

test('云端部署不覆盖用户保存的自定义连接地址', () => {
  const env = { JIANGYSBOT_SERVER_HOST: '0.0.0.0', JIANGYSBOT_NAPCAT_ENDPOINT: 'ws://napcat:6628' }
  const saved = { server: { host: '192.168.1.8' }, napcat: { endpoint: 'ws://10.0.0.5:6628' } }
  const config = applyDeploymentDefaults({ ...structuredClone(defaults), server: { ...defaults.server, host: saved.server.host }, napcat: { ...defaults.napcat, endpoint: saved.napcat.endpoint } }, saved, env)
  assert.equal(config.server.host, saved.server.host)
  assert.equal(config.napcat.endpoint, saved.napcat.endpoint)
})

test('随机回复配置规范群号并保留独立概率及零概率', () => {
  assert.deepEqual(defaults.bot.randomReplyGroups, [])
  assert.deepEqual(normalizeRandomReplyGroups([
    { groupId: ' 123456789 ', probability: 0.125 },
    { groupId: 987654321, probability: 1 },
    { groupId: '100', probability: 0 },
  ]), [
    { groupId: '123456789', probability: 0.125 },
    { groupId: '987654321', probability: 1 },
    { groupId: '100', probability: 0 },
  ])
})

test('随机回复配置拒绝无效群号、重复群号和越界概率', () => {
  for (const entries of [null, {}, '123456789', [null], ...['', '0', '0123', '-1', '1.5', '群123', Number.MAX_SAFE_INTEGER + 1].map((groupId) => [{ groupId, probability: 0.1 }])]) {
    assert.throws(() => normalizeRandomReplyGroups(entries), { status: 400 })
  }
  for (const probability of [undefined, null, '', '0.1', false, NaN, Infinity, -0.1, 1.01]) {
    assert.throws(() => normalizeRandomReplyGroups([{ groupId: '123456789', probability }]), { status: 400 })
  }
  assert.throws(() => normalizeRandomReplyGroups([
    { groupId: 123456789, probability: 0.1 },
    { groupId: ' 123456789 ', probability: 0.2 },
  ]), /重复/)
})

test('随机回复配置更新替换群列表，校验失败不修改配置或通知服务', async () => {
  const manager = new ConfigManager(); let saves = 0; let changes = 0
  manager.save = async () => { saves += 1 }
  manager.onChange(() => { changes += 1 })
  await manager.update({ bot: { randomReplyGroups: [{ groupId: '123456789', probability: 0.2 }] } })
  const before = structuredClone(manager.value)
  await assert.rejects(manager.update({ bot: { randomReplyGroups: [{ groupId: '123456789', probability: 20 }], randomMinLength: 99 } }), { status: 400 })
  assert.deepEqual(manager.value, before)
  assert.equal(saves, 1); assert.equal(changes, 1)
  await manager.update({ bot: { randomReplyGroups: [{ groupId: '987654321', probability: 0 }] } })
  assert.deepEqual(manager.value.bot.randomReplyGroups, [{ groupId: '987654321', probability: 0 }])
  await manager.update({ bot: { randomReplyGroups: [] } })
  assert.deepEqual(manager.value.bot.randomReplyGroups, [])
})

test('旧全局概率不启用随机回复，分群配置保存后重载仍有效', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'jiangysbot-random-config-'))
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
  await fs.writeFile(path.join(dataDir, 'config.json'), JSON.stringify({ bot: { randomProbability: 1, randomMinLength: 7 } }))
  const script = `
    import assert from 'node:assert/strict'
    import { ConfigManager } from ${JSON.stringify(new URL('../src/config.js', import.meta.url).href)}
    const manager = new ConfigManager()
    await manager.load()
    assert.deepEqual(manager.value.bot.randomReplyGroups, [])
    assert.equal(Object.hasOwn(manager.value.bot, 'randomProbability'), false)
    assert.equal(manager.value.bot.randomMinLength, 7)
    const groups = [{ groupId: '123456789', probability: 0.1 }, { groupId: '987654321', probability: 0 }]
    await manager.update({ bot: { randomReplyGroups: groups, randomProbability: 1 } })
    const reloaded = new ConfigManager()
    await reloaded.load()
    assert.deepEqual(reloaded.value.bot.randomReplyGroups, groups)
    assert.equal(Object.hasOwn(reloaded.value.bot, 'randomProbability'), false)
    await reloaded.update({ bot: { randomReplyGroups: [] } })
    await manager.load()
    assert.deepEqual(manager.value.bot.randomReplyGroups, [])
  `
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, JIANGYSBOT_DATA_DIR: dataDir } })
})

test('天气订阅校验、表情概率和短句范围校验失败时不保存，视觉密钥始终脱敏', async () => {
  assert.deepEqual(normalizeWeatherSubscriptions([{ userId: ' 12345 ', city: ' 上海 ' }]), [{ userId: '12345', city: '上海', enabled: true }])
  assert.throws(() => normalizeWeatherSubscriptions([{ userId: '12345' }, { userId: '12345' }]), { status: 400 })
  assert.throws(() => normalizeWeatherSubscriptions([{ userId: '../bad' }]), { status: 400 })
  const manager = new ConfigManager(); let saves = 0; manager.save = async () => { saves += 1 }
  for (const patch of [{ memes: { probability: 1.1 } }, { bot: { maxReplySentences: 4 } }, { bot: { maxSentenceLength: 100 } }, { vision: { maxImages: 0 } }]) await assert.rejects(manager.update(patch), { status: 400 })
  assert.equal(saves, 0)
  await manager.update({ vision: { apiKey: 'secret-test-value' } })
  assert.equal(manager.publicValue().vision.apiKey, '********')
  await manager.update({ vision: { apiKey: '********' } })
  assert.equal(manager.value.vision.apiKey, 'secret-test-value')
})
