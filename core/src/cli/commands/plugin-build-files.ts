import { readdir, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

import { isErrnoCode } from "@lando/sdk/errors";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Clock, Effect, Schema } from "effect";

import { readPluginBuildCompletion } from "./plugin-build-output";
import type { ExportEntry } from "./plugin-build-package";

const fileMtime = async (path: string): Promise<number | undefined> =>
  stat(path).then(
    (entry) => entry.mtimeMs,
    () => undefined,
  );
export const isArtifactStale = Effect.fnUntraced(function* (
  pluginRoot: string,
  sources: ReadonlyArray<string>,
) {
  const now = yield* Clock.currentTimeMillis;
  const access = yield* PrivateFileAccessService;
  return yield* Effect.promise(async () => {
    const packageMarker = await fileMtime(join(pluginRoot, "dist", "package.json"));
    if (packageMarker === undefined) return true;
    // A successful no-write rebuild still records a new receipt.
    const receiptMarker = await readPluginBuildCompletion(pluginRoot, now, access);
    if (receiptMarker === "invalid") return true;
    const marker = Math.max(packageMarker, receiptMarker ?? 0);
    const packageTime = await fileMtime(join(pluginRoot, "package.json"));
    if (packageTime !== undefined && packageTime > marker) return true;
    for (const source of sources) {
      const sourceTime = await fileMtime(resolve(pluginRoot, source));
      if (sourceTime !== undefined && sourceTime > marker) return true;
    }
    return false;
  });
}, Effect.provide(PrivateFileAccessService.layer));

export class PluginBuildMixedTreeError extends Schema.TaggedError<PluginBuildMixedTreeError>()(
  "PluginBuildMixedTreeError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    path: Schema.String,
  },
) {}

const findNestedDist = async (dir: string): Promise<string | undefined> => {
  const entries = await readdir(dir, { withFileTypes: true }).catch((cause: unknown) => {
    if (isErrnoCode(cause, "ENOENT")) return [];
    throw cause;
  });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const path = join(dir, entry.name);
    if (entry.name === "dist") return path;
    const nested = await findNestedDist(path);
    if (nested !== undefined) return nested;
  }
  return undefined;
};

const withoutDotPrefix = (path: string): string => path.replace(/^\.\//, "");

const isDistEntrypoint = (source: string): boolean => source === "./dist" || source.startsWith("./dist/");

const sourceTreeRoots = (entries: ReadonlyArray<ExportEntry>): ReadonlyArray<string> => {
  const roots = new Set<string>();
  for (const entry of entries) {
    if (isDistEntrypoint(entry.source)) continue;
    const parts = withoutDotPrefix(entry.source).split("/");
    const [root] = parts;
    if (parts.length > 1 && root !== undefined && root !== "") roots.add(root);
  }
  return [...roots].sort((left, right) => left.localeCompare(right));
};

export const assertNoMixedTrees = async (
  pluginRoot: string,
  entries: ReadonlyArray<ExportEntry>,
): Promise<void> => {
  for (const root of sourceTreeRoots(entries)) {
    const nestedDist = await findNestedDist(join(pluginRoot, root));
    if (nestedDist !== undefined) {
      throw new PluginBuildMixedTreeError({
        message: `Plugin source tree contains build output at ${nestedDist}.`,
        remediation: `Remove dist output from ${root}/ before running meta:plugin:build.`,
        path: nestedDist,
      });
    }
  }
  const hasSourceEntry = entries.some((entry) => !isDistEntrypoint(entry.source));
  const hasDistEntry = entries.some((entry) => isDistEntrypoint(entry.source));
  if (hasSourceEntry && hasDistEntry) {
    throw new PluginBuildMixedTreeError({
      message: "package.json#exports mixes source and dist entrypoints.",
      remediation:
        "Point exports at source entrypoints before building; meta:plugin:build writes dist/package.json.",
      path: join(pluginRoot, "package.json"),
    });
  }
};

export const listOutputs = async (pluginRoot: string): Promise<ReadonlyArray<string>> => {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute);
        continue;
      }
      out.push(relative(pluginRoot, absolute).replace(/\\/g, "/"));
    }
  };
  await walk(join(pluginRoot, "dist"));
  return out.sort((left, right) => left.localeCompare(right));
};
