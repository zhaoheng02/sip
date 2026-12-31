#!/usr/bin/env python3
"""
[INPUT]: 临时目录、固定候选任务和模拟的 GitHub 草稿。
[OUTPUT]: 核验 Intel 草稿来源、附件和下载摘要。验证云端八份副本、旧版复验、本机上传顺序与公开条件。
[POS]: 覆盖 release_transfer.py。禁止发起真实网络写入。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import release_transfer as transfer

TAG = "v1.2.3"
COMMIT = "a" * 40
SOURCE = "b" * 40


class TransferTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        records = patch.object(transfer, "RECORDS", self.root/"records")
        records.start()
        self.addCleanup(records.stop)
        self.files = {}
        self.remote = transfer.copies("1.2.3")
        self.appimage = set(transfer.appimage_names("1.2.3"))
        for name in self.remote | self.appimage | transfer.MANIFESTS | {"archive.tar.gz", "app.nshpkg"}:
            self.add(name, name)
        for arch in transfer.MAC:
            alias = f"Sip-macos-{arch}.dmg"
            self.add(f"Sip-1.2.3-macos-{arch}.dmg", alias)
        self.notes = self.root/"body"
        self.notes.write_text("notes\n<!-- sip:desktop-bundled -->\n")
        self.task = self.root/"task"
        self.task.write_text("53")
        self.row = dict(id=99, draft=True, tag_name=TAG, prerelease=False,
                        target_commitish=COMMIT, assets=[], html_url="https://example.test")
        self.calls = []
        self.mode = ""
        self.existing = []
        self.patch_env()
        for name, replacement in (("git", self.git), ("github", self.api), ("write_release", self.write),
                                  ("verified_run", lambda *a: 1), ("receipt", lambda *a: self.task),
                                  ("verify_appimage_receipt", lambda *a: ("53", 1)),
                                  ("dispatch", self.dispatch), ("wait_for_copy", self.wait),
                                  ("upload", self.upload)):
            p = patch.object(transfer, name, replacement)
            p.start()
            self.addCleanup(p.stop)

    def patch_env(self):
        controlled = patch.dict(os.environ, {"GITHUB_ACTIONS": ""})
        controlled.start()
        self.addCleanup(controlled.stop)

    def add(self, name, data):
        self.files[name] = self.root/name
        self.files[name].write_text(data)

    def git(self, *args):
        return "main" if args[0] == "branch" else COMMIT

    def api(self, path):
        if path == "git/ref/heads/main":
            return {"object": {"sha": COMMIT}}
        if path == "actions/runs/84":
            return dict(status="completed")
        if path == "releases?per_page=100":
            return self.existing
        self.assertEqual(path, "releases/99")
        return self.row

    def write(self, path, method, data):
        self.calls.append(method)
        if method == "POST":
            self.row["body"] = data["body"]
            self.assertTrue(data["draft"])
            self.assertEqual(data["target_commitish"], COMMIT)
        else:
            self.assertEqual(path, "releases/99")
            self.assertEqual(data, {"draft": False, "make_latest": "true"})
            self.assertEqual(set(self.files), {a["name"] for a in self.row["assets"]})
            self.row["draft"] = False
        return self.row

    def dispatch(self, plan):
        self.calls.append("dispatch")
        self.assertEqual(set(plan["files"]), self.remote)
        self.assertEqual(plan["source"], SOURCE)
        self.assertEqual(plan["runs"], dict(win=["53", 1], linux=["53", 1]))
        return "84"

    def wait(self, plan, job):
        self.assertEqual(job, "84")
        self.calls.append("cloud")
        if self.mode == "timeout":
            raise TimeoutError("超时")
        for name in sorted(self.remote):
            if self.mode == "missing" and name.endswith(".zip"):
                continue
            self.append(name)
        if self.mode == "corrupt":
            self.row["assets"][0]["digest"] = "sha256:bad"
        if self.mode == "notes":
            self.row["body"] = "changed"
        if self.mode == "changed":
            self.row["target_commitish"] = SOURCE
        if self.mode == "extra":
            self.append("latest.json")
        if self.mode == "started":
            self.row["assets"][0]["state"] = "starter"

    def append(self, name):
        size, digest = transfer.signature(self.files[name])
        self.row["assets"].append(dict(name=name, size=size, digest=digest, state="uploaded"))

    def upload(self, tag, files):
        self.assertEqual(tag, TAG)
        names = {p.name for p in files}
        if names == transfer.MANIFESTS:
            self.calls.append("manifests")
            self.assertEqual({a["name"] for a in self.row["assets"]}, self.files.keys() - transfer.MANIFESTS)
        else:
            self.calls.append("local")
            if self.mode == "resume":
                self.assertEqual(names, {n for n in self.remote if n.endswith(".zip")})
            else:
                self.assertEqual(names, self.files.keys() - self.remote - transfer.MANIFESTS)
                self.assertEqual([p.name for p in files[:2]], [f"Sip-1.2.3-macos-{a}.dmg" for a in transfer.MAC])
                sizes = [p.stat().st_size for p in files[2:]]
                self.assertEqual(sizes, sorted(sizes, reverse=True))
        for name in names:
            self.append(name)
        if self.mode == "signature" and "latest.json.sig" in names:
            self.row["assets"][-1]["size"] = 0

    def publish(self):
        transfer.publish(TAG, "23", SOURCE, COMMIT, self.notes, *self.files.values())

    def test_manifests_last_and_only_local_publishes(self):
        self.publish()
        self.assertEqual(self.calls, ["POST", "dispatch", "local", "cloud", "manifests", "PATCH"])

    def test_partial_changed_corrupt_or_extra_assets_block_publication(self):
        for mode in ("timeout", "missing", "notes", "changed", "corrupt", "extra", "started", "signature"):
            with self.subTest(mode=mode):
                (transfer.RECORDS/"99.json").unlink(missing_ok=True)
                self.calls.clear()
                self.row.update(assets=[], target_commitish=COMMIT)
                self.mode = mode
                with self.assertRaises((ValueError, TimeoutError)):
                    self.publish()
                self.assertNotIn("PATCH", self.calls)
                if mode != "signature":
                    self.assertNotIn("manifests", self.calls)

    def test_manual_resume_only_fills_missing_file(self):
        self.mode = "missing"
        with self.assertRaises(ValueError):
            self.publish()
        self.calls.clear()
        self.mode = "resume"
        transfer.resume("99", TAG, "23", self.root)
        self.assertEqual(self.calls, ["local", "manifests", "PATCH"])

    def test_new_publish_requires_both_appimage_files(self):
        self.assertEqual(len(self.remote), 8)
        self.assertTrue(self.appimage <= self.remote)
        for name in sorted(self.appimage):
            with self.subTest(missing=name):
                path = self.files.pop(name)
                with self.assertRaisesRegex(ValueError, "正式文件不全"):
                    self.publish()
                self.files[name] = path
        self.assertFalse(self.calls)

    def test_cloud_checks_both_linux_artifacts_and_never_writes_in_audit(self):
        self.row["draft"] = False
        version = "1.2.3"
        plan = dict(id=99, version=version, build=23, source=SOURCE, commit=COMMIT,
                    runs=dict(linux=["53", 1], win=["54", 1]),
                    files={n: transfer.signature(self.files[n]) for n in self.remote})
        for i, arch in enumerate(transfer.MAC):
            self.append(f"Sip-{version}-macos-{arch}.dmg")
            self.row["assets"][-1]["id"] = i

        def alias(cmd, **kwargs):
            index = int(cmd[2].split("/")[-1])
            kwargs["stdout"].write(f"Sip-macos-{transfer.MAC[index]}.dmg".encode())

        def desktop(platform, run_id, candidate, folder):
            suffix = transfer.DESKTOP_ARCHIVES[platform]
            return [self.files[f"Sip-{version}-{suffix}{ext}"] for ext in ("", ".sha256")]

        payload = (desktop("linux", "53", "", None), [self.files[n] for n in self.appimage], [])
        with patch.object(transfer.subprocess, "run", side_effect=alias), \
                patch.object(transfer, "collect", side_effect=desktop), \
                patch.object(transfer, "linux_payload", return_value=payload) as linux:
            transfer.receive(plan, True)
            self.assertEqual(linux.call_args.args[:3], (SOURCE, "1.2.3+23", ("53", 1)))
            self.assertEqual(linux.call_args.kwargs, {"reuse_local": False})
            plan["files"][next(iter(self.appimage))] = [12, "bad"]
            with self.assertRaisesRegex(ValueError, "云端副本"):
                transfer.receive(plan, True)
            for name in self.appimage:
                del plan["files"][name]
            linux.reset_mock()
            transfer.receive(plan, True)
            linux.assert_not_called()
            with self.assertRaisesRegex(ValueError, "只允许"):
                transfer.receive(plan, False)
        self.assertFalse(self.calls)

    def test_uploads_larger_archives_first_after_both_disk_images(self):
        self.add("zzz.tar.gz", "z" * 96)
        self.add("aa.patch", "a" * 20)
        self.publish()
        self.assertIn("manifests", self.calls)

    def test_resume_legacy_draft_without_appimage(self):
        for name in self.appimage:
            self.files.pop(name)
        plan = dict(id=99, version="1.2.3", build=23, commit=COMMIT,
                    notes_sha=hashlib.sha256(self.notes.read_text().strip().encode()).hexdigest())
        expected = {name: transfer.signature(path) for name, path in self.files.items()}
        transfer.RECORDS.mkdir()
        (transfer.RECORDS / "99.json").write_text(json.dumps(dict(plan=plan, expected=expected)))
        self.row["body"] = self.notes.read_text()
        for name in sorted(self.files.keys() - transfer.MANIFESTS):
            self.append(name)
        transfer.resume("99", TAG, "23", self.root)
        self.assertEqual(self.calls, ["manifests", "PATCH"])

    def test_resume_cannot_use_changed_file_or_another_tag(self):
        self.mode = "missing"
        with self.assertRaises(ValueError):
            self.publish()
        self.calls.clear()
        with self.assertRaisesRegex(ValueError, "版本不符"):
            transfer.resume("99", "v1.2.4", "23", self.root)
        self.add("app.nshpkg", "different")
        with self.assertRaisesRegex(ValueError, "候选文件已改变"):
            transfer.resume("99", TAG, "23", self.root)
        self.assertFalse(self.calls)

    def test_existing_release_and_mismatched_alias_are_untouched(self):
        self.existing = [{"tag_name": TAG}]
        with self.assertRaisesRegex(ValueError, "已有相同"):
            self.publish()
        self.existing = []
        self.add("Sip-macos-arm64.dmg", "corrupt")
        with self.assertRaisesRegex(ValueError, "别名"):
            self.publish()
        self.assertFalse(self.calls)

    def test_worker_must_not_target_public_or_another_ref(self):
        plan = dict(version="1.2.3", build=23, id=99, source=COMMIT, commit=COMMIT,
                    files={p: transfer.signature(self.files[p]) for p in self.remote})
        env = dict(GITHUB_REPOSITORY=transfer.REPO, GITHUB_REF="refs/heads/dev",
                   GITHUB_ACTOR="joeseesun", GITHUB_SHA=COMMIT, GITHUB_ACTIONS="true")
        with patch.dict(os.environ, env):
            with self.assertRaisesRegex(ValueError, "所有者"):
                transfer.receive(plan, False)
            with self.assertRaisesRegex(ValueError, "本机"):
                self.publish()
        self.row["draft"] = False
        with self.assertRaisesRegex(ValueError, "公开状态"):
            transfer.draft(plan)
        plan["files"]["latest.json"] = [15, "wrong"]
        with self.assertRaisesRegex(ValueError, "只允许"):
            transfer.receive(plan, True)
        self.assertFalse(self.calls)


class IntelImageTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.file = Path(tmp.name) / "Sip.dmg"
        self.digest = hashlib.sha256(b"image").hexdigest()
        self.plan = dict(source=SOURCE, draft_id=7, asset=11, sha256=self.digest,
                         notes_sha=hashlib.sha256(b"notes").hexdigest())
        self.asset = dict(id=11, name="Sip-1.2.3-macos-x86_64.dmg", state="uploaded", digest="sha256:" + self.digest)
        self.row = dict(id=7, tag_name=TAG, name="Sip · 细品 v1.2.3 · CI 候选", draft=True, prerelease=False,
                        author={"login": "joeseesun"}, body="notes", target_commitish=SOURCE, assets=[self.asset])
        env = patch.dict(os.environ, GITHUB_REPOSITORY=transfer.REPO, GITHUB_REF="refs/heads/main",
                         GITHUB_ACTOR="joeseesun", GITHUB_TRIGGERING_ACTOR="joeseesun",
                         GITHUB_SHA=SOURCE, RUNNER_TEMP=tmp.name)
        env.start()
        self.addCleanup(env.stop)
        def git(*args):
            return {("rev-parse", "HEAD"): SOURCE, ("show", "HEAD:nsh.json"): '{"version":"1.2.2","build":5}'}[args]
        patches = [patch.object(transfer, "git", side_effect=git),
                   patch.object(transfer, "github", return_value=self.row),
                   patch("subprocess.run", side_effect=lambda *args, **kw: kw["stdout"].write(b"image"))]
        for entry in patches:
            self.addCleanup(entry.stop)
        _, self.read, self.run = [entry.start() for entry in patches]

    def test_draft_only_gets_exact_asset(self):
        transfer.intel_image(self.plan, True)
        self.read.assert_called_once_with("releases/7")
        self.assertEqual(self.run.call_args.args[0], ["gh", "api", "--method", "GET",
                         "repos/joeseesun/sip/releases/assets/11", "-H", "Accept: application/octet-stream"])
        self.assertEqual(self.file.read_bytes(), b"image")

    def test_public_mode_does_not_need_draft(self):
        transfer.intel_image(dict(source=SOURCE, asset=11, sha256=self.digest), False)
        self.read.assert_not_called()
        self.assertEqual(self.file.read_bytes(), b"image")

    def test_reject_untrusted_rerun_and_moved_source(self):
        for key in ("GITHUB_REPOSITORY", "GITHUB_ACTOR", "GITHUB_TRIGGERING_ACTOR", "GITHUB_REF", "GITHUB_SHA"):
            with self.subTest(key=key), patch.dict(os.environ, {key: "other"}), self.assertRaises(ValueError):
                transfer.intel_image(self.plan, True)
        self.read.assert_not_called()
        self.run.assert_not_called()

    def test_wrong_release_or_asset_fails_before_download(self):
        for change in (dict(id=8), dict(tag_name="v1.2.4"), dict(target_commitish=COMMIT), dict(body="changed"),
                       dict(author={"login": "other"}), dict(draft=False), dict(prerelease=True),
                       dict(assets=[self.asset, self.asset]), dict(assets=[dict(self.asset, state="starter")]),
                       dict(assets=[dict(self.asset, name="Sip-macos-x86_64.dmg")])):
            self.read.return_value = dict(self.row, **change)
            with self.subTest(change=change), self.assertRaises(ValueError):
                transfer.intel_image(self.plan, True)
        self.read.return_value = self.row
        for change in (dict(asset=True), dict(asset=10), dict(draft_id="../other"), dict(sha256="0"*64)):
            with self.subTest(change=change), self.assertRaises(ValueError):
                transfer.intel_image(dict(self.plan, **change), True)
        self.run.assert_not_called()
        self.assertFalse(self.file.exists())

    def test_corrupt_download_blocks_mount(self):
        self.run.side_effect = lambda *args, **kw: kw["stdout"].write(b"truncated")
        with self.assertRaisesRegex(ValueError, "下载文件摘要不符"):
            transfer.intel_image(self.plan, True)


class UploadTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.files = []
        for name in ("a.dmg", "b.dmg", "c.tar.gz"):
            path = self.root / name
            path.write_text(name)
            self.files.append(path)

    def test_upload_runs_per_file_with_concurrency(self):
        calls = []
        def fake_run(cmd, **kwargs):
            calls.append(cmd)
        with patch("subprocess.run", side_effect=fake_run), \
                patch.dict(os.environ, {"SIP_UPLOAD_CONCURRENCY": "3"}):
            transfer.upload(TAG, self.files, repo="owner/repo")
        self.assertEqual(len(calls), 3)
        uploaded = {cmd[4] for cmd in calls}
        self.assertEqual(uploaded, {str(p) for p in self.files})
        for cmd in calls:
            self.assertEqual(cmd[:4], ["gh", "release", "upload", TAG])
            self.assertEqual(cmd[5:7], ["--repo", "owner/repo"])

    def test_upload_retries_transient_error_with_clobber(self):
        attempts = []
        def fake_run(cmd, **kwargs):
            attempts.append(cmd)
            if len(attempts) == 1:
                raise subprocess.CalledProcessError(1, cmd, stderr="EOF")
        with patch("subprocess.run", side_effect=fake_run), patch("time.sleep") as wait:
            transfer.upload(TAG, [self.files[0]])
        wait.assert_called_once_with(1)
        self.assertEqual(len(attempts), 2)
        self.assertNotIn("--clobber", attempts[0])
        self.assertIn("--clobber", attempts[1])

    def test_upload_propagates_non_transient_or_exhausted_errors(self):
        forbidden = subprocess.CalledProcessError(1, "gh", stderr="HTTP 403 Forbidden")
        with patch("subprocess.run", side_effect=forbidden), patch("time.sleep") as wait:
            with self.assertRaises(subprocess.CalledProcessError):
                transfer.upload(TAG, [self.files[0]])
        wait.assert_not_called()

        eof = subprocess.CalledProcessError(1, "gh", stderr="unexpected EOF")
        with patch("subprocess.run", side_effect=[eof, eof, eof]), patch("time.sleep") as wait:
            with self.assertRaises(subprocess.CalledProcessError):
                transfer.upload(TAG, [self.files[0]])
        self.assertEqual(wait.call_count, 2)


if __name__ == "__main__":
    unittest.main()
