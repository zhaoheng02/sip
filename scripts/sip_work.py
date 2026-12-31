#!/usr/bin/env python3
"""[INPUT]: Git 工作树、origin/main、NSH、Cargo 和本机用户目录。可选环境变量 SIP_BUILD_JOBS / SIP_CARGO_JOBS / SIP_TEST_JOBS / SIP_QUICK_SLOTS 覆盖默认并发度。
[OUTPUT]: check 无锁直通，quick/fast/retry/cargo 走独立多槽局部池并按重锁状态自适应限流，full/打包/安装独占 build.lock 并可通知后台 sip-ci 让路。支持 status 查看实时锁与队列状态。
[POS]: Sip 两仓共享同一组文件锁。脚本保留在各仓，支持独立检出。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
import argparse
from contextlib import contextmanager, ExitStack
import fcntl
import json
import os
from pathlib import Path
import subprocess as sp
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
QUEUE = Path.home() / ".local" / "state" / "sip-work"
GATE = QUEUE / "build.lock"


def _meta_dir():
    return QUEUE / "meta"


def _fg_dir():
    return QUEUE / "fg"


def _fg_want_dir():
    return QUEUE / "fg-want"


def _last_fg_file():
    return QUEUE / "last_fg.ts"


def _ci_state_file():
    return Path.home() / ".local" / "share" / "sip-ci" / "state.json"


def _pid_alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _write_json(path, payload):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=path.parent, prefix=".tmp-", delete=False
    ) as tmp:
        json.dump(payload, tmp, ensure_ascii=False)
        tmp_path = tmp.name
    os.replace(tmp_path, path)


def _read_json(path):
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError, TypeError):
        return None


def _clean_markers(directory):
    if not directory.is_dir():
        return []
    alive = []
    for path in sorted(directory.glob("*.json")):
        info = _read_json(path)
        if not info or not _pid_alive(info.get("pid")):
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
            continue
        alive.append(info)
    return alive


def _touch_last_fg():
    try:
        QUEUE.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=QUEUE, prefix=".fg-", delete=False
        ) as tmp:
            tmp.write(f"{time.time():.3f}\n")
            tmp_path = tmp.name
        os.replace(tmp_path, _last_fg_file())
    except OSError:
        pass


def _remove_own_json(path, pid=None):
    target_pid = os.getpid() if pid is None else pid
    try:
        info = _read_json(path)
        if info and info.get("pid") == target_pid:
            path.unlink(missing_ok=True)
    except OSError:
        pass


def _format_elapsed(seconds):
    total = max(0, int(seconds))
    if total < 60:
        return f"{total}s"
    minutes, secs = divmod(total, 60)
    return f"{minutes}m{secs:02d}s"


def _format_holder(info):
    mode = info.get("mode") or "unknown"
    repo = info.get("repo") or "unknown"
    pid = info.get("pid") or "?"
    started = info.get("started")
    elapsed = _format_elapsed(time.time() - started) if isinstance(started, (int, float)) else "?"
    return f"{mode} @ {repo}, PID={pid}, 已运行 {elapsed}"


def quick_slots():
    raw = os.environ.get("SIP_QUICK_SLOTS")
    if raw:
        try:
            value = int(raw)
            if value > 0:
                return value
        except ValueError:
            pass
    return max(2, min(4, (os.cpu_count() or 8) // 3))


def heavy_lock_busy():
    if not GATE.exists():
        return False
    try:
        with GATE.open("a") as gate:
            try:
                fcntl.flock(gate, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
            fcntl.flock(gate, fcntl.LOCK_UN)
            return False
    except OSError:
        return False


def git(*args):
    return sp.check_output(["git", *args], cwd=ROOT, text=True, timeout=45,
                           env=dict(os.environ, GIT_TERMINAL_PROMPT="0")).strip()


def check_checkout():
    if os.environ.get("SIP_LOCAL_DEV") == "1":
        return
    if git("branch", "--show-current") not in ("", "main"):
        raise SystemExit("功能分支只能做局部验证。合并后从最新 main 或其独立检出构建。")
    if git("status", "--porcelain", "--untracked-files=normal"):
        raise SystemExit("主干含未提交内容，停止构建或安装。")


def check_main(expected=None):
    if os.environ.get("SIP_LOCAL_DEV") == "1":
        return git("rev-parse", "HEAD")
    check_checkout()
    head = git("rev-parse", "HEAD")
    if expected and head != expected:
        raise SystemExit("构建期间 HEAD 已变化，停止安装。")
    if git("ls-remote", "--exit-code", "origin", "refs/heads/main").split()[0] != head:
        raise SystemExit("已过期。同步 origin/main 后重新验证最新一批。")
    return head


@contextmanager
def reserve(heavy=True, *, background=False, mode=None):
    # 全量回归、打包、安装和模拟器验收独占 build.lock；局部验证走独立多槽池，不被重构建或后台 CI 阻塞。
    QUEUE.mkdir(mode=0o700, parents=True, exist_ok=True)
    start = time.monotonic()
    pid = os.getpid()
    label = mode or ("ci-prepare" if background else ("独占" if heavy else "局部验证"))
    with ExitStack() as stack:
        def opened(path):
            return stack.enter_context(path.open("a"))

        if not background:
            fg_file = _fg_dir() / f"{pid}.json"
            created_fg = not fg_file.exists()
            if created_fg:
                _write_json(fg_file, {
                    "pid": pid, "mode": label, "repo": ROOT.name,
                    "heavy": bool(heavy), "started": time.time(),
                })
                stack.callback(_remove_own_json, fg_file, pid)
            _touch_last_fg()
            stack.callback(_touch_last_fg)

        if heavy:
            gate = opened(GATE)
            try:
                fcntl.flock(gate, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                want_file = None
                if not background:
                    want_file = _fg_want_dir() / f"{pid}.json"
                    _write_json(want_file, {
                        "pid": pid, "mode": label, "repo": ROOT.name, "started": time.time(),
                    })
                    stack.callback(_remove_own_json, want_file, pid)
                holder = _read_json(_meta_dir() / "build.lock.json")
                if holder and not _pid_alive(holder.get("pid")):
                    holder = None
                if holder and holder.get("background") and not background:
                    print(
                        f"Sip 排队 独占 {ROOT.name}（已通知后台 sip-ci 让路: {_format_holder(holder)}）",
                        flush=True,
                    )
                elif holder:
                    tag = "后台构建" if background else "独占"
                    print(f"Sip 排队 {tag} {ROOT.name}（等待 {_format_holder(holder)}）", flush=True)
                else:
                    print(f"Sip 排队 {'后台构建' if background else '独占'} {ROOT.name}", flush=True)
                fcntl.flock(gate, fcntl.LOCK_EX)
                if want_file is not None:
                    _remove_own_json(want_file, pid)
            meta_file = _meta_dir() / "build.lock.json"
            _write_json(meta_file, {
                "pid": pid, "pgid": os.getpgrp(), "mode": label, "repo": ROOT.name,
                "background": bool(background), "heavy": True, "started": time.time(),
            })
            stack.callback(_remove_own_json, meta_file, pid)
            yield_fd = gate.fileno()
        else:
            slot_count = quick_slots()
            slots = [(idx, opened(QUEUE / f"quick-{idx}.lock")) for idx in range(slot_count)]
            announced = False
            while True:
                chosen = None
                for idx, slot in slots:
                    try:
                        fcntl.flock(slot, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        chosen = (idx, slot)
                        break
                    except BlockingIOError:
                        pass
                if chosen is not None:
                    break
                if not announced:
                    holders = []
                    for idx, _ in slots:
                        info = _read_json(_meta_dir() / f"quick-{idx}.lock.json")
                        if info and _pid_alive(info.get("pid")):
                            holders.append(_format_holder(info))
                    detail = "；".join(holders) if holders else "忙"
                    print(
                        f"Sip 排队 局部验证 {ROOT.name}（{slot_count}/{slot_count} 槽位占用：{detail}）",
                        flush=True,
                    )
                    announced = True
                time.sleep(.25)
            slot_idx, slot = chosen
            meta_file = _meta_dir() / f"quick-{slot_idx}.lock.json"
            _write_json(meta_file, {
                "pid": pid, "pgid": os.getpgrp(), "mode": label, "repo": ROOT.name,
                "background": False, "heavy": False, "started": time.time(),
            })
            stack.callback(_remove_own_json, meta_file, pid)
            yield_fd = slot.fileno()

        entered = time.monotonic()
        print(f"Sip 已获资源，等待 {entered-start:.1f} 秒", flush=True)
        try:
            yield yield_fd
        finally:
            print(f"Sip 本次用时 {time.monotonic()-entered:.1f} 秒", flush=True)


def inherited():
    # shell 子进程和 iOS 临时归档沿用外层锁。单独设置环境变量无效。
    try:
        fd = int(os.environ["SIP_WORK_FD"])
        if os.path.samestat(os.fstat(fd), GATE.stat()):
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fd
    except (KeyError, ValueError, OSError):
        pass
    return None


def build_cargo_jobs():
    return os.environ.get("SIP_BUILD_JOBS") or str(min(12, max(6, (os.cpu_count() or 8) - 3)))


def verify_cargo_jobs(full, heavy_busy=False):
    explicit = os.environ.get("SIP_CARGO_JOBS")
    if explicit:
        return explicit
    if full:
        return str(min(10, max(6, (os.cpu_count() or 8) - 4)))
    if heavy_busy:
        return "3"
    return "6"


def verify_test_jobs(full, heavy_busy=False):
    explicit = os.environ.get("SIP_TEST_JOBS")
    if explicit:
        return explicit
    if full:
        return "6"
    if heavy_busy:
        return "2"
    return "3"


@contextmanager
def build(mode="build"):
    fd = inherited()
    if fd is not None:
        yield fd
        return
    check_checkout()
    with reserve(True, mode=mode) as fd:
        sha = check_main()
        os.environ.update(SIP_WORK_FD=str(fd), SIP_WORK_SHA=sha,
                          CARGO_BUILD_JOBS=build_cargo_jobs(), PYTHONDONTWRITEBYTECODE="1")
        print("构建主干", sha, flush=True)
        yield fd
        if git("rev-parse", "HEAD") != sha:
            raise SystemExit("构建期间工作树已切换，丢弃本次产物。")


def pure_ts_tests():
    found = []
    skip_dirs = {".nsh", "target", "node_modules", "extensions", ".git"}
    for sub in (ROOT, ROOT / "tests", ROOT / "src"):
        if not sub.is_dir():
            continue
        if sub == ROOT:
            for item in sub.iterdir():
                if item.is_file() and item.name.endswith(".test.ts"):
                    found.append(item.relative_to(ROOT).as_posix())
        else:
            for dirpath, dirnames, filenames in os.walk(sub):
                dirnames[:] = [d for d in dirnames if d not in skip_dirs]
                for name in filenames:
                    if name.endswith(".test.ts"):
                        found.append((Path(dirpath) / name).relative_to(ROOT).as_posix())
    return sorted(set(found))


def fast_base(explicit=None):
    if explicit:
        return explicit
    head = git("rev-parse", "HEAD")
    base = git("merge-base", "HEAD", "origin/main")
    if base == head:
        try:
            return git("rev-parse", "HEAD~1")
        except sp.CalledProcessError:
            return base
    return base


def changed_details(base):
    paths = set()
    deleted_non_test = False

    def is_test_file(path):
        return path.endswith(".test.ts") or path.endswith(".test.tsx")

    try:
        out = git("diff", "--name-status", base, "HEAD")
        for line in out.splitlines():
            parts = line.split("\t")
            if len(parts) < 2:
                continue
            status = parts[0]
            if status.startswith("D"):
                if not is_test_file(parts[1]):
                    deleted_non_test = True
            elif status.startswith(("R", "C")) and len(parts) >= 3:
                if status.startswith("R") and not is_test_file(parts[1]):
                    deleted_non_test = True
                paths.add(parts[2].strip())
            else:
                paths.add(parts[1].strip())
    except sp.CalledProcessError:
        pass
    dirty = sp.check_output(
        ["git", "status", "--porcelain", "--untracked-files=all"],
        cwd=ROOT, text=True, timeout=45,
        env=dict(os.environ, GIT_TERMINAL_PROMPT="0"),
    )
    for line in dirty.splitlines():
        if len(line) < 4:
            continue
        code = line[:2]
        raw = line[3:].strip()
        if " -> " in raw:
            old, new = (part.strip() for part in raw.split(" -> ", 1))
            if not is_test_file(old):
                deleted_non_test = True
            if new:
                paths.add(new)
        elif raw:
            if "D" in code and not is_test_file(raw):
                deleted_non_test = True
            elif "D" not in code:
                paths.add(raw)
    return paths, deleted_non_test


def _run_verify_body(mode, args, heavy_busy):
    with tempfile.TemporaryDirectory(prefix="sip-verify-") as tmp:
        agents = Path(tmp) / "agents"
        agents.mkdir()
        full = mode == "full"
        env = dict(
            os.environ,
            SIP_DATA_DIR=tmp + "/sip",
            SUBCAST_DATA_DIR=tmp + "/subcast",
            SUBCAST_TEST_AGENT_DIR=str(agents),
            CARGO_BUILD_JOBS=verify_cargo_jobs(
                full or (mode == "fast" and not heavy_busy),
                heavy_busy=heavy_busy,
            ),
            RUST_TEST_THREADS="1",
            PYTHONDONTWRITEBYTECODE="1",
        )

        def run(*command):
            sp.run(command, cwd=ROOT, env=env, check=True)

        if mode == "cargo":
            run("cargo", *args)
            return
        if mode != "retry":
            run("nsh", "check")
        if mode == "check":
            return
        if mode == "fast":
            base = fast_base(args[0] if args else None)
            jobs = os.environ.get("SIP_TEST_JOBS") or ("3" if heavy_busy else "6")
            changed, has_deleted_non_test = changed_details(base)
            root_cargo_changed = any(p in ("Cargo.toml", "Cargo.lock") for p in changed)
            for crate, lib_only in (
                ("ext/sip-sync-core", False),
                ("ext/sip-native", True),
                ("ext/sip-pocket", True),
            ):
                manifest = ROOT / crate / "Cargo.toml"
                if manifest.is_file() and (root_cargo_changed or any(p.startswith(crate + "/") for p in changed)):
                    cmd = ["cargo", "test", "--manifest-path", f"{crate}/Cargo.toml"]
                    if lib_only:
                        cmd.append("--lib")
                    run(*cmd)
            ts_files = pure_ts_tests()
            triggers_full_fallback = has_deleted_non_test or any(
                p.startswith("ext/") or p in ("nsh.json", "nsh.lock", "tsconfig.json", "Cargo.toml", "Cargo.lock")
                for p in changed
            )
            if triggers_full_fallback:
                selected = set(ts_files)
                for p in changed:
                    if p.endswith(".test.tsx") and (ROOT / p).is_file():
                        selected.add(p)
                needs_smoke = any(
                    p.startswith(("ext/", "src/", "locales/"))
                    or p in ("nsh.json", "App.tsx")
                    for p in changed
                )
                if needs_smoke and (ROOT / "App.test.tsx").is_file():
                    selected.add("App.test.tsx")
                if selected:
                    run("nsh", "test", "--jobs", jobs, *sorted(selected))
            else:
                has_non_ts_app_change = any(
                    not p.endswith(".test.ts")
                    and (
                        p.startswith(("src/", "tests/", "locales/"))
                        or p == "App.tsx"
                        or (p.startswith("App") and p.endswith(".test.tsx"))
                    )
                    for p in changed
                )
                if ts_files:
                    run("nsh", "test", "--jobs", jobs, *ts_files)
                if has_non_ts_app_change:
                    run("nsh", "test", "--jobs", jobs, "--changed=" + base)
            return
        if mode == "retry":
            args = ["--only-failed"]
        elif mode == "quick" and not args:
            args = ["--changed=" + git("merge-base", "HEAD", "origin/main")]
        run("nsh", "test", "--jobs", verify_test_jobs(full, heavy_busy=heavy_busy), *args)


def verify(mode, args):
    if mode == "quick" and any(arg.startswith("-") or not (ROOT / arg).is_file() for arg in args):
        raise SystemExit("quick 只接收测试文件路径。")
    if mode == "fast" and len(args) > 1:
        raise SystemExit("fast 最多接收一个基准提交或分支参数。")
    if mode == "cargo" and (not args or args[0] not in ("check", "test", "clippy")):
        raise SystemExit("cargo 只支持 check、test 和 clippy。")
    if mode == "check":
        started = time.monotonic()
        pid = os.getpid()
        fg_file = _fg_dir() / f"{pid}.json"
        created_fg = not fg_file.exists()
        if created_fg:
            _write_json(fg_file, {
                "pid": pid, "mode": "check", "repo": ROOT.name,
                "heavy": False, "started": time.time(),
            })
        _touch_last_fg()
        print(f"Sip 直通 check {ROOT.name}（免排队）", flush=True)
        try:
            _run_verify_body(mode, args, heavy_busy=heavy_lock_busy())
        finally:
            if created_fg:
                _remove_own_json(fg_file, pid)
            _touch_last_fg()
            print(f"Sip 本次用时 {time.monotonic()-started:.1f} 秒", flush=True)
        return
    full = mode == "full"
    with reserve(full, mode=mode):
        heavy_busy = False if full else heavy_lock_busy()
        _run_verify_body(mode, args, heavy_busy=heavy_busy)


def print_status():
    _clean_markers(_meta_dir())
    waiters = _clean_markers(_fg_want_dir())
    fg_active = _clean_markers(_fg_dir())
    print(f"Sip 队列目录：{QUEUE}")
    busy = heavy_lock_busy()
    heavy_meta = _read_json(_meta_dir() / "build.lock.json")
    if busy:
        detail = _format_holder(heavy_meta) if heavy_meta else "未知进程"
        kind = "后台" if (heavy_meta and heavy_meta.get("background")) else "前台"
        print(f"独占锁 (build.lock)：占用中 [{kind}] ({detail})")
    else:
        print("独占锁 (build.lock)：空闲")

    slot_count = quick_slots()
    occupied = []
    for idx in range(slot_count):
        slot_path = QUEUE / f"quick-{idx}.lock"
        if not slot_path.exists():
            continue
        try:
            with slot_path.open("a") as fh:
                try:
                    fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    fcntl.flock(fh, fcntl.LOCK_UN)
                except BlockingIOError:
                    meta = _read_json(_meta_dir() / f"quick-{idx}.lock.json")
                    occupied.append(f"  - quick-{idx}: {_format_holder(meta) if meta else '占用中'}")
        except OSError:
            pass
    print(f"局部池 (quick slots)：{len(occupied)}/{slot_count} 占用")
    for line in occupied:
        print(line)

    if waiters:
        print(f"等待重锁的前台任务：{len(waiters)}")
        for item in waiters:
            print(f"  - {_format_holder(item)}")
    if fg_active:
        print(f"活跃前台任务：{len(fg_active)}")
        for item in fg_active:
            print(f"  - {_format_holder(item)}")

    last_fg = _last_fg_file()
    if last_fg.exists():
        try:
            idle_sec = max(0, time.time() - last_fg.stat().st_mtime)
            print(f"距上次前台活动：{_format_elapsed(idle_sec)}")
        except OSError:
            pass

    ci_state = _read_json(_ci_state_file())
    if ci_state:
        phase = ci_state.get("phase", "unknown")
        source = (ci_state.get("source") or "")[:10]
        note = ci_state.get("reason") or ci_state.get("error") or ""
        suffix = f" · {note}" if note else ""
        print(f"后台 sip-ci：{phase} ({source}){suffix}")


def main():
    parser = argparse.ArgumentParser(description="Sip 本机验证和主干构建")
    parser.add_argument("mode", choices=("quick", "fast", "retry", "full", "check", "cargo",
                                         "shell", "held", "confirm", "main", "status"))
    parser.add_argument("args", nargs=argparse.REMAINDER)
    parsed = parser.parse_args()
    mode, args = parsed.mode, parsed.args
    if mode == "status":
        print_status()
    elif mode == "shell":
        if not args or Path(args[0]).resolve() not in {
                ROOT / "scripts" / name for name in ("install-local.sh", "preview.sh")}:
            parser.error("请从安装或预览脚本调用")
        with build(mode=Path(args[0]).name) as fd:
            result = sp.run(["bash", str(Path(args[0]).resolve()), "--sip-locked", *args[1:]], cwd=ROOT, pass_fds=(fd,))
            if result.returncode:
                raise SystemExit(result.returncode)
    elif mode in ("held", "confirm"):
        if inherited() is None:
            raise SystemExit("请从正式脚本入口排队。")
        if mode == "confirm":
            check_main(os.environ["SIP_WORK_SHA"])
    elif mode == "main":
        print(check_main())
    else:
        if args and mode not in ("quick", "fast", "cargo"):
            parser.error("此模式不接收其他参数")
        verify(mode, args)


if __name__ == "__main__":
    try:
        main()
    except sp.CalledProcessError as exc:
        raise SystemExit(exc.returncode) from None
