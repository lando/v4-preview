import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { StateStore, type StateWrite } from "@lando/sdk/services";
import { defineTransitions, planTransition } from "@lando/sdk/transitions";
import { Effect, Schema } from "effect";

const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
export const TemplateConsentSelector = Schema.String.check(Schema.isPattern(/^[a-f0-9]{8,64}$/u));

export const TemplateConsentEvidence = Schema.Struct({
  kind: Schema.Literal("files-only-source"),
  provenance: Schema.Literals(["git", "index"]),
  locator: Schema.NonEmptyString,
  revision: Schema.NonEmptyString,
  runnableDigest: Digest,
  sourceFilesDigest: Digest,
  mode: Schema.Literal("new"),
});
export type TemplateConsentEvidence = typeof TemplateConsentEvidence.Type;

export const TemplateConsent = Schema.Struct({
  id: Digest,
  ...TemplateConsentEvidence.fields,
});
export type TemplateConsent = typeof TemplateConsent.Type;
export const TemplateConsents = Schema.Array(TemplateConsent);
export const TEMPLATE_CONSENTS_VERSION = 2;

export const templateConsentTransitions = defineTransitions<"absent" | "present" | "current">()({
  grant: { from: ["absent", "present"], to: "current", settledIn: ["current"] },
  revoke: { from: ["current", "present"], to: "absent", settledIn: ["absent"] },
});

export const templateConsentId = (evidence: TemplateConsentEvidence): string =>
  sha256Hex(canonicalJson(["lando-template-consent", TEMPLATE_CONSENTS_VERSION, evidence]));

const consentForEvidence = (evidence: TemplateConsentEvidence): TemplateConsent => ({
  id: templateConsentId(evidence),
  ...evidence,
});

const sameConsent = (left: TemplateConsent, right: TemplateConsent): boolean =>
  left.id === right.id &&
  left.kind === right.kind &&
  left.provenance === right.provenance &&
  left.locator === right.locator &&
  left.revision === right.revision &&
  left.runnableDigest === right.runnableDigest &&
  left.sourceFilesDigest === right.sourceFilesDigest &&
  left.mode === right.mode;

export const templateConsentMatches = (
  receipt: TemplateConsent,
  evidence: TemplateConsentEvidence,
): boolean => sameConsent(receipt, consentForEvidence(evidence));

const open = Effect.fnUntraced(function* () {
  const state = yield* StateStore;
  return yield* state.open({
    root: "userConf",
    key: "template-consents.json",
    schema: TemplateConsents,
    version: TEMPLATE_CONSENTS_VERSION,
    mode: 0o600,
    lock: "advisory",
    onCorrupt: "fail",
    onVersionMismatch: "discard",
  });
});

export const listTemplateConsents = Effect.fn("TemplateConsent.list")(function* () {
  const bucket = yield* open();
  return (yield* bucket.get) ?? [];
});

export type RevokeTemplateConsentResult =
  | { readonly status: "revoked"; readonly id: string; readonly receipts: readonly TemplateConsent[] }
  | { readonly status: "not-found"; readonly receipts: readonly TemplateConsent[] }
  | { readonly status: "ambiguous"; readonly matches: readonly string[] };

export interface RevokeAllTemplateConsentsResult {
  readonly revoked: boolean;
  readonly revokedCount: number;
  readonly receipts: readonly TemplateConsent[];
}

const grantState = (
  existing: TemplateConsent | undefined,
  receipt: TemplateConsent,
): "absent" | "present" | "current" => {
  if (existing === undefined) return "absent";
  return sameConsent(existing, receipt) ? "current" : "present";
};

export const grantTemplateConsent = Effect.fn("TemplateConsent.grant")(function* (
  evidence: TemplateConsentEvidence,
) {
  const bucket = yield* open();
  const receipt = consentForEvidence(evidence);
  return yield* bucket.mutate((current): Effect.Effect<StateWrite<typeof TemplateConsents.Type, boolean>> => {
    const receipts = current ?? [];
    const existing = receipts.find(({ id }) => id === receipt.id);
    const decision = planTransition(
      templateConsentTransitions,
      "grant",
      grantState(existing, receipt),
      () => [...receipts.filter(({ id }) => id !== receipt.id), receipt],
    );
    switch (decision._tag) {
      case "Keep":
        return Effect.succeed({ _tag: "Keep", result: false });
      case "Write":
        return Effect.succeed(
          decision.value === null
            ? { _tag: "Remove", result: true }
            : { _tag: "Set", value: decision.value, result: true },
        );
      case "Illegal":
        return Effect.die(decision.verdict);
    }
  });
});

export const revokeTemplateConsent = Effect.fn("TemplateConsent.revoke")(function* (selector: string) {
  const bucket = yield* open();
  return yield* bucket.mutate(
    (current): Effect.Effect<StateWrite<typeof TemplateConsents.Type, RevokeTemplateConsentResult>> => {
      const receipts = current ?? [];
      const matches = receipts.filter(({ id }) => id.startsWith(selector));
      if (matches.length > 1) {
        return Effect.succeed({
          _tag: "Keep",
          result: { status: "ambiguous", matches: matches.map(({ id }) => id) },
        });
      }
      const target = matches[0];
      if (target === undefined) {
        const decision = planTransition(templateConsentTransitions, "revoke", "absent", () => null);
        if (decision._tag === "Illegal") return Effect.die(decision.verdict);
        return Effect.succeed({ _tag: "Keep", result: { status: "not-found", receipts } });
      }
      const remaining = receipts.filter(({ id }) => id !== target.id);
      const decision = planTransition(templateConsentTransitions, "revoke", "present", () =>
        remaining.length === 0 ? null : remaining,
      );
      switch (decision._tag) {
        case "Keep":
          return Effect.succeed({ _tag: "Keep", result: { status: "not-found", receipts } });
        case "Write":
          return Effect.succeed(
            decision.value === null
              ? { _tag: "Remove", result: { status: "revoked", id: target.id, receipts: [] } }
              : {
                  _tag: "Set",
                  value: decision.value,
                  result: { status: "revoked", id: target.id, receipts: remaining },
                },
          );
        case "Illegal":
          return Effect.die(decision.verdict);
      }
    },
  );
});

export const revokeAllTemplateConsents = Effect.fn("TemplateConsent.revokeAll")(function* () {
  const bucket = yield* open();
  return yield* bucket.mutate(
    (current): Effect.Effect<StateWrite<typeof TemplateConsents.Type, RevokeAllTemplateConsentsResult>> => {
      const receipts = current ?? [];
      const decision = planTransition(
        templateConsentTransitions,
        "revoke",
        receipts.length === 0 ? "absent" : "present",
        () => null,
      );
      switch (decision._tag) {
        case "Keep":
          return Effect.succeed({
            _tag: "Keep",
            result: { revoked: false, revokedCount: 0, receipts: [] },
          });
        case "Write":
          return Effect.succeed({
            _tag: "Remove",
            result: { revoked: true, revokedCount: receipts.length, receipts: [] },
          });
        case "Illegal":
          return Effect.die(decision.verdict);
      }
    },
  );
});
