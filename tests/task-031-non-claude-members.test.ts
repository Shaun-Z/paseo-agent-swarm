import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  activeGenerated,
  GENERATED_LABEL,
  generatedEntries,
  generatedHash,
  generatedStore,
} from "../server/generated-layer";
import { generatedHarnessVersion, openCodeLimits } from "../server/generated-providers";
import { approveMemberProposal } from "../server/member-approvals";
import { selectMemberProposal } from "../server/member-selections";
import { applyResearch, readResearch } from "../server/research-team";
import { readSwarmProposals } from "../server/swarm-proposals";
import { teamSessionEnvironment } from "../server/team-environment";
import { en, ja, ko, zh } from "../shared/messages";
import { MODEL_GUIDE_FILE } from "../shared/model-guide";
import { MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const originalPaseoHome = process.env.PASEO_HOME;
const originalXdgState = process.env.XDG_STATE_HOME;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  if (originalPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = originalPaseoHome;
  if (originalXdgState === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = originalXdgState;
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

function multiProviderCatalog() {
  return {
    entries: [
      {
        provider: "test",
        enabled: true,
        status: "ready",
        modes: [{ id: "auto" }],
        models: [{ id: "m", label: "M", isSelectable: true }],
      },
      {
        provider: "other",
        enabled: true,
        status: "ready",
        modes: [{ id: "auto" }],
        models: [{ id: "m", label: "Other M", isSelectable: true }],
      },
      {
        provider: "claude",
        enabled: true,
        status: "ready",
        modes: [{ id: "default" }, { id: "acceptEdits" }],
        models: [{ id: "sonnet", label: "Sonnet", isSelectable: true }],
      },
      {
        provider: "opencode",
        enabled: true,
        status: "ready",
        modes: [{ id: "build" }, { id: "plan" }, { id: "acceptEdits" }],
        models: [{ id: "deepseek-free", label: "DeepSeek Free", isSelectable: true }],
      },
      {
        provider: "pi",
        enabled: true,
        status: "ready",
        modes: [{ id: "default" }, { id: "plan" }],
        models: [{ id: "deepseek-flash", label: "DeepSeek Flash", isSelectable: true }],
      },
      {
        provider: "codex",
        enabled: true,
        status: "ready",
        modes: [{ id: "auto" }, { id: "auto-review" }],
        models: [{ id: "gpt-codex", label: "GPT Codex", isSelectable: true }],
      },
    ],
  };
}

async function setupHarness(opts: {
  diagnostic?: (provider: string) => Promise<{ diagnostic: string }>;
  xdgStateHome?: string;
} = {}) {
  const f = await createServerFixture();
  cleanups.push(f.cleanup);
  const paseoHome = await realpath(await mkdtemp(join(tmpdir(), "paseo-home-031-")));
  cleanups.push(() => rm(paseoHome, { recursive: true, force: true }));
  process.env.PASEO_HOME = paseoHome;
  f.setProvidersSnapshot(multiProviderCatalog());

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
    "",
  ].join("\n"));

  const reloadCalls: Array<{ agentId: string; memberId: string | undefined }> = [];
  const commandCalls: Array<{ agentId: string; memberId: string | undefined }> = [];
  let createError: ((memberId: string | undefined, provider: string) => Error | null) | undefined;
  let commandBehavior: ((memberId: string | undefined) => { commands: unknown[]; error: string | null }) | undefined;

  const baseAgentRef = f.ctx.paseo.agents.ref;
  const baseWorkspaceRef = f.ctx.paseo.workspaces.ref;
  const ctx = {
    ...f.ctx,
    paseo: {
      ...f.ctx.paseo,
      config: {
        get: async () => ({
          config: {
            agentProfiles: [],
            ...(opts.xdgStateHome ? { agents: { providers: { opencode: { env: { XDG_STATE_HOME: opts.xdgStateHome } } } } } : {}),
          },
        }),
      },
      providers: {
        ...f.ctx.paseo.providers,
        listFeatures: async ({ provider }: { provider: string }) => ({
          provider, requestId: "features", fetchedAt: new Date().toISOString(), error: null,
          features: provider.startsWith("opencode/") ? [{ id: "auto_accept", label: "Auto accept", type: "toggle" }] : [],
        }),
        diagnostic: opts.diagnostic ?? (async (provider: string) => ({
          diagnostic: provider === "opencode" ? "  Version: opencode v2.4.4\n" : provider === "pi" ? "  Version: 1.8.0\n" : "",
        })),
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
                if (provider === "pi") {
                  // Simulate Pi create running teamSessionEnvironment while approval is still applying.
                  await teamSessionEnvironment({
                    request: {
                      agentId: handle.id,
                      workspaceId: wsId,
                      cwd: f.root,
                      provider: "pi",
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
            reload: async () => {
              const agent = f.agents.find(a => a.id === id);
              reloadCalls.push({ agentId: id, memberId: agent?.labels[MEMBER_LABEL] });
              return null;
            },
            commands: async () => {
              const agent = f.agents.find(a => a.id === id);
              const memberId = agent?.labels[MEMBER_LABEL];
              commandCalls.push({ agentId: id, memberId });
              return commandBehavior ? commandBehavior(memberId) : { commands: [], error: null };
            },
          };
        },
      },
    },
  } as unknown as typeof f.ctx;

  const team = teamFixture();
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, ctx);
  const lead = f.agents.find(a => a.labels[MEMBER_LABEL] === "lead")!;
  const session = await teamSessionEnvironment({
    request: {
      agentId: lead.id, workspaceId: "wks", cwd: f.root, provider: "test", purpose: "interactive",
      reason: "resume", title: "lead", background: false,
      labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "lead" }, metadata: {}, tools: [], mcpServers: {}, env: {},
    },
  }, ctx as never);
  const proposeTool = session!.tools.find(t => t.name === "swarm_propose_members")!;

  async function proposeMixed(overrideRoles?: unknown[]) {
    const sub = await proposeTool.execute({
      title: "Mixed provider members",
      rationale: "Compare OpenCode, Pi, Claude and Codex.",
      recommendedCompositionId: "mixed",
      roles: overrideRoles ?? [
        {
          id: "reader",
          name: "Reader",
          promptBody: "Read project files safely.",
          grants: [
            { capability: "files.read", scope: ["src/**"] },
            { capability: "web.search" },
            { capability: "web.fetch" },
            { capability: "team.message", scope: ["lead"] },
          ],
        },
        {
          id: "writer",
          name: "Writer",
          promptBody: "Write files or run tasks.",
          grants: [
            { capability: "files.read", scope: ["src/**"] },
            { capability: "files.write", scope: ["src/**"] },
            { capability: "team.message", scope: ["lead"] },
          ],
        },
      ],
      compositions: [
        {
          id: "mixed",
          label: "Mixed OpenCode + Pi",
          tier: "economy",
          rationale: "OpenCode reader plus Pi writer.",
          members: [
            { id: "oc-1", roleId: "reader", knowledgeRefs: ["opencode/deepseek-free"], launchSnapshot: { provider: "opencode", model: "deepseek-free" } },
            { id: "pi-1", roleId: "writer", knowledgeRefs: ["pi/deepseek-flash"], launchSnapshot: { provider: "pi", model: "deepseek-flash" } },
          ],
        },
        {
          id: "claude-pair",
          label: "Claude pair",
          tier: "balanced",
          rationale: "Claude comparison.",
          members: [
            { id: "oc-1", roleId: "reader", knowledgeRefs: ["claude/sonnet"], launchSnapshot: { provider: "claude", model: "sonnet", modeId: "acceptEdits" } },
            { id: "pi-1", roleId: "writer", knowledgeRefs: ["claude/sonnet"], launchSnapshot: { provider: "claude", model: "sonnet", modeId: "default" } },
          ],
        },
      ],
    }, { agent: { id: lead.id, workspaceId: "wks" } } as never);
    expect(sub.isError, sub.text).toBeUndefined();
    const proposalId = (sub.structuredContent as { proposalId: string }).proposalId;
    return proposalId;
  }

  async function selectWith(proposalId: string, compositionId = "mixed", overrides: Record<string, unknown> = {}) {
    const sel = await selectMemberProposal({ workspaceId: "wks", proposalId, compositionId, overrides: overrides as never }, ctx);
    const view = (await readSwarmProposals({ workspaceId: "wks" }, ctx)).proposals.find(p => p.id === proposalId);
    const selectionHash = view?.kind === "members" && view.schemaVersion === 2 ? view.selectionHash! : "";
    return { sequence: sel.sequence, selectionHash, view };
  }

  return {
    f, paseoHome, team, lead, ctx, reloadCalls, commandCalls,
    setCreateError(fn: typeof createError) { createError = fn; },
    setCommandBehavior(fn: typeof commandBehavior) { commandBehavior = fn; },
    proposeMixed, selectWith,
  };
}

describe("TASK-031 1. OpenCode options, Role refusals, and v2 service-version verification", () => {
  it("maps grants to scalar OpenCode permission options with glob/grep/list/bash/task/external_directory denied and rejects shell or host-scoped web.fetch", () => {
    expect(openCodeLimits([])).toEqual({
      auto_accept: false,
      permission: {
        read: "deny", edit: "deny", websearch: "deny", webfetch: "deny",
        bash: "deny", task: "deny", external_directory: "deny", glob: "deny", grep: "deny", list: "deny",
      },
    });
    expect(openCodeLimits([
      { capability: "files.read", scope: ["src/**"] },
      { capability: "web.search" },
      { capability: "web.fetch" },
    ])).toEqual({
      auto_accept: false,
      permission: {
        read: "allow", edit: "deny", websearch: "allow", webfetch: "allow",
        bash: "deny", task: "deny", external_directory: "deny", glob: "deny", grep: "deny", list: "deny",
      },
    });
    expect(openCodeLimits([{ capability: "files.write", scope: ["src/**"] }]).permission).toMatchObject({
      read: "deny", edit: "allow", bash: "deny", task: "deny", external_directory: "deny",
    });

    expect(() => openCodeLimits([{ capability: "shell" }])).toThrow(/shell grant/i);
    expect(() => openCodeLimits([{ capability: "web.fetch", scope: ["docs.anthropic.com"] }])).toThrow(/host-scoped web\.fetch/i);
  });

  it("verifies OpenCode service endpoint descriptor (>= 2.0.10), fails closed on unverifiable endpoints, and records service version in receipt", async () => {
    const xdgState = await realpath(await mkdtemp(join(tmpdir(), "paseo-oc-state-")));
    cleanups.push(() => rm(xdgState, { recursive: true, force: true }));
    await mkdir(join(xdgState, "opencode"), { recursive: true });

    // CLI binary reports valid v2.4.4, but diagnostic exposes an OpenCode server endpoint: must verify service.json, never fall back to CLI version!
    let diagText = "OpenCode server: http://127.0.0.1:4096\n  Version: opencode v2.4.4\n";
    const h = await setupHarness({
      xdgStateHome: xdgState,
      diagnostic: async provider => ({ diagnostic: provider === "opencode" ? diagText : "  Version: 1.8.0\n" }),
    });
    const proposalId = await h.proposeMixed();
    const sel = await h.selectWith(proposalId, "mixed");

    // 1) service.json missing -> fails closed despite Version: opencode v2.4.4
    await expect(approveMemberProposal({
      workspaceId: "wks", proposalId, ...sel, piAcknowledgements: { "pi-1": true },
    }, h.ctx)).rejects.toThrow(/verifiable OpenCode v2/i);

    // 2) service.json with mismatched URL -> fails closed
    await writeFile(join(xdgState, "opencode/service.json"), JSON.stringify({ url: "http://127.0.0.1:4999", version: "2.4.4" }));
    await expect(approveMemberProposal({
      workspaceId: "wks", proposalId, ...sel, piAcknowledgements: { "pi-1": true },
    }, h.ctx)).rejects.toThrow(/verifiable OpenCode v2/i);

    // 3) service.json with version < 2.0.10 -> fails closed
    await writeFile(join(xdgState, "opencode/service.json"), JSON.stringify({ url: "http://127.0.0.1:4096", version: "2.0.9" }));
    await expect(approveMemberProposal({
      workspaceId: "wks", proposalId, ...sel, piAcknowledgements: { "pi-1": true },
    }, h.ctx)).rejects.toThrow(/verifiable OpenCode v2/i);

    // 4) non-loopback endpoint -> fails closed even if service.json has that URL
    diagText = "OpenCode server: https://remote.example:4096\n  Version: opencode v2.4.4\n";
    await writeFile(join(xdgState, "opencode/service.json"), JSON.stringify({ url: "https://remote.example:4096", version: "2.4.4" }));
    await expect(approveMemberProposal({
      workspaceId: "wks", proposalId, ...sel, piAcknowledgements: { "pi-1": true },
    }, h.ctx)).rejects.toThrow(/verifiable OpenCode v2/i);

    // Verify invalid OpenCode modes, auto_accept: true override, and Pi < 1.8.0 are refused BEFORE approval commits.
    await writeFile(join(xdgState, "opencode/service.json"), JSON.stringify({ url: "http://127.0.0.1:4096", version: "2.0.10" }));
    diagText = "OpenCode server: http://127.0.0.1:4096\n  Version: opencode v2.4.4\n";
    const badModeSel = await h.selectWith(proposalId, "mixed", { "oc-1": { modeId: "acceptEdits" } });
    await expect(approveMemberProposal({
      workspaceId: "wks", proposalId, ...badModeSel, piAcknowledgements: { "pi-1": true },
    }, h.ctx)).rejects.toThrow(/OpenCode members cannot use the selected mode/i);

    const badFeatureSel = await h.selectWith(proposalId, "mixed", { "oc-1": { featureValues: { auto_accept: true } } });
    await expect(approveMemberProposal({
      workspaceId: "wks", proposalId, ...badFeatureSel, piAcknowledgements: { "pi-1": true },
    }, h.ctx)).rejects.toThrow(/Unsupported provider feature/i);

    await expect(generatedHarnessVersion({
      ...h.ctx.paseo,
      providers: {
        ...h.ctx.paseo.providers,
        diagnostic: async () => ({ diagnostic: "  Version: 1.7.9\n" }),
      },
    } as never, "pi")).rejects.toThrow(/Pi 1\.x installation \(1\.8\.0 or later\)/i);

    // 5) Matching loopback service.json >= 2.0.10 (2.0.10 while CLI is 2.4.4) -> succeeds and records SERVICE version 2.0.10!
    const validSel = await h.selectWith(proposalId, "mixed");
    const res = await approveMemberProposal({
      workspaceId: "wks", proposalId, ...validSel, piAcknowledgements: { "pi-1": true },
    }, h.ctx);
    expect(res).toEqual({ status: "approved", memberIds: ["oc-1", "pi-1"] });

    const store = await generatedStore(h.f.root, h.f.projects[0]!.id, h.team.id, true);
    const entries = await generatedEntries(store);
    const ocMember = entries[0]?.intent.members.find(m => m.id === "oc-1");
    expect(ocMember?.profile).toEqual({ provider: "opencode", policy: "best-effort", version: "2.0.10" });
    expect(ocMember?.options).toEqual({
      auto_accept: false,
      permission: {
        read: "allow", edit: "deny", websearch: "allow", webfetch: "allow",
        bash: "deny", task: "deny", external_directory: "deny", glob: "deny", grep: "deny", list: "deny",
      },
    });
    expect(await generatedHarnessVersion(h.ctx.paseo, "opencode")).toBe("2.0.10");
  });
});

describe("TASK-031 2. Pi acknowledgement, get_state rollback, dormant pre-commit gate, and Phase-2 structural guard", () => {
  it("requires exact per-member Pi acknowledgement, records profile + approvedAt receipt, skips reload/commands for Pi, and blocks unacknowledged receipts", async () => {
    const h = await setupHarness();
    const proposalId = await h.proposeMixed();
    const sel = await h.selectWith(proposalId, "mixed");

    const hostRoot = join(h.paseoHome, `plugin-data/paseo-agent-swarm/${generatedHash(h.f.projects[0]!.id)}/approvals/${h.team.id}`);

    // Missing or mismatched acknowledgements fail BEFORE any host receipt or mirror file is written.
    await expect(approveMemberProposal({ workspaceId: "wks", proposalId, ...sel }, h.ctx))
      .rejects.toThrow(/Acknowledge unrestricted Pi access for member pi-1/i);
    await expect(approveMemberProposal({ workspaceId: "wks", proposalId, ...sel, piAcknowledgements: {} }, h.ctx))
      .rejects.toThrow(/Acknowledge unrestricted Pi access for member pi-1/i);
    await expect(approveMemberProposal({
      workspaceId: "wks", proposalId, ...sel, piAcknowledgements: { "pi-1": true, "oc-1": true },
    }, h.ctx)).rejects.toThrow(/must refer to Pi members/i);
    expect(await readdir(hostRoot).catch(() => [])).toEqual([]);

    // Now approve with exact per-member acknowledgement.
    const approved = await approveMemberProposal({
      workspaceId: "wks", proposalId, ...sel, piAcknowledgements: { "pi-1": true },
    }, h.ctx);
    expect(approved).toEqual({ status: "approved", memberIds: ["oc-1", "pi-1"] });

    // OpenCode gets pre+post commands and post-commit reload; Pi skips BOTH commands and reload!
    expect(h.commandCalls.map(c => c.memberId)).toEqual(["oc-1", "oc-1"]);
    expect(h.reloadCalls.map(c => c.memberId)).toEqual(["oc-1"]);

    // Pi create receives empty options/env, omitted modeId, and committed receipt stores profile + approvedAt.
    const piCreate = h.f.creates.find(c => (c.labels as Record<string, string>)[MEMBER_LABEL] === "pi-1")!;
    expect(piCreate.config.options).toEqual({});
    expect(piCreate.config.modeId).toBeUndefined();

    const store = await generatedStore(h.f.root, h.f.projects[0]!.id, h.team.id, true);
    const entries = await generatedEntries(store);
    expect(entries[0]?.intent.approvedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(entries[0]?.intent.members.find(m => m.id === "pi-1")).toMatchObject({
      profile: { provider: "pi", policy: "unrestricted", version: "1.8.0", acknowledged: true },
      options: {},
      env: {},
    });

    // Same-selection idempotent retry also requires Pi acknowledgement and returns original members without re-creating.
    const createsBeforeRetry = h.f.creates.length;
    await expect(approveMemberProposal({ workspaceId: "wks", proposalId, ...sel }, h.ctx))
      .rejects.toThrow(/Acknowledge unrestricted Pi access for member pi-1/i);
    await expect(approveMemberProposal({
      workspaceId: "wks", proposalId, ...sel, piAcknowledgements: { "pi-1": true },
    }, h.ctx)).resolves.toEqual({ status: "approved", memberIds: ["oc-1", "pi-1"] });
    expect(h.f.creates).toHaveLength(createsBeforeRetry);

    // Structural Phase-2 guard: tampering a Pi host receipt to remove `acknowledged: true` fails generatedEntries validation closed!
    const key = `${proposalId}.${sel.sequence}`;
    const receiptPath = join(hostRoot, `${key}.json`);
    const rawIntent = JSON.parse(await readFile(receiptPath, "utf8")) as { members: Array<Record<string, unknown>> };
    const tampered = {
      ...rawIntent,
      members: rawIntent.members.map(m => m.id === "pi-1" ? { ...m, profile: { provider: "pi", policy: "unrestricted", version: "1.8.0" } } : m),
    };
    await writeFile(receiptPath, JSON.stringify(tampered) + "\n");
    await expect(generatedEntries(store)).rejects.toThrow(/approval file is invalid/i);
  });

  it("rolls back on Pi get_state create failure without leaks and gates reserved create-time messenger strictly until approval commits", async () => {
    const h = await setupHarness();
    const proposalId = await h.proposeMixed();
    const sel = await h.selectWith(proposalId, "mixed");

    const secret = "sk-ant-api03-PiGetStateSecretNeverEcho1234567890";
    h.setCreateError((memberId, provider) => provider === "pi" && memberId === "pi-1"
      ? new Error(`get_state timed out after 5000ms (${secret})`) : null);

    const err = await approveMemberProposal({
      workspaceId: "wks", proposalId, ...sel, piAcknowledgements: { "pi-1": true },
    }, h.ctx).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/Generated member pi-1: Pi initialization timed out\./);
    expect((err as Error).message).not.toContain(secret);
    // Partial OpenCode agent created in the same attempt is rolled back cleanly.
    expect(h.f.agents.filter(a => Boolean(a.labels[GENERATED_LABEL])).every(a => Boolean(a.archivedAt))).toBe(true);

    // Clear create failure, then intercept Pi reserved create-time teamSessionEnvironment to prove:
    // (1) tool IS attached on reserved create, (2) pre-commit call is REFUSED server-side with zero side effects,
    // (3) post-commit call succeeds with zero reload!
    h.setCreateError(undefined);
    const key = `${proposalId}.${sel.sequence}`;
    let piPreCommitSession: Awaited<ReturnType<typeof teamSessionEnvironment>> | undefined;
    const realCreate = h.ctx.paseo.workspaces.ref;
    h.ctx.paseo.workspaces.ref = (wsId: string) => {
      const base = realCreate(wsId);
      return {
        ...base,
        agents: {
          ...base.agents,
          create: async (input: Parameters<typeof base.agents.create>[0]) => {
            const handle = await base.agents.create(input);
            const memberId = (input.labels as Record<string, string> | undefined)?.[MEMBER_LABEL];
            if (memberId === "pi-1") {
              piPreCommitSession = await teamSessionEnvironment({
                request: {
                  agentId: handle.id,
                  workspaceId: wsId,
                  cwd: h.f.root,
                  provider: "pi",
                  purpose: "interactive",
                  reason: "create",
                  title: "pi-1",
                  background: false,
                  labels: { [TEAM_LABEL]: h.team.id, [MEMBER_LABEL]: "pi-1", [GENERATED_LABEL]: key },
                  metadata: {},
                  tools: [],
                  mcpServers: {},
                  env: {},
                },
              }, h.ctx as never);
              const sendTool = piPreCommitSession?.tools.find(t => t.name === "team_send_message");
              expect(sendTool).toBeDefined();
              const preCommitCall = await sendTool!.execute({
                toMemberId: "lead",
                threadId: "pi-precommit",
                summary: "Should be blocked before commit",
                body: "Must not reach lead.",
              }, { agent: { id: handle.id, workspaceId: wsId } } as never);
              expect(preCommitCall.isError).toBe(true);
              expect(preCommitCall.text).toMatch(/active approval/i);
              expect(h.f.sends).toEqual([]);
            }
            return handle;
          },
        },
      };
    };

    const retry = await approveMemberProposal({
      workspaceId: "wks", proposalId, ...sel, piAcknowledgements: { "pi-1": true },
    }, h.ctx);
    expect(retry).toEqual({ status: "approved", memberIds: ["oc-1", "pi-1"] });

    // Now invoke the SAME pre-commit attached tool instance post-commit without calling reload(): succeeds!
    const piAgent = h.f.agents.find(a => !a.archivedAt && a.labels[MEMBER_LABEL] === "pi-1")!;
    const sendTool = piPreCommitSession!.tools.find(t => t.name === "team_send_message")!;
    const postCommitCall = await sendTool.execute({
      toMemberId: "lead",
      threadId: "pi-postcommit",
      summary: "Pi works after commit without reload",
      body: "Hello lead!",
    }, { agent: { id: piAgent.id, workspaceId: "wks" } } as never);
    expect(postCommitCall.isError).toBeUndefined();
    expect(h.f.sends.some(s => s.agentId === h.lead.id && s.text.includes("Hello lead!"))).toBe(true);
  });
});

describe("TASK-031 3 & 4. Codex refusal, proposal limit levels, legacy receipt compatibility, UI, docs, and 4 locales", () => {
  it("refuses Codex without writes, preserves legacy untagged Claude receipts, and exposes memberLimits per selection override", async () => {
    const h = await setupHarness();
    const proposalId = await h.proposeMixed();

    // Verify memberLimits reflects base composition providers and tracks overrides cleanly.
    const selCodex = await h.selectWith(proposalId, "mixed", {
      "oc-1": { provider: "codex", model: "gpt-codex", modeId: "auto" },
    });
    expect(selCodex.view?.kind === "members" && selCodex.view.schemaVersion === 2 ? selCodex.view.memberLimits : undefined).toEqual([
      { compositionId: "mixed", memberId: "oc-1", limit: "codex" },
      { compositionId: "mixed", memberId: "pi-1", limit: "pi" },
      { compositionId: "claude-pair", memberId: "oc-1", limit: "claude" },
      { compositionId: "claude-pair", memberId: "pi-1", limit: "claude" },
    ]);

    const hostRoot = join(h.paseoHome, `plugin-data/paseo-agent-swarm/${generatedHash(h.f.projects[0]!.id)}/approvals/${h.team.id}`);
    await expect(approveMemberProposal({
      workspaceId: "wks", proposalId, sequence: selCodex.sequence, selectionHash: selCodex.selectionHash,
      piAcknowledgements: { "pi-1": true },
    }, h.ctx)).rejects.toThrow(/Acknowledge the Codex sandbox limits/i);
    expect(await readdir(hostRoot).catch(() => [])).toEqual([]);

    // Unsupported provider refused cleanly.
    const selTest = await h.selectWith(proposalId, "claude-pair", {
      "oc-1": { provider: "test", model: "m", modeId: "auto" },
    });
    expect(selTest.view?.kind === "members" && selTest.view.schemaVersion === 2 ? selTest.view.memberLimits?.find(l => l.compositionId === "claude-pair" && l.memberId === "oc-1")?.limit : undefined)
      .toBe("unsupported");
    await expect(approveMemberProposal({
      workspaceId: "wks", proposalId, sequence: selTest.sequence, selectionHash: selTest.selectionHash,
    }, h.ctx)).rejects.toThrow(/provider is unavailable for generated members/i);

    // Approve valid OpenCode + Pi selection where OpenCode was checked without override.
    const selOpenCodeOnlyPi = await h.selectWith(proposalId, "mixed", {
      "oc-1": { provider: "opencode", model: "deepseek-free", modeId: "plan" },
    });
    expect(selOpenCodeOnlyPi.view?.kind === "members" && selOpenCodeOnlyPi.view.schemaVersion === 2
      ? selOpenCodeOnlyPi.view.memberLimits?.find(l => l.compositionId === "mixed" && l.memberId === "oc-1")?.limit : undefined)
      .toBe("opencode");

    // Verify legacy untagged Claude host receipt (without `profile`) remains readable by activeGenerated & readResearch!
    const claudeProposalId = await h.proposeMixed();
    // Approve claude-pair via second setup? Simpler: write a legacy untagged Claude approval or approve claude-pair on a fresh fixture:
    // Verify activeGenerated accepts omitting `profile` on Claude member receipt.
    const claudeSel = await h.selectWith(claudeProposalId, "claude-pair");
    await expect(approveMemberProposal({
      workspaceId: "wks", proposalId: claudeProposalId, ...claudeSel,
    }, h.ctx)).resolves.toEqual({ status: "approved", memberIds: ["oc-1", "pi-1"] });

    const key = `${claudeProposalId}.${claudeSel.sequence}`;
    const receiptFile = join(hostRoot, `${key}.json`);
    const stored = JSON.parse(await readFile(receiptFile, "utf8")) as { members: Array<Record<string, unknown>> };
    const untagged = {
      ...stored,
      members: stored.members.map(({ profile: _p, ...rest }) => rest),
    };
    await writeFile(receiptFile, JSON.stringify(untagged) + "\n");
    const stateDir = `.agents/paseo-agent-swarm/${h.team.id}/generated`;
    await writeFile(join(h.f.root, `${stateDir}/${key}.json`), JSON.stringify(untagged, null, 2) + "\n");

    const active = await activeGenerated(h.f.root, h.f.projects[0]!.id, h.team, "wks");
    expect(active).toHaveLength(1);
    expect(active[0]?.intent.members[0]?.profile).toBeUndefined();
    expect((await readResearch({ workspaceId: "wks" }, h.ctx)).generatedMembers?.map(m => m.id)).toEqual(["oc-1", "pi-1"]);
  });

  it("checks UI limit badges and Pi checkboxes, docs for OpenCode gaps & Pi ack, paseo-plugin >=0.18.2, and all 4 locales", () => {
    const manifest = JSON.parse(readFileSync(resolve(__dirname, "../paseo-plugin.json"), "utf8")) as { requirements: { paseo: string } };
    expect(manifest.requirements.paseo).toBe(">=0.18.2");

    const view = readFileSync(resolve(__dirname, "../client/MemberProposalReview.tsx"), "utf8");
    expect(view).toContain("limitOpencode");
    expect(view).toContain("limitPi");
    expect(view).toContain("limitCodex");
    expect(view).toContain("acknowledgements");
    expect(view).toContain('accessibilityRole="checkbox"');

    const readme = readFileSync(resolve(__dirname, "../README.md"), "utf8");
    const overview = readFileSync(resolve(__dirname, "../OVERVIEW.md"), "utf8");
    for (const doc of [readme, overview]) {
      expect(doc).toMatch(/Path scopes and sensitive-path rules are not enforced/i);
      expect(doc).toMatch(/Pi/i);
      expect(doc).toMatch(/Codex/i);
    }

    for (const [locale, resource] of Object.entries({ en, ko, ja, zh })) {
      const gm = resource.generatedMembers;
      for (const k of ["limitClaude", "limitOpencode", "limitPi", "limitCodex", "limitUnsupported"] as const) {
        expect(gm[k].trim().length, `${locale}.${k}`).toBeGreaterThan(0);
      }
      expect(Object.keys(gm).sort(), locale).toEqual(Object.keys(en.generatedMembers).sort());
    }
  });
});
