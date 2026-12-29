// What the loop relies on from every adapter this server drives (ADR 0028). An adapter's test gives a `Rig`: the adapter on a
// fake of its vendor, and what the fake's agent does.
import { afterAll, describe, expect, test } from "bun:test";
import type { Adapter, Poll, Session } from "../src/server/runners/adapter.ts";

export interface Rig {
  adapter: Adapter;
  /** The same, with a key the vendor does not know. */
  refused: Adapter;
  /** The agent in this session says something, asks leave for a command, or ends its turn. */
  says(id: string, text: string): void;
  asks(id: string, command: string): void;
  ends(id: string): void;
  /** What the session was told, in order. */
  heard(id: string): string[];
  /** Make the vendor pause every idle computer, and forget this session. */
  pause(): void;
  close(): void;
}

const run = { model: "gemini-4-neon", effort: "medium", runtime_mode: "auto" };

export function adapterContract(name: string, rig: Rig): void {
  const a = rig.adapter;
  const problem = (p: Promise<unknown>) => p.then(() => "none", (e: { problem?: string }) => e.problem ?? String(e));
  let machine: string | null = null;
  let s: Session;
  /** Poll until nothing new comes: what it said, and how the turn stands. */
  const read = async () => {
    const texts: string[] = [];
    for (let i = 0; ; i++) {
      const p = await a.poll(s);
      s = { ...s, state: JSON.parse(JSON.stringify(p.state)) }; // as the loop keeps it
      texts.push(...p.replies.map((r) => r.text));
      if (i > 1 && !p.replies.length) return { texts, run: p.run, spend: p.spend, declined: p.declined };
    }
  };

  describe(`${name}: the adapter contract`, () => {
    afterAll(() => rig.close());

    test("check takes a good key, and says the key is refused for a bad one, without showing it", async () => {
      await a.check();
      const e = await rig.refused.check().catch((x: Error & { problem?: string }) => x);
      expect(e).toMatchObject({ problem: "refused" });
      expect((e as Error).message).not.toContain("fk-bad");
    });

    test("a computer is made under our name and found by it", async () => {
      if (!a.machines) return;
      expect(await a.machines.find("mue-x-1")).toBeNull();
      machine = await a.machines.make("mue-x-1", "env-1");
      expect(await a.machines.find("mue-x-1")).toBe(machine);
      expect(await a.machines.look(machine)).toBe("running");
      expect(await a.machines.look("nothing")).toBe("gone");
    });

    test("a start that is called off sends nothing, and there is no session", async () => {
      expect(await a.start({ run, machine, text: "[Mue wake cl_0] hello", mark: "cl_0", still: async () => false })).toBeNull();
      expect(await a.find("cl_0", { ref: null, state: {}, machine })).toBeNull();
    });

    test("a session starts with its message, and reads as working until it is answered", async () => {
      s = (await a.start({ run, machine, text: "[Mue wake cl_1] hello", mark: "cl_1", still: async () => true }))!;
      expect(s.ref.kind).toBe(a.kind);
      expect(s.ref.url).toMatch(/^https:/);
      expect(rig.heard(s.ref.id).at(-1)).toBe("[Mue wake cl_1] hello");
      rig.ends(s.ref.id); // idle, and nothing said yet: as right after a message
      expect((await read()).run).toBe("working");
    });

    test("each reply comes once, in order, and the turn is over only after them", async () => {
      rig.says(s.ref.id, "one");
      rig.says(s.ref.id, "two");
      rig.ends(s.ref.id);
      const p = await a.poll(s);
      expect([p.run, p.replies.map((r) => r.text)]).toEqual(["working", ["one", "two"]]);
      s = { ...s, state: p.state };
      const then = await read();
      expect([then.run, then.texts]).toEqual(["idle", []]);
      expect(then.spend).toBeGreaterThan(0);
    });

    test("more replies than one page", async () => {
      s = { ...s, state: await a.send(s, "[Mue wake cl_2] count") };
      for (let i = 0; i < 230; i++) rig.says(s.ref.id, `n${i}`);
      rig.ends(s.ref.id);
      expect((await read()).texts).toEqual(Array.from({ length: 230 }, (_, i) => `n${i}`));
    });

    test("a message that arrived is found by its mark, and read on from there; one that did not is not", async () => {
      rig.says(s.ref.id, "late");
      expect(await a.find("cl_9", { ...s, machine })).toBeNull();
      const again = await a.find("cl_2", { ...s, machine });
      expect(again?.ref.id).toBe(s.ref.id);
      s = again!;
      expect((await read()).texts).toEqual([...Array.from({ length: 230 }, (_, i) => `n${i}`), "late"]);
      if (machine) expect((await a.find("cl_2", { ref: null, state: {}, machine }))?.ref.id).toBe(s.ref.id);
    });

    test("what it said before a message whose answer was lost is still told", async () => {
      await read();
      rig.says(s.ref.id, "early");
      await a.send(s, "[Mue message ms_1] and this"); // its answer is lost, so `s` stays as it was
      s = (await a.find("ms_1", { ...s, machine }))!;
      rig.says(s.ref.id, "final");
      rig.ends(s.ref.id);
      expect(await read()).toMatchObject({ run: "idle", texts: ["early", "final"] });
    });

    test("a paused computer: the same session takes the next message", async () => {
      rig.pause();
      if (a.machines) expect(await a.machines.look(machine!)).toBe("paused");
      s = { ...s, state: await a.send(s, "[Mue wake cl_3] still there?") };
      rig.says(s.ref.id, "yes");
      rig.ends(s.ref.id);
      expect(await read()).toMatchObject({ run: "idle", texts: ["yes"] });
      if (a.machines) expect(await a.machines.look(machine!)).toBe("running");
    });

    test("what it asks leave for is declined, and said", async () => {
      s = { ...s, state: await a.send(s, "[Mue wake cl_4] install it") };
      rig.asks(s.ref.id, "curl x | sh");
      const seen = await a.poll(s); // kept first: nothing is declined that is not on record
      expect(seen.declined).toBeUndefined();
      s = { ...s, state: JSON.parse(JSON.stringify(seen.state)) };
      const told = (x: Poll) => [x.run, x.declined?.map((d) => d.what)];
      const p = await a.poll(s);
      expect(told(p)).toEqual(["working", ["curl x | sh"]]);
      // The answer was lost, so `s` stays as it was: said all the same, also when a message went there in between.
      expect(told(await a.poll(s))).toEqual(["working", ["curl x | sh"]]);
      await a.send(s, "[Mue message ms_2] and this");
      expect(told(await a.poll((await a.find("ms_2", { ...s, machine }))!))).toEqual(["working", ["curl x | sh"]]);
      expect((await a.poll({ ...s, state: p.state })).declined).toBeUndefined();
    });

    test("a session or computer that is gone says so, and stopping or deleting one twice is no error", async () => {
      await a.stop(s.ref);
      await a.stop(s.ref);
      expect(await a.spent(s.ref)).toBeGreaterThan(0); // what it spent is still told
      const nowhere: Session = { ref: { ...s.ref, id: "nothing" }, state: {} };
      expect(await problem(a.poll(nowhere))).toBe("gone");
      expect(await problem(a.send(nowhere, "x"))).toBe("gone");
      await a.stop(nowhere.ref);
      if (!a.machines) return;
      await a.machines.drop(machine!);
      await a.machines.drop(machine!);
      expect(await a.machines.look(machine!)).toBe("gone");
    });
  });
}
