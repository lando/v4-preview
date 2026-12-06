import { expect, test } from "bun:test";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { ServiceName, landoServiceContainerName } from "@lando/sdk/schema";
import { Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import type { EngineHttpApi } from "../src/engine-api.ts";
import { bringDown, stopAppContainers } from "../src/podman/bring-down.ts";
import { networkPlan } from "./authored-network-fixture.ts";
import { commonContainerLabels } from "./support/service-creation.ts";

const ctx = { providerId: "docker", remediation: "retry", env: {} };
const web = ServiceName.make("web");
const worker = ServiceName.make("worker");
const plan = {
  ...networkPlan,
  services: Object.fromEntries(
    Object.values(networkPlan.services).map((service) => [
      service.name,
      { ...service, extensions: { ...service.extensions, compose: { stop_grace_period: 25 } } },
    ]),
  ),
};

const run = (mode: "stop" | "remove", statuses: Readonly<Record<string, number>>, timeout: unknown) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const api: EngineHttpApi = {
        request: ({ method, path }) => {
          if (path.startsWith("/containers/json?")) return Effect.succeed({ status: 200, body: "[]" });
          if (path.startsWith("/networks/")) return Effect.succeed({ status: 404, body: "" });
          for (const service of Object.values(plan.services)) {
            const name = landoServiceContainerName(plan.slug, service.name);
            if (path === `/containers/${name}/json`)
              return Effect.succeed({
                status: 200,
                body: JSON.stringify({
                  Id: `id-${service.name}`,
                  Config: { Labels: commonContainerLabels(plan, service) },
                }),
              }).pipe(Effect.delay("1 second"));
            if (path === `/containers/id-${service.name}/stop`)
              return Effect.succeed({ status: statuses[service.name] ?? 204, body: "" }).pipe(
                Effect.delay(service.name === "web" ? "1500 millis" : "3 seconds"),
              );
            if (path === `/containers/id-${service.name}/json`)
              return Effect.succeed({
                status: 200,
                body: JSON.stringify({
                  Config: service.name === "web" ? { StopTimeout: timeout } : {},
                  State: { Status: "exited", ExitCode: 0 },
                }),
              }).pipe(Effect.delay("2 seconds"));
          }
          if (method === "DELETE")
            return Effect.succeed({ status: 204, body: "" }).pipe(Effect.delay("3 seconds"));
          return Effect.fail(
            new ProviderUnavailableError({
              ...ctx,
              operation: "request",
              message: `Unexpected request ${method} ${path}`,
            }),
          );
        },
      };
      const work = mode === "stop" ? stopAppContainers(plan, { api, ctx }) : bringDown(plan, { api, ctx });
      const child = yield* work.pipe(Effect.timed, Effect.forkChild);
      yield* TestClock.adjust("20 seconds");
      const [elapsed, { receipts }] = yield* Fiber.join(child);
      return { receipts, totalMs: Duration.toMillis(elapsed) };
    }).pipe(Effect.provide(TestClock.layer())),
  );

test("independent stop requests retain their own durations and only daemon-reported grace", async () => {
  const { receipts, totalMs } = await run("stop", {}, 0);
  expect(totalMs).toBe(6000);
  expect(receipts).toEqual([
    { service: worker, containerId: "id-worker", action: "stopped", stopRequest: { elapsedMs: 3000 } },
    {
      service: web,
      containerId: "id-web",
      action: "stopped",
      stopRequest: { elapsedMs: 1500, gracePeriodSeconds: 0 },
    },
  ]);
});

test("destroy retains the POST timing without counting inspection or removal", async () => {
  const { receipts } = await run("remove", {}, -1);
  expect(receipts).toEqual([
    { service: worker, containerId: "id-worker", action: "removed", stopRequest: { elapsedMs: 3000 } },
    { service: web, containerId: "id-web", action: "removed", stopRequest: { elapsedMs: 1500 } },
  ]);
});

test.each([
  [304, "already-stopped"],
  [404, "absent"],
  [500, "stopped"],
] as const)(
  "omits timing on HTTP %i even when post-stop inspection finds an exit",
  async (status, action) => {
    const { receipts } = await run("stop", { web: status }, 10);
    expect(receipts.find(({ service }) => service === web)).toEqual({
      service: web,
      containerId: "id-web",
      action,
    });
  },
);
