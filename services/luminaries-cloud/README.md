# Sip Luminaries Cloud

Zero-cost Cloudflare Worker serving Sip Luminaries static profile data from R2 and collecting deduplicated profile demand votes in D1.

- Worker: `sip-luminaries-cloud`
- Route: `rss.qiaomu.ai/api/luminaries/*` (zone `qiaomu.ai`, leaves `rss.qiaomu.ai/*` untouched)
- R2 bucket: `sip-luminaries` (binding: `LUMINARIES_BUCKET`)
- D1 database: `sip-luminaries-demand` (binding: `DEMAND_DB`, ID: `fe3b86aa-623b-4e5f-87f2-fdcc2053bf6f`)

## Endpoints

All endpoints return CORS headers allowing `*` for `GET`, `POST`, and `OPTIONS`. Read endpoints also support `HEAD` and `If-None-Match` (`304 Not Modified`).

| Method | Path | Source | Cache-Control |
| --- | --- | --- | --- |
| `GET` | `/api/luminaries/health` | Built-in | `no-store` |
| `GET` | `/api/luminaries/index.json` | R2 `index.json` | `public, max-age=300, stale-while-revalidate=3600` |
| `GET` | `/api/luminaries/catalog.json` | R2 `catalog.json` | `public, max-age=300, stale-while-revalidate=3600` |
| `GET` | `/api/luminaries/people/:qid.json` | R2 `people/{qid}.json` (`^Q[1-9]\d{0,10}$`) | `public, max-age=3600, stale-while-revalidate=86400` |
| `GET` | `/api/luminaries/objects/:sha.json` | R2 `objects/{sha}.json` (`^[a-f0-9]{64}$`) | `public, max-age=31536000, immutable` |
| `GET` | `/api/luminaries/assets/*` | R2 `assets/...` (path traversal rejected) | `public, max-age=2592000, immutable` |
| `POST` | `/api/luminaries/demand` | D1 `demand_votes` + `demand_counts` | `no-store` |
| `GET` | `/api/luminaries/demand/top?limit=50&status=pending` | D1 `demand_counts` | `no-store` |

### `POST /api/luminaries/demand`

Request JSON:

```json
{ "qid": "Q42", "label": "Douglas Adams", "lang": "en", "deviceHash": "optional-client-id" }
```

Raw `deviceHash` values are never persisted; the Worker stores `SHA-256(deviceHash)` or falls back to `SHA-256(CF-Connecting-IP + "|" + User-Agent)`.

Response JSON:

```json
{ "ok": true, "qid": "Q42", "counted": true, "count": 1 }
```

## D1 Schema

Defined in [`schema.sql`](./schema.sql):

- `demand_counts(qid, label, lang, count, first_seen_at, last_seen_at, status)` with ranking index `(status, count DESC, last_seen_at DESC)`.
- `demand_votes(qid, device_hash, created_at)` with composite primary key `(qid, device_hash)` for deduplication.

## Deployment

Using Wrangler (run from `services/luminaries-cloud/`):

```bash
wrangler d1 execute sip-luminaries-demand --remote --file=schema.sql
wrangler deploy
```

## Free-Tier Architecture

- No external paid APIs, LLMs, or secret keys.
- Content-addressed objects (`objects/:sha.json`) and media assets (`assets/*`) are served directly from R2 with immutable cache headers.
- Demand aggregation uses SQLite-backed D1 with one-row-per-`(qid, device_hash)` deduplication.
