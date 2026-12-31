import { existsSync } from "node:fs";
import { lstat, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { causeMessage, isErrnoCode } from "@lando/sdk/errors";
import { illegalTransitionMessage, planTransition } from "@lando/sdk/transitions";
import { writeFileAtomic } from "@lando/state-store/atomic";
import { Effect, Predicate, Result, Schema } from "effect";
import { installedPluginRegistryPath, readRawInstalledPluginRegistry } from "./installed-registry-file.ts";
import { withPluginMutationLock } from "./mutation-lock.ts";
import {
  type InstalledPluginRegistryMutation,
  installedPluginRegistryState,
  installedPluginRegistryTransitions,
  planInstalledPluginRegistryWrite,
} from "./registry-transitions.ts";

export {
  isInstalledPluginRegistryRejection,
  planInstalledPluginRegistryWrite,
} from "./registry-transitions.ts";

const InstalledGitSource = Schema.Struct({
  spec: Schema.NonEmptyString,
  commit: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u)),
});

export interface InstalledPluginRegistryEntry {
  readonly name: string;
  readonly version: string;
  readonly path: string;
  readonly requestedSelector?: string | undefined;
  readonly git?: typeof InstalledGitSource.Type;
  readonly source?: "installed" | "linked" | undefined;
  readonly linkedPath?: string | undefined;
}

export type InstalledPluginRegistry = Readonly<Record<string, InstalledPluginRegistryEntry>>;

export interface InstalledPluginRegistryFailure {
  readonly wholeRegistry?: true;
  readonly pluginId: string;
  readonly pluginPath: string;
  readonly metadataPath: string;
  readonly cause: unknown;
}

export interface InstalledPluginRegistryInspection {
  readonly registry: InstalledPluginRegistry;
  readonly failures: ReadonlyArray<InstalledPluginRegistryFailure>;
}

const InstalledPluginRegistryEntryShape = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  path: Schema.String,
  requestedSelector: Schema.optionalKey(Schema.String),
  git: Schema.optionalKey(InstalledGitSource),
  source: Schema.optionalKey(Schema.Literals(["installed", "linked"])),
  linkedPath: Schema.optionalKey(Schema.String),
});

export const readInstalledPluginRegistry = async (pluginsRoot: string): Promise<InstalledPluginRegistry> => {
  const inspection = await inspectInstalledPluginRegistry(pluginsRoot);
  return inspection.registry;
};

export const inspectInstalledPluginRegistry = async (
  pluginsRoot: string,
): Promise<InstalledPluginRegistryInspection> => {
  const metadataPath = installedPluginRegistryPath(pluginsRoot);
  let raw: Record<string, unknown>;
  try {
    raw = await readRawInstalledPluginRegistry(pluginsRoot);
  } catch (cause) {
    return {
      registry: {},
      failures: [{ wholeRegistry: true, pluginId: "registry", pluginPath: pluginsRoot, metadataPath, cause }],
    };
  }
  return inspectRegistryEntries(pluginsRoot, raw);
};

// Readers that pin the registry file themselves still use the installed registry's strict decoder.
export const inspectRegistryEntries = (
  pluginsRoot: string,
  raw: Record<string, unknown>,
): InstalledPluginRegistryInspection => {
  const metadataPath = installedPluginRegistryPath(pluginsRoot);
  const registry: Record<string, InstalledPluginRegistryEntry> = {};
  const failures: InstalledPluginRegistryFailure[] = [];
  for (const [name, entry] of Object.entries(raw)) {
    const decoded = Schema.decodeUnknownResult(InstalledPluginRegistryEntryShape)(entry, {
      onExcessProperty: "error",
    });
    if (Result.isSuccess(decoded)) {
      registry[name] = decoded.success;
    } else {
      failures.push({
        pluginId: name,
        pluginPath: Predicate.isObject(entry) && typeof entry.path === "string" ? entry.path : pluginsRoot,
        metadataPath,
        cause: decoded.failure,
      });
    }
  }
  return { registry, failures };
};

const defaultIo = { writeFileAtomic };

export const PLUGIN_REMOVAL_PREFIX = ".removing-";
const REMOVAL_UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/u;

const sweepRetiredPluginDirectories = async (pluginsRoot: string): Promise<void> => {
  const entries = await readdir(pluginsRoot).catch((cause: unknown) => {
    process.emitWarning(
      `plugin registry: could not inspect ${pluginsRoot} for cleanup: ${causeMessage(cause)}`,
    );
    return [];
  });
  for (const entry of entries) {
    if (
      !entry.startsWith(PLUGIN_REMOVAL_PREFIX) ||
      !REMOVAL_UUID.test(entry.slice(PLUGIN_REMOVAL_PREFIX.length))
    )
      continue;
    const path = join(pluginsRoot, entry);
    try {
      const stats = await lstat(path);
      if (stats.isDirectory() && !stats.isSymbolicLink()) await rm(path, { recursive: true, force: true });
    } catch (cause) {
      if (!isErrnoCode(cause, "ENOENT"))
        process.emitWarning(`plugin registry: could not clean up ${path}: ${causeMessage(cause)}`);
    }
  }
};

export const mutateInstalledPluginRegistry = <A, E, R>(
  input: {
    readonly pluginsRoot: string;
    readonly mutation: InstalledPluginRegistryMutation;
  },
  use: (
    commit: () => Promise<void>,
    previous: InstalledPluginRegistryEntry | undefined,
  ) => Effect.Effect<A, E, R>,
  io: typeof defaultIo = defaultIo,
) =>
  withPluginMutationLock(
    input.pluginsRoot,
    `plugin:${input.mutation.operation}`,
    Effect.gen(function* () {
      yield* Effect.promise(() => sweepRetiredPluginDirectories(input.pluginsRoot)).pipe(
        Effect.uninterruptible,
      );
      const path = installedPluginRegistryPath(input.pluginsRoot);
      const registry = yield* Effect.promise(() => readRawInstalledPluginRegistry(input.pluginsRoot));
      const snapshot = yield* Effect.promise(async () =>
        existsSync(path) ? readFile(path, "utf8") : undefined,
      );
      const mutation = input.mutation;
      const name = "entry" in mutation ? mutation.entry.name : mutation.name;
      const raw = registry[name];
      const previous =
        raw === undefined ? undefined : Schema.decodeUnknownSync(InstalledPluginRegistryEntryShape)(raw);
      const plan = planInstalledPluginRegistryWrite(mutation, previous);
      const next = { ...registry };
      switch (plan._tag) {
        case "Reject":
          return yield* Effect.fail(plan.cause);
        case "Store":
          next[name] = plan.entry;
          break;
        case "Delete":
          delete next[name];
          break;
        case "Unchanged":
          break;
        default:
          return plan satisfies never;
      }
      const commit = async (): Promise<void> => {
        if (plan._tag === "Unchanged") return;
        try {
          await io.writeFileAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
        } catch (cause) {
          try {
            const current = (await readRawInstalledPluginRegistry(input.pluginsRoot))[name];
            const stored =
              current === undefined
                ? undefined
                : Schema.decodeUnknownSync(InstalledPluginRegistryEntryShape)(current);
            const operation = `rollback-${installedPluginRegistryState(previous)}` as const;
            // An atomic writer may reject before or after its rename; either way the
            // prior bytes (or their absence) are restored.
            const rollback = planTransition(
              installedPluginRegistryTransitions,
              operation,
              installedPluginRegistryState(stored),
              () => snapshot ?? null,
            );
            switch (rollback._tag) {
              case "Illegal":
                throw new Error(illegalTransitionMessage("Plugin registry", operation, rollback.verdict));
              case "Keep":
                break;
              case "Write":
                if (rollback.value === null) await rm(path, { force: true });
                else await writeFileAtomic(path, rollback.value);
                break;
            }
          } catch (rollbackCause) {
            throw new AggregateError(
              [cause, rollbackCause],
              "Plugin registry publication and rollback failed.",
            );
          }
          throw cause;
        }
      };
      return yield* use(commit, previous).pipe(Effect.uninterruptible);
    }),
  );

export const recordInstalledPlugin = (
  pluginsRoot: string,
  entry: InstalledPluginRegistryEntry,
): Promise<void> =>
  Effect.runPromise(
    mutateInstalledPluginRegistry({ pluginsRoot, mutation: { operation: "install", entry } }, (commit) =>
      Effect.promise(commit),
    ),
  );

export const removeInstalledPlugin = (pluginsRoot: string, name: string): Promise<void> =>
  Effect.runPromise(
    mutateInstalledPluginRegistry({ pluginsRoot, mutation: { operation: "remove", name } }, (commit) =>
      Effect.promise(commit),
    ),
  );
