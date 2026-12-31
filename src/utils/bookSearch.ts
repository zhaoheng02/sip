/**
 * [INPUT]: bookHan 的简繁映射和拼音、bookAliases 的书名和作者对照。
 * [OUTPUT]: bookTerms 生成查询词，bookMatcher 匹配本地书目。searchVariants 限制远端请求并保留版本。
 * [POS]: 发现页和书架共用纯本地规则。只有提交搜索的调用方能提供模型回调。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import han from "./bookHan.json";
import aliases from "./bookAliases.json";

function pairs(text: string) {
  const map = new Map<string, string>();
  for (let i = 0; i < text.length; i += 2) map.set(text[i], text[i + 1]);
  return map;
}
const simple = pairs(han.simple);
const trad = pairs(han.trad);
const convert = (s: string, map: Map<string, string>) =>
  s.replace(/[\u3400-\u9fff]/g, c => map.get(c) ?? c);

function clean(s: string) {
  return s.normalize("NFKC").replace(/[《》「」“”]/g, "").trim().replace(/\s+/g, " ");
}
export function bookKey(s: string) {
  return convert(clean(s).toLowerCase(), simple)
    .replace(/[.,，。、:：·'’"!?！？()（）—_-]+/g, " ").replace(/\s+/g, " ").trim();
}
const known = new Map<string, string[]>();
for (const row of aliases) for (const name of row) known.set(bookKey(name), row);

let sounds: Map<string, string> | undefined;
function pinyin(name: string) {
  if (!/^[\u3400-\u9fff]{2,4}$/.test(name)) return [];
  if (!"赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜戚谢邹喻柏水窦章云苏潘葛范彭郎鲁韦昌马苗方任袁柳唐罗薛伍余米贝姚孟顾尹江钟徐林刁高夏蔡田樊胡霍万卢莫陆丁邓贾杜叶石邵白侯曾程傅邱熊廖汪肖闵董梁戴萧汤骆谭穆贺宋郭黄龙赖易童屈包关燕郭钱茅巴老冰".includes(name[0])) return [];
  if (!sounds) {
    sounds = new Map();
    for (const [syllable, chars] of Object.entries(han.sounds)) {
      for (const c of chars) sounds.set(c, syllable);
    }
  }
  const parts = Array.from(name, c => sounds!.get(c));
  if (parts.some(p => !p)) return [];
  const surname = parts[0], given = parts.slice(1).join("");
  return [surname + " " + given, given + " " + surname];
}

export function bookTerms(input: string, extra: string[] = []): string[] {
  const raw = input.trim();
  if (!raw || /^l\.[a-z]{2,3}$/i.test(raw) || raw.length > 128) return [raw];
  const q = clean(raw);
  const row = known.get(bookKey(q));
  const variants = [raw, q, ...(row ?? []), convert(q, simple), convert(q, trad), ...extra];
  if (!row) variants.push(...pinyin(convert(q, simple)));
  const seen = new Set<string>();
  return variants.filter(s => {
    if (!s || seen.has(s.toLowerCase())) return false;
    seen.add(s.toLowerCase());
    return true;
  }).slice(0, 10);
}

export function bookMatcher(input: string, extra: string[] = []) {
  const words = Array.from(new Set(bookTerms(input, extra).map(bookKey))).filter(Boolean)
    .map(term => term.split(" "));
  return (key: string) => words.some(tokens => tokens.every(token => key.includes(token)));
}

// 同一轮的多个书源只触发一次扩展。用户换词时立即断开迟到响应。
export function createAliasLookup(fetch: (q: string) => Promise<{ aliases: string[] }>) {
  let pending: Promise<string[]> | undefined;
  let current = "";
  return {
    reset() { pending = undefined; current = ""; },
    get(q: string) {
      if (known.has(bookKey(q)) || /^l\./i.test(q) || q.length < 2) return Promise.resolve([]);
      if (current !== q || !pending) {
        current = q;
        pending = fetch(q).then(r => r.aliases).catch(() => []);
      }
      return pending;
    },
  };
}

export interface BookPage<T> {
  results: T[];
  authRequired?: boolean;
  error?: string;
}

// 已有结果时不再试探远端。单次提交每源最多三次请求，鉴权失败立即停止。
export async function searchVariants<T>(
  query: string,
  fetch: (term: string) => Promise<BookPage<T>>,
  identity: (item: T) => string | number,
  active: () => boolean,
  expand?: (query: string) => Promise<string[]>,
): Promise<BookPage<T>> {
  const variants = bookTerms(query);
  const tried = new Set<string>();
  const seen = new Set<string | number>();
  let page: BookPage<T> = { results: [] };
  const attempt = async (term: string) => {
    if (!term || tried.has(term.toLowerCase()) || !active() || tried.size >= 3) return false;
    tried.add(term.toLowerCase());
    page = await fetch(term);
    return Boolean(page.authRequired || page.error || page.results.length);
  };
  if (!await attempt(variants[0]) && active()) {
    const alternatives = variants.slice(1);
    if (alternatives.length && await attempt(alternatives[0])) return unique(page);
    if (active() && tried.size < 3) {
      const additional = expand ? await expand(query) : [];
      for (const term of [...additional, ...alternatives.slice(1)]) {
        if (await attempt(term) || tried.size >= 3) break;
      }
    }
  }
  return unique(page);

  function unique(result: BookPage<T>) {
    return { ...result, results: result.results.filter(item => {
      const key = identity(item);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }) };
  }
}
