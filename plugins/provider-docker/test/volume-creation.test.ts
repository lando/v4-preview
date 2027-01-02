import { expect, test } from "bun:test";
import { AbsolutePath, AppId, type AppPlan, ProviderId, appIdentityKey } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { Effect, Schema } from "effect";
import { makeRuntimeProvider } from "./provider-fixture.ts";

const plan: AppPlan = makeExecutableAppPlanFixture({
  id: AppId.make("creation"),
  name: "creation",
  slug: "creation",
  root: AbsolutePath.make("/owner"),
  provider: ProviderId.make("docker"),
  identity: { appRoot: AbsolutePath.make("/owner"), ownerKey: appIdentityKey("owner", "/owner") },
  services: {},
  stores: [{ name: "data", scope: "app", kind: "data" }],
});
const Request = Schema.Struct({
  Name: Schema.String,
  Labels: Schema.Record(Schema.String, Schema.String),
});

test.each([false, true])(
  "Docker apply reports actual creation, not existing volume success (existing=%s)",
  async (existing) => {
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        platform: "linux",
        dockerApi: {
          info: Effect.succeed({ ID: "fixture-docker" }),
          request: (request) => {
            if (request.path.startsWith("/containers/json?"))
              return Effect.succeed({ status: 200, body: "[]" });
            if (request.path !== "/volumes/create") return Effect.succeed({ status: 200, body: "{}" });
            return Schema.decodeUnknownEffect(Request)(request.body).pipe(
              Effect.orDie,
              Effect.map((body) => ({
                status: 201,
                body: JSON.stringify({
                  ...body,
                  Labels: existing
                    ? { ...body.Labels, "dev.lando.volume-instance": "existing" }
                    : body.Labels,
                }),
              })),
            );
          },
        },
      }),
    );
    const result = await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: true })));
    expect(result.createdVolumes).toHaveLength(existing ? 0 : 1);
    if (!existing) expect(result.createdVolumes?.[0]?.ownerRoot).toBe(AbsolutePath.make("/owner"));
  },
);
