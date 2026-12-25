import { expect, test } from "bun:test";
import { InfoAppResult } from "@lando/sdk/schema";
import { RuntimeProviderRegistry, type ServiceRuntimeInfo } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import { infoForPlan } from "../../src/operations/info.ts";
import { plan, service } from "./info-storage-fixture.ts";

const runInfo = async (
  observed: Pick<ServiceRuntimeInfo, "status" | "stop">,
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

test("reports the inspected stop settings, including a zero grace period, without another provider call", async () => {
  const { result, calls } = await runInfo({
    status: "running",
    stop: { signal: "SIGINT", gracePeriodSeconds: 0 },
  });
  expect(result.services[0]?.stop).toEqual({ signal: "SIGINT", gracePeriodSeconds: 0 });
  expect(Schema.encodeSync(InfoAppResult)(result).services[0]?.stop).toEqual({
    signal: "SIGINT",
    gracePeriodSeconds: 0,
  });
  expect(calls).toEqual([`inspect:${service.name}`]);
});

test("keeps the stop settings of a stopped container", async () => {
  const { result } = await runInfo({ status: "exited", stop: { gracePeriodSeconds: 10 } });
  expect(result.services[0]?.stop).toEqual({ gracePeriodSeconds: 10 });
});

test("omits stop when the runtime reported no stop settings", async () => {
  const { result } = await runInfo({ status: "running" });
  expect(result.services[0]).not.toHaveProperty("stop");
});

test("omits stop for a service Lando has not applied yet", async () => {
  const { result } = await runInfo(
    { status: "running", stop: { signal: "SIGTERM", gracePeriodSeconds: 10 } },
    { desiredOnly: new Set([String(service.name)]) },
  );
  expect(result.services[0]).not.toHaveProperty("stop");
});
