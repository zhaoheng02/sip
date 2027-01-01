#!/usr/bin/env python3
"""
[INPUT]: NSH 生成的 Sip.app、内嵌的 sip-cli、macos_cli、macos_safari 和可选的 Developer ID。
[OUTPUT]: Apple Silicon 随包签入 NeuTTS 运行库。 内置 Safari 扩展并从内到外签名。新签名包运行 CLI 验收。写入四语麦克风用途说明。只为主程序签入音频输入权限。
[POS]: 本机安装和双架构发版共用签名顺序。公证缓存复用同一校验。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
import argparse
from pathlib import Path
import plistlib
import subprocess
import tempfile

import mili_tts
import neutts
import macos_cli
import macos_safari
from release_api import require

USAGE = "NSMicrophoneUsageDescription"
MIN_SYS_KEY = "LSMinimumSystemVersion"
MIN_MACOS = "13.0"
AUDIO_INPUT = "com.apple.security.device.audio-input"


def has_full_xcode() -> bool:
    try:
        res = subprocess.run(
            ["xcodebuild", "-version"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        return res.returncode == 0
    except FileNotFoundError:
        return False
DESCRIPTIONS = {
    "zh-CN": "Sip 使用麦克风将你说的话转成助理对话草稿，也用于录制跟读练习。",
    "zh-TW": "Sip 使用麥克風將你說的話轉成助理對話草稿，也用於錄製跟讀練習。",
    "en": "Sip uses the microphone to turn your speech into a draft message for the assistant and record pronunciation practice.",
    "ja": "Sip は、アシスタントへのメッセージを音声で下書きしたり、音読練習を録音したりするためにマイクを使用します。",
}


def usage_files(app):
    contents = app / "Contents"
    yield contents / "Info.plist", DESCRIPTIONS["en"]
    for locale, value in DESCRIPTIONS.items():
        yield contents / "Resources" / f"{locale}.lproj" / "InfoPlist.strings", value


def entitlements(target):
    data = subprocess.check_output(["codesign", "-d", "--xml", "--entitlements", "-", target],
                                   stderr=subprocess.PIPE)
    return plistlib.loads(data) if data else {}


def cached_safari_plugin_exists() -> bool:
    cache_root = macos_safari.ROOT / ".nsh/safari-cache"
    if not cache_root.is_dir():
        return False
    for child in cache_root.iterdir():
        if child.is_dir() and not child.name.startswith(".tmp-") and (child / macos_safari.PLUGIN.name).is_dir():
            return True
    return False


def verify_app(app):
    subprocess.run(["codesign", "--verify", "--deep", "--strict", app], check=True)
    macos_cli.architectures(app)
    if (app / macos_safari.PLUGIN).is_dir():
        plugin = macos_safari.inspect(app)
        subprocess.run(["codesign", "--verify", "--strict", "--all-architectures", plugin], check=True)
        require(entitlements(plugin) == plistlib.loads(macos_safari.ENTITLEMENTS.read_bytes()),
                "Safari 扩展签名权限与声明不符")
    info_plist = plistlib.loads((app / "Contents/Info.plist").read_bytes())
    require(info_plist.get(MIN_SYS_KEY) == MIN_MACOS, f"LSMinimumSystemVersion 应为 {MIN_MACOS}，实际为 {info_plist.get(MIN_SYS_KEY)}")
    for path, expected in usage_files(app):
        require(plistlib.loads(path.read_bytes()).get(USAGE) == expected, f"麦克风用途说明不符：{path}")
    require(entitlements(app).get(AUDIO_INPUT) is True, "Sip.app 缺少麦克风权限")
    require(AUDIO_INPUT not in entitlements(app / "Contents/MacOS/sip-cli"), "sip-cli 不应申请麦克风权限")
    mili_tts.verify_staged(app / "Contents/Resources/mili-tts")


def sign_app(app, identity):
    # 先写用途说明与最低 macOS 13.0 系统版本。保留 NSH 的其他字段和本地化资源。
    for path, value in usage_files(app):
        path.parent.mkdir(parents=True, exist_ok=True)
        fields = {}
        if path.is_file():
            fields = plistlib.loads(subprocess.check_output(["plutil", "-convert", "xml1", "-o", "-", path]))
        fields[USAGE] = value
        if path.name == "Info.plist":
            fields[MIN_SYS_KEY] = MIN_MACOS
        path.write_bytes(plistlib.dumps(fields))

    plugin = None
    if has_full_xcode():
        plugin = macos_safari.embed(app)
    elif cached_safari_plugin_exists():
        for child in sorted((macos_safari.ROOT / ".nsh/safari-cache").iterdir()):
            cand = child / macos_safari.PLUGIN.name
            if child.is_dir() and not child.name.startswith(".tmp-") and cand.is_dir():
                dest = app / macos_safari.PLUGIN
                dest.parent.mkdir(parents=True, exist_ok=True)
                import shutil
                shutil.copytree(cand, dest)
                plugin = macos_safari.inspect(app)
                break
    else:
        print("▶ 未检测到完整 Xcode（仅 Command Line Tools），跳过 Safari 扩展内嵌（主程序全功能不受影响）...")

    mili_tts.stage(app / "Contents/Resources")
    subprocess.run(["xattr", "-cr", app], check=False)
    # 从内到外签名。仅发布证书启用 Hardened Runtime 和时间戳。
    command = ["codesign", "--force", "--sign", identity or "-"]
    if identity:
        command.extend(["--options", "runtime", "--timestamp"])
    if "arm64" in macos_cli.architectures(app):
        library = neutts.stage("macos", app/"Contents/Frameworks", app/"Contents/Resources")
        subprocess.run([*command, library], check=True)
    if plugin is not None:
        subprocess.run([*command, "--entitlements", macos_safari.ENTITLEMENTS, plugin], check=True)
    subprocess.run([*command, app / "Contents/MacOS/sip-cli"], check=True)
    with tempfile.TemporaryDirectory() as tmp:
        permissions = Path(tmp) / "Sip.entitlements"
        permissions.write_bytes(plistlib.dumps({AUDIO_INPUT: True}))
        subprocess.run([*command, "--entitlements", permissions, app], check=True)
    verify_app(app)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("sign", "verify"))
    parser.add_argument("app", type=Path)
    parser.add_argument("--identity", default="")
    args = parser.parse_args()
    if args.action == "sign":
        sign_app(args.app, args.identity)
        macos_cli.verify_cli(args.app)
    else:
        verify_app(args.app)
