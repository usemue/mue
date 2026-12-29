# 0015 · Multi-page documents and tag facets

Status: accepted

## Context

The first slice of Docs turns `/docs` into a tag library and a writing workspace. A document can have several pages, so
two people (or a person and an agent) editing different pages never write the same file. The library filters by tags
written `group:value`. The CLI and agents edit the same files as the web, and their verbs must keep working.

## Decision

- **A multi-page document is a folder.** `<folder>/index.md` holds only front matter: `id`, `title`, `tags`, and
  `pages:`, a tree of `{ file, pages? }` with paths relative to the folder (a subpage's file sits in a subfolder named
  after its parent: `architecture/data-model.md`). Each page is its own `.md` with only `title:` in its front matter. A
  page gets no `doc_` ID: the server recognises a page because the nearest `index.md` above it lists it, and then
  leaves its front matter alone (`withId`). Any other Markdown file is a single-file document of one page. `index.md`
  is the manifest's name at every level, so no page is named so (a page titled Index is `index-2.md`).
- **The server guards the manifest, not the web.** Before any commit it refuses (422 `pages_invalid`) a `pages:` that
  nests deeper than 8, lists a file twice or a path outside the folder. Front matter is read in one place
  (`parseDoc`), and what it returns is never cyclic: invalid YAML, or a YAML alias cycle anywhere in the front matter
  (which no response could serialize), reads as no front matter. A plain write stores such a file as written,
  so Raw can save a repair in progress; `docs.meta` and a page rename, which edit the front matter, refuse it (422
  `front_matter_invalid`). A stored one reads, with its text. A manifest stored
  before these checks is walked with the same limits, so neither a request nor the startup reindex can be poisoned by
  it. A writer who cannot read a listed page cannot drop it from `pages:` or delete the document
  (403 `hidden_pages`, naming no page); `docs.document` says so as `can.restructure`, and the workspace offers no page
  list changes then. The shared page model is `src/domain/doc-pages.ts`.
- **Each change writes the files it is about, in one revision.** Editing a page writes that page alone. Renaming a
  page writes its file. Order, nesting, the title and the tags write only `index.md`. Adding or deleting a page writes
  the page and `index.md` in one commit. A page-list change edits the `pages:` entries in place, so a comment or a custom
  field on an entry stays with it; tag adds and removes edit the `tags:` list in place too. Text that reads as an
  HTML entity is written back with its `&` escaped, so an edit never turns literal `&copy;` into a character. Every
  block the editor writes afresh is read back and compared; one that would read differently (literal `<tag>`, a
  heading's last `#`, a line of `---`) is written with its literal punctuation backslash-escaped. A New document takes a path no file, folder or manifest entry holds.
- **Compound and metadata operations are server verbs** (v2, `server/doc-verbs.ts`): `docs.create`, `docs.meta`,
  `docs.pages` (add, rename, move, delete), `docs.restore` and `docs.delete` by `doc_` ID. Each is an intent anchored
  on file names, computed in the writer queue from the stored, unfiltered state at HEAD, committed once, and answered
  with the document and the bytes it stored. The web sends only intent: it never calls `docs.batch`, never renders or
  parses YAML (only the one splitter, `splitFront`) and never builds a `pages:` tree (`test/docs-web-boundary.test.ts`).
  A verb that deletes or replaces a file carries the revision it read of it (`bases`) and refuses `stale_base` when
  that file changed since, or when the document's manifest was somewhere else at that base (it moved since, so the
  same path may be another file); a move or add re-applies its anchors and refuses only when one is gone (`anchor_gone`).
  The CLI has every verb (`mue doc-page`, `mue doc-meta`, `mue doc-delete --id`); `docs.batch` keeps its shape and its
  manifest guards for `mue sync push`.
- **A write stores what it was sent** (v2): byte for byte, except that a document gets its `doc_` ID inserted (as the
  first front-matter key) or repaired, the CLI's explicit `--title`/`--tags` re-render the front matter, and a stale
  base merges. Every write answer says what was stored (`stored`) and the title and tags the server reads in it
  (`parsed`). A stale base on `docs/**/*.md` merges region by region (front matter, then body) with `mergeDoc`, the
  function the web session uses too; `test/merge-safety.test.ts` holds it to `git merge-file` (where it merges, git
  does, with the same bytes). Other paths keep git's merge. A `stale_base` names the revision and author of the
  file's last commit.
- **Every document under `docs/` has its own `doc_` ID** (v2). At startup the server gives each `docs/` document with no
  ID one (inserted as its first key) and, of files holding one ID, keeps it on the first by path and gives each other a
  new one: one commit, by `mue`, only when something changes (`identifyDocuments`). Pages, front matter that does not
  parse, and files outside `docs/` are left alone (a lead's notes are vouched by their last writer). Every server write
  already gave new files an ID, so this only meets files from before IDs, seeds and hand copies. The web therefore
  opens, saves and changes documents only by ID; a path in a URL is resolved to its ID by the first read, and a file
  with no ID opens read-only there, with its text (the CLI writes by path). A page a write unlists from its manifest is
  a document from that commit on and gets its ID in it, under the writer's name: so the writer must be allowed to edit
  every file of the final changeset, not only the files the request named, or the whole write is refused (added in
  review).
- **A document is its `doc_` ID** (v2). A write that introduces a duplicate ID (adds or changes a file's ID to one
  another file holds, at HEAD or in the same commit) is refused (`doc_id_taken`); duplicates from before keep saving
  with their ID unchanged. `docs.document?id=` resolves in the writer queue, after the startup reindex: two holders are
  `doc_id_ambiguous` (open it by path), none is 404 `deleted`. The web binds every save to the document and file it
  was made for (`doc_id` and `file`): the server refuses `target_moved` (with where the file is now) or `page_deleted`
  (the file or its document is gone, the path holds another document, or the file was deleted and added again since
  the save's base) rather than write elsewhere. A title or rename intent names the revision its lane read: a title
  another writer changed since is refused (`title_changed`) rather than overwritten (the CLI's `mue doc-meta` and
  `mue doc-page rename` take `--base` for it); tag adds and removes are deltas, a New document's too (`docs.create`'s
  `tags` and `remove_tags` apply to the tags its body's front matter has). A legacy path another writer converted reads
  as 404 with `moved_to`. A past revision is read by path: `docs.document?id=` with a `rev` is refused
  (`rev_needs_path`), since an ID names where a document is now.
- **A deleted document's ID is retired** (v2; migration 0035 `doc_ids_retired`). Once no file under `docs/` holds an ID,
  a write that gives a file that ID is refused (`doc_id_retired`: restore the document, or drop the `id:` line and the
  server gives the file a new one). Only Restore brings a retired ID back. A move in one commit (a rename, a folder
  move, a conversion) never retires the ID, as some file holds it in every commit, so identity is one chain per ID,
  never a history the server has to guess at. A document listed as another's page stops being a document, so its ID is
  retired too; unlisting it again by an ordinary write is refused, restoring the manifest brings it back. Any path a
  by-ID read resolves counts, not `docs/` alone, and only a Restore's commit clears a retired ID (for the documents that
  hold one after it). At startup, index rows for files HEAD no longer has (a crash between a commit and its reindex) are
  dropped and their IDs retired, and documents deleted before retirement existed are retired once from the history. A
  reindex writes its rows and the retirements they cause in one transaction, so a crash leaves both or neither. A
  document that holds a retired ID at HEAD can only be a Restore whose reindex never ran, so startup brings that ID back
  too. On a running server, a commit whose reindex fails, or whose revision label fails to insert, marks the projections
  stale; the label and the same catch-up are done in the writer queue before the next operation. A `mue sync` user who
  deletes a file and re-adds it with its old `id:` line in a later push is refused; a move in one push is fine.
- **Lane writes have receipts** (v2, migration 0035 `doc_writes`): the web's saves, creates, title/tag intents and
  renames carry a `write_id`; the server records what each committed, in the writer queue, for 7 days, and never
  applies a `write_id` twice. The commit carries the ID as a `Mue-Write:` trailer, so a receipt whose insert failed
  after its commit is rebuilt from the commit. A client that lost an answer asks `docs.receipt` instead of guessing. A New document's
  `create_key` is its create's `write_id`, so a retried create never makes a second document.
- **The session's surface is narrowed** (after 34 review rounds). Five rules remove classes that kept producing
  findings, instead of handling each case:
  1. (Folded into rule 6.) Page ops on a manifest whose front matter uses YAML anchors or aliases are refused.
  2. A page op, a rename or a title change made by ID from a revision at which the document's file (its manifest, or
     its single file) was somewhere else is refused (`document_moved`), never applied where the document is now (a base
     may be `r<n>` or a commit SHA; one naming no revision is refused, `base_unknown`). The
     session shows it failed and reads the document again; the user retries. Tag adds and removes are deltas and apply
     wherever the document is.
  3. An orphan's unsaved text offers Copy, Save as a new document and Discard. Save as a new page is not in this slice.
  4. A document shown deleted stays deleted in that tab until it is opened again: only the read that opening asks for
     decides, and no other answer or read revives or re-confirms it. A save refused because its document is gone
     orphans the draft and asks for a read, which decides; it never shows the document deleted by itself. A path URL
     never matches a session shown deleted, nor one left (its path may be stale); a path read that finds a document
     shown deleted under its ID asks a by-ID read instead of reviving it. An ID two files hold outside `docs/` reads,
     by path, with no ID: such a file opens read-only.
  5. One function joins a front-matter region and a body (`joinFront`): front matter whose closing `---` lost its line
     break gets one before a body. The editor, the merge, the conversion rebase and Save as a new document all use it.
  6. (After gate round 37.) The server edits front matter only when it can do so exactly: a title, tag or page change
     (`docs.meta`, `docs.pages`, the page file a rename writes, a create's header title and tags) on front matter with
     YAML comments, anchors or aliases, YAML the server would not write back as the same bytes (a number it would round
     or reformat, a folded scalar, an unindented list), or tags that are not a list of plain values, is refused
     (`front_matter_annotated`: edit it in Raw). The server writes flow lists as typed (`[a, b]`). It still reads normally,
     and Raw saves any bytes. The session shows the refusal as a failed intent, op or create.
- **Two tabs are two writers.** The session (one tab's drafts, write lanes, intents and locks: `web/doc-session.ts`)
  serializes this tab's writes per file and locks a document while one of its replacing operations runs. Another tab,
  the CLI or an agent is another writer, and relies on the server's merges and refusals like anyone else.
- **A single file under `docs/` becomes a folder when it gets a second page.** Elsewhere the server reads files by
  their fixed path (a lead's `lead.md`, a project's files), so the conversion is refused there (`convert_outside_docs`).
  `docs/x.md` becomes `docs/x/index.md` (the same
  `doc_` ID, minted now if it had none, and front matter, plus `pages:`), `docs/x/x.md` (the old body) and the new
  page, in one revision. The cost:
  links to `docs/x.md`, `--base` holders of it and path rules keyed on it stop matching. A path rule that names the file
  would silently stop protecting it, so the server refuses that conversion (`path_rule_names_file`) until an admin
  moves the rule to the folder. `docs.document` reports `became: { rev, from }`, and the workspace's Details points at
  the old path's history. The other option, keeping `docs/x.md` as page 1 beside a folder `docs/x/`, would have kept
  links but left one document in two places with two front matters.
- **Projections.** `doc_index` (migration 0035) gets `document` (a page's `index.md`; the library lists a document
  once and a search hit on a page names its document), `author` and `last_rev`; `updated_at` is now the time of the
  commit that last changed the file, not the time the row was refreshed, and the newest change is the highest
  revision (commit times have one-second precision). A document's "updated" is the newest change to the files of it
  the reader may read, in the library and in `docs.document` alike. `docs.library` is the web's library query: every readable
  document with its page count and last change, and with a search, the hits only, each with a `ts_headline` snippet from
  its best page. `docs.log` with `document=1` is the folder's history, each row with the files it touched; a partial
  reader sees only the rows whose files it may all read.
- **Tags as facets.** A tag `group:value` is a value of its group; plain tags are one more group, "Tags". Filters are
  AND across groups and OR within one; `<group>:` is "Not set" and `untagged` is "no plain tag" (`doc-tags.ts`, shared
  by the server's `docs.list --tag` and the web). Tags stay plain strings in `tags:`. Groups and values are A–Z unless
  `taxonomy/tags.yaml` declares them under `docs: tags:` (`group`, optional `label`, optional `values` in order): the
  declared ones come first in their order and the rest follow A–Z. Learnings and lead notes are documents like any
  other here, so they count under "Not set" and "No tag".
- **The editor writes back what it read.** The web editor (ProseMirror, `src/web/doc-editor/`) writes every top-level
  block nobody edited as its own source lines, and edited blocks in canonical GFM. Raw HTML and footnotes are kept
  byte for byte. Opening and saving a page without edits writes nothing (`test/doc-roundtrip.test.ts`).
