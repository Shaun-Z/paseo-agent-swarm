type Choice = { id: string; label: string };
type Mode = { id: string; label?: string };
type Model = Choice & { isSelectable?: boolean; thinkingOptions?: readonly Choice[]; defaultThinkingOptionId?: string };
type Provider = {
  provider: string;
  enabled: boolean;
  status?: string;
  error?: string;
  label?: string;
  iconSvg?: string;
  modes?: readonly Mode[];
  models?: readonly Model[];
};
type CompactModel = Model & { thinkingSet?: number };
type CompactProvider = Omit<Provider, "models"> & { models?: readonly CompactModel[] };
type ThinkingSet = { options: readonly Choice[]; defaultOptionId?: string };

export type ProviderCatalogSnapshot = {
  entries?: readonly Provider[];
  compactSnapshot?: {
    entries: readonly CompactProvider[];
    thinkingSets: readonly ThinkingSet[];
  };
};

function isChoice(choice: Choice): boolean {
  return !!choice && typeof choice.id === "string" && typeof choice.label === "string";
}

function isMode(mode: Mode): boolean {
  return !!mode && typeof mode.id === "string" && (mode.label === undefined || typeof mode.label === "string");
}

function normalizeModel({ thinkingSet, ...model }: CompactModel, sets: readonly ThinkingSet[]): Model {
  const set = typeof thinkingSet === "number" && Number.isInteger(thinkingSet) ? sets[thinkingSet] : undefined;
  const options = Array.isArray(set?.options) ? set.options : model.thinkingOptions;
  const defaultOptionId = typeof set?.defaultOptionId === "string" ? set.defaultOptionId : model.defaultThinkingOptionId;
  return {
    ...model,
    thinkingOptions: Array.isArray(options) ? options.filter(isChoice) : undefined,
    defaultThinkingOptionId: typeof defaultOptionId === "string" ? defaultOptionId : undefined,
  };
}

/** Use expanded entries when available, otherwise resolve the compact wire payload. */
export function providerCatalogEntries(snapshot: ProviderCatalogSnapshot | undefined): readonly (Provider & { status: string })[] {
  const expanded = snapshot?.entries;
  if (expanded !== undefined && !Array.isArray(expanded)) return [];
  const compact = expanded?.length ? undefined : snapshot?.compactSnapshot;
  const entries: readonly CompactProvider[] | undefined = compact?.entries ?? expanded;
  const sets: readonly ThinkingSet[] = Array.isArray(compact?.thinkingSets) ? compact.thinkingSets : [];
  if (!Array.isArray(entries)) return [];
  return entries
    .filter(entry => entry && typeof entry.provider === "string" && typeof entry.enabled === "boolean")
    .map((entry: CompactProvider) => ({
      ...entry,
      status: typeof entry.status === "string" ? entry.status : "unknown",
      error: typeof entry.error === "string" ? entry.error : undefined,
      label: typeof entry.label === "string" ? entry.label : undefined,
      iconSvg: typeof entry.iconSvg === "string" ? entry.iconSvg : undefined,
      modes: Array.isArray(entry.modes) ? entry.modes.filter(isMode) : undefined,
      models: Array.isArray(entry.models) ? entry.models.filter(isChoice).map(model => normalizeModel(model, sets)) : undefined,
    }));
}
