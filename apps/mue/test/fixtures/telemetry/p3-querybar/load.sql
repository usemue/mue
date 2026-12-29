-- P3 explore query bar (ADR 0018 "P3"): the data generator, run after schema.sql.
-- 10 projects × 500 releases, 500k issues (⅓ grouping v1), 250k source-map artifacts, 1M events over 31 daily partitions.
insert into telemetry.releases select 'tp_'||p, 'v'||r, md5(p||'-'||r) from generate_series(1,10) p, generate_series(1,500) r;
insert into telemetry.error_issues select 'ei_'||i, 'tp_'||(i%10+1), md5('fp'||i), case when i%3=0 then 1 else 2 end, 'TypeError', 'src/app.ts in run', 'open', 100, now() from generate_series(1,500000) i;
insert into telemetry.sourcemaps select 'tp_'||p, md5(p||'/'||r||'/'||a)::uuid, 'v'||r, 'assets/chunk-'||a||'.js', 400000, md5(a::text), 'fl_x', now(), null from generate_series(1,10) p, generate_series(1,500) r, generate_series(1,50) a;
insert into telemetry.error_events select 'tp_'||(i%10+1), '2026-11-10'::timestamptz + (i * interval '2.592 seconds'), md5('e'||i)::uuid, 'ei_'||(i%500000+1), 'v'||(i%500+1), 'production',
  '{"new-checkout":true,"beta":"b"}'::jsonb,
  jsonb_build_object('exception', jsonb_build_object('values', jsonb_build_array(jsonb_build_object('type','TypeError','value','Cannot read properties of undefined (reading ''id'')',
     'stacktrace', jsonb_build_object('frames', (select jsonb_agg(jsonb_build_object('filename','https://app.example.com/assets/index-CHENAvC-.js','function','a'||k,'lineno',1,'colno',1000+k*37,'in_app',true)) from generate_series(1,12) k))))),
     'breadcrumbs', (select jsonb_agg(jsonb_build_object('category','ui.click','message','button#save '||k,'timestamp',k)) from generate_series(1,20) k)),
  (select jsonb_agg(jsonb_build_object('filename','src/features/checkout/cart-'||k||'.ts','function','applyDiscount'||k,'lineno',40+k,'colno',12,'in_app',true,'pre_context',jsonb_build_array('  const x = a;','  if (!x) return;'),'context_line','  return order.items[i].id;','post_context',jsonb_build_array('}',''))) from generate_series(1,12) k),
  'ok' from generate_series(1,1000000) i;
analyze;
