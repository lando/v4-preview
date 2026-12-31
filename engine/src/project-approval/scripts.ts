import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { type PendingApproval, writeApproval } from "@lando/landofile/approval-text";
import { bunShellScriptPaths } from "@lando/landofile/bun-sh-discovery";
import { projectScriptId } from "@lando/landofile/host-code";
import { readFileContent } from "@lando/landofile/source";
import { mapFailures } from "@lando/sdk/command-result";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { resolveScriptPath } from "../services/host-tooling-engine.ts";
import { type ApprovalGrant, requireApprovals } from "./authorize.ts";
import { type ScratchApproval, scratchSourceFile } from "./scratch-approval.ts";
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

const scriptScope = (relativePath: string) => `script:${relativePath}`;

/** One script's approval, with the content it covers. */
const readScriptReview = Effect.fnUntraced(
  function* (appRoot: string, file: string, relativePath: string) {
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
      physical,
      scope: scriptScope(relativePath),
      digests: [coveredContentDigest("script", [physical, digest])] as const,
      items: [scriptApproval(file)] as const,
      verifyUnchanged,
      content,
    };
  },
  (review, appRoot, file) =>
    review.pipe(
      mapFailures((error) => (error._tag === "HostApprovalRequiredError" ? error : denied(appRoot, file))),
    ),
);

export const reviewProjectScript = Effect.fnUntraced(function* (
  appRoot: string,
  file: string,
  relativePath: string,
  scratch?: ScratchApproval,
) {
  const copy = yield* readScriptReview(appRoot, file, relativePath);
  if (scratch?.full !== true || scratch.managed?.root !== copy.canonicalRoot) return copy;
  const sourceFile = scratchSourceFile(scratch, file);
  if (sourceFile === file) return copy;
  // A retained copy can have its own invocation approval. A saved source approval counts only
  // for the same bytes at the equivalent physical path, with both reads still verified at use.
  const source = yield* readScriptReview(scratch.source.root, sourceFile, relativePath).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (
    source === undefined ||
    source.content !== copy.content ||
    relative(source.canonicalRoot, source.physical) !== relative(copy.canonicalRoot, copy.physical)
  )
    return copy;
  return {
    ...copy,
    digests: source.digests,
    verifyUnchanged: Effect.andThen(copy.verifyUnchanged, source.verifyUnchanged),
  };
});

const denied = (appRoot: string, file: string) =>
  new HostApprovalRequiredError({
    appRoot,
    items: [writeApproval(scriptApproval(file))],
    message: "Lando could not verify the reviewed project script.",
    remediation: "Review the script and run `lando app:trust` again.",
  });

/** The digest an approval of each script would cover now, by its scope. One that can't be read has none. */
export const projectScriptDigests = Effect.fnUntraced(function* (appRoot: string) {
  const paths = yield* bunShellScriptPaths(appRoot).pipe(Effect.orElseSucceed(() => []));
  const digests = yield* Effect.forEach(paths, ({ absolutePath, relativePath }) =>
    reviewProjectScript(appRoot, absolutePath, relativePath).pipe(
      Effect.map(({ digests: [digest] }) => digest),
      Effect.orElseSucceed(() => ""),
      Effect.map((digest) => [scriptScope(relativePath), digest] as const),
    ),
  );
  return new Map(digests);
});

/** The content of a script that is about to run, once it is approved. */
export const readApprovedProjectScript = Effect.fnUntraced(function* (
  appRoot: string,
  file: string,
  relativePath: string,
  policy?: {
    readonly scratch?: ScratchApproval | undefined;
    readonly require: (grant: ApprovalGrant) => Effect.Effect<void, HostApprovalRequiredError>;
  },
) {
  const review = yield* reviewProjectScript(appRoot, file, relativePath, policy?.scratch);
  yield* policy === undefined
    ? requireApprovals({ canonicalRoot: review.canonicalRoot, grants: [review] }, "ask")
    : policy.require(review);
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
