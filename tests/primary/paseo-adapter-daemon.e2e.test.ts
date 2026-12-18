// Check A of docs/phase3-activation.md in the swarm-kernel repository: what only a running Paseo daemon can prove about the kernel adapters.
// It sends about six short prompts, so it COSTS TOKENS. With CHECK_A_RESTART=1 it also RESTARTS THE DEVELOPMENT DAEMON
// once. Run it only with the human's consent for both, and for the named provider and model:
//
//   PASEO_HOME="$HOME/.paseo-dev" PASEO_CHECK_A=1 CHECK_A_PROVIDER=<provider> CHECK_A_MODEL=<model> \
//     npx vitest run tests/primary/paseo-adapter-daemon.e2e.test.ts
//
// Optional: CHECK_A_MODE=<mode>. Set CHECK_A_RESTART=1 for one provider only. The queue belongs to the daemon and not
// to the provider, so one restart is enough, and every other run reports that fact as skipped. CHECK_A_TOKENS=<n> ends
// the run once that much input is counted (default 250000). A provider that fails before its first answer is "not
// checked". If its timeline does not keep the message ID, the facts that need it are not proved and the others are
// still checked. The check stops at the first unexpected result and archives everything that it created.
import { createPaseoClient, type PaseoClient } from "@getpaseo/client";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { describe, it } from "vitest";
import type { Intent, NativeIntentCommand } from "../../server/primary/intent-executor";
import type { NativeMessageCommand } from "../../server/primary/message-executor";
import { PaseoAdapter, type SwarmView } from "../../server/primary/paseo-adapter";
import { MEMBER_LABEL, TEAM_LABEL } from "../../shared/research-team";
import { nodeId, suffix, swarmId } from "../kernel-client/fake-kernel";

const enabled = process.env.PASEO_CHECK_A === "1";
/** Fixed, so that no setting can point this at the production daemon. */
const url = "ws://127.0.0.1:6768/ws";
const devHome = join(homedir(), ".paseo-dev");
const declaredHome = (globalThis as { paseoTestHomeSetup?: { inheritedHome?: string } }).paseoTestHomeSetup?.inheritedHome;
const { CHECK_A_PROVIDER: provider, CHECK_A_MODEL: model, CHECK_A_MODE: modeId } = process.env;
const withRestart = process.env.CHECK_A_RESTART === "1";
const tokenLimit = Number(process.env.CHECK_A_TOKENS ?? 250_000);
const run = promisify(execFile);

const facts = {
  unknown: "An unknown session ID reads as gone, not as an error",
  idle: "A send to an idle session is accepted, and the timeline then shows the delivery ID",
  queued: "A send during a turn waits in the queue under its delivery ID, and the session reads as running",
  once: "The same delivery ID and text sent again arrives once",
  restart: "A queued message survives a daemon restart and arrives once",
  archived: "An archive shows on the next read, and a second archive changes nothing",
  refused: "The adapter refuses an archived session without sending",
  reopened: "A plain send to an archived session reopens it (the known race)",
  cleared: "Archiving clears the queue, so a waiting message shows in neither place",
} as const;
type Fact = keyof typeof facts;

describe.skipIf(!enabled)("Check A: the Paseo adapters against the development daemon", () => {
  it("proves each fact, or stops at the first one that fails", async () => {
    if (!provider || !model) throw new Error("Set CHECK_A_PROVIDER and CHECK_A_MODEL to the values that the human approved.");
    if (!declaredHome || await realpath(resolve(declaredHome)) !== await realpath(devHome)) throw new Error(`Set PASEO_HOME to ${devHome}.`);
    const proved = new Set<Fact>();
    const skipped = new Map<Fact, string>(withRestart ? [] : [["restart", "no restart in this run"]]);
    const prove = (fact: Fact, ok: boolean, seen?: unknown) => {
      if (!ok) throw new Error(`Not proved: ${facts[fact]}. Seen: ${JSON.stringify(seen)}`);
      proved.add(fact);
      console.info(`proved      ${facts[fact]}`);
    };
    const connect = async () => {
      const client = createPaseoClient({ url, reconnect: { enabled: false }, connectTimeoutMs: 10_000, clientId: `check-a-${Date.now()}` });
      await client.connect();
      return client;
    };
    const until = async (label: string, check: () => Promise<boolean>, timeoutMs = 180_000) => {
      for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await sleep(250)) if (await check()) return;
      throw new Error(`Timed out while waiting for ${label}.`);
    };

    let api: PaseoClient = await connect();
    const root = await realpath(await mkdtemp(join(tmpdir(), "paseo-check-a-")));
    const teamId = `check-a-${Date.now().toString(36)}`;
    const agentIds: string[] = [];
    let workspaceId: string | undefined;
    let turns = 0;
    let answered = false;
    let tokens = 0, seen = "";
    try {
      const assertAlone = async () => {
        const busy = (await api.agents.list({ filter: { includeBackground: true } })).entries.filter(({ agent }) =>
          !agent.archivedAt && agent.status !== "closed" && !agentIds.includes(agent.id));
        if (busy.length) throw new Error(`The development daemon runs other sessions: ${busy.map(({ agent }) => agent.id).join(", ")}.`);
      };
      await assertAlone();
      execFileSync("git", ["init", "-q", root]);
      workspaceId = (await api.workspaces.create({ title: teamId, source: { kind: "directory", path: root } })).id;
      for (const memberId of ["lead", "worker"]) {
        agentIds.push((await api.workspaces.ref(workspaceId).agents.create({
          config: { provider: `${provider}/${model}`, ...(modeId && { modeId }), systemPrompt: "Answer directly and briefly. Never use a tool." },
          title: memberId, labels: { [TEAM_LABEL]: teamId, [MEMBER_LABEL]: memberId },
        })).id);
      }
      const [lead, worker] = agentIds as [string, string];
      const session = (index: number) => ({ session_id: `sess_${suffix.slice(0, -1)}${index}`, epoch: 1 });
      const view: SwarmView = { policyRevision: 1, placementRevision: 1, projectRef: "check-a", workspaceRef: workspaceId, members: [
        { memberId: "lead", session: session(1), binding: { agentId: lead, provider } },
        { memberId: "worker", session: session(2), binding: { agentId: worker, provider } },
      ] };
      let members = view.members;
      const open = () => new PaseoAdapter(api as never, teamId, { view: async () => ({ ...view, members }), created: async () => new Map() });
      let adapter = open();
      const ref = (id = worker) => api.agents.ref(id);
      const agent = async () => (await ref().refresh())?.agent;
      const idle = async () => {
        await until("an idle session", async () => {
          const current = await agent();
          if (current?.status === "error") throw new Error(`The session failed: ${current.lastError ?? "provider error"}`);
          return current?.status === "idle" && !(await ref().queue.list()).items.length;
        });
        // Providers report one turn or the whole session, with or without cached input. Adding up every report never counts too little.
        const usage = (await agent())?.lastUsage;
        const shown = JSON.stringify(usage ?? null);
        if (shown === seen) return;
        seen = shown;
        const { inputTokens: input = 0, cachedInputTokens: cached = 0 } = usage ?? {};
        tokens += input + cached;
        console.info(`            usage after ${turns} prompts: ${shown}`);
        if (tokens > tokenLimit) throw new Error(`The token limit is reached: ${tokens} of ${tokenLimit}.`);
      };
      const occupancy = async () => (await adapter.occupancy()).find(item => item.session.session_id === session(2).session_id)?.state;
      const deliveryId = (index: number) => `dlv_${suffix.slice(0, -1)}${index}`;
      // No kernel takes part in this check, so nothing can replace this worker.
      const confirm = async () => {};
      const message = (index: number, body: string) => ({ delivery_id: deliveryId(index),
        recipient: { member_id: "worker", session: session(2), binding: { kind: "paseo", agent_id: worker } },
        message: { message_id: { swarm_id: swarmId, origin_node: nodeId, origin_seq: index }, from_member_id: "lead", to_member_id: "worker",
          thread_id: "check-a", summary: `Check ${index}`, body } }) as NativeMessageCommand;
      const short = "Reply with the single word: ok";
      const long = "Write the numbers from 1 to 400, one on each line, and nothing else.";
      const deliver = async (index: number, body: string) => {
        turns++;
        if (!await adapter.messages.verify(message(index, body))) throw new Error("The adapter refused a session that fits.");
        return adapter.messages.send(message(index, body), confirm);
      };
      const arrivals = async (id: string) => (await ref().timeline.refetch({ direction: "tail", limit: 400 })).entries.filter(({ item }) =>
        (item.type === "user_message" && (item.clientMessageId === id || item.messageId === id)) ||
        (item.type === "tool_call" && item.callId === `paseo-agent-message:${id}`)).length;
      const running = () => until("a running turn", async () => (await agent())?.status === "running", 60_000);

      await idle();
      const unknownId = "00000000-0000-4000-8000-000000000000";
      prove("unknown", await ref(unknownId).refresh() === null);

      const first = await deliver(1, short);
      await until("the first delivery in the timeline", async () => await adapter.findDelivery(worker, deliveryId(1)) === "timeline", 60_000).catch(() => {});
      const place = await adapter.findDelivery(worker, deliveryId(1));
      await idle();
      answered = true;
      const kept = place === "timeline";
      if (kept || first.kind !== "handed_off") prove("idle", kept && first.kind === "handed_off", { first, place });
      else {
        console.info(`not proved  ${facts.idle}. Seen: ${JSON.stringify({ first, place })}`);
        for (const fact of ["once", "restart"] as const) if (!skipped.has(fact)) skipped.set(fact, "the timeline does not keep the message ID");
      }

      await deliver(2, long);
      await running();
      const second = await deliver(3, short);
      const waiting = { second, place: await adapter.findDelivery(worker, deliveryId(3)), occupancy: await occupancy() };
      prove("queued", second.kind === "handed_off" && waiting.place === "queue" && waiting.occupancy === "running", waiting);
      if (!kept) await idle();
      else {
        const again = await adapter.messages.send(message(3, short), confirm);
        await idle();
        // Repeat it once more after it has arrived.
        const late = await adapter.messages.send(message(3, short), confirm);
        await sleep(3_000);
        await idle();
        const count = await arrivals(deliveryId(3));
        prove("once", count === 1, { again, late, count });
      }

      if (withRestart && kept) {
        await deliver(4, long);
        await running();
        await deliver(5, short);
        const beforeRestart = await adapter.findDelivery(worker, deliveryId(5));
        if (beforeRestart !== "queue") throw new Error(`The message was not waiting before the restart: ${beforeRestart}.`);
        await assertAlone();
        await api.close();
        console.info("restarting the development daemon");
        await run("paseo", ["--home", devHome, "daemon", "restart"], { timeout: 300_000 });
        await until("the restarted daemon", () => connect().then(next => { api = next; return true; }, () => false), 120_000);
        adapter = open();
        await until("the message after the restart", async () => await arrivals(deliveryId(5)) > 0).catch(() => {});
        await idle();
        const afterRestart = await arrivals(deliveryId(5));
        prove("restart", afterRestart === 1, { afterRestart });
      }

      // The kernel has ended the member, so no current session is bound any more.
      const intent = { intent_id: `int_${suffix}`, swarm_id: swarmId, kind: "archive", member_id: "worker", origin: "terminate", replay_key: "check-a",
        expected_session: session(2), binding: { kind: "paseo", agent_id: worker }, state: "dispatching", lease_epoch: 1, outcome_unknown: false,
        issued_at_ms: 1, expires_at_ms: 2 } as Intent;
      const archive = { intent, requestKey: "check-a", fingerprint: "check-a", target: { policyRevision: 1, placementRevision: 1, projectRef: "check-a" } } as NativeIntentCommand;
      members = view.members.slice(0, 1);
      const ended = await adapter.intents.execute(archive);
      const archivedAt = (await agent())?.archivedAt;
      const repeated = await ref().archive().then(() => "accepted", error => `refused: ${String(error)}`);
      const still = await adapter.intents.execute(archive);
      prove("archived", ended.kind === "done" && !!archivedAt && still.kind === "done" && !!(await agent())?.archivedAt, { ended, archivedAt, repeated, still });
      console.info(`            a second archive call was ${repeated}`);

      members = view.members;
      const allowed = await adapter.messages.verify(message(6, long));
      const refused = await adapter.messages.send(message(6, long), confirm);
      prove("refused", !allowed && refused.kind === "refused" && !!(await agent())?.archivedAt, { allowed, refused });

      turns++;
      await ref().send(long, { sourceAgentId: lead, activeTurnBehavior: "queue", messageId: deliveryId(7) });
      await running();
      prove("reopened", !(await agent())?.archivedAt);
      // This message never runs, because the archive removes it.
      const last = await adapter.messages.send(message(8, short), confirm);
      const lastPlace = await adapter.findDelivery(worker, deliveryId(8));
      if (lastPlace !== "queue") throw new Error(`The last message was not waiting: ${JSON.stringify({ last, lastPlace })}.`);
      members = view.members.slice(0, 1);
      const closed = await adapter.intents.execute(archive);
      const left = { closed, place: await adapter.findDelivery(worker, deliveryId(8)), archivedAt: (await agent())?.archivedAt };
      prove("cleared", closed.kind === "done" && left.place === undefined && !!left.archivedAt, left);
    } finally {
      for (const fact of Object.keys(facts) as Fact[]) {
        if (proved.has(fact)) continue;
        const why = skipped.get(fact);
        console.info(!answered ? `not checked ${facts[fact]}` : why ? `skipped     ${facts[fact]} (${why})` : `not proved  ${facts[fact]}`);
      }
      const usage = await api.agents.ref(agentIds[1] ?? "none").refresh().then(found => found?.agent.lastUsage, () => undefined);
      console.info(`prompts sent: ${turns}; usage that Paseo reported last: ${JSON.stringify(usage ?? null)}; input tokens counted: ${tokens}`);
      // The daemon may be down after a failed restart, so report what is left instead of hiding the first error.
      if (workspaceId) {
        await api.agents.list({ filter: { labels: { [TEAM_LABEL]: teamId }, includeBackground: true } })
          .then(page => Promise.all(page.entries.filter(({ agent }) => !agent.archivedAt).map(({ agent }) => api.agents.ref(agent.id).archive())))
          .then(() => api.workspaces.archive(workspaceId!))
          .catch(error => console.error(`Clean up Workspace ${workspaceId} in Paseo by hand: ${String(error)}`));
      }
      await api.close().catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  }, 1_800_000);
});
