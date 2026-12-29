-- Passkeys: public keys registered by an authenticated ceremony, never config.
create table passkeys (
  id text primary key,                 -- WebAuthn credential ID, base64url
  member_id text not null references members(id),
  public_key bytea not null,
  counter bigint not null default 0,
  transports text[] not null default '{}',
  name text not null default '',
  rp_id text not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index passkeys_member on passkeys (member_id);
