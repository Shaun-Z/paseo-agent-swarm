import { useTranslation } from "@getpaseo/plugin/client";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { messages } from "../i18n";
import { Button, IconButton } from "../kit/controls";
import { Card, Row, Section } from "../kit/layout";
import { CardText, Field } from "../kit/rows";
import { space, type, useKit } from "../kit/theme";
import { PromptFilePicker } from "../PromptFilePicker";

const split = (text: string) => text.split(/[,\n]/).map(path => path.trim()).filter(Boolean);

/** Prompt files of a Role or of all members: one row each, then the two ways to add more. */
export function PromptFiles({ title, label, files, onChange, target, packageDirectory, children }: {
  title: string; /** The name of the field for typed paths. */ label: string; files: string[]; onChange(files: string[]): void;
  target: { workspaceId: string } | { projectId: string }; packageDirectory?: string; /** What is wrong with the files. */ children?: ReactNode;
}) {
  const { t } = useTranslation(messages), { colors } = useKit();
  const [browsing, setBrowsing] = useState(false), [typed, setTyped] = useState<string | null>(null);
  // Typed paths count at once, so that none is lost, but they become rows only when the field is closed.
  const tail = typed === null ? 0 : split(typed).length, rows = tail ? files.slice(0, -tail) : files;
  const own = useRef(JSON.stringify(files)), key = JSON.stringify(files);
  useEffect(() => { if (key !== own.current) { own.current = key; setTyped(null); } }, [key]);
  const set = (next: string[]) => { own.current = JSON.stringify(next); onChange(next); };
  return <Section title={title} count={files.length || undefined} tip={t(packageDirectory ? "swarmPackage.hint" : "research.promptHint")}>
    <Card rows>
      {!files.length && typed === null && <CardText><Text style={{ ...type.body, color: colors.muted }}>{t("editor.noFiles")}</Text></CardText>}
      {rows.map((file, index) => <Row key={`${index}:${file}`} selectable title={file} trailing={<IconButton label={t("editor.removeFile", { file })} icon="X" onPress={() => set(files.filter((_, at) => at !== index))} />} />)}
      {typed !== null && <CardText>
        <Text style={{ ...type.small, color: colors.muted }}>{t("editor.typePathHint")}</Text>
        <Field plain label={label} value={typed} lines={2} placeholder="prompts/role.md" onChange={text => { setTyped(text); set([...rows, ...split(text)]); }} />
        <View style={{ flexDirection: "row", justifyContent: "flex-end" }}><Button label={t("editor.done")} accessibilityLabel={`${t("editor.done")}: ${t("editor.typePath")}`} onPress={() => setTyped(null)} /></View>
      </CardText>}
      {children && <CardText>{children}</CardText>}
    </Card>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
      <Button label={t("editor.chooseFiles")} accessibilityLabel={`${t("editor.chooseFiles")}: ${title}`} icon="FolderOpen" onPress={() => { setTyped(null); setBrowsing(true); }} />
      {typed === null && <Button label={t("editor.typePath")} accessibilityLabel={`${t("editor.typePath")}: ${title}`} icon="Pencil" onPress={() => setTyped("")} />}
    </View>
    <PromptFilePicker key={packageDirectory ?? ""} open={browsing} onClose={() => setBrowsing(false)} packageDirectory={packageDirectory} target={target} selected={files} onChange={set} />
  </Section>;
}

/** A prompt that the drafter wrote and that has no file yet. Apply writes it. */
export function PromptDraft({ title, pathLabel, textLabel, path, text, onPath, onText, children }: {
  title: string; pathLabel: string; textLabel: string; path: string; text: string; onPath(path: string): void; onText(text: string): void; children?: ReactNode;
}) {
  const { t } = useTranslation(messages), { colors } = useKit();
  return <Section title={title} tip={t("research.promptHint")}>
    <Card>
      <Text style={{ ...type.small, color: colors.muted }}>{pathLabel}</Text>
      <Field plain label={pathLabel} value={path} onChange={onPath} />
      <Text style={{ ...type.small, color: colors.muted }}>{textLabel}</Text>
      <Field label={textLabel} value={text} lines={10} onChange={onText} />
      {children}
    </Card>
  </Section>;
}
