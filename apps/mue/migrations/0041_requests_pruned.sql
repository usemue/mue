-- Remove cached `hooks.create` answers: each held a webhook's URL and signing secret in plaintext.
delete from requests where route = 'hooks.create';
-- The request cache is pruned by age (pruneRequests): index the column it prunes by.
create index if not exists requests_created_at on requests (created_at);
