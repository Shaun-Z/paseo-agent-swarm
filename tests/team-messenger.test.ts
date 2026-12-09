import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { serializeTeamConfig } from "../server/team-config";
import { ensureTeamStorage } from "../server/team-environment";
import { createTeamSendMessageTool, readFeedLedger, readTeamFeed } from "../server/team-messenger";
import { MEMBER_LABEL, runtimeFile, TEAM_LABEL } from "../shared/research-team";
import { teamFeedFile } from "../shared/team-storage";
import { teamFixture } from "./fixtures/research";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function setupMessenger() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paseo-messenger-")));
  roots.push(root);
  const team = teamFixture();
  await mkdir(join(root, ".agents"), { recursive: true });
  await writeFile(join(root, ".agents/team.yaml"), serializeTeamConfig("team.yaml", team));

  const sendCalls: { agentId: string; text: string; options: unknown }[] = [];
  const agents = [
    { id: "agent-lead", workspaceId: "w1", archivedAt: null, labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "lead" } },
    { id: "agent-coder-a", workspaceId: "w1", archivedAt: null, labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "coder-a" } },
    { id: "agent-coder-b", workspaceId: "w1", archivedAt: null, labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "coder-b" } },
  ];

  const runtime = join(root, runtimeFile(team.id));
  const writeBindings = async (overrides: Record<string, string | null> = {}, workspaceId = "w1") => {
    await mkdir(dirname(runtime), { recursive: true });
    await writeFile(runtime, JSON.stringify({
      workspaceId,
      members: agents.flatMap(agent => {
        const id = agent.labels[MEMBER_LABEL];
        return overrides[id] === null ? [] : [{ id, agentId: overrides[id] ?? agent.id, fingerprint: "" }];
      }),
    }));
  };
  await writeBindings();

  const paseo = {
    projects: { list: async () => ({ projects: [{ projectId: "p1", projectCustomName: "Proj", projectDisplayName: "Proj", projectRootPath: root }] }) },
    workspaces: {
      list: async () => ({ entries: [{ id: "w1", projectId: "p1", name: team.workspace }], pageInfo: { hasMore: false, nextCursor: null } }),
      ref: () => ({ refresh: async () => ({ id: "w1", projectId: "p1", projectCustomName: "Proj", projectDisplayName: "Proj", projectRootPath: root, name: team.workspace }) }),
    },
    agents: {
      list: async () => ({ entries: agents.map(agent => ({ agent })), pageInfo: { hasMore: false, nextCursor: null } }),
      ref: (agentId: string) => ({
        refresh: async () => ({ agent: agents.find(agent => agent.id === agentId) }),
        send: async (text: string, options: unknown) => {
          sendCalls.push({ agentId, text, options });
        },
      }),
    },
  } as unknown as PluginHandlerContext["paseo"];

  const tool = createTeamSendMessageTool({
    projectRoot: root,
    projectId: "p1",
    projectName: "Proj",
    workspaceId: "w1",
    teamId: team.id,
    senderMemberId: "lead",
    senderAgentId: "agent-lead",
    paseo,
    ensureStorage: ensureTeamStorage,
  });

  const ctx = {
    agent: { id: "agent-lead", workspaceId: "w1", parentAgentId: null, provider: "test", cwd: root, title: "Lead", background: false, metadata: {} },
    paseo,
    signal: new AbortController().signal,
  };

  return { root, team, paseo, tool, ctx, sendCalls, agents, runtime, writeBindings };
}

describe("team_send_message tool and feed ledger", () => {
  const message = { toMemberId: "coder-a", threadId: "test-thread", summary: "Check results", body: "Check the fixture result." };

  it("verifies the live sender for an uncapped message with default Role grants", async () => {
    const { agents, ctx, sendCalls, tool } = await setupMessenger();
    agents[0]!.labels[MEMBER_LABEL] = "former-lead";

    const result = await tool.execute(message, ctx);

    expect(result).toMatchObject({ isError: true, text: expect.stringMatching(/could not be verified/) });
    expect(sendCalls).toHaveLength(0);
  });

  it.each(["lead", "coder-a"])("requires the current runtime session for %s on an uncapped send", async memberId => {
    const { ctx, root, sendCalls, team, tool, writeBindings } = await setupMessenger();
    await writeBindings({ [memberId]: "previous-session" });

    const result = await tool.execute(message, ctx);

    expect(result).toMatchObject({ isError: true });
    expect(sendCalls).toHaveLength(0);
    expect(await readFeedLedger(root, team.id)).toEqual([]);
  });

  it.each([
    ["missing directory record", async ({ runtime }) => unlink(runtime)],
    ["unreadable directory record", async ({ runtime }) => writeFile(runtime, "{")],
    ["foreign Workspace", async ({ writeBindings }) => writeBindings({}, "previous-workspace")],
    ["missing recipient row", async ({ writeBindings }) => writeBindings({ "coder-a": null })],
  ] as [string, (fixture: Awaited<ReturnType<typeof setupMessenger>>) => Promise<void>][])(
    "uses label routing and recommends Apply during runtime recovery with a %s",
    async (_case, changeBindings) => {
      const f = await setupMessenger();
      await changeBindings(f);

      const result = await f.tool.execute(message, f.ctx);

      expect(result.isError).toBeUndefined();
      expect(result.text).toMatch(/runtime bindings.*Apply/);
      expect(f.sendCalls.map(call => call.agentId)).toEqual(["agent-coder-a"]);
    },
  );

  it.each(["\n", "\r", "\r\n"])("requires a single-line summary with %j", async newline => {
    const { tool } = await setupMessenger();
    expect(() => tool.input.parse({ ...message, summary: `First${newline}Second` })).toThrow();
  });

  it("enforces mandatory summary and threadId format in its Zod schema", async () => {
    const { tool } = await setupMessenger();
    expect(() => tool.input.parse({ toMemberId: "coder-a", threadId: "bad slug!", summary: "hi", body: "body" })).toThrow();
    expect(() => tool.input.parse({ toMemberId: "coder-a", threadId: "valid-slug", summary: "", body: "body" })).toThrow();
    expect(() => tool.input.parse({ toMemberId: "coder-a", threadId: "valid-slug", replyTo: "3", summary: "ok", body: "body" })).toThrow();
  });

  it("delivers queued native messages with server-assigned #seq, writes feed.jsonl, and validates replyTo", async () => {
    const { root, team, tool, ctx, sendCalls, paseo } = await setupMessenger();

    const first = await tool.execute({
      toMemberId: "coder-a",
      threadId: "latency-fix",
      threadTitle: "Latency fix",
      summary: "Profile the hot loop",
      body: "Check `server/loop.ts` for allocations.",
      tag: "task",
    }, ctx);

    expect(first.isError).toBeUndefined();
    expect(first.text).toContain("#1");
    expect(first.text).not.toContain("runtime bindings");
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]?.agentId).toBe("agent-coder-a");
    expect(sendCalls[0]?.options).toMatchObject({ sourceAgentId: "agent-lead", activeTurnBehavior: "queue" });
    expect(sendCalls[0]?.text).toContain("[#1 | thread: latency-fix | task] Summary: Profile the hot loop");
    expect(sendCalls[0]?.text).toContain("Check `server/loop.ts` for allocations.");

    const missingRef = await tool.execute({
      toMemberId: "coder-b",
      threadId: "latency-fix",
      replyTo: "#99",
      summary: "Bad ref",
      body: "Should reject",
    }, ctx);
    expect(missingRef.isError).toBe(true);
    expect(missingRef.text).toBe("Referenced message is unavailable. Cite a message you sent or received.");
    expect(sendCalls).toHaveLength(1);

    const selfMsg = await tool.execute({
      toMemberId: "lead",
      threadId: "latency-fix",
      summary: "Self",
      body: "Should reject",
    }, ctx);
    expect(selfMsg.isError).toBe(true);

    const unknownMember = await tool.execute({
      toMemberId: "ghost",
      threadId: "latency-fix",
      summary: "Ghost",
      body: "Should reject",
    }, ctx);
    expect(unknownMember.isError).toBe(true);

    const second = await tool.execute({
      toMemberId: "coder-b",
      threadId: "latency-fix",
      replyTo: "#1",
      summary: "Cross-check coder-a's benchmark",
      body: "Validate numbers independently.",
    }, ctx);
    expect(second.isError).toBeUndefined();
    expect(second.text).toContain("#2");

    // Tolerates malformed lines in feed.jsonl when reading via RPC
    const ledgerPath = join(root, teamFeedFile(team.id));
    const before = await readFile(ledgerPath, "utf8");
    await writeFile(ledgerPath, `${before}{bad json line\n`);

    const rpcResult = await readTeamFeed({ workspaceId: "w1" }, { paseo });
    expect(rpcResult.teamId).toBe(team.id);
    expect(rpcResult.messages).toHaveLength(2);
    expect(rpcResult.messages.map(m => [m.seq, m.replyToSeq, m.threadId])).toEqual([
      [1, undefined, "latency-fix"],
      [2, 1, "latency-fix"],
    ]);
  });

  it("refuses symlinked feed ledger paths", async () => {
    const { root, team } = await setupMessenger();
    const outside = await realpath(await mkdtemp(join(tmpdir(), "paseo-feed-out-")));
    roots.push(outside);
    await writeFile(join(outside, "leak.jsonl"), "{}\n");
    await ensureTeamStorage(root, team.id);
    await symlink(join(outside, "leak.jsonl"), join(root, teamFeedFile(team.id)));
    await expect(readFeedLedger(root, team.id)).rejects.toThrow("regular Project path");
  });
});
