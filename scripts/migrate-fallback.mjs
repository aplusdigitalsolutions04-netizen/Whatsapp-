// Database updates without Prisma's separate "schema engine" program.
//
// `prisma migrate deploy` starts a second program (the schema engine). On hosting with tight thread / memory limits that program
// can be killed by the host ("exit null"), and then the app cannot start at all. This file does the same job with the database
// client the app already uses: it finds the updates that are not applied yet and runs their SQL, recording each one in
// _prisma_migrations exactly like Prisma does (so a normal `prisma migrate deploy` still agrees with the result).
// It only handles plain updates (CREATE / ALTER / INDEX). Anything else is refused and Prisma's own tool must be used.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

export const migrationNames = (root) => {
  const dir = path.join(root, "prisma", "migrations");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
};

/** SQL text -> separate statements (comment lines dropped). Plain migration files only. */
export function splitStatements(sql) {
  return String(sql)
    .split(/\r?\n/)
    .filter((l) => !/^\s*--/.test(l))
    .join("\n")
    .split(/;[ \t]*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** True when the file only holds statements this fallback can run safely. */
export const isPlainMigration = (sql) => !/\b(PRAGMA|TRIGGER|BEGIN|COMMIT|DROP\s+TABLE|RENAME)\b/i.test(sql);

/**
 * Names of the migrations that are not applied yet, or null when the database has no _prisma_migrations table
 * (a brand-new database: Prisma's own tool has to create it).
 */
export async function pendingMigrations(db, root) {
  let rows;
  try {
    rows = await db.$queryRawUnsafe("SELECT migration_name, finished_at, rolled_back_at FROM _prisma_migrations");
  } catch {
    return null;
  }
  const done = new Set(rows.filter((r) => r.finished_at && !r.rolled_back_at).map((r) => r.migration_name));
  return migrationNames(root).filter((n) => !done.has(n));
}

const RECORD_SQL =
  "INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name, logs, rolled_back_at, started_at, applied_steps_count) " +
  "VALUES (?, ?, CAST(strftime('%s','now') AS INTEGER) * 1000, ?, NULL, NULL, CAST(strftime('%s','now') AS INTEGER) * 1000, 1)";

/** Is this migration already recorded as finished? */
async function isApplied(db, name) {
  const rows = await db.$queryRawUnsafe("SELECT 1 AS x FROM _prisma_migrations WHERE migration_name = ? AND finished_at IS NOT NULL AND rolled_back_at IS NULL LIMIT 1", name);
  return rows.length > 0;
}

/** The error of a statement whose work is already in the database (the column / table / index exists): safe to skip when re-running a migration. */
const alreadyThere = (e) => /duplicate column name|already exists/i.test(String(e?.message ?? e));

/**
 * Runs the given pending migrations in order, each in one transaction together with its _prisma_migrations row.
 *
 * It is safe to run twice. Two copies of the app can start at the same moment (a restart during a redeploy) and both see the same
 * migration as pending: the one that is second would fail with "duplicate column name" and the app would stay on the "database could
 * not be prepared" page. So:
 *   - a migration that another copy recorded in the meantime is skipped;
 *   - a migration whose columns / tables are already there but was never recorded (a half-finished run) is completed: the statements that
 *     are already done are skipped one by one, the rest are run, and it is recorded.
 * Any other error (bad SQL, no permission) is still raised and nothing of that migration is kept.
 */
export async function applyMigrations(db, root, names) {
  let ran = 0;
  for (const name of names) {
    const file = path.join(root, "prisma", "migrations", name, "migration.sql");
    const raw = readFileSync(file);
    const sql = raw.toString("utf8");
    if (!isPlainMigration(sql)) throw new Error(`${name} is not a plain update (it redefines tables); it needs Prisma's own tool`);
    const checksum = createHash("sha256").update(raw).digest("hex");
    const statements = splitStatements(sql);
    if (await isApplied(db, name)) continue; // recorded by another copy since the list was made
    try {
      await db.$transaction(async (tx) => {
        for (const st of statements) await tx.$executeRawUnsafe(st);
        await tx.$executeRawUnsafe(RECORD_SQL, randomUUID(), checksum, name);
      });
      ran++;
    } catch (e) {
      if (await isApplied(db, name)) continue; // the other copy finished first
      if (!alreadyThere(e)) throw e;
      // complete a half-finished migration: skip what is already in place, run the rest, record it
      await db.$transaction(async (tx) => {
        for (const st of statements) {
          try {
            await tx.$executeRawUnsafe(st);
          } catch (err) {
            if (!alreadyThere(err)) throw err;
          }
        }
        await tx.$executeRawUnsafe(RECORD_SQL, randomUUID(), checksum, name);
      });
      ran++;
    }
  }
  return ran;
}

/** Opens the app's own database client (loaded from the project folder), runs fn(db), always closes it. */
export async function withDatabase(root, fn) {
  const require = createRequire(path.join(root, "package.json"));
  const { PrismaClient } = require("@prisma/client");
  const db = new PrismaClient();
  try {
    return await fn(db);
  } finally {
    await db.$disconnect().catch(() => undefined);
  }
}
