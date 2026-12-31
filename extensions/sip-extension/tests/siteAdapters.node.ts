/**
 * [INPUT]: X、微信公众号、知乎的合成网页 DOM Fixture。
 * [OUTPUT]: 核对两套 X 页面、同帖元数据与连续自回复、还原公众号语义排版、清理知乎直答注入链与赞同数，且均不改动原网页 DOM。
 * [POS]: 站点剪藏适配器离线单测（memory DOM via linkedom）。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import test from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { buildCleanBilingualHtml, extractReadingContext } from "../src/lib/bilingualExporter.ts";
import { cleanSiteDocumentTitle } from "../src/lib/siteAdapters/index.ts";
import { clipDocumentToMarkdown } from "../src/lib/standalone/markdownClip.ts";

function setPage(url: string, html: string) {
  const { window, document } = parseHTML(html);
  Object.assign(globalThis, {
    window,
    document,
    location: new URL(url),
    NodeFilter: { SHOW_TEXT: 4 },
  });
  return document;
}

test("X 帖子适配器提取主帖与同作者连续自回复，过滤他人评论/回复框/时长/头像并升级短链", () => {
  const url = "https://x.com/vista8/status/2136348115154481643";
  const doc = setPage(
    url,
    `<html><head><title>(1) X 上的 向阳乔木：“我问 Sip：...” / X</title></head><body><main>
      <article data-testid="tweet">
        <div data-testid="Tweet-User-Avatar"><img src="https://pbs.twimg.com/profile_images/1/avatar.jpg" alt="向阳乔木" /></div>
        <div data-testid="User-Name"><a href="/vista8"><span>向阳乔木</span></a><a href="/vista8"><span>@vista8</span></a></div>
        <div data-testid="tweetText">我问 Sip：“晚点Lastpost最新一期讲了啥？”<br/>录屏演示下新增加的学习 Agent 功能。</div>
        <div data-testid="videoComponent"><video src="blob:https://x.com/abc"></video><span>3:10</span></div>
        <a href="/vista8/status/2136348115154481643"><time datetime="2026-12-24T14:27:00.000Z">下午10:27</time></a>
        <a href="/vista8/status/2136348115154481643/analytics">5,927 查看</a>
        <div role="group"><button>回复</button></div>
      </article>
      <div>发布你的回复</div>
      <article data-testid="tweet">
        <div data-testid="User-Name"><a href="/vista8"><span>向阳乔木</span></a><a href="/vista8"><span>@vista8</span></a></div>
        <div data-testid="tweetText">下载地址 <a href="https://t.co/MRRHsOTxg5">sip.qiaomu.ai</a> 开源地址 <a href="https://t.co/io4l7b1VMZ">github.com/joeseesun/sip</a></div>
        <div data-testid="card.wrapper"><a href="https://t.co/MRRHsOTxg5"><div>Sip 细品</div><div>原生全模态学习工作台</div></a><img src="https://pbs.twimg.com/card_img/1/cover.jpg" width="600" height="314" /></div>
        <a href="/vista8/status/2136349676865794221"><time datetime="2026-12-24T14:33:00.000Z">23小时</time></a>
      </article>
      <article data-testid="tweet">
        <div data-testid="User-Name"><a href="/Pixelxzen"><span>紫苏子ACG</span></a><a href="/Pixelxzen"><span>@Pixelxzen</span></a></div>
        <div data-testid="tweetText">全是黑科技！</div>
        <a href="/Pixelxzen/status/2136474652096835994"><time datetime="2026-12-24T22:00:00.000Z">15小时</time></a>
      </article>
      <article data-testid="tweet">
        <div data-testid="User-Name"><a href="/maoge_ai"><span>猫哥AI</span></a><a href="/maoge_ai"><span>@maoge_ai</span></a></div>
        <div data-testid="tweetText">能一直往回翻吗</div>
        <a href="/maoge_ai/status/2136348408650813766"><time datetime="2026-12-24T14:35:00.000Z">23小时</time></a>
      </article>
      <article data-testid="tweet">
        <div data-testid="User-Name"><a href="/vista8"><span>向阳乔木</span></a><a href="/vista8"><span>@vista8</span></a></div>
        <div data-testid="tweetText">历史的也可以查看</div>
        <a href="/vista8/status/2136348824776196473"><time datetime="2026-12-24T14:40:00.000Z">23小时</time></a>
      </article>
    </main></body></html>`,
  );
  const before = doc.body.innerHTML;
  const saved = buildCleanBilingualHtml("original");

  assert.equal(saved.clipScope, "article");
  assert.equal(saved.siteName, "X");
  assert.equal(saved.author, "向阳乔木 (@vista8)");
  assert.equal(saved.published, "2026-12-24T14:27:00.000Z");
  assert.doesNotMatch(saved.title, /^\(1\)|\/ X$/);
  assert.equal(saved.xThreadReplies?.length, 1);
  assert.equal(saved.xThreadReplies?.[0]?.statusUrl, "https://x.com/vista8/status/2136349676865794221");
  assert.match(saved.html, /https:\/\/sip\.qiaomu\.ai/);
  assert.match(saved.html, /https:\/\/github\.com\/joeseesun\/sip/);
  assert.match(saved.html, /Sip 细品 原生全模态学习工作台/);
  assert.doesNotMatch(saved.html, /Pixelxzen|全是黑科技|猫哥AI|历史的也可以查看|发布你的回复|3:10|5,927|profile_images/);

  const md = clipDocumentToMarkdown({ ...saved, url });
  assert.doesNotMatch(md, /&#10;|Pixelxzen|发布你的回复|3:10/);

  const context = extractReadingContext();
  assert.match(context, /晚点Lastpost/);
  assert.doesNotMatch(context, /全是黑科技|猫哥AI/);

  assert.equal(cleanSiteDocumentTitle(url, "(3) X 上的 向阳乔木：“你好” / X"), "X 上的 向阳乔木：“你好”");
  assert.equal(doc.body.innerHTML, before);
});

test("Safari 的 X 视频帖没有测试标记和 time。只保留主帖正文、换行与视频封面", () => {
  const url = "https://x.com/reader/status/12345";
  const doc = setPage(url, `<html><head><title>(2) 帖子 / X</title>
    <meta property="og:url" content="${url}">
    <meta property="article:published_time" content="2026-12-27T00:23:15.000Z">
    <meta property="og:description" content="只有摘要">
    </head><body><main>
      <article><a href="/reader"><img alt="@reader" src="https://pbs.twimg.com/profile_images/1/a.jpg"></a>
        <a href="/reader"><div dir="auto">读者</div></a><a href="/reader"><span dir="ltr">@reader</span></a>
        <div dir="auto" lang="zh"><span>第一段。\n\n第二段。\n\n第三段。\n\n第四段。</span></div>
        <div role="group"><video poster="https://pbs.twimg.com/amplify_video_thumb/1/img/cover?format=webp&amp;name=medium" src="blob:https://x.com/local"></video>00:51</div>
        <span>由 AI 生成</span>
        <a href="/reader/status/12345" aria-current="page">16:23 · 12月26日</a>
        <a href="/reader/status/12345/analytics">5,573 浏览</a>
        <form><div lang="zh" dir="auto">未发表的草稿</div></form>
      </article>
      <article><a href="/other/status/45">10 分钟</a><div lang="zh" dir="auto">其他回复</div></article>
    </main></body></html>`);
  const before = doc.body.innerHTML;
  const saved = buildCleanBilingualHtml("original");
  assert.match(saved.html, /第一段。<br><br>第二段。<br><br>第三段。<br><br>第四段。/);
  assert.equal(saved.title, "第一段。");
  assert.equal(saved.author, "读者 (@reader)");
  assert.equal(saved.published, "2026-12-27T00:23:15.000Z");
  assert.equal(saved.url, url);
  assert.equal(saved.clipScope, "article");
  assert.match(saved.html, /amplify_video_thumb\/1\/img\/cover/);
  assert.doesNotMatch(saved.html, /blob:|profile_images|草稿|其他回复|摘要|生成|00:51|浏览/);
  assert.equal(doc.body.innerHTML, before);
});

test("X 混排时用原帖编号排除引用和外站链接，只接上同作者的连续自回复", () => {
  setPage("https://mobile.twitter.com/i/web/status/77?lang=zh", `<html><body><main>
    <article data-testid="tweet"><div data-testid="tweetText">上文<a href="/a/status/77">引用原帖</a></div>
      <a href="https://example.com/a/status/77"><time>外站</time></a>
      <a href="/b/status/70"><time>昨天</time></a></article>
    <article><a href="/a"><span dir="ltr">@a</span></a><a href="/a/status/77" aria-current="page">今天</a>
      <div dir="auto" lang="zh">主帖 <a href="/topics">链接</a><img alt="👍" src="https://abs.twimg.com/emoji/v2/72x72/1f44d.png"></div>
      <img src="https://pbs.twimg.com/media/image?name=small" alt="原图">
      <div role="link" tabindex="0"><div dir="auto" lang="en">引用卡片</div></div>
      <div hidden><div dir="auto" lang="zh">隐藏翻译</div></div></article>
    <article role="none"><a href="/a">@a</a><a href="/a/status/78">刚刚</a>
      <div lang="zh" dir="auto">作者补充</div></article>
    <article><a href="/b">@b</a><a href="/b/status/79">刚刚</a><div lang="zh" dir="auto">他人评论</div></article>
    <article><a href="/a">@a</a><a href="/a/status/80">刚刚</a><div lang="zh" dir="auto">不连续</div></article>
    </main></body></html>`);
  const saved = buildCleanBilingualHtml("original");
  assert.match(saved.html, /主帖 <a href="https:\/\/mobile.twitter.com\/topics">链接<\/a>👍/);
  assert.match(saved.html, /pbs.twimg.com\/media\/image\?name=large/);
  assert.deepEqual(saved.xThreadReplies, [{ statusUrl: "https://mobile.twitter.com/a/status/78", html: "<p>作者补充</p>" }]);
  assert.doesNotMatch(saved.html, /上文|外站|引用卡片|隐藏翻译|他人评论|不连续/);
});

test("X 正文暂未挂载时只接受同一帖的页面说明，切帖期间不保存旧正文或评论区", () => {
  const url = "https://x.com/a/status/777";
  const doc = setPage(url, `<html><head>
    <meta property="og:url" content="${url}">
    <meta property="og:description" content="原帖 &lt;b&gt;文字&lt;/b&gt;">
    <link rel="canonical" href="${url}">
    </head><body><main>
      <article><a href="/b/status/779">刚刚</a><div lang="zh" dir="auto">评论区</div></article>
    </main></body></html>`);
  assert.equal(buildCleanBilingualHtml("original").html, "<p>原帖 &lt;b&gt;文字&lt;/b&gt;</p>");
  doc.querySelector("link")!.setAttribute("href", "https://x.com/a/status/778");
  assert.equal(buildCleanBilingualHtml("original").html, "");
  doc.querySelector("head")!.replaceChildren();
  assert.equal(buildCleanBilingualHtml("original").html, "");
});

test("X 原帖中的编辑框、隐藏内容与展开按钮不能进入剪藏", () => {
  setPage("https://x.com/reader/status/678", `<html><body><main>
    <article><a href="/reader/status/678" aria-current="page">今天</a>
      <div lang="zh" dir="auto" role="textbox" contenteditable="true">私人草稿</div>
      <div lang="zh" dir="auto">可见正文<span aria-hidden="true">隐藏文字</span><button>展开</button><span role="button">翻译</span></div>
      <article><div lang="zh" dir="auto">嵌套的回复</div></article>
    </article></main></body></html>`);
  assert.equal(buildCleanBilingualHtml("original").html, "<p>可见正文</p>");
});

test("X 纯图片帖不依赖 tweetPhoto 标记，头像、引用图和非站点资源不会混入", () => {
  setPage("https://x.com/a/status/999/photo/1", `<html><body><main>
    <article><a href="/a/status/999">今天</a>
      <img src="https://pbs.twimg.com/profile_images/1/profile.png">
      <div role="button">
        <img src="https://pbs.twimg.com/media/one.jpg" alt="原图">
        <img src="https://pbs.twimg.com/media/one.jpg">
      </div>
      <img src="https://pbs.twimg.com.invalid/media/fake.jpg">
      <blockquote><img src="https://pbs.twimg.com/media/quoted.jpg"></blockquote>
    </article></main></body></html>`);
  const saved = buildCleanBilingualHtml("original");
  assert.match(saved.html, /one.jpg/);
  assert.doesNotMatch(saved.html, /profile|fake|quoted/);
  assert.equal(saved.html.match(/<img/g)?.length, 1);
});

test("切换到另一条 X 帖子时，旧选区和上一帖的摘要不能覆盖当前正文", () => {
  const url = "https://x.com/a/status/888";
  const doc = setPage(url, `<html><head>
    <meta property="og:url" content="https://x.com/b/status/887">
    <meta property="og:description" content="上次浏览的摘要">
    <meta property="article:published_time" content="2026-01-01T00:00:00Z"></head>
    <body><main>
      <article><a href="/b/status/887">旧帖</a><div lang="zh" dir="auto" id="selected">选中这条评论</div></article>
      <article><a href="/a/status/888">现在</a><div lang="zh" dir="auto">本条正文</div></article>
    </main></body></html>`);
  const selection = { isCollapsed: false, anchorNode: doc.getElementById("selected") };
  const previous = window.getSelection;
  try {
    Object.assign(window, { getSelection: () => selection });
    const saved = buildCleanBilingualHtml("original");
    assert.equal(saved.html, "<p>本条正文</p>");
    assert.equal(saved.published, undefined);
    assert.equal(saved.excerpt, "");
  } finally {
    Object.assign(window, { getSelection: previous });
  }
});

test("X 在切帖过程中同时留下隐藏主帖和指向新帖的链接，优先当前时间链接", () => {
  setPage("https://x.com/a/status/123", `<html><body><main>
    <article hidden><a href="/a/status/123"><time>昨天</time></a><div lang="zh" dir="auto">旧的缓存</div></article>
    <article><a href="/a/status/123">看看这条帖子</a><div lang="zh" dir="auto">路人链接</div></article>
    <article><div lang="zh" dir="auto">当前帖子</div><a aria-current="page" href="/a/status/123">今天</a></article>
  </main></body></html>`);
  assert.equal(buildCleanBilingualHtml("original").html, "<p>当前帖子</p>");
});

test("旧版 X 主帖保留一个引用块，引用内的时间链接不改变当前帖子", () => {
  setPage("https://x.com/a/status/11", `<html><body><main>
    <article data-testid="tweet"><a href="/a/status/11"><time>今天</time></a>
      <div data-testid="tweetText">原帖</div>
      <div role="link" tabindex="0">
        <div data-testid="User-Name"><a href="/b">乙</a><a href="/b">@b</a></div>
        <a href="/b/status/22"><time>昨天</time></a><div data-testid="tweetText">引用内容</div>
        <div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/quote.jpg"></div>
      </div>
    </article>
    </main></body></html>`);
  const saved = buildCleanBilingualHtml("original");
  assert.equal(saved.author, "@a");
  assert.match(saved.html, /^<p>原帖<\/p><blockquote>/);
  assert.equal(saved.html.match(/引用内容/g)?.length, 1);
  assert.equal(saved.html.match(/quote.jpg/g)?.length, 1);
});

test("公众号适配器还原小标题、引用卡片、无行号代码块、图注并清理噪声", () => {
  const url = "https://mp.weixin.qq.com/s/U_BTR92dWuUB_hvVuv_cuw";
  const doc = setPage(
    url,
    `<html><head><title>微信文章</title></head><body>
      <h1 id="activity-name">其实99%的人活在过去</h1>
      <span id="js_name">硅谷AI判断</span>
      <em id="publish_time">2026-12-19 10:30</em>
      <div id="js_content">
        <section style="font-size: 20px; font-weight: bold;"><strong>一、核心判断</strong></section>
        <p>正文&nbsp;第一段，带有零宽字符\u200b。</p>
        <section style="font-size: 17px; font-weight: 700;">1.1 子标题</section>
        <section style="border-left: 3px solid #d97706; padding-left: 12px;">这是一段非常重要的引用卡片内容，需要被还原为标准引用块格式。</section>
        <div class="code-snippet__fix">
          <ul class="code-snippet__line-index"><li>1</li><li>2</li></ul>
          <pre data-lang="ts"><code>const a = 1;</code><code>const b = 2;</code></pre>
        </div>
        <p><img data-src="https://mmbiz.qpic.cn/mmbiz_png/demo/640?wx_fmt=png" src="data:image/svg+xml;utf8,<svg/>" /></p>
        <p style="text-align: center; font-size: 13px;">图 1：AI 能力指数曲线</p>
        <section style="border-top: 1px solid #eee;"></section>
        <section>预览时标签不可点</section>
        <p>阅读原文</p>
      </div>
    </body></html>`,
  );
  const before = doc.body.innerHTML;
  const saved = buildCleanBilingualHtml("original");

  assert.equal(saved.clipScope, "article");
  assert.equal(saved.title, "其实99%的人活在过去");
  assert.equal(saved.author, "硅谷AI判断");
  assert.equal(saved.published, "2026-12-19");
  assert.equal(saved.siteName, "微信公众号");
  assert.match(saved.html, /<h2>一、核心判断<\/h2>/);
  assert.match(saved.html, /<h3>1\.1 子标题<\/h3>/);
  assert.match(saved.html, /<blockquote>这是一段非常重要的引用卡片内容/);
  assert.match(saved.html, /<pre><code class="language-ts">const a = 1;\nconst b = 2;<\/code><\/pre>/);
  assert.doesNotMatch(saved.html, /code-snippet__line-index|<li>1<\/li>/);
  assert.match(saved.html, /src="https:\/\/mmbiz\.qpic\.cn\/mmbiz_png\/demo\/640\?wx_fmt=png"/);
  assert.match(saved.html, /<em>图 1：AI 能力指数曲线<\/em>/);
  assert.match(saved.html, /<hr\s*\/?>/);
  assert.doesNotMatch(saved.html, /预览时标签不可点|阅读原文|\u00a0|\u200b/);
  assert.equal(doc.body.innerHTML, before);
});

test("知乎适配器解开知乎直答注入链、去除赞同数并保留公式和原图", () => {
  const url = "https://zhuanlan.zhihu.com/p/2113265804586260470";
  const doc = setPage(
    url,
    `<html><head><title>@土豆姐Lauren的那些神级提示词 - 知乎</title></head><body>
      <article class="Post-Main">
        <h1 class="Post-Title">@土豆姐Lauren的那些神级提示词</h1>
        <div class="AuthorInfo-name">[[老金带你玩AI]]</div>
        <div class="ContentItem-time">编辑于 2026-12-18 19:11</div>
        <div class="Post-RichTextContainer">
          <div class="Voters">2 人赞同了该文章</div>
          <p>最近 <a href="https://zhida.zhihu.com/search?content_id=289002334&q=土豆姐">土豆姐<svg><path/></svg></a> 发了提示词。</p>
          <p>公式：<img class="ztext-math" data-formula="E=mc^2" src="https://www.zhihu.com/equation?tex=E" /></p>
          <figure><img data-original="https://picx.zhimg.com/v2-demo_r.jpg" src="data:image/svg+xml;utf8,<svg/>" /></figure>
          <a class="LinkCard" href="https://example.com/guide"><div class="LinkCard-title">完整指南</div><div class="LinkCard-desc">描述文字</div></a>
          <div class="Reward">赞赏</div>
        </div>
      </article>
    </body></html>`,
  );
  const before = doc.body.innerHTML;
  const saved = buildCleanBilingualHtml("original");

  assert.equal(saved.clipScope, "article");
  assert.equal(saved.title, "@土豆姐Lauren的那些神级提示词");
  assert.equal(saved.author, "老金带你玩AI");
  assert.equal(saved.published, "2026-12-18");
  assert.equal(saved.siteName, "知乎");
  assert.match(saved.html, /最近 土豆姐 发了提示词/);
  assert.doesNotMatch(saved.html, /zhida\.zhihu\.com|2 人赞同了该文章|赞赏|<svg/);
  assert.match(saved.html, /<code>E=mc\^2<\/code>/);
  assert.match(saved.html, /src="https:\/\/picx\.zhimg\.com\/v2-demo_r\.jpg"/);
  assert.match(saved.html, /<a href="https:\/\/example\.com\/guide">完整指南<\/a>/);
  assert.equal(doc.body.innerHTML, before);
});
