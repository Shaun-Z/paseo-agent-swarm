import { vi } from "vitest";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { controlEnrolmentWriter, type EnrolmentPorts, type SavedPlacement } from "../../server/primary/enrolment";
import type { ControlIndex, ControlSnapshot, Enrolment } from "../../server/shadow/control-store";
import { suffix } from "../kernel-client/fake-kernel";

export const operatorId = "op_" + suffix;
const enrolmentKey = "0f1ddc6e-3f0c-4f57-9d7a-5d8d2a0f1c11";
type Scope = { installation: string; projectRef: string; swarmId: string; nodeId: string };

/** Local counters start above a never-switched kernel's zero to keep the two domains distinct. */
export function enrolmentRow(scope: Scope, patch: Partial<Enrolment> = {}): Enrolment {
  return { key: enrolmentKey, projectId: scope.projectRef, workspaceId: "workspace", teamId: "team",
    definition: ".agents/swarms/fixture.yaml", placementRevision: 4, mode: "shadow", modeRevision: 7,
    nodeId: scope.nodeId, kernelProjectId: "proj_" + suffix, swarmId: scope.swarmId, baselineRevision: 0,
    baselineTrusted: true, primaryFence: true, ...patch };
}

/** An in-memory control index behind the production row writer. */
export function enrolmentFixture(scope: Scope, patch: Partial<Enrolment> = {}) {
  let index: ControlIndex = { format: 1, installation: scope.installation, operationId: scope.installation, revision: 1,
    changedAt: 0, action: "fixture", enrolments: [enrolmentRow(scope, patch)] };
  const control = (): ControlSnapshot => ({ state: "ready", index });
  const edit = (change: (next: ControlIndex) => void) => {
    const next = structuredClone(index);
    change(next);
    next.revision++;
    index = next;
    return index;
  };
  const store = {
    refresh: vi.fn(async () => control()),
    update: vi.fn(async (_paseo: unknown, expected: number, operation: { id: string; action: string; actor?: string },
      change: (next: ControlIndex) => void) => {
      if (expected !== index.revision) throw new Error("The kernel control revision changed.");
      return edit(next => {
        change(next);
        next.operationId = operation.id;
        next.actor = operation.actor;
      });
    }),
  };
  const { projectId, teamId, definition, workspaceId } = index.enrolments[0]!;
  const saved: SavedPlacement = { projectId, teamId, definition, workspaceId, claimed: false };
  const ports = {
    writer: controlEnrolmentWriter(store, {} as PluginHandlerContext["paseo"]),
    placement: { read: vi.fn(async () => ({ ...saved })) },
  } satisfies EnrolmentPorts;
  const row = () => index.enrolments.find(item => item.key === enrolmentKey)!;
  return {
    control, store, ports, saved, row, revision: () => index.revision,
    edit: (change: (row: Enrolment) => void) => edit(next => change(next.enrolments.find(item => item.key === enrolmentKey)!)),
    editIndex: edit,
    /** Another Swarm's write advances only the host revision. */
    bump: () => edit(() => {}),
    replace(next: ControlIndex) { index = next; },
    index: () => index,
  };
}
