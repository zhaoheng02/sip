"""
[INPUT]: 已构建的 Safari 网页产物和 Playwright WebKit。模拟两个浏览器窗口。
[OUTPUT]: 验证 B 站字幕按钮的普通和全屏位置。验证无站点标记的 X 帖子从剪藏指令到入库请求。核对 256px 窄窗、系统组合键、方向键导航、跨页切换、草稿、跨窗口隔离、剪藏目标及独立窗口入口。
[POS]: 只用内存网页和模拟的浏览器接口，不访问用户账户或外网。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
import json
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright
from player_alignment import BILI_ROW, verify_bili_alignment

FIXTURE = """
window.active = 21;
window.sent = [];
window.queries = [];
window.onActivated = null;
window.onUpdated = null;
window.onMessage = null;
window.onRemoved = null;
window.pageFor = id => ({
  id, windowId: 8, active: true, title: '阅读 ' + id, url: 'https://sample.invalid/' + id,
  text: '这是独立窗口合成文章。' + id,
});
window.browser = {
  commands: {getAll: async () => [
    {name:"toggle-bilingual",shortcut:"Alt+Shift+T"},
    {name:"clip-page",shortcut:"Alt+Shift+S"},
    {name:"open-companion",shortcut:"Alt+Shift+B"},
  ]},
  windows: {onRemoved:{addListener: cb => { onRemoved = cb; }}},
  tabs: {
    query: async q => { queries.push(q); return [pageFor(q.windowId === 8 || q.currentWindow ? active : 500)]; },
    onActivated:{addListener: cb => { onActivated=cb; }},
    onUpdated:{addListener: cb => { onUpdated=cb; }},
    sendMessage: async (id,m) => {
      sent.push([id,m]);
      if (m.type === 'EXTRACT_PAGE_CONTEXT') return pageFor(id);
      if (m.type === 'GET_TAB_STATE') return { enabled: true, pageLang: 'en' };
      return {ok:true};
    }
  },
  storage: {local:{get: async () => ({}),set: async () => {}},onChanged:{addListener:()=>{}}},
  runtime: {
    getURL: path => "safari-web-extension://sip/" + path,
    getManifest: () => (__TEST_MANIFEST__),
    onMessage: { addListener: fn => { onMessage=fn; } },
    sendMessage: async m => {
      sent.push([0,m]);
      if(m.type==='SIP_GET_SETTINGS') throw new Error('使用默认值');
      if(m.type==='SIP_STATUS') return {connected:false};
      if(m.type==='SIP_AMBIENT_SEARCH') return {ok:true,connections:[],hits:[]};
      if(m.type==='SIP_OPEN_COMPANION_WINDOW') return {ok:false,error:'测试结束'};
      return {ok:false};
    }
  }
};
"""


def verify_bili(page, root):
    url = "https://www.bilibili.com/video/av1234"
    html = f'<meta charset="utf-8"><main class="bpx-player-video-area"><video></video>{BILI_ROW}</main>'
    page.route(url, lambda route: route.fulfill(body=html, content_type="text/html"))
    page.goto(url)
    page.add_script_tag(path=root / "content-scripts/content.js")
    button = page.locator("footer .sip-yt-entry")
    expect(button).to_be_visible()
    verify_bili_alignment(page)
    button.click()
    expect(page.locator(".sip-yt-settings")).to_be_visible()


def verify_x_clip(page, root):
    # 在 Safari 产物中走工具栏使用的消息。合成页面不加载远程脚本或媒体。
    url = "https://x.com/reader/status/12345"
    html = """<meta charset="utf-8"><main>
      <article><a href="/reader"><div dir="auto">读者</div></a>
        <div dir="auto" lang="zh"><span>正文第一行

第二段</span></div>
        <video poster="https://pbs.twimg.com/amplify_video_thumb/1/img/cover.jpg"></video>
        <a href="/reader/status/12345" aria-current="page">今天</a>
        <form><div dir="auto" lang="zh">草稿</div></form></article>
      <article><a href="/other/status/99">刚刚</a><div dir="auto" lang="zh">路人回复</div></article>
    </main>"""
    page.route(url, lambda route: route.fulfill(body=html, content_type="text/html; charset=utf-8"))
    page.goto(url)
    page.evaluate("""() => {
      window.listeners = [];
      browser.runtime.onMessage.addListener = fn => listeners.push(fn);
      browser.runtime.sendMessage = async msg => {
        sent.push([0, msg]);
        return msg.type === 'SIP_CLIP_INGEST' ? {ok:true,articleId:'test-x'} : {ok:false};
      };
    }""")
    page.add_script_tag(path=root / "content-scripts/content.js")
    page.wait_for_function("listeners.length > 0")
    result = page.evaluate("""async () => {
      for (const listener of listeners) {
        const reply = listener({type:'CLIP_PAGE_WITH_RECEIPT', sourceUrl:location.href}, {}, () => {});
        if (reply !== undefined) return await reply;
      }
    }""")
    assert result and result.get("articleId") == "test-x", result
    clip, = page.evaluate("sent.filter(([,m])=>m.type==='SIP_CLIP_INGEST').map(([,m])=>m.page)")
    assert clip["url"] == url and clip["author"] == "读者 (@reader)"
    assert clip["clipScope"] == "article" and "正文第一行<br><br>第二段" in clip["html"]
    assert "cover.jpg" in clip["html"] and "路人回复" not in clip["html"] and "草稿" not in clip["html"]


def verify(page, evidence):
    page.goto("https://sip.invalid/sidepanel.html?sourceWindow=8")
    title = page.locator(".cb-page-title")
    draft = page.locator("textarea[name=q]")
    expect(title).to_have_text("阅读 21")
    draft.fill("第一篇草稿")
    if evidence:
        page.screenshot(path=evidence.with_name("safari-panel.png"))
    page.evaluate("onActivated({windowId:9,tabId:99})")
    expect(draft).to_have_value("第一篇草稿")
    page.evaluate("active=22; onActivated({windowId:8,tabId:22})")
    expect(title).to_have_text("阅读 22")
    expect(draft).to_have_value("")
    draft.fill("第二篇草稿")
    page.evaluate("active=21; onActivated({windowId:8,tabId:21})")
    expect(title).to_have_text("阅读 21")
    expect(draft).to_have_value("第一篇草稿")
    page.locator("[data-act=clip]").click()
    page.wait_for_function("sent.some(([id,m])=>id===21 && m.type==='CLIP_PAGE_WITH_RECEIPT' && m.sourceUrl===pageFor(id).url)")
    assert page.evaluate("queries.every(q=>q.windowId===8 && q.active && !q.currentWindow)")
    assert page.evaluate("sent.every(([id])=>[0,21,22].includes(id))")
    page.evaluate("active=22; onUpdated(22,{status:'complete'},pageFor(22))")
    expect(title).to_have_text("阅读 22")
    expect(draft).to_have_value("第二篇草稿")
    page.evaluate("active=21")
    page.locator("[data-act=clip]").click()
    assert page.evaluate("sent.filter(([,m])=>m.type==='CLIP_PAGE_WITH_RECEIPT').length") == 1
    page.goto("https://sip.invalid/popup.html")
    button = page.locator("#btn-companion-window")
    expect(button).to_be_visible()
    expect(page.locator("#btn-companion .mr-kbd")).to_have_text("⌥⇧B")
    expect(page.locator(".hero .btn-kbd")).to_have_text("⌥⇧T")
    page.keyboard.press("ArrowUp")
    expect(button).to_be_focused()
    page.keyboard.press("ArrowUp")
    expect(page.locator("#btn-companion")).to_be_focused()
    page.keyboard.press("ArrowDown")
    expect(button).to_be_focused()
    page.evaluate("document.activeElement.blur()")
    for width, scheme in [(256, "light"), (320, "light"), (360, "dark"), (376, "light"), (436, "light"), (540, "dark")]:
        page.set_viewport_size({"width": width, "height": 760})
        page.emulate_media(color_scheme=scheme)
        assert page.evaluate("document.body.scrollWidth === innerWidth && document.body.offsetWidth === innerWidth")
        content = page.locator(".wrap").bounding_box()
        assert content and abs(content["width"] - width) < 1
        bounds = page.locator(".hero").bounding_box()
        assert bounds and abs(bounds["x"] * 2 + bounds["width"] - width) < 1
        assert page.evaluate("""[...document.querySelectorAll('.menu-row,.mr-label,.safari-account button,.pref-row-sel,.hero,.hero > .btn-pri')]
          .every(el => el.scrollWidth <= el.clientWidth + 1)""")
        if evidence:
            page.mouse.move(1, 1)
            page.locator("#app").screenshot(path=evidence.with_name(f"safari-popup-{width}.png"), animations="disabled")
        page.locator("#btn-toggle-pair").click()
        expect(page.locator("#pair-code")).to_be_visible()
        assert page.evaluate("document.body.scrollWidth === innerWidth")
        page.locator("#btn-toggle-pair").click()
        page.locator("#btn-translate-quick").click()
        expect(page.locator("#translate-quick-panel")).to_be_visible()
        assert page.evaluate("document.body.scrollWidth === innerWidth")
        page.locator("#btn-translate-quick").click()
    page.set_viewport_size({"width": 436, "height": 760})
    page.emulate_media(color_scheme="light")
    button.click()
    assert page.evaluate("sent.some(([,m])=>m.type==='SIP_OPEN_COMPANION_WINDOW' && m.windowId===8 && m.tabId===21)")
    page.goto("https://sip.invalid/options.html#shortcuts")
    expect(page.locator("#shortcuts")).to_be_visible()
    expect(page.locator("#btnShortcuts")).to_have_count(0)
    page.locator("#btnMenu").click()
    page.locator('[data-nav="media"]').click()
    expect(page.locator("body")).to_contain_text("Safari 的「设置 → 网站 → 麦克风」")
    expect(page.locator("#btnOpenMicSettings")).to_have_count(0)


def main():
    parser = ArgumentParser()
    parser.add_argument("--extension", type=Path, default=Path(".output/safari-mv2"))
    parser.add_argument("--evidence", type=Path)
    parser.add_argument("--webkit", type=Path)
    args = parser.parse_args()
    root = args.extension.resolve()
    manifest = json.loads((root / "manifest.json").read_text())
    assert manifest["manifest_version"] == 2

    def local_only(route):
        url = urlparse(route.request.url)
        target = (root / url.path.lstrip("/")).resolve()
        if url.hostname == "sip.invalid" and root in target.parents and target.is_file():
            route.fulfill(path=target)
        else:
            route.abort()

    with sync_playwright() as playwright:
        browser = playwright.webkit.launch(executable_path=args.webkit)
        page = browser.new_page(viewport={"width": 436, "height": 760}, locale="zh-CN")
        page.set_default_timeout(5000)
        page.route("**/*", local_only)
        page.add_init_script(FIXTURE.replace("__TEST_MANIFEST__", json.dumps(manifest)))
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        try:
            verify_bili(page, root)
            verify_x_clip(page, root)
            verify(page, args.evidence)
            assert not errors, errors
            print("WebKit：B 站按钮居中、面板打开、X 帖子剪藏、跨页草稿、跨窗隔离、剪藏来源、弹窗、快捷键和麦克风引导通过")
        finally:
            if errors:
                print(errors[:3])
            if args.evidence:
                page.screenshot(path=args.evidence)
            browser.close()


if __name__ == "__main__":
    main()
