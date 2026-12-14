import { appendFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { readKernelFeed, saveKernelFeed } from "../../server/kernel-feed";
import type { SwitchedSwarm, SwitchedSwarms } from "../../server/primary/switched";
import { applyResearch } from "../../server/research-team";
import { readTeamFeed } from "../../server/team-messenger";
import type { StructuredFeedMessage } from "../../shared/team-feed";
import { teamKernelFeedFile } from "../../shared/team-storage";
import { teamFixture } from "../fixtures/research";
import { createServerFixture } from "../fixtures/team-server";

const team = teamFixture();
const message = (seq: number, overrides: Partial<StructuredFeedMessage> = {}): StructuredFeedMessage => ({
  seq, deliveryId: `dlv_${seq}`, threadId: "history", fromMemberId: "lead", toMemberId: "helper",
  fromAgentId: "lead-old", toAgentId: "helper-old", summary: "Historic message", body: "Earlier content.",
  timestamp: seq, deliveryStatus: "queued", ...overrides,
});

async function fixture(current: StructuredFeedMessage[]) {
  const f = await createServerFixture();
  onTestFinished(f.cleanup);
  const workspaceId = "wks";
  await applyResearch({ workspaceId, team, bindings: {} }, f.ctx);
  const swarm: Pick<SwitchedSwarm, "feed"> = { feed: async () => ({ live: true, messages: current }) };
  const kernel: SwitchedSwarms = {
    switched: async () => swarm as SwitchedSwarm,
    stopWhileSwitching: async () => undefined,
    stopPending: async () => false,
    unsavedMessages: async () => undefined,
    opened: async () => {},
  };
  return {
    path: join(f.root, teamKernelFeedFile(team.id)),
    read: (limit: number) => readKernelFeed(f.root, team.id, limit),
    feed: (before?: number) => readTeamFeed({ workspaceId, ...(before === undefined ? {} : { before }) }, f.ctx, kernel),
    save: (messages: StructuredFeedMessage[]) => saveKernelFeed(f.root, team.id, messages),
  };
}

const current = [
  message(1, { fromAgentId: "lead-new", toAgentId: "kernel:helper", deliveryStatus: "delivered" }),
  message(2, { fromAgentId: "lead-new", toAgentId: "helper-reused", deliveryStatus: "failed" }),
  message(3, { fromAgentId: "lead-new", toAgentId: "helper-reused", deliveryStatus: "expired", body: "Newer content." }),
  message(4, { fromAgentId: "kernel:lead", toAgentId: "helper-reused" }),
  message(5, { fromAgentId: "lead-new", toAgentId: "helper-reused", deliveryId: "dlv_new" }),
];
const prior = [
  message(1),
  message(2, { fromAgentId: "kernel:lead" }),
  message(3, { toAgentId: "kernel:helper" }),
  message(4),
];
const expected = [
  { ...current[0]!, fromAgentId: "lead-old", toAgentId: "helper-old" },
  { ...current[1]!, toAgentId: "helper-old" },
  { ...current[2]!, fromAgentId: "lead-old" },
  { ...current[3]!, fromAgentId: "lead-old", toAgentId: "helper-old" },
  current[4]!,
];

it("uses saved sessions field by field in the live Feed and retains the current delivery fields", async () => {
  const x = await fixture(current);
  await x.save(prior);
  expect(await x.feed()).toMatchObject({ kernel: { state: "connected" }, messages: expected });
});

it("uses the same per-field rule when writing the saved copy", async () => {
  const x = await fixture(current);
  await x.save(prior);
  await x.save(current);
  expect(await x.read(10)).toEqual({ messages: expected, older: 0 });
});

it("finds a saved delivery outside the newest page, despite a damaged line", async () => {
  const latest = current[0]!;
  const expectedOld = expected[0]!;
  const x = await fixture([latest]);
  await x.save(Array.from({ length: 221 }, (_, index) => message(index + 1)));
  expect(await x.read(200)).toMatchObject({ older: 21, messages: Array.from({ length: 200 }, (_, index) => ({ seq: index + 22 })) });
  await appendFile(x.path, '{"broken":\n');
  const live = await x.feed();
  expect(live.kernel?.state).toBe("connected");
  expect(live.messages.filter(row => row.deliveryId === latest.deliveryId)).toEqual([expectedOld]);
  expect(live.messages.at(-1)).toEqual(message(221));
  expect((await x.feed(22)).messages).toContainEqual(prior[0]);

  await x.save([latest]);
  const { messages } = await x.read(300);
  expect(messages).toHaveLength(221);
  expect(messages[0]).toEqual(expectedOld);
  expect(messages.at(-1)).toEqual(message(221));
});

it.each(["missing", "unreadable"] as const)("continues to show live deliveries when the copy is %s", async kind => {
  const x = await fixture(current);
  await x.save(prior);
  await x.feed();
  await rm(x.path);
  if (kind === "unreadable") await mkdir(x.path);
  expect(await x.feed()).toMatchObject({ kernel: { state: "connected" }, messages: current });
});
