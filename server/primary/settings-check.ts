import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { PrimarySettings, SettingProblem } from "../../shared/kernel-rpc";
import { canonicalBytes } from "../kernel-client/handshake";
import { checkKernelBinary } from "../shadow/kernel";
import { rejectCheckoutOverlap, validateHomes, type ShadowPaths } from "../shadow/paths";
import { missing, privateDirectory } from "../shadow/private-files";
import { processIdentity } from "./effect-release";
import { hostLocalStorage } from "./local-storage";
import { PrimaryUnavailable } from "./unavailable";

type Api = PluginHandlerContext["paseo"];

export async function supportedStorage(paths: readonly string[]) {
  if (process.platform !== "linux") return false;
  await processIdentity();
  return hostLocalStorage(paths);
}

export function absolutePath(path: string | undefined): path is string {
  return !!path && path.length <= 4096 && isAbsolute(path) && resolve(path) === path && !/[\u0000-\u001f\u007f-\u009f]/.test(path);
}

export async function readPrimaryToken(path: string, checkouts: readonly string[], checkStorage: typeof supportedStorage) {
  rejectCheckoutOverlap([path], checkouts);
  const parentPath = dirname(path);
  const parent = await open(parentPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const directory = await parent.stat();
    const descriptorPath = `/proc/self/fd/${parent.fd}`;
    if (directory.uid !== process.geteuid?.() || (directory.mode & 0o022) !== 0 ||
        await realpath(descriptorPath) !== parentPath ||
        !await checkStorage([descriptorPath]).catch(() => false)) throw new PrimaryUnavailable("kernel_configuration_invalid");
    const file = await open(join(descriptorPath, basename(path)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.uid !== process.geteuid?.() || (info.mode & 0o7777) !== 0o600 ||
          (info.size !== 43 && info.size !== 44) || await realpath(`/proc/self/fd/${file.fd}`) !== path) {
        throw new PrimaryUnavailable("kernel_configuration_invalid");
      }
      const buffer = Buffer.alloc(45);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      const token = buffer.subarray(0, bytesRead).toString("utf8").replace(/\n$/, "");
      if (!canonicalBytes(token)) throw new PrimaryUnavailable("kernel_configuration_invalid");
      return token;
    } finally { await file.close(); }
  } finally { await parent.close(); }
}

/** What the kernel home has to be, because of the Swarms that depend on it. Their records name it, and the settings may not. */
export type HomeInUse = { path: string; teams: string[] };

/** Every problem of the settings at once, by the same rules that apply at every use. No answer and no log line has a token. */
export async function checkSettings(values: PrimarySettings, paths: ShadowPaths, paseo: Api, checkStorage: typeof supportedStorage, inUse?: HomeInUse): Promise<SettingProblem[]> {
  const problems: SettingProblem[] = [];
  const add = (setting: SettingProblem["setting"], problem: SettingProblem["problem"]) => { problems.push({ setting, problem }); };
  const attempt = async (setting: SettingProblem["setting"], work: () => Promise<unknown>) => work().then(() => true, error => {
    add(setting, missing(error) ? "not_found" : "unusable");
    return false;
  });
  const path = (setting: "kernelHome" | "binaryPath" | "operatorTokenPath" | "driverTokenPath") => {
    const value = values[setting];
    if (absolutePath(value)) return value;
    add(setting, value ? "not_absolute" : "required");
  };
  const checkouts = await validateHomes(paths, paseo).catch(() => undefined);
  if (!checkouts) return [{ problem: "host_unchecked" }];
  const home = path("kernelHome");
  if (home && inUse && home !== inUse.path) add("kernelHome", "home_in_use");
  else if (home) await attempt("kernelHome", async () => {
    await privateDirectory(home);
    await validateHomes({ ...paths, kernel: home }, paseo);
    if (await realpath(home) !== home || !await checkStorage([home])) throw new Error();
  });
  const binary = path("binaryPath"), sha256 = values.binarySha256;
  const usable = binary && await attempt("binaryPath", () => checkKernelBinary(paths, paseo, { path: binary }));
  if (!sha256 || !/^[a-f0-9]{64}$/.test(sha256)) add("binarySha256", sha256 ? "sha_format" : "required");
  else if (usable) await checkKernelBinary(paths, paseo, { path: binary, sha256 }).catch(() => add("binarySha256", "sha_mismatch"));
  for (const setting of ["operatorTokenPath", "driverTokenPath"] as const) {
    const file = path(setting);
    if (file) await attempt(setting, () => readPrimaryToken(file, checkouts, checkStorage));
  }
  return problems;
}
