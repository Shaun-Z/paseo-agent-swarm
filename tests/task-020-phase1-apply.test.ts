import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { approveMemberProposal, removeGeneratedMember } from "../server/member-approvals";
import { GENERATED_LABEL, generatedHash } from "../server/generated-layer";
import { selectMemberProposal } from "../server/member-selections";
import { applyResearch, loadResearch, readResearch, readResearchRuntime } from "../server/research-team";
import { deleteTeam } from "../server/team-directory";
import { readSwarmProposals } from "../server/swarm-proposals";
import { serializeTeamConfig } from "../server/team-config";
import { teamSessionEnvironment } from "../server/team-environment";
import { en, ja, ko, zh } from "../shared/messages";
import { MODEL_GUIDE_FILE } from "../shared/model-guide";
import { MEMBER_LABEL, TEAM_LABEL, type ResearchTeam } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const originalPaseoHome = process.env.PASEO_HOME;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  if (originalPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = originalPaseoHome;
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

function claudeAndOtherCatalog() {
  return {
    entries: [
      {
        provider: "test",
        enabled: true,
        status: "ready",
        modes: [{ id: "plan" }, { id: "ask" }],
        models: [
          { id: "m", label: "M", isSelectable: true, thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] },
          { id: "alternative", label: "Alt", isSelectable: true },
        ],
      },
      {
        provider: "other",
        enabled: true,
        status: "ready",
        models: [{ id: "m", label: "Other M", isSelectable: true }],
      },
      {
        provider: "claude",
        enabled: true,
        status: "ready",
        modes: [{ id: "default", label: "Default" }, { id: "acceptEdits", label: "Accept Edits" }, { id: "bypassPermissions", label: "Bypass" }, { id: "dontAsk", label: "DontAsk" }],
        models: [
          {
            id: "claude-sonnet-4-5",
            label: "Sonnet 4.5",
            isSelectable: true,
            defaultThinkingOptionId: "medium",
            thinkingOptions: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }],
          },
          {
            id: "claude-opus-4-5",
            label: "Opus 4.5",
            isSelectable: true,
            thinkingOptions: [{ id: "medium", label: "Medium" }, { id: "high", label: "High" }],
          },
        ],
      },
    ],
  };
}

function claudeProposal(overrides: Record<string, unknown> = {}) {
  return {
    title: "Add Claude reviewers",
    rationale: "Need bounded file/web/shell specialists.",
    recommendedCompositionId: "economy",
    roles: [
      {
        id: "reviewer",
        name: "Code Reviewer",
        promptBody: "Review changes with file and web bounds.",
        grants: [
          { capability: "files.read", scope: ["src/**"] },
          { capability: "files.write", scope: ["tests/*.ts"] },
          { capability: "web.search" },
          { capability: "web.fetch", scope: ["docs.anthropic.com"] },
          { capability: "team.message", scope: ["lead"] },
        ],
      },
      {
        id: "runner",
        name: "Test Runner",
        promptBody: "Run tests in shell.",
        grants: [
          { capability: "files.read", scope: ["README.md"] },
          { capability: "shell" },
          { capability: "team.message", scope: "*" },
        ],
      },
    ],
    compositions: [
      {
        id: "economy",
        label: "Economy",
        tier: "economy",
        rationale: "Two Claude specialists.",
        members: [
          {
            id: "rev-1",
            roleId: "reviewer",
            name: "Reviewer 1",
            knowledgeRefs: ["claude/claude-sonnet-4-5"],
            launchSnapshot: { provider: "claude", model: "claude-sonnet-4-5", modeId: "acceptEdits", thinkingOptionId: "low" },
          },
          {
            id: "run-1",
            roleId: "runner",
            name: "Runner 1",
            knowledgeRefs: ["claude/claude-sonnet-4-5"],
            launchSnapshot: { provider: "claude", model: "claude-sonnet-4-5", modeId: "default", thinkingOptionId: "medium" },
          },
        ],
      },
      {
        id: "balanced",
        label: "Balanced",
        tier: "balanced",
        rationale: "Higher reasoning.",
        members: [
          {
            id: "rev-1",
            roleId: "reviewer",
            knowledgeRefs: ["claude/claude-opus-4-5"],
            launchSnapshot: { provider: "claude", model: "claude-opus-4-5", modeId: "acceptEdits", thinkingOptionId: "high" },
          },
          {
            id: "run-1",
            roleId: "runner",
            knowledgeRefs: ["claude/claude-sonnet-4-5"],
            launchSnapshot: { provider: "claude", model: "claude-sonnet-4-5", modeId: "default", thinkingOptionId: "high" },
          },
        ],
      },
    ],
    ...overrides,
  };
}

async function setupPhase1Harness(teamOverride?: (team: ResearchTeam) => ResearchTeam) {
  const f = await createServerFixture();
  cleanups.push(f.cleanup);
  const paseoHome = await realpath(await mkdtemp(join(tmpdir(), "paseo-home-")));
  cleanups.push(() => rm(paseoHome, { recursive: true, force: true }));
  process.env.PASEO_HOME = paseoHome;

  f.setProvidersSnapshot(claudeAndOtherCatalog());
  await mkdir(join(f.root, "prompts"), { recursive: true });
  await writeFile(join(f.root, "prompts/common.md"), "Common");
  await writeFile(join(f.root, "prompts/anchor.md"), "Anchor");
  await writeFile(join(f.root, "prompts/programmer.md"), "Programmer");

  const reloads: string[] = [];
  const createHookResults: Array<{ memberId: string | undefined; result: unknown }> = [];
  const createEnvs = new Map<string, Record<string, string>>();
  let failReloadFor: string | null = null;
  let failCreateAtCount: number | null = null;

  const baseAgentRef = f.ctx.paseo.agents.ref;
  const baseWorkspacesRef = f.ctx.paseo.workspaces.ref;
  const wrappedPaseo = {
    ...f.ctx.paseo,
    agents: {
      ...f.ctx.paseo.agents,
      ref: (id: string) => ({
        ...baseAgentRef(id),
        reload: async () => {
          reloads.push(id);
          if (failReloadFor === id || failReloadFor === "*") throw new Error("reload failed");
          return {};
        },
      }),
    },
    workspaces: {
      ...f.ctx.paseo.workspaces,
      ref: (workspaceId: string) => {
        const baseRef = baseWorkspacesRef(workspaceId);
        return {
          ...baseRef,
          agents: {
            create: async (options: Parameters<ReturnType<typeof baseWorkspacesRef>["agents"]["create"]>[0]) => {
              if (failCreateAtCount !== null && f.creates.length >= failCreateAtCount) {
                throw new Error("simulated create failure");
              }
              const pendingId = options.agentId ?? `agent-${f.agents.length + 1}`;
              const hookResult = await teamSessionEnvironment({
                request: {
                  agentId: pendingId, workspaceId, cwd: f.root,
                  provider: options.config.provider.split("/")[0] ?? "test",
                  purpose: "interactive", reason: "create", title: options.title ?? pendingId,
                  background: false, labels: { ...(options.labels ?? {}) }, metadata: {},
                  tools: [], mcpServers: {}, env: { ...(options.env ?? {}) },
                },
              }, hookCtx);
              createHookResults.push({ memberId: options.labels?.[MEMBER_LABEL], result: hookResult });
              if (options.labels?.[MEMBER_LABEL] && options.env) createEnvs.set(options.labels[MEMBER_LABEL], { ...options.env });
              return baseRef.agents.create(options);
            },
          },
        };
      },
    },
  };
  const ctx = { ...f.ctx, paseo: wrappedPaseo } as typeof f.ctx;
  const hookCtx = { paseo: wrappedPaseo, signal: f.ctx.signal } as never;

  const base = teamFixture();
  const team = teamOverride ? teamOverride(base) : base;
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, ctx);
  const lead = f.agents.find(a => a.labels[MEMBER_LABEL] === "lead")!;

  const openSession = (agentId: string, memberId: string, labelsOverride?: Record<string, string>) =>
    teamSessionEnvironment({
      request: {
        agentId, workspaceId: "wks", cwd: f.root, provider: "claude", purpose: "interactive",
        reason: "resume", title: memberId, background: false,
        labels: labelsOverride ?? f.agents.find(a => a.id === agentId)?.labels ?? { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: memberId },
        metadata: {}, tools: [], mcpServers: {}, env: {},
      },
    }, hookCtx);

  const leadSession = await openSession(lead.id, "lead");
  const proposeTool = leadSession!.tools.find(t => t.name === "swarm_propose_members")!;
  const toolCtx = (agentId = lead.id) => ({ agent: { id: agentId, workspaceId: "wks" } }) as never;

  const proposeAndSelect = async (proposalOverrides: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}, comp = "economy") => {
    const submit = await proposeTool.execute(claudeProposal(proposalOverrides), toolCtx(lead.id));
    expect(submit.isError, submit.text).toBeUndefined();
    const proposalId = (submit.structuredContent as { proposalId: string }).proposalId;
    const sel = await selectMemberProposal({ workspaceId: "wks", proposalId, compositionId: comp, overrides: overrides as never }, ctx);
    const list = await readSwarmProposals({ workspaceId: "wks" }, ctx);
    const view = list.proposals.find(p => p.id === proposalId)!;
    const selectionHash = view.kind === "members" && view.schemaVersion === 2 ? view.selectionHash! : "";
    return { proposalId, sequence: sel.sequence, selectionHash };
  };

  return {
    f, ctx, hookCtx, paseoHome, team, lead, reloads, createHookResults, createEnvs,
    setFailReloadFor: (target: string | null) => { failReloadFor = target; },
    setFailCreateAtCount: (count: number | null) => { failCreateAtCount = count; },
    openSession, proposeTool, toolCtx, proposeAndSelect,
  };
}

describe("TASK-020 1-3. Phase-1 approval validation, host PASEO_HOME bounds, additive generated layer, and Claude limits", () => {
  it("refuses approval when PASEO_HOME is missing, symlinked, or inside the Project checkout, or when non-Claude/bypass/stale", async () => {
    const { f, ctx, paseoHome, team, lead, proposeTool, toolCtx, proposeAndSelect } = await setupPhase1Harness();
    const { proposalId } = await proposeAndSelect({}, {}, "balanced");
    await selectMemberProposal({ workspaceId: "wks", proposalId, compositionId: "economy", overrides: {} }, ctx);
    const listBefore = await readSwarmProposals({ workspaceId: "wks" }, ctx);
    const viewBefore = listBefore.proposals.find(p => p.id === proposalId)!;
    const sequence = 2;
    const selectionHash = viewBefore.kind === "members" && viewBefore.schemaVersion === 2 ? viewBefore.selectionHash! : "";

    // Missing or inside-checkout or symlinked PASEO_HOME -> rejected.
    delete process.env.PASEO_HOME;
    await expect(approveMemberProposal({ workspaceId: "wks", proposalId, sequence, selectionHash }, ctx)).rejects.toThrow(/daemon home/i);

    process.env.PASEO_HOME = join(f.root, ".agents");
    await expect(approveMemberProposal({ workspaceId: "wks", proposalId, sequence, selectionHash }, ctx)).rejects.toThrow(/outside the Project checkout/i);

    const symHome = join(tmpdir(), `paseo-sym-${Date.now()}`);
    await symlink(paseoHome, symHome);
    cleanups.push(() => rm(symHome, { force: true }));
    process.env.PASEO_HOME = symHome;
    await expect(approveMemberProposal({ workspaceId: "wks", proposalId, sequence, selectionHash }, ctx)).rejects.toThrow(/real daemon home/i);

    process.env.PASEO_HOME = paseoHome;

    // Unsupported provider refused under Phase-1 admission rules.
    const nonClaude = await proposeAndSelect({}, { "rev-1": { provider: "test", model: "m", modeId: "plan", thinkingOptionId: "low" } });
    await expect(approveMemberProposal({ workspaceId: "wks", ...nonClaude }, ctx)).rejects.toThrow(/provider is unavailable for generated members/i);

    // bypassPermissions / dontAsk mode refused.
    const bypass = await proposeAndSelect({}, { "rev-1": { modeId: "bypassPermissions" } });
    await expect(approveMemberProposal({ workspaceId: "wks", ...bypass }, ctx)).rejects.toThrow(/bypass or dontAsk/i);
    const dontAsk = await proposeAndSelect({}, { "rev-1": { modeId: "dontAsk" } });
    await expect(approveMemberProposal({ workspaceId: "wks", ...dontAsk }, ctx)).rejects.toThrow(/bypass or dontAsk/i);

    // Corrupt newest selection refuses approval (even if selection.1.json is valid).
    const propDir = join(f.root, `.agents/paseo-agent-swarm/${team.id}/proposals`);
    await writeFile(join(propDir, `${proposalId}.selection.2.json`), "{corrupt");
    await expect(approveMemberProposal({ workspaceId: "wks", proposalId, sequence, selectionHash }, ctx)).rejects.toThrow(/latest selection changed/i);

    // Old selection predating proposalHash/modelGuideHash refused.
    const oldSel = await proposeAndSelect();
    const oldPath = join(propDir, `${oldSel.proposalId}.selection.${oldSel.sequence}.json`);
    const oldJson = JSON.parse(await readFile(oldPath, "utf8"));
    delete oldJson.proposalHash;
    await writeFile(oldPath, JSON.stringify(oldJson) + "\n");
    await expect(approveMemberProposal({
      workspaceId: "wks", proposalId: oldSel.proposalId, sequence: oldSel.sequence, selectionHash: generatedHash(oldJson),
    }, ctx)).rejects.toThrow(/predates approval support/i);

    // Stale selectionHash or changed models.yaml refuses approval.
    const forKb = await proposeAndSelect();
    await expect(approveMemberProposal({
      workspaceId: "wks", proposalId: forKb.proposalId, sequence: forKb.sequence, selectionHash: "0".repeat(64),
    }, ctx)).rejects.toThrow(/latest selection changed/i);

    await mkdir(join(f.root, ".agents/swarm-knowledge"), { recursive: true });
    await writeFile(join(f.root, MODEL_GUIDE_FILE), [
      "version: 2",
      "staleAfterDays: 90",
      "entries:",
      "  - provider: claude",
      "    model: claude-sonnet-4-5",
      "    vendor: Anthropic",
      "    strengths: [coding]",
      "    weaknesses: [writing]",
      "    costTier: { value: 2, basis: inferred }",
      "    speedTier: { value: 4, basis: inferred }",
      "    sources: []",
      "    verifiedAt: 2026-12-03",
      "",
    ].join("\n"));
    await expect(approveMemberProposal({ workspaceId: "wks", ...forKb }, ctx)).rejects.toThrow(/model guide changed/i);

    // Colliding with spec role ID is already rejected at proposal/approval validation.
    const collide = await proposeTool.execute(claudeProposal({
      roles: [{ id: "ANCHOR", name: "Dup", promptBody: "Dup", grants: [{ capability: "files.read" }] }],
      compositions: [
        { id: "economy", label: "E", tier: "economy", rationale: "E", members: [{ id: "rev-1", roleId: "ANCHOR", knowledgeRefs: ["claude/claude-sonnet-4-5"], launchSnapshot: { provider: "claude", model: "claude-sonnet-4-5" } }] },
        { id: "balanced", label: "B", tier: "balanced", rationale: "B", members: [{ id: "rev-1", roleId: "ANCHOR", knowledgeRefs: ["claude/claude-sonnet-4-5"], launchSnapshot: { provider: "claude", model: "claude-sonnet-4-5" } }] },
      ],
    }), toolCtx(lead.id));
    expect(collide.isError).toBe(true);
  });

  it("creates generated Claude members with best-effort limits, host/mirror manifests, prompt fingerprints, post-commit reload, and enforces parent grant revocation", async () => {
    const { f, ctx, paseoHome, team, reloads, createHookResults, createEnvs, openSession, proposeAndSelect } = await setupPhase1Harness();
    const specFile = join(f.root, ".agents/swarms/research.yaml");
    const specBefore = await readFile(specFile, "utf8");
    const { proposalId, sequence, selectionHash } = await proposeAndSelect();

    const approved = await approveMemberProposal({ workspaceId: "wks", proposalId, sequence, selectionHash }, ctx);
    expect(approved).toEqual({ status: "approved", memberIds: ["rev-1", "run-1"] });

    // Spec YAML remains byte-identical.
    expect(await readFile(specFile, "utf8")).toBe(specBefore);

    // Host approval store + Project mirror exist with expected files.
    const hostDir = join(paseoHome, `plugin-data/paseo-agent-swarm/${generatedHash(f.projects[0]!.id)}/approvals/${team.id}`);
    expect(await readdir(hostDir)).toEqual(expect.arrayContaining([`${proposalId}.${sequence}.json`, `${proposalId}.${sequence}.approved.json`]));
    const genDir = join(f.root, `.agents/paseo-agent-swarm/${team.id}/generated`);
    expect(await readdir(genDir)).toEqual(expect.arrayContaining([`${proposalId}.${sequence}.json`, `${proposalId}.${sequence}.status.json`, "roles"]));
    expect(await readFile(join(genDir, `roles/${proposalId}.${sequence}/reviewer.md`), "utf8")).toBe("Review changes with file and web bounds.");
    expect(await readFile(join(genDir, `roles/${proposalId}.${sequence}/runner.md`), "utf8")).toBe("Run tests in shell.");

    // Exact SDK create options passed for rev-1 (no shell) and run-1 (shell).
    const revCreate = f.creates.find(c => c.labels[MEMBER_LABEL] === "rev-1")!;
    const runCreate = f.creates.find(c => c.labels[MEMBER_LABEL] === "run-1")!;
    expect(revCreate.labels[GENERATED_LABEL]).toBe(`${proposalId}.${sequence}`);
    expect(revCreate.config.mcpServers).toEqual({});
    expect(createEnvs.get("rev-1")?.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");
    expect(createEnvs.get("run-1")?.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");
    const sensitiveDenies = [
      "/.agents/**", "/.git/**", "/.git", ".env", ".env.*",
      "**/*.pem", "**/*.key", "**/id_rsa*", "**/.npmrc", "**/.netrc", "**/credentials*", "**/.aws/**", "**/.ssh/**",
    ].flatMap(path => [`Read(${path})`, `Edit(${path})`]);
    expect(revCreate.config.options).toEqual({
      extraArgs: {
        "strict-mcp-config": null, "no-chrome": null, "disable-slash-commands": null,
        tools: "Read,Edit,Write,WebSearch,WebFetch",
      },
      disallowedTools: ["Agent", "Task", "PowerShell", "Bash"],
      settings: {
        permissions: {
          allow: ["Read(/src/**)", "Edit(/tests/*.ts)", "WebSearch", "WebFetch(domain:docs.anthropic.com)"],
          deny: ["Agent", "Task", "PowerShell", "Bash", ...sensitiveDenies],
        },
      },
    });
    expect("restricted" in ((revCreate.config.options as { extraArgs: Record<string, unknown> }).extraArgs)).toBe(false);
    expect(runCreate.config.options).toEqual({
      extraArgs: {
        "strict-mcp-config": null, "no-chrome": null, "disable-slash-commands": null,
        tools: "Read,Bash",
      },
      disallowedTools: ["Agent", "Task", "PowerShell"],
      settings: {
        permissions: {
          allow: ["Read(/README.md)"],
          deny: ["Agent", "Task", "PowerShell", ...sensitiveDenies],
        },
      },
    });
    expect("restricted" in ((runCreate.config.options as { extraArgs: Record<string, unknown> }).extraArgs)).toBe(false);

    // No tools during initial create hook before commit; reload triggers after commit and subsequent reopen grants tools.
    expect(createHookResults.find(e => e.memberId === "rev-1")?.result).toBeUndefined();
    expect(createHookResults.find(e => e.memberId === "run-1")?.result).toBeUndefined();
    const revAgent = f.agents.find(a => a.labels[MEMBER_LABEL] === "rev-1")!;
    const runAgent = f.agents.find(a => a.labels[MEMBER_LABEL] === "run-1")!;
    expect(reloads).toEqual(expect.arrayContaining([revAgent.id, runAgent.id]));

    const reopenedRev = await openSession(revAgent.id, "rev-1");
    expect(reopenedRev?.env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");
    expect(reopenedRev?.tools.map(t => t.name)).toEqual(["team_send_message"]);

    // research.read keeps spec team intact while exposing generatedMembers and runtime states.
    const read = await readResearch({ workspaceId: "wks" }, ctx);
    expect(read.team?.members.map(m => m.id)).toEqual(["lead", "coder-a", "coder-b"]);
    expect(read.generatedMembers?.map(m => m.id)).toEqual(["rev-1", "run-1"]);
    expect(read.members.filter(m => !m.pending).map(m => m.id)).toEqual(["lead", "coder-a", "coder-b", "rev-1", "run-1"]);
    expect(read.errors).toEqual([]);

    // Parent Orchestrator message grant revocation in spec immediately blocks generated member team_send_message without reload.
    const runSend = reopenedRev!.tools.find(t => t.name === "team_send_message")!;
    expect((await runSend.execute({ toMemberId: "lead", threadId: "t1", summary: "Hi", body: "Before revoke" }, { agent: { id: revAgent.id, workspaceId: "wks" } } as never)).isError).toBeUndefined();

    const parentRestricted: ResearchTeam = {
      ...team,
      roles: team.roles.map(r => r.id === "anchor" ? { ...r, grants: [{ capability: "team.message" as const, scope: ["coder-a"] }] } : r),
    };
    await writeFile(specFile, serializeTeamConfig("research.yaml", parentRestricted));
    const blockedByParent = await runSend.execute({ toMemberId: "lead", threadId: "t1", summary: "Blocked", body: "After parent revoke" }, { agent: { id: revAgent.id, workspaceId: "wks" } } as never);
    expect(blockedByParent.isError).toBe(true);
    await writeFile(specFile, specBefore);

    // Cloned approval labels without a host-reserved agentId cannot open team tools or impersonate rev-1.
    f.addAgent({ id: "unreserved-clone", workspaceId: "wks", labels: { ...revAgent.labels } });
    expect(await openSession("unreserved-clone", "rev-1", revAgent.labels)).toBeUndefined();
    const afterClone = await readResearch({ workspaceId: "wks" }, ctx);
    expect(afterClone.members.find(m => m.id === "rev-1")?.agentId).toBe(revAgent.id);
    f.agents.splice(f.agents.findIndex(a => a.id === "unreserved-clone"), 1);

    // Workspace Load refuses colliding IDs against active generated members/roles.
    await writeFile(join(f.root, "incoming-collide.yaml"), serializeTeamConfig("incoming-collide.yaml", {
      ...team,
      members: [...team.members, { id: "REV-1", roleId: "programmer", launchSnapshot: { provider: "test", model: "m" } }],
    }));
    await expect(loadResearch({ workspaceId: "wks", path: "incoming-collide.yaml" }, ctx)).rejects.toThrow(/already exists/i);
    expect(await readFile(specFile, "utf8")).toBe(specBefore);

    // Tampered generated prompt hash or mirror manifest is refused rather than trusted silently.
    await writeFile(join(genDir, `roles/${proposalId}.${sequence}/reviewer.md`), "Tampered prompt!");
    const tamperedRead = await readResearch({ workspaceId: "wks" }, ctx);
    expect(tamperedRead.errors.join("\n")).toMatch(/differs from the host approval/i);
    expect(await openSession(revAgent.id, "rev-1")).toBeUndefined();
  });
});

describe("TASK-020 4-7. Partial failure rollback & retry, removal keeping history, reopenFailed, UI/i18n/docs", () => {
  it("rolls back partial sessions on failure keeping spec sessions alive, retries cleanly, and populates reopenFailed if reload fails", async () => {
    const { f, ctx, paseoHome, team, setFailCreateAtCount, setFailReloadFor, proposeAndSelect } = await setupPhase1Harness();
    const { proposalId } = await proposeAndSelect({}, {}, "balanced");
    await selectMemberProposal({ workspaceId: "wks", proposalId, compositionId: "economy", overrides: {} }, ctx);
    const listBefore = await readSwarmProposals({ workspaceId: "wks" }, ctx);
    const viewBefore = listBefore.proposals.find(p => p.id === proposalId)!;
    const sequence = 2;
    const selectionHash = viewBefore.kind === "members" && viewBefore.schemaVersion === 2 ? viewBefore.selectionHash! : "";

    // 3 initial spec members exist (creates = 3); fail creating the 2nd generated member (count >= 4).
    setFailCreateAtCount(4);
    await expect(approveMemberProposal({ workspaceId: "wks", proposalId, sequence, selectionHash }, ctx)).rejects.toThrow(/Approval failed/i);

    // Pre-existing spec sessions stay active; partial generated session is archived; runtime excludes failed member.
    expect(f.agents.filter(a => ["lead", "coder-a", "coder-b"].includes(a.labels[MEMBER_LABEL]!) && !a.archivedAt)).toHaveLength(3);
    expect(f.agents.filter(a => a.labels[GENERATED_LABEL] === `${proposalId}.${sequence}` && !a.archivedAt)).toHaveLength(0);
    expect(f.agents.filter(a => a.labels[GENERATED_LABEL] === `${proposalId}.${sequence}` && a.archivedAt)).toHaveLength(1);
    const failedView = (await readSwarmProposals({ workspaceId: "wks" }, ctx)).proposals.find(p => p.id === proposalId);
    expect(failedView?.kind === "members" && failedView.schemaVersion === 2 && failedView.approval).toBe("failed");
    expect((await readResearch({ workspaceId: "wks" }, ctx)).generatedMembers).toEqual([]);

    // Clear create failure and simulate reload error -> retry succeeds idempotently and returns reopenFailed IDs.
    setFailCreateAtCount(null);
    setFailReloadFor("*");
    const retried = await approveMemberProposal({ workspaceId: "wks", proposalId, sequence, selectionHash }, ctx);
    expect(retried).toEqual({ status: "approved", memberIds: ["rev-1", "run-1"], reopenFailed: ["rev-1", "run-1"] });

    // Second approve on same selection is idempotent without spawning extra sessions.
    const createsBefore = f.creates.length;
    setFailReloadFor(null);
    const idempotent = await approveMemberProposal({ workspaceId: "wks", proposalId, sequence, selectionHash }, ctx);
    expect(idempotent).toEqual({ status: "approved", memberIds: ["rev-1", "run-1"] });
    expect(f.creates).toHaveLength(createsBefore);

    // Re-selecting or approving an older sequence of an already-approved proposal is rejected.
    await expect(selectMemberProposal({ workspaceId: "wks", proposalId, compositionId: "balanced", overrides: {} }, ctx)).rejects.toThrow(/already approved/i);
    await expect(approveMemberProposal({ workspaceId: "wks", proposalId, sequence: 1, selectionHash }, ctx)).rejects.toThrow(/already approved/i);

    // Generated member removal archives only that member's session, updates status mirror, keeps history, and is idempotent.
    const revId = f.agents.find(a => a.labels[MEMBER_LABEL] === "rev-1" && !a.archivedAt)!.id;
    const runId = f.agents.find(a => a.labels[MEMBER_LABEL] === "run-1" && !a.archivedAt)!.id;
    await expect(removeGeneratedMember({ workspaceId: "wks", memberId: "rev-1" }, ctx)).resolves.toEqual({ memberId: "rev-1" });
    expect(f.agents.find(a => a.id === revId)?.archivedAt).toBeTruthy();
    expect(f.agents.find(a => a.id === runId)?.archivedAt).toBeNull();
    expect((await readResearchRuntime(f.root, team.id))?.members.some(m => m.id === "rev-1")).toBe(false);
    expect((await readResearch({ workspaceId: "wks" }, ctx)).generatedMembers?.map(m => m.id)).toEqual(["run-1"]);

    // Idempotent second removal; unknown/spec removal refused; history receipt remains.
    await expect(removeGeneratedMember({ workspaceId: "wks", memberId: "rev-1" }, ctx)).resolves.toEqual({ memberId: "rev-1" });
    await expect(removeGeneratedMember({ workspaceId: "wks", memberId: "coder-a" }, ctx)).rejects.toThrow(/unknown generated member/i);
    const genDir = join(f.root, `.agents/paseo-agent-swarm/${team.id}/generated`);
    expect(JSON.parse(await readFile(join(genDir, `${proposalId}.${sequence}.status.json`), "utf8"))).toEqual({
      status: "approved", removed: ["rev-1"],
    });
    expect(await readdir(genDir)).toEqual(expect.arrayContaining([`${proposalId}.${sequence}.json`, `${proposalId}.${sequence}.status.json`]));

    // Destroying the team retires host receipts (preventing silent re-admission if re-created) while keeping records as configured.
    const destroyed = await deleteTeam({ projectId: f.projects[0]!.id, file: ".agents/swarms/research.yaml", keepRecords: true }, ctx);
    expect(destroyed.failures).toEqual([]);
    expect(destroyed.fileFailures).toEqual([]);
    const hostDir = join(paseoHome, `plugin-data/paseo-agent-swarm/${generatedHash(f.projects[0]!.id)}/approvals/${team.id}`);
    expect(await readdir(hostDir)).toContain(`${proposalId}.${sequence}.retired.json`);

    await applyResearch({ workspaceId: "wks", team: teamFixture(), bindings: {} }, ctx);
    expect((await readResearch({ workspaceId: "wks" }, ctx)).generatedMembers).toEqual([]);
  });

  it("checks best-effort UI/docs wording, human-RPC-only isolation, and 4-language generatedMembers keys", () => {
    const reviewUi = readFileSync(resolve(__dirname, "../client/MemberProposalReview.tsx"), "utf8");
    const teamUi = readFileSync(resolve(__dirname, "../client/ResearchTeam.tsx"), "utf8");
    const overview = readFileSync(resolve(__dirname, "../OVERVIEW.md"), "utf8");
    const readme = readFileSync(resolve(__dirname, "../README.md"), "utf8");

    expect(reviewUi).toContain("researchMemberApprovalRpc");
    expect(reviewUi).toContain("generatedMembers.bestEffort");
    expect(teamUi).toContain("researchGeneratedRemoveRpc");
    expect(teamUi).toContain("generatedMembers");
    expect(overview).toMatch(/best effort/i);
    expect(readme).toMatch(/best effort.*no guarantee/i);

    for (const resource of [en, ko, ja, zh]) {
      expect(Object.keys(resource.generatedMembers).sort()).toEqual(Object.keys(en.generatedMembers).sort());
      for (const value of Object.values(resource.generatedMembers)) expect(value.trim().length).toBeGreaterThan(0);
    }
  });
});
