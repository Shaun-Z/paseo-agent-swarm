// The page of one picture: ?scene=<id>&theme=light|dark&lang=en. Runs in the browser, inside the host's own providers.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Component, type ComponentType, type ReactNode } from "react";
import { View } from "react-native";
import contribute from "../../index.client";
import { KitDialogProbe, KitProbe, ModalProbe, PanelProbe } from "./probe";
import { callRpc } from "./sdk-client";
import { scenes, type Surface } from "./scenes";
import { bench } from "./state";

type Host = {
  require(id: number): Record<string, unknown>;
  ids: Record<string, number>;
  createRoot(node: unknown): { render(element: ReactNode): void };
  root: unknown;
  width(): number;
  query: string;
};
const host = (globalThis as unknown as { __bench: Host }).__bench;
const part = (module: string, name: string) => host.require(host.ids[module]!)[name] as ComponentType<{ children?: ReactNode; style?: object } & Record<string, unknown>>;

class Fault extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override componentDidCatch(error: unknown) { bench.problems.push(`The surface failed: ${String(error)}`); }
  override render() { return this.state.failed ? null : this.props.children; }
}

type Panel = { id: string; Component: ComponentType<Record<string, unknown>> };
/** Runs the plugin's real entry and keeps what it registers. */
function registered() {
  const panels = new Map<string, Panel>();
  const keep = (kind: string) => (entry: Panel) => { panels.set(`${kind}:${entry.id}`, entry); return () => {}; };
  const buttons: Array<{ button: { behavior: { Content: Panel["Component"] } } }> = [];
  const client = {
    addWorkspacePanel: keep("panel"), addScreen: keep("screen"), addSettingsScreen: keep("settings"), addSidebarHeaderItem: keep("sidebar"),
    addWorkspaceRowBadgeItem: keep("badge"), addTimelineRenderer: () => () => {}, addCommandCenterItem: () => () => {},
    addHeaderButton: (entry: (typeof buttons)[number]) => { buttons.push(entry); return { update() {}, remove() {} }; },
    openPanel() {}, paseo: bench.paseo, rpc: callRpc,
  };
  contribute(client as never);
  return { panels, buttons };
}

const query = new URLSearchParams(host.query);
const scene = scenes[query.get("scene") ?? ""];
const theme = query.get("theme") === "dark" ? "dark" : "light";
bench.language = query.get("lang") ?? "en";

/** Called by the driver once the page is open. */
export async function start() {
  if (!scene) throw new Error(`No scene ${query.get("scene")}`);
  const data = scene.data();
  Object.assign(bench, { rpc: { "team.projects": [], ...data.rpc }, paseo: data.paseo, settings: data.settings ?? {}, tabState: data.tabState });
  const hostTheme = (host.require(host.ids.registered!).REGISTERED_THEMES as Record<string, { colors: Record<string, string> }>)[theme]!;
  const pluginTheme = (host.require(host.ids.pluginTheme!).toPluginTheme as (value: unknown) => unknown)(hostTheme);
  const { panels, buttons } = registered();
  const compact = host.width() < 600;
  const props = {
    theme: pluginTheme, layout: { compact, platform: "web" }, host: { id: "bench", label: "agent-host" }, params: {}, context: "workspace",
    workspaceId: "wks_bench", navigation: { openAgent() {}, openWorkspace() {}, openPanel() {}, openSettings() {} }, openAgent() {}, openScreen() {}, openWorkspace() {}, close() {},
  };
  const surface: Surface = scene.surface;
  const probes: Partial<Record<Surface, unknown>> = { "probe:panel": PanelProbe, "probe:modal": ModalProbe, "probe:kit": KitProbe, "probe:kit-dialog": KitDialogProbe };
  let Shown = (probes[surface] as Panel["Component"] | undefined) ?? panels.get(surface)?.Component;
  if (surface === "popover") {
    for (let wait = 0; wait < 50 && !buttons.length; wait++) await new Promise(done => setTimeout(done, 20));
    Shown = buttons[0]?.button.behavior.Content;
  }
  if (!Shown) throw new Error(`The plugin does not register ${surface}`);
  const [Toast, Portal, Sheets, Gestures, Viewport, SafeArea, I18n] = [
    part("toast", "ToastProvider"), part("portal", "PortalProvider"), part("sheets", "BottomSheetModalProvider"), part("gestures", "GestureHandlerRootView"),
    part("viewport", "ViewportProvider"), part("safeArea", "SafeAreaProvider"), part("i18n", "I18nProvider"),
  ];
  // The SDK's Modal takes these from the surface around it. The plugin's own calls go to sdk-client.tsx.
  const [Actions, Translations, PaseoApi, Rpc] = [
    part("actions", "CoreActionsProvider"), part("translations", "PluginTranslationProvider"), part("paseoApi", "PaseoApiProvider"), part("pluginRpc", "PluginRpcProvider"),
  ];
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const colors = hostTheme.colors;
  // The app's PluginPopoverSurface: as wide as its content (280 to 420) and at most 440 high, without padding. On a phone it is a sheet of the full width.
  const frame = surface === "popover"
    ? { ...(compact ? { width: "100%", maxHeight: "80%" } : { margin: 12, alignSelf: "flex-end", minWidth: 280, maxWidth: 420, maxHeight: 440 }), borderWidth: 1, borderColor: colors.border, borderRadius: 12, backgroundColor: colors.surface0, overflow: "hidden" }
    : { flex: 1, minHeight: 0 };
  host.createRoot(host.root).render(
    <QueryClientProvider client={queries}><I18n><SafeArea><Gestures style={{ flex: 1 }}><Actions><Viewport><Toast><Portal><Sheets>
      <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surfaceWorkspace }}>
        <View style={frame as object} testID="bench-surface"><Fault>
          <Translations runtime={{}}><PaseoApi paseo={bench.paseo}><Rpc invoke={() => undefined} subscribe={() => undefined}><Shown {...props} /></Rpc></PaseoApi></Translations>
        </Fault></View>
      </View>
    </Sheets></Portal></Toast></Viewport></Actions></Gestures></SafeArea></I18n></QueryClientProvider>,
  );
}
export const steps = () => (scene?.steps ?? []).filter(step => step.phone === undefined || step.phone === host.width() < 600);
export const problems = () => bench.problems;
export { translate } from "./sdk-client";
