import { expect, test } from "bun:test";
import { AbsolutePath, AppId, type AppPlan, ProviderId, ServiceName } from "@lando/sdk/schema";
import type { LandoEvent } from "@lando/sdk/services";
import { DateTime, Effect } from "effect";
import type { EngineHttpApi, EngineHttpRequest } from "../src/engine-api.ts";
import { bringDown } from "../src/podman/bring-down.ts";

test("publishes paired stop events for each service when containers are already absent", async () => {
  // Given two planned services whose containers and private network are absent.
  const metadata = { source: "bring-down-events", runtime: 4 as const, resolvedAt: DateTime.makeUnsafe(0) };
  const provider = ProviderId.make("lando");
  const services = [ServiceName.make("web"), ServiceName.make("database")].map((name) => ({
    name,
    type: "node",
    provider,
    artifact: { kind: "ref" as const, ref: "node:22" },
    environment: {},
    mounts: [],
    endpoints: [],
    routes: [],
    dependsOn: [],
    hostAliases: [],
    extensions: {},
    metadata,
  }));
  const plan: AppPlan = {
    id: AppId.make("absent"),
    name: "Absent",
    slug: "absent",
    root: AbsolutePath.make("/absent"),
    provider,
    services: Object.fromEntries(services.map((service) => [service.name, service])),
    stores: [],
    routes: [],
    fileSync: [],
    extensions: {},
    metadata,
  };
  const requests: EngineHttpRequest[] = [];
  const events: LandoEvent[] = [];
  const api: EngineHttpApi = {
    request: (request) =>
      Effect.sync(() => {
        requests.push(request);
        if (request.method === "GET" && request.path.startsWith("/containers/json?")) {
          return { status: 200, body: "[]" };
        }
        return { status: 404, body: "" };
      }),
  };

  // When
  const result = await Effect.runPromise(
    bringDown(plan, {
      api,
      ctx: { providerId: "lando", remediation: "retry", env: {} },
      eventService: {
        publish: (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
      },
    }),
  );

  // Then each service publishes one paired stop lifecycle; the two services may interleave.
  expect(events).toHaveLength(4);
  for (const service of services) {
    expect(
      events
        .filter((event) => "serviceName" in event && event.serviceName === service.name)
        .map((event) => event._tag),
    ).toEqual(["pre-service-stop", "post-service-stop"]);
  }
  expect(result).toEqual({
    changed: false,
    volumesRemoved: { data: 0, cache: 0 },
    receipts: ["database", "web"].map((service) => ({
      service: ServiceName.make(service),
      action: "absent",
    })),
    shutdownObservations: ["database", "web"].map((service) => ({
      appId: plan.id,
      providerId: provider,
      service: ServiceName.make(service),
      status: "unknown",
      reason: "container-absent",
    })),
  });
  expect(requests.map((request) => `${request.method} ${request.path}`).sort()).toEqual(
    [
      "GET /containers/json?all=true&filters=%7B%22label%22%3A%5B%22dev.lando.app%3Dabsent%22%5D%7D",
      "GET /containers/lando-absent--database/json",
      "GET /containers/lando-absent--web/json",
      "GET /networks/lando-absent",
    ].sort(),
  );
});
