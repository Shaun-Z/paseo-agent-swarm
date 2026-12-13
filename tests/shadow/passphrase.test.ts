import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyResearch } from "../../server/research-team";
import { teamFixture } from "../fixtures/research";
import { gatedKernel, gateMethods, shadowFixture, workspaceId } from "./passphrase-fixture";

const shadow = { action: "mode", workspaceId, mode: "shadow", host: "mixed", membersSandboxed: false } as const;
const off = { ...shadow, mode: "off" } as const;
const enrol = { action: "enrol", workspaceId } as const;

describe.skipIf(process.platform !== "linux")("Shadow actions of an Operator with a passphrase", { timeout: 40_000 }, () => {
  afterEach(() => { vi.useRealTimers(); });

  async function fixture(passphrase = true) {
    const x = await shadowFixture();
    const kernel = await gatedKernel(x, passphrase);
    const approveNext = async (method: string, ...how: [receipt?: Record<string, unknown>, grant?: boolean]) =>
      kernel.approve((await x.waiting(method)).command, ...how);
    /** Register the Swarm without a passphrase, then give the Operator one. */
    const enrolled = async () => {
      kernel.control.passphrase = false;
      await x.act(enrol);
      await x.act(shadow);
      kernel.control.passphrase = true;
      kernel.requests.length = 0;
    };
    const files = async () => (await readdir(x.paths.approvals)).filter(name => /^re(quest|ceipt)-/.test(name));
    return { ...x, kernel, approveNext, enrolled, files };
  }

  it("without a passphrase, sends every request once and shows nothing new", async () => {
    const x = await fixture(false);
    await expect(x.act(enrol)).resolves.toMatchObject({ outcome: "complete" });
    await expect(x.act(shadow)).resolves.toMatchObject({ outcome: "complete" });
    await expect(x.act({ action: "apply", workspaceId })).resolves.toMatchObject({ outcome: "pending" });
    await x.settled({ baseline: true, window: true });
    await expect(x.act(off)).resolves.toMatchObject({ outcome: "complete" });
    expect(x.kernel.requests.map(({ method }) => method)).toEqual(gateMethods);
    const [register, commit, open, close] = x.kernel.requests.map(({ params }) => Object.keys(params).sort());
    expect(register).toEqual(["locator", "operation_id", "team_id"]);
    expect(commit).toEqual(["digest", "expected_revision", "operation_id", "policy", "swarm_id"]);
    expect(open).toEqual(["control_revision", "mode_revision", "observed_from", "observer", "operation_id", "policy_revision", "scope", "swarm_id", "trust"]);
    expect(close).toEqual(["operation_id", "reason", "window_id"]);
    expect((await x.state()).approval).toBeUndefined();
    expect(await x.files()).toEqual([]);
  });

  it("waits for one approval for each request, then sends the same request again", async () => {
    const x = await fixture();
    await expect(x.act(enrol)).resolves.toMatchObject({ outcome: "approval" });
    const { command } = await x.waiting("swarm.register");
    expect(command).toContain(`'${x.home}/fake-kernel' --home '${x.paths.kernel}' operator approve --request '${x.paths.approvals}/request-`);
    // The lane is taken for minutes, so another action gets an answer now.
    await expect(x.act(enrol)).rejects.toThrow("Another kernel approval is waiting.");
    const file = await x.kernel.approve(command);
    expect(file).toMatchObject({ format: 1, kind: "operation", params: x.kernel.requests[0]!.params });
    await x.settled({ enrolled: true });

    await expect(x.act(shadow)).resolves.toMatchObject({ outcome: "complete" });
    await expect(x.act({ action: "apply", workspaceId })).resolves.toMatchObject({ outcome: "pending" });
    await x.approveNext("policy.commit");
    await x.approveNext("shadow.window.open");
    await x.settled({ baseline: true, window: true });
    await expect(x.act(off)).resolves.toMatchObject({ outcome: "approval" });
    await x.approveNext("shadow.window.close");
    await vi.waitFor(() => expect(x.row()).toMatchObject({ mode: "off", pendingWindow: undefined, window: undefined }), { timeout: 5_000 });

    expect(x.kernel.requests.map(({ method }) => method)).toEqual(gateMethods.flatMap(method => [method, method]));
    for (let index = 0; index < x.kernel.requests.length; index += 2) {
      const [first, second] = x.kernel.requests.slice(index, index + 2);
      expect([first!.refused, second!.refused]).toEqual([true, false]);
      expect(second!.params).toEqual(first!.params);
    }
    expect((await x.state()).approval).toBeUndefined();
    expect(await x.files()).toEqual([]);
  });

  it.each(["cancelled", "expired", "foreign receipt", "used grant"] as const)("changes nothing in the kernel when the approval ends (%s)", async how => {
    const x = await fixture();
    if (how === "expired") vi.useFakeTimers({ toFake: ["Date"] });
    await x.act(enrol);
    const { id, command } = await x.waiting("swarm.register");
    expect(await x.cancel("00000000-0000-4000-8000-000000000000")).toEqual({ cancelled: false });
    if (how === "cancelled") expect(await x.cancel(id)).toEqual({ cancelled: true });
    if (how === "expired") vi.setSystemTime(Date.now() + 5 * 60_000);
    if (how === "foreign receipt") await x.kernel.approve(command, { digest: `sha256:${"0".repeat(64)}` }, false);
    if (how === "used grant") await x.kernel.approve(command, {}, false);
    await x.settled({ enrolled: false, approval: { state: how === "cancelled" || how === "expired" ? how : "failed" } });
    expect(x.kernel.requests).toHaveLength(how === "used grant" ? 2 : 1);
    expect(x.kernel.requests.every(request => request.refused)).toBe(true);
    expect(await x.files()).toEqual([]);

    // The next action starts with a clean state.
    await x.act(enrol);
    await x.approveNext("swarm.register");
    await x.settled({ enrolled: true });
    expect((await x.state()).approval).toBeUndefined();
  });

  it("does not send a baseline that changed while the approval was open", async () => {
    const x = await fixture();
    await x.enrolled();
    await x.act({ action: "apply", workspaceId });
    const { command } = await x.waiting("policy.commit");
    const team = teamFixture();
    await applyResearch({ workspaceId, team: { ...team, roles: [...team.roles, { id: "reviewer", name: "Reviewer", promptFiles: [] }] }, bindings: {} }, x.context);
    await x.kernel.approve(command);
    await x.settled({ baseline: false, approval: { state: "failed" } });
    expect(x.kernel.requests.filter(({ method }) => method === "policy.commit")).toHaveLength(1);
    await vi.waitFor(() => expect(x.row()!.pendingBaseline).toBeUndefined());
  });

  it("keeps a committed baseline when nobody approves its window, and asks again after off and on", async () => {
    const x = await fixture();
    await x.enrolled();
    await x.act({ action: "apply", workspaceId });
    await x.approveNext("policy.commit");
    await x.cancel((await x.waiting("shadow.window.open")).id);
    await x.settled({ baseline: true, window: false, approval: { state: "cancelled" } });
    await vi.waitFor(() => expect(x.row()!.pendingWindow).toBeUndefined());
    await expect(x.act(off)).resolves.toMatchObject({ outcome: "complete" });
    await expect(x.act(shadow)).resolves.toMatchObject({ outcome: "approval" });
    await x.approveNext("shadow.window.open");
    await x.settled({ window: true });
  });

  it("finds a window again after a lost answer without another approval", async () => {
    const x = await fixture();
    await x.enrolled();
    await x.act({ action: "apply", workspaceId });
    await x.approveNext("policy.commit");
    const { command } = await x.waiting("shadow.window.open");
    x.kernel.control.loseAnswer = "shadow.window.open";
    await x.kernel.approve(command);
    await x.settled({ window: false, approval: { state: "failed" } });
    await x.recover();
    expect(await x.state()).toMatchObject({ window: true });
    expect((await x.state()).approval).toBeUndefined();
    // The refused one, the one without an answer and the repeated one.
    const opens = x.kernel.requests.filter(({ method }) => method === "shadow.window.open");
    expect(opens.map(({ refused }) => refused)).toEqual([true, false, false]);
    expect(opens[2]!.params).toEqual(opens[0]!.params);
  });

  it("ends the wait when the plugin stops, and settles the window after the restart", async () => {
    const x = await fixture();
    await x.enrolled();
    await x.act({ action: "apply", workspaceId });
    await x.approveNext("policy.commit");
    await x.waiting("shadow.window.open");
    await x.restart();
    expect((await x.state()).approval).toBeUndefined();
    expect(x.row()!.pendingWindow).toBeDefined();
    await x.recover();
    expect(x.row()).toMatchObject({ baselineTrusted: true, pendingWindow: undefined, window: undefined });
    expect(x.kernel.window()).toBeUndefined();
    await vi.waitFor(async () => expect(await x.files()).toEqual([]));
  });

  it.each([true, false])("settles a baseline that nobody had approved when the plugin stopped (approved afterwards: %s)", async late => {
    const x = await fixture();
    await x.enrolled();
    await x.act({ action: "apply", workspaceId });
    const { command } = await x.waiting("policy.commit");
    await x.restart();
    expect(x.row()!.pendingBaseline).toBeDefined();
    // Nobody sends the request any more, so this grant stays unused.
    if (late) await x.kernel.approve(command);
    await x.recover();
    expect(x.row()).toMatchObject({ baselineTrusted: false, baselineRevision: 0, pendingBaseline: undefined });
    expect(x.kernel.requests.map(({ method, refused }) => [method, refused])).toEqual([["policy.commit", true]]);
    expect(await x.files()).toEqual([]);
    expect((await x.state()).approval).toBeUndefined();

    await x.act({ action: "apply", workspaceId });
    await x.approveNext("policy.commit");
    await x.approveNext("shadow.window.open");
    await x.settled({ baseline: true, window: true });
  });

  it("leaves a baseline pending when its request had no approval file, as without a passphrase", async () => {
    const x = await fixture();
    await x.enrolled();
    await x.act({ action: "apply", workspaceId });
    await x.waiting("policy.commit");
    await x.restart();
    for (const name of await x.files()) await rm(join(x.paths.approvals, name));
    // The kernel has no first baseline, and nothing proves here that it will not get one.
    await expect(x.recover()).rejects.toMatchObject({ code: "not_found" });
    expect(x.row()!.pendingBaseline).toBeDefined();
  });

  it("uses the approval after the kernel closed the idle connection", async () => {
    const x = await fixture();
    await x.act(enrol);
    const { command } = await x.waiting("swarm.register");
    x.kernel.control.drop();
    await x.kernel.approve(command);
    await x.settled({ enrolled: true });
    expect(x.kernel.requests.map(({ refused }) => refused)).toEqual([true, false]);
  });

  it("shows the read command once, then the records", async () => {
    const x = await fixture();
    await x.enrolled();
    const { continuation } = await x.act({ action: "diagnostics", workspaceId });
    const first = await x.diagnostics(continuation);
    expect(first.windows).toBeUndefined();
    expect(first.approval!.command).toMatch(/--ttl-seconds 900$/);
    // Looking again does not make another request file.
    expect((await x.diagnostics(continuation)).approval).toEqual(first.approval);
    const file = await x.kernel.approve(first.approval!.command);
    expect(file).toMatchObject({ kind: "read", method: "shadow.windows", params: { swarm_id: expect.any(String) } });
    expect(Object.keys(file.params)).toEqual(["swarm_id"]);
    const second = await x.diagnostics(continuation);
    expect(second.windows).toEqual({ windows: [] });
    expect(second.approval).toBeUndefined();
    expect(await x.files()).toEqual([]);
    // A restarted kernel has forgotten the approval.
    x.kernel.control.readable = false;
    const third = await x.diagnostics(continuation);
    await x.kernel.approve(third.approval!.command, {}, false);
    expect((await x.diagnostics(continuation)).approval!.command).not.toBe(third.approval!.command);
  });
});
