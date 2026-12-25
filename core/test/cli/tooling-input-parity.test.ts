import { expect, test } from "bun:test";
import { type AppHandleRuntimeServices, makeAppHandle } from "@lando/engine/app/handle";
import { makeAppLifecycle } from "@lando/engine/app/lifecycle";
import { appOperations } from "@lando/engine/app/operations";
import { compileToolingCommands } from "@lando/engine/cache/command-compiler";
import { ConfirmationPrompt } from "@lando/engine/operations/confirmation-prompt";
import { runTooling } from "@lando/engine/operations/tooling";
import { attachEffectiveTooling } from "@lando/engine/planner/effective-tooling";
import { dispatchTool } from "@lando/mcp/dispatch";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { RENDERER_CAPABILITIES_NONE } from "@lando/sdk/renderer";
import { AbsolutePath, AppId, type AppPlan, LandofileShape, ProviderId } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import {
  AppPlanner,
  LandofileService,
  Renderer,
  RuntimeProviderRegistry,
  ToolingEngine,
  type ToolingInvocation,
} from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Context, DateTime, Effect, Layer, Schema } from "effect";
import { mcpRegistryWithToolingEntries } from "../../src/cli/commands/meta/mcp.ts";
import { makeEventCommandExecutor } from "../../src/cli/event-command-executor.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";
import { currentTestPlan, environmentResolverLayer, literalLandofile } from "../_support/value-contracts.ts";
import { emptyConfigServiceLayer } from "./agent-env-test-config.ts";

const planFor = (landofile: LandofileShape): AppPlan =>
  attachEffectiveTooling(
    {
      events: {},
      id: AppId.make("input-parity"),
      name: "input-parity",
      slug: "input-parity",
      root: AbsolutePath.make(process.cwd()),
      provider: ProviderId.make("test"),
      services: {},
      routes: [],
      stores: [],
      fileSync: [],
      extensions: {},
      metadata: {
        resolvedAt: DateTime.makeUnsafe("2026-09-15T00:00:00Z"),
        source: "/app/.lando.yml",
        runtime: 4,
      },
    },
    landofile.tooling ?? {},
  );

const harnessLayer = (input: {
  readonly landofile: LandofileShape;
  readonly plan: AppPlan;
  readonly invocations: ToolingInvocation[];
  readonly exitCode: number;
}) =>
  Layer.mergeAll(
    environmentResolverLayer(),
    Layer.succeed(
      Context.Service<unknown>("parity-runtime"),
      Context.Service<unknown>("parity-runtime").of({}),
    ),
    Layer.succeed(
      LandofileService,
      LandofileService.of({ discover: Effect.succeed(literalLandofile(input.landofile, input.plan.root)) }),
    ),
    Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(currentTestPlan(input.plan)) })),
    Layer.succeed(
      Renderer,
      Renderer.of({
        id: "plain",
        capabilities: RENDERER_CAPABILITIES_NONE,
        message: { info: () => Effect.void, warn: () => Effect.void, error: () => Effect.void },
        output: { stdout: () => Effect.void, stderr: () => Effect.void, document: () => Effect.void },
      }),
    ),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("test")]),
      }),
    ),
    Layer.succeed(
      ToolingEngine,
      ToolingEngine.of({
        id: "capture",
        run: (invocation) =>
          Effect.sync(() => {
            input.invocations.push(invocation);
            return {
              tool: invocation.tool,
              service: ":lando",
              exitCode: input.exitCode,
              stdout: "",
              stderr: "",
            };
          }),
      }),
    ),
    Layer.succeed(RedactionService, makeRedactionService()),
    Layer.succeed(PrivateFileAccessService, PrivateFileAccessService.of(ownerOnlyFileAccess)),
    emptyConfigServiceLayer,
  );

test.each(
  Array.from({ length: 8 }, (_, seed) => ({
    exitCode: seed % 2 === 0 ? 0 : 7,
    loud: seed % 3 === 0,
    mode: seed % 4 === 0 ? "" : `a b-${seed}`,
  })),
)(
  "keeps CLI, event, MCP and library values equal for $mode/$loud/$exitCode",
  async ({ exitCode, loud, mode }) => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "input-parity",
      tooling: {
        inspect: {
          cmd: ["inspect"],
          flags: { mode: {}, loud: { boolean: true, default: true } },
          args: { second: { order: 2 }, first: { order: 1 } },
        },
      },
    });
    const plan = planFor(landofile);
    const invocations: ToolingInvocation[] = [];
    const layer = harnessLayer({ landofile, plan, invocations, exitCode });
    const structured = { flags: { loud, mode }, args: { second: "last", first: "--first" } };
    const registry = mcpRegistryWithToolingEntries(
      { commandEntries: [] },
      compileToolingCommands(landofile, createRedactor("secrets").redactString, {
        sourcePath: plan.metadata.source,
      }),
    );
    const entry = registry.toolingEntries?.[0];
    if (entry === undefined) throw new Error("Missing tooling MCP projection");
    // When
    const results = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(layer);
          const cli = yield* runTooling({
            name: "inspect",
            input: { _tag: "RawArgv", argv: [`--mode=${mode}`, `--loud=${loud}`, "--", "--first", "last"] },
          }).pipe(Effect.provide(context));
          const event = yield* makeEventCommandExecutor(context).run({
            command: "app:inspect",
            ...structured,
            argv: [],
            cwd: process.cwd(),
            plan,
          });
          const mcp = yield* dispatchTool(
            { toolId: entry.spec.id, input: structured },
            {
              registry: new Map([[entry.spec.id, entry]]),
              effective: new Set([entry.spec.id]),
              allowlistSource: "tooling",
              redactor: createRedactor("secrets"),
              resultRedactor: (tokens) => Effect.succeed(createRedactor("secrets", { values: tokens })),
              execute: (target, input) =>
                target.spec.run(input).pipe(
                  Effect.provide(context),
                  Effect.map((value) => ({ _tag: "success", value }) as const),
                  Effect.catch((error) =>
                    Effect.succeed({ _tag: "failure", error, additionalErrors: [] } as const),
                  ),
                ),
            },
          );
          const lifecycle = yield* makeAppLifecycle(yield* Effect.scope);
          const handle = makeAppHandle(
            {
              plan,
              root: plan.root,
              app: { kind: "user", id: plan.id, root: plan.root },
              landofile: literalLandofile(landofile, plan.root),
            },
            Context.makeUnsafe<AppHandleRuntimeServices>(context.mapUnsafe),
            appOperations,
            lifecycle,
          );
          const library = yield* handle.tooling("inspect", { input: { _tag: "NamedMaps", ...structured } });
          return { cli, event, mcp, library };
        }),
      ),
    );
    // Then
    expect(invocations).toHaveLength(4);
    expect(invocations[0]?.commands).toEqual([
      ["inspect", `--mode=${mode}`, ...(loud ? ["--loud"] : []), "--first", "last"],
    ]);
    expect(invocations[1]?.commands).toEqual(invocations[0]?.commands);
    expect(invocations[2]?.commands).toEqual(invocations[0]?.commands);
    expect(invocations[3]?.commands).toEqual(invocations[0]?.commands);
    expect(results.library.exitCode).toBe(exitCode);
    expect(results.library).not.toHaveProperty("redactionTokens");
    expect(results.cli.exitCode).toBe(exitCode);
    expect(results.event.exitCode).toBe(results.cli.exitCode);
    expect(results.mcp.envelope).toMatchObject({ result: { exitCode: results.cli.exitCode } });
    expect(results.mcp.ok).toBe(true);
  },
);

test("emits one ToolingInputError for an omitted non-trailing positional on CLI, event and MCP", async () => {
  // Given a declaration whose leading positional is optional and whose later positional has a default
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "input-parity",
    tooling: {
      inspect: { cmd: ["inspect"], args: { first: { order: 1 }, second: { order: 2, default: "b" } } },
    },
  });
  const plan = planFor(landofile);
  const invocations: ToolingInvocation[] = [];
  const layer = harnessLayer({ landofile, plan, invocations, exitCode: 0 });
  const registry = mcpRegistryWithToolingEntries(
    { commandEntries: [] },
    compileToolingCommands(landofile, createRedactor("secrets").redactString, {
      sourcePath: plan.metadata.source,
    }),
  );
  const entry = registry.toolingEntries?.[0];
  if (entry === undefined) throw new Error("Missing tooling MCP projection");
  // When each surface receives the input it cannot express
  const results = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(layer);
        const cli = yield* Effect.result(
          runTooling({ name: "inspect", input: { _tag: "RawArgv", argv: [] } }).pipe(Effect.provide(context)),
        );
        const event = yield* Effect.result(
          makeEventCommandExecutor(context).run({
            command: "app:inspect",
            flags: {},
            args: { second: "b" },
            argv: [],
            cwd: process.cwd(),
            plan,
          }),
        );
        const mcp = yield* Effect.result(
          entry.spec
            .run({ argv: [], flags: {}, args: { second: "b" }, interaction: "non-interactive" })
            .pipe(Effect.provide(context)),
        );
        return { cli, event, mcp };
      }),
    ),
  );
  // Then all three refuse with the identical tagged failure and nothing reaches the engine
  const expected = {
    _tag: "ToolingInputError",
    tool: "inspect",
    field: "first",
    message: "Positional argument first cannot be omitted before a later value.",
    remediation: expect.stringContaining("lando inspect"),
  };
  expect(results.cli).toMatchObject({ _tag: "Failure", failure: expected });
  expect(results.event).toMatchObject({ _tag: "Failure", failure: expected });
  expect(results.mcp).toMatchObject({ _tag: "Failure", failure: expected });
  expect(JSON.stringify(results.event)).toBe(JSON.stringify(results.cli));
  expect(JSON.stringify(results.mcp)).toBe(JSON.stringify(results.cli));
  expect(invocations).toHaveLength(0);
});

const destructiveApp = (destructive: boolean) =>
  Schema.decodeUnknownSync(LandofileShape)({
    name: "input-parity",
    tooling: { reset: { cmd: ["reset"], description: "Reset the database", destructive } },
  });

const consentHarness = async <A>(
  /** What the MCP client listed; the run always reads the destructive declaration. */
  listed: LandofileShape,
  run: (surfaces: {
    readonly mcp: (input: unknown, answer?: "accepted" | "declined") => Effect.Effect<unknown, unknown>;
    readonly event: (flags: Readonly<Record<string, unknown>>) => Effect.Effect<unknown, unknown>;
    readonly library: (options?: { readonly yes?: boolean }) => Effect.Effect<unknown, unknown>;
  }) => Effect.Effect<A, unknown>,
) => {
  const landofile = destructiveApp(true);
  const plan = planFor(landofile);
  const invocations: ToolingInvocation[] = [];
  const asked: string[] = [];
  const layer = harnessLayer({ landofile, plan, invocations, exitCode: 0 });
  const entry = mcpRegistryWithToolingEntries(
    { commandEntries: [] },
    compileToolingCommands(listed, createRedactor("secrets").redactString, {
      sourcePath: plan.metadata.source,
    }),
  ).toolingEntries?.[0];
  if (entry === undefined) throw new Error("Missing tooling MCP projection");
  const value = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(layer);
        const handle = makeAppHandle(
          {
            plan,
            root: plan.root,
            app: { kind: "user", id: plan.id, root: plan.root },
            landofile: literalLandofile(landofile, plan.root),
          },
          Context.makeUnsafe<AppHandleRuntimeServices>(context.mapUnsafe),
          appOperations,
          yield* makeAppLifecycle(yield* Effect.scope),
        );
        return yield* run({
          mcp: (input, answer) =>
            entry.spec.run(input as never).pipe(
              Effect.provideService(
                ConfirmationPrompt,
                ConfirmationPrompt.of({
                  canPresent: answer !== undefined,
                  confirm: ({ message }) =>
                    Effect.sync(() => {
                      asked.push(message);
                      return answer ?? "unavailable";
                    }),
                }),
              ),
              Effect.provide(context),
            ),
          event: (flags) =>
            makeEventCommandExecutor(context).run({
              command: "app:reset",
              flags,
              args: {},
              argv: [],
              cwd: process.cwd(),
              plan,
            }),
          library: (options) => handle.tooling("reset", options).pipe(Effect.scoped),
        });
      }),
    ),
  );
  return { value, invocations, asked, entry };
};

const refused = { _tag: "CommandConfirmationError", commandId: "app:reset", flag: "yes" };

test("event, MCP and library calls refuse a destructive task nobody approved", async () => {
  const { value, invocations } = await consentHarness(destructiveApp(true), ({ mcp, event, library }) =>
    Effect.all([
      Effect.flip(event({})),
      Effect.flip(event({ yes: false })),
      Effect.flip(mcp({ flags: {}, args: {} })),
      Effect.flip(mcp({ flags: {}, args: {} }, "declined")),
      Effect.flip(library()),
    ]),
  );
  expect(value).toMatchObject([
    { ...refused, reason: "non-interactive" },
    { ...refused, reason: "non-interactive" },
    { ...refused, reason: "non-interactive" },
    { ...refused, reason: "declined" },
    { ...refused, reason: "non-interactive" },
  ]);
  expect(invocations).toEqual([]);
});

test("each surface's own yes runs the task and never reaches it as input", async () => {
  const { invocations, asked } = await consentHarness(destructiveApp(true), ({ mcp, event, library }) =>
    Effect.all([event({ yes: true }), mcp({ flags: { yes: true }, args: {} }), library({ yes: true })]),
  );
  expect(invocations.map(({ commands }) => commands)).toEqual([[["reset"]], [["reset"]], [["reset"]]]);
  expect(asked).toEqual([]);
});

test("a yes that is not a boolean is an input error, not an approval", async () => {
  const { value, invocations } = await consentHarness(destructiveApp(true), ({ mcp, event }) =>
    Effect.all([Effect.flip(event({ yes: "true" })), Effect.flip(mcp({ flags: { yes: 1 }, args: {} }))]),
  );
  expect(value).toMatchObject([
    { _tag: "ToolingInputError", field: "yes" },
    { _tag: "ToolingInputError", field: "yes" },
  ]);
  expect(invocations).toEqual([]);
});

test("a task made destructive after an MCP client listed it still asks that client", async () => {
  const { invocations, asked, entry } = await consentHarness(destructiveApp(false), ({ mcp }) =>
    mcp({ flags: {}, args: {} }, "accepted"),
  );
  expect(entry.spec.destructive).toBeUndefined();
  expect(asked).toEqual(["Reset the database. Run `lando reset`?"]);
  expect(invocations).toHaveLength(1);
});
