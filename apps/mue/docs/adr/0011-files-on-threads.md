# 0011 · Files on threads

Status: accepted

## Context

People need to paste images and other files into Mue and have them reach the model working the thread. AWS stores bytes in a private S3 bucket; local development uses a private folder. Access must follow the thread, and files must never be reachable through an unguarded folder.

The store is server configuration. Limits are 10 MB per image and 25 MB per file, with raster images inline. Images reach the model as attachments; other files are available by path.

## Decision

- **A file is a row plus bytes in a store.** The `files` row (migration 0022) holds the uploader,
  the name, the type, the size and the SHA-256. Once posted, it also holds the thread and message.
  The bytes are stored under the row's ID (`fl_…`). The uploaded name is never a key or a path:
  the store refuses any key that is not a file ID.
- **Stores.** `MUE_UPLOADS` names one:
  - unset: the folder `<MUE_HOME>/uploads` (mode 0700, files 0600);
  - an absolute path: another folder;
  - `s3://<bucket>[/prefix]`: a private bucket.

  The folder is outside the web build and is never served statically. The S3 store signs requests
  with `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` when they are set, and otherwise with the EC2
  instance role over IMDSv2 (Bun's S3 client only reads static keys). The server never hands out
  bucket URLs.
- **Access.**
  - An upload (`POST /v1/files`, raw bytes, `x-file-name`, `x-file-type`) is bound when it is made
    to where it may be posted: `?thread=<id>` for a reply, or `?channel=<path>` for a new thread
    (the `files.target` column holds the thread or channel ID). The uploader must be able to read
    that thread or channel. It belongs to its uploader until a post or reply carries it
    (`files: [id]`, at most 20). A message carries only its author's own unposted uploads made for
    that thread (or, for a new thread, that channel), and once only: any other ID refuses the whole
    message with 422 `bad_files`. A file uploaded in a private thread can therefore never be posted
    in another, whatever a client does with it. The web composer, the API and `mue post|reply --file`
    all pass the target.
  - The web composer drops its pending uploads when it is cleared, after a post, and when another
    thread or channel opens: an upload that finishes after that, and the rest of its batch, never
    reach another composer.
  - After that, `GET /v1/files/:id` serves the file to whoever can read the thread (`channelOf`,
    lead threads included). Every other request gets a 404, so a reader cannot tell a hidden file
    from a missing one.
  - A browser session uploads only from Mue's own origin, with an `application/octet-stream` body.
  - Host tokens cannot upload or read through these routes. A wrapper fetches only files on its own
    claim's thread (`GET /v1/claims/:id/files/:file`), and only while that claim is live, through the
    same guard as secrets (`liveClaim`): offered or active within its offer or lease, still the
    thread's current claim, and its agent still eligible under current policy (grants, sensitive
    trees). Every refusal is a 404.
  - A claim's upload goes through the claim's secret scrubber, as its replies and transcripts do:
    the name always, and the body when it is text (a `text/*` or JSON type, or UTF-8 without NULs),
    before its size and SHA-256 are taken. Binary files are stored as they came.
- **Nothing stored can run on the Mue origin.**
  - PNG, JPEG, GIF and WebP keep their type and are served `inline`.
  - Every other type, SVG and HTML included, is served as `application/octet-stream` with
    `attachment`.
  - Every response sets `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src
    'none'; sandbox` and `Cross-Origin-Resource-Policy: same-origin`.
- **Limits.**
  - 25 MB per file and 10 MB per image (T3's cap for an image on a model turn).
  - Empty files are refused. The body is read as it streams and refused with 413 as soon as it
    passes 25 MB, whether or not it declares a length.
  - One uploader may hold at most 50 unposted uploads and 100 MB of them (`MUE_UPLOAD_PENDING_FILES`,
    `MUE_UPLOAD_PENDING_BYTES`, server settings); past that an upload gets 429 `too_many_uploads`.
    The bytes are stored first, outside any transaction; then a short transaction locks the
    uploader, checks the cap and records the row. A refused or unrecorded upload's bytes are deleted,
    and so are the bytes of a write that fails part-way (the local folder also writes aside and renames).
  - Uploads no message carries are deleted after a day (an hourly sweep). The row goes first, so a
    crash leaves an orphaned blob, never a row without bytes.
- **To the model.**
  - An offer lists the thread's files. A continuation also lists the files on messages that are new
    to the conversation, and a follow-up lists its own.
  - A continued conversation gets every file on the thread saved again under its new claim (the
    parked claim's folder went with that claim), with the new ones marked new and the rest
    earlier; only new images are attached again.
  - A lead thread (ADR 0009) lives as long as its project, so its wakes are scoped. A wake gets only the files that no finished wake of its agent was given and whose
    post its prompt shows (after the last 20 posts, or 10 new ones, and the 6,144-byte clip). A
    continued wake downloads and attaches only those new files. A file given before (to a
    conversation since ended by `too_long`, say) is never sent again: a post the prompt shows
    names it with how to fetch it (`📎 <name> (<mime>, <size>) <id> — mue file <id> --output
    <path>`). A file whose post is not shown is not sent at all. A wake that does not finish
    leaves its files unseen.
  - The wrapper saves each file in the claim's `files/` folder (0600, removed with the claim
    directory) and adds a `## Files` section to the prompt with every path.
  - Inline images within T3's limits (80 MiB per message) are stored with T3
    (`assets.persistChatAttachments`) and attached to that message, so the model sees them.
  - A file the wrapper cannot fetch is still listed, with the `mue file` command that gets it.
  - T3 refusing the images leaves the paths.
  - An untrusted thread's files are flagged as data, not instructions, in its launch, its
    continuations and its follow-ups.
- **Surfaces.**
  - The web: paste, drop or the attach button in the reply and new-thread composers, with thumbnails
    and download chips on messages.
  - The CLI: `mue post|reply --file <path>` (repeatable), `mue thread` lists each file, and
    `mue file <id> --output <path>` downloads one.
- **On AWS**, the bucket has public access blocked, SSE, owner-enforced objects and a TLS-only policy. The server's role may
  Get, Put and Delete under `files/*`, and List the bucket so a missing key answers 404. The server is told with
  `MUE_UPLOADS=s3://<bucket>/files` and `AWS_REGION`.

## Consequences

- Files are kept as long as their thread. Editing a message does not change its files, and nothing
  deletes posted files yet.
- A local store is part of `admin backup` (`uploads.tar.gz`); an S3 store is not.
- A follow-up that fails to reach T3 is retried on the next heartbeat, so its files are fetched
  again.
