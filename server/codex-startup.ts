import type { PluginLaunchWrap } from "@getpaseo/plugin/server";
import { z } from "zod";

export const CodexStartupSchema = z.strictObject({
  sandbox: z.enum(["readOnly", "workspaceWrite"]),
  networkAccess: z.literal(false),
  approvalPolicy: z.literal("never"),
});
export type CodexStartup = z.infer<typeof CodexStartupSchema>;

export function codexSandbox(mode: "read-only" | "workspace-write"): CodexStartup["sandbox"] {
  return mode === "read-only" ? "readOnly" : "workspaceWrite";
}

// Paseo 0.18.2 does not expose the effective App Server policy in runtimeInfo.
// Pass the small wrapper inline so directory and prepared plugin installs use the same launcher.
const verifyCodexLaunch = String.raw`
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
const [expected, observationFile, command, ...args] = process.argv.slice(1);
const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
const policyRequests = new Set();
const verifiedThreads = new Set();
let failed = false;
let recorded = false;

function respondError(id) {
  process.stdout.write(JSON.stringify({
    jsonrpc: "2.0", id, error: { code: -32000, message: "Codex sandbox policy could not be verified." },
  }) + "\n");
}
function parse(line) {
  try { return JSON.parse(line); } catch { return null; }
}
const input = createInterface({ input: process.stdin });
input.on("line", line => {
  const msg = parse(line);
  if (msg?.method === "turn/start" && (failed || !verifiedThreads.has(msg.params?.threadId))) {
    respondError(msg.id);
    return;
  }
  if (["thread/start", "thread/resume", "thread/fork"].includes(msg?.method) && msg.id !== undefined) {
    policyRequests.add(msg.id);
  }
  child.stdin.write(line + "\n");
}).on("close", () => child.stdin.end());
createInterface({ input: child.stdout }).on("line", line => {
  const msg = parse(line);
  if (msg && !msg.method && policyRequests.delete(msg.id) && msg.result) {
    const { sandbox, approvalPolicy } = msg.result;
    const policy = { sandbox: sandbox?.type, networkAccess: sandbox?.networkAccess, approvalPolicy };
    if (failed || !msg.result.thread?.id || policy.sandbox !== expected ||
        policy.networkAccess !== false || policy.approvalPolicy !== "never") {
      failed = true;
      respondError(msg.id);
      return;
    }
    try {
      if (observationFile && !recorded) {
        writeFileSync(observationFile, JSON.stringify(policy) + "\n", { flag: "wx", mode: 0o600 });
        recorded = true;
      }
    } catch {
      failed = true;
      respondError(msg.id);
      return;
    }
    verifiedThreads.add(msg.result.thread.id);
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

export function codexLaunchWrap(expected: CodexStartup["sandbox"], observationFile = ""): PluginLaunchWrap {
  return [process.execPath, "-e", verifyCodexLaunch, "--", expected, observationFile];
}
