import { lstat, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import {
  type EventHostPath,
  type OutsideFile,
  type OutsideFiles,
  eventHostPaths,
  eventPathIsSettled,
  eventPathKey,
  isTemplated,
} from "@lando/landofile/host-code";
import { isPathWithin } from "@lando/paths";
import { resolveHostPath } from "@lando/paths/host-directory";
import { type HostApprovalRequest, ToolingCompileError, isErrnoCode } from "@lando/sdk/errors";
import { HostEnvironment } from "@lando/sdk/services";
import { Effect } from "effect";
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
): Promise<{ readonly kind: "file" | "dangling"; readonly target: string }> => {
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
 * Where the paths that event steps name really are, following every link on the way. A file in the project
 * has no entry, and one that is missing without a link is inside; a dangling link or a path Lando cannot
 * follow is not.
 *
 * Paths resolve as an event command resolves them, from the app root. The answer holds only for now, so
 * ask again when a step starts.
 */
export const findOutsideFiles = Effect.fnUntraced(function* (
  appRoot: string,
  steps: readonly unknown[],
): Effect.fn.Return<OutsideFiles> {
  const env = (yield* HostEnvironment) ?? {};
  const paths = new Map(steps.flatMap(eventHostPaths).map((named) => [eventPathKey(named), named] as const));
  const found = yield* Effect.forEach(paths, ([key, { kind, path }]) =>
    Effect.tryPromise(async (): Promise<OutsideFile | undefined> => {
      const root = await physicalBind(appRoot);
      const place = await physicalFile(resolveEventFile(root, path, env));
      if (place.kind !== "file" || !isPathWithin(root, place.target)) return place;
      return kind === "folder" ? { kind: "inside", target: place.target } : undefined;
    }).pipe(
      Effect.orElseSucceed((): OutsideFile => ({ kind: "unreadable" })),
      Effect.map((place) => (place === undefined ? [] : [[key, place] as const])),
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
 * A path that one approval covers: `target` when the approval holds the place itself, `text` when it holds
 * only the expression that named it.
 */
export interface CoveredFile {
  readonly by: "target" | "text";
  readonly named: EventHostPath;
  readonly outside: OutsideFile;
}

/** The places an authored step names literally. A template has none until it runs. */
export const literalTargets = (step: unknown, outsideFiles: OutsideFiles): readonly CoveredFile[] =>
  eventHostPaths(step).flatMap((named) => {
    const outside = isTemplated(named.path) ? undefined : outsideFiles.get(eventPathKey(named));
    return outside === undefined ? [] : [{ by: "target", named, outside }];
  });

/**
 * The places that the approval of `authored` covers for a run whose command gets `step`. Both the approval
 * and what the command may reach come from this one answer.
 *
 * An approved expression covers the path it produces, not a link that a container can replace. So the
 * step is refused when its path goes through the project, or another folder the app can write, and ends
 * up outside it. Whether it goes through one depends only on links that containers cannot reach, so no
 * swap between this check and the lookup of the target can pass.
 */
export const coveredEventFiles = Effect.fnUntraced(function* (input: {
  readonly appRoot: string;
  /** Host folders outside the project that the app's containers can write. */
  readonly writable: readonly string[];
  readonly authored: unknown;
  readonly step: unknown;
  readonly outsideFiles: OutsideFiles;
}): Effect.fn.Return<readonly CoveredFile[], ToolingCompileError> {
  const { appRoot, writable, authored } = input;
  // The approval holds every place that the authored text names, also one that this command doesn't take.
  const covered = [...literalTargets(authored, input.outsideFiles)];
  for (const named of eventHostPaths(input.step)) {
    const { kind, field, path } = named;
    const outside = input.outsideFiles.get(eventPathKey(named));
    if (outside === undefined) continue;
    const written = eventHostPaths(authored).find((other) => other.field[1] === field[1]);
    const refuse = (message: string, remediation: string) =>
      Effect.fail(
        markInvocationRefusal(new ToolingCompileError({ message, tool: "event step", remediation })),
      );
    // A command checks the file it opened against the approval. It can't check a folder, so it gets one Lando found.
    if (kind === "folder" && outside.kind === "unreadable")
      return yield* refuse(
        `${describeOutsideFile(path, outside)}, so Lando can't tell which app \`${field[1]}\` names.`,
        `Fix the links in ${path}, or name the folder directly, then run \`lando app:trust\`.`,
      );
    if (covered.some((place) => place.named.field[1] === field[1] && place.named.path === path)) continue;
    // The command gets the folder Lando found and not this path, so a link can't lead it out of the project.
    if (outside.kind === "inside") {
      covered.push({ by: "text", named, outside });
      continue;
    }
    const env = (yield* HostEnvironment) ?? {};
    const settled = written !== undefined && eventPathIsSettled(authored, written);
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
    if (!settled || swappable)
      return yield* refuse(
        `${describeOutsideFile(path, outside)}, and approving ${JSON.stringify(written?.path ?? path)} does not cover that ${kind}.`,
        `${settled ? "" : `An expression can name a ${kind} outside the project only from the step's own \`for\` items and \`env\`. `}Write the path without an expression, or name the outside ${kind} directly, then review it and run \`lando app:trust\`.`,
      );
    covered.push({ by: "text", named, outside });
  }
  return covered;
});

/** A path outside the project, or one that may be, as an approval item reports it. */
export type OutsideApproval = NonNullable<HostApprovalRequest["outside"]>[number];

export const outsideApproval = (path: string, file: OutsideFile | undefined): readonly OutsideApproval[] => {
  switch (file?.kind) {
    case undefined:
    case "inside":
      return [];
    case "file":
      return [{ path, leadsTo: { kind: "path", target: file.target } }];
    case "dangling":
      return [{ path, leadsTo: { kind: file.kind, target: file.target } }];
    case "unreadable":
      return [{ path, leadsTo: { kind: file.kind } }];
    default:
      return file satisfies never;
  }
};

/** What someone deciding on an approval needs to know about the path. */
export const describeOutsideFile = (
  named: string,
  file: OutsideFile | OutsideApproval["leadsTo"],
  show: (path: string) => string = (path) => path,
): string => {
  const path = show(named);
  switch (file.kind) {
    case "file":
    case "path":
      return file.target === named
        ? `${path} is outside the project`
        : `${path} leads to ${show(file.target)}, outside the project`;
    case "inside":
      return `${path} leads to ${show(file.target)}, inside the project`;
    case "dangling":
      return `${path} is a link to ${show(file.target)}, which does not exist`;
    case "unreadable":
      return `Lando cannot tell where ${path} leads`;
    case "decided-at-run":
      return `${path} may lead outside the project, which is decided when the step runs`;
    default:
      return file satisfies never;
  }
};
