#!/usr/bin/env python3
"""
[INPUT]: Playwright、打包的阅读脚本和样式、合成的两行 PDF。
[OUTPUT]: 按 PDF 原始坐标双击与拖选，校验浏览器选区、查词消息和高亮位置。
[POS]: 检查离线阅读画布。运行 python3 book-engine/test_pdf_selection.py。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
import argparse
import gzip
from pathlib import Path

from playwright.sync_api import TimeoutError as PlaywrightTimeoutError, sync_playwright

ASSETS = Path(__file__).resolve().parents[1] / "ext/sip-native/assets/book-engine"
LINES = ("To have the orchestrator be able to use an", "elegant way, namely as tools.")
WIDTH, HEIGHT = 540, 180


def sample_pdf(rotation):
    # Courier 每字宽 0.6 em。水平压缩模拟 PDF 与系统默认字体的字宽差异。
    stream = f"BT /F 20 Tf 80 Tz 36 120 Td ({LINES[0]}) Tj 0 -30 Td ({LINES[1]}) Tj ET"
    objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
        f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {WIDTH} {HEIGHT}] /Rotate {rotation} "
        "/Resources << /Font << /F 4 0 R >> >> /Contents 5 0 R >>",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>",
        f"<< /Length {len(stream)} >>\nstream\n{stream}\nendstream",
    ]
    data = "%PDF-1.4\n"
    offsets = ["0000000000 65535 f "]
    for i, obj in enumerate(objects, 1):
        offsets.append(f"{len(data):010} 00000 n ")
        data += f"{i} 0 obj\n{obj}\nendobj\n"
    trailer = f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{len(data)}\n%%EOF"
    return (data + f"xref\n0 {len(offsets)}\n" + "\n".join(offsets) + "\n" + trailer).encode()


def read_selection(page):
    try:
        page.wait_for_function("messages.some(m => m.type === 'selection')", timeout=1000)
    except PlaywrightTimeoutError:
        # 记录未命中，继续核对其余坐标。
        return page.evaluate("getSelection().toString().trim()"), None
    return page.evaluate("""() => [getSelection().toString().trim(),
        messages.filter(m => m.type === "selection").at(-1)]""")


def check(browser, rotation, output):
    page = browser.new_page(viewport={"width": 864, "height": 1280 if rotation else 480}, device_scale_factor=2)
    failures = []
    page.on("pageerror", lambda error: failures.append(str(error)))
    script = gzip.decompress((ASSETS / "book-engine.js.gz").read_bytes())
    assert script == (ASSETS / "book-engine.js").read_bytes()
    files = {
        "index.html": ("text/html", (ASSETS / "index.html").read_bytes()),
        "book-engine.js": ("application/javascript", script),
        "book-engine.css": ("text/css", (ASSETS / "book-engine.css").read_bytes()),
        "sample.pdf": ("application/pdf", sample_pdf(rotation)),
    }

    if output:
        (output / f"sample-{rotation}.pdf").write_bytes(files["sample.pdf"][1])

    def respond(route):
        mime, body = files[route.request.url.split("/")[-1]]
        route.fulfill(content_type=mime, body=body)

    page.route("http://sip.test/**", respond)
    page.add_init_script("""window.messages = [];
        window.nsh = {postMessage: msg => messages.push(JSON.parse(msg))};""")
    page.goto("http://sip.test/engine/index.html")
    page.evaluate("""zoom => __sipBookController.openBook({
        url:'/sample.pdf', fileName:'sample.pdf', pdfZoom:zoom, appearance:{readMode:'scroll'}
    })""", 0.5 if rotation else 1)
    page.wait_for_selector(".sip-pdf-text-layer span", timeout=5000)
    advance = 20 * 0.6 * 0.8
    for zoom in ([0.5] if rotation else [1, 0.8]):
        page.evaluate("zoom => __sipBookController.setPdfZoom(zoom)", zoom)
        page.eval_on_selector(".sip-pdf-page-img", "img => img.decode()")
        box = page.locator(".sip-pdf-page-img").bounding_box()
        scale = box["width"] / (HEIGHT if rotation else WIDTH)
        for line, word in [(0, "orchestrator"), (1, "elegant"), (0, "an"), (0, "To")]:
            x = 36 + (LINES[line].index(word) + len(word) / 2) * advance
            y = 60 + 30 * line - 6
            if rotation:
                x, y = HEIGHT - y, x
            x, y = box["x"] + x * scale, box["y"] + y * scale
            page.evaluate("messages.length = 0")
            page.mouse.dblclick(x, y)
            selected, msg = read_selection(page)
            if output:
                page.screenshot(path=output / f"{rotation}-{zoom}-{word}.png")
            rect = (msg or {}).get("rect", {})
            axis, size, center = ("y", "height", y) if rotation else ("x", "width", x)
            offset = rect.get(axis, 0) + rect.get(size, 0) / 2 - center
            print(rotation, zoom, word, repr(selected), msg, f"offset={offset:.1f}px")
            if not (
                selected == word and msg and msg["text"] == word and msg["trigger"] == "dblclick"
                and abs(offset) <= 3 * scale
                and abs(rect[size] - len(word) * advance * scale) <= 3 * scale
            ):
                failures.append((rotation, zoom, word))
        if not rotation:
            page.evaluate("messages.length = 0")
            # 跨行拖选仍应返回完整短语，且不沿用上次双击查词的状态。
            start = 36 + (len(LINES[0]) - 1.9) * advance
            end = 36 + 6.9 * advance
            page.mouse.move(box["x"] + start * scale, box["y"] + 54 * scale)
            page.mouse.down()
            page.mouse.move(box["x"] + end * scale, box["y"] + 84 * scale, steps=20)
            page.mouse.up()
            selected, msg = read_selection(page)
            print(rotation, zoom, "drag", repr(selected), msg)
            if not (selected.split() == ["an", "elegant"] and msg
                    and msg["text"] == "an elegant" and msg["trigger"] == "drag"):
                failures.append((rotation, zoom, "drag"))
    page.close()
    return failures


def check_reflow(browser, output):
    page = browser.new_page(viewport={"width": 864, "height": 640}, device_scale_factor=2)
    failures = []
    page.on("pageerror", lambda error: failures.append(f"pageerror: {error}"))
    script = gzip.decompress((ASSETS / "book-engine.js.gz").read_bytes())
    assert script == (ASSETS / "book-engine.js").read_bytes()
    files = {
        "index.html": ("text/html", (ASSETS / "index.html").read_bytes()),
        "book-engine.js": ("application/javascript", script),
        "book-engine.css": ("text/css", (ASSETS / "book-engine.css").read_bytes()),
        "sample.pdf": ("application/pdf", sample_pdf(0)),
    }

    def respond(route):
        mime, body = files[route.request.url.split("/")[-1]]
        route.fulfill(content_type=mime, body=body)

    page.route("http://sip.test/**", respond)
    page.add_init_script("""window.messages = [];
        window.nsh = {postMessage: msg => messages.push(JSON.parse(msg))};""")
    page.goto("http://sip.test/engine/index.html")
    page.evaluate("""() => __sipBookController.openBook({
        url:'/sample.pdf', fileName:'sample.pdf', pdfZoom:1, appearance:{readMode:'scroll'}
    })""")
    page.wait_for_selector(".sip-pdf-text-layer span", timeout=5000)

    page.evaluate("messages.length = 0")
    page.evaluate("() => __sipBookController.pdfFourView.setViewMode('reflow')")
    page.wait_for_selector(".sip-pdf-bi-orig", timeout=5000)

    # Assert automatic cache-only hydration emitted and glossary button removed
    cache_msgs = page.evaluate("""() => messages.filter(m => m.type === 'pdfTranslateBlocks' && m.mode === 'cache')""")
    if not cache_msgs or not cache_msgs[0].get("blocks"):
        failures.append(("reflow", "missing-cache-hydration", cache_msgs))
    glossary_count = page.locator('[data-role="glossary-toggle"]').count()
    if glossary_count != 0:
        failures.append(("reflow", "glossary-button-present", glossary_count))

    # Double-click words inside .sip-pdf-bi-orig
    def find_word_rect(word):
        return page.evaluate("""(target) => {
            const el = document.querySelector('.sip-pdf-bi-orig');
            if (!el) return null;
            const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
            let n;
            while ((n = walker.nextNode())) {
                const idx = n.nodeValue.indexOf(target);
                if (idx >= 0) {
                    const r = document.createRange();
                    r.setStart(n, idx);
                    r.setEnd(n, idx + target.length);
                    const rects = Array.from(r.getClientRects()).filter(x => x.width >= 1 && x.height >= 1);
                    const box = rects[0] || r.getBoundingClientRect();
                    return { x: box.left, y: box.top, width: box.width, height: box.height, containerWidth: el.getBoundingClientRect().width };
                }
            }
            return null;
        }""", word)

    for word in ("orchestrator", "elegant"):
        wr = find_word_rect(word)
        if not wr:
            failures.append(("reflow", "word-not-found", word))
            continue
        cx = wr["x"] + wr["width"] / 2
        cy = wr["y"] + wr["height"] / 2
        page.evaluate("messages.length = 0")
        page.mouse.dblclick(cx, cy)
        selected, msg = read_selection(page)
        rect = (msg or {}).get("rect", {})
        print("reflow dblclick", word, repr(selected), msg)
        if not (
            selected == word
            and msg
            and msg["text"] == word
            and msg["trigger"] == "dblclick"
            and rect.get("width", 9999) < wr["containerWidth"] * 0.6
            and abs(rect.get("width", 0) - wr["width"]) <= 8
        ):
            failures.append(("reflow", "dblclick", word, selected, msg, wr))

    # Drag-select across "an elegant" inside .sip-pdf-bi-orig
    r_an = find_word_rect("an")
    r_el = find_word_rect("elegant")
    if r_an and r_el:
        page.evaluate("messages.length = 0")
        page.mouse.move(r_an["x"] + 2, r_an["y"] + r_an["height"] / 2)
        page.mouse.down()
        page.mouse.move(r_el["x"] + r_el["width"] - 1, r_el["y"] + r_el["height"] / 2, steps=16)
        page.mouse.up()
        selected, msg = read_selection(page)
        print("reflow drag", repr(selected), msg)
        if not (
            selected.split() == ["an", "elegant"]
            and msg
            and msg["text"] == "an elegant"
            and msg["trigger"] == "drag"
        ):
            failures.append(("reflow", "drag", selected, msg))
    else:
        failures.append(("reflow", "drag-words-missing"))

    # Clear selection before testing progressive translation & safe hover upgrade
    page.evaluate("() => { window.getSelection()?.removeAllRanges(); __sipBookController.pdfFourView.onSelectionCleared(); }")

    # Click toolbar translate button -> verify skeleton & translate request
    page.evaluate("messages.length = 0")
    page.locator('[data-role="page-translate"]').click()
    page.wait_for_selector(".sip-pdf-bi-skeleton", timeout=3000)
    tr_msgs = page.evaluate("""() => messages.filter(m => m.type === 'pdfTranslateBlocks' && m.mode === 'translate')""")
    if not tr_msgs or not tr_msgs[0].get("blocks"):
        failures.append(("reflow", "missing-translate-msg", tr_msgs))
        page.close()
        return failures
    job_id = tr_msgs[0]["jobId"]
    block_id = tr_msgs[0]["blocks"][0]["id"]

    # Inject draft phase -> verify draft text & status pill
    page.evaluate("""([jobId, blockId]) => __sipBookController.pdfFourView.applyTranslations({
        jobId, page: 1, phase: 'draft', aiReady: true, done: false,
        items: [{ id: blockId, translation: '初译文本预览', tier: 'draft' }]
    })""", [job_id, block_id])
    card = page.locator(f'[data-block-id="{block_id}"]')
    zh_text = card.locator(".sip-pdf-bi-zh").inner_text()
    pill_text = card.locator(".sip-pdf-bi-status-pill").inner_text()
    if "初译文本预览" not in zh_text or "初译" not in pill_text:
        failures.append(("reflow", "draft-state", zh_text, pill_text))

    # Hover card and inject final phase -> verify deferred upgrade while hovered
    box = card.bounding_box()
    page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
    page.evaluate("""([jobId, blockId]) => __sipBookController.pdfFourView.applyTranslations({
        jobId, page: 1, phase: 'final', aiReady: true, done: false,
        items: [{ id: blockId, translation: '精翻正式译文', tier: 'final' }]
    })""", [job_id, block_id])
    zh_while_hover = card.locator(".sip-pdf-bi-zh").inner_text()
    pill_while_hover = card.locator(".sip-pdf-bi-status-pill").inner_text()
    if zh_while_hover != "初译文本预览" or "精翻就绪" not in pill_while_hover:
        failures.append(("reflow", "deferred-while-hover", zh_while_hover, pill_while_hover))

    # Move mouse away -> verify deferred final text applies in place automatically
    page.mouse.move(5, 5)
    page.wait_for_function("""(blockId) => {
        const el = document.querySelector(`[data-block-id="${blockId}"] .sip-pdf-bi-zh`);
        return el && el.textContent === '精翻正式译文';
    }""", arg=block_id, timeout=3000)

    # Mark done
    page.evaluate("""([jobId]) => __sipBookController.pdfFourView.applyTranslations({
        jobId, page: 1, phase: 'done', aiReady: true, done: true, items: []
    })""", [job_id])
    if output:
        page.screenshot(path=output / "reflow-final.png")
    print("reflow verification passed!")
    page.close()
    return failures


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--browser", choices=["webkit", "chromium"], default="webkit")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--executable")
    args = parser.parse_args()
    if args.output:
        args.output.mkdir(exist_ok=True, parents=True)
    with sync_playwright() as driver:
        browser = getattr(driver, args.browser).launch(executable_path=args.executable)
        errors = check(browser, 0, args.output) + check(browser, 90, args.output) + check_reflow(browser, args.output)
        browser.close()
        assert not errors, errors
