# M5 离线朗读

Sip 获授权在公开仓库分发这五个音色预设。音色特征能用于合成相似声音。请勿冒充他人，或把合成语音当作本人的真实发言。

| 音色 | 标识 | 适合内容 |
| --- | --- | --- |
| 向阳乔木 | `joe` | 日常讲述 |
| 明川 | `yun` | 资讯和短文 |
| 怀安 | `night` | 散文和随笔 |
| 知夏 | `yuan` | 故事和对话 |
| 晚宁 | `qing` | 长篇陪读 |

[M5.zip](M5.zip) 内的 `manifest.json` 记录参考文本、帧数和每个文件的 SHA-256。每个音色包含编码序列 `codes.i64le` 和提示向量 `prompt.f32le`。包中没有原始录音、模型权重或运行时。

## 在 Apple Silicon Mac 上使用

按[源码运行指南](../../README.md#从源码运行)准备环境。在与远端主干一致的干净检出中运行以下命令。第二条会替换 `/Applications/Sip.app` 并启动应用。安装前请备份现有应用。

```sh
python3 -B scripts/test-macos-m5.py
SIP_M5_KIT="$PWD/assets/m5" ./scripts/install-local.sh
```

首次安装按需下载 ONNX Runtime 1.24.2 和 M5 模型，逐项校验后复用缓存。打开朗读设置，选择 M5，再选择音色试听。已有朗读偏好保持不变。未设置 `SIP_M5_KIT` 时，本机安装不会编入 M5。

本包对应 `watertang/M5-TTS-50M-ONNX-iOS-Lite` 的 `0718f4d85d0ea81d87400e8c31d091ecaaa67b2e`，输出为 24 kHz 单声道。组件许可见 [M5 声明](../../scripts/M5-NOTICE.txt)。
