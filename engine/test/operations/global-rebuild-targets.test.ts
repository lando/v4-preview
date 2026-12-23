import { expect, test } from "bun:test";
import { containerOwnershipLabels } from "@lando/container-runtime/native-ownership";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { type AppPlanBase, ServiceName } from "@lando/sdk/schema";
import { RuntimeProviderRegistry, type ServiceRuntimeInfo } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect } from "effect";
import { globalRebuildTargets } from "../../src/operations/global-rebuild.ts";
import { makeHarness } from "./start-progress-topology-support.ts";

type Runtime = "running" | "idle" | "unreadable";

/** What a rebuild would replace, given the recorded services and the containers that exist. */
const targets = (input: {
  readonly runtime: Runtime;
  readonly recorded: boolean;
  readonly containers: ReadonlyArray<string>;
  readonly labeled?: boolean;
}) => {
  const harness = makeHarness({ globalServiceIds: ["mail", "db"] });
  const plan: AppPlanBase = harness.globalAdmission.globalPlan;
  const owner = {
    ...plan,
    identity: { ...plan.identity, appRoot: plan.root, dataRoot: harness.userDataRoot },
  } as AppPlanBase;
  return Effect.runPromise(
    Effect.gen(function* () {
      const base = yield* RuntimeProviderRegistry;
      return yield* globalRebuildTargets().pipe(
        Effect.provideService(
          RuntimeProviderRegistry,
          makeTestRuntimeProviderRegistry({
            base,
            appliedPlansFor: () => Effect.succeed(input.recorded ? [plan] : []),
            select: (target) =>
              Effect.map(base.select(target), (provider) => ({
                ...provider,
                isAvailable: Effect.succeed(true),
                getStatus:
                  input.runtime === "unreadable"
                    ? Effect.fail(
                        new ProviderUnavailableError({
                          providerId: provider.id,
                          operation: "getStatus",
                          message: "The runtime did not answer.",
                          remediation: "Restart it.",
                        }),
                      )
                    : Effect.succeed({ state: input.runtime }),
                list: () =>
                  Effect.succeed(
                    input.containers.map(
                      (service): ServiceRuntimeInfo => ({
                        app: plan.id,
                        appRoot: plan.root,
                        service: ServiceName.make(service),
                        providerId: plan.provider,
                        containerId: `cid-${service}`,
                        status: "stopped",
                        publications: { status: "unknown" },
                        ...(input.labeled === true
                          ? { labels: containerOwnershipLabels(owner, service) }
                          : {}),
                      }),
                    ),
                  ),
              })),
          }),
        ),
      );
    }).pipe(Effect.provide(harness.layer)),
  );
};

test.each([
  {
    name: "names the containers that exist, not every recorded service",
    input: { runtime: "running", recorded: true, containers: ["mail"] },
    expected: ["mail"],
  },
  {
    name: "finds nothing when no container exists",
    input: { runtime: "running", recorded: true, containers: [] },
    expected: [],
  },
  {
    name: "ignores a container it cannot prove belongs to the global app",
    input: { runtime: "running", recorded: false, containers: ["mail"] },
    expected: [],
  },
  {
    name: "answers from the record while the runtime is stopped",
    input: { runtime: "idle", recorded: true, containers: [] },
    expected: ["db", "mail"],
  },
  {
    name: "answers from the record when the runtime cannot be read",
    input: { runtime: "unreadable", recorded: true, containers: [] },
    expected: ["db", "mail"],
  },
  {
    name: "finds nothing on a stopped runtime with no record",
    input: { runtime: "idle", recorded: false, containers: [] },
    expected: [],
  },
  {
    name: "names containers a failed start left without a record",
    input: { runtime: "running", recorded: false, containers: ["mail"], labeled: true },
    expected: ["mail"],
  },
] as const)("a global rebuild $name", async ({ input, expected }) => {
  expect(await targets(input)).toEqual([...expected]);
});
