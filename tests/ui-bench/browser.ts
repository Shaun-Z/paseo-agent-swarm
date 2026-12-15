// Drives one headless Chromium over a pipe. No port is opened.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";

export type Page = {
  send<T = Record<string, unknown>>(method: string, params?: object): Promise<T>;
  evaluate<T>(expression: string): Promise<T>;
};
export async function openBrowser(): Promise<{ page: Page; messages: string[]; close(): Promise<void> }> {
  const profile = mkdtempSync(join(tmpdir(), "ui-bench-"));
  const child = spawn(process.env.CHROMIUM ?? "chromium", [
    "--headless=new", "--remote-debugging-pipe", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu",
    "--disable-extensions", "--disable-background-networking", "--disable-component-update", "--disable-sync", "--hide-scrollbars",
    "--force-color-profile=srgb", "--allow-file-access-from-files", "--renderer-process-limit=1", "--host-resolver-rules=MAP * ~NOTFOUND", "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  let errors = "";
  child.stderr!.on("data", chunk => { errors = (errors + String(chunk)).slice(-4000); });
  const [input, output] = [child.stdio[3] as Writable, child.stdio[4] as Readable];
  const waiting = new Map<number, { done(value: never): void; fail(error: Error): void }>();
  const messages: string[] = [];
  let next = 0, buffer = Buffer.alloc(0);
  const failAll = (error: Error) => { for (const entry of waiting.values()) entry.fail(error); waiting.clear(); };
  const closed = new Promise<void>(done => child.once("close", () => { failAll(new Error(`Chromium ended. ${errors}`)); done(); }));
  child.once("error", error => failAll(error));
  input.on("error", () => {});
  output.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (let end = buffer.indexOf(0); end >= 0; end = buffer.indexOf(0)) {
      const message = JSON.parse(buffer.subarray(0, end).toString("utf8")) as { id?: number; result?: never; error?: { message: string }; method?: string; params?: Record<string, never> };
      buffer = buffer.subarray(end + 1);
      if (message.id !== undefined) {
        const entry = waiting.get(message.id);
        waiting.delete(message.id);
        if (message.error) entry?.fail(new Error(message.error.message)); else entry?.done(message.result!);
      } else if (message.method === "Runtime.exceptionThrown") {
        const details = message.params!.exceptionDetails as { text: string; exception?: { description?: string } };
        messages.push(`${details.text} ${details.exception?.description ?? ""}`.slice(0, 600));
      } else if (message.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(message.params!.type)) {
        messages.push((message.params!.args as Array<{ value?: unknown; description?: string }>).map(arg => String(arg.value ?? arg.description)).join(" ").slice(0, 600));
      }
    }
  });
  const call = <T>(method: string, params: object, sessionId?: string) => new Promise<T>((done, fail) => {
    const id = ++next;
    const timer = setTimeout(() => { waiting.delete(id); fail(new Error(`${method} took more than 60 s`)); }, 60_000);
    waiting.set(id, { done: value => { clearTimeout(timer); done(value); }, fail: error => { clearTimeout(timer); fail(error); } });
    input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
  });
  const { targetId } = await call<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await call<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  const page: Page = {
    send: (method, params = {}) => call(method, params, sessionId),
    async evaluate<T>(expression: string) {
      const answer = await call<{ result: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(
        "Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text);
      return answer.result.value;
    },
  };
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  return {
    page, messages,
    async close() {
      const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
      await call("Browser.close", {}).catch(() => {});
      await closed;
      clearTimeout(kill);
      rmSync(profile, { recursive: true, force: true });
    },
  };
}
