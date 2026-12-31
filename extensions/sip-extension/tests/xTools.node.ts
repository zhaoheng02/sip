/**
 * [INPUT]: X 增强的纯逻辑模块、pinyin-pro 与页面浏览量钩子脚本。
 * [OUTPUT]: 验证账号规范化、昵称 / 账号 / 备注 / 全拼 / 首字母检索、通讯录互动去重与删除后不再收录、置顶排序、计数解析与格式化、传播速度与同龄对比、钩子只读提取浏览量和暂停。
 * [POS]: X 常用 @、浏览量与传播表现的回归测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { pinyin } from "pinyin-pro";
import {
  applyContactOp,
  buildSearchText,
  contactGroup,
  contactHandle,
  matchesQuery,
  mergeRelated,
  type XContact,
  type XContactStore,
} from "../src/lib/xTools/contacts.ts";
import { formatCount, parseCount } from "../src/lib/xTools/dom.ts";
import { MomentumTracker, compactRate, performance } from "../src/lib/xTools/momentum.ts";

const toPinyin = (s: string) => pinyin(s, { toneType: "none", type: "array" });

test("账号规范化：主页链接、@ 前缀与保留路径", () => {
  assert.equal(contactHandle("@Vista8"), "vista8");
  assert.equal(contactHandle("https://x.com/vista8/status/1"), "vista8");
  assert.equal(contactHandle("https://twitter.com/Joe_Sun"), "joe_sun");
  assert.equal(contactHandle("https://evil.com/vista8"), "");
  assert.equal(contactHandle("home"), "");
  assert.equal(contactHandle("太长的账号名字"), "");
});

test("检索覆盖昵称、账号、备注、全拼和首字母", () => {
  const c = { handle: "vista8", displayName: "向阳乔木", note: "播客搭档" };
  const search = buildSearchText(c, toPinyin);
  const item = { ...c, search };
  for (const q of ["乔木", "@vista", "VISTA8", "xiangyang", "xiang yang", "xyqm", "qiaomu", "播客", "boke", "bkdd"]) {
    assert.ok(matchesQuery(item, q), q);
  }
  assert.ok(!matchesQuery(item, "elon"));
  assert.ok(matchesQuery(item, ""));
});

test("通讯录：互动按帖去重，删除后不再自动收录，手动添加可恢复", () => {
  const store: XContactStore = {};
  const ctx = { toPinyin, now: 1000 };
  const like = (postId: string) =>
    applyContactOp(store, { op: "interact", owner: "Me", kind: "like", postId, contact: { handle: "vista8", displayName: "向阳乔木" } }, ctx);
  assert.equal((like("1").result as { recorded: boolean }).recorded, true);
  assert.equal((like("1").result as { recorded: boolean }).recorded, false, "同一帖重复点赞不累计");
  like("2");
  const list = applyContactOp(store, { op: "list", owner: "me" }).result as XContact[];
  assert.equal(list[0]!.likeCount, 2);
  assert.ok(list[0]!.search.includes("xyqm"));
  // 自己的帖子不收录
  const self = applyContactOp(store, { op: "interact", owner: "me", kind: "reply", postId: "9", contact: { handle: "me" } }, ctx);
  assert.equal((self.result as { recorded: boolean }).recorded, false);

  applyContactOp(store, { op: "remove", owner: "me", handle: "vista8" }, ctx);
  assert.equal((like("3").result as { recorded: boolean }).recorded, false, "删除后不再自动收录");
  const put = applyContactOp(store, { op: "put", owner: "me", contact: { handle: "@vista8", note: "作者" } }, ctx);
  assert.equal((put.result as { added: boolean }).added, true);
  assert.equal((like("4").result as { recorded: boolean }).recorded, true);
  assert.throws(() => applyContactOp(store, { op: "put", owner: "me", contact: { handle: "me" } }, ctx));
  assert.throws(() => applyContactOp(store, { op: "list", owner: "" }));
});

test("置顶优先，本帖相关的人排最前且可检索", () => {
  const store: XContactStore = {};
  applyContactOp(store, { op: "put", owner: "me", contact: { handle: "a" } }, { now: 1 });
  applyContactOp(store, { op: "put", owner: "me", contact: { handle: "b", pinned: true } }, { now: 2 });
  applyContactOp(store, { op: "put", owner: "me", contact: { handle: "c" } }, { now: 3 });
  const list = applyContactOp(store, { op: "list", owner: "me" }).result as XContact[];
  assert.deepEqual(list.map((c) => c.handle), ["b", "c", "a"]);
  const merged = mergeRelated([{ handle: "z", displayName: "Zed", avatar: "" }, { handle: "a", displayName: "", avatar: "" }], list);
  assert.deepEqual(merged.map((c) => c.handle), ["z", "a", "b", "c"]);
  assert.equal(contactGroup(merged[0]!), "本帖相关");
  assert.equal(contactGroup(merged[2]!), "置顶");
  assert.deepEqual(mergeRelated([{ handle: "z", displayName: "Zed", avatar: "" }], list, "ze").map((c) => c.handle), ["z"]);
});

test("通讯录：收录已关注的人、支持拼音检索、置顶与互动排在前面、取关清理无互动项", () => {
  const store: XContactStore = {};
  const ctx = { toPinyin, now: 10_000 };
  applyContactOp(
    store,
    {
      op: "follow",
      owner: "me",
      items: [
        { handle: "dotey", displayName: "宝玉", avatar: "https://pbs.twimg.com/profile_images/1/b.jpg", following: true },
        { handle: "me", displayName: "自己", following: true },
      ],
    },
    ctx,
  );
  applyContactOp(
    store,
    { op: "interact", owner: "me", kind: "like", postId: "55", contact: { handle: "vista8", displayName: "向阳乔木" } },
    ctx,
  );
  const list = applyContactOp(store, { op: "list", owner: "me" }).result as XContact[];
  assert.deepEqual(list.map((c) => c.handle), ["vista8", "dotey"], "互动过的排在未互动的已关注前面");
  assert.equal(contactGroup(list[1]!, ctx.now), "已关注");
  assert.ok(matchesQuery(list[1]!, "baoyu"));
  assert.ok(matchesQuery(list[1]!, "by"));

  // 删除后不再自动因关注收录
  applyContactOp(store, { op: "remove", owner: "me", handle: "dotey" }, ctx);
  applyContactOp(store, { op: "follow", owner: "me", items: [{ handle: "dotey", displayName: "宝玉", following: true }] }, ctx);
  assert.equal((applyContactOp(store, { op: "list", owner: "me" }).result as XContact[]).some((c) => c.handle === "dotey"), false);

  // 取关清理无互动联系人，保留互动过的联系人
  applyContactOp(
    store,
    { op: "follow", owner: "me", items: [{ handle: "karpathy", displayName: "Andrej", following: true }, { handle: "vista8", following: true }] },
    ctx,
  );
  applyContactOp(
    store,
    { op: "follow", owner: "me", items: [{ handle: "karpathy", following: false }, { handle: "vista8", following: false }] },
    ctx,
  );
  const after = applyContactOp(store, { op: "list", owner: "me" }).result as XContact[];
  assert.deepEqual(after.map((c) => c.handle), ["vista8"]);
  assert.equal(after[0]!.following, false);

  // 互动更多的排在前面，同互动次数里已关注优先
  applyContactOp(store, { op: "interact", owner: "me", kind: "reply", postId: "60", contact: { handle: "heavy" } }, { toPinyin, now: 10_001 });
  applyContactOp(store, { op: "follow", owner: "me", items: [{ handle: "heavy", following: true }] }, { toPinyin, now: 10_002 });
  const ranked = applyContactOp(store, { op: "list", owner: "me" }).result as XContact[];
  assert.deepEqual(ranked.map((c) => c.handle), ["heavy", "vista8"]);
});

test("计数解析与格式化", () => {
  assert.equal(parseCount("1,234"), 1234);
  assert.equal(parseCount("1.2K"), 1200);
  assert.equal(parseCount("3.4万"), 34000);
  assert.equal(parseCount("—"), null);
  assert.equal(formatCount(12_345, true), "1.2万");
  assert.equal(formatCount(660_000, true), "66万");
  assert.equal(formatCount(1_234, false), "1.2K");
  assert.equal(formatCount(999, false), "999");
});

test("传播表现：未满 10 分钟不计算，最近增量需间隔 5 分钟", () => {
  const now = Date.UTC(2026, 0, 1, 12);
  const young = performance({ id: "1", createdAt: now - 5 * 60_000, metrics: { views: 500, likes: 1, replies: 0, reposts: 0 } }, { now });
  assert.equal(young.status, "insufficient");
  assert.equal(young.viewsPerHour, null);
  const tracker = new MomentumTracker();
  const createdAt = now - 2 * 3_600_000;
  tracker.observe({ id: "1", createdAt, metrics: { views: 1000, likes: 10, replies: 2, reposts: 1 } }, now);
  const later = tracker.observe({ id: "1", createdAt, metrics: { views: 1600, likes: 12, replies: 2, reposts: 1 } }, now + 6 * 60_000);
  assert.equal(later.recentViews, 600);
  assert.equal(later.windowMinutes, 6);
  assert.equal(Math.round(later.recentViewsPerHour!), 6000);
  assert.equal(later.rates.likes, 12 / 1600);
  assert.equal(later.percentile, null, "样本不足时不给参考分");
  assert.equal(compactRate(null), "数据不足");
});

test("传播表现：满 20 条同龄样本才给参考分", () => {
  const now = Date.UTC(2026, 0, 1, 12);
  const peers = Array.from({ length: 25 }, (_, i) => ({
    id: String(100 + i),
    createdAt: now - 3_600_000,
    at: now,
    metrics: { views: 1000 + i * 10, likes: 10, replies: 1, reposts: 1 },
  }));
  const hot = performance({ id: "1", createdAt: now - 3_600_000, metrics: { views: 50_000, likes: 900, replies: 80, reposts: 120 } }, { now, peers });
  assert.equal(hot.peerCount, 25);
  assert.ok(hot.percentile! >= 95);
});

test("页面钩子：只读提取浏览量，不改响应，暂停后停止", async () => {
  const messages: Array<Record<string, unknown>> = [];
  const listeners: Array<(e: { source: unknown; data: unknown }) => void> = [];
  class FakeXHR {
    open() {}
  }
  const body = JSON.stringify({
    data: {
      tweet: {
        rest_id: "42",
        views: { count: "1234" },
        legacy: { id_str: "42" },
        core: {
          user_results: {
            result: {
              core: { screen_name: "dotey", name: "宝玉" },
              avatar: { image_url: "https://pbs.twimg.com/profile_images/1/b.jpg" },
              relationship_perspectives: { following: true },
            },
          },
        },
      },
    },
  });
  const sandbox: Record<string, unknown> = {
    XMLHttpRequest: FakeXHR,
    Node: class {},
    setTimeout,
    location: { origin: "https://x.com" },
    document: { querySelectorAll: () => [] },
    fetch: async () => new Response(body, { status: 200 }),
    addEventListener: (_t: string, fn: (e: { source: unknown; data: unknown }) => void) => listeners.push(fn),
    postMessage: (data: Record<string, unknown>) => messages.push(data),
  };
  sandbox.window = sandbox;
  vm.runInNewContext(readFileSync(new URL("../public/x-hook.js", import.meta.url), "utf8"), sandbox);
  const fetchFn = sandbox.fetch as (u: string) => Promise<Response>;
  const res = await fetchFn("https://x.com/i/api/graphql/abc/TweetDetail");
  assert.equal(await res.text(), body, "页面拿到的响应保持原样");
  await new Promise((r) => setTimeout(r, 20));
  const plain = messages.map((m) => JSON.parse(JSON.stringify(m)));
  assert.deepEqual(plain[0], { source: "sip-x-hook", type: "VIEWS", views: { "42": 1234 } });
  assert.deepEqual(plain[1], {
    source: "sip-x-hook",
    type: "FOLLOWING",
    users: [{ handle: "dotey", displayName: "宝玉", avatar: "https://pbs.twimg.com/profile_images/1/b.jpg", following: true }],
  });
  await fetchFn("https://x.com/other.json");
  await fetchFn("https://x.com/i/api/2/badge_count/badge_count.json");
  await fetchFn("https://x.com/i/api/2/live_pipeline/events");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(messages.length, 2, "非目标接口不解析");
  for (const fn of listeners) fn({ source: sandbox, data: { source: "sip-x-tools", type: "PAUSE", paused: true } });
  await fetchFn("https://x.com/i/api/graphql/abc/HomeTimeline");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(messages.length, 2, "暂停后不再解析");
});
