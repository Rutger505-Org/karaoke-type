/**
 * One-off move of the SQLite database to PostgreSQL, run by the migrate init container after the migrations.
 * Copies everything in one transaction, reads it back and compares every value: any difference rolls back and
 * fails the deploy. The SQLite files are only read, from a copy.
 *
 * SQLITE_IMPORT_PATH: the SQLite file; not set (previews, local) = nothing to do.
 */
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";

type Value = string | number | boolean | Date | null;
type Column = { table: string; name: string; type: string; identity: boolean };

const log = (message: string) => console.log(`[import-sqlite] ${message}`);

const source = process.env.SQLITE_IMPORT_PATH;
if (!source) {
  log("no SQLITE_IMPORT_PATH, nothing to import");
  process.exit(0);
}
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

const pg = postgres(url, { max: 1, onnotice: () => undefined });
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** SQLite stores booleans as 0/1 and timestamps as Unix seconds. */
function convert(value: unknown, column: Column): Value {
  const where = `${column.table}.${column.name}`;
  if (value === null) return null;
  switch (column.type) {
    case "boolean":
      if (value !== 0 && value !== 1) throw new Error(`${where}: not a boolean`);
      return value === 1;
    case "timestamp with time zone":
      if (typeof value !== "number" || !Number.isInteger(value)) throw new Error(`${where}: not a timestamp`);
      return new Date(value * 1000);
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value)) throw new Error(`${where}: not an integer`);
      return value;
    case "double precision":
      if (typeof value !== "number") throw new Error(`${where}: not a number`);
      return value;
    case "json":
      if (typeof value !== "string") throw new Error(`${where}: not JSON`);
      JSON.parse(value);
      return value;
    case "text":
      if (typeof value !== "string") throw new Error(`${where}: not text`);
      return value;
    default:
      throw new Error(`${where}: no conversion for ${column.type}`);
  }
}

const comparable = (value: unknown) => (value instanceof Date ? value.toISOString() : value);
const rowKey = (row: readonly unknown[]) => JSON.stringify(row.map(comparable));

/** Referenced tables first. */
function byReference(tables: string[], references: { table: string; target: string }[]): string[] {
  const sorted: string[] = [];
  const visit = (table: string, path: string[]) => {
    if (sorted.includes(table)) return;
    if (path.includes(table)) throw new Error(`circular references: ${[...path, table].join(" -> ")}`);
    for (const { target } of references.filter((r) => r.table === table && r.target !== table)) {
      visit(target, [...path, table]);
    }
    sorted.push(table);
  };
  for (const table of tables) visit(table, []);
  return sorted;
}

const directory = mkdtempSync(join(tmpdir(), "import-sqlite-"));
try {
  await pg.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(1)`;
    await tx`create table if not exists drizzle.sqlite_import (imported_at timestamptz not null default now(), rows json not null)`;
    const [done] = await tx`select imported_at from drizzle.sqlite_import`;
    if (done) {
      log(`already imported at ${(done.imported_at as Date).toISOString()}, skipping`);
      return;
    }

    if (!existsSync(source)) throw new Error(`${source} does not exist`);
    // With its write-ahead log: the last changes may only be in there.
    const copy = join(directory, "db.sqlite");
    copyFileSync(source, copy);
    if (existsSync(`${source}-wal`)) copyFileSync(`${source}-wal`, `${copy}-wal`);
    const sqlite = new Database(copy);
    const integrity = sqlite.query("PRAGMA integrity_check").values().flat();
    if (integrity.join() !== "ok") throw new Error(`integrity check failed: ${integrity.join("; ")}`);

    const columns = await tx<Column[]>`
      select c.table_name as table, c.column_name as name, c.data_type as type, c.is_identity = 'YES' as identity
      from information_schema.columns c join information_schema.tables t using (table_schema, table_name)
      where c.table_schema = 'public' and t.table_type = 'BASE TABLE' order by c.table_name, c.ordinal_position`;
    const references = await tx<{ table: string; target: string }[]>`
      select conrelid::regclass::text as table, confrelid::regclass::text as target from pg_constraint
      where contype = 'f' and connamespace = 'public'::regnamespace`;
    const unquoted = references.map((r) => ({ table: r.table.replaceAll('"', ""), target: r.target.replaceAll('"', "") }));

    const tables = [...new Set(columns.map((column) => column.table))];
    const sourceTables = sqlite
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '__drizzle_migrations'")
      .values()
      .flat() as string[];
    const difference = [...new Set(tables).symmetricDifference(new Set(sourceTables))];
    if (difference.length) throw new Error(`tables only on one side: ${difference.join(", ")}`);

    // What the migrations filled in (defaults) is in the SQLite data too, possibly changed since.
    await tx.unsafe(`truncate ${tables.map(quote).join(", ")}`);

    const counts: Record<string, number> = {};
    for (const table of byReference(tables, unquoted)) {
      const own = columns.filter((column) => column.table === table);
      const names = own.map((column) => column.name);
      const sourceNames = sqlite.query(`SELECT name FROM pragma_table_info(?)`).values(table).flat() as string[];
      const missing = [...new Set(names).symmetricDifference(new Set(sourceNames))];
      if (missing.length) throw new Error(`${table}: columns only on one side: ${missing.join(", ")}`);

      const list = names.map(quote).join(", ");
      const rows = sqlite
        .query(`SELECT ${list} FROM ${quote(table)} ORDER BY rowid`)
        .values()
        .map((row) => row.map((value, index) => convert(value, own[index])));

      // Text casts keep JSON exactly as it was written.
      const cast = own.map((column) => (column.type === "json" ? "::text::json" : ""));
      for (const row of rows) {
        const placeholders = row.map((_, index) => `$${index + 1}${cast[index]}`).join(", ");
        await tx.unsafe(`insert into ${quote(table)} (${list}) values (${placeholders})`, row);
      }

      const readable = own.map((column) => (column.type === "json" ? `${quote(column.name)}::text` : quote(column.name)));
      const stored: unknown[][] = await tx.unsafe(`select ${readable.join(", ")} from ${quote(table)}`).values();
      const expected = rows.map(rowKey).sort();
      const actual = stored.map(rowKey).sort();
      if (expected.length !== actual.length) throw new Error(`${table}: ${expected.length} rows became ${actual.length}`);
      const wrong = expected.findIndex((row, index) => row !== actual[index]);
      if (wrong !== -1) throw new Error(`${table}: a row differs after the copy`);

      // Continue after the highest id ever used, also of a deleted row.
      const identity = own.find((column) => column.identity);
      if (identity) {
        const used = sqlite.query("SELECT seq FROM sqlite_sequence WHERE name = ?").values(table)[0]?.[0] as number | undefined;
        if (used) {
          await tx.unsafe(`select setval(pg_get_serial_sequence($1, $2), $3::bigint)`, [quote(table), identity.name, used]);
        }
      }
      counts[table] = rows.length;
    }
    sqlite.close();
    await tx`insert into drizzle.sqlite_import (rows) values (${JSON.stringify(counts)}::text::json)`;
    log(`copied and compared: ${JSON.stringify(counts)}`);
  });
} finally {
  rmSync(directory, { recursive: true, force: true });
  await pg.end();
}
