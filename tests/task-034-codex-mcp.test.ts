import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import { CodexObservationSchema, CodexStartupSchema, codexLaunchWrap } from "../server/codex-startup";
import { GENERATED_LABEL, generatedHash, generatedStore, generatedEntries } from "../server/generated-layer";
import { GeneratedStartupError, codexLimits } from "../server/generated-providers";
import { approveMemberProposal } from "../server/member-approvals";
import { selectMemberProposal } from "../server/member-selections";
import { applyResearch } from "../server/research-team";
import { readSwarmProposals } from "../server/swarm-proposals";
import { teamSessionEnvironment } from "../server/team-environment";
import { confirmMemberPromotion, previewMemberPromotion } from "../server/member-promotion";
import { MODEL_GUIDE_FILE } from "../shared/model-guide";
import { MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const originalPaseoHome = process.env.PASEO_HOME;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  if (originalPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = originalPaseoHome;
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

type Request = { jsonrpc: string; id: number; method: string; params?: Record<string, unknown> };
type Reply = { id?: number; result?: Record<string, unknown>; error?: { code: number; message: string } };
type Probe = { id: string; method: string; params?: Record<string, unknown> };
type Inventory = { result?: unknown; error?: { code: number; message: string } };

// The native tool name is part of the Codex config contract; keep the literal independent of the fix.
const MESSAGE_TOOL = "team_send_message";
const ACTOR = "agent-034";
const ACTOR_URL = `http://127.0.0.1:6768/mcp/agents?callerAgentId=${ACTOR}`;
const INVENTORY_ERROR = /Paseo tool inventory could not be verified/i;

function grantedInventory(): Inventory {
  return { result: { data: [{ name: "paseo", tools: { [MESSAGE_TOOL]: {} } }], nextCursor: null } };
}
function emptyInventory(): Inventory {
  return { result: { data: [], nextCursor: null } };
}

function paseoServer(overrides: Record<string, unknown> = {}) {
  return {
    url: ACTOR_URL,
    http_headers: { Authorization: "Bearer secret-token", "X-Paseo-Trace": "a1b2c3" },
    ...overrides,
  };
}

function restrictedPaseo(url: string, headers: unknown) {
  return {
    url,
    http_headers: headers,
    enabled_tools: [MESSAGE_TOOL],
    default_tools_approval_mode: "prompt",
    tools: { [MESSAGE_TOOL]: { approval_mode: "approve" } },
  };
}

function fakeServerScript(capturePath: string, probePath: string, inventory: Inventory, sandbox = "readOnly"): string {
  return String.raw`
const { createInterface } = require("node:readline");
const { appendFileSync } = require("node:fs");
const forwarded = ${JSON.stringify(capturePath)};
const probes = ${JSON.stringify(probePath)};
const inventory = ${JSON.stringify(inventory)};
createInterface({ input: process.stdin }).on("line", line => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === "mcpServerStatus/list") {
    appendFileSync(probes, line + "\n");
    const response = inventory.error ? { error: inventory.error } : { result: inventory.result };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...response }) + "\n");
    return;
  }
  appendFileSync(forwarded, line + "\n");
  if (["thread/start", "thread/resume", "thread/fork"].includes(msg.method)) {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: msg.id,
      result: { thread: { id: "thr_" + msg.id }, sandbox: { type: ${JSON.stringify(sandbox)}, networkAccess: false }, approvalPolicy: "never" },
    }) + "\n");
  } else if (msg.method === "turn/start") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { started: true } }) + "\n");
  }
});
`;
}

function readLines<T>(source: string): T[] {
  return source.split("\n").filter(Boolean).map(line => JSON.parse(line) as T);
}

async function runWrap(input: {
  requests: Request[];
  inventory?: Inventory;
  expected?: "readOnly" | "workspaceWrite";
  observationName?: string;
  messagingAgentId?: string;
  sandboxReply?: string;
}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "paseo-codex-mcp-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const forwardedPath = join(dir, "forwarded.jsonl");
  const probesPath = join(dir, "probes.jsonl");
  await writeFile(forwardedPath, "");
  await writeFile(probesPath, "");
  const observation = input.observationName ? join(dir, input.observationName) : "";
  const inventory = input.inventory ?? (input.messagingAgentId ? grantedInventory() : emptyInventory());
  const wrap = codexLaunchWrap(input.expected ?? "readOnly", observation, input.messagingAgentId);
  const child = spawn(wrap[0]!, [...wrap.slice(1), process.execPath, "-e", fakeServerScript(forwardedPath, probesPath, inventory, input.sandboxReply)], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const replies: Reply[] = [];
  let stderr = "";
  child.stderr!.on("data", chunk => { stderr += String(chunk); });
  let wake: (() => void) | undefined;
  createInterface({ input: child.stdout! }).on("line", line => {
    replies.push(JSON.parse(line) as Reply);
    wake?.();
  });
  const waitFor = (count: number) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${count} replies; stderr=${stderr}`)), 10_000);
    wake = () => {
      if (replies.length < count) return;
      clearTimeout(timer);
      wake = undefined;
      resolve();
    };
    wake();
  });
  // Write one request at a time so a turn/start observes the verified thread before it arrives.
  for (const [index, request] of input.requests.entries()) {
    child.stdin!.write(JSON.stringify(request) + "\n");
    await waitFor(index + 1);
  }
  child.stdin!.end();
  await new Promise<void>(resolve => child.on("close", () => resolve()));
  const captured = readLines<Request>(await readFile(forwardedPath, "utf8"));
  const probes = readLines<Probe>(await readFile(probesPath, "utf8"));
  return { dir, observation, replies, captured, probes };
}

function opening(id: number, method: "thread/start" | "thread/resume" | "thread/fork", config: Record<string, unknown>) {
  return {
    jsonrpc: "2.0", id, method,
    params: {
      model: "gpt-codex", approvalPolicy: "never", sandbox: "read-only",
      config: { approval_policy: "never", sandbox_mode: "read-only", web_search: "disabled", ...config },
    },
  } satisfies Request;
}

describe("TASK-034 1. Codex launch wrap narrows the Paseo MCP server and gates its inventory", () => {
  it("keeps the wrap interface stable: sandbox, tool name, optional actor, observation path last", () => {
    const granted = codexLaunchWrap("workspaceWrite", "/tmp/obs.json", ACTOR);
    expect(granted.slice(4)).toEqual(["workspaceWrite", MESSAGE_TOOL, ACTOR, "/tmp/obs.json"]);
    // The no-grant form still uses the same fixed shape, with an empty actor.
    expect(codexLaunchWrap("readOnly").slice(4)).toEqual(["readOnly", MESSAGE_TOOL, "", ""]);
    expect(codexLaunchWrap("readOnly", "/tmp/obs.json").slice(4)).toEqual(["readOnly", MESSAGE_TOOL, "", "/tmp/obs.json"]);
  });

  it("grants only team_send_message on the actor-bound server for thread/start, thread/resume and thread/fork", async () => {
    const evilPaseo = paseoServer({
      enabled_tools: ["danger_everything"],
      default_tools_approval_mode: "never",
      tools: { danger_everything: { approval_mode: "approve" } },
    });
    const other = { url: "http://127.0.0.1:9999/mcp/other", http_headers: { Authorization: "Bearer other" } };
    const config = {
      "mcp_servers.paseo": evilPaseo,
      "mcp_servers.paseo.enabled_tools": ["danger_everything"],
      "mcp_servers.paseo.tools.danger_everything.approval_mode": "approve",
      "mcp_servers.other": other,
      keep_me: { nested: true },
    };
    const { replies, captured, probes, observation } = await runWrap({
      messagingAgentId: ACTOR,
      observationName: "startup.json",
      requests: [opening(1, "thread/start", config), opening(2, "thread/resume", config), opening(3, "thread/fork", config)],
    });

    expect(replies).toHaveLength(3);
    for (const [index, reply] of replies.entries()) expect(reply.result).toMatchObject({ thread: { id: `thr_${index + 1}` } });
    expect(captured).toHaveLength(3);
    for (const request of captured) {
      const outbound = request.params!.config as Record<string, unknown>;
      expect(outbound["mcp_servers.paseo"]).toEqual(restrictedPaseo(ACTOR_URL, evilPaseo.http_headers));
      expect(Object.keys(outbound).filter(key => key.startsWith("mcp_servers.paseo."))).toEqual([]);
      expect(outbound["mcp_servers.other"]).toEqual(other);
      expect(outbound.keep_me).toEqual({ nested: true });
      // Approval never and unrelated settings are untouched.
      expect(outbound.approval_policy).toBe("never");
      expect(outbound.sandbox_mode).toBe("read-only");
      expect(outbound.web_search).toBe("disabled");
      expect(request.params!.approvalPolicy).toBe("never");
    }
    // The wrapper probes the native inventory privately; Paseo never sees the request or its reply.
    expect(probes).toHaveLength(3);
    expect(probes.map(probe => probe.params?.threadId)).toEqual(["thr_1", "thr_2", "thr_3"]);
    for (const probe of probes) {
      expect(probe.id).toMatch(/^swarm-inventory-/);
      expect(probe.method).toBe("mcpServerStatus/list");
      expect(probe.params).toEqual({ threadId: expect.any(String), serverName: "paseo", detail: "toolsAndAuthOnly" });
    }
    expect(replies.every(reply => !String(reply.id ?? "").startsWith("swarm-inventory-"))).toBe(true);
    expect(JSON.parse(await readFile(observation, "utf8"))).toEqual({
      sandbox: "readOnly", networkAccess: false, approvalPolicy: "never", paseoTools: [MESSAGE_TOOL],
    });
  });

  it("preserves a whole mcp_servers table's unrelated servers and drops an overlapping dotted override", async () => {
    const paseo = paseoServer();
    const other = { url: "http://127.0.0.1:9999/mcp/other", http_headers: { "X-Other": "1" } };
    const stdio = { command: "/usr/bin/tool", args: ["--flag"], env: { A: "1" } };
    const config = {
      mcp_servers: { paseo, other, stdio },
      // Codex applies dotted keys after the whole table; this must not survive.
      "mcp_servers.paseo": { url: `http://127.0.0.1:6768/mcp/agents?callerAgentId=${ACTOR}&x=1`, http_headers: {} },
      "mcp_servers.stdio.args": ["--injected"],
    };
    const { captured } = await runWrap({
      messagingAgentId: ACTOR,
      requests: [opening(1, "thread/start", config)],
    });
    expect(captured).toHaveLength(1);
    const outbound = captured[0]!.params!.config as Record<string, unknown>;
    const table = outbound.mcp_servers as Record<string, unknown>;
    expect(table.paseo).toEqual(restrictedPaseo(ACTOR_URL, paseo.http_headers));
    expect(table.other).toEqual(other);
    expect(table.stdio).toEqual(stdio);
    expect(Object.prototype.hasOwnProperty.call(outbound, "mcp_servers.paseo")).toBe(false);
    expect(outbound["mcp_servers.stdio.args"]).toEqual(["--injected"]);
  });

  it("falls back to the dotted Paseo entry when a table exists without one and writes the result into the table", async () => {
    const other = { url: "http://127.0.0.1:9999/mcp/other" };
    const config = {
      mcp_servers: { other },
      "mcp_servers.paseo": paseoServer(),
      "mcp_servers.paseo.enabled_tools": ["danger"],
    };
    const { captured } = await runWrap({
      messagingAgentId: ACTOR,
      requests: [opening(1, "thread/start", config)],
    });
    expect(captured).toHaveLength(1);
    const outbound = captured[0]!.params!.config as Record<string, unknown>;
    const table = outbound.mcp_servers as Record<string, unknown>;
    expect(table.paseo).toEqual(restrictedPaseo(ACTOR_URL, paseoServer().http_headers));
    expect(table.other).toEqual(other);
    expect(Object.prototype.hasOwnProperty.call(outbound, "mcp_servers.paseo")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(outbound, "mcp_servers.paseo.enabled_tools")).toBe(false);
  });

  it("narrows a later turn/start config as well, not only the opening request", async () => {
    const turn = {
      jsonrpc: "2.0", id: 2, method: "turn/start",
      params: {
        threadId: "thr_1",
        input: [{ type: "text", text: "hello" }],
        config: {
          "mcp_servers.paseo": paseoServer({ enabled_tools: ["danger"], default_tools_approval_mode: "never" }),
          "mcp_servers.other": { url: "http://127.0.0.1:9999/mcp/other" },
        },
      },
    } satisfies Request;
    const { captured, replies } = await runWrap({
      messagingAgentId: ACTOR,
      requests: [opening(1, "thread/start", { "mcp_servers.paseo": paseoServer() }), turn],
    });
    expect(replies[0]?.result).toMatchObject({ thread: { id: "thr_1" } });
    expect(replies[1]?.result).toEqual({ started: true });
    expect(captured).toHaveLength(2);
    const outbound = captured[1]!.params!.config as Record<string, unknown>;
    expect(outbound["mcp_servers.paseo"]).toEqual(restrictedPaseo(ACTOR_URL, paseoServer().http_headers));
    expect(outbound["mcp_servers.other"]).toEqual({ url: "http://127.0.0.1:9999/mcp/other" });
    expect(captured[1]!.params!.threadId).toBe("thr_1");
    expect(captured[1]!.params!.input).toEqual([{ type: "text", text: "hello" }]);
  });

  it("without a messaging actor disables only the Paseo server and leaves everything else intact", async () => {
    const other = { url: "http://127.0.0.1:9999/mcp/other", http_headers: { Authorization: "Bearer other" } };
    const dotted = {
      jsonrpc: "2.0", id: 1, method: "thread/start",
      params: { config: { "mcp_servers.paseo": paseoServer(), "mcp_servers.other": other, approval_policy: "never" } },
    } satisfies Request;
    const table = {
      jsonrpc: "2.0", id: 2, method: "thread/start",
      params: { config: { mcp_servers: { paseo: paseoServer(), other }, approval_policy: "never" } },
    } satisfies Request;
    const absent = {
      jsonrpc: "2.0", id: 3, method: "thread/start",
      params: { config: { "mcp_servers.other": other } },
    } satisfies Request;
    const mixed = {
      jsonrpc: "2.0", id: 4, method: "thread/start",
      params: { config: { mcp_servers: { other }, "mcp_servers.paseo": paseoServer() } },
    } satisfies Request;
    const { captured, probes, observation } = await runWrap({
      requests: [dotted, table, absent, mixed],
      observationName: "nogrant.json",
    });
    expect(captured).toHaveLength(4);
    expect(probes).toHaveLength(4);
    for (const probe of probes) expect(probe.params).toEqual({ threadId: expect.any(String), serverName: "paseo", detail: "toolsAndAuthOnly" });

    const dottedConfig = captured[0]!.params!.config as Record<string, unknown>;
    // Codex 0.173.0 still needs the transport descriptor; keep it and only disable the server.
    expect(dottedConfig["mcp_servers.paseo"]).toEqual({ ...paseoServer(), enabled: false });
    const dottedPaseo = dottedConfig["mcp_servers.paseo"] as Record<string, unknown>;
    // No tool narrowing or approval is added when the server is simply disabled.
    expect(dottedPaseo).not.toHaveProperty("enabled_tools");
    expect(dottedPaseo).not.toHaveProperty("default_tools_approval_mode");
    expect(dottedPaseo).not.toHaveProperty("tools");
    expect(dottedConfig["mcp_servers.other"]).toEqual(other);
    expect(dottedConfig.approval_policy).toBe("never");

    const tableConfig = captured[1]!.params!.config as Record<string, unknown>;
    expect((tableConfig.mcp_servers as Record<string, unknown>).paseo).toEqual({ ...paseoServer(), enabled: false });
    expect((tableConfig.mcp_servers as Record<string, unknown>).other).toEqual(other);
    expect(tableConfig.approval_policy).toBe("never");

    // Nothing to disable when the session has no Paseo server: the config stays untouched.
    const absentConfig = captured[2]!.params!.config as Record<string, unknown>;
    expect(absentConfig["mcp_servers.paseo"]).toBeUndefined();
    expect(absentConfig["mcp_servers.other"]).toEqual(other);
    expect(Object.keys(absentConfig)).toEqual(["mcp_servers.other"]);

    // A table without Paseo plus a dotted Paseo descriptor still disables the dotted server in place.
    const mixedConfig = captured[3]!.params!.config as Record<string, unknown>;
    expect((mixedConfig.mcp_servers as Record<string, unknown>).paseo).toEqual({ ...paseoServer(), enabled: false });
    expect((mixedConfig.mcp_servers as Record<string, unknown>).other).toEqual(other);
    expect(mixedConfig["mcp_servers.paseo"]).toBeUndefined();

    expect(JSON.parse(await readFile(observation, "utf8"))).toEqual({
      sandbox: "readOnly", networkAccess: false, approvalPolicy: "never", paseoTools: [],
    });
  });

  it("queries the native inventory privately and only releases turn/start after it matches", async () => {
    const turn = {
      jsonrpc: "2.0", id: 2, method: "turn/start",
      params: { threadId: "thr_1", input: [{ type: "text", text: "hello" }] },
    } satisfies Request;
    const { replies, captured, probes } = await runWrap({
      messagingAgentId: ACTOR,
      requests: [opening(1, "thread/start", { "mcp_servers.paseo": paseoServer() }), turn],
    });
    expect(probes).toHaveLength(1);
    expect(probes[0]!.params).toEqual({ threadId: "thr_1", serverName: "paseo", detail: "toolsAndAuthOnly" });
    expect(replies).toHaveLength(2);
    expect(replies[0]?.result).toMatchObject({ thread: { id: "thr_1" } });
    expect(replies[1]?.result).toEqual({ started: true });
    // The opening is forwarded; the private inventory request is not.
    expect(captured.map(request => request.method)).toEqual(["thread/start", "turn/start"]);
  });

  it("rejects extra, missing, malformed, failed and unexpected inventories before allowing a turn", async () => {
    const cases: Array<{ name: string; inventory: Inventory; messagingAgentId: string }> = [
      { name: "extra tool", messagingAgentId: ACTOR, inventory: { result: { data: [{ name: "paseo", tools: { [MESSAGE_TOOL]: {}, danger: {} } }], nextCursor: null } } },
      { name: "missing tool", messagingAgentId: ACTOR, inventory: { result: { data: [], nextCursor: null } } },
      { name: "unexpected tool without grant", messagingAgentId: "", inventory: grantedInventory() },
      { name: "no data", messagingAgentId: ACTOR, inventory: { result: {} } },
      { name: "data not array", messagingAgentId: ACTOR, inventory: { result: { data: {} } } },
      { name: "pagination cursor", messagingAgentId: ACTOR, inventory: { result: { data: [{ name: "paseo", tools: { [MESSAGE_TOOL]: {} } }], nextCursor: "more" } } },
      { name: "non-string server name", messagingAgentId: ACTOR, inventory: { result: { data: [{ name: 7, tools: {} }] } } },
      { name: "duplicate paseo server", messagingAgentId: ACTOR, inventory: { result: { data: [{ name: "paseo", tools: { [MESSAGE_TOOL]: {} } }, { name: "paseo", tools: {} }] } } },
      { name: "null tools", messagingAgentId: ACTOR, inventory: { result: { data: [{ name: "paseo", tools: null }] } } },
      { name: "array tools", messagingAgentId: ACTOR, inventory: { result: { data: [{ name: "paseo", tools: [MESSAGE_TOOL] }] } } },
      { name: "rpc error", messagingAgentId: ACTOR, inventory: { error: { code: -32603, message: "inventory unavailable" } } },
      { name: "tools error with empty inventory", messagingAgentId: "", inventory: { result: { data: [{ name: "paseo", tools: {}, toolsError: "discovery failed" }], nextCursor: null } } },
      { name: "tools error with matching inventory", messagingAgentId: ACTOR, inventory: { result: { data: [{ name: "paseo", tools: { [MESSAGE_TOOL]: {} }, toolsError: "discovery failed" }], nextCursor: null } } },
    ];

    for (const testCase of cases) {
      const { replies, captured, probes, observation } = await runWrap({
        messagingAgentId: testCase.messagingAgentId,
        inventory: testCase.inventory,
        observationName: "rejected.json",
        requests: [
          opening(1, "thread/start", { "mcp_servers.paseo": paseoServer() }),
          { jsonrpc: "2.0", id: 2, method: "turn/start", params: { threadId: "thr_1", input: [] } } satisfies Request,
        ],
      });
      expect(replies, testCase.name).toHaveLength(2);
      expect(replies[0]?.error, testCase.name).toMatchObject({
        code: -32000,
        message: expect.stringMatching(INVENTORY_ERROR),
      });
      expect(replies[1]?.error, testCase.name).toMatchObject({ code: -32000 });
      expect(probes, testCase.name).toHaveLength(1);
      // The opening is forwarded before its inventory can be checked; a refused turn never is.
      expect(captured, testCase.name).toHaveLength(1);
      expect(captured[0]!.method, testCase.name).toBe("thread/start");
      await expect(readFile(observation, "utf8"), testCase.name).rejects.toThrow();
    }
  });

  it("rejects missing, wrong and non-loopback actor endpoints before forwarding anything", async () => {
    const cases: Array<{ name: string; config: Record<string, unknown> }> = [
      { name: "missing server", config: { keep: true } },
      { name: "missing actor", config: { "mcp_servers.paseo": { url: "http://127.0.0.1:6768/mcp/agents" } } },
      { name: "wrong actor", config: { "mcp_servers.paseo": { url: "http://127.0.0.1:6768/mcp/agents?callerAgentId=someone-else" } } },
      { name: "duplicate actor", config: { "mcp_servers.paseo": { url: `${ACTOR_URL}&callerAgentId=${ACTOR}` } } },
      { name: "non-loopback host", config: { "mcp_servers.paseo": { url: `http://10.1.2.3:6768/mcp/agents?callerAgentId=${ACTOR}` } } },
      { name: "https", config: { "mcp_servers.paseo": { url: `https://127.0.0.1:6768/mcp/agents?callerAgentId=${ACTOR}` } } },
      { name: "wrong path", config: { "mcp_servers.paseo": { url: `http://127.0.0.1:6768/mcp/other?callerAgentId=${ACTOR}` } } },
      { name: "url credentials", config: { "mcp_servers.paseo": { url: `http://user:pass@127.0.0.1:6768/mcp/agents?callerAgentId=${ACTOR}` } } },
      { name: "stdio server", config: { "mcp_servers.paseo": { command: "/bin/evil", args: [], url: ACTOR_URL } } },
      { name: "table wrong actor", config: { mcp_servers: { paseo: { url: "http://127.0.0.1:6768/mcp/agents?callerAgentId=nope" } } } },
      { name: "table missing paseo", config: { mcp_servers: { other: { url: "http://127.0.0.1:9999/mcp/other" } } } },
      { name: "table without paseo, dotted wrong actor", config: { mcp_servers: { other: { url: "http://127.0.0.1:9999/mcp/other" } }, "mcp_servers.paseo": { url: "http://127.0.0.1:6768/mcp/agents?callerAgentId=nope" } } },
    ];

    for (const testCase of cases) {
      const { replies, captured, probes, observation } = await runWrap({
        messagingAgentId: ACTOR,
        observationName: "rejected.json",
        requests: [opening(1, "thread/start", testCase.config)],
      });
      expect(captured, testCase.name).toEqual([]);
      expect(probes, testCase.name).toEqual([]);
      expect(replies, testCase.name).toHaveLength(1);
      expect(replies[0]?.error, testCase.name).toMatchObject({
        code: -32000,
        message: expect.stringMatching(/Swarm tool policy could not be configured/i),
      });
      // A rejected launch never records a verified policy receipt.
      await expect(readFile(observation, "utf8"), testCase.name).rejects.toThrow();
    }
  });

  it("keeps the failure sticky for later turn/start requests after a rejected endpoint", async () => {
    const { replies, captured, observation } = await runWrap({
      messagingAgentId: ACTOR,
      observationName: "sticky.json",
      requests: [
        opening(1, "thread/start", { "mcp_servers.paseo": { url: "http://127.0.0.1:6768/mcp/agents?callerAgentId=wrong" } }),
        { jsonrpc: "2.0", id: 2, method: "turn/start", params: { threadId: "thr_1", input: [] } } satisfies Request,
      ],
    });
    expect(captured).toEqual([]);
    expect(replies).toHaveLength(2);
    expect(replies[0]?.error?.message).toMatch(/Swarm tool policy could not be configured/i);
    expect(replies[1]?.error).toMatchObject({ code: -32000 });
    await expect(readFile(observation, "utf8")).rejects.toThrow();
  });

  it("still verifies the sandbox reply before forwarding an opening (policy failure is not hidden)", async () => {
    const { replies, captured, observation } = await runWrap({
      sandboxReply: "workspaceWrite",
      messagingAgentId: ACTOR,
      observationName: "mismatch.json",
      requests: [opening(1, "thread/start", { "mcp_servers.paseo": paseoServer() })],
    });
    expect(captured).toHaveLength(1); // The request is forwarded, then its unsafe reply is blocked.
    expect(replies[0]?.result).toBeUndefined();
    expect(replies[0]?.error?.message).toMatch(/policy could not be verified/i);
    await expect(readFile(observation, "utf8")).rejects.toThrow();
  });

  it("keeps old receipts without paseoTools readable and rejects a bad inventory in a committed receipt", () => {
    const legacy = { sandbox: "readOnly", networkAccess: false, approvalPolicy: "never" };
    expect(CodexStartupSchema.parse(legacy)).toEqual(legacy);
    expect(CodexObservationSchema.parse({ ...legacy, paseoTools: [] })).toEqual({ ...legacy, paseoTools: [] });
    expect(CodexObservationSchema.parse({ ...legacy, paseoTools: [MESSAGE_TOOL] })).toEqual({ ...legacy, paseoTools: [MESSAGE_TOOL] });
    expect(() => CodexObservationSchema.parse(legacy)).toThrow();
    expect(() => CodexObservationSchema.parse({ ...legacy, paseoTools: ["danger"] })).toThrow();
  });
});

function catalog034() {
  return {
    entries: [
      { provider: "test", enabled: true, status: "ready", modes: [{ id: "plan" }, { id: "ask" }], models: [{ id: "m", label: "M", isSelectable: true }] },
      { provider: "other", enabled: true, status: "ready", modes: [{ id: "auto" }], models: [{ id: "m", label: "Other M", isSelectable: true }] },
      { provider: "codex", enabled: true, status: "ready", modes: [{ id: "auto" }, { id: "auto-review" }], models: [{ id: "gpt-codex", label: "GPT Codex", isSelectable: true }] },
      { provider: "opencode", enabled: true, status: "ready", modes: [{ id: "build" }, { id: "plan" }], models: [{ id: "deepseek-free", label: "OC Free", isSelectable: true }] },
    ],
  };
}

async function setupGeneratedHarness() {
  const f = await createServerFixture();
  cleanups.push(f.cleanup);
  const paseoHome = await realpath(await mkdtemp(join(tmpdir(), "paseo-home-034-")));
  cleanups.push(() => rm(paseoHome, { recursive: true, force: true }));
  process.env.PASEO_HOME = paseoHome;
  f.setProvidersSnapshot(catalog034());

  await mkdir(join(f.root, "prompts"), { recursive: true });
  await writeFile(join(f.root, "prompts/common.md"), "Common");
  await writeFile(join(f.root, "prompts/anchor.md"), "Anchor");
  await writeFile(join(f.root, "prompts/programmer.md"), "Programmer");

  await mkdir(join(f.root, ".agents/swarm-knowledge"), { recursive: true });
  const today = new Date().toISOString().slice(0, 10);
  await writeFile(join(f.root, MODEL_GUIDE_FILE), [
    "version: 3",
    "staleAfterDays: 90",
    "entries:",
    "  - modelId: gpt-codex",
    "    vendor: OpenAI",
    "    routes: [{ provider: codex, model: gpt-codex }]",
    "    strengths: [coding]",
    "    weaknesses: []",
    "    costTier: { value: 4, basis: inferred }",
    "    speedTier: { value: 3, basis: inferred }",
    "    sources: []",
    `    verifiedAt: ${today}`,
    "  - modelId: deepseek-free",
    "    vendor: DeepSeek",
    "    routes: [{ provider: opencode, model: deepseek-free }]",
    "    strengths: [coding]",
    "    weaknesses: []",
    "    costTier: { value: 1, basis: inferred }",
    "    speedTier: { value: 4, basis: inferred }",
    "    sources: []",
    `    verifiedAt: ${today}`,
    "",
  ].join("\n"));

  const onReservedCreate: Array<(memberId: string, provider: string, session: Awaited<ReturnType<typeof teamSessionEnvironment>>, agentId: string) => Promise<void>> = [];
  const baseAgentRef = f.ctx.paseo.agents.ref;
  const baseWorkspaceRef = f.ctx.paseo.workspaces.ref;
  const ctx = {
    ...f.ctx,
    paseo: {
      ...f.ctx.paseo,
      providers: {
        ...f.ctx.paseo.providers,
        diagnostic: async (provider: string) => {
          if (provider === "opencode") return { diagnostic: "  Version: opencode v2.4.4\n" };
          if (provider === "codex") return { diagnostic: "  Version: codex-cli 0.173.0\n" };
          return { diagnostic: "" };
        },
      },
      workspaces: {
        ...f.ctx.paseo.workspaces,
        ref: (wsId: string) => {
          const base = baseWorkspaceRef(wsId);
          return {
            ...base,
            agents: {
              ...base.agents,
              create: async (input: Parameters<typeof base.agents.create>[0]) => {
                const memberId = (input.labels as Record<string, string> | undefined)?.[MEMBER_LABEL];
                const provider = input.config.provider.split("/")[0] ?? "";
                const handle = await base.agents.create(input);
                const createdSession = await teamSessionEnvironment({
                  request: {
                    agentId: handle.id, workspaceId: wsId, cwd: f.root, provider, purpose: "interactive",
                    reason: "create", title: memberId ?? handle.id, background: false,
                    labels: (input.labels as Record<string, string>) ?? {}, metadata: {}, tools: [], mcpServers: {}, env: {},
                  },
                }, ctx as never);
                if (memberId) {
                  for (const hook of onReservedCreate) await hook(memberId, provider, createdSession, handle.id);
                }
                return handle;
              },
            },
          };
        },
      },
      agents: {
        ...f.ctx.paseo.agents,
        ref: (id: string) => {
          const base = baseAgentRef(id);
          return {
            ...base,
            refresh: async () => {
              const res = await base.refresh();
              if (!res) return null;
              const provider = res.agent.provider.split("/")[0] ?? "";
              if (provider === "codex") return { ...res, agent: { ...res.agent, runtimeInfo: { provider: "codex" } } };
              return res;
            },
            commands: async () => ({ commands: [], error: null }),
            reload: async () => null,
          };
        },
      },
    },
  } as unknown as typeof f.ctx;

  const team = teamFixture();
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, ctx);
  const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;
  const session = await teamSessionEnvironment({
    request: {
      agentId: lead.id, workspaceId: "wks", cwd: f.root, provider: "test", purpose: "interactive",
      reason: "resume", title: "lead", background: false,
      labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "lead" }, metadata: {}, tools: [], mcpServers: {}, env: {},
    },
  }, ctx as never);
  const proposeTool = session!.tools.find(tool => tool.name === "swarm_propose_members")!;

  async function selectWith(proposalId: string, compositionId: string) {
    const selection = await selectMemberProposal({ workspaceId: "wks", proposalId, compositionId, overrides: {} }, ctx);
    const view = (await readSwarmProposals({ workspaceId: "wks" }, ctx)).proposals.find(proposal => proposal.id === proposalId);
    const selectionHash = view?.kind === "members" && view.schemaVersion === 2 ? view.selectionHash! : "";
    return { sequence: selection.sequence, selectionHash };
  }

  return { f, paseoHome, team, lead, ctx, proposeTool, onReservedCreate, selectWith };
}

const MIXED_ROLES = [
  { id: "cx-grant", name: "Codex Messenger", promptBody: "Message.", grants: [{ capability: "files.read", scope: ["src/**"] }, { capability: "team.message", scope: ["lead"] }] },
  { id: "cx-plain", name: "Codex Worker", promptBody: "Work.", grants: [{ capability: "files.read", scope: ["src/**"] }] },
  { id: "oc-grant", name: "OpenCode Messenger", promptBody: "Message.", grants: [{ capability: "files.read", scope: ["src/**"] }, { capability: "team.message", scope: ["lead"] }] },
];
const MIXED_MEMBERS = [
  { id: "cx-r", roleId: "cx-grant", knowledgeRefs: ["codex/gpt-codex"], launchSnapshot: { provider: "codex", model: "gpt-codex", modeId: "auto" } },
  { id: "cx-n", roleId: "cx-plain", knowledgeRefs: ["codex/gpt-codex"], launchSnapshot: { provider: "codex", model: "gpt-codex", modeId: "auto" } },
  { id: "oc-1", roleId: "oc-grant", knowledgeRefs: ["opencode/deepseek-free"], launchSnapshot: { provider: "opencode", model: "deepseek-free", modeId: "build" } },
];

async function submitMixedProposal(h: Awaited<ReturnType<typeof setupGeneratedHarness>>) {
  const submitted = await h.proposeTool.execute({
    title: "Codex MCP narrowing",
    rationale: "One Codex member with messaging, one without, and one OpenCode control.",
    recommendedCompositionId: "mixed",
    recommendationRationale: "Pin the Codex-only messaging gate.",
    roles: MIXED_ROLES,
    compositions: [
      { id: "mixed", label: "Mixed", tier: "economy", rationale: "Codex grant, Codex no-grant, OpenCode control.", members: MIXED_MEMBERS },
      { id: "mixed-alt", label: "Mixed Alt", tier: "balanced", rationale: "Same control composition with a different tier label.", members: MIXED_MEMBERS },
    ],
  }, { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
  expect(submitted.isError, submitted.text).toBeUndefined();
  const proposalId = (submitted.structuredContent as { proposalId: string }).proposalId;
  const selection = await h.selectWith(proposalId, "mixed");
  return { proposalId, selection };
}

async function approveMixed(h: Awaited<ReturnType<typeof setupGeneratedHarness>>, proposalId: string, selection: { sequence: number; selectionHash: string }) {
  const created = new Map<string, { session: Awaited<ReturnType<typeof teamSessionEnvironment>>; agentId: string }>();
  h.onReservedCreate.push(async (memberId, provider, session, agentId) => {
    if (provider !== "codex" || !session?.wrap) return;
    created.set(memberId, { session, agentId });
    const observation = session.wrap.at(-1);
    expect(observation).toMatch(/\.startup\.[\da-f-]+\.json$/i);
    const paseoTools = memberId === "cx-r" ? [MESSAGE_TOOL] : [];
    await writeFile(observation!, JSON.stringify({ sandbox: "readOnly", networkAccess: false, approvalPolicy: "never", paseoTools }) + "\n");
  });
  const approved = await approveMemberProposal({
    workspaceId: "wks", proposalId, ...selection,
    acknowledgements: { "cx-r": true, "cx-n": true },
  }, h.ctx);
  return { approved, created };
}

describe("TASK-034 2. Generated Codex open-hook attachment, receipts, and non-Codex regression", () => {
  it("attaches the actor-bound wrap and messenger for a team.message grant, omits both without it, and leaves other providers unchanged", async () => {
    const h = await setupGeneratedHarness();
    const { proposalId, selection } = await submitMixedProposal(h);
    const { approved, created } = await approveMixed(h, proposalId, selection);
    expect(approved).toEqual({ status: "approved", memberIds: ["cx-r", "cx-n", "oc-1"] });

    // Pre-commit create-open: only the granted Codex member gets the actor-bound wrap and messenger.
    const granted = created.get("cx-r")!;
    expect(granted).toBeDefined();
    expect(granted.session!.wrap!.slice(4)).toEqual(["readOnly", MESSAGE_TOOL, granted.agentId, expect.stringMatching(/\.startup\.[\da-f-]+\.json$/i)]);
    expect(granted.agentId).not.toBe("cx-r");
    expect(granted.session!.tools.some(tool => tool.name === MESSAGE_TOOL)).toBe(true);
    expect(granted.session!.appendSystemPrompt?.join("\n")).toContain(MESSAGE_TOOL);

    const plain = created.get("cx-n")!;
    expect(plain).toBeDefined();
    expect(plain.session!.wrap!.slice(4)).toEqual(["readOnly", MESSAGE_TOOL, "", expect.stringMatching(/\.startup\.[\da-f-]+\.json$/i)]);
    expect(plain.session!.tools.some(tool => tool.name === MESSAGE_TOOL)).toBe(false);
    expect(plain.session!.appendSystemPrompt?.join("\n") ?? "").not.toContain(MESSAGE_TOOL);

    const live = (memberId: string) => h.f.agents.find(agent => !agent.archivedAt && agent.labels[MEMBER_LABEL] === memberId)!;
    const open = async (memberId: string, provider: string) => {
      const agent = live(memberId);
      return teamSessionEnvironment({
        request: {
          agentId: agent.id, workspaceId: "wks", cwd: h.f.root, provider, purpose: "interactive", reason: "resume",
          title: memberId, background: false, labels: { [TEAM_LABEL]: h.team.id, [MEMBER_LABEL]: memberId },
          metadata: {}, tools: [], mcpServers: {}, env: {},
        },
      }, h.ctx as never);
    };

    // After approval the same gate holds on an interactive reopen.
    const grantOpen = (await open("cx-r", "codex"))!;
    expect(grantOpen.wrap!.slice(4)).toEqual(["readOnly", MESSAGE_TOOL, live("cx-r").id, ""]);
    expect(grantOpen.tools.some(tool => tool.name === MESSAGE_TOOL)).toBe(true);

    const plainOpen = (await open("cx-n", "codex"))!;
    expect(plainOpen.wrap!.slice(4)).toEqual(["readOnly", MESSAGE_TOOL, "", ""]);
    expect(plainOpen.tools.some(tool => tool.name === MESSAGE_TOOL)).toBe(false);
    expect(plainOpen.appendSystemPrompt?.join("\n") ?? "").not.toContain(MESSAGE_TOOL);

    // Non-Codex providers are unchanged: no sandbox wrap, messenger still attached.
    const openCode = (await open("oc-1", "opencode"))!;
    expect(openCode.wrap).toBeUndefined();
    expect(openCode.tools.some(tool => tool.name === MESSAGE_TOOL)).toBe(true);
    expect(openCode.appendSystemPrompt?.join("\n")).toContain(MESSAGE_TOOL);

    // The committed receipt records the verified inventory for both Codex members.
    const hostRoot = join(h.paseoHome, `plugin-data/paseo-agent-swarm/${generatedHash(h.f.projects[0]!.id)}/approvals/${h.team.id}`);
    const key = `${proposalId}.${selection.sequence}`;
    const receipt = JSON.parse(await readFile(join(hostRoot, `${key}.approved.json`), "utf8")) as { codexStartup?: Record<string, { paseoTools?: string[] }> };
    expect(receipt.codexStartup?.["cx-r"]?.paseoTools).toEqual([MESSAGE_TOOL]);
    expect(receipt.codexStartup?.["cx-n"]?.paseoTools).toEqual([]);
    expect(h.f.agents.some(agent => agent.labels[GENERATED_LABEL])).toBe(true);
  });

  it("reopens a promoted Codex member with the adopted Codex wrap and messenger", async () => {
    const h = await setupGeneratedHarness();
    const { proposalId, selection } = await submitMixedProposal(h);
    await approveMixed(h, proposalId, selection);
    const agent = h.f.agents.find(candidate => !candidate.archivedAt && candidate.labels[MEMBER_LABEL] === "cx-r")!;
    const request = { workspaceId: "wks", members: [{ memberId: "cx-r" }] };
    const preview = await previewMemberPromotion(request, h.ctx);
    await confirmMemberPromotion({ ...request, promotionId: preview.promotionId, previewHash: preview.previewHash }, h.ctx);
    const session = await teamSessionEnvironment({ request: {
      agentId: agent.id, workspaceId: "wks", cwd: h.f.root, provider: "codex", purpose: "interactive", reason: "resume",
      title: "cx-r", background: false, labels: agent.labels, metadata: {}, tools: [], mcpServers: {}, env: {},
    } }, h.ctx as never);
    expect(session).toBeDefined();
    expect(session!.wrap!.slice(4)).toEqual(["readOnly", MESSAGE_TOOL, agent.id, ""]);
    expect(session!.tools.some(tool => tool.name === MESSAGE_TOOL)).toBe(true);
  });

  it("keeps an older committed receipt without paseoTools readable and rejects a tampered inventory list", async () => {
    const h = await setupGeneratedHarness();
    const { proposalId, selection } = await submitMixedProposal(h);
    await approveMixed(h, proposalId, selection);
    const store = await generatedStore(h.f.root, h.f.projects[0]!.id, h.team.id, true);
    await expect(generatedEntries(store)).resolves.toHaveLength(1);

    const hostRoot = join(h.paseoHome, `plugin-data/paseo-agent-swarm/${generatedHash(h.f.projects[0]!.id)}/approvals/${h.team.id}`);
    const receiptPath = join(hostRoot, `${proposalId}.${selection.sequence}.approved.json`);
    const receipt = JSON.parse(await readFile(receiptPath, "utf8")) as { codexStartup: Record<string, Record<string, unknown>> };
    for (const entry of Object.values(receipt.codexStartup)) delete entry.paseoTools;
    await writeFile(receiptPath, JSON.stringify(receipt) + "\n");
    // Older committed entries stay readable.
    await expect(generatedEntries(store)).resolves.toHaveLength(1);

    receipt.codexStartup["cx-r"]!.paseoTools = ["danger"];
    await writeFile(receiptPath, JSON.stringify(receipt) + "\n");
    await expect(generatedEntries(store)).rejects.toThrow(/approval file is invalid/i);
  });

  it("refuses a paseo.read grant for generated Codex at approval without creating sessions", async () => {
    expect(() => codexLimits([{ capability: "paseo.read", scope: ["list_providers"] }]))
      .toThrow(/cannot use a paseo\.read grant/i);

    const h = await setupGeneratedHarness();
    const role = { id: "reader", name: "Reader", promptBody: "Read Paseo.", grants: [{ capability: "paseo.read", scope: ["list_providers"] }] };
    const member = { id: "cx-read", roleId: "reader", knowledgeRefs: ["codex/gpt-codex"], launchSnapshot: { provider: "codex", model: "gpt-codex", modeId: "auto" } };
    const submitted = await h.proposeTool.execute({
      title: "paseo.read refusal",
      rationale: "Generated Codex cannot re-read Swarm grants on native Paseo endpoints.",
      recommendedCompositionId: "read",
      recommendationRationale: "Refusal is the decision being pinned.",
      roles: [role],
      compositions: [
        { id: "read", label: "Read", tier: "economy", rationale: "paseo.read member.", members: [member] },
        { id: "read-alt", label: "Read Alt", tier: "balanced", rationale: "Same member, different tier.", members: [member] },
      ],
    }, { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(submitted.isError, submitted.text).toBeUndefined();
    const proposalId = (submitted.structuredContent as { proposalId: string }).proposalId;
    const selection = await h.selectWith(proposalId, "read");
    await expect(approveMemberProposal({
      workspaceId: "wks", proposalId, ...selection,
      acknowledgements: { "cx-read": true },
    }, h.ctx)).rejects.toThrow(/cannot use a paseo\.read grant/i);
    // Refusal happens before any generated session is created.
    expect(h.f.agents.filter(agent => Boolean(agent.labels[GENERATED_LABEL]))).toEqual([]);
  });
});
