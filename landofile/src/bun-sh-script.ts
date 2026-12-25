import { join } from "node:path";
import { BunShellScriptFrontMatterError, causeMessage } from "@lando/sdk/errors";
import { Effect } from "effect";
import {
  bunShellScriptPaths,
  canonicalIdFromRelativePath,
  parseScriptFile,
  scriptCollisionError,
} from "./bun-sh-discovery.ts";
import { scriptServiceProblem } from "./bun-sh-inspection.ts";
import { SCRIPTS_DIRNAME, checkedScriptPath, readDiskBunShellScript } from "./bun-sh-source.ts";

const scriptReadError = (appRoot: string, relativePath: string, cause: unknown) => {
  const path = join(appRoot, SCRIPTS_DIRNAME, relativePath);
  return new BunShellScriptFrontMatterError({
    message: `Cannot inspect script path ${path}: ${causeMessage(cause)}`,
    path,
    cause,
    remediation: "Check script path permissions and remove symlink loops before retrying.",
  });
};

export const readBunShellScript = Effect.fnUntraced(function* (appRoot: string, relativePath: string) {
  const path = yield* Effect.tryPromise({
    try: () => checkedScriptPath(appRoot, relativePath),
    catch: (cause) => scriptReadError(appRoot, relativePath, cause),
  });
  return path === undefined ? undefined : yield* parseScriptFile(path, relativePath);
});

/** Reads a cached script path without parsing it, so freshness parses only what it must. */
export const readBunShellScriptSource = (appRoot: string, relativePath: string) =>
  Effect.tryPromise({
    try: () => readDiskBunShellScript(appRoot, relativePath),
    catch: (cause) => scriptReadError(appRoot, relativePath, cause),
  });

export const resolveBunShellScript = Effect.fnUntraced(function* (appRoot: string, name: string) {
  const id = name.startsWith("app:") ? name : `app:${name}`;
  const paths = (yield* bunShellScriptPaths(appRoot)).filter(
    (entry) => canonicalIdFromRelativePath(entry.relativePath)?.id === id,
  );
  if (paths.length > 1)
    return yield* Effect.fail(
      scriptCollisionError(
        id,
        paths.map((entry) => entry.absolutePath),
      ),
    );
  const path = paths[0];
  if (path === undefined) return undefined;
  const script = yield* readBunShellScript(appRoot, path.relativePath);
  if (script === undefined) return undefined;
  const problem = scriptServiceProblem(script, "");
  if (problem !== undefined) return yield* Effect.fail(problem.error);
  return script;
});
