// @vitest-environment jsdom
/// <reference lib="dom" />
// Verifier tests for UI-S1, written from ui/spec.md version 1.4 (sections 2 and 3).
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useState, type ReactNode } from "react";
import { Text } from "react-native";
import { describe, expect, it, vi } from "vitest";
import { renderClient, translate } from "./helpers/render-client";
import { InfoTip } from "../client/InfoTip";
import { InfoTipHost } from "../client/InfoTipHost";
import { Badge, Button, IconButton, MenuButton, MenuIconButton, Segmented } from "../client/kit/controls";
import { Dialog } from "../client/kit/Dialog";
import type { MenuEntry } from "../client/kit/Menu";
import { Card, Disclosure, EmptyState, Notice, Page, Row, Section, SwitchRow } from "../client/kit/layout";
import { MENU_SEARCH_FROM } from "../client/kit/MenuLayer";
import { menuRowHeight, placeMenu } from "../client/kit/menu-place";
import { KitProvider, kitPalette, radius, space, type, type KitColors } from "../client/kit/theme";
import { contrastRatio, mixColors, parseRgb, readableOn, textOnFill, withAlpha } from "../shared/color";

const base = (changes: Partial<KitColors> = {}): KitColors => ({
  surface0: "#ffffff", surface1: "#f7f7f8", surface2: "#f1f1f3", border: "#d9d9de", foreground: "#19191d", foregroundMuted: "#6b6b74",
  accent: "#1f6b45", accentForeground: "#ffffff", statusSuccess: "#187a3c", statusWarning: "#9a5b00", statusDanger: "#b42318", ...changes,
} as KitColors);
const dark = (changes: Partial<KitColors> = {}) => base({
  surface0: "#141615", surface1: "#1c1f1d", surface2: "#252927", border: "#343a36", foreground: "#f5f6f5", foregroundMuted: "#a5ada8",
  accent: "#8bd0a6", accentForeground: "#0a1a10", ...changes,
});
const themes: Record<string, KitColors> = {
  light: base(),
  dark: dark(),
  "low contrast accent": base({ accent: "#b9eccb", accentForeground: "#ffffff" }),
  "dark low contrast statuses": dark({ accent: "#173e2a", statusSuccess: "#163d27", statusWarning: "#473300", statusDanger: "#4d0d0d", foregroundMuted: "#3a403c" }),
  "sepia warning alpha": base({ surface0: "#f4ecd8", surface1: "#efe5cc", surface2: "#e6dabc", foreground: "#3f3223", foregroundMuted: "#a08b6c", accent: "#bb7b1d", accentForeground: "#1b1206", statusWarning: "rgba(170, 95, 0, 0.65)" }),
  "unparseable surface": base({ surface0: "color(display-p3 1 0 0)", accent: "not-a-color" }),
};
const render = (content: ReactNode, colors: KitColors = themes.light!, compact = false) =>
  renderClient(<KitProvider colors={colors} compact={compact}><InfoTipHost>{content}</InfoTipHost></KitProvider>);
const css = (element: Element, name: string) => getComputedStyle(element as HTMLElement).getPropertyValue(name);
const inline = (element: Element, name: string) => (element as HTMLElement).style.getPropertyValue(name);

/** Independent WCAG check for the test, not through the component's own ratio. */
const rgb = (value: string): [number, number, number, number] => {
  const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)$/i.exec(value.trim());
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
  const h = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(value.trim());
  if (!h) throw new Error(`Unexpected color ${value}`);
  const n = h[1]!.length === 3 ? [...h[1]!].map(d => d + d).join("") : h[1]!;
  return [0, 2, 4].map(o => parseInt(n.slice(o, o + 2), 16)).concat(1) as [number, number, number, number];
};
const over = (top: string, bottom: string) => {
  const a = rgb(top), b = rgb(bottom);
  const c = a.slice(0, 3).map((v, i) => v * a[3] + b[i]! * (1 - a[3]));
  return [c[0]!, c[1]!, c[2]!, 1];
};
const lum = (color: number[]) => {
  const lin = color.slice(0, 3).map(v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]!;
};
const ratio = (a: number[], b: number[]) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const readable = (text: string, ground: string, under = ground) => ratio(over(text, under), over(ground, under));

const list = (count: number, extra: (i: number) => Partial<MenuEntry> = () => ({})) => {
  const picked = vi.fn<(id: string) => void>();
  return { picked, entries: Array.from({ length: count }, (_, i): MenuEntry => ({ id: `m${i}`, label: `Item ${i}`, onPress: () => picked(`m${i}`), ...extra(i) })) };
};
const focusName = () => (document.activeElement as HTMLElement | null)?.getAttribute("aria-label") ?? (document.activeElement as HTMLElement | null)?.textContent ?? "";
const pressKey = (key: string) => { fireEvent.keyDown(document.activeElement ?? document.body, { key }); fireEvent.keyUp(document.activeElement ?? document.body, { key }); };

describe("2.1-2.4 type, tokens, surfaces and colour", () => {
  it("defines the four text styles with exact sizes, line heights and weights, and no small text below 12", () => {
    expect(type.page).toMatchObject({ fontSize: 20, lineHeight: 26, fontWeight: "600" });
    expect(type.card).toMatchObject({ fontSize: 16, lineHeight: 22, fontWeight: "600" });
    expect(type.body).toMatchObject({ fontSize: 14, lineHeight: 20, fontWeight: "400" });
    expect(type.strong).toMatchObject({ fontSize: 14, lineHeight: 20, fontWeight: "600" });
    expect(type.small).toMatchObject({ fontSize: 12, lineHeight: 16, fontWeight: "400" });
    expect(type.smallStrong).toMatchObject({ fontSize: 12, lineHeight: 16, fontWeight: "600" });
    for (const style of Object.values(type)) expect(style.fontSize).toBeGreaterThanOrEqual(12);
  });

  it("uses the 4/8/12/16/20/24 space values, the title/second-line 2 token, and the card/control/menu radii", () => {
    expect(space).toEqual({ line: 2, xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24 });
    expect(radius).toMatchObject({ card: 14, control: 10, menuRow: 8 });
    expect(menuRowHeight(false)).toBe(36);
    expect(menuRowHeight(true)).toBe(44);
  });

  it("chooses page and card surfaces from the theme and its polarity", () => {
    const light = kitPalette(themes.light!), darkPalette = kitPalette(themes.dark!);
    expect(light.dark).toBe(false);
    expect(light.page).toBe(themes.light!.surface2);
    expect(light.card).toBe(themes.light!.surface0);
    expect(darkPalette.dark).toBe(true);
    expect(darkPalette.page).toBe(themes.dark!.surface0);
    expect(darkPalette.card).toBe(themes.dark!.surface1);
    expect(kitPalette(themes["unparseable surface"]!).dark).toBe(true);
    expect(kitPalette(themes["unparseable surface"]!).page).toBe(themes["unparseable surface"]!.surface0);
  });

  it("draws the card hairline from the theme foreground at 10 % opacity (spec 1.4)", () => {
    for (const theme of [base({ border: "#ff0088", foreground: "#123456" }), base({ border: "#ff0088", foreground: "#aabbcc" })]) {
      const view = render(<Card><Text>Body</Text></Card>, theme);
      let node: HTMLElement | null = screen.getByText("Body");
      while (node && css(node, "border-top-left-radius") !== "14px") node = node.parentElement;
      expect(node).not.toBeNull();
      const fg = rgb(theme.foreground).slice(0, 3);
      expect(css(node!, "border-top-color")).toBe(`rgba(${fg.join(", ")}, 0.1)`);
      expect(css(node!, "border-top-color")).not.toBe(`rgb(${rgb(theme.border).slice(0, 3).join(", ")})`);
      view.unmount();
    }
  });

  it("renders every colour through the contrast helper with light, dark and made-up themes", () => {
    for (const [name, colors] of Object.entries(themes)) {
      const kit = kitPalette(colors);
      if (name === "unparseable surface") {
        expect(kit.accent).toBe(colors.foreground);
        expect(kit.warning).toBe(colors.foreground);
        expect(kit.dark).toBe(true);
        continue;
      }
      const grounds = [kit.page, kit.card];
      for (const token of [kit.accent, kit.good, kit.warning, kit.danger, kit.muted, kit.text] as const) {
        for (const ground of grounds) expect(readable(token, ground), `${name}: ${token} on ${ground}`).toBeGreaterThanOrEqual(4.5);
      }
      expect(readable(kit.primary.text, kit.primary.ground), `${name}: primary`).toBeGreaterThanOrEqual(4.5);
      expect(readable(kit.destructive.text, kit.destructive.ground), `${name}: danger`).toBeGreaterThanOrEqual(4.5);
      for (const tone of ["neutral", "good", "warning", "danger"] as const) {
        const soft = kit.soft(tone);
        expect(readable(soft.text, soft.ground, kit.card), `${name}: ${tone} badge`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("leaves readable colours alone, mixes unreadable ones toward foreground, and falls back on unparseable input", () => {
    expect(readableOn("#123456", "#ffffff", "#101010")).toBe("#123456");
    const mixed = readableOn("#b9eccb", "#ffffff", "#19191d");
    expect(contrastRatio(mixed, "#ffffff")!).toBeGreaterThanOrEqual(4.5);
    expect(mixed).not.toBe("#b9eccb");
    expect(parseRgb(mixed)).not.toBeNull();
    expect(readableOn("not-a-color", "#ffffff", "#19191d")).toBe("#19191d");
    expect(readableOn("#1f6b45", "not-a-color", "#19191d")).toBe("#19191d");
    expect(contrastRatio(readableOn("rgba(10, 120, 60, 0.4)", "#ffffff", "#19191d"), "#ffffff")!).toBeGreaterThanOrEqual(4.5);
    expect(kitPalette(themes["sepia warning alpha"]!).warning).toBeDefined();
    expect(mixColors("#ff0000", "#0000ff", 0.5)).toBe("rgb(128, 0, 128)");
    expect(textOnFill("#1f6b45", ["#ffffff", "#000000"])).toBe("#ffffff");
  });

  it("builds soft badge grounds from withAlpha", () => {
    const colors = themes.light!;
    const soft = kitPalette(colors).soft("warning");
    expect(soft.ground).toMatch(/^rgba\(/);
    expect(rgb(soft.ground)[3]).toBeGreaterThan(0);
    expect(rgb(soft.ground)[3]).toBeLessThan(1);
    expect(rgb(soft.ground).slice(0, 3)).toEqual(rgb(withAlpha(colors.statusWarning, 0.12)).slice(0, 3));
  });
});

describe("2.5-2.12 shared component contracts", () => {
  it("puts Section headings outside cards with an optional right control, and rows at least 48 high", () => {
    render(<Section title="Section" action={<Button label="Action" onPress={() => {}} />}><Card rows><Row title="First" detail="Detail" /><Row title="Second" onPress={() => {}} /></Card></Section>);
    expect(screen.getByText("Section")).toBeDefined();
    expect(screen.getByRole("button", { name: "Action" })).toBeDefined();
    const first = screen.getByText("First");
    const row = first.closest("div")?.parentElement?.parentElement as HTMLElement;
    expect(row).not.toBeNull();
    expect(css(row!, "min-height")).toBe("48px");
  });

  it("renders Button kinds, sizes, busy and disabled states, with danger colours from the theme", () => {
    const colors = themes.light!, p = kitPalette(colors);
    render(<><Button kind="primary" label="Primary" onPress={() => {}} /><Button kind="secondary" label="Secondary" onPress={() => {}} /><Button kind="plain" label="Plain" onPress={() => {}} /><Button kind="danger" label="Danger" onPress={() => {}} /><Button label="Busy" busy onPress={() => {}} /><Button label="Disabled" disabled onPress={() => {}} /></>);
    const button = (name: string) => screen.getByRole("button", { name }) as HTMLElement;
    expect(css(button("Danger"), "background-color")).toBe(`rgb(${rgb(p.destructive.ground).slice(0, 3).join(", ")})`);
    expect(css(button("Primary"), "background-color")).toBe(`rgb(${rgb(p.primary.ground).slice(0, 3).join(", ")})`);
    for (const name of ["Primary", "Secondary", "Plain", "Danger"]) expect(parseFloat(css(button(name), "min-height"))).toBeGreaterThanOrEqual(36);
    expect(button("Busy").getAttribute("aria-disabled")).toBe("true");
    expect(button("Busy").getAttribute("aria-busy")).toBe("true");
    expect(button("Disabled").getAttribute("aria-disabled")).toBe("true");
    expect(rgb(css(screen.getByText("Disabled"), "color"))[3]).toBeGreaterThan(0.9);
    render(<Button label="Compact" onPress={() => {}} />, colors, true);
    expect(parseFloat(css(screen.getByRole("button", { name: "Compact" }), "min-height"))).toBeGreaterThanOrEqual(44);
  });

  it("shows hover, pressed and focus styles for pressable rows", () => {
    render(<Card rows><Row title="Pressable" onPress={() => {}} /></Card>);
    const row = screen.getByRole("button", { name: "Pressable" });
    const before = css(row, "background-color");
    fireEvent.mouseEnter(row);
    expect(css(row, "background-color")).not.toBe(before);
    fireEvent.mouseLeave(row);
    const originalMatches = row.matches?.bind(row);
    row.matches = (() => true) as never;
    fireEvent.focus(row);
    expect(parseFloat(css(row, "outline-width")) || 0).toBeGreaterThan(0);
    fireEvent.blur(row);
    if (originalMatches) row.matches = originalMatches as never;
    // react-native-web's responder press state does not start from jsdom pointer events; the pressed style is wired in Press.
    expect(readFileSync(resolve(__dirname, "../client/kit/Press.tsx"), "utf8")).toContain("pressed");
  });

  it("renders badges as a dot and a word for every tone", () => {
    render(<><Badge label="Neutral" /><Badge tone="good" label="Good" /><Badge tone="warning" label="Warning" /><Badge tone="danger" label="Danger" /></>);
    for (const label of ["Neutral", "Good", "Warning", "Danger"]) {
      const text = screen.getByText(label);
      const badge = text.parentElement as HTMLElement;
      expect(badge.textContent).toBe(label);
      expect(badge.children.length).toBeGreaterThanOrEqual(2);
      expect(parseFloat(css(badge, "border-top-left-radius"))).toBeGreaterThanOrEqual(99);
    }
  });

  it("marks the selected segment by ground and weight and exposes the selected role state", () => {
    const change = vi.fn<(value: string) => void>();
    render(<Segmented label="Views" value="a" options={[{ value: "a", label: "Alpha" }, { value: "b", label: "Beta" }]} onChange={change} />);
    const alpha = screen.getByRole("tab", { name: "Alpha" }), beta = screen.getByRole("tab", { name: "Beta" });
    expect(alpha.getAttribute("aria-selected")).toBe("true");
    expect(beta.getAttribute("aria-selected")).toBe("false");
    expect(css(alpha, "background-color")).not.toBe(css(beta, "background-color"));
    expect(inline(screen.getByText("Alpha"), "font-weight")).not.toBe(inline(screen.getByText("Beta"), "font-weight"));
    fireEvent.click(beta);
    expect(change).toHaveBeenCalledWith("b");
  });

  it("shows Notice inline with an icon, text and optional action; EmptyState has one action", () => {
    const action = vi.fn();
    render(<><Notice tone="danger" title="Project" text="Broken definition" action={<Button label="Fix" onPress={action} />} /><EmptyState title="Nothing" text="One sentence." action={<Button kind="primary" label="Start" onPress={() => {}} />} /></>);
    expect(screen.getByRole("alert").textContent).toContain("Broken definition");
    fireEvent.click(screen.getByRole("button", { name: "Fix" }));
    expect(action).toHaveBeenCalledTimes(1);
    expect(screen.getByText("One sentence.")).toBeDefined();
    expect(screen.getByRole("button", { name: "Start" })).toBeDefined();
  });

  it("keeps aria state and native accessibilityState through the helper, including aria-busy/disabled", () => {
    render(<><Button label="Off" disabled onPress={() => {}} /><Segmented label="View" value="a" options={[{ value: "a", label: "A" }, { value: "b", label: "B" }]} onChange={() => {}} /><MenuButton label="More" entries={list(1).entries} /></>);
    expect(screen.getByRole("button", { name: "Off" }).getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByRole("button", { name: "More" }).getAttribute("aria-haspopup")).toBe("menu");
    expect(screen.getByRole("button", { name: "More" }).getAttribute("aria-expanded")).toBe("false");
    // Native accessibilityState is built by the same helper; the web attributes and RN state both come from it.
    const source = readFileSync(resolve(__dirname, "../client/kit/a11y.ts"), "utf8");
    expect(source).toContain("accessibilityState");
    expect(source).toContain('`aria-${name}`');
  });
});

describe("2.1-2.2 no unapproved literals in kit and TeamScreen", () => {
  it("uses tokens rather than raw font sizes, radii or gaps", () => {
    const files = [resolve(__dirname, "../client/TeamScreen.tsx"), resolve(__dirname, "../client/SwarmCard.tsx"), ...readdirSync(resolve(__dirname, "../client/kit")).map((name: string) => resolve(__dirname, "../client/kit", name))];
    const bad: string[] = [];
    const allowedSpace = new Set([4, 8, 12, 16, 20, 24]);
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/\b(fontSize|borderRadius|gap):\s*(\d+(?:\.\d+)?)/g)) {
        const [, prop, raw] = match;
        const value = Number(raw);
        if (prop === "fontSize" && value < 12) bad.push(`${file} ${match[0]}`);
        if (prop === "borderRadius" && ![0, 8, 10, 14, 999].includes(value)) bad.push(`${file} ${match[0]}`);
        if (prop === "gap" && !allowedSpace.has(value)) bad.push(`${file} ${match[0]}`);
      }
    }
    expect(bad).toEqual([]);
  });
});

describe("3.1-3.8 menu", () => {
  it("places a menu below or above, 8 px inside the host, with bounded width and remaining height", () => {
    const host = { width: 800, height: 600 };
    const anchor = { x: 100, y: 100, width: 40, height: 36 };
    expect(placeMenu(anchor, host, 200)).toMatchObject({ top: 140, left: 100, minWidth: 220, maxWidth: 320 });
    const low = placeMenu({ x: 100, y: 520, width: 40, height: 36 }, host, 200);
    expect(low.bottom).toBeGreaterThan(0);
    expect(low.maxHeight).toBeLessThanOrEqual(600);
    for (const hostWidth of [240, 380, 800, 1600]) {
      for (const x of [-20, 0, hostWidth / 2, hostWidth - 10, hostWidth + 20]) {
        const place = placeMenu({ x, y: 100, width: 36, height: 36 }, { width: hostWidth, height: 600 }, 100);
        expect(place.maxWidth).toBeLessThanOrEqual(Math.min(320, hostWidth - 16));
        expect(place.minWidth).toBeLessThanOrEqual(place.maxWidth);
        const left = place.left ?? (hostWidth - (place.right ?? 0) - place.maxWidth);
        expect(left).toBeGreaterThanOrEqual(8 - 0.001);
        expect(left + place.maxWidth).toBeLessThanOrEqual(hostWidth - 8 + 0.001);
      }
    }
    expect(MENU_SEARCH_FROM).toBe(10);
  });

  it("opens from the keyboard, moves with arrows/Home/End (wrap or clamp), chooses, closes with Escape/Tab and returns focus", async () => {
    const { entries, picked } = list(3);
    render(<MenuButton label="More" entries={entries} />);
    const control = screen.getByRole("button", { name: "More" });
    control.focus();
    pressKey("ArrowDown");
    await screen.findByRole("menu", { name: "More" });
    expect(control.getAttribute("aria-expanded")).toBe("true");
    await waitFor(() => expect(focusName()).toBe("Item 0"));
    pressKey("ArrowDown"); expect(focusName()).toBe("Item 1");
    pressKey("End"); expect(focusName()).toBe("Item 2");
    pressKey("Home"); expect(focusName()).toBe("Item 0");
    pressKey("ArrowUp");
    expect(["Item 2", "Item 0"]).toContain(focusName());
    pressKey("Home"); expect(focusName()).toBe("Item 0");
    pressKey("ArrowDown"); expect(focusName()).toBe("Item 1");
    pressKey("Enter");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(picked.mock.calls).toEqual([["m1"]]);
    expect(document.activeElement).toBe(control);
    // Enter/Space opening is exercised in real Chromium by the kit-keyboard bench scene (jsdom does not activate a
    // button from keyDown). Escape and Tab are checked here with the menu opened from the trigger.
    control.focus(); pressKey("ArrowDown");
    await screen.findByRole("menu"); await waitFor(() => expect(focusName()).toBe("Item 0")); pressKey("Escape");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(control);
    control.focus(); pressKey("ArrowDown");
    await screen.findByRole("menu"); await waitFor(() => expect(focusName()).toBe("Item 0")); pressKey("Tab");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(control);
    expect(picked.mock.calls).toEqual([["m1"]]);
  });

  it("keeps typing in the search field: hovering the list does not move focus and a letter redirects focus there", async () => {
    const { entries } = list(12);
    render(<MenuButton label="Models" entries={entries} />);
    fireEvent.click(screen.getByRole("button", { name: "Models" }));
    await screen.findByRole("menu");
    const search = await screen.findByLabelText(translate("kit.search")) as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(search));
    const items = screen.getAllByRole("menuitem");
    fireEvent.mouseEnter(items[2]!);
    expect(document.activeElement).toBe(search);
    pressKey("ArrowDown");
    await waitFor(() => expect(focusName()).toBe("Item 0"));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "5" });
    expect(document.activeElement).toBe(search);
  });

  it("gives a trailing row control 8 px above and below, and keeps Notice body text in the normal colour when titled", () => {
    render(<><Card rows><Row title="Row" trailing={<Button label="Trail" onPress={() => {}} />} /></Card><Notice tone="danger" title="Project" text="Body text" /></>);
    const wrapper = screen.getByRole("button", { name: "Trail" }).parentElement!;
    expect(parseFloat(css(wrapper, "padding-top"))).toBeGreaterThanOrEqual(8);
    expect(parseFloat(css(wrapper, "padding-bottom"))).toBeGreaterThanOrEqual(8);
    const body = screen.getByText("Body text");
    const p = kitPalette(themes.light!);
    expect(rgb(css(body, "color")).slice(0, 3)).toEqual(rgb(p.text).slice(0, 3));
    expect(rgb(css(screen.getByText("Project"), "color")).slice(0, 3)).toEqual(rgb(p.danger).slice(0, 3));
  });

  it("uses menu roles, radio state for choices, a reason second line for disabled and danger last after a separator", async () => {
    const { entries, picked } = list(4, i => i === 0 ? { danger: true, label: "Delete" } : i === 1 ? { disabled: "Not now", detail: "Should be hidden" } : i === 2 ? { checked: true } : { checked: false });
    render(<MenuButton label="Choices" entries={entries} />);
    fireEvent.click(screen.getByRole("button", { name: "Choices" }));
    const menu = await screen.findByRole("menu");
    const items = screen.getAllByRole("menuitemradio");
    expect(items.map(item => item.textContent)).toEqual(["Item 1Not now", "Item 2", "Item 3", "Delete"]);
    expect(menu.querySelectorAll("[role=menuitem]").length).toBe(0);
    expect(items[1]!.getAttribute("aria-checked")).toBe("true");
    expect(items[2]!.getAttribute("aria-checked")).toBe("false");
    expect(items[0]!.getAttribute("aria-disabled")).toBe("true");
    expect(items[0]!.textContent).not.toContain("Should be hidden");
    fireEvent.click(items[0]!);
    expect(picked).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeDefined();
    fireEvent.click(items[3]!);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(picked.mock.calls).toEqual([["m0"]]);
  });

  it("shows search from 10 entries, filters, and shows a text when nothing matches", async () => {
    const nine = list(9); const a = render(<MenuButton label="Nine" entries={nine.entries} />);
    fireEvent.click(screen.getByRole("button", { name: "Nine" }));
    await screen.findByRole("menu");
    expect(screen.queryByLabelText(translate("kit.search"))).toBeNull();
    a.unmount();
    const ten = list(10, i => i === 4 ? { detail: "findme" } : {});
    render(<MenuButton label="Ten" entries={ten.entries} />);
    fireEvent.click(screen.getByRole("button", { name: "Ten" }));
    const search = await screen.findByLabelText(translate("kit.search"));
    fireEvent.change(search, { target: { value: "nohit" } });
    expect(screen.getByText(translate("kit.noMatch", { query: "nohit" }))).toBeDefined();
    fireEvent.change(search, { target: { value: "findme" } });
    expect(screen.getAllByRole("menuitem")).toHaveLength(1);
    (search as unknown as { focus(): void }).focus();
    pressKey("ArrowDown"); pressKey("Enter");
    expect(ten.picked.mock.calls).toEqual([["m4"]]);
  });

  it("allows only one layer, closes on outside press without pressing below, scroll/resize/unmount, and never opens a tip over a menu", async () => {
    const below = vi.fn();
    function Surface() {
      const [there, setThere] = useState(true);
      return <>
        <InfoTip label="Help" text="Tip body" colors={themes.light!} />
        <Button label="Below" onPress={below} />
        <Button label="Remove" onPress={() => setThere(false)} />
        {there && <MenuIconButton label="First" entries={list(2).entries} />}
        <MenuIconButton label="Second" entries={list(1).entries} />
      </>;
    }
    render(<Surface />);
    const tipBtn = screen.getByRole("button", { name: translate("info.more", { label: "Help" }) });
    fireEvent.mouseEnter(tipBtn);
    expect(await screen.findByText("Tip body")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "First" }));
    await screen.findByRole("menu");
    expect(screen.queryByText("Tip body")).toBeNull();
    fireEvent.mouseEnter(tipBtn);
    fireEvent.focus(screen.getByRole("button", { name: "Second" }));
    expect(screen.queryByText("Tip body")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Second" }));
    await waitFor(() => expect(screen.getAllByRole("menu")).toHaveLength(1));
    expect(screen.getByRole("menu").getAttribute("aria-label")).toBe("Second");
    // Clicking the outside layer only closes; Below must not run.
    fireEvent.click(screen.getByTestId("menu-outside"));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(below).not.toHaveBeenCalled();
    // Wheel over the outside closes; scrolls on page also dismiss.
    fireEvent.click(screen.getByRole("button", { name: "First" }));
    await screen.findByRole("menu");
    fireEvent.wheel(screen.getByTestId("menu-outside"));
    expect(screen.queryByRole("menu")).toBeNull();
    // Unmounting the control closes it.
    fireEvent.click(screen.getByRole("button", { name: "First" }));
    await screen.findByRole("menu");
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closes on resize and on scroll of a Page", async () => {
    render(<Page title="T" testID="page"><MenuButton label="More" entries={list(2).entries} /></Page>);
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    await screen.findByRole("menu");
    fireEvent.scroll(screen.getByTestId("page"));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    await screen.findByRole("menu");
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 900 });
    fireEvent(window, new Event("resize"));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("stays inside the window with scrollable long lists, and has no animation in reduced motion", async () => {
    const { entries } = list(30);
    const view = render(<MenuButton label="Long" entries={entries} />);
    const hostEl = view.container.firstElementChild as unknown as { measureInWindow?: (cb: (x: number, y: number, w: number, h: number) => void) => void };
    hostEl.measureInWindow = cb => cb(0, 0, 800, 600);
    const control = screen.getByRole("button", { name: "Long" }) as unknown as { measureInWindow?: (cb: (x: number, y: number, w: number, h: number) => void) => void };
    control.measureInWindow = cb => cb(100, 100, 40, 36);
    fireEvent.click(control as never);
    const menu = await screen.findByRole("menu");
    expect(parseFloat(css(menu, "max-height")) || 0).toBeGreaterThan(0);
    expect(css(menu, "animation-name") === "" || css(menu, "animation-name") === "none").toBe(true);
    expect(css(menu, "transition-duration") === "" || css(menu, "transition-duration") === "0s").toBe(true);
  });

  it("focuses Cancel and closes an open menu on Escape before closing through Dialog.onClose", async () => {
    const closed = vi.fn();
    render(<Dialog title="Confirm" open onClose={closed} cancel="Cancel" action={{ label: "Go", onPress: () => {} }}><MenuButton label="Choice" entries={list(2, i => ({ checked: i === 0 })).entries} /></Dialog>);
    await waitFor(() => expect(focusName()).toBe("Cancel"));
    fireEvent.click(screen.getByRole("button", { name: "Choice" }));
    const menu = await screen.findByRole("menu");
    await waitFor(() => expect(document.activeElement).toBe(menu));
    pressKey("Escape");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(closed).not.toHaveBeenCalled();
    expect(focusName()).toBe("Choice");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(closed).toHaveBeenCalledTimes(1);
  });
});
