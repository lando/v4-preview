import { describe, expect, test } from "bun:test";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import { makeLandoPaths } from "@lando/paths";
import { linuxMvpCapabilities } from "@lando/provider-lando";
import { LandofileShape, ServiceName } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { planWithCapabilities } from "@lando/sdk/test";
import { Cause, Effect, Exit, Layer, Option, Schema } from "effect";
import { COMPOSE_FEATURE_ID, composeServiceFeature, composeServiceType } from "../src/services/compose.ts";
import { compileTestLandofile } from "./support/compiled-landofile.ts";
import { composeServicePlan } from "./support/compose-harness.ts";

const metadata = {
  resolvedAt: "2026-07-23T08:00:00Z",
  source: "/srv/apps/myapp/.lando.yml",
  runtime: 4 as const,
};

const planService = async (serviceConfig: unknown) => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({ services: { worker: serviceConfig } });
  const service = landofile.services?.[ServiceName.make("worker")];
  if (service === undefined) throw new Error("worker service missing");
  return composeServicePlan({
    serviceType: composeServiceType,
    service,
    appRoot: "/srv/apps/myapp",
    metadata,
    serviceName: "worker",
    featureOverrides: new Map([[COMPOSE_FEATURE_ID, composeServiceFeature]]),
  });
};

describe("compose endpoint intent", () => {
  test("preserves authored port name and application protocol without changing transport protocol", async () => {
    // Given
    const service = {
      type: "compose",
      image: "alpine:3",
      ports: [{ target: 8080, name: "web", app_protocol: "http/1.1" }],
    };

    // When
    const plan = await planService(service);

    // Then
    expect(plan.endpoints).toEqual([
      {
        kind: "published",
        protocol: "tcp",
        port: 8080,
        name: "web",
        appProtocol: "http/1.1",
        publication: {},
      },
    ]);
  });

  test("rejects duplicate authored port names during application planning", async () => {
    // Given
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      runtime: 4,
      services: {
        worker: {
          type: "compose",
          home: false,
          image: "alpine:3",
          ports: [
            { target: 80, name: "web" },
            { target: 8080, name: "web" },
          ],
        },
      },
    });

    // When
    const exit = await Effect.runPromiseExit(
      planWithCapabilities(compileTestLandofile(landofile), linuxMvpCapabilities).pipe(
        Effect.provide(
          AppPlannerLayer.layer.pipe(Layer.provide(Layer.succeed(PathsService, makeLandoPaths()))),
        ),
        Effect.provide(PluginRegistryLayer.layer),
      ),
    );

    // Then
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isSuccess(exit)) return;
    const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
    expect(failure).toMatchObject({
      _tag: "LandofileValidationError",
      issues: [{ path: ["services", "worker", "endpoints"] }],
    });
  });

  test("translates a host-shaped port into a published endpoint", async () => {
    const plan = await planService({ type: "compose", image: "alpine:3", ports: ["127.0.0.1:38080:80"] });

    expect(plan.endpoints).toEqual([
      {
        kind: "published",
        protocol: "tcp",
        port: 80,
        publication: { bindAddress: "127.0.0.1", hostPort: 38080 },
      },
    ]);
  });

  test("preserves authored internal endpoints instead of compose ports", async () => {
    const plan = await planService({
      type: "compose",
      image: "alpine:3",
      ports: ["38080:80"],
      endpoints: [{ kind: "internal", name: "web", protocol: "http", port: 80 }],
    });

    expect(plan.endpoints).toEqual([{ kind: "internal", name: "web", protocol: "http", port: 80 }]);
  });

  test("leaves the host port unset for a container-only port", async () => {
    const plan = await planService({ type: "compose", image: "alpine:3", ports: ["8080"] });

    expect(plan.endpoints).toEqual([{ kind: "published", protocol: "tcp", port: 8080, publication: {} }]);
    expect(plan.endpoints[0]).not.toHaveProperty("name");
  });

  test("parses an IPv4 dynamic host-port publication", async () => {
    const plan = await planService({ type: "compose", image: "alpine:3", ports: ["127.0.0.1::80"] });

    expect(plan.endpoints).toEqual([
      {
        kind: "published",
        protocol: "tcp",
        port: 80,
        publication: { bindAddress: "127.0.0.1" },
      },
    ]);
  });

  test("parses a bracketed IPv6 dynamic host-port publication", async () => {
    const plan = await planService({ type: "compose", image: "alpine:3", ports: ["[::1]::80"] });

    expect(plan.endpoints).toEqual([
      {
        kind: "published",
        protocol: "tcp",
        port: 80,
        publication: { bindAddress: "::1" },
      },
    ]);
  });
});
