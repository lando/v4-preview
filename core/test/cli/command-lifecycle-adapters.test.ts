import { describe, expect, spyOn, test } from "bun:test";
import * as tooling from "@lando/engine/operations/tooling";
import { effectiveBootstrapForCommand } from "@lando/engine/runtime/cli-options";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { EventService, type EventServiceShape, type LandoEvent } from "@lando/sdk/services";
import { Effect, Layer, Queue, Stream } from "effect";
import { builtInMeta } from "../../src/cli/built-in-command-meta.ts";
import { resolveBuiltInCommand } from "../../src/cli/built-in-command-registry.ts";
import { compiledCommandInputFromArgv, createInvocationSnapshot } from "../../src/cli/command-input.ts";
import * as compiledRuntime from "../../src/cli/compiled-runtime.ts";
import { runDynamicTooling } from "../../src/cli/dynamic-tooling.ts";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary.ts";
import { runBuiltInCommand } from "../../src/cli/run-built-in-command.ts";
import { builtInSpec } from "../_support/built-in-specs.ts";

describe("CLI lifecycle adapters", () => {
  test("meta:version passes a fresh canonical invocation snapshot to runCompiledCommand", async () => {
    // Given
    const entry = resolveBuiltInCommand("meta:version");
    if (entry === undefined) throw new Error("Missing built-in meta:version entry");
    const runCompiledCommand = spyOn(compiledRuntime, "runCompiledCommand").mockResolvedValue();

    // When
    try {
      await runBuiltInCommand(entry, { argv: [], tailStart: 0 });
    } finally {
      const options = runCompiledCommand.mock.calls[0]?.[3];
      runCompiledCommand.mockRestore();

      // Then
      expect(options?.commandId).toBe("meta:version");
      expect(options?.invocation).toMatchObject({
        commandId: "meta:version",
        argv: [],
      });
      expect(typeof options?.invocation?.invocationId).toBe("string");
      expect(options?.invocation?.invocationId?.length).toBeGreaterThan(0);
      expect(options?.invocation?.parentInvocationId).toBeUndefined();
    }
  });

  test("dynamic tooling passes a clean canonical command identity without pre-admission values", async () => {
    // Given
    const runCompiledCommand = spyOn(compiledRuntime, "runCompiledCommand").mockResolvedValue();

    // When
    try {
      await runDynamicTooling(["missing-lifecycle-test-tool", "--verbose", "target"]);
    } finally {
      const options = runCompiledCommand.mock.calls[0]?.[3];
      runCompiledCommand.mockRestore();

      // Then
      expect(options?.commandId).toBe("app:missing-lifecycle-test-tool");
      expect(options?.invocation).toMatchObject({
        commandId: "app:missing-lifecycle-test-tool",
        argv: [],
        flags: {},
        args: {},
      });
    }
  });

  test("dynamic tooling consumes only Lando's leading separator", async () => {
    const runCompiledCommand = spyOn(compiledRuntime, "runCompiledCommand").mockImplementation(
      async (effect) => {
        await Effect.runPromise(effect as Effect.Effect<unknown>);
      },
    );
    const runTooling = spyOn(tooling, "runTooling").mockReturnValue(
      Effect.succeed({ tool: "drush", service: "", exitCode: 0, stdout: "", stderr: "" }),
    );
    try {
      await runDynamicTooling(["drush", "--", "status", "--format=json", "--", "literal argument"]);
      expect(runCompiledCommand.mock.calls[0]?.[3]?.invocation).toMatchObject({
        commandId: "app:drush",
        argv: [],
        flags: {},
        args: {},
      });
      expect(runTooling.mock.calls[0]?.[0].input).toEqual({
        _tag: "RawArgv",
        argv: ["status", "--format=json", "--", "literal argument"],
      });

      await runDynamicTooling(["drush", "status", "--", "--format=json"]);
      expect(runCompiledCommand.mock.calls[1]?.[3]?.invocation).toMatchObject({
        commandId: "app:drush",
        argv: [],
        flags: {},
        args: {},
      });
      expect(runTooling.mock.calls[1]?.[0].input).toEqual({
        _tag: "RawArgv",
        argv: ["status", "--", "--format=json"],
      });
    } finally {
      runCompiledCommand.mockRestore();
      runTooling.mockRestore();
    }
  });

  test("compiled alias input retains the canonical command identity", () => {
    // Given
    const commandId = resolveBuiltInCommand("start")?.id ?? "cli:unknown";

    // When
    const input = compiledCommandInputFromArgv(commandId, []);
    const snapshot = createInvocationSnapshot(commandId, input);

    // Then
    expect(input.args).toEqual({});
    expect(snapshot).toMatchObject({
      commandId: "app:start",
      argv: [],
      args: {},
    });
  });

  test("representative command specs retain every lifecycle bootstrap depth", () => {
    // Given / When
    const declarations = [
      ["meta:version", builtInSpec("meta:version").bootstrap],
      ["meta:update", builtInSpec("meta:update").bootstrap],
      ["meta:setup", builtInSpec("meta:setup").bootstrap],
      ["app:start", builtInSpec("app:start").bootstrap],
      // meta:doctor deliberately declares `none` and builds the provider runtime
      // itself so a bootstrap failure degrades to a self check (doctor-bootstrap.ts).
      ["meta:doctor", builtInSpec("meta:doctor").bootstrap],
    ];

    // Then
    expect(declarations).toEqual([
      ["meta:version", "none"],
      ["meta:update", "plugins"],
      ["meta:setup", "provider"],
      ["app:start", "app"],
      ["meta:doctor", "none"],
    ]);
    expect(builtInMeta("meta:version").bootstrap).toBe("none");
    expect(builtInMeta("meta:update").bootstrap).toBe("plugins");
    expect(builtInMeta("meta:mcp").bootstrap).toBe("plugins");
    expect(builtInMeta("apps:list").bootstrap).toBe("minimal");
    expect(builtInMeta("app:config:translate").bootstrap).toBe("plugins");
  });

  test("notification policy promotes configured lower tiers without changing cold declarations", () => {
    // Given: representative commands declared at each lifecycle-producing lower tier.
    const configured = ["meta:version", "apps:list", "meta:mcp"];

    // When/Then: configured commands promote, while unconfigured declarations remain cold.
    expect(effectiveBootstrapForCommand("meta:version", "none", configured)).toBe("none");
    expect(effectiveBootstrapForCommand("apps:list", "minimal", configured)).toBe("commands");
    expect(effectiveBootstrapForCommand("meta:mcp", "plugins", configured)).toBe("commands");
    expect(effectiveBootstrapForCommand("meta:version", "none", [])).toBe("none");
    // meta:doctor is exempt: promoting it would eagerly build the fallible
    // runtime it is supposed to diagnose, defeating safe mode.
    expect(effectiveBootstrapForCommand("meta:doctor", "none", ["meta:doctor"])).toBe("none");
    expect(effectiveBootstrapForCommand("meta:uninstall", "none", ["meta:uninstall"])).toBe("none");
    expect(effectiveBootstrapForCommand("apps:list", "minimal", [])).toBe("minimal");
    expect(effectiveBootstrapForCommand("meta:mcp", "plugins", [])).toBe("plugins");
    expect(effectiveBootstrapForCommand("meta:update", "plugins", [])).toBe("commands");
    expect(effectiveBootstrapForCommand("app:start", "app", ["app:start"])).toBe("app");
  });

  test("every result-driven nonzero exit declares its lifecycle exit-code policy", () => {
    const ids = [
      "app:config:lint",
      "app:includes:update",
      "app:includes:verify",
      "app:exec",
      "app:ssh",
      "app:shell",
      "meta:plugin:build",
      "meta:plugin:publish",
      "meta:plugin:test",
      "meta:uninstall",
    ];

    expect(ids.filter((id) => builtInSpec(id).completion === undefined)).toEqual([]);
  });

  test("result-driven plugin commands publish and apply their nonzero lifecycle exit code", async () => {
    const ids = ["meta:plugin:build", "meta:plugin:publish", "meta:plugin:test"];

    for (const id of ids) {
      // Given
      const events: LandoEvent[] = [];
      const exitCodes: number[] = [];
      const eventService: EventServiceShape = EventService.of({
        publish: (event) => Effect.sync(() => events.push(event)),
        subscribe: () => Stream.empty,
        subscribeQueue: Effect.gen(function* () {
          return yield* Queue.unbounded<LandoEvent>();
        }),
        waitFor: () => Effect.never,
        subscribeWithHistory: () => Effect.never,
        waitForAny: () => Effect.never,
        query: () => Effect.succeed([]),
      });
      const spec = builtInSpec(id);
      const completion = spec.completion;
      if (completion === undefined) throw new Error(`${id} lacks completion`);

      // When
      await runWithRendererHandling(Effect.succeed({ exitCode: 17 }), {
        runtime: Layer.succeed(EventService, eventService),
        rendererMode: "plain",
        command: id,
        invocation: { commandId: id, argv: [], args: {}, flags: {}, cwd: "/workspace/plugin" },
        resultSchema: spec.resultSchema,
        io: createBufferedRendererIO(),
        render: () => undefined,
        completion: (value) => completion(value, {}),
        setExitCode: (code) => exitCodes.push(code),
        formatError: ({ error }) => String(error),
      });

      // Then
      expect(events.at(-1)).toMatchObject({ _tag: `cli-${id}-error`, exitCode: 17 });
      expect(exitCodes).toEqual([17]);
    }
  });
});
