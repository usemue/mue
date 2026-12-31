-- Sign-in providers (ADR 0030): the accounts people linked, and who asked to join. A provider's type is text, checked in code.

create table member_identities (
  id text primary key,
  provider_id text not null,                       -- its name in `auth: providers:`, permanent
  issuer text not null,                            -- a provider that is another issuer now is refused
  subject text not null,                           -- the account there, for good: Google and Okta sub, Entra oid, GitHub's numeric id
  tenant text,                                     -- verified hd, tid or org; null for a consumer account
  directory_key text,                              -- its ID in the company's directory, for SCIM later
  member_id text not null references members(id),
  email text,                                      -- last seen, for display only: never what an account is found by
  matched_email text,                              -- the `emails:` entry it was linked by, which no other account may use again
  linked_via text not null,                        -- invite_email | invite_link | domain_auto | domain_approve | self
  linked_by text references members(id),
  created_at timestamptz not null default now(),
  last_sign_in_at timestamptz,
  directory_state text not null default 'unknown', -- active | suspended | archived | deleted, for SCIM later
  directory_checked_at timestamptz,
  refresh_token_enc text,                          -- sealed with a key derived from the installation's; null: none to check with
  refresh_checked_at timestamptz,                  -- when the provider last took it
  refresh_error text,                              -- the last check that failed without an answer; null once one succeeds
  refresh_error_at timestamptz,
  revoked_at timestamptz,
  revoke_reason text,
  unique (provider_id, subject)
);
create index member_identities_member on member_identities (member_id);
create unique index member_identities_email on member_identities (provider_id, matched_email) where matched_email is not null;

create table signup_requests (
  id text primary key,
  provider_id text not null,
  issuer text not null,
  subject text not null,
  tenant text not null,
  directory_key text,
  email text not null,
  name text not null,
  status text not null default 'pending' check (status in ('pending', 'approved', 'denied')),
  attempts int not null default 1,
  created_at timestamptz not null default now(),
  last_attempt_at timestamptz not null default now(),
  decided_by text references members(id),
  decided_at timestamptz,
  member_id text references members(id),
  unique (provider_id, subject)
);

-- When its person signs in at the provider again, however much the session is used: unlike `expires_at`, it never moves. Null: no such limit.
alter table sessions add column reauth_at timestamptz;
-- The account that signed it in. Null: a ticket or a passkey did.
alter table sessions add column identity_id text references member_identities(id);
create index sessions_identity on sessions (identity_id) where identity_id is not null;
