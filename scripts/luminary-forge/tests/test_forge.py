#!/usr/bin/env python3
"""Unit tests for scripts/luminary-forge/forge.py."""

from __future__ import annotations

import copy
import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

FORGE_DIR = Path(__file__).resolve().parent.parent
if str(FORGE_DIR) not in sys.path:
    sys.path.insert(0, str(FORGE_DIR))

import forge  # noqa: E402


def make_valid_person() -> dict:
    return {
        "qid": "Q16397",
        "id": "bruce-lee",
        "slug": "bruce-lee",
        "origin": "official",
        "name": "李小龙",
        "nameEn": "Bruce Lee",
        "aliases": ["Bruce Lee", "李振藩"],
        "tagline": "截拳道创立者 · 武术哲学家",
        "domain": "builders-thinkers",
        "status": "classic",
        "avatarUrl": "https://commons.wikimedia.org/wiki/Special:FilePath/Bruce_Lee_1973_(cropped).jpg?width=640",
        "bio": "生于旧金山、成长于香港，创立截拳道并主演多部动作电影。",
        "signatureQuote": "像水一样。",
        "themes": ["截拳道"],
        "timeline": [
            {"year": "1940", "event": "出生于旧金山"},
            {"year": "1954", "event": "在香港学习咏春"},
            {"year": "1959", "event": "赴美西雅图求学"},
            {"year": "1964", "event": "在奥克兰切磋后反思体系"},
            {"year": "1966", "event": "出演《青蜂侠》加藤"},
            {"year": "1973", "event": "完成《龙争虎斗》"},
        ],
        "officialSources": [
            {"label": "English Wikipedia", "platform": "wikipedia", "url": "https://en.wikipedia.org/wiki/Bruce_Lee"},
            {"label": "Official Site", "platform": "website", "url": "https://brucelee.com/"},
        ],
        "dossier": {
            "metrics": [
                {"label": "生卒年份", "value": "1940–1973"},
                {"label": "成年主演长片", "value": "5 部"},
                {"label": "青蜂侠集数", "value": "26 集"},
                {"label": "预算", "value": "约 85 万美元"},
            ],
            "summary": [
                "第一段事实综述，说明跨文化背景与训练方法。",
                "第二段事实综述，说明好莱坞限制与后期作品断层。",
            ],
            "mentalModels": [
                {"title": "像水一样", "desc": "按环境约束调整形态。"},
                {"title": "吸收有用", "desc": "跨学科借用后做减法。"},
                {"title": "无形式", "desc": "避免把模板当终点。"},
                {"title": "自我认识", "desc": "在与他人的交锋中校准自己。"},
            ],
            "mermaidTitle": "演进路径",
            "mermaidCode": 'flowchart LR\n  A["咏春 (1954)"] --> B(["截拳道 (1967)"]) --> C["全球影像 (1973)"]',
            "sourceUrl": "https://en.wikipedia.org/wiki/Bruce_Lee",
            "aiGenerated": False,
            "updatedAt": 1767205800,
            "featureLead": "在被包装为图腾之前，他首先是一个不断推翻旧习惯的训练者。",
            "featureReadTime": "10 分钟阅读",
            "featureChapters": [
                {
                    "heading": "一、早年",
                    "paragraphs": ["香港成长经历与童星片场。"],
                    "imageUrl": "https://upload.wikimedia.org/wikipedia/commons/7/72/Bruce_Lee_1940s.jpg",
                    "imageCaption": "幼年影像（Public Domain）",
                },
                {
                    "heading": "二、转折",
                    "paragraphs": ["赴美求学与教学经验。"],
                },
                {
                    "heading": "三、突破",
                    "paragraphs": ["重返香港并拍出合拍片。"],
                    "imageUrl": "https://upload.wikimedia.org/wikipedia/commons/c/ca/Bruce_Lee_1973.jpg",
                    "imageCaption": "1973 年宣传照（Public Domain）",
                },
                {
                    "heading": "四、局限",
                    "paragraphs": ["伤病、合同博弈与未完项目。"],
                },
            ],
        },
        "books": [
            {
                "title": "Tao of Jeet Kune Do",
                "author": "Bruce Lee",
                "year": 1975,
                "relation": "authored",
                "blurb": "养伤手稿整理而成的武术笔记。",
            }
        ],
        "items": [
            {
                "id": "bruce-interview",
                "tab": "firsthand",
                "mediaType": "video",
                "platform": "youtube",
                "title": "Pierre Berton Show 1971",
                "url": "https://www.youtube.com/watch?v=ER5Z_MyUkJQ",
                "featured": True,
            }
        ],
    }


class TestUrlNormalization(unittest.TestCase):
    def test_strips_tracking_params_and_trailing_slash(self) -> None:
        raw = "https://example.com/articles/bruce-lee/?utm_source=x&fbclid=abc&gclid=123&page=2&a=1"
        self.assertEqual(forge.normalize_url(raw), "https://example.com/articles/bruce-lee?a=1&page=2")

    def test_normalizes_youtube_variants(self) -> None:
        self.assertEqual(
            forge.normalize_url("https://youtu.be/ER5Z_MyUkJQ?si=xyz&t=12"),
            "https://www.youtube.com/watch?v=ER5Z_MyUkJQ",
        )
        self.assertEqual(
            forge.normalize_url("http://m.youtube.com/watch?feature=share&v=bsavc5l9QR4"),
            "https://www.youtube.com/watch?v=bsavc5l9QR4",
        )
        self.assertEqual(
            forge.normalize_url("https://www.youtube.com/shorts/nNb48zRyOvM?utm_medium=web"),
            "https://www.youtube.com/watch?v=nNb48zRyOvM",
        )

    def test_normalizes_mobile_wikipedia_and_wikidata(self) -> None:
        self.assertEqual(
            forge.normalize_url("http://en.m.wikipedia.org/wiki/Bruce_Lee/"),
            "https://en.wikipedia.org/wiki/Bruce_Lee",
        )
        self.assertEqual(
            forge.normalize_url("https://zh.m.wikipedia.org/wiki/%E6%9D%8E%E5%B0%8F%E9%BE%99"),
            "https://zh.wikipedia.org/wiki/%E6%9D%8E%E5%B0%8F%E9%BE%99",
        )
        self.assertEqual(
            forge.normalize_url("http://m.wikidata.org/wiki/Q16397"),
            "https://www.wikidata.org/wiki/Q16397",
        )


class TestDeduplication(unittest.TestCase):
    def test_merges_provenance_on_identical_content(self) -> None:
        raw = [
            {
                "kind": "web",
                "engine": "wikidata",
                "title": "Fact A",
                "url": "https://example.com/a/?utm_source=1",
                "content": "Bruce Lee founded Jeet Kune Do.",
            },
            {
                "kind": "web",
                "engine": "wikipedia",
                "title": "Fact A copy",
                "url": "https://example.com/a-mirror",
                "content": "Bruce Lee   founded\nJeet Kune Do.",
            },
            {
                "kind": "web",
                "engine": "deepseek",
                "title": "Fact B",
                "url": "https://example.com/b",
                "content": "Unique second evidence item.",
            },
        ]
        deduped = forge.dedupe_evidence(raw)
        self.assertEqual(len(deduped), 2)
        self.assertEqual(deduped[0]["id"], "E1")
        self.assertEqual(deduped[1]["id"], "E2")
        self.assertEqual(deduped[0]["sources"], ["wikidata", "wikipedia"])
        self.assertEqual(deduped[0]["url"], "https://example.com/a")
        self.assertIn("https://example.com/a-mirror", deduped[0]["alternateUrls"])


class TestValidation(unittest.TestCase):
    def test_valid_person_passes(self) -> None:
        person = make_valid_person()
        self.assertEqual(forge.validate_person(person), [])

    def test_rejects_all_ai_cliches(self) -> None:
        cliches = [
            "这是他的传奇一生。",
            "这是一次颠覆性的创新。",
            "产生了深刻影响。",
            "为创作者赋能。",
            "他不仅是武术家，更是文化符号。",
            "这一点毋庸置疑。",
            "取得了史无前例的成绩。",
        ]
        for sentence in cliches:
            person = make_valid_person()
            person["dossier"]["summary"][0] = sentence
            errors = forge.validate_person(person)
            self.assertTrue(
                any("AI cliché" in err for err in errors),
                f"Expected AI cliché error for: {sentence}, got: {errors}",
            )

    def test_mermaid_validation(self) -> None:
        self.assertEqual(
            forge.validate_mermaid('flowchart LR\n  A["早年 (1940)"] --> B["晚年 (1973)"]'),
            [],
        )
        self.assertEqual(
            forge.validate_mermaid('flowchart TD\n  S(["起点"]) --> E{"终点"}'),
            [],
        )
        self.assertTrue(
            any("flowchart" in e for e in forge.validate_mermaid('graph LR\n  A["x"] --> B["y"]'))
        )
        self.assertTrue(
            any("HTML" in e for e in forge.validate_mermaid('flowchart LR\n  A["x<br>y"] --> B["z"]'))
        )
        self.assertTrue(
            any("double-quoted" in e for e in forge.validate_mermaid('flowchart LR\n  A[未加引号] --> B["ok"]'))
        )

    def test_evidence_url_whitelist(self) -> None:
        person = make_valid_person()
        evidence = {
            "evidence": [
                {"url": "https://brucelee.com"},
                {"url": "https://youtu.be/ER5Z_MyUkJQ?si=tracking"},
            ]
        }
        # Wikipedia/Wikimedia URLs pass via baseline domains; brucelee.com & youtu.be match after normalization.
        self.assertEqual(forge.validate_person(person, evidence_doc=evidence), [])

        person_bad = copy.deepcopy(person)
        person_bad["items"].append(
            {
                "id": "fabricated",
                "tab": "observer",
                "mediaType": "article",
                "platform": "web",
                "title": "Fabricated URL",
                "url": "https://not-in-evidence.example.org/fake-article",
            }
        )
        errors = forge.validate_person(person_bad, evidence_doc=evidence)
        self.assertTrue(any("not in evidence whitelist" in e for e in errors))

    def test_requires_two_illustrated_chapters(self) -> None:
        person = make_valid_person()
        person["dossier"]["featureChapters"][2].pop("imageUrl")
        errors = forge.validate_person(person)
        self.assertTrue(any("illustrated chapters" in e for e in errors))


class TestBuildDist(unittest.TestCase):
    def test_build_dist_emits_expected_artifacts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            catalog_path = root / "catalog.json"
            qids_path = root / "official-qids.json"
            extra_dir = root / "people"
            out_dir = root / "dist"
            extra_dir.mkdir()

            base_person = make_valid_person()
            base_person["qid"] = None
            base_person.pop("qid")
            base_person["id"] = "steve-jobs"
            base_person["slug"] = "steve-jobs"
            base_person["name"] = "史蒂夫·乔布斯"
            base_person["nameEn"] = "Steve Jobs"
            base_person["officialSources"] = [
                {"label": "Wikipedia", "platform": "wikipedia", "url": "https://en.wikipedia.org/wiki/Steve_Jobs"}
            ]
            catalog_path.write_text(
                json.dumps(
                    {
                        "version": "2027.01.01-test",
                        "updatedAt": "2027-01-01T00:00:00Z",
                        "people": [base_person],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            qids_path.write_text(
                json.dumps({"mappings": {"steve-jobs": {"qid": "Q19837"}}}),
                encoding="utf-8",
            )

            bruce = make_valid_person()
            (extra_dir / "Q16397.json").write_text(json.dumps(bruce, ensure_ascii=False), encoding="utf-8")

            index_doc = forge.build_dist(catalog_path, extra_dir, out_dir, official_qids_path=qids_path)
            self.assertEqual(index_doc["count"], 2)

            index_disk = json.loads((out_dir / "index.json").read_text(encoding="utf-8"))
            self.assertEqual([p["qid"] for p in index_disk["people"]], ["Q19837", "Q16397"])
            self.assertEqual(index_disk["people"][1]["firsthandCount"], 1)
            self.assertEqual(index_disk["people"][1]["featuredCount"], 1)

            bruce_disk = json.loads((out_dir / "people" / "Q16397.json").read_text(encoding="utf-8"))
            dossier_sha = bruce_disk["dossierObjectSha256"]
            obj_path = out_dir / "objects" / f"{dossier_sha}.json"
            self.assertTrue(obj_path.exists())
            raw_obj = obj_path.read_text(encoding="utf-8").strip()
            self.assertEqual(hashlib.sha256(raw_obj.encode("utf-8")).hexdigest(), dossier_sha)

            catalog_disk = json.loads((out_dir / "catalog.json").read_text(encoding="utf-8"))
            self.assertEqual(len(catalog_disk["people"]), 2)
            self.assertNotIn("contentSha256", catalog_disk["people"][0])
            self.assertEqual(catalog_disk["people"][0]["qid"], "Q19837")

    def test_build_dist_fails_on_missing_official_qid(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            catalog_path = root / "catalog.json"
            qids_path = root / "official-qids.json"
            out_dir = root / "dist"
            p = make_valid_person()
            p.pop("qid")
            p["id"] = "unknown-person"
            catalog_path.write_text(json.dumps({"version": "v4", "people": [p]}), encoding="utf-8")
            qids_path.write_text(json.dumps({"mappings": {}}), encoding="utf-8")
            with self.assertRaises(ValueError):
                forge.build_dist(catalog_path, None, out_dir, official_qids_path=qids_path)

    def test_detect_image_ext_magic_bytes(self) -> None:
        self.assertEqual(forge.detect_image_ext(b"\xff\xd8\xff\xe0dummy"), ".jpg")
        self.assertEqual(forge.detect_image_ext(b"\x89PNG\r\n\x1a\ndummy"), ".png")
        self.assertEqual(forge.detect_image_ext(b"GIF89adummy"), ".gif")
        self.assertEqual(forge.detect_image_ext(b"RIFF\x12\x34\x56\x78WEBPVP8 "), ".webp")
        self.assertIsNone(forge.detect_image_ext(b""))
        self.assertIsNone(forge.detect_image_ext(b"<html><body>error</body></html>"))

    def test_build_dist_mirror_assets_rewrites_urls_and_hashes(self) -> None:
        fake_jpeg = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01"
        fake_png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"
        fake_webp = b"RIFF\x0c\x00\x00\x00WEBPVP8 "
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            catalog_path = root / "catalog.json"
            qids_path = root / "official-qids.json"
            avatars_dir = root / "avatars"
            out_dir = root / "dist"
            avatars_dir.mkdir()

            (avatars_dir / "zhang-yiming.jpg").write_bytes(fake_jpeg)
            (avatars_dir / "bad-avatar.jpg").write_bytes(b"not an image")

            person = make_valid_person()
            person["id"] = "zhang-yiming"
            person["slug"] = "zhang-yiming"
            person["qid"] = "Q63306804"
            person["name"] = "张一鸣"
            person["nameEn"] = "Zhang Yiming"
            person["avatarUrl"] = "luminary-avatar://zhang-yiming.jpg"
            person["dossier"]["featureChapters"][0]["imageUrl"] = "https://example.org/ch0.png"
            person["dossier"]["featureChapters"][2]["imageUrl"] = "https://example.org/ch2.webp"
            person["dossier"]["featureChapters"][3]["imageUrl"] = "https://example.org/missing.jpg"

            catalog_path.write_text(
                json.dumps(
                    {
                        "version": "2027.01.01-mirror",
                        "updatedAt": "2027-01-01T00:00:00Z",
                        "people": [person],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            qids_path.write_text(
                json.dumps({"mappings": {"zhang-yiming": {"qid": "Q63306804"}}}),
                encoding="utf-8",
            )

            def fake_download(url: str, timeout: int = 25, max_retries: int = 1, retry_delay: float = 1.5):
                if url == "https://example.org/ch0.png":
                    return fake_png, "image/png"
                if url == "https://example.org/ch2.webp":
                    return fake_webp, "image/webp"
                raise RuntimeError("404 Not Found")

            stats: dict = {}
            base_url = "https://rss.qiaomu.ai/api/luminaries/assets"
            with mock.patch.object(forge, "download_image_bytes", side_effect=fake_download):
                index_doc = forge.build_dist(
                    catalog_path,
                    None,
                    out_dir,
                    official_qids_path=qids_path,
                    mirror_assets=True,
                    asset_base_url=base_url,
                    local_avatars_dir=avatars_dir,
                    asset_stats_out=stats,
                    pacing_seconds=0.0,
                )

            self.assertEqual(stats["mirrored"], 3)
            self.assertEqual(stats["localCopied"], 1)
            self.assertEqual(stats["remoteDownloaded"], 2)
            self.assertEqual(stats["failed"], 1)
            self.assertEqual(stats["totalBytes"], len(fake_jpeg) + len(fake_png) + len(fake_webp))
            self.assertEqual(len(stats["failures"]), 1)
            self.assertEqual(stats["failures"][0]["url"], "https://example.org/missing.jpg")

            # Verify files on disk
            self.assertEqual((out_dir / "assets" / "Q63306804" / "avatar.jpg").read_bytes(), fake_jpeg)
            self.assertEqual((out_dir / "assets" / "Q63306804" / "ch-0.png").read_bytes(), fake_png)
            self.assertEqual((out_dir / "assets" / "Q63306804" / "ch-2.webp").read_bytes(), fake_webp)
            self.assertFalse((out_dir / "assets" / "Q63306804" / "ch-3.jpg").exists())

            expected_avatar = f"{base_url}/Q63306804/avatar.jpg"
            expected_ch0 = f"{base_url}/Q63306804/ch-0.png"
            expected_ch2 = f"{base_url}/Q63306804/ch-2.webp"

            # index.json
            self.assertEqual(index_doc["people"][0]["avatarUrl"], expected_avatar)
            index_disk = json.loads((out_dir / "index.json").read_text(encoding="utf-8"))
            self.assertEqual(index_disk["people"][0]["avatarUrl"], expected_avatar)

            # people/{qid}.json + hashes
            person_disk = json.loads((out_dir / "people" / "Q63306804.json").read_text(encoding="utf-8"))
            self.assertEqual(person_disk["avatarUrl"], expected_avatar)
            self.assertEqual(person_disk["dossier"]["featureChapters"][0]["imageUrl"], expected_ch0)
            self.assertEqual(person_disk["dossier"]["featureChapters"][2]["imageUrl"], expected_ch2)
            # Failed download keeps original URL
            self.assertEqual(person_disk["dossier"]["featureChapters"][3]["imageUrl"], "https://example.org/missing.jpg")

            # objects/{sha256}.json matches dossierObjectSha256 and contains rewritten URLs
            dossier_sha = person_disk["dossierObjectSha256"]
            obj_raw = (out_dir / "objects" / f"{dossier_sha}.json").read_text(encoding="utf-8").strip()
            self.assertEqual(hashlib.sha256(obj_raw.encode("utf-8")).hexdigest(), dossier_sha)
            obj_doc = json.loads(obj_raw)
            self.assertEqual(obj_doc["featureChapters"][0]["imageUrl"], expected_ch0)
            self.assertEqual(obj_doc["featureChapters"][2]["imageUrl"], expected_ch2)

            # contentSha256 matches rewritten person payload
            content_sha = person_disk["contentSha256"]
            payload_no_sha = {k: v for k, v in person_disk.items() if k != "contentSha256"}
            self.assertEqual(forge.sha256_obj(payload_no_sha), content_sha)
            self.assertEqual(index_disk["people"][0]["contentSha256"], content_sha)

            # catalog.json matches rewritten URLs
            catalog_disk = json.loads((out_dir / "catalog.json").read_text(encoding="utf-8"))
            self.assertEqual(catalog_disk["people"][0]["avatarUrl"], expected_avatar)
            self.assertEqual(catalog_disk["people"][0]["dossier"]["featureChapters"][0]["imageUrl"], expected_ch0)
            self.assertEqual(catalog_disk["people"][0]["dossier"]["featureChapters"][2]["imageUrl"], expected_ch2)

    def test_build_dist_rejects_invalid_local_avatar_magic_bytes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            catalog_path = root / "catalog.json"
            qids_path = root / "official-qids.json"
            avatars_dir = root / "avatars"
            out_dir = root / "dist"
            avatars_dir.mkdir()
            (avatars_dir / "bad.jpg").write_bytes(b"not-a-real-image")

            person = make_valid_person()
            person["avatarUrl"] = "luminary-avatar://bad.jpg"
            person["dossier"]["featureChapters"][0].pop("imageUrl", None)
            person["dossier"]["featureChapters"][2].pop("imageUrl", None)

            catalog_path.write_text(
                json.dumps({"version": "v4", "people": [person]}, ensure_ascii=False),
                encoding="utf-8",
            )
            qids_path.write_text(json.dumps({"mappings": {"bruce-lee": {"qid": "Q16397"}}}), encoding="utf-8")

            stats: dict = {}
            forge.build_dist(
                catalog_path,
                None,
                out_dir,
                official_qids_path=qids_path,
                mirror_assets=True,
                local_avatars_dir=avatars_dir,
                asset_stats_out=stats,
            )
            self.assertEqual(stats["mirrored"], 0)
            self.assertEqual(stats["failed"], 1)
            person_disk = json.loads((out_dir / "people" / "Q16397.json").read_text(encoding="utf-8"))
            self.assertEqual(person_disk["avatarUrl"], "luminary-avatar://bad.jpg")


if __name__ == "__main__":
    unittest.main()
