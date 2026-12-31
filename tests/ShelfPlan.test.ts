/**
 * [INPUT]: 合成书目、书单与逐项写入回执。
 * [OUTPUT]: 验证跨筛选多选、撤销、重读、跨范围查找和解除关联。
 * [POS]: 两端共用相同书架场景，不打开用户数据库。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { expect, test } from 'nsh/test'
import { signal } from 'nsh'
import { organize, type Volume } from '../src/shelfPlan'

function fixture() {
  const source = signal<Volume[]>(
    Array.from({ length: 20 }, (_, i) => ({
      key: 'b' + i,
      id: 'b' + i,
      title: '长夜' + i,
      author: i < 12 ? '南' : '北',
      info: 'EPUB',
      added: 1,
      done: false,
    })),
  )
  let values: Record<string, string> = { 'list:a': '写作课', 'list:b': '旅行' }
  for (const i of [0, 1, 2, 12]) values['in:a:b' + i] = '1'
  for (let i = 10; i < 20; i++) values['batch:b' + i] = '42'
  const d = organize(
    async (body) => {
      const changes = (body.changes || {}) as Record<string, string>
      const undo = Object.fromEntries(Object.keys(changes).map((k) => [k, values[k] || '']))
      values = { ...values, ...changes }
      for (const key in values) if (!values[key]) delete values[key]
      return { values, undo, rev: 'r' }
    },
    () => source(),
  )
  return { source, d }
}
test('先选作者再选本批。共新增 16 本，撤销保留原来的 4 本', async () => {
  const { d } = fixture()
  await d.load()
  d.pick('a')
  d.author.set('南')
  expect(d.results().length).toBe(12)
  expect(d.available().length).toBe(9)
  d.toggle(d.available().map((b) => b.key))
  d.author.set('')
  d.batch.set('latest')
  expect(d.results().length).toBe(10)
  d.toggle(d.available().map((b) => b.key))
  expect(d.selected().length).toBe(16)
  await d.add(['a', 'b'], d.selected())
  expect(d.members('a').length).toBe(20)
  expect(d.members('b').length).toBe(16)
  await d.restore()
  expect(d.members('a').length).toBe(4)
  expect(d.members('b').length).toBe(0)
  d.query.set('长夜')
  expect(d.results().length).toBe(4)
  expect(d.outside().length).toBe(16)
})
test('试读不出队，读完出队，重读可重新排到第一位', async () => {
  const { source, d } = fixture()
  await d.load()
  await d.queue(['b0', 'b1'])
  await d.settle()
  expect(d.wanted().length).toBe(2)
  source.set(source().map((b) => ({ ...b, done: b.key === 'b0' })))
  await d.settle()
  expect(d.wanted().length).toBe(1)
  await d.queue(['b0'])
  await d.move('b0', -1)
  await d.settle()
  expect(d.wanted().map((b) => b.key)).toEqual(['b0', 'b1'])
})
test('版本合并只影响展示，解除关联恢复原有成员', async () => {
  const { source, d } = fixture()
  source.set([...source(), { ...source()[0], key: 'wr-1', id: 'wx1', wx: true }])
  await d.load()
  await d.add(['a'], ['wr-1'])
  expect(d.members('a').length).toBe(5)
  await d.bind('wr-1', 'b0')
  expect(d.members('a').length).toBe(4)
  await d.bind('wr-1', '')
  expect(d.members('a').length).toBe(5)
})
