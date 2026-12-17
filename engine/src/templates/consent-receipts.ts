import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { StateStore, type StateWrite } from "@lando/sdk/services";
import { defineTransitions, planTransition } from "@lando/sdk/transitions";
import { Effect, Schema } from "effect";
import type { TemplateConsentBinding } from "./consent-policy";

const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const TemplateConsent = Schema.Struct({
  id: Digest,
  runnableDigest: Digest,
});
export const TemplateConsents = Schema.Array(TemplateConsent);
export const TEMPLATE_CONSENTS_VERSION = 1;

export const templateConsentTransitions = defineTransitions<"absent" | "present">()({
  grant: { from: ["absent"], to: "present", settledIn: ["present"] },
  revoke: { from: ["present"], to: "absent", settledIn: ["absent"] },
});

export const templateConsentId = (binding: TemplateConsentBinding): string =>
  sha256Hex(canonicalJson({ version: 2, binding }));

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

const mutate = Effect.fnUntraced(function* (
  operation: "grant" | "revoke",
  receipt: typeof TemplateConsent.Type,
) {
  const bucket = yield* open();
  return yield* bucket.mutate((current): Effect.Effect<StateWrite<typeof TemplateConsents.Type, boolean>> => {
    const receipts = current ?? [];
    const found = receipts.some(({ id }) => id === receipt.id);
    const decision = planTransition(
      templateConsentTransitions,
      operation,
      found ? "present" : "absent",
      (to) => {
        const next =
          to === "present" ? [...receipts, receipt] : receipts.filter(({ id }) => id !== receipt.id);
        return next.length === 0 ? null : next;
      },
    );
    if (decision._tag !== "Write") return Effect.succeed({ _tag: "Keep", result: false });
    return Effect.succeed(
      decision.value === null
        ? { _tag: "Remove", result: true }
        : { _tag: "Set", value: decision.value, result: true },
    );
  });
});

export const grantTemplateConsent = (binding: TemplateConsentBinding) =>
  mutate("grant", { id: templateConsentId(binding), runnableDigest: binding.source.runnableDigest });

export const revokeTemplateConsent = (id: string) => mutate("revoke", { id, runnableDigest: id });
