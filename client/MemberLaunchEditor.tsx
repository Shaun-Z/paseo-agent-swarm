import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { usePaseo, useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { changeLaunchProvider, type Member } from "../shared/research-team";
import { continuousLaunchGaps, CONTINUOUS_FEATURE_DEFAULTS, isAgyProvider, withContinuousDefaults } from "../shared/continuous-launch";
import { messages } from "./i18n";
import { launchCatalogChoices, launchDropdown, type CatalogStatus, type LaunchOption } from "./launch-dropdown";
import { TeamAction } from "./TeamControls";
import { InfoTip } from "./InfoTip";
import { useDismissInfoTipOnScroll } from "./InfoTipHost";

type Colors = PluginWorkspacePanelProps["theme"]["colors"];
type Launch = Member["launchSnapshot"];

/** Typed values remain editable even when discovery is unavailable or a saved value is absent from the catalog. */
function LaunchField({ label, value, options, onChange, colors: c, optional, selectionOnly, catalogStatus, retryCatalog, description }: {
  label: string; value: string; options: readonly LaunchOption[]; onChange(value: string): void; colors: Colors;
  optional?: boolean; selectionOnly?: boolean; catalogStatus?: CatalogStatus; retryCatalog?(): void; description?: string;
}) {
  const dismissTipOnScroll = useDismissInfoTipOnScroll();
  const { t } = useTranslation(messages);
  const [open, setOpen] = useState(false), [search, setSearch] = useState("");
  const { choices, status, searchable } = launchDropdown(options, search, catalogStatus);
  const placeholder = optional ? t("research.ui.providerDefault") : label;
  const hint = status === "loading" ? t("loading")
    : status === "error" ? t("research.launch.choicesError")
    : status === "noMatches" ? t("research.launch.noMatchingChoices")
    : status === "empty" && !optional ? t(selectionOnly ? "research.launch.noCatalogChoices" : "research.launch.noChoices") : null;
  const choose = (id: string) => { onChange(id); setOpen(false); setSearch(""); };
  return <View style={{ flexGrow: 1, flexBasis: 220, minWidth: 0, gap: 6 }}>
    <View style={{ flexDirection: "row", gap: 4, alignItems: "center" }}>
      <Text style={{ color: c.foregroundMuted, fontSize: 12, flexShrink: 1 }}>{label}</Text>
      {!!description && <InfoTip label={label} text={description} colors={c} />}
    </View>
    <View style={{ flexDirection: "row", alignItems: "center", borderWidth: 1, borderColor: c.border, borderRadius: 9, backgroundColor: c.surface0 }}>
      {selectionOnly ? <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ expanded: open }} onPress={() => setOpen(value => !value)} style={{ flex: 1, padding: 10 }}><Text style={{ color: value ? c.foreground : c.foregroundMuted, fontSize: 13 }}>{options.find(option => option.id === value)?.label ?? (value || placeholder)}</Text></Pressable>
        : <TextInput accessibilityLabel={label} value={value} onChangeText={onChange} placeholder={placeholder} placeholderTextColor={c.foregroundMuted} autoCapitalize="none" autoCorrect={false} style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: 13, padding: 10 }} />}
      <TeamAction label={label} icon={open ? "ChevronUp" : "ChevronDown"} iconOnly selected={open} colors={c} onPress={() => { setOpen(value => !value); setSearch(""); }} />
    </View>
    {open && <View style={{ borderWidth: 1, borderColor: c.border, borderRadius: 9, padding: 5, gap: 4, backgroundColor: c.surface0 }}>
      {searchable && <TextInput accessibilityLabel={t("role.searchPlaceholder")} placeholder={t("role.searchPlaceholder")} placeholderTextColor={c.foregroundMuted} value={search} onChangeText={setSearch} autoCapitalize="none" autoCorrect={false} style={{ padding: 8, color: c.foreground, fontSize: 12 }} />}
      {hint && <View style={{ flexDirection: "row", alignItems: "center", gap: 6, padding: 8 }}>
        <Text accessibilityLiveRegion="polite" style={{ flex: 1, color: status === "error" ? c.statusDanger : c.foregroundMuted, fontSize: 12 }}>{hint}</Text>
        {status === "error" && retryCatalog && <TeamAction label={t("research.picker.refresh")} icon="RotateCw" iconOnly colors={c} onPress={retryCatalog} />}
      </View>}
      {(optional || choices.length > 0) && <ScrollView onScroll={dismissTipOnScroll} nestedScrollEnabled style={{ maxHeight: 180 }} keyboardShouldPersistTaps="handled">
        {optional && <Pressable accessibilityRole="button" onPress={() => choose("")} style={{ padding: 9 }}><Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("research.ui.providerDefault")}</Text></Pressable>}
        {choices.map(option => <Pressable key={option.id} accessibilityRole="button" accessibilityState={{ selected: value === option.id }} onPress={() => choose(option.id)} style={{ padding: 9, borderRadius: 6, backgroundColor: value === option.id ? c.surface2 : "transparent", flexDirection: "row", gap: 8, alignItems: "center" }}><Text style={{ color: c.foreground, fontSize: 12, flex: 1 }}>{option.label}</Text>{value === option.id && <Icon name="Check" size={14} color={c.accent} />}</Pressable>)}
      </ScrollView>}
    </View>}
  </View>;
}

export function MemberLaunchEditor({ value, onChange, cwd, colors: c, catalogOnly = false, description }: {
  value: Launch; onChange(value: Launch): void; cwd: string; colors: Colors; catalogOnly?: boolean; description?: string;
}) {
  const { t } = useTranslation(messages), paseo = usePaseo(), cache = useQueryClient();
  const [showFeatures, setShowFeatures] = useState(false);
  const catalog = useQuery({ queryKey: ["research-launch-providers", cwd], queryFn: () => paseo.providers.snapshot({ cwd }), staleTime: 30_000 });
  useEffect(() => paseo.providers.subscribe(() => { void cache.invalidateQueries({ queryKey: ["research-launch-providers", cwd] }); }), [paseo, cache, cwd]);
  const { providers, provider, models, model, modes, thinkingOptions } = launchCatalogChoices(catalog.data, value.provider, value.model, catalogOnly);
  const catalogField = { catalogStatus: catalog.status, retryCatalog: () => { void catalog.refetch(); } };
  // Discovery supplies choices only. Never copy defaults or resolved feature values into the draft.
  const features = useQuery({ queryKey: ["research-launch-features", cwd, value],
    queryFn: () => paseo.providers.listFeatures({ ...value, provider: `${value.provider}/${value.model}`, cwd }),
    enabled: showFeatures && !!provider && !!model, retry: false, staleTime: 30_000 });
  const featureError = features.error ?? features.data?.error;
  // Exception to the rule above: agy members cannot run unattended without these controls, so a newly
  // chosen agy route starts with them on. Existing values, including explicit opt-outs, are kept.
  const agy = isAgyProvider(value.provider) && !!value.model.trim();
  const continuous = useQuery({ queryKey: ["research-launch-continuous", cwd, value.provider, value.model, value.modeId ?? "", value.thinkingOptionId ?? ""],
    queryFn: () => paseo.providers.listFeatures({ provider: `${value.provider}/${value.model}`, modeId: value.modeId, thinkingOptionId: value.thinkingOptionId, cwd }),
    enabled: agy && !!provider && !!model, retry: false, staleTime: 30_000 });
  const fillFor = useRef<string | null>(null), latest = useRef(value);
  latest.current = value;
  const routeKey = (launch: Launch) => `${launch.provider.trim()}/${launch.model.trim()}`;
  useEffect(() => {
    if (!agy || !continuous.data || continuous.data.error || fillFor.current !== routeKey(latest.current)) return;
    fillFor.current = null;
    const next = withContinuousDefaults(latest.current, continuous.data.features, modes);
    if (JSON.stringify(next) !== JSON.stringify(latest.current)) onChange(next);
  }, [agy, continuous.data]);
  const changeRoute = (next: Launch) => {
    if (isAgyProvider(next.provider) && next.model.trim() && routeKey(next) !== routeKey(value)) fillFor.current = routeKey(next);
    onChange(next);
  };
  const gaps = agy && !continuous.data?.error ? continuousLaunchGaps(value, continuous.data?.features) : [];
  const setField = (key: "model" | "modeId" | "thinkingOptionId", text: string) => {
    const next = { ...value, [key]: text };
    if (!text && (key === "modeId" || key === "thinkingOptionId")) delete next[key];
    if (key === "model") changeRoute(next); else onChange(next);
  };
  const setFeature = (id: string, selected: unknown) => {
    const featureValues = { ...value.featureValues };
    if (selected === undefined) delete featureValues[id]; else featureValues[id] = selected;
    const next: Launch = { ...value, featureValues };
    if (!Object.keys(featureValues).length) delete next.featureValues;
    onChange(next);
  };
  return <View style={{ gap: 12 }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
      <LaunchField label={t("role.provider")} description={description} value={value.provider} options={providers.map(entry => ({ id: entry.provider, label: entry.label ?? entry.provider }))} selectionOnly={catalogOnly} onChange={text => changeRoute(catalogOnly && text !== value.provider ? { provider: text, model: "" } : changeLaunchProvider(value, text))} colors={c} {...catalogField} />
      <LaunchField label={t("role.model")} value={value.model} options={models} selectionOnly={catalogOnly} onChange={text => {
        if (catalogOnly && text !== value.model) changeRoute({ provider: value.provider, model: text, modeId: value.modeId });
        else setField("model", text);
      }} colors={c} {...catalogField} />
    </View>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
      <LaunchField label={t("research.launch.mode")} value={value.modeId ?? ""} options={modes} optional selectionOnly={catalogOnly} onChange={text => setField("modeId", text)} colors={c} />
      <LaunchField label={t("research.ui.thinkingLevel")} value={value.thinkingOptionId ?? ""} options={thinkingOptions} optional selectionOnly={catalogOnly} onChange={text => setField("thinkingOptionId", text)} colors={c} />
    </View>
    {gaps.length > 0 && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
      <Text style={{ color: c.statusWarning, fontSize: 12, flexGrow: 1, flexBasis: 220 }}>{t("research.launch.agyContinuousWarning")}</Text>
      <TeamAction label={t("research.launch.agyContinuousEnable")} icon="Zap" colors={c} onPress={() => {
        const featureValues = Object.fromEntries(Object.entries(value.featureValues ?? {}).filter(([id]) => !gaps.includes(id) || !(id in CONTINUOUS_FEATURE_DEFAULTS)));
        const cleared: Launch = { ...value, featureValues };
        if (!Object.keys(featureValues).length) delete cleared.featureValues;
        onChange(withContinuousDefaults(cleared, continuous.data?.features, modes));
      }} />
    </View>}
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: showFeatures }} onPress={() => setShowFeatures(value => !value)} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}><Icon name={showFeatures ? "ChevronUp" : "ChevronDown"} size={14} color={c.foregroundMuted} /><Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("research.launch.features")}</Text></Pressable>
    {showFeatures && <View style={{ gap: 10 }}>
      {features.isFetching && <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("loading")}</Text>}
      {!!featureError && <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}><Text style={{ color: c.statusDanger, fontSize: 12, flex: 1 }}>{String(featureError)}</Text><TeamAction label={t("research.picker.refresh")} icon="RotateCw" iconOnly colors={c} onPress={() => { void features.refetch(); }} disabled={!provider || !model || features.isFetching} /></View>}
      {!!featureError && value.featureValues && <TeamAction label={t("research.launch.clearFeatures")} icon="Eraser" colors={c} onPress={() => {
        const next = { ...value };
        delete next.featureValues;
        onChange(next);
      }} />}
      {features.data?.features?.map(feature => <View key={feature.id} style={{ flexDirection: "row" }}>
        <LaunchField label={feature.label} value={value.featureValues?.[feature.id] == null ? "" : String(value.featureValues[feature.id])} optional selectionOnly
          options={feature.type === "toggle" ? [{ id: "true", label: t("research.launch.on") }, { id: "false", label: t("research.launch.off") }] : feature.options}
          onChange={selected => setFeature(feature.id, selected === "" ? undefined : feature.type === "toggle" ? selected === "true" : selected)} colors={c} />
      </View>)}
      {value.featureValues && <Text selectable style={{ color: c.foregroundMuted, fontSize: 11 }}>{JSON.stringify(value.featureValues, null, 2)}</Text>}
    </View>}
  </View>;
}
