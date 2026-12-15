import { expect, test } from "bun:test";
import { InfoAppResult } from "@lando/sdk/schema";
import { RuntimeProviderRegistry, type ServiceRuntimeInfo } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import { infoForPlan } from "../../src/operations/info.ts";
import { plan, service } from "./info-storage-fixture.ts";

const startedAt = new Date("2026-11-23T21:00:10.5Z");

const runInfo = async (
  observed: Pick<ServiceRuntimeInfo, "status" | "restartCount" | "lastStartedAt">,
  options: Parameters<typeof infoForPlan>[2] = {},
) => {
  const calls: string[] = [];
  const provider = {
    ...TestRuntimeProvider,
    inspect: (target: Parameters<typeof TestRuntimeProvider.inspect>[0]) =>
      Effect.sync((): ServiceRuntimeInfo => {
        calls.push(`inspect:${target.service}`);
        return {
          app: plan.id,
          service: target.service,
          providerId: plan.provider,
          publications: { status: "present", bindings: [] },
          ...observed,
        };
      }),
  };
  const layer = Layer.succeed(
    RuntimeProviderRegistry,
    makeTestRuntimeProviderRegistry({ select: () => Effect.succeed(provider) }),
  );
  const result = await Effect.runPromise(infoForPlan(plan, plan, options).pipe(Effect.provide(layer)));
  return { result, calls };
};

test("reports policy restarts and the last start time from the existing inspection", async () => {
  const { result, calls } = await runInfo({ status: "running", restartCount: 2, lastStartedAt: startedAt });
  expect(result.services[0]?.restartCount).toBe(2);
  expect(result.services[0]?.startedAt).toBe("2026-11-23T21:00:10.500Z");
  expect(Schema.encodeSync(InfoAppResult)(result).services[0]).toMatchObject({
    restartCount: 2,
    startedAt: "2026-11-23T21:00:10.500Z",
  });
  expect(calls).toEqual([`inspect:${service.name}`]);
});

test("keeps the observed restart count and start time of a stopped container", async () => {
  const { result } = await runInfo({ status: "exited", restartCount: 3, lastStartedAt: startedAt });
  expect(result.services[0]?.restartCount).toBe(3);
  expect(result.services[0]?.startedAt).toBe("2026-11-23T21:00:10.500Z");
});

test("keeps a zero restart count so JSON distinguishes no restarts from no evidence", async () => {
  const { result } = await runInfo({ status: "running", restartCount: 0, lastStartedAt: startedAt });
  expect(result.services[0]?.restartCount).toBe(0);
});

test("omits both facts when the runtime reported none", async () => {
  const { result } = await runInfo({ status: "running" });
  expect(result.services[0]).not.toHaveProperty("restartCount");
  expect(result.services[0]).not.toHaveProperty("startedAt");
});

test("omits both facts for a service Lando has not applied yet", async () => {
  const { result } = await runInfo(
    { status: "running", restartCount: 1, lastStartedAt: startedAt },
    { desiredOnly: new Set([String(service.name)]) },
  );
  expect(result.services[0]).not.toHaveProperty("restartCount");
  expect(result.services[0]).not.toHaveProperty("startedAt");
});

test("omits both facts when the container is absent", async () => {
  const { result } = await runInfo({ status: "absent", restartCount: 1, lastStartedAt: startedAt });
  expect(result.services[0]).not.toHaveProperty("restartCount");
  expect(result.services[0]).not.toHaveProperty("startedAt");
});

test("omits an invalid start time without dropping the restart count", async () => {
  const { result } = await runInfo({
    status: "running",
    restartCount: 1,
    lastStartedAt: new Date(Number.NaN),
  });
  expect(result.services[0]?.restartCount).toBe(1);
  expect(result.services[0]).not.toHaveProperty("startedAt");
});
