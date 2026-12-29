// The outbound watcher: during a walk window, when a decision or a lead post is waiting, Mue rings the member.
// It batches (one call for a burst of news), keeps a gap between answered calls, rings only in the day, retries a
// missed call a few times and then waits for them. It reads every Mue server on each /v1/sync change and once a
// minute. It runs only with the phone line on (main.ts).
import type { Config } from "./config.ts";
import { callWorthy } from "./news.ts";
import type { Provider } from "./provider/elevenlabs.ts";
import type { CallEvent } from "./provider/elevenlabs.ts";
import { type Relay, SESSION_VAR } from "./relay.ts";

/**
 * How long after the call cap to wait for an outbound call's post-call webhook. Only that webhook can show the member
 * spoke in the call; a call it never arrived for counts as missed, and its news stays unheard.
 */
export const EVENT_GRACE_MS = 5 * 60_000;

export class Watcher {
  private running: Promise<void> | null = null;
  private again = false;
  log: (line: string) => void = () => {};

  constructor(private readonly cfg: Config, private readonly relay: Relay, private readonly provider: Provider, private readonly now: () => number = Date.now) {
    relay.hooks = {
      calledIn: () => this.calledIn(),
      callEvent: (e) => this.event(e),
      // The walk tool has already answered: a failed pass is logged here, never left as an unhandled rejection.
      walkChanged: () => void this.tick().catch((e) => this.log(`watcher: ${e instanceof Error ? e.message : e}`)),
    };
  }

  private get st() {
    return this.relay.store.state;
  }

  /** Start the cursor of every lead thread at the relay's start: news is what comes after it. */
  async prime(): Promise<void> {
    await this.relay.hub.news();
    this.relay.store.save();
  }

  /** Whether `at` falls in the calling hours, in the configured time zone. */
  daytime(at: number): boolean {
    const parts = new Intl.DateTimeFormat("en-CA", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: this.cfg.callHours.timeZone }).formatToParts(at);
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
    const m = get("hour") * 60 + get("minute");
    const { start, end } = this.cfg.callHours;
    return start <= end ? m >= start && m < end : m >= start || m < end;
  }

  /** Evaluate now; overlapping requests (a sync burst) fold into one more pass. */
  tick(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.pass();
        } while (this.again);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  private async pass(): Promise<void> {
    const now = this.now();
    const w = this.st.watcher;
    await this.relay.flushPinAlert();
    if (w.ringing && now - w.ringing.at > this.cfg.maxCallMs + EVENT_GRACE_MS) this.missed("no post-call webhook");
    if (!this.st.walkUntil || now >= this.st.walkUntil) {
      if (this.st.walkUntil) this.log("walk window over");
      this.st.walkUntil = null;
      w.pendingSince = null;
      w.retryAt = null;
      this.relay.store.save();
      return;
    }
    if (w.gaveUp || w.ringing) return;
    const { unread } = await this.relay.hub.news();
    // Reading Mue took time: a walk(0), a call in or a missed call in the meantime wins. Every check below uses
    // the time after the read, and nothing awaits between them and the call.
    const at = this.now();
    if (!this.st.walkUntil || at >= this.st.walkUntil || w.gaveUp || w.ringing) return;
    const worthy = callWorthy(unread);
    if (!worthy.length) {
      w.pendingSince = null;
      w.retryAt = null;
      this.relay.store.save();
      return;
    }
    // The batch counts from when the news was first seen, at night too, and is not restarted by a call that left
    // some of it unheard: that news is not new.
    w.pendingSince ??= at;
    this.relay.store.save();
    if (!this.daytime(at)) return;
    if (w.retryAt !== null) {
      if (at >= w.retryAt) await this.ring(worthy.length);
      return;
    }
    if (at - w.pendingSince < this.cfg.batchMs) return;
    if (w.lastCallAt !== null && at - w.lastCallAt < this.cfg.minGapMs) return;
    await this.ring(worthy.length);
  }

  private async ring(count: number): Promise<void> {
    const w = this.st.watcher;
    const session = this.relay.outboundSession();
    w.ringing = { session, conversationId: null, at: this.now() };
    w.retryAt = null;
    this.relay.store.save();
    this.log(`calling about ${count} item(s), attempt ${w.missed + 1}`);
    try {
      const r = await this.provider.startCall(this.cfg.phone!.memberNumber, {
        [SESSION_VAR]: session,
        call_direction: "outbound",
        caller_known: "yes",
        greeting: `Hi, it's Mue. I have ${count === 1 ? "one thing" : `${count} things`} for you. Is now a good time?`,
      });
      if (w.ringing?.session === session) w.ringing.conversationId = r.conversationId;
      this.relay.store.save();
    } catch (e) {
      this.missed(e instanceof Error ? e.message : String(e));
    }
  }

  /** The ringing call was answered: the member spoke in it. What was read out in it is now heard. */
  private answered(): void {
    const w = this.st.watcher;
    if (!w.ringing) return;
    this.relay.settle(w.ringing.session, true);
    w.lastCallAt = w.ringing.at;
    w.ringing = null;
    w.missed = 0;
    w.retryAt = null;
    this.relay.store.save();
  }

  private missed(reason: string): void {
    const w = this.st.watcher;
    if (w.ringing) this.relay.settle(w.ringing.session, false);
    w.ringing = null;
    w.missed += 1;
    if (w.missed > this.cfg.retries) {
      w.gaveUp = true;
      w.retryAt = null;
      this.log(`missed (${reason}); gave up after ${this.cfg.retries} retries until the member calls or sets a walk`);
    } else {
      w.retryAt = this.now() + this.cfg.retryMs;
      this.log(`missed (${reason}); retry ${w.missed} of ${this.cfg.retries} in ${this.cfg.retryMs / 60_000} min`);
    }
    this.relay.store.save();
  }

  private calledIn(): void {
    const w = this.st.watcher;
    w.gaveUp = false;
    w.missed = 0;
    w.retryAt = null;
    this.relay.store.save();
  }

  private event(e: CallEvent): void {
    const r = this.st.watcher.ringing;
    if (!r || e.type === "other" || r.conversationId !== e.conversationId) return;
    if (e.type === "missed") this.missed(e.reason);
    else if (e.voicemail) this.missed("voicemail");
    // Only the member's own words in the call make it answered; tools the agent ran (a briefing read to nobody) don't.
    else if (!e.memberSpoke) this.missed("ended without the member speaking");
    else this.answered();
  }
}
