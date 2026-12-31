/**
 * [INPUT]: 后台按内容脚本请求注入到来源页的隔离环境。
 * [OUTPUT]: 把 CompanionDrawer 挂到隔离环境的全局对象，供内容脚本的懒加载门面取用。
 * [POS]: Chrome 的伴读抽屉分包。Safari 仍随内容脚本打包。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { CompanionDrawer } from "../lib/companionDrawer";
import { LAZY_DRAWER_GLOBAL } from "../lib/lazyCompanionDrawer";

export default defineUnlistedScript({
  include: ["chrome"],
  main() {
    (globalThis as Record<string, unknown>)[LAZY_DRAWER_GLOBAL] = CompanionDrawer;
  },
});
