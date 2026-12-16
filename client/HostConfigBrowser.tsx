import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { researchBrowseHostRpc } from "../shared/research-rpc";
import { BrowserHead, BrowserList } from "./editor/FileBrowser";
import { messages } from "./i18n";
import { Button } from "./kit/controls";
import { Field } from "./kit/rows";
import { space, type, useKit } from "./kit/theme";

type Target = { workspaceId: string } | { projectId: string };

/** The browser for definition files anywhere on the host. The dialog places its parts. */
export function useHostConfigBrowser({ target, mode, suggestedName, value, onSelect, disabled }: {
  target: Target; mode: "load" | "export" | null; suggestedName: string; value: string; onSelect(path: string): void; disabled: boolean;
}) {
  const { t } = useTranslation(messages), { colors } = useKit(), browse = useRpc(researchBrowseHostRpc);
  const suggested = suggestedName.split(/[\\/]/).pop() || "team.yaml";
  const [directory, setDirectory] = useState(""), [address, setAddress] = useState(""), [filter, setFilter] = useState(""), [name, setName] = useState(suggested);
  const listing = useQuery({ queryKey: ["research-host-files", target, directory], queryFn: () => browse({ ...target, directory }), enabled: !!mode, retry: false });
  const validName = /^[^/\\]+\.(json|ya?ml)$/i.test(name) && name.trim() === name;
  // Each opening starts in the Project again.
  useEffect(() => { setDirectory(""); setFilter(""); setName(suggested); }, [mode]);
  useEffect(() => { if (listing.data) setAddress(listing.data.directory); }, [listing.data?.directory, mode]);
  useEffect(() => {
    if (mode) onSelect(mode === "export" && listing.data && validName ? `${listing.data.directory.replace(/\/+$/, "")}/${name}` : "");
  }, [mode, listing.data?.directory, name, validName, onSelect]);
  const navigate = (path: string) => { setDirectory(path); setAddress(path); setFilter(""); };
  const go = () => { if (address === directory || address === listing.data?.directory) void listing.refetch(); else navigate(address); };
  return {
    directory,
    head: <BrowserHead home listing={listing} filter={filter} onFilter={setFilter} onNavigate={navigate} disabled={disabled} path={<View style={{ flexDirection: "row", gap: space.sm }}>
      <View style={{ flex: 1, minWidth: 0 }}><Field plain label={t("research.hostBrowser.directory")} value={address} disabled={disabled} onChange={setAddress} onSubmit={go} /></View>
      <Button label={t("research.hostBrowser.go")} disabled={disabled} onPress={go} />
    </View>} />,
    list: <BrowserList listing={listing} filter={filter} disabled={disabled} chosen={entry => mode === "load" ? entry.path === value : entry.name === name} onFolder={navigate}
      onFile={entry => mode === "load" ? onSelect(entry.path) : setName(entry.name)} />,
    filename: mode === "export" && <View style={{ gap: space.xs }}>
      <Text style={{ ...type.small, color: colors.muted }}>{t("research.hostBrowser.filename")}</Text>
      <Field plain label={t("research.hostBrowser.filename")} value={name} disabled={disabled} onChange={setName} />
      {!validName && <Text style={{ ...type.small, color: colors.muted }}>{t("research.hostBrowser.filenameHint")}</Text>}
    </View>,
  };
}
