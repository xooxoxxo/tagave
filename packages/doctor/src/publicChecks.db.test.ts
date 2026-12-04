import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { runMigrations } from '@tagave/db';
import { checkSecondFactor } from './publicChecks.js';

const url = process.env.TEST_DATABASE_URL;
const env = { PUBLIC_URL: 'https://music.example.com' };

describe.skipIf(!url)('checkSecondFactor (integration)', () => {
  let admin: postgres.Sql;
  let name: string;
  let sql: postgres.Sql;

  beforeAll(async () => {
    admin = postgres(url!, { max: 1, onnotice: () => undefined });
    name = `tagave_doc_pub_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    await admin.unsafe(`create database ${name}`);
    const u = new URL(url!);
    u.pathname = `/${name}`;
    await runMigrations(u.toString(), { log: () => undefined });
    sql = postgres(u.toString(), { max: 2, onnotice: () => undefined });
  });
  afterAll(async () => {
    await sql.end({ timeout: 2 });
    await admin.unsafe(`drop database if exists ${name} with (force)`).catch(() => undefined);
    await admin.end({ timeout: 2 });
  });

  it('passes with nobody to worry about, and skips a private address', async () => {
    expect((await checkSecondFactor(sql, env)).status).toBe('pass');
    expect((await checkSecondFactor(sql, { PUBLIC_URL: 'http://192.168.1.10:3100' })).status).toBe('skip');
  });

  it('warns for an owner with neither a passkey nor an authenticator app', async () => {
    await sql`insert into users (email, display_name, role) values ('o@example.com', 'O', 'owner')`;
    expect(await checkSecondFactor(sql, env)).toMatchObject({
      id: 'secondFactor', title: 'Second sign-in step', status: 'warn', detail: '1 owner or editor can sign in without a second step',
    });
  });

  it('ignores listeners, disabled and removed accounts', async () => {
    await sql`delete from users`;
    await sql`insert into users (email, role) values ('l@example.com', 'listener')`;
    await sql`insert into users (email, role, disabled_at) values ('d@example.com', 'owner', now())`;
    await sql`insert into users (email, role, removed_at) values ('r@example.com', 'editor', now())`;
    expect((await checkSecondFactor(sql, env)).status).toBe('pass');
  });

  it('counts a passkey, and a verified authenticator app, as a second step', async () => {
    await sql`delete from users`;
    const [a] = await sql`insert into users (email, role) values ('a@example.com', 'owner') returning id`;
    const [b] = await sql`insert into users (email, role, two_factor_enabled) values ('b@example.com', 'editor', true) returning id`;
    await sql`insert into auth_passkeys (user_id, public_key, credential_id, device_type, backed_up, rp_id)
              values (${a!['id']}, 'pk', 'c1', 'singleDevice', false, 'music.example.com')`;
    await sql`insert into auth_two_factors (user_id, secret, backup_codes, verified) values (${b!['id']}, 's', 'b', true)`;
    expect((await checkSecondFactor(sql, env)).status).toBe('pass');
    await sql`update auth_two_factors set verified = false where user_id = ${b!['id']}`;
    expect((await checkSecondFactor(sql, env)).detail).toBe('1 owner or editor can sign in without a second step');
  });

  it('counts only passkeys made for the current public host', async () => {
    await sql`delete from users`;
    const [a] = await sql`insert into users (email, role) values ('moved@example.com', 'owner') returning id`;
    // made before enable-tunnel changed PUBLIC_URL: no use at music.example.com
    await sql`insert into auth_passkeys (user_id, public_key, credential_id, device_type, backed_up, rp_id)
              values (${a!['id']}, 'pk', 'old-host', 'singleDevice', false, 'tagave.lan')`;
    expect((await checkSecondFactor(sql, env)).detail).toBe('1 owner or editor can sign in without a second step');
    await sql`insert into auth_passkeys (user_id, public_key, credential_id, device_type, backed_up, rp_id)
              values (${a!['id']}, 'pk2', 'new-host', 'singleDevice', false, 'music.example.com')`;
    expect((await checkSecondFactor(sql, env)).status).toBe('pass');
  });

  it('does not count a passkey on an account that can still sign in with a password', async () => {
    await sql`delete from users`;
    const [a] = await sql`insert into users (email, role) values ('both@example.com', 'owner') returning id`;
    await sql`insert into auth_passkeys (user_id, public_key, credential_id, device_type, backed_up, rp_id)
              values (${a!['id']}, 'pk', 'both-key', 'singleDevice', false, 'music.example.com')`;
    expect((await checkSecondFactor(sql, env)).status).toBe('pass'); // passkey only: no password to get around it
    await sql`insert into auth_accounts (user_id, account_id, provider_id, password)
              values (${a!['id']}, ${a!['id']}, 'credential', 'hash')`;
    expect((await checkSecondFactor(sql, env)).detail).toBe('1 owner or editor can sign in without a second step');
    // an authenticator app guards the password sign-in too
    await sql`update users set two_factor_enabled = true where id = ${a!['id']}`;
    await sql`insert into auth_two_factors (user_id, secret, backup_codes, verified) values (${a!['id']}, 's', 'b', true)`;
    expect((await checkSecondFactor(sql, env)).status).toBe('pass');
    // an OIDC-only account (no password row) with a passkey counts as having one
    await sql`delete from auth_two_factors`;
    await sql`update users set two_factor_enabled = false`;
    await sql`delete from auth_accounts where provider_id = 'credential'`;
    await sql`insert into auth_accounts (user_id, account_id, provider_id) values (${a!['id']}, 'sub-1', 'oidc')`;
    expect((await checkSecondFactor(sql, env)).status).toBe('pass');
  });
});
