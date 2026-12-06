-- Terminal sign-in (the tagave CLI): the device-code flow of RFC 8628 and the
-- sessions it makes.
--
-- auth_device_codes is Better Auth's deviceCode model (device-authorization
-- plugin), mapped to snake_case in packages/auth/src/index.ts. A row lives
-- from the terminal's request until its token is taken, denied, or expires.
-- client_name is tagave's own: the name the terminal sent ("tagave on
-- studio"), copied onto the session it gets.
--
-- auth_sessions.client_kind tells a terminal's session (365 days, sliding)
-- from a browser's; client_name names the terminal in Settings › Security.
-- Additive: older versions ignore the table and the columns.
create table if not exists auth_device_codes (
  id uuid primary key default gen_random_uuid(),
  device_code text not null unique,
  user_code text not null unique,
  user_id uuid references users(id) on delete cascade,
  expires_at timestamptz not null,
  status text not null,
  last_polled_at timestamptz,
  polling_interval integer,
  client_id text,
  scope text,
  client_name text
);
create index if not exists idx_auth_device_codes_expires on auth_device_codes (expires_at);

alter table auth_sessions
  add column if not exists client_kind text not null default 'browser'
    check (client_kind in ('browser', 'terminal'));
alter table auth_sessions add column if not exists client_name text;
