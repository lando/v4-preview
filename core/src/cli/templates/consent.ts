import { type TemplateConsentScope, decideTemplateConsent } from "@lando/engine/templates/consent-policy";
import {
  grantTemplateConsent,
  listTemplateConsents,
  templateConsentMatches,
} from "@lando/engine/templates/consent-receipts";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { TemplateConsentRequiredError, TemplatePolicyError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type { TemplateDescription } from "@lando/sdk/schema";
import { InteractionService } from "@lando/sdk/services";
import { Effect } from "effect";
import { confirmThroughInteraction } from "../require-confirmation";
import { TEMPLATE_CAPABILITIES } from "./capabilities";
import type { LoadedTemplate, Output, RemoteTemplate } from "./files";

interface TemplateActionFingerprintRow {
  readonly path: string;
  readonly rendered: boolean;
  readonly digest: string;
  readonly byteLength: number;
}

export const templateActionFingerprint = (rows: readonly TemplateActionFingerprintRow[]): string =>
  sha256Hex(
    canonicalJson(
      [...rows]
        .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
        .map(({ path, rendered, digest, byteLength }) => ({ path, rendered, digest, byteLength })),
    ),
  );

/** The private plan a remote consent scope is computed from, before projection. */
interface PlannedRun {
  readonly steps: readonly { readonly kind: string; readonly active: boolean }[];
  readonly outputs: readonly Output[];
  readonly messages: readonly string[];
  readonly fragments: readonly unknown[];
  readonly children: ReadonlyMap<string, unknown>;
}

const unadmitted = () =>
  new TemplatePolicyError({
    message: "The Git template plan includes actions that its files-only admission does not allow.",
    remediation: "Use a Git template whose manifest declares only questions and one files step.",
  });

/** Bind consent to the planned files. Fails closed unless the plan is exactly the admitted file list. */
export const remoteConsentScope = (
  template: RemoteTemplate,
  canonicalDestination: string,
  plan: PlannedRun,
): Effect.Effect<TemplateConsentScope, TemplatePolicyError> => {
  const [step, ...otherSteps] = template.source.steps;
  const [planned, ...otherPlanned] = plan.steps;
  const admitted = template.files.map(({ path, rendered }) => [path, rendered ? "render" : "copy"]);
  if (
    plan.children.size > 0 ||
    step === undefined ||
    otherSteps.length > 0 ||
    !("files" in step) ||
    step.files.directory !== "files" ||
    planned?.kind !== "files" ||
    !planned.active ||
    otherPlanned.length > 0 ||
    plan.fragments.length > 0 ||
    plan.messages.length > 0 ||
    plan.outputs.some(
      (output) =>
        output.landoOrigin !== undefined ||
        output.mode !== undefined ||
        output.replaced !== undefined ||
        output.action === "merge",
    ) ||
    !Bun.deepEquals(
      plan.outputs.map(({ path, action }) => [path, action]),
      admitted,
    )
  )
    return Effect.fail(unadmitted());
  const { url, commit, subdir } = template.provenance;
  return Effect.succeed({
    source: {
      provenance: ["remote"],
      locator: subdir ? `${url}#${subdir}` : url,
      revision: commit,
      runnableDigest: template.runnableDigest,
    },
    target: { canonicalDestination, mode: "new", occupancy: "missing-or-empty" },
    actions: { steps: [{ kind: "files" }], environments: [], hostExposures: [] },
    authority: {
      kind: "resolved",
      fingerprint: templateActionFingerprint(
        plan.outputs.map(({ path, action, content }) => ({
          path,
          rendered: action === "render",
          digest: sha256Hex(content),
          byteLength: content.byteLength,
        })),
      ),
    },
  });
};

/** Whether a run needs approval. A remote source always carries the scope its approval binds. */
export type ConsentRequirement =
  | { readonly kind: "exempt" }
  | { readonly kind: "required"; readonly scope: TemplateConsentScope };

export const consentRequirement = (
  template: LoadedTemplate,
  canonicalDestination: string,
  plan: PlannedRun,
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
          (scope) => ({ kind: TEMPLATE_CAPABILITIES.remote.consent, scope }) satisfies ConsentRequirement,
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

const PROMPT_FILE_LIMIT = 10;

const formatConsentPrompt = (
  scope: TemplateConsentScope,
  trustReasons: readonly string[],
  context: ConsentPromptContext,
): string => {
  const shown = context.files.slice(0, PROMPT_FILE_LIMIT);
  const remaining = context.files.length - shown.length;
  const countLabel = `${context.files.length} ${context.files.length === 1 ? "file" : "files"}`;
  const source =
    scope.source.revision === undefined
      ? scope.source.locator
      : `${scope.source.locator} at ${scope.source.revision}`;
  return [
    `Template: ${escapeDiagnosticText(context.template.title)} (${escapeDiagnosticText(context.template.id)}@${escapeDiagnosticText(context.template.version)})`,
    `Source:   ${escapeDiagnosticText(source)}`,
    `Target:   ${escapeDiagnosticText(scope.target.canonicalDestination)}`,
    `Files (${context.files.length}):`,
    ...shown.map(
      (entry) => `  - ${escapeDiagnosticText(entry.path)}${entry.action === "render" ? " (rendered)" : ""}`,
    ),
    ...(remaining > 0 ? [`  ... and ${remaining} more ${remaining === 1 ? "file" : "files"}`] : []),
    ...(trustReasons.length > 0 ? [`Trust reasons: ${trustReasons.join(", ")}`] : []),
    `Create ${countLabel} and save approval for future runs with this exact source revision, destination, and file plan?`,
  ].join("\n");
};

// Never echo answers, answer files or URLs: a text answer can carry private input.
const consentRemediation = (reason: string, trustReasons: readonly string[]): string => {
  if (reason === "caller-not-authorized") return "Run `lando create` from the native CLI.";
  if (reason === "plan-changed")
    return "Rerun the same command with --dry-run to review the plan, then pass the plan digest it reports to --approve.";
  if (reason === "approve-not-needed")
    return "This template needs no approval. Rerun the same command without --approve.";
  if (reason === "trust-required" || trustReasons.length > 0)
    return "Rerun the same command with --dry-run to review the plan, then run it with --trust to approve. --yes and --approve cannot approve a plan that needs trust.";
  return "Rerun the same command with --dry-run to review the plan, then run it with --yes (one time) or --trust (save approval).";
};

export const consentRequired = (reason: string, trustReasons: readonly string[] = []) =>
  new TemplateConsentRequiredError({
    reason,
    trustReasons,
    message: "The template was not approved. No project files were written.",
    remediation: consentRemediation(reason, trustReasons),
  });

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
  const { scope } = requirement;
  if (options.yes && !options.trust) {
    const decision = decideTemplateConsent(scope, { request: { kind: "yes" } });
    if (decision.kind === "allow") return decision.via;
  }

  const interaction = yield* InteractionService;
  const receipts = yield* listTemplateConsents();
  let request: { readonly kind: "yes" | "trust" } | undefined;
  if (options.trust) request = { kind: "trust" };
  else if (options.yes) request = { kind: "yes" };
  const decision = decideTemplateConsent(scope, {
    hasFilesOnlyReceipt: (binding) => receipts.some((receipt) => templateConsentMatches(receipt, binding)),
    canPrompt: !options.noPrompt && (yield* interaction.isInteractive),
    ...(request === undefined ? {} : { request }),
  });
  switch (decision.kind) {
    case "allow":
      if ("grant" in decision) yield* grantTemplateConsent(decision.grant);
      return decision.via;
    case "deny":
      return yield* consentRequired(decision.reason, decision.trustReasons);
    case "prompt": {
      const response = yield* confirmThroughInteraction(
        interaction,
        formatConsentPrompt(scope, decision.trustReasons, context),
      );
      const review = decideTemplateConsent(scope, {
        request: { kind: "review", binding: decision.binding, accepted: response === "accepted" },
      });
      if (review.kind !== "allow") return yield* consentRequired(response, review.trustReasons);
      if ("grant" in review) yield* grantTemplateConsent(review.grant);
      return review.via;
    }
    default:
      return decision satisfies never;
  }
});
