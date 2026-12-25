import type { SqlCredentialApplyError, SqlCredentialMember } from "@lando/sdk/errors";
import { Effect } from "effect";
import type { ClientResult } from "./types.ts";

export const credentialMembers = ["user", "password", "database", "rootPassword"] as const;

export const makeCredentialMutationEvidence = () => {
  let dispatched = false;
  let applied = false;
  const acknowledged = new Set<SqlCredentialMember>();
  return {
    // Keep the exec cancellable, but record a successful response before cancellation resumes.
    // A write without `members` needs its own proof, so its response alone never counts as applied.
    run: (
      exec: Effect.Effect<ClientResult, SqlCredentialApplyError>,
      members?: readonly SqlCredentialMember[],
    ) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          dispatched = true;
          const response = yield* restore(exec);
          if (response.exitCode === 0 && members !== undefined) {
            applied = true;
            for (const member of members) acknowledged.add(member);
          }
          return response;
        }),
      ),
    snapshot: (): Pick<SqlCredentialApplyError, "mutation" | "completed"> => ({
      mutation: applied ? "partial" : dispatched ? "possible" : "none",
      completed: credentialMembers.filter((member) => acknowledged.has(member)),
    }),
  };
};

export type CredentialMutationEvidence = ReturnType<typeof makeCredentialMutationEvidence>;
