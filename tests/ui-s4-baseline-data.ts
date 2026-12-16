// Immutable baseline data recorded on 9976e0d (tree 228749cd37fec31786c5410408821f3b810c9e6f).

export const baselinePanelView = {
  "no settings": {
    "name": "no settings",
    "stateKey": "missing",
    "sentence": "Paseo is in charge. The kernel is not set up on this host yet: Kernel folder.",
    "primary": "paths",
    "secondary": [],
    "attention": false
  },
  "another platform": {
    "name": "another platform",
    "stateKey": "refused",
    "sentence": "Paseo is in charge. This Swarm cannot be switched yet.",
    "primary": null,
    "secondary": [],
    "attention": false
  },
  "no enrolment": {
    "name": "no enrolment",
    "stateKey": "notEnrolled",
    "sentence": "Paseo is in charge. This Swarm is not enrolled with the kernel yet.",
    "primary": "shadow",
    "secondary": [
      "paths"
    ],
    "attention": false
  },
  "no check yet": {
    "name": "no check yet",
    "stateKey": "checking",
    "sentence": "Checking whether the Swarm can be switched.",
    "primary": null,
    "secondary": [
      "paths"
    ],
    "attention": false
  },
  "ready": {
    "name": "ready",
    "stateKey": "ready",
    "sentence": "Paseo is in charge. This Swarm can be switched to the kernel.",
    "primary": "switch",
    "secondary": [
      "check",
      "paths"
    ],
    "attention": false
  },
  "a reason": {
    "name": "a reason",
    "stateKey": "refused",
    "sentence": "Paseo is in charge. This Swarm cannot be switched yet.",
    "primary": "check",
    "secondary": [
      "shadow",
      "paths"
    ],
    "attention": false
  },
  "unreadable records": {
    "name": "unreadable records",
    "stateKey": "blocked",
    "sentence": "It is not certain who is in charge of this Swarm, because the plugin's records cannot be read. The Swarm stays closed if it was switched.",
    "primary": "check",
    "secondary": [
      "paths"
    ],
    "attention": true
  },
  "just started": {
    "name": "just started",
    "stateKey": "checking",
    "sentence": "Checking whether the Swarm can be switched.",
    "primary": null,
    "secondary": [],
    "attention": false
  },
  "closing": {
    "name": "closing",
    "stateKey": "closing",
    "sentence": "The Swarm is closed for the switch. New messages and changes are refused until it ends.",
    "primary": null,
    "secondary": [
      "cancel"
    ],
    "attention": false
  },
  "an approval for a switch": {
    "name": "an approval for a switch",
    "stateKey": "approveSwitch",
    "sentence": "The switch waits for your approval. Until then the Swarm is closed and delivers no messages.",
    "primary": null,
    "secondary": [
      "cancel"
    ],
    "attention": true
  },
  "an approval for a hand-back": {
    "name": "an approval for a hand-back",
    "stateKey": "approveHandback",
    "sentence": "The hand-back waits for your approval. Until then the kernel goes on delivering.",
    "primary": null,
    "secondary": [
      "cancel"
    ],
    "attention": true
  },
  "moving": {
    "name": "moving",
    "stateKey": "moving",
    "sentence": "The kernel is preparing to take over the Swarm. You can still cancel.",
    "primary": null,
    "secondary": [
      "cancel"
    ],
    "attention": false
  },
  "moving after the commit": {
    "name": "moving after the commit",
    "stateKey": "sent",
    "sentence": "The last step was sent to the kernel. This can no longer be cancelled.",
    "primary": null,
    "secondary": [],
    "attention": false
  },
  "draining": {
    "name": "draining",
    "stateKey": "draining",
    "sentence": "Messages that are on their way can still finish. The hand-back goes on at 12/31/1969, 5:00:00 PM at the latest.",
    "primary": null,
    "secondary": [
      "cancel"
    ],
    "attention": false
  },
  "finishing": {
    "name": "finishing",
    "stateKey": "finishing",
    "sentence": "The change is decided. The plugin is finishing it on this host.",
    "primary": null,
    "secondary": [],
    "attention": false
  },
  "cancelling a hand-back": {
    "name": "cancelling a hand-back",
    "stateKey": "cancellingHandback",
    "sentence": "The hand-back is being cancelled. The kernel stays in charge.",
    "primary": null,
    "secondary": [],
    "attention": false
  },
  "reading the ledger": {
    "name": "reading the ledger",
    "stateKey": "reading",
    "sentence": "No kernel is running. The plugin reads the kernel's ledger directly.",
    "primary": null,
    "secondary": [
      "cancel"
    ],
    "attention": false
  },
  "an interrupted switch": {
    "name": "an interrupted switch",
    "stateKey": "interrupted",
    "sentence": "The switch was interrupted. The Swarm stays closed until you continue or cancel.",
    "primary": "continue",
    "secondary": [
      "cancel"
    ],
    "attention": true
  },
  "an interrupted hand-back without a kernel": {
    "name": "an interrupted hand-back without a kernel",
    "stateKey": "interruptedHandback",
    "sentence": "The hand-back was interrupted. The Swarm stays closed until you continue or cancel.",
    "primary": "continue",
    "secondary": [
      "cancel",
      "commands",
      "paths"
    ],
    "attention": true
  },
  "an unknown begin": {
    "name": "an unknown begin",
    "stateKey": "unresolved",
    "sentence": "It is not known whether the kernel has begun this. Cancelling is not possible yet. Continue, or restart the kernel and then cancel.",
    "primary": "continue",
    "secondary": [],
    "attention": true
  },
  "a committed switch": {
    "name": "a committed switch",
    "stateKey": "committed",
    "sentence": "The switch is decided but not finished on this host. The Swarm stays closed until then.",
    "primary": "finishSwitch",
    "secondary": [],
    "attention": true
  },
  "a committed hand-back": {
    "name": "a committed hand-back",
    "stateKey": "committedHandback",
    "sentence": "The hand-back is decided but not finished on this host. The Swarm stays closed until then.",
    "primary": "finish",
    "secondary": [],
    "attention": true
  },
  "a kernel that is needed once": {
    "name": "a kernel that is needed once",
    "stateKey": "kernelRequired",
    "sentence": "The earlier switch never finished on this host, and the Swarm was then handed back in the terminal. Only a kernel can name the messages of that switch. Start a kernel once with this ledger, then finish the hand-back. Until then, the Swarm stays closed.",
    "primary": "finish",
    "secondary": [],
    "attention": true
  },
  "the kernel in charge": {
    "name": "the kernel in charge",
    "stateKey": "kernel",
    "sentence": "The kernel delivers the messages of this Swarm.",
    "primary": "handBack",
    "secondary": [
      "paths"
    ],
    "attention": false
  },
  "a silent kernel": {
    "name": "a silent kernel",
    "stateKey": "silent",
    "sentence": "The kernel is in charge but does not answer. No messages are delivered. Start the kernel, or hand the Swarm back in the terminal.",
    "primary": "commands",
    "secondary": [
      "finish",
      "paths"
    ],
    "attention": true
  },
  "a kernel that refuses the token": {
    "name": "a kernel that refuses the token",
    "stateKey": "unreachable",
    "sentence": "The kernel is in charge, but this plugin cannot work with it. The details name the reason.",
    "primary": "check",
    "secondary": [
      "paths"
    ],
    "attention": true
  },
  "a hand-back in the terminal": {
    "name": "a hand-back in the terminal",
    "stateKey": "returned",
    "sentence": "The Swarm was handed back in the terminal. It stays closed until the hand-back is finished on this host.",
    "primary": "finish",
    "secondary": [],
    "attention": true
  }
} as const;

export const baselineSwitchRefusals = [
  {
    "code": "kernel_home_not_configured",
    "textKey": "kernel_home_not_configured",
    "text": "The kernel folder is not configured.",
    "codeShown": "Code: kernel_home_not_configured"
  },
  {
    "code": "kernel_configuration_invalid",
    "textKey": "kernel_configuration_invalid",
    "text": "The kernel paths are not valid. Check the binary, its SHA-256, and who owns the files and folders.",
    "codeShown": "Code: kernel_configuration_invalid"
  },
  {
    "code": "unsupported_platform",
    "textKey": "unsupported_platform",
    "text": "This host is not supported. The kernel can only be in charge on Linux, with the plugin's records on a local disk.",
    "codeShown": "Code: unsupported_platform"
  },
  {
    "code": "credential_rejected",
    "textKey": "credential_rejected",
    "text": "The kernel runs, but it rejected the saved Operator / Driver token. Put the current token into the configured file. If the Operator was revoked, give the Swarm to a new Operator with `swarm-kernel swarm adopt`.",
    "codeShown": "Code: credential_rejected"
  },
  {
    "code": "foreign_operator",
    "textKey": "foreign_operator",
    "text": "Another Operator controls this Swarm in the kernel.",
    "codeShown": "Code: foreign_operator"
  },
  {
    "code": "kernel_unavailable",
    "textKey": "kernel_unavailable",
    "text": "The kernel does not answer. Start it and check again.",
    "codeShown": "Code: kernel_unavailable"
  },
  {
    "code": "unsupported_version",
    "textKey": "unsupported_version",
    "text": "The kernel is too old for this plugin version.",
    "codeShown": "Code: unsupported_version"
  },
  {
    "code": "node_mismatch",
    "textKey": "other_kernel",
    "text": "This is not the kernel that the Swarm is enrolled with.",
    "codeShown": "Code: node_mismatch"
  },
  {
    "code": "enrolment_missing",
    "textKey": "enrolment_missing",
    "text": "Enrol the Swarm in the Shadow panel first.",
    "codeShown": "Code: enrolment_missing"
  },
  {
    "code": "fence_untrusted",
    "textKey": "records_untrusted",
    "text": "The plugin's record of who is in charge is missing or cannot be trusted. Nothing was changed.",
    "codeShown": "Code: fence_untrusted"
  },
  {
    "code": "kernel_home_changed",
    "textKey": "kernel_home_changed",
    "text": "This Swarm's record belongs to the kernel folder , and the settings name another one. Enter that folder again under the kernel paths to switch this Swarm.",
    "codeShown": "Code: kernel_home_changed"
  },
  {
    "code": "transition_in_progress",
    "textKey": "transition_in_progress",
    "text": "Another switch of this Swarm has not finished.",
    "codeShown": "Code: transition_in_progress"
  },
  {
    "code": "authority_changed",
    "textKey": "record_changed",
    "text": "The kernel's record of this Swarm has changed. Check again.",
    "codeShown": "Code: authority_changed"
  },
  {
    "code": "pending_effect",
    "textKey": "pending_effect",
    "text": "An earlier action has no result yet. Decide about it below.",
    "codeShown": "Code: pending_effect"
  },
  {
    "code": "stop_unfinished",
    "textKey": "stop_unfinished",
    "text": "A Stop All has not finished. Switch again when its sessions have ended, or click Stop All again.",
    "codeShown": "Code: stop_unfinished"
  },
  {
    "code": "placement_unverified",
    "textKey": "placement",
    "text": "The Workspace of this Swarm is not clear: it cannot be read, has changed, or is used by another Swarm.",
    "codeShown": "Code: placement_unverified"
  },
  {
    "code": "placement_changed",
    "textKey": "placement",
    "text": "The Workspace of this Swarm is not clear: it cannot be read, has changed, or is used by another Swarm.",
    "codeShown": "Code: placement_changed"
  },
  {
    "code": "placement_claimed",
    "textKey": "placement",
    "text": "The Workspace of this Swarm is not clear: it cannot be read, has changed, or is used by another Swarm.",
    "codeShown": "Code: placement_claimed"
  },
  {
    "code": "native_unverified",
    "textKey": "native_unverified",
    "text": "Paseo cannot list the sessions of this Swarm completely.",
    "codeShown": "Code: native_unverified"
  },
  {
    "code": "member_without_session",
    "textKey": "member_without_session",
    "text": "These members have no session: . Start them with Apply or remove them, then accept a new baseline.",
    "codeShown": "Code: member_without_session"
  },
  {
    "code": "member_on_backup",
    "textKey": "member_on_backup",
    "text": "These members work on their backup, or are moving to or from it: . Switch them back first.",
    "codeShown": "Code: member_on_backup"
  },
  {
    "code": "member_without_parent",
    "textKey": "member_without_parent",
    "text": "The kernel cannot check the permissions of these generated members: . Remove or promote them.",
    "codeShown": "Code: member_without_parent"
  },
  {
    "code": "spawn_unfinished",
    "textKey": "spawn_unfinished",
    "text": "A session of an unfinished spawn still runs. Archive it: .",
    "codeShown": "Code: spawn_unfinished"
  },
  {
    "code": "too_many_members",
    "textKey": "too_many_members",
    "text": "This Swarm exceeds what the kernel allows: . Members must end first.",
    "codeShown": "Code: too_many_members"
  },
  {
    "code": "update_pending",
    "textKey": "settings_changed",
    "text": "These members do not run with the saved settings: . Use Apply, or wait until it has finished.",
    "codeShown": "Code: update_pending"
  },
  {
    "code": "settings_changed",
    "textKey": "settings_changed",
    "text": "These members do not run with the saved settings: . Use Apply, or wait until it has finished.",
    "codeShown": "Code: settings_changed"
  },
  {
    "code": "spawn_policy_limit",
    "textKey": "spawn_policy_limit",
    "text": "The spawn settings exceed what the kernel allows: . Lower them, then accept a new baseline.",
    "codeShown": "Code: spawn_policy_limit"
  },
  {
    "code": "spawn_policy_outdated",
    "textKey": "baseline_outdated",
    "text": "The kernel does not have the current configuration of this Swarm. Accept a new baseline in the Shadow panel.",
    "codeShown": "Code: spawn_policy_outdated"
  },
  {
    "code": "definition_changed",
    "textKey": "baseline_outdated",
    "text": "The kernel does not have the current configuration of this Swarm. Accept a new baseline in the Shadow panel.",
    "codeShown": "Code: definition_changed"
  },
  {
    "code": "message_numbers_unreadable",
    "textKey": "message_numbers_unreadable",
    "text": "The message numbers of this Swarm cannot be read from its feed.jsonl. Keep a copy of the file before you repair it.",
    "codeShown": "Code: message_numbers_unreadable"
  },
  {
    "code": "message_numbers_exhausted",
    "textKey": "message_numbers_exhausted",
    "text": "The message numbers of this Swarm are used up. It cannot be switched.",
    "codeShown": "Code: message_numbers_exhausted"
  },
  {
    "code": "baseline_missing",
    "textKey": "baseline_outdated",
    "text": "The kernel does not have the current configuration of this Swarm. Accept a new baseline in the Shadow panel.",
    "codeShown": "Code: baseline_missing"
  },
  {
    "code": "comparison_missing",
    "textKey": "comparison_missing",
    "text": "Turn Shadow mode on and let the Swarm work, so that there is something to compare.",
    "codeShown": "Code: comparison_missing"
  },
  {
    "code": "comparison_unconfirmed",
    "textKey": "comparison_unconfirmed",
    "text": "Open the diagnostics in the Shadow panel and confirm the report.",
    "codeShown": "Code: comparison_unconfirmed"
  },
  {
    "code": "comparison_differs",
    "textKey": "comparison_differs",
    "text": "The kernel decided differently in: . This cannot be accepted here. Find the cause first.",
    "codeShown": "Code: comparison_differs"
  },
  {
    "code": "comparison_incomplete",
    "textKey": "comparison_incomplete",
    "text": "Not compared yet: . Compare them in Shadow mode, or accept each one when you confirm the report.",
    "codeShown": "Code: comparison_incomplete"
  }
] as const;
