import { mkdir, readdir } from "node:fs/promises";
import { canonicalMissingAppRoot, withAppMutationLock } from "@lando/engine/operations/app-mutation-lock";
import { makeManagedFileTransactions } from "@lando/managed-file/transaction";
import { mapFailures } from "@lando/sdk/command-result";
import { PathsService } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Schema } from "effect";
import { inspectInitOutputPath, observeInitDestinationAnchor } from "../recipes/init-pipeline/files";

export class TemplateTargetError extends Schema.TaggedError<TemplateTargetError>()("TemplateTargetError", {
  destination: Schema.String,
  message: Schema.String,
  remediation: Schema.NonEmptyString,
}) {}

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

export const publishTemplate = Effect.fn("Template.publish")(function* (
  target: Effect.Success<ReturnType<typeof inspectDestination>>,
  files: readonly { readonly path: string; readonly content: Uint8Array }[],
) {
  const { root, anchor } = target;
  const paths = yield* PathsService;
  const transactions = makeManagedFileTransactions({
    journalRoot: () => paths.roots.userDataRoot,
    privateFileAccess: yield* PrivateFileAccessService,
  });
  yield* withAppMutationLock(
    { id: "apps:create", root },
    Effect.gen(function* () {
      const current = yield* inspectDestination(root);
      if (!Bun.deepEquals(current.anchor, anchor)) return yield* targetError(root);
      if (anchor.path !== root) {
        yield* Effect.tryPromise({
          try: () => mkdir(root, { recursive: true }),
          catch: () => targetError(root),
        });
        yield* inspectDestination(root);
      }
      yield* transactions.run({
        appRoot: root,
        operations: files.map(({ path, content }) => ({ kind: "create", path, content, mode: 0o644 })),
      });
    }),
  );
});
