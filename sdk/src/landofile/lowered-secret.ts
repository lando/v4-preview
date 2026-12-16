import type { ExpressionTemplate } from "../expressions/ast.ts";
import { shellContext } from "./shell-context.ts";
import { type SafeShellInsertion, isSafeShellInsertion, shellInsertionRefusal } from "./shell-insertion.ts";

type SecretInsertion =
  | { readonly _tag: "Safe"; readonly insertion: SafeShellInsertion }
  | { readonly _tag: "Refused"; readonly context: string };

export const secretInsertionAt = (text: string): SecretInsertion => {
  const { insertion, dollar, refused } = shellContext(text);
  if (!isSafeShellInsertion(insertion)) return { _tag: "Refused", context: shellInsertionRefusal(insertion) };
  if (dollar || refused)
    return { _tag: "Refused", context: "a position preceded by an unescaped dollar sign" };
  return { _tag: "Safe", insertion };
};

export const loweredSecretText = (insertion: SafeShellInsertion, name: string): string => {
  switch (insertion) {
    case "unquoted":
      // Bun Shell drops a word that is only an empty quoted expansion; the trailing
      // empty string keeps an empty secret as one argument, as sh -c already does.
      return `"$${name}"""`;
    case "single":
      return `'"$${name}"'`;
    case "double":
      return `""$${name}""`;
    default:
      return insertion satisfies never;
  }
};

/**
 * The shell context that refuses a direct reference in a command made only of literal text and
 * `${secret:...}` references, checked before anything runs. Undefined means every reference lowers.
 * Templates with `{{ ... }}` interpolations are checked when the command is bound instead.
 */
export const loweredSecretRefusal = (template: ExpressionTemplate): string | undefined => {
  if (
    template.segments.some(
      (segment) => segment.kind === "InterpolationSegment" || segment.kind === "ShellParamSegment",
    )
  )
    return undefined;
  let text = "";
  for (const segment of template.segments) {
    switch (segment.kind) {
      case "LiteralSegment":
        text += segment.text;
        break;
      case "SecretRefSegment": {
        const at = secretInsertionAt(text);
        if (at._tag === "Refused") return at.context;
        // The generated name does not change the shell structure the scan reads.
        text += loweredSecretText(at.insertion, "LANDO_BOUND_SECRET");
        break;
      }
      case "CommentSegment":
      case "InterpolationSegment":
      case "ShellParamSegment":
        break;
      default:
        return segment satisfies never;
    }
  }
  return undefined;
};
