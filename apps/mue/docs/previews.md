# Live previews

An agent can run a server from its worktree for someone to look at (ADR 0022):
`mue preview start --cmd 'vite --port $PORT --strictPort --host 127.0.0.1' --title "New sign-in" --notes @what-to-try.md`. Its
wrapper runs the command on a port it picks (`$PORT`, 47000–47999), keeps it through a `question` exit, and ends it with
its thread, after 2 hours without use, after 24 hours, or on `mue preview stop <id>`. The command runs outside any sandbox,
so only a step whose access level (`runtime_mode`) is `full-access` may start one.

Its thread shows it, with its notes and an Open button, and so does Operations → Open previews; it opens in a browser, on an
address of its own. `mue thread` and `mue previews` print the same link. Its lineage's owner, its agent's managers, its
channel's admins, and installation admins and operators may open it.
`mue preview share <id>` lets its thread's readers in too (`--undo` takes that back), and `mue preview revoke <id>` signs
everyone out of it and ends the sharing, while it keeps running.

Previews need Bun 1.4.4 or later, for the server and for the wrapper (a compiled `mue` has the Bun it was built with). On an
older one they stay off and the log says why; the rest of Mue still runs, from 1.3.3 on.

Previews are off until the server has a domain to serve them from: see [below](#the-preview-domain). To try
them on one machine, `MUE_PREVIEW_DOMAIN=preview.localhost` needs no DNS or certificate. A wrapper runs two at once;
`previews: 4` in its `host.yaml` changes that, `previews: 0` allows none. `mue previews` and Operations → Open previews list
the open ones; admins and operators can stop any. `MUE_PREVIEW_DOMAIN=preview.localhost test/browser/run.sh preview`
checks all of it in a browser.

`scripts/preview.sh` is Mue itself as such a command: a throwaway server with demo data, its own home, database and ports, and
this checkout's UI served by Vite, so an edit shows at once. Opening it signs you in as a plain member
(its owner could act on the machine it runs on). By hand, it prints its address.

A channel can let work go on when nobody answers in time (an optimistic checkpoint): an exit whose ask defaults to a short
timed wait, which brings the same agent back.

```yaml
exits:
  checkpoint:
    kind: wait
    description: a live preview is open to try; with no answer in 90 minutes the work goes on
    ask: { pattern: question, to: owner, options: optional, default: { exit: go_on }, deadline: 90m }
  go_on:
    kind: wait
    description: taken by Mue when a checkpoint gets no answer; never take it yourself
    until: { duration: 1m }
```

## Companions

A companion is a program that acts for you: a script, a menu bar item, an AI assistant. It uses your CLI session and has your
rights. It never holds a preview's own sign-in: it gets a link to Mue, which signs your browser in.

`mue previews --json` prints `{ enabled, previews }`, the open previews you may see, newest first. In each, these fields stay
as they are; others may come and go:

```ts
{ id: string, thread: string, lineage: string,
  title: string | null,           // null: its agent gave none, or you may not read its thread
  state: "starting" | "live" | "stopping",
  url_open: string | null,        // opens it in a browser signed in to Mue; null until it is live
  expires_at: string,             // ISO 8601: it ends then, whatever uses it
  idle_expires_at: string,        // and then, if nobody uses it
  notes_md: string | null,        // what changed and what to try, in Markdown, as its agent wrote it
  wrapper: string,                // the machine that runs it
  shared: boolean }
```

`mue mcp` serves Mue to an AI assistant over MCP (stdio), as whoever `mue login` signed in on that machine. In an assistant that
takes a command, give it `mue mcp` (Claude Code: `claude mcp add mue -- mue mcp`). Its tools: `list_previews`, `open_preview` (the
link), `stop_preview`, `needs_me`, `read_thread`, `answer_ask`, `reply` and `ask_lead`. What it posts or answers counts as
yours, so let your assistant ask before it uses the last three. It does not answer an ask that merges a configuration draft or hands
work over: do that on the web or with `mue answer`.

It reads that login once, when it starts. When a tool says you are signed out, run `mue login`, then restart the assistant (or its
Mue MCP server).

Do not add `mue mcp` on an account (an OS user) that runs a wrapper. The agents the wrapper starts may load the same assistant
configuration, and `mue mcp` would act with your saved login, not with their claim: they could answer or post as you.

By voice, see `apps/mue-voice` (`list_previews` and `open_preview` on a call) and the walk app in `apps/mue-phone`, which lists
the previews you may open.

## The preview domain

Without `MUE_PREVIEW_DOMAIN`, live previews are off: nothing listens for them, `mue preview start` is refused with that
reason, and the web shows no preview controls. With it, each preview has a host name of its own under that domain, served by
the preview gateway, a listener apart from Mue's. The examples are for a Mue at `mue.example.com` and previews under
`mue-previews.dev`.

1. **Register a domain used for nothing else.** It must be a registrable domain of its own, not a subdomain of Mue's. A
   preview runs whatever an agent wrote, and browsers treat the pages of one registrable domain as one site: under Mue's,
   a preview could send requests that carry its session cookie. The server ignores such a value and logs why.
2. **Wildcard DNS.** Point `*.mue-previews.dev` (`A`, and `AAAA` if you have IPv6) at the machine Mue runs on. The domain
   itself needs no address.
3. **A wildcard certificate** for `*.mue-previews.dev`, over the DNS-01 challenge (HTTP-01 cannot give a wildcard). It proves
   the domain with a `TXT` record at `_acme-challenge.mue-previews.dev`, so the ACME client needs a credential for your DNS
   provider: limit it to this zone. One certificate covers every preview. Nothing is issued when a preview starts, so
   Let's Encrypt's weekly limit on certificates per domain does not matter.
4. **Tell the server**, then restart it. For the [systemd unit](self-hosting.md#run-as-a-service), `systemctl --user edit mue-server`:

   ```ini
   [Service]
   Environment=MUE_PUBLIC_URL=https://mue.example.com
   Environment=MUE_PREVIEW_DOMAIN=mue-previews.dev
   ```

   `MUE_PUBLIC_URL` is Mue's own address: a visitor to a preview signs in there. The gateway listens on `127.0.0.1:7421`;
   `MUE_PREVIEW_PORT` changes the port, which cannot be Mue's own.
5. **A reverse proxy** on the same machine (the gateway listens on loopback only) that ends HTTPS on port 443 and passes
   everything to the gateway over HTTP/1.1, never to Mue's own port. It must keep the `Host` header, which says which
   preview is meant, and pass WebSockets, which hot reload uses. Mue's own proxy must pass WebSockets too: the wrappers'
   tunnels come in there.

Caddy does both by default. It needs a build with the module for your DNS provider, here Route 53
(`xcaddy build --with github.com/caddy-dns/route53`):

```caddyfile
*.mue-previews.dev {
	tls {
		dns route53
	}
	reverse_proxy 127.0.0.1:7421
}
```

nginx has to be told, and its certificate comes from an ACME client of your choice:

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}
server {
    listen 443 ssl;
    listen [::]:443 ssl;           # drop this line on a host with IPv6 disabled
    server_name *.mue-previews.dev;
    ssl_certificate     /etc/letsencrypt/live/mue-previews.dev/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/mue-previews.dev/privkey.pem;
    client_max_body_size 0;        # the app decides, not nginx's 1 MB
    location / {
        proxy_pass http://127.0.0.1:7421;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_buffering off;       # streamed answers arrive as they are sent
        proxy_request_buffering off; # else uploads fill nginx's disk before the gateway checks who sends them
        proxy_read_timeout 1h;     # a quiet WebSocket is cut after 60 seconds otherwise
    }
}
```

To check it: the server's log says `live previews on *.mue-previews.dev, from 127.0.0.1:7421`, or why they stay off, and
`curl https://test.mue-previews.dev/` answers `There is no preview at this address.`, which is the gateway speaking.
