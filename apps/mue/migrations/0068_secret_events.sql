-- A secret's history (secrets.events), and the versions it was set and delivered at (clearing and setting a value).
create index events_secret on events ((payload->>'name'), id)
  where kind in ('secret.set', 'secret.revealed', 'secret.deleted', 'secret.delivered', 'secret.refused');
