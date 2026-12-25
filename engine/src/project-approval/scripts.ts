import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { type PendingApproval, writeApproval } from "@lando/landofile/approval-text";
import { bunShellScriptPaths } from "@lando/landofile/bun-sh-discovery";
import { projectScriptId } from "@lando/landofile/host-code";
import { readFileContent } from "@lando/landofile/source";
import { mapFailures } from "@lando/sdk/command-result";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { StateStore } from "@lando/sdk/services";
import { Context, Effect, Layer } from "effect";
import { resolveScriptPath } from "../services/host-tooling-engine.ts";
import { type DecideProjectApproval, requireProjectApproval } from "./authorize.ts";
import { coveredContentDigest, makeHostApprovalStore } from "./store.ts";

/** `file` is a script under a project's `.lando/scripts/`. */
export const scriptApproval = (file: string): PendingApproval => {
  const name = projectScriptId(file)?.replace(/^app:/u, "");
  return {
    kind: "script",
    file,
    path: [],
    describe: (text) => [
      name === undefined ? "Run this script" : `Run this script when you use \`lando ${text.quoted(name)}\``,
      "  A change to it asks again.",
    ],
  };
};

const reviewScript = Effect.fnUntraced(function* (appRoot: string, file: string, relativePath: string) {
  const canonicalRoot = yield* Effect.tryPromise({
    try: () => realpath(appRoot),
    catch: () => denied(appRoot, file),
  });
  const physical = yield* resolveScriptPath(file, [canonicalRoot]);
  const { content, digest } = yield* readFileContent(physical);
  const verifyUnchanged = Effect.gen(function* () {
    const selected = yield* resolveScriptPath(file, [canonicalRoot]);
    const reread = yield* readFileContent(selected);
    if (selected !== physical || reread.digest !== digest) return yield* denied(canonicalRoot, file);
  });
  return {
    canonicalRoot,
    scope: `script:${relativePath}`,
    digest: coveredContentDigest("script", [physical, digest]),
    items: [scriptApproval(file)] as const,
    verifyUnchanged,
    content,
  };
});

const denied = (appRoot: string, file: string) =>
  new HostApprovalRequiredError({
    appRoot,
    items: [writeApproval(scriptApproval(file))],
    message: "Lando could not verify the reviewed project script.",
    remediation: "Review the script and run `lando app:trust` again.",
  });

/** One script's approval, for a caller that asks about more than the script. */
export const reviewProjectScript = (appRoot: string, file: string, relativePath: string) =>
  reviewScript(appRoot, file, relativePath).pipe(
    mapFailures((error) => (error._tag === "HostApprovalRequiredError" ? error : denied(appRoot, file))),
  );

export const admitProjectScripts = Effect.fnUntraced(function* (
  appRoot: string,
  decide: DecideProjectApproval,
) {
  const paths = yield* bunShellScriptPaths(appRoot);
  if (paths.length === 0) return [];
  const store = yield* makeHostApprovalStore(yield* StateStore);
  const reviews = yield* Effect.forEach(paths, ({ absolutePath, relativePath }) =>
    reviewScript(appRoot, absolutePath, relativePath),
  );
  for (const review of reviews) yield* requireProjectApproval(store, review, decide);
  return reviews.flatMap(({ items }) => items);
});

type ReadApprovedProjectScript = (
  appRoot: string,
  file: string,
  relativePath: string,
  decide?: DecideProjectApproval,
) => Effect.Effect<string, HostApprovalRequiredError>;

export const readApprovedProjectScript = Context.Reference<ReadApprovedProjectScript | undefined>(
  "@lando/engine/readApprovedProjectScript",
  { defaultValue: () => undefined },
);

export const projectScriptApprovalLayer = (defaultDecision?: DecideProjectApproval) =>
  Layer.effect(
    readApprovedProjectScript,
    Effect.gen(function* () {
      const stateStore = yield* StateStore;
      return (appRoot, file, relativePath, decide) =>
        Effect.gen(function* () {
          const review = yield* reviewProjectScript(appRoot, file, relativePath);
          const store = yield* makeHostApprovalStore(stateStore);
          yield* requireProjectApproval(store, review, defaultDecision ?? decide);
          return review.content;
        }).pipe(
          mapFailures((error) =>
            error._tag === "HostApprovalRequiredError" ? error : denied(appRoot, file),
          ),
        );
    }),
  );

/** Run the reviewed bytes from a private path while retaining the original invocation cwd. */
export const stageApprovedProjectScript = Effect.fnUntraced(function* (
  appRoot: string,
  file: string,
  content: string,
) {
  const temp = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => mkdtemp(join(tmpdir(), "lando-approved-script-")),
      catch: () => denied(appRoot, file),
    }),
    (directory) =>
      Effect.promise(() => rm(directory, { recursive: true, force: true }).catch(() => undefined)),
  );
  const staged = join(temp, basename(file));
  yield* Effect.tryPromise({
    try: () => Bun.write(staged, content),
    catch: () => denied(appRoot, file),
  });
  return { staged, temp };
});
