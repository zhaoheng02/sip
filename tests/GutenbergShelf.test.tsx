/**
 * [INPUT]: 本地精选元数据、书架合成窗口和下载回执。
 * [OUTPUT]: 核对明暗切换、默认插画、书单切换、语种统计、书单次序、版本详情、荐语检索、单本导入、分页和窗口布局。
 * [POS]: 通过 Shelf.tsx 隔离网络。真实版本核验由 scripts/verify-gutenberg.py 执行。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { open, test, expect } from "nsh/test";
import { bookKey } from "../src/utils/bookSearch";
import { collections, collectionBooks, pickById, genres, gutenbergOnShelf, matchingPicks, pageSize } from "../src/utils/gutenbergShelf";

async function snapshot(app: Awaited<ReturnType<typeof open>>, name: string) {
  try {
    await app.screenshot(".nsh/gutenberg-" + name + ".png");
  } catch (error) {
    if (!String(error).includes("a screenshot needs a real platform")) throw error;
  }
}

test("古腾堡精选书号、书名、分类和格式互相一致", () => {
  const all = matchingPicks("", "all", "all");
  expect(all.length).toBe(500);
  expect(new Set(all.map(b => b.intro.trim())).size).toBe(500);
  expect(all.every(book => book.intro.trim().length > 0)).toBe(true);
  expect(collections.length).toBe(10);
  for (const list of collections) {
    expect(collectionBooks(list).map(book => book.id)).toEqual(list.ids);
    expect(new Set(list.ids).size).toBe(list.ids.length);
  }
  expect(pickById("0")).toBe(undefined);
  expect(matchingPicks("黛玉第一次進賈府", "all", "all")[0].id).toBe("24264");
  expect(new Set(all.map(b => b.id)).size).toBe(500);
  expect(new Set(all.map(b => bookKey(b.title))).size).toBe(500);
  expect(all.every(b => /^\d+$/.test(b.id) && b.kib > 0 && b.kib < 35840 && b.title && b.author)).toBe(true);
  for (const language of ["zh", "en"] as const) {
    const group = matchingPicks("", language, "all");
    expect(group.length).toBe(language === "zh" ? 160 : 340);
    if (language === "en") expect(group.every(b => !!b.alias)).toBe(true);
    const counts = genres.map(g => matchingPicks("", language, g).length);
    expect(counts.every(n => n > 0)).toBe(true);
    expect(counts.reduce((n, m) => n + m, 0)).toBe(group.length);
  }
  expect(matchingPicks("石头记", "zh", "fiction")[0].id).toBe("24264");
  expect(matchingPicks("時間機器", "en", "fantasy")[0].id).toBe("35");
  expect(matchingPicks("Austen", "en", "fiction").length).toBe(6);
  expect(matchingPicks("1342", "zh", "all").length).toBe(0);
  expect(matchingPicks("l.zh", "all", "all").length).toBe(160);
  const fileName = "Pride and Prejudice (Gutenberg 1342).epub";
  const lookup = gutenbergOnShelf([{ id: "a", fileName, sourceTag: "gutenberg" }, { id: "b", fileName, sourceTag: "user" }]);
  expect(lookup.get("1342")).toBe("a");
  expect(gutenbergOnShelf([{ id: "sample", sourceTag: "starter", starterId: "11", fileName: "11.epub" }]).get("11")).toBe("sample");
});

test("古腾堡精选按语种和类别浏览、检索、下载与重新进入", async () => {
  using app = await open("./Shelf.tsx", { platform: "macos", locale: "zh-CN" });
  await app.setViewport(1100, 820);
  await app.waitFor("id:shelf-discover");
  await app.press("id:shelf-discover");
  const tab = "id:discover-tab-gutenberg";
  await app.waitFor(tab);
  await app.waitFor("id:pick-feature");
  await app.waitFor("id:pick-item-24264");
  await app.waitFor("text:500 本");
  const next = matchingPicks("", "all", "all")[pageSize];
  expect(app.shows("id:pick-item-" + next.id)).toBe(false);
  const first = app.layout("id:pick-item-24264")!;
  const second = app.layout("id:pick-item-1342")!;
  expect(second.x >= first.x + first.width).toBe(true);
  expect(app.shows("text:古人下班以后")).toBe(true);
  expect(app.shows("text:中文 8 本")).toBe(true);
  const paper = () => app.viewStyle("id:pick-feature")?.backgroundColor?.toUpperCase();
  await app.setColorScheme("light");
  expect(paper()).toBe("#EFF1F5FF");
  await app.setColorScheme("dark");
  expect(paper()).toBe("#1C2028FF");
  await app.setColorScheme("light");
  const art = app.layout("id:feature-art")!;
  expect(art.width).toBeGreaterThan(280);
  expect(art.height).toBeGreaterThan(140);
  const title = app.layout("id:feature-title")!;
  expect(title.x + title.width <= art.x).toBe(true);
  await app.press("id:feature-next");
  await app.waitFor("text:谁在说谎？");
  expect(app.shows("text:英文 8 本")).toBe(true);
  await app.press("id:feature-prev");
  await app.waitFor("text:古人下班以后");
  expect(app.layout("id:pick-intro-24264")!.height).toBeGreaterThan(18);
  await snapshot(app, "wide");
  await app.press("id:pick-preview-24264");
  await app.waitFor("id:pick-details");
  expect(app.shows("id:pick-detail-download-24264")).toBe(true);
  expect(app.openedUrls().includes("https://www.gutenberg.org/ebooks/24264")).toBe(false);
  await app.press("id:pick-source-24264");
  expect(app.openedUrls().includes("https://www.gutenberg.org/ebooks/24264")).toBe(true);
  await app.press("id:pick-close");
  await app.wait(250);
  await app.press("id:pick-next");
  await app.waitFor("id:pick-item-" + next.id);
  await app.press("id:feature-open");
  await app.waitFor("id:pick-item-25192");
  expect(app.shows("id:pick-next")).toBe(false);
  await app.press("id:pick-back");
  await app.waitFor("id:pick-item-" + next.id);
  await app.press("id:pick-filter-en");
  await app.waitFor("text:340 本");
  await app.press("id:pick-genres");
  await app.waitFor("id:pick-filter-fantasy");
  await app.press("id:pick-filter-fantasy");
  expect(app.shows("id:pick-filter-fantasy")).toBe(false);
  await app.waitFor("id:pick-item-84");
  expect(app.shows("id:pick-item-23962")).toBe(false);
  const field = "id:discover-book-query";
  await app.type(field, "时间机器");
  await app.waitFor("id:pick-item-35");
  expect(app.shows("id:pick-next")).toBe(false);
  await app.press("id:pick-filter-zh");
  await app.waitFor("id:pick-reset");
  await app.press("id:pick-reset");
  await app.waitFor("id:pick-download-24264");
  await app.press("id:pick-download-24264");
  await app.waitFor("id:pick-read-24264");
  await app.press("id:discover-tab-hackerbooks");
  await app.press(tab);
  await app.waitFor("id:pick-read-24264");
  await app.setViewport(545, 800);
  await app.waitUntil(() => app.layout("id:pick-item-1342")!.y > app.layout("id:pick-item-24264")!.y);
  const narrow = app.layout("id:pick-item-24264")!;
  const action = app.layout("id:pick-read-24264")!;
  expect(action.x + action.width <= narrow.x + narrow.width + 1).toBe(true);
  await snapshot(app, "narrow");
  await app.setViewport(450, 740);
  await app.waitUntil(() => !app.shows("id:feature-art"));
  expect(app.shows("id:feature-open")).toBe(true);
  await app.press("id:feature-next");
  await app.waitFor("text:谁在说谎？");
});

test("窄窗选书单、预览英文原版和入架后保留书单", async () => {
  using app = await open("./Shelf.tsx", { platform: "macos", locale: "zh-CN" });
  await app.setViewport(580, 800);
  await app.waitFor("id:shelf-discover");
  await app.press("id:shelf-discover");
  await app.waitFor("id:discover-tab-gutenberg");
  await app.press("id:discover-tab-gutenberg");
  await app.waitFor("id:pick-lists");
  await app.waitFor("id:feature-open");
  const hero = app.layout("id:pick-feature")!;
  const turn = app.layout("id:feature-next")!;
  expect(turn.x + turn.width <= hero.x + hero.width).toBe(true);
  await app.press("id:feature-prev");
  await app.waitFor("text:重读鲁迅");
  await app.press("id:feature-next");
  await app.waitFor("text:古人下班以后");
  await app.press("id:pick-lists");
  await app.waitFor("id:pick-directory-1342");
  await app.wait(260);
  await snapshot(app, "lists");
  await app.press("id:pick-directory-1342");
  await app.waitFor("id:pick-back");
  expect(app.shows("id:pick-item-24264")).toBe(false);
  await app.press("id:pick-preview-1342");
  await app.waitFor("id:pick-detail-download-1342");
  await app.wait(260);
  expect(app.shows("text:Pride and Prejudice")).toBe(true);
  expect(app.layout("id:pick-detail-download-1342")!.clipped).toBe(false);
  expect(app.layout("id:pick-source-1342")!.clipped).toBe(false);
  await snapshot(app, "details");
  await app.press("id:pick-detail-download-1342");
  await app.waitFor("id:pick-detail-read-1342");
  await app.press("id:pick-close");
  await app.waitFor("id:pick-read-1342");
  await app.wait(260);
  expect(app.shows("id:pick-back")).toBe(true);
  await app.press("id:pick-back");
  await app.waitFor("id:pick-item-24264");
  await app.waitFor("text:她自己选");
  await app.press("id:feature-open");
  await app.waitFor("id:pick-back");
  expect(app.shows("id:pick-item-1342")).toBe(true);
  await app.type("id:discover-book-query", "黛玉第一次进贾府");
  await app.waitFor("id:pick-item-24264");
  expect(app.shows("id:pick-back")).toBe(false);
  expect(app.shows("id:pick-lists")).toBe(false);
});
