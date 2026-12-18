import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { StateStore, type StateWrite } from "@lando/sdk/services";
import { defineTransitions, planTransition } from "@lando/sdk/transitions";
import { Effect, Schema } from "effect";
import type { TemplateConsentBinding } from "./consent-policy";

const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
export const TemplateConsent = Schema.Struct({
  id: Digest,
  locator: Schema.NonEmptyString,
  revision: Schema.optionalKey(Schema.NonEmptyString),
  destination: Schema.NonEmptyString,
  runnableDigest: Digest,
});
export type TemplateConsent = typeof TemplateConsent.Type;
export const TemplateConsents = Schema.Array(TemplateConsent);
export const TEMPLATE_CONSENTS_VERSION = 1;

export const templateConsentTransitions = defineTransitions<"absent" | "present" | "current">()({
  grant: { from: ["absent", "present"], to: "current", settledIn: ["current"] },
  revoke: { from: ["current", "present"], to: "absent", settledIn: ["absent"] },
});

export const templateConsentId = (binding: TemplateConsentBinding): string =>
  sha256Hex(canonicalJson(["lando-template-consent", TEMPLATE_CONSENTS_VERSION, binding]));

const consentForBinding = (binding: TemplateConsentBinding): TemplateConsent => ({
  id: templateConsentId(binding),
  locator: binding.source.locator,
  ...(binding.source.revision === undefined ? {} : { revision: binding.source.revision }),
  destination: binding.target.canonicalDestination,
  runnableDigest: binding.source.runnableDigest,
});

const sameConsent = (left: TemplateConsent, right: TemplateConsent): boolean =>
  left.id === right.id &&
  left.locator === right.locator &&
  left.revision === right.revision &&
  left.destination === right.destination &&
  left.runnableDigest === right.runnableDigest;

export const templateConsentMatches = (receipt: TemplateConsent, binding: TemplateConsentBinding): boolean =>
  sameConsent(receipt, consentForBinding(binding));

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
  });
});

export const listTemplateConsents = Effect.fn("TemplateConsent.list")(function* () {
  const bucket = yield* open();
  return (yield* bucket.get) ?? [];
});

type ConsentMutation =
  | { readonly kind: "grant"; readonly receipt: TemplateConsent }
  | { readonly kind: "revoke"; readonly id: string };

const receiptState = (
  existing: TemplateConsent | undefined,
  mutation: ConsentMutation,
): "absent" | "present" | "current" => {
  if (existing === undefined) return "absent";
  if (mutation.kind === "grant" && sameConsent(existing, mutation.receipt)) return "current";
  return "present";
};

const mutate = Effect.fnUntraced(function* (mutation: ConsentMutation) {
  const bucket = yield* open();
  const targetId = mutation.kind === "grant" ? mutation.receipt.id : mutation.id;
  return yield* bucket.mutate((current): Effect.Effect<StateWrite<typeof TemplateConsents.Type, boolean>> => {
    const receipts = current ?? [];
    const existing = receipts.find(({ id }) => id === targetId);
    const state = receiptState(existing, mutation);
    const decision = planTransition(templateConsentTransitions, mutation.kind, state, (to) => {
      const others = receipts.filter(({ id }) => id !== targetId);
      const next = to === "current" && mutation.kind === "grant" ? [...others, mutation.receipt] : others;
      return next.length === 0 ? null : next;
    });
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

export const grantTemplateConsent = (binding: TemplateConsentBinding) =>
  mutate({ kind: "grant", receipt: consentForBinding(binding) });

export const revokeTemplateConsent = (id: string) => mutate({ kind: "revoke", id });
