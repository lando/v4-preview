import type { PluginContributionGraphShape } from "@lando/engine/plugins/contribution-graph";
import type { ManifestDiagnostic } from "@lando/engine/plugins/manifest-selection";
import { buildCommandCatalog } from "../command-catalog";
import type { DoctorFinding } from "./doctor-contract";
import { redactDoctorMessage } from "./doctor-self";

const CONFLICT_TAGS = new Set(["PluginDescriptorMismatchError", "CommandAliasConflictError"]);

/**
 * Catalog conflicts otherwise surface only in help JSON and one notice line.
 * Shadowed commands and dropped aliases warn; manifest, load, and loaderless
 * failures fail. User manifest read failures are already reported by the
 * plugin-metadata probe when it ran, so only those are skipped here.
 */
export const pluginCatalogChecks = (
  graph: Pick<PluginContributionGraphShape, "commands" | "diagnostics"> | undefined,
  redact: (value: string) => string,
  options: { readonly userManifestCovered?: boolean } = {},
): ReadonlyArray<DoctorFinding> => {
  if (graph === undefined) return [];
  const aliasDiagnostics = buildCommandCatalog(
    graph.commands.map((candidate) => ({
      id: candidate.id,
      pluginName: candidate.pluginName,
      source: candidate.source,
      descriptor: candidate.descriptor,
      summary: candidate.descriptor.summary,
    })),
  ).diagnostics;
  const seen = new Set<string>();
  const diagnostics: ManifestDiagnostic[] = [];
  for (const diagnostic of [...(graph.diagnostics ?? []), ...aliasDiagnostics]) {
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
  return diagnostics.map((diagnostic) => {
    const conflict = CONFLICT_TAGS.has(diagnostic._tag);
    const subject =
      diagnostic.loser?.pluginName ?? diagnostic.winner?.pluginName ?? diagnostic.loser?.commandId;
    return {
      name: "plugin-catalog",
      ...(subject === undefined ? {} : { subject: redactDoctorMessage(subject, redact) }),
      status: conflict ? "warn" : "fail",
      severity: conflict ? "warn" : "error",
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
};
