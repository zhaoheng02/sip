"""
[INPUT]: WXT 生成的两个 content.js，内存网页和延迟响应的浏览器消息。
[OUTPUT]: 关闭悬停按钮后通过右键消息译图。核验译图、划词、双语摘录卡片的移动、固定与关闭。
[POS]: 分别在 Chromium 和 WebKit 运行扩展内容脚本，不向服务发送数据。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
from argparse import ArgumentParser
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

HTML = """
<meta charset="utf-8"><title>植物标本</title>
<style>
body { background:#f7f6f2; color:#31312e; font:17px/1.75 system-ui; margin:0; height:3000px }
main { margin:0 auto; max-width:760px; padding:60px 30px }
h1 { font:600 36px Georgia,serif } p { max-width:635px }
</style>
<main><h1>Penicillium mould</h1>
<p id="first">A closer look at the small colonies growing inside the dish.</p>
<p id="second">The label identifies the specimen and the year it was donated.</p>
<p id="translated" class="sip-ext-tr">标签注明了标本名称以及捐赠年份。</p>
</main>
"""
RUNTIME = """
window.actions = [];
window.messages = [];
window.requests = {};
const prefs = { selectionActionMode:'toolbar', showImageTranslateOnHover:false };
window.browser = {
  runtime:{
    id:'test', getURL: p => location.origin + '/' + p,
    getManifest: () => ({ version:'0.4.2', manifest_version:2 }),
    onMessage: { addListener: f => actions.push(f), removeListener: () => {} },
    sendMessage: async msg => {
      messages.push(msg.type);
      if (msg.type==='SIP_VISION_TRANSLATE') return new Promise(resolve=>requests[msg.imageUrl]=resolve);
      if (msg.type==='SIP_LOOKUP') return {ok:true, translatedText:'观察培养皿内生长的微小菌落。'};
      if (msg.type==='SIP_HIGHLIGHT_ADD') return {ok:messages.filter(x=>x===msg.type).length>1};
      return {ok:false};
    }
  },
  storage:{ local:{get: async key=>({[key]:prefs}),set:async()=>{}}, onChanged:{addListener:()=>{}}}
};
window.notify = obj => actions.forEach(fn=>fn(obj, {}, ()=>{}));
window.selectLine = id => {
  const p = document.getElementById(id);
  const r = document.createRange(); r.selectNodeContents(p);
  getSelection().removeAllRanges(); getSelection().addRange(r);
  p.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,button:0}));
};
"""
IMAGE = "#sip-ext-img-result-host .card"
LOOKUP = "#sip-ext-popover-host .card"


def box(card):
    rect = card.bounding_box()
    assert rect
    return tuple(round(rect[k]) for k in ("x", "y", "width", "height"))


def assert_inside(page, card):
    x, y, w, h = box(card)
    assert min(x, y) >= 8 and x+w <= page.viewport_size["width"]-8 and y+h <= page.viewport_size["height"]-8, (x, y, w, h)
    expect(card.locator('[data-act=close]')).to_be_in_viewport()


def drag(page, card, dx, dy, *, edge=False, refresh=False):
    start = box(card)
    head = card.locator(".head").bounding_box()
    x, y = head["x"]+32, head["y"]+8
    if refresh:
        grip = card.locator(".head-grip").bounding_box()
        x, y = grip["x"]+20, grip["y"]+6
    page.mouse.move(x, y)
    page.mouse.down()
    if refresh:
        page.mouse.move(x+4, y+2)
        # 译文返回时，手柄随正文替换。指针仍须跟着卡片。
        card.locator(".head-grip").evaluate("g=>g.replaceWith(g.cloneNode(true))")
        page.mouse.move(x+40, y-55)
        assert abs(box(card)[0]-start[0]-40) <= 1, (start,box(card))
    page.mouse.move(x+dx, y+dy, steps=7)
    page.mouse.up()
    page.wait_for_timeout(80)
    if not edge:
        after = box(card)
        assert abs(after[0]-start[0]-dx)<=1 and abs(after[1]-start[1]-dy)<=1, (start,after,dx,dy)
    assert_inside(page,card)


def toggle(card, pinned):
    pin = card.locator('[data-act=toggle-pin]')
    pin.click()
    expect(pin).to_have_attribute("aria-pressed",str(pinned).lower())
    expect(pin).to_have_accessible_name("取消固定" if pinned else "固定弹窗")


def image(page, name):
    page.evaluate("name=>notify({type:'TRANSLATE_IMAGE',imageUrl:'https://sample.invalid/'+name})", name)


def answer(page, name, data):
    page.evaluate("([name,data])=>requests['https://sample.invalid/'+name](data)", [name, data])


def verify(page, path, evidence):
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.route("**/*",lambda r: r.fulfill(body=HTML,content_type="text/html") if r.request.is_navigation_request() else r.abort())
    page.goto("https://sample.invalid/article")
    page.evaluate("() => {" + RUNTIME + "}")
    page.add_script_tag(path=path / "content-scripts/content.js")
    page.wait_for_function("actions.length > 0")
    card = page.locator(IMAGE)
    image(page, "a")
    expect(card).to_be_visible()
    expect(card.locator('[data-act=toggle-pin]')).to_have_count(1, timeout=1500)
    drag(page,card,182,117)
    toggle(card,True)
    original = box(card)[:2]
    page.mouse.click(37,34)
    page.evaluate("scrollBy(0,380)")
    answer(page,"a",{"ok":True,"summary":"青霉菌标本","translatedText":"青霉菌（PENICILLIUM MOULD）\n来自亚历山大·弗莱明教授\n1935 年",
        "keyPoints":["铜质铭牌标明了标本名称。","观察窗里可以看到白色至淡黄色的菌落。"]})
    expect(card).to_contain_text("青霉菌标本")
    assert box(card)[:2]==original
    drag(page,card,-65,23)
    page.evaluate("scrollTo(0,0)")
    page.screenshot(path=evidence / (path.name+"-image.png"))
    save = card.locator("[data-act=save]")
    save.click()
    expect(save).to_have_text("保存失败，重试")
    save.click()
    expect(save).to_have_text("已保存")
    grip = card.locator(".head-grip")
    grip.click()
    assert box(card)[0] == 10
    grip.press("ArrowRight")
    assert box(card)[0] == 18
    grip.press("Shift+ArrowRight")
    assert box(card)[0] == 58
    original = box(card)[:2]
    image(page,"b")
    image(page,"c")
    answer(page,"c",{"ok":False,"error":"模型未连接"})
    answer(page,"b",{"ok":True,"summary":"旧请求不应出现"})
    expect(card).to_contain_text("模型未连接")
    expect(card.locator('[data-act=toggle-pin]')).to_have_attribute('aria-pressed','true')
    assert box(card)[:2]==original
    image(page, "long")
    answer(page,"long",{"ok":True,"translatedText":"https://sample.invalid/"+"a"*8000})
    page.set_viewport_size({"width":320,"height":340})
    page.wait_for_timeout(140)
    assert_inside(page,card)
    assert card.evaluate("node=>node.scrollWidth<=node.clientWidth")
    page.screenshot(path=evidence / (path.name+"-narrow.png"))
    toggle(card,False)
    page.mouse.click(2,2)
    expect(card).to_have_count(0)
    page.set_viewport_size({"width":1060,"height":830})
    image(page,"late")
    toggle(card,True)
    card.locator("[data-act=close]").click()
    answer(page,"late",{"ok":True,"summary":"晚到的译文"})
    expect(card).to_have_count(0)
    page.evaluate("notify({type:'OPEN_SELECTION_LOOKUP',text:'A closer look at the small colonies.'})")
    selection = page.locator(LOOKUP)
    expect(selection).to_be_visible()
    drag(page,selection,138,28,refresh=True)
    toggle(selection,True)
    original = box(selection)[:2]
    page.mouse.click(20,30)
    page.evaluate("selectLine('second')")
    page.wait_for_timeout(200)
    expect(selection).to_be_visible()
    assert box(selection)[:2]==original
    page.locator('#sip-ext-popover-host .pill [data-pill-act=translate]').click()
    expect(selection.locator('[data-act=toggle-pin]')).to_have_attribute('aria-pressed','true')
    assert box(selection)[:2]==original
    page.evaluate("selectLine('translated');notify({type:'OPEN_SELECTION_LOOKUP'})")
    expect(selection).to_contain_text("双语摘录")
    expect(selection.locator('[data-act=toggle-pin]')).to_have_attribute('aria-pressed','true')
    drag(page,selection,-90,90)
    page.screenshot(path=evidence / (path.name+"-excerpt.png"))
    page.keyboard.press("Escape")
    expect(selection).to_have_count(0)
    image(page, "navigation")
    toggle(card,True)
    page.evaluate("history.pushState({}, '', '/other'); dispatchEvent(new PopStateEvent('popstate'))")
    answer(page,"navigation",{"ok":True,"summary":"旧页面"})
    expect(card).to_have_count(0)
    assert not errors, errors
    print("PASS", path.name, "drag, pin, outside click, scroll, resize, retry, late response, excerpt")


def main():
    parser=ArgumentParser()
    parser.add_argument("--webkit",required=True)
    parser.add_argument("--chrome",required=True)
    parser.add_argument("--evidence",type=Path,required=True)
    args=parser.parse_args()
    args.evidence.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as pw:
        for engine, executable, name, theme in [
            (pw.chromium,args.chrome,"chrome-mv3","light"),(pw.webkit,args.webkit,"safari-mv2","dark")
        ]:
            with engine.launch(executable_path=executable,headless=True) as browser:
                page=browser.new_page(viewport={"width":1060,"height":830}, color_scheme=theme)
                page.set_default_timeout(3000)
                verify(page, Path(".output")/name, args.evidence)


if __name__ == "__main__":
    main()
