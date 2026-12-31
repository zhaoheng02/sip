# extensions/sip-extension/
> L2 | Parent: ../AGENTS.md

README.md: 说明免密钥朗读、Azure Speech、双端扩展的构建和安装，说明悬浮球的开启和恢复、听写权限、按键、剪藏与跨书库复习。
package.json: 固定 markdown-it、highlight.js 与 pinyin-pro。声明扩展版本、Safari 构建修订号以及 Chrome、Safari 和 Node 测试入口。
package-lock.json: 锁定 npm ci 的依赖版本和完整性摘要。
tsconfig.json: 继承 WXT 类型，允许运行时导入 TypeScript 测试依赖。
wxt.config.ts: 正式构建压缩脚本。Chrome 声明 scripting 以注入伴读抽屉分包。Chrome 工具栏右键标题指向 Sip 商店页。为 Safari 后台和内容脚本写入 UTF-8 BOM。允许网页抽屉加载随包的文楷。按浏览器声明权限和命令。只在 Chrome 声明侧边栏。X 页面可加载浏览量钩子。
src/entrypoints/: [浏览器入口](src/entrypoints/AGENTS.md)。连接网页、工具栏、原生侧边栏和后台。
src/lib/: [扩展业务模块](src/lib/AGENTS.md)。负责正文、学习交互和本机桥接。
public/about/: 随包分发与 Sip 桌面端一致的公众号与赞赏二维码（供关于页双卡片展示）。
public/wenkai.woff2: 伴读按需加载桌面同款霞鹜文楷。
public/wenkai-OFL.txt: 声明文楷版权与再分发许可。
public/reading-licenses.txt: 随包分发 Markdown 渲染与语法高亮依赖许可。
public/icon/: 为浏览器提供 16 到 128 像素的橙底歪头猫。
scripts/icons.mjs: 从 src/lib/sipMark.ts 导出图标并同步 Safari 引导图。只在更新图标时需要 librsvg。
public/yt-hook.js: 从网页播放器向隔离内容脚本转发字幕数据。
public/x-hook.js: 只读解析 X 自己的接口响应，向隔离内容脚本转发帖子浏览量，可暂停，不发额外请求。
public/x-tools-licenses.txt: pinyin-pro、x-views 与乔木 X 助手的 MIT 许可。
scripts/check-manifest.mjs: 核对 Chrome 商店主页。校验 Safari 脚本编码标记。检查设置页与独立伴读窗入口。核对 X 增强内容脚本与浏览量钩子。核对固定指南仅随 Chrome 打包。核对浏览器和 Safari 宿主的 manifest、工具栏倍率和 PNG 实际尺寸。
scripts/package-chrome.mjs: 按固定顺序和时间戳打包 Chrome ZIP。
scripts/package-safari.sh: 在支持的系统与 SDK 上验证内嵌脚本的原生消息回执。按版本和构建修订号生成宿主与扩展的统一构建号。核对桌面图标、引导图与 Safari 宿主。比对 WXT 产物与内嵌资源。显式选项启用公证或安装。
scripts/build-chrome-fast.mjs: manifest 与 WXT 一致声明 all_frames 子框架注入。同步 Chrome 商店主页。另行输出伴读抽屉分包。基于 esbuild 的 Chrome MV3 增量快构器（热重构 ~12ms，含 X 增强内容脚本），支持 --watch / --if-stale / --check。
scripts/cdp-client.mjs: 零依赖 CDP WebSocket 客户端（Node 24 原生 WebSocket），供开发守护进程与控制 CLI 共用。
scripts/chrome-dev.mjs: 常驻隔离 Chromium + 内置 Mock Sip 桥接/夹具服务 + 增量热重载守护进程。
scripts/chrome-ctl.mjs: 零冷启直连常驻 Chromium 的控制 CLI（status / reload / open / eval / screenshot / stop）。
scripts/workbench.mjs: 启动 Vite HMR UI 工作台（默认 5179 端口），直接挂载真实 UI 模块实现 ~50ms 热更新。
scripts/run-e2e.mjs: 自动定位 Playwright Python、按需增量快构并调度 run-e2e.py（支持 --unit 并行单测）。
scripts/run-e2e.py: 多进程并行运行 14 项隔离 Chromium E2E（含浏览器和云端朗读），默认仅失败截屏，支持 --changed / --only / --evidence。
workbench/: 悬浮球直达设置预览。UI HMR 热更新工作台（mockRuntime.ts、index.html、main.ts、popup.html、options.html），不进入扩展产物。
tests/e2e_harness.py: failure-only 按需截屏补丁与动态代理 Chromium 复用池（PooledBrowser）。
tests/shortcuts.node.ts: 验证 macOS/Windows 自定义快捷键录制解析（含 Option 死键保护）、匹配、冲突检测、格式化、规范化与恢复默认判定。
tests/quickPrompts.node.ts: 验证快捷提示词清洗、斜杠模糊匹配展开、离线合并及伴读 `/` 菜单检索/填入/发送/内联新建。
tests/selectionPopover.node.ts: 验证短答上限、折叠和字号。毫秒级选区卡几何定位、稳定划线 ID、对比回退与精简模板单测。
tests/companionStreaming.node.ts: 验证自适应 CJK 流式节奏器、滚动跟随防误脱、Markdown 实时补全、五协议思考增量与零闪烁块级补丁。
tests/companionMarkdown.node.ts: 验证 Markdown 转义、链接、表格、思考标签与代码着色。
tests/companion_stream_e2e.py: 验证输入框伸缩、草稿、字体加载、排版同步和窄栏长文。真实 Chromium 侧栏验证流式思考折叠、实时光标、中途停止/继续、TTFT 耗时与回到底部胶囊。
src/lib/companionStreaming.ts: 流式文本平滑节奏器与智能滚动跟随控制器（迁移自桌面端 streamingReveal / scrollFollowIntent）。
scripts/sip-ext-app.entitlements: Safari 宿主签名权限。
scripts/sip-ext-appex.entitlements: Safari 扩展签名权限。
safari-app/: [原生宿主](safari-app/AGENTS.md)。 Safari 宿主和扩展的 Xcode 工程。扩展按相对路径读取 WXT 产物。
tests/study_e2e.py: 使用隔离的桌面进程与回环模型夹具，实测原句讲解、对读、临时选文、后台唤醒和原句定位。
tests/voice.node.ts: 检查模型折叠和旧选择。核对 NeuTTS 可用时仍保留旧模型。 核对采样端序、分段、回环地址与下载权限。
tests/edgeTts.node.ts: 核对微软在线语音的令牌、音色清单、SSML 与语速。
tests/edge_tts_e2e.py: 用本机 TLS 服务代替微软，验证无桌面端时的选音色、试听、整页朗读、断线重试和严格策略网页。
tests/browser_tts_e2e.py: 在 Chromium 内容脚本中模拟浏览器语音，验证未配对朗读、手势重试、双语、拖选、跨段高亮、跟随滚动与跳句。
tests/browserSpeech.node.ts: 验证单词打断后续读、离线音色、语言判断、服务选择和同页地址。
tests/cloudTts.node.ts: 验证 HD 与跨语言音色。验证 Azure SSML 和各服务的鉴权、请求、音频与错误边界。
tests/cloud_tts_e2e.py: 用回环接口验证朗读高亮、试听、后台唤醒、正文、双语、选文和密钥隔离。
tests/local_voice_e2e.py: 通过模拟任务验证无字幕启动、失败重试、取消和时间轴回填。
tests/translationLayout.node.ts: 验证推文空行、网页换行、分批还原、缺译重试和笔记快照。
tests/bridgeStatus.node.ts: 验证并发状态查询只握手一次、失效后的迟到结果不进缓存和握手超时提示。
tests/lazyCompanionDrawer.node.ts: 验证抽屉未打开前不加载分包、并发只加载一次和失败重试。
tests/core.node.ts: 核对双击单词翻译默认开启、悬停译图、三空格翻译与外文提示的新装与升级默认，以及外文选区判定。覆盖新装和升级的悬浮球偏好、连接码、翻译、字幕、划词和域名规则。
tests/clip-benchmark/: [网页快照与剪藏回放](tests/clip-benchmark/AGENTS.md)。独立安装评测依赖。
tests/siteAdapters.node.ts: 验证 X 两种帖子结构、元数据来源和连续回复。核对文章排版和外链清理。
tests/passage.node.ts: 核对署名、正文、公式去重和整页裸代码。验证重复引文定位、路径大小写、保留原文链接和正文清理。
tests/companion_voice_e2e.py: 使用临时 Chromium、模拟识别服务和问答流式端口。核对选区替换、取消、切页、权限与手动提问。
tests/companionWindow.node.ts: 验证窗口绑定、重复打开、麦克风引导、模型与抽屉回退。
tests/safari_background_macos.m: WKWebExtension 在临时副本启动后台。用独立扩展页核对设置回执和六项右键菜单。
tests/floating_cards_e2e.py: 核对悬停译图偏好与右键入口。Chromium 和 WebKit 在合成网页中验证译图、划词与双语摘录的移动和固定。
tests/safari_companion_e2e.py: WebKit 加载 Safari 产物。核对 B 站入口与原生文字中心线。检查 X 帖子的剪藏内容。模拟标签切换。验证六种宽度、方向键、按键符号、剪藏来源和按页草稿。
tests/companion.node.ts: 核对记忆快捷操作和手动引用。验证抽屉换边时保留草稿。驱动侧栏和伴读按钮。验证对读与单句上下文隔离。核对抽屉的封闭影子树。验证跨页草稿、迟到应答、重试和笔记回链。
tests/youtubeTimeline.node.ts: 验证分屏、词级时间、译轨、单集链接和剪藏回执。
tests/popupModel.node.ts: 核对快捷键缺失判定与只提示一次。
tests/popup_startup_e2e.py: 在隔离 Chromium 测量弹窗首屏绘制和按钮就绪。验证慢连接时立即翻译和本机朗读入口。
tests/player_alignment.py: 两端共用 B 站普通和全屏控制栏。对比三枚按钮的中心坐标。
tests/xTools.node.ts: 验证 X 账号规范化、昵称 / 账号 / 备注 / 拼音检索、互动去重与删除后不再收录、置顶排序、计数格式、传播速度与同龄对比，以及钩子只读和暂停。
tests/x_tools_e2e.py: 拦截 x.com 请求加载本地夹具，实测浏览量两路补显、点赞收录、@ 按钮与 @@ 拼音插入、传播表现详情、开关即时生效和设置页通讯录。
tests/youtube_e2e.py: 验证 B 站普通及全屏入口对齐。验证 B 站与 Netflix 控制栏重建、关停后恢复和切集。Chromium 模拟播放器与回环服务，核对切页、拖动、字号、保存和重试。
tests/clipReceipt.node.ts: 验证朗读的来源框架、右键菜单分组、来源与开关联动。验证新旧握手与连接失败。验证并发剪藏、原页重试和按已有编号打开。
tests/companionShortcut.node.ts: 验证侧栏在命令回调内接收标签。覆盖 Safari 抽屉和失效标签。
tests/toolbar_pin_e2e.py: 在隔离 Chromium 验证商店主页、侧栏路径、拼图、跳过、固定、试读与重载。
tests/toolbarPin.node.ts: 覆盖升级、已固定、查询失败、提醒条件和 Safari 隔离。
tests/icons_e2e.py: 从 Chromium 的扩展详情和弹窗检查图源。验证首屏操作、偏好折叠、默认隐藏、设置跳转、右键直达、三种隐藏范围、站点恢复和写入失败重试。覆盖五档缩放、图标拖动、焦点和小窗边界。
tests/command_shortcuts_macos.py: 只向临时 Chromium 发送原生组合键 ⌥⇧B 和 ⌥⇧S。核对伴读侧栏、原页回退与剪藏回执。
tests/selection_answer_e2e.py: 检查中外文保存提示、记笔记入口、选文底栏、固定换段、草稿隔离、笔记增改和冲突。以受控事件流核对短答、复制、取消与模板。验证 Shift、字号和词典按需展开。
tests/selection_keyboard_e2e.py: 核对子框架内整页翻译、双击查词和顶层状态应答。核对首次选中外文的一次性提示、开启操作条和 Shift 让位。右键操作条与搜索不改拖选偏好。整段笔记位于复制和保存之间。核对双击查词、拖选和禁用站点。核对移动、固定、关闭的顺序。用窄窗核验选文键盘焦点、批注草稿与滚动。
tests/selection_recovery_e2e.py: 提供翻译夹具。验证翻译断网和重连、补译、过期写入和窄窗草稿。
tests/selectionEngine.node.ts: 验证对比来源、选用译文、异步偏好写入与恢复。
tests/selection_engine_e2e.py: 展开翻译设置。验证换译不重查、不改默认，并覆盖设置恢复和写入失败。
tests/desktop_e2e.py: 回放 22 页并记录点击到回执的时间。验证扩展向桌面交付已选正文。MV3 轻按 Shift 后勾选双引擎、切换和手改译文。Rust 复核保存和改译后的同一划线与阅读位置。
tests/reading_e2e.py: 提供 /frame 顶层中文页内嵌 /article 的框架夹具。核对译图开关持久化与右键消息。轻按 Shift 不译段落，按住才译。隔离 Chromium 运行真实 MV3。样文显式开启悬浮球。复核划线批注和译文摘录。

[PROTOCOL]: Update this header on change, then check AGENTS.md
