import { execFile, spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { resolveExecutable } from "./e2e-harness";

const exec = promisify(execFile);
const script = resolveExecutable("/usr/bin/script");
const tty = resolveExecutable("/usr/bin/tty");
const stty = resolveExecutable("/usr/bin/stty");

export const operatorPtySkipReason = process.platform !== "linux" ? "requires Linux" :
  !script ? "requires util-linux script" : !tty || !stty ? "requires tty and stty" : undefined;

const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";

/** Talks to the real CLI TTY using synthetic secrets. Never print its transcript. */
export async function runKernelPty(binary: string, home: string, args: readonly string[],
  prompts: readonly string[], passphrase: string, stdoutFile?: string,
) {
  if (!script || !tty || !stty || operatorPtySkipReason) throw new Error(operatorPtySkipReason ?? "No PTY tool.");
  const cli = [binary, "--home", home, ...args].map(quote).join(" ");
  const redirect = stdoutFile ? ` > ${quote(stdoutFile)}` : "";
  const command = `umask 077; printf 'Kernel test terminal: '; ${quote(tty)} && exec ${cli}${redirect}`;
  const child = spawn(script, ["-q", "-e", "-E", "never", "-c", command, "/dev/null"], {
    cwd: home, env: { ...process.env, LC_ALL: "C", SHELL: "/bin/sh" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  let didClose = false;
  let spawnFailed = false;
  const closed = new Promise<number | null>(resolve => {
    child.once("error", () => { spawnFailed = true; });
    child.once("close", code => { didClose = true; resolve(code); });
  });
  child.stdin.on("error", () => { /* Close/exit below supplies the test error. */ });
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", chunk => { output = (output + chunk).slice(-16_384); });
  }
  const deadline = performance.now() + 20_000;
  const exited = () => didClose || spawnFailed;
  const timer = setTimeout(() => child.kill("SIGTERM"), 20_000);
  const killTimer = setTimeout(() => child.kill("SIGKILL"), 22_000);
  try {
    let terminal: string | undefined;
    for (const prompt of prompts) {
      let entered = false;
      while (!exited() && performance.now() < deadline) {
        terminal ??= /Kernel test terminal: (\/dev\/pts\/\d+)\r?\n/.exec(output)?.[1];
        const promptAt = output.indexOf(prompt);
        if (terminal && promptAt !== -1) {
          // The CLI prints the prompt before setting raw mode with TCSAFLUSH.
          // Waiting for its mode avoids dropping an early answer.
          const mode = await exec(stty, ["-F", terminal, "-a"], {
            env: { ...process.env, LC_ALL: "C" }, timeout: 1000, maxBuffer: 8192,
          }).then(result => result.stdout.split(/[\s;]+/), (): string[] => []);
          if (!exited() && ["-echo", "-icanon", "-isig"].every(flag => mode.includes(flag))) {
            output = output.slice(promptAt + prompt.length);
            child.stdin.write(passphrase + "\n");
            entered = true;
            break;
          }
        }
        await delay(15);
      }
      if (!entered) throw new Error(output.includes("no_terminal:") ?
        "The kernel CLI could not open its controlling terminal." : "The kernel CLI did not reach a secret prompt.");
    }
    const exitCode = await closed;
    if (spawnFailed || exitCode !== 0) throw new Error("The kernel Operator CLI rejected the fixture operation.");
  } finally {
    if (!didClose) child.kill("SIGTERM");
    await closed;
    clearTimeout(timer);
    clearTimeout(killTimer);
    output = "";
  }
}
