import { providerCatalogEntries, type ProviderCatalogSnapshot } from "../shared/provider-catalog";

export type CatalogStatus = "pending" | "error" | "success";
export type LaunchOption = { id: string; label: string };

export function launchCatalogChoices(snapshot: ProviderCatalogSnapshot | undefined, providerId: string, modelId: string, readyOnly = false) {
  const providers = providerCatalogEntries(snapshot).filter(entry => entry.enabled && (!readyOnly || entry.status === "ready"));
  const provider = providers.find(entry => entry.provider === providerId);
  const models = provider?.models?.filter(model => model.isSelectable !== false) ?? [];
  const model = models.find(model => model.id === modelId);
  const modes = provider?.modes?.map(({ id, label }) => ({ id, label: label ?? id })) ?? [];
  return { providers, provider, models, model, modes, thinkingOptions: model?.thinkingOptions ?? [] };
}

export function launchDropdown(options: readonly LaunchOption[], search: string, catalogStatus: CatalogStatus = "success") {
  const query = search.trim().toLowerCase();
  const choices = options.filter(option => `${option.label} ${option.id}`.toLowerCase().includes(query));
  const searchable = options.length > 8;
  if (choices.length) return { choices, searchable, status: "choices" } as const;
  if (options.length) return { choices, searchable, status: "noMatches" } as const;
  const status = catalogStatus === "pending" ? "loading" : catalogStatus === "error" ? "error" : "empty";
  return { choices, searchable, status } as const;
}
