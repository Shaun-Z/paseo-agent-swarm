// Which pictures the bench takes. Their names are <scene>-<width>-<theme>-<language>.
export type Picture = { name: string; scene: string; surface: string; width: number; theme: "light" | "dark"; language: string; /** Keep the size of the window, because a layer is placed in it. */ window?: boolean; /** Open every tip and test it. */ sweep?: boolean };
const widths = [380, 760, 1280], themes = ["light", "dark"] as const;
type Entry = { surface: string; scenes: string[]; /** Pictured in Chinese and Japanese too. */ translated?: string[]; /** Pictured in Korean. It needs a font, see README.md. */ korean?: string[]; window?: string[]; sweep?: string[] };
const list: Entry[] = [
  { surface: "agent-swarms", scenes: ["swarms-empty", "swarms-several", "swarms-warning", "swarms-agents", "swarms-delete", "swarms-delete-open", "swarms-menu", "swarms-reconnect", "swarms-discard", "swarms-none", "swarms-none-error", "swarms-menu-lower", "swarms-many", "swarms-many-menu"],
    korean: ["swarms-several", "swarms-warning", "swarms-agents", "swarms-delete"], translated: ["swarms-several", "swarms-warning", "swarms-agents", "swarms-delete"], window: ["swarms-delete", "swarms-menu", "swarms-menu-lower", "swarms-reconnect", "swarms-discard", "swarms-many-menu"], sweep: ["swarms-several"] },
  { surface: "create", scenes: ["panel-no-definition", "panel-broken-file", "create-1-basics", "create-1-agent", "create-2-roles", "create-2-roles-open", "create-3-members", "create-3-members-open", "create-4-review", "create-4-review-missing"],
    translated: ["create-1-basics", "create-3-members-open"], sweep: ["panel-no-definition", "create-1-agent", "create-3-members-open"] },
  { surface: "editor", scenes: ["editor-general", "editor-roles", "editor-role-open", "editor-members", "editor-member-backup", "editor-member-spawned", "editor-tip"], translated: ["editor-general", "editor-role-open", "editor-member-backup"], window: ["editor-tip"], sweep: ["editor-general", "editor-role-open", "editor-member-backup"] },
  { surface: "dashboard", scenes: ["dashboard-none", "dashboard-quiet", "dashboard-3", "dashboard-8", "dashboard-20", "dashboard-spawned", "dashboard-outage", "dashboard-backup", "dashboard-stopped", "dashboard-ready", "dashboard-asks", "dashboard-long", "dashboard-menu", "dashboard-range", "member", "member-backup", "member-spawned", "popover"],
    translated: ["dashboard-outage", "dashboard-stopped", "dashboard-asks", "member-backup"], korean: ["dashboard-outage", "dashboard-stopped", "dashboard-asks", "member-backup"],
    window: ["dashboard-menu", "dashboard-range", "member", "member-backup", "member-spawned"], sweep: ["dashboard-stopped"] },
  { surface: "map", scenes: ["map-3", "map-8", "map-20", "map-outage", "map-long", "map-selected"], translated: ["map-8"], korean: ["map-8"], window: ["map-3", "map-8", "map-20", "map-outage", "map-long", "map-selected"] },
  { surface: "feed", scenes: ["feed", "feed-empty", "feed-threads", "feed-kernel-silent"], translated: ["feed"] },
  { surface: "shadow", scenes: ["shadow-start", "shadow-configured", "shadow-enrol", "shadow-off", "shadow-on", "shadow-approval", "shadow-passphrase"], translated: ["shadow-off"] },
  { surface: "kernel", scenes: ["kernel-missing", "kernel-paths", "kernel-not-enrolled", "kernel-refused", "kernel-ready", "kernel-ask-switch", "kernel-approve", "kernel-serves", "kernel-decisions", "kernel-ask-hand-back", "kernel-silent", "kernel-returned"],
    translated: ["kernel-ask-switch"] },
  { surface: "steward", scenes: ["steward-none", "steward-change"], sweep: ["steward-change"] },
  { surface: "settings", scenes: ["provider-errors"] },
  { surface: "kit", scenes: ["kit", "kit-menu", "kit-menu-search", "kit-menu-no-match", "kit-dialog", "kit-dialog-menu", "kit-dialog-tip", "kit-keyboard", "kit-dialog-keyboard"], window: ["kit-menu", "kit-menu-search", "kit-menu-no-match", "kit-dialog", "kit-dialog-menu", "kit-dialog-tip"], sweep: ["kit"] },
  { surface: "probe", scenes: ["select-panel", "select-long", "select-modal"], window: ["select-panel", "select-long", "select-modal"] },
];
export const pictures: Picture[] = list.flatMap(({ surface, scenes, translated = [], korean = [], window = [], sweep = [] }) => scenes.flatMap(scene =>
  ["en", ...translated.includes(scene) ? ["zh", "ja"] : [], ...korean.includes(scene) ? ["ko"] : []].flatMap(language => themes.flatMap(theme => widths.map(width => ({
    name: `${scene}-${width}-${theme}-${language}`, scene, surface, width, theme, language, ...(window.includes(scene) && { window: true }), ...(sweep.includes(scene) && theme === "light" && language === "en" && { sweep: true }),
  }))))));
