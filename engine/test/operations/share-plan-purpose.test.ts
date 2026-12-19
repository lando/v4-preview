import { expect, test } from "bun:test";
import { ServiceName, type TunnelSession } from "@lando/sdk/schema";
import { TunnelService } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import { appShare } from "../../src/operations/share.ts";
import { makeExistingPlanHarness, supervisedStopDocument } from "./existing-plan-purpose-support.ts";

const target = {
  _tag: "service" as const,
  service: ServiceName.make("app"),
  port: 80,
  protocol: "http" as const,
};

test("share starts a tunnel for an app whose supervised stop signal only a create would refuse", async () => {
  // Given an app whose Landofile sets a stop signal only a create would refuse
  const h = await makeExistingPlanHarness({
    document: supervisedStopDocument({ name: "share-existing" }),
  });
  let started: TunnelSession | undefined;
  const tunnel = TunnelService.of({
    id: "test-tunnel",
    capabilities: {
      connectorBinary: false,
      ephemeralUrls: true,
      stableUrls: false,
      basicAuth: false,
      detached: true,
    },
    start: (request) =>
      Effect.sync(() => {
        const session: TunnelSession = {
          id: "tun_1",
          app: request.app,
          provider: "test-tunnel",
          target: request.target,
          status: "ready",
          detached: request.detached === true,
          startedAt: "2026-01-01T00:00:00.000Z",
        };
        started = session;
        return session;
      }),
    stop: () => Effect.void,
    status: () => Effect.die("status not used"),
    list: () => Effect.succeed([]),
  });
  const layer = Layer.mergeAll(h.layer, Layer.succeed(TunnelService, tunnel));
  try {
    // When
    const result = await Effect.runPromise(
      appShare({ cwd: h.root, target, detach: true, yes: true }).pipe(Effect.scoped, Effect.provide(layer)),
    );
    // Then the selected tunnel service starts the session from the existing-app plan
    expect(result).toMatchObject({
      id: "tun_1",
      app: "share-existing",
      provider: "test-tunnel",
      detached: true,
    });
    expect(started).toMatchObject({ app: "share-existing", target });
  } finally {
    await h.cleanup();
  }
});
