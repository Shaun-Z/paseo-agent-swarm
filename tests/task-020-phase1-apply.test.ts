import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { approveMemberProposal, removeGeneratedMember } from "../server/member-approvals";
import { confirmMemberMigration, memberMigrationTargets, previewMemberMigration } from "../server/member-migration";
import { confirmMemberPromotion, previewMemberPromotion } from "../server/member-promotion";
import { GENERATED_LABEL, generatedEntries, generatedHash, generatedStore, projectMigrationStore } from "../server/generated-layer";
import { previewMemberSelection, selectMemberProposal } from "../server/member-selections";
import { applyResearch, loadResearch, readResearch, readResearchRuntime, resetResearchMember } from "../server/research-team";
import { deleteTeam } from "../server/team-directory";
import { readSwarmProposals } from "../server/swarm-proposals";
import { serializeTeamConfig } from "../server/team-config";
import { teamSessionEnvironment } from "../server/team-environment";
import { en, ja, ko, zh } from "../shared/messages";
import { MODEL_GUIDE_FILE } from "../shared/model-guide";
import type { MemberSelectionEdits } from "../shared/member-proposal-v2";
import { MEMBER_LABEL, ResearchTeamSchema, TEAM_LABEL, type ResearchTeam } from "../shared/research-team";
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
        provider: "codex",
        enabled: true,
        status: "ready",
        modes: [{ id: "auto" }, { id: "auto-review" }],
        models: [{ id: "gpt-codex", label: "GPT Codex", isSelectable: true }],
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

const asEdits = (value: unknown) => value as MemberSelectionEdits;

async function submitMemberProposal(h: Awaited<ReturnType<typeof setupPhase1Harness>>) {
  const submitted = await h.proposeTool.execute(claudeProposal(), h.toolCtx(h.lead.id));
  expect(submitted.isError, submitted.text).toBeUndefined();
  return (submitted.structuredContent as { proposalId: string }).proposalId;
}

function proposalDirectoryFor(h: Awaited<ReturnType<typeof setupPhase1Harness>>) {
  return join(h.f.root, `.agents/paseo-agent-swarm/${h.team.id}/proposals`);
}

function memberView(h: Awaited<ReturnType<typeof setupPhase1Harness>>, proposals: Awaited<ReturnType<typeof readSwarmProposals>>["proposals"], proposalId: string) {
  const view = proposals.find(item => item.id === proposalId);
  if (view?.kind !== "members" || view.schemaVersion !== 2) throw new Error("member proposal missing");
  return view;
}

describe("TASK-050 entry-point mode validation", () => {
  it("rejects a catalog-listed disallowed Codex mode at member-proposal submission without a review record", async () => {
    const h = await setupPhase1Harness();
    const base = claudeProposal();
    const compositions = base.compositions.map(choice => ({ ...choice,
      members: choice.members.map((member, index) => index === 0
        ? { ...member, launchSnapshot: { provider: "codex", model: "gpt-codex", modeId: "auto-review" } }
        : member) }));
    const submitted = await h.proposeTool.execute(claudeProposal({ compositions }), h.toolCtx(h.lead.id));
    expect(submitted.isError).toBe(true);
    expect(submitted.text).toMatch(/Accepted modeId: auto\./);
    expect((await readSwarmProposals({ workspaceId: "wks" }, h.ctx)).proposals).toEqual([]);
  });
});

describe("TASK-043 editable review", () => {
  it("previews and saves edits append-only, preserves the proposal, and exposes the edited estimate", async () => {
    const h = await setupPhase1Harness();
    const proposalId = await submitMemberProposal(h);
    const directory = proposalDirectoryFor(h);
    const proposalPath = join(directory, `${proposalId}.json`);
    const proposalBefore = await readFile(proposalPath, "utf8");
    const edits = { removedMemberIds: ["run-1"], removedRoleIds: ["runner"] };
    const input = { workspaceId: "wks", proposalId, compositionId: "economy", overrides: {}, edits, expectedSequence: null };

    const preview = await previewMemberSelection({ ...input, edits: asEdits(edits) }, h.ctx);
    expect(preview.id).toBe("economy");
    expect(preview.missingMemberIds).not.toContain("run-1");
    expect(typeof preview.knownSum).toBe("number");
    expect(await readdir(directory)).not.toContain(`${proposalId}.selection.1.json`);

    const first = await selectMemberProposal({ ...input, edits: asEdits(edits) }, h.ctx);
    expect(first.sequence).toBe(1);
    expect(first.edits).toEqual(edits);
    const firstPath = join(directory, `${proposalId}.selection.1.json`);
    const firstBytes = await readFile(firstPath, "utf8");
    const firstView = memberView(h, (await readSwarmProposals({ workspaceId: "wks" }, h.ctx)).proposals, proposalId);
    expect(firstView.selection?.edits).toEqual(edits);
    expect(firstView.selectionEstimate).toEqual(preview);
    expect(await readFile(proposalPath, "utf8")).toBe(proposalBefore);

    const secondEdits = asEdits({ ...edits, roleOverrides: { reviewer: { name: "Edited Reviewer" } } });
    const second = await selectMemberProposal({ ...input, edits: secondEdits, expectedSequence: 1 }, h.ctx);
    expect(second.sequence).toBe(2);
    expect(await readFile(firstPath, "utf8")).toBe(firstBytes);
    expect(await readFile(proposalPath, "utf8")).toBe(proposalBefore);
    await expect(selectMemberProposal({ ...input, edits: secondEdits }, h.ctx)).rejects.toThrow(/latest selection changed/i);
    await expect(previewMemberSelection({ ...input, edits: secondEdits, expectedSequence: null }, h.ctx)).rejects.toThrow(/latest selection changed/i);
  });

  it("removes members and unused Roles, refuses invalid removal sets, and approves only the retained generated set", async () => {
    const h = await setupPhase1Harness();
    const proposalId = await submitMemberProposal(h);
    const directory = proposalDirectoryFor(h);
    const base = { workspaceId: "wks", proposalId, compositionId: "economy", overrides: {}, expectedSequence: null as number | null };
    await expect(previewMemberSelection({ ...base, edits: asEdits({ removedMemberIds: ["rev-1", "run-1"] }) }, h.ctx)).rejects.toThrow(/at least one member/i);
    await expect(previewMemberSelection({ ...base, edits: asEdits({ removedRoleIds: ["reviewer"] }) }, h.ctx)).rejects.toThrow(/still uses the removed Role/i);
    await expect(previewMemberSelection({ ...base, edits: asEdits({ roleOverrides: { anchor: { name: "Nope" } } }) }, h.ctx)).rejects.toThrow(/Only Roles authored in this proposal/i);
    await expect(previewMemberSelection({ ...base, edits: asEdits({ removedRoleIds: ["anchor"] }) }, h.ctx)).rejects.toThrow(/Only Roles authored in this proposal/i);
    expect(await readdir(directory)).toEqual([`${proposalId}.json`]);

    const selection = await selectMemberProposal({ ...base, edits: asEdits({ removedMemberIds: ["run-1"], removedRoleIds: ["runner"] }) }, h.ctx);
    const view = memberView(h, (await readSwarmProposals({ workspaceId: "wks" }, h.ctx)).proposals, proposalId);
    expect(view.selection?.edits).toEqual(asEdits({ removedMemberIds: ["run-1"], removedRoleIds: ["runner"] }));
    const approved = await approveMemberProposal({ workspaceId: "wks", proposalId, sequence: selection.sequence, selectionHash: view.selectionHash! }, h.ctx);
    expect(approved.memberIds).toEqual(["rev-1"]);
    expect(h.f.creates.filter(create => create.labels[MEMBER_LABEL] === "rev-1")).toHaveLength(1);
    expect(h.f.creates.filter(create => create.labels[MEMBER_LABEL] === "run-1")).toHaveLength(0);
  });

  it("edits a proposal Role name and prompt and narrows grants, then copies the edited prompt", async () => {
    const h = await setupPhase1Harness();
    const proposalId = await submitMemberProposal(h);
    const edits = asEdits({ roleOverrides: { reviewer: {
      name: "Edited Reviewer", promptBody: "Edited prompt.",
      grants: [{ capability: "files.read", scope: ["src/**"] }, { capability: "team.message", scope: ["lead"] }],
    } } });
    const selection = await selectMemberProposal({ workspaceId: "wks", proposalId, compositionId: "economy", overrides: {}, edits, expectedSequence: null }, h.ctx);
    const view = memberView(h, (await readSwarmProposals({ workspaceId: "wks" }, h.ctx)).proposals, proposalId);
    const approved = await approveMemberProposal({ workspaceId: "wks", proposalId, sequence: selection.sequence, selectionHash: view.selectionHash! }, h.ctx);
    expect(approved.memberIds).toEqual(["rev-1", "run-1"]);

    const genDir = join(h.f.root, `.agents/paseo-agent-swarm/${h.team.id}/generated`);
    expect(await readFile(join(genDir, `roles/${proposalId}.${selection.sequence}/reviewer.md`), "utf8")).toBe("Edited prompt.");
    expect(await readFile(join(genDir, `roles/${proposalId}.${selection.sequence}/runner.md`), "utf8")).toBe("Run tests in shell.");
    const store = await generatedStore(h.f.root, h.f.projects[0]!.id, h.team.id, false);
    if (!store) throw new Error("generated store missing");
    const entry = (await generatedEntries(store)).find(candidate => candidate.intent.proposalId === proposalId)!;
    const reviewer = entry.intent.roles.find(role => role.id === "reviewer")!;
    expect(reviewer.name).toBe("Edited Reviewer");
    expect(reviewer.grants).toEqual((edits as MemberSelectionEdits).roleOverrides!.reviewer!.grants);
    expect(h.f.creates.filter(create => create.labels[MEMBER_LABEL] === "rev-1" || create.labels[MEMBER_LABEL] === "run-1")).toHaveLength(2);
  });

  it("rejects widening and adding grants, including file and host scopes, and edits to configured Roles", async () => {
    const h = await setupPhase1Harness();
    const proposalId = await submitMemberProposal(h);
    const base = { workspaceId: "wks", proposalId, compositionId: "economy", overrides: {}, expectedSequence: null as number | null };
    const reviewer = claudeProposal().roles[0]!;
    const addGrant = asEdits({ roleOverrides: { reviewer: { grants: [...reviewer.grants, { capability: "shell" }] } } });
    const widenFile = asEdits({ roleOverrides: { reviewer: { grants: reviewer.grants.map(grant =>
      grant.capability === "files.read" ? { ...grant, scope: ["src/**", "lib/**"] } : grant) } } });
    const widenHost = asEdits({ roleOverrides: { reviewer: { grants: reviewer.grants.map(grant =>
      grant.capability === "web.fetch" ? { ...grant, scope: ["docs.anthropic.com", "evil.example"] } : grant) } } });
    const widenMessage = asEdits({ roleOverrides: { reviewer: { grants: reviewer.grants.map(grant =>
      grant.capability === "team.message" ? { ...grant, scope: ["lead", "other"] } : grant) } } });
    for (const edits of [addGrant, widenFile, widenHost, widenMessage]) {
      await expect(previewMemberSelection({ ...base, edits }, h.ctx)).rejects.toThrow(/narrowed or removed/i);
    }
    await expect(previewMemberSelection({ ...base, edits: asEdits({ roleOverrides: { anchor: { name: "Nope" } } }) }, h.ctx)).rejects.toThrow(/Only Roles authored in this proposal/i);
    expect(await readdir(proposalDirectoryFor(h))).toEqual([`${proposalId}.json`]);
  });

  it("applies prompt secret and size limits to edited Roles without writing a selection", async () => {
    const h = await setupPhase1Harness();
    const proposalId = await submitMemberProposal(h);
    const base = { workspaceId: "wks", proposalId, compositionId: "economy", overrides: {}, expectedSequence: null as number | null };
    await expect(previewMemberSelection({ ...base, edits: asEdits({ roleOverrides: { reviewer: { promptBody: "sk-" + "a".repeat(24) } } }) }, h.ctx))
      .rejects.toThrow(/secret/i);
    await expect(previewMemberSelection({ ...base, edits: asEdits({ roleOverrides: { reviewer: { promptBody: "x".repeat(64 * 1024 + 1) } } }) }, h.ctx))
      .rejects.toThrow(/64|invalid/i);
    const boundary = await previewMemberSelection({ ...base, edits: asEdits({ roleOverrides: { reviewer: { promptBody: "x".repeat(64 * 1024) } } }) }, h.ctx);
    expect(boundary.id).toBe("economy");
    expect(await readdir(proposalDirectoryFor(h))).toEqual([`${proposalId}.json`]);
  });

  it("recomputes route-aware cost for the retained edited members", async () => {
    const h = await setupPhase1Harness();
    const proposalId = await submitMemberProposal(h);
    await mkdir(join(h.f.root, ".agents/swarm-knowledge"), { recursive: true });
    await writeFile(join(h.f.root, MODEL_GUIDE_FILE), [
      "version: 2", "staleAfterDays: 90", "entries:",
      "  - provider: claude", "    model: claude-sonnet-4-5", "    vendor: Anthropic",
      "    strengths: [coding]", "    weaknesses: [writing]",
      "    costTier: { value: 2, basis: inferred }", "    speedTier: { value: 4, basis: inferred }",
      "    sources: []", "    verifiedAt: 2026-12-03", "",
    ].join("\n"));
    const full = await previewMemberSelection({ workspaceId: "wks", proposalId, compositionId: "economy", overrides: {}, expectedSequence: null }, h.ctx);
    const edited = await previewMemberSelection({ workspaceId: "wks", proposalId, compositionId: "economy", overrides: {},
      edits: asEdits({ removedMemberIds: ["run-1"], removedRoleIds: ["runner"] }), expectedSequence: null }, h.ctx);
    expect(full.knownSum).toBe(4);
    expect(edited.knownSum).toBe(2);
    expect(edited.missingMemberIds).toEqual([]);
    expect(edited.knowledge).toEqual([{ reference: "claude/claude-sonnet-4-5", status: "current" }]);
  });

  it("rejects edited grants above the current Orchestrator ceiling", async () => {
    const h = await setupPhase1Harness(team => ({ ...team, roles: team.roles.map(role => role.id === "anchor"
      ? { ...role, grants: [
        { capability: "swarm.propose" }, { capability: "team.message", scope: "*" },
        { capability: "files.read", scope: ["src/**", "README.md"] }, { capability: "files.write", scope: ["tests/*.ts"] },
        { capability: "web.search" }, { capability: "web.fetch", scope: ["docs.anthropic.com"] }, { capability: "shell" },
      ] }
      : role) }));
    const proposalId = await submitMemberProposal(h);
    const narrowed = { ...h.team, roles: h.team.roles.map(role => role.id === "anchor" ? { ...role, grants: [{ capability: "swarm.propose" }] } : role) };
    await applyResearch({ workspaceId: "wks", team: narrowed as typeof h.team, bindings: {} }, h.ctx);
    await expect(previewMemberSelection({ workspaceId: "wks", proposalId, compositionId: "economy", overrides: {},
      edits: asEdits({ roleOverrides: { reviewer: { name: "Edited" } } }), expectedSequence: null }, h.ctx))
      .rejects.toThrow(/exceeds the current Orchestrator Swarm grants/i);
  });

  it("rejects stale approvals and preserves earlier selection/proposal bytes", async () => {
    const h = await setupPhase1Harness();
    const proposalId = await submitMemberProposal(h);
    const directory = proposalDirectoryFor(h);
    const proposalPath = join(directory, `${proposalId}.json`);
    const proposalBefore = await readFile(proposalPath, "utf8");
    const first = await selectMemberProposal({ workspaceId: "wks", proposalId, compositionId: "economy", overrides: {},
      edits: asEdits({ removedMemberIds: ["run-1"] }), expectedSequence: null }, h.ctx);
    const firstHash = generatedHash(first);
    const firstBytes = await readFile(join(directory, `${proposalId}.selection.1.json`), "utf8");
    const second = await selectMemberProposal({ workspaceId: "wks", proposalId, compositionId: "economy", overrides: {},
      edits: asEdits({ removedMemberIds: ["run-1"], removedRoleIds: ["runner"] }), expectedSequence: 1 }, h.ctx);
    expect(second.sequence).toBe(2);
    expect(await readFile(join(directory, `${proposalId}.selection.1.json`), "utf8")).toBe(firstBytes);
    expect(await readFile(proposalPath, "utf8")).toBe(proposalBefore);
    await expect(approveMemberProposal({ workspaceId: "wks", proposalId, sequence: first.sequence, selectionHash: firstHash }, h.ctx))
      .rejects.toThrow(/latest selection changed/i);
  });

  it("exposes review edit controls, preview RPC, and all four locale keys", () => {
    const source = readFileSync(resolve(__dirname, "../client/MemberProposalReview.tsx"), "utf8");
    expect(source).toContain("researchMemberSelectionPreviewRpc");
    expect(source).toContain("TextInput");
    expect(source).toContain('accessibilityRole="checkbox"');
    expect(source).toContain("keepMember");
    expect(source).toContain("editRole");
    expect(source).toContain("removeGrant");
    expect(source).toContain("previewEdits");
    expect(source).toContain("expectedSequence: draftSequence");
    for (const [locale, resource] of Object.entries({ en, ko, ja, zh })) {
      expect(Object.keys(resource.memberProposal).sort(), locale).toEqual(Object.keys(en.memberProposal).sort());
      for (const key of ["keepMember", "keepRole", "editRole", "roleName", "rolePrompt", "scope", "scopeHint", "removeGrant", "resetRole", "previewEdits", "previewError"] as const) {
        expect(resource.memberProposal[key].trim().length, `${locale}.${key}`).toBeGreaterThan(0);
      }
    }
  });
});

async function addTestTeam(h: Awaited<ReturnType<typeof setupPhase1Harness>>, opts: {
  id: string; workspace: string; workspaceId: string; file: string; packageDir?: string;
  roles: Array<{ id: string; name: string; prompt: string }>; members: Array<{ id: string; roleId: string }>;
}) {
  const team = { version: 2 as const, id: opts.id, workspace: opts.workspace, goal: "", commonPromptFiles: [],
    orchestratorMemberId: opts.members[0]!.id,
    roles: opts.roles.map(role => ({ id: role.id, name: role.name,
      promptFiles: [opts.packageDir ? `roles/${role.id}.md` : `prompts/${role.id}.md`] })),
    members: opts.members.map(member => ({ id: member.id, roleId: member.roleId, launchSnapshot: { provider: "claude", model: "claude-sonnet-4-5", modeId: "acceptEdits" } })) };
  for (const role of opts.roles) {
    const path = opts.packageDir ? `${opts.packageDir}/roles/${role.id}.md` : `prompts/${role.id}.md`;
    await mkdir(dirname(join(h.f.root, path)), { recursive: true });
    await writeFile(join(h.f.root, path), role.prompt);
  }
  await mkdir(dirname(join(h.f.root, opts.file)), { recursive: true });
  await writeFile(join(h.f.root, opts.file), serializeTeamConfig(opts.file, team as never));
  h.f.addWorkspace({ id: opts.workspaceId, title: opts.workspace });
  await applyResearch({ workspaceId: opts.workspaceId, team: team as never, bindings: {} }, h.ctx);
  return team;
}

async function createGeneratedMembers(h: Awaited<ReturnType<typeof setupPhase1Harness>>) {
  const selected = await h.proposeAndSelect();
  const approved = await approveMemberProposal({ workspaceId: "wks", proposalId: selected.proposalId,
    sequence: selected.sequence, selectionHash: selected.selectionHash }, h.ctx);
  return { ...selected, approved };
}

function promotionRequest(workspaceId: string, members: Array<{ memberId: string; specMemberId?: string; specRoleId?: string }>) {
  return { workspaceId, members };
}

describe("TASK-042 promotion", () => {
  it("promotes an unchanged member with the same session and preserves comments, definition data and prompt", async () => {
    const h = await setupPhase1Harness();
    const created = await createGeneratedMembers(h);
    const agent = h.f.agents.find(candidate => candidate.labels[MEMBER_LABEL] === "rev-1")!;
    const createsBefore = h.f.creates.length;
    const readBefore = await readResearch({ workspaceId: "wks" }, h.ctx);
    const file = readBefore.file!;
    const path = join(h.f.root, file);
    const source = await readFile(path, "utf8");
    await writeFile(path, "# keep this team comment\n" + source);

    const request = promotionRequest("wks", [{ memberId: "rev-1" }]);
    await expect(previewMemberPromotion(promotionRequest("wks", [{ memberId: "rev-1", specMemberId: "lead" }]), h.ctx))
      .rejects.toThrow(/already exists/i);
    await expect(previewMemberPromotion(promotionRequest("wks", [{ memberId: "rev-1", specRoleId: "anchor" }]), h.ctx))
      .rejects.toThrow(/already exists/i);
    const preview = await previewMemberPromotion(request, h.ctx);
    expect(preview.items).toHaveLength(1);
    const promptPath = preview.items[0]!.promptPath;
    expect(preview.items[0]).toMatchObject({ memberId: "rev-1", keepsSession: true });
    expect(promptPath).toMatch(/(^|\/)roles\/reviewer\.md$/);
    const confirmed = await confirmMemberPromotion({ ...request, promotionId: preview.promotionId, previewHash: preview.previewHash }, h.ctx);
    expect(confirmed.memberIds).toEqual(["rev-1"]);
    expect(await readFile(join(h.f.root, promptPath), "utf8")).toBe("Review changes with file and web bounds.");

    const after = await readResearch({ workspaceId: "wks" }, h.ctx);
    expect(after.team?.roles.find(role => role.id === "reviewer")?.promptFiles).toEqual(["roles/reviewer.md"]);
    expect(after.team?.members.find(member => member.id === "rev-1")?.launchSnapshot).toEqual({ provider: "claude", model: "claude-sonnet-4-5", modeId: "acceptEdits", thinkingOptionId: "low" });
    expect(after.members.find(member => member.id === "rev-1")?.agentId).toBe(agent.id);
    expect(after.members.find(member => member.id === "rev-1")?.pending).toBe(false);
    expect(after.generatedMembers?.some(member => member.id === "rev-1")).toBe(false);
    expect(await readFile(path, "utf8")).toContain("# keep this team comment");
    expect(h.f.agents.find(candidate => candidate.id === agent.id)?.archivedAt).toBeFalsy();
    expect(h.f.creates).toHaveLength(createsBefore);
    const host = join(h.paseoHome, `plugin-data/paseo-agent-swarm/${generatedHash(h.f.projects[0]!.id)}/approvals/${h.team.id}/promotions`);
    expect(await readdir(host)).toEqual(expect.arrayContaining([`${preview.promotionId}.json`, `${preview.promotionId}.json.committed`]));
    const retry = await confirmMemberPromotion({ ...request, promotionId: preview.promotionId, previewHash: preview.previewHash }, h.ctx);
    expect(retry.memberIds).toEqual(["rev-1"]);
    expect(h.f.creates).toHaveLength(createsBefore);
    expect(await readFile(path, "utf8")).toContain("# keep this team comment");
  });

  it("gives an unselected shared-Role holder a distinct spec Role and prompt copy", async () => {
    const h = await setupPhase1Harness();
    const base = claudeProposal();
    const member = (choice: typeof base.compositions[number], index: number) => ({
      ...choice.members[index]!, id: `rev-${index + 1}`, roleId: "reviewer", name: `Reviewer ${index + 1}`,
    });
    const proposal = { ...base, roles: [base.roles[0]!],
      compositions: base.compositions.map(choice => ({ ...choice, members: [member(choice, 0), member(choice, 1)] })) };
    const submitted = await h.proposeTool.execute(proposal, h.toolCtx(h.lead.id));
    expect(submitted.isError, submitted.text).toBeUndefined();
    const proposalId = (submitted.structuredContent as { proposalId: string }).proposalId;
    const selected = await selectMemberProposal({ workspaceId: "wks", proposalId, compositionId: "economy", overrides: {} }, h.ctx);
    const view = (await readSwarmProposals({ workspaceId: "wks" }, h.ctx)).proposals.find(item => item.id === proposalId);
    if (view?.kind !== "members" || view.schemaVersion !== 2) throw new Error("member proposal missing");
    await approveMemberProposal({ workspaceId: "wks", proposalId, sequence: selected.sequence, selectionHash: view.selectionHash! }, h.ctx);

    await expect(previewMemberPromotion(promotionRequest("wks", [{ memberId: "rev-1" }]), h.ctx))
      .rejects.toThrow(/already exists or is shared/i);
    const request = promotionRequest("wks", [{ memberId: "rev-1", specRoleId: "reviewer-promoted" }]);
    const preview = await previewMemberPromotion(request, h.ctx);
    const promptPath = preview.items[0]!.promptPath;
    await mkdir(dirname(join(h.f.root, promptPath)), { recursive: true });
    await writeFile(join(h.f.root, promptPath), "conflicting prompt");
    await expect(previewMemberPromotion(request, h.ctx)).rejects.toThrow(/prompt destination already exists/i);
    await rm(join(h.f.root, promptPath));
    const confirmed = await confirmMemberPromotion({ ...request, promotionId: preview.promotionId, previewHash: preview.previewHash }, h.ctx);
    expect(confirmed.memberIds).toEqual(["rev-1"]);
    const after = await readResearch({ workspaceId: "wks" }, h.ctx);
    expect(after.team?.roles.find(role => role.id === "reviewer-promoted")?.promptFiles).toEqual(["roles/reviewer-promoted.md"]);
    expect(after.generatedMembers?.find(member => member.id === "rev-2")?.roleId).toBe("reviewer");
    expect(after.generatedMembers?.some(member => member.id === "rev-2")).toBe(true);
    expect(after.members.find(member => member.id === "rev-2")?.agentId).toBeTruthy();
    expect(await readFile(join(h.f.root, promptPath), "utf8")).toBe("Review changes with file and web bounds.");
  });

  it("promotes a renamed parent and its dependent child in the same group", async () => {
    const h = await setupPhase1Harness(team => ({
      ...team,
      spawnPolicy: { autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] },
      roles: team.roles.map(role => role.id === "anchor"
        ? { ...role, grants: [
          { capability: "swarm.propose" }, { capability: "swarm.spawn" }, { capability: "team.message", scope: "*" },
          { capability: "files.read", scope: ["src/**", "README.md"] }, { capability: "files.write", scope: ["tests/*.ts"] },
          { capability: "web.search" }, { capability: "web.fetch", scope: ["docs.anthropic.com"] }, { capability: "shell" },
        ] }
        : role),
    }));
    const base = claudeProposal();
    const proposal = { ...base, roles: base.roles.map(role => role.id === "reviewer"
      ? { ...role, grants: [...role.grants, { capability: "swarm.spawn" }] }
      : role) };
    const submitted = await h.proposeTool.execute(proposal, h.toolCtx(h.lead.id));
    expect(submitted.isError, submitted.text).toBeUndefined();
    const proposalId = (submitted.structuredContent as { proposalId: string }).proposalId;
    const selected = await selectMemberProposal({ workspaceId: "wks", proposalId, compositionId: "economy", overrides: {} }, h.ctx);
    const view = (await readSwarmProposals({ workspaceId: "wks" }, h.ctx)).proposals.find(item => item.id === proposalId);
    if (view?.kind !== "members" || view.schemaVersion !== 2) throw new Error("member proposal missing");
    await approveMemberProposal({ workspaceId: "wks", proposalId, sequence: selected.sequence, selectionHash: view.selectionHash! }, h.ctx);
    const parent = h.f.agents.find(candidate => candidate.labels[MEMBER_LABEL] === "rev-1" && !candidate.archivedAt)!;
    const parentSession = await h.openSession(parent.id, "rev-1");
    const spawn = parentSession!.tools.find(tool => tool.name === "swarm_spawn_member")!;
    const child = await spawn.execute({ memberId: "child-1", role: { id: "child-role", name: "Child", promptBody: "Child work.", grants: [] },
      launchSnapshot: { provider: "claude", model: "claude-sonnet-4-5", modeId: "acceptEdits" } }, { agent: { id: parent.id, workspaceId: "wks" } } as never);
    expect(child.isError, child.text).toBeUndefined();
    const childAgent = h.f.agents.find(candidate => candidate.labels[MEMBER_LABEL] === "child-1")!;

    const request = promotionRequest("wks", [
      { memberId: "rev-1", specMemberId: "parent-new", specRoleId: "reviewer-new" },
      { memberId: "child-1", specMemberId: "child-new", specRoleId: "child-role-new" },
    ]);
    const preview = await previewMemberPromotion(request, h.ctx);
    expect(preview.items.map(item => item.member.id).sort()).toEqual(["child-new", "parent-new"]);
    const confirmed = await confirmMemberPromotion({ ...request, promotionId: preview.promotionId, previewHash: preview.previewHash }, h.ctx);
    expect(confirmed.memberIds.sort()).toEqual(["child-new", "parent-new"]);
    const after = await readResearch({ workspaceId: "wks" }, h.ctx);
    expect(after.team?.members.map(member => member.id).sort()).toEqual(expect.arrayContaining(["child-new", "parent-new"]));
    expect(after.generatedMembers?.some(member => ["rev-1", "child-1"].includes(member.id))).toBe(false);
    expect(h.f.agents.find(candidate => candidate.id === parent.id)?.archivedAt).toBeTruthy();
    expect(h.f.agents.find(candidate => candidate.id === childAgent.id)?.archivedAt).toBeTruthy();
  });

  it("keeps a promoted parent's live child working for messages, termination and spawning", async () => {
    const h = await setupPhase1Harness(team => ({
      ...team,
      spawnPolicy: { autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] },
      roles: team.roles.map(role => role.id === "anchor"
        ? { ...role, grants: [
          { capability: "swarm.propose" }, { capability: "swarm.spawn" }, { capability: "team.message", scope: "*" },
          { capability: "files.read", scope: ["src/**", "README.md"] }, { capability: "files.write", scope: ["tests/*.ts"] },
          { capability: "web.search" }, { capability: "web.fetch", scope: ["docs.anthropic.com"] }, { capability: "shell" },
        ] }
        : role),
    }));
    const base = claudeProposal();
    const proposal = { ...base, roles: base.roles.map(role => role.id === "reviewer"
      ? { ...role, grants: [...role.grants.filter(grant => grant.capability !== "team.message"),
        { capability: "team.message", scope: "*" }, { capability: "swarm.spawn" }] }
      : role) };
    const submitted = await h.proposeTool.execute(proposal, h.toolCtx(h.lead.id));
    expect(submitted.isError, submitted.text).toBeUndefined();
    const proposalId = (submitted.structuredContent as { proposalId: string }).proposalId;
    const selected = await selectMemberProposal({ workspaceId: "wks", proposalId, compositionId: "economy", overrides: {} }, h.ctx);
    const view = (await readSwarmProposals({ workspaceId: "wks" }, h.ctx)).proposals.find(item => item.id === proposalId);
    if (view?.kind !== "members" || view.schemaVersion !== 2) throw new Error("member proposal missing");
    await approveMemberProposal({ workspaceId: "wks", proposalId, sequence: selected.sequence, selectionHash: view.selectionHash! }, h.ctx);
    const parent = h.f.agents.find(candidate => candidate.labels[MEMBER_LABEL] === "rev-1" && !candidate.archivedAt)!;
    const parentSession = await h.openSession(parent.id, "rev-1");
    const spawn = parentSession!.tools.find(tool => tool.name === "swarm_spawn_member")!;
    const child = await spawn.execute({ memberId: "child-1", role: { id: "child-role", name: "Child", promptBody: "Child work.",
      grants: [{ capability: "team.message", scope: ["rev-1"] }] },
      launchSnapshot: { provider: "claude", model: "claude-sonnet-4-5", modeId: "acceptEdits" } }, { agent: { id: parent.id, workspaceId: "wks" } } as never);
    expect(child.isError, child.text).toBeUndefined();
    const childAgent = h.f.agents.find(candidate => candidate.labels[MEMBER_LABEL] === "child-1")!;

    const request = promotionRequest("wks", [{ memberId: "rev-1" }]);
    const preview = await previewMemberPromotion(request, h.ctx);
    await confirmMemberPromotion({ ...request, promotionId: preview.promotionId, previewHash: preview.previewHash }, h.ctx);
    expect((await readResearch({ workspaceId: "wks" }, h.ctx)).members.find(member => member.id === "rev-1")?.pending).toBe(false);

    const promotedSession = await h.openSession(parent.id, "rev-1");
    expect(promotedSession?.tools.map(tool => tool.name)).toEqual(expect.arrayContaining(["team_send_message", "swarm_spawn_member", "swarm_terminate_member"]));
    const childSession = await h.openSession(childAgent.id, "child-1");
    const send = childSession?.tools.find(tool => tool.name === "team_send_message");
    const message = await send!.execute({ toMemberId: "rev-1", threadId: "child-parent", summary: "Child report", body: "Parent is still reachable." },
      { agent: { id: childAgent.id, workspaceId: "wks" } } as never);
    expect(message.isError, message.text).toBeUndefined();

    const terminate = promotedSession!.tools.find(tool => tool.name === "swarm_terminate_member")!;
    const stopped = await terminate.execute({ memberId: "child-1" }, { agent: { id: parent.id, workspaceId: "wks" } } as never);
    expect(stopped.isError, stopped.text).toBeUndefined();
    expect(h.f.agents.find(candidate => candidate.id === childAgent.id)?.archivedAt).toBeTruthy();

    const spawnAgain = promotedSession!.tools.find(tool => tool.name === "swarm_spawn_member")!;
    const next = await spawnAgain.execute({ memberId: "child-2", role: { id: "child-role-2", name: "Child 2", promptBody: "Child 2 work.", grants: [] },
      launchSnapshot: { provider: "claude", model: "claude-sonnet-4-5", modeId: "acceptEdits" } }, { agent: { id: parent.id, workspaceId: "wks" } } as never);
    expect(next.isError, next.text).toBeUndefined();
    expect(next.structuredContent).toMatchObject({ status: "spawned", memberId: "child-2" });

    h.f.addAgent({ id: "fake-parent", workspaceId: "wks", labels: { ...parent.labels } });
    expect(await h.openSession("fake-parent", "rev-1")).toBeUndefined();
    const fakeTerminate = promotedSession!.tools.find(tool => tool.name === "swarm_terminate_member")!;
    const refused = await fakeTerminate.execute({ memberId: "child-2" }, { agent: { id: "fake-parent", workspaceId: "wks" } } as never);
    expect(refused.isError).toBe(true);
    expect(h.f.agents.find(candidate => candidate.labels[MEMBER_LABEL] === "child-2" && !candidate.archivedAt)).toBeTruthy();
  });

  it("archives the promoted session on reset and reuses its replacement on the next Apply", async () => {
    const h = await setupPhase1Harness();
    await createGeneratedMembers(h);
    const oldAgent = h.f.agents.find(candidate => candidate.labels[MEMBER_LABEL] === "rev-1")!;
    const request = promotionRequest("wks", [{ memberId: "rev-1" }]);
    const preview = await previewMemberPromotion(request, h.ctx);
    await confirmMemberPromotion({ ...request, promotionId: preview.promotionId, previewHash: preview.previewHash }, h.ctx);
    expect((await readResearch({ workspaceId: "wks" }, h.ctx)).members.find(member => member.id === "rev-1")?.agentId).toBe(oldAgent.id);
    const promptPath = preview.items[0]!.promptPath;
    const originalPrompt = await readFile(join(h.f.root, promptPath), "utf8");
    await writeFile(join(h.f.root, promptPath), "Changed spec prompt.");
    expect((await readResearch({ workspaceId: "wks" }, h.ctx)).members.find(member => member.id === "rev-1")?.pending).toBe(true);
    await writeFile(join(h.f.root, promptPath), originalPrompt);

    const reset = await resetResearchMember({ workspaceId: "wks", memberId: "rev-1" }, h.ctx);
    expect(reset.agentId).not.toBe(oldAgent.id);
    expect(h.f.agents.find(agent => agent.id === oldAgent.id)?.archivedAt).toBeTruthy();
    const after = await readResearch({ workspaceId: "wks" }, h.ctx);
    expect(after.members.find(member => member.id === "rev-1")?.agentId).toBe(reset.agentId);
    expect(after.members.find(member => member.id === "rev-1")?.pending).toBe(false);
    const creates = h.f.creates.length;
    await applyResearch({ workspaceId: "wks", team: after.team as typeof h.team, bindings: {} }, h.ctx);
    expect(h.f.creates).toHaveLength(creates);
    const live = h.f.agents.filter(agent => agent.labels[MEMBER_LABEL] === "rev-1" && !agent.archivedAt);
    expect(live.map(agent => agent.id)).toEqual([reset.agentId]);
    expect(live[0]!.labels[GENERATED_LABEL]).toBeUndefined();
  });

  it.each(["configured", "promoted"] as const)("rearchives a revived %s session on Apply after a running reset", async kind => {
    const h = await setupPhase1Harness();
    const memberId = kind === "promoted" ? "rev-1" : "coder-a";
    if (kind === "promoted") {
      await createGeneratedMembers(h);
      const request = promotionRequest("wks", [{ memberId }]);
      const preview = await previewMemberPromotion(request, h.ctx);
      await confirmMemberPromotion({ ...request, promotionId: preview.promotionId, previewHash: preview.previewHash }, h.ctx);
    }
    const oldAgent = h.f.agents.find(agent => agent.labels[MEMBER_LABEL] === memberId)!;
    oldAgent.status = "running";
    const reset = await resetResearchMember({ workspaceId: "wks", memberId }, h.ctx);
    expect(oldAgent.archivedAt).toBeTruthy();
    expect(reset.agentId).not.toBe(oldAgent.id);

    // Simulate Paseo resuming the persisted old turn after the archive response.
    oldAgent.archivedAt = null;
    const read = await readResearch({ workspaceId: "wks" }, h.ctx);
    expect(read.members.find(member => member.id === memberId)).toMatchObject({ agentId: reset.agentId, staleSessionIds: [oldAgent.id] });
    const input = { workspaceId: "wks", team: ResearchTeamSchema.parse(read.team), bindings: {} };
    const priorRuntime = await readResearchRuntime(h.f.root, h.team.id);
    const originalDefinition = await readFile(join(h.f.root, read.file!), "utf8");
    const creates = h.f.creates.length;

    h.f.failArchiveFor(oldAgent.id);
    await expect(applyResearch(input, h.ctx)).rejects.toThrow("agent is busy");
    expect(oldAgent.archivedAt).toBeNull();
    expect(await readResearchRuntime(h.f.root, h.team.id)).toEqual(priorRuntime);
    expect(await readFile(join(h.f.root, read.file!), "utf8")).toBe(originalDefinition);
    expect(h.f.creates).toHaveLength(creates);

    expect((await applyResearch(input, h.ctx)).staleSessionsArchived).toEqual([oldAgent.id]);
    expect(oldAgent.archivedAt).toBeTruthy();
    expect(h.f.agents.filter(agent => agent.labels[MEMBER_LABEL] === memberId && !agent.archivedAt).map(agent => agent.id))
      .toEqual([reset.agentId]);
    expect((await applyResearch(input, h.ctx)).staleSessionsArchived).toBeUndefined();
    expect(h.f.creates).toHaveLength(creates);
  });

  it("refuses to archive unbound duplicate sessions", async () => {
    const h = await setupPhase1Harness();
    const bound = h.f.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-a")!;
    bound.archivedAt = "now";
    const duplicateA = h.f.addAgent({ id: "unbound-a", workspaceId: "wks", labels: { ...bound.labels } });
    const duplicateB = h.f.addAgent({ id: "unbound-b", workspaceId: "wks", labels: { ...bound.labels } });
    await expect(applyResearch({ workspaceId: "wks", team: h.team, bindings: {} }, h.ctx))
      .rejects.toThrow("Multiple sessions for member coder-a");
    expect([duplicateA.archivedAt, duplicateB.archivedAt]).toEqual([null, null]);
  });

  it("refuses a parent rename while a live generated child depends on it, and allows it after termination", async () => {
    const h = await setupPhase1Harness(team => ({
      ...team,
      spawnPolicy: { autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] },
      roles: team.roles.map(role => role.id === "anchor"
        ? { ...role, grants: [
          { capability: "swarm.propose" }, { capability: "swarm.spawn" }, { capability: "team.message", scope: "*" },
          { capability: "files.read", scope: ["src/**", "README.md"] }, { capability: "files.write", scope: ["tests/*.ts"] },
          { capability: "web.search" }, { capability: "web.fetch", scope: ["docs.anthropic.com"] }, { capability: "shell" },
        ] }
        : role),
    }));
    const base = claudeProposal();
    const proposal = { ...base, roles: base.roles.map(role => role.id === "reviewer"
      ? { ...role, grants: [...role.grants, { capability: "swarm.spawn" }] }
      : role) };
    const submitted = await h.proposeTool.execute(proposal, h.toolCtx(h.lead.id));
    expect(submitted.isError, submitted.text).toBeUndefined();
    const proposalId = (submitted.structuredContent as { proposalId: string }).proposalId;
    const selected = await selectMemberProposal({ workspaceId: "wks", proposalId, compositionId: "economy", overrides: {} }, h.ctx);
    const view = (await readSwarmProposals({ workspaceId: "wks" }, h.ctx)).proposals.find(item => item.id === proposalId);
    if (view?.kind !== "members" || view.schemaVersion !== 2) throw new Error("member proposal missing");
    await approveMemberProposal({ workspaceId: "wks", proposalId, sequence: selected.sequence, selectionHash: view.selectionHash! }, h.ctx);
    const parent = h.f.agents.find(candidate => candidate.labels[MEMBER_LABEL] === "rev-1" && !candidate.archivedAt)!;
    const parentSession = await h.openSession(parent.id, "rev-1");
    const spawn = parentSession!.tools.find(tool => tool.name === "swarm_spawn_member")!;
    const child = await spawn.execute({ memberId: "child-1", role: { id: "child-role", name: "Child", promptBody: "Child work.", grants: [] },
      launchSnapshot: { provider: "claude", model: "claude-sonnet-4-5", modeId: "acceptEdits" } }, { agent: { id: parent.id, workspaceId: "wks" } } as never);
    expect(child.isError, child.text).toBeUndefined();
    expect(child.structuredContent).toMatchObject({ status: "spawned", memberId: "child-1" });

    await expect(previewMemberPromotion(promotionRequest("wks", [{ memberId: "rev-1", specMemberId: "rev-renamed" }]), h.ctx))
      .rejects.toThrow(/children depend on it: child-1/i);
    const keep = await previewMemberPromotion(promotionRequest("wks", [{ memberId: "rev-1" }]), h.ctx);
    expect(keep.items[0]?.keepsSession).toBe(true);

    const terminate = parentSession!.tools.find(tool => tool.name === "swarm_terminate_member")!;
    const stopped = await terminate.execute({ memberId: "child-1" }, { agent: { id: parent.id, workspaceId: "wks" } } as never);
    expect(stopped.isError, stopped.text).toBeUndefined();
    const rename = await previewMemberPromotion(promotionRequest("wks", [{ memberId: "rev-1", specMemberId: "rev-renamed" }]), h.ctx);
    expect(rename.items[0]?.member.id).toBe("rev-renamed");
  });

  it("does not let a same-ID different agent inherit the promoted session, and keeps lifecycle on the spec member", async () => {
    const h = await setupPhase1Harness();
    await createGeneratedMembers(h);
    const promotedAgent = h.f.agents.find(candidate => candidate.labels[MEMBER_LABEL] === "rev-1")!;
    const request = promotionRequest("wks", [{ memberId: "rev-1" }]);
    await expect(previewMemberPromotion(promotionRequest("wks", [{ memberId: "rev-1", specMemberId: "lead" }]), h.ctx))
      .rejects.toThrow(/already exists/i);
    await expect(previewMemberPromotion(promotionRequest("wks", [{ memberId: "rev-1", specRoleId: "anchor" }]), h.ctx))
      .rejects.toThrow(/already exists/i);
    const preview = await previewMemberPromotion(request, h.ctx);
    await confirmMemberPromotion({ ...request, promotionId: preview.promotionId, previewHash: preview.previewHash }, h.ctx);
    const labels = { ...promotedAgent.labels };
    h.f.addAgent({ id: "fake-rev-1", workspaceId: "wks", labels });
    const fake = h.f.agents.find(candidate => candidate.id === "fake-rev-1")!;
    expect(fake).toBeDefined();

    const read = await readResearch({ workspaceId: "wks" }, h.ctx);
    expect(read.members.find(member => member.id === "rev-1")?.agentId).toBe(promotedAgent.id);
    expect(read.identities["fake-rev-1"]).toBeUndefined();
    expect(await h.openSession("fake-rev-1", "rev-1")).toBeUndefined();
    const promotedSession = await h.openSession(promotedAgent.id, "rev-1");
    const send = promotedSession?.tools.find(tool => tool.name === "team_send_message");
    expect(send).toBeDefined();
    const sent = await send!.execute({ toMemberId: "lead", threadId: "promotion", summary: "Promoted member message", body: "Still active." },
      { agent: { id: promotedAgent.id, workspaceId: "wks" } } as never);
    expect(sent.isError, sent.text).toBeUndefined();
    await expect(removeGeneratedMember({ workspaceId: "wks", memberId: "rev-1" }, h.ctx))
      .rejects.toThrow(/Spec members cannot be terminated/i);
  });

  it("renames a member by archiving the generated session and starts one new session on the next Apply", async () => {
    const h = await setupPhase1Harness();
    await createGeneratedMembers(h);
    const oldAgent = h.f.agents.find(candidate => candidate.labels[MEMBER_LABEL] === "rev-1")!;
    const createsBefore = h.f.creates.length;
    const request = promotionRequest("wks", [{ memberId: "rev-1", specMemberId: "rev-spec", specRoleId: "reviewer-spec" }]);
    const preview = await previewMemberPromotion(request, h.ctx);
    expect(preview.items[0]).toMatchObject({ memberId: "rev-1", keepsSession: false, promptPath: "roles/reviewer-spec.md" });
    const confirmed = await confirmMemberPromotion({ ...request, promotionId: preview.promotionId, previewHash: preview.previewHash }, h.ctx);
    expect(confirmed.memberIds).toEqual(["rev-spec"]);
    expect(h.f.agents.find(candidate => candidate.id === oldAgent.id)?.archivedAt).toBeTruthy();
    expect(h.f.creates).toHaveLength(createsBefore);

    const read = await readResearch({ workspaceId: "wks" }, h.ctx);
    const next = await applyResearch({ workspaceId: "wks", team: read.team as typeof h.team, bindings: {} }, h.ctx);
    expect(next.workspaceId).toBe("wks");
    const newAgent = h.f.agents.find(candidate => candidate.labels[MEMBER_LABEL] === "rev-spec" && !candidate.archivedAt)!;
    expect(newAgent.id).not.toBe(oldAgent.id);
    expect(h.f.creates).toHaveLength(createsBefore + 1);
    const after = await readResearch({ workspaceId: "wks" }, h.ctx);
    expect(after.team?.members.find(member => member.id === "rev-spec")?.roleId).toBe("reviewer-spec");
    expect(after.members.find(member => member.id === "rev-spec")?.agentId).toBe(newAgent.id);
    expect(after.members.find(member => member.id === "rev-spec")?.pending).toBe(false);
  });
  it("exposes promotion preview/confirm controls and all four locale keys", () => {
    const source = readFileSync(resolve(__dirname, "../client/MemberPromotion.tsx"), "utf8");
    expect(source).toContain("researchPromotionPreviewRpc");
    expect(source).toContain("researchPromotionConfirmRpc");
    expect(source).toContain('accessibilityRole="checkbox"');
    expect(source).toContain("promotion.preview");
    expect(source).toContain("promotion.confirm");
    expect(source).toContain("promotion.newSession");
    for (const [locale, resource] of Object.entries({ en, ko, ja, zh })) {
      expect(Object.keys(resource.promotion).sort(), locale).toEqual(Object.keys(en.promotion).sort());
      for (const key of ["start", "saveDraft", "memberId", "roleId", "preview", "member", "role", "prompt", "launch", "keepSession", "newSession", "confirm", "error"] as const) {
        expect(resource.promotion[key].trim().length, `${locale}.${key}`).toBeGreaterThan(0);
      }
    }
  });

});

function migrationRequest(target: Record<string, unknown>, members: Array<Record<string, string>>, extra: Record<string, unknown> = {}) {
  return { workspaceId: "wks", target, members, ...extra };
}

describe("TASK-045 member migration", () => {
  it("moves a generated member to a new target with preview, archived source session and explicit target Apply", async () => {
    const h = await setupPhase1Harness();
    await h.proposeAndSelect();
    const generated = await createGeneratedMembers(h);
    const sourceRead = await readResearch({ workspaceId: "wks" }, h.ctx);
    const sourceFile = join(h.f.root, sourceRead.file!);
    const sourceBefore = await readFile(sourceFile, "utf8");
    const agent = h.f.agents.find(candidate => candidate.labels[MEMBER_LABEL] === "rev-1")!;
    const createsBefore = h.f.creates.length;
    const request = migrationRequest({ kind: "new", name: "target", workspace: "target-workspace" }, [{ memberId: "rev-1" }],
      { roles: { reviewer: { messageRecipients: [] } } });
    const preview = await previewMemberMigration(request as never, h.ctx);
    expect(preview.conflicts).toEqual([]);
    expect(preview.target?.teamId).toBeTruthy();
    expect(preview.target?.file).toMatch(/^\.agents\/swarms\//);
    expect(preview.preselectedOrchestrator).toBe(true);
    expect(preview.orchestratorMemberId).toBe("rev-1");
    expect(preview.items[0]?.member.id).toBe("rev-1");
    expect(preview.roles[0]?.promptPaths.some(path => path.endsWith("reviewer.md"))).toBe(true);
    expect(preview.archives).toContainEqual({ memberId: "rev-1", agentId: agent.id });
    expect(await readFile(sourceFile, "utf8")).toBe(sourceBefore);
    expect(await readdir(join(h.f.root, ".agents/swarms"))).not.toContain(`${preview.target!.teamId}.yaml`);

    const confirmed = await confirmMemberMigration({ ...request, migrationId: preview.migrationId, previewHash: preview.previewHash! } as never, h.ctx);
    expect(confirmed.archives).toContainEqual({ memberId: "rev-1", agentId: agent.id });
    expect(confirmed.target.workspaceId).toBeTruthy();
    expect(h.f.agents.find(candidate => candidate.id === agent.id)?.archivedAt).toBeTruthy();
    expect(h.f.creates).toHaveLength(createsBefore);
    const sourceAfter = await readResearch({ workspaceId: "wks" }, h.ctx);
    expect(sourceAfter.team?.members.some(member => member.id === "rev-1")).toBe(false);
    expect(sourceAfter.generatedMembers?.some(member => member.id === "rev-1")).toBe(false);
    const targetRead = await readResearch({ workspaceId: confirmed.target.workspaceId! }, h.ctx);
    expect(targetRead.team?.members.find(member => member.id === "rev-1")?.roleId).toBe("reviewer");
    expect(targetRead.members.find(member => member.id === "rev-1")?.agentId).toBeNull();
    expect(targetRead.generatedMembers ?? []).toEqual([]);
    expect(await readFile(sourceFile, "utf8")).toBe(sourceBefore);

    const applied = await applyResearch({ workspaceId: confirmed.target.workspaceId!, team: targetRead.team as typeof h.team, bindings: {} }, h.ctx);
    expect(applied.workspaceId).toBe(confirmed.target.workspaceId);
    expect(h.f.creates).toHaveLength(createsBefore + 1);
    const targetAfterApply = await readResearch({ workspaceId: confirmed.target.workspaceId! }, h.ctx);
    expect(targetAfterApply.members.find(member => member.id === "rev-1")?.agentId).toBeTruthy();
    expect((await readResearch({ workspaceId: "wks" }, h.ctx)).members.find(member => member.id === "rev-1")).toBeUndefined();
    expect(generated.proposalId).toBeTruthy();
  });

  it("resumes from crash states after target/source publication without duplicating members or archives", async () => {
    const h = await setupPhase1Harness();
    await createGeneratedMembers(h);
    const agent = h.f.agents.find(candidate => candidate.labels[MEMBER_LABEL] === "rev-1")!;
    const request = migrationRequest({ kind: "new", name: "marker-target", workspace: "marker-workspace" }, [{ memberId: "rev-1" }],
      { roles: { reviewer: { messageRecipients: [] } } });
    const preview = await previewMemberMigration(request as never, h.ctx);
    const confirmInput = { ...request, migrationId: preview.migrationId, previewHash: preview.previewHash! };
    await confirmMemberMigration(confirmInput as never, h.ctx);
    const store = await projectMigrationStore(h.f.root, h.f.projects[0]!.id, true);
    if (!store) throw new Error("migration store missing");
    const marker = (name: string) => join(store.home, `${store.dir}/${preview.migrationId}.json.${name}`);
    await rm(marker("complete"));
    await rm(marker("target"));
    const targetRetry = await confirmMemberMigration(confirmInput as never, h.ctx);
    expect(targetRetry.migrationId).toBe(preview.migrationId);
    const target = await readResearch({ workspaceId: targetRetry.target.workspaceId! }, h.ctx);
    expect(target.team?.members.filter(member => member.id === "rev-1")).toHaveLength(1);
    expect(h.f.agents.find(candidate => candidate.id === agent.id)?.archivedAt).toBeTruthy();

    await rm(marker("complete"));
    await rm(marker("source"));
    const sourceRetry = await confirmMemberMigration(confirmInput as never, h.ctx);
    expect(sourceRetry.migrationId).toBe(preview.migrationId);
    expect((await readResearch({ workspaceId: sourceRetry.target.workspaceId! }, h.ctx)).team?.members.filter(member => member.id === "rev-1")).toHaveLength(1);
    expect(await readFile(join(h.f.root, (await readResearch({ workspaceId: "wks" }, h.ctx)).file!), "utf8")).not.toContain("rev-1");
  });

  it("refuses a target created or changed between preview and confirm", async () => {
    const h = await setupPhase1Harness();
    const request = migrationRequest({ kind: "new", name: "stomp-target", workspace: "stomp-workspace" }, [{ memberId: "coder-a" }]);
    const preview = await previewMemberMigration(request as never, h.ctx);
    expect(preview.conflicts).toEqual([]);
    await mkdir(dirname(join(h.f.root, preview.target!.file)), { recursive: true });
    await writeFile(join(h.f.root, preview.target!.file), "version: 2\n");
    await expect(confirmMemberMigration({ ...request, migrationId: preview.migrationId, previewHash: preview.previewHash! } as never, h.ctx))
      .rejects.toThrow(/changed|already exists|review|definition errors/i);
    const source = await readResearch({ workspaceId: "wks" }, h.ctx);
    expect(source.team?.members.some(member => member.id === "coder-a")).toBe(true);
  });

  it("exposes migration preview/confirm UI, archive links and all four locale keys", () => {
    const source = readFileSync(resolve(__dirname, "../client/MemberMigration.tsx"), "utf8");
    expect(source).toContain("researchMigrationPreviewRpc");
    expect(source).toContain("researchMigrationConfirmRpc");
    expect(source).toContain("researchMigrationTargetsRpc");
    expect(source).toContain('accessibilityRole="checkbox"');
    expect(source).toContain("migration.sourceScopes");
    expect(source).toContain("migration.archivedSession");
    expect(source).toContain("migration.resume");
    expect(source).toContain("result.conflicts.map");
    for (const [locale, resource] of Object.entries({ en, ko, ja, zh })) {
      expect(Object.keys(resource.migration).sort(), locale).toEqual(Object.keys(en.migration).sort());
      for (const key of Object.keys(en.migration)) {
        expect(resource.migration[key as keyof typeof resource.migration].trim().length, `${locale}.${key}`).toBeGreaterThan(0);
      }
    }
  });

  it("copies a single-file source prompt into an existing package target and keeps the source prompt resolvable", async () => {
    const h = await setupPhase1Harness();
    await addTestTeam(h, { id: "pkg-target", workspace: "pkg-target-ws", workspaceId: "wks-pkg-target",
      file: ".agents/swarms/pkg-target/swarm.yaml", packageDir: ".agents/swarms/pkg-target",
      roles: [{ id: "target-role", name: "Target Role", prompt: "Target prompt bytes" }],
      members: [{ id: "target-lead", roleId: "target-role" }] });
    const request = migrationRequest({ kind: "existing", teamId: "pkg-target" }, [{ memberId: "coder-a" }]);
    const preview = await previewMemberMigration(request as never, h.ctx);
    expect(preview.conflicts).toEqual([]);
    expect(preview.roles.find(role => role.sourceRoleId === "programmer")?.promptPaths[0]).toBe(".agents/swarms/pkg-target/roles/programmer.md");
    const confirmed = await confirmMemberMigration({ ...request, migrationId: preview.migrationId, previewHash: preview.previewHash! } as never, h.ctx);
    const target = await readResearch({ workspaceId: "wks-pkg-target" }, h.ctx);
    expect(target.errors).toEqual([]);
    const prompt = target.team?.roles.find(role => role.id === "programmer")?.promptFiles[0]!;
    expect(prompt).toBe("roles/programmer.md");
    expect(await readFile(join(h.f.root, ".agents/swarms/pkg-target/roles/programmer.md"), "utf8")).toBe("Programmer");
    await applyResearch({ workspaceId: "wks-pkg-target", team: target.team as typeof h.team, bindings: {} }, h.ctx);
    const source = await readResearch({ workspaceId: "wks" }, h.ctx);
    expect(source.errors).toEqual([]);
    expect(source.team?.members.some(member => member.id === "coder-a")).toBe(false);
    expect(source.team?.roles.some(role => role.id === "programmer")).toBe(true);
    expect(confirmed.target.workspaceId).toBe("wks-pkg-target");
  });

  it("copies package-source prompts into a new and an existing single-file target with resolvable paths", async () => {
    const h = await setupPhase1Harness();
    await addTestTeam(h, { id: "pkg-source", workspace: "pkg-source-ws", workspaceId: "wks-pkg", file: ".agents/swarms/pkg-source/swarm.yaml",
      packageDir: ".agents/swarms/pkg-source", roles: [{ id: "pkg-role", name: "Package Role", prompt: "Package prompt bytes" }],
      members: [{ id: "pkg-lead", roleId: "pkg-role" }, { id: "pkg-a", roleId: "pkg-role" }, { id: "pkg-b", roleId: "pkg-role" }] });
    const newTarget = migrationRequest({ kind: "new", name: "pkg-new", workspace: "pkg-new-ws" }, [{ memberId: "pkg-a" }]);
    (newTarget as { workspaceId: string }).workspaceId = "wks-pkg";
    const preview = await previewMemberMigration(newTarget as never, h.ctx);
    expect(preview.conflicts).toEqual([]);
    expect(preview.roles[0]?.promptPaths[0]).toMatch(/roles\/pkg-new\/pkg-role\.md$/);
    const confirmed = await confirmMemberMigration({ ...newTarget, migrationId: preview.migrationId, previewHash: preview.previewHash! } as never, h.ctx);
    const target = await readResearch({ workspaceId: confirmed.target.workspaceId! }, h.ctx);
    const targetPrompt = target.team?.roles.find(role => role.id === "pkg-role")?.promptFiles[0]!;
    expect(await readFile(join(h.f.root, targetPrompt), "utf8")).toBe("Package prompt bytes");
    const applied = await applyResearch({ workspaceId: confirmed.target.workspaceId!, team: target.team as typeof h.team, bindings: {} }, h.ctx);
    expect(applied.workspaceId).toBe(confirmed.target.workspaceId);
    const source = await readResearch({ workspaceId: "wks-pkg" }, h.ctx);
    expect(source.errors).toEqual([]);
    expect(source.team?.roles.some(role => role.id === "pkg-role")).toBe(true);

    const single = await addTestTeam(h, { id: "single-target", workspace: "single-target-ws", workspaceId: "wks-single",
      file: ".agents/swarms/single-target.yaml", roles: [{ id: "single-role", name: "Single Role", prompt: "Single prompt" }],
      members: [{ id: "single-lead", roleId: "single-role" }] });
    const existing = migrationRequest({ kind: "existing", teamId: "single-target" }, [{ memberId: "pkg-b" }]);
    (existing as { workspaceId: string }).workspaceId = "wks-pkg";
    const existingPreview = await previewMemberMigration(existing as never, h.ctx);
    expect(existingPreview.conflicts).toEqual([]);
    const existingConfirmed = await confirmMemberMigration({ ...existing, migrationId: existingPreview.migrationId, previewHash: existingPreview.previewHash! } as never, h.ctx);
    const existingTarget = await readResearch({ workspaceId: "wks-single" }, h.ctx);
    const existingPrompt = existingTarget.team?.roles.find(role => role.id === "pkg-role")?.promptFiles[0]!;
    expect(existingPrompt).toMatch(/roles\/single-target\/pkg-role\.md$/);
    expect(await readFile(join(h.f.root, existingPrompt), "utf8")).toBe("Package prompt bytes");
    await applyResearch({ workspaceId: "wks-single", team: existingTarget.team as typeof h.team, bindings: {} }, h.ctx);
    const sourceAfter = await readResearch({ workspaceId: "wks-pkg" }, h.ctx);
    expect(sourceAfter.errors).toEqual([]);
    expect(sourceAfter.team?.members.some(member => member.id === "pkg-b")).toBe(false);
    expect(single.members.some(member => member.id === "single-lead")).toBe(true);
  });

  it("moves grouped generated parents and live dependents together without leaving an orphan", async () => {
    const h = await setupPhase1Harness(team => ({
      ...team,
      spawnPolicy: { autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] },
      roles: team.roles.map(role => role.id === "anchor"
        ? { ...role, grants: [{ capability: "swarm.propose" }, { capability: "swarm.spawn" }, { capability: "team.message", scope: "*" },
          { capability: "files.read", scope: ["src/**", "README.md"] }, { capability: "files.write", scope: ["tests/*.ts"] },
          { capability: "web.search" }, { capability: "web.fetch", scope: ["docs.anthropic.com"] }, { capability: "shell" }] }
        : role),
    }));
    const base = claudeProposal();
    const proposal = { ...base, roles: base.roles.map(role => role.id === "reviewer"
      ? { ...role, grants: [...role.grants, { capability: "swarm.spawn" }] }
      : role) };
    const submitted = await h.proposeTool.execute(proposal, h.toolCtx(h.lead.id));
    expect(submitted.isError, submitted.text).toBeUndefined();
    const proposalId = (submitted.structuredContent as { proposalId: string }).proposalId;
    const selected = await selectMemberProposal({ workspaceId: "wks", proposalId, compositionId: "economy", overrides: {} }, h.ctx);
    const view = (await readSwarmProposals({ workspaceId: "wks" }, h.ctx)).proposals.find(item => item.id === proposalId);
    if (view?.kind !== "members" || view.schemaVersion !== 2) throw new Error("member proposal missing");
    await approveMemberProposal({ workspaceId: "wks", proposalId, sequence: selected.sequence, selectionHash: view.selectionHash! }, h.ctx);
    const parent = h.f.agents.find(candidate => candidate.labels[MEMBER_LABEL] === "rev-1" && !candidate.archivedAt)!;
    const parentSession = await h.openSession(parent.id, "rev-1");
    const spawn = parentSession!.tools.find(tool => tool.name === "swarm_spawn_member")!;
    const child = await spawn.execute({ memberId: "child-1", role: { id: "child-role", name: "Child", promptBody: "Child work.", grants: [] },
      launchSnapshot: { provider: "claude", model: "claude-sonnet-4-5", modeId: "acceptEdits" } }, { agent: { id: parent.id, workspaceId: "wks" } } as never);
    expect(child.isError, child.text).toBeUndefined();
    const childAgent = h.f.agents.find(candidate => candidate.labels[MEMBER_LABEL] === "child-1" && !candidate.archivedAt)!;
    const partial = await previewMemberMigration(migrationRequest({ kind: "new", name: "family-partial", workspace: "family-partial" },
      [{ memberId: "rev-1" }], { roles: { reviewer: { messageRecipients: [] } } }) as never, h.ctx);
    expect(partial.conflicts.join("\n")).toMatch(/Move or terminate live descendant child-1/i);
    const request = migrationRequest({ kind: "new", name: "family-target", workspace: "family-workspace" },
      [{ memberId: "rev-1" }, { memberId: "child-1" }], { roles: { reviewer: { messageRecipients: [] } } });
    const preview = await previewMemberMigration(request as never, h.ctx);
    expect(preview.conflicts).toEqual([]);
    expect(preview.archives).toEqual(expect.arrayContaining([{ memberId: "rev-1", agentId: parent.id }, { memberId: "child-1", agentId: childAgent.id }]));
    const confirmed = await confirmMemberMigration({ ...request, migrationId: preview.migrationId, previewHash: preview.previewHash! } as never, h.ctx);
    expect(confirmed.archives).toHaveLength(2);
    expect(h.f.agents.find(candidate => candidate.id === parent.id)?.archivedAt).toBeTruthy();
    expect(h.f.agents.find(candidate => candidate.id === childAgent.id)?.archivedAt).toBeTruthy();
    const target = await readResearch({ workspaceId: confirmed.target.workspaceId! }, h.ctx);
    expect(target.team?.members.map(member => member.id).sort()).toEqual(expect.arrayContaining(["child-1", "rev-1"]));
    expect((await readResearch({ workspaceId: "wks" }, h.ctx)).generatedMembers?.map(member => member.id)).toEqual(["run-1"]);
  });

  it("narrows wildcard team.message to migrated teammates instead of granting target-wide access", async () => {
    const h = await setupPhase1Harness(team => ({ ...team, roles: team.roles.map(role => role.id === "programmer"
      ? { ...role, grants: [{ capability: "team.message", scope: "*" }] }
      : role) }));
    const request = migrationRequest({ kind: "new", name: "wildcard-target", workspace: "wildcard-workspace" },
      [{ memberId: "coder-a" }, { memberId: "coder-b" }]);
    const preview = await previewMemberMigration(request as never, h.ctx);
    expect(preview.conflicts).toEqual([]);
    const role = preview.roles.find(item => item.sourceRoleId === "programmer")!;
    const message = role.role.grants?.find(grant => grant.capability === "team.message");
    expect(message && "scope" in message ? message.scope : undefined).toEqual(["coder-a", "coder-b"]);
    expect(role.allowedRecipients.sort()).toEqual(["coder-a", "coder-b"]);
  });

  it("flags missing named team.message recipients, narrows the source scope and keeps grants from widening", async () => {
    const h = await setupPhase1Harness(team => ({ ...team, roles: team.roles.map(role => role.id === "programmer"
      ? { ...role, grants: [{ capability: "team.message", scope: ["lead", "coder-a"] }] }
      : role) }));
    const target = { kind: "new", name: "scope-target", workspace: "scope-workspace" };
    const unnamed = await previewMemberMigration(migrationRequest(target, [{ memberId: "coder-a" }]) as never, h.ctx);
    expect(unnamed.roles.find(role => role.sourceRoleId === "programmer")?.missingRecipients).toContain("lead");
    expect(unnamed.conflicts.join("\n")).toMatch(/missing from the target: lead/i);
    const request = migrationRequest(target, [{ memberId: "coder-a" }], { roles: { programmer: { messageRecipients: ["coder-a"] } } });
    const preview = await previewMemberMigration(request as never, h.ctx);
    expect(preview.conflicts).toEqual([]);
    const rolePreview = preview.roles.find(role => role.sourceRoleId === "programmer")!;
    expect(rolePreview.role.grants).toContainEqual({ capability: "team.message", scope: ["coder-a"] });
    expect(preview.sourceScopeChanges).toContainEqual({ roleId: "programmer", recipientsRemoved: ["coder-a"] });
    await confirmMemberMigration({ ...request, migrationId: preview.migrationId, previewHash: preview.previewHash! } as never, h.ctx);
    const source = await readResearch({ workspaceId: "wks" }, h.ctx);
    expect(source.team?.roles.find(role => role.id === "programmer")?.grants).toContainEqual({ capability: "team.message", scope: ["lead"] });
    const targetRead = await readResearch({ workspaceId: (await memberMigrationTargets({ workspaceId: "wks" }, h.ctx)).targets.find(item => item.teamId === preview.target!.teamId)!.workspaceId! }, h.ctx);
    expect(targetRead.team?.roles.find(role => role.id === "programmer")?.grants).toContainEqual({ capability: "team.message", scope: ["coder-a"] });
  });

  it("moves into an existing target with explicit member/Role renames and leaves target sessions untouched", async () => {
    const h = await setupPhase1Harness();
    h.f.addWorkspace({ id: "wks-target", title: "target" });
    const targetTeam = { ...teamFixture(), id: "target-team", workspace: "target" };
    await applyResearch({ workspaceId: "wks-target", team: targetTeam, bindings: {} }, h.ctx);
    const targetBefore = await readResearch({ workspaceId: "wks-target" }, h.ctx);
    const targetAgent = h.f.agents.find(candidate => candidate.labels[MEMBER_LABEL] === "coder-a" &&
      candidate.workspaceId === "wks-target" && !candidate.archivedAt)!;
    const sourceAgent = h.f.agents.find(candidate => candidate.labels[MEMBER_LABEL] === "coder-a" && candidate.workspaceId === "wks")!;
    const collision = await previewMemberMigration(migrationRequest({ kind: "existing", teamId: "target-team" }, [{ memberId: "coder-a" }]) as never, h.ctx);
    expect(collision.conflicts.join("\n")).toMatch(/coder-a already exists|Role ID programmer already exists/i);

    const request = migrationRequest({ kind: "existing", teamId: "target-team" },
      [{ memberId: "coder-a", targetMemberId: "coder-migrated" }],
      { roles: { programmer: { targetRoleId: "programmer-target" } } });
    const preview = await previewMemberMigration(request as never, h.ctx);
    expect(preview.conflicts).toEqual([]);
    expect(preview.target?.workspaceId).toBe("wks-target");
    const confirmed = await confirmMemberMigration({ ...request, migrationId: preview.migrationId, previewHash: preview.previewHash! } as never, h.ctx);
    expect(confirmed.target.workspaceId).toBe("wks-target");
    expect(h.f.agents.find(candidate => candidate.id === targetAgent.id)?.archivedAt).toBeFalsy();
    expect(h.f.agents.find(candidate => candidate.id === sourceAgent.id)?.archivedAt).toBeTruthy();
    expect(h.f.agents.find(candidate => candidate.labels[MEMBER_LABEL] === "coder-migrated" && !candidate.archivedAt)).toBeUndefined();
    const target = await readResearch({ workspaceId: "wks-target" }, h.ctx);
    expect(target.members.find(member => member.id === "coder-a")?.agentId).toBe(targetAgent.id);
    expect(target.team?.members.find(member => member.id === "coder-migrated")?.roleId).toBe("programmer-target");
    expect(target.members.find(member => member.id === "coder-migrated")?.agentId).toBeNull();
    expect(target.team?.roles.some(role => role.id === "programmer")).toBe(true);
    const prompt = target.team?.roles.find(role => role.id === "programmer-target")?.promptFiles[0];
    expect(prompt).toBeTruthy();
    expect(await readFile(join(h.f.root, prompt!), "utf8")).toBe("Programmer");
    expect(targetBefore.team?.members.some(member => member.id === "coder-a")).toBe(true);
  });

  it("does not archive prematurely and resumes an interrupted archive with the same migration ID", async () => {
    const h = await setupPhase1Harness();
    await createGeneratedMembers(h);
    const agent = h.f.agents.find(candidate => candidate.labels[MEMBER_LABEL] === "rev-1")!;
    const request = migrationRequest({ kind: "new", name: "retry-target", workspace: "retry-workspace" }, [{ memberId: "rev-1" }],
      { roles: { reviewer: { messageRecipients: [] } } });
    const preview = await previewMemberMigration(request as never, h.ctx);
    expect(preview.conflicts).toEqual([]);
    h.f.failArchiveFor(agent.id);
    await expect(confirmMemberMigration({ ...request, migrationId: preview.migrationId, previewHash: preview.previewHash! } as never, h.ctx))
      .rejects.toThrow(/busy|archive|could not be archived/i);
    expect(h.f.agents.find(candidate => candidate.id === agent.id)?.archivedAt).toBeFalsy();
    const pending = await memberMigrationTargets({ workspaceId: "wks" }, h.ctx);
    expect(pending.pending.some(record => record.preview.migrationId === preview.migrationId)).toBe(true);

    const retry = await confirmMemberMigration({ ...request, migrationId: preview.migrationId, previewHash: preview.previewHash! } as never, h.ctx);
    expect(retry.migrationId).toBe(preview.migrationId);
    expect(h.f.agents.find(candidate => candidate.id === agent.id)?.archivedAt).toBeTruthy();
    const target = await readResearch({ workspaceId: retry.target.workspaceId! }, h.ctx);
    expect(target.team?.members.filter(member => member.id === "rev-1")).toHaveLength(1);
    expect(await memberMigrationTargets({ workspaceId: "wks" }, h.ctx)).toMatchObject({ pending: [] });
  });

  it("refuses same-Swarm, used-Workspace, Orchestrator-without-replacement and target-ID collisions", async () => {
    const h = await setupPhase1Harness();
    const same = await previewMemberMigration(migrationRequest({ kind: "existing", teamId: h.team.id }, [{ memberId: "coder-a" }]) as never, h.ctx);
    expect(same.conflicts.join("\n")).toMatch(/Choose a different Swarm/i);
    const used = await previewMemberMigration(migrationRequest({ kind: "new", name: "target", workspace: "research" }, [{ memberId: "coder-a" }]) as never, h.ctx);
    expect(used.conflicts.join("\n")).toMatch(/unused Workspace title/i);
    const orchestrator = await previewMemberMigration(migrationRequest({ kind: "new", name: "target", workspace: "orchestrator-target" }, [{ memberId: "lead" }]) as never, h.ctx);
    expect(orchestrator.conflicts.join("\n")).toMatch(/remaining spec member as the source Orchestrator/i);
    const duplicate = await previewMemberMigration(migrationRequest({ kind: "new", name: "target", workspace: "duplicate-target" },
      [{ memberId: "coder-a", targetMemberId: "same" }, { memberId: "coder-b", targetMemberId: "same" }]) as never, h.ctx);
    expect(duplicate.conflicts.join("\n")).toMatch(/already exists in the target/i);
  });

  it("moves a spec member into a new target and copies its Role prompt while the source keeps the shared Role", async () => {
    const h = await setupPhase1Harness();
    const sourceRead = await readResearch({ workspaceId: "wks" }, h.ctx);
    const oldAgent = h.f.agents.find(candidate => candidate.labels[MEMBER_LABEL] === "coder-a")!;
    const createsBefore = h.f.creates.length;
    const request = migrationRequest({ kind: "new", name: "target-spec", workspace: "target-spec-workspace" }, [{ memberId: "coder-a" }]);
    const preview = await previewMemberMigration(request as never, h.ctx);
    expect(preview.conflicts).toEqual([]);
    expect(preview.items[0]?.member.id).toBe("coder-a");
    expect(preview.preselectedOrchestrator).toBe(true);
    expect(preview.roles.find(role => role.sourceRoleId === "programmer")?.promptPaths[0]).toContain("programmer.md");
    expect(preview.sourceRolesRemoved).not.toContain("programmer"); // coder-b still uses it
    const confirmed = await confirmMemberMigration({ ...request, migrationId: preview.migrationId, previewHash: preview.previewHash! } as never, h.ctx);
    expect(confirmed.archives).toContainEqual({ memberId: "coder-a", agentId: oldAgent.id });
    expect(h.f.agents.find(candidate => candidate.id === oldAgent.id)?.archivedAt).toBeTruthy();
    expect(h.f.creates).toHaveLength(createsBefore);
    const sourceAfter = await readResearch({ workspaceId: "wks" }, h.ctx);
    expect(sourceAfter.team?.members.some(member => member.id === "coder-a")).toBe(false);
    expect(sourceAfter.team?.roles.some(role => role.id === "programmer")).toBe(true);
    const target = await readResearch({ workspaceId: confirmed.target.workspaceId! }, h.ctx);
    expect(target.team?.members.find(member => member.id === "coder-a")?.roleId).toBe("programmer");
    const rolePrompt = target.team?.roles.find(role => role.id === "programmer")?.promptFiles[0];
    expect(rolePrompt).toBeTruthy();
    expect(await readFile(join(h.f.root, rolePrompt!), "utf8")).toBe("Programmer");
  });
});
