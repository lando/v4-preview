import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFreshAppCommandCacheForCwd } from "@lando/engine/cache/command-index-writer";
import { eventCommandOwner } from "@lando/engine/commands/event-command-owner";
import type { CommandOwnerSource } from "@lando/engine/commands/ownership";
import type { GraphCommandCandidate } from "@lando/engine/plugins/contribution-graph";
import { runDiscoveryOperation } from "@lando/landofile/operation-scope";
import { makeAppDiscoveryResolver } from "@lando/landofile/traversal-policy";
import type { McpAppGeneration, McpGenerationCommand } from "@lando/mcp/apps";
import { selectMcpOwners } from "@lando/mcp/catalog";
import { McpRuntimeConfig, McpService } from "@lando/mcp/service";
import { startStdioClient } from "@lando/mcp/testing";
import { RedactionService } from "@lando/redaction/service";
import { Context, Effect, Layer, Schema } from "effect";
import { builtInCommandEntries } from "../../../src/cli/built-in-command-registry.ts";
import {
  MCP_BUILT_IN_COMMAND_FACTS,
  mcpRegistryFromBuiltIns,
  mcpRegistryWithToolingEntries,
} from "../../../src/cli/commands/meta/mcp-registry.ts";
import { eventCommandClaims } from "../../../src/cli/event-command-target.ts";
import { acquirePluginCommandMetadata } from "../../../src/cli/plugin-command-discovery.ts";
import { serviceLayer } from "../../../src/mcp-command-executor.ts";
import { CliInvocation } from "../../../src/runtime/invocation-context.ts";
import { loadedBuiltIns } from "../../_support/built-in-specs.ts";
import {
  type ParityApp,
  type Verdict,
  builtIn,
  commandVerdict,
  makeParityApp,
  plugin,
  rebuildIndex,
  refused,
  task,
  unknown,
  via,
  writeGlobalAliases,
  writeLandofile,
} from "./fixtures.ts";

/**
 * A canonical id has one holder whichever surface asks: CLI dispatch, the MCP catalog, which keeps
 * only eligible tools but decides holders from every claim, and Landofile event steps, which bind
 * canonical ids only. Expected holders are written from the specification.
 */

type Holder = CommandOwnerSource | undefined;

interface CanonicalRow {
  readonly id: string;
  readonly dispatch: Verdict;
  readonly mcp: Holder;
  readonly event: Holder;
}

const rows: ReadonlyArray<CanonicalRow> = [
  {
    id: "meta:version",
    dispatch: builtIn("meta:version", via.canonical("meta:version")),
    mcp: "built-in",
    event: "built-in",
  },
  {
    id: "app:share:list",
    dispatch: builtIn("app:share:list", via.canonical("app:share:list")),
    mcp: "built-in",
    event: "built-in",
  },
  // A plugin id that spells a fixed built-in alias holds no id anywhere; dispatch runs the built-in alias.
  {
    id: "share:list",
    dispatch: builtIn("app:share:list", via.fixed("share:list")),
    mcp: undefined,
    event: undefined,
  },
  {
    id: "app:deploy",
    dispatch: task("app:deploy", via.canonical("app:deploy")),
    mcp: "tooling",
    event: "tooling",
  },
  {
    id: "app:version",
    dispatch: task("app:version", via.canonical("app:version")),
    mcp: "tooling",
    event: "tooling",
  },
  // Internal and disabled tasks are never MCP tools, yet keep their ids, here from the same-id plugin.
  {
    id: "app:hidden",
    dispatch: task("app:hidden", via.canonical("app:hidden")),
    mcp: undefined,
    event: "tooling",
  },
  { id: "app:off", dispatch: refused("ToolingDisabledError"), mcp: undefined, event: "tooling" },
  {
    id: "ext:greet",
    dispatch: plugin("ext:greet", via.canonical("ext:greet")),
    mcp: "plugin",
    event: "plugin",
  },
  {
    id: "ext:secret",
    dispatch: plugin("ext:secret", via.canonical("ext:secret")),
    mcp: "plugin",
    event: "plugin",
  },
  {
    id: "db:export",
    dispatch: plugin("db:export", via.canonical("db:export")),
    mcp: "plugin",
    event: "plugin",
  },
  // A plugin alias that spells a reserved name never displaces the built-in.
  { id: "ext:make", dispatch: plugin("ext:make", via.canonical("ext:make")), mcp: "plugin", event: "plugin" },
  { id: "create", dispatch: builtIn("apps:create", via.fixed("create")), mcp: undefined, event: undefined },
  { id: "scratch:foo", dispatch: unknown, mcp: undefined, event: undefined },
];

let fixture: ParityApp;
let graph: ReadonlyArray<GraphCommandCandidate>;
let index: NonNullable<Effect.Success<ReturnType<typeof readFreshAppCommandCacheForCwd>>>;

beforeAll(async () => {
  fixture = await makeParityApp();
  await writeLandofile(fixture, undefined);
  await writeGlobalAliases(fixture, undefined);
  await rebuildIndex(fixture);
  const context = fixture.context();
  graph = await runDiscoveryOperation({ cwd: fixture.app, resolver: makeAppDiscoveryResolver() }, () =>
    Effect.runPromise(
      acquirePluginCommandMetadata().pipe(
        Effect.map((acquired) => acquired.commands),
        Effect.provideService(CliInvocation, context),
      ),
    ),
  );
  const fresh = await Effect.runPromise(
    readFreshAppCommandCacheForCwd({
      cwd: fixture.app,
      env: fixture.env,
      cacheRoot: fixture.cacheRoot,
    }),
  );
  if (fresh === null) throw new Error("The fixture index is not fresh");
  index = fresh;
});
afterAll(async () => {
  await fixture.cleanup();
});

const mcpHolder = (id: string): Holder => {
  const registry = mcpRegistryWithToolingEntries(mcpRegistryFromBuiltIns(loadedBuiltIns), index.entries);
  const plugins = graph.map((candidate) => ({
    kind: "command" as const,
    spec: { id: candidate.id },
    plugin: { name: candidate.pluginName, source: "external" as const },
  }));
  const candidates = [...registry.commandEntries, ...(registry.toolingEntries ?? []), ...plugins].filter(
    (entry) => entry.spec.id === id,
  );
  const [owner] = selectMcpOwners(candidates, {
    builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
    toolingClaims: registry.toolingClaims,
  });
  return owner === undefined
    ? undefined
    : owner.kind === "tooling"
      ? "tooling"
      : owner.plugin === undefined
        ? "built-in"
        : "plugin";
};

const eventHolder = (id: string): Holder =>
  eventCommandOwner(
    id,
    eventCommandClaims({
      builtIns: builtInCommandEntries,
      // Event steps bind the Landofile's tasks, included ones too.
      taskNames: ["deploy", "version", "off", "hidden"],
      plugins: graph,
    }),
  );

test("dispatch, MCP, and event steps give every canonical id the same holder", async () => {
  const observed: Record<string, Omit<CanonicalRow, "id">> = {};
  for (const { id } of rows)
    observed[id] = {
      dispatch: await commandVerdict(fixture, id),
      mcp: mcpHolder(id),
      event: eventHolder(id),
    };
  expect(observed).toEqual(Object.fromEntries(rows.map(({ id, ...expected }) => [id, expected])));
});

test.each(["deploy", "hey", "start", "version"])(
  "event steps bind canonical ids only, so the spelling %s binds nothing",
  (token) => {
    expect(eventHolder(token)).toBeUndefined();
  },
);

/** A plugin owner of `id` in the app at `key`, recording each run by app. */
const appGeneration = (key: string, id: string, runs: string[]): McpAppGeneration => ({
  key,
  context: Context.makeUnsafe<unknown>(new Map()),
  commands: new Map<string, McpGenerationCommand>([
    [
      id,
      {
        _tag: "Eligible",
        entry: {
          kind: "command",
          spec: {
            id,
            summary: `Fixture ${id}`,
            mcpAllowed: true,
            resultSchema: Schema.String,
            run: () =>
              Effect.sync(() => {
                runs.push(key);
                return id;
              }),
          },
          plugin: { name: "@example/app-plugin", source: "external", provenance: "app" },
        },
      },
    ],
  ]),
});

test.each([
  { id: "db:export", outcome: { result: { structuredContent: { ok: true } } }, runs: ["/apps/other"] },
  { id: "ext:greet", outcome: { result: { structuredContent: { ok: true } } }, runs: ["/apps/other"] },
  // The built-in alias keeps share:list from every app's plugin, so it is never a tool, as in dispatch.
  { id: "share:list", outcome: { error: { message: "Tool 'share:list' not found" } }, runs: [] },
])(
  "an MCP call for $id with another appPath selects the holder dispatch would",
  async ({ id, outcome, runs }) => {
    // Given a session app and another app, each with a plugin that offers the id
    const ran: string[] = [];
    const apps = [appGeneration("/apps/session", id, ran), appGeneration("/apps/other", id, ran)];
    // When a client calls the id with appPath naming the other app
    const response = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* McpService;
          const client = yield* startStdioClient(
            service.serve({ transport: "stdio", cwd: "/apps/session", allow: [id] }),
          );
          return yield* client.request("tools/call", { name: id, arguments: { appPath: "/apps/other" } });
        }),
      ).pipe(
        Effect.provide(
          serviceLayer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(McpRuntimeConfig, {
                  builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
                  cwd: "/apps/session",
                  env: { ...process.env },
                  commandEntries: [],
                  defaultAllowlist: [],
                  apps: Effect.succeed({
                    acquire: (cwd: string) => {
                      const found = apps.find((app) => app.key === cwd);
                      return found === undefined
                        ? Effect.fail({ _tag: "FixtureAppMissing", message: `No fixture app at ${cwd}.` })
                        : Effect.succeed(found);
                    },
                  }),
                }),
                RedactionService.layer,
              ),
            ),
          ),
        ),
      ),
    );
    // Then the selected app's plugin runs only where no built-in alias or task holds its id
    expect(response).toMatchObject(outcome);
    expect(ran).toEqual([...runs]);
  },
);
