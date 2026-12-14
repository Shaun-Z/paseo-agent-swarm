import type { PluginServerContext } from "@getpaseo/plugin/server";
import { expect, it, vi } from "vitest";
import { reportCalls } from "../../server/primary/called";

type Call = (input: unknown, context: unknown) => unknown;
const paseo = { name: "paseo" };

function setup(called: (paseo: unknown) => void = () => {}) {
  const calls = new Map<string, Call>(), report = vi.fn(called);
  const plugin = { handle: (name: string, handler: Call) => { calls.set(name, handler); }, addHook: (name: string, handler: Call) => { calls.set(name, handler); return "remove"; },
    registerSettings: () => "settings", notifications: "notifications" };
  const server = reportCalls(plugin as unknown as PluginServerContext, report) as unknown as typeof plugin;
  return { calls, report, server, call: (name: string, input: unknown = {}) => calls.get(name)!(input, { paseo }) };
}

it("reports a call without waiting for it, and gives back exactly what the handler gave", async () => {
  const { report, server, call } = setup();
  let finish = (_: string) => {};
  const slow = new Promise<string>(resolve => { finish = resolve; });
  server.handle("slow", () => slow);
  server.handle("now", input => input);
  expect(server.addHook("agent.turn.after", () => slow)).toBe("remove");
  expect(call("slow")).toBe(slow);
  expect(report.mock.calls).toEqual([[paseo]]);
  const input = {};
  expect(call("now", input)).toBe(input);
  expect(call("agent.turn.after")).toBe(slow);
  expect(report).toHaveBeenCalledTimes(3);
  finish("done");
  expect([server.registerSettings(), server.notifications]).toEqual(["settings", "notifications"]);
});

it("keeps its own error away from the call, and the error of the call as it is", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { report, server, call } = setup(() => { throw new Error("delivery"); });
  server.handle("fine", () => "result");
  server.handle("throws", () => { throw new Error("handler"); });
  server.handle("rejects", async () => { throw new Error("later"); });
  expect(call("fine")).toBe("result");
  expect(() => call("throws")).toThrow("handler");
  await expect(call("rejects")).rejects.toThrow("later");
  expect(report).toHaveBeenCalledTimes(3);
  expect(warn).toHaveBeenCalledTimes(3);
  warn.mockRestore();
});

it("reports the calls of the tools that the plugin adds to a session, and leaves other tools alone", async () => {
  const { report, server, call } = setup();
  const other = { name: "other", execute: vi.fn() }, own = { name: "own", description: "text", execute: vi.fn(() => "sent") };
  server.addHook("agent.open.before", async input => ({ ...(input as { request: object }).request, env: { A: "1" }, tools: [other, own] }));
  const opened = await call("agent.open.before", { request: { tools: [other] } }) as { env: object; tools: (typeof own)[] };
  expect(opened).toMatchObject({ env: { A: "1" }, tools: [{ name: "other" }, { name: "own", description: "text" }] });
  expect(opened.tools[0]).toBe(other);
  report.mockClear();
  const context = { paseo, agent: { id: "a" } };
  expect((opened.tools[1]!.execute as Call)("input", context)).toBe("sent");
  expect(own.execute).toHaveBeenCalledWith("input", context);
  expect(report.mock.calls).toEqual([[paseo]]);
  server.addHook("agent.open.before", async () => undefined);
  expect(await call("agent.open.before", { request: { tools: [other] } })).toBeUndefined();
});
