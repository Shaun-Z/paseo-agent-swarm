import { paseo } from "../data";
import type { Scene, Surface } from "../scenes";

const probe = (surface: Surface, label: string): Scene => ({ surface, steps: [{ label }], data: () => ({ paseo: paseo() }) });
export const probeScenes: Record<string, Scene> = {
  "select-panel": probe("probe:panel", "Role: Reviewer"),
  "select-long": probe("probe:panel", "Model: claude-model-3 with a rather long name"),
  "kit": { surface: "probe:kit", data: () => ({ paseo: paseo() }) },
  "kit-menu": probe("probe:kit", "More actions"),
  "kit-menu-search": probe("probe:kit", "claude-model-3 with a rather long name"),
  "kit-menu-no-match": { ...probe("probe:kit", "claude-model-3 with a rather long name"), steps: [{ label: "claude-model-3 with a rather long name" }, { click: "kit.search", type: "gpt" }] },
  // The whole way with the keyboard. A step that ends elsewhere fails the picture.
  "kit-keyboard": { surface: "probe:kit", data: () => ({ paseo: paseo() }), steps: [
    { label: "More actions", menu: true }, { key: "Escape", menu: false, focus: "More actions" }, { key: "Enter", menu: true, focus: "Open swarm settings" }, { key: "Escape" },
    { key: " ", menu: true, focus: "Open swarm settings" }, { key: "ArrowDown", focus: "Export the definition, Writes one file on this computer" }, { key: "End", focus: "Delete swarm" }, { key: "Home", focus: "Open swarm settings" },
    { key: "Enter", menu: false, focus: "More actions" }, { key: "ArrowDown", menu: true }, { key: "Tab", menu: false, focus: "More actions" },
    { label: "claude-model-3 with a rather long name", menu: true }, { click: "kit.search", focus: "Search" }, { key: "ArrowDown", focus: "claude-model-1 with a rather long name" },
    { key: "5", focus: "Search" }, { key: "ArrowDown", focus: "claude-model-5 with a rather long name" }, { key: "Enter", menu: false, focus: "claude-model-5 with a rather long name" },
  ] },
  "kit-dialog-keyboard": { surface: "probe:kit-dialog", data: () => ({ paseo: paseo() }), steps: [
    { key: "Home", focus: "Cancel", there: "Delete Checkout release" }, { label: "Reviewer", menu: true }, { key: "Escape", menu: false, there: "Delete Checkout release", focus: "Reviewer" },
  ] },
  "kit-dialog": { surface: "probe:kit-dialog", data: () => ({ paseo: paseo() }) },
  "kit-dialog-menu": probe("probe:kit-dialog", "Reviewer"),
  "kit-dialog-tip": { ...probe("probe:kit-dialog", "Reload"), steps: [{ label: "Reload", hover: true }] },
  "select-modal": probe("probe:modal", "Role: Reviewer"),
};
