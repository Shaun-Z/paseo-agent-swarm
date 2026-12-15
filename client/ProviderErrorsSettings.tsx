import { usePaseo, useSettings, useTranslation, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { ERROR_FAMILIES, knownFamily, providerErrorSettings, type ErrorFamily } from "../shared/member-outage";
import { providerCatalogEntries } from "../shared/provider-catalog";
import { messages } from "./i18n";

const names: Record<ErrorFamily, string> = { claude: "Claude", codex: "Codex", opencode: "OpenCode", agy: "agy", pi: "Pi" };

/** For every provider that the plugin does not know by its ID: whose errors it has. */
export function ProviderErrorsSettings(_props: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const paseo = usePaseo(), settings = useSettings(providerErrorSettings);
  const catalog = useQuery({ queryKey: ["provider-errors-catalog"], queryFn: () => paseo.providers.snapshot(), staleTime: 30_000 });
  const sameAs = settings.status === "ready" ? settings.values.sameAs : {};
  const found = new Map(providerCatalogEntries(catalog.data).filter(entry => !knownFamily(entry.provider)).map(entry => [entry.provider, entry.label]));
  // A provider that is gone for now keeps its choice, and the user can still remove it. A choice for one that the plugin knows by now has no effect.
  const providers = [...new Set([...found.keys(), ...Object.keys(sameAs).filter(provider => !knownFamily(provider))])].sort();
  const choose = (provider: string, family: ErrorFamily | "") => {
    if (settings.status !== "ready" && settings.status !== "invalid") return;
    const { [provider]: _old, ...rest } = sameAs;
    void settings.save({ sameAs: family ? { ...rest, [provider]: family } : rest }, settings.revision);
  };
  const failed = settings.status === "error" || catalog.isError;
  const loading = settings.status === "loading" || catalog.isPending;
  return <SettingsSection title={t("providerErrors.title")}>
    <SettingsCard>
      <SettingsRow label={t("providerErrors.title")} hint={t("providerErrors.hint")}
        error={failed ? t("providerErrors.loadFailed") : settings.status === "invalid" ? t("providerErrors.invalid") : settings.saveError ? t("providerErrors.saveFailed") : null} />
      {!failed && (loading ? <SettingsRow label={t("providerErrors.loading")} /> : providers.length ? providers.map(provider => {
        const label = found.get(provider);
        return <SettingsSelect key={provider} label={t("providerErrors.row", { provider: label && label !== provider ? `${label} (${provider})` : provider })}
          hint={found.has(provider) ? undefined : t("providerErrors.missing")} value={sameAs[provider] ?? ""} disabled={settings.saving}
          options={[{ value: "", label: t("providerErrors.none") }, ...ERROR_FAMILIES.map(value => ({ value, label: names[value] }))]}
          onValueChange={family => choose(provider, family)} />;
      }) : <SettingsRow label={t("providerErrors.empty")} />)}
    </SettingsCard>
  </SettingsSection>;
}
