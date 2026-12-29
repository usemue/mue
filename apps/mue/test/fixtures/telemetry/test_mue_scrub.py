# The Python port of Mue's scrubber against the seeded-secret corpus: zero seeded values left, sentry-python's hooks
# shape, and a JSON dump (stdout) that test/telemetry-sdk.test.ts compares with the TypeScript scrubber's output.
# Run: uv run --no-project python test/fixtures/telemetry/test_mue_scrub.py   (exit 1 on any failure)
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from mue_scrub import EMAIL, FILTERED, Scrubber, mue_scrub, sensitive_key, truncate_ip, BASE_DENY  # noqa: E402

TEXTS = [
    "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlX2hlcmU end",
    "aws AKIAIOSFODNN7EXAMPLE",
    "gh ghp_" + "a1" * 18,
    "slack xoxb-123456789012-abcdefghij",
    "hook whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
    "flags fs_" + "0f" * 32 + " KEY_fs_" + "0f" * 32 + "_x a\\nfs_" + "0f" * 32 + " %C2%ABfs_" + "0f" * 32 + " \\u00abfs_" + "0f" * 32 + " \\xabfs_" + "0f" * 32,
    "not flags refs_" + "0f" * 32 + " fs_" + "0f" * 31,
    "phone mvd_" + "a1B-_" * 8 + "a1B a\\nmvd_" + "a1B-_" * 8 + "a1B_x mvd_guess",
    "Authorization: Bearer abc.def.ghi123",
    "card 4111 1111 1111 1111 ok",
    "not a card 4111 1111 1111 1112",
    "mail ada@example.com now",
    "https://x.io/cb?code=1&token=abc123&page=2",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----",
    "-----BEGIN PRIVATE KEY-----\nMIIE unterminated\n",
    "claim Ab3dEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCde",
    "?%zz=1&pass%77ord=x&a=b",
    "plain text, nothing to see",
]

failures = []


def check(name, ok):
    if not ok:
        failures.append(name)


here = os.path.dirname(os.path.abspath(__file__))
with open(os.path.join(here, "scrub-corpus.json"), encoding="utf-8") as f:
    corpus = json.load(f)

hooks = mue_scrub()
event = corpus["event"]
raw = json.dumps(event)
check("every seed is in the corpus event", all(s["value"] in raw for s in corpus["secrets"]))
scrubbed = hooks["before_send"](json.loads(raw), {})
dump = json.dumps(scrubbed)
leaks = [s["id"] for s in corpus["secrets"] if s["value"] in dump]
check("zero seeded values left: %s" % leaks, not leaks)
check("the input is untouched", json.dumps(event) == raw)
check("ids kept", scrubbed["event_id"] == event["event_id"] and scrubbed["contexts"]["trace"] == event["contexts"]["trace"])
check("ip truncated", scrubbed["user"]["ip_address"] == "203.0.113.0")
check("cookies dropped", "cookies" not in scrubbed["request"])
check("breadcrumb hook", hooks["before_breadcrumb"]({"data": {"password": "x"}}, {}) == {"data": {"password": FILTERED}})
check("keys", all(sensitive_key(k, BASE_DENY) for k in ["password", "userPassword", "X-API-KEY", "SESSION_ID", "csrfToken"]))
check("not keys", not any(sensitive_key(k, BASE_DENY) for k in ["author", "authority_name", "passage", "tokenizer_mode", "keyboard"]))
check("ipv6", truncate_ip("2001:db8:abcd:12::1") == "2001:db8:abcd::")
check("ipv4 with a port", truncate_ip("203.0.113.77:51234") == "203.0.113.0")
check("bracketed ipv6 with a port", truncate_ip("[2001:db8::1]:443") == "2001:db8:0::")
check("rfc 7239 quoted", truncate_ip('for="203.0.113.77:4711"') == "203.0.113.0" and truncate_ip('"[2001:db8:cafe::17]:4711"') == "2001:db8:cafe::")
check("object keys", Scrubber().value({"ada@example.com": 1, "ghp_" + "a1" * 18: 2}) == {EMAIL: 1, FILTERED: 2})
check("email", Scrubber().text("x a@b.io") == "x " + EMAIL)
check("project rules", Scrubber({"keys": ["tenant"], "patterns": ["ACME-\\d+"]}).event({"message": "id ACME-1", "extra": {"tenant": "t"}}) == {"message": "id " + FILTERED, "extra": {"tenant": FILTERED}})

if failures:
    sys.stderr.write("FAIL: %s\n" % "; ".join(failures))
    sys.exit(1)
s = Scrubber()
json.dump({"event": scrubbed, "texts": {t: s.text(t) for t in TEXTS}}, sys.stdout, ensure_ascii=False)
