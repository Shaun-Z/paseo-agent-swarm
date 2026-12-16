import type { RpcOutput } from "@getpaseo/plugin";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { mergeGitTeam, toggleGitChange } from "../shared/git-team";
import { ResearchTeamSchema, type ResearchTeam } from "../shared/research-team";
import { researchGitCompareRpc, researchGitFetchRpc, researchGitImportRpc } from "../shared/research-rpc";
import { messages } from "./i18n";
import { Button, IconButton } from "./kit/controls";
import { Dialog } from "./kit/Dialog";
import { Card, Notice } from "./kit/layout";
import { CardText, CheckRow, ChoiceRow, Field } from "./kit/rows";
import { space, type, useKit } from "./kit/theme";
import { invalidateTeamQueries } from "./team-cache";

type Target = { workspaceId: string } | { projectId: string };
type Plan = Omit<RpcOutput<typeof researchGitCompareRpc>, "before" | "incoming"> & { before: ResearchTeam | null; incoming: ResearchTeam };
/** `loses` says what an import replaces. */
export function GitTeamImport({ open, loses, onClose, target, workspaceName, disabled, onImported, onBusyChange }: {
  open: boolean; loses?: string; onClose(): void; target: Target; workspaceName?: string; disabled?: boolean;
  onImported(result: RpcOutput<typeof researchGitImportRpc>): Promise<unknown>; onBusyChange(busy: boolean): void;
}) {
  const { t } = useTranslation(messages), { colors } = useKit();
  const fetchRepo = useRpc(researchGitFetchRpc), compare = useRpc(researchGitCompareRpc), importSelected = useRpc(researchGitImportRpc);
  const cache = useQueryClient();
  const [repository, setRepository] = useState(""), [ref, setRef] = useState("HEAD"), [configFile, setConfigFile] = useState("");
  const [plan, setPlan] = useState<Plan | null>(null), [selected, setSelected] = useState<string[]>([]), [expanded, setExpanded] = useState<string | null>(null);
  const lifecycle = { onMutate: () => onBusyChange(true), onSettled: () => onBusyChange(false) };
  const fetching = useMutation({ ...lifecycle, mutationFn: () => fetchRepo({ ...target, repository, ref }), onSuccess: result => { setPlan(null); setConfigFile(result.configFiles.length === 1 ? result.configFiles[0] : ""); } });
  const comparing = useMutation({ ...lifecycle, mutationFn: () => compare({ ...target, sourceId: fetching.data!.sourceId, configFile, ...("projectId" in target && workspaceName ? { workspaceName } : {}) }), onSuccess: result => {
    setPlan({ ...result, before: result.before ? ResearchTeamSchema.parse(result.before) : null, incoming: ResearchTeamSchema.parse(result.incoming) }); setSelected(result.before ? [] : result.changes.filter(change => change.status !== "removed" && (change.kind !== "record" || change.status === "added")).map(change => change.id)); setExpanded(null); importing.reset();
  } });
  const importing = useMutation({ ...lifecycle, mutationFn: () => importSelected({ ...target, planId: plan!.planId, selected }), onSuccess: async result => {
    try { await onImported(result); }
    finally { await invalidateTeamQueries(cache); }
  } });
  const busy = fetching.isPending || comparing.isPending || importing.isPending;
  let valid = true;
  if (plan && selected.length) { try { mergeGitTeam(plan.before, plan.incoming, plan.changes, selected); } catch { valid = false; } }
  const close = () => { if (!busy) onClose(); };
  const small = (text: string) => <Text style={{ ...type.small, color: colors.muted }}>{text}</Text>;
  const field = (label: string, value: string, change: (text: string) => void, placeholder?: string) => <View style={{ gap: space.xs }}>
    {small(label)}
    <Field plain label={label} value={value} disabled={busy} placeholder={placeholder} onChange={change} />
  </View>;
  const invalidateSource = () => { fetching.reset(); comparing.reset(); importing.reset(); setPlan(null); setConfigFile(""); };
  const fetched = fetching.data, fetch = { label: t("research.git.fetch"), disabled: busy || !repository.trim(), busy: fetching.isPending || undefined, onPress: () => fetching.mutate() };
  const error = fetching.error ?? comparing.error ?? importing.error;
  return <Dialog long page={plan ? "changes" : "source"} title={t("research.git.title")} open={open} onClose={close} cancel={t(importing.data ? "editor.close" : "review.cancel")} cancelDisabled={busy}
    second={plan ? { label: t("research.git.back"), disabled: busy, onPress: () => { setPlan(null); importing.reset(); } } : fetched && fetch}
    action={plan ? { label: t("research.git.importSelected"), disabled: busy || !selected.length || !valid, busy: importing.isPending || undefined, onPress: () => importing.mutate() }
      : fetched ? { label: t("research.git.compare"), disabled: busy || !configFile.trim(), busy: comparing.isPending || undefined, onPress: () => comparing.mutate() } : fetch}
    note={(!!error || !valid || importing.data || loses) && <View style={{ gap: space.sm }}>
      {!!loses && !importing.data && <Notice inCard tone="warning" text={loses} />}
      {!!error && <Notice inCard tone="danger" text={String(error)} />}
      {!valid && <Notice inCard tone="warning" text={t("research.git.invalidSelection")} />}
      {importing.data && <Notice inCard tone="info" text={t("research.git.imported", { file: importing.data.file })} />}
    </View>}>
    <View style={{ gap: space.line }}>
      {small(t("createFlow.progress", { step: plan ? 2 : 1, total: 2 }))}
      <Text accessibilityRole="header" style={{ ...type.card, color: colors.text }}>{t(plan ? "research.git.stageChanges" : "research.git.stageSource")}</Text>
    </View>
    {!plan ? <>
      {small(t("research.git.sourceHint"))}
      {field(t("research.git.repository"), repository, text => { setRepository(text); invalidateSource(); }, "https://github.com/owner/repository")}
      {field(t("research.git.ref"), ref, text => { setRef(text); invalidateSource(); })}
      {fetched && <>
        <Text selectable style={{ ...type.small, color: colors.muted }}>{fetched.commit}</Text>
        {field(t("research.git.configFile"), configFile, text => { setConfigFile(text); comparing.reset(); })}
        {fetched.configFiles.length > 0 && <Card rows>{fetched.configFiles.map(file => <ChoiceRow key={file} label={file} checked={configFile === file} disabled={busy} onPress={() => { setConfigFile(file); comparing.reset(); }} />)}</Card>}
      </>}
    </> : <>
      <View style={{ gap: space.xs }}>
        <Text selectable style={{ ...type.body, color: colors.text }}>{repository}</Text>
        <Text selectable style={{ ...type.small, color: colors.muted }}>{plan.commit.slice(0, 12)} · {plan.configFile}</Text>
        {small(t(plan.before ? "research.git.updateHint" : "research.git.createHint"))}
        {small(t("research.git.sessionHint"))}
        {plan.changes.some(change => change.kind === "record") && small(t("research.git.recordsHint"))}
      </View>
      <View style={{ gap: space.sm }}>
        <Text style={{ ...type.strong, color: colors.text }}>{t("research.git.selected", { count: selected.length, total: plan.changes.length })}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
          <Button label={t("research.git.selectAll")} disabled={busy} onPress={() => setSelected(plan.changes.map(change => change.id))} />
          <Button label={t("research.git.selectNone")} disabled={busy} onPress={() => setSelected([])} />
        </View>
      </View>
      {plan.changes.length ? <Card rows>{plan.changes.map(change => {
        const detail = expanded === change.id, name = `${change.key}${change.field.length ? ` · ${change.field.join(".")}` : ""}`;
        return <CheckRow key={change.id} label={name} name={`${t(`research.git.${change.kind}`)} ${change.key} ${change.field.join(".")}`} detail={`${t(`research.git.${change.kind}`)} · ${t(`research.git.${change.status}`)}`}
          warning={change.allowsMore ? t("backup.allowsMore") : undefined} checked={selected.includes(change.id)} disabled={busy} onPress={() => { setSelected(toggleGitChange(plan.changes, selected, change.id)); importing.reset(); }}
          beside={<IconButton label={`${t("research.git.details")}: ${name}`} icon={detail ? "ChevronDown" : "ChevronRight"} onPress={() => setExpanded(detail ? null : change.id)} />}>
          {detail && <CardText>
            {small(t("research.git.current"))}
            <Text selectable style={{ ...type.body, color: colors.text }}>{change.before ?? t("research.git.absent")}</Text>
            {small(t("research.git.incoming"))}
            <Text selectable style={{ ...type.body, color: colors.text }}>{change.after ?? t("research.git.absent")}</Text>
          </CardText>}
        </CheckRow>;
      })}</Card> : <Text style={{ ...type.body, color: colors.muted }}>{t("research.git.noChanges")}</Text>}
    </>}
  </Dialog>;
}
