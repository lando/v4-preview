import { Effect } from "effect";

import { type OccupiedPortHolderFields, fieldsFromPortHolder } from "./occupied-port-warning.ts";
import type { BindOutcome } from "./port-acquisition.ts";
import { identifyAnyPortHolder, systemdUnitForPid } from "./preferred-host-ports-linux.ts";
import type { ListenTarget, ProcWalk } from "./proc-walk.ts";

/**
 * Which failed preferred binds get their holder named by a `/proc` walk, which can cost tens of
 * milliseconds. Only occupancy diagnostics read the holder of an `EADDRINUSE` port; helper planning
 * also names the holder of an `EACCES` port, because an unprivileged bind to a port Lando's helper
 * already listens on fails with `EACCES`.
 */
export type HolderLookup = "occupied" | "any-failure";

const identifyPortHolder = Effect.fn("TraefikRouter.identifyPortHolder")(function* (
  walk: ProcWalk,
  target: ListenTarget,
): Effect.fn.Return<OccupiedPortHolderFields | undefined> {
  const fields = yield* Effect.promise(async () => {
    const found = await identifyAnyPortHolder(target, walk);
    if (found === undefined) return undefined;
    return fieldsFromPortHolder(found, await systemdUnitForPid(found.pid, walk));
  });
  yield* Effect.annotateCurrentSpan({
    port: target.port,
    bindAddress: target.address,
    outcome: fields === undefined ? "unidentified" : "identified",
  });
  return fields;
});

/** The holder of the listener that refused `attempt.bind`, when `lookup` names holders for that failure. */
export const holderOfFailedBind = (
  walk: ProcWalk,
  lookup: HolderLookup,
  attempt: ListenTarget & { readonly bind: BindOutcome },
): Effect.Effect<OccupiedPortHolderFields | undefined> => {
  const named = lookup === "occupied" ? attempt.bind.kind === "EADDRINUSE" : attempt.bind.kind !== "success";
  return named
    ? identifyPortHolder(walk, { address: attempt.address, port: attempt.port })
    : Effect.succeed(undefined);
};
