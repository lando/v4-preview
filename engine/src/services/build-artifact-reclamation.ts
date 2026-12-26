import { isBuildBaseRef } from "@lando/container-runtime/image-build";
import { normalizeImageRef } from "@lando/container-runtime/image-list";
import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import { failureOutcomeFromCause, normalizeDefect, taggedErrorJson } from "@lando/sdk/command-result";
import { type BuiltImageCleanup, ProviderId } from "@lando/sdk/schema";
import { PathsService, RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { type Cause, Effect } from "effect";
import { withBuiltArtifactsLock } from "./build-artifact-lock.ts";
import { BUILT_ARTIFACT_STORE_LABEL, artifactBuildStoreKey } from "./build-artifact-name.ts";
import { builtArtifactImageProtections, openArtifactBuildResults } from "./build-artifact-results.ts";
import { publishCommandWarnings } from "./command-warnings.ts";

/** The primary failure's own message: the reason, not a dump of the whole cause. */
const cleanupFailureMessage = (
  redact: (text: string) => string,
  prefix: string,
  cause: Cause.Cause<unknown>,
) => {
  const outcome = failureOutcomeFromCause(cause, normalizeDefect);
  return redact(`${prefix}: ${taggedErrorJson(outcome.error).message}`);
};

export const sweepBuiltArtifacts = Effect.fn("BuiltArtifacts.sweep")(function* (
  providerIds: Iterable<string>,
  redactText?: (text: string) => string,
) {
  const result: { removed: number; inUse: Array<BuiltImageCleanup["inUse"][number]> } = {
    removed: 0,
    inUse: [],
  };
  const redact =
    redactText ??
    (yield* Effect.gen(function* () {
      const redactionService = yield* Effect.serviceOption(RedactionService);
      const redactor =
        redactionService._tag === "Some"
          ? yield* redactionService.value.forProfile("secrets")
          : createStandaloneRedactor("secrets");
      return (text: string) => redactor.redactString(text);
    }));
  yield* withBuiltArtifactsLock(
    Effect.gen(function* () {
      const paths = yield* PathsService;
      const storeKey = yield* artifactBuildStoreKey(paths.roots.userCacheRoot);
      const bucket = yield* openArtifactBuildResults(yield* StateStore);
      const { claims, named, namedIds } = builtArtifactImageProtections(yield* bucket.get);
      const bareId = (ref: string) => ref.replace(/^sha256:/u, "");
      const registry = yield* RuntimeProviderRegistry;
      const counted = new Set<string>();
      yield* Effect.forEach(
        new Set(providerIds),
        (id) =>
          Effect.gen(function* () {
            const providerId = ProviderId.make(id);
            const provider = yield* registry.select(providerId);
            const attemptedRefs = new Map<string, Set<string>>();
            let madeProgress: boolean;
            do {
              madeProgress = false;
              // The provider hides untagged parents until their children are gone. Re-list instead
              // of letting native pruning remove parents outside the build store.
              const images = yield* provider.listArtifacts({
                labels: { [BUILT_ARTIFACT_STORE_LABEL]: storeKey },
              });
              for (const image of images) {
                const key = bareId(image.id);
                const refs = image.refs.map(normalizeImageRef);
                // The name a build gave its base for a while. A record can name the base by ID, but never by
                // this name. Removing the name keeps a pulled base and deletes one Lando built; the listing
                // does not say which it was, so neither is counted.
                const temporary = refs.length > 0 && refs.every(isBuildBaseRef);
                if (
                  (namedIds.has(key) && !temporary) ||
                  refs.some((ref) => named.has(ref) || !ref.startsWith(`lando-build-${storeKey}-`))
                )
                  continue;
                // A build in flight may start from an untagged base or from the name it gave one.
                if (claims.length > 0 && refs.every(isBuildBaseRef)) continue;
                const attempted = attemptedRefs.get(key) ?? new Set<string>();
                const targets = (refs.length === 0 ? [image.id] : refs).filter((ref) => !attempted.has(ref));
                if (targets.length === 0) continue;
                attemptedRefs.set(key, attempted);
                let removed = false;
                let inUse = false;
                for (const ref of targets) {
                  attempted.add(ref);
                  const removal = yield* provider.removeArtifact({
                    providerId,
                    ref,
                    pruneParents: false,
                  });
                  switch (removal.kind) {
                    case "removed":
                      removed = true;
                      break;
                    case "absent":
                      break;
                    case "in-use":
                      inUse = true;
                      result.inUse.push({
                        ref: redact(ref),
                        containers: removal.containers.map(redact),
                        reason: redact(removal.reason),
                      });
                      break;
                    default:
                      return removal satisfies never;
                  }
                }
                if (!inUse) {
                  madeProgress = true;
                  if (removed && !temporary && !counted.has(image.id)) {
                    counted.add(image.id);
                    result.removed += 1;
                  }
                }
              }
            } while (madeProgress);
          }).pipe(
            Effect.catchCause((cause) =>
              publishCommandWarnings([
                {
                  code: "LANDO_BUILT_IMAGE_CLEANUP_FAILED",
                  message: cleanupFailureMessage(
                    redact,
                    `Built image cleanup failed on provider ${id}`,
                    cause,
                  ),
                  remediation:
                    "Restore access to the provider; the next build on that provider removes unused images.",
                  context: { provider: id, phase: "image" },
                },
              ]),
            ),
          ),
        { concurrency: 1, discard: true },
      );
    }),
  ).pipe(
    Effect.catchCause((cause) =>
      publishCommandWarnings([
        {
          code: "LANDO_BUILT_IMAGE_CLEANUP_FAILED",
          message: cleanupFailureMessage(
            redact,
            "Built image cleanup could not read or lock the artifact index",
            cause,
          ),
          remediation: "Restore access to the build cache and operation lock directory.",
          // The index phase and the image phase on one provider are different failures.
          context: { phase: "index" },
        },
      ]),
    ),
  );
  return result;
});
