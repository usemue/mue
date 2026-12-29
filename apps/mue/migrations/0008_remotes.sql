-- Remote mirrors: push state per repo and remote. Off by default; owners declare remotes.
create table remote_state (
  repo text not null,
  remote text not null,
  last_pushed_sha text,
  status text not null default 'pending',
  last_error text,
  updated_at timestamptz not null default now(),
  primary key (repo, remote)
);
