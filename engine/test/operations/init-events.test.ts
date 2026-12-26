import { describe, expect, test } from "bun:test";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";

import { LandofileEventStepFailedError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, type AppPlan, ProviderId } from "@lando/sdk/schema";
import { EventService, RuntimeProviderRegistry, ToolingEngine } from "@lando/sdk/services";
import { makeAppPlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Cause, Effect, Layer, Option, Stream } from "effect";
import { runAppEvent, runAppInitEvents } from "../../src/operations/events.ts";
import * as EnvironmentResolver from "../../src/services/environment-value-resolver.ts";
import { EventCommandExecutor } from "../../src/services/event-command-executor.ts";
import * as EnvSecretStore from "../../src/services/secret-store.ts";
import { expandBoundEnvironment } from "../_support/expand-bound-command.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";
import { withAuthoredProjectEvents as withProjectEvents } from "./event-plan.ts";

const eventPlan = (): AppPlan =>
  makeAppPlanFixture({
    id: AppId.make("init-events"),
    name: "init-events",
    slug: "init-events",
    root: AbsolutePath.make("/tmp/init-events"),
    services: {},
  });

const eventRuntime = (
  executed: string[],
  published: string[] = [],
  failures: ReadonlySet<string> = new Set(),
) =>
  Layer.mergeAll(
    EnvironmentResolver.layer.pipe(
      Layer.provide(Layer.merge(RedactionService.layer, EnvSecretStore.layerWith({ env: {} }))),
    ),
    Layer.succeed(PrivateFileAccessService, ownerOnlyFileAccess),
    Layer.succeed(
      EventService,
      EventService.of({
        publish: (event) => Effect.sync(() => void published.push(event._tag)),
        subscribe: () => Stream.die("not used"),
        subscribeQueue: Effect.die("not used"),
        waitFor: () => Effect.die("not used"),
        subscribeWithHistory: () => Effect.never,
        waitForAny: () => Effect.die("not used"),
        query: () => Effect.succeed([]),
      }),
    ),
    Layer.succeed(
      RedactionService,
      RedactionService.of({
        ...makeRedactionService(),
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
        id: "recording",
        run: (invocation) =>
          Effect.sync(() => {
            const command = invocation.commands[0]?.[2] ?? invocation.tool;
            const label = expandBoundEnvironment(command.replace(/ "[$]@"$/u, ""), invocation.env);
            executed.push(label);
            return {
              tool: invocation.tool,
              service: invocation.service ?? ":lando",
              exitCode: failures.has(label) ? 7 : 0,
              stdout: label,
              stderr: "",
            };
          }),
      }),
    ),
    Layer.succeed(
      EventCommandExecutor,
      EventCommandExecutor.of({
        run: () => Effect.die("not used"),
      }),
    ),
  );

describe("app initialization lifecycle events", () => {
  test("runs pre-init then post-init before the operation-specific pre event", async () => {
    // Given
    const executed: string[] = [];
    const plan = withProjectEvents(eventPlan(), {
      "pre-init": ["pre-init-one", "pre-init-two"],
      "post-init": ["post-init-one"],
      "pre-start": ["pre-start-one"],
    });

    // When
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* runAppInitEvents(plan);
        yield* runAppEvent(plan, "pre-start");
      }).pipe(Effect.provide(eventRuntime(executed))),
    );

    // Then
    expect(executed).toEqual(["pre-init-one", "pre-init-two", "post-init-one", "pre-start-one"]);
  });

  test("fails closed when a pre-init step fails", async () => {
    // Given
    const executed: string[] = [];
    const plan = withProjectEvents(eventPlan(), { "pre-init": ["fail-pre-init"] });

    // When
    const error = await Effect.runPromise(
      Effect.flip(
        runAppInitEvents(plan).pipe(Effect.provide(eventRuntime(executed, [], new Set(["fail-pre-init"])))),
      ),
    );

    // Then
    expect(error).toBeInstanceOf(LandofileEventStepFailedError);
  });

  test("fails with redacted output and no warning when a post-init step fails", async () => {
    // Given
    const executed: string[] = [];
    const published: string[] = [];
    const secret = "post-init-secret";
    const plan = withProjectEvents(eventPlan(), {
      "post-init": [{ cmd: secret, env: { EVENT_SECRET: secret } }],
    });

    // When
    const exit = await Effect.runPromiseExit(
      runAppInitEvents(plan).pipe(Effect.provide(eventRuntime(executed, published, new Set([secret])))),
    );

    // Then
    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") throw new Error("Expected post-init failure");
    const failure = Cause.findErrorOption(exit.cause);
    expect(Option.isSome(failure)).toBe(true);
    if (!Option.isSome(failure)) throw new Error("Expected typed post-init failure");
    expect(failure.value).toMatchObject({
      _tag: "LandofileEventStepFailedError",
      event: "post-init",
      outputTail: "[redacted]",
    });
    expect(JSON.stringify(failure)).not.toContain(secret);
    expect(published).not.toContain("message.warn");
  });

  test("publishes typed init events and exposes each exact payload to its event steps", async () => {
    // Given
    const executed: string[] = [];
    const published: string[] = [];
    const plan = withProjectEvents(eventPlan(), {
      "pre-init": ["{{ event._tag }}"],
      "post-init": ["{{ event._tag }}"],
    });

    // When
    await Effect.runPromise(runAppInitEvents(plan).pipe(Effect.provide(eventRuntime(executed, published))));

    // Then
    // Each step's interpolated tag binds as one quoted shell word.
    expect(executed).toEqual(["'pre-init'", "'post-init'"]);
    expect(published.filter((tag) => tag === "pre-init" || tag === "post-init")).toEqual([
      "pre-init",
      "post-init",
    ]);
  });
});
