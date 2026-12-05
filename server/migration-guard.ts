import { projectMigrationStore } from "./generated-layer";
import { pendingMigrations } from "./migration-records";

export async function assertNoPendingMigration(root: string, projectId: string, teamId: string) {
  const store = await projectMigrationStore(root, projectId);
  if (store && (await pendingMigrations(store)).some(record =>
    record.sourceTeamId === teamId || record.preview.target?.teamId === teamId)) {
    throw new Error("Finish the interrupted member move in Members before changing this Swarm.");
  }
}
