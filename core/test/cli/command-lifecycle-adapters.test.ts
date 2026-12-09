import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as tooling from "@lando/engine/operations/tooling";
import { effectiveBootstrapForCommand } from "@lando/engine/runtime/cli-options";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { EventService, type EventServiceShape, type LandoEvent } from "@lando/sdk/services";
import { Effect, Layer, Queue, Stream } from "effect";
import { resolveBuiltInCommand } from "../../src/cli/built-in-command-registry.ts";
import { runMetaVersion } from "../../src/cli/cli-adapters/meta-plugin.ts";
import { landoSpecForId } from "../../src/cli/compiled-argv.ts";
import { compiledCommandInputFromArgv } from "../../src/cli/compiled-input.ts";
import * as compiledRuntime from "../../src/cli/compiled-runtime.ts";
import {
  activeCommandId,
  beginNestedCommandInvocation,
  getActiveCommandInvocation,
  resetActiveCommandInvocation,
  setActiveCommandId,
} from "../../src/cli/compiled-runtime.ts";
import { runDynamicTooling } from "../../src/cli/dynamic-tooling.ts";
import { COMMAND_REGISTRY_MANIFEST } from "../../src/cli/generated/command-registry-manifest.ts";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary.ts";

afterEach(() => {
  setActiveCommandId("cli:unknown");
  resetActiveCommandInvocation("cli:unknown", []);
});

describe("CLI lifecycle adapters", () => {
  test("meta version replaces stale invocation identity when called directly", async () => {
    // Given
    const runCompiledCommand = spyOn(compiledRuntime, "runCompiledCommand").mockResolvedValue();
    setActiveCommandId("--version");
    resetActiveCommandInvocation("--version", ["stale"]);

    // When
    try {
      await runMetaVersion();
    } finally {
      runCompiledCommand.mockRestore();
    }

    // Then
    expect(activeCommandId()).toBe("meta:version");
    const invocation = getActiveCommandInvocation();
    expect(invocation).toMatchObject({
      commandId: "meta:version",
      argv: [],
    });
    expect(typeof invocation?.invocationId).toBe("string");
    expect(invocation?.invocationId?.length).toBeGreaterThan(0);
    expect(invocation?.parentInvocationId).toBeUndefined();
  });

  test("dynamic tooling replaces stale identity without retaining pre-admission values", async () => {
    // Given
    const runCompiledCommand = spyOn(compiledRuntime, "runCompiledCommand").mockResolvedValue();
    setActiveCommandId("stale:command");
    resetActiveCommandInvocation("stale:command", ["stale"]);

    // When
    try {
      await runDynamicTooling(["missing-lifecycle-test-tool", "--verbose", "target"]);
    } finally {
      runCompiledCommand.mockRestore();
    }

    // Then
    expect(activeCommandId()).toBe("app:missing-lifecycle-test-tool");
    expect(getActiveCommandInvocation()).toMatchObject({
      commandId: "app:missing-lifecycle-test-tool",
      argv: [],
      flags: {},
      args: {},
    });
  });

  test("dynamic tooling consumes only Lando's leading separator", async () => {
    const runCompiledCommand = spyOn(compiledRuntime, "runCompiledCommand").mockResolvedValue();
    const runTooling = spyOn(tooling, "runTooling").mockReturnValue(
      Effect.succeed({ tool: "drush", service: "", exitCode: 0, stdout: "", stderr: "" }),
    );
    try {
      await runDynamicTooling(["drush", "--", "status", "--format=json", "--", "literal argument"]);
      expect(getActiveCommandInvocation()).toMatchObject({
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
      expect(getActiveCommandInvocation()).toMatchObject({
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
    const commandId = resolveBuiltInCommand("start")?.spec.id ?? "cli:unknown";
    setActiveCommandId(commandId);
    resetActiveCommandInvocation(commandId, []);

    // When
    const input = compiledCommandInputFromArgv(commandId, []);

    // Then
    expect(input.args).toEqual({});
    expect(getActiveCommandInvocation()).toMatchObject({
      commandId: "app:start",
      argv: [],
      args: {},
    });
  });

  test("nested command invocation carries outer id as parent", () => {
    resetActiveCommandInvocation("app:start", ["--yes"]);
    const outer = getActiveCommandInvocation();
    expect(outer?.invocationId).toBeDefined();
    const nested = beginNestedCommandInvocation("app:rebuild", []);
    expect(nested.commandId).toBe("app:rebuild");
    expect(nested.invocationId).toBeDefined();
    expect(nested.invocationId).not.toBe(outer?.invocationId);
    expect(nested.parentInvocationId).toBe(outer?.invocationId);
  });

  test("representative command specs retain every lifecycle bootstrap depth", () => {
    // Given / When
    const declarations = [
      ["meta:version", landoSpecForId("meta:version")?.bootstrap],
      ["meta:update", landoSpecForId("meta:update")?.bootstrap],
      ["meta:setup", landoSpecForId("meta:setup")?.bootstrap],
      ["app:start", landoSpecForId("app:start")?.bootstrap],
      // meta:doctor deliberately declares `none` and builds the provider runtime
      // itself so a bootstrap failure degrades to a self check (doctor-bootstrap.ts).
      ["meta:doctor", landoSpecForId("meta:doctor")?.bootstrap],
    ];

    // Then
    expect(declarations).toEqual([
      ["meta:version", "none"],
      ["meta:update", "plugins"],
      ["meta:setup", "provider"],
      ["app:start", "app"],
      ["meta:doctor", "none"],
    ]);
    expect(COMMAND_REGISTRY_MANIFEST.commands["meta:version"]?.spec.bootstrap).toBe("none");
    expect(COMMAND_REGISTRY_MANIFEST.commands["meta:update"]?.spec.bootstrap).toBe("plugins");
    expect(COMMAND_REGISTRY_MANIFEST.commands["meta:mcp"]?.spec.bootstrap).toBe("plugins");
    expect(COMMAND_REGISTRY_MANIFEST.commands["apps:list"]?.spec.bootstrap).toBe("minimal");
    expect(COMMAND_REGISTRY_MANIFEST.commands["app:config:translate"]?.spec.bootstrap).toBe("plugins");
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

    expect(ids.filter((id) => landoSpecForId(id)?.completion === undefined)).toEqual([]);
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
      const spec = landoSpecForId(id);
      const completion = spec?.completion;
      if (completion === undefined || spec === undefined) throw new Error(`${id} lacks completion`);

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
