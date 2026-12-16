// Every picture's data and the clicks that lead to it.
import type { Answer } from "./state";
import { dashboardScenes } from "./scenes/dashboard";
import { editorScenes } from "./scenes/editor";
import { feedScenes } from "./scenes/feed";
import { kernelScenes } from "./scenes/kernel";
import { probeScenes } from "./scenes/probe";
import { swarmsScenes } from "./scenes/swarms";

export type Surface = "panel:agent-dashboard" | "panel:team" | "panel:swarm-shadow" | "panel:swarm-kernel" | "screen:team" | "settings:provider-errors" | "popover" | "probe:panel" | "probe:modal" | "probe:kit" | "probe:kit-dialog";
/** `click` is a key of shared/messages.ts, so that the clicks work in every language. `label` is made-up data. */
export type Step = { click?: string; label?: string; /** A value that begins with @ is a key itself. */ values?: Record<string, unknown>; nth?: number; /** The text goes on, for example with a number. */ starts?: boolean; hover?: boolean; /** Only on a phone, or only on wider windows. */ phone?: boolean; type?: string; /** Presses a key instead of the pointer. */ key?: string; /** What has the focus afterwards, by its accessible name. Anything else fails the picture. */ focus?: string; /** Whether a menu is open afterwards. */ menu?: boolean; /** A control that must still be there, by its accessible name. */ there?: string };
export type SceneData = { rpc?: Record<string, Answer>; paseo: unknown; settings?: Record<string, unknown>; tabState?: unknown };
export type Scene = { surface: Surface; data(): SceneData; steps?: Step[] };

export const scenes: Record<string, Scene | undefined> = { ...swarmsScenes, ...probeScenes, ...dashboardScenes, ...editorScenes, ...feedScenes, ...kernelScenes };
