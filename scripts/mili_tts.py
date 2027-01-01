#!/usr/bin/env python3
"""
[INPUT]: ext/subcast-core/src/local_tts_models.json 中的 mili 清单及 Hugging Face / hf-mirror 权重源。
[OUTPUT]: 下载校验 MiliTTS v0.3.1 权重并注入 macOS .app / Windows .zip / Linux .tar.gz / AppDir；提供 --sync 与 --check-upstream 用于上游追踪与清单同步。
[POS]: 构建期复用本机缓存并校验 SHA-256，不把 .gguf 提交进 Git。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import sys
import tarfile
import tempfile
import urllib.error
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_MANIFEST = ROOT / "ext/subcast-core/src/local_tts_models.json"
DEFAULT_SUBCAST_CARGO = ROOT / "ext/subcast-core/Cargo.toml"
BUNDLE_DIR_NAME = "mili-tts"
MARKER_NAME = ".complete"

EXPECTED_REL_PATHS = (
    "mili-yomi-zh/mili-yomi-zh-q8_0.gguf",
    "mili-tts-zh-en/mili-tts-zh-en-v0.3.0-trunk-pn1p0-q8_0.gguf",
    "mili-tts-zh-en/mili-tts-zh-en-v0.3.0-suqing-pn1p0-q8_0.film.gguf",
    "mili-tts-zh-en/mili-tts-zh-en-v0.3.0-linxi-pn1p0-q8_0.film.gguf",
    "mili-tts-zh-en/mili-tts-zh-en-v0.3.0-luchuan-pn1p0-q8_0.film.gguf",
)


def default_cache_root() -> Path:
    env = os.environ.get("SIP_MILI_CACHE_DIR", "").strip()
    if env:
        return Path(env)
    if platform.system() == "Darwin":
        return Path.home() / "Library/Caches/sip-build/mili-tts"
    xdg = os.environ.get("XDG_CACHE_HOME", "").strip()
    if xdg:
        return Path(xdg) / "sip-build/mili-tts"
    return Path.home() / ".cache/sip-build/mili-tts"


def load_manifest(manifest_path: Path = DEFAULT_MANIFEST) -> dict:
    data = json.loads(manifest_path.read_text(encoding="utf-8"))
    if "mili" not in data:
        raise ValueError(f"清单缺少 mili 条目：{manifest_path}")
    return data["mili"]


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_file(path: Path, expected_size: int, expected_sha256: str) -> bool:
    if not path.is_file():
        return False
    if path.stat().st_size != expected_size:
        return False
    return sha256_file(path) == expected_sha256


def download_hosts() -> list[str]:
    override = os.environ.get("HF_ENDPOINT", "").strip().rstrip("/")
    hosts: list[str] = []
    if override:
        hosts.append(override)
    for host in ("https://huggingface.co", "https://hf-mirror.com"):
        if host not in hosts:
            hosts.append(host)
    return hosts


def fetch_to_path(url: str, dest: Path, expected_size: int, expected_sha256: str, timeout: int = 120) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=dest.parent, prefix=f".{dest.name}.", suffix=".part", delete=False) as tmp:
        tmp_path = Path(tmp.name)
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Sip-Build/1.0"})
        h = hashlib.sha256()
        total = 0
        with urllib.request.urlopen(req, timeout=timeout) as resp, tmp_path.open("wb") as out:
            while True:
                chunk = resp.read(1024 * 256)
                if not chunk:
                    break
                total += len(chunk)
                if total > expected_size:
                    raise ValueError(f"下载大小超出预期：{total} > {expected_size}")
                h.update(chunk)
                out.write(chunk)
        if total != expected_size:
            raise ValueError(f"文件大小不符：{total} != {expected_size}")
        got_sha = h.hexdigest()
        if got_sha != expected_sha256:
            raise ValueError(f"SHA-256 不符：{got_sha} != {expected_sha256}")
        tmp_path.replace(dest)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def ensure_cached(entry: dict, cache_root: Path | None = None) -> Path:
    cache_root = cache_root or default_cache_root()
    rev = entry["revision"]
    repo = entry["repo"]
    rev_dir = cache_root / rev
    hosts = download_hosts()
    for spec in entry["files"]:
        rel = spec["path"]
        size = int(spec["size"])
        expected_sha = spec["sha256"]
        target = rev_dir / rel
        if verify_file(target, size, expected_sha):
            continue
        last_err: Exception | None = None
        for host in hosts:
            url = f"{host}/{repo}/resolve/{rev}/{rel}"
            try:
                fetch_to_path(url, target, size, expected_sha)
                last_err = None
                break
            except Exception as exc:
                last_err = exc
        if last_err is not None:
            raise RuntimeError(f"下载 MiliTTS 权重失败 ({rel})：{last_err}") from last_err
    return rev_dir


def stage(dest_parent: Path, manifest_path: Path = DEFAULT_MANIFEST, cache_root: Path | None = None) -> Path:
    entry = load_manifest(manifest_path)
    src_root = ensure_cached(entry, cache_root=cache_root)
    return stage_from_dir(src_root, dest_parent, entry)


def stage_from_dir(src_root: Path, dest_parent: Path, entry: dict) -> Path:
    target_dir = dest_parent / BUNDLE_DIR_NAME
    if target_dir.exists():
        shutil.rmtree(target_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    for spec in entry["files"]:
        rel = spec["path"]
        src = src_root / rel
        expected_size = int(spec["size"])
        expected_sha = spec["sha256"]
        if not verify_file(src, expected_size, expected_sha):
            raise ValueError(f"MiliTTS 缓存校验失败：{src}")
        out = target_dir / rel
        out.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, out)
    (target_dir / MARKER_NAME).write_text(entry["revision"], encoding="utf-8")
    return target_dir


def verify_staged(bundle_dir: Path, manifest_path: Path = DEFAULT_MANIFEST) -> None:
    entry = load_manifest(manifest_path)
    marker = bundle_dir / MARKER_NAME
    if not marker.is_file() or marker.read_text(encoding="utf-8").strip() != entry["revision"]:
        raise ValueError(f"MiliTTS 版本标记不符：{marker}")
    for spec in entry["files"]:
        path = bundle_dir / spec["path"]
        if not verify_file(path, int(spec["size"]), spec["sha256"]):
            raise ValueError(f"MiliTTS 资源校验失败：{path}")


def inject(target: Path, manifest_path: Path = DEFAULT_MANIFEST, cache_root: Path | None = None) -> None:
    entry = load_manifest(manifest_path)
    src_root = ensure_cached(entry, cache_root=cache_root)
    inject_from_dir(src_root, target, entry)


def inject_from_dir(src_root: Path, target: Path, entry: dict) -> None:
    if target.is_dir():
        if target.suffix == ".app" and (target / "Contents/Resources").is_dir():
            stage_from_dir(src_root, target / "Contents/Resources", entry)
            return
        exe, = (p for p in target.rglob("Sip") if p.is_file() and not p.is_symlink())
        stage_from_dir(src_root, exe.parent, entry)
        return
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        root = Path(tmp)
        staged = stage_from_dir(src_root, root, entry)
        if target.suffix == ".zip":
            with zipfile.ZipFile(target, "a", compression=zipfile.ZIP_DEFLATED) as z:
                exe, = (Path(n) for n in z.namelist() if Path(n).name.lower() == "sip.exe")
                existing = set(z.namelist())
                for file in sorted(staged.rglob("*")):
                    if file.is_file():
                        arcname = (exe.parent / BUNDLE_DIR_NAME / file.relative_to(staged)).as_posix()
                        if arcname not in existing:
                            z.write(file, arcname)
        else:
            with tarfile.open(target, "r:gz") as z:
                z.extractall(root / "extract", filter="data")
            sip_dir = root / "extract/Sip"
            if not (sip_dir / "Sip").is_file():
                raise ValueError("缺少 Sip/Sip")
            stage_from_dir(src_root, sip_dir, entry)
            new_tar = root / "new.tar.gz"
            with tarfile.open(new_tar, "w:gz") as z:
                z.add(sip_dir, arcname="Sip")
            new_tar.replace(target)


def parse_checksums(text: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split(None, 1)
        if len(parts) == 2:
            digest, rel = parts[0].strip().lower(), parts[1].strip().lstrip("*./")
            if len(digest) == 64:
                out[rel] = digest
    return out


def fetch_json(url: str, timeout: int = 30) -> dict:
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "Sip-Upstream-Check/1.0", "Accept": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def fetch_text(url: str, timeout: int = 30) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": "Sip-Upstream-Check/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8")


def build_synced_entry(
    repo: str,
    revision: str,
    tree_items: list[dict],
    checksums_text: str,
) -> dict:
    checksums = parse_checksums(checksums_text)
    by_path = {item["path"]: item for item in tree_items if item.get("type") == "file"}
    files = []
    for rel in EXPECTED_REL_PATHS:
        if rel not in by_path:
            raise ValueError(f"上游 {revision} 缺少预期文件：{rel}")
        item = by_path[rel]
        size = int(item["size"])
        lfs_sha = (item.get("lfs") or {}).get("oid", "").lower()
        chk_sha = checksums.get(rel, "").lower()
        sha = chk_sha or lfs_sha
        if not sha or len(sha) != 64:
            raise ValueError(f"上游 {revision} 缺少 SHA-256：{rel}")
        if chk_sha and lfs_sha and chk_sha != lfs_sha:
            raise ValueError(f"上游 {rel} 的 checksums.sha256 与 LFS oid 不一致")
        files.append({"path": rel, "size": size, "sha256": sha})
    return {"repo": repo, "revision": revision, "files": files}


def resolve_hf_tag_commit(repo: str, tag: str) -> str:
    try:
        info = fetch_json(f"https://huggingface.co/api/models/{repo}/revision/{tag}")
        sha = info.get("sha", "")
        if sha:
            return sha
    except Exception:
        pass
    return tag


def sync_manifest(tag: str, manifest_path: Path = DEFAULT_MANIFEST) -> dict:
    full = json.loads(manifest_path.read_text(encoding="utf-8"))
    repo = full["mili"]["repo"]
    revision = resolve_hf_tag_commit(repo, tag)
    tree_items: list[dict] = []
    for subdir in ("mili-yomi-zh", "mili-tts-zh-en"):
        tree_items.extend(fetch_json(f"https://huggingface.co/api/models/{repo}/tree/{revision}/{subdir}"))
    checksums_text = fetch_text(f"https://huggingface.co/{repo}/raw/{revision}/checksums.sha256")
    entry = build_synced_entry(repo, revision, tree_items, checksums_text)
    full["mili"] = entry
    manifest_path.write_text(json.dumps(full, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    return entry


def parse_cargo_rev(cargo_text: str, crate_name: str) -> str | None:
    for line in cargo_text.splitlines():
        stripped = line.strip()
        if stripped.startswith(f"{crate_name} =") and 'rev = "' in stripped:
            return stripped.split('rev = "', 1)[1].split('"', 1)[0]
    return None


def check_upstream(manifest_path: Path = DEFAULT_MANIFEST, cargo_path: Path = DEFAULT_SUBCAST_CARGO) -> dict:
    entry = load_manifest(manifest_path)
    cargo_text = cargo_path.read_text(encoding="utf-8") if cargo_path.is_file() else ""
    pinned_hf = entry["revision"]
    pinned_zh = parse_cargo_rev(cargo_text, "zh_frontend")
    pinned_chibi = parse_cargo_rev(cargo_text, "chibi-tts")

    rel = fetch_json("https://api.github.com/repos/kevinzhow/mili-tts/releases/latest")
    latest_tag = rel.get("tag_name", "")
    latest_url = rel.get("html_url", "")
    latest_body = (rel.get("body") or "")[:2000]

    hf_refs = fetch_json(f"https://huggingface.co/api/models/{entry['repo']}/refs")
    hf_main = next((b.get("targetCommit") for b in hf_refs.get("branches", []) if b.get("name") == "main"), "")
    hf_tag_commit = resolve_hf_tag_commit(entry["repo"], latest_tag) if latest_tag else ""

    chibi_head = fetch_json("https://api.github.com/repos/kevinzhow/chibi_tts_flutter/commits/main").get("sha", "")
    pinned_tag = latest_tag if (hf_tag_commit and pinned_hf == hf_tag_commit) else ""
    if not pinned_tag:
        for t in hf_refs.get("tags", []):
            name = t.get("name", "")
            if name and (t.get("targetCommit") == pinned_hf or resolve_hf_tag_commit(entry["repo"], name) == pinned_hf):
                pinned_tag = name
                break

    up_to_date = bool(latest_tag) and (pinned_hf == (hf_tag_commit or hf_main))
    return {
        "up_to_date": up_to_date,
        "pinned_hf_revision": pinned_hf,
        "pinned_tag": pinned_tag or None,
        "pinned_zh_frontend_rev": pinned_zh,
        "pinned_chibi_rev": pinned_chibi,
        "latest_tag": latest_tag,
        "latest_hf_commit": hf_tag_commit or hf_main,
        "latest_chibi_head": chibi_head,
        "release_url": latest_url,
        "release_body": latest_body,
        "sync_command": f"python3 -B scripts/mili_tts.py --sync {latest_tag}" if latest_tag else "",
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="MiliTTS build-time staging and upstream sync tool")
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument("--stage", type=Path, help="Stage mili-tts/ into this parent directory")
    parser.add_argument("--inject", type=Path, help="Inject mili-tts/ into a .app, .zip, .tar.gz, or AppDir")
    parser.add_argument("--verify", type=Path, help="Verify a staged mili-tts/ directory against manifest")
    parser.add_argument("--sync", help="Sync manifest entry from a Hugging Face tag (e.g. v0.3.1)")
    parser.add_argument("--check-upstream", action="store_true", help="Compare pinned versions against GitHub/HF")
    args = parser.parse_args()

    if args.stage:
        out = stage(args.stage, manifest_path=args.manifest)
        print(f"Staged MiliTTS into {out}")
        return 0
    if args.inject:
        inject(args.inject, manifest_path=args.manifest)
        print(f"Injected MiliTTS into {args.inject}")
        return 0
    if args.verify:
        verify_staged(args.verify, manifest_path=args.manifest)
        print(f"Verified MiliTTS bundle at {args.verify}")
        return 0
    if args.sync:
        entry = sync_manifest(args.sync, manifest_path=args.manifest)
        print(json.dumps({"synced": args.sync, "revision": entry["revision"], "files": len(entry["files"])}, ensure_ascii=False))
        return 0
    if args.check_upstream:
        report = check_upstream(manifest_path=args.manifest)
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0
    parser.error("请指定 --stage / --inject / --verify / --sync / --check-upstream")
    return 2


if __name__ == "__main__":
    sys.exit(main())
