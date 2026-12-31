"""
[INPUT]: Chrome MV3、临时浏览器和受控的回环事件流。
[OUTPUT]: 验证中外文保存提示、记笔记入口、精简选文操作、原文笔记、Shift 连续换段和草稿恢复。验证按需请求、流式短答、复制、提示词、停止、Shift 和单词折叠。
[POS]: 从选区驱动真实扩展。仅对合成正文和临时配对提供回答。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
from argparse import ArgumentParser
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event

from playwright.sync_api import expect, sync_playwright

from e2e_harness import install_fast_screenshot_patch
from reading_e2e import SHIFT_TEXT, QUOTE, fixture_server, set_settings
from selection_keyboard_e2e import select_translated_range

STREAM = "/api/ext/ai/ask/stream"
LOOKUP = "/api/ext/lookup"
FIRST = "记录越清楚，"
TAIL = "读者就越容易理解前后发生了什么变化。"
TEMPLATE = "压缩成一句标题，保留核心信息。"


def routes(gates):
    def serve(handler, path, count, body):
        if path == LOOKUP and body.get("text") == "record":
            handler.response(200, {"ok": True, "mode": "lookup", "translation": "记录，记载。这里指对变化过程的书面记录。"})
        elif path == "/api/ext/quick-prompts":
            handler.response(200, {"ok": True, "initialized": True, "prompts": [
                {"id": "test", "title": "拟标题", "body": TEMPLATE, "scope": "article"},
            ]})
        elif path == "/api/ext/atlas/lookup":
            handler.response(200, {"ok": True, "found": True, "word": "record", "tip": "作名词时重音在前，作动词时重音在后。",
                                   "collocations": ["keep a record | 留下记录", "on record | 有记录以来"],
                                   "cefr": "A2", "topicZh": "生活", "us": "ˈrekərd"})
        elif path == "/api/ext/study/word-tips":
            handler.response(200, {"ok": True, "contextMeaning": "记录", "tips": []})
        elif path == STREAM:
            handler.send_response(200)
            handler.send_header("Content-Type", "text/event-stream; charset=utf-8")
            handler.send_header("Connection", "close")
            handler.end_headers()

            def emit(event, data):
                handler.wfile.write(f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n".encode())
                handler.wfile.flush()

            try:
                emit("think", {"delta": "不可复制的思考"})
                value = {2: "例" * 260, 3: "清晰的记录让变化一目了然"}.get(count, FIRST)
                emit("delta", {"delta": value})
                if count in gates:
                    gates[count].wait(7)
                    emit("delta", {"delta": TAIL})
                    value += TAIL
                emit("done", {"ok": True, "answer": value})
            except (BrokenPipeError, ConnectionResetError):
                pass
        else:
            return False
        return True
    return serve


def test_notes(page, worker, fixture, evidence):
    set_settings(worker, fixture.origin, selectionActionMode="toolbar", shiftHoverParagraph=True)
    page.goto(fixture.origin + "/article")
    expect(page.get_by_role("button", name="Sip 快捷菜单")).to_be_visible()
    quote = page.locator("#quote-second")
    before = (len(fixture.bodies(STREAM)), len(fixture.bodies(LOOKUP)))
    card = page.get_by_role("dialog", name="Sip 语境查词与高亮")
    field = card.get_by_role("textbox", name="我的笔记")
    select_translated_range(quote, 0, len(QUOTE))
    page.locator("[data-pill-act=note]").click()
    expect(field).to_be_focused()
    expect(card.locator(".note-quote")).to_have_text(QUOTE)
    field.fill("先记下变化，再写判断。")
    field.press("Enter")
    field.press_sequentially("Test")
    assert not fixture.bodies("/api/ext/highlight/add")
    card.get_by_role("button", name="自定义", exact=True).click()
    card.get_by_role("button", name="记笔记", exact=True).click()
    expect(field).to_have_value("先记下变化，再写判断。\nTest")
    field.fill("下次做版本复盘时，把变更前后的例子放在一起。")
    expect(card.get_by_text("原文、翻译一起存", exact=True)).to_be_visible()
    card.screenshot(path=evidence / "note.png")
    field.press("Control+Enter")
    expect(card.get_by_text("已保存到 Sip 笔记")).to_be_visible()
    saved, = fixture.bodies("/api/ext/highlight/add")
    assert saved["quoteOrig"] == QUOTE and saved["sourceUrl"] == page.url
    assert saved["note"] == field.input_value() and saved["quoteZh"] == ""
    assert json.loads(saved["anchorJson"])["quote"]["exact"] == QUOTE
    page.keyboard.press("Escape")
    select_translated_range(quote, 0, len(QUOTE))
    worker.evaluate("""async ([url, text]) => {
      const tab = (await chrome.tabs.query({})).find(t => t.url === url);
      await chrome.tabs.sendMessage(tab.id, {type:"OPEN_SELECTION_NOTE", text});
    }""", [page.url, QUOTE])
    expect(field).to_have_value(saved["note"])
    field.fill("在原笔记上修订")
    card.get_by_role("button", name="更新笔记").click()
    expect(card.get_by_text("已保存到 Sip 笔记")).to_be_visible()
    assert len(fixture.bodies("/api/ext/highlight/add")) == 1
    assert fixture.bodies("/api/ext/highlight/update") == [{"id": "fixture-highlight-1", "note": "在原笔记上修订"}]
    assert before == (len(fixture.bodies(STREAM)), len(fixture.bodies(LOOKUP)))
    print("PASS direct note without translation or AI, return to original, update without duplicate")

    with fixture.lock:
        fixture.highlights[0]["note"] = "其他窗口的新笔记"
    field.fill("我的临时想法")
    card.get_by_role("button", name="更新笔记").click()
    expect(card.get_by_text("笔记已更改，草稿已保留")).to_be_visible()
    expect(field).to_have_value("我的临时想法")
    assert len(fixture.bodies("/api/ext/highlight/update")) == 1

    page.set_viewport_size({"width": 1100, "height": 780})
    page.goto(fixture.origin + "/shift")
    expect(page.get_by_role("button", name="Sip 快捷菜单")).to_be_visible()
    page.evaluate("""() => {
      const p=document.createElement("p"); p.id="other-paragraph";
      p.textContent="Another example should appear in the pinned card when the reader presses Shift.";
      document.querySelector("article").append(p);
    }""")
    paragraph = page.locator("#shift-paragraph")
    paragraph.hover()
    page.keyboard.down("Shift")
    note_button = paragraph.get_by_role("button", name="给整段记笔记")
    expect(note_button).to_be_visible()
    page.keyboard.up("Shift")
    assert note_button.evaluate("el => getComputedStyle(el, '::before').content") == '"记笔记"'
    note_button.click()
    expect(field).to_be_focused()
    expect(card.locator(".note-quote")).to_have_text(SHIFT_TEXT)
    expect(card.get_by_text("原文、翻译一起存", exact=True)).to_be_visible()
    field.fill("这是第一段的笔记")
    card.get_by_role("button", name="保存到 Sip", exact=True).click()
    expect(card.get_by_text("已保存到 Sip 笔记")).to_be_visible()
    full = fixture.bodies("/api/ext/highlight/add")[-1]
    assert full["quoteOrig"] == SHIFT_TEXT and full["quoteZh"] == "合成段落译文。"
    assert full["note"] == "这是第一段的笔记"
    field.fill("第一段未存的想法")
    card.get_by_role("button", name="固定弹窗", exact=True).click()
    card.locator(".head-grip").click()
    other = page.locator("#other-paragraph")
    other.hover(position={"x": 7, "y": 6})
    origin = card.bounding_box()
    page.keyboard.press("Shift")
    expect(card.locator(".note-quote")).to_have_text(other.inner_text())
    expect(field).to_have_value("")
    assert abs(card.bounding_box()["x"] - origin["x"]) < 2
    assert abs(card.bounding_box()["y"] - origin["y"]) < 2
    expect(other.locator(".sip-ext-tr")).to_have_count(0)
    paragraph.hover(position={"x": 7, "y": 6})
    page.keyboard.press("Shift")
    expect(field).to_have_value("第一段未存的想法")
    card.get_by_role("button", name="翻译", exact=True).click()
    expect(card.get_by_text("第二处引文的语境译文。")).to_be_visible()
    expect(card.get_by_role("button", name="析句")).to_have_count(0)
    expect(card.get_by_role("button", name="追问", exact=True)).to_be_visible()
    other.hover(position={"x": 7, "y": 6})
    page.keyboard.press("Shift")
    expect(card.locator(".orig-preview")).to_have_text(other.inner_text())
    expect(card.get_by_role("button", name="取消固定")).to_be_visible()
    card.get_by_role("button", name="记笔记", exact=True).click()
    field.fill("第二段的笔记")
    paragraph.hover(position={"x": 7, "y": 6})
    page.keyboard.press("Shift")
    expect(field).to_have_value("第二段的笔记")
    assert len(fixture.bodies("/api/ext/highlight/add")) == 2
    page.screenshot(path=evidence / "pinned-note.png")
    card.locator(".note-quote").click()
    paragraph.hover(position={"x": 7, "y": 6})
    page.keyboard.press("Shift")
    expect(field).to_have_value("第一段未存的想法")
    select_translated_range(other, 0, 15)
    expect(page.locator("[data-pill-act=note]")).to_be_visible()
    page.keyboard.press("Shift")
    expect(card.locator(".note-quote")).to_have_text("Another example")
    expect(field).to_have_value("")
    chinese = "生活馈赠了许多意想不到的礼物。"
    other.evaluate("(p, text) => p.textContent = text", chinese)
    select_translated_range(other, 0, len(chinese))
    page.keyboard.press("Shift")
    expect(card.locator(".note-quote")).to_have_text(chinese)
    expect(card.get_by_text("随原文一起保存", exact=True)).to_be_visible()
    print("PASS inline paragraph note, pinned follow, per-quote draft and typing protection")


def run(extension, evidence):
    install_fast_screenshot_patch()
    evidence.mkdir(parents=True, exist_ok=True)
    gates = {index: Event() for index in (1, 4, 5)}
    with fixture_server(routes(gates)) as fixture, TemporaryDirectory(prefix="sip-quick-") as profile, sync_playwright() as pw:
        context = pw.chromium.launch_persistent_context(
            profile, channel="chromium", headless=True, viewport={"width": 840, "height": 680},
            ignore_default_args=["--disable-extensions"],
            args=[
                f"--disable-extensions-except={extension}", f"--load-extension={extension}",
                f"--proxy-server={fixture.origin}", "--proxy-bypass-list=<-loopback>",
                "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                "--disable-background-networking", "--disable-component-update", "--disable-sync",
            ],
        )
        context.set_default_timeout(5000)
        page = context.pages[0]
        context.grant_permissions(["clipboard-read", "clipboard-write"], origin=fixture.origin)
        try:
            worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker")
            set_settings(worker, fixture.origin, selectionActionMode="toolbar")
            page.goto(fixture.origin + "/article")
            page.bring_to_front()
            expect(page.get_by_role("button", name="Sip 快捷菜单")).to_be_visible()
            quote = page.locator("#quote-second")
            card = page.get_by_role("dialog", name="Sip 语境查词与高亮")
            answer = card.locator(".quick-answer")

            def click(name):
                card.get_by_role("button", name=name, exact=True).click()

            select_translated_range(quote, 0, len(QUOTE))
            page.locator("[data-pill-act=translate]").hover()
            page.locator("[data-pill-act=process]").click()
            expect(card).to_be_visible()
            assert not fixture.bodies(LOOKUP) and not fixture.bodies(STREAM)
            click("总结")
            expect(answer).to_have_text(FIRST)
            expect(card.get_by_text("生成中…")).to_be_visible()
            first = fixture.bodies(STREAM)[0]
            assert first["text"] == QUOTE and not first.get("history") and "200" in first["question"]
            card.screenshot(path=evidence / "stream.png")
            gates[1].set()
            expect(answer).to_have_text(FIRST + TAIL)
            click("复制")
            expect(card.get_by_text("已复制")).to_be_visible()
            assert page.evaluate("navigator.clipboard.readText()") == FIRST + TAIL
            click("解释")
            expect(answer).to_have_text("例" * 199 + "…")
            click("总结")
            expect(answer).to_have_text(FIRST + TAIL)
            assert len(fixture.bodies(STREAM)) == 2
            card.screenshot(path=evidence / "summary.png")
            print("PASS first delta before done, exact copy, cap, cached summary and no prefetch")
            click("自定义")
            prompt = card.get_by_label("自定义要求")
            expect(card.locator("select")).to_have_count(0)
            click("快捷提示词")
            template = card.get_by_role("menuitemradio", name="拟标题")
            expect(template).to_be_focused()
            card.screenshot(path=evidence / "templates.png")
            page.keyboard.press("Escape")
            expect(card.get_by_role("menu")).to_have_count(0)
            click("快捷提示词")
            template.click()
            expect(prompt).to_have_value(TEMPLATE)
            assert len(fixture.bodies(STREAM)) == 2
            prompt.fill(TEMPLATE + "不要标点")
            prompt.press("Control+Enter")
            expect(answer).to_have_text("清晰的记录让变化一目了然")
            expect(card.get_by_role("button", name="重新生成", exact=True)).to_be_enabled()
            assert TEMPLATE + "不要标点" in fixture.bodies(STREAM)[2]["question"]
            assert not fixture.bodies(LOOKUP)
            card.screenshot(path=evidence / "custom.png")
            page.emulate_media(color_scheme="dark")
            page.set_viewport_size({"width": 338, "height": 490})
            expect(prompt).to_be_visible()
            assert prompt.evaluate("el => getComputedStyle(el).outlineStyle") == "none"
            assert card.evaluate("el => el.scrollWidth <= el.clientWidth + 1")
            page.wait_for_function("""() => document.querySelector('#sip-ext-popover-host').shadowRoot
              .querySelector('.quick-editor').getAnimations().every(a => a.playState !== 'running')""")
            card.screenshot(path=evidence / "custom-dark.png")
            page.emulate_media(color_scheme="light")
            page.set_viewport_size({"width": 840, "height": 680})
            click("总结")
            click("自定义")
            expect(answer).to_have_text("清晰的记录让变化一目了然")
            click("重新生成")
            expect(answer).to_have_text(FIRST)
            click("停止")
            gates[4].set()
            expect(card.get_by_text("已停止")).to_be_visible()
            click("重新生成")
            expect(answer).to_have_text(FIRST)
            click("总结")
            gates[5].set()
            expect(answer).to_have_text(FIRST + TAIL)
            click("翻译")
            expect(card.get_by_text("第二处引文的语境译文。")).to_be_visible()
            assert len(fixture.bodies(LOOKUP)) == 1
            print("PASS prompt template, edit, stop, switching and deferred translation")
            page.keyboard.press("Escape")
            set_settings(worker, fixture.origin, selectionActionMode="off", shiftHoverParagraph=True)
            page.reload()
            expect(page.get_by_role("button", name="Sip 快捷菜单")).to_be_visible()
            select_translated_range(quote, 0, len(QUOTE))
            page.keyboard.press("Shift+ArrowLeft")
            expect(card).to_have_count(0)
            select_translated_range(quote, 0, len(QUOTE))
            page.keyboard.press("Shift")
            expect(card.get_by_text("第二处引文的语境译文。")).to_be_visible()
            page.keyboard.press("Escape")
            select_translated_range(quote, 0, len(QUOTE))
            worker.evaluate("""async ([url, text]) => {
              const tab = (await chrome.tabs.query({})).find(t => t.url === url);
              await chrome.tabs.sendMessage(tab.id, {type:"OPEN_SELECTION_PROCESS", text});
            }""", [page.url, QUOTE])
            expect(card.locator(".quick-content")).to_be_visible()
            assert len(fixture.bodies(STREAM)) == 5
            page.keyboard.press("Escape")
            select_translated_range(quote, QUOTE.index("record"), len("record"))
            page.keyboard.press("Shift")
            expect(card.get_by_text("常用搭配", exact=True)).to_be_visible()
            assert not any("atlas/lookup" in path or "word-tips" in path for _, path, _ in fixture.calls)
            expect(card.get_by_text("记录，记载。", exact=False)).to_be_visible()
            card.screenshot(path=evidence / "word.png")
            click("调整字号")
            expect(card.get_by_role("menuitemradio", name="标准")).to_be_focused()
            card.screenshot(path=evidence / "font.png")
            page.keyboard.press("ArrowDown")
            expect(card.get_by_role("menuitemradio", name="偏大")).to_be_focused()
            page.keyboard.press("Enter")
            expect(card.get_by_role("menu")).to_have_count(0)
            expect(card.locator(".font-btn")).to_have_attribute("data-tip", "字号 · 偏大")
            click("常用搭配")
            expect(card.get_by_text("keep a record")).to_be_visible()
            centers = card.locator(".title-row .term, .title-row .badge").evaluate_all(
                "nodes => nodes.map(n=>{const r=n.getBoundingClientRect();return r.y+r.height/2})")
            assert len(centers) == 3 and max(centers) - min(centers) < 1
            card.screenshot(path=evidence / "usage.png")
            click("记忆技巧")
            expect(card.get_by_text("keep a record")).to_have_count(0)
            expect(card.get_by_text("本句含义", exact=False)).to_be_visible()
            click("记忆技巧")
            click("记忆技巧")
            assert len(fixture.bodies("/api/ext/study/word-tips")) == 1
            page.keyboard.press("Escape")
            long_text = (QUOTE + ". ") * 20
            quote.evaluate("(node, text) => node.textContent = text", long_text)
            select_translated_range(quote, 0, len(long_text))
            page.keyboard.press("Shift")
            expect(card.get_by_text("第二处引文的语境译文。")).to_be_visible()
            assert fixture.bodies(LOOKUP)[-1]["text"] == long_text.strip()
            page.keyboard.press("Escape")
            set_settings(worker, fixture.origin, selectionActionMode="off", shiftHoverParagraph=False)
            page.reload()
            expect(page.get_by_role("button", name="Sip 快捷菜单")).to_be_visible()
            select_translated_range(quote, 0, len(QUOTE))
            page.keyboard.press("Shift")
            expect(card).to_have_count(0)
            print("PASS Shift, context menu message and lazy word tools")
            test_notes(page, worker, fixture, evidence)
        except Exception:
            page.screenshot(path=evidence / "failure.png")
            raise
        finally:
            for gate in gates.values():
                gate.set()
            context.close()


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("--extension", type=Path, required=True)
    parser.add_argument("--evidence", type=Path, required=True)
    args = parser.parse_args()
    run(args.extension.resolve(), args.evidence.resolve())
