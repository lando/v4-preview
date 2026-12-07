import type { CliInvocationContext } from "../runtime/invocation-context";
import { renderPluginTopicHelp } from "./cold-path-output";
import { invocationColorMode } from "./color-selection";
import { activeRendererMode, activeResultFormat, emitResultLine } from "./compiled-runtime";
import { landoFlagsForPolicy, specOwnerPolicy } from "./flag-claims";
import { commandResultFormats, isEnvelopeResultFormat } from "./format-flags";
import type { HelpTokenResolution } from "./help-command-descriptor";
import { commandHelpInput } from "./help-command-input";
import { typeableName } from "./help-names";
import { redactHelpText } from "./help-redaction";
import { shouldStyleHelp } from "./help-style";
import { printMachineHelpTarget } from "./help-target";
import type { PluginCommandCatalog } from "./plugin-command-catalog";
import type { PluginCommandDiagnostic } from "./plugin-command-diagnostic";
import { pluginFlagDefinitions } from "./plugin-flag-definitions";
import { renderPluginOwnedCommandHelp } from "./plugin-owned-command-input";
import { renderPreCommandFailure } from "./spec/command-boundary";
import { resolutionLine } from "./token-resolution";

const renderHelpFailure = (error: PluginCommandDiagnostic, context?: CliInvocationContext): Promise<void> =>
  renderPreCommandFailure({
    ...(context === undefined ? {} : { context }),
    commandId: "cli:help",
    error,
    rendererMode: activeRendererMode(),
    resultFormat: activeResultFormat(),
  });

/**
 * Help for the plugin command `token` loads. `resolution` is routing's verdict on the typed token when
 * routing chose the command, which may have replaced the token; otherwise the plugin catalog's own.
 */
export const tryPluginCommandHelp = async (
  token: string,
  catalog: PluginCommandCatalog,
  resolution?: HelpTokenResolution,
): Promise<boolean> => {
  const row = await catalog.resolve(token);
  if (row === undefined) return false;
  if ("unavailable" in row) {
    // Unavailable discovery can only explain a colon-form token that no other command is spelled close to.
    if (!token.includes(":") || (await catalog.hasCloseSpelling([token]))) return false;
    await renderHelpFailure(row.unavailable, catalog.context);
    return true;
  }
  if (row.loadError !== undefined) {
    await renderHelpFailure(row.loadError, catalog.context);
    return true;
  }
  const spec = row.spec;
  if (spec === undefined) return false;
  const aliases = row.tokens?.filter((token) => token !== row.id) ?? [];
  const name = typeableName({ canonicalId: row.id, builtInAliases: aliases });
  const definitions = pluginFlagDefinitions(spec);
  const reached = resolution ?? row.resolution;
  const format = activeResultFormat();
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
            rendererMode: activeRendererMode(),
          }),
        }),
        catalog.context,
      ),
      catalog.context,
    );
  }
  return true;
};

export const pluginHelpRows = (rows: Awaited<ReturnType<PluginCommandCatalog["list"]>>["rows"]) =>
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

export const printPluginTopicHelp = async (
  token: string,
  catalog: PluginCommandCatalog,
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
          rendererMode: activeRendererMode(),
        }),
      }),
      catalog.context,
    ),
    catalog.context,
  );
  return true;
};
