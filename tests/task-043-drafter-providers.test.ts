import { afterEach, describe, expect, it } from "vitest";
import {
  DRAFTER_LABEL,
  DRAFTER_TEMP_LABEL,
  type SwarmDraft,
} from "../shared/swarm-draft";
import {
  cancelSwarmDraft,
  startSwarmDraft,
  swarmDraftStatus,
} from "../server/swarm-draft";
import { createServerFixture } from "./fixtures/team-server";

type WaitResult =
  | { status: "timeout" }
  | { status: "permission" }
  | { status: "error"; error?: string }
  | { status: "finished"; lastMessage: string | null };

interface RecordedCreate {
  workspaceId: string;
  agentId: string;
  title?: string;
  prompt?: string;
  outputSchema?: unknown;
  config: { provider: string; modeId?: string; thinkingOptionId?: string; featureValues?: Record<string, unknown> };
  labels: Record<string, string>;
  metadata?: Record<string, unknown>;
}

const VALID_DRAFT: SwarmDraft = {
  roles: [
    { id: "anchor", name: "Anchor", promptText: "Coordinate swarm." },
    { id: "coder", name: "Coder", promptText: "Implement changes." },
  ],
  members: [
    { id: "anchor-1", roleId: "anchor", launch: { provider: "antigravity", model: "gemini-3", modeId: "auto" } },
    { id: "coder-1", roleId: "coder", launch: { provider: "other", model: "alternative" } },
  ],
  orchestratorMemberId: "anchor-1",
  commonPromptText: "Share concise updates.",
  rationale: "Two balanced roles.",
};

function makeHarness(fixture: Awaited<ReturnType<typeof createServerFixture>>) {
  fixture.setProvidersSnapshot({
    entries: [
      {
        provider: "antigravity",
        enabled: true,
        status: "ready",
        modes: [{ id: "auto", label: "Auto" }, { id: "plan", label: "Plan" }],
        models: [
          {
            id: "gemini-3",
            label: "Gemini 3",
            isSelectable: true,
            thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }],
          },
        ],
      },
      {
        provider: "opencode",
        enabled: true,
        status: "ready",
        modes: [{ id: "auto", label: "Auto" }],
        models: [{ id: "sonnet", label: "Sonnet", isSelectable: true }],
      },
      {
        provider: "other",
        enabled: true,
        status: "ready",
        modes: [{ id: "auto", label: "Auto" }],
        models: [{ id: "alternative", label: "Alt", isSelectable: true }],
      },
    ],
  });

  const ctx = fixture.ctx;
  const baseWorkspaces = ctx.paseo.workspaces;
  const baseAgents = ctx.paseo.agents;
  const baseProviders = ctx.paseo.providers;
  const createdWorkspaces: Array<{ id: string; title: string; metadata?: Record<string, unknown> }> = [];
  const createdAgents: RecordedCreate[] = [];
  const agentArchiveCalls: string[] = [];
  const workspaceArchiveCalls: string[] = [];
  const waitHandlers = new Map<string, () => Promise<WaitResult>>();
  let createImpl: ((options: {
    config: RecordedCreate["config"];
    title?: string;
    prompt?: string;
    outputSchema?: unknown;
    labels?: Record<string, string>;
    metadata?: Record<string, unknown>;
  }, nextCallIndex: number) => void) | null = null;

  let snapshotError: Error | null = null;
  (ctx.paseo as unknown as Record<string, unknown>).providers = {
    ...baseProviders,
    snapshot: async (opts: { cwd: string }) => {
      if (snapshotError) throw snapshotError;
      return (baseProviders as { snapshot: (o: { cwd: string }) => Promise<unknown> }).snapshot(opts);
    },
    listFeatures: async ({ provider }: { provider: string }) => ({
      provider,
      requestId: "f1",
      fetchedAt: new Date().toISOString(),
      error: null,
      features: [{ id: "fast", type: "toggle" }],
    }),
  };

  (ctx.paseo as unknown as Record<string, unknown>).workspaces = {
    ...baseWorkspaces,
    create: async (options: { title: string; metadata?: Record<string, unknown> }) => {
      const ws = fixture.addWorkspace({ id: `ws-temp-${fixture.workspaces.length + 1}`, title: options.title });
      (ws as unknown as { metadata?: Record<string, unknown> }).metadata = options.metadata ? { ...options.metadata } : undefined;
      createdWorkspaces.push({ id: ws.id, title: options.title, metadata: options.metadata });
      return { id: ws.id };
    },
    ref: (workspaceId: string) => {
      const baseRef = baseWorkspaces.ref(workspaceId);
      return {
        ...baseRef,
        archive: async () => {
          workspaceArchiveCalls.push(workspaceId);
          return baseRef.archive();
        },
        agents: {
          create: async (options: {
            config: RecordedCreate["config"];
            title?: string;
            prompt?: string;
            outputSchema?: unknown;
            labels?: Record<string, string>;
            metadata?: Record<string, unknown>;
          }) => {
            createImpl?.(options, createdAgents.length);
            const created = await baseRef.agents.create(options as Parameters<typeof baseRef.agents.create>[0]);
            const agent = fixture.agents.find(entry => entry.id === created.id)!;
            if (options.metadata) {
              (agent as unknown as { metadata?: Record<string, unknown> }).metadata = { ...options.metadata };
            }
            createdAgents.push({
              workspaceId,
              agentId: created.id,
              title: options.title,
              prompt: options.prompt,
              outputSchema: options.outputSchema,
              config: { ...options.config },
              labels: { ...(options.labels ?? {}) },
              metadata: options.metadata ? { ...options.metadata } : undefined,
            });
            return created;
          },
        },
      };
    },
  };

  (ctx.paseo as unknown as Record<string, unknown>).agents = {
    ...baseAgents,
    ref: (agentId: string) => {
      const baseRef = baseAgents.ref(agentId);
      return {
        ...baseRef,
        archive: async () => {
          agentArchiveCalls.push(agentId);
          return baseRef.archive();
        },
        waitForFinish: async () => {
          const handler = waitHandlers.get(agentId);
          if (handler) return handler();
          return { status: "timeout" as const };
        },
      };
    },
  };

  return {
    fixture,
    ctx,
    createdWorkspaces,
    createdAgents,
    agentArchiveCalls,
    workspaceArchiveCalls,
    onAgentCreate(fn: NonNullable<typeof createImpl>) {
      createImpl = fn;
    },
    failSnapshot(error: Error | null) {
      snapshotError = error;
    },
    setWaitResult(agentId: string, result: WaitResult | (() => Promise<WaitResult>)) {
      waitHandlers.set(agentId, typeof result === "function" ? result : async () => result);
    },
  };
}

function walkSchemaKeysAndValues(node: unknown, keys: Set<string>, values: string[]) {
  if (Array.isArray(node)) {
    for (const item of node) walkSchemaKeysAndValues(item, keys, values);
    return;
  }
  if (node && typeof node === "object") {
    for (const [key, val] of Object.entries(node)) {
      keys.add(key);
      if (typeof val === "string") values.push(val);
      walkSchemaKeysAndValues(val, keys, values);
    }
  }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

describe("TASK-043 Drafter portable schema, output_schema fallback, and error clarity", () => {
  it("AC1: passes a draft-7 compatible outputSchema without $schema or 2020-12 keywords while keeping Output contract in prompt", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace" });
    const h = makeHarness(fixture);

    // Model OpenCode's exact 2020-12 schema rejection if $schema or draft/2020-12 keywords appear.
    h.onAgentCreate(options => {
      const raw = JSON.stringify(options.outputSchema ?? {});
      if (raw.includes("$schema") || raw.includes("draft/2020-12") || raw.includes("$defs") || raw.includes("unevaluatedProperties")) {
        throw new Error('no schema with key or ref "https://json-schema.org/draft/2020-12/schema"');
      }
    });

    const started = await startSwarmDraft(
      { workspaceId: "wks-1", goal: "Draft with OpenCode", launch: { provider: "opencode", model: "sonnet", modeId: "auto" } },
      h.ctx,
    );
    expect(started.agentId).toBeTruthy();
    expect(h.createdAgents).toHaveLength(1);

    const schema = h.createdAgents[0]!.outputSchema as Record<string, unknown>;
    expect(schema).toBeDefined();
    expect("$schema" in schema).toBe(false);

    const keys = new Set<string>();
    const values: string[] = [];
    walkSchemaKeysAndValues(schema, keys, values);
    expect(keys.has("$schema")).toBe(false);
    expect(keys.has("$defs")).toBe(false);
    expect(keys.has("unevaluatedProperties")).toBe(false);
    expect(keys.has("prefixItems")).toBe(false);
    expect(values.some(v => v.includes("2020-12"))).toBe(false);
    expect(schema.type).toBe("object");
    expect(schema.additionalProperties).toBe(false);
    expect(h.createdAgents[0]!.prompt).toContain("Output contract:");
    expect(h.createdAgents[0]!.prompt).toContain('"orchestratorMemberId"');
  });

  it("AC2: transparently replaces once without outputSchema on async Provider does not support prompt.output_schema and enforces one-shot limit", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace" });
    const h = makeHarness(fixture);

    const fullLaunch = {
      provider: "antigravity",
      model: "gemini-3",
      modeId: "plan",
      thinkingOptionId: "high",
      featureValues: { fast: true },
    };

    // 1. User workspace: session #1 receives outputSchema; waitForFinish fails with unsupported prompt.output_schema.
    const started = await startSwarmDraft(
      { workspaceId: "wks-1", goal: "Draft on Antigravity", launch: fullLaunch },
      h.ctx,
    );
    expect(h.createdAgents[0]!.outputSchema).toBeDefined();

    h.setWaitResult(started.agentId, { status: "error", error: "Provider does not support prompt.output_schema" });
    const retryStatus = await swarmDraftStatus({ workspaceId: "wks-1", agentId: started.agentId }, h.ctx);

    expect(retryStatus).toMatchObject({
      status: "running",
      pending: true,
      goal: "Draft on Antigravity",
    });
    expect(retryStatus.agentId).toBeTruthy();
    expect(retryStatus.agentId).not.toBe(started.agentId);

    // Exactly one replacement session created, without outputSchema, preserving launch/target/labels/prompt, old archived.
    expect(h.createdAgents).toHaveLength(2);
    expect(fixture.agents.find(a => a.id === started.agentId)?.archivedAt).toBeTruthy();
    const replacement = h.createdAgents[1]!;
    expect(replacement.agentId).toBe(retryStatus.agentId);
    expect(replacement.workspaceId).toBe("wks-1");
    expect(replacement.outputSchema).toBeUndefined();
    expect(replacement.config).toEqual({
      provider: "antigravity/gemini-3",
      modeId: "plan",
      thinkingOptionId: "high",
      featureValues: { fast: true },
    });
    expect(replacement.labels).toEqual({ [DRAFTER_LABEL]: "workspace:wks-1" });
    expect(replacement.metadata?.goal).toBe("Draft on Antigravity");
    expect(replacement.prompt).toContain("Output contract:");
    expect(h.workspaceArchiveCalls).toEqual([]);

    // Replacement succeeds via prose-wrapped final-message JSON extraction.
    h.setWaitResult(replacement.agentId, {
      status: "finished",
      lastMessage: `Here is the swarm draft:\n\`\`\`json\n${JSON.stringify(VALID_DRAFT)}\n\`\`\``,
    });
    const done = await swarmDraftStatus({ workspaceId: "wks-1", agentId: replacement.agentId }, h.ctx);
    expect(done.status).toBe("done");
    expect(done.draft).toEqual(VALID_DRAFT);
    expect(fixture.agents.find(a => a.id === replacement.agentId)?.archivedAt).toBeTruthy();
    expect(h.workspaceArchiveCalls).toEqual([]);

    // 2. One-shot limit on project-level target: keeps temp workspace during retry, stops after 2nd failure without 3rd session.
    const projStart = await startSwarmDraft(
      { projectId: fixture.projects[0]!.id, goal: "One-shot guard", launch: { provider: "antigravity", model: "gemini-3" } },
      h.ctx,
    );
    const tempWsId = h.createdWorkspaces[0]!.id;
    h.setWaitResult(projStart.agentId, { status: "error", error: "Provider does not support prompt.output_schema" });

    const projRetry = await swarmDraftStatus({ projectId: fixture.projects[0]!.id, agentId: projStart.agentId }, h.ctx);
    expect(projRetry.status).toBe("running");
    expect(projRetry.pending).toBe(true);
    expect(h.createdWorkspaces).toHaveLength(1);
    expect(h.workspaceArchiveCalls).toEqual([]); // Temp workspace stays alive for replacement session.

    const secondAgentId = projRetry.agentId!;
    h.setWaitResult(secondAgentId, { status: "error", error: "Provider does not support prompt.output_schema" });
    const projFailed = await swarmDraftStatus({ projectId: fixture.projects[0]!.id, agentId: secondAgentId }, h.ctx);

    expect(projFailed.status).toBe("failed");
    expect(projFailed.errors?.[0]).toContain("Provider does not support prompt.output_schema");
    expect(h.createdAgents).toHaveLength(4); // Only 2 sessions for projStart (no 3rd).
    expect(fixture.agents.find(a => a.id === secondAgentId)?.archivedAt).toBeTruthy();
    expect(h.workspaceArchiveCalls).toEqual([tempWsId]);
  });

  it("AC2: transparently falls back once when agents.create synchronously throws output_schema error, and cleans up temp workspace if retry also throws", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    const h = makeHarness(fixture);

    // First agents.create rejects only when outputSchema is passed; second (without outputSchema) succeeds.
    let calls = 0;
    h.onAgentCreate(options => {
      calls += 1;
      if (options.outputSchema !== undefined) {
        throw new Error("Provider does not support prompt.output_schema");
      }
    });

    const started = await startSwarmDraft(
      { projectId: fixture.projects[0]!.id, goal: "Sync create fallback", launch: { provider: "antigravity", model: "gemini-3", modeId: "plan" } },
      h.ctx,
    );
    expect(calls).toBe(2);
    expect(h.createdWorkspaces).toHaveLength(1);
    expect(h.workspaceArchiveCalls).toEqual([]);
    expect(h.createdAgents).toHaveLength(1);
    expect(h.createdAgents[0]!.agentId).toBe(started.agentId);
    expect(h.createdAgents[0]!.outputSchema).toBeUndefined();
    expect(h.createdAgents[0]!.config).toEqual({ provider: "antigravity/gemini-3", modeId: "plan" });

    h.setWaitResult(started.agentId, { status: "finished", lastMessage: JSON.stringify(VALID_DRAFT) });
    const done = await swarmDraftStatus({ projectId: fixture.projects[0]!.id, agentId: started.agentId }, h.ctx);
    expect(done.status).toBe("done");
    expect(done.draft).toEqual(VALID_DRAFT);
    expect(h.workspaceArchiveCalls).toEqual([h.createdWorkspaces[0]!.id]);

    // If sync retry succeeds (drafterRetryOf="create-error"), a later async unsupported_schema error also respects the one-shot limit.
    let retryOnceCalls = 0;
    h.onAgentCreate(options => {
      retryOnceCalls += 1;
      if (options.outputSchema !== undefined) throw new Error("Provider does not support prompt.output_schema");
    });
    const syncOnce = await startSwarmDraft(
      { projectId: fixture.projects[0]!.id, goal: "Combined one-shot guard", launch: { provider: "antigravity", model: "gemini-3" } },
      h.ctx,
    );
    expect(retryOnceCalls).toBe(2);
    const createdTotalBeforeAsync = h.createdAgents.length;
    h.setWaitResult(syncOnce.agentId, { status: "error", error: "Provider does not support prompt.output_schema" });
    const afterSecondErr = await swarmDraftStatus({ projectId: fixture.projects[0]!.id, agentId: syncOnce.agentId }, h.ctx);
    expect(afterSecondErr.status).toBe("failed");
    expect(h.createdAgents).toHaveLength(createdTotalBeforeAsync);

    // If BOTH attempts reject synchronously, temp workspace is cleaned up and startSwarmDraft fails safely.
    let alwaysThrowCalls = 0;
    h.onAgentCreate(() => {
      alwaysThrowCalls += 1;
      throw new Error("Provider does not support prompt.output_schema");
    });
    await expect(startSwarmDraft(
      { projectId: fixture.projects[0]!.id, goal: "Double create throw", launch: { provider: "antigravity", model: "gemini-3" } },
      h.ctx,
    )).rejects.toThrow(/Could not start the drafter/);
    expect(alwaysThrowCalls).toBe(2);
    expect(h.workspaceArchiveCalls).toHaveLength(3);

    // Non-output-schema create errors do not retry, clean up temp workspace, and redact secrets.
    let nonSchemaCalls = 0;
    h.onAgentCreate(() => {
      nonSchemaCalls += 1;
      throw new Error("Upstream unavailable\ntoken=sk-proj-secret12345678901234567890");
    });
    await expect(startSwarmDraft(
      { projectId: fixture.projects[0]!.id, goal: "Non-schema error", launch: { provider: "antigravity", model: "gemini-3" } },
      h.ctx,
    )).rejects.toThrow(/redacted/i);
    expect(nonSchemaCalls).toBe(1);
    expect(h.workspaceArchiveCalls).toHaveLength(4);
  });

  it("AC2/AC4: serializes concurrent status polls across retry handoff without duplicate replacements and resolves cancel from predecessor", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace" });
    const h = makeHarness(fixture);

    const started = await startSwarmDraft(
      { workspaceId: "wks-1", goal: "Concurrent retry handoff", launch: { provider: "antigravity", model: "gemini-3" } },
      h.ctx,
    );

    let enteredCount = 0;
    let bothInWait!: () => void;
    const readyToRelease = new Promise<void>(resolve => { bothInWait = resolve; });
    let releaseWait!: (res: WaitResult) => void;
    const waitGate = new Promise<WaitResult>(resolve => { releaseWait = resolve; });
    h.setWaitResult(started.agentId, () => {
      enteredCount += 1;
      if (enteredCount >= 2) bothInWait();
      return waitGate;
    });

    const p1 = swarmDraftStatus({ workspaceId: "wks-1", agentId: started.agentId }, h.ctx);
    const p2 = swarmDraftStatus({ workspaceId: "wks-1", agentId: started.agentId }, h.ctx);
    await readyToRelease;

    releaseWait({ status: "error", error: "Provider does not support prompt.output_schema" });
    const [r1, r2] = await Promise.all([p1, p2]);

    // Exactly ONE replacement session created and session #1 archived once; both callers see the active successor.
    expect(h.createdAgents).toHaveLength(2);
    const replacementId = h.createdAgents[1]!.agentId;
    expect(h.agentArchiveCalls.filter(id => id === started.agentId)).toHaveLength(1);
    expect([r1.status, r2.status]).toEqual(["running", "running"]);
    expect(r1.agentId).toBe(replacementId);
    expect(r2.agentId).toBe(replacementId);

    // Cancel targeting predecessor agentId also resolves and archives the active successor cleanly.
    const cancelled = await cancelSwarmDraft({ workspaceId: "wks-1", agentId: started.agentId }, h.ctx);
    expect(cancelled.warnings).toEqual([]);
    expect(fixture.agents.find(a => a.id === replacementId)?.archivedAt).toBeTruthy();
    expect(await swarmDraftStatus({ workspaceId: "wks-1", agentId: started.agentId }, h.ctx)).toEqual({ status: "idle" });
  });

  it("AC2: survives host catalog outage during async output_schema fallback and still completes replacement session", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace" });
    const h = makeHarness(fixture);

    const launch = {
      provider: "antigravity",
      model: "gemini-3",
      modeId: "plan",
      thinkingOptionId: "high",
      featureValues: { fast: true },
    };
    const started = await startSwarmDraft(
      { workspaceId: "wks-1", goal: "Catalog outage fallback", launch },
      h.ctx,
    );

    h.failSnapshot(new Error("transient catalog outage"));
    h.setWaitResult(started.agentId, { status: "error", error: "Provider does not support prompt.output_schema" });

    const retryStatus = await swarmDraftStatus({ workspaceId: "wks-1", agentId: started.agentId }, h.ctx);
    expect(retryStatus.status).toBe("running");
    expect(retryStatus.pending).toBe(true);
    expect(h.createdAgents).toHaveLength(2);
    const replacement = h.createdAgents[1]!;
    expect(replacement.outputSchema).toBeUndefined();
    expect(replacement.config).toEqual({
      provider: "antigravity/gemini-3",
      modeId: "plan",
      thinkingOptionId: "high",
      featureValues: { fast: true },
    });

    h.failSnapshot(null);
    h.setWaitResult(replacement.agentId, { status: "finished", lastMessage: JSON.stringify(VALID_DRAFT) });
    const done = await swarmDraftStatus({ workspaceId: "wks-1", agentId: replacement.agentId }, h.ctx);
    expect(done.status).toBe("done");
    expect(done.draft).toEqual(VALID_DRAFT);
  });

  it("AC3: appends single-line length-capped redacted provider error detail and splits invalid JSON/structure vs possible secrets", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace" });
    const h = makeHarness(fixture);

    // 1. Clean multi-line + >500 char provider error is flattened to one line and length-capped after actionable sentence.
    const sClean = await startSwarmDraft(
      { workspaceId: "wks-1", goal: "Clean long error", launch: { provider: "antigravity", model: "gemini-3" } },
      h.ctx,
    );
    const longTail = "Z".repeat(600);
    h.setWaitResult(sClean.agentId, {
      status: "error",
      error: `Model rejected turn\nWith multi-line detail\r\n${longTail}`,
    });

    const cleanRes = await swarmDraftStatus({ workspaceId: "wks-1", agentId: sClean.agentId }, h.ctx);
    expect(cleanRes.status).toBe("failed");
    expect(cleanRes.errors).toHaveLength(1);
    const prefix = "The drafter stopped with a provider error. Check its conversation and launch settings, then start again. ";
    const cleanText = cleanRes.errors![0]!;
    expect(cleanText.startsWith(prefix)).toBe(true);
    const cleanDetail = cleanText.slice(prefix.length);
    expect(cleanDetail.startsWith("Model rejected turn With multi-line detail ")).toBe(true);
    expect(cleanDetail.endsWith("…")).toBe(true);
    expect(cleanDetail).toHaveLength(500);
    expect(cleanText).not.toMatch(/[\r\n]/);

    // 2. Secret-bearing provider errors (via error or final.lastError, including past char 500) redact credentials cleanly.
    const rawSecret1 = "sk-proj-abc12345678901234567890";
    const rawSecret2 = "ghp_abcdefghijklmnopqrstuvwxyz1234567890";
    for (const errPayload of [
      { status: "error" as const, error: `Rejected with ${rawSecret1}\n${rawSecret2}` },
      { status: "error" as const, error: `${"A".repeat(550)} ${rawSecret1}` },
      { status: "error" as const, error: "Request failed api_key=supersecretvalue123" },
      { status: "error" as const, final: { lastError: "Proxy failed https://user:secretpass@proxy.example" } } as unknown as WaitResult,
    ]) {
      const sSecErr = await startSwarmDraft(
        { workspaceId: "wks-1", goal: "Secret error redaction", launch: { provider: "antigravity", model: "gemini-3" } },
        h.ctx,
      );
      h.setWaitResult(sSecErr.agentId, errPayload);
      const secErrRes = await swarmDraftStatus({ workspaceId: "wks-1", agentId: sSecErr.agentId }, h.ctx);
      expect(secErrRes.status).toBe("failed");
      expect(secErrRes.errors?.[0]).toMatch(/provider error/i);
      expect(secErrRes.errors?.[0]).toMatch(/redacted/i);
      expect(secErrRes.errors?.[0]).not.toMatch(/[\r\n]/);
      expect(secErrRes.errors?.[0]).not.toContain(rawSecret1);
      expect(secErrRes.errors?.[0]).not.toContain(rawSecret2);
      expect(secErrRes.errors?.[0]).not.toContain("supersecretvalue123");
      expect(secErrRes.errors?.[0]).not.toContain("secretpass");
    }

    // 3. Invalid output (bad JSON / invalid structure / bad relation / >512KiB) reports invalid JSON/structure WITHOUT mentioning secrets.
    for (const invalidPayload of [
      "not json at all",
      JSON.stringify({ ...VALID_DRAFT, roles: [] }),
      JSON.stringify({ ...VALID_DRAFT, orchestratorMemberId: "ghost" }),
      "x".repeat(512 * 1024 + 10),
    ]) {
      const sInv = await startSwarmDraft(
        { workspaceId: "wks-1", goal: "Invalid output msg", launch: { provider: "opencode", model: "sonnet" } },
        h.ctx,
      );
      h.setWaitResult(sInv.agentId, { status: "finished", lastMessage: invalidPayload });
      const res = await swarmDraftStatus({ workspaceId: "wks-1", agentId: sInv.agentId }, h.ctx);
      expect(res.status).toBe("failed");
      expect(res.errors?.[0]).toMatch(/invalid JSON or an invalid swarm structure/i);
      expect(res.errors?.[0]).not.toMatch(/possible secrets/i);
    }

    // 4. Secret-bearing draft reports possible secrets SEPARATELY from invalid JSON/structure without echoing the secret.
    const leaked = "sk-ant-api03-SecretTestValue1234567890123456";
    const sSec = await startSwarmDraft(
      { workspaceId: "wks-1", goal: "Secrets msg", launch: { provider: "opencode", model: "sonnet" } },
      h.ctx,
    );
    h.setWaitResult(sSec.agentId, {
      status: "finished",
      lastMessage: JSON.stringify({ ...VALID_DRAFT, rationale: `Do not leak ${leaked}` }),
    });
    const secRes = await swarmDraftStatus({ workspaceId: "wks-1", agentId: sSec.agentId }, h.ctx);
    expect(secRes.status).toBe("failed");
    expect(secRes.errors?.[0]).toMatch(/possible secrets/i);
    expect(secRes.errors?.[0]).not.toMatch(/invalid JSON/i);
    expect(secRes.errors?.[0]).not.toContain(leaked);
  });
});
