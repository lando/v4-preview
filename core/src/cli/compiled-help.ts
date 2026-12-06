/** Cold-path help adapters avoid loading OCLIF. */

import type { AppCommandIndexPayload } from "@lando/engine/cache/command-index";
import { CORE_VERSION } from "@lando/engine/version";
import type { CommandResultEnvelopeFormat } from "@lando/sdk/command-result";
import { encodeCommandResult } from "@lando/sdk/command-result";
import { ToolingCommandUnavailableError } from "@lando/sdk/errors";
import { ValidationIssue } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import {
  CliInvocation,
  type CliInvocationContext,
  processInvocationContext,
} from "../runtime/invocation-context";
import type { BuiltInCommandEntry } from "./built-in-command-registry";
import { type ToolingHelpEntry, renderCommandHelp, renderToolingHelp } from "./cli-help";
import { type ThisAppHelpRow, commonRows } from "./cold-path-output";
import { invocationColorMode } from "./color-selection";
import { buildCommandCatalog } from "./command-catalog";
import { activeRendererMode, activeResultFormat, emitResultLine } from "./compiled-runtime";
import { landoFlagsForPolicy, specOwnerPolicy, toolingPolicy } from "./flag-claims";
import { formatFlagDefsForCommand } from "./format-flag-metadata";
import { commandResultFormats, isEnvelopeResultFormat } from "./format-flags";
import { COMMAND_REGISTRY_MANIFEST } from "./generated/command-registry-manifest";
import { HelpCommandDescriptor, toolingHelpFields } from "./help-command-descriptor";
import { commandHelpInput } from "./help-command-input";
import { type HelpAliasPolicy, typeableName } from "./help-names";
import { publishHelpCatalog } from "./help-publication";
import { helpRedactor, redactHelpText } from "./help-redaction";
import { shouldStyleHelp } from "./help-style";
import { printMachineHelpTarget } from "./help-target";
import { type PluginCommandListing, PluginMetadata } from "./plugin-command-catalog";
import { moreRows } from "./root-help-topics";
import type { ToolingMetadataStatus } from "./tooling-cache-status";
import { normalizedToolingRoute, toolingTypeableName } from "./tooling-route";

export { renderCommandHelp, renderToolingHelp } from "./cli-help";

const HELP_CATALOG_COMMAND = "cli:help" as const;

export const HelpCatalogRow = HelpCommandDescriptor;

const RebuildFailureSummary = Schema.Struct({
  _tag: Schema.String,
  message: Schema.String,
  issues: Schema.optionalKey(Schema.Array(ValidationIssue)),
});

export const HelpCatalogResult = Schema.Struct({
  version: Schema.String,
  platform: Schema.String,
  arch: Schema.String,
  pluginMetadata: PluginMetadata,
  toolingMetadata: Schema.Union([
    Schema.Struct({ status: Schema.Literals(["fresh", "not-app"]) }),
    Schema.Struct({
      status: Schema.Literal("unavailable"),
      reason: ToolingCommandUnavailableError.fields.reason,
      staleReason: ToolingCommandUnavailableError.fields.staleReason,
      sourcePath: ToolingCommandUnavailableError.fields.sourcePath,
      remediation: ToolingCommandUnavailableError.fields.remediation,
    }),
    Schema.Struct({
      status: Schema.Literal("unavailable"),
      reason: Schema.Literal("rebuild-failed"),
      sourcePath: Schema.optional(Schema.String),
      remediation: Schema.String,
      error: Schema.Struct({
        ...RebuildFailureSummary.fields,
        failures: Schema.optionalKey(Schema.Array(RebuildFailureSummary)),
      }),
    }),
  ]),
  sections: Schema.Struct({
    common: Schema.Array(HelpCatalogRow),
    thisApp: Schema.Array(HelpCatalogRow),
    more: Schema.Array(HelpCatalogRow),
  }),
  all: Schema.Array(HelpCatalogRow),
});

export type HelpCatalogResult = typeof HelpCatalogResult.Type;
type HelpCatalogRow = typeof HelpCatalogRow.Type;

const isBuiltInRegistryId = (id: string): boolean => Object.hasOwn(COMMAND_REGISTRY_MANIFEST.commands, id);

export const thisAppHelpRowsFromCache = (cache: AppCommandIndexPayload): readonly ThisAppHelpRow[] => {
  const aliasPolicy = cache.aliasPolicy;
  return cache.entries
    .filter((entry) => {
      if (entry.visibility === "internal" || isBuiltInRegistryId(entry.id)) return false;
      switch (entry._tag) {
        case "Ready":
        case "Unavailable":
          return true;
        case "Disabled":
          return false;
        default:
          return entry satisfies never;
      }
    })
    .map((entry) => {
      const name = typeableName({
        canonicalId: entry.id,
        builtInAliases: [],
        ...(aliasPolicy === undefined ? {} : { aliasPolicy }),
      });
      return {
        canonicalId: entry.id,
        primary: name.primary,
        extras: name.extras,
        summary: entry.summary,
        availability: normalizedToolingRoute(entry, aliasPolicy).availability,
      };
    })
    .toSorted(
      (left, right) =>
        left.primary.localeCompare(right.primary) || left.canonicalId.localeCompare(right.canonicalId),
    );
};

const toCatalogRow = (row: ThisAppHelpRow, source: "built-in" | "tooling"): HelpCatalogRow => ({
  typeable: row.primary,
  extras: [...row.extras],
  canonicalId: row.canonicalId,
  summary: row.summary,
  source,
  ...(row.availability === undefined ? {} : toolingHelpFields(row.availability)),
});

const byTypeable = (left: HelpCatalogRow, right: HelpCatalogRow): number =>
  left.typeable.localeCompare(right.typeable) || left.canonicalId.localeCompare(right.canonicalId);

export const pluginRowsForCache = (
  rows: PluginCommandListing["rows"],
  cache?: AppCommandIndexPayload | null,
): PluginCommandListing["rows"] => {
  return buildCommandCatalog(rows, cache).entries.flatMap((entry) =>
    entry.plugin === undefined || entry.hidden ? [] : [{ ...entry.plugin, tokens: entry.tokens }],
  );
};

export const buildHelpCatalog = (
  cache?: AppCommandIndexPayload | null,
  metadata?: ToolingMetadataStatus,
  plugins?: PluginCommandListing,
): HelpCatalogResult => {
  const aliasPolicy = cache?.aliasPolicy;
  const common = commonRows(aliasPolicy).map((row) => toCatalogRow(row, "built-in"));
  const thisApp =
    cache == null ? [] : thisAppHelpRowsFromCache(cache).map((row) => toCatalogRow(row, "tooling"));
  const more = moreRows(plugins?.topics).map((row) => ({
    typeable: row.token,
    extras: [],
    canonicalId: row.token,
    summary: row.summary,
    source: "built-in" as const,
  }));
  const catalog = buildCommandCatalog(plugins?.rows ?? [], cache);
  return {
    version: CORE_VERSION,
    platform: process.platform,
    arch: process.arch,
    toolingMetadata: metadata ?? { status: cache == null ? "not-app" : "fresh" },
    pluginMetadata: plugins?.metadata ?? { status: "available" },
    sections: { common, thisApp, more },
    all: catalog.entries
      .filter((entry) => {
        if (entry.hidden) return false;
        if (entry.source !== "tooling") return true;
        switch (entry.availability._tag) {
          case "Ready":
          case "Unavailable":
            return true;
          case "Disabled":
            return false;
          default:
            return entry.availability satisfies never;
        }
      })
      .map((entry): HelpCatalogRow => {
        const row = {
          canonicalId: entry.id,
          typeable: entry.primary,
          extras: entry.extras,
          summary: entry.summary,
        };
        if (entry.plugin !== undefined)
          return {
            ...row,
            source: "plugin",
            plugin: entry.plugin.pluginName,
            provenance: entry.plugin.source,
            implementation: entry.plugin.spec === undefined ? "discovered" : "validated",
            ...(entry.plugin.loadError === undefined ? {} : { loadError: entry.plugin.loadError }),
          };
        return {
          ...row,
          source: entry.source === "tooling" ? "tooling" : "built-in",
          ...(entry.source === "tooling" ? toolingHelpFields(entry.availability) : {}),
        };
      })
      .toSorted(byTypeable),
  };
};

export const printHelpCatalogJson = (
  cache?: AppCommandIndexPayload | null,
  format: CommandResultEnvelopeFormat = "json",
  metadata?: ToolingMetadataStatus,
  plugins?: PluginCommandListing,
  context: CliInvocationContext = processInvocationContext(),
): Promise<void> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const redactor = yield* helpRedactor;
      const line = yield* encodeCommandResult({
        command: HELP_CATALOG_COMMAND,
        resultSchema: HelpCatalogResult,
        outcome: {
          _tag: "success",
          value: publishHelpCatalog(buildHelpCatalog(cache, metadata, plugins), redactor),
        },
        redactor,
        format,
      });
      yield* Effect.promise(() => emitResultLine(line, context));
    }).pipe(Effect.provideService(CliInvocation, context)),
  );

export const printCommandHelp = (
  entry: BuiltInCommandEntry,
  context: CliInvocationContext = processInvocationContext(),
): Promise<void> => {
  const format = activeResultFormat();
  if (isEnvelopeResultFormat(format)) {
    return printMachineHelpTarget(
      {
        canonicalId: entry.spec.id,
        typeable: entry.spec.id,
        extras: [],
        summary: entry.spec.summary,
        source: "built-in",
        advertisedFormats: [...commandResultFormats(entry.spec)],
        input: commandHelpInput(entry.spec),
        ...(entry.spec.examples === undefined ? {} : { examples: entry.spec.examples }),
        landoFlags: landoFlagsForPolicy(specOwnerPolicy(entry.spec, formatFlagDefsForCommand(entry.spec))),
      },
      format,
      context,
    );
  }
  return emitResultLine(
    renderCommandHelp(entry, {
      styled: shouldStyleHelp({
        isTTY: context.io.stdoutIsTTY === true,
        colorMode: invocationColorMode(context),
        rendererMode: activeRendererMode(),
      }),
    }),
    context,
  );
};

export const printToolingHelp = (
  entry: ToolingHelpEntry,
  aliasPolicy?: HelpAliasPolicy,
  context: CliInvocationContext = processInvocationContext(),
): Promise<void> => {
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
  const format = activeResultFormat();
  if (isEnvelopeResultFormat(format)) {
    const names = toolingTypeableName(entry.id, aliasPolicy);
    return printMachineHelpTarget(
      {
        canonicalId: entry.id,
        typeable: names.primary,
        extras: [...names.extras],
        summary: entry.summary,
        source: "tooling",
        ...toolingHelpFields(availability),
        landoFlags: landoFlagsForPolicy(policy),
      },
      format,
      context,
    );
  }
  return redactHelpText(
    renderToolingHelp(entry, {
      styled: shouldStyleHelp({
        isTTY: context.io.stdoutIsTTY === true,
        colorMode: invocationColorMode(context),
        rendererMode: activeRendererMode(),
      }),
      ...(aliasPolicy === undefined ? {} : { aliasPolicy }),
    }),
    context,
  ).then((text) => emitResultLine(text, context));
};
