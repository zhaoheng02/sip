#!/usr/bin/env python3
"""
[INPUT]: 独立测试目录、合成四语词典和模拟的构建回执。
[OUTPUT]: 验证独立 Mac 差分与三端清单隔离。验证更新器缺少位码时的链接路径。以真实子进程验证云端等待让锁和签名恢复。检查 Windows 正式版基准、清单与还原的文件。验证本机助手隔离、引擎并发、全量测试、失败隔离、四语说明、验收记录与只读复核。
[POS]: 不调用打包器、签名服务或 GitHub。配合 test-ci-draft.py 覆盖预传前的本机流程。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
import fcntl
import io
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
import json
from contextlib import redirect_stdout
from pathlib import Path
import tarfile
import tempfile
from threading import Barrier
import unittest
import zipfile
from unittest.mock import Mock, patch

import ci_candidate as ci
import ci_verify
import sip_work
import desktop_release as desktop

SHA = "a" * 40
DATA = dict(source=SHA, candidate="0.5.2+33", win="45", linux="56")
TESTS = {"passed": 3, "skipped": 2, "failed": 0}
NOTES = {"CHANGES.md": "已修复\n"}
PROOF = {"files": {"file": [1, "sha256:digest"]}}


class Candidate(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.record = self.base / "candidate.json"
        output = redirect_stdout(io.StringIO())
        output.__enter__()
        self.addCleanup(output.__exit__, None, None, None)
        self.gate = self.base / "build.lock"
        for module, key, value in [(sip_work, "GATE", self.gate), (sip_work, "QUEUE", self.base),
                (ci, "main_sha", Mock(return_value=SHA)), (ci, "BASE", self.base), (ci, "clean", Mock()),
                (ci, "validate_dispatch", Mock()), (desktop, "preflight", Mock()),
                (ci.subprocess, "run", Mock()), (ci, "verify_inputs", Mock()),
                (ci.ci_draft, "stage", Mock(return_value=13)), (ci.ci_draft, "check", Mock())]:
            obj = patch.object(module, key, value)
            obj.start()
            self.addCleanup(obj.stop)

    def test_mac_first_restores_both_deltas_and_full_release_still_requires_windows(self):
        (self.base / "nsh.json").write_text('{"version":"0.5.8"}')
        platforms = {"macos-aarch64": {}, "macos-x86_64": {}}
        (self.base / "latest.json").write_text(json.dumps(dict(platforms=platforms)))
        assets = []
        for platform in platforms:
            path = self.base / f"Sip-0.5.8-{platform}.tar.gz"
            path.write_bytes(platform.encode())
            size, digest = ci_verify.signature(path)
            assets.append(dict(name=path.name, state="uploaded", size=size, digest=digest))
        live = dict(tag_name="v0.5.8", draft=False, prerelease=False, assets=assets)
        with patch.multiple(ci_verify, ROOT=self.base, OUT=self.base, ARCHIVES=self.base,
                            github=Mock(return_value=live), build_probe=Mock(),
                            check_restored=Mock(), check_windows_restored=Mock()):
            ci_verify.verify_deltas("0.5.9", mac_only=True)
            self.assertEqual([c.args[-1] for c in ci_verify.check_restored.call_args_list], list(platforms))
            ci_verify.check_windows_restored.assert_not_called()
            with self.assertRaisesRegex(ValueError, "差分平台"):
                ci_verify.verify_deltas("0.5.9")

    def test_probe_keeps_same_updater_and_only_retries_missing_bitcode(self):
        deps = self.base / "target/runner/deps"
        deps.mkdir(parents=True)
        lib = deps / "libnsh_updater-a.rlib"
        lib.touch()
        (deps / "nsh_updater-a.d").write_text("/deps/nsh-updater-1.2.3/lib.rs")
        missing = subprocess.CalledProcessError(
            1, "rustc", stderr="error: failed to get bitcode from object file for LTO")
        with patch.object(ci_verify, "ROOT", self.base), patch.object(
                ci_verify.mac, "run", return_value="nsh 1.2.3"):
            run = subprocess.run
            run.side_effect = [missing, None]
            self.assertEqual(ci_verify.build_probe(self.base), self.base / "verify-update")
            first, second = [call.args[0] for call in run.call_args_list]
            self.assertIn(f"nsh_updater={lib}", first)
            self.assertEqual(first[-1], "-Clto=fat")
            self.assertEqual(second, [*first[:-1], "-Clto=off"])
            self.assertTrue(all(call.kwargs["check"] for call in run.call_args_list))
            run.reset_mock()
            run.side_effect = subprocess.CalledProcessError(1, "rustc", stderr="syntax error")
            with patch("sys.stderr", io.StringIO()), self.assertRaises(subprocess.CalledProcessError):
                ci_verify.build_probe(self.base)
            run.assert_called_once()

    def test_windows_base_must_match_public_asset(self):
        path = self.base / "Sip-0.5.7-windows-x86_64.zip"
        path.write_bytes(b"published")
        size, digest = ci_verify.signature(path)
        live = dict(tag_name="v0.5.7", draft=False, prerelease=False, assets=[])
        with patch.object(ci_verify, "github", return_value=live):
            self.assertIsNone(ci_verify.windows_base(self.base, "0.5.7"))
            live["assets"].append(dict(state="uploaded", name=path.name, size=size, digest=digest))
            self.assertEqual(ci_verify.windows_base(self.base, "0.5.7"), path)
            path.write_bytes(b"tampered!")
            with self.assertRaisesRegex(ValueError, "基准"):
                ci_verify.windows_base(self.base, "0.5.7")
            live["draft"] = True
            with self.assertRaisesRegex(ValueError, "正式版"):
                ci_verify.windows_base(self.base, "0.5.7")

    def test_windows_compare_restored_rejects_wrong_missing_or_extra_files(self):
        candidate, result = self.base / "Sip.zip", self.base / "restored.tar"
        files = [("Sip/", b""), ("Sip/Sip.exe", b"new")]
        with zipfile.ZipFile(candidate, "w") as archive:
            for name, data in files:
                archive.writestr(name, data)

        def compare(entries):
            with tarfile.open(result, "w") as output:
                for name, data in entries:
                    entry = tarfile.TarInfo(name)
                    entry.type = tarfile.DIRTYPE if name.endswith("/") else tarfile.REGTYPE
                    entry.size = len(data)
                    output.addfile(entry, io.BytesIO(data))
            ci_verify.compare_windows_files(result, candidate)

        compare(files)
        for invalid in (files[:1], files + files, files + [("extra", b"x")],
                        files[:1] + [("Sip/Sip.exe", b"old")]):
            with self.assertRaises(ValueError):
                compare(invalid)

    def test_windows_update_requires_exact_zip_and_embedded_source(self):
        version = "0.5.9"
        name = f"Sip-{version}-windows-x86_64.zip"
        app = json.loads((ci_verify.ROOT / "nsh.json").read_bytes())
        config = dict(version=version, github=ci_verify.REPO, id=app["id"],
                      publicKey=app["updater"]["publicKey"])
        for key in (config["publicKey"], "other"):
            with zipfile.ZipFile(self.base / name, "w") as archive:
                archive.writestr("Sip/nsh/assets/nsh-updater.json", json.dumps(dict(config, publicKey=key)))
            size, digest = ci_verify.signature(self.base / name)
            files = {name: [size, digest]}
            item = dict(size=size, sha256=digest.split(":")[1],
                        url=f"https://github.com/{ci_verify.REPO}/releases/download/v{version}/{name}")

            def check(entry):
                ci_verify.windows_update(self.base, version, {"windows-x86_64": entry}, files)

            if key == "other":
                with self.assertRaisesRegex(ValueError, "公钥"):
                    check(item)
                continue
            check(item)
            previous = app["version"]
            patch_name = f"Sip-{version}-windows-x86_64.from-{previous}.patch"
            files[patch_name] = [10, "sha256:" + "a" * 64]
            delta = {"from": previous, "url": item["url"].replace(name, patch_name),
                     "size": 10, "sha256": "a" * 64}
            check(dict(item, deltas=[delta]))
            for changed in ({"from": "0.0.1"}, {"size": 11}, {"sha256": "b" * 64}, {"url": item["url"]}):
                with self.assertRaisesRegex(ValueError, "差分"):
                    check(dict(item, deltas=[delta | changed]))
            for bad in ({}, dict(item, url="https://example.org"), dict(item, size=size+1),
                        dict(item, sha256="0"*64), dict(item, deltas=[{}])):
                with self.assertRaisesRegex(ValueError, "ZIP"):
                    check(bad)

    def test_notes_follow_the_order_in_the_app(self):
        first = self.base / "src/utils/whatsNew.ts"
        first.parent.mkdir(parents=True)
        first.write_text('ver: "v0.5.2", t("release052.a"), t("release052.b"), t("release052.c")')
        folder = self.base / "locales"
        folder.mkdir()
        for lang in ci.LANGUAGES:
            (folder / (lang + ".json")).write_text(json.dumps({"release052": dict(b="B", c="C", a=lang)}))
        self.assertEqual(ci.release_notes(self.base, "0.5.3"), {})
        notes = ci.release_notes(self.base, "0.5.2")
        self.assertEqual(notes, {f: f"- {lang}\n- B\n- C\n" for lang, f in ci.LANGUAGES.items()})
        for bad in (dict(a="a", b="b"), dict(a="a", b="b", c="c\nC"), dict(a="a", b="b", c="<!-- flag -->")):
            (folder / "ja.json").write_text(json.dumps({"release052": bad}))
            with self.assertRaises(ValueError):
                ci.release_notes(self.base, "0.5.2")

    def test_full_suite_uses_four_engines_and_empty_agent_directory(self):
        (self.base / "logs").mkdir()
        calls = []
        def record(args, **kw):
            calls.append(args)
            if args[:2] == ("nsh", "test"):
                agents = Path(kw["env"]["SUBCAST_TEST_AGENT_DIR"])
                self.assertEqual(agents.parent, Path(kw["env"]["SIP_DATA_DIR"]).parent)
                self.assertEqual(list(agents.iterdir()), [])
                self.assertEqual(kw["env"]["RUST_TEST_THREADS"], "1")
                kw["stdout"].write(b"3 tests: 2 passed, 0 failed, 1 skipped")
        ci.subprocess.run.side_effect = record
        self.assertEqual(ci.check(SHA, {})["passed"], 2)
        self.assertIn(("nsh", "check"), calls)
        self.assertEqual(calls[-1], ("nsh", "test", "--jobs", "4"))

    def test_summary_must_be_unambiguous_and_successful(self):
        good = "✓ 5 tests: 3 passed, 0 failed, 2 skipped"
        self.assertEqual(ci.test_summary(good), TESTS)
        for text in ("missing", good + good, good.replace("3 passed", "4 passed"),
                     good.replace("0 failed", "1 failed"), "2 tests: 0 passed, 0 failed, 2 skipped"):
            with self.assertRaises(ValueError):
                ci.test_summary(text)

    def prepare(self, failed=None, notes=NOTES):
        joined = Barrier(2, timeout=3)
        def test(sha, env):
            self.assertEqual(sha, SHA)
            joined.wait()
            if failed == "tests":
                raise RuntimeError("tests")
            return TESTS
        def package(data, received, env):
            self.assertEqual(data, DATA)
            self.assertEqual(received, notes)
            joined.wait()
            if failed == "packages":
                raise RuntimeError("packages")
            fd = int(env["SIP_CI_PHASE_FD"])
            os.write(fd, b"WR")
            if os.read(fd, 3) != b"ok\n":
                raise RuntimeError("未授权签名")
            return PROOF
        with patch.object(ci, "check", test), patch.object(ci, "package", package), \
                patch.object(ci, "release_notes", return_value=notes):
            ci.prepare(DATA, {})

    def test_mobile_can_build_during_cloud_wait_but_not_during_local_work(self):
        # 运行生产 Bash 等待段。模拟云端回执，另一个进程扮演 Android。
        shell = Path(__file__).with_name("release.sh").read_text()
        block = shell[shell.index("MAC_FINISHED=0"):shell.index('  WINDOWS_ZIP="$OUT_DIR/')]
        script = """
set -eu
PREPARE=1
finish_macos_packages() { touch mac-done; }
(while [[ ! -f remote ]]; do sleep 0.02; done) &
DESKTOP_PID=$!
""" + block + """
fi
[[ -f released ]]
touch signed
"""
        def wait_for(file):
            deadline = time.monotonic() + 5
            while not (self.base / file).exists():
                self.assertLess(time.monotonic(), deadline, file)
                time.sleep(.01)

        def check(sha, env):
            wait_for("mac-done")
            with self.gate.open("a") as probe, self.assertRaises(BlockingIOError):
                fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return TESTS

        def package(data, notes, env):
            fd = int(env["SIP_CI_PHASE_FD"])
            with subprocess.Popen(["/bin/bash", "-c", script], cwd=self.base,
                                  env=dict(os.environ, **env), pass_fds=(fd,)) as child:
                try:
                    code = child.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    child.kill()
                    raise
                self.assertEqual(code, 0)
            return PROOF

        def mobile():
            wait_for("mac-done")
            with subprocess.Popen([sys.executable, "-c", """
import fcntl, pathlib, time
with open('build.lock','a') as fd:
    fcntl.flock(fd,fcntl.LOCK_EX)
    pathlib.Path('remote').touch()
    time.sleep(.15)
    assert not pathlib.Path('signed').exists()
    pathlib.Path('released').touch()
"""], cwd=self.base) as other:
                self.assertEqual(other.wait(timeout=8), 0)

        with patch.object(ci, "check", check), patch.object(ci, "package", package), \
                patch.object(ci, "release_notes", return_value=NOTES), \
                patch.object(ci, "reserve", wraps=sip_work.reserve) as spy_reserve, \
                ThreadPoolExecutor(max_workers=1) as pool:
            job = pool.submit(mobile)
            self.assertEqual(ci.local_work(DATA, NOTES, {}), (TESTS, PROOF))
            job.result()
        self.assertGreaterEqual(spy_reserve.call_count, 2)
        for call in spy_reserve.call_args_list:
            self.assertTrue(call.kwargs.get("background"))
        self.assertTrue((self.base / "signed").exists())
        self.assert_unlocked()

    def assert_unlocked(self):
        with self.gate.open("a") as probe:
            fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_stage_has_no_build_lock(self):
        ci.subprocess.run.side_effect = lambda *args, **kwargs: self.assert_unlocked()
        self.prepare()

    def test_new_head_denies_resume(self):
        ci.main_sha.return_value = "b" * 40
        with self.assertRaisesRegex(ValueError, "主干已更新"):
            self.prepare()
        self.assertFalse(self.record.exists())
        self.assert_unlocked()

    def test_broken_channel_denies_resume(self):
        def disconnected(data, notes, env):
            os.write(int(env["SIP_CI_PHASE_FD"]), b"W")
            return PROOF
        with patch.object(ci, "check", return_value=TESTS), patch.object(ci, "package", disconnected):
            with self.assertRaisesRegex(ValueError, "缺少恢复信号"):
                ci.local_work(DATA, NOTES, {})
        self.assert_unlocked()

    def test_prepare_in_parallel_then_only_stage(self):
        self.addCleanup(self.assert_unlocked)
        self.prepare()
        self.assertEqual(json.loads(self.record.read_bytes()), dict(dispatch=DATA, tests=TESTS,
                         proof=PROOF, notes_ready=True))
        self.assertEqual(ci.subprocess.run.call_args.args[0],
                         ["./scripts/release.sh", "app", "0.5.2", "--stage-ci", SHA])
        with patch.object(ci, "release_notes", return_value=NOTES):
            ci.verify(DATA, stage=True)
            ci.verify(DATA)
        ci.ci_draft.stage.assert_called_once_with(DATA, PROOF)
        ci.ci_draft.check.assert_called_once_with(DATA, PROOF, 13)
        self.assertEqual(ci.verify_inputs.call_count, 2)

    def test_failed_work_cannot_reach_upload(self):
        for component in ("tests", "packages"):
            with self.assertRaisesRegex(RuntimeError, component):
                self.prepare(component)
            self.assertFalse(self.record.exists())
            self.assertEqual(ci.subprocess.run.call_args.args[0][-1], "--verify")
            ci.ci_draft.stage.assert_not_called()

    def test_missing_notes_allow_draft_only(self):
        self.prepare(notes={})
        with patch.object(ci, "release_notes", return_value={}):
            ci.verify(DATA, stage=True)
            with self.assertRaises(ValueError):
                ci.verify(DATA)
        self.assertFalse(json.loads(self.record.read_bytes())["notes_ready"])
        ci.ci_draft.stage.assert_called_once()
        ci.ci_draft.check.assert_not_called()

    def test_stale_inputs_or_results_block_upload(self):
        self.prepare()
        with patch.object(ci, "release_notes", return_value=NOTES):
            with self.assertRaises(ValueError):
                ci.verify(dict(DATA, win="99"), stage=True)
            ci.verify_inputs.side_effect = ValueError("stale")
            with self.assertRaisesRegex(ValueError, "stale"):
                ci.verify(DATA, stage=True)
            original = json.loads(self.record.read_bytes())
            for result in (dict(TESTS, failed=1), dict(TESTS, passed=0)):
                self.record.write_text(json.dumps(dict(original, tests=result)))
                with self.assertRaises(ValueError):
                    ci.verify(DATA, stage=True)
        ci.ci_draft.stage.assert_not_called()

    def test_auto_job_does_not_dispatch_if_prior_receipt_invalid(self):
        file = self.base / "receipt"
        with patch.dict(ci.os.environ, SIP_CI_SOURCE=SHA), patch.object(desktop, "receipt", return_value=file), \
                patch.object(desktop, "check_run", return_value={"conclusion": "failure"}), \
                patch.object(desktop.subprocess, "check_output") as command:
            for exists in (False, True):
                if exists:
                    file.write_text("45")
                with self.assertRaises(ValueError):
                    desktop.start("win", SHA, DATA["candidate"])
            command.assert_not_called()

    def test_changed_proof_rejected_even_for_same_version(self):
        with patch.object(ci_verify, "inspect_files", return_value=dict(PROOF, win=["45", 2, 1])):
            with self.assertRaises(ValueError):
                ci_verify.verify_inputs(DATA, PROOF, NOTES)


if __name__ == "__main__":
    unittest.main()
