-- Content repos: Git is authoritative for documents, plans and learnings;
-- these rows are identities, revision labels, runtime task status and the search projection.

create table repos (
  name text primary key,
  kind text not null check (kind in ('config_archive','content')),
  created_at timestamptz not null default now()
);

create table repo_revisions (
  repo text not null references repos(name),
  rev int not null,
  sha text not null,
  author_id text,
  message text not null default '',
  at timestamptz not null default now(),
  primary key (repo, rev),
  unique (repo, sha)
);

create table projects (
  id text primary key,
  repo text not null,
  slug text not null,
  title text not null,
  owner_id text,
  channel_path text,
  paused bool not null default false,
  head_sha text,
  unique (repo, slug)
);

create table tasks (
  id text primary key,
  project_id text not null references projects(id),
  key text not null,
  title text not null,
  ordinal int not null,
  after text[] not null default '{}',
  notes text not null default '',
  status text not null default 'todo' check (status in ('todo','doing','done','dropped')),
  removed bool not null default false,
  thread_id text,
  lineage_id text,
  updated_at timestamptz not null default now(),
  unique (project_id, key)
);

create table doc_index (
  repo text not null,
  path text not null,
  doc_id text,
  kind text not null default 'doc',
  title text not null,
  tags text[] not null default '{}',
  head_sha text,
  body text not null default '',
  tsv tsvector generated always as (to_tsvector('simple', title || ' ' || body)) stored,
  updated_at timestamptz not null default now(),
  primary key (repo, path)
);
create index doc_index_tsv on doc_index using gin (tsv);
create index doc_index_tags on doc_index using gin (tags);

alter table lineages add constraint lineages_task_fk foreign key (task_id) references tasks(id) deferrable initially deferred;
