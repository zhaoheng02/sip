# docs/
> L2 | Parent: ../AGENTS.md

BACKLOG.md: 维护 Sip 三端（移动端 / 桌面端 / 跨端）待排期功能需求池、来源与不做边界。
VOICE-AND-MODELS.md: 说明离线模型的安装与删除。说明 NeuTTS 官网下载与授权包、设备约束与断网验收。 指引三端试听、密钥获取、协议选择和失败排查。
ASSISTANT-CONTEXT.md: 说明荐书与在线查找的边界。小歪的入口、推荐依据、全文与摘录范围、分段调用次数、检索范围和保留时间。对照 Cindy 的摘要、历史检索、记忆回执与灯箱。说明数据边界和复验入口。
READEST.md: 对照 Readest 文档和代码。区分各端已实现功能与后续验收。
LINUX.md: Linux 运行时 GStreamer 解码依赖、老旧核显 Intel VA-API 零拷贝硬解基准、Wayland/WebKitGTK 崩溃规避（Malloc=1 / GDK_DISABLE=vulkan）与首播排查步骤。
BOOK-PLUGINS.md: 说明默认双源、可选目录、检索范围与隐私。说明 OPDS 目录、插件清单、授权与测试。
PLUGIN-PROTOCOL.md: 定义社区插件清单、图标、能力和沙箱边界。
PLUGIN-MARKETPLACE.md: 说明桌面端社区插件市场（sip-plugin/v2）、安全模式与责任边界、四大能力槽位、移动端同步兼容元数据与小白 Agent 一键开发流。
perf/: 记录 SQLite 合成数据基准。
RELEASING.md: 指明先发 Mac 的草稿要求。记录 Windows 增量更新与签名整包、安装目录限制和跨版本验收。区分公开和草稿 Intel 镜像验收。记录保留日用版的验包方式与轻量 CLI 验证。记录内置 Safari 扩展的构建、签名与验收。主干混合 CI 安装、预传、复验、公开与恢复。记录 Homebrew 双架构同步。Sip 发布、Apple 公证与 Windows 成品验证手册。说明 Windows 窄屏桌面字幕、四语剪藏、窄窗听写与深色开关的截图验收、四语更新日志、三端并行构建、候选包预备、公证与差分缓存验收、草稿复制、续跑和官网同步。
UX_REVIEW_RUBRIC.md: Sip 屏幕与交互 UX 审查清单（按耗时分层反馈、静默退场、折叠箭头居左、Modal×Toast 层级、文案零夸大与直达补齐）。
images/hero-workspace.webp: README 主图，三栏双语精读 + AI 对话内嵌可缩放思维导图 Artifact（2400×1543）。
images/extension-read-selection.png、images/extension-reading-highlight.png: 扩展划词朗读入口、原页高亮和播放控制。
images/extension-read-aloud.png、images/extension-browser-voice.png: 扩展未配对时的正文朗读入口和免密钥语音设置。
images/offline-voice-manage.png: 离线朗读管理入口截图（700×152）。
images/offline-voice-delete.png: 离线朗读逐项删除确认截图（700×152）。
images/daily-briefing.webp: 「今日细品」每日 3+10 杂志简报截图（2400×1543）。
images/safari-popup.png: WebKit 加载 Safari 产物。示例域名和测试设置展示 376 点工具栏弹窗。
images/desktop-captions.png: macOS 原生播客字幕浮窗。320 点宽度下展示调色、返回与关闭。
images/media-studio.webp: 播客与视频精听工作台截图，含画面内双语字幕与右侧时间戳逐字稿（2400×1543）。
images/discover.webp: 书店式「探索发现」截图，含 TED 最新演讲、乔木精选栏目与主题订阅包（2400×1543）。
images/ebook-reader.webp: 电子书 EPUB 内联双语精读与 AI 伴读栏截图（2400×1543）。
images/ai-cards.webp: 双语播客标题与 8 页远山墨韵图文知识卡片预览截图（2400×1543）。
images/vocab-atlas.webp: 知识本生词本词光插画 FSRS 闪卡截图（2400×1543）。
images/learning-stats.webp: 跨模态学习统计、知识食谱与 24 小时学习生物钟截图（2400×1543）。
images/poster-verse.webp: Joka 山水竖笺高清金句海报（900×1200）。
images/poster-vermilion.webp: Joka 朱砂漆红高清金句海报（900×1200）。
images/poster-ticket.webp: Joka 文艺票根高清双语播客海报（900×1200）。
images/poster-forest.webp: Joka 墨绿书房高清金句海报（900×1200）。

[PROTOCOL]: Update this header on change, then check AGENTS.md
