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
import { Effect } from "effect";
import { resolveScriptPath } from "../services/host-tooling-engine.ts";
import { requireApprovals, requireProjectApprovals } from "./authorize.ts";
import { coveredContentDigest } from "./store.ts";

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
  }).pipe(mapFailures(() => denied(canonicalRoot, file)));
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

/** One script's approval, with the content it covers. */
export const reviewProjectScript = (appRoot: string, file: string, relativePath: string) =>
  reviewScript(appRoot, file, relativePath).pipe(
    mapFailures((error) => (error._tag === "HostApprovalRequiredError" ? error : denied(appRoot, file))),
  );

export const admitProjectScripts = Effect.fnUntraced(function* (appRoot: string) {
  const reviews = yield* Effect.forEach(yield* bunShellScriptPaths(appRoot), (script) =>
    reviewScript(appRoot, script.absolutePath, script.relativePath),
  );
  const canonicalRoot = reviews[0]?.canonicalRoot ?? appRoot;
  yield* requireProjectApprovals(yield* StateStore, { canonicalRoot, grants: reviews }, () =>
    Effect.succeed(true),
  );
  return reviews.flatMap(({ items }) => items);
});

/** The content of a script that is about to run, once it is approved. */
export const readApprovedProjectScript = Effect.fnUntraced(function* (
  appRoot: string,
  file: string,
  relativePath: string,
) {
  const review = yield* reviewProjectScript(appRoot, file, relativePath);
  yield* requireApprovals({ canonicalRoot: review.canonicalRoot, grants: [review] }, "ask");
  return review.content;
});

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
