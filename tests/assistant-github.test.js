import assert from 'node:assert/strict'
import test from 'node:test'
import { githubTrendTopic } from '../src/assistant-github.js'

test('GitHub 项目发现、简短追问与中英文 Trending 主题',()=>{
  for (const [question,want] of [
    ['最近一些github的热点项目',{period:'daily'}],
    ['GitHub热门',{period:'daily'}],
    ['GitHub 上最近的热点',{period:'daily'}],
    ['最近 GitHub 上有什么值得看的？',{period:'daily'}],
    ['每天早上给我推送几个 GitHub 上的宝藏 repo',{period:'daily'}],
    ['What is trending on GitHub?',{period:'daily'}],
    ['本周 GitHub 热门的 Python 机器学习仓库',{period:'weekly',language:'python',topic:'machine-learning'}],
    ['GitHub Trending monthly LLM projects in C++',{period:'monthly',language:'c++',topic:'llm'}],
    ['热门 GitHub 仓库，topic:music-production，过去一周',{period:'weekly',topic:'music-production'}],
    ['Go find me some trending GitHub repositories this week',{period:'weekly'}],
    ['GitHub 上有没有值得收藏的？',{period:'daily'}],
  ]) assert.deepEqual(githubTrendTopic(question),want,question)
})

test('具体仓库、平台新闻或其他资料仍交给原检索路径',()=>{
  for (const question of [
    'GitHub 最近发布了什么公告？','GitHub 上值得看的新闻有哪些？','GitHub 公司近期热点新闻',
    'GitHub 的发展趋势是什么？','GitHub Trending 是什么意思？',
    '查 GitHub 上热门项目acme/example的安装方法',
    'GitHub 上的热门项目 ExampleDB 怎么部署？',
    '打开 https://github.com/acme/demo 看看这个热门项目',
    'GitHub 上这个热门项目的最新版本叫什么？',
    'Gitee 上有什么热门项目？','去年 GitHub 最热门项目是哪些？',null,
  ]) assert.equal(githubTrendTopic(question),null,question)
})
