/**
 * [INPUT]: 两端书架快照、划线编号、当前提问与随包精选书目。
 * [OUTPUT]: 先按范围和主题筛选，再按批注与进度排序。返回稳定的版本编号与依据编号。
 * [POS]: 桌面和移动共用纯本机规则。检索不触发联网。原句不随书卡保存。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import catalog from './gutenbergPicks.json'
import aliases from './bookAliases.json'
import han from './bookHan.json'

export type ShelfEntry = {
  id: string
  title: string
  author: string
  language?: string
  description?: string
  wanted?: boolean
  progress?: number
  finished?: boolean
  excerpt?: boolean
  cloud?: boolean
  publicId?: string
}
export type BookTrace = { id: string; source: string; quote: string; note: string }
export type BookChoice = {
  id: string
  kind: 'local' | 'public' | 'excerpt' | 'cloud'
  title: string
  author: string
  language: string
  evidence?: string
}
export type BookRequest = {
  query: string
  local: boolean
  private: boolean
  fresh: boolean
  ready: boolean
  count: number
  lang: string
  alternate: boolean
  ordinal: number
}
const simple = new Map<string, string>()
for (let i = 0; i < han.simple.length; i += 2) simple.set(han.simple[i], han.simple[i + 1])
function fold(s: string) {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u3400-\u9fff]/g, (ch) => simple.get(ch) || ch)
    .trim()
}
const synonyms = new Map<string, string>()
for (const group of aliases) for (const name of group) synonyms.set(fold(name), fold(group[0]))
const key = (s: string) => synonyms.get(fold(s)) || fold(s)
export function bookRequest(question: string, previous = ''): BookRequest | undefined {
  const q = fold(question)
  if (
    !q ||
    /^(?:\[学透作答\]|\/学透|带我学透|帮我学透|教我学透|彻底学透|一步步教我)/.test(q) ||
    /(?:带我学透|彻底学透)/.test(q) ||
    /(?:取消|删除|清空|修改|创建|整理|导出|同步|编辑|分享|重命名).{0,5}书单|书单.{0,4}(?:怎么|如何)|书签|图书馆(?:在哪|地址|电话)|推荐.*(?:播客|视频|文章).*(?:和|或).*书/.test(
      q,
    )
  )
    return
  if (/(?:别|不要|不用|不想|停止)(?:再|给我)?(?:推荐|推书|荐书)|don't recommend|do not recommend/.test(q)) return
  const which = q.match(/第([一二三123])本|\b(first|second|third) book\b/)
  const alternate = /换一?本|再来一?本|换个角度|another book/.test(q)
  const follow =
    previous && (alternate || which || /^(?:那|这本|有没有|有)?(?:中文|英文|日文|其他版|下载|在哪读|哪里读)/.test(q))
  if (
    !follow &&
    !(
      /(?:荐书|推书|推荐.{0,8}书单|推荐[一二两三几123]本|列.{0,4}书单|阅读计划|阅读路径|(?:接下来|下一步|接着)读什么|哪本.{0,12}(?:书|值得读)|什么书|读哪本|下一本读|本をおすすめ|おすすめの本)/.test(
        q,
      ) ||
      (/(推荐|找|挑|选|想读|值得读|来几本|读点|下载|recommend|suggest|find|read next)/.test(q) &&
        /书|读物|著作|原著|小说|传记|散文|诗集|《|\b(?:e?books?|novels?)\b/.test(q))
    )
  )
    return
  const query = follow ? previous : question
  const scope = fold(query)
  const lang = (text: string) => {
    const s = text.replace(/(?:不要|不看|排除|别)(英文|中文|日文)/g, '')
    return /中文|中译|汉语|chinese/.test(s)
      ? 'zh'
      : /英文|英语|english/.test(s)
        ? 'en'
        : /日文|日语|japanese/.test(s)
          ? 'ja'
          : ''
  }
  const n = !which && q.match(/([一二两三123几])本/)
  return {
    query,
    local:
      /本地|本机|(?:只|仅|限定|从|我).{0,8}(?:书架|藏书)|我的书库|只在书库|离线|不联网|offline|my (?:shelf|library)/.test(
        scope + ' ' + q,
      ),
    private:
      /不用我|不参考|不根据|不使用个人|do not use my history|不要.{0,5}(?:记录|划线|偏好)|不个性化|no history/.test(
        scope + q,
      ),
    fresh: /新书|没读过|没看过|未读|unread/.test(scope + ' ' + q),
    ready: /现在就|今晚|马上|立即|直接能|right now/.test(scope + ' ' + q),
    count:
      which && follow
        ? 1
        : n
          ? '一1'.includes(n[1])
            ? 1
            : '二两2'.includes(n[1])
              ? 2
              : 3
          : /书单|几部|多本|books\b|阅读计划|阅读路径/.test(q)
            ? 3
            : 1,
    alternate,
    lang: lang(q) || lang(scope),
    ordinal:
      follow && which ? ['一1first', '二2second', '三3third'].findIndex((x) => x.includes(which[1] || which[2])) : -1,
  }
}
const genreNames: Record<string, string> = {
  fiction: '小说',
  adventure: '冒险',
  mystery: '推理 侦探',
  fantasy: '奇幻',
  children: '童书 儿童',
  poetry: '诗歌 诗集',
  thought: '思想 哲学',
  history: '历史',
  essays: '随笔 散文',
  science: '科学',
}
function terms(s: string) {
  const out = new Set<string>()
  for (const word of fold(s).match(/[a-z0-9]{3,}|[\u3400-\u9fff]{2,}/g) || []) {
    if (/^[a-z0-9]/.test(word)) out.add(word)
    else for (let i = 1; i < word.length; i++) out.add(word.slice(i - 1, i + 1))
  }
  return out
}
function contains(text: string, token: string) {
  return token === 'ai' ? /\bai\b/.test(text) : text.includes(token)
}
const topics = [
  ['独处', '孤独', '寂寞', '孤单', '梭罗', '瓦尔登湖', 'solitude'],
  ['人工智能', '机器人', '机器学习', '智能机器', 'ai'],
  ['侦探', '推理', '悬疑', '侦破', '探案'],
  ['天文', '星空', '宇宙', '行星'],
  ['自然', '大自然', '博物', '物种'],
  ['儿童', '童书', '童话'],
  ['哲学', '哲思', '思想'],
]
function queryText(query: string) {
  const q = fold(query)
  const title = q.match(/《([^》]+)》/)
  if (title) return title[1]
  return q
    .replace(
      /(?:不用我的记录|不参考我的记录|不要用我的记录|不要参考我的划线|不个性化|不要用我的偏好|不要根据我的偏好|不使用个人记录|do not use my history|no history|おすすめの本|本をおすすめ)/g,
      ' ',
    )
    .replace(/(?:别|不要|排除|不看|不想读)(?:再)?(?:小说|诗歌|英文|已读|传记)/g, ' ')
    .replace(
      /(?:接下来|下一步|什么书|什么|看看|书架上|没读过|没看过|未读|再读|重读|重温|中文版|英文版|日文版|日文|其他版本|下载地址|哪里读|在哪读|入门书|适合|找一本|查找|接着|今晚|从|不联网|离线|这条|这些|这个问题|这段话|这段|我的|从我|给我|帮我|我想|请你|只从|根据|基于|结合|最近|我的|书架|本机|本地|藏书|书库|个性化|批注|划线|笔记|读过|阅读记录|只看|不用|参考|推荐|荐书|推书|找些|找点|下载|地址|链接|这本|在线|[一二两三123几]本|关于|有关|相关|中文|英文|英语|今晚|马上|现在|直接|能读|可以|值得读|入门|电子书|图书|书籍|好书|书单|读物|原著|什么书|下一本|换个角度|阅读计划|阅读路径|沿着|继续|有意思|不想读|没读过|只要|最近读过|观点相反|一些|不同看法|不一样|中文版|英文版|来一本|的版本)/g,
      ' ',
    )
    .replace(
      /\b(?:please|suggest|recommend|read|books?|a|an|on|to|i|next|what|should|some|about|my|shelf|library|english|chinese|the|for|from|few|and|offline)\b/g,
      ' ',
    )
    .replace(/[，。？！、,.!?]/g, ' ')
    .split(/\s+/)
    .map((part) => part.replace(/^[的来些给有读想请我找挑就只个看点]+|[的书吗呢]+$/g, ''))
    .filter((part) => part.length > 1 || /[a-z0-9]/.test(part))
    .join(' ')
}
export function lookupTerm(request: BookRequest, previous: BookChoice[] = []) {
  if (request.ordinal >= 0) return previous[request.ordinal]?.title || ''
  const title = request.query.match(/《([^》]+)》/)?.[1]
  return (title || queryText(request.query)).replace(/\s+/g, ' ').trim().slice(0, 100)
}
export const publicBook = (id: string) => catalog.find((b) => b.id === id)
const publicRows = catalog.map((b) => ({
  id: b.id,
  title: b.alias || b.title,
  author: b.author,
  language: b.language,
  description: [b.title, genreNames[b.genre], b.intro].join(' '),
  publicId: b.id,
}))
type Indexed = { item: ShelfEntry; kind: BookChoice['kind']; text: string; title: string; words: Set<string> }
function index(item: ShelfEntry, kind: BookChoice['kind']): Indexed {
  const title = fold(item.title)
  const text = fold([item.title, item.author, item.description?.slice(0, 600)].join(' '))
  return { item, kind, text, title, words: terms(text) }
}
let publicIndex: Indexed[] | undefined
export function recommendBooks(
  request: BookRequest,
  shelf: ShelfEntry[],
  notes: BookTrace[],
  previous: BookChoice[] = [],
  context = '',
): BookChoice[] {
  const q = fold(request.query)
  const explicit = queryText(q)
  const words = terms(explicit)
  const related = topics.filter((g) => g.some((t) => contains(explicit, t)))
  const excluded = Array.from(q.matchAll(/(?:不要|不想读|不看|排除|别)(?:再)?(小说|诗歌|英文|传记)/g), (m) => m[1])
  const focus = terms(request.private ? '' : context.slice(0, 600))
  const excerpt = request.private ? '' : fold(context.slice(0, 600))
  const focused = topics.filter((group) => group.some((t) => contains(excerpt, t)))
  const byHighlight = /(?:划线|笔记|批注|highlight)/.test(q) && !request.private
  const earlier = previous[request.ordinal]
  if (request.ordinal >= 0 && !earlier) return []
  const personal = request.private ? [] : shelf
  const workKey = (b: { title: string; author: string }) => key(b.title) + '|' + key(b.author)
  const hidden = new Set(personal.filter((b) => b.finished || (request.fresh && b.progress)).map(workKey))
  if (/重读|重温|再读/.test(q)) hidden.clear()
  if (request.alternate) for (const b of previous) hidden.add(workKey(b))
  const owned = new Set(personal.map((b) => b.publicId).filter(Boolean))
  const rows = personal.map((b) => index(b, b.excerpt ? 'excerpt' : b.cloud ? 'cloud' : 'local'))
  if (!request.local && !request.ready) rows.push(...(publicIndex ??= publicRows.map((b) => index(b, 'public'))))
  // 反向索引只取每个词最相关的几条，避免在大书架上逐书遍历所有划线。
  const traces = new Map<string, { id: string; weight: number }[]>()
  const own = new Map<string, string>()
  if (!request.private)
    for (const n of notes.slice(0, 400)) {
      if (!n.quote.trim()) continue
      const weight = n.note.trim() ? 2 : 1
      if (!own.has(n.source)) own.set(n.source, n.id)
      const snippet = fold(n.note.slice(0, 250) + ' ' + n.quote.slice(0, 350))
      for (const group of topics)
        if (group.some((t) => contains(snippet, t))) {
          const list = traces.get(group[0]) || []
          if (list.length < 4) {
            list.push({ id: n.id, weight: weight + 1 })
            traces.set(group[0], list)
          }
        }
      for (const word of terms(n.note.slice(0, 250) + ' ' + n.quote.slice(0, 350))) {
        const list = traces.get(word) || []
        if (list.length < 4) {
          list.push({ id: n.id, weight })
          traces.set(word, list)
        }
      }
    }
  const ranked: { choice: BookChoice; score: number }[] = []
  for (const { item: b, kind, text, title, words: tags } of rows) {
    if (!title || hidden.has(workKey(b)) || (kind === 'public' && owned.has(b.id))) continue
    if (earlier && (key(earlier.title) !== key(b.title) || key(earlier.author) !== key(b.author))) continue
    if (request.ready && kind !== 'local') continue
    if (request.local && kind !== 'local') continue
    const raw = fold(b.language || '').split(/[-_]/)[0]
    const language = /^(zh|chi|zho|中文|chinese)$/.test(raw) ? 'zh' : /^(eng|en|english|英文)$/.test(raw) ? 'en' : raw
    if (request.lang && language !== request.lang) continue
    if (excluded.some((x) => (x === '英文' ? language === 'en' : text.includes(x)))) continue
    if (excluded.includes('小说') && /小说|冒险|奇幻|童书|侦探|推理/.test(text)) continue
    const original = kind === 'public' && explicit ? publicBook(b.id)?.title : undefined
    const exact =
      !!explicit &&
      (key(explicit) === key(title) ||
        (original && key(original) === key(explicit)) ||
        (!q.includes('《') && text.includes(explicit)))
    let match = exact ? 20 : 0
    for (const word of words) if (tags.has(word)) match += title.includes(word) ? 5 : 2
    if (related.some((g) => g.some((t) => contains(text, t)))) match += 3
    if (related.some((g) => g.some((t) => contains(title, t)))) match += 1
    if ((words.size || related.length) && !match && !earlier) continue
    if (q.includes('《') && !exact) continue
    const strengths = new Map<string, number>()
    let contextMatch = focused.some((group) => group.some((t) => contains(text, t))) ? 2 : 0
    const matches = new Set(tags)
    for (const group of topics) if (group.some((t) => contains(text, t))) matches.add(group[0])
    for (const word of matches) {
      if (focus.has(word)) contextMatch++
      for (const t of traces.get(word) || [])
        strengths.set(t.id, (strengths.get(t.id) || 0) + t.weight + (words.has(word) ? 3 : 0))
    }
    let best = 0,
      evidence = own.get(b.id)
    for (const [id, value] of strengths)
      if (value > best && (value >= 3 || (!evidence && value >= 2))) {
        best = value
        evidence = id
      }
    if (byHighlight && (context ? !contextMatch : !evidence)) continue
    const score =
      (b.wanted ? 3 : 0) +
      match * 10 +
      Math.min(10, contextMatch * 2) +
      Math.min(12, best) +
      (evidence ? 2 : 0) +
      (kind === 'local' ? (b.progress ? 6 : 4) : kind === 'cloud' ? 2 : kind === 'excerpt' ? -2 : 0)
    ranked.push({ choice: { id: b.id, kind, title: b.title, author: b.author, language, evidence }, score })
  }
  const seen = new Set<string>(),
    result: BookChoice[] = []
  for (const row of ranked.sort((a, b) => b.score - a.score)) {
    const k = workKey(row.choice)
    if (seen.has(k)) continue
    seen.add(k)
    result.push(row.choice)
    if (result.length === request.count) break
  }
  return result
}

// 仅使用已逐项核对目录和 HTML id 的原站章节。网页试读不修改本机进度。
const chapters = new Map<string, [string, string]>([
  ['205', ['chap06', 'Solitude']],
  ['11', ['chap01', 'Chapter I']],
  ['1661', ['chap01', 'A Scandal in Bohemia']],
  ['1342', ['Chapter_I', 'Chapter I']],
  ['35', ['chap02', 'The Machine']],
  ['84', ['letter1', 'Letter 1']],
  ['2680', ['link2H_4_0019', 'The Second Book']],
  ['1232', ['chap01', 'Chapter I']],
])
export function readingSample(id: string) {
  const chapter = chapters.get(id)
  return chapter && publicBook(id)
    ? {
        title: chapter[1],
        url: 'https://www.gutenberg.org/cache/epub/' + id + '/pg' + id + '-images.html#' + chapter[0],
      }
    : undefined
}
