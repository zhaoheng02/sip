"""
[INPUT]: Chrome 或 WebKit 载入的 B 站控制栏与 Sip 字幕按钮。
[OUTPUT]: 核对普通和全屏布局下「双语」与清晰度、倍速的垂直中心。
[POS]: 两端共用站点尺寸。控制栏底部留白不属于文字行。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""

BILI_ROW = """<footer class="bpx-player-control-bottom-right" style="display:flex;align-items:normal">
<div class="bpx-player-ctrl-quality-result">1080P 高码率</div>
<div class="bpx-player-ctrl-playbackrate-result">倍速</div></footer>"""


def verify_bili_alignment(page):
    row = page.locator(".bpx-player-control-bottom-right")
    for height, line, text in [(35, 22, 22), (45, 34, 32), (35, 22, 22)]:
        centers = row.evaluate("""(row, [height, line, text]) => {
          row.style.height = height + 'px';
          row.style.setProperty('--bpx-control-line-height', line + 'px');
          const native = [...row.querySelectorAll('.bpx-player-ctrl-quality-result,.bpx-player-ctrl-playbackrate-result')];
          for (const el of native) el.style.height = el.style.lineHeight = text + 'px';
          return [row.querySelector('.sip-yt-pill'), ...native].map(el => {
            const box = el.getBoundingClientRect();
            return box.y + box.height / 2;
          });
        }""", [height, line, text])
        assert len(centers) == 3 and max(centers) - min(centers) <= 0.5, (height, centers)
