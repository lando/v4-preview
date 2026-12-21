import { readdir, realpath } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { canonicalMissingAppRoot } from "@lando/engine/operations/app-mutation-lock";
import { mapFailures } from "@lando/sdk/command-result";
import { TemplateTargetError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { inspectInitOutputPath, observeInitDestinationAnchor } from "../../recipes/init-pipeline/files";

const targetError = (destination: string) =>
  new TemplateTargetError({
    destination,
    message: "The template destination must be a missing or empty directory, without symlinks.",
    remediation: "Choose a new writable project directory and retry.",
  });

const reservedDestination = /(?:^|[/\\])(?:\.git|\.lando[/\\]scripts)(?:[/\\]|$)|[\p{Cc}\p{Cf}]/iu;

export const inspectDestination = Effect.fn("Template.inspectDestination")(function* (destination: string) {
  const fail = () => targetError(destination);
  if (reservedDestination.test(destination)) return yield* fail();
  const root = yield* canonicalMissingAppRoot(destination).pipe(mapFailures(fail));
  if (root !== destination && reservedDestination.test(root)) return yield* fail();
  const anchor = yield* Effect.tryPromise({
    try: async () => {
      await inspectInitOutputPath(destination);
      const observed = await observeInitDestinationAnchor(destination);
      if (observed.path === destination && (await readdir(destination)).length) return undefined;
      if (root === destination) return observed;

      // An alternate spelling (such as an 8.3 path) may change only the existing prefix.
      const canonicalPath = await realpath(observed.path);
      const suffix = relative(observed.path, destination);
      if (resolve(canonicalPath, suffix) !== root) return undefined;
      await inspectInitOutputPath(root);
      const canonical = await observeInitDestinationAnchor(root);
      if (
        canonical.path !== canonicalPath ||
        canonical.dev !== observed.dev ||
        canonical.ino !== observed.ino
      )
        return undefined;
      return observed;
    },
    catch: fail,
  });
  if (!anchor) return yield* fail();
  return { destination, root, anchor };
});

export const verifyGitDestination = Effect.fnUntraced(function* (
  target: Effect.Success<ReturnType<typeof inspectDestination>>,
) {
  const { destination, root, anchor } = target;
  const current = yield* inspectDestination(destination);
  if (current.root !== root || !Bun.deepEquals(current.anchor, anchor))
    return yield* targetError(destination);
});
