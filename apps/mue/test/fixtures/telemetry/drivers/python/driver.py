# B1/B6/B8 driver: sentry-python (MIT), pinned by the runner (`uv run --no-project --with sentry-sdk==2.75.0`, with and
# without `--with brotli==1.2.0`). Contract in test/telemetry-mock.ts (environment variables DSN, RELEASE, ...).
import json
import os
import sys
import time

import sentry_sdk

here = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(here, "..", ".."))
from mue_scrub import mue_scrub  # noqa: E402

env = os.environ
hooks = mue_scrub() if env.get("SCRUB") == "1" else {}
sentry_sdk.init(dsn=env["DSN"], release=env["RELEASE"], environment=env["ENVIRONMENT"], default_integrations=False, **hooks)

trace, parent = env.get("TRACE_ID"), env.get("PARENT_SPAN_ID")
headers = {}
if trace and parent:
    which = env.get("TRACE_HEADER", "sentry-trace")
    if which in ("sentry-trace", "both"):
        headers["sentry-trace"] = "%s-%s-1" % (trace, parent)
    if which in ("traceparent", "both"):
        headers["traceparent"] = "00-%s-%s-01" % (trace, parent)
# Sets the scope's propagation context: error events carry this trace (2.x).
sentry_sdk.continue_trace(headers)

out = {"ok": True, "sdk": "sentry.python", "brotli": False}
try:
    import brotli  # noqa: F401

    out["brotli"] = True
except ImportError:
    pass

if env.get("MODE") == "corpus":
    with open(env["CORPUS"], encoding="utf-8") as f:
        event = json.load(f)["event"]
    event.pop("event_id", None)
    if hooks:
        n = 200
        t0 = time.perf_counter()
        for _ in range(n):
            hooks["before_send"](json.loads(json.dumps(event)), {})
        out["scrub_us"] = (time.perf_counter() - t0) * 1e6 / n
    sentry_sdk.capture_event(event)
else:
    try:
        raise RuntimeError(env.get("MESSAGE", "mue driver known error"))
    except RuntimeError as e:
        sentry_sdk.capture_exception(e)

sentry_sdk.flush(10)
print(json.dumps(out))
