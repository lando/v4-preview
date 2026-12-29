import { Effect } from "effect";
import { canonicalJson } from "../digest/index.ts";
import type { SnapshotParticipant, SnapshotParticipantStore } from "../plugins/snapshot-participant.ts";
import type { AppPlanBase } from "../schema/index.ts";
import { ContractFailure } from "./_shared.ts";

export interface SnapshotParticipantContractHarness {
  readonly participant: SnapshotParticipant;
  readonly plan: AppPlanBase;
  readonly expectedStores: readonly SnapshotParticipantStore[];
}

export const runSnapshotParticipantContractSuite = Effect.fnUntraced(function* ({
  participant,
  plan,
  expectedStores,
}: SnapshotParticipantContractHarness) {
  const expected = expectedStores.map((store) => canonicalJson(store)).sort();
  const stores = yield* participant.stores(plan);
  const actual = stores.map((store) => canonicalJson(store)).sort();
  if (actual.length !== expected.length || actual.some((store, index) => store !== expected[index]))
    return yield* new ContractFailure({
      assertion: "stores identifies exactly the declared database targets and SQLite backing volumes",
      message: "Snapshot participant returned an incorrect checkpoint inventory.",
      details: { expectedStores, stores },
    });
});

export const makeSnapshotParticipantContractSuite = runSnapshotParticipantContractSuite;
