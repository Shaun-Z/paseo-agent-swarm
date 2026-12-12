import type { HandbackRecord } from "../../server/primary/downgrade";

/** Fill every list to its item cap, with lineage rows near their size limit. */
export function fillNearCap(handback: HandbackRecord["handback"]) {
  // Near-cap lineage: each canonical grants value is below the kernel's 8 KiB limit.
  const scope = Array.from({ length: 121 }, (_, i) => `member-${i.toString().padStart(3, "0")}-${"x".repeat(53)}`);
  const member = handback.lineage[0]!;
  handback.lineage = Array.from({ length: 1791 }, (_, index) => ({
    ...member, generation: index + 1, grants: [{ capability: "team.message", scope }],
  }));
  const intent = handback.intents[0]!;
  handback.intents = Array.from({ length: 2815 }, (_, index) => ({
    ...intent, intent_id: `int_${index.toString(16).toUpperCase().padStart(26, "0")}`, replay_key: `intent-${index}-${"x".repeat(100)}`,
  }));
  handback.deliveries = Array.from({ length: 4096 }, (_, index) => ({
    delivery_id: `dlv_${index.toString(16).toUpperCase().padStart(26, "0")}`,
    message_id: { swarm_id: handback.header.swarm_id, origin_node: handback.header.node_id, origin_seq: index + 1 },
    from_member_id: "lead", to_member_id: member.member_id,
    state: { before: "uncertain", after: "uncertain" }, outcome_unknown: true,
  }));
}
