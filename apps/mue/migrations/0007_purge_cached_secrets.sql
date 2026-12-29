-- Remove cached responses carrying secrets or credentials.
delete from requests where route in ('secrets.reveal', 'claims.secrets', 'people.invite', 'auth.tickets', 'host.enrol', 'auth.exchange');
