"""
[INPUT]: Chrome MV3 生产包、隔离 Chromium、本地文章和模拟 Web Speech 事件。
[OUTPUT]: 验证单词打断后续读、锚点变化不中断、大写与隐藏文字选区、文字片段链接。验证原位高亮、跳句、拖选操作条及右键选文校验。验证未配置服务的弹窗入口、手势重试、语言、倍速和停止。验证重载后选文、双语和再听一次。
[POS]: 只在临时浏览器的扩展内容脚本中模拟语音，不依赖操作系统音色或外部账号。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from playwright.sync_api import expect, sync_playwright
from reading_e2e import PAGE, QUOTE, drag_text, set_settings
from selection_recovery_e2e import select

SPEECH = """
globalThis.events = [];
void Object.defineProperty(window, "speechSynthesis", {value: {
  speak(u) {
    events.push([u.text, u.lang, u.rate]);
    if (events.length === 1) u.onerror({error: "not-allowed"});
    else globalThis.current = u;
  },
  pause() { events.push("paused"); },
  resume() { events.push("resumed"); },
  cancel() { events.push("cancelled"); current.onend(); }
}});
"""


def run():
    folder = Path(os.getenv("SIP_EXT_PATH", Path(__file__).resolve().parents[1] / ".output/chrome-mv3"))
    evidence = Path(os.environ["SIP_EXT_EVIDENCE"])
    evidence.mkdir(exist_ok=True, parents=True)
    with TemporaryDirectory() as profile, sync_playwright() as pw:
        context = pw.chromium.launch_persistent_context(
            profile, channel="chromium", headless=True, locale="zh-CN", ignore_default_args=["--disable-extensions"],
            args=[f"--disable-extensions-except={folder}", f"--load-extension={folder}",
                  "--disable-background-networking", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
        )
        context.set_default_timeout(7000)
        try:
            worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker", timeout=15000)
            base = worker.url.rsplit("/", 1)[0]
            set_settings(worker, "http://127.0.0.1:1", token="", voiceRate=1.25, selectionActionMode="toolbar")
            popup = context.new_page()
            popup.set_viewport_size({"width": 360, "height": 640})
            page = context.new_page()
            url = "https://example.org/article"
            article = "<article><p>Hello from the browser!</p><p>你好，这是朗读测试。</p><p>Last sentence!</p></article>"
            page.route(url, lambda route: route.fulfill(content_type="text/html", body=PAGE.format(body=article)))
            page.goto(url)
            expect(page.get_by_role("button", name="Sip 快捷菜单")).to_be_visible()
            audit = context.new_cdp_session(page)
            worlds = []
            audit.on("Runtime.executionContextCreated", lambda event: worlds.append(event["context"]))
            audit.send("Runtime.enable")
            world = next(w["id"] for w in worlds if w["origin"] == base)

            def speech(expression):
                response = audit.send("Runtime.evaluate", {
                    "contextId": world, "expression": expression, "returnByValue": True,
                })
                assert "exceptionDetails" not in response, response
                return response["result"].get("value")

            def click(name):
                # 面板填入正文后按钮会移位。连续两次位置相同才点击。
                previous = None
                for _ in range(80):
                    nodes = audit.send("Accessibility.getFullAXTree")["nodes"]
                    node = next((n for n in nodes if n["role"]["value"] == "button"
                                 and n.get("name", {}).get("value") == name), None)
                    box = node and audit.send("DOM.getBoxModel", {
                        "backendNodeId": node["backendDOMNodeId"]})["model"]["border"]
                    if box and box == previous:
                        page.mouse.click((box[0]+box[4])/2, (box[1]+box[5])/2)
                        return
                    previous = box
                    page.wait_for_timeout(50)
                raise AssertionError(name)

            def mark(kind="sentence"):
                return speech(f'Array.from(CSS.highlights.get("sip-reading-{kind}") || [], String).join("")')

            def selection_action(action, text):
                return worker.evaluate("""async ([type, text]) => {
                  const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
                  return chrome.tabs.sendMessage(tab.id,{type, text, url:tab.url}, {frameId:0});
                }""", [action, text])["ok"]

            speech(SPEECH)
            page.bring_to_front()
            popup.goto(base + "/popup.html")
            button = popup.locator('[data-voice-action="page"]')
            expect(button).to_contain_text("浏览器")
            popup.screenshot(clip=popup.locator(".wrap").bounding_box(), path=evidence / "browser-popup.png")
            button.click()
            click("开始播放")
            click("暂停")
            click("继续")
            assert speech("events") == [["Hello from the browser!", "en", 1.25]] * 2 + ["paused", "resumed"], speech("events")
            assert mark() == "Hello from the browser!"
            speech('current.onboundary({name:"word", charIndex:6, charLength:4})')
            assert mark("word") == "from"
            speech("current.onend()")
            assert speech("events.at(-1)") == ["你好，这是朗读测试。", "zh-CN", 1.25]
            assert mark() == "你好，这是朗读测试。" and not mark("word")
            page.set_viewport_size({"width": 760, "height": 420})
            speech('current.onboundary({name:"word", charIndex:5, charLength:2})')
            assert mark("word") == "朗读"
            page.screenshot(path=evidence / "browser-reading.png")
            page.set_viewport_size({"width": 1280, "height": 720})
            click("暂停")
            click("上一句")
            assert mark() == "Hello from the browser!"
            click("继续")
            assert speech("events.at(-1)[0]") == "Hello from the browser!"
            click("下一句")
            assert mark() == "你好，这是朗读测试。"
            click("停止")
            assert speech("events.at(-1)") == "cancelled"
            assert not mark()
            # 浏览器右键报告的内容必须仍与来源选区一致。选区跨节点且不包含前后的重复文字。
            page.evaluate("""() => {
              document.querySelector("article").innerHTML =
                '<p>First part. Next part!</p><p id="target">Before First <strong>part.</strong> Next part! After</p>';
              const p = document.querySelector("#target");
              getSelection().setBaseAndExtent(p.firstChild, 7, p.lastChild, 11);
            }""")
            assert not selection_action("READ_SELECTION", "stale selection")
            assert selection_action("READ_SELECTION", "First part. Next part!")
            click("暂停")
            assert mark().replace(" ", "") == "Firstpart." and speech("events.at(-2)[0]") == "First part."
            assert speech("Array.from(CSS.highlights.get('sip-reading-sentence'))[0].startContainer.parentElement.id") == "target"
            click("继续")
            speech("current.onend()")
            assert mark() == "Next part!"
            speech("current.onend()")
            assert not mark()
            click("关闭并停止")
            drag_text(page, page.locator("article p").first, "First part.")
            toolbar = page.get_by_role("toolbar", name="选区操作")
            expect(toolbar).to_be_visible()
            toolbar.screenshot(path=evidence / "selection-toolbar.png")
            toolbar.get_by_role("button", name="朗读", exact=True).click()
            click("暂停")
            assert mark() == "First part."
            click("继续")
            speech("current.onend()")
            assert not mark()
            click("关闭并停止")
            page.evaluate("""() => {
              document.querySelector("article").innerHTML =
                '<p>Before First paragraph.</p><p style="margin-top:120vh">Second paragraph! After</p>';
              const [a, b] = document.querySelectorAll("article p");
              getSelection().setBaseAndExtent(a.firstChild, 7, b.firstChild, 17);
            }""")
            assert selection_action("READ_SELECTION", "First paragraph. Second paragraph!")
            click("跟随滚动")
            assert mark() == "First paragraph."
            speech("current.onend()")
            assert mark() == "Second paragraph!" and page.evaluate("scrollY") == 0
            click("跟随滚动")
            page.wait_for_function("scrollY > 0")
            click("停止")
            assert not mark()
            # 大写样式和隐藏文字会让浏览器选区与源码文字不同，操作条仍应朗读。
            page.evaluate("""() => { document.querySelector("article").innerHTML =
              '<p><span style="text-transform:uppercase">hello big title</span><span style="display:none">hidden</span></p>'; }""")
            box = page.locator("article span").first.bounding_box()
            page.mouse.move(box["x"] + 1, box["y"] + box["height"] / 2)
            page.mouse.down()
            page.mouse.move(box["x"] + box["width"] + 40, box["y"] + box["height"] / 2, steps=6)
            page.mouse.up()
            expect(toolbar).to_be_visible()
            toolbar.get_by_role("button", name="朗读", exact=True).click()
            click("暂停")
            assert speech("events.at(-2)[0]") == "HELLO BIG TITLE", speech("events")
            click("停止")
            # 网站随滚动改写锚点时继续朗读。单词发音打断后从当前句接着读。真正换页才停止。
            page.evaluate("""() => { document.querySelector("article").innerHTML = '<p>One here!</p><p>Two here!</p>';
              getSelection().selectAllChildren(document.querySelector("article")); }""")
            assert selection_action("READ_SELECTION", "One here! Two here!")
            click("暂停")
            click("继续")
            page.evaluate("history.replaceState(null, '', '#section-2')")
            page.wait_for_timeout(800)
            speech("current.onend()")
            assert speech("events.at(-1)[0]") == "Two here!" and mark() == "Two here!"
            speech('current.onerror({error: "interrupted"})')
            click("继续")
            assert speech("events.at(-1)[0]") == "Two here!" and mark() == "Two here!"
            page.evaluate("history.pushState(null, '', '/other')")
            page.wait_for_function('!CSS.highlights.has("sip-reading-sentence")')
            # 从搜索结果的「跳到文字」链接进入时，标签地址带片段，网页地址不带。
            page.goto(url + "#:~:text=browser")
            expect(page.get_by_role("button", name="Sip 快捷菜单")).to_be_visible()
            world = next(w["id"] for w in reversed(worlds) if w["origin"] == base)
            speech(SPEECH + "events.push('ready');")
            assert ":~:" in worker.evaluate("async () => (await chrome.tabs.query({active:true,currentWindow:true}))[0].url")
            page.evaluate("getSelection().selectAllChildren(document.querySelector('article p'))")
            assert selection_action("READ_SELECTION", "Hello from the browser!")
            click("停止")
            assert not selection_action("READ_SELECTION", "stale selection")
            click("关闭并停止")
            options = context.new_page()
            options.goto(base + "/options.html#media")
            service = options.locator("#ttsService")
            service.select_option("browser")
            expect(service).to_have_value("browser")
            group = options.locator(".group").filter(has=service)
            group.evaluate('el => el.scrollIntoView({block: "center", behavior: "instant"})')
            options.screenshot(clip=group.bounding_box(), path=evidence / "browser-settings.png")
            options.reload()
            expect(service).to_have_value("browser")
            options.locator("#ttsConfigure").click()
            options.locator("#ttsProvider").select_option("azure")
            expect(options.locator("#ttsModel")).to_have_value("eastasia")
            options.locator(".tts-dialog").screenshot(path=evidence / "azure.png")
            page.bring_to_front()
            page.evaluate("""text => { document.querySelector("article").innerHTML = '<p id="quote"></p>';
              document.querySelector("#quote").textContent = text; }""", QUOTE)
            card = select(page, "#quote")
            card.get_by_role("button", name="内联朗读选文", exact=True).click()
            expect(card.locator(".tts-bar")).to_contain_text("浏览器")
            assert speech("events.at(-1)") == [QUOTE, "en", 1.25]
            assert mark() == QUOTE
            speech("current.onend()")
            expect(card.locator(".tts-bar")).to_have_count(0)
            page.keyboard.press("Escape")
            page.evaluate("""() => { document.querySelector("article").innerHTML =
              '<p>Hello!</p><p class="sip-ext-tr">你好！</p>'; }""")
            worker.evaluate("""async () => {
              const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
              await chrome.tabs.sendMessage(tab.id,{type:'LOCAL_VOICE', action:'both',url:tab.url});
            }""")
            click("暂停")
            click("继续")
            speech("current.onend()")
            assert speech("events.at(-1)") == ["你好！", "zh-CN", 1.25]
            assert mark() == "你好！"
            speech("current.onend()")
            click("再听一次")
            click("暂停")
            assert speech("events.at(-2)") == ["Hello!", "en", 1.25]
            click("停止")
            assert not mark()
            print("PASS browser reading, selection, highlights, seek, following, bilingual reading, preferences")
        finally:
            context.close()


if __name__ == "__main__":
    run()
