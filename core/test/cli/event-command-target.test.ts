import { describe, expect, test } from "bun:test";
import { attachEffectiveTooling } from "@lando/engine/planner/effective-tooling";
import { PluginContributionGraph } from "@lando/engine/plugins/contribution-graph";
import { InlineScratchInvocation } from "@lando/engine/services/event-command-executor";
import { PluginDescriptorMismatchError, PluginLoadError, ToolingCommandLookupError } from "@lando/sdk/errors";
import type { ExecutableCommandLoader, ExecutableCommandSpec } from "@lando/sdk/plugins";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type CommandContribution,
  ProviderId,
  ToolingTaskShape,
} from "@lando/sdk/schema";
import { Cause, Context, DateTime, Effect, Exit, Result, Schema } from "effect";
import { builtInCommandEntries } from "../../src/cli/built-in-command-registry.ts";
import { loadPluginSpec, resolveEventCommandTarget } from "../../src/cli/event-command-target.ts";

const builtInEntry = builtInCommandEntries.find((entry) => entry.id === "app:start");
if (builtInEntry === undefined) throw new Error("Missing built-in app:start command entry.");

const makePlan = (): AppPlan =>
  attachEffectiveTooling(
    {
      events: {},
      id: AppId.make("demo"),
      name: "demo",
      slug: "demo",
      root: AbsolutePath.make("/workspace/demo"),
      provider: ProviderId.make("test"),
      services: {},
      routes: [],
      stores: [],
      fileSync: [],
      metadata: {
        resolvedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
        source: "/tmp/.lando.yml",
        runtime: 4 as const,
      },
      extensions: {},
    },
    { lint: { cmds: ["bun run lint"], description: "Run lint" } },
  );

const makePluginSpec = (id = "db:import", namespace = "db"): ExecutableCommandSpec => ({
  id,
  summary: "Import a database dump.",
  namespace,
  bootstrap: "app",
  flags: {},
  args: {},
  strict: false,
  run: () => Effect.void,
  resultSchema: Schema.Unknown,
});

const loadSpec = (spec: ExecutableCommandSpec, policy: Pick<CommandContribution, "destructive"> = {}) =>
  loadPluginSpec(spec.id, "fixture", async () => spec, {
    id: spec.id,
    summary: "Import a database dump.",
    ...policy,
  });

const makeRuntimeContext = (id: string, load: ExecutableCommandLoader): Context.Context<never> =>
  Context.add(Context.empty(), PluginContributionGraph, {
    plugins: [],
    globalPlugins: [],
    certificateAuthorities: [],
    commands: [
      {
        id,
        descriptor: { id, summary: "Import a database dump." },
        pluginName: "example-plugin",
        source: "system",
        load,
      },
    ],
    hostContext: Context.empty(),
  });

describe("resolveEventCommandTarget", () => {
  test("retained scratch commands resolve only captured tooling, scoped to the owning plan", async () => {
    const plan = makePlan();
    const context = makeRuntimeContext("db:import", () =>
      Promise.reject(new Error("Unexpected plugin load")),
    );
    const lookup = (command: string, target = plan) =>
      Effect.runPromise(
        resolveEventCommandTarget(command, context, [builtInEntry], target).pipe(
          Effect.provideService(InlineScratchInvocation, { plan, agentEnvAllowlist: [] }),
          Effect.result,
        ),
      );
    expect(await lookup("app:lint")).toMatchObject({ _tag: "Success", success: { kind: "tooling" } });
    for (const command of ["app:missing", "app:start", "db:import"])
      expect(await lookup(command)).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ToolingCompileError" },
      });
    expect(await lookup("app:start", { ...plan, root: AbsolutePath.make("/workspace/other") })).toMatchObject(
      { _tag: "Success", success: { kind: "built-in" } },
    );
  });

  test.each([
    { args: { file: { type: "string", stdio: "stderr" } } },
    { args: { file: { type: "string", stdio: "stdin", multiple: true } } },
    { args: { file: { type: "option", stdio: "stdin", valueType: "integer" } } },
    { args: { file: { type: "number", stdio: "stdin" } } },
    { args: { file: { type: "string", stdio: "stdout", default: "-" } } },
    { args: { first: { type: "string", stdio: "stdout" }, second: { type: "string", stdio: "stdout" } } },
    { flags: { file: { type: "string", stdio: "stdin" } } },
    { stdio: () => ({ stdout: true }) },
  ])("rejects an invalid stdio declaration %j", async (declaration) => {
    const spec = Object.assign(makePluginSpec("db:inspect"), declaration);
    const exit = await Effect.runPromiseExit(loadSpec(spec));
    const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
    expect(error).toBeInstanceOf(PluginLoadError);
    if (error instanceof PluginLoadError) expect(error.remediation).toContain("positional arg");
  });

  test.each([
    { declared: true, resolved: "always", flags: ["yes"] },
    { declared: "when-needed", resolved: "when-needed", flags: ["yes"] },
    { declared: false, resolved: undefined, flags: [] },
    { declared: undefined, resolved: undefined, flags: [] },
  ] as const)(
    "takes the policy from the manifest and supplies its yes flag: %j",
    async ({ declared, resolved, flags }) => {
      // Given a module that declares nothing about consent, whatever its verb
      const spec = makePluginSpec("db:destroy");
      // When
      const loaded = await Effect.runPromise(
        loadSpec(spec, declared === undefined ? {} : { destructive: declared }),
      );
      // Then
      expect(loaded.destructive).toEqual(resolved);
      expect(Object.keys(loaded.flags ?? {})).toEqual([...flags]);
    },
  );

  test("a cached module takes each manifest's own policy", async () => {
    // Given one loader reached through two manifests
    const load = async () => makePluginSpec();
    const descriptor = { id: "db:import", summary: "Import a database dump." };
    // When
    const plain = await Effect.runPromise(loadPluginSpec("db:import", "fixture", load, descriptor));
    const declared = await Effect.runPromise(
      loadPluginSpec("db:import", "fixture", load, { ...descriptor, destructive: true }),
    );
    // Then
    expect([plain.destructive, declared.destructive]).toEqual([undefined, "always"]);
  });

  test("keeps the yes flag a command describes itself", async () => {
    const spec = {
      ...makePluginSpec(),
      flags: { yes: { type: "boolean" as const, description: "Overwrite the tables." } },
    };
    const loaded = await Effect.runPromise(loadSpec(spec, { destructive: true }));
    expect(loaded.flags?.yes?.description).toBe("Overwrite the tables.");
  });

  test.each([
    { flags: { purge: { type: "boolean" } }, loads: true },
    { flags: { purge: { type: "string" } }, loads: false },
    { flags: {}, loads: false },
  ] as const)(
    "requires the flag acknowledgeWith names to be a declared boolean: %j",
    async ({ flags, loads }) => {
      // When
      const result = await Effect.runPromise(
        Effect.result(
          loadSpec({ ...makePluginSpec(), flags }, { destructive: { acknowledgeWith: "purge" } }),
        ),
      );
      // Then it is validated, never added, and brings no yes
      if (loads) {
        expect(Result.isSuccess(result) ? Object.keys(result.success.flags ?? {}) : undefined).toEqual([
          "purge",
        ]);
      } else {
        expect(Result.isFailure(result) ? result.failure : undefined).toMatchObject({
          _tag: "PluginDescriptorMismatchError",
          message: expect.stringContaining("purge"),
        });
      }
    },
  );

  test.each([true, false])(
    "rejects a module-level destructive: %j and shows the manifest line",
    async (value) => {
      // Given
      const spec = Object.assign(makePluginSpec(), { destructive: value });
      // When
      const result = await Effect.runPromise(Effect.result(loadSpec(spec)));
      // Then
      const error = Result.isFailure(result) ? result.failure : undefined;
      expect(error).toBeInstanceOf(PluginDescriptorMismatchError);
      expect(error?.remediation).toContain(
        '`"destructive": true` to the db:import entry under landoPlugin.contributes.commands in package.json',
      );
    },
  );

  test("rejects a matching but noncanonical id at load time", async () => {
    // Given
    const spec = makePluginSpec("DB:inspect", "DB");
    // When
    const result = await Effect.runPromise(Effect.result(loadSpec(spec)));
    // Then
    expect(Result.isFailure(result) ? result.failure : undefined).toBeInstanceOf(
      PluginDescriptorMismatchError,
    );
  });

  test.each([null, "parser", false, undefined])("rejects nonfunction flag parse %j", async (parse) => {
    // Given
    const spec = Object.assign(makePluginSpec(), { flags: { value: { type: "string", parse } } });
    // When
    const result = await Effect.runPromise(Effect.result(loadSpec(spec)));
    // Then
    expect(Result.isFailure(result) ? result.failure : undefined).toBeInstanceOf(
      PluginDescriptorMismatchError,
    );
  });

  test("accepts boolean sensitive on flags and args and rejects non-boolean sensitive declarations", async () => {
    const valid = Object.assign(makePluginSpec(), {
      flags: { header: { type: "string", sensitive: true } },
      args: { credential: { type: "string", sensitive: true } },
    });
    const loaded = await Effect.runPromise(loadSpec(valid));
    expect(loaded.flags?.header?.sensitive).toBe(true);
    expect(loaded.args?.credential?.sensitive).toBe(true);

    for (const invalid of [
      { flags: { header: { type: "string", sensitive: "yes" } } },
      { args: { file: { type: "string", sensitive: "yes" } } },
    ]) {
      const spec = Object.assign(makePluginSpec(), invalid);
      const result = await Effect.runPromise(Effect.result(loadSpec(spec)));
      expect(Result.isFailure(result) ? result.failure : undefined).toBeInstanceOf(
        PluginDescriptorMismatchError,
      );
    }
  });

  for (const [name, yes] of [
    ["string type", { type: "string" }],
    ["automatic confirmation", { type: "boolean", default: true }],
    ["multiple", { type: "boolean", multiple: false }],
    ["parser", { type: "boolean", parse: (value: string) => value }],
    ["options", { type: "boolean", options: [] }],
    ["required", { type: "boolean", required: false }],
    ["value type", { type: "boolean", valueType: "string" }],
  ] as const) {
    test(`rejects a reserved yes declaration with ${name}`, async () => {
      // Given
      const spec = { ...makePluginSpec(), flags: { yes } };
      const context = makeRuntimeContext(spec.id, async () => spec);
      // When
      const exit = await Effect.runPromiseExit(resolveEventCommandTarget(spec.id, context, []));
      // Then
      const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
      expect(error).toBeInstanceOf(PluginDescriptorMismatchError);
    });
  }

  test("preserves normalization failure tags instead of creating a fallback declaration", async () => {
    // Given
    const task = Schema.decodeUnknownSync(ToolingTaskShape)({
      cmd: ["echo"],
      args: { first: { order: 1 }, second: { order: 1 } },
    });
    const plan = attachEffectiveTooling(makePlan(), { invalid: task });
    // When
    const result = await Effect.runPromise(
      Effect.result(resolveEventCommandTarget("app:invalid", Context.empty(), [], plan)),
    );
    // Then
    expect(Result.isFailure(result) ? result.failure : undefined).toMatchObject({
      _tag: "ToolingCompileError",
      tool: "invalid",
      source: { path: plan.metadata.source, task: "invalid" },
    });
  });
  test("orders tooling arguments in the shared declaration after schema decode", async () => {
    // Given
    const task = Schema.decodeUnknownSync(ToolingTaskShape)({
      cmd: ["echo"],
      args: { second: { order: 2 }, first: { order: 1 } },
    });
    const plan = attachEffectiveTooling(makePlan(), { ordered: task });
    // When
    const target = await Effect.runPromise(
      resolveEventCommandTarget("app:ordered", Context.empty(), [], plan),
    );
    // Then
    expect(target.kind).toBe("tooling");
    if (target.kind !== "tooling") throw new Error("Expected a tooling target");
    expect(target.toolingInput.args.map((arg) => arg.name)).toEqual(["first", "second"]);
    expect(target.spec.args).toBeUndefined();
  });
  test("resolves a built-in target without weakening its command spec", async () => {
    // Given
    const effect = resolveEventCommandTarget("app:start", Context.empty(), [builtInEntry]);

    // When
    const target = await Effect.runPromise(effect);

    // Then
    expect(target.kind).toBe("built-in");
    expect(target.spec.id).toBe("app:start");
    expect(target.spec).toBe(await builtInEntry.load());
  });

  test("classifies plugin-owned commands even when they share a core namespace", async () => {
    // Given
    const spec = makePluginSpec("meta:example:hello", "meta");
    const context = makeRuntimeContext(spec.id, () => Promise.resolve(spec));

    // When
    const target = await Effect.runPromise(
      resolveEventCommandTarget("meta:example:hello", context, [builtInEntry]),
    );

    // Then
    expect(target.kind).toBe("plugin");
    expect(target.spec.id).toBe("meta:example:hello");
  });

  test("resolves only an exact app tooling target", async () => {
    // Given
    const plan = makePlan();

    // When
    const target = await Effect.runPromise(
      resolveEventCommandTarget("app:lint", Context.empty(), [builtInEntry], plan),
    );

    // Then
    expect(target.kind).toBe("tooling");
    expect(target.spec.id).toBe("app:lint");
  });

  test("a tooling task outranks a plugin command with the same app: id, as in dispatch", async () => {
    // Given
    let pluginLoads = 0;
    const spec = makePluginSpec("app:lint", "app");
    const context = makeRuntimeContext(spec.id, async () => {
      pluginLoads += 1;
      return spec;
    });

    // When
    const target = await Effect.runPromise(
      resolveEventCommandTarget("app:lint", context, [builtInEntry], makePlan()),
    );

    // Then
    expect(target.kind).toBe("tooling");
    expect(pluginLoads).toBe(0);
  });

  test("a plugin command still answers an app: id no task or script claims", async () => {
    // Given
    const spec = makePluginSpec("app:report", "app");
    const context = makeRuntimeContext(spec.id, () => Promise.resolve(spec));

    // When
    const target = await Effect.runPromise(
      resolveEventCommandTarget("app:report", context, [builtInEntry], makePlan()),
    );

    // Then
    expect(target).toMatchObject({ kind: "plugin", spec: { id: "app:report" } });
  });

  test("resolves a namespaced app tooling target", async () => {
    // Given
    const plan = attachEffectiveTooling(makePlan(), {
      "db:wait": { cmds: ["db-ready"], description: "Wait for the database" },
    });

    // When
    const target = await Effect.runPromise(
      resolveEventCommandTarget("app:db:wait", Context.empty(), [builtInEntry], plan),
    );

    // Then
    expect(target.kind).toBe("tooling");
    expect(target.spec.id).toBe("app:db:wait");
  });

  test("caches a validated plugin loader after the first resolution", async () => {
    // Given
    let calls = 0;
    const loader: ExecutableCommandLoader = () => {
      calls += 1;
      return Promise.resolve(makePluginSpec());
    };
    const context = makeRuntimeContext("db:import", loader);

    // When
    await Effect.runPromise(resolveEventCommandTarget("db:import", context, [builtInEntry]));
    await Effect.runPromise(resolveEventCommandTarget("db:import", context, [builtInEntry]));

    // Then
    expect(calls).toBe(1);
  });

  test("revalidates a cached plugin spec against each declared command id", async () => {
    // Given
    const loader: ExecutableCommandLoader = () => Promise.resolve(makePluginSpec("db:import"));
    const importContext = makeRuntimeContext("db:import", loader);
    const exportContext = makeRuntimeContext("db:export", loader);

    // When
    await Effect.runPromise(resolveEventCommandTarget("db:import", importContext, [builtInEntry]));
    const exit = await Effect.runPromiseExit(
      resolveEventCommandTarget("db:export", exportContext, [builtInEntry]),
    );

    // Then
    const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
    expect(error).toBeInstanceOf(PluginDescriptorMismatchError);
    if (error instanceof PluginDescriptorMismatchError) {
      expect(error.declared).toContain("id=db:export");
      expect(error.provided).toContain("id=db:import");
    }
  });

  test("does not cache a plugin spec that fails descriptor validation", async () => {
    // Given
    let calls = 0;
    const loader: ExecutableCommandLoader = () => {
      calls += 1;
      return calls === 1
        ? Promise.resolve(
            JSON.parse(
              '{"id":"db:ship","summary":"Ship","namespace":"wrong","bootstrap":"bogus","run":{},"resultSchema":null}',
            ),
          )
        : Promise.resolve(makePluginSpec());
    };
    const context = makeRuntimeContext("db:import", loader);

    // When
    const invalid = await Effect.runPromiseExit(
      resolveEventCommandTarget("db:import", context, [builtInEntry]),
    );
    const retry = await Effect.runPromiseExit(
      resolveEventCommandTarget("db:import", context, [builtInEntry]),
    );

    // Then
    expect(Exit.isFailure(invalid)).toBe(true);
    expect(Exit.isSuccess(retry)).toBe(true);
    expect(calls).toBe(2);
    const error = Exit.isFailure(invalid) ? Cause.squash(invalid.cause) : undefined;
    expect(error).toBeInstanceOf(PluginDescriptorMismatchError);
    if (error instanceof PluginDescriptorMismatchError) {
      expect(error.declared).toEqual([
        "id=db:import",
        "namespace=db",
        "bootstrap=valid",
        "resultSchema=schema",
        "streamingMode=absent-or-live",
        "flags.yes=absent-or-optional-boolean-default-false",
        "module.destructive=absent",
      ]);
      expect(error.provided).toEqual([
        "id=db:ship",
        "namespace=wrong",
        "bootstrap=bogus",
        "resultSchema=non-schema",
        "streamingMode=absent",
        "flags.yes=absent",
        "module.destructive=absent",
      ]);
    }
  });

  test("rejects bare and unknown namespaced ids as tagged lookup misses", async () => {
    // Given
    const plan = makePlan();

    // When
    const bare = await Effect.runPromiseExit(
      resolveEventCommandTarget("lint", Context.empty(), [builtInEntry], plan),
    );
    const nestedTool = await Effect.runPromiseExit(
      resolveEventCommandTarget("app:lint:extra", Context.empty(), [builtInEntry], plan),
    );

    // Then
    const bareError = Exit.isFailure(bare) ? Cause.squash(bare.cause) : undefined;
    const nestedError = Exit.isFailure(nestedTool) ? Cause.squash(nestedTool.cause) : undefined;
    expect(bareError).toBeInstanceOf(ToolingCommandLookupError);
    expect(nestedError).toBeInstanceOf(ToolingCommandLookupError);
    if (bareError instanceof ToolingCommandLookupError) expect(bareError.targetKind).toBe("built-in");
    if (nestedError instanceof ToolingCommandLookupError) expect(nestedError.targetKind).toBe("tooling");
  });

  test("rejects a non-canonical id even when a plugin graph publishes it", async () => {
    // Given
    const spec = makePluginSpec("DB:import", "DB");
    const context = makeRuntimeContext(spec.id, () => Promise.resolve(spec));

    // When
    const exit = await Effect.runPromiseExit(resolveEventCommandTarget("DB:import", context, [builtInEntry]));

    // Then
    const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
    expect(error).toBeInstanceOf(ToolingCommandLookupError);
    if (error instanceof ToolingCommandLookupError) expect(error.targetKind).toBe("plugin");
  });
});
