import type { HostTreeProjection } from "@lando/data-mover/host-tree-copy-guard";
import {
  AuthorClosureError,
  discoverAuthorClosure,
  verifyAuthorClosure,
} from "@lando/landofile/author-dependency-closure";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { DataTransferError, causeMessage } from "@lando/sdk/errors";
import type { ProcessRunner } from "@lando/sdk/services";
import { displaySource } from "@lando/source-acquisition";
import { Effect } from "effect";
import { ScratchAuthorLayoutError, planForkAuthorProjection } from "./fork-author-layout.ts";
import { describeForkExclude } from "./fork-policy.ts";

const limits = { entries: 8192, bytes: 128 * 1024 * 1024, depth: 64 };

export const prepareForkAuthorDependencies = Effect.fnUntraced(function* (
  options: Parameters<typeof planForkAuthorProjection>[0] & { readonly tsLayers: readonly string[] },
  runner: typeof ProcessRunner.Service,
) {
  const transferError = (cause: unknown) =>
    new DataTransferError({
      operation: "prepare-fork-author-dependencies",
      message: causeMessage(cause),
      remediation:
        causeRemediation(cause) ??
        "Check the Landofile imports and linked packages, then retry the full fork.",
      cause,
    });
  const { appRoot, tsLayers, explicitExcludes, omittedLayers } = options;
  const closure = yield* discoverAuthorClosure(
    { appRoot, tsLayers, explicitExcludes: explicitExcludes.map(({ pattern }) => pattern), omittedLayers },
    runner,
  ).pipe(
    mapFailures((cause) => {
      if (!(cause instanceof AuthorClosureError) || cause.reason !== "excluded") return transferError(cause);
      const rule = explicitExcludes.find(({ pattern }) => displaySource(pattern) === cause.rule);
      if (rule === undefined) return transferError(cause);
      const message = `${describeForkExclude(rule)} removes '${cause.path}', required by '${cause.importer}' (import '${cause.specifier}').`;
      return new DataTransferError({
        ...transferError(cause),
        message,
        cause: { ...cause, _tag: cause._tag, message, ruleOrigin: rule.origin },
      });
    }),
  );
  const { entries, edges, copiedRelative } = yield* Effect.try({
    try: () => planForkAuthorProjection(options, closure),
    catch: (cause) => {
      if (cause instanceof ScratchAuthorLayoutError) return transferError(cause);
      throw cause;
    },
  });
  const projection: HostTreeProjection = {
    entries,
    verify: verifyAuthorClosure(closure).pipe(mapFailures(transferError)),
    limits,
  };
  return { projection, edges, copiedRelative };
});
