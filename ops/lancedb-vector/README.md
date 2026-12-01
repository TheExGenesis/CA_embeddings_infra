# LanceDB vector backend

LanceDB serves cosine vector searches without changing the public
`POST /embeddings/search` contract. The canonical tweet ClickHouse database is
used only for read-only result hydration and policy filtering; it contains no
vector index and receives no vector writes.

## Production contract

- Lance table: `vectors`
- Columns: `id UInt64`, `vector FixedSizeList<Float16>[1024]`
- Index: cosine `IVF_RQ`, one bit per dimension, 4,096 partitions
- Scalar index: `BTree` on `id` for point reads, upserts, and deletes
- Search: 64 IVF probes and refinement factor 2
- Automatic optimization: enabled outside historical bulk loads. Rows the
  vector index does not cover are brute-force scanned on every search; a
  4 million row tail made each search take about 20 s. The API seeds its
  optimize backlog from the index's unindexed-row count, so restarts do not
  reset it.
- Payloads and policy: hydrated from canonical tweet projections in ClickHouse
- Filtered vector searches: a `username` or `account_id` match searches only
  that member's tweets (exact distances up to 20,000 tweets, prefiltered IVF
  above), so it returns k results whenever the member has k. Other filters
  use a bounded Lance candidate search, then canonical metadata filtering.
- Inserts and deletes: LanceDB only
- Index maintenance: background `optimize()` after 100,000 modified rows or
  1,000 mutation operations, then deletes versions older than
  `LANCEDB_OPTIMIZE_RETAIN_HOURS` (default 1). LanceDB 0.37.1 compacts (which
  can copy the indexes), then deletes old versions, then updates the indexes
  (a second copy). In production that is about 7 GiB per optimize, and a burst
  can run one every 7 to 10 minutes. On 2026-11-18 the 24-hour setting filled
  the disk. Compaction then failed, so cleanup never ran.
- Disk check: an optimize does not start with less than
  `LANCEDB_OPTIMIZE_MIN_FREE_GIB` (default 30) free. It logs an error, counts
  `lancedb_optimize_total{status="skipped_low_disk"}` and keeps the backlog. The
  next mutation tries again. Nothing is freed automatically while it is
  skipping, so alert on this metric and on free disk space.
- Concurrency: exactly one writable API container may mount the local database

Set:

```text
VECTOR_STORE=lancedb
LANCEDB_URI=/data/lancedb/db
LANCEDB_TABLE=vectors
LANCEDB_NPROBES=64
LANCEDB_REFINE_FACTOR=2
LANCEDB_AUTO_OPTIMIZE=true
TWEET_CLICKHOUSE_URL=http://127.0.0.1:18123
TWEET_CLICKHOUSE_DATABASE=community_archive
LANCEDB_OPTIMIZE_AFTER_ROWS=50000
LANCEDB_OPTIMIZE_AFTER_MUTATIONS=1000
LANCEDB_OPTIMIZE_RETAIN_HOURS=1
LANCEDB_OPTIMIZE_MIN_FREE_GIB=30
```

Use a read-only ClickHouse account for the `TWEET_CLICKHOUSE_*` settings. Mount
the volume that contains the `db` directory at `/data/lancedb` and make it
writable by the application user, UID/GID 1001.

New and historical canonical tweets are reconciled through the authenticated
API writer. The worker checks `/embeddings/exists`, requests paid embeddings
only for missing IDs, confirms each write, and persists its cursor before
advancing.

## Cutover gates

Do not cut over unless all of these pass against the full corpus:

1. The historical backfill cursor advances and the recent reconciler reports a
   fresh canonical ClickHouse watermark.
2. The active Lance index reports the expected type, distance, indexed rows,
   and an understood unindexed tail.
3. Representative text searches preserve the existing response shape and have
   strong top-10 agreement with ClickHouse without a qualitative regression.
4. Lance p95 search latency is no worse than ClickHouse under the same query
   set and concurrency.
5. Insert, delete, retrieve, threshold, payload suppression, vector inclusion,
   canonical hydration, and filtered-search smoke checks pass.

## Monitoring

The API exports:

- `lancedb_indexed_rows`
- `lancedb_unindexed_rows`
- `lancedb_optimize_total{status}`
- `lancedb_filtered_search_total`
- `lancedb_mutation_total{operation,status}`
- the existing search latency, operation, error, process RSS and vector-count
  metrics

Alert on ingestion staleness, growing unindexed rows, optimize errors, API
health failures, disk exhaustion, embedding spend, or a material p95 latency
regression. Host-level monitoring covers the API, LanceDB, memory, and disk;
source-host monitoring covers reconciliation freshness and spend.

## Rollback

Restore the previous application image while preserving the LanceDB volume,
then verify `/health`, one text search, and one retrieve request. The retired
vector ClickHouse volume is not a rollback target; it is rebuildable from the
canonical tweet corpus if a separate migration is ever required.
