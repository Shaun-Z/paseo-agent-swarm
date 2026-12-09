> **Channel notice (verifier):** `team_send_message` and `send_agent_prompt` are available in this harness, so this `REPORT` is delivered to the Lead and integration-dev directly and also stored here as the P1-4 verification record.

## REPORT — 2026-12-08 (TASK P1-4, TypeScript kernel client)

- **Related Task**: `P1-4` (re: `#67`, delta requested in `#69` for the QUESTION-10/11 rulings in `283f15f`)
- **Owner**: `verifier` (Security Verifier)
- **Subject**: `server/kernel-client/` (7 modules) and `tests/kernel-client/` (6 files, 199 tests), plus the `ajv` devDependency. Not wired into the plugin yet.
- **Verification Status**: **Passed** for the client implementation against protocol `0.1-draft` at `283f15f` and SPEC §11 as ruled in QUESTION-10/11. One documentation defect in `SPEC §9` (not client code) and one known platform gap (Windows discovery) are reported below; neither changes the client verdict.
- **Snapshot verified** (working tree of `com-kernel`, 2026-12-08 19:55:30 –0700; integration-dev's `283f15f` delta landed at 19:55:08–19:55:30 while this review was starting, so all runs below used the post-delta files):

  | File | SHA-256 |
  |------|---------|
  | `server/kernel-client/discovery.ts` | `cb7d7f2bee97b2f2972239adfaa26c76a9b45f2a695c5bc9cdc1970cf577fce8` |
  | `server/kernel-client/framing.ts` | `8bfe3287731ddeda3ceaf684225da9bf778aa35a66e159622e483aaa6e5dd7d8` |
  | `server/kernel-client/handshake.ts` | `bf6f06a6be150287a79375c1f26aeed0665e29a4d0c39b96b781e4732b4e048d` |
  | `server/kernel-client/connection.ts` | `d71f06fc9f64630a33d195bec698daafbf8d0c75829497445e41c00cfdb0b2fc` |
  | `server/kernel-client/errors.ts` | `55b11831d280b769be2cf38bef0a34938d6d809cda3597425a544a36433657e8` |
  | `server/kernel-client/transport.ts` | `9584beb4615e57c2a8a2a16876ecac4dbef3eb61853503774941bdd3ac4bc158` |
  | `server/kernel-client/index.ts` | `f16463d7aa8198befd417000d19ddab67c781a9db960346ac7fc655e0fe0ad8d` |
  | `tests/kernel-client/client.test.ts` | `57b5bdd8755c1dced412ffa2e58393b7558c6064c56c849b1b8dc1d2b9f22c14` |
  | `tests/kernel-client/discovery-vectors.ts` | `6db8ca057d1887894c21de055ce7e213af56eb8a5c31bc686eaa8cb74cadb5f3` |
  | `tests/kernel-client/fake-kernel.ts` | `a9d419c3163ccc048c30ca4c94170204ece039f3b44d0aa3427823a989766a3d` |
  | `tests/kernel-client/fixtures.ts` | `10082fc0ae8021c9f6f502b295a7adb1b203fe13d1cfd18d6bbe52ef67e73295` |
  | `tests/kernel-client/schema.test.ts` | `e6c5db422f6773d48fd9f12516b7b0b1b4fa1db43bb3c60e5b03c101d243f94e` |
  | `tests/kernel-client/vectors.test.ts` | `b01c49e56f78cea4ec9d69e12c754bb5ce638a5da498f7e93f37f1c7dac1f69b` |

- **Normative sources read**: `kernel/protocol/SPEC.md` (0.1-draft at `283f15f`), all JSON Schemas under `kernel/protocol/schema/` (`283f15f`), ADR `034149`–`034153` as amended by `33e30a2` / accepted at `b5db3c7`, ADR `261208-014704`, `kernel/docs/threat-model.md` (`c8d6745`: `ATK-001`–`ATK-019`, `V1-SEC-01`–`V1-SEC-18`), and Lead rulings `#25`, `#42`, `#47`, `#49`, QUESTION-10/11 (`283f15f`).

---

### Acceptance criteria coverage

1. **Framing (`SPEC §3`, ADR 034150 §4)** — `framing.ts`.
   - `L = 0` and `L` above the limit rejected *before* payload allocation (`FrameDecoder.push` validates `readUInt32BE` against the current limit; `framing-*` vectors assert no `Buffer.allocUnsafe` on rejection).
   - Pre-auth limit 16384 while `hello`/`auth` are in flight, switched to the negotiated `max_frame` only in the `auth` result callback (`connection.activate`). Coalesced auth-result + event bytes are decoded with the correct limit for each frame (test: "handles event and auth result frames coalesced in one read").
   - Outgoing frames: `serializeObject` budgets the *encoded* UTF-8 length, including JSON escaping, and rejects before writing; depth > 32, non-plain objects, NUL, lone surrogates and noncharacters are rejected. I-JSON escapes cannot be smuggled through `body` (test: "rejects lone surrogates and noncharacters before sending a request").
   - Truncated header/payload on EOF is `protocol_error` and is not retried (test: "rejects a partial response on EOF without retrying it").

2. **Envelope and errors (`SPEC §4`, `§6`)** — `connection.receive`, `errors.ts`.
   - Requests use a monotonic connection-local `id`; out-of-order replies are correlated (test: "correlates out-of-order replies and applies an in-flight bound"). An unmatched `id`, a response carrying both/neither of `result`/`error`, an extra envelope member, an event before authentication, an unknown event name, or a hello result with unsorted capabilities all close the connection with `protocol_error` (my direct probes reproduced each).
   - All 12 wire error codes map to the schema set; `busy` requires `data.retry_after_ms` (surfaced as `retryAfterMs`), `unsupported_version` requires `data.supported` (surfaced as `supportedVersions`), any other code with `data` is `protocol_error`. Peer `message` text is validated (1–1024 bytes, no C0/C1) and then **replaced** with a fixed English string, so kernel text/credentials cannot leak into diagnostics.
   - Pre-auth errors close the stream; `errors-*` vectors assert `frames` after the failing reply and socket closure.

3. **Handshake and authentication (`SPEC §5`, ADR 034150 §2)** — `handshake.ts`, `index.ts`.
   - Mandatory order: `hello` (versions, role, capabilities, 32-byte base64url `client_nonce`) → verify → `auth {token}`. No credential is sent before step 3; the token never appears in `hello` (vector asserts the wire bytes do not contain the token).
   - Verification order is exactly instance → version → proof; the proof comparison is `timingSafeEqual`; the transcript is the ruled `F(...)‖L(...)‖u32be(max_frame)` encoding (golden vector `handshake-valid-proof-and-auth` reproduces the Lead's HMAC).
   - The client never sends the reserved `delegated` credential; `session`/`observer` roles can be offered in `hello` but a successful `auth` result for them is refused (`readAuth` requires driver/operator).
   - Client-side handshake deadline (default 5000 ms) covers discovery, connect, hello and auth; a silent peer and an injected transport that never settles both time out (tests).

4. **Message submission and client-side limits (`SPEC §3.5`, `§7.1`)** — `index.ts` `validateMessage`, `readSendResult`.
   - `idempotency_key` is 1–128 printable ASCII; `summary`/`thread_title` are checked in UTF-8 bytes with no C0/C1; `body` is checked in UTF-8 bytes with no NUL. Boundary vectors (`message-send-field-utf8-byte-and-control-limits`) pass, including the local pre-send frame-overflow rejection with a small negotiated `max_frame`.
   - `message.send` retries **at most once**, only on `kernel_unavailable`/`request_timeout`, only inside 60 s, only after reconnecting to the same `node_id` and principal id, and with the original parameter snapshot and idempotency key (tests: "retries a timed-out send once and preserves the original request snapshot", "refuses to retry a send against a different node identity", "does not retry methods without the message submission contract"). `busy` surfaces `retryAfterMs` and is not retried.
   - `message.send.result` is validated as `{message_id, delivery_id, state:"admitted", duplicate}` before returning.

5. **Events (`SPEC §9`, `schema/events.json`)** — `connection.readEvent`.
   - `delivery.available` must carry `{}`; `message.state` must carry a well-formed `message_id`, `delivery_id`, a 0.1 delivery state (`consumed` excluded) and a boolean `outcome_unknown`. The client cannot send events: any method name outside the 12 RPC methods is refused locally with `invalid_params` (vector `driver-events-envelope-and-scoping`).

6. **Discovery (`SPEC §11`, QUESTION-10/11)** — `discovery.ts`, `transport.ts`.
   - Unix kernel home: `lstat` after lexical normalisation; must be a real directory (a symlink, including one with a trailing slash, is refused), owned by the effective UID, with `mode & 0o077 == 0`. Ancestors are not checked.
   - `discovery.json` opened `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`; `fstat` on the descriptor requires a regular file, euid owner, no group/other bits, `size <= 4096`; at most 4097 bytes are read, so a file that grows after `fstat` is still refused. Any failure is `kernel_unavailable` with no connection attempt.
   - `format` must be `1`; unknown members, unknown format, `relative`/non-absolute `unix` paths, a non-array/duplicate/empty `versions`, a non-positive or > 2^32−1 `pid`, and a non-canonical 32-byte base64url secret are all `kernel_unavailable`. `endpoint` is a strict tagged union; `unix.path` excludes all C0/C1 controls (`U+0000`–`U+001F`, `U+007F`–`U+009F`) and is capped at 1024 code points; `named_pipe` is refused on Unix.
   - The discovery secret is never logged and never appears in error objects (vector + console spies). The transport connects only to the absolute Unix socket path from the file; overlong socket paths are refused before `createConnection`; there is no TCP path.
   - Direct tests added by integration-dev for the `283f15f` delta are present and pass: symlinked discovery file, symlinked kernel home (with and without trailing slash), `0750` kernel home, non-regular discovery file, and `U+0000/U+001F/U+007F/U+009F` in `endpoint.path`.

7. **Conformance vector runner (`SPEC §10`)** — `tests/kernel-client/vectors.test.ts`, `fixtures.ts`.
   - All 110 vectors under `kernel/protocol/vectors/` are loaded; the runner asserts unique IDs, splits 44 `client`/`both` from 66 `kernel`, and fails on any client/both vector without a runner (no silent skips). Every `client`/`both` vector passes.
   - `schema.test.ts` compiles all 10 schema files with `ajv@8.20.0` and validates every vector payload, discovery payload, event, and the positive/negative boundary fixtures against the schemas (including C0/C1 rejection on both discovery endpoint variants).
   - `ajv` is a devDependency only (`node_modules/ajv` `dev: true`, `8.20.0`), so `paseo-plugin.json`'s `npm ci --omit=dev --ignore-scripts` still installs only `yaml`. No production import of `ajv`.

8. **No plugin behaviour change (DoD #6)** — `index.server.ts` / `index.client.tsx` contain no reference to `server/kernel-client`; nothing under `client/` or `index.*` imports it. The existing swarm path is untouched.

---

### Abuse cases covered (threat-model mapping)

| Abuse case (`ATK`/`V1-SEC`) | Where verified |
|---|---|
| Oversized / flooding frames and queues (`ATK-009`, `ATK-010`, `V1-SEC-13`) | framing vectors; `MAX_PENDING_REQUESTS=16`; write-queue byte cap; discovery 4096/4097; `message-send-queue-backpressure-busy` |
| Local IPC reachability / permissions (`ATK-011`, `V1-SEC-02`, `V1-SEC-18`) | discovery home/file ownership+mode, `O_NOFOLLOW`, non-regular-file and symlink refusals, C0/C1 endpoint exclusion, absolute-path-only transport, no network transport, named pipe refused |
| Forged message envelopes / header injection (`ATK-001`, `V1-SEC-01`) | `summary`/`thread_title` C0/C1 rejection, NUL ban, encoded-length budgeting, I-JSON rejection of lone surrogates/noncharacters |
| Replayed or duplicated delivery (`ATK-006`, `V1-SEC-07`, `V1-SEC-10`) | idempotency-key retry vector, single transport retry with the original snapshot, same-node/principal check, partial reply on EOF is *not* retried |
| Spoofed sender / stale or foreign kernel (`ATK-002` client side, `V1-SEC-12`) | instance-id check before version/proof, HMAC proof in constant time, token only after proof, stale-instance and bad-proof vectors, secret never logged |
| Read-ACL leaks (`ATK-015`, `V1-SEC-14`) | transport only; `message.state` scoping stays kernel-side; client refuses to emit events; feed/read RPCs are not part of P1-4 |
| Crash/restart mid-delivery (`ATK-016`) | kernel-side; client reconnect re-reads discovery, re-handshakes and only retries `message.send` with the same idempotency key |

---

### Platforms and commands run

- Platform: `Linux raspi5 6.12.75+rpt-rpi-2712 #1 SMP PREEMPT Debian 1:6.12.75-1+rpt1~bookworm (2026-03-11) aarch64`; Node `v26.14.0`; vitest `4.1.12`.
- `npm run typecheck` → exit 0.
- `npx vitest run tests/kernel-client` → **199 passed / 199**, repeated 3× with identical results; 44 client/both vectors run, 66 kernel-only skipped.
- `npx vitest run --maxWorkers=2` (whole repo) → first run **1719 passed | 21 skipped | 2 failed**, immediate re-run **1721 passed | 21 skipped | 0 failed**. The two first-run failures were in React/jsdom UI files under parallel load (see D3); the kernel-client files were green in both runs.
- MacOS, Windows, x86_64 and all Rust targets: **not verified here**. The client is unverified on non-Linux platforms.

---

### Defects and observations

- **D1 (Minor, documentation — owner: Lead; not client code).** `SPEC §9:326` declares `message.state` params as `{message_id, delivery_id, state}`, but `schema/events.json` (`message.state.params`) requires `outcome_unknown`, and the vector `driver/events-envelope-and-scoping.json` plus the client enforce it. If the kernel implemented §9 literally, this client (and the transport itself) would reject every `message.state` event with `protocol_error` and close the connection. Fix SPEC §9 to include `"outcome_unknown": <bool>`. No code change requested.
- **D2 (Risk, known platform gap — no action for phase 1).** `discovery.ts` skips the Windows owner-SID/ACL verification that `SPEC §11` requires for Windows; the code comment records this. Because `named_pipe` remains reserved (`readEndpoint` refuses it) and `unixTransport.connect` refuses on `win32`, a Windows client currently fails closed with `kernel_unavailable` and never connects, so there is no security regression today. This must be implemented together with the platform crate before Windows is claimed.
- **D3 (Flakes, unrelated to P1-4).** In the first full parallel run, 2 tests in 2 UI files failed. The failing snippet is at `tests/task-041-drafter-ui.test.tsx:336-340` (`research.goal` input → `drafter.hint`); the run's `tail` truncated the other name. Both the drafter/guided-create UI files and `tests/task-044-brief-ui.test.tsx` pass in isolation (`20/20`), and the immediate full re-run passed **1721/1721**. The kernel client shares no state with the React/jsdom UI tests, and the only dependency change is a dev-only `ajv`. Classified as pre-existing parallel-load flakiness, not a P1-4 regression; not investigated further here.
- **Observation (Low, not a defect).** `readEndpoint` refuses C0/C1 but accepts lone surrogates and noncharacters (the schema pattern also permits them). The discovery file is node-local and writable only by the same UID; the transport then fails closed with `kernel_unavailable`. No security impact; tightening is optional if the schema owner wants I-JSON parity.
- No defects were found in the client's framing, handshake, error, event, retry, discovery or pre-send-limit logic. My direct adversarial probes — lone surrogate/noncharacter path, 1024- vs 1025-code-point path, fractional/oversized `pid`, unmatched reply id, event before auth, unsorted hello capabilities, `max_frame` 16383/16384, response with an extra envelope member, unknown event name, overlong socket path — all produced the specified accept/`protocol_error`/`kernel_unavailable` outcomes.

---

### Coverage gaps / risks

- Kernel-only vectors (66/110) are not exercised here; kernel-dev's P1-5 suite owns them.
- The Windows discovery path, macOS runtime directory, and real named pipes are unverified (no platform crate yet).
- A same-UID process that can write the kernel home can still read the 0600 discovery secret and race the home between `lstat` and `open`; this is the accepted `R1` limitation (no same-UID cryptography), not a client defect. The kernel-side `SO_PEERCRED`/owner checks remain the real boundary.
- `authoritative mode` error handling (fail closed on `kernel_unavailable`) is a later integration concern; P1-4 supplies the typed `kernel_unavailable` error but the plugin does not consume it yet.
- `npm ci --omit=dev` was not re-run (lock file marks `ajv` and its transitive deps `dev: true`; `npm ls ajv` resolves `8.20.0`), so the "production install stays `yaml`-only" claim is code/lock inspection, not an executed install.

---

### Recommended next action

- integration-dev: no changes required for P1-4; send `REVIEW_REQUEST` to the Lead.
- Lead: fix `SPEC §9:326` (`outcome_unknown`) in the next SPEC commit; keep the Windows ACL reader as an explicit TODO tied to the platform crate.
- verifier (follow-up, low priority after this report): add the P1-3d discovery vectors (symlinked discovery file, symlinked/`0750` kernel home, non-regular file, NUL/C0/C1 in `endpoint.path`, lone surrogate/noncharacter observation) so both the Rust kernel and this client run the same cases.
