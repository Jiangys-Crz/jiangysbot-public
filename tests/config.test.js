import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { ConfigManager, applyDeploymentDefaults, defaults, normalizeRandomReplyGroups, normalizeWeatherSubscriptions, qqCredentials } from '../src/config.js'

test('云端部署迁移本机默认的监听地址，保留自定义地址', () => {
  const env = { JIANGYSBOT_SERVER_HOST: '0.0.0.0', JIANGYSBOT_NAPCAT_ENDPOINT: 'ws://napcat:6628' }
  const migrated = applyDeploymentDefaults(structuredClone(defaults), { server: { host: '127.0.0.1' } }, env)
  assert.equal(migrated.server.host, '0.0.0.0')
  assert.equal(migrated.napcat, undefined)
  const saved = { server: { host: '192.168.1.8' } }
  const config = applyDeploymentDefaults({ ...structuredClone(defaults), server: { ...defaults.server, host: saved.server.host } }, saved, env)
  assert.equal(config.server.host, saved.server.host)
})

test('QQ 凭证配置支持环境变量，密钥脱敏并在空白更新时保留', async () => {
  const manager = new ConfigManager()
  manager.save = async () => {}
  manager.value.napcat = { token: 'legacy' }
  await manager.update({ qq: { appId: ' 12345 ', appSecret: 'test-secret' } })
  assert.deepEqual(qqCredentials(manager.value, {}), { appId: '12345', appSecret: 'test-secret' })
  assert.deepEqual(qqCredentials(manager.value, { JIANGYSBOT_QQ_APP_ID: ' 67890 ', JIANGYSBOT_QQ_APP_SECRET: 'test-env' }), { appId: '67890', appSecret: 'test-env' })
  assert.equal(manager.publicValue().qq.appSecret, '********')
  assert.equal(manager.publicValue().napcat, undefined)
  for (const appSecret of ['********', '   ']) await manager.update({ qq: { appSecret } })
  assert.equal(manager.value.qq.appSecret, 'test-secret')
  await assert.rejects(manager.update({ qq: { appId: 'invalid' } }), { status: 400 })
  const openId = 'DDDDDDDDDDDDDDDDDDDDDDDDDDDD0004'
  assert.deepEqual(normalizeRandomReplyGroups([{ groupId: openId, probability: 0 }]), [{ groupId: openId, probability: 0 }])
  assert.deepEqual(normalizeWeatherSubscriptions([{ userId: openId }]), [{ userId: openId, city: '', enabled: true }])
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

test('确认扫码才使用新凭据，保存失败保留原配置，并发更新只接受当前连接版本',async()=>{
  const manager=new ConfigManager()
  manager.save=async()=>{}
  await manager.update({qq:{appId:'11111',appSecret:'old-test'}})
  const original=manager.value
  const revision=manager.qqRevision
  const credentials={appId:'22222',appSecret:'new-test'}
  manager.save=async()=>{ throw Error('磁盘暂不可写') }
  await assert.rejects(manager.bindQQ(credentials,revision),/磁盘暂不可写/)
  assert.equal(manager.value,original)
  assert.equal(manager.qqRevision,revision)
  let persisted
  manager.save=async value=>{ persisted=structuredClone(value) }
  const [updated]=await Promise.all([manager.bindQQ(credentials,revision),manager.update({bot:{name:'并发更改'}})])
  assert.equal(updated.qq.appSecret,'********')
  assert.equal(persisted.bot.name,'并发更改')
  assert.deepEqual(qqCredentials(persisted,{JIANGYSBOT_QQ_APP_ID:'99999',JIANGYSBOT_QQ_APP_SECRET:'old-env'}),credentials)
  await assert.rejects(manager.bindQQ({appId:'33333',appSecret:'wrong-test'},revision),{status:409})
  assert.equal(manager.value.qq.appId,'22222')
})

test('已确认的扫码绑定在重新启动后仍优先于原部署的环境凭据', async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'jiangysbot-paired-config-'))
  t.after(()=>fs.rm(dir,{recursive:true,force:true}))
  const script=`
    import assert from 'node:assert/strict'
    import {ConfigManager,qqCredentials} from ${JSON.stringify(new URL('../src/config.js',import.meta.url).href)}
    const manager=new ConfigManager()
    await manager.load()
    assert.equal(qqCredentials(manager.value).appId,'32000')
    await manager.bindQQ({appId:'42000',appSecret:'fixture-scanned'},manager.qqRevision)
    const restarted=new ConfigManager()
    await restarted.load()
    assert.deepEqual(qqCredentials(restarted.value),{appId:'42000',appSecret:'fixture-scanned'})
    assert.equal(restarted.publicValue().qq.appSecret,'********')
  `
  await promisify(execFile)(process.execPath,['--input-type=module','-e',script],{env:{
    ...process.env,JIANGYSBOT_DATA_DIR:dir,JIANGYSBOT_QQ_APP_ID:'32000',JIANGYSBOT_QQ_APP_SECRET:'fixture-env',
  }})
})
