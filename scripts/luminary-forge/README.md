# Sip Luminary Forge

Pure Python 3 stdlib toolkit for resolving Wikidata QIDs, collecting deduplicated multi-engine evidence packs, validating V4 person monographs, building content-addressed distribution catalogs, and inspecting community demand.

## Subcommands

### 1. Resolve a person (Wikidata zh + en + Wikipedia summary)

```bash
python3 scripts/luminary-forge/forge.py resolve "Bruce Lee" --limit 3
```

### 2. Collect an Evidence Pack (`E1`, `E2`, ...)

```bash
python3 scripts/luminary-forge/forge.py collect Q16397 \
  --engines wikidata,wikipedia,openlibrary,youtube \
  --extra-evidence scripts/luminary-forge/evidence/Q16397-extra.json \
  --out scripts/luminary-forge/evidence/Q16397.json
```

Add `--check-links` to verify URLs via `HEAD` (with `GET` fallback). Optional `codex` and `deepseek` (`qiaomu-ds-search`) engines are invoked only when installed.

### 3. Validate a V4 monograph

```bash
python3 scripts/luminary-forge/forge.py validate scripts/luminary-forge/people/Q16397.json
python3 scripts/luminary-forge/forge.py validate scripts/luminary-forge/people/Q16397.json \
  --evidence scripts/luminary-forge/evidence/Q16397.json
```

Checks:
- Required V4 fields, valid `QID`, `domain`, `status`, `timeline >= 6`, `officialSources` incl. Wikipedia
- `dossier`: 4 `metrics`, `>= 2` summary paragraphs, `>= 4` `mentalModels`, `flowchart LR|TD` Mermaid with double-quoted node labels and no HTML tags, `>= 4` `featureChapters` with `>= 2` illustrated chapters (`imageUrl` + `imageCaption`)
- Blocks AI clichés (`传奇一生`, `颠覆性`, `深刻影响`, `赋能`, `不仅是.*更是`, `毋庸置疑`, `史无前例`)
- When `--evidence` is passed, requires every URL in `officialSources`, `items`, `dossier.sourceUrl`, and chapter `imageUrl` to be in the normalized evidence whitelist (or baseline `wikidata.org` / `wikipedia.org` / `wikimedia.org` domains)

### 4. Build distribution output

```bash
python3 scripts/luminary-forge/forge.py build-dist \
  --catalog ext/sip-native/assets/luminaries-catalog.json \
  --extra-dir scripts/luminary-forge/people \
  --out-dir scripts/luminary-forge/dist \
  --mirror-assets \
  --asset-base-url https://rss.qiaomu.ai/api/luminaries/assets \
  --local-avatars-dir ext/sip-native/assets/luminary-avatars
```

Reads verified official QIDs from `scripts/luminary-forge/official-qids.json` and emits:
- `dist/index.json`
- `dist/people/{qid}.json`
- `dist/objects/{sha256}.json` (canonical immutable `dossier` objects)
- `dist/catalog.json` (backwards-compatible `LuminaryCatalogFile` projection)
- `dist/assets/{qid}/{avatar|ch-N}.{ext}` (when `--mirror-assets` is enabled; validates image magic bytes, rewrites URLs before hashing, and reports `assetStats`; failed remote downloads keep their original URL and are listed in `assetStats.failures`)

### 5. Check community wishlist

```bash
python3 scripts/luminary-forge/forge.py wishlist --origin https://rss.qiaomu.ai --limit 50
```

## Tests

```bash
python3 -m unittest discover -s scripts/luminary-forge/tests -v
```
