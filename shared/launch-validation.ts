import { generatedRequestMode } from "./generated-profiles";
import { providerCatalogEntries, type ProviderCatalogSnapshot } from "./provider-catalog";
import type { Member } from "./research-team";
import { providerReadinessError } from "./validate";

type Launch = Member["launchSnapshot"];
type Issue = { path: string; message: string };
export function launchIssues(launch: Launch, snapshot: ProviderCatalogSnapshot | undefined, path: string, generatedRequest = false): Issue[] {
  const provider = providerCatalogEntries(snapshot).find(entry => entry.provider === launch.provider);
  const error = providerReadinessError(provider);
  if (error) return [{ path: `${path}.provider`, message: `Provider ${error}` }];
  const model = provider?.models?.find(model => model.id === launch.model && model.isSelectable !== false);
  const issues: Issue[] = [];
  if (!model) issues.push({ path: `${path}.model`, message: "Model is unavailable or not selectable" });
  const requiredMode = generatedRequest ? generatedRequestMode(launch.provider) : undefined;
  const modes = (provider?.modes ?? []).map(entry => entry.id).filter(id => !requiredMode || id === requiredMode).sort();
  if (launch.modeId && !modes.includes(launch.modeId)) issues.push({ path: `${path}.modeId`,
    message: `Mode is not available for ${requiredMode ? "generated members on " : ""}${launch.provider}${model ? `/${model.id}` : ""}. ${modes.length ? `Accepted modeId: ${modes.join(", ")}.` : "Omit modeId."}` });
  const thinking = model?.thinkingOptions?.map(entry => entry.id).sort() ?? [];
  if (launch.thinkingOptionId && model && !thinking.includes(launch.thinkingOptionId)) issues.push({ path: `${path}.thinkingOptionId`,
    message: `Thinking option is not available for ${launch.provider}/${model.id}. ${thinking.length ? `Accepted thinkingOptionId: ${thinking.join(", ")}.` : "Omit thinkingOptionId."}` });
  return issues;
}
