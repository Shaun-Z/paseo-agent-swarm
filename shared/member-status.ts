export function memberSessionStatus(agent?: { status: string; requiresAttention?: boolean; attentionReason?: string | null }): string {
  if (!agent) return "missing";
  const reason = agent.requiresAttention ? agent.attentionReason : null;
  if (reason === "permission") return "question";
  if (agent.status === "running") return "running";
  if (agent.status === "error" || reason === "error") return "error";
  if (reason === "finished") return "unread";
  if (!agent.requiresAttention) return agent.status;
  return "attention";
}

export function memberStatusTone(status: string): "statusDanger" | "statusWarning" | "foregroundMuted" | undefined {
  if (status === "error") return "statusDanger";
  if (status === "attention" || status === "unavailable" || status === "question") return "statusWarning";
  if (status === "unread") return "foregroundMuted";
}

const statusKeys = {
  missing: "research.status.missing", initializing: "research.status.initializing", idle: "research.status.idle",
  running: "research.status.running", closed: "research.status.closed", error: "research.status.error",
  attention: "research.status.attention", question: "research.status.question", unread: "research.status.unread",
  unavailable: "research.status.unavailable",
} as const;

export function memberStatusLabel(status: string) {
  return Object.hasOwn(statusKeys, status) ? statusKeys[status as keyof typeof statusKeys] : statusKeys.error;
}
