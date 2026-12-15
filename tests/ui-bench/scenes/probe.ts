import { paseo } from "../data";
import type { Scene, Surface } from "../scenes";

const probe = (surface: Surface, label: string): Scene => ({ surface, steps: [{ label }], data: () => ({ paseo: paseo() }) });
export const probeScenes: Record<string, Scene> = {
  "select-panel": probe("probe:panel", "Role: Reviewer"),
  "select-long": probe("probe:panel", "Model: claude-model-3 with a rather long name"),
  "select-modal": probe("probe:modal", "Role: Reviewer"),
};
