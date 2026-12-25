import { expect, test } from "bun:test";
import { compileServiceProbe } from "@lando/container-runtime/service-probe";
import { type HealthcheckPlan, ServiceConfig, ServiceName, landoNetworkingPlan } from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { serviceTypes } from "../src/index.ts";
import { tcpProbe, tcpThenProbe } from "../src/services/_tcp-probe.ts";
import { composeServicePlan } from "./support/compose-harness.ts";

const HELPER = "/run/lando/helper/engines/lando-container-helper";
const TARGET = { port: 43210, transport: "tcp" as const, names: [], primary: false };
const TIMING = { intervalSeconds: 15, timeoutSeconds: 9, retries: 0 };

const appPlan = (serviceName: string) => ({
  slug: "tcp-probe",
  networking: landoNetworkingPlan({
    slug: "tcp-probe",
    serviceNames: [serviceName],
    sharedCrossAppNetwork: false,
    perAppBridge: true,
  }),
});

const compiled = (probe: HealthcheckPlan, port: number, serviceName = "cache"): readonly string[] => {
  const service = {
    name: ServiceName.make(serviceName),
    endpoints: [{ kind: "internal" as const, port, protocol: "tcp" as const }],
  };
  const command = Result.getOrThrow(compileServiceProbe(probe, appPlan(serviceName), service));
  if (command === undefined) throw new Error("Expected compiled probe argv");
  return command;
};

test("declares a TCP listener target and timing without a command", () => {
  // Given / When
  const probe = tcpProbe(43210, 90, TIMING);
  // Then
  expect(probe).toEqual({
    kind: "tcp",
    target: TARGET,
    intervalSeconds: 15,
    timeoutSeconds: 9,
    retries: 0,
    startPeriodSeconds: 90,
  });
  expect(probe.command).toBeUndefined();
  expect(probe.user).toBeUndefined();
});

test("compiles the dial to the mounted helper on managed service DNS", () => {
  // Given / When
  const command = compiled(tcpProbe(9090, 10, { timeoutSeconds: 0.75 }), 9090);
  // Then
  expect(command).toEqual([HELPER, "probe-tcp", "--host", "cache", "--port", "9090", "--timeout", "0.75"]);
});

test("compiles a dial-then-check probe with literal follow-up argv after --", () => {
  // Given / When
  const probe = tcpThenProbe(27017, ["check", "--flag", "two words", "$(exit 7)"], 10);
  // Then
  expect(probe).toEqual({
    ...tcpProbe(27017, 10),
    command: ["check", "--flag", "two words", "$(exit 7)"],
  });
  expect(compiled(probe, 27017)).toEqual([
    HELPER,
    "probe-tcp",
    "--host",
    "cache",
    "--port",
    "27017",
    "--timeout",
    "5",
    "--",
    "check",
    "--flag",
    "two words",
    "$(exit 7)",
  ]);
});

test("compiles a string follow-up after the dial through sh -c", () => {
  // Given / When
  const command = compiled({ ...tcpProbe(80, 10), command: "test -f /ready" }, 80);
  // Then
  expect(command).toEqual([
    HELPER,
    "probe-tcp",
    "--host",
    "cache",
    "--port",
    "80",
    "--timeout",
    "5",
    "--",
    "sh",
    "-c",
    "test -f /ready",
  ]);
});

const TCP_FAMILIES = new Set([
  "adminer",
  "apache",
  "desktop",
  "memcached",
  "mongodb",
  "nginx",
  "php",
  "phpmyadmin",
  "rabbitmq",
  "static",
  "tomcat",
  "valkey",
  "varnish",
]);
const DIAL_THEN_CHECK = new Set(["mongodb", "rabbitmq", "desktop"]);

test.each([...serviceTypes.entries()].filter(([type]) => type !== "node"))(
  "%s contributes shell-free TCP probe exports through the helper",
  async (type, serviceType) => {
    // Given: a composed catalog service with its contributed probes.
    const family = type.split(":")[0] ?? type;
    const service = Schema.decodeUnknownSync(ServiceConfig)({
      type,
      home: false,
      ...(type === "lando" || type === "compose" ? { image: "alpine:3" } : {}),
      ...(type === "minio" ? { image: "quay.io/minio/minio:RELEASE.2025-04-22T22-12-26Z" } : {}),
      ...(type.startsWith("varnish") ? { backend: "origin" } : {}),
    });
    const plan = await composeServicePlan({
      serviceType,
      service,
      appRoot: "/srv/apps/tcp-probe",
      appName: "tcp-probe",
      serviceName: "worker",
      metadata: { resolvedAt: "2026-12-20T00:00:00Z", source: "tcp-probe.test.ts", runtime: 4 },
    });
    const probes = [
      ["healthcheck", plan.healthcheck],
      ["readiness", plan.readiness],
    ] as const;
    const isTcpFamily = TCP_FAMILIES.has(family);
    // Then: affected catalog types contribute TCP probes, not a shell wrapper.
    if (!isTcpFamily) {
      for (const [, probe] of probes) expect(probe?.kind).not.toBe("tcp");
      return;
    }
    for (const [role, probe] of probes) {
      if (role === "readiness" && !DIAL_THEN_CHECK.has(family) && probe === undefined) continue;
      expect(probe?.kind, `${type} ${role}`).toBe("tcp");
      if (probe === undefined) continue;
      const command = Result.getOrThrow(compileServiceProbe(probe, appPlan(String(plan.name)), plan));
      if (command === undefined) throw new Error(`Expected compiled ${type} ${role}`);
      expect(command.slice(0, 2)).toEqual([HELPER, "probe-tcp"]);
      const separator = command.indexOf("--");
      const dial = separator === -1 ? command : command.slice(0, separator);
      expect(dial).not.toContain("sh");
      expect(dial).not.toContain("bash");
      expect(dial).not.toContain("nc");
      const trailing = separator === -1 ? undefined : command.slice(separator + 1);
      if (role === "readiness" && DIAL_THEN_CHECK.has(family)) {
        expect(trailing?.length ?? 0).toBeGreaterThan(0);
      } else {
        expect(trailing).toBeUndefined();
      }
    }
  },
);
