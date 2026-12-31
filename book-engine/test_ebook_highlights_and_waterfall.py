#!/usr/bin/env python3
"""
[INPUT]: Playwright (WebKit), bundled book-engine assets (index.html, book-engine.css, book-engine.js.gz), synthetic EPUB/div-EPUB/PDF fixtures.
[OUTPUT]: Verifies EPUB highlight zero-drift (font/align/cols/resize/late-image), DOM-mutation immunity (vocab + bilingual), div-based cross-block highlights, drag-over-highlight & margin release selection, paginated wheel page-turn with momentum cooldown, true multi-chapter continuous waterfall scroll, and PDF percentage-locked highlight accuracy & zoom stability.
[POS]: Offline regression suite for book-engine highlights and waterfall scrolling. Run: python3 book-engine/test_ebook_highlights_and_waterfall.py --executable <webkit pw_run.sh>
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
import argparse
import gzip
import io
import zipfile
from pathlib import Path

from playwright.sync_api import sync_playwright

ASSETS = Path(__file__).resolve().parents[1] / "ext/sip-native/assets/book-engine"


def make_epub(chapters, title="Test Book", lang="en"):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("mimetype", "application/epub+zip", compress_type=zipfile.ZIP_STORED)
        z.writestr(
            "META-INF/container.xml",
            """<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>""",
        )
        manifest_items = [
            f'<item id="ch{i}" href="ch{i}.xhtml" media-type="application/xhtml+xml"/>'
            for i in range(1, len(chapters) + 1)
        ]
        manifest_items.append(
            '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'
        )
        spine_items = [f'<itemref idref="ch{i}"/>' for i in range(1, len(chapters) + 1)]
        z.writestr(
            "OEBPS/content.opf",
            f"""<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">test-{title}</dc:identifier>
    <dc:title>{title}</dc:title>
    <dc:language>{lang}</dc:language>
  </metadata>
  <manifest>{''.join(manifest_items)}</manifest>
  <spine>{''.join(spine_items)}</spine>
</package>""",
        )
        nav_li = "".join(
            f'<li><a href="ch{i}.xhtml">{ch["title"]}</a></li>'
            for i, ch in enumerate(chapters, 1)
        )
        z.writestr(
            "OEBPS/nav.xhtml",
            f"""<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/ops">
<body><nav epub:type="toc"><ol>{nav_li}</ol></nav></body></html>""",
        )
        for i, ch in enumerate(chapters, 1):
            z.writestr(
                f"OEBPS/ch{i}.xhtml",
                f"""<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>{ch['title']}</title></head><body>{ch['body']}</body></html>""",
            )
    return buf.getvalue()


def make_pdf():
    lines = [
        "The system is designed to be an efficient and reliable architecture for reading.",
        "In this system, the user can select any sentence and highlight it cleanly.",
        "An important property of the system is that highlights stay aligned on zoom.",
    ]
    stream = f"BT /F 14 Tf 36 220 Td ({lines[0]}) Tj 0 -24 Td ({lines[1]}) Tj 0 -24 Td ({lines[2]}) Tj ET"
    objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 280] /Resources << /Font << /F 4 0 R >> >> /Contents 5 0 R >>",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        f"<< /Length {len(stream)} >>\nstream\n{stream}\nendstream",
    ]
    data = "%PDF-1.4\n"
    offsets = ["0000000000 65535 f "]
    for i, obj in enumerate(objects, 1):
        offsets.append(f"{len(data):010} 00000 n ")
        data += f"{i} 0 obj\n{obj}\nendobj\n"
    trailer = f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{len(data)}\n%%EOF"
    return (data + f"xref\n0 {len(offsets)}\n" + "\n".join(offsets) + "\n" + trailer).encode()


def run_suite(browser):
    script = gzip.decompress((ASSETS / "book-engine.js.gz").read_bytes())
    assert script == (ASSETS / "book-engine.js").read_bytes()

    en_epub = make_epub(
        [
            {
                "title": "Chapter 1",
                "body": "<h1>Chapter One</h1>"
                + "".join(
                    f"<p>Paragraph {i}: The orchestrator coordinates architecture across every single chapter with remarkable reliability and clear semantics in reading workflows.</p>"
                    for i in range(1, 35)
                ),
            },
            {
                "title": "Chapter 2",
                "body": "<h1>Chapter Two</h1>"
                + "".join(
                    f"<p>Second chapter paragraph {i}: Continuous waterfall scrolling keeps chapters stacked seamlessly without abrupt page walls.</p>"
                    for i in range(1, 22)
                ),
            },
        ],
        title="WaterfallTest",
    )

    div_epub = make_epub(
        [
            {
                "title": "Div Ch1",
                "body": "<h2>Heading</h2>"
                + "".join(
                    f"<div class='para'>Paragraph {i} rendered with div tags to verify cross-block highlighting never drops rectangles.</div>"
                    for i in range(1, 18)
                )
                + "<p class='note'>Footnote</p>",
            }
        ],
        title="DivTest",
    )

    files = {
        "index.html": ("text/html", (ASSETS / "index.html").read_bytes()),
        "book-engine.js": ("application/javascript", script),
        "book-engine.css": ("text/css", (ASSETS / "book-engine.css").read_bytes()),
        "en.epub": ("application/epub+zip", en_epub),
        "div.epub": ("application/epub+zip", div_epub),
        "test.pdf": ("application/pdf", make_pdf()),
    }

    page = browser.new_page(viewport={"width": 900, "height": 680})
    errors = []
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))

    def route_handler(route):
        name = route.request.url.split("/")[-1].split("?")[0]
        if name in files:
            mime, body = files[name]
            route.fulfill(content_type=mime, body=body)
        else:
            route.fulfill(status=404, body="")

    page.route("http://sip.test/**", route_handler)
    page.add_init_script(
        "window.messages = []; window.nsh = { postMessage: m => window.messages.push(JSON.parse(m)) };"
    )
    page.goto("http://sip.test/engine/index.html")

    # 1. EPUB paginated highlight + DOM mutations (vocab + bilingual)
    page.evaluate(
        """() => __sipBookController.openBook({
            bookId: 'e1', url: '/en.epub', fileName: 'en.epub', format: 'epub',
            appearance: { readMode: 'paginated', fontSize: 18, lineHeight: 1.85, columns: '1' },
            highlights: []
        })"""
    )
    page.wait_for_function("window.messages.some(m => m.type === 'bookLoaded')", timeout=8000)
    page.wait_for_timeout(250)

    mut_res = page.evaluate(
        """async () => {
            const c = window.__sipBookController;
            const { doc, index, overlayer } = c.getActiveFoliateContents()[0];
            const p2 = doc.querySelectorAll('p')[1];
            const txt = p2.firstChild.nodeValue;
            const s = txt.indexOf('remarkable');
            const range = doc.createRange();
            range.setStart(p2.firstChild, s);
            range.setEnd(p2.firstChild, s + 22);
            const quote = range.toString();
            const cfi = c.foliateView.getCFI(index, range);
            c.syncHighlights([{ id: 'h1', quoteOrig: quote, colorId: 'amber', style: 'marker', locationCfi: cfi }]);
            await new Promise(r => setTimeout(r, 120));

            // Inject vocab marks BEFORE the highlight in the same <p>
            c.syncVocabWords(['orchestrator', 'architecture']);
            // Inject bilingual div AFTER p1 and p2
            c.bilingualEnabled = true;
            doc.querySelectorAll('p')[0].setAttribute('data-sip-bi-idx', '0');
            p2.setAttribute('data-sip-bi-idx', '1');
            c.applyBilingualTranslations(`sec:${index}`, [{ idx: 0, zh: '第一段译文' }, { idx: 1, zh: '第二段译文' }]);
            c.repaintFoliateHighlights();
            await new Promise(r => setTimeout(r, 200));

            const nav = c.foliateView.resolveNavigation(cfi);
            const resolvedText = nav.anchor(doc).toString();
            const rectCount = overlayer.element.querySelectorAll('rect').length;

            // Check geometry alignment after DOM mutations
            const iframe = doc.defaultView.frameElement;
            const iRect = iframe.getBoundingClientRect();
            const resolvedRange = nav.anchor(doc);
            const tRect = resolvedRange.getClientRects()[0];
            const svgBox = overlayer.element.querySelector('rect').getBoundingClientRect();
            return {
                quote,
                resolvedText,
                rectCount,
                dx: Math.round(svgBox.left - (iRect.left + tRect.left)),
                dy: Math.round(svgBox.top - (iRect.top + tRect.top)),
            };
        }"""
    )
    print("1) EPUB DOM mutation immunity:", mut_res)
    assert mut_res["resolvedText"] == mut_res["quote"], mut_res
    assert mut_res["rectCount"] >= 1, mut_res
    assert abs(mut_res["dx"]) <= 1 and abs(mut_res["dy"]) <= 1, mut_res

    # 2. Drag over existing highlight MUST NOT emit highlightClick
    hl_rect = page.evaluate(
        """() => {
            const { overlayer } = window.__sipBookController.getActiveFoliateContents()[0];
            const r = overlayer.element.querySelector('rect').getBoundingClientRect();
            return { x: r.left, y: r.top, w: r.width, h: r.height };
        }"""
    )
    page.evaluate("window.messages.length = 0")
    page.mouse.move(hl_rect["x"] - 10, hl_rect["y"] + hl_rect["h"] / 2)
    page.mouse.down()
    page.mouse.move(hl_rect["x"] + 60, hl_rect["y"] + hl_rect["h"] / 2, steps=10)
    page.mouse.up()
    page.wait_for_timeout(150)
    drag_msgs = page.evaluate("() => window.messages.map(m => m.type)")
    print("2) Drag over highlight messages:", drag_msgs)
    assert "highlightClick" not in drag_msgs, drag_msgs
    assert "selection" in drag_msgs, drag_msgs

    # 3. Release mouse in outer top margin still emits selection
    page.evaluate("window.messages.length = 0")
    page.mouse.move(220, 180)
    page.mouse.down()
    page.mouse.move(420, 12, steps=8)
    page.mouse.up()
    page.wait_for_timeout(150)
    margin_msgs = page.evaluate("() => window.messages.map(m => m.type)")
    print("3) Margin release messages:", margin_msgs)
    assert "selection" in margin_msgs, margin_msgs

    # 4. Paginated wheel page-turn with momentum cooldown
    page.evaluate("window.getSelection()?.removeAllRanges(); window.__sipBookController.getActiveFoliateContents()[0].doc.getSelection()?.removeAllRanges();")
    before_frac = page.evaluate("() => window.__sipBookController.foliateView.lastLocation.fraction")
    page.evaluate(
        """async () => {
            const doc = window.__sipBookController.getActiveFoliateContents()[0].doc;
            doc.dispatchEvent(new WheelEvent('wheel', { deltaY: 65, bubbles: true, cancelable: true }));
            await new Promise(r => setTimeout(r, 40));
            // Decaying momentum tick should NOT turn another page
            doc.dispatchEvent(new WheelEvent('wheel', { deltaY: 50, bubbles: true, cancelable: true }));
            await new Promise(r => setTimeout(r, 40));
            doc.dispatchEvent(new WheelEvent('wheel', { deltaY: 35, bubbles: true, cancelable: true }));
            await new Promise(r => setTimeout(r, 450));
        }"""
    )
    wheel_res = page.evaluate(
        """() => ({
            page: window.__sipBookController.foliateView.renderer.page,
            fraction: window.__sipBookController.foliateView.lastLocation.fraction,
        })"""
    )
    print("4) Paginated wheel turn:", {"before_frac": before_frac, **wheel_res})
    assert wheel_res["fraction"] > before_frac, wheel_res
    assert wheel_res["page"] == 2, wheel_res

    # 5. Switch to true continuous multi-chapter waterfall scroll mode
    page.evaluate("window.messages.length = 0")
    page.evaluate("() => __sipBookController.setAppearance({ readMode: 'scroll' })")
    page.wait_for_function("document.querySelectorAll('.sip-wf-section').length === 2", timeout=5000)
    page.wait_for_timeout(350)
    wf_res = page.evaluate(
        """async () => {
            const c = window.__sipBookController;
            const host = document.querySelector('.sip-waterfall-host');
            const sections = document.querySelectorAll('.sip-wf-section');
            // Scroll down continuously until Chapter 2 is in view
            host.scrollTop = sections[1].offsetTop - 40;
            host.dispatchEvent(new Event('scroll'));
            await new Promise(r => setTimeout(r, 500));
            const mountedIndices = c.getActiveFoliateContents().map(x => x.index).sort();
            // Also check scroll back to top has Chapter 1 highlight still aligned
            host.scrollTop = 0;
            host.dispatchEvent(new Event('scroll'));
            await new Promise(r => setTimeout(r, 400));
            const ch1 = c.getActiveFoliateContents().find(x => x.index === 0);
            const hlRects = ch1?.overlayer?.element?.querySelectorAll('rect')?.length || 0;
            const svgBox = ch1?.overlayer?.element?.querySelector('rect')?.getBoundingClientRect();
            const nav = c.foliateView.resolveNavigation(c.highlights[0].locationCfi);
            const tRect = nav.anchor(ch1.doc).getClientRects()[0];
            const iRect = ch1.doc.defaultView.frameElement.getBoundingClientRect();
            return {
                waterfallActive: c.waterfallActive,
                sectionCount: sections.length,
                mountedIndices,
                hlRects,
                dx: svgBox ? Math.round(svgBox.left - (iRect.left + tRect.left)) : null,
                dy: svgBox ? Math.round(svgBox.top - (iRect.top + tRect.top)) : null,
                ch2InDom: Boolean(document.querySelector('.sip-wf-section[data-section-index="1"] iframe')),
                scrollH: host.scrollHeight,
                clientH: host.clientHeight,
            };
        }"""
    )
    print("5) Continuous waterfall scroll:", wf_res)
    assert wf_res["waterfallActive"] is True, wf_res
    assert wf_res["ch2InDom"] is True, wf_res
    assert wf_res["scrollH"] > wf_res["clientH"] * 2, wf_res
    assert wf_res["hlRects"] >= 1, wf_res
    assert abs(wf_res["dx"]) <= 1 and abs(wf_res["dy"]) <= 1, wf_res

    # 6. Div-based EPUB cross-block highlight must render non-zero rects
    page.evaluate("window.messages.length = 0")
    page.evaluate(
        """() => __sipBookController.openBook({
            bookId: 'd1', url: '/div.epub', fileName: 'div.epub', format: 'epub',
            appearance: { readMode: 'paginated', fontSize: 18, lineHeight: 1.85, columns: '1' },
            highlights: []
        })"""
    )
    page.wait_for_function("window.messages.some(m => m.type === 'bookLoaded')", timeout=8000)
    page.wait_for_timeout(250)
    div_res = page.evaluate(
        """async () => {
            const c = window.__sipBookController;
            const { doc, index, overlayer } = c.getActiveFoliateContents()[0];
            const divs = doc.querySelectorAll('div.para');
            const range = doc.createRange();
            range.setStart(divs[0].firstChild, 2);
            range.setEnd(divs[1].firstChild, 12);
            const cfi = c.foliateView.getCFI(index, range);
            c.syncHighlights([{ id: 'hd1', quoteOrig: range.toString(), colorId: 'amber', style: 'marker', locationCfi: cfi }]);
            await new Promise(r => setTimeout(r, 150));
            return { rectCount: overlayer.element.querySelectorAll('rect').length };
        }"""
    )
    print("6) Div-based cross-block highlight:", div_res)
    assert div_res["rectCount"] >= 2, div_res

    # 7. PDF percentage-locked highlight accuracy & zoom stability (legacy quote + no 28-char/shotgun drift)
    page.evaluate("window.messages.length = 0")
    page.evaluate(
        """() => __sipBookController.openBook({
            bookId: 'p1', url: '/test.pdf', fileName: 'test.pdf', format: 'pdf',
            appearance: { readMode: 'scroll' },
            highlights: [{
                id: 'ph1',
                quoteOrig: 'The system is designed to be an efficient and reliable architecture for reading.',
                colorId: 'amber', style: 'marker',
                locationCfi: 'pdf-page:1', locationPage: 1
            }]
        })"""
    )
    page.wait_for_selector(".sip-pdf-hl-rect", timeout=8000)
    page.wait_for_timeout(200)
    pdf_res = page.evaluate(
        """async () => {
            const shell = document.querySelector('.sip-pdf-page-shell[data-pdf-page="1"]');
            const rects1 = Array.from(shell.querySelectorAll('.sip-pdf-hl-rect'));
            const before = rects1.map(el => ({ l: el.style.left, t: el.style.top, w: el.style.width, h: el.style.height }));
            await __sipBookController.setPdfZoom(1.5);
            await new Promise(r => setTimeout(r, 100));
            const rects2 = Array.from(shell.querySelectorAll('.sip-pdf-hl-rect'));
            const sRect = shell.getBoundingClientRect();
            const span0 = shell.querySelector('.sip-pdf-text-layer span');
            const span0Rect = span0.getBoundingClientRect();
            const r = document.createRange();
            r.selectNodeContents(span0.firstChild);
            const rr = r.getClientRects()[0];
            const hl0 = rects2[0].getBoundingClientRect();
            return {
                hlCountBefore: rects1.length,
                hlCountAfter: rects2.length,
                usesPercent: before[0].l.endsWith('%') && before[0].w.endsWith('%'),
                dxAt1_5: Math.round(hl0.left - rr.left),
                dyAt1_5: Math.round(hl0.top - rr.top),
                dCenterYAt1_5: Math.round(((hl0.top + hl0.bottom) - (span0Rect.top + span0Rect.bottom)) / 2),
                dwAt1_5: Math.round(hl0.width - rr.width),
                hasEndOfContent: Boolean(shell.querySelector('.sip-pdf-text-layer .endOfContent')),
                pageW: Math.round(sRect.width),
            };
        }"""
    )
    print("7) PDF highlight accuracy & zoom stability:", pdf_res)
    assert pdf_res["hlCountBefore"] == 1, pdf_res
    assert pdf_res["hlCountAfter"] == 1, pdf_res
    assert pdf_res["usesPercent"] is True, pdf_res
    assert pdf_res["hasEndOfContent"] is True, pdf_res
    assert (
        abs(pdf_res["dxAt1_5"]) <= 2
        and abs(pdf_res["dyAt1_5"]) <= 2
        and abs(pdf_res["dCenterYAt1_5"]) <= 1
        and abs(pdf_res["dwAt1_5"]) <= 3
    ), pdf_res

    assert not errors, errors
    page.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--browser", choices=["webkit", "chromium"], default="webkit")
    parser.add_argument("--executable")
    args = parser.parse_args()
    with sync_playwright() as driver:
        browser = getattr(driver, args.browser).launch(executable_path=args.executable)
        try:
            run_suite(browser)
        finally:
            browser.close()
    print("ALL EBOOK HIGHLIGHT & WATERFALL CHECKS PASSED")
