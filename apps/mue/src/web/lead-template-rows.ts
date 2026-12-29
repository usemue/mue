// What the admins' lead-template list offers on each row, and what a removal warns about (ADR 0009). The
// built-in `default` has no file: it is customised (the edit writes the installation's override), never removed; removing
// the override of `default` hands its projects back to the built-in, where removing any other template leaves them
// with a missing one.

import type { RunFields } from "../domain/run-key.ts";

export interface LeadTemplateRow { name: string; title: string; description: string; model: string | null; effort: string | null; run: (RunFields & { workspace?: string }) | null; prompt: string; used_by: string[]; builtin?: boolean }

/** The row's actions: the edit button's label, and whether Remove is offered. */
export function rowActions(t: Pick<LeadTemplateRow, "builtin">): { edit: "Edit" | "Customise"; remove: boolean } {
  return t.builtin ? { edit: "Customise", remove: false } : { edit: "Edit", remove: true };
}

/** What removing `t` does to `projects`, the projects using it, for the confirmation; empty when none do. */
export function removeConsequence(t: Pick<LeadTemplateRow, "name">, projects: string[]): string {
  if (!projects.length) return "";
  const who = projects.length === 1 ? "This project uses it" : `These ${projects.length} projects use it`;
  return t.name === "default"
    ? `${who} and will go back to the built-in default lead: ${projects.join(", ")}.`
    : `${who} and will show its template as missing: ${projects.join(", ")}.`;
}
