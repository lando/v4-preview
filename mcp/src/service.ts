import type { BuiltInCommandFacts } from "@lando/engine/commands/ownership";
import { withAppDiscovery } from "@lando/landofile/operation-discovery";
import { RedactionService } from "@lando/redaction/service";
import type { McpTransportError } from "@lando/sdk/errors";
import type { LandoEvent } from "@lando/sdk/events";
import type { McpCatalog, McpCatalogOptions, McpServeOptions } from "@lando/sdk/schema";
import { EventService } from "@lando/sdk/services";
import { Context, Effect, Layer, Option } from "effect";
import type { Stdio } from "effect/Stdio";
import { filterMcpDefaultAllowlist } from "./allowlist";
import {
  type McpAppGeneration,
  type McpAppGenerationFailure,
  type McpAppGenerationsSource,
  generationEntries,
} from "./apps";
import {
  type McpAllowPolicy,
  type McpOwnershipFacts,
  computeEffectiveAllowlist,
  isMcpEntryAuthorized,
  makeMcpAllowPolicy,
  selectMcpOwners,
  toDescriptor,
} from "./catalog";
import type { McpDiagnostic, McpToolingCatalog } from "./diagnostics";
import { type MemoryPressureLevel, handleMemoryPressure } from "./memory-pressure";
import { McpCommandExecutor } from "./port";
import type { McpCommandEntry } from "./registry";
import type { McpResourceEntry } from "./resources";
import { serveSession } from "./session";

export {
  McpDiagnostic,
  McpDiagnostics,
  type McpToolingCatalog,
  boundDiagnostics,
  pluginDiagnostics,
} from "./diagnostics";

export type { McpResourceEntry } from "./resources";
export { DEFAULT_MCP_MAX_CONCURRENT } from "./stdio-limits";

export interface McpRuntimeConfigShape {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  /**
   * The host dispatcher's built-in ids and aliases. A plugin command whose id spells one of them is
   * never a tool and never callable, whether or not a built-in entry is served for that id.
   */
  readonly builtInCommands: BuiltInCommandFacts;
  readonly commandEntries: ReadonlyArray<Extract<McpCommandEntry, { readonly kind: "command" }>>;
  readonly toolingEntries?: ReadonlyArray<Extract<McpCommandEntry, { readonly kind: "tooling" }>>;
  readonly toolingUnavailable?: readonly McpDiagnostic[];
  /** Every task id the app's index holds, including internal and disabled ones (see `McpToolingCatalog`). */
  readonly toolingClaims?: readonly string[];
  readonly toolingCatalog?: (generation: McpAppGeneration) => Effect.Effect<McpToolingCatalog, unknown>;
  readonly defaultAllowlist: ReadonlyArray<string>;
  readonly resources?: ReadonlyArray<McpResourceEntry>;
  readonly version?: string;
  /**
   * Per-app contribution generations, opened once per session. `commandEntries` holds only
   * session-wide owners (built-ins); every call runs in its target app's generation, and plugin
   * command owners come from that generation.
   */
  readonly apps: McpAppGenerationsSource;
}

/** Catalog inputs: the `--list` options plus the directory whose app contributes plugin tools. */
export type McpServiceCatalogOptions = McpCatalogOptions & { readonly cwd?: string };

/** Session-wide owners for `options`, built-ins first; tooling entries only when tooling is on. */
const sessionEntries = (
  config: McpRuntimeConfigShape,
  options: McpCatalogOptions | undefined,
): ReadonlyArray<McpCommandEntry> =>
  options?.tooling === true
    ? [...config.commandEntries, ...(config.toolingEntries ?? [])]
    : config.commandEntries;

const sessionAllowPolicy = (
  config: McpRuntimeConfigShape,
  options: McpCatalogOptions | undefined,
): McpAllowPolicy =>
  makeMcpAllowPolicy({
    defaults: config.defaultAllowlist,
    allow: options?.allow,
    deny: options?.deny,
  });

/** Ownership facts for `options`: indexed tasks claim their ids only when tooling is on. */
const sessionOwnership = (
  config: McpRuntimeConfigShape,
  options: McpCatalogOptions | undefined,
): McpOwnershipFacts => ({
  builtInCommands: config.builtInCommands,
  toolingClaims: options?.tooling === true ? (config.toolingClaims ?? []) : [],
});

const catalogOf = (
  entries: ReadonlyArray<McpCommandEntry>,
  ownership: McpOwnershipFacts,
  policy: McpAllowPolicy,
): McpCatalog => ({
  tools: selectMcpOwners(entries, ownership)
    .filter((entry) => isMcpEntryAuthorized(policy, entry))
    .map((entry) => toDescriptor(entry.spec))
    .sort((left, right) => left.toolId.localeCompare(right.toolId)),
});

export class McpRuntimeConfig extends Context.Service<McpRuntimeConfig, McpRuntimeConfigShape>()(
  "@lando/mcp/McpRuntimeConfig",
) {}

export interface McpServiceShape {
  readonly serve: (options: McpServeOptions) => Effect.Effect<void, McpTransportError, Stdio>;
  /** The catalog for one app: session-wide owners plus the plugin owners `cwd`'s app selects. */
  readonly catalog: (
    options?: McpServiceCatalogOptions,
  ) => Effect.Effect<McpCatalog, McpAppGenerationFailure>;
  readonly handleMemoryPressure: (level: MemoryPressureLevel) => void;
}

export class McpService extends Context.Service<McpService, McpServiceShape>()("@lando/mcp/McpService") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const config = yield* McpRuntimeConfig;
      const sourceEnv = { ...config.env };
      const redaction = yield* RedactionService;
      const executor = yield* McpCommandExecutor;
      const events = yield* Effect.serviceOption(EventService);
      // Keyed by generation identity, so two apps (or a superseded selection) never share a catalog.
      let generationCatalogs = new WeakMap<McpAppGeneration, Map<string, McpCatalog>>();
      const publish: ((event: LandoEvent) => Effect.Effect<void>) | undefined = Option.isSome(events)
        ? (event) => events.value.publish(event).pipe(Effect.ignore)
        : undefined;
      const catalog: McpServiceShape["catalog"] = Effect.fn("McpService.catalog")(function* (
        catalogOptions?: McpServiceCatalogOptions,
      ) {
        const { cwd, ...options } = catalogOptions ?? {};
        const key = JSON.stringify(options);
        const entries = sessionEntries(config, options);
        const policy = sessionAllowPolicy(config, options);
        const directory = cwd ?? config.cwd;
        const generation = yield* withAppDiscovery(
          directory,
          Effect.scoped(Effect.flatMap(config.apps, (apps) => apps.acquire(directory))),
        );
        const sessionIds = new Set(entries.map((entry) => entry.spec.id));
        return yield* Effect.sync(() => {
          const cache = generationCatalogs.get(generation) ?? new Map<string, McpCatalog>();
          generationCatalogs.set(generation, cache);
          const hit = cache.get(key);
          if (hit !== undefined) return hit;
          const value = catalogOf(
            [...entries, ...generationEntries(generation, sessionIds)],
            sessionOwnership(config, options),
            policy,
          );
          cache.set(key, value);
          return value;
        });
      });
      const onMemoryPressure = (level: MemoryPressureLevel) =>
        handleMemoryPressure(level, {
          dropCaches: () => {
            generationCatalogs = new WeakMap();
          },
          closeIdleSockets: () => {},
        });
      const serve = Effect.fn("McpService.serve")(function* (options: McpServeOptions) {
        const resultRedactor = (tokens: ReadonlyArray<string>) =>
          redaction.forProfile("secrets", { sourceEnv, authoritativeTokens: tokens });
        const redactor = yield* resultRedactor([]);
        const bodyRedactor = yield* redaction.forProfile("secrets", {
          sourceEnv,
          excludeWholeTokenValues: true,
        });
        const payloadValues = yield* redaction.payloadValues({ sourceEnv });
        const policy = sessionAllowPolicy(config, options);
        const allowlist = computeEffectiveAllowlist({
          defaults: filterMcpDefaultAllowlist(config.defaultAllowlist, config.commandEntries),
          allow: [...policy.allow],
          deny: [...policy.deny],
        });
        const entries = sessionEntries(config, options);
        yield* serveSession({
          config,
          options,
          entries,
          policy,
          executor,
          redactor,
          bodyRedactor,
          payloadValues,
          handleMemoryPressure: onMemoryPressure,
          deps: {
            registry: new Map(
              selectMcpOwners(entries, sessionOwnership(config, options)).map((entry) => [
                entry.spec.id,
                entry,
              ]),
            ),
            effective: allowlist.ids,
            allowlistSource: options.tooling === true ? `${allowlist.source}+tooling` : allowlist.source,
            redactor,
            resultRedactor,
            ...(publish === undefined ? {} : { publish }),
          },
        }).pipe(Effect.provideService(RedactionService, redaction));
      });
      return McpService.of({ serve, catalog, handleMemoryPressure: onMemoryPressure });
    }),
  );
}
