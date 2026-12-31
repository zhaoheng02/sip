# src/
> L2 | Parent: ../AGENTS.md

lib.rs - 公开跨设备同步协议。
anchor.rs - 构造同步定位信息。
crypto.rs - 提供同步密钥和加密数据接口。
hlc.rs - 混合逻辑时钟对齐跨设备写入。
merge.rs - 各类型快照合并；过滤回流媒体镜像，保护社交源类型、`fetch_mode` 与富媒体帖子字段。
paths.rs - 构造和校验同步目录路径（含 `feed_items` 域与 `blobs/media` 离线媒体目录）。
roundtrip.rs - 用隔离的阅读进度检查跨设备往返。
schema.rs - 定义设备清单与版本化字段（含 `SyncedFeed.platform/handle/fetch_mode` 与富媒体 `FeedItemsDomain`）。解压前核对副本摘要。

[PROTOCOL]: Update this header on change, then check AGENTS.md
