import type { PluginContributionGraphShape } from "@lando/engine/plugins/contribution-graph";
import { CATALOG_DIAGNOSTIC_LIMIT, type ManifestDiagnostic } from "@lando/engine/plugins/manifest-selection";
import { buildCommandCatalog } from "../command-catalog";
import type { DoctorFinding } from "./doctor-contract";
import { redactDoctorMessage } from "./doctor-self";

type CatalogSnapshot = Pick<
  PluginContributionGraphShape,
  "commands" | "diagnostics" | "diagnosticsTruncated" | "matchedDisables"
>;

const WARNING_TAGS = new Set([
  "PluginDescriptorMismatchError",
  "CommandAliasConflictError",
  "HostApprovalRequiredError",
]);

/**
 * Catalog conflicts otherwise surface only in help JSON and one notice line.
 * Shadowed commands, dropped aliases, and plugins that wait for an approval warn; manifest, load, and loaderless
 * failures fail. User manifest read failures are already reported by the
 * plugin-metadata probe when it ran, so only those are skipped here.
 */
export const pluginCatalogChecks = (
  graph: CatalogSnapshot | undefined,
  redact: (value: string) => string,
  options: { readonly userManifestCovered?: boolean; readonly disablePlugins?: readonly string[] } = {},
): ReadonlyArray<DoctorFinding> => {
  if (graph === undefined) return [];
  const catalog = buildCommandCatalog(
    graph.commands.map((candidate) => ({
      id: candidate.id,
      pluginName: candidate.pluginName,
      source: candidate.source,
      descriptor: candidate.descriptor,
      summary: candidate.descriptor.summary,
    })),
  );
  const seen = new Set<string>();
  const diagnostics: ManifestDiagnostic[] = [];
  for (const diagnostic of [...(graph.diagnostics ?? []), ...catalog.diagnostics]) {
    const key = `${diagnostic._tag}\0${diagnostic.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (
      diagnostic._tag === "PluginManifestError" &&
      diagnostic.loser?.source === "user" &&
      options.userManifestCovered === true
    )
      continue;
    diagnostics.push(diagnostic);
  }
  const findings: DoctorFinding[] = diagnostics.map((diagnostic) => {
    const warns = WARNING_TAGS.has(diagnostic._tag);
    const subject =
      diagnostic.loser?.pluginName ?? diagnostic.winner?.pluginName ?? diagnostic.loser?.commandId;
    return {
      name: "plugin-catalog",
      ...(subject === undefined ? {} : { subject: redactDoctorMessage(subject, redact) }),
      status: warns ? "warn" : "fail",
      severity: warns ? "warn" : "error",
      context: {
        tag: diagnostic._tag,
        message: redactDoctorMessage(diagnostic.message, redact),
        ...(diagnostic.winner === undefined
          ? {}
          : {
              winner: redactDoctorMessage(diagnostic.winner.pluginName ?? diagnostic.winner.source, redact),
              winnerSource: diagnostic.winner.source,
              ...(diagnostic.winner.commandId === undefined
                ? {}
                : { winnerCommandId: redactDoctorMessage(diagnostic.winner.commandId, redact) }),
            }),
        ...(diagnostic.loser === undefined
          ? {}
          : {
              loser: redactDoctorMessage(diagnostic.loser.pluginName, redact),
              loserSource: diagnostic.loser.source,
              ...(diagnostic.loser.commandId === undefined
                ? {}
                : { loserCommandId: redactDoctorMessage(diagnostic.loser.commandId, redact) }),
            }),
      },
      solutions: [{ kind: "manual", description: redactDoctorMessage(diagnostic.remediation, redact) }],
    } satisfies DoctorFinding;
  });
  if (graph.diagnosticsTruncated || catalog.namespace.conflicts.length > CATALOG_DIAGNOSTIC_LIMIT)
    findings.push({
      name: "plugin-catalog-truncated",
      status: "warn",
      severity: "warn",
      context: {
        message: `Some plugin diagnostics were omitted because a catalog check exceeded the limit of ${CATALOG_DIAGNOSTIC_LIMIT}.`,
      },
      solutions: [
        {
          kind: "manual",
          description:
            "Fix the reported plugin issues and run `lando doctor` again to see remaining diagnostics.",
        },
      ],
    });
  if (graph.matchedDisables !== undefined) {
    for (const name of options.disablePlugins ?? []) {
      const matched = graph.matchedDisables.has(name);
      findings.push({
        name: "plugin-catalog",
        subject: redactDoctorMessage(name, redact),
        status: matched ? "pass" : "warn",
        severity: matched ? "info" : "warn",
        context: matched
          ? { tag: "PluginDisabled", message: "Your global disablePlugins setting excludes this plugin." }
          : {
              tag: "UnknownDisabledPlugin",
              message: "This disablePlugins entry matches no plugin in the current catalog.",
            },
        solutions: matched
          ? []
          : [
              {
                kind: "manual",
                description:
                  "Check the spelling in disablePlugins or remove the unused entry from your global config.",
              },
            ],
      });
    }
  }
  return findings;
};
