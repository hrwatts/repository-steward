import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import Database from "better-sqlite3";
import { Pool } from "pg";

import {
  digestPublicationPlanSchema,
  publicationRecordSchema,
  rawSourceSnapshotSchema,
  type DigestPublicationPlan,
  type PublicationRecord,
  type RawSourceSnapshot,
} from "../../shared-types/src/index.js";

export interface DigestStore {
  initialize(): Promise<void>;
  saveSnapshots(snapshots: RawSourceSnapshot[]): Promise<void>;
  loadSnapshots(responseSha256: string[]): Promise<RawSourceSnapshot[]>;
  savePlan(publicationKey: string, plan: DigestPublicationPlan): Promise<void>;
  loadPlan(publicationKey: string): Promise<DigestPublicationPlan | null>;
  savePublication(record: PublicationRecord): Promise<void>;
  loadPublication(publicationKey: string): Promise<PublicationRecord | null>;
  listPublications(limit?: number): Promise<PublicationRecord[]>;
  loadPublishedItemIds(repository: string): Promise<Set<string>>;
  loadPublishedItems(repository: string): Promise<Map<string, string>>;
  recordWebhookDelivery(deliveryId: string, eventName: string, payload: unknown): Promise<boolean>;
  markWebhookProcessed(deliveryId: string): Promise<void>;
  close(): Promise<void>;
}

const SQLITE_SCHEMA = `
CREATE TABLE IF NOT EXISTS digest_archive (
  publication_key TEXT PRIMARY KEY,
  checkpoint TEXT NOT NULL,
  accepted_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS digest_source_snapshots (
  response_sha256 TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  source_type TEXT NOT NULL,
  retrieved_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS digest_plans (
  publication_key TEXT PRIMARY KEY,
  repository TEXT NOT NULL,
  logical_date TEXT NOT NULL,
  plan_sha256 TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS digest_publications (
  publication_key TEXT PRIMARY KEY,
  repository TEXT NOT NULL,
  logical_date TEXT NOT NULL,
  state TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS digest_publications_repository_state
  ON digest_publications(repository, state);
CREATE TABLE IF NOT EXISTS digest_webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,
  event_name TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  received_at TEXT NOT NULL,
  processed_at TEXT
);
`;

const POSTGRES_SCHEMA = `
CREATE TABLE IF NOT EXISTS digest_source_snapshots (
  response_sha256 TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  source_type TEXT NOT NULL,
  retrieved_at TIMESTAMPTZ NOT NULL,
  payload_json JSONB NOT NULL
);
CREATE TABLE IF NOT EXISTS digest_plans (
  publication_key TEXT PRIMARY KEY,
  repository TEXT NOT NULL,
  logical_date DATE NOT NULL,
  plan_sha256 TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS digest_publications (
  publication_key TEXT PRIMARY KEY,
  repository TEXT NOT NULL,
  logical_date DATE NOT NULL,
  state TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  payload_json JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS digest_publications_repository_state
  ON digest_publications(repository, state);
CREATE TABLE IF NOT EXISTS digest_webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,
  event_name TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL,
  processed_at TIMESTAMPTZ
);
`;

export class SqliteDigestStore implements DigestStore {
  private readonly database: any;

  public constructor(filePath: string) {
    mkdirSync(dirname(filePath), { recursive: true });
    this.database = new Database(filePath);
  }

  public async initialize(): Promise<void> {
    this.database.exec(SQLITE_SCHEMA);
    this.database.pragma("journal_mode = WAL");
  }

  public async saveSnapshots(snapshots: RawSourceSnapshot[]): Promise<void> {
    const statement = this.database.prepare(`INSERT OR IGNORE INTO digest_source_snapshots
      (response_sha256, source_id, source_type, retrieved_at, payload_json) VALUES (?, ?, ?, ?, ?)`);
    const transaction = this.database.transaction(() => {
      for (const value of snapshots) {
        const snapshot = rawSourceSnapshotSchema.parse(value);
        statement.run(snapshot.response_sha256, snapshot.source_id, snapshot.source_type, snapshot.retrieved_at, JSON.stringify(snapshot));
      }
    });
    transaction();
  }

  public async loadSnapshots(responseSha256: string[]): Promise<RawSourceSnapshot[]> {
    const statement = this.database.prepare("SELECT payload_json FROM digest_source_snapshots WHERE response_sha256 = ?");
    return responseSha256.map((digest) => {
      const row = statement.get(digest) as { payload_json: string } | undefined;
      if (!row) throw new Error(`Digest source snapshot is missing: ${digest}`);
      return rawSourceSnapshotSchema.parse(JSON.parse(row.payload_json) as unknown);
    });
  }

  public async savePlan(publicationKey: string, value: DigestPublicationPlan): Promise<void> {
    const plan = digestPublicationPlanSchema.parse(value);
    this.database.prepare(`INSERT INTO digest_plans
      (publication_key, repository, logical_date, plan_sha256, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(publication_key) DO UPDATE SET
      plan_sha256=excluded.plan_sha256, payload_json=excluded.payload_json`).run(
        publicationKey, plan.repository, plan.logical_date, plan.plan_sha256, JSON.stringify(plan), new Date().toISOString(),
      );
  }

  public async loadPlan(publicationKey: string): Promise<DigestPublicationPlan | null> {
    const row = this.database.prepare("SELECT payload_json FROM digest_plans WHERE publication_key = ?").get(publicationKey) as { payload_json: string } | undefined;
    return row ? digestPublicationPlanSchema.parse(JSON.parse(row.payload_json) as unknown) : null;
  }

  public async savePublication(value: PublicationRecord): Promise<void> {
    const record = publicationRecordSchema.parse(value);
    this.database.prepare(`INSERT INTO digest_publications
      (publication_key, repository, logical_date, state, updated_at, payload_json)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(publication_key) DO UPDATE SET
      state=excluded.state, updated_at=excluded.updated_at, payload_json=excluded.payload_json`).run(
        record.publication_key, record.repository, record.logical_date, record.state, record.updated_at, JSON.stringify(record),
      );
  }

  public async loadPublication(publicationKey: string): Promise<PublicationRecord | null> {
    const row = this.database.prepare("SELECT payload_json FROM digest_publications WHERE publication_key = ?").get(publicationKey) as { payload_json: string } | undefined;
    return row ? publicationRecordSchema.parse(JSON.parse(row.payload_json) as unknown) : null;
  }

  public async listPublications(limit = 100): Promise<PublicationRecord[]> {
    const rows = this.database.prepare("SELECT payload_json FROM digest_publications ORDER BY updated_at DESC LIMIT ?").all(limit) as Array<{ payload_json: string }>;
    return rows.map((row) => publicationRecordSchema.parse(JSON.parse(row.payload_json) as unknown));
  }

  public async loadPublishedItemIds(repository: string): Promise<Set<string>> {
    return new Set((await this.loadPublishedItems(repository)).keys());
  }

  public async loadPublishedItems(repository: string): Promise<Map<string, string>> {
    const rows = this.database.prepare(`SELECT p.payload_json, a.accepted_json FROM digest_publications d
      LEFT JOIN digest_plans p ON d.publication_key=p.publication_key
      LEFT JOIN digest_archive a ON d.publication_key=a.publication_key
      WHERE d.repository=? AND d.state='merged' ORDER BY d.logical_date`).all(repository) as
      Array<{ payload_json: string | null; accepted_json: string | null }>;
    const history = new Map<string, string>();
    for (const row of rows) {
      if (row.accepted_json) {
        for (const [id, digest] of JSON.parse(row.accepted_json)) history.set(id, digest);
      } else if (row.payload_json) {
        for (const [id, digest] of itemMetadataFromPlans([row.payload_json])) history.set(id, digest);
      } else throw new Error("Missing merged digest evidence.");
    }
    return history;
  }

  public async recordWebhookDelivery(deliveryId: string, eventName: string, payload: unknown): Promise<boolean> {
    const result = this.database.prepare(`INSERT OR IGNORE INTO digest_webhook_deliveries
      (delivery_id, event_name, payload_json, received_at) VALUES (?, ?, ?, ?)`).run(
        deliveryId, eventName, JSON.stringify(payload), new Date().toISOString(),
      ) as { changes: number };
    return result.changes === 1;
  }

  public async markWebhookProcessed(deliveryId: string): Promise<void> {
    this.database.prepare("UPDATE digest_webhook_deliveries SET processed_at=? WHERE delivery_id=?").run(new Date().toISOString(), deliveryId);
  }

  public async close(): Promise<void> { this.database.close(); }
}

export class PostgresDigestStore implements DigestStore {
  private readonly pool: Pool;
  public constructor(databaseUrl: string) { this.pool = new Pool({ connectionString: databaseUrl }); }
  public async initialize(): Promise<void> { await this.pool.query(POSTGRES_SCHEMA); }
  public async saveSnapshots(values: RawSourceSnapshot[]): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const value of values) {
        const snapshot = rawSourceSnapshotSchema.parse(value);
        await client.query(`INSERT INTO digest_source_snapshots
          (response_sha256, source_id, source_type, retrieved_at, payload_json) VALUES ($1,$2,$3,$4,$5::jsonb)
          ON CONFLICT(response_sha256) DO NOTHING`, [snapshot.response_sha256, snapshot.source_id, snapshot.source_type, snapshot.retrieved_at, JSON.stringify(snapshot)]);
      }
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  }
  public async loadSnapshots(responseSha256: string[]): Promise<RawSourceSnapshot[]> {
    const snapshots: RawSourceSnapshot[] = [];
    for (const digest of responseSha256) {
      const result = await this.pool.query<{ payload_json: unknown }>(
        "SELECT payload_json FROM digest_source_snapshots WHERE response_sha256=$1",
        [digest],
      );
      if (!result.rows[0]) throw new Error(`Digest source snapshot is missing: ${digest}`);
      snapshots.push(rawSourceSnapshotSchema.parse(result.rows[0].payload_json));
    }
    return snapshots;
  }
  public async savePlan(publicationKey: string, value: DigestPublicationPlan): Promise<void> {
    const plan = digestPublicationPlanSchema.parse(value);
    await this.pool.query(`INSERT INTO digest_plans
      (publication_key, repository, logical_date, plan_sha256, payload_json, created_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6)
      ON CONFLICT(publication_key) DO UPDATE SET plan_sha256=EXCLUDED.plan_sha256,payload_json=EXCLUDED.payload_json`,
      [publicationKey, plan.repository, plan.logical_date, plan.plan_sha256, JSON.stringify(plan), new Date().toISOString()]);
  }
  public async loadPlan(publicationKey: string): Promise<DigestPublicationPlan | null> {
    const result = await this.pool.query<{ payload_json: unknown }>("SELECT payload_json FROM digest_plans WHERE publication_key=$1", [publicationKey]);
    return result.rows[0] ? digestPublicationPlanSchema.parse(result.rows[0].payload_json) : null;
  }
  public async savePublication(value: PublicationRecord): Promise<void> {
    const record = publicationRecordSchema.parse(value);
    await this.pool.query(`INSERT INTO digest_publications
      (publication_key, repository, logical_date, state, updated_at, payload_json) VALUES ($1,$2,$3,$4,$5,$6::jsonb)
      ON CONFLICT(publication_key) DO UPDATE SET state=EXCLUDED.state,updated_at=EXCLUDED.updated_at,payload_json=EXCLUDED.payload_json`,
      [record.publication_key, record.repository, record.logical_date, record.state, record.updated_at, JSON.stringify(record)]);
  }
  public async loadPublication(publicationKey: string): Promise<PublicationRecord | null> {
    const result = await this.pool.query<{ payload_json: unknown }>("SELECT payload_json FROM digest_publications WHERE publication_key=$1", [publicationKey]);
    return result.rows[0] ? publicationRecordSchema.parse(result.rows[0].payload_json) : null;
  }
  public async listPublications(limit = 100): Promise<PublicationRecord[]> {
    const result = await this.pool.query<{ payload_json: unknown }>("SELECT payload_json FROM digest_publications ORDER BY updated_at DESC LIMIT $1", [limit]);
    return result.rows.map((row) => publicationRecordSchema.parse(row.payload_json));
  }
  public async loadPublishedItemIds(repository: string): Promise<Set<string>> {
    const result = await this.pool.query<{ payload_json: unknown }>(`SELECT p.payload_json FROM digest_plans p
      INNER JOIN digest_publications d ON d.publication_key=p.publication_key
      WHERE d.repository=$1 AND d.state='merged'`, [repository]);
    return itemIdsFromPlans(result.rows.map((row) => JSON.stringify(row.payload_json)));
  }
  public async loadPublishedItems(repository: string): Promise<Map<string, string>> {
    const result = await this.pool.query<{ payload_json: unknown }>(`SELECT p.payload_json FROM digest_plans p
      INNER JOIN digest_publications d ON d.publication_key=p.publication_key
      WHERE d.repository=$1 AND d.state='merged'`, [repository]);
    return itemMetadataFromPlans(result.rows.map((row) => JSON.stringify(row.payload_json)));
  }
  public async recordWebhookDelivery(deliveryId: string, eventName: string, payload: unknown): Promise<boolean> {
    const result = await this.pool.query<{ delivery_id: string }>(`INSERT INTO digest_webhook_deliveries
      (delivery_id,event_name,payload_json,received_at) VALUES ($1,$2,$3::jsonb,$4)
      ON CONFLICT(delivery_id) DO NOTHING RETURNING delivery_id`, [deliveryId, eventName, JSON.stringify(payload), new Date().toISOString()]);
    return result.rows.length === 1;
  }
  public async markWebhookProcessed(deliveryId: string): Promise<void> {
    await this.pool.query("UPDATE digest_webhook_deliveries SET processed_at=$1 WHERE delivery_id=$2", [new Date().toISOString(), deliveryId]);
  }
  public async close(): Promise<void> { await this.pool.end(); }
}

export function createDigestStore(databaseUrl?: string): DigestStore {
  if (databaseUrl?.startsWith("postgres")) return new PostgresDigestStore(databaseUrl);
  return new SqliteDigestStore(databaseUrl?.replace(/^sqlite:(?:\/\/)?/, "") || ".data/repository-steward.db");
}

function itemIdsFromPlans(payloads: string[]): Set<string> {
  const result = new Set<string>();
  for (const payload of payloads) {
    const plan = digestPublicationPlanSchema.parse(JSON.parse(payload) as unknown);
    for (const decision of plan.decisions) if (decision.accepted) result.add(decision.item.stable_id);
  }
  return result;
}

function itemMetadataFromPlans(payloads: string[]): Map<string, string> {
  const result = new Map<string, string>();
  for (const payload of payloads) {
    const plan = digestPublicationPlanSchema.parse(JSON.parse(payload) as unknown);
    for (const decision of plan.decisions) {
      if (decision.accepted) result.set(decision.item.stable_id, decision.item.metadata_sha256);
    }
  }
  return result;
}
