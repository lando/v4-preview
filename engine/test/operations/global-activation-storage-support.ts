import { containerOwnershipLabels } from "@lando/container-runtime/native-ownership";
import { appStorageActivationMember } from "@lando/container-runtime/provider-assembly";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { ServiceName, appliedPlanRecord, planAppIdentity } from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect } from "effect";
import {
  type EnsureGlobalServicesError,
  type EnsureGlobalServicesServices,
  ensureGlobalServicesRunning,
} from "../../src/operations/ensure-global-services.ts";
import {
  type GlobalRebuildError,
  type GlobalRebuildServices,
  globalRebuild,
} from "../../src/operations/global-rebuild.ts";
import {
  type GlobalRestartError,
  type GlobalRestartServices,
  globalRestart,
} from "../../src/operations/global-restart.ts";
import { globalStart } from "../../src/operations/global-start.ts";
import { makeHarness } from "./start-progress-topology-support.ts";

export const owner = { fingerprint: `podman-storage-v1:${"a".repeat(64)}`, endpoint: "unix:///podman.sock" };
const foreign = { ...owner, fingerprint: `podman-storage-v1:${"b".repeat(64)}` };
export const operations: ReadonlyArray<{
  readonly name: string;
  readonly run: () => Effect.Effect<
    void,
    GlobalRestartError | GlobalRebuildError | EnsureGlobalServicesError,
    GlobalRestartServices | GlobalRebuildServices | EnsureGlobalServicesServices
  >;
}> = [
  { name: "start", run: () => Effect.asVoid(globalStart()) },
  { name: "selected start", run: () => Effect.asVoid(globalStart({ services: ["mail"] })) },
  { name: "restart", run: () => Effect.asVoid(globalRestart()) },
  { name: "rebuild", run: () => Effect.asVoid(globalRebuild()) },
  { name: "cold ensure", run: () => Effect.asVoid(ensureGlobalServicesRunning({ services: ["mail"] })) },
];

export const withStorage = (
  placement: "fresh" | "idle owner" | "idle foreign" | "idle missing" | "unbound" | "moves after halt",
  services: readonly string[] = ["mail"],
  orphan?: "observed" | "inventory",
) => {
  let running = false;
  let current =
    placement === "idle owner" || placement === "moves after halt" || orphan !== undefined
      ? owner
      : placement === "idle foreign"
        ? foreign
        : undefined;
  const hooks: Array<{ readonly tag: string; readonly fingerprint: string | undefined }> = [];
  const calls: string[] = [];
  const harness = makeHarness({
    globalServiceIds: services,
    onPublish: (event) =>
      Effect.sync(() => {
        if (event._tag === "post-global-stop" && placement === "moves after halt") current = foreign;
        if (
          event._tag === "pre-global-start" ||
          event._tag === "pre-global-stop" ||
          event._tag === "pre-global-rebuild"
        )
          hooks.push({ tag: event._tag, fingerprint: current?.fingerprint });
      }),
    onBuild: () => void calls.push("build"),
    onDestroy: () => void calls.push("bringDown"),
    providerOverrides: {
      ...appStorageActivationMember((plan, body) =>
        Effect.sync(() => {
          if (appliedPlanRecord(plan).engineIdentity === undefined && current === undefined) {
            calls.push("initialize");
            current ??= owner;
          }
        }).pipe(Effect.andThen(body)),
      ),
      // A stale construction-time identity cannot substitute for the first live read after startup.
      ...(placement === "fresh" ? {} : { engineIdentity: owner }),
      getStatus: Effect.sync(() => ({ state: running ? ("running" as const) : ("idle" as const) })),
      readEngineIdentity: Effect.sync(() => (running ? current : undefined)),
      ensureReady: Effect.sync(() => {
        if (!running) calls.push("start runtime");
        running = true;
      }),
    },
  });
  const desired = harness.globalAdmission.globalPlan;
  const observed = new Map<string, ServiceRuntimeInfo>();
  if (orphan === "observed") {
    for (const [containerId, labels] of [
      ["owned-mail", containerOwnershipLabels(desired, "mail")],
      ["unproven-mail", {}],
    ] as const) {
      observed.set(containerId, {
        app: desired.id,
        appRoot: desired.root,
        providerId: desired.provider,
        service: ServiceName.make("mail"),
        containerId,
        status: "exited",
        publications: { status: "unknown" },
        labels,
      });
    }
  }
  const recorded =
    placement === "fresh"
      ? undefined
      : appliedPlanRecord({
          ...desired,
          identity: planAppIdentity(desired),
          ...(placement === "unbound" ? {} : { engineIdentity: owner }),
        });
  const base = harness.runtimeProviderRegistry;
  const registry = makeTestRuntimeProviderRegistry({
    base,
    resourceOwnership: (provider, root) =>
      Effect.succeed(
        orphan === "inventory" && root === desired.root && provider === desired.provider
          ? {
              appRoot: root,
              ownerKey: planAppIdentity(desired).ownerKey,
              providerId: provider,
              appIds: [desired.id],
              members: [{ kind: "network", nativeName: "lando-global", appId: desired.id }],
            }
          : undefined,
      ),
    select: (target) =>
      base.select(target).pipe(
        Effect.map((provider) => ({
          ...provider,
          list: (filter) =>
            provider
              .list(filter)
              .pipe(
                Effect.map((rows) =>
                  filter.app === desired.id && filter.includeUnplanned === true
                    ? [...rows, ...observed.values()]
                    : rows,
                ),
              ),
          bringDownObserved: (row, disposition) =>
            provider.bringDownObserved(row, disposition).pipe(
              Effect.tap((receipt) =>
                Effect.sync(() => {
                  if (receipt.action === "removed" && row.containerId !== undefined) {
                    observed.delete(row.containerId);
                    calls.push(`remove ${row.containerId}`);
                  }
                }),
              ),
            ),
          bringDown: (target, options) =>
            target.app === desired.id &&
            recorded === undefined &&
            orphan !== "inventory" &&
            target.plan !== undefined
              ? Effect.fail(
                  new ProviderUnavailableError({
                    providerId: provider.id,
                    operation: "storage-identity",
                    message: "Planful teardown requires a recorded holding, not just a storage marker.",
                    remediation: "Verify the applied plan or the owner's inventory.",
                  }),
                )
              : provider.bringDown(target, options),
        })),
      ),
    appliedPlansFor: (root, options) =>
      root === desired.root && recorded !== undefined
        ? Effect.succeed([recorded])
        : base.appliedPlansFor(root, options),
    readAppliedPlanStrict: (target) =>
      target.id === desired.id && target.provider === desired.provider && recorded !== undefined
        ? Effect.succeed(recorded)
        : base.readAppliedPlanStrict(target),
  });
  return { harness, registry, calls, hooks, observed };
};
