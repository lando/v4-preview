import { describe, expect, test } from "bun:test";
import { type HealthcheckPlan, PortablePath } from "@lando/sdk/schema";
import type { ServicePlanFixtureOverrides } from "@lando/sdk/test";
import { Effect, Result } from "effect";
import { COMMAND_SUPERVISION_EXTENSION_KEY } from "../src/command-supervision.ts";
import { CONTAINER_HELPER_PARK_EXECUTABLE, CONTAINER_HELPER_TARGET } from "../src/container-helper.ts";
import { CREATE_CONFIG_LABEL } from "../src/create-fingerprint.ts";
import { dockerLifecycleDialect, libpodLifecycleDialect } from "../src/dialect.ts";
import { PARKED_LABEL } from "../src/labels.ts";
import { bringUpRecreateReasons } from "../src/podman/bring-up-recreate.ts";
import { describeServiceCreate } from "../src/service-create-description.ts";
import { validateServiceCreates } from "../src/service-create-lowering.ts";
import { commonContainerLabels, containerCreateBodyFragment } from "../src/service-create-request.ts";
import {
  containerName,
  createBody,
  ctx,
  fakeApi,
  planFor,
  servicePlan,
} from "./command-supervision-create-fixture.ts";
import { loweringFailure } from "./support/lowering.ts";
import { bringUp } from "./support/service-creation.ts";

const healthcheck: HealthcheckPlan = {
  kind: "command",
  command: ["true"],
  intervalSeconds: 5,
  timeoutSeconds: 2,
  retries: 3,
};
// Every process setting a parked holder must override.
const processKnobs = {
  [COMMAND_SUPERVISION_EXTENSION_KEY]: "service-run",
  compose: { restart: "always", stop_signal: "SIGUSR1", stop_grace_period: 60 },
};
const helperBind = {
  type: "bind",
  origin: "integration",
  source: "/helper",
  target: PortablePath.make(CONTAINER_HELPER_TARGET),
  readOnly: true,
  realization: "passthrough",
} as const;

describe("a parked service's create request", () => {
  test.each([
    ["libpod", libpodLifecycleDialect],
    ["docker", dockerLifecycleDialect],
  ] as const)("runs only the holder on the %s dialect", async (_dialect, dialect) => {
    const service = servicePlan({
      parked: true,
      command: "bundle exec jekyll serve",
      entrypoint: ["docker-entrypoint.sh"],
      init: true,
      healthcheck,
      extensions: {
        ...processKnobs,
        compose: { ...processKnobs.compose, healthcheck: { start_interval: "2s" } },
      },
    });
    const plan = planFor(service);
    const fake = fakeApi(plan);
    await Effect.runPromise(bringUp(plan, { api: fake.api, ctx, dialect }));
    const body = createBody(fake.requests, containerName(service));
    // A create-time Entrypoint keeps the image ENTRYPOINT and CMD from being inherited.
    expect(body.Entrypoint).toEqual([CONTAINER_HELPER_PARK_EXECUTABLE, "park"]);
    expect(body.Cmd).toEqual([]);
    expect(body.Healthcheck).toEqual({ Test: ["NONE"] });
    expect(body.StopSignal).toBe("SIGTERM");
    expect(body.StopTimeout).toBe(10);
    expect(body.HostConfig).not.toHaveProperty("RestartPolicy");
    expect(body.HostConfig).toMatchObject({ Init: true });
    expect(body.Labels).toMatchObject({ [PARKED_LABEL]: "true" });
    const create = fake.requests.find((request) => request.path.startsWith("/containers/create?"));
    expect(create?.minimumApiVersions ?? []).not.toContain("1.44");
    expect(fake.requests.some((request) => request.path.startsWith("/images/"))).toBe(false);
  });

  test("disables an image healthcheck even when the plan declares none", async () => {
    const service = servicePlan({ parked: true, extensions: {} });
    const plan = planFor(service);
    const fake = fakeApi(plan);
    await Effect.runPromise(bringUp(plan, { api: fake.api, ctx }));
    const body = createBody(fake.requests, containerName(service));
    expect(body.Healthcheck).toEqual({ Test: ["NONE"] });
    expect(body.Entrypoint).toEqual([CONTAINER_HELPER_PARK_EXECUTABLE, "park"]);
  });

  test("a service that is not parked carries no parked label, even one it authored", () => {
    const service = servicePlan({
      extensions: { compose: { labels: { [PARKED_LABEL]: "true", team: "web" } } },
    });
    const labels = Result.getOrThrow(commonContainerLabels(planFor(service), service));
    expect(Object.keys(labels)).not.toContain(PARKED_LABEL);
    expect(labels).toMatchObject({ team: "web" });
  });

  test("requires the helper bind once apply has prepared the plan", () => {
    const service = servicePlan({ parked: true, mounts: [] });
    expect(loweringFailure(containerCreateBodyFragment(planFor(service), service))).toMatchObject({
      _tag: "ServiceLoweringError",
      fragment: "parking",
      field: "parked",
    });
    const bound = servicePlan({ parked: true, mounts: [helperBind] });
    expect(Result.getOrThrow(containerCreateBodyFragment(planFor(bound), bound))).toMatchObject({
      Entrypoint: [CONTAINER_HELPER_PARK_EXECUTABLE, "park"],
    });
  });
});

describe("provider-entry admission of a parked plan", () => {
  // Before apply binds the helper, the parked flag alone decides the process.
  const admission = (overrides: ServicePlanFixtureOverrides) => {
    const service = servicePlan({ parked: true, ...overrides });
    return Effect.runPromise(
      Effect.flip(validateServiceCreates(planFor(service), libpodLifecycleDialect)).pipe(
        Effect.orElseSucceed(() => "admitted"),
      ),
    );
  };

  test("admits a parked service whose replaced process settings could not be created", async () => {
    expect(
      await admission({
        healthcheck: { ...healthcheck, intervalSeconds: 0.0005 },
        extensions: {
          [COMMAND_SUPERVISION_EXTENSION_KEY]: "service-run",
          compose: { stop_signal: "BANANA", healthcheck: { start_interval: "soon" } },
        },
      }),
    ).toBe("admitted");
  });

  test("refuses a parked service whose create request still cannot hold a value", async () => {
    expect(await admission({ extensions: { compose: { privileged: "sometimes" } } })).toMatchObject({
      _tag: "ProviderConfigError",
      operation: "compose.preflight",
      message: expect.stringMatching(/^Service web: /u),
    });
  });
});

describe("a parked service's create-config description", () => {
  test("shows the holder, its fixed stop, and no healthcheck, as the request carries them", async () => {
    // The plan declares no healthcheck, so only the holder can have disabled the image's own.
    const service = servicePlan({ parked: true, command: "node server.mjs", extensions: processKnobs });
    const plan = planFor(service);
    const fake = fakeApi(plan);
    await Effect.runPromise(bringUp(plan, { api: fake.api, ctx }));
    const body = createBody(fake.requests, containerName(service));
    expect(describeServiceCreate(plan, service, libpodLifecycleDialect)).toMatchObject({
      status: "described",
      entrypointSource: "parked",
      entrypoint: body.Entrypoint,
      commandSource: "parked",
      healthcheck: { source: "disabled" },
      stop: { signal: body.StopSignal, gracePeriodSeconds: body.StopTimeout, enforcedBy: "engine" },
      completedAtStart: ["helper-bind"],
    });
    expect(body.Cmd).toEqual([]);
  });
});

describe("parked create identity", () => {
  const fingerprint = (overrides: ServicePlanFixtureOverrides) => {
    const service = servicePlan({ mounts: [helperBind], ...overrides });
    return Result.getOrThrow(commonContainerLabels(planFor(service), service, undefined, "docker"))[
      CREATE_CONFIG_LABEL
    ];
  };

  // Pinned from the revision before parked services existed: no existing container is recreated.
  test.each([
    [
      "an authored process with stop and restart knobs",
      {
        command: "node server.mjs",
        entrypoint: ["tini", "--"],
        healthcheck,
        extensions: { compose: processKnobs.compose },
      },
      "v4:518f681c94f25d20c568c21e17d1f8cb143c931482865b855ec192ed4c3d1921",
    ],
    [
      "a supervised process with stop and restart knobs",
      { command: "node server.mjs", healthcheck, extensions: processKnobs },
      "v4:f8fb2665cdfab80b8be8d989298ee836897147fd555db95fa9a329c657002554",
    ],
  ])("keeps %s byte-identical", (_label, overrides, expected) => {
    expect(fingerprint(overrides)).toBe(expected);
  });

  test("differs from the same service unparked, with or without an authored process", () => {
    for (const overrides of [
      {},
      { command: "node server.mjs" },
      { command: "node server.mjs", extensions: processKnobs },
    ]) {
      expect(fingerprint({ ...overrides, parked: true })).not.toBe(fingerprint(overrides));
    }
  });

  test("ignores the process settings a parked holder replaces", () => {
    expect(fingerprint({ parked: true, command: "a", healthcheck, extensions: processKnobs })).toBe(
      fingerprint({ parked: true, extensions: {} }),
    );
  });
});

describe("convergence between parked and normal", () => {
  // What bring-up reads back from a container it created for `service`.
  const created = (service: ReturnType<typeof servicePlan>) => ({
    labels: Result.getOrThrow(commonContainerLabels(planFor(service), service)),
  });
  const reasons = (desired: ReturnType<typeof servicePlan>, existing: ReturnType<typeof servicePlan>) =>
    Result.getOrThrow(bringUpRecreateReasons(planFor(desired), desired, created(existing)));

  test.each([
    ["no authored process", { extensions: {} }],
    ["an authored command", { command: "node server.mjs", extensions: {} }],
    ["a supervised command", { command: "node server.mjs", extensions: processKnobs }],
  ] as const)("recreates a service with %s on every mode change, and only then", (_label, base) => {
    const normal = servicePlan({ ...base, mounts: [helperBind] });
    const parked = servicePlan({ ...base, mounts: [helperBind], parked: true });
    expect(reasons(normal, parked)).toEqual(["unpark"]);
    expect(reasons(parked, normal)).toEqual(["park"]);
    expect(reasons(parked, parked)).toEqual([]);
    expect(reasons(normal, normal)).toEqual([]);
  });

  test("names unparking even when the service probes its own process, which parking drops", () => {
    const readiness = { ...healthcheck, kind: "tcp", port: 4567 } as const;
    const normal = servicePlan({ mounts: [helperBind], healthcheck, readiness, readinessSource: "authored" });
    const { healthcheck: _h, readiness: _r, readinessSource: _s, ...held } = normal;
    expect(reasons(normal, { ...held, parked: true })).toEqual(["unpark"]);
  });

  test("reports a configuration change when parking a service that probes its own process", () => {
    const readiness = { ...healthcheck, kind: "tcp", port: 4567 } as const;
    const normal = servicePlan({ mounts: [helperBind], healthcheck, readiness, readinessSource: "authored" });
    const { healthcheck: _h, readiness: _r, readinessSource: _s, ...held } = normal;
    expect(reasons({ ...held, parked: true }, normal)).toEqual(["config"]);
  });

  test("reports a configuration change when more than the process mode changed", () => {
    const normal = servicePlan({ mounts: [helperBind], environment: { NODE_ENV: "development" } });
    const parked = servicePlan({ mounts: [helperBind], parked: true });
    expect(reasons(normal, parked)).toEqual(["config"]);
    expect(reasons(parked, normal)).toEqual(["config"]);
  });
});
