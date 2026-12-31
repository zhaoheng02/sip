#!/usr/bin/env python3
"""[INPUT]: 临时 Git 远端、隔离 HOME、命令替身和 sip_work.py。
[OUTPUT]: 核实无锁 check、分层局部槽位与重锁解耦、自适应限流、fg-want 抢占标记、主干变动、脏目录、按变更选测、status 与失败退出。
[POS]: 两仓共用相同用例。不连接真实远端、模拟器或真机。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess as sp
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch


class Gate(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.root = self.base / "checkout"
        self.root.mkdir()
        self.env = dict(HOME=str(self.base), PATH=os.environ["PATH"],
                        GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
        scripts = self.root / "scripts"
        scripts.mkdir()
        shutil.copyfile(Path(__file__).with_name("sip_work.py"), scripts / "sip_work.py")
        (scripts / "preview.sh").write_text("""set -eu
test "$1" = --sip-locked
python3 -B scripts/sip_work.py held
python3 -B scripts/sip_work.py confirm
echo "$SIP_WORK_SHA"
""")
        self.git("init", "-qb", "main")
        self.git("add", ".")
        self.git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-qm", "fixture")
        self.sha = self.git("rev-parse", "HEAD")
        self.git("clone", "-q", "--bare", ".", "../remote")
        self.git("remote", "add", "origin", str(self.base / "remote"))
        self.git("fetch", "-q", "origin")

    def git(self, *args):
        return sp.check_output(["git", *args], env=self.env, cwd=self.root, text=True).strip()

    def run_mode(self, *args, ok=True):
        result = sp.run([sys.executable, "-B", "scripts/sip_work.py", *args],
                        capture_output=True, cwd=self.root, env=self.env, text=True, timeout=15)
        self.assertEqual(result.returncode == 0, ok, result.stderr or result.stdout)
        return result.stdout

    def test_main_and_inherited_lock(self):
        self.assertIn(self.sha, self.run_mode("shell", "scripts/preview.sh"))
        self.git("checkout", "-q", "--detach")
        self.assertIn(self.sha, self.run_mode("main"))
        self.env["SIP_WORK_FD"] = "12345"
        self.run_mode("held", ok=False)

    def test_reject_branch_dirty_and_stale(self):
        self.git("switch", "-qc", "feature")
        self.run_mode("shell", "scripts/preview.sh", ok=False)
        self.git("switch", "-q", "main")
        dirty = self.root / "extra"
        dirty.touch()
        self.run_mode("main", ok=False)
        self.git("add", ".")
        self.git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-qm", "next")
        self.run_mode("main", ok=False)
        self.git("push", "-q", "origin", "main")
        self.git("checkout", "-q", "--detach", self.sha)
        self.run_mode("main", ok=False)

    def test_selection_and_isolation(self):
        self.env["PATH"] = str(self.base) + os.pathsep + self.env["PATH"]
        fake = self.base / "nsh"
        fake.write_text('#!/bin/sh\necho "$*|$SIP_DATA_DIR|$SUBCAST_DATA_DIR|$CARGO_BUILD_JOBS"\n')
        fake.chmod(0o700)
        out = self.run_mode("quick")
        self.assertIn("test --jobs 3 --changed=" + self.sha, out)
        self.assertIn("/subcast|6", out)
        self.assertIn("/sip|", out)
        self.assertIn("test --jobs 3 --only-failed", self.run_mode("retry"))
        self.assertIn("test --jobs 6", self.run_mode("full"))
        self.env["SIP_CARGO_JOBS"] = "8"
        self.env["SIP_TEST_JOBS"] = "4"
        override_out = self.run_mode("quick")
        self.assertIn("test --jobs 4 --changed=" + self.sha, override_out)
        self.assertIn("/subcast|8", override_out)
        self.env.pop("SIP_CARGO_JOBS")
        self.env.pop("SIP_TEST_JOBS")
        (self.root / "src").mkdir(exist_ok=True)
        (self.root / "src" / "sample.test.ts").write_text("// fixture\n")
        fast_ts_only = self.run_mode("fast")
        self.assertIn("check|", fast_ts_only)
        self.assertIn("test --jobs 6 src/sample.test.ts", fast_ts_only)
        self.assertNotIn("--changed=", fast_ts_only)
        (self.root / "src" / "view.tsx").write_text("// fixture\n")
        fast_view = self.run_mode("fast")
        self.assertIn("test --jobs 6 src/sample.test.ts", fast_view)
        self.assertIn("test --jobs 6 --changed=" + self.sha, fast_view)
        fake_cargo = self.base / "cargo"
        fake_cargo.write_text('#!/bin/sh\necho "cargo $*"\n')
        fake_cargo.chmod(0o700)
        (self.root / "App.test.tsx").write_text("// smoke\n")
        (self.root / "ext" / "sip-native" / "src").mkdir(parents=True, exist_ok=True)
        (self.root / "ext" / "sip-native" / "Cargo.toml").write_text("[package]\nname='sip-native'\n")
        (self.root / "ext" / "sip-native" / "src" / "lib.rs").write_text("// rust\n")
        fast_rust = self.run_mode("fast")
        self.assertIn("cargo test --manifest-path ext/sip-native/Cargo.toml --lib", fast_rust)
        self.assertIn("test --jobs 6 App.test.tsx src/sample.test.ts", fast_rust)
        self.assertNotIn("--changed=", fast_rust)
        fake.write_text("#!/bin/sh\nexit 23\n")
        self.run_mode("quick", ok=False)

    def test_tiered_slots_decoupled_from_heavy_lock(self):
        sys.path.insert(0, str(self.root / "scripts"))
        try:
            import sip_work as work
        finally:
            sys.path.pop(0)
        queue = self.base / "queue"
        gate = queue / "build.lock"
        with patch.object(work, "QUEUE", queue), patch.object(work, "GATE", gate):
            with patch.dict(os.environ, {"SIP_QUICK_SLOTS": "4"}):
                with work.reserve(True, background=True, mode="ci-prepare"):
                    meta = json.loads((queue / "meta" / "build.lock.json").read_text(encoding="utf-8"))
                    self.assertTrue(meta["background"])
                    self.assertEqual(meta["mode"], "ci-prepare")
                    # 重锁被后台 CI 占用时，局部池仍可并发拿到 4 个槽位
                    with work.reserve(False, mode="quick"), \
                            work.reserve(False, mode="quick"), \
                            work.reserve(False, mode="fast"), \
                            work.reserve(False, mode="retry"):
                        for idx in range(4):
                            slot_file = queue / f"quick-{idx}.lock"
                            with slot_file.open("a") as lock, self.assertRaises(BlockingIOError):
                                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                self.assertFalse((queue / "meta" / "build.lock.json").exists())

            with patch.dict(os.environ, {"SIP_QUICK_SLOTS": "2"}):
                with work.reserve(False, mode="quick"), work.reserve(False, mode="quick"):
                    for idx in range(2):
                        slot_file = queue / f"quick-{idx}.lock"
                        with slot_file.open("a") as lock, self.assertRaises(BlockingIOError):
                            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    # 第三个局部验证会被阻塞直到槽位释放
                    acquired = threading.Event()
                    def wait_third():
                        with work.reserve(False, mode="quick"):
                            acquired.set()
                    worker = threading.Thread(target=wait_third)
                    worker.start()
                    time.sleep(0.15)
                    self.assertFalse(acquired.is_set())
                worker.join(timeout=5)
                self.assertTrue(acquired.is_set())

    def test_check_bypasses_locks_and_adaptive_throttling(self):
        queue = self.base / ".local" / "state" / "sip-work"
        queue.mkdir(parents=True, exist_ok=True)
        gate = queue / "build.lock"
        self.env["PATH"] = str(self.base) + os.pathsep + self.env["PATH"]
        fake = self.base / "nsh"
        fake.write_text('#!/bin/sh\necho "$*|$CARGO_BUILD_JOBS"\n')
        fake.chmod(0o700)
        self.env["SIP_QUICK_SLOTS"] = "2"
        (self.root / "src").mkdir(exist_ok=True)
        (self.root / "src" / "sample.test.ts").write_text("// fixture\n")
        with gate.open("a") as g_lock, \
                (queue / "quick-0.lock").open("a") as q0, \
                (queue / "quick-1.lock").open("a") as q1:
            fcntl.flock(g_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(q0, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(q1, fcntl.LOCK_EX | fcntl.LOCK_NB)
            # 即使 build.lock 和全部 quick 槽位都被占满，check 仍免排队直通
            out = self.run_mode("check")
            self.assertIn("免排队", out)
            self.assertIn("check|3", out)
        # 仅 build.lock 占用时，quick 与 fast 自动降并发，显式环境变量仍优先
        with gate.open("a") as g_lock:
            fcntl.flock(g_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            q_out = self.run_mode("quick")
            self.assertIn("test --jobs 2 --changed=" + self.sha, q_out)
            self.assertIn("|3", q_out)
            f_out = self.run_mode("fast")
            self.assertIn("test --jobs 3 src/sample.test.ts", f_out)
            self.assertIn("|3", f_out)
            self.env["SIP_CARGO_JOBS"] = "7"
            self.env["SIP_TEST_JOBS"] = "5"
            override_out = self.run_mode("quick")
            self.assertIn("test --jobs 5 --changed=" + self.sha, override_out)
            self.assertIn("|7", override_out)
            self.env.pop("SIP_CARGO_JOBS")
            self.env.pop("SIP_TEST_JOBS")
        status_out = self.run_mode("status")
        self.assertIn("独占锁 (build.lock)：空闲", status_out)
        self.assertIn("局部池 (quick slots)：0/2 占用", status_out)

    def test_foreground_heavy_waiter_writes_and_cleans_fg_want(self):
        sys.path.insert(0, str(self.root / "scripts"))
        try:
            import sip_work as work
        finally:
            sys.path.pop(0)
        queue = self.base / "queue"
        gate = queue / "build.lock"
        queue.mkdir(parents=True, exist_ok=True)
        seen_want = []
        with patch.object(work, "QUEUE", queue), patch.object(work, "GATE", gate):
            with gate.open("a") as holder:
                fcntl.flock(holder, fcntl.LOCK_EX | fcntl.LOCK_NB)
                work._write_json(queue / "meta" / "build.lock.json", {
                    "pid": os.getpid(), "pgid": os.getpgrp(), "mode": "ci-prepare",
                    "repo": "package", "background": True, "heavy": True, "started": time.time(),
                })
                def fg_wait():
                    with work.reserve(True, mode="install-local.sh"):
                        pass
                t = threading.Thread(target=fg_wait)
                t.start()
                deadline = time.monotonic() + 3
                while time.monotonic() < deadline:
                    markers = list((queue / "fg-want").glob("*.json"))
                    if markers:
                        seen_want.extend(markers)
                        break
                    time.sleep(0.02)
                self.assertTrue(seen_want, "foreground heavy waiter must write fg-want marker")
                fcntl.flock(holder, fcntl.LOCK_UN)
                t.join(timeout=5)
                self.assertFalse(t.is_alive())
            self.assertEqual(list((queue / "fg-want").glob("*.json")), [])
            self.assertFalse((queue / "meta" / "build.lock.json").exists())


if __name__ == "__main__":
    unittest.main()
