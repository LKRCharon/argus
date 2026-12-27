import { z } from "zod";
import { tool } from "./schema";
import type { Workbench } from "./workbench";

const selection = z.object({
  revision: z.string().regex(/^[a-f0-9]{64}$/), tool, id: z.string().uuid(), scope: z.string().uuid().optional(),
}).strict();

// Only the GUI parent holds this pipe. The browser token stays out of subsequent
// messages. No CLI invocation, direct config writes, route creation or file paths.
export function menuSnapshot(desk: Workbench) {
  const { state, revision } = desk.vault.load();
  const gateway = state.gateway;
  const routes = [
    ...Object.entries(gateway?.links ?? {}).map(([tool, link]) => ({ tool, current: link.profile })),
    ...(gateway?.scopes ?? []).map(s => ({ tool: s.tool, scope: s.id, name: s.name, current: s.link.profile })),
  ];
  return {
    revision, routes,
    providers: routes.length ? state.profiles.filter(p => !p.key.startsWith("argus-local-"))
      .map(p => ({ id: p.id, name: p.name, host: new URL(p.url).host, model: p.model, protocol: p.protocol })) : [],
  };
}

export function selectFromMenu(desk: Workbench, value: unknown) {
  const a = selection.parse(value);
  const { state, revision } = desk.vault.load();
  if (revision !== a.revision || !state.gateway || state.pending ||
      (a.scope ? !state.gateway.scopes?.some(s => s.id === a.scope && s.tool === a.tool) : !state.gateway.links[a.tool]))
    throw Error("unavailable");
  const plan = desk.plan(a.scope ? { op: "scope-switch", scope: a.scope, id: a.id } :
    { op: "switch", tool: a.tool, id: a.id }, a.revision);
  if (plan.paths.length) throw Error("native file changes require the workbench");
  plan.run();
}

export function attachMenu(desk: Workbench) {
  const publish = () => process.stdout.write("ROUTES " + JSON.stringify(menuSnapshot(desk)) + "\n");
  publish();
  desk.vault.observe(publish);
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 32_768) { process.stdin.destroy(new Error("invalid menu frame")); return; }
    for (;;) {
      const i = buffer.indexOf("\n");
      if (i < 0) break;
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      try {
        selectFromMenu(desk, JSON.parse(line));
        process.stdout.write("SWITCH OK\n");
      } catch {
        process.stdout.write("SWITCH FAILED\n");
      }
    }
  });
}
