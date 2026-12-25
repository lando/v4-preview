import { expect, test } from "bun:test";
import * as LandoEventService from "@lando/engine/services/event-service";
import { type McpAppGenerationsSource, singleAppGenerations } from "@lando/mcp/apps";
import { type McpDispatchDeps, type McpDispatchResult, dispatchTool } from "@lando/mcp/dispatch";
import type { McpCommandEntry } from "@lando/mcp/registry";
import { testAppGenerations } from "@lando/mcp/testing";
import { MessageWarnEvent } from "@lando/sdk/events";
import type { CommandWarning } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { EventService, StreamFrameSink } from "@lando/sdk/services";
import { Context, DateTime, Deferred, Effect, Layer, Schema, Scope } from "effect";
import { FixtureFailure, callResult, serve } from "./warning-call-fixture";

const quota: CommandWarning = {
  code: "FIXTURE_QUOTA_LOW",
  message: "Quota is nearly used.",
  remediation: "Run `lando quota:raise`.",
  context: { used: "95" },
};

const timestamp = "2026-11-29T00:00:00.000Z";

type CommandEntry = Extract<McpCommandEntry, { readonly kind: "command" }>;

const command = (id: string, run: Effect.Effect<unknown, unknown, unknown>): CommandEntry => ({
  kind: "command",
  spec: { id, summary: `${id} fixture`, resultSchema: Schema.Unknown, run: () => run.pipe(Effect.as({})) },
});

const warningEvent = ({ message: body, ...fields }: CommandWarning) =>
  MessageWarnEvent.make({ ...fields, body, timestamp: DateTime.makeUnsafe(timestamp) });
const warn = (warning: CommandWarning) =>
  Effect.flatMap(EventService, (events) => events.publish(warningEvent(warning)));

const warningsOf = (response: unknown) => callResult(response).structuredContent.warnings;

const dispatchedWarnings = (result: McpDispatchResult) =>
  Schema.decodeUnknownSync(Schema.Struct({ warnings: Schema.Array(Schema.Unknown) }))(result.envelope)
    .warnings;

class QuotaReporter extends Context.Service<
  QuotaReporter,
  {
    readonly report: (call: string) => Effect.Effect<void>;
  }
>()("test/QuotaReporter") {}

test("concurrent calls using one retained event publisher each report only their own warnings", async () => {
  // Given: two commands that publish through the same retained service.
  const responses = await Effect.runPromise(
    Effect.gen(function* () {
      const firstStarted = yield* Deferred.make<void>();
      const firstWarned = yield* Deferred.make<void>();
      const retained = Layer.effect(
        QuotaReporter,
        Effect.map(EventService, (events) => ({
          report: (call: string) =>
            events.publish(warningEvent({ ...quota, context: { call } })).pipe(Effect.orDie),
        })),
      ).pipe(Layer.provide(LandoEventService.layerRuntime));
      const first = command(
        "app:first",
        Deferred.await(firstStarted).pipe(
          Effect.andThen(Effect.flatMap(QuotaReporter, (reporter) => reporter.report("first"))),
          Effect.andThen(Deferred.succeed(firstWarned, undefined)),
        ),
      );
      const second = command(
        "app:second",
        Deferred.succeed(firstStarted, undefined).pipe(
          Effect.andThen(Deferred.await(firstWarned)),
          Effect.andThen(Effect.flatMap(QuotaReporter, (reporter) => reporter.report("second"))),
        ),
      );
      return yield* serve(
        [first, second],
        (client) =>
          Effect.gen(function* () {
            const a = yield* client.sendRequest("tools/call", { name: "app:first", arguments: {} });
            const b = yield* client.sendRequest("tools/call", { name: "app:second", arguments: {} });
            return { first: yield* a.response, second: yield* b.response };
          }),
        { apps: testAppGenerations(retained) },
      );
    }),
  );

  // Then: each call receives only its warning.
  expect(warningsOf(responses.first)).toEqual([{ ...quota, context: { call: "first" } }]);
  expect(warningsOf(responses.second)).toEqual([{ ...quota, context: { call: "second" } }]);
});

test("a warning published twice in one call is reported once", async () => {
  const duplicate = command(
    "app:twice",
    Effect.gen(function* () {
      const events = yield* EventService;
      yield* warn(quota);
      yield* events.publish(
        MessageWarnEvent.make({
          body: quota.message,
          code: quota.code,
          context: quota.context,
          remediation: quota.remediation,
          timestamp: DateTime.makeUnsafe(timestamp),
        }),
      );
    }),
  );

  const response = await Effect.runPromise(
    serve([duplicate], (client) => client.request("tools/call", { name: "app:twice", arguments: {} })),
  );

  expect(warningsOf(response)).toEqual([quota]);
});

test("a later call reports the same warning again, and an unaffected call reports none", async () => {
  const entries = [command("app:warns", warn(quota)), command("app:quiet", Effect.void)];

  const responses = await Effect.runPromise(
    serve(entries, (client) =>
      Effect.gen(function* () {
        const first = yield* client.request("tools/call", { name: "app:warns", arguments: {} });
        const quiet = yield* client.request("tools/call", { name: "app:quiet", arguments: {} });
        const again = yield* client.request("tools/call", { name: "app:warns", arguments: {} });
        return { first, quiet, again };
      }),
    ),
  );

  expect(warningsOf(responses.first)).toEqual([quota]);
  expect(warningsOf(responses.quiet)).toEqual([]);
  expect(warningsOf(responses.again)).toEqual([quota]);
});

test.each(["command", "dispatch"])("keeps warnings on %s failure", async (stage) => {
  const secret = "private-dispatch-result";
  const warning = { ...quota, message: `Reported ${secret}.` };
  const warns = command("app:fails", warn(warning));
  const entry =
    stage === "command"
      ? command(
          "app:fails",
          warn(quota).pipe(
            Effect.andThen(Effect.fail(new FixtureFailure({ message: "boom", remediation: "Retry." }))),
          ),
        )
      : {
          ...warns,
          spec: {
            ...warns.spec,
            run: () =>
              Effect.gen(function* () {
                yield* warn(warning);
                yield* (yield* StreamFrameSink).emit({ kind: "bytes", _tag: "stdout", chunk: `${secret}\n` });
                return secret;
              }),
            redactionTokens: (value: unknown) => [Schema.decodeUnknownSync(Schema.String)(value)],
            streamFrames: () => {
              throw new Error("fixture defect");
            },
          },
        };
  const response = await Effect.runPromise(
    serve([entry], (client) => client.request("tools/call", { name: "app:fails", arguments: {} })),
  );

  const result = callResult(response);
  expect(result.isError).toBe(true);
  expect(result.structuredContent.ok).toBe(false);
  expect(result.structuredContent.warnings).toEqual([
    stage === "command" ? quota : { ...warning, message: "Reported [redacted]." },
  ]);
  if (stage === "dispatch") {
    expect(response.result).toMatchObject({
      structuredContent: {
        output: { chunks: [{ _tag: "stdout", chunk: "[redacted]\n" }], truncated: false },
      },
    });
    expect(JSON.stringify(response)).not.toContain(secret);
  }
});

test("a warning raised while the shared generation is built belongs to no call", async () => {
  const buildWarning: CommandWarning = { code: "FIXTURE_BUILD_WARNING", message: "Built the generation." };
  const generationLayer = Layer.merge(
    LandoEventService.layerRuntime,
    Layer.effectDiscard(warn(buildWarning)).pipe(Layer.provide(LandoEventService.layerRuntime)),
  );
  const apps: McpAppGenerationsSource = Effect.gen(function* () {
    const startup = singleAppGenerations(Context.empty());
    const cold = yield* Effect.cached(
      Scope.provide(Layer.build(generationLayer).pipe(Effect.map(singleAppGenerations)), yield* Effect.scope),
    );
    return {
      acquire: (cwd) =>
        cwd === process.cwd() ? startup.acquire(cwd) : Effect.flatMap(cold, (app) => app.acquire(cwd)),
    };
  });
  const entry = command("app:warns", warn(quota));

  const response = await Effect.runPromise(
    serve(
      [entry],
      (client) => client.request("tools/call", { name: "app:warns", arguments: { appPath: "cold-app" } }),
      { apps },
    ),
  );

  expect(warningsOf(response)).toEqual([quota]);
});

test("format rejection returns no command warnings", async () => {
  const entry = command("app:warns", warn(quota));
  const response = await Effect.runPromise(
    serve([entry], (client) =>
      client.request("tools/call", { name: entry.spec.id, arguments: { flags: { format: "json" } } }),
    ),
  );
  expect(callResult(response)).toMatchObject({
    isError: true,
    structuredContent: { ok: false, warnings: [] },
  });
});

test("the invocation's omitted count survives projection even when its code is a registered token", async () => {
  const flood = Array.from({ length: 4000 }, (_, i) => ({ code: `PLUGIN_${i}`, message: "quota low" }));
  const entry = command("app:warns", Effect.forEach(flood, warn, { discard: true }));
  const response = await Effect.runPromise(
    serve([entry], (client) => client.request("tools/call", { name: entry.spec.id }), {
      secrets: ["LANDO_WARNINGS_OMITTED"],
    }),
  );
  expect(warningsOf(response)).toEqual([
    ...flood.slice(0, 99),
    expect.objectContaining({
      code: "LANDO_WARNINGS_OMITTED",
      context: { omitted: "3901" },
    }),
  ]);
});

test("a warning published by the call hooks belongs to no call", async () => {
  const hookWarning: CommandWarning = { code: "FIXTURE_HOOK_WARNING", message: "A call hook ran." };
  const entry = command("app:hooked", Effect.void);
  const redactor = createRedactor("secrets");
  const fired: string[] = [];
  const [first, later] = await Effect.runPromise(
    Effect.gen(function* () {
      const events = yield* EventService;
      const control = yield* LandoEventService.EventDispatchControl;
      yield* control.install({
        hasSubscribers: (name) => name === "pre-mcp-call" || name === "post-mcp-call",
        dispatch: (event) =>
          events.publish(warningEvent(hookWarning)).pipe(
            Effect.andThen(
              Effect.sync(() => {
                fired.push(event._tag);
              }),
            ),
          ),
      });
      const deps: McpDispatchDeps = {
        registry: new Map([[entry.spec.id, entry]]),
        effective: new Set([entry.spec.id]),
        allowlistSource: "defaults",
        redactor,
        resultRedactor: () => Effect.succeed(redactor),
        execute: () => Effect.succeed({ _tag: "success", value: {} }),
        publish: (event) => events.publish(event),
      };
      return [
        yield* dispatchTool({ toolId: entry.spec.id }, deps),
        yield* dispatchTool({ toolId: entry.spec.id }, deps),
      ] as const;
    }).pipe(Effect.provide(LandoEventService.layerRuntime)),
  );

  expect(fired).toEqual(["pre-mcp-call", "post-mcp-call", "pre-mcp-call", "post-mcp-call"]);
  expect(dispatchedWarnings(first)).toEqual([]);
  expect(dispatchedWarnings(later)).toEqual([]);
});
