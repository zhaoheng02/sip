# scripts/
> L2 | Parent: ../AGENTS.md

test-neutts.py - 用合成归档核验运行库位置和离线包边界。
neutts.py: 固定官方版本和摘要，生成授权包并为桌面提取原生库。
sync-sip-sync-core.sh: 按显式路径复制协议源码。核对两仓清单与 Rust 文件。

sip_work.py - 分层队列与进程锁：`check` 无锁直通，`quick`/`fast`/`retry`/`cargo` 走独立多槽局部池（默认按核数 2–4 槽）并在重锁忙时自适应限流，`full`/打包/安装独占 `build.lock` 并写入 `fg-want` 通知后台 `sip-ci` 让路。支持 `status` 查看持锁/槽位/后台 CI 状态，隔离测试目录，打包与安装前检查 Git 主干。
test-sip-work.py - 临时 Git 仓库和命令替身核对无锁 `check`、分层多槽解耦、自适应限流、`fg-want` 抢占标记、`status`、fast 门禁、默认与覆盖并发度、选测和过期构建拦截。
new-worktree.sh - 从最新 origin/main 创建独立 worktree，并用 APFS cp -cR 写时复制克隆 .nsh、target 与 hackerbooks.bin 避免冷编译。
verify-gutenberg.py: 用官方 RDF 归档检查五百个书号、标题、语种、许可标记和 EPUB 元数据。
pack-book-search.py: 校验 Unicode 17.0 Unihan.zip 并重建简繁拼音表。
perf-baseline.sh: 用合成数据复核查询计划，按需写入基准报告。
prepare.sh: 构建前对齐 NSH 依赖。核验内嵌 SubCast 与压缩词典资产，缺少书目时生成示例。核验资产清单和可重建的示例。
assets-manifest.py: 生成与核对资源摘要。`--verify` 默认严格匹配正式快照。仅源码准备允许 `--allow-sample`。
sample-books.json: 仅提供六条书目与统计值。不含书评与封面。
dev.sh: 构建前对齐 NSH 依赖。使用指定 Rust 工具链运行本地应用。
macos_m5.py: 为 Apple Silicon 本机安装编译五音色。核对仓库包、旧版定稿包与运行时摘要。
test-macos-m5.py: 离线核对五音色包成员、帧数、摘要和编译输入。检查拒绝损坏的包。
sip_m5.mm: 模型内部按发音文本切段。独立进程核对权重，从标准输入读取正文，返回 WAV。
M5Install.inc: 固定 0718f4d8 文件清单。安装时断点续传、自动换源并逐文件核对。
M5Model.inc: 按语种选择标记。截断后只重试一次。与移动版共用分词、音色提示和三张推理图。
M5-NOTICE.txt: ONNX Runtime 与 M5 模型许可，随本机五音色安装包放入 Resources。
install-local.sh: 编译与安装独占队列。退出前复验主干。默认关闭 Fat LTO（CARGO_PROFILE_RUNNER_LTO=off, CODEGEN_UNITS=16）并开启 SIP_SAFARI_CACHE=1 复用未签名 Safari 扩展缓存；--release-lto 恢复完整 LTO，--force-native 强制重编 runner 与 Safari 扩展。原生代码指纹未变且无 `--force-native` / `--verify-symbol` 时复用已有 runner。SIP_M5_KIT 指向 assets/m5 时编入五音色。与发布共用 macOS 工具链。--check-only 在签名检查后停止。保留现用应用和扩展。构建前对齐 NSH 依赖。打包后核对两个目录中最新 runner 的摘要和 `--verify-symbol`。嵌入 CLI 启动器后调用 macos_sign.py。默认临时签名，可用 SIP_LOCAL_SIGN_IDENTITY 沿用原签名身份。安装前后复验签名、麦克风权限和程序摘要。刷新 `~/.local/bin/sip` 与启动服务。
agent-startup-probe.rs: Windows CI 使用隔离程序记录助手是否被启动。只记动作类别和控制台状态。
check-mcp.py: 从应用清单核对 MCP 初始化返回的版本。用隔离资料目录验证 480 次本机 MCP POST。覆盖长短连接、分段、分块、读写令牌和未鉴权请求。
prepare-linux-appimage.sh: AppImage 封装前补入 NeuTTS 库与许可。 核对固定打包工具与运行时的公开摘要。为 NSH 提供工具包装器。
verify-linux-appimage.py: 启动最终 AppImage。核对实际程序、清单、TSX 包与两项本机握手。等程序和启动器依次退出。
check-build-cache.py: Windows 与 Linux 按目标版本隔离原生程序。seed 用 sip-native 的 Cargo.lock 初始化 NSH 两套工作区。已有同版锁保持不变。从原生源码、配置和工具链计算缓存键。对比 NSH 构建记录与程序摘要。记录 Cargo 库复用量。
check-video-pair.py: 运行 `python3 scripts/check-video-pair.py A.mp4 B.mp4`。用 FFmpeg 核对时钟与音频。列出低变化区间供复看。固定配音重绘时加 `--locked`。
test-video-pair.py: 用合成片检验时基换算、缺声与变调。验证静帧只产生复看建议。
ci_dispatch.py: 从主干 Git 树确定下个补丁。记录两端任务编号。初次查询缺字段时只重读原编号。只取消过时的自动候选。
ci_runner.py: 更新时等待旧服务退出并复核登录服务。默认对主干推送做静默防抖与前台空闲门控（`waiting_idle`），前台重构建请求到达时自动抢占让路（`deferred`）并在空闲后自动恢复，降低调度优先级（`Nice: 10`）。客户端只接收所有者的主干回执。临时读取失败按原编号重试。隔离测试与打包副本。备包与人工公开互斥。
ci_candidate.py: 备包前测试跨章朗读和跳转失败。主干回归覆盖排队与安装拦截。后台备包与签名持 `build.lock` 时标记 `background=True` 以便前台抢占。回归与 Mac 备包结束后让出构建锁。恢复签名前重新排队并核对主干。预传只占候选锁。构建前对齐 NSH 依赖。同一提交并行测试和打包。NSH 同时运行四个测试文件。仅允许测试目录的本机助手。按四语离线说明生成候选。通过验收后才委托 release.sh 预传。
ci_verify.py: 先发 Mac 时限定双架构清单。缺少位码时用同一更新器的原生对象链接校验工具。核对上版 Windows ZIP 与更新源。对照完整包检查差分还原的文件。核验三端任务、版本、架构、签名、公证和文件清单。复验签名缓存与已分发基准。
verify-update.rs: Windows ZIP 和 Mac 归档用客户端实际依赖选择并还原差分。ci_verify.py 比对完整签名归档。
ci_draft.py: 核对空草稿、Mac 差分和版本提交。记录私有草稿编号与摘要。只刷新自有的同版草稿。明确发版后同时写入版本标签和提交。核对后登记正式草稿。
test-ci-dispatch.py: 覆盖延迟填充的任务标题、派发身份、提交变化、版本递增、跳过和取消范围。
test-ci-runner.py: 验证旧服务卸载与新服务注册。验证静默防抖、前台活跃与冷却延迟、重试跳过等待、前台重构建抢占让路与 `deferred` 自动恢复。模拟网络失败、主干与压缩回执。验证来源、过时任务、复验、互斥与中断保护。
test-ci-candidate.py: 双架构差分验收不能代替三端验收。限定缺位码时的重试范围。验证云端等待让锁、恢复排队和过期阻断。验证 Windows 基准、更新条目、公钥和还原文件。验证测试工具目录隔离、全量回归并发数、测试与打包并行、失败隔离、四语文案与候选一致。
test-ci-draft.py: 拒绝接手有附件的候选。验证修改目标提交时保留版本标签。模拟预传、同版刷新、拒绝手工改动和最终清单上传顺序。全程离线。
macos_cli.py: 核验签名后的宿主和启动器架构。通过软链接测试版本、错误码、独立书库、MCP 工具去重、连续请求与解码。
macos_safari.py: 隔离构建 Safari 扩展。校验双架构、宿主、版本与网页清单。开启 SIP_SAFARI_CACHE=1 时按源码/图标/Xcode 版本指纹缓存未签名 .appex（正式发布不启用）。
macos_sign.py: Apple Silicon 随包签入 NeuTTS 运行库。 新构建签名后运行原生 CLI 验收。缓存只验签。为 Sip 助理语音输入和跟读写入四语用途说明。先签 Safari 扩展和 CLI，再签主程序。复验音频输入权限仅归主程序。
release-macos.sh: 核对 NSH CLI 与原生库的精确版本。为本机安装和发布选用同版 Cargo 与 LLVM。用 rustc 独立编译 CLI 启动器。release.sh 在签名后按架构并行公证与制镜。任一步失败即停止该架构并清理失败镜像。等待全部架构通过后移交文件。
release_api.py: 统一包名和只读查询。核对 AppImage 线上大小与校验原文。并发核对线上文件大小及清单、签名原文。
desktop_release.py: 自动候选缺失原回执时禁止另行派发。统一三个平台的版本数据。本机与云端按同次 Linux 验收采集压缩包与独立 AppImage。本机以 GitHub 摘要复核原始 ZIP。按提交、版本和构建号派发并复用 CI 任务。Windows 检查时只临时下载。成功后复核任务次数和产物编号。仅将核验后的安装包与校验文件送入发布目录。
release_transfer.py: 按主干、版本、草稿和摘要选择 Intel 镜像。预传按草稿编号写入。只按旧摘要移除自有附件。云端复验并复制安装包、校验文件和镜像别名。本机先传镜像和大文件。按本地记录核对草稿和续传。仅本机公开。
test-agent-shutdown.py: 验证外部 PATH 的程序不可见。收到模拟程序的 ACP 初始化回执才释放真实 App。核对退出顺序、工作目录和进程清理。失败保留模拟轨迹。
test-release-transfer.py: 拒绝来源、草稿和摘要不符的 Intel 镜像。模拟草稿上传。验证 AppImage 云端复验、上传顺序与旧草稿续传。覆盖远端半成品、目标变化、续传拒绝和清单顺序。
test-appimage-release.py: 模拟 AppImage 候选、摘要、作业运行次数及线上响应。覆盖缓存损坏、链接替换与临时目录隔离。
test-desktop-release.py: 拒绝错误的内置 Safari 标识或版本。核对候选版本写入前后的原生缓存键。核对 LLVM 缺失与已有动态库目录。核对 NSH 冷启动、混版锁修复和同版缓存复用。用 Bash 和模拟工具验证归档、公证、制镜与签名失败后停止移交。用微型 ZIP 和 tar.gz 验证候选包。用 NSBundle 逐语言读麦克风说明。拒绝 CLI 误签权限。覆盖临时包隔离、原生缓存损坏、公证失败、源码漂移、失败中断、缓存续跑与版本不符。
test-sync-release.py: 验证官网清单、双语下载和 OTA 构建号。检查 Homebrew 两种架构和工作流范围。检查仓库 README 只含一组 AppImage 标记。覆盖完整版、热更新、缺件与中英文 AppImage 校验。测试清单原文、线上大小、完整包、热更新、查询重试、分批上传、超时和新版本抢先发布。
sync-release.py: 从 release.json 验证版本标签。核对双语直达下载。--with-cask 同步 Sip 的 Homebrew 配方，复验双架构校验值。从完整正式版读取 AppImage。校验文件与安装包匹配时更新官网和 README。校验各平台 GitHub 产物。仅对短暂读取错误重试。SIP_WAIT_FOR_DESKTOP=1 时等齐安装包与校验文件。并发校验官网五个入口，再提交 README。
notarized_cache.py: 核对应用权限、签名摘要、归档和镜像。复验票据与镜像内应用后恢复双架构产物。
manifest-cache.mjs: 全平台缓存复用前校验 Windows ZIP 与差分。复验 NSH 0.11.1 清单和热更新签名。比对代码、说明、归档与差分基准。只移交同一快照。
release.sh: 先发 Mac 可指定本机登记的空草稿。向 CI 报告 Mac 完成和云端就绪。父进程确认后再签名。全平台候选收齐 Windows ZIP 后生成差分和签名清单。Safari 扩展变更仅允许整包更新。每个架构先移除旧启动程序，让 Cargo 核对版本。应用打包使用所选工具链的 LLVM。构建前对齐 NSH 依赖。--stage-ci 只预传。--from-ci 复验原文件后公开并同步渠道。清单支持简中、繁中、英文和日文说明。全平台正式发布附带已验证的 AppImage。向 Rust 构建传递目标应用版本。全平台模式并行构建三端。Mac 串行编译两种架构。由 macos_sign.py 统一签名。权限变化拦截 OTA。并行公证、制镜与生成差分。全部通过后移交清单。--prepare 只准备候选包。--resume-draft 仅续传原草稿。并发校验线上下载。演练用临时 nsh.json 核对目标版本。按暂存目录大小加 128 MiB 生成 HFS+ 镜像。双轨双频道发版脚本（`ota`/`app` × `stable`/`beta`）：`ota` 模式内置 `git diff` 原生层改动护栏（`--force-ota` 可覆写）；`app` 模式生成剥离本地符号 (`strip -x`)、Developer ID 签名并经 Apple notarization 公证装订的双架构应用与 DMG、zstd 差分补丁、多语言 `--notes-en`/`--notes-zh-tw`、签名 `latest.json(.sig)`，上传后自动执行线上 HTTP 200 与 `content-length` 逐字节验真，正式版完成后同步官网与 README。仅发布时执行。
pack-hackerbooks.py: `--verify-sample` 在内存重建六本示例，不写文件。将站点数据转换为内置快照（支持 `--slim` / `--slim-existing` 仅保留全量目录与榜单，封面与单本详情首次浏览按需缓存）。更新时运行 python3 scripts/pack-hackerbooks.py ../hackerbook/site。
pack-dict.py: 将 `en.json` 编译为 `WITHOUT ROWID` 只读 SQLite 索引并 gzip 压缩为 `en.sqlite.gz`。
check-sip-guards.mjs: 用 Cargo 离线确认导读依赖跨平台。校验 `nsh.json` 跨平台应用图标分离及留白/满画布尺寸规范（PM-006）。自动化工程与设计守卫脚本（校验设置搜索索引全覆盖、禁用 AI 星星图标、禁用左竖线装饰、禁用原生弹窗、最小字号下限、`font-mono`/`tabular-nums` 分离，以及 Rust/TS `SipSettings` 字段漂移守卫）。

公开构建使用 --sample。完整快照留在本机。完整快照来源为 Hacker Books 站点 2026-11-02 数据。包括 15,362 本书与 13,591 张封面。更新后校验源数据总数，并更新 hackerbooks.rs 的快照测试。

[PROTOCOL]: Update this header on change, then check AGENTS.md
