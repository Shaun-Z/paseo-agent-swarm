import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeLimits, GENERATED_LABEL, generatedEntries, generatedHash, generatedPromptFile, generatedStore, type GeneratedIntent } from "../server/generated-layer";
import { applyGeneratedIntent, generatedMemberProfile } from "../server/generated-members";
import { applyResearch, readResearch, researchContext, withProjectWriteLock } from "../server/research-team";
import { MemberSelectionSchema } from "../shared/generated-receipt";
import { teamSessionEnvironment } from "../server/team-environment";
import { en, ja, ko, zh } from "../shared/messages";
import { MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import type { SwarmGrant } from "../shared/swarm-grants";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const originalPaseoHome = process.env.PASEO_HOME;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  if (originalPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = originalPaseoHome;
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

function claudeCatalog() {
  return {
    entries: [
      {
        provider: "test",
        enabled: true,
        status: "ready",
        modes: [{ id: "plan" }, { id: "ask" }],
        models: [{ id: "m", label: "M", isSelectable: true, thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }],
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
        modes: [{ id: "default", label: "Default" }, { id: "acceptEdits", label: "Accept Edits" }],
        models: [{
          id: "claude-sonnet-4-5",
          label: "Sonnet 4.5",
          isSelectable: true,
          defaultThinkingOptionId: "medium",
          thinkingOptions: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }],
        }],
      },
    ],
  };
}

function twoClaudeProposal() {
  return {
    title: "Add Claude preflight pair",
    rationale: "Need bounded reviewer and runner.",
    recommendedCompositionId: "economy",
    roles: [
      {
        id: "reviewer",
        name: "Reviewer",
        promptBody: "Review changes carefully.",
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
        name: "Runner",
        promptBody: "Run test commands.",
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
        rationale: "Two Claude members on low/medium.",
        members: [
          { id: "rev-1", roleId: "reviewer", knowledgeRefs: ["claude/claude-sonnet-4-5"], launchSnapshot: { provider: "claude", model: "claude-sonnet-4-5", modeId: "acceptEdits", thinkingOptionId: "low" } },
          { id: "run-1", roleId: "runner", knowledgeRefs: ["claude/claude-sonnet-4-5"], launchSnapshot: { provider: "claude", model: "claude-sonnet-4-5", modeId: "default", thinkingOptionId: "medium" } },
        ],
      },
      {
        id: "balanced",
        label: "Balanced",
        tier: "balanced",
        rationale: "Higher thinking effort.",
        members: [
          { id: "rev-1", roleId: "reviewer", knowledgeRefs: ["claude/claude-sonnet-4-5"], launchSnapshot: { provider: "claude", model: "claude-sonnet-4-5", modeId: "acceptEdits", thinkingOptionId: "high" } },
          { id: "run-1", roleId: "runner", knowledgeRefs: ["claude/claude-sonnet-4-5"], launchSnapshot: { provider: "claude", model: "claude-sonnet-4-5", modeId: "default", thinkingOptionId: "high" } },
        ],
      },
    ],
  };
}

async function setupHarness(commandsBehavior: (memberId: string | undefined, phase: "pre" | "post", agentId: string) => Promise<{ commands: unknown[]; error: string | null }>) {
  const f = await createServerFixture();
  cleanups.push(f.cleanup);
  const paseoHome = await realpath(await mkdtemp(join(tmpdir(), "paseo-home-024-")));
  cleanups.push(() => rm(paseoHome, { recursive: true, force: true }));
  process.env.PASEO_HOME = paseoHome;

  f.setProvidersSnapshot(claudeCatalog());
  await mkdir(join(f.root, "prompts"), { recursive: true });
  await writeFile(join(f.root, "prompts/common.md"), "Common");
  await writeFile(join(f.root, "prompts/anchor.md"), "Anchor");
  await writeFile(join(f.root, "prompts/programmer.md"), "Programmer");

  const reloaded = new Set<string>();
  const commandCalls: Array<{ agentId: string; memberId: string | undefined; phase: "pre" | "post" }> = [];
  const baseAgentRef = f.ctx.paseo.agents.ref;
  const wrappedPaseo = {
    ...f.ctx.paseo,
    agents: {
      ...f.ctx.paseo.agents,
      ref: (id: string) => ({
        ...baseAgentRef(id),
        reload: async () => { reloaded.add(id); return {}; },
        commands: async () => {
          const agent = f.agents.find(entry => entry.id === id);
          const memberId = agent?.labels[MEMBER_LABEL];
          const phase = reloaded.has(id) ? "post" : "pre";
          commandCalls.push({ agentId: id, memberId, phase });
          return commandsBehavior(memberId, phase, id);
        },
      }),
    },
  };
  const ctx = { ...f.ctx, paseo: wrappedPaseo } as typeof f.ctx;
  const team = teamFixture();
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, ctx);
  const store = (await generatedStore(f.root, f.projects[0]!.id, team.id, true))!;
  const proposalId = randomUUID();
  const sequence = 1;
  const key = `${proposalId}.${sequence}`;
  const spec = twoClaudeProposal();
  const revRole = spec.roles[0]!;
  const runRole = spec.roles[1]!;
  const revGrants = revRole.grants as SwarmGrant[];
  const runGrants = runRole.grants as SwarmGrant[];
  const revLaunch = { provider: "claude", model: "claude-sonnet-4-5", modeId: "acceptEdits", thinkingOptionId: "low" };
  const runLaunch = { provider: "claude", model: "claude-sonnet-4-5", modeId: "default", thinkingOptionId: "medium" };
  const prompts = new Map<string, string>([
    ["reviewer", revRole.promptBody],
    ["runner", runRole.promptBody],
  ]);
  const selection = MemberSelectionSchema.parse({
    proposalId,
    sequence,
    compositionId: "economy",
    overrides: {},
    createdAt: new Date().toISOString(),
  });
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
    roles: [
      { id: "reviewer", name: "Reviewer", promptFiles: [generatedPromptFile(store, "reviewer", key)], promptHash: generatedHash(revRole.promptBody), grants: revGrants },
      { id: "runner", name: "Runner", promptFiles: [generatedPromptFile(store, "runner", key)], promptHash: generatedHash(runRole.promptBody), grants: runGrants },
    ],
    members: [
      await generatedMemberProfile(ctx.paseo, { id: "rev-1", name: "rev-1", roleId: "reviewer" }, revLaunch, revGrants),
      await generatedMemberProfile(ctx.paseo, { id: "run-1", name: "run-1", roleId: "runner" }, runLaunch, runGrants),
    ],
  };

  const applyPair = () => withProjectWriteLock(f.root, async () => {
    const context = await researchContext({ workspaceId: "wks" }, ctx.paseo);
    const activeStore = (await generatedStore(f.root, f.projects[0]!.id, team.id, true))!;
    const history = await generatedEntries(activeStore);
    return applyGeneratedIntent(context, ctx.paseo, activeStore, intent, prompts, history);
  });

  return { f, ctx, paseoHome, team, proposalId, sequence, commandCalls, reloaded, applyPair };
}

describe("TASK-024 1. claudeLimits omits --restricted while preserving other best-effort flags", () => {
  it("omits restricted from extraArgs while preserving strict MCP, no-chrome, disable-slash-commands, tools, denies, and connector opt-out", () => {
    const noShell = claudeLimits([
      { capability: "files.read", scope: ["src/**"] },
      { capability: "files.write", scope: ["tests/*.ts"] },
      { capability: "web.search" },
      { capability: "web.fetch", scope: ["docs.anthropic.com"] },
    ]);
    expect("restricted" in (noShell.options.extraArgs as Record<string, unknown>)).toBe(false);
    expect(noShell.options.extraArgs).toEqual({
      "strict-mcp-config": null,
      "no-chrome": null,
      "disable-slash-commands": null,
      tools: "Read,Edit,Write,WebSearch,WebFetch",
    });
    expect(noShell.options.disallowedTools).toEqual(["Agent", "Task", "PowerShell", "Bash"]);
    expect(noShell.env).toEqual({ ENABLE_CLAUDEAI_MCP_SERVERS: "false" });

    const withShell = claudeLimits([{ capability: "shell" }]);
    expect("restricted" in (withShell.options.extraArgs as Record<string, unknown>)).toBe(false);
    expect(withShell.options.extraArgs.tools).toBe("Bash");
    expect(withShell.options.disallowedTools).toEqual(["Agent", "Task", "PowerShell"]);
  });
});

describe("TASK-024 2. Idle commands() start preflight, scoped rollback, sanitization, and retry", () => {
  it("rolls back on non-null commands() error payload without echoing raw provider text or secrets, and retries idempotently", async () => {
    const rawSecret = "sk-ant-api03-RawStderrSecretNeverEcho1234567890";
    let failMode: "exit1" | "pass" = "exit1";
    const h = await setupHarness(async (memberId) => {
      if (failMode === "exit1" && memberId === "run-1") {
        return {
          commands: [],
          error: `bypassPermissions not supported in restricted mode; exited with code 1 ${rawSecret}`,
        };
      }
      return { commands: [{ name: "help" }], error: null };
    });

    const specPath = join(h.f.root, ".agents/swarms/research.yaml");
    const specBefore = await readFile(specPath, "utf8");

    // Pre-commit commands() error payload fails approval cleanly without leaking raw text/secrets.
    const err = await h.applyPair().catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/Generated member run-1: Claude exited with code 1\./);
    expect((err as Error).message).not.toContain("bypassPermissions");
    expect((err as Error).message).not.toContain("restricted mode");
    expect((err as Error).message).not.toContain(rawSecret);
    expect(h.f.sends).toEqual([]); // Idle preflight sent zero prompts.

    // Scoped rollback archived both generated candidates, kept spec sessions live, and marked failed.
    const specSessions = h.f.agents.filter(a => ["lead", "coder-a", "coder-b"].includes(a.labels[MEMBER_LABEL]!));
    expect(specSessions.every(a => !a.archivedAt)).toBe(true);
    const key = `${h.proposalId}.${h.sequence}`;
    const genAttempt1 = h.f.agents.filter(a => a.labels[GENERATED_LABEL] === key);
    expect(genAttempt1).toHaveLength(2);
    expect(genAttempt1.every(a => Boolean(a.archivedAt))).toBe(true);
    expect(await readFile(specPath, "utf8")).toBe(specBefore);

    const hostDir = join(h.paseoHome, `plugin-data/paseo-agent-swarm/${generatedHash(h.f.projects[0]!.id)}/approvals/${h.team.id}`);
    expect(await readdir(hostDir)).toContain(`${key}.failed.json`);
    expect(await readdir(hostDir)).not.toContain(`${key}.approved.json`);
    const store = await generatedStore(h.f.root, h.f.projects[0]!.id, h.team.id, false);
    const entry = (await generatedEntries(store!)).find(candidate => candidate.key === key);
    expect(entry?.status).toBe("failed");

    // Retry after fix succeeds idempotently, verifying pre-commit and post-reload commands() both run with zero prompts.
    failMode = "pass";
    h.commandCalls.length = 0;
    const retry = await h.applyPair();
    expect(retry).toEqual({ status: "approved", memberIds: ["rev-1", "run-1"] });
    expect(h.f.sends).toEqual([]);
    expect(h.commandCalls.filter(c => c.phase === "pre").map(c => c.memberId)).toEqual(["rev-1", "run-1"]);
    expect(h.commandCalls.filter(c => c.phase === "post").map(c => c.memberId).sort()).toEqual(["rev-1", "run-1"]);
    expect(await readdir(hostDir)).toContain(`${key}.approved.json`);
    expect((await readResearch({ workspaceId: "wks" }, h.ctx)).generatedMembers?.map(m => m.id)).toEqual(["rev-1", "run-1"]);
  });

  it("handles rejected commands(), timeout payloads without echoing secrets, and post-reload commands() failure as reopenFailed", async () => {
    const token = "ghp_RawSecretNeverEcho1234567890";
    let mode: "timeout" | "throw" | "post-fail" = "timeout";
    const h = await setupHarness(async (memberId, phase) => {
      if (mode === "timeout" && phase === "pre" && memberId === "rev-1") {
        return { commands: [], error: `Provider start timed out after 5000ms (${token})` };
      }
      if (mode === "throw" && phase === "pre" && memberId === "rev-1") {
        throw new Error(`Unexpected stderr /etc/shadow ${token}`);
      }
      if (mode === "post-fail" && phase === "post" && memberId === "run-1") {
        return { commands: [], error: "Post-commit child crash" };
      }
      return { commands: [], error: null };
    });

    const timeoutErr = await h.applyPair().catch((e: Error) => e);
    expect((timeoutErr as Error).message).toMatch(/Generated member rev-1: Claude initialization timed out\./);
    expect((timeoutErr as Error).message).not.toContain(token);
    expect((timeoutErr as Error).message).not.toContain("5000ms");

    mode = "throw";
    const throwErr = await h.applyPair().catch((e: Error) => e);
    expect((throwErr as Error).message).toMatch(/Generated member rev-1: Claude did not initialize\./);
    expect((throwErr as Error).message).not.toContain("/etc/shadow");
    expect((throwErr as Error).message).not.toContain(token);

    // Pre-commit passes, post-reload commands() fails for run-1 -> committed as approved with reopenFailed: ["run-1"].
    mode = "post-fail";
    const res = await h.applyPair();
    expect(res).toEqual({ status: "approved", memberIds: ["rev-1", "run-1"], reopenFailed: ["run-1"] });
    expect(h.f.sends).toEqual([]);
  });
});

describe("TASK-024 3. Docs and 4-language UI note user/project/local Claude settings", () => {
  it("documents user, project and local Claude settings in docs/limitations.md, OVERVIEW, and all 4 locales", () => {
    const limitations = readFileSync(resolve(__dirname, "../docs/limitations.md"), "utf8");
    const overview = readFileSync(resolve(__dirname, "../OVERVIEW.md"), "utf8");
    expect(limitations).toMatch(/user, Project and local settings/i);
    expect(overview).toMatch(/User, Project and local Claude settings/i);

    expect(en.generatedMembers.limitClaude).toMatch(/best effort/i);
    for (const resource of [en, ko, ja, zh]) {
      expect(resource.generatedMembers.limitClaude.trim().length).toBeGreaterThan(0);
      expect(resource.generatedMembers.limitClaude).toContain("Claude");
    }
  });
});
