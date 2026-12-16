import type { RpcOutput } from "@getpaseo/plugin";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { researchExportRpc, researchLoadRpc } from "../shared/research-rpc";
import { messages } from "./i18n";
import { useHostConfigBrowser } from "./HostConfigBrowser";
import { Dialog } from "./kit/Dialog";
import { Card, Notice } from "./kit/layout";
import { CheckRow, Field } from "./kit/rows";
import { space, type, useKit } from "./kit/theme";
import { invalidateTeamQueries } from "./team-cache";

type Target = { workspaceId: string } | { projectId: string };

/** The two dialogs for definition files. `action` says which one is open; the buttons for them stand elsewhere. `loses` says what loading replaces. */
export function TeamConfigTransfer({ action, loses, onClose, target, hasFile, fileName, disabled, onLoaded, onBusyChange }: {
  action: "load" | "export" | null; loses?: string; onClose(): void; target: Target; hasFile: boolean; fileName: string; disabled?: boolean;
  onLoaded(result: RpcOutput<typeof researchLoadRpc>): Promise<unknown>; onBusyChange(busy: boolean): void;
}) {
  const { t } = useTranslation(messages), { colors } = useKit();
  const load = useRpc(researchLoadRpc), exportFile = useRpc(researchExportRpc);
  const cache = useQueryClient();
  const isWorkspace = "workspaceId" in target;
  const [path, setPath] = useState(""), [overwrite, setOverwrite] = useState(false);
  const transfer = useMutation({ onMutate: () => onBusyChange(true), onSettled: () => onBusyChange(false), mutationFn: async () => {
    if (action === "load") {
      const result = await load({ ...target, path });
      try { await onLoaded(result); }
      finally { await invalidateTeamQueries(cache); }
      return { action, file: result.file };
    }
    if (!("workspaceId" in target)) throw new Error("Export requires a Workspace");
    const result = await exportFile({ workspaceId: target.workspaceId, path, overwrite });
    return { action: "export", file: result.file };
  } });
  const selectPath = useCallback((value: string) => { setPath(value); transfer.reset(); }, [transfer.reset]);
  const busy = !!disabled || transfer.isPending, loading = action === "load";
  const browser = useHostConfigBrowser({ target, mode: action, suggestedName: fileName, value: path, onSelect: selectPath, disabled: busy });
  const close = () => { if (!busy) { onClose(); setPath(""); setOverwrite(false); transfer.reset(); } };
  const pathLabel = t(loading ? "research.transfer.sourcePath" : "research.transfer.destinationPath");
  return <Dialog long page={browser.directory} title={t(loading ? "editor.loadFile" : "research.transfer.export")} open={!!action} onClose={close} cancel={t(transfer.data ? "editor.close" : "review.cancel")} cancelDisabled={busy}
    action={{ label: t(!loading ? "research.transfer.export" : isWorkspace ? "research.transfer.loadReplace" : "research.transfer.loadDraft"), disabled: busy || !path.trim(), busy: transfer.isPending || undefined, onPress: () => transfer.mutate() }}
    head={<View style={{ gap: space.md }}>
      <Text style={{ ...type.small, color: colors.muted }}>{t(!loading ? "research.transfer.exportHint" : isWorkspace ? "research.transfer.loadHint" : "research.transfer.loadDraftHint")}</Text>
      {browser.head}
    </View>}
    foot={<View style={{ gap: space.md }}>
      {browser.filename}
      <View style={{ gap: space.xs }}>
        <Text style={{ ...type.small, color: colors.muted }}>{pathLabel}</Text>
        <Field plain label={pathLabel} value={path} disabled={busy} onChange={selectPath} />
        <Text style={{ ...type.small, color: colors.muted }}>{t("research.transfer.pathHint")}</Text>
      </View>
      {!loading && <Card flush><CheckRow label={t("research.transfer.overwrite")} checked={overwrite} disabled={busy} onPress={() => { setOverwrite(value => !value); transfer.reset(); }} /></Card>}
    </View>}
    note={(!!loses && loading || transfer.error || transfer.data) && <View style={{ gap: space.sm }}>
      {/* After the load there is nothing left to warn about. */}
      {loading && !!loses && !transfer.data && <Notice inCard tone="warning" text={loses} />}
      {transfer.error && <Notice inCard tone="danger" text={String(transfer.error)} />}
      {transfer.data && <Notice inCard tone="info" text={t(transfer.data.action === "load" ? "research.transfer.loaded" : "research.transfer.exported", { file: transfer.data.file })} />}
    </View>}>
    {browser.list}
  </Dialog>;
}
