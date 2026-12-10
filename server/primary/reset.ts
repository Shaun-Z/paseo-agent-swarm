import { KernelClientError, type KernelV03Connection, type KernelV03Params } from "../kernel-client";

export type ResetResult = { status: "queued"; intentId: string } | { status: "unavailable"; reason: "launch_unknown" };

/** The caller retains the original operation ID and replay key across retries. */
export async function requestReset(connection: KernelV03Connection,
  { swarm_id, member_id, expected_session, replay_key, operation_id }: KernelV03Params<"member.reset">,
): Promise<ResetResult> {
  if (connection.session.version !== "0.3" || connection.session.principal.kind !== "operator") {
    throw new KernelClientError("forbidden", "Reset requires a protocol 0.3 Operator connection.");
  }
  try {
    const result = await connection.request("member.reset", { swarm_id, member_id, expected_session, replay_key, operation_id });
    return { status: "queued", intentId: result.intent_id };
  } catch (error) {
    if (error instanceof KernelClientError && error.code === "conflict" && error.reason === "launch_unknown") {
      return { status: "unavailable", reason: "launch_unknown" };
    }
    throw error;
  }
}
