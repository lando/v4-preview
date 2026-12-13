import { readdir } from "node:fs/promises";
import { canonicalMissingAppRoot } from "@lando/engine/operations/app-mutation-lock";
import { mapFailures } from "@lando/sdk/command-result";
import { Effect } from "effect";
import { TemplateTargetError } from "../cli/templates/files";
import { inspectInitOutputPath, observeInitDestinationAnchor } from "../recipes/init-pipeline/files";

const targetError = (destination: string) =>
  new TemplateTargetError({
    destination,
    message: "The template destination must be a missing or empty directory, without symlinks.",
    remediation: "Choose a new writable project directory and retry.",
  });

export const inspectDestination = Effect.fn("Template.inspectDestination")(function* (destination: string) {
  const fail = () => targetError(destination);
  if (/(?:^|[/\\])(?:\.git|\.lando[/\\]scripts)(?:[/\\]|$)|[\p{Cc}\p{Cf}]/iu.test(destination))
    return yield* fail();
  const root = yield* canonicalMissingAppRoot(destination).pipe(mapFailures(fail));
  const anchor = yield* Effect.tryPromise({
    try: async () => {
      if ((await inspectInitOutputPath(destination)) && (await readdir(destination)).length) return undefined;
      return observeInitDestinationAnchor(destination);
    },
    catch: fail,
  });
  if (!anchor || root !== destination) return yield* fail();
  return { root, anchor };
});

export const verifyGitDestination = Effect.fnUntraced(function* (
  target: Effect.Success<ReturnType<typeof inspectDestination>>,
) {
  const { root, anchor } = target;
  const current = yield* inspectDestination(root);
  if (!Bun.deepEquals(current.anchor, anchor)) return yield* targetError(root);
});
