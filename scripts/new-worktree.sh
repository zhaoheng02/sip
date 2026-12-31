#!/usr/bin/env bash
# [INPUT]: Git 分支名、目标 worktree 目录，以及可选的缓存种子目录（默认自动选择已有 .nsh/rust/target 的主干或其它 worktree）。
# [OUTPUT]: 从最新 origin/main 创建独立 worktree，并用 APFS 写时复制（cp -cR）克隆独立可写的 .nsh 缓存、target 与 hackerbooks.bin。
# [POS]: 避免新功能分支冷编译数百个 Rust 依赖，同时保持工作树与 runner 彼此隔离。
# [PROTOCOL]: Update this header on change, then check AGENTS.md
set -euo pipefail

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" || $# -lt 2 || $# -gt 3 ]]; then
  echo "用法: ./scripts/new-worktree.sh <branch-name> <target-dir> [seed-dir]"
  exit $([[ "${1:-}" == "-h" || "${1:-}" == "--help" ]] && echo 0 || echo 1)
fi

BRANCH="$1"
TARGET_DIR="$2"
SEED_DIR="${3:-}"
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"

git -C "$ROOT_DIR" fetch origin main
git -C "$ROOT_DIR" worktree add -b "$BRANCH" "$TARGET_DIR" origin/main

TARGET_ABS="$(cd "$TARGET_DIR" && pwd)"

if [[ -z "$SEED_DIR" ]]; then
  FALLBACK_SEED=""
  while IFS= read -r line; do
    case "$line" in
      "worktree "*)
        wt_path="${line#worktree }"
        wt_branch=""
        ;;
      "branch refs/heads/main")
        wt_branch="main"
        ;;
      "")
        if [[ -n "${wt_path:-}" && "$wt_path" != "$TARGET_ABS" && -d "$wt_path/.nsh/rust/target" ]]; then
          if [[ "$wt_branch" == "main" ]]; then
            SEED_DIR="$wt_path"
            break
          elif [[ -z "$FALLBACK_SEED" ]]; then
            FALLBACK_SEED="$wt_path"
          fi
        fi
        wt_path=""
        wt_branch=""
        ;;
    esac
  done < <(git -C "$ROOT_DIR" worktree list --porcelain; printf '\n')
  if [[ -z "$SEED_DIR" ]]; then
    SEED_DIR="$FALLBACK_SEED"
  fi
fi

supports_cow() {
  local probe_src probe_dst
  probe_src="$(mktemp "$TARGET_ABS/.sip-cow-src.XXXXXX")" || return 1
  probe_dst="${probe_src}.clone"
  if cp -c "$probe_src" "$probe_dst" 2>/dev/null; then
    rm -f "$probe_src" "$probe_dst"
    return 0
  fi
  rm -f "$probe_src" "$probe_dst"
  return 1
}

CLONED=()
if [[ -n "$SEED_DIR" && -d "$SEED_DIR" ]]; then
  SEED_ABS="$(cd "$SEED_DIR" && pwd)"
  if supports_cow; then
    mkdir -p "$TARGET_ABS/.nsh"
    for item in rust rust-describe tsc.tsbuildinfo types; do
      if [[ -e "$SEED_ABS/.nsh/$item" && ! -e "$TARGET_ABS/.nsh/$item" ]]; then
        cp -cR "$SEED_ABS/.nsh/$item" "$TARGET_ABS/.nsh/$item"
        CLONED+=(".nsh/$item")
      fi
    done
    if [[ -d "$SEED_ABS/target" && ! -e "$TARGET_ABS/target" ]]; then
      cp -cR "$SEED_ABS/target" "$TARGET_ABS/target"
      CLONED+=("target")
    fi
    if [[ -f "$SEED_ABS/ext/sip-native/assets/hackerbooks.bin" && ! -e "$TARGET_ABS/ext/sip-native/assets/hackerbooks.bin" ]]; then
      mkdir -p "$TARGET_ABS/ext/sip-native/assets"
      cp -c "$SEED_ABS/ext/sip-native/assets/hackerbooks.bin" "$TARGET_ABS/ext/sip-native/assets/hackerbooks.bin"
      CLONED+=("ext/sip-native/assets/hackerbooks.bin")
    fi
  else
    echo "ℹ 当前文件系统不支持 APFS cp -c 零拷贝，跳过缓存克隆。"
  fi
else
  echo "ℹ 未找到可用的缓存种子目录（包含 .nsh/rust/target），将使用 sccache / 全量首次构建。"
fi

if [[ -f "$TARGET_ABS/scripts/check-build-cache.py" ]]; then
  (cd "$TARGET_ABS" && python3 -B scripts/check-build-cache.py seed)
fi

echo "✓ 已创建 worktree：${TARGET_ABS}（分支：${BRANCH}）"
if [[ ${#CLONED[@]} -gt 0 ]]; then
  echo "✓ 缓存种子：${SEED_ABS}"
  echo "✓ 已 APFS 写时复制：${CLONED[*]}"
fi
