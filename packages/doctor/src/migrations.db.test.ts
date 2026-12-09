/**
 * Migration safety against a scratch database on TEST_DATABASE_URL's server:
 * the advisory lock, the newer-schema refusal and version stamp, the backup
 * before migrating (a real pg_dump when one is on PATH or in PG_DUMP), and
 * the doctor's view of all three.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import {
  MIGRATIONS_DIR,
  MIGRATION_LOCK_KEY,
  PreMigrationBackupError,
  SchemaTooNewError,
  listMigrationChain,
  readLedger,
  readSchemaState,
  runMigrations,
} from '@tagave/db';
import { checkMigrations } from './checks.js';
import { checkBackups } from './backupCheck.js';
import { migrateOnBoot } from './premigrate.js';
import { backupFileName, ownKind } from './backup.js';

const isPre = (f: string) => ownKind(f) === 'pre-migration';
const pre = (day: string) => backupFileName(new Date(`${day}T00:00:00Z`), 'pre-migration');
import { remediationFor } from './remediation.js';
import type { BackupOptions, BackupResult } from './backup.js';

const url = process.env.TEST_DATABASE_URL;

function hasPgDump(): boolean {
  try {
    execFileSync(process.env['PG_DUMP'] ?? 'pg_dump', ['--version'], { stdio: 'ignore' });
    execFileSync(process.env['PG_RESTORE'] ?? 'pg_restore', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function scratchDb(admin: postgres.Sql): Promise<{ url: string; name: string }> {
  const name = `tagave_mig_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await admin.unsafe(`create database ${name}`);
  const u = new URL(url!);
  u.pathname = `/${name}`;
  return { url: u.toString(), name };
}

async function migrationsDir(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tagave-migs-'));
  for (const [name, body] of Object.entries(files)) await writeFile(join(dir, name), body);
  return dir;
}

const quiet = () => undefined;

describe.skipIf(!url)('migration safety (integration)', () => {
  let admin: postgres.Sql;
  const dbs: string[] = [];
  const dirs: string[] = [];

  const fresh = async () => {
    const db = await scratchDb(admin);
    dbs.push(db.name);
    return db.url;
  };
  const dir = async (files: Record<string, string>) => {
    const d = await migrationsDir(files);
    dirs.push(d);
    return d;
  };

  beforeAll(() => {
    admin = postgres(url!, { max: 1, onnotice: () => undefined });
  });

  afterAll(async () => {
    for (const name of dbs) await admin.unsafe(`drop database if exists ${name} with (force)`).catch(() => undefined);
    await admin.end({ timeout: 2 });
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });

  it('a second run waits for the lock, then finds nothing to do', async () => {
    const db = await fresh();
    const migs = await dir({
      '0001_a.sql': 'create table a (id int); select pg_sleep(0.5);',
      '0002_b.sql': 'create table b (id int);',
    });
    const [r1, r2] = await Promise.all([
      runMigrations(db, { migrationsDir: migs, appVersion: '1.0.0', log: quiet }),
      runMigrations(db, { migrationsDir: migs, appVersion: '1.0.0', log: quiet }),
    ]);
    const applied = [r1.applied, r2.applied].sort((x, y) => y.length - x.length);
    expect(applied[0]).toEqual(['0001_a.sql', '0002_b.sql']);
    expect(applied[1]).toEqual([]);
    expect(r1.waitedForLock || r2.waitedForLock).toBe(true);
  });

  it('blocks while another session holds the lock and says so', async () => {
    const db = await fresh();
    const migs = await dir({ '0001_a.sql': 'create table a (id int);' });
    const holder = postgres(db, { max: 1 });
    const conn = await holder.reserve();
    await conn`select pg_advisory_lock(${MIGRATION_LOCK_KEY}::bigint)`;
    const lines: string[] = [];
    let done = false;
    const run = runMigrations(db, { migrationsDir: migs, log: (m) => lines.push(m) }).then((r) => {
      done = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 600));
    expect(done).toBe(false);
    expect(lines.join('\n')).toMatch(/another tagave process is migrating/);
    await conn`select pg_advisory_unlock(${MIGRATION_LOCK_KEY}::bigint)`;
    const result = await run;
    expect(result.applied).toEqual(['0001_a.sql']);
    conn.release();
    await holder.end({ timeout: 2 });
    // the lock is released afterwards
    const probe = postgres(db, { max: 1 });
    expect((await probe`select pg_try_advisory_lock(${MIGRATION_LOCK_KEY}::bigint) as ok`)[0]?.['ok']).toBe(true);
    await probe.end({ timeout: 2 });
  });

  it('backs up an existing database before pending migrations, and refuses when the backup fails', async () => {
    const db = await fresh();
    const migs = await dir({ '0001_a.sql': 'create table a (id int);' });
    let calls = 0;
    const first = await runMigrations(db, {
      migrationsDir: migs,
      log: quiet,
      beforeApply: async () => {
        calls++;
        return { status: 'ok', path: '/x', bytes: 1 };
      },
    });
    // a new install has nothing to back up
    expect(calls).toBe(0);
    expect(first.backup).toBeNull();

    await writeFile(join(migs, '0002_b.sql'), 'create table b (id int);');
    await expect(
      runMigrations(db, {
        migrationsDir: migs,
        log: quiet,
        beforeApply: async () => {
          throw new PreMigrationBackupError('Not migrating: disk full');
        },
      }),
    ).rejects.toThrow(/Not migrating/);
    const sql = postgres(db, { max: 1 });
    expect((await sql`select name from _migrations order by name`).map((r) => r['name'])).toEqual(['0001_a.sql']);
    expect((await sql`select to_regclass('public.b') as t`)[0]?.['t']).toBeNull();

    const ok = await runMigrations(db, {
      migrationsDir: migs,
      appVersion: '1.1.0',
      log: quiet,
      beforeApply: async (state) => {
        expect(state.pending).toEqual(['0002_b.sql']);
        return { status: 'ok', path: '/backups/pre-migrate-x.pgdump', bytes: 1234 };
      },
    });
    expect(ok.applied).toEqual(['0002_b.sql']);
    const rec = await sql`select status, path, bytes, to_version, pending from _migration_backups`;
    expect(rec).toHaveLength(1);
    expect(rec[0]).toMatchObject({ status: 'ok', path: '/backups/pre-migrate-x.pgdump', to_version: '1.1.0', pending: ['0002_b.sql'] });
    await sql.end({ timeout: 2 });
  });

  it('stamps the version that migrated and refuses an older app', async () => {
    const db = await fresh();
    const migs = await dir({ '0001_a.sql': 'create table a (id int);' });
    await runMigrations(db, { migrationsDir: migs, appVersion: '0.4.1', log: quiet });
    await writeFile(join(migs, '0002_b.sql'), 'create table b (id int);');
    await runMigrations(db, { migrationsDir: migs, appVersion: '0.5.0', log: quiet, beforeApply: async () => ({ status: 'skipped', path: null, bytes: null }) });
    const sql = postgres(db, { max: 1 });
    expect((await sql`select value from _schema_info where key = 'app_version'`)[0]?.['value']).toBe('0.5.0');
    // a patch release with no migration does not raise the stamp
    await runMigrations(db, { migrationsDir: migs, appVersion: '0.5.1', log: quiet });
    expect((await sql`select value from _schema_info where key = 'app_version'`)[0]?.['value']).toBe('0.5.0');
    await expect(runMigrations(db, { migrationsDir: migs, appVersion: '0.4.1', log: quiet })).rejects.toBeInstanceOf(SchemaTooNewError);
    await expect(runMigrations(db, { migrationsDir: migs, appVersion: '0.4.1', log: quiet, allowNewerSchema: true })).resolves.toBeTruthy();
    await sql.end({ timeout: 2 });
  });

  it('the doctor fails a database a newer app migrated, with the matching remediation', async () => {
    const db = await fresh();
    await runMigrations(db, { appVersion: '0.4.1', log: quiet });
    expect((await checkMigrations(db, '0.4.1')).status).toBe('pass');
    const sql = postgres(db, { max: 1 });
    await sql`update _schema_info set value = '9.0.0' where key = 'app_version'`;
    const check = await checkMigrations(db, '0.4.1');
    expect(check.status).toBe('fail');
    expect(check.detail).toMatch(/^Database is newer than this build/);
    expect(remediationFor(check)).toMatch(/newer version of tagave/);
    await sql.end({ timeout: 2 });
  });

  it.skipIf(!hasPgDump())('takes a real, verified pg_dump before migrating and keeps the last N', async () => {
    const db = await fresh();
    const backups = await mkdtemp(join(tmpdir(), 'tagave-premig-'));
    dirs.push(backups);
    const migs = await dir({ '0001_a.sql': 'create table a (id int); insert into a values (1);' });
    const env = { ...process.env, BACKUP_DIR: backups, TAGAVE_PREMIGRATE_BACKUP_KEEP: '2' };
    await migrateOnBoot({ databaseUrl: db, appVersion: '1.0.0', env, log: quiet, migrationsDir: migs });
    for (const n of [2, 3, 4]) {
      await writeFile(join(migs, `000${n}_m.sql`), `create table m${n} (id int);`);
      const r = await migrateOnBoot({ databaseUrl: db, appVersion: `1.0.${n}`, env, log: quiet, migrationsDir: migs });
      expect(r.backup?.status).toBe('ok');
      expect(r.backup?.bytes).toBeGreaterThan(0);
      await new Promise((res) => setTimeout(res, 1100)); // file names carry seconds
    }
    const files = (await readdir(backups)).filter(isPre);
    expect(files).toHaveLength(2);
    const check = await checkBackups(db, { backupDir: backups });
    expect(check.status).toBe('pass');
    expect(check.detail).toMatch(/last backup before an update to 1\.0\.4/);
  }, 60_000);

  it('a failed update keeps its first dump through restarts, and prunes only after success', async () => {
    const db = await fresh();
    const backups = await mkdtemp(join(tmpdir(), 'tagave-premig-retry-'));
    dirs.push(backups);
    // Three dumps from earlier updates; keep 2.
    for (const d of ['2026-01-01', '2026-02-01', '2026-03-01']) {
      await writeFile(join(backups, pre(d)), 'old');
    }
    const env = { BACKUP_DIR: backups, TAGAVE_PREMIGRATE_BACKUP_KEEP: '2' };
    const migs = await dir({ '0001_a.sql': 'create table a (id int);' });
    await migrateOnBoot({ databaseUrl: db, appVersion: '1.0.0', env, log: quiet, migrationsDir: migs });

    await writeFile(join(migs, '0002_b.sql'), 'create table b (id int);');
    await writeFile(join(migs, '0003_c.sql'), 'this is not sql;');
    let dumps = 0;
    const backup = async (o: BackupOptions): Promise<BackupResult> => {
      dumps++;
      const p = join(o.outDir, pre(`2026-09-0${dumps}`));
      await writeFile(p, 'dump');
      return { path: p, kind: 'pre-migration', bytes: 4, tocEntries: 1, pruned: [], durationMs: 1 };
    };
    const boot = () => migrateOnBoot({ databaseUrl: db, appVersion: '1.1.0', env, log: quiet, migrationsDir: migs, backup });

    // 0002 applies, 0003 fails: three restarts in a row.
    for (let i = 0; i < 3; i++) await expect(boot()).rejects.toThrow();
    expect(dumps).toBe(1);
    const first = join(backups, pre('2026-09-01'));
    expect((await readdir(backups)).filter(isPre)).toHaveLength(4); // nothing pruned
    const sql = postgres(db, { max: 1 });
    const rows = await sql`select path, pending from _migration_backups order by id`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ path: first, pending: ['0002_b.sql', '0003_c.sql'] });

    // Fixed: the run succeeds, still on the first dump, then prunes to the newest 2.
    await writeFile(join(migs, '0003_c.sql'), 'create table c (id int);');
    const ok = await boot();
    expect(ok.applied).toEqual(['0003_c.sql']);
    expect(ok.backup).toMatchObject({ status: 'reused', path: first });
    expect(dumps).toBe(1);
    expect((await readdir(backups)).filter(isPre).sort()).toEqual([
      pre('2026-03-01'),
      pre('2026-09-01'),
    ]);
    expect(await sql`select count(*)::int as n from _migration_backups`).toEqual([{ n: 1 }]);
    await sql.end({ timeout: 2 });
  });

  it('prunes before-update dumps by the number saved on Settings › Backups, over the env default', async () => {
    const db = await fresh();
    const backups = await mkdtemp(join(tmpdir(), 'tagave-premig-saved-'));
    dirs.push(backups);
    for (const d of ['2026-01-01', '2026-02-01', '2026-03-01', '2026-04-01']) await writeFile(join(backups, pre(d)), 'old');
    await writeFile(join(backups, 'backup-settings.json'), JSON.stringify({ keepPreUpdate: 2 }));
    const env = { BACKUP_DIR: backups, TAGAVE_PREMIGRATE_BACKUP_KEEP: '5' };
    const migs = await dir({ '0001_a.sql': 'create table a (id int);' });
    const backup = async (o: BackupOptions): Promise<BackupResult> => {
      const p = join(o.outDir, pre('2026-09-01'));
      await writeFile(p, 'dump');
      return { path: p, kind: 'pre-migration', bytes: 4, tocEntries: 1, pruned: [], durationMs: 1 };
    };
    await migrateOnBoot({ databaseUrl: db, appVersion: '1.0.0', env, log: quiet, migrationsDir: migs });
    await writeFile(join(migs, '0002_b.sql'), 'create table b (id int);');
    const r = await migrateOnBoot({ databaseUrl: db, appVersion: '1.1.0', env, log: quiet, migrationsDir: migs, backup });
    expect(r.backup?.status).toBe('ok');
    expect((await readdir(backups)).filter(isPre).sort()).toEqual([pre('2026-04-01'), pre('2026-09-01')]);
  });

  it('an existing install keeps the earlier 5 before-update dumps on the first boot; a fresh one keeps 3', async () => {
    const backup = async (o: BackupOptions): Promise<BackupResult> => {
      const p = join(o.outDir, pre('2026-09-01'));
      await writeFile(p, 'dump');
      return { path: p, kind: 'pre-migration', bytes: 4, tocEntries: 1, pruned: [], durationMs: 1 };
    };
    const boot = async (backups: string) => {
      const db = await fresh();
      const env = { BACKUP_DIR: backups };
      const migs = await dir({ '0001_a.sql': 'create table a (id int);' });
      await migrateOnBoot({ databaseUrl: db, appVersion: '1.0.0', env, log: quiet, migrationsDir: migs });
      await writeFile(join(migs, '0002_b.sql'), 'create table b (id int);');
      await migrateOnBoot({ databaseUrl: db, appVersion: '1.1.0', env, log: quiet, migrationsDir: migs, backup });
    };
    const existing = await mkdtemp(join(tmpdir(), 'tagave-premig-legacy-'));
    dirs.push(existing);
    for (const d of ['2026-03-01', '2026-04-01', '2026-05-01', '2026-06-01', '2026-07-01']) await writeFile(join(existing, pre(d)), 'old');
    await boot(existing);
    expect((await readdir(existing)).filter(isPre)).toHaveLength(5);
    expect(JSON.parse(await readFile(join(existing, 'backup-settings.json'), 'utf8'))).toEqual({ keepPreUpdate: 5 });

    const fresh3 = await mkdtemp(join(tmpdir(), 'tagave-premig-fresh-'));
    dirs.push(fresh3);
    await boot(fresh3);
    expect((await readdir(fresh3)).filter(isPre)).toEqual([pre('2026-09-01')]);
    expect(await readdir(fresh3)).not.toContain('backup-settings.json');
  });

  it('the backups check warns when the folder cannot take a file', async () => {
    const db = await fresh();
    // A regular file as the parent fails with ENOTDIR on every OS.
    const parent = await mkdtemp(join(tmpdir(), 'tagave-notdir-'));
    const file = join(parent, 'plain-file');
    await writeFile(file, 'x');
    const check = await checkBackups(db, { backupDir: join(file, 'backups'), pgDump: process.execPath }).finally(() =>
      rm(parent, { recursive: true, force: true }),
    );
    expect(check.status).toBe('warn');
    expect(check.detail).toMatch(/not writable/);
    expect(remediationFor(check)).toMatch(/can back up the database/);
  });
});

describe.skipIf(!url)('the ledger by module (integration)', () => {
  let admin: postgres.Sql;
  const dbs: string[] = [];
  const dirs: string[] = [];
  const fresh = async () => {
    const db = await scratchDb(admin);
    dbs.push(db.name);
    return db.url;
  };
  const dir = async (files: Record<string, string>) => {
    const d = await mkdtemp(join(tmpdir(), 'tagave-migs-'));
    dirs.push(d);
    for (const [name, body] of Object.entries(files)) {
      await mkdir(dirname(join(d, name)), { recursive: true });
      await writeFile(join(d, name), body);
    }
    return d;
  };
  const ledger = async (db: string) => {
    const sql = postgres(db, { max: 1, onnotice: () => undefined });
    try {
      return (await sql`select module, name from _migrations order by module = 'core' desc, module, name`).map((r) => `${r['module']}:${r['name']}`);
    } finally {
      await sql.end({ timeout: 2 });
    }
  };

  beforeAll(() => {
    admin = postgres(url!, { max: 1, onnotice: () => undefined });
  });

  afterAll(async () => {
    for (const name of dbs) await admin.unsafe(`drop database if exists ${name} with (force)`).catch(() => undefined);
    await admin.end({ timeout: 2 });
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });

  it('applies the core chain, then each app’s, then each module’s, and records each under its module', async () => {
    const db = await fresh();
    const migs = await dir({
      '0001_core.sql': 'create table core_a (id int primary key);',
      'modules/decider/0001_core.sql': 'create table decider_a (id int references core_a(id));',
      'apps/books/0001_books.sql': 'create table books_a (id int references core_a(id));',
      'modules/decider/0002_more.sql': 'alter table decider_a add column b int;',
    });
    expect(await listMigrationChain(migs)).toEqual(['0001_core.sql', 'books/0001_books.sql', 'decider/0001_core.sql', 'decider/0002_more.sql']);
    const r = await runMigrations(db, { migrationsDir: migs, log: quiet });
    expect(r.applied).toEqual(['0001_core.sql', 'books/0001_books.sql', 'decider/0001_core.sql', 'decider/0002_more.sql']);
    // a module may reuse a core file's name: the ledger keys (module, name)
    expect(await ledger(db)).toEqual(['core:0001_core.sql', 'books:0001_books.sql', 'decider:0001_core.sql', 'decider:0002_more.sql']);
    expect(r.state.pending).toEqual([]);

    // a later file in one chain is pending on its own
    await writeFile(join(migs, 'modules/decider/0003_c.sql'), 'alter table decider_a add column c int;');
    const sql = postgres(db, { max: 1, onnotice: () => undefined });
    try {
      const state = await readSchemaState(sql, await listMigrationChain(migs));
      expect(state).toMatchObject({ pending: ['decider/0003_c.sql'], unknown: [], newer: [] });
      expect(await readLedger(sql)).toEqual(['0001_core.sql', 'books/0001_books.sql', 'decider/0001_core.sql', 'decider/0002_more.sql']);
      // a row of a chain this build carries, past its last file: a newer build ran it
      await sql`insert into _migrations (module, name) values ('decider', '0009_future.sql'), ('gone', '0001_x.sql')`;
      const skewed = await readSchemaState(sql, await listMigrationChain(migs));
      expect(skewed.newer).toEqual(['decider/0009_future.sql']);
      expect(skewed.unknown).toEqual(['decider/0009_future.sql', 'gone/0001_x.sql']);
    } finally {
      await sql.end({ timeout: 2 });
    }
  });

  it('an older ledger (name alone) is read as the core’s; a module file waits for 0066’s column', async () => {
    const db = await fresh();
    const sql = postgres(db, { max: 1, onnotice: () => undefined });
    try {
      await sql`create table _migrations (name text primary key, applied_at timestamptz not null default now())`;
      await sql`insert into _migrations (name) values ('0001_core.sql')`;
      await sql`create table core_a (id int primary key)`;
      expect(await readLedger(sql)).toEqual(['0001_core.sql']);
      const migs = await dir({
        '0001_core.sql': 'create table core_a (id int primary key);',
        'modules/decider/0001_d.sql': 'create table decider_a (id int);',
      });
      await expect(runMigrations(db, { migrationsDir: migs, log: quiet })).rejects.toThrow(/no module column/);
      expect(await sql`select to_regclass('public.decider_a') as t`).toEqual([{ t: null }]);
      // with 0066 in the core chain, the same run upgrades the ledger first
      await writeFile(join(migs, '0066_migrations_by_module.sql'), await readFile(join(MIGRATIONS_DIR, '0066_migrations_by_module.sql'), 'utf8'));
      const r = await runMigrations(db, { migrationsDir: migs, log: quiet });
      expect(r.applied).toEqual(['0066_migrations_by_module.sql', 'decider/0001_d.sql']);
      expect(await ledger(db)).toEqual(['core:0001_core.sql', 'core:0066_migrations_by_module.sql', 'decider:0001_d.sql']);
      const pk = await sql`select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = '_migrations'::regclass and contype = 'p'`;
      expect(pk).toEqual([{ def: 'PRIMARY KEY (module, name)' }]);
    } finally {
      await sql.end({ timeout: 2 });
    }
  });
});
