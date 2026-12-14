// SWARM_KERNEL_BIN=/absolute/path/to/swarm-kernel npx vitest run tests/primary/verifier-d27d.e2e.test.ts
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { parse } from "yaml";
import { checkDigest } from "../../server/primary/panel";
import { stopGenerated } from "../../server/swarm-spawn";
import { behaviourDifferences } from "../../shared/kernel-rpc";
import { teamKernelFeedFile } from "../../shared/team-storage";
import { addGeneratedMember } from "../fixtures/generated-member";
import { workspaceId } from "../shadow/passphrase-fixture";
import { plugin, skip } from "./plugin-fixture";

it.skipIf(!!skip)("keeps both original session IDs and the delivery ID across a second kernel period", async () => {
  let helper!: Awaited<ReturnType<typeof addGeneratedMember>>;
  const x = await plugin(async ({ fixture }) => { helper = await addGeneratedMember(fixture, "research", "helper"); });
  const workspace = { workspaceId };
  const approve = async (run: Promise<unknown>, state: "switched" | "returned") => {
    await Promise.race([x.approveRun(), run]);
    await expect(run).resolves.toMatchObject({ state });
  };
  const switchToKernel = () => approve(x.runtime["runSwitch"](workspace, x.paseo, {}), "switched");
  const handBack = () => approve(x.runtime["runHandback"](x.key, x.paseo, { nativeMode: "shadow" }), "returned");
  const copy = async () => {
    await x.feed();
    const text = await readFile(join(x.fixture.root, teamKernelFeedFile(x.teamId)), "utf8");
    return text.trimEnd().split("\n").map(line => JSON.parse(line));
  };
  const wait = { timeout: 30_000, interval: 100 };
  await switchToKernel();
  await expect(x.send("First period", "lead", "helper")).resolves.toMatchObject({ structuredContent: { seq: 1 } });
  const earlier = await vi.waitFor(async () => {
    const feed = await x.feed();
    expect(feed).toMatchObject({ kernel: { state: "connected" }, messages: [{
      seq: 1, fromAgentId: x.agent("lead").id, toAgentId: helper.agentId, deliveryStatus: "delivered",
    }] });
    return feed.messages[0]!;
  }, wait);
  await stopGenerated(workspace, x.context, x.switched);
  await vi.waitFor(() => expect(x.agent("helper").archivedAt).toBeTruthy(), wait);
  await handBack();
  await vi.waitFor(async () => expect(await copy()).toEqual([earlier]), wait);

  const row = x.row()!;
  await x.act({ action: "apply", workspaceId });
  await x.approveNext("policy.commit");
  await x.approveNext("shadow.window.open");
  await vi.waitFor(() => expect(x.row()!.window?.id).not.toBe(row.window?.id), wait);
  await x.settled({ baseline: true, window: true });
  await x.confirmReport();
  expect(x.row()!.baselineRevision).toBe(row.baselineRevision + 1);
  expect((await x.runtime["runCheck"](workspaceId, x.paseo)).reasons).toEqual([]);
  await switchToKernel();
  const live = await x.feed();
  expect(live.kernel?.state).toBe("connected");
  expect(live.messages).toEqual([earlier]);

  // A fresh delivery proves that the second hand-back wrote the file again.
  await expect(x.send("Second period")).resolves.toMatchObject({ structuredContent: { seq: 2 } });
  await vi.waitFor(async () => expect((await x.feed()).messages[1]).toMatchObject({ seq: 2, deliveryStatus: "delivered" }), wait);
  await handBack();
  await vi.waitFor(async () => expect(await copy()).toMatchObject([earlier, { seq: 2, deliveryStatus: "delivered" }]), wait);
}, 300_000);


it.skipIf(!!skip)("rejects a definition edit made between Apply and the kernel commit", async () => {
  const x = await plugin();
  const row = x.row()!;
  const definition = join(x.fixture.root, row.definition);
  const { goal: _goal, ...team } = parse(await readFile(definition, "utf8"));
  const handwritten = `# Team definition\n${JSON.stringify(team, null, 4)}\n`;
  await writeFile(definition, handwritten);
  await x.act({ action: "apply", workspaceId });
  await x.waiting("policy.commit");
  const applied = await readFile(definition, "utf8");
  expect(applied).not.toBe(handwritten);

  // A comment changes the file bytes while leaving the approved Policy intact.
  const edited = `${applied}# Edited after Apply and before the kernel commit\n`;
  await writeFile(definition, edited);
  await x.approveNext("policy.commit");
  await x.approveNext("shadow.window.open");
  await vi.waitFor(() => {
    expect(x.row()!.baselineRevision).toBe(row.baselineRevision + 1);
    expect(x.row()!.window?.id).not.toBe(row.window?.id);
  }, { timeout: 30_000, interval: 100 });
  expect(await readFile(definition, "utf8")).toBe(edited);

  // Wait for the drift observation before restoring the bytes. It invalidates the baseline independently.
  const check = () => x.runtime["runCheck"](workspaceId, x.paseo);
  await x.settled({ baseline: false, window: true });
  const changed = await check();
  expect(changed.reasons).toEqual(expect.arrayContaining([{ reason: "definition_changed" }, { reason: "baseline_missing" }]));
  const start = (shown: Awaited<ReturnType<typeof check>>) => x.runtime["startRun"]({
    workspaceId, to: "kernel", digest: checkDigest(shown), confirmed: [...behaviourDifferences], endBackgroundWork: false,
  }, x.paseo);

  await writeFile(definition, applied);
  const restored = await check();
  expect(restored.reasons).toEqual([{ reason: "baseline_missing" }]);
  await expect(start(restored)).resolves.toEqual({ state: "refused", reason: "baseline_missing" });

  const editedWindow = x.row()!.window?.id;
  await x.act({ action: "apply", workspaceId });
  await x.approveNext("policy.commit");
  await x.approveNext("shadow.window.open");
  await vi.waitFor(() => expect(x.row()!.window?.id).not.toBe(editedWindow), { timeout: 30_000, interval: 100 });
  await x.settled({ baseline: true, window: true });
  await x.confirmReport();
  expect(x.row()!.baselineRevision).toBe(row.baselineRevision + 2);
  expect((await check()).reasons).toEqual([]);
}, 180_000);
