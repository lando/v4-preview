import { expect, test } from "bun:test";
import { PortablePath, ServiceName } from "@lando/sdk/schema";
import { EventService } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import { selectLowPortWarnings } from "../../src/operations/low-port-warning.ts";
import { publishStartWarnings } from "../../src/operations/start-warnings.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import { layer as eventServiceLayer } from "../../src/services/event-service.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { plan, web } from "./start-progress-topology-support.ts";

const layer = Layer.merge(eventServiceLayer, BunFileSystem.layer);

const lowPortService = {
  ...web,
  user: "www-data",
  processUser: { source: "user" as const, user: "www-data" },
  endpoints: [{ kind: "internal" as const, protocol: "http" as const, port: 80 }],
};
const lowPortPlan = { ...plan, services: { web: lowPortService } };

const withProcessUser = (user: string | undefined) =>
  user === undefined
    ? { ...lowPortService, processUser: { source: "image" as const } }
    : { ...lowPortService, user, processUser: { source: "user" as const, user } };

for (const user of [undefined, "", "root", "root:group", "0", "0:group", "00", "000:1000"]) {
  test(`omits the advisory when the process user is root or absent (${user})`, () => {
    // Given
    const input = { ...plan, services: { web: withProcessUser(user) } };
    // When
    const warnings = selectLowPortWarnings(input);
    // Then
    expect(warnings).toEqual([]);
  });
}

for (const user of ["www-data", "rootless", "1000", "1000:0", "www-data:root"]) {
  test(`reports unknown permission when the process user is ${user}`, () => {
    // Given
    const input = { ...plan, services: { web: withProcessUser(user) } };
    // When
    const warnings = selectLowPortWarnings(input);
    // Then
    expect(warnings.map(({ code, context }) => ({ code, context }))).toEqual([
      {
        code: "LANDO_NONROOT_LOW_PORT_UNVERIFIED",
        context: { service: "web", provider: "lando", user, port: "80", policy: "unknown" },
      },
    ]);
  });
}

test("reports unknown permission when a project-user process identity is non-root", () => {
  // Given
  const input = {
    ...plan,
    services: {
      web: {
        ...lowPortService,
        processUser: { source: "project-user" as const, user: "1000:1000" },
      },
    },
  };
  // When
  const warnings = selectLowPortWarnings(input);
  // Then
  expect(warnings.map(({ context }) => context.user)).toEqual(["1000:1000"]);
});

test("omits the advisory when the main process keeps the image default", () => {
  // Given a composed build user that the resolved process identity does not use.
  const input = {
    ...plan,
    services: { web: { ...lowPortService, processUser: { source: "image" as const } } },
  };
  // When / Then
  expect(selectLowPortWarnings(input)).toEqual([]);
});

for (const port of [1024, 8080, 65535]) {
  test(`ignores low published host ports when the container listener is ${port}`, () => {
    // Given
    const input = {
      ...plan,
      services: {
        web: {
          ...lowPortService,
          endpoints: [
            { kind: "published" as const, protocol: "http" as const, port, publication: { hostPort: 80 } },
          ],
        },
      },
    };
    // When
    const warnings = selectLowPortWarnings(input);
    // Then
    expect(warnings).toEqual([]);
  });
}

test("deduplicates aliases and publications per service port, not across services", () => {
  // Given
  const input = {
    ...plan,
    services: {
      web: {
        ...lowPortService,
        endpoints: [
          { kind: "internal" as const, protocol: "http" as const, port: 80, name: "http" },
          { kind: "internal" as const, protocol: "http" as const, port: 80, name: "alias" },
          {
            kind: "published" as const,
            protocol: "http" as const,
            port: 80,
            publication: { hostPort: 8080 },
          },
          { kind: "internal" as const, protocol: "udp" as const, port: 80 },
          { kind: "internal" as const, protocol: "tcp" as const, port: 1023 },
          {
            kind: "internal" as const,
            protocol: "unix" as const,
            socketPath: PortablePath.make("/run/web.sock"),
          },
        ],
      },
      second: { ...lowPortService, name: ServiceName.make("second") },
      root: {
        ...lowPortService,
        name: ServiceName.make("root"),
        user: "0:1000",
        processUser: { source: "user" as const, user: "0:1000" },
      },
    },
  };
  // When
  const warnings = selectLowPortWarnings(input);
  // Then
  expect(warnings.map(({ context }) => [context?.service, context?.port])).toEqual([
    ["web", "80"],
    ["web", "1023"],
    ["second", "80"],
  ]);
});

test("records the structured warning once and carries it in one coded event", async () => {
  // Given: an invocation collector subscribed to the real event layer.
  const warnings = makeCommandWarnings();
  // When
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* publishStartWarnings(lowPortPlan);
      const events = yield* EventService;
      return { warnings: yield* warnings.list, warned: yield* events.query("message.warn") };
    }).pipe(Effect.provideService(CommandWarnings, warnings), Effect.provide(layer)),
  );
  // Then
  expect(result.warnings.map(({ code, context }) => ({ code, context }))).toEqual([
    {
      code: "LANDO_NONROOT_LOW_PORT_UNVERIFIED",
      context: { service: "web", provider: "lando", user: "www-data", port: "80", policy: "unknown" },
    },
  ]);
  expect(result.warned).toHaveLength(1);
  expect(result.warned[0]).toMatchObject({
    _tag: "message.warn",
    code: "LANDO_NONROOT_LOW_PORT_UNVERIFIED",
  });
});

test("publishes a human advisory when embedding without CommandWarnings", async () => {
  // Given
  const operation = Effect.gen(function* () {
    yield* publishStartWarnings(lowPortPlan);
    return yield* (yield* EventService).query("message.warn");
  });
  // When
  const events = await Effect.runPromise(operation.pipe(Effect.provide(layer)));
  // Then
  expect(events).toHaveLength(1);
});
