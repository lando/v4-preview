import { expect, test } from "bun:test";
import {
  appliedPlanRecord,
  type AppliedAppPlan, AbsolutePath, AppId, PortablePath, ProviderId, type ServicePlan } from "@lando/sdk/schema";
import { AppPlanSanitizer } from "@lando/sdk/services";
import { makeAppPlanFixture, makeAppliedAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import * as AppPlanSanitizerLayer from "../../../src/subsystems/host-proxy/plan-sanitizer-live.ts";
import {
  HOST_PROXY_CONTAINER_LANDO,
  HOST_PROXY_TRANSPORT_EXTENSION_KEY,
  stripHostProxyRunLando,
} from "../../../src/subsystems/host-proxy/transport-feature.ts";

test("AppPlanSanitizer delegates host-proxy persistence sanitization", async () => {
  const service = makeServicePlanFixture({
    type: "lando",
    serviceTypeId: "derived-web",
    provider: ProviderId.make("lando"),
    artifact: { kind: "ref", ref: "node:22-alpine" },
    command: [],
    environment: {
      KEEP_ME: "yes",
      LANDO_HOST_PROXY_TOKEN: "secret-token",
      LANDO_HOST_PROXY_SESSION: "session-id",
    },
    mounts: [
      ...["/usr/local/bin/xdg-open", "/usr/local/bin/open", "/run/lando/host-proxy"].map((target) => ({
        type: "bind" as const,
        source: "/tmp/lando-shim",
        target: PortablePath.make(target),
        readOnly: true,
        realization: "passthrough" as const,
      })),
      {
        type: "bind",
        source: "/tmp/lando-shim",
        target: PortablePath.make(HOST_PROXY_CONTAINER_LANDO),
        readOnly: true,
        realization: "passthrough",
      },
      {
        type: "volume",
        store: "app-data",
        target: PortablePath.make("/data"),
        readOnly: false,
      },
    ],
    extensions: {
      [HOST_PROXY_TRANSPORT_EXTENSION_KEY]: { sessionId: "session-id" },
      keep: true,
    },
  });
  const fixturePlan = makeAppPlanFixture({
    id: AppId.make("demo"),
    name: "Demo",
    slug: "demo",
    root: AbsolutePath.make("/tmp/demo"),
    provider: ProviderId.make("lando"),
    services: { [service.name]: service },
    committedLiteralDigests: ["a".repeat(64), "b".repeat(64)],
    events: {
      "pre-stop": [
        {
          step: { cmd: "echo", env: { API_TOKEN: "event-private" } },
          source: "project",
          sourceIndex: 0,
          status: "active",
        },
      ],
    },
    primaryService: undefined,
  });

  // When
  const sanitized = await Effect.runPromise(
    Effect.gen(function* () {
      const sanitizer = yield* AppPlanSanitizer;
      return sanitizer.sanitizeForPersistence(fixturePlan);
    }).pipe(Effect.provide(AppPlanSanitizerLayer.layer)),
  );

  // Then
  const expected = appliedPlanRecord(stripHostProxyRunLando(fixturePlan));
  expect(sanitized).toEqual(expected);
  expect(sanitized.services[service.name]?.serviceTypeId).toBe("derived-web");
  expect(sanitized.services[service.name]?.mounts).toEqual([
    {
      type: "volume",
      store: "app-data",
      target: PortablePath.make("/data"),
      readOnly: false,
    },
  ]);
});

test("sanitizer strips ssh-agent overlay", async () => {
  const { withSshAgentOverlay } = await import("../../../src/subsystems/ssh-agent/overlay.ts");
  const service: ServicePlan = makeServicePlanFixture({
    type: "lando",
    provider: ProviderId.make("lando"),
    extensions: { "@lando/core/ssh-agent": { mode: "host" } },
  });
  const plan = makeAppliedAppPlanFixture({
    id: AppId.make("demo"),
    name: "demo",
    slug: "demo",
    root: AbsolutePath.make("/app/demo"),
    provider: ProviderId.make("lando"),
    services: { [service.name]: service },
    primaryService: undefined,
  });
  const overlaid = Effect.runSync(
    withSshAgentOverlay(
      plan,
      {
        kind: "ssh",
        socketName: "agent.sock",
        mount: { _tag: "volume", volume: "agent" },
      },
      { knownHostsFile: "/home/user/.ssh/known_hosts" },
    ),
  );
  // When
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      return (yield* AppPlanSanitizer).sanitizeForPersistence(overlaid);
    }).pipe(Effect.provide(AppPlanSanitizerLayer.layer)),
  );
  // Then
  expect(result).toEqual(plan);
});

test("sanitizer strips gpg-agent overlay", async () => {
  const { withGpgAgentOverlay } = await import("../../../src/subsystems/gpg-agent/overlay.ts");
  const service: ServicePlan = makeServicePlanFixture({
    type: "lando",
    provider: ProviderId.make("lando"),
    environment: { KEEP_ME: "yes" },
    extensions: { "@lando/core/gpg-agent": { forward: true } },
  });
  const plan = makeAppliedAppPlanFixture({
    id: AppId.make("demo"),
    name: "demo",
    slug: "demo",
    root: AbsolutePath.make("/app/demo"),
    provider: ProviderId.make("lando"),
    services: { [service.name]: service },
    primaryService: undefined,
  });
  const overlaid = Effect.runSync(
    withGpgAgentOverlay(
      plan,
      {
        kind: "gpg",
        socketName: "S.gpg-agent",
        mount: { _tag: "bind-directory", directory: AbsolutePath.make("/relay/gpg-socket") },
      },
      "/relay/gpg-keyring",
    ),
  );
  expect(overlaid.services[service.name]?.environment.GNUPGHOME).toBe("/tmp/lando-gnupg");
  expect(overlaid.services[service.name]?.mounts).toHaveLength(2);
  // When
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      return (yield* AppPlanSanitizer).sanitizeForPersistence(overlaid);
    }).pipe(Effect.provide(AppPlanSanitizerLayer.layer)),
  );
  // Then
  expect(result).toEqual(plan);
});

test("sanitizer strips resolved debugger host back to the gateway sentinel", async () => {
  const { applyDebuggerHost } = await import("../../../src/subsystems/debugger-host.ts");
  const { DEBUGGER_HOST_ALIAS, HOST_GATEWAY_TARGET } = await import("@lando/sdk/schema");
  const service: ServicePlan = makeServicePlanFixture({
    type: "lando",
    provider: ProviderId.make("lando"),
    hostAliases: [
      { hostname: "host.lando.internal", ip: HOST_GATEWAY_TARGET },
      { hostname: DEBUGGER_HOST_ALIAS, ip: HOST_GATEWAY_TARGET },
    ],
  });
  const plan = makeAppliedAppPlanFixture({
    id: AppId.make("demo"),
    name: "demo",
    slug: "demo",
    root: AbsolutePath.make("/app/demo"),
    provider: ProviderId.make("lando"),
    services: { [service.name]: service },
    primaryService: undefined,
  });
  const overlaid = applyDebuggerHost(plan, "192.0.2.40");
  expect(overlaid.services[service.name]?.hostAliases).toContainEqual({
    hostname: DEBUGGER_HOST_ALIAS,
    ip: "192.0.2.40",
  });
  // When
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      return (yield* AppPlanSanitizer).sanitizeForPersistence(overlaid);
    }).pipe(Effect.provide(AppPlanSanitizerLayer.layer)),
  );
  // Then
  expect(result).toEqual(plan);
});
