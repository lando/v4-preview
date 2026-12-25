import { engineIdentityId, foreignEngineDiagnosis } from "@lando/container-runtime/engine-identity";
import { destroyCommand } from "@lando/sdk/engine-placement";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type AbsolutePath,
  type AppId,
  type AppRef,
  type EngineIdentity,
  type LandoCommandWarning,
  type OwnedResourcesCleanupResult,
  type ProviderId,
  type ResourceOwnership,
  type VolumeRemovalCounts,
  addVolumeRemovalCounts,
  noVolumesRemoved,
  volumesRemovedAny,
} from "@lando/sdk/schema";
import { type OwnedResourcesCleanupOptions, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { runAllAndMergeFailures } from "../lifecycle/failure-compensation.ts";
import { EngineRecords, type ForgottenEngineRecords } from "../providers/engine-records.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";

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
  readonly owner?: Pick<AppRef, "kind" | "id">;
  /** Whether the app folder exists: `--root` is only for a folder that is gone. */
  readonly rootExists?: boolean;
}

const existsCommand = (
  root: AbsolutePath,
  providerId: ProviderId,
  folderExists: boolean | undefined,
): string => {
  const fromFolder = `From ${root}, run \`lando destroy --provider=${providerId} --keep-data --yes\``;
  const fromRoot = `run \`lando destroy --root ${root} --provider=${providerId} --keep-data --yes\``;
  if (folderExists === true) return fromFolder;
  if (folderExists === false) return `If that folder is gone, ${fromRoot}`;
  return `${fromFolder}, or ${fromRoot} if that folder is gone`;
};

/**
 * The command that reaches this owner's records. A global or scratch owner has exactly one, and a
 * user root depends on whether its folder still exists, because `--root` refuses when it does.
 */
const forgetOwnedCommand = (input: {
  readonly providerId: ProviderId;
  readonly root: AbsolutePath;
  readonly owner: Pick<AppRef, "kind" | "id"> | undefined;
  readonly rootExists: boolean | undefined;
}): string =>
  input.owner === undefined || input.owner.kind === "user"
    ? existsCommand(input.root, input.providerId, input.rootExists)
    : `Run \`${destroyCommand(input.owner, input.providerId)}\``;

const foreignPlacement = Effect.fnUntraced(function* (input: {
  readonly providerId: ProviderId;
  readonly root: AbsolutePath;
  readonly appIds: ReadonlyArray<AppId>;
  readonly current: EngineIdentity | undefined;
}) {
  const { current } = input;
  const service = yield* Effect.serviceOption(EngineRecords);
  if (current === undefined || Option.isNone(service)) return undefined;
  const records = service.value;
  const groups = yield* records.groups(input.providerId, input.root);
  if (groups === undefined) return undefined;
  const selected = new Set(input.appIds);
  let recorded: EngineIdentity | undefined;
  let holdsOwn = false;
  for (const { engine, resources } of groups) {
    if (!resources.some((resource) => selected.has(resource.appId))) continue;
    if (engine === undefined || engine.fingerprint === current.fingerprint) {
      holdsOwn = true;
      continue;
    }
    recorded ??= engine;
  }
  return recorded === undefined ? undefined : { recorded, current, records, holdsOwn };
});

const forgottenWarning = (input: {
  readonly providerId: ProviderId;
  readonly root: AbsolutePath;
  readonly entry: ForgottenEngineRecords;
}): LandoCommandWarning => ({
  code: "LANDO_ENGINE_RECORDS_FORGOTTEN",
  message: `Forgot Lando's records for ${input.root} on ${input.providerId} engine ${engineIdentityId(input.entry.engine)} at ${input.entry.engine.endpoint}.`,
  remediation:
    input.entry.resources.length === 0
      ? "Lando removed nothing from that engine."
      : `Lando removed nothing from that engine. These resources may remain there: ${input.entry.resources.join(", ")}.`,
  context: {
    providerId: String(input.providerId),
    root: String(input.root),
    engine: input.entry.engine.fingerprint,
    endpoint: input.entry.engine.endpoint,
    resources: input.entry.resources.join(","),
  },
});

export const prepareOwnedResourceCleanup = Effect.fnUntraced(function* (
  root: AbsolutePath,
  options: OwnedResourcesCleanupOptions,
) {
  const registry = yield* RuntimeProviderRegistry;
  const evidence = yield* registry.resolveTeardownEvidence(root);
  const ownership = evidence.kind !== "absent" ? (evidence.ownership ?? []) : [];
  return yield* prepareOwnedResourceCleanupFrom(ownership, root, options);
});

export const prepareOwnedResourceCleanupFrom = Effect.fnUntraced(function* (
  ownership: ReadonlyArray<ResourceOwnership>,
  root: AbsolutePath,
  options: OwnedResourcesCleanupOptions,
  context?: OwnedCleanupContext,
) {
  const registry = yield* RuntimeProviderRegistry;
  const providers = yield* Effect.forEach(ownership, (hints) =>
    Effect.gen(function* () {
      const provider = yield* registry.select(hints.providerId);
      const foreign = yield* foreignPlacement({
        providerId: hints.providerId,
        root,
        appIds: hints.appIds,
        current: provider.engineIdentity,
      });
      if (foreign !== undefined) {
        const { recorded, current, records, holdsOwn } = foreign;
        if (context?.forgetForeign !== true && !holdsOwn) {
          const diagnosis = foreignEngineDiagnosis({
            providerId: String(hints.providerId),
            recorded,
            current,
            forget: `${forgetOwnedCommand({
              providerId: hints.providerId,
              root,
              owner: context?.owner,
              rootExists: context?.rootExists,
            })} to forget Lando's records without removing anything from that engine.`,
          });
          return yield* Effect.fail(
            new ProviderUnavailableError({
              providerId: hints.providerId,
              operation: "resource-ownership",
              message: diagnosis.message,
              remediation: diagnosis.remediation,
              details: {
                reason: "foreign-engine",
                root: String(root),
                endpoint: recorded.endpoint,
                engine: recorded.fingerprint,
                currentEndpoint: current.endpoint,
                currentEngine: current.fingerprint,
              },
            }),
          );
        }
        // An explicit teardown forgets every other engine's group for this owner before the
        // connected engine's cleanup, so its report never claims those records are untouched.
        if (context?.forgetForeign === true) {
          const forgotten = yield* records.forget({
            providerId: hints.providerId,
            root,
            appIds: hints.appIds,
          });
          if (forgotten.length > 0)
            yield* publishCommandWarnings(
              forgotten.map((entry) => forgottenWarning({ providerId: hints.providerId, root, entry })),
            );
        }
        if (!holdsOwn) return undefined;
      }
      const cleanup = provider.cleanupOwnedResources;
      if (cleanup === undefined || !(yield* provider.isAvailable))
        return yield* Effect.fail(
          new ProviderUnavailableError({
            providerId: hints.providerId,
            operation: "cleanupOwnedResources",
            message: "The ownership inventory provider is unavailable or cannot clean up resources.",
            remediation: "Restore the owning provider, then run the same command again.",
          }),
        );
      if ((yield* provider.getStatus).state === "idle")
        return yield* Effect.fail(
          new ProviderUnavailableError({
            providerId: hints.providerId,
            operation: "cleanupOwnedResources",
            message: "The owning runtime is still idle; stored resources could not be inspected or removed.",
            remediation:
              "Inspect the runtime readiness failure with `lando doctor`, then run the same command again.",
          }),
        );
      return (cleanupRoot: AbsolutePath, cleanupOptions: OwnedResourcesCleanupOptions) =>
        cleanup(cleanupRoot, { ...cleanupOptions, appIds: hints.appIds });
    }),
  );
  const cleanups = providers.filter((cleanup) => cleanup !== undefined);
  return Effect.gen(function* () {
    const result: {
      servicesRemoved: Array<OwnedResourcesCleanupResult["servicesRemoved"][number]>;
      networksRemoved: number;
      volumesRemoved: VolumeRemovalCounts;
      skipped: Array<NonNullable<OwnedResourcesCleanupResult["skipped"]>[number]>;
    } = {
      servicesRemoved: [],
      networksRemoved: 0,
      volumesRemoved: { ...noVolumesRemoved },
      skipped: [],
    };
    yield* runAllAndMergeFailures(
      cleanups.map((cleanup) =>
        cleanup(root, options).pipe(
          Effect.flatMap((removed) =>
            Effect.sync(() => {
              result.servicesRemoved.push(...removed.servicesRemoved);
              result.networksRemoved += removed.networksRemoved;
              result.volumesRemoved = addVolumeRemovalCounts(result.volumesRemoved, removed.volumesRemoved);
              result.skipped.push(...(removed.skipped ?? []));
            }),
          ),
        ),
      ),
    );
    const { skipped, ...removed } = result;
    return { ...removed, ...(skipped.length === 0 ? {} : { skipped }) };
  });
});

export const ownedCleanupChanged = (result: OwnedResourcesCleanupResult): boolean =>
  result.servicesRemoved.length > 0 || result.networksRemoved > 0 || volumesRemovedAny(result.volumesRemoved);
