// The project page's edit lifecycle (ADR 0009): the draft store, the leave
// decision, the message window and the non-throwing resource read. Pure modules, no browser.
import { describe, expect, test } from "bun:test";
import { parse } from "yaml";
import { applyDiscards, decideLeave, DraftStore, emptyProjectForm, isDirty, messageKey, NEW_PROJECT, planKey, type LeaveEntry, type ProjectFormDraft } from "../src/web/edit-drafts.ts";
import { followNewest, visibleMessages } from "../src/web/message-window.ts";
import { leavesProjectView, projectView } from "../src/web/project-board.ts";
import { planDraft, serializePlan } from "../src/web/project-plan.ts";
import { kept } from "../src/web/resource.ts";

const msg = (original: string, id = "ms_1") => ({ kind: "msg" as const, original, text: original, row: { id } });

describe("the draft store", () => {
  test("open, read back, update and clear; scoped by prefix", () => {
    let changes = 0;
    const s = new DraftStore(() => changes++);
    const a = s.open(messageKey("th_a", "ms_1"), msg("hello"));
    expect(s.open(messageKey("th_a", "ms_1"), msg("other")).generation).toBe(a.generation);
    s.open(messageKey("th_b", "ms_9"), msg("x", "ms_9"));
    s.open(planKey("alpha"), planDraft({ path: "projects/alpha/tasks.yaml", rev: 3, text: "tasks:\n  - { key: a, title: A }\n" }));
    expect(s.list("msg:th_a:").map((e) => e.key)).toEqual(["msg:th_a:ms_1"]);
    expect(s.list("msg:", "plan:").length).toBe(3);
    expect(s.update(messageKey("th_a", "ms_1"), { text: "hello there" })).toBe(true);
    const e = s.get<ReturnType<typeof msg>>(messageKey("th_a", "ms_1"))!;
    expect([e.value.text, e.version, isDirty(e.value)]).toEqual(["hello there", 1, true]);
    expect(s.anyDirty()).toBe(true);
    expect(s.discard(messageKey("th_a", "ms_1"))).toBe(true);
    expect(s.get(messageKey("th_a", "ms_1"))).toBeUndefined();
    expect(s.anyDirty()).toBe(false);
    expect(changes).toBeGreaterThan(4);
  });

  test("a save completion acts only on the draft it was sent for", () => {
    const s = new DraftStore();
    const key = messageKey("th_a", "ms_1");
    s.open(key, msg("v1"));
    s.update(key, { text: "v2" });
    const ticket = s.beginSave(key)!;
    expect(s.get(key)!.saving).toBe(true);
    // Read-only while saving.
    expect(s.update(key, { text: "typed during save" })).toBe(false);
    expect(s.finishSave(ticket)).toBe(true);
    expect(s.get(key)).toBeUndefined();

    // Discarded (a page leave) and reopened under the same key: a new generation, even at the same version.
    s.open(key, msg("v1"));
    const late = s.beginSave(key)!;
    s.discard(key);
    const reopened = s.open(key, msg("v1"));
    expect(reopened.version).toBe(late.version);
    s.update(key, { text: "typing again" });
    expect(s.finishSave(late)).toBe(false);
    expect(s.finishSave(late, "boom")).toBe(false);
    expect(s.get<ReturnType<typeof msg>>(key)!.value.text).toBe("typing again");

    // A failure keeps the text and sets the error; the editor is writable again.
    const t2 = s.beginSave(key)!;
    expect(s.finishSave(t2, "The server said no")).toBe(true);
    expect(s.get<ReturnType<typeof msg>>(key)).toMatchObject({ saving: false, error: "The server said no", value: { text: "typing again" } });
    // Same generation, a different version (a defence): no effect.
    const t3 = s.beginSave(key)!;
    expect(s.finishSave({ ...t3, version: t3.version + 1 })).toBe(false);
  });

  test("the New project form is dirty on any field, the short name alone or a non-default template", () => {
    const f = (patch: Partial<ProjectFormDraft>) => isDirty({ ...emptyProjectForm("default"), ...patch });
    expect(f({})).toBe(false);
    expect(f({ key: "short" })).toBe(true);
    expect(f({ name: "Name" })).toBe(true);
    expect(f({ goal: "Goal" })).toBe(true);
    expect(f({ lead: "claude" })).toBe(true);
    expect(f({ leadChannel: "mkt/leads" })).toBe(true);
    expect(f({ template: "security" })).toBe(true);
    // Picking the default explicitly is not a change.
    expect(f({ template: "default" })).toBe(false);
    // Before the gallery loads there is no default to compare against.
    expect(isDirty(emptyProjectForm())).toBe(false);
  });

  test("a restored plan draft saves the same bytes as before the remount, whatever the server has now", () => {
    const source = { path: "projects/alpha/tasks.yaml", rev: 4, text: "# Plan\nowner: ada # keep\ntasks:\n  - key: a\n    title: First\n    estimate: 3 # days\n  - key: b\n    title: Second\n    after: [a]\n" };
    const s = new DraftStore();
    s.open(planKey("alpha"), planDraft(source));
    const d = s.get<ReturnType<typeof planDraft>>(planKey("alpha"))!;
    s.update(planKey("alpha"), { tasks: d.value.tasks.map((t) => t.key === "b" ? { ...t, title: "Second, renamed" } : t) });
    const before = serializePlan(s.get<ReturnType<typeof planDraft>>(planKey("alpha"))!.value);
    // A concurrent save changed the plan on the server; the remounted editor rebuilds from the stored source.
    const fresh = "tasks:\n  - key: a\n    title: First (someone else)\n";
    expect(readBack(s, fresh)).toBe(before);
    expect(before).toContain("# Plan");
    expect(before).toContain("estimate: 3 # days");
    expect(parse(before)).toEqual({ owner: "ada", tasks: [{ key: "a", title: "First", estimate: 3 }, { key: "b", title: "Second, renamed", after: ["a"] }] });
    expect(isDirty(s.get(planKey("alpha"))!.value)).toBe(true);
    // An unchanged draft serializes to its source exactly.
    expect(serializePlan(planDraft(source))).toBe(source.text);
  });
});

/** A remount reads the stored draft; the fresh server text is only used when there is none. */
function readBack(s: DraftStore, fresh: string) {
  const stored = s.get<ReturnType<typeof planDraft>>(planKey("alpha"));
  return serializePlan(stored ? stored.value : planDraft({ path: "", rev: 0, text: fresh }));
}

describe("leaving drafts", () => {
  const url = (s: string) => new URL(s, "http://mue.test");
  const project = { hasPlan: true, leadThread: true };
  const view = (tab: string | undefined, editing: boolean) => projectView(tab, project, { editing });
  const inView = (to: URL, from: URL) => leavesProjectView(to, from, view);
  const page = (to: URL, from: URL) => to.pathname !== from.pathname;
  const setup = () => {
    const s = new DraftStore();
    s.open(messageKey("th_lead", "ms_1"), { ...msg("one"), text: "one, edited" });
    s.open(messageKey("th_lead", "ms_2"), { ...msg("two", "ms_2"), text: "two, edited" });
    s.open(NEW_PROJECT, { ...emptyProjectForm("default"), name: "Draft project" });
    s.open(planKey("alpha"), planDraft({ path: "p", rev: 1, text: "tasks:\n  - { key: a, title: A }\n" }));
    const entries = (): LeaveEntry[] => s.list().map((e) => ({ key: e.key, generation: e.generation, dirty: isDirty(e.value), leaves: e.key === NEW_PROJECT ? page : inView }));
    return { s, entries };
  };

  test("a view change prompts, then discards both edits and the clean plan draft but keeps the form", () => {
    const { s, entries } = setup();
    const d = decideLeave(entries(), url("/projects?p=alpha&tab=plan"), url("/projects?p=alpha"));
    expect(d.prompt).toBe(true);
    expect(d.discard.map((x) => x.key).sort()).toEqual(["msg:th_lead:ms_1", "msg:th_lead:ms_2", "plan:alpha"]);
    applyDiscards(s, d.discard);
    expect(s.list().map((e) => e.key)).toEqual([NEW_PROJECT]);
  });

  test("a page leave prompts and discards everything; a same-view change prompts for nothing", () => {
    const { entries } = setup();
    const d = decideLeave(entries(), url("/docs"), url("/projects?p=alpha"));
    expect([d.prompt, d.discard.length]).toEqual([true, 4]);
    expect(decideLeave(entries(), url("/projects?p=alpha&tab=lead"), url("/projects?p=alpha"))).toEqual({ prompt: false, discard: [], onDiscard: [] });
  });

  test("clean drafts that are left are discarded without a prompt; a cancelled navigation discards nothing", () => {
    const s = new DraftStore();
    s.open(messageKey("th_lead", "ms_1"), msg("unchanged"));
    const entries = s.list().map((e) => ({ key: e.key, generation: e.generation, dirty: isDirty(e.value), leaves: inView }));
    const d = decideLeave(entries, url("/projects?p=beta"), url("/projects?p=alpha"));
    expect(d).toEqual({ prompt: false, discard: [{ key: "msg:th_lead:ms_1", generation: entries[0]!.generation }], onDiscard: [] });
    // Cancelled: the decision is simply not applied, and nothing is pending.
    expect(s.list().length).toBe(1);
  });

  test("the captured discards spare a draft created under the same key after the decision", () => {
    const { s, entries } = setup();
    const d = decideLeave(entries(), url("/docs"), url("/projects?p=alpha"));
    s.discard(NEW_PROJECT);
    const seeded = s.open(NEW_PROJECT, emptyProjectForm("default"));
    applyDiscards(s, d.discard);
    expect(s.get(NEW_PROJECT)?.generation).toBe(seeded.generation);
  });

  test("a page's own unkeyed draft prompts but is never discarded by key", () => {
    const d = decideLeave([{ dirty: true, leaves: page }], url("/docs"), url("/projects"));
    expect(d).toEqual({ prompt: true, discard: [], onDiscard: [] });
  });

  test("projects stay separate: another project's lead-thread edits are not in this page's scope", () => {
    const s = new DraftStore();
    s.open(messageKey("th_alpha", "ms_1"), { ...msg("a"), text: "edited" });
    s.open(messageKey("th_beta", "ms_2"), { ...msg("b", "ms_2"), text: "edited" });
    expect(s.list("msg:th_alpha:").map((e) => e.key)).toEqual(["msg:th_alpha:ms_1"]);
  });
});

describe("the message window", () => {
  const rows = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ({ id: `ms_${String(from + i).padStart(4, "0")}` }));

  test("an open edit whose message left the window stays, once, in order, as the same object", () => {
    const first = rows(1, 200);
    const edited = first[0]!, also = first[3]!;
    const edits = [{ thread: "th", row: edited }, { thread: "th", row: also }, { thread: "other", row: { id: "ms_0000" } }];
    // In the window: not duplicated.
    expect(visibleMessages({ thread: "th", messages: first }, edits)).toEqual({ rows: first, pinned: 0 });
    // Shifted by one: the edited row is pinned in front.
    const by1 = visibleMessages({ thread: "th", messages: rows(2, 201) }, edits);
    expect(by1.pinned).toBe(1);
    expect(by1.rows[0]).toBe(edited);
    expect(by1.rows.length).toBe(201);
    // Shifted by N: both, in id order, still the captured objects; edits from other threads are ignored.
    const byN = visibleMessages({ thread: "th", messages: rows(10, 209) }, [edits[1]!, edits[0]!, edits[2]!]);
    expect(byN.pinned).toBe(2);
    expect(byN.rows[0]).toBe(edited);
    expect(byN.rows[1]).toBe(also);
    expect(new Set(byN.rows.map((r) => r.id)).size).toBe(byN.rows.length);
  });

  test("the conversation follows the newest message at the bottom, on Send and on a new thread", () => {
    const at = (newest: string, thread = "th") => ({ thread, newest });
    // A full window shifted by one keeps its count; the newest id changed.
    expect(followNewest(at("ms_200"), at("ms_201"), { atBottom: true, sent: false })).toBe(true);
    expect(followNewest(at("ms_200"), at("ms_201"), { atBottom: false, sent: false })).toBe(false);
    expect(followNewest(at("ms_200"), at("ms_200"), { atBottom: true, sent: false })).toBe(false);
    expect(followNewest(at("ms_200"), at("ms_200"), { atBottom: false, sent: true })).toBe(true);
    expect(followNewest(undefined, at("ms_1"), { atBottom: false, sent: false })).toBe(true);
    expect(followNewest(at("ms_200"), at("ms_5", "other"), { atBottom: false, sent: false })).toBe(true);
  });
});

describe("kept", () => {
  test("a failed resource read returns the last good value and the error, and never throws", () => {
    const fake: { value: unknown; error: unknown; readonly latest: unknown; readonly state: string } = {
      value: { slug: "alpha" }, error: undefined,
      get latest() { if (this.error !== undefined) throw this.error; return this.value; },
      get state() { return this.error !== undefined ? "errored" : "ready"; },
    };
    const read = kept(fake as { latest: { slug: string } | undefined; error?: unknown; state: string });
    expect(read()).toEqual({ slug: "alpha" });
    expect(read.error()).toBeUndefined();
    fake.error = new Error("offline");
    expect(() => read()).not.toThrow();
    expect(read()).toEqual({ slug: "alpha" });
    expect(read.error()).toBe(fake.error);
    fake.error = undefined;
    fake.value = { slug: "beta" };
    expect(read()).toEqual({ slug: "beta" });
  });
});

describe("the Docs session's leave entries (unloadOnly, onDiscard)", () => {
  const url = (p: string) => new URL(p, "http://x");
  test("an unload-only entry never prompts on a navigation; a confirmed prompt's onDiscard runs once, after the commit; a cancelled one runs nothing", () => {
    const calls: string[] = [];
    const entries: LeaveEntry[] = [
      { dirty: true, unloadOnly: true, leaves: () => true },
      { dirty: true, leaves: (to) => to.searchParams.get("id") !== "doc_a", onDiscard: () => calls.push("a") },
      { dirty: false, leaves: () => true, onDiscard: () => calls.push("clean") },
    ];
    // A URL replace to the same document (a conversion) is not a leave.
    expect(decideLeave(entries, url("/docs?id=doc_a&page=x.md"), url("/docs?path=docs/a.md")).prompt).toBe(false);
    const d = decideLeave(entries, url("/docs"), url("/docs?id=doc_a"));
    expect([d.prompt, d.onDiscard.length]).toEqual([true, 1]);
    expect(calls).toEqual([]);
    const store = new DraftStore();
    applyDiscards(store, d.discard, d.onDiscard);
    expect(calls).toEqual(["a"]);
    // Nothing dirty to prompt for: nothing is discarded.
    expect(decideLeave([entries[0]!, entries[2]!], url("/docs"), url("/docs?id=doc_a"))).toEqual({ prompt: false, discard: [], onDiscard: [] });
  });
});
