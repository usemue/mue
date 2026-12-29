-- Remove cached `telemetry.key_new` answers: a flags key's held its value, which is shown once, in plaintext.
delete from requests where route = 'telemetry.key_new';
