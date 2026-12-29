// Connects the app to the page: renders into the root element and turns clicks into actions.
import { createApp, type App } from "../app";

function readFields(root: HTMLElement): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const el of root.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input[id], select[id]")) {
    fields[el.id] = el.value;
  }
  return fields;
}

export function mount(root: HTMLElement): App {
  const app = createApp({
    go: (hash) => {
      window.location.hash = hash;
    },
    replace: (hash) => window.history.replaceState(null, "", hash),
  });
  const paint = (): void => {
    root.innerHTML = app.render();
  };
  app.store.subscribe(paint);

  root.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-action]") : null;
    if (!target || !root.contains(target)) return;
    event.preventDefault();
    const action = target.dataset["action"] ?? "";
    void app.dispatch(action, { dataset: { ...target.dataset }, fields: readFields(root) });
  });

  root.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || !(event.target instanceof HTMLInputElement)) return;
    const form = event.target.closest("[data-submit]");
    const button = form?.querySelector<HTMLElement>(`[data-action="${form.getAttribute("data-submit") ?? ""}"]`);
    button?.click();
  });

  window.addEventListener("hashchange", () => void app.navigate(window.location.hash));
  paint();
  void app.navigate(window.location.hash);
  return app;
}
