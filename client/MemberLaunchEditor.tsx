import { usePaseo, useTranslation } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { changeLaunchProvider, type Member } from "../shared/research-team";
import { continuousLaunchGaps, CONTINUOUS_FEATURE_DEFAULTS, isAgyProvider, withContinuousDefaults } from "../shared/continuous-launch";
import { messages } from "./i18n";
import { Button } from "./kit/controls";
import { Card, Notice } from "./kit/layout";
import type { MenuEntry } from "./kit/Menu";
import { CardText, ExpandRow, MenuRow } from "./kit/rows";
import { space, type, useKit } from "./kit/theme";
import { launchCatalogChoices, launchDropdown, type CatalogStatus, type LaunchOption } from "./launch-dropdown";

type Launch = Member["launchSnapshot"];

/** One launch setting. A typed value stays possible when discovery is unavailable or the catalog does not know it. */
function LaunchRow({ label, value, options, onChange, optional, selectionOnly, catalogStatus = "success", retryCatalog }: {
  label: string; value: string; options: readonly LaunchOption[]; onChange(value: string): void;
  optional?: boolean; selectionOnly?: boolean; catalogStatus?: CatalogStatus; retryCatalog?(): void;
}) {
  const { t } = useTranslation(messages);
  const known = options.find(option => option.id === value), status = options.length ? "choices" : launchDropdown(options, "", catalogStatus).status;
  const note = status === "loading" ? t("loading") : status === "error" ? t("research.launch.choicesError")
    : status === "empty" && !optional ? t(selectionOnly ? "research.launch.noCatalogChoices" : "research.launch.noChoices") : undefined;
  const entries: MenuEntry[] = [
    ...(optional ? [{ id: "", label: t("research.ui.providerDefault"), checked: !value, onPress: () => onChange("") }] : []),
    ...(value && !known ? [{ id: value, label: value, checked: true, ...(status === "choices" && { detail: t("research.launch.notInList") }), onPress: () => {} }] : []),
    ...options.map(option => ({ id: option.id, label: option.label, checked: option.id === value, ...(option.label !== option.id && { detail: option.id }), onPress: () => onChange(option.id) })),
  ];
  return <MenuRow label={label} value={known?.label ?? value} placeholder={t(optional ? "research.ui.providerDefault" : "research.launch.choose")} entries={entries} extra={{
    ...(!selectionOnly && { field: t("kit.searchOrType"), use: onChange }),
    ...(note && { note: { text: note, danger: status === "error", ...(status === "error" && retryCatalog && { action: { label: t("research.picker.refresh"), onPress: retryCatalog } }) } }),
  }} />;
}

/** The launch settings as rows of one card. `before` and `after` are more rows of the same card. */
export function MemberLaunchEditor({ value, onChange, cwd, catalogOnly = false, before, after }: {
  value: Launch; onChange(value: Launch): void; cwd: string; catalogOnly?: boolean; before?: ReactNode; after?: ReactNode;
}) {
  const { colors } = useKit();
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
  const featureRows = features.data?.features ?? [], changed = Object.keys(value.featureValues ?? {}).length;
  return <Card rows>
    {before}
    <LaunchRow label={t("role.provider")} value={value.provider} options={providers.map(entry => ({ id: entry.provider, label: entry.label ?? entry.provider }))} selectionOnly={catalogOnly} onChange={text => changeRoute(catalogOnly && text !== value.provider ? { provider: text, model: "" } : changeLaunchProvider(value, text))} {...catalogField} />
    <LaunchRow label={t("role.model")} value={value.model} options={models} selectionOnly={catalogOnly} onChange={text => {
      if (catalogOnly && text !== value.model) changeRoute({ provider: value.provider, model: text, modeId: value.modeId });
      else setField("model", text);
    }} {...catalogField} />
    <LaunchRow label={t("research.launch.mode")} value={value.modeId ?? ""} options={modes} optional selectionOnly={catalogOnly} onChange={text => setField("modeId", text)} {...catalogField} />
    <LaunchRow label={t("research.ui.thinkingLevel")} value={value.thinkingOptionId ?? ""} options={thinkingOptions} optional selectionOnly={catalogOnly} onChange={text => setField("thinkingOptionId", text)} {...catalogField} />
    {gaps.length > 0 && <CardText><Notice inCard tone="warning" text={t("research.launch.agyContinuousWarning")} action={<Button label={t("research.launch.agyContinuousEnable")} icon="Zap" onPress={() => {
      const featureValues = Object.fromEntries(Object.entries(value.featureValues ?? {}).filter(([id]) => !gaps.includes(id) || !(id in CONTINUOUS_FEATURE_DEFAULTS)));
      const cleared: Launch = { ...value, featureValues };
      if (!Object.keys(featureValues).length) delete cleared.featureValues;
      onChange(withContinuousDefaults(cleared, continuous.data?.features, modes));
    }} />} /></CardText>}
    <ExpandRow label={t("research.launch.features")} value={changed ? t("research.launch.featuresSet", { count: changed }) : undefined} open={showFeatures} onPress={() => setShowFeatures(value => !value)}>
      {featureRows.map(feature => <View key={feature.id} style={{ paddingLeft: space.lg }}>
        <LaunchRow label={feature.label} value={value.featureValues?.[feature.id] == null ? "" : String(value.featureValues[feature.id])} optional selectionOnly
          options={feature.type === "toggle" ? [{ id: "true", label: t("research.launch.on") }, { id: "false", label: t("research.launch.off") }] : feature.options}
          onChange={selected => setFeature(feature.id, selected === "" ? undefined : feature.type === "toggle" ? selected === "true" : selected)} />
      </View>)}
      {(features.isFetching || !!featureError || !!value.featureValues || !featureRows.length) && <CardText>
        {features.isFetching ? <Text style={{ ...type.small, color: colors.muted }}>{t("loading")}</Text>
          : !featureError && !featureRows.length && <Text style={{ ...type.small, color: colors.muted }}>{t("research.launch.noFeatures")}</Text>}
        {!!featureError && <Notice inCard tone="danger" text={String(featureError)} action={<View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
          <Button label={t("research.picker.refresh")} icon="RotateCw" onPress={() => { void features.refetch(); }} disabled={!provider || !model || features.isFetching} />
          {value.featureValues && <Button label={t("research.launch.clearFeatures")} icon="Eraser" onPress={() => {
            const next = { ...value };
            delete next.featureValues;
            onChange(next);
          }} />}
        </View>} />}
        {value.featureValues && <Text selectable style={{ ...type.small, color: colors.muted }}>{JSON.stringify(value.featureValues, null, 2)}</Text>}
      </CardText>}
    </ExpandRow>
    {after}
  </Card>;
}
