import { GENERATED_CODEX_PASEO_TOOLS, type GeneratedCodexTool } from "../shared/swarm-spawn";
import type { PluginLaunchWrap } from "@getpaseo/plugin/server";
import { z } from "zod";
import { TEAM_SEND_MESSAGE_TOOL } from "../shared/team-feed";

export const CodexStartupSchema = z.strictObject({
  sandbox: z.enum(["readOnly", "workspaceWrite"]),
  networkAccess: z.literal(false),
  approvalPolicy: z.literal("never"),
});
export const CodexObservationSchema = CodexStartupSchema.extend({
  paseoTools: z.array(z.enum(GENERATED_CODEX_PASEO_TOOLS)).max(GENERATED_CODEX_PASEO_TOOLS.length).refine(tools => {
    const spawning = tools.includes("swarm_spawn_member");
    return spawning === tools.includes("swarm_terminate_member") && tools.every((tool, i) => i === 0 || tools[i - 1]! < tool);
  }),
});
export type CodexStartup = z.infer<typeof CodexObservationSchema>;

export function codexSandbox(mode: "read-only" | "workspace-write"): CodexStartup["sandbox"] {
  return mode === "read-only" ? "readOnly" : "workspaceWrite";
}

// Paseo 0.18.2 does not expose the effective App Server policy in runtimeInfo.
// The wrapper also sets exact MCP approvals after Paseo injects its reserved server.
// Keeping it inline supports both directory and prepared installs.
const verifyCodexLaunch = String.raw`
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { writeFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
const [expected, toolList, senderId, observationFile, command, ...args] = process.argv.slice(1);
const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
const policyRequests = new Set();
const inventoryRequests = new Map();
const verifiedThreads = new Set();
const expectedTools = senderId ? toolList.split(",") : [];
const inventoryError = "Codex Paseo tool inventory could not be verified.";
let failed = false;
let recorded = false;

function respondError(id, message = "Codex sandbox policy could not be verified.") {
  process.stdout.write(JSON.stringify({
    jsonrpc: "2.0", id, error: { code: -32000, message },
  }) + "\n");
}
function parse(line) {
  try { return JSON.parse(line); } catch { return null; }
}
function isPaseoTransport(server) {
  try {
    const url = new URL(server?.url);
    return url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) &&
      url.pathname === "/mcp/agents" && url.searchParams.getAll("callerAgentId").length === 1 &&
      url.searchParams.get("callerAgentId") === senderId &&
      !url.username && !url.password && !server.command;
  } catch { return false; }
}
function restrictPaseoTools(params) {
  const config = params.config ?? {};
  const dotted = "mcp_servers.paseo";
  const table = config.mcp_servers;
  const server = table?.paseo ?? config[dotted];
  if (senderId && !isPaseoTransport(server)) return false;
  if (!server) return true;
  for (const key of Object.keys(config)) {
    if (key === dotted || key.startsWith(dotted + ".")) delete config[key];
  }
  const restricted = senderId ? {
    url: server.url,
    http_headers: server.http_headers,
    enabled_tools: expectedTools,
    default_tools_approval_mode: "prompt",
    tools: Object.fromEntries(expectedTools.map(tool => [tool, { approval_mode: "approve" }])),
  } : { ...server, enabled: false };
  if (table) config.mcp_servers = { ...table, paseo: restricted };
  else config[dotted] = restricted;
  params.config = config;
  return true;
}
function observedPaseoTools(result) {
  if (!Array.isArray(result?.data) || result.nextCursor != null) return;
  if (result.data.some(server => typeof server?.name !== "string")) return;
  const servers = result.data.filter(server => server?.name === "paseo");
  if (servers.length === 0) return [];
  const { tools, toolsError } = servers[0];
  if (servers.length !== 1 || toolsError != null || !tools || typeof tools !== "object" || Array.isArray(tools)) return;
  return Object.keys(tools).sort();
}
function verifyInventory(requestId, result) {
  const { msg, line, policy, threadId, timer, timedOut } = inventoryRequests.get(requestId);
  inventoryRequests.delete(requestId);
  clearTimeout(timer);
  if (timedOut) return;
  const paseoTools = observedPaseoTools(result);
  if (failed || !paseoTools || JSON.stringify(paseoTools) !== JSON.stringify(expectedTools)) {
    failed = true;
    respondError(msg.id, inventoryError);
    return;
  }
  try {
    if (observationFile && !recorded) {
      writeFileSync(observationFile, JSON.stringify({ ...policy, paseoTools }) + "\n", { flag: "wx", mode: 0o600 });
      recorded = true;
    }
  } catch {
    failed = true;
    respondError(msg.id, inventoryError);
    return;
  }
  verifiedThreads.add(threadId);
  process.stdout.write(line + "\n");
}
const input = createInterface({ input: process.stdin });
input.on("line", line => {
  const msg = parse(line);
  if (msg?.method === "turn/start" && (failed || !verifiedThreads.has(msg.params?.threadId))) {
    respondError(msg.id);
    return;
  }
  const opening = ["thread/start", "thread/resume", "thread/fork"].includes(msg?.method) && msg.id !== undefined;
  if (opening || (msg?.method === "turn/start" && msg.params?.config)) {
    msg.params ??= {};
    if (failed || !restrictPaseoTools(msg.params)) {
      failed = true;
      respondError(msg.id, "Codex Swarm tool policy could not be configured.");
      return;
    }
    line = JSON.stringify(msg);
  }
  if (opening) {
    if (msg.method === "thread/resume") verifiedThreads.delete(msg.params.threadId);
    policyRequests.add(msg.id);
  }
  child.stdin.write(line + "\n");
}).on("close", () => child.stdin.end());
createInterface({ input: child.stdout }).on("line", line => {
  const msg = parse(line);
  if (msg && !msg.method && inventoryRequests.has(msg.id)) {
    verifyInventory(msg.id, msg.error ? undefined : msg.result);
    return;
  }
  if (msg && !msg.method && policyRequests.delete(msg.id) && msg.result) {
    const { sandbox, approvalPolicy } = msg.result;
    const threadId = msg.result.thread?.id;
    const policy = { sandbox: sandbox?.type, networkAccess: sandbox?.networkAccess, approvalPolicy };
    if (failed || typeof threadId !== "string" || !threadId || policy.sandbox !== expected ||
        policy.networkAccess !== false || policy.approvalPolicy !== "never") {
      failed = true;
      respondError(msg.id);
      return;
    }
    verifiedThreads.delete(threadId);
    const id = "swarm-inventory-" + randomUUID();
    // Delay the original reply until the native thread reports its effective inventory.
    const timer = setTimeout(() => {
      inventoryRequests.get(id).timedOut = true;
      failed = true;
      respondError(msg.id, inventoryError);
    }, 8000);
    inventoryRequests.set(id, { msg, line, policy, threadId, timer });
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0", id, method: "mcpServerStatus/list",
      params: { threadId, serverName: "paseo", detail: "toolsAndAuthOnly" },
    }) + "\n");
    return;
  }
  process.stdout.write(line + "\n");
});
child.stdin.on("error", () => {});
child.on("error", () => process.exit(1));
child.on("close", code => {
  input.close();
  process.stdin.pause();
  process.stdout.write("", () => process.exit(code ?? 1));
});
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => child.kill(signal));
`;

export function codexLaunchWrap(
  expected: CodexStartup["sandbox"], observationFile = "", messagingAgentId = "", tools: readonly GeneratedCodexTool[] = [TEAM_SEND_MESSAGE_TOOL],
): PluginLaunchWrap {
  return [process.execPath, "-e", verifyCodexLaunch, "--", expected, tools.join(","), messagingAgentId, observationFile];
}
