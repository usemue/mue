// Small helpers for building markup strings.

const ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ESCAPES[ch] ?? ch);
}

export type AttrValue = string | number | boolean | null | undefined;

export function attrs(map: Readonly<Record<string, AttrValue>>): string {
  const parts: string[] = [];
  for (const [name, value] of Object.entries(map)) {
    if (value === false || value === null || value === undefined) continue;
    parts.push(value === true ? name : `${name}="${escapeHtml(String(value))}"`);
  }
  return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}

export function actionButton(
  action: string,
  label: string,
  data: Readonly<Record<string, string>> = {},
  options: { readonly disabled?: boolean; readonly kind?: "primary" | "plain" | "link" } = {},
): string {
  const dataAttrs: Record<string, AttrValue> = {};
  for (const [key, value] of Object.entries(data)) dataAttrs[`data-${key}`] = value;
  const cls = `btn btn-${options.kind ?? "plain"}`;
  return `<button${attrs({ type: "button", class: cls, "data-action": action, ...dataAttrs, disabled: options.disabled ?? false })}>${escapeHtml(label)}</button>`;
}

export function link(to: string, label: string): string {
  return actionButton("go", label, { to }, { kind: "link" });
}

export function input(id: string, value: string, options: { readonly label?: string; readonly type?: string; readonly size?: number } = {}): string {
  const field = `<input${attrs({ id, name: id, type: options.type ?? "text", value, size: options.size })}>`;
  return options.label ? `<label${attrs({ for: id })}>${escapeHtml(options.label)}</label> ${field}` : field;
}

export function list<T>(items: readonly T[], item: (value: T) => string, empty: string, cls = "list"): string {
  if (items.length === 0) return `<p class="muted">${escapeHtml(empty)}</p>`;
  return `<ul class="${cls}">${items.map((value) => `<li>${item(value)}</li>`).join("")}</ul>`;
}

export function errors(messages: readonly string[]): string {
  if (messages.length === 0) return "";
  return `<div class="errors" role="alert">${messages.map((m) => `<p>${escapeHtml(m)}</p>`).join("")}</div>`;
}
