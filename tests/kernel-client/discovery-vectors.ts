import { createHmac } from "node:crypto";
import { chmod, mkdir, open, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inspect } from "node:util";
import { expect, vi } from "vitest";
import { readDiscovery } from "../../server/kernel-client/discovery";
import { encodeFrame, PRE_AUTH_MAX } from "../../server/kernel-client/framing";
import { helloTranscript, type Hello } from "../../server/kernel-client/handshake";
import { unixTransport } from "../../server/kernel-client/transport";
import { fakeKernel, signedHello, token } from "./fake-kernel";
import type { Vector } from "./fixtures";

async function setup(discovery: Record<string, unknown>, options?: Parameters<typeof fakeKernel>[0]) {
  const fake = await fakeKernel({ ...options, discovery });
  // Preserve the fixture endpoint through discovery. Route successful fixture connections to the test socket.
  const connect = vi.fn<typeof unixTransport.connect>((_endpoint, signal) =>
    unixTransport.connect({ transport: "unix", path: fake.path }, signal));
  const makeClient = (overrides: Parameters<typeof fake.client>[0] = {}) =>
    fake.client({ transport: { connect }, ...overrides });
  return { ...fake, client: makeClient(), makeClient, connect };
}

async function rejectWithoutConnect(
  fixture: Awaited<ReturnType<typeof setup>>,
  kernelHome = fixture.home,
) {
  const client = kernelHome === fixture.home ? fixture.client : fixture.makeClient({ kernelHome });
  const error = await client.connect().catch((error: unknown) => error);
  expect(error).toMatchObject({ code: "kernel_unavailable" });
  expect(inspect(error)).not.toContain(fixture.discovery.discovery_secret);
  expect(fixture.connect).not.toHaveBeenCalled();
  expect(fixture.received).toHaveLength(0);
}

// Only the literal paths the discovery vectors use are mapped; anything else is a fixture bug.
function fixturePath(fixture: Awaited<ReturnType<typeof setup>>, path: string) {
  switch (path) {
    case "<kernel_home>":
      return fixture.home;
    case "<kernel_home>/discovery.json":
      return join(fixture.home, "discovery.json");
    case "<kernel_home>/discovery.target.json":
      return join(fixture.home, "discovery.target.json");
    case "<kernel_home>/alias":
      return join(fixture.home, "alias");
    default:
      throw new Error(`Unknown discovery fixture path ${path}`);
  }
}

function fixtureKernelHome(fixture: Awaited<ReturnType<typeof setup>>, path: string) {
  if (path === "<kernel_home>") return fixture.home;
  if (path === "<kernel_home>/alias") return join(fixture.home, "alias");
  // Keep the trailing separator: the client must normalise it before lstat.
  if (path === "<kernel_home>/alias/") return join(fixture.home, "alias") + "/";
  throw new Error(`Unknown discovery kernel home ${path}`);
}

async function applySetupOperations(
  fixture: Awaited<ReturnType<typeof setup>>,
  operations: Array<Record<string, string>>,
  validFileContent: Record<string, unknown>,
) {
  for (const operation of operations) {
    const path = operation.path ? fixturePath(fixture, operation.path) : undefined;
    const mode = operation.mode_octal ? parseInt(operation.mode_octal, 8) : 0o600;
    switch (operation.op) {
      case "chmod_dir":
        await chmod(path!, mode);
        break;
      case "write_file": {
        if (operation.content_ref !== "valid_file_content") {
          throw new Error(`Unknown discovery content_ref ${operation.content_ref}`);
        }
        await writeFile(path!, JSON.stringify(validFileContent), { mode });
        break;
      }
      case "remove":
        await rm(path!, { force: true });
        break;
      case "symlink":
        await symlink(fixturePath(fixture, operation.target!), path!);
        break;
      case "mkdir":
        await mkdir(path!, { mode });
        break;
      default:
        throw new Error(`Unknown discovery setup operation ${operation.op}`);
    }
  }
}

const discoveryCases: Record<string, (v: Vector) => Promise<void>> = {
  "discovery-valid-file": async v => {
    const fixture = await setup(v.input.file_content);
    const loaded = await readDiscovery(fixture.home);
    expect(loaded).toMatchObject({ endpoint: v.expected.endpoint, instanceId: v.expected.kernel_instance_id,
      versions: v.expected.versions });
    expect(loaded.secret).toHaveLength(v.expected.discovery_secret_bytes_len);
    await expect(fixture.client.connect()).resolves.toMatchObject({ instanceId: v.expected.kernel_instance_id });
    expect(fixture.connect.mock.calls[0][0]).toEqual(v.expected.endpoint);
  },
  "discovery-file-over-4096-bytes": async v => {
    for (const scenario of v.input.cases) {
      const fixture = await setup(v.input.base_valid_file);
      const contents = JSON.stringify(v.input.base_valid_file).padEnd(scenario.pad_trailing_ascii_space_to_bytes);
      expect(Buffer.byteLength(contents)).toBe(scenario.expected.byte_length);
      await writeFile(fixture.file, contents);
      if (scenario.expected.accept) await expect(fixture.client.connect()).resolves.toBeDefined();
      else await rejectWithoutConnect(fixture);
    }
  },
  "discovery-file-permissions-and-ownership": async v => {
    for (const scenario of v.input.cases) {
      const fixture = await setup(v.input.valid_file_content);
      for (const operation of scenario.setup_operations) {
        switch (operation.op) {
          case "create_dir":
            await chmod(fixture.home, parseInt(operation.mode_octal, 8));
            break;
          case "write_file":
          case "chmod":
            await chmod(fixture.file, parseInt(operation.mode_octal, 8));
            break;
          case "set_owner_uid_other_than_euid": {
            const { open: openActual } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
            vi.mocked(open).mockImplementationOnce(async (...args) => {
              const handle = await openActual(...args);
              const stat = handle.stat.bind(handle);
              vi.spyOn(handle, "stat").mockImplementationOnce(async () =>
                Object.assign(await stat(), { uid: (process.geteuid?.() ?? 0) + 1 }));
              return handle;
            });
            break;
          }
          default:
            throw new Error(`Unknown discovery setup operation ${operation.op}`);
        }
      }
      if (scenario.expected.accept) await expect(fixture.client.connect()).resolves.toBeDefined();
      else await rejectWithoutConnect(fixture);
    }
  },
  "discovery-filesystem-safety": async v => {
    for (const scenario of v.input.cases) {
      const fixture = await setup(v.input.valid_file_content);
      await applySetupOperations(fixture, scenario.setup_operations ?? [], v.input.valid_file_content);
      const kernelHome = scenario.kernel_home
        ? fixtureKernelHome(fixture, scenario.kernel_home)
        : fixture.home;
      if (scenario.expected.accept) {
        await expect(fixture.makeClient({ kernelHome }).connect()).resolves.toBeDefined();
      } else {
        await rejectWithoutConnect(fixture, kernelHome);
      }
    }
  },
  "discovery-stale-instance-id-proof-fails": async v => {
    const { discovery_file, running_kernel_context, steps } = v.input;
    const hello = steps[0].frame.params;
    const reply = steps[1].frame.result;
    const transcript = helloTranscript(hello, reply);
    const proof = (key: string) => createHmac("sha256", Buffer.from(key, "base64url")).update(transcript).digest("base64url");
    expect(proof(running_kernel_context.discovery_secret)).toBe(reply.proof);
    expect(proof(discovery_file.discovery_secret)).not.toBe(reply.proof);
    expect(discovery_file.pid).toBe(running_kernel_context.pid);

    const fixture = await setup(discovery_file, { hello(frame, connection) {
      const result = signedHello(frame.params as Hello, reply, running_kernel_context.discovery_secret);
      connection.reply({ id: frame.id, result });
    } });
    const error = await fixture.client.connect().catch((error: unknown) => error);
    expect(error).toMatchObject({ code: "kernel_unavailable" });
    expect(inspect(error)).not.toContain(discovery_file.discovery_secret);
    await fixture.received[0].closed;
    const sent = fixture.received[0].frames;
    expect(sent.slice(1)).toEqual(v.expected.client_frames_sent_after);
    const received = Buffer.concat(fixture.received[0].bytes);
    expect(received).toEqual(encodeFrame({ ...sent[0] }, PRE_AUTH_MAX));
    expect(received.includes(Buffer.from(token))).toBe(false);
  },
};

export async function runDiscoveryVector(v: Vector) {
  const messages = vi.fn();
  const spies = [
    vi.spyOn(console, "log").mockImplementation(messages),
    vi.spyOn(console, "info").mockImplementation(messages),
    vi.spyOn(console, "debug").mockImplementation(messages),
    vi.spyOn(console, "warn").mockImplementation(messages),
    vi.spyOn(console, "error").mockImplementation(messages),
  ];
  const files = v.input.cases?.map((entry: { file_content?: unknown }) => entry.file_content).filter(Boolean) ??
    [v.input.file_content, v.input.discovery_file].filter(Boolean);
  try {
    if (discoveryCases[v.id]) {
      await discoveryCases[v.id](v);
    } else if (files.length > 0 && v.expected.kernel_unavailable && v.expected.connect_attempted === false) {
      for (const file of files) await rejectWithoutConnect(await setup(file, { listen: false }));
    } else {
      throw new Error(`No discovery runner for ${v.id}`);
    }
    expect(messages).not.toHaveBeenCalled();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}
