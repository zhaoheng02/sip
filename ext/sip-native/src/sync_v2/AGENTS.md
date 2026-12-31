# sync_v2/
> L2 | Parent: ../../AGENTS.md

books.rs - 按设备清单核对书目和逐本批注。书目、书内批注和按需下载。只写入变化的划线。同一书籍按文件摘要关联。域与批注文件先暂存，提交阶段与清单连续上传；摘要未对齐但 gzip/JSON 完整的快照按 CRDT 合并且暂不推进 `peer_marks`，真损坏仍报错拒绝。
subscriptions.rs - 订阅、分组和节目（导出前解包本机回环代理封面图；播客与视频分组同步写入 SyncedMediaShow.group_name 并兼容 show_id/canonical_feed_key 双键 LWW 合并与清空未分组）。按用户授权拆分订阅与媒体，过滤回流媒体镜像，写入 `fetch_mode` 并保留社交平台字段。
reading.rs - 阅读进度、划线与生词。携带 `url` 并支持按规范 URL 回退映射桌面条目。保留本机章节和链接。播放进度需要额外授权。
content.rs - 双语字幕、剪藏正文与富媒体桌面条目快照（`feed_items` 导出 `bilibili`/`ted`/`youtube`/`qiaomu`/`xiaoyuzhou` 单集上限 200 条 + `blobs/media` 离线 JPEG 压缩去重上传与 GC；导出前解包本机回环代理封面图）。`personal_feeds` 固定导出为 `kind="article"`。
settings.rs - 阅读记忆、界面与模型偏好。共享键白名单隔离快捷提示词。
keys.rs - 独立口令加密的模型密钥迁移。用户主动备份或恢复。

[PROTOCOL]: Update this header on change, then check AGENTS.md
