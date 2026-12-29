import { buildStepsFor } from "@lando/container-runtime/artifact-input";
import { mapFailures } from "@lando/sdk/command-result";
import { ArtifactBuildError } from "@lando/sdk/errors";
import type { ServicePlan } from "@lando/sdk/schema";
import {
  type ArtifactBuildContextFile,
  type ArtifactBuildContextTree,
  ServiceBuildAcquisition,
} from "@lando/sdk/services";
import type { SourceStore } from "@lando/source-acquisition";
import { Context, Effect, type Option, Predicate, Schema } from "effect";

export class BuildSourceStore extends Context.Service<BuildSourceStore, Pick<SourceStore, "session">>()(
  "@lando/engine/BuildSourceStore",
) {}

export interface BuildInputs {
  readonly trees: ReadonlyArray<ArtifactBuildContextTree>;
  readonly files: ReadonlyArray<ArtifactBuildContextFile>;
}

const acquisitionLabel = (acquisition: ServiceBuildAcquisition): string => {
  switch (acquisition.kind) {
    case "npm":
      return `${acquisition.name}@${acquisition.version}`;
    case "file":
      return acquisition.contextName;
    case "git":
      return `the git source for ${acquisition.destination}`;
    default: {
      const exhaustive: never = acquisition;
      return exhaustive;
    }
  }
};

export const acquireBuildInputs = Effect.fn("BuildOrchestrator.acquireBuildInputs")(function* (
  service: ServicePlan,
  store: Option.Option<Context.Service.Shape<typeof BuildSourceStore>>,
  context: { readonly providerId: string; readonly redact: (text: string) => string },
) {
  const error = (message: string, remediation: string) =>
    new ArtifactBuildError({
      providerId: context.providerId,
      service: service.name,
      operation: "buildArtifact",
      message: context.redact(message),
      remediation: context.redact(remediation),
    });
  const trees: ArtifactBuildContextTree[] = [];
  const files: ArtifactBuildContextFile[] = [];
  const descriptors = buildStepsFor(service).flatMap((step) =>
    Predicate.isObject(step) && step.phase === "build" && step.acquisitions !== undefined
      ? [step.acquisitions]
      : [],
  );
  const acquisitions = (yield* Effect.forEach(descriptors, (descriptor) =>
    Schema.decodeUnknownEffect(Schema.Array(ServiceBuildAcquisition))(descriptor),
  ).pipe(
    mapFailures(() =>
      error("Invalid artifact source acquisition plan.", "Check the service plugin's build inputs."),
    ),
  )).flat();
  const first = acquisitions[0];
  if (first === undefined) return { trees, files } satisfies BuildInputs;
  if (store._tag === "None") {
    return yield* error(
      "Host build source acquisition is unavailable.",
      "Supply the build source store in the runtime bootstrap.",
    );
  }
  const session = yield* store.value.session.pipe(
    mapFailures((failure) =>
      error(
        `Unable to open build source cache for ${acquisitionLabel(first)}: ${failure.message}`,
        failure.remediation,
      ),
    ),
  );
  for (const acquisition of acquisitions) {
    switch (acquisition.kind) {
      case "npm": {
        const { name, version, integrity, contextName, destination } = acquisition;
        const snapshot = yield* session
          .acquireExactNpm({ name, version, ...(integrity === undefined ? {} : { integrity }) })
          .pipe(
            mapFailures((failure) =>
              error(
                `Unable to acquire ${name}@${version} for the build: ${failure.message}`,
                failure.phase !== undefined || failure.kind === "offline-miss"
                  ? "Check registry access, proxy, and CA settings. This exact package needs host network access once if it is not cached."
                  : failure.remediation,
              ),
            ),
          );
        trees.push({ contextName, destination, root: snapshot.root, digest: snapshot.treeDigest });
        break;
      }
      case "file": {
        const { url, sha256, contextName, path } = acquisition;
        const snapshot = yield* session
          .acquireFile({ url, sha256 })
          .pipe(
            mapFailures((failure) =>
              error(
                `Unable to acquire ${contextName} for the build: ${failure.message}`,
                failure.kind === "checksum-mismatch"
                  ? "The download did not match Lando's pinned SHA-256 and was discarded. Retry to refetch it; if it keeps failing, the upstream file changed or a proxy altered it."
                  : failure.kind === "fetch-failed" || failure.kind === "offline-miss"
                    ? "Check network, proxy, and CA settings; this pinned file needs host network access once if it is not cached."
                    : failure.remediation,
              ),
            ),
          );
        files.push({ contextName, path, source: snapshot.path, sha256 });
        break;
      }
      case "git": {
        const { url, ref, contextName, destination } = acquisition;
        const snapshot = yield* session
          .acquireGit({ url, ...(ref === undefined ? {} : { ref }) })
          .pipe(
            mapFailures((failure) =>
              error(
                `Unable to fetch the git source for ${destination}: ${failure.message}`,
                failure.kind === "fetch-failed" || failure.kind === "auth"
                  ? "Lando fetches this repository on your host with your own git and SSH setup, without prompting. Check that git ls-remote with the same URL works in your terminal: load your key into your SSH agent and accept the host key first."
                  : failure.remediation,
              ),
            ),
          );
        trees.push({ contextName, destination, root: snapshot.root, digest: snapshot.treeDigest });
        break;
      }
      default: {
        const exhaustive: never = acquisition;
        return exhaustive;
      }
    }
  }
  return { trees, files } satisfies BuildInputs;
});
