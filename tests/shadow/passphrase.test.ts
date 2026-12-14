import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";
import { KernelClientError } from "../../server/kernel-client";
import { applyResearch } from "../../server/research-team";
import type { ControlIndex } from "../../server/shadow/control-store";
import { consumeShadow, prepareShadow } from "../../server/shadow/operator";
import { digest } from "../../server/shadow/policy";
import { shadowRuntime } from "../../server/shadow/runtime";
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

  describe("the digest of a baseline", () => {
    // Apply fills in settings that the file leaves out. A file that already has every one keeps its bytes.
    const layouts = {
      "leaves out a setting": ({ goal: _goal, ...team }: Record<string, unknown>) => `# Our team\n${JSON.stringify(team, null, 4)}\n`,
      "has no spawn policy": ({ spawnPolicy: _policy, ...team }: Record<string, unknown>) => `${stringify(team)}\n\n`,
      "has only one spawn setting": (team: object) => stringify({ ...team, spawnPolicy: { autoApprove: false } }),
    };
    async function rewritten(layout: keyof typeof layouts) {
      const x = await fixture();
      await x.enrolled();
      const file = join(x.fixture.root, x.row()!.definition), text = () => readFile(file, "utf8");
      const before = layouts[layout](parse(await text()) as Record<string, unknown>);
      await writeFile(file, before);
      await x.act({ action: "apply", workspaceId });
      expect(await text() === before).toBe(layout === "has no spawn policy");
      const commit = () => x.kernel.requests.find(({ method, refused }) => method === "policy.commit" && !refused)?.params;
      return { ...x, file, text, commit };
    }

    it.each(Object.keys(layouts) as (keyof typeof layouts)[])("is that of the file after Apply if the file %s", async layout => {
      const x = await rewritten(layout);
      await x.approveNext("policy.commit");
      await x.approveNext("shadow.window.open");
      await x.settled({ baseline: true, window: true });
      expect(x.commit()!.digest).toBe(digest(await x.text()));
      expect(x.row()!.appliedSourceDigest).toBe(digest(await x.text()));
    });

    it("does not include an edit made while the approval was open", async () => {
      const x = await rewritten("leaves out a setting");
      const applied = await x.text();
      await writeFile(x.file, `${applied}# note\n`);
      await x.approveNext("policy.commit");
      await vi.waitFor(() => expect(x.commit()).toBeDefined(), { timeout: 10_000 });
      expect(x.commit()!.digest).toBe(digest(applied));
    });

    it("is compared with what the kernel was sent in a recovery", async () => {
      const x = await rewritten("leaves out a setting");
      const { command } = await x.waiting("policy.commit"), interrupted = x.row()!;
      await x.kernel.approve(command);
      await x.approveNext("shadow.window.open");
      await x.settled({ baseline: true, window: true });
      expect(interrupted.pendingBaseline!.sourceDigest).toBe(x.commit()!.digest);
      // The plugin stopped after the kernel's commit, before it saved the receipt.
      x.kernel.control.passphrase = false;
      const { control } = shadowRuntime(x.paseo)!, snapshot = control.snapshot();
      if (snapshot.state !== "ready") throw new Error("Fixture control unavailable.");
      await control.update(x.paseo, snapshot.index.revision, { id: randomUUID(), action: "test" }, next => { next.enrolments[0] = { ...interrupted }; });
      await x.recover();
      expect(x.row()).toMatchObject({ baselineTrusted: true, baselineRevision: 1, appliedSourceDigest: digest(await x.text()) });
      expect(x.row()!.pendingBaseline).toBeUndefined();
    });
  });

  describe("recovery without a passphrase", () => {
    /** The plugin stops after it saved a baseline and before the kernel has it. */
    async function interrupted() {
      const x = await fixture(false);
      await x.act(enrol);
      await x.act(shadow);
      await x.settled({ mode: "shadow" });
      const index = () => {
        const snapshot = shadowRuntime(x.paseo)!.control.snapshot();
        if (snapshot.state !== "ready") throw new Error("Fixture control unavailable.");
        return snapshot.index;
      };
      const edit = (change: (next: ControlIndex) => void) =>
        shadowRuntime(x.paseo)!.control.update(x.paseo, index().revision, { id: randomUUID(), action: "test" }, change);
      return { ...x, edit, index };
    }
    const pending = (patch: object = {}) => ({ operationId: randomUUID(), policyDigest: `sha256:${"a".repeat(64)}`, sourceDigest: `sha256:${"b".repeat(64)}`,
      observedFrom: Date.now(), ...patch });

    /** What an approval leaves behind when the plugin ends before it can remove it. */
    async function leftover(x: Awaited<ReturnType<typeof interrupted>>, operationId: string) {
      const id = randomUUID();
      const write = (name: string, value: object) => writeFile(join(x.paths.approvals, `${name}-${id}.json`), JSON.stringify(value), { mode: 0o600, flag: "wx" });
      await write("request", { kind: "operation", params: { operation_id: operationId } });
      await write("receipt", {});
      expect(await x.files()).toHaveLength(2);
    }

    it("removes the files of an approval whose baseline the kernel has committed, before it opens the window", async () => {
      const x = await interrupted();
      await x.act({ action: "apply", workspaceId });
      await x.settled({ baseline: true, window: true });
      const { baselineDigest, appliedSourceDigest: _source, window: _window, ...row } = x.row()!;
      const baseline = pending({ policyDigest: baselineDigest, sourceDigest: x.kernel.requests.find(({ method }) => method === "policy.commit")!.params.digest });
      await leftover(x, baseline.operationId);
      await x.edit(next => { next.enrolments[0] = { ...row, baselineRevision: 0, baselineTrusted: false, pendingBaseline: baseline }; });
      await x.recover();
      expect(await x.files()).toEqual([]);
      expect(x.row()).toMatchObject({ baselineRevision: 1, baselineTrusted: true, window: { id: expect.any(String) } });
      expect(x.row()!.pendingBaseline).toBeUndefined();
    });

    it("does not keep the host refresh waiting behind an action that needs an approval, and names each failure once", async () => {
      const x = await interrupted();
      await x.act({ action: "apply", workspaceId });
      await x.settled({ baseline: true, window: true });
      const { window: _window, ...own } = x.row()!;
      const swarm = (digit: string) => `swarm_${digit.repeat(26)}`;
      await x.edit(next => {
        next.enrolments.unshift(...["1", "2"].map(digit => ({ ...own, key: randomUUID(), workspaceId: `wks-${digit}`, teamId: `other-${digit}`,
          definition: `.agents/swarms/other-${digit}.yaml`, swarmId: swarm(digit), pendingBaseline: pending() })));
      });
      const lines = vi.spyOn(console, "info").mockImplementation(() => {});
      const named = () => lines.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith("Shadow:"));
      const line = (digit: string, reason: string) => `Shadow: an interrupted kernel request of ${swarm(digit)} could not be settled (${reason}). It is tried again.`;
      x.kernel.control.passphrase = true;

      const { kernel } = shadowRuntime(x.paseo)!;
      const operator = kernel.operator.bind(kernel);
      let acting: Promise<unknown> | undefined;
      const spy = vi.spyOn(kernel, "operator").mockImplementationOnce(async (...args) => {
        // While the first Swarm is being settled, the user closes the window of another one.
        const continuation = "a".repeat(64);
        const { operationId, command } = await prepareShadow({ action: off, commitment: createHash("sha256").update(continuation).digest("hex") }, x.context);
        await writeFile(join(x.paths.approvals, `${operationId}.json`), `${command.match(/'(\{"operationId".*?\})'/)![1]}\n`, { flag: "wx", mode: 0o600 });
        acting = consumeShadow({ operationId, continuation }, x.context);
        throw new Error("a secret in the text of an error");
      });
      await expect(x.recover()).rejects.toThrow();
      const { command } = await x.waiting("shadow.window.close");
      expect(spy).toHaveBeenCalledTimes(2);
      expect(named()).toEqual([line("1", "local_error")]);
      // A refresh during the wait does not wait either.
      await x.recover();
      await x.kernel.approve(command);
      await expect(acting).resolves.toMatchObject({ outcome: "approval" });
      await x.settled({ mode: "off", window: false });

      spy.mockImplementation(async () => { throw new KernelClientError("forbidden", "a secret in the text of an error"); });
      for (let count = 0; count < 2; count++) await expect(x.recover()).rejects.toThrow();
      expect(named()).toEqual([line("1", "local_error"), line("1", "forbidden"), line("2", "forbidden")]);
      spy.mockImplementation(operator);
    });

    it("settles the other Swarms when one of them fails", async () => {
      const x = await interrupted();
      const own = x.row()!;
      await x.act({ action: "apply", workspaceId });
      await x.settled({ baseline: true, window: true });
      const { window: _window, ...settled } = x.row()!;
      const open = x.kernel.window()!;
      await x.edit(next => {
        next.enrolments = [{ ...own, key: randomUUID(), workspaceId: "wks-2", teamId: "other", definition: ".agents/swarms/other.yaml",
          swarmId: `swarm_${"1".repeat(26)}`, pendingBaseline: pending() },
          { ...settled, pendingWindow: { operationId: open.open_operation_id as string, open: true, controlRevision: open.control_revision as number,
            scope: open.scope as never } }];
      });
      await expect(x.recover()).rejects.toThrow();
      expect(x.index().enrolments[1]).toMatchObject({ pendingWindow: undefined, window: { id: open.window_id } });
      expect(x.index().enrolments[0]).toHaveProperty("pendingBaseline");
    });

    it("asks for a new Apply when the kernel never got the baseline, and a new Apply ends that", async () => {
      const x = await interrupted();
      await x.edit(next => { next.enrolments[0]!.pendingBaseline = pending(); });
      expect(await x.state()).not.toHaveProperty("baselineUnconfirmed");
      await expect(x.recover()).rejects.toMatchObject({ code: "not_found" });
      expect(await x.state()).toMatchObject({ baseline: false, baselineUnconfirmed: true });
      await x.act({ action: "apply", workspaceId });
      await x.settled({ baseline: true, window: true });
      expect(await x.state()).not.toHaveProperty("baselineUnconfirmed");
    });

    it("keeps the kernel's revision when the Swarm changed after the interrupted Apply, so that the next one works", async () => {
      const x = await interrupted();
      await x.act({ action: "apply", workspaceId });
      await x.settled({ baseline: true, window: true });
      const { baselineDigest, appliedSourceDigest: _source, window: _window, ...row } = x.row()!;
      await x.edit(next => {
        next.enrolments[0] = { ...row, baselineRevision: 0, baselineTrusted: false,
          pendingBaseline: pending({ policyDigest: baselineDigest, sourceDigest: x.kernel.requests.find(({ method }) => method === "policy.commit")!.params.digest }) };
      });
      await leftover(x, x.row()!.pendingBaseline!.operationId);
      const team = teamFixture();
      team.roles[1]!.grants = [{ capability: "team.message" }];
      await applyResearch({ workspaceId, team, bindings: {} }, x.context);
      await x.recover();
      expect(x.row()).toMatchObject({ baselineRevision: 1, baselineTrusted: false, pendingBaseline: undefined });
      expect(x.row()!.pendingWindow).toBeUndefined();
      expect(await x.files()).toEqual([]);
      await x.act({ action: "apply", workspaceId });
      await x.settled({ baseline: true });
      expect(x.row()).toMatchObject({ baselineRevision: 2 });
    });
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
