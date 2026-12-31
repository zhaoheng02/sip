/**
 * [INPUT]: 合成书架与随包公版书目。
 * [OUTPUT]: 核对选书范围、原句归属、排序与追问。
 * [POS]: 三端荐书的本机规则测试。无网络与用户文件。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { test, expect } from 'nsh/test'
import { bookRequest, lookupTerm, readingSample, recommendBooks, type ShelfEntry } from '../src/utils/bookAdvice'
const shelf: ShelfEntry[] = [
  { id: 'a', title: '海风', author: '甲', language: 'zh' },
  { id: 'b', title: '海风', author: '乙', language: 'zh' },
  { id: 'c', title: '历史', author: '丙', finished: true },
  { id: 'd', title: '天文学入门', author: '丁', language: 'zh', progress: 0.3 },
  { id: 'e', title: '天文摘录', author: '甲', excerpt: true },
  { id: 'f', title: '天文图册', author: '乙', cloud: true },
]
const traces = [{ id: 'highlight-1', source: 'a', quote: '私人原话', note: '我对天文学的解释存疑' }]
test('先找主题再截取候选，保留本机编号', () => {
  const found = recommendBooks(bookRequest('从我的书架推荐一本关于天文的书')!, shelf, traces)
  expect(found[0].id).toBe('d')
  expect(found[0].evidence).toBe('highlight-1')
  expect(JSON.stringify(found).includes('私人原话')).toBe(false)
  expect(bookRequest('推荐图书')?.count).toBe(1)
  expect(bookRequest('不要推荐书')).toBe(undefined)
  expect(bookRequest('推荐一档播客')).toBe(undefined)
})
test('只有可读版本可入选今晚。保护私密与已读范围', () => {
  const found = recommendBooks(bookRequest('推荐几本今晚能读的书')!, shelf, traces)
  expect(found.every((b) => b.kind === 'local' && b.id !== 'c')).toBe(true)
  const plain = recommendBooks({ ...bookRequest('推荐图书')!, private: true }, shelf, traces)
  expect(plain[0].kind).toBe('public')
  expect(plain[0].evidence).toBe(undefined)
  expect(recommendBooks({ ...bookRequest('推荐图书')!, private: true, local: true }, shelf, traces).length).toBe(0)
})
test('同名作者不合并，按原来的顺序识别追问', () => {
  const q = '从我的书架推荐两本关于海风的书'
  const pair = recommendBooks(bookRequest(q)!, shelf, [])
  expect(pair.length).toBe(2)
  expect(recommendBooks(bookRequest('第二本有中文版吗', q)!, shelf.slice().reverse(), [], pair)[0].id).toBe(pair[1].id)
  expect(recommendBooks(bookRequest('换一本', q)!, shelf, [], pair).length).toBe(0)
})
test('精选书目可用译名查找，语言不符不冒充中译本', () => {
  expect(recommendBooks(bookRequest('帮我找《瓦尔登湖》')!, [], [])[0].id).toBe('205')
  expect(recommendBooks(bookRequest('帮我找《瓦尔登湖》中文版')!, [], []).length).toBe(0)
})

test('本机约束与划线主题。单条划线不能给无关书背书', () => {
  expect(bookRequest('从书架推荐几本书')?.local).toBe(true)
  expect(bookRequest('本地推荐一本书')?.local).toBe(true)
  const local = bookRequest('从我的书架推荐几本书')!
  const narrow = bookRequest('只从我书架上找一本今晚能读的中文书')!
  expect(recommendBooks(narrow, shelf, [])[0].kind).toBe('local')
  const note = bookRequest('看看我最近的划线，接下来读什么')!
  expect(recommendBooks({ ...note, local: true }, shelf, traces, [], '天文学')[0].id).toBe('d')
  expect(recommendBooks({ ...note, local: true }, shelf, traces, [], '无关数据').length).toBe(0)
  const prev = recommendBooks(local, shelf, [])
  expect(lookupTerm(bookRequest('第二本有中文版吗', local.query)!, prev)).toBe(prev[1].title)
  expect(lookupTerm(bookRequest('帮我找《瓦尔登湖》中文版')!)).toBe('瓦尔登湖')
})

test('检索词保留主题中的实义字。禁用个人资料不借用旧划线', () => {
  expect(lookupTerm(bookRequest('推荐点人工智能的书')!)).toBe('人工智能')
  expect(lookupTerm(bookRequest('推荐几本能源的书')!)).toBe('能源')
  expect(lookupTerm(bookRequest('看看我最近的划线，接下来读什么')!)).toBe('')
  expect(
    recommendBooks(bookRequest('不用我的记录，推荐几本书')!, shelf, traces).every(
      (b) => b.kind === 'public' && !b.evidence,
    ),
  ).toBe(true)
})

test('试读只接受核过目录锚点的公开书号', () => {
  expect(readingSample('205')?.url).toBe('https://www.gutenberg.org/cache/epub/205/pg205-images.html#chap06')
  expect(readingSample('205?other')).toBeUndefined()
  expect(readingSample('24264')).toBeUndefined()
})

test('带我学透入口与作答即使包含小说或书字也不误触发荐书', () => {
  expect(
    bookRequest('[学透作答] 阶段：probe\n题目：写小说怎么让人产生代入感？\n选择：A. 不知道怎么制造冲突\n把握度：很确定'),
  ).toBeUndefined()
  expect(bookRequest('带我学透写小说')).toBeUndefined()
  expect(bookRequest('/学透 写小说')).toBeUndefined()
  expect(bookRequest('推荐几本小说')?.count).toBe(3)
})
