#!/usr/bin/env bash
# [INPUT]: 桌面协议源码和明确指定的移动端仓库路径。
# [OUTPUT]: 复制并核对 Cargo.toml 和 Rust 源码，保留目标文档与锁文件。
# [POS]: 供协议维护者同步两仓。构建时不依赖另一仓。
# [PROTOCOL]: Update this header on change, then check AGENTS.md
set -euo pipefail
src="$(cd "$(dirname "$0")/../ext/sip-sync-core" && pwd -P)"
dst="${1:?请提供 sip-mobile 工作树路径}/ext/sip-sync-core"
[[ -d "$dst/src" && -d "$1/ext/sip-pocket" ]] || { echo "目标不是 Sip 移动端仓库" >&2; exit 1; }
[[ -z "$(git -C "$1" status --porcelain -uall -- ext/sip-sync-core)" ]] || { echo "目标协议有未提交改动" >&2; exit 1; }
for path in "$src"/Cargo.toml "$src"/src/*.rs; do
  target="$dst/${path#"$src/"}"
  cp "$path" "$target"
  cmp "$path" "$target"
done
