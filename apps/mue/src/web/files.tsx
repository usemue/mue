// Files on messages (ADR 0011): paste, drop or pick them in a composer; they upload at once and the
// post or reply carries their IDs. Only PNG, JPEG, GIF and WebP show inline; the rest are downloads.
import { createSignal, For, Show } from "solid-js";
import { formatBytes, INLINE_TYPES, type FileMeta } from "../domain/files.ts";
import { ApiError, problemText } from "./api.ts";
import { Icon } from "./icons.tsx";
import { uploadBatch, type BatchState, type UploadTarget } from "./upload-batch.ts";

/** Upload one file's bytes for its target; the server answers with its ID and the name and type it kept. */
export async function uploadFile(file: File, target: UploadTarget): Promise<FileMeta> {
  const url = new URL("/v1/files", location.origin);
  for (const [k, v] of Object.entries(target)) url.searchParams.set(k, v);
  const res = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/octet-stream", "x-file-name": encodeURIComponent(file.name || "pasted"), "x-file-type": file.type || "application/octet-stream" },
    body: file,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, json);
  return json as FileMeta;
}

/** A pasted image has no useful name: give it one with its time and type. */
function named(f: File): File {
  if (f.name && f.name !== "image.png") return f;
  const ext = f.type.split("/")[1]?.replace(/[^a-z0-9]/g, "") || "bin";
  return new File([f], `pasted-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.${ext}`, { type: f.type });
}

/**
 * A composer's files for `target` (the thread replied to, or the channel of a new thread): uploaded
 * as they arrive, removable until posted. `clear` (on Clear, after a post, and when another thread
 * or channel opens) drops uploads still on their way too.
 */
export function attachments(target: () => UploadTarget) {
  const [state, setState] = createSignal<BatchState>({ files: [], uploading: 0, error: "" });
  const batch = uploadBatch({ upload: uploadFile, onChange: setState, describe: problemText });
  const add = (list: Iterable<File>) => void batch.add([...list].map(named), target());
  return {
    files: () => state().files,
    uploading: () => state().uploading,
    error: () => state().error,
    ids: () => state().files.map((f) => f.id),
    add,
    remove: (id: string) => batch.remove(id),
    clear: () => batch.clear(),
    /** For a textarea's paste: files on the clipboard upload; text pastes as usual. */
    onPaste: (e: ClipboardEvent) => {
      const list = [...(e.clipboardData?.files ?? [])];
      if (!list.length) return;
      e.preventDefault();
      add(list);
    },
    /** For a composer's drop. */
    onDrop: (e: DragEvent) => {
      const list = [...(e.dataTransfer?.files ?? [])];
      if (!list.length) return;
      e.preventDefault();
      add(list);
    },
    onDragOver: (e: DragEvent) => {
      if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
    },
  };
}

export type Attachments = ReturnType<typeof attachments>;

/** The attach button and the composer's files as removable chips. */
export function AttachBar(props: { att: Attachments; disabled?: boolean }) {
  let input: HTMLInputElement | undefined;
  return (
    <>
      <input ref={input} type="file" multiple hidden onChange={(e) => { props.att.add([...(e.currentTarget.files ?? [])]); e.currentTarget.value = ""; }} />
      <button type="button" class="btn ghost" disabled={props.disabled} title="Attach files (or paste or drop them)" aria-label="Attach files" onClick={() => input?.click()}><Icon name="attach" /></button>
      <Show when={props.att.files().length || props.att.uploading()}>
        <span class="chips attach-chips" role="list" aria-label="Attached files">
          <For each={props.att.files()}>{(f) => (
            <span class="chip" role="listitem">{f.name} <span class="muted small">&nbsp;{formatBytes(f.size)}</span>
              <button type="button" class="link small" aria-label={`Remove ${f.name}`} onClick={() => props.att.remove(f.id)}><Icon name="close" /></button>
            </span>
          )}</For>
          <Show when={props.att.uploading()}><span class="chip" role="status">Uploading {props.att.uploading()}…</span></Show>
        </span>
      </Show>
      <Show when={props.att.error()}><span class="error small" role="alert">{props.att.error()}</span></Show>
    </>
  );
}

/** A message's files: raster images inline (open full size), everything else as a download. */
export function MessageFiles(props: { files: FileMeta[] | undefined }) {
  return (
    <Show when={props.files?.length}>
      <div class="msg-files">
        <For each={props.files}>{(f) => INLINE_TYPES.includes(f.mime)
          ? <a class="msg-image" href={`/v1/files/${f.id}`} target="_blank" rel="noopener"><img src={`/v1/files/${f.id}`} alt={f.name} loading="lazy" /></a>
          : <a class="chip" href={`/v1/files/${f.id}`} download={f.name}><Icon name="attach" />&nbsp;{f.name} <span class="muted small">&nbsp;{formatBytes(f.size)}</span></a>}
        </For>
      </div>
    </Show>
  );
}
