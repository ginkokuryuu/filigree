export type Migration = { version: number; up: (sql: SqlStorage) => void };

// PRAGMA user_version is rejected in Durable Object SQLite (SQLITE_AUTH on read and write), so the
// version lives in `meta` under this key. A missing `meta` table means version 0.
export const SCHEMA_VERSION_KEY = "schema_version";

export function readVersion(sql: SqlStorage): number {
  const hasMeta =
    sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray().length > 0;
  if (!hasMeta) return 0;
  const row = sql
    .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", SCHEMA_VERSION_KEY)
    .toArray()[0];
  return row ? Number(row.value) : 0;
}

/**
 * Runs every pending migration and the version write in one transaction, so a failure leaves the
 * version and every table as they were. `migrations` must be strictly ascending by version (checked:
 * a duplicate or out-of-order version throws before anything runs), and version 1 must create `meta`.
 */
export function migrate(
  storage: DurableObjectStorage,
  migrations: readonly Migration[],
): { from: number; to: number } {
  migrations.forEach((m, i) => {
    const previous = migrations[i - 1];
    if (previous !== undefined && m.version <= previous.version) {
      throw new Error(`migrations must be strictly ascending: version ${m.version} follows ${previous.version}`);
    }
  });
  const sql = storage.sql;
  const from = readVersion(sql);
  const pending = migrations.filter((m) => m.version > from);
  if (pending.length === 0) return { from, to: from };
  const to = pending[pending.length - 1]!.version;
  storage.transactionSync(() => {
    for (const m of pending) m.up(sql);
    sql.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      SCHEMA_VERSION_KEY,
      String(to),
    );
  });
  return { from, to };
}
