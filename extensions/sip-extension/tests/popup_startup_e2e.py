"""
[INPUT]: Chrome 生产包与可延迟响应的浏览器接口。
[OUTPUT]: 记录弹窗导航到主按钮就绪、首次内容绘制的时间。检查慢响应期间的操作与本机朗读选择。
[POS]: 用临时 Chromium 加载原版弹窗资源。隔离连接、朗读和网页探测，不访问真实账户。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
import json
from argparse import ArgumentParser
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from playwright.sync_api import sync_playwright, expect

FIXTURE = """
window.calls = [];
const pause = ms => new Promise(r => setTimeout(r, ms));
const delay = DELAY_MS;
const tab = {id: 33, windowId: 4, url: 'https://example.org/article', title:'Test page'};
window.browser = {
  storage: { local: {get: async () => ({sip_ext_settings_v1:{selectionActionMode:"instant"}})} },
  tabs: {
    query: async () => [tab],
    sendMessage: async (id, m) => {
      calls.push(m.type);
      if(m.type === 'GET_TAB_STATE') return {pageLang:'non-zh',vocabHitCount:6};
      if(m.type === 'PROBE_PAGE_MEDIA') await pause(delay / 4);
      if(m.type === 'TOGGLE_BILINGUAL') return {active:true};
      return {};
    }
  },
  commands: {getAll: async () => []},
  runtime: {
    getURL: s => chrome.runtime.getURL(s),
    sendMessage: async m => {
      calls.push(m.type);
      if(m.type === 'SIP_STATUS') { await pause(delay); return {connected:true}; }
      if(m.type === 'SIP_TTS_STATUS') { await pause(delay/2); return {ok:true,configured:true}; }
      if(m.type === 'SIP_GET_SETTINGS') return {selectionActionMode:"instant"};
      return {};
    }
  }
};
const observer = new MutationObserver(() => {
  if(document.querySelector('#btn-bilingual:not(:disabled)') && document.querySelector('#btn-clip:not(:disabled)')) {
    window.readyAt = performance.now();
    observer.disconnect();
  }
});
observer.observe(document, {childList:true,subtree:true});
"""

def run(extension, delay, count, baseline):
    with TemporaryDirectory() as profile, sync_playwright() as pw:
        context = pw.chromium.launch_persistent_context(
            profile, channel="chromium", headless=True, ignore_default_args=["--disable-extensions"],
            args=[f"--disable-extensions-except={extension}", f"--load-extension={extension}"])
        worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker")
        url = "chrome-extension://" + worker.url.split("/")[2] + "/popup.html"
        page = context.pages[0]
        page.set_default_timeout(4500 + delay * 2)
        page.add_init_script(FIXTURE.replace("DELAY_MS", str(delay)))
        timings = []
        for i in range(count):
            page.goto(url)
            page.locator("#btn-bilingual").wait_for()
            times = page.evaluate("""async () => {
              const fcp = await new Promise(resolve => {
                const observer = new PerformanceObserver(list => {
                  const entry = list.getEntriesByName('first-contentful-paint')[0];
                  if (entry) { observer.disconnect(); resolve(entry.startTime); }
                });
                observer.observe({type:'paint', buffered:true});
                setTimeout(()=> resolve(null), 2000);
              });
              return [window.readyAt, fcp];
            }""")
            assert all(times), times
            timings.append(times)
            expect(page.locator(".site-host")).to_have_text("example.org")
            if delay >= 1000 and not baseline:
                assert max(times) < delay / 2, times
                expect(page.locator(".notice-card")).to_have_count(0)
            page.locator("#btn-bilingual").click()
            expect(page.locator('button[data-mode=bilingual]')).to_be_visible()
            if i == count - 1:
                expect(page.locator(".conn-dot.ok")).to_be_visible()
                expect(page.locator("[data-voice-action]")).to_contain_text("本机")
                expect(page.locator('button[data-mode=bilingual]')).to_be_visible()
                expect(page.locator('[data-open-tab=vocab]')).to_contain_text("6")
                assert page.evaluate("calls.filter(x=>x==='TOGGLE_BILINGUAL').length") == 1
        print(json.dumps(dict(delay=delay, n=count, median_ready_ms=median(t[0] for t in timings),
                              median_fcp_ms=median(t[1] for t in timings), samples=timings)))
        context.close()

if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("--extension", type=Path, required=True)
    parser.add_argument("--delay", type=int, default=1500)
    parser.add_argument("--count", type=int, default=5)
    parser.add_argument("--baseline", action="store_true")
    args = parser.parse_args()
    run(args.extension.resolve(), args.delay, args.count, args.baseline)
