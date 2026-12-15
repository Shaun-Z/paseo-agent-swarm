// Takes pictures of the plugin's real surfaces and measures them. See README.md in this folder.
//   node tests/ui-bench/start.mjs [--out <folder>] [--only <text in the picture's name>] [--surface <name>] [--motion] [--sheets] [--sheets-from <checks.json,…>] [--theme <file for the colours>]
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { rolldown } from "rolldown";
import { openBrowser, type Page } from "./browser";
import { readPaseoApp } from "./paseo-app";
import { pictures, type Picture } from "./pictures";

const root = process.env.UI_BENCH_ROOT!, here = join(root, "tests/ui-bench");
const option = (name: string) => { const at = process.argv.indexOf(`--${name}`); return at < 0 ? undefined : process.argv[at + 1]; };
const out = resolve(option("out") ?? join(tmpdir(), "ui-bench-pictures"));
const only = option("only")?.split(",");
type Fault = { kind: string; text: string; x: number; y: number; width: number; height: number; detail: string };
type Result = { name: string; picture: Picture; height: number; problems: string[]; faults: Fault[] };

async function bundle(): Promise<string> {
  const hosted = ["react", "react/jsx-runtime", "react-native", "zod", "@tanstack/react-query", "@getpaseo/plugin", "@getpaseo/plugin/client/ui"];
  const build = await rolldown({
    input: join(here, "page.tsx"), cwd: root, platform: "browser", external: hosted, logLevel: "warn",
    resolve: { alias: { "@getpaseo/plugin/client": join(here, "sdk-client.tsx"), "@getpaseo/plugin/client/ui": "@getpaseo/plugin/client/ui" } },
    transform: { jsx: { runtime: "automatic", development: false } },
  });
  const { output } = await build.generate({ format: "cjs", exports: "named" });
  await build.close();
  return output[0].code;
}

/** The host's scripts first, then the plugin with the host's own modules. Nothing is served: the browser reads files. */
async function writeSite(folder: string) {
  const app = readPaseoApp();
  for (const { name, text } of app.scripts) writeFileSync(join(folder, name), text);
  writeFileSync(join(folder, "bench.js"), `window.__benchSource = function (require, module, exports) {\n${await bundle()}\n};`);
  writeFileSync(join(folder, "start.js"), `
    const ids = ${JSON.stringify(app.ids)};
    __r(ids.themes);
    let hosted;
    globalThis.__keepRequire = value => { hosted = value; };
    __r(ids.loader).runPluginClientBundle({ serverId: "bench", pluginId: "ui-bench" },
      "function (require) { globalThis.__keepRequire(require); return { default: () => () => {} }; }", { hosts: {} });
    const native = hosted("react-native");
    window.__bench = { require: __r, ids, query: location.search, root: document.getElementById("root"), width: () => innerWidth,
      createRoot: node => ({ render(element) { native.AppRegistry.registerComponent("bench", () => () => element); native.AppRegistry.runApplication("bench", { rootTag: node }); } }) };
    const module = { exports: {} };
    window.__benchSource(hosted, module, module.exports);
    window.benchPage = module.exports;`);
  writeFileSync(join(folder, "index.html"), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>UI bench</title>${app.html}</head><body><div id="root"></div>
    ${[...app.scripts.map(script => script.name), "bench.js", "start.js"].map(name => `<script src="${name}"></script>`).join("\n")}</body></html>`);
  return app.version;
}

/** Nothing has changed for a while. Animations only change styles, so they do not count. */
const settled = `new Promise(done => { let timer; const end = () => { watch.disconnect(); done(true); };
  const watch = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(end, 350); });
  watch.observe(document.body, { childList: true, subtree: true, characterData: true }); timer = setTimeout(end, 350); setTimeout(end, 8000); })`;
/** Scrolls like a person: a box that only cuts its content, such as the graph, stays where it is. */
const show = `element => { element.scrollIntoView({ block: "center", inline: "nearest" });
  for (let at = element.parentElement; at; at = at.parentElement) { const { overflowX, overflowY } = getComputedStyle(at); if (overflowY === "hidden" || overflowY === "clip") at.scrollTop = 0; if (overflowX === "hidden" || overflowX === "clip") at.scrollLeft = 0; } }`;
/** How much the longest list still hides below its window. */
const hidden = `Math.max(0, ...[...document.querySelectorAll("*")].filter(e => ["auto", "scroll"].includes(getComputedStyle(e).overflowY)
  && e.clientHeight > 150 && e.clientWidth > innerWidth / 3).map(e => e.scrollHeight - e.clientHeight))`;

async function take(page: Page, site: string, messages: string[], picture: Picture): Promise<{ png: Buffer; result: Result }> {
  const problems: string[] = [];
  messages.length = 0;
  const size = async (height: number) => { await page.send("Emulation.setDeviceMetricsOverride", { width: picture.width, height, deviceScaleFactor: 1, mobile: false }); };
  let height = picture.width < 600 ? 800 : 900;
  await size(height);
  await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: picture.theme }, { name: "prefers-reduced-motion", value: process.argv.includes("--motion") ? "no-preference" : "reduce" }] });
  await page.send("Page.navigate", { url: `${site}?scene=${picture.scene}&theme=${picture.theme}&lang=${picture.language}` });
  for (let wait = 0; ; wait++) {
    if (await page.evaluate<boolean>(`document.readyState === "complete" && !!window.benchPage`).catch(() => false)) break;
    if (wait > 150) throw new Error(`The page did not start. ${messages.join("\n")}`);
    await new Promise(done => setTimeout(done, 100));
  }
  await page.evaluate("benchPage.start()");
  await page.evaluate(settled);
  for (const step of await page.evaluate<Array<{ click?: string; label?: string; values?: object; nth?: number; starts?: boolean; hover?: boolean; type?: string }>>("benchPage.steps()")) {
    const find = () => page.evaluate<{ x: number; y: number } | null>(`(() => {
      const step = ${JSON.stringify(step)}, wanted = step.label ?? benchPage.translate(step.click, Object.fromEntries(Object.entries(step.values ?? {}).map(([key, value]) => [key, String(value).startsWith("@") ? benchPage.translate(value.slice(1)) : value])));
      const hits = [...document.querySelectorAll("[aria-label], [role], button, input, a, div, span")].filter(e => e.getBoundingClientRect().width > 0
        && (e.getAttribute("aria-label") === wanted || (e.childElementCount === 0 && (step.starts ? e.textContent.trim().startsWith(wanted) : e.textContent.trim() === wanted))));
      const hit = hits[step.nth ?? 0]; if (!hit) return null;
      (${show})(hit); const r = hit.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    // Answers that arrive late move the page, and the graph moves by itself. Press only what stands still.
    let spot = await find();
    for (let still = 0, round = 0; still < 3 && round < 40; round++) {
      await new Promise(done => setTimeout(done, 150));
      const next = await find();
      still = spot && next && Math.hypot(next.x - spot.x, next.y - spot.y) < 1 ? still + 1 : 0;
      spot = next;
      if (!spot && round > 6) break;
    }
    if (!spot) { problems.push(`Nothing to click for ${step.label ?? step.click}`); continue; }
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...spot });
    if (!step.hover) for (const type of ["mousePressed", "mouseReleased"]) {
      await page.send("Input.dispatchMouseEvent", { type, ...spot, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1 });
      await new Promise(done => setTimeout(done, 60));
    }
    if (step.type) await page.send("Input.insertText", { text: step.type });
    await page.evaluate(settled);
  }
  if (!picture.window) for (let round = 0; round < 3; round++) {
    const more = await page.evaluate<number>(hidden);
    if (more < 1) break;
    height = Math.min(7000, height + Math.ceil(more));
    await size(height);
    await page.evaluate(settled);
  }
  problems.push(...await page.evaluate<string[]>("benchPage.problems()"), ...messages.filter(text => !/^Failed to load resource|useNativeDriver|findDOMNode/.test(text)));
  const { data } = await page.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
  // After the picture, because the test of the open layers touches the page.
  const faults = await page.evaluate<Fault[]>(readFileSync(join(here, "checks.js"), "utf8"));
  if (picture.sweep) faults.push(...await sweep(page, problems));
  return { png: Buffer.from(data, "base64"), result: { name: picture.name, picture, height, problems: [...new Set(problems)], faults } };
}

/** Opens the tip of every info button and icon button, one after the other, and tests that nothing covers it. */
async function sweep(page: Page, problems: string[]): Promise<Fault[]> {
  const checks = readFileSync(join(here, "checks.js"), "utf8"), found: Fault[] = [];
  await page.send("Emulation.setDeviceMetricsOverride", { width: await page.evaluate<number>("innerWidth"), height: 800, deviceScaleFactor: 1, mobile: false });
  await page.evaluate(settled);
  const list = `[...document.querySelectorAll("[role=button], button")].filter(e => e.getAttribute("aria-label") && !e.textContent.trim() && !e.disabled && e.getBoundingClientRect().width > 0)`;
  const count = await page.evaluate<number>(`${list}.length`);
  let opened = 0;
  for (let index = 0; index < count; index++) {
    const spot = await page.evaluate<{ x: number; y: number; label: string } | null>(`(() => { const e = ${list}[${index}]; if (!e) return null; (${show})(e);
      const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, label: e.getAttribute("aria-label") }; })()`);
    if (!spot) continue;
    // A picture that loads late can move the page under the pointer, so a closed tip gets another try.
    let shown = 0;
    for (let attempt = 0; attempt < 3 && !shown; attempt++) {
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
      // react-native-web reports the end of a scroll 100 ms later, and a scroll closes the tip.
      await new Promise(done => setTimeout(done, 250 * (attempt + 1)));
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: spot.x, y: spot.y });
      await new Promise(done => setTimeout(done, 200));
      shown = await page.evaluate<number>(`[...document.querySelectorAll("*")].filter(e => getComputedStyle(e).position === "absolute" && Number(getComputedStyle(e).zIndex) >= 30 && e.textContent.trim()).length`);
    }
    if (shown) opened++; else found.push({ kind: "no-tip", text: spot.label.slice(0, 70), x: spot.x, y: spot.y, width: 0, height: 0, detail: "the pointer is on it and no tip opens" });
    found.push(...(await page.evaluate<Fault[]>(checks)).filter(fault => fault.kind === "layer").map(fault => ({ ...fault, detail: `tip of "${spot.label.slice(0, 60)}": ${fault.detail}` })));
  }
  if (!opened) problems.push("The sweep opened no tip.");
  console.log(`       sweep: ${opened} of ${count} icon buttons opened a tip`);
  return found;
}

async function sheets(page: Page, results: Result[]) {
  const part = ({ picture }: Result) => `${picture.surface}-${picture.language === "en" ? picture.theme : "translated"}`;
  for (const surface of new Set(results.map(part))) {
    const group = results.filter(result => part(result) === surface);
    const cells = group.map(({ name, picture, height }) => {
      const scale = Math.min(300 / picture.width, 460 / height);
      return `<figure><img src="${pathToFileURL(join(out, `${name}.png`)).href}" width="${Math.round(picture.width * scale)}"><figcaption>${name}</figcaption></figure>`;
    });
    const file = join(out, `sheet-${surface}.html`);
    writeFileSync(file, `<!doctype html><meta charset="utf-8"><style>body{margin:12px;background:#777;font:11px sans-serif;color:#fff;display:flex;flex-wrap:wrap;gap:12px;align-items:flex-start}figure{margin:0}figcaption{margin-top:3px;max-width:300px}</style>${cells.join("")}`);
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
    await page.send("Page.navigate", { url: pathToFileURL(file).href });
    await page.evaluate(`new Promise(done => { const wait = () => document.readyState === "complete" && [...document.images].every(i => i.complete) ? done(1) : setTimeout(wait, 100); wait(); })`);
    const height = await page.evaluate<number>("document.documentElement.scrollHeight");
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1600, height, deviceScaleFactor: 1, mobile: false });
    const { data } = await page.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(out, `sheet-${surface}.png`), Buffer.from(data, "base64"));
    rmSync(file);
  }
}

const surfaces = option("surface")?.split(",");
const wanted = pictures.filter(picture => (!only || only.some(text => picture.name.includes(text))) && (!surfaces || surfaces.includes(picture.surface)));
if (!wanted.length) throw new Error("No picture has such a name.");
mkdirSync(out, { recursive: true });
process.env.FONTCONFIG_FILE = join(here, "fonts.conf");
const folder = mkdtempSync(join(tmpdir(), "ui-bench-site-"));
try {
  const version = await writeSite(folder);
  console.log(`Paseo ${version}, ${wanted.length} pictures → ${out}`);
  const { page, messages, close } = await openBrowser();
  if (option("sheets-from")) { // Only the sheets, from pictures that exist.
    const kept = option("sheets-from")!.split(",").flatMap(file => JSON.parse(readFileSync(file, "utf8")) as Result[]);
    try { await sheets(page, kept.filter(result => result.height)); } finally { await close(); }
  } else {
  const results: Result[] = [];
  try {
    await page.send("Emulation.setTimezoneOverride", { timezoneId: "Europe/Berlin" });
    await page.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => { const Real = Date, shift = Real.UTC(2026, 11, 15, 9, 30) - Real.now();
      globalThis.Date = class extends Real { constructor(...a) { a.length ? super(...a) : super(Real.now() + shift); } static now() { return Real.now() + shift; } }; })()` });
    for (const picture of wanted) {
      const { png, result } = await take(page, pathToFileURL(join(folder, "index.html")).href, messages, picture).catch((error: Error) => ({ png: undefined, result: { name: picture.name, picture, height: 0, problems: [error.message], faults: [] } }));
      if (png) writeFileSync(join(out, `${picture.name}.png`), png);
      results.push(result);
      const counts = [...new Set(result.faults.map(fault => fault.kind))].map(kind => `${kind} ${result.faults.filter(fault => fault.kind === kind).length}`).join(", ");
      console.log(`${result.problems.length ? "FAIL" : "ok  "} ${picture.name} ${counts}${result.problems.map(text => `\n       ${text}`).join("")}`);
    }
    if (option("theme")) writeFileSync(resolve(option("theme")!), await page.evaluate<string>(`JSON.stringify({ source: "Paseo ${version}, read from the installed web app",
      ...Object.fromEntries(["light", "dark"].map(name => { const host = __bench.require(__bench.ids.registered).REGISTERED_THEMES[name];
        return [name, { plugin: __bench.require(__bench.ids.pluginTheme).toPluginTheme(host), host }]; })) }, null, 2)`));
    if (process.argv.includes("--sheets")) await sheets(page, results.filter(result => result.height));
  } finally { await close(); }
  writeFileSync(join(out, "checks.json"), `[\n${results.map(result => JSON.stringify(result)).join(",\n")}\n]\n`);
  if (results.some(result => result.problems.length)) process.exitCode = 1;
  }
} finally { rmSync(folder, { recursive: true, force: true }); }
