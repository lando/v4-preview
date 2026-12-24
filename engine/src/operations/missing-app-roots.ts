import type { AbsolutePath, ProviderId } from "@lando/sdk/schema";
import { type ProviderRuntimeSnapshot, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect, Option, Result } from "effect";
import { TeardownProvider } from "../providers/app-placement.ts";
import { EngineRecords, type RootRecordEvidence } from "../providers/engine-records.ts";
import { appliedStateIssueError } from "./applied-state-issue.ts";
import type { MissingRootScan } from "./missing-app-root-schema.ts";
import { collectMissingAppRoots } from "./missing-root-candidates.ts";

type PlacementLookup = (
  providerId: ProviderId,
  root: AbsolutePath,
) => Effect.Effect<RootRecordEvidence | undefined, unknown>;

/**
 * `commandCachesOf` reads command caches for that root only, so checking each root of a prune does
 * not reread every cache on the host.
 */
export const scanMissingAppRoots = Effect.fn("AppOperation.scanMissingAppRoots")(function* (
  options: { readonly commandCachesOf?: AbsolutePath } = {},
) {
  const registry = yield* RuntimeProviderRegistry;
  const records = yield* Effect.serviceOption(EngineRecords);
  const selected = yield* TeardownProvider;
  const ids = (yield* registry.list).filter((id) => selected === undefined || id === selected);
  const scans: (typeof MissingRootScan.Type)[] = [];
  const snapshots: ProviderRuntimeSnapshot[] = [];
  const placements = new Map<ProviderId, PlacementLookup>();
  // One observation per provider: the snapshots and the per-root record classification come from
  // the same provider evaluation, so no provider is built twice.
  const observeProvider = (id: ProviderId) => {
    if (Option.isSome(records))
      return records.value.observe.pipe(
        Effect.provideService(TeardownProvider, id),
        Effect.map((observed) => {
          placements.set(id, observed.placement);
          return observed.snapshots;
        }),
      );
    return (registry.observeRuntime ?? Effect.succeed([] as readonly ProviderRuntimeSnapshot[])).pipe(
      Effect.provideService(TeardownProvider, id),
    );
  };
  // Scope each scan so a broken provider cannot hide another provider's leftovers.
  for (const id of ids) {
    const state = yield* registry.appliedStateInventory(id).pipe(Effect.result);
    const recordedState =
      Result.isSuccess(state) && (state.success.plans.length > 0 || state.success.unreadable.length > 0);
    const result = yield* observeProvider(id).pipe(Effect.result);
    if (Result.isFailure(result)) {
      if (state !== undefined && Result.isSuccess(state))
        snapshots.push({
          providerId: id,
          runtimeObservation: { state: "unobserved" },
          appliedPlans: state.success.plans,
          services: [],
          volumes: [],
        });
      scans.push({
        providerId: id,
        runtimeObserved: false,
        recordedState,
        complete: false,
        message: result.failure.message,
        errorTag: result.failure._tag,
        remediation: result.failure.remediation,
      });
    } else {
      const providerSnapshots = result.success.filter((item) => item.providerId === id);
      snapshots.push(...providerSnapshots);
      const observed = providerSnapshots[0]?.runtimeObservation.state === "running";
      const stateFailure = Result.isFailure(state) ? state.failure : undefined;
      const issues = Result.isSuccess(state) ? state.success.unreadable : [];
      const unreadable = issues.length;
      // A newer record outranks a corrupt one: its remediation is to run or install that Lando.
      const issue = issues.find((item) => item.reason === "newer-version") ?? issues[0];
      const issueError = issue === undefined ? undefined : appliedStateIssueError(id, issue, "lando apps:gc");
      scans.push({
        providerId: id,
        runtimeObserved: observed,
        recordedState:
          recordedState ||
          providerSnapshots.some(
            (snapshot) => snapshot.appliedPlans.length > 0 || snapshot.volumes.length > 0,
          ),
        complete: observed && stateFailure === undefined && unreadable === 0,
        message:
          stateFailure?.message ??
          (issueError !== undefined
            ? unreadable === 1
              ? issueError.message
              : `${unreadable} applied-state records are protected. ${issueError.message}`
            : observed
              ? "Runtime resources inspected."
              : "Runtime not observed; containers and volumes are not listed."),
        ...(stateFailure !== undefined
          ? { errorTag: stateFailure._tag, remediation: stateFailure.remediation }
          : issueError !== undefined
            ? { errorTag: issueError._tag, remediation: issueError.remediation }
            : {}),
      });
    }
  }
  if (ids.length === 0 && selected === undefined && registry.observeRuntime !== undefined)
    snapshots.push(...(yield* registry.observeRuntime));
  const inventory = yield* collectMissingAppRoots(
    snapshots,
    (providerId, root) => {
      const placement = placements.get(providerId);
      return placement === undefined ? Effect.succeed(undefined) : placement(providerId, root);
    },
    options.commandCachesOf,
  );
  for (const [id, failure] of inventory.scanFailures) {
    const index = scans.findIndex((scan) => scan.providerId === id);
    if (index < 0) scans.push(failure);
    else scans[index] = failure;
  }
  const recordedScans = yield* Effect.forEach(
    scans,
    Effect.fnUntraced(function* (scan) {
      const ownership = yield* (
        registry.hasRecordedOwnership?.(scan.providerId) ?? Effect.succeed(false)
      ).pipe(Effect.result);
      return {
        ...scan,
        recordedState:
          scan.recordedState ||
          inventory.journalProviders.has(scan.providerId) ||
          (Result.isSuccess(ownership) && ownership.success),
        ...(Result.isFailure(ownership)
          ? {
              complete: false,
              message: ownership.failure.message,
              errorTag: ownership.failure._tag,
              remediation: ownership.failure.remediation,
            }
          : {}),
      };
    }),
  );
  return { ...inventory, scans: recordedScans };
});

export const findMissingAppRoots = scanMissingAppRoots().pipe(Effect.map(({ candidates }) => candidates));
