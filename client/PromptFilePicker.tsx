import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { researchPromptFilesRpc } from "../shared/research-rpc";
import { packageRelativePath, ProjectPathSchema } from "../shared/research-team";
import { BrowserHead, BrowserList } from "./editor/FileBrowser";
import { messages } from "./i18n";
import { Dialog } from "./kit/Dialog";
import { Notice } from "./kit/layout";
import { space, type, useKit } from "./kit/theme";

/** Chooses prompt files in the Project. A press changes the draft at once, so the dialog has nothing to confirm. */
export function PromptFilePicker({ open, onClose, target, selected, onChange, packageDirectory }: {
  open: boolean; onClose(): void; target: { workspaceId: string } | { projectId: string }; selected: string[]; onChange(files: string[]): void; packageDirectory?: string;
}) {
  const { t } = useTranslation(messages), { colors } = useKit(), browse = useRpc(researchPromptFilesRpc);
  const [directory, setDirectory] = useState(packageDirectory ?? ""), [search, setSearch] = useState("");
  const [outsidePackage, setOutsidePackage] = useState(false);
  const listing = useQuery({ queryKey: ["research-prompt-files", target, directory], queryFn: () => browse({ ...target, directory }), enabled: open, retry: false });
  const navigate = (path: string) => { setDirectory(path); setSearch(""); setOutsidePackage(false); };
  const selectedPath = (path: string) => packageDirectory ? packageRelativePath(packageDirectory, path) : path;
  const matches = (stored: string, path: string) => (packageDirectory ? ProjectPathSchema.safeParse(stored).data : stored) === path;
  const toggleFile = (path: string | undefined) => {
    setOutsidePackage(path === undefined);
    if (path === undefined) return;
    onChange(selected.some(file => matches(file, path)) ? selected.filter(file => !matches(file, path)) : [...selected, path]);
  };
  return <Dialog long page={directory} title={t("research.picker.choose")} open={open} onClose={onClose} cancel={t("editor.done")}
    head={<BrowserHead listing={listing} filter={search} onFilter={setSearch} onNavigate={navigate} path={<View style={{ gap: space.xs }}>
      <Text selectable style={{ ...type.strong, color: colors.text }}>{listing.data?.directory || t("research.hostBrowser.project")}</Text>
      <Text style={{ ...type.small, color: colors.muted }}>{t(packageDirectory ? "swarmPackage.hint" : "research.picker.hint")}</Text>
    </View>} />}
    note={outsidePackage && <Notice inCard tone="danger" text={t("swarmPackage.outside")} />}>
    <BrowserList many listing={listing} filter={search} onFolder={navigate} onFile={entry => toggleFile(selectedPath(entry.path))} chosen={entry => {
      const path = selectedPath(entry.path);
      return path !== undefined && selected.some(file => matches(file, path));
    }} />
  </Dialog>;
}
