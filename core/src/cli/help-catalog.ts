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
import { type ThisAppHelpRow, commonRows } from "./cold-help-rows";
import { type CommandCatalog, type CommandView, buildCommandCatalog } from "./command-catalog";
import { emitResultLine } from "./compiled-runtime";
import { HelpCommandDescriptor, toolingHelpFields } from "./help-command-descriptor";
import { publishHelpCatalog } from "./help-publication";
import { helpRedactor } from "./help-redaction";
import type { PluginCommandListing } from "./plugin-command-catalog";
import { PluginMetadata } from "./plugin-command-diagnostic";
import { moreRows } from "./root-help-topics";
import type { ToolingMetadataStatus } from "./tooling-cache-status";
import { type ToolingAvailability, spellingsRoutedWithoutIndex } from "./tooling-route";

const HELP_CATALOG_COMMAND = "cli:help" as const;

const HelpCatalogRow = HelpCommandDescriptor;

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

const listedAvailability = (availability: ToolingAvailability): boolean => {
  switch (availability._tag) {
    case "Ready":
    case "Unavailable":
      return true;
    case "Disabled":
      return false;
    default:
      return availability satisfies never;
  }
};

/** Rows for a catalog's own tooling: each by a spelling that reaches it, or marked shadowed. */
const toolingRows = (catalog: CommandCatalog): readonly ThisAppHelpRow[] => [
  ...catalog.entries.flatMap((entry): ThisAppHelpRow[] =>
    entry.source !== "tooling" || entry.hidden || !listedAvailability(entry.availability)
      ? []
      : [
          {
            canonicalId: entry.id,
            primary: entry.primary,
            extras: entry.extras,
            summary: entry.summary,
            availability: entry.availability,
          },
        ],
  ),
  ...catalog.shadowed.flatMap((entry): ThisAppHelpRow[] =>
    entry.hidden || !listedAvailability(entry.availability)
      ? []
      : [
          {
            canonicalId: entry.id,
            primary: entry.id,
            extras: [],
            summary: entry.summary,
            availability: entry.availability,
            shadowedBy: entry.shadowedBy.id,
          },
        ],
  ),
];

export const thisAppHelpRows = (
  view: CommandView,
  plugins: PluginCommandListing["rows"] = [],
): readonly ThisAppHelpRow[] =>
  toolingRows(buildCommandCatalog(plugins, view)).toSorted(
    (left, right) =>
      left.primary.localeCompare(right.primary) || left.canonicalId.localeCompare(right.canonicalId),
  );

const toCatalogRow = (row: ThisAppHelpRow, source: "built-in" | "tooling"): HelpCatalogRow => ({
  typeable: row.primary,
  extras: [...row.extras],
  canonicalId: row.canonicalId,
  summary: row.summary,
  source,
  ...(row.availability === undefined ? {} : toolingHelpFields(row.availability)),
  ...(row.shadowedBy === undefined ? {} : { shadowedBy: row.shadowedBy }),
});

const byTypeable = (left: HelpCatalogRow, right: HelpCatalogRow): number =>
  left.typeable.localeCompare(right.typeable) || left.canonicalId.localeCompare(right.canonicalId);

/** Without `metadata`, a missing `view` reads as outside an app and a present one as a fresh index. */
export const buildHelpCatalog = (
  view?: CommandView | null,
  metadata?: ToolingMetadataStatus,
  plugins?: PluginCommandListing,
): HelpCatalogResult => {
  const common = commonRows(view?.policy).map((row) => toCatalogRow(row, "built-in"));
  const catalog = buildCommandCatalog(plugins?.rows ?? [], view);
  const tooling = toolingRows(catalog).map((row) => toCatalogRow(row, "tooling"));
  const more = moreRows(plugins?.topics).map((row) => ({
    typeable: row.token,
    extras: [],
    canonicalId: row.token,
    summary: row.summary,
    source: "built-in" as const,
  }));
  return {
    version: CORE_VERSION,
    platform: process.platform,
    arch: process.arch,
    toolingMetadata: metadata ?? { status: view == null ? "not-app" : "fresh" },
    pluginMetadata: plugins?.metadata ?? { status: "available" },
    sections: { common, thisApp: tooling.toSorted(byTypeable), more },
    all: [
      ...catalog.entries.flatMap((entry): HelpCatalogRow[] => {
        if (entry.hidden || entry.source === "tooling") return [];
        const row = {
          canonicalId: entry.id,
          typeable: entry.primary,
          extras: entry.extras,
          summary: entry.summary,
        };
        if (entry.plugin !== undefined) {
          const [typeable, ...extras] = spellingsRoutedWithoutIndex(
            [entry.primary, ...entry.extras],
            metadata,
            plugins?.rows ?? [],
            view?.policy,
          );
          if (typeable === undefined) return [];
          return [
            {
              ...row,
              typeable,
              extras,
              source: "plugin",
              plugin: entry.plugin.pluginName,
              provenance: entry.plugin.source,
              implementation: entry.plugin.spec === undefined ? "discovered" : "validated",
              ...(entry.plugin.loadError === undefined ? {} : { loadError: entry.plugin.loadError }),
            },
          ];
        }
        return [{ ...row, source: "built-in" }];
      }),
      ...tooling,
    ].toSorted(byTypeable),
  };
};

export const printHelpCatalogJson = (
  view?: CommandView | null,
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
          value: publishHelpCatalog(buildHelpCatalog(view, metadata, plugins), redactor),
        },
        redactor,
        format,
      });
      yield* Effect.promise(() => emitResultLine(line, context));
    }).pipe(Effect.provideService(CliInvocation, context)),
  );
