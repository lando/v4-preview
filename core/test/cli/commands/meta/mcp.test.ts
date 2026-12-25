import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listAppStorage } from "@lando/engine/operations/storage-list";
import { normalizeToolingInput } from "@lando/landofile/tooling-input-normalize";
import { APP_CONFIG_MCP_UNSAFE_IDS } from "@lando/mcp/allowlist";
import { type McpCommandEntry, deriveToolInputSchema, validateToolInput } from "@lando/mcp/registry";
import { McpRuntimeConfig, McpService } from "@lando/mcp/service";
import { startStdioClient, testAppGenerations } from "@lando/mcp/testing";
import { RedactionService } from "@lando/redaction/service";
import { createBufferedRendererIO } from "@lando/renderer/io";

import { McpToolInputError } from "@lando/sdk/errors";
import type { GlobalConfig, McpConfig } from "@lando/sdk/schema";
import { ConfigService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Cause, Effect, Exit, Layer, Result } from "effect";
import { BuiltInCommandCatalog } from "../../../../src/cli/built-in-command-catalog-service.ts";
import { builtInCommandEntries } from "../../../../src/cli/built-in-command-registry.ts";
import { metaMcpSpec } from "../../../../src/cli/command-specs/meta-mcp.ts";
import {
  type McpCommandRegistry,
  classifyMcpServeStartup,
  mcpFlagsFromParsed,
  mcpListResult,
  mcpRegistryFromBuiltIns,
  mcpRegistryWithToolingEntries,
  resolveMcpOptions,
  validateMcpAllowlistIds,
} from "../../../../src/cli/commands/meta/mcp.ts";
import { MCP_BUILT_IN_COMMAND_FACTS } from "../../../../src/cli/commands/meta/mcp-registry";
import { runCli } from "../../../../src/cli/index.ts";
import { serviceLayer } from "../../../../src/mcp-command-executor";
import { CliInvocation } from "../../../../src/runtime/invocation-context";
import { loadedBuiltIns } from "../../../_support/built-in-specs.ts";
import {
  atApp,
  storageTestApp,
  unusedVolumes,
  withRemovedDbService,
  withUnusedDbVolumes,
} from "../../../_support/storage-reset-cli";

const entry = (id: string, summary: string): Extract<McpCommandEntry, { readonly kind: "command" }> => ({
  kind: "command" as const,
  spec: { id, summary } as McpCommandEntry["spec"],
});

const configLayer = (mcp: McpConfig | undefined) =>
  Layer.succeed(
    ConfigService,
    ConfigService.of({
      load: Effect.succeed({} as GlobalConfig),
      get: (key) => Effect.succeed((key === "mcp" ? mcp : undefined) as never),
    }),
  );

const registry: McpCommandRegistry = {
  commandEntries: [entry("app:info", "Show app info"), entry("app:config:get", "App config")],
};

const appConfigUnsafeIds = APP_CONFIG_MCP_UNSAFE_IDS;

const fullRegistry = (): McpCommandRegistry => mcpRegistryFromBuiltIns(loadedBuiltIns);

const resetId = "app:storage:reset";

test("storage list is in the default MCP tool catalog", async () => {
  const result = await Effect.runPromise(
    mcpListResult(fullRegistry(), {}).pipe(Effect.provide(configLayer({}))),
  );
  expect(result.tools.find(({ id }) => id === "app:storage:list")?.source).toBe("default");
});

test.each([
  { config: {}, exposes: false },
  { config: { allow: [resetId] }, exposes: true },
  { config: { allow: [resetId], deny: [resetId] }, exposes: false },
])("storage reset is opt-in and deny wins ($config)", async ({ config, exposes }) => {
  const result = await Effect.runPromise(
    mcpListResult(fullRegistry(), {}).pipe(Effect.provide(configLayer(config))),
  );
  expect(result.tools.find(({ id }) => id === resetId)?.source).toBe(exposes ? "allow" : undefined);
});

test.each(["missing", "empty", "blank", "decline"] as const)(
  "storage reset validates structured service input and discloses the reset in elicitation (%s)",
  (mode) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* storageTestApp;
          const invocation = { ...app.host, io: createBufferedRendererIO(), setExitCode: () => {} };
          const runtime = app
            .runtime()
            .pipe(Layer.provide(Layer.succeed(CliInvocation, invocation)), Layer.orDie);
          const commands = fullRegistry().commandEntries.filter(({ spec }) => spec.id === resetId);
          const layer = serviceLayer.pipe(
            Layer.provide(
              Layer.mergeAll(
                RedactionService.layer,
                Layer.succeed(McpRuntimeConfig, {
                  builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
                  cwd: app.root,
                  env: app.host.env,
                  commandEntries: commands,
                  defaultAllowlist: [],
                  apps: testAppGenerations(runtime),
                }),
              ),
            ),
          );
          yield* Effect.gen(function* () {
            const service = yield* McpService;
            const client = yield* startStdioClient(service.serve({ transport: "stdio", allow: [resetId] }), {
              elicitation: {},
            });
            const flags =
              mode === "missing"
                ? {}
                : { service: mode === "empty" ? [] : mode === "blank" ? [" "] : ["db"] };
            const call = yield* client.sendRequest("tools/call", { name: resetId, arguments: { flags } });
            if (mode === "decline") {
              const reverse = yield* Effect.raceFirst(
                Effect.gen(function* () {
                  let message = yield* client.next;
                  while (message.method !== "elicitation/create") message = yield* client.next;
                  return message;
                }),
                call.response.pipe(
                  Effect.flatMap((response) =>
                    Effect.die(new Error("Call returned before elicitation.", { cause: response })),
                  ),
                ),
              );
              if (typeof reverse.id !== "string" && typeof reverse.id !== "number")
                throw new TypeError("Missing elicitation id.");
              const message =
                reverse.params && typeof reverse.params === "object" && !Array.isArray(reverse.params)
                  ? Reflect.get(reverse.params, "message")
                  : undefined;
              if (typeof message !== "string") throw new TypeError("Missing elicitation message.");
              expect(message).toContain("storage-fixture");
              expect(message).toMatch(/db: \/var\/lib\/mysql \(mysql data\), volume \S+/u);
              expect(message).toMatch(/explicitly remove: db\./u);
              expect(message).toMatch(/Start scope: base, db\.|Start scope: db, base\./u);
              expect(message).toMatch(/drifted containers.*anonymous volumes/u);
              expect(message).toContain("lando db:export <file> --service db");
              expect(message).toMatch(/no snapshot.*Other named volumes are kept/u);
              yield* client.send({ jsonrpc: "2.0", id: reverse.id, result: { action: "decline" } });
            }
            expect(yield* call.response).toMatchObject({
              result: {
                isError: true,
                structuredContent: {
                  error:
                    mode === "decline"
                      ? { _tag: "CommandConfirmationError", reason: "declined" }
                      : mode === "missing"
                        ? { _tag: "McpToolInputError", path: "flags.service" }
                        : { _tag: "CommandInputValidationError", field: "service" },
                },
              },
            });
          }).pipe(Effect.provide(layer));
          expect(yield* app.provider.appliedPlans).toEqual([]);
        }),
      ),
    ),
);

const pruneId = "app:storage:prune";

test.each([
  { config: {}, exposes: false },
  { config: { allow: [pruneId] }, exposes: true },
  { config: { allow: [pruneId], deny: [pruneId] }, exposes: false },
])("storage prune is opt-in and deny wins ($config)", async ({ config, exposes }) => {
  const result = await Effect.runPromise(
    mcpListResult(fullRegistry(), {}).pipe(Effect.provide(configLayer(config))),
  );
  expect(result.tools.find(({ id }) => id === pruneId)?.source).toBe(exposes ? "allow" : undefined);
});

type StorageApp = Effect.Success<typeof storageTestApp>;

/** An MCP service that serves only storage prune for the app, on the given provider registry. */
const pruneMcpLayer = (app: StorageApp, providerRegistry = app.host.providerRegistry) => {
  const invocation = { ...app.host, providerRegistry, io: createBufferedRendererIO(), setExitCode: () => {} };
  const runtime = app.runtime().pipe(Layer.provide(Layer.succeed(CliInvocation, invocation)), Layer.orDie);
  const commands = fullRegistry().commandEntries.filter(({ spec }) => spec.id === pruneId);
  return serviceLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        RedactionService.layer,
        Layer.succeed(McpRuntimeConfig, {
          builtInCommands: MCP_BUILT_IN_COMMAND_FACTS,
          cwd: app.root,
          env: app.host.env,
          commandEntries: commands,
          defaultAllowlist: [],
          apps: testAppGenerations(runtime),
        }),
      ),
    ),
  );
};

test("an explicitly allowed prune accepts a listed token without MCP elicitation", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* storageTestApp;
        yield* withRemovedDbService(app);
        const { unused } = yield* atApp(app, listAppStorage());
        const row = unused.observed ? unused.volumes[0] : undefined;
        if (!row?.approval) throw new TypeError("Missing listed volume");
        const approve = [row.approval];
        yield* Effect.gen(function* () {
          const service = yield* McpService;
          const client = yield* startStdioClient(service.serve({ transport: "stdio", allow: [pruneId] }), {
            elicitation: {},
          });
          const response = yield* client.request("tools/call", {
            name: pruneId,
            arguments: { flags: { approve } },
          });
          expect(response).toMatchObject({
            result: {
              isError: false,
              structuredContent: {
                result: {
                  removed: [{ store: row.store }],
                  skipped: [{ reason: "not-approved" }],
                },
              },
            },
          });
          const retry = yield* client.request("tools/call", {
            name: pruneId,
            arguments: { flags: { approve } },
          });
          expect(retry).toMatchObject({
            result: {
              isError: true,
              structuredContent: { ok: false, result: { removed: [], unmatchedApprovals: approve } },
            },
          });
          expect((yield* client.messages).filter(({ method }) => method === "elicitation/create")).toEqual(
            [],
          );
        }).pipe(Effect.provide(pruneMcpLayer(app)));
      }),
    ),
  ));

test("storage prune elicitation lists the volumes it would delete, and a decline keeps them", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* storageTestApp;
        yield* withRemovedDbService(app);
        const holder = (yield* app.provider.provider.list({ includeUnplanned: true })).find(
          (row) => row.service === "db",
        );
        const container = holder?.containerId;
        if (!container) throw new TypeError("Missing db container");
        const layer = pruneMcpLayer(app);
        yield* Effect.gen(function* () {
          const service = yield* McpService;
          const client = yield* startStdioClient(service.serve({ transport: "stdio", allow: [pruneId] }), {
            elicitation: {},
          });
          const call = yield* client.sendRequest("tools/call", { name: pruneId, arguments: { flags: {} } });
          let reverse = yield* client.next;
          while (reverse.method !== "elicitation/create") reverse = yield* client.next;
          if (typeof reverse.id !== "string" && typeof reverse.id !== "number")
            throw new TypeError("Missing elicitation id.");
          const message =
            reverse.params && typeof reverse.params === "object" && !Array.isArray(reverse.params)
              ? Reflect.get(reverse.params, "message")
              : undefined;
          if (typeof message !== "string") throw new TypeError("Missing elicitation message.");
          expect(message).toContain(
            "Delete 2 unused volumes of storage-fixture and remove 1 leftover container of removed services?",
          );
          expect(message).toContain("Lando takes no snapshot.");
          expect(message).toContain(`removed service db (${container.slice(0, 12)})`);
          expect(message).toMatch(/^ {2}lando-storage-fixture--db--mysql-data \(/mu);
          expect(message).toMatch(/^ {2}lando-storage-fixture--db--home--\S+ \(/mu);
          yield* client.send({ jsonrpc: "2.0", id: reverse.id, result: { action: "decline" } });
          expect(yield* call.response).toMatchObject({
            result: {
              isError: true,
              structuredContent: { error: { _tag: "CommandConfirmationError", reason: "declined" } },
            },
          });
        }).pipe(Effect.provide(layer));
        expect(yield* unusedVolumes(app)).toContain("lando-storage-fixture--db--mysql-data");
      }),
    ),
  ));

test("storage prune for a client without elicitation never prepares an idle runtime", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* storageTestApp;
        yield* withUnusedDbVolumes(app);
        let preparations = 0;
        const idle = Layer.effect(
          RuntimeProviderRegistry,
          Effect.map(RuntimeProviderRegistry, (real) => ({
            ...real,
            select: (target: Parameters<typeof real.select>[0]) =>
              Effect.map(real.select(target), (selected) => ({
                ...selected,
                getStatus: Effect.succeed({ state: "idle" as const }),
                ensureReady: Effect.sync(() => {
                  preparations++;
                }),
              })),
          })),
        ).pipe(Layer.provide(app.host.providerRegistry));
        const response = yield* Effect.gen(function* () {
          const service = yield* McpService;
          const client = yield* startStdioClient(service.serve({ transport: "stdio", allow: [pruneId] }));
          const call = yield* client.sendRequest("tools/call", { name: pruneId, arguments: { flags: {} } });
          return yield* call.response;
        }).pipe(Effect.provide(pruneMcpLayer(app, idle)));
        expect(response).toMatchObject({
          result: {
            isError: true,
            structuredContent: { error: { _tag: "ProviderUnavailableError", operation: "getStatus" } },
          },
        });
        expect(preparations).toBe(0);
      }),
    ),
  ));

describe("native meta:mcp dispatch", () => {
  test.each([true, false])("routes the native MCP command with list=%s", async (list) => {
    const root = await mkdtemp(join(tmpdir(), "lando-mcp-context-"));
    const io = createBufferedRendererIO();
    let exitCode = 0;
    try {
      await runCli({
        argv: ["meta:mcp", ...(list ? ["--list"] : []), "--format=json"],
        rootUrl: "",
        context: {
          cwd: root,
          env: {
            LANDO_USER_DATA_ROOT: join(root, "data"),
            LANDO_USER_CACHE_ROOT: join(root, "cache"),
            LANDO_USER_CONF_ROOT: join(root, "config"),
            LANDO_SYSTEM_PLUGIN_ROOT: join(root, "plugins"),
          },
          io,
          setExitCode: (code) => {
            exitCode = code;
          },
        },
      });
      expect(exitCode).toBe(list ? 0 : 1);
      if (list) {
        expect(JSON.parse(io.stdout())).toMatchObject({
          command: "meta:mcp",
          ok: true,
          result: { tools: expect.arrayContaining([expect.objectContaining({ id: "app:info" })]) },
        });
      } else {
        expect(io.stdout()).toBe("");
        expect(io.stderr()).toContain("McpTransportError");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("metaMcpSpec", () => {
  test("runs the real programmatic list operation from the injected built-in catalog", async () => {
    // Given
    const catalogLayer = BuiltInCommandCatalog.layerWith(builtInCommandEntries);
    const input = { argv: [], args: {}, flags: { list: true }, parsedArgv: [] };

    // When
    const result = await Effect.runPromise(
      metaMcpSpec.run(input).pipe(Effect.provide(catalogLayer), Effect.provide(configLayer(undefined))),
    );

    // Then
    expect(result.tools.length).toBeGreaterThan(0);
    expect(result.tools.some((tool) => tool.id === "app:info")).toBe(true);
  });
});

describe("resolveMcpOptions", () => {
  test("unions flag + config allow/deny and ORs tooling", () => {
    const options = resolveMcpOptions(
      { allow: ["app:logs"], tooling: false },
      { allow: ["app:info"], deny: ["meta:doctor"], tooling: true },
    );
    expect(options.allow).toEqual(["app:info", "app:logs"]);
    expect(options.deny).toEqual(["meta:doctor"]);
    expect(options.tooling).toBe(true);
  });

  test("treats undefined config as empty", () => {
    const options = resolveMcpOptions({ allow: ["app:info"] }, undefined);
    expect(options.allow).toEqual(["app:info"]);
    expect(options.deny).toEqual([]);
    expect(options.tooling).toBe(false);
  });

  test("mcp-config-max-concurrent propagates a valid configured cap", () => {
    // Given
    const config = { tooling: false, maxConcurrent: 8 };

    // When
    const options = resolveMcpOptions({}, config);

    // Then
    expect(Reflect.get(options, "maxConcurrent")).toBe(8);
  });
});

describe("classifyMcpServeStartup", () => {
  const pipe = { available: true, tty: false, kind: "fifo" } as const;

  test("accepts only text serve mode with two usable non-TTY descriptors", () => {
    // Given / When
    const supported = classifyMcpServeStartup({ resultFormat: "text", stdin: pipe, stdout: pipe });
    const machine = classifyMcpServeStartup({ resultFormat: "json", stdin: pipe, stdout: pipe });
    const tty = classifyMcpServeStartup({
      resultFormat: "text",
      stdin: { available: true, tty: true, kind: "character" },
      stdout: pipe,
    });
    const missing = classifyMcpServeStartup({
      resultFormat: "text",
      stdin: pipe,
      stdout: { available: false, tty: false, kind: "other" },
    });

    // Then
    expect(supported).toBeUndefined();
    expect(machine).toMatchObject({
      _tag: "McpTransportError",
      message: "MCP serve mode cannot use command-result machine output.",
      remediation: expect.stringContaining("add --list"),
    });
    expect(tty).toMatchObject({
      _tag: "McpTransportError",
      message: "MCP serve mode requires usable non-TTY stdin and stdout descriptors.",
    });
    expect(missing).toMatchObject({
      _tag: "McpTransportError",
      remediation: expect.stringContaining("stdin and stdout connected as pipes"),
    });
  });
});

describe("validateMcpAllowlistIds", () => {
  const known = new Set(["app:info", "app:logs"]);

  test("passes when every id is known", () =>
    Effect.runPromise(
      validateMcpAllowlistIds({ allow: ["app:info"], deny: ["app:logs"], tooling: false }, known),
    ));

  test("ignores unknown deny ids because deny is only subtractive", () =>
    Effect.runPromise(
      validateMcpAllowlistIds({ allow: ["app:info"], deny: ["tooling:disabled"], tooling: false }, known),
    ));

  test("retains a well-formed unknown --allow id as a pending allowance", async () => {
    const pending = await Effect.runPromise(
      validateMcpAllowlistIds({ allow: ["does:not:exist", "app:info"], deny: [], tooling: false }, known),
    );
    expect(pending).toEqual(["does:not:exist"]);
  });

  test("accepts a known tooling id whose task name is outside the plugin id shape", async () => {
    const pending = await Effect.runPromise(
      validateMcpAllowlistIds(
        { allow: ["app:build_assets"], deny: [], tooling: true },
        new Set([...known, "app:build_assets"]),
      ),
    );
    expect(pending).toEqual([]);
  });

  test.each(["bogus", "Does:Exist", "app::info", "app:info "])(
    "rejects malformed --allow id %p with McpToolInputError carrying the flag path",
    async (id) => {
      const exit = await Effect.runPromiseExit(
        validateMcpAllowlistIds({ allow: [id], deny: [], tooling: false }, known),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const error = Cause.findError(exit.cause);
        expect(Result.isSuccess(error)).toBe(true);
        if (Result.isFailure(error)) throw error.failure;
        expect(error.success).toBeInstanceOf(McpToolInputError);
        if (error.success instanceof McpToolInputError) {
          expect(error.success.path).toBe("flags.allow");
          expect(error.success.toolId).toBe(id);
        }
      }
    },
  );
});

describe("mcpFlagsFromParsed", () => {
  test("normalizes repeatable flags and booleans from parsed OCLIF output", () => {
    expect(
      mcpFlagsFromParsed({
        allow: ["app:info", 12, "app:logs"],
        deny: [],
        tooling: true,
        list: false,
      }),
    ).toEqual({ allow: ["app:info", "app:logs"], tooling: true, list: false });
  });
});

describe("mcpRegistryFromBuiltIns", () => {
  test("doctor neither advertises nor validates its CLI-only template-consents selector", () => {
    const doctor = fullRegistry().commandEntries.find(({ spec }) => spec.id === "meta:doctor")?.spec;
    if (doctor === undefined) throw new Error("missing MCP doctor");
    expect(JSON.stringify(deriveToolInputSchema(doctor))).not.toContain("template-consents");
    expect(() => validateToolInput(doctor, { flags: { section: ["template-consents"] } })).toThrow(
      McpToolInputError,
    );
    expect(validateToolInput(doctor, { flags: { section: ["network-trust"] } }).flags).toEqual({
      section: ["network-trust"],
    });
  });
  test("projects registered built-in command specs", () => {
    const spec = entry("app:info", "Show app info").spec;
    const registry = mcpRegistryFromBuiltIns([{ spec }]);

    expect(registry).toEqual({ commandEntries: [{ kind: "command", spec }] });
  });

  test("projects app config as constrained MCP read tools and omits the umbrella", () => {
    const registry = mcpRegistryFromBuiltIns([{ spec: entry("app:config", "App config").spec }]);

    expect(registry.commandEntries.map((command) => command.spec.id).sort()).toEqual([
      "app:config:get",
      "app:config:view",
    ]);
  });

  test("omits every unsafe app config id from the MCP registry", () => {
    const ids = fullRegistry().commandEntries.map((command) => command.spec.id);

    for (const id of appConfigUnsafeIds) expect(ids).not.toContain(id);
    expect(ids).toContain("app:config:get");
    expect(ids).toContain("app:config:view");
  });
});

describe("mcpListResult", () => {
  test("projects the effective catalog with per-tool source of allowance", async () => {
    const result = await Effect.runPromise(
      mcpListResult(registry, { allow: ["app:config:get"] }).pipe(Effect.provide(configLayer(undefined))),
    );
    expect(result.tools).toEqual([
      { id: "app:config:get", summary: "App config", source: "default+allow", destructive: false },
      { id: "app:info", summary: "Show app info", source: "default", destructive: false },
    ]);
  });

  test("deny (global config) removes an id from the effective list", async () => {
    const result = await Effect.runPromise(
      mcpListResult(registry, { allow: ["app:config:get"] }).pipe(
        Effect.provide(configLayer({ deny: ["app:info"] })),
      ),
    );
    expect(result.tools.map((tool) => tool.id)).toEqual(["app:config:get"]);
  });

  test("an allowed plugin command whose id spells a built-in alias is never listed", async () => {
    // Given: a plugin owner of share:list, the alias that runs the built-in app:share:list
    const plugin = {
      ...entry("share:list", "Plugin share list"),
      plugin: { name: "@example/share", source: "external" as const },
    };

    // When: listing with the plugin id explicitly allowed
    const result = await Effect.runPromise(
      mcpListResult({ commandEntries: [...registry.commandEntries, plugin] }, { allow: ["share:list"] }).pipe(
        Effect.provide(configLayer(undefined)),
      ),
    );

    // Then: only the built-in tools are listed, as dispatch routes share:list to the built-in
    expect(result.tools.map((tool) => tool.id)).toEqual(["app:config:get", "app:info"]);
  });

  test("global config tooling exposes registered tooling entries in the list result", async () => {
    const result = await Effect.runPromise(
      mcpListResult(
        mcpRegistryWithToolingEntries(registry, [
          {
            id: "app:composer",
            summary: "Run Composer",
            _tag: "Ready",
            sourceKind: "tooling",
            visibility: "public",
            input: Result.getOrThrow(normalizeToolingInput("composer", {})),
          },
        ]),
        {},
      ).pipe(Effect.provide(configLayer({ tooling: true }))),
    );

    expect(result.tools).toContainEqual({
      id: "app:composer",
      summary: "Run Composer",
      source: "tooling",
      destructive: false,
    });
  });

  test("reports an unresolved allowance as a pending diagnostic instead of a tool", async () => {
    const result = await Effect.runPromise(
      mcpListResult(registry, { allow: ["bogus:id"] }).pipe(Effect.provide(configLayer(undefined))),
    );
    expect(result.tools.map((tool) => tool.id)).not.toContain("bogus:id");
    expect(result.diagnostics).toContainEqual({
      _tag: "McpPendingAllowance",
      message: expect.stringContaining("bogus:id"),
      remediation: expect.stringContaining("appPath"),
    });
  });

  test("fails with McpToolInputError when the app config umbrella is explicitly allowed", async () => {
    const projected = mcpRegistryFromBuiltIns([{ spec: entry("app:config", "App config").spec }]);

    const exit = await Effect.runPromiseExit(
      mcpListResult(projected, { allow: ["app:config"] }).pipe(Effect.provide(configLayer(undefined))),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = Cause.findError(exit.cause);
      expect(Result.isSuccess(error)).toBe(true);
      if (Result.isFailure(error)) throw error.failure;
      expect(error.success).toBeInstanceOf(McpToolInputError);
      if (error.success instanceof McpToolInputError) {
        expect(error.success.toolId).toBe("app:config");
      }
    }
  });

  test("fails with McpToolInputError before cataloging when unsafe app config ids are flag-allowed", async () => {
    for (const id of appConfigUnsafeIds) {
      const exit = await Effect.runPromiseExit(
        mcpListResult(fullRegistry(), { allow: [id] }).pipe(Effect.provide(configLayer(undefined))),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const error = Cause.findError(exit.cause);
        expect(Result.isSuccess(error)).toBe(true);
        if (Result.isFailure(error)) throw error.failure;
        expect(error.success).toBeInstanceOf(McpToolInputError);
        if (error.success instanceof McpToolInputError) expect(error.success.toolId).toBe(id);
      }
    }
  });

  test("fails with McpToolInputError before cataloging when unsafe app config ids are globally allowed", async () => {
    for (const id of appConfigUnsafeIds) {
      const exit = await Effect.runPromiseExit(
        mcpListResult(fullRegistry(), {}).pipe(Effect.provide(configLayer({ allow: [id] }))),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const error = Cause.findError(exit.cause);
        expect(Result.isSuccess(error)).toBe(true);
        if (Result.isFailure(error)) throw error.failure;
        expect(error.success).toBeInstanceOf(McpToolInputError);
        if (error.success instanceof McpToolInputError) expect(error.success.toolId).toBe(id);
      }
    }
  });
});
