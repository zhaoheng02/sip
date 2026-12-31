/**
 * [INPUT]: 未改写的显示文本和朗读引擎。
 * [OUTPUT]: 统一 Speech Compiler：严格 Unicode 白名单投影、可发声判定、脚本检测、引擎能力匹配、朗读文本与安全断点。
 * [POS]: Mac 与移动端共用。替换与清洗只作用于语音指令，不改书页显示与高亮坐标。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
const digits = "零一二三四五六七八九"
const spell = (s: string) => s.replace(/[0-9]/g, d => digits[+d])
function cardinal(s: string): string {
  if (s.length > 12 || s.startsWith("0")) return spell(s)
  let out = "", gap = false
  for (let i = 0; i < s.length; i++) {
    const pos = s.length - 1 - i
    const digit = +s[i]
    if (digit) {
      if (gap && out) out += "零"
      if (digit !== 1 || out || pos % 4 !== 1) out += digits[digit]
      out += ["", "十", "百", "千"][pos % 4]
    }
    gap = !digit
    if (pos && pos % 4 === 0 && +s.slice(Math.max(0, i - 3), i + 1)) out += pos === 8 ? "亿" : "万"
  }
  return out
}

const units: Record<string, string> = {
  kg:"千克", km:"公里", cm:"厘米", mm:"毫米", ml:"毫升", "°C":"摄氏度", "℃":"摄氏度",
  GB:"吉字节", MB:"兆字节", TB:"太字节", GHz:"吉赫兹", MHz:"兆赫兹", Hz:"赫兹",
}
const words: Record<string, string> = { AI:"AI", README:"Read Me", ChatGPT:"Chat G P T", OpenAI:"Open A I" }
const acronym = /^(AI|API|PDF|CPU|GPU|USB|GPT|HTTP|HTTPS|TTS|ASR|HTML|CSS|SDK|URL|DNS|VPN|RSS|LLM|SSD|SQL|TCP|SSH|NLP|IP|VR|AR|UI|UX|ID|BBC|CEO|CTO|PC|IT)$/
const token = /1[3-9]\d[- ]\d{4}[- ]\d{4}|(?:https?:\/\/|www\.)[^\s<>，。？！；]+|[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]+|[0-9]{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[:：]\d\d(?:[:：]\d\d)?|[vV]?\d+(?:\.\d+){2,}|[vV]\d+\.\d+|[¥￥$]?[-+−]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[%％]|[ \t]?(?:kg|km|cm|mm|ml|°C|℃|GB|MB|TB|GHz|MHz|Hz)(?![a-zA-Z]))?|[a-zA-Z]+(?:['’-][a-zA-Z]+)*(?:-?\d+(?:\.\d+)*)?|[^]/gu

function numberText(raw: string, before: string, after: string) {
  if (/^1[3-9]\d[- ]/.test(raw)) return spell(raw.replace(/[- ]/g,""))
  if (/^\d{4}[-/]/.test(raw)) {
    const [y,m,d] = raw.split(/[-/]/)
    if (+m < 1 || +m > 12 || +d < 1 || +d > 31) return raw
    return spell(y)+"年"+cardinal(String(+m))+"月"+cardinal(String(+d))+"日"
  }
  if (/[:：]/.test(raw)) {
    const [h,m,s] = raw.split(/[:：]/)
    if (+h > 23 || +m > 59 || +(s || 0) > 59) return raw
    return cardinal(String(+h))+"点"+(+m || s ? cardinal(m)+"分" : "整")+(s ? cardinal(s)+"秒" : "")
  }
  if (/^[vV]/.test(raw) || raw.split(".").length > 2)
    return raw.replace(/^[vV]/,/版本\s*$/.test(before) ? "" : "版本").split(".").map(spell).join("点")
  const match = raw.replace(/,/g,"").match(/^([¥￥$]?)([-+−]?)(\d+)(?:\.(\d+))?\s*(.*)$/)
  if (!match) return raw
  const [,currency,sign,whole,decimal,unit] = match
  const byDigit = whole.length >= 11 || (whole.length === 4 && /^年/.test(after)) ||
    /(?:电话|手机|号码|编号|邮编|验证码|尾号|账号|单号)[是为：:\s]*$/.test(before)
  const prefix = sign === "+" ? "正" : sign ? (/\d$/.test(before) ? "到" : "负") : ""
  return prefix + (unit === "%" || unit === "％" ? "百分之" : "") +
    (byDigit ? spell(whole) : cardinal(whole)) + (decimal ? "点"+spell(decimal) : "") +
    (units[unit] || "") + (currency && !/^(美元|元)/.test(after) ? currency === "$" ? "美元" : "元" : "")
}

const circledDigits: Record<string, string> = {
  "①":"1", "②":"2", "③":"3", "④":"4", "⑤":"5", "⑥":"6", "⑦":"7", "⑧":"8", "⑨":"9", "⑩":"10",
  "⑪":"11", "⑫":"12", "⑬":"13", "⑭":"14", "⑮":"15", "⑯":"16", "⑰":"17", "⑱":"18", "⑲":"19", "⑳":"20",
  "Ⅰ":"1", "Ⅱ":"2", "Ⅲ":"3", "Ⅳ":"4", "Ⅴ":"5", "Ⅵ":"6", "Ⅶ":"7", "Ⅷ":"8", "Ⅸ":"9", "Ⅹ":"10",
  "Ⅺ":"11", "Ⅻ":"12",
}

export type SpeechScripts = { han: boolean; latin: boolean; kana: boolean; hangul: boolean; other: boolean }
export type CompiledSpeech = { kind: "speak"; spoken: string; scripts: SpeechScripts } | { kind: "pause"; ms: number }

/** 是否包含至少一个可发声的文字或数字（跨 Unicode 全平面）。 */
export const hasSpeakableText = (text: string) => /[\p{L}\p{N}]/u.test(text)

/** 按文字脚本分析朗读文本，用于无感能力路由。 */
export function detectScripts(text: string): SpeechScripts {
  const han = /\p{Script=Han}/u.test(text)
  const latin = /\p{Script=Latin}/u.test(text)
  const kana = /[\u3040-\u30ff]/u.test(text)
  const hangul = /[\uac00-\ud7af]/u.test(text)
  const other = /(?![\p{Script=Han}\p{Script=Latin}\u3040-\u30ff\uac00-\ud7af])\p{L}/u.test(text)
  return { han, latin, kana, hangul, other }
}

/** 声明式引擎脚本能力：仅在模型天生不支持整句文字时借用兼容引擎。 */
export function engineSupportsScripts(engine: string, scripts: SpeechScripts, _spoken: string): boolean {
  if (
    !engine ||
    engine === "system" ||
    engine === "macos" ||
    engine === "edge" ||
    engine === "deepseek" ||
    engine === "doubao" ||
    engine === "openai" ||
    engine === "mimo" ||
    engine === "qwen" ||
    engine === "minimax" ||
    engine === "elevenlabs"
  ) {
    return true
  }
  if (engine === "pokka") {
    return !(scripts.hangul || scripts.other)
  }
  if (scripts.kana || scripts.hangul || scripts.other) return false
  if (engine === "mili") {
    if (scripts.latin && !scripts.han) return false
    return true
  }
  return true
}

function sanitizeSpokenText(text: string, zh: boolean): string {
  if (!text) return ""
  let out = text
  if (zh) {
    out = out
      .replace(/([\p{L}\p{N}])\s*&\s*([\p{L}\p{N}])/gu, "$1和$2")
      .replace(/±\s*(?=\d)/g, "正负")
  } else {
    out = out.replace(/([\p{L}\p{N}])\s*&\s*([\p{L}\p{N}])/gu, "$1 and $2")
  }
  // 严格白名单投影：保留文字/数字、韵律标点、词间空格以及 URL/百分比所需的 / 与 %（随后清理孤立斜杠/百分号）
  out = out
    .replace(/[^\p{L}\p{N}\s，。！？；：、,.!?;:…—–\-'’"“”()（）《》「」『』/@%]/gu, " ")
    .replace(/(^|\s)[/%@]+(?=\s|$)/g, " ")
    .replace(/\/{3,}|%{2,}/g, " ")
    .replace(/。{2,}/g, "。")
    .replace(/，{2,}/g, "，")
    .replace(/、{2,}/g, "、")
    .replace(/！{2,}/g, "！")
    .replace(/？{2,}/g, "？")
    .replace(/[—–-]{3,}/g, "，")
    .replace(/[ \t\r\n]+/g, " ")
    .replace(/ +([，。！？；：、,.!?;:…）)」』》”’])/g, "$1")
    .trim()
  if (!hasSpeakableText(out)) return ""
  out = out.replace(/^[，,；;：:、—–-]+\s*/, "").trim()
  return out
}

export function speechPlan(text:string, engine="") {
  const m5 = engine === "m5"
  const zh = /[\u3400-\u9fff]/.test(text) && !/[ぁ-ヿ]/.test(text)
  const folded = zh ? text.replace(/[０-９Ａ-Ｚａ-ｚ．％]/g,c => String.fromCharCode(c.charCodeAt(0)-65248)) : text
  const normalized = folded.replace(/[①-⑳Ⅰ-Ⅻ]/g, ch => {
    const num = circledDigits[ch]
    return num ? (zh ? cardinal(num) : num) : ch
  })
  let spoken = ""
  for (const m of normalized.matchAll(token)) {
    const raw = m[0], start = m.index!, end = start + raw.length
    const before = normalized.slice(Math.max(0,start-16),start), after = normalized.slice(end,end+12)
    let say = raw
    if (zh && !/[@]|^(https?:\/\/|www\.)/.test(raw)) {
      if (/^[¥￥$+−\d-]|^[vV]\d/.test(raw) && /\d/.test(raw)) {
        say = numberText(raw,before,after)
      } else if (/^[a-zA-Z]/.test(raw)) {
        if (raw === "AI" && (engine === "system" || engine === "macos")) say = "A I"
        if (m5) {
          const model = raw.match(/^([A-Za-z]+)-?(\d+(?:\.\d+)*)$/)
          const name = model?.[1] ?? raw
          say = Object.prototype.hasOwnProperty.call(words,name) ? words[name] : acronym.test(name) ? name.split("").join(" ") : name
          if (model) say += (/^[A-Z]$/.test(name) ? "，" : " ") + numberText(model[2],"","")
          if (name === "PDF" && /^\s*文件/.test(after)) say += "，"
        }
        if (/[\u3400-\u9fff]$/.test(before)) say = " "+say
        if (/^[\u3400-\u9fff]/.test(after) && !say.endsWith("，") && !(m5 && /^[A-Z]\d+$/.test(raw))) say += " "
      }
    }
    spoken += say
  }
  const merged = m5 && zh ? spoken.replace(/，\s+文件/g,"，文件") : spoken
  return {spoken: sanitizeSpokenText(merged, zh)}
}

/** 将任意文本编译为 Speak 或 Pause 指令，从根源杜绝纯符号段进入 TTS。 */
export function compileSpeech(text: string, engine = ""): CompiledSpeech {
  const { spoken } = speechPlan(text, engine)
  if (!hasSpeakableText(spoken)) return { kind: "pause", ms: 420 }
  return { kind: "speak", spoken, scripts: detectScripts(spoken) }
}

// 只缩短本次分段。超长连续串仍须前进，避免死循环。
export function speechCut(text:string, limit:number) {
  if (limit <= 0) return 0
  const part = text.slice(0,limit+1)
  const stop = /[。！？!?；;\n]+[”’"」』）)]*|\.(?=\s|$)/u.exec(part)
  if (stop && stop.index + stop[0].length <= limit) return stop.index + stop[0].length
  if (text.length <= limit) return text.length
  const safe = (n:number) => /[\ud800-\udbff]/.test(text[n-1]) ? n-1 : n
  let n = safe(limit)
  const pair = text.slice(n-1,n+1)
  if (/^[A-Za-z0-9.,:/%+_-]{2}$/.test(pair)) {
    const word = text.slice(0,n).match(/[A-Za-z0-9.,:/%+_-]+$/)?.[0]
    if (word && word.length < n) n -= word.length
  }
  return n || Math.max(2,limit)
}
