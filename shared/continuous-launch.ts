/**
 * Antigravity cannot surface tool approval prompts in a Paseo conversation and does not receive
 * Paseo tools (including the Swarm tools) unless its provider shares them. A swarm member must keep
 * working without a person approving every call, so agy launches default to the provider's
 * "skip permissions" and "share Paseo tools" controls, or to its Full access mode when the provider
 * exposes modes instead of controls. Pure: no Node or React Native APIs.
 */
export const AGY_PROVIDERS = ["antigravity", "antigravity-cli"] as const;
export const isAgyProvider = (provider: string | undefined) =>
  !!provider && (AGY_PROVIDERS as readonly string[]).includes(provider.trim());
export const CONTINUOUS_FEATURE_DEFAULTS: Readonly<Record<string, string>> = { approvalPolicy: "skip", shareMcp: "on" };
export const CONTINUOUS_MODE = "full-access";

type Feature = { id: string; type: string; options?: readonly { id: string }[] };
type Mode = { id: string };
type Launch = { provider: string; modeId?: string; featureValues?: Record<string, unknown> };

function continuousValue(feature: Feature, value: string): unknown {
  if (feature.type === "toggle") return value === "on" || value === "skip";
  return feature.options?.some(option => option.id === value) ? value : undefined;
}

/** Fill only missing values; an explicit user choice always wins. */
export function withContinuousDefaults<L extends Launch>(launch: L, features: readonly Feature[] | undefined, modes?: readonly Mode[]): L {
  if (!isAgyProvider(launch.provider)) return launch;
  const featureValues: Record<string, unknown> = { ...launch.featureValues };
  for (const [id, value] of Object.entries(CONTINUOUS_FEATURE_DEFAULTS)) {
    if (Object.prototype.hasOwnProperty.call(featureValues, id)) continue;
    const feature = features?.find(entry => entry.id === id);
    const chosen = feature && continuousValue(feature, value);
    if (chosen !== undefined) featureValues[id] = chosen;
  }
  const next: L = { ...launch };
  if (Object.keys(featureValues).length) next.featureValues = featureValues;
  if (!next.modeId && modes?.some(mode => mode.id === CONTINUOUS_MODE)) next.modeId = CONTINUOUS_MODE;
  return next;
}

/** Controls that are offered but not set to the continuous value. Unknown catalogs report nothing. */
export function continuousLaunchGaps(launch: Launch, features: readonly Feature[] | undefined): string[] {
  if (!isAgyProvider(launch.provider) || !features) return [];
  return Object.entries(CONTINUOUS_FEATURE_DEFAULTS).flatMap(([id, value]) => {
    const feature = features.find(entry => entry.id === id);
    if (!feature) return [];
    const wanted = continuousValue(feature, value);
    return wanted !== undefined && launch.featureValues?.[id] !== wanted ? [id] : [];
  });
}
