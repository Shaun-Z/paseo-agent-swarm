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
import { createStewardTools } from "../server/steward";
import { STEWARD_SUBMIT_DRAFT_TOOL } from "../shared/steward";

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

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

/** The Steward submits a draft through its tool, as the host would after validating the input schema. */
async function submit(h: ReturnType<typeof makeHarness>, agentId: string, draft: unknown) {
  const agent = h.fixture.agents.find(entry => entry.id === agentId)!;
  const tool = createStewardTools({ paseo: h.ctx.paseo, agentId, workspaceId: agent.workspaceId!, targetKey: agent.labels[DRAFTER_LABEL]! })
    .find(entry => entry.name === STEWARD_SUBMIT_DRAFT_TOOL)!;
  const parsed = tool.input.safeParse(draft);
  if (!parsed.success) return { isError: true, text: "invalid swarm structure" };
  return tool.execute(parsed.data, { agent: { id: agentId, workspaceId: agent.workspaceId } } as never);
}

describe("TASK-043 Steward conversation launch and error clarity", () => {
  it("AC1: starts every provider as a conversation without outputSchema, keeping the draft contract in the submit tool", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace" });
    const h = makeHarness(fixture);

    for (const launch of [
      { provider: "antigravity", model: "gemini-3", modeId: "auto", thinkingOptionId: "high" },
      { provider: "opencode", model: "sonnet" },
    ]) {
      const started = await startSwarmDraft({ workspaceId: "wks-1", goal: "No structured output", launch }, h.ctx);
      const created = h.createdAgents.find(entry => entry.agentId === started.agentId)!;
      expect(created.outputSchema).toBeUndefined();
      expect(created.config.provider).toBe(`${launch.provider}/${launch.model}`);
      expect(created.config.modeId).toBe(launch.modeId);
      expect(created.config.thinkingOptionId).toBe(launch.thinkingOptionId);
      expect(created.prompt).toContain(STEWARD_SUBMIT_DRAFT_TOOL);
      expect(fixture.agents.find(entry => entry.id === started.agentId)?.archivedAt).toBeNull();
    }
    // Starting the second archived the first; only one Steward runs per target.
    expect(fixture.agents.filter(entry => entry.labels[DRAFTER_LABEL] === "workspace:wks-1" && !entry.archivedAt)).toHaveLength(1);
    await cancelSwarmDraft({ workspaceId: "wks-1" }, h.ctx);
    expect(fixture.agents.filter(entry => entry.labels[DRAFTER_LABEL] && !entry.archivedAt)).toHaveLength(0);
    expect(DRAFTER_TEMP_LABEL).toBeTruthy();
  });

  it("AC3: reports a single-line, length-capped, redacted provider error and separates invalid structure from possible secrets", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace" });
    const h = makeHarness(fixture);
    const fail = (agentId: string, lastError: string) =>
      Object.assign(fixture.agents.find(entry => entry.id === agentId)!, { status: "error", lastError });

    // 1. Clean multi-line + >500 char provider error is flattened to one line and length-capped after the actionable sentence.
    const sClean = await startSwarmDraft(
      { workspaceId: "wks-1", goal: "Clean long error", launch: { provider: "antigravity", model: "gemini-3" } },
      h.ctx,
    );
    fail(sClean.agentId, `Model rejected turn\nWith multi-line detail\r\n${"Z".repeat(600)}`);
    const cleanRes = await swarmDraftStatus({ workspaceId: "wks-1", agentId: sClean.agentId }, h.ctx);
    expect(cleanRes.status).toBe("failed");
    expect(cleanRes.errors).toHaveLength(1);
    const prefix = "The Steward stopped with a provider error. Check its conversation and launch settings, then reply to it or start again. ";
    const cleanText = cleanRes.errors![0]!;
    expect(cleanText.startsWith(prefix)).toBe(true);
    const cleanDetail = cleanText.slice(prefix.length);
    expect(cleanDetail.startsWith("Model rejected turn With multi-line detail ")).toBe(true);
    expect(cleanDetail.endsWith("…")).toBe(true);
    expect(cleanDetail).toHaveLength(500);
    expect(cleanText).not.toMatch(/[\r\n]/);
    // The conversation stays available for a reply.
    expect(fixture.agents.find(entry => entry.id === sClean.agentId)?.archivedAt).toBeNull();

    // 2. Secret-bearing provider errors redact the whole detail.
    const rawSecret1 = "sk-proj-abc12345678901234567890";
    const rawSecret2 = "ghp_abcdefghijklmnopqrstuvwxyz1234567890";
    for (const error of [
      `Rejected with ${rawSecret1}\n${rawSecret2}`,
      `${"A".repeat(550)} ${rawSecret1}`,
      "Request failed api_key=supersecretvalue123",
      "Proxy failed https://user:secretpass@proxy.example",
    ]) {
      const started = await startSwarmDraft(
        { workspaceId: "wks-1", goal: "Secret error redaction", launch: { provider: "antigravity", model: "gemini-3" } },
        h.ctx,
      );
      fail(started.agentId, error);
      const res = await swarmDraftStatus({ workspaceId: "wks-1", agentId: started.agentId }, h.ctx);
      expect(res.status).toBe("failed");
      expect(res.errors?.[0]).toMatch(/provider error/i);
      expect(res.errors?.[0]).toMatch(/redacted/i);
      expect(res.errors?.[0]).not.toMatch(/[\r\n]/);
      for (const secret of [rawSecret1, rawSecret2, "supersecretvalue123", "secretpass"]) expect(res.errors?.[0]).not.toContain(secret);
    }

    // 3. Invalid drafts are refused by the tool without mentioning secrets; the Steward can try again.
    const sInv = await startSwarmDraft(
      { workspaceId: "wks-1", goal: "Invalid output msg", launch: { provider: "opencode", model: "sonnet" } },
      h.ctx,
    );
    for (const invalid of [{ ...VALID_DRAFT, roles: [] }, { ...VALID_DRAFT, orchestratorMemberId: "ghost" }, { rationale: "x" }]) {
      const res = await submit(h, sInv.agentId, invalid);
      expect(res.isError).toBe(true);
      expect(res.text).not.toMatch(/possible secrets/i);
    }
    expect((await swarmDraftStatus({ workspaceId: "wks-1", agentId: sInv.agentId }, h.ctx)).status).toBe("waiting");

    // 4. A secret-bearing draft reports possible secrets without echoing the secret.
    const leaked = "sk-ant-api03-SecretTestValue1234567890123456";
    const secRes = await submit(h, sInv.agentId, { ...VALID_DRAFT, rationale: `Do not leak ${leaked}` });
    expect(secRes.isError).toBe(true);
    expect(secRes.text).toMatch(/possible secrets/i);
    expect(secRes.text).not.toContain(leaked);
  });
});
