/**
 * [INPUT]: gutenbergPicks 保存精选书号、书名、作者、语种、荐语和 EPUB 大小。bookSearch 统一查询词。
 * [OUTPUT]: 书单按书号排序。精选目录支持检索荐语。书架文件名提供已下载书号。
 * [POS]: 公版书库和搜索结果共用入架状态。浏览不访问网络或完整索引。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import data from "./gutenbergPicks.json";
import { bookKey, bookMatcher } from "./bookSearch";
import type { BookItem } from "../types";

export const genres = ["fiction", "adventure", "mystery", "fantasy", "children",
  "poetry", "thought", "history", "essays", "science"] as const;
export type Genre = typeof genres[number];
export type PickLanguage = "all" | "zh" | "en";
export type GutenbergPick = typeof data[number];

export function genreOf(book: GutenbergPick) {
  return genres.find(genre => genre === book.genre);
}
export const pageSize = 12;

// 与移动端 publicShelf 的十份书单保持相同书号和阅读顺序。
export const collections = [
  { name: '古人下班以后', note: '沈复用荷花窨茶，张岱划船看雪。跟着他们，把寻常日子过得有滋有味。',
    ids: ['25192', '25401', '25380', '7420', '7406', '24114', '27165', '25431'] },
  { name: '谁在说谎？', note: '先别急着跟侦探走。把证词里的时间、地点和说话人记下来，试着比波洛早一步。',
    ids: ['69087', '863', '244', '2852', '155', '57669', '58820', '204'] },
  { name: '深夜别关灯', note: '从一张墙纸到一幢老宅，熟悉的地方慢慢有了异样。最后用王尔德的幽灵换换心情。',
    ids: ['1952', '932', '52238', '36034', '1063', '345', '209', '14522'] },
  { name: '造物者的难题', note: '造出一个生命、发明一台机器之后，谁来承担后果？从雪莱的实验室走到机器人的工厂。',
    ids: ['84', '35', '5230', '159', '36', '86', '59112'] },
  { name: '向地图外出发', note: '徐霞客追着河流上山，达尔文带着问题登船。日记、游记和一场虚构的环球赌局。',
    ids: ['23876', '27581', '944', '5199', '103', '245', '23981', '74723'] },
  { name: '她自己选', note: '有人拒绝求婚，有人离开客厅。每一次不合时宜的决定，都有它要付的代价。',
    ids: ['1342', '1260', '105', '2413', '2542', '67979', '160'] },
  { name: '万物有来历', note: '一块磁石、一匹绸、一束光。跟着观察者回到答案尚未揭晓的那一刻。',
    ids: ['27292', '25273', '15491', '46036', '55264', '30155', '33504', '33447'] },
  { name: '童年回程票', note: '从兔子洞出发，经过秘密花园，在河岸歇脚。挑一篇读给孩子，也读给自己。',
    ids: ['11', '113', '45', '67098', '14838', '289', '11757', '1597'] },
  { name: '一个人的清晨', note: '皇帝的便笺、湖边的账本和旅人的疑问。每天挑一小节，想想今天打算怎样过。',
    ids: ['2680', '205', '25517', '7337', '24114', '45109', '2500', '3600'] },
  { name: '重读鲁迅', note: '从童年的百草园读到成年后的笔战。沿着回忆、散文诗和小说，听他怎样变换语气。',
    ids: ['25271', '25242', '27166', '24042', '25346', '25559'] },
];
export type Collection = typeof collections[number];

const byId = new Map(data.map(book => [book.id, book]));
export function pickById(id: string) {
  return byId.get(id);
}

export function collectionBooks(list: Collection) {
  return list.ids.map(id => byId.get(id)!).filter(Boolean);
}

let entries: { pick: GutenbergPick; key: string }[] | undefined;

export function matchingPicks(query: string, language: PickLanguage, genre: Genre | "all") {
  const q = query.trim();
  const matches = q ? bookMatcher(q) : null;
  if (!entries) entries = data.map(pick => ({
    pick, key: bookKey([pick.title, pick.alias, pick.author, pick.intro].join(" ")),
  }));
  return entries.filter(({pick, key}) =>
    (language === "all" || language === pick.language)
    && (genre === "all" || genre === pick.genre)
    && (!matches || matches(key) || q === pick.id || q.toLowerCase() === "l." + pick.language)
  ).map(row => row.pick);
}

// 对应 book_discovery.rs 的下载文件名。不同版本只按古腾堡书号关联。
export function gutenbergOnShelf(items: Pick<BookItem, "sourceTag" | "starterId" | "fileName" | "id">[]) {
  const imported = new Map<string, string>();
  for (const item of items) {
    if (item.sourceTag === "starter" && item.starterId && !imported.has(item.starterId)) {
      imported.set(item.starterId, item.id);
    }
    if (item.sourceTag !== "gutenberg") continue;
    const match = /\(Gutenberg (\d+)\)(?: \(\d+\))?\.epub$/i.exec(item.fileName);
    if (match) imported.set(match[1], item.id);
  }
  return imported;
}
