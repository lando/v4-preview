import { expect, test } from "bun:test";
import { ServiceExecError } from "@lando/sdk/errors";
import type { ServiceRunObservation } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Exit, Stream } from "effect";
import { planWith, providerId, withTempRoots } from "./build-app-runner-test-support.ts";
import { captureBuild, retainedProvider, settlementStore } from "./build-app-settlement-support.ts";

const trust = {
  id: "trust",
  phase: "app",
  command: ["trust"],
  user: "root",
  advisory: {
    code: "LANDO_SERVICE_CA_TRUST_NOT_INSTALLED",
    message: "Could not add the local Lando CA to the system trust store.",
    remediation: "Point clients at $LANDO_LOCAL_CA_CERT.",
  },
} as const;

test.each(["before the step", "during exec creation", "during exec attachment"] as const)(
  "only genuine trust failures warn when setup jobs exit %s",
  async (timing) => {
    await withTempRoots(async () => {
      const exits = new Map([
        ["seed", 0],
        ["failed", 2],
      ]);
      const state = new Map<string, ServiceRunObservation>();
      const attempted = new Set<string>();
      if (timing === "before the step")
        for (const [service, exitCode] of exits) state.set(service, { status: "exited", exitCode });

      const provider: RuntimeProviderShape = {
        ...retainedProvider,
        inspect: (target) =>
          Effect.sync(() => ({
            ...target,
            providerId,
            publications: { status: "unknown" },
            containerId: `container-${target.service}`,
            ...(state.get(target.service) ?? { status: "running" }),
          })),
        execStream: ({ service }) =>
          Stream.suspend((): ReturnType<RuntimeProviderShape["execStream"]> => {
            attempted.add(service);
            const exitCode = exits.get(service);
            if (exitCode === undefined) return Stream.make({ exitCode: 1 });
            state.set(service, { status: "exited", exitCode });
            if (timing === "during exec attachment" && service === "seed")
              return Stream.make({ exitCode: 137, containerEnded: { state: "exited" } });
            return Stream.fail(
              new ServiceExecError({
                providerId: retainedProvider.id,
                operation: "exec",
                service,
                message: "Exec was refused by the provider.",
                details: { containerState: "exited", exitCode },
                remediation: "Inspect the service.",
              }),
            );
          }),
      };
      const plan = planWith({ seed: [trust], failed: [trust], web: [trust] });

      const result = await Effect.runPromise(captureBuild(provider, settlementStore(), plan));

      expect(Exit.isSuccess(result.exit)).toBe(true);
      expect(result.warnings.map(({ code, context }) => [context?.service, code])).toEqual([
        ["failed", trust.advisory.code],
        ["web", trust.advisory.code],
      ]);
      expect(result.entries?.map(({ service, outcome }) => [String(service), outcome])).toEqual([
        ["failed", "fail"],
        ["web", "fail"],
      ]);
      expect(attempted.has("seed")).toBe(timing !== "before the step");
    });
  },
);

test("an exec that ends without an exit status warns even when the job then exits 0", async () => {
  await withTempRoots(async () => {
    let inspections = 0;
    const provider: RuntimeProviderShape = {
      ...retainedProvider,
      inspect: (target) =>
        Effect.sync(() => ({
          ...target,
          providerId,
          publications: { status: "unknown" },
          containerId: "container-seed",
          ...(inspections++ === 0 ? { status: "running" } : { status: "exited", exitCode: 0 }),
        })),
      execStream: () => Stream.empty,
    };

    const result = await Effect.runPromise(
      captureBuild(provider, settlementStore(), planWith({ seed: [trust] })),
    );

    expect(result.warnings.map(({ code }) => code)).toEqual([trust.advisory.code]);
    expect(result.entries?.map(({ outcome }) => outcome)).toEqual(["fail"]);
  });
});
