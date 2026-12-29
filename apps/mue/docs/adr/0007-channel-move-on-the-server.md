# 0007 · Moving a channel is worked out on the server

Status: accepted

## Context

The flow canvas can move a channel, with its sub-channels, under another parent. Computing a move in the browser from `config.export` and sending it as an ordinary draft is unsafe:

- `config.export` holds only what the reader may read. A restricted sub-channel was left behind under
  the old path, and a relative route to a channel the reader cannot see was not rewritten, so after
  the move it could land on another channel with the same name.
- A route a channel takes from a shared `_*.yaml` base resolves from the channel, so moving the
  channel could quietly send it somewhere else.
- The export was read at one revision and the draft based on a later one, so an edit merged in
  between was overwritten. A sub-channel added after the draft was made was stranded at the old path.

## Decision

- **`channels.move`** (`POST /v1/channels/:id/move`, `mue move <channel> --parent <channel>|/`)
  takes only the channel and its new parent. The server runs the pure `moveChannel`
  (`src/domain/channel-move.ts`) on the whole active configuration and returns a normal draft, with
  the new path. Merge, `mayApply`, propose and approval are unchanged.
- **Refused, naming nothing hidden:** a move that would change a file the mover may not read (403),
  and a move after which any channel's exit `create[].channel` or `on_error.channel` resolves to a
  different channel ID than before (409 `route_changed`). The second case is a route from a shared
  base; the base is not edited for one channel. The fix is to write the route in the channel first.
  A validation failure lists only files the mover may read.
- **A move draft stores everything it was worked out from.** `moveChannel` returns, besides the
  changes, every input it read and does not change (`Moved.unchanged`), and the draft stores each as
  `expect: unchanged`:
  - the moved folder (`channels/<from>/`): a sub-channel or file added, removed or edited there;
  - the destination folder (`channels/<to>/`, empty when the move was made): a channel created there
    would otherwise become a sub-channel of the moved one and inherit its access;
  - the new parent's `channel.yaml`: it was checked to be a channel, and the moved channels inherit from it;
  - every `_*.yaml` base, outside the moved folder, that a moved channel extends (the whole chain): its
    routes resolve from the channel, so a route added there after the check would follow the move.

  Files the move changes are checked as for any draft (409 if one changed since the base), and a new
  path as `absent` (409 `path_exists`, after which the flow canvas makes the move again under the next
  free name). Everything else the move reads resolves the same before and after it: channel references
  are path arithmetic, so a reference added later that still names an old path no longer resolves, and
  the merge's validation refuses it. A merge after any stored input changed answers 409
  `draft_conflict`, naming nothing, since a base can be one the merger may not read.
- **Expectations reveal nothing hidden.** A caller's `expect` may hold only `absent`, for a path the
  draft writes (422 `bad_expect` otherwise); `unchanged` is stored by the server, for a move's own
  guards only. A merge first checks the merger's authority, in one check before any comparison
  between revisions: who they are by the current configuration (role, membership and grants), over the draft as it
  was made. A channel admin must administer the channel that governs each touched path both as the draft was made and
  now. Someone who may not merge it now gets the same 403 whatever changed since, including a channel admin
  demoted after drafting, or one whose path a restricted sub-channel or a moved channel now governs, and an admin
  promoted since merges or approves it.

## Consequences

- Moving is a mechanism with no workflow policy. Agents and people use the same call.
- A move that is refused, or that conflicts at merge, has to be made again. Nothing is recomputed
  at merge time, so an approver always applies the diff they approved.
- References outside the configuration (a project's `channel_path`, webhook URLs by path, prose in
  prompts, scripts) are still not rewritten.
