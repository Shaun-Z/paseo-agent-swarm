// Reads the web app that ships with the installed Paseo, so that the bench shows the plugin on the host's own
// React Native Web, Modal, Icon, inputs and themes. Nothing of it is copied into this repository.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";

export type PaseoApp = { version: string; html: string; scripts: { name: string; text: string }[]; ids: Record<string, number> };

function webUi(): string {
  if (process.env.PASEO_WEB_UI) return process.env.PASEO_WEB_UI;
  for (const folder of (process.env.PATH ?? "").split(delimiter)) {
    const command = join(folder, "paseo");
    if (!existsSync(command)) continue;
    for (let at = dirname(realpathSync(command)); at !== dirname(at); at = dirname(at)) {
      const found = join(at, "node_modules/@getpaseo/server/dist/server/web-ui");
      if (existsSync(join(found, "index.html"))) return found;
    }
  }
  throw new Error("The installed Paseo web app was not found. Set PASEO_WEB_UI to its folder (…/@getpaseo/server/dist/server/web-ui).");
}

/** Module numbers change with each Paseo version, so every module is found by what it exports. */
function findModules(source: string): Record<string, number> {
  const modules = source.split("\n").filter(line => line.startsWith("__d("));
  // Only the end of a module is matched, and modules are searched for plain text: a pattern over 18 MB takes a minute.
  const parse = (text: string) => {
    const tail = /\},(\d+),(\[[\d,]*\])\);$/.exec(text.slice(-4000));
    return tail ? { id: Number(tail[1]), deps: JSON.parse(tail[2]!) as Record<number, number>, text } : undefined;
  };
  const find = (what: string, part: string) => {
    const found = modules.filter(text => text.includes(part));
    const parsed = found.length === 1 ? parse(found[0]!) : undefined;
    if (!parsed) throw new Error(`Paseo's web app has ${found.length} modules for "${what}"; this bench does not know this version.`);
    return parsed;
  };
  /** The module that another module takes `name` from. */
  const from = (owner: { text: string; deps: Record<number, number> }, name: string) => {
    const index = new RegExp(`r\\(_?d\\[(\\d+)\\]\\)\\.${name}\\b`).exec(owner.text);
    if (!index) throw new Error(`Paseo's web app no longer uses ${name} where the bench looks for it.`);
    return owner.deps[Number(index[1])]!;
  };
  const layout = find("root layout", ".WindowLayoutActionsHost,{");
  const root = find("root", ".RootApp=function");
  return {
    themes: find("theme setup", ".StyleSheet.configure({themes:").id,
    unistyles: from(find("theme setup", ".StyleSheet.configure({themes:"), "StyleSheet"),
    registered: from(find("theme setup", ".StyleSheet.configure({themes:"), "REGISTERED_THEMES"),
    pluginTheme: find("plugin theme", ".toPluginTheme=function").id,
    loader: find("plugin loader", ".runPluginClientBundle=function").id,
    toast: from(layout, "ToastProvider"),
    portal: from(layout, "PortalProvider"),
    sheets: from(layout, "BottomSheetModalProvider"),
    gestures: from(layout, "GestureHandlerRootView"),
    viewport: from(layout, "ViewportProvider"),
    safeArea: from(root, "SafeAreaProvider"),
    i18n: from(root, "I18nProvider"),
    actions: from(layout, "CoreActionsProvider"),
    translations: find("plugin translations", ".PluginTranslationProvider=function").id,
    paseoApi: find("plugin API", ".PaseoApiProvider=function").id,
    pluginRpc: find("plugin RPC", ".PluginRpcProvider=function").id,
  };
}

export function readPaseoApp(): PaseoApp {
  const folder = webUi();
  const js = join(folder, "_expo/static/js/web");
  const index = readFileSync(join(folder, "index.html"), "utf8");
  const names = [...index.matchAll(/<script src="\/_expo\/static\/js\/web\/([^"]+)"/g)].map(match => match[1]!);
  // The icons are in a file of their own, which the app loads later.
  names.push(...readdirSync(js).filter(name => /^catalog-\w+\.js$/.test(name)));
  const scripts = names.map(name => ({ name, text: readFileSync(join(js, name), "utf8") }));
  const main = scripts.find(script => script.name.startsWith("index-"));
  if (!main) throw new Error(`No main script among ${readdirSync(js).length} files in ${js}`);
  const ids = findModules(main.text);
  // The last lines start the app. The bench starts only the parts that it names.
  main.text = main.text.replace(/(?:\n__r\(\d+\);)+\s*$/, "\n");
  const version = (JSON.parse(readFileSync(join(folder, "../../../package.json"), "utf8")) as { version: string }).version;
  return { version, scripts, ids, html: [...index.matchAll(/<style[^>]*>[\s\S]*?<\/style>/g)].map(match => match[0]).join("\n") };
}
