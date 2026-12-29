// The pieces the thread page and the project (lead) conversation share: what is read aloud, what dictation adds to a
// composer, and where the "New" divider goes.
import { expect, test } from "bun:test";
import { speakable, withDictation } from "../src/web/speech.ts";
import { firstUnread } from "../src/web/message-window.ts";

test("read aloud says the words, not the markdown, and skips code blocks", () => {
  expect(speakable("**Update 3.** Two threads moved:\n\n- one\n- two")).toBe("Update 3. Two threads moved: one two");
  expect(speakable("Here:\n\n```ts\nconst a = 1;\n```\n\nDone.")).toBe("Here: (code) Done.");
  expect(speakable("`mue file` > _then_ issue 1")).toBe("mue file then issue 1");
  expect(speakable("a".repeat(9000))).toHaveLength(8000);
});

test("dictation adds what it heard after the composer's text, one space apart", () => {
  expect(withDictation("", "voice note")).toBe("voice note");
  expect(withDictation("Hello", "voice note")).toBe("Hello voice note");
  expect(withDictation("Hello ", " voice note ")).toBe("Hello voice note");
  expect(withDictation("Hello\n", "voice note")).toBe("Hello\nvoice note");
  expect(withDictation("Hello", "  ")).toBe("Hello");
});

test("New goes at the first message after the arrival cursor that someone else wrote", () => {
  const m = (id: string, handle: string) => ({ id, author: { handle } });
  const msgs = [m("ms_1", "lead"), m("ms_2", "alice"), m("ms_3", "alice"), m("ms_4", "lead"), m("ms_5", "alice")];
  expect(firstUnread(msgs, "ms_1", "alice")).toBe("ms_4");
  expect(firstUnread(msgs, "ms_4", "alice")).toBeNull();
  expect(firstUnread(msgs, null, "alice")).toBeNull();
  expect(firstUnread(msgs, undefined, "alice")).toBeNull();
  expect(firstUnread(msgs, "ms_0", undefined)).toBe("ms_1");
});
