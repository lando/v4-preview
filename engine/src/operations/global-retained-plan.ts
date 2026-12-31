import {
  adoptionReceiptsFromSummary,
  dataRootRefusal,
  ownsServiceContainer,
} from "@lando/container-runtime/native-ownership";
import { GlobalAppError } from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import {
  type AppPlanBase,
  LANDO_DATA_ROOT_LABEL,
  isActiveRunStatus,
  isIdleRunStatus,
  landoNativeAppSlug,
  planAppIdentity,
} from "@lando/sdk/schema";
import {
  EventService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  type ServiceRuntimeInfo,
  StateStore,
} from "@lando/sdk/services";
import { DateTime, Effect, Option } from "effect";
import { resolveGlobalPlacement } from "../global-app/placement.ts";
import { readGlobalResolution } from "../global-app/resolution.ts";
import { adoptPlanDataRoot } from "../lifecycle/volume-coordination.ts";
import { requireOwningEngine } from "../providers/app-placement.ts";
import { prepareProvider } from "../providers/prepared.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { serviceInDataRoot } from "./data-root-scope.ts";
import { composeGlobalRecordedPlan } from "./global-recorded-plan.ts";
import { selectGlobalPlan } from "./global-selected-plan.ts";
import { globalSiblingConflicts, sharedResourceBindings } from "./global-sibling-conflicts.ts";

export { advanceGlobalRecordedPlan } from "./global-recorded-plan.ts";

export interface GlobalSiblingRemoval {
  readonly observation: ServiceRuntimeInfo;
  readonly binding: readonly string[];
}

export const prepareGlobalReplacement = Effect.fn("GlobalApp.prepareReplacement")(function* (
  desired: AppPlanBase,
  selectedProvider: RuntimeProviderShape,
  operation: "start" | "rebuild",
) {
  const registry = yield* RuntimeProviderRegistry;
  yield* registry.readAppliedPlanStrict(desired);
  const { plan: placed } = yield* resolveGlobalPlacement();
  yield* requireOwningEngine(selectedProvider, "global", [placed], "before-preparation");
  const renamed = placed !== undefined && landoNativeAppSlug(placed) !== landoNativeAppSlug(desired);
  const prior = renamed ? undefined : placed;
  if (
    placed !== undefined &&
    (placed.provider !== desired.provider ||
      placed.root !== desired.root ||
      (placed.identity?.dataRoot !== undefined && placed.identity.dataRoot !== desired.identity?.dataRoot))
  )
    return yield* Effect.fail(
      new GlobalAppError({
        operation,
        ...(placed.identity?.dataRoot !== undefined && placed.identity.dataRoot !== desired.identity?.dataRoot
          ? dataRootRefusal({
              kind: "global app",
              nativeName: placed.id,
              labels: { [LANDO_DATA_ROOT_LABEL]: placed.identity.dataRoot },
            })
          : {
              message: `Global services have conflicting applied placement at ${placed.root} on ${placed.provider}.`,
              remediation: `Resolve the recorded global app placement before ${operation === "start" ? "starting" : "rebuilding"} services.`,
            }),
      }),
    );
  const provider = yield* prepareProvider(selectedProvider);
  yield* requireOwningEngine(provider, "global", [placed]);
  // `placed` is the whole record, not the observation-filtered view: an absent container must not
  // hide a volume the record still names.
  return { prior, provider, replacement: renamed ? placed : undefined, strictPlan: placed };
});

export const retireGlobalReplacement = Effect.fn("GlobalApp.retireReplacement")(function* (
  provider: RuntimeProviderShape,
  prior: AppPlanBase,
  next: AppPlanBase,
) {
  const stores = new Set(next.stores.map(({ name }) => name));
  const retained = prior.stores.filter(({ name, kind }) => kind === "data" && !stores.has(name));
  const dataRoot = next.identity?.dataRoot;
  const adopting =
    prior.identity?.dataRoot === undefined && dataRoot !== undefined && provider.adoptDataRoot !== undefined;
  const retirement = adopting ? { ...prior, identity: { ...planAppIdentity(prior), dataRoot } } : prior;
  if (adopting) yield* adoptPlanDataRoot(provider, retirement, yield* StateStore);
  const registry = yield* Effect.serviceOption(RuntimeProviderRegistry);
  const receipts =
    adopting && Option.isSome(registry)
      ? yield* adoptionReceiptsFromSummary(
          yield* registry.value.resourceOwnership?.(prior.provider, prior.root) ?? Effect.succeed(undefined),
          provider,
        )
      : [];
  const cleanup = retained.filter(({ name }) =>
    receipts.some(
      (receipt) => receipt.kind === "volume" && receipt.nativeName === name && receipt.dataRoot === dataRoot,
    ),
  );
  const unverified = retained.filter((store) => !cleanup.includes(store));
  if (retained.length > 0) {
    const verifiedNames = cleanup.map(({ name }) => name);
    const unverifiedNames = unverified.map(({ name }) => name);
    yield* publishCommandWarnings([
      {
        code: "LANDO_GLOBAL_VOLUMES_RETAINED",
        message: [
          "Persisted global mounts changed; replacement stores do not inherit their data.",
          ...(verifiedNames.length === 0 ? [] : [`Retained volumes: ${verifiedNames.join(", ")}.`]),
          ...(unverifiedNames.length === 0
            ? []
            : [
                `Retained without verified ownership: ${unverifiedNames.join(", ")}. Lando will not automatically delete them.`,
              ]),
        ].join(" "),
        ...(verifiedNames.length === 0
          ? {}
          : {
              remediation:
                "If you want the global app's containers, networks, and global service- and app-scoped data volumes destroyed, run `lando global:destroy --volumes`.",
            }),
        context: { retained: verifiedNames.join(","), unverified: unverifiedNames.join(",") },
      },
    ]);
  }
  yield* provider.bringDown(
    { app: retirement.id, plan: retirement },
    { containers: "remove", volumes: false, removeState: true },
  );
});

export const reconcileGlobalSiblings = Effect.fn("GlobalApp.reconcileSiblings")(function* (
  desired: AppPlanBase,
  selectedProvider: RuntimeProviderShape,
  request: {
    readonly selectedIds: readonly string[];
    readonly close: (ids: ReadonlySet<string>) => Set<string>;
  },
) {
  const { prior, provider, replacement, strictPlan } = yield* prepareGlobalReplacement(
    desired,
    selectedProvider,
    "start",
  );
  const registry = yield* RuntimeProviderRegistry;
  const dataRoot = desired.identity?.dataRoot;
  const receipts =
    dataRoot === undefined
      ? []
      : (yield* adoptionReceiptsFromSummary(
          yield* registry.resourceOwnership?.(desired.provider, desired.root) ?? Effect.succeed(undefined),
          provider,
        )).filter(
          (receipt) =>
            receipt.providerId === desired.provider &&
            receipt.appRoot === desired.root &&
            receipt.appId === desired.id,
        );
  const observed = (yield* provider.list({ app: desired.id, includeUnplanned: true })).filter(
    (service) =>
      service.app === desired.id &&
      service.appRoot === desired.root &&
      serviceInDataRoot(service, dataRoot, receipts),
  );
  const resolution = yield* readGlobalResolution({
    providerId: desired.provider,
    providerCapabilities: provider.capabilities,
  });
  const disabledIds = resolution.entries.filter((entry) => !entry.enabled).map((entry) => entry.id);
  const disabled = new Set(disabledIds);
  const initial = request.close(new Set(request.selectedIds));
  let selected =
    replacement === undefined
      ? new Set(initial)
      : request.close(
          new Set([
            ...initial,
            ...Object.keys(replacement.services).filter(
              (id) => Object.hasOwn(desired.services, id) && !disabled.has(id),
            ),
          ]),
        );
  const candidates = new Set(observed);
  const bindings: string[][] = [];
  const removals: GlobalSiblingRemoval[] = [];
  const joinNotices = new Map<string, string>();
  const removalNotices = new Map<string, string>();
  let changed = true;
  let failure: GlobalAppError | undefined;
  while (changed) {
    changed = false;
    failure = undefined;
    for (const observation of candidates) {
      const id = String(observation.service);
      if (selected.has(id)) continue;
      const active = isActiveRunStatus(observation.status);
      if (!ownsServiceContainer(desired, observation, receipts)) {
        if (active)
          failure = new GlobalAppError({
            operation: "start",
            message: `Global service ${id} is running in container ${observation.containerId ?? "(no id)"}, whose labels don't prove it belongs to this global app.`,
            remediation: `Inspect container ${observation.containerId ?? id} with your container runtime and remove it if it is a leftover, then retry.`,
          });
        continue;
      }
      const recorded = prior !== undefined && Object.hasOwn(prior.services, id);
      const selectable = Object.hasOwn(desired.services, id) && !disabled.has(id);
      const conflicts = recorded
        ? yield* globalSiblingConflicts(selectGlobalPlan(desired, selected), prior, {
            id,
            routes: active && !disabled.has(id),
          })
        : [];
      if (recorded && conflicts.length === 0) continue;
      const binding = [...new Set([id, ...conflicts.flatMap((conflict) => conflict.with)])];
      const older = conflicts.map((conflict) => conflict.reason).join(", ");
      if (active && selectable) {
        bindings.push(binding);
        joinNotices.set(
          id,
          recorded
            ? `Global service ${id} still uses ${older} from an older definition, so Lando is recreating it from its current definition.`
            : `Global service ${id} is running without saved state, so Lando is applying its current definition to it.`,
        );
        selected = request.close(new Set([...selected, id]));
        changed = true;
      } else if (isIdleRunStatus(observation.status) || (!recorded && active)) {
        // A leftover that conflicts with nothing is removed with the first requested service's group.
        const anchor = request.selectedIds[0];
        const removalBinding =
          conflicts.length > 0 ? binding : [id, ...(anchor === undefined ? selected : [anchor])];
        removals.push({ observation, binding: removalBinding });
        let why = "has no saved state";
        if (recorded) why = `still uses ${older} from an older definition`;
        else if (active)
          why = disabled.has(id)
            ? "has no saved state and is disabled"
            : "has no saved state or current definition";
        removalNotices.set(
          id,
          `Lando is removing the ${active ? "running" : "stopped"} ${id} container, which ${why}.${!active && selectable ? ` ${id} is created fresh the next time it starts, keeping its named volumes.` : ""}`,
        );
        candidates.delete(observation);
        changed = true;
      } else if (recorded) {
        let blocker = `its container is ${observation.status}`;
        if (disabled.has(id)) blocker = "it is disabled";
        else if (!Object.hasOwn(desired.services, id)) blocker = "it has no current definition";
        failure = new GlobalAppError({
          operation: "start",
          message: `Global service ${id} (container ${observation.containerId}) still uses ${older} from an older definition, and Lando can't recreate it because ${blocker}.`,
          remediation: `Run \`lando global:stop --service ${id}\`, then retry.`,
        });
      }
    }
  }
  if (failure !== undefined) return yield* Effect.fail(failure);
  const selectedPlan = selectGlobalPlan(desired, selected);
  const finalRemovals = removals.filter(({ observation }) => !selected.has(String(observation.service)));
  const removedIds = new Set(finalRemovals.map(({ observation }) => String(observation.service)));
  // Removal targets keep their recorded metadata until the group that removes them succeeds.
  const owned = observed.filter(
    (observation) =>
      ownsServiceContainer(desired, observation, receipts) &&
      Object.hasOwn(prior?.services ?? {}, String(observation.service)),
  );
  const recordedIds = new Set(owned.map((observation) => String(observation.service)));
  const retained = new Set([...recordedIds].filter((id) => !selected.has(id) && !removedIds.has(id)));
  // Selected services migrating off a shared resource must advance together, however they were selected.
  if (prior !== undefined)
    bindings.push(
      ...(yield* sharedResourceBindings(
        selectedPlan,
        prior,
        owned
          .filter((observation) => selected.has(String(observation.service)))
          .map((observation) => ({
            id: String(observation.service),
            routes: isActiveRunStatus(observation.status) && !disabled.has(String(observation.service)),
          })),
      )),
    );
  const active = new Set(
    owned
      .filter((observation) => isActiveRunStatus(observation.status))
      .map((observation) => String(observation.service)),
  );
  const empty = { ...selectGlobalPlan(prior ?? desired, new Set()), routes: [] };
  const recordedPlan = yield* composeGlobalRecordedPlan(empty, prior ?? empty, recordedIds, active, disabled);
  yield* composeGlobalRecordedPlan(selectedPlan, recordedPlan, retained, active, disabled);
  const events = yield* Effect.serviceOption(EventService);
  if (Option.isSome(events)) {
    // A removal candidate later pulled into the selection is started, not removed.
    const notices = [...joinNotices, ...[...removalNotices].filter(([id]) => removedIds.has(id))];
    for (const [, body] of notices.sort(([left], [right]) => left.localeCompare(right)))
      yield* events.value
        .publish(MessageInfoEvent.make({ body, timestamp: DateTime.nowUnsafe() }))
        .pipe(Effect.ignore);
  }
  return {
    provider,
    replacement,
    recordedPlan,
    strictPlan,
    disabledIds,
    retainedIds: [...retained].sort(),
    selectedIds: [...selected],
    joinedIds: [...selected].filter((id) => !initial.has(id)),
    bindings: [...bindings, ...finalRemovals.map((removal) => removal.binding)],
    removals: finalRemovals,
  };
});
