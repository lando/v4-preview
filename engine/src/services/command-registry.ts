import { inspectBunShellScripts } from "@lando/landofile/bun-sh-discovery";
import { findAppRoot } from "@lando/landofile/discovery";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import { provenanceOf } from "@lando/landofile/provenance";
import { getLandofileValueSource } from "@lando/landofile/validation";
import { RedactionService, collectSecretEnvValues } from "@lando/redaction/service";
import type { CommandAliasConflictError, CommandAliasTargetError } from "@lando/sdk/errors";
import { createRedactor } from "@lando/sdk/secrets";
import { CommandRegistry, LandofileService, PathsService, type RegisteredCommand } from "@lando/sdk/services";
/**
 * `CommandRegistry` Live Layer.
 *
 * At bootstrap level `tooling` and above, the registry exposes parsed
 * Landofile `tooling.<name>` entries and auto-discovered
 * `.lando/scripts/<name>.bun.sh` script-backed tasks as
 * `RegisteredCommand`s. Router bootstrap omits app tooling commands
 * when the Landofile is missing or fails to parse rather than re-raising
 * — the registry therefore swallows discovery errors and returns an
 * empty list. The same swallow-on-error contract applies to `.bun.sh`
 * discovery errors so router-time listing stays best-effort; malformed
 * script-backed tasks surface at invocation time.
 *
 * Tooling tasks default to the `app:` namespace, so `tooling.<name>`
 * registers as `app:<name>`. `.lando/scripts/db/wait.bun.sh` registers
 * as `app:db:wait`. A `tooling.<id>:` entry of the same canonical id wins
 * over an auto-discovered script.
 *
 * On the warm path, this layer reads the app tooling-compilation cache
 * before rediscovering scripts or recompiling command entries. Cache
 * writes are best-effort: a write failure never affects the returned
 * `RegisteredCommand[]`.
 */
import { Effect, Layer } from "effect";
import { compileInspectedAppCommands } from "../cache/command-compiler.ts";
import type { CommandIndexEntry } from "../cache/command-index.ts";
import { readFreshAppCommandCacheForCwd, writeAppCommandCache } from "../cache/command-index-writer.ts";
import { fingerprintsFromInspection } from "../cache/command-script-freshness.ts";
import type { CommandAliasPolicy } from "../commands/alias-policy.ts";
import { globalCommandAliasPolicy } from "../commands/global-alias-policy.ts";
import { loadUserLandofile } from "../landofile/app-resolution.ts";
import { PluginContributionGraph } from "../plugins/contribution-graph.ts";
import { HostExecutionDefaults } from "./host-execution-context.ts";

const discoverScriptsForCwd = Effect.fnUntraced(function* (cwd: string) {
  const appRoot = yield* findAppRoot(cwd);
  if (appRoot === undefined) return { discoveredPaths: [], scripts: [], problems: [], files: [] };
  return yield* inspectBunShellScripts({ appRoot });
});

const toRegisteredCommands = (entries: ReadonlyArray<CommandIndexEntry>): ReadonlyArray<RegisteredCommand> =>
  entries.map((entry): RegisteredCommand => {
    const identity = {
      id: entry.id,
      summary: entry.summary,
      hidden: entry.visibility === "internal",
    };
    switch (entry._tag) {
      case "Ready":
        return {
          ...identity,
          _tag: "Ready",
          input: entry.input,
          ...(entry.runs === undefined ? {} : { runs: entry.runs }),
          ...(entry.destructive === undefined ? {} : { destructive: entry.destructive }),
        };
      case "Disabled":
        return { ...identity, _tag: "Disabled", source: entry.source };
      case "Unavailable":
        return { ...identity, _tag: "Unavailable", diagnostic: entry.diagnostic };
      default:
        return entry satisfies never;
    }
  });

export const layerWith = (
  registrationError: (check: {
    readonly app: CommandAliasPolicy | undefined;
    readonly global: CommandAliasPolicy | undefined;
    readonly entries: ReadonlyArray<CommandIndexEntry>;
    readonly pluginIds: readonly string[];
  }) => CommandAliasConflictError | CommandAliasTargetError | undefined,
) =>
  Layer.effect(
    CommandRegistry,
    Effect.gen(function* () {
      const landofileService = yield* LandofileService;
      const paths = yield* Effect.serviceOption(PathsService);
      const graph = yield* Effect.serviceOption(PluginContributionGraph);
      const pluginCommandIds = graph._tag === "Some" ? graph.value.commands.map((entry) => entry.id) : [];
      const globalAliases = yield* globalCommandAliasPolicy;
      const cacheOptions = paths._tag === "Some" ? { roots: paths.value.roots } : {};
      return CommandRegistry.of({
        list: Effect.gen(function* () {
          // Direct embedders without host defaults retain ambient discovery at this boundary.
          const env = (yield* HostExecutionDefaults)?.env ?? { ...process.env };
          const cached = yield* readFreshAppCommandCacheForCwd({
            env,
            ...cacheOptions,
            includeScriptInventory: true,
          }).pipe(Effect.catch(() => Effect.succeed(null)));
          if (cached !== null) {
            const error = registrationError({
              app: cached.aliasPolicy,
              global: globalAliases,
              entries: cached.entries,
              pluginIds: pluginCommandIds,
            });
            if (error !== undefined) return yield* Effect.fail(error);
            return toRegisteredCommands(cached.entries);
          }

          const loaded = yield* loadUserLandofile(landofileService, { env });
          const landofile = loaded.document;
          const provenance = provenanceOf(loaded);
          const sourcePath = getLandofileValueSource(provenance, [])?.file ?? loaded.context.appRoot;
          const scripts = yield* discoverScriptsForCwd(yield* discoveryCwd());
          const hasServices = Object.keys(landofile.services ?? {}).length > 0;
          if (hasServices) {
            return [];
          }
          const redaction = yield* Effect.serviceOption(RedactionService);
          const redactor =
            redaction._tag === "Some"
              ? yield* redaction.value.forProfile("secrets", { sourceEnv: env })
              : createRedactor("secrets", { values: collectSecretEnvValues(env) });
          const entries = compileInspectedAppCommands({
            landofile,
            provenance,
            sourcePath,
            toolingSource: (name) => ({
              path: getLandofileValueSource(provenance, ["tooling", name])?.file ?? sourcePath,
              locate: (path) => getLandofileValueSource(provenance, path),
            }),
            inspection: scripts,
            redact: redactor.redactString,
          });
          const error = registrationError({
            app: landofile.commandAliases,
            global: globalAliases,
            entries,
            pluginIds: pluginCommandIds,
          });
          if (error !== undefined) return yield* Effect.fail(error);
          yield* writeAppCommandCache({
            env,
            sourceScripts: fingerprintsFromInspection(scripts),
            landofile,
            provenance,
            entries,
            ...cacheOptions,
          });
          return toRegisteredCommands(entries);
        }).pipe(Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<RegisteredCommand>))),
      });
    }),
  );

export const layer = layerWith(() => undefined);
