const languages = [
  ['typescript', /\btypescript\b|\bts\b/i],
  ['javascript', /\bjava\s?script\b|\bjs\b/i],
  ['python', /\bpython\b/i],
  ['c++', /\bc\+\+|\bcpp\b/i],
  ['c#', /\bc#|\bcsharp\b/i],
  ['java', /\bjava\b/i],
  ['go', /\bgolang\b|\bgo\b\s*(?:$|语言|(?:的)?(?:项目|仓库)|repo(?:s|sitories)?\b|projects?\b)|(?:用|基于|语言[:： ]*)\s*go\b/i],
  ['c', /\bc\b(?:\s*语言|\s*项目|\s*仓库|\s+(?:projects?|repos?)\b)/i],
  ...['rust','kotlin','swift','ruby','php','scala','dart','julia','lua','shell'].map(name=>[name,new RegExp('\\b'+name+'\\b','i')]),
]

const topics = [
  ['llm', /\bllms?\b|大(?:型)?(?:语言)?模型|large language models?/i],
  ['machine-learning', /机器学习|machine[- ]learning|\bml\b/i],
  ['deep-learning', /深度学习|deep[- ]learning/i],
  ['artificial-intelligence', /人工智能|\bai\b|artificial intelligence/i],
  ['computer-vision', /计算机视觉|computer[- ]vision/i],
  ['robotics', /机器人(?:学|技术)?|\brobotics\b/i],
  ['database', /数据库|\bdatabases?\b/i],
  ['developer-tools', /开发(?:者)?工具|developer tools?/i],
]

// Recognise explicit requests for a GitHub discovery feed. Other research,
// including a particular repository or company announcement, stays with search.
export function githubTrendTopic(value) {
  if (typeof value !== 'string') return null
  const text=value.normalize('NFKC').trim()
  if (!/\bgithub\b/i.test(text)) return null
  const withoutFeedLinks=text.replace(/(?:https?:\/\/)?github\.com\/(?:trending|topics)(?:\/[\w%+#-]+)?\b/gi,' ')
  if (/[\w.-]+\/[\w.-]+/.test(withoutFeedLinks) || /发布说明|发行说明|更新日志|最新版本|发版|release notes?|\bchangelog\b|\blatest (?:release|version)\b/i.test(text)) return null
  if (/(?:怎么|如何)(?:安装|部署|配置)|谁(?:在)?维护|更新了什么|这(?:个|一)(?:项目|仓库).{0,12}(?:用途|做什么|干什么)|how (?:do i|to) (?:install|build|deploy)|who maintains/i.test(text)) return null
  if (/怎么(?:用|打开|访问|查看)|如何(?:使用|打开|访问|查看)|打不开|是什么意思|how (?:does|to (?:use|access))|what is github trending/i.test(text)) return null
  const trends=/\bgithub\s*(?:trending\b|trends\b|热(?:门)?榜|趋势榜)|github\.com\/trending\b|\btrending\s+on\s+github\b|github\s*(?:上(?:的)?|的)?\s*趋势(?:[\s?？。！!]|$)/i
  const repositories=/项目|仓库|开源库|开源软件|\b(?:repo(?:s|sitor(?:y|ies))?|projects?|open[- ]source (?:tools?|libraries))\b/i
  const discovery=/热门|热点|火爆|最火|火热|爆火|走红|热榜|排行榜?|热度|趋势|宝藏|优质|值得(?:关注|看|收藏)|推荐|\b(?:trending|hottest|hot|popular|top|best|recommend(?:ed)?|gems?|rising|noteworthy)\b/i
  const browseGithub=/github\s*上\s*(?:最近|今天|近期)?\s*有(?:没有|什么|啥|哪些)\s*(?:值得(?:一?看看?|关注|收藏)|好玩|有意思)的[呢吗啊呀\s?？。！!]*$/i
  const shortFeed=/github\s*(?:上|的)?\s*(?:(?:最近|近期|今天|目前|今日|本周|本月)(?:的)?)?\s*(?:有什么|有哪些)?\s*(?:热门|热点)(?:(?:都有|有|是)(?:哪些|什么|啥))?[呢吗啊呀\s?？。！!]*$/i
  if (!trends.test(text) && !browseGithub.test(text) && !shortFeed.test(text) && !(repositories.test(text) && discovery.test(text))) return null
  if (/年度|今年|去年|上个月|上月|上(?:个)?星期|上(?:个)?周|年榜|季度|last (?:year|calendar month)|this (?:year|quarter)|annual(?:ly)?/i.test(text)) return null

  const period=/本月|这个月|月榜|(?:近|过去)(?:一个?|1个?)月|(?:最近|过去)\s*(?:30|三十)\s*天|this month|past month|monthly|last 30 days/i.test(text) ? 'monthly' :
    /本周|这(?:一|个)?(?:周|星期)|周榜|(?:近|过去)(?:一|1)(?:周|个?星期)|(?:最近|过去)\s*(?:7|七)\s*天|this week|past week|weekly|last 7 days/i.test(text) ? 'weekly' : 'daily'
  const language=languages.find(([,match])=>match.test(text))?.[0]
  const explicitTopic=text.match(/(?:\btopic:\s*|github\.com\/topics\/)([a-z\d][a-z\d-]{0,49})(?![a-z\d-])/i)?.[1].toLowerCase()
  const topic=explicitTopic || topics.find(([,match])=>match.test(text))?.[0]
  return {period,...(language && {language}),...(topic && {topic})}
}
