// The wrapper's T3 client lists repositories by their `.git`, not T3's `repositoryIdentity` cache (null once expired).
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { T3, T3Rejected } from "../src/host/t3.ts";

const root = mkdtempSync(`${tmpdir()}/mue-t3-`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

function dir(name: string, git?: "dir" | "file"): string {
  const path = `${root}/${name}`;
  mkdirSync(path);
  if (git === "dir") mkdirSync(`${path}/.git`);
  if (git === "file") writeFileSync(`${path}/.git`, "gitdir: /elsewhere/.git/worktrees/wt\n");
  return path;
}

test("projects keeps git repositories and worktrees whatever their repositoryIdentity, and drops scratch and archived ones", async () => {
  const projects = [
    { id: "repo", title: "repo", workspaceRoot: dir("repo", "dir"), repositoryIdentity: null, archivedAt: null },
    { id: "wt", title: "wt", workspaceRoot: dir("wt", "file"), repositoryIdentity: null, archivedAt: null },
    { id: "known", title: "known", workspaceRoot: dir("known", "dir"), repositoryIdentity: { canonicalKey: "github.com/x/y" }, archivedAt: null },
    { id: "scratch", title: "No project", workspaceRoot: dir("scratch"), repositoryIdentity: null, archivedAt: null },
    { id: "old", title: "old", workspaceRoot: dir("old", "dir"), repositoryIdentity: null, archivedAt: "2026-11-01T00:00:00Z" },
  ];
  const server = Bun.serve({ port: 0, fetch: (req) => (new URL(req.url).pathname === "/api/orchestration/shell" ? Response.json({ projects }) : new Response("no", { status: 404 })) });
  try {
    const listed = await new T3(`http://127.0.0.1:${server.port}`, "token").projects();
    expect(listed.map((p) => p.id)).toEqual(["repo", "wt", "known"]);
    expect(listed[0]).toEqual({ id: "repo", title: "repo", workspaceRoot: `${root}/repo` });
  } finally {
    server.stop(true);
  }
});

type Sent = { commandId: string; messageId: string; dispatchMode: { type: string }; deliveryIntent?: string };

/** A T3 client whose commands land in `sent`; `answer` decides each one's fate. */
function client(answer: (cmd: Sent) => unknown = () => ({})) {
  const t3 = new T3("http://127.0.0.1:1", "token");
  const sent: Sent[] = [];
  t3.dispatch = async (cmd) => {
    sent.push(cmd as Sent);
    return answer(cmd as Sent);
  };
  return { t3, sent };
}

test("sendMessage: start runs now, queue waits for the active turn, steer asks T3 to deliver it with deliveryIntent auto", async () => {
  const { t3, sent } = client();
  await t3.sendMessage("t1", "m1", "go", "start");
  await t3.sendMessage("t1", "m2", "later", "queue");
  await t3.sendMessage("t1", "m3", "now", "steer", [{ type: "image", id: "a1" }]);
  expect(sent.map((c) => [c.commandId, c.dispatchMode, c.deliveryIntent])).toEqual([
    ["mue-msg-m1", { type: "start_immediately" }, undefined],
    ["mue-msg-m2", { type: "queue_after_active" }, undefined],
    // T3 resolves it per provider: steers the active run, queues after it where the provider cannot steer, or starts
    // at once if the thread went idle meanwhile. "steer" would force an interrupt-restart where steering is only possible that way.
    ["mue-msg-m3", { type: "start_immediately" }, "auto"],
  ]);
  expect(sent[2]).toMatchObject({ type: "message.dispatch", threadId: "t1", messageId: "m3", text: "now", attachments: [{ type: "image", id: "a1" }], createdBy: "user", creationSource: "server" });
});

test("sendMessage: a steer T3 rejects (an older T3 without deliveryIntent, any other refusal) is queued instead, under its own command ID", async () => {
  const { t3, sent } = client((cmd) => {
    if (cmd.deliveryIntent) throw new T3Rejected("T3 rejected: CommandPolicyCapabilityUnsupportedError");
    return {};
  });
  await t3.sendMessage("t1", "m1", "now", "steer");
  expect(sent.map((c) => [c.commandId, c.messageId, c.dispatchMode, c.deliveryIntent])).toEqual([
    ["mue-msg-m1", "m1", { type: "start_immediately" }, "auto"],
    ["mue-msg-m1-queued", "m1", { type: "queue_after_active" }, undefined],
  ]);
});

test("sendMessage: a steer whose fate is unknown (timeout, dropped socket) is not queued twice: it throws, and a retry repeats the same command", async () => {
  let down = true;
  const { t3, sent } = client(() => {
    if (down) throw new Error("T3 RPC timeout");
    return {};
  });
  await expect(t3.sendMessage("t1", "m1", "now", "steer")).rejects.toThrow("T3 RPC timeout");
  expect(sent.map((c) => c.commandId)).toEqual(["mue-msg-m1"]);
  down = false;
  await t3.sendMessage("t1", "m1", "now", "steer");
  expect(sent.map((c) => [c.commandId, c.deliveryIntent])).toEqual([["mue-msg-m1", "auto"], ["mue-msg-m1", "auto"]]);
});

test("sendMessage: when the queued fallback is rejected too, the delivery fails and is retried later", async () => {
  const { t3, sent } = client(() => {
    throw new T3Rejected("T3 rejected: thread not found");
  });
  await expect(t3.sendMessage("t1", "m1", "now", "steer")).rejects.toBeInstanceOf(T3Rejected);
  expect(sent.map((c) => c.commandId)).toEqual(["mue-msg-m1", "mue-msg-m1-queued"]);
});
