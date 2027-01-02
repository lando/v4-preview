import { engineIdentityId, foreignEngineDiagnosis } from "@lando/container-runtime/engine-identity";
import type { InventoryGroup } from "@lando/container-runtime/provider-assembly";
import { isPodmanStorageIdentity, readCurrentEngine } from "@lando/sdk/engine-placement";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import type {
  AbsolutePath,
  AppId,
  AppRef,
  EngineIdentity,
  LandoCommandWarning,
  ProviderId,
  ResourceOwnership,
} from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import {
  EngineRecords,
  type ForgetEngineRecordsInput,
  type ForgottenEngineRecords,
} from "../providers/engine-records.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { forgetOwnedCommand } from "./ownership-recovery-guidance.ts";
import { retainForeignArtifacts } from "./retain-foreign-artifacts.ts";

/**
 * What the caller knows about the teardown. Without `forgetForeign`, records another engine holds
 * stop the cleanup: this run cannot check that engine, so it cannot treat its silence as absence.
 */
export interface OwnedCleanupContext {
  /**
   * An explicit provider teardown cleans what the connected engine holds and forgets every other
   * engine's group for this owner. Plain teardown only refuses or reports instead.
   */
  readonly forgetForeign?: boolean;
  /** The owner being torn down, so a refusal names the command that reaches it. */
  readonly owner?: Pick<AppRef, "kind" | "id"> | undefined;
  /** Whether the app folder exists: `--root` is only for a folder that is gone. */
  readonly rootExists?: boolean;
  /** Follow-up inventory must not authorize another store for a provider already classified. */
  readonly priorStorage?: OwnedTeardownDisposition["storageFor"];
  readonly managedOwner?: {
    readonly app: AppRef;
    readonly retain: Effect.Effect<void>;
  };
}

/** A single classification supplies both the reporting decision and the native write proof. */
export interface OwnedTeardownDisposition {
  readonly recordOnly: (providerId: ProviderId, appId: AppId) => boolean;
  readonly storageFor: (
    providerId: ProviderId,
  ) => { readonly providerId: ProviderId; readonly identity: EngineIdentity } | undefined;
}

const holdsRecords = ({ resources, adoptions }: InventoryGroup, selected: ReadonlySet<AppId>) =>
  resources.some(({ appId }) => selected.has(appId)) ||
  adoptions?.some(
    ({ previousAppId, receipts }) =>
      selected.has(previousAppId) || receipts.some(({ appId }) => selected.has(appId)),
  );

const holdsBoundRecords = (group: InventoryGroup, selected: ReadonlySet<AppId>) =>
  isPodmanStorageIdentity(group.engine) && holdsRecords(group, selected);

const readOwnershipGroups = Effect.fnUntraced(function* (providerId: ProviderId, root: AbsolutePath) {
  const service = yield* Effect.serviceOption(EngineRecords);
  return Option.isNone(service) ? undefined : yield* service.value.groups(providerId, root);
});

/** Prove the inventory can only be forgotten, without contacting the engine. */
export const isRecordOnlyInventory = Effect.fnUntraced(function* (hints: ResourceOwnership) {
  const groups = yield* readOwnershipGroups(hints.providerId, hints.appRoot);
  const selected = new Set(hints.appIds);
  return (
    groups !== undefined &&
    selected.size > 0 &&
    !groups.some((group) => holdsBoundRecords(group, selected)) &&
    hints.appIds.every((id) => {
      const owner = new Set([id]);
      return groups.some((group) => holdsRecords(group, owner));
    })
  );
});

const foreignPlacement = Effect.fnUntraced(function* (input: {
  readonly providerId: ProviderId;
  readonly root: AbsolutePath;
  readonly appIds: ReadonlyArray<AppId>;
  readonly current: EngineIdentity | undefined;
  readonly exact: boolean;
}) {
  const { current } = input;
  const groups = yield* readOwnershipGroups(input.providerId, input.root);
  if (groups === undefined) return undefined;
  const selected = new Set(input.appIds);
  const bound = groups.some((group) => holdsBoundRecords(group, selected));
  let recorded: EngineIdentity | undefined;
  const owned = new Set<AppId>();
  const foreign = new Set<AppId>();
  const foreignContainers = new Set<AppId>();
  for (const { engine, resources, adoptions } of groups) {
    const connected =
      (!input.exact && engine === undefined) ||
      (engine !== undefined && engine.fingerprint === current?.fingerprint);
    // A batch's previousAppId is a guard, not an owner of its receipts.
    const members = input.exact
      ? [...resources, ...(adoptions ?? []).flatMap(({ receipts }) => receipts)]
      : resources;
    for (const { appId, kind } of members) {
      if (!selected.has(appId)) continue;
      if (connected) owned.add(appId);
      else {
        foreign.add(appId);
        if (kind === "container") foreignContainers.add(appId);
        recorded ??= engine;
      }
    }
  }
  return { recorded, owned, foreign, foreignContainers, bound };
});

const forgottenWarning = (input: {
  readonly providerId: ProviderId;
  readonly root: AbsolutePath;
  readonly entry: ForgottenEngineRecords;
}): LandoCommandWarning => ({
  code: "LANDO_ENGINE_RECORDS_FORGOTTEN",
  message:
    input.entry.engine === undefined
      ? `Forgot Lando's unbound storage records for ${input.root} on ${input.providerId}.`
      : `Forgot Lando's records for ${input.root} on ${input.providerId} engine ${engineIdentityId(input.entry.engine)} at ${input.entry.engine.endpoint}.`,
  remediation:
    input.entry.resources.length === 0
      ? "Lando removed nothing from that engine."
      : `Lando removed nothing from that engine. These resources may remain there: ${input.entry.resources.join(", ")}.`,
  context: {
    providerId: String(input.providerId),
    root: String(input.root),
    engine: input.entry.engine?.fingerprint ?? "unverified",
    endpoint: input.entry.engine?.endpoint ?? "unknown endpoint",
    resources: input.entry.resources.join(","),
  },
});

export const unknownStorageRetirement = (providerId: string) =>
  new ProviderUnavailableError({
    providerId,
    operation: "storage-identity",
    message: "The current Podman storage marker could not be verified. Lando kept the recorded ownership.",
    remediation:
      "Check the provider connection and reconnect to the original Podman store with its original storage marker, then retry.",
  });

export const checkOwnedRecordsRetirement = Effect.fnUntraced(function* (
  request: Omit<ForgetEngineRecordsInput, "binding">,
) {
  if (isPodmanStorageIdentity(request.current)) return;
  const groups = yield* readOwnershipGroups(request.providerId, request.root);
  const ids = new Set(request.appIds);
  if (groups?.some((group) => holdsBoundRecords(group, ids)))
    return yield* unknownStorageRetirement(request.providerId);
});

export const forgetOwnedRecords = Effect.fnUntraced(function* (request: ForgetEngineRecordsInput) {
  const service = yield* Effect.serviceOption(EngineRecords);
  if (Option.isNone(service)) return false;
  yield* checkOwnedRecordsRetirement(request);
  const forgotten = yield* service.value.forget(request);
  if (forgotten.length === 0) return false;
  yield* publishCommandWarnings(forgotten.map((entry) => forgottenWarning({ ...request, entry })));
  return true;
});

const withoutForget = { checkForget: undefined, forget: undefined };

export const classifyOwnershipRetirement = Effect.fnUntraced(function* (input: {
  readonly provider: RuntimeProviderShape;
  readonly hints: ResourceOwnership;
  readonly root: AbsolutePath;
  readonly context: OwnedCleanupContext | undefined;
}) {
  const { provider, hints, root, context } = input;
  const { providerId, appIds } = hints;
  const current = yield* readCurrentEngine(provider);
  const exact = provider.readEngineIdentity !== undefined;
  const storage = exact && isPodmanStorageIdentity(current) ? { providerId, identity: current } : undefined;
  const prior = context?.priorStorage?.(providerId);
  if (prior !== undefined && storage?.identity.fingerprint !== prior.identity.fingerprint)
    return yield* unknownStorageRetirement(providerId);
  const foreign = yield* foreignPlacement({ providerId, root, appIds, current, exact });
  const holdsOwn = (foreign?.owned.size ?? 0) > 0;
  if (foreign?.bound && !isPodmanStorageIdentity(current) && (!holdsOwn || context?.forgetForeign === true))
    return yield* unknownStorageRetirement(providerId);
  const hasForeignClaims = (foreign?.foreign.size ?? 0) > 0 && (exact || current !== undefined);
  const needsRetirementDecision = hasForeignClaims || (exact && current === undefined);
  if (!needsRetirementDecision)
    return { storage, recordOnly: [], preserve: [], canClean: true, hasForeignClaims, ...withoutForget };

  const recorded = foreign?.recorded;
  if (context?.forgetForeign !== true && !holdsOwn) {
    const command = forgetOwnedCommand({
      providerId,
      root,
      owner: context?.owner,
      rootExists: context?.rootExists,
    });
    const forget =
      current === undefined
        ? "Keep Lando's records until the current engine can be verified."
        : `To forget Lando's records without removing anything from the original engine: ${command}.`;
    const diagnosis =
      recorded === undefined
        ? {
            message: "The connected Podman storage could not be verified against Lando's records.",
            remediation: `${forget} Check the original store connection; reconnecting alone cannot verify an unbound record.`,
          }
        : foreignEngineDiagnosis({ providerId: String(providerId), recorded, current, forget });
    return yield* Effect.fail(
      new ProviderUnavailableError({
        providerId,
        operation: "resource-ownership",
        message: diagnosis.message,
        remediation: diagnosis.remediation,
        details: {
          reason: "foreign-engine",
          root: String(root),
          ...(recorded === undefined ? {} : { endpoint: recorded.endpoint, engine: recorded.fingerprint }),
          ...(current === undefined
            ? {}
            : { currentEndpoint: current.endpoint, currentEngine: current.fingerprint }),
        },
      }),
    );
  }
  // A connected sibling does not authorize orphan deletion for a foreign-only app.
  const recordOnly = holdsOwn
    ? appIds.filter((id) => foreign?.foreign.has(id) && !foreign.owned.has(id))
    : appIds;
  // A verified local container does not prove that a same-ID foreign container released its host files.
  const preserve = appIds.filter((id) => recordOnly.includes(id) || foreign?.foreignContainers.has(id));
  const disposition = { storage, recordOnly, preserve, canClean: holdsOwn, hasForeignClaims };
  if (context?.forgetForeign !== true) return { ...disposition, ...withoutForget };

  // Forget foreign groups before connected cleanup so it does not report them as untouched.
  const checkForget = Effect.gen(function* () {
    if (exact && (yield* readCurrentEngine(provider))?.fingerprint !== current?.fingerprint)
      return yield* unknownStorageRetirement(providerId);
  });
  const managed = context.managedOwner;
  const forget = checkForget.pipe(
    Effect.andThen(
      context?.owner?.kind !== "scratch" && preserve.length > 0
        ? retainForeignArtifacts(root, providerId, preserve).pipe(Effect.andThen(checkForget))
        : Effect.void,
    ),
    Effect.andThen(
      managed?.app.root === root && preserve.some((id) => id === managed.app.id)
        ? managed.retain
        : Effect.void,
    ),
    Effect.andThen(
      forgetOwnedRecords({ providerId, root, appIds, current, binding: exact ? "exact" : "legacy" }),
    ),
  );
  return { ...disposition, checkForget, forget };
});
