/**
 * [INPUT]: 内容脚本与设置页发来的通讯录操作、浏览器 local 存储、pinyin-pro。
 * [OUTPUT]: 串行执行通讯录读写，落盘前为昵称和备注生成全拼与首字母检索串。
 * [POS]: 只在后台运行，内容脚本不打包拼音词典。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { pinyin } from "pinyin-pro";
import { applyContactOp, type XContactOp, type XContactStore } from "./contacts.ts";

export const X_CONTACTS_KEY = "sip_x_contacts_v1";

type Area = {
  get: (key: string) => Promise<Record<string, unknown>>;
  set: (items: Record<string, unknown>) => Promise<void>;
};

function area(): Area | null {
  const g = globalThis as { browser?: { storage?: { local?: Area } }; chrome?: { storage?: { local?: Area } } };
  return g.browser?.storage?.local ?? g.chrome?.storage?.local ?? null;
}

const toPinyin = (text: string) => pinyin(text, { toneType: "none", type: "array" });

const cache = new WeakMap<Area, XContactStore>();
let queue: Promise<unknown> = Promise.resolve();

export function runContactOp(op: XContactOp, storage: Area | null = area()): Promise<unknown> {
  const task = queue.then(async () => {
    if (!storage) throw new Error("浏览器存储不可用");
    let store = cache.get(storage);
    if (!store) {
      const raw = (await storage.get(X_CONTACTS_KEY))?.[X_CONTACTS_KEY];
      store = raw && typeof raw === "object" ? (raw as XContactStore) : {};
      cache.set(storage, store);
    }
    const { changed, result } = applyContactOp(store, op, { toPinyin });
    if (changed) await storage.set({ [X_CONTACTS_KEY]: store });
    return result;
  });
  queue = task.catch(() => {});
  return task;
}
