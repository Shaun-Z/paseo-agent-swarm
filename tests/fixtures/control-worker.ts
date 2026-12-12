import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { controlEnrolmentWriter, type RowWrite } from "../../server/primary/enrolment";
import { ControlStore } from "../../server/shadow/control-store";
import { shadowPaths } from "../../server/shadow/paths";

/** One control store in its own process. The tests bundle and fork this file. */
export type WorkerRequest = { home: string; key: string; gate?: { ready: string; go: string } } &
  ({ kind: "update"; expected: number; baseline: number } | { kind: "write"; write: RowWrite });
export type WorkerReply = { revision?: number; error?: { message: string; reason?: string } };

const paseo = {
  projects: { list: async () => ({ projects: [] }) },
  workspaces: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
} as unknown as PluginHandlerContext["paseo"];
const stores = new Map<string, ControlStore>();

/** Block inside the edit: the revision is loaded and the next slot does not exist yet. */
function wait(gate: WorkerRequest["gate"]) {
  if (!gate) return;
  writeFileSync(gate.ready, "");
  const cell = new Int32Array(new SharedArrayBuffer(4));
  for (let tries = 0; !existsSync(gate.go); tries++) {
    if (tries > 20_000) throw new Error("The test never opened the gate.");
    Atomics.wait(cell, 0, 0, 1);
  }
}

process.on("message", (request: WorkerRequest) => {
  void (async (): Promise<WorkerReply> => {
    const store = stores.get(request.home) ?? new ControlStore(shadowPaths(request.home)!);
    stores.set(request.home, store);
    if (request.kind === "update") {
      const index = await store.update(paseo, request.expected, { id: randomUUID(), action: "test" }, next => {
        wait(request.gate);
        next.enrolments.find(row => row.key === request.key)!.baselineRevision = request.baseline;
      });
      return { revision: index.revision };
    }
    let first = true;
    await controlEnrolmentWriter({
      refresh: (...args) => store.refresh(...args),
      update: (api, expected, operation, edit) => store.update(api, expected, operation, index => {
        if (first) wait(request.gate);
        first = false;
        edit(index);
      }),
    }, paseo).publish(request.key, request.write);
    return {};
  })().catch(error => ({ error: { message: String(error.message), reason: error.reason } }))
    .then(reply => process.send!(reply));
});
