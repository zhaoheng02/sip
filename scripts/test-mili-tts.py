#!/usr/bin/env python3
"""
[INPUT]: scripts/mili_tts.py 与合成临时权重文件。
[OUTPUT]: 离线验证 MiliTTS 清单结构、SHA-256 校验、目录/归档注入及 checksums 解析逻辑。
[POS]: CI 与本机打包前的 Python 单元测试，不访问网络。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
import hashlib
from pathlib import Path
import tarfile
import tempfile
import unittest
import zipfile

import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import mili_tts  # noqa: E402


def make_entry(root: Path, rev: str = "deadbeef" * 5) -> dict:
    files = []
    for i, rel in enumerate(mili_tts.EXPECTED_REL_PATHS):
        payload = f"mili-file-{i}-{rel}".encode("utf-8")
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(payload)
        files.append({
            "path": rel,
            "size": len(payload),
            "sha256": hashlib.sha256(payload).hexdigest(),
        })
    return {"repo": "kevinzhow/mili-tts", "revision": rev, "files": files}


class MiliTtsScriptTests(unittest.TestCase):
    def test_builtin_manifest_has_expected_v031_q8_files(self):
        entry = mili_tts.load_manifest()
        self.assertEqual(entry["repo"], "kevinzhow/mili-tts")
        self.assertEqual(entry["revision"], "0ec52ade9702862e980d4bb3e08169532c56e899")
        self.assertEqual([f["path"] for f in entry["files"]], list(mili_tts.EXPECTED_REL_PATHS))
        for f in entry["files"]:
            self.assertEqual(len(f["sha256"]), 64)
            self.assertGreater(int(f["size"]), 0)

    def test_stage_and_inject_zip_tar_app_and_appdir(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            src = base / "src"
            entry = make_entry(src)

            # macOS .app injection
            app = base / "Sip.app"
            (app / "Contents/Resources").mkdir(parents=True)
            mili_tts.inject_from_dir(src, app, entry)
            self.assertTrue((app / "Contents/Resources/mili-tts/.complete").is_file())
            self.assertEqual((app / "Contents/Resources/mili-tts/.complete").read_text().strip(), entry["revision"])
            for rel in mili_tts.EXPECTED_REL_PATHS:
                self.assertTrue((app / "Contents/Resources/mili-tts" / rel).is_file())

            # Linux AppDir injection
            appdir = base / "Sip.AppDir"
            (appdir / "usr/bin").mkdir(parents=True)
            (appdir / "usr/bin/Sip").write_bytes(b"bin")
            mili_tts.inject_from_dir(src, appdir, entry)
            self.assertTrue((appdir / "usr/bin/mili-tts/.complete").is_file())

            # Windows .zip injection
            win_zip = base / "Sip-win.zip"
            with zipfile.ZipFile(win_zip, "w") as z:
                z.writestr("Sip/Sip.exe", b"exe")
            mili_tts.inject_from_dir(src, win_zip, entry)
            with zipfile.ZipFile(win_zip, "r") as z:
                names = set(z.namelist())
                self.assertIn("Sip/mili-tts/.complete", names)
                for rel in mili_tts.EXPECTED_REL_PATHS:
                    self.assertIn(f"Sip/mili-tts/{rel}", names)

            # Linux .tar.gz injection
            linux_tar = base / "Sip-linux.tar.gz"
            sip_stage = base / "tar-src/Sip"
            sip_stage.mkdir(parents=True)
            (sip_stage / "Sip").write_bytes(b"elf")
            with tarfile.open(linux_tar, "w:gz") as z:
                z.add(sip_stage, arcname="Sip")
            mili_tts.inject_from_dir(src, linux_tar, entry)
            with tarfile.open(linux_tar, "r:gz") as z:
                names = set(z.getnames())
                self.assertIn("Sip/mili-tts/.complete", names)
                for rel in mili_tts.EXPECTED_REL_PATHS:
                    self.assertIn(f"Sip/mili-tts/{rel}", names)

    def test_stage_rejects_corrupted_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            src = base / "src"
            entry = make_entry(src)
            first = src / mili_tts.EXPECTED_REL_PATHS[0]
            first.write_bytes(b"X" * first.stat().st_size)
            with self.assertRaises(ValueError):
                mili_tts.stage_from_dir(src, base / "out", entry)

    def test_build_synced_entry_parses_checksums_and_rejects_mismatch(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            entry = make_entry(base)
            checksum_lines = [f"{f['sha256']}  {f['path']}" for f in entry["files"]]
            tree_items = [
                {"type": "file", "path": f["path"], "size": f["size"], "lfs": {"oid": f["sha256"]}}
                for f in entry["files"]
            ]
            synced = mili_tts.build_synced_entry(
                "kevinzhow/mili-tts",
                "a" * 40,
                tree_items,
                "\n".join(checksum_lines),
            )
            self.assertEqual(synced["revision"], "a" * 40)
            self.assertEqual(len(synced["files"]), len(mili_tts.EXPECTED_REL_PATHS))

            # Mismatch between checksums.sha256 and LFS oid must raise.
            bad_lines = list(checksum_lines)
            bad_lines[0] = f"{'0' * 64}  {entry['files'][0]['path']}"
            with self.assertRaises(ValueError):
                mili_tts.build_synced_entry(
                    "kevinzhow/mili-tts",
                    "a" * 40,
                    tree_items,
                    "\n".join(bad_lines),
                )


if __name__ == "__main__":
    unittest.main()
