#!/usr/bin/env bash
# [INPUT]: sip_work.py 独占主干构建。SIP_M5_KIT 可指向 assets/m5 以启用五音色。release-macos.sh 核对 NSH 版本并选择 Cargo 和 LLVM。check-build-cache.py 统一图标与宿主依赖。读取 nsh.json、Rust 源码、可选的 --verify-symbol、--force-native 与 --release-lto 参数。用 macos_sign.py 签名。
# [OUTPUT]: --check-only 在签名验证后退出。默认关闭 Fat LTO（CARGO_PROFILE_RUNNER_LTO=off, CODEGEN_UNITS=16）并启用 Safari 扩展缓存；--release-lto 恢复完整 LTO，--force-native 强制重编 runner 与 Safari 扩展。原生指纹未变且无 --force-native / --verify-symbol 时复用已有 runner 仅重打 JS 包。核对两个目录中最新 runner，编译 CLI 启动器后签名，复验摘要与麦克风权限并启动 Sip。
# [POS]: 默认临时签名。SIP_LOCAL_SIGN_IDENTITY 可沿用已装应用的签名身份。公证与发布由 release.sh 负责。
# [PROTOCOL]: Update this header on change, then check AGENTS.md
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

if [[ "${1:-}" != -h && "${1:-}" != --help ]]; then
  if [[ "${1:-}" != --sip-locked ]]; then
    exec python3 -B scripts/sip_work.py shell "$PWD/scripts/install-local.sh" "$@"
  fi
  shift
  python3 -B scripts/sip_work.py held
fi
CHECK_ONLY=0
FORCE_NATIVE=0
RELEASE_LTO=0
BUILD_DMG=0
VERIFY_SYMBOLS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check-only)
      CHECK_ONLY=1
      shift
      ;;
    --force-native)
      FORCE_NATIVE=1
      shift
      ;;
    --release-lto)
      RELEASE_LTO=1
      shift
      ;;
    --build-dmg)
      BUILD_DMG=1
      shift
      ;;
    --verify-symbol)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "❌ --verify-symbol 缺少符号名参数" >&2
        exit 1
      fi
      VERIFY_SYMBOLS+=("$2")
      shift 2
      ;;
    -h|--help)
      echo "用法: ./scripts/install-local.sh [--check-only] [--force-native] [--release-lto] [--verify-symbol <symbol>]..."
      exit 0
      ;;
    *)
      echo "❌ 未知参数：$1" >&2
      exit 1
      ;;
  esac
done

if [[ "$RELEASE_LTO" == 0 ]]; then
  export CARGO_PROFILE_RUNNER_LTO="off"
  export CARGO_PROFILE_RUNNER_CODEGEN_UNITS="16"
fi
if [[ "$FORCE_NATIVE" == 0 ]]; then
  export SIP_SAFARI_CACHE="1"
fi

source "$ROOT_DIR/scripts/release-macos.sh"
sip_use_macos_rust
sip_check_nsh_version
python3 -B scripts/check-build-cache.py seed
NATIVE_FP="$(python3 -B - <<'PY'
import hashlib, json, os, subprocess
from pathlib import Path

config = json.loads(Path("nsh.json").read_text(encoding="utf-8"))
config.pop("build", None)
native_paths = [
    "ext/sip-native", "ext/subcast-core", "ext/sip-sync-core", "ext/sip-cli", "ext/nsh-platform-macos",
    "nsh.lock", "rust-toolchain.toml", ".cargo",
    "scripts/pack-hackerbooks.py", "scripts/sample-books.json",
]
tree = subprocess.check_output(["git", "ls-tree", "-r", "HEAD", "--", *native_paths])
digest = hashlib.sha256(tree)
# Include uncommitted working-tree diffs & untracked native files so dirty trees never reuse a stale runner
dirty = subprocess.check_output(["git", "status", "--porcelain", "-z", "--", *native_paths])
digest.update(dirty)
for entry in dirty.split(b"\0"):
    if len(entry) > 3:
        rel = entry[3:].decode("utf-8", errors="replace")
        p = Path(rel)
        if p.is_file():
            digest.update(rel.encode("utf-8"))
            digest.update(hashlib.sha256(p.read_bytes()).digest())
digest.update(json.dumps(config, sort_keys=True).encode())
digest.update(os.environ.get("CARGO_PROFILE_RUNNER_LTO", "fat").encode())
digest.update(b":")
digest.update(os.environ.get("CARGO_PROFILE_RUNNER_CODEGEN_UNITS", "1").encode())
digest.update(subprocess.check_output(["rustc", "-vV"]))
digest.update(subprocess.check_output(["nsh", "--version"]))
hb = Path("ext/sip-native/assets/hackerbooks.bin")
if hb.is_file():
    digest.update(hashlib.sha256(hb.read_bytes()).digest())
print(digest.hexdigest())
PY
)"
NATIVE_FP_FILE="$ROOT_DIR/.nsh/.sip-local-native-fp"
EXISTING_RUNNER=0
shopt -s nullglob
for _r in "$ROOT_DIR"/target/runner/nsh-app-*-macos-app "$ROOT_DIR"/.nsh/rust-describe/target/runner/nsh-app-*-macos-app; do
  if [[ -f "$_r" ]]; then
    EXISTING_RUNNER=1
    break
  fi
done
shopt -u nullglob

if [[ "$FORCE_NATIVE" == 0 && ${#VERIFY_SYMBOLS[@]} -eq 0 && "$EXISTING_RUNNER" == 1 && -f "$NATIVE_FP_FILE" && "$(cat "$NATIVE_FP_FILE")" == "$NATIVE_FP" ]]; then
  echo "▶ 原生代码指纹未变，复用现有 runner（可用 --force-native 强制重编）..."
  rm -rf .nsh/out/Sip.app
else
  echo "▶ 清理可能陈旧的本地 runner 缓存与旧产物..."
  rm -f target/runner/nsh-app-*-macos-app
  rm -f .nsh/rust-describe/.built/*macos-app*profile-runner*.json
  rm -rf .nsh/out/Sip.app
fi

echo "▶ 执行 Release 打包（nsh package --target macos）..."
nsh package --target macos

APP_BUNDLE="$ROOT_DIR/.nsh/out/Sip.app"
PACKAGED_BIN="$APP_BUNDLE/Contents/MacOS/Sip"
if [[ ! -x "$PACKAGED_BIN" ]]; then
  echo "❌ 缺少打包产物：$PACKAGED_BIN" >&2
  exit 1
fi

BUILT_RUNNER=""
shopt -s nullglob
# -- NSH 在两个目录间切换。旧目录存在不代表它提供了本次产物。 --
candidate_runners=(
  "$ROOT_DIR"/target/runner/nsh-app-*-macos-app
  "$ROOT_DIR"/.nsh/rust-describe/target/runner/nsh-app-*-macos-app
)
shopt -u nullglob
for runner in ${candidate_runners[@]+"${candidate_runners[@]}"}; do
  if [[ -z "$BUILT_RUNNER" || "$runner" -nt "$BUILT_RUNNER" ]]; then
    BUILT_RUNNER="$runner"
  fi
done

if [[ -z "$BUILT_RUNNER" || ! -f "$BUILT_RUNNER" ]]; then
  echo "❌ 未找到刚编译出的 macOS runner 二进制，无法校验新鲜度" >&2
  exit 1
fi

RUNNER_SHA="$(shasum -a 256 "$BUILT_RUNNER" | awk '{print $1}')"
PACKAGED_SHA="$(shasum -a 256 "$PACKAGED_BIN" | awk '{print $1}')"
if [[ "$RUNNER_SHA" != "$PACKAGED_SHA" ]]; then
  echo "❌ 二进制校验失败：打包产物与最新编译的 runner SHA-256 不一致！" >&2
  echo "   runner  : $RUNNER_SHA ($BUILT_RUNNER)" >&2
  echo "   packaged: $PACKAGED_SHA ($PACKAGED_BIN)" >&2
  exit 1
fi
echo "✓ 打包二进制 SHA-256 与最新 runner 一致：$PACKAGED_SHA"
mkdir -p "$(dirname "$NATIVE_FP_FILE")"
printf '%s\n' "$NATIVE_FP" > "$NATIVE_FP_FILE"

if [[ ${#VERIFY_SYMBOLS[@]} -gt 0 ]]; then
  echo "▶ 校验新增原生符号是否已编入产物..."
  BIN_STRINGS="$(strings "$PACKAGED_BIN")"
  for sym in "${VERIFY_SYMBOLS[@]}"; do
    if ! grep -Fq -- "$sym" <<<"$BIN_STRINGS"; then
      echo "❌ 产物中未找到预期原生符号：$sym" >&2
      exit 1
    fi
    echo "   ✓ 命中：$sym"
  done
fi

echo "▶ 构建 sip-cli 启动器..."
sip_build_cli_launcher "$APP_BUNDLE"
PACKAGED_CLI="$APP_BUNDLE/Contents/MacOS/sip-cli"
if [[ -n "${SIP_M5_KIT:-}" ]]; then
  python3 -B scripts/macos_m5.py "$APP_BUNDLE" "$SIP_M5_KIT" "${SIP_LOCAL_SIGN_IDENTITY:-}"
fi
python3 -B scripts/macos_sign.py sign "$APP_BUNDLE" --identity "${SIP_LOCAL_SIGN_IDENTITY:-}"
SIGNED_SHA="$(shasum -a 256 "$PACKAGED_BIN" | awk '{print $1}')"
CLI_SHA="$(shasum -a 256 "$PACKAGED_CLI" | awk '{print $1}')"

# 正式发版时继续使用已公证的日用版，直到公证归档通过复验。
if [[ "$CHECK_ONLY" == 1 ]]; then
  echo "✓ 本机验包通过，已保留当前安装和 Safari 扩展。"
  exit 0
fi

if [[ -n "${SIP_M5_KIT:-}" ]]; then
  M5_DIR="${SUBCAST_DATA_DIR:-${SIP_DATA_DIR:-$HOME/Library/Application Support/ai.qiaomu.sip}/media-core}/tts-models/m5"
  "$APP_BUNDLE/Contents/Helpers/sip-m5" --install "$M5_DIR"
fi
echo "▶ 本机签名已验证，退出 Sip 并覆盖安装到 /Applications/Sip.app..."
python3 -B scripts/sip_work.py confirm
osascript -e 'quit app "Sip"' 2>/dev/null || true
sleep 1
rm -rf /Applications/Sip.app
ditto "$APP_BUNDLE" /Applications/Sip.app
python3 -B scripts/macos_sign.py verify /Applications/Sip.app

INSTALLED_BIN="/Applications/Sip.app/Contents/MacOS/Sip"
INSTALLED_SHA="$(shasum -a 256 "$INSTALLED_BIN" | awk '{print $1}')"
if [[ "$INSTALLED_SHA" != "$SIGNED_SHA" ]]; then
  echo "❌ 安装校验失败：/Applications/Sip.app 二进制 SHA-256 与打包产物不一致！" >&2
  exit 1
fi
INSTALLED_CLI="/Applications/Sip.app/Contents/MacOS/sip-cli"
INSTALLED_CLI_SHA="$(shasum -a 256 "$INSTALLED_CLI" | awk '{print $1}')"
if [[ "$INSTALLED_CLI_SHA" != "$CLI_SHA" ]]; then
  echo "❌ 安装校验失败：/Applications/Sip.app/Contents/MacOS/sip-cli SHA-256 与构建产物不一致！" >&2
  exit 1
fi

mkdir -p "$HOME/.local/bin"
ln -sf "$INSTALLED_CLI" "$HOME/.local/bin/sip"

/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f /Applications/Sip.app
if [[ "$BUILD_DMG" == 1 || "${SIP_BUILD_DMG:-0}" == "1" ]]; then
  APP_VER="$(python3 -c 'import json; print(json.load(open("nsh.json"))["version"])')"
  HOST_ARCH="$(uname -m)"
  DMG_OUT="$ROOT_DIR/dist/Sip-${APP_VER}-macos13-${HOST_ARCH}.dmg"
  mkdir -p "$ROOT_DIR/dist"
  TMP_DMG_DIR="$(mktemp -d)"
  ditto /Applications/Sip.app "$TMP_DMG_DIR/Sip.app"
  ln -s /Applications "$TMP_DMG_DIR/Applications"
  rm -f "$DMG_OUT"
  hdiutil create -volname "Sip ${APP_VER}" -srcfolder "$TMP_DMG_DIR" -ov -format UDZO "$DMG_OUT" >/dev/null
  rm -rf "$TMP_DMG_DIR"
  echo "✓ 已生成 macOS 13 安装镜像：$DMG_OUT"
fi
open /Applications/Sip.app
echo "✓ 已安装并启动最新 /Applications/Sip.app（SHA-256: ${INSTALLED_SHA}）"
echo "✓ 已安装 sip CLI：$(readlink "$HOME/.local/bin/sip") -> $HOME/.local/bin/sip（SHA-256: ${INSTALLED_CLI_SHA}）"
