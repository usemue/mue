-- Secret values: each value encrypted with its own data key, the data key
-- wrapped by the installation key. Definitions and grants live in configuration (secrets.yaml).
create table secret_values (
  name text not null,
  version int not null,
  ciphertext bytea not null,
  nonce bytea not null,
  wrapped_key bytea not null,
  key_nonce bytea not null,
  set_by text references members(id),
  created_at timestamptz not null default now(),
  retired_at timestamptz,
  primary key (name, version)
);
