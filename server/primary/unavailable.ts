const unavailableMessages = {
  unsupported_platform: "Kernel-primary requires Linux process identity and host-local protected storage.",
  kernel_home_not_configured: "The kernel home is not configured.",
  kernel_configuration_invalid: "The kernel-primary host configuration is invalid.",
  fence_missing: "The kernel-primary fence is missing.",
  fence_untrusted: "The kernel-primary fence cannot be verified.",
  transition_in_progress: "The Swarm authority transition has not finished.",
  kernel_home_changed: "The settings name another kernel home than the Swarm's record.",
  installation_mismatch: "The kernel-primary installation does not match.",
  node_mismatch: "The kernel node does not match the protected Swarm.",
  generation_mismatch: "The kernel-primary worker generation cannot be verified.",
  revision_mismatch: "The kernel-primary authority or placement has changed.",
  kernel_unavailable: "The kernel is unavailable.",
  credential_rejected: "The kernel runs, but it rejected a saved token. The token was replaced or its principal was revoked.",
  foreign_operator: "The kernel does not let this Operator control the Swarm.",
  unsupported_version: "Kernel-primary requires protocol 0.3.",
  reset_not_wired: "Kernel-primary Reset is unavailable.",
  transition_not_wired: "Switching Swarm authority is unavailable.",
  enrolment_missing: "The Swarm is not enrolled with the kernel.",
  stop_unfinished: "A Stop All of this Swarm has not finished. Start the switch again when its sessions have ended.",
  failed: "This did not work for an unexpected reason. The plugin log names it.",
} as const;

export class PrimaryUnavailable extends Error {
  readonly code = "primary_unavailable";
  constructor(readonly reason: keyof typeof unavailableMessages, detail = "") {
    super(unavailableMessages[reason] + detail);
    this.name = "PrimaryUnavailable";
  }
}

/** The record is intact and belongs to another kernel home. The path is only for the message, and nothing adopts it. */
export class KernelHomeChanged extends PrimaryUnavailable {
  constructor(readonly home: string) { super("kernel_home_changed", ` Recorded: ${home}.`); }
}
