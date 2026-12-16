import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { View } from "react-native";
import { kernelSettingsRpc, primarySettingNames, primarySettings, type PrimarySettings, type SettingProblem } from "../../shared/kernel-rpc";
import { Dialog } from "../kit/Dialog";
import { Card, Notice, Section } from "../kit/layout";
import { CardText, Field } from "../kit/rows";
import { space } from "../kit/theme";
import { Line, useTexts } from "./parts";

type SettingName = (typeof primarySettingNames)[number];
const groups = { program: ["kernelHome", "binaryPath", "binarySha256"], tokens: ["operatorTokenPath", "driverTokenPath"] } as const satisfies Record<string, readonly SettingName[]>;

/** The paths of this host's kernel. It is mounted only while it is open, so it always begins with what is saved. */
export function KernelPaths({ onClose, onSaved }: { onClose(): void; onSaved(): void }) {
  const { t } = useTexts();
  const settings = useSettings(primarySettings), checkSettings = useRpc(kernelSettingsRpc);
  // What this host suggests. Nothing polls it, and the check before the save reads everything again.
  const known = useQuery({ queryKey: ["kernel-settings"], queryFn: () => checkSettings({}), retry: false, gcTime: 0, staleTime: Infinity });
  const [draft, setDraft] = useState<PrimarySettings>({});
  const [problems, setProblems] = useState<SettingProblem[]>([]);
  const [left, setLeft] = useState<{ home: string; teams: string[] }>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const editable = settings.status === "ready" || settings.status === "invalid";
  const saved: PrimarySettings = settings.status === "ready" ? settings.values : {};
  const home = known.data?.home;
  const suggested: PrimarySettings = known.data?.suggested ?? {};
  const shown = (name: SettingName) => name === "kernelHome" && home ? home.path : draft[name] ?? saved[name] ?? suggested[name] ?? "";
  const typed = primarySettingNames.some(name => draft[name] !== undefined && draft[name] !== (saved[name] ?? suggested[name] ?? ""));
  const save = async () => {
    if (!editable) return;
    const values: PrimarySettings = Object.fromEntries(primarySettingNames.flatMap(name => shown(name).trim() ? [[name, shown(name).trim()]] : []));
    const found = await checkSettings({ values });
    setProblems(found.problems);
    if (found.problems.length) return void known.refetch();
    // The second click has to be about the same folder and the same Swarms.
    if (found.left.length && (left?.home !== values.kernelHome || found.left.some(team => !left?.teams.includes(team)))) return setLeft({ home: values.kernelHome ?? "", teams: found.left });
    if (!await settings.save(values, settings.revision)) throw new Error();
    onSaved();
  };
  const problemText = (of: SettingProblem) => of.problem !== "unusable" ? t(`kernelPanel.problem.${of.problem}`)
    // A checksum has its own two problems, so this one is always about a path.
    : t(`kernelPanel.unusable.${of.setting === undefined || of.setting === "binarySha256" ? "binaryPath" : of.setting}`);
  const field = (name: SettingName) => {
    const label = t(`kernelPanel.setting.${name}`), fixed = name === "kernelHome" && home;
    return <CardText key={name}>
      <View style={{ gap: space.line }}><Line strong>{label}</Line><Line small tone="muted">{t(`kernelPanel.what.${name}`)}</Line></View>
      {fixed ? <View style={{ gap: space.xs }}><Line>{home.path}</Line><Line small tone="muted">{t("kernelPanel.hint.homeInUse", { teams: home.teams.join(", ") })}</Line></View>
        : <Field plain label={label} value={shown(name)} disabled={busy} onChange={text => {
          setDraft({ ...draft, [name]: text });
          if (name === "kernelHome") setLeft(undefined);
          setProblems(problems.filter(item => item.setting !== name));
        }} />}
      {!fixed && draft[name] === undefined && saved[name] === undefined && suggested[name] !== undefined && <Line small tone="muted">{t("kernelPanel.hint.suggested")}</Line>}
      {problems.filter(item => item.setting === name).map(item => <Line key={item.problem} small alert tone="danger">{problemText(item)}</Line>)}
    </CardText>;
  };
  const general = problems.filter(item => !item.setting);
  const note = leaving || general.length || failed || left || problems.length ? <View style={{ gap: space.sm }}>
    {leaving && <Notice inCard tone="warning" text={t("kernelPanel.hint.unsaved")} />}
    {general.map(item => <Notice inCard key={item.problem} tone="danger" text={problemText(item)} />)}
    {problems.length > general.length && <Notice inCard tone="danger" text={t("kernelPanel.hint.problems", { fields: [...new Set(problems.flatMap(item => item.setting ? [t(`kernelPanel.setting.${item.setting}`)] : []))].join(", ") })} />}
    {failed && <Notice inCard tone="danger" text={t("kernelPanel.hint.saveFailed")} />}
    {left && <Notice inCard tone="warning" text={t("kernelPanel.hint.leftBehind", { teams: left.teams.join(", ") })} />}
  </View> : undefined;
  return <Dialog long open title={t("kernelPanel.button.paths")} note={note} cancelDisabled={busy}
    cancel={t(leaving ? "kernelPanel.button.keepEditing" : "kernelPanel.button.cancel")} onClose={() => { if (leaving) setLeaving(false); else if (typed) setLeaving(true); else onClose(); }}
    action={leaving ? { kind: "danger", label: t("kernelPanel.button.discard"), onPress: onClose }
      : { label: t(left ? "kernelPanel.button.saveAnyway" : "kernelPanel.button.save"), disabled: busy || known.isPending || settings.saving || !editable, onPress: () => {
        setFailed(false);
        setBusy(true);
        void save().catch(() => setFailed(true)).finally(() => setBusy(false));
      } }}>
    <View style={{ gap: space.xs }}><Line>{t("kernelPanel.hint.paths")}</Line><Line tone="muted">{t("kernelPanel.hint.save")}</Line></View>
    {known.isPending ? <Line tone="muted">{t("kernelPanel.loading")}</Line> : (Object.keys(groups) as (keyof typeof groups)[]).map(group =>
      <Section key={group} title={t(`kernelPanel.group.${group}`)}><Card rows>{groups[group].map(field)}</Card></Section>)}
  </Dialog>;
}
