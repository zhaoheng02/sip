/**
 * [INPUT]: 桌面 App 入口和 sipApi.hackerbooksFetch。
 * [OUTPUT]: 只为书架端到端用例的指定书号提供固定书评。
 * [POS]: 书单、书架、正文和窗口沿用真实路径。书评站离线不影响详情开关测试。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import "../App";
import { sipApi } from "../src/api/client";

const fetchCatalog = sipApi.hackerbooksFetch;
sipApi.hackerbooksFetch = async (kind, bookId) => {
  if (kind !== "detail") return fetchCatalog(kind, bookId);
  if (bookId !== "OL17373843W") throw new Error("详情请求的书号与所选书目不一致");
  return {
    data: {
      id: bookId,
      comments: [{ id: 1, by: "读者甲", x: "推荐从第一章的时间线读起。" }],
    },
  };
};
