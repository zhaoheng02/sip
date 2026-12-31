/**
 * [INPUT]: 使用真实简繁字表和离线别名。网络请求和模型只读合成样本。
 * [OUTPUT]: 验证跨库版本与同书号镜像、别名、拼音、请求上限、鉴权、换词和不同版本。
 * [POS]: 书架与发现页共用规则的回归测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { catalogTerm, publicCatalogs, editionKey, versionKey } from "../src/utils/publicBooks";
import { collectWorks, type BookBucket } from "../src/utils/bookEditions";
import { fieldFilter } from "../src/utils/bookFields";
import { test, expect } from "nsh/test";
import { bookKey, bookMatcher, bookTerms, createAliasLookup, searchVariants } from "../src/utils/bookSearch";

test("智能搜书在本机匹配繁体、别名、全角、拼音和作者词序", () => {
  for (const [query, title] of [
    ["紅樓夢", "石头记"], ["三国演义", "三國志演義"], ["傲慢与偏见", "Pride and Prejudice"],
    ["魯迅", "Lu, Xun, 1881-1936"], ["鲁迅", "周樹人"], ["張愛玲", "张爱玲"],
    ["王小明", "Wang, Xiaoming"], ["ＡＵＳＴＥＮ Jane", "Austen, Jane"],
    ["《朝花夕拾》", "朝花夕拾"], ["简·爱", "Jane Eyre"],
  ]) expect(bookMatcher(query)(bookKey(title))).toBe(true);
  expect(bookMatcher("三国演义")(bookKey("西游记"))).toBe(false);
  expect(bookTerms("徐志摩").includes("徐誌摩")).toBe(false);
  expect(bookTerms("出版").length).toBe(1);
  expect(bookTerms("l.zh").length).toBe(1);
  expect(bookTerms("红楼梦").includes("紅樓夢")).toBe(true);
});

test("智能搜书只在空结果时补查，去重保留两个版本", async () => {
  const calls: string[] = [];
  const page = await searchVariants("三国演义", async term => {
    calls.push(term);
    return { results: term === "三國志演義" ? [1, 1, 2] : [] };
  }, id => id, () => true);
  expect(page.results.join(",")).toBe("1,2");
  expect(calls.join(",")).toBe("三国演义,三國志演義");
  let count = 0;
  await searchVariants<number>("红楼梦", async () => {
    count++;
    return { results: [] };
  }, id => id, () => true);
  expect(count).toBe(3);
});

test("智能搜书在登录要求和查询失效后停止补查", async () => {
  let count = 0;
  const auth = await searchVariants<number>("红楼梦", async () => {
    count++;
    return { results: [], authRequired: true };
  }, id => id, () => true);
  expect(auth.authRequired).toBe(true);
  expect(count).toBe(1);
  let current = true;
  await searchVariants<number>("傲慢与偏见", async () => {
    current = false;
    count++;
    return { results: [] };
  }, id => id, () => current);
  expect(count).toBe(2);
});

test("智能搜书多书源共享一次模型回执，已知别名不调用模型", async () => {
  let count = 0;
  const model = createAliasLookup(async () => {
    count++;
    return { aliases: ["The Missing Book"] };
  });
  await model.get("红楼梦");
  expect(count).toBe(0);
  const search = () => searchVariants("未命中的合成书名", async term =>
    ({ results: term === "The Missing Book" ? [42] : [] }), id => id, () => true, model.get);
  const [a,b] = await Promise.all([search(),search()]);
  expect(a.results[0]).toBe(42);
  expect(b.results[0]).toBe(42);
  expect(count).toBe(1);
  model.reset();
  await search();
  expect(count).toBe(2);
});

test("中文别名优先选目录的原名，不向自建书库强制改写原词", () => {
  const fire = publicCatalogs[0].url;
  expect(catalogTerm(fire,"《傲慢與偏見》")).toBe("Pride and Prejudice");
  expect(catalogTerm(fire,"简·奥斯汀")).toBe("Jane Austen");
  expect(catalogTerm("https://www.gutenberg.org/ebooks.opds/","红楼梦")).toBe("紅樓夢");
  expect(catalogTerm("https://example.org/private","红楼梦")).toBe("红楼梦");
  expect(versionKey("https://firesidefolio.com/opds/catalog/get/pg-1342/epub")).toBe("gutenberg:1342");
  expect(editionKey("Book","unknown","en")).toBe("");
});

test("跨库合并同作，保留剧本、外语与卷次，精排版优先，续读覆盖排序", () => {
  const title = "Pride and Prejudice";
  const g = { id:"1342", title, author:"Austen, Jane, 1775-1817", format:"epub", coverUrl:"",pageUrl:"" };
  const b = { id:"a",title,authors:["Jane Austen"],language:"English",sourceId:"f",sourceKind:"opds",
    sourceName:"Fireside Folio",format:"epub",downloadUrl:"https://firesidefolio.com/opds/catalog/get/se-a/epub",
    year:"",publisher:"",coverUrl:"",description:"",size:"" };
  const bucket: BookBucket = { id:"f",kind:"opds",name:"Fireside Folio",results:[b,b,
    {...b,downloadUrl:"https://firesidefolio.com/opds/catalog/get/pg-1342/epub"},
    {...b,title:title+", a play",downloadUrl:"play"},{...b,language:"fr",downloadUrl:"fr"},
    {...b,title:title+" Vol. II",downloadUrl:"vol2"}]};
  const list = (local = new Map<string,string>()) => collectWorks([g],[bucket],local,{}, "傲慢与偏见");
  expect(list().length).toBe(4);
  expect(list()[0].choices.length).toBe(2);
  expect(list()[0].choices[0].fine).toBe(true);
  expect(list(new Map([["1342","local"]]))[0].choices[0].local).toBe("local");
});

test("书架字段名支持简繁、全角、引号和精确限定，普通冒号不改变语义", () => {
  const book = {title:"傲慢与偏见",author:"Jane Austen",text:"傲慢与偏见 Jane Austen EPUB"};
  expect(fieldFilter('書名：=傲慢與偏見 author:"Jane Austen" epub')!(book)).toBe(true);
  expect(fieldFilter("title:=傲慢")!(book)).toBe(false);
  expect(fieldFilter("作者:傲慢")!(book)).toBe(false);
  expect(fieldFilter("Re:Zero")).toBe(undefined);
});
