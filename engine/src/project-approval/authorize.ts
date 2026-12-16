import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { Effect } from "effect";
import type { makeHostApprovalStore } from "./store.ts";

type ApprovalStore = Effect.Success<ReturnType<typeof makeHostApprovalStore>>;

interface ProjectApprovalRequest<E> {
  readonly canonicalRoot: string;
  readonly scope: string;
  readonly digest: string;
  readonly items: HostApprovalRequiredError["items"];
  readonly verifyUnchanged: Effect.Effect<void, E>;
}

export type DecideProjectApproval = (
  request: Pick<HostApprovalRequiredError, "items" | "appRoot">,
) => Effect.Effect<boolean>;

/** Require consent for the exact covered snapshot before handing it to the next stage. */
export const requireProjectApproval = Effect.fnUntraced(function* <E>(
  store: ApprovalStore,
  request: ProjectApprovalRequest<E>,
  decide?: DecideProjectApproval,
) {
  const { canonicalRoot, scope, digest, items, verifyUnchanged } = request;
  const record = { canonicalRoot, scope, digest };
  if (yield* store.has(record)) {
    yield* verifyUnchanged;
    return;
  }
  if (decide === undefined || !(yield* decide({ appRoot: canonicalRoot, items }))) {
    return yield* new HostApprovalRequiredError({
      appRoot: canonicalRoot,
      items,
      message: "This project needs approval before its configuration can use the host.",
      remediation:
        "Review the listed items, then run `lando app:trust` or explicitly pass `--trust-project`.",
    });
  }
  yield* verifyUnchanged;
  yield* store.approve(record);
  yield* verifyUnchanged;
});
