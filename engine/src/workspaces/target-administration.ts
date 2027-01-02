import { Effect, Schema } from "effect";
import type { TargetBucket } from "./journal.ts";
import { failureError } from "./receipts.ts";
import { sameOffer } from "./selectors.ts";
import { retireOffer } from "./settlement.ts";
import { TargetOffer, WorkspaceResources, initialTargetState, targetOfferTransitions } from "./state.ts";

/** Only native command composition gets these entry points; no peer method dispatches them. */
export const makeTargetAdministration = (bucket: TargetBucket) => ({
  identity: bucket.get.pipe(Effect.map((state) => state?.installationId)),
  budget: bucket.get.pipe(Effect.map((state) => state?.budget)),
  setBudget: Effect.fnUntraced(function* (budget: WorkspaceResources) {
    if (!Schema.is(WorkspaceResources)(budget))
      return yield* failureError({ tag: "request", reason: "invalid-state" });
    return yield* bucket.mutate((current) => {
      const state = current ?? initialTargetState();
      return Effect.succeed(
        state.budget?.cpus === budget.cpus && state.budget.memoryBytes === budget.memoryBytes
          ? { _tag: "Keep", result: budget }
          : { _tag: "Set", value: { ...state, budget }, result: budget },
      );
    });
  }),
  publishOffer: Effect.fnUntraced(function* (offer: Omit<TargetOffer, "state">) {
    const candidate = { ...offer, state: "active" } as const;
    if (!Schema.is(TargetOffer)(candidate))
      return yield* failureError({ tag: "request", reason: "invalid-state" });
    return yield* bucket.mutate((current) =>
      Effect.gen(function* () {
        const state = current ?? initialTargetState();
        const old = state.offers.find((item) => item.label === offer.label);
        const edge = targetOfferTransitions.step("publish", old?.state ?? "absent");
        if (edge._tag !== "Advance") return yield* failureError({ tag: "machine", reason: "offer-exists" });
        return {
          _tag: "Set",
          value: { ...state, offers: [...state.offers, candidate] },
          result: candidate,
        };
      }),
    );
  }),
  revokeOffer: (label: string) =>
    bucket.mutate((state) =>
      Effect.gen(function* () {
        const offer = state?.offers.find((item) => item.label === label);
        if (!state || !offer) return yield* failureError({ tag: "machine", reason: "unknown-offer" });
        const edge = targetOfferTransitions.step("revoke", offer.state);
        const revoked = { ...offer, state: "revoked" } as const;
        if (edge._tag !== "Advance") return { _tag: "Keep", result: revoked };
        const next = retireOffer(
          {
            ...state,
            offers: state.offers.map((item) => (sameOffer(item, offer) ? revoked : item)),
          },
          offer,
        );
        return { _tag: "Set", value: next, result: revoked };
      }),
    ),
});
