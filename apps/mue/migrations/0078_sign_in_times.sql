-- Checking sign-in accounts (ADR 0030): what a cap set later counts from, since when an account's checks fail, and which client can check it.

-- When its person signed in at the provider: a terminal's session or a ticket made later keeps the time of the sign-in it came from.
-- Null with an identity_id: not known, and the account's own start (`member_identities.created_at`) counts instead.
alter table sessions add column signed_in_at timestamptz;
alter table enrolment_tickets add column signed_in_at timestamptz;
-- Until now such a session ended 24 hours after its sign-in, or sooner: this is the sign-in, or a while before it.
update sessions set signed_in_at = reauth_at - interval '24 hours' where identity_id is not null and reauth_at is not null and revoked_at is null;
update enrolment_tickets set signed_in_at = reauth_at - interval '24 hours' where identity_id is not null and reauth_at is not null and used_at is null;

-- The first of the checks that failed in a row, without an answer about the account. Null: the last one was answered.
alter table member_identities add column refresh_failing_since timestamptz;

-- The provider's client the refresh token was given to: no other can use it. Null: not known, and it counts as the current one's.
alter table member_identities add column refresh_client_id text;
