import { statfs } from 'node:fs/promises';
import * as lancedb from '@lancedb/lancedb';
import type { Connection, Table } from '@lancedb/lancedb';
import type { IVectorStore } from '../interfaces/vector-store.interface.js';
import type {
  DatabaseConfig,
  EmbeddingVector,
  FieldCondition,
  Filter,
  FilterItem,
  SearchFilter,
  SearchQuery,
  SearchResult,
} from '../types/index.js';
import { createContextLogger } from '../observability/logger.js';
import {
  collectionIndexedPercentage,
  embeddingOperationDuration,
  lanceDbFilteredSearchTotal,
  lanceDbIndexedRows,
  lanceDbOptimizeTotal,
  lanceDbScalarIndexedRows,
  lanceDbScalarIndexRefreshTotal,
  lanceDbScalarUnindexedRows,
  lanceDbUnindexedRows,
  lanceDbMutationTotal,
  vectorCount,
  vectorStoreItemsProcessed,
  vectorStoreOperationsTotal,
} from '../observability/metrics.js';
import { TweetClickHouseStore, type AuthorScope } from './tweet-clickhouse-store.js';

type RetrievedPoint = {
  id: string;
  vector: number[];
  payload: { key: string; metadata?: Record<string, unknown> };
};

const NUMERIC_KEY = /^\d+$/;
const EXACT_AUTHOR_SEARCH_MAX_TWEETS = 20_000;

function parseNumericKey(key: string): string {
  if (!NUMERIC_KEY.test(key)) {
    throw new Error(`LanceDB vector keys must be unsigned integer strings; received ${key}`);
  }
  return key;
}

function sqlUInt64(key: string): string {
  return `CAST('${parseNumericKey(key)}' AS BIGINT UNSIGNED)`;
}

function sqlIds(ids: string[]): string {
  return ids.map(sqlUInt64).join(',');
}

function vectorValues(value: unknown): number[] {
  if (Array.isArray(value)) return value.map(Number);
  if (value && typeof value === 'object' && Symbol.iterator in value) {
    return Array.from(value as Iterable<unknown>, Number);
  }
  return [];
}

function isFieldCondition(value: FilterItem): value is FieldCondition {
  return typeof value === 'object' && value !== null && 'key' in value;
}

function metadataValue(metadata: Record<string, unknown>, key: string): unknown {
  return key.split('.').reduce<unknown>((value, part) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    return (value as Record<string, unknown>)[part];
  }, metadata);
}

function comparable(value: unknown): number | string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'number') return value;
  const numeric = Number(value);
  if (String(value).trim() !== '' && Number.isFinite(numeric)) return numeric;
  const timestamp = Date.parse(String(value));
  return Number.isNaN(timestamp) ? String(value) : timestamp;
}

function matchesField(metadata: Record<string, unknown>, condition: FieldCondition): boolean {
  const value = metadataValue(metadata, condition.key);
  if (condition.match) {
    if (condition.match.text !== undefined) {
      return String(value ?? '').toLocaleLowerCase().includes(condition.match.text.toLocaleLowerCase());
    }
    return String(value) === String(condition.match.value);
  }
  if (!condition.range) return false;
  const left = comparable(value);
  if (left === undefined) return false;
  const checks: boolean[] = [];
  for (const [operator, raw] of Object.entries(condition.range)) {
    const right = comparable(raw);
    if (right === undefined || typeof left !== typeof right) return false;
    if (operator === 'gt') checks.push(left > right);
    if (operator === 'gte') checks.push(left >= right);
    if (operator === 'lt') checks.push(left < right);
    if (operator === 'lte') checks.push(left <= right);
  }
  return checks.length > 0 && checks.every(Boolean);
}

function matchesClause(metadata: Record<string, unknown>, filter: Filter): boolean {
  const matches = (item: FilterItem) => isFieldCondition(item)
    ? matchesField(metadata, item)
    : matchesClause(metadata, item);
  if (filter.must?.some(item => !matches(item))) return false;
  if (filter.should?.length && !filter.should.some(matches)) return false;
  if (filter.must_not?.some(matches)) return false;
  return true;
}

function matchesFilter(metadata: Record<string, unknown>, filter: SearchFilter): boolean {
  const keys = Object.keys(filter);
  if (keys.some(key => key === 'must' || key === 'should' || key === 'must_not')) {
    return matchesClause(metadata, filter as Filter);
  }
  return Object.entries(filter).every(([key, raw]) => {
    const value = metadataValue(metadata, key);
    if (typeof raw === 'string') {
      const range = raw.match(/^(>=|<=|>|<)\s*(.+)$/);
      if (range) {
        const condition: FieldCondition = { key, range: { [range[1] === '>' ? 'gt' : range[1] === '>=' ? 'gte' : range[1] === '<' ? 'lt' : 'lte']: range[2] } };
        return matchesField(metadata, condition);
      }
      if (key === 'text' || key === 'original_text') return String(value ?? '').toLocaleLowerCase().includes(raw.toLocaleLowerCase());
    }
    return String(value) === String(raw);
  });
}

// Metadata a payload-free lookup still returns, so filters on it stay exact.
const TEXTLESS_METADATA_KEYS = new Set(['account_id', 'created_at', 'username', 'account_display_name', 'source', 'provider', 'model']);

function filterKeys(filter: SearchFilter): string[] {
  const keys = Object.keys(filter);
  if (!keys.some(key => key === 'must' || key === 'should' || key === 'must_not')) return keys;
  const clause = filter as Filter;
  return [...(clause.must ?? []), ...(clause.should ?? []), ...(clause.must_not ?? [])]
    .flatMap(item => isFieldCondition(item) ? [item.key] : filterKeys(item));
}

function authorScope(filter: SearchFilter): AuthorScope | undefined {
  const isAuthorKey = (key: string): key is AuthorScope['key'] => key === 'username' || key === 'account_id';
  const keys = Object.keys(filter);
  if (keys.some(key => key === 'must' || key === 'should' || key === 'must_not')) {
    const condition = (filter as Filter).must?.find(
      (item): item is FieldCondition => isFieldCondition(item) && isAuthorKey(item.key) && item.match?.value !== undefined,
    );
    return condition ? { key: condition.key as AuthorScope['key'], value: String(condition.match!.value) } : undefined;
  }
  const key = keys.find(isAuthorKey);
  const value = key ? (filter as Record<string, unknown>)[key] : undefined;
  return key && (typeof value === 'string' || typeof value === 'number') ? { key, value: String(value) } : undefined;
}

export class LanceDbVectorStore implements IVectorStore {
  private readonly uri: string;
  private readonly tableName: string;
  private readonly dimension: number;
  private readonly nprobes: number;
  private readonly refineFactor: number;
  private readonly autoOptimize: boolean;
  private readonly scalarIndexRefreshAfterRows: number;
  private readonly filterCandidates: number;
  private readonly optimizeAfterRows: number;
  private readonly optimizeAfterMutations: number;
  private readonly optimizeRetainMs: number;
  private readonly optimizeMinFreeGiB: number;
  private readonly tweets: TweetClickHouseStore;
  private connection?: Connection;
  private table?: Table;
  private modifiedRows = 0;
  private scalarModifiedRows = 0;
  private mutationOperations = 0;
  private optimizePromise?: Promise<void>;
  private lowDiskLogged = false;
  private scalarIndexRefreshPromise?: Promise<void>;

  constructor(config: DatabaseConfig) {
    if (!config.lancedb) throw new Error('LanceDB configuration is required');
    if (!config.tweetClickhouse) throw new Error('Canonical tweet ClickHouse configuration is required for LanceDB payloads');
    this.uri = config.lancedb.uri;
    this.tableName = config.lancedb.table;
    this.dimension = config.dimension;
    this.nprobes = Math.max(1, Math.floor(config.lancedb.nprobes));
    this.refineFactor = Math.max(1, Math.floor(config.lancedb.refineFactor));
    this.autoOptimize = config.lancedb.autoOptimize;
    this.scalarIndexRefreshAfterRows = Math.max(0, Math.floor(config.lancedb.scalarIndexRefreshAfterRows));
    this.filterCandidates = Math.max(1, Math.floor(config.tweetClickhouse.filterCandidates));
    this.optimizeAfterRows = Math.max(1, Math.floor(config.lancedb.optimizeAfterRows));
    this.optimizeAfterMutations = Math.max(1, Math.floor(config.lancedb.optimizeAfterMutations));
    this.optimizeRetainMs = Math.max(0, config.lancedb.optimizeRetainHours) * 3_600_000;
    this.optimizeMinFreeGiB = config.lancedb.optimizeMinFreeGiB;
    this.tweets = new TweetClickHouseStore(config);
  }

  private currentTable(): Table {
    if (!this.table) throw new Error('LanceDB vector store is not initialized');
    return this.table;
  }

  async initialize(): Promise<void> {
    await this.tweets.initialize();
    this.connection = await lancedb.connect(this.uri);
    this.table = await this.connection.openTable(this.tableName);
    const schema = await this.table.schema();
    const vectorField = schema.fields.find(field => field.name === 'vector');
    const listSize = (vectorField?.type as { listSize?: number } | undefined)?.listSize;
    if (!vectorField || listSize !== this.dimension) {
      throw new Error(`LanceDB table ${this.tableName} must contain a ${this.dimension}-dimension vector column`);
    }
    const indices = await this.table.listIndices();
    const vectorIndex = indices.find(index => index.columns.includes('vector'));
    if (!vectorIndex) throw new Error(`LanceDB table ${this.tableName} has no vector index`);
    await this.updateIndexMetrics();
    this.maybeOptimize();
  }

  private async updateIndexMetrics(): Promise<void> {
    const table = this.currentTable();
    const indices = await table.listIndices();
    const vectorIndex = indices.find(item => item.columns.includes('vector'));
    if (vectorIndex) {
      const stats = await table.indexStats(vectorIndex.name);
      if (stats) {
        lanceDbIndexedRows.set(stats.numIndexedRows);
        lanceDbUnindexedRows.set(stats.numUnindexedRows);
        // Unindexed rows are flat-scanned on every search, so the optimize
        // backlog is the index's view, not a counter that resets on restart.
        this.modifiedRows = Math.max(this.modifiedRows, stats.numUnindexedRows);
        const total = stats.numIndexedRows + stats.numUnindexedRows;
        collectionIndexedPercentage.set(
          { collection: this.tableName },
          total === 0 ? 100 : (stats.numIndexedRows / total) * 100,
        );
      }
    }
    const scalarIndex = indices.find(item => item.columns.length === 1 && item.columns[0] === 'id');
    if (scalarIndex) {
      const stats = await table.indexStats(scalarIndex.name);
      if (stats) {
        lanceDbScalarIndexedRows.set(stats.numIndexedRows);
        lanceDbScalarUnindexedRows.set(stats.numUnindexedRows);
        this.scalarModifiedRows = Math.max(this.scalarModifiedRows, stats.numUnindexedRows);
      }
    }
  }

  private recordMutation(rows: number): void {
    this.scalarModifiedRows += rows;
    if (
      !this.autoOptimize &&
      this.scalarIndexRefreshAfterRows > 0 &&
      !this.scalarIndexRefreshPromise &&
      this.scalarModifiedRows >= this.scalarIndexRefreshAfterRows
    ) {
      this.scalarIndexRefreshPromise = this.refreshScalarIndexInBackground();
    }
    if (!this.autoOptimize) return;
    this.modifiedRows += rows;
    this.mutationOperations += 1;
    this.maybeOptimize();
  }

  private maybeOptimize(): void {
    if (
      this.autoOptimize &&
      !this.optimizePromise &&
      (this.modifiedRows >= this.optimizeAfterRows || this.mutationOperations >= this.optimizeAfterMutations)
    ) {
      this.optimizePromise = this.optimizeInBackground();
    }
  }

  private async refreshScalarIndexInBackground(): Promise<void> {
    const logger = createContextLogger({ operation: 'scalar_index_refresh', store: 'lancedb' });
    const rowsAtStart = this.scalarModifiedRows;
    try {
      await this.currentTable().createIndex('id', {
        config: lancedb.Index.btree(),
        replace: true,
        waitTimeoutSeconds: 3600,
      });
      this.scalarModifiedRows = Math.max(0, this.scalarModifiedRows - rowsAtStart);
      await this.updateIndexMetrics();
      lanceDbScalarIndexRefreshTotal.inc({ status: 'success' });
      logger.info({ rowsAtStart }, 'LanceDB id B-tree refresh completed');
    } catch (error) {
      lanceDbScalarIndexRefreshTotal.inc({ status: 'error' });
      logger.error({ error, rowsAtStart }, 'LanceDB id B-tree refresh failed');
    } finally {
      this.scalarIndexRefreshPromise = undefined;
    }
  }

  // Space this process can use, which excludes the blocks reserved for root.
  private async freeDiskGiB(): Promise<number> {
    if (this.optimizeMinFreeGiB === 0 || this.uri.includes('://')) return Infinity;
    const { bavail, bsize } = await statfs(this.uri);
    return (bavail * bsize) / 1024 ** 3;
  }

  private async optimizeInBackground(): Promise<void> {
    const logger = createContextLogger({ operation: 'optimize', store: 'lancedb' });
    const rowsAtStart = this.modifiedRows;
    const operationsAtStart = this.mutationOperations;
    try {
      const freeGiB = await this.freeDiskGiB();
      if (freeGiB < this.optimizeMinFreeGiB) {
        // Keep the backlog so a later mutation retries once space is freed.
        lanceDbOptimizeTotal.inc({ status: 'skipped_low_disk' });
        if (!this.lowDiskLogged) {
          logger.error({ freeGiB, minFreeGiB: this.optimizeMinFreeGiB }, 'LanceDB optimize skipped: not enough free disk space');
          this.lowDiskLogged = true;
        }
        return;
      }
      this.lowDiskLogged = false;
      await this.currentTable().optimize({ cleanupOlderThan: new Date(Date.now() - this.optimizeRetainMs) });
      this.modifiedRows = Math.max(0, this.modifiedRows - rowsAtStart);
      this.mutationOperations = Math.max(0, this.mutationOperations - operationsAtStart);
      await this.updateIndexMetrics();
      lanceDbOptimizeTotal.inc({ status: 'success' });
      logger.info('LanceDB optimize completed');
    } catch (error) {
      lanceDbOptimizeTotal.inc({ status: 'error' });
      logger.error({ error }, 'LanceDB optimize failed');
    } finally {
      this.optimizePromise = undefined;
    }
  }

  async insert(embeddings: EmbeddingVector[]): Promise<void> {
    if (!embeddings.length) return;
    for (const item of embeddings) {
      parseNumericKey(item.key);
      if (item.vector.length !== this.dimension) {
        throw new Error(`Vector dimension mismatch. Expected ${this.dimension}, got ${item.vector.length}`);
      }
    }
    const rows = embeddings.map(item => ({
      id: BigInt(item.key),
      vector: Array.from(item.vector, Number),
    }));
    try {
      await this.currentTable()
        .mergeInsert('id')
        .whenMatchedUpdateAll()
        .whenNotMatchedInsertAll()
        .execute(rows);
      lanceDbMutationTotal.inc({ operation: 'insert', status: 'success' });
    } catch (error) {
      lanceDbMutationTotal.inc({ operation: 'insert', status: 'error' });
      throw error;
    }
    this.recordMutation(rows.length);
    vectorStoreOperationsTotal.inc({ operation: 'insert', status: 'success' });
    vectorStoreItemsProcessed.inc({ operation: 'insert' }, rows.length);
  }

  async search(query: SearchQuery): Promise<SearchResult[]> {
    if (query.vector.length !== this.dimension) {
      throw new Error(`Vector dimension mismatch. Expected ${this.dimension}, got ${query.vector.length}`);
    }
    const timer = embeddingOperationDuration.startTimer({ operation: 'search' });
    const logger = createContextLogger({ operation: 'search', store: 'lancedb', k: query.k });
    try {
      const columns = ['id', '_distance', ...(query.with_vector ? ['vector'] : [])];
      const requested = Math.max(1, Math.floor(query.k));
      const author = query.filter ? authorScope(query.filter) : undefined;
      // An archive-wide shortlist rarely holds k tweets by one author, so
      // author-scoped searches run over that author's tweets only.
      const stages = { authorMs: 0, lanceMs: 0, hydrateMs: 0, passes: 0 };
      let started = performance.now();
      const authorIds = author ? await this.tweets.authorTweetIds(author) : undefined;
      stages.authorMs = Math.round(performance.now() - started);
      if (authorIds && authorIds.length === 0) {
        timer();
        return [];
      }
      const nearest = (limit: number) => this.currentTable()
        .vectorSearch(query.vector)
        .distanceType('cosine')
        .nprobes(this.nprobes)
        .refineFactor(this.refineFactor)
        .select(columns)
        .limit(limit);
      const candidates = async (limit: number): Promise<Record<string, unknown>[]> => {
        if (!authorIds) return nearest(limit).toArray();
        let search = nearest(limit).where(`id IN (${authorIds.map(parseNumericKey).join(',')})`);
        // Exact distances are cheaper than an index walk for small authors.
        if (authorIds.length <= EXACT_AUTHOR_SEARCH_MAX_TWEETS) search = search.bypassVectorIndex();
        return search.toArray();
      };
      const withText = (query.with_payload ?? true)
        || (query.filter !== undefined && filterKeys(query.filter).some(key => !TEXTLESS_METADATA_KEYS.has(key)));
      const resultsFrom = async (found: Record<string, unknown>[]): Promise<SearchResult[]> => {
        const results: SearchResult[] = [];
        const rows = query.threshold === undefined
          ? found
          : found.filter(row => 1 - Number(row._distance) >= query.threshold!);
        // Lookup cost grows with the number of ids, so hydrate the nearest
        // candidates first and reach further only when the gate drops some.
        const firstChunk = requested + Math.max(5, Math.ceil(requested * 0.2));
        for (const chunk of [rows.slice(0, firstChunk), rows.slice(firstChunk)]) {
          if (!chunk.length || results.length >= requested) break;
          // Canonical hydration is also the policy gate: absent, opted-out, and
          // tombstoned tweets never escape even when payload output is disabled.
          const payloads = await this.tweets.retrievePayloads(chunk.map(row => String(row.id)), { withText });
          const payloadById = new Map(payloads.map(payload => [payload.id, payload]));
          for (const row of chunk) {
            const id = String(row.id);
            const score = 1 - Number(row._distance);
            const payload = payloadById.get(id);
            if (!payload?.metadata) continue;
            if (query.filter && !matchesFilter(payload.metadata, query.filter)) continue;
            results.push({
              key: payload?.key ?? id,
              distance: score,
              ...((query.with_payload ?? true) && payload?.metadata ? { metadata: payload.metadata } : {}),
              ...(query.with_vector ? { vector: vectorValues(row.vector) } : {}),
            } satisfies SearchResult);
          }
        }
        return results.slice(0, requested);
      };
      let candidateLimit = authorIds
        ? requested * 2
        : query.filter
          ? Math.max(requested, this.filterCandidates)
          : Math.max(requested * 2, requested + 10);
      const pass = async (limit: number) => {
        stages.passes += 1;
        started = performance.now();
        const found = await candidates(limit);
        stages.lanceMs += Math.round(performance.now() - started);
        started = performance.now();
        const kept = await resultsFrom(found);
        stages.hydrateMs += Math.round(performance.now() - started);
        return [found, kept] as const;
      };
      let [rows, results] = await pass(candidateLimit);
      // The policy gate can drop many candidates (non-members' tweets are
      // indexed too); widen once rather than return fewer than k.
      const belowThreshold = query.threshold !== undefined && rows.length > 0
        && 1 - Number(rows[rows.length - 1]!._distance) < query.threshold;
      if (results.length < requested && rows.length >= candidateLimit && !belowThreshold) {
        candidateLimit *= 4;
        [rows, results] = await pass(candidateLimit);
      }
      if (query.filter) lanceDbFilteredSearchTotal.inc();
      const elapsed = timer();
      logger.info({ resultCount: results.length, queryTime: elapsed, ...stages, authorTweets: authorIds?.length }, 'Vector search completed');
      vectorStoreOperationsTotal.inc({ operation: 'search', status: 'success' });
      vectorStoreItemsProcessed.inc({ operation: 'search' }, results.length);
      return results;
    } catch (error) {
      timer();
      vectorStoreOperationsTotal.inc({ operation: 'search', status: 'error' });
      throw error;
    }
  }

  async delete(keys: string[]): Promise<void> {
    if (!keys.length) return;
    const ids = sqlIds(keys);
    try {
      await this.currentTable().delete(`id IN (${ids})`);
      lanceDbMutationTotal.inc({ operation: 'delete', status: 'success' });
    } catch (error) {
      lanceDbMutationTotal.inc({ operation: 'delete', status: 'error' });
      throw error;
    }
    this.recordMutation(keys.length);
  }

  async exists(key: string): Promise<boolean> {
    return (await this.currentTable().countRows(`id = ${sqlUInt64(key)}`)) > 0;
  }

  async existingKeys(keys: string[]): Promise<string[]> {
    if (!keys.length) return [];
    const ids = keys.map(parseNumericKey);
    const rows = await this.currentTable()
      .query()
      .where(`id IN (${sqlIds(ids)})`)
      .select(['id'])
      .toArray();
    return rows.map(row => String(row.id));
  }

  async retrievePoints(ids: string[]): Promise<RetrievedPoint[]> {
    if (!ids.length) return [];
    const numericIds = ids.map(parseNumericKey);
    const rows = await this.currentTable()
      .query()
      .where(`id IN (${sqlIds(numericIds)})`)
      .select(['id', 'vector'])
      .toArray();
    const payloads = await this.tweets.retrievePayloads(numericIds);
    const payloadById = new Map(payloads.map(payload => [payload.id, payload]));
    const rowById = new Map(rows.map(row => [String(row.id), row]));
    return numericIds.flatMap(id => {
      const row = rowById.get(id);
      if (!row) return [];
      const payload = payloadById.get(id);
      if (!payload?.metadata) return [];
      return [{
        id,
        vector: vectorValues(row.vector),
        payload: {
          key: payload?.key ?? id,
          ...(payload?.metadata ? { metadata: payload.metadata } : {}),
        },
      }];
    });
  }

  async getStats(): Promise<{ vectorCount: number; dbSize: string }> {
    const stats = await this.currentTable().stats();
    vectorCount.set(stats.numRows);
    await this.updateIndexMetrics();
    return {
      vectorCount: stats.numRows,
      dbSize: `${(stats.totalBytes / 1024 ** 3).toFixed(2)} GB`,
    };
  }

  async close(): Promise<void> {
    if (this.optimizePromise) await this.optimizePromise;
    if (this.scalarIndexRefreshPromise) await this.scalarIndexRefreshPromise;
    this.table?.close();
    this.connection?.close();
    await this.tweets.close();
    this.table = undefined;
    this.connection = undefined;
  }
}
