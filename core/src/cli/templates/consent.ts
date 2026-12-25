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
import { TEMPLATE_CAPABILITIES, type TemplateCaller } from "./capabilities";
import { type RemoteConsentTarget, type RemotePlannedRun, remoteConsentScope } from "./consent-evidence";
import { promptTemplateConsent } from "./consent-review";
import type { LoadedTemplate } from "./files";

/** Whether a run needs approval. Only new-mode remote runs carry receipt evidence. */
export type ConsentRequirement =
  | { readonly kind: "exempt" }
  | {
      readonly kind: "required";
      readonly scope: TemplateConsentScope;
      readonly evidence: TemplateConsentEvidence | undefined;
    };

export const consentRequirement = (
  template: LoadedTemplate,
  target: RemoteConsentTarget,
  plan: RemotePlannedRun,
): Effect.Effect<ConsentRequirement, TemplatePolicyError> => {
  switch (template.kind) {
    case "bundled":
    case "local":
      return Effect.succeed({
        kind: TEMPLATE_CAPABILITIES[template.kind].consent,
      } satisfies ConsentRequirement);
    case "remote":
      return remoteConsentScope(template, target, plan).pipe(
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
  readonly caller?: TemplateCaller;
  readonly approve?: string;
  readonly planDigest?: string;
}

interface ConsentPromptContext {
  readonly template: { readonly id: string; readonly version: string; readonly title: string };
  readonly files: readonly { readonly path: string; readonly action: string }[];
}

const mcpConsentRemediation = (reason: string): string => {
  if (reason === "caller-not-authorized")
    return "This template issues no plan digest, so MCP can preview it but not apply it. Run `lando create` from the native CLI to apply it.";
  if (reason === "trust-required")
    return "MCP cannot approve a plan that needs trust. Review it with `meta:templates:validate` and run `lando create` from the CLI with `--trust`.";
  return "Call `meta:templates:validate` to preview the plan, then call `apps:create` with `flags.approve` set to the `approval.planDigest` it reports.";
};

// Never echo answers, answer files or URLs: a text answer can carry private input.
const consentRemediation = (
  reason: string,
  trustReasons: readonly string[],
  caller?: TemplateCaller,
): string => {
  if (caller === "mcp") return mcpConsentRemediation(reason);
  if (reason === "caller-not-authorized") return "Run `lando create` from the native CLI.";
  if (reason === "plan-changed")
    return "Rerun the same command with --dry-run to review the plan, then pass the plan digest it reports to --approve.";
  if (reason === "approve-not-needed")
    return "This template needs no approval. Rerun the same command without --approve.";
  if (reason === "trust-required" || trustReasons.length > 0)
    return "Rerun the same command with --dry-run to review the plan, then run it with --trust to approve. --yes and --approve cannot approve a plan that needs trust.";
  return "Rerun the same command with --dry-run to review the plan, then run it with --yes (one time) or --trust (trust this source revision).";
};

export const consentRequired = (
  reason: string,
  trustReasons: readonly string[] = [],
  caller?: TemplateCaller,
) =>
  new TemplateConsentRequiredError({
    reason,
    trustReasons,
    message: "The template was not approved. No project files were written.",
    remediation: consentRemediation(reason, trustReasons, caller),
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
  const { approve, caller, planDigest } = options;
  if (approve !== undefined && planDigest !== undefined) {
    if (approve === planDigest) return "approved" as const;
    return yield* consentRequired("plan-changed", [], caller);
  }
  // MCP never falls back to receipts, yes, or prompts. An explicit CLI digest also forbids fallback.
  if (caller === "mcp" || approve !== undefined) {
    if (requirement.kind === "exempt")
      return yield* consentRequired(
        caller === "mcp" ? "caller-not-authorized" : "approve-not-needed",
        [],
        caller,
      );
    const needs = decideTemplateConsent(requirement.scope, {});
    const fallback = approve === undefined ? "consent-required" : "trust-required";
    return yield* consentRequired(
      needs.kind === "deny" ? needs.reason : fallback,
      needs.trustReasons,
      caller,
    );
  }
  if (requirement.kind === "exempt") return "exempt" as const;
  const { scope, evidence } = requirement;
  if (options.yes && !options.trust) {
    const decision = decideTemplateConsent(scope, { request: { kind: "yes" } });
    if (decision.kind === "allow") return decision.via;
  }

  const interaction = yield* InteractionService;
  const hasFilesOnlyReceipt =
    evidence !== undefined
      ? (yield* listTemplateConsents()).some((receipt) => templateConsentMatches(receipt, evidence))
      : false;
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
      if ("grant" in decision) {
        if (evidence !== undefined && decision.trustReasons.length === 0) {
          yield* persistGrant(decision, evidence);
          return decision.via;
        }
        return "trust-once" as const;
      }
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
          remember: choice === "trust" && evidence !== undefined && decision.trustReasons.length === 0,
        },
      });
      switch (review.kind) {
        case "allow":
          if ("grant" in review && evidence !== undefined && review.trustReasons.length === 0) {
            yield* persistGrant(review, evidence);
          }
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
