/**
 * [INPUT]: 本机书名、作者别名、精选书号和 Unihan 简繁字对。
 * [OUTPUT]: publicCatalogs 仅保留响应快且支持搜索的公共书库（以 featured 区分推荐与折叠）。catalogTerm 选择书库用词。editionKey、versionKey 区分作品与文件。
 * [POS]: 桌面和移动端在请求前选词，收到目录后去重。模型不参与判定版本。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import aliases from './bookAliases.json'
import han from './bookHan.json'
import picks from './gutenbergPicks.json'

export const publicCatalogs = [
  { id: 'fireside', name: 'Fireside Folio', url: 'https://firesidefolio.com/opds/catalog', featured: true },
  { id: 'textos', name: 'textos.info', url: 'https://www.textos.info/catalogo.atom', featured: false },
  { id: 'wolne', name: 'Wolne Lektury', url: 'https://wolnelektury.pl/opds/', featured: false },
  { id: 'anarchist', name: 'The Anarchist Library', url: 'https://theanarchistlibrary.org/opds', featured: false },
] as const

const pairMap = (str: string) => {
  const map = new Map<string, string>()
  for (let i = 0; i < str.length; i += 2) map.set(str[i], str[i+1])
  return map
}
const simple = pairMap(han.simple), traditional = pairMap(han.trad)
const convert = (s: string, map: Map<string, string>) => s.replace(/[\u3400-\u9fff]/g, c => map.get(c) || c)
const fold = (s: string) => convert(s.normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'")
  .replace(/\s+/g, ' ').trim(), simple)
const names = new Map<string, string[]>()
for (const group of aliases) for (const term of group) names.set(fold(term), group)
for (const b of picks) if (b.alias && !names.has(fold(b.alias))) names.set(fold(b.alias), [b.alias, b.title])

export function catalogTerm(url: string, query: string) {
  const text = query.trim().replace(/^《(.+)》$/, '$1')
  if (!/[\u3400-\u9fff]/.test(text)) return text
  const group = names.get(fold(text))
  if (/^https:\/\/(?:www\.)?gutenberg\.org\//i.test(url)) return group?.[1] || convert(text, traditional)
  if (publicCatalogs.some(c => c.url.replace(/\/+$/, '') === url.replace(/\/+$/, '')) ||
      /^https:\/\/(?:standardebooks\.org|firesidefolio\.com)\//i.test(url)) {
    return group?.find(s => /[a-z]/i.test(s) && !/[\u3400-\u9fff]/.test(s)) || text
  }
  return text
}

const variant = /\s*[(\[【](?:精装版?|平装版?|电子版|修订版|典藏版|完整版|全译本|未删节版|节选版?|节译本|缩写版|epub3?|pdf|txt|unabridged|abridged)[)\]】]$/i
const codes: Record<string,string> = { english:'en', eng:'en', chinese:'zh', zho:'zh', chi:'zh',
  french:'fr', german:'de', spanish:'es', polish:'pl', japanese:'ja', '中文':'zh', '英文':'en' }
export function editionKey(title: string, author: string, language: string) {
  const by = fold(author).replace(/,\s*\d{4}\s*[-–]\s*\d{0,4}$/, '').replace(/^([^,、;]+),\s*([^,、;]+)$/, '$2 $1')
  const name = fold(title).replace(variant, '').replace(/^《(.+)》$/, '$1').trim()
  if (!name || !by || /^(佚名|未知|未知作者|anonymous|unknown)$/.test(by)) return ''
  const code = fold(language || '').replace(/_/g, '-')
  return JSON.stringify([name, by, codes[code] || code])
}

// 古腾堡目录页、精选 EPUB 与聚合站的同书号镜像指向同一版。其他文件保留完整地址。
export function versionKey(url: string) {
  const id = /^https:\/\/(?:www\.)?gutenberg\.org\/ebooks\/(\d+)(?:\.opds|\.epub3?\.images)?$/i.exec(url)?.[1]
    || /^https:\/\/firesidefolio\.com\/opds\/catalog\/(?:epub\/)?get\/pg-(\d+)\/epub$/i.exec(url)?.[1]
  return id ? 'gutenberg:' + id : url.replace(/^https:\/\/firesidefolio\.com\/opds\/catalog\/epub\/get\//,
    'https://firesidefolio.com/opds/catalog/get/')
}
export const fineEdition = (url: string) =>
  /^https:\/\/(?:firesidefolio\.com\/opds\/catalog\/(?:epub\/)?get\/se-[^/]+\/epub$|standardebooks\.org\/ebooks\/)/i.test(url)
