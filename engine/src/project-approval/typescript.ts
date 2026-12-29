import { relative } from "node:path";
import { typeScriptApproval, writeApproval } from "@lando/landofile/approval-text";
import type { AuthorClosureError } from "@lando/landofile/author-dependency-closure";
import { readFileContent } from "@lando/landofile/source";
import {
  AuthorizeProjectTypeScript,
  prepareTypeScriptApprovalContent,
} from "@lando/landofile/typescript-approval-content";
import { mapFailures } from "@lando/sdk/command-result";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { ProcessRunner, StateStore } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import {
  type ApprovalGrant,
  type DecideProjectApproval,
  type RootPin,
  missingProjectApproval,
  requireProjectApprovals,
  verifyNativeProjectRootPin,
} from "./authorize.ts";
import { makeHostApprovalStore } from "./store.ts";

const LITERAL_IMPORTS = "Use literal imports that can be resolved from the project.";

const unverified = (appRoot: string, filePath: string, message: string, remediation: string) =>
  new HostApprovalRequiredError({
    appRoot,
    items: [writeApproval(typeScriptApproval(filePath))],
    message,
    remediation,
  });

/** Why the selected Landofile could not be verified, in the closure reader's own words when it has some. */
const loadFailure =
  (appRoot: string, filePath: string) => (error: AuthorClosureError | HostApprovalRequiredError) =>
    error._tag === "HostApprovalRequiredError"
      ? error
      : ["sandbox", "missing", "parse"].includes(error.reason)
        ? unverified(appRoot, filePath, error.message, error.remediation)
        : unverified(
            appRoot,
            filePath,
            "Lando could not verify the reviewed TypeScript configuration.",
            "Check that the selected Landofile, its dependencies, and the approval store are readable. Review and approve the current configuration before retrying.",
          );

const typeScriptGrant = (
  appRoot: string,
  filePath: string,
  review: Effect.Success<ReturnType<typeof prepareTypeScriptApprovalContent>>,
): ApprovalGrant => ({
  scope: `typescript:${relative(appRoot, filePath)}`,
  digests: [review.digest],
  items: [typeScriptApproval(filePath)],
  verifyUnchanged: review.verifyUnchanged.pipe(mapFailures(loadFailure(appRoot, filePath))),
});

/** Supply the source loader with an invocation's approval decision policy. */
export const projectTypeScriptApprovalLayer = (decide?: DecideProjectApproval) =>
  Layer.effect(
    AuthorizeProjectTypeScript,
    Effect.gen(function* () {
      const stateStore = yield* StateStore;
      const runner = yield* ProcessRunner;
      return Effect.fnUntraced(
        function* (appRoot, source) {
          const review = yield* prepareTypeScriptApprovalContent(appRoot, [source], runner);
          const { canonicalRoot, digest } = review;
          if (source.expectedApprovalDigest !== undefined && digest !== source.expectedApprovalDigest)
            return yield* missingProjectApproval(appRoot, [
              writeApproval(typeScriptApproval(source.filePath)),
            ]);
          const grants = [typeScriptGrant(appRoot, source.filePath, review)];
          yield* requireProjectApprovals(stateStore, { canonicalRoot, grants }, decide);
          return yield* review.snapshot;
        },
        (load, appRoot, source) => load.pipe(mapFailures(loadFailure(appRoot, source.filePath))),
      );
    }),
  );

/** Review the selected project layers before routing can load any of them. */
export const admitProjectTypeScript = Effect.fnUntraced(function* (
  appRoot: string,
  files: readonly string[],
  decide?: DecideProjectApproval,
) {
  const runner = yield* ProcessRunner;
  const snapshotFailure =
    (filePath: string) =>
    (error: { readonly remediation?: string }): HostApprovalRequiredError =>
      unverified(
        appRoot,
        filePath,
        "Lando could not prepare a verified TypeScript snapshot.",
        error.remediation ?? LITERAL_IMPORTS,
      );
  const reviews = yield* Effect.forEach(files, (filePath) =>
    Effect.gen(function* () {
      const { digest } = yield* readFileContent(filePath);
      const review = yield* prepareTypeScriptApprovalContent(appRoot, [{ filePath, digest }], runner);
      return { ...review, filePath };
    }).pipe(mapFailures(snapshotFailure(filePath))),
  );
  const [first] = reviews;
  if (first === undefined) return;
  yield* requireProjectApprovals(
    yield* StateStore,
    {
      canonicalRoot: first.canonicalRoot,
      grants: reviews.map((review) => typeScriptGrant(appRoot, review.filePath, review)),
    },
    decide,
  );
  for (const { filePath, snapshot } of reviews) yield* snapshot.pipe(mapFailures(snapshotFailure(filePath)));
});

/** Revoke every project scope without loading any source layer. */
export const revokeProjectHostApproval = Effect.fnUntraced(function* (canonicalRoot: string, pin: RootPin) {
  const store = yield* makeHostApprovalStore(yield* StateStore);
  yield* store.revoke(
    canonicalRoot,
    Effect.tryPromise({
      try: async () => {
        if ((await verifyNativeProjectRootPin(pin, canonicalRoot)).root !== canonicalRoot)
          throw new Error("Project root changed");
      },
      catch: () =>
        missingProjectApproval(canonicalRoot, [{ kind: "project-root", file: canonicalRoot, path: [] }]),
    }),
  );
});
