import { Cause, Context, Effect } from "effect";

const EvidenceOrigin = Context.Service<symbol>("@lando/engine/workspaces/PreflightEvidence");
const origin = Symbol();
const annotation = Context.make(EvidenceOrigin, origin);

// Carry provenance through lock/scope cleanup without changing the primary error or its role.
export const markPreflightEvidence = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catchCause((cause) => Effect.failCause(Cause.annotate(cause, annotation, { overwrite: true }))),
  );

export const failedPreflightEvidence = (cause: Cause.Cause<unknown>) =>
  cause.reasons.some(
    (reason) => Context.getOrUndefined(Cause.reasonAnnotations(reason), EvidenceOrigin) === origin,
  );
