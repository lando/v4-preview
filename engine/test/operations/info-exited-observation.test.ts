import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { ServiceName } from "@lando/sdk/schema";
import { AppPlanner, type ServiceRuntimeInfo } from "@lando/sdk/services";
import { Effect } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { infoApp, infoAppWithObservations } from "../../src/operations/info.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

const statuses = ["exited", "created", "dead", "removing", "absent"] as const;
const services = Object.fromEntries(
  statuses.map((status) => [status, { ...web, name: ServiceName.make(status) }]),
);
const applied = { ...plan, services };

test("separates an observed exit from the other containers info reports as stopped, from one inspection", async () => {
  const inspected: string[] = [];
  const harness = makeHarness({
    appliedPlans: [applied],
    resolveAppliedPlan: () => Effect.succeed(applied),
    inspect: ({ service }) =>
      Effect.sync((): ServiceRuntimeInfo => {
        inspected.push(service);
        return {
          app: plan.id,
          service,
          providerId: plan.provider,
          status: statuses.find((status) => status === service) ?? "unknown",
          // A created container reports its stop settings too, so they cannot prove an exit.
          stop: { gracePeriodSeconds: 10 },
          publications: { status: "missing" },
        };
      }),
  });
  const program = Effect.gen(function* () {
    const observed = yield* infoAppWithObservations();
    const inspectedOnce = [...inspected];
    return { ...observed, inspectedOnce, plain: yield* infoApp() };
  });
  try {
    const { result, exited, inspectedOnce, plain } = await Effect.runPromise(
      withResolvedCwd(
        plan.root,
        program.pipe(
          Effect.provideService(AppPlanner, {
            plan: () => Effect.succeed({ ...applied, valueModel: 1 as const }),
          }),
        ),
      ).pipe(Effect.provide(harness.layer)),
    );
    expect(inspectedOnce.toSorted()).toEqual([...statuses].toSorted());
    expect(result.services.map(({ service, status }) => [service, status])).toEqual(
      statuses.map((status) => [status, "stopped"]),
    );
    expect([...exited]).toEqual(["exited"]);
    expect(plain).toEqual(result);
  } finally {
    rmSync(harness.userDataRoot, { recursive: true, force: true });
  }
});
