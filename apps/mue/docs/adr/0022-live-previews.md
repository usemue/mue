# 0022 · Live previews

Status: accepted (2026-12-22: decisions D1–D8). Built in steps: the first added the records and the process, the second
the tunnel, the gateway and signing in, the third the thread's card, the agents' skill and `scripts/preview.sh`, the
fourth companions. Still to come: usemue's own preview domain.

## Context

An agent that builds a UI can describe it or attach screenshots, but nobody can click it before it is merged and
deployed. The machine it runs on is often not reachable by the person who asked, and an agent's shell dies with its turn
or is left running with a port open. A preview runs whatever an agent wrote, possibly on untrusted input, so where it is
served and who reaches it is a security decision, not a convenience.

## Decisions

- **D1, its own site.** Previews are served from a separate registrable domain, `MUE_PREVIEW_DOMAIN`, one subdomain each;
  never a subdomain of Mue's. Pages of one registrable domain are same-site: under Mue's they would send its session
  cookie with a request and could set cookies for it. Any self-hosted server sets its own. Unset (or invalid, or sharing
  Mue's registrable domain, which the server logs), the feature is off: nothing listens, a start is refused with that
  reason, and the web shows no preview controls.
- **D2, who.** A preview is seen by its lineage's owner, its agent's managers and its channel's admins. Installation
  admins and operators see every one, in Operations and with `mue previews`, and can stop any.
- **D3, what.** Only a command given to `mue preview start --cmd`, spawned by the agent's own wrapper. The server never
  sends a wrapper a command to run or an address to connect to: it names previews by ID, and the wrapper knows the rest.
  The command itself is never sent to the server.
- **D4, how long.** A preview is bound to its thread and wrapper, not to the claim: a `question` exit leaves it running for
  the person who answers, and the thread's next claim on that wrapper has it. It ends after 24 hours, or 2 without use. A
  wrapper runs 2 at once (`previews:` in its host.yaml; 0 for none).
- **D5–D8.** No Tailscale stopgap; no `ops.steer`; companions use `mue previews --json`, a stdio `mue mcp` and mue-voice's
  tools, no remote OAuth MCP; desktops over VNC wait for step environments.

## The process (step 1)

- **Asking.** While previews are on, the wrapper keeps a Unix socket per live agent claim, in its private (0700) scratch
  root, and a `preview-socket` file beside the claim's token that names it. A request carries the claim's token, and
  reaches only previews of that claim's thread. An untrusted thread's claim may start one: D2's narrower rule below limits
  who sees it.
- **Running.** `sh -c <cmd>` in the claim's worktree (the workspace's folder when the step has none), as the leader of its
  own process group, and where systemd user scopes work, in one with a 4 GB memory cap and a time limit that outlasts the
  wrapper. It gets a port from 47000–47999 as `PORT`, a `TMPDIR` that goes with it, the `PATH` of the shell that asked (a
  service's own has no package manager) and a short allowlist (`HOME`, `USER`, `LANG`…). The claim's token, variables and
  secrets are not in it. This is hygiene, not a sandbox: the command runs as the wrapper's user, with all that user can do.
- **Access level.** So a start is refused, before anything runs, unless the claim's effective `runtime_mode` is
  `full-access` (an unknown one is not): a preview must not be a way past the ceiling ADR 0020 (S2) sets. Whether lower
  levels get previews later, and in what sandbox, is not decided.
- **Ready** means 127.0.0.1 answers on that port, still does 300 ms later on the same listening socket (Vite first opens its
  port only to see whether it is free) and, on Linux, that the listener is one of the preview's own processes.
  `--ready-path /x` also asks that path for a status below 500. After 2 minutes, or 30 seconds once the command listens on
  some other port, or on its port but not on 127.0.0.1 (only `[::1]`, say), the start fails: it says what it saw, with the
  command's last output, and leaves nothing.
- **Ending.** SIGTERM to the group, SIGKILL after 5 seconds, then its `TMPDIR`. On Linux its processes are those in its
  group, in its systemd scope, or with `MUE_PREVIEW=<id>` in their environment, so one that left the group is found and
  ended too, and so is a server that rewrites its process title, which overwrites that environment. (Without a scope, a
  process that both left the group and lost the mark is not found.) The causes: `mue preview stop`; its thread settled,
  failed, was cancelled or migrated; the thread's next claim started on another wrapper; a limit; its command exited; its
  directory was removed (its own worktree, or a directory in it that one of its processes is in); another process holds
  its port; its wrapper drained, stopped, was pruned or lost its session; its agent was suspended; previews were turned
  off. The two limits and the last checks run on the wrapper's own clock, every 10 seconds, whether or not the server
  answers.
- **The record.** The `previews` row is `starting`, `live`, `stopping` (the server wants it ended, and why) or `ended`. A
  wrapper names its previews on each heartbeat and is told which to end, so a server-side cause takes up to 30 seconds. The
  first reason recorded is kept. An end the server did not hear is reported again; one it never hears of is closed by the
  next heartbeat that does not name it, or by the sweep once a limit is 5 minutes past.
- **Restarts.** `previews.json` in the wrapper's home lists what runs. A wrapper that starts kills what an earlier process
  left and restores nothing. It never signals a PID or group that was reused: the scope and the mark hold the preview's ID,
  and the recorded leader's group counts only while that PID's process has the start time (and boot) recorded for the leader.
  A leader that is gone proves nothing, so only the scope and the mark count then. A self-upgrade is a restart too: a wrapper
  upgrades when it has no live claim, so it ends previews that a thread waiting on a `question` still shows someone.
- **Seeing.** Someone who sees a preview without reading its thread's channel (an operator, a manager) gets its ID, agent,
  wrapper, port and times, but no title, notes or thread title. The preview of a thread that is untrusted now, whatever
  it was at the start (mail can taint it later), shows only to its lineage's owner, installation admins and operators.
- **Stopping** is for installation admins and operators, and for the agent on its own thread. D2 gives the other viewers
  no stop; widening that is a decision of its own.
- **Not covered.** A kill switch ends claims, not previews: stop those in Operations. Off Linux there is no way here to tell
  whose a port is, so the ownership checks are skipped. A command that listens on every interface, not only 127.0.0.1, is
  reachable on its machine's own network without any of Mue's checks, as any server an agent starts today is.

## Reaching one (step 2)

- **Tunnel.** The wrapper dials out: `wss://<server>/v1/host/tunnel` with its host session, only while it has a live
  preview. HTTP bodies and WebSockets are streamed, with keepalives and reconnect. The server addresses only preview IDs
  assigned to that wrapper, and the wrapper connects only to `127.0.0.1:<the port it gave that ID>`. It checks that the
  listener is the preview's own when it connects, not only on its 10-second clock. A stream is plain bytes to that port:
  the gateway writes the HTTP requests (a WebSocket's handshake among them), so what may pass is decided in one place, and
  the wrapper cannot be steered by a proxy setting in its environment (Bun's `fetch` sends even loopback through `HTTP_PROXY`). Each stream has its
  own window (256 KiB), so a slow viewer holds up no other; a tunnel carries 256 at once.
  A stream that is broken off (given up, revoked, its viewer gone, the tunnel lost) takes the wrapper's socket to the app
  with it, and what was queued there. One that ends (a WebSocket's viewer leaves) still gives the app what was sent, unless
  the app takes nothing of it for 60 seconds. What the kernel took by then, up to about 4 MB, can outlive the wrapper's
  socket until the app reads it, closes or exits.
- **Bun 1.4.4 or later**, at both ends. On Bun 1.3 a socket that was paused goes on reading for as long as its sender keeps
  up, all in one turn of the event loop, so no limit of ours can step in for both: a fast app whose viewers stop reading, or one fast connection to the gateway from
  someone not signed in, took a wrapper or Mue itself past 2.5 GB in seconds. On 1.4.4 both stay under 150 MB
  (`test/preview-memory.test.ts`; Linux). So on an older Bun the gateway does not start and the server logs why, which leaves
  previews off, and a wrapper refuses a start with that reason. The rest of Mue runs on 1.3.3 too.
- **Neither side is kept in memory for the other.** The gateway runs in Mue's own process, so what an app sends to a viewer
  that does not read, and what a viewer uploads to an app that does not, stays with its sender: per stream the gateway holds
  the window and a piece or two in passing. There is no limit on an upload's size. A connection carries one request and is closed, so bytes that
  follow a request are never taken for another; a request two readers could understand differently (two lengths, a length and
  chunks, two hosts) is refused. A WebSocket is passed on as bytes, from the handshake on. While an app does not read, its
  viewer's leaving goes unseen, so an app that takes nothing of an upload for 60 seconds is given up. The kernel makes room in steps of a megabyte or so,
  so an app that reads more slowly than about 25 KB/s can look the same.
- **A listener of its own** (`node:net`), not Bun's HTTP server: a WebSocket is passed on as bytes, and `Bun.serve` ends one
  itself and gives out whole messages. It was written when `node:http` could not do it either: on Bun 1.3 that takes a whole
  upload into memory. On 1.4.4, which previews now need, `node:http` does hold back uploads and upgraded sockets, and cuts a
  broken answer (measured 2026-12-22). So it could take this listener's place. The gateway keeps its own for now because the
  HTTP/1.1 reader stays either way, for the app's side of the tunnel, and what the listener refuses and limits is tested as it is.
- **What the gateway's listener limits**, having no HTTP server under it: a head of 64 KB and 200 headers, in 30 seconds; 10
  interim (`1xx`) answers; 255 seconds of silence in the middle of an upload; and 256 KB read only to be thrown away. Of an upload it refuses, or that
  the app answered early, it reads no more than that, and ends its side 2 seconds after the answer, so the answer is not overtaken
  by a reset. Every connection it has ended it drops 5 seconds after the last byte is written, whether or not the viewer closed
  its side or left; what the kernel still holds for a slow reader goes on to it. A viewer that sends that much after its request is cut off. Small chunks are joined and long bodies
  give way, so one viewer or app holds up no other request. It does not limit how many connections are open (Bun's server
  does not either), how long an app takes to answer, or how long a viewer takes to read.
- **Gateway.** A separate listener (`127.0.0.1:7421`, `MUE_PREVIEW_PORT`; one it cannot listen on leaves previews off, and Mue up) that routes by `Host` and mounts no `/v1` route. It
  rewrites `Host` to `localhost:<port>` and sets `X-Forwarded-Proto` and `X-Forwarded-Host`. A preview's host name is its ID
  with a hyphen (`pv-….mue-previews.dev`), as a host name takes no underscore. Its address is HTTPS, except on a
  `.localhost` domain: there it is HTTP on the gateway's port, which browsers treat as secure. An answer that breaks off has
  its connection cut, never closed as if complete, or a browser would cache half a module.
- **Sign-in.** `GET /v1/previews/<id>/open` on Mue, under its normal session (signed out goes through login and back), checks
  access and mints a single-use ticket that lasts 60 seconds. `/__mue/auth?t=…` on the preview's origin redeems it, sets
  `__Host-mue_preview` (HttpOnly, Secure, `SameSite=Lax`, 12 hours, stored hashed) and drops the ticket from the URL, with
  `Referrer-Policy: no-referrer`. Without a valid cookie a request goes to the open link, and nothing reaches the worker.
  Access and liveness are checked again at least every 60 seconds, for open WebSockets too: in fact on every request, every
  30 seconds, and at once when the preview is unshared, revoked or ended, or a member is suspended. A viewer's session belongs
  to the Mue session that opened it, and ends when that is signed out, runs out or its member is suspended.
- **Previews are same-site with each other**, so the gateway keeps them apart. A WebSocket or a request with an unsafe method
  whose `Origin` is not the preview's own is refused; an allowed one has `Origin` rewritten to match `Host`. A subresource
  request from another preview (`Sec-Fetch-Site: same-site`) or another site is refused, so a preview cannot be framed
  either; a link to it works. The preview cookie is stripped before forwarding,
  `Domain=` is removed from the app's `Set-Cookie`, and its `Clear-Site-Data` is dropped (it would clear the cookies of the
  whole domain, and with them the viewer's sessions with other previews).
- **Access.** The lineage's owner, the agent's `manager:` chain, channel admins, and installation admins and operators.
  `mue preview share <id>` (`--undo`) adds the thread's readers. `mue preview revoke <id>` removes sharing and ends every
  viewer session and ticket; the process keeps running, and `stop` is what kills it. Both are for the default viewers,
  never for a claim. An untrusted claim's preview opens for its lineage's owner and installation admins only, and cannot
  be shared.
- **On its thread.** The thread page has a card per open preview, and `mue thread` the same facts, for whoever sees it by the rule
  above: a reader of the thread who does not see the preview is not told of it.
- **Without an answer.** An ask's default is its channel's (`ask.default`), never the asking agent's: whether work may go on
  unanswered is policy. An optimistic checkpoint is an exit configured for it ([Live previews](../previews.md)).
- **Use** is a viewer's HTTP request or WebSocket upgrade. An app's own pings do not keep it from the idle limit.
- **Not covered.** A page can still set a cookie for the whole preview domain from script, which other previews' apps then
  get (never the viewer cookie: `__Host-` forbids it). Listing the domain on the Public Suffix List would end that. Tunnels
  are known to the server process they reach, so previews need one server process, or a proxy that sends the tunnels and the
  preview domain to the same one.

## Companions (step 4)

- **The shape.** The fields of `mue previews --json` that [Companions](../previews.md#companions) lists are a contract: companions outside this repository
  read them. `url_open` is Mue's own link, so a companion never holds a ticket or the preview's cookie: whoever follows it
  signs in to Mue in their browser and is checked there.
- **`mue mcp`** is the CLI speaking MCP over stdio, as whoever it is signed in as, with that session and no other credential.
  Its eight tools are calls the CLI already makes, so the server decides what each may see and do. It is built on the official
  server SDK, because clients of two incompatible revisions of the protocol are in use (2026-07-28 dropped the opening
  handshake), and that serves both.
- **A model is on the other end, and it reads what others wrote.** So `answer_ask` answers only an ask that waits for the
  person, and refuses one whose answer does more than record it (a configuration merge, a hand-off), as the phone line does.
  Tools that act say so in their annotations, for the assistant to ask first. Reading a thread leaves the person's unread marks.
- **Not on an account that runs a wrapper.** An agent the wrapper starts may load the account's own assistant configuration,
  and the `mue mcp` started from it gets no claim credentials: it uses the person's saved login, so the agent could answer or
  post as them. So the docs say not to add it there, and the instructions it serves tell an agent on a claim to use the
  `mue` CLI instead. That is guidance, not a barrier: an agent running as the same OS user can reach that login anyway.
- **The login is read once**, at the start. Reading it again could change who, or which server, a session acts as midway. So after
  a session ends, `mue login` is not enough: the refusal says to restart the assistant too.
- **By voice** a link is no use, so `open_preview` checks that the preview can be opened and says where to tap: the walk app
  (`apps/mue-phone`), which talks to Mue itself, lists the previews its member may open and opens them in the phone's browser.

## Rejected

- **A subdomain of Mue's domain** (`*.preview.usemue.com`): same-site with Mue (D1).
- **The server sending the command, or a host and port to forward**: one compromised server would then run anything, or reach
  anything, on every wrapper's network.
- **Letting the agent's own background process be registered by port**: nothing would own its end, and the port could be
  anything already listening on the machine.
- **Ending the preview with the claim**: the person asked "is this right?" would find it gone.
