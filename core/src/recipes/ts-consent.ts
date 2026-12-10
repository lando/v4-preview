import { RecipeTrustRequiredError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { InteractionService, type ScratchAcquireInput } from "@lando/sdk/services";
import { type Context, Effect, Option } from "effect";
import { confirmThroughInteraction } from "../cli/require-confirmation";

type RefusalReason = RecipeTrustRequiredError["reason"];

/**
 * Whether a local recipe.ts may run on this host. `granted` comes only from a caller with
 * host-terminal authority (the native CLI's `--trust`, or an in-process host); `ask` holds the
 * calling fiber's interaction service; `refused` records why nobody can consent.
 */
export type RecipeTsConsent =
  | { readonly _tag: "granted" }
  | { readonly _tag: "ask"; readonly interaction: Context.Service.Shape<typeof InteractionService> }
  | { readonly _tag: "refused"; readonly reason: Exclude<RefusalReason, "declined"> };

/**
 * What a caller authorizes: `granted` evaluates without asking; `ask` lets Lando ask a person.
 * Absent authority (MCP, Landofile event steps) is refused as `caller-not-authorized`.
 */
export type RecipeTsAuthority = NonNullable<ScratchAcquireInput["recipeTsConsent"]>;

export interface PromptSuppression {
  readonly yes?: boolean;
  readonly nonInteractive?: boolean;
}

const granted: RecipeTsConsent = { _tag: "granted" };
const refuse = (reason: Exclude<RefusalReason, "declined">): RecipeTsConsent => ({ _tag: "refused", reason });

export const recipeTsConsent = {
  granted,
  refuse,
  /**
   * The one place that decides whether to ask: no authority refuses, a grant wins; otherwise ask
   * only when the calling fiber's interaction service is interactive and prompting is not suppressed.
   */
  forAuthority: Effect.fnUntraced(function* (
    authority: RecipeTsAuthority | undefined,
    suppression: PromptSuppression,
  ) {
    if (authority === undefined) return refuse("caller-not-authorized");
    if (authority === "granted") return granted;
    if (suppression.yes === true || suppression.nonInteractive === true) return refuse("non-interactive");
    const interaction = yield* Effect.serviceOption(InteractionService);
    if (Option.isNone(interaction) || !(yield* interaction.value.isInteractive))
      return refuse("non-interactive");
    return { _tag: "ask", interaction: interaction.value } satisfies RecipeTsConsent;
  }),
};

const REFUSALS: Record<RefusalReason, { readonly message: string; readonly remediation: string }> = {
  declined: {
    message: "Evaluation of the local recipe.ts was declined.",
    remediation:
      "Re-run and confirm, or review the recipe and its imports and pass --trust, or publish the recipe as recipe.yml.",
  },
  "non-interactive": {
    message: "A local recipe.ts needs consent to run on this host, and this invocation cannot ask for it.",
    remediation:
      "Review the recipe and its imports, then pass --trust, or run the command in a terminal without --yes or --no-interactive (lando init also stays silent under a machine-readable --format).",
  },
  "caller-not-authorized": {
    message:
      "A local recipe.ts can only be trusted from a host terminal; this caller cannot grant that permission.",
    remediation:
      "Run the command with --trust in a host terminal after reviewing the recipe, or publish the recipe as recipe.yml.",
  },
};

const refusal = (reason: RefusalReason, path: string) =>
  new RecipeTrustRequiredError({ ...REFUSALS[reason], reason, path });

const MAX_LISTED_IMPORTS = 10;

/** The question names the canonical path and its direct imports; their own dependencies run too. */
export const recipeTsConsentMessage = (path: string, imports: readonly string[]): string => {
  const listed = imports
    .slice(0, MAX_LISTED_IMPORTS)
    .map((specifier) => `  ${escapeDiagnosticText(specifier)}`);
  const more = imports.length - listed.length;
  return [
    `Evaluate ${escapeDiagnosticText(path)} as trusted TypeScript on this host?`,
    ...(imports.length === 0
      ? ["It imports no modules."]
      : [
          "It imports:",
          ...listed,
          ...(more > 0 ? [`  and ${more} more`] : []),
          "Those modules and their own dependencies run too.",
        ]),
  ].join("\n");
};

export const requireRecipeTsConsent = Effect.fnUntraced(function* (
  consent: RecipeTsConsent,
  request: { readonly path: string; readonly imports: readonly string[] },
): Effect.fn.Return<void, RecipeTrustRequiredError> {
  switch (consent._tag) {
    case "granted":
      return;
    case "refused":
      return yield* Effect.fail(refusal(consent.reason, request.path));
    case "ask": {
      const answer = yield* confirmThroughInteraction(
        consent.interaction,
        recipeTsConsentMessage(request.path, request.imports),
      );
      switch (answer) {
        case "accepted":
          return;
        case "declined":
          return yield* Effect.fail(refusal("declined", request.path));
        case "unavailable":
          return yield* Effect.fail(refusal("non-interactive", request.path));
        default:
          return answer satisfies never;
      }
    }
    default:
      return consent satisfies never;
  }
});
