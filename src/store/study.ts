/**
 * [INPUT]: EpisodeDetail 的字幕、翻译、时间校准和节目简介。
 * [OUTPUT]: 提供播放器时间、章节、搜索和漏译。统一字幕导出模式与可用句数。
 * [POS]: 两种字幕布局和播放器共享同一套时间规则。原始时间用于保存。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type {EpisodeDetail, TranscriptSegment} from "../types";
import {signal} from "nsh";

export type Chapter={start:number;title:string};
export type Piece={refStart:number;refEnd:number;playStart:number};
export type Timing={revision:string;audioPath?:string;map?:{pieces:Piece[];method:string}|null;offset?:number|null;chapters?:Chapter[]|null};
export type OutputFormat="txt"|"md"|"srt"|"vtt";
export type Display="orig"|"zh"|"both";
export const findTick=signal(0);
export const loopLine=signal<number|null>(null);
export const shadowMode=signal(false);
export const shadowTriggerSignal=signal<{idx:number;text:string;duration:number;nonce:number}|null>(null);
export const playhead=signal(0);
export const sleepUntil=signal(0);
export const upNext=signal<{id:string;title:string}[]>([]);
export function enqueue(item:{id:string;title:string},first=false) {
  const rest=upNext().filter(e=>e.id!==item.id);
  upNext.set(first?[item,...rest]:[...rest,item]);
}
export function playbackTime(at:number,t?:Timing){
  const pieces=t?.map?.pieces??[];
  const offset=t?.offset??0;
  const last=pieces[pieces.length-1];
  if(!last)return Math.max(0,at+offset);
  for(let i=0;i<pieces.length;i++){
    const p=pieces[i];
    if(at<p.refEnd)return Math.max(0,p.playStart+offset+(i===0?at-p.refStart:Math.max(0,at-p.refStart)));
  }
  return Math.max(0,at+last.playStart-last.refStart+offset);
}
export function timedLines(d:EpisodeDetail|null){
  const lines=d?.transcript?.segments??[], t=d?.study;
  if(!t?.offset&&!t?.map?.pieces?.length)return lines;
  return lines.map(s=>({...s,start:playbackTime(s.start,t),end:playbackTime(s.end,t)}));
}
export function matches(lines:TranscriptSegment[],zh:EpisodeDetail["zh"],query:string){
  const q=query.trim().toLowerCase();
  if(!q)return [];
  const hits:number[]=[];
  lines.forEach((s,i)=>{if(s.text.toLowerCase().includes(q)||zh?.[i]?.toLowerCase().includes(q))hits.push(i);});
  return hits;
}
const RE_CUE_NOISE = /\[[^\]]+\]|\([^)]*\)|♪/g;
const RE_HAS_LETTER = /\p{L}/u;
const RE_HAS_HAN = /[\u3400-\u9fff]/;
const RE_HAS_KANA = /[ぁ-ヿ]/;
const RE_NON_ALNUM = /[^\p{L}\p{N}]/gu;
const RE_WS = /\s+/;

export interface SubtitleTargetLangOption {
  code: string;
  label: string;
  shortLabel: string;
  bilingualLabel: string;
}

export const SUBTITLE_TARGET_LANGUAGES: SubtitleTargetLangOption[] = [
  { code: "en", label: "英语 English（学英语推荐）", shortLabel: "英语", bilingualLabel: "中英双语" },
  { code: "zh-CN", label: "简体中文", shortLabel: "中文", bilingualLabel: "双语中字" },
  { code: "zh-TW", label: "繁體中文", shortLabel: "繁中", bilingualLabel: "雙語繁中" },
  { code: "ja", label: "日语 日本語", shortLabel: "日语", bilingualLabel: "双语日语" },
  { code: "ko", label: "韩语 한국어", shortLabel: "韩语", bilingualLabel: "双语韩语" },
  { code: "fr", label: "法语 Français", shortLabel: "法语", bilingualLabel: "双语法语" },
  { code: "de", label: "德语 Deutsch", shortLabel: "德语", bilingualLabel: "双语德语" },
  { code: "es", label: "西班牙语 Español", shortLabel: "西语", bilingualLabel: "双语西语" },
  { code: "ru", label: "俄语 Русский", shortLabel: "俄语", bilingualLabel: "双语俄语" },
  { code: "it", label: "意大利语 Italiano", shortLabel: "意语", bilingualLabel: "双语意语" },
  { code: "pt", label: "葡萄牙语 Português", shortLabel: "葡语", bilingualLabel: "双语葡语" },
  { code: "ar", label: "阿拉伯语 العربية", shortLabel: "阿语", bilingualLabel: "双语阿语" },
];

export function isChineseDominantTranscript(d: EpisodeDetail | null | undefined): boolean {
  const segs = d?.transcript?.segments ?? [];
  if (!segs.length) return false;
  let han = 0;
  let nonHan = 0;
  for (const seg of segs.slice(0, 24)) {
    for (const ch of seg.text) {
      if (RE_HAS_HAN.test(ch)) han += 1;
      else if (RE_HAS_LETTER.test(ch) && !RE_HAS_KANA.test(ch)) nonHan += 1;
    }
  }
  return han >= 8 && han >= nonHan;
}

export function effectiveSubtitleTargetLang(d: EpisodeDetail | null | undefined): string {
  const explicit = d?.zhLang?.trim();
  if (explicit) return explicit;
  const zh = d?.zh;
  if (zh && zh.length > 0) {
    const sample = zh.filter((s): s is string => Boolean(s && s.trim())).slice(0, 10).join(" ");
    if (sample) {
      const latin = (sample.match(/[A-Za-z]/g) ?? []).length;
      const han = (sample.match(/[\u3400-\u9fff]/g) ?? []).length;
      if (latin >= 16 && latin > han * 2) return "en";
    }
  }
  return isChineseDominantTranscript(d) ? "en" : "zh-CN";
}

export function subtitleTargetOption(code: string): SubtitleTargetLangOption {
  const low = (code || "").trim().toLowerCase();
  const found = SUBTITLE_TARGET_LANGUAGES.find(
    (item) => item.code.toLowerCase() === low || low.startsWith(item.code.toLowerCase() + "-")
  );
  return found ?? SUBTITLE_TARGET_LANGUAGES[0];
}

export function missing(d:EpisodeDetail){
  const result:number[]=[];
  const norm=(v:string)=>v.toLowerCase().replace(RE_NON_ALNUM,"");
  const target = effectiveSubtitleTargetLang(d);
  const targetIsZh = /^zh/i.test(target);
  d.transcript?.segments.forEach((s,i)=>{
    const raw=s.text.replace(RE_CUE_NOISE,"").trim();
    if(!RE_HAS_LETTER.test(raw))return;
    if(targetIsZh && RE_HAS_HAN.test(raw) && !RE_HAS_KANA.test(raw))return;
    const value=d.zh?.[i]?.trim();
    if(!value || (raw.split(RE_WS).length>=4 && norm(raw)===norm(value)))result.push(i);
  });
  return result;
}
export function stamps(text:string,max=0){
  const found:Chapter[]=[];
  for(const line of text.replace(/<br\s*\/?>|<\/p>/ig,"\n").replace(/<[^>]+>/g,"").split("\n")){
    const re=/(?:^|[^\d:])(?:(\d{1,2}):)?(\d{1,3}):([0-5]\d)(?![\d:])/g;
    for(const m of line.matchAll(re)){
      if(m[1]&&+m[2]>59)continue;
      const start=+(m[1]||0)*3600+Number(m[2])*60+Number(m[3]);
      if((max>0&&start>max)||found.some(c=>c.start===start))continue;
      const title=(line.slice(m.index!+m[0].length).replace(/^[\s\]）)】—–:：|*.-]+/,"")||line.slice(0,m.index)).replace(/[*#\[\]]/g,"").trim();
      found.push({title,start});
    }
  }
  return found.sort((a,b)=>a.start-b.start);
}
function clock(sec:number,separator:string){
  const ms=Math.round(sec*1000),two=(i:number)=>String(Math.floor(i)).padStart(2,"0");
  return two(ms/3600000)+":"+two(ms/60000%60)+":"+two(ms/1000%60)+separator+String(ms%1000).padStart(3,"0");
}
// 只统计当前字幕轨上有内容的行。空译文和轨尾残留的译文不计入导出。
export function subtitleCoverage(detail: EpisodeDetail) {
  let orig = 0, zh = 0, both = 0, paired = 0;
  detail.transcript?.segments.forEach((seg, i) => {
    const source = seg.text.trim();
    const translated = detail.zh?.[i]?.trim();
    if (source) orig++;
    if (translated) zh++;
    if (source || translated) both++;
    if (source && translated) paired++;
  });
  return { orig, zh, both, paired };
}

export function subtitleExportSummary(counts: ReturnType<typeof subtitleCoverage>, mode: Display) {
  const actual = mode === "both" && !counts.paired ? (!counts.zh ? "orig" : !counts.orig ? "zh" : "both") : mode;
  const label = { orig: "原文字幕", zh: "译文字幕", both: "双语字幕" }[actual];
  const count = counts[actual];
  return { label, count, paired: counts.paired, partial: actual === "both" && counts.paired < count };
}

export function serialize(d:EpisodeDetail,format:OutputFormat,display:Display){
  const timed=format==="srt"||format==="vtt", sep=format==="srt"?",":".";
  const output:string[]=[];
  timedLines(d).forEach((s,i)=>{
    const pair=[display!=="zh"?s.text.trim():"",display!=="orig"?d.zh?.[i]?.trim():""].filter(Boolean);
    if(!pair.length||!Number.isFinite(s.start+s.end)||(timed&&s.end<=s.start))return;
    let body=pair.map(x=>x!.replace(/\s+/g," ").trim()).join(format==="md"?"  \n":"\n");
    if(!body.trim())return;
    if(timed){
      body=body.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
      body=(format==="srt"?String(output.length+1)+"\n":"")+clock(s.start,sep)+" --> "+clock(Math.max(s.start+0.001,s.end),sep)+"\n"+body;
    }else if(format==="md")body="**"+clock(s.start,".").split(".")[0]+"**  \n"+body;
    output.push(body);
  });
  if(!output.length)return "";
  return (format==="vtt"?"WEBVTT\n\n":format==="md"?"# "+d.episode.title+"\n\n":"")+output.join("\n\n")+"\n";
}
export const pane=signal<"章节"|"校准"|"字幕"|"导出"|"播放"|"校订"|null>(null);
export const editLine=signal<number|null>(null);
export const finding=signal(false);
export const showCiteStamps=signal(true);

// 保留代码和已有链接。只把有原声依据的时间变成可点击的文内锚点（有序时间轴走 O(log N) 二分查找）。
const orderedSegmentsCache = new WeakMap<TranscriptSegment[], boolean>();
function areSegmentsOrdered(segs: TranscriptSegment[]): boolean {
  let cached = orderedSegmentsCache.get(segs);
  if (cached === undefined) {
    cached = segs.every((s, i) => i === 0 || segs[i - 1].start <= s.start && segs[i - 1].end <= s.end);
    orderedSegmentsCache.set(segs, cached);
  }
  return cached;
}

export function hasCue(d:EpisodeDetail,at:number){
  const max=d.episode.duration??0;
  const segs=d.transcript?.segments;
  if(!segs?.length||!Number.isFinite(at)||at<0||(max>0&&at>max))return false;
  if(!areSegmentsOrdered(segs)){
    return segs.some(s=>s.start-0.5<=at&&s.end>=at);
  }
  let lo=0, hi=segs.length-1;
  while(lo<=hi){
    const mid=(lo+hi)>>1;
    const s=segs[mid];
    if(at<s.start-0.5) hi=mid-1;
    else if(at>s.end) lo=mid+1;
    else return true;
  }
  return false;
}
export function citeTimes(text:string,d:EpisodeDetail,enabled=true){
  if(!enabled || !d.transcript?.segments.length || !text.includes(":"))return text;
  const tokens=/```[\s\S]*?(?:```|$)|`[^`\n]*`|!?\[[^\]\n]*\]\([^)\n]*\)|https?:\/\/\S+|(?:\[(?:(\d{1,2}):)?(\d{1,3}):([0-5]\d)\])|(?<![\d:])(?:(\d{1,2}):)?(\d{1,3}):([0-5]\d)(?![\d:])/g;
  return text.replace(tokens,(whole,h1,m1,s1,h2,m2,s2)=>{
    const h=h1??h2,m=m1??m2,s=s1??s2;
    if(!m || (h&&+m>59))return whole;
    const at=+(h??0)*3600+(+m)*60+(+s);
    return hasCue(d,at)?"["+whole.replace(/[\[\]]/g,"")+"](#sip-jump-"+at+")":whole;
  });
}
