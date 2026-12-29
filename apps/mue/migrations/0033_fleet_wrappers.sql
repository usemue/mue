-- Fleet wrappers (ADR 0014): an agent member may have many wrappers, each its own `hosts` row. The machine facts
-- (advert, drain, capacity, claims, resume affinity, provider holds) key on the wrapper; authority stays the member's.
-- Every existing row becomes its member's permanent wrapper with `id = member_id`, so each `claims.host_id`,
-- `threads.resume_host_id` and `provider_holds.host_id` already written still names it.
alter table hosts drop constraint hosts_pkey;
alter table hosts add column id text;
update hosts set id = member_id;
alter table hosts alter column id set not null, add primary key (id);
alter table hosts
  add column name text,
  add column instance_id text,
  add column ephemeral boolean not null default false,
  add column leads boolean not null default true,
  add column offline_after interval,
  add column pruned_at timestamptz,
  add column created_at timestamptz not null default now();
create index hosts_member on hosts (member_id);
-- One permanent wrapper per agent (ADR 0002): the one its host tickets enrol.
create unique index hosts_one_permanent on hosts (member_id) where not ephemeral;
-- A wrapper written without an id is its member's permanent one.
create function hosts_default_id() returns trigger language plpgsql as $$
begin
  if new.id is null then new.id := new.member_id; end if;
  return new;
end $$;
create trigger hosts_default_id before insert on hosts for each row execute function hosts_default_id();

-- Claims name the wrapper that ran them. A claim whose agent never wrote a hosts row gets its permanent one.
insert into hosts (id, member_id) select distinct c.host_id, c.host_id from claims c
  where c.host_id is not null and not exists (select 1 from hosts h where h.id = c.host_id);
alter table claims drop constraint claims_host_id_fkey;
alter table claims add constraint claims_host_id_fkey foreign key (host_id) references hosts(id);

-- A host session is bound to its wrapper.
alter table sessions add column host_id text references hosts(id);
insert into hosts (id, member_id) select distinct s.member_id, s.member_id from sessions s
  where s.kind = 'host' and not exists (select 1 from hosts h where h.id = s.member_id);
update sessions set host_id = member_id where kind = 'host';
create index sessions_host on sessions (host_id) where host_id is not null;

-- A worker class's reusable enrolment token: only its hash is kept, and at most one is live per class.
create table fleet_tokens (
  id text primary key,
  member_id text not null references members(id),
  token_hash text not null unique,
  created_by text not null references members(id),
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_by text references members(id),
  last_used_at timestamptz
);
create unique index fleet_tokens_live on fleet_tokens (member_id) where revoked_at is null;
