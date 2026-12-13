import type { CommandAliasPolicy } from "@lando/engine/commands/alias-policy";
import { ToolingDisabledError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { Effect, Exit, Layer } from "effect";
import {
  CliInvocation,
  type CliInvocationContext,
  processInvocationContext,
} from "../runtime/invocation-context";
import { builtInCommandNamespace } from "./built-in-command-facts";
import { type BuiltInCommandEntry, resolveBuiltInCommand } from "./built-in-command-registry";
import {
  type ToolingHelpEntry,
  commandHelpInput,
  renderCommandHelp,
  renderToolingHelp,
  toolingHelpFields,
} from "./cli-help";
import {
  type HelpTopic,
  builtInCommandNames,
  isHelpTopic,
  renderColdAllHelp,
  renderColdRootHelp,
  renderColdTopicHelp,
  renderPluginTopicHelp,
  typeableName,
} from "./cold-help";
import { invocationColorMode } from "./color-selection";
import { type CommandView, buildCommandCatalog, indexCommandView } from "./command-catalog";
import { validateCommandCliFlags } from "./command-input";
import { emitResultLine, runCompiledCommand } from "./compiled-runtime";
import { renderAliasResolutionFailure } from "./dynamic-tooling";
import { commandResultFormats, isEnvelopeResultFormat } from "./format-flags";
import {
  printHelpCatalogJson,
  printMachineHelpTarget,
  redactHelpText,
  thisAppHelpRows,
} from "./help-catalog";
import { shouldStyleHelp } from "./help-style";
import { interruptOnAbort } from "./interrupt-on-abort";
import { landoFlagsForPolicy, specOwnerPolicy, splitCommandTokens, toolingPolicy } from "./invocation-parse";
import { type CliOutputSelection, DEFAULT_CLI_OUTPUT_SELECTION } from "./invocation-selections";
import {
  type PluginCommandCatalog,
  type PluginCommandListing,
  createPluginCommandCatalog,
} from "./plugin-command-catalog";
import type { PluginCommandDiagnostic } from "./plugin-command-diagnostic";
import { pluginFlagDefinitions } from "./plugin-flag-definitions";
import { renderPluginOwnedCommandHelp } from "./plugin-owned-command-input";
import { routedIndexView } from "./routed-alias-policy";
import { renderPreCommandFailure } from "./spec/command-boundary";
import { formatFlagDefsForCommand } from "./spec/format-capabilities";
import {
  type HelpTokenResolution,
  canonicalResolution,
  resolutionLine,
  tokenResolution,
} from "./token-resolution";
import { type ToolingMetadataStatus, toolingMetadataStatus } from "./tooling-cache-status";
import { readCliAppCommandCache } from "./tooling-command-cache";
import {
  type BuiltInReach,
  type RoutedAliasPolicy,
  type ToolingReach,
  spellingsRoutedWithoutIndex,
} from "./tooling-route";
import { resolveToolingRoute, toolingRouteFailure } from "./tooling-router";
import { unavailableToolingError } from "./tooling-unavailable";
import { aliasPolicyFailureError, unknownCommandError } from "./unknown-command-error";

const indexReceipt = (cwd: string) =>
  readCliAppCommandCache({ cwd, rebuild: false }).pipe(Effect.catch(() => Effect.succeed(null)));

/**
 * The policy a host-proxy call routes by, the index's fresh or last known app layer over the global
 * policy, for its help, which like its routing never reads the Landofile.
 */
export const hostProxyAliasPolicy = async (
  context: CliInvocationContext,
  globalPolicy: CommandAliasPolicy | undefined,
): Promise<RoutedAliasPolicy> => {
  const read = Effect.map(
    indexReceipt(context.cwd),
    (receipt) => indexCommandView(receipt, globalPolicy).policy,
  );
  return { policy: await Effect.runPromise(read.pipe(Effect.provideService(CliInvocation, context))) };
};

export const builtInHelpNames = Effect.fnUntraced(function* (
  commandId: string,
  globalPolicy: CommandAliasPolicy | undefined,
  routed: RoutedAliasPolicy | undefined,
) {
  if (routed !== undefined) return builtInCommandNames(commandId, routed.policy);
  const reserved = builtInCommandNamespace()
    .command("built-in", commandId)
    ?.spellings.some((spelling) => spelling.kind === "reserved");
  if (reserved === true) return builtInCommandNames(commandId, globalPolicy);
  const receipt = yield* indexReceipt((yield* CliInvocation).cwd);
  const view = yield* routedIndexView(receipt, globalPolicy);
  return builtInCommandNames(commandId, view.policy);
});

const readHelpCache = async (catalog: PluginCommandCatalog, selections: CliOutputSelection) => {
  const context = catalog.context;
  const operation = Effect.result(readCliAppCommandCache({ includeScriptInventory: true }));
  const exit = await Effect.runPromiseExit(
    context === undefined ? operation : operation.pipe(Effect.provideService(CliInvocation, context)),
  );
  if (Exit.isFailure(exit)) throw exit.cause;
  const result = exit.value;
  switch (result._tag) {
    case "Failure":
      await renderAliasResolutionFailure(result.failure, context, "cli:alias-resolution", selections);
      return undefined;
    case "Success": {
      const receipt = result.success;
      const view = routedIndexView(receipt, catalog.globalAliasPolicy);
      return {
        app: receipt.status === "fresh",
        view: await Effect.runPromise(
          context === undefined ? view : view.pipe(Effect.provideService(CliInvocation, context)),
        ),
        toolingMetadata: toolingMetadataStatus(receipt),
      };
    }
    default:
      return result satisfies never;
  }
};

const pluginRowsForView = (
  rows: PluginCommandListing["rows"],
  view: CommandView,
  metadata: ToolingMetadataStatus,
): PluginCommandListing["rows"] =>
  buildCommandCatalog(rows, view).entries.flatMap((entry) => {
    const tokens = spellingsRoutedWithoutIndex(entry.tokens, metadata, rows, view.policy);
    return entry.plugin === undefined || entry.hidden || tokens.length === 0
      ? []
      : [{ ...entry.plugin, tokens }];
  });

export const pluginHelpRows = (rows: PluginCommandListing["rows"]) =>
  rows
    .filter((row) => row.descriptor.hidden !== true)
    .map((row) => ({
      canonicalId: row.id,
      ...typeableName({
        canonicalId: row.id,
        builtInAliases: row.tokens?.filter((token) => token !== row.id) ?? [],
      }),
      summary: row.summary,
    }));

const pluginConflictNotice = (diagnostics: readonly { readonly message: string }[]): string => {
  const shown = diagnostics.slice(0, 3).map((diagnostic) => `  ${diagnostic.message}`);
  const more = diagnostics.length - shown.length;
  return [
    "Plugin command conflicts:",
    ...shown,
    ...(more > 0 ? [`  ...and ${more} more. Run \`lando help --format=json\` for details.`] : []),
  ].join("\n");
};

const coldHelpStyle = (catalog: PluginCommandCatalog, selections: CliOutputSelection) => ({
  style: shouldStyleHelp({
    isTTY: catalog.context?.io.stdoutIsTTY === true,
    colorMode: invocationColorMode(catalog.context),
    rendererMode: selections.rendererMode,
  }),
});

export const printCommandHelp = (
  entry: BuiltInCommandEntry,
  reach: ToolingReach,
  context: CliInvocationContext = processInvocationContext(),
  selections: CliOutputSelection = DEFAULT_CLI_OUTPUT_SELECTION,
): Promise<void> => {
  const { names, resolution } = reach;
  const format = selections.resultFormat;
  if (isEnvelopeResultFormat(format)) {
    return printMachineHelpTarget(
      {
        canonicalId: entry.id,
        typeable: names.primary,
        extras: [...names.extras],
        summary: entry.meta.summary,
        source: "built-in",
        advertisedFormats: [...commandResultFormats(entry.meta)],
        input: commandHelpInput(entry.meta),
        ...(entry.meta.examples === undefined ? {} : { examples: entry.meta.examples }),
        landoFlags: landoFlagsForPolicy(specOwnerPolicy(entry.meta, formatFlagDefsForCommand(entry.meta))),
        resolution,
      },
      format,
      context,
      selections.rendererMode,
    );
  }
  return emitResultLine(
    renderCommandHelp(entry.meta, names, {
      styled: shouldStyleHelp({
        isTTY: context.io.stdoutIsTTY === true,
        colorMode: invocationColorMode(context),
        rendererMode: selections.rendererMode,
      }),
      resolution: resolutionLine(resolution, { id: entry.id, source: "built-in" }),
    }),
    context,
    selections.rendererMode,
  );
};

export const printBuiltInHelp = async (
  entry: BuiltInCommandEntry,
  catalog: PluginCommandCatalog,
  { resolution, routedPolicy }: BuiltInReach,
  selections: CliOutputSelection = DEFAULT_CLI_OUTPUT_SELECTION,
) => {
  const names = builtInHelpNames(entry.id, catalog.globalAliasPolicy, routedPolicy);
  const resolved = await Effect.runPromise(
    catalog.context === undefined ? names : names.pipe(Effect.provideService(CliInvocation, catalog.context)),
  );
  return printCommandHelp(entry, { names: resolved, resolution }, catalog.context, selections);
};

export const printToolingHelp = (
  entry: ToolingHelpEntry,
  reach: ToolingReach,
  context: CliInvocationContext = processInvocationContext(),
  selections: CliOutputSelection = DEFAULT_CLI_OUTPUT_SELECTION,
): Promise<void> => {
  const { names, resolution } = reach;
  const availability = entry.availability;
  let policy: ReturnType<typeof toolingPolicy>;
  switch (availability._tag) {
    case "Ready":
      policy = toolingPolicy(availability.input, availability.wrapper === true ? { wrapper: true } : {});
      break;
    case "Disabled":
      policy = toolingPolicy(undefined, { disabled: true });
      break;
    case "Unavailable":
      policy = toolingPolicy(undefined, {});
      break;
    default:
      return availability satisfies never;
  }
  const format = selections.resultFormat;
  if (isEnvelopeResultFormat(format)) {
    return printMachineHelpTarget(
      {
        canonicalId: entry.id,
        typeable: names.primary,
        extras: [...names.extras],
        summary: entry.summary,
        source: "tooling",
        ...toolingHelpFields(availability),
        landoFlags: landoFlagsForPolicy(policy),
        resolution,
      },
      format,
      context,
      selections.rendererMode,
    );
  }
  return redactHelpText(
    renderToolingHelp(entry, {
      styled: shouldStyleHelp({
        isTTY: context.io.stdoutIsTTY === true,
        colorMode: invocationColorMode(context),
        rendererMode: selections.rendererMode,
      }),
      names,
      resolution: resolutionLine(resolution, { id: entry.id, source: "tooling" }),
    }),
    context,
  ).then((text) => emitResultLine(text, context, selections.rendererMode));
};

const renderHelpFailure = (
  error: PluginCommandDiagnostic,
  selections: CliOutputSelection,
  context?: CliInvocationContext,
): Promise<void> =>
  renderPreCommandFailure({
    ...(context === undefined ? {} : { context }),
    commandId: "cli:help",
    error,
    rendererMode: selections.rendererMode,
    resultFormat: selections.resultFormat,
  });

export const tryPluginCommandHelp = async (
  token: string,
  catalog: PluginCommandCatalog,
  resolution?: HelpTokenResolution,
  selections: CliOutputSelection = DEFAULT_CLI_OUTPUT_SELECTION,
): Promise<boolean> => {
  const row = await catalog.resolve(token);
  if (row === undefined) return false;
  if ("unavailable" in row) {
    if (!token.includes(":") || (await catalog.hasCloseSpelling([token]))) return false;
    await renderHelpFailure(row.unavailable, selections, catalog.context);
    return true;
  }
  if (row.loadError !== undefined) {
    await renderHelpFailure(row.loadError, selections, catalog.context);
    return true;
  }
  const spec = row.spec;
  if (spec === undefined) return false;
  const aliases = row.tokens?.filter((entryToken) => entryToken !== row.id) ?? [];
  const name = typeableName({ canonicalId: row.id, builtInAliases: aliases });
  const definitions = pluginFlagDefinitions(spec);
  const reached = resolution ?? row.resolution;
  const format = selections.resultFormat;
  if (isEnvelopeResultFormat(format)) {
    await printMachineHelpTarget(
      {
        canonicalId: row.id,
        typeable: name.primary,
        extras: name.extras,
        summary: row.summary,
        source: "plugin",
        advertisedFormats: [...commandResultFormats(spec)],
        plugin: row.pluginName,
        provenance: row.source,
        implementation: "validated",
        input: commandHelpInput(spec, definitions),
        landoFlags: landoFlagsForPolicy(specOwnerPolicy(spec, definitions)),
        resolution: reached,
      },
      format,
      catalog.context,
      selections.rendererMode,
    );
  } else {
    await emitResultLine(
      await redactHelpText(
        renderPluginOwnedCommandHelp(spec, {
          aliases,
          resolution: resolutionLine(reached, { id: row.id, source: "plugin" }),
          styled: shouldStyleHelp({
            isTTY: catalog.context?.io.stdoutIsTTY === true,
            colorMode: invocationColorMode(catalog.context),
            rendererMode: selections.rendererMode,
          }),
        }),
        catalog.context,
      ),
      catalog.context,
      selections.rendererMode,
    );
  }
  return true;
};

export const printPluginTopicHelp = async (
  token: string,
  catalog: PluginCommandCatalog,
  selections: CliOutputSelection = DEFAULT_CLI_OUTPUT_SELECTION,
): Promise<boolean> => {
  const topic = await catalog.topic(token);
  if (topic === undefined) return false;
  const listing = await catalog.list(token);
  await emitResultLine(
    await redactHelpText(
      renderPluginTopicHelp(token, topic.description, pluginHelpRows(listing.rows), {
        style: shouldStyleHelp({
          isTTY: catalog.context?.io.stdoutIsTTY === true,
          colorMode: invocationColorMode(catalog.context),
          rendererMode: selections.rendererMode,
        }),
      }),
      catalog.context,
    ),
    catalog.context,
    selections.rendererMode,
  );
  return true;
};

export const printHelpCatalogPage = async (
  catalog: PluginCommandCatalog = createPluginCommandCatalog(),
  selections: CliOutputSelection = DEFAULT_CLI_OUTPUT_SELECTION,
): Promise<void> => {
  const result = await readHelpCache(catalog, selections);
  if (result === undefined) return;
  const format = selections.resultFormat;
  await printHelpCatalogJson(
    result.view,
    isEnvelopeResultFormat(format) ? format : "json",
    result.toolingMetadata,
    await catalog.list(),
    catalog.context,
    selections.rendererMode,
  );
};

export const printAllHelp = async (
  catalog: PluginCommandCatalog = createPluginCommandCatalog(),
  selections: CliOutputSelection = DEFAULT_CLI_OUTPUT_SELECTION,
): Promise<void> => {
  if (isEnvelopeResultFormat(selections.resultFormat)) return printHelpCatalogPage(catalog, selections);
  const result = await readHelpCache(catalog, selections);
  if (result === undefined) return;
  const { app, view, toolingMetadata } = result;
  const plugins = await catalog.list();
  await emitResultLine(
    await redactHelpText(
      renderColdAllHelp({
        ...coldHelpStyle(catalog, selections),
        thisAppRows: app ? thisAppHelpRows(view, plugins.rows) : [],
        pluginRows: pluginHelpRows(pluginRowsForView(plugins.rows, view, toolingMetadata)),
        ...(plugins.metadata.status === "unavailable"
          ? {
              pluginNotice: `Plugin commands unavailable: ${plugins.metadata.message} ${plugins.metadata.remediation ?? ""}`,
            }
          : (plugins.metadata.diagnostics?.length ?? 0) > 0
            ? { pluginNotice: pluginConflictNotice(plugins.metadata.diagnostics ?? []) }
            : {}),
        ...(view.policy === undefined ? {} : { aliasPolicy: view.policy }),
      }),
      catalog.context,
      toolingMetadata,
    ),
    catalog.context,
    selections.rendererMode,
  );
};

export const printTopicHelp = async (
  topic: HelpTopic,
  catalog: PluginCommandCatalog,
  selections: CliOutputSelection = DEFAULT_CLI_OUTPUT_SELECTION,
): Promise<void> => {
  if (isEnvelopeResultFormat(selections.resultFormat)) return printHelpCatalogPage(catalog, selections);
  const result = await readHelpCache(catalog, selections);
  if (result === undefined) return;
  const { view } = result;
  await emitResultLine(
    renderColdTopicHelp(topic, {
      ...coldHelpStyle(catalog, selections),
      ...(view.policy === undefined ? {} : { aliasPolicy: view.policy }),
    }),
    catalog.context,
    selections.rendererMode,
  );
};

export const printRootHelpPage = async (
  catalog: PluginCommandCatalog = createPluginCommandCatalog(),
  selections: CliOutputSelection = DEFAULT_CLI_OUTPUT_SELECTION,
): Promise<void> => {
  if (isEnvelopeResultFormat(selections.resultFormat)) return printHelpCatalogPage(catalog, selections);
  const result = await readHelpCache(catalog, selections);
  if (result === undefined) return;
  const { app, view, toolingMetadata } = result;
  const plugins = await catalog.list();
  await emitResultLine(
    await redactHelpText(
      renderColdRootHelp(undefined, {
        ...coldHelpStyle(catalog, selections),
        thisAppRows: app ? thisAppHelpRows(view, plugins.rows) : [],
        ...(plugins.topics === undefined ? {} : { pluginTopics: plugins.topics }),
        ...(view.policy === undefined ? {} : { aliasPolicy: view.policy }),
      }),
      catalog.context,
      toolingMetadata,
    ),
    catalog.context,
    selections.rendererMode,
  );
};

export const rejectUnknownHelpFlags = async (
  argv: ReadonlyArray<string>,
  selections: CliOutputSelection = DEFAULT_CLI_OUTPUT_SELECTION,
  context?: CliInvocationContext,
): Promise<boolean> => {
  const definitions = { all: { type: "boolean" }, help: { type: "boolean", char: "h" } };
  // Dispatch keeps help's tokens verbatim. Its own validator still accepts `help -hh`.
  const flagError = validateCommandCliFlags({
    tokens: splitCommandTokens(argv, specOwnerPolicy({ id: "cli:help" }, definitions), "none").command,
    definitions,
    allowUnknownFlags: false,
  });
  if (flagError === undefined) return false;
  await runCompiledCommand(Effect.fail(flagError), Layer.empty, () => undefined, {
    commandId: "cli:help",
    selections,
    ...(context === undefined ? {} : { context }),
    preCommand: true,
    usage: true,
  });
  return true;
};

export const dispatchHelpTarget = async (
  token: string,
  catalog: PluginCommandCatalog = createPluginCommandCatalog(),
  signal?: AbortSignal,
  routed?: BuiltInReach,
  selections: CliOutputSelection = DEFAULT_CLI_OUTPUT_SELECTION,
): Promise<void> => {
  if (isHelpTopic(token)) return printTopicHelp(token, catalog, selections);
  const helpCommand = resolveBuiltInCommand(token);
  if (helpCommand?.id === token)
    return printBuiltInHelp(
      helpCommand,
      catalog,
      routed ?? { resolution: canonicalResolution(token) },
      selections,
    );
  const reserved = builtInCommandNamespace().lookup(token);
  if (reserved.kind === "reserved" && reserved.reason === "reserved-name")
    return renderPreCommandFailure({
      ...(catalog.context === undefined ? {} : { context: catalog.context }),
      commandId: "cli:unknown-command",
      error: unknownCommandError(token, await catalog.unknownCommandGuidance([token])),
      rendererMode: selections.rendererMode,
      resultFormat: selections.resultFormat,
      usage: true,
    });
  const resolve = interruptOnAbort(Effect.result(resolveToolingRoute(token, { catalog })), signal);
  const resolutionExit = await Effect.runPromiseExit(
    catalog.context === undefined
      ? resolve
      : resolve.pipe(Effect.provideService(CliInvocation, catalog.context)),
  );
  if (Exit.isFailure(resolutionExit)) throw resolutionExit.cause;
  const resolution = resolutionExit.value;
  switch (resolution._tag) {
    case "Failure":
      return renderAliasResolutionFailure(
        resolution.failure,
        catalog.context,
        "cli:alias-resolution",
        selections,
      );
    case "Success": {
      const route = resolution.success;
      switch (route._tag) {
        case "tooling":
        case "bun-script": {
          switch (route.availability._tag) {
            case "Disabled":
              return renderPreCommandFailure({
                ...(catalog.context === undefined ? {} : { context: catalog.context }),
                commandId: route.commandId,
                error: new ToolingDisabledError({
                  message: `Tooling command ${escapeDiagnosticText(route.commandId)} is disabled.`,
                  tool: route.name,
                  source: route.availability.source,
                  remediation: "Enable this task in the app's tooling definition before running it.",
                }),
                rendererMode: selections.rendererMode,
                resultFormat: selections.resultFormat,
              });
            case "Ready":
            case "Unavailable": {
              const unavailable = await Effect.runPromise(unavailableToolingError(route));
              if (unavailable !== undefined)
                return renderAliasResolutionFailure(
                  unavailable,
                  catalog.context,
                  route.commandId,
                  selections,
                );
              return printToolingHelp(
                {
                  ...route,
                  id: route.commandId,
                  ...(route._tag === "bun-script" ? { source: route._tag } : {}),
                },
                route,
                catalog.context,
                selections,
              );
            }
            default:
              return route.availability satisfies never;
          }
        }
        case "built-in":
          return printBuiltInHelp(route.entry, catalog, route, selections);
        case "plugin":
          await tryPluginCommandHelp(route.token, catalog, route.resolution, selections);
          return;
        case "unknown-tooling":
          break;
        case "cache-miss":
          return renderPreCommandFailure({
            ...(catalog.context === undefined ? {} : { context: catalog.context }),
            commandId: route.commandId,
            error: toolingRouteFailure(route),
            rendererMode: selections.rendererMode,
            resultFormat: selections.resultFormat,
          });
        case "not-tooling": {
          if (helpCommand === undefined) break;
          const ownership = builtInCommandNamespace(catalog.globalAliasPolicy).lookup(token);
          return printBuiltInHelp(
            helpCommand,
            catalog,
            {
              resolution:
                ownership.kind === "command"
                  ? tokenResolution(token, ownership, catalog.globalAliasPolicy)
                  : { typed: token, kind: "alias", fixed: false },
            },
            selections,
          );
        }
        case "alias-disabled":
          return renderPreCommandFailure({
            ...(catalog.context === undefined ? {} : { context: catalog.context }),
            commandId: "cli:unknown-command",
            error: unknownCommandError(token),
            rendererMode: selections.rendererMode,
            resultFormat: selections.resultFormat,
            usage: true,
          });
        default:
          route satisfies never;
      }
      break;
    }
    default:
      resolution satisfies never;
  }
  if (await tryPluginCommandHelp(token, catalog, undefined, selections)) return;
  if (await catalog.topic(token)) {
    if (isEnvelopeResultFormat(selections.resultFormat)) return printHelpCatalogPage(catalog, selections);
    await printPluginTopicHelp(token, catalog, selections);
    return;
  }
  const aliasFailure = catalog.aliasPolicyFailure;
  await renderPreCommandFailure({
    ...(catalog.context === undefined ? {} : { context: catalog.context }),
    commandId: "cli:unknown-command",
    error:
      aliasFailure === undefined
        ? unknownCommandError(token, await catalog.unknownCommandGuidance([token]))
        : aliasPolicyFailureError(aliasFailure),
    rendererMode: selections.rendererMode,
    resultFormat: selections.resultFormat,
    usage: aliasFailure === undefined,
  });
};
