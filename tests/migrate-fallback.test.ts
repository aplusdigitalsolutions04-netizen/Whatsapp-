/* eslint-disable @typescript-eslint/no-explicit-any */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { applyMigrations, pendingMigrations } from "../scripts/migrate-fallback.mjs";

// A throw-away SQLite database and a throw-away migrations folder: the real database and the real migrations are never touched.
const require = createRequire(import.meta.url);
const { PrismaClient } = require("@prisma/client");
const dirs: string[] = [];
const dbs: any[] = [];
after(async () => {
  for (const d of dbs) await d.$disconnect().catch(() => undefined);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function setup(migrations: Record<string, string>) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mig-"));
  dirs.push(dir);
  for (const [name, sql] of Object.entries(migrations)) {
    mkdirSync(path.join(dir, "prisma", "migrations", name), { recursive: true });
    writeFileSync(path.join(dir, "prisma", "migrations", name, "migration.sql"), sql);
  }
  const url = `file:${path.join(dir, "t.sqlite").replaceAll("\\", "/")}`;
  const mk = () => {
    const d = new PrismaClient({ datasources: { db: { url } } });
    dbs.push(d);
    return d;
  };
  const db = mk();
  await db.$executeRawUnsafe(
    'CREATE TABLE "_prisma_migrations" ("id" TEXT PRIMARY KEY NOT NULL, "checksum" TEXT NOT NULL, "finished_at" DATETIME, "migration_name" TEXT NOT NULL, "logs" TEXT, "rolled_back_at" DATETIME, "started_at" DATETIME NOT NULL DEFAULT current_timestamp, "applied_steps_count" INTEGER UNSIGNED NOT NULL DEFAULT 0)',
  );
  await db.$executeRawUnsafe('CREATE TABLE "Thing" ("id" TEXT PRIMARY KEY NOT NULL)');
  return { dir, db, mk };
}

const ADD = `-- AlterTable
ALTER TABLE "Thing" ADD COLUMN "freightForward" REAL;
ALTER TABLE "Thing" ADD COLUMN "freightRto" REAL;
ALTER TABLE "Thing" ADD COLUMN "freightNote" TEXT;
`;
const NAME = "20261203100000_delhivery_freight";
const cols = async (db: any) => (await db.$queryRawUnsafe('PRAGMA table_info("Thing")')).map((c: any) => c.name).sort();
const records = async (db: any) => db.$queryRawUnsafe("SELECT migration_name FROM _prisma_migrations");

test("migration fallback: a normal pending migration is applied and recorded once", async () => {
  const { dir, db } = await setup({ [NAME]: ADD });
  assert.deepEqual(await pendingMigrations(db, dir), [NAME]);
  assert.equal(await applyMigrations(db, dir, [NAME]), 1);
  assert.deepEqual(await cols(db), ["freightForward", "freightNote", "freightRto", "id"]);
  assert.equal((await records(db)).length, 1);
  assert.deepEqual(await pendingMigrations(db, dir), []);
  assert.equal(await applyMigrations(db, dir, [NAME]), 0, "running it again does nothing");
  assert.equal((await records(db)).length, 1);
});

test("migration fallback: two copies of the app starting together do not fail with 'duplicate column name'", async () => {
  const { dir, db, mk } = await setup({ [NAME]: ADD });
  const other = mk(); // a second copy of the app, its own connection
  const stale = [NAME]; // both saw the migration as pending
  const results = await Promise.allSettled([applyMigrations(db, dir, stale), applyMigrations(other, dir, stale)]);
  assert.deepEqual(results.map((r) => r.status), ["fulfilled", "fulfilled"], JSON.stringify(results.map((r: any) => String(r.reason?.message ?? "")).filter(Boolean)));
  assert.deepEqual(await cols(db), ["freightForward", "freightNote", "freightRto", "id"]);
  assert.equal((await records(db)).length, 1, "recorded exactly once");
});

test("migration fallback: a half-finished migration (column there, no record) is completed instead of failing forever", async () => {
  const { dir, db } = await setup({ [NAME]: ADD });
  await db.$executeRawUnsafe('ALTER TABLE "Thing" ADD COLUMN "freightForward" REAL'); // the first statement had run, then the app stopped
  assert.deepEqual(await pendingMigrations(db, dir), [NAME]);
  assert.equal(await applyMigrations(db, dir, [NAME]), 1);
  assert.deepEqual(await cols(db), ["freightForward", "freightNote", "freightRto", "id"], "the missing columns were added");
  assert.equal((await records(db)).length, 1);
  assert.deepEqual(await pendingMigrations(db, dir), []);
});

test("migration fallback: a real error is still raised and nothing of that migration stays", async () => {
  const { dir, db } = await setup({ "20261204100000_bad": 'ALTER TABLE "Thing" ADD COLUMN "ok" TEXT;\nALTER TABLE "Missing" ADD COLUMN "x" TEXT;\n' });
  await assert.rejects(() => applyMigrations(db, dir, ["20261204100000_bad"]), /Missing|no such table/i);
  assert.deepEqual(await cols(db), ["id"], "the first statement was rolled back too");
  assert.equal((await records(db)).length, 0);
});

test("migration fallback: migrations that need Prisma's own tool are still refused", async () => {
  const { dir, db } = await setup({ "20261205100000_redefine": 'DROP TABLE "Thing";\n' });
  await assert.rejects(() => applyMigrations(db, dir, ["20261205100000_redefine"]), /not a plain update/);
  assert.deepEqual(await cols(db), ["id"]);
});
