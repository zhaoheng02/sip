# Linux 运行依赖、视频硬解与稳定性指南

> 本文档总结在 Linux（Wayland + Arch Linux / Ubuntu）上运行 Sip x64 预览版的实测经验、音视频解码依赖、老旧核显硬件解码调优、已知 `SIGSEGV` 规避方案，以及首播排查步骤。
>
> **实测验证环境**：Arch Linux (`x86_64`, Wayland / Hyprland, 2880×1800 @ 2x HiDPI)、Intel HD Graphics 4000 (Ivy Bridge, `i965` VA-API)、Mesa `26.3.1`、GTK `4.24.2`、WebKitGTK `2.54.3`、GStreamer `1.28.9`、Sip `v0.5.8` (`NSH 0.11.1`)。

---

## 1. 运行时依赖（含音视频解码器）

Sip 在 Linux 端通过 **GTK 4 + WebKitGTK 6.0 + GStreamer (`libgstplay-1.0`)** 渲染界面与播放音视频。仅安装 `gtk4` 与 `webkitgtk-6.0` 可以启动主界面，但播放 YouTube / MP4 / HLS 时 GStreamer 会因缺少解码器报错（`Missing decoder: H.264 / MPEG-4 AAC`、`Missing element: application/x-hls`），界面表现为持续停在「正在解析高清视频流…」。

请按发行版补齐完整 GStreamer 插件：

### Ubuntu / Debian

```sh
sudo apt update
sudo apt install -y \
  libgtk-4-1 libwebkitgtk-6.0-4 \
  gstreamer1.0-libav \
  gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
  gstreamer1.0-plugins-bad gstreamer1.0-plugins-ugly \
  gstreamer1.0-vaapi
```

### Arch Linux

```sh
sudo pacman -S --needed \
  gtk4 webkitgtk-6.0 \
  gst-libav \
  gst-plugins-base gst-plugins-good \
  gst-plugins-bad gst-plugins-ugly \
  gst-plugin-va
```

### Fedora

```sh
sudo dnf install -y \
  gtk4 webkitgtk6.0 \
  gstreamer1-plugins-base gstreamer1-plugins-good \
  gstreamer1-plugins-bad-free gstreamer1-plugins-ugly-free \
  gstreamer1-libav gstreamer1-vaapi
```

验证关键元件已就绪：

```sh
for el in playbin3 hlsdemux2 qtdemux avdec_h264 avdec_aac avdec_vp9 opusdec; do
  printf "%-12s: " "$el"
  gst-inspect-1.0 "$el" >/dev/null 2>&1 && echo "OK" || echo "MISSING"
done
```

---

## 2. 老旧核显（Intel Ivy Bridge / Haswell 等）视频硬解与零拷贝调优

### 现象与根因

1. **YouTube 默认推送高码率 VP9 软解**：在高分屏上，WebKitGTK 内的 YouTube 嵌入播放器默认优先选择 WebM/VP9（1080p / 1440p / 4K），`WebKitWebProcess` 会加载 `libgstvpx.so` / `libvpx.so` 纯 CPU 解码；而 Intel HD 4000（`i965`）等老核显硬件仅支持 **H.264 (`VAProfileH264*`)**，不支持 VP9 / AV1。
2. **`GSK_RENDERER=cairo` 叠加 DMA-BUF 会触发 CPU 拷帧**：当 WebKitGTK 启用 DMA-BUF 硬解输出而 GTK 4 主进程停留在 `GSK_RENDERER=cairo` 时，GTK 4 必须将每帧视频纹理从显存拷回 CPU 内存再软绘，导致 `Sip` 主线程单核打满（~99.9%）、掉帧与升温。

### 优化方案

安装 VA-API 插件（Arch 为 `gst-plugin-va`）后，通过环境变量：

1. 指定驱动：`LIBVA_DRIVER_NAME=i965`（Ivy Bridge / Haswell 用 `i965`；Broadwell 及更新 Intel 核显请改用 `iHD` 或留空自动探测）。
2. 利用 GStreamer `GST_PLUGIN_FEATURE_RANK` 屏蔽全部 VP9 / AV1 解码元件（包含高优先级的 `vp9alphadecodebin` 与 `aom` `av1dec`）并提升 `vah264dec` 优先级，让 WebKitGTK 自动向 YouTube 协商 **H.264（封顶 1080p）+ VA-API 硬解**。
3. 使用 **`GSK_RENDERER=gl` + `GDK_DISABLE=vulkan`** 走全链路 GPU 零拷贝合成（`VA-API → DMA-BUF → GTK 4 GL`），同时阻断不完整的老旧 Vulkan 驱动探测。

### 实测前后对比（全屏 2880×1800 YouTube 播放，Intel HD 4000）

| 观测阶段 | 关键配置 | `Sip` CPU | `WebKitWebProcess` CPU | 合成器 (Hyprland) CPU | 三进程合计 / 整机空闲 | 解码与管线实测 |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **优化前（VP9 软解）** | 默认 GStreamer + `WEBKIT_DISABLE_DMABUF_RENDERER=1` | `8.5%` | `42.5%`（主线程峰值 `96.9%`） | `4.3%` | 掉帧、明显卡顿，`+72°C` | `libgstvpx.so` / `libvpx.so` 纯 CPU 软解 VP9 |
| **中间态（硬解 + Cairo 拷帧）** | `vah264dec` + DMA-BUF + `GSK_RENDERER=cairo` | **`99.9%`** | `18.0%` | `27.5%` | `145.4%` / `71.3% id`，`+80°C` | 已切换 `i965` 硬解，但 Cairo 逐帧回读 DMA-BUF 顶满单核 |
| **优化后（全链路 GPU 零拷贝）** | `vah264dec` + DMA-BUF + `GSK_RENDERER=gl` + `GDK_DISABLE=vulkan` + `Malloc=1` | **`9.9%–15.5%`** | **`35.5%`** | **`5.0%–6.5%`** | **`57.5%` / `78.6% id`**（整机用户态 `10.4%`） | `i965_drv_video.so` + `libgstva.so` + 6 个 `/dev/dri/renderD128` 句柄，`libgstvpx.so` 与软件缩放拷贝均不再加载 |

---

## 3. 已知 Linux 崩溃规避（Wayland / Mesa / WebKitGTK 2.54）

以下规避参数均来自 `coredumpctl` + `gdb` 实测分析：

- **`Malloc=1`（推荐）**：WebKitGTK `2.54.x` 的 `libjavascriptcoregtk-6.0.so.1` 中，`bmalloc` / `libpas` 后台内存回收线程（scavenger）在部分 Linux 环境下可能触发 `SIGSEGV (SEGV_MAPERR)`。设置 `Malloc=1` 会触发内置的 `pas_system_heap_should_supplant_bmalloc`，平滑回退到系统 glibc `malloc`（无需关闭 WebKit `bwrap` 沙盒）。
- **`GDK_DISABLE=vulkan`（老旧 Intel 核显推荐）**：避免 GTK 4 / Mesa 探测不完整的 `libvulkan_intel_hasvk.so` 驱动路径。
- **`INTEL_DEBUG=norbc` + `bo_reuse=0`（Intel Gen7/7.5 `crocus` 核显推荐）**：规避 Mesa `26.2.x`–`26.3.x` `crocus` 驱动在 Ivy Bridge / Haswell 上的上游 Bug（[`mesa#17211`](https://gitlab.freedesktop.org/mesa/mesa/-/work_items/17211)）。GTK 4 OpenGL 渲染器调用 `glTexImage2D(..., NULL)` 分配小纹理（如 `24×24` 图标/字形纹理）时，`crocus` 默认附加 4 KB `CCS_D` 辅助表面，并在 `crocus_resource_init_aux_buf()` 中向 BO 缓存复用的 `bo->map_cpu + aux.offset` 执行 `memset`；若复用的缓存 BO 上 `bo->map_cpu` 映射已失效，会触发 `SIGSEGV (SEGV_MAPERR)`。
  - `INTEL_DEBUG=norbc`（`DEBUG_NO_CCS`）在 `isl_surf_supports_ccs()` 入口关闭单采样彩色纹理的 `CCS_D` 辅助表面，完全绕开 `crocus_resource_init_aux_buf()`（`24×24` 纹理分配从 `8192 B` 降回 `4096 B`）。
  - `bo_reuse=0`（Mesa `crocus` driconf 选项）关闭 BO 缓存复用，避免任何路径读到失效的缓存 `bo->map_cpu`。
  - 两项均完整保留 `GSK_RENDERER=gl` 与 `i965` VA-API 零拷贝硬解；在 Intel HD 4000 实机 `500` 轮 `24×24` `glTexImage2D` 分配+渲染+释放基准中，耗时反而从 `138.1 ms`（`0.276 ms/次`）降至 `75.2 ms`（`0.150 ms/次`，快约 1.8×）。
- **`GSK_RENDERER=cairo`（纯阅读 / 驱动异常兜底）**：若加上上述参数后 `GSK_RENDERER=gl` 仍在特定环境下触发驱动崩溃，可临时回退 `GSK_RENDERER=cairo`（若以图文/电子书阅读为主，建议同时加上 `WEBKIT_DISABLE_DMABUF_RENDERER=1` 避免视频回读开销）。

---

## 4. 老款 Intel 核显的可选启动脚本与桌面入口

仅在确认使用 i965 且 H.264 硬解可用后试用以下示例。它会禁用部分 VP9、AV1 解码器。其他设备先直接启动 Sip。如有异常，绕过脚本运行原程序。

将环境参数放在独立的本机启动脚本中，后续手动升级 `Sip` 目录时无需重复修改：

`~/.local/bin/sip-app`（`chmod +x`）：

```sh
#!/usr/bin/env bash
set -euo pipefail

# 确保从桌面启动器打开时也能探测到本机 CLI Agent（codex / claude / agy 等）
export PATH="$HOME/.local/bin:$PATH"

# 全链路 GPU 零拷贝（同时屏蔽老旧 Intel 核显不完整的 Vulkan ICD）
export GSK_RENDERER="${GSK_RENDERER:-gl}"
export GDK_DISABLE="${GDK_DISABLE:-vulkan}"

# 规避 Intel Gen7/7.5 Mesa crocus 驱动 crocus_resource_init_aux_buf() SIGSEGV（mesa#17211）
export INTEL_DEBUG="${INTEL_DEBUG:-norbc}"
export bo_reuse="${bo_reuse:-0}"

# 规避 WebKitGTK 2.54 bmalloc/libpas scavenger 线程 SIGSEGV
export Malloc="${Malloc:-1}"

# Intel Ivy Bridge/Haswell 老核显强制走 H.264 VA-API 硬解（新核显可按需移除 VP9/AV1 屏蔽或改用 iHD）
export LIBVA_DRIVER_NAME="${LIBVA_DRIVER_NAME:-i965}"
export GST_PLUGIN_FEATURE_RANK="${GST_PLUGIN_FEATURE_RANK:-vah264dec:300,vp9dec:NONE,avdec_vp9:NONE,vp9alphadecodebin:NONE,av1dec:NONE,avdec_av1:NONE,dav1ddec:NONE}"

cd "$HOME/.local/opt/sip/Sip"
exec ./Sip "$@"
```

`~/.local/share/applications/ai.qiaomu.sip.desktop`：

```ini
[Desktop Entry]
Type=Application
Name=Sip 细品
GenericName=AI Reader & Podcast Companion
Exec=/home/<user>/.local/bin/sip-app %U
Icon=/home/<user>/.local/opt/sip/Sip/ai.qiaomu.sip.png
StartupWMClass=ai.qiaomu.sip
Terminal=false
Categories=Office;Education;Network;Utility;
```

---

## 5. 首播排查

1. 在诊断页检查 H.264、AAC 和 HLS。缺少 `gst-inspect-1.0` 时，文件检查只能确认插件文件存在。请用实际播放验证解码。
2. 首次播放 YouTube 视频时，Sip 优先尝试近 180 天发布的系统 `yt-dlp`。首次安装 JavaScript 运行时仍需等待下载。受管版下载在后台继续。
3. 多音轨 HLS 会优先选择原声。过滤后若没有视频变体，Sip 保留原清单。

---

## English Summary

- **Required GStreamer codecs on Linux**: Installing only GTK 4 and WebKitGTK 6.0 allows Sip to launch, but YouTube/HLS/MP4 playback fails to preroll (`Missing decoder: H.264 / MPEG-4 AAC`). Install `gst-libav`, `gst-plugins-base`, `gst-plugins-good`, `gst-plugins-bad`, and `gst-plugins-ugly` (plus `gst-plugin-va` / `gstreamer1.0-vaapi` for hardware decode).
- **Zero-copy H.264 VA-API on legacy Intel GPUs (Ivy Bridge / HD 4000)**: Setting `LIBVA_DRIVER_NAME=i965`, `GST_PLUGIN_FEATURE_RANK="vah264dec:300,vp9dec:NONE,avdec_vp9:NONE,vp9alphadecodebin:NONE,av1dec:NONE,avdec_av1:NONE,dav1ddec:NONE"`, `GSK_RENDERER=gl`, and `GDK_DISABLE=vulkan` shifts YouTube playback from CPU VP9 software decoding to zero-copy H.264 VA-API (`Sip` CPU `99.9% → 9.9–15.5%`, compositor `27.5% → 5.0–6.5%`, total 3-process CPU `145.4% → 57.5%`, host `78.6%` idle at 2880×1800 fullscreen).
- **WebKitGTK 2.54 stability**: Setting `Malloc=1` bypasses `libpas`/`bmalloc` scavenger thread `SIGSEGV` crashes in `libjavascriptcoregtk-6.0.so.1` while keeping the `bwrap` sandbox intact.
- **Mesa `crocus` stability on Intel Gen7/7.5 GPUs ([`mesa#17211`](https://gitlab.freedesktop.org/mesa/mesa/-/work_items/17211))**: Setting `INTEL_DEBUG=norbc` (`DEBUG_NO_CCS`) and `bo_reuse=0` eliminates `SIGSEGV` crashes in `crocus_resource_init_aux_buf()` during GTK 4 `glTexImage2D` without giving up `GSK_RENDERER=gl` or zero-copy VA-API (and reduces 500× `24×24` texture alloc+render+free time on Intel HD 4000 from `138.1 ms` to `75.2 ms`).
