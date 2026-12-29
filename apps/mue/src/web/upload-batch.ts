// A composer's pending uploads (ADR 0011), without the UI: each batch belongs to one target (a
// thread, or the channel of a new thread) and one generation. Clearing, or opening another thread or
// channel, starts a new generation: an upload of an older one that finishes late is dropped, and the
// rest of its batch never starts, so it can never reach (or enable Send in) another composer.
import { formatBytes, MAX_FILE_BYTES, MAX_FILES_PER_MESSAGE, MAX_IMAGE_BYTES, type FileMeta } from "../domain/files.ts";

export type UploadTarget = { thread: string } | { channel: string };
export interface BatchState { files: FileMeta[]; uploading: number; error: string }

export function uploadBatch(d: {
  upload: (file: File, target: UploadTarget) => Promise<FileMeta>;
  onChange: (s: BatchState) => void;
  describe: (e: unknown) => string;
}) {
  let gen = 0;
  let s: BatchState = { files: [], uploading: 0, error: "" };
  const set = (p: Partial<BatchState>) => {
    s = { ...s, ...p };
    d.onChange(s);
  };
  return {
    state: () => s,
    /** Upload these for `target`, one at a time, into the current generation. */
    async add(list: Iterable<File>, target: UploadTarget): Promise<void> {
      const mine = gen;
      set({ error: "" });
      for (const f of list) {
        if (gen !== mine) return;
        if (s.files.length + s.uploading >= MAX_FILES_PER_MESSAGE) return set({ error: `A message carries at most ${MAX_FILES_PER_MESSAGE} files.` });
        const image = f.type.startsWith("image/");
        const limit = image ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
        if (f.size > limit) {
          set({ error: `${f.name} is ${formatBytes(f.size)}; ${image ? "images" : "files"} are at most ${formatBytes(limit)}.` });
          continue;
        }
        if (f.size === 0) continue;
        set({ uploading: s.uploading + 1 });
        try {
          const meta = await d.upload(f, target);
          if (gen === mine) set({ files: [...s.files, meta] });
        } catch (e) {
          if (gen === mine) set({ error: `${f.name}: ${d.describe(e)}` });
        } finally {
          if (gen === mine) set({ uploading: s.uploading - 1 });
        }
      }
    },
    remove(id: string) {
      set({ files: s.files.filter((f) => f.id !== id) });
    },
    /** Drop everything, uploads still on their way included. */
    clear() {
      gen++;
      set({ files: [], uploading: 0, error: "" });
    },
  };
}
