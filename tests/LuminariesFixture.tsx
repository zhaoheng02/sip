/**
 * [INPUT]: Renders DiscoverLuminariesTab and LuminaryProfileView with deterministic in-memory sipApi stubs.
 * [OUTPUT]: Isolated test fixture for Luminaries.test.tsx (zero disk/network side effects).
 * [POS]: Test fixture in tests/
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import "../src/store/firstTouch";
import "../src/store/briefingVideo";
import { mount, Scroll, Text, View } from "nsh";
import { sipApi } from "../src/api/client";
import { DiscoverLuminariesTab } from "../src/components/DiscoverLuminariesTab";
import { LuminaryProfileView } from "../src/components/LuminaryProfileView";
import { activeChannel } from "../src/store/appStore";
import { followedLuminaries, luminariesList } from "../src/store/luminaries";
import type { LuminaryDetail, LuminaryItem, LuminarySummary } from "../src/types";
import { applySipUiLanguage } from "../src/utils/i18n";
import { applySipAppearance } from "../src/utils/tokens";

applySipAppearance();
applySipUiLanguage("zh-CN");
activeChannel.set({ mode: "discover", tab: "luminaries", label: "探索发现" });

const seedDetails: Record<string, LuminaryDetail> = {
  "sam-altman": {
    id: "sam-altman",
    slug: "sam-altman",
    name: "山姆·奥特曼",
    nameEn: "Sam Altman",
    aliases: ["Sam Altman", "山姆·奥特曼"],
    tagline: "OpenAI CEO · 通用人工智能时代的核心推手",
    domain: "ai-tech",
    status: "active",
    origin: "official",
    avatarUrl: null,
    bio: "前 Y Combinator 总裁、OpenAI 联合创始人兼 CEO。",
    signatureQuote: "复利与独立思考是少数能带来非线性回报的变量。",
    themes: ["AGI 路线图", "创业与杠杆"],
    timeline: [{ year: "2015", event: "联合创立 OpenAI" }],
    officialSources: [
      { label: "维基百科", platform: "wikipedia", url: "https://en.wikipedia.org/wiki/Sam_Altman" },
      { label: "@sama", platform: "x", url: "https://x.com/sama" },
      { label: "Sam Altman Blog", platform: "rss", url: "https://blog.samaltman.com/posts.atom" },
    ],
    dossier: {
      metrics: [
        { label: "代表机构", value: "OpenAI" },
        { label: "关键经历", value: "YC 前总裁" },
        { label: "核心议题", value: "AGI · 算力" },
        { label: "出生年份", value: "1985" },
      ],
      summary: [
        "山姆·奥特曼 19 岁从斯坦福辍学创业，2014 年接任 YC 总裁。",
        "2015 年联合创立 OpenAI，并于 2022 年底推出 ChatGPT。",
      ],
      mentalModels: [
        { title: "指数复利优先", desc: "站在非线性放大曲线上，而非线性出售工时。" },
        { title: "算力与能源底座", desc: "提前布局芯片、电力与核聚变基础设施。" },
      ],
      mermaidTitle: "山姆·奥特曼的复利路径",
      mermaidCode: 'flowchart LR\n  A["Loopt"] --> B["YC"] --> C["OpenAI"]',
      sourceUrl: "https://en.wikipedia.org/wiki/Sam_Altman",
      aiGenerated: false,
      updatedAt: 1,
      featureLead: "他从不是实验室里最懂梯度下降的科学家，却把 AGI 提前推到了普通人的手机屏幕上。",
      featureReadTime: "约 1,757 字 · 5 分钟精读",
      featureChapters: [
        {
          heading: "一、圣路易斯少年与斯坦福的那个决定",
          lead: "在大多数同龄人还在背诵考试提纲的年纪，他已开始校准非线性回报。",
          paragraphs: ["1985 年出生，八岁接触第一台 Macintosh，两度辍学闯入 YC 第一期。"],
          imageUrl: "https://upload.wikimedia.org/wikipedia/commons/d/de/Ilya_Sutskever_and_Sam_Altman_in_TAU.jpg",
          imageCaption: "奥特曼与联合创始人伊利亚·苏茨克维尔",
        },
        {
          heading: "二、YC 掌门人与复利杠杆",
          paragraphs: ["2014 年接替格雷厄姆掌舵 YC，写下《如何获得成功》。"],
          pullQuote: "大多数人高估了一年能做到的事，却低估了坚持十年的指数曲线。",
        },
      ],
    },
    books: [
      {
        title: "The Optimist",
        titleZh: "乐观主义者：山姆·奥特曼与 OpenAI",
        author: "Keach Hagey",
        year: 2025,
        relation: "about",
        blurb: "基于百余位亲历者访谈撰写的深度传记。",
        coverUrl: null,
        rating: 8.6,
        searchQuery: "The Optimist Sam Altman",
        source: "Open Library",
        detailUrl: null,
      },
    ],
    archiveSources: [
      {
        kind: "silicon_valley_tech",
        baseUrl: "https://silicon-valley.tech/altman",
        label: "Sam Altman Archive",
        lang: "en",
      },
    ],
    followed: false,
    followedAt: 0,
    cloudVersion: "2026.12.31-v1",
    syncedAt: 0,
    updatedAt: 1,
    items: [
      {
        id: "sam-lex-419",
        personId: "sam-altman",
        tab: "firsthand",
        mediaType: "video",
        platform: "youtube",
        title: "Lex Fridman #419",
        titleZh: "Lex Fridman #419：董事会风波与 AGI",
        url: "https://www.youtube.com/watch?v=jvqFAi7vkBc",
        thumbnailUrl: "https://i.ytimg.com/vi/jvqFAi7vkBc/hqdefault.jpg",
        altSources: [{ label: "B站中英字幕", platform: "bilibili", url: "https://www.bilibili.com/video/BV1RJ4m1b7wZ" }],
        authorOrHost: "Lex Fridman",
        publishedYear: 2024,
        publishedAt: 1,
        duration: "1h 55m",
        featured: true,
        whyWatch: "首次系统复盘 OpenAI 董事会危机。",
        takeaways: ["— **算力与电力**是硬约束", "安全对齐需要真实部署中的渐进迭代"],
        themes: ["AGI 路线图"],
        curationSource: "editorial",
        createdAt: 1,
      },
      {
        id: "sam-ted-2025",
        personId: "sam-altman",
        tab: "firsthand",
        mediaType: "video",
        platform: "youtube",
        title: "TED2025 Conversation",
        titleZh: "TED2025 对话 Sam Altman",
        url: "https://www.youtube.com/watch?v=5MWT_doo68k",
        thumbnailUrl: "https://i.ytimg.com/vi/5MWT_doo68k/hqdefault.jpg",
        altSources: [],
        authorOrHost: "TED",
        publishedYear: 2025,
        publishedAt: 2,
        duration: "48m",
        featured: true,
        whyWatch: "面向公众最直白的问答场。",
        takeaways: ["智能体成为核心交互形态"],
        themes: ["AGI 路线图"],
        curationSource: "editorial",
        createdAt: 2,
      },
      {
        id: "sam-a16z-next",
        personId: "sam-altman",
        tab: "firsthand",
        mediaType: "video",
        platform: "youtube",
        title: "a16z Interview",
        titleZh: "a16z 专访：AGI 落地路径",
        url: "https://www.youtube.com/watch?v=oXqDllZfe5g",
        thumbnailUrl: "https://i.ytimg.com/vi/oXqDllZfe5g/hqdefault.jpg",
        altSources: [],
        authorOrHost: "a16z",
        publishedYear: 2025,
        publishedAt: 3,
        duration: "46m",
        featured: true,
        whyWatch: "解析模型能力与推理成本的剪刀差。",
        takeaways: ["基础设施决定爆发点"],
        themes: ["AGI 路线图"],
        curationSource: "editorial",
        createdAt: 3,
      },
      {
        id: "sam-essay-ia",
        personId: "sam-altman",
        tab: "firsthand",
        mediaType: "article",
        platform: "web",
        title: "The Intelligence Age",
        titleZh: "智能时代",
        url: "https://ia.samaltman.com/",
        altSources: [],
        authorOrHost: "Sam Altman",
        publishedYear: 2024,
        publishedAt: 4,
        duration: "12m 阅读",
        featured: true,
        whyWatch: "关于 AI 长期图景的宣言式长文。",
        takeaways: ["深度学习持续有效"],
        themes: ["AGI 路线图"],
        curationSource: "editorial",
        createdAt: 4,
      },
      {
        id: "sam-essay-moores",
        personId: "sam-altman",
        tab: "firsthand",
        mediaType: "article",
        platform: "web",
        title: "Moore's Law for Everything",
        titleZh: "万物的摩尔定律",
        url: "https://moores.samaltman.com/",
        altSources: [],
        authorOrHost: "Sam Altman",
        publishedYear: 2021,
        publishedAt: 5,
        duration: "15m 阅读",
        featured: true,
        whyWatch: "探讨 AI 丰裕社会的制度分配。",
        takeaways: ["智力供给曲线外移"],
        themes: ["创业与杠杆"],
        curationSource: "editorial",
        createdAt: 5,
      },
      {
        id: "sam-essay-successful",
        personId: "sam-altman",
        tab: "firsthand",
        mediaType: "article",
        platform: "web",
        title: "How To Be Successful",
        titleZh: "如何获得成功",
        url: "https://blog.samaltman.com/how-to-be-successful",
        altSources: [],
        authorOrHost: "Sam Altman",
        publishedYear: 2019,
        publishedAt: 6,
        duration: "15m 阅读",
        featured: true,
        whyWatch: "13 条关于复利与独立思考的原则。",
        takeaways: ["学会指数复利"],
        themes: ["创业与杠杆"],
        curationSource: "editorial",
        createdAt: 6,
      },
      {
        id: "sam-obs-1",
        personId: "sam-altman",
        tab: "observer",
        mediaType: "article",
        platform: "web",
        title: "Sam Altman Profile",
        titleZh: "深度观察：山姆·奥特曼人物档案",
        url: "https://en.wikipedia.org/wiki/Sam_Altman",
        altSources: [],
        authorOrHost: "Wikipedia",
        publishedYear: 2026,
        publishedAt: 1,
        duration: "15m 阅读",
        featured: false,
        whyWatch: "校准任职时间与履历。",
        takeaways: ["串联 YC 与 OpenAI 阶段"],
        themes: ["创业与杠杆"],
        curationSource: "editorial",
        createdAt: 1,
      },
    ],
  },
  "charlie-munger": {
    id: "charlie-munger",
    slug: "charlie-munger",
    name: "查理·芒格",
    nameEn: "Charlie Munger",
    aliases: ["Charlie Munger", "芒格"],
    tagline: "伯克希尔·哈撒韦前副主席 · 多元思维模型集大成者",
    domain: "business-invest",
    status: "classic",
    origin: "official",
    avatarUrl: null,
    bio: "巴菲特相伴半世纪的灵魂搭档。",
    signatureQuote: "反过来想，总是反过来想。",
    themes: ["多元思维模型"],
    timeline: [{ year: "1995", event: "发表《人类误判心理学》" }],
    officialSources: [],
    followed: false,
    followedAt: 0,
    cloudVersion: "2026.12.31-v1",
    syncedAt: 0,
    updatedAt: 1,
    items: [
      {
        id: "munger-misjudgment",
        personId: "charlie-munger",
        tab: "firsthand",
        mediaType: "video",
        platform: "youtube",
        title: "The Psychology of Human Misjudgement",
        titleZh: "哈佛演讲《人类误判心理学》",
        url: "https://www.youtube.com/watch?v=pqzcCfUglws",
        altSources: [],
        authorOrHost: "Harvard",
        publishedYear: 1995,
        publishedAt: 1,
        duration: "1h 15m",
        featured: true,
        whyWatch: "人类认知偏差领域经典总结。",
        takeaways: ["警惕多重心理倾向叠加"],
        themes: ["多元思维模型"],
        curationSource: "editorial",
        createdAt: 1,
      },
    ],
  },
};

function makeSummaries(): LuminarySummary[] {
  return Object.values(seedDetails).map((d) => ({
    id: d.id,
    slug: d.slug,
    name: d.name,
    nameEn: d.nameEn,
    aliases: d.aliases,
    tagline: d.tagline,
    domain: d.domain,
    status: d.status,
    origin: d.origin,
    avatarUrl: d.avatarUrl,
    signatureQuote: d.signatureQuote,
    themes: d.themes,
    followed: d.followed,
    followedAt: d.followedAt,
    firsthandCount: d.items.filter((i) => i.tab === "firsthand").length,
    observerCount: d.items.filter((i) => i.tab === "observer").length,
    featuredCount: d.items.filter((i) => i.featured).length,
    updatedAt: d.updatedAt,
  }));
}

Object.assign(sipApi, {
  listLuminaries: async () => ({
    people: makeSummaries(),
    cloudSyncedAt: 0,
    catalogVersion: "2026.12.31-v1",
  }),
  getLuminaryDetail: async (id: string) => ({
    person: { ...seedDetails[id], items: [...seedDetails[id].items] },
  }),
  setLuminaryFollow: async (id: string, followed: boolean) => {
    seedDetails[id].followed = followed;
    seedDetails[id].followedAt = followed ? Date.now() : 0;
    return { ok: true, id, followed, people: makeSummaries() };
  },
  resolveLuminaryEntity: async (query: string) => {
    const q = query.trim().toLowerCase();
    if (q.includes("李小龙") || q.includes("bruce")) {
      return {
        query,
        candidates: [
          {
            qid: "Q16397",
            name: "李小龙",
            nameEn: "Bruce Lee",
            aliases: ["Bruce Lee", "Lee Jun-fan", "李振藩"],
            description: "武术家、演员与哲学家，截拳道创始人",
            birthYear: 1940,
            deathYear: 1973,
            status: "classic" as const,
            domain: "builders-thinkers" as const,
            avatarUrl: null,
            officialSources: [
              { label: "维基百科", platform: "wikipedia", url: "https://zh.wikipedia.org/wiki/%E6%9D%8E%E5%B0%8F%E9%BE%99" },
            ],
            sitelinks: 145,
            inCloud: false,
            localId: null,
          },
        ],
      };
    }
    return { query, candidates: [] };
  },
  createCustomLuminary: async (req: {
    name: string;
    nameEn?: string;
    tagline?: string;
    domain?: LuminaryDetail["domain"];
    aliases?: string[];
    qid?: string;
    avatarUrl?: string | null;
    status?: LuminaryDetail["status"];
    officialSources?: LuminaryDetail["officialSources"];
    bio?: string;
    localOnly?: boolean;
    fromCloud?: boolean;
    autoDiscover?: boolean;
  }) => {
    const id = req.qid === "Q16397" || req.name.includes("李小龙") ? "custom-bruce-lee" : "custom-naval";
    seedDetails[id] = {
      id,
      slug: id,
      name: req.name,
      nameEn: req.nameEn ?? "",
      aliases: req.aliases?.length ? req.aliases : [req.name],
      tagline: req.tagline ?? "自定义追踪人物",
      domain: req.domain ?? "builders-thinkers",
      status: req.status ?? "active",
      origin: "custom",
      avatarUrl: req.avatarUrl ?? null,
      bio: req.bio ?? "由你创建的人物档案。",
      signatureQuote: null,
      themes: [],
      timeline: [],
      officialSources: req.officialSources ?? [],
      followed: true,
      followedAt: Date.now(),
      cloudVersion: "",
      syncedAt: 0,
      qid: req.qid ?? null,
      localOnly: Boolean(req.localOnly),
      enrichmentLevel: "basic",
      updatedAt: Date.now(),
      items: [],
    };
    return {
      person: seedDetails[id],
      people: makeSummaries(),
      addedCount: 0,
      sources: {},
      fromCloud: Boolean(req.fromCloud),
    };
  },
  addLuminaryItem: async (req: {
    personId: string;
    tab: LuminaryItem["tab"];
    mediaType: LuminaryItem["mediaType"];
    title: string;
    url: string;
    whyWatch?: string;
  }) => {
    const id = `user-item-${Date.now()}`;
    seedDetails[req.personId].items.unshift({
      id,
      personId: req.personId,
      tab: req.tab,
      mediaType: req.mediaType,
      platform: "web",
      title: req.title,
      titleZh: null,
      url: req.url,
      altSources: [],
      authorOrHost: null,
      publishedYear: 2026,
      publishedAt: Date.now(),
      duration: null,
      featured: false,
      whyWatch: req.whyWatch ?? null,
      takeaways: [],
      themes: [],
      curationSource: "user",
      createdAt: Date.now(),
    });
    return {
      ok: true,
      id,
      person: { ...seedDetails[req.personId], items: [...seedDetails[req.personId].items] },
      people: makeSummaries(),
    };
  },
  removeLuminaryItem: async (id: string) => {
    for (const d of Object.values(seedDetails)) {
      const idx = d.items.findIndex((i) => i.id === id);
      if (idx >= 0) {
        d.items.splice(idx, 1);
        return { ok: true, person: { ...d, items: [...d.items] }, people: makeSummaries() };
      }
    }
    throw new Error("not found");
  },
  refreshLuminary: async (id: string) => ({
    addedCount: 0,
    sources: { youtube: true },
    person: seedDetails[id],
    people: makeSummaries(),
  }),
  syncLuminariesCloud: async () => ({
    synced: false,
    fallback: true,
    people: makeSummaries(),
  }),
  getLuminaryLiveFeed: async (id: string) => ({
    personId: id,
    fetchedAt: Date.now(),
    xSignedIn: true,
    xHandle: "sama",
    translationEngine: "ai",
    xProfile: {
      handle: "sama",
      name: "Sam Altman",
      bio: "The mission of OpenAI is to ensure AGI benefits humanity.",
      bioZh: "OpenAI 的使命是确保通用人工智能造福全人类。",
      followers: 6626424,
      tweets: 8101,
      avatarUrl: null,
      url: "https://x.com/sama",
    },
    xPosts: [
      {
        id: "t1",
        text: "This is an urgent moment for AI.",
        textZh: "这是人工智能发展的紧迫时刻。",
        title: "This is an urgent moment for AI.",
        url: "https://x.com/sama/status/1",
        publishedAt: 1749513600000,
      },
    ],
    blogPosts: [
      {
        title: "The Gentle Singularity",
        titleZh: "温和奇点",
        url: "https://blog.samaltman.com/the-gentle-singularity",
        summary: "AI is unfolding smoothly along an exponential curve.",
        summaryZh: "AI 时代正沿着指数曲线平稳展开。",
        publishedAt: 1749513600000,
        sourceName: "Sam Altman Blog",
      },
    ],
    blueskyPosts: [
      {
        text: "Interesting conversation on compute and energy.",
        textZh: "关于算力与能源的精彩对谈。",
        authorName: "Alice",
        authorHandle: "alice.bsky.social",
        avatarUrl: null,
        url: "https://bsky.app/profile/alice.bsky.social/post/xyz",
        likes: 128,
        reposts: 19,
        createdAt: "2026-12-30T00:00:00Z",
      },
    ],
  }),
  getLuminaryBooks: async (id: string) => ({
    personId: id,
    fetchedAt: Date.now(),
    books: seedDetails[id]?.books ?? [],
  }),
  enrichLuminary: async (id: string) => {
    const target = seedDetails[id];
    if (target && id === "custom-bruce-lee") {
      target.dossier = {
        metrics: [
          { label: "代表身份", value: "武术家" },
          { label: "创立流派", value: "截拳道" },
          { label: "核心思想", value: "似水无形" },
          { label: "生卒年份", value: "1940–1973" },
        ],
        summary: [
          "李小龙将中国武术、哲学思辨与电影叙事融为一体，创立截拳道并深刻影响全球动作电影。",
        ],
        mentalModels: [
          { title: "像水一样流动", desc: "保持无形与适应性，不被单一招式束缚。" },
          { title: "吸收有用的，剔除无用的", desc: "以实战与第一性原理持续迭代个人体系。" },
        ],
        mermaidTitle: "",
        mermaidCode: "",
        sourceUrl: "https://zh.wikipedia.org/wiki/%E6%9D%8E%E5%B0%8F%E9%BE%99",
        aiGenerated: true,
        updatedAt: Date.now(),
      };
      target.books = [
        {
          title: "Tao of Jeet Kune Do",
          titleZh: "截拳道之道",
          author: "Bruce Lee",
          year: 1975,
          relation: "authored",
          blurb: "李小龙关于武术哲学与实战训练的核心笔记汇编。",
          coverUrl: null,
          rating: 8.9,
          searchQuery: "截拳道之道",
          source: "Open Library",
          detailUrl: null,
        },
      ];
      target.enrichmentLevel = "full";
    }
    return {
      ok: true,
      aiGenerated: true,
      enrichedFromWikidata: true,
      addedItems: 0,
      validatedBooks: target?.books?.length ?? 0,
      person: { ...target, items: [...target.items] },
      people: makeSummaries(),
    };
  },
  generateLuminaryWiki: async (id: string) => ({
    ok: true,
    aiGenerated: true,
    enrichedFromWikidata: false,
    addedItems: 0,
    validatedBooks: seedDetails[id]?.books?.length ?? 0,
    person: seedDetails[id],
    people: makeSummaries(),
  }),
  getLuminaryLocalMentions: async (id: string) => ({
    personId: id,
    articles:
      id === "custom-bruce-lee"
        ? [
            {
              id: "local-art-bruce-1",
              title: "重读李小龙的哲学笔记：从截拳道到创造力",
              feedTitle: "思考周刊",
              url: "https://example.com/bruce-lee-notes",
              publishedAt: 1749513600000,
              read: false,
              starred: true,
            },
          ]
        : [],
    books:
      id === "custom-bruce-lee"
        ? [
            {
              id: "local-book-bruce-1",
              title: "截拳道之道",
              author: "李小龙",
              format: "epub",
              progress: 0.42,
              highlightCount: 7,
            },
          ]
        : [],
  }),
  syncLuminaryArchive: async (personId: string) => ({
    cached: true,
    summary:
      personId === "sam-altman"
        ? {
            personId: "sam-altman",
            syncedAt: Date.now(),
            totalEpisodes: 179,
            totalDeepreads: 1,
            totalTranscripts: 120,
            totalQuotes: 240,
            totalPredictions: 54,
            totalAutoPredictions: 0,
            totalThemes: 1,
            totalEssays: 1,
            totalMentionedBooks: 1,
            totalMentionedMovies: 1,
            sources: [
              {
                kind: "silicon_valley_tech",
                baseUrl: "https://silicon-valley.tech/altman",
                label: "Sam Altman Archive",
                lang: "en",
              },
            ],
            themes: [
              {
                key: "ai",
                title: "通用人工智能",
                titleEn: "AGI",
                intro: "从非营利研究走向全球算力与安全治理。",
                count: 42,
                peakYear: 2025,
                freqByYear: [
                  [2023, 60],
                  [2024, 95],
                  [2025, 120],
                ],
              },
            ],
            essays: [
              {
                id: "es-1",
                title: "Criticism & Accountability",
                titleZh: "争议与治理复盘",
                stance: "criticism",
                summary: "外部媒体与评论对董事会治理与商业化的审视。",
                url: "https://example.com/criticism",
                sourceLabel: "Editorial Review",
                publishedDate: "2025",
              },
            ],
            mentionedBooks: [
              {
                title: "The Mind of Napoleon",
                titleZh: "拿破仑思想录",
                author: "J. Christopher Herold",
                year: 1955,
                note: "奥特曼称这是他去年读过最好的一本书。",
                quoteEn: "The best book I read last year is called The Mind of Napoleon.",
                episodeTitle: "YC Talk",
                episodeUrl: "https://www.youtube.com/watch?v=gJo1hRJE82o&t=1317s",
                coverUrl: null,
                detailUrl: null,
                mentionCount: 2,
                searchQuery: "The Mind of Napoleon",
              },
            ],
            mentionedMovies: [
              {
                title: "Her",
                titleZh: "她",
                meta: "2013 · 电影",
                note: "常被提及作为语音 AI 交互愿景的参照。",
                quoteEn: "The movie Her felt remarkably prescient.",
                episodeTitle: "Talk",
                episodeUrl: "https://example.com/her",
                posterUrl: null,
                detailUrl: null,
              },
            ],
            years: [2026, 2025, 2024],
            kinds: ["访谈", "演讲"],
            topTags: [["ai", 100]],
          }
        : null,
  }),
  getLuminaryArchiveEpisodes: async (params: {
    personId: string;
    query?: string;
    picksOnly?: boolean;
  }) => {
    const all = [
      {
        id: "arch-ep-1",
        personId: params.personId,
        dedupKey: "yt:jvqFAi7vkBc",
        sourceKind: "silicon_valley_tech",
        slug: "lex-419",
        youtubeId: "jvqFAi7vkBc",
        title: "Sam Altman on AGI and Board Saga",
        titleZh: "Lex Fridman #419：董事会风波与 AGI",
        channel: "Lex Fridman",
        dateStr: "2024-03-18",
        year: 2024,
        durationSec: 6900,
        kind: "访谈",
        tags: ["ai"],
        description: "Deep dive interview",
        url: "https://www.youtube.com/watch?v=jvqFAi7vkBc",
        thumbnailUrl: null,
        deepreadUrl: "https://example.com/ep/1/index.md",
        transcriptUrl: "https://example.com/t/jvqFAi7vkBc.json",
        hasTranscript: true,
        hasDeepread: true,
        isPick: true,
        pickWhy: "Essential long interview.",
        pickWhyZh: "最值得从头看完的长访谈。",
      },
      {
        id: "arch-ep-2",
        personId: params.personId,
        dedupKey: "yt:other123",
        sourceKind: "silicon_valley_tech",
        slug: "yc-talk",
        youtubeId: "other123",
        title: "How to Start a Startup",
        titleZh: "如何创立一家伟大的创业公司",
        channel: "Y Combinator",
        dateStr: "2014-09-25",
        year: 2014,
        durationSec: 2800,
        kind: "演讲",
        tags: ["startups"],
        description: "Stanford lecture",
        url: "https://www.youtube.com/watch?v=other123",
        thumbnailUrl: null,
        deepreadUrl: null,
        transcriptUrl: null,
        hasTranscript: false,
        hasDeepread: false,
        isPick: false,
        pickWhy: null,
        pickWhyZh: null,
      },
    ];
    const filtered = all.filter((e) => {
      if (params.picksOnly && !e.isPick) return false;
      if (params.query && !`${e.title} ${e.titleZh}`.toLowerCase().includes(params.query.toLowerCase())) {
        return false;
      }
      return true;
    });
    return { total: filtered.length, items: filtered, offset: 0, limit: 24 };
  },
  getLuminaryArchiveQuotes: async () => ({
    total: 1,
    years: [2024],
    items: [
      {
        id: "q-1",
        personId: "sam-altman",
        textEn: "Compounding is magic.",
        textZh: "复利是商业世界里最接近魔法的力量。",
        year: 2024,
        dateStr: "2024",
        kind: "wq",
        sourceTitle: "How To Be Successful",
        sourceUrl: "https://blog.samaltman.com/how-to-be-successful",
        youtubeId: null,
        timestampSec: null,
      },
    ],
  }),
  getLuminaryArchivePredictions: async (params: { status?: string }) => {
    const all = [
      {
        id: "p-1",
        personId: "sam-altman",
        claimEn: "YC would fund 716 companies a year within five years.",
        claimZh: "YC 将在五年内每年投资 716 家公司。",
        quoteEn: "Probably in 5 years from now we'll do that many every year.",
        saidDate: "2014-07-28",
        deadline: "2019",
        status: "missed",
        topic: "startups",
        outcomeEn: "About 380-390 companies in 2019.",
        outcomeZh: "2019 年实际约 380–390 家，约达成一半。",
        sourceTitle: "EconTalk",
        sourceUrl: "https://www.econtalk.org/",
        isAuto: false,
      },
      {
        id: "p-2",
        personId: "sam-altman",
        claimEn: "AI agents will join the workforce.",
        claimZh: "AI 智能体将进入真实工作流。",
        quoteEn: "Agents are coming.",
        saidDate: "2024-01-10",
        deadline: "2026",
        status: "kept",
        topic: "ai",
        outcomeEn: "Widely adopted in 2025-2026.",
        outcomeZh: "2025–2026 年已被广泛采用。",
        sourceTitle: "Blog",
        sourceUrl: "https://blog.samaltman.com/",
        isAuto: false,
      },
    ];
    const items = params.status && params.status !== "all" ? all.filter((x) => x.status === params.status) : all;
    return {
      total: items.length,
      counts: { all: 2, kept: 1, late: 0, missed: 1, open: 0 },
      items,
    };
  },
  getLuminaryArchiveContent: async (params: { mode: "deepread" | "transcript" }) => ({
    mode: params.mode,
    title: "Sam Altman on AGI and Board Saga",
    titleZh: "Lex Fridman #419：董事会风波与 AGI",
    markdown: "# 董事会风波复盘\n\n这是一篇测试用的中文精读段落。",
    segments: [
      { sec: 12, text: "Let us talk about compute and energy." },
      { sec: 45, text: "AGI requires careful iterative deployment." },
    ],
    videoUrl: "https://www.youtube.com/watch?v=jvqFAi7vkBc",
    sourceUrl: "https://example.com/ep/1/index.md",
    cached: true,
  }),
});

export function LuminariesFixtureApp() {
  return (
    <View class="flex-1 bg-background">
      <If
        when={activeChannel().mode === "luminary"}
        else={
          <Scroll class="flex-1" contentClass="p-6">
            <DiscoverLuminariesTab />
          </Scroll>
        }
      >
        <LuminaryProfileView />
      </If>
      <View testID="fixture-followed-count" style={{ position: "absolute", opacity: 0, pointerEvents: "none" }}>
        <Text>{String(followedLuminaries().length + luminariesList().length * 0)}</Text>
      </View>
    </View>
  );
}

mount(LuminariesFixtureApp);
