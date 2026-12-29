# mue-voice

A voice hub for Mue: a member hears and answers their project leads by voice, from the walk app or the
optional phone line, across several Mue servers. It is a Mue client like the CLI, not part of the Mue
server; telephony, the provider, pairing and when to call are its own policy (Mue provides mechanisms,
channels and clients provide policy).

## Language

- **Voice agent**: the hosted speech agent (ElevenLabs Agents) on the Twilio number. It holds the
  conversation and calls the relay's tools. It is not a Mue member.
- **Hub**: this service. It acts in each Mue server it lists as the member, through their CLI session
  there with device `voice`. **Server**: one of them, by its short name; every item and result carries it.
- **Phone line**: the voice agent on a Twilio number, with caller ID + PIN. Optional: all of its keys or none.
- **Relay**: the part of the hub that serves the phone line's tool and call webhooks.
- **Walk app** and **walk API**: the phone app that reads a **playlist** of items aloud, and the
  `/walk/*` routes it calls. **Clip**: a recording the app uploads; the hub transcribes it itself.
- **Paired device**: a phone that traded a 15-minute **pairing code** (`bun run pair`, a QR code) for a
  **device token**; only hashes are kept. It is the walk API's only credential, and the **walk session**
  a walk nonce is bound to.
- **Call session**: the relay's token for one call, passed to the agent as a `secret__` dynamic variable
  and sent back as the `x-mue-session` header on every tool call (secret variables only go in headers). Outbound calls start trusted; inbound ones need the caller ID and then
  the **PIN**. Three wrong PINs within 24 h, over any calls, **lock** calls in until `bun run unlock`.
- **Walk window**: the time during which Mue may ring the member (`walk(hours)`).
- **Watcher**: the part of the relay that decides when to ring: batch, gap, calling hours, retries.
- **Briefing**: the news read aloud, a page at a time. **Heard** means the agent asked for the next page
  after reading one out; only then does the **cursor** (per lead thread, plus the asks read) move. On an
  outbound call, those pages are held until the call is **answered**: the post-call webhook shows the
  member spoke. A tool call alone proves nothing (the agent may be talking to voicemail). A **missed** call
  drops them, so they stay news.
- **Briefed-up-to cursor**: kept per server. A walk item is **heard** when the app played it to its end.
- **Read-back** and **nonce**: `propose_answer` (or `/walk/propose`) returns both. `confirm` answers an
  ask only with a fresh nonce from the same call (or device) and the member's plain yes; on the walk API,
  the yes is a clip recorded after the read-back.
- **Spoken tag**: the line that ends every post made by phone, so a lead knows it may be misheard.

## Relationships

- **Hub → each Mue API**: `projects.list`, `previews.list`, `needs-me`, `threads.get` (always paged with `before`, which does
  not mark the thread read), `projects.lead` (with an idempotency key for walk replies), `asks.answer`, `threads.post` (the lock alert), `/v1/sync` (the session in its cookie, as the web client, never in the URL).
  No server change.
- **Voice agent → relay**: tool webhooks (`/tools/*`) and the call-start webhook (`/calls/inbound`)
  carry the shared secret header; post-call webhooks (`/calls/events`) are HMAC-signed.
- **Watcher → voice agent**: an outbound call through the platform's API, only to the member's number.
- **Walk app → hub**: `/pair`, then `/walk/*` with the device token; a WebSocket says the playlist changed.
- **Hub → speech-to-text**: a `Transcriber`; ElevenLabs speech-to-text when its API key is set.
