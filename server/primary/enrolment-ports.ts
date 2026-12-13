import { realpath } from "node:fs/promises";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { ControlStore } from "../shadow/control-store";
import { projectOf, projectTeamWorkspaces, teamFileErrors } from "../team-directory";
import { readResearchRuntime } from "../team-runtime";
import { EffectsBlocked } from "./attachment";
import { controlEnrolmentWriter, type EnrolmentPorts, type PlacementReader } from "./enrolment";
import { NativeMirror, paseoMirrorReader, paseoMirrorWriter } from "./native-mirror";
import { paseoNativeReader } from "./native-reader";
import { checkNativeSide, SwitchReasons } from "./switch-check";

type Api = PluginHandlerContext["paseo"];

/** Where the saved definition and the runtime binding put the Swarm now. */
export function paseoPlacementReader(paseo: Api): PlacementReader {
  return {
    async read({ projectId, teamId, definition }) {
      const project = await projectOf(paseo, { projectId });
      const root = await realpath(project.root);
      const { listing, byWorkspaceId } = await projectTeamWorkspaces({ ...project, root }, paseo);
      const own = listing.teams.find(entry => entry.file === definition);
      const runtime = own && await readResearchRuntime(root, own.team.id);
      if (!own || !runtime || own.team.id !== teamId || teamFileErrors(listing, definition).length) {
        throw new Error("The saved Swarm or its runtime binding cannot be verified.");
      }
      const owner = byWorkspaceId.get(runtime.workspaceId);
      return { projectId: project.id, teamId: own.team.id, definition: own.file, workspaceId: runtime.workspaceId,
        claimed: !!owner && owner.file !== definition };
    },
  };
}

/** The native side of a switch. Building it reads and changes nothing. */
export function paseoEnrolmentPorts(paseo: Api, control?: Pick<ControlStore, "refresh" | "update" | "paths">): EnrolmentPorts {
  const ports: EnrolmentPorts = {
    writer: control ? controlEnrolmentWriter(control, paseo)
      : { publish: async () => { throw new EffectsBlocked("control_unavailable"); } },
    placement: paseoPlacementReader(paseo),
    native: paseoNativeReader(paseo),
    async review(index, row) {
      if (!control) throw new EffectsBlocked("control_unavailable");
      const reasons = new SwitchReasons();
      await checkNativeSide(reasons, paseo, index, row, ports, control.paths);
      return reasons.found;
    },
    // Stage 1 has no work that publishes files, so nobody can tell whether such work has finished.
    mirror: new NativeMirror(paseoMirrorReader(paseo), paseoMirrorWriter(paseo), async () => ({ state: "unknown" })),
  };
  return ports;
}
