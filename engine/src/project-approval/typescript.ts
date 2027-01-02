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
import { Effect, Layer, Result } from "effect";
import type { ProjectPluginSelection } from "../plugins/project-plugins.ts";
import {
  type ApprovalGrant,
  type DecideProjectApproval,
  type RootPin,
  isMissingGrant,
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

/** What each layer needs an approval for. `prepare` makes the verified snapshots, once all are approved. */
const reviewProjectTypeScript = Effect.fnUntraced(function* (appRoot: string, files: readonly string[]) {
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
  return {
    canonicalRoot: reviews[0]?.canonicalRoot ?? appRoot,
    grants: reviews.map((review) => typeScriptGrant(appRoot, review.filePath, review)),
    prepare: Effect.forEach(
      reviews,
      ({ filePath, snapshot }) => snapshot.pipe(mapFailures(snapshotFailure(filePath))),
      { discard: true },
    ),
  };
});

/** Review the selected project layers before routing can load any of them. */
export const admitProjectTypeScript = (
  appRoot: string,
  files: readonly string[],
  decide?: DecideProjectApproval,
) => admitProjectCode({ appRoot, files }, decide);

/**
 * Ask once for all of the project's own code that Lando itself runs: its TypeScript layers and its
 * plugins. Returns true when that approved plugins, so a selection made before is out of date.
 */
export const admitProjectCode = Effect.fnUntraced(function* <R = never>(
  input: {
    readonly appRoot: string;
    readonly files: readonly string[];
    readonly plugins?: Effect.Effect<ProjectPluginSelection | undefined, never, R>;
    /** Go on without the plugins while only they wait. A question still names everything. */
    readonly pluginsMayWait?: boolean;
  },
  decide?: DecideProjectApproval,
) {
  const stateStore = yield* StateStore;
  const layers = yield* reviewProjectTypeScript(input.appRoot, input.files);
  const { canonicalRoot } = layers;
  if (input.pluginsMayWait === true) {
    const alone = yield* Effect.result(
      requireProjectApprovals(stateStore, { canonicalRoot, grants: layers.grants }, "check"),
    );
    if (Result.isSuccess(alone)) {
      yield* layers.prepare;
      return false;
    }
    if (!isMissingGrant(alone.failure)) return yield* alone.failure;
  }
  const plugins = input.plugins === undefined ? undefined : yield* input.plugins;
  const [refusal] = plugins?.refused ?? [];
  if (refusal !== undefined) return yield* refusal.error;
  const waiting = plugins?.waiting ?? [];
  yield* requireProjectApprovals(
    stateStore,
    { canonicalRoot, grants: [...layers.grants, ...waiting.map(({ grant }) => grant)] },
    decide,
  );
  yield* layers.prepare;
  return waiting.length > 0;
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
