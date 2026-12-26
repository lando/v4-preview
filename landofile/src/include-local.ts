import { dirname, isAbsolute, posix, relative, resolve } from "node:path";
import { Effect } from "effect";
import {
  type FragmentResult,
  type NormalizedInclude,
  type ProjectIncludeReader,
  type ResolveContext,
  requiredPorts,
} from "./include-context.ts";
import { assertUnderRoot, includeError } from "./include-guard.ts";
import { includeReadError } from "./include-read-error.ts";
import { type SourceFileSnapshot, readSourceFile } from "./source-file.ts";

export const readFragment = async (path: string, source: string): Promise<SourceFileSnapshot> => {
  try {
    return await readSourceFile(path);
  } catch (cause) {
    throw includeReadError(path, source, cause);
  }
};
/** Validate and normalize the profile path without consulting the user's filesystem. */
export const userIncludeTarget = (source: string): string => {
  const subpath = userIncludeSubpath(source);
  const root = "/user-includes";
  const candidate = posix.resolve(root, subpath);
  assertUserIncludeLexicalPath(root, candidate, source);
  return `user:${posix.relative(root, candidate)}`;
};
const userIncludeSubpath = (source: string): string => {
  const subpath = source.slice("user:".length);
  const slashPath = subpath.replace(/\\/gu, "/");
  if (
    subpath.trim() === "" ||
    slashPath.startsWith("/") ||
    /^[A-Za-z]:\//u.test(slashPath) ||
    !/\.ya?ml$/iu.test(slashPath)
  ) {
    throw includeError({
      message: `User include source must be a nonempty relative .yml or .yaml path: ${source}`,
      source,
      kind: "subpath-invalid",
      remediation: "Use user:<relative-profile.yml> below the user includes directory.",
    });
  }
  return slashPath;
};
const assertUserIncludeLexicalPath = (root: string, candidate: string, source: string): void => {
  const subpath = relative(root, candidate).replace(/\\/gu, "/");
  if (subpath === ".." || subpath.startsWith("../") || isAbsolute(subpath))
    throw includeError({
      message: `Include ${source} resolves outside the user includes root.`,
      source,
      kind: "outside-root",
      remediation: "Use an include path that stays inside the user includes root.",
    });
};
const localFragment = (
  root: string,
  source: string,
  filePath: string,
  snapshot: SourceFileSnapshot,
  userOwned: boolean,
): FragmentResult => {
  const userId = `user:${relative(root, filePath).replace(/\\/gu, "/")}`;
  return {
    sourceId: userOwned ? userId : filePath,
    inventoryId: userOwned ? userId : `local:${relative(root, filePath).replace(/\\/gu, "/")}`,
    authoredSource: source,
    ...snapshot,
    filePath,
    root: dirname(filePath),
    userOwned,
    locked: false,
  };
};

export const fetchProjectLocal = Effect.fnUntraced(function* (
  source: string,
  ctx: ResolveContext,
  read: ProjectIncludeReader,
) {
  const result = yield* Effect.try({ try: () => read(ctx.sourceRoot, source), catch: (cause) => cause });
  const snapshot = Effect.isEffect(result) ? yield* result : result;
  return localFragment(ctx.appRoot, source, snapshot.filePath, snapshot, false);
});

export const fetchLocal = async (entry: NormalizedInclude, ctx: ResolveContext): Promise<FragmentResult> => {
  const source = ctx.userOwned ? userIncludeSubpath(`user:${entry.source}`) : entry.source;
  const candidate = isAbsolute(source) ? source : resolve(ctx.sourceRoot, source);
  const root = ctx.userOwned ? requiredPorts(ctx).resolveUserIncludesDir() : ctx.appRoot;
  if (ctx.userOwned) assertUserIncludeLexicalPath(root, candidate, entry.source);
  const filePath = await assertUnderRoot(
    root,
    candidate,
    entry.source,
    ctx.userOwned ? "user includes root" : "app root",
  );
  return localFragment(
    root,
    entry.source,
    filePath,
    await readFragment(filePath, entry.source),
    ctx.userOwned,
  );
};
export const fetchUser = async (entry: NormalizedInclude, ctx: ResolveContext): Promise<FragmentResult> => {
  const root = requiredPorts(ctx).resolveUserIncludesDir();
  const candidate = resolve(root, userIncludeSubpath(entry.source));
  assertUserIncludeLexicalPath(root, candidate, entry.source);
  const filePath = await assertUnderRoot(root, candidate, entry.source, "user includes root");
  return {
    sourceId: entry.source,
    inventoryId: entry.source,
    authoredSource: entry.source,
    ...(await readFragment(filePath, entry.source)),
    filePath,
    root: dirname(filePath),
    userOwned: true,
    locked: false,
  };
};
