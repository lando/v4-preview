import { describe, expect, test } from "bun:test";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { withContainerSysctls } from "../src/container-sysctls.ts";
import { type LifecycleDialect, dockerLifecycleDialect, libpodLifecycleDialect } from "../src/dialect.ts";
import type { EngineHttpRequest, PodmanApiClient } from "../src/engine-api.ts";
import { composeKnobsForDialect } from "../src/podman/compose-knobs.ts";
import { KNOB_FIXTURES_BY_DIALECT } from "./compose-knobs-fixtures.ts";
import { HOST_ALIAS_FIXTURES } from "./host-alias-fixtures.ts";
import { ownedNetworkInspection } from "./network-inspection-fixture.ts";
import { bringUp } from "./support/service-creation.ts";

const providerId = ProviderId.make("lando");
const ctx = { providerId: "podman", remediation: "Run `lando setup` and retry.", env: {} } as const;
const serviceName = ServiceName.make("web");

const planWithCompose = (
  compose: Record<string, unknown>,
  hostAliases: ServicePlan["hostAliases"] = [],
): AppPlan => {
  const service: ServicePlan = makeServicePlanFixture({
    name: serviceName,
    type: "web",
    provider: providerId,
    artifact: { kind: "ref", ref: "nginx:1.27-alpine" },
    hostAliases,
    extensions: { compose },
  });

  return makeExecutableAppPlanFixture({
    id: AppId.make("compose-knob-request-body"),
    name: "Compose Knob Request Body",
    slug: "compose-knob-request-body",
    root: AbsolutePath.make("/tmp/lando-compose-knob-request-body"),
    provider: providerId,
    services: { [service.name]: service },
    networking: { perAppBridge: { name: "compose-knob-request-network", driver: "bridge" } },
    primaryService: undefined,
  });
};

const captureCreateRequest = async (
  compose: Record<string, unknown>,
  hostAliases: ServicePlan["hostAliases"] = [],
  options: { readonly dialect?: LifecycleDialect; readonly init?: boolean } = {},
): Promise<EngineHttpRequest> => {
  const { dialect = libpodLifecycleDialect, init } = options;
  let createRequest: EngineHttpRequest | undefined;
  let running = false;
  const api: PodmanApiClient = {
    info: Effect.succeed({}),
    ping: Effect.succeed(undefined),
    request: (request) =>
      Effect.sync(() => {
        if (request.method === "GET" && request.path.startsWith("/containers/json?")) {
          return { status: 200, body: "[]" };
        }
        if (request.method === "GET" && request.path.startsWith("/networks/")) {
          const name = decodeURIComponent(request.path.slice("/networks/".length));
          return {
            status: 200,
            body: JSON.stringify(ownedNetworkInspection(planWithCompose(compose, hostAliases), name)),
          };
        }
        if (request.method === "GET" && request.path.endsWith("/json")) {
          return createRequest === undefined
            ? { status: 404, body: "{}" }
            : { status: 200, body: JSON.stringify({ State: { Running: running } }) };
        }
        if (request.method === "POST" && request.path.startsWith("/containers/create")) {
          createRequest = request;
          return { status: 201, body: "{}" };
        }
        if (request.method === "POST" && request.path.endsWith("/start")) {
          running = true;
          return { status: 204, body: "" };
        }
        return { status: 500, body: `unexpected ${request.method} ${request.path}` };
      }),
  };

  const plan = planWithCompose(compose, hostAliases);
  const service = plan.services[serviceName];
  if (service === undefined) throw new Error("missing service fixture");
  const canonical = {
    ...plan,
    services: { [serviceName]: { ...service, ...(init === undefined ? {} : { init }) } },
  };
  await Effect.runPromise(bringUp(canonical, { api, ctx, dialect }));
  if (createRequest === undefined) throw new Error("bringUp did not issue a container create request");
  return createRequest;
};

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

test.each([
  {
    name: "Podman without authored sysctls",
    dialect: libpodLifecycleDialect,
    compose: {},
    expected: { "net.ipv4.ip_unprivileged_port_start": "0" },
  },
  {
    name: "Podman with an authored threshold",
    dialect: libpodLifecycleDialect,
    compose: { sysctls: { "net.ipv4.ip_unprivileged_port_start": 1024 } },
    expected: { "net.ipv4.ip_unprivileged_port_start": "1024" },
  },
  {
    name: "Podman with an additional sysctl",
    dialect: libpodLifecycleDialect,
    compose: { sysctls: { "net.core.somaxconn": 1024 } },
    expected: { "net.ipv4.ip_unprivileged_port_start": "0", "net.core.somaxconn": "1024" },
  },
  {
    name: "Docker without authored sysctls",
    dialect: dockerLifecycleDialect,
    compose: {},
    expected: undefined,
  },
])("$name applies the expected container port policy", async ({ dialect, compose, expected }) => {
  const request = await captureCreateRequest(compose, [], { dialect });
  expect(field(field(request.body, "HostConfig"), "Sysctls")).toEqual(expected);
});

test.each([
  { mode: "host", expected: undefined },
  { mode: "container:app", expected: undefined },
  { mode: "service:app", expected: undefined },
  { mode: "pod", expected: undefined },
  { mode: "ns:/run/netns/shared", expected: undefined },
  { mode: "none", expected: { "net.ipv4.ip_unprivileged_port_start": "0" } },
])("the Podman create default respects $mode networking", ({ mode, expected }) => {
  expect(field(withContainerSysctls("libpod", { NetworkMode: mode }), "Sysctls")).toEqual(expected);
});

describe("Podman Compose knob create request", () => {
  test.each([...HOST_ALIAS_FIXTURES])(
    "realizes host aliases in the create request when $name",
    async (fixture) => {
      // Given / When
      const request = await captureCreateRequest({ extra_hosts: fixture.authored }, fixture.planned);
      // Then
      expect(field(field(request.body, "HostConfig"), "ExtraHosts")).toEqual(
        fixture.api.length === 0 ? undefined : fixture.api,
      );
    },
  );

  for (const dialect of [libpodLifecycleDialect, dockerLifecycleDialect]) {
    test.each([true, false, undefined])(`${dialect.engine}: realizes canonical init %s`, async (init) => {
      // Given / When
      const request = await captureCreateRequest({}, [], {
        dialect,
        ...(init === undefined ? {} : { init }),
      });
      // Then
      expect(field(field(request.body, "HostConfig"), "Init")).toBe(init);
    });
    const fixtures = new Map(Object.entries(KNOB_FIXTURES_BY_DIALECT[dialect.engine]));
    for (const knob of composeKnobsForDialect(dialect.engine)) {
      if (knob === "sysctls" && dialect.engine === "libpod") continue;
      test(`${dialect.engine}: ${knob} produces its expected Engine request fields`, async () => {
        const fixture = fixtures.get(knob);
        expect(fixture).toBeDefined();
        if (fixture === undefined) throw new Error(`Missing independent fixture for ${knob}`);
        const request = await captureCreateRequest(fixture.input, [], { dialect });
        const hostConfig = field(request.body, "HostConfig");
        const searchParams = new URL(`http://localhost${request.path}`).searchParams;

        for (const [key, value] of Object.entries(fixture.expected.hostConfig)) {
          expect(field(hostConfig, key)).toEqual(value);
        }
        for (const [key, value] of Object.entries(fixture.expected.topLevel)) {
          expect(field(request.body, key)).toEqual(value);
          expect(field(hostConfig, key)).toBeUndefined();
        }
        for (const [key, value] of Object.entries(fixture.expected.query)) {
          expect(searchParams.get(key)).toBe(value);
        }
      });
    }
  }
});
