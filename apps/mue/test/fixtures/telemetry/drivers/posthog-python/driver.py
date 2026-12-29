# B13/B17 driver: the unmodified posthog-python SDK (MIT, pinned in test/telemetry-mock.ts PINS_P2) pointed at the gate
# as its host. Environment contract: HOST, KEY (the project's public key), RELEASE, ENVIRONMENT, DISTINCT_ID, EVENT,
# FLAG; MODE `capture` (one event, one remote flag answer), `parity` (FLAGS_SECRET as the personal API key: the
# local-evaluation definitions from the gate, then every id of the IDS file, one per line, evaluated locally for each
# flag of FLAGS; values written to OUT as {"values": {flag: [...]}}) or `burst` (COUNT, BLOB, FLUSH_AT: below). Prints
# one JSON line.
import json
import os
import sys
import time

import posthog
from posthog import Posthog

env = os.environ
mode = env.get("MODE", "capture")


def capture():
    client = Posthog(env["KEY"], host=env["HOST"], sync_mode=True, enable_local_evaluation=False, max_retries=0)
    props = {"$release": env["RELEASE"], "release": env["RELEASE"], "environment": env["ENVIRONMENT"]}
    client.capture(env["EVENT"], distinct_id=env["DISTINCT_ID"], properties=props)
    flag = None
    if env.get("FLAG"):
        flag = client.get_feature_flag(env["FLAG"], env["DISTINCT_ID"], send_feature_flag_events=False)
    client.flush()
    client.shutdown()
    print(json.dumps({"ok": True, "sdk": "posthog-python", "version": posthog.VERSION, "flag": flag}))


def parity():
    client = Posthog(env["KEY"], host=env["HOST"], personal_api_key=env["FLAGS_SECRET"], poll_interval=3600, send=False)
    client.load_feature_flags()
    with open(env["IDS"], encoding="utf-8") as f:
        ids = f.read().split("\n")
    if ids and ids[-1] == "":
        ids.pop()
    flags = [x for x in env["FLAGS"].split(",") if x]
    t = time.time()
    values = {k: [] for k in flags}
    for i in ids:
        for k in flags:
            v = client.get_feature_flag(k, i, only_evaluate_locally=True, send_feature_flag_events=False)
            values[k].append(v)  # None (could not evaluate locally) stays null: a mismatch, never a quiet false
    with open(env["OUT"], "w", encoding="utf-8") as f:
        json.dump({"values": values}, f)
    client.shutdown()
    print(json.dumps({"ok": True, "sdk": "posthog-python", "version": posthog.VERSION, "ids": len(ids), "eval_s": round(time.time() - t, 2)}))


def burst():
    # P3 step 0's v0 refusal probe: COUNT events with a `seq` property (and BLOB random characters each) through the
    # SDK's own queue and consumer with its defaults (flush_at 100, retries on); FLUSH_AT, when set, makes one batch of
    # them. Waits for the consumer to finish (shutdown joins it).
    import base64

    kw = {"flush_at": int(env["FLUSH_AT"])} if env.get("FLUSH_AT") else {}
    client = Posthog(env["KEY"], host=env["HOST"], enable_local_evaluation=False, **kw)
    blob = int(env.get("BLOB", "0"))
    for i in range(int(env["COUNT"])):
        props = {"seq": i}
        if blob:
            props["blob"] = base64.b64encode(os.urandom(blob))[:blob].decode()
        client.capture(env["EVENT"], distinct_id=env["DISTINCT_ID"], properties=props)
    client.flush()
    client.shutdown()
    print(json.dumps({"ok": True, "sdk": "posthog-python", "version": posthog.VERSION}))


try:
    {"capture": capture, "parity": parity, "burst": burst}[mode]()
except Exception as e:  # the result line says what failed
    print(json.dumps({"ok": False, "error": f"{type(e).__name__}: {e}"}))
    sys.exit(1)
