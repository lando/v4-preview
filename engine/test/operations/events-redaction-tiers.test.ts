import { expect, test } from "bun:test";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { sha256Hex } from "@lando/sdk/digest";
import { AbsolutePath, AppId, type AppPlan, ProviderId } from "@lando/sdk/schema";
import { RuntimeProviderRegistry, ToolingEngine } from "@lando/sdk/services";
import { makeAppPlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer } from "effect";
import { runAppEvent } from "../../src/operations/events.ts";
import { withProjectEvents } from "../../src/planner/effective-events.ts";
import * as EventService from "../../src/services/event-service.ts";
import { testEnvironmentResolverLayerFor } from "../environment-values.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";

test("event lowered env keeps an authorized literal whole-token in failure output", async () => {
  const base: AppPlan = makeAppPlanFixture({
    id: AppId.make("tier-event"),
    name: "tier-event",
    slug: "tier-event",
    root: AbsolutePath.make("/tmp/tier-event"),
    services: {},
  });
  const withEvents = withProjectEvents(base, {
    "pre-start": [{ cmd: "fail", env: { DB_PASSWORD: "wordpress" }, silent: true }],
  });
  const plan: AppPlan = makeAppPlanFixture({
    ...withEvents,
    committedLiteralDigests: [sha256Hex("wordpress")],
    primaryService: withEvents.primaryService,
  });
  const redaction = makeRedactionService();
  const resolver = testEnvironmentResolverLayerFor(redaction);
  const runtime = Layer.mergeAll(
    resolver,
    Layer.succeed(RedactionService, redaction),
    EventService.layer.pipe(Layer.provide(resolver)),
    Layer.succeed(PrivateFileAccessService, ownerOnlyFileAccess),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("test")]),
      }),
    ),
    Layer.succeed(
      ToolingEngine,
      ToolingEngine.of({
        id: "test",
        run: (invocation) =>
          Effect.succeed({
            tool: invocation.tool,
            service: invocation.service ?? ":lando",
            exitCode: 1,
            stdout: "wordpress wordpress-seo",
            stderr: "",
          }),
      }),
    ),
  );
  const failure = await Effect.runPromise(
    Effect.flip(runAppEvent(plan, "pre-start").pipe(Effect.provide(runtime))),
  );
  expect(failure).toMatchObject({
    _tag: "LandofileEventStepFailedError",
    outputTail: "[redacted] wordpress-seo",
  });
});
