import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import { codexLaunchWrap } from "../server/codex-startup";
import {
  GENERATED_LABEL,
  generatedEntries,
  generatedHash,
  generatedPromptFile,
  generatedStore,
  type GeneratedIntent,
} from "../server/generated-layer";
import { applyGeneratedIntent, generatedMemberProfile, requireAcknowledgements } from "../server/generated-members";
import { codexLimits, generatedHarnessVersion } from "../server/generated-providers";
import { applyResearch, researchContext, withProjectWriteLock } from "../server/research-team";
import { generatedLimit } from "../shared/generated-profiles";
import { MemberSelectionSchema } from "../shared/generated-receipt";
import { teamSessionEnvironment } from "../server/team-environment";
import { en, ja, ko, zh } from "../shared/messages";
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

function catalog032() {
  return {
    entries: [
      { provider: "test", enabled: true, status: "ready", modes: [{ id: "auto" }], models: [{ id: "m", label: "M", isSelectable: true }] },
      { provider: "other", enabled: true, status: "ready", modes: [{ id: "auto" }], models: [{ id: "m", label: "Other M", isSelectable: true }] },
      { provider: "claude", enabled: true, status: "ready", modes: [{ id: "default" }], models: [{ id: "sonnet", label: "Sonnet", isSelectable: true }] },
      { provider: "opencode", enabled: true, status: "ready", modes: [{ id: "build" }], models: [{ id: "deepseek-free", label: "OC Free", isSelectable: true }] },
      { provider: "pi", enabled: true, status: "ready", modes: [{ id: "default" }], models: [{ id: "deepseek-flash", label: "Pi Flash", isSelectable: true }] },
      { provider: "codex", enabled: true, status: "ready", modes: [{ id: "auto" }, { id: "auto-review" }], models: [{ id: "gpt-codex", label: "GPT Codex", isSelectable: true }] },
      { provider: "antigravity", enabled: true, status: "ready", modes: [{ id: "default" }, { id: "plan" }], models: [{ id: "agy-model", label: "Agy", isSelectable: true }] },
      { provider: "antigravity-cli", enabled: true, status: "ready", modes: [{ id: "default" }, { id: "plan" }], models: [{ id: "agy-cli-model", label: "Agy CLI", isSelectable: true }] },
    ],
  };
}

async function setupHarness(opts: {
  diagnostic?: (provider: string) => Promise<{ diagnostic: string }>;
} = {}) {
  const f = await createServerFixture();
  cleanups.push(f.cleanup);
  const paseoHome = await realpath(await mkdtemp(join(tmpdir(), "paseo-home-032-")));
  cleanups.push(() => rm(paseoHome, { recursive: true, force: true }));
  process.env.PASEO_HOME = paseoHome;
  f.setProvidersSnapshot(catalog032());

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
    "  - modelId: sonnet",
    "    vendor: Anthropic",
    "    routes: [{ provider: claude, model: sonnet }]",
    "    strengths: [coding]",
    "    weaknesses: []",
    "    costTier: { value: 3, basis: inferred }",
    "    speedTier: { value: 4, basis: inferred }",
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
    "  - modelId: deepseek-flash",
    "    vendor: DeepSeek",
    "    routes: [{ provider: pi, model: deepseek-flash }]",
    "    strengths: [coding]",
    "    weaknesses: []",
    "    costTier: { value: 2, basis: inferred }",
    "    speedTier: { value: 5, basis: inferred }",
    "    sources: []",
    `    verifiedAt: ${today}`,
    "  - modelId: gpt-codex",
    "    vendor: OpenAI",
    "    routes: [{ provider: codex, model: gpt-codex }]",
    "    strengths: [coding]",
    "    weaknesses: []",
    "    costTier: { value: 4, basis: inferred }",
    "    speedTier: { value: 3, basis: inferred }",
    "    sources: []",
    `    verifiedAt: ${today}`,
    "  - modelId: agy-model",
    "    vendor: Google",
    "    routes: [{ provider: antigravity, model: agy-model }, { provider: antigravity-cli, model: agy-cli-model }]",
    "    strengths: [coding]",
    "    weaknesses: []",
    "    costTier: { value: 3, basis: inferred }",
    "    speedTier: { value: 4, basis: inferred }",
    "    sources: []",
    `    verifiedAt: ${today}`,
    "",
  ].join("\n"));

  const reloadCalls: Array<{ agentId: string; memberId: string | undefined; provider: string | undefined }> = [];
  const commandCalls: Array<{ agentId: string; memberId: string | undefined; provider: string | undefined }> = [];
  let runtimeInfoByMember: ((memberId: string | undefined, provider: string) => Record<string, unknown> | undefined) | undefined;
  let createError: ((memberId: string | undefined, provider: string) => Error | null) | undefined;
  let commandBehavior: ((memberId: string | undefined, provider: string) => { commands: unknown[]; error: string | null }) | undefined;
  const onReservedCreate: Array<(memberId: string, provider: string, session: Awaited<ReturnType<typeof teamSessionEnvironment>>, agentId: string) => Promise<void>> = [];

  const baseAgentRef = f.ctx.paseo.agents.ref;
  const baseWorkspaceRef = f.ctx.paseo.workspaces.ref;
  const ctx = {
    ...f.ctx,
    paseo: {
      ...f.ctx.paseo,
      providers: {
        ...f.ctx.paseo.providers,
        diagnostic: opts.diagnostic ?? (async (provider: string) => {
          if (provider === "opencode") return { diagnostic: "  Version: opencode v2.4.4\n" };
          if (provider === "pi") return { diagnostic: "  Version: 1.8.0\n" };
          if (provider === "codex") return { diagnostic: "  Version: codex-cli 0.173.0\n" };
          if (provider === "antigravity" || provider === "antigravity-cli") return { diagnostic: "  Version: agy 1.5.1\n" };
          return { diagnostic: "" };
        }),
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
                const err = createError?.(memberId, provider);
                if (err) throw err;
                const handle = await base.agents.create(input);
                const createdSession = await teamSessionEnvironment({
                  request: {
                    agentId: handle.id,
                    workspaceId: wsId,
                    cwd: f.root,
                    provider,
                    purpose: "interactive",
                    reason: "create",
                    title: memberId ?? handle.id,
                    background: false,
                    labels: (input.labels as Record<string, string>) ?? {},
                    metadata: {},
                    tools: [],
                    mcpServers: {},
                    env: {},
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
              const memberId = res.agent.labels[MEMBER_LABEL];
              const provider = res.agent.provider.split("/")[0] ?? "";
              const info = runtimeInfoByMember
                ? runtimeInfoByMember(memberId, provider)
                : provider === "codex" ? { provider: "codex" }
                : provider === "antigravity" || provider === "antigravity-cli" ? { sessionId: `acp-${id}` }
                : undefined;
              return info ? { ...res, agent: { ...res.agent, runtimeInfo: info } } : res;
            },
            reload: async () => {
              const agent = f.agents.find(a => a.id === id);
              reloadCalls.push({ agentId: id, memberId: agent?.labels[MEMBER_LABEL], provider: agent?.provider.split("/")[0] });
              return null;
            },
            commands: async () => {
              const agent = f.agents.find(a => a.id === id);
              const memberId = agent?.labels[MEMBER_LABEL];
              const provider = agent?.provider.split("/")[0] ?? "";
              commandCalls.push({ agentId: id, memberId, provider });
              return commandBehavior ? commandBehavior(memberId, provider) : { commands: [], error: null };
            },
          };
        },
      },
    },
  } as unknown as typeof f.ctx;

  const team = teamFixture();
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, ctx);
  const lead = f.agents.find(a => a.labels[MEMBER_LABEL] === "lead")!;

  type RoleDef = { id: string; name: string; promptBody: string; grants: Array<{ capability: "files.read" | "files.write" | "web.search" | "team.message"; scope?: string[] }> };
  type MemberDef = { id: string; roleId: string; launchSnapshot: { provider: string; model: string; modeId?: string } };
  async function applySpec(
    roles: RoleDef[],
    members: MemberDef[],
    compositionId: string,
    acks: { acknowledgements?: Record<string, boolean>; piAcknowledgements?: Record<string, boolean> } = {},
  ) {
    const proposalId = randomUUID();
    const sequence = 1;
    const selection = MemberSelectionSchema.parse({
      proposalId,
      sequence,
      compositionId,
      overrides: {},
      createdAt: new Date().toISOString(),
    });
    await withProjectWriteLock(f.root, async () => {
      const store = (await generatedStore(f.root, f.projects[0]!.id, team.id, true))!;
      const versions = new Map<string, Promise<string>>();
      const profiles = await Promise.all(members.map(member => {
        const grants = roles.find(r => r.id === member.roleId)!.grants;
        return generatedMemberProfile(ctx.paseo, { id: member.id, name: member.id, roleId: member.roleId }, member.launchSnapshot, grants, versions);
      }));
      requireAcknowledgements(
        profiles.map(m => ({ id: m.id, provider: m.launchSnapshot.provider })),
        (acks.acknowledgements ?? {}) as Record<string, true>,
        (acks.piAcknowledgements ?? {}) as Record<string, true>,
      );
      const key = `${proposalId}.${sequence}`;
      const prompts = new Map(roles.map(role => [role.id, role.promptBody]));
      const intent: GeneratedIntent = {
        policyRevision: 1,
        projectId: f.projects[0]!.id,
        workspaceId: "wks",
        teamId: team.id,
        orchestratorMemberId: team.orchestratorMemberId,
        proposalId,
        tier: "economy",
        approvedAt: new Date().toISOString(),
        selectionHash: generatedHash(selection),
        selection,
        roles: roles.map(role => ({
          id: role.id,
          name: role.name,
          promptFiles: [generatedPromptFile(store, role.id, key)],
          promptHash: generatedHash(role.promptBody),
          grants: role.grants,
        })),
        members: profiles,
      };
      const context = await researchContext({ workspaceId: "wks" }, ctx.paseo);
      const history = await generatedEntries(store);
      return applyGeneratedIntent(context, ctx.paseo, store, intent, prompts, history);
    });
    return { proposalId, sequence };
  }

  return {
    f, paseoHome, team, lead, ctx, reloadCalls, commandCalls, onReservedCreate,
    setRuntimeInfo(fn: typeof runtimeInfoByMember) { runtimeInfoByMember = fn; },
    setCreateError(fn: typeof createError) { createError = fn; },
    setCommandBehavior(fn: typeof commandBehavior) { commandBehavior = fn; },
    applySpec,
  };
}

describe("TASK-032 1. Codex sandboxed-acknowledged options, refusal on scoped fetch, runtimeInfo gate, and dormant messenger", () => {
  it("builds read-only / workspace-write Codex sandbox options with approval never, network off, web_search gated, and multi_agent_v2 false", () => {
    expect(codexLimits([])).toEqual({
      sandbox_mode: "read-only",
      sandbox_workspace_write: { writable_roots: [], network_access: false, exclude_slash_tmp: true, exclude_tmpdir_env_var: true },
      approval_policy: "never",
      web_search: "disabled",
      features: { multi_agent_v2: false },
    });
    expect(codexLimits([{ capability: "files.write", scope: ["src/**"] }, { capability: "web.search" }])).toEqual({
      sandbox_mode: "workspace-write",
      sandbox_workspace_write: { writable_roots: [], network_access: false, exclude_slash_tmp: true, exclude_tmpdir_env_var: true },
      approval_policy: "never",
      web_search: "live",
      features: { multi_agent_v2: false },
    });
    expect(codexLimits([{ capability: "shell" }, { capability: "web.fetch" }]).sandbox_mode).toBe("read-only");
    expect(() => codexLimits([{ capability: "web.fetch", scope: ["docs.anthropic.com"] }])).toThrow(/host-scoped web\.fetch/i);
  });

  const codexRoles = [
    { id: "reader", name: "Reader", promptBody: "Read.", grants: [{ capability: "files.read" as const, scope: ["src/**"] }, { capability: "team.message" as const, scope: ["lead"] }] },
    { id: "writer", name: "Writer", promptBody: "Write.", grants: [{ capability: "files.write" as const, scope: ["src/**"] }, { capability: "web.search" as const }] },
  ];
  const codexMembers = (modeOverride?: string) => [
    { id: "cx-r", roleId: "reader", launchSnapshot: { provider: "codex", model: "gpt-codex", ...(modeOverride ? { modeId: modeOverride } : {}) } },
    { id: "cx-w", roleId: "writer", launchSnapshot: { provider: "codex", model: "gpt-codex", modeId: "auto" } },
  ];

  function attachCodexStartupProbe(h: Awaited<ReturnType<typeof setupHarness>>, mode: "missing" | "mismatch" | "valid") {
    let cxPreCommitSession: Awaited<ReturnType<typeof teamSessionEnvironment>> | undefined;
    h.setRuntimeInfo((_m, provider) => provider === "codex" ? { provider: "codex" } : undefined);
    h.onReservedCreate.push(async (memberId, provider, session, agentId) => {
      if (provider !== "codex") return;
      const obsFile = session?.wrap?.at(-1);
      expect(obsFile).toMatch(/\.startup\.[\da-f-]+\.json$/i);
      const expectedSandbox = memberId === "cx-w" ? "workspaceWrite" : "readOnly";
      const paseoTools = memberId === "cx-r" ? ["team_send_message"] : [];
      if (mode === "mismatch" && obsFile) {
        await writeFile(obsFile, JSON.stringify({ sandbox: "workspaceWrite", networkAccess: false, approvalPolicy: "never", paseoTools }) + "\n");
      } else if (mode === "valid" && obsFile) {
        await writeFile(obsFile, JSON.stringify({ sandbox: expectedSandbox, networkAccess: false, approvalPolicy: "never", paseoTools }) + "\n");
      }
      if (memberId !== "cx-r") return;
      cxPreCommitSession = session;
      const sendTool = session?.tools.find(t => t.name === "team_send_message");
      expect(sendTool).toBeDefined();
      const blocked = await sendTool!.execute({
        toMemberId: "lead",
        threadId: "cx-pre",
        summary: "Blocked pre-commit Codex call",
        body: "Should fail before approval receipt commits.",
      }, { agent: { id: agentId, workspaceId: "wks" } } as never);
      expect(blocked.isError).toBe(true);
      expect(blocked.text).toMatch(/active approval/i);
      expect(h.f.sends).toEqual([]);
    });
    return () => cxPreCommitSession;
  }

  it("refuses missing, partial, or Pi acknowledgements before writes, rejects invalid Codex mode and CLI < 0.173.0", async () => {
    const h = await setupHarness();
    const hostRoot = join(h.paseoHome, `plugin-data/paseo-agent-swarm/${generatedHash(h.f.projects[0]!.id)}/approvals/${h.team.id}`);

    // Missing or partial Codex acknowledgements fail BEFORE writes; piAcknowledgements cannot acknowledge Codex.
    await expect(h.applySpec(codexRoles, codexMembers(), "codex-eco"))
      .rejects.toThrow(/Acknowledge the Codex sandbox limits for member cx-r/i);
    await expect(h.applySpec(codexRoles, codexMembers(), "codex-eco", { acknowledgements: { "cx-r": true } }))
      .rejects.toThrow(/Acknowledge the Codex sandbox limits for member cx-w/i);
    await expect(h.applySpec(codexRoles, codexMembers(), "codex-eco", { piAcknowledgements: { "cx-r": true } }))
      .rejects.toThrow(/Pi acknowledgements must refer to Pi members/i);
    expect(await readdir(hostRoot).catch(() => [])).toEqual([]);

    // Non-"auto" mode and Codex < 0.173.0 refused.
    await expect(h.applySpec(codexRoles, codexMembers("auto-review"), "codex-eco", {
      acknowledgements: { "cx-r": true, "cx-w": true },
    })).rejects.toThrow(/Codex members cannot use the selected mode/i);
    await expect(generatedHarnessVersion({
      ...h.ctx.paseo, providers: { ...h.ctx.paseo.providers, diagnostic: async () => ({ diagnostic: "  Version: codex-cli 0.172.9\n" }) },
    } as never, "codex")).rejects.toThrow(/Codex 0\.x installation \(0\.173\.0 or later\)/i);
  });

  it("refuses missing runtimeInfo.provider and rolls back generated Codex members even when commands() passes", async () => {
    const h = await setupHarness();
    h.setRuntimeInfo(() => undefined);
    await expect(h.applySpec(codexRoles, codexMembers(), "codex-eco", {
      acknowledgements: { "cx-r": true, "cx-w": true },
    })).rejects.toThrow(/Generated member cx-r: Codex did not initialize\./);
    expect(h.f.agents.filter(a => Boolean(a.labels[GENERATED_LABEL])).every(a => Boolean(a.archivedAt))).toBe(true);
  });

  it.each(["missing", "mismatch"] as const)(
    "rolls back generated Codex members on %s wrap observation file while gating dormant pre-commit messenger",
    async mode => {
      const h = await setupHarness();
      attachCodexStartupProbe(h, mode);
      await expect(h.applySpec(codexRoles, codexMembers(), "codex-eco", {
        acknowledgements: { "cx-r": true, "cx-w": true },
      })).rejects.toThrow(/Generated member cx-r: Codex sandbox policy could not be verified\./);
      expect(h.f.agents.filter(a => Boolean(a.labels[GENERATED_LABEL])).every(a => Boolean(a.archivedAt))).toBe(true);
    },
  );

  it("approves valid Codex composition, skips reload, activates dormant create-open messenger, and blocks tampered receipts", async () => {
    const h = await setupHarness();
    const hostRoot = join(h.paseoHome, `plugin-data/paseo-agent-swarm/${generatedHash(h.f.projects[0]!.id)}/approvals/${h.team.id}`);
    const getPreCommitSession = attachCodexStartupProbe(h, "valid");

    h.commandCalls.length = 0;
    h.reloadCalls.length = 0;
    const { proposalId, sequence } = await h.applySpec(codexRoles, codexMembers(), "codex-eco", {
      acknowledgements: { "cx-r": true, "cx-w": true },
    });
    // Codex runs pre-commit commands() once each and skips zero-message reload()!
    expect(h.commandCalls.map(c => c.memberId)).toEqual(["cx-r", "cx-w"]);
    expect(h.reloadCalls).toEqual([]);

    // Same dormant pre-commit tool works post-commit without calling reload!
    const cxAgent = h.f.agents.find(a => !a.archivedAt && a.labels[MEMBER_LABEL] === "cx-r")!;
    const okSend = await getPreCommitSession()!.tools.find(t => t.name === "team_send_message")!.execute({
      toMemberId: "lead",
      threadId: "cx-post",
      summary: "Codex works after commit without reload",
      body: "Hello from sandboxed Codex!",
    }, { agent: { id: cxAgent.id, workspaceId: "wks" } } as never);
    expect(okSend.isError).toBeUndefined();
    expect(h.f.sends.some(s => s.agentId === h.lead.id && s.text.includes("Hello from sandboxed Codex!"))).toBe(true);

    // Receipt persists sandboxed-acknowledged profile, version, acknowledged: true, and read-only / workspace-write options; Phase-2 guard blocks tampered unacknowledged receipt.
    const store = await generatedStore(h.f.root, h.f.projects[0]!.id, h.team.id, true);
    const entries = await generatedEntries(store);
    const cxReader = entries[0]?.intent.members.find(m => m.id === "cx-r");
    const cxWriter = entries[0]?.intent.members.find(m => m.id === "cx-w");
    expect(cxReader?.profile).toEqual({ provider: "codex", policy: "sandboxed-acknowledged", version: "0.173.0", acknowledged: true });
    expect(cxReader?.options).toMatchObject({ sandbox_mode: "read-only", web_search: "disabled", approval_policy: "never", features: { multi_agent_v2: false } });
    expect(cxWriter?.options).toMatchObject({ sandbox_mode: "workspace-write", web_search: "live", approval_policy: "never", features: { multi_agent_v2: false } });

    const key = `${proposalId}.${sequence}`;
    const approvedReceipt = JSON.parse(await readFile(join(hostRoot, `${key}.approved.json`), "utf8")) as { codexStartup?: unknown };
    expect(approvedReceipt.codexStartup).toEqual({
      "cx-r": { sandbox: "readOnly", networkAccess: false, approvalPolicy: "never", paseoTools: ["team_send_message"] },
      "cx-w": { sandbox: "workspaceWrite", networkAccess: false, approvalPolicy: "never", paseoTools: [] },
    });

    const receiptPath = join(hostRoot, `${key}.json`);
    const rawIntent = JSON.parse(await readFile(receiptPath, "utf8")) as { members: Array<Record<string, unknown>> };
    const tampered = {
      ...rawIntent,
      members: rawIntent.members.map(m => m.id === "cx-r" ? { ...m, profile: { provider: "codex", policy: "sandboxed-acknowledged", version: "0.173.0" } } : m),
    };
    await writeFile(receiptPath, JSON.stringify(tampered) + "\n");
    await expect(generatedEntries(store)).rejects.toThrow(/approval file is invalid/i);
  });

  it("verifies codexLaunchWrap over real stdio App Server replies and blocks mismatched sandbox/network policies", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "paseo-codex-wrap-")));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    async function runFakeServer(mode: "match" | "mismatch", obsPath: string) {
      const serverCode = `
        const { createInterface } = require("node:readline");
        createInterface({ input: process.stdin }).on("line", line => {
          const msg = JSON.parse(line);
          if (msg.method === "thread/start") {
            const sandbox = ${JSON.stringify(mode)} === "match"
              ? { type: "readOnly", networkAccess: false }
              : { type: "workspaceWrite", networkAccess: false };
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_1" }, sandbox, approvalPolicy: "never" } }) + "\\n");
          } else if (msg.method === "mcpServerStatus/list") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { data: [], nextCursor: null } }) + "\\n");
          } else if (msg.method === "turn/start") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { started: true } }) + "\\n");
          }
        });
      `;
      const wrap = codexLaunchWrap("readOnly", obsPath);
      const child = spawn(wrap[0], [...wrap.slice(1), process.execPath, "-e", serverCode], { stdio: ["pipe", "pipe", "pipe"] });
      const replies: Array<{ id: number; result?: unknown; error?: { code: number; message: string } }> = [];
      let notify: (() => void) | undefined;
      createInterface({ input: child.stdout }).on("line", line => {
        replies.push(JSON.parse(line));
        notify?.();
      });
      const waitCount = (n: number) => new Promise<void>(resolveCount => {
        if (replies.length >= n) return resolveCount();
        notify = () => { if (replies.length >= n) { notify = undefined; resolveCount(); } };
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "thread/start" }) + "\n");
      await waitCount(1);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "turn/start", params: { threadId: "thr_1" } }) + "\n");
      await waitCount(2);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "turn/start", params: { threadId: "thr_unverified" } }) + "\n");
      await waitCount(3);
      child.stdin.end();
      await new Promise<void>(resolveExit => child.on("close", () => resolveExit()));
      return replies;
    }

    const matchObs = join(dir, "match.json");
    const badObs = join(dir, "mismatch.json");
    const [matchReplies, badReplies] = await Promise.all([
      runFakeServer("match", matchObs),
      runFakeServer("mismatch", badObs),
    ]);
    expect(matchReplies[0]?.result).toMatchObject({ thread: { id: "thr_1" } });
    expect(matchReplies[1]?.result).toEqual({ started: true });
    expect(matchReplies[2]?.error).toMatchObject({ code: -32000, message: expect.stringMatching(/policy could not be verified/i) });
    expect(JSON.parse(await readFile(matchObs, "utf8"))).toEqual({
      sandbox: "readOnly", networkAccess: false, approvalPolicy: "never", paseoTools: [],
    });

    expect(badReplies[0]?.error).toMatchObject({ code: -32000, message: expect.stringMatching(/policy could not be verified/i) });
    expect(badReplies[1]?.error).toMatchObject({ code: -32000, message: expect.stringMatching(/policy could not be verified/i) });
    await expect(readFile(badObs, "utf8")).rejects.toThrow();
  });
});

describe("TASK-032 2. agy unrestricted-acknowledged flow, ACP sessionId gate, reload attachment, and regression", () => {
  const agyRoles = [
    { id: "worker", name: "Worker", promptBody: "Work.", grants: [{ capability: "files.read" as const, scope: ["src/**"] }, { capability: "team.message" as const, scope: ["lead"] }] },
  ];
  const agyMembers = (modeOverride?: string) => [
    { id: "ag-1", roleId: "worker", launchSnapshot: { provider: "antigravity", model: "agy-model", ...(modeOverride ? { modeId: modeOverride } : {}) } },
    { id: "ag-2", roleId: "worker", launchSnapshot: { provider: "antigravity-cli", model: "agy-cli-model" } },
  ];
  const allProviderMembers = [
    { id: "m-claude", roleId: "worker", launchSnapshot: { provider: "claude", model: "sonnet" } },
    { id: "m-oc", roleId: "worker", launchSnapshot: { provider: "opencode", model: "deepseek-free" } },
    { id: "m-pi", roleId: "worker", launchSnapshot: { provider: "pi", model: "deepseek-flash" } },
    { id: "m-codex", roleId: "worker", launchSnapshot: { provider: "codex", model: "gpt-codex" } },
    { id: "m-agy", roleId: "worker", launchSnapshot: { provider: "antigravity-cli", model: "agy-cli-model" } },
  ];

  it("reports multi-provider limits, requires per-member agy acknowledgement before writes, and rejects non-default modes and agy < 1.5.1", async () => {
    const h = await setupHarness();

    expect(["antigravity", "antigravity-cli", "claude", "opencode", "pi", "codex"].map(p => generatedLimit(p)))
      .toEqual(["agy", "agy", "claude", "opencode", "pi", "codex"]);

    const hostRoot = join(h.paseoHome, `plugin-data/paseo-agent-swarm/${generatedHash(h.f.projects[0]!.id)}/approvals/${h.team.id}`);
    await expect(h.applySpec(agyRoles, agyMembers(), "agy-pair"))
      .rejects.toThrow(/Acknowledge unrestricted agy access for member ag-1/i);
    await expect(h.applySpec(agyRoles, agyMembers(), "agy-pair", {
      piAcknowledgements: { "ag-1": true, "ag-2": true },
    })).rejects.toThrow(/Pi acknowledgements must refer to Pi members/i);
    expect(await readdir(hostRoot).catch(() => [])).toEqual([]);

    // Non-default agy mode & agy < 1.5.1 refused.
    await expect(h.applySpec(agyRoles, agyMembers("plan"), "agy-pair", {
      acknowledgements: { "ag-1": true, "ag-2": true },
    })).rejects.toThrow(/agy members cannot use the selected mode/i);
    await expect(generatedHarnessVersion({
      ...h.ctx.paseo, providers: { ...h.ctx.paseo.providers, diagnostic: async () => ({ diagnostic: "  Version: agy 1.5.0\n" }) },
    } as never, "antigravity-cli")).rejects.toThrow(/Antigravity 1\.x installation \(1\.5\.1 or later\)/i);
  });

  it("fails idle check and rolls back generated agy members when ACP sessionId is missing", async () => {
    const h = await setupHarness();
    h.setRuntimeInfo(() => ({}));
    await expect(h.applySpec(agyRoles, agyMembers(), "agy-pair", {
      acknowledgements: { "ag-1": true, "ag-2": true },
    })).rejects.toThrow(/Generated member ag-1: agy did not initialize\./);
    expect(h.f.agents.filter(a => Boolean(a.labels[GENERATED_LABEL])).every(a => Boolean(a.archivedAt))).toBe(true);
  });

  it("approves 5-provider composition, verifies reload/command/tool mix, and blocks unacknowledged tampered receipts", async () => {
    const h = await setupHarness();
    const hostRoot = join(h.paseoHome, `plugin-data/paseo-agent-swarm/${generatedHash(h.f.projects[0]!.id)}/approvals/${h.team.id}`);

    // Approve full 5-provider composition ("all-providers") verifying per-provider preflight/reload/tool-attachment mix!
    h.setRuntimeInfo((_m, provider) =>
      provider === "codex" ? { provider: "codex" }
      : provider === "antigravity" || provider === "antigravity-cli" ? { sessionId: "acp-live-1" }
      : undefined,
    );
    const createdPreSessions = new Map<string, Awaited<ReturnType<typeof teamSessionEnvironment>>>();
    h.onReservedCreate.push(async (memberId, provider, session) => {
      createdPreSessions.set(memberId, session);
      if (provider === "codex" && session?.wrap?.at(-1)) {
        await writeFile(session.wrap.at(-1)!, JSON.stringify({ sandbox: "readOnly", networkAccess: false, approvalPolicy: "never", paseoTools: ["team_send_message"] }) + "\n");
      }
    });

    h.commandCalls.length = 0;
    h.reloadCalls.length = 0;
    const { proposalId, sequence } = await h.applySpec(agyRoles, allProviderMembers, "all-providers", {
      acknowledgements: { "m-pi": true, "m-codex": true, "m-agy": true },
    });

    // Pre-commit create hook: Pi & Codex got dormant session; Claude/OpenCode/agy got undefined and reopen via reload!
    expect(createdPreSessions.get("m-pi")).toBeDefined();
    expect(createdPreSessions.get("m-codex")).toBeDefined();
    expect(createdPreSessions.get("m-claude")).toBeUndefined();
    expect(createdPreSessions.get("m-oc")).toBeUndefined();
    expect(createdPreSessions.get("m-agy")).toBeUndefined();

    // Reload runs for claude, opencode, agy (NOT pi or codex). Commands skips Pi, runs pre+post for claude/opencode/agy, pre-only for codex.
    expect(h.reloadCalls.map(c => c.memberId).sort()).toEqual(["m-agy", "m-claude", "m-oc"]);
    expect(h.commandCalls.map(c => c.memberId).filter(id => id === "m-pi")).toEqual([]);
    expect(h.commandCalls.map(c => c.memberId).filter(id => id === "m-codex")).toEqual(["m-codex"]);
    expect(h.commandCalls.map(c => c.memberId).filter(id => id === "m-agy")).toEqual(["m-agy", "m-agy"]);

    const store = await generatedStore(h.f.root, h.f.projects[0]!.id, h.team.id, true);
    const approvedEntry = (await generatedEntries(store)).find(entry => entry.status === "approved");
    const agyMember = approvedEntry?.intent.members.find(m => m.id === "m-agy");
    expect(agyMember?.profile).toEqual({ provider: "antigravity-cli", policy: "unrestricted", version: "1.5.1", acknowledged: true });
    expect(agyMember?.launchSnapshot.modeId).toBe("default");
    expect(agyMember?.options).toEqual({});

    // Structural Phase-2 guard: removing acknowledged: true from agy receipt fails validation closed.
    const key = `${proposalId}.${sequence}`;
    const receiptPath = join(hostRoot, `${key}.json`);
    const rawIntent = JSON.parse(await readFile(receiptPath, "utf8")) as { members: Array<Record<string, unknown>> };
    const tampered = {
      ...rawIntent,
      members: rawIntent.members.map(m => m.id === "m-agy" ? { ...m, profile: { provider: "antigravity-cli", policy: "unrestricted", version: "1.5.1" } } : m),
    };
    await writeFile(receiptPath, JSON.stringify(tampered) + "\n");
    await expect(generatedEntries(store)).rejects.toThrow(/approval file is invalid/i);
  });
});

describe("TASK-032 3 & 4. UI limit badges, docs, and 4-locale parity for Codex and agy", () => {
  it("renders limitCodex/limitAgy with the provider acknowledgement in UI, updates docs, and keeps all 4 locales complete", () => {
    const view = readFileSync(resolve(__dirname, "../client/SpawnControls.tsx"), "utf8");
    expect(view).toContain("limitCodex");
    expect(view).toContain("limitAgy");
    // Enabling a provider in the spawn policy is the acknowledgement; there is no per-spawn approval.
    expect(view).toContain('t("spawn.warning")');
    expect(view).not.toContain("acknowledgements");

    const limitations = readFileSync(resolve(__dirname, "../docs/limitations.md"), "utf8");
    const overview = readFileSync(resolve(__dirname, "../OVERVIEW.md"), "utf8");
    for (const doc of [limitations, overview]) {
      expect(doc).toMatch(/Codex/i);
      expect(doc).toMatch(/agy/i);
    }

    for (const [locale, resource] of Object.entries({ en, ko, ja, zh })) {
      const gm = resource.generatedMembers;
      for (const key of ["limitClaude", "limitOpencode", "limitPi", "limitCodex", "limitAgy", "limitUnsupported"] as const) {
        expect(gm[key].trim().length, `${locale}.${key}`).toBeGreaterThan(0);
      }
      expect(Object.keys(gm).sort(), locale).toEqual(Object.keys(en.generatedMembers).sort());
    }
    expect(en.generatedMembers.limitAgy).toMatch(/permission prompt/i);
    expect(ko.generatedMembers.limitAgy).toContain("권한");
    expect(ja.generatedMembers.limitAgy).toContain("権限");
    expect(zh.generatedMembers.limitAgy).toContain("权限");
  });
});
