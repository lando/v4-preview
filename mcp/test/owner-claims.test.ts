import { expect, test } from "bun:test";
import type { BuiltInCommandFacts } from "@lando/engine/commands/ownership";
import type { McpAppGeneration } from "@lando/mcp/apps";
import type { McpToolingCatalog } from "@lando/mcp/service";
import { McpService } from "@lando/mcp/service";
import { TEST_BUILT_IN_COMMANDS, startStdioClient } from "@lando/mcp/testing";
import { makeRedactionService } from "@lando/redaction/service";
import { Context, Deferred, Effect, Fiber, Schema } from "effect";
import { serverLayer } from "./server";

/** A plugin owner of `id` that counts its runs. */
const pluginGeneration = (id: string, ran: () => void): McpAppGeneration => ({
  key: process.cwd(),
  context: Context.makeUnsafe<unknown>(new Map()),
  commands: new Map([
    [
      id,
      {
        _tag: "Eligible",
        entry: {
          kind: "command" as const,
          spec: {
            id,
            summary: "Plugin owner",
            resultSchema: Schema.String,
            run: () =>
              Effect.sync(() => {
                ran();
                return "plugin";
              }),
          },
          plugin: { name: "@example/fixture", source: "external" },
        },
      },
    ],
  ]),
});

const ToolNames = Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) });

interface Observed {
  readonly catalog: readonly string[];
  readonly listed: readonly string[];
  readonly runs: number;
}

const observe = async (input: {
  readonly id: string;
  readonly toolingClaims?: readonly string[];
  readonly builtInCommands?: BuiltInCommandFacts;
}): Promise<Observed> => {
  let runs = 0;
  const observed = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* McpService;
        const catalog = yield* service.catalog({ tooling: true, allow: [input.id] });
        const client = yield* startStdioClient(
          service.serve({ transport: "stdio", tooling: true, allow: [input.id] }),
        );
        const listing = Schema.decodeUnknownSync(ToolNames)((yield* client.request("tools/list")).result);
        yield* client.request("tools/call", { name: input.id, arguments: {} });
        yield* client.close;
        yield* Fiber.join(client.fiber);
        return {
          catalog: catalog.tools.map((tool) => tool.toolId),
          listed: listing.tools.map((tool) => tool.name),
        };
      }).pipe(
        Effect.provide(
          serverLayer({
            builtInCommands: input.builtInCommands ?? TEST_BUILT_IN_COMMANDS,
            toolingClaims: input.toolingClaims ?? [],
            apps: Effect.succeed({
              acquire: () =>
                Effect.succeed(
                  pluginGeneration(input.id, () => {
                    runs++;
                  }),
                ),
            }),
          }),
        ),
      ),
    ),
  );
  return { ...observed, runs };
};

test.each([
  {
    name: "a plugin holds an id no built-in or task claims",
    id: "app:deploy",
    expected: { catalog: ["app:deploy"], listed: ["app:deploy"], runs: 1 },
  },
  {
    name: "an internal or disabled task keeps its id from a same-id plugin",
    id: "app:deploy",
    toolingClaims: ["app:deploy"],
    expected: { catalog: [], listed: [], runs: 0 },
  },
  {
    name: "a plugin whose id spells a built-in alias never holds it",
    id: "share:list",
    builtInCommands: {
      ids: ["app:share:list"],
      aliases: [["share:list", "app:share:list"]],
      topics: [],
    } satisfies BuiltInCommandFacts,
    expected: { catalog: [], listed: [], runs: 0 },
  },
])("$name in the catalog, tools/list, and a call, as in dispatch", async ({ expected, ...input }) => {
  // Given a plugin owner of the id, which the built-ins and the app's tasks may claim
  // When the catalog and tools/list project the session and a client calls the id
  const observed = await observe(input);
  // Then the plugin is a tool, and runs, only when nothing dispatch prefers claims its id
  expect(observed).toEqual(expected);
});

test("a call in flight when a diagnostics refresh reports a same-id task never runs the plugin", async () => {
  // Given a published plugin app:deploy and a diagnostics refresh, held mid-read, whose tooling
  // catalog reports a disabled deploy task that claims the id
  let runs = 0;
  let claim = false;
  let callArrived: Deferred.Deferred<void> | undefined;
  const refreshing = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  const redaction = makeRedactionService();
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* McpService;
        const client = yield* startStdioClient(
          service.serve({ transport: "stdio", tooling: true, allow: ["app:deploy"] }),
        );
        const listing = Schema.decodeUnknownSync(ToolNames)((yield* client.request("tools/list")).result);
        expect(listing.tools.map((tool) => tool.name)).toEqual(["app:deploy"]);
        claim = true;
        const diagnostics = yield* client.sendRequest("resources/read", { uri: "lando://diagnostics" });
        yield* Deferred.await(refreshing);

        // When a call arrives while the tool is still advertised, and the refresh then completes
        const arrived = yield* Deferred.make<void>();
        callArrived = arrived;
        const call = yield* client.sendRequest("tools/call", { name: "app:deploy", arguments: {} });
        yield* Deferred.await(arrived);
        yield* Deferred.succeed(release, undefined);
        yield* diagnostics.response;
        const result = yield* call.response;
        yield* client.close;
        yield* Fiber.join(client.fiber);
        return result;
      }).pipe(
        Effect.provide(
          serverLayer(
            {
              builtInCommands: TEST_BUILT_IN_COMMANDS,
              apps: Effect.succeed({
                acquire: () =>
                  Effect.succeed(
                    pluginGeneration("app:deploy", () => {
                      runs++;
                    }),
                  ),
              }),
              toolingCatalog: () =>
                !claim
                  ? Effect.succeed({ revision: "empty", entries: [], unavailable: [], claims: [] })
                  : Deferred.succeed(refreshing, undefined).pipe(
                      Effect.andThen(Deferred.await(release)),
                      Effect.as<McpToolingCatalog>({
                        revision: "claimed",
                        entries: [],
                        unavailable: [],
                        claims: ["app:deploy"],
                      }),
                    ),
            },
            [],
            {
              ...redaction,
              // The call handler registers its input redaction once it holds the advertised contracts.
              registerValues: (values, options) =>
                Effect.andThen(
                  callArrived === undefined ? Effect.void : Deferred.succeed(callArrived, undefined),
                  redaction.registerValues(values, options),
                ),
            },
          ),
        ),
        Effect.timeout("10 seconds"),
      ),
    ),
  );

  // Then the call selects no owner and the plugin never runs
  expect(runs).toBe(0);
  expect(response).toMatchObject({ result: { isError: true } });
});

test("a diagnostics refresh that reports a task named after a built-in keeps the built-in a tool that runs", async () => {
  // Given the built-in app:start, and an app whose tooling has a task start, whose id app:start
  // the built-in keeps, before and after the refresh replaces the tooling revision
  let builtInRuns = 0;
  let taskRuns = 0;
  const builtIn = {
    kind: "command" as const,
    spec: {
      id: "app:start",
      summary: "Start the app",
      resultSchema: Schema.String,
      run: () =>
        Effect.sync(() => {
          builtInRuns++;
          return "built-in";
        }),
    },
  };
  const task = {
    kind: "tooling" as const,
    spec: {
      id: "app:start",
      summary: "Task start",
      resultSchema: Schema.String,
      run: () =>
        Effect.sync(() => {
          taskRuns++;
          return "task";
        }),
    },
  };
  const listed = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* McpService;
        const client = yield* startStdioClient(
          service.serve({ transport: "stdio", tooling: true, allow: ["app:start"] }),
        );
        const names = Effect.map(client.request("tools/list"), (response) =>
          Schema.decodeUnknownSync(ToolNames)(response.result).tools.map((tool) => tool.name),
        );
        const before = yield* names;
        // When a client reads the diagnostics, which refreshes the tooling catalog, then lists and calls
        yield* client.request("resources/read", { uri: "lando://diagnostics" });
        const after = yield* names;
        const call = yield* client.request("tools/call", { name: "app:start", arguments: {} });
        yield* client.close;
        yield* Fiber.join(client.fiber);
        return { before, after, call };
      }).pipe(
        Effect.provide(
          serverLayer({
            builtInCommands: { ids: ["app:start"], aliases: [["start", "app:start"]], topics: [] },
            commandEntries: [builtIn],
            toolingEntries: [task],
            toolingCatalog: () =>
              Effect.succeed<McpToolingCatalog>({
                revision: "refreshed",
                entries: [task],
                unavailable: [],
                claims: ["app:start"],
              }),
          }),
        ),
        Effect.timeout("10 seconds"),
      ),
    ),
  );
  // Then the built-in stays advertised and the call reaches it, never the task
  expect({ before: listed.before, after: listed.after }).toEqual({
    before: ["app:start"],
    after: ["app:start"],
  });
  expect(listed.call).not.toHaveProperty("error");
  expect({ builtInRuns, taskRuns }).toEqual({ builtInRuns: 1, taskRuns: 0 });
});

test("a tooling call refreshes before admission while a running call keeps its owner", async () => {
  const started = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  const task = (revision: string) => ({
    kind: "tooling" as const,
    spec: {
      id: "app:greet",
      summary: revision,
      resultSchema: Schema.String,
      run: () =>
        revision === "first"
          ? Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(revision),
            )
          : Effect.succeed(revision),
    },
  });
  let revision = "first";
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* McpService;
        const client = yield* startStdioClient(
          service.serve({ transport: "stdio", tooling: true, maxConcurrent: 2 }),
        );
        const params = { name: "app:greet", arguments: {} };
        const running = yield* client.sendRequest("tools/call", params);
        yield* Deferred.await(started);
        revision = "second";
        const current = yield* client.request("tools/call", params);
        expect(current.result).toMatchObject({ structuredContent: { result: "second" } });
        expect((yield* client.request("tools/list")).result).toMatchObject({
          tools: [expect.objectContaining({ title: "second" })],
        });
        yield* Deferred.succeed(release, undefined);
        expect((yield* running.response).result).toMatchObject({ structuredContent: { result: "first" } });
        yield* client.close;
        yield* Fiber.join(client.fiber);
      }).pipe(
        Effect.provide(
          serverLayer({
            toolingEntries: [task(revision)],
            toolingCatalog: () =>
              Effect.succeed({ revision, entries: [task(revision)], unavailable: [], claims: ["app:greet"] }),
          }),
        ),
        Effect.timeout("10 seconds"),
      ),
    ),
  );
});

test("a cross-app tooling call refreshes the session plugin and tooling together", async () => {
  const task = {
    kind: "tooling" as const,
    spec: {
      id: "app:greet",
      summary: "Greeting",
      resultSchema: Schema.String,
      run: () => Effect.succeed("hello"),
    },
  };
  const cwd = process.cwd();
  const target = { ...pluginGeneration("fixture:other", () => {}), key: "other" };
  let session = pluginGeneration("fixture:old", () => {});
  let revision = "first";
  const acquisitions: string[] = [];
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* McpService;
        const client = yield* startStdioClient(
          service.serve({
            transport: "stdio",
            tooling: true,
            allow: ["fixture:old", "fixture:new", "fixture:other"],
          }),
        );
        const names = Effect.map(client.request("tools/list"), (response) =>
          Schema.decodeUnknownSync(ToolNames)(response.result)
            .tools.map((tool) => tool.name)
            .sort(),
        );
        expect(yield* names).toEqual(["app:greet", "fixture:old"]);
        session = pluginGeneration("fixture:new", () => {});
        revision = "second";
        acquisitions.length = 0;
        const response = yield* client.request("tools/call", {
          name: "app:greet",
          arguments: { appPath: "other" },
        });
        expect(response.result).toMatchObject({ structuredContent: { ok: true } });
        expect(acquisitions).toEqual(["session", "release-session", "other", "release-other"]);
        // A new list would refresh the session itself. Call the newly published id first.
        const plugin = yield* client.request("tools/call", { name: "fixture:new", arguments: {} });
        expect(plugin.result).toMatchObject({ structuredContent: { ok: true } });
        expect(yield* names).toEqual(["app:greet", "fixture:new", "fixture:other"]);
        yield* client.close;
        yield* Fiber.join(client.fiber);
      }).pipe(
        Effect.provide(
          serverLayer({
            apps: Effect.succeed({
              acquire: (dir) => {
                const app = dir === cwd ? "session" : "other";
                return Effect.acquireRelease(
                  Effect.sync(() => {
                    acquisitions.push(app);
                    return dir === cwd ? session : target;
                  }),
                  () =>
                    Effect.sync(() => {
                      acquisitions.push(`release-${app}`);
                    }),
                );
              },
            }),
            toolingEntries: [task],
            toolingCatalog: (generation) =>
              Effect.sync(() => {
                expect(generation).toBe(session);
                return { revision, entries: [task], unavailable: [], claims: ["app:greet"] };
              }),
          }),
        ),
        Effect.timeout("10 seconds"),
      ),
    ),
  );
});
