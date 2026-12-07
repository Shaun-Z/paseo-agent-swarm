import { ProjectPathSchema, type ResearchTeam } from "../shared/research-team";
import { projectImportText, writeProjectFile } from "./project-files";

/** Caller holds the Project write lock. Preflight every destination before creating any file. */
export async function writeDraftPrompts(root: string, team: ResearchTeam, writes: readonly { path: string; text: string }[], reserved: readonly string[]) {
  const references = new Set([...team.commonPromptFiles, ...team.roles.flatMap(role => role.promptFiles)]);
  const contents = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const write of writes) {
    const path = ProjectPathSchema.parse(write.path);
    if (!references.has(path) || reserved.includes(path) || team.recordFiles?.includes(path)) throw new Error(`Draft prompt destination must be a referenced prompt file, separate from configuration and records: ${path}`);
    if (contents.has(path) && contents.get(path) !== write.text) conflicts.add(path);
    contents.set(path, write.text);
  }
  for (const [path, text] of contents) {
    try {
      const existing = await projectImportText(root, path);
      if (existing !== null && existing !== text) conflicts.add(path);
    } catch { conflicts.add(path); }
  }
  if (conflicts.size) throw new Error(`Prompt file conflicts. Choose other paths or matching text before Apply:\n${[...conflicts].join("\n")}`);
  const created: string[] = [];
  for (const [path, text] of contents) {
    try {
      if (await writeProjectFile(root, path, text, false)) created.push(path);
      else if (await projectImportText(root, path) !== text) throw new Error("destination changed");
    } catch {
      throw new Error(`Could not create prompt file: ${path}. Resolve this path and re-Apply the same draft. Already created:\n${created.length ? created.join("\n") : "(none)"}. The swarm definition and sessions were not changed.`);
    }
  }
}
