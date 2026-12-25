import { type InvocationProgram, bindToolingShellSite } from "@lando/landofile/compiled-sites";
import { getLandofileValueSource } from "@lando/landofile/validation";
import { ConfigExpressionError, ToolingCompileError } from "@lando/sdk/errors";
import { expressionInterpolationsTouchOnlyScopes } from "@lando/sdk/expressions";
import {
  readsServiceUrl,
  secretCommandBinding,
  toolingShellDialect,
} from "@lando/sdk/landofile/execution-sites";
import { ConfigLintRule, type ParsedPendingSite } from "@lando/sdk/schema";
import type { ResolvedLandofile } from "./event-set.ts";
import { pathNeverRuns } from "./event-step-reach.ts";
import { pathIsBlocked } from "./landofile-scopes.ts";
import type { PlannerIssue } from "./resolved-validation.ts";
import { toolingIssueSource } from "./tooling-provenance.ts";

/**
 * Commands that read a secret where the shell binder refuses it. The binder normally runs with the
 * task; a compiled command whose expressions read only captured `services` values binds the same way
 * now, so lint reports the refusal before then.
 */
export const secretCommandIssues = (
  resolution: ResolvedLandofile,
  sites: InvocationProgram | readonly ParsedPendingSite[],
): readonly PlannerIssue[] =>
  sites.flatMap((site) => {
    if (
      !("captures" in site) ||
      secretCommandBinding(site.path) === undefined ||
      pathIsBlocked(resolution.blocked, site.path) ||
      pathNeverRuns(resolution, site.path) ||
      !expressionInterpolationsTouchOnlyScopes(site.template, ["services"]) ||
      readsServiceUrl(site.template)
    )
      return [];
    const [root, name, ...rest] = site.path;
    const tooling = root === "tooling";
    const command = tooling
      ? resolution.toolingResolution.tasks[String(name)]
      : resolution.landofile.events?.[String(name)]?.[Number(rest[0])];
    try {
      bindToolingShellSite(site, {}, new Set(), undefined, toolingShellDialect(command, tooling ? rest : []));
      return [];
    } catch (error) {
      if (!(error instanceof ToolingCompileError || error instanceof ConfigExpressionError)) throw error;
      const source = tooling
        ? toolingIssueSource(resolution.toolingResolution.provenance, String(name), rest)
        : getLandofileValueSource(resolution.provenance, site.path);
      return [
        {
          rule: tooling ? ConfigLintRule.LandofileTooling : ConfigLintRule.LandofileEvent,
          path: site.path,
          message: error.message,
          suggestion: error.remediation,
          ...(source === undefined ? {} : { source }),
        },
      ];
    }
  });
