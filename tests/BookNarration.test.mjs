/**
 * [INPUT]: 阅读引擎的章节定位与朗读方法。合成 Foliate 位置和画布。
 * [OUTPUT]: 核对中途起读、跨章、末章与跳转失败的宿主消息。
 * [POS]: 用 Node 单测离线引擎。无需打开个人书库。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../book-engine/src/sip-book-engine.js', import.meta.url), 'utf8')
const methods = source.slice(source.indexOf('  foliateSectionIndex('), source.indexOf('  extractSectionSentencesWithCfi('))
function reader(location, navigate) {
  const events = []
  const view = {
    lastLocation: location,
    book: { sections: Array(5) },
    renderer: { getContents: () => [{ index: view.lastLocation?.section?.current ?? location?.index }] },
    async goTo(index) {
      if (navigate) return navigate(index)
      view.lastLocation = { section: { current: index } }
      return { index }
    },
  }
  const controller = runInNewContext('new class { ' + methods + ' }', {
    postToHost(type, event) {
      assert.equal(type, 'ttsItemsReady')
      events.push(event)
    },
  })
  controller.mode = 'foliate'
  controller.foliateView = view
  controller.getActiveFoliateContents = () => view.renderer.getContents()
  controller.extractSectionSentencesWithCfi = (_, index) => [index]
  return async scope => {
    await controller.extractTtsItems(scope)
    assert.equal(events.length, 1)
    return events.pop()
  }
}

test('从第三章读到末章，优先采用 Foliate 的当前章节', async () => {
  const read = reader({ section: { current: 2 }, index: 0 })
  for (const page of [3, 4, 5]) {
    const event = await read(page === 3 ? 'currentPage' : 'nextSection')
    assert.equal(event.page, page)
    assert.equal(event.items[0], page - 1)
    assert.equal(event.hasNext, page < 5)
  }
  assert.equal((await read('nextSection')).items.length, 0)
  assert.equal((await reader({ index: 2 })('nextSection')).page, 4)
})

test('跳转失败或画布滞后时停止，避免重复朗读旧章节', async () => {
  for (const go of [() => undefined, () => { throw Error() }, index => ({ index })]) {
    const event = await reader({ section: { current: 2 } }, go)('nextSection')
    assert.equal(event.items.length, 0)
    assert.equal(event.hasNext, false)
  }
  assert.equal((await reader(null)('nextSection')).items.length, 0)
})

test('nextSection 调用 markTtsNavigating 保护跨章自动翻页不被误判为手动翻页', async () => {
  const events = []
  const marks = []
  const view = {
    lastLocation: { section: { current: 1 } },
    book: { sections: Array(4) },
    renderer: { getContents: () => [{ index: view.lastLocation.section.current }] },
    async goTo(index) {
      view.lastLocation = { section: { current: index } }
      return { index }
    },
  }
  const controller = runInNewContext('new class { ' + methods + ' }', {
    postToHost(type, event) {
      assert.equal(type, 'ttsItemsReady')
      events.push(event)
    },
  })
  controller.mode = 'foliate'
  controller.foliateView = view
  controller.getActiveFoliateContents = () => view.renderer.getContents()
  controller.extractSectionSentencesWithCfi = (_, index) => [`s-${index}`]
  controller.markTtsNavigating = (ms) => marks.push(ms)
  await controller.extractTtsItems('nextSection')
  assert.deepEqual(marks, [1200])
  assert.equal(events[0].page, 3)
  assert.equal(events[0].hasNext, true)
})

test('fromSelection 从选中词句起提取剩余章节句子并保留跨章续读', async () => {
  const events = []
  const view = {
    lastLocation: { section: { current: 1 } },
    book: { sections: Array(4) },
    renderer: { getContents: () => [{ index: 1 }] },
    async goTo(index) { return { index } },
  }
  const controller = runInNewContext('new class { ' + methods + ' }', {
    postToHost(type, event) {
      assert.equal(type, 'ttsItemsReady')
      events.push(event)
    },
  })
  controller.mode = 'foliate'
  controller.foliateView = view
  controller.activeSelection = { text: '第二句', index: 1, page: 2, range: null }
  controller.getActiveFoliateContents = () => view.renderer.getContents()
  controller.extractSectionSentencesWithCfi = () => [
    { text: '第一句。', cfi: 'c1', page: 2 },
    { text: '第二句。', cfi: 'c2', page: 2 },
    { text: '第三句。', cfi: 'c3', page: 2 },
  ]
  await controller.extractTtsItems('fromSelection')
  assert.equal(events[0].scope, 'fromSelection')
  assert.equal(events[0].hasNext, true)
  assert.deepEqual(events[0].items.map(x => x.text), ['第二句。', '第三句。'])
})

test('fromSelection 在 activeSelection 被失焦清空时可从 opts.selection 恢复并定位', async () => {
  const events = []
  const view = {
    lastLocation: { section: { current: 1 } },
    book: { sections: Array(4) },
    renderer: { getContents: () => [{ index: 1 }] },
    async goTo(index) { return { index } },
  }
  const controller = runInNewContext('new class { ' + methods + ' }', {
    postToHost(type, event) {
      assert.equal(type, 'ttsItemsReady')
      events.push(event)
    },
  })
  controller.mode = 'foliate'
  controller.foliateView = view
  controller.activeSelection = null
  controller.getActiveFoliateContents = () => view.renderer.getContents()
  controller.extractSectionSentencesWithCfi = () => [
    { text: '第一句。', cfi: 'c1', page: 2 },
    { text: '第二句开头在中间。', cfi: 'c2', page: 2 },
    { text: '第三句。', cfi: 'c3', page: 2 },
  ]
  await controller.extractTtsItems('fromSelection', {
    selection: { text: '开头在中间', page: 2, cfi: '' },
  })
  assert.equal(events[0].scope, 'fromSelection')
  assert.deepEqual(events[0].items.map(x => x.text), ['开头在中间。', '第三句。'])
})

test('extractSectionSentencesWithCfi 使用 DOM START_TO_END 语义精准裁剪起点与过滤旧页', () => {
  const extractSrc = source.slice(
    source.indexOf('  extractSectionSentencesWithCfi('),
    source.indexOf('  async getPdfPageOcr(')
  )
  const RangeConst = { START_TO_START: 0, START_TO_END: 1, END_TO_END: 2, END_TO_START: 3 }
  const makeRange = (textNode) => ({
    startContainer: textNode,
    startOffset: 0,
    endContainer: textNode,
    endOffset: textNode.nodeValue.length,
    setStart(n, o) { this.startContainer = n; this.startOffset = o },
    setEnd(n, o) { this.endContainer = n; this.endOffset = o },
    cloneRange() {
      const r = makeRange(textNode)
      r.startOffset = this.startOffset
      r.endOffset = this.endOffset
      return r
    },
    toString() { return textNode.nodeValue.slice(this.startOffset, this.endOffset) },
    // W3C spec: START_TO_END compares this.end vs source.start; END_TO_START compares this.start vs source.end.
    compareBoundaryPoints(how, other) {
      const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
      if (how === RangeConst.START_TO_START) return cmp(this.startOffset, other.startOffset)
      if (how === RangeConst.START_TO_END) return cmp(this.endOffset, other.startOffset)
      if (how === RangeConst.END_TO_END) return cmp(this.endOffset, other.endOffset)
      if (how === RangeConst.END_TO_START) return cmp(this.startOffset, other.endOffset)
      return 0
    },
  })
  const full = '第一句内容。第二句从这里开始朗读。第三句结尾。'
  const textNode = { nodeValue: full, ownerDocument: null }
  const doc = {
    body: {
      querySelectorAll: () => [],
      textContent: full,
    },
    createTreeWalker: () => {
      let sent = false
      return { nextNode: () => { if (sent) return null; sent = true; return textNode } }
    },
    createRange: () => makeRange(textNode),
  }
  textNode.ownerDocument = doc
  const speechRanges = (str) => {
    const out = []
    let pos = 0
    for (const part of str.match(/[^。]+。/g) || []) {
      const start = str.indexOf(part, pos)
      out.push({ text: part, start, end: start + part.length })
      pos = start + part.length
    }
    return out
  }
  const controller = runInNewContext('new class { ' + extractSrc + ' }', {
    Range: RangeConst,
    NodeFilter: { SHOW_TEXT: 4 },
    speechRanges,
  })
  controller.foliateView = { getCFI: (idx, r) => `cfi:${idx}:${r.startOffset}-${r.endOffset}` }
  controller.ttsRangeMap = new Map()

  const selRange = makeRange(textNode)
  const selStart = full.indexOf('从这里开始')
  selRange.setStart(textNode, selStart)
  selRange.setEnd(textNode, selStart + 5)

  const fromSel = controller.extractSectionSentencesWithCfi(
    [{ doc, index: 2 }],
    2,
    selRange,
    { trimFirstToStart: true }
  )
  assert.deepEqual(Array.from(fromSel.map(x => x.text)), ['从这里开始朗读。', '第三句结尾。'])

  const pageStart = full.indexOf('第二句')
  const visibleRange = makeRange(textNode)
  visibleRange.setStart(textNode, pageStart)
  visibleRange.setEnd(textNode, full.length)
  const fromPage = controller.extractSectionSentencesWithCfi(
    [{ doc, index: 2 }],
    2,
    visibleRange,
    { trimFirstToStart: false }
  )
  assert.deepEqual(Array.from(fromPage.map(x => x.text)), ['第二句从这里开始朗读。', '第三句结尾。'])
})

test('nextSection 自动跳过空白章节并支持瀑布滚动模式', async () => {
  const events = []
  const scrolled = []
  const mounted = []
  let activeContents = []
  const view = {
    lastLocation: { section: { current: 0 } },
    book: { sections: [{}, { linear: 'no' }, {}, {}] },
    async goTo() { throw new Error('waterfall should not call foliateView.goTo') },
  }
  const controller = runInNewContext('new class { ' + methods + ' }', {
    postToHost(type, event) {
      assert.equal(type, 'ttsItemsReady')
      events.push(event)
    },
  })
  controller.mode = 'foliate'
  controller.waterfallActive = true
  controller.foliateView = view
  controller.continuousScroller = {
    async goTo(idx, reason) {
      scrolled.push([idx, reason])
      activeContents = [{ index: idx }]
    },
    async mountSection(idx) {
      mounted.push(idx)
      activeContents = [{ index: idx }]
    },
  }
  controller.getActiveFoliateContents = () => activeContents
  controller.extractSectionSentencesWithCfi = (_, idx) => (idx === 2 ? [] : [{ text: `第${idx}章`, cfi: `c${idx}`, page: idx + 1 }])

  await controller.extractTtsItems('nextSection', { follow: true, afterSectionIndex: 0 })
  assert.deepEqual(scrolled, [[2, 'tts-follow'], [3, 'tts-follow']])
  assert.equal(events[0].page, 4)
  assert.equal(events[0].hasNext, false)
  assert.equal(events[0].items[0].text, '第3章')
  assert.deepEqual(mounted, [])
})

test('highlightTtsSentence 通过序列号丢弃过期异步回调并先 delete 再 set Custom Highlight', async () => {
  const applySrc = source.slice(
    source.indexOf('  async applyTtsRangeHighlight('),
    source.indexOf('  clearTtsHighlight(')
  )
  const hlSrc = source.slice(
    source.indexOf('  async highlightTtsSentence('),
    source.indexOf('  handleMessage(')
  )
  const calls = []
  const highlightsMap = new Map()
  const doc = {
    documentElement: { offsetWidth: 100 },
    defaultView: {
      CSS: {
        highlights: {
          delete(k) { calls.push(['delete', k]); highlightsMap.delete(k) },
          set(k, v) { calls.push(['set', k, v.range.label]); highlightsMap.set(k, v) },
        },
      },
      Highlight: class { constructor(range) { this.range = range } },
    },
  }
  const makeResolvers = () => {
    const map = {}
    return {
      map,
      resolve(cfi) {
        return new Promise((res) => { map[cfi] = res })
      },
    }
  }
  const deferred = makeResolvers()
  const controller = runInNewContext('new class { ' + applySrc + '\n' + hlSrc + ' }', {
    document: { querySelectorAll: () => [] },
    window: { innerWidth: 800, innerHeight: 600 },
  })
  controller.mode = 'foliate'
  controller.appearance = { ttsSpotlight: false }
  controller.ttsHighlightSeq = 0
  controller.ttsRangeMap = new Map()
  controller.foliateView = { resolveNavigation: (cfi) => deferred.resolve(cfi) }
  controller.getActiveFoliateContents = () => [{ index: 0, doc }]
  controller.isRangeVisibleInPaginatedViewport = () => true
  controller.syncTtsSpotlightClasses = () => {}
  controller.removeTtsOverlayCfi = () => {}
  controller.clearTtsHighlight = () => { controller.ttsHighlightSeq++ }

  const p1 = controller.highlightTtsSentence({ cfi: 'c1', text: '旧句', page: 1, follow: true, highlight: true })
  const p2 = controller.highlightTtsSentence({ cfi: 'c2', text: '新句', page: 1, follow: true, highlight: true })
  deferred.map.c2({ index: 0, anchor: () => ({ label: 'r2', startContainer: { nodeType: 1, dataset: {} } }) })
  await p2
  deferred.map.c1({ index: 0, anchor: () => ({ label: 'r1', startContainer: { nodeType: 1, dataset: {} } }) })
  await p1

  assert.deepEqual(calls, [['delete', 'sip-tts'], ['set', 'sip-tts', 'r2']])
  assert.equal(controller.activeTtsCfi, 'c2')
})

test('buildSectionCss 将 ::highlight(sip-tts) 与 SMIL 朗读高亮改为下划线而非深色块', () => {
  const start = source.indexOf('function getTtsFallbackHighlightColor(')
  const end = source.indexOf('const TEXT_EXTENSIONS =')
  const themeFn = source.slice(source.indexOf('function resolveTheme('), source.indexOf('function buildSectionCss('))
  const buildFn = source.slice(source.indexOf('function buildSectionCss('), source.indexOf('function applyRootTheme('))
  const ttsColorFn = source.slice(start, end)
  const buildCss = runInNewContext(
    `${themeFn}\n${ttsColorFn}\n${buildFn}\nbuildSectionCss`,
    {
      BUNDLED_FONT_FACES: '',
      READER_THEMES: { paper: { bg: '#F7F3EA', text: '#24231F', dark: false }, dark: { bg: '#181A1B', text: '#E4E2DC', dark: true } },
      matchMedia: () => ({ matches: false }),
    }
  )
  const css = buildCss({ theme: 'paper', fontFamily: 'LXGW WenKai', fontSize: 18, lineHeight: 1.85 })
  assert.match(css, /::highlight\(sip-tts\)\s*\{[^}]*background-color:\s*transparent;[^}]*text-decoration-line:\s*underline;/s)
  assert.match(css, /text-decoration-color:\s*#E96F1A;/)
  assert.match(css, /\.sip-smil-active\s*\{[^}]*background:\s*transparent\s*!important;[^}]*text-decoration:\s*underline/s)
})
