import {
  type AppCommandCacheReadResult,
  readAppCommandCacheForCwdDetailed,
} from "@lando/engine/cache/command-index-writer";
import type { CommandAliasPolicy } from "@lando/engine/commands/alias-policy";
import type {
  GraphCommandCandidate,
  PluginContributionGraphShape,
} from "@lando/engine/plugins/contribution-graph";
import { PendingProjectApprovals } from "@lando/engine/project-approval/store";
import { RedactionService } from "@lando/redaction/service";
import { Effect, Exit } from "effect";
import { CliInvocation, type CliInvocationContext } from "../runtime/invocation-context";
import { hasNoBuiltInCollision, isBuiltInNamespaceHead } from "./built-in-command-facts";
import { isHelpTopic, pluginTopicRows } from "./cold-help";
import { type CommandView, buildCommandCatalog, indexCommandView } from "./command-catalog";
import type { AliasPolicyFailure } from "./config-cli-globals";
import { type ResolvedPluginCommandSpec, loadPluginSpec } from "./event-command-target";
import { interruptOnAbort } from "./interrupt-on-abort";
import { type PluginCommandDiagnostic, type PluginMetadata, diagnostic } from "./plugin-command-diagnostic";
import { acquirePluginCommandMetadata } from "./plugin-command-discovery";
import { recordLoadedCommandInputs } from "./plugin-command-inputs-store";
import {
  closestCommandSpellings,
  namespaceHint,
  pluginAliasHint,
  unknownCommandGuidance,
} from "./plugin-command-suggestions";
import { resolvableLandoPaths } from "./resolvable-lando-paths";
import type { HelpTokenResolution } from "./token-resolution";
import { canonicalResolution, tokenResolution } from "./token-resolution";
import { type UnknownCommandGuidance, reservedNameGuidance } from "./unknown-command-error";

export type PluginCommandRow = {
  readonly id: string;
  readonly pluginName: string;
  readonly source: GraphCommandCandidate["source"];
  readonly summary: string;
  readonly descriptor: import("@lando/sdk/schema").CommandContribution;
  readonly tokens?: readonly string[];
  readonly spec?: ResolvedPluginCommandSpec;
  readonly loadError?: PluginCommandDiagnostic;
};
/** A plugin command a token resolved to, and how the token reached it. */
export type ResolvedPluginCommandRow = PluginCommandRow & { readonly resolution: HelpTokenResolution };
export interface PluginCommandListing {
  readonly topics?: ReturnType<typeof pluginTopicRows>;
  readonly rows: readonly PluginCommandRow[];
  readonly metadata: PluginMetadata;
}

export interface PluginCommandCatalogOptions {
  readonly signal?: AbortSignal | undefined;
  readonly acquireGraph?: () => Effect.Effect<PluginContributionGraphShape, unknown>;
  readonly context?: CliInvocationContext | undefined;
  /** The invocation's global alias policy; routing and help layer each app's policy over it. */
  readonly globalAliasPolicy?: CommandAliasPolicy | undefined;
  /** Why the global `commandAliases` can't be trusted, which turns an unknown token into config loading's `ConfigError`. */
  readonly aliasPolicyFailure?: AliasPolicyFailure | undefined;
}

/** One lazy graph and selected-spec memo per invocation, never shared between cwd/policies. */
export const createPluginCommandCatalog = (options: PluginCommandCatalogOptions = {}) => {
  const {
    signal,
    acquireGraph = acquirePluginCommandMetadata,
    globalAliasPolicy,
    aliasPolicyFailure,
  } = options;
  const run = async <A, E>(effect: Effect.Effect<A, E>): Promise<A> => {
    const { context } = options;
    const operation =
      context === undefined
        ? effect
        : effect.pipe(
            Effect.provideService(CliInvocation, context),
            Effect.provideService(PendingProjectApprovals, context.heldProjectApprovals),
          );
    const exit = await Effect.runPromiseExit(interruptOnAbort(operation, signal));
    if (Exit.isFailure(exit)) throw exit.cause;
    return exit.value;
  };
  let acquisition: ReturnType<typeof acquire> | undefined;
  const acquire = () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const result = yield* Effect.result(acquireGraph());
          if (result._tag === "Failure") {
            return { status: "unavailable" as const, ...(yield* diagnostic(result.failure)) };
          }
          return {
            status: "available" as const,
            graph: {
              ...result.success,
              commands: result.success.commands.filter(hasNoBuiltInCollision),
            },
          };
        }).pipe(Effect.provide(RedactionService.layer)),
      ),
    );
  const graph = () => {
    acquisition ??= acquire();
    return acquisition;
  };
  const specs = new Map<string, Promise<PluginCommandRow>>();
  const loaded = new Map<string, GraphCommandCandidate>();
  // A fresh index stays fresh for this invocation; a miss is re-read because a rebuild may follow it.
  let freshRead: Extract<AppCommandCacheReadResult, { readonly status: "fresh" }> | undefined;
  const invocationRoots = () =>
    resolvableLandoPaths(
      { env: options.context?.env ?? process.env, coldConfig: options.context?.coldConfig },
      ["userConfRoot", "userCacheRoot", "userDataRoot"],
    )?.roots;
  const appIndexRead = async (): Promise<AppCommandCacheReadResult | undefined> => {
    if (freshRead !== undefined) return freshRead;
    const { context } = options;
    const env = context?.env ?? process.env;
    const roots = invocationRoots();
    if (roots === undefined) return undefined;
    const receipt = await run(
      readAppCommandCacheForCwdDetailed({
        cwd: context?.cwd ?? process.cwd(),
        env,
        roots,
        cacheRoot: roots.userCacheRoot,
      }),
    );
    if (receipt.status === "fresh") freshRead = receipt;
    return receipt;
  };
  const collisionServices = (token: string) => {
    const collisions = freshRead?.payload.toolingCollisions;
    const name = token.replace(/^app:/, "");
    return collisions !== undefined && Object.hasOwn(collisions, name) ? collisions[name] : undefined;
  };
  const appView = async (): Promise<CommandView> => {
    const receipt = await appIndexRead();
    // Unresolvable roots leave no index and no Landofile to read: the global policy alone names commands.
    if (receipt === undefined || receipt.status === "fresh")
      return indexCommandView(receipt, globalAliasPolicy);
    const { routedIndexView } = await import("./routed-alias-policy");
    return run(routedIndexView(receipt, globalAliasPolicy));
  };
  const index = async (result: Extract<Awaited<ReturnType<typeof graph>>, { status: "available" }>) =>
    buildCommandCatalog(
      result.graph.commands.map((candidate) => ({
        id: candidate.id,
        pluginName: candidate.pluginName,
        source: candidate.source,
        descriptor: candidate.descriptor,
        summary: candidate.descriptor.summary,
      })),
      await appView(),
    );
  // Failed plugin discovery still leaves built-ins and this app's tasks to suggest.
  const suggestionCatalog = async (result: Awaited<ReturnType<typeof graph>>) =>
    result.status === "available" ? index(result) : buildCommandCatalog([], await appView());
  const load = (candidate: GraphCommandCandidate): Promise<PluginCommandRow> => {
    const cached = specs.get(candidate.id);
    if (cached !== undefined) return cached;
    const pending = run(
      Effect.scoped(
        Effect.gen(function* () {
          const result = yield* Effect.result(
            loadPluginSpec(candidate.id, candidate.pluginName, candidate.load, candidate.descriptor),
          );
          if (result._tag === "Success") loaded.set(candidate.id, candidate);
          const identity = {
            id: candidate.id,
            pluginName: candidate.pluginName,
            source: candidate.source,
            descriptor: candidate.descriptor,
          };
          return result._tag === "Success"
            ? { ...identity, summary: result.success.summary, spec: result.success }
            : {
                ...identity,
                summary: candidate.descriptor.summary,
                loadError: yield* diagnostic(result.failure),
              };
        }).pipe(Effect.provide(RedactionService.layer)),
      ),
    );
    specs.set(candidate.id, pending);
    return pending;
  };
  return {
    async recordInputs(spec: ResolvedPluginCommandSpec): Promise<void> {
      const candidate = loaded.get(spec.id);
      const { context } = options;
      if (candidate === undefined || context === undefined) return;
      const { withUserDataInUse } = await import("./command-in-use");
      await run(
        withUserDataInUse(
          recordLoadedCommandInputs(candidate, spec, () => invocationRoots()?.userCacheRoot),
          context,
        ),
      );
    },
    get context() {
      return options.context;
    },
    globalAliasPolicy,
    aliasPolicyFailure,
    async list(namespace?: string): Promise<PluginCommandListing> {
      const result = await graph();
      if (result.status === "unavailable") return { rows: [], metadata: result };
      const catalog = await index(result);
      const rows = catalog.entries.flatMap((entry) =>
        entry.plugin === undefined || (namespace !== undefined && !entry.id.startsWith(`${namespace}:`))
          ? []
          : [{ ...entry.plugin, tokens: entry.tokens }],
      );
      const diagnostics = await run(
        Effect.forEach(
          [...(result.graph.diagnostics ?? []), ...catalog.diagnostics].slice(0, 100),
          diagnostic,
        ).pipe(Effect.provide(RedactionService.layer)),
      );
      return {
        rows,
        topics: pluginTopicRows(
          rows.map((row) => ({ ...row, hidden: row.descriptor.hidden ?? false })),
          result.graph.plugins.map((plugin) => plugin.manifest),
        ),
        metadata: { status: "available", implementation: "discovered", diagnostics },
      };
    },
    async resolve(
      id: string,
    ): Promise<ResolvedPluginCommandRow | { readonly unavailable: PluginCommandDiagnostic } | undefined> {
      const result = await graph();
      if (result.status === "unavailable") {
        const { status: _status, ...unavailable } = result;
        return { unavailable };
      }
      const catalog = await index(result);
      const entry = catalog.resolve(id);
      if (entry?.source !== "plugin") return undefined;
      const candidate = result.graph.commands.find((candidate) => candidate.id === entry.id);
      if (candidate === undefined) return undefined;
      const ownership = catalog.namespace.lookup(id);
      const resolution =
        ownership.kind === "command"
          ? tokenResolution(id, ownership, (await appView()).policy)
          : canonicalResolution(entry.id);
      return { ...(await load(candidate)), tokens: entry.tokens, resolution };
    },
    async topic(token: string) {
      if (isHelpTopic(token) || isBuiltInNamespaceHead(token) || token.includes(":")) return undefined;
      const result = await graph();
      if (result.status === "unavailable") return undefined;
      const owners = new Set(
        (await index(result)).entries
          .filter((entry) => !entry.hidden && entry.plugin !== undefined && entry.id.startsWith(`${token}:`))
          .map((entry) => entry.plugin?.pluginName),
      );
      if (owners.size === 0) return undefined;
      const descriptions = result.graph.plugins
        .filter((plugin) => owners.has(plugin.manifest.name))
        .map((plugin) => plugin.manifest.description);
      return {
        description:
          descriptions.length === 1 && descriptions[0]
            ? descriptions[0]
            : `Commands in the ${token} plugin namespace.`,
      };
    },
    async remediation(token: string): Promise<string | undefined> {
      const head = token.split(":", 1)[0] ?? token;
      if (isHelpTopic(head)) return `Run \`lando help ${head}\` to list commands.`;
      const result = await graph();
      const catalog = result.status === "available" ? await index(result) : undefined;
      return pluginAliasHint(token, catalog) ?? namespaceHint(token, catalog);
    },
    /** Local guidance still applies when plugin discovery fails. */
    async hasLocalGuidance(argv: ReadonlyArray<string>): Promise<boolean> {
      const catalog = await suggestionCatalog(await graph());
      return (
        collisionServices(argv[0] ?? "") !== undefined || closestCommandSpellings(argv, catalog).length > 0
      );
    },
    /** Remediation for a token no command owns: the closest routable spelling first, then topic hints. */
    async unknownCommandGuidance(argv: ReadonlyArray<string>): Promise<UnknownCommandGuidance> {
      const reserved = reservedNameGuidance(argv[0] ?? "");
      if (reserved !== undefined) return reserved;
      const result = await graph();
      const catalog = await suggestionCatalog(result);
      const unavailable =
        result.status === "unavailable"
          ? `Plugin commands could not be listed: ${result.message} ${result.remediation ?? ""}`.trimEnd()
          : undefined;
      const eligibleServices = collisionServices(argv[0] ?? "");
      if (eligibleServices !== undefined)
        return {
          eligibleServices,
          execCommand: catalog.resolve("exec")?.id === "app:exec" ? "exec" : "app:exec",
          ...(unavailable === undefined ? {} : { remediation: unavailable }),
        };
      return unknownCommandGuidance(argv, catalog, unavailable);
    },
  };
};
export type PluginCommandCatalog = ReturnType<typeof createPluginCommandCatalog>;
