import { useTranslation } from "@getpaseo/plugin/client";
import { View } from "react-native";
import { messages } from "../i18n";
import { Button } from "../kit/controls";
import { Card, Notice, Row } from "../kit/layout";
import { CardText } from "../kit/rows";
import type { LocatedIssue } from "../team-create-flow";

export function useIssueText() {
  const { t } = useTranslation(messages);
  return (issue: LocatedIssue) => issue.kind === "roleRecipients" ? t("createFlow.issues.roleRecipients", { name: issue.name, recipient: issue.recipient }) : t(`createFlow.issues.${issue.kind}`, { name: issue.name });
}

/** Everything that keeps Apply from working. Each line leads to the place where it can be set right. */
export function IssueList({ issues, labelOf, onOpen }: { issues: readonly LocatedIssue[]; labelOf(issue: LocatedIssue): string; onOpen(issue: LocatedIssue): void }) {
  const { t } = useTranslation(messages), text = useIssueText();
  if (!issues.length) return null;
  return <View testID="editor-issues"><Card rows>
    <CardText><Notice inCard tone="danger" text={t("editor.toFix", { count: issues.length })} /></CardText>
    {issues.map((issue, index) => <Row key={index} title={text(issue)} trailing={<Button label={labelOf(issue)} accessibilityLabel={`${labelOf(issue)}: ${text(issue)}`} onPress={() => onOpen(issue)} />} />)}
  </Card></View>;
}
