#!/usr/bin/env python3
"""
[INPUT]: 官方离线 rdf-files.tar.bz2 和 Sip 精选书目。
[OUTPUT]: 核对每个书号的语种、标题、美国公版标记、EPUB 类型与大小。
[POS]: 维护者换书时离线运行。构建与浏览均不请求原站。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
import argparse
import json
import re
import tarfile
import unicodedata
import xml.etree.ElementTree as ET
from pathlib import Path

PICKS = Path(__file__).resolve().parents[1] / "src/utils/gutenbergPicks.json"
RDF = "{http://www.w3.org/1999/02/22-rdf-syntax-ns#}"
DC = "{http://purl.org/dc/terms/}"
PG = "{http://www.gutenberg.org/2009/pgterms/}"
MAX_BYTES = 35 * 1024 * 1024  # 与 book_discovery.rs 的下载上限一致。


def words(text):
    return set(re.findall(r"\w+", unicodedata.normalize("NFKC", text).casefold()))


def verify(entry, xml):
    book = ET.fromstring(xml).find(PG + "ebook")
    gid = entry["id"]
    if book is None or book.get(RDF + "about") != "ebooks/" + gid:
        return "书号不符"
    if book.findtext(DC + "rights") != "Public domain in the USA.":
        return "缺少美国公版标记"
    languages = [e.text for e in book.findall(DC + "language//" + RDF + "value")]
    if languages != [entry["language"]]:
        return f"语种不符 {languages}"
    # 精选中缩短副标题，核对保留的标题词。
    title = book.findtext(DC + "title", "")
    if not words(entry["title"]) <= words(title):
        return f"请复核原名 {title!r}"
    expected = f"https://www.gutenberg.org/ebooks/{gid}.epub3.images"
    for obj in book.iter(PG + "file"):
        if obj.get(RDF + "about") != expected:
            continue
        if obj.findtext(DC + "format//" + RDF + "value") != "application/epub+zip":
            return "EPUB 类型不符"
        size = int(obj.findtext(DC + "extent", "0"))
        if not 100 < size <= MAX_BYTES:
            return f"EPUB 超出下载范围 {size} 字节"
        if round(size / 1024) != entry["kib"]:
            return f"请更新大小至 {round(size / 1024)} KiB"
        return None
    return "缺少 EPUB 3"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path, help="https://www.gutenberg.org/cache/epub/feeds/rdf-files.tar.bz2")
    args = parser.parse_args()
    rows = json.loads(PICKS.read_text(encoding="utf-8"))
    pending = {r["id"]: r for r in rows}
    if len(rows) != 500 or len(pending) != 500:
        raise SystemExit("书号重复或数量不符")
    problems = []
    with tarfile.open(args.archive, "r|*") as archive:
        for member in archive:
            match = re.search(r"/pg(\d+)\.rdf$", member.name)
            if not match or not member.isfile():
                continue
            item = pending.pop(match[1], None)
            if item is None:
                continue
            message = verify(item, archive.extractfile(member).read())
            if message:
                problems.append(f"{item['id']} {item['title']} — {message}")
    if pending or problems:
        raise SystemExit("\n".join(problems + ["缺少书号 " + key for key in pending]))
    print("500 个书号、标题、语种、美国公版标记及 EPUB 元数据通过核验。")


if __name__ == "__main__":
    main()
