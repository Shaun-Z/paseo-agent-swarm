import { access, appendFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openMessageOutbox } from "../../server/provider-queue";
import { withProjectWriteLock } from "../../server/research-team";
import { serializeTeamConfig } from "../../server/team-config";
import { ensureTeamStorage } from "../../server/team-environment";
import { createTeamSendMessageTool, readFeedLedger } from "../../server/team-messenger";
import { deferred, flush, track } from "../fixtures/async";
import { nativeMessaging, nativeSwarm } from "./native-fixture";

// The reader calls this only once it holds the Project lock.
const stopping = vi.hoisted(() => ({ reached: () => {} }));
vi.mock("../../server/team-messenger", async importOriginal => {
  const original = await importOriginal<typeof import("../../server/team-messenger")>();
  return { ...original, withMessagingStopped: ((scope, work) => {
    stopping.reached();
    return original.withMessagingStopped(scope, work);
  }) satisfies typeof original.withMessagingStopped };
});

const ready = { lead: [false, true], "coder-a": [false, true], "coder-b": [false, true] };

it("reports every bound session that matches its saved launch", async () => {
  const x = await nativeSwarm();
  expect(await x.states()).toEqual(ready);
  // The host reports no choice for default thinking.
  const base = x.team.members[2]!;
  await x.apply({ ...x.team, members: [x.team.members[0]!, x.team.members[1]!, { ...base, launchSnapshot: { ...base.launchSnapshot, thinkingOptionId: "default" } }] });
  x.agent("coder-b").thinkingOptionId = null;
  x.agent("coder-b").effectiveThinkingOptionId = "medium";
  expect((await x.states())["coder-b"]![1]).toBe(true);
});

it.each([
  ["model", { model: "alternative" }], ["mode", { currentModeId: "ask" }], ["provider", { provider: "other" }],
  ["archive state", { archivedAt: "now" }], ["Workspace", { workspaceId: "elsewhere" }], ["reported mode", { currentModeId: null }],
])("reports a session whose %s differs", async (_label, patch) => {
  const x = await nativeSwarm();
  Object.assign(x.agent("lead"), patch);
  expect(await x.states()).toEqual({ ...ready, lead: [false, false] });
});

it("reports a thinking option that was changed by hand", async () => {
  const x = await nativeSwarm();
  Object.assign(x.agent("coder-a"), { thinkingOptionId: "low", effectiveThinkingOptionId: "low" });
  expect(await x.states()).toEqual({ ...ready, "coder-a": [false, false] });
});

it("reports a thinking option that the saved launch does not name", async () => {
  const x = await nativeSwarm();
  Object.assign(x.agent("lead"), { thinkingOptionId: "high", effectiveThinkingOptionId: "high" });
  expect(await x.states()).toEqual({ ...ready, lead: [false, false] });
});

it("reports a saved member that was never applied", async () => {
  const x = await nativeSwarm();
  const file = join(x.f.root, x.row.definition);
  const added = { ...x.team.members[2]!, id: "coder-c" };
  await writeFile(file, serializeTeamConfig(file, { ...x.team, members: [...x.team.members, added] }, await readFile(file, "utf8")));
  expect(await x.states()).toEqual({ ...ready, "coder-c": [false, false] });
});

it("reports a pending live update and a pending reload", async () => {
  const x = await nativeSwarm();
  const [lead, coder, other] = x.team.members;
  await x.apply({ ...x.team, members: [lead!, { ...coder!, launchSnapshot: { ...coder!.launchSnapshot, model: "alternative" } }, other!] });
  expect(await x.states()).toEqual({ ...ready, "coder-a": [true, false] });

  const y = await nativeSwarm();
  y.agent("lead").status = "running";
  await writeFile(join(y.f.root, "prompts/anchor.md"), "updated instructions");
  await y.apply();
  expect(await y.states()).toEqual({ ...ready, lead: [true, true] });
});

it("refuses a definition or binding that does not match the enrolment", async () => {
  const x = await nativeSwarm();
  for (const patch of [{ definition: ".agents/swarms/other.yaml" }, { teamId: "other" }, { workspaceId: "elsewhere" }]) {
    await expect(x.reader.read({ ...x.row, ...patch })).rejects.toThrow();
  }
});

it("reads the exact definition text and refuses a missing file", async () => {
  const x = await nativeSwarm();
  const path = join(x.f.root, x.row.definition);
  const text = await readFile(path, "utf8") + "# exact\r\n";
  await writeFile(path, text);
  await expect(x.reader.definition(x.row)).resolves.toBe(text);
  await rm(path);
  await expect(x.reader.definition(x.row)).rejects.toThrow(x.row.definition);
});

it("waits for a send and a native writer in progress, and holds back later ones", async () => {
  const x = await nativeSwarm();
  const { paseo } = x.f.ctx;
  const sending = deferred(), started = deferred();
  const ref = paseo.agents.ref.bind(paseo.agents);
  paseo.agents.ref = (id: string) => ({ ...ref(id), send: async (...args: Parameters<ReturnType<typeof ref>["send"]>) => {
    started.resolve();
    await sending.promise;
    return ref(id).send(...args);
  } });
  const tool = createTeamSendMessageTool({ projectRoot: x.f.root, projectId: "prj_1", projectName: "Demo", workspaceId: "wks", teamId: x.team.id,
    teamFile: x.row.definition, senderMemberId: "lead", senderAgentId: x.orchestratorAgentId, paseo, ensureStorage: ensureTeamStorage });
  const send = async () => tool.execute({ toMemberId: "coder-a", threadId: "t", summary: "s", body: "b" },
    { agent: { id: x.orchestratorAgentId, workspaceId: "wks" } } as never);
  const first = send();
  await started.promise;

  const order: string[] = [];
  const writing = deferred(), written = deferred();
  const earlier = withProjectWriteLock(x.f.root, async () => { writing.resolve(); await written.promise; order.push("earlier writer"); });
  await writing.promise;

  const locked = deferred(), entered = deferred(), leave = deferred();
  let holding = false, inside = false;
  stopping.reached = () => { holding = true; locked.resolve(); };
  onTestFinished(() => { stopping.reached = () => {}; });
  const stopped = track(x.reader.exclusive(x.row, async () => {
    inside = true;
    entered.resolve();
    await leave.promise;
    order.push("switch");
  }));
  await flush();
  expect([holding, inside]).toEqual([false, false]);

  written.resolve();
  await earlier;
  // The later writer starts only once the switch holds the Project lock and waits for the send.
  await Promise.race([locked.promise, entered.promise]);
  const writer = track(withProjectWriteLock(x.f.root, async () => { order.push("later writer"); }));
  await flush();
  expect([stopped.state.done, writer.state.done, inside]).toEqual([false, false, false]);

  sending.resolve();
  expect((await first).isError).toBeFalsy();
  await entered.promise;
  const later = track(send());
  await flush();
  expect([writer.state.done, later.state.done, x.f.sends.length]).toEqual([false, false, 1]);
  leave.resolve();
  await Promise.all([stopped.promise, writer.promise, later.promise]);
  expect(order).toEqual(["earlier writer", "switch", "later writer"]);
  expect(x.f.sends).toHaveLength(2);
});

it("reads the last number from the ledger and the outbox, and counts what a damaged line may have held", async () => {
  const x = await nativeMessaging();
  await expect(x.last()).resolves.toBe(0);
  expect([await x.send("one"), await x.send("two")]).toEqual([true, true]);
  await expect(x.last()).resolves.toBe(2);

  // A cut-off message, zeros after a power loss and a line without a number. Empty lines hold nothing.
  const message = (await readFile(x.file, "utf8")).split("\n")[0]!;
  await appendFile(x.file, `${message.slice(0, 65)}\n\n  \n${"\0".repeat(640)}\n{"status":"pending"}\n`);
  await expect(x.last()).resolves.toBe(2 + 2 + 10 + 1);

  const outbox = await openMessageOutbox({ root: x.f.root, projectId: "prj_1", workspaceId: "wks", teamId: x.team.id }, true);
  const [sent] = await readFeedLedger(x.f.root, x.team.id);
  outbox.items.push({ message: { ...sent!, seq: 40, threadId: "t" }, provider: "codex", expiresAt: 1, status: "expired" });
  await outbox.save();
  await expect(x.last()).resolves.toBe(40 + 13);
});

it("never takes an unreadable ledger or outbox for an empty one", async () => {
  const x = await nativeMessaging();
  await x.send("one");
  const { PASEO_HOME } = process.env;
  vi.stubEnv("PASEO_HOME", "");
  await expect(x.last()).rejects.toThrow();
  vi.stubEnv("PASEO_HOME", PASEO_HOME!);
  await expect(x.last()).resolves.toBe(1);
  await rm(x.file);
  await mkdir(x.file);
  await expect(x.last()).rejects.toThrow();
});

it("continues native numbers after the kernel's last one, without a message in the Feed", async () => {
  const x = await nativeMessaging();
  expect([await x.send("one"), await x.send("two", "#1")]).toEqual([true, true]);
  const before = await x.feed();
  // Nothing to write while the kernel sent nothing.
  const untouched = await readFile(x.file, "utf8");
  await x.writer.continueNumbers(x.row, 2);
  await expect(readFile(x.file, "utf8")).resolves.toBe(untouched);

  // A crash in the middle of an earlier attempt left half a line.
  await appendFile(x.file, '{"seq":');
  for (let attempt = 0; attempt < 2; attempt++) await x.writer.continueNumbers(x.row, 9);
  const lines = (await readFile(x.file, "utf8")).slice(untouched.length).trim().split("\n");
  expect(lines).toEqual(['{"seq":', '{"seq":9,"status":"kernel-handback"}']);
  expect(await x.feed()).toEqual(before);

  // Number 9 is a kernel message, so a native reply cannot cite it. An earlier native one stays what it was.
  await expect(x.send("wrong", "#9")).resolves.toBe(false);
  await expect(x.send("ten", "#1")).resolves.toBe(true);
  expect(await x.feed()).toEqual([...before, [10, "ten", 1]]);
});

it("creates the ledger when the kernel sent the first messages of the Swarm", async () => {
  const x = await nativeMessaging();
  // Without any message there is nothing to continue after, and no file.
  await x.writer.continueNumbers(x.row, 0);
  await expect(access(x.file)).rejects.toMatchObject({ code: "ENOENT" });

  await x.writer.continueNumbers(x.row, 5);
  expect((await stat(x.file)).mode & 0o777).toBe(0o600);
  await expect(readFile(x.file, "utf8")).resolves.toBe('{"seq":5,"status":"kernel-handback"}\n');
  await expect(x.last()).resolves.toBe(5);
  expect(await x.feed()).toEqual([]);
  await expect(x.send("six")).resolves.toBe(true);
  expect(await x.feed()).toEqual([[6, "six", undefined]]);
});
