// `MUE_VOICE_ENV=<env file> bun run agent:sync`: create or update the voice agent and its tools in ElevenLabs from
// definition.ts. Idempotent: tools are matched by name, the agent by ELEVENLABS_AGENT_ID. It prints a new agent's ID.
import { loadConfig } from "../config.ts";
import { ELEVENLABS_API } from "../provider/elevenlabs.ts";
import { agentConfig, TOOL_SECRET_NAME, TOOLS, toolConfig } from "./definition.ts";

export interface SyncOptions { apiKey: string; agentId: string; publicUrl: string; toolSecret: string; maxCallMinutes: number; base?: string; fetcher?: typeof fetch }

export async function syncAgent(o: SyncOptions): Promise<{ agentId: string; created: boolean; toolIds: string[] }> {
  const fetcher = o.fetcher ?? fetch;
  const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await fetcher(`${o.base ?? ELEVENLABS_API}${path}`, {
      method,
      headers: { "xi-api-key": o.apiKey, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = (await res.json().catch(() => ({}))) as T;
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
    return json;
  };

  // The tool secret lives in the workspace's secret store, so it is never in a tool's definition.
  const secrets = await api<{ secrets?: { secret_id: string; name: string }[] }>("GET", "/v1/convai/secrets");
  let secretId = secrets.secrets?.find((s) => s.name === TOOL_SECRET_NAME)?.secret_id;
  if (secretId) await api("PATCH", `/v1/convai/secrets/${secretId}`, { type: "update", name: TOOL_SECRET_NAME, value: o.toolSecret });
  else secretId = (await api<{ secret_id: string }>("POST", "/v1/convai/secrets", { type: "new", name: TOOL_SECRET_NAME, value: o.toolSecret })).secret_id;

  type ToolPage = { tools?: { id: string; tool_config: { name: string } }[]; has_more?: boolean; next_cursor?: string | null };
  const existing: NonNullable<ToolPage["tools"]> = [];
  for (let cursor: string | null | undefined = undefined, more = true; more;) {
    const page: ToolPage = await api<ToolPage>("GET", `/v1/convai/tools?page_size=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    existing.push(...(page.tools ?? []));
    cursor = page.next_cursor;
    more = !!page.has_more && !!cursor;
  }
  const toolIds: string[] = [];
  for (const t of TOOLS) {
    const tool_config = toolConfig(t, o.publicUrl, secretId);
    const found = existing.find((x) => x.tool_config.name === t.name);
    if (found) {
      await api("PATCH", `/v1/convai/tools/${found.id}`, { tool_config });
      toolIds.push(found.id);
    } else {
      toolIds.push((await api<{ id: string }>("POST", "/v1/convai/tools", { tool_config })).id);
    }
  }

  const agent = agentConfig(toolIds, o.maxCallMinutes);
  if (o.agentId) {
    await api("PATCH", `/v1/convai/agents/${o.agentId}`, agent);
    return { agentId: o.agentId, created: false, toolIds };
  }
  const made = await api<{ agent_id: string }>("POST", "/v1/convai/agents/create", agent);
  return { agentId: made.agent_id, created: true, toolIds };
}

if (import.meta.main) {
  const path = process.env["MUE_VOICE_ENV"];
  if (!path) throw new Error("set MUE_VOICE_ENV to the relay's env file (README)");
  const cfg = await loadConfig(path);
  if (!cfg.phone) throw new Error("the phone line is off in the env file: the voice agent is only for the phone line (README)");
  const r = await syncAgent({
    apiKey: cfg.elevenlabsApiKey!, agentId: cfg.phone.agentId, publicUrl: cfg.publicUrl,
    toolSecret: cfg.phone.toolSecret, maxCallMinutes: cfg.maxCallMs / 60_000,
  });
  console.log(r.created
    ? `created agent ${r.agentId}: put ELEVENLABS_AGENT_ID=${r.agentId} in the env file, then assign the agent to the phone number`
    : `updated agent ${r.agentId} and ${r.toolIds.length} tools`);
}
