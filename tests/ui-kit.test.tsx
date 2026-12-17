// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { createRef, useState } from "react";
import { Platform, Text, View } from "react-native";
import { describe, expect, it, vi } from "vitest";
// Register plugin/client mocks before product components.
import { renderClient, translate } from "./helpers/render-client";
import { InfoTipHost } from "../client/InfoTipHost";
import { Badge, Button, IconButton, MenuButton, MenuIconButton, Segmented } from "../client/kit/controls";
import { Dialog } from "../client/kit/Dialog";
import { Disclosure, Row, SwitchRow } from "../client/kit/layout";
import type { MenuEntry } from "../client/kit/Menu";
import { placeMenu } from "../client/kit/menu-place";
import { shortenMiddle } from "../client/kit/text";
import { type KitColors, kitPalette, KitProvider } from "../client/kit/theme";
import { contrastRatio, mixColors, parseRgb, readableOn, relativeLuminance, textOnFill } from "../shared/color";

const theme = (changes: Partial<KitColors>): KitColors => ({
  surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "#e4e4e7", foreground: "#18181b", foregroundMuted: "#71717a",
  accent: "#20744a", accentForeground: "#ffffff", statusSuccess: "#16a34a", statusWarning: "#d97706", statusDanger: "#dc2626", ...changes,
} as KitColors);
const dark = { surface0: "#181b1a", surface1: "#1e2120", surface2: "#272a29", border: "#333333", foreground: "#fafafa", foregroundMuted: "#a1a1aa" };
/** The other dark themes of Paseo 0.21, read in its web app: surface0, surface1, surface2. */
const darkThemes = [["#18181b", "#1f1f22", "#27272a"], ["#161820", "#1c1e27", "#252731"], ["#1f1f1e", "#262523", "#2f2d2b"], ["#282c34", "#2f333d", "#383c48"], ["#222222", "#262626", "#2f2e2c"], ["#000000", "#0a0a0a", "#181818"]];
const themes: Record<string, KitColors> = {
  light: theme({}),
  dark: theme(dark),
  ...Object.fromEntries(darkThemes.map(([surface0, surface1, surface2]) => [`dark ${surface0}`, theme({ ...dark, surface0, surface1, surface2 })])),
  "pale accent and statuses": theme({ accent: "#b9f6ca", accentForeground: "#ffffff", statusSuccess: "#c8f7c5", statusWarning: "#fff3b0", statusDanger: "#ffc9c9", foregroundMuted: "#cccccc" }),
  "dark accent on dark": theme({ ...dark, accent: "#102a5c", accentForeground: "#0a0a0a", statusSuccess: "#0c3d1c", statusWarning: "#4a2f00", statusDanger: "#4d0000", foregroundMuted: "#3a3a3a" }),
  sepia: theme({ surface0: "#f4ecd8", surface1: "#efe5cc", surface2: "#e6dabc", foreground: "#433422", foregroundMuted: "#9c8a6d", accent: "#c98a2b", statusWarning: "rgba(200, 120, 0, 0.6)" }),
};
/** The contrast of a text on a ground that may be translucent. */
const onto = (text: string, ground: string, under: string) => {
  const alpha = Number(/,\s*([\d.]+)\)$/.exec(ground.startsWith("rgba") ? ground : "")?.[1] ?? 1);
  return contrastRatio(text, mixColors(ground, under, alpha)!)!;
};

describe("colors", () => {
  it.each(Object.entries(themes))("%s: every text is readable on every ground it can stand on", (_, colors) => {
    const kit = kitPalette(colors);
    for (const ground of [kit.page, kit.card, kit.sunken]) {
      for (const text of [kit.text, kit.muted, kit.accent, kit.good, kit.warning, kit.danger]) for (const fill of ["rgba(0, 0, 0, 0)", kit.fill, kit.fillHover])
        expect(onto(text, fill, ground), `${text} on ${fill} over ${ground}`).toBeGreaterThanOrEqual(4.45);
      for (const tone of ["neutral", "good", "warning", "danger"] as const) expect(onto(kit.soft(tone).text, kit.soft(tone).ground, ground), tone).toBeGreaterThanOrEqual(4.45);
    }
  });
  it.each(Object.entries(themes))("%s: what opens in a card lies on a darker ground, and a field stands out on it", (_, colors) => {
    const kit = kitPalette(colors);
    expect(relativeLuminance(kit.sunken)!).toBeLessThan(relativeLuminance(kit.card)!);
    // Nothing is below a black page. Elsewhere a ground above the page's would look like a hole in the card.
    const page = relativeLuminance(kit.page)!;
    if (page > 0 && relativeLuminance(kit.card)! > page) expect(relativeLuminance(kit.sunken)!).toBeLessThanOrEqual(page);
    const field = mixColors(colors.foreground, kit.sunken, 0.06)!;
    expect(contrastRatio(field, kit.sunken)!).toBeGreaterThan(1.05);
    expect(contrastRatio(field, kit.sunken)!).toBeGreaterThanOrEqual(contrastRatio(mixColors(colors.foreground, kit.card, 0.06)!, kit.card)! * 0.97);
  });
  it("leaves a readable color alone and gives the foreground for one that it cannot judge", () => {
    expect(readableOn("#20744a", "#ffffff", "#18181b")).toBe("#20744a");
    expect(readableOn("color(display-p3 1 0 0)", "#ffffff", "#18181b")).toBe("#18181b");
    expect(readableOn("#20744a", "oklch(1 0 0)", "#18181b")).toBe("#18181b");
  });
  it("keeps the hue of an unreadable color as long as it can", () => {
    const mixed = readableOn("#ff9900", "#ffffff", "#000000"), [red, , blue] = parseRgb(mixed)!;
    expect(mixed).not.toBe("#000000");
    expect(contrastRatio(mixed, "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(red).toBeGreaterThan(blue + 50);
  });
  it("takes the best text for a fill", () => {
    expect(textOnFill("#20744a", ["#ffffff", "#000000"])).toBe("#ffffff");
    expect(textOnFill("#b9f6ca", ["#ffffff", "#18181b"])).toBe("#18181b");
    expect(textOnFill("#777777", ["#808080", "#707070", "#ffffff"])).toBe("#ffffff");
  });
  it("takes a surface that it cannot judge for dark", () => {
    const kit = kitPalette(theme({ surface0: "var(--x)" }));
    expect(kit.dark).toBe(true);
    expect(kit.warning).toBe("#18181b");
  });
});

describe("place of a menu", () => {
  const host = { width: 800, height: 600 }, button = (x: number, y: number) => ({ x, y, width: 36, height: 36 });
  it("lies below its control when it fits, and at the side of the control that has room", () => {
    expect(placeMenu(button(20, 100), host, 200)).toMatchObject({ top: 140, left: 20, minWidth: 220, maxWidth: 320 });
    expect(placeMenu(button(700, 100), host, 200)).toMatchObject({ top: 140, right: 64 });
  });
  it("lies above only when it does not fit below and there is more room", () => {
    expect(placeMenu(button(20, 540), host, 200)).toMatchObject({ bottom: 64, maxHeight: 528 });
    expect(placeMenu(button(20, 200), host, 1000)).toMatchObject({ top: 240, maxHeight: 352 });
  });
  it("stays 8 px inside a narrow host", () => {
    const place = placeMenu(button(2, 10), { width: 300, height: 600 }, 200);
    expect(place).toMatchObject({ left: 8, maxWidth: 284 });
    expect(placeMenu(button(264, 10), { width: 300, height: 600 }, 200).right).toBe(8);
  });
  it("lies over its control in a host without room on either side", () => {
    expect(placeMenu(button(20, 60), { width: 400, height: 150 }, 200)).toMatchObject({ top: 8, maxHeight: 134 });
  });
});

const list = (count: number, changes: (index: number) => Partial<MenuEntry> = () => ({})) => {
  const chosen = vi.fn<(id: string) => void>();
  return { chosen, entries: Array.from({ length: count }, (_, index): MenuEntry => ({ id: `e${index}`, label: `Entry ${index}`, onPress: () => chosen(`e${index}`), ...changes(index) })) };
};
const show = (content: React.ReactNode) => renderClient(<KitProvider colors={themes.light!} compact={false}><InfoTipHost>{content}</InfoTipHost></KitProvider>);
type Node = { textContent: string; getAttribute(name: string): string | null; focus(): void };
const focused = () => (globalThis as unknown as { document: { activeElement: Node } }).document.activeElement.getAttribute("aria-label");
const key = (name: string) => { const at = (globalThis as unknown as { document: { activeElement: Element } }).document.activeElement; fireEvent.keyDown(at, { key: name }); fireEvent.keyUp(at, { key: name }); };
const openByKey = async (name = "More") => { const control = screen.getByRole("button", { name }); (control as unknown as Node).focus(); key("ArrowDown"); await screen.findByRole("menu"); return control; };

describe("menu", () => {
  it("says that it opens a menu and whether it is open", async () => {
    show(<MenuButton label="More" entries={list(2).entries} />);
    const control = screen.getByRole("button", { name: "More" });
    expect((control as unknown as Node).getAttribute("aria-haspopup")).toBe("menu");
    expect((control as unknown as Node).getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(control);
    expect(await screen.findByRole("menu", { name: "More" })).toBeDefined();
    expect((control as unknown as Node).getAttribute("aria-expanded")).toBe("true");
  });
  it("moves with the keyboard, chooses with Enter and gives the focus back", async () => {
    const { entries, chosen } = list(3);
    show(<MenuButton label="More" entries={entries} />);
    await openByKey();
    await waitFor(() => expect(focused()).toBe("Entry 0"));
    key("ArrowDown"); expect(focused()).toBe("Entry 1");
    key("End"); expect(focused()).toBe("Entry 2");
    key("ArrowDown"); expect(focused()).toBe("Entry 0");
    key("ArrowUp"); expect(focused()).toBe("Entry 2");
    key("Home"); key("ArrowDown"); key("Enter");
    expect(chosen.mock.calls).toEqual([["e1"]]);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(focused()).toBe("More");
  });
  it.each(["Escape", "Tab"])("%s closes without choosing and gives the focus back", async name => {
    const { entries, chosen } = list(3);
    show(<MenuButton label="More" entries={entries} />);
    await openByKey();
    await waitFor(() => expect(focused()).toBe("Entry 0"));
    key(name);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(focused()).toBe("More");
    expect(chosen).not.toHaveBeenCalled();
  });
  it("closes when the press is outside, when the page scrolls and when its control goes away", async () => {
    function Surface() {
      const [there, setThere] = useState(true);
      return <><Button label="Remove" onPress={() => setThere(false)} />{there && <MenuButton label="More" entries={list(2).entries} />}</>;
    }
    show(<Surface />);
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    fireEvent.click(await screen.findByTestId("menu-outside"));
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    fireEvent.wheel(await screen.findByTestId("menu-outside"));
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    await screen.findByRole("menu");
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(screen.queryByRole("menu")).toBeNull();
  });
  it("shows one layer at a time, and no tip when the focus comes back", async () => {
    show(<><MenuIconButton label="First" entries={list(1).entries} /><MenuIconButton label="Second" entries={list(2).entries} /></>);
    const first = screen.getByRole("button", { name: "First" });
    (first as unknown as Node).focus();
    expect(await screen.findByText("First")).toBeDefined();
    fireEvent.click(first);
    await screen.findByRole("menu", { name: "First" });
    expect(screen.queryByText("First")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Second" }));
    await waitFor(() => expect(screen.getAllByRole("menu").map(menu => (menu as unknown as Node).getAttribute("aria-label"))).toEqual(["Second"]));
    await waitFor(() => expect(focused()).toBe("Second"));
    key("Escape");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByText("Second")).toBeNull();
  });
  it("puts what destroys last, shows a reason instead of the detail, and does nothing for an entry that is off", async () => {
    const { entries, chosen } = list(3, index => index === 0 ? { danger: true, label: "Delete" } : index === 1 ? { disabled: "Not now", detail: "Detail" } : {});
    show(<MenuButton label="More" entries={entries} />);
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect((await screen.findAllByRole("menuitem")).map(item => (item as unknown as Node).textContent)).toEqual(["Entry 1Not now", "Entry 2", "Delete"]);
    const off = screen.getByRole("menuitem", { name: "Entry 1, Not now" });
    expect((off as unknown as Node).getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(off);
    expect(chosen).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeDefined();
  });
  it("marks the current choice", async () => {
    show(<MenuButton label="More" entries={list(2, index => ({ checked: index === 1 })).entries} />);
    await openByKey();
    expect(screen.getAllByRole("menuitemradio").map(item => (item as unknown as Node).getAttribute("aria-checked"))).toEqual(["false", "true"]);
    await waitFor(() => expect(focused()).toBe("Entry 1"));
  });
  it("searches from ten entries on and says when nothing matches", async () => {
    const nine = show(<MenuButton label="More" entries={list(9).entries} />);
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    await screen.findByRole("menu");
    expect(screen.queryByLabelText(translate("kit.search"))).toBeNull();
    nine.unmount();
    const { entries, chosen } = list(10, index => index === 7 ? { detail: "/somewhere/else" } : {});
    show(<MenuButton label="More" entries={entries} />);
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    const field = await screen.findByLabelText(translate("kit.search"));
    fireEvent.change(field, { target: { value: "nowhere" } });
    expect(screen.getByText(translate("kit.noMatch", { query: "nowhere" }))).toBeDefined();
    fireEvent.change(field, { target: { value: "ELSE" } });
    expect(screen.getAllByRole("menuitem")).toHaveLength(1);
    (field as unknown as Node).focus();
    key("ArrowDown"); key("Enter");
    expect(chosen.mock.calls).toEqual([["e7"]]);
  });
  it("keeps the search usable while the pointer or the arrows are on the list", async () => {
    show(<MenuButton label="More" entries={list(10).entries} />);
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    await waitFor(() => expect(focused()).toBe(translate("kit.search")));
    fireEvent.mouseEnter(screen.getByRole("menuitem", { name: "Entry 3" }));
    fireEvent.pointerEnter(screen.getByRole("menuitem", { name: "Entry 3" }));
    expect(focused()).toBe(translate("kit.search"));
    key("ArrowDown"); expect(focused()).toBe("Entry 0");
    key("x"); expect(focused()).toBe(translate("kit.search"));
  });
  it("does nothing for an entry that has gone since the menu opened", async () => {
    const { entries, chosen } = list(2), change = createRef<() => void>() as { current: (() => void) | null };
    function Surface() {
      const [now, setNow] = useState(entries);
      change.current = () => setNow(entries.slice(1));
      return <><MenuButton label="More" entries={now} /><Button label="Change" onPress={() => change.current?.()} /></>;
    }
    show(<Surface />);
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    await screen.findByRole("menu");
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Entry 0" }));
    expect(chosen).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
  });
  it("needs an overlay host", () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => renderClient(<KitProvider colors={themes.light!} compact={false}><MenuButton label="More" entries={[]} /></KitProvider>)).toThrow("InfoTipHost");
    quiet.mockRestore();
  });
});

describe("dialog", () => {
  it("gives Cancel the first focus, and Escape closes an open menu before the dialog", async () => {
    const onClose = vi.fn<() => void>();
    show(<Dialog title="Delete" open onClose={onClose} cancel="Cancel" action={{ label: "Go", onPress: () => {} }}><MenuButton label="More" entries={list(2).entries} /></Dialog>);
    await waitFor(() => expect(focused()).toBe("Cancel"));
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    await screen.findByRole("menu");
    fireEvent.click(screen.getByTestId("paseo-modal-close"));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("paseo-modal-close"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
  it("stays open while Cancel is off", () => {
    const onClose = vi.fn<() => void>();
    show(<Dialog title="Delete" open onClose={onClose} cancel="Cancel" cancelDisabled><Text>Busy</Text></Dialog>);
    fireEvent.click(screen.getByTestId("paseo-modal-close"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("controls", () => {
  const attribute = (role: string, name: string, wanted: string) => (screen.getByRole(role, { name }) as unknown as Node).getAttribute(wanted);
  it("say their state to assistive technology", () => {
    const pick = vi.fn<(value: string) => void>(), turn = vi.fn<(value: boolean) => void>(), press = vi.fn<() => void>();
    show(<View>
      <Segmented label="Views" value="a" onChange={pick} options={[{ value: "a", label: "A" }, { value: "b", label: "B" }]} />
      <SwitchRow label="Keep" hint="Why" value onValueChange={turn} />
      <Disclosure title="Files" count={2}><Text>one</Text></Disclosure>
      <Button label="Off" disabled onPress={press} /><Button label="Busy" busy onPress={press} />
      <Row title="Row" detail="detail" disabled onPress={press} />
      <Badge label="Working 3" tone="good" />
    </View>);
    expect(attribute("tab", "A", "aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: "B" }));
    expect(pick.mock.calls).toEqual([["b"]]);
    expect(attribute("switch", "Keep", "aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("switch", { name: "Keep" }));
    expect(turn.mock.calls).toEqual([[false]]);
    expect(attribute("button", "Files, 2", "aria-expanded")).toBe("false");
    expect(screen.queryByText("one")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Files, 2" }));
    expect(attribute("button", "Files, 2", "aria-expanded")).toBe("true");
    expect(screen.getByText("one")).toBeDefined();
    for (const name of ["Off", "Busy", "Row, detail"]) { expect(attribute("button", name, "aria-disabled"), name).toBe("true"); fireEvent.click(screen.getByRole("button", { name })); }
    expect(press).not.toHaveBeenCalled();
    expect(attribute("button", "Busy", "aria-busy")).toBe("true");
    expect(screen.getByText("Working 3")).toBeDefined();
  });
  it("show the name of an icon button as a tip", async () => {
    show(<IconButton label="Refresh" icon="RefreshCw" onPress={() => {}} />);
    (screen.getByRole("button", { name: "Refresh" }) as unknown as Node).focus();
    expect(await screen.findByText("Refresh")).toBeDefined();
  });
});

describe("text", () => {
  it("keeps both ends of a path", () => {
    expect(shortenMiddle("/short", 40)).toBe("/short");
    const short = shortenMiddle("/home/dev/projects/services/internal/billing-api", 24);
    expect([...short]).toHaveLength(24);
    expect(short).toMatch(/^\/home\/.*….*billing-api$/);
  });
  it("runs as the web in these tests", () => expect(Platform.OS).toBe("web"));
});
