import { Result, Schema } from "effect";
import { containsExpressionOpener, parseLandofileValueEither } from "../expressions/parser.ts";
import { isAssignmentMapName } from "../schema/assignment-map-names.ts";
import { EnvironmentAssignment } from "../schema/environment-input.ts";
import type { AssignmentSyntax } from "../schema/layer-merge.ts";

const isEnvironmentAssignment = Schema.is(EnvironmentAssignment);

const literalAssignmentSeparator = (value: string, firstEqual: number): number => {
  let literal = -1;
  const parsed = parseLandofileValueEither(value, {
    filePath: "<landofile>",
    literalSeparator: {
      characters: "=",
      onMatch: (offset) => {
        literal = offset;
      },
    },
  });
  // A broken template before the separator still goes through eager key-expression refusal.
  return literal >= 0 || Result.isSuccess(parsed) ? literal : firstEqual;
};

/** Classify a map key or split a list entry without evaluating expressions. */
export const classifyAssignmentEntry = (
  value: unknown,
  syntax: AssignmentSyntax,
  text: "authored" | "literal" | "map-key" = "authored",
) => {
  if (typeof value !== "string") return { kind: "invalid" } as const;
  if (text === "map-key")
    return isAssignmentMapName(syntax, value)
      ? ({ kind: "assignment", name: value, text: "" } as const)
      : ({ kind: "invalid" } as const);
  const firstEqual = value.indexOf("=");
  const prefix = firstEqual < 0 ? value : value.slice(0, firstEqual);
  const equal =
    text === "authored" && firstEqual >= 0 && containsExpressionOpener(prefix)
      ? literalAssignmentSeparator(value, firstEqual)
      : firstEqual;
  if (equal < 0 && syntax !== "labels") return { kind: "bare" } as const;
  let name = prefix;
  if (equal !== firstEqual) name = equal < 0 ? value : value.slice(0, equal);
  if (name === "" || name === "__proto__" || (syntax === "environment" && !isEnvironmentAssignment(value)))
    return { kind: "invalid" } as const;
  return { kind: "assignment", name, text: equal < 0 ? "" : value.slice(equal + 1) } as const;
};
