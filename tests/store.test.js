import assert from 'node:assert/strict'
import test from 'node:test'
import { Store } from '../src/store.js'

test('按当前群独立生成好感度排行', () => {
  const store = new Store({ value: { favorability: { initial: 30 } } }, { info() {} })
  store.users = {
    '1': { userId: '1', username: '甲', groupFavorability: { '100': 35, '200': 90 }, groupNicknames: { '100': '群名甲' } },
    '2': { userId: '2', username: '乙', groupFavorability: { '100': 50 }, groupNicknames: {} },
    '3': { userId: '3', username: '丙', groupFavorability: {}, groupNicknames: { '100': '群名丙' } },
    '4': { userId: '4', username: '其他群', groupFavorability: { '200': 100 }, groupNicknames: {} },
  }
  assert.deepEqual(store.groupFavorabilityRanking('100'), [
    { userId: '2', username: '乙', value: 50 },
    { userId: '1', username: '群名甲', value: 35 },
    { userId: '3', username: '群名丙', value: 30 },
  ])
})

test('批量删除用户只移除已存在的用户，并只保存一次', async () => {
  const store = new Store({ value: { favorability: { initial: 30 } } }, { info() {} })
  store.users = { '1': { userId: '1' }, '2': { userId: '2' } }
  let saves = 0; store.saveUsers = async () => { saves += 1 }
  assert.deepEqual(await store.removeUsers(['1', '1', '不存在']), ['1'])
  assert.deepEqual(Object.keys(store.users), ['2'])
  assert.equal(saves, 1)
})
