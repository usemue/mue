-- Signing in with a provider (ADR 0030): what a ticket carries over to the session it makes. All null: a ticket as before.

-- The end of the provider session that made this ticket for its own member, and the account it came from: the new session keeps both.
alter table enrolment_tickets add column reauth_at timestamptz;
alter table enrolment_tickets add column identity_id text references member_identities(id);
-- A `mue login` code: the SHA-256 of what the asking terminal keeps, without which the code is worth nothing.
alter table enrolment_tickets add column challenge text;
