import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { ResearchTeam } from "../shared/research-team";
import { launchIssues } from "../shared/launch-validation";
import type { launchCatalog } from "./launch-catalog";

export async function validateSelectedLaunch(root: string, paseo: PluginHandlerContext["paseo"],
  catalog: Awaited<ReturnType<typeof launchCatalog>>, memberId: string, settings: ResearchTeam["members"][number]["launchSnapshot"],
  generatedRequest = false) {
  const issues = launchIssues(settings, catalog, memberId, generatedRequest);
  if (issues.length) {
    const details = issues.map(issue => `${issue.path}: ${issue.message}`).join(" ");
    throw new Error(`Choose available launch settings for member ${memberId}. ${details}`);
  }
  const { featureValues, provider, model } = settings;
  if (!featureValues || !Object.keys(featureValues).length) return;
  const controls = await paseo.providers.listFeatures({ ...settings, provider: `${provider}/${model}`, cwd: root });
  const invalid = Object.entries(featureValues).some(([id, value]) => {
    const feature = controls.features?.find(entry => entry.id === id);
    return !feature || (feature.type === "toggle" ? typeof value !== "boolean" : !feature.options.some(option => option.id === value));
  });
  if (controls.error || invalid) throw new Error(`Choose available provider features for member ${memberId}.`);
}

