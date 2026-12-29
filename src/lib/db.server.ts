import postgres from "postgres";
import { MIGRATIONS } from "./migrations.server";

let client: postgres.Sql | undefined;
let schemaReady: Promise<void> | undefined;

export function databaseUrl(): string {
  const url = process.env["DATABASE_URL"]?.trim();
  if (!url) throw new Error("DATABASE_URL is not set");
  return url;
}

function db(): postgres.Sql {
  if (!client) {
    client = postgres(databaseUrl(), {
      max: 5,
      idle_timeout: 20,
      connect_timeout: 10,
      onnotice: () => undefined,
    });
  }
  return client;
}

/** Applies pending migrations once per process. Retries on the next call after a failure. */
export async function ensureSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = migrate().catch((error) => {
      schemaReady = undefined;
      throw error;
    });
  }
  return schemaReady;
}

async function migrate(): Promise<void> {
  const sql = db();
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(817263541)`;
    await tx`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `;
    const applied = await tx<{ id: string }[]>`SELECT id FROM schema_migrations`;
    const done = new Set(applied.map((row) => row.id));
    for (const migration of MIGRATIONS) {
      if (done.has(migration.id)) continue;
      await tx.unsafe(migration.sql);
      await tx`INSERT INTO schema_migrations (id) VALUES (${migration.id})`;
    }
  });
}

/** The shared Postgres client, with the schema guaranteed to exist. Call only on the server. */
export async function getSql(): Promise<postgres.Sql> {
  const sql = db();
  await ensureSchema();
  return sql;
}

export async function closeDb(): Promise<void> {
  if (client) {
    await client.end({ timeout: 5 });
    client = undefined;
    schemaReady = undefined;
  }
}

/* ---------- row helpers: Postgres values to the app's JSON shapes ---------- */

export const toText = (value: unknown): string =>
  value instanceof Date ? value.toISOString() : String(value);
export const toNumber = (value: unknown): number => Number(value ?? 0);
export const toNumberOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);

export function jsonValue(value: unknown): unknown {
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}
