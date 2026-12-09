import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTeamSendMessageTool, readFeedLedger } from "../server/team-messenger";
import { ensureTeamStorage } from "../server/team-environment";
import { serializeTeamConfig } from "../server/team-config";
import { MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import { buildTeamFeed, type StructuredFeedMessage } from "../shared/team-feed";
import { teamFeedFile } from "../shared/team-storage";
import { teamFixture } from "./fixtures/research";

vi.mock("node:fs/promises", { spy: true });

const roots: string[] = [];
let actual: typeof import("node:fs/promises");
const installPassThrough = () => {
  vi.mocked(appendFile).mockImplementation(((...args: unknown[]) => actual.appendFile(args[0] as never, args[1] as never, args[2] as never)) as never);
};
beforeEach(async () => {
  actual ??= await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  installPassThrough();
});
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  vi.mocked(appendFile).mockReset();
});

const record = (seq: number, body: string): StructuredFeedMessage => ({
  seq, deliveryId: `delivery-${seq}`, threadId: `thread-${seq}`, fromMemberId: "lead", fromAgentId: "agent-lead",
  toMemberId: "coder-a", toAgentId: "agent-coder-a", summary: `summary ${seq}`, body, timestamp: 1_700_000_000_000 + seq,
});
const pending = (seq: number, body: string) => ({ ...record(seq, body), status: "pending" });
const marker = (seq: number, status: "delivered" | "failed") => ({ seq, deliveryId: `delivery-${seq}`, status });
const line = (value: object) => JSON.stringify(value);

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paseo-feed-ledger-")));
  roots.push(root);
  const team = teamFixture();
  await mkdir(join(root, ".agents"), { recursive: true });
  await writeFile(join(root, ".agents/team.yaml"), serializeTeamConfig("team.yaml", team), "utf8");
  const ledger = join(root, teamFeedFile(team.id));
  const sends: { agentId: string; text: string; options?: unknown }[] = [];
  let onSend: (() => Promise<void>) | undefined, sendError: Error | undefined;
  const agents = ["lead", "coder-a", "coder-b"].map(id => ({ id: `agent-${id}`, workspaceId: "w1", archivedAt: null, labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: id } }));
  const workspace = { id: "w1", projectId: "p1", projectRootPath: root, workspaceDirectory: root, name: team.workspace, title: team.workspace };
  const paseo = {
    projects: { list: async () => ({ projects: [{ projectId: "p1", projectRootPath: root, projectDisplayName: "Proj", projectCustomName: "Proj" }] }) },
    workspaces: { list: async () => ({ entries: [workspace] }), ref: () => ({ refresh: async () => workspace }) },
    agents: {
      list: async () => ({ entries: agents.map(agent => ({ agent })) }),
      ref: (agentId: string) => ({
        refresh: async () => ({ agent: agents.find(agent => agent.id === agentId) }),
        send: async (text: string, options?: unknown) => {
          if (sendError) throw sendError;
          sends.push({ agentId, text, options });
          if (onSend) await onSend();
        },
      }),
    },
  } as unknown as PluginHandlerContext["paseo"];
  const tool = createTeamSendMessageTool({
    projectRoot: root, projectId: "p1", projectName: "Proj", workspaceId: "w1", teamId: team.id,
    senderMemberId: "lead", senderAgentId: "agent-lead", paseo, ensureStorage: ensureTeamStorage,
  });
  const context = {
    agent: { id: "agent-lead", workspaceId: "w1", parentAgentId: null, provider: "test", cwd: root, title: "Lead", background: false, metadata: {} },
    paseo, signal: new AbortController().signal,
  };
  const writeLedger = async (lines: string[]) => {
    await mkdir(dirname(ledger), { recursive: true });
    await writeFile(ledger, lines.join("\n"), "utf8");
  };
  return {
    root, team, ledger, sends, tool, context, writeLedger,
    onSend(hook: () => Promise<void>) { onSend = hook; },
    failSend(error: Error | undefined) { sendError = error; },
  };
}
type Fixture = Awaited<ReturnType<typeof setup>>;
const message = { toMemberId: "coder-a", threadId: "ledger-test", summary: "Hand off", body: "Body text" };
const read = (f: Fixture, input: Partial<typeof message> & { replyTo?: string } = {}) => f.tool.execute({ ...message, ...input }, f.context);
const rawLines = async (f: Fixture) => (await readFile(f.ledger, "utf8").catch(() => "")).split("\n").filter(value => value.trim());
const parsedLines = async (f: Fixture) => (await rawLines(f)).flatMap(value => { try { return [JSON.parse(value) as Record<string, unknown>]; } catch { return []; } });
const seqs = async (f: Fixture) => (await readFeedLedger(f.root, f.team.id)).map(entry => entry.seq);
const structuredContent = (result: { structuredContent?: unknown }) => result.structuredContent as { seq?: number; replyTo?: string } | undefined;

describe("#3 team_send_message is write-ahead", () => {
  it("appends the pending record before delivery and hides it until confirmed", async () => {
    const f = await setup();
    let duringDelivery: Record<string, unknown>[] = [];
    f.onSend(async () => { duringDelivery = await parsedLines(f); });

    const result = await read(f);

    expect(result.isError).toBeUndefined();
    expect(duringDelivery).toHaveLength(1);
    expect(duringDelivery[0]).toMatchObject({ seq: 1, status: "pending" });
    expect(duringDelivery[0]?.deliveryId).toBe((f.sends[0]?.options as { messageId?: string } | undefined)?.messageId);
    const visible = await readFeedLedger(f.root, f.team.id);
    expect(visible).toHaveLength(1);
    expect(visible[0]).toMatchObject({ seq: 1, deliveryId: duringDelivery[0]?.deliveryId, body: "Body text" });
  });

  it("returns isError and sends nothing when the pending record cannot be appended", async () => {
    const f = await setup();
    vi.mocked(appendFile).mockImplementationOnce(async () => { throw new Error("disk full"); });

    const result = await read(f);

    expect(result.isError).toBe(true);
    expect(f.sends).toEqual([]);
    expect(await seqs(f)).toEqual([]);
  });

  it("marks the sequence failed and reports it as not delivered when delivery throws", async () => {
    const f = await setup();
    f.failSend(new Error("agent offline"));

    const result = await read(f);

    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/not delivered/i);
    const lines = (await parsedLines(f)).filter(entry => entry.seq === 1);
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines.some(entry => entry.status === "failed")).toBe(true);
    // A failed record is never presented as a delivered feed message.
    expect(await seqs(f)).toEqual([]);
  });

  it("never reuses a sequence, including one that failed", async () => {
    const f = await setup();
    expect(structuredContent(await read(f))?.seq).toBe(1);

    f.failSend(new Error("agent offline"));
    expect((await read(f)).isError).toBe(true);
    f.failSend(undefined);

    const third = await read(f);
    expect(third.isError).toBeUndefined();
    expect(structuredContent(third)?.seq).toBe(3);
    expect(await seqs(f)).toEqual([1, 3]);
  });

  it("reports a delivered message as success when only the confirmation cannot be recorded", async () => {
    const f = await setup();
    let appends = 0;
    vi.mocked(appendFile).mockImplementation(((...args: unknown[]) => {
      appends += 1;
      // First append is the pending record; the confirmation marker is the failure.
      if (appends === 2) return Promise.reject(new Error("disk full"));
      return actual.appendFile(args[0] as never, args[1] as never, args[2] as never);
    }) as never);

    const result = await read(f);

    expect(result.isError).toBeUndefined();
    expect(result.text).toMatch(/could not record/i);
    expect(result.text).not.toMatch(/not delivered/i);
    expect(f.sends).toHaveLength(1);
    expect(appends).toBe(2);
    // The crash-left pending record is hidden, and the next message does not reuse its seq.
    expect(await seqs(f)).toEqual([]);

    installPassThrough();
    const next = await read(f);
    expect(structuredContent(next)?.seq).toBe(2);
    expect(await seqs(f)).toEqual([2]);
  });
});

describe("#4 a torn last line", () => {
  it("skips the torn line on read and still appends parseable records on their own lines", async () => {
    const f = await setup();
    await f.writeLedger([line(record(1, "first")), '{"seq":2,"deliveryId":"torn"']);

    expect(await seqs(f)).toEqual([1]);

    const result = await read(f);

    expect(result.isError).toBeUndefined();
    const lines = await rawLines(f);
    // legacy, torn fragment, then the two write-ahead lines of the approved D11 format.
    expect(lines).toHaveLength(4);
    expect(lines[1]).toBe('{"seq":2,"deliveryId":"torn"');
    const appended = lines.slice(2).map(value => JSON.parse(value) as Record<string, unknown>);
    expect(appended.map(entry => entry.seq)).toEqual([2, 2]);
    expect(appended.at(-1)?.status).toBe("delivered");
    expect(await seqs(f)).toEqual([1, 2]);
  });
});

describe("#5 ledger duplicates, status and thread ids", () => {
  it("keeps the first record for a repeated sequence", async () => {
    const f = await setup();
    await f.writeLedger([line(record(1, "first")), line(record(1, "second"))]);

    const records = await readFeedLedger(f.root, f.team.id);

    expect(records).toHaveLength(1);
    expect(records[0]?.body).toBe("first");
  });

  it("reads status-less legacy records as delivered and hides pending or failed ones", async () => {
    const f = await setup();
    await f.writeLedger([line(record(1, "legacy")), line(pending(2, "crashed")), line(record(3, "failed body")), line(marker(3, "failed"))]);

    expect(await seqs(f)).toEqual([1]);
  });

  it("reserves the next sequence above every safe positive parsed seq, including orphan markers", async () => {
    const f = await setup();
    await f.writeLedger([
      line(record(5, "delivered")),
      line(marker(9, "failed")),
      '{"seq":"11","deliveryId":"not-a-number"}',
      '{"seq":-4,"deliveryId":"negative"}',
      '{"seq":1e400,"deliveryId":"not-finite"}',
    ]);

    const result = await read(f);

    expect(result.isError).toBeUndefined();
    expect(structuredContent(result)?.seq).toBe(10);
  });

  it("returns the same citation error for an absent message and another pair's records", async () => {
    const f = await setup();
    const unrelated = (seq: number) => ({
      ...record(seq, "Peer discussion"),
      fromMemberId: "coder-b", fromAgentId: "agent-coder-b", threadId: "peer-thread",
    });
    await f.writeLedger([
      line(unrelated(1)),
      line({ ...unrelated(2), status: "pending" }),
      line(unrelated(3)), line(marker(3, "failed")),
    ]);

    const missing = await read(f, { replyTo: "#99" });
    expect(missing.isError).toBe(true);
    expect(missing.text).not.toContain("peer-thread");
    for (const replyTo of ["#1", "#2", "#3"]) {
      expect(await read(f, { replyTo })).toEqual(missing);
    }
    expect(f.sends).toEqual([]);
  });

  it("accepts a delivered, legacy or pending reply target and rejects a failed one", async () => {
    const f = await setup();
    await f.writeLedger([
      line(record(1, "delivered body")), line(marker(1, "delivered")),
      line(record(2, "legacy body")),
      line(pending(3, "crashed pending")),
      line(record(4, "failed body")), line(marker(4, "failed")),
    ]);

    expect(structuredContent(await read(f, { replyTo: "#1" }))?.replyTo).toBe("#1");
    expect(structuredContent(await read(f, { replyTo: "#2" }))?.replyTo).toBe("#2");
    // A crash-left pending record is still a valid reference target.
    expect(structuredContent(await read(f, { replyTo: "#3" }))?.replyTo).toBe("#3");

    const rejected = await read(f, { replyTo: "#4" });
    expect(rejected.isError).toBe(true);
    expect(rejected.text).toBe("Referenced message is unavailable. Cite a message you sent or received.");
  });

  it("drops an invalid thread id from the ledger while keeping the message", async () => {
    const f = await setup();
    await f.writeLedger([line({ ...record(1, "kept"), threadId: "inferred:abc" })]);

    const records = await readFeedLedger(f.root, f.team.id);

    expect(records).toHaveLength(1);
    expect(records[0]?.threadId).toBeUndefined();
  });

  it("shows a crash-left pending delivery exactly once from the timeline", async () => {
    const f = await setup();
    await f.writeLedger([line(pending(1, "hello from coder"))]);
    const pages = [{
      recipient: "agent-lead", epoch: "e1",
      entries: [{ seqStart: 1, seqEnd: 1, timestamp: "2026-11-30T10:00:00Z", item: { type: "tool_call", callId: "native-1", name: "agent_message", status: "completed", agentMessage: { event: "message", sender: { id: "agent-coder-a" }, text: "hello from coder" } } }],
    }];
    const identities = new Map([["agent-lead", "lead"], ["agent-coder-a", "coder-a"]]);

    const feed = buildTeamFeed({ pages, structured: await readFeedLedger(f.root, f.team.id), identities, orchestratorMemberId: "lead" });

    expect(feed.allItems.filter(item => item.body.includes("hello from coder"))).toHaveLength(1);
  });
});
