import type { ExpressionTemplate } from "../expressions/ast.ts";
import { type ShellDialect, shellContext } from "./shell-context.ts";
import { type SafeShellInsertion, isSafeShellInsertion, shellInsertionRefusal } from "./shell-insertion.ts";

type BindingInsertion =
  | { readonly _tag: "Safe"; readonly insertion: SafeShellInsertion }
  | { readonly _tag: "Refused"; readonly context: string };

export const bindingInsertionAt = (text: string, dialect: ShellDialect = "posix"): BindingInsertion => {
  const { insertion, dollar, refused } = shellContext(text, dialect);
  if (!isSafeShellInsertion(insertion)) return { _tag: "Refused", context: shellInsertionRefusal(insertion) };
  if (dollar || refused)
    return { _tag: "Refused", context: "a position preceded by an unescaped dollar sign" };
  return { _tag: "Safe", insertion };
};

export const loweredBindingText = (insertion: SafeShellInsertion, name: string): string => {
  switch (insertion) {
    case "unquoted":
      // Bun Shell drops a word that is only an empty quoted expansion; the trailing
      // empty string keeps an empty value as one argument, as sh -c already does.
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
 * Unknown dialect (a template-valued service target) checks both dialects and refuses only when
 * both refuse: every load refusal then holds for either resolved shell, and a dialect-dependent
 * site defers to invocation binding, where the resolved service picks the dialect.
 */
export const loweredSecretRefusal = (
  template: ExpressionTemplate,
  dialect: ShellDialect | undefined,
): string | undefined => {
  if (dialect === undefined) {
    const posix = loweredSecretRefusal(template, "posix");
    if (posix === undefined) return undefined;
    const bun = loweredSecretRefusal(template, "bun");
    return bun === undefined ? undefined : posix;
  }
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
        const at = bindingInsertionAt(text, dialect);
        if (at._tag === "Refused") return at.context;
        // The generated name does not change the shell structure the scan reads.
        text += loweredBindingText(at.insertion, "LANDO_BOUND_SECRET");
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
