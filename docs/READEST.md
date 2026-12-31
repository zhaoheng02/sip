# Sip 全端阅读体验对照与验收

适用范围为 Sip 桌面版、手机版、平板版、命令行、MCP 和浏览器扩展。下文把本次代码、Sip 已有能力和建议分开。功能提交仍须统一集成。资料基线为 [Readest 用户手册](https://readest.com/docs/library) 和 [Readest 源码快照](https://github.com/readest/readest/tree/177434a4bea8cfb1a44d60f45faf32a109f1796c)。本次按 Sip 的原生交互独立实现。

## 找书与选版

**读者只需记住一个动作。** 在「发现好书」或「在线找书」提交书名。看见一本书就能下载。只有真的找到多个版本时，才显示版本选择。书库不同不要求读者先选站。

| 场景 | 本次代码 | 验收标准 |
| --- | --- | --- |
| 只知道中文译名 | 用本机别名、精选书号和简繁字表选词。古腾堡与 Fireside Folio 分别检索 | 输入「傲慢與偏見」找到原名。对已知原名不请求模型 |
| 书名没有收录 | 读者主动补搜一次。模型只接收关键词。用返回的原名补查 | 失败保留原结果。换词或退出后，迟到的回执不得改写新列表 |
| 一书多版 | 两端用相同的作品与镜像判据。文件保留来源和格式 | 同书号镜像折叠。古腾堡已知有声书图标的结果不列入 EPUB。图标变更需复核。原著、剧本、卷次和已知不同语种各自成行。不同书号仍可选 |
| 重读 | 按书号或来源与文件定位本机副本。优先已下载的版本 | 再次搜索可打开本机书。删除副本后恢复下载。换版本不迁移原有批注 |
| 一家书库离线 | 单独标明失败来源。已成功的列表保留 | 只重试出错的目录。下载失败不自动改下另一个文件 |
| 增减书库 | 用户在原管理入口添加，已保存项不再推荐。移除默认的 Fireside 后记住选择 | 重新启动不复活已删除的源。书库移除不删除入架书 |
| 在书架精确找书 | 原搜索框支持 `作者:刘慈欣 书名:=三体` 和 `author:"Jane Austen"` | 在本机组合匹配。普通关键词仍照旧。含冒号的普通书名不触发已知字段 |
| 工具调用 | CLI 的 `--source public` 和 MCP 的 `book_source=public` 返回作品与版本编号 | 仅访问古腾堡及已启用的匿名 Fireside。下载指定来源与编号。保留原有单源调用 |

**目录有不同能力。** 参见[接入指南](BOOK-PLUGINS.md)。Wikisource 的推荐源是英文站。Unglue.it 采用 EPUB 子目录，只筛当前页。移动端可继续翻页并归并结果。桌面端当前只查首批。没有把 ManyBooks 的受限地址和重复古腾堡书目的 MyBookPDF 列入快捷添加。Standard Ebooks 直连沿用官方认证。Sip 始终使用自己的身份。Fireside 返回的精排版标出来源。

**作品和文件分开判断。** 折叠作品只影响展示。书名、作者、语言一致才把不同文件放在同一行。古腾堡未附语种时先查精选记录，再对无语言后缀的拉丁字母开头题名推断英文。此推断存在误判。匿名作者和缺作者的独立记录不靠题名归并。不同账号的同址文件各自保留。用户选择具体版本后才下载。不要用作品名覆盖另一个文件的标注或进度。

**实现入口。** 桌面端由 `DiscoverBooksPanel` 发起并行请求，`bookEditions` 聚合，`BookEditionResults` 决定下载或续读。原生层 `book_plugins` 访问目录和本机书号映射，`public_opds` 为工具提供受限的公共来源。移动端由 `onlineBooks`、`opdsSearch`、`opdsEditions` 和 `sip-pocket/src/opds.rs` 分担展示、翻页、分组与导入。两仓均有 `publicBooks.ts` 和 `bookFields.ts`，变更时用相同样本验证。

## 从手册到 Sip 的取舍

表中的后续列是设计和验收建议，未列为本次交付。优先顺序按读者遇到问题的频率和错误代价排列。每一项复用原入口。需要联网、上传、授权或改写文件的操作由用户发起。

| Readest 场景 | Sip 可复用的入口 | 建议和失败时的行为 |
| --- | --- | --- |
| [开始阅读](https://readest.com/docs/getting-started) | 桌面拖放与移动分享导入 | 导入前识别格式和可读性。成功后定位书。重复导入回原进度，部分失败只补失败项 |
| [书库与全文检索](https://readest.com/docs/library) | 书架搜索、全局搜索、现有筛选和续读卡片 | 保持书名检索即时响应。全文检索按需启动，分批显示命中原句。云端缺书报告跳过数。返回后保留检索词与滚动位置 |
| [书架组织](https://readest.com/docs/library) | 分组、阅读状态、书架菜单 | 允许把现有筛选保存为动态书架。保存前显示数量。组内手工顺序不跨组。空分组、删组都不改文件 |
| [阅读、划线与笔记](https://readest.com/docs/reading) | 目录、划线、PDF 批注、摘录和笔记导出 | 脚注就近查看。章节搜索、引用、卡片共用原句定位。重排和原页来回后保留起点。不同章节的重复句必须回到正确一处 |
| [并排对读](https://readest.com/docs/parallel-read) | 桌面多书对照、平板分栏、手机选文卡 | 先用一段原文作锚点。宽屏并排，窄屏切换。同版可联动，不同译本允许解锁。关掉副栏不改主书位置 |
| [排版与显示](https://readest.com/docs/customization) | 现有排版面板、主题预览 | 区分全局默认和单书调整。测试中文标点、竖排、漫画跨页、深色 PDF 和大字号。改变字号后定位同一句。电子墨水和快速逐词阅读按设备需求评估 |
| [朗读与有声书](https://readest.com/docs/read-aloud) | 系统语音、M5、浮动播放器和听读接续 | 沿用句子高亮。试听不写进度。语种切换尊重当前音色偏好。离线语音和有声书配对按章节校验，失配时允许单独听 |
| [查词与翻译](https://readest.com/docs/translate) | 选文、随包词典、双语、术语、词卡和 Anki | 先给本机释义。需要语境时只送选句。按章限制提示密度，生词重复出现时复用释义。重译不覆盖手改和批注 |
| [同步和备份](https://readest.com/docs/sync) | WebDAV、私人目录、书页与摘录授权 | 按书号、版本、原句核实接续。缺原件时先补单册。分开同步文件、位置、书架和登录信息。离线冲突保留两份。移除本机副本与删除远端分开 |
| [外接阅读器](https://readest.com/docs/crosspoint) | 现有传书和进度交换 | 先验证设备支持的格式与授权。仅传选中书。设备解绑后停止交换。没有设备和兼容性验证前不宣称支持 CrossPoint 或 KOReader 同步 |
| [高级设置](https://readest.com/docs/advanced) | 快捷键、外观、缓存和隐私设置 | 常用操作保留系统手势与按键。硬件翻页、校正规则和应用锁按平台提供。清缓存时区分可重建封面和个人标注 |
| [问题排查](https://readest.com/docs/troubleshooting) | 失败书库的提示、设置、诊断工具 | 区分登录失效、网络中断、目录无检索接口和版本缺失。重试限于失败项。导出诊断隐藏搜索词、书名、凭据和带参数的地址 |

## 源码里最值得保留的约束

1. [目录管理](https://github.com/readest/readest/blob/177434a4bea8cfb1a44d60f45faf32a109f1796c/apps/readest-app/src/app/opds/components/CatalogManager.tsx) 将已添加项排除在推荐之外。Sip 直接在现有弹窗和手机加号里做这件事。登录与自建源保留手动入口。
2. [已有书匹配](https://github.com/readest/readest/blob/177434a4bea8cfb1a44d60f45faf32a109f1796c/apps/readest-app/src/app/opds/utils/findExistingBook.ts) 的题名匹配对同名译本存在歧义。[来源映射](https://github.com/readest/readest/blob/177434a4bea8cfb1a44d60f45faf32a109f1796c/apps/readest-app/src/services/opds/sourceMap.ts) 更适合回答某一版能否打开。Sip 把两种判断分开，避免误用批注。
3. [下载队列](https://github.com/readest/readest/blob/177434a4bea8cfb1a44d60f45faf32a109f1796c/apps/readest-app/src/services/opds/autoDownload.ts) 把取消、重试和去重做在来源内部。Sip 保留手动下载。目录支持更多格式时先检查解析能力，再决定展示哪些文件。
4. [全文检索调度](https://github.com/readest/readest/blob/177434a4bea8cfb1a44d60f45faf32a109f1796c/apps/readest-app/src/services/librarySearchService.ts) 和[索引](https://github.com/readest/readest/blob/177434a4bea8cfb1a44d60f45faf32a109f1796c/apps/readest-app/src/services/librarySearchIndex.ts) 分离。Sip 可复用 SQLite 检索，归一化后仍需保留原文偏移。检索历史按书架和正文分开，清空时拒绝旧请求回填。
5. [筛选求值](https://github.com/readest/readest/blob/177434a4bea8cfb1a44d60f45faf32a109f1796c/apps/readest-app/src/services/bookshelves/evaluate.ts)、[组内顺序](https://github.com/readest/readest/blob/177434a4bea8cfb1a44d60f45faf32a109f1796c/apps/readest-app/src/services/bookshelves/ordering.ts) 和[桌面小组件快照](https://github.com/readest/readest/blob/177434a4bea8cfb1a44d60f45faf32a109f1796c/apps/readest-app/src/services/widget/bookshelfWidget.ts) 各有边界。Sip 若做小组件，先复用续读排序，隐私封面也要同步隐藏。
6. [双栏状态](https://github.com/readest/readest/blob/177434a4bea8cfb1a44d60f45faf32a109f1796c/apps/readest-app/src/store/parallelViewStore.ts)、[词义提示规划](https://github.com/readest/readest/blob/177434a4bea8cfb1a44d60f45faf32a109f1796c/apps/readest-app/src/services/wordlens/planner.ts) 和[朗读文件枚举](https://github.com/readest/readest/blob/177434a4bea8cfb1a44d60f45faf32a109f1796c/apps/readest-app/src/services/tts/libraryAudio.ts) 提示一个共同边界。预览、预取和打开副栏不应更新主书已读位置。
7. [OPDS 同步适配器](https://github.com/readest/readest/blob/177434a4bea8cfb1a44d60f45faf32a109f1796c/apps/readest-app/src/services/sync/adapters/opdsCatalog.ts) 单独标记机密字段。Sip 此次不自动同步书库或凭据。未来先做匿名来源，再验证撤销、改密、锁定设备与离线合并。

## 集成后按设备验收

- macOS、Windows、Linux 各用真实窗口检查输入法组合、回车提交、窄窗换行、键盘返回、断网重试和重新打开本机版本。四语切换检查新文案。
- iPhone 和 Android 手机检查单手选版、取消、回到上一页、慢网翻页和离线重开。iPad 分屏检查缩放、旋转及列表位置。大字号时优先保留书名和下载动作。
- CLI 和 MCP 分别查「傲慢与偏见」，比较两端版本编号。停用 Fireside 后只应返回古腾堡。匿名目录不得获得其他目录的认证信息。
- Chrome 和 Safari 当前复用网页划线、查词、双语和剪藏，不增加独立书城。若增加从选文找书的动作，先把选文填入发现页，由读者确认后提交。此次没有修改扩展代码。
- 用独立测试资料验证已授权的模型和会员目录。核对取消、超时、撤权和旧设备升级。测试数据不得写回个人书架。

下一批先解决跨书全文命中回跳、保存筛选和单书排版恢复。跨译本联动与有声书章节匹配需要独立样本。目录自动下载、凭据同步和额外设备协议须分别验证数据权限与撤销路径。
