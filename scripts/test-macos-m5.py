#!/usr/bin/env python3
# [INPUT]: assets/m5/M5.zip 与 macos_m5.generate。
# [OUTPUT]: 核对公开包内容、帧格式和嵌入顺序。拒绝改动过的包。
# [POS]: 在临时目录测试编译输入。无需联网、签名或本机模型。
# [PROTOCOL]: Update this header on change, then check AGENTS.md
import base64
import hashlib
import json
import math
from pathlib import Path
import re
import struct
import tempfile
import unittest
import zipfile

import macos_m5

KIT = Path(__file__).resolve().parents[1] / "assets/m5"
IDS = ["joe", "yun", "night", "yuan", "qing"]


class VoicePackTest(unittest.TestCase):
    def test_public_pack(self):
        with zipfile.ZipFile(KIT / "M5.zip") as pack:
            manifest = json.loads(pack.read("manifest.json"))
            self.assertEqual(manifest["model"], "watertang/M5-TTS-50M-ONNX-iOS-Lite")
            self.assertEqual(manifest["revision"], "0718f4d85d0ea81d87400e8c31d091ecaaa67b2e")
            self.assertEqual(manifest["sampleRate"], 24000)
            self.assertEqual([v["id"] for v in manifest["voices"]], IDS)
            members = ["manifest.json"]
            for voice in manifest["voices"]:
                self.assertTrue(0 < len(voice["referenceTranscript"].encode()) <= 800)
                self.assertTrue(1 <= voice["frames"] <= 150)
                for name, stride in (("codes.i64le", 128), ("prompt.f32le", 2048)):
                    path = voice["id"] + "/" + name
                    members.append(path)
                    data = pack.read(path)
                    self.assertEqual(len(data), voice["frames"] * stride)
                    self.assertEqual(hashlib.sha256(data).hexdigest(), voice["files"][name])
                    if name == "prompt.f32le":
                        self.assertTrue(all(math.isfinite(x) for x, in struct.iter_unpack("<f", data)))
            self.assertCountEqual(pack.namelist(), members)

    def test_compiled_presets(self):
        with tempfile.TemporaryDirectory() as tmp, zipfile.ZipFile(KIT / "M5.zip") as pack:
            macos_m5.generate(KIT, Path(tmp))
            source = (Path(tmp) / "M5Kit/Voices.inc").read_text()
            rows = re.findall(r'@"(\w+)": @\[(.+?)\]', source)
            self.assertEqual([key for key, _ in rows], IDS)
            for (key, row), v in zip(rows, json.loads(pack.read("manifest.json"))["voices"]):
                fields = [base64.b64decode(s, validate=True) for s in re.findall(r'@"([^"]+)"', row)]
                self.assertEqual(fields, [v["referenceTranscript"].encode(),
                                          pack.read(key + "/codes.i64le"),
                                          pack.read(key + "/prompt.f32le")])

    def test_modified_pack_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            (work / "M5.zip").write_bytes((KIT / "M5.zip").read_bytes() + b"x")
            with self.assertRaisesRegex(ValueError, "音色包校验失败"):
                macos_m5.generate(work, work)
            self.assertFalse((work / "M5Kit").exists())


if __name__ == "__main__":
    unittest.main()
