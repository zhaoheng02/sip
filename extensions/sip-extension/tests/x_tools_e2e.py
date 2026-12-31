"""
[INPUT]: Chrome MV3 产物、Playwright Chromium 和模拟 X 页面结构的本地夹具（拦截 x.com 请求，不访问外网）。
[OUTPUT]: 实测浏览量补显（操作栏标签与 GraphQL 钩子两路）、传播表现火苗与详情、点赞收录联系人、@ 按钮与 @@ 打开选择器、拼音检索插入、设置页通讯录备注检索、开关即时生效。
[POS]: X 增强功能的浏览器端回归。只在隔离配置中运行。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
from argparse import ArgumentParser
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


def iso(delta):
    return (datetime.now(timezone.utc) - delta).isoformat().replace("+00:00", "Z")


def page_html():
    two_hours = iso(timedelta(hours=2))
    three_hours = iso(timedelta(hours=3))
    return f"""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>X fixture</title>
<style>body{{background:#fff;font:15px sans-serif;margin:0}}main{{width:600px;margin:0 auto}}
article{{border-bottom:1px solid #eee;padding:12px}}[role=group]{{display:flex;justify-content:space-between;max-width:420px;margin-top:8px}}
[role=group]>div{{display:flex}}[data-testid=User-Name]{{display:flex;gap:4px;align-items:center}}
#composer{{padding:12px;border-bottom:1px solid #eee}}[contenteditable]{{min-height:40px;border:1px solid #ddd;padding:6px}}
[data-testid=toolBar]{{display:flex;justify-content:space-between;align-items:center;margin-top:6px}}
[data-testid=ScrollSnap-List]{{display:flex;gap:4px}}button{{width:34px;height:34px}}</style></head>
<body><nav><a data-testid="AppTabBar_Profile_Link" href="/me_test">个人资料</a></nav><main>
<div id="composer"><div contenteditable="true" data-testid="tweetTextarea_0" role="textbox"></div>
<div data-testid="toolBar"><div data-testid="ScrollSnap-List"><button data-testid="gifSearchButton"><svg width="20" height="20" style="color:rgb(29,155,240)"></svg></button></div>
<button data-testid="tweetButtonInline" style="width:60px">发帖</button></div></div>
<article data-testid="tweet" id="t1">
  <div data-testid="User-Name"><a href="/vista8"><span>向阳乔木</span></a><a href="/vista8"><span>@vista8</span></a><a href="/vista8/status/111"><time datetime="{two_hours}">2小时</time></a></div>
  <a href="/vista8"><img alt="" width="1" height="1" src="https://pbs.twimg.com/profile_images/1/a.jpg"></a>
  <div data-testid="tweetText">第一条</div>
  <div role="group" aria-label="3 条回复、5 次转帖、20 个喜欢、1,234 次观看">
    <div><button data-testid="reply">3</button></div><div><button data-testid="retweet">5</button></div>
    <div><button data-testid="like" aria-label="20 个喜欢">20</button></div><div><button data-testid="bookmark"></button></div>
  </div>
</article>
<article data-testid="tweet" id="t2">
  <div data-testid="User-Name"><a href="/elon"><span>Elon</span></a><a href="/elon/status/222"><time datetime="{three_hours}">3小时</time></a></div>
  <div data-testid="tweetText">second</div>
  <div role="group" aria-label="1 reply">
    <div><button data-testid="reply">1</button></div><div><button data-testid="retweet">0</button></div>
    <div><button data-testid="like">0</button></div><div><button data-testid="bookmark"></button></div>
  </div>
</article></main>
<script>
document.addEventListener('click', e => {{
  const b = e.target.closest('[data-testid="like"]');
  if (b) setTimeout(() => {{ b.dataset.testid = 'unlike'; }}, 60);
}});
setTimeout(() => fetch('/i/api/graphql/abc/HomeTimeline').then(r => r.json()), 400);
</script></body></html>"""


def run(extension, evidence):
    evidence.mkdir(exist_ok=True, parents=True)
    with TemporaryDirectory(prefix="sip-x-") as profile, sync_playwright() as pw:
        ctx = pw.chromium.launch_persistent_context(
            profile, channel="chromium", headless=True, locale="zh-CN",
            viewport={"width": 1100, "height": 800}, color_scheme="light",
            ignore_default_args=["--disable-extensions"],
            args=[f"--disable-extensions-except={extension}", f"--load-extension={extension}",
                  "--disable-background-networking", "--disable-sync", "--no-first-run",
                  "--proxy-server=http://127.0.0.1:1", "--proxy-bypass-list=<-loopback>"],
        )
        ctx.set_default_timeout(6000)

        def handle(route):
            url = route.request.url
            if "/i/api/graphql/" in url:
                body = {
                    "data": {
                        "timeline": [
                            {
                                "rest_id": "222",
                                "views": {"count": "98765"},
                                "legacy": {"id_str": "222"},
                                "core": {
                                    "user_results": {
                                        "result": {
                                            "core": {"screen_name": "dotey", "name": "宝玉"},
                                            "relationship_perspectives": {"following": True},
                                        }
                                    }
                                },
                            }
                        ]
                    }
                }
                route.fulfill(status=200, content_type="application/json", body=json.dumps(body))
            elif urlsplit(url).netloc == "x.com":
                route.fulfill(status=200, content_type="text/html; charset=utf-8", body=page_html())
            else:
                route.fulfill(status=204, body="")

        ctx.route("**/*", lambda route: handle(route) if not route.request.url.startswith("chrome-extension://") else route.continue_())
        try:
            worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
            ext_id = urlsplit(worker.url).netloc
            for p in list(ctx.pages):
                if p.url.startswith("chrome-extension://"):
                    p.close()
            page = ctx.new_page()
            page.goto("https://x.com/home")

            # -- 浏览量：标签解析与 GraphQL 钩子两路 --
            t1_views = page.locator("#t1 .sip-xv")
            t2_views = page.locator("#t2 .sip-xv")
            expect(t1_views).to_contain_text("1234")
            expect(t2_views).to_contain_text("9.8万")
            expect(t1_views.locator(".sip-xv-btn")).to_have_attribute("aria-label", "1,234 次浏览")
            assert page.locator("#t1 [role=group] > .sip-xv + div [data-testid=bookmark]").count() == 1, "浏览量插在书签前"
            expect(page.locator(".sip-xm")).to_have_count(0)

            # -- 点赞后收录联系人 --
            page.locator("#t1 [data-testid=like]").click()
            expect(page.locator("#t1 [data-testid=unlike]")).to_have_count(1)
            stored = None
            for _ in range(30):
                stored = worker.evaluate("async()=>(await chrome.storage.local.get('sip_x_contacts_v1')).sip_x_contacts_v1")
                handles = {c["handle"] for c in (stored or {}).get("me_test", {}).get("contacts", [])}
                if {"vista8", "dotey"} <= handles:
                    break
                page.wait_for_timeout(100)
            by_handle = {c["handle"]: c for c in stored["me_test"]["contacts"]}
            assert by_handle["vista8"]["likeCount"] == 1 and "xyqm" in by_handle["vista8"]["search"], by_handle
            assert by_handle["dotey"]["following"] is True and "baoyu" in by_handle["dotey"]["search"], by_handle

            # -- @ 按钮：拼音检索已关注与互动联系人并插入 --
            editor = page.locator("[data-testid=tweetTextarea_0]")
            editor.click()
            page.keyboard.type("你好")
            launch = page.locator(".sip-x-mention-host").locator(".launch")
            expect(launch).to_be_visible()
            launch.click()
            picker = page.locator(".sip-x-mention-host").locator(".picker")
            expect(picker).to_be_visible()
            search = picker.locator("input")
            expect(search).to_be_focused()
            search.fill("baoyu")
            expect(picker.locator(".option")).to_have_count(1)
            expect(picker.locator(".option").first).to_contain_text("@dotey")
            search.fill("xyqm")
            expect(picker.locator(".option")).to_have_count(1)
            expect(picker.locator(".option").first).to_contain_text("@vista8")
            page.screenshot(path=evidence / "picker.png")
            search.press("Enter")
            expect(picker).to_be_hidden()
            expect(editor).to_have_text("你好 向阳乔木 @vista8 ")

            # -- 输入 @@ 打开，Escape 关闭并回到正文 --
            editor.click()
            page.keyboard.press("End")
            page.keyboard.type("@@")
            expect(picker).to_be_visible()
            page.keyboard.press("Escape")
            expect(picker).to_be_hidden()

            # -- 传播表现：设置开启后即时出现 --
            worker.evaluate("""async()=>{const k='sip_ext_settings_v1';const cur=(await chrome.storage.local.get(k))[k]||{};
              await chrome.storage.local.set({[k]:{...cur,xMomentumEnabled:true}});}""")
            badge = page.locator("#t1 .sip-xm-btn")
            expect(badge).to_contain_text("/时")
            badge.click()
            panel = page.locator("sip-x-momentum").locator(".panel")
            expect(panel).to_be_visible()
            expect(panel).to_contain_text("传播表现")
            expect(panel).to_contain_text("1,234")
            page.screenshot(path=evidence / "momentum.png")
            page.keyboard.press("Escape")
            expect(panel).to_be_hidden()

            # -- 关闭浏览量后立即移除 --
            worker.evaluate("""async()=>{const k='sip_ext_settings_v1';const cur=(await chrome.storage.local.get(k))[k]||{};
              await chrome.storage.local.set({[k]:{...cur,xViewCountsEnabled:false,xMentionsEnabled:false}});}""")
            expect(page.locator(".sip-xv")).to_have_count(0)
            expect(page.locator(".sip-x-mention-host")).to_have_count(0)

            # -- 设置页：备注后可按备注拼音检索 --
            opts = ctx.new_page()
            opts.goto(f"chrome-extension://{ext_id}/options.html#x-tools")
            group = opts.locator("#x-tools")
            expect(group).to_be_visible()
            expect(group.locator("[data-toggle=xMomentumEnabled]")).to_be_checked()
            expect(group.locator("[data-toggle=xViewCountsEnabled]")).not_to_be_checked()
            row = group.locator(".xc-row[data-handle=vista8]")
            expect(row).to_be_visible()
            row.locator("[data-xc-note]").fill("播客搭档")
            row.locator("[data-xc-note]").press("Enter")
            expect(group.locator(".xc-row[data-handle=vista8] .xc-status")).to_have_text("✓ 已保存")
            group.locator("#xcSearch").fill("bkdd")
            expect(group.locator(".xc-row")).to_have_count(1)
            group.locator("#xcSearch").fill("nobody")
            expect(group.locator(".xc-row")).to_have_count(0)
            group.locator("#xcSearch").fill("")
            group.locator("#xcAdd [name=handle]").fill("https://x.com/Karpathy")
            group.locator("#xcAdd button[type=submit]").click()
            expect(group.locator("#xcAdd .xc-status")).to_have_text("✓ 已添加 @karpathy")
            remove = group.locator(".xc-row[data-handle=karpathy] [data-xc-remove]")
            remove.click()
            expect(remove).to_have_text("确认删除")
            remove.click()
            expect(group.locator(".xc-row[data-handle=karpathy]")).to_have_count(0)
            opts.screenshot(path=evidence / "options.png", full_page=False)
            print("x tools e2e ok")
        except Exception:
            for i, p in enumerate(ctx.pages):
                try:
                    p.screenshot(path=evidence / f"failure-{i}.png")
                except Exception:
                    pass
            raise
        finally:
            ctx.close()


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("--extension", type=Path, default=Path(".output/chrome-mv3"))
    parser.add_argument("--evidence", type=Path, default=Path("/tmp/sip-x-tools-e2e"))
    args = parser.parse_args()
    run(args.extension.resolve(), args.evidence)
