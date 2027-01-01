/**
 * [INPUT]: study 定义单集时间和章节。 (pure domain types matching ext/sip-native JSON serialization)
 * [OUTPUT]: 插件清单与市场共用内置图标名。本机朗读报告目录、缓存大小与安装状态。区分 NeuTTS 本机安装、运行库支持和预设就绪。 模型预设附带官方地址。朗读预设标识密钥来源与复用状态。声明字幕、剪藏和模型配置的可选同步范围。OPDS 结果携带已核验的本机书号。同步范围可单独选择快捷提示词。 声明会话摘要、搜索命中、记忆来源和版本。声明小歪线索、全文阅读范围、协作回执与私密会话。声明阅读列表和书页授权范围。传递公版书原文语言。声明听读授权和待接续问答。声明会话摘要、搜索命中、记忆来源和版本。会话索引分开当前编号和历史标题。约定书库插件、传书、PDF 批注与术语类型。主动短聊引用可附原句和字幕起点。学习回顾和主动提醒开关独立。单篇导读、两段对读与练习追问分开传递。出处卡可携带已核对的前文和后文。练习材料含出处、题面、作答和已有译文。推荐保留原因编号和原始主题。主动建议和限时推荐带可定位的原句。区分网页剪藏与本地笔记。audioSubtitles 独立于视频字幕。PdfFonts 锁定导出时的中英文字体。简报 missingTranslations 计入未翻译的标题和导读。 VideoDownloadFeatures 描述片源与已校时的字幕样本。TaskStatus.download 保存实测字节和已绘字幕句数。MediaEpisode.isFavorite 标记列表中的收藏状态。MediaEpisode.matchedTitle 表示命中的译名。频道别名显示在 showTitle。日报 creativeHint 仅用于本次新建。reuseAction.creativeHint 仅用于重绘。previousTranscript 表示可交换的上一版标识。showRates 与 readRate 分开记录倍速。useCohere 是 Sip 独有的转写偏好。包含 SidebarSortMode/sidebarExpandedFolders、SocialVideoMeta/SocialLinkCard/HnMeta/HnDiscussionBundle/BilingualDisplayMode/BilingualOrder/BilingualStyle/autoBilingual、PersonalFeed 入库时间与内容活跃度字段（createdAt/articleCount/latestPublishedTs）、本地文件夹预览、多目录导入、单书同步策略、海报预览（含离线回退 `PosterResult.fallbackFont`）与偏好、漫步来源标记。exports TypeScript interfaces for RSS, HN, SubCast Media, Transcripts, AI, Highlights, Posters, Vocab, Discovery, Tasks, and Settings
 * [POS]: Shared type contract between src/api/client.ts, src/store/appStore.ts, and all UI components
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

export type BilingualDisplayMode = "bilingual" | "zh" | "orig";
export type BilingualOrder = "orig-first" | "zh-first";
export type BilingualStyle = "subtle" | "tint" | "paper" | "blur";
export type BilingualTranslateStyle = "standard" | "precision";
export type TranslationTargetLang = "auto" | "zh-CN" | "zh-TW";
export type EnglishLevel =
  | "off"
  | "vocab_only"
  | "gaokao"
  | "cet4"
  | "cet6"
  | "kaoyan"
  | "toefl_ielts"
  | "gre";

export interface ScannedWordItem {
  surface: string;
  lemma: string;
  kind: "vocab" | "difficult";
  ipa: string;
  meaning: string;
  tagLabel: string;
  rank: number;
}

export interface SentenceAnalysisChunk {
  text: string;
  role: string;
  clause?: string;
  isTrunk?: boolean;
  note?: string;
}

export interface SentenceAnalysisObstacle {
  span: string;
  kind: string;
  explanation: string;
  restore?: string;
}

export interface SentenceAnalysisResult {
  sentence: string;
  translation: string;
  trunk: string;
  trunkZh: string;
  chunks: SentenceAnalysisChunk[];
  obstacles: SentenceAnalysisObstacle[];
  summary: string;
  engineLabel?: string;
  cached?: boolean;
}

export interface WordMemoryTip {
  kind: string;
  content: string;
}

export interface WordMemoryTipsResult {
  word: string;
  cefr: string;
  contextMeaning: string;
  tips: WordMemoryTip[];
  engineLabel?: string;
  cached?: boolean;
}
export type SipThemeId = "frost-amber" | "pure-ink" | "cloud-indigo" | "bone-seal";
export type SipColorMode = "system" | "light" | "dark";
export type SipUiLanguage = "system" | "zh-CN" | "en" | "zh-TW" | "ja";
export type SidebarSortMode = "manual" | "unread" | "name" | "recent";

export interface QiaomuSource {
  id: string;
  name: string;
  originalName?: string;
  customName?: string;
  groupName?: string;
  category: string;
  description?: string;
  siteUrl?: string | null;
  enabled: boolean;
  subscribed?: boolean;
  divider: string;
  unreadCount?: number;
  latestPublishedTs?: number;
}

export interface PersonalFeed {
  id: string;
  title: string;
  url: string;
  groupName: string;
  siteUrl?: string | null;
  updatedAt: number;
  lastError?: string | null;
  unreadCount: number;
  feedKind?: "rss" | "social";
  platform?: string;
  handle?: string;
  avatarUrl?: string | null;
  createdAt?: number;
  articleCount?: number;
  latestPublishedTs?: number;
}

export interface SocialVideoMeta {
  url: string;
  poster?: string | null;
  durationSec?: number | null;
  durationMs?: number | null;
  width?: number | null;
  height?: number | null;
  isGif?: boolean;
}

export interface SocialQuotedPost {
  author: string;
  handle: string;
  text: string;
  url?: string | null;
  images: string[];
  video?: SocialVideoMeta | null;
  truncated?: boolean;
}

export interface SocialLinkCard {
  url: string;
  title: string;
  description: string;
  thumb?: string | null;
  domain: string;
}

export interface SocialPlatformSpec {
  id: string;
  name: string;
  shortLabel: string;
  authKind: "webkit_login" | "public" | string;
  loginUrl?: string | null;
  placeholder: string;
  connected: boolean;
  accountMask: string;
  supportsSearch: boolean;
}

export type HnTopicId =
  | "frontpage"
  | "rising"
  | "productRadar"
  | "active"
  | "show"
  | "launches"
  | "claude"
  | "gpt"
  | "skill";

export interface HnMeta {
  hnId: string;
  commentsUrl: string;
  domain: string;
  topicId: string;
  topicLabel: string;
  articleReady: boolean;
  commentsCount: number;
  bestCount: number;
  reason?: string | null;
  sourceMode: "cloud" | "local" | string;
  isSelfPost: boolean;
}

export interface HnStory {
  id: string;
  hnId?: string | null;
  title: string;
  titleZh?: string;
  summaryZh?: string;
  url: string;
  commentsUrl: string;
  domain: string;
  author: string;
  points?: number | null;
  comments?: number | null;
  publishedAt?: string | null;
  publishedTs: number;
  topicId: string;
  topicLabel: string;
  storyText?: string;
  reason?: string | null;
}

export interface HnComment {
  id: string;
  author: string;
  textHtml: string;
  textPlain: string;
  url: string;
  publishedAt?: string | null;
  parentId?: string | null;
  replyTo?: string | null;
  depth?: number;
  isOp?: boolean;
}

export interface HnBestComment extends HnComment {
  score: number;
}

export interface HnCommentTranslation {
  id: string;
  textZh: string;
  status: string;
  model?: string | null;
}

export interface HnDiscussionQuote {
  author: string;
  point: string;
  quote: string;
}

export interface HnDiscussionSection {
  heading: string;
  body: string;
}

export interface HnStanceShare {
  label: string;
  pct: number;
  tone: "support" | "skeptical" | "insight" | "neutral" | string;
}

export interface HnDebateSide {
  stance: string;
  summary: string;
  authors: string[];
}

export interface HnDiscussionTopic {
  heading: string;
  summary: string;
  authors: string[];
  sides: HnDebateSide[];
  opNote?: string | null;
}

export interface HnMentionedResource {
  name: string;
  url?: string | null;
  why: string;
  author?: string | null;
}

export interface HnDiscussionArticle {
  storyId: string;
  status: "generated" | "cached" | "fallback" | "disabled" | "error" | string;
  title: string;
  lead: string;
  sections: HnDiscussionSection[];
  highlights: string[];
  commentQuotes: HnDiscussionQuote[];
  disagreements: string[];
  takeaways: string[];
  schemaVersion?: number;
  mood?: string | null;
  verdict?: string | null;
  factCheck?: string | null;
  stances?: HnStanceShare[];
  topics?: HnDiscussionTopic[];
  resources?: HnMentionedResource[];
  followUps?: string[];
  bodyMd?: string | null;
  mentionedAuthors?: string[];
  sourceCommentCount: number;
  model: string;
  updatedAt: string;
  signature: string;
  error?: string | null;
}

export interface HnDiscussionBundle {
  hnId: string;
  story: HnStory;
  comments: HnComment[];
  translations: Record<string, HnCommentTranslation>;
  bestComments: HnBestComment[];
  article: HnDiscussionArticle | null;
  commentsStatus: string;
  sourceMode: "cloud" | "local" | string;
  fetchedAt: number;
}

export interface YoutubeVideoSummary {
  videoId: string;
  title: string;
  author: string;
  duration?: number | null;
  hasCaptions: boolean;
  lead: string;
  highlights: string[];
  sections: HnDiscussionSection[];
  takeaways: string[];
  model: string;
  updatedAt: string;
}

export interface SocialPostMeta {
  platform: "x" | "weibo" | "bluesky" | "jike" | "mastodon" | "hn" | "web" | string;
  author: string;
  handle: string;
  avatar?: string | null;
  images: string[];
  video?: SocialVideoMeta | null;
  quoted?: SocialQuotedPost | null;
  linkCard?: SocialLinkCard | null;
  links?: SocialLinkCard[];
  repostBy?: string | null;
  likes: number;
  reposts: number;
  replies: number;
  isRepost: boolean;
  truncated?: boolean;
  longtextChecked?: boolean;
  hn?: HnMeta | null;
}

export interface SocialSearchPerson {
  id: string;
  platform: "x" | "weibo" | "bluesky" | "jike" | "web" | string;
  name: string;
  handle: string;
  bio: string;
  avatar?: string | null;
  followers?: string | null;
  inputUrl: string;
  category: string;
  curated: boolean;
  subscribed: boolean;
}

export interface StarterPack {
  id: string;
  title: string;
  subtitle: string;
  tag: string;
  requiredPlatforms?: string[];
  items: SocialSearchPerson[];
}

export interface SocialContentItem {
  id: string;
  platform: string;
  title: string;
  snippet: string;
  url: string;
  author: string;
  authorUrl?: string | null;
  publishedText?: string | null;
  metricsText?: string | null;
  cover?: string | null;
  mediaKind: "article" | "video" | "repo" | "post" | string;
}

export interface SocialFollowingResult {
  loggedIn: boolean;
  authExpired?: boolean;
  accountName?: string | null;
  accountAvatar?: string | null;
  users: SocialSearchPerson[];
  topics: SocialSearchPerson[];
  totalUsers: number;
  totalTopics: number;
  hasMoreUsers?: boolean;
  hasMoreTopics?: boolean;
}

export type JikeFollowingResult = SocialFollowingResult;
export type WeiboFollowingResult = SocialFollowingResult;
export type ZhihuFollowingResult = SocialFollowingResult;

export interface WechatSearchAccount {
  name: string;
  biz: string;
  ghid: string;
  wxid: string;
  ownerName: string;
  intro?: string;
  avatar?: string | null;
  weekArticles: number;
  fans: number;
  source?: "mp" | "dajiala" | string;
}

export interface WechatSearchArticle {
  title: string;
  url: string;
  summary: string;
  cover?: string | null;
  wxName: string;
  ghid: string;
  publishedTs: number;
  readCount: number;
  praiseCount: number;
}

export interface SocialConfigStatus {
  showSocial: boolean;
  weiboCookieConfigured: boolean;
  weiboCookieMask: string;
  twitterApiConfigured: boolean;
  twitterApiMask: string;
  xCookieConfigured: boolean;
  xCookieMask: string;
  xOfficialApiConnected?: boolean;
  xOfficialApiUsername?: string;
  xTimelinePreferOfficialApi?: boolean;
  jikeCookieConfigured?: boolean;
  jikeCookieMask?: string;
  zhihuCookieConfigured?: boolean;
  zhihuCookieMask?: string;
  xhsCookieConfigured?: boolean;
  xhsCookieMask?: string;
  redditCookieConfigured?: boolean;
  redditCookieMask?: string;
  xhsCircuitOpen?: boolean;
  xhsCircuitReason?: string | null;
  wechatMpCookieConfigured?: boolean;
  wechatMpTokenConfigured?: boolean;
  wechatMpConfigured?: boolean;
  wechatMpCookieMask?: string;
  wechatDajialaConfigured?: boolean;
  wechatDajialaMask?: string;
  wechatDajialaVerifycodeConfigured?: boolean;
  everyinfraConfigured?: boolean;
  everyinfraMask?: string;
  wechatBridgeBaseUrl?: string;
  wechatCircuitOpen?: boolean;
  wechatCircuitRemainingSecs?: number;
  wechatCircuitReason?: string | null;
  xCircuitOpen?: boolean;
  xCircuitRemainingSecs?: number;
  xCircuitReason?: string;
  platforms?: SocialPlatformSpec[];
}

export interface SocialPreviewResult {
  feedUrl: string;
  title: string;
  platform: string;
  handle: string;
  avatar?: string | null;
  siteUrl?: string | null;
  fetchMode?: string;
  notice?: string | null;
  articles: RssArticle[];
}

export interface PinterestSearchPin {
  id: string;
  title: string;
  image: string;
  width?: number | null;
  height?: number | null;
  link: string;
  authorName?: string | null;
  authorHandle?: string | null;
  authorUrl?: string | null;
  authorAvatar?: string | null;
  boardTitle?: string | null;
  boardUrl?: string | null;
}

export interface PinterestSearchUser {
  username: string;
  fullName: string;
  handle: string;
  feedUrl: string;
  avatar?: string | null;
  followers?: string | null;
  pinCount?: number | null;
  boardCount?: number | null;
  previews?: string[];
}

export interface PinterestSearchBoard {
  title: string;
  description?: string | null;
  feedUrl: string;
  pinCount?: number | null;
  cover?: string | null;
  ownerName?: string | null;
  ownerHandle?: string | null;
  ownerAvatar?: string | null;
  previews?: string[];
}

export interface PinterestSearchResult {
  kind: "pins" | "users" | "boards";
  query: string;
  bookmark?: string | null;
  pins: PinterestSearchPin[];
  users: PinterestSearchUser[];
  boards: PinterestSearchBoard[];
}

export interface PinterestImportItem {
  title: string;
  url: string;
  handle?: string | null;
  avatar?: string | null;
  cover?: string | null;
  followers?: string | null;
  pinCount?: number | null;
  kind?: "user" | "board";
}

export interface PinterestImportList {
  account: string;
  following?: PinterestImportItem[];
  boards: PinterestImportItem[];
  partial: boolean;
  hidden: boolean;
}

export interface ClipSingleUrlResult {
  article: RssArticle;
  authorFeedUrl?: string | null;
  authorName?: string | null;
  platform?: string | null;
}

export interface RssArticle {
  id: string;
  sourceId: string;
  sourceName: string;
  origin: "qiaomu" | "personal" | "newsletter_pool" | "obsidian" | "x_bookmark" | "social";
  title: string;
  titleZh?: string | null;
  summary: string;
  link: string;
  image?: string | null;
  audioUrl?: string | null;
  videoUrl?: string | null;
  published?: string | null;
  publishedTs: number;
  contentHtml?: string | null;
  rewriteTitle?: string | null;
  rewriteBody?: string | null;
  translationMd?: string | null;
  isRead: boolean;
  isBookmarked: boolean;
  hasRewrite: boolean;
  hasTranslation: boolean;
  localPath?: string | null;
  labels?: string[];
  docNote?: string | null;
  triageStatus?: string;
  readingMinutes?: number;
  highlightCount?: number;
  socialMetaJson?: string | null;
  recommendReason?: string;
  recommendScore?: number;
}

export interface MediaShow {
  id: string;
  kind: string; // youtube | podcast | xiaoyuzhou | qiaomu | single
  title: string;
  author?: string | null;
  cover?: string | null;
  feedUrl: string;
  link?: string | null;
  description?: string | null;
  updatedAt: number;
  unplayed: number;
  newCount: number;
}

export interface MediaEpisode {
  isFavorite?: boolean;
  id: string;
  matchedTitle?: string;
  showId: string;
  guid: string;
  title: string;
  published?: number | null;
  duration?: number | null;
  audioUrl?: string | null;
  videoId?: string | null;
  link?: string | null;
  cover?: string | null;
  notes?: string | null;
  transcriptUrl?: string | null;
  transcriptType?: string | null;
  progress: number;
  hasTranscript: boolean;
  showTitle?: string | null;
  deep: boolean;
  watchedOverride?: string | null;
  origin?: "" | "link" | "local" | string;
  platform?: string | null;
  contentHash?: string | null;
}

export interface LocalMediaMeta {
  managed: boolean;
  missing: boolean;
  sourcePath?: string | null;
  resolvedPath?: string | null;
  mediaKind: "video" | "audio" | string;
  sizeBytes?: number | null;
}

export interface MediaCollectionsCount {
  linkCount: number;
  localCount: number;
}

export interface WordTiming {
  s: number;
  e: number;
  w: string;
  score?: number | null;
  sb?: number | null;
  eb?: number | null;
}

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
  words?: WordTiming[] | null;
  speaker?: string | null;
}

export interface ShadowStatus {
  kind: "local" | "cloud" | "none";
  id?: string | null;
  name?: string | null;
}

export interface Transcript {
  episodeId: string;
  source: string;
  language: string;
  segments: TranscriptSegment[];
}

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
  model?: string | null;
}

export interface EpisodeDetail {
  pendingLesson?: {question:string; answer:string; stamp:number; digest:string} | null;
  study?:import("./store/study").Timing;
  previousTranscript?: string | null;
  episode: MediaEpisode;
  show?: MediaShow | null;
  transcript?: Transcript | null;
  zh?: (string | null)[] | null;
  zhEngine?: string | null;
  guide?: string | null;
  deepArticle?: string | null;
  chat: ChatTurn[];
  isFavorite: boolean;
  localMeta?: LocalMediaMeta | null;
}

export interface HighlightItem {
  id: string;
  sourceKind: "article" | "media" | "book" | "obsidian" | "web_clip" | "weread";
  sourceId: string;
  sourceTitle: string;
  sourceAuthor: string;
  sourceUrl: string;
  quoteOrig: string;
  quoteZh: string;
  note: string;
  timeLabel: string;
  timestampSec?: number | null;
  createdAt: number;
  color?: string;
  tags?: string[];
  anchorJson?: string;
  positionOrder?: number;
  externalId?: string;
  rangeUpdatedAt?: number;
}

export interface ObsidianSource {
  id: string;
  name: string;
  folderPath: string;
  vaultRoot: string;
  recursive: boolean;
  writebackMode: "managed_block" | "readonly";
  groupName?: string;
  enabled: boolean;
  fileCount: number;
  unreadCount: number;
  lastScanAt: number;
  createdAt: number;
}

export interface SuggestedFolder {
  name: string;
  path: string;
  mdCount: number;
  sample?: string;
}

export interface DiscoveredVault {
  name: string;
  path: string;
  suggestedFolders: SuggestedFolder[];
}

export interface ObsidianExportResult {
  ok: boolean;
  targetDir: string;
  exportedFiles: number;
  exportedHighlights: number;
  mode: "highlights" | "full";
  queryDsl: string;
}

export interface WeReadBook {
  bookId: string;
  title: string;
  author: string;
  cover: string;
  category: string;
  readerLink: string;
  deepLink: string;
  noteCount: number;
  reviewCount: number;
  bookmarkCount: number;
  readingProgress: number;
  finishReading: boolean;
  readUpdateTime: number;
  localBookId?: string | null;
  syncedAt: number;
}

export interface WeReadStatus {
  configured: boolean;
  keySource: "saved" | "env" | "none";
  maskedKey: string;
  cliTools: {
    wereadCli?: string | null;
    wereadExporter?: string | null;
    python3?: string | null;
  };
  booksCount: number;
  highlightsCount: number;
  matchedLocalCount: number;
  lastSyncAt: number;
  books: WeReadBook[];
  bookModes?: Record<string, "paused" | "hidden">;
}

export interface WeReadPopularItem {
  bookmarkId: string;
  markText: string;
  totalCount: number;
  chapterTitle: string;
  range: string;
}

export interface ArticleArchiveStatus {
  archived: boolean;
  filePath?: string | null;
  bytes: number;
  archiveUrl?: string | null;
  inlinedImages?: number;
}

export interface AmbientConnection {
  highlightId: string;
  sourceKind: string;
  sourceId: string;
  sourceTitle: string;
  sourceAuthor: string;
  sourceUrl: string;
  quoteOrig: string;
  quoteZh: string;
  note: string;
  timeLabel: string;
  score: number;
  matchedTerms: string[];
  createdAt: number;
  memoryTier?: "memory" | "extension";
  memoryKind?: string;
  connectionReason?: string;
  relationType?: string;
  targetKey?: string;
}

export interface BrainSearchHit {
  kind: "highlight" | "article" | "book" | "obsidian" | "episode";
  id: string;
  title: string;
  subtitle: string;
  snippet: string;
  url: string;
  sourceKind: string;
  score: number;
  matchedTerms: string[];
  publishedAt?: number;
}

export interface McpToolItem {
  name: string;
  description: string;
  annotations?: {
    readOnlyHint?: boolean;
  };
}

export interface McpStatusPayload {
  running: boolean;
  port: number;
  endpointUrl: string;
  token: string;
  readOnlyToken?: string;
  configFile: string;
  capabilitiesCount?: number;
  tools: McpToolItem[];
  brainStats: {
    highlights: number;
    articles: number;
    books: number;
  };
}

export type ExternalMcpTransport = "http" | "sse";

export type ExternalMcpOAuthState = "available" | "connected" | "needs_relogin";

export interface ExternalMcpIssue {
  category: "oauth" | "unauthorized" | "server" | "network" | string;
  httpStatus?: number;
  message: string;
}

export interface ExternalMcpToolSummary {
  name: string;
  description: string;
}

export interface ExternalMcpServerView {
  id: string;
  name: string;
  transport: ExternalMcpTransport;
  url: string;
  enabled: boolean;
  hasToken: boolean;
  headerNames: string[];
  oauthClientId?: string;
  oauthState?: ExternalMcpOAuthState;
  toolsCount: number;
  tools: ExternalMcpToolSummary[];
  connected: boolean;
  issue?: ExternalMcpIssue;
  updatedAt: number;
}

export interface ExternalMcpSavePayload {
  id?: string;
  name: string;
  transport: ExternalMcpTransport;
  url: string;
  enabled?: boolean;
  token?: string;
  clearToken?: boolean;
  headers?: Record<string, string>;
  clearHeaders?: boolean;
  oauthClientId?: string;
}

export interface ExternalMcpTestResult {
  ok: boolean;
  toolsCount: number;
  tools: ExternalMcpToolSummary[];
  oauthAvailable: boolean;
  issue?: ExternalMcpIssue;
  servers: ExternalMcpServerView[];
}

export interface DiagnosticCheck {
  id: string;
  label: string;
  status: "ok" | "warn" | "error";
  code?: string | null;
  summary: string;
  detail: string;
}

export interface RearviewEntry {
  id: string;
  ts: string;
  chain: string;
  receipt: string;
}

export interface RearviewStats {
  total: number;
  ok: number;
  fail: number;
  unknown: number;
}

export interface RearviewSnapshot {
  ok: boolean;
  count: number;
  stats: RearviewStats;
  snapshotText: string;
  filePath: string;
}

export interface DiagnosticsReport {
  ok: boolean;
  generatedAt: string;
  appVersion: string;
  platform: string;
  arch: string;
  assetCount: number;
  checks: DiagnosticCheck[];
  markdown: string;
  rearviewStats?: RearviewStats;
  rearviewRecent?: RearviewEntry[];
}

export interface WatchdogStallEntry {
  fileName: string;
  timestamp: string;
  kind: string;
  summary: string;
  hasSample: boolean;
}

export interface WatchdogStatusPayload {
  openFds: number;
  inflightRpcs: Array<{ id: number; route: string; elapsedMs: number }>;
  lastCpuPct: number;
  lastRssMb: number;
  stalls: WatchdogStallEntry[];
}

export interface DiagnosticBundlePayload {
  ok: boolean;
  path: string;
  fileName: string;
  sizeBytes: number;
  stallCount: number;
  crashReportCount: number;
  summaryText: string;
}

export interface PosterDraft {
  quoteOrig: string;
  quoteZh: string;
  showTitle: string;
  episodeTitle: string;
  timeLabel: string;
  shareUrl: string;
  contextBefore?: string;
  contextAfter?: string;
  note?: string;
  showContext?: boolean;
}

export interface PosterResult {
  width: number;
  height: number;
  dataUri: string;
  bytes: number;
  fallbackFont?: boolean;
}

export interface VocabCardState {
  due: number;
  stability: number;
  difficulty: number;
  scheduled_days?: number;
  learning_steps?: number;
  reps: number;
  lapses: number;
  state: number;
  last_review?: number | null;
}

export interface WordContext {
  sentence: string;
  sentenceZh?: string | null;
  sourceKind?: "web" | "youtube" | "article" | "book" | "media" | "manual" | string;
  episodeId?: string;
  episodeTitle?: string;
  showTitle?: string | null;
  sourceUrl?: string | null;
  start?: number;
  end?: number;
  added?: number;
  thumbnail?: string | null;
}

export interface VocabWord {
  id: string;
  word: string;
  ipa: string;
  meaning: string;
  ctx?: string | null;
  tag: string;
  sentence: string;
  sentenceZh?: string | null;
  episodeId: string;
  episodeTitle: string;
  showTitle?: string | null;
  start: number;
  end: number;
  added: number;
  card: VocabCardState;
  contexts?: WordContext[];
  sourceUrl?: string | null;
  forms?: string[];
  familiarity?: number;
}

export interface VocabBookResponse {
  words: VocabWord[];
  due: VocabWord[];
  stats: {
    total: number;
    dueCount: number;
    masteredCount: number;
    todayReviewed: number;
  };
}

export interface VocabLookupResult {
  word: string;
  ipa: string;
  meaning: string;
  tag: string;
  source: "dict" | "ai" | "manual";
}

export interface WordAtlasSense {
  pos: string;
  zh: string;
  en: string;
}

export interface WordAtlasExample {
  en: string;
  zh: string;
}

export interface WordAtlasEntry {
  found: boolean;
  id?: string;
  word?: string;
  zh?: string;
  uk?: string;
  us?: string;
  cefr?: string;
  topic?: string;
  topicZh?: string;
  imagePath?: string | null;
  hasUk?: boolean;
  hasUs?: boolean;
  hasEx?: boolean;
  hasEx2?: boolean;
  senses?: WordAtlasSense[];
  examples?: WordAtlasExample[];
  collocations?: string[];
  family?: string[];
  tip?: string;
}

export interface WordAtlasBrief {
  id: string;
  word: string;
  cefr: string;
  topicZh: string;
  thumbUrl?: string | null;
  hasUk: boolean;
  hasUs: boolean;
  hasEx: boolean;
  hasEx2: boolean;
}

export type WordAtlasSfxName = "key" | "tap" | "correct" | "streak" | "flip" | "complete";

export interface DiscoveryItem {
  id: string;
  name: string;
  subtitle: string;
  description: string;
  collection: "featured" | "wechat" | "blogs" | "media";
  kind: "rss" | "media";
  url: string;
  site?: string | null;
  tags: string[];
  cover?: string | null;
  isVideo: boolean;
  hasDeep: boolean;
}

export interface MediaSearchResult {
  title: string;
  origTitle: string;
  author: string;
  intro: string;
  cover?: string | null;
  feedUrl: string;
  genre?: string | null;
  episodes?: number | null;
  source: "youtube" | "podcast" | "bilibili" | "ted";
  isVideo: boolean;
  hasDeep: boolean;
  curated: boolean;
  subscribed: boolean;
}

export interface MediaPreviewResult {
  show: MediaShow | null;
  episodes: MediaEpisode[];
  fetchedAt: number;
  cached: boolean;
  isSingle?: boolean;
}

export interface RssPreviewResult {
  feedUrl: string;
  title: string;
  siteUrl?: string | null;
  articles: RssArticle[];
}

export type DiscoverPreviewTarget =
  | {
      kind: "media";
      input: string;
      title: string;
      subtitle?: string;
      intro?: string;
      cover?: string | null;
      isVideo?: boolean;
      hasDeep?: boolean;
    }
  | {
      kind: "rss";
      url: string;
      title: string;
      subtitle?: string;
      description?: string;
    }
  | {
      kind: "social";
      input: string;
      title: string;
      platform?: string;
      handle?: string;
      avatar?: string | null;
      bio?: string;
    }
  | {
      kind: "qiaomu";
      sourceId: string;
      title: string;
      divider: string;
      siteUrl?: string | null;
      description?: string;
    };

export interface DownloadCaptionSample {
  startSec: number;
  original: string;
  translation?: string | null;
}

export interface VideoDownloadFeatures {
  captionSamples?: DownloadCaptionSample[];
  missingTranslations?: number;
  englishOriginal?: boolean;
  qualityCaps: number[];
  hasSubtitles: boolean;
  hasTranslation: boolean;
}

export type SubtitleFont = "sans" | "serif" | "wenkai";

export interface VideoDownloadChoices {
  subtitleFont?: SubtitleFont;
  videoMaxHeight?: number;
  subtitleMode: "none" | "soft" | "burn";
  subtitleContent: "original" | "bilingual";
  originalFirst?: boolean;
}

export interface DownloadDetails {
  title: string;
  startedAt: number;
  receivedBytes: number;
  totalBytes?: number;
  speedBps?: number;
  height?: number;
  captionProgress?: [number, number];
}

export interface TaskStatus {
  download?: DownloadDetails;
  id: string;
  kind: string;
  stage: string;
  progress: number;
  message: string;
  done: boolean;
  error?: string | null;
  updatedAt: number;
  artifactPath?: string | null;
}

export interface ActivityHistoryRecord {
  id: string;
  kind: string;
  title: string;
  message: string;
  status: "done" | "error";
  targetKey?: string | null;
  openLabel?: string | null;
  artifactPath?: string | null;
  revealLabel?: string | null;
  updatedAt: number;
  previewUrl?: string | null;
  fileSizeBytes?: number | null;
  durationSec?: number | null;
  aspectRatio?: string | null;
  hasKit?: boolean | null;
  fileExists?: boolean | null;
}

export type StreamSortMode = "latest" | "recommended";
export type SidebarCollectionVisibility = "auto" | "show" | "hide";
export type SidebarSubGrouping = "flat" | "kind";

export type SipUiFontPresetId = "modern" | "editorial" | "custom";
export type PdfFonts = Pick<SipSettings, "fontFamily" | "englishFontFamily">;

export interface SipSettings {
  rssOrigin: string;
  fontFamily: string;
  englishFontFamily?: string;
  englishFontSizeOffset?: number;
  fontSize: number;
  lineHeight: number;
  maxWidth: number;
  showImages: boolean;
  showDiscover?: boolean;
  showHistory?: boolean;
  showForYou?: boolean;
  showAssistant?: boolean;
  showWalk?: boolean;
  showFeatured?: boolean;
  showBookshelf?: boolean;
  showClips?: boolean;
  showSaved?: boolean;
  showHighlights: boolean;
  showVocab: boolean;
  showSocial?: boolean;
  showStats?: boolean;
  showXBookmarks?: boolean;
  showAllSubs?: boolean;
  showLinkImports?: SidebarCollectionVisibility;
  showLocalFiles?: SidebarCollectionVisibility;
  showQiaomuCollection?: boolean;
  showHn?: boolean | null;
  socialViewMode?: "split" | "cards";
  wechatBridgeBaseUrl?: string;
  listDensity: "comfortable" | "compact";
  showThumbnails: boolean;
  showSummary: boolean;
  subtitleMode: "bilingual" | "zh" | "en";
  subtitleOrder: "zh-first" | "orig-first";
  mediaLayout: "side" | "below";
  subtitleFontSize: number;
  videoSubtitleOverlay: boolean;
  audioSubtitles?: boolean;
  audioSubtitlesShowNext?: boolean;
  sidebarWidth: number;
  streamWidth: number;
  mediaPanelWidth: number;
  inspectorWidth: number;
  onboardingCompleted?: boolean;
  autoGenerateCards?: boolean;
  autoGenerateDeep?: boolean;
  autoGenerateGuide?: boolean;
  autoTranslateSubtitles?: boolean;
  autoTranslateTitles?: boolean;
  autoBilingual?: boolean;
  bilingualDefaultMode?: BilingualDisplayMode;
  bilingualOrder?: BilingualOrder;
  bilingualStyle?: BilingualStyle;
  bilingualTranslateStyle?: BilingualTranslateStyle;
  translationTargetLang?: TranslationTargetLang;
  resolvedUiLanguage?: string;
  englishLevel?: EnglishLevel;
  posterAutoSave?: boolean;
  posterShowLogo?: boolean;
  posterDirectory?: string;
  clipFolderPath?: string;
  posterRatio?: string;
  showRates?: Record<string,number>;
  readRate?: number|null;
  autoFetchSubtitles?: boolean;
  themeId?: SipThemeId;
  colorMode?: SipColorMode;
  uiLanguage?: SipUiLanguage;
  uiFontPreset?: SipUiFontPresetId;
  uiFontZh?: string;
  uiFontEn?: string;
  uiFontMono?: string;
  uiFontScale?: number;
  socialSidebarView?: "people" | "platform" | "group";
  socialOriginalOnly?: boolean;
  mutedSocialFeedIds?: string[];
  hnOrigin?: string;
  hnSourceMode?: "hybrid" | "local";
  sidebarSortMode?: SidebarSortMode;
  streamSortMode?: StreamSortMode;
  sidebarExpandedFolders?: string[];
  sidebarPinnedKeys?: string[];
  sidebarHiddenKeys?: string[];
  sidebarSubGrouping?: SidebarSubGrouping;
  cardAspectRatio?: "3:4" | "4:5" | "1:1" | "16:9" | "9:16";
  cardTargetCount?: number | null;
  cardBrandMode?: "auto" | "custom" | "hidden";
  cardBrandText?: string;
  aiMemoryMarkdown?: string;
  dismissedTips?: string[];
  prefetchEnabled?: boolean;
  globalClipEnabled?: boolean;
  globalClipShortcut?: string;
  globalShortcutsEnabled?: boolean;
  globalShortcuts?: Partial<Record<GlobalShortcutActionId, GlobalShortcutBinding>>;
  readingFocusShortcut?: string | null;
  appShortcuts?: Partial<Record<string, string>>;
}

export type GlobalShortcutActionId =
  | "clipClipboard"
  | "openClipboard"
  | "toggleWindow"
  | "openCommand"
  | "togglePlayback";

export interface GlobalShortcutBinding {
  shortcut: string;
  enabled: boolean;
}

export interface ProviderPreset {
  officialBaseUrl?: string;
  id: string;
  name: string;
  group: string;
  protocol: string;
  baseUrl: string;
  model: string;
  effort?: string;
  needsKey: boolean;
  models: string[];
  modelEfforts?: Record<string, string[]>;
  hasKey: boolean;
  oauthSupported?: boolean;
  oauthEmail?: string | null;
}

export interface RemoteModelInfo {
  id: string;
  name: string;
  contextLength?: number;
  isFree: boolean;
}

export interface AsrPreset {
  id: string;
  name: string;
  protocol: string;
  baseUrl: string;
  model: string;
  needsKey: boolean;
  models: string[];
  hasKey: boolean;
}

export interface LocalAsrModel {
  id: string;
  name: string;
  sizeMb: number;
  note: string;
  installed: boolean;
  from?: string | null;
}

export interface TtsPreset {
  keySource?: "tts" | "asr" | "model" | null;
  hasDedicatedKey?: boolean;
  hasSharedKey?: boolean;
  id: string;
  name: string;
  group: "local" | "cloud";
  protocol: string;
  baseUrl: string;
  model: string;
  voice: string;
  resource?: string | null;
  needsKey: boolean;
  hasKey: boolean;
}

export interface LocalAgentInfo {
  id: string; // e.g. "cli-claude", "cli-codex", "cli-gemini"
  kind: string;
  name: string;
  path: string;
  version: string;
  login: "ready" | "needsLogin" | "unknown";
  customPath?: boolean;
  loginCommand?: string;
  installCommand?: string;
  docsUrl?: string;
}

export interface AgentCatalogItem {
  id: string;
  kind: string;
  name: string;
  exe: string;
  loginCommand: string;
  loginSlash?: string;
  installCommand: string;
  windowsInstallCommand?: string;
  docsUrl: string;
  summary: string;
}

export interface AgentCliUpdateInfo {
  id: string;
  kind: string;
  name: string;
  installedVersion: string;
  latestVersion: string;
  runnable: boolean;
  command: string;
  url?: string;
  message?: string;
  binaryPath: string;
  realPath: string;
}

export interface AgentCliUpdateRunResult {
  ok: boolean;
  kind: string;
  installedVersion?: string | null;
  latestVersion?: string | null;
  command: string;
  output: string;
}

export interface AgentCliUpdateRunState {
  phase: "idle" | "queued" | "running" | "done" | "failed";
  command?: string;
  output?: string;
  installedVersion?: string | null;
  latestVersion?: string | null;
  finishedAt?: number;
}

export interface AgentModelOption {
  id: string;
  name: string;
  efforts?: string[];
  defaultEffort?: string;
}

export interface AgentPoolStatus {
  kind: string;
  active: number;
  queued: number;
  idle: number;
  maxParallel: number;
}

export interface NetworkCheckItem {
  id: string;
  ok: boolean;
  ms?: number | null;
  detail: string;
}

export interface YtdlpToolStatus {
  installed: boolean;
  managed: boolean;
  path?: string | null;
  version?: string | null;
  latestVersion?: string | null;
  updateAvailable: boolean;
  staleDays?: number | null;
  mirrorUrl: string;
  lastCheckedAtMs?: number | null;
  lastUpdatedAtMs?: number | null;
  lastResult: string;
  lastError?: string | null;
  consecutiveFailures: number;
  source?: string | null;
  updating: boolean;
}

export interface JsRuntimeStatus {
  ready: boolean;
  kind?: string | null;
  managed: boolean;
  path?: string | null;
  version?: string | null;
  pinnedVersion: string;
}

export interface PotProviderStatus {
  ready: boolean;
  path?: string | null;
  version?: string | null;
  pinnedVersion: string;
}

export interface MediaToolchainStatus {
  ytdlp: YtdlpToolStatus;
  jsRuntime: JsRuntimeStatus;
  potProvider: PotProviderStatus;
  autoUpdate: boolean;
}

export interface MediaToolchainUpdateResult {
  action: "updated" | "installed" | "up_to_date" | "skipped" | "error";
  changed: boolean;
  previousVersion?: string | null;
  currentVersion?: string | null;
  source?: string | null;
  companionUpdated: boolean;
  message: string;
  status: MediaToolchainStatus;
}

export interface UnifiedSettings {
  sip: SipSettings;
  subcast: Record<string, unknown>;
  providers: ProviderPreset[];
  asrPresets: AsrPreset[];
  ttsPresets: TtsPreset[];
  localModels: LocalAsrModel[];
  useCohere?: boolean;
  neuttsSupported?: boolean;
  neuttsInstalled?: boolean;
  neuttsCachedBytes?: number;
  ttsStorage?: string | null;
  localTts?: { supported: boolean; runtime: boolean; models: { id: string; bytes: number; installed: boolean; bundled?: boolean }[] };
  crispasrInstalled?: boolean;
  hasImageCustomKey?: boolean;
  dataDir?: string;
  subcastDataDir?: string;
}

export type SettingsPrimarySectionId =
  | "appearance"
  | "reading"
  | "feeds"
  | "folders"
  | "social"
  | "books"
  | "ai"
  | "voice"
  | "integrations"
  | "plugins"
  | "general"
  | "shortcuts"
  | "about";

export type SettingsSectionId =
  | SettingsPrimarySectionId
  | "weread"
  | "x_bookmarks"
  | "asr"
  | "tts"
  | "mcp";

export interface BookServerInfo {
  baseUrl: string;
  engineUrl: string;
  token: string;
}

export interface SerialBookMeta {
  activeSourceUrl: string;
  sourceName: string;
  bookUrl: string;
  tocUrl: string;
  latestChapterTitle: string;
  totalChapters: number;
  cachedChapters: number;
  unreadNewChapters: number;
  currentChapterIdx: number;
  avgLatencyMs?: number | null;
  purifyEnabled: boolean;
  lastCheckedAt: number;
  altSourceCount: number;
}

export interface LegadoSourceItem {
  sourceUrl: string;
  name: string;
  group: string;
  subscriptionUrl: string;
  enabled: boolean;
  concurrentRate: string;
  hasExplore: boolean;
  hasJs: boolean;
  needsVerify: boolean;
  healthTier: "fast" | "stable" | "verify" | "muted";
  healthScore: number;
  avgLatencyMs?: number | null;
  consecutiveFailures: number;
  lastOkAt: number;
  lastErrMsg: string;
}

export interface LegadoSourceSummary {
  total: number;
  fast: number;
  stable: number;
  verify: number;
  muted: number;
}

export interface LegadoSourceImportPreview {
  preview: true;
  total: number;
  newCount: number;
  updateCount: number;
  skipped: number;
  exploreCount: number;
  jsCount: number;
  verifyCount: number;
  groups: string[];
  rawJson: string;
  label?: string;
  url?: string;
}

export interface LegadoSearchCandidate {
  sourceUrl: string;
  sourceName: string;
  bookUrl: string;
  name: string;
  author: string;
  coverUrl: string;
  intro: string;
  kind: string;
  lastChapter: string;
  wordCount: string;
  latencyMs: number;
}

export interface LegadoSearchGroup {
  key: string;
  title: string;
  author: string;
  coverUrl: string;
  intro: string;
  kind: string;
  lastChapter: string;
  wordCount: string;
  bestLatencyMs: number;
  inLibraryBookId?: string | null;
  sources: LegadoSearchCandidate[];
}

export interface LegadoExploreSource {
  sourceUrl: string;
  name: string;
  needsVerify: boolean;
  healthTier?: "fast" | "stable" | "verify" | "muted" | string;
  avgLatencyMs?: number | null;
  categories: { title: string; url: string; isSection?: boolean }[];
}

export interface LegadoSwitchCandidate {
  sourceUrl: string;
  sourceName: string;
  bookUrl: string;
  latencyMs: number;
  lastChapter: string;
  isActive: boolean;
  targetChapterTitle: string;
}

export interface LegadoPurifyRule {
  id: string;
  scope: string;
  name: string;
  pattern: string;
  replacement: string;
  isRegex: boolean;
  enabled: boolean;
  createdAt: number;
}

export interface BookItem {
  id: string;
  filePath: string;
  fileName: string;
  format: string;
  fileSize: number;
  fileHash: string;
  title: string;
  author: string;
  language: string;
  coverPath?: string | null;
  status: "unread" | "reading" | "finished";
  progressFraction: number;
  lastCfi: string;
  lastPage: number;
  totalPages: number;
  currentChapter: string;
  readingSeconds: number;
  isStarter: boolean;
  starterId?: string | null;
  linkedOnly: boolean;
  sourceTag: string;
  addedAt: number;
  lastReadAt: number;
  highlightCount: number;
  description?: string;
  tags?: string;
  publisher?: string;
  isbn?: string;
  rating?: number;
  audioPath?: string;
  syncStatus?: "" | "local" | "synced" | "cloud_only";
  remotePath?: string;
  metaUpdatedAt?: number;
  serialMeta?: SerialBookMeta;
}

export type WebDavPresetId = "nutstore" | "nextcloud" | "synology" | "alist" | "custom";
export type BookSyncMode = "folder" | "webdav";

export interface DetectedCloudFolder {
  id: string;
  label: string;
  path: string;
  exists: boolean;
  bookCount: number;
}

export interface AppSyncScopes {
  pagePoints?: boolean;
  podcastContinuity?: boolean;
  podcastLessons?: boolean;
  books: boolean;
  subscriptions: boolean;
  mediaShows: boolean;
  readingState: boolean;
  highlights: boolean;
  vocab: boolean;
  memory: boolean;
  settings: boolean;
  quickPrompts?: boolean;
  transcripts?: boolean;
  clips?: boolean;
  aiConfig?: boolean;
  apiKeys?: boolean;
}

export interface AppSyncReport {
  podcastChangedLocal?: boolean;
  subscriptionsSynced: number;
  mediaShowsSynced: number;
  readingStateSynced: number;
  highlightsSynced: number;
  vocabSynced: number;
  memorySynced: boolean;
  settingsSynced?: boolean;
  transcriptsSynced?: number;
  clipsSynced?: number;
  aiConfigSynced?: boolean;
  v2DevicesSeen?: number;
  subscriptionsChangedLocal: boolean;
  mediaShowsChangedLocal: boolean;
  readingStateChangedLocal: boolean;
  highlightsChangedLocal: boolean;
  vocabChangedLocal: boolean;
  memoryChangedLocal: boolean;
  settingsChangedLocal?: boolean;
  addedMediaShowIds?: string[];
  removedMediaShowIds?: string[];
  addedPersonalFeedIds?: string[];
  removedPersonalFeedIds?: string[];
}

export interface WebDavConfig {
  enabled: boolean;
  mode: BookSyncMode | string;
  localFolder: string;
  localFolderLabel: string;
  preset: WebDavPresetId | string;
  url: string;
  remoteDir: string;
  username: string;
  autoSync: boolean;
  onDemandDownload: boolean;
  scanSubfolders?: boolean;
  lastSyncAt: number;
  lastRemoteScanAt: number;
  lastSyncSummary: string;
  lastSyncError: string;
  lastIndexEtag: string;
  scopes?: AppSyncScopes;
}

export interface WebDavStatus {
  pendingPodcasts?:number;
  configured: boolean;
  hasPassword: boolean;
  syncing: boolean;
  cloudOnlyCount: number;
  syncedCount: number;
  detectedFolders: DetectedCloudFolder[];
  config: WebDavConfig;
}

export interface WebDavSyncReport {
  upToDate: boolean;
  uploadedBooks: number;
  downloadedBooks: number;
  cloudAdded: number;
  discoveredRemote: number;
  updatedStates: number;
  deletedBooks: number;
  app?: AppSyncReport;
  syncedAt: number;
  summary: string;
}

export interface WebDavTestResponse {
  ok: boolean;
  latencyMs: number;
  rootCreated: boolean;
  remoteBookCount: number;
  message: string;
}

export interface RemoteBrowseItem {
  name: string;
  relPath: string;
  isDir: boolean;
  format: string;
  size: number;
  inLibrary: boolean;
  localBookId?: string | null;
}

export interface RemoteBrowseResponse {
  path: string;
  parentPath?: string | null;
  rootLabel: string;
  items: RemoteBrowseItem[];
}

export interface BookTocItem {
  label: string;
  href: string;
  subitems: BookTocItem[];
}

export interface BookBookmark {
  id: string;
  bookId: string;
  label: string;
  cfi: string;
  page: number;
  fraction: number;
  chapter: string;
  createdAt: number;
}

export interface BookGroundedSource {
  key: string;
  page?: number | null;
  label?: string | null;
  quote: string;
}

export interface BookChatTurn {
  role: "user" | "assistant";
  content: string;
  model?: string | null;
  sourceQuote?: string | null;
  sourceLabel?: string | null;
  sourceCfi?: string | null;
  sourcePage?: number | null;
  sources?: BookGroundedSource[];
  interrupted?: boolean;
  createdAt: number;
}

export interface BookChatSession {
  id: string;
  bookId: string;
  title: string;
  turns: BookChatTurn[];
  updatedAt: number;
}

export interface BookQuickPrompt {
  id: string;
  name: string;
  prompt: string;
}

export interface BookGlossaryEntry {
  id: string;
  en: string;
  zh: string;
  updatedAt?: number;
}

export type BookAnswerStyle = "concise" | "standard" | "deep" | "audit";

export interface SmartAnnotationCandidate {
  id: string;
  type: "highlight" | "underline";
  color: "yellow" | "green" | "blue" | "red";
  category: string;
  quote: string;
  prefix?: string;
  suffix?: string;
  reason: string;
  page?: number;
  cfi?: string;
}

export type PdfToolMode = "select" | "region" | "ink" | "text" | "erase";

export interface PdfInkStroke {
  id: string;
  page: number;
  color: string;
  width: number;
  points: [number, number][];
}

export interface PdfTextBox {
  id: string;
  page: number;
  x: number;
  y: number;
  color: string;
  fontSize: number;
  text: string;
}

export interface PdfMarkupState {
  strokes: PdfInkStroke[];
  textBoxes: PdfTextBox[];
}

export interface CustomFontEntry {
  id: string;
  name: string;
  filePath: string;
}

export interface SystemFontEntry {
  id: string;
  family: string;
  label: string;
  source: "user" | "system";
  supportsCjk: boolean;
  webServable: boolean;
}

export interface BookAppearance {
  theme: string;
  fontFamily: string;
  englishFontFamily?: string;
  englishFontSizeOffset?: number;
  fontSize: number;
  lineHeight: number;
  textAlign: "left" | "justify" | "center" | "right";
  columns: "1" | "2";
  readMode: "paginated" | "scroll";
  bookReadModes?: Record<string, "paginated" | "scroll">;
  compactEpubSpacers: boolean;
  eink: boolean;
  showImages: boolean;
  translateTo: string;
  translateEngine: "auto" | "bilibili" | "microsoft" | "google" | "google2" | "yandex" | "deepl" | "ai";
  importMode: "copy" | "link";
  customLibraryDir: string;
  customFonts: CustomFontEntry[];
  selectionToolbar: string[];
  watchFolder?: string;
  watchFolders?: string[];
  watchAutoScrape?: boolean;
  showReadingTimer?: boolean;
  clickTurnPage?: boolean;
  wheelTurnPage?: boolean;
  pageWidth?: "narrow" | "standard" | "wide";
  ttsSpotlight?: boolean;
  highlightStyle?: "marker" | "underline" | "wavy";
}

export interface BookAudioCue {
  startSec: number;
  endSec: number;
  text: string;
}

export interface BookAudioState {
  attached: boolean;
  missing?: boolean;
  audioPath: string;
  audioUrl: string;
  fileName: string;
  cueFile?: string | null;
  cues: BookAudioCue[];
}

export interface BookMetadataCandidate {
  source: "douban" | "google" | "openlibrary" | string;
  sourceLabel: string;
  title: string;
  author: string;
  publisher: string;
  year: string;
  isbn: string;
  description: string;
  tags: string[];
  coverUrl: string;
  rating: number;
  detailUrl: string;
}

export interface KindleSyncResult {
  ok: boolean;
  source: string;
  mode?: string;
  filesScanned: number;
  progressUpdated: number;
  progressPushed: number;
  highlightsAdded: number;
  highlightsSkipped: number;
  matchedBooks: string[];
}

export interface BookDetailPayload {
  book: BookItem;
  bookUrl: string;
  engineUrl: string;
  coverUrl: string;
  audioState?: BookAudioState;
  bookmarks: BookBookmark[];
  chats: BookChatSession[];
  draft: string;
  prompts: BookQuickPrompt[];
  appearance: BookAppearance;
}

export interface BookLookupResponse {
  mode: "lookup" | "translate";
  engine: string;
  engineLabel: string;
  target: string;
  detected?: string;
  term?: string;
  lemma?: string;
  phonetic?: string;
  meaning?: string;
  senses?: { pos: string; def: string }[];
  note?: string;
  example?: string;
  exampleTranslation?: string;
  original?: string;
  translation?: string;
  sentence?: string;
}

export type WeReadCatalogCategory =
  | "all"
  | "rising"
  | "newbook"
  | "newrating_publish"
  | "newrating_potential_publish"
  | "hot_search";

export interface WeReadCatalogBook {
  id: string;
  title: string;
  author: string;
  cover: string;
  intro: string;
  category: string;
  rating: number;
  readingCount: number;
  publisher: string;
  rank: number;
}

export interface WeReadCatalogPage {
  items: WeReadCatalogBook[];
  hasMore: boolean;
  nextOffset: number;
  total: number;
}

export interface HackerBookEntry {
  id: string;
  t: string;
  tz?: string;
  st?: string;
  sz?: string;
  w?: string;
  a: string[];
  tp: string[];
  y?: number;
  c?: number;
  u: number;
  ru: number;
  cu: number;
  lr: number;
  q?: number | null;
  s?: number | null;
}

export interface GutenbergResult {
  language?: string;
  id: string;
  title: string;
  author: string;
  format: string;
  coverUrl: string;
  pageUrl: string;
}

export interface QiaomuEbookCandidate {
  id: string;
  title: string;
  author?: string;
  format: string;
  size?: string;
  bytes?: number;
  language?: string;
  year?: string | number;
  coverUrl?: string;
}

export interface CalibreBookItem {
  id: number;
  title: string;
  authors: string;
  relPath: string;
  hasCover: boolean;
  formats: string[];
  preferredFormat: string;
  sizes: Record<string, number>;
  stems: Record<string, string>;
}

export interface KindleConfig {
  mode: "koreader" | "native";
  host: string;
  port: number;
  user: string;
  paired: boolean;
  remoteDir: string;
}

export interface KindleSmtpConfig {
  preset: "qq" | "163" | "gmail" | "outlook" | "custom" | string;
  to: string;
  from: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: "auto" | "tls" | "starttls" | string;
  checkContent: boolean;
}

export interface KindleSmtpStatus {
  config: KindleSmtpConfig;
  hasPassword: boolean;
}

export interface KindleSmtpSendResult {
  ok: boolean;
  blockedByCheck?: boolean;
  warnings?: string[];
  fileName?: string;
  to?: string;
  latencyMs?: number;
}

export interface WeReadUploadAccount {
  loggedIn: boolean;
  vid: string;
  name: string;
}

export interface WeReadUploadQrStart {
  sessionId: string;
  qrDataUrl: string;
  expiresAt: number;
}

export interface WeReadUploadQrPoll {
  status: "pending" | "ok" | "need_otp" | "otp_mismatch" | "expired" | "declined";
  account?: WeReadUploadAccount;
  error?: string;
}

export interface WeReadUploadTask {
  taskId: string;
  bookId: string;
  fileName: string;
  stage:
    | "prepare"
    | "upload"
    | "process"
    | "done"
    | "error"
    | "cancelled"
    | "session_expired"
    | "verification_required";
  sent: number;
  total: number;
  attempt: number;
  attempts: number;
  remoteBookId?: string | null;
  alreadyExisted: boolean;
  error?: string | null;
  cancelled: boolean;
}

export interface BookPluginManifest {
  schemaVersion: number;
  id: string;
  name: string;
  version: string;
  description: string;
  homepage: string;
  author: string;
  license: string;
  kind: string;
  runtime: {
    binaryName: string;
    detectInPath: boolean;
    githubRelease?: {
      repo: string;
      tag: string;
      checksumsAsset?: string;
      assets: Record<string, string>;
      binaryPathInArchive?: string;
    };
  };
  auth?: {
    checkArgs: string[];
    loginTerminalCommand?: string;
    loginHint?: string;
  };
}

export interface InstalledBookPlugin {
  manifest: BookPluginManifest;
  manifestUrl: string;
  binaryPath: string;
  binarySource: "managed" | "system" | "custom" | string;
  installedVersion: string;
  enabled: boolean;
  installedAt: number;
}

export interface BookPluginPreview {
  manifest: BookPluginManifest;
  manifestUrl: string;
  platform: string;
  alreadyInstalled: boolean;
  detectedPathBinary?: string | null;
  release: {
    ok: boolean;
    repo?: string;
    tag?: string;
    assetName?: string;
    assetUrl?: string;
    assetSize?: number;
    hasChecksumVerification?: boolean;
    error?: string;
  };
}

export interface BookPluginStatus {
  ok: boolean;
  loggedIn: boolean;
  authRequired?: boolean;
  binaryVersion?: string;
  accountName?: string;
  accountEmail?: string;
  quotaUsed?: number | null;
  quotaLimit?: number | null;
  quotaRemaining?: number | null;
  error?: string;
}

export interface OpdsCatalog {
  id: string;
  name: string;
  url: string;
  username: string;
  hasPassword?: boolean;
  enabled: boolean;
  createdAt: number;
}

export interface ExternalBookCandidate {
  localBookId?: string;
  id: string;
  title: string;
  authors: string[];
  year: string;
  language: string;
  format: string;
  size: string;
  coverUrl: string;
  publisher: string;
  description: string;
  downloadUrl: string;
  sourceId: string;
  sourceName: string;
  sourceKind: "plugin" | "opds" | string;
}

export interface MacOsVoiceItem {
  id: string;
  name: string;
  friendlyName?: string;
  lang: string;
  quality: "premium" | "enhanced" | "standard";
  sample: string;
}

export interface RecommendedItem {
  id: string;
  kind: "article" | "media" | "book";
  sourceId: string;
  sourceName: string;
  title: string;
  titleZh?: string | null;
  summary: string;
  cover?: string | null;
  publishedTs: number;
  durationSec?: number | null;
  progress: number;
  hasRewrite: boolean;
  hasTranslation: boolean;
  isBookmarked: boolean;
  score: number;
  reasonCode?: string | null;
  reasonSubject?: string | null;
  reasonTag: string;
  reasonDetail: string;
  serendipity: boolean;
  isExternal?: boolean;
  actionKind?: "preview_rss" | "preview_media" | "discover_book" | null;
  actionUrl?: string | null;
}

export interface RecommendFeedPayload {
  items: RecommendedItem[];
  coldStart: boolean;
  signalCount: number;
  topTopics: string[];
  computedMs: number;
  poolSize?: number;
  cycled?: boolean;
}

export interface BriefingDeepItem {
  id: string;
  title: string;
  titleOrig?: string | null;
  sourceId: string;
  sourceName: string;
  tag: string;
  slotNote: string;
  minutes: number;
  hook: string;
  why: string;
  image?: string | null;
  isRead: boolean;
  isExternal?: boolean;
  publishedTs: number;
}

export interface BriefingQuickItem {
  id: string;
  articleIds: string[];
  group: string;
  headline: string;
  headlineOrig?: string | null;
  summary: string;
  image?: string | null;
  sources: string[];
  mergedCount: number;
  isRead: boolean;
  isExternal?: boolean;
  publishedTs: number;
}

export interface BriefingHotItem {
  id: string;
  headline: string;
  headlineOrig?: string | null;
  sourceName: string;
  publishedTs: number;
}

export interface DailyBriefingPayload {
  date: string;
  weekday: string;
  issueNumber: number;
  headline: string;
  subhead: string;
  scannedCount: number;
  newsletterCount?: number;
  generatedByAi: boolean;
  missingTranslations?: number;
  modelName?: string | null;
  aiError?: string | null;
  profileSummary: string;
  deepReads: BriefingDeepItem[];
  briefs: BriefingQuickItem[];
  hotNews?: BriefingHotItem[];
  availableDates?: string[];
}

export type BriefingVideoFormat = "fast_vertical" | "fast_landscape" | "full_edition";
export type BriefingVideoVisualStyle = "editorial_paper" | "editorial_ink" | "modern_news" | "auto";

export interface BriefingPrewarmedImage {
  url: string;
  localPath: string;
  localUrl: string;
  width: number;
  height: number;
  orientation: "landscape" | "portrait" | "square" | string;
  caption: string;
  sourceName: string;
}

export interface BriefingPrewarmedAssets {
  date: string;
  issueNumber: number;
  items: Record<string, BriefingPrewarmedImage[]>;
  cachedCount: number;
}

export interface BriefingVideoSceneDetail {
  id: string;
  headline: string;
  narration: string;
  subtitlePrimary: string;
  subtitleSecondary?: string;
  shot: string;
  startSec: number;
  endSec: number;
  itemId?: string | null;
  sourceCredit?: string | null;
  chapterLabel?: string | null;
  imageRefs: string[];
  thumbUrl?: string;
}

export interface BriefingVideoSocialCopy {
  xhs?: string;
  douyin?: string;
  channels?: string;
  x?: string;
  bilibili?: string;
  tags?: string[];
}

export interface BriefingVideoVariant {
  key: string;
  jobId: string;
  format: BriefingVideoFormat | string;
  aspectRatio: "9:16" | "3:4" | "16:9" | "1:1" | string;
  title: string;
  mp4Path: string;
  mp4Url: string;
  posterPath: string;
  posterUrl: string;
  kitPath: string;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  bilingual: boolean;
  productionMode: string;
  createdAt: number;
  briefingFingerprint: string;
  singleItemId?: string | null;
  selectedItemIds: string[];
  warning?: string | null;
  scenes: BriefingVideoSceneDetail[];
  social: BriefingVideoSocialCopy;
  referenceList: string;
}

export interface BriefingVideoActiveJob {
  jobId: string;
  status: "running" | "done" | "error" | "cancelled";
  stage: string;
  message: string;
  progress: number;
  previewPath?: string | null;
  error?: string | null;
}

export interface BriefingVideoState {
  date: string;
  briefingFingerprint: string;
  isStale: boolean;
  activeJob: BriefingVideoActiveJob | null;
  variants: BriefingVideoVariant[];
}

export interface BriefingVideoBrandOutro {
  enabled: boolean;
  hostName: string;
  slogan: string;
  showSipColophon: boolean;
}

export interface BriefingVideoPrefs {
  format: BriefingVideoFormat;
  aspectRatio: "9:16" | "3:4" | "16:9" | "1:1";
  visualStyle: BriefingVideoVisualStyle;
  useSourceImages: boolean;
  enableKeyArt: boolean;
  showSourceBadge: boolean;
  showSubtitles: boolean;
  bilingualSubtitles: boolean;
  ttsVoice: string;
  autoPrebuildDaily: boolean;
  brandOutro: BriefingVideoBrandOutro;
}

export interface StartBriefingVideoParams {
  date?: string;
  format?: BriefingVideoFormat;
  aspectRatio?: "9:16" | "3:4" | "16:9" | "1:1";
  visualStyle?: BriefingVideoVisualStyle;
  creativeHint?: string; // 仅当次新建。放映室重绘仍用 reuseAction.creativeHint。
  singleItemId?: string | null;
  selectedItemIds?: string[];
  aiOverrideItemIds?: string[];
  useSourceImages?: boolean;
  enableKeyArt?: boolean;
  showSourceBadge?: boolean;
  showSubtitles?: boolean;
  bilingualSubtitles?: boolean;
  ttsVoice?: string;
  brandOutro?: BriefingVideoBrandOutro;
  reuseAction?: {
    mode: "reshoot" | "reframe" | "restyle" | "refine";
    sourceJobId: string;
    creativeHint?: string;
    aspectRatio?: "9:16" | "3:4" | "16:9" | "1:1";
    sceneIndex?: number;
    refineInstruction?: string;
  };
}

export interface XSyncAccount {
  accountHandle: string;
  displayName: string;
  lastSyncedAt: number;
  lastSource: string;
  totalSynced: number;
  lastError?: string | null;
}

export interface XTombstone {
  tweetId: string;
  accountHandle: string;
  authorHandle: string;
  titlePreview: string;
  url: string;
  deletedAt: number;
}

export interface XPendingUnbookmark {
  tweetId: string;
  accountHandle: string;
  authorHandle: string;
  titlePreview: string;
  queuedAt: number;
  attempts: number;
  lastError?: string | null;
}

export interface XSyncSettings {
  autoArchiveLinks: boolean;
  allowRemoteUnbookmark: boolean;
  apiAutoSync: boolean;
  apiSyncIntervalMin: number;
  apiClientId: string;
  apiUserId: string;
  apiUsername: string;
  timelinePreferOfficialApi?: boolean;
}

export interface XBookmarksStatus {
  ok: boolean;
  total: number;
  unread: number;
  tombstoneCount: number;
  accounts: XSyncAccount[];
  folders: { name: string; count: number }[];
  pendingUnbookmarks: XPendingUnbookmark[];
  settings: XSyncSettings;
  nativeXConnected?: boolean;
  nativeXMask?: string;
  nativeXCircuitOpen?: boolean;
  nativeXCircuitRemainingSecs?: number;
  nativeXCircuitReason?: string;
  apiConnected: boolean;
  oauthRedirectUri: string;
  localBridge: {
    url: string;
    port: number;
    token: string;
    ingestUrl: string;
  };
}

export type StatsRange = "week" | "month" | "year" | "all";

export interface StatsHeatmapDay {
  day: string;
  future: boolean;
  totalSec: number;
  mediaSec: number;
  bookSec: number;
  articleSec: number;
  socialSec: number;
  vocabReviews: number;
  vocabAdded: number;
  vocabWords: string[];
  highlights: number;
  articlesRead: number;
  socialRead: number;
  score: number;
  items: { kind: string; title: string }[];
}

export interface StatsTopSource {
  id: string;
  itemId?: string | null;
  kind: "media" | "book" | "article" | "social" | "vocab" | string;
  title: string;
  subtitle: string;
  cover?: string | null;
  seconds: number;
  count: number;
  done: number;
  badge: string;
}

export interface StatsOverviewPayload {
  range: StatsRange;
  hasAnyData: boolean;
  totals: {
    totalSeconds: number;
    mediaSeconds: number;
    bookSeconds: number;
    articleSeconds: number;
    socialSeconds: number;
    vocabSeconds: number;
    foreignSeconds: number;
    translatedSeconds: number;
    episodesHeard: number;
    episodesFinished: number;
    booksActive: number;
    booksFinished: number;
    wereadBooks: number;
    articlesRead: number;
    socialRead: number;
    bookmarks: number;
    highlights: number;
    estimatedForeignWords: number;
    outputPerHour: number;
  };
  streak: {
    current: number;
    best: number;
    vocab: number;
    activeDays: number;
  };
  modalities: { id: string; label: string; seconds: number; count: number; pct: number }[];
  topSources: StatsTopSource[];
  clock: {
    hours: number[];
    mediaHours: number[];
    readHours: number[];
    peakHour: number;
    weekdayAvg: number;
    weekendAvg: number;
  };
  facts: { big: string; tag: string; line: string }[];
  topics: { name: string; seconds: number; pct: number }[];
  earsWeeks: { label: string; total: number; plain: number }[];
  vocab: {
    total: number;
    mastered: number;
    due: number;
    streak: number;
    weekReviews: number;
    retention: number | null;
  };
  heatmap: StatsHeatmapDay[];
  portrait?: string | null;
}

export type StreamModality = "all" | "article" | "social" | "media";

export type MediaSortOrder = "desc" | "asc";

export interface EpisodeMonthCount {
  month: string;
  count: number;
}

export type ClipsMixedItem =
  | { kind: "article"; key: string; sortTs: number; article: RssArticle }
  | { kind: "episode"; key: string; sortTs: number; episode: MediaEpisode };

export type VisitHistoryKind = "article" | "podcast" | "video" | "book";

export interface VisitHistoryCounts {
  all: number;
  article: number;
  podcast: number;
  video: number;
  book: number;
  unfinished: number;
}

export interface VisitHistoryItem {
  itemKey: string;
  kind: VisitHistoryKind;
  itemId: string;
  title: string;
  sourceName: string;
  sourceId: string;
  coverUrl: string;
  link: string;
  origin: string;
  visitedAt: number;
  progress: number;
  positionSec: number;
  durationSec: number;
  page: number;
  totalPages: number;
  chapter: string;
  completed: boolean;
  isBookmarked: boolean;
  summary?: string;
}

export interface VisitHistoryListResponse {
  items: VisitHistoryItem[];
  total: number;
  hasMore: boolean;
  counts: VisitHistoryCounts;
}

export type ChannelSelection =
  | { mode: "all"; label: string }
  | { mode: "clips"; label: string }
  | { mode: "history"; label: string }
  | { mode: "discover"; tab?: string; label: string }
  | { mode: "walk"; label: string }
  | { mode: "recommend"; label: string }
  | { mode: "assistant"; label: string }
  | { mode: "stats"; label: string }
  | { mode: "qiaomu"; fromWalk?: boolean; divider?: string; sourceId?: string; label: string }
  | { mode: "personal"; groupName?: string; feedId?: string; label: string }
  | { mode: "social"; feedId?: string; platform?: string; label: string }
  | { mode: "obsidian"; sourceId?: string; label: string }
  | { mode: "x_bookmarks"; folder?: string; label: string }
  | { mode: "bookmarks"; label: string }
  | { mode: "books"; filter?: "all" | "reading" | "serial" | "unread" | "finished" | "highlighted"; label: string }
  | { mode: "book-reader"; bookId: string; targetCfi?: string; targetPage?: number; label: string }
  | { mode: "media"; fromWalk?: boolean; showId?: string; collection?: "link" | "local" | "imported"; label: string }
  | { mode: "highlights"; label: string }
  | { mode: "vocab"; wordId?: string; label: string }
  | { mode: "plugins"; tab?: PluginMarketplaceTab; category?: string; label: string }
  | { mode: "comics"; pluginId?: string; label: string }
  | { mode: "comic-reader"; label: string }
  | { mode: "plugin-catalog"; pluginId: string; path?: string; label: string }
  | { mode: "luminary"; personId: string; label: string }
  | { mode: "settings"; section?: SettingsSectionId; subTab?: string; label: string };

// ── Desktop Community Plugin Marketplace (sip-plugin/v2.2) ───────────────────
export type PluginMarketplaceTab = "browse" | "installed" | "build" | "registries";
export type PluginRuntime = "recipe" | "js-sandbox" | "cli-json";
export type PluginCapability =
  | "exporter"
  | "catalog"
  | "feed"
  | "importer"
  | "sync"
  | "comic"
  | "translator"
  | "assistant_tool"
  | "hook";
export type PluginFsScope = "none" | "user-picked-dir";
export type PluginSettingFieldKind =
  | "string"
  | "url"
  | "number"
  | "textarea"
  | "secret"
  | "directory"
  | "boolean"
  | "select"
  | "multi-select"
  | "tags";

export interface PluginPermissions {
  domains: string[];
  localNetwork: boolean;
  fs: PluginFsScope;
  secrets: string[];
  dataScopes: string[];
}

export interface PluginSettingOption {
  value: string;
  label: string;
}

export interface PluginSettingFieldSpec {
  key: string;
  label: string;
  description: string;
  kind: PluginSettingFieldKind;
  required?: boolean;
  default?: unknown;
  placeholder?: string;
  options?: PluginSettingOption[];
  dynamicOptionsAction?: string;
}

export type PluginCatalogLayout = "list" | "grid" | "bookshelf" | "gallery";
export type PluginCatalogCoverAspect = "book" | "portrait" | "square" | "landscape" | "auto";
export type PluginCatalogCardStyle = "side-cover" | "top-cover" | "compact";

export interface PluginCatalogViewConfig {
  layout?: PluginCatalogLayout | "auto" | "editorial" | "shelf";
  defaultLayout?: PluginCatalogLayout | "auto" | "editorial" | "shelf";
  coverAspect?: PluginCatalogCoverAspect;
  coverFit?: "cover" | "contain";
  cardStyle?: PluginCatalogCardStyle;
  columns?: "auto" | 2 | 3 | 4;
  searchPlaceholder?: string;
  emptyTitle?: string;
  emptyHint?: string;
  primaryActionLabel?: string;
  showUnimportedFilter?: boolean;
  showLayoutSwitcher?: boolean;
}

export interface PluginManifestV2 {
  icon?: string;
  schemaVersion: number;
  protocolVersion?: string;
  minSipVersion?: string;
  fundingUrl?: string;
  hookEvents?: string[];
  id: string;
  name: string;
  tagline: string;
  description: string;
  version: string;
  author: string;
  license: string;
  homepage: string;
  repository: string;
  category: string;
  runtime: PluginRuntime;
  entry: string;
  capabilities: PluginCapability[];
  exportTargets: string[];
  mobileCompatible: boolean;
  tags: string[];
  permissions: PluginPermissions;
  settingsSchema: PluginSettingFieldSpec[];
  catalog?: PluginCatalogViewConfig;
}

export interface PluginRegistryEntry {
  icon?: string;
  id: string;
  protocolVersion?: string;
  minSipVersion?: string;
  fundingUrl?: string;
  hookEvents?: string[];
  name: string;
  tagline: string;
  description: string;
  version: string;
  author: string;
  repository: string;
  homepage: string;
  license: string;
  category: string;
  runtime: PluginRuntime;
  capabilities: PluginCapability[];
  exportTargets: string[];
  mobileCompatible: boolean;
  permissions: PluginPermissions;
  manifestUrl: string;
  scriptUrl?: string | null;
  sha256: string;
  updatedAt: string;
  tags: string[];
  officialStarter?: boolean;
  registryId: string;
  registryName: string;
  views: number;
  installs: number;
}

export interface PluginRegistrySource {
  id: string;
  name: string;
  url: string;
  statsUrl?: string | null;
  enabled: boolean;
  builtin: boolean;
  lastSyncedAt?: number | null;
  lastError?: string | null;
  pluginCount: number;
}

export interface InstalledPluginV2 {
  manifest: PluginManifestV2;
  enabled: boolean;
  installedAt: number;
  updatedAt: number;
  sourceKind: string;
  sourceRef: string;
  sha256: string;
  hasUpdate: boolean;
  latestVersion?: string | null;
  settings: Record<string, unknown>;
  configuredSecrets: string[];
  lastStatus?: string | null;
}

export interface PluginSafeModeState {
  safeMode: boolean;
  consentedAt?: number | null;
}

export interface PluginValidationReport {
  valid: boolean;
  errors: string[];
  warnings: string[];
  sha256: string;
  manifest?: PluginManifestV2 | null;
  scriptBytes: number;
}

export interface PluginExecutionResult {
  ok: boolean;
  data: Record<string, unknown>;
  logs: string[];
  elapsedMs: number;
}

export interface PluginCatalogBreadcrumb {
  label: string;
  path: string;
}

export interface PluginCatalogMetaField {
  label: string;
  value: string;
}

export interface PluginCatalogGalleryImage {
  url: string;
  caption?: string;
}

export interface PluginCatalogVariant {
  id: string;
  label: string;
  format?: string;
  size?: string;
}

export interface PluginCatalogItemAction {
  id?: string;
  label: string;
  webUrl?: string;
  copyText?: string;
  actionId?: string;
  payload?: Record<string, unknown>;
}

export interface PluginCatalogPageAction {
  id: string;
  label: string;
  actionId: string;
  payload?: Record<string, unknown>;
  variant?: "secondary" | "ghost";
}

export interface PluginCatalogSection {
  id: string;
  title: string;
  subtitle?: string;
  viewAllPath?: string;
  viewAllLabel?: string;
  layout?: "row" | "bookshelf" | "grid" | "list";
  items: PluginCatalogItem[];
}

export interface PluginCatalogTab {
  id: string;
  label: string;
  path: string;
  badge?: string;
}

export interface PluginCatalogFilterOption {
  value: string;
  label: string;
}

export interface PluginCatalogFilterSpec {
  key: string;
  label: string;
  defaultValue?: string;
  options: PluginCatalogFilterOption[];
}

export interface PluginCatalogSortOption {
  value: string;
  label: string;
}

export interface PluginCatalogHero {
  title?: string;
  subtitle?: string;
  badge?: string;
  coverUrl?: string;
  stats?: Array<{ label: string; value: string }>;
  action?: {
    label: string;
    path?: string;
    webUrl?: string;
    actionId?: string;
    payload?: Record<string, unknown>;
  };
}

export interface PluginCatalogNotice {
  tone?: "info" | "warning" | "success";
  text: string;
  actionLabel?: string;
  action?: "open-settings" | "refresh" | "open-url" | "catalog-action";
  url?: string;
  actionId?: string;
  payload?: Record<string, unknown>;
}

export interface PluginCatalogActionResult {
  ok?: boolean;
  message?: string;
  toast?: string;
  refresh?: boolean;
  navigatePath?: string;
  searchQuery?: string;
  openUrl?: string;
  copyText?: string;
  patchItem?: Partial<PluginCatalogItem> & { id?: string };
  notice?: PluginCatalogNotice | null;
  hero?: PluginCatalogHero | null;
}

export interface PluginCatalogItem {
  id: string;
  name: string;
  title?: string;
  isFolder: boolean;
  path?: string;
  size?: string;
  format?: string;
  supported?: boolean;
  author?: string;
  description?: string;
  downloadUrl?: string;
  coverUrl?: string;
  gallery?: Array<string | PluginCatalogGalleryImage>;
  rating?: string | number;
  variants?: PluginCatalogVariant[];
  actions?: PluginCatalogItemAction[];
  actionLabel?: string;
  detailNotice?: PluginCatalogNotice;
  subtitle?: string;
  summary?: string;
  reason?: string;
  language?: string;
  badge?: string;
  tags?: string[];
  year?: number;
  formats?: string[];
  publishedAt?: string;
  stats?: string;
  webUrl?: string;
  itemCount?: number;
  meta?: PluginCatalogMetaField[];
}

export interface PluginCatalogListData {
  path?: string;
  title?: string;
  subtitle?: string;
  layout?: "auto" | "editorial" | "grid" | "shelf" | PluginCatalogLayout;
  view?: PluginCatalogViewConfig;
  searchPlaceholder?: string;
  tabs?: PluginCatalogTab[];
  sections?: PluginCatalogSection[];
  pageActions?: PluginCatalogPageAction[];
  filters?: PluginCatalogFilterSpec[];
  sortOptions?: PluginCatalogSortOption[];
  hero?: PluginCatalogHero;
  notice?: PluginCatalogNotice;
  breadcrumbs?: PluginCatalogBreadcrumb[];
  items: PluginCatalogItem[];
  hasMore?: boolean;
  nextCursor?: string | null;
}

export interface PluginRunLogEntry {
  ts?: number;
  timestamp?: number;
  pluginId: string;
  action: string;
  durationMs: number;
  ok: boolean;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export interface PluginAssistantTool {
  pluginId: string;
  pluginName?: string;
  name: string;
  title?: string;
  description?: string;
  inputHint?: string;
}

export interface PluginTermLookupResult {
  term?: string;
  summary?: string;
  phonetic?: string;
  definitions?: string[];
  examples?: string[];
  message?: string;
}

export interface CbzManifestPage {
  index: number;
  name: string;
  url: string;
  width?: number;
  height?: number;
}

export interface CbzManifestResponse {
  bookId: string;
  title?: string;
  pageCount: number;
  pages: CbzManifestPage[];
}

// ── Personal Learning Assistant (Personas, Layered Memory & Heartbeat) ───────
export type AssistantReplyLength = "concise" | "balanced" | "detailed";

export type AssistantStyleTraitId =
  | "conclusion_first"
  | "counter_view"
  | "no_fluff"
  | "link_notes"
  | "keep_terms"
  | "actionable";

export interface AssistantPreset {
  id: string;
  defaultName: string;
  avatar: string;
  tag: string;
  greeting: string;
  defaultPrompt?: string;
}

export interface AssistantPersonaOverride {
  name?: string;
  avatar?: string;
  customPrompt?: string;
  replyLength?: AssistantReplyLength | "";
  styleTraits?: AssistantStyleTraitId[];
  providerId?: string;
  model?: string;
}

export interface AssistantCustomPersona {
  id: string;
  name: string;
  avatar: string;
  templateId?: string;
  tag: string;
  customPrompt: string;
  replyLength?: AssistantReplyLength;
  styleTraits?: AssistantStyleTraitId[];
  providerId?: string;
  model?: string;
}

export interface AssistantConfig {
  privateSessions?: string[];
  onboarded: boolean;
  activePersonaId: string;
  personas: Record<string, AssistantPersonaOverride>;
  customPersonas?: AssistantCustomPersona[];
  heartbeatEnabled: boolean;
  learningHistoryEnabled?: boolean;
  crossSessionEnabled?: boolean;
  quietHoursStart: number;
  quietHoursEnd: number;
  dailyProactiveCap: number;
  unreadProactiveStreak: number;
  lastHeartbeatAt: number;
  lastDailyPickDate: string;
  lastDailyLogDate: string;
  lastWeeklySummaryWeek: string;
  proactiveCountDate: string;
  proactiveCountToday: number;
}

export interface AssistantActivePersona {
  id: string;
  name: string;
  avatar: string;
  tag: string;
  greeting: string;
  templateId?: string;
  providerId?: string;
  model?: string;
}

export interface AssistantPracticeMaterial {
  kind: "highlight" | "vocab";
  id: string;
  title: string;
  sourceId: string;
  sourceName: string;
  quote: string;
  note?: string;
  translation?: string;
  cue?: string;
  attempt?: string;
}

export interface AssistantPassage {
  id: string;
  title: string;
  sourceId: string;
  sourceName: string;
  quote: string;
}

export type AssistantStudy =
  | ({ kind: "passage" } & AssistantPassage)
  | { kind: "pair"; first: AssistantPassage; second: AssistantPassage }
  | { kind: "practice"; material?: AssistantPracticeMaterial };

export interface AssistantPickCard {
  sourceContext?: { before: string; after: string } | null;
  startQuote?: string | null;
  estimatedMinutes?: number | null;
  sampleOnly?: boolean;
  id: string;
  kind: string;
  sourceId: string;
  sourceName: string;
  title: string;
  titleZh?: string | null;
  summary: string;
  cover?: string | null;
  publishedTs: number;
  durationSec?: number | null;
  progress: number;
  reasonCode?: string | null;
  reasonSubject?: string | null;
  reasonTag: string;
  reasonDetail: string;
  isExternal: boolean;
  actionKind?: string | null;
  actionUrl?: string | null;
  url?: string | null;
}

export interface AssistantToolCall {
  tool: string;
  label: string;
  ok: boolean;
  summary: string;
}

export interface PendingToolAction {
  id: string;
  tool: string;
  label: string;
  summary: string;
  args: Record<string, unknown>;
  status: "pending" | "confirmed" | "cancelled" | "failed" | string;
  resultSummary?: string | null;
}

export interface AssistantAskEffects {
  settingsPatch?: Partial<SipSettings> | null;
  refreshSubscriptions?: boolean;
  refreshBooks?: boolean;
  refreshHighlights?: boolean;
}

export interface AssistantResourceRef {
  key: string;
  kind: "media" | "book" | string;
  id?: string | null;
  url?: string | null;
  sipLink: string;
  platform: string;
  aspect: "square" | "video" | "book" | string;
  title: string;
  titleZh?: string | null;
  subtitle: string;
  cover?: string | null;
  durationSec?: number | null;
  progress: number;
  isExternal: boolean;
  inLibrary: boolean;
  playableAudio: boolean;
  needsEnrich: boolean;
  sourceExcerpt?: string | null;
  sourceStartSec?: number | null;
}

export interface AssistantMemorySource {
  kind: "past" | "recent" | "summary" | "learning" | "profile" | "rules" | "memory" | "library" | "picks" | "study" | "quote";
  sessionId?: string;
  messageId?: string;
  at?: number;
  links?: [string,string][];
  version?: string;
}
export interface AssistantSessionHit {
  sessionId: string;
  messageId: string;
  at: number;
  question: string;
  reply: string;
}

export interface AssistantMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: number;
  model?: string | null;
  personaId?: string | null;
  personaName?: string | null;
  personaAvatar?: string | null;
  kind?: "chat" | "heartbeat_pick" | "heartbeat_summary" | "heartbeat_nudge" | string | null;
  picks?: AssistantPickCard[];
  refs?: AssistantResourceRef[];
  toolCalls?: AssistantToolCall[];
  pendingActions?: PendingToolAction[];
  memorySources?: AssistantMemorySource[];
  memoryDiff?: string | null;
  unread?: boolean;
}

export interface AssistantNextStep {
  key: string;
  mode: "review" | "read" | string;
  signalKind:
    | "due_vocab"
    | "highlight_review"
    | "unfinished_media"
    | "unfinished_book"
    | "recent_clipping"
    | "unread_note"
    | "saved_unread"
    | "recent_highlight_match"
    | string;
  targetKind: "vocab" | "highlight" | "media" | "book" | "article" | string;
  targetId: string;
  revisitKind?: "article" | "media" | "book" | "web" | "highlight" | "vocab" | string | null;
  revisitTimestampSec?: number | null;
  sourceExcerpt?: string | null;
  startQuote?: string | null;
  revisitId?: string | null;
  sourceId: string;
  sourceName: string;
  title: string;
  titleZh?: string | null;
  reasonCode: string;
  reasonCount: number;
  reasonDaysAgo: number;
  reasonDetail?: string | null;
  recallPrompt?: string | null;
  recallAnswer?: string | null;
  recallAnswerZh?: string | null;
  recallNote?: string | null;
  url?: string | null;
  progress: number;
  timestamp: number;
}

export interface XiaowaiItem {
  id: string;
  title: string;
  reason: string;
  quote: string;
  articleId: string;
  signals: string[];
}
export interface XiaowaiReport {
  article?: { chars: number; parts: number };
  answer: string;
  workers: Array<{ personaId: string; name: string; answer: string }>;
  sources?: string[];
}

export interface AssistantSessions {
  returnSession?: string;
  active: string;
  others: { id: string; title: string; updated: number; summary?: string | null }[];
}

export interface AssistantStatePayload {
  sessions?: AssistantSessions;
  config: AssistantConfig;
  activePersona: AssistantActivePersona;
  presets: AssistantPreset[];
  templates?: AssistantPreset[];
  messages: AssistantMessage[];
  unreadCount: number;
  nextStep?: AssistantNextStep | null;
}

export interface AssistantDailyLog {
  date: string;
  content: string;
}

export interface AssistantMemoryFiles {
  memoryVersion?: string;
  assistantMarkdown: string;
  userProfileMarkdown: string;
  memoryMarkdown: string;
  heartbeatMarkdown: string;
  dailyLogs: AssistantDailyLog[];
}

export type ReadingShelfEntry = { id:string; title:string; origin?:string; book?:boolean; line?:string; minutes?:number; fraction?:number };
export type ReadingShelfData = {recent:ReadingShelfEntry[]; short:ReadingShelfEntry[]}

export interface BackupCounts {
  subscriptions: number;
  highlights: number;
  books: number;
  vocab: number;
}

export interface BackupEntry {
  id: string;
  fileName: string;
  createdAt: number;
  appVersion: string;
  reason: "daily" | "pre_upgrade" | "pre_sync" | "manual" | "pre_restore" | string;
  detail: string;
  sizeBytes: number;
  counts: BackupCounts;
}

export interface BackupRestoreNotice {
  ok: boolean;
  restoredAt: number;
  backupId: string;
  backupCreatedAt: number;
  backupReason: string;
  backupDetail: string;
  pausedCloudSync: boolean;
  autoRecoveredFromCorruption: boolean;
  message: string;
}

export interface BackupStatus {
  backupDir: string;
  count: number;
  totalBytes: number;
  maxBackups: number;
  lastBackupAt: number | null;
  backups: BackupEntry[];
  pendingRestore: boolean;
  anomalyWarning: string | null;
  notice: BackupRestoreNotice | null;
}

// ── Luminaries (群星闪耀时 / 榜样人物追踪) ────────────────────────────────────
export type LuminaryDomain =
  | "ai-tech"
  | "business-invest"
  | "builders-thinkers"
  | "leadership-state";

export type LuminaryStatus = "active" | "classic";
export type LuminaryTab = "firsthand" | "observer";
export type LuminaryMediaType = "video" | "podcast" | "article" | "book" | "social";

export interface LuminaryTimelineNode {
  year: string;
  event: string;
}

export interface LuminaryOfficialSource {
  label: string;
  platform: string;
  url: string;
}

export interface LuminaryMetric {
  label: string;
  value: string;
}

export interface LuminaryMentalModel {
  title: string;
  desc: string;
}

export interface LuminaryFeatureChapter {
  heading: string;
  lead?: string | null;
  paragraphs: string[];
  pullQuote?: string | null;
  imageUrl?: string | null;
  imageCaption?: string | null;
}

export interface LuminaryDossier {
  metrics: LuminaryMetric[];
  summary: string[];
  mentalModels: LuminaryMentalModel[];
  mermaidTitle: string;
  mermaidCode: string;
  sourceUrl?: string | null;
  aiGenerated: boolean;
  updatedAt: number;
  featureLead?: string | null;
  featureReadTime?: string | null;
  featureChapters?: LuminaryFeatureChapter[];
}

export interface LuminaryBook {
  title: string;
  titleZh?: string | null;
  author: string;
  year?: number | null;
  relation: "authored" | "about" | "discovered";
  blurb: string;
  coverUrl?: string | null;
  rating?: number | null;
  searchQuery: string;
  source?: string | null;
  detailUrl?: string | null;
}

export interface LuminaryXProfile {
  handle: string;
  name: string;
  bio: string;
  bioZh?: string | null;
  followers: number;
  tweets: number;
  avatarUrl?: string | null;
  url: string;
}

export interface LuminaryXPost {
  id: string;
  text: string;
  textZh?: string | null;
  title: string;
  url: string;
  publishedAt: number;
}

export interface LuminaryBlogPost {
  title: string;
  titleZh?: string | null;
  url: string;
  summary: string;
  summaryZh?: string | null;
  publishedAt: number;
  sourceName: string;
}

export interface LuminaryBlueskyPost {
  text: string;
  textZh?: string | null;
  authorName: string;
  authorHandle: string;
  avatarUrl?: string | null;
  url: string;
  likes: number;
  reposts: number;
  createdAt: string;
}

export interface LuminaryLiveFeed {
  personId: string;
  fetchedAt: number;
  xSignedIn: boolean;
  xHandle?: string | null;
  xProfile?: LuminaryXProfile | null;
  xPosts: LuminaryXPost[];
  blogPosts: LuminaryBlogPost[];
  blueskyPosts: LuminaryBlueskyPost[];
  translationEngine?: string | null;
}

export interface LuminaryAltSource {
  label: string;
  platform: string;
  url: string;
}

export interface LuminaryItem {
  id: string;
  personId: string;
  tab: LuminaryTab;
  mediaType: LuminaryMediaType;
  platform: string;
  title: string;
  titleZh?: string | null;
  url: string;
  thumbnailUrl?: string | null;
  altSources: LuminaryAltSource[];
  authorOrHost?: string | null;
  publishedYear?: number | null;
  publishedAt: number;
  duration?: string | null;
  featured: boolean;
  whyWatch?: string | null;
  takeaways: string[];
  themes: string[];
  curationSource: "editorial" | "auto" | "user";
  createdAt: number;
}

export interface LuminaryArchiveSource {
  kind: "qiaomu_archive" | "silicon_valley_tech" | "jensentalks" | string;
  baseUrl: string;
  label: string;
  lang: string;
}

export interface LuminaryArchiveEpisode {
  id: string;
  personId: string;
  dedupKey: string;
  sourceKind: string;
  slug?: string | null;
  youtubeId?: string | null;
  title: string;
  titleZh?: string | null;
  channel?: string | null;
  dateStr?: string | null;
  year?: number | null;
  durationSec?: number | null;
  kind?: string | null;
  tags: string[];
  description?: string | null;
  url: string;
  thumbnailUrl?: string | null;
  deepreadUrl?: string | null;
  transcriptUrl?: string | null;
  hasTranscript: boolean;
  hasDeepread: boolean;
  isPick: boolean;
  pickWhy?: string | null;
  pickWhyZh?: string | null;
}

export interface LuminaryArchiveQuote {
  id: string;
  personId: string;
  textEn: string;
  textZh?: string | null;
  year?: number | null;
  dateStr?: string | null;
  kind?: string | null;
  sourceTitle?: string | null;
  sourceUrl?: string | null;
  youtubeId?: string | null;
  timestampSec?: number | null;
}

export interface LuminaryArchivePrediction {
  id: string;
  personId: string;
  claimEn: string;
  claimZh?: string | null;
  quoteEn?: string | null;
  saidDate?: string | null;
  deadline?: string | null;
  status: "kept" | "late" | "missed" | "open" | string;
  topic?: string | null;
  outcomeEn?: string | null;
  outcomeZh?: string | null;
  sourceTitle?: string | null;
  sourceUrl?: string | null;
  isAuto: boolean;
}

export interface LuminaryArchiveTheme {
  key: string;
  title: string;
  titleEn?: string | null;
  intro: string;
  count: number;
  peakYear?: number | null;
  freqByYear: [number, number][];
}

export interface LuminaryArchiveEssay {
  id: string;
  title: string;
  titleZh?: string | null;
  stance: "tribute" | "philosophy" | "criticism" | "essay" | string;
  summary?: string | null;
  url: string;
  sourceLabel?: string | null;
  publishedDate?: string | null;
}

export interface LuminaryArchiveMentionedBook {
  title: string;
  titleZh?: string | null;
  author?: string | null;
  year?: number | null;
  note?: string | null;
  quoteEn?: string | null;
  episodeTitle?: string | null;
  episodeUrl?: string | null;
  coverUrl?: string | null;
  detailUrl?: string | null;
  mentionCount?: number | null;
  searchQuery: string;
}

export interface LuminaryArchiveMentionedMovie {
  title: string;
  titleZh?: string | null;
  meta?: string | null;
  note?: string | null;
  quoteEn?: string | null;
  episodeTitle?: string | null;
  episodeUrl?: string | null;
  posterUrl?: string | null;
  detailUrl?: string | null;
}

export interface LuminaryArchiveSummary {
  personId: string;
  syncedAt: number;
  totalEpisodes: number;
  totalDeepreads: number;
  totalTranscripts: number;
  totalQuotes: number;
  totalPredictions: number;
  totalAutoPredictions: number;
  totalThemes: number;
  totalEssays: number;
  totalMentionedBooks: number;
  totalMentionedMovies: number;
  sources: LuminaryArchiveSource[];
  themes: LuminaryArchiveTheme[];
  essays: LuminaryArchiveEssay[];
  mentionedBooks: LuminaryArchiveMentionedBook[];
  mentionedMovies: LuminaryArchiveMentionedMovie[];
  years: number[];
  kinds: string[];
  topTags: [string, number][];
}

export interface LuminaryArchiveTranscriptSegment {
  sec: number;
  text: string;
}

export interface LuminaryArchiveContent {
  mode: "deepread" | "transcript";
  title: string;
  titleZh?: string | null;
  markdown?: string | null;
  segments: LuminaryArchiveTranscriptSegment[];
  videoUrl?: string | null;
  sourceUrl?: string | null;
  cached?: boolean;
}

export interface LuminaryEntityCandidate {
  qid: string;
  name: string;
  nameEn: string;
  aliases: string[];
  description: string;
  birthYear?: number | null;
  deathYear?: number | null;
  status: "active" | "classic";
  domain: LuminaryDomain;
  avatarUrl?: string | null;
  officialSources: LuminaryOfficialSource[];
  sitelinks: number;
  inCloud: boolean;
  localId?: string | null;
}

export interface LuminaryLocalMentions {
  personId: string;
  articles: {
    id: string;
    title: string;
    feedTitle: string;
    url: string;
    publishedAt: number;
    read: boolean;
    starred: boolean;
  }[];
  books: {
    id: string;
    title: string;
    author: string;
    format: string;
    progress?: number | null;
    highlightCount: number;
  }[];
}

export interface LuminarySummary {
  id: string;
  slug: string;
  name: string;
  nameEn: string;
  aliases: string[];
  tagline: string;
  domain: LuminaryDomain;
  status: LuminaryStatus;
  origin: "official" | "custom";
  avatarUrl?: string | null;
  signatureQuote?: string | null;
  themes: string[];
  followed: boolean;
  followedAt: number;
  firsthandCount: number;
  observerCount: number;
  featuredCount: number;
  hasArchive?: boolean;
  archiveEpisodeCount?: number;
  qid?: string | null;
  localOnly?: boolean;
  enrichmentLevel?: string;
  updatedAt: number;
}

export interface LuminaryDetail {
  id: string;
  slug: string;
  name: string;
  nameEn: string;
  aliases: string[];
  tagline: string;
  domain: LuminaryDomain;
  status: LuminaryStatus;
  origin: "official" | "custom";
  avatarUrl?: string | null;
  bio: string;
  signatureQuote?: string | null;
  themes: string[];
  timeline: LuminaryTimelineNode[];
  officialSources: LuminaryOfficialSource[];
  dossier?: LuminaryDossier | null;
  books?: LuminaryBook[];
  archiveSources?: LuminaryArchiveSource[];
  followed: boolean;
  followedAt: number;
  cloudVersion: string;
  syncedAt: number;
  qid?: string | null;
  localOnly?: boolean;
  enrichmentLevel?: string;
  updatedAt: number;
  items: LuminaryItem[];
}
