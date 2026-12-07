import { ToolingDisabledError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { Effect, Exit, Layer } from "effect";
import { CliInvocation, type CliInvocationContext } from "../runtime/invocation-context";
import { builtInCommandNamespace } from "./built-in-command-facts";
import { resolveBuiltInCommand } from "./built-in-command-registry";
import { printBuiltInHelp } from "./built-in-help-names";
import { isHelpTopic } from "./cold-help-rows";
import { splitCommandTokens } from "./command-tokens";
import { printToolingHelp } from "./compiled-help";
import { activeRendererMode, activeResultFormat, runCompiledCommand } from "./compiled-runtime";
import { renderAliasResolutionFailure } from "./dynamic-tooling";
import { specOwnerPolicy } from "./flag-claims";
import { validateCommandCliFlags } from "./flag-value-validation";
import { isEnvelopeResultFormat } from "./format-flags";
import type { HelpTokenResolution } from "./help-command-descriptor";
import { printHelpCatalogPage, printTopicHelp } from "./help-pages";
import { interruptOnAbort } from "./interrupt-on-abort";
import { type PluginCommandCatalog, createPluginCommandCatalog } from "./plugin-command-catalog";
import { printPluginTopicHelp, tryPluginCommandHelp } from "./plugin-command-help";
import { renderPreCommandFailure } from "./spec/command-boundary";
import { canonicalResolution, tokenResolution } from "./token-resolution";
import { resolveToolingRoute, toolingRouteFailure } from "./tooling-router";
import { unavailableToolingError } from "./tooling-unavailable";
import { aliasPolicyFailureError, unknownCommandError } from "./unknown-command-error";

export const rejectUnknownHelpFlags = async (
  argv: ReadonlyArray<string>,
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
    ...(context === undefined ? {} : { context }),
    preCommand: true,
    usage: true,
  });
  return true;
};

/**
 * Help for `token`. Dispatch that already routed the typed token passes the built-in's canonical id
 * with `typed`, its verdict on the token as typed, so help explains that token, not the id.
 */
export const dispatchHelpTarget = async (
  token: string,
  catalog: PluginCommandCatalog = createPluginCommandCatalog(),
  signal?: AbortSignal,
  typed?: HelpTokenResolution,
): Promise<void> => {
  if (isHelpTopic(token)) return printTopicHelp(token, catalog);
  const helpCommand = resolveBuiltInCommand(token);
  if (helpCommand?.spec.id === token)
    return printBuiltInHelp(helpCommand, catalog, typed ?? canonicalResolution(token));
  const reserved = builtInCommandNamespace().lookup(token);
  if (reserved.kind === "reserved" && reserved.reason === "reserved-name")
    return renderPreCommandFailure({
      ...(catalog.context === undefined ? {} : { context: catalog.context }),
      commandId: "cli:unknown-command",
      error: unknownCommandError(token, await catalog.unknownCommandGuidance([token])),
      rendererMode: activeRendererMode(),
      resultFormat: activeResultFormat(),
      usage: true,
    });
  // Honor catalog context when present; otherwise the CliInvocation Reference default
  // (live getters) remains the direct-embedder fallback — never re-read ambient host env here.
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
      return renderAliasResolutionFailure(resolution.failure, catalog.context);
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
                rendererMode: activeRendererMode(),
                resultFormat: activeResultFormat(),
              });
            case "Ready":
            case "Unavailable": {
              const unavailable = await Effect.runPromise(unavailableToolingError(route));
              if (unavailable !== undefined)
                return renderAliasResolutionFailure(unavailable, catalog.context, route.commandId);
              return printToolingHelp(
                {
                  ...route,
                  id: route.commandId,
                  ...(route._tag === "bun-script" ? { source: route._tag } : {}),
                },
                route,
                catalog.context,
              );
            }
            default:
              return route.availability satisfies never;
          }
        }
        case "built-in":
          return printBuiltInHelp(route.entry, catalog, route.resolution);
        case "plugin":
          await tryPluginCommandHelp(route.token, catalog, route.resolution);
          return;
        case "unknown-tooling":
          break;
        case "cache-miss":
          if (!token.startsWith("app:")) {
            if (await tryPluginCommandHelp(token, catalog)) return;
            if (await catalog.topic(token)) {
              if (isEnvelopeResultFormat(activeResultFormat())) return printHelpCatalogPage(catalog);
              await printPluginTopicHelp(token, catalog);
              return;
            }
          }
          return renderPreCommandFailure({
            ...(catalog.context === undefined ? {} : { context: catalog.context }),
            commandId: route.commandId,
            error: toolingRouteFailure(route),
            rendererMode: activeRendererMode(),
            resultFormat: activeResultFormat(),
          });
        case "not-tooling": {
          if (helpCommand === undefined) break;
          // Routing left a built-in alias to the built-ins, as outside an app with no global policy.
          const ownership = builtInCommandNamespace(catalog.globalAliasPolicy).lookup(token);
          return printBuiltInHelp(
            helpCommand,
            catalog,
            ownership.kind === "command"
              ? tokenResolution(token, ownership, catalog.globalAliasPolicy)
              : { typed: token, kind: "alias", fixed: false },
          );
        }
        case "alias-disabled":
          return renderPreCommandFailure({
            ...(catalog.context === undefined ? {} : { context: catalog.context }),
            commandId: "cli:unknown-command",
            error: unknownCommandError(token),
            rendererMode: activeRendererMode(),
            resultFormat: activeResultFormat(),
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
  if (await tryPluginCommandHelp(token, catalog)) return;
  if (await catalog.topic(token)) {
    if (isEnvelopeResultFormat(activeResultFormat())) return printHelpCatalogPage(catalog);
    await printPluginTopicHelp(token, catalog);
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
    rendererMode: activeRendererMode(),
    resultFormat: activeResultFormat(),
    usage: aliasFailure === undefined,
  });
};
