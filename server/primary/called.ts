import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";

type Api = PluginHandlerContext["paseo"];
type Handler = (input: never, context: { paseo: Api }) => unknown;

/**
 * Paseo gives the plugin its API only with a call, so after a plugin start the delivery of switched Swarms has to wait for one.
 * Everything registered here reports each call. The report never delays the call, changes its result or fails it.
 */
export function reportCalls(server: PluginServerContext, called: (paseo: Api) => void): PluginServerContext {
  const report = (paseo: Api) => {
    try { called(paseo); }
    catch (error) { console.warn(`The kernel delivery was not checked: ${String(error)}`); }
  };
  const reporting = (handler: Handler): Handler => (input, context) => {
    try { return handler(input, context); }
    finally { report(context.paseo); }
  };
  /** The tools of this plugin among those that a session gets. */
  const reportingTools = (handler: Handler): Handler => async (input: { request: { tools: object[] } }, context) => {
    const opened = await handler(input as never, context) as { tools: { execute(input: unknown, context: unknown): unknown }[] } | undefined;
    if (!opened) return opened;
    return { ...opened, tools: opened.tools.map(tool => input.request.tools.includes(tool) ? tool : { ...tool, execute: reporting((value, call) => tool.execute(value, call)) }) };
  };
  return Object.assign(Object.create(server) as PluginServerContext, {
    handle: (contract: never, handler: Handler) => server.handle(contract, reporting(handler) as never),
    addHook: (name: never, handler: Handler) => server.addHook(name, reporting(name === "agent.open.before" ? reportingTools(handler) : handler) as never),
  });
}
