// A composer's pending uploads (ADR 0011): an upload that finishes after the composer moved on (to
// another thread, another channel, or after Clear) never lands in it, and the rest of its batch never starts.
import { expect, test } from "bun:test";
import type { FileMeta } from "../src/domain/files.ts";
import { uploadBatch, type BatchState, type UploadTarget } from "../src/web/upload-batch.ts";

function harness() {
  const started: { name: string; target: UploadTarget; finish: () => void }[] = [];
  const seen: BatchState[] = [];
  const b = uploadBatch({
    upload: (f, target) => new Promise<FileMeta>((resolve) => {
      started.push({ name: f.name, target, finish: () => resolve({ id: `fl_${f.name}`, name: f.name, mime: f.type, size: f.size }) });
    }),
    onChange: (s) => seen.push(s),
    describe: (e) => String(e),
  });
  return { b, started, seen };
}
const file = (name: string) => new File(["x"], name, { type: "text/plain" });
const tick = () => new Promise((r) => setTimeout(r, 0));

for (const [what, move] of [
  ["another thread opens", (b: ReturnType<typeof uploadBatch>) => b.clear()],
  ["another channel opens", (b: ReturnType<typeof uploadBatch>) => b.clear()],
  ["Clear is pressed", (b: ReturnType<typeof uploadBatch>) => b.clear()],
] as const) {
  test(`an upload still on its way when ${what} never reaches the composer`, async () => {
    const h = harness();
    const target: UploadTarget = what.includes("channel") ? { channel: "secret" } : { thread: "th_private" };
    const done = h.b.add([file("private.txt"), file("queued.txt")], target);
    await tick();
    expect(h.started.map((s) => s.name)).toEqual(["private.txt"]);
    expect(h.started[0]!.target).toEqual(target);
    expect(h.b.state().uploading).toBe(1);
    move(h.b);
    expect(h.b.state()).toEqual({ files: [], uploading: 0, error: "" });
    // The next composer starts its own batch; the late upload finishes after.
    const next = h.b.add([file("public.txt")], what.includes("channel") ? { channel: "general" } : { thread: "th_public" });
    await tick();
    h.started[0]!.finish();
    await done;
    expect(h.started.map((s) => s.name)).toEqual(["private.txt", "public.txt"]); // queued.txt never started
    expect(h.b.state().files).toEqual([]);
    expect(h.b.state().uploading).toBe(1); // only the next composer's own upload
    h.started[1]!.finish();
    await next;
    expect(h.b.state().files.map((f) => f.name)).toEqual(["public.txt"]);
    expect(h.b.state().uploading).toBe(0);
  });
}

test("uploads in one composer land in order and can be removed", async () => {
  const h = harness();
  const done = h.b.add([file("a.txt"), file("b.txt")], { thread: "th_a" });
  await tick();
  h.started[0]!.finish();
  await tick();
  h.started[1]!.finish();
  await done;
  expect(h.b.state().files.map((f) => f.name)).toEqual(["a.txt", "b.txt"]);
  h.b.remove("fl_a.txt");
  expect(h.b.state().files.map((f) => f.name)).toEqual(["b.txt"]);
});
