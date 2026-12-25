import { join, relative } from "node:path";
import { typeScriptApproval, writeApproval } from "@lando/landofile/approval-text";
import { readFileContent } from "@lando/landofile/source";
import {
  AuthorizeProjectTypeScript,
  prepareTypeScriptApprovalContent,
} from "@lando/landofile/typescript-approval-content";
import { mapFailures } from "@lando/sdk/command-result";
import type { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import {
  ProjectApprovalRootPin,
  type RootPin,
  missingProjectApproval,
  verifyNativeProjectRootPin,
} from "./authorize.ts";

/** Reuse the source decision only for an exact copy in this full-fork invocation. */
export const withScratchTypeScriptApproval = <A, E, R>(
  input: {
    readonly sourceRoot: string;
    readonly copiedRoot: string;
    readonly sourcePin: RootPin;
    readonly copiedPin: RootPin;
    readonly sourceFiles: readonly string[];
    readonly copiedRelative?: (source: string) => string;
    readonly runner: typeof ProcessRunner.Service;
  },
  compile: Effect.Effect<A, E, R>,
) =>
  Effect.flatMap(AuthorizeProjectTypeScript, (authorize) => {
    if (authorize === undefined) return compile;
    const { sourceRoot, copiedRoot, sourcePin, copiedPin, sourceFiles, runner } = input;
    return compile.pipe(
      Effect.provideService(AuthorizeProjectTypeScript, (appRoot, copied) => {
        const refuse = missingProjectApproval(copiedRoot, [
          writeApproval(typeScriptApproval(copied.filePath)),
        ]);
        const verifyRoots = Effect.tryPromise({
          try: async () => {
            const source = await verifyNativeProjectRootPin(sourcePin, sourceRoot);
            const destination = await verifyNativeProjectRootPin(copiedPin, copiedRoot);
            if (source.root !== sourceRoot || destination.root !== appRoot)
              throw new Error("Scratch project identity changed");
          },
          catch: () => refuse,
        });
        return Effect.gen(function* () {
          yield* verifyRoots;
          const path = join(sourceRoot, relative(copiedRoot, copied.filePath));
          if (!sourceFiles.includes(path)) return yield* refuse;
          const original = { filePath: path, digest: (yield* readFileContent(path)).digest };
          const source = yield* prepareTypeScriptApprovalContent(sourceRoot, [original], runner);
          const destination = yield* prepareTypeScriptApprovalContent(copiedRoot, [copied], runner);
          const sameCopy = yield* Effect.try({
            try: () => source.forkContentAt(input.copiedRelative) === destination.forkContentAt(),
            catch: () => refuse,
          });
          if (!sameCopy) return yield* refuse;
          yield* authorize(sourceRoot, { ...original, expectedApprovalDigest: source.digest }).pipe(
            Effect.provideService(ProjectApprovalRootPin, sourcePin),
          );
          const snapshot = yield* destination.snapshot;
          yield* source.verifyUnchanged;
          yield* verifyRoots;
          return snapshot;
        }).pipe(mapFailures((cause) => (cause._tag === "HostApprovalRequiredError" ? cause : refuse)));
      }),
    );
  });
