-- Why a wrapper holds a provider: its usage limit (`limit`) or the provider failing to sign in (`auth`, an `auth_hold`
-- report), and the one FYI that told someone to sign it in again (`notice_id`, a question), so a renewal while that
-- notice is open posts no other. Rows written before this were usage limits.
alter table provider_holds
  add column reason text not null default 'limit' check (reason in ('limit', 'auth')),
  add column notice_id text;
