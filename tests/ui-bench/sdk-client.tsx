// Stands in for "@getpaseo/plugin/client": data comes from the scene, texts from shared/messages.ts in the language of the picture.
import { useState } from "react";
import { en, ja, ko, zh } from "../../shared/messages";
import { bench } from "./state";

const languages: Record<string, unknown> = { en, ja, ko, zh };
function lookup(language: string, key: string): unknown {
  let value = languages[language];
  for (const part of key.split(".")) {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, part)) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}
export function translate(key: string, values: Record<string, unknown> = {}): string {
  const forms = typeof values.count === "number" ? [`${key}_${values.count === 1 ? "one" : "other"}`, `${key}_other`, key] : [key];
  const text = [bench.language, "en"].flatMap(language => forms.map(form => lookup(language, form))).find(value => typeof value === "string");
  if (typeof text !== "string") { bench.problems.push(`No text for ${key}`); return key; }
  return text.replace(/{{\s*(\w+)\s*}}/g, (whole, name: string) => Object.hasOwn(values, name) ? String(values[name]) : whole);
}

export const defineTranslations = (value: Record<string, unknown>) => ({ ...value, message: (key: string, values?: Record<string, unknown>) => translate(key, values) });
const translation = { t: translate, i18n: { get language() { return bench.language; } } };
export const useTranslation = () => translation;

type Rpc = { name: string; input: { parse(value: unknown): unknown }; output: { safeParse(value: unknown): { success: boolean; data?: unknown; error?: unknown } } };
/** Answers come from the scene and must fit the real contract, so that no picture shows data the server could not send. */
export async function callRpc(rpc: Rpc, input: unknown): Promise<unknown> {
  const answer = bench.rpc[rpc.name];
  if (!answer) {
    bench.problems.push(`The scene has no answer for ${rpc.name}`);
    throw new Error(`The scene has no answer for ${rpc.name}`);
  }
  const value = typeof answer === "function" ? await (answer as (input: unknown) => unknown)(input) : answer;
  const parsed = rpc.output.safeParse(value);
  if (!parsed.success) {
    bench.problems.push(`The made-up answer for ${rpc.name} does not fit the contract: ${String(parsed.error).slice(0, 600)}`);
    throw new Error(`Bad made-up answer for ${rpc.name}`);
  }
  return parsed.data;
}
const callers = new Map<Rpc, (input: unknown) => Promise<unknown>>();
export function useRpc(rpc: Rpc) {
  if (!callers.has(rpc)) callers.set(rpc, input => callRpc(rpc, input));
  return callers.get(rpc)!;
}
export const usePaseo = () => bench.paseo;
export const useComposers = () => [];
export const useSettings = () => ({
  status: "ready", values: bench.settings, revision: "1", saving: false, saveError: null,
  save: async () => true, reset: async () => true, reload: async () => {},
});
export function useTabState(tab: unknown, schema: { safeParse(value: unknown): { success: boolean; data?: unknown } } | undefined, initial: unknown) {
  const given = schema?.safeParse(bench.tabState);
  return useState(given?.success ? given.data : initial);
}
