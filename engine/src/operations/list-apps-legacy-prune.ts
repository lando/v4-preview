import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { APPLIED_STATE_VERSION } from "@lando/container-runtime/applied-state";
import { mapFailures } from "@lando/sdk/command-result";
import { StateStoreError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, isScratchApp } from "@lando/sdk/schema";
import {
  FileSystem,
  type LandoPaths,
  type PruneAppliedPlanOutcome,
  type StateStoreShape,
} from "@lando/sdk/services";
import { Effect, Option, Predicate, Schema } from "effect";
import type { AppsListEntry } from "./list-apps-entries.ts";

const LEGACY_PROVIDER_DIRS = ["provider-lando", "provider-docker"] as const;

const LegacyAppliedPlan = Schema.Struct({
  version: Schema.Literal(1),
  providerId: Schema.optionalKey(Schema.String),
  plan: Schema.Struct({
    id: AppId,
    root: AbsolutePath,
    provider: Schema.optionalKey(Schema.String),
  }),
});

/**
 * Removes legacy v1 applied-plan files (`providers/provider-<id>/apps/*.json`) for one stale list
 * entry after the owning provider has checked or removed its modern applied-plan state.
 * A newer-format modern record with a matching legacy row leaves both intact as `kept` because
 * the newer record's unreadable root cannot prove they are the same candidate.
 */
export const pruneLegacyAppliedPlanState = Effect.fnUntraced(function* (
  paths: LandoPaths,
  stateStore: StateStoreShape,
  entry: AppsListEntry,
  modernOutcome: PruneAppliedPlanOutcome,
): Effect.fn.Return<PruneAppliedPlanOutcome, StateStoreError, FileSystem> {
  const { appId, providerId } = entry;
  if (!(LEGACY_PROVIDER_DIRS as readonly string[]).includes(`provider-${providerId}`)) {
    return modernOutcome;
  }
  const id = AppId.make(appId);
  const fs = yield* FileSystem;
  const directory = join(paths.roots.userDataRoot, `providers/provider-${providerId}/apps`);
  const names = yield* fs.readDir(directory).pipe(
    Effect.catchTag("FileNotFoundError", () => Effect.succeed([])),
    mapFailures(
      (cause) =>
        new StateStoreError({
          reason: "io",
          operation: "readDir",
          path: directory,
          cause,
          remediation: `Fix permissions on ${directory} so Lando can list legacy app state.`,
        }),
    ),
  );
  const matches = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const bucket = yield* stateStore.open({
      root: { path: AbsolutePath.make(directory) },
      key: name,
      schema: LegacyAppliedPlan,
      version: APPLIED_STATE_VERSION,
      codec: {
        encode: JSON.stringify,
        decode: (raw) =>
          Schema.decodeUnknownSync(Schema.fromJsonString(LegacyAppliedPlan))(new TextDecoder().decode(raw)),
      },
      lock: "advisory",
      onCorrupt: "fail",
    });
    const record = yield* bucket.get;
    if (record === null || record.plan.id !== id) continue;
    // Another checkout may hold the same app id at a different root; that record is not this
    // candidate and must not turn the prune into a conflict.
    if (record.plan.root !== entry.appRoot) continue;
    const conflicting =
      (record.providerId !== undefined && record.providerId.replace(/^provider-/u, "") !== providerId) ||
      (record.plan.provider !== undefined && record.plan.provider.replace(/^provider-/u, "") !== providerId);
    matches.push({ bucket, conflicting });
  }
  if (modernOutcome.status === "protected") {
    // The newer record's root is unreadable here, so a legacy row at this root may belong to another
    // checkout: keep every byte without claiming the protected record is this candidate.
    return matches.length === 0 ? modernOutcome : { status: "kept" };
  }
  const conflict = matches.find((match) => match.conflicting);
  if (conflict !== undefined) {
    return yield* Effect.fail(
      new StateStoreError({
        reason: "decode",
        operation: "prune",
        path: conflict.bucket.path,
        remediation: "Resolve the conflicting app root or provider in legacy inventory before pruning.",
      }),
    );
  }
  for (const { bucket } of matches) yield* bucket.remove;
  if (modernOutcome.status === "removed" || matches.length > 0) return { status: "removed" };
  return { status: "kept" };
});

const legacyServices = (services: unknown): string[] => {
  const names = Array.isArray(services)
    ? services.filter((value): value is string => typeof value === "string")
    : Predicate.isObject(services)
      ? Object.keys(services)
      : [];
  return [...new Set(names)].sort((left, right) => left.localeCompare(right));
};

const legacyEntryFromPayload = (parsed: unknown, fallbackProvider: string): AppsListEntry | undefined => {
  const decoded = Schema.decodeUnknownOption(LegacyAppliedPlan)(parsed);
  if (Option.isNone(decoded) || !Predicate.isObject(parsed) || !Predicate.isObject(parsed.plan)) {
    return undefined;
  }
  const { providerId: envelopeProvider, plan } = decoded.value;
  const rawPlan = parsed.plan;
  const rawProvider = plan.provider ?? envelopeProvider ?? fallbackProvider;
  const providerId = rawProvider.replace(/^provider-/u, "");
  const extensions = rawPlan.extensions;
  const scratch =
    Predicate.isObject(extensions) && !Array.isArray(extensions) && isScratchApp({ extensions });
  return {
    appId: String(plan.id),
    appName: typeof rawPlan.name === "string" ? rawPlan.name : String(plan.id),
    providerId,
    appRoot: plan.root,
    services: legacyServices(rawPlan.services),
    ...(scratch ? { scratch: true } : {}),
  };
};

/** Read frozen v1 legacy applied-plan files (`providers/provider-*\/apps/*.json`) for listing/pruning. */
export const readLegacyAppliedPlans = async (userDataRoot: string): Promise<AppsListEntry[]> => {
  const entries: AppsListEntry[] = [];
  for (const dir of LEGACY_PROVIDER_DIRS) {
    const fallbackProvider = dir.replace(/^provider-/u, "");
    const directory = join(userDataRoot, "providers", dir, "apps");
    let names: string[];
    try {
      names = await readdir(directory);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      try {
        const parsed: unknown = JSON.parse(await readFile(join(directory, name), "utf8"));
        const entry = legacyEntryFromPayload(parsed, fallbackProvider);
        if (entry !== undefined) entries.push(entry);
      } catch {
        // Ignore unreadable legacy files; prune handles explicit conflict/removal errors.
      }
    }
  }
  return entries;
};
