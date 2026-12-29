// The person card in an email thread (ADR 0024): a sender's name opens who they are, their tags and the team's notes,
// under the name it was opened from, or as a sheet from the bottom on a phone. The conversation does not move. It is made of
// their page's own parts. Once opened, a card is only hidden when it closes, so what is half typed in it is there when it
// opens again. Closed, one line in the thread's head says who started the thread.
import { A } from "@solidjs/router";
import { createEffect, createMemo, createSignal, createUniqueId, For, mapArray, on, onCleanup, Show, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import { problemText } from "../api.ts";
import { lineText, nameOf } from "../../domain/rolodex.ts";
import { suppressedText } from "../email.ts";
import { Icon } from "../icons.tsx";
import type { ThreadEmailView } from "./email.tsx";
import { Notes } from "./rolodex-notes.tsx";
import { Face } from "./rolodex-parts.tsx";
import { createPerson, RoleLine, Summary, Tags, type PersonState } from "./rolodex-who.tsx";

interface Here { id: string; title: string; channel_path: string }

/** The senders on one thread page: who started it, read for the head's line, and each other one once their card is opened. */
export function createPersonCards(id: () => string, data: () => { thread: Here; email?: ThreadEmailView | null } | undefined) {
  // The thread as last read, kept while an older window of its messages loads: what is typed in a card does not go with them.
  const page = createMemo<ReturnType<typeof data>>((was) => data() ?? (was?.thread.id === id() ? was : undefined));
  const view = () => page()?.email;
  const [open, setOpen] = createSignal<{ address: string; el: HTMLElement } | null>(null);
  const [opened, setOpened] = createSignal<string[]>([]);
  const may = () => !!view()?.can_rolodex;
  createEffect(on(id, () => { setOpen(null); setOpened([]); }, { defer: true }));
  // Keyed by thread too: a note typed on one thread is never in the box of another.
  const people = createMemo(mapArray(() => {
    const thread = page()?.thread.id, starter = view()?.started_by;
    return thread && may() ? [...new Set([...(starter ? [starter] : []), ...opened()])].map((a) => `${thread} ${a}`) : [];
  }, (key) => {
    const address = key.slice(key.indexOf(" ") + 1);
    return { address, here: page()!.thread, who: createPerson(address) };
  }));
  const show = (address: string, el: HTMLElement) => { setOpened((l) => (l.includes(address) ? l : [...l, address])); setOpen({ address, el }); };
  return {
    may, open, people, opened, close: () => setOpen(null),
    /** The name that opened the card closes it; another name of the same person takes it over. */
    toggle: (address: string, el: HTMLElement) => (open()?.el === el ? setOpen(null) : show(address, el)),
    find: (address: string) => people().find((p) => p.address === address)?.who,
    /** Their name as the thread has it, until their card is read. */
    name: (address: string) => Object.values(view()?.inbound ?? {}).find((m) => m.from === address)?.name ?? (view()?.started_by === address ? view()!.started_by_name : null) ?? "",
  };
}
export type PersonCards = ReturnType<typeof createPersonCards>;

/** A sender's name: a click opens their card, a modified click their page. Plain text for who may not use Rolodex. */
export function SenderName(props: { cards: PersonCards; address: string; children: JSX.Element }) {
  const [el, setEl] = createSignal<HTMLElement>();
  return (
    <Show when={props.cards.may()} fallback={props.children}>
      <A ref={setEl} class="person-name" href={`/rolodex/${encodeURIComponent(props.address)}`} data-person-card={props.address} aria-haspopup="dialog" aria-expanded={!!el() && props.cards.open()?.el === el()}
        on:click={(e: MouseEvent & { currentTarget: HTMLElement }) => { if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); props.cards.toggle(props.address, e.currentTarget); }}>{props.children}</A>
    </Show>
  );
}

/** The head's line: who started the thread, in a glance. It opens the same card. */
export function SenderLine(props: { cards: PersonCards; address: string }) {
  let el!: HTMLButtonElement;
  const who = () => props.cards.find(props.address);
  const c = () => who()?.c();
  const name = () => c()?.name || props.cards.name(props.address) || props.address;
  /** Their company and role, the summary (without one, their other tags), and how many notes. */
  const says = () => {
    const x = c();
    if (!x) return [];
    const tags = who()!.tags().map((t) => t.label).filter((t) => t.toLowerCase() !== x.name.toLowerCase()).join(", ");
    return [lineText(x), x.summary?.text ?? tags, x.notes.length ? `${x.notes.length} note${x.notes.length === 1 ? "" : "s"}` : ""].filter(Boolean);
  };
  return (
    <button ref={el} type="button" class="person-line" data-person-card={props.address} aria-haspopup="dialog" aria-expanded={props.cards.open()?.el === el} onClick={() => props.cards.toggle(props.address, el)}>
      <Icon name="person" />
      <span class="person-line-text"><Show when={!c() || says().length} fallback={`Nothing written about ${name()} yet`}><span class="strong">{name()}</span>{says().map((x) => ` · ${x}`).join("")}{who()?.missing() ? " · not in Rolodex" : ""}</Show></span>
      <Icon name="chevron" />
    </button>
  );
}

/** Every card opened on this thread; the one whose name was clicked shows. */
export function PersonCardLayer(props: { cards: PersonCards }) {
  const phone = matchMedia("(max-width: 767px)");
  const [sheet, setSheet] = createSignal(phone.matches);
  const change = () => setSheet(phone.matches);
  phone.addEventListener("change", change);
  onCleanup(() => phone.removeEventListener("change", change));
  return (
    <Portal>
      <Show when={props.cards.open() && sheet()}><div class="person-card-backdrop" /></Show>
      <For each={props.cards.people()}>{(p) => <Show when={props.cards.opened().includes(p.address)}><Card {...p} cards={props.cards} sheet={sheet()} /></Show>}</For>
    </Portal>
  );
}

const EDGE = 12, GAP = 8;

function Card(props: { address: string; here: Here; who: PersonState; cards: PersonCards; sheet: boolean }) {
  const { address, who } = props, { c } = who, title = createUniqueId();
  let box!: HTMLDivElement;
  const at = () => { const o = props.cards.open(); return o?.address === address ? o : null; };
  const name = () => c()?.name || props.cards.name(address);
  /** The name it hangs on; when the page redrew that one, another of theirs. */
  const anchor = () => { const el = at()?.el; return el?.isConnected ? el : document.querySelector<HTMLElement>(`[data-person-card="${CSS.escape(address)}"]`); };
  const close = (refocus = true) => {
    const el = anchor(), inside = box.contains(document.activeElement) || document.activeElement === document.body;
    props.cards.close();
    if (refocus && inside) el?.focus({ preventScroll: true });
  };
  /** Under the name, or over it when there is more room there; never past the window's edges. A sheet is placed by its styles. */
  const place = () => {
    if (props.sheet) return box.removeAttribute("style");
    const r = anchor()?.getBoundingClientRect() ?? { left: EDGE, top: EDGE, bottom: EDGE };
    const below = innerHeight - r.bottom - GAP - EDGE, above = r.top - GAP - EDGE, down = below >= Math.min(480, above) || below >= above;
    const room = Math.max(260, Math.min(down ? below : above, 680));
    box.style.maxHeight = `${room}px`;
    box.style.left = `${Math.max(EDGE, Math.min(r.left, document.documentElement.clientWidth - box.offsetWidth - EDGE))}px`;
    box.style.top = `${Math.max(EDGE, Math.min(down ? r.bottom + GAP : r.top - GAP - box.offsetHeight, innerHeight - box.offsetHeight - EDGE))}px`;
  };

  createEffect(() => {
    if (!at()) return;
    who.setSaid("");
    place();
    if (!box.contains(document.activeElement)) box.focus({ preventScroll: true });

    let frame = 0;
    const move = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(place); };
    const grew = new ResizeObserver(move);
    grew.observe(box);
    grew.observe(document.body);
    addEventListener("resize", move);
    addEventListener("scroll", move, true);
    const key = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented && !e.isComposing) { e.preventDefault(); close(); } };
    document.addEventListener("keydown", key);
    // A click elsewhere closes it; not the end of a selection that began inside.
    let began = false;
    const down = (e: PointerEvent) => { began = box.contains(e.target as Node); };
    const click = (e: MouseEvent) => {
      const t = e.target as Element, from = began;
      began = false;
      if (!from && !box.contains(t) && !t.closest("[data-person-card]")) close(props.sheet);
    };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("click", click, true);
    onCleanup(() => {
      cancelAnimationFrame(frame);
      grew.disconnect();
      removeEventListener("resize", move);
      removeEventListener("scroll", move, true);
      document.removeEventListener("keydown", key);
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("click", click, true);
    });
  });
  // Behind a sheet the page neither scrolls nor takes the focus.
  createEffect(() => {
    if (!at() || !props.sheet) return;
    const page = document.getElementById("root")!, root = document.documentElement;
    page.inert = true;
    root.classList.add("person-sheet-open");
    onCleanup(() => { page.inert = false; root.classList.remove("person-sheet-open"); });
  });

  return (
    <div ref={box} class="person-card" classList={{ "is-sheet": props.sheet }} role="dialog" aria-modal={props.sheet ? "true" : undefined} aria-labelledby={title} tabIndex={-1} hidden={!at()}>
      <div class="person-card-head">
        <Face c={{ name: name(), address }} />
        <div class="person-card-who">
          <h2 id={title}>{name() || address}</h2>
          <Show when={c()}><RoleLine who={who} /></Show>
          <Show when={name()}><p class="small muted">{address}<Show when={c()?.suppressed}>{(s) => <> · <span class="error">{suppressedText(s())}</span></>}</Show></p></Show>
        </div>
        <button type="button" class="btn ghost icon-btn" aria-label="Close" onClick={() => close()}><Icon name="close" /></button>
      </div>
      <div class="person-card-body">
        <p class="sr-only" role="status">{who.said()}</p>
        <Show when={who.missing()}><p class="muted">Not in Rolodex: they were deleted. Their next mail adds them back.</p></Show>
        <Show when={who.refused()}><p class="muted">Rolodex is not open to you.</p></Show>
        <Show when={who.res.error && !who.missing() && !who.refused()}><div class="error" role="alert">This person could not be {c() ? "refreshed" : "loaded"}: {problemText(who.res.error)}. <button type="button" class="link" onClick={() => void who.refetch()}>Try again</button></div></Show>
        <Show when={who.res.loading && !c()}><p class="muted" role="status">Loading what we know…</p></Show>
        <Show when={who.err()}><div class="error" role="alert">{who.err()}</div></Show>
        <Show when={!who.missing() && !who.refused() && c()}>{(p) => (
          <>
            <Summary who={who} />
            <Tags who={who} />
            <Notes c={p()} threads={[props.here]} here={props.here.id} can_edit={who.can_edit()} can_delete={!!who.data()?.can_delete} busy={who.busy()} save={who.saveNote} read={who.read} />
          </>
        )}</Show>
      </div>
      <Show when={!who.missing() && !who.refused() && c()}>{(p) => <div class="person-card-foot"><A class="btn small" href={`/rolodex/${p().id}`} aria-label={`Open ${nameOf(p())} in Rolodex`}>Open in Rolodex<Icon name="arrow" /></A></div>}</Show>
    </div>
  );
}
