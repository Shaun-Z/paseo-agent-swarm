import { useState } from "react";
import { View } from "react-native";
import { usePaseo, useSettings, useTranslation, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { ERROR_FAMILIES, knownFamily, providerErrorSettings, type ErrorFamily } from "../shared/member-outage";
import { providerCatalogEntries } from "../shared/provider-catalog";
import { messages } from "./i18n";
import { Line } from "./kernel/parts";
import { Notice } from "./kit/layout";
import { KitProvider, space } from "./kit/theme";

const names: Record<ErrorFamily, string> = { claude: "Claude", codex: "Codex", opencode: "OpenCode", agy: "agy", pi: "Pi" };

/** For every provider that the plugin does not know by its ID: whose errors it has. */
export function ProviderErrorsSettings({ theme, layout }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const paseo = usePaseo(), settings = useSettings(providerErrorSettings);
  const catalog = useQuery({ queryKey: ["provider-errors-catalog"], queryFn: () => paseo.providers.snapshot(), staleTime: 30_000 });
  const sameAs = settings.status === "ready" ? settings.values.sameAs : {};
  const found = new Map(providerCatalogEntries(catalog.data).filter(entry => !knownFamily(entry.provider)).map(entry => [entry.provider, entry.label]));
  // A provider that is gone for now keeps its choice, and the user can still remove it. A choice for one that the plugin knows by now has no effect.
  const providers = [...new Set([...found.keys(), ...Object.keys(sameAs).filter(provider => !knownFamily(provider))])].sort();
  /** The row of the last choice, so that a failed save is shown there. */
  const [chosen, setChosen] = useState<string>();
  const choose = (provider: string, family: ErrorFamily | "") => {
    if (settings.status !== "ready" && settings.status !== "invalid") return;
    setChosen(provider);
    const { [provider]: _old, ...rest } = sameAs;
    void settings.save({ sameAs: family ? { ...rest, [provider]: family } : rest }, settings.revision);
  };
  const failed = settings.status === "error" || catalog.isError;
  const loading = settings.status === "loading" || catalog.isPending;
  const saveError = settings.saveError ? t("providerErrors.saveFailed") : null;
  const problem = failed ? t("providerErrors.loadFailed") : settings.status === "invalid" ? t("providerErrors.invalid") : saveError && (!chosen || !providers.includes(chosen)) ? saveError : undefined;
  return <KitProvider colors={theme.colors} compact={layout.compact}><SettingsSection title={t("providerErrors.title")}>
    <View style={{ gap: space.md, paddingHorizontal: space.xs, paddingBottom: space.md }}>
      <Line tone="muted">{t("providerErrors.hint")}</Line>
      {problem && <Notice tone={settings.status === "invalid" && !failed ? "warning" : "danger"} text={problem} />}
    </View>
    {!failed && <SettingsCard>
      {loading ? <SettingsRow label={t("providerErrors.loading")} /> : providers.length ? providers.map(provider => {
        const label = found.get(provider);
        // The choice says “Errors like …” itself, so that a screen reader makes sense of the name and the choice alone.
        return <SettingsSelect key={provider} label={label && label !== provider ? `${label} (${provider})` : provider} error={provider === chosen ? saveError : null}
          hint={found.has(provider) ? undefined : t("providerErrors.missing")} value={sameAs[provider] ?? ""} disabled={settings.saving}
          options={[{ value: "", label: t("providerErrors.none") }, ...ERROR_FAMILIES.map(value => ({ value, label: t("providerErrors.like", { name: names[value] }) }))]}
          onValueChange={family => choose(provider, family)} />;
      }) : <SettingsRow label={t("providerErrors.empty")} />}
    </SettingsCard>}
  </SettingsSection></KitProvider>;
}
