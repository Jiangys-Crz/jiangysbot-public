import assert from 'node:assert/strict'
import test from 'node:test'
import { Logger } from '../src/logger.js'

test('控制台隐藏 web/http 与 adapter 日志', () => {
  const logger = new Logger()
  assert.equal(logger.visible({ source: 'web/http' }), false)
  assert.equal(logger.visible({ source: 'adapter/napcat' }), false)
  assert.equal(logger.visible({ source: 'JiangysBot/Weather' }), true)
})
