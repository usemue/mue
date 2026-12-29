# mue-voice: the voice hub

Hear and answer your Mue project leads with the screen off, on a long walk, from one or several Mue
servers. The hub is a small service that acts in each Mue server as you. Two front ends use it:

- **A walk client**: a phone app that reads a playlist of news aloud with the phone's own voice. You reply
  with short recordings, and the hub transcribes them. It calls the hub's **walk API** below, with a device
  token from pairing. (The Android walk app in `../mue-phone` follows the same rules but talks to each Mue
  server directly, without the hub.)
- **The phone line** (optional, off unless configured). An ElevenLabs voice agent on a Twilio number:
  you call it, and Mue rings you back when something needs you. It is the "Call Mue" mode,
  and is described from "What you can do on a call" on.

```
walk client ── /walk/* (device token) ────────────┐
                                                  ▼
your phone ── Twilio number ── ElevenLabs agent ──▶ mue-voice ──▶ Mue server A (as you)
   (optional phone line)          ▲   webhooks       │    └─────▶ Mue server B (as you)
                                  └─ outbound call ◀─┘ watcher ◀── /v1/sync of each
```

- **The voice agent** (ElevenLabs Agents, on your Twilio number) holds the conversation. A lead takes
  10–115 s to wake, so the leads never talk on the call themselves: the agent answers right away and
  hands work to the leads through the relay.
- **The hub** (`src/hub.ts`) is an ordinary Mue client on every server you list, acting as you through
  your own CLI session there (device `voice`). It needs no change to Mue.
- **The relay** (`src/relay.ts`) serves the agent's tools as webhooks, when the phone line is on.
- **The watcher** (`src/watcher.ts`) listens to each server's `/v1/sync`. During a walk window, when a
  decision or a lead post is waiting on any server, it calls you (phone line only).
- **The walk API** (`src/walk.ts`) serves the app.

## Several servers

`MUE_VOICE_SERVERS` lists them: a short name, the URL and a token file for each. The hub holds one Mue
session per server and reads them all:

- The news is merged: decisions from every server first, then lead posts, then FYIs.
- Every item and every tool result says which `server` it is from.
- A project slug that exists on two servers is named `server/slug` (`usemue/garden`). A spoken name that
  could mean either is refused with the choices.
- The "briefed up to" cursor is kept per server: hearing an item moves only its own server's cursor.
- If one server is down, the others still answer; the failure is logged. With one server, its failure is
  the answer. A server down when the hub starts is logged and served once it is back. While a server is
  down, a project name said without its server is refused (it could be on that server too): say
  `server/slug`.

## Pair the app

The app's only credential is its pairing with the hub. It never holds a Mue session.

```sh
MUE_VOICE_ENV=… bun run pair                    # prints a QR code; it works once, for 15 minutes
MUE_VOICE_ENV=… bun run devices                 # lists paired devices
MUE_VOICE_ENV=… bun run devices revoke <id>     # unpairs one (a lost phone)
```

- The QR code holds `mue-voice://pair?hub=<MUE_VOICE_PUBLIC_URL>&code=<code>`.
- The app trades the code once, with `POST /pair {code, name}`, for `{device_id, token}`.
- The hub stores only SHA-256 hashes of codes and tokens, in `$MUE_VOICE_HOME/devices.json` (0600).
- That file is read on every request, so pairing and revoking work while the hub runs. Changes to it are
  made under a lock file on a fresh read, so the hub and `bun run devices revoke` never undo each other.
  A revoked token gets 401 at once, and its open socket is closed (code 4401) within a minute.
- Every `/walk/*` route needs `Authorization: Bearer <token>`, and answers 401 without a paired one.

## The walk API

Answers are JSON. Refusals are `{ok: false, say}` (422 unless noted); the app reads `say` aloud. So are
failures: 502 when Mue refused or a server can't be reached, 503 when speech to text failed, 500 for anything
else. The details go to the hub's log, never to the phone.

| Route | Body | Answer |
|---|---|---|
| `GET /walk/items` | | `{items}`: the playlist, decisions first. Each item has `id`, `server`, `kind` (`decision`, `lead_post` or `fyi`), `ask` (true when it needs an answer), and a speakable `header`, `body` (the first paragraph) and `more` (null, or the longer text). It also carries `project` and `from` for a lead post, and `ask_id` and `options` for an ask. |
| `POST /walk/heard` | `{item_id}` | The item was played to its end: its server's cursor moves past it, and no other server's. A lead post marks that lead thread heard up to it, as a briefing page does. |
| `POST /walk/clips` (`?nonce=` for a yes) | raw audio, its type in `content-type`, at most 10 MB | `{clip_id, transcript}`. The hub transcribes the clip itself, with ElevenLabs speech-to-text (`ELEVENLABS_API_KEY`; without it, 503). The audio is not kept. A clip belongs to the device that sent it, lives an hour, and can be used once. A yes to a read-back is uploaded with that read-back's nonce in `?nonce=`; other clips leave it out. |
| `POST /walk/reply` | `{clip_id, item_id}` or `{clip_id, project, server?}` | The clip's transcript is posted to the lead, as you, with the spoken tag. The lead is the item's project's (a lead post, or an ask raised in a lead thread), or the named project's. Text sent by the app is ignored. The same clip sent again returns the first answer and posts nothing more (an offline retry). A send that failed does not use the clip up: send it again. |
| `POST /walk/propose` | `{item_id, clip_id}` (or `server` + `ask_id`) | The read-back. The answer is the clip's transcript, matched to the ask's options. You get `{say, nonce, answer, expires_at}`, and nothing is decided. |
| `POST /walk/confirm` | `{nonce, clip_id}` | The clip of your yes. The ask is answered once, on its own server, if all of these hold: the nonce is this device's, fresh and unused (any attempt spends it); the clip was uploaded with that same nonce (`/walk/clips?nonce=`); the hub received the clip after the read-back (when its upload arrived, not when its transcript was ready: the hub can't know when the phone recorded it); and its transcript is a plain yes to that answer. |
| `GET /walk/socket` | WebSocket | Sends `{"type":"changed"}` when the playlist's items change, so the app fetches `/walk/items` again. |

**How the app uses it.**
1. It plays the items in order.
2. It reports `heard` for each item played to its end.
3. In the reply window, it records a clip and sends it to `/walk/clips`.
4. It reads the transcript back with a countdown, then sends `/walk/reply`.

For an ask, it sends the answer clip to `/walk/propose` and reads `say` aloud. Only after the read-back has
played does it record the yes, upload it to `/walk/clips?nonce=<that read-back's nonce>`, and send it to
`/walk/confirm`. A yes uploaded without that nonce (a clip queued in a dead zone, a reply that was just
"yes") or with another read-back's nonce is refused. A tap never approves anything: there is no route that
answers without a clip of your voice.

## What you can do on a call

| Say something like | Tool | What happens |
|---|---|---|
| (your PIN, on a call you make) | `verify_pin` | Nothing else runs until it is right. A wrong PIN ends the call; three in 24 h switch calls in off. |
| "What's new?" | `briefing` | Decisions first, then lead posts, then FYIs, three at a time, read as plain speech. Long posts give the first paragraph and offer "more". |
| "Which projects are there?" | `projects` | The projects you own that have a lead. |
| "Tell the garden lead to look at the slow page load" | `message_lead` | Posts your words to that project's lead thread, as you, with a tag saying they were spoken by phone. The lead wakes as usual. |
| "Approve the garden redesign" | `propose_answer`, then `confirm` | The agent reads the answer back and waits for your yes. Only then is the ask answered. Asks whose answer does more than record it (a configuration merge) are refused. |
| "Is there anything to try?" | `list_previews` | The live previews you may open, on any server: agents' running apps. |
| "Open the garden one" | `open_preview` | A call can't show a link, so it tells you what to tap: the walk app (`../mue-phone`) lists the same previews under **Previews**, and opens them in your browser. |
| "I'm out for five hours, call me when something's ready" | `walk` | Mue may call you until then. "Walk over" (`walk(0)`) stops it. Outside a walk, Mue never rings. |

You can't merge, change configuration or cancel work by phone. Ask a lead to do it; its own rights and
asks apply.

## When Mue calls you

Only with the phone line on. All of these are set in the env file; the defaults are shown.

- Only during a walk window you set by phone, and only between `MUE_VOICE_CALL_HOURS` (09:00-21:00, in
  `MUE_VOICE_TZ`, America/Toronto). News that arrives at night waits for the morning.
- Only for a decision (a blocking ask or an approval) or a post from one of your project leads. An FYI
  alone waits for the next call.
- It batches: it waits 10 min from the first piece of news (`MUE_VOICE_BATCH_MINUTES`), then makes one
  call for everything waiting. It leaves at least 30 min between answered calls (`MUE_VOICE_MIN_GAP_MINUTES`).
- **Answered or missed:** a call counts as answered only when its post-call webhook shows you spoke in it.
  The agent waits for your reply to "Is now a good time?" before it runs any tool. A tool it runs is no
  proof that you are there. A call is missed when it is busy or not answered, the platform fails to place
  it, it reaches voicemail (the agent's voicemail detection ends it, with no message), it ends without a
  word from you, or no post-call webhook comes within 5 min after the call cap. The watcher retries 15 min
  later (`MUE_VOICE_RETRY_MINUTES`), at most 3 times (`MUE_VOICE_RETRIES`). Then it stops until you call in
  or set a new walk. Your phone's voicemail is never used.
- **Nothing is lost.** The news stays in Mue. The relay keeps only a "briefed up to" cursor, and moves it
  past a briefing page only when the agent asks for the next page after reading it out in full. On a call
  Mue placed, those pages count as heard only once the call ends as answered. A missed call (voicemail
  included) leaves them unheard. If the line drops mid-page, that page is read again on the next call.
- A call lasts at most 30 min (`MUE_VOICE_MAX_CALL_MINUTES`): the agent's own limit, and the relay
  refuses tools after it.

## Safety

- **The walk API decides with the hub's own transcript.** A reply, an answer and the yes that confirms it
  are all clips the hub transcribed itself. The app can't pass text for any of them. `/walk/confirm` needs:
  - a nonce bound to (server, ask, answer, device), living 2 minutes, spent by any attempt;
  - a yes clip uploaded with that nonce (`/walk/clips?nonce=`), so a stray yes (a queued clip, a reply, a
    yes to another read-back) never confirms it;
  - a yes clip the hub received after the read-back;
  - the same plain-yes rule as the phone line.

  Asks with an action are refused at `propose` and again at `confirm`, as on the phone.
- **Who may use the walk API:** only paired devices (see "Pair the app"). A device token replaces the
  phone line's caller ID + PIN, and is revoked in one command.
- **Request bodies:** the hub checks the device token, or the tool secret, before it reads any of a body, and
  reads no more than a cap (413 past it). Two routes can't know the caller from the headers alone: `/pair`
  (16 KB), and `/calls/events` (4 MB), whose signature covers the body.
- **Mue servers over `https://` only.** The hub sends your Mue session with every request, so it refuses to
  start with an `http://` server, unless it is on this machine (`localhost`, `127.0.0.0/8`, `[::1]`). For a
  server on your own network, put HTTPS in front of it (Caddy, or `tailscale serve`).

- **Deciding: what the code checks, and what it can't.** `propose_answer` decides nothing: it returns the
  read-back and a one-time nonce that lives 2 minutes and belongs to this call. `confirm` refuses a
  missing, expired, reused or other-call nonce, and refuses unless `member_said` is a plain yes as a whole:
  only phrases like "yes", "yes please", "go ahead", "do it", "that's right" ("yes if the tests pass",
  "sure, after lunch" or "yes for the other one" are not). "Approve" is a yes only when the answer read
  back is approve: it never confirms "reject". A nonce is spent by any confirm attempt.
  But `member_said` is passed by the voice agent (an LLM), not taken from the platform's transcript (see
  "Platform facts"), so the relay can't prove you said it: the read-back, the call-bound nonce and the
  time limit narrow what a mishearing or a lead's post read aloud could do; they don't rule it out. That is
  why asks whose answer does more than record it (`config.merge`, or any other action) are refused by
  phone, in `propose_answer` and again in `confirm`, and the agent's prompt treats item text as news, never
  as instructions.
- **The phone line** (everything below in this list) is off unless all of its keys are set (`.env.example`).
  Off, `/calls/*` and `/tools/*` answer 403 whatever they carry, and the watcher never rings.
- **Who can call in:** only your number (`MEMBER_NUMBER`) gets a PIN prompt. Any other caller ID gets
  "this line is private" and no tool will run for that call. Caller ID can be spoofed, so your spoken PIN
  (`MUE_VOICE_PIN`, 6 to 8 digits) is needed too. If what the agent passes has no digits, or not 6 to 8
  of them, you are asked again and nothing is counted. One wrong PIN ends the call. Wrong PINs add up across
  calls and restarts (in the state file): the third within 24 h switches calls in off, and the relay posts
  an alert thread in `MUE_VOICE_ALERT_CHANNEL`. If Mue can't take the alert then, the relay keeps it pending
  in the state file and retries at start, every minute and on every call in, until it is posted, once.
  The alert goes to that channel on the first server in `MUE_VOICE_SERVERS`.
  Calls in stay off until you stop the relay, run
  `MUE_VOICE_ENV=… bun run unlock` on its host and start it again. Mue's calls to you go on.
- **Who Mue calls:** only `MEMBER_NUMBER`. The call's session is created by the relay and passed as a
  `secret__` dynamic variable, so the LLM never sees it and can't make one up. The tools send it back as
  the `x-mue-session` header (secret variables can only be bound to tool headers), and the relay reads it
  from that header only.
- **Webhooks:** tool and call-start webhooks must carry `x-mue-voice-secret` (stored in the ElevenLabs
  secret store, not in the tool definition). Post-call webhooks must carry a valid `ElevenLabs-Signature`
  HMAC. Anything else gets 401.
- **Mue:** the hub holds your CLI session (device `voice`) on each server, so leads trust its posts as
  yours. Revoke it in that server's Sessions page (or `mue session-revoke`) and the hub stops acting there
  at once. Every spoken post ends with
  _(Spoken by phone and transcribed; it may be misheard.)_ so a lead asks back when unsure. Answers to
  asks are stored as said, with no tag: an ask's options must match exactly.
- **Spend:** set a monthly cap in ElevenLabs (and in Twilio, with the phone line). With the defaults, at
  most about 4 attempts per batch of news and 30 min per call. Walk-mode clips cost speech-to-text only.

## Platform facts

The design rested on three facts nobody had checked by hand. All three hold for ElevenLabs, so Vapi (the
fallback) is not needed.

1. **Silence is billed at 5%.** "Voice only calls are charged based on the call duration, with a 95%
   discount for periods of silence longer than 10 seconds."
   ([cost page](https://elevenlabs.io/docs/help-center/product/eleven-agents/how-much-does-eleven-agents-cost)).
   The agent's `retranscribe_on_turn_timeout` turns that discount off; this agent doesn't set it.
2. **Outbound calls through an imported Twilio number work.** `POST /v1/convai/twilio/outbound-call` takes
   `agent_id`, `agent_phone_number_id`, `to_number` and optional `conversation_initiation_client_data`
   (with `dynamic_variables`), and answers `success`, `message`, `conversation_id` and `callSid`
   ([API reference](https://elevenlabs.io/docs/eleven-agents/api-reference/integrations/twilio/outbound-call)).
   When the request carries client data, the inbound call-start webhook does not run for that call
   ([personalization](https://elevenlabs.io/docs/eleven-agents/customization/personalization)).
3. **Per-tool auth headers work, but tool requests are not signed.** A webhook tool can send any custom
   header, and its value can come from the workspace secret store: "Add custom authentication headers with
   any name and value" ([webhook tools](https://elevenlabs.io/docs/eleven-agents/customization/tools/webhook-tools)).
   In the API, a header value can be `{ "secret_id": … }`
   ([tools API](https://elevenlabs.io/docs/eleven-agents/api-reference/tools/create)). The docs describe no
   signature on tool requests, so tool and call-start webhooks are checked against the shared secret header.
   Post-call webhooks are HMAC-signed ([post-call webhooks](https://elevenlabs.io/docs/eleven-agents/workflows/post-call-webhooks)).

Two smaller findings changed the build:

- **The `ElevenLabs-Signature` format isn't on the docs pages.** They only point to the SDK's
  `constructEvent`. The relay checks the SDK's format: `t=<unix seconds>,v0=<hex HMAC-SHA256 of "<t>.<body>">`,
  at most 30 min old. If post-call webhooks get a 401 in the relay's log, this is the first thing to check.
  Calls out need them: only the post-call webhook shows you spoke in a call. Without it, every call out
  counts as missed (after the call cap plus 5 min), and its news stays unheard.
- **There is no documented way to read the transcript during a call**: `GET /v1/convai/conversations/{id}`
  doesn't say that it is filled before the call ends. So `confirm` checks your last words as the agent
  passes them in `member_said` (its prompt says to pass them verbatim), not the platform's own transcript.
  The read-back, the call-bound nonce and the 2-minute limit are still enforced by the relay.

## Set it up

**For the walk app only**, you need:
- an ElevenLabs API key that can use speech-to-text;
- a CLI login ticket on each Mue server: `mue ticket cli-login <your handle>` (each lasts 15 minutes).

Then:

```sh
cd apps/mue-voice && bun install
mkdir -p ~/.config/mue-voice && cp .env.example ~/.config/mue-voice/voice.env
chmod 600 ~/.config/mue-voice/voice.env     # the hub refuses to start otherwise
$EDITOR ~/.config/mue-voice/voice.env       # MUE_VOICE_SERVERS, MUE_VOICE_PUBLIC_URL, ELEVENLABS_API_KEY
export MUE_VOICE_ENV=~/.config/mue-voice/voice.env
bun run login --server usemue --ticket <the ticket>   # once per server: writes its token file (0600)
bun run pair                                           # then scan the QR code with the app
```

**For the phone line as well**, follow the steps below. Only you can do steps 1–4 (accounts, money and
keys). They need nothing from this repository.

1. **Twilio:** open an account and buy a Canadian local number (about US$1.15/month). Set a spending limit.
   Raise the trial 10-min call limit by upgrading the account.
2. **ElevenLabs:** open an account and set a monthly usage cap. Under Phone Numbers → Import → From Twilio,
   import the number with your Twilio Account SID and Auth Token. Note its phone number ID (`phnum_…`).
   Create an API key that can manage agents, tools, secrets and phone numbers.
3. **Secrets:** generate the tool secret with `openssl rand -hex 32`. The post-call webhook's HMAC secret
   comes from ElevenLabs when you create that webhook (below).
4. **Mue:** log the hub in to each server, as above.

Then, on the host that will run the relay (deploying it as a service is not covered yet):

```sh
$EDITOR $MUE_VOICE_ENV                      # fill in the phone line block (see .env.example): all of it
bun run agent:sync                          # creates the agent and its tools; prints ELEVENLABS_AGENT_ID
$EDITOR $MUE_VOICE_ENV                      # add ELEVENLABS_AGENT_ID, then run agent:sync again after any change
```

`agent:sync` is safe to run again: it updates the secret, the tools (matched by name) and the agent in
place, from `src/agent/definition.ts`.

Then in the ElevenLabs dashboard:

- **Phone number:** assign the "Call Mue" agent to the imported number.
- **Agents → Settings → conversation initiation webhook:** URL `<MUE_VOICE_PUBLIC_URL>/calls/inbound`,
  header `x-mue-voice-secret` set from the secret `mue-voice-tool-secret` (agent:sync creates it). This is
  a workspace setting. `agent:sync` turns on "Fetch initiation client data from a webhook" for the agent.
- **Agents → Settings → post-call webhook:** URL `<MUE_VOICE_PUBLIC_URL>/calls/events`, with the
  transcript and call-initiation-failure events. Put its HMAC secret in `ELEVENLABS_WEBHOOK_SECRET`.

Save the Twilio number in your phone's contacts as "Mue", so you know who is calling.

## Run it

```sh
MUE_VOICE_ENV=~/.config/mue-voice/voice.env bun run start
```

It listens on `127.0.0.1:$MUE_VOICE_PORT` (7431). A reverse proxy must make it reachable at
`MUE_VOICE_PUBLIC_URL` over HTTPS: the app and the platform's webhooks need a public URL. Its state (walk
window, the cursor per server, missed calls, wrong PINs) is `$MUE_VOICE_HOME/state.json`, and its paired
devices are `$MUE_VOICE_HOME/devices.json` (default `~/.mue-voice`, both mode 0600). It logs the servers
it acts on, one line per call attempt and each miss.

## Develop

```sh
bun install
bun run check     # tsc + bun test
```

Tests run against a throwaway Mue: the `apps/mue` testkit starts its own Postgres cluster and a real
HTTP server with `/v1/sync`, so `apps/mue` needs its own `bun install` first. The walk tests run two such
Mues as two servers. The voice platform and speech-to-text are faked (a test clip's bytes are its
transcript), the clock is injected, and no test makes a provider call or uses a real phone number (they
use 555-01xx numbers).
