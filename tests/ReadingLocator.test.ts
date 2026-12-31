/**
 * [INPUT]: 重复原句、十万字文稿、中文与 emoji。
 * [OUTPUT]: 验证重复段、表情和长文定位。验证两端定位不误跳，不拆字符，跨段重排可恢复。
 * [POS]: 验收原文匹配与版本变化，不依赖网络或本机阅读资料。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import {test,expect} from 'nsh/test'
import {rememberPlace,findPlace,locateBlocks,minutes} from '../src/utils/readingLocator'
test('阅读接续排除同句歧义，允许重新分段',()=>{
  const p=rememberPlace('开头的内容，接着上次读完这句话。',6,.4)
  const raw='开头的内容，\n接着上次 读完这句话。'
  const hit=findPlace(raw,p)!
  expect(raw.slice(hit.start,hit.end)).toBe('接着上次 读完这句话。')
  expect(findPlace(raw+raw,p)).toBe(null)
  expect(findPlace('不同版本',p)).toBe(null)
  expect(locateBlocks([{text:'前言'},{text:raw}],p)?.index).toBe(1)
})
test('定位长文和代理对，旧段落偏移不当成页码',()=>{
  const raw='远方的海岸线和风声。'.repeat(10000)+'🌊唯一的结尾。'
  const p=rememberPlace(raw,raw.indexOf('🌊')+1,.95)
  expect(p.quote).toBe('🌊唯一的结尾。')
  expect(findPlace(raw,p)?.start).toBe(raw.indexOf('🌊'))
  expect(minutes('the sentence '.repeat(210))).toBe(2)
})
