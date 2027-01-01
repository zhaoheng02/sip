CREATE TABLE IF NOT EXISTS demand_counts (
  qid TEXT PRIMARY KEY,
  label TEXT NOT NULL DEFAULT '',
  lang TEXT NOT NULL DEFAULT 'zh',
  count INTEGER NOT NULL DEFAULT 1,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
);
CREATE INDEX IF NOT EXISTS idx_demand_counts_rank ON demand_counts (status, count DESC, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS demand_votes (
  qid TEXT NOT NULL,
  device_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (qid, device_hash)
);
