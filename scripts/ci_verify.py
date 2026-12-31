"""
[INPUT]: 当前 NSH 更新器的位码或原生对象、只读的三端安装文件、NSH 签名清单、两端 CI 记录和上一版正式归档。
[OUTPUT]: 先发 Mac 时只接受双架构清单。核对 Windows 正式版基准、补丁还原与完整 ZIP。生成候选验收记录。公开前重验所有摘要、签名、票据和有效的云端任务。
[POS]: release.sh 可取上一版 ZIP。ci_candidate.py 验收候选。没有上传、签名、打标签或修改版本的权限入口。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
from concurrent.futures import ThreadPoolExecutor
import gzip
import json
from pathlib import Path
import plistlib
import re
import subprocess
import sys
import tarfile
import tempfile
import zipfile

import ci_dispatch
import desktop_release as desktop
import notarized_cache as mac
from release_api import REPO, ROOT, github, read_github, require
from release_transfer import copies, signature

OUT = ROOT / ".nsh/release-out"
ARCHIVES = Path.home() / ".config/sip-release-keys/archives"
CPUS = {"arm64": "aarch64", "x86_64": "x86_64"}


def windows_base(folder, version):
    """首次接入或本机缺少归档时，只取上一正式版分发的原始 ZIP。"""
    require(re.fullmatch(r"\d+\.\d+\.\d+", version), "Windows 基准版本格式错误")
    name = f"Sip-{version}-windows-x86_64.zip"
    path = folder / name
    live = github("releases/tags/v" + version)
    require(live["tag_name"] == "v" + version and not live["draft"] and not live["prerelease"],
            "Windows 基准不是正式版")
    asset = next((a for a in live["assets"] if a["name"] == name), None)
    if not asset:
        return None
    require(asset["state"] == "uploaded" and re.fullmatch(r"sha256:[a-f0-9]{64}", asset.get("digest") or ""),
            "Windows 基准文件尚未就绪")
    expected = [asset["size"], asset["digest"]]
    if not path.exists():
        with tempfile.TemporaryDirectory(dir=folder) as tmp:
            read_github(lambda: subprocess.run(
                ["gh", "release", "download", "v" + version, "-R", REPO, "-p", name, "-D", tmp, "--clobber"],
                check=True, timeout=240, stderr=subprocess.PIPE, stdout=subprocess.DEVNULL))
            source = Path(tmp) / name
            require(signature(source) == expected, "下载的 Windows 基准与正式版不同")
            source.replace(path)
    require(signature(path) == expected, "本机 Windows 基准与正式版不同")
    return path


def windows_update(folder, version, platforms, files):
    key = "windows-x86_64"
    name = f"Sip-{version}-{key}.zip"
    item = platforms.get(key, {})
    prefix = f"https://github.com/{REPO}/releases/download/v{version}/"
    app = json.loads((ROOT / "nsh.json").read_bytes())
    require(item.get("url") == prefix + name
            and [item.get("size"), "sha256:" + str(item.get("sha256"))] == files[name],
            "Windows 更新清单与候选 ZIP 不符")
    deltas = item.get("deltas", [])
    require(len(deltas) <= 1, "Windows 只使用上个正式版作为差分基准")
    for delta in deltas:
        previous = app["version"]
        patch = f"Sip-{version}-{key}.from-{previous}.patch"
        require(delta.get("from") == previous and delta.get("url") == prefix + patch
                and [delta.get("size"), "sha256:" + str(delta.get("sha256"))] == files.get(patch)
                and 0 < delta["size"] * 10 <= item["size"] * 9, "Windows ZIP 差分信息错误")
    with zipfile.ZipFile(folder / name) as archive:
        config = json.loads(archive.read("Sip/nsh/assets/nsh-updater.json"))
    require(config["id"] == app["id"] and config["version"] == version
            and config["github"] == REPO and config["publicKey"] == app["updater"]["publicKey"],
            "Windows 内置更新源、版本或公钥不符")


def inventory(folder, candidate, notes, *, mac_only=False):
    version, build = candidate.split("+")
    raw = json.loads((folder / "latest.json").read_bytes())
    require(raw["id"] == "ai.qiaomu.sip" and raw["version"] == raw["package"]["version"] == version
            and raw["package"]["build"] == int(build), "清单应用或候选版本不符")
    platforms = {"macos-aarch64", "macos-x86_64"}
    if not mac_only:
        platforms.add("windows-x86_64")
    require(set(raw["platforms"]) == platforms, "签名清单的平台与发布方式不符")
    assets = {f"Sip-macos-{arch}.dmg" for arch in CPUS} if mac_only else copies(version)
    expected = assets | {"latest.json", "latest.json.sig", "RELEASE_NOTES.md", "CHANGES.md",
                                  f"ai.qiaomu.sip-{build}.nshpkg", f"ai.qiaomu.sip-{build}.nshpkg.map"}
    for arch, platform in CPUS.items():
        expected.update((f"Sip-{version}-macos-{arch}.dmg", f"Sip-{version}-macos-{platform}.tar.gz"))
    for platform, item in raw["platforms"].items():
        for delta in item.get("deltas", []):
            require(re.fullmatch(r"\d+\.\d+\.\d+", delta["from"]), "差分基准格式错误")
            expected.add(f"Sip-{version}-{platform}.from-{delta['from']}.patch")
    if notes:
        expected.update(notes)
        expected.update(("notes.en.md", "notes.ja.md", "notes.zh-TW.md"))
        require(all((folder / name).read_bytes() == value.encode() for name, value in notes.items()),
                "候选四语说明已改变")
    require({item.name for item in folder.iterdir()} == expected, "候选文件清单不完整或出现额外文件")
    files = {name: signature(folder / name) for name in sorted(expected)}
    if not mac_only:
        windows_update(folder, version, raw["platforms"], files)
    for arch in CPUS:
        require(files[f"Sip-macos-{arch}.dmg"] == files[f"Sip-{version}-macos-{arch}.dmg"],
                "官网镜像与版本镜像不同")
    body = (folder / "RELEASE_NOTES.md").read_text(encoding="utf-8")
    require(body.startswith((folder / "CHANGES.md").read_text(encoding="utf-8"))
            and (("<!-- sip:desktop-bundled -->" not in body) if mac_only else
                 body.endswith("<!-- sip:desktop-bundled -->\n")), "发布说明和桌面标记不符")
    return files


def windows_proof(data):
    source, candidate, run_id = data["source"], data["candidate"], data["win"]
    row = desktop.check_run("win", source, run_id)
    require(ci_dispatch.automatic_run(row, desktop.WORKFLOWS["win"], source)
            and row["conclusion"] == "success", "Windows 候选未通过")
    attempt = row["run_attempt"]
    jobs = github(f"actions/runs/{run_id}/attempts/{attempt}/jobs")["jobs"]
    passed = {job["name"] for job in jobs if job["head_sha"] == source and job["conclusion"] == "success"}
    require({f"Windows x86_64 ({task})" for task in ("layout", "package", "check")} <= passed,
            "本次 Windows 缺少完整的布局、打包或检查作业")
    artifact = desktop.windows_artifact(source, candidate, run_id)
    require(artifact and desktop.receipt(source, candidate, "win").read_text().strip() == run_id,
            "Windows 产物丢失、过期或被替换")
    return [run_id, attempt, artifact]


def linux_proof(data):
    source, candidate = data["source"], data["candidate"]
    run, attempt = desktop.verify_appimage_receipt(source, candidate, OUT)
    require(run == data["linux"], "Linux 任务编号改变")
    return [run, attempt]


def verify_mac(arch, candidate, files):
    version, build = candidate.split("+")
    archive = OUT / f"Sip-{version}-macos-{CPUS[arch]}.tar.gz"
    dmg = OUT / f"Sip-{version}-macos-{arch}.dmg"
    saved = json.loads((mac.CACHE / arch / "receipt.json").read_bytes())
    require(files[archive.name][1] == "sha256:" + saved["archive"]
            and files[dmg.name][1] == "sha256:" + saved["image"], "Mac 文件与公证记录不同")
    with tempfile.TemporaryDirectory() as work:
        tmp = Path(work)
        mac.run("tar", "-xzf", archive, "-C", tmp, "Sip.app")
        app = tmp / "Sip.app"
        mac.verify_notarized(app, dmg, saved["app"], tmp)
        contents = app / "Contents"
        info = plistlib.loads((contents / "Info.plist").read_bytes())
        require(info["CFBundleShortVersionString"] == version and info["CFBundleVersion"] == build
                and info["CFBundleIdentifier"] == "ai.qiaomu.sip", "Mac 程序的版本或标识错误")
        for binary in ("Sip", "sip-cli"):
            require(mac.run("lipo", "-archs", contents / "MacOS" / binary).strip() == arch,
                    f"{binary} 架构不符")
        if arch == "arm64":
            require(mac.run(contents / "MacOS/sip-cli", "--version").strip() == "sip " + version,
                    "内嵌命令行版本不符")
    return saved["app"]


def signed_inputs(candidate):
    version, build = candidate.split("+")
    config = json.loads((ROOT / "nsh.json").read_bytes())
    # 原有缓存复验同时验证 NSH 包、更新签名、各语种文件、归档和差分基准。
    with tempfile.TemporaryDirectory() as work:
        tmp = Path(work)
        stamped = tmp / "nsh.json"
        stamped.write_text(desktop.versioned(config, version, build), encoding="utf-8")
        restored = tmp / "restored"
        subprocess.run(["node", "scripts/manifest-cache.mjs", "restore", stamped, OUT, ARCHIVES,
                        f"https://github.com/{REPO}/releases/download/v{version}", restored],
                       cwd=ROOT, check=True)
        for path in restored.iterdir():
            require(signature(path) == signature(OUT / path.name), f"{path.name} 与已验证的签名缓存不同")
    return {"previous": config["version"], "manifest": signature(OUT / "latest.json")}


def build_probe(tmp):
    # 使用刚构建的 NSH 运行时依赖。离线验证，无须引入第二套更新器或重新解析依赖。
    deps = ROOT / "target/runner/deps"
    version = mac.run("nsh", "--version").split()[1]
    candidates = []
    for lib in deps.glob("libnsh_updater-*.rlib"):
        record = deps / (lib.stem.removeprefix("lib") + ".d")
        if record.is_file() and f"/nsh-updater-{version}/" in record.read_text(encoding="utf-8"):
            candidates.append(lib)
    require(candidates, "没有找到当前 NSH 的已编译更新器")
    lib = max(candidates, key=lambda path: path.stat().st_mtime_ns)
    probe = tmp / "verify-update"
    # 优先让同版 rustc 读取位码。Apple ld 无法读取部分新版位码。
    args = ["rustc", "--edition=2024", "-Cpanic=abort", "-Copt-level=1",
            "-L", f"dependency={deps}", "--extern", f"nsh_updater={lib}",
            ROOT / "scripts/verify-update.rs", "-o", probe]
    try:
        subprocess.run([*args, "-Clto=fat"], check=True, stderr=subprocess.PIPE, text=True)
    except subprocess.CalledProcessError as error:
        if "failed to get bitcode from object file for LTO" not in (error.stderr or ""):
            print(error.stderr, file=sys.stderr)
            raise
        # 缓存含无位码的原生对象时，仍链接同一更新器。还原和验签步骤不变。
        print("更新器依赖缺少位码，改用原生对象链接校验工具", flush=True)
        subprocess.run([*args, "-Clto=off"], check=True)
    return probe


def check_restored(probe, previous, version, platform):
    with tempfile.TemporaryDirectory() as work:
        tmp = Path(work)
        app = tmp / "Sip.app"
        tar = tmp / "restored.tar"
        mac.run("tar", "-xzf", previous, "-C", tmp, "Sip.app")
        subprocess.run([probe, app / "Contents/Resources/nsh/assets/nsh-updater.json", OUT, platform,
                        app, tar, version], check=True)
        with gzip.open(OUT / f"Sip-{version}-{platform}.tar.gz") as full, tar.open("rb") as actual:
            for chunk in iter(lambda: full.read(1024 * 1024), b""):
                require(chunk == actual.read(len(chunk)), f"{platform} 还原内容不等于完整包")
            require(not actual.read(1), f"{platform} 还原结果含额外数据")
        print(platform, "从正式包还原，逐字节核对通过", flush=True)


def compare_windows_files(restored, candidate):
    # ZIP 的差分结果是 NSH 安装用的 tar。逐文件比较，禁止链接、额外文件或重复路径。
    with tarfile.open(restored, "r:") as actual, zipfile.ZipFile(candidate) as full:
        names = full.namelist()
        pending = set(names)
        require(len(pending) == len(full.infolist()) and "Sip/Sip.exe" in pending, "Windows ZIP 文件表异常")
        explicit_dirs = {name for name in pending if name.endswith("/")}
        pending_files = pending - explicit_dirs
        allowed_dirs = set(explicit_dirs)
        for name in pending:
            parts = name.rstrip("/").split("/")[:-1]
            prefix = ""
            for part in parts:
                prefix += part + "/"
                allowed_dirs.add(prefix)
        seen_dirs = set()
        for entry in actual:
            if entry.isdir():
                directory = entry.name.rstrip("/") + "/"
                require(directory in allowed_dirs and directory not in seen_dirs, "Windows 还原目录错误")
                seen_dirs.add(directory)
                explicit_dirs.discard(directory)
                continue
            require(entry.isfile() and entry.name in pending_files, "Windows 还原路径错误或重复")
            pending_files.remove(entry.name)
            with full.open(entry.name) as expected, actual.extractfile(entry) as got:
                for chunk in iter(lambda: expected.read(1024 * 1024), b""):
                    require(chunk == got.read(len(chunk)), f"{entry.name} 还原内容与 ZIP 不同")
                require(not got.read(1), "Windows 还原文件含额外数据")
        require(not pending_files and not explicit_dirs, "Windows 还原文件缺失")


def check_windows_restored(probe, previous, version, tmp):
    with zipfile.ZipFile(previous) as archive:
        archive.extractall(tmp)
    app = tmp / "Sip"
    tar = tmp / "windows.tar"
    subprocess.run([probe, app / "nsh/assets/nsh-updater.json", OUT, "windows-x86_64",
                    app, tar, version], check=True)
    compare_windows_files(tar, OUT / f"Sip-{version}-windows-x86_64.zip")
    print("Windows 从正式包还原，逐文件核对通过", flush=True)


def verify_deltas(version, *, mac_only=False):
    previous = json.loads((ROOT / "nsh.json").read_bytes())["version"]
    live = github("releases/tags/v" + previous)
    require(live["tag_name"] == "v" + previous and not live["draft"] and not live["prerelease"],
            "差分基准必须来自上个正式版本")
    assets = {entry["name"]: entry for entry in live["assets"] if entry["state"] == "uploaded"}
    with tempfile.TemporaryDirectory() as work:
        probe = build_probe(Path(work))
        platforms = json.loads((OUT / "latest.json").read_bytes())["platforms"]
        require(("windows-x86_64" in platforms) != mac_only, "差分平台与发布方式不符")
        if not mac_only and platforms["windows-x86_64"].get("deltas"):
            path = ARCHIVES / f"Sip-{previous}-windows-x86_64.zip"
            old = assets[path.name]
            require(signature(path) == [old["size"], old["digest"]], "Windows 基准与正式版不同")
            check_windows_restored(probe, path, version, Path(work))
        for cpu in CPUS.values():
            platform = "macos-" + cpu
            path = ARCHIVES / f"Sip-{previous}-{platform}.tar.gz"
            old = assets[path.name]
            require(signature(path) == [old["size"], old["digest"]], "本机基准与上一版分发文件不同")
            check_restored(probe, path, version, platform)


def inspect_files(data, notes):
    candidate = data["candidate"]
    files = inventory(OUT, candidate, notes)
    with ThreadPoolExecutor(max_workers=5) as pool:
        checks = {"win": pool.submit(windows_proof, data), "linux": pool.submit(linux_proof, data),
                  "inputs": pool.submit(signed_inputs, candidate)}
        for arch in CPUS:
            checks[arch] = pool.submit(verify_mac, arch, candidate, files)
        results = {key: task.result() for key, task in checks.items()}
    return dict(files=files, **results)


def verify_inputs(data, original, notes):
    require(inspect_files(data, notes) == original, "本机产物、签名或远端任务与验收记录不一致")


if __name__ == "__main__":
    if len(sys.argv) != 4 or sys.argv[1] != "windows-base":
        raise SystemExit("需要 windows-base、归档目录和上一正式版本号")
    print(windows_base(Path(sys.argv[2]), sys.argv[3]) or "")
