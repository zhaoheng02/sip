/**
 * [INPUT]: 当前筛选和排序后的文章列表、操作所在行的编号。
 * [OUTPUT]: 返回该行上方的未读编号快照。找不到当前行时返回空列表。
 * [POS]: 不依赖界面或原生接口，供文章和动态列表共用。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
export function unreadIdsAbove(
  rows: readonly { id: string; isRead: boolean }[],
  anchorId: string,
): string[] {
  const ids: string[] = [];
  for (const row of rows) {
    if (row.id === anchorId) return ids;
    if (!row.isRead) ids.push(row.id);
  }
  return [];
}
