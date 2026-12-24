import { type ExpressionNode, type ExpressionTemplate, expressionScopeMembers } from "@lando/sdk/expressions";
import { shellContext } from "@lando/sdk/landofile/execution-sites";
import { numberText } from "@lando/sdk/yaml";
import { Result } from "effect";
import { type InvocationSite, evaluateInvocationSite } from "./invocation-sites.ts";

export type HostChoiceSite = Omit<InvocationSite, "id">;
type SitePath = InvocationSite["path"];

/** Scopes whose members a step or task sets one by one. The others are read as a whole. */
const NAMED_SCOPES = ["vars", "flags", "args"] as const;

/** Whether an expression reads one of `names`: a whole scope such as `event`, or a member such as `vars.id`. */
export const readsAny = (
  expression: ExpressionTemplate | ExpressionNode,
  names: ReadonlySet<string>,
): boolean =>
  [...names].some((name) => {
    const scope = NAMED_SCOPES.find((named) => name.startsWith(`${named}.`));
    const { members, analyzable } = expressionScopeMembers(expression, scope ?? name);
    return (
      !analyzable || (scope === undefined ? members.size > 0 : members.has(name.slice(scope.length + 1)))
    );
  });

export const pathStartsWith = (path: SitePath, prefix: SitePath): boolean =>
  prefix.every((part, index) => path[index] === part);

/** Duplicating or merging a stream is not a new command, though `shellContext` reads its `&` as one. */
const STREAM_AMPERSAND = /(?<!\\)&(?=>)|(?<=[<>])&(?=[\d-])/gu;

/** The text a value of the project's own puts in a command, or a word for one that only a run knows. */
const settledText = (site: HostChoiceSite, segment: ExpressionTemplate["segments"][number]): string => {
  const value = Result.try(() =>
    evaluateInvocationSite({ ...site, id: "", template: { whole: true, segments: [segment] } }, {}),
  );
  if (Result.isFailure(value)) return "x";
  if (typeof value.success === "number") return numberText(value.success);
  return typeof value.success === "string" || typeof value.success === "boolean"
    ? String(value.success)
    : "x";
};

/**
 * Whether a host shell command puts one of `names` where it picks the program or a redirect. A place that
 * takes no value at all is skipped, since `bindToolingShellSite` refuses it for every run.
 */
export const picksHostCommand = (site: HostChoiceSite, names: ReadonlySet<string>): boolean => {
  let text = "";
  let trimNext = false;
  for (const segment of site.template.segments) {
    if (segment.kind === "CommentSegment") continue;
    if (segment.kind === "LiteralSegment") {
      text += trimNext ? segment.text.replace(/^\s+/u, "") : segment.text;
      trimNext = false;
      continue;
    }
    trimNext = segment.kind === "InterpolationSegment" && segment.trimRight;
    if (segment.kind === "InterpolationSegment") {
      if (segment.trimLeft) text = text.replace(/\s+$/u, "");
      if (readsAny(segment.expression, names)) {
        const at = shellContext(text.replace(STREAM_AMPERSAND, ""), "bun");
        const word = at.word ?? "";
        const assigns = /^[A-Za-z_][A-Za-z0-9_]*=/u.test(word);
        // `PATH` decides which program every later name is.
        if (!at.refused && (at.redirect || /^path=/iu.test(word) || (!at.command && !assigns))) return true;
        text += "x";
        continue;
      }
    }
    text += settledText(site, segment);
  }
  return false;
};
