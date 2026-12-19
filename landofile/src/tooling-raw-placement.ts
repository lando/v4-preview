import { expressionScopeMembers } from "@lando/sdk/expressions";
import {
  type ShellDialect,
  isShellWordBoundary,
  nextShellSegment,
  shellContext,
  toolingShellDialect,
} from "@lando/sdk/landofile/execution-sites";
import type { ParsedPendingSite, ToolingTaskShape } from "@lando/sdk/schema";
import { shellDialectsFor } from "./tooling-shell-dialects.ts";

const refusedInDialect = (
  text: string,
  next: ReturnType<typeof nextShellSegment>,
  dialect: ShellDialect,
): boolean => {
  const position = shellContext(text, dialect);
  return (
    position.refused ||
    position.escaped ||
    position.quote !== undefined ||
    position.word !== "" ||
    !position.command ||
    position.redirect ||
    !(next === undefined || (next.kind === "LiteralSegment" && isShellWordBoundary(next.text)))
  );
};

export const rawPlacementRefused = (site: ParsedPendingSite, task: ToolingTaskShape): boolean => {
  const shell =
    (site.path[0] === "cmd" && site.path.length === 1) ||
    (site.path[0] === "cmds" && (site.path.length === 2 || site.path[2] === "cmd")) ||
    (site.path[0] === "vars" && site.path[2] === "sh");
  if (!shell) {
    if (site.path[0] !== "cmd" || typeof site.path[1] !== "number") return true;
    const segment = site.template.segments[0];
    return !(
      site.template.whole &&
      segment?.kind === "InterpolationSegment" &&
      segment.expression.kind === "Path" &&
      segment.expression.head === "raw" &&
      segment.expression.segments.length === 0
    );
  }
  let text = "";
  let unresolvedPrefix = false;
  for (const [index, segment] of site.template.segments.entries()) {
    switch (segment.kind) {
      case "LiteralSegment":
        text += segment.text;
        break;
      case "CommentSegment":
        break;
      case "InterpolationSegment": {
        if (segment.trimLeft) text = text.replace(/\s+$/u, "");
        const raw = expressionScopeMembers(segment.expression, "raw");
        if (!raw.analyzable || raw.members.size > 0) {
          if (unresolvedPrefix) return false;
          const next = nextShellSegment(site.template.segments, index, segment.trimRight);
          // A template-valued service target has no known dialect at admission: refuse only when
          // both dialects refuse, so the placement check defers an ambiguous site to binding.
          const dialect = toolingShellDialect(task, site.path);
          if (shellDialectsFor(dialect).every((candidate) => refusedInDialect(text, next, candidate)))
            return true;
        } else unresolvedPrefix = true;
        text += "'value'";
        break;
      }
      case "ShellParamSegment":
        text += `$${segment.name}`;
        break;
      case "SecretRefSegment":
        text += "'value'";
        break;
      default:
        segment satisfies never;
    }
  }
  return false;
};
