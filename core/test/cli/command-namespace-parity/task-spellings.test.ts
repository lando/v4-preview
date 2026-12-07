import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppCommandIndexPayload, CommandIndexEntry } from "@lando/engine/cache/command-index";
import {
  readFreshAppCommandCacheForCwd,
  writeAppCommandCacheStrict,
} from "@lando/engine/cache/command-index-writer";
import type { CommandAliasPolicy } from "@lando/engine/commands/alias-policy";
import type {
  GraphCommandCandidate,
  PluginContributionGraphShape,
} from "@lando/engine/plugins/contribution-graph";
import { createBufferedRendererIO } from "@lando/renderer/io";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { Context, Effect, Schema } from "effect";
import { buildCommandCatalog, commandView } from "../../../src/cli/command-catalog.ts";
import { buildHelpCatalog } from "../../../src/cli/help-catalog.ts";
import { resolveInvocationHead } from "../../../src/cli/invocation.ts";
import { resolveInvocationOwner } from "../../../src/cli/invocation-owner.ts";
import type { InvocationOwner } from "../../../src/cli/invocation-owner-policy.ts";
import { createPluginCommandCatalog } from "../../../src/cli/plugin-command-catalog.ts";
import type { CliInvocationContext } from "../../../src/runtime/invocation-context.ts";
import { emptyToolingInput } from "../../_support/tooling-input.ts";

/**
 * Dispatch, the command namespace, and help must agree on who answers every spelling of a task:
 * the namespace is the one model, and the dispatcher is what users actually get.
 */

const tasks = [
  "deploy",
  "version",
  "apps:list",
  "help",
  "-v",
  "global",
  "db:export",
  "hello",
  "greet",
  "info",
];
const policy = { custom: { hello: "app:greet" } };

const pluginSpec = (id: string): ExecutableCommandSpec => ({
  id,
  namespace: id.split(":")[0] ?? "db",
  summary: `Run ${id}.`,
  bootstrap: "plugins",
  resultSchema: Schema.Void,
  run: () => Effect.void,
});
const plugin: GraphCommandCandidate = {
  id: "db:export",
  descriptor: { id: "db:export", summary: "Run db:export." },
  load: async () => pluginSpec("db:export"),
  pluginName: "@example/sql",
  source: "explicit",
};
const pluginRow = {
  id: plugin.id,
  pluginName: plugin.pluginName,
  source: plugin.source,
  descriptor: plugin.descriptor,
  summary: plugin.descriptor.summary,
};
const graph: PluginContributionGraphShape = {
  commands: [plugin],
  plugins: [],
  globalPlugins: [],
  certificateAuthorities: [],
  hostContext: Context.empty(),
};

let root = "";
let context: CliInvocationContext;
let cache: AppCommandIndexPayload;
const entries: CommandIndexEntry[] = tasks.map((name) => ({
  id: `app:${name}`,
  summary: `Task ${name}`,
  _tag: "Ready",
  sourceKind: "tooling",
  visibility: "public",
  input: emptyToolingInput(),
}));

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-command-namespace-parity-"));
  const env = {
    ...process.env,
    LANDO_USER_CACHE_ROOT: join(root, "cache"),
    LANDO_USER_DATA_ROOT: join(root, "data"),
    LANDO_USER_CONF_ROOT: join(root, "conf"),
  };
  await writeFile(join(root, ".lando.yml"), "name: parity\n");
  await Effect.runPromise(
    writeAppCommandCacheStrict({
      env,
      landofile: { name: "parity", commandAliases: policy },
      entries,
      cwd: root,
      cacheRoot: env.LANDO_USER_CACHE_ROOT,
    }),
  );
  context = { cwd: root, env, io: createBufferedRendererIO(), setExitCode: () => undefined };
  const fresh = await Effect.runPromise(
    readFreshAppCommandCacheForCwd({ cwd: root, env, cacheRoot: env.LANDO_USER_CACHE_ROOT }),
  );
  if (fresh === null) throw new Error("Fixture command index is not fresh");
  cache = fresh;
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

type Verdict = { readonly source: string; readonly id: string } | "help" | undefined;

const ownerOf = async (token: string, globalPolicy?: CommandAliasPolicy): Promise<InvocationOwner> => {
  const owner: InvocationOwner | "handled" = await resolveInvocationOwner({
    head: resolveInvocationHead([token]),
    rawArgv: [token],
    catalog: createPluginCommandCatalog({
      acquireGraph: () => Effect.succeed(graph),
      context,
      globalAliasPolicy: globalPolicy,
    }),
    context,
    hostProxy: false,
    precheckLeadingFlags: async () => false,
  });
  if (owner === "handled") throw new Error(`Unexpected pre-check for ${token}`);
  return owner;
};

const dispatched = async (token: string, globalPolicy?: CommandAliasPolicy): Promise<Verdict> => {
  const owner = await ownerOf(token, globalPolicy);
  switch (owner.kind) {
    case "built-in":
      return { source: "built-in", id: owner.entry.spec.id };
    case "tooling":
      return { source: "tooling", id: owner.route.commandId };
    case "plugin":
    case "plugin-unloaded":
      return { source: "plugin", id: "unavailable" in owner.row ? owner.token : owner.row.id };
    case "help":
      return "help";
    case "none":
    case "unknown":
    case "alias-disabled":
    case "cache-miss":
    case "route-failure":
      return undefined;
    default:
      return owner satisfies never;
  }
};

const resolved = (token: string, globalPolicy?: CommandAliasPolicy): Verdict => {
  const ownership = buildCommandCatalog([pluginRow], commandView(cache, globalPolicy)).namespace.lookup(
    token,
  );
  switch (ownership.kind) {
    case "command":
      // A flag spelling is the dispatcher's before it is any command's.
      return ownership.spelling === "flag"
        ? undefined
        : { source: ownership.owner.source, id: ownership.owner.id };
    case "reserved":
      return ownership.reason === "help" ? "help" : undefined;
    case "alias-disabled":
    case "unowned":
      return undefined;
    default:
      return ownership satisfies never;
  }
};

const task = (name: string) => ({ source: "tooling", id: `app:${name}` });

test.each([
  { name: "deploy", bare: task("deploy"), canonical: task("deploy") },
  { name: "version", bare: { source: "built-in", id: "meta:version" }, canonical: task("version") },
  { name: "apps:list", bare: { source: "built-in", id: "apps:list" }, canonical: task("apps:list") },
  { name: "help", bare: "help", canonical: task("help") },
  { name: "-v", bare: undefined, canonical: task("-v") },
  { name: "global", bare: undefined, canonical: task("global") },
  { name: "db:export", bare: { source: "plugin", id: "db:export" }, canonical: task("db:export") },
  { name: "hello", bare: task("greet"), canonical: task("hello") },
  {
    name: "info",
    bare: { source: "built-in", id: "app:info" },
    canonical: { source: "built-in", id: "app:info" },
  },
] as const)("task $name: dispatch and the namespace agree on its bare and app: spellings", async (row) => {
  for (const [token, expected] of [
    [row.name, row.bare],
    [`app:${row.name}`, row.canonical],
  ] as const) {
    expect(await dispatched(token), token).toEqual(expected);
    expect(resolved(token), token).toEqual(expected);
  }
});

test("every spelling help advertises for a task reaches that task, or help marks the task shadowed", async () => {
  const help = buildHelpCatalog(commandView(cache, undefined), undefined, {
    rows: [pluginRow],
    metadata: { status: "available" },
  });
  const rows = help.sections.thisApp;
  expect(rows.map((row) => row.canonicalId).toSorted()).toEqual(
    tasks.map((name) => `app:${name}`).toSorted(),
  );
  for (const row of rows) {
    if (row.source !== "tooling") throw new Error(`Unexpected ${row.source} row`);
    if (row.shadowedBy !== undefined) {
      expect(await dispatched(row.typeable), row.typeable).toEqual({
        source: "built-in",
        id: row.shadowedBy,
      });
      continue;
    }
    for (const spelling of [row.typeable, ...row.extras])
      expect(await dispatched(spelling), spelling).toEqual(task(row.canonicalId.slice("app:".length)));
  }
});

test("a task's own help page names only spellings that reach it", async () => {
  for (const name of tasks) {
    const owner = await ownerOf(`app:${name}`);
    if (owner.kind !== "tooling") continue;
    const { primary, extras } = owner.route.names;
    for (const spelling of [primary, ...extras])
      expect(await dispatched(spelling), spelling).toEqual(task(name));
  }
});

// Every alias whose command is `app:<name>`: no policy, app or global, moves one.
test.each([
  {
    label: "a global custom binding",
    policy: { custom: { start: "meta:version", "share:list": "meta:version" } },
  },
  { label: "a global disabled entry", policy: { disabled: ["destroy", "open", "share:list"] } },
  { label: "aliases switched off", policy: { enabled: false } },
])(
  "fixed aliases: dispatch and the namespace keep each on its app: built-in under $label",
  async ({ policy }) => {
    for (const name of ["start", "destroy", "open", "share:list", "agent:skills:install"]) {
      const expected = { source: "built-in", id: `app:${name}` };
      expect(await dispatched(name, policy), name).toEqual(expected);
      expect(resolved(name, policy), name).toEqual(expected);
    }
    // A remappable alias still follows the same policy.
    expect(resolved("version", { disabled: ["version"] })).toBeUndefined();
  },
);
