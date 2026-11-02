import assert from 'node:assert/strict'
import test from 'node:test'
import { detectWeatherQuery, WeatherService } from '../src/weather.js'
import { shanghaiDate } from '../src/utils.js'

test('识别城市、日期和生活建议天气问法', () => {
  assert.deepEqual(detectWeatherQuery('北京明天天气怎么样？'), { city: '北京', dayOffset: 1, rangeDays: 1, original: '北京明天天气怎么样？' })
  assert.equal(detectWeatherQuery('明天上海天气如何').city, '上海')
  assert.equal(detectWeatherQuery('帮我查一下南充市未来3天天气').rangeDays, 3)
  assert.equal(detectWeatherQuery('今天适合干什么？').city, '')
  assert.equal(detectWeatherQuery('后天天气').dayOffset, 2)
})

test('普通聊天不会误触发天气查询', () => {
  assert.equal(detectWeatherQuery('天气不错'), null)
  assert.equal(detectWeatherQuery('怎么提高运动水平'), null)
  assert.equal(detectWeatherQuery('我今天出门了'), null)
})

test('天气事实包含实时、预报和相关生活指数', () => {
  const service = new WeatherService({ value: { weather: {} } }, { info() {} })
  const data = {
    province: '四川省', city: '南充市', weather: '阴', temperature: 25, feels_like: 28, humidity: 91,
    wind_direction: '南风', wind_power: '2级', aqi: 34, aqi_category: '优',
    forecast: [{ date: shanghaiDate(), week: '星期六', temp_min: 21, temp_max: 28, weather_day: '阵雨', weather_night: '阴', pop: 80 }],
    life_indices: { umbrella: { level: '需要雨伞', advice: '外出请带伞' }, clothing: { level: '热', advice: '穿轻薄夏装' }, exercise: { level: '适宜', advice: '适合运动' }, travel: { level: '适宜', advice: '适合出行' } },
  }
  const reply = service.buildReply(data, { city: '南充', dayOffset: 0, rangeDays: 1, original: '今天要带伞吗？' })
  assert.match(reply.facts, /当前：阴，25℃/)
  assert.match(reply.facts, /降水概率80%/)
  assert.match(reply.facts, /雨伞：需要雨伞/)
  assert.match(reply.prompt, /用你原有的人格和口吻/)
})
