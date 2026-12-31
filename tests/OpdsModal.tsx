/**
 * [INPUT]: BookshelfView、BookPluginManagerModal 与合成 OPDS 回执，使用 setLocale 固定中文断言。
 * [OUTPUT]: 提供隔离窗口，供 OpdsModal.test.tsx 验证书架入口直达 OPDS 标签、模板芯片、渐进式登录展开与公共书库折叠。
 * [POS]: 仅在测试中替换 sipApi，生产入口不导入它。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import "../src/store/firstTouch";
import "../src/store/briefingVideo";
import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { setLocale } from "nsh/i18n";
import { BookshelfView } from "../src/components/BookshelfView";
import { BookPluginManagerModal } from "../src/components/BookPluginManagerModal";
import { sipApi } from "../src/api/client";
import type { OpdsCatalog } from "../src/types";

setLocale("zh-CN");

let catalogs: OpdsCatalog[] = [];
sipApi.listBookPlugins = async () => ({ plugins: [], opdsCatalogs: catalogs });
sipApi.discoverLocalOpds = async () => ({ found: [] });
sipApi.saveOpdsCatalog = async (payload) => {
  const next: OpdsCatalog = {
    id: "opds-" + catalogs.length,
    name: payload.name || "OPDS 书库",
    url: payload.url,
    username: payload.username || "",
    hasPassword: !!payload.password,
    enabled: payload.enabled ?? true,
    createdAt: Date.now(),
  };
  catalogs = [...catalogs, next];
  return { plugins: [], opdsCatalogs: catalogs };
};
sipApi.testOpdsCatalog = async (payload) => {
  if (payload.url.includes("auth-needed") && !payload.username) {
    throw new Error("该 OPDS 书库需要账号认证（HTTP 401），请填写用户名或密码后再测试");
  }
  return {
    ok: true,
    entryCount: 2,
    navCount: 1,
    hasSearch: true,
    feedTitle: "Home Calibre",
  };
};

mount(() => (
  <Window id="main" title="Sip" defaultSize={{ width: 1150, height: 800 }}>
    <BookshelfView />
    <BookPluginManagerModal />
  </Window>
));
