-- Remote state follows its destination; usage-limit holds are server state; members keep read cursors.
alter table remote_state add column url text;
create table provider_holds (
  host_id text not null,
  provider text not null,
  until timestamptz not null,
  primary key (host_id, provider)
);
