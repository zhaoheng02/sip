"""
[INPUT]: Chrome MV3 生产包、独立 Chromium 和 openssl。
[OUTPUT]: 验证没有桌面端时，微软在线语音的选音色、试听、弹窗标注、整页朗读、暂停继续、按语速合成和断线重试。网页禁止播放音频时仍可朗读。
[POS]: 本机 TLS 服务代替微软，按真实服务的规则拒绝不带 Edge 标识的连接。不访问外部网络。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
from base64 import b64encode
from hashlib import sha1
from io import BytesIO
import os
from pathlib import Path
import re
import socketserver
import ssl
import struct
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread
import wave
from playwright.sync_api import expect, sync_playwright

HOST = "speech.platform.bing.com"
ARTICLE = "<html lang=zh-CN><body><main><article><h1>测试文章</h1>" + "".join(
    f"<p>这是第{n}段正文，用来确认网页朗读会按句合成，并且逐句播放完成。</p>" for n in "一二三") + "</article></main></body></html>"


def run():
    folder = Path(os.getenv("SIP_EXT_PATH", Path(__file__).resolve().parents[1] / ".output/chrome-mv3"))
    evidence = Path(os.environ["SIP_EXT_EVIDENCE"])
    evidence.mkdir(exist_ok=True, parents=True)
    spoken, refused, drops = [], [], []
    buf = BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setparams((1, 2, 16000, 0, "NONE", ""))
        wav.writeframes(bytes(16000))

    class Speech(socketserver.StreamRequestHandler):
        def frame(self, opcode, data):
            size = bytes([len(data)]) if len(data) < 126 else b"\x7e" + struct.pack(">H", len(data))
            self.wfile.write(bytes([0x80 | opcode]) + size + data)

        def receive(self):
            size = self.rfile.read(2)[1] & 127
            if size == 126:
                size = struct.unpack(">H", self.rfile.read(2))[0]
            mask = self.rfile.read(4)
            return bytes(b ^ mask[i % 4] for i, b in enumerate(self.rfile.read(size))).decode()

        def handle(self):
            lines = []
            while line := self.rfile.readline().strip().decode():
                lines.append(line)
            if not lines:
                return
            head = {k.lower(): v for k, v in (x.split(": ", 1) for x in lines[1:])}
            if "Edg/" not in head["user-agent"] or not re.search(r"Sec-MS-GEC=[0-9A-F]{16}-[0-9A-F]{64}&", lines[0]):
                refused.append(head)
                self.wfile.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                return
            accept = b64encode(sha1((head["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest())
            self.wfile.write(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                             b"Sec-WebSocket-Accept: " + accept + b"\r\n\r\n")
            self.receive()
            voice, rate, text = re.search(r'<voice name="(.+?)"><prosody rate="(.+?)">(.*)</prosody>', self.receive()).groups()
            if drops:
                drops.pop()
                return
            spoken.append((voice, rate, text))
            header = b"Path:audio\r\n"
            for i in range(0, len(buf.getvalue()), 6000):
                self.frame(2, struct.pack(">H", len(header)) + header + buf.getvalue()[i:i + 6000])
            self.frame(1, b"Path:turn.end\r\n\r\n{}")

    class Server(socketserver.ThreadingTCPServer):
        daemon_threads = True

        def handle_error(self, *_args):
            pass

    with TemporaryDirectory() as tmp, Server(("127.0.0.1", 0), Speech) as server, sync_playwright() as pw:
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=" + HOST,
                        "-keyout", f"{tmp}/key.pem", "-out", f"{tmp}/cert.pem"], check=True, capture_output=True)
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(f"{tmp}/cert.pem", f"{tmp}/key.pem")
        server.socket = tls.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)
        Thread(target=server.serve_forever, daemon=True).start()
        context = pw.chromium.launch_persistent_context(
            f"{tmp}/profile", channel="chromium", headless=True, locale="zh-CN", ignore_default_args=["--disable-extensions"],
            args=[f"--disable-extensions-except={folder}", f"--load-extension={folder}", "--no-proxy-server",
                  "--disable-background-networking", "--ignore-certificate-errors",
                  f"--host-resolver-rules=MAP {HOST}:443 127.0.0.1:{server.server_address[1]}, MAP * ~NOTFOUND",
                  "--autoplay-policy=no-user-gesture-required"],
        )
        context.set_default_timeout(8000)
        try:
            worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker")
            base = worker.url.rsplit("/", 1)[0]
            worker.evaluate("chrome.storage.local.set({sip_ext_settings_v1: {voiceRate: 1.25}})")
            options = context.new_page()
            options.goto(base + "/options.html#media")
            options.locator("#ttsService").select_option("edge")
            voice = options.get_by_label("微软音色", exact=True)
            voice.select_option("zh-CN-XiaoxiaoNeural")
            options.reload()
            expect(voice).to_have_value("zh-CN-XiaoxiaoNeural")
            options.locator("#edgePreview").click()
            expect(options.locator("#edgeStatus")).to_have_text("试听完成")
            assert spoken[0][:2] == ("zh-CN-XiaoxiaoNeural", "+25%"), spoken
            options.locator(".group", has=options.locator("#ttsService")).screenshot(path=evidence / "options.png")

            page = context.new_page()
            blocked = []
            page.on("console", lambda m: blocked.append(m.text) if "media-src" in m.text else None)
            # 第二轮模拟 GitHub 的策略：禁止网页播放扩展生成的音频。
            for policy in ("", "media-src 'self'"):
                page.route("https://article.test/**", lambda route, _r, policy=policy: route.fulfill(
                    content_type="text/html; charset=utf-8", body=ARTICLE,
                    headers={"Content-Security-Policy": policy} if policy else {}))
                page.goto("https://article.test/read")
                expect(page.locator("article")).to_be_visible()
                page.wait_for_timeout(300)
                popup = context.new_page()
                page.bring_to_front()
                popup.goto(base + "/popup.html")
                entry = popup.locator('[data-voice-action="page"]')
                expect(entry).to_contain_text("微软在线语音")
                spoken.clear()
                drops.append(1)
                entry.click()
                audit = context.new_cdp_session(page)

                def nodes():
                    return audit.send("Accessibility.getFullAXTree")["nodes"]

                def click(name):
                    previous = None
                    for _ in range(100):
                        node = next((n for n in nodes() if n["role"]["value"] == "button"
                                     and n.get("name", {}).get("value") == name), None)
                        box = node and audit.send("DOM.getBoxModel", {
                            "backendNodeId": node["backendDOMNodeId"]})["model"]["border"]
                        if box and box == previous:
                            return page.mouse.click((box[0] + box[4]) / 2, (box[1] + box[5]) / 2)
                        previous = box
                        page.wait_for_timeout(40)
                    raise AssertionError(name)

                mark = 'Array.from(CSS.highlights.get("sip-reading-sentence") || [], String).join("")'
                page.wait_for_function(mark + ' === "测试文章"')
                click("暂停")
                held = page.evaluate(mark)
                assert held
                page.wait_for_timeout(900)
                assert page.evaluate(mark) == held, "暂停后仍在前进"
                page.screenshot(path=evidence / f"reading{'-strict' if policy else ''}.png")
                click("继续")
                for _ in range(160):
                    if any("朗读完成" in n.get("name", {}).get("value", "") for n in nodes()):
                        break
                    page.wait_for_timeout(50)
                else:
                    raise AssertionError([n.get("name", {}).get("value") for n in nodes()])
                assert [t for _, _, t in spoken][::3] == ["测试文章", spoken[-1][2]] and len(spoken) == 4, spoken
                assert "第三段" in spoken[-1][2] and {s[:2] for s in spoken} == {("zh-CN-XiaoxiaoNeural", "+25%")}, spoken
                assert not drops, "没有触发断线"
                assert bool(blocked) == bool(policy), blocked
            assert not refused, refused
            print("PASS Edge voices without desktop: preview, rate, retry, pause, strict media policy")
        finally:
            context.close()
            server.shutdown()


if __name__ == "__main__":
    run()
