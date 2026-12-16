import { fireEvent, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { renderClient, translate } from "./render-client";
import { InfoTipHost } from "../../client/InfoTipHost";
import { KitProvider } from "../../client/kit/theme";
import type { KitColors as TeamColors } from "../../client/kit/theme";

const palette: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333", foreground: "#ffffff", foregroundMuted: "#aaaaaa",
  accent: "#3366ff", accentForeground: "#ffffff", statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};
/** The editor and its parts stand in a surface that gives them colors and draws their menus, as `TeamPanel` does. */
const surface = (ui: ReactElement) => <KitProvider colors={palette} compact={false}><InfoTipHost>{ui}</InfoTipHost></KitProvider>;
export function renderEditor(ui: ReactElement) {
  const view = renderClient(surface(ui));
  return { ...view, rerender: (next: ReactElement) => view.rerender(surface(next)) };
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The current step of the guided creation. */
export const stepName = (step: number) => ({ name: new RegExp(`^${escape(translate("createFlow.progress", { step, total: 4 }))}: .*, ${escape(translate("createFlow.state.current"))}$`) });

/** A row that shows a value and opens a menu. Its name is "<label>, <value>". */
export const valueRow = (key: string, index = 0) => screen.getAllByRole("button", { name: new RegExp(`^${escape(translate(key))}(, |$)`) })[index]!;
export const rowText = (key: string, index = 0) => (valueRow(key, index) as unknown as { getAttribute(name: string): string | null }).getAttribute("aria-label")!.slice(translate(key).length + 2);
/** Types a launch value into the menu of its row, as a user does who knows the ID. */
export async function typeValue(key: string, value: string, index = 0) {
  fireEvent.click(valueRow(key, index));
  const field = await screen.findByRole("textbox", { name: translate("kit.searchOrType") });
  fireEvent.change(field, { target: { value } });
  fireEvent.keyDown(field, { key: "Enter" });
  // The first Enter marked an entry with this ID. The second one takes it.
  const menu = screen.queryByRole("menu");
  if (menu) fireEvent.keyDown((globalThis as unknown as { document: { activeElement: Parameters<typeof fireEvent.keyDown>[0] } }).document.activeElement, { key: "Enter" });
}
/** Chooses an entry of the "..." menu in the header. */
export async function chooseAction(key: string) {
  fireEvent.click(screen.getByRole("button", { name: translate("editor.actions") }));
  fireEvent.click(await screen.findByRole("menuitem", { name: translate(key) }));
}
/** Opens the menu of `name` and takes an entry. */
export async function chooseFrom(name: string, entry: string) {
  fireEvent.click(screen.getByRole("button", { name: translate("editor.more", { name }) }));
  fireEvent.click(await screen.findByRole("menuitem", { name: entry }));
}
/** Types prompt paths into the field behind "Type a path". `title` is the heading of the files. */
export function typePaths(title: string, label: string, value: string) {
  if (!screen.queryByLabelText(translate(label))) fireEvent.click(screen.getByRole("button", { name: `${translate("editor.typePath")}: ${translate(title)}` }));
  fireEvent.change(screen.getByLabelText(translate(label)), { target: { value } });
}
/** Confirms the question that an action asks. */
export const confirmAction = (key: string) => fireEvent.click(screen.getByRole("button", { name: translate(key) }));
