#!/usr/bin/env bash
# [INPUT]: 公开发布的 appimagetool 1.9.1、Type 2 runtime 20251108 及各自的 SHA-256。
# [OUTPUT]: AppImage 封装前补入 NeuTTS 库与许可。 GitHub Actions 的 NSH_APPIMAGETOOL 指向使用固定 runtime 的包装器。
# [POS]: Linux 无发布候选任务在 NSH 打包前执行。
# [PROTOCOL]: Update this header on change, then check AGENTS.md
set -euo pipefail

tools="$(mktemp -d "${RUNNER_TEMP:?}/sip-appimage-tools.XXXXXX")"
cp scripts/neutts.py "$tools/neu-stage.py"
cp scripts/mili_tts.py "$tools/mili_tts.py"
cp ext/subcast-core/src/local_tts_models.json "$tools/local_tts_models.json"
cd "$tools"

# 公共摘要：https://github.com/AppImage/appimagetool/releases/expanded_assets/1.9.1
curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --max-time 120 \
  'https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-x86_64.AppImage' \
  -o appimagetool.AppImage
# 公共摘要：https://github.com/AppImage/type2-runtime/releases/expanded_assets/20251108
curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --max-time 120 \
  'https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64' \
  -o runtime-x86_64
sha256sum -c - <<'SUMS'
ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0  appimagetool.AppImage
2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d  runtime-x86_64
SUMS

# 1.9.1 接受 --runtime-file。NSH 只传自身的参数，用包装器固定 runtime。
cat > appimagetool <<'WRAPPER'
#!/bin/sh
set -eu
tool_dir="$(dirname "$0")"
for arg in "$@"; do
  if [ -d "$arg" ]; then
    python3 -B "$tool_dir/neu-stage.py" --inject "$arg"
    python3 -B "$tool_dir/mili_tts.py" --manifest "$tool_dir/local_tts_models.json" --inject "$arg"
    break
  fi
done
exec "$tool_dir/appimagetool.AppImage" --appimage-extract-and-run \
  --runtime-file "$tool_dir/runtime-x86_64" "$@"
WRAPPER
chmod 755 appimagetool appimagetool.AppImage
printf 'NSH_APPIMAGETOOL=%s/appimagetool\n' "$tools" >> "${GITHUB_ENV:?}"
