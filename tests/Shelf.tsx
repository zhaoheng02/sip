/**
 * [INPUT]: BookshelfView、应用存储和本地合成书籍。加载默认界面主题。用 setLocale 固定中文断言。
 * [OUTPUT]: 下载后刷新沿用合成微信书架。模拟书单变更、目录重试和文件读取失败。模拟坚果云多目录、同步范围与检查结果。合成公共目录、版本下载与模型原名。模拟离线书目的按需安装。模拟精选书下载与书架刷新。提供三档窗口的续读和新书样本。模拟书源延迟、空结果与失败。为书架测试挂载窗口，记录首屏实际读取过书名的书籍数。
 * [POS]: 只在测试入口替换发现、微信读书、单书策略和存储请求，生产入口不导入它。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
// 原生测试入口固定加载首次体验模块，避免动态分包回引入口。
import "../src/store/firstTouch";
import "../src/store/briefingVideo";
import { mount, signal, Storage, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { applySipAppearance } from "../src/utils/tokens";
import { setLocale } from "nsh/i18n";
import { BookshelfView } from "../src/components/BookshelfView";
import { BookPluginManagerModal } from "../src/components/BookPluginManagerModal";
import { BookSourceManagerModal } from "../src/components/BookSourceManagerModal";
import { WebDavBrowserModal } from "../src/components/WebDavBrowserModal";
import { books, weReadStatus, weReadBooks } from "../src/store/bookStore";
import { posterDraft } from "../src/store/appStore";
import { sipApi } from "../src/api/client";
import type { BookItem, WeReadStatus, HighlightItem, WebDavStatus } from "../src/types";

// 原生宿主按本机语言启动。让中文断言与无头测试一致。
setLocale("zh-CN");
applySipAppearance();

let plans:Record<string,string>={}
sipApi.shelfLists=async <T,>(body:Record<string,unknown>)=>{
  const changes=(body.changes||{}) as Record<string,string>
  const undo=Object.fromEntries(Object.keys(changes).map(k=>[k,plans[k]||'']))
  plans={...plans,...changes}
  for(const key of Object.keys(plans))if(!plans[key])delete plans[key]
  return {values:plans,undo,rev:"receipt"} as T
}
const seen = new Set<string>();
const stats = signal("");
const shelf = Array.from({ length: 923 }, (_, i) => ({
  bookId: "wr" + i,
  get title() {
    seen.add("wr" + i);
    return "云端书 " + i;
  },
  author: "作者",
  category: "文学",
  cover: "",
  readingProgress: 57,
  noteCount: 9,
  reviewCount: 1,
  bookmarkCount: 2,
  finishReading: false,
  readUpdateTime: 0,
  readerLink: "https://weread.qq.com/web/reader/example",
  deepLink: "",
  syncedAt: 0,
}));
weReadStatus.set({
  books: shelf,
  cliTools: {},
  configured: true,
  booksCount: 923,
  maskedKey: "",
  highlightsCount: 0,
  matchedLocalCount: 0,
  keySource: "saved",
  lastSyncAt: 0,
} satisfies WeReadStatus);
// 下载触发 reloadBooks。状态回读必须沿用本窗口的合成书架，避免空库覆盖已关联版本。
sipApi.getWeReadStatus = async () => weReadStatus()!;
books.set(
  Array.from(
    { length: 2000 },
    (_, i) =>
      ({
        id: "local" + i,
        get title() {
          seen.add("local" + i);
          return "本地藏书 " + i;
        },
        author: "作者",
        readingSeconds: 0,
        status: "unread",
        progressFraction: 0,
        highlightCount: 2,
        format: "epub",
        fileSize: 100000,
        syncStatus: i === 1 ? "cloud_only" : "local",
        remotePath: i === 1 ? "cloud1.epub" : "",
      }) as BookItem,
  ),
);
sipApi.getBookDetail=async id=>({
  book:books().find(b=>b.id===id)!,bookUrl:'http://127.0.0.1/book/'+id
} as Awaited<ReturnType<typeof sipApi.getBookDetail>>)
globalThis.fetch=async url=>new Response('x',{status:(String(url).endsWith('/book/local0')||String(url).endsWith('/book/from-opds'))?206:404})
let loads = 0;
let visits = 0;
const wrCalls = signal(0);
let wrOfflineOnce = true;
sipApi.wereadCatalog = async (params) => {
  wrCalls.update((n) => n + 1);
  if (params.action === "search") {
    if (params.query === "offline" && wrOfflineOnce) {
      wrOfflineOnce = false;
      throw new Error("微信读书暂时无法访问");
    }
    return {
      items: [
        {
          id: "wr-s-1",
          title: "微信搜索 " + params.query,
          author: "搜索作者",
          cover: "",
          intro: "匿名搜索命中简介",
          category: "社科",
          rating: 880,
          readingCount: 321,
          publisher: "测试出版社",
          rank: 1,
        },
      ],
      hasMore: false,
      nextOffset: 1,
      total: 1,
    };
  }
  const offset = params.offset ?? 0;
  if (offset > 0) {
    return {
      items: [
        {
          id: "330002",
          title: "置身事内",
          author: "兰小欢",
          cover: "",
          intro: "中国政府与经济发展",
          category: "经济理财",
          rating: 910,
          readingCount: 2800,
          publisher: "上海人民出版社",
          rank: 2,
        },
      ],
      hasMore: false,
      nextOffset: offset + 1,
      total: 2,
    };
  }
  const isRising = params.category === "rising";
  return {
    items: [
      {
        id: isRising ? "330101" : "330001",
        title: isRising ? "飙升榜示例书" : "三体全集（全三册）",
        author: isRising ? "新锐作者" : "刘慈欣",
        cover: "",
        intro: isRising ? "飙升榜测试简介" : "科幻巨著",
        category: isRising ? "文学" : "文学-科幻",
        rating: isRising ? 895 : 930,
        readingCount: isRising ? 1500 : 5000,
        publisher: isRising ? "人民文学出版社" : "重庆出版社",
        rank: 1,
      },
    ],
    hasMore: !isRising,
    nextOffset: 1,
    total: isRising ? 1 : 2,
  };
};
sipApi.hackerbooksFetch = async (kind) => ({
  data: kind === "books" ? [
    { id: "OL1W", t: "静态书目 " + ++loads, q: 1, a: [] },
    { id: "OL2W", t: "未评分新书", a: ["New Author"] },
  ] : [],
});
sipApi.hackerbooksLists = async () => ({ want: ++visits > 1 ? ["OL1W"] : [], read: [] });
// 让旧词比新词晚到，复现连续换词和跨书源返回。
async function searchBooks(query: string) {
  if (query === "slow") await new Promise<void>((resolve) => setTimeout(resolve, 1800));
  if (query === "offline") throw new Error("离线");
  return { results: query === "none" ? [] : [
    { id: query, title: "书目 " + query, author: "作者", format: "epub", coverUrl: "", pageUrl: "" },
  ] };
}
sipApi.gutenbergSearch = async q => q === "Pride and Prejudice"
  ? { results:[{ id:"1342", title:q, author:"Austen, Jane, 1775-1817", format:"epub", coverUrl:"", pageUrl:"" }] }
  : searchBooks(q);
const catalogs = [{ id:"fireside", name:"Fireside Folio", url:"https://firesidefolio.com/opds/catalog",
  enabled:true, username:"", createdAt:0 }];
sipApi.listBookPlugins = async () => ({ plugins:[], opdsCatalogs:catalogs.slice() });
sipApi.discoverLocalOpds = async () => ({found:[]});
sipApi.testOpdsCatalog = async () => ({ok:true,entryCount:1,hasSearch:true});
sipApi.saveOpdsCatalog = async cat => {
  catalogs.push({...catalogs[0],id:cat.name,url:cat.url,name:cat.name});
  return sipApi.listBookPlugins();
};
let firstRecovery = true;
sipApi.searchOpdsCatalog = async (id,term) => {
  if (term === "recover" && firstRecovery) {
    firstRecovery = false;
    throw "合成目录超时";
  }
  return {
  results: id === "fireside" && (term === "Pride and Prejudice" || term === "Lost in Translation" || term === "云端书 0" || term === "recover") ? [{
    id:"a",title:term,authors:["Jane Austen"],language:"English",sourceId:id,sourceKind:"opds",
    sourceName:"Fireside Folio",format:"epub",downloadUrl:"https://firesidefolio.com/opds/catalog/get/se-a/epub",
    year:"",publisher:"",coverUrl:"",description:"",size:"",
  }] : []
  };
};
sipApi.downloadOpdsBook = async file => {
  if (file.id !== "fireside" || !file.downloadUrl.endsWith("/se-a/epub")) throw new Error("错误的书库");
  savedPick = {id:"from-opds",title:file.title,fileName:"a.epub",format:"epub",sourceTag:"local"} as BookItem;
  return {book:savedPick};
};
let savedPick: BookItem | undefined;
sipApi.gutenbergDownload = async (id, title, author) => {
  savedPick = {
    id: "downloaded-" + id, title, author, sourceTag: "gutenberg", format: "epub",
    fileName: title + " (Gutenberg " + id + ").epub",
  } as BookItem;
  return { book: savedPick };
};
sipApi.pickLocalFolder=async ()=>({path:'/synthetic'})
sipApi.shelfFolders=async ()=>[{folder:'分组甲',path:'a.epub'},{folder:'分组甲',path:'b.epub'}]
let failedOnce=false
sipApi.importBookPath=async path=>{
  if(path==='b.epub'&&!failedOnce){failedOnce=true;throw new Error('请重试第二本')}
  return {book:books()[path==='a.epub'?0:1]}
}
sipApi.listBooks = async () => ({
  books: savedPick ? [savedPick, ...books().filter(b => b.id !== savedPick!.id)] : books(),
  bookServer: null!,
});
sipApi.gutenbergCatalogStatus = async () => ({ count: 0, busy: false });
sipApi.installGutenbergCatalog = async () => ({ count: 78572 });
sipApi.bookAliases = async q => ({ aliases: q === "合成外文书" ? ["Lost in Translation"] : [] });
sipApi.qiaomuEbookStatus = async () => ({ activated: true });
sipApi.qiaomuEbookSearch = searchBooks;
sipApi.listBookSources = async () => ({
  sources: [],
  summary: { total: 0, fast: 0, stable: 0, verify: 0, muted: 0 },
});
sipApi.listExploreBookSources = async () => ({
  sources: [],
  hiddenVerifyCount: 0,
});
sipApi.searchBookSources = async (query: string) => {
  if (query === "slow") await new Promise<void>((resolve) => setTimeout(resolve, 1800));
  if (query === "offline") throw new Error("离线");
  return { groups: [], searchedSources: 0, errors: [] };
};
sipApi.setWeReadMode=async(id,mode)=>{
  const bookModes={...weReadStatus()?.bookModes};
  if(mode==="active")delete bookModes[id];
  else bookModes[id]=mode;
  return { bookModes };
};
sipApi.listHighlights = async (kind, q, id) => ({
  highlights: [
    {
      id: "h0",
      sourceId: id,
      quoteOrig: "原句 " + id,
      timeLabel: "第一章",
      note: "读书笔记",
      quoteZh: "",
    } as HighlightItem,
  ],
});
sipApi.fetchWeReadInfo = async () => ({
  intro: "测试简介",
  rating: 93,
  ratingCount: 12,
  publisher: "出版社",
  cover: null,
  category: null,
  readerLink: null,
  deepLink: null,
  translator: null,
  wordCount: 123456,
});
sipApi.fetchWeReadPopular = async (bookId, uid) => ({
  bookId,
  totalCount: uid ? 25 : 976,
  items: Array.from({ length: 20 }, (_, n) => ({
    markText: "金句 " + bookId + " " + uid + " " + n,
    bookmarkId: "p" + n,
    chapterTitle: "第 1 章",
    range: "",
    totalCount: 18324,
  })),
});
sipApi.fetchWeReadChapters = async () => ({ chapters: [{ chapterUid: 139, title: "第 1 章" }] });
let mockWebDav: WebDavStatus = {
  configured: false,
  hasPassword: false,
  syncing: false,
  cloudOnlyCount: 1,
  syncedCount: 1,
  detectedFolders: [
    {
      id: "icloud",
      label: "iCloud 云盘",
      path: "/Users/test/Library/Mobile Documents/com~apple~CloudDocs/SipBooks",
      exists: true,
      bookCount: 2,
    },
  ],
  config: {
    enabled: false,
    mode: "folder",
    localFolder: "",
    localFolderLabel: "",
    preset: "nutstore",
    url: "",
    remoteDir: "/SipBooks",
    username: "",
    autoSync: true,
    onDemandDownload: true,
    lastSyncAt: 0,
    lastRemoteScanAt: 0,
    lastSyncSummary: "",
    lastSyncError: "",
    lastIndexEtag: "",
  },
};
sipApi.getWebDavStatus = async () => mockWebDav;
sipApi.discoverWebDav = async () => ({ rooms:[{name:"sip", marked:true},{name:"SipBooks",marked:false}] });
sipApi.checkWebDav = async ({action}) => action==="start"?{id:"sample",time:1}:{pending:false,received:75,cleaned:true};
sipApi.testWebDav = async () => ({
  ok: true,
  latencyMs: 42,
  rootCreated: false,
  remoteBookCount: 3,
  message: "✓ 连接正常 · 42ms · 发现 3 本已有电子书",
});
sipApi.disconnectWebDav = async () => {
  mockWebDav = {
    ...mockWebDav,
    configured: false,
    hasPassword: false,
    config: { ...mockWebDav.config, enabled: false, url: "", username: "", localFolder: "" },
  };
  return mockWebDav;
};
sipApi.saveWebDavConfig = async (payload) => {
  const nextMode = payload.mode ?? mockWebDav.config.mode;
  const nextLocal = payload.localFolder ?? mockWebDav.config.localFolder;
  const nextUrl = payload.url ?? mockWebDav.config.url;
  const nextUser = payload.username ?? mockWebDav.config.username;
  mockWebDav = {
    ...mockWebDav,
    configured:
      nextMode === "folder" ? Boolean(nextLocal) : Boolean(nextUrl) && Boolean(nextUser),
    hasPassword: mockWebDav.hasPassword || Boolean(payload.password),
    config: {
      ...mockWebDav.config,
      enabled: payload.enabled ?? mockWebDav.config.enabled,
      scopes: payload.scopes ?? mockWebDav.config.scopes,
      mode: nextMode,
      localFolder: nextLocal,
      localFolderLabel: payload.localFolderLabel ?? mockWebDav.config.localFolderLabel,
      preset: payload.preset ?? mockWebDav.config.preset,
      url: nextUrl,
      remoteDir: payload.remoteDir ?? mockWebDav.config.remoteDir,
      username: nextUser,
      autoSync: payload.autoSync ?? mockWebDav.config.autoSync,
      onDemandDownload: payload.onDemandDownload ?? mockWebDav.config.onDemandDownload,
    },
  };
  return mockWebDav;
};
sipApi.syncWebDav = async () => {
  mockWebDav = {
    ...mockWebDav,
    config: { ...mockWebDav.config, lastSyncAt: Date.now(), lastSyncSummary: "已是最新", lastSyncError: "" },
  };
  return {
    report: {
      upToDate: true,
      uploadedBooks: 0,
      downloadedBooks: 0,
      cloudAdded: 0,
      discoveredRemote: 0,
      updatedStates: 0,
      deletedBooks: 0,
      syncedAt: Date.now(),
      summary: "已是最新",
    },
    status: mockWebDav,
  };
};
let pickedRemote = new Set<string>();
sipApi.browseWebDavDir = async (relPath = "") => {
  if (!relPath) {
    return {
      path: "",
      parentPath: null,
      rootLabel: "/SipBooks",
      items: [
        { name: "历史", relPath: "历史", isDir: true, format: "", size: 0, inLibrary: false, localBookId: null },
      ],
    };
  }
  return {
    path: "历史",
    parentPath: "",
    rootLabel: "/SipBooks",
    items: [
      {
        name: "资治通鉴.epub",
        relPath: "历史/资治通鉴.epub",
        isDir: false,
        format: "epub",
        size: 2048000,
        inLibrary: pickedRemote.has("历史/资治通鉴.epub"),
        localBookId: pickedRemote.has("历史/资治通鉴.epub") ? "local0" : null,
      },
    ],
  };
};
sipApi.importWebDavRemoteItems = async (items) => {
  for (const it of items) pickedRemote.add(it.relPath);
  return { importedCount: items.length, books: [], firstBook: null };
};
void (async () => {
  if ((await Storage.getItem("shelf.test.showcase")) !== "1") return;
  const now = Date.now();
  books.update((list) =>
    list.map((b, i) => {
      if (i > 6) return b;
      const patch =
        i <= 3
          ? {
              status: "reading" as const,
              progressFraction: 0.25,
              currentChapter: "第 3 章",
              readingSeconds: 900,
              lastReadAt: now - i * 3_600_000,
              addedAt: now - (i + 1) * 86_400_000,
              highlightCount: i === 0 ? 3 : 0,
              isStarter: false,
            }
          : i === 4
            ? {
                status: "unread" as const,
                progressFraction: 0,
                readingSeconds: 0,
                isStarter: false,
                addedAt: now - 3_600_000,
                lastReadAt: 0,
              }
            : i === 5
              ? {
                  status: "unread" as const,
                  progressFraction: 0,
                  readingSeconds: 0,
                  isStarter: false,
                  addedAt: now - 10 * 86_400_000,
                  lastReadAt: 0,
                }
              : {
                  status: "unread" as const,
                  progressFraction: 0,
                  readingSeconds: 0,
                  isStarter: true,
                  addedAt: now - 1000,
                  lastReadAt: 0,
                };
      return Object.defineProperties(
        { ...b, ...patch },
        { title: Object.getOwnPropertyDescriptor(b, "title")! },
      );
    }),
  );
})();

mount(() => (
  <Window id="main" title="Sip" defaultSize={{ width: 1150, height: 800 }}>
    <BookshelfView />
    <BookSourceManagerModal />
    <BookPluginManagerModal />
    <WebDavBrowserModal />
    <View
      onPress={() => {
        stats.set(String(seen.size));
        seen.clear();
      }}
      testID="reads"
    >
      <Text>读取 {stats()}</Text>
      <Text testID="wr-calls">微信榜请求 {wrCalls()}</Text>
      <Text>{weReadBooks()[0]?.localBookId||''}</Text>
    </View>
    <Text>
      {posterDraft()?.quoteOrig} / {posterDraft()?.episodeTitle}
    </Text>
  </Window>
));
