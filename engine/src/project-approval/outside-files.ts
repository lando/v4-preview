import { lstat, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import {
  type OutsideFile,
  type OutsideFiles,
  eventFileIsSettled,
  eventFilePath,
} from "@lando/landofile/host-code";
import { isPathWithin } from "@lando/paths";
import { resolveHostPath } from "@lando/paths/host-directory";
import { ToolingCompileError, isErrnoCode } from "@lando/sdk/errors";
import { ValidationIssuePath } from "@lando/sdk/schema";
import { HostEnvironment } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { markInvocationRefusal } from "../tooling/event-errors.ts";
import { physicalBind } from "./exposure-facts.ts";

/** As many links as Linux follows in one path. */
const MAX_LINKS = 40;

/** Where the nearest existing part of `path` points, when that part is a link to something missing. */
const followDanglingLink = async (path: string): Promise<string> => {
  let link = path;
  while (true) {
    const found = await lstat(link).catch((error: unknown) => {
      if (isErrnoCode(error, "ENOENT") && dirname(link) !== link) return undefined;
      throw error;
    });
    if (found !== undefined)
      return resolve(await realpath(dirname(link)), await readlink(link), relative(link, path));
    link = dirname(link);
  }
};

const physicalFile = async (
  path: string,
  links = MAX_LINKS,
): Promise<Exclude<OutsideFile, { kind: "unreadable" }>> => {
  try {
    return { kind: "file", target: await physicalBind(path) };
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT") || links === 0) throw error;
    const { target } = await physicalFile(await followDanglingLink(path), links - 1);
    return { kind: "dangling", target };
  }
};

const resolveEventFile = (root: string, path: string, env: Readonly<Record<string, string | undefined>>) =>
  resolveHostPath({ requestedCwd: path, baseCwd: root, platform: process.platform, env });

/**
 * Which files that event steps name are outside the project, following every link on the way. A file that
 * is missing without a link is inside; a dangling link or a path Lando cannot follow is not.
 *
 * Paths resolve as an event command resolves them, from the app root. The answer holds only for now, so
 * ask again when a step starts.
 */
export const findOutsideFiles = Effect.fnUntraced(function* (
  appRoot: string,
  steps: readonly unknown[],
): Effect.fn.Return<OutsideFiles> {
  const env = (yield* HostEnvironment) ?? {};
  const paths = new Set(steps.flatMap((step) => eventFilePath(step) ?? []));
  const found = yield* Effect.forEach(paths, (path) =>
    Effect.tryPromise(async () => {
      const root = await physicalBind(appRoot);
      const file = await physicalFile(resolveEventFile(root, path, env));
      return file.kind === "file" && isPathWithin(root, file.target) ? undefined : file;
    }).pipe(
      Effect.orElseSucceed((): OutsideFile => ({ kind: "unreadable" })),
      Effect.map((file) => (file === undefined ? [] : [[path, file] as const])),
    ),
  );
  return new Map(found.flat());
});

/** The directories in `within` that a path goes through, following each link as the system would. */
const directoriesOnPath = async (path: string, within: readonly string[]): Promise<readonly string[]> => {
  const identity = async (entry: string) => {
    const info = await lstat(entry, { bigint: true });
    return { info, id: `${info.dev}:${info.ino}` };
  };
  const wanted = new Map(
    await Promise.all(within.map(async (entry) => [(await identity(entry)).id, entry] as const)),
  );
  const found: string[] = [];
  const parts = (text: string) => text.slice(parse(text).root.length).split(/[\\/]/u);
  const pending = parts(path);
  let at = parse(path).root;
  let links = 0;
  while (true) {
    const part = pending.shift();
    if (part === undefined) return found;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      at = dirname(at);
      continue;
    }
    const next = join(at, part);
    const entry = await identity(next).catch((error: unknown) => {
      if (isErrnoCode(error, "ENOENT")) return undefined;
      throw error;
    });
    if (entry === undefined) return found;
    if (entry.info.isSymbolicLink()) {
      links += 1;
      if (links > MAX_LINKS) throw new Error(`Too many links in ${path}`);
      const target = await readlink(next);
      if (isAbsolute(target)) at = parse(target).root;
      pending.unshift(...parts(target));
      continue;
    }
    at = next;
    const directory = wanted.get(entry.id);
    if (directory !== undefined) found.push(directory);
  }
};

/**
 * A file outside the project that one approval covers: `target` when the approval holds the file itself,
 * `text` when it holds only the expression that named it.
 */
export interface CoveredFile {
  readonly by: "target" | "text";
  readonly outside: OutsideFile;
}

/**
 * The outside file that the approval of `authored` covers for a run whose file is `path`. Both the
 * approval and what the command may read come from this one answer.
 *
 * An approved expression covers the path it produces, not a link that a container can replace. So the
 * step is refused when its path goes through the project, or another folder the app can write, and ends
 * up outside it. Whether it goes through one depends only on links that containers cannot reach, so no
 * swap between this check and the lookup of the target can pass.
 */
export const coveredEventFile = Effect.fnUntraced(function* (input: {
  readonly appRoot: string;
  /** Host folders outside the project that the app's containers can write. */
  readonly writable: readonly string[];
  readonly authored: unknown;
  readonly path: string;
  readonly outsideFiles: OutsideFiles;
}): Effect.fn.Return<CoveredFile | undefined, ToolingCompileError> {
  const { appRoot, writable, authored, path } = input;
  const outside = input.outsideFiles.get(path);
  if (outside === undefined) return undefined;
  const written = eventFilePath(authored);
  if (written === path) return { by: "target", outside };
  const env = (yield* HostEnvironment) ?? {};
  const settled = eventFileIsSettled(authored);
  const swappable = yield* Effect.tryPromise(async () => {
    const root = await physicalBind(appRoot);
    const folders = await Promise.all(writable.map((folder) => physicalBind(folder)));
    const existing = await Promise.all(
      folders.map((folder) =>
        lstat(folder).then(
          () => [folder],
          () => [],
        ),
      ),
    );
    const crossed = await directoriesOnPath(resolveEventFile(root, path, env), [root, ...existing.flat()]);
    return crossed.some((folder) => outside.kind === "unreadable" || !isPathWithin(folder, outside.target));
  }).pipe(Effect.orElseSucceed(() => true));
  if (settled && !swappable) return { by: "text", outside };
  return yield* markInvocationRefusal(
    new ToolingCompileError({
      message: `${describeOutsideFile(path, outside)}, and approving ${JSON.stringify(written ?? path)} does not cover that file.`,
      tool: "event step",
      remediation: `${settled ? "" : "An expression can name a file outside the project only from the step's own `for` items and `env`. "}Write the path without an expression, or name the outside file directly, then review it and run \`lando app:trust\`.`,
    }),
  );
});

/** A file outside the project, or one that may be, in an approval that an event step got. */
export const ApprovedOutsideFile = Schema.Struct({
  step: Schema.Struct({ file: Schema.String, path: ValidationIssuePath }).annotate({
    description: "The Landofile that declares the event step, and where in it.",
  }),
  path: Schema.String.annotate({ description: "The path the step gives its command." }),
  leadsTo: Schema.Union([
    Schema.Struct({ kind: Schema.Literals(["file", "dangling"]), target: Schema.String }),
    Schema.Struct({ kind: Schema.Literals(["unreadable", "decided-at-run"]) }),
  ]).annotate({
    description:
      "`file` is the file `target`; `dangling` is a link to `target`, which does not exist; Lando cannot follow an `unreadable` path; and `decided-at-run` is an expression that has a value only when the step runs.",
  }),
});
export type ApprovedOutsideFile = typeof ApprovedOutsideFile.Type;

/** A file or folder outside the project that an approved mount or secret gives a container. */
export const ApprovedOutsidePath = Schema.Struct({
  setting: Schema.Struct({ file: Schema.String, path: ValidationIssuePath }).annotate({
    description: "The Landofile that declares the mount or secret, and where in it.",
  }),
  path: Schema.String.annotate({
    description: "The path the setting gives, from the project's root when it starts inside the project.",
  }),
  leadsTo: Schema.Struct({ kind: Schema.Literal("path"), target: Schema.String }).annotate({
    description: "`target` is the file or folder the path leads to, after every link.",
  }),
});
export type ApprovedOutsidePath = typeof ApprovedOutsidePath.Type;

/** What someone deciding on an approval needs to know about the file. */
export const describeOutsideFile = (
  path: string,
  file: OutsideFile | (ApprovedOutsideFile | ApprovedOutsidePath)["leadsTo"],
): string => {
  switch (file.kind) {
    case "file":
    case "path":
      return file.target === path
        ? `${path} is outside the project`
        : `${path} leads to ${file.target}, outside the project`;
    case "dangling":
      return `${path} is a link to ${file.target}, which does not exist`;
    case "unreadable":
      return `Lando cannot tell where ${path} leads`;
    case "decided-at-run":
      return `${path} may lead outside the project, which is decided when the step runs`;
    default:
      return file satisfies never;
  }
};
