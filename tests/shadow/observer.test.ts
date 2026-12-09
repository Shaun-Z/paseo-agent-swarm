import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ControlStore, Enrolment } from "../../server/shadow/control-store";
import type { KernelAccess } from "../../server/shadow/kernel";
import { ObserverQueue } from "../../server/shadow/observer";
import { createControlDirectories, shadowPaths } from "../../server/shadow/paths";

it.skipIf(process.platform !== "linux")("keeps ordinal streams independent for two interleaved Swarms and a replacement window", async () => {
  const paths = shadowPaths(await mkdtemp(join(tmpdir(), "swarm-observer-runs-")))!;
  await createControlDirectories(paths);
  const row = (id: string): Enrolment => ({ key: randomUUID(), projectId: "project", workspaceId: id, teamId: id,
    definition: `${id}.yaml`, placementRevision: 1, mode: "shadow", modeRevision: 1, nodeId: "node", kernelProjectId: "project",
    swarmId: id, baselineTrusted: true, baselineRevision: 1, window: { id, controlRevision: 1, openedAt: Date.now() } });
  let alpha = row("alpha");
  let beta = row("beta");
  const store = { paths, snapshot: () => ({ state: "ready", index: { credentials: { generation: "test" } } }),
    enrolment: (key: string) => key === alpha.key ? alpha : beta,
    enrolled: ({ workspaceId }: { workspaceId: string }) => workspaceId === alpha.workspaceId ? alpha : beta } as unknown as ControlStore;
  const wire: { window: string; run: string; ordinal: number }[] = [];
  const kernel = { observer: async () => ({ request: async (method: string, input: { window_id: string; observations: {
    observation_id: string; capture: { run_id: string; ordinal: number };
  }[] }) => {
    if (method !== "shadow.submit") return {};
    for (const item of input.observations) wire.push({ window: input.window_id, run: item.capture.run_id, ordinal: item.capture.ordinal });
    return { results: input.observations.map(row => ({ observation_id: row.observation_id, status: "recorded" })) };
  } }) } as unknown as KernelAccess;
  const queue = new ObserverQueue(store, kernel);
  const read = (item: Enrolment) => queue.attempt(item, "feed")?.("outcome", "allow", { source: "available", rows: 1 });
  try {
    read(alpha); read(beta); read(alpha); read(beta);
    await vi.waitFor(() => expect(wire).toHaveLength(4));
    const a = wire.filter(row => row.window === "alpha"), b = wire.filter(row => row.window === "beta");
    expect(a.map(row => row.ordinal)).toEqual([0, 1]);
    expect(b.map(row => row.ordinal)).toEqual([0, 1]);
    expect(new Set(a.map(row => row.run)).size).toBe(1);
    expect(new Set(b.map(row => row.run)).size).toBe(1);
    expect(a[0].run).not.toBe(b[0].run);

    alpha = { ...alpha, modeRevision: 2, window: { id: "alpha-next", controlRevision: 2, openedAt: Date.now() } };
    read(alpha); read(beta);
    await vi.waitFor(() => expect(wire).toHaveLength(6));
    expect(wire[4]).toMatchObject({ window: "alpha-next", ordinal: 0 });
    expect(wire[4].run).not.toBe(a[0].run);
    expect(wire[5]).toEqual({ window: "beta", run: b[0].run, ordinal: 2 });

    queue.attempt(beta, "reconnect")?.("outcome", "allow", { scope: "workspace", changes: [] });
    beta = { ...beta, workspaceId: "new-workspace", placementRevision: beta.placementRevision + 1 };
    read(beta);
    await vi.waitFor(() => expect(wire).toHaveLength(8));
    expect(wire.slice(6)).toEqual([3, 4].map(ordinal => ({ window: "beta", run: b[0].run, ordinal })));
  } finally { await queue.close(); await rm(paths.home, { recursive: true, force: true }); }
});

async function checkpointFixture() {
  const paths = shadowPaths(await mkdtemp(join(tmpdir(), "swarm-observer-checkpoint-")))!;
  await createControlDirectories(paths);
  const enrolments: Enrolment[] = ["alpha", "beta"].map(id => ({
    key: id, projectId: "project", workspaceId: id, teamId: id, definition: `${id}.yaml`,
    placementRevision: 1, mode: "shadow", modeRevision: 1, nodeId: "node", kernelProjectId: "project",
    swarmId: id, baselineTrusted: true, baselineRevision: 1, window: { id, controlRevision: 1, openedAt: Date.now() },
  }));
  const store = { paths, snapshot: () => ({ state: "ready", index: { enrolments, credentials: { generation: "test" } } }),
    enrolment: (key: string) => enrolments.find(item => item.key === key),
    enrolled: ({ workspaceId }: { workspaceId: string }) => enrolments.find(item => item.workspaceId === workspaceId),
  } as unknown as ControlStore;
  const request = vi.fn(async (method: string, input: { observations?: { observation_id: string }[]; reason?: string }) => method === "shadow.submit"
    ? { results: input.observations!.map(row => ({ observation_id: row.observation_id, status: "recorded" })) } : {});
  const queue = new ObserverQueue(store, { observer: async () => ({ request }) } as unknown as KernelAccess);
  return { queue, request, enrolments, checkpoint: join(paths.control, "capture-checkpoint.json"),
    cleanup: async () => { await queue.close(); await rm(paths.home, { recursive: true, force: true }); } };
}

it.skipIf(process.platform !== "linux")("does not restore a checkpoint written by its own first flush", async () => {
  const { queue, request, enrolments: [item], checkpoint, cleanup } = await checkpointFixture();
  try {
    queue.attempt(item, "feed")?.("outcome", "allow", { source: "available", rows: 1 });
    await queue.flush();
    expect(request).toHaveBeenCalledWith("shadow.submit", expect.anything());
    const beforeRestore = await readFile(checkpoint, "utf8").catch(error => error.code);
    await queue.restore();
    expect(queue.counters(item.key)).toEqual({});
    expect(beforeRestore).toBe("ENOENT");
    expect(JSON.parse(await readFile(checkpoint, "utf8"))).toEqual({ clean: false, counters: [] });
  } finally { await cleanup(); }
});

it.skipIf(process.platform !== "linux").each([false, true])("merges a prior checkpoint (clean=%s) once", async clean => {
  const { queue, request, enrolments, checkpoint, cleanup } = await checkpointFixture();
  const [alpha, beta] = enrolments;
  const prior = JSON.stringify({ clean, counters: [[alpha.key, [["plugin_queue_age", 3]]]] });
  try {
    await writeFile(checkpoint, prior, { mode: 0o600 });
    queue.gap(alpha, "plugin_queue_age", 2);
    await queue.flush();
    expect(await readFile(checkpoint, "utf8")).toBe(prior);

    await Promise.all([queue.restore(), queue.restore()]);
    await queue.restore();
    const tail = clean ? {} : { restart_unknown_tail: 1 };
    expect(queue.counters(alpha.key)).toEqual({ plugin_queue_age: 5, ...tail });
    expect(queue.counters(beta.key)).toEqual(tail);
    const tailGaps = () => request.mock.calls.filter(([method, input]) => method === "shadow.gap" && input.reason === "other");
    await vi.waitFor(() => expect(tailGaps()).toHaveLength(clean ? 0 : 2));
    for (const [, input] of tailGaps()) expect(input).toMatchObject({ count: 1 });
  } finally { await cleanup(); }
});
