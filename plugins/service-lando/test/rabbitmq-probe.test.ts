import { expect, test } from "bun:test";
import { compileServiceProbe } from "@lando/container-runtime/service-probe";
import { ServiceName, effectiveReadiness } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { rabbitmqServiceType } from "../src/services/rabbitmq.ts";
import { rabbitmqProbes } from "../src/services/rabbitmq-probes.ts";
import { composeCatalogConfigPlan } from "./support/catalog-config-app.ts";

const HELPER = "/run/lando/helper/engines/lando-container-helper";

test.each([
  { healthcheck: false, readiness: undefined, healthKind: "none", readyKind: "tcp" },
  { healthcheck: undefined, readiness: false, healthKind: "tcp", readyKind: "none" },
] as const)("keeps probe opt-outs independent: %j", async (input) => {
  // Given: a non-default AMQP listener and one authored opt-out.
  const plan = await Effect.runPromise(
    composeCatalogConfigPlan({
      serviceType: rabbitmqServiceType,
      slug: "rabbit-probes",
      serviceName: "queue",
      appRoot: "/srv/apps/rabbit-probes",
      source: "rabbitmq-probe.test",
      service: {
        type: "rabbitmq",
        port: 5673,
        ...(input.healthcheck === false ? { healthcheck: false } : {}),
        ...(input.readiness === false ? { readiness: false } : {}),
      },
    }),
  );
  const queue = Object.values(plan.services)[0];
  if (queue === undefined) throw new Error("Missing queue");
  // When: startup selects its effective probe.
  const readiness = effectiveReadiness(queue);
  // Then: disabling either role leaves the other role and its target intact.
  expect(queue.healthcheck?.kind).toBe(input.healthKind);
  expect(readiness?.kind).toBe(input.readyKind);
  const active = input.healthcheck === false ? readiness : queue.healthcheck;
  expect(active?.target).toEqual({ port: 5673, transport: "tcp", names: [], primary: false });
  expect(active?.user).toBeUndefined();
});

test("compiles a plain dial for health and a dial-then-ping for readiness", async () => {
  // Given
  const plan = await Effect.runPromise(
    composeCatalogConfigPlan({
      serviceType: rabbitmqServiceType,
      slug: "rabbit-probes",
      serviceName: "queue",
      appRoot: "/srv/apps/rabbit-probes",
      source: "rabbitmq-probe.test",
      service: { type: "rabbitmq" },
    }),
  );
  const queue = plan.services[ServiceName.make("queue")];
  if (queue?.healthcheck === undefined || queue.readiness === undefined)
    throw new Error("Missing RabbitMQ probes");
  // When
  const healthcheck = Result.getOrThrow(compileServiceProbe(queue.healthcheck, plan, queue));
  const readiness = Result.getOrThrow(compileServiceProbe(queue.readiness, plan, queue));
  // Then
  expect(healthcheck).toEqual([HELPER, "probe-tcp", "--host", "queue", "--port", "5672", "--timeout", "5"]);
  expect(readiness).toEqual([
    HELPER,
    "probe-tcp",
    "--host",
    "queue",
    "--port",
    "5672",
    "--timeout",
    "5",
    "--",
    "rabbitmq-diagnostics",
    "-q",
    "ping",
  ]);
});

test("both probe targets follow the planned AMQP port without overriding identity", () => {
  const probes = rabbitmqProbes(5673);
  for (const probe of Object.values(probes)) {
    expect(probe.target).toEqual({ port: 5673, transport: "tcp", names: [], primary: false });
    expect(probe.user).toBeUndefined();
    expect(probe).toMatchObject({
      intervalSeconds: 10,
      timeoutSeconds: 5,
      retries: 5,
      startPeriodSeconds: 30,
    });
  }
});
