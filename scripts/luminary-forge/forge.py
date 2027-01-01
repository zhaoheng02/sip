#!/usr/bin/env python3
"""Multi-Engine Forge & Monograph Compiler for Sip Luminaries.

Pure Python 3 standard library CLI:
  resolve     Query Wikidata (zh + en) and Wikipedia summary for a person.
  collect     Collect a verified Evidence Pack (E1, E2, ...) across engines.
  validate    Validate a V4 person monograph JSON against schema, clichés,
              Mermaid syntax, and optional evidence URL whitelist.
  build-dist  Attach verified QIDs, merge extra monographs, and emit dist/.
  wishlist    Fetch top community demand from the Sip Luminaries API.
"""

from __future__ import annotations

import argparse
import copy
import datetime as dt
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Set, Tuple

USER_AGENT = "SipLuminaryForge/1.0 (https://sip.qiaomu.ai; contact@qiaomu.ai)"
ASSET_MIRROR_USER_AGENT = "SipReaderLuminaries/1.0 (https://sip.qiaomu.ai)"
DEFAULT_ASSET_BASE_URL = "https://rss.qiaomu.ai/api/luminaries/assets"
DEFAULT_LOCAL_AVATARS_DIR = Path("ext/sip-native/assets/luminary-avatars")
LUMINARY_AVATAR_SCHEME = "luminary-avatar://"
SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_OFFICIAL_QIDS = SCRIPT_DIR / "official-qids.json"
DEFAULT_EVIDENCE_DIR = SCRIPT_DIR / "evidence"

VALID_DOMAINS = {"ai-tech", "business-invest", "builders-thinkers", "leadership-state"}
VALID_STATUSES = {"active", "classic"}
VALID_BOOK_RELATIONS = {"authored", "about", "discovered"}

QID_RE = re.compile(r"^Q[1-9]\d+$")
HTML_TAG_RE = re.compile(r"<\s*/?\s*[a-zA-Z][^>]*>")
MERMAID_EDGE_SPLIT_RE = re.compile(r"\s*(?:-->|==>|-.->|---|--[^>]*-->)\s*")

AI_CLICHE_PATTERNS: List[Tuple[str, re.Pattern[str]]] = [
    ("传奇一生", re.compile(r"传奇一生")),
    ("颠覆性", re.compile(r"颠覆性")),
    ("深刻影响", re.compile(r"深刻影响")),
    ("赋能", re.compile(r"赋能")),
    ("不仅是…更是…", re.compile(r"不仅是.*更是")),
    ("毋庸置疑", re.compile(r"毋庸置疑")),
    ("史无前例", re.compile(r"史无前例")),
]

BASELINE_EVIDENCE_DOMAINS = (
    "wikidata.org",
    "wikipedia.org",
    "wikimedia.org",
)

TRACKING_QUERY_PARAMS = {
    "fbclid",
    "gclid",
    "mc_cid",
    "mc_eid",
    "spm",
    "ref_src",
    "igshid",
    "si",
}

# Wikidata P106 occupation QIDs -> Sip Luminary domain
OCCUPATION_DOMAIN_MAP: Dict[str, str] = {
    # ai-tech
    "Q82594": "ai-tech",      # computer scientist
    "Q5482740": "ai-tech",    # programmer
    "Q11661": "ai-tech",      # software engineer
    "Q1650915": "ai-tech",    # researcher
    "Q169470": "ai-tech",     # physicist
    "Q901": "ai-tech",        # scientist
    "Q15976092": "ai-tech",   # artificial intelligence researcher
    "Q81096": "ai-tech",      # engineer
    # business-invest
    "Q43845": "business-invest",    # businessperson
    "Q131524": "business-invest",   # entrepreneur
    "Q557880": "business-invest",   # investor
    "Q806798": "business-invest",   # banker
    "Q484876": "business-invest",   # chief executive officer
    "Q188094": "business-invest",   # economist
    "Q13235160": "business-invest", # venture capitalist
    "Q2462658": "business-invest",  # manager
    # leadership-state
    "Q82955": "leadership-state",   # politician
    "Q372436": "leadership-state",  # statesperson
    "Q40348": "leadership-state",   # lawyer
    "Q189290": "leadership-state",  # military officer
    "Q47064": "leadership-state",   # military personnel
    "Q193391": "leadership-state",  # diplomat
    "Q30461": "leadership-state",   # president
    "Q14212": "leadership-state",   # prime minister
    # builders-thinkers
    "Q4964182": "builders-thinkers",  # philosopher
    "Q36180": "builders-thinkers",    # writer
    "Q482980": "builders-thinkers",   # author
    "Q350979": "builders-thinkers",   # martial artist
    "Q33999": "builders-thinkers",    # actor
    "Q2526255": "builders-thinkers",  # film director
    "Q3282637": "builders-thinkers",  # film producer
    "Q205375": "builders-thinkers",   # inventor
    "Q121594": "builders-thinkers",   # professor
    "Q1930187": "builders-thinkers",  # journalist
    "Q11774202": "builders-thinkers", # essayist
    "Q12362622": "builders-thinkers", # philanthropist
    "Q15253558": "builders-thinkers", # activist
}

DOMAIN_KEYWORD_HINTS: List[Tuple[str, Tuple[str, ...]]] = [
    ("ai-tech", ("artificial intelligence", "openai", "anthropic", "computer scientist", "software", "gpu", "nvidia", "programmer")),
    ("leadership-state", ("prime minister", "president", "politician", "statesman", "navy seal", "military", "diplomat", "statesperson")),
    ("business-invest", ("investor", "venture capitalist", "hedge fund", "billionaire", "private equity", "berkshire", "blackstone", "bridgewater", "banker")),
    ("builders-thinkers", ("martial artist", "philosopher", "essayist", "writer", "author", "actor", "director", "designer", "founder", "inventor")),
]


def utc_now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def canonical_json(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def sha256_obj(obj: Any) -> str:
    return sha256_text(canonical_json(obj))


def http_get_json(url: str, timeout: int = 20) -> Any:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8")
    return json.loads(raw)


def check_url_reachable(url: str, timeout: int = 12) -> Dict[str, Any]:
    """Verify URL reachability using HEAD with GET fallback."""
    headers = {"User-Agent": USER_AGENT}
    for method in ("HEAD", "GET"):
        try:
            req = urllib.request.Request(url, headers=headers, method=method)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                status = getattr(resp, "status", 200)
                return {
                    "reachable": 200 <= status < 400,
                    "status": status,
                    "finalUrl": normalize_url(resp.geturl()),
                    "method": method,
                }
        except urllib.error.HTTPError as exc:
            # Some servers reject HEAD with 403/405/400; retry with GET.
            if method == "HEAD" and exc.code in (400, 403, 405, 501):
                continue
            return {
                "reachable": False,
                "status": exc.code,
                "error": str(exc.reason),
                "method": method,
            }
        except Exception as exc:  # noqa: BLE001
            if method == "HEAD":
                continue
            return {
                "reachable": False,
                "status": None,
                "error": str(exc),
                "method": method,
            }
    return {"reachable": False, "status": None, "error": "unreachable"}


def normalize_url(url: str) -> str:
    """Deterministically normalize URLs across engines and mobile variants."""
    raw = (url or "").strip()
    if not raw:
        return ""
    parsed = urllib.parse.urlsplit(raw)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return raw

    scheme = parsed.scheme.lower()
    host = parsed.netloc.lower()
    if host.startswith("www.") and host.endswith("wikipedia.org"):
        host = host[4:]

    # Normalize mobile Wikipedia / Wikidata URLs
    wiki_mobile = re.match(r"^([a-z-]+)\.m\.wikipedia\.org$", host)
    if wiki_mobile:
        host = f"{wiki_mobile.group(1)}.wikipedia.org"
        scheme = "https"
    elif host in ("m.wikidata.org", "wikidata.org"):
        host = "www.wikidata.org"
        scheme = "https"
    elif host.endswith(("wikipedia.org", "wikimedia.org", "youtube.com", "youtu.be", "openlibrary.org")):
        scheme = "https"

    path = parsed.path or ""
    query_pairs = urllib.parse.parse_qsl(parsed.query, keep_blank_values=False)

    # Normalize YouTube variants to https://www.youtube.com/watch?v=<id>
    video_id: Optional[str] = None
    if host == "youtu.be":
        seg = path.strip("/").split("/")[0] if path.strip("/") else ""
        if seg:
            video_id = seg
    elif host in ("m.youtube.com", "youtube.com", "www.youtube.com", "music.youtube.com"):
        host = "www.youtube.com"
        if path == "/watch":
            for k, v in query_pairs:
                if k == "v" and v:
                    video_id = v
                    break
        else:
            m = re.match(r"^/(?:shorts|embed|live|v)/([A-Za-z0-9_-]{6,})/?$", path)
            if m:
                video_id = m.group(1)

    if video_id:
        return f"https://www.youtube.com/watch?v={video_id}"

    # Strip tracking query params and sort deterministically
    filtered_params = [
        (k, v)
        for k, v in query_pairs
        if not k.lower().startswith("utm_") and k.lower() not in TRACKING_QUERY_PARAMS
    ]
    filtered_params.sort(key=lambda kv: (kv[0], kv[1]))
    query = urllib.parse.urlencode(filtered_params, doseq=True)

    # Normalize trailing slashes (strip even lone root "/" for canonical equality)
    path = path.rstrip("/")

    # Preserve canonical Wikipedia encoding without double-encoding
    return urllib.parse.urlunsplit((scheme, host, path, query, ""))


def url_in_baseline_domains(url: str) -> bool:
    try:
        host = urllib.parse.urlsplit(url).netloc.lower()
    except Exception:  # noqa: BLE001
        return False
    return any(host == d or host.endswith("." + d) for d in BASELINE_EVIDENCE_DOMAINS)


def extract_year_from_wb_time(time_str: str) -> Optional[int]:
    if not time_str:
        return None
    m = re.match(r"^([+-])(\d{4,})", time_str)
    if not m:
        return None
    year = int(m.group(2))
    return -year if m.group(1) == "-" else year


def claim_first_value(claims: Dict[str, Any], prop: str) -> Any:
    entries = claims.get(prop) or []
    for entry in entries:
        dv = entry.get("mainsnak", {}).get("datavalue")
        if dv and "value" in dv:
            return dv["value"]
    return None


def claim_all_values(claims: Dict[str, Any], prop: str) -> List[Any]:
    out: List[Any] = []
    for entry in claims.get(prop) or []:
        dv = entry.get("mainsnak", {}).get("datavalue")
        if dv and "value" in dv:
            out.append(dv["value"])
    return out


def commons_thumb_url(filename: str, width: int = 640) -> str:
    clean = filename.strip().replace(" ", "_")
    encoded = urllib.parse.quote(clean, safe="().,_-")
    return f"https://commons.wikimedia.org/wiki/Special:FilePath/{encoded}?width={width}"


def infer_domain(occupation_qids: Sequence[str], description: str = "") -> str:
    counts: Dict[str, int] = {}
    for occ in occupation_qids:
        domain = OCCUPATION_DOMAIN_MAP.get(occ)
        if domain:
            counts[domain] = counts.get(domain, 0) + 1
    if counts:
        # Prefer more specific buckets on tie
        priority = ["ai-tech", "leadership-state", "business-invest", "builders-thinkers"]
        return max(counts.keys(), key=lambda d: (counts[d], -priority.index(d)))
    desc_l = (description or "").lower()
    for domain, keywords in DOMAIN_KEYWORD_HINTS:
        if any(kw in desc_l for kw in keywords):
            return domain
    return "builders-thinkers"


def fetch_wikipedia_summary(lang: str, title: str) -> Optional[Dict[str, Any]]:
    encoded_title = urllib.parse.quote(title.replace(" ", "_"), safe="")
    url = f"https://{lang}.wikipedia.org/api/rest_v1/page/summary/{encoded_title}"
    try:
        return http_get_json(url, timeout=15)
    except Exception:  # noqa: BLE001
        return None


def build_resolved_record(qid: str, entity: Dict[str, Any], fetch_summary: bool = True) -> Dict[str, Any]:
    labels = entity.get("labels", {})
    descriptions = entity.get("descriptions", {})
    aliases_map = entity.get("aliases", {})
    claims = entity.get("claims", {})
    sitelinks_raw = entity.get("sitelinks", {})

    en_label = (labels.get("en") or {}).get("value") or ""
    zh_label = (
        (labels.get("zh-hans") or {}).get("value")
        or (labels.get("zh-cn") or {}).get("value")
        or (labels.get("zh") or {}).get("value")
        or en_label
    )
    en_desc = (descriptions.get("en") or {}).get("value") or ""
    zh_desc = (
        (descriptions.get("zh-hans") or {}).get("value")
        or (descriptions.get("zh") or {}).get("value")
        or ""
    )

    aliases: List[str] = []
    seen_alias: Set[str] = set()
    for candidate in [zh_label, en_label]:
        c = candidate.strip()
        if c and c.lower() not in seen_alias:
            aliases.append(c)
            seen_alias.add(c.lower())
    for lang in ("zh-hans", "zh", "en"):
        for item in aliases_map.get(lang) or []:
            val = (item.get("value") or "").strip()
            if val and val.lower() not in seen_alias:
                aliases.append(val)
                seen_alias.add(val.lower())

    p569 = claim_first_value(claims, "P569")
    p570 = claim_first_value(claims, "P570")
    birth_year = extract_year_from_wb_time(p569.get("time", "")) if isinstance(p569, dict) else None
    death_year = extract_year_from_wb_time(p570.get("time", "")) if isinstance(p570, dict) else None
    status = "classic" if death_year is not None else "active"

    occupation_qids = [
        v.get("id") for v in claim_all_values(claims, "P106") if isinstance(v, dict) and v.get("id")
    ]
    domain = infer_domain(occupation_qids, f"{en_desc} {zh_desc}")

    p18 = claim_first_value(claims, "P18")
    avatar_url = commons_thumb_url(p18, 640) if isinstance(p18, str) and p18 else None

    official_sources: List[Dict[str, str]] = []
    seen_urls: Set[str] = set()

    def add_source(label: str, platform: str, url: str) -> None:
        norm = normalize_url(url)
        if not norm or norm in seen_urls:
            return
        seen_urls.add(norm)
        official_sources.append({"label": label, "platform": platform, "url": norm})

    for site in claim_all_values(claims, "P856"):
        if isinstance(site, str) and site.startswith(("http://", "https://")):
            add_source("Official Website", "website", site)
            break

    x_handle = claim_first_value(claims, "P2002")
    if isinstance(x_handle, str) and x_handle.strip():
        h = x_handle.strip().lstrip("@")
        add_source(f"@{h}", "x", f"https://x.com/{h}")

    yt_channel = claim_first_value(claims, "P2397")
    if isinstance(yt_channel, str) and yt_channel.strip():
        add_source("YouTube", "youtube", f"https://www.youtube.com/channel/{yt_channel.strip()}")

    sitelinks: Dict[str, Any] = {}
    enwiki_title = (sitelinks_raw.get("enwiki") or {}).get("title")
    zhwiki_title = (sitelinks_raw.get("zhwiki") or {}).get("title")
    if zhwiki_title:
        zh_url = f"https://zh.wikipedia.org/wiki/{urllib.parse.quote(zhwiki_title.replace(' ', '_'), safe='(),_-')}"
        sitelinks["zhwiki"] = {"title": zhwiki_title, "url": zh_url}
        add_source("中文维基百科", "wikipedia", zh_url)
    if enwiki_title:
        en_url = f"https://en.wikipedia.org/wiki/{urllib.parse.quote(enwiki_title.replace(' ', '_'), safe='(),_-')}"
        sitelinks["enwiki"] = {"title": enwiki_title, "url": en_url}
        add_source("English Wikipedia", "wikipedia", en_url)

    wiki_summary = None
    if fetch_summary and enwiki_title:
        wiki_summary = fetch_wikipedia_summary("en", enwiki_title)
        if not avatar_url and wiki_summary and isinstance(wiki_summary.get("thumbnail"), dict):
            avatar_url = wiki_summary["thumbnail"].get("source")

    description = zh_desc or en_desc
    if not description and wiki_summary:
        description = wiki_summary.get("description") or ""

    return {
        "qid": qid,
        "name": zh_label or en_label,
        "nameEn": en_label or zh_label,
        "aliases": aliases[:16],
        "description": description,
        "descriptionEn": en_desc,
        "birthYear": birth_year,
        "deathYear": death_year,
        "status": status,
        "domain": domain,
        "occupationQids": occupation_qids,
        "avatarUrl": avatar_url,
        "officialSources": official_sources,
        "sitelinks": sitelinks,
        "wikipediaExtract": (wiki_summary or {}).get("extract"),
    }


def resolve_query(query: str, limit: int = 5) -> Dict[str, Any]:
    q_enc = urllib.parse.quote(query)
    candidate_qids: List[str] = []
    seen_qids: Set[str] = set()

    for lang in ("zh", "en"):
        url = (
            f"https://www.wikidata.org/w/api.php?action=wbsearchentities"
            f"&search={q_enc}&language={lang}&type=item&limit={max(limit, 5)}&format=json"
        )
        try:
            data = http_get_json(url)
        except Exception:  # noqa: BLE001
            continue
        for item in data.get("search") or []:
            qid = item.get("id", "")
            if QID_RE.match(qid) and qid not in seen_qids:
                seen_qids.add(qid)
                candidate_qids.append(qid)

    if not candidate_qids:
        return {"query": query, "count": 0, "results": []}

    # Fetch full entities in one call
    fetch_ids = candidate_qids[: min(len(candidate_qids), max(limit * 2, 10))]
    ids_param = "|".join(fetch_ids)
    ent_url = (
        f"https://www.wikidata.org/w/api.php?action=wbgetentities"
        f"&ids={ids_param}&props=labels|descriptions|aliases|claims|sitelinks"
        f"&languages=zh-hans|zh-cn|zh|en&format=json"
    )
    ent_data = http_get_json(ent_url)
    entities = ent_data.get("entities") or {}

    results: List[Dict[str, Any]] = []
    for qid in fetch_ids:
        entity = entities.get(qid)
        if not entity or "missing" in entity:
            continue
        # Prioritize human entities (P31 = Q5) when returning top hits
        p31_ids = [
            v.get("id") for v in claim_all_values(entity.get("claims", {}), "P31") if isinstance(v, dict)
        ]
        is_human = "Q5" in p31_ids
        rec = build_resolved_record(qid, entity, fetch_summary=(len(results) < limit))
        rec["isHuman"] = is_human
        results.append(rec)

    results.sort(key=lambda r: (0 if r.get("isHuman") else 1))
    trimmed = results[:limit]
    return {"query": query, "count": len(trimmed), "results": trimmed}


def dedupe_evidence(items: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Deduplicate evidence entries by normalized content SHA-256, merging provenance."""
    by_hash: Dict[str, Dict[str, Any]] = {}
    order: List[str] = []

    for raw in items:
        item = dict(raw)
        url = normalize_url(item.get("url") or "")
        if url:
            item["url"] = url

        content = (item.get("content") or item.get("summary") or item.get("title") or "").strip()
        norm_content = re.sub(r"\s+", " ", content).strip()
        content_hash = item.get("contentSha256") or sha256_text(f"{norm_content.lower()}||{url}")
        if norm_content and item.get("kind") not in ("image", "book"):
            # Cross-engine identical prose/text should collapse even if query URL differed slightly
            content_hash = sha256_text(norm_content.lower())

        sources = list(item.get("sources") or [])
        if item.get("engine") and item["engine"] not in sources:
            sources.append(item["engine"])
        if item.get("source") and item["source"] not in sources:
            sources.append(item["source"])

        if content_hash in by_hash:
            existing = by_hash[content_hash]
            merged_sources = list(existing.get("sources") or [])
            for s in sources:
                if s and s not in merged_sources:
                    merged_sources.append(s)
            existing["sources"] = merged_sources
            # Merge alternate normalized URLs if different
            alt_urls = list(existing.get("alternateUrls") or [])
            if url and url != existing.get("url") and url not in alt_urls:
                alt_urls.append(url)
            if alt_urls:
                existing["alternateUrls"] = alt_urls
            # Preserve richer metadata when merging
            for field in ("license", "author", "sourceUrl", "year", "coverUrl", "thumbnailUrl"):
                if not existing.get(field) and item.get(field):
                    existing[field] = item[field]
        else:
            item["contentSha256"] = content_hash
            item["sources"] = sources
            by_hash[content_hash] = item
            order.append(content_hash)

    result: List[Dict[str, Any]] = []
    for idx, key in enumerate(order, start=1):
        rec = by_hash[key]
        rec["id"] = f"E{idx}"
        result.append(rec)
    return result


def fetch_wikipedia_extract(lang: str, title: str, exchars: int = 12000) -> Optional[Dict[str, Any]]:
    t_enc = urllib.parse.quote(title)
    url = (
        f"https://{lang}.wikipedia.org/w/api.php?action=query&prop=extracts"
        f"&explaintext=1&exchars={exchars}&titles={t_enc}&redirects=1&format=json"
    )
    data = http_get_json(url, timeout=25)
    pages = (data.get("query") or {}).get("pages") or {}
    for page in pages.values():
        if page.get("extract"):
            canonical_title = page.get("title") or title
            page_url = f"https://{lang}.wikipedia.org/wiki/{urllib.parse.quote(canonical_title.replace(' ', '_'), safe='(),_-')}"
            return {
                "title": canonical_title,
                "url": normalize_url(page_url),
                "extract": page["extract"],
                "lang": lang,
            }
    return None


def fetch_commons_images(query: str, limit: int = 12) -> List[Dict[str, Any]]:
    q_enc = urllib.parse.quote(f"{query} filetype:bitmap")
    url = (
        f"https://commons.wikimedia.org/w/api.php?action=query&generator=search"
        f"&gsrnamespace=6&gsrsearch={q_enc}&gsrlimit={limit}"
        f"&prop=imageinfo&iiprop=url|size|mime|extmetadata&iiurlwidth=1280&format=json"
    )
    try:
        data = http_get_json(url, timeout=25)
    except Exception:  # noqa: BLE001
        return []
    pages = (data.get("query") or {}).get("pages") or {}
    images: List[Dict[str, Any]] = []
    for page in sorted(pages.values(), key=lambda p: p.get("index", 999)):
        infos = page.get("imageinfo") or []
        if not infos:
            continue
        info = infos[0]
        mime = info.get("mime") or ""
        if mime not in ("image/jpeg", "image/png", "image/webp"):
            continue
        width = info.get("width") or 0
        height = info.get("height") or 0
        if width < 400 or height < 300:
            continue
        ext = info.get("extmetadata") or {}
        lic = ((ext.get("LicenseShortName") or {}).get("value") or "").strip()
        artist_raw = ((ext.get("Artist") or {}).get("value") or "").strip()
        author = HTML_TAG_RE.sub("", artist_raw).strip()
        desc_raw = ((ext.get("ImageDescription") or {}).get("value") or "").strip()
        desc = HTML_TAG_RE.sub("", desc_raw).strip()[:400]
        img_url = info.get("thumburl") or info.get("url") or ""
        source_url = info.get("descriptionurl") or ""
        if not img_url:
            continue
        images.append(
            {
                "kind": "image",
                "engine": "wikipedia",
                "title": page.get("title") or "",
                "url": normalize_url(img_url),
                "sourceUrl": normalize_url(source_url),
                "content": f"{page.get('title', '')} — {desc}".strip(" —"),
                "license": lic or "Wikimedia Commons",
                "author": author or "Unknown",
                "width": width,
                "height": height,
                "mime": mime,
            }
        )
    return images


def fetch_openlibrary_books(person_name: str, limit: int = 12) -> List[Dict[str, Any]]:
    q_enc = urllib.parse.quote(person_name)
    out: List[Dict[str, Any]] = []
    # OpenLibrary
    ol_url = f"https://openlibrary.org/search.json?q={q_enc}&limit={limit}"
    try:
        data = http_get_json(ol_url, timeout=20)
        for doc in data.get("docs") or []:
            title = (doc.get("title") or "").strip()
            if not title:
                continue
            authors = doc.get("author_name") or []
            author = ", ".join(authors[:3]) if authors else "Unknown"
            year = doc.get("first_publish_year")
            cover_id = doc.get("cover_i")
            cover_url = f"https://covers.openlibrary.org/b/id/{cover_id}-L.jpg" if cover_id else None
            work_key = doc.get("key") or ""
            detail_url = f"https://openlibrary.org{work_key}" if work_key else f"https://openlibrary.org/search?q={q_enc}"
            out.append(
                {
                    "kind": "book",
                    "engine": "openlibrary",
                    "title": title,
                    "author": author,
                    "year": year,
                    "url": normalize_url(detail_url),
                    "coverUrl": cover_url,
                    "content": f"{title} by {author} ({year or 'n.d.'}) [OpenLibrary]",
                }
            )
    except Exception:  # noqa: BLE001
        pass

    # Google Books
    gb_url = f"https://www.googleapis.com/books/v1/volumes?q={q_enc}&maxResults={min(limit, 10)}"
    try:
        data = http_get_json(gb_url, timeout=20)
        for item in data.get("items") or []:
            vi = item.get("volumeInfo") or {}
            title = (vi.get("title") or "").strip()
            if not title:
                continue
            authors = vi.get("authors") or []
            author = ", ".join(authors[:3]) if authors else "Unknown"
            pub_date = (vi.get("publishedDate") or "")[:4]
            year = int(pub_date) if pub_date.isdigit() else None
            info_link = vi.get("infoLink") or vi.get("canonicalVolumeLink") or ""
            img_links = vi.get("imageLinks") or {}
            cover_url = img_links.get("thumbnail") or img_links.get("smallThumbnail")
            if cover_url and cover_url.startswith("http://"):
                cover_url = "https://" + cover_url[7:]
            out.append(
                {
                    "kind": "book",
                    "engine": "google-books",
                    "title": title,
                    "author": author,
                    "year": year,
                    "url": normalize_url(info_link),
                    "coverUrl": cover_url,
                    "content": f"{title} by {author} ({year or 'n.d.'}) [Google Books]",
                }
            )
    except Exception:  # noqa: BLE001
        pass
    return out


def fetch_optional_cli_evidence(engine: str, query: str) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """Optionally invoke codex or deepseek (qiaomu-ds-search) CLI if available."""
    cmd_candidates: List[str] = []
    if engine == "deepseek":
        cmd_candidates = ["qiaomu-ds-search", "deepseek"]
    elif engine == "codex":
        cmd_candidates = ["codex"]

    found = next((shutil.which(c) for c in cmd_candidates if shutil.which(c)), None)
    if not found:
        return [], {"engine": engine, "status": "skipped", "reason": "cli_not_found"}

    try:
        if engine == "deepseek" and Path(found).name == "qiaomu-ds-search":
            proc = subprocess.run(
                [found, query, "--json"],
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                try:
                    parsed = json.loads(proc.stdout)
                    items = parsed if isinstance(parsed, list) else parsed.get("results", [])
                    out: List[Dict[str, Any]] = []
                    for entry in items[:10]:
                        if isinstance(entry, dict) and entry.get("url"):
                            out.append(
                                {
                                    "kind": "web",
                                    "engine": "deepseek",
                                    "title": entry.get("title") or query,
                                    "url": normalize_url(entry["url"]),
                                    "content": entry.get("snippet") or entry.get("content") or entry.get("title") or "",
                                }
                            )
                    return out, {"engine": engine, "status": "ok", "count": len(out)}
                except json.JSONDecodeError:
                    return [], {"engine": engine, "status": "unparsed"}
        return [], {"engine": engine, "status": "available_manual_hook", "binary": found}
    except Exception as exc:  # noqa: BLE001
        return [], {"engine": engine, "status": "error", "error": str(exc)}


def collect_evidence(
    qid: str,
    engines: Sequence[str],
    extra_evidence_path: Optional[Path] = None,
    check_links: bool = False,
) -> Dict[str, Any]:
    if not QID_RE.match(qid):
        raise ValueError(f"Invalid Wikidata QID: {qid}")

    ent_url = (
        f"https://www.wikidata.org/w/api.php?action=wbgetentities"
        f"&ids={qid}&props=labels|descriptions|aliases|claims|sitelinks"
        f"&languages=zh-hans|zh-cn|zh|en&format=json"
    )
    ent_data = http_get_json(ent_url, timeout=25)
    entity = (ent_data.get("entities") or {}).get(qid)
    if not entity or "missing" in entity:
        raise ValueError(f"Wikidata entity not found: {qid}")

    resolved = build_resolved_record(qid, entity, fetch_summary=True)
    raw_items: List[Dict[str, Any]] = []
    engine_status: Dict[str, Any] = {}

    engines_set = {e.strip().lower() for e in engines if e.strip()}

    if "wikidata" in engines_set:
        facts_summary = {
            "qid": qid,
            "name": resolved["name"],
            "nameEn": resolved["nameEn"],
            "birthYear": resolved["birthYear"],
            "deathYear": resolved["deathYear"],
            "status": resolved["status"],
            "domain": resolved["domain"],
            "occupationQids": resolved["occupationQids"],
            "officialSources": resolved["officialSources"],
            "sitelinks": resolved["sitelinks"],
        }
        raw_items.append(
            {
                "kind": "fact",
                "engine": "wikidata",
                "title": f"Wikidata entity {qid} ({resolved['nameEn']})",
                "url": normalize_url(f"https://www.wikidata.org/wiki/{qid}"),
                "content": canonical_json(facts_summary),
                "data": facts_summary,
            }
        )
        for src in resolved["officialSources"]:
            raw_items.append(
                {
                    "kind": "official_source",
                    "engine": "wikidata",
                    "title": f"{src['label']} ({src['platform']})",
                    "url": normalize_url(src["url"]),
                    "content": f"{resolved['nameEn']} official source: {src['label']} -> {src['url']}",
                }
            )
        if resolved.get("avatarUrl"):
            raw_items.append(
                {
                    "kind": "image",
                    "engine": "wikidata",
                    "title": f"Wikidata P18 portrait for {resolved['nameEn']}",
                    "url": normalize_url(resolved["avatarUrl"]),
                    "sourceUrl": normalize_url(f"https://www.wikidata.org/wiki/{qid}"),
                    "content": f"Portrait image (P18) for {resolved['nameEn']}",
                    "license": "Wikimedia Commons",
                }
            )
        engine_status["wikidata"] = {"status": "ok"}

    if "wikipedia" in engines_set:
        wiki_count = 0
        for site_key, lang in (("enwiki", "en"), ("zhwiki", "zh")):
            link = (resolved.get("sitelinks") or {}).get(site_key)
            if not link:
                continue
            ext = fetch_wikipedia_extract(lang, link["title"], exchars=12000)
            if ext:
                raw_items.append(
                    {
                        "kind": "extract",
                        "engine": "wikipedia",
                        "title": f"Wikipedia ({lang}): {ext['title']}",
                        "url": ext["url"],
                        "content": ext["extract"],
                        "lang": lang,
                    }
                )
                wiki_count += 1
        commons_imgs = fetch_commons_images(resolved["nameEn"], limit=15)
        raw_items.extend(commons_imgs)
        engine_status["wikipedia"] = {"status": "ok", "extracts": wiki_count, "images": len(commons_imgs)}

    if "openlibrary" in engines_set:
        books = fetch_openlibrary_books(resolved["nameEn"], limit=12)
        raw_items.extend(books)
        engine_status["openlibrary"] = {"status": "ok", "books": len(books)}

    if "youtube" in engines_set:
        # Pure stdlib placeholder hook without fabricating IDs; callers can pass verified URLs via --extra-evidence.
        engine_status["youtube"] = {
            "status": "manual_or_extra_evidence",
            "note": "Provide verified YouTube URLs via --extra-evidence to preserve deterministic IDs.",
        }

    for cli_eng in ("codex", "deepseek"):
        if cli_eng in engines_set:
            cli_items, meta = fetch_optional_cli_evidence(cli_eng, resolved["nameEn"])
            raw_items.extend(cli_items)
            engine_status[cli_eng] = meta

    if extra_evidence_path:
        extra = json.loads(extra_evidence_path.read_text(encoding="utf-8"))
        entries = extra.get("evidence", extra) if isinstance(extra, dict) else extra
        if not isinstance(entries, list):
            raise ValueError("--extra-evidence must contain a JSON list or an object with 'evidence' list")
        for entry in entries:
            if isinstance(entry, dict):
                item = dict(entry)
                item.setdefault("engine", "extra-evidence")
                item.setdefault("kind", "web")
                raw_items.append(item)
        engine_status["extra-evidence"] = {"status": "ok", "count": len(entries)}

    deduped = dedupe_evidence(raw_items)

    if check_links:
        checked = 0
        for rec in deduped:
            u = rec.get("url") or ""
            if u.startswith(("http://", "https://")) and rec.get("kind") in (
                "official_source",
                "image",
                "web",
                "book",
            ):
                rec["linkCheck"] = check_url_reachable(u)
                checked += 1
        engine_status["linkCheck"] = {"checked": checked}

    return {
        "schemaVersion": "1.0",
        "qid": qid,
        "generatedAt": utc_now_iso(),
        "person": {
            "qid": resolved["qid"],
            "name": resolved["name"],
            "nameEn": resolved["nameEn"],
            "aliases": resolved["aliases"],
            "description": resolved["description"],
            "birthYear": resolved["birthYear"],
            "deathYear": resolved["deathYear"],
            "status": resolved["status"],
            "domain": resolved["domain"],
            "avatarUrl": resolved["avatarUrl"],
            "officialSources": resolved["officialSources"],
            "sitelinks": resolved["sitelinks"],
        },
        "engines": engine_status,
        "evidenceCount": len(deduped),
        "evidence": deduped,
    }


def validate_mermaid(code: str) -> List[str]:
    errors: List[str] = []
    stripped = (code or "").strip()
    if not stripped:
        return ["dossier.mermaidCode is empty"]
    lines = [ln.strip() for ln in stripped.splitlines() if ln.strip()]
    header = lines[0]
    if not (header.startswith("flowchart LR") or header.startswith("flowchart TD")):
        errors.append("dossier.mermaidCode must start with 'flowchart LR' or 'flowchart TD'")
    if HTML_TAG_RE.search(stripped):
        errors.append("dossier.mermaidCode must not contain HTML tags")

    # Verify node labels are double-quoted (e.g. A["Label (1954-1959)"], not A[Label])
    node_patterns = [
        (r'\b([A-Za-z0-9_]+)\s*\(\[([^\]]+)\]\)', "([", "])"),
        (r'\b([A-Za-z0-9_]+)\s*\[([^\]]+)\]', "[", "]"),
        (r'\b([A-Za-z0-9_]+)\s*\(([^)]+)\)', "(", ")"),
        (r'\b([A-Za-z0-9_]+)\s*\{([^}]+)\}', "{", "}"),
    ]
    for line_no, line in enumerate(lines[1:], start=2):
        if line.startswith("%%") or line.startswith(("classDef", "class ", "style ", "linkStyle", "subgraph", "end")):
            continue
        # First validate square-bracket node labels, then blank them out so parens/braces inside quotes don't misfire.
        scratch = line
        for pat, open_ch, close_ch in node_patterns:
            def _check(match: re.Match[str], _open: str = open_ch, _close: str = close_ch) -> str:
                node_id = match.group(1)
                inner = match.group(2).strip()
                # Handle stadium (["..."]) or subroutine [["..."]] cleanly
                if inner.startswith("[") and inner.endswith("]"):
                    inner = inner[1:-1].strip()
                elif inner.startswith("(") and inner.endswith(")"):
                    inner = inner[1:-1].strip()
                if not (inner.startswith('"') and inner.endswith('"') and len(inner) >= 2):
                    errors.append(
                        f"dossier.mermaidCode line {line_no}: node '{node_id}' label must be double-quoted: "
                        f"{node_id}{_open}{match.group(2)}{_close}"
                    )
                return f"{node_id}_CHECKED"

            scratch = re.sub(pat, _check, scratch)
    return errors


def _iter_prose_strings(person: Dict[str, Any]) -> Iterable[Tuple[str, str]]:
    for key in ("name", "tagline", "bio", "signatureQuote"):
        val = person.get(key)
        if isinstance(val, str):
            yield key, val
    for i, node in enumerate(person.get("timeline") or []):
        if isinstance(node, dict) and isinstance(node.get("event"), str):
            yield f"timeline[{i}].event", node["event"]
    dossier = person.get("dossier") or {}
    if isinstance(dossier, dict):
        for i, s in enumerate(dossier.get("summary") or []):
            if isinstance(s, str):
                yield f"dossier.summary[{i}]", s
        for i, m in enumerate(dossier.get("mentalModels") or []):
            if isinstance(m, dict):
                yield f"dossier.mentalModels[{i}].title", str(m.get("title") or "")
                yield f"dossier.mentalModels[{i}].desc", str(m.get("desc") or "")
        if isinstance(dossier.get("featureLead"), str):
            yield "dossier.featureLead", dossier["featureLead"]
        for i, ch in enumerate(dossier.get("featureChapters") or []):
            if isinstance(ch, dict):
                yield f"dossier.featureChapters[{i}].heading", str(ch.get("heading") or "")
                if ch.get("lead"):
                    yield f"dossier.featureChapters[{i}].lead", str(ch["lead"])
                if ch.get("pullQuote"):
                    yield f"dossier.featureChapters[{i}].pullQuote", str(ch["pullQuote"])
                if ch.get("imageCaption"):
                    yield f"dossier.featureChapters[{i}].imageCaption", str(ch["imageCaption"])
                for j, p in enumerate(ch.get("paragraphs") or []):
                    if isinstance(p, str):
                        yield f"dossier.featureChapters[{i}].paragraphs[{j}]", p
    for i, b in enumerate(person.get("books") or []):
        if isinstance(b, dict) and isinstance(b.get("blurb"), str):
            yield f"books[{i}].blurb", b["blurb"]
    for i, it in enumerate(person.get("items") or []):
        if isinstance(it, dict):
            if it.get("whyWatch"):
                yield f"items[{i}].whyWatch", str(it["whyWatch"])
            for j, t in enumerate(it.get("takeaways") or []):
                if isinstance(t, str):
                    yield f"items[{i}].takeaways[{j}]", t


def collect_evidence_url_whitelist(evidence_doc: Dict[str, Any]) -> Set[str]:
    whitelist: Set[str] = set()
    for entry in evidence_doc.get("evidence") or []:
        if not isinstance(entry, dict):
            continue
        for key in ("url", "sourceUrl", "coverUrl", "thumbnailUrl"):
            val = entry.get(key)
            if isinstance(val, str) and val:
                whitelist.add(normalize_url(val))
        for alt in entry.get("alternateUrls") or []:
            if isinstance(alt, str) and alt:
                whitelist.add(normalize_url(alt))
    person = evidence_doc.get("person") or {}
    if isinstance(person, dict):
        if person.get("avatarUrl"):
            whitelist.add(normalize_url(person["avatarUrl"]))
        for src in person.get("officialSources") or []:
            if isinstance(src, dict) and src.get("url"):
                whitelist.add(normalize_url(src["url"]))
    return whitelist


def validate_person(person: Dict[str, Any], evidence_doc: Optional[Dict[str, Any]] = None) -> List[str]:
    errors: List[str] = []

    qid = person.get("qid")
    if not isinstance(qid, str) or not QID_RE.match(qid):
        errors.append(f"qid must match ^Q[1-9]\\d+$, got: {qid!r}")

    for field in ("id", "slug", "name", "nameEn", "tagline", "avatarUrl", "bio"):
        val = person.get(field)
        if not isinstance(val, str) or not val.strip():
            errors.append(f"missing or empty required field: {field}")

    avatar = person.get("avatarUrl") or ""
    if avatar and not avatar.startswith(("http://", "https://")):
        errors.append(f"avatarUrl must be http/https URL, got: {avatar!r}")

    domain = person.get("domain")
    if domain not in VALID_DOMAINS:
        errors.append(f"domain must be one of {sorted(VALID_DOMAINS)}, got: {domain!r}")

    status = person.get("status")
    if status not in VALID_STATUSES:
        errors.append(f"status must be one of {sorted(VALID_STATUSES)}, got: {status!r}")

    timeline = person.get("timeline")
    if not isinstance(timeline, list) or len(timeline) < 6:
        errors.append(f"timeline must have >= 6 nodes, got: {len(timeline) if isinstance(timeline, list) else type(timeline).__name__}")
    else:
        for idx, node in enumerate(timeline):
            if not isinstance(node, dict) or not str(node.get("year") or "").strip() or not str(node.get("event") or "").strip():
                errors.append(f"timeline[{idx}] must have non-empty 'year' and 'event'")

    official_sources = person.get("officialSources")
    if not isinstance(official_sources, list) or not official_sources:
        errors.append("officialSources must be a non-empty list")
    else:
        has_wiki = any(
            isinstance(s, dict)
            and (
                s.get("platform") == "wikipedia"
                or "wikipedia.org" in str(s.get("url") or "").lower()
            )
            for s in official_sources
        )
        if not has_wiki:
            errors.append("officialSources must include at least one Wikipedia entry")
        for idx, s in enumerate(official_sources):
            if not isinstance(s, dict) or not s.get("label") or not s.get("platform") or not s.get("url"):
                errors.append(f"officialSources[{idx}] must have label, platform, and url")

    dossier = person.get("dossier")
    if not isinstance(dossier, dict):
        errors.append("dossier must be an object")
    else:
        metrics = dossier.get("metrics")
        if not isinstance(metrics, list) or len(metrics) != 4:
            errors.append(f"dossier.metrics must have exactly 4 entries, got: {len(metrics) if isinstance(metrics, list) else 'missing'}")
        else:
            for idx, m in enumerate(metrics):
                if not isinstance(m, dict) or not str(m.get("label") or "").strip() or not str(m.get("value") or "").strip():
                    errors.append(f"dossier.metrics[{idx}] must have non-empty label and value")

        summary = dossier.get("summary")
        if not isinstance(summary, list) or len([s for s in summary if isinstance(s, str) and s.strip()]) < 2:
            errors.append("dossier.summary must have >= 2 non-empty paragraphs")

        models = dossier.get("mentalModels")
        if not isinstance(models, list) or len(models) < 4:
            errors.append(f"dossier.mentalModels must have >= 4 entries, got: {len(models) if isinstance(models, list) else 'missing'}")
        else:
            for idx, m in enumerate(models):
                if not isinstance(m, dict) or not str(m.get("title") or "").strip() or not str(m.get("desc") or "").strip():
                    errors.append(f"dossier.mentalModels[{idx}] must have non-empty title and desc")

        if not isinstance(dossier.get("mermaidTitle"), str) or not dossier["mermaidTitle"].strip():
            errors.append("dossier.mermaidTitle must be non-empty")

        errors.extend(validate_mermaid(str(dossier.get("mermaidCode") or "")))

        if not isinstance(dossier.get("featureLead"), str) or not dossier["featureLead"].strip():
            errors.append("dossier.featureLead must be non-empty")

        chapters = dossier.get("featureChapters")
        if not isinstance(chapters, list) or len(chapters) < 4:
            errors.append(f"dossier.featureChapters must have >= 4 chapters, got: {len(chapters) if isinstance(chapters, list) else 'missing'}")
        else:
            illustrated = 0
            for idx, ch in enumerate(chapters):
                if not isinstance(ch, dict):
                    errors.append(f"dossier.featureChapters[{idx}] must be an object")
                    continue
                if not str(ch.get("heading") or "").strip():
                    errors.append(f"dossier.featureChapters[{idx}].heading is required")
                paras = ch.get("paragraphs")
                if not isinstance(paras, list) or not any(isinstance(p, str) and p.strip() for p in paras):
                    errors.append(f"dossier.featureChapters[{idx}].paragraphs must contain at least 1 paragraph")
                if str(ch.get("imageUrl") or "").strip() and str(ch.get("imageCaption") or "").strip():
                    illustrated += 1
            if illustrated < 2:
                errors.append(f"dossier.featureChapters must have >= 2 illustrated chapters (imageUrl + imageCaption), got: {illustrated}")

    books = person.get("books")
    if not isinstance(books, list) or not books:
        errors.append("books must be a non-empty list")
    else:
        for idx, b in enumerate(books):
            if not isinstance(b, dict):
                errors.append(f"books[{idx}] must be an object")
                continue
            for bf in ("title", "author", "blurb"):
                if not str(b.get(bf) or "").strip():
                    errors.append(f"books[{idx}].{bf} is required")
            if b.get("relation") not in VALID_BOOK_RELATIONS:
                errors.append(f"books[{idx}].relation must be one of {sorted(VALID_BOOK_RELATIONS)}")

    items = person.get("items")
    if not isinstance(items, list) or not items:
        errors.append("items must be a non-empty list")
    else:
        for idx, it in enumerate(items):
            if not isinstance(it, dict):
                errors.append(f"items[{idx}] must be an object")
                continue
            for inf in ("id", "tab", "mediaType", "platform", "title", "url"):
                if not str(it.get(inf) or "").strip():
                    errors.append(f"items[{idx}].{inf} is required")

    # AI cliché phrase guard
    for path, text in _iter_prose_strings(person):
        for label, pattern in AI_CLICHE_PATTERNS:
            if pattern.search(text):
                errors.append(f"AI cliché '{label}' detected in {path}")

    # Evidence URL whitelist guard
    if evidence_doc is not None:
        whitelist = collect_evidence_url_whitelist(evidence_doc)
        urls_to_check: List[Tuple[str, str]] = []
        for idx, src in enumerate(official_sources or []):
            if isinstance(src, dict) and src.get("url"):
                urls_to_check.append((f"officialSources[{idx}].url", src["url"]))
        for idx, it in enumerate(items or []):
            if isinstance(it, dict):
                if it.get("url"):
                    urls_to_check.append((f"items[{idx}].url", it["url"]))
                for aidx, alt in enumerate(it.get("altSources") or []):
                    if isinstance(alt, dict) and alt.get("url"):
                        urls_to_check.append((f"items[{idx}].altSources[{aidx}].url", alt["url"]))
        if isinstance(dossier, dict):
            if dossier.get("sourceUrl"):
                urls_to_check.append(("dossier.sourceUrl", dossier["sourceUrl"]))
            for idx, ch in enumerate(dossier.get("featureChapters") or []):
                if isinstance(ch, dict) and ch.get("imageUrl"):
                    urls_to_check.append((f"dossier.featureChapters[{idx}].imageUrl", ch["imageUrl"]))
        for field_path, url in urls_to_check:
            norm = normalize_url(url)
            if norm not in whitelist and not url_in_baseline_domains(norm):
                errors.append(f"URL not in evidence whitelist: {field_path} -> {url}")

    return errors


def load_official_qids(path: Path) -> Dict[str, str]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(data, dict) and "mappings" in data and isinstance(data["mappings"], dict):
        data = data["mappings"]
    out: Dict[str, str] = {}
    for person_id, entry in data.items():
        if isinstance(entry, str):
            out[person_id] = entry
        elif isinstance(entry, dict) and entry.get("qid"):
            out[person_id] = str(entry["qid"])
    return out


def detect_image_ext(data: bytes) -> Optional[str]:
    """Validate non-empty image magic bytes (JPEG/PNG/WebP/GIF) and return canonical extension."""
    if not data:
        return None
    if data[:3] == b"\xff\xd8\xff":
        return ".jpg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return ".png"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return ".gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    return None


def download_image_bytes(
    url: str,
    timeout: int = 25,
    max_retries: int = 1,
    retry_delay: float = 1.5,
) -> Tuple[bytes, str]:
    """Download a remote image with a friendly User-Agent and 1 retry on transient/429 errors."""
    headers = {
        "User-Agent": ASSET_MIRROR_USER_AGENT,
        "Accept": "image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8",
    }
    last_err: Optional[Exception] = None
    for attempt in range(max_retries + 1):
        try:
            req = urllib.request.Request(url, headers=headers, method="GET")
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = resp.read()
                content_type = (resp.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
                if not data:
                    raise ValueError("empty image response")
                return data, content_type
        except urllib.error.HTTPError as exc:
            last_err = exc
            retryable = exc.code == 429 or 500 <= exc.code < 600
            if attempt < max_retries and retryable:
                wait_s = retry_delay
                ra = exc.headers.get("Retry-After") if exc.headers else None
                if ra and ra.strip().isdigit():
                    wait_s = min(max(float(ra.strip()), 0.5), 10.0)
                time.sleep(wait_s)
                continue
            raise
        except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
            last_err = exc
            if attempt < max_retries:
                time.sleep(retry_delay)
                continue
            raise
    raise last_err or RuntimeError(f"failed to download {url}")


def _write_asset_file(target_dir: Path, stem: str, ext: str, data: bytes) -> Path:
    target_dir.mkdir(parents=True, exist_ok=True)
    # Remove any previous file with the same stem but a different extension
    for existing in target_dir.glob(f"{stem}.*"):
        if existing.name != f"{stem}{ext}" and existing.is_file():
            existing.unlink()
    out_path = target_dir / f"{stem}{ext}"
    out_path.write_bytes(data)
    return out_path


def mirror_person_assets(
    rec: Dict[str, Any],
    qid: str,
    assets_dir: Path,
    asset_base_url: str,
    local_avatars_dir: Optional[Path],
    url_cache: Dict[str, Tuple[bytes, str]],
    stats: Dict[str, Any],
    pacing_seconds: float = 0.25,
) -> Dict[str, Any]:
    """Mirror avatarUrl and dossier.featureChapters[*].imageUrl into assets_dir/{qid}/ and rewrite URLs."""
    base = asset_base_url.rstrip("/")
    person_assets_dir = assets_dir / qid
    local_root = local_avatars_dir.resolve() if local_avatars_dir else None

    def _mirror_one(raw_url: str, stem: str, field: str) -> str:
        url = (raw_url or "").strip()
        if not url:
            return raw_url

        if url.startswith(LUMINARY_AVATAR_SCHEME):
            rel_name = url[len(LUMINARY_AVATAR_SCHEME):].strip()
            safe_name = Path(rel_name).name
            if not safe_name or safe_name in (".", "..") or local_root is None:
                err = f"invalid local avatar reference or missing --local-avatars-dir: {url}"
                stats["failed"] += 1
                stats["failures"].append({"qid": qid, "field": field, "url": url, "error": err})
                print(f"[mirror-assets] WARNING {qid} {field}: {err}", file=sys.stderr)
                return raw_url
            src_path = (local_root / safe_name).resolve()
            if src_path.parent != local_root or not src_path.is_file():
                err = f"local avatar file not found: {src_path}"
                stats["failed"] += 1
                stats["failures"].append({"qid": qid, "field": field, "url": url, "error": err})
                print(f"[mirror-assets] WARNING {qid} {field}: {err}", file=sys.stderr)
                return raw_url
            data = src_path.read_bytes()
            ext = detect_image_ext(data)
            if not ext:
                err = f"invalid or unsupported image magic bytes in {src_path}"
                stats["failed"] += 1
                stats["failures"].append({"qid": qid, "field": field, "url": url, "error": err})
                print(f"[mirror-assets] WARNING {qid} {field}: {err}", file=sys.stderr)
                return raw_url
            _write_asset_file(person_assets_dir, stem, ext, data)
            stats["mirrored"] += 1
            stats["localCopied"] += 1
            stats["totalBytes"] += len(data)
            return f"{base}/{qid}/{stem}{ext}"

        if url.startswith(("http://", "https://")):
            if url in url_cache:
                data, ext = url_cache[url]
            else:
                try:
                    if pacing_seconds > 0 and url_cache:
                        time.sleep(pacing_seconds)
                    data, content_type = download_image_bytes(url)
                    ext = detect_image_ext(data)
                    if not ext:
                        raise ValueError(
                            f"invalid or unsupported image magic bytes (content-type={content_type or 'unknown'})"
                        )
                    url_cache[url] = (data, ext)
                except Exception as exc:  # noqa: BLE001
                    err = str(exc)
                    stats["failed"] += 1
                    stats["failures"].append({"qid": qid, "field": field, "url": url, "error": err})
                    print(f"[mirror-assets] WARNING {qid} {field}: failed to mirror {url}: {err}", file=sys.stderr)
                    return raw_url
            _write_asset_file(person_assets_dir, stem, ext, data)
            stats["mirrored"] += 1
            stats["remoteDownloaded"] += 1
            stats["totalBytes"] += len(data)
            return f"{base}/{qid}/{stem}{ext}"

        return raw_url

    if isinstance(rec.get("avatarUrl"), str) and rec["avatarUrl"].strip():
        rec["avatarUrl"] = _mirror_one(rec["avatarUrl"], "avatar", "avatarUrl")

    dossier = rec.get("dossier")
    if isinstance(dossier, dict):
        chapters = dossier.get("featureChapters")
        if isinstance(chapters, list):
            for idx, ch in enumerate(chapters):
                if isinstance(ch, dict) and isinstance(ch.get("imageUrl"), str) and ch["imageUrl"].strip():
                    ch["imageUrl"] = _mirror_one(
                        ch["imageUrl"],
                        f"ch-{idx}",
                        f"dossier.featureChapters[{idx}].imageUrl",
                    )

    return rec


def build_dist(
    catalog_path: Path,
    extra_dir: Optional[Path],
    out_dir: Path,
    official_qids_path: Path = DEFAULT_OFFICIAL_QIDS,
    mirror_assets: bool = False,
    asset_base_url: str = DEFAULT_ASSET_BASE_URL,
    local_avatars_dir: Optional[Path] = DEFAULT_LOCAL_AVATARS_DIR,
    asset_stats_out: Optional[Dict[str, Any]] = None,
    pacing_seconds: float = 0.25,
) -> Dict[str, Any]:
    catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
    version = str(catalog.get("version") or "v4")
    updated_at = str(catalog.get("updatedAt") or utc_now_iso())

    qid_map = load_official_qids(official_qids_path) if official_qids_path.exists() else {}

    merged_by_qid: Dict[str, Dict[str, Any]] = {}
    order: List[str] = []

    for person in catalog.get("people") or []:
        pid = person.get("id") or ""
        qid = person.get("qid") or qid_map.get(pid)
        if not qid or not QID_RE.match(str(qid)):
            raise ValueError(f"Missing or invalid verified QID for official person '{pid}': {qid!r}")
        rec = copy.deepcopy(person)
        rec["qid"] = qid
        rec.setdefault("origin", "official")
        rec["version"] = version
        if qid not in merged_by_qid:
            order.append(qid)
        merged_by_qid[qid] = rec

    if extra_dir and extra_dir.exists():
        for fp in sorted(extra_dir.glob("*.json")):
            extra = json.loads(fp.read_text(encoding="utf-8"))
            qid = extra.get("qid")
            if not qid or not QID_RE.match(str(qid)):
                raise ValueError(f"Extra monograph {fp} missing valid qid: {qid!r}")
            rec = copy.deepcopy(extra)
            rec.setdefault("origin", "official")
            rec["version"] = version
            if qid not in merged_by_qid:
                order.append(qid)
            merged_by_qid[qid] = rec

    people_dir = out_dir / "people"
    objects_dir = out_dir / "objects"
    assets_dir = out_dir / "assets"
    people_dir.mkdir(parents=True, exist_ok=True)
    objects_dir.mkdir(parents=True, exist_ok=True)
    if mirror_assets:
        assets_dir.mkdir(parents=True, exist_ok=True)

    asset_stats: Dict[str, Any] = {
        "mirrored": 0,
        "localCopied": 0,
        "remoteDownloaded": 0,
        "failed": 0,
        "totalBytes": 0,
        "failures": [],
    }
    url_cache: Dict[str, Tuple[bytes, str]] = {}

    index_people: List[Dict[str, Any]] = []
    catalog_people: List[Dict[str, Any]] = []

    for qid in order:
        rec = copy.deepcopy(merged_by_qid[qid])
        if mirror_assets:
            mirror_person_assets(
                rec=rec,
                qid=qid,
                assets_dir=assets_dir,
                asset_base_url=asset_base_url,
                local_avatars_dir=local_avatars_dir,
                url_cache=url_cache,
                stats=asset_stats,
                pacing_seconds=pacing_seconds,
            )

        dossier = rec.get("dossier")
        dossier_sha: Optional[str] = None
        if isinstance(dossier, dict):
            dossier_json = canonical_json(dossier)
            dossier_sha = sha256_text(dossier_json)
            (objects_dir / f"{dossier_sha}.json").write_text(dossier_json + "\n", encoding="utf-8")
            rec["dossierObjectSha256"] = dossier_sha

        # Compute stable contentSha256 excluding itself
        hash_payload = {k: v for k, v in rec.items() if k != "contentSha256"}
        content_sha = sha256_obj(hash_payload)
        rec["contentSha256"] = content_sha

        (people_dir / f"{qid}.json").write_text(
            json.dumps(rec, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )

        items = rec.get("items") or []
        firsthand_count = sum(1 for it in items if isinstance(it, dict) and it.get("tab") == "firsthand")
        observer_count = sum(1 for it in items if isinstance(it, dict) and it.get("tab") == "observer")
        featured_count = sum(1 for it in items if isinstance(it, dict) and it.get("featured"))
        archive_sources = rec.get("archiveSources") or []
        archive_ep_count = sum(
            int(a.get("episodeCount") or a.get("count") or 0)
            for a in archive_sources
            if isinstance(a, dict)
        )

        index_people.append(
            {
                "qid": qid,
                "id": rec.get("id"),
                "slug": rec.get("slug"),
                "name": rec.get("name"),
                "nameEn": rec.get("nameEn"),
                "aliases": rec.get("aliases") or [],
                "tagline": rec.get("tagline"),
                "domain": rec.get("domain"),
                "status": rec.get("status"),
                "avatarUrl": rec.get("avatarUrl"),
                "signatureQuote": rec.get("signatureQuote"),
                "themes": rec.get("themes") or [],
                "hasArchive": bool(archive_sources),
                "archiveEpisodeCount": archive_ep_count,
                "firsthandCount": firsthand_count,
                "observerCount": observer_count,
                "featuredCount": featured_count,
                "contentSha256": content_sha,
                "version": version,
            }
        )

        # Backwards-compatible LuminaryCatalogFile projection
        catalog_entry = {
            k: v
            for k, v in rec.items()
            if k not in ("version", "contentSha256", "dossierObjectSha256")
        }
        catalog_people.append(catalog_entry)

    index_doc = {
        "version": version,
        "updatedAt": updated_at,
        "count": len(index_people),
        "people": index_people,
    }
    catalog_doc = {
        "version": version,
        "updatedAt": updated_at,
        "people": catalog_people,
    }

    (out_dir / "index.json").write_text(
        json.dumps(index_doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    (out_dir / "catalog.json").write_text(
        json.dumps(catalog_doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    if asset_stats_out is not None:
        asset_stats_out.clear()
        asset_stats_out.update(asset_stats)
    return index_doc


def fetch_wishlist(origin: str, limit: int = 50) -> Dict[str, Any]:
    base = origin.rstrip("/")
    url = f"{base}/api/luminaries/demand/top?limit={limit}"
    return http_get_json(url, timeout=20)


def format_wishlist_table(payload: Dict[str, Any]) -> str:
    rows = payload.get("items") or payload.get("results") or payload.get("people") or []
    if isinstance(payload, list):
        rows = payload
    if not rows:
        return "No wishlist demand entries found."
    header = f"{'RANK':>4}  {'QID':<12}  {'NAME':<20}  {'SCORE':>6}  {'REQUESTS':>8}"
    lines = [header, "-" * len(header)]
    for idx, row in enumerate(rows, start=1):
        if not isinstance(row, dict):
            continue
        qid = str(row.get("qid") or "-")
        name = str(row.get("name") or row.get("query") or row.get("nameEn") or "-")[:20]
        score = str(row.get("score") or row.get("demandScore") or row.get("count") or 0)
        reqs = str(row.get("requests") or row.get("count") or row.get("votes") or 0)
        lines.append(f"{idx:>4}  {qid:<12}  {name:<20}  {score:>6}  {reqs:>8}")
    return "\n".join(lines)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="forge.py",
        description="Multi-Engine Forge & Monograph Compiler for Sip Luminaries.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_res = sub.add_parser("resolve", help="Resolve a person via Wikidata (zh+en) and Wikipedia.")
    p_res.add_argument("query", help="Person name or alias to search")
    p_res.add_argument("--limit", type=int, default=5, help="Max results (default: 5)")

    p_col = sub.add_parser("collect", help="Collect a deduplicated Evidence Pack for a Wikidata QID.")
    p_col.add_argument("qid", help="Wikidata QID (e.g., Q16397)")
    p_col.add_argument(
        "--engines",
        default="wikidata,wikipedia,openlibrary",
        help="Comma-separated engines: wikidata,wikipedia,openlibrary,youtube,codex,deepseek",
    )
    p_col.add_argument("--extra-evidence", type=Path, help="Path to extra evidence JSON file")
    p_col.add_argument("--out", type=Path, help="Output path (default: evidence/{qid}.json)")
    p_col.add_argument("--check-links", action="store_true", help="Verify URL reachability via HEAD/GET")

    p_val = sub.add_parser("validate", help="Validate a V4 person monograph JSON.")
    p_val.add_argument("person_json", type=Path, help="Path to person monograph JSON")
    p_val.add_argument("--evidence", type=Path, help="Optional Evidence Pack JSON for URL whitelist check")

    p_bld = sub.add_parser("build-dist", help="Build dist/index.json, people/{qid}.json, objects/{sha}.json, catalog.json.")
    p_bld.add_argument("--catalog", type=Path, required=True, help="Base luminaries-catalog.json path")
    p_bld.add_argument("--extra-dir", type=Path, help="Directory of extra V4 person JSONs")
    p_bld.add_argument("--out-dir", type=Path, required=True, help="Output dist directory")
    p_bld.add_argument("--official-qids", type=Path, default=DEFAULT_OFFICIAL_QIDS, help="Path to official-qids.json")
    p_bld.add_argument("--mirror-assets", action="store_true", help="Mirror avatars and chapter images into dist/assets/ and rewrite URLs.")
    p_bld.add_argument(
        "--asset-base-url",
        default=DEFAULT_ASSET_BASE_URL,
        help=f"Base URL for mirrored assets (default: {DEFAULT_ASSET_BASE_URL})",
    )
    p_bld.add_argument(
        "--local-avatars-dir",
        type=Path,
        default=DEFAULT_LOCAL_AVATARS_DIR,
        help=f"Directory for luminary-avatar:// files (default: {DEFAULT_LOCAL_AVATARS_DIR})",
    )

    p_wl = sub.add_parser("wishlist", help="Fetch top community demand wishlist from Sip API.")
    p_wl.add_argument("--origin", default="https://rss.qiaomu.ai", help="API origin")
    p_wl.add_argument("--limit", type=int, default=50, help="Max rows")

    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.command == "resolve":
        result = resolve_query(args.query, limit=args.limit)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0

    if args.command == "collect":
        engines = [e.strip() for e in args.engines.split(",") if e.strip()]
        pack = collect_evidence(
            args.qid,
            engines=engines,
            extra_evidence_path=args.extra_evidence,
            check_links=args.check_links,
        )
        out_path = args.out or (DEFAULT_EVIDENCE_DIR / f"{args.qid}.json")
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(pack, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(
            json.dumps(
                {
                    "ok": True,
                    "qid": args.qid,
                    "evidenceCount": pack["evidenceCount"],
                    "engines": pack["engines"],
                    "out": str(out_path),
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0

    if args.command == "validate":
        person = json.loads(args.person_json.read_text(encoding="utf-8"))
        evidence_doc = json.loads(args.evidence.read_text(encoding="utf-8")) if args.evidence else None
        errors = validate_person(person, evidence_doc=evidence_doc)
        if errors:
            print(f"VALIDATION FAILED ({len(errors)} error(s)) for {args.person_json}:", file=sys.stderr)
            for err in errors:
                print(f"  - {err}", file=sys.stderr)
            return 1
        print(f"VALIDATION PASSED: {args.person_json} (qid={person.get('qid')}, id={person.get('id')})")
        return 0

    if args.command == "build-dist":
        asset_stats: Dict[str, Any] = {}
        index_doc = build_dist(
            catalog_path=args.catalog,
            extra_dir=args.extra_dir,
            out_dir=args.out_dir,
            official_qids_path=args.official_qids,
            mirror_assets=args.mirror_assets,
            asset_base_url=args.asset_base_url,
            local_avatars_dir=args.local_avatars_dir,
            asset_stats_out=asset_stats,
        )
        summary: Dict[str, Any] = {
            "ok": True,
            "version": index_doc["version"],
            "count": index_doc["count"],
            "outDir": str(args.out_dir),
        }
        if args.mirror_assets:
            summary["assetStats"] = asset_stats
        print(json.dumps(summary, ensure_ascii=False, indent=2))
        return 0

    if args.command == "wishlist":
        payload = fetch_wishlist(args.origin, limit=args.limit)
        print(format_wishlist_table(payload))
        return 0

    parser.print_help()
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
