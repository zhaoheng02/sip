#!/usr/bin/env python3
"""
[INPUT]: 锁定的 WXT 依赖、Safari 原生工程和待签名的 Sip.app。
[OUTPUT]: 在隔离目录构建并校验双架构 Safari 扩展。只复制扩展本身。
[POS]: macos_sign.py 在签名前调用 embed。验签与公证缓存复用 inspect。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
import hashlib
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import tempfile

from release_api import require

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "extensions/sip-extension"
PLUGIN = Path("Contents/PlugIns/Sip Extension Extension.appex")
IDENTIFIER = "ai.qiaomu.sip.browser.Extension"
ENTITLEMENTS = SOURCE / "scripts/sip-ext-appex.entitlements"


def inspect(app):
    plugin = app / PLUGIN
    require(plugin.is_dir() and not plugin.is_symlink(), "未找到内置 Safari 扩展")
    contents = plugin / "Contents"
    host = plistlib.loads((app / "Contents/Info.plist").read_bytes())
    info = plistlib.loads((contents / "Info.plist").read_bytes())
    require(host.get("CFBundleIdentifier") == "ai.qiaomu.sip" and
            info.get("CFBundleIdentifier") == IDENTIFIER, "Safari 宿主或扩展标识不符")
    require(info["NSExtension"]["NSExtensionPointIdentifier"] == "com.apple.Safari.web-extension",
            "内置的组件不是 Safari 网页扩展")
    config = json.loads((SOURCE / "package.json").read_bytes())
    version = config["version"]
    build = 0
    for number in version.split("."):
        build = build * 100 + int(number)
    revision = config.get("safariBuildRevision", 0)
    expected = f"{build}.{revision}" if revision else str(build)
    manifest = json.loads((contents / "Resources/manifest.json").read_bytes())
    require(info["CFBundleVersion"] == expected and manifest["manifest_version"] == 2 and
            version == info["CFBundleShortVersionString"] == manifest["version"], "Safari 扩展版本不符")
    binary = contents / "MacOS" / info["CFBundleExecutable"]
    arches = subprocess.check_output(["lipo", "-archs", binary], text=True).split()
    require(set(arches) == {"x86_64", "arm64"}, f"Safari 架构不符 {arches}")
    return plugin


def _cache_key():
    digest = hashlib.sha256()
    ignore = {".DS_Store", "__pycache__", "xcuserdata"}
    files = []
    for name in ("package.json", "package-lock.json", "tsconfig.json", "wxt.config.ts"):
        path = SOURCE / name
        if path.is_file():
            files.append((name, path))
    for name in ("src", "public", "scripts", "tests", "safari-app/Sip Extension"):
        base = SOURCE / name
        if not base.exists():
            continue
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = sorted(d for d in dirnames if d not in ignore)
            for filename in sorted(filenames):
                if filename in ignore:
                    continue
                path = Path(dirpath) / filename
                if path.is_file():
                    files.append((path.relative_to(SOURCE).as_posix(), path))
    for rel, path in sorted(files, key=lambda item: item[0]):
        digest.update(rel.encode("utf-8"))
        digest.update(b"\0")
        digest.update(path.read_bytes())
        digest.update(b"\0")
    icon = ROOT / "assets/app-icon.icns"
    if icon.is_file():
        digest.update(b"assets/app-icon.icns\0")
        digest.update(icon.read_bytes())
        digest.update(b"\0")
    digest.update(subprocess.check_output(["xcodebuild", "-version"]))
    return digest.hexdigest()


def embed(app):
    dest = app / PLUGIN
    use_cache = os.environ.get("SIP_SAFARI_CACHE") == "1"
    cache_root = ROOT / ".nsh/safari-cache"
    cache_key = _cache_key() if use_cache else ""
    cached_plugin = cache_root / cache_key / PLUGIN.name if use_cache else None
    if cached_plugin and cached_plugin.is_dir():
        require(not dest.exists(), f"待签名应用已有 Safari 扩展，请重新打包：{dest}")
        print(f"▶ Safari 扩展源码未变，复用未签名构建缓存（{cache_key[:12]}）...")
        shutil.copytree(cached_plugin, dest)
        return inspect(app)

    # 只复制构建所需输入。保留开发目录的依赖、Chrome 产物及独立版宿主。
    with tempfile.TemporaryDirectory(prefix="sip-safari-") as temp:
        folder = Path(temp) / "extensions/sip-extension"
        folder.mkdir(parents=True)
        for name in ("package.json", "package-lock.json", "tsconfig.json", "wxt.config.ts"):
            shutil.copy2(SOURCE / name, folder / name)
        for name in ("src", "public", "scripts", "tests", "safari-app/Sip Extension"):
            shutil.copytree(SOURCE / name, folder / name, ignore=shutil.ignore_patterns(
                ".DS_Store", "__pycache__", "xcuserdata"))
        assets = Path(temp) / "assets"
        assets.mkdir()
        shutil.copy2(ROOT / "assets/app-icon.icns", assets)
        env = {k: os.environ[k] for k in ("HOME", "USER", "PATH", "LANG", "TMPDIR", "DEVELOPER_DIR")
               if k in os.environ}
        subprocess.run(["npm", "ci", "--prefer-offline", "--no-audit", "--no-fund"],
                       cwd=folder, env=env, check=True)
        subprocess.run(["npm", "run", "package:safari", "--", "--build-only"],
                       cwd=folder, env=env, check=True)
        product = folder / "safari-app/build/Build/Products/Release/Sip Extension.app"
        require(not dest.exists(), f"待签名应用已有 Safari 扩展，请重新打包：{dest}")
        shutil.copytree(product / PLUGIN, dest)
        result = inspect(app)
        if use_cache:
            entry_dir = cache_root / cache_key
            cache_root.mkdir(parents=True, exist_ok=True)
            stage_dir = cache_root / f".tmp-{cache_key}-{os.getpid()}"
            if stage_dir.exists():
                shutil.rmtree(stage_dir)
            shutil.copytree(product / PLUGIN, stage_dir / PLUGIN.name)
            if entry_dir.exists():
                shutil.rmtree(entry_dir)
            stage_dir.rename(entry_dir)
            for sibling in cache_root.iterdir():
                if sibling != entry_dir and sibling.is_dir() and not sibling.name.startswith(".tmp-"):
                    shutil.rmtree(sibling)
        return result
