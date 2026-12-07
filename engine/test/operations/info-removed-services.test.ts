import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { FileSyncSelectionError } from "@lando/sdk/errors";
import { ServiceName } from "@lando/sdk/schema";
import { AppPlanner } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { infoApp } from "../../src/operations/info.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

const removed = ServiceName.make("removed");
const applied = { ...plan, services: { ...plan.services, [removed]: { ...web, name: removed } } };

test.each([
  { status: "absent", desiredResolved: true, names: ["web"], marker: undefined, reported: undefined },
  { status: "exited", desiredResolved: true, names: ["web", "removed"], marker: true, reported: "stopped" },
  { status: "running", desiredResolved: true, names: ["web", "removed"], marker: true, reported: "running" },
  { status: "unknown", desiredResolved: true, names: ["web", "removed"], marker: true, reported: "unknown" },
  {
    status: "absent",
    desiredResolved: false,
    names: ["web", "removed"],
    marker: undefined,
    reported: "stopped",
  },
] as const)(
  "info reports removed services with $status observation and desiredResolved=$desiredResolved",
  async ({ status, desiredResolved, names, marker, reported }) => {
    const harness = makeHarness({
      appliedPlans: [applied],
      resolveAppliedPlan: () => Effect.succeed(applied),
      inspect: ({ service }) =>
        Effect.succeed({
          app: plan.id,
          service,
          providerId: plan.provider,
          status: service === removed ? status : "absent",
          publications: { status: "missing" },
        }),
    });
    try {
      const info = await Effect.runPromise(
        withResolvedCwd(
          plan.root,
          infoApp().pipe(
            Effect.provideService(AppPlanner, {
              plan: () =>
                desiredResolved
                  ? Effect.succeed({ ...plan, valueModel: 1 as const })
                  : Effect.fail(
                      new FileSyncSelectionError({
                        reason: "missing",
                        candidates: [],
                        message: "Desired file-sync engine is unavailable",
                        remediation: "Install the desired file-sync engine.",
                      }),
                    ),
            }),
          ),
        ).pipe(Effect.provide(harness.layer)),
      );
      expect(info.services.map((service) => service.service)).toEqual([...names]);
      const removedInfo = info.services.find((service) => service.service === removed);
      expect(removedInfo?.removedFromLandofile).toBe(marker);
      expect(removedInfo?.status).toBe(reported);
      const webInfo = info.services.find((service) => service.service === "web");
      expect(webInfo?.status).toBe("stopped");
      expect(webInfo).not.toHaveProperty("removedFromLandofile");
    } finally {
      rmSync(harness.userDataRoot, { recursive: true, force: true });
    }
  },
);

test.each([
  { services: [removed], otherStatus: "absent", available: ["web"] },
  { services: [web.name, removed], otherStatus: "absent", available: ["web"] },
  { services: [removed], otherStatus: "exited", available: ["web", "other-removed"] },
] as const)(
  "info rejects explicit selection of an absent removed service: $services",
  async ({ services, otherStatus, available }) => {
    const otherRemoved = ServiceName.make("other-removed");
    const recorded = {
      ...applied,
      services: { ...applied.services, [otherRemoved]: { ...web, name: otherRemoved } },
    };
    const harness = makeHarness({
      appliedPlans: [recorded],
      resolveAppliedPlan: () => Effect.succeed(recorded),
      inspect: ({ service }) =>
        Effect.succeed({
          app: plan.id,
          service,
          providerId: plan.provider,
          status: service === otherRemoved ? otherStatus : service === web.name ? "running" : "absent",
          publications: { status: "missing" },
        }),
    });
    try {
      const result = await Effect.runPromise(
        withResolvedCwd(plan.root, infoApp({ services })).pipe(Effect.provide(harness.layer), Effect.result),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result))
        expect(result.failure).toMatchObject({
          _tag: "ServiceNotFoundError",
          service: removed,
          details: { requested: services, available },
          remediation: `Choose one of: ${available.join(", ")}.`,
        });
    } finally {
      rmSync(harness.userDataRoot, { recursive: true, force: true });
    }
  },
);
