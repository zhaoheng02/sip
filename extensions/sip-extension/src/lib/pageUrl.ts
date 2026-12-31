/**
 * [INPUT]: 标签地址、网页的 location.href 和历史地址。
 * [OUTPUT]: 判断两个地址是否指向同一页。忽略「跳到文字」片段和目录锚点，保留 #/ 与 #! 路由。
 * [POS]: 朗读的来源核对和换页判断共用。不用于剪藏、划线等按完整地址存取的功能。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
function pageKey(href: string): string {
  const at = href.indexOf("#");
  if (at < 0) return href;
  // 标签地址带有 :~:text=，网页里的 location.href 不带。
  const hash = href.slice(at).split(":~:")[0];
  return href.slice(0, at) + (/^#!?\//.test(hash) || hash.startsWith("#!") ? hash : "");
}

export function samePage(a: string, b: string): boolean {
  return pageKey(a) === pageKey(b);
}
