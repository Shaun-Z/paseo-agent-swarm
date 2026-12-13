import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readConfirmation } from "../../server/shadow/confirmation";
import { judgeReport } from "../../shared/shadow-evidence";
import { shadowOperations, shadowReport } from "../../shared/shadow-rpc";
import { suffix } from "../kernel-client/fake-kernel";
import { gatedKernel, shadowFixture, workspaceId } from "./passphrase-fixture";

const counts = { match: 1, expected_difference: 0, mismatch: 0, incomplete: 0, missing: 0, late: 0, expired: 0, dropped: 0, recorded_only: 0,
  no_evidence: false, by_code: {}, codes_truncated: false };
const row = (operation: string, change: object = {}) => ({ operation, stage: "outcome", counts: { ...counts, ...change } });
const captures = [{ run_id: "run", count: 1, min_ordinal: 1, max_ordinal: 1, ordinal_gaps: 0, ordinal_duplicates: 0 }];
const applyGap = { source: "observer", reason: "apply_before_window", count: 1, from: 1, to: 1 };
const window = { window_id: `win_${suffix}`, state: "open", opened_at: 1, policy_revision: 1, mode_revision: 1, control_revision: 1, observer: `obs_${suffix}`,
  open_operation_id: "open", baseline_trusted: true, control_rollback: false, comparator_version: "kernel-0.2.0/1",
  trust: { host: "mixed", members_sandboxed: false, operator_approved_baseline: true }, captures, captures_truncated: false };
const report = (change: object = {}, inWindow: object = {}) => shadowReport.parse({ window: { ...window, ...inWindow },
  rows: shadowOperations.map(operation => row(operation)), gaps: [], gaps_truncated: false, ...change });

describe("what a report proves", () => {
  it("has nothing open when every operation was compared", () => {
    expect(judgeReport(report())).toEqual({ usable: true, differences: [], unpaired: [] });
  });

  it.each([
    ["an untrusted baseline", { baseline_trusted: false }], ["a discarded window", { state: "discarded" }], ["a rollback", { control_rollback: true }],
    ["no capture", { captures: [] }], ["no approved baseline", { trust: { ...window.trust, operator_approved_baseline: false } }],
  ])("is no evidence with %s", (_label, change) => { expect(judgeReport(report({}, change)).usable).toBe(false); });

  it("names operations with a difference and those without a pair", () => {
    const rows = [row("spawn", { mismatch: 2 }), row("reset", { no_evidence: true }), row("feed", { expected_difference: 3 })];
    const { differences, unpaired } = judgeReport(report({ rows }));
    expect(differences).toEqual(["spawn"]);
    expect(unpaired).toEqual(shadowOperations.filter(operation => operation !== "spawn" && operation !== "feed"));
  });

  it.each([["the Apply came before the window", { gaps: [applyGap] }], ["the list of gaps is cut", { gaps_truncated: true }]])(
    "does not count Apply when %s", (_label, change) => { expect(judgeReport(report(change)).unpaired).toEqual(["apply"]); });
});

describe.skipIf(process.platform !== "linux")("the user's confirmation", { timeout: 40_000 }, () => {
  async function fixture(passphrase = false) {
    const x = await shadowFixture();
    const kernel = await gatedKernel(x, false);
    await x.act({ action: "enrol", workspaceId });
    await x.act({ action: "mode", workspaceId, mode: "shadow", host: "mixed", membersSandboxed: false });
    await x.act({ action: "apply", workspaceId });
    await x.settled({ baseline: true, window: true });
    const { continuation } = await x.act({ action: "diagnostics", workspaceId });
    kernel.control.passphrase = passphrase;
    const shown = (change: object) => {
      const { window: current, ...rest } = report(change);
      kernel.control.report = { ...rest, window: { ...kernel.window(), captures: current.captures } };
    };
    shown({});
    return { ...x, kernel, continuation, shown, saved: () => readConfirmation(x.paths, x.row()!) };
  }

  it("saves what the kernel reports, and only waivers for operations without a pair", async () => {
    const x = await fixture();
    x.shown({ rows: shadowOperations.filter(operation => operation !== "reset" && operation !== "restore")
      .map(operation => row(operation, { mismatch: operation === "spawn" ? 1 : 0 })) });
    expect(await x.confirm(x.continuation, ["reset", "spawn"])).toEqual({ state: "saved", differences: ["spawn"], missing: ["restore"] });
    expect(await x.saved()).toMatchObject({ windowId: x.row()!.window!.id, baselineDigest: x.row()!.baselineDigest, operator: `op_${suffix}`,
      differences: ["spawn"], unpaired: ["reset", "restore"], accepted: ["reset"] });
    const file = JSON.parse(await readFile(join(x.paths.control, `comparison-${x.row()!.key}.json`), "utf8"));
    expect(Object.keys(file).sort()).toEqual(["accepted", "baselineDigest", "confirmedAt", "differences", "format", "operator", "unpaired", "windowId"]);
  });

  it("needs the read approval of an Operator with a passphrase, then uses it", async () => {
    const x = await fixture(true);
    const first = await x.confirm(x.continuation);
    if (first.state !== "approval") throw new Error(`Expected an approval, found ${first.state}.`);
    expect(await x.saved()).toBeUndefined();
    await x.kernel.approve(first.command);
    expect(await x.confirm(x.continuation)).toEqual({ state: "saved", differences: [], missing: [] });
  });

  it("saves nothing for a report that is no evidence, or without the current view", async () => {
    const x = await fixture();
    x.kernel.control.report = { window: { ...x.kernel.window(), captures: [] } };
    expect(await x.confirm(x.continuation)).toEqual({ state: "unusable" });
    x.shown({});
    await expect(x.confirm("0".repeat(64))).rejects.toThrow("A current host approval is required for this view.");
    expect(await x.saved()).toBeUndefined();
  });

  it("no longer counts after a new window", async () => {
    const x = await fixture();
    await x.confirm(x.continuation);
    expect(await x.saved()).toBeDefined();
    const before = x.row()!;
    expect(await readConfirmation(x.paths, { ...before, window: { ...before.window!, id: `win_${"1".repeat(26)}` } })).toBeUndefined();
    expect(await readConfirmation(x.paths, { ...before, baselineDigest: `sha256:${"0".repeat(64)}` })).toBeUndefined();
    await x.act({ action: "mode", workspaceId, mode: "off", host: "mixed", membersSandboxed: false });
    expect(await x.saved()).toBeUndefined();
  });
});
