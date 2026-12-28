import {
  TemplateConsent,
  TemplateConsentSelector,
  listTemplateConsents,
  revokeAllTemplateConsents,
  revokeTemplateConsent,
} from "@lando/engine/templates/consent-receipts";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { type UiDocument, uiCallout, uiDocument, uiRows, uiSection, uiVerdict } from "@lando/sdk/ui";
import { Effect, Predicate, Schema } from "effect";
import { builtInMeta } from "../built-in-command-meta";
import { uiDocumentResult } from "../renderer-boundary";
import { type LandoCommandSpec, embeddingExemptErrorForMeta } from "../spec/command-spec";
import { booleanFlag, specArgsOf, specFlagsOf, stringFlag } from "../spec/input-coercion";

const Result = Schema.Struct({
  receipts: Schema.Array(TemplateConsent),
  revoked: Schema.optionalKey(Schema.Boolean),
  revokedCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  revokedId: Schema.optionalKey(TemplateConsent.fields.id),
});

type TemplateTrustResult = typeof Result.Type;

const formatSource = (receipt: TemplateConsent): string => `${receipt.locator}@${receipt.revision}`;

const approvalCountLabel = (count: number): string => `${count} ${count === 1 ? "approval" : "approvals"}`;

const TRUST_SCOPE = "new projects, any destination";

const buildReceiptRows = (receipts: readonly TemplateConsent[]) =>
  uiRows(
    receipts.map((receipt) => ({
      label: escapeDiagnosticText(receipt.id),
      tone: "ok" as const,
      fields: [
        { label: "source", value: escapeDiagnosticText(formatSource(receipt)) },
        { label: "scope", value: TRUST_SCOPE },
        { label: "digest", value: escapeDiagnosticText(receipt.runnableDigest) },
      ],
    })),
    { empty: "No saved template approvals." },
  );

const singleRevokeMessage = (revoked: boolean, revokedId: string | undefined): string => {
  if (!revoked) return "Approval was already absent.";
  if (revokedId !== undefined) return `Revoked approval ${escapeDiagnosticText(revokedId)}.`;
  return "Approval revoked.";
};

const buildTemplateTrustDocument = ({
  receipts,
  revoked,
  revokedCount,
  revokedId,
}: TemplateTrustResult): UiDocument => {
  if (revokedCount !== undefined) {
    return uiVerdict({
      title: revokedCount > 0 ? "All template approvals revoked" : "No saved template approvals to revoke",
      tone: revokedCount > 0 ? "ok" : "info",
      variant: "compact",
      ...(revokedCount > 0 ? { subtitle: approvalCountLabel(revokedCount) } : {}),
    });
  }
  if (revoked !== undefined && receipts.length === 0) {
    return uiVerdict({
      title: revoked ? "Template approval revoked" : "Template approval not found",
      tone: revoked ? "ok" : "info",
      variant: "compact",
      subtitle:
        revoked && revokedId !== undefined
          ? `${escapeDiagnosticText(revokedId)} — no saved template approvals remain.`
          : "No saved template approvals.",
    });
  }
  const footer = approvalCountLabel(receipts.length);
  if (revoked === undefined) {
    return uiDocument({
      title: "Saved template approvals",
      tone: "info",
      blocks: [buildReceiptRows(receipts)],
      ...(receipts.length === 0 ? {} : { footer }),
    });
  }
  return uiDocument({
    title: "Saved template approvals",
    tone: revoked ? "ok" : "info",
    blocks: [uiCallout(singleRevokeMessage(revoked, revokedId), { tone: revoked ? "ok" : "info" })],
    sections: [uiSection("Remaining approvals", [buildReceiptRows(receipts)])],
    footer,
  });
};

const renderPlainTemplateTrust = ({
  receipts,
  revoked,
  revokedCount,
  revokedId,
}: TemplateTrustResult): string => {
  const lines: string[] = [];
  if (revokedCount !== undefined) {
    lines.push(
      revokedCount > 0
        ? `Revoked ${approvalCountLabel(revokedCount)}.`
        : "No saved template approvals to revoke.",
    );
  } else if (revoked !== undefined) {
    if (revoked && revokedId !== undefined) lines.push(`Revoked approval ${revokedId}.`);
    else lines.push(revoked ? "Approval revoked." : "Approval was already absent.");
  }
  for (const receipt of receipts) {
    lines.push(`${receipt.id}  ${formatSource(receipt)}  ${TRUST_SCOPE}`);
  }
  if (receipts.length === 0 && revokedCount === undefined) lines.push("No saved template approvals.");
  return lines.map(escapeDiagnosticText).join("\n");
};

const META = builtInMeta("meta:templates:trust");

export const templateTrustSpec: LandoCommandSpec<TemplateTrustResult> = {
  ...META,
  resultSchema: Result,
  run: Effect.fn("TemplateTrust.run")(function* (input: unknown) {
    if (!Predicate.isObject(input) || !("hostIo" in input) || input.hostIo !== "cli")
      return yield* embeddingExemptErrorForMeta(META);
    const flags = specFlagsOf(input);
    const args = specArgsOf(input);
    const action = stringFlag(args, "action");
    const receipt = stringFlag(args, "receipt");
    const legacy = stringFlag(flags, "revoke");
    const selector = action === "revoke" ? receipt : legacy;
    const revokeAll = booleanFlag(flags, "revoke-all") === true;
    if (
      (action !== undefined && (legacy !== undefined || revokeAll)) ||
      (action !== "revoke" && (receipt !== undefined || (action !== undefined && action !== "list"))) ||
      (action === "revoke" && receipt === undefined)
    )
      return yield* new CommandInputValidationError({
        target: "meta:templates:trust",
        kind: "arg",
        field: action === "revoke" ? "receipt" : "action",
        reason: legacy !== undefined || revokeAll ? "conflict" : action === "revoke" ? "required" : "invalid",
        message: "Expected list or revoke <receipt-id> without revocation flags.",
        remediation: "Run `lando templates:trust list` or `lando templates:trust revoke <receipt-id>`.",
      });
    if (selector !== undefined && revokeAll) {
      return yield* new CommandInputValidationError({
        target: "meta:templates:trust",
        kind: "flag",
        field: "revoke-all",
        reason: "conflict",
        message: "Cannot combine --revoke with --revoke-all.",
        remediation: "Pass either --revoke <id> or --revoke-all, not both.",
      });
    }
    if (revokeAll) return yield* revokeAllTemplateConsents();
    if (selector === undefined) return { receipts: yield* listTemplateConsents() };
    const inputField =
      action === "revoke"
        ? ({ kind: "arg", field: "receipt" } as const)
        : ({ kind: "flag", field: "revoke" } as const);
    if (!Schema.is(TemplateConsentSelector)(selector)) {
      return yield* new CommandInputValidationError({
        target: "meta:templates:trust",
        ...inputField,
        reason: "invalid",
        message: "Expected a template approval receipt ID or an 8+ character lowercase hex prefix.",
        remediation: "Run `lando templates:trust` to see receipt IDs.",
      });
    }
    const outcome = yield* revokeTemplateConsent(selector);
    switch (outcome.status) {
      case "ambiguous":
        return yield* new CommandInputValidationError({
          target: "meta:templates:trust",
          ...inputField,
          reason: "ambiguous",
          message: `Receipt ID prefix "${escapeDiagnosticText(selector)}" matched ${outcome.matches.length} saved approvals.`,
          remediation: "Run `lando templates:trust` and pass a longer prefix or full receipt ID.",
        });
      case "revoked":
        return { receipts: outcome.receipts, revoked: true, revokedId: outcome.id };
      case "not-found":
        // The original flag is idempotent when a saved approval is already absent.
        if (action !== "revoke") return { receipts: outcome.receipts, revoked: false };
        return yield* new CommandInputValidationError({
          target: "meta:templates:trust",
          ...inputField,
          reason: "unknown",
          message: "No saved template approval matches this receipt ID or prefix.",
          remediation: "Run `lando templates:trust list` to see saved approvals.",
        });
    }
  }),
  render: (result) =>
    uiDocumentResult(buildTemplateTrustDocument(result), () => renderPlainTemplateTrust(result)),
};
