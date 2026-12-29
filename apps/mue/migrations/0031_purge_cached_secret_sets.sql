-- Remove cached `secrets.set` requests: an unsalted body hash can expose a weak secret value by guessing.
delete from requests where route = 'secrets.set';
