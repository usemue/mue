-- A hold row past its reset means "probing" (one live claim on that provider). Rows from before that
-- rule would cap every host ever limited, so drop the ones over an hour past; live and recent holds stay.
delete from provider_holds where until < now() - interval '1 hour';
