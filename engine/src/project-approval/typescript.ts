import { relative } from "node:path";
import { typeScriptApproval, writeApproval, writeApprovals } from "@lando/landofile/approval-text";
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
  type DecideProjectApproval,
  type RootPin,
  missingProjectApproval,
  requireProjectApproval,
  verifyNativeProjectRootPin,
  withProjectApprovalTransaction,
} from "./authorize.ts";
import { makeHostApprovalStore } from "./store.ts";

/** Supply the source loader with an invocation's approval decision policy. */
export const projectTypeScriptApprovalLayer = (decide?: DecideProjectApproval) =>
  Layer.effect(
    AuthorizeProjectTypeScript,
    Effect.gen(function* () {
      const stateStore = yield* StateStore;
      const runner = yield* ProcessRunner;
      return (appRoot, source) =>
        withProjectApprovalTransaction(
          Effect.gen(function* () {
            const items = [typeScriptApproval(source.filePath)] as const;
            const review = yield* prepareTypeScriptApprovalContent(appRoot, [source], runner);
            if (
              source.expectedApprovalDigest !== undefined &&
              review.digest !== source.expectedApprovalDigest
            )
              return yield* missingProjectApproval(appRoot, writeApprovals(items));
            const store = yield* makeHostApprovalStore(stateStore);
            yield* requireProjectApproval(
              store,
              {
                ...review,
                scope: `typescript:${relative(appRoot, source.filePath)}`,
                items,
              },
              decide,
            );
            return yield* review.snapshot;
          }),
        ).pipe(
          Effect.provideService(StateStore, stateStore),
          mapFailures((error) => {
            if (error._tag === "HostApprovalRequiredError") return error;
            const diagnostic =
              error._tag === "AuthorClosureError" &&
              (error.reason === "sandbox" || error.reason === "missing" || error.reason === "parse")
                ? error
                : undefined;
            return new HostApprovalRequiredError({
              appRoot,
              items: [writeApproval(typeScriptApproval(source.filePath))],
              message: diagnostic?.message ?? "Lando could not verify the reviewed TypeScript configuration.",
              remediation:
                diagnostic?.remediation ??
                "Check that the selected Landofile, its dependencies, and the approval store are readable. Review and approve the current configuration before retrying.",
            });
          }),
        );
    }),
  );

/** Review the selected project layers before routing can load any of them. */
export const admitProjectTypeScript = Effect.fnUntraced(function* (
  appRoot: string,
  files: readonly string[],
  decide?: DecideProjectApproval,
) {
  const [first, ...rest] = files;
  if (first === undefined) return;
  const runner = yield* ProcessRunner;
  const store = yield* makeHostApprovalStore(yield* StateStore);
  const locations = [typeScriptApproval(first), ...rest.map(typeScriptApproval)] as const;
  const reviews = yield* Effect.forEach(files, (filePath) =>
    readFileContent(filePath).pipe(
      Effect.flatMap(({ digest }) =>
        prepareTypeScriptApprovalContent(appRoot, [{ filePath, digest }], runner).pipe(
          mapFailures(
            (error) =>
              new HostApprovalRequiredError({
                appRoot,
                items: [writeApproval(typeScriptApproval(filePath))],
                message: "Lando could not prepare a verified TypeScript snapshot.",
                remediation:
                  error.remediation ?? "Use literal imports that can be resolved from the project.",
              }),
          ),
        ),
      ),
      Effect.map((review) => ({
        ...review,
        scope: `typescript:${relative(appRoot, filePath)}`,
        items: locations,
      })),
    ),
  );
  let decision: boolean | undefined;
  const once: DecideProjectApproval | undefined =
    decide === undefined
      ? undefined
      : (request) =>
          Effect.gen(function* () {
            decision ??= yield* decide(request);
            return decision;
          });
  for (const review of reviews) {
    yield* requireProjectApproval(store, review, once);
    yield* review.snapshot.pipe(
      mapFailures(
        (error) =>
          new HostApprovalRequiredError({
            appRoot,
            items: writeApprovals(locations),
            message: "Lando could not prepare a verified TypeScript snapshot.",
            remediation: error.remediation ?? "Use literal imports that can be resolved from the project.",
          }),
      ),
    );
  }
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
