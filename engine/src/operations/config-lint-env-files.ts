import { dirname } from "node:path";
import { parseEnvFile } from "@lando/landofile/env-file";
import {
  type LoadUnavailableSite,
  attributeEffectiveLintIssue,
  overlapsUnavailable,
} from "@lando/landofile/lint";
import { provenanceOf } from "@lando/landofile/provenance";
import type { ConfigLintViolation, LoadScopedLandofile } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { bindSource } from "../planner/authored-mount-entry.ts";
import { EnvFileReader } from "../planner/env-file-reader.ts";
import { PlanningInputs } from "../planner/input-availability.ts";

export const lintEnvFiles = Effect.fnUntraced(function* (
  compiled: Pick<LoadScopedLandofile, "document" | "pendingSites" | "provenance">,
  file: string,
  authored: LoadScopedLandofile["document"],
  unavailable: readonly LoadUnavailableSite[] = [],
) {
  const landofile = compiled.document;
  const refs = [
    { path: ["serviceDefaults", "env_file"], files: landofile.serviceDefaults?.env_file ?? [] },
    ...Object.entries(landofile.services ?? {}).map(([name, service]) => ({
      path: ["services", name, "env_file"],
      files: service.env_file ?? [],
    })),
  ];
  const findings: ConfigLintViolation[] = [];
  const provenance = provenanceOf(compiled);
  const read = yield* EnvFileReader;
  const offered = yield* PlanningInputs;
  for (const ref of refs) {
    if (overlapsUnavailable(ref.path, unavailable)) continue;
    for (const [index, authoredPath] of ref.files.entries()) {
      const path = [...ref.path, index];
      if (
        compiled.pendingSites.some(
          (site) =>
            site.path.every((part, position) => part === path[position]) ||
            path.every((part, position) => part === site.path[position]),
        )
      )
        continue;
      const source = bindSource(authoredPath, dirname(file));
      const attributed = attributeEffectiveLintIssue(
        authored,
        { rule: "env-file.read", path, message: "" },
        provenance,
      );
      // A file the caller doesn't offer is unchecked, not unreadable.
      if (!offered.offers(source)) {
        offered.refused({ path: source, entry: path });
        continue;
      }
      const content = yield* read(source).pipe(Effect.result);
      if (Result.isFailure(content)) {
        findings.push({
          ...attributed,
          message: `Unable to read env file ${source}: ${content.failure.message}. Create a readable env file at that path or remove it from env_file.`,
        });
        continue;
      }
      const parsed = parseEnvFile(content.success.text, source);
      if (!parsed.ok) {
        findings.push({
          ...attributed,
          rule: "env-file.syntax",
          message: `Invalid env file entry at ${source}:${parsed.issue.line}: ${parsed.issue.message}`,
          ...(parsed.issue.suggestion === undefined ? {} : { suggestion: parsed.issue.suggestion }),
        });
        continue;
      }
      for (const warning of parsed.warnings) {
        findings.push({
          ...attributed,
          rule: "env-file.literal",
          severity: "warning",
          message: `${source}:${warning.line}: ${warning.message}`,
          suggestion: warning.suggestion,
        });
      }
    }
  }
  return findings;
});
