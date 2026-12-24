import { lstat, readlink, realpath } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { type OutsideFile, type OutsideFiles, eventFilePath } from "@lando/landofile/host-code";
import { isPathWithin } from "@lando/paths";
import { resolveHostPath } from "@lando/paths/host-directory";
import { isErrnoCode } from "@lando/sdk/errors";
import { HostEnvironment } from "@lando/sdk/services";
import { Effect } from "effect";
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
      const file = await physicalFile(
        resolveHostPath({ requestedCwd: path, baseCwd: root, platform: process.platform, env }),
      );
      return file.kind === "file" && isPathWithin(root, file.target) ? undefined : file;
    }).pipe(
      Effect.orElseSucceed((): OutsideFile => ({ kind: "unreadable" })),
      Effect.map((file) => (file === undefined ? [] : [[path, file] as const])),
    ),
  );
  return new Map(found.flat());
});

/** What someone deciding on an approval needs to know about the file. */
export const describeOutsideFile = (path: string, file: OutsideFile): string => {
  switch (file.kind) {
    case "file":
      return file.target === path
        ? `${path} is outside the project`
        : `${path} leads to ${file.target}, outside the project`;
    case "dangling":
      return `${path} is a link to ${file.target}, which does not exist`;
    case "unreadable":
      return `Lando cannot tell where ${path} leads`;
    default:
      return file satisfies never;
  }
};
