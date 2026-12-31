/**
 * [INPUT]: 文章纯文本、书页或原文段落的 UTF-16 坐标。
 * [OUTPUT]: 原句和前后文定位段内偏移。重复命中不跳转。生成有前后文的短引文。只接受唯一可核对的命中。
 * [POS]: 三端共用续读坐标。正文、译文和用户配置留在本机。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
export type ReadingPlace = {
  stamp:number; fraction:number; before:string; quote:string; after:string; page:number
}
export type SavedPlace = { point:ReadingPlace; local:boolean }
const space = /\s+/g
function cut(text:string,start:number,end:number) {
  return text.slice(Math.max(0,start),end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g,'')
}
export function rememberPlace(raw:string,offset:number,fraction:number,page=0):ReadingPlace {
  let start=Math.max(0,Math.min(raw.length-1,Math.floor(offset)))
  if(start && /[\uDC00-\uDFFF]/.test(raw[start] || '')) start--
  const end=Math.min(raw.length,start+64)
  return {stamp:Date.now(),fraction:Math.min(1,Math.max(0,fraction)),page,
    before:cut(raw,start-24,start),quote:cut(raw,start,end),after:cut(raw,end,end+24)}
}
// 引擎换行、PDF 硬换行与翻译分段不同。保留原始索引，不修改原文。
export function findPlace(raw:string,p:ReadingPlace) {
  const needle=p.quote.replace(space,'')
  if (!needle || !raw) return null
  const text=raw.replace(space,'')
  const lead=p.before.replace(space,''), tail=p.after.replace(space,'')
  let best=-1,score=-1,ties=0
  for(let at=text.indexOf(needle);at>=0;at=text.indexOf(needle,at+1)){
    let n=0
    for(let i=1;i<=lead.length&&text[at-i]===lead[lead.length-i];i++)n++
    for(let i=0;i<tail.length&&text[at+needle.length+i]===tail[i];i++)n++
    if(n>score){score=n;best=at;ties=1}
    else if(n===score)ties++
  }
  if(ties!==1 || (needle.length<6 && score<4 && text!==needle))return null
  let start=0,i=0
  for(let j=0;j<raw.length;j++){
    if(/\s/.test(raw[j]))continue
    if(i===best)start=j
    if(++i===best+needle.length)return {start,end:j+1}
  }
  return null
}
export function locateBlocks(blocks:readonly {text:string}[],p:ReadingPlace) {
  const hit=findPlace(blocks.map(b=>b.text).join('\n'),p)
  if(!hit)return null
  let offset=hit.start
  for(let index=0;index<blocks.length;index++){
    if(offset<blocks[index].text.length)return {index,offset}
    offset-=blocks[index].text.length+1
  }
  return null
}
export function nearby(raw:string,offset:number) {
  const prior=cut(raw,offset-360,offset)
  const start=prior.search(/[。！？.!?]\s/)
  return (start>0?prior.slice(start+1):prior).trim()
}
export function minutes(raw:string) {
  return Math.max(1,Math.ceil(readingTime(raw)))
}
export function readingTime(raw:string) {
  const cjk=(raw.match(/[\u3040-\u30ff\u3400-\u9fff]/g)||[]).length
  const words=(raw.match(/[a-zA-Z0-9]+/g)||[]).length
  return cjk/380+words/210
}
