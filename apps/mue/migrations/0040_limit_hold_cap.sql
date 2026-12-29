-- A usage-limit hold is believed for a day at most (LIMIT_HOLD_MAX_MS). Holds stored before that cap, and the
-- affinity copied from them (hold + 2 minutes), shrink to it; nearer ones stay as they are.
update provider_holds set until = least(until, now() + interval '24 hours') where until > now() + interval '24 hours';
update threads set affinity_until = now() + interval '24 hours' + interval '2 minutes'
  where affinity_until > now() + interval '24 hours' + interval '2 minutes';
