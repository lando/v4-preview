import {
  TemplateConsent,
  listTemplateConsents,
  revokeTemplateConsent,
} from "@lando/engine/templates/consent-receipts";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { type UiDocument, uiCallout, uiDocument, uiRows, uiSection, uiVerdict } from "@lando/sdk/ui";
import { Effect, Predicate, Schema } from "effect";
import { builtInMeta } from "../built-in-command-meta";
import { uiDocumentResult } from "../renderer-boundary";
import { type LandoCommandSpec, embeddingExemptErrorForMeta } from "../spec/command-spec";
import { specFlagsOf, stringFlag } from "../spec/input-coercion";

const Result = Schema.Struct({
  receipts: Schema.Array(TemplateConsent),
  revoked: Schema.optionalKey(Schema.Boolean),
});

type TemplateTrustResult = typeof Result.Type;

const formatSource = (receipt: TemplateConsent): string =>
  receipt.revision === undefined ? receipt.locator : `${receipt.locator}@${receipt.revision}`;

const buildReceiptRows = (receipts: readonly TemplateConsent[]) =>
  uiRows(
    receipts.map((receipt) => ({
      label: escapeDiagnosticText(receipt.id),
      tone: "ok" as const,
      fields: [
        { label: "source", value: escapeDiagnosticText(formatSource(receipt)) },
        { label: "destination", value: escapeDiagnosticText(receipt.destination) },
        { label: "digest", value: escapeDiagnosticText(receipt.runnableDigest) },
      ],
    })),
    { empty: "No saved template approvals." },
  );

const buildTemplateTrustDocument = ({ receipts, revoked }: TemplateTrustResult): UiDocument => {
  if (revoked !== undefined && receipts.length === 0) {
    return uiVerdict({
      title: revoked ? "Template approval revoked" : "Template approval not found",
      tone: revoked ? "ok" : "info",
      variant: "compact",
      subtitle: "No saved template approvals.",
    });
  }
  const footer = `${receipts.length} ${receipts.length === 1 ? "approval" : "approvals"}`;
  if (revoked === undefined) {
    return uiDocument({
      title: "Saved template approvals",
      tone: "info",
      blocks: [buildReceiptRows(receipts)],
      footer,
    });
  }
  return uiDocument({
    title: "Saved template approvals",
    tone: revoked ? "ok" : "info",
    blocks: [
      uiCallout(revoked ? "Approval revoked." : "Approval was already absent.", {
        tone: revoked ? "ok" : "info",
      }),
    ],
    sections: [uiSection("remaining approvals", [buildReceiptRows(receipts)])],
    footer,
  });
};

const renderPlainTemplateTrust = ({ receipts, revoked }: TemplateTrustResult): string => {
  const lines: string[] = [];
  if (revoked !== undefined) lines.push(revoked ? "Approval revoked." : "Approval was already absent.");
  for (const receipt of receipts) {
    lines.push(`${receipt.id}  ${formatSource(receipt)}  ${receipt.destination}`);
  }
  if (receipts.length === 0) lines.push("No saved template approvals.");
  return lines.map(escapeDiagnosticText).join("\n");
};

const META = builtInMeta("meta:templates:trust");

export const templateTrustSpec: LandoCommandSpec<TemplateTrustResult> = {
  ...META,
  resultSchema: Result,
  run: Effect.fn("TemplateTrust.run")(function* (input: unknown) {
    if (!Predicate.isObject(input) || !("hostIo" in input) || input.hostIo !== "cli")
      return yield* embeddingExemptErrorForMeta(META);
    const id = stringFlag(specFlagsOf(input), "revoke");
    if (id === undefined) return { receipts: yield* listTemplateConsents() };
    if (!Schema.is(TemplateConsent.fields.id)(id)) {
      return yield* new CommandInputValidationError({
        target: "meta:templates:trust",
        kind: "flag",
        field: "revoke",
        reason: "invalid",
        message: "Expected a template approval receipt ID.",
        remediation: "Run `lando templates:trust` to see receipt IDs.",
      });
    }
    const revoked = yield* revokeTemplateConsent(id);
    return { receipts: yield* listTemplateConsents(), revoked };
  }),
  render: (result) =>
    uiDocumentResult(buildTemplateTrustDocument(result), () => renderPlainTemplateTrust(result)),
};
