import { For, Show } from "solid-js";
import { Icon } from "../icons.tsx";
import { EXIT_KIND, KIND_ICON, type Kind } from "./flow-inspector.tsx";

const KINDS: { kind: Kind; label: string; what: string }[] = [
  { kind: "agent", label: "Agent", what: "an AI agent claims each thread and does the work; the card shows its model and effort." },
  { kind: "people", label: "People", what: "a person or team claims each thread." },
  { kind: "code", label: "Code", what: "a script runs on each thread, the same way every time." },
  { kind: "conversation", label: "Conversation", what: "a place to talk; threads there do not hand work on." },
];

/**
 * Help on the flow canvas: what is on it and how to build with it, kept out of sight until asked for so the
 * canvas stays clean. Counts come from the page: steps of each kind and A/B tests.
 */
export function FlowHelp(props: { channels: number; kinds: Record<Kind, number>; tests: number; days: number | undefined; onClose: () => void; onAddStep: () => void }) {
  const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  return (
    <aside id="flow-help" class="fi fhelp" aria-label="Flow help" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); props.onClose(); } }}>
      <header class="fi-head">
        <span class="fnode-tile"><Icon name="flow" /></span>
        <div class="fi-head-text">
          <span class="fi-path">{plural(props.channels, "channel")}</span>
          <h2 class="fhelp-title">How Flow works</h2>
        </div>
        <button class="btn ghost icon-btn" aria-label="Close help" onClick={props.onClose}><Icon name="close" /></button>
      </header>
      <div class="fi-body">
        <p>Flow shows how work moves through your company. Each step is a channel; each arrow hands a thread from one step to the next.</p>

        <section class="fi-section">
          <h3>Steps</h3>
          <ul class="fhelp-list">
            <For each={KINDS}>{(k) => (
              <li><span class={`fhud-swatch k-${k.kind}`}><Icon name={KIND_ICON[k.kind]} /></span>
                <span><strong>{k.label}</strong> <span class="fhelp-count">{props.kinds[k.kind]}</span>: {k.what}</span></li>
            )}</For>
          </ul>
          <p>Sub-channels sit inside their parent's frame. A step pulses while a thread in it is being worked; a lock means admins only, a pause sign that it is paused, a clock that it has scheduled workflows.</p>
        </section>

        <section class="fi-section">
          <h3>Routes</h3>
          <ul class="fhelp-list">
            <li><svg width="22" height="8" aria-hidden="true"><path d="M1,4 H21" class="flegend k-settle" /></svg><span><strong>{EXIT_KIND.settle}</strong>: the step is done and starts the next one.</span></li>
            <li><svg width="22" height="8" aria-hidden="true"><path d="M1,4 H21" class="flegend k-wait" /></svg><span><strong>{EXIT_KIND.wait}</strong>: the thread waits for an answer or a set time; its route starts the next step meanwhile.</span></li>
            <li><svg width="22" height="8" aria-hidden="true"><path d="M1,4 H21" class="flegend k-error" /></svg><span><strong>On error</strong>: where a thread goes when its step fails.</span></li>
            <li><span class="fhud-swatch k-router"><Icon name="split" /></span><span><strong>A/B test</strong> <span class="fhelp-count">{props.tests}</span>: splits a route between two or more steps by weight.</span></li>
          </ul>
          <p>Work runs left to right. A route is thicker and moves when threads took it in the last {props.days ?? 30} days; routes back to an earlier step run underneath. A highlighted route with moving dashes is not saved yet.</p>
        </section>

        <section class="fi-section">
          <h3>Build</h3>
          <button type="button" class="btn small fhelp-add" onClick={props.onAddStep}><Icon name="plus" />Add a step</button>
          <ul class="fhelp-steps">
            <li><strong>Add a step</strong> opens a form for an agent, people or conversation step: its name, who does the work and the channel it sits in.</li>
            <li>Or press <kbd>A</kbd> (agent), <kbd>H</kbd> (people) or <kbd>C</kbd> (code), click where the step goes and type its name, then <kbd>Enter</kbd>. Clicking on a step or inside a frame makes it a sub-channel. <kbd>Esc</kbd> cancels.</li>
            <li>Click a step to change its title, model, prompt, workers, exits and dispatch. Double-click opens the channel.</li>
            <li>Drag from a step's right handle to another step to add a route.</li>
            <li>Click a route's label to see it or to A/B test it.</li>
            <li>Saving writes one configuration draft: merged at once if you are an admin of that channel, otherwise proposed.</li>
          </ul>
        </section>

        <section class="fi-section">
          <h3>Move around</h3>
          <ul class="fhelp-steps">
            <li>Scroll or drag the background to pan; <kbd>Ctrl</kbd> + scroll or pinch to zoom. <strong>Fit</strong> shows everything.</li>
            <li>Drag a step or a frame's title to move it. Positions are kept in this browser; <strong>Tidy</strong> lays the canvas out again.</li>
          </ul>
        </section>
        <Show when={props.channels === 0}><p>No channels yet: choose Add a step, or press A, H or C to draw the first step.</p></Show>
      </div>
    </aside>
  );
}
