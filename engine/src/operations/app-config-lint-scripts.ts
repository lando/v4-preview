import {
  type BunShellScriptInspection,
  brokenScriptClaims,
  bunShellFrontMatterCoordinates,
} from "@lando/landofile/bun-sh-discovery";
import { projectHostScript } from "@lando/landofile/project-host-inventory";
import { ConfigLintRule, type ConfigLintViolation, type LoadScopedLandofile } from "@lando/sdk/schema";
import { FileSystem } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { aliasRegistrationFindings } from "../commands/alias-registration.ts";
import { aliasRegistrationError } from "../commands/alias-registration-error.ts";
import { effectiveCommandAliasPolicy } from "../commands/global-alias-policy.ts";
import { builtInCommandFacts } from "../composition.ts";
import { lintApproval } from "../project-approval/masking.ts";
import { scriptApproval } from "../project-approval/scripts.ts";
import { bunShellScriptIssue } from "../services/bun-shell-dialect.ts";
import * as BunFileSystem from "../services/file-system.ts";

export const lintBunShellScripts = Effect.fn("AppOperation.configLintScripts")(function* (
  inspection: BunShellScriptInspection,
  landofile: LoadScopedLandofile | undefined,
) {
  const fileSystem = yield* Effect.serviceOption(FileSystem);
  const findings: ConfigLintViolation[] = inspection.problems.map(
    ({ file, path, reason, message, suggestion, line, column, duplicateKey }) => ({
      rule: ConfigLintRule.ScriptFrontMatter,
      ...(reason === undefined ? {} : { reason }),
      severity: "error",
      path,
      message,
      suggestion,
      source: { layer: "script", file, path },
      ...(line === undefined ? {} : { line }),
      ...(column === undefined ? {} : { column }),
      ...(duplicateKey === undefined ? {} : { duplicateKey }),
    }),
  );
  for (const script of inspection.scripts) {
    const read = yield* (
      Option.isSome(fileSystem)
        ? fileSystem.value.readText(script.path)
        : Effect.flatMap(FileSystem, (service) => service.readText(script.path)).pipe(
            Effect.provide(BunFileSystem.layer),
          )
    ).pipe(Effect.result);
    if (read._tag === "Failure") {
      findings.push({
        rule: ConfigLintRule.ScriptFrontMatter,
        severity: "error",
        path: [],
        source: { layer: "script", file: script.path, path: [] },
        message: `Cannot read script ${script.path}.`,
        suggestion: "Check that the script exists and is readable.",
      });
      continue;
    }
    if (script.service !== ":host")
      findings.push({
        rule: ConfigLintRule.ScriptFrontMatter,
        severity: "error",
        path: ["service"],
        source: { layer: "script", file: script.path, path: ["service"] },
        ...bunShellFrontMatterCoordinates(read.success)(["service"]),
        message: `.bun.sh service target ${script.service} is not supported.`,
        suggestion: "Use service: :host, or move this command to Landofile tooling to run it in a service.",
      });
    if (
      script.frontMatter.disabled === true ||
      (landofile !== undefined && Object.hasOwn(landofile.document.tooling ?? {}, script.name))
    )
      continue;
    const issue = bunShellScriptIssue(read.success);
    if (issue !== undefined)
      findings.push({
        rule: ConfigLintRule.ScriptHostShell,
        severity: "error",
        path: [],
        source: { layer: "script", file: script.path, path: [] },
        message: issue.message,
        suggestion: issue.suggestion,
        line: issue.line,
        column: issue.column,
      });
  }
  // The same registration check an index rebuild fails on, over the scripts it registers, broken ones
  // included, reported at each script.
  const taskIds = Object.keys(landofile?.document.tooling ?? {}).map((name) => `app:${name}`);
  const files = new Map(
    inspection.scripts
      .filter((script) => !taskIds.includes(script.id))
      .map((script) => [script.id, script.path]),
  );
  for (const [id, [problem]] of brokenScriptClaims(inspection, new Set([...taskIds, ...files.keys()])))
    if (problem !== undefined) files.set(id, problem.file);
  for (const finding of aliasRegistrationFindings({
    builtIns: builtInCommandFacts(),
    policy: yield* effectiveCommandAliasPolicy(landofile?.document.commandAliases),
    tooling: [...files.keys()].map((id) => ({ id, sourceKind: "bun-script" as const })),
    pluginIds: [],
  })) {
    if (finding.kind !== "script") continue;
    const file = files.get(finding.scriptId);
    if (file === undefined) continue;
    const error = aliasRegistrationError(finding);
    findings.push({
      rule: ConfigLintRule.ScriptFrontMatter,
      reason: finding.reason,
      severity: "error",
      path: [],
      source: { layer: "script", file, path: [] },
      message: error.message,
      suggestion: error.remediation,
    });
  }
  for (const file of inspection.discoveredPaths) {
    const { kind, path, source } = projectHostScript(file);
    findings.push({
      rule: ConfigLintRule.LandofileHostAccess,
      reason: kind,
      severity: "info",
      path,
      source,
      ...(yield* lintApproval(scriptApproval(file))),
    });
  }
  return findings;
});
