#!/usr/bin/env python3
"""
[INPUT]: Unicode 17.0 Unihan.zip。
[OUTPUT]: 生成简繁拼音表。
[POS]: 发布前离线更新。运行时无需下载 Unicode 数据。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
import hashlib
import json
from pathlib import Path
import sys
import unicodedata
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def han_tables(path):
    if hashlib.sha256(path.read_bytes()).hexdigest() != "f7a48b2b545acfaa77b2d607ae28747404ce02baefee16396c5d2d7a8ef34b5e":
        raise ValueError("需要 Unicode 17.0 Unihan.zip")
    tables = {"kSimplifiedVariant": {}, "kTraditionalVariant": {}, "kMandarin": {}}
    with zipfile.ZipFile(path) as z:
        for filename in ["Unihan_Variants.txt", "Unihan_Readings.txt"]:
            for line in z.read(filename).decode().splitlines():
                if not line.startswith("U+"):
                    continue
                code, field, val = line.split("\t")
                n = int(code[2:], 16)
                if field not in tables or not 0x3400 <= n <= 0x9fff:
                    continue
                if field == "kMandarin":
                    text = unicodedata.normalize("NFD", val.split()[0])
                    dest = "".join(c for c in text if c.isascii() and c.isalpha())
                else:
                    choices = [chr(int(x[2:], 16)) for x in val.split() if int(x[2:], 16) < 65536]
                    # 多个繁体候选含原字时保留原字，避免把徐志摩改成徐誌摩。
                    if field == "kTraditionalVariant" and chr(n) in choices:
                        continue
                    dest = choices[0] if choices and choices[0] != chr(n) else ""
                if dest:
                    tables[field][chr(n)] = dest
    simple, trad, pinyin = tables.values()
    # 同一音节只写一次。运行时按需展开。
    sounds = {}
    for c, sound in pinyin.items():
        sounds[sound] = sounds.get(sound, "") + c
    payload = {"simple": "".join(k+v for k,v in simple.items()),
               "trad": "".join(k+v for k,v in trad.items()), "sounds": sounds}
    (ROOT / "src/utils/bookHan.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2)+"\n")


if __name__ == "__main__":
    han_tables(Path(sys.argv[1]))
