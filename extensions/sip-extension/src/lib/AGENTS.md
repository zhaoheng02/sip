# extensions/sip-extension/src/lib/
> L2 | Parent: ../../AGENTS.md

xTools/: X（Twitter）增强。contacts.ts 纯逻辑通讯录与昵称 / 账号 / 备注 / 拼音检索；contactStore.ts 仅后台运行，串行落盘并用 pinyin-pro 生成检索串；dom.ts 读取登录账号、帖子与计数；viewCounts.ts 补显浏览量；momentum.ts 本机计算传播表现；mentionPicker.ts 发帖框 @ 选择器与经 X 粘贴处理插入；interactions.ts 在按钮翻转或回复框清空后才收录联系人。
toolbarPin.ts: 读取 Chrome 固定状态。仅首装打开指南。跳过后首次成功使用时排入一次提醒。
readingHighlights.ts: 选区和正文共用临时高亮。按节点映射当前句与语音词位，跟随滚动，切换播放器时清理。
pageUrl.ts: 朗读核对来源页时共用。忽略「跳到文字」片段和目录锚点，保留井号路由。
browserSpeech.ts: 被单词发音打断时停在当前句。可限定为系统离线音色。处理词位和指定起点。逐句选择 Web Speech 语言，控制语速、暂停、恢复和取消，处理自动播放受限。
cloudTts.ts: Azure 单语音色遇到其他语言的句子时换用预设音色。按服务生成单段请求，支持 Azure 区域端点和 SSML。校验音频与下载地址。清除错误正文。
edgeTts.ts: 微软在线语音的音色清单、请求头规则、离屏页面调度与 WebSocket 合成。断线重试一次。
edgeToken.ts: 微软在线语音的握手令牌，与桌面端 edge_tts.rs 同算法。
clipPlayer.ts: 播放一句合成音频。网页策略拦截音频元素时改用 Web Audio。
cloudTtsStore.ts: 在扩展源 IndexedDB 保存各服务配置。后台逐段核对版本。
voiceClient.ts: 未选过服务时优先已安装的本机模型。选定本机但未连接时只用离线音色。过滤未下载的旧模型。NeuTTS 安装后生效，桌面合成，浏览器调速。 为每次朗读固定服务和语速。读取模型偏好，按静音切分采样，维护字幕绝对时间并导出 SRT。
popupModel.ts: 判定缺失的核心快捷键，同一批缺失只提示一次，Sip 内自定义过的不算缺失。纯逻辑页面中/外文判定、方案 1 弹窗场景推导与人话文案映射。
voicePanel.ts: 选区无法朗读时说明原因。锚点变化不中断。连续跳句只合成停下的一句。控制跳句和跟随滚动。停止或换页时清理。 在来源页控制浏览器、本机与云端朗读和本机转写。独立扩展页读取用户选取的文件。
localMic.ts: 录音结束后交给本机识别，支持实时音量电平与原始 DOMException 回调。取消或切页时释放设备与音频节点。
micPermission.ts: Safari 指向网站和系统权限。统一检测浏览器与系统级麦克风权限状态，分类错误并给出侧栏授权弹窗、Chrome 设置或系统隐私页等就近修复动作。
selectionHint.ts: 划词操作条关闭时，新装用户首次拖选外文显示一次 Shift 与双击用法，可一键开启操作条。不抢焦点。
types.ts: 记录外文选区提示是否看过。独立保存 Pokka 音色。独立保存 NeuTTS 安装意图和音色。 声明朗读、笔记、加工按钮及默认操作条顺序。Chrome 默认开启双击单词翻译。两端新装关闭悬停译图和三连空格翻译。声明 ShortcutActionId 与 customShortcuts 偏好类型。声明 QuickPromptItem / QuickPromptsResponse 快捷提示词互通类型。声明字幕样式与时间。声明伴读排版和语音偏好。声明默认关闭的网页悬浮球和划词操作条、选区追问交接载荷、正文上下文和桥接响应。外部编号标识网页划线。
shortcuts.ts: 以 KeyboardEvent.code 为主的跨平台快捷键规范化、录制解析、实时修饰键回显、Chrome 命令字符串解析、冲突检测、匹配、格式化与手动选键工具（保护 macOS Option 死键与 IME 组合态）。
quickPrompts.ts: 与 Sip 桌面端一致的默认快捷提示词、清洗/分类/斜杠模糊检索/展开/离线合并与 local 存储订阅工具。
storage.ts: 右键操作可指定目标框架。旧版偏好视为已看过外文选区提示。声明右键开关的选中与更新接口。双击单词翻译保留主动关闭值。Chrome 忽略旧版悬停译图值。Safari 保留旧偏好。旧偏好缺少三空格翻译时沿用开启。向已打开的伴读界面广播偏好变更。串行合并浏览器本地设置。忽略旧版自动保存的悬浮球默认值并规范划词操作条模式。统一运行时消息发送。
sipBridge.ts: 握手和自动配对 4 秒超时。握手支持 scopedClipV1 才传已选范围。语音请求限回环地址，不跟随重定向。按旧值更新划线译文。配对和认证 Sip 回环服务，调用学习与剪藏接口。剪藏按文章编号打开。
domainRules.ts: 规范域名并匹配站点开关。
bilingualPage.ts: Shift 段落译文附加「记笔记」入口，按钮不写入译文。找出可译原文，优先翻译视口内段落。校验导航和原文变化后再写回译文。
clipMetadata.ts: 校验文章网址和首发标记。多篇同页时排除其他署名，回退标题经 siteAdapters 清洗。
bilingualExporter.ts: 可记录朗读来源节点。由站点适配器核对选区。优先站点适配器（X / 微信公众号 / 知乎）。标记正文范围。保留代码行。整页补全裸代码。MathML 优先保留 TeX 原式。双语朗读按段读取已有译文。提取原文供剪藏和伴读。打印与 EPUB 可保留双语。
siteAdapters/: [站点剪藏适配器](siteAdapters/AGENTS.md)。x.ts 核对帖子编号，提取两种布局的原文、图片、视频封面和连续回复。wechat.ts 方案 A 还原公众号小标题/引用卡片/无行号代码块/图注/视频封面；zhihu.ts 解开知乎直答注入链、去赞同数、保留公式与原图。
translationLayout.ts: 按网页可见换行拆分原文。批量翻译非空文字行，按原位置还原空行。
translationLine.ts: 注入保留换行的译文样式。按 DOM 文字坐标保存笔记快照。缺译保留原文并提供重试。
translationCache.ts: 按文本、语言、引擎和翻译偏好复用内存与 IndexedDB 结果。
standaloneTranslate.ts: 独立 Google 翻译客户端和响应解析。扩展运行时未接入。
inputTranslator.ts: 在可编辑字段识别三次空格。按输入语言请求翻译后替换文本。
cardControls.ts: 选区、译图与划线卡共用焦点、输入边线和明暗色值。
floatingCard.ts: 共用标题栏、图钉和关闭。拖动、按键和调整尺寸共用视口约束。
imageOverlay.ts: 复用按钮键盘焦点。悬停开关只控制按钮，关闭时不监听鼠标移动。右键译图独立可用。译图结果支持原位更新。保留图钉并隔离迟到回执。只在保存成功后确认。
selectionAnchor.ts: 整段与双语摘录共用前后文。自动触发上限为 600。显式加工与 Shift 沿用 8192 的摘录上限。用原文选区钩住重复引文。把同段译文选区还原为整段原文锚点。
inlineTtsPlayer.ts: 本机失败时只回退离线音色。同步原文高亮。选区卡内联朗读控制器。使用所选朗读服务。浏览器模式和本机模式的回退共用 browserSpeech，提供播放/暂停/进度/停止而不弹出悬浮窗。
selectionEngineChoice.ts: 支持 Bob 式多引擎并行勾选与持久化。对比避开本次引擎和实际来源。只有显式保存会改划词默认。
selectionMenu.ts: 字号与快捷提示词共用卡内菜单。约束高度，支持方向键、首尾跳转和焦点返回。
selectionNote.ts: 按原文语言显示保存提示。按选文位置保留本页草稿。首次提交原文、已有译文与笔记，重复保存前核对旧批注。
selectionAnswer.ts: 「记笔记」与短答共用选项栏。复用伴读流和快捷提示词。按选文与指令隔离短答。切换时停止旧请求。只复制 200 字内的正文。
selectionToolbar.ts: 可直接朗读选文，选区失效时提示重新选择。选文可直接写笔记。点击才执行翻译或加工。选择新原文时独立显示操作条。批注和复制不收起固定卡片。
selectionPopoverStyles.ts: 笔记原文与输入区分开滚动。定义自绘菜单与指令编辑区。对齐词头与标签。切换短答与译文布局。共用选区卡和操作条的明暗两套样式。
selectionPopover.ts: 固定后 Shift 原位换段并保留笔记模式。打开加工卡不翻译。搭配和记忆技巧互斥展开，按需查询。新选区保留固定卡片。新增 currentText() 供选区翻译快捷键做可逆收起判断。渲染可扩展的划词操作条（支持自定义划线/翻译/加工/AI 问答/搜 Sip/搜谷歌/复制）与一键划线轻胶囊（已划线/写点想法/撤销，输入框聚焦后不自动隐藏，点外部/按 Enter/Esc 关闭）。支持固定图钉原位复用、头部拖拽定位、防滚动穿透、iframe 失焦关闭、单行折叠原文、Bob 式多引擎勾选并行翻译与选用、卡片内联朗读与快速追问直达侧栏/抽屉。
selectionPopoverModel.ts: 提供朗读范围与回调。整段笔记携带译文和原文有效性检查。记录搭配、记忆技巧与追问的展开状态。统一选区查询、多引擎并行槽位、内联朗读状态、追问载荷回调和可用译文。记录固定、拖拽、原文展开、引擎菜单、追问草稿。计算卡片位置和稳定划线编号。
selectionPopoverView.ts: 选文底栏保留追问、改色与高亮保存。双语摘录可写整段笔记。字号直接选择。恢复焦点前挂载短答。双语摘录和查词共用移动手柄、图钉和关闭按钮。无蓝框暖白纸面卡片。原文默认单行可点击展开。提供显示服务名称的内联朗读条、多引擎并行对照堆叠卡片与复选引擎菜单，以及底部可展开的追问输入框。重绘保留焦点与滚动。
selectionSavedEdits.ts: 对比选择和手动改译都按已存值核对。批注独立写入，回执保留未提交的修改。
webHighlighter.ts: 仅在本页有划线时观察页面变动，开关未变时不重绘。复用批注与改译输入样式。恢复并定位网页原文划线。在批注卡校订译文。重排、滚动和换页时重算可见位置。
vocabHighlighter.ts: 生词本为空时不扫描也不观察页面，开关未变时不重扫。页面变动只扫描新增节点。在原文中匹配已存词形和短语，精确读取命中位置的语境，支持下划线（默认）/淡底/波浪强调即时换肤。
difficultAnnotator.ts: 按难度扫描原文并展示词汇提示。
companionStudy.ts: 按页面和有序引文组隔离追问。临时选文只留在会话。已存划线按编号回跳。
companionSessions.ts: 按网页地址保留导读、译文卡片、对话与草稿。追问时把带入的译文轮次作为历史上下文。请求和笔记写回各自来源。
companionPresentation.ts: 停止单词发音时不误停网页朗读。输入框按内容增高。聚焦时显示细边与阴影。提供素白极简+橙色主提交伴读样式（零特异性 `:where()` 重置、无左竖线、无重复 Logo、幽灵风格模型切换胶囊）、标题清洗、阅读向动态提示词、真实助理头像渲染、线性 SVG 图标，以及对齐 Sip 主端的 Word Atlas / 本机英文 TTS 单实例互斥发音。
companionVoice.ts: Safari 遇拒绝时保留草稿并显示权限指引。默认本机听写。Chrome 侧栏自动引导一次独立窗口授权并在允许后无缝开始录音，提供实时电平与就近修复按钮。显式选择浏览器模式后另行确认。兼容多行 textarea 回车发送与 Shift+Enter 换行，语音按钮紧挨发送键左侧，临时句仅预览，最终句只回填原草稿。
companionMarkdown.ts: 用 markdown-it 按顶层块渲染。拒绝 HTML 和非 HTTP(S) 链接。短代码结束后用 highlight.js 着色。
companionReading.ts: 伴读和字幕共用文楷加载器。共用排版控件。按需载入文楷。滑动期间就地预览。保留阅读位置并同步设置。
companionReadingStyles.ts: 统一侧栏和抽屉的 Markdown 层级、表格滚动与代码换行。设置页复用控件样式。
companionBrainUI.ts: 伴读窗注入来源页剪藏回调。伴读设置展示排版与全局指令。原位展开输入框并保留选区。侧栏和抽屉共用素白极简常驻 3 Tab（AI 助手 / 笔记 / 生词本）伴读界面。支持 AI 回答 Markdown 渲染、选文译文卡片与快速追问直达 AI 助手（发送后消费引用并智能滚底）、同步 Sip 本机 CLI 与云端模型、升级版 `/` 快捷提示词菜单（与 Sip 桌面端互通，支持实时模糊筛选、分类切换、Enter 发送/Tab 填入、内联新建与跳转管理页）、输入框 `@` 手动引用其他来源的记忆、顶栏用 Lucide Scissors 剪藏当前页、网页划线自动切笔记 Tab 并聚焦发布、所有笔记与划线支持二次确认直接删除并与网页标注联动同步、中文页随时查词与美/英单词发音。
companionWindow.ts: 识别 Safari 扩展协议。按来源窗口复用独立伴读窗。关闭后释放映射。
lazyCompanionDrawer.ts: 伴读抽屉的懒加载门面。首次打开才加载，并发只加载一次，失败后可重试。未加载时查询、关闭和划线推送为空操作。
companionDrawer.ts: 拖动边缘调宽。双击或回车换边。封闭影子树隔离听写和草稿。支持带选文引用打开并传递选文和定位回调。会话跨抽屉开关恢复并跟随当前地址。
clipReceipt.ts: YouTube 剪藏仅凭单集编号确认成功。ClipDocument 携带可选的正文范围、首发时间、videoUrl/cover 与 X 连续自回复。合并来源页的剪藏请求。回执按保存编号打开，失败在原页重试。
knowledgeSpotlight.ts: 在网页内检索 Sip 知识库并高亮关键词；Enter/单击在 Sip 客户端直达打开，⌘↵/Ctrl+↵ 打开原网页（无公网链接回退 Sip）。
sipMark.ts: 按显示尺寸生成橙底歪头猫。工具栏导出与网页入口共用。
floatingPill.ts: 显示阅读入口和快捷菜单。左键可直达网页工具设置。右键直接打开隐藏选项。与左键菜单共用隐藏逻辑，按本页、此站或所有网站请求隐藏。卸载时移除监听。剪藏交给来源页回执。
readability.ts: 估算阅读量，识别 PDF 与 arXiv 入口。
pdfBanner.ts: 在网页显示 PDF 导入入口，交给后台打开。
youtubeTimeline.ts: 依词级时间和停顿切短句。用二分查找切换字幕。按视频编号和时间对齐译轨。
videoPlayerMount.ts: 识别三站播放页。定位视频和全屏容器。控制栏重建时迁回同一枚按钮。
youtubeControls.ts: 在 YouTube、B 站和 Netflix 共用「🐱 双语」品牌胶囊与 Dark Glass 双页控制台（精学 / 样式），支持慢快倍速与 0.05× 微调、真实色点色板、超细滑块与实时预览，提供内嵌微岛的持久拖动手柄。
youtubeSubtitles.ts: 关闭字幕保留入口。切集和分 P 时清空旧轨道。维护持久 5 图标微岛（内嵌拖动手柄，不丢拖拽捕获）与状态感知退出胶囊，并与视频倍速双向同步；迟到译文就地更新以免重建原文节点。被动采集字幕轨、提供 HTML/转写面板/DOM 多层字幕兜底与字幕生词计数；本机结果优先于迟到的站点字幕。
videoCaptionFormats.ts: 保留词级时间和查词截图。解析 JSON3、XML、VTT、TTML 和 B 站字幕。提供轨道选择规则、括号平衡 JSON 提取、去时间戳与词元去重匹配。
videoSubtitleStyles.ts: B 站入口与清晰度、倍速共用文字中心线。定义「🐱 双语」品牌控制栏胶囊、5 图标极简微岛（180ms 悬停延迟、内嵌拖动手柄）、状态感知橙色退出胶囊、控制栏缺失时的浮动入口与三站字幕浮层样式。
captionMerger.ts: 合并相邻字幕碎片，从字幕词汇里挑选练习词。
videoTranscriptPanel.ts: 展示和筛选字幕，调用播放器定位并交给原位查词。
youtubeFallback.ts: 读取和兜底展开 YouTube 自渲染转写面板（兼容新版 PAmodern_transcript_view）。
bilibiliCaptions.ts: 可靠抓取 B 站字幕轨道，拦截旧版 player/v2?bvid 串台响应。
mediaProbe.ts: 识别小宇宙、TED、YouTube/B 站及通用网页直链音视频资源。
chatImages.ts: 提取正文图片并执行等比压缩与超长图重叠切分（1280×1600）。
tripleKey.ts: 可选单手三连击快捷键（默认关闭，默认 t/b/s/h 避开乔木剪藏 a/e/q/i），支持单键校验与自定义，排除输入框与 IME 组合态。
standalone/: runtimeRouter 合并并发状态查询，标明笔记保存在本机时的回执。Safari 为 OpenRouter 和 TokenDance 提供密钥入口。独立运行核心层（providers 支持 fetchedModels / oauth / llmClient 支持多协议拉取模型列表 / dict / localStore / markdownClip / cloudAsr 支持多配置增删并兼容旧版 / runtimeRouter 支持按场景路由），无 Sip 时按 OAuth → 主流 API → 折叠本机模型 → 显式授权免费翻译/离线词典/Markdown 剪藏优雅降级。

[PROTOCOL]: Update this header on change, then check AGENTS.md
