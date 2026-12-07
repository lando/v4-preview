import type { HelpTopic } from "./cold-help-rows";
import { renderColdAllHelp, renderColdRootHelp, renderColdTopicHelp } from "./cold-path-output";
import { invocationColorMode } from "./color-selection";
import { activeRendererMode, activeResultFormat, emitResultLine } from "./compiled-runtime";
import { isEnvelopeResultFormat } from "./format-flags";
import { pluginRowsForView, readHelpCache } from "./help-app-view";
import { printHelpCatalogJson, thisAppHelpRows } from "./help-catalog";
import { redactHelpText } from "./help-redaction";
import { shouldStyleHelp } from "./help-style";
import { type PluginCommandCatalog, createPluginCommandCatalog } from "./plugin-command-catalog";
import { pluginHelpRows } from "./plugin-command-help";

const pluginConflictNotice = (diagnostics: readonly { readonly message: string }[]): string => {
  const shown = diagnostics.slice(0, 3).map((diagnostic) => `  ${diagnostic.message}`);
  const more = diagnostics.length - shown.length;
  return [
    "Plugin command conflicts:",
    ...shown,
    ...(more > 0 ? [`  ...and ${more} more. Run \`lando help --format=json\` for details.`] : []),
  ].join("\n");
};

const coldHelpStyle = (catalog: PluginCommandCatalog) => ({
  style: shouldStyleHelp({
    isTTY: catalog.context?.io.stdoutIsTTY === true,
    colorMode: invocationColorMode(catalog.context),
    rendererMode: activeRendererMode(),
  }),
});

export const printAllHelp = async (
  catalog: PluginCommandCatalog = createPluginCommandCatalog(),
): Promise<void> => {
  if (isEnvelopeResultFormat(activeResultFormat())) return printHelpCatalogPage(catalog);
  const result = await readHelpCache(catalog);
  if (result === undefined) return;
  const { app, view, toolingMetadata } = result;
  const plugins = await catalog.list();
  await emitResultLine(
    await redactHelpText(
      renderColdAllHelp({
        ...coldHelpStyle(catalog),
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
  );
};

export const printTopicHelp = async (topic: HelpTopic, catalog: PluginCommandCatalog): Promise<void> => {
  if (isEnvelopeResultFormat(activeResultFormat())) return printHelpCatalogPage(catalog);
  const result = await readHelpCache(catalog);
  if (result === undefined) return;
  const { view } = result;
  await emitResultLine(
    renderColdTopicHelp(topic, {
      ...coldHelpStyle(catalog),
      ...(view.policy === undefined ? {} : { aliasPolicy: view.policy }),
    }),
    catalog.context,
  );
};

export const printRootHelpPage = async (
  catalog: PluginCommandCatalog = createPluginCommandCatalog(),
): Promise<void> => {
  if (isEnvelopeResultFormat(activeResultFormat())) return printHelpCatalogPage(catalog);
  const result = await readHelpCache(catalog);
  if (result === undefined) return;
  const { app, view, toolingMetadata } = result;
  const plugins = await catalog.list();
  await emitResultLine(
    await redactHelpText(
      renderColdRootHelp(undefined, {
        ...coldHelpStyle(catalog),
        thisAppRows: app ? thisAppHelpRows(view, plugins.rows) : [],
        ...(plugins.topics === undefined ? {} : { pluginTopics: plugins.topics }),
        ...(view.policy === undefined ? {} : { aliasPolicy: view.policy }),
      }),
      catalog.context,
      toolingMetadata,
    ),
    catalog.context,
  );
};

export const printHelpCatalogPage = async (
  catalog: PluginCommandCatalog = createPluginCommandCatalog(),
): Promise<void> => {
  const result = await readHelpCache(catalog);
  if (result === undefined) return;
  const format = activeResultFormat();
  await printHelpCatalogJson(
    result.view,
    isEnvelopeResultFormat(format) ? format : "json",
    result.toolingMetadata,
    await catalog.list(),
    catalog.context,
  );
};
