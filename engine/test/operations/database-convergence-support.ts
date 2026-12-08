import { Effect } from "effect";
import type { AdminCredential, CredentialAdapter } from "../../src/operations/database-convergence/types.ts";

/** The changes an observation without an identity proof plans. */
export const observedDelta = (adapter: CredentialAdapter, admin: AdminCredential) =>
  adapter
    .observe(admin, {})
    .pipe(
      Effect.flatMap((observation) =>
        observation.kind === "observed"
          ? Effect.succeed(observation.delta)
          : Effect.die("An observation without a proof cannot be unproven"),
      ),
    );
