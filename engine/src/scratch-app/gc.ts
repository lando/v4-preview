import { readdir } from "node:fs/promises";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { ScratchAppError, isErrnoCode } from "@lando/sdk/errors";
import { type AbsolutePath, type AppPlan, isLandoScratchSlug } from "@lando/sdk/schema";
import { PathsService, RuntimeProviderRegistry, type ScratchAppPaths, StateStore } from "@lando/sdk/services";
import { Effect } from "effect";
import { isAdmissionError } from "../execution/admission.ts";
import { settleOrdinaryFailure } from "../lifecycle/failure-compensation.ts";
import { canonicalMissingAppRoot } from "../operations/app-mutation-lock.ts";
import { withBuiltImageCleanupBatch } from "../services/build-image-cleanup.ts";
import { makeScratchBuildTranscriptDir } from "../services/build-transcript.ts";
import type { makeScratchReaper } from "./destroy.ts";
import { scratchGcCandidates } from "./gc-candidates.ts";
import { scratchIdForInstanceRoot } from "./identity.ts";
import type { makeScratchLifecycleLock } from "./lifecycle-lock.ts";
import { ScratchRegistry } from "./registry.ts";
import { ScratchResourceScanner, type SkippedScratchResource } from "./scanner.ts";

const directoryScratchIds = (base: string, accept: (id: string) => boolean) =>
  Effect.tryPromise({
    try: async () =>
      (await readdir(base, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && accept(entry.name))
        .map((entry) => entry.name),
    catch: (cause) =>
      new ScratchAppError({
        operation: "gc",
        message: `Unable to inspect scratch app directories under ${base}.`,
        cause,
        remediation: "Fix permissions under the scratch directory, then retry `lando apps:scratch:gc`.",
      }),
  }).pipe(
    Effect.catchIf(
      (error) => isErrnoCode(error.cause, "ENOENT"),
      () => Effect.succeed([]),
    ),
  );

export const makeScratchGc = Effect.fnUntraced(function* (services: {
  readonly paths: (id: string) => Effect.Effect<ScratchAppPaths, ScratchAppError>;
  readonly readCachedPlan: (path: AbsolutePath) => Effect.Effect<AppPlan | undefined>;
  readonly reap: Effect.Success<typeof makeScratchReaper>;
  readonly withLock: Effect.Success<typeof makeScratchLifecycleLock>;
  readonly isUnsafeId: (id: string) => boolean;
}) {
  const configuredPaths = yield* PathsService;
  const stateStore = yield* StateStore;
  const providers = yield* RuntimeProviderRegistry;
  const registry = yield* ScratchRegistry;
  const scanner = yield* ScratchResourceScanner;
  // Inventories record their canonical owner root; one under another root (a scratch recorded
  // under its source app before scratches had their own root) names no scratch and is skipped.
  const ownershipScratchIds = Effect.gen(function* () {
    const scratchDir = yield* canonicalMissingAppRoot(configuredPaths.scratchDir);
    const ids: string[] = [];
    for (const provider of yield* providers.list)
      for (const ownership of yield* providers.listResourceOwnership?.(provider) ?? Effect.succeed([])) {
        const id = scratchIdForInstanceRoot(scratchDir, ownership.appRoot);
        if (id !== undefined) ids.push(id);
      }
    return ids;
  }).pipe(
    mapFailures(
      (cause) =>
        new ScratchAppError({
          operation: "gc",
          message: "Unable to read provider resource-ownership inventories.",
          cause,
          remediation:
            causeRemediation(cause) ??
            "Repair the provider's ownership records, then retry `lando apps:scratch:gc`.",
        }),
    ),
  );
  const candidatesNow = Effect.gen(function* () {
    return scratchGcCandidates(
      yield* registry.list(),
      // A non-canonical instance directory is reported as an error on prune; build output Lando never
      // wrote under a non-canonical id is not a candidate at all.
      yield* directoryScratchIds(configuredPaths.scratchDir, (id) => !services.isUnsafeId(id)),
      [
        ...(yield* scanner.listScratchIds),
        ...(yield* directoryScratchIds(
          makeScratchBuildTranscriptDir(configuredPaths.roots.userDataRoot),
          isLandoScratchSlug,
        )),
        ...(yield* ownershipScratchIds),
      ],
    );
  });
  return Effect.fn("ScratchAppService.gc")(function* (options?: { readonly prune?: boolean }) {
    const { inspected, candidates } = yield* candidatesNow;
    if (options?.prune !== true) return { inspected, candidates, reaped: [], errors: [] };
    const reaped: string[] = [];
    const errors: string[] = [];
    const skipped: SkippedScratchResource[] = [];
    // One built-image sweep after every reap, not one per scratch id.
    yield* withBuiltImageCleanupBatch(
      Effect.gen(function* () {
        for (const id of candidates) {
          if (!isLandoScratchSlug(id)) {
            errors.push(`${id}: unsafe scratch id`);
            continue;
          }
          const { instanceRoot, planCache } = yield* services.paths(id);
          const result = yield* services
            .withLock(
              { id, instanceRoot },
              Effect.gen(function* () {
                if (!(yield* candidatesNow).candidates.includes(id))
                  return { finalized: false, skipped: [] as ReadonlyArray<SkippedScratchResource> };
                // Desired cache may miss after a frame bump; reap recovers the applied plan first.
                const plan = yield* services.readCachedPlan(planCache);
                return yield* services.reap({
                  id,
                  instanceRoot,
                  reason: "gc",
                  ...(plan === undefined ? {} : { plan }),
                });
              }),
            )
            .pipe(settleOrdinaryFailure);
          if (result._tag === "Success") {
            if (result.success.finalized) reaped.push(id);
            else skipped.push(...result.success.skipped);
          } else if (isAdmissionError(result.failure)) return yield* result.failure;
          else errors.push(`${id}: ${result.failure.message}`);
        }
      }),
    ).pipe(
      Effect.provideService(PathsService, configuredPaths),
      Effect.provideService(StateStore, stateStore),
      Effect.provideService(RuntimeProviderRegistry, providers),
    );
    return {
      inspected,
      candidates,
      reaped,
      errors,
      ...(skipped.length === 0 ? {} : { skipped }),
    };
  });
});
