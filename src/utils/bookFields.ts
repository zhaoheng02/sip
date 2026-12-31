/**
 * [INPUT]: 本机书名、原题名、作者、可见检索文字和简繁字对。
 * [OUTPUT]: fieldFilter 编译书名与作者的组合查询。支持引号、等号精确匹配和普通关键词。
 * [POS]: 桌面与移动书架共用。没有已知字段时沿用原匹配器。此处不联网。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import han from './bookHan.json'

type Metadata = { title: string; originalTitle?: string; author: string; text: string }
const simple = new Map<string,string>()
for (let i = 0; i < han.simple.length; i += 2) simple.set(han.simple[i],han.simple[i+1])
const fold = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[《》「」]/g,'')
  .replace(/[\u3400-\u9fff]/g, c => simple.get(c) || c).trim().replace(/\s+/g,' ')

export function fieldFilter(input: string) {
  const q = fold(input).replace(/[“”]/g,'"')
  if (!/(?:^|\s)(?:title|author|书名|作者):\S/.test(q)) return
  const parts = q.match(/(?:[^\s"]|"[^"]*")+/g) || []
  const checks = parts.map(part => {
    const parsed = /^(title|author|书名|作者):(=?)(.+)$/.exec(part)
    const field = parsed?.[1]
    const needle = (parsed?.[3] || part).replace(/^"(.+)"$/, '$1')
    const hit = (raw: string) => parsed?.[2] ? fold(raw) === needle : fold(raw).includes(needle)
    if (field === 'author' || field === '作者') return (b: Metadata) => hit(b.author)
    if (field) return (b: Metadata) => hit(b.title) || (!!b.originalTitle && hit(b.originalTitle))
    return (b: Metadata) => hit(b.text)
  })
  return (b: Metadata) => checks.every(test => test(b))
}
