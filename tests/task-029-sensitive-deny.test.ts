import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { claudeLimits, GENERATED_LABEL, generatedHash } from "../server/generated-layer";
import { approveMemberProposal } from "../server/member-approvals";
import { selectMemberProposal } from "../server/member-selections";
import { applyResearch } from "../server/research-team";
import { readSwarmProposals } from "../server/swarm-proposals";
import { teamSessionEnvironment } from "../server/team-environment";
import { MODEL_GUIDE_FILE } from "../shared/model-guide";
import { MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import type { SwarmGrant } from "../shared/swarm-grants";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const SENSITIVE_PATTERNS = [
  ".agents/**",
  ".git/**",
  ".env",
  ".env.*",
  "**/*.pem",
  "**/*.key",
  "**/id_rsa*",
  "**/.npmrc",
  "**/.netrc",
  "**/credentials*",
  "**/.aws/**",
  "**/.ssh/**",
] as const;

function hasSensitiveRule(deny: readonly string[], selector: "Read" | "Edit", pattern: string) {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rulePattern = new RegExp(`^${selector}\\(\\/?${escaped}\\)$`);
  return deny.some(rule => rulePattern.test(rule));
}

const cleanups: Array<() => Promise<void>> = [];
const originalPaseoHome = process.env.PASEO_HOME;

afterEach(async () => {
  if (originalPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = originalPaseoHome;
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

describe("TASK-029 1 & 2. Always-on sensitive-path deny rules and unchanged grant limits", () => {
  const grantMatrix: Array<{ label: string; grants: SwarmGrant[]; expectShell: boolean; expectedTools: string[]; expectedAllow: string[] }> = [
    {
      label: "no grants",
      grants: [],
      expectShell: false,
      expectedTools: [],
      expectedAllow: [],
    },
    {
      label: "read-only files.read",
      grants: [{ capability: "files.read", scope: ["src/**"] }],
      expectShell: false,
      expectedTools: ["Read"],
      expectedAllow: ["Read(/src/**)"],
    },
    {
      label: "read+write",
      grants: [{ capability: "files.read", scope: ["src/**"] }, { capability: "files.write", scope: ["src/**"] }],
      expectShell: false,
      expectedTools: ["Read", "Edit", "Write"],
      expectedAllow: ["Read(/src/**)", "Edit(/src/**)"],
    },
    {
      label: "shell only",
      grants: [{ capability: "shell" }],
      expectShell: true,
      expectedTools: ["Bash"],
      expectedAllow: [],
    },
    {
      label: "read+write+shell+web",
      grants: [
        { capability: "files.read", scope: ["README.md"] },
        { capability: "files.write", scope: ["docs/**"] },
        { capability: "shell" },
        { capability: "web.search" },
        { capability: "web.fetch", scope: ["docs.anthropic.com"] },
      ],
      expectShell: true,
      expectedTools: ["Read", "Edit", "Write", "Bash", "WebSearch", "WebFetch"],
      expectedAllow: ["Read(/README.md)", "Edit(/docs/**)", "WebSearch", "WebFetch(domain:docs.anthropic.com)"],
    },
    {
      label: "overlapping broad allows covering sensitive paths",
      grants: [
        { capability: "files.read", scope: ["**", ".agents/**", ".env"] },
        { capability: "files.write", scope: ["**", ".git/**"] },
      ],
      expectShell: false,
      expectedTools: ["Read", "Edit", "Write"],
      expectedAllow: [
        "Read(/**)", "Read(/.agents/**)", "Read(/.env)",
        "Edit(/**)", "Edit(/.git/**)",
      ],
    },
  ];

  it.each(grantMatrix)("always includes Read/Edit sensitive-path denies while keeping existing tool/allow rules for $label", ({
    grants, expectShell, expectedTools, expectedAllow,
  }) => {
    const res = claudeLimits(grants);
    const options = res.options as {
      extraArgs: Record<string, string | null>;
      disallowedTools: string[];
      settings: { permissions: { allow: string[]; deny: string[] } };
    };

    // Existing extraArgs, connector opt-out, allow, and disallowedTools rules stay unchanged.
    expect("restricted" in options.extraArgs).toBe(false);
    expect(options.extraArgs).toEqual({
      "strict-mcp-config": null,
      "no-chrome": null,
      "disable-slash-commands": null,
      tools: expectedTools.join(","),
    });
    expect(res.env).toEqual({ ENABLE_CLAUDEAI_MCP_SERVERS: "false" });

    const baseToolDenies = expectShell ? ["Agent", "Task", "PowerShell"] : ["Agent", "Task", "PowerShell", "Bash"];
    expect(options.disallowedTools).toEqual(baseToolDenies);
    expect(options.settings.permissions.allow).toEqual(expectedAllow);
    for (const toolDeny of baseToolDenies) expect(options.settings.permissions.deny).toContain(toolDeny);
    if (expectShell) expect(options.settings.permissions.deny).not.toContain("Bash");

    // All 12 sensitive patterns (+ /.git dir rule) must have both Read(...) and Edit(...) deny rules.
    for (const pattern of [...SENSITIVE_PATTERNS, "/.git"]) {
      expect(hasSensitiveRule(options.settings.permissions.deny, "Read", pattern), `Read(${pattern}) missing for ${JSON.stringify(grants)}`).toBe(true);
      expect(hasSensitiveRule(options.settings.permissions.deny, "Edit", pattern), `Edit(${pattern}) missing for ${JSON.stringify(grants)}`).toBe(true);
    }
  });
});

describe("TASK-029 3. End-to-end approval, preflight, and rollback preserve sensitive-path denies", () => {
  it("applies sensitive-path denies to created Claude sessions and preserves idle commands() rollback", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);
    const paseoHome = await realpath(await mkdtemp(join(tmpdir(), "paseo-task029-home-")));
    cleanups.push(() => rm(paseoHome, { recursive: true, force: true }));
    process.env.PASEO_HOME = paseoHome;

    await mkdir(join(f.root, "prompts"), { recursive: true });
    await writeFile(join(f.root, "prompts/common.md"), "Common");
    await writeFile(join(f.root, "prompts/anchor.md"), "Anchor");
    await writeFile(join(f.root, "prompts/programmer.md"), "Programmer");

    f.setProvidersSnapshot({
      entries: [
        {
          provider: "test",
          enabled: true,
          status: "ready",
          modes: [{ id: "auto" }],
          models: [{ id: "m", label: "M" }, { id: "alternative", label: "Alt" }],
        },
        {
          provider: "other",
          enabled: true,
          status: "ready",
          modes: [{ id: "auto" }],
          models: [{ id: "m", label: "Other M" }],
        },
        {
          provider: "claude",
          enabled: true,
          status: "ready",
          modes: [{ id: "default" }, { id: "plan" }],
          models: [{ id: "sonnet", label: "Sonnet" }],
        },
      ],
    });
    await mkdir(join(f.root, ".agents/swarm-knowledge"), { recursive: true });
    await writeFile(join(f.root, MODEL_GUIDE_FILE), [
      "version: 3",
      "staleAfterDays: 90",
      "entries:",
      "  - modelId: sonnet",
      "    vendor: Anthropic",
      "    routes:",
      "      - provider: claude",
      "        model: sonnet",
      "    strengths: [coding]",
      "    weaknesses: []",
      "    costTier: { value: 2, basis: inferred }",
      "    speedTier: { value: 4, basis: inferred }",
      "    sources: []",
      `    verifiedAt: ${new Date().toISOString().slice(0, 10)}`,
      "",
    ].join("\n"));

    const team = teamFixture();
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    const lead = f.agents.find(a => a.labels[MEMBER_LABEL] === "lead")!;
    const leadSession = await teamSessionEnvironment({
      request: {
        agentId: lead.id, workspaceId: "wks", cwd: f.root, provider: "test", purpose: "interactive",
        reason: "resume", title: "lead", background: false,
        labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "lead" }, metadata: {}, tools: [], mcpServers: {}, env: {},
      },
    }, f.ctx as never);

    const proposeTool = leadSession!.tools.find(t => t.name === "swarm_propose_members")!;
    const submitted = await proposeTool.execute({
      title: "Sensitive deny verification",
      rationale: "Read-only reviewer plus shell runner.",
      recommendedCompositionId: "eco",
      roles: [{ id: "reader", name: "Reader", promptBody: "Read safely.", grants: [{ capability: "files.read", scope: ["src/**"] }] }],
      compositions: [
        {
          id: "eco",
          label: "Economy",
          tier: "economy",
          rationale: "Single Claude reader.",
          members: [{ id: "rev-1", roleId: "reader", knowledgeRefs: ["claude/sonnet"], launchSnapshot: { provider: "claude", model: "sonnet", modeId: "default" } }],
        },
        {
          id: "alt",
          label: "Balanced",
          tier: "balanced",
          rationale: "Alternative choice.",
          members: [{ id: "rev-1", roleId: "reader", knowledgeRefs: ["claude/sonnet"], launchSnapshot: { provider: "claude", model: "sonnet", modeId: "default" } }],
        },
      ],
    }, { agent: { id: lead.id, workspaceId: "wks" } } as never);
    expect(submitted.isError).toBeUndefined();
    const proposalId = (submitted.structuredContent as { proposalId: string }).proposalId;

    const sel = await selectMemberProposal({ workspaceId: "wks", proposalId, compositionId: "eco", overrides: {} }, f.ctx);
    const view = (await readSwarmProposals({ workspaceId: "wks" }, f.ctx)).proposals.find(p => p.id === proposalId);
    const selectionHash = view?.kind === "members" && view.schemaVersion === 2 ? view.selectionHash! : "";
    expect(selectionHash).toHaveLength(64);

    let failPreflight = true;
    const baseAgentRef = f.ctx.paseo.agents.ref;
    const wrappedCtx = {
      ...f.ctx,
      paseo: {
        ...f.ctx.paseo,
        agents: {
          ...f.ctx.paseo.agents,
          ref: ((agent: string | { id: string }) => {
            const agentId = typeof agent === "string" ? agent : agent.id;
            const r = baseAgentRef(agentId as never);
            return {
              ...r,
              reload: async () => ({}),
              commands: async () => failPreflight
                ? { agentId, commands: [], error: "provider process exited with code 1", requestId: "req_1" }
                : r.commands(),
            };
          }) as typeof baseAgentRef,
        },
      },
    } as typeof f.ctx;

    await expect(approveMemberProposal({
      workspaceId: "wks", proposalId, sequence: sel.sequence, selectionHash,
    }, wrappedCtx)).rejects.toThrow(/Generated member rev-1: Claude exited with code 1\./);
    expect(f.agents.filter(a => Boolean(a.labels[GENERATED_LABEL])).every(a => Boolean(a.archivedAt))).toBe(true);

    failPreflight = false;
    f.creates.length = 0;
    const approved = await approveMemberProposal({
      workspaceId: "wks", proposalId, sequence: sel.sequence, selectionHash,
    }, wrappedCtx);
    expect(approved).toEqual({ status: "approved", memberIds: ["rev-1"] });
    expect(f.creates).toHaveLength(1);
    const createdDeny = ((f.creates[0]?.config.options as { settings?: { permissions?: { deny?: string[] } } } | undefined)?.settings?.permissions?.deny) ?? [];
    for (const pattern of SENSITIVE_PATTERNS) {
      expect(hasSensitiveRule(createdDeny, "Read", pattern)).toBe(true);
      expect(hasSensitiveRule(createdDeny, "Edit", pattern)).toBe(true);
    }
    expect(createdDeny).toContain("Bash");
    expect(createHash("sha256").update("ok").digest("hex")).toHaveLength(64);
    expect(generatedHash({ ok: 1 })).toHaveLength(64);
  });
});

describe("TASK-029 4. Documentation notes advisory read scopes, Claude deny list, and shell bypass", () => {
  it("documents advisory read scopes, Claude permission deny enforcement, and shell bypass in README and OVERVIEW", () => {
    const readme = readFileSync(resolve(__dirname, "../README.md"), "utf8");
    const overview = readFileSync(resolve(__dirname, "../OVERVIEW.md"), "utf8");
    expect(readme).toMatch(/Read scopes for generated Claude members are advisory/i);
    expect(readme).toMatch(/Claude Read and Edit deny rules/i);
    expect(readme).toMatch(/Shell access can bypass both read scopes and path denies/i);
    expect(overview).toMatch(/Generated Claude read scopes are advisory/i);
    expect(overview).toMatch(/Claude permission denies/i);
    expect(overview).toMatch(/Shell access can bypass the file rules/i);
  });
});
