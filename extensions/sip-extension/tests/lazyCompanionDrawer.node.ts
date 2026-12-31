/**
 * [INPUT]: Node 测试框架和伴读抽屉懒加载门面。
 * [OUTPUT]: 验证未加载时查询和推送为空操作，只加载一次，失败后可重试，并保留同一实例的会话。
 * [POS]: 独立执行浏览器扩展单测。文件名避开桌面 NSH 的用例发现规则。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from "node:assert/strict";
import test from "node:test";
import { LazyCompanionDrawer, type CompanionDrawerCtor } from "../src/lib/lazyCompanionDrawer.ts";

function fakeCtor(log: string[]): CompanionDrawerCtor {
  class Fake {
    open = false;
    constructor(..._args: unknown[]) { log.push("new"); }
    isOpen() { return this.open; }
    toggle() { this.open = !this.open; log.push(`toggle:${this.open}`); return this.open; }
    close() { this.open = false; log.push("close"); }
    captureHighlight() { log.push("capture"); }
    removeHighlight() { log.push("remove"); }
    openTab(tab: string) { this.open = true; log.push(`tab:${tab}`); }
    openWithQuote(quote: string) { this.open = true; log.push(`quote:${quote}`); }
  }
  return Fake as unknown as CompanionDrawerCtor;
}

const args = [async () => null] as unknown as ConstructorParameters<CompanionDrawerCtor>;

test("抽屉未打开前不加载分包，查询和推送为空操作", () => {
  let loads = 0;
  const drawer = new LazyCompanionDrawer(args, async () => { loads += 1; return fakeCtor([]); });
  assert.equal(drawer.isOpen(), false);
  drawer.close();
  drawer.captureHighlight({ id: "a", quoteOrig: "x" } as never);
  drawer.removeHighlight("a");
  assert.equal(loads, 0);
});

test("并发打开只加载一次，并复用同一个抽屉实例", async () => {
  const log: string[] = [];
  let loads = 0;
  const drawer = new LazyCompanionDrawer(args, async () => { loads += 1; return fakeCtor(log); });
  const [first, second] = await Promise.all([drawer.toggle(), drawer.openTab("notes")]);
  assert.equal(loads, 1);
  assert.equal(first, true);
  assert.equal(second, undefined);
  assert.equal(drawer.isOpen(), true);
  await drawer.openWithQuote("hello");
  drawer.close();
  assert.equal(drawer.isOpen(), false);
  assert.deepEqual(log, ["new", "toggle:true", "tab:notes", "quote:hello", "close"]);
});

test("加载失败时报错，下次打开重新加载", async () => {
  let loads = 0;
  const drawer = new LazyCompanionDrawer(args, async () => {
    loads += 1;
    if (loads === 1) throw new Error("注入失败");
    return fakeCtor([]);
  });
  await assert.rejects(drawer.toggle(), /注入失败/);
  assert.equal(drawer.isOpen(), false);
  assert.equal(await drawer.toggle(), true);
  assert.equal(loads, 2);
});
