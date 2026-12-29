import { isMap, isSeq, parseDocument } from "yaml";

export interface PlanTask { key: string; title: string; notes: string; after: string[] }

/** Keep untouched YAML fields and task identities when editing the visible plan fields. */
export function readPlan(source: string) {
  const document = parseDocument(source);
  const sequence = document.get("tasks", true);
  if (document.errors.length || !isSeq(sequence) || !sequence.items.every(isMap)) {
    throw new Error("This plan needs source editing. Its task entries cannot be edited as a list.");
  }
  const values: Record<string, unknown>[] = document.toJS().tasks;
  const tasks: PlanTask[] = values.map((t) => {
    if (typeof t["key"] !== "string" || typeof t["title"] !== "string") throw new Error("This plan needs source editing. Each task needs a key and a name.");
    return { key: t["key"], title: t["title"], notes: typeof t["notes"] === "string" ? t["notes"] : "", after: Array.isArray(t["after"]) ? t["after"].map(String) : [] };
  });
  return {
    tasks,
    serialize(edited: PlanTask[]) {
      if (JSON.stringify(edited) === JSON.stringify(tasks)) return source;
      const next = document.clone();
      const entries = sequence.clone();
      const original = new Map(tasks.map((t, i) => [t.key, { task: t, node: entries.items[i] }]));
      entries.items = edited.map((t) => {
        const previous = original.get(t.key);
        if (!previous || !isMap(previous.node)) return next.createNode({ ...t, title: t.title.trim() });
        const { task, node } = previous;
        if (t.title !== task.title) node.set("title", t.title.trim());
        if (t.notes !== task.notes) node.set("notes", t.notes);
        if (JSON.stringify(t.after) !== JSON.stringify(task.after)) node.set("after", next.createNode(t.after));
        return node;
      });
      next.set("tasks", entries);
      return next.toString();
    },
  };
}

/** A plan editor's draft, opened on a `docs.read` source: its tasks are the baseline the draft is dirty against. */
export function planDraft(source: { path: string; rev: number; text: string }) {
  const tasks = readPlan(source.text).tasks;
  return { kind: "plan" as const, source, base: tasks, tasks, removed: [] as { task: PlanTask; index: number }[] };
}

/** The text a plan draft saves: rebuilt from the source it was opened on (never a fresher one), so a restored draft
 *  keeps every untouched YAML field and saves with that source's revision as its base. */
export function serializePlan(d: { source: { text: string }; tasks: PlanTask[] }): string {
  return readPlan(d.source.text).serialize(d.tasks);
}
