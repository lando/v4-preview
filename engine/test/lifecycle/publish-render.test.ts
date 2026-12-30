import { describe, expect, test } from "bun:test";
import { makeRedactionService } from "@lando/redaction/service";
import { EventService, HostEnvironment } from "@lando/sdk/services";
import { Context, Effect, Layer } from "effect";

import { makePublishRender } from "../../src/lifecycle/publish-render.ts";
import * as LandoEventService from "../../src/services/event-service.ts";

describe("plugin render publication", () => {
  test("redacts and schema-decodes before publishing to EventService", async () => {
    // Given: a plugin publisher with one known secret in its redaction profile.
    const retained = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(LandoEventService.layerRuntime);
          const events = Context.get(context, EventService);
          const redaction = makeRedactionService();
          yield* redaction.registerValues(["topsecret"]);
          const publish = makePublishRender(events, redaction);

          // When: a valid render event contains that secret.
          yield* publish({
            _tag: "notify.desktop",
            title: "Build topsecret completed",
            urgency: "success",
          });

          // Then: EventService retains only the decoded, redacted event.
          return yield* events.query("notify.desktop");
        }),
      ),
    );
    expect(retained).toHaveLength(1);
    expect(retained[0]?.title).not.toContain("topsecret");
    expect(retained[0]).toMatchObject({ _tag: "notify.desktop", urgency: "success" });
  });
});

test("masks invocation secrets before the plugin renderer hands the event to a custom receiver", async () => {
  const received: unknown[] = [];
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventService;
        const publish = makePublishRender(
          {
            ...events,
            publish: (event) =>
              Effect.sync(() => {
                received.push(event);
              }),
          },
          makeRedactionService(),
        );
        const token = "render-fixture-89213";
        yield* publish({ _tag: "notify.desktop", title: `Done ${token}`, urgency: "success" }).pipe(
          Effect.provideService(HostEnvironment, { DEPLOY_TOKEN: token }),
        );
      }),
    ).pipe(Effect.provide(LandoEventService.layerRuntime)),
  );
  expect(received).toMatchObject([{ _tag: "notify.desktop", title: "Done [redacted]" }]);
});
