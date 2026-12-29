# Provenance: a faithful Python port of Mue's scrubber (apps/mue/src/telemetry/scrub.ts, plan D12) for sentry-python's
# public `before_send` / `before_breadcrumb` options (MIT sentry-python). Written for Mue; no FSL (Sentry server, Relay,
# sentry-cli) or PolyForm (Bugsink) source was consulted (A12). Standard library only.
#
#   import sentry_sdk
#   from mue_scrub import mue_scrub
#   sentry_sdk.init(dsn=..., **mue_scrub())
#
# Keep in step with scrub.ts: test/telemetry-sdk.test.ts compares both on test/fixtures/telemetry/scrub-corpus.json.
# Python regexes run with re.ASCII so \d, \w and \b mean what they mean in JavaScript (\s is ASCII-only here, wider in JS).
import re
from urllib.parse import unquote

FILTERED = "[Filtered]"
EMAIL = "[email]"

DENY_KEYS = [
    "password", "passwd", "pwd", "secret", "token", "api_key", "apikey", "auth", "authorization", "credentials", "credential",
    "private_key", "privatekey", "bearer", "cookie", "cookies", "session", "sid", "jwt", "csrf", "xsrf", "set_cookie", "access_token",
    "refresh_token", "client_secret", "signature",
]
DROP_HEADERS = {"authorization", "proxy-authorization", "cookie", "set-cookie", "x-sentry-auth", "x-api-key", "x-csrf-token", "x-xsrf-token", "webhook-signature"}
IP_HEADERS = {"x-forwarded-for", "x-real-ip", "cf-connecting-ip", "true-client-ip", "forwarded"}
BASE_DENY = set(DENY_KEYS)


def _words(key):
    w = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", key).lower()
    w = re.sub(r"[^a-z0-9]+", "_", w)
    return re.sub(r"^_|_$", "", w)


def sensitive_key(key, deny):
    w = _words(str(key))
    if not w:
        return False
    if w in deny or w.replace("_", "") in deny:
        return True
    padded = "_" + w + "_"
    return any("_" + d + "_" in padded for d in deny)


def _luhn(digits):
    total, dbl = 0, False
    for ch in reversed(digits):
        d = ord(ch) - 48
        if dbl:
            d *= 2
            if d > 9:
                d -= 9
        total += d
        dbl = not dbl
    return total % 10 == 0


def _looks_random(s):
    return bool(re.search(r"\d", s, re.ASCII)) and bool(re.search(r"[a-z]", s)) and bool(re.search(r"[A-Z]", s))


def _query(m):
    sep, k, v = m.group(1), m.group(2), m.group(3)
    return sep + k + "=" + FILTERED if v and sensitive_key(unquote(k), BASE_DENY) else m.group(0)


_A = re.ASCII
BUILTIN_VALUES = [
    (re.compile(r"-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]{0,40}PRIVATE KEY-----|\Z)", _A), lambda m: FILTERED),
    (re.compile(r"\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}", _A), lambda m: FILTERED),
    (re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b", _A), lambda m: FILTERED),
    (re.compile(r"\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b", _A), lambda m: FILTERED),
    (re.compile(r"\bxox[abposr]-[A-Za-z0-9-]{10,}", _A), lambda m: FILTERED),
    (re.compile(r"\bwhsec_[A-Za-z0-9+/=_-]{12,}", _A), lambda m: FILTERED),
    # One lookbehind per escape: Python's have a fixed width.
    (re.compile(r"mvd_[A-Za-z0-9_-]{43}|(?:(?<![A-Za-z]{2})|(?<=%[A-Fa-f]{2})|(?<=\\x[A-Fa-f]{2})|(?<=\\u[0-9A-Fa-f]{2}[A-Fa-f]{2}))fs_[0-9a-f]{64}", _A), lambda m: FILTERED),
    (re.compile(r"\b(Bearer|Basic|Token|Claim|Host)\s+[A-Za-z0-9._~+/=-]{8,}", _A), lambda m: m.group(1) + " " + FILTERED),
    (re.compile(r"([?&;])([^=&#\s?;]{1,64})=([^&#\s;]*)", _A), _query),
    (re.compile(r"(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])", _A), lambda m: FILTERED if _looks_random(m.group(0)) else m.group(0)),
    (re.compile(r"(?<![\d.])\d(?:[ -]?\d){12,18}(?![\d.])", _A), lambda m: FILTERED if _luhn(re.sub(r"\D", "", m.group(0), flags=_A)) else m.group(0)),
    (re.compile(r"[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})*\.[A-Za-z]{2,24}\b", _A), lambda m: EMAIL),
]


def truncate_ip(ip):
    v = re.sub(r'^"|"$', "", re.sub(r"^for=", "", ip.strip(), flags=re.I))
    b = re.match(r"^\[([^\]]*)\](?::\d{1,5})?$", v, _A)
    v = b.group(1) if b else re.sub(r"^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$", r"\1", v, flags=_A)
    m = re.match(r"^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$", v, _A)
    if m:
        return "%s.%s.%s.0" % (m.group(1), m.group(2), m.group(3))
    if ":" in v:
        parts = [p for p in v.split("::")[0].split(":") if p]
        parts = parts[:3] + ["0"] * max(0, 3 - len(parts))
        return ":".join(parts) + "::"
    return v if v == "{{auto}}" else FILTERED


class Scrubber:
    def __init__(self, rules=None):
        rules = rules or {}
        self.deny = set(DENY_KEYS) | {w for w in (_words(k) for k in rules.get("keys", [])) if w}
        extra = []
        for p in rules.get("patterns", []):
            if not isinstance(p, str) or not p or len(p) > 200:
                continue
            try:
                extra.append((re.compile(p), lambda m: FILTERED))
            except re.error:
                pass
        self.rules = BUILTIN_VALUES + extra

    def text(self, s):
        for rx, repl in self.rules:
            s = rx.sub(repl, s)
        return s

    def value(self, v, depth=0):
        if isinstance(v, str):
            return self.text(v)
        if not isinstance(v, (dict, list, tuple)) or depth > 12:
            return v
        if isinstance(v, (list, tuple)):
            return [self.value(x, depth + 1) for x in v]
        return {self.text(k) if isinstance(k, str) else k: FILTERED if sensitive_key(k, self.deny) and x is not None and x != "" else self.value(x, depth + 1) for k, x in v.items()}

    def headers(self, h):
        out = {}
        for k, x in h.items():
            lk = str(k).lower()
            if lk in DROP_HEADERS:
                continue
            if not isinstance(x, str):
                out[k] = FILTERED if sensitive_key(k, self.deny) else self.value(x)
            elif lk in IP_HEADERS:
                out[k] = ", ".join(truncate_ip(re.sub(r"^for=", "", p, flags=re.I).replace('"', "")) for p in x.split(","))
            else:
                out[k] = FILTERED if sensitive_key(k, self.deny) else self.text(x)
        return out

    def event(self, e):
        rest = {k: v for k, v in e.items() if k not in ("request", "user", "event_id", "contexts")}
        out = self.value(rest)
        if "event_id" in e:
            out["event_id"] = e["event_id"]
        contexts = e.get("contexts")
        if isinstance(contexts, dict):
            ctx = self.value({k: v for k, v in contexts.items() if k != "trace"})
            trace = contexts.get("trace")
            if isinstance(trace, dict):
                t = self.value(trace)
                for k in ("trace_id", "span_id", "parent_span_id"):
                    if k in trace:
                        t[k] = trace[k]
                ctx["trace"] = t
            out["contexts"] = ctx
        user = e.get("user")
        if isinstance(user, dict):
            out["user"] = self.value({k: v for k, v in user.items() if k != "ip_address"})
            if isinstance(user.get("ip_address"), str) and user["ip_address"]:
                out["user"]["ip_address"] = truncate_ip(user["ip_address"])
        request = e.get("request")
        if isinstance(request, dict):
            req = self.value({k: v for k, v in request.items() if k not in ("headers", "cookies", "env")})
            if isinstance(request.get("query_string"), str):
                req["query_string"] = self.text("?" + request["query_string"])[1:]
            if isinstance(request.get("headers"), dict):
                req["headers"] = self.headers(request["headers"])
            env = request.get("env")
            if isinstance(env, dict):
                env_out = self.value(env)
                if isinstance(env.get("REMOTE_ADDR"), str):
                    env_out["REMOTE_ADDR"] = truncate_ip(env["REMOTE_ADDR"])
                req["env"] = env_out
            out["request"] = req
        return out

    def breadcrumb(self, b):
        return self.value(b)


def mue_scrub(rules=None):
    """Keyword arguments for sentry_sdk.init: the same rules as @mue/telemetry and the gate. Never drops an event."""
    s = Scrubber(rules)
    return {
        "before_send": lambda event, hint: s.event(event),
        "before_breadcrumb": lambda crumb, hint: s.breadcrumb(crumb),
    }
