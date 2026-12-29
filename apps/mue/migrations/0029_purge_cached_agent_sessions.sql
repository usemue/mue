-- Remove cached `host.agent_session` responses: they carry a lead's agent session token.
delete from requests where route = 'host.agent_session';
