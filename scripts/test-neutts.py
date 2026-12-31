# [INPUT]: 临时目录、模拟运行库和合成归档。
# [OUTPUT]: 核对运行库位置和错误数据包拒绝路径。
# [POS]: 离线测试装配规则。无需设备、凭据或真实签名。
# [PROTOCOL]: Update this header on change, then check AGENTS.md
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import zipfile
import neutts

import io
import os
import tarfile


def wheel(target):
    f = io.BytesIO()
    with zipfile.ZipFile(f, "w") as z:
        z.writestr("neutts/libneutts.so", b"linux")
        z.writestr("neutts/neutts.dll", b"windows")
        z.writestr("dist/licenses/LICENSE", b"license")
    return zipfile.ZipFile(f)


class Staging(unittest.TestCase):
    @patch.object(neutts, "wheel", wheel)
    @patch.dict(os.environ, {"SIP_NEUTTS_PACK": ""})
    def test_desktop(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            zip_path = base/"app.zip"
            with zipfile.ZipFile(zip_path, "w") as z:
                z.writestr("Sip/Sip.exe", b"fixture")
            neutts.inject(zip_path)
            with zipfile.ZipFile(zip_path) as z:
                self.assertEqual(z.read("Sip/neutts.dll"), b"windows")
                self.assertEqual(z.read("Sip/NeuTTS/LICENSE"), b"license")
                self.assertNotIn("Sip/"+neutts.PACK, z.namelist())
            tar = base/"app.tar.gz"
            with tarfile.open(tar, "w:gz") as z:
                entry = tarfile.TarInfo("Sip/Sip")
                entry.mode = 0o755
                z.addfile(entry)
            neutts.inject(tar)
            with tarfile.open(tar) as z:
                self.assertEqual(z.extractfile("Sip/libneutts.so").read(), b"linux")
                self.assertTrue(z.getmember("Sip/Sip").mode & 0o111)

    def test_invalid_pack(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp)/neutts.PACK
            p.write_bytes(b"bad")
            with self.assertRaises(ValueError):
                neutts.checked(p, neutts.PACK_SHA)


if __name__ == "__main__":
    unittest.main()
