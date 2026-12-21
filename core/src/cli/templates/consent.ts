import { type TemplateConsentScope, decideTemplateConsent } from "@lando/engine/templates/consent-policy";
import {
  type TemplateConsentEvidence,
  grantTemplateConsent,
  listTemplateConsents,
  templateConsentMatches,
} from "@lando/engine/templates/consent-receipts";
import { TemplateConsentRequiredError, type TemplatePolicyError } from "@lando/sdk/errors";
import type { TemplateDescription } from "@lando/sdk/schema";
import { InteractionService } from "@lando/sdk/services";
import { Effect } from "effect";
import { TEMPLATE_CAPABILITIES } from "./capabilities";
import { type RemotePlannedRun, remoteConsentScope } from "./consent-evidence";
import { promptTemplateConsent } from "./consent-review";
import type { LoadedTemplate } from "./files";

/** Whether a run needs approval. A remote source always carries the scope and source evidence its approval binds. */
export type ConsentRequirement =
  | { readonly kind: "exempt" }
  | {
      readonly kind: "required";
      readonly scope: TemplateConsentScope;
      readonly evidence: TemplateConsentEvidence;
    };

export const consentRequirement = (
  template: LoadedTemplate,
  canonicalDestination: string,
  plan: RemotePlannedRun,
): Effect.Effect<ConsentRequirement, TemplatePolicyError> => {
  switch (template.kind) {
    case "bundled":
    case "local":
      return Effect.succeed({
        kind: TEMPLATE_CAPABILITIES[template.kind].consent,
      } satisfies ConsentRequirement);
    case "remote":
      return remoteConsentScope(template, canonicalDestination, plan).pipe(
        Effect.map(
          ({ scope, evidence }) =>
            ({ kind: TEMPLATE_CAPABILITIES.remote.consent, scope, evidence }) satisfies ConsentRequirement,
        ),
      );
    default:
      return template satisfies never;
  }
};

type TemplateApproval = TemplateDescription["approval"];

/** What approval a run needs, computed without reading saved approvals or prompting. */
export const approvalSummary = (
  template: LoadedTemplate,
  scope: TemplateConsentScope | undefined,
): TemplateApproval => {
  if (TEMPLATE_CAPABILITIES[template.kind].consent === "exempt")
    return { requirement: "exempt", trustReasons: [], items: [] };
  const items = [{ kind: "files" as const }];
  if (scope === undefined) return { requirement: "consent", trustReasons: [], items };
  const decision = decideTemplateConsent(scope, {});
  if (decision.kind === "allow") return { requirement: "exempt", trustReasons: [], items };
  return {
    requirement: decision.trustReasons.length > 0 ? "trust" : "consent",
    trustReasons: [...decision.trustReasons],
    items,
  };
};

interface ConsentOptions {
  readonly yes: boolean;
  readonly trust: boolean;
  readonly noPrompt: boolean;
  readonly approve?: string;
  readonly planDigest?: string;
}

interface ConsentPromptContext {
  readonly template: { readonly id: string; readonly version: string; readonly title: string };
  readonly files: readonly { readonly path: string; readonly action: string }[];
}

// Never echo answers, answer files or URLs: a text answer can carry private input.
const consentRemediation = (reason: string, trustReasons: readonly string[]): string => {
  if (reason === "caller-not-authorized") return "Run `lando create` from the native CLI.";
  if (reason === "plan-changed")
    return "Rerun the same command with --dry-run to review the plan, then pass the plan digest it reports to --approve.";
  if (reason === "approve-not-needed")
    return "This template needs no approval. Rerun the same command without --approve.";
  if (reason === "trust-required" || trustReasons.length > 0)
    return "Rerun the same command with --dry-run to review the plan, then run it with --trust to approve. --yes and --approve cannot approve a plan that needs trust.";
  return "Rerun the same command with --dry-run to review the plan, then run it with --yes (one time) or --trust (trust this source revision).";
};

export const consentRequired = (reason: string, trustReasons: readonly string[] = []) =>
  new TemplateConsentRequiredError({
    reason,
    trustReasons,
    message: "The template was not approved. No project files were written.",
    remediation: consentRemediation(reason, trustReasons),
  });

const persistGrant = (
  decision: { readonly trustReasons: readonly string[] },
  evidence: TemplateConsentEvidence,
) => (decision.trustReasons.length === 0 ? grantTemplateConsent(evidence) : Effect.void);

/** Satisfy approval for a run. A source exempt from consent needs no approval. */
export const authorize = Effect.fnUntraced(function* (
  requirement: ConsentRequirement,
  options: ConsentOptions,
  context: ConsentPromptContext,
) {
  if (options.approve !== undefined) {
    if (options.approve === options.planDigest) return "approved" as const;
    if (options.planDigest !== undefined) return yield* consentRequired("plan-changed");
    // This plan issues no digest: say what it needs instead of pointing at a digest that never appears.
    if (requirement.kind === "exempt") return yield* consentRequired("approve-not-needed");
    const needs = decideTemplateConsent(requirement.scope, {});
    return yield* consentRequired(
      needs.kind === "deny" ? needs.reason : "trust-required",
      needs.trustReasons,
    );
  }
  if (requirement.kind === "exempt") return "exempt" as const;
  const { scope, evidence } = requirement;
  if (options.yes && !options.trust) {
    const decision = decideTemplateConsent(scope, { request: { kind: "yes" } });
    if (decision.kind === "allow") return decision.via;
  }

  const interaction = yield* InteractionService;
  const receipts = yield* listTemplateConsents();
  const hasFilesOnlyReceipt = receipts.some((receipt) => templateConsentMatches(receipt, evidence));
  let request: { readonly kind: "yes" | "trust" } | undefined;
  if (options.trust) request = { kind: "trust" };
  else if (options.yes) request = { kind: "yes" };
  const decision = decideTemplateConsent(scope, {
    hasFilesOnlyReceipt,
    canPrompt: !options.noPrompt && (yield* interaction.isInteractive),
    ...(request === undefined ? {} : { request }),
  });
  switch (decision.kind) {
    case "allow":
      if ("grant" in decision) yield* persistGrant(decision, evidence);
      return decision.via;
    case "deny":
      return yield* consentRequired(decision.reason, decision.trustReasons);
    case "prompt": {
      const response = yield* promptTemplateConsent({
        review: {
          template: context.template,
          scope,
          files: context.files,
          trustReasons: decision.trustReasons,
        },
      });
      const choice = response === "once" || response === "trust" ? response : undefined;
      const review = decideTemplateConsent(scope, {
        request: {
          kind: "review",
          binding: decision.binding,
          accepted: choice !== undefined,
          remember: choice === "trust",
        },
      });
      switch (review.kind) {
        case "allow":
          if ("grant" in review) yield* persistGrant(review, evidence);
          return review.via;
        case "deny":
          return yield* consentRequired(
            response === "unavailable" ? "unavailable" : review.reason,
            review.trustReasons,
          );
        case "prompt":
          return yield* consentRequired("declined", review.trustReasons);
        default:
          return review satisfies never;
      }
    }
    default:
      return decision satisfies never;
  }
});
